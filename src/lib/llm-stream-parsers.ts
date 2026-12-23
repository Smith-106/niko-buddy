// SPDX-License-Identifier: GPL-3.0-only

/**
 * llm-stream-parsers.ts — SSE 流式解析内聚块（M10-1 自 llm-providers.ts 剥离）。
 *
 * OpenAI chat.completions / Responses / Anthropic 三条 wire 的文本增量、
 * 工具调用增量与用量解析。纯函数 + 闭包工厂，无外部依赖、无新依赖。
 */

import { extractFinishSignalFromParsed } from "./llm-stream-integrity"

/** 流式响应里的原生工具调用增量（与 agent 的 ToolCallDelta 同构）。 */
export interface StreamToolCallDelta {
  index: number
  id?: string
  name?: string
  arguments?: string
  /** Anthropic `max_tokens` 截断导致挂起的 `tool_use` 块被主动闭合时置 true。 */
  truncated?: boolean
}

/**
 * 流式响应的用量统计。
 *
 * 缓存字段的语义**因厂商而异**，不能一概相加：
 *   - Anthropic：`input_tokens` **不包含**缓存部分，总量 = input + cacheRead + cacheWrite
 *   - OpenAI：`prompt_tokens` **已包含**缓存部分，cached 是其子集，不能再加
 * 提取器负责把各家差异归一到这里，调用方拿到的 `input` 已经是「总输入」。
 */
export interface StreamUsage {
  /** 总输入 token（含缓存部分）。 */
  input: number
  output: number
  /** 命中缓存的输入 token（从缓存读，低价或不计费）。 */
  cachedInput?: number
  /** 写入缓存的输入 token（Anthropic 特有，首次写入有溢价）。 */
  cacheWriteInput?: number
}

export type ParsedSsePayload =
  | { ok: true; value: unknown }
  | { ok: false; skipped: boolean; error?: unknown }

/**
 * AUD-P10: Parses an SSE `data: ...` JSON payload once per line so text, usage,
 * tool-call, thinking, and reasoning extractors reuse the same parsed object.
 */
export function parseSseDataPayload(line: string): ParsedSsePayload {
  if (!line.startsWith("data:")) return { ok: false, skipped: true }
  const raw = line.slice(5)
  const data = (raw.startsWith(" ") ? raw.slice(1) : raw).trim()
  if (!data || data === "[DONE]") return { ok: false, skipped: true }
  try {
    return { ok: true, value: JSON.parse(data) }
  } catch (error) {
    return { ok: false, skipped: false, error }
  }
}

export interface SseStreamTracker {
  currentEvent?: string
  validDataFrames: number
  badJsonFrames: number
  lastBadJsonError?: string
  sawDoneSentinel?: boolean
  sawFinishSignal?: boolean
  finishReason?: string | null
  schemaEnforcementFailed?: boolean
}

export type SseLineOutcome =
  | { kind: "ignore" }
  | { kind: "data"; value: unknown }
  | { kind: "bad_json"; error: unknown }
  | { kind: "stream_error"; message: string }

function extractNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function formatErrorCode(code: unknown): string | null {
  if (typeof code === "number" && Number.isFinite(code)) {
    return code >= 100 && code <= 599 ? `HTTP ${code}` : String(code)
  }
  return extractNonEmptyString(code)
}

function formatStructuredErrorObject(
  errObj: Record<string, unknown>,
  extraTag?: string,
): string | null {
  const code = formatErrorCode(errObj.code)
  const status = formatErrorCode(errObj.status)
  const type = extractNonEmptyString(errObj.type)
  const message =
    extractNonEmptyString(errObj.message) ??
    extractNonEmptyString(errObj.detail) ??
    extractNonEmptyString(errObj.reason) ??
    extractNonEmptyString(errObj.error)

  const tags: string[] = []
  for (const tag of [extraTag, code, status, type]) {
    if (tag && !tags.includes(tag)) tags.push(tag)
  }
  if (!message && tags.length === 0) return null
  const prefix = tags.length > 0 ? `SSE stream error (${tags.join(", ")})` : "SSE stream error"
  return message ? `${prefix}: ${message}` : prefix
}

function isErrorSseEventType(sseEventType?: string): boolean {
  if (!sseEventType) return false
  const normalized = sseEventType.trim().toLowerCase()
  return normalized === "error" || normalized === "response.failed" || normalized === "response.error"
}

/**
 * DEF-W2-043: 统一识别 HTTP 200 SSE 流内错误帧，覆盖 Anthropic (`type: "error"`),
 * OpenAI Chat / Compatible / Gemini (`error` 对象及数组包裹), OpenAI Responses API
 * (`response.failed` / `response.error` / `response.status === "failed"`), 以及 SSE `event: error` 行。
 */
function extractInlineErrorField(obj: Record<string, unknown>): string | null {
  if (obj.error === undefined || obj.error === null || obj.error === false) return null
  if (typeof obj.error === "string") {
    const msg = extractNonEmptyString(obj.error)
    if (!msg) return null
    const extra = formatErrorCode(obj.code) ?? extractNonEmptyString(obj.type) ?? undefined
    return extra && extra !== "error" ? `SSE stream error (${extra}): ${msg}` : `SSE stream error: ${msg}`
  }
  if (typeof obj.error === "object" && !Array.isArray(obj.error)) {
    return formatStructuredErrorObject(obj.error as Record<string, unknown>) ?? "SSE stream error: upstream error payload"
  }
  return null
}

function extractResponseFailureError(
  obj: Record<string, unknown>,
  objType: string | undefined,
): string | null {
  const responseObj =
    obj.response && typeof obj.response === "object" && !Array.isArray(obj.response)
      ? (obj.response as Record<string, unknown>)
      : null
  const isResponseFailed =
    objType === "response.failed" ||
    objType === "response.error" ||
    extractNonEmptyString(responseObj?.status)?.toLowerCase() === "failed"
  if (!isResponseFailed) return null
  const tag = objType ?? "response.failed"
  const respErr = responseObj?.error
  if (respErr && typeof respErr === "object" && !Array.isArray(respErr)) {
    return formatStructuredErrorObject(respErr as Record<string, unknown>, tag) ?? `SSE stream error (${tag})`
  }
  if (typeof respErr === "string" && respErr.trim()) return `SSE stream error (${tag}): ${respErr.trim()}`
  const incompleteReason =
    responseObj?.incomplete_details && typeof responseObj.incomplete_details === "object"
      ? extractNonEmptyString((responseObj.incomplete_details as Record<string, unknown>).reason)
      : null
  if (incompleteReason) return `SSE stream error (${tag}): ${incompleteReason}`
  return formatStructuredErrorObject(obj, tag) ?? `SSE stream error (${tag})`
}

export function extractSseErrorEvent(parsed: unknown, sseEventType?: string): string | null {
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = extractSseErrorEvent(item, sseEventType)
      if (found) return found
    }
    return isErrorSseEventType(sseEventType)
      ? `SSE stream error (${sseEventType!.trim().toLowerCase()})`
      : null
  }

  const errorEvent = isErrorSseEventType(sseEventType)
  const normalizedEvent = sseEventType?.trim().toLowerCase()
  if (!parsed || typeof parsed !== "object") {
    if (!errorEvent) return null
    const text = extractNonEmptyString(parsed)
    return text ? `SSE stream error (${normalizedEvent}): ${text}` : `SSE stream error (${normalizedEvent})`
  }

  const obj = parsed as Record<string, unknown>
  const inlineError = extractInlineErrorField(obj)
  if (inlineError) return inlineError

  const objType = extractNonEmptyString(obj.type)?.toLowerCase()
  if (objType === "error") return formatStructuredErrorObject(obj, "error") ?? "SSE stream error (error)"

  const responseFailure = extractResponseFailureError(obj, objType)
  if (responseFailure) return responseFailure

  if (!errorEvent) return null
  const formatted = formatStructuredErrorObject(obj, normalizedEvent)
  if (formatted) return formatted
  try {
    return `SSE stream error (${normalizedEvent}): ${JSON.stringify(obj).slice(0, 300)}`
  } catch (err) {
    console.warn("[llm-stream-parsers] failed to serialize SSE error payload:", err instanceof Error ? err.message : String(err))
    return `SSE stream error (${normalizedEvent})`
  }
}

export function createSseStreamTracker(): SseStreamTracker {
  return {
    currentEvent: undefined,
    validDataFrames: 0,
    badJsonFrames: 0,
  }
}

function recordTrackerFinishSignal(tracker: SseStreamTracker, parsed: unknown): void {
  const finishSig = extractFinishSignalFromParsed(parsed)
  if (finishSig.sawFinish) tracker.sawFinishSignal = true
  if (finishSig.finishReason) tracker.finishReason = finishSig.finishReason
  if (finishSig.schemaEnforcementFailed) tracker.schemaEnforcementFailed = true
}

function consumeTrimmedSseStreamLine(tracker: SseStreamTracker, trimmed: string): SseLineOutcome {
  if (!trimmed) {
    // SSE 协议以空行作为事件边界，重置当前 event 类型
    tracker.currentEvent = undefined
    return { kind: "ignore" }
  }
  if (trimmed.startsWith(":")) {
    return { kind: "ignore" }
  }
  if (trimmed.startsWith("event:")) {
    const eventName = trimmed.slice(6).trim().toLowerCase()
    tracker.currentEvent = eventName || undefined
    return { kind: "ignore" }
  }
  if (trimmed.startsWith("id:") || trimmed.startsWith("retry:")) {
    return { kind: "ignore" }
  }
  if (trimmed.startsWith("data:")) {
    const raw = trimmed.slice(5)
    const data = (raw.startsWith(" ") ? raw.slice(1) : raw).trim()
    if (!data) return { kind: "ignore" }
    if (data === "[DONE]") {
      tracker.currentEvent = undefined
      tracker.sawDoneSentinel = true
      tracker.sawFinishSignal = true
      return { kind: "ignore" }
    }
    try {
      const parsed: unknown = JSON.parse(data)
      const streamError = extractSseErrorEvent(parsed, tracker.currentEvent)
      if (streamError !== null) {
        return { kind: "stream_error", message: streamError }
      }
      recordTrackerFinishSignal(tracker, parsed)
      tracker.validDataFrames += 1
      return { kind: "data", value: parsed }
    } catch (error) {
      if (isErrorSseEventType(tracker.currentEvent)) {
        return {
          kind: "stream_error",
          message: `SSE stream error (${tracker.currentEvent}): ${data.slice(0, 300)}`,
        }
      }
      tracker.badJsonFrames += 1
      tracker.lastBadJsonError = error instanceof Error ? error.message : String(error)
      return { kind: "bad_json", error }
    }
  }
  // 兜底：部分代理/网关在 HTTP 200 下直接返回裸 JSON 错误对象（无 data: 前缀）
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const streamError = extractSseErrorEvent(parsed, tracker.currentEvent)
      if (streamError !== null) {
        return { kind: "stream_error", message: streamError }
      }
    } catch (error) {
      console.warn(
        "[llm-stream-parsers] failed to parse non-SSE JSON body candidate:",
        error instanceof Error ? error.message : String(error),
      )
    }
  }
  return { kind: "ignore" }
}

/**
 * 消费单行原始 SSE 文本，维护当前 `event:` 类型、有效帧计数与坏 JSON 计数，
 * 并在命中流内错误帧时立即返回 `stream_error` 以中止流并交给上游弹性重试。
 */
export function consumeSseStreamLine(tracker: SseStreamTracker, rawLine: string): SseLineOutcome {
  return consumeTrimmedSseStreamLine(tracker, rawLine.trim())
}

/**
 * 若流中收到的所有非空 `data:` 行（排除 `[DONE]`）均解析失败且全程零有效输出，
 * 返回明确解析错误，避免损坏/截断流以清洁 `onDone()` 静默结束。
 */
export function getSseStreamEndError(
  tracker: SseStreamTracker,
  hasMeaningfulOutput: boolean,
): Error | null {
  if (tracker.badJsonFrames > 0 && tracker.validDataFrames === 0 && !hasMeaningfulOutput) {
    const detail = tracker.lastBadJsonError ? ` (${tracker.lastBadJsonError})` : ""
    return new Error(
      `SSE stream parse error: all ${tracker.badJsonFrames} data frame(s) failed JSON parsing with no valid output${detail}`,
    )
  }
  return null
}

export interface SseByteStreamOptions {
  reader: ReadableStreamDefaultReader<Uint8Array>
  decoder: TextDecoder
  onChunk?: () => void
  onHeartbeat?: () => void
  onData: (trimmedLine: string, parsed: unknown) => boolean
  onBadJson?: (error: unknown) => void
  onCancelError?: (error: unknown) => void
}

export type SseByteStreamResult =
  | { kind: "stream_error"; error: Error }
  | { kind: "eof"; tracker: SseStreamTracker; hasMeaningfulOutput: boolean }

/**
 * 统一驱动 HTTP SSE 字节流读取：按行解码、识别流内错误帧并立即取消 reader、
 * 累计坏 JSON 帧与有效输出标记，供 `llm-client.ts` 保持精简与单源一致性。
 */
export async function readSseByteStream(opts: SseByteStreamOptions): Promise<SseByteStreamResult> {
  const tracker = createSseStreamTracker()
  let lineBuffer = ""
  let hasMeaningfulOutput = false

  const abortStream = async (message: string): Promise<SseByteStreamResult> => {
    if (typeof opts.reader.cancel === "function") {
      await opts.reader.cancel().catch((cancelErr) => {
        if (opts.onCancelError) {
          opts.onCancelError(cancelErr)
        } else {
          console.warn(
            "[llm-stream-parsers] failed to cancel SSE reader after stream error:",
            cancelErr instanceof Error ? cancelErr.message : String(cancelErr),
          )
        }
      })
    }
    return { kind: "stream_error", error: new Error(message) }
  }

  const processLine = (rawLine: string): string | null => {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith(":")) {
      opts.onHeartbeat?.()
      return null
    }
    const outcome = consumeTrimmedSseStreamLine(tracker, trimmed)
    if (outcome.kind === "ignore") return null
    if (outcome.kind === "stream_error") return outcome.message
    if (outcome.kind === "bad_json") {
      opts.onBadJson?.(outcome.error)
      return null
    }
    if (outcome.kind === "data") {
      if (opts.onData(trimmed, outcome.value)) {
        hasMeaningfulOutput = true
      }
    }
    return null
  }

  while (true) {
    const { done, value } = await opts.reader.read()
    opts.onChunk?.()
    if (done) {
      if (lineBuffer.length > 0) {
        const errMsg = processLine(lineBuffer)
        if (errMsg !== null) return await abortStream(errMsg)
      }
      return { kind: "eof", tracker, hasMeaningfulOutput }
    }
    const text = lineBuffer + opts.decoder.decode(value, { stream: true })
    const lines = text.split("\n")
    lineBuffer = lines.pop() ?? ""
    for (const line of lines) {
      const errMsg = processLine(line)
      if (errMsg !== null) return await abortStream(errMsg)
    }
  }
}

function resolveParsedPayload(line: string, preParsed: unknown, parserName: string): unknown | null {
  if (preParsed !== undefined) return preParsed
  const sse = parseSseDataPayload(line)
  if (!sse.ok) {
    if (!sse.skipped) {
      console.warn(
        `[llm-stream-parsers] ${parserName} failed:`,
        sse.error instanceof Error ? sse.error.message : String(sse.error),
      )
    }
    return null
  }
  return sse.value
}

export function parseOpenAiLine(line: string, preParsed?: unknown): string | null {
  const parsed = resolveParsedPayload(line, preParsed, "parseOpenAiLine") as {
    choices?: Array<{ delta?: { content?: string } }>
  } | null
  if (!parsed) return null
  return parsed.choices?.[0]?.delta?.content ?? null
}

/**
 * OpenAI 兼容 chat.completions 的流式 tool_calls 增量。
 * 网关通常把首帧 index/id/name 与后续 arguments 片段分开推，这里原样透传。
 */
export function parseOpenAiToolDelta(line: string, preParsed?: unknown): StreamToolCallDelta[] | null {
  const parsed = resolveParsedPayload(line, preParsed, "parseOpenAiToolDelta") as {
    choices?: Array<{
      delta?: {
        tool_calls?: Array<{
          index?: number
          id?: string
          type?: string
          function?: { name?: string; arguments?: string }
        }>
      }
    }>
  } | null
  if (!parsed) return null
  const raw = parsed.choices?.[0]?.delta?.tool_calls
  if (!raw || raw.length === 0) return null
  return raw.map((call, fallbackIndex) => ({
    index: typeof call.index === "number" ? call.index : fallbackIndex,
    ...(call.id ? { id: call.id } : {}),
    ...(call.function?.name ? { name: call.function.name } : {}),
    ...(typeof call.function?.arguments === "string" ? { arguments: call.function.arguments } : {}),
  }))
}

function pickCachedTokens(usage: {
  prompt_tokens_details?: { cached_tokens?: number }
  input_tokens_details?: { cached_tokens?: number }
  prompt_cache_hit_tokens?: number
}, order: "chat" | "responses" = "chat"): number | undefined {
  const candidates =
    order === "responses"
      ? [
          usage.input_tokens_details?.cached_tokens,
          usage.prompt_tokens_details?.cached_tokens,
          usage.prompt_cache_hit_tokens,
        ]
      : [
          usage.prompt_tokens_details?.cached_tokens,
          usage.input_tokens_details?.cached_tokens,
          usage.prompt_cache_hit_tokens,
        ]
  let sawZero = false
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) {
      if (value > 0) return value
      if (value === 0) sawZero = true
    }
  }
  return sawZero ? 0 : undefined
}

export function extractOpenAiUsage(line: string, preParsed?: unknown): StreamUsage | null {
  const parsed = resolveParsedPayload(line, preParsed, "extractOpenAiUsage") as {
    usage?: {
      prompt_tokens?: number
      input_tokens?: number
      completion_tokens?: number
      output_tokens?: number
      /** OpenAI 的 prompt_tokens 已包含缓存部分，cached 是子集。 */
      prompt_tokens_details?: { cached_tokens?: number }
      /** 部分兼容网关返回 input_tokens_details.cached_tokens。 */
      input_tokens_details?: { cached_tokens?: number }
      /** DeepSeek 缓存命中字段（hit + miss = prompt_tokens）。 */
      prompt_cache_hit_tokens?: number
      prompt_cache_miss_tokens?: number
    }
  } | null
  if (!parsed?.usage) return null
  const u = parsed.usage
  const cached = pickCachedTokens(u, "chat")
  const input =
    u.prompt_tokens ??
    u.input_tokens ??
    (typeof u.prompt_cache_hit_tokens === "number" || typeof u.prompt_cache_miss_tokens === "number"
      ? (u.prompt_cache_hit_tokens ?? 0) + (u.prompt_cache_miss_tokens ?? 0)
      : 0)
  const output = u.completion_tokens ?? u.output_tokens ?? 0
  return {
    input,
    output,
    ...(cached !== undefined ? { cachedInput: cached } : {}),
  }
}

/**
 * Responses 文本增量解析器。
 *
 * 必须是「一请求一实例」：`response.completed` 里的最终文本只能在没有收到任何
 * `response.output_text.delta` 时兜底，否则整段正文会被拼第二遍（无状态版本
 * 的注释写着「调用方会忽略重复文本」，但调用方只是逐段拼接，并没有去重）。
 */
export function createResponsesTextParser(): (line: string, preParsed?: unknown) => string | null {
  let sawDelta = false
  // 终稿是否已经交出：乱序网关可能先推 completed 再推 delta，那个时候
  // delta 不能再拼（否则调用方拿到「全文 + 增量」）。
  let emittedFinal = false
  return (line: string, preParsed?: unknown) => {
    const parsed = resolveParsedPayload(line, preParsed, "createResponsesTextParser") as {
      type?: string
      delta?: string
      response?: {
        output_text?: string
        output?: Array<{ content?: Array<{ type?: string; text?: string }> }>
      }
    } | null
    if (!parsed) return null
    if (parsed.type === "response.output_text.delta") {
      if (emittedFinal) return null
      if (typeof parsed.delta !== "string" || parsed.delta.length === 0) return null
      sawDelta = true
      return parsed.delta
    }
    if (parsed.type === "response.completed") {
      if (sawDelta || emittedFinal) return null
      const fromOutput = (parsed.response?.output ?? [])
        .flatMap((item) => item.content ?? [])
        .filter((block) => block.type === "output_text" && typeof block.text === "string")
        .map((block) => block.text as string)
        .join("")
      const text = fromOutput.length > 0
        ? fromOutput
        : typeof parsed.response?.output_text === "string"
          ? parsed.response.output_text
          : ""
      if (text.length === 0) return null
      sawDelta = true
      emittedFinal = true
      return text
    }
    return null
  }
}

/**
 * Responses API 的流式工具调用增量。
 *
 * 事件序列（OpenAI Responses 语义）：
 *   response.output_item.added            → { item: { type:"function_call", id, call_id, name } }
 *   response.function_call_arguments.delta → { item_id, delta }（arguments 分片）
 *   response.function_call_arguments.done  → 完整 arguments（幂等兜底）
 *
 * 与 chat.completions 不同：这里的 index 是「输出条目序号」，而 delta 事件只带
 * `item_id`，所以用 item_id → index 的本地映射表保住同一次工具调用归到同一槽位。
 */
export function createResponsesToolDeltaParser(): (line: string, preParsed?: unknown) => StreamToolCallDelta[] | null {
  const itemIndex = new Map<string, number>()
  // 每个槽位三态：无 / 只有分片（sawDelta）/ 已有完整 arguments（haveFull）。
  // 三者互斥地决定 delta 与 done 的取舍。
  const sawDelta = new Set<number>()
  const haveFull = new Set<number>()
  let nextIndex = 0
  // 最近一次 output_item.added 分配的槽位：部分网关的 arguments delta 只带
  // 自己的序号/不重复 item_id，缺失时归到“最新一个尚未结束的调用”比统统
  // 归到 index 0 更接近真实语义（否则第二个调用的参数会污染第一个）。
  let lastIndex = 0
  const indexFor = (itemId: string | undefined, explicit?: number): number => {
    // 已建立的别名不再改挂：一个调用只能属于一个槽位，否则其分片会裂成两截
    const known = itemId ? itemIndex.get(itemId) : undefined
    if (known !== undefined) return known
    // output_index 是官方槽位序号，首次出现时以它为准（并行调用交错时唯一可靠的归并键）
    if (typeof explicit === "number" && explicit >= 0) {
      if (explicit >= nextIndex) nextIndex = explicit + 1
      if (itemId) itemIndex.set(itemId, explicit)
      lastIndex = explicit
      return explicit
    }
    if (!itemId) return lastIndex
    const assigned = nextIndex
    nextIndex += 1
    itemIndex.set(itemId, assigned)
    lastIndex = assigned
    return assigned
  }
  return (line: string, preParsed?: unknown) => {
    const parsed = resolveParsedPayload(line, preParsed, "createResponsesToolDeltaParser") as {
      type?: string
      item_id?: string
      output_index?: number
      delta?: string
      arguments?: string
      item?: {
        id?: string
        type?: string
        call_id?: string
        name?: string
        arguments?: string
      }
    } | null
    if (!parsed) return null
    if (parsed.type === "response.output_item.added" && parsed.item?.type === "function_call") {
      // item.id 是后续 delta 的关联键；缺失时退回 call_id
      const keys = [parsed.item.id, parsed.item.call_id].filter(
        (key): key is string => typeof key === "string" && key.length > 0,
      )
      // 两个键都没有时也要占一个独立槽位，否则两个匿名调用会共用 lastIndex
      const index = keys.length === 0 && !parsed.output_index
        ? nextIndex++
        : indexFor(keys[0], parsed.output_index)
      lastIndex = index
      // 两个键互为别名：官方 delta 的 item_id 是 item.id，但多数网关同时回传 call_id
      for (const key of keys) itemIndex.set(key, index)
      const fullArguments = typeof parsed.item.arguments === "string" && parsed.item.arguments.length > 0
        ? parsed.item.arguments
        : undefined
      // added 上的 arguments 只是一个**片段**（官方语义下是 ""）：算作已见分片，
      // 不能当成终态 haveFull —— 否则「先给前缀再推增量」的网关会被截断。
      // 它也不会再被 .done 重复拼一遍（done 看到 sawDelta 就丢弃）。
      if (fullArguments !== undefined) sawDelta.add(index)
      return [{
        index,
        ...(parsed.item.call_id ? { id: parsed.item.call_id } : parsed.item.id ? { id: parsed.item.id } : {}),
        ...(parsed.item.name ? { name: parsed.item.name } : {}),
        ...(fullArguments !== undefined ? { arguments: fullArguments } : {}),
      }]
    }
    if (parsed.type === "response.function_call_arguments.delta") {
      if (typeof parsed.delta !== "string" || parsed.delta.length === 0) return null
      const index = indexFor(parsed.item_id, parsed.output_index)
      // 已拿到完整 arguments 后到的分片一律丢弃，否则全量 + 分片会拼成非法 JSON
      if (haveFull.has(index)) return null
      sawDelta.add(index)
      return [{ index, arguments: parsed.delta }]
    }
    if (parsed.type === "response.function_call_arguments.done") {
      // done 给的是完整参数，不是增量：
      //   - 已有完整参数（added 带过）→ 丢弃
      //   - 已有分片 → 丢弃（再追加会重复拼接）
      //   - 只有 done（网关不推分片）→ 当一次全量交出
      if (typeof parsed.arguments !== "string" || parsed.arguments.length === 0) return null
      const index = indexFor(parsed.item_id, parsed.output_index)
      // done 一定意味着该调用的参数已结束：无论本次是否交出内容，都标记终态，
      // 让其后迟到的分片被丢弃（全量 + 分片拼在一起就是非法 JSON）。
      if (haveFull.has(index) || sawDelta.has(index)) {
        haveFull.add(index)
        return null
      }
      haveFull.add(index)
      return [{ index, arguments: parsed.arguments }]
    }
    return null
  }
}

export function extractResponsesUsage(line: string, preParsed?: unknown): StreamUsage | null {
  const parsed = resolveParsedPayload(line, preParsed, "extractResponsesUsage") as {
    type?: string
    response?: {
      usage?: {
        input_tokens?: number
        output_tokens?: number
        /** Responses 的 input_tokens 已包含缓存部分，cached 是子集。 */
        input_tokens_details?: { cached_tokens?: number }
        prompt_tokens_details?: { cached_tokens?: number }
        prompt_cache_hit_tokens?: number
      }
    }
  } | null
  if (parsed?.type === "response.completed" && parsed.response?.usage) {
    const u = parsed.response.usage
    const cached = pickCachedTokens(u, "responses")
    return {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      ...(cached !== undefined ? { cachedInput: cached } : {}),
    }
  }
  return null
}

export function parseAnthropicLine(line: string, preParsed?: unknown): string | null {
  const parsed = resolveParsedPayload(line, preParsed, "parseAnthropicLine") as {
    type?: string
    delta?: { type?: string; text?: string }
  } | null
  if (
    parsed?.type === "content_block_delta" &&
    parsed.delta?.type === "text_delta"
  ) {
    return parsed.delta.text ?? null
  }
  return null
}

export function extractAnthropicUsage(line: string, preParsed?: unknown): StreamUsage | null {
  const parsed = resolveParsedPayload(line, preParsed, "extractAnthropicUsage") as {
    type?: string
    message?: { usage?: Record<string, number> }
    usage?: Record<string, number>
  } | null
  if (!parsed) return null
  if (parsed.type === "message_start" && parsed.message?.usage) {
    const u = parsed.message.usage
    // Anthropic 的 input_tokens 不包含缓存部分，总量需相加；
    // 但明细要单独保留，否则无法统计缓存命中率。
    const hasCacheRead =
      typeof u.cache_read_input_tokens === "number"
      && Number.isFinite(u.cache_read_input_tokens)
      && u.cache_read_input_tokens >= 0
    const hasCacheWrite =
      typeof u.cache_creation_input_tokens === "number"
      && Number.isFinite(u.cache_creation_input_tokens)
      && u.cache_creation_input_tokens >= 0
    const cacheRead = hasCacheRead ? u.cache_read_input_tokens : 0
    const cacheWrite = hasCacheWrite ? u.cache_creation_input_tokens : 0
    const input = (u.input_tokens ?? 0) + cacheRead + cacheWrite
    // 上游显式回传 cache_read_input_tokens（含 0）或 cache_creation_input_tokens（冷写入读命中为 0）时，
    // 均须保留 cachedInput（含 0）以便命中率统计如实计入未命中请求。
    const hasCacheSignal = hasCacheRead || hasCacheWrite
    return {
      input,
      output: u.output_tokens ?? 0,
      ...(hasCacheSignal ? { cachedInput: cacheRead } : {}),
      ...(cacheWrite > 0 ? { cacheWriteInput: cacheWrite } : {}),
    }
  }
  if (parsed.type === "message_delta" && parsed.usage) {
    return { input: parsed.usage.input_tokens ?? 0, output: parsed.usage.output_tokens ?? 0 }
  }
  return null
}

/**
 * Anthropic Messages 流式工具调用增量解析。
 *
 * 协议（SSE）：
 *   content_block_start  { index, content_block: { type: "tool_use", id, name, input: {} } }
 *   content_block_delta  { index, delta: { type: "input_json_delta", partial_json } }
 *
 * 与 OpenAI 的差别：Anthropic 用 content block 的 `index` 定位工具块，
 * 参数以 partial_json 分片到达，需按 index 累积拼接（由上层负责拼接）。
 * 这里只负责把每个 SSE 行翻译成增量。
 */
export function parseAnthropicToolDelta(line: string, preParsed?: unknown): StreamToolCallDelta[] | null {
  const parsed = resolveParsedPayload(line, preParsed, "parseAnthropicToolDelta") as {
    type?: string
    index?: number
    content_block?: { type?: string; id?: string; name?: string }
    delta?: { type?: string; partial_json?: string }
  } | null
  if (!parsed) return null

  // 工具块开始：给出 id 与 name，参数为空（后续由 input_json_delta 累积）
  if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
    const block = parsed.content_block
    if (!block.name) return null
    return [{
      index: typeof parsed.index === "number" ? parsed.index : 0,
      ...(block.id ? { id: block.id } : {}),
      name: block.name,
      arguments: "",
    }]
  }

  // 参数分片
  if (
    parsed.type === "content_block_delta" &&
    parsed.delta?.type === "input_json_delta" &&
    typeof parsed.delta.partial_json === "string"
  ) {
    return [{
      index: typeof parsed.index === "number" ? parsed.index : 0,
      arguments: parsed.delta.partial_json,
    }]
  }

  return null
}

/**
 * 有状态 Anthropic 工具调用流解析器（一请求一实例）：
 * 在 `parseAnthropicToolDelta` 基础上追踪尚未收到 `content_block_stop` 的挂起 `tool_use` 块；
 * 当 `message_delta` 以 `stop_reason: "max_tokens"` 提前截断时主动闭合挂起块并标记 `truncated: true`。
 */
export function createAnthropicToolDeltaParser(): (line: string, preParsed?: unknown) => StreamToolCallDelta[] | null {
  const openToolBlocks = new Map<number, { id?: string; name: string }>()
  return (line: string, preParsed?: unknown) => {
    const parsed = resolveParsedPayload(line, preParsed, "createAnthropicToolDeltaParser") as {
      type?: string
      index?: number
      content_block?: { type?: string; id?: string; name?: string }
      delta?: { type?: string; partial_json?: string; stop_reason?: string }
    } | null
    if (!parsed) return null

    if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use" && parsed.content_block.name) {
      const idx = typeof parsed.index === "number" ? parsed.index : 0
      openToolBlocks.set(idx, { id: parsed.content_block.id, name: parsed.content_block.name })
      return parseAnthropicToolDelta(line, parsed)
    }
    if (parsed.type === "content_block_stop" && typeof parsed.index === "number") {
      openToolBlocks.delete(parsed.index)
      return null
    }
    if (parsed.type === "message_delta" && parsed.delta?.stop_reason === "max_tokens" && openToolBlocks.size > 0) {
      const closures: StreamToolCallDelta[] = []
      for (const [index, meta] of openToolBlocks) {
        closures.push({
          index,
          ...(meta.id ? { id: meta.id } : {}),
          name: meta.name,
          arguments: "",
          truncated: true,
        })
      }
      openToolBlocks.clear()
      return closures
    }
    return parseAnthropicToolDelta(line, parsed)
  }
}

/**
 * Google Gemini 流式工具调用增量解析。
 *
 * 协议（SSE，streamGenerateContent?alt=sse）：
 *   candidates[0].content.parts[] 中，functionCall 是**完整对象**：
 *     { functionCall: { name, args } }
 *
 * 与 OpenAI/Anthropic 的差别：Gemini 不流式分片参数，一次给完整 args 对象。
 * 所以这里把 args 序列化成一个完整 arguments 字符串，一次交付；
 * 上层按 index 累积时，后到的完整对象会覆盖前面的同名增量。
 * 每次 functionCall 用递增 index 区分（同一条消息里可能有多个）。
 */
export function parseGoogleToolDelta(line: string, preParsed?: unknown): StreamToolCallDelta[] | null {
  const parsed = resolveParsedPayload(line, preParsed, "parseGoogleToolDelta") as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          functionCall?: { name?: string; args?: Record<string, unknown> }
        }>
      }
    }>
  } | null
  if (!parsed) return null
  const parts = parsed.candidates?.[0]?.content?.parts
  if (!Array.isArray(parts)) return null

  const deltas: StreamToolCallDelta[] = []
  for (const part of parts) {
    const fc = part?.functionCall
    if (!fc?.name) continue
    deltas.push({
      index: deltas.length,
      name: fc.name,
      arguments: JSON.stringify(fc.args ?? {}),
    })
  }
  return deltas.length > 0 ? deltas : null
}

/**
 * Anthropic 扩展思考块（含回放凭证）。
 *
 * 为什么必须原样保留 `signature`：开了 `thinking` 的请求，Anthropic 要求后续
 * 请求中带 `tool_use` 的 assistant 回合必须同时带上产生它的 `thinking` 块，
 * 且 `signature` 一字不能改。缺了或改了 → 400。
 *
 * `redacted_thinking` 没有明文，只有加密的 `data`，同样必须原样回传。
 */
export interface AnthropicThinkingBlock {
  type: "thinking" | "redacted_thinking"
  /** `thinking` 块的明文思考内容（流式累积）。 */
  thinking?: string
  /** `thinking` 块的回放凭证，服务端签发，不可修改。 */
  signature?: string
  /** `redacted_thinking` 块的加密载荷。 */
  data?: string
}

/** 思考块的流式增量。 */
export type StreamThinkingDelta =
  | { kind: "block_start"; index: number; block: AnthropicThinkingBlock }
  | { kind: "text"; index: number; text: string }
  | { kind: "signature"; index: number; signature: string }

/**
 * Anthropic Messages 流式思考块增量解析。
 *
 * 协议（SSE）：
 *   content_block_start  { index, content_block: { type: "thinking", thinking: "" } }
 *   content_block_delta  { index, delta: { type: "thinking_delta",   thinking:  "..." } }
 *   content_block_delta  { index, delta: { type: "signature_delta",  signature: "..." } }
 *   content_block_start  { index, content_block: { type: "redacted_thinking", data: "..." } }
 *
 * 与工具块同构：用 content block 的 `index` 定位，文本与签名分片到达，
 * 拼接由上层负责。这里只把每个 SSE 行翻译成增量。
 */
export function parseAnthropicThinkingDelta(line: string, preParsed?: unknown): StreamThinkingDelta[] | null {
  const parsed = resolveParsedPayload(line, preParsed, "parseAnthropicThinkingDelta") as {
    type?: string
    index?: number
    content_block?: {
      type?: string
      thinking?: string
      signature?: string
      data?: string
    }
    delta?: { type?: string; thinking?: string; signature?: string }
  } | null
  if (!parsed) return null
  const index = typeof parsed.index === "number" ? parsed.index : 0

  if (parsed.type === "content_block_start") {
    const block = parsed.content_block
    if (block?.type === "thinking") {
      return [{ kind: "block_start", index, block: { type: "thinking", thinking: block.thinking ?? "" } }]
    }
    if (block?.type === "redacted_thinking") {
      // redacted 块的 data 在 start 里一次给全，没有后续 delta
      return [{ kind: "block_start", index, block: { type: "redacted_thinking", data: block.data ?? "" } }]
    }
    return null
  }

  if (parsed.type === "content_block_delta") {
    if (parsed.delta?.type === "thinking_delta" && typeof parsed.delta.thinking === "string") {
      return [{ kind: "text", index, text: parsed.delta.thinking }]
    }
    if (parsed.delta?.type === "signature_delta" && typeof parsed.delta.signature === "string") {
      return [{ kind: "signature", index, signature: parsed.delta.signature }]
    }
    return null
  }

  return null
}
