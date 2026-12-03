// Copyright (c) 2024 Niko-hub contributors. MIT License.

import type { LlmConfig } from "@/stores/wiki-store"
import { isAzureOpenAiEndpoint } from "@/lib/azure-openai"
import { type RequestOverrides } from "./llm-providers"
import type { StreamThinkingDelta } from "./llm-stream-parsers"
import { defaultRegistry } from "./llm/provider-registry"
import { getHttpFetch, isFetchNetworkError } from "./tauri-fetch"
import { probeEndpointReachability } from "./endpoint-probe"
import { countReasoningCharsInLine, extractReasoningTextFromLine } from "./reasoning-detector"
import { isReasoningDisabled, isReasoningOnlyResponseError, withReasoningDisabled } from "./reasoning-retry"
import { resolveRuntimeLocalCliConfig } from "./local-cli-config"
import { trimChatMessagesToBudget, trimChatMessagesToTokenBudget, estimateChatMessagesTokens } from "./chat-request-budget"
import { clampHttpTimeoutMs, resolveProviderOverride } from "@/lib/llm-config/preset-resolver"
import {
  assertSalvageAllowedForGate, computePromptLimitBackoff, DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS,
  defaultModelHealthRegistry, inputLengthLimitMessage, isOutputTruncatedError, isPromptOverflowOrOomError,
  ModelHealthRegistry, parseInputLengthLimit, resetModelHealthRegistry, resolveEffectivePromptLimit,
  resolveUtilityTokenBudget, SalvageGateError, salvageTruncatedJson, stripCodeFence,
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
export { isFetchNetworkError } from "./tauri-fetch"

export interface StreamCallbacks {
  onToken: (token: string) => void
  onReasoningToken?: (token: string) => void
  onDone: () => void
  onError: (error: Error) => void
  /** Optional agent extensions (port of v3 agent chain). */
  onToolCallDelta?: (delta: { index: number; type?: string; id?: string; name?: string; arguments?: string }) => void
  /**
   * Anthropic 思考块增量（含 signature）。
   *
   * 开 thinking 后带 tool_use 的回合必须原样回传思考块，否则下一次请求 400。
   * 不接这个回调 = 拿不到 signature = 无法回放。
   */
  onThinkingDelta?: (delta: StreamThinkingDelta) => void
  onFinishReason?: (reason: string) => void
  onUsage?: (usage: { input: number; output: number; cachedInput?: number; cacheWriteInput?: number }) => void
  onUserMemoryDecision?: (decision: { memoryKey: string; action: "accept" | "reject" }) => void
  /** Optional transport status updates (e.g. failover switch notices). */
  onStatus?: (status: string) => void
}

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

async function streamViaClaudeCodeCli(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) {
  const mod = await import("./claude-cli-transport")
  return mod.streamClaudeCodeCli(config, messages, callbacks, signal, requestOverrides)
}

async function streamViaCodexCli(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) {
  const mod = await import("./codex-cli-transport")
  return mod.streamCodexCli(config, messages, callbacks, signal, requestOverrides)
}

async function streamViaAntigravityCli(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) {
  const mod = await import("./antigravity-cli-transport")
  return mod.streamAntigravityCli(config, messages, callbacks, signal, requestOverrides)
}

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
 * 按接口地址计数的并发门闸。只在 `llmConfig.maxConcurrency` 显式配置时启用，
 * 缺省完全不介入（行为与改前一致）。
 *
 * 注：名额在响应头到达时释放（不等到流结束），对流式调用是偏松的估算；
 * 这里要的是「不要一次性把账号池打穿」，不是精确带宽控制。
 */
const endpointInFlight = new Map<string, number>()
const endpointWaiters = new Map<string, Array<() => void>>()

async function acquireEndpointSlot(endpoint: string, limit: number, signal?: AbortSignal): Promise<() => void> {
  const release = (): void => {
    const current = (endpointInFlight.get(endpoint) ?? 1) - 1
    if (current <= 0) endpointInFlight.delete(endpoint)
    else endpointInFlight.set(endpoint, current)
    endpointWaiters.get(endpoint)?.shift()?.()
  }
  while ((endpointInFlight.get(endpoint) ?? 0) >= limit) {
    await new Promise<void>((resolve) => {
      const queue = endpointWaiters.get(endpoint) ?? []
      queue.push(resolve)
      endpointWaiters.set(endpoint, queue)
    })
    if (signal?.aborted) return release
  }
  endpointInFlight.set(endpoint, (endpointInFlight.get(endpoint) ?? 0) + 1)
  return release
}

/**
 * 进程内 prompt 缓存诊断环形缓冲（上限 32 条）。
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
 * 返回进程内请求缓存追踪缓冲的只读深拷贝快照（最多保留最近 32 条）。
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
  const controller = new AbortController()
  const abort = () => controller.abort()
  for (const s of activeSignals) {
    if (s.aborted) {
      controller.abort()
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

function parseLines(chunk: Uint8Array, buffer: string, decoder: TextDecoder): [string[], string] {
  const text = buffer + decoder.decode(chunk, { stream: true })
  const lines = text.split("\n")
  /* v8 ignore next */
  const remaining = lines.pop() ?? ""
  return [lines, remaining]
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
  config: Pick<LlmConfig, "maxOutputTokens">,
  requestOverrides?: ResilientRequestOverrides,
): ResilientRequestOverrides | undefined {
  const merged = mergeConfigMaxTokens(config, requestOverrides) as ResilientRequestOverrides | undefined
  if (!merged?.utilityRole) return merged
  const budgeted = resolveUtilityTokenBudget(merged.utilityRole, merged.max_tokens)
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
 */
export async function streamChatWithFailover(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: ResilientRequestOverrides,
  options?: StreamChatFailoverOptions,
): Promise<void> {
  const failoverEnabled = options?.failoverEnabled ?? false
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

  const { detectLocalCliConfig } = await import("./local-cli-config")
  let detected: Awaited<ReturnType<typeof detectLocalCliConfig>> = null
  try {
    detected = await detectLocalCliConfig("claude-code")
  } catch {
    detected = null
  }
  if (!detected?.installed) {
    callbacks.onError(
      new Error(
        `${unreachableError.message}（已开启"自动切换 Claude 重试"，但未检测到可用的 claude 命令行。` +
        `请在设置中确认 claude 命令已安装后重试，或直接切换模型。）`,
      ),
    )
    return
  }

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
  buildRequestInit: (nextMessages: import("./llm-providers").ChatMessage[]) => RequestInit
  sendRequest: (requestInit: RequestInit) => Promise<Response>; callbacks: StreamCallbacks; onError: (error: Error) => void
}

async function readResponseErrorDetail(response: Response): Promise<string> {
  let detail = `HTTP ${response.status}: ${response.statusText}`
  try { const body = await response.text(); if (body) detail += ` — ${body}` } catch { /* ignore */ }
  return detail
}

async function executeHttpRequestWithResilience(ctx: HttpResilienceContext): Promise<Response | null> {
  const rawEst = estimateChatMessagesTokens(ctx.messages)
  let activeMessages = ctx.promptLimitTokens && ctx.promptLimitTokens > 0 && rawEst > ctx.promptLimitTokens
    ? trimChatMessagesToTokenBudget(ctx.messages, ctx.promptLimitTokens)
    : ctx.messages
  let requestInit = ctx.buildRequestInit(activeMessages)
  const est = activeMessages === ctx.messages ? rawEst : estimateChatMessagesTokens(activeMessages)
  const basePromptTokens = ctx.promptLimitTokens && ctx.promptLimitTokens > 0
    ? Math.min(ctx.promptLimitTokens, est > 0 ? est : ctx.promptLimitTokens)
    : (est > 0 ? est : ctx.runtimeConfig.maxContextSize)
  const timeoutError = () => new Error(`Request timed out after ${Math.round(ctx.timeoutMs / 60000)} min. Try a faster model or a smaller context.`)
  let backoffAttempt = 0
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
      if (ctx.signal?.aborted || (ctx.combinedSignal?.aborted && !ctx.isTimeoutFired())) { ctx.onError(makeRequestCancelledError()); return null }
      if (err instanceof Error && err.name === "AbortError") { ctx.onError(ctx.isTimeoutFired() ? timeoutError() : makeRequestCancelledError()); return null }
      if (isFetchNetworkError(err)) {
        /* v8 ignore start */
        ctx.onError(ctx.isTimeoutFired() ? timeoutError() : new Error(`网络连接中断，请检查网络、代理或接口地址后重试。接口地址：${ctx.providerConfig.url}`))
        return null
        /* v8 ignore stop */
      }
      const normalizedErr = err instanceof Error ? err : new Error(String(err))
      if (!isPromptOverflowOrOomError(normalizedErr)) { ctx.onError(normalizedErr); return null }
      caughtOverflowError = normalizedErr
      errorDetail = normalizedErr.message
      response = new Response(errorDetail, { status: 500 })
    }

    const currentLimit = parseInputLengthLimit(errorDetail)
    if (currentLimit) lastInputLimit = currentLimit
    const overflowOrOom = currentLimit !== null || caughtOverflowError !== null || isPromptOverflowOrOomError({ status: response.status, detail: errorDetail })

    if (overflowOrOom && backoffAttempt < DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS) {
      backoffAttempt += 1
      const activeTokens = estimateChatMessagesTokens(activeMessages)
      const runtimeFloor = basePromptTokens <= 1024 ? Math.max(64, Math.floor(basePromptTokens * 0.25)) : undefined
      const scheduled = computePromptLimitBackoff(basePromptTokens, backoffAttempt, runtimeFloor)
      const backoff = activeTokens > 0 && scheduled.prompt_limit_tokens >= activeTokens
        ? computePromptLimitBackoff(activeTokens, 1, activeTokens <= 1024 ? Math.max(64, Math.floor(activeTokens * 0.25)) : runtimeFloor)
        : scheduled
      lastPromptLimit = backoff.prompt_limit_tokens
      const nextMessages = currentLimit
        ? trimChatMessagesToBudget(activeMessages, Math.max(1, Math.floor(currentLimit.maxLength * 0.85 * Math.pow(0.75, backoffAttempt - 1))))
        : trimChatMessagesToTokenBudget(activeMessages, backoff.prompt_limit_tokens)
      const learnedCap = currentLimit
        ? Math.min(backoff.prompt_limit_tokens, Math.max(1, estimateChatMessagesTokens(nextMessages)))
        : backoff.prompt_limit_tokens
      defaultModelHealthRegistry.recordOomPromptLimit(ctx.runtimeConfig.provider, ctx.runtimeConfig.model, learnedCap)
      const nextInit = ctx.buildRequestInit(nextMessages)
      if (nextInit.body !== requestInit.body) {
        activeMessages = nextMessages
        requestInit = nextInit
        if (!currentLimit) {
          ctx.callbacks.onStatus?.(`上下文超限或显存不足，已自动收缩输入至 prompt_limit_tokens=${backoff.prompt_limit_tokens} 重试（第 ${backoffAttempt}/${DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS} 次）`)
        }
        continue
      }
    }

    if (lastInputLimit) { ctx.onError(new Error(inputLengthLimitMessage(lastInputLimit))); return null }
    if (backoffAttempt > 0 && lastPromptLimit !== undefined) {
      ctx.onError(new Error(`${errorDetail}（已尝试按 prompt_limit_tokens=${lastPromptLimit} 收缩上下文重试仍失败）`)); return null
    }
    if (!caughtOverflowError && response.status === 404 && (ctx.runtimeConfig.provider === "azure" || (ctx.runtimeConfig.provider === "custom" && isAzureOpenAiEndpoint(ctx.runtimeConfig.customEndpoint)))) {
      ctx.onError(new Error(`${errorDetail}。Azure OpenAI 返回 404 通常表示部署名称不正确。请确认模型栏填写的是 Azure deployment name，而不是模型 SKU；接口地址填写 https://<resource>.openai.azure.com 或包含 /openai/deployments/<deployment-name> 的地址。`))
      return null
    }
    if (!caughtOverflowError && shouldRetryWithBrowserFetch(errorDetail) && typeof globalThis.fetch === "function") {
      try {
        const fallbackRes = await globalThis.fetch(ctx.providerConfig.url, requestInit)
        if (fallbackRes.ok) return fallbackRes
        ctx.onError(new Error(await readResponseErrorDetail(fallbackRes)))
      } catch (err) { ctx.onError(err instanceof Error ? err : new Error(String(err))) }
      return null
    }
    ctx.onError(new Error(errorDetail))
    return null
  }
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
  const metricsStart = Date.now()
  let metricsErrorKind: string | undefined
  let metricsInputTokens = 0
  let metricsOutputTokens = 0
  let metricsCachedInputTokens = 0
  let metricsCacheWriteInputTokens = 0
  let metricsFirstResponseAt: number | undefined

  // Prompt 缓存前缀指纹：优先取显式 cache_control 断点，无断点时对支持缓存的通道提取隐式前缀。
  // 包 try/catch：诊断不能因为哈希失败而拖垮请求。
  let cachePrefix: { prefixFingerprint?: string; prefixEstimatedTokens?: number } = {}
  try {
    cachePrefix = await buildLlmRequestPrefixDescriptor(resolvedLocal, messages, wireOverrides)
  } catch {
    cachePrefix = {}
  }

  const recordMetric = () => {
    // 缓存诊断：把 trace 的 startGapMs/idleGapMs 算出来并随 metric 落盘。
    // 这两个值区分「缓存没命中」与「缓存本就过期」，是分析命中率的必要条件。
    let cacheDiagnostics: import("./llm-metrics").LlmCacheDiagnostics | undefined
    try {
      const trace = buildLlmRequestCacheTrace({
        config: resolvedLocal,
        ...(requestOverrides?.traceRunId ? { traceRunId: requestOverrides.traceRunId } : {}),
        ...cachePrefix,
        startedAt: metricsStart,
        finishedAt: Date.now(),
        ...(metricsFirstResponseAt !== undefined ? { firstResponseAt: metricsFirstResponseAt } : {}),
        usage: {
          ...(metricsInputTokens > 0 ? { inputTokens: metricsInputTokens } : {}),
          ...(metricsOutputTokens > 0 ? { outputTokens: metricsOutputTokens } : {}),
          ...(metricsCachedInputTokens > 0 ? { cachedInputTokens: metricsCachedInputTokens } : {}),
          ...(metricsCacheWriteInputTokens > 0 ? { cacheWriteInputTokens: metricsCacheWriteInputTokens } : {}),
        },
        status: metricsErrorKind === undefined
          ? "success"
          : metricsErrorKind === "abort"
            ? "cancelled"
            : metricsErrorKind === "network"
              || metricsErrorKind === "endpoint_unreachable"
              || metricsErrorKind === "timeout"
              || metricsErrorKind === "header_timeout"
              || metricsErrorKind === "stream_idle"
              ? "network_error"
              : "error",
      })
      // record 直接返回带 gap 的记录（旧写法要 record → snapshot → 反查，
      // 按 startedAt 匹配在同毫秒并发下会取错）
      const stored = llmRequestTraceCollector.record(trace)
      for (const listener of [...llmRequestTraceListeners]) {
        try {
          listener(copyLlmRequestCacheTrace(stored))
        } catch {
          // 单个订阅监听器异常隔离，不影响其它订阅者与指标落盘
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
    } catch {
      cacheDiagnostics = undefined
    }

    collectLLMMetric({
      ts: new Date().toISOString(),
      model: resolvedLocal.model,
      provider: resolvedLocal.provider,
      durationMs: Date.now() - metricsStart,
      success: metricsErrorKind === undefined,
      errorKind: metricsErrorKind,
      ...(metricsInputTokens > 0 || metricsOutputTokens > 0
        ? { inputTokens: metricsInputTokens, outputTokens: metricsOutputTokens }
        : {}),
      // 缓存 token 保持顶层（metrics.jsonl 新旧同构）；cache.* 只放新增诊断
      ...(metricsCachedInputTokens > 0 ? { cachedInputTokens: metricsCachedInputTokens } : {}),
      ...(metricsCacheWriteInputTokens > 0 ? { cacheWriteInputTokens: metricsCacheWriteInputTokens } : {}),
      ...(cacheDiagnostics ? { cache: cacheDiagnostics } : {}),
    })
  }
  const { onToken, onDone } = callbacks
  const onError = (error: Error) => {
    metricsErrorKind = classifyLlmError(error)
    callbacks.onError(error)
  }
  const decoder = new TextDecoder()

  const effectiveProvider = resolveProviderOverride(resolvedLocal)
  const runtimeConfig: LlmConfig = effectiveProvider === resolvedLocal.provider
    ? resolvedLocal
    : { ...resolvedLocal, provider: effectiveProvider }

  if (runtimeConfig.provider === "claude-code") {
    const wrappedCallbacks = { ...callbacks, onError }
    try {
      return await streamViaClaudeCodeCli(runtimeConfig, messages, wrappedCallbacks, signal, wireOverrides)
    } finally {
      recordMetric()
    }
  }

  if (runtimeConfig.provider === "codex-cli") {
    const wrappedCallbacks = { ...callbacks, onError }
    try {
      return await streamViaCodexCli(runtimeConfig, messages, wrappedCallbacks, signal, wireOverrides)
    } finally {
      recordMetric()
    }
  }

  if (runtimeConfig.provider === "antigravity-cli") {
    const wrappedCallbacks = { ...callbacks, onError }
    try {
      return await streamViaAntigravityCli(runtimeConfig, messages, wrappedCallbacks, signal, wireOverrides)
    } finally {
      recordMetric()
    }
  }

  let mutableRuntimeConfig = runtimeConfig
  if (mutableRuntimeConfig.provider === "cursor-cli") {
    const mod = await import("./cursor-cli-proxy")
    let endpoint: string
    try {
      endpoint = await mod.ensureCursorProxyRunning(mutableRuntimeConfig)
    } catch (err) {
      // BB-0221: pre-stream setup failure must surface through onError,
      // not as a rejection — chat handlers await streamChat without try.
      callbacks.onError(err instanceof Error ? err : new Error(String(err)))
      return
    }
    mutableRuntimeConfig = mod.withCursorProxyEndpoint(mutableRuntimeConfig, endpoint)
  }
  const providerConfig = defaultRegistry.getProviderConfig(mutableRuntimeConfig)

  // Stream-idle watchdog shared by every attempt of this request: armed once
  // headers arrive, reset on each chunk, aborts the body read on a stall.
  // 三档超时取自运行时配置 (UI 可调), 缺省 = 各档硬编码默认 (零行为变更)。
  const httpTimeouts = resolveHttpTimeouts(mutableRuntimeConfig)
  // 可选并发门闸：未配置 = 完全不介入。上游账号池容量小的网关才需要开（见 DEBT-20261108-07）。
  const capacityLimit = clampMaxConcurrency(mutableRuntimeConfig.maxConcurrency)
  let streamIdleFired = false
  const streamIdleController = new AbortController()
  const armStreamIdleTimer = (): ReturnType<typeof setTimeout> =>
    setTimeout(() => {
      streamIdleFired = true
      streamIdleController.abort()
    }, httpTimeouts.streamIdleMs)
  let streamIdleTimer: ReturnType<typeof setTimeout> | undefined

  const timeoutMs = DEFAULT_LLM_REQUEST_TIMEOUT_MS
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
      if (signal.aborted) {
        onSignalAbort()
      } else {
        signal.addEventListener("abort", onSignalAbort)
      }
    }
    combinedSignal = timeoutController.signal
  }

  try {
    const buildRequestInit = (nextMessages: import("./llm-providers").ChatMessage[]): RequestInit => ({
      method: "POST",
      headers: providerConfig.headers,
      body: JSON.stringify(providerConfig.buildBody(nextMessages, wireOverrides)),
      signal: combinedSignal,
    })

    const sendRequest = async (requestInit: RequestInit): Promise<Response> => {
      const httpFetch = await getHttpFetch()
      let attempt = 0
      let probeSettled = false
      let capacityAttempt = 0
      while (true) {
        // Per-attempt header deadline: aborts the in-flight request when no
        // response headers arrive in time (proxy black hole / hung gateway).
        const headerDeadlineController = new AbortController()
        let headerTimeoutFired = false
        const headerTimer = setTimeout(() => {
          headerTimeoutFired = true
          headerDeadlineController.abort()
        }, httpTimeouts.headerTimeoutMs)
        const attemptSignal = combineAbortSignals(
          signal,
          combinedSignal,
          headerDeadlineController.signal,
          streamIdleController.signal,
        )
        const attemptInit = {
          ...requestInit,
          signal: attemptSignal,
          connectTimeout: httpTimeouts.connectTimeoutMs,
        } as RequestInit
        const releaseSlot = capacityLimit ? await acquireEndpointSlot(providerConfig.url, capacityLimit, signal) : null
        try {
          const res = await httpFetch(providerConfig.url, attemptInit)
          if (res.status !== 429 && res.status !== 503) return res
          // 读掉失败体的同时也把「上游容量不足」与「真实故障」区分开：判据不够
          // 就原样把响应交回上层，由既有错误路径如实上报。
          let detail = ""
          try {
            detail = await res.text()
          } catch {
            return res
          }
          const rebuilt = (): Response =>
            new Response(detail, { status: res.status, statusText: res.statusText, headers: res.headers })
          const delay = CAPACITY_RETRY_DELAYS_MS[capacityAttempt]
          if (!isCapacityLimitResponse(res.status, detail) || delay === undefined) return rebuilt()
          capacityAttempt += 1
          const shouldRetry = await waitForRetry(delay, combinedSignal)
          if (!shouldRetry) return rebuilt()
          continue
        } catch (err) {
          if (signal?.aborted || combinedSignal?.aborted) throw err
          /* v8 ignore next */
          if (timeoutFired) throw err
          const headerTimedOut = headerTimeoutFired && !isFetchNetworkError(err)
          if (!isFetchNetworkError(err) && !headerTimedOut) throw err
          // First failure: probe the endpoint once. Confirmed-unreachable →
          // terminal error immediately (no pointless retry waiting); reachable
          // → keep the short backoff (genuine flaps still recover).
          if (!probeSettled) {
            probeSettled = true
            const probe = await probeEndpointReachability(providerConfig.url)
            if (!probe.reachable) {
              throw new EndpointUnreachableError(
                `无法连接到模型接口：端点探测确认接口当前不可达（连接失败或探测超时）。` +
                `常见原因是代理服务未运行、代理地址配置错误，或接口地址本身无法访问。` +
                `请检查网络、代理地址与接口地址后再重试。接口地址：${providerConfig.url}`,
              )
            }
          }
          const retryDelay = NETWORK_RETRY_DELAYS_MS[attempt]
          if (retryDelay === undefined) {
            throw headerTimedOut
              ? makeNamedError(
                  HEADER_TIMEOUT_ERROR_NAME,
                  `连接模型接口超过 ${Math.round(httpTimeouts.headerTimeoutMs / 1000)} 秒仍无响应，快速重试约 20 秒仍未成功。` +
                  `这种情况常见于代理服务挂起或网络黑洞（TCP 已连通但数据无响应）。` +
                  `请检查代理服务是否正常运行、代理地址是否正确，或尝试切换直连后重试。接口地址：${providerConfig.url}`,
                )
              : new Error(
                  `无法连接到模型接口：已自动快速重试约 20 秒，但仍然连接失败。` +
                  `常见原因是网络不稳定、代理不可用、接口地址无法访问、服务商网关暂时中断，或本机网络环境阻断了访问。` +
                  `请检查网络、代理和接口地址后再重试。接口地址：${providerConfig.url}`,
                )
          }
          attempt += 1
          const shouldContinue = await waitForRetry(retryDelay, combinedSignal)
          if (!shouldContinue) throw err
        } finally {
          clearTimeout(headerTimer)
          releaseSlot?.()
        }
      }
    }

    const response = await executeHttpRequestWithResilience({
      runtimeConfig,
      providerConfig,
      messages,
      promptLimitTokens: resolveEffectivePromptLimit(runtimeConfig.provider, runtimeConfig.model, requestOverrides?.promptLimitTokens),
      timeoutMs,
      signal,
      combinedSignal,
      isTimeoutFired: () => timeoutFired,
      buildRequestInit,
      sendRequest,
      callbacks,
      onError,
    })
    if (!response) return

    if (!response.body) {
      onError(new Error("Response body is null"))
      return
    }

    const reader = response.body.getReader()
    let lineBuffer = ""

    // Arm the stream-idle watchdog: any gap > streamIdleMs
    // between chunks aborts the read (stall detection). Reset per chunk.
    streamIdleTimer = armStreamIdleTimer()
    const resetStreamIdleTimer = () => {
      if (streamIdleTimer !== undefined) clearTimeout(streamIdleTimer)
      streamIdleTimer = armStreamIdleTimer()
    }

    let contentCharsEmitted = 0
    let reasoningCharsObserved = 0
    const recordToken = (text: string) => {
      // 首 token 耗时：缓存命中时明显低于未命中，是命中判据之一
      if (metricsFirstResponseAt === undefined) metricsFirstResponseAt = Date.now()
      contentCharsEmitted += text.length
      onToken(text)
    }
    const recordReasoning = (line: string) => {
      const reasoningParts = extractReasoningTextFromLine(line)
      for (const part of reasoningParts) {
        callbacks.onReasoningToken?.(part)
      }
    }
    const recordUsage = (line: string) => {
      const usage = providerConfig.extractUsage?.(line)
      if (!usage) return
      if (usage.input > 0) metricsInputTokens = usage.input
      if (usage.output > 0) metricsOutputTokens = usage.output
      // 缓存指标可能为 0（未命中），需用 >0 判定避免把已有的非零值覆盖掉
      if (usage.cachedInput !== undefined && usage.cachedInput > 0) {
        metricsCachedInputTokens = usage.cachedInput
      }
      if (usage.cacheWriteInput !== undefined && usage.cacheWriteInput > 0) {
        metricsCacheWriteInputTokens = usage.cacheWriteInput
      }
      callbacks.onUsage?.(usage)
    }
    // 原生工具调用增量：不转发则 agent 的流式工具循环收不到任何工具意图。
    const recordToolDeltas = (line: string) => {
      const deltas = providerConfig.parseToolDelta?.(line)
      if (!deltas || deltas.length === 0) return
      for (const delta of deltas) callbacks.onToolCallDelta?.(delta)
    }
    // 思考块增量：signature 是下一轮回放的凭证，丢了就会 400
    const recordThinkingDeltas = (line: string) => {
      const deltas = providerConfig.parseThinkingDelta?.(line)
      if (!deltas || deltas.length === 0) return
      for (const delta of deltas) callbacks.onThinkingDelta?.(delta)
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        resetStreamIdleTimer()

        if (done) {
          if (lineBuffer.trim()) {
            const trimmed = lineBuffer.trim()
            reasoningCharsObserved += countReasoningCharsInLine(trimmed)
            recordReasoning(trimmed)
            const token = providerConfig.parseStream(trimmed)
            if (token !== null) recordToken(token)
            recordUsage(trimmed)
            recordToolDeltas(trimmed)
            recordThinkingDeltas(trimmed)
          }
          break
        }

        const [lines, remaining] = parseLines(value, lineBuffer, decoder)
        lineBuffer = remaining

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          reasoningCharsObserved += countReasoningCharsInLine(trimmed)
          recordReasoning(trimmed)
          const token = providerConfig.parseStream(trimmed)
          if (token !== null) recordToken(token)
          recordUsage(trimmed)
          recordToolDeltas(trimmed)
          recordThinkingDeltas(trimmed)
        }
      }

      const REASONING_DIAGNOSTIC_THRESHOLD = 200
      if (
        contentCharsEmitted === 0 &&
        reasoningCharsObserved >= REASONING_DIAGNOSTIC_THRESHOLD
      ) {
        onError(
          new Error(
            `模型只输出了 ${reasoningCharsObserved.toLocaleString()} 字符的思考内容，但没有输出正文。` +
            `这通常表示接口触发了思考 token 上限、模型没有从思考阶段切换到正式回答，或当前兼容接口的流式输出不完整。` +
            `请缩短输入、提高 max_tokens，或在设置里切换其他模型后重试。`,
          ),
        )
        return
      }

      // LL-2: 流收尾与取消竞争——signal 已中止（且非超时）时仍属取消，不报成功。
      if (signal?.aborted || (combinedSignal?.aborted && !timeoutFired)) {
        onError(makeRequestCancelledError())
        return
      }

      onDone()
    } catch (err) {
      if (streamIdleFired) {
        onError(
          makeNamedError(
            STREAM_IDLE_ERROR_NAME,
            `模型输出停滞超过 ${Math.round(httpTimeouts.streamIdleMs / 1000)} 秒，已中止本次请求。` +
            `请重试；若反复出现，请检查代理稳定性或更换更快的模型/接口。`,
          ),
        )
        return
      }
      // The retained 30-min total budget fires during streaming (headers long
      // since arrived, chunks kept resetting the idle watchdog): report the
      // timeout instead of silently treating the abort as a normal end.
      if (timeoutFired) {
        onError(new Error(`Request timed out after ${Math.round(timeoutMs / 60000)} min. Try a faster model or a smaller context.`))
        return
      }
      if (err instanceof Error && (err.name === "AbortError" || (signal?.aborted))) {
        // LL-2: 流读取期间的取消 → 可识别的取消错误，由批处理侧决定失败/回退。
        onError(makeRequestCancelledError())
        return
      }
      if (isFetchNetworkError(err)) {
        onError(new Error("Connection lost during streaming. Try again."))
        return
      }
      onError(err instanceof Error ? err : new Error(String(err)))
    } finally {
      if (streamIdleTimer !== undefined) clearTimeout(streamIdleTimer)
      reader.releaseLock()
    }
  } finally {
    if (streamIdleTimer !== undefined) clearTimeout(streamIdleTimer)
    if (onSignalAbort && signal) {
      signal.removeEventListener("abort", onSignalAbort)
    }
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId)
    }
    recordMetric()
  }
}
