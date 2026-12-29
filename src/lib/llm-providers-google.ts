import { applyJsonSchemaOverride } from "./llm-schema-adapter"
import type { CachedToolConversion, ChatMessage, ContentBlock, RequestOverrides, StreamUsage } from "./llm-providers-shared"
import { getCachedConvertedTools, sanitizeToolSchema } from "./llm-providers-shared"
import { extractSseErrorEvent, parseSseDataPayload } from "./llm-stream-parsers"
import { logger, toErrorMessage } from "@/lib/utils"

/**
 * DEF-W2-043: 解析 Gemini SSE 行内错误帧（如 `{"error":{"code":503,"status":"UNAVAILABLE","message":"..."}}`
 * 或数组包裹 `[{"error":...}]`），供独立调用方与流式消费层复用。
 */
export function extractGoogleSseError(
  line: string,
  preParsed?: unknown,
  sseEventType?: string,
): string | null {
  if (preParsed !== undefined) {
    return extractSseErrorEvent(preParsed, sseEventType)
  }
  const sse = parseSseDataPayload(line)
  if (!sse.ok) {
    if (!sse.skipped) {
      logger.warn("llm-providers-google", "failed to parse Google SSE error line JSON", {
        error: toErrorMessage(sse.error),
      })
    }
    return null
  }
  return extractSseErrorEvent(sse.value, sseEventType)
}

export function parseGoogleLine(line: string, preParsed?: unknown): string | null {
  let parsed: {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string; thought?: boolean }> }
    }>
  }
  if (preParsed !== undefined) {
    parsed = preParsed as typeof parsed
  } else {
    const sse = parseSseDataPayload(line)
    if (!sse.ok) {
      if (!sse.skipped) {
        logger.warn("llm-providers-google", "failed to parse Google SSE line JSON", {
          error: toErrorMessage(sse.error),
        })
      }
      return null
    }
    parsed = sse.value as typeof parsed
  }
  const parts = parsed?.candidates?.[0]?.content?.parts
  if (!parts || parts.length === 0) return null
  let out = ""
  for (const p of parts) {
    if (p.thought) continue
    if (p.text) out += p.text
  }
  return out.length > 0 ? out : null
}

function positiveFiniteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

export function extractGoogleUsage(line: string, preParsed?: unknown): StreamUsage | null {
  let parsed: {
    usageMetadata?: {
      promptTokenCount?: number
      candidatesTokenCount?: number
      thoughtsTokenCount?: number
      /** Gemini 的 promptTokenCount 已包含缓存部分，cached 是子集。 */
      cachedContentTokenCount?: number
    }
  }
  if (preParsed !== undefined) {
    parsed = preParsed as typeof parsed
  } else {
    const sse = parseSseDataPayload(line)
    if (!sse.ok) {
      if (!sse.skipped) {
        logger.warn("llm-providers-google", "failed to parse Google SSE usage JSON", {
          error: toErrorMessage(sse.error),
        })
      }
      return null
    }
    parsed = sse.value as typeof parsed
  }
  const meta = parsed?.usageMetadata
  if (!meta) return null
  const input = positiveFiniteOrZero(meta.promptTokenCount)
  const output = positiveFiniteOrZero(meta.candidatesTokenCount) + positiveFiniteOrZero(meta.thoughtsTokenCount)
  const cached = meta.cachedContentTokenCount
  const hasValidCached = typeof cached === "number" && Number.isFinite(cached) && cached >= 0
  // W0-3: usageMetadata 所有数值字段均缺省或全为 0 时返回 null，避免 0/0 脏帧污染 usage 统计。
  if (input === 0 && output === 0 && !(hasValidCached && cached > 0)) return null
  return {
    input,
    output,
    ...(hasValidCached ? { cachedInput: cached } : {}),
  }
}

function toGoogleParts(content: string | ContentBlock[]): unknown[] {
  if (typeof content === "string") return [{ text: content }]
  return content.map((b) => {
    if (b.type === "text") return { text: b.text }
    return {
      inline_data: {
        mime_type: b.mediaType,
        data: b.dataBase64,
      },
    }
  })
}

function flattenGoogleSystemParts(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content
  return content.map((b) => (b.type === "text" ? b.text : "")).join("")
}

/**
 * OpenAI 形状的 tools → Gemini functionDeclarations。
 *   { type:"function", function:{ name, description, parameters } }
 *   → { name, description, parameters }
 *
 * Gemini 要求 parameters 是 OpenAPI 子集；JSON Schema 的 object/properties/required
 * 与之兼容，但不支持 $schema / additionalProperties 等关键字，需剔除。
 */
const googleFunctionDeclarationsCache = new WeakMap<
  readonly unknown[],
  CachedToolConversion<unknown>
>()

function toGoogleFunctionDeclarations(tools: unknown[]): unknown[] {
  const declarations = getCachedConvertedTools(googleFunctionDeclarationsCache, tools, (items) => {
    const out: unknown[] = []
    for (const raw of items) {
      const t = raw as { type?: string; function?: { name?: string; description?: string; parameters?: Record<string, unknown> } }
      if (!t?.function?.name) continue
      const params = t.function.parameters
      out.push({
        name: t.function.name,
        ...(t.function.description ? { description: t.function.description } : {}),
        ...(params ? { parameters: sanitizeToolSchema(params) } : {}),
      })
    }
    return out
  })
  return declarations.slice()
}

/** 解析 assistant.tool_calls 的 arguments 字符串成 Gemini 的 args 对象。 */
function toGoogleArgs(rawArgs: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(rawArgs)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch (err) {
    logger.warn("llm-providers-google", "failed to parse Google tool call arguments, fallback empty object", {
      error: toErrorMessage(err),
    })
    return {}
  }
}

function parseGoogleToolResponsePayload(content: ChatMessage["content"]): Record<string, unknown> {
  const fallback: Record<string, unknown> = {
    result: typeof content === "string" ? content : flattenGoogleSystemParts(content),
  }
  if (typeof content !== "string") return fallback
  const trimmed = content.trim()
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return fallback
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : fallback
  } catch (err) {
    logger.warn("llm-providers-google", "tool message content is not JSON, treating as plain text", {
      error: toErrorMessage(err),
    })
    return fallback
  }
}

const GOOGLE_MANDATORY_THINKING_MODEL_RE =
  /(?:^|[/:-])gemini[-_.]?(?:2\.5[-_.]?pro(?:[-_.\s]|$)|3(?:[^\d]|$))/i

/** Gemini 2.5 Pro 与 Gemini 3 系为强制思考模型，下发 thinkingBudget: 0 会触发 HTTP 400。 */
function isMandatoryThinkingGoogleModel(model?: string): boolean {
  const trimmed = typeof model === "string" ? model.trim() : ""
  return trimmed.length > 0 && GOOGLE_MANDATORY_THINKING_MODEL_RE.test(trimmed)
}

function toGoogleToolConfig(toolChoice: unknown): Record<string, unknown> | undefined {
  if (toolChoice === undefined || toolChoice === null) return undefined
  if (typeof toolChoice === "string") {
    const normalized = toolChoice.trim().toLowerCase()
    if (normalized === "auto") return { functionCallingConfig: { mode: "AUTO" } }
    if (normalized === "none") return { functionCallingConfig: { mode: "NONE" } }
    if (normalized === "required" || normalized === "any") {
      return { functionCallingConfig: { mode: "ANY" } }
    }
    return undefined
  }
  if (typeof toolChoice === "object") {
    const obj = toolChoice as { type?: unknown; name?: unknown; function?: { name?: unknown } }
    const directName = typeof obj.name === "string" ? obj.name.trim() : ""
    const nestedName = typeof obj.function?.name === "string" ? obj.function.name.trim() : ""
    const fnName = directName || nestedName
    if (fnName) {
      return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [fnName] } }
    }
    if (typeof obj.type === "string") return toGoogleToolConfig(obj.type)
  }
  return undefined
}

function buildGoogleGenerationConfig(overrides?: RequestOverrides, model?: string): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = {}
  if (overrides?.temperature !== undefined) generationConfig.temperature = overrides.temperature
  if (overrides?.top_p !== undefined) generationConfig.topP = overrides.top_p
  if (overrides?.top_k !== undefined) generationConfig.topK = overrides.top_k
  if (overrides?.max_tokens !== undefined) generationConfig.maxOutputTokens = overrides.max_tokens
  if (overrides?.stop !== undefined) {
    generationConfig.stopSequences = Array.isArray(overrides.stop) ? overrides.stop : [overrides.stop]
  }
  const effectiveModel = model ?? (overrides as (RequestOverrides & { model?: string }) | undefined)?.model
  const reasoning = overrides?.reasoning
  if (reasoning?.mode === "off") {
    if (!isMandatoryThinkingGoogleModel(effectiveModel)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 }
    }
  } else if (reasoning && reasoning.mode !== "auto") {
    const budget =
      reasoning.mode === "custom" && reasoning.budgetTokens !== undefined
        ? reasoning.budgetTokens
        : reasoning.mode === "low"
          ? 1024
          : reasoning.mode === "medium"
            ? 4096
            : 8192
    generationConfig.thinkingConfig = { thinkingBudget: budget }
  }
  return generationConfig
}

function buildGoogleContents(conversationMessages: ChatMessage[]): Array<{ role: string; parts: unknown[] }> {
  const contents: Array<{ role: string; parts: unknown[] }> = []
  const toolNameByCallId = new Map<string, string>()
  let pendingToolParts: unknown[] = []
  const flushPendingToolParts = () => {
    if (pendingToolParts.length === 0) return
    contents.push({ role: "user", parts: pendingToolParts })
    pendingToolParts = []
  }

  for (const m of conversationMessages) {
    if (m.role === "tool" || m.tool_call_id) {
      const resolvedName =
        m.name || (m.tool_call_id ? toolNameByCallId.get(m.tool_call_id) : undefined) || "unknown"
      pendingToolParts.push({
        functionResponse: { name: resolvedName, response: parseGoogleToolResponsePayload(m.content) },
      })
      continue
    }
    const parts: unknown[] = [...toGoogleParts(m.content)]
    if (m.role === "assistant" && m.tool_calls?.length) {
      for (const call of m.tool_calls) {
        if (call.id && call.function.name) toolNameByCallId.set(call.id, call.function.name)
        parts.push({ functionCall: { name: call.function.name, args: toGoogleArgs(call.function.arguments) } })
      }
    }
    if (parts.length === 0) continue
    flushPendingToolParts()
    contents.push({ role: m.role === "assistant" ? "model" : "user", parts })
  }
  flushPendingToolParts()
  return contents
}

export function buildGoogleBody(
  messages: ChatMessage[],
  overrides?: RequestOverrides,
  model?: string,
): Record<string, unknown> {
  const systemMessages = messages.filter((m) => m.role === "system")
  const conversationMessages = messages.filter((m) => m.role !== "system")
  const contents = buildGoogleContents(conversationMessages)

  const systemInstruction =
    systemMessages.length > 0
      ? { parts: systemMessages.map((m) => ({ text: flattenGoogleSystemParts(m.content) })) }
      : undefined
  const generationConfig = buildGoogleGenerationConfig(overrides, model)
  const googleTools = overrides?.tools?.length
    ? [{ functionDeclarations: toGoogleFunctionDeclarations(overrides.tools) }]
    : []
  const toolConfig = googleTools.length > 0 ? toGoogleToolConfig(overrides?.toolChoice) : undefined

  return applyJsonSchemaOverride("google", {
    contents,
    ...(systemInstruction !== undefined ? { systemInstruction } : {}),
    ...(googleTools.length > 0 ? { tools: googleTools } : {}),
    ...(toolConfig !== undefined ? { toolConfig } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  }, overrides?.jsonSchema)
}
