// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  McpNonIdempotentCallGuard,
  isRepeatableMcpTool,
  isRequestNotSentError,
} from "./mcp-retry-guard"

describe("mcp-retry-guard (W0-7)", () => {
  it("严格区分可重放只读/幂等工具与非幂等写工具（Fail-Closed）", () => {
    expect(isRepeatableMcpTool(null)).toBe(false)
    expect(isRepeatableMcpTool({})).toBe(false)
    expect(isRepeatableMcpTool({ operation: "write" })).toBe(false)
    expect(isRepeatableMcpTool({ operation: "delete" })).toBe(false)
    expect(isRepeatableMcpTool({ readOnlyHint: true, destructiveHint: true })).toBe(false)
    expect(isRepeatableMcpTool({ idempotentHint: true, destructiveHint: true })).toBe(false)

    expect(isRepeatableMcpTool({ readOnlyHint: true })).toBe(true)
    expect(isRepeatableMcpTool({ idempotentHint: true })).toBe(true)
    expect(isRepeatableMcpTool({ operation: "read" })).toBe(true)
    expect(isRepeatableMcpTool({ operation: "analysis" })).toBe(true)
    expect(isRepeatableMcpTool({ operation: "suggestion" })).toBe(true)
  })

  it("区分 RequestNotSent 建连前错误与已发送未确认传输错误", () => {
    expect(isRequestNotSentError(new Error("connect ECONNREFUSED 127.0.0.1:9000"))).toBe(true)
    expect(isRequestNotSentError(new Error("getaddrinfo ENOTFOUND mcp.example.com"))).toBe(true)
    expect(isRequestNotSentError(new Error("未找到 MCP 服务：demo"))).toBe(true)

    expect(isRequestNotSentError(new Error("socket hang up"))).toBe(false)
    expect(isRequestNotSentError(new Error("ECONNRESET while reading response"))).toBe(false)
    expect(isRequestNotSentError(new Error("RPC timeout after 30000ms"))).toBe(false)

    const abortErr = new Error("connect ECONNREFUSED")
    abortErr.name = "AbortError"
    expect(isRequestNotSentError(abortErr)).toBe(false)
  })

  it("键序无关的稳定指纹可拦截重排参数的并发写调用并安全处理循环引用", () => {
    const guard = new McpNonIdempotentCallGuard()
    const first = guard.beginCall(
      "srv",
      "write_note",
      { b: 2, a: [1, { y: true, x: null }] },
      false,
    )
    expect(first.allowed).toBe(true)
    const reordered = guard.beginCall(
      "srv",
      "write_note",
      { a: [1, { x: null, y: true }], b: 2 },
      false,
    )
    expect(reordered.allowed).toBe(false)
    first.markSuccess()

    const circular: Record<string, unknown> = { k: 1 }
    circular.self = circular
    const circCall = guard.beginCall("srv", "write_note", circular, false)
    expect(circCall.allowed).toBe(true)
    circCall.markSuccess()
  })

  it("拦截非幂等写工具并发重入与已发送未确认后的立即重放，同时放行只读工具与确认未发出重试", () => {
    let clock = 1000
    const guard = new McpNonIdempotentCallGuard({
      ambiguousWindowMs: 5000,
      now: () => clock,
    })

    // 可重放工具不受限
    const r1 = guard.beginCall("s1", "search", { q: "hero" }, true)
    const r2 = guard.beginCall("s1", "search", { q: "hero" }, true)
    expect(r1.allowed).toBe(true)
    expect(r2.allowed).toBe(true)
    r1.markSuccess()
    r2.markFailure({ requestConfirmedNotSent: false })

    // 非幂等写工具：并发重复调用被阻断
    const w1 = guard.beginCall("s1", "create_chapter", { ch: 1 }, false)
    expect(w1.allowed).toBe(true)
    const concurrentDup = guard.beginCall("s1", "create_chapter", { ch: 1 }, false)
    expect(concurrentDup.allowed).toBe(false)
    expect(concurrentDup.reason).toContain("并发重复调用")
    concurrentDup.markSuccess()
    concurrentDup.markFailure({ requestConfirmedNotSent: false })

    // 确认未发出（RequestNotSent）失败后允许重试
    w1.markFailure({ requestConfirmedNotSent: true })
    w1.markFailure({ requestConfirmedNotSent: false }) // 幂等重复 settle 不覆盖
    const retryAfterNotSent = guard.beginCall("s1", "create_chapter", { ch: 1 }, false)
    expect(retryAfterNotSent.allowed).toBe(true)

    // 已发送未确认（ambiguous）失败后，在冷却窗口内阻断自动重放
    retryAfterNotSent.markFailure({ requestConfirmedNotSent: false })
    const blockedReplay = guard.beginCall("s1", "create_chapter", { ch: 1 }, false)
    expect(blockedReplay.allowed).toBe(false)
    expect(blockedReplay.reason).toContain("已发送未确认")
    blockedReplay.markSuccess()
    blockedReplay.markFailure({ requestConfirmedNotSent: false })

    // 冷却窗口过后放行并成功清除记录
    clock += 6000
    const afterWindow = guard.beginCall("s1", "create_chapter", { ch: 1 }, false)
    expect(afterWindow.allowed).toBe(true)
    afterWindow.markSuccess()
    afterWindow.markSuccess() // 重复调用幂等

    // 超过容量上限（128 条）时驱逐最早记录
    for (let i = 0; i < 130; i += 1) {
      const h = guard.beginCall("s1", "mutate", { idx: i }, false)
      expect(h.allowed).toBe(true)
      h.markFailure({ requestConfirmedNotSent: false })
    }
    const oldestEvicted = guard.beginCall("s1", "mutate", { idx: 0 }, false)
    expect(oldestEvicted.allowed).toBe(true)
    oldestEvicted.markSuccess()
  })
})
