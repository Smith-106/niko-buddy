// Copyright (c) 2024 Niko-hub contributors. MIT License.

import { logger, toErrorMessage } from "@/lib/utils"

// 按端点控流的并发槽分配与排队调度（支持 AbortSignal 退出清理与幂等释放）。

const MAX_TRACKED_PEAK_ENDPOINTS = 64
const endpointInFlight = new Map<string, number>()
const endpointWaiters = new Map<string, Array<() => void>>()
const endpointPeakQueueDepth = new Map<string, number>()
let totalSlotsAcquired = 0
let totalSlotsAborted = 0

/** 归一端点键为 `origin + pathname`（去 query/hash/userinfo），防含动态查询串的 URL 无限扩张诊断 Map。 */
function normalizeEndpointSlotKey(endpoint: string): string {
  const trimmed = endpoint.trim()
  if (!trimmed) return "unknown"
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/, "")
    return pathname ? `${parsed.origin}${pathname}` : parsed.origin
  } catch (err) {
    logger.warn("LlmEndpointSlot", "normalizeEndpointSlotKey fallback for non-URL key", {
      error: toErrorMessage(err),
    })
    return trimmed.split(/[?#]/, 1)[0] || trimmed
  }
}

function recordEndpointPeakQueueDepth(key: string, depth: number): void {
  const prevPeak = endpointPeakQueueDepth.get(key) ?? 0
  if (depth <= prevPeak) return
  if (endpointPeakQueueDepth.has(key)) {
    endpointPeakQueueDepth.delete(key)
  } else if (endpointPeakQueueDepth.size >= MAX_TRACKED_PEAK_ENDPOINTS) {
    const oldest = endpointPeakQueueDepth.keys().next().value
    if (oldest !== undefined) endpointPeakQueueDepth.delete(oldest)
  }
  endpointPeakQueueDepth.set(key, depth)
}

export interface EndpointSlotDiagnosticsEntry {
  endpoint: string
  inFlight: number
  queued: number
  peakQueued: number
}

export interface EndpointSlotDiagnosticsSnapshot {
  totalAcquired: number
  totalAborted: number
  endpoints: EndpointSlotDiagnosticsEntry[]
}

/**
 * 为指定端点申请并发执行槽；达到上限时排队等待，signal 中止时清理 waiter 并抛错。
 */
export async function acquireEndpointSlot(
  endpoint: string,
  limit: number,
  signal: AbortSignal | undefined,
  makeAbortError: () => Error,
): Promise<() => void> {
  const key = normalizeEndpointSlotKey(endpoint)
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    const current = (endpointInFlight.get(key) as number) - 1
    if (current <= 0) endpointInFlight.delete(key)
    else endpointInFlight.set(key, current)
    const queue = endpointWaiters.get(key)
    const next = queue?.shift()
    if (queue && queue.length === 0) endpointWaiters.delete(key)
    next?.()
  }
  while ((endpointInFlight.get(key) ?? 0) >= limit) {
    if (signal?.aborted) {
      totalSlotsAborted += 1
      throw makeAbortError()
    }
    await new Promise<void>((resolve, reject) => {
      const queue = endpointWaiters.get(key) ?? []
      const onAbort = (): void => {
        const idx = queue.indexOf(wake)
        if (idx >= 0) queue.splice(idx, 1)
        if (queue.length === 0) endpointWaiters.delete(key)
        totalSlotsAborted += 1
        reject(makeAbortError())
      }
      const wake = (): void => {
        signal?.removeEventListener("abort", onAbort)
        resolve()
      }
      queue.push(wake)
      endpointWaiters.set(key, queue)
      recordEndpointPeakQueueDepth(key, queue.length)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }
  totalSlotsAcquired += 1
  endpointInFlight.set(key, (endpointInFlight.get(key) ?? 0) + 1)
  return release
}

/** 读取端点并发槽实时运行态诊断快照（在途数、排队深度、历史峰值与取消计数）。 */
export function getEndpointSlotDiagnostics(): EndpointSlotDiagnosticsSnapshot {
  const keys = new Set<string>([
    ...endpointInFlight.keys(),
    ...endpointWaiters.keys(),
    ...endpointPeakQueueDepth.keys(),
  ])
  const endpoints: EndpointSlotDiagnosticsEntry[] = []
  for (const endpoint of Array.from(keys).sort()) {
    endpoints.push({
      endpoint,
      inFlight: endpointInFlight.get(endpoint) ?? 0,
      queued: endpointWaiters.get(endpoint)?.length ?? 0,
      peakQueued: endpointPeakQueueDepth.get(endpoint) ?? 0,
    })
  }
  return {
    totalAcquired: totalSlotsAcquired,
    totalAborted: totalSlotsAborted,
    endpoints,
  }
}

/** 测试用：读取指定端点的在途数与等待队列长度。 */
export function __endpointSlotStateForTest(endpoint: string): { inFlight: number; waiters: number } {
  const key = normalizeEndpointSlotKey(endpoint)
  return {
    inFlight: endpointInFlight.get(key) ?? 0,
    waiters: endpointWaiters.get(key)?.length ?? 0,
  }
}
