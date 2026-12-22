// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * provider-registry.ts — T33/D3.4 可替换 LLM Provider 注册表
 *
 * 所有内置 Provider（openai / anthropic / google / azure / ollama / minimax /
 * cursor-cli / custom / claude-code / codex-cli / antigravity-cli）均在模块初始化时
 * 经 `registerBuiltinProviders(defaultRegistry)` 显式注册；新增自定义第三方 Provider
 * 只需调用 `defaultRegistry.register(...)` 即可无修改介入 `streamChat` 主链。
 *
 * 机械层约束:
 *   纯数据 + 注册表操作，无 IO / 无网络 / 无模型调用。
 *
 * @license MIT © Niko Buddy
 */

import type { LlmConfig } from "@/stores/wiki-store"
import type {
  StreamThinkingDelta,
  StreamToolCallDelta,
  StreamUsage,
} from "@/lib/llm-stream-parsers"
import type {
  ChatMessage,
  PromptCacheStrategy,
  ProviderConfig,
  RequestOverrides,
  StreamCallbacks,
} from "@/lib/llm-providers-shared"
import { registerPromptCacheStrategyLookup } from "@/lib/llm-providers-shared"
import {
  BUILTIN_PROVIDER_NAMES,
  BUILTIN_PROVIDER_REGISTRATIONS,
  buildBuiltinProviderConfig,
  instantiateProviderRegistration,
} from "./builtin-providers"

// ── Re-exports ──────────────────────────────────────────────────────────────────
export type { ChatMessage, RequestOverrides, ProviderConfig }
export { BUILTIN_PROVIDER_NAMES }

// ── Types ────────────────────────────────────────────────────────────────────────

/** Provider 名称（与 LlmConfig.provider 一致）。 */
export type ProviderName = LlmConfig["provider"]

/** 自定义 provider 名称（注册表扩展命名空间，不限于 LlmConfig 联合类型）。 */
export type ExtendedProviderName = string

/** Provider 传输协议族。 */
export type ProviderTransportKind = "http" | "subprocess"

/** 子进程 Provider 可选的 HTTP 回退流回调签名。 */
export type SubprocessStreamFallback = (
  config: LlmConfig,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) => Promise<void>

/** 子进程传输 Provider 的多态流执行钩子。 */
export type ProviderSubprocessStreamFn = (
  config: LlmConfig,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
  fallbackStreamChat?: SubprocessStreamFallback,
) => Promise<void>

/** Provider 注册项定义。 */
export interface ProviderRegistration {
  /** Provider 唯一名称。 */
  name: string
  /** 人类可读标签。 */
  label: string
  /** 传输协议类型（默认 "http"）。 */
  transport?: ProviderTransportKind
  /** 可选：子进程传输执行钩子（存在时 `streamChat` 直接多态派发，零硬编码分支）。 */
  streamSubprocess?: ProviderSubprocessStreamFn
  /** 可选：HTTP 请求前运行时配置准备钩子（如按需拉起本地代理并注入端点）。 */
  prepareRuntimeConfig?: (config: LlmConfig) => Promise<LlmConfig>
  /**
   * 可选完整工厂钩子：用于有状态流解析器（如 OpenAI Responses API）或按请求体动态计算头部
   * （如 Anthropic Extended Cache TTL Beta）。提供时优先使用，免去在多个回调间重复拼装状态。
   */
  createConfig?: (config: LlmConfig) => ProviderConfig
  /** 构建请求体。 */
  buildBody: (
    config: LlmConfig,
    messages: ChatMessage[],
    overrides?: RequestOverrides,
  ) => unknown
  /** 解析 SSE 行，返回 token 文本或 null。 */
  parseStream: (line: string) => string | null
  /** 可选：从 SSE 行提取 token 用量。 */
  extractUsage?: (line: string) => StreamUsage | null
  /** 可选：解析工具调用增量。 */
  parseToolDelta?: (line: string) => StreamToolCallDelta[] | null
  /** 可选：解析思考链增量。 */
  parseThinkingDelta?: (line: string, preParsed?: unknown) => StreamThinkingDelta[] | null
  /** 可选：按最终请求体动态计算附加请求头。 */
  buildHeaders?: (config: LlmConfig, body: unknown) => Record<string, string>
  /** 可选：判断当前配置是否满足该 Provider 的可用条件（供 `hasUsableLlm` 多态委托）。 */
  isUsable?: (
    config: Pick<LlmConfig, "provider" | "apiKey" | "model">
      & Partial<Pick<LlmConfig, "customEndpoint" | "ollamaUrl">>,
  ) => boolean
  /** 可选：该 Provider 的 Prompt Caching 策略或按配置解析函数（供 `resolvePromptCacheStrategy` 多态委托）。 */
  promptCacheStrategy?:
    | PromptCacheStrategy
    | ((config: Pick<LlmConfig, "provider" | "apiMode">) => PromptCacheStrategy)
  /** 解析请求 URL。 */
  resolveUrl: (config: LlmConfig) => string
  /** 解析请求头。 */
  resolveHeaders: (config: LlmConfig) => Record<string, string>
}

// ── Registry ─────────────────────────────────────────────────────────────────────

/**
 * 线程安全（单线程 JS）add-only provider 注册表。
 * 注册后不可覆盖，防止运行时恶意篡改或意外覆盖。
 */
export class ProviderRegistry {
  private readonly _entries = new Map<string, ProviderRegistration>()

  /**
   * 注册一个 provider。add-only：同名已存在则抛出错误。
   */
  register(registration: ProviderRegistration): void {
    if (this._entries.has(registration.name)) {
      throw new Error(
        `Provider '${registration.name}' is already registered. ` +
        "Registration is add-only and cannot be overridden.",
      )
    }
    this._entries.set(registration.name, registration)
  }

  /**
   * 按名称获取注册项。未注册返回 undefined。
   */
  get(name: string): ProviderRegistration | undefined {
    return this._entries.get(name)
  }

  /**
   * 检查 provider 是否已注册。
   */
  has(name: string): boolean {
    return this._entries.has(name)
  }

  /**
   * 获取所有已注册 provider 名称（保序）。
   */
  getRegisteredNames(): string[] {
    return Array.from(this._entries.keys())
  }

  /**
   * 获取所有已注册 provider 定义（保序）。
   */
  getAll(): ProviderRegistration[] {
    return Array.from(this._entries.values())
  }

  /**
   * 清除所有注册项（仅用于测试）。
   */
  clear(): void {
    this._entries.clear()
  }

  /**
   * 获取 ProviderConfig（主路径直接分派注册表项）。
   * 仅当单测构造空 `new ProviderRegistry()` 实例时回退至内置定义表。
   */
  getProviderConfig(config: LlmConfig): ProviderConfig {
    const reg = this._entries.get(config.provider)
    if (reg) {
      return instantiateProviderRegistration(reg, config)
    }
    return buildBuiltinProviderConfig(config)
  }
}

// ── 内置 Provider 家族收编注册（D3.4） ──────────────────────────────────────────

/** 将全部内置 LLM Provider 注册进指定注册表（幂等跳过已注册项）。 */
export function registerBuiltinProviders(registry: ProviderRegistry): void {
  for (const reg of BUILTIN_PROVIDER_REGISTRATIONS) {
    if (!registry.has(reg.name)) {
      registry.register(reg)
    }
  }
}

// ── 全局单例 ────────────────────────────────────────────────────────────────────

/**
 * 全局默认注册表实例：启动即完成全部 11 项内置 Provider 注册，
 * 同时开放 `register()` 供扩展协议栈无入侵接入。
 */
export const defaultRegistry = new ProviderRegistry()
registerBuiltinProviders(defaultRegistry)
registerPromptCacheStrategyLookup((config) => {
  const reg = defaultRegistry.get(config.provider)
  if (!reg?.promptCacheStrategy) return undefined
  return typeof reg.promptCacheStrategy === "function"
    ? reg.promptCacheStrategy(config)
    : reg.promptCacheStrategy
})
