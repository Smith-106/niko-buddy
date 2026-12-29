import type { LlmConfig, PromptCacheTtl } from "@/stores/wiki-store"
import { normalizeStandardJsonSchema } from "./llm-schema-adapter"
import type { CachedToolConversion, ChatMessage, ContentBlock, RequestOverrides } from "./llm-providers-shared"
import {
  effectiveReasoning,
  getCachedConvertedTools,
  JSON_CONTENT_TYPE,
  sanitizeToolSchema,
  tryJoinTextBlocks,
} from "./llm-providers-shared"

/** Anthropic 1h Prompt Caching 扩展 TTL 所需的 beta 协议头值。 */
export const ANTHROPIC_EXTENDED_CACHE_TTL_BETA = "extended-cache-ttl-2025-04-11"

interface AnthropicCacheControl {
  type: "ephemeral"
  ttl?: "1h"
}

/**
 * 解析当前 Anthropic 通道实际生效的 Prompt Cache TTL。
 *
 * 仅官方 `anthropic` 与 `custom + anthropic_messages` 在非 Bearer 兼容端点上启用 `"1h"`；
 * MiniMax / DashScope 等 Bearer 兼容网关尚未普遍支持 `ttl: "1h"`，一律安全降级为 `"5m"`。
 */
export function resolveAnthropicCacheTtl(
  config: Pick<LlmConfig, "provider" | "apiMode" | "promptCacheTtl" | "customEndpoint">,
  url?: string,
  overrides?: Pick<RequestOverrides, "promptCacheTtl">,
): PromptCacheTtl {
  const requested = overrides?.promptCacheTtl ?? config.promptCacheTtl ?? "5m"
  if (requested !== "1h") return "5m"
  if (config.provider === "minimax") return "5m"
  const isAnthropicWire =
    config.provider === "anthropic" ||
    (config.provider === "custom" && config.apiMode === "anthropic_messages")
  if (!isAnthropicWire) return "5m"
  const effectiveUrl = url ?? (config.provider === "custom" ? config.customEndpoint : "")
  if (effectiveUrl && requiresBearerAuth(effectiveUrl)) return "5m"
  return "1h"
}

function buildAnthropicCacheControl(ttl: PromptCacheTtl): AnthropicCacheControl {
  return ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" }
}

/**
 * #204.10：解析单个缓存块的实际 TTL。
 * - 当通道本身不支持或未启用 `1h` 时统一回落 `5m`；
 * - 当通道启用 `1h` 时默认继承 `1h`，仅当块显式声明短命覆盖（`blockTtl === "5m"`）时才降级。
 */
export function resolveBlockCacheTtl(
  channelTtl: PromptCacheTtl,
  blockTtl?: PromptCacheTtl,
): PromptCacheTtl {
  if (channelTtl !== "1h") return "5m"
  return blockTtl === "5m" ? "5m" : "1h"
}

function toAnthropicContent(
  content: string | ContentBlock[],
  channelTtl: PromptCacheTtl,
): unknown {
  if (typeof content === "string") return content
  const hasCacheControl = content.some((b) => b.type === "text" && b.cacheControl)
  if (!hasCacheControl) {
    const plainText = tryJoinTextBlocks(content)
    if (plainText !== null) return plainText
  }
  return content.map((b) => {
    if (b.type === "text") {
      return b.cacheControl
        ? {
            type: "text",
            text: b.text,
            cache_control: buildAnthropicCacheControl(resolveBlockCacheTtl(channelTtl, b.cacheTtl)),
          }
        : { type: "text", text: b.text }
    }
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: b.mediaType,
        data: b.dataBase64,
      },
    }
  })
}

function flattenAnthropicSystem(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content
  return content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
}

/**
 * system 段的线格式。
 *
 * 没有 cacheControl 断点时仍是纯字符串（与旧行为逐字节一致）；一旦某个 text 块带了
 * cacheControl，就升级成 content block 数组并落 `cache_control: { type: "ephemeral" }`。
 * 不升级的话，断点会被 flatten 抹成普通文本 —— 上游根本收不到 prompt cache 标记，
 * 稳定前缀就算做了版本化也命中不了缓存。
 *
 * 拼接语义保持不变：消息内部块之间不插分隔符，消息之间仍以 `\n` 连接。
 */
function toAnthropicSystem(
  systemMessages: ChatMessage[],
  channelTtl: PromptCacheTtl,
): string | Array<Record<string, unknown>> | undefined {
  if (systemMessages.length === 0) return undefined

  type Segment = { text: string; cacheControl: boolean; ttl?: PromptCacheTtl }
  const segments: Segment[] = []
  for (const message of systemMessages) {
    const pieces: Segment[] = typeof message.content === "string"
      ? [{ text: message.content, cacheControl: false }]
      : message.content.flatMap((block) =>
          block.type === "text"
            ? [
                {
                  text: block.text,
                  cacheControl: Boolean(block.cacheControl),
                  ...(block.cacheControl
                    ? { ttl: resolveBlockCacheTtl(channelTtl, block.cacheTtl) }
                    : {}),
                },
              ]
            : [],
        )
    if (pieces.length === 0) continue
    // 消息之间仍以 "\n" 连接（旧口径：每条 flatten 后 join("\n")）
    const separator = segments.length > 0 ? "\n" : ""
    segments.push({ ...pieces[0], text: `${separator}${pieces[0].text}` }, ...pieces.slice(1))
  }
  if (segments.length === 0) return undefined

  const flattened = segments.map((segment) => segment.text).join("")
  if (!flattened) return undefined
  if (!segments.some((segment) => segment.cacheControl)) return flattened

  // 相邻且 cacheControl 标志与有效 TTL 都相同的段合并成一个块：块边界就是缓存断点，不能多也不能少。
  const blocks: Array<Record<string, unknown>> = []
  for (const segment of segments) {
    const last = blocks[blocks.length - 1] as
      | { text?: string; cache_control?: AnthropicCacheControl }
      | undefined
    const lastCached = Boolean(last?.cache_control)
    const lastTtl: PromptCacheTtl | undefined = last?.cache_control
      ? (last.cache_control.ttl ?? "5m")
      : undefined
    if (last && lastCached === segment.cacheControl && lastTtl === segment.ttl) {
      last.text = `${last.text ?? ""}${segment.text}`
      continue
    }
    blocks.push({
      type: "text",
      text: segment.text,
      ...(segment.cacheControl
        ? { cache_control: buildAnthropicCacheControl(segment.ttl ?? "5m") }
        : {}),
    })
  }
  return blocks
}

/**
 * 合并相邻同角色回合。Anthropic 要求严格交替，块数组不能被当作「已合并」。
 * 两边都是字符串时保持字符串（最紧凑）；否则提升成 text block 再拼。
 */
function mergeAnthropicContent(previous: unknown, next: unknown): unknown {
  if (typeof previous === "string" && typeof next === "string") {
    return `${previous}\n${next}`
  }
  const toBlocks = (value: unknown): unknown[] => {
    if (typeof value === "string") return [{ type: "text", text: value }]
    return Array.isArray(value) ? value : []
  }
  return [...toBlocks(previous), ...toBlocks(next)]
}

/**
 * OpenAI 形状的 tools → Anthropic 形状。
 *   { type:"function", function:{ name, description, parameters } }
 *   → { name, description, input_schema }
 *
 * input_schema 做与 Gemini 同一套清洗：Anthropic 的 input_schema 只接受
 * JSON Schema 的一个子集，$schema / $ref / additionalProperties 等关键字
 * 可能被上游以 400 拒绝。两条工具通道共用一个清洗函数，避免行为分叉。
 */
const anthropicToolsCache = new WeakMap<
  readonly unknown[],
  CachedToolConversion<Record<string, unknown>>
>()

function toAnthropicTools(
  tools: unknown[],
  cacheControl: AnthropicCacheControl,
): Array<Record<string, unknown>> {
  const base = getCachedConvertedTools(anthropicToolsCache, tools, (items) => {
    const built: Array<Record<string, unknown>> = []
    for (const raw of items) {
      const t = raw as { type?: string; function?: { name?: string; description?: string; parameters?: Record<string, unknown> } }
      if (!t?.function?.name) continue
      built.push({
        name: t.function.name,
        ...(t.function.description ? { description: t.function.description } : {}),
        input_schema: t.function.parameters
          ? sanitizeToolSchema(t.function.parameters)
          : { type: "object", properties: {} },
      })
    }
    return built
  })
  if (base.length === 0) return []
  // 浅拷贝外壳并复制末尾元素，确保 clampAnthropicCacheBreakpoints 删除 cache_control 时不污染缓存
  const out = base.slice()
  out[out.length - 1] = { ...out[out.length - 1], cache_control: { ...cacheControl } }
  return out
}

const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4

/**
 * Anthropic 硬限制每次请求最多 4 个 `cache_control` 断点（跨 `tools` / `system` / `messages` 累计）。
 *
 * 保留优先级（对齐 Anthropic wire 评估顺序 `tools -> system -> messages`）：
 *   1. `tools` 末尾工具断点（BP1）；
 *   2. `system` 前缀块（BP2，按从早到晚顺序）；
 *   3. `messages` 保留最早锚点（BP3）与最新滚动尾断点（BP4），超额时优先裁中间陈旧断点。
 */
function clampAnthropicCacheBreakpoints(
  system: string | Array<Record<string, unknown>> | undefined,
  tools: Array<Record<string, unknown>>,
  messages: Array<{ role: "user" | "assistant"; content: unknown }>,
): void {
  const hasCacheControl = (block: unknown): block is Record<string, unknown> =>
    Boolean(block && typeof block === "object" && "cache_control" in block && (block as Record<string, unknown>).cache_control !== undefined)

  const toolBreakpoints: Record<string, unknown>[] = []
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    if (hasCacheControl(tools[i])) toolBreakpoints.push(tools[i]!)
  }

  const systemBreakpoints: Record<string, unknown>[] = []
  if (Array.isArray(system)) {
    for (const block of system) {
      if (hasCacheControl(block)) systemBreakpoints.push(block)
    }
  }

  const messageBreakpoints: Record<string, unknown>[] = []
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (hasCacheControl(block)) messageBreakpoints.push(block)
    }
  }

  const total = toolBreakpoints.length + systemBreakpoints.length + messageBreakpoints.length
  if (total <= ANTHROPIC_MAX_CACHE_BREAKPOINTS) return

  const kept = new Set<Record<string, unknown>>()
  let remaining = ANTHROPIC_MAX_CACHE_BREAKPOINTS

  // 若存在消息级断点，最后一个断点（滚动尾 BP4）必留
  const tailMessageBp = messageBreakpoints.length > 0
    ? messageBreakpoints[messageBreakpoints.length - 1]!
    : undefined
  if (tailMessageBp) {
    kept.add(tailMessageBp)
    remaining -= 1
  }

  const headCandidates = [
    ...toolBreakpoints,
    ...systemBreakpoints,
    ...(tailMessageBp ? messageBreakpoints.slice(0, -1) : []),
  ]
  for (const candidate of headCandidates) {
    if (remaining <= 0) break
    kept.add(candidate)
    remaining -= 1
  }

  for (const block of [...toolBreakpoints, ...systemBreakpoints, ...messageBreakpoints]) {
    if (!kept.has(block)) {
      delete block.cache_control
    }
  }
}

/**
 * Anthropic 要求同一请求内长 TTL（1h）块必须严格排在短 TTL（5m）块之前。
 * 按 wire 评估顺序 `tools -> system -> messages` 扫描：遇到首个 5m 断点后，
 * 后续任何 1h 断点自动降级为 5m，避免触发上游 400 协议错误。
 */
function enforceAnthropicTtlOrdering(
  system: string | Array<Record<string, unknown>> | undefined,
  tools: Array<Record<string, unknown>>,
  messages: Array<{ role: "user" | "assistant"; content: unknown }>,
): void {
  let seenShortTtl = false
  const visit = (block: unknown): void => {
    if (!block || typeof block !== "object") return
    const record = block as { cache_control?: AnthropicCacheControl }
    if (!record.cache_control) return
    if (record.cache_control.ttl !== "1h") {
      seenShortTtl = true
      return
    }
    if (seenShortTtl) {
      record.cache_control = { type: "ephemeral" }
    }
  }

  for (const tool of tools) visit(tool)
  if (Array.isArray(system)) {
    for (const block of system) visit(block)
  }
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) visit(block)
  }
}

/**
 * 检测已构建的 Anthropic 请求体中是否实际包含任一 `ttl: "1h"` 缓存断点。
 * 用于动态决定是否附加 `anthropic-beta: extended-cache-ttl-2025-04-11` 头。
 */
export function anthropicBodyUsesExtendedTtl(body: unknown): boolean {
  if (!body || typeof body !== "object") return false
  const record = body as {
    tools?: unknown
    system?: unknown
    messages?: unknown
  }
  const has1h = (block: unknown): boolean => {
    if (!block || typeof block !== "object") return false
    const cc = (block as { cache_control?: { ttl?: unknown } }).cache_control
    return Boolean(cc && cc.ttl === "1h")
  }
  if (Array.isArray(record.tools) && record.tools.some(has1h)) return true
  if (Array.isArray(record.system) && record.system.some(has1h)) return true
  if (Array.isArray(record.messages)) {
    for (const msg of record.messages) {
      if (!msg || typeof msg !== "object") continue
      const content = (msg as { content?: unknown }).content
      if (Array.isArray(content) && content.some(has1h)) return true
    }
  }
  return false
}

/**
 * 解析 assistant.tool_calls 的 arguments（JSON 字符串）成 Anthropic 的 input 对象。
 * 参数非法时退回空对象，避免整轮请求 400。
 */
function toAnthropicToolInput(rawArgs: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(rawArgs)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * 把一条 tool 结果消息转成 Anthropic 的 tool_result block。
 * Anthropic 要求 tool_result 放在 **user** 回合里，且用 tool_use_id 关联。
 */
function toAnthropicToolResultBlock(
  message: ChatMessage,
  channelTtl: PromptCacheTtl,
): Record<string, unknown> {
  const cachedBlock = Array.isArray(message.content)
    ? [...message.content].reverse().find((b) => b.type === "text" && b.cacheControl)
    : undefined
  return {
    type: "tool_result",
    tool_use_id: message.tool_call_id ?? "",
    content: typeof message.content === "string" ? message.content : flattenAnthropicSystem(message.content),
    ...(cachedBlock && cachedBlock.type === "text"
      ? { cache_control: buildAnthropicCacheControl(resolveBlockCacheTtl(channelTtl, cachedBlock.cacheTtl)) }
      : {}),
  }
}

function flushPendingToolResults(
  conversationMessages: Array<{ role: "user" | "assistant"; content: unknown }>,
  pendingToolResults: Record<string, unknown>[],
): void {
  if (pendingToolResults.length === 0) return
  const previous = conversationMessages[conversationMessages.length - 1]
  if (previous && previous.role === "user") {
    previous.content = mergeAnthropicContent(previous.content, pendingToolResults)
  } else {
    conversationMessages.push({ role: "user", content: pendingToolResults })
  }
}

function buildAnthropicTurnContent(
  message: ChatMessage,
  channelTtl: PromptCacheTtl,
  includeThinking: boolean,
): unknown | null {
  const content = toAnthropicContent(message.content, channelTtl)
  const toolUseBlocks =
    message.role === "assistant" && message.tool_calls?.length
      ? message.tool_calls.map((call) => ({
          type: "tool_use",
          id: call.id ?? `toolu_${call.function.name}`,
          name: call.function.name,
          input: toAnthropicToolInput(call.function.arguments),
        }))
      : []
  const thinkingBlocks =
    message.role === "assistant" && includeThinking && message.thinking_blocks?.length
      ? message.thinking_blocks.map((block) =>
          block.type === "redacted_thinking"
            ? { type: "redacted_thinking", data: block.data ?? "" }
            : { type: "thinking", thinking: block.thinking ?? "", signature: block.signature ?? "" },
        )
      : []
  const hasContent = !(content === "" || (Array.isArray(content) && content.length === 0))
  if (!hasContent && toolUseBlocks.length === 0 && thinkingBlocks.length === 0) return null
  if (thinkingBlocks.length === 0 && toolUseBlocks.length === 0) return content
  const contentBlocks = hasContent ? (Array.isArray(content) ? content : [{ type: "text", text: content }]) : []
  return [...thinkingBlocks, ...contentBlocks, ...toolUseBlocks]
}

function toAnthropicToolChoice(toolChoice: unknown): Record<string, unknown> | undefined {
  if (toolChoice === undefined || toolChoice === null) return undefined
  if (typeof toolChoice === "string") {
    const normalized = toolChoice.trim().toLowerCase()
    if (normalized === "auto") return { type: "auto" }
    if (normalized === "required" || normalized === "any") return { type: "any" }
    if (normalized === "none") return { type: "none" }
    return undefined
  }
  if (typeof toolChoice === "object") {
    const obj = toolChoice as { type?: unknown; name?: unknown; function?: { name?: unknown } }
    const directName = typeof obj.name === "string" ? obj.name.trim() : ""
    const nestedName = typeof obj.function?.name === "string" ? obj.function.name.trim() : ""
    const fnName = directName || nestedName
    if (fnName) return { type: "tool", name: fnName }
    if (typeof obj.type === "string") return toAnthropicToolChoice(obj.type)
  }
  return undefined
}

function buildAnthropicOptionalFields(overrides?: RequestOverrides): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  if (overrides?.temperature !== undefined) fields.temperature = overrides.temperature
  if (overrides?.top_p !== undefined) fields.top_p = overrides.top_p
  if (overrides?.top_k !== undefined) fields.top_k = overrides.top_k
  if (overrides?.stop !== undefined) {
    fields.stop_sequences = Array.isArray(overrides.stop) ? overrides.stop : [overrides.stop]
  }
  if (overrides?.jsonSchema && typeof overrides.jsonSchema === "object" && !Array.isArray(overrides.jsonSchema)) {
    fields.output_config = { format: { type: "json_schema", schema: normalizeStandardJsonSchema(overrides.jsonSchema) } }
  }
  return fields
}

function buildAnthropicBody(
  messages: ChatMessage[],
  overrides?: RequestOverrides,
  options?: { includeThinking?: boolean; promptCacheTtl?: PromptCacheTtl },
): Record<string, unknown> {
  const channelTtl: PromptCacheTtl = options?.promptCacheTtl ?? "5m"
  const cacheControl = buildAnthropicCacheControl(channelTtl)
  const systemMessages = messages.filter((m) => m.role === "system")
  const anthropicTools = overrides?.tools?.length ? toAnthropicTools(overrides.tools, cacheControl) : []

  const conversationMessages: Array<{ role: "user" | "assistant"; content: unknown }> = []
  let pendingToolResults: Record<string, unknown>[] = []

  for (const message of messages) {
    if (message.role === "system") continue
    if (message.role === "tool" || message.tool_call_id) {
      pendingToolResults.push(toAnthropicToolResultBlock(message, channelTtl))
      continue
    }
    if (pendingToolResults.length > 0) {
      flushPendingToolResults(conversationMessages, pendingToolResults)
      pendingToolResults = []
    }
    const merged = buildAnthropicTurnContent(message, channelTtl, Boolean(options?.includeThinking))
    if (merged === null) continue
    const role = message.role === "assistant" ? "assistant" : "user"
    const previous = conversationMessages[conversationMessages.length - 1]
    if (previous && previous.role === role) {
      previous.content = mergeAnthropicContent(previous.content, merged)
      continue
    }
    conversationMessages.push({ role, content: merged })
  }

  flushPendingToolResults(conversationMessages, pendingToolResults)

  const system = toAnthropicSystem(systemMessages, channelTtl)
  clampAnthropicCacheBreakpoints(system, anthropicTools, conversationMessages)
  enforceAnthropicTtlOrdering(system, anthropicTools, conversationMessages)

  const toolChoice = anthropicTools.length > 0 ? toAnthropicToolChoice(overrides?.toolChoice) : undefined

  return {
    messages: conversationMessages,
    ...(system !== undefined ? { system } : {}),
    stream: true,
    max_tokens: overrides?.max_tokens ?? 4096,
    ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...buildAnthropicOptionalFields(overrides),
  }
}

/**
 * 开思考时 max_tokens 的上限（思考 + 正文）。取 Sonnet 级别当前公开的输出上限 64000，
 * 超出会被 Anthropic 以 400 拒绝。
 */
const ANTHROPIC_MAX_TOKENS_CEILING = 64_000

export function buildAnthropicBodyWithReasoning(
  config: LlmConfig,
  messages: ChatMessage[],
  overrides?: RequestOverrides,
  url?: string,
): Record<string, unknown> {
  const reasoning = effectiveReasoning(config, overrides)
  const thinkingEnabled = reasoning.mode !== "auto" && reasoning.mode !== "off"
  const effectiveTtl = resolveAnthropicCacheTtl(config, url, overrides)
  // 回放思考块必须与「本次真的开 thinking」一致：没开 thinking 却带思考块，
  // 反而会被 Anthropic 拒。
  const body = buildAnthropicBody(messages, overrides, {
    includeThinking: thinkingEnabled,
    promptCacheTtl: effectiveTtl,
  })
  if (!thinkingEnabled) return body

  const rawBudget =
    reasoning.mode === "custom" && reasoning.budgetTokens !== undefined
      ? reasoning.budgetTokens
      : reasoning.mode === "low"
        ? 1024
        : reasoning.mode === "medium"
          ? 4096
        : 8192
  const maxAllowedBudget = Math.max(1024, ANTHROPIC_MAX_TOKENS_CEILING - 1)
  const normalizedBudget = Number.isFinite(rawBudget) ? Math.floor(rawBudget) : 8192
  const budgetTokens = Math.min(maxAllowedBudget, Math.max(1024, normalizedBudget))
  // Anthropic 的 max_tokens 是「思考 + 正文」总上限，且硬性要求 max_tokens > thinking.budget_tokens。
  // 调用方传的 max_tokens 表达正文预算（如深度章节 12000），开思考时叠加思考预算并钳制在天花板内，
  // 同时保证即便 budgetTokens 接近上限，max_tokens 依然严格大于 budgetTokens。
  const answerTokens = body.max_tokens as number
  body.max_tokens = Math.min(
    ANTHROPIC_MAX_TOKENS_CEILING,
    Math.max(answerTokens + budgetTokens, budgetTokens + 1),
  )
  body.thinking = { type: "enabled", budget_tokens: budgetTokens }
  delete body.temperature
  delete body.top_p
  delete body.top_k
  return body
}

function requiresBearerAuth(url: string): boolean {
  const normalized = url.toLowerCase().replace(/\/+$/, "")
  return (
    normalized.startsWith("https://api.minimax.io/anthropic") ||
    normalized.startsWith("https://api.minimaxi.com/anthropic") ||
    normalized.startsWith("https://coding.dashscope.aliyuncs.com/apps/anthropic")
  )
}

export function buildAnthropicUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, "")
  if (/\/v\d+\/messages$/i.test(trimmed)) return trimmed
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/messages`
  return `${trimmed}/v1/messages`
}

export function buildAnthropicHeaders(
  apiKey: string,
  url: string,
  options?: { promptCacheTtl?: PromptCacheTtl },
): Record<string, string> {
  const base: Record<string, string> = {
    "Content-Type": JSON_CONTENT_TYPE,
  }
  if (requiresBearerAuth(url)) {
    base.Authorization = `Bearer ${apiKey}`
  } else {
    base["x-api-key"] = apiKey
    base["anthropic-version"] = "2023-06-01"
    base["anthropic-dangerous-direct-browser-access"] = "true"
    if (options?.promptCacheTtl === "1h") {
      base["anthropic-beta"] = ANTHROPIC_EXTENDED_CACHE_TTL_BETA
    }
  }
  return base
}

/**
 * 基于实际序列化后的 Anthropic body 动态校准请求头：
 * 非 Bearer 网关且 body 含任一 `ttl: "1h"` 断点时附带 `anthropic-beta`；否则移除，确保 Header/Body 协议严格一致。
 */
export function resolveAnthropicRequestHeaders(
  baseHeaders: Record<string, string>,
  url: string,
  body: unknown,
): Record<string, string> {
  const next = { ...baseHeaders }
  if (!requiresBearerAuth(url) && anthropicBodyUsesExtendedTtl(body)) {
    next["anthropic-beta"] = ANTHROPIC_EXTENDED_CACHE_TTL_BETA
  } else {
    delete next["anthropic-beta"]
  }
  return next
}
