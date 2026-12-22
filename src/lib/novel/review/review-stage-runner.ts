/**
 * 审稿单段 LLM 阶段执行器、超时钳制、流式思考节流与门控 JSON 解析。
 * 从 `review-adapter.ts` 拆出（零反向依赖 `review-adapter.ts`），对外符号由其显式 re-export。
 */
import { extractJsonArraySpan, parseJsonResponseWithGate, SalvageGateError, streamChat, streamChatWithFailover, stripCodeFence, type GateLevel, type GateValidatedPayload, type StreamCallbacks } from "@/lib/llm-client"
import type { ChatMessage } from "@/lib/llm-providers"
import { logger, toErrorMessage } from "@/lib/utils"
import { getNovelRoleTemperature, resolveNovelModel } from "../tools/model-resolver"
import { REVIEW_PAYLOAD_JSON_SCHEMA } from "./review-prompt-assembly"

/**
 * F-003 (ISS-20260705-020): error class for malformed review JSON. The
 * 18-dim review path parses the model's final JSON array with an unguarded
 * JSON.parse — a truncated or code-fence-leaking response threw a bare
 * SyntaxError indistinguishable from a transport failure. Wrapping it lets
 * callers tell a parse failure (re-ask the model / surface "invalid JSON")
 * from a runtime/stream failure.
 */
export class ReviewParseError extends Error {
  readonly raw: string
  readonly parseMessage: string
  constructor(raw: string, parseMessage: string) {
    super(`Novel review JSON parse failed: ${parseMessage}`)
    this.name = "ReviewParseError"
    this.raw = raw
    this.parseMessage = parseMessage
  }
}

/**
 * Type guard for ReviewParseError (F-003 / 48号报告 §六-⑥ parseFailed 防误修订).
 *
 * ReviewParseError 区分了 parse 失败与 transport 失败 (F-003/ISS-20260705-020),
 * 重试耗尽后编排层据此判定: 不可解析的审查输出 ⇒ 禁止 LLM 自动修订正文
 * (对齐 inkos chapter-review-cycle parseFailed → skip auto-revise 语义),
 * 转人工而非用噪声驱动重写有效正文。
 */
export function isReviewParseError(error: unknown): error is ReviewParseError {
  return error instanceof ReviewParseError
}

export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

import {
  REVIEW_STAGE_TIMEOUT_DEFAULT_MS,
  clampReviewStageTimeoutMs,
} from "@/lib/novel-config-defaults"

export { REVIEW_STAGE_TIMEOUT_DEFAULT_MS, clampReviewStageTimeoutMs }

export interface NovelReviewCallbacks {
  onThinking?: (content: string) => void
}

// F-4/PAT-G2: throttle thinking render flushes — only invoke when content grew
// by at least ONUPDATE_FLUSH_CHARS since the last push. Mirrors
// deep-chapter-generation.ts:162 ONUPDATE_FLUSH_CHARS to keep streaming O(n)
// instead of O(n²) per-token re-render. A final flush before return/error
// ensures the caller never sees a stale truncated view.
const REVIEW_ONUPDATE_FLUSH_CHARS = 256

/**
 * 非阻断 advisory(P2/quality/advisory) 与严格门控(P0/P1/consistency) 共用的审稿 JSON 校验入口。
 */
export function parseReviewPayloadWithGate<T = unknown>(
  rawJson: string,
  gateLevel: GateLevel = "consistency",
  context = "review-adapter",
): GateValidatedPayload<T> {
  return parseJsonResponseWithGate<T>(rawJson, gateLevel, context)
}

export function parseReviewChunkResult(
  result: string,
  chunkIndex: number,
  gateLevel: GateLevel = "consistency",
): unknown[] {
  const fenced = stripCodeFence(result)
  const unwrapped = fenced.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim()
  const isObjectEnvelope = unwrapped.startsWith("{")
  const candidate = isObjectEnvelope ? unwrapped : extractJsonArray(result)
  if (!candidate) {
    throw new ReviewParseError(result, `Chunk ${chunkIndex + 1} did not return a JSON array.`)
  }
  let parsed: unknown
  try {
    parsed = parseReviewPayloadWithGate<unknown>(candidate, gateLevel, `review-chunk-${chunkIndex + 1}`).value
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof SalvageGateError) {
      throw new ReviewParseError(candidate, error.message)
    }
    throw error
  }
  if (isObjectEnvelope) {
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as { issues?: unknown }).issues)) {
      throw new ReviewParseError(result, `Chunk ${chunkIndex + 1} did not return a JSON array or { issues } object.`)
    }
    parsed = (parsed as { issues: unknown[] }).issues
  }
  if (!Array.isArray(parsed)) {
    throw new ReviewParseError(result, `Chunk ${chunkIndex + 1} returned a non-array JSON payload.`)
  }
  if (parsed.some(item => item === null || typeof item !== "object" || Array.isArray(item))) {
    throw new ReviewParseError(result, `Chunk ${chunkIndex + 1} returned a non-object finding.`)
  }
  return parsed
}

/**
 * 从单次审稿回复里取出最终 JSON 数组 span。优先取“最后一个”完整数组：
 * 单次调用里模型可能先输出分析文字再给 JSON，贪婪匹配第一个 `[` 到最后一个
 * `]` 容易把分析里的方括号一起吞掉，这里从末尾的 `]` 向前找配平的 `[`。
 *
 * 实现已提升到 @/lib/llm-client extractJsonArraySpan（PAT-G2 same-name dedup，
 * 与 character-llm-recognizer / scene-breakdown 共享）。
 */
function extractJsonArray(text: string): string | null {
  return extractJsonArraySpan(text)
}

export async function runReviewStage(
  llmConfig: ReturnType<typeof resolveNovelModel>,
  systemPrompt: string,
  userPrompt: string,
  stageTitle: string,
  callbacks: NovelReviewCallbacks,
  stageThinking: Map<string, string>,
  signal?: AbortSignal,
  reasoningMode: "low" | "medium" | "high" = "high",
  retryCount = 0,
  chunkIndex = 0,
  stageTimeoutMs: number = REVIEW_STAGE_TIMEOUT_DEFAULT_MS,
  promptCacheKey?: string,
  traceRunId?: string,
  lastErrorWasParseFailure = false,
): Promise<unknown[]> {
  publishReviewStageThinking(stageThinking, callbacks, stageTitle, "正在分析...")
  const effectiveUserPrompt =
    lastErrorWasParseFailure
      ? `${userPrompt}\n\n[重试格式强约束] 上一次输出未能解析为完整 JSON（可能因篇幅过长被截断）。请直接输出紧凑单行 JSON 对象 {"issues":[...]}（禁止缩进换行与多余解释），并只保留最关键的前 10 条问题。`
      : userPrompt
  const effectiveReasoningMode: "off" | "low" | "medium" | "high" =
    lastErrorWasParseFailure && retryCount >= 2 ? "off" : reasoningMode
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: effectiveUserPrompt },
  ]

  let result = ""
  let reasoning = ""
  let streamError: Error | null = null
  // #7: 内部 5 分钟阶段超时触发时置位，用于把 streamChat 上报的 "Request cancelled"
  // 归一为可读的超时错误（streamChat 只看到组合信号中止，无法区分用户取消与内部超时）。
  let stageTimedOut = false
  // F-4/PAT-G2: track last pushed combined length to throttle renderThinking.
  let lastPushedLen = 0
  const renderThinking = (force = false) => {
    const combined = reasoning
      ? `${reasoning}${result ? `\n\n${result}` : ""}`
      : result
    if (!force && combined.length - lastPushedLen < REVIEW_ONUPDATE_FLUSH_CHARS) return
    lastPushedLen = combined.length
    publishReviewStageThinking(stageThinking, callbacks, stageTitle, combined || "正在分析...")
  }
  const streamCallbacks: StreamCallbacks = {
    onToken: (token: string) => {
      result += token
      renderThinking()
    },
    // 审稿模型多为推理模型，分阶段分析走 reasoning 通道：捕获后用于 thinking 展示，
    // 但不计入 result，最终 JSON 只从 content（result）解析，避免分析文字污染 JSON。
    onReasoningToken: (token: string) => {
      reasoning += token
      renderThinking()
    },
    onDone: () => {}, onStatus: (msg: string) => logger.info("Review", msg),
    onError: (error: Error) => {
      // #7: 内部阶段超时（非用户取消）→ 改写为明确的超时错误并降为 warn，
      // 避免日志先误报 "Request cancelled" 再出现重试，造成“被取消却又重跑”的困惑。
      if (stageTimedOut && !signal?.aborted && (error.name === "AbortError" || /request cancell?ed/i.test(error.message))) {
        const timeoutError = new Error(`审查阶段「${stageTitle}」超过 ${Math.round(stageTimeoutMs / 60000)} 分钟未完成，已超时`)
        logger.warn("Novel Review", "Stage timed out", { stage: stageTitle })
        streamError = timeoutError
        return
      }
      // F-16 (CWE-532): message-only to avoid leaking provider request details.
      logger.error("Novel Review", "Stream error", { error: toErrorMessage(error) })
      streamError = error
    },
  }

  const timeoutController = new AbortController()
  // 阶段墙钟上限：默认 5 分钟（与改前一致）；低容量网关可用 novelConfig.reviewStageTimeoutMs
  // 放宽，否则「等上游账号池腾位」的重试退避会先撞上阶段超时。
  const timeoutId = setTimeout(() => {
    stageTimedOut = true
    timeoutController.abort()
  }, stageTimeoutMs)

  const combinedSignal = signal
    ? combineSignals(signal, timeoutController.signal)
    : timeoutController.signal

  try {
    await (llmConfig.claudeCliFailoverEnabled === true && typeof streamChatWithFailover === "function" ? streamChatWithFailover : streamChat)(
      llmConfig,
      messages,
      streamCallbacks,
      combinedSignal,
      {
        temperature: getNovelRoleTemperature("canon_audit"),
        reasoning: { mode: effectiveReasoningMode },
        utilityRole: "review",
        jsonSchema: REVIEW_PAYLOAD_JSON_SCHEMA,
        ...(promptCacheKey ? { promptCacheKey } : {}),
        ...(traceRunId ? { traceRunId } : {}),
      },
    )
    clearTimeout(timeoutId)
    // F-4/PAT-G2: final flush so the caller's last thinking view reflects the
    // full content, not a throttle-stale truncated view.
    renderThinking(true)
    if (streamError) throw streamError

    // ISS-20260711-001: parse inside the try so a null-JSON / malformed-JSON
    // response retries via the same path as a stream failure (re-ask the
    // model up to 2×). Previously this parse lived in the caller *after*
    // runReviewStage returned, so parse failures had zero retry.
    const parsed = parseReviewChunkResult(result.trim(), chunkIndex)
    if (signal?.aborted) throw new Error("已停止生成")
    return parsed
  } catch (err) {
    clearTimeout(timeoutId)
    if (signal?.aborted) throw new Error("已停止生成")
    if (retryCount < 2) {
      logger.warn("Novel Review", `Stage "${stageTitle}" failed, retrying`, {
        retry: `${retryCount + 1}/2`,
        // #7: 记录重试原因（仅 message，CWE-532），便于区分超时/网络/解析失败。
        reason: toErrorMessage(err),
      })
      publishReviewStageThinking(stageThinking, callbacks, stageTitle, "网络波动，正在重试...")
      await new Promise(resolve => setTimeout(resolve, 2000))
      return runReviewStage(llmConfig, systemPrompt, userPrompt, stageTitle, callbacks, stageThinking, signal, reasoningMode, retryCount + 1, chunkIndex, stageTimeoutMs, promptCacheKey, traceRunId, isReviewParseError(err))
    }
    throw err
  }
}

function combineSignals(signalA: AbortSignal, signalB: AbortSignal): AbortSignal {
  const controller = new AbortController()
  const abort = () => controller.abort()
  for (const signal of [signalA, signalB]) {
    // 信号在组合前就已经中止时（例如用户在审稿开始前点了停止），
    // addEventListener 不会再触发，必须立即同步中止组合信号。
    if (signal.aborted) {
      controller.abort()
      return controller.signal
    }
    signal.addEventListener("abort", abort, { once: true })
  }
  return controller.signal
}

function publishReviewStageThinking(
  stageThinking: Map<string, string>,
  callbacks: NovelReviewCallbacks,
  stageTitle: string,
  content: string,
): void {
  stageThinking.set(stageTitle, formatReviewStageThinking(stageTitle, content))
  callbacks.onThinking?.(Array.from(stageThinking.values()).join("\n\n"))
}

function formatReviewStageThinking(stageTitle: string, content: string): string {
  return `## ${stageTitle}\n${content.trim()}`
}
