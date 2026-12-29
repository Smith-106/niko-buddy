// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage } from "./llm-providers"
import type { StreamCallbacks } from "./llm-providers-shared"
import type { ResilientRequestOverrides } from "./llm-resilience"
import { isAbortError } from "./llm-stream-integrity"
import { withReasoningDisabled } from "./reasoning-retry"
import { detectLocalCliConfig } from "./local-cli-config"
import { logger, toErrorMessage } from "./utils"

export type StreamPassFn = (
  config: LlmConfig,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
) => Promise<void>

/**
 * reasoning-only 自动降级重试（BZ-08）：
 * - 同时计入 text token 与 tool_call delta（工具调用流无正文时不误判为空流失败）；
 * - 用户取消 / AbortError 原样透传，绝不二次包装破坏取消语义。
 */
export async function executeReasoningFallbackStream(params: {
  config: LlmConfig
  messages: ChatMessage[]
  callbacks: StreamCallbacks
  signal?: AbortSignal
  requestOverrides?: ResilientRequestOverrides
  shouldRetry: (error: Error) => boolean
  runPass: StreamPassFn
}): Promise<void> {
  const { config, messages, callbacks, signal, requestOverrides, shouldRetry, runPass } = params
  const capturedReasoningOnly: Error[] = []
  const firstPassCallbacks: StreamCallbacks = {
    ...callbacks,
    onError: (error) => {
      if (shouldRetry(error) && capturedReasoningOnly.length === 0) {
        capturedReasoningOnly.push(error)
        return
      }
      callbacks.onError(error)
    },
  }
  await runPass(config, messages, firstPassCallbacks, signal, requestOverrides)
  if (capturedReasoningOnly.length === 0 || signal?.aborted) return

  callbacks.onStatus?.("模型仅输出思考内容未生成正文，已自动关闭思考重试一次")
  const retryErrors: Error[] = []
  let retryContentChars = 0
  let retryToolDeltaCount = 0
  let retryDoneFired = false
  try {
    await runPass(
      config,
      messages,
      {
        ...callbacks,
        onToken: (token) => {
          retryContentChars += token.length
          callbacks.onToken(token)
        },
        onToolCallDelta: callbacks.onToolCallDelta
          ? (delta) => {
              retryToolDeltaCount += 1
              callbacks.onToolCallDelta?.(delta)
            }
          : () => {
              retryToolDeltaCount += 1
            },
        onError: (error) => {
          retryErrors.push(error)
        },
        onDone: () => {
          retryDoneFired = true
        },
      },
      signal,
      withReasoningDisabled(requestOverrides),
    )
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throw err
    }
    retryErrors.push(err instanceof Error ? err : new Error(toErrorMessage(err)))
  }
  const retryError = retryErrors[0]
  if (retryError) {
    if (isAbortError(retryError) || signal?.aborted) {
      callbacks.onError(retryError)
      return
    }
    callbacks.onError(
      new Error(`${retryError.message}（注：已自动关闭思考重试一次仍失败。）`),
    )
  } else if ((retryContentChars > 0 || retryToolDeltaCount > 0) && retryDoneFired) {
    callbacks.onDone()
  } else if (signal?.aborted) {
    return
  } else {
    callbacks.onError(capturedReasoningOnly[0])
  }
}

const CLAUDE_CLI_MODEL_RE = /^(?:claude|sonnet|opus|haiku)(?:[-_.\[]|$)/i

function isClaudeCliCompatibleModel(model: string | undefined): boolean {
  const trimmed = typeof model === "string" ? model.trim() : ""
  return trimmed.length > 0 && CLAUDE_CLI_MODEL_RE.test(trimmed)
}

/**
 * 端点不可达单次故障切换至本地 claude-code CLI（BZ-08）：
 * 用户取消 / AbortError 原样透传，不被普通 Error 包装覆盖。
 */
export async function executeCliFailoverStream(params: {
  config: LlmConfig
  messages: ChatMessage[]
  callbacks: StreamCallbacks
  signal?: AbortSignal
  requestOverrides?: ResilientRequestOverrides
  failoverEnabled: boolean
  isUnreachable: (error: unknown) => boolean
  runStream: StreamPassFn
}): Promise<void> {
  const { config, messages, callbacks, signal, requestOverrides, failoverEnabled, isUnreachable, runStream } = params
  const capturedUnreachable: Error[] = []
  const firstPassCallbacks: StreamCallbacks = {
    ...callbacks,
    onError: (error) => {
      if (isUnreachable(error) && capturedUnreachable.length === 0) {
        capturedUnreachable.push(error)
        return
      }
      callbacks.onError(error)
    },
  }
  await runStream(config, messages, firstPassCallbacks, signal, requestOverrides)

  const unreachableError = capturedUnreachable[0]
  if (!unreachableError || signal?.aborted) return

  if (!failoverEnabled || config.provider === "claude-code") {
    callbacks.onError(unreachableError)
    return
  }

  let detected: Awaited<ReturnType<typeof detectLocalCliConfig>> = null
  try {
    detected = await detectLocalCliConfig("claude-code")
  } catch (err) {
    logger.warn("llm-client", "detectLocalCliConfig failed during CLI failover", {
      provider: config.provider,
      error: toErrorMessage(err),
    })
    detected = null
  }
  if (signal?.aborted) return
  if (!detected?.installed) {
    logger.warn("llm-client", "Failover to claude-code CLI unavailable; CLI not detected", {
      provider: config.provider,
      model: config.model,
    })
    callbacks.onError(
      new Error(
        `${unreachableError.message}（已开启"自动切换 Claude 重试"，但未检测到可用的 claude 命令行。` +
        `请在设置中确认 claude 命令已安装后重试，或直接切换模型。）`,
      ),
    )
    return
  }

  const failoverModel = isClaudeCliCompatibleModel(config.model) ? config.model.trim() : ""
  logger.warn("llm-client", "Primary endpoint unreachable; failing over to claude-code CLI", {
    fromProvider: config.provider,
    toProvider: "claude-code",
    model: config.model,
    failoverModel,
  })
  callbacks.onStatus?.("主接口不可达，已自动切换到 Claude 主模型重试")
  const capturedFailover: Error[] = []
  try {
    await runStream(
      { ...config, provider: "claude-code", model: failoverModel, explicitProviderSelection: true },
      messages,
      {
        ...callbacks,
        onError: (error) => {
          capturedFailover.push(error)
        },
      },
      signal,
      requestOverrides,
    )
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throw err
    }
    capturedFailover.push(err instanceof Error ? err : new Error(toErrorMessage(err)))
  }
  const failoverError = capturedFailover[0]
  if (failoverError) {
    if (isAbortError(failoverError) || signal?.aborted) {
      callbacks.onError(failoverError)
      return
    }
    callbacks.onError(
      new Error(`${failoverError.message}（注：主接口已探测确认不可达，以上为切换 Claude 主模型重试后的结果。）`),
    )
  }
}
