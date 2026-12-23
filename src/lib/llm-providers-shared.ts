import type { LlmConfig, PromptCacheTtl, ReasoningConfig } from "@/stores/wiki-store"
import type {
  AnthropicThinkingBlock,
  StreamThinkingDelta,
  StreamToolCallDelta,
  StreamUsage,
} from "@/lib/llm-stream-parsers"

export type {
  AnthropicThinkingBlock,
  StreamThinkingDelta,
  StreamToolCallDelta,
  StreamUsage,
} from "@/lib/llm-stream-parsers"

export type ContentBlock =
  | { type: "text"; text: string; cacheControl?: boolean; cacheTtl?: PromptCacheTtl }
  | { type: "image"; mediaType: string; dataBase64: string }

export interface ChatMessage {
  /**
   * `tool` 是工具结果消息（agent 循环回填）：chat.completions 用 `{role:"tool",tool_call_id}`，
   * Responses 用 `{type:"function_call_output",call_id}`。类型层曾漏这一档，
   * 调用方只能强转绕过——现在如实声明，避免又一处「类型在擒谎」。
   */
  role: "system" | "user" | "assistant" | "tool"
  content: string | ContentBlock[]
  /** Optional agent/tool-calling extensions (port of v3 agent chain). */
  tool_calls?: Array<{ id?: string; type?: string; function: { name: string; arguments: string } }>
  tool_call_id?: string
  name?: string
  reasoning_content?: string
  /**
   * Anthropic 思考块（含 signature），仅用于回放。
   *
   * 开了 thinking 的请求，带 tool_use 的 assistant 回合必须原样带回产生它的
   * 思考块，否则下一次请求 400。非 Anthropic 通道不填这个字段。
   */
  thinking_blocks?: AnthropicThinkingBlock[]
}

export interface RequestOverrides {
  temperature?: number
  top_p?: number
  top_k?: number
  max_tokens?: number
  stop?: string | string[]
  reasoning?: ReasoningConfig
  jsonSchema?: Record<string, unknown>
  /** Optional tool-calling extensions (port of v3 agent chain). */
  tools?: unknown[]
  toolChoice?: unknown
  /** Optional OpenAI Prompt Caching routing key (mapped to `prompt_cache_key`). */
  promptCacheKey?: string
  /** Optional Anthropic Prompt Caching TTL override ("5m" | "1h"); compat endpoints safely downgrade to "5m". */
  promptCacheTtl?: PromptCacheTtl
  /** Optional run-scoped telemetry attribution ID; never serialized to provider wire payloads. */
  traceRunId?: string
  /** Optional workspace role attribution (e.g. main_control/writing/review/revise/outline/chat); never serialized to wire payloads. */
  workspaceRole?: string
}

export interface StreamCallbacks {
  onToken: (token: string) => void
  onReasoningToken?: (token: string) => void
  onDone: () => void
  onError: (error: Error) => void
  /** Optional agent extensions (port of v3 agent chain). */
  onToolCallDelta?: (delta: { index: number; type?: string; id?: string; name?: string; arguments?: string }) => void
  /**
   * Anthropic 思考块增量（含 signature）。
   *
   * 开 thinking 后带 tool_use 的回合必须原样回传思考块，否则下一次请求 400。
   * 不接这个回调 = 拿不到 signature = 无法回放。
   */
  onThinkingDelta?: (delta: StreamThinkingDelta) => void
  onFinishReason?: (reason: string) => void
  /** 自定义兼容网关缺失流终止信号时通知上层（用于 Draft-first 禁自动 accept）。 */
  onIncompleteStream?: (info: { provider: string; meaningfulOutputChars: number; message: string }) => void
  onUsage?: (usage: { input: number; output: number; cachedInput?: number; cacheWriteInput?: number }) => void
  onUserMemoryDecision?: (decision: { memoryKey: string; action: "accept" | "reject" }) => void
  /** Optional transport status updates (e.g. failover switch notices). */
  onStatus?: (status: string) => void
}

export type PromptCacheStrategy = "explicit" | "implicit" | "none"

type PromptCacheStrategyLookup = (
  config: Pick<LlmConfig, "provider" | "apiMode">,
) => PromptCacheStrategy | undefined

let registeredPromptCacheStrategyLookup: PromptCacheStrategyLookup | null = null

/** 绑定注册表缓存策略查询钩子（由 `provider-registry.ts` 启动时注册，避免双向循环导入）。 */
export function registerPromptCacheStrategyLookup(lookup: PromptCacheStrategyLookup): void {
  registeredPromptCacheStrategyLookup = lookup
}

/**
 * 跨 provider 的 prompt 缓存策略（唯一真源）。
 *
 * 优先委托已注册 Provider 元数据（支持第三方动态注册），未命中时回退内置映射。
 */
export function resolvePromptCacheStrategy(
  config: Pick<LlmConfig, "provider" | "apiMode">,
): PromptCacheStrategy {
  const fromRegistry = registeredPromptCacheStrategyLookup?.(config)
  if (fromRegistry) {
    return fromRegistry
  }
  switch (config.provider) {
    case "anthropic":
    case "minimax":
      return "explicit"
    case "custom":
      return config.apiMode === "anthropic_messages" ? "explicit" : "implicit"
    case "openai":
    case "azure":
    case "google":
    case "cursor-cli":
      return "implicit"
    case "ollama":
    case "claude-code":
    case "codex-cli":
    case "antigravity-cli":
      return "none"
    default:
      return "none"
  }
}

/**
 * trace 侧的 provider 标签：`<provider>:<strategy>`。
 *
 * 只用 llm-request-trace 的**既有**字段（provider / apiMode）就能反推出这个标签，
 * 因此不新增 trace 结构（trace 结构归 TASK-006）；这里提供唯一映射，
 * 避免各处自己拼字符串拼岔。
 */
export function promptCacheTraceLabel(
  config: Pick<LlmConfig, "provider" | "apiMode">,
  strategy: PromptCacheStrategy = resolvePromptCacheStrategy(config),
): string {
  return `${config.provider}:${strategy}`
}

export interface ProviderConfig {
  url: string
  headers: Record<string, string>
  /** Optional per-request dynamic header builder (e.g. Anthropic 1h extended-cache-ttl beta header). */
  buildHeaders?: (body: unknown, overrides?: RequestOverrides) => Record<string, string>
  buildBody: (messages: ChatMessage[], overrides?: RequestOverrides) => unknown
  parseStream: (line: string, preParsed?: unknown) => string | null
  extractUsage?: (line: string, preParsed?: unknown) => StreamUsage | null
  /**
   * 解析流式行里的工具调用增量。缺省 = 该 provider 不回原生 tool_calls。
   * 不实现则 agent 的按流式工具循环永远收不到工具意图（正文为空即一轮空转）。
   */
  parseToolDelta?: (line: string, preParsed?: unknown) => StreamToolCallDelta[] | null
  /**
   * 解析流式行里的思考块增量（仅 Anthropic 系）。缺省 = 该 provider 不回思考块。
   * 不实现则开 thinking 后带 tool_use 的回合拿不到 signature，下一轮请求 400。
   */
  parseThinkingDelta?: (line: string, preParsed?: unknown) => StreamThinkingDelta[] | null
}

export const JSON_CONTENT_TYPE = "application/json"

export function localLlmOriginHeader(): Record<string, string> {
  return { Origin: "http://localhost" }
}

function isLocalOrPrivateHttpEndpoint(endpoint: string): boolean {
  try {
    const parsed = new URL(endpoint)
    const host = parsed.hostname.toLowerCase()
    if (host === "localhost" || host.endsWith(".localhost")) return true
    if (host === "127.0.0.1" || host === "::1" || host === "[::1]") return true
    if (/^10\./.test(host)) return true
    if (/^192\.168\./.test(host)) return true
    const match = host.match(/^172\.(\d+)\./)
    if (match) {
      const second = Number(match[1])
      if (second >= 16 && second <= 31) return true
    }
    return false
  } catch {
    return /^(https?:\/\/)?(localhost|127\.0\.0\.1)([:/]|$)/i.test(endpoint)
  }
}

export function getCustomCompatibleHeaders(apiKey: string, url: string): Record<string, string> {
  return withCustomOriginHeader({
    "Content-Type": JSON_CONTENT_TYPE,
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  }, url)
}

export function withCustomOriginHeader(headers: Record<string, string>, url: string): Record<string, string> {
  return {
    ...headers,
    ...(isLocalOrPrivateHttpEndpoint(url) ? localLlmOriginHeader() : { Origin: "" }),
  }
}

export function effectiveReasoning(config: LlmConfig, overrides?: RequestOverrides): ReasoningConfig {
  return overrides?.reasoning ?? config.reasoning ?? { mode: "auto" }
}

export function reasoningEffort(reasoning: ReasoningConfig): "low" | "medium" | "high" | null {
  if (reasoning.mode === "low" || reasoning.mode === "medium" || reasoning.mode === "high") {
    return reasoning.mode
  }
  if (reasoning.mode === "max" || reasoning.mode === "custom") {
    return "high"
  }
  return null
}

/**
 * 剔除工具 schema 里各厂商不认的 JSON Schema 关键字（递归）。
 * Anthropic 与 Gemini 都对完整 JSON Schema 有保留，共用一个清洗器。
 */
export function sanitizeToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const DROP = new Set(["$schema", "additionalProperties", "$id", "$ref", "definitions", "$defs"])
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (!node || typeof node !== "object") return node
    const src = node as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(src)) {
      if (DROP.has(key)) continue
      out[key] = walk(value)
    }
    return out
  }
  return walk(schema) as Record<string, unknown>
}

export function tryJoinTextBlocks(content: readonly ContentBlock[]): string | null {
  let out = ""
  for (const block of content) {
    if (block.type !== "text") return null
    out += block.text
  }
  return out
}

interface CachedToolEntrySnapshot {
  readonly raw: unknown
  readonly type: unknown
  readonly fn: unknown
  readonly name: unknown
  readonly description: unknown
  readonly parameters: unknown
}

export interface CachedToolConversion<T> {
  readonly snapshots: readonly CachedToolEntrySnapshot[]
  readonly converted: readonly T[]
}

function captureToolEntrySnapshot(raw: unknown): CachedToolEntrySnapshot {
  const rec = raw && typeof raw === "object"
    ? (raw as {
        type?: unknown
        function?: { name?: unknown; description?: unknown; parameters?: unknown }
      })
    : undefined
  const fn = rec?.function
  const fnObj = fn && typeof fn === "object" ? fn : undefined
  return {
    raw,
    type: rec?.type,
    fn,
    name: fnObj?.name,
    description: fnObj?.description,
    parameters: fnObj?.parameters,
  }
}

/**
 * 复用 WeakMap 缓存已清洗/转换的 Provider 工具定义，同时逐项校验数组元素与
 * `type` / `function` / `name` / `description` / `parameters` 引用，防止调用方
 * 原地替换或原地改写字段（数组 length 不变）时命中陈旧工具 schema。
 */
export function getCachedConvertedTools<T>(
  cache: WeakMap<readonly unknown[], CachedToolConversion<T>>,
  tools: readonly unknown[],
  build: (items: readonly unknown[]) => readonly T[],
): readonly T[] {
  const cached = cache.get(tools)
  if (cached && cached.snapshots.length === tools.length) {
    let allMatch = true
    for (let i = 0; i < tools.length; i += 1) {
      const snap = cached.snapshots[i]
      const cur = captureToolEntrySnapshot(tools[i])
      if (
        cur.raw !== snap.raw
        || cur.type !== snap.type
        || cur.fn !== snap.fn
        || cur.name !== snap.name
        || cur.description !== snap.description
        || cur.parameters !== snap.parameters
      ) {
        allMatch = false
        break
      }
    }
    if (allMatch) return cached.converted
  }
  const snapshots = tools.map(captureToolEntrySnapshot)
  const converted = build(tools)
  cache.set(tools, { snapshots, converted })
  return converted
}
