// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  __resetLifecycleFlushesForTest,
  registerLifecycleFlush,
  runLifecycleFlushes,
} from "./lifecycle-flush"

describe("lifecycle-flush", () => {
  beforeEach(() => {
    __resetLifecycleFlushesForTest()
    vi.useRealTimers()
  })

  afterEach(() => {
    __resetLifecycleFlushesForTest()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("空注册表直接走 fast path，不创建定时器", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
    const result = await runLifecycleFlushes()
    expect(result).toEqual({ total: 0, settled: 0, failed: 0, timedOut: false })
    expect(setTimeoutSpy).not.toHaveBeenCalled()
  })

  it("支持同名 id 幂等替换，且旧注销函数不会误删新注册任务", async () => {
    const first = vi.fn()
    const second = vi.fn()
    const unregisterFirst = registerLifecycleFlush("dup-id", first)
    const unregisterSecond = registerLifecycleFlush("dup-id", second)

    unregisterFirst()
    const res1 = await runLifecycleFlushes()
    expect(res1).toEqual({ total: 1, settled: 1, failed: 0, timedOut: false })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)

    unregisterSecond()
    const res2 = await runLifecycleFlushes()
    expect(res2).toEqual({ total: 0, settled: 0, failed: 0, timedOut: false })
    expect(second).toHaveBeenCalledTimes(1)
  })

  it("隔离单个任务同步/异步失败，不影响同批其余任务落盘", async () => {
    const okTask = vi.fn(async () => undefined)
    registerLifecycleFlush("bad-sync", () => {
      throw new Error("sync boom")
    })
    registerLifecycleFlush("bad-async", async () => {
      throw new Error("async boom")
    })
    registerLifecycleFlush("good", okTask)

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const result = await runLifecycleFlushes()
      expect(result).toEqual({ total: 3, settled: 3, failed: 2, timedOut: false })
      expect(okTask).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(warnSpy.mock.calls[0]?.[0]).toBe('[lifecycle-flush] task "bad-sync" failed:')
      expect(warnSpy.mock.calls[1]?.[0]).toBe('[lifecycle-flush] task "bad-async" failed:')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("并发调用去重复用同一次在途 Promise，结束后允许再次执行", async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const task = vi.fn(() => pending)
    registerLifecycleFlush("shared", task)

    const p1 = runLifecycleFlushes()
    const p2 = runLifecycleFlushes()
    expect(task).toHaveBeenCalledTimes(1)

    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({ total: 1, settled: 1, failed: 0, timedOut: false })
    expect(r2).toEqual(r1)

    await runLifecycleFlushes()
    expect(task).toHaveBeenCalledTimes(2)
  })

  it("超时时提前返回 timedOut=true，并在正常完成后清理 timeout 定时器", async () => {
    vi.useFakeTimers()
    const clearSpy = vi.spyOn(globalThis, "clearTimeout")

    registerLifecycleFlush("fast", async () => undefined)
    registerLifecycleFlush("hang", () => new Promise<void>(() => {}))

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const flushPromise = runLifecycleFlushes({ timeoutMs: 250 })
      await vi.advanceTimersByTimeAsync(250)
      const timedOutResult = await flushPromise

      expect(timedOutResult).toEqual({
        total: 2,
        settled: 1,
        failed: 0,
        timedOut: true,
      })
      expect(clearSpy).toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith("[lifecycle-flush] timed out after 250ms (1/2 settled, 0 failed)")
    } finally {
      warnSpy.mockRestore()
    }

    // 若未超时即全部完成，同样应清理定时器且 timedOut=false
    __resetLifecycleFlushesForTest()
    clearSpy.mockClear()
    registerLifecycleFlush("quick", async () => undefined)
    const cleanResult = await runLifecycleFlushes({ timeoutMs: 3000 })
    expect(cleanResult).toEqual({ total: 1, settled: 1, failed: 0, timedOut: false })
    expect(clearSpy).toHaveBeenCalled()
  })
})
