import { describe, expect, it } from "vitest"
import type { DeepChapterGenerationResult } from "@/lib/novel/chapter"
import type { MainControlStep, MainControlTraceSnapshot } from "@/lib/novel/control-plane"
import {
  formatPlanSavedAt,
  hasPendingControlSteps,
  normalizeTraceReplay,
  parseChapterNumber,
  resolveRealDeepAdoptionGate,
  upsertStep,
} from "./main-control-view-helpers"

function makeOutput(overrides: Partial<DeepChapterGenerationResult> = {}): DeepChapterGenerationResult {
  const gates = {
    consistency: { status: "passed" as const, verdict: "pass" as const, findings: [] },
    anti_ai: { status: "passed" as const, verdict: "pass" as const, findings: [] },
    quality: { status: "passed" as const, verdict: "pass" as const, findings: [] },
    overall: "pass" as const,
  }
  return {
    content: "正文",
    reviewResults: [],
    decisionGates: gates,
    retryCount: 0,
    manualReviewRequired: false,
    revised: false,
    partial: false,
    finalConsistencyReviewed: true,
    ...overrides,
  } as unknown as DeepChapterGenerationResult
}

describe("main-control-view-helpers", () => {
  it("covers hasPendingControlSteps, formatPlanSavedAt, normalizeTraceReplay, upsertStep, parseChapterNumber", () => {
    const running = { callId: "1", status: "running" } as MainControlStep
    const approval = { callId: "2", status: "approval_required" } as MainControlStep
    const done = { callId: "3", status: "done" } as MainControlStep
    expect(hasPendingControlSteps([done])).toBe(false)
    expect(hasPendingControlSteps([running])).toBe(true)
    expect(hasPendingControlSteps([approval])).toBe(true)

    expect(formatPlanSavedAt("", "未知")).toBe("未知")
    expect(formatPlanSavedAt("not-a-date", "未知")).toBe("未知")
    expect(formatPlanSavedAt("2026-12-20T08:00:00Z", "未知")).toContain("2026")

    const snap = { entries: [], savedAt: "t" } as unknown as MainControlTraceSnapshot
    expect(normalizeTraceReplay(null)).toEqual({ status: "missing" })
    expect(normalizeTraceReplay(undefined)).toEqual({ status: "missing" })
    expect(normalizeTraceReplay({ status: "ready", snapshot: snap })).toEqual({ status: "ready", snapshot: snap })
    expect(normalizeTraceReplay({ status: "corrupt", reason: "invalid_json" })).toEqual({ status: "corrupt", reason: "invalid_json" })
    expect(normalizeTraceReplay({ status: "corrupt" })).toEqual({ status: "corrupt", reason: "read_failed" })
    expect(normalizeTraceReplay({ status: "missing" })).toEqual({ status: "missing" })
    expect(normalizeTraceReplay(snap)).toEqual({ status: "ready", snapshot: snap })

    expect(upsertStep([done], running)).toHaveLength(2)
    expect(upsertStep([done], { callId: "3", status: "error" } as MainControlStep)[0]?.status).toBe("error")

    expect(parseChapterNumber(null)).toBeUndefined()
    expect(parseChapterNumber("目标 3000 字")).toBeUndefined()
    expect(parseChapterNumber("第0章")).toBeUndefined()
    expect(parseChapterNumber("第 12 章")).toBe(12)
  })

  it("covers resolveRealDeepAdoptionGate across all verdict paths", () => {
    expect(resolveRealDeepAdoptionGate(makeOutput({ partial: true }))).toBe("partial")
    expect(resolveRealDeepAdoptionGate(makeOutput({ manualReviewRequired: true }))).toBe("manual_review")
    expect(resolveRealDeepAdoptionGate(makeOutput({
      decisionGates: {
        consistency: { status: "failed", verdict: "fail", findings: [] },
        anti_ai: { status: "passed", verdict: "pass", findings: [] },
        quality: { status: "passed", verdict: "pass", findings: [] },
        overall: "fail",
      } as unknown as DeepChapterGenerationResult["decisionGates"],
    }))).toBe("blocked")
    expect(resolveRealDeepAdoptionGate(makeOutput({
      decisionGates: {
        consistency: { status: "passed", verdict: "pass", findings: [] },
        anti_ai: { status: "passed", verdict: "pass", findings: [] },
        quality: { status: "failed", verdict: "fail", findings: [{ severity: "warning" }] },
        overall: "fail",
      } as unknown as DeepChapterGenerationResult["decisionGates"],
    }))).toBe("passed")
    expect(resolveRealDeepAdoptionGate(makeOutput({
      decisionGates: {
        consistency: { status: "passed", verdict: "pass", findings: [] },
        anti_ai: { status: "passed", verdict: "pass", findings: [] },
        quality: { status: "failed", verdict: "fail", findings: [{ severity: "error" }] },
        overall: "fail",
      } as unknown as DeepChapterGenerationResult["decisionGates"],
    }))).toBe("blocked")
    expect(resolveRealDeepAdoptionGate(makeOutput({ finalConsistencyReviewed: false }))).toBe("unassessed")
  })
})
