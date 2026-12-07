// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 统一生命周期异步刷盘协调器。
 * 供 Tauri `onCloseRequested`（异步等待）与浏览器 `pagehide`（降级兜底）
 * 复用同一组具名 flush 任务，具备并发去重、异常隔离与关窗超时保护。
 */

export type LifecycleFlushTask = () => void | Promise<void>

export interface LifecycleFlushResult {
  total: number
  settled: number
  failed: number
  timedOut: boolean
}

const DEFAULT_FLUSH_TIMEOUT_MS = 3000
const registry = new Map<string, LifecycleFlushTask>()
let inFlightPromise: Promise<LifecycleFlushResult> | null = null

/** 注册具名生命周期 flush 任务（同 `id` 覆盖）；返回精确注销函数。 */
export function registerLifecycleFlush(id: string, task: LifecycleFlushTask): () => void {
  if (!id) {
    return () => undefined
  }
  registry.set(id, task)
  return () => {
    if (registry.get(id) === task) {
      registry.delete(id)
    }
  }
}

/**
 * 执行全部已注册的生命周期 flush 任务，带并发去重与超时上限，永不抛出异常。
 */
export async function runLifecycleFlushes(
  options?: { timeoutMs?: number },
): Promise<LifecycleFlushResult> {
  if (registry.size === 0) {
    return { total: 0, settled: 0, failed: 0, timedOut: false }
  }
  if (inFlightPromise) {
    return inFlightPromise
  }

  const entries = Array.from(registry.entries())
  const total = entries.length
  const timeoutMs = Math.max(0, options?.timeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS)

  const execute = (async (): Promise<LifecycleFlushResult> => {
    let settledCount = 0
    let failedCount = 0
    let finished = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const allWork = Promise.allSettled(
      entries.map(async ([id, fn]) => {
        try {
          await fn()
          settledCount += 1
        } catch (err) {
          console.warn(`[lifecycle-flush] task "${id}" failed:`, err)
          settledCount += 1
          failedCount += 1
        }
      }),
    ).then(() => {
      finished = true
      return {
        total,
        settled: settledCount,
        failed: failedCount,
        timedOut: false,
      }
    })

    const timeoutPromise = new Promise<LifecycleFlushResult>((resolve) => {
      timer = setTimeout(() => {
        if (!finished) {
          console.warn(
            `[lifecycle-flush] timed out after ${timeoutMs}ms (${settledCount}/${total} settled, ${failedCount} failed)`,
          )
        }
        resolve({
          total,
          settled: settledCount,
          failed: failedCount,
          timedOut: !finished,
        })
      }, timeoutMs)
    })

    try {
      return await Promise.race([allWork, timeoutPromise])
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
  })()

  inFlightPromise = execute
  try {
    return await execute
  } finally {
    if (inFlightPromise === execute) {
      inFlightPromise = null
    }
  }
}

/** 清空注册表与在途态（仅测试隔离使用）。 */
export function __resetLifecycleFlushesForTest(): void {
  registry.clear()
  inFlightPromise = null
}
