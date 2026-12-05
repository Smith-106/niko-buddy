import { afterEach, describe, expect, it, vi } from "vitest"
import {
  requestConfirm,
  resetConfirmDialogForTests,
  resolveActiveConfirm,
  setConfirmDialogHandler,
  subscribeConfirmDialog,
  type ConfirmDialogRequest,
} from "./confirm-dialog"

describe("confirm-dialog service", () => {
  afterEach(() => {
    resetConfirmDialogForTests()
  })

  it("fails closed with false when no host or handler is attached", async () => {
    await expect(requestConfirm("confirm without host")).resolves.toBe(false)
  })

  it("supports custom async/sync test handler override", async () => {
    const spy = vi.fn(async (opts: { message: string; variant?: string }) => opts.message.includes("yes"))
    setConfirmDialogHandler(spy)

    await expect(requestConfirm("say yes")).resolves.toBe(true)
    await expect(requestConfirm({ message: "say no", variant: "destructive" })).resolves.toBe(false)
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it("queues concurrent requests in FIFO order and prevents mismatched id resolution", async () => {
    const states: Array<ConfirmDialogRequest | null> = []
    const unsubscribe = subscribeConfirmDialog((active) => {
      states.push(active)
    })

    const first = requestConfirm("first confirm")
    const second = requestConfirm({ message: "second confirm", variant: "destructive" })

    const activeFirst = states[states.length - 1]
    expect(activeFirst?.message).toBe("first confirm")

    // Wrong requestId is ignored.
    resolveActiveConfirm(true, (activeFirst?.id ?? 0) + 999)
    expect(states[states.length - 1]?.id).toBe(activeFirst?.id)

    resolveActiveConfirm(true, activeFirst?.id)
    await expect(first).resolves.toBe(true)

    const activeSecond = states[states.length - 1]
    expect(activeSecond?.message).toBe("second confirm")
    expect(activeSecond?.variant).toBe("destructive")

    resolveActiveConfirm(false)
    await expect(second).resolves.toBe(false)
    expect(states[states.length - 1]).toBeNull()

    // Safe no-op when queue is empty.
    resolveActiveConfirm(true)
    unsubscribe()
  })

  it("resolves remaining queued requests with false when last listener unsubscribes or resets", async () => {
    const u1 = subscribeConfirmDialog(() => {})
    const u2 = subscribeConfirmDialog(() => {})
    const p1 = requestConfirm("queued-1")
    const p2 = requestConfirm("queued-2")

    // First listener leaving does not flush while u2 remains active.
    u1()
    // Last listener leaving flushes pending queue safely.
    u2()
    await expect(p1).resolves.toBe(false)
    await expect(p2).resolves.toBe(false)

    subscribeConfirmDialog(() => {})
    const p3 = requestConfirm("reset-target")
    resetConfirmDialogForTests()
    await expect(p3).resolves.toBe(false)
  })
})
