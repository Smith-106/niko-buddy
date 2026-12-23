// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  BreakpointCircuitBreaker,
  dedupeRoundToolCalls,
} from "./breakpoint-circuit-breaker"

describe("breakpoint-circuit-breaker & dedupeRoundToolCalls (W0-7)", () => {
  it("连续失败达阈值触发一次熔断告警，成功或 reset 正确复位", () => {
    const breaker = new BreakpointCircuitBreaker(3)
    expect(breaker.isTripped()).toBe(false)

    expect(breaker.recordFailure("ENOSPC")).toEqual({
      trippedNow: false,
      shouldNotify: false,
      consecutiveFailures: 1,
      lastError: "ENOSPC",
    })
    // 成功一次即清零连续失败计数
    breaker.recordSuccess()
    expect(breaker.recordFailure("EACCES").consecutiveFailures).toBe(1)
    expect(breaker.recordFailure("EACCES").consecutiveFailures).toBe(2)

    // 第 3 次触发熔断与一次性通知
    const third = breaker.recordFailure("EACCES-3")
    expect(third).toEqual({
      trippedNow: true,
      shouldNotify: true,
      consecutiveFailures: 3,
      lastError: "EACCES-3",
    })
    expect(breaker.isTripped()).toBe(true)

    // 熔断后再次记录不再重复通知
    const fourth = breaker.recordFailure("EACCES-4")
    expect(fourth.trippedNow).toBe(false)
    expect(fourth.shouldNotify).toBe(false)

    // reset 恢复可用
    breaker.reset()
    expect(breaker.isTripped()).toBe(false)
    expect(breaker.recordFailure("new").consecutiveFailures).toBe(1)
  })

  it("对单轮重复 toolCallId 去重并保留无 id 调用顺序", () => {
    const { unique, droppedIds } = dedupeRoundToolCalls([
      { id: "call_1", name: "a" },
      { id: "call_2", name: "b" },
      { id: " call_1 ", name: "a_dup" },
      { name: "no_id_1" },
      { id: "   ", name: "blank_id" },
      { id: "call_2", name: "b_dup" },
    ])

    expect(unique).toEqual([
      { id: "call_1", name: "a" },
      { id: "call_2", name: "b" },
      { name: "no_id_1" },
      { id: "   ", name: "blank_id" },
    ])
    expect(droppedIds).toEqual(["call_1", "call_2"])
  })
})
