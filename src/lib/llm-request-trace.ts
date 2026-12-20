import { estimateChatMessagesTokens } from "@/lib/chat-request-budget"
import { sha256Text } from "@/lib/context-hub/fingerprint"
import {
  resolveAnthropicCacheTtl,
  resolvePromptCacheStrategy,
  type ChatMessage,
  type RequestOverrides,
} from "@/lib/llm-providers"
import type { LlmUsage } from "@/lib/llm-usage"
import { hashToolMask } from "@/lib/prompt-cache-key"
import type { LlmConfig } from "@/stores/wiki-store"

export const MAX_LLM_REQUEST_CACHE_TRACES = 128
export const PROMPT_CACHE_TTL_5M_MS = 5 * 60 * 1000
export const PROMPT_CACHE_TTL_1H_MS = 60 * 60 * 1000
export const PROMPT_CACHE_TTL_24H_MS = 24 * 60 * 60 * 1000

/** 解析当前配置对应的 Prompt Cache 期望有效期（毫秒）。 */
export function resolvePromptCacheTtlMs(
  config: Pick<LlmConfig, "provider" | "apiMode" | "promptCacheTtl" | "customEndpoint">,
  overrides?: Pick<RequestOverrides, "promptCacheTtl">,
): number {
  const configuredTtl = overrides?.promptCacheTtl ?? config.promptCacheTtl
  if (config.provider === "openai" && configuredTtl === "1h") {
    return PROMPT_CACHE_TTL_24H_MS
  }
  return resolveAnthropicCacheTtl(config, undefined, overrides) === "1h"
    ? PROMPT_CACHE_TTL_1H_MS
    : PROMPT_CACHE_TTL_5M_MS
}
const LLM_REQUEST_TRACE_PROVIDERS = new Set<LlmConfig["provider"]>([
  "openai",
  "anthropic",
  "google",
  "azure",
  "ollama",
  "custom",
  "minimax",
  "claude-code",
  "codex-cli",
  "cursor-cli",
])

export type LlmRequestTraceStatus = "success" | "error" | "cancelled" | "network_error"

export type LlmCachePoolId = "pool_a" | "pool_b"

export type LlmPrefixDriftReason =
  | "cold_start"
  | "ttl_expired"
  | "tools_changed"
  | "dynamic_leak"
  | "key_collision"
  | "compaction_reset"

const LLM_PREFIX_DRIFT_REASONS = new Set<LlmPrefixDriftReason>([
  "cold_start",
  "ttl_expired",
  "tools_changed",
  "dynamic_leak",
  "key_collision",
  "compaction_reset",
])

const CACHE_KEY_SCOPE_TO_WORKSPACE_ROLE: Record<string, string> = {
  main_control: "main_control",
  review_6dim: "review",
  review_chapter: "review",
  isolated_review: "review",
  review: "review",
  revise: "revise",
  deep_chapter: "writing",
  writing: "writing",
  deep_outline: "outline",
  outline_generate: "outline",
  outline_refine: "outline",
  outline: "outline",
  chat: "chat",
  chat_continue: "chat",
  chat_edit: "chat",
}

/** 从确定性 `niko:<scope>:...` 路由键推导工作区角色。 */
export function inferWorkspaceRoleFromCacheKey(key?: string): string | undefined {
  if (typeof key !== "string") return undefined
  const match = /^niko:([^:]+):/i.exec(key.trim())
  if (!match) return undefined
  return CACHE_KEY_SCOPE_TO_WORKSPACE_ROLE[match[1].toLowerCase()]
}

/** 从 `niko:<scope>:...` 路由键推导热池（目前仅识别统一热池 B 作用域）。 */
export function inferPoolIdFromCacheKey(key?: string): LlmCachePoolId | undefined {
  if (typeof key !== "string") return undefined
  const match = /^niko:([^:]+):/i.exec(key.trim())
  return match && match[1].toLowerCase() === "pool_b" ? "pool_b" : undefined
}

/** 按双热池架构映射工作区所属缓存热池（Pool A 编排 / Pool B 只读正典）。 */
export function resolveCachePoolId(role?: string): LlmCachePoolId | undefined {
  if (!role) return undefined
  if (role === "main_control" || role === "outline") return "pool_a"
  if (role === "writing" || role === "review" || role === "revise") return "pool_b"
  return undefined
}

function extractToolMaskHash(tools?: readonly unknown[]): string | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const names: string[] = []
  for (const item of tools) {
    if (!item || typeof item !== "object") continue
    const rec = item as { function?: { name?: unknown }; name?: unknown }
    const candidate = typeof rec.function?.name === "string"
      ? rec.function.name
      : typeof rec.name === "string"
        ? rec.name
        : ""
    if (candidate.trim().length > 0) names.push(candidate.trim())
  }
  return names.length > 0 ? hashToolMask(names) : undefined
}

/**
 * G4b: 稳定前缀（TASK-005 的 stable-prefix.ts）落到 trace 的三个既有占位值。
 *
 * 由 `buildStablePrefixTraceFields(prefix)`（异步哈希）产出 fingerprint/tokens，
 * 版本号取 `prefix.version`。装配点（chat-panel-context-assembly）把这三个值
 * 一并交给 `buildLlmRequestCacheTrace`，于是命中统计能按「前缀版本」分组：
 * 版本没 bump 却出现指纹抖动 = 有动态内容漏进了缓存段（R4 的直接症状）。
 */
export interface LlmStablePrefixTraceInput {
  /** stable-prefix.ts 的 STABLE_PREFIX_VERSION。 */
  version: number
  /** 版本 + 稳定字段的 SHA-256（64 hex）。 */
  prefixFingerprint: string
  /** 稳定段的 token 估算。 */
  prefixEstimatedTokens: number
}

export interface LlmRequestCacheTrace {
  provider: LlmConfig["provider"]
  model: string
  apiMode: string
  /** 关联的生成 run ID，仅用于进程内请求归因与订阅过滤；绝不进入上游 HTTP body 或前缀指纹。 */
  traceRunId?: string
  /** 工作区角色归因（main_control / outline / writing / review / revise / chat）。 */
  workspaceRole?: string
  /** 双热池归因（pool_a 编排热池 / pool_b 只读正典热池）。 */
  poolId?: LlmCachePoolId
  /** 本次请求工具集合的顺序无关短哈希。 */
  toolMaskHash?: string
  /** 本次请求的路由分区键（`niko:<scope>:...`）。 */
  promptCacheKey?: string
  /** 本次请求对应的有效缓存 TTL（毫秒）。 */
  effectiveTtlMs?: number
  /** 未命中时的自动根因归类。 */
  prefixDriftReason?: LlmPrefixDriftReason
  prefixFingerprint?: string
  prefixEstimatedTokens?: number
  /** G4b: 稳定前缀版本（TASK-005 占位）。版本已折进指纹，这里显式落盘便于按版本统计。 */
  stablePrefixVersion?: number
  /**
   * G4b: 本次请求是否命中前缀缓存（上游回了 cachedInputTokens > 0）。
   * 只有拿到 usage 时才有值；请求失败（无 usage）时留空，避免把「未知」记成「未命中」。
   */
  cacheHit?: boolean
  /**
   * G4b: 命中缓存节省的全价输入 token 数（= cacheReadTokens）。
   * 这些 token 按缓存读价计费（Anthropic 约为输入价的 1/10），所以它们不再
   * 以全价计入成本 —— 命中率 harness 用它折算节省量，不另造数字。
   */
  savedTokens?: number
  startedAt: number
  finishedAt: number
  durationMs: number
  firstResponseMs?: number
  startGapMs?: number
  idleGapMs?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  status: LlmRequestTraceStatus
}

function resolveLlmRequestApiMode(config: LlmConfig): string {
  if (config.provider === "custom") return config.apiMode ?? "chat_completions"
  if (config.provider === "anthropic" || config.provider === "minimax") return "anthropic_messages"
  if (config.provider === "google") return "gemini_generate_content"
  if (config.provider === "azure") return "azure_chat_completions"
  if (config.provider === "claude-code") return "claude_code_cli"
  if (config.provider === "codex-cli") return "codex_cli"
  return "chat_completions"
}

export interface LlmRequestTraceSnapshot {
  requests: LlmRequestCacheTrace[]
  omittedRequestCount: number
}

function textBlocksThroughLastBreakpoint(messages: ChatMessage[]): ChatMessage[] | null {
  let lastMessageIndex = -1
  let lastBlockIndex = -1
  for (const [messageIndex, message] of messages.entries()) {
    if (!Array.isArray(message.content)) continue
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type === "text" && block.cacheControl) {
        lastMessageIndex = messageIndex
        lastBlockIndex = blockIndex
      }
    }
  }
  if (lastMessageIndex < 0) return null

  return messages.slice(0, lastMessageIndex + 1).map((message, messageIndex) => {
    if (messageIndex !== lastMessageIndex || !Array.isArray(message.content)) {
      return message
    }
    return {
      ...message,
      content: message.content.slice(0, lastBlockIndex + 1),
    }
  })
}

function canonicalMessage(message: ChatMessage): unknown {
  return {
    role: message.role,
    content: typeof message.content === "string"
      ? message.content
      : message.content.map((block) => block.type === "text"
        ? { type: "text", text: block.text, cacheControl: Boolean(block.cacheControl) }
        : { type: "image", mediaType: block.mediaType, dataBase64: block.dataBase64 }),
    ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.name ? { name: message.name } : {}),
    ...(message.reasoning_content !== undefined ? { reasoning_content: message.reasoning_content } : {}),
  }
}

/**
 * 请求消息的规范化字节序列（与 `buildLlmRequestPrefixDescriptor` 内部同源）。
 *
 * 命中率 harness 直接拿它做「上一轮请求 vs 本轮请求」的**字节级**最长公共前缀
 * 比较 —— 上游前缀缓存（OpenAI 隐式 / Anthropic 显式 ephemeral）认的就是字节，
 * 不是「语义相同」，所以不能用「消息条数相同」之类的近似。
 */
export function serializeLlmRequestPayload(messages: ChatMessage[]): string {
  return JSON.stringify(messages.map(canonicalMessage))
}

function hasNonEmptyMessageContent(message: ChatMessage): boolean {
  if (typeof message.content === "string") return message.content.trim().length > 0
  return message.content.some((block) => (block.type === "text" ? block.text.trim().length > 0 : true))
}

/**
 * 当消息未显式标记 `cacheControl` 断点时，为支持自动/隐式前缀缓存的通道
 * （OpenAI / Google / Azure / MiniMax / Custom 等）提取隐式稳定前缀：
 *   1. 若存在非空 `system` 消息，取所有非空 `system` 消息；
 *   2. 否则若存在多条消息（至少有一条前置消息 + 动态尾部），取首条非空消息作为稳定前缀；
 *   3. 单条非 system 消息（无前置稳定上下文）或 `none` 策略通道返回 null。
 */
function extractImplicitPrefixMessages(
  config: LlmConfig,
  messages: ChatMessage[],
): ChatMessage[] | null {
  if (resolvePromptCacheStrategy(config) === "none") return null

  const systemMessages = messages.filter((m) => m.role === "system" && hasNonEmptyMessageContent(m))
  if (systemMessages.length > 0) return systemMessages

  if (messages.length >= 2 && hasNonEmptyMessageContent(messages[0])) {
    return [messages[0]]
  }
  return null
}

export async function buildLlmRequestPrefixDescriptor(
  config: LlmConfig,
  messages: ChatMessage[],
  overrides?: RequestOverrides,
): Promise<{ prefixFingerprint?: string; prefixEstimatedTokens?: number }> {
  const prefixMessages =
    textBlocksThroughLastBreakpoint(messages) ?? extractImplicitPrefixMessages(config, messages)
  if (!prefixMessages) return {}

  const effectiveTtl = resolveAnthropicCacheTtl(config, undefined, overrides)
  const canonical = JSON.stringify({
    provider: config.provider,
    model: config.model,
    apiMode: resolveLlmRequestApiMode(config),
    tools: overrides?.tools ?? [],
    toolChoice: overrides?.toolChoice,
    reasoning: overrides?.reasoning ?? config.reasoning ?? { mode: "auto" },
    ...(effectiveTtl === "1h" ? { promptCacheTtl: "1h" } : {}),
    messages: prefixMessages.map(canonicalMessage),
  })
  return {
    prefixFingerprint: await sha256Text(canonical),
    prefixEstimatedTokens: estimateChatMessagesTokens(prefixMessages),
  }
}

export function buildLlmRequestCacheTrace(input: {
  config: LlmConfig
  traceRunId?: string
  overrides?: RequestOverrides
  prefixFingerprint?: string
  prefixEstimatedTokens?: number
  /** G4b: TASK-005 稳定前缀占位（版本 + 哈希 + token 估算）。 */
  stablePrefix?: LlmStablePrefixTraceInput
  startedAt: number
  finishedAt: number
  firstResponseAt?: number
  usage?: LlmUsage
  status: LlmRequestTraceStatus
}): LlmRequestCacheTrace {
  // 稳定前缀占位优先用显式传入的 fingerprint/tokens（装配点自己算过就用自己的），
  // 否则回落到 stablePrefix 里的同名值 —— 两条路径写的是同一组字段，不产生双轨。
  const prefixFingerprint = input.prefixFingerprint ?? input.stablePrefix?.prefixFingerprint
  const prefixEstimatedTokens = input.prefixEstimatedTokens
    ?? input.stablePrefix?.prefixEstimatedTokens
  const cachedInputTokens = input.usage?.cachedInputTokens
  const overrides = input.overrides
  const rawKey = typeof overrides?.promptCacheKey === "string" ? overrides.promptCacheKey.trim() : ""
  const promptCacheKey = rawKey.length > 0 ? rawKey : undefined
  const rawRole = typeof overrides?.workspaceRole === "string" ? overrides.workspaceRole.trim() : ""
  const workspaceRole = rawRole.length > 0 ? rawRole : inferWorkspaceRoleFromCacheKey(promptCacheKey)
  const poolId = resolveCachePoolId(workspaceRole) ?? inferPoolIdFromCacheKey(promptCacheKey)
  const toolMaskHash = extractToolMaskHash(overrides?.tools)
  const effectiveTtlMs = overrides !== undefined ? resolvePromptCacheTtlMs(input.config, overrides) : undefined
  return {
    provider: input.config.provider,
    model: input.config.model,
    apiMode: resolveLlmRequestApiMode(input.config),
    ...(input.traceRunId ? { traceRunId: input.traceRunId } : {}),
    ...(workspaceRole ? { workspaceRole } : {}),
    ...(poolId ? { poolId } : {}),
    ...(toolMaskHash ? { toolMaskHash } : {}),
    ...(promptCacheKey ? { promptCacheKey } : {}),
    ...(effectiveTtlMs !== undefined ? { effectiveTtlMs } : {}),
    ...(prefixFingerprint ? { prefixFingerprint } : {}),
    ...(prefixEstimatedTokens !== undefined ? { prefixEstimatedTokens } : {}),
    ...(input.stablePrefix ? { stablePrefixVersion: input.stablePrefix.version } : {}),
    ...(cachedInputTokens !== undefined
      ? { cacheHit: cachedInputTokens > 0, savedTokens: cachedInputTokens }
      : {}),
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    durationMs: Math.max(0, input.finishedAt - input.startedAt),
    ...(input.firstResponseAt !== undefined
      ? { firstResponseMs: Math.max(0, input.firstResponseAt - input.startedAt) }
      : {}),
    ...(input.usage?.inputTokens !== undefined ? { inputTokens: input.usage.inputTokens } : {}),
    ...(input.usage?.outputTokens !== undefined ? { outputTokens: input.usage.outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cacheReadTokens: cachedInputTokens } : {}),
    ...(input.usage?.cacheWriteInputTokens !== undefined
      ? { cacheWriteTokens: input.usage.cacheWriteInputTokens }
      : {}),
    status: input.status,
  }
}

export function buildLlmTraceRequestKey(
  trace: Pick<LlmRequestCacheTrace, "provider" | "model" | "apiMode" | "prefixFingerprint" | "workspaceRole" | "promptCacheKey">,
): string | null {
  if (!trace.prefixFingerprint) return null
  return [
    trace.provider,
    trace.model,
    trace.apiMode,
    trace.workspaceRole ?? "",
    trace.promptCacheKey ?? "",
    trace.prefixFingerprint,
  ].join("\u0000")
}

function requestKey(trace: LlmRequestCacheTrace): string | null {
  return buildLlmTraceRequestKey(trace)
}

/** 对未命中请求（`cacheHit === false`）按历史轨迹执行自动根因归类。 */
export function classifyPrefixDrift(
  trace: LlmRequestCacheTrace,
  history: readonly LlmRequestCacheTrace[],
): LlmPrefixDriftReason | undefined {
  if (trace.cacheHit !== false) return undefined
  const role = trace.workspaceRole ?? ""
  const key = trace.promptCacheKey ?? ""
  let prev: LlmRequestCacheTrace | undefined
  let hasKeyCollision = false
  for (const candidate of history) {
    if (candidate === trace || candidate.startedAt > trace.startedAt) continue
    const candRole = candidate.workspaceRole ?? ""
    const candKey = candidate.promptCacheKey ?? ""
    if (candRole === role && candKey === key) {
      if (!prev || candidate.startedAt > prev.startedAt) prev = candidate
    } else if (key.length > 0 && candKey === key && candRole !== role && !(trace.poolId === "pool_b" && candidate.poolId === "pool_b")) {
      hasKeyCollision = true
    }
  }
  if (!prev) {
    return hasKeyCollision ? "key_collision" : "cold_start"
  }
  if (trace.toolMaskHash !== prev.toolMaskHash) {
    return "tools_changed"
  }
  const idleGapMs = Math.max(0, trace.startedAt - prev.finishedAt)
  const effectiveTtlMs = trace.effectiveTtlMs ?? PROMPT_CACHE_TTL_5M_MS
  if (idleGapMs > effectiveTtlMs) {
    return "ttl_expired"
  }
  if (
    trace.prefixFingerprint !== undefined
    && prev.prefixFingerprint !== undefined
    && trace.prefixFingerprint !== prev.prefixFingerprint
  ) {
    if (
      trace.prefixEstimatedTokens !== undefined
      && prev.prefixEstimatedTokens !== undefined
      && prev.prefixEstimatedTokens > 0
      && trace.prefixEstimatedTokens < prev.prefixEstimatedTokens * 0.5
    ) {
      return "compaction_reset"
    }
    return "dynamic_leak"
  }
  return undefined
}

export class LlmRequestTraceCollector {
  private traces: LlmRequestCacheTrace[] = []
  private omitted = 0
  private readonly maxTraces: number

  constructor(options?: { maxTraces?: number }) {
    const limit = options?.maxTraces
    if (limit === undefined) {
      this.maxTraces = MAX_LLM_REQUEST_CACHE_TRACES
    } else if (limit === Number.POSITIVE_INFINITY) {
      this.maxTraces = Number.POSITIVE_INFINITY
    } else if (Number.isFinite(limit) && limit >= 1) {
      this.maxTraces = Math.floor(limit)
    } else {
      this.maxTraces = MAX_LLM_REQUEST_CACHE_TRACES
    }
  }

  /**
   * 记录一次请求，返回带 startGapMs / idleGapMs 的那条。
   *
   * 返回而不是让调用方事后 snapshot() 回读：gap 依赖「同前缀的上一次请求」，
   * 只有 collector 内部知道。旧写法要求调用方 record → snapshot → 反查刚写入
   * 的那条（按 startedAt 匹配，同毫秒并发会取错），既 O(n) 又依赖顺序。
   */
  record = (trace: LlmRequestCacheTrace): LlmRequestCacheTrace => {
    const previous = this.findPreviousByKey(trace)
    const stored = copyLlmRequestCacheTrace(trace)
    if (previous) {
      stored.startGapMs = Math.max(0, trace.startedAt - previous.startedAt)
      stored.idleGapMs = Math.max(0, trace.startedAt - previous.finishedAt)
    }
    const driftReason = stored.prefixDriftReason ?? classifyPrefixDrift(stored, this.traces)
    if (driftReason) {
      stored.prefixDriftReason = driftReason
    }
    this.traces.push(stored)
    this.traces.sort((left, right) => left.startedAt - right.startedAt)
    if (Number.isFinite(this.maxTraces) && this.traces.length > this.maxTraces) {
      const overflow = this.traces.length - this.maxTraces
      this.traces.splice(0, overflow)
      this.omitted += overflow
    }
    return copyLlmRequestCacheTrace(stored)
  }

  /**
   * 同前缀且 startedAt 严格更早的最后一条。
   *
   * 必须按 startedAt 比较而非「缓冲里的最后一条」：并发请求可能乱序完成，
   * 后完成的请求 startedAt 反而更早，直接用队尾会把 gap 算成 0。
   */
  private findPreviousByKey(trace: LlmRequestCacheTrace): LlmRequestCacheTrace | undefined {
    const key = requestKey(trace)
    if (!key) return undefined
    let best: LlmRequestCacheTrace | undefined
    for (const candidate of this.traces) {
      if (candidate.startedAt > trace.startedAt) continue
      if (requestKey(candidate) !== key) continue
      if (!best || candidate.startedAt > best.startedAt) best = candidate
    }
    return best
  }

  /** 纯读：gap 已在 record 时写入，这里不再就地修改。 */
  snapshot(): LlmRequestTraceSnapshot {
    return {
      requests: this.traces.map((trace) => copyLlmRequestCacheTrace(trace)),
      omittedRequestCount: this.omitted,
    }
  }

  /** 清空缓冲。测试隔离用：模块级单例会让前一个用例的 trace 污染后一个。 */
  reset(): void {
    this.traces = []
    this.omitted = 0
  }
}

export function copyLlmRequestCacheTrace(trace: LlmRequestCacheTrace): LlmRequestCacheTrace {
  return {
    provider: trace.provider,
    model: trace.model,
    apiMode: trace.apiMode,
    ...(trace.traceRunId !== undefined ? { traceRunId: trace.traceRunId } : {}),
    ...(trace.workspaceRole !== undefined ? { workspaceRole: trace.workspaceRole } : {}),
    ...(trace.poolId !== undefined ? { poolId: trace.poolId } : {}),
    ...(trace.toolMaskHash !== undefined ? { toolMaskHash: trace.toolMaskHash } : {}),
    ...(trace.promptCacheKey !== undefined ? { promptCacheKey: trace.promptCacheKey } : {}),
    ...(trace.effectiveTtlMs !== undefined ? { effectiveTtlMs: trace.effectiveTtlMs } : {}),
    ...(trace.prefixDriftReason !== undefined ? { prefixDriftReason: trace.prefixDriftReason } : {}),
    ...(trace.prefixFingerprint !== undefined ? { prefixFingerprint: trace.prefixFingerprint } : {}),
    ...(trace.prefixEstimatedTokens !== undefined ? { prefixEstimatedTokens: trace.prefixEstimatedTokens } : {}),
    ...(trace.stablePrefixVersion !== undefined ? { stablePrefixVersion: trace.stablePrefixVersion } : {}),
    ...(trace.cacheHit !== undefined ? { cacheHit: trace.cacheHit } : {}),
    ...(trace.savedTokens !== undefined ? { savedTokens: trace.savedTokens } : {}),
    startedAt: trace.startedAt,
    finishedAt: trace.finishedAt,
    durationMs: trace.durationMs,
    ...(trace.firstResponseMs !== undefined ? { firstResponseMs: trace.firstResponseMs } : {}),
    ...(trace.startGapMs !== undefined ? { startGapMs: trace.startGapMs } : {}),
    ...(trace.idleGapMs !== undefined ? { idleGapMs: trace.idleGapMs } : {}),
    ...(trace.inputTokens !== undefined ? { inputTokens: trace.inputTokens } : {}),
    ...(trace.outputTokens !== undefined ? { outputTokens: trace.outputTokens } : {}),
    ...(trace.cacheReadTokens !== undefined ? { cacheReadTokens: trace.cacheReadTokens } : {}),
    ...(trace.cacheWriteTokens !== undefined ? { cacheWriteTokens: trace.cacheWriteTokens } : {}),
    status: trace.status,
  }
}

const CACHE_TRACE_OPTIONAL_STRINGS = [
  "traceRunId",
  "workspaceRole",
  "toolMaskHash",
  "promptCacheKey",
] as const

const CACHE_TRACE_OPTIONAL_NUMBERS = [
  "effectiveTtlMs",
  "prefixEstimatedTokens",
  "stablePrefixVersion",
  "savedTokens",
  "firstResponseMs",
  "startGapMs",
  "idleGapMs",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
] as const

const CACHE_TRACE_VALID_STATUSES = new Set(["success", "error", "cancelled", "network_error"])

function isValidOptionalNonNegNumber(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0)
}

function isValidOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0)
}

export function isLlmRequestCacheTrace(value: unknown): value is LlmRequestCacheTrace {
  if (!value || typeof value !== "object") return false
  const source = value as Record<string, unknown>
  if (
    typeof source.provider !== "string" ||
    !LLM_REQUEST_TRACE_PROVIDERS.has(source.provider as LlmConfig["provider"]) ||
    typeof source.model !== "string" ||
    typeof source.apiMode !== "string" ||
    source.apiMode.length === 0
  ) {
    return false
  }
  if (!CACHE_TRACE_OPTIONAL_STRINGS.every((key) => isValidOptionalNonEmptyString(source[key]))) return false
  if (!CACHE_TRACE_OPTIONAL_NUMBERS.every((key) => isValidOptionalNonNegNumber(source[key]))) return false
  if (source.poolId !== undefined && source.poolId !== "pool_a" && source.poolId !== "pool_b") return false
  if (
    source.prefixDriftReason !== undefined &&
    (typeof source.prefixDriftReason !== "string" ||
      !LLM_PREFIX_DRIFT_REASONS.has(source.prefixDriftReason as LlmPrefixDriftReason))
  ) {
    return false
  }
  if (
    source.prefixFingerprint !== undefined &&
    (typeof source.prefixFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(source.prefixFingerprint))
  ) {
    return false
  }
  if (
    typeof source.startedAt !== "number" ||
    !Number.isFinite(source.startedAt) ||
    source.startedAt < 0 ||
    typeof source.finishedAt !== "number" ||
    !Number.isFinite(source.finishedAt) ||
    source.finishedAt < source.startedAt ||
    typeof source.durationMs !== "number" ||
    !Number.isFinite(source.durationMs) ||
    source.durationMs < 0
  ) {
    return false
  }
  if (source.cacheHit !== undefined && typeof source.cacheHit !== "boolean") return false
  return typeof source.status === "string" && CACHE_TRACE_VALID_STATUSES.has(source.status)
}

/** G4b: 命中统计的汇总口径（单一口径，harness 与界面共用）。 */
export interface LlmCacheHitStats {
  /** 有命中判定的请求数（拿到 usage 的那些）。 */
  requests: number
  hits: number
  misses: number
  /** hits / requests × 100（requests = 0 时为 0）。 */
  hitRatePct: number
  /** 全部请求的输入 token 之和（含未命中请求）。 */
  inputTokens: number
  /** 命中缓存被复用的输入 token 之和。 */
  cachedInputTokens: number
  /** 命中缓存节省的全价输入 token（= cachedInputTokens）。 */
  savedTokens: number
  /** savedTokens / inputTokens × 100。 */
  savedInputPct: number
}

function emptyCacheHitStats(): LlmCacheHitStats {
  return {
    requests: 0,
    hits: 0,
    misses: 0,
    hitRatePct: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    savedTokens: 0,
    savedInputPct: 0,
  }
}

function percent(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0
  return (part / whole) * 100
}

/**
 * 把一串 trace 汇总成命中统计。
 *
 * 只统计**有命中判定**的请求（cacheHit !== undefined）：失败的请求没有 usage，
 * 把它们算成「未命中」会把命中率压低成一个假数字 —— 那是采样缺失，不是缓存失效。
 */
export function summarizeLlmCacheHits(traces: LlmRequestCacheTrace[]): LlmCacheHitStats {
  const stats = emptyCacheHitStats()
  for (const trace of traces) {
    stats.inputTokens += trace.inputTokens ?? 0
    if (trace.cacheHit === undefined) continue
    stats.requests += 1
    if (trace.cacheHit) stats.hits += 1
    else stats.misses += 1
    const cached = trace.savedTokens ?? trace.cacheReadTokens ?? 0
    stats.cachedInputTokens += cached
    stats.savedTokens += cached
  }
  stats.hitRatePct = percent(stats.hits, stats.requests)
  stats.savedInputPct = percent(stats.savedTokens, stats.inputTokens)
  return stats
}

/** 按 provider 分组汇总（同一前缀在不同通道的命中语义不同，不能混算）。 */
export function summarizeLlmCacheHitsByProvider(
  traces: LlmRequestCacheTrace[],
): Record<string, LlmCacheHitStats> {
  const grouped: Record<string, LlmRequestCacheTrace[]> = {}
  for (const trace of traces) {
    const bucket = (grouped[trace.provider] ??= [])
    bucket.push(trace)
  }
  const result: Record<string, LlmCacheHitStats> = {}
  for (const [provider, providerTraces] of Object.entries(grouped)) {
    result[provider] = summarizeLlmCacheHits(providerTraces)
  }
  return result
}

/** 会话/运行级 LLM 缓存遥测汇总（在 LlmCacheHitStats 口径上补充总量与分 provider 视图）。 */
export interface LlmSessionCacheTelemetry extends LlmCacheHitStats {
  /** 采样总请求数（含无 usage 回调的请求）。 */
  totalRequests: number
  /** 输出 token 之和。 */
  outputTokens: number
  /** 写入前缀缓存的 token 之和。 */
  cacheWriteTokens: number
  /** 真实 token 总开销（inputTokens + outputTokens）。 */
  totalTokens: number
  /** 按 provider 分组的命中统计。 */
  byProvider: Record<string, LlmCacheHitStats>
  /** 汇总时间戳（ISO 8601）。 */
  recordedAt: string
}

/**
 * 汇总一组请求的真实前缀缓存与 token 遥测，供深度生成与会话状态落盘使用。
 */
export function summarizeLlmSessionCacheTelemetry(
  traces: LlmRequestCacheTrace[],
  recordedAt = new Date().toISOString(),
): LlmSessionCacheTelemetry {
  const hitStats = summarizeLlmCacheHits(traces)
  let outputTokens = 0
  let cacheWriteTokens = 0
  for (const trace of traces) {
    if (typeof trace.outputTokens === "number" && Number.isFinite(trace.outputTokens)) {
      outputTokens += trace.outputTokens
    }
    if (typeof trace.cacheWriteTokens === "number" && Number.isFinite(trace.cacheWriteTokens)) {
      cacheWriteTokens += trace.cacheWriteTokens
    }
  }
  return {
    ...hitStats,
    totalRequests: traces.length,
    outputTokens,
    cacheWriteTokens,
    totalTokens: hitStats.inputTokens + outputTokens,
    byProvider: summarizeLlmCacheHitsByProvider(traces),
    recordedAt,
  }
}
