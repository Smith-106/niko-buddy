import type { LlmConfig } from "@/stores/wiki-store"
import { normalizeStandardJsonSchema } from "./llm-schema-adapter"
import type { ChatMessage, ContentBlock, RequestOverrides } from "./llm-providers-shared"
import {
  effectiveReasoning,
  JSON_CONTENT_TYPE,
  sanitizeToolSchema,
  tryJoinTextBlocks,
} from "./llm-providers-shared"

function toAnthropicContent(content: string | ContentBlock[]): unknown {
  if (typeof content === "string") return content
  const hasCacheControl = content.some((b) => b.type === "text" && b.cacheControl)
  if (!hasCacheControl) {
    const plainText = tryJoinTextBlocks(content)
    if (plainText !== null) return plainText
  }
  return content.map((b) => {
    if (b.type === "text") {
      return b.cacheControl
        ? { type: "text", text: b.text, cache_control: { type: "ephemeral" } }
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
): string | Array<Record<string, unknown>> | undefined {
  if (systemMessages.length === 0) return undefined

  type Segment = { text: string; cacheControl: boolean }
  const segments: Segment[] = []
  for (const message of systemMessages) {
    const pieces: Segment[] = typeof message.content === "string"
      ? [{ text: message.content, cacheControl: false }]
      : message.content.flatMap((block) =>
          block.type === "text"
            ? [{ text: block.text, cacheControl: Boolean(block.cacheControl) }]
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

  // 相邻且 cacheControl 标志相同的段合并成一个块：块边界就是缓存断点，不能多也不能少。
  const blocks: Array<Record<string, unknown>> = []
  for (const segment of segments) {
    const last = blocks[blocks.length - 1] as { text?: string; cache_control?: unknown } | undefined
    if (last && Boolean(last.cache_control) === segment.cacheControl) {
      last.text = `${last.text ?? ""}${segment.text}`
      continue
    }
    blocks.push({
      type: "text",
      text: segment.text,
      ...(segment.cacheControl ? { cache_control: { type: "ephemeral" } } : {}),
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
  { length: number; tools: ReadonlyArray<Record<string, unknown>> }
>()

function toAnthropicTools(tools: unknown[]): Array<Record<string, unknown>> {
  const cached = anthropicToolsCache.get(tools)
  let base: ReadonlyArray<Record<string, unknown>>
  if (cached && cached.length === tools.length) {
    base = cached.tools
  } else {
    const built: Array<Record<string, unknown>> = []
    for (const raw of tools) {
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
    base = built
    anthropicToolsCache.set(tools, { length: tools.length, tools: base })
  }
  if (base.length === 0) return []
  // 浅拷贝外壳并复制末尾元素，确保 clampAnthropicCacheBreakpoints 删除 cache_control 时不污染缓存
  const out = base.slice()
  out[out.length - 1] = { ...out[out.length - 1], cache_control: { type: "ephemeral" } }
  return out
}

const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4

/**
 * Anthropic 硬限制每次请求最多 4 个 `cache_control` 断点（跨 `system` / `tools` / `messages` 累计）。
 *
 * 保留优先级（从高到低）：
 *   1. `system` 前缀块（按从早到晚顺序）；
 *   2. `tools` 末尾工具断点；
 *   3. `messages` 历史块（按从早到晚顺序，优先保住稳定前缀断点，裁掉尾部超出预算的断点）。
 */
function clampAnthropicCacheBreakpoints(
  system: string | Array<Record<string, unknown>> | undefined,
  tools: Array<Record<string, unknown>>,
  messages: Array<{ role: "user" | "assistant"; content: unknown }>,
): void {
  let remaining = ANTHROPIC_MAX_CACHE_BREAKPOINTS
  const consumeOrStrip = (block: Record<string, unknown>): void => {
    if (!("cache_control" in block) || block.cache_control === undefined) return
    if (remaining > 0) {
      remaining -= 1
      return
    }
    delete block.cache_control
  }

  if (Array.isArray(system)) {
    for (const block of system) {
      if (block && typeof block === "object") {
        consumeOrStrip(block)
      }
    }
  }

  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i]
    if (tool && typeof tool === "object") {
      consumeOrStrip(tool)
    }
  }

  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block && typeof block === "object") {
        consumeOrStrip(block as Record<string, unknown>)
      }
    }
  }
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
function toAnthropicToolResultBlock(message: ChatMessage): Record<string, unknown> {
  const hasCacheControl =
    Array.isArray(message.content) && message.content.some((b) => b.type === "text" && b.cacheControl)
  return {
    type: "tool_result",
    tool_use_id: message.tool_call_id ?? "",
    content: typeof message.content === "string" ? message.content : flattenAnthropicSystem(message.content),
    ...(hasCacheControl ? { cache_control: { type: "ephemeral" } } : {}),
  }
}

function buildAnthropicBody(
  messages: ChatMessage[],
  overrides?: RequestOverrides,
  options?: { includeThinking?: boolean },
): Record<string, unknown> {
  const systemMessages = messages.filter((m) => m.role === "system")
  const anthropicTools = overrides?.tools?.length ? toAnthropicTools(overrides.tools) : []

  const conversationMessages: Array<{ role: "user" | "assistant"; content: unknown }> = []
  // 待并入下一条 user 回合的 tool_result blocks（Anthropic 要求它们在 user 回合内）
  let pendingToolResults: Record<string, unknown>[] = []

  for (const message of messages) {
    if (message.role === "system") continue

    // tool 结果 → 收集成 tool_result，等 flush 到 user 回合
    if (message.role === "tool" || message.tool_call_id) {
      pendingToolResults.push(toAnthropicToolResultBlock(message))
      continue
    }

    // 有 tool_result 待合并时，必须先落一个 user 回合承载它们
    if (pendingToolResults.length > 0) {
      const previous = conversationMessages[conversationMessages.length - 1]
      if (previous && previous.role === "user") {
        previous.content = mergeAnthropicContent(previous.content, pendingToolResults)
      } else {
        conversationMessages.push({ role: "user", content: pendingToolResults })
      }
      pendingToolResults = []
    }

    const content = toAnthropicContent(message.content)
    const toolUseBlocks =
      message.role === "assistant" && message.tool_calls?.length
        ? message.tool_calls.map((call) => ({
            type: "tool_use",
            id: call.id ?? `toolu_${call.function.name}`,
            name: call.function.name,
            input: toAnthropicToolInput(call.function.arguments),
          }))
        : []

    const hasContent = !(content === "" || (Array.isArray(content) && content.length === 0))

    const role = message.role === "assistant" ? "assistant" : "user"
    // 开了 thinking 的请求，带 tool_use 的 assistant 回合必须原样带回思考块
    // （含 signature），否则下一次请求 400。思考块必须排在 text / tool_use 之前。
    const thinkingBlocks =
      message.role === "assistant" && options?.includeThinking && message.thinking_blocks?.length
        ? message.thinking_blocks.map((block) =>
            block.type === "redacted_thinking"
              ? { type: "redacted_thinking", data: block.data ?? "" }
              : { type: "thinking", thinking: block.thinking ?? "", signature: block.signature ?? "" },
          )
        : []
    if (!hasContent && toolUseBlocks.length === 0 && thinkingBlocks.length === 0) continue

    // assistant 带 tool_use 时必须是块数组（thinking + text + tool_use 可共存）
    const merged: unknown =
      thinkingBlocks.length > 0
        ? [
            ...thinkingBlocks,
            ...(hasContent
              ? Array.isArray(content)
                ? content
                : [{ type: "text", text: content }]
              : []),
            ...toolUseBlocks,
          ]
        : toolUseBlocks.length > 0
          ? [
              ...(hasContent
                ? Array.isArray(content)
                  ? content
                  : [{ type: "text", text: content }]
                : []),
              ...toolUseBlocks,
            ]
          : content

    const previous = conversationMessages[conversationMessages.length - 1]
    // 保持 user/assistant 交替：同角色相邻回合必须合并
    if (previous && previous.role === role) {
      previous.content = mergeAnthropicContent(previous.content, merged)
      continue
    }
    conversationMessages.push({ role, content: merged })
  }

  // 末尾还有未消费的 tool_result（例如最后一条就是工具结果）
  if (pendingToolResults.length > 0) {
    const previous = conversationMessages[conversationMessages.length - 1]
    if (previous && previous.role === "user") {
      previous.content = mergeAnthropicContent(previous.content, pendingToolResults)
    } else {
      conversationMessages.push({ role: "user", content: pendingToolResults })
    }
  }

  const system = toAnthropicSystem(systemMessages)
  clampAnthropicCacheBreakpoints(system, anthropicTools, conversationMessages)

  return {
    messages: conversationMessages,
    ...(system !== undefined ? { system } : {}),
    stream: true,
    max_tokens: overrides?.max_tokens ?? 4096,
    ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
    ...(overrides?.temperature !== undefined ? { temperature: overrides.temperature } : {}),
    ...(overrides?.top_p !== undefined ? { top_p: overrides.top_p } : {}),
    ...(overrides?.top_k !== undefined ? { top_k: overrides.top_k } : {}),
    ...(overrides?.stop !== undefined
      ? { stop_sequences: Array.isArray(overrides.stop) ? overrides.stop : [overrides.stop] }
      : {}),
    ...(overrides?.jsonSchema && typeof overrides.jsonSchema === "object" && !Array.isArray(overrides.jsonSchema)
      ? { output_config: { format: { type: "json_schema", schema: normalizeStandardJsonSchema(overrides.jsonSchema) } } }
      : {}),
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
): Record<string, unknown> {
  const reasoning = effectiveReasoning(config, overrides)
  const thinkingEnabled = reasoning.mode !== "auto" && reasoning.mode !== "off"
  // 回放思考块必须与「本次真的开 thinking」一致：没开 thinking 却带思考块，
  // 反而会被 Anthropic 拒。
  const body = buildAnthropicBody(messages, overrides, { includeThinking: thinkingEnabled })
  if (!thinkingEnabled) return body

  const budget =
    reasoning.mode === "custom" && reasoning.budgetTokens !== undefined
      ? reasoning.budgetTokens
      : reasoning.mode === "low"
        ? 1024
        : reasoning.mode === "medium"
          ? 4096
        : 8192
  const budgetTokens = Math.max(1024, budget)
  // Anthropic 的 max_tokens 是「思考 + 正文」总上限，budget_tokens 从中扣。调用方传的 max_tokens
  // 表达的是正文预算（如深度章节 12000），所以开思考时把思考预算叠加上去；否则 high 档
  // 8192 思考会把 12000 正文预算压到 ~3800，长文每次被截断、触发扩写补足循环。
  // 此前「不够就抬到 budget+1」只给正文留 1 个 token。
  const answerTokens = body.max_tokens as number
  body.max_tokens = Math.min(ANTHROPIC_MAX_TOKENS_CEILING, answerTokens + budgetTokens)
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

export function buildAnthropicHeaders(apiKey: string, url: string): Record<string, string> {
  const base: Record<string, string> = {
    "Content-Type": JSON_CONTENT_TYPE,
  }
  if (requiresBearerAuth(url)) {
    base.Authorization = `Bearer ${apiKey}`
  } else {
    base["x-api-key"] = apiKey
    base["anthropic-version"] = "2023-06-01"
    base["anthropic-dangerous-direct-browser-access"] = "true"
  }
  return base
}
