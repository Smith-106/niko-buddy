// Copyright (c) 2024 Niko-hub contributors. MIT License.

import type { LlmConfig } from "@/stores/wiki-store"
import { isAzureOpenAiEndpoint } from "@/lib/azure-openai"
import { type RequestOverrides } from "./llm-providers"
import type { StreamCallbacks } from "./llm-providers-shared"
import {
  getSseStreamEndError,
  readSseByteStream,
  type StreamUsage,
} from "./llm-stream-parsers"
import { defaultRegistry } from "./llm/provider-registry"
import { isFetchNetworkError } from "./tauri-fetch"
import { NETWORK_OFFLINE_ERROR_NAME } from "./network-status"
import {
  fetchWithBrowserFallback,
  readResponseErrorDetail,
  redactEndpointUrl,
  releaseSlotHandle,
  sendRequestWithRetries,
  type SlotHandle,
} from "./llm-request-attempt"
import { countReasoningCharsFromExtracted, extractReasoningTextFromParsed } from "./reasoning-detector"
import {
  formatReasoningEffortFallbackStatus,
  isReasoningDisabled,
  isReasoningOnlyResponseError,
  tryBuildUnsupportedReasoningEffortFallbackBody,
  withReasoningDisabled,
} from "./reasoning-retry"
import { detectLocalCliConfig, resolveRuntimeLocalCliConfig } from "./local-cli-config"
import { trimChatMessagesToBudget, trimChatMessagesToTokenBudget, estimateChatMessagesTokens } from "./chat-request-budget"
import { clampHttpTimeoutMs, resolveProviderOverride } from "@/lib/llm-config/preset-resolver"
import {
  assertSalvageAllowedForGate, computePromptLimitBackoff, DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS,
  defaultModelHealthRegistry, inputLengthLimitMessage, isOutputTruncatedError, isPromptOverflowOrOomError,
  ModelHealthRegistry, parseInputLengthLimit, resetModelHealthRegistry, resolveEffectivePromptLimit,
  resolveUtilityReasoningHeadroom, resolveUtilityTokenBudget, SalvageGateError, salvageTruncatedJson, stripCodeFence,
  stripResilienceOverrides, UTILITY_TOKEN_BUDGET,
  type GateLevel, type GateValidatedPayload, type JsonSalvageResult,
  type PromptLimitBackoffResult, type ResilientRequestOverrides, type UtilityCallRole,
} from "./llm-resilience"

/**
 * 从运行时 LlmConfig 解析三档 HTTP 超时 (毫秒)。
 * undefined / 非法值 → 回退各档硬编码默认, 保证缺省行为与改前完全一致。
 * 二次钳制是防御性的: 配置可能来自磁盘旧数据或 env 默认路径, 未必经过 resolveConfig。
 */
export function resolveHttpTimeouts(config: Pick<LlmConfig, "httpConnectTimeoutMs" | "httpHeaderTimeoutMs" | "httpStreamIdleMs">): {
  connectTimeoutMs: number
  headerTimeoutMs: number
  streamIdleMs: number
} {
  return {
    connectTimeoutMs: clampHttpTimeoutMs(config.httpConnectTimeoutMs, "httpConnectTimeoutMs") ?? DEFAULT_HTTP_CONNECT_TIMEOUT_MS,
    headerTimeoutMs: clampHttpTimeoutMs(config.httpHeaderTimeoutMs, "httpHeaderTimeoutMs") ?? DEFAULT_HTTP_HEADER_TIMEOUT_MS,
    streamIdleMs: clampHttpTimeoutMs(config.httpStreamIdleMs, "httpStreamIdleMs") ?? DEFAULT_HTTP_STREAM_IDLE_MS,
  }
}

export type { ChatMessage, RequestOverrides } from "./llm-providers"
export type { StreamCallbacks } from "./llm-providers-shared"
export { isFetchNetworkError } from "./tauri-fetch"

export {
  assertSalvageAllowedForGate, computePromptLimitBackoff, defaultModelHealthRegistry, isOutputTruncatedError,
  isPromptOverflowOrOomError, ModelHealthRegistry, resetModelHealthRegistry, resolveUtilityTokenBudget,
  SalvageGateError, salvageTruncatedJson, stripCodeFence, UTILITY_TOKEN_BUDGET,
}
export type {
  GateLevel, GateValidatedPayload, JsonSalvageResult,
  PromptLimitBackoffResult, ResilientRequestOverrides, UtilityCallRole,
}

import { collectLLMMetric } from "./llm-metrics"
import { logger } from "./utils"
import {
  buildLlmRequestCacheTrace,
  buildLlmRequestPrefixDescriptor,
  copyLlmRequestCacheTrace,
  LlmRequestTraceCollector,
  type LlmRequestCacheTrace,
  type LlmRequestTraceSnapshot,
} from "./llm-request-trace"
export type { LlmRequestCacheTrace, LlmRequestTraceSnapshot } from "./llm-request-trace"
export {
  __clearContinuityMetricsBufferForTest,
  __clearMetricsBufferForTest,
  __peekMetricsBufferForTest,
  collectContinuityMetric,
  collectLLMMetric,
  flushContinuityMetrics,
  flushMetrics,
  setContinuityMetricsFilePath,
  setMetricsFilePath,
  getMetricsTraceId,
  setMetricsTraceId,
} from "./llm-metrics"
export type { ContinuityMetric, LlmMetric } from "./llm-metrics"

/**
 * Transport-stage error names. They ride on `Error#name` (not message
 * matching) so classification stays stable across locale/refactors.
 */
const ENDPOINT_UNREACHABLE_ERROR_NAME = "EndpointUnreachableError"
const HEADER_TIMEOUT_ERROR_NAME = "HeaderTimeoutError"
const STREAM_IDLE_ERROR_NAME = "StreamIdleTimeoutError"

/** Thrown when the endpoint probe confirms the target host is unreachable — terminal, do not retry. */
export class EndpointUnreachableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = ENDPOINT_UNREACHABLE_ERROR_NAME
  }
}

export function isEndpointUnreachableError(error: unknown): boolean {
  return error instanceof Error && error.name === ENDPOINT_UNREACHABLE_ERROR_NAME
}

function makeNamedError(name: string, message: string): Error {
  const error = new Error(message)
  error.name = name
  return error
}

/**
 * LL-2: 用户取消/中止 → 与正常完成区分。中止不再走 onDone 成功路径，
 * 而是以 AbortError 走 onError（消息命中 isRequestCancelledError，指标归 "abort"），
 * 使批处理侧能把中断章回 pending、拒绝截断/空候选落入 ready 草稿。
 */
export function makeRequestCancelledError(): Error {
  return makeNamedError("AbortError", "Request cancelled by user")
}

function classifyLlmError(err: unknown): string {
  /* v8 ignore next */
  if (err instanceof Error) {
    if (err.name === "AbortError") return "abort"
    if (err.name === NETWORK_OFFLINE_ERROR_NAME) return "offline"
    if (err.name === ENDPOINT_UNREACHABLE_ERROR_NAME) return "endpoint_unreachable"
    if (err.name === HEADER_TIMEOUT_ERROR_NAME) return "header_timeout"
    if (err.name === STREAM_IDLE_ERROR_NAME) return "stream_idle"
    const msg = err.message
    if (/HTTP (401|403)\b|unauthorized|invalid api.?key|invalid_api_key|forbidden|认证失败|凭据/i.test(msg)) return "auth"
    if (/timed out|timeout/i.test(msg)) return "timeout"
    if (/网络连接|Connection lost|connection/i.test(msg)) return "network"
    if (isPromptOverflowOrOomError(err) || /输入内容过长/.test(msg)) {
      return "context_overflow"
    }
    if (/HTTP \d{3}/.test(msg)) return "http"
    if (/JSON|parse|解析/i.test(msg)) return "parse"
  }
  return "unknown"
}

// (LLM + continuity metrics moved to ./llm-metrics — M13-1 slice.)
// (Subprocess & proxy transport hooks registered polymorphically via defaultRegistry — Wave 8D-2 D3.4.)

/**
 * Fast-fail retry backoff for the HTTP transport. Replaces the old linear
 * 30/60/90/120s ladder (~5 min of silent waiting on a dead endpoint): a
 * deterministic outage now terminates in ~17s of waiting plus one endpoint
 * probe (see probeEndpointReachability).
 */
const NETWORK_RETRY_DELAYS_MS = [2_000, 5_000, 10_000]

/**
 * 上游「容量暂时不足」的重试节奏（毫秒）。
 *
 * 网关在账号池被打满时会返 503 `no_healthy_account` / `auth_unavailable`
 * （偶见 429），这是**瞬时**状态：等一会儿就有空闲账号。以前这类响应被当成
 * 终态错误，整条章节管线（门控阶段并行发多个大请求）直接 failed —— 见
 * DEBT-20261108-07。这里按 3s/8s/20s/30s 退避，仍受 30 分钟总上限约束。
 */
const CAPACITY_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 45_000, 60_000]

/**
 * 判断一个非 2xx 响应是不是「上游容量暂时不足」而非真实故障。
 * 429 一律算；503 要看响应体——普通 503（网关整体故障）不重试，
 * 只有承载池耗尽语义的 503 才值得等。
 */
export function isCapacityLimitResponse(status: number, detail: string): boolean {
  if (status === 429) return true
  if (status !== 503) return false
  return /no_healthy_account|auth_unavailable|no_healthy|all accounts are temporarily unavailable|temporarily unavailable|rate.?limit/i.test(
    detail,
  )
}

/** `llmConfig.maxConcurrency` 的钳制：非正整数/非法值 → undefined（不介入）。 */
export function clampMaxConcurrency(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.max(1, Math.min(32, Math.floor(value)))
    : undefined
}

/**
 * 进程内 prompt 缓存诊断环形缓冲（上限 128 条）。
 *
 * 它存在的意义不是存历史，而是算 startGapMs / idleGapMs：只有持有同前缀的
 * 上一次请求，才能判断本次「本该命中缓存」还是「缓存已过期」。这两个值随
 * metric 落盘后，命中率才可被区分于过期率。
 */
const llmRequestTraceCollector = new LlmRequestTraceCollector()
const llmRequestTraceListeners = new Set<(trace: LlmRequestCacheTrace) => void>()

/**
 * 订阅进程内实时 LLM 请求缓存追踪；返回幂等退订函数。
 * 每次派发独立深拷贝，且单个监听器异常被隔离，绝不阻断其它订阅者或主请求流程。
 */
export function subscribeLlmRequestTrace(
  listener: (trace: LlmRequestCacheTrace) => void,
): () => void {
  llmRequestTraceListeners.add(listener)
  return () => {
    llmRequestTraceListeners.delete(listener)
  }
}

/**
 * 测试用：清空模块级 trace 环形缓冲。
 *
 * 不清会让前一个用例的 trace 被后一个用例当成「上一次同前缀请求」而算出
 * 假的 gap；运行期切换项目时也会跨项目配对前缀。
 */
export function __resetRequestTraceCollectorForTest(): void {
  llmRequestTraceCollector.reset()
}

/**
 * 返回进程内请求缓存追踪缓冲的只读深拷贝快照（最多保留最近 128 条）。
 */
export function getLlmRequestTraceSnapshot(): LlmRequestTraceSnapshot {
  return llmRequestTraceCollector.snapshot()
}

export const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 30 * 60 * 1000

/**
 * Staged HTTP timeouts (mirrors the claude-cli transport's phased watchdog):
 *  - connect: reqwest-level connection establishment (incl. proxy tunnel);
 *  - header : per-attempt deadline until response headers arrive (TS side,
 *             catches proxy black holes the connect timeout can miss);
 *  - idle   : max gap between stream chunks once streaming has started
 *             (long generations are NOT cut off — only true stalls are).
 * The 30-min DEFAULT_LLM_REQUEST_TIMEOUT_MS remains the total upper bound.
 */
export const DEFAULT_HTTP_CONNECT_TIMEOUT_MS = 10_000
/**
 * 响应头截止时间。
 *
 * DEBT-20261108-06：原 20s 对慢网关/长上下文生成太紧——实测单发大请求要 36s 才回头部，
 * 20s 会先把正常请求误判成「代理挂起」。这里只影响「多久没收到响应头算异常」，
 * 真正的挂起仍由 connect 10s 与 stream idle 90s 两道卡住，退避重试总额（2/5/10s）不变。
 */
export const DEFAULT_HTTP_HEADER_TIMEOUT_MS = 60_000
export const DEFAULT_HTTP_STREAM_IDLE_MS = 90_000

export function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const activeSignals = signals.filter(Boolean) as AbortSignal[]
  if (activeSignals.length === 0) return undefined
  if (activeSignals.length === 1) return activeSignals[0]
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(activeSignals)
  }
  const controller = new AbortController()
  const abort = () => {
    for (const s of activeSignals) {
      s.removeEventListener("abort", abort)
    }
    controller.abort()
  }
  for (const s of activeSignals) {
    if (s.aborted) {
      abort()
      break
    }
    s.addEventListener("abort", abort, { once: true })
  }
  return controller.signal
}

export function extractJsonArraySpan(text: string): string | null {
  const cleaned = stripCodeFence(text)
  const end = cleaned.lastIndexOf("]")
  if (end === -1) return null
  let depth = 0
  for (let i = end; i >= 0; i -= 1) {
    const ch = cleaned[i]
    if (ch === "]") depth += 1
    else if (ch === "[") {
      depth -= 1
      if (depth === 0) return cleaned.slice(i, end + 1)
    }
  }
  const greedy = cleaned.match(/\[[\s\S]*\]/)
  return greedy ? greedy[0] : null
}

export function shouldRetryWithBrowserFetch(errorDetail: string): boolean {
  return /client not allowed/i.test(errorDetail) && /tauri-plugin-http/i.test(errorDetail)
}

export function isRequestCancelledError(error: Error): boolean {
  return /request cancelled|request canceled|aborted|aborterror/i.test(error.message)
}

export function isTransportInactivityError(error: Error): boolean {
  // 结构化优先：HTTP 传输的停滞错误带稳定 name，且文案是本地化的（中文）。
  // 只靠英文正则会让「HTTP provider 中途停滞 + 已有部分内容」永远走不到
  // partial-preserve 降级分支（实测：真机只会硬失败，partial 分支不可达）。
  if (error.name === STREAM_IDLE_ERROR_NAME) return true
  return /produced no meaningful stream output within \d+ seconds|produced no additional stream output within \d+ seconds|never produced assistant text or StructuredOutput before stalling|kept emitting progress heartbeats/i.test(
    error.message,
  )
}

export async function defaultLlmCall(_prompt: string): Promise<string> {
  throw new Error("defaultLlmCall not implemented in this context")
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
  /* v8 ignore next */
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timeoutId)
      resolve(false)
    }
    const timeoutId = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** 带门控级别约束的结构化 JSON 解析入口（P0/consistency 对截断修补 fail-closed）。 */
export function parseJsonResponseWithGate<T = unknown>(
  rawText: string,
  gateLevel: GateLevel,
  context?: string,
): GateValidatedPayload<T> {
  return assertSalvageAllowedForGate(gateLevel, salvageTruncatedJson<T>(rawText), context)
}

/**
 * W3 (54 号设计): 把 config.maxOutputTokens 合并进 RequestOverrides.max_tokens。
 * - config.maxOutputTokens undefined → 原样返回 (provider 既有默认, 零行为变更);
 * - overrides 已显式指定 max_tokens → 显式优先, 不覆盖;
 * - 否则注入 config.maxOutputTokens (思考模型可把 4096 调大, 缓解思考吃满)。
 */
export function mergeConfigMaxTokens(
  config: Pick<LlmConfig, "maxOutputTokens">,
  requestOverrides?: RequestOverrides,
): RequestOverrides | undefined {
  if (config.maxOutputTokens === undefined) return requestOverrides
  if (requestOverrides?.max_tokens !== undefined) return requestOverrides
  return { ...requestOverrides, max_tokens: config.maxOutputTokens }
}

/** 合并模型输出上限与非正文工具调用角色预算封顶（UTILITY_TOKEN_BUDGET）。 */
export function applyResilienceOverrides(
  config: Pick<LlmConfig, "maxOutputTokens"> & Partial<Pick<LlmConfig, "provider" | "reasoning">>,
  requestOverrides?: ResilientRequestOverrides,
): ResilientRequestOverrides | undefined {
  const merged = mergeConfigMaxTokens(config, requestOverrides) as ResilientRequestOverrides | undefined
  if (!merged?.utilityRole) return merged
  // Anthropic provider 内部已在 buildAnthropicRequestBody 上叠加 budget_tokens，此处不重复叠加；
  // OpenAI 兼容思考模型（DeepSeek / Qwen3 / GLM / o-series 等）的 max_tokens 包含思考 token，
  // 显式开启 reasoning 时需叠加思考余量，避免审稿/抽取 JSON 被 2048 上限拦腰截断。
  const effectiveReasoning = merged.reasoning ?? config.reasoning
  const reasoningHeadroom =
    config.provider === "anthropic" ? 0 : resolveUtilityReasoningHeadroom(effectiveReasoning)
  const budgeted = resolveUtilityTokenBudget(merged.utilityRole, merged.max_tokens, reasoningHeadroom)
  if (budgeted === undefined || budgeted === merged.max_tokens) return merged
  return { ...merged, max_tokens: budgeted }
}

export async function streamChat(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
): Promise<void> {
  const { withWritingWakeLock } = await import("./writing-wake-lock")
  return withWritingWakeLock(true, () =>
    streamChatWithReasoningFallback(
      config,
      messages,
      callbacks,
      signal,
      applyResilienceOverrides(config, requestOverrides),
    ),
  )
}

/**
 * 53 号报告 P1-3 延伸（生成失败修复）: reasoning-only 自动降级重试。
 * 思考模型（deepseek 等）思考内容吃满 max_tokens 时只输出思考无正文——
 * 检测到该错误且思考未禁用时，自动以 reasoning off 重试一次（additive，
 * 与 agent runner 既有降级语义一致；onStatus 提示不静默）。
 */
export function shouldRetryWithoutReasoning(
  error: Error,
  config: Pick<LlmConfig, "reasoning">,
  requestOverrides?: RequestOverrides,
): boolean {
  return (
    isReasoningOnlyResponseError(error) &&
    !isReasoningDisabled(config, requestOverrides)
  )
}

async function streamChatWithReasoningFallback(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
): Promise<void> {
  const capturedReasoningOnly: Error[] = []
  const firstPassCallbacks: StreamCallbacks = {
    ...callbacks,
    onError: (error) => {
      // 拦截 reasoning-only 错误供降级决策；其余错误立即转发。
      if (shouldRetryWithoutReasoning(error, config, requestOverrides) && capturedReasoningOnly.length === 0) {
        capturedReasoningOnly.push(error)
        return
      }
      callbacks.onError(error)
    },
  }
  await streamChatHeld(config, messages, firstPassCallbacks, signal, requestOverrides)

  if (capturedReasoningOnly.length === 0) return

  callbacks.onStatus?.("模型仅输出思考内容未生成正文，已自动关闭思考重试一次")
  const retryErrors: Error[] = []
  let retryContentChars = 0
  let retryDoneFired = false
  try {
    await streamChatHeld(
      config,
      messages,
      {
        ...callbacks,
        onToken: (token) => { retryContentChars += token.length; callbacks.onToken(token) },
        onError: (error) => { retryErrors.push(error) },
        onDone: () => { retryDoneFired = true },
      },
      signal,
      withReasoningDisabled(requestOverrides),
    )
  } catch (err) {
    retryErrors.push(err instanceof Error ? err : new Error(String(err)))
  }
  const retryError = retryErrors[0]
  if (retryError) {
    callbacks.onError(
      new Error(`${retryError.message}（注：已自动关闭思考重试一次仍失败。）`),
    )
  } else if (retryContentChars > 0 && retryDoneFired) {
    // 重试成功产出正文——透传 onDone（onToken 已实时转发）。
    callbacks.onDone()
  } else {
    // 重试未报错但也没有产出正文（空流/静默失败）——转发原始错误，
    // 避免用户看到“成功”却无内容。
    callbacks.onError(capturedReasoningOnly[0])
  }
}

export interface StreamChatFailoverOptions {
  /**
   * When the HTTP endpoint probe confirms the endpoint is unreachable,
   * retry once via the Claude Code CLI transport. Off by default: switching
   * models changes cost/output and must be user-opt-in.
   */
  failoverEnabled?: boolean
}

/**
 * streamChat with an opt-in single-shot failover to the Claude Code CLI when
 * the primary HTTP endpoint is confirmed unreachable by the transport probe.
 *
 * Signature is a drop-in superset of {@link streamChat}: callers can switch
 * to this helper without changing any argument. Without `failoverEnabled`
 * (the default) it behaves exactly like streamChat.
 *
 * Failover requires: the error is an endpoint-unreachable terminal error,
 * the current provider is not already claude-code, and the local
 * `claude` CLI is detected. The switch is announced via
 * `callbacks.onStatus` so the UI can surface it — never silent.
 *
 * @public Tested via unit specs and wired via `config.claudeCliFailoverEnabled`.
 */
export async function streamChatWithFailover(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
  options?: StreamChatFailoverOptions,
): Promise<void> {
  const failoverEnabled = options?.failoverEnabled ?? config.claudeCliFailoverEnabled ?? false
  // Captured in an array: TS flow analysis ignores closure assignments to
  // let bindings, which would wrongly narrow them to null at the read site.
  const capturedUnreachable: Error[] = []
  const firstPassCallbacks: StreamCallbacks = {
    ...callbacks,
    onError: (error) => {
      // Hold endpoint-unreachable errors instead of forwarding: the failover
      // decision below needs them. Everything else forwards immediately.
      if (isEndpointUnreachableError(error) && capturedUnreachable.length === 0) {
        capturedUnreachable.push(error)
        return
      }
      callbacks.onError(error)
    },
  }
  await streamChat(config, messages, firstPassCallbacks, signal, requestOverrides)

  const unreachableError = capturedUnreachable[0]
  if (!unreachableError) return

  if (!failoverEnabled || config.provider === "claude-code") {
    callbacks.onError(unreachableError)
    return
  }

  let detected: Awaited<ReturnType<typeof detectLocalCliConfig>> = null
  try {
    detected = await detectLocalCliConfig("claude-code")
  } catch {
    detected = null
  }
  if (!detected?.installed) {
    logger.warn("llm-client", "Failover to claude-code CLI unavailable; CLI not detected", {
      provider: config.provider,
      model: config.model,
    })
    callbacks.onError(
      new Error(
        `${unreachableError.message}（已开启"自动切换 Claude 重试"，但未检测到可用的 claude 命令行。` +
        `请在设置中确认 claude 命令已安装后重试，或直接切换模型。）`,
      ),
    )
    return
  }

  logger.warn("llm-client", "Primary endpoint unreachable; failing over to claude-code CLI", {
    fromProvider: config.provider,
    toProvider: "claude-code",
    model: config.model,
  })
  callbacks.onStatus?.("主接口不可达，已自动切换到 Claude 主模型重试")
  const capturedFailover: Error[] = []
  try {
    await streamChat(
      { ...config, provider: "claude-code" },
      messages,
      { ...callbacks, onError: (error) => { capturedFailover.push(error) } },
      signal,
      requestOverrides,
    )
  } catch (err) {
    capturedFailover.push(err instanceof Error ? err : new Error(String(err)))
  }
  const failoverError = capturedFailover[0]
  if (failoverError) {
    callbacks.onError(
      new Error(`${failoverError.message}（注：主接口已探测确认不可达，以上为切换 Claude 主模型重试后的结果。）`),
    )
  }
}

interface HttpResilienceContext {
  runtimeConfig: LlmConfig; providerConfig: ReturnType<typeof defaultRegistry.getProviderConfig>
  messages: import("./llm-providers").ChatMessage[]; promptLimitTokens?: number; timeoutMs: number
  signal?: AbortSignal; combinedSignal?: AbortSignal; isTimeoutFired: () => boolean
  capacityLimit?: number; slotHandle: SlotHandle
  buildRequestInit: (nextMessages: import("./llm-providers").ChatMessage[]) => RequestInit
  sendRequest: (requestInit: RequestInit) => Promise<Response>; callbacks: StreamCallbacks; onError: (error: Error) => void
}

function classifyResilienceCatch(
  err: unknown,
  ctx: HttpResilienceContext,
  timeoutError: () => Error,
): { overflowError: Error; errorDetail: string; syntheticResponse: Response } | null {
  if (ctx.signal?.aborted || (ctx.combinedSignal?.aborted && !ctx.isTimeoutFired())) {
    ctx.onError(makeRequestCancelledError())
    return null
  }
  if (err instanceof Error && err.name === "AbortError") {
    ctx.onError(ctx.isTimeoutFired() ? timeoutError() : makeRequestCancelledError())
    return null
  }
  if (isFetchNetworkError(err)) {
    ctx.onError(
      ctx.isTimeoutFired()
        ? timeoutError()
        : new Error(`网络连接中断，请检查网络、代理或接口地址后重试。接口地址：${redactEndpointUrl(ctx.providerConfig.url)}`),
    )
    return null
  }
  const normalizedErr = err instanceof Error ? err : new Error(String(err))
  if (!isPromptOverflowOrOomError(normalizedErr)) {
    ctx.onError(normalizedErr)
    return null
  }
  return {
    overflowError: normalizedErr,
    errorDetail: normalizedErr.message,
    syntheticResponse: new Response(normalizedErr.message, { status: 500 }),
  }
}

function buildPromptBackoffAttempt(
  ctx: HttpResilienceContext,
  activeMessages: import("./llm-providers").ChatMessage[],
  requestInit: RequestInit,
  basePromptTokens: number,
  backoffAttempt: number,
  currentLimit: { inputLength: number; maxLength: number } | null,
): { nextMessages: import("./llm-providers").ChatMessage[]; nextInit: RequestInit; promptLimitTokens: number } | null {
  const activeTokens = estimateChatMessagesTokens(activeMessages)
  const runtimeFloor = basePromptTokens <= 1024 ? Math.max(64, Math.floor(basePromptTokens * 0.25)) : undefined
  const scheduled = computePromptLimitBackoff(basePromptTokens, backoffAttempt, runtimeFloor)
  const backoff =
    activeTokens > 0 && scheduled.prompt_limit_tokens >= activeTokens
      ? computePromptLimitBackoff(activeTokens, 1, activeTokens <= 1024 ? Math.max(64, Math.floor(activeTokens * 0.25)) : runtimeFloor)
      : scheduled
  const nextMessages = currentLimit
    ? trimChatMessagesToBudget(activeMessages, Math.max(1, Math.floor(currentLimit.maxLength * 0.85 * Math.pow(0.75, backoffAttempt - 1))))
    : trimChatMessagesToTokenBudget(activeMessages, backoff.prompt_limit_tokens)
  const learnedCap = currentLimit
    ? Math.min(backoff.prompt_limit_tokens, Math.max(1, estimateChatMessagesTokens(nextMessages)))
    : backoff.prompt_limit_tokens
  defaultModelHealthRegistry.recordOomPromptLimit(ctx.runtimeConfig.provider, ctx.runtimeConfig.model, learnedCap)
  const nextInit = ctx.buildRequestInit(nextMessages)
  if (nextInit.body === requestInit.body) return null
  logger.warn("llm-client", "Prompt overflow/OOM backoff retry", {
    provider: ctx.runtimeConfig.provider,
    model: ctx.runtimeConfig.model,
    attempt: backoffAttempt,
    maxAttempts: DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS,
    promptLimitTokens: backoff.prompt_limit_tokens,
  })
  if (!currentLimit) {
    ctx.callbacks.onStatus?.(`上下文超限或显存不足，已自动收缩输入至 prompt_limit_tokens=${backoff.prompt_limit_tokens} 重试（第 ${backoffAttempt}/${DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS} 次）`)
  }
  return { nextMessages, nextInit, promptLimitTokens: backoff.prompt_limit_tokens }
}

function tryApplyReasoningEffortFallback(
  ctx: HttpResilienceContext,
  requestInit: RequestInit,
  status: number,
  errorDetail: string,
  caughtOverflowError: Error | null,
  attempts: number,
): RequestInit | null {
  if (caughtOverflowError || attempts >= 2) return null
  const effortFallback = tryBuildUnsupportedReasoningEffortFallbackBody(requestInit.body, status, errorDetail)
  if (!effortFallback) return null
  logger.warn("llm-client", "Unsupported reasoning_effort fallback retry", {
    provider: ctx.runtimeConfig.provider, model: ctx.runtimeConfig.model, action: effortFallback.action,
    fromEffort: effortFallback.fromEffort, ...(effortFallback.nextEffort ? { nextEffort: effortFallback.nextEffort } : {}),
  })
  ctx.callbacks.onStatus?.(formatReasoningEffortFallbackStatus(effortFallback))
  return { ...requestInit, body: effortFallback.nextBody }
}

function isAzureDeploymentNotFound(ctx: HttpResilienceContext, status: number, caughtOverflowError: Error | null): boolean {
  const { provider, customEndpoint } = ctx.runtimeConfig
  return !caughtOverflowError && status === 404 && (provider === "azure" || (provider === "custom" && isAzureOpenAiEndpoint(customEndpoint)))
}

async function executeHttpRequestWithResilience(ctx: HttpResilienceContext): Promise<Response | null> {
  const rawEst = estimateChatMessagesTokens(ctx.messages)
  let activeMessages =
    ctx.promptLimitTokens && ctx.promptLimitTokens > 0 && rawEst > ctx.promptLimitTokens
      ? trimChatMessagesToTokenBudget(ctx.messages, ctx.promptLimitTokens)
      : ctx.messages
  let requestInit = ctx.buildRequestInit(activeMessages)
  const est = activeMessages === ctx.messages ? rawEst : estimateChatMessagesTokens(activeMessages)
  const basePromptTokens =
    ctx.promptLimitTokens && ctx.promptLimitTokens > 0
      ? Math.min(ctx.promptLimitTokens, est > 0 ? est : ctx.promptLimitTokens)
      : est > 0
        ? est
        : ctx.runtimeConfig.maxContextSize
  const timeoutError = () =>
    new Error(`Request timed out after ${Math.round(ctx.timeoutMs / 60000)} min. Try a faster model or a smaller context.`)
  let backoffAttempt = 0
  let reasoningEffortFallbackAttempts = 0
  let lastInputLimit: { inputLength: number; maxLength: number } | null = null
  let lastPromptLimit: number | undefined

  while (true) {
    let response: Response
    let errorDetail = ""
    let caughtOverflowError: Error | null = null
    try {
      response = await ctx.sendRequest(requestInit)
      if (response.ok) return response
      errorDetail = await readResponseErrorDetail(response)
    } catch (err) {
      const recovered = classifyResilienceCatch(err, ctx, timeoutError)
      if (!recovered) return null
      caughtOverflowError = recovered.overflowError
      errorDetail = recovered.errorDetail
      response = recovered.syntheticResponse
    }

    const currentLimit = parseInputLengthLimit(errorDetail)
    if (currentLimit) lastInputLimit = currentLimit
    const overflowOrOom =
      currentLimit !== null ||
      caughtOverflowError !== null ||
      isPromptOverflowOrOomError({ status: response.status, detail: errorDetail })

    if (overflowOrOom && backoffAttempt < DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS) {
      backoffAttempt += 1
      const retry = buildPromptBackoffAttempt(ctx, activeMessages, requestInit, basePromptTokens, backoffAttempt, currentLimit)
      if (retry) {
        lastPromptLimit = retry.promptLimitTokens
        activeMessages = retry.nextMessages
        requestInit = retry.nextInit
        continue
      }
    }

    const nextInit = tryApplyReasoningEffortFallback(ctx, requestInit, response.status, errorDetail, caughtOverflowError, reasoningEffortFallbackAttempts)
    if (nextInit) { reasoningEffortFallbackAttempts += 1; requestInit = nextInit; continue }

    if (lastInputLimit) { ctx.onError(new Error(inputLengthLimitMessage(lastInputLimit))); return null }
    if (backoffAttempt > 0 && lastPromptLimit !== undefined) {
      ctx.onError(new Error(`${errorDetail}（已尝试按 prompt_limit_tokens=${lastPromptLimit} 收缩上下文重试仍失败）`))
      return null
    }
    if (isAzureDeploymentNotFound(ctx, response.status, caughtOverflowError)) {
      ctx.onError(new Error(`${errorDetail}。Azure OpenAI 返回 404 通常表示部署名称不正确。请确认模型栏填写的是 Azure deployment name，而不是模型 SKU；接口地址填写 https://<resource>.openai.azure.com 或包含 /openai/deployments/<deployment-name> 的地址。`))
      return null
    }
    if (!caughtOverflowError && shouldRetryWithBrowserFetch(errorDetail) && typeof globalThis.fetch === "function") {
      return await fetchWithBrowserFallback(
        {
          url: ctx.providerConfig.url,
          capacityLimit: ctx.capacityLimit,
          signal: ctx.signal,
          combinedSignal: ctx.combinedSignal,
          slotHandle: ctx.slotHandle,
          onError: ctx.onError,
          makeRequestCancelledError,
        },
        requestInit,
      )
    }
    ctx.onError(new Error(errorDetail))
    return null
  }
}

async function reportStreamSetupError(
  onError: (error: Error) => void,
  recordMetric: () => Promise<void>,
  err: unknown,
): Promise<void> {
  onError(err instanceof Error ? err : new Error(String(err)))
  await recordMetric()
}

function wrapCliTelemetryCallbacks(
  callbacks: StreamCallbacks,
  onError: (error: Error) => void,
  onFirstResponse: () => void,
  onUsageUpdate: (usage: { input: number; output: number; cachedInput?: number; cacheWriteInput?: number }) => void,
): StreamCallbacks {
  return {
    ...callbacks,
    onToken: (token) => {
      if (token.length > 0) onFirstResponse()
      callbacks.onToken(token)
    },
    onThinkingDelta: callbacks.onThinkingDelta
      ? (delta) => {
          onFirstResponse()
          callbacks.onThinkingDelta?.(delta)
        }
      : undefined,
    onUsage: (usage) => {
      onUsageUpdate(usage)
      callbacks.onUsage?.(usage)
    },
    onError,
  }
}

interface HttpSseReadContext {
  reader: ReadableStreamDefaultReader<Uint8Array>
  decoder: TextDecoder
  providerConfig: ReturnType<typeof defaultRegistry.getProviderConfig>
  callbacks: StreamCallbacks
  resetStreamIdleTimer: () => void
  onTokenEmit: (text: string) => void
  recordUsage: (usage: StreamUsage | null | undefined) => void
  onError: (error: Error) => void
  onDone: () => void
  signal?: AbortSignal
  combinedSignal?: AbortSignal
  isTimeoutFired: () => boolean
}

async function readHttpSseStream(ctx: HttpSseReadContext): Promise<void> {
  let contentCharsEmitted = 0
  let reasoningCharsObserved = 0
  const result = await readSseByteStream({
    reader: ctx.reader,
    decoder: ctx.decoder,
    onChunk: ctx.resetStreamIdleTimer,
    onBadJson: (error) => {
      logger.warn("LlmClient", "failed to parse SSE data payload", {
        error: error instanceof Error ? error.message : String(error),
      })
    },
    onCancelError: (error) => {
      logger.warn("LlmClient", "failed to cancel SSE reader after stream error", {
        error: error instanceof Error ? error.message : String(error),
      })
    },
    onData: (trimmed, preParsed) => {
      let emitted = false
      const reasoningParts = extractReasoningTextFromParsed(preParsed)
      reasoningCharsObserved += countReasoningCharsFromExtracted(trimmed, reasoningParts)
      if (reasoningParts.length > 0) emitted = true
      for (const part of reasoningParts) ctx.callbacks.onReasoningToken?.(part)
      const token = ctx.providerConfig.parseStream(trimmed, preParsed)
      if (token !== null) {
        if (token.length > 0) emitted = true
        contentCharsEmitted += token.length
        ctx.onTokenEmit(token)
      }
      ctx.recordUsage(ctx.providerConfig.extractUsage?.(trimmed, preParsed))
      const toolDeltas = ctx.providerConfig.parseToolDelta?.(trimmed, preParsed)
      if (toolDeltas && toolDeltas.length > 0) {
        emitted = true
        for (const delta of toolDeltas) ctx.callbacks.onToolCallDelta?.(delta)
      }
      const thinkingDeltas = ctx.providerConfig.parseThinkingDelta?.(trimmed, preParsed)
      if (thinkingDeltas && thinkingDeltas.length > 0) {
        emitted = true
        for (const delta of thinkingDeltas) ctx.callbacks.onThinkingDelta?.(delta)
      }
      return emitted
    },
  })
  if (result.kind === "stream_error") { ctx.onError(result.error); return }
  // LL-2: 流收尾与取消竞争——signal 已中止（且非超时）时仍属取消，不报成功。
  if (ctx.signal?.aborted || (ctx.combinedSignal?.aborted && !ctx.isTimeoutFired())) {
    ctx.onError(makeRequestCancelledError()); return
  }
  const endParseErr = getSseStreamEndError(result.tracker, result.hasMeaningfulOutput)
  if (endParseErr) { ctx.onError(endParseErr); return }
  if (contentCharsEmitted === 0 && reasoningCharsObserved > 0) {
    ctx.onError(new Error(
      `模型只输出了 ${reasoningCharsObserved.toLocaleString()} 字符的思考内容，但没有输出正文。` +
      `这通常表示接口触发了思考 token 上限、模型没有从思考阶段切换到正式回答，或当前兼容接口的流式输出不完整。` +
      `请缩短输入、提高 max_tokens，或在设置里切换其他模型后重试。`,
    ))
    return
  }
  ctx.onDone()
}

function createStreamTelemetryTracker(
  resolvedLocal: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  wireOverrides: RequestOverrides | undefined,
  requestOverrides: ResilientRequestOverrides | undefined,
) {
  const metricsStart = Date.now()
  let metricsErrorKind: string | undefined
  let metricsInputTokens = 0
  let metricsOutputTokens = 0
  let metricsCachedInputTokens: number | undefined
  let metricsCacheWriteInputTokens: number | undefined
  let metricsFirstResponseAt: number | undefined

  const cachePrefixPromise: Promise<{ prefixFingerprint?: string; prefixEstimatedTokens?: number }> =
    Promise.resolve()
      .then(() => buildLlmRequestPrefixDescriptor(resolvedLocal, messages, wireOverrides))
      .catch((err) => {
        logger.warn("llm-client", "failed to build request prefix descriptor (non-fatal)", {
          error: err instanceof Error ? err.message : String(err),
        })
        return {}
      })

  const markFirstResponse = () => {
    if (metricsFirstResponseAt === undefined) metricsFirstResponseAt = Date.now()
  }

  const updateUsage = (usage: StreamUsage | null | undefined) => {
    if (!usage) return
    if (usage.input > 0) metricsInputTokens = usage.input
    if (usage.output > 0) metricsOutputTokens = usage.output
    if (typeof usage.cachedInput === "number" && Number.isFinite(usage.cachedInput) && usage.cachedInput >= 0) {
      metricsCachedInputTokens =
        metricsCachedInputTokens === undefined ? usage.cachedInput : Math.max(metricsCachedInputTokens, usage.cachedInput)
    }
    if (typeof usage.cacheWriteInput === "number" && Number.isFinite(usage.cacheWriteInput) && usage.cacheWriteInput > 0) {
      metricsCacheWriteInputTokens =
        metricsCacheWriteInputTokens === undefined
          ? usage.cacheWriteInput
          : Math.max(metricsCacheWriteInputTokens, usage.cacheWriteInput)
    }
  }

  const recordMetric = async (): Promise<void> => {
    const finishedAt = Date.now()
    const cachePrefix = await cachePrefixPromise
    let cacheDiagnostics: import("./llm-metrics").LlmCacheDiagnostics | undefined
    try {
      const trace = buildLlmRequestCacheTrace({
        config: resolvedLocal,
        ...(requestOverrides?.traceRunId ? { traceRunId: requestOverrides.traceRunId } : {}),
        ...(requestOverrides ? { overrides: requestOverrides } : {}),
        ...cachePrefix,
        startedAt: metricsStart,
        finishedAt,
        ...(metricsFirstResponseAt !== undefined ? { firstResponseAt: metricsFirstResponseAt } : {}),
        usage: {
          ...(metricsInputTokens > 0 ? { inputTokens: metricsInputTokens } : {}),
          ...(metricsOutputTokens > 0 ? { outputTokens: metricsOutputTokens } : {}),
          ...(metricsCachedInputTokens !== undefined ? { cachedInputTokens: metricsCachedInputTokens } : {}),
          ...(metricsCacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: metricsCacheWriteInputTokens } : {}),
        },
        status: metricsErrorKind === undefined
          ? "success"
          : metricsErrorKind === "abort"
            ? "cancelled"
            : metricsErrorKind === "network"
              || metricsErrorKind === "offline"
              || metricsErrorKind === "endpoint_unreachable"
              || metricsErrorKind === "timeout"
              || metricsErrorKind === "header_timeout"
              || metricsErrorKind === "stream_idle"
              ? "network_error"
              : "error",
      })
      const stored = llmRequestTraceCollector.record(trace)
      for (const listener of [...llmRequestTraceListeners]) {
        try {
          listener(copyLlmRequestCacheTrace(stored))
        } catch (err) {
          logger.warn("llm-client", "trace listener threw (isolated)", {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      cacheDiagnostics = {
        ...(stored.prefixFingerprint ? { prefixFingerprint: stored.prefixFingerprint } : {}),
        ...(stored.prefixEstimatedTokens !== undefined ? { prefixEstimatedTokens: stored.prefixEstimatedTokens } : {}),
        ...(stored.firstResponseMs !== undefined ? { firstResponseMs: stored.firstResponseMs } : {}),
        ...(stored.startGapMs !== undefined ? { startGapMs: stored.startGapMs } : {}),
        ...(stored.idleGapMs !== undefined ? { idleGapMs: stored.idleGapMs } : {}),
      }
      if (Object.keys(cacheDiagnostics).length === 0) cacheDiagnostics = undefined
    } catch (err) {
      logger.warn("llm-client", "failed to build request cache trace", {
        error: err instanceof Error ? err.message : String(err),
      })
      cacheDiagnostics = undefined
    }

    collectLLMMetric({
      ts: new Date().toISOString(),
      model: resolvedLocal.model,
      provider: resolvedLocal.provider,
      durationMs: Math.max(0, finishedAt - metricsStart),
      success: metricsErrorKind === undefined,
      errorKind: metricsErrorKind,
      ...(requestOverrides?.traceRunId ? { traceId: requestOverrides.traceRunId } : {}),
      ...(metricsInputTokens > 0 || metricsOutputTokens > 0
        ? { inputTokens: metricsInputTokens, outputTokens: metricsOutputTokens }
        : {}),
      ...(metricsCachedInputTokens !== undefined ? { cachedInputTokens: metricsCachedInputTokens } : {}),
      ...(metricsCacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: metricsCacheWriteInputTokens } : {}),
      ...(cacheDiagnostics ? { cache: cacheDiagnostics } : {}),
    })
  }

  return {
    markFirstResponse,
    updateUsage,
    setErrorKind: (kind: string) => { metricsErrorKind = kind },
    recordMetric,
  }
}

function createTotalTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number) {
  let combinedSignal = signal
  let timeoutController: AbortController | undefined
  let timeoutFired = false
  let onSignalAbort: (() => void) | undefined
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  if (typeof AbortSignal.timeout === "function") {
    timeoutController = new AbortController()
    timeoutId = setTimeout(() => {
      timeoutFired = true
      timeoutController?.abort()
    }, timeoutMs)
    if (signal) {
      onSignalAbort = () => {
        /* v8 ignore next */
        if (timeoutId !== undefined) clearTimeout(timeoutId)
        timeoutController?.abort()
      }
      if (signal.aborted) onSignalAbort()
      else signal.addEventListener("abort", onSignalAbort)
    }
    combinedSignal = timeoutController.signal
  }

  return {
    combinedSignal,
    isTimeoutFired: () => timeoutFired,
    cleanup: () => {
      if (onSignalAbort && signal) signal.removeEventListener("abort", onSignalAbort)
      if (timeoutId !== undefined) clearTimeout(timeoutId)
    },
  }
}

function reportHttpStreamReadFailure(opts: {
  err: unknown
  streamIdleFired: boolean
  streamIdleMs: number
  timeoutFired: boolean
  timeoutMs: number
  signal?: AbortSignal
  onError: (error: Error) => void
}): void {
  const { err, streamIdleFired, streamIdleMs, timeoutFired, timeoutMs, signal, onError } = opts
  if (streamIdleFired) {
    onError(
      makeNamedError(
        STREAM_IDLE_ERROR_NAME,
        `模型输出停滞超过 ${Math.round(streamIdleMs / 1000)} 秒，已中止本次请求。` +
        `请重试；若反复出现，请检查代理稳定性或更换更快的模型/接口。`,
      ),
    )
    return
  }
  if (timeoutFired) {
    onError(new Error(`Request timed out after ${Math.round(timeoutMs / 60000)} min. Try a faster model or a smaller context.`))
    return
  }
  if (err instanceof Error && (err.name === "AbortError" || signal?.aborted)) {
    onError(makeRequestCancelledError())
    return
  }
  if (isFetchNetworkError(err)) {
    onError(new Error("Connection lost during streaming. Try again."))
    return
  }
  onError(err instanceof Error ? err : new Error(String(err)))
}

async function streamChatHeld(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
): Promise<void> {
  const wireOverrides = stripResilienceOverrides(requestOverrides)
  const resolvedLocal = await resolveRuntimeLocalCliConfig(config)
  const telemetry = createStreamTelemetryTracker(resolvedLocal, messages, wireOverrides, requestOverrides)
  const { onToken, onDone } = callbacks
  const onError = (error: Error) => {
    telemetry.setErrorKind(classifyLlmError(error))
    callbacks.onError(error)
  }
  const decoder = new TextDecoder()

  const effectiveProvider = resolveProviderOverride(resolvedLocal)
  const runtimeConfig: LlmConfig = effectiveProvider === resolvedLocal.provider
    ? resolvedLocal
    : { ...resolvedLocal, provider: effectiveProvider }

  const providerReg = defaultRegistry.get(runtimeConfig.provider)
  if (providerReg?.streamSubprocess) {
    const wrappedCallbacks = wrapCliTelemetryCallbacks(callbacks, onError, telemetry.markFirstResponse, telemetry.updateUsage)
    try {
      return await providerReg.streamSubprocess(runtimeConfig, messages, wrappedCallbacks, signal, wireOverrides, streamChat)
    } finally {
      await telemetry.recordMetric()
    }
  }

  let mutableRuntimeConfig = runtimeConfig
  if (providerReg?.prepareRuntimeConfig) {
    try {
      mutableRuntimeConfig = await providerReg.prepareRuntimeConfig(mutableRuntimeConfig)
    } catch (err) {
      return await reportStreamSetupError(onError, telemetry.recordMetric, err)
    }
  }
  const providerConfig = defaultRegistry.getProviderConfig(mutableRuntimeConfig)
  const httpTimeouts = resolveHttpTimeouts(mutableRuntimeConfig)
  const capacityLimit = clampMaxConcurrency(mutableRuntimeConfig.maxConcurrency)
  let streamIdleFired = false
  const streamIdleController = new AbortController()
  const armStreamIdleTimer = (): ReturnType<typeof setTimeout> =>
    setTimeout(() => { streamIdleFired = true; streamIdleController.abort() }, httpTimeouts.streamIdleMs)
  let streamIdleTimer: ReturnType<typeof setTimeout> | undefined

  const timeoutMs = DEFAULT_LLM_REQUEST_TIMEOUT_MS
  const timeoutGuard = createTotalTimeoutSignal(signal, timeoutMs)
  const slotHandle: SlotHandle = { release: null }

  try {
    const buildRequestInit = (nextMessages: import("./llm-providers").ChatMessage[]): RequestInit => {
      const payload = providerConfig.buildBody(nextMessages, wireOverrides)
      const headers = providerConfig.buildHeaders ? providerConfig.buildHeaders(payload, wireOverrides) : providerConfig.headers
      return { method: "POST", headers, body: JSON.stringify(payload), signal: timeoutGuard.combinedSignal }
    }
    const sendRequest = (requestInit: RequestInit): Promise<Response> =>
      sendRequestWithRetries(
        {
          url: providerConfig.url, capacityLimit, signal, combinedSignal: timeoutGuard.combinedSignal,
          timeoutFired: timeoutGuard.isTimeoutFired, streamIdleSignal: streamIdleController.signal,
          httpTimeouts, slotHandle, capacityRetryDelaysMs: CAPACITY_RETRY_DELAYS_MS,
          networkRetryDelaysMs: NETWORK_RETRY_DELAYS_MS, headerTimeoutErrorName: HEADER_TIMEOUT_ERROR_NAME,
          isCapacityLimitResponse, combineAbortSignals, waitForRetry, makeRequestCancelledError,
          makeNamedError, createUnreachableError: (msg) => new EndpointUnreachableError(msg),
        },
        requestInit,
      )

    const response = await executeHttpRequestWithResilience({
      runtimeConfig: mutableRuntimeConfig, providerConfig, messages,
      promptLimitTokens: resolveEffectivePromptLimit(mutableRuntimeConfig.provider, mutableRuntimeConfig.model, requestOverrides?.promptLimitTokens),
      timeoutMs, signal, combinedSignal: timeoutGuard.combinedSignal, isTimeoutFired: timeoutGuard.isTimeoutFired,
      capacityLimit, slotHandle, buildRequestInit, sendRequest, callbacks, onError,
    })
    if (!response) return
    if (!response.body) { onError(new Error("Response body is null")); return }

    const reader = response.body.getReader()
    streamIdleTimer = armStreamIdleTimer()
    const resetStreamIdleTimer = () => {
      if (streamIdleTimer !== undefined) clearTimeout(streamIdleTimer)
      streamIdleTimer = armStreamIdleTimer()
    }
    const onTokenEmit = (text: string) => { telemetry.markFirstResponse(); onToken(text) }
    const recordUsage = (usage: StreamUsage | null | undefined) => {
      if (!usage) return
      telemetry.updateUsage(usage)
      callbacks.onUsage?.(usage)
    }

    try {
      await readHttpSseStream({
        reader, decoder, providerConfig, callbacks, resetStreamIdleTimer, onTokenEmit, recordUsage,
        onError, onDone, signal, combinedSignal: timeoutGuard.combinedSignal, isTimeoutFired: timeoutGuard.isTimeoutFired,
      })
    } catch (err) {
      reportHttpStreamReadFailure({
        err, streamIdleFired, streamIdleMs: httpTimeouts.streamIdleMs,
        timeoutFired: timeoutGuard.isTimeoutFired(), timeoutMs, signal, onError,
      })
    } finally {
      reader.releaseLock()
    }
  } finally {
    releaseSlotHandle(slotHandle)
    if (streamIdleTimer !== undefined) clearTimeout(streamIdleTimer)
    timeoutGuard.cleanup()
    await telemetry.recordMetric()
  }
}
