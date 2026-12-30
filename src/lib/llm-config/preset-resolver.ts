// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import type { LlmConfig, PromptCacheTtl, ProviderOverride } from "@/stores/wiki-store"
import { isNonEmptyString } from "@/lib/string-guards"
import { AZURE_OPENAI_API_VERSION } from "@/lib/azure-openai"
import { DEFAULT_OLLAMA_URL } from "@/lib/novel-config-defaults"
import type { LlmPreset } from "./llm-presets"

/**
 * HTTP 三档超时的合法区间 (毫秒)。UI 输入与 resolveConfig / streamChat 共用
 * 同一套边界, 避免三处各自写死导致漂移。
 */
const HTTP_TIMEOUT_LIMITS = {
  httpConnectTimeoutMs: { min: 5_000, max: 300_000 },
  httpHeaderTimeoutMs: { min: 5_000, max: 300_000 },
  httpStreamIdleMs: { min: 30_000, max: 600_000 },
} as const

/**
 * 钳制用户传入的超时值到合法区间。非数字 / 非正数 → undefined
 * (调用方回退到各档硬编码默认, 零行为变更)。
 */
export function clampHttpTimeoutMs(
  value: unknown,
  field: keyof typeof HTTP_TIMEOUT_LIMITS,
): number | undefined {
  const { min, max } = HTTP_TIMEOUT_LIMITS[field]
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.max(min, Math.min(max, Math.floor(value)))
    : undefined
}

function resolvePromptCacheTtlPatch(
  preset: LlmPreset,
  ov: ProviderOverride,
  fallback: LlmConfig,
): { promptCacheTtl?: PromptCacheTtl } {
  const apiMode = ov.apiMode ?? preset.apiMode ?? "chat_completions"
  const supportsTtl =
    preset.provider === "anthropic" ||
    preset.provider === "openai" ||
    (preset.provider === "custom" &&
      (apiMode === "anthropic_messages" || apiMode === "chat_completions" || apiMode === "responses"))
  if (!supportsTtl) return {}
  const candidate =
    ov.promptCacheTtl ??
    (fallback.provider === preset.provider ? fallback.promptCacheTtl : undefined)
  return candidate === "1h" || candidate === "5m" ? { promptCacheTtl: candidate } : {}
}

/**
 * Resolve a full LlmConfig by merging a preset template with the user's
 * saved override fields. Missing overrides fall back to preset defaults
 * or the existing config.
 */
export function resolveConfig(
  preset: LlmPreset,
  override: ProviderOverride | undefined,
  fallback: LlmConfig,
): LlmConfig {
  const ov = override ?? {}
  const apiKey = ov.apiKey ?? ""
  const model = ov.model?.trim() || preset.defaultModel || ""
  const maxContextSize =
    ov.maxContextSize ?? preset.suggestedContextSize ?? fallback.maxContextSize
  const reasoning = ov.reasoning ?? { mode: "auto" as const }
  const localCliIsolation = ov.localCliIsolation === true
  const codexCliTimeoutMinutes =
    typeof ov.codexCliTimeoutMinutes === "number" && Number.isFinite(ov.codexCliTimeoutMinutes)
      ? Math.max(1, Math.min(240, Math.floor(ov.codexCliTimeoutMinutes)))
      : undefined
  // 54 W3: maxOutputTokens (UI 可调生成上限) 透传——仅合法正数生效, 其余 undefined (零行为变更)
  const maxOutputTokens =
    typeof ov.maxOutputTokens === "number" && Number.isFinite(ov.maxOutputTokens) && ov.maxOutputTokens > 0
      ? Math.floor(ov.maxOutputTokens)
      : typeof preset.suggestedMaxOutputTokens === "number" && preset.suggestedMaxOutputTokens > 0
        ? Math.floor(preset.suggestedMaxOutputTokens)
        : undefined
  // HTTP 三档超时 (UI 可调毫秒数) 透传——非法值 → undefined (沿用各档硬编码默认, 零行为变更)
  // 回退优先级：provider 覆盖 > 全局 LlmConfig（fallback）。模型路由（resolveModelConfig）
  // 会为每个任务模型重建配置，若只读覆盖值，用户在全局设的超时就会在审查/摘要等
  // 任务模型上静默失效，又退回 20s 默认。
  const httpConnectTimeoutMs = clampHttpTimeoutMs(ov.httpConnectTimeoutMs ?? fallback.httpConnectTimeoutMs, "httpConnectTimeoutMs")
  const httpHeaderTimeoutMs = clampHttpTimeoutMs(ov.httpHeaderTimeoutMs ?? fallback.httpHeaderTimeoutMs, "httpHeaderTimeoutMs")
  const httpStreamIdleMs = clampHttpTimeoutMs(ov.httpStreamIdleMs ?? fallback.httpStreamIdleMs, "httpStreamIdleMs")
  const failoverPatch = fallback.claudeCliFailoverEnabled !== undefined
    ? { claudeCliFailoverEnabled: fallback.claudeCliFailoverEnabled }
    : {}
  const promptCacheTtlPatch = resolvePromptCacheTtlPatch(preset, ov, fallback)

  if (preset.provider === "custom") {
    return {
      provider: "custom",
      apiKey,
      model,
      ollamaUrl: fallback.ollamaUrl,
      customEndpoint: ov.baseUrl ?? preset.baseUrl ?? "",
      maxContextSize,
      apiMode: ov.apiMode ?? preset.apiMode ?? "chat_completions",
      reasoning,
      localCliIsolation: false,
      maxOutputTokens,
      httpConnectTimeoutMs,
      httpHeaderTimeoutMs,
      httpStreamIdleMs,
      ...promptCacheTtlPatch,
      ...failoverPatch,
    }
  }

  if (preset.provider === "ollama") {
    return {
      provider: "ollama",
      apiKey: "",
      model,
      ollamaUrl: ov.baseUrl ?? preset.baseUrl ?? DEFAULT_OLLAMA_URL,
      customEndpoint: fallback.customEndpoint,
      maxContextSize,
      reasoning,
      localCliIsolation: false,
      maxOutputTokens,
      httpConnectTimeoutMs,
      httpHeaderTimeoutMs,
      httpStreamIdleMs,
      ...failoverPatch,
    }
  }

  if (preset.provider === "azure") {
    return {
      provider: "azure",
      apiKey,
      model,
      ollamaUrl: fallback.ollamaUrl,
      customEndpoint: ov.baseUrl ?? preset.baseUrl ?? "",
      azureApiVersion: ov.azureApiVersion ?? preset.azureApiVersion ?? AZURE_OPENAI_API_VERSION,
      azureModelFamily: ov.azureModelFamily ?? preset.azureModelFamily ?? "auto",
      maxContextSize,
      reasoning,
      localCliIsolation: false,
      maxOutputTokens,
      httpConnectTimeoutMs,
      httpHeaderTimeoutMs,
      httpStreamIdleMs,
      ...failoverPatch,
    }
  }

  if (preset.provider === "claude-code" || preset.provider === "codex-cli" || preset.provider === "cursor-cli") {
    // Subprocess / local-proxy transport — no API key or endpoint URL needed.
    // Model id is forwarded to the local CLI's model flag; leaving it
    // empty lets the CLI use its own default model.
    //
    // Mark as explicit user selection so provider routing does NOT
    // reroute a user who deliberately picked the CLI subprocess path
    // over to the anthropic HTTP case.
    return {
      provider: preset.provider,
      apiKey: "",
      model: ov.model?.trim() || "",
      ollamaUrl: fallback.ollamaUrl,
      customEndpoint: fallback.customEndpoint,
      maxContextSize,
      reasoning,
      localCliIsolation: preset.provider === "cursor-cli" ? false : localCliIsolation,
      codexCliTimeoutMinutes: preset.provider === "codex-cli" ? codexCliTimeoutMinutes : undefined,
      explicitProviderSelection: true,
      maxOutputTokens,
      httpConnectTimeoutMs,
      httpHeaderTimeoutMs,
      httpStreamIdleMs,
      ...failoverPatch,
    }
  }

  // openai / anthropic / google / minimax — fixed endpoint baked into
  // the provider dispatch layer.
  return {
    provider: preset.provider,
    apiKey,
    model,
    ollamaUrl: fallback.ollamaUrl,
    customEndpoint: fallback.customEndpoint,
    maxContextSize,
    reasoning,
    localCliIsolation: false,
    maxOutputTokens,
    httpConnectTimeoutMs,
    httpHeaderTimeoutMs,
    httpStreamIdleMs,
    ...promptCacheTtlPatch,
    ...failoverPatch,
  }
}

/**
 * Check whether the config carries a usable Anthropic API key.
 * The key may come from the config directly or from the
 * `ANTHROPIC_API_KEY` environment variable.
 */
export function hasAnthropicApiKey(config: Pick<LlmConfig, "apiKey">): boolean {
  // ISS-20260708-002：经公共守卫收敛（语义等价：config.apiKey 非空即 true，否则看 env）。
  const fromConfig = isNonEmptyString(config.apiKey)
  if (fromConfig) return true

  const fromEnv = typeof process !== "undefined"
    && typeof process.env?.ANTHROPIC_API_KEY === "string"
    && isNonEmptyString(process.env.ANTHROPIC_API_KEY)
  return fromEnv
}

/**
 * Returns true when the user explicitly chose this provider in settings.
 * Carry-over / legacy configs without the flag are treated as NOT
 * explicitly selected so the routing override can still fire.
 */
export function isExplicitUserSelection(config: Pick<LlmConfig, "explicitProviderSelection">): boolean {
  return config.explicitProviderSelection === true
}

/**
 * Determine the effective provider for a resolved LlmConfig.
 *
 * Routing rule:
 *   - If provider is `claude-code` AND an Anthropic API key is present
 *     AND the user did NOT explicitly select `claude-code` → reroute
 *     to `anthropic` so the existing HTTP case becomes the default.
 *   - Otherwise: return config.provider unchanged.
 */
export function resolveProviderOverride(config: LlmConfig): LlmConfig["provider"] {
  if (
    config.provider === "claude-code"
    && hasAnthropicApiKey(config)
    && !isExplicitUserSelection(config)
  ) {
    return "anthropic"
  }
  return config.provider
}
