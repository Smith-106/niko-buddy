/**
 * Legacy Antigravity CLI subprocess transport — RETIRED for Google ToS compliance.
 *
 * Per Google Antigravity Additional Terms of Service (§6, updated 2026-11-30)
 * and official FAQ (https://antigravity.google/docs/faq): while running the
 * unmodified Antigravity harness via supported interfaces (third-party UI ACP,
 * tool/subagent invocation, headless CLI `agy -p`, and official MCP/plugins) is
 * permitted, §6(b) strictly prohibits repurposing the Antigravity harness to act
 * as a raw model proxy or generic inference backend for an external agent loop.
 * Because this legacy transport wraps `agy -p` as a silent text-completion LLM
 * proxy endpoint, it remains permanently retired (fail-closed).
 *
 * Compliant alternatives built into Niko Buddy:
 *  1. Interactive Antigravity ACP Panel (official `agy acp` v1 third-party UI),
 *  2. External Control (connect official Antigravity App/CLI/IDE via Streamable HTTP MCP),
 *  3. Google Gemini API key (`provider: "google"`) for internal automated pipelines.
 *
 * @license MIT © Niko Buddy
 */

import { z } from "zod"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage, ContentBlock, RequestOverrides } from "./llm-providers"
import type { StreamCallbacks } from "./llm-providers-shared"

export const ANTIGRAVITY_CLI_RETIRED_ERROR =
  "Legacy Antigravity CLI raw-model-proxy transport remains retired under Google Antigravity Terms of Service (§6(b), updated 2026-11-30), which still prohibits repurposing the Antigravity harness as a raw model proxy for an external agent loop. " +
  "Please use the official Antigravity Panel (ACP), connect official Antigravity via External Control (MCP), " +
  "or switch your automated writing model to Google (Gemini API key)."

const cliRecordSchema = z.record(z.string(), z.unknown())

function asCliRecord(value: unknown): Record<string, unknown> | null {
  const parsed = cliRecordSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function parseAntigravityCliLine(rawLine: string): string | null {
  const line = rawLine.trim()
  if (!line) return null
  let evt: unknown
  try {
    evt = JSON.parse(line)
  } catch (err) {
    logger.warn("antigravity-cli", "parseAntigravityCliLine JSON.parse failed", { error: toErrorMessage(err) })
    return null
  }
  if (!evt || typeof evt !== "object") return null
  const obj = asCliRecord(evt)
  if (!obj) return null

  if (obj.type === "item.completed") {
    const item = asCliRecord(obj.item)
    if (item?.type === "agent_message" && typeof item.text === "string") return item.text
  }
  for (const key of ["text", "content", "delta", "message"] as const) {
    const v = obj[key]
    if (typeof v === "string" && v.length > 0) return v
  }
  const parts = obj.parts ?? asCliRecord(obj.content)?.parts
  if (Array.isArray(parts)) {
    const text = parts
      .map((p) => asCliRecord(p)?.text ?? null)
      .filter((t): t is string => typeof t === "string")
      .join("")
    if (text) return text
  }
  const candidates = obj.candidates
  if (Array.isArray(candidates) && candidates.length > 0) {
    const content = asCliRecord(asCliRecord(candidates[0])?.content)
    const cparts = content?.parts
    if (Array.isArray(cparts)) {
      const text = cparts
        .map((p) => asCliRecord(p)?.text ?? null)
        .filter((t): t is string => typeof t === "string")
        .join("")
      if (text) return text
    }
  }
  return null
}

export function extractAntigravityCliError(rawOutput: string): string {
  let lastError = ""
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = asCliRecord(JSON.parse(trimmed))
      if (!parsed) continue
      const nestedError = asCliRecord(parsed.error)
      const nestedMessage = typeof nestedError?.message === "string" ? nestedError.message : ""
      const message = nestedMessage || (typeof parsed.message === "string" ? parsed.message : "")
      if (parsed.type === "turn.failed" && message) return message
      if (parsed.type === "error" && message) lastError = message
    } catch (err) {
      // 保留原始文本作为回退
      logger.warn("antigravity-cli", "extractAntigravityCliError JSON.parse failed, keeping raw fallback", { error: toErrorMessage(err) })
    }
  }
  return lastError || rawOutput.trim()
}

function contentToText(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content
  return content
    .map((block) => (block.type === "text" ? block.text : `[Image omitted: ${block.mediaType}]`))
    .join("\n")
}

function escapePromptContent(text: string): string {
  return text.replace(/<\/?[A-Z_][A-Z0-9_]*>/gi, (tag) =>
    tag.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  )
}

export function buildPrompt(messages: ChatMessage[]): string {
  return messages
    .map((message) => {
      const role = message.role.toUpperCase()
      return `<${role}>\n${escapePromptContent(contentToText(message.content))}\n</${role}>`
    })
    .join("\n\n")
}

/**
 * Fail-closed transport stub for legacy saved `antigravity-cli` configurations.
 * Never spawns `agy -p` or touches consumer OAuth credentials.
 */
export async function streamAntigravityCli(
  _config: LlmConfig,
  _messages: ChatMessage[],
  callbacks: StreamCallbacks,
  _signal?: AbortSignal,
  _overrides?: RequestOverrides,
): Promise<void> {
  callbacks.onError(new Error(ANTIGRAVITY_CLI_RETIRED_ERROR))
}
