// Copyright (c) 2024 Niko-hub contributors. MIT License.

// 按端点控流的并发槽分配与排队调度（支持 AbortSignal 退出清理与幂等释放）。

const endpointInFlight = new Map<string, number>()
const endpointWaiters = new Map<string, Array<() => void>>()

/**
 * 为指定端点申请并发执行槽；达到上限时排队等待，signal 中止时清理 waiter 并抛错。
 */
export async function acquireEndpointSlot(
  endpoint: string,
  limit: number,
  signal: AbortSignal | undefined,
  makeAbortError: () => Error,
): Promise<() => void> {
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    const current = (endpointInFlight.get(endpoint) as number) - 1
    if (current <= 0) endpointInFlight.delete(endpoint)
    else endpointInFlight.set(endpoint, current)
    const queue = endpointWaiters.get(endpoint)
    const next = queue?.shift()
    if (queue && queue.length === 0) endpointWaiters.delete(endpoint)
    next?.()
  }
  while ((endpointInFlight.get(endpoint) ?? 0) >= limit) {
    if (signal?.aborted) throw makeAbortError()
    await new Promise<void>((resolve, reject) => {
      const queue = endpointWaiters.get(endpoint) ?? []
      const onAbort = (): void => {
        queue.splice(queue.indexOf(wake), 1)
        if (queue.length === 0) endpointWaiters.delete(endpoint)
        reject(makeAbortError())
      }
      const wake = (): void => {
        signal?.removeEventListener("abort", onAbort)
        resolve()
      }
      queue.push(wake)
      endpointWaiters.set(endpoint, queue)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }
  endpointInFlight.set(endpoint, (endpointInFlight.get(endpoint) ?? 0) + 1)
  return release
}

/** 测试用：读取指定端点的在途数与等待队列长度。 */
export function __endpointSlotStateForTest(endpoint: string): { inFlight: number; waiters: number } {
  return {
    inFlight: endpointInFlight.get(endpoint) ?? 0,
    waiters: endpointWaiters.get(endpoint)?.length ?? 0,
  }
}
