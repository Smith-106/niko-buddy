import type { LlmConfig, ReasoningConfig } from "@/stores/wiki-store"
import type { ChatMessage, RequestOverrides } from "./llm-providers"

const REASONING_ONLY_RESPONSE_RE = /模型只输出了[\s\S]*思考内容[\s\S]*没有输出正文/

function isToolAssistant(message: ChatMessage): boolean {
  return message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0
}

/** DeepSeek thinking 把空串当成没回传；缺字段或空字段都无法续轮。 */
export function hasUnreplayableToolAssistantReasoning(messages: ChatMessage[]): boolean {
  return messages.some((message) => isToolAssistant(message) && !message.reasoning_content?.trim())
}

export function stripEmptyReasoningContent(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (message.reasoning_content === undefined || message.reasoning_content.trim()) {
      return message
    }
    const { reasoning_content: _dropped, ...rest } = message
    return rest
  })
}

export function isReasoningOnlyResponseError(error: Error): boolean {
  return REASONING_ONLY_RESPONSE_RE.test(error.message)
}

export function isReasoningDisabled(
  config: Pick<LlmConfig, "reasoning">,
  overrides?: RequestOverrides,
): boolean {
  const effectiveReasoning: ReasoningConfig | undefined = overrides?.reasoning ?? config.reasoning
  return effectiveReasoning?.mode === "off"
}

export function withReasoningDisabled(overrides?: RequestOverrides): RequestOverrides {
  return {
    ...(overrides ?? {}),
    reasoning: { mode: "off" },
  }
}

const SUPPORTED_EFFORT_LIST_RE =
  /(?:valid|supported|allowed)\s+(?:levels?|values?|efforts?)\s*[:=]\s*([^\n"'}]+)/i
const EFFORT_FIELD_MENTION_RE = /(?:reasoning_effort|reasoning\.effort|\beffort\b)/i
const UNSUPPORTED_EFFORT_HINT_RE =
  /(?:not\s+supported|unsupported|invalid|unknown|unrecognized|not\s+allowed|expected|must\s+be)/i
const KNOWN_EFFORT_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"])
const EFFORT_FALLBACK_ORDER: Record<string, readonly string[]> = {
  low: ["medium", "minimal", "high", "max", "xhigh"],
  medium: ["high", "low", "max", "xhigh", "minimal"],
  high: ["max", "xhigh", "medium", "low", "minimal"],
}

export interface UnsupportedReasoningEffortFallback {
  nextBody: string
  action: "adjusted" | "stripped"
  fromEffort: string
  nextEffort?: string
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isUnsupportedReasoningEffortError(errorDetail: string, currentEffort: string): boolean {
  const escaped = escapeRegExp(currentEffort)
  const levelRejectedRe = new RegExp(
    `level\\s+(?:\\\\?["'\`])?${escaped}(?:\\\\?["'\`])?\\s+(?:is\\s+)?not\\s+supported`,
    "i",
  )
  if (levelRejectedRe.test(errorDetail)) return true
  return EFFORT_FIELD_MENTION_RE.test(errorDetail) && UNSUPPORTED_EFFORT_HINT_RE.test(errorDetail)
}

function pickFallbackEffortFromDetail(errorDetail: string, currentEffort: string): string | undefined {
  const match = SUPPORTED_EFFORT_LIST_RE.exec(errorDetail)
  if (!match?.[1]) return undefined
  const currentLower = currentEffort.toLowerCase()
  const candidates = (match[1].match(/[a-z0-9_-]+/gi) ?? [])
    .map((token) => token.toLowerCase())
    .filter((token) => KNOWN_EFFORT_LEVELS.has(token) && token !== currentLower)
  if (candidates.length === 0) return undefined
  const preferred = EFFORT_FALLBACK_ORDER[currentLower] ?? []
  for (const level of preferred) {
    if (candidates.includes(level)) return level
  }
  return candidates[0]
}

type ReasoningEffortLocation = "top" | "nested"

function extractReasoningEffortField(
  parsed: Record<string, unknown>,
): { currentEffort: string; location: ReasoningEffortLocation } | null {
  if (typeof parsed.reasoning_effort === "string" && parsed.reasoning_effort.trim()) {
    return { currentEffort: parsed.reasoning_effort.trim(), location: "top" }
  }
  if (
    isPlainObject(parsed.reasoning) &&
    typeof parsed.reasoning.effort === "string" &&
    parsed.reasoning.effort.trim()
  ) {
    return { currentEffort: parsed.reasoning.effort.trim(), location: "nested" }
  }
  return null
}

function applyAdjustedReasoningEffort(
  parsed: Record<string, unknown>,
  location: ReasoningEffortLocation,
  currentEffort: string,
  nextEffort: string,
): UnsupportedReasoningEffortFallback {
  if (location === "top") {
    parsed.reasoning_effort = nextEffort
  } else {
    ;(parsed.reasoning as Record<string, unknown>).effort = nextEffort
  }
  // 当档位被迫上调至 high/xhigh/max（如 DeepSeek v4.1 拒 medium 升 high）时，同步保底输出预算防止思考吃满 max_tokens 截断 JSON
  if (
    (nextEffort === "high" || nextEffort === "xhigh" || nextEffort === "max") &&
    typeof parsed.max_tokens === "number" &&
    parsed.max_tokens > 0 &&
    parsed.max_tokens < 12288
  ) {
    parsed.max_tokens = 12288
  }
  return { nextBody: JSON.stringify(parsed), action: "adjusted", fromEffort: currentEffort, nextEffort }
}

function stripReasoningEffortField(
  parsed: Record<string, unknown>,
  location: ReasoningEffortLocation,
  currentEffort: string,
): UnsupportedReasoningEffortFallback {
  if (location === "top") {
    delete parsed.reasoning_effort
  } else {
    const reasoningObj = parsed.reasoning as Record<string, unknown>
    delete reasoningObj.effort
    if (Object.keys(reasoningObj).length === 0) {
      delete parsed.reasoning
    }
  }
  return { nextBody: JSON.stringify(parsed), action: "stripped", fromEffort: currentEffort }
}

export function formatReasoningEffortFallbackStatus(fallback: UnsupportedReasoningEffortFallback): string {
  return fallback.nextEffort
    ? `模型不支持思考档位「${fallback.fromEffort}」，已自动调整为「${fallback.nextEffort}」重试`
    : `模型不支持思考档位「${fallback.fromEffort}」，已自动省略 reasoning_effort 参数重试`
}

/**
 * 400/422 思考档位兼容降级：当上游模型不支持请求体里的 reasoning_effort（如 DeepSeek v4.1 仅支持 high/max 拒绝 medium）时，
 * 优先按报错中声明的 valid/supported levels 切换到最接近的合法档位；无法解析合法列表时剥离该字段重试。
 */
export function tryBuildUnsupportedReasoningEffortFallbackBody(
  rawBody: BodyInit | null | undefined,
  status: number,
  errorDetail: string,
): UnsupportedReasoningEffortFallback | null {
  if ((status !== 400 && status !== 422) || typeof rawBody !== "string") return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch (err) {
    console.debug("[reasoning-retry] skip fallback for non-JSON request body:", err)
    return null
  }
  if (!isPlainObject(parsed)) return null

  const field = extractReasoningEffortField(parsed)
  if (!field) return null
  const { currentEffort, location } = field
  if (!isUnsupportedReasoningEffortError(errorDetail, currentEffort)) return null

  const nextEffort = pickFallbackEffortFromDetail(errorDetail, currentEffort)
  return nextEffort
    ? applyAdjustedReasoningEffort(parsed, location, currentEffort, nextEffort)
    : stripReasoningEffortField(parsed, location, currentEffort)
}
