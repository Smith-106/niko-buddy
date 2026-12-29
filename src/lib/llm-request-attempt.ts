// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { assertSafeUrl, getGuardedBrowserFetch, getHttpFetch, isFetchNetworkError } from "./tauri-fetch"
import { probeEndpointReachability } from "./endpoint-probe"
import { acquireEndpointSlot } from "./llm-endpoint-slot"
import {
  DEFAULT_ERROR_BODY_MAX_BYTES,
  DEFAULT_ERROR_BODY_TIMEOUT_MS,
  readResponseTextBounded,
} from "./llm-stream-integrity"
import { isLocalLoopbackUrl, isNetworkOffline, NETWORK_OFFLINE_ERROR_NAME } from "./network-status"
import { logger, redactLogText, toErrorMessage } from "./utils"

const MAX_RESPONSE_ERROR_BODY_CHARS = 1024
export const MAX_RETRY_AFTER_MS = 60_000
/** #158.2：未显式配置并发上限时的保守端点默认并发槽，防止六维并发+重叠流水线瞬时打爆 503。 */
export const DEFAULT_ENDPOINT_MAX_CONCURRENCY = 4

function resolveEffectiveCapacityLimit(limit: number | null | undefined): number | undefined {
  if (limit === null || limit === 0) return undefined
  if (typeof limit === "number" && Number.isFinite(limit) && limit >= 1) {
    return Math.max(1, Math.min(32, Math.floor(limit)))
  }
  return DEFAULT_ENDPOINT_MAX_CONCURRENCY
}

/**
 * 解析 `retry-after-ms`（优先，非负有限毫秒数，非法/负值安全回退）与 RFC 9110 `Retry-After` 响应头
 * （支持非负整数秒数与 HTTP-date），结果钳位至 `[0, MAX_RETRY_AFTER_MS]`；无法解析时返回 `null`。
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  retryAfterMsHeader?: string | null,
): number | null {
  if (retryAfterMsHeader) {
    const trimmedMs = retryAfterMsHeader.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmedMs)) {
      const ms = Number(trimmedMs)
      if (Number.isFinite(ms) && ms >= 0) {
        return Math.min(MAX_RETRY_AFTER_MS, Math.round(ms))
      }
    }
  }
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds) || seconds < 0) return null
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000))
  }
  const parsedDate = Date.parse(trimmed)
  if (!Number.isFinite(parsedDate)) return null
  const delta = parsedDate - nowMs
  if (delta <= 0) return 0
  return Math.min(MAX_RETRY_AFTER_MS, Math.round(delta))
}

/**
 * 等幅随机抖动退避（Equal Jitter：`[0.5 * baseMs, baseMs]`），
 * 避免多并发请求在 429/503 或瞬时断网后同拍重试造成惊群效应，同时严格不突破上界 SLA。
 */
export function computeJitteredBackoffMs(
  baseMs: number,
  randomFn: () => number = Math.random,
): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return 0
  const half = baseMs * 0.5
  const sample = Math.min(1, Math.max(0, randomFn()))
  return Math.round(half + half * sample)
}

/** Strips userinfo credentials, query string, and fragment from endpoint URLs before surfacing in errors/logs. */
export function redactEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return trimmed
  try {
    const parsed = new URL(trimmed)
    const hostPart = parsed.host
    const pathPart = parsed.pathname === "/" ? "" : parsed.pathname
    return `${parsed.protocol}//${hostPart}${pathPart}`
  } catch (err) {
    logger.warn("llm-request-attempt", "invalid endpoint URL fell back to regex redaction", {
      error: toErrorMessage(err),
    })
    return redactLogText(trimmed.split(/[?#]/)[0] ?? trimmed)
  }
}

export interface SlotHandle {
  release: (() => void) | null
}

/** 幂等释放并发槽句柄（避免重复释放或流结束前提前释放）。 */
export function releaseSlotHandle(handle: SlotHandle): void {
  const release = handle.release
  handle.release = null
  release?.()
}

export async function readResponseErrorDetail(
  response: Response,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
  let detail = `HTTP ${response.status}: ${response.statusText}`
  try {
    const rawBody = await readResponseTextBounded(response, {
      maxBytes: DEFAULT_ERROR_BODY_MAX_BYTES,
      timeoutMs: options?.timeoutMs ?? DEFAULT_ERROR_BODY_TIMEOUT_MS,
      signal: options?.signal,
    })
    if (rawBody) {
      const redacted = redactLogText(rawBody)
      const bounded = redacted.length > MAX_RESPONSE_ERROR_BODY_CHARS
        ? `${redacted.slice(0, MAX_RESPONSE_ERROR_BODY_CHARS)}…[truncated]`
        : redacted
      detail += ` — ${bounded}`
    }
  } catch (err) {
    logger.warn("llm-request-attempt", "failed to read bounded error response body", {
      status: response.status,
      error: toErrorMessage(err),
    })
  }
  return detail
}

export interface SendRequestAttemptDeps {
  url: string
  /** 端点并发槽上限：`undefined` 使用保守默认值 `DEFAULT_ENDPOINT_MAX_CONCURRENCY`；`null`/`0` 显式关闭限流。 */
  capacityLimit?: number | null
  signal?: AbortSignal
  combinedSignal?: AbortSignal
  timeoutFired: () => boolean
  streamIdleSignal: AbortSignal
  httpTimeouts: { connectTimeoutMs: number; headerTimeoutMs: number; streamIdleMs: number }
  slotHandle: SlotHandle
  capacityRetryDelaysMs: readonly number[]
  networkRetryDelaysMs: readonly number[]
  headerTimeoutErrorName: string
  isCapacityLimitResponse: (status: number, detail: string) => boolean
  combineAbortSignals: (...signals: Array<AbortSignal | undefined>) => AbortSignal | undefined
  waitForRetry: (delayMs: number, signal?: AbortSignal) => Promise<boolean>
  makeRequestCancelledError: () => Error
  makeNamedError: (name: string, message: string) => Error
  createUnreachableError: (message: string) => Error
}

/** 带重试与端点并发槽管理的 HTTP 请求发送（2xx 响应将槽位所有权移交至流读取期）。 */
export async function sendRequestWithRetries(
  deps: SendRequestAttemptDeps,
  requestInit: RequestInit,
): Promise<Response> {
  if (isNetworkOffline() && !isLocalLoopbackUrl(deps.url)) {
    throw deps.makeNamedError(
      NETWORK_OFFLINE_ERROR_NAME,
      `当前设备处于离线状态，已立即短路云端模型请求（本地写作与 Ollama 本地模型不受影响）。` +
        `请检查网络连接后再重试。接口地址：${redactEndpointUrl(deps.url)}`,
    )
  }
  const httpFetch = await getHttpFetch()
  let attempt = 0
  let probeSettled = false
  let capacityAttempt = 0
  while (true) {
    if (isNetworkOffline() && !isLocalLoopbackUrl(deps.url)) {
      throw deps.makeNamedError(
        NETWORK_OFFLINE_ERROR_NAME,
        `当前设备在重试期间进入离线状态，已立即终止云端模型请求。请恢复网络后重试。接口地址：${redactEndpointUrl(deps.url)}`,
      )
    }
    const headerDeadlineController = new AbortController()
    let headerTimeoutFired = false
    const headerTimer = setTimeout(() => {
      headerTimeoutFired = true
      headerDeadlineController.abort()
    }, deps.httpTimeouts.headerTimeoutMs)
    const attemptSignal = deps.combineAbortSignals(
      deps.signal,
      deps.combinedSignal,
      headerDeadlineController.signal,
      deps.streamIdleSignal,
    )
    const attemptInit = {
      ...requestInit,
      signal: attemptSignal,
      connectTimeout: deps.httpTimeouts.connectTimeoutMs,
    } as RequestInit
    releaseSlotHandle(deps.slotHandle)
    const effectiveCapacityLimit = resolveEffectiveCapacityLimit(deps.capacityLimit)
    const releaseRaw = effectiveCapacityLimit
      ? await acquireEndpointSlot(deps.url, effectiveCapacityLimit, deps.combinedSignal, deps.makeRequestCancelledError)
      : null
    let slotReleased = false
    const releaseAttemptSlot = () => {
      if (slotReleased) return
      slotReleased = true
      releaseRaw?.()
    }
    let transferredToStream = false
    try {
      const res = await httpFetch(deps.url, attemptInit)
      if (res.status !== 429 && res.status !== 503) {
        if (res.ok && releaseRaw) {
          deps.slotHandle.release = releaseAttemptSlot
          transferredToStream = true
        }
        return res
      }
      let detail = ""
      try {
        detail = await readResponseTextBounded(res, {
          maxBytes: DEFAULT_ERROR_BODY_MAX_BYTES,
          timeoutMs: Math.min(DEFAULT_ERROR_BODY_TIMEOUT_MS, deps.httpTimeouts.headerTimeoutMs),
          signal: attemptSignal,
        })
      } catch (err) {
        logger.warn("llm-request-attempt", "failed to read bounded 429/503 body", {
          status: res.status,
          error: toErrorMessage(err),
        })
        return res
      }
      const rebuilt = (): Response =>
        new Response(detail, { status: res.status, statusText: res.statusText, headers: res.headers })
      const baseDelay = deps.capacityRetryDelaysMs[capacityAttempt]
      if (!deps.isCapacityLimitResponse(res.status, detail) || baseDelay === undefined) return rebuilt()
      const retryAfterMs = parseRetryAfterMs(
        res.headers.get("retry-after"),
        Date.now(),
        res.headers.get("retry-after-ms"),
      )
      const delay = retryAfterMs !== null ? retryAfterMs : computeJitteredBackoffMs(baseDelay)
      capacityAttempt += 1
      clearTimeout(headerTimer)
      releaseAttemptSlot()
      const shouldRetry = await deps.waitForRetry(delay, deps.combinedSignal)
      if (!shouldRetry) return rebuilt()
      continue
    } catch (err) {
      clearTimeout(headerTimer)
      releaseAttemptSlot()
      if (deps.signal?.aborted || deps.combinedSignal?.aborted) throw err
      if (deps.timeoutFired()) throw err
      const headerTimedOut = headerTimeoutFired && !isFetchNetworkError(err)
      if (!isFetchNetworkError(err) && !headerTimedOut) throw err
      if (!probeSettled) {
        probeSettled = true
        const probe = await probeEndpointReachability(deps.url)
        if (!probe.reachable) {
          throw deps.createUnreachableError(
            `无法连接到模型接口：端点探测确认接口当前不可达（连接失败或探测超时）。` +
            `常见原因是代理服务未运行、代理地址配置错误，或接口地址本身无法访问。` +
            `请检查网络、代理地址与接口地址后再重试。接口地址：${redactEndpointUrl(deps.url)}`,
          )
        }
      }
      const retryDelay = deps.networkRetryDelaysMs[attempt]
      if (retryDelay === undefined) {
        throw headerTimedOut
          ? deps.makeNamedError(
              deps.headerTimeoutErrorName,
              `连接模型接口超过 ${Math.round(deps.httpTimeouts.headerTimeoutMs / 1000)} 秒仍无响应，快速重试约 20 秒仍未成功。` +
              `这种情况常见于代理服务挂起或网络黑洞（TCP 已连通但数据无响应）。` +
              `请检查代理服务是否正常运行、代理地址是否正确，或尝试切换直连后重试。接口地址：${redactEndpointUrl(deps.url)}`,
            )
          : new Error(
              `无法连接到模型接口：已自动快速重试约 20 秒，但仍然连接失败。` +
              `常见原因是网络不稳定、代理不可用、接口地址无法访问、服务商网关暂时中断，或本机网络环境阻断了访问。` +
              `请检查网络、代理和接口地址后再重试。接口地址：${redactEndpointUrl(deps.url)}`,
            )
      }
      attempt += 1
      const shouldContinue = await deps.waitForRetry(
        computeJitteredBackoffMs(retryDelay),
        deps.combinedSignal,
      )
      if (!shouldContinue) throw err
    } finally {
      clearTimeout(headerTimer)
      if (!transferredToStream) releaseAttemptSlot()
    }
  }
}

export interface BrowserFallbackParams {
  url: string
  /** 端点并发槽上限：`undefined` 使用保守默认值 `DEFAULT_ENDPOINT_MAX_CONCURRENCY`；`null`/`0` 显式关闭限流。 */
  capacityLimit?: number | null
  signal?: AbortSignal
  combinedSignal?: AbortSignal
  streamIdleSignal?: AbortSignal
  combineAbortSignals?: (a: AbortSignal, b: AbortSignal) => AbortSignal
  slotHandle: SlotHandle
  onError: (error: Error) => void
  makeRequestCancelledError: () => Error
}

/** 经 SSRF 白名单校验后的浏览器 fetch 回退，成功后保留并发槽至流结束，并合并空闲超时信号（BZ-08）。 */
export async function fetchWithBrowserFallback(
  params: BrowserFallbackParams,
  requestInit: RequestInit,
): Promise<Response | null> {
  try {
    assertSafeUrl(params.url)
    const guardedBrowserFetch = getGuardedBrowserFetch()
    if (!guardedBrowserFetch) return null
    releaseSlotHandle(params.slotHandle)
    const baseSignal = requestInit.signal ?? params.combinedSignal ?? params.signal
    const effectiveSignal =
      params.streamIdleSignal && baseSignal && params.combineAbortSignals
        ? params.combineAbortSignals(baseSignal, params.streamIdleSignal)
        : (baseSignal ?? params.streamIdleSignal)
    const effectiveCapacityLimit = resolveEffectiveCapacityLimit(params.capacityLimit)
    const fallbackRaw = effectiveCapacityLimit
      ? await acquireEndpointSlot(params.url, effectiveCapacityLimit, effectiveSignal, params.makeRequestCancelledError)
      : null
    let released = false
    const releaseOnce = () => {
      if (released) return
      released = true
      fallbackRaw?.()
    }
    try {
      const fallbackRes = await guardedBrowserFetch(
        params.url,
        effectiveSignal ? { ...requestInit, signal: effectiveSignal } : requestInit,
      )
      if (fallbackRes.ok) {
        if (fallbackRaw) params.slotHandle.release = releaseOnce
        return fallbackRes
      }
      releaseOnce()
      params.onError(
        new Error(
          await readResponseErrorDetail(fallbackRes, { signal: params.combinedSignal ?? params.signal }),
        ),
      )
    } catch (err) {
      releaseOnce()
      throw err
    }
  } catch (err) {
    params.onError(err instanceof Error ? err : new Error(String(err)))
  }
  return null
}
