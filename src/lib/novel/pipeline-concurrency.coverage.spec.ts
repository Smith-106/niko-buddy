// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import {
  PipelineSafetyViolationError,
  PipelineTimingCollector,
  assertDraftPendingForGate,
  assertGateAllowsPromotion,
  assertNoSalvageFailedGate,
  createChapterPipelineGuard,
  recordStartupPhaseTiming,
  runOverlappedChapterPipeline,
} from "./pipeline-concurrency"

describe("pipeline-concurrency coverage", () => {
  it("covers PipelineTimingCollector disabled/default-now/non-finite/double-stop and recordStartupPhaseTiming", () => {
    const disabled = new PipelineTimingCollector()
    disabled.recordPhase("boot", 10, 20)
    const noopStop = disabled.startSpan("boot")
    expect(noopStop()).toBe(0)
    expect(disabled.snapshot().entries).toEqual([])

    const enabledDefaultNow = new PipelineTimingCollector({ enabled: true })
    enabledDefaultNow.recordPhase("init", Date.now() - 5)
    enabledDefaultNow.recordPhase("bad", Number.NaN, Number.POSITIVE_INFINITY)
    const stop = enabledDefaultNow.startSpan("span-once")
    const firstDur = stop()
    const secondDur = stop()
    expect(firstDur).toBeGreaterThanOrEqual(0)
    expect(secondDur).toBe(0)

    recordStartupPhaseTiming(enabledDefaultNow, "startup-no-meta", 100, 125)
    const snap = enabledDefaultNow.snapshot()
    const badEntry = snap.entries.find((e) => e.phase === "bad")
    expect(badEntry).toMatchObject({ startedAtMs: 0, endedAtMs: 0, durationMs: 0 })
    expect(snap.entries.find((e) => e.phase === "startup-no-meta")?.metadata).toBeUndefined()
  })

  it("covers safety guards and createChapterPipelineGuard.now enabled/disabled", () => {
    expect(() => assertNoSalvageFailedGate(null)).not.toThrow()
    expect(() => assertNoSalvageFailedGate([1, 2])).not.toThrow()
    expect(() => assertNoSalvageFailedGate("primitive")).not.toThrow()

    expect(() => assertDraftPendingForGate("ready")).toThrow(/当前章节/)

    expect(() => assertGateAllowsPromotion({ passed: true, consistencyBlocked: false })).not.toThrow()
    expect(() => assertGateAllowsPromotion({ passed: false, consistencyBlocked: false })).toThrow(/当前章节/)
    expect(() => assertGateAllowsPromotion({ passed: true, consistencyBlocked: true }, 4)).toThrow(/第 4 章/)
    expect(() => assertGateAllowsPromotion({ passed: true, consistencyBlocked: false, antiAiBlocked: true }, 5)).toThrow(/第 5 章/)
    expect(() => assertGateAllowsPromotion({ passed: true, consistencyBlocked: false, manualReviewRequired: true })).toThrow(/当前章节/)

    const offGuard = createChapterPipelineGuard({})
    expect(offGuard.now()).toBe(0)
    offGuard.mark("ignored")
    expect(offGuard.snapshot()).toBeUndefined()

    const onGuard = createChapterPipelineGuard({ enableTimingTrace: true })
    expect(onGuard.now()).toBeGreaterThan(0)
    onGuard.mark("stage-1")
    expect(onGuard.snapshot()?.entries).toHaveLength(1)
  })

  it("covers empty chapterNumbers with and without timing enabled", async () => {
    const noTiming = await runOverlappedChapterPipeline({
      chapterNumbers: [],
      runWriter: vi.fn(),
      runGate: vi.fn(),
    })
    expect(noTiming.chapters).toEqual([])
    expect(noTiming.timings).toBeUndefined()

    const withTiming = await runOverlappedChapterPipeline({
      chapterNumbers: [],
      enableTiming: true,
      runWriter: vi.fn(),
      runGate: vi.fn(),
    })
    expect(withTiming.timings?.enabled).toBe(true)
  })

  it("covers pre-aborted signal, abort before overlap loop, abort before tail gate, and null abort reason", async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      runOverlappedChapterPipeline({
        chapterNumbers: [1],
        signal: preAborted.signal,
        runWriter: vi.fn(),
        runGate: vi.fn(),
      }),
    ).rejects.toMatchObject({ name: "AbortError" })

    const abortAfterFirstForPair = new AbortController()
    let linkedReason: unknown
    await expect(
      runOverlappedChapterPipeline({
        chapterNumbers: [1, 2],
        signal: abortAfterFirstForPair.signal,
        runWriter: async ({ chapterNumber, signal }) => {
          signal.addEventListener("abort", () => {
            linkedReason = signal.reason
          })
          abortAfterFirstForPair.abort(null)
          return { chapterNumber, draftStatus: "pending", draft: "d1" }
        },
        runGate: vi.fn(),
      }),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(linkedReason).toBeInstanceOf(Error)

    const abortAfterFirstForTail = new AbortController()
    await expect(
      runOverlappedChapterPipeline({
        chapterNumbers: [1],
        signal: abortAfterFirstForTail.signal,
        runWriter: async ({ chapterNumber }) => {
          abortAfterFirstForTail.abort(new Error("stop-tail"))
          return { chapterNumber, draftStatus: "pending", draft: "d1" }
        },
        runGate: vi.fn(),
      }),
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  it("covers tail gate blocked with stopOnGateFailure true and false", async () => {
    const onBlocked = vi.fn()
    const halted = await runOverlappedChapterPipeline({
      chapterNumbers: [1],
      stopOnGateFailure: true,
      onGateBlocked: onBlocked,
      runWriter: async ({ chapterNumber }) => ({ chapterNumber, draftStatus: "pending", draft: "d1" }),
      runGate: async ({ draft }) => ({ chapterNumber: draft.chapterNumber, passed: false, consistencyBlocked: true }),
    })
    expect(halted.haltedByGateBlock).toBe(true)
    expect(halted.downstreamPromotionPaused).toBe(true)
    expect(halted.blockedChapters).toEqual([1])
    expect(onBlocked).toHaveBeenCalledTimes(1)

    const continued = await runOverlappedChapterPipeline({
      chapterNumbers: [1],
      stopOnGateFailure: false,
      runWriter: async ({ chapterNumber }) => ({ chapterNumber, draftStatus: "pending", draft: "d1" }),
      runGate: async ({ draft }) => ({ chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false, manualReviewRequired: true }),
    })
    expect(continued.haltedByGateBlock).toBe(false)
    expect(continued.downstreamPromotionPaused).toBe(true)
    expect(continued.blockedChapters).toEqual([1])
  })

  it("rethrows writer PipelineSafetyViolationError and records non-safety gate rejection as blocked", async () => {
    await expect(
      runOverlappedChapterPipeline({
        chapterNumbers: [1, 2],
        runWriter: async ({ chapterNumber }) => {
          if (chapterNumber === 2) {
            throw new PipelineSafetyViolationError("DRAFT_NOT_PENDING", "writer safety breach")
          }
          return { chapterNumber, draftStatus: "pending", draft: "d1" }
        },
        runGate: async ({ draft }) => ({ chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false }),
      }),
    ).rejects.toBeInstanceOf(PipelineSafetyViolationError)

    const gateErrRes = await runOverlappedChapterPipeline({
      chapterNumbers: [1, 2],
      stopOnGateFailure: true,
      runWriter: async ({ chapterNumber }) => ({ chapterNumber, draftStatus: "pending", draft: `d${chapterNumber}` }),
      runGate: async () => {
        throw new Error("gate runtime failure")
      },
    })
    expect(gateErrRes.haltedByGateBlock).toBe(true)
    expect(gateErrRes.blockedChapters).toEqual([1])
    expect(gateErrRes.chapters[0]?.gateBlocked).toBe(true)
    expect(gateErrRes.chapters[0]?.promotable).toBe(false)
  })
})
