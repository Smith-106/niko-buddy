// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * llm-stream-integrity.ts — HTTP SSE 流终止信号完整性校验、跨 realm AbortError 判定与有界错误体读取（W0-3）。
 *
 * 独立于 `llm-client.ts` 封装以控制单文件体积与圈复杂度棘轮：
 *  1. 跨 realm `isAbortError` + `WeakMap<AbortSignal, "done" | "interrupted">` 区分读流中断与用户取消；
 *  2. 统一提取 OpenAI / Anthropic / Responses / Google / Ollama 终止信号与 `finishReason`；
 *  3. 分层 Finish Signal 策略：官方直连端点缺终止信号抛 `IncompleteStreamError`；`custom` 兼容网关仅告警并标记 `incompleteStream`；
 *  4. 有界响应错误体读取（默认 32KB + 8s 超时），防止非 2xx 慢体/挂起体拖死请求。
 */

import { logger, toErrorMessage } from "./utils"

const INCOMPLETE_STREAM_ERROR_NAME = "IncompleteStreamError"

export const DEFAULT_ERROR_BODY_MAX_BYTES = 32_768
export const DEFAULT_ERROR_BODY_TIMEOUT_MS = 8_000

const OFFICIAL_STRICT_FINISH_PROVIDERS = new Set([
  "openai",
  "anthropic",
  "google",
  "azure",
  "minimax",
  "ollama",
])

export type AbortSignalOrigin = "done" | "interrupted"

const abortSignalOrigins = new WeakMap<AbortSignal, AbortSignalOrigin>()

/** 标记 AbortSignal 的中止来源（用于区分流正常结束后的清理取消与真实中断）。 */
export function markAbortSignalOrigin(signal: AbortSignal, origin: AbortSignalOrigin): void {
  abortSignalOrigins.set(signal, origin)
}

/** 读取 AbortSignal 已记录的中止来源。 */
export function getAbortSignalOrigin(signal: AbortSignal | undefined): AbortSignalOrigin | undefined {
  return signal ? abortSignalOrigins.get(signal) : undefined
}

/** 跨 realm 安全的 AbortError 判定（兼容 DOMException、Error 子类及不同 VM 上下文对象）。 */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const name = (error as { name?: unknown }).name
  if (name === "AbortError") return true
  const code = (error as { code?: unknown }).code
  return code === 20 && (typeof DOMException !== "undefined" ? error instanceof DOMException : false)
}

/** 官方直连端点流提前关闭、缺失终止信号时抛出的结构化错误。 */
class IncompleteStreamError extends Error {
  readonly provider: string
  readonly finishReason: string | null
  readonly meaningfulOutputChars: number

  constructor(
    message: string,
    details: { provider: string; finishReason?: string | null; meaningfulOutputChars?: number },
  ) {
    super(message)
    this.name = INCOMPLETE_STREAM_ERROR_NAME
    this.provider = details.provider
    this.finishReason = details.finishReason ?? null
    this.meaningfulOutputChars = details.meaningfulOutputChars ?? 0
  }
}

export function isIncompleteStreamError(error: unknown): error is IncompleteStreamError {
  return error instanceof Error && error.name === INCOMPLETE_STREAM_ERROR_NAME
}

/** 判定当前 provider 是否属于强制校验 Finish Signal 的官方直连端点。 */
function isOfficialStrictFinishProvider(provider: string | undefined): boolean {
  if (!provider) return false
  return OFFICIAL_STRICT_FINISH_PROVIDERS.has(provider.trim().toLowerCase())
}

export interface StreamIntegrityState {
  sawFinishSignal: boolean
  finishReason: string | null
  meaningfulOutputChars: number
  keepaliveHeartbeatCount: number
  schemaEnforcementFailed: boolean
  incompleteStream: boolean
}

export function createStreamIntegrityState(): StreamIntegrityState {
  return {
    sawFinishSignal: false,
    finishReason: null,
    meaningfulOutputChars: 0,
    keepaliveHeartbeatCount: 0,
    schemaEnforcementFailed: false,
    incompleteStream: false,
  }
}

export interface ParsedFinishSignal {
  sawFinish: boolean
  finishReason: string | null
  schemaEnforcementFailed: boolean
}

function readNonEmptyStr(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

const EMPTY_FINISH_SIGNAL: ParsedFinishSignal = {
  sawFinish: false,
  finishReason: null,
  schemaEnforcementFailed: false,
}

function extractTypedEventFinishSignal(obj: Record<string, unknown>): ParsedFinishSignal | null {
  const objType = readNonEmptyStr(obj.type)
  if (!objType) return null
  if (objType === "message_stop") {
    return { sawFinish: true, finishReason: null, schemaEnforcementFailed: false }
  }
  if (objType === "message_delta") {
    const delta = obj.delta && typeof obj.delta === "object" ? (obj.delta as Record<string, unknown>) : null
    const stopReason = readNonEmptyStr(delta?.stop_reason)
    if (!stopReason) return null
    return { sawFinish: true, finishReason: stopReason, schemaEnforcementFailed: stopReason === "schema_enforcement_failed" }
  }
  if (objType === "response.completed" || objType === "response.incomplete") {
    const resp = obj.response && typeof obj.response === "object" ? (obj.response as Record<string, unknown>) : null
    const incomplete =
      resp?.incomplete_details && typeof resp.incomplete_details === "object"
        ? readNonEmptyStr((resp.incomplete_details as Record<string, unknown>).reason)
        : null
    const reason = incomplete ?? readNonEmptyStr(resp?.status) ?? (objType === "response.completed" ? "completed" : "incomplete")
    return { sawFinish: true, finishReason: reason, schemaEnforcementFailed: false }
  }
  return null
}

/** 从单帧已解析 SSE JSON 提取各家终止信号与停止原因。 */
export function extractFinishSignalFromParsed(parsed: unknown): ParsedFinishSignal {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_FINISH_SIGNAL
  const obj = parsed as Record<string, unknown>

  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const reason = readNonEmptyStr((obj.choices[0] as Record<string, unknown> | undefined)?.finish_reason)
    if (reason) return { sawFinish: true, finishReason: reason, schemaEnforcementFailed: reason === "schema_enforcement_failed" }
  }

  const typed = extractTypedEventFinishSignal(obj)
  if (typed) return typed

  if (Array.isArray(obj.candidates) && obj.candidates.length > 0) {
    const reason = readNonEmptyStr((obj.candidates[0] as Record<string, unknown> | undefined)?.finishReason)
    if (reason) return { sawFinish: true, finishReason: reason, schemaEnforcementFailed: false }
  }

  if (obj.done === true) {
    return { sawFinish: true, finishReason: readNonEmptyStr(obj.done_reason) ?? "stop", schemaEnforcementFailed: false }
  }
  return EMPTY_FINISH_SIGNAL
}

/** 结合帧解析结果更新流完整性状态。 */
export function recordStreamIntegrityFrame(
  state: StreamIntegrityState,
  parsed: unknown,
  emittedTextChars: number,
  isKeepaliveHeartbeat = false,
): ParsedFinishSignal {
  if (emittedTextChars > 0) {
    state.meaningfulOutputChars += emittedTextChars
  }
  if (isKeepaliveHeartbeat) {
    state.keepaliveHeartbeatCount += 1
  }
  const signal = extractFinishSignalFromParsed(parsed)
  if (signal.sawFinish) {
    state.sawFinishSignal = true
  }
  if (signal.finishReason) {
    state.finishReason = signal.finishReason
  }
  if (signal.schemaEnforcementFailed) {
    state.schemaEnforcementFailed = true
  }
  return signal
}

type StreamCompletionVerdict =
  | { kind: "ok" }
  | { kind: "incomplete_error"; error: IncompleteStreamError }
  | { kind: "incomplete_warn"; message: string }

/**
 * 在 SSE 字节流 EOF 时评估完整性：
 * - 见到终止信号（`[DONE]` / `finish_reason` / `stop_reason` / `message_stop` / `response.completed` / `finishReason`）→ `ok`；
 * - 缺失终止信号时：官方直连端点返回 `incomplete_error`（Fail-Closed），`custom` 兼容网关返回 `incomplete_warn` 并标记 `incompleteStream = true`。
 */
function evaluateStreamCompletion(
  state: StreamIntegrityState,
  opts: { provider: string; validDataFrames: number; sawDoneSentinel: boolean },
): StreamCompletionVerdict {
  if (opts.sawDoneSentinel) {
    state.sawFinishSignal = true
    if (!state.finishReason) state.finishReason = "stop"
  }
  if (state.sawFinishSignal) {
    return { kind: "ok" }
  }
  // 零帧且零正文（例如空响应体由其他边界逻辑兜底）不误判为截断流
  if (opts.validDataFrames === 0 && state.meaningfulOutputChars === 0) {
    return { kind: "ok" }
  }
  state.incompleteStream = true
  if (isOfficialStrictFinishProvider(opts.provider)) {
    return {
      kind: "incomplete_error",
      error: new IncompleteStreamError(
        `模型流式响应异常截断（未收到终止信号，已接收 ${state.meaningfulOutputChars} 字符）。请重试或检查网络代理稳定性。`,
        {
          provider: opts.provider,
          finishReason: state.finishReason,
          meaningfulOutputChars: state.meaningfulOutputChars,
        },
      ),
    }
  }
  return {
    kind: "incomplete_warn",
    message: `自定义兼容网关未返回流终止信号（已接收 ${state.meaningfulOutputChars} 字符），已标记为不完整草稿（禁止自动接受）。`,
  }
}

export interface BoundedReadOptions {
  maxBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

async function drainBoundedReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  shouldStop: () => boolean,
  cancelReaderQuietly: () => void,
): Promise<string> {
  const decoder = new TextDecoder()
  const chunks: string[] = []
  const deadline = Date.now() + timeoutMs
  let totalBytes = 0
  let truncated = false
  while (!shouldStop()) {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      cancelReaderQuietly()
      break
    }
    const raceResult = await raceWithTimeoutAndAbort(reader.read(), remainingMs, signal)
    if (raceResult.kind !== "value") {
      cancelReaderQuietly()
      break
    }
    const { done, value } = raceResult.result
    if (done) break
    if (!value || value.byteLength === 0) continue
    const remaining = maxBytes - totalBytes
    if (value.byteLength >= remaining) {
      chunks.push(decoder.decode(value.subarray(0, remaining), { stream: false }))
      truncated = value.byteLength > remaining
      cancelReaderQuietly()
      break
    }
    chunks.push(decoder.decode(value, { stream: true }))
    totalBytes += value.byteLength
  }
  if (!truncated && !shouldStop()) chunks.push(decoder.decode())
  return chunks.join("")
}

/**
 * 有界读取非 2xx 响应体文本：同时受 `maxBytes`（默认 32KB）与 `timeoutMs`（默认 8s）及 `AbortSignal` 约束，
 * 防止挂起或巨型错误体无限阻塞重试或错误回报路径。
 */
export async function readResponseTextBounded(
  response: Response,
  opts: BoundedReadOptions = {},
): Promise<string> {
  const maxBytes = resolvePositiveInt(opts.maxBytes, DEFAULT_ERROR_BODY_MAX_BYTES)
  const timeoutMs = resolvePositiveInt(opts.timeoutMs, DEFAULT_ERROR_BODY_TIMEOUT_MS)
  if (opts.signal?.aborted) return ""

  const body = response.body
  if (!body || typeof body.getReader !== "function") {
    return await readResponseTextFallbackWithTimeout(response, maxBytes, timeoutMs, opts.signal)
  }

  const reader = body.getReader()
  let stopped = false
  const cancelReaderQuietly = () => {
    void reader.cancel().catch((err) => {
      logger.warn("llm-stream-integrity", "failed to cancel bounded response reader", {
        error: toErrorMessage(err),
      })
    })
  }
  const stopAndCancel = () => {
    stopped = true
    cancelReaderQuietly()
  }
  const timer = setTimeout(stopAndCancel, timeoutMs)
  opts.signal?.addEventListener("abort", stopAndCancel, { once: true })

  try {
    return await drainBoundedReader(reader, maxBytes, timeoutMs, opts.signal, () => stopped, cancelReaderQuietly)
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", stopAndCancel)
    try {
      reader.releaseLock()
    } catch (err) {
      logger.warn("llm-stream-integrity", "failed to release bounded response reader lock", {
        error: toErrorMessage(err),
      })
    }
  }
}

async function raceWithTimeoutAndAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ kind: "value"; result: T } | { kind: "timeout" } | { kind: "abort" }> {
  if (signal?.aborted) return { kind: "abort" }
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve({ kind: "timeout" })
    }, timeoutMs)
    const onAbort = () => {
      cleanup()
      resolve({ kind: "abort" })
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (result) => {
        cleanup()
        resolve({ kind: "value", result })
      },
      (err) => {
        cleanup()
        reject(err)
      },
    )
  })
}

async function readResponseTextFallbackWithTimeout(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const res = await raceWithTimeoutAndAbort(response.text(), timeoutMs, signal)
  if (res.kind !== "value") return ""
  const text = res.result
  return text.length > maxBytes ? text.slice(0, maxBytes) : text
}

/** 创建带总时长上限的组合 AbortSignal，并与外部取消信号联动清理。 */
export function createTotalTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): {
  combinedSignal: AbortSignal | undefined
  isTimeoutFired: () => boolean
  cleanup: () => void
} {
  let combinedSignal = signal
  let timeoutController: AbortController | undefined
  let timeoutFired = false
  let onSignalAbort: (() => void) | undefined
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  if (typeof AbortSignal.timeout === "function") {
    timeoutController = new AbortController()
    timeoutId = setTimeout(() => {
      timeoutFired = true
      timeoutController?.abort()
    }, timeoutMs)
    if (signal) {
      onSignalAbort = () => {
        clearTimeout(timeoutId)
        timeoutController?.abort()
      }
      if (signal.aborted) onSignalAbort()
      else signal.addEventListener("abort", onSignalAbort)
    }
    combinedSignal = timeoutController.signal
  }

  return {
    combinedSignal,
    isTimeoutFired: () => timeoutFired,
    cleanup: () => {
      if (onSignalAbort && signal) signal.removeEventListener("abort", onSignalAbort)
      if (timeoutId !== undefined) clearTimeout(timeoutId)
    },
  }
}

export interface FinalizeHttpSseStreamParams {
  integrity: StreamIntegrityState
  provider: string
  validDataFrames: number
  sawDoneSentinel: boolean
  schemaEnforcementFailed: boolean
  contentCharsEmitted: number
  reasoningCharsObserved: number
  signal?: AbortSignal
  combinedSignal?: AbortSignal
  onSchemaEnforcementFailed: () => void
  onIncompleteWarn: (message: string, meaningfulOutputChars: number) => void
  onError: (error: Error) => void
  onDone: () => void
}

/** 统一收敛 SSE EOF 后的完整性判定（schema_enforcement_failed / reasoning-only / Finish Signal / onDone）。 */
export function finalizeHttpSseStream(params: FinalizeHttpSseStreamParams): void {
  if (params.schemaEnforcementFailed) {
    params.onSchemaEnforcementFailed()
    params.onError(new Error("Anthropic schema_enforcement_failed: 服务端严格 Schema 校验失败，本会话已自动降级为非严格模式。"))
    return
  }
  if (params.contentCharsEmitted === 0 && params.reasoningCharsObserved > 0) {
    params.onError(new Error(
      `模型只输出了 ${params.reasoningCharsObserved.toLocaleString()} 字符的思考内容，但没有输出正文。` +
      `这通常表示接口触发了思考 token 上限、模型没有从思考阶段切换到正式回答，或当前兼容接口的流式输出不完整。` +
      `请缩短输入、提高 max_tokens，或在设置里切换其他模型后重试。`,
    ))
    return
  }
  const verdict = evaluateStreamCompletion(params.integrity, {
    provider: params.provider,
    validDataFrames: params.validDataFrames,
    sawDoneSentinel: params.sawDoneSentinel,
  })
  if (verdict.kind === "incomplete_error") {
    params.onError(verdict.error)
    return
  }
  if (verdict.kind === "incomplete_warn") {
    logger.warn("LlmClient", verdict.message, {
      provider: params.provider,
      meaningfulOutputChars: params.integrity.meaningfulOutputChars,
    })
    params.onIncompleteWarn(verdict.message, params.integrity.meaningfulOutputChars)
  }
  if (params.signal && !params.signal.aborted) markAbortSignalOrigin(params.signal, "done")
  if (params.combinedSignal && !params.combinedSignal.aborted) markAbortSignalOrigin(params.combinedSignal, "done")
  params.onDone()
}
