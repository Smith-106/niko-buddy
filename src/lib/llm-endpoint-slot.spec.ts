import { describe, expect, it } from "vitest"
import {
  __endpointSlotStateForTest,
  acquireEndpointSlot,
  getEndpointSlotDiagnostics,
} from "./llm-endpoint-slot"

const makeAbortError = (): Error =>
  Object.assign(new Error("Request cancelled by user"), { name: "AbortError" })

describe("endpoint 并发槽 acquireEndpointSlot 与 AbortSignal 清理", () => {
  it("重复调用 release 幂等，不会多减并发计数", async () => {
    const endpoint = "https://slot-test-idempotent.example/v1"
    const releaseA = await acquireEndpointSlot(endpoint, 2, undefined, makeAbortError)
    const releaseB = await acquireEndpointSlot(endpoint, 2, undefined, makeAbortError)
    expect(__endpointSlotStateForTest(endpoint).inFlight).toBe(2)

    releaseA()
    releaseA()
    expect(__endpointSlotStateForTest(endpoint).inFlight).toBe(1)

    releaseB()
    expect(__endpointSlotStateForTest(endpoint).inFlight).toBe(0)
  })

  it("排队中途 abort 时清理 waiter 并以 AbortError reject", async () => {
    const endpoint = "https://slot-test-abort-midway.example/v1"
    const releaseHolder = await acquireEndpointSlot(endpoint, 1, undefined, makeAbortError)
    const controller = new AbortController()
    const queued = acquireEndpointSlot(endpoint, 1, controller.signal, makeAbortError)
    await Promise.resolve()
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 1 })

    controller.abort()
    await expect(queued).rejects.toMatchObject({ name: "AbortError" })
    expect(__endpointSlotStateForTest(endpoint).waiters).toBe(0)

    releaseHolder()
    expect(__endpointSlotStateForTest(endpoint).inFlight).toBe(0)
  })

  it("多 waiter 排队中部分 abort 时仅移除对应 waiter 并保留其余队列", async () => {
    const endpoint = "https://slot-test-abort-partial.example/v1"
    const releaseHolder = await acquireEndpointSlot(endpoint, 1, undefined, makeAbortError)
    const c1 = new AbortController()
    const w1 = acquireEndpointSlot(endpoint, 1, c1.signal, makeAbortError)
    const w2 = acquireEndpointSlot(endpoint, 1, undefined, makeAbortError)
    await Promise.resolve()
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 2 })

    c1.abort()
    await expect(w1).rejects.toMatchObject({ name: "AbortError" })
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 1 })

    releaseHolder()
    const release2 = await w2
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 0 })
    release2()
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 0, waiters: 0 })
  })

  it("signal 已 abort 且槽位已满时立即 reject 且不入队", async () => {
    const endpoint = "https://slot-test-preaborted.example/v1"
    const releaseHolder = await acquireEndpointSlot(endpoint, 1, undefined, makeAbortError)
    const controller = new AbortController()
    controller.abort()

    await expect(
      acquireEndpointSlot(endpoint, 1, controller.signal, makeAbortError),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 0 })

    releaseHolder()
    expect(__endpointSlotStateForTest(endpoint).inFlight).toBe(0)
  })

  it("前一个持有者释放后排队者依次拿到槽位", async () => {
    const endpoint = "https://slot-test-fifo.example/v1"
    const releaseFirst = await acquireEndpointSlot(endpoint, 1, undefined, makeAbortError)
    const secondPromise = acquireEndpointSlot(endpoint, 1, undefined, makeAbortError)
    const thirdPromise = acquireEndpointSlot(endpoint, 1, undefined, makeAbortError)
    await Promise.resolve()
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 2 })

    releaseFirst()
    const releaseSecond = await secondPromise
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 1 })

    releaseSecond()
    const releaseThird = await thirdPromise
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 0 })

    releaseThird()
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 0, waiters: 0 })
  })

  it("归一非 URL/空端点键、输出实时诊断快照并在超过 64 个端点时 LRU 淘汰旧峰值记录", async () => {
    const rBlank = await acquireEndpointSlot("   ", 2, undefined, makeAbortError)
    const rNonUrl = await acquireEndpointSlot("custom-local-slot?token=secret", 2, undefined, makeAbortError)
    const rOriginOnly = await acquireEndpointSlot("https://origin-only.example/", 2, undefined, makeAbortError)

    const snap = getEndpointSlotDiagnostics()
    expect(snap.totalAcquired).toBeGreaterThanOrEqual(3)
    expect(snap.endpoints.some((e) => e.endpoint === "unknown")).toBe(true)
    expect(snap.endpoints.some((e) => e.endpoint === "custom-local-slot")).toBe(true)
    expect(snap.endpoints.some((e) => e.endpoint === "https://origin-only.example")).toBe(true)

    rBlank()
    rNonUrl()
    rOriginOnly()

    // 触发 >64 个端点的峰值记录并验证有界淘汰
    for (let i = 0; i < 66; i += 1) {
      const ep = `https://lru-ep-${i}.example/v1`
      const h1 = await acquireEndpointSlot(ep, 1, undefined, makeAbortError)
      const q = acquireEndpointSlot(ep, 1, undefined, makeAbortError)
      await Promise.resolve()
      h1()
      const h2 = await q
      h2()
    }
    const afterLru = getEndpointSlotDiagnostics()
    expect(afterLru.endpoints.length).toBeLessThanOrEqual(64)
  })
})
