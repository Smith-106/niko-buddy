import type { LlmConfig } from "@/stores/wiki-store"
import { isAzureOpenAiEndpoint } from "@/lib/azure-openai"
import { applyJsonSchemaOverride } from "./llm-schema-adapter"
import { defaultModelHealthRegistry } from "./llm-resilience"
import type { CachedToolConversion, ChatMessage, ContentBlock, RequestOverrides } from "./llm-providers-shared"
import { effectiveReasoning, getCachedConvertedTools, reasoningEffort, tryJoinTextBlocks } from "./llm-providers-shared"

function toOpenAiContent(content: string | ContentBlock[]): unknown {
  if (typeof content === "string") return content
  const plainText = tryJoinTextBlocks(content)
  if (plainText !== null) {
    return plainText
  }
  return content.map((b) => {
    if (b.type === "text") return { type: "text", text: b.text }
    return {
      type: "image_url",
      image_url: { url: `data:${b.mediaType};base64,${b.dataBase64}` },
    }
  })
}

function buildOpenAiBody(
  messages: ChatMessage[],
  overrides?: RequestOverrides,
): Record<string, unknown> {
  const translated = messages.map((m) => ({
    role: m.role,
    content: toOpenAiContent(m.content),
    // 工具往返必需的三个 wire 字段。此前只发 role+content，于是 chat 路径下
    // 多轮工具结果会变成没有 `tool_call_id` 的 `role:"tool"` —— 上游直接 400。
    ...(m.name ? { name: m.name } : {}),
    ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    ...(m.reasoning_content ? { reasoning_content: m.reasoning_content } : {}),
    ...(m.tool_calls && m.tool_calls.length > 0
      ? {
          tool_calls: m.tool_calls.map((call) => ({
            ...(call.id ? { id: call.id } : {}),
            type: call.type ?? "function",
            function: { name: call.function.name, arguments: call.function.arguments },
          })),
        }
      : {}),
  }))
  const body: Record<string, unknown> = {
    messages: translated,
    stream: true,
    ...stripWireAgnosticOverrides(overrides),
  }
  // 类型层用 camelCase `toolChoice`，wire 契约是 `tool_choice`；此处做唯一映射，
  // 避免把 `toolChoice` 当未知字段交给上游（网关静默忽略 → 工具选择策略失效）。
  if (overrides?.toolChoice !== undefined) {
    body.tool_choice = overrides.toolChoice
  }
  return body
}

function toResponsesContent(content: string | ContentBlock[], assistant = false): unknown {
  // assistant 历史内容只接受 output_text（input_text 会被拒），其余角色用 input_text
  const textType = assistant ? "output_text" : "input_text"
  if (typeof content === "string") return content
  return content.map((block) => {
    if (block.type === "text") {
      return { type: textType, text: block.text }
    }
    return {
      type: "input_image",
      image_url: `data:${block.mediaType};base64,${block.dataBase64}`,
    }
  })
}

/**
 * chat 形状的 tool_choice 对象 → Responses 扁平形状。
 * chat:       `{ type:"function", function:{ name } }`
 * responses:  `{ type:"function", name }`
 * 字符串（auto / none / required）两边同形，原样透传。
 */
function toResponsesToolChoice(choice: unknown): unknown {
  if (!choice || typeof choice !== "object") return choice
  const nested = (choice as { function?: { name?: string } }).function
  if (nested && typeof nested.name === "string" && nested.name.length > 0) {
    return { type: "function", name: nested.name }
  }
  return choice
}

/**
 * agent 的 OpenAI function 定义 → Responses API 的扁平 function 工具形状。
 *
 * chat.completions: `{ type:"function", function:{ name, description, parameters } }`
 * responses:       `{ type:"function", name, description, parameters }`
 * 两者不可互换；直接透传 chat 形状会被 Responses 端点判为非法 schema。
 */
const responsesToolsCache = new WeakMap<
  readonly unknown[],
  CachedToolConversion<unknown>
>()

function toResponsesTools(tools: unknown[]): unknown[] {
  const built = getCachedConvertedTools(responsesToolsCache, tools, (items) =>
    items.map((tool) => {
      if (!tool || typeof tool !== "object") return tool
      const raw = tool as { type?: string; function?: { name?: string; description?: string; parameters?: unknown } }
      if (raw.type !== "function" || !raw.function) return tool
      const { name, description, parameters } = raw.function
      return {
        type: "function",
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        parameters: parameters ?? { type: "object", properties: {} },
      }
    }),
  )
  return built.slice()
}

/**
 * 历史消息 → Responses API `input` 条目。
 *
 * 工具调用的两段式往返必须用 Responses 专有条目表达，否则整轮请求 400：
 *   assistant + tool_calls → `{ type:"function_call", call_id, name, arguments }`
 *   role:"tool"          → `{ type:"function_call_output", call_id, output }`
 */
function toResponsesInput(messages: ChatMessage[]): unknown[] {
  const items: unknown[] = []
  // 只有真正发出过 function_call 的 call_id 才能接收 function_call_output，
  // 否则会留下孤儿 output（上游 400）。同理不允许用函数名冒充 call_id。
  const emittedCallIds = new Set<string>()
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) {
      const text = typeof message.content === "string"
        ? message.content
        : message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
      if (text.trim().length > 0) {
        items.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        })
      }
      for (const call of message.tool_calls) {
        if (!call.id) continue
        emittedCallIds.add(call.id)
        items.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        })
      }
      continue
    }
    if (message.role === "tool" || message.tool_call_id) {
      const callId = message.tool_call_id
      if (!callId || !emittedCallIds.has(callId)) continue
      const output = typeof message.content === "string"
        ? message.content
        : message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
      items.push({
        type: "function_call_output",
        call_id: callId,
        output,
      })
      continue
    }
    items.push({
      role: message.role,
      content: toResponsesContent(message.content, message.role === "assistant"),
    })
  }
  return items
}

export function buildResponsesBody(
  config: LlmConfig,
  messages: ChatMessage[],
  overrides?: RequestOverrides,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: config.model,
    input: toResponsesInput(messages),
    stream: true,
  }

  // OpenAI /v1/responses 不支持 stop 参数（透传会触发 HTTP 400 Unknown parameter: 'stop'）。
  if (overrides?.temperature !== undefined) body.temperature = overrides.temperature
  if (overrides?.top_p !== undefined) body.top_p = overrides.top_p
  if (overrides?.max_tokens !== undefined) body.max_output_tokens = overrides.max_tokens
  adaptOpenAiStrictCompletionBody({ ...config, apiMode: "responses" }, body)

  if (overrides?.tools && overrides.tools.length > 0) {
    body.tools = toResponsesTools(overrides.tools)
    if (overrides.toolChoice !== undefined) body.tool_choice = toResponsesToolChoice(overrides.toolChoice)
  }

  const reasoning = effectiveReasoning(config, overrides)
  const effort = reasoningEffort(reasoning)
  if (effort) {
    body.reasoning = { effort }
  }

  const promptCacheKey = normalizePromptCacheKey(overrides?.promptCacheKey)
  if (promptCacheKey && supportsOpenAiPromptCacheKey(config)) {
    body.prompt_cache_key = promptCacheKey
  }
  if (shouldSendOpenAiPromptCacheRetention(config, overrides)) {
    body.prompt_cache_retention = "24h"
  }
  applyJsonSchemaOverride("responses", body, overrides?.jsonSchema)

  return body
}

const OPENAI_CHAT_WIRE_OVERRIDE_KEYS = [
  "temperature",
  "top_p",
  "top_k",
  "max_tokens",
  "stop",
  "tools",
] as const

/**
 * 出站白名单清洗：只透传 OpenAI Chat Completions 契约允许的覆盖字段，
 * 防止 reasoning / jsonSchema / promptCacheKey / toolChoice 及任意内部元数据泄漏到 wire body。
 */
function stripWireAgnosticOverrides(overrides?: RequestOverrides): Record<string, unknown> {
  if (!overrides) return {}
  const out: Record<string, unknown> = {}
  for (const key of OPENAI_CHAT_WIRE_OVERRIDE_KEYS) {
    const value = overrides[key]
    if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

function normalizePromptCacheKey(value?: string): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function supportsOpenAiPromptCacheKey(config: LlmConfig): boolean {
  if (config.provider === "openai") return true
  if (config.provider !== "custom") return false
  if (config.apiMode === "anthropic_messages") return false
  if (isAzureOpenAiEndpoint(config.customEndpoint)) return false
  if (isDeepSeekEndpoint(config) || isKimiEndpoint(config) || isMuseSparkModel(config.model)) {
    return false
  }
  return true
}

/** 仅官方 OpenAI 通道且显式开启 1h 长缓存时启用 `prompt_cache_retention: "24h"`，默认 5m 零漂移。 */
function shouldSendOpenAiPromptCacheRetention(
  config: Pick<LlmConfig, "provider" | "promptCacheTtl">,
  overrides?: Pick<RequestOverrides, "promptCacheTtl">,
): boolean {
  if (config.provider !== "openai") return false
  return (overrides?.promptCacheTtl ?? config.promptCacheTtl) === "1h"
}

function isDeepSeekEndpoint(config: LlmConfig): boolean {
  return /deepseek/i.test(config.model) || /deepseek/i.test(config.customEndpoint)
}

function isQwenThinkingModel(model: string): boolean {
  return /qwen[-_]?3/i.test(model)
}

function isGlmThinkingModel(model: string): boolean {
  return /glm[-_.]?\d/i.test(model)
}

/**
 * muse-spark 系（经 cpa 桥接）：**请求里没有 thinking 字段就必然 502**。
 *
 * 实测 `https://cpa.nikoniko.tech/v1/chat/completions`，流式与非流式结论一致：
 *   - 无 `thinking` 字段 → HTTP 500 `upstream 502 upstream_service_error`
 *   - `thinking: { type: "disabled" }` → 200，无 reasoning 输出
 *   - `thinking: { type: "enabled" }` → 200
 *
 * 所以这里必须**总是**下发 thinking。`auto` 也归到 disabled：一是
 * 「不发字段」这个字面语义在本模型上等价于「请求必失败」，二是历史 L9
 * 六维基线的口径就是 reasoning off（见 l9-distribution-musespark.md），
 * 归到 disabled 才能让新旧数据可比。
 */
function isMuseSparkModel(model: string): boolean {
  return /muse[-_.]?spark/i.test(model)
}

// GLM 系思考 tokens 不随流式 content 下发，小上限会被思考吃光：正文与结构化 JSON 一并被截断。
// 实测（全文窗 prompt）：max_tokens=2000 → finish_reason=length 且流式 content 0 字节；
// max_tokens=6000 → finish_reason=stop 且 score 可解析。
const GLM_MIN_MAX_TOKENS = 6000

function isKimiEndpoint(config: LlmConfig): boolean {
  return /(^|[/:.-])kimi([/:.-]|$)/i.test(config.model)
    || /moonshot/i.test(config.model)
    || /api\.moonshot\.(ai|cn)/i.test(config.customEndpoint)
}

function isOpenAiStrictCompletionModel(config: LlmConfig): boolean {
  if ((config.provider === "azure" || (config.provider === "custom" && isAzureOpenAiEndpoint(config.customEndpoint)))
    && config.azureModelFamily === "gpt5") {
    return true
  }

  const model = config.model.trim().toLowerCase()
  const strictModel = /^gpt-5(?:[.\-_]|$)/.test(model) || /^o\d+(?:[.\-_]|$)/.test(model)
  if (!strictModel) return false
  if (config.provider === "openai" || config.provider === "azure") return true
  return config.provider === "custom" && (config.apiMode === "responses" || isAzureOpenAiEndpoint(config.customEndpoint))
}

function adaptOpenAiStrictCompletionBody(config: LlmConfig, body: Record<string, unknown>): void {
  if (!isOpenAiStrictCompletionModel(config)) return

  if (typeof body.max_tokens === "number") {
    body.max_completion_tokens = body.max_tokens
    delete body.max_tokens
  }

  delete body.temperature
  delete body.top_p
  delete body.top_k
}

function adaptKimiBody(config: LlmConfig, body: Record<string, unknown>): void {
  if (!isKimiEndpoint(config)) return
  delete body.temperature
}

export function buildOpenAiCompatibleBody(
  config: LlmConfig,
  messages: ChatMessage[],
  overrides?: RequestOverrides,
): Record<string, unknown> {
  const reasoning = effectiveReasoning(config, overrides)
  const body: Record<string, unknown> = buildOpenAiBody(messages, overrides)
  const promptCacheKey = normalizePromptCacheKey(overrides?.promptCacheKey)
  if (promptCacheKey && supportsOpenAiPromptCacheKey(config)) {
    body.prompt_cache_key = promptCacheKey
  }
  if (shouldSendOpenAiPromptCacheRetention(config, overrides)) {
    body.prompt_cache_retention = "24h"
  }
  adaptOpenAiStrictCompletionBody(config, body)
  adaptKimiBody(config, body)
  applyJsonSchemaOverride(config.provider === "ollama" ? "ollama" : "openai", body, overrides?.jsonSchema)
  if (config.provider === "ollama" && defaultModelHealthRegistry.shouldThrottleKeepalive(config.provider, config.model)) {
    body.keep_alive = 0
  }

  if (isDeepSeekEndpoint(config)) {
    if (reasoning.mode === "off") {
      body.thinking = { type: "disabled" }
    } else if (reasoning.mode !== "auto") {
      body.thinking = { type: "enabled" }
      const effort = reasoningEffort(reasoning)
      if (effort) {
        body.reasoning_effort = effort
      }
    }
    return body
  }

  if (isMuseSparkModel(config.model)) {
    // 见 isMuseSparkModel：不发 thinking 必 502，所以 auto/off 都要显式 disabled。
    if (reasoning.mode === "auto" || reasoning.mode === "off") {
      body.thinking = { type: "disabled" }
    } else {
      body.thinking = { type: "enabled" }
      const effort = reasoningEffort(reasoning)
      if (effort) body.reasoning_effort = effort
    }
    return body
  }

  if (isQwenThinkingModel(config.model)) {
    if (reasoning.mode === "off") {
      body.chat_template_kwargs = { enable_thinking: false }
    } else if (reasoning.mode !== "auto") {
      body.chat_template_kwargs = { enable_thinking: true }
    }
  }

  // GLM 系走顶层 enable_thinking（relay 实测：chat_template_kwargs 与 thinking 均无法关闭其思考）
  if (isGlmThinkingModel(config.model)) {
    if (reasoning.mode === "off") {
      body.enable_thinking = false
    } else if (reasoning.mode !== "auto") {
      body.enable_thinking = true
    }
    if (typeof body.max_tokens === "number" && body.max_tokens < GLM_MIN_MAX_TOKENS) {
      body.max_tokens = GLM_MIN_MAX_TOKENS
    }
  }

  const effort = reasoningEffort(reasoning)
  if ((config.provider === "openai" || config.provider === "azure" || config.provider === "custom") && effort) {
    body.reasoning_effort = effort
  }

  return body
}
