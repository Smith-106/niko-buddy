/**
 * 轻量 embedding 客户端：复用 `src/lib/embedding.ts` 的 `fetchEmbedding` 真实向量计算，
 * 供 story-simulation 节点目标达成相似度判定等轻量调用方使用。
 *
 * 配置解析优先级：
 *   1. 调用方显式传入的可用 `EmbeddingConfig`（`endpoint` + `model` 非空且未显式禁用）；
 *   2. 运行时已注册 `wikiStore` 中启用的全局 `embeddingConfig`；
 *   3. 从传入 `LlmConfig` 派生的兼容 embedding 端点（OpenAI / Google / Ollama / 显式 embedding custom 端点）。
 *
 * 若均无可用配置、处于离线模式或底层向量端点失败，抛出 `EmbeddingUnavailableError`，
 * 由调用方（如 `simulation-engine.ts::isNodeGoalReachedWithEmbedding`）优雅降级为启发式判定。
 */

import { fetchEmbedding, getLastEmbeddingError } from "@/lib/embedding"
import { getOptionalWikiState } from "@/lib/novel/host-port"
import type { EmbeddingConfig, LlmConfig } from "@/types/app-config"

export class EmbeddingUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EmbeddingUnavailableError"
  }
}

export interface EmbedCallOptions {
  signal?: AbortSignal
  offlineMode?: boolean
  timeoutMs?: number
}

export type EmbeddingClientConfig = EmbeddingConfig | LlmConfig | null | undefined

const CUSTOM_EMBEDDING_MODEL_RE = /embed|bge|m3e|gte|nomic|e5|jina/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isEmbeddingConfigShape(value: unknown): value is EmbeddingConfig {
  return isRecord(value) && typeof value.endpoint === "string"
}

function isUsableEmbeddingConfig(cfg: EmbeddingConfig | null | undefined): cfg is EmbeddingConfig {
  if (!cfg) return false
  if (cfg.enabled === false) return false
  return cfg.endpoint.trim().length > 0 && cfg.model.trim().length > 0
}

function deriveEmbeddingConfigFromLlm(cfg: LlmConfig): EmbeddingConfig | null {
  const provider = cfg.provider
  const apiKey = typeof cfg.apiKey === "string" ? cfg.apiKey.trim() : ""
  const model = typeof cfg.model === "string" ? cfg.model.trim() : ""

  if (provider === "openai") {
    if (!apiKey) return null
    return {
      enabled: true,
      endpoint: "https://api.openai.com/v1/embeddings",
      apiKey,
      model: /embed/i.test(model) ? model : "text-embedding-3-small",
    }
  }

  if (provider === "google") {
    if (!apiKey) return null
    return {
      enabled: true,
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      apiKey,
      model: /embed/i.test(model) ? model : "text-embedding-004",
    }
  }

  if (provider === "ollama") {
    const base = typeof cfg.ollamaUrl === "string" ? cfg.ollamaUrl.trim().replace(/\/+$/, "") : ""
    if (!base || !model) return null
    return {
      enabled: true,
      endpoint: `${base}/v1/embeddings`,
      apiKey,
      model,
    }
  }

  if (provider === "custom") {
    const base = typeof cfg.customEndpoint === "string" ? cfg.customEndpoint.trim().replace(/\/+$/, "") : ""
    if (!base || !model) return null
    if (!/\/embeddings$/i.test(base) && !CUSTOM_EMBEDDING_MODEL_RE.test(model)) {
      return null
    }
    return {
      enabled: true,
      endpoint: base,
      apiKey,
      model,
    }
  }

  return null
}

function resolveEmbeddingConfig(config?: EmbeddingClientConfig): EmbeddingConfig | null {
  if (isEmbeddingConfigShape(config)) {
    return isUsableEmbeddingConfig(config)
      ? {
          ...config,
          enabled: true,
          endpoint: config.endpoint.trim(),
          apiKey: typeof config.apiKey === "string" ? config.apiKey.trim() : "",
          model: config.model.trim(),
        }
      : null
  }

  const storeEmbeddingConfig = getOptionalWikiState()?.embeddingConfig
  if (isUsableEmbeddingConfig(storeEmbeddingConfig)) {
    return {
      ...storeEmbeddingConfig,
      enabled: true,
      endpoint: storeEmbeddingConfig.endpoint.trim(),
      apiKey: typeof storeEmbeddingConfig.apiKey === "string" ? storeEmbeddingConfig.apiKey.trim() : "",
      model: storeEmbeddingConfig.model.trim(),
    }
  }

  if (isRecord(config) && typeof config.provider === "string") {
    return deriveEmbeddingConfigFromLlm(config as unknown as LlmConfig)
  }

  return null
}

export async function embed(
  text: string,
  llmConfig?: EmbeddingClientConfig,
  options?: EmbedCallOptions,
): Promise<number[]> {
  if (options?.signal?.aborted) {
    throw new EmbeddingUnavailableError("embedding 请求已取消")
  }
  const trimmed = text.trim()
  if (!trimmed) {
    throw new EmbeddingUnavailableError("embedding 输入文本为空，降级为启发式判定")
  }

  const isOffline = options?.offlineMode ?? getOptionalWikiState()?.offlineMode ?? false
  if (isOffline) {
    throw new EmbeddingUnavailableError("当前处于离线模式，embedding 通道不可用，降级为启发式判定")
  }

  const resolvedConfig = resolveEmbeddingConfig(llmConfig)
  if (!resolvedConfig) {
    throw new EmbeddingUnavailableError("未配置可用的 embedding 模型或端点，降级为启发式判定")
  }

  let capturedError: string | null = null
  const vector = await fetchEmbedding(
    trimmed,
    resolvedConfig,
    2,
    (message) => {
      capturedError = message
    },
    {
      offlineMode: options?.offlineMode,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    },
  )

  if (!vector || vector.length === 0) {
    const detail = capturedError ?? getLastEmbeddingError()
    throw new EmbeddingUnavailableError(
      detail
        ? `embedding 模型不可用（${detail}），降级为启发式判定`
        : "embedding 模型不可用，降级为启发式判定",
    )
  }

  return vector
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const dot = a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0)
  const normA = Math.sqrt(a.reduce((sum, v) => sum + v * v, 0))
  const normB = Math.sqrt(b.reduce((sum, v) => sum + v * v, 0))
  if (normA === 0 || normB === 0) return 0
  return dot / (normA * normB)
}
