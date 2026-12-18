import type { LlmConfig } from "@/stores/wiki-store"
import { AZURE_OPENAI_API_VERSION, buildAzureOpenAiUrl, isAzureOpenAiEndpoint } from "@/lib/azure-openai"
import { normalizeEndpoint } from "@/lib/endpoint-normalizer"
import { DEFAULT_MAX_CONTEXT_TOKENS } from "./llm-context-limits"
import {
  createResponsesTextParser,
  createResponsesToolDeltaParser,
  extractAnthropicUsage,
  extractOpenAiUsage,
  extractResponsesUsage,
  parseAnthropicLine,
  parseAnthropicThinkingDelta,
  parseAnthropicToolDelta,
  parseGoogleToolDelta,
  parseOpenAiLine,
  parseOpenAiToolDelta,
} from "@/lib/llm-stream-parsers"
import {
  effectiveReasoning,
  getCustomCompatibleHeaders,
  JSON_CONTENT_TYPE,
  localLlmOriginHeader,
  type ProviderConfig,
  withCustomOriginHeader,
} from "./llm-providers-shared"
import { buildOpenAiCompatibleBody, buildResponsesBody } from "./llm-providers-openai"
import {
  buildAnthropicBodyWithReasoning,
  buildAnthropicHeaders,
  buildAnthropicUrl,
  resolveAnthropicCacheTtl,
  resolveAnthropicRequestHeaders,
} from "./llm-providers-anthropic"
import { buildGoogleBody, extractGoogleUsage, parseGoogleLine } from "./llm-providers-google"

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
  ANTHROPIC_EXTENDED_CACHE_TTL_BETA,
  anthropicBodyUsesExtendedTtl,
  buildAnthropicUrl,
  resolveAnthropicCacheTtl,
} from "./llm-providers-anthropic"
export { extractGoogleUsage, parseGoogleLine } from "./llm-providers-google"

function buildOpenAiChatProviderConfig(
  config: LlmConfig,
  url: string,
  headers: Record<string, string>,
  includeModel: boolean,
): ProviderConfig {
  return {
    url,
    headers,
    buildBody: (messages, overrides) => {
      const body = buildOpenAiCompatibleBody(config, messages, overrides)
      if (includeModel) body.model = config.model
      return body
    },
    parseStream: parseOpenAiLine,
    extractUsage: extractOpenAiUsage,
    parseToolDelta: parseOpenAiToolDelta,
  }
}

function buildAnthropicProviderConfig(
  config: LlmConfig,
  rawBase: string,
  addCustomOrigin: boolean,
): ProviderConfig {
  const url = buildAnthropicUrl(rawBase)
  const effectiveTtl = resolveAnthropicCacheTtl(config, url)
  const baseHeaders = buildAnthropicHeaders(config.apiKey, url, { promptCacheTtl: effectiveTtl })
  const staticHeaders = addCustomOrigin ? withCustomOriginHeader(baseHeaders, url) : baseHeaders
  return {
    url,
    headers: staticHeaders,
    buildHeaders: (body) => resolveAnthropicRequestHeaders(staticHeaders, url, body),
    buildBody: (messages, overrides) => ({
      ...buildAnthropicBodyWithReasoning(config, messages, overrides, url),
      model: config.model,
    }),
    parseStream: parseAnthropicLine,
    extractUsage: extractAnthropicUsage,
    // 此前漏了这两个：MiniMax 预设走的就是这条分支，
    // 工具注册了却解析不回 tool_use，正是「静默零工具调用」。
    parseToolDelta: parseAnthropicToolDelta,
    parseThinkingDelta: parseAnthropicThinkingDelta,
  }
}

function buildCustomProviderConfig(config: LlmConfig): ProviderConfig {
  const { apiKey, model, customEndpoint } = config
  const mode = config.apiMode ?? "chat_completions"
  if (mode === "anthropic_messages") {
    return buildAnthropicProviderConfig(config, customEndpoint, true)
  }
  if (mode === "responses") {
    const base = normalizeEndpoint(customEndpoint, "responses").normalized.replace(/\/+$/, "")
    const url = /\/responses$/i.test(base) ? base : `${base}/responses`
    return {
      url,
      headers: getCustomCompatibleHeaders(apiKey, url),
      buildBody: (messages, overrides) => buildResponsesBody(config, messages, overrides),
      parseStream: createResponsesTextParser(),
      parseToolDelta: createResponsesToolDeltaParser(),
      extractUsage: extractResponsesUsage,
    }
  }
  const base = normalizeEndpoint(customEndpoint, "chat_completions").normalized.replace(/\/+$/, "")
  const url = isAzureOpenAiEndpoint(base)
    ? buildAzureOpenAiUrl(
        base,
        model,
        config.azureApiVersion ?? AZURE_OPENAI_API_VERSION,
      )
    : /\/chat\/completions$/i.test(base)
      ? base
      : `${base}/chat/completions`
  const azure = isAzureOpenAiEndpoint(url)
  const headers: Record<string, string> = azure
    ? {
        "Content-Type": JSON_CONTENT_TYPE,
        ...(apiKey ? { "api-key": apiKey } : {}),
      }
    : withCustomOriginHeader({
        "Content-Type": JSON_CONTENT_TYPE,
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      }, url)
  return buildOpenAiChatProviderConfig(config, url, headers, !azure)
}

export function getProviderConfig(config: LlmConfig): ProviderConfig {
  const { provider, apiKey, model, ollamaUrl, customEndpoint } = config

  switch (provider) {
    case "openai":
      return buildOpenAiChatProviderConfig(
        config,
        "https://api.openai.com/v1/chat/completions",
        {
          "Content-Type": JSON_CONTENT_TYPE,
          Authorization: `Bearer ${apiKey}`,
        },
        true,
      )

    case "anthropic":
      return buildAnthropicProviderConfig(config, "https://api.anthropic.com", false)

    case "google": {
      const encodedModel = encodeURIComponent(model)
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodedModel}:streamGenerateContent?alt=sse`,
        headers: {
          "Content-Type": JSON_CONTENT_TYPE,
          "x-goog-api-key": apiKey,
        },
        buildBody: (messages, overrides) => buildGoogleBody(messages, {
          ...(overrides ?? {}),
          reasoning: effectiveReasoning(config, overrides),
        }),
        parseStream: parseGoogleLine,
        extractUsage: extractGoogleUsage,
        parseToolDelta: parseGoogleToolDelta,
      }
    }

    case "azure":
      return buildOpenAiChatProviderConfig(
        config,
        buildAzureOpenAiUrl(
          customEndpoint,
          model,
          config.azureApiVersion ?? AZURE_OPENAI_API_VERSION,
        ),
        {
          "Content-Type": JSON_CONTENT_TYPE,
          "api-key": apiKey,
        },
        false,
      )

    case "ollama": {
      let ollamaBase = ollamaUrl.replace(/\/+$/, "")
      if (/\/v1\/chat\/completions$/i.test(ollamaBase)) {
        ollamaBase = ollamaBase.replace(/\/v1\/chat\/completions$/i, "")
      } else if (/\/v1$/i.test(ollamaBase)) {
        ollamaBase = ollamaBase.replace(/\/v1$/i, "")
      }
      return buildOpenAiChatProviderConfig(
        config,
        `${ollamaBase}/v1/chat/completions`,
        {
          "Content-Type": JSON_CONTENT_TYPE,
          ...localLlmOriginHeader(),
        },
        true,
      )
    }

    case "minimax":
      return buildAnthropicProviderConfig(
        config,
        customEndpoint || "https://api.minimax.io/anthropic",
        false,
      )

    case "claude-code":
    case "codex-cli":
    case "antigravity-cli":
      throw new Error(
        `${provider} provider uses subprocess transport; getProviderConfig should not be called for it`,
      )

    case "cursor-cli": {
      // OpenAI-compatible HTTP via local cursor-api-proxy.
      const endpoint = (customEndpoint || "http://127.0.0.1:8765/v1").replace(/\/+$/, "")
      const base = normalizeEndpoint(endpoint, "chat_completions").normalized.replace(/\/+$/, "")
      const url = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`
      const key = apiKey.trim() || "unused"
      return buildOpenAiChatProviderConfig(
        config,
        url,
        withCustomOriginHeader({
          "Content-Type": JSON_CONTENT_TYPE,
          Authorization: `Bearer ${key}`,
        }, url),
        true,
      )
    }

    case "custom":
      return buildCustomProviderConfig(config)

    default: {
      const exhaustive: never = provider
      throw new Error(`Unknown provider: ${String(exhaustive)}`)
    }
  }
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
