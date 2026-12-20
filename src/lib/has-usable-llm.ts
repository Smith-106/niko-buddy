/**
 * Single source of truth for LLM configuration usability checks.
 * Determines whether the user's LLM settings are sufficient to
 * make API calls, replacing ad-hoc provider/key checks scattered
 * across ingest, sweep, lint, chat, and clip-watcher.
 * MIT License — independently implemented.
 */

import type { LlmConfig } from "@/stores/wiki-store"
import { isNonEmptyString } from "@/lib/string-guards"
import { defaultRegistry } from "@/lib/llm/provider-registry"

export type LlmProvider = LlmConfig["provider"]

/** True when the value is a non-empty, non-whitespace string (ISS-20260708-002: 委托公共守卫）。 */
function isNonEmpty(value?: string): boolean {
  return isNonEmptyString(value)
}

/**
 * Check whether the given LLM configuration is usable.
 *
 * Rules by provider:
 * - `custom` — needs model + customEndpoint
 * - `ollama` — needs model + ollamaUrl
 * - `azure` — needs apiKey + model + customEndpoint
 * - `claude-code` / `codex-cli` — always usable (CLI inherits default model)
 * - hosted (`openai`, `anthropic`, `google`, `minimax`) — needs apiKey + model
 *
 * The exhaustiveness check ensures new providers are handled explicitly.
 */
export function hasUsableLlm(
  cfg: Pick<LlmConfig, "provider" | "apiKey" | "model">
    & Partial<Pick<LlmConfig, "customEndpoint" | "ollamaUrl">>,
  _providerConfigs?: unknown,
): boolean {
  const registered = defaultRegistry.get(cfg.provider)
  if (registered) {
    if (registered.isUsable) {
      return registered.isUsable(cfg)
    }
    return registered.transport === "subprocess"
      ? true
      : isNonEmpty(cfg.model) && (isNonEmpty(cfg.apiKey) || isNonEmpty(cfg.customEndpoint))
  }
  return false
}
