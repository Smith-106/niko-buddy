// SPDX-License-Identifier: GPL-3.0-only
/**
 * Codex CLI subprocess transport for streaming chat completions.
 *
 * Implements a Tauri-based event-driven communication layer that:
 * - Spawns `codex exec --json` subprocess via Rust invoke
 * - Reconstructs multi-turn conversation into single prompt
 * - Listens for streamed agent messages and error events
 * - Handles abort, timeout, and retry scenarios gracefully
 */

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { safeUnlisten } from "./safe-unlisten"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage, ContentBlock, RequestOverrides } from "./llm-providers"
import type { StreamCallbacks } from "./llm-providers-shared"
import { logger, toErrorMessage } from "@/lib/utils"

/**
 * Parse a single Codex CLI JSONL line and extract agent message text.
 * Returns null if the line is not a valid agent message.
 */
export function parseCodexCliLine(rawLine: string): string | null {
  const line = rawLine.trim()
  if (!line) return null

  let evt: unknown
  try {
    evt = JSON.parse(line)
  } catch (err) {
    logger.warn("CodexCliTransport", "parseCodexCliLine JSON.parse failed", { error: toErrorMessage(err) })
    return null
  }

  if (!evt || typeof evt !== "object") return null
  const obj = evt as Record<string, unknown>
  if (obj.type !== "item.completed") return null

  const item = obj.item as Record<string, unknown> | undefined
  if (item?.type !== "agent_message") return null
  return typeof item.text === "string" && item.text.length > 0 ? item.text : null
}

/**
 * Extract error message from Codex CLI output.
 * Prioritizes structured error fields, falls back to raw output.
 */
export function extractCodexCliError(rawOutput: string): string {
  let lastError = ""
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as {
        type?: string
        message?: unknown
        error?: { message?: unknown }
      }
      const message = typeof parsed.error?.message === "string"
        ? parsed.error.message
        : typeof parsed.message === "string"
          ? parsed.message
          : ""
      if (parsed.type === "turn.failed" && message) return message
      if (parsed.type === "error" && message && !/^Reconnecting\.\.\./i.test(message)) {
        lastError = message
      }
    } catch (err) {
      // 保留原始输出作为回退
      logger.warn("CodexCliTransport", "extractCodexCliError JSON.parse failed, keeping raw fallback", { error: toErrorMessage(err) })
    }
  }
  return lastError || rawOutput.trim()
}

/**
 * Convert content block array or string to plain text.
 * Omits non-text media blocks with placeholder markers.
 */
function contentToText(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content
  return content
    .map((block) => {
      if (block.type === "text") return block.text
      return `[Image omitted: ${block.mediaType}]`
    })
    .join("\n")
}

/**
 * Escape HTML-like tags in prompt content to prevent confusion
 * with the <ROLE> tags used in prompt reconstruction.
 */
function escapePromptContent(text: string): string {
  return text.replace(/<\/?[A-Z_][A-Z0-9_]*>/gi, (tag) =>
    tag.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  )
}

/**
 * Reconstruct multi-turn conversation into a single prompt
 * using <ROLE> tag wrapping.
 */
export function buildPrompt(messages: ChatMessage[]): string {
  return messages
    .map((message) => {
      const role = message.role.toUpperCase()
      return `<${role}>\n${escapePromptContent(contentToText(message.content))}\n</${role}>`
    })
    .join("\n\n")
}

type SpawnPayload = Record<string, unknown> & {
  streamId: string
  model: string
  prompt: string
  isolateLocalConfig: boolean
  timeoutMinutes?: number
}

/**
 * Stream chat completions via Codex CLI subprocess.
 *
 * Workflow:
 * 1. Generate unique stream ID and setup event listeners
 * 2. Invoke Rust backend to spawn codex exec --json
 * 3. Stream agent messages via onToken callback
 * 4. Handle completion/error via onDone/onError callbacks
 * 5. Cleanup listeners on finish/abort
 */
function warnUnsupportedCodexOverrides(overrides?: RequestOverrides): void {
  if (!import.meta.env?.DEV || !overrides) return
  for (const key of ["temperature", "top_p", "top_k", "max_tokens", "stop"] as const) {
    if (overrides[key] !== undefined) {
      console.warn(`[codex-cli] ignoring unsupported override "${key}": CLI has no equivalent flag`)
    }
  }
}

function replayCodexStdoutMessages(stdout: string | undefined, onToken: (token: string) => void): boolean {
  if (!stdout) return false
  let emitted = false
  for (const line of stdout.split(/\r?\n/)) {
    const token = parseCodexCliLine(line)
    if (token !== null) {
      emitted = true
      onToken(token)
    }
  }
  return emitted
}

function handleCodexCliDoneEvent(opts: {
  payload: { code: number | null; stderr: string; stdout?: string } | undefined
  unparsedLines: string[]
  emittedAgentMessage: boolean
  onToken: (token: string) => void
  onDone: () => void
  onError: (err: Error) => void
  finishWith: (cb: () => void) => void
}): void {
  const code = opts.payload?.code
  const stderr = opts.payload?.stderr?.trim() ?? ""
  const stdout = opts.payload?.stdout ?? ""
  if (code !== null && code !== undefined && code !== 0) {
    const details = stderr || extractCodexCliError(stdout) || extractCodexCliError(opts.unparsedLines.join("\n"))
    opts.finishWith(() =>
      opts.onError(new Error(
        details
          ? `Codex CLI exited with code ${code}:\n${details}`
          : `Codex CLI exited with code ${code}. Run \`codex\` in a terminal to inspect the problem.`,
      )),
    )
    return
  }
  const emitted = opts.emittedAgentMessage || replayCodexStdoutMessages(stdout, opts.onToken)
  if (!emitted) {
    const details = stdout.trim() || opts.unparsedLines.join("\n").trim()
    opts.finishWith(() =>
      opts.onError(new Error(
        details
          ? `Codex CLI completed but did not emit an agent_message. Raw output:\n${details}`
          : "Codex CLI completed but did not emit an agent_message. Run `codex exec --json` in a terminal to inspect the provider output.",
      )),
    )
    return
  }
  opts.finishWith(opts.onDone)
}

function reportCodexSpawnError(err: unknown, onError: (err: Error) => void): void {
  const message = toErrorMessage(err)
  if (/not found|No such file|executable file not found/i.test(message)) {
    onError(new Error(
      "Codex CLI not found. Install `codex` with `npm install -g @openai/codex` or pick a different provider.",
    ))
  } else {
    onError(err instanceof Error ? err : new Error(message))
  }
}

export async function streamCodexCli(
  config: LlmConfig,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  overrides?: RequestOverrides,
): Promise<void> {
  const { onToken, onDone, onError } = callbacks

  warnUnsupportedCodexOverrides(overrides)

  const streamId = crypto.randomUUID()
  let unlistenData: UnlistenFn | (() => void) | undefined
  let unlistenDone: UnlistenFn | (() => void) | undefined
  let finished = false
  let aborted = signal?.aborted ?? false
  let emittedAgentMessage = false
  /* v8 ignore next -- placeholder initializer overwritten synchronously in Promise executor */
  let resolveCompletion: () => void = () => {}
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })

  // Buffer unparsed lines for error reporting
  const unparsedLines: string[] = []
  let unparsedSize = 0
  function captureUnparsed(line: string) {
    if (unparsedSize >= 4096) return
    const trimmed = line.trim()
    if (!trimmed) return
    unparsedLines.push(line)
    unparsedSize += line.length + 1
  }

  // Cleanup helper
  const cleanup = () => {
    safeUnlisten(unlistenData)
    safeUnlisten(unlistenDone)
  }

  // Finish handler with idempotency guard
  const finishWith = (cb: () => void) => {
    if (finished) return
    finished = true
    cleanup()
    cb()
    resolveCompletion()
  }

  // Abort handler
  const abortListener = () => {
    aborted = true
    void invokeTyped("codex_cli_kill", { streamId }).catch((err) => { logger.warn("CodexCliTransport", "codex_cli_kill failed on abort", { streamId, error: toErrorMessage(err) }) })
    finishWith(onDone)
  }
  if (aborted) {
    finishWith(onDone)
    return
  }
  signal?.addEventListener("abort", abortListener)

  try {
    // Setup data listener for streamed agent messages
    unlistenData = await listen<string>(`codex-cli:${streamId}`, (event) => {
      // P1-10：后端聚合 payload 按行拆分，语义与逐行 emit 一致。
      for (const line of event.payload.split(/\r?\n/)) {
        const token = parseCodexCliLine(line)
        if (token !== null) {
          emittedAgentMessage = true
          onToken(token)
        } else {
          captureUnparsed(line)
        }
      }
    })
    if (aborted || finished) {
      cleanup()
      return
    }

    // Setup done listener for completion/error
    unlistenDone = await listen<{ code: number | null; stderr: string; stdout?: string }>(
      `codex-cli:${streamId}:done`,
      (event) => {
        handleCodexCliDoneEvent({
          payload: event.payload,
          unparsedLines,
          emittedAgentMessage,
          onToken,
          onDone,
          onError,
          finishWith,
        })
      },
    )
    if (aborted || finished) {
      cleanup()
      return
    }

    // Spawn the subprocess
    const payload: SpawnPayload = {
      streamId,
      model: config.model,
      prompt: buildPrompt(messages),
      isolateLocalConfig: config.localCliIsolation === true,
      timeoutMinutes: config.codexCliTimeoutMinutes,
    }
    await invokeTyped("codex_cli_spawn", payload)

    if (aborted || signal?.aborted) {
      aborted = true
      await invokeTyped("codex_cli_kill", { streamId }).catch((err) => { logger.warn("CodexCliTransport", "codex_cli_kill failed after spawn abort", { streamId, error: toErrorMessage(err) }) })
      finishWith(onDone)
      return
    }
    await completion
  } catch (err) {
    finishWith(() => reportCodexSpawnError(err, onError))
  } finally {
    signal?.removeEventListener("abort", abortListener)
  }
}
