import type { LlmConfig } from "@/stores/wiki-store"
import { DEFAULT_MAX_CONTEXT_TOKENS } from "./llm-context-limits"
import type { ProviderConfig } from "./llm-providers-shared"
import { defaultRegistry } from "./llm/provider-registry"

export type {
  AnthropicThinkingBlock,
  StreamThinkingDelta,
  StreamToolCallDelta,
  StreamUsage,
} from "@/lib/llm-stream-parsers"
export type {
  ChatMessage,
  ContentBlock,
  PromptCacheStrategy,
  RequestOverrides,
} from "./llm-providers-shared"
export {
  getCustomCompatibleHeaders,
  promptCacheTraceLabel,
  resolvePromptCacheStrategy,
  withCustomOriginHeader,
} from "./llm-providers-shared"
export {
  anthropicBodyUsesExtendedTtl,
  buildAnthropicUrl,
  resolveAnthropicCacheTtl,
} from "./llm-providers-anthropic"
export { extractGoogleUsage, parseGoogleLine } from "./llm-providers-google"

/**
 * 兼容入口：统一委派至 `defaultRegistry`（内置 11 项及外部扩展 Provider 均走同一注册表分派）。
 */
export function getProviderConfig(config: LlmConfig): ProviderConfig {
  return defaultRegistry.getProviderConfig(config)
}

export interface ToolCall {
  id?: string
  type?: string
  function: { name: string; arguments: string }
}

export function getEffectiveMaxContextSize(config: { maxContextSize?: number }): number {
  return typeof config.maxContextSize === "number" && config.maxContextSize > 0
    ? config.maxContextSize
    : DEFAULT_MAX_CONTEXT_TOKENS
}
