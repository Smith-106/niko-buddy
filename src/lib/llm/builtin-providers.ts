// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * builtin-providers.ts — D3.4 内置 LLM Provider 具体构建器与注册表项
 *
 * 所有 11 个内置 Provider（openai / anthropic / google / azure / ollama / minimax /
 * cursor-cli / custom / claude-code / codex-cli / antigravity-cli）均在此定义真实
 * `ProviderRegistration` 并注册进 `defaultRegistry`，彻底消除旧版 switch 反向包装。
 *
 * @license MIT © Niko Buddy
 */

import type { LlmConfig } from "@/stores/wiki-store"
import { AZURE_OPENAI_API_VERSION, buildAzureOpenAiUrl, isAzureOpenAiEndpoint } from "@/lib/azure-openai"
import { normalizeEndpoint } from "@/lib/endpoint-normalizer"
import {
  createAnthropicToolDeltaParser,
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
import { isNonEmptyString } from "@/lib/string-guards"
import {
  effectiveReasoning,
  getCustomCompatibleHeaders,
  JSON_CONTENT_TYPE,
  localLlmOriginHeader,
  type ProviderConfig,
  withCustomOriginHeader,
} from "@/lib/llm-providers-shared"
import { buildOpenAiCompatibleBody, buildResponsesBody } from "@/lib/llm-providers-openai"
import {
  buildAnthropicBodyWithReasoning,
  buildAnthropicHeaders,
  buildAnthropicUrl,
  resolveAnthropicCacheTtl,
  resolveAnthropicRequestHeaders,
} from "@/lib/llm-providers-anthropic"
import { buildGoogleBody, extractGoogleUsage, parseGoogleLine } from "@/lib/llm-providers-google"
import type {
  ProviderName,
  ProviderRegistration,
  ProviderSubprocessStreamFn,
} from "./provider-registry"

const OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions"
const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com"
const MINIMAX_DEFAULT_BASE = "https://api.minimax.io/anthropic"
const CURSOR_DEFAULT_BASE = "http://127.0.0.1:8765/v1"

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
    parseToolDelta: createAnthropicToolDeltaParser(),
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
    : withCustomOriginHeader(
        {
          "Content-Type": JSON_CONTENT_TYPE,
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        url,
      )
  return buildOpenAiChatProviderConfig(config, url, headers, !azure)
}

function resolveOllamaUrl(ollamaUrl: string): string {
  let ollamaBase = ollamaUrl.replace(/\/+$/, "")
  if (/\/v1\/chat\/completions$/i.test(ollamaBase)) {
    ollamaBase = ollamaBase.replace(/\/v1\/chat\/completions$/i, "")
  } else if (/\/v1$/i.test(ollamaBase)) {
    ollamaBase = ollamaBase.replace(/\/v1$/i, "")
  }
  return `${ollamaBase}/v1/chat/completions`
}

function resolveCursorCliUrl(customEndpoint: string): string {
  const endpoint = (customEndpoint || CURSOR_DEFAULT_BASE).replace(/\/+$/, "")
  const base = normalizeEndpoint(endpoint, "chat_completions").normalized.replace(/\/+$/, "")
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`
}

function createSubprocessRegistration(
  name: "claude-code" | "codex-cli" | "antigravity-cli",
  label: string,
  streamSubprocess: ProviderSubprocessStreamFn,
  isUsable: () => boolean,
): ProviderRegistration {
  const throwSubprocessError = (): never => {
    throw new Error(
      `${name} provider uses subprocess transport; getProviderConfig should not be called for it`,
    )
  }
  return {
    name,
    label,
    transport: "subprocess",
    isUsable,
    promptCacheStrategy: "none",
    streamSubprocess,
    createConfig: () => throwSubprocessError(),
    resolveUrl: () => throwSubprocessError(),
    resolveHeaders: () => throwSubprocessError(),
    buildBody: () => throwSubprocessError(),
    parseStream: () => null,
  }
}

const isHostedKeyAndModelUsable = (
  cfg: Pick<LlmConfig, "apiKey" | "model">,
): boolean => isNonEmptyString(cfg.apiKey) && isNonEmptyString(cfg.model)

export const BUILTIN_PROVIDER_REGISTRATIONS: readonly ProviderRegistration[] = [
  {
    name: "openai",
    label: "OpenAI",
    transport: "http",
    isUsable: isHostedKeyAndModelUsable,
    promptCacheStrategy: "implicit",
    resolveUrl: () => OPENAI_CHAT_URL,
    resolveHeaders: (config) => ({
      "Content-Type": JSON_CONTENT_TYPE,
      Authorization: `Bearer ${config.apiKey}`,
    }),
    buildBody: (config, messages, overrides) => ({
      ...buildOpenAiCompatibleBody(config, messages, overrides),
      model: config.model,
    }),
    parseStream: parseOpenAiLine,
    extractUsage: extractOpenAiUsage,
    parseToolDelta: parseOpenAiToolDelta,
  },
  {
    name: "anthropic",
    label: "Anthropic",
    transport: "http",
    isUsable: isHostedKeyAndModelUsable,
    promptCacheStrategy: "explicit",
    createConfig: (config) => buildAnthropicProviderConfig(config, ANTHROPIC_DEFAULT_BASE, false),
    resolveUrl: () => buildAnthropicUrl(ANTHROPIC_DEFAULT_BASE),
    resolveHeaders: (config) => {
      const url = buildAnthropicUrl(ANTHROPIC_DEFAULT_BASE)
      const effectiveTtl = resolveAnthropicCacheTtl(config, url)
      return buildAnthropicHeaders(config.apiKey, url, { promptCacheTtl: effectiveTtl })
    },
    buildBody: (config, messages, overrides) => ({
      ...buildAnthropicBodyWithReasoning(config, messages, overrides, buildAnthropicUrl(ANTHROPIC_DEFAULT_BASE)),
      model: config.model,
    }),
    parseStream: parseAnthropicLine,
    extractUsage: extractAnthropicUsage,
    parseToolDelta: parseAnthropicToolDelta,
    parseThinkingDelta: parseAnthropicThinkingDelta,
  },
  {
    name: "google",
    label: "Google Gemini",
    transport: "http",
    isUsable: isHostedKeyAndModelUsable,
    promptCacheStrategy: "implicit",
    resolveUrl: (config) =>
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse`,
    resolveHeaders: (config) => ({
      "Content-Type": JSON_CONTENT_TYPE,
      "x-goog-api-key": config.apiKey,
    }),
    buildBody: (config, messages, overrides) =>
      buildGoogleBody(
        messages,
        {
          ...(overrides ?? {}),
          reasoning: effectiveReasoning(config, overrides),
        },
        config.model,
      ),
    parseStream: parseGoogleLine,
    extractUsage: extractGoogleUsage,
    parseToolDelta: parseGoogleToolDelta,
  },
  {
    name: "azure",
    label: "Azure OpenAI",
    transport: "http",
    isUsable: (cfg) =>
      isNonEmptyString(cfg.apiKey) && isNonEmptyString(cfg.model) && isNonEmptyString(cfg.customEndpoint),
    promptCacheStrategy: "implicit",
    resolveUrl: (config) =>
      buildAzureOpenAiUrl(
        config.customEndpoint,
        config.model,
        config.azureApiVersion ?? AZURE_OPENAI_API_VERSION,
      ),
    resolveHeaders: (config) => ({
      "Content-Type": JSON_CONTENT_TYPE,
      "api-key": config.apiKey,
    }),
    buildBody: (config, messages, overrides) => buildOpenAiCompatibleBody(config, messages, overrides),
    parseStream: parseOpenAiLine,
    extractUsage: extractOpenAiUsage,
    parseToolDelta: parseOpenAiToolDelta,
  },
  {
    name: "ollama",
    label: "Ollama (Local)",
    transport: "http",
    isUsable: (cfg) => isNonEmptyString(cfg.model) && isNonEmptyString(cfg.ollamaUrl),
    promptCacheStrategy: "none",
    resolveUrl: (config) => resolveOllamaUrl(config.ollamaUrl),
    resolveHeaders: () => ({
      "Content-Type": JSON_CONTENT_TYPE,
      ...localLlmOriginHeader(),
    }),
    buildBody: (config, messages, overrides) => ({
      ...buildOpenAiCompatibleBody(config, messages, overrides),
      model: config.model,
    }),
    parseStream: parseOpenAiLine,
    extractUsage: extractOpenAiUsage,
    parseToolDelta: parseOpenAiToolDelta,
  },
  {
    name: "minimax",
    label: "MiniMax",
    transport: "http",
    isUsable: isHostedKeyAndModelUsable,
    promptCacheStrategy: "explicit",
    createConfig: (config) =>
      buildAnthropicProviderConfig(config, config.customEndpoint || MINIMAX_DEFAULT_BASE, false),
    resolveUrl: (config) => buildAnthropicUrl(config.customEndpoint || MINIMAX_DEFAULT_BASE),
    resolveHeaders: (config) => {
      const url = buildAnthropicUrl(config.customEndpoint || MINIMAX_DEFAULT_BASE)
      const effectiveTtl = resolveAnthropicCacheTtl(config, url)
      return buildAnthropicHeaders(config.apiKey, url, { promptCacheTtl: effectiveTtl })
    },
    buildBody: (config, messages, overrides) => ({
      ...buildAnthropicBodyWithReasoning(
        config,
        messages,
        overrides,
        buildAnthropicUrl(config.customEndpoint || MINIMAX_DEFAULT_BASE),
      ),
      model: config.model,
    }),
    parseStream: parseAnthropicLine,
    extractUsage: extractAnthropicUsage,
    parseToolDelta: parseAnthropicToolDelta,
    parseThinkingDelta: parseAnthropicThinkingDelta,
  },
  {
    name: "cursor-cli",
    label: "Cursor CLI Proxy",
    transport: "http",
    isUsable: (cfg) => isNonEmptyString(cfg.model),
    promptCacheStrategy: "implicit",
    prepareRuntimeConfig: async (config) => {
      const mod = await import("@/lib/cursor-cli-proxy")
      const endpoint = await mod.ensureCursorProxyRunning(config)
      return mod.withCursorProxyEndpoint(config, endpoint)
    },
    resolveUrl: (config) => resolveCursorCliUrl(config.customEndpoint),
    resolveHeaders: (config) => {
      const url = resolveCursorCliUrl(config.customEndpoint)
      const key = config.apiKey.trim() || "unused"
      return withCustomOriginHeader(
        {
          "Content-Type": JSON_CONTENT_TYPE,
          Authorization: `Bearer ${key}`,
        },
        url,
      )
    },
    buildBody: (config, messages, overrides) => ({
      ...buildOpenAiCompatibleBody(config, messages, overrides),
      model: config.model,
    }),
    parseStream: parseOpenAiLine,
    extractUsage: extractOpenAiUsage,
    parseToolDelta: parseOpenAiToolDelta,
  },
  {
    name: "custom",
    label: "Custom Compatible",
    transport: "http",
    isUsable: (cfg) => isNonEmptyString(cfg.model) && isNonEmptyString(cfg.customEndpoint),
    promptCacheStrategy: (cfg) => (cfg.apiMode === "anthropic_messages" ? "explicit" : "implicit"),
    createConfig: (config) => buildCustomProviderConfig(config),
    resolveUrl: (config) => buildCustomProviderConfig(config).url,
    resolveHeaders: (config) => buildCustomProviderConfig(config).headers,
    buildBody: (config, messages, overrides) =>
      buildCustomProviderConfig(config).buildBody(messages, overrides),
    parseStream: parseOpenAiLine,
    extractUsage: extractOpenAiUsage,
    parseToolDelta: parseOpenAiToolDelta,
  },
  createSubprocessRegistration(
    "claude-code",
    "Claude Code CLI",
    async (config, messages, callbacks, signal, requestOverrides, fallbackStreamChat) => {
      const mod = await import("@/lib/claude-cli-transport")
      return mod.streamClaudeCodeCli(config, messages, callbacks, signal, requestOverrides, fallbackStreamChat)
    },
    () => true,
  ),
  createSubprocessRegistration(
    "codex-cli",
    "Codex CLI",
    async (config, messages, callbacks, signal, requestOverrides) => {
      const mod = await import("@/lib/codex-cli-transport")
      return mod.streamCodexCli(config, messages, callbacks, signal, requestOverrides)
    },
    () => true,
  ),
  createSubprocessRegistration(
    "antigravity-cli",
    "Antigravity CLI",
    async (config, messages, callbacks, signal, requestOverrides) => {
      const mod = await import("@/lib/antigravity-cli-transport")
      return mod.streamAntigravityCli(config, messages, callbacks, signal, requestOverrides)
    },
    () => false,
  ),
] as const

export const BUILTIN_PROVIDER_NAMES: readonly ProviderName[] = BUILTIN_PROVIDER_REGISTRATIONS.map(
  (reg) => reg.name as ProviderName,
)

const BUILTIN_REGISTRATION_MAP = new Map<string, ProviderRegistration>(
  BUILTIN_PROVIDER_REGISTRATIONS.map((reg) => [reg.name, reg]),
)

/** 从注册项构造标准 ProviderConfig（供 ProviderRegistry 与空实例兜底共用）。 */
export function instantiateProviderRegistration(
  reg: ProviderRegistration,
  config: LlmConfig,
): ProviderConfig {
  if (reg.createConfig) {
    return reg.createConfig(config)
  }
  return {
    url: reg.resolveUrl(config),
    headers: reg.resolveHeaders(config),
    ...(reg.buildHeaders
      ? { buildHeaders: (body: unknown) => reg.buildHeaders!(config, body) }
      : {}),
    buildBody: (messages, overrides) => reg.buildBody(config, messages, overrides),
    parseStream: reg.parseStream,
    ...(reg.extractUsage ? { extractUsage: reg.extractUsage } : {}),
    ...(reg.parseToolDelta ? { parseToolDelta: reg.parseToolDelta } : {}),
    ...(reg.parseThinkingDelta ? { parseThinkingDelta: reg.parseThinkingDelta } : {}),
  }
}

/** 仅供测试创建的空 ProviderRegistry 实例在未显式注册时按内置定义兜底解析。 */
export function buildBuiltinProviderConfig(config: LlmConfig): ProviderConfig {
  const reg = BUILTIN_REGISTRATION_MAP.get(config.provider)
  if (!reg) {
    throw new Error(`Unknown provider: ${String(config.provider)}`)
  }
  return instantiateProviderRegistration(reg, config)
}
