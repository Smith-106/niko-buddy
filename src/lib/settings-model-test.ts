// SPDX-License-Identifier: GPL-3.0-only
/**
 * Settings model connectivity tests — LLM, embedding, and rerank
 * model endpoints are exercised with minimal requests to verify
 * that the configured credentials and endpoints are functional.
 */
import { fetchEmbedding, getLastEmbeddingError } from "@/lib/embedding"
import { streamChat } from "@/lib/llm-client"
import { isRerankCapableEndpoint, requestDirectRerank } from "@/lib/rerank-api"
// ISS-20260708-001（依赖倒置）：本模块只依赖模型列表端口抽象；
// 具体实现经 LlmModelListPort 注入，缺省动态 import（非静态依赖）。
import type { LlmModelListPort } from "@/lib/settings-ports"
import { loadDefaultLlmModelListPort } from "@/lib/settings-ports"
import type { EmbeddingConfig, LlmConfig, RerankConfig } from "@/stores/wiki-store"

const TIMEOUT = 30_000

export interface LlmModelTestResult {
  model: string
  content: string
}

export interface EmbeddingModelTestResult {
  model: string
  dimensions: number
}

export interface RerankModelTestResult {
  model: string
  content: string
  usedMainLlm: boolean
}

function requireModel(model: string, msg: string): string {
  const trimmed = model.trim()
  if (!trimmed) throw new Error(msg)
  return trimmed
}

/** Normalise common provider error messages into user-friendly Chinese. */
export function normalizeModelTestError(error: Error): Error {
  const msg = error.message

  // J05-05：凭据/认证失败优先于其他分类——401/403/invalid key 必须给明确原因
  if (/HTTP (401|403)\b|unauthorized|invalid api.?key|invalid_api_key|incorrect api.?key|forbidden|认证失败|凭据|密钥错误|invalid token/i.test(msg)) {
    return new Error("凭据无效或已过期（HTTP 401/403）。请检查 API Key 是否正确、是否已过期或被禁用，重新配置后重试。")
  }
  if (/insufficient account balance|quota|余额|额度不足/i.test(msg)) {
    return new Error("当前中转站账户余额不足，或该模型没有可用额度，请先充值或切换可用模型。")
  }
  if (/client not allowed/i.test(msg)) {
    return new Error("当前中转站限制了客户端来源，拒绝了桌面端、浏览器或常见 SDK 请求。请联系中转站放开通用 OpenAI 兼容 API，或切换可直连的中转站。")
  }

  const unsupported = extractUnsupportedModel(msg)
  if (unsupported || (/HTTP 404/i.test(msg) && /模型|model/i.test(msg))) {
    return new Error(`当前接口不支持所选模型${unsupported ? ` ${unsupported}` : ""}。请从模型下拉框选择已拉取到的模型，或向中转站确认正确模型 ID。`)
  }

  return error
}

function extractUnsupportedModel(msg: string): string | null {
  const patterns = [
    /不支持所选模型\s*["""]?([^""\s，,]+)/i,
    /unsupported(?: selected)? model\s*["']?([^"'\s,}]+)/i,
    /model\s+["']?([^"'\s,}]+)["']?\s+(?:is\s+)?(?:not found|not supported)/i,
  ]
  for (const re of patterns) {
    const m = msg.match(re)?.[1]?.trim()
    if (m) return m
  }
  return null
}

async function resolveChatConfig(config: LlmConfig, modelListPort?: LlmModelListPort): Promise<{ config: LlmConfig; model: string }> {
  const explicit = config.model.trim()
  if (explicit) return { config, model: explicit }

  if (config.provider === "claude-code" || config.provider === "codex-cli") {
    const port = modelListPort ?? await loadDefaultLlmModelListPort()
    const result = await port.fetchLlmModelList(config)
    const model = requireModel(result.models[0] ?? "", "请先在本地 CLI 中设置默认模型，或在软件里手动填写模型后再测试。")
    return { config: { ...config, model }, model }
  }

  return { config, model: requireModel(explicit, "请先填写模型名称后再测试。") }
}

async function runChatTest(config: LlmConfig, prompt: string): Promise<LlmModelTestResult> {
  const resolved = await resolveChatConfig(config)
  let content = ""
  let streamError: Error | null = null

  // stream-chat-allow-raw: 设置页模型连通性探测，禁止 failover 掩盖目标模型故障
  await streamChat(
    { ...resolved.config, reasoning: { mode: "off" } },
    [{ role: "user", content: prompt }],
    {
      onToken: (t) => { content += t },
      onDone: () => undefined,
      onError: (e) => { streamError = e },
    },
    AbortSignal.timeout(TIMEOUT),
    { temperature: 0, max_tokens: 160, reasoning: { mode: "off" } },
  )

  if (streamError) throw normalizeModelTestError(streamError)
  const trimmed = content.trim()
  if (!trimmed) throw new Error("模型已连接，但没有返回可用内容。")
  return { model: resolved.model, content: trimmed }
}

function extractJson(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]
  const candidate = fenced?.match(/\{[\s\S]*\}/)?.[0] ?? raw.match(/\{[\s\S]*\}/)?.[0]
  if (!candidate) throw new Error("模型返回了内容，但不是可用的 JSON 结果。")
  return candidate
}

function resolveRerankConfig(llmConfig: LlmConfig, rerankConfig: RerankConfig): { config: LlmConfig; model: string; usedMainLlm: boolean } {
  if (rerankConfig.useMainLlm) {
    const model = requireModel(llmConfig.model, "请先配置主模型后再测试重排模型。")
    return { config: { ...llmConfig, reasoning: { mode: "off" } }, model, usedMainLlm: true }
  }
  const model = requireModel(rerankConfig.model, "请先填写重排模型名称后再测试。")
  if (/embedding/i.test(model)) throw new Error("当前填写的更像是嵌入模型。重排模型需要可生成 JSON 的聊天模型，不能使用嵌入模型。")
  return {
    config: {
      provider: rerankConfig.provider, apiKey: rerankConfig.apiKey, model,
      ollamaUrl: rerankConfig.ollamaUrl, customEndpoint: rerankConfig.customEndpoint,
      apiMode: rerankConfig.provider === "custom" ? rerankConfig.apiMode : undefined,
      maxContextSize: Math.min(llmConfig.maxContextSize ?? 65_536, 65_536),
      reasoning: { mode: "off" },
    },
    model, usedMainLlm: false,
  }
}

// ── Public API ─────────────────────────────────────────────────────

/** Test LLM connectivity with a minimal chat request. */
export async function testSettingsLlmModel(config: LlmConfig): Promise<LlmModelTestResult> {
  return runChatTest(config, '你正在执行模型连通性测试。请只回答"模型测试成功"。')
}

/** Test embedding model connectivity. */
export async function testSettingsEmbeddingModel(config: EmbeddingConfig): Promise<EmbeddingModelTestResult> {
  const model = requireModel(config.model, "请先填写嵌入模型名称后再测试。")
  if (!config.endpoint.trim()) throw new Error("请先填写嵌入接口地址后再测试。")

  const vector = await fetchEmbedding("这是一段用于测试嵌入模型可用性的短文本。", config, 1)
  if (!vector || vector.length === 0) {
    const detail = getLastEmbeddingError()?.trim()
    throw new Error(
      detail
        ? `嵌入模型没有返回有效向量：${detail}`
        : "嵌入模型没有返回有效向量，请检查接口、密钥和模型名称。",
    )
  }
  return { model, dimensions: vector.length }
}

/** Test rerank model connectivity (direct API or via main LLM). */
export async function testSettingsRerankModel(
  llmConfig: LlmConfig,
  rerankConfig: RerankConfig,
): Promise<RerankModelTestResult> {
  const { config, model, usedMainLlm } = resolveRerankConfig(llmConfig, rerankConfig)

  if (!usedMainLlm && isRerankCapableEndpoint(config)) {
    let results
    try {
      results = await requestDirectRerank(
        config,
        "主角寻找关键线索",
        [
          "主角在旧仓库翻到了旧地图，并确认线索来源。",
          "配角讨论午饭吃什么，与寻找线索无关。",
        ],
        AbortSignal.timeout(TIMEOUT),
      )
    } catch (err) {
      throw normalizeModelTestError(err instanceof Error ? err : new Error(String(err)))
    }
    if (!Array.isArray(results) || results.length === 0 || results[0]?.index === undefined) {
      throw new Error("重排模型已返回内容，但结果格式不正确。")
    }
    return { model, content: JSON.stringify(results), usedMainLlm }
  }

  const result = await runChatTest(
    config,
    [
      "你正在执行重排模型测试。",
      "请根据查询将候选结果按相关性排序，只返回 JSON。",
      '返回格式必须是：{"order":[{"id":"a","score":1},{"id":"b","score":0.5}]}',
      "查询：主角寻找关键线索",
      "候选：",
      JSON.stringify([
        { id: "a", title: "主角在旧仓库找到线索", snippet: "主角在旧仓库翻到了旧地图，并确认线索来源。" },
        { id: "b", title: "配角午饭安排", snippet: "配角讨论午饭吃什么，与查找线索无关。" },
      ], null, 2),
    ].join("\n"),
  )

  const json = extractJson(result.content)
  // 贪心提取的 JSON 跨可能畸形（LLM 输出不可控）：裸 SyntaxError 会把英文解析错误泄漏进测试失败消息（spec coding-conventions-055）。
  let parsed: { order?: Array<{ id?: string }> }
  try {
    parsed = JSON.parse(json) as { order?: Array<{ id?: string }> }
  } catch {
    throw new Error("模型返回了内容，但不是可用的 JSON 结果。")
  }
  if (!Array.isArray(parsed.order) || parsed.order.length === 0 || !parsed.order[0]?.id) {
    throw new Error("重排模型返回了内容，但结果格式不正确。")
  }
  return { model, content: result.content, usedMainLlm }
}
