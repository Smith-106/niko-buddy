// SPDX-License-Identifier: GPL-3.0-only

import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage } from "./llm-providers"
import type { SafeHttpRequestInit, SafeHttpVaultAuth } from "./tauri-fetch"
import { trimChatMessagesToTokenBudget, estimateChatMessagesTokens } from "./chat-request-budget"
import {
  defaultModelHealthRegistry,
  resolveEffectivePromptLimit,
  type ModelHealthRegistry,
} from "./llm-resilience"

const VAULT_TOKEN_PREFIX = "vault::"
const VAULT_LLM_KEY_PREFIX = "llm-key:"
const VAULT_AUTH_ALLOWED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "x-auth-token",
])

/**
 * 解析参与 ModelHealthRegistry 复合键的可选端点：
 * - `custom` / `azure` 纳入 `customEndpoint`，防止跨代理/网关同名模型互相误伤；
 * - `ollama` 纳入 `ollamaUrl`；
 * - 官方固定域名提供商返回 `undefined`，沿用 `${provider}::${model}` 键形。
 */
function resolveHealthEndpointKey(
  config: Pick<LlmConfig, "provider"> & Partial<Pick<LlmConfig, "customEndpoint" | "ollamaUrl">>,
): string | undefined {
  if (config.provider === "custom" || config.provider === "azure") {
    const ep = config.customEndpoint?.trim()
    return ep || undefined
  }
  if (config.provider === "ollama") {
    const url = config.ollamaUrl?.trim()
    return url || undefined
  }
  return undefined
}

/**
 * 基于端点级 ModelHealthRegistry 三态（healthy > degraded > unhealthy）选出最优候选模型；
 * 探测超时导致的 degraded 永不剔除，且末候选永不跳过。
 */
export function selectHealthyModelForConfig(
  config: LlmConfig,
  fallbackModels?: readonly string[],
  registry: ModelHealthRegistry = defaultModelHealthRegistry,
): LlmConfig {
  if (!fallbackModels || fallbackModels.length === 0) return config
  const endpoint = resolveHealthEndpointKey(config)
  const ordered = registry.selectCandidateModels(
    config.provider,
    [config.model, ...fallbackModels],
    Date.now(),
    endpoint,
  )
  const chosen = ordered[0]
  if (!chosen || chosen === config.model) return config
  return { ...config, model: chosen }
}

/** 记录跨请求 OOM 学习上限（带端点级隔离）。 */
export function recordHealthOomLimit(
  config: Pick<LlmConfig, "provider" | "model"> & Partial<Pick<LlmConfig, "customEndpoint" | "ollamaUrl">>,
  promptLimitTokens: number,
  registry: ModelHealthRegistry = defaultModelHealthRegistry,
): void {
  if (!config.model) return
  registry.recordOomPromptLimit(
    config.provider,
    config.model,
    promptLimitTokens,
    { customEndpoint: resolveHealthEndpointKey(config) },
  )
}

/** 解析当前配置的有效输入上限（合并跨请求 OOM 学习值与显式覆盖，带端点级隔离）。 */
export function resolveConfigEffectivePromptLimit(
  config: Pick<LlmConfig, "provider" | "model"> & Partial<Pick<LlmConfig, "customEndpoint" | "ollamaUrl">>,
  explicitPromptLimitTokens?: number,
  registry: ModelHealthRegistry = defaultModelHealthRegistry,
): number | undefined {
  return resolveEffectivePromptLimit(
    config.provider,
    config.model,
    explicitPromptLimitTokens,
    registry,
    resolveHealthEndpointKey(config),
  )
}

/**
 * 依据本次请求结果更新 ModelHealthRegistry 运行期三态：
 * - 成功 → `healthy`；
 * - 超时类（`header_timeout` / `stream_idle` / `timeout`）→ `degraded`（不误杀慢首字模型）；
 * - 鉴权/不可达/HTTP 硬失败 → `unhealthy`；
 * - 用户取消 / 离线 / 同意拒绝 / 上下文超窗（已有独立 OOM 退避）→ 不污染健康态。
 */
export function recordLlmOutcomeHealth(
  config: Pick<LlmConfig, "provider" | "model"> & Partial<Pick<LlmConfig, "customEndpoint" | "ollamaUrl">>,
  outcome: { ok: true } | { ok: false; errorKind: string; errorMessage?: string },
  registry: ModelHealthRegistry = defaultModelHealthRegistry,
): void {
  if (!config.model?.trim()) return
  const endpoint = resolveHealthEndpointKey(config)
  const now = Date.now()
  if (outcome.ok) {
    registry.recordHealthy(config.provider, config.model, now, endpoint)
    return
  }
  const kind = outcome.errorKind
  if (kind === "abort" || kind === "consent_declined" || kind === "offline" || kind === "context_overflow") {
    return
  }
  if (kind === "header_timeout" || kind === "stream_idle" || kind === "timeout") {
    registry.recordProbeTimeout(config.provider, config.model, now, endpoint)
    return
  }
  if (kind === "auth" || kind === "endpoint_unreachable") {
    registry.recordHardFailure(config.provider, config.model, now, endpoint)
    return
  }
  if (kind === "http" && /\bHTTP (?:401|403|404|5\d\d)\b/i.test(outcome.errorMessage ?? "")) {
    registry.recordHardFailure(config.provider, config.model, now, endpoint)
  }
}

function parseVaultHeaderValue(rawVal: string): { vaultKey: string; valuePrefix?: string } | null {
  const tokenIdx = rawVal.indexOf(VAULT_TOKEN_PREFIX)
  if (tokenIdx < 0) return null
  const prefix = rawVal.slice(0, tokenIdx)
  const key = rawVal.slice(tokenIdx + VAULT_TOKEN_PREFIX.length).trim()
  if (!key.startsWith(VAULT_LLM_KEY_PREFIX) || key.length <= VAULT_LLM_KEY_PREFIX.length) return null
  if (/\s/.test(key) || key.includes(VAULT_TOKEN_PREFIX)) return null
  return {
    vaultKey: key,
    ...(prefix.length > 0 ? { valuePrefix: prefix } : {}),
  }
}

/**
 * 为桌面端 `safe_http_fetch` 组装结构化 `SafeHttpVaultAuth` 句柄并从明文请求头移除 `vault::` 占位值；
 * 对本地 Ollama 或未配置 `vaultKey` 的 custom/明文端点保持零阻断原样透传。
 */
export function attachSafeHttpVaultAuth(
  init: RequestInit,
  config: Pick<LlmConfig, "provider" | "apiKey">,
): SafeHttpRequestInit {
  if (config.provider === "ollama") return init
  const rawHeaders = init.headers
  if (!rawHeaders) return init

  const entries: Array<[string, string]> =
    rawHeaders instanceof Headers
      ? Array.from(rawHeaders.entries())
      : Array.isArray(rawHeaders)
        ? rawHeaders.map(([k, v]) => [k, v])
        : Object.entries(rawHeaders)

  let matchedAuth: SafeHttpVaultAuth | undefined
  let matchedLowerName: string | undefined
  for (const [name, value] of entries) {
    const lower = name.trim().toLowerCase()
    if (!VAULT_AUTH_ALLOWED_HEADERS.has(lower)) continue
    const parsed = parseVaultHeaderValue(String(value))
    if (!parsed) continue
    matchedAuth = {
      vaultKey: parsed.vaultKey,
      headerName: name.trim(),
      ...(parsed.valuePrefix ? { valuePrefix: parsed.valuePrefix } : {}),
    }
    matchedLowerName = lower
    break
  }

  if (!matchedAuth || !matchedLowerName) return init
  const sanitizedHeaders: Record<string, string> = {}
  for (const [name, value] of entries) {
    if (name.trim().toLowerCase() === matchedLowerName) continue
    sanitizedHeaders[name] = value
  }
  return {
    ...init,
    headers: sanitizedHeaders,
    vaultAuth: matchedAuth,
  }
}

/**
 * 请求发送前的输入预算裁剪：
 * - 若存在显式/学习到的硬上限 `promptLimitTokens` 且超出，按硬上限精确收敛；
 * - 否则在配置了 `maxContextSize` 时走 82%→55% 迟滞压缩，未超 82% 原样返回以保护前缀缓存。
 */
export function prepareInitialMessagesForBudget(
  messages: ChatMessage[],
  promptLimitTokens: number | undefined,
  maxContextSize: number,
): ChatMessage[] {
  const rawEst = estimateChatMessagesTokens(messages)
  if (promptLimitTokens && promptLimitTokens > 0) {
    return rawEst > promptLimitTokens
      ? trimChatMessagesToTokenBudget(messages, promptLimitTokens)
      : messages
  }
  if (Number.isFinite(maxContextSize) && maxContextSize > 0) {
    return trimChatMessagesToTokenBudget(messages, maxContextSize, { hysteresis: true })
  }
  return messages
}
