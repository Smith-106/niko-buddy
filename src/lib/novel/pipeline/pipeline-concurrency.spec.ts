// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import {
  assertDraftPendingForGate,
  assertGateAllowsPromotion,
  assertNoSalvageFailedGate,
  OverlapPipelineScheduler,
  PipelineSafetyViolationError,
  PipelineTimingCollector,
  recordStartupPhaseTiming,
  runOverlappedChapterPipeline,
  type OverlappedGateOutcome,
  type OverlappedWriterDraft,
} from "./pipeline-concurrency"

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("pipeline-concurrency (P1-2 gate(n-1) || writer(n))", () => {
  it("以确定性并发执行 gate(n-1) || writer(n)，且按章节顺序传递 pending 草稿承接", async () => {
    const events: string[] = []
    const gate1Barrier = createDeferred<void>()
    const writer2Barrier = createDeferred<void>()
    const gate2Barrier = createDeferred<void>()
    const writer3Barrier = createDeferred<void>()
    const carryovers: Array<{ chapter: number; carryover: string }> = []

    const runPromise = runOverlappedChapterPipeline<{ body: string }, { score: number }>({
      chapterNumbers: [1, 2, 3],
      runWriter: async ({ chapterNumber, carryoverSummary }) => {
        events.push(`writer:${chapterNumber}:start`)
        carryovers.push({ chapter: chapterNumber, carryover: carryoverSummary })
        if (chapterNumber === 2) await writer2Barrier.promise
        if (chapterNumber === 3) await writer3Barrier.promise
        events.push(`writer:${chapterNumber}:end`)
        return {
          chapterNumber,
          draftStatus: "pending",
          draft: { body: `第${chapterNumber}章草稿` },
          carryoverSummary: `承接-${chapterNumber}`,
        }
      },
      runGate: async ({ draft }) => {
        events.push(`gate:${draft.chapterNumber}:start`)
        expect(draft.draftStatus).toBe("pending")
        if (draft.chapterNumber === 1) await gate1Barrier.promise
        if (draft.chapterNumber === 2) await gate2Barrier.promise
        events.push(`gate:${draft.chapterNumber}:end`)
        return { chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false, gateData: { score: 95 } }
      },
    })

    await vi.waitFor(() => {
      expect(events).toContain("gate:1:start")
      expect(events).toContain("writer:2:start")
    })
    // 关键并发证明：gate(1) 尚未完成时 writer(2) 已启动。
    expect(events).not.toContain("gate:1:end")
    expect(events).not.toContain("writer:2:end")

    writer2Barrier.resolve()
    await vi.waitFor(() => expect(events).toContain("writer:2:end"))
    expect(events).not.toContain("gate:1:end")

    gate1Barrier.resolve()
    await vi.waitFor(() => {
      expect(events).toContain("gate:2:start")
      expect(events).toContain("writer:3:start")
    })

    gate2Barrier.resolve()
    writer3Barrier.resolve()
    const result = await runPromise

    expect(result.overlappedPairs).toEqual([
      { gateChapter: 1, writerChapter: 2 },
      { gateChapter: 2, writerChapter: 3 },
    ])
    expect(carryovers).toEqual([
      { chapter: 1, carryover: "" },
      { chapter: 2, carryover: "承接-1" },
      { chapter: 3, carryover: "承接-2" },
    ])
    expect(result.chapters.every((c) => c.draftStatus === "pending")).toBe(true)
    expect(result.chapters.every((c) => c.promotable)).toBe(true)
    expect(result.haltedByGateBlock).toBe(false)
    expect(result.downstreamPromotionPaused).toBe(false)
  })

  it("严格守卫 Draft-first：非 pending 草稿或门控期间篡改状态立即抛 PipelineSafetyViolationError", async () => {
    expect(() => assertDraftPendingForGate("pending", 1)).not.toThrow()
    expect(() => assertDraftPendingForGate("accepted", 1)).toThrowError(PipelineSafetyViolationError)

    await expect(
      runOverlappedChapterPipeline({
        chapterNumbers: [1, 2],
        runWriter: async ({ chapterNumber }) => ({
          chapterNumber,
          draftStatus: chapterNumber === 1 ? "ready" : "pending",
          draft: "bad",
        }),
        runGate: async ({ draft }) => ({ chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false }),
      }),
    ).rejects.toMatchObject({ code: "DRAFT_NOT_PENDING" })

    await expect(
      runOverlappedChapterPipeline({
        chapterNumbers: [1, 2],
        runWriter: async ({ chapterNumber }) => ({ chapterNumber, draftStatus: "pending", draft: "ok" }),
        runGate: async ({ draft }) => {
          ;(draft as OverlappedWriterDraft<unknown>).draftStatus = "accepted"
          return { chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false }
        },
      }),
    ).rejects.toMatchObject({ code: "DRAFT_NOT_PENDING" })
  })

  it("架构红线：严禁 salvage_failed_gate 与所有门控绕过参数，且阻止失败门控晋升", async () => {
    expect(() => assertNoSalvageFailedGate({ salvage_failed_gate: false })).not.toThrow()
    expect(() => assertNoSalvageFailedGate({ salvage_failed_gate: true })).toThrowError(PipelineSafetyViolationError)
    expect(() => assertNoSalvageFailedGate({ policy: { bypass_consistency_gate: true } })).toThrowError(
      PipelineSafetyViolationError,
    )
    expect(() =>
      assertGateAllowsPromotion({ passed: false, consistencyBlocked: true }, 2),
    ).toThrowError(PipelineSafetyViolationError)

    await expect(
      runOverlappedChapterPipeline({
        chapterNumbers: [1],
        salvage_failed_gate: true,
        runWriter: async ({ chapterNumber }: { chapterNumber: number }) => ({ chapterNumber, draftStatus: "pending", draft: "ok" }),
        runGate: async ({ draft }: { draft: OverlappedWriterDraft<string> }) => ({ chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false }),
      } as never),
    ).rejects.toMatchObject({ code: "SALVAGE_FAILED_GATE_FORBIDDEN" })
  })

  it("gate(1) 一致性失败时立即记录阻断并暂停下游晋升，在途 writer(2) 仅留存隔离 pending 草稿", async () => {
    const gate1Barrier = createDeferred<void>()
    const writer2Barrier = createDeferred<void>()
    const startedWriters: number[] = []
    const blockedEvents: number[] = []

    const scheduler = new OverlapPipelineScheduler()
    const runPromise = scheduler.run({
      chapterNumbers: [1, 2, 3],
      onGateBlocked: (outcome) => blockedEvents.push(outcome.chapterNumber),
      runWriter: async ({ chapterNumber }) => {
        startedWriters.push(chapterNumber)
        if (chapterNumber === 2) await writer2Barrier.promise
        return { chapterNumber, draftStatus: "pending", draft: `草稿-${chapterNumber}` }
      },
      runGate: async ({ draft }) => {
        if (draft.chapterNumber === 1) {
          await gate1Barrier.promise
          return { chapterNumber: 1, passed: false, consistencyBlocked: true, reason: "P0 时间线冲突" }
        }
        return { chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false }
      },
    })

    await vi.waitFor(() => expect(startedWriters).toEqual([1, 2]))
    gate1Barrier.resolve()
    // 立即记录门控阻断（无需等待 writer(2) 落盘）。
    await vi.waitFor(() => expect(blockedEvents).toEqual([1]))

    writer2Barrier.resolve()
    const res = await runPromise

    expect(startedWriters).toEqual([1, 2])
    expect(res.haltedByGateBlock).toBe(true)
    expect(res.downstreamPromotionPaused).toBe(true)
    expect(res.blockedChapters).toEqual([1])
    expect(res.chapters).toHaveLength(2)
    expect(res.chapters[0]).toMatchObject({ chapterNumber: 1, draftStatus: "pending", gateBlocked: true, promotable: false })
    expect(res.chapters[1]).toMatchObject({ chapterNumber: 2, draftStatus: "pending", promotable: false })
  })

  it("AbortSignal 透传：支持门控阻断中止在途 writer(n) 及父信号整体取消", async () => {
    const writer2Aborted = createDeferred<boolean>()
    const res = await runOverlappedChapterPipeline({
      chapterNumbers: [1, 2, 3],
      abortInFlightWriterOnGateFailure: true,
      runWriter: async ({ chapterNumber, signal }) => {
        if (chapterNumber === 2) {
          return await new Promise<OverlappedWriterDraft<string>>((_, reject) => {
            signal.addEventListener("abort", () => {
              writer2Aborted.resolve(true)
              reject(new Error("aborted"))
            })
          })
        }
        return { chapterNumber, draftStatus: "pending", draft: "d1" }
      },
      runGate: async ({ draft }) => ({ chapterNumber: draft.chapterNumber, passed: false, consistencyBlocked: true }),
    })

    expect(await writer2Aborted.promise).toBe(true)
    expect(res.blockedChapters).toEqual([1])
    expect(res.haltedByGateBlock).toBe(true)
    expect(res.downstreamPromotionPaused).toBe(true)
    expect(res.chapters[1]?.writerError).toContain("aborted")

    const parentController = new AbortController()
    const entered: string[] = []
    const gateAborted = vi.fn()
    const writerAborted = vi.fn()
    const abortedRun = runOverlappedChapterPipeline({
      chapterNumbers: [1, 2],
      signal: parentController.signal,
      runWriter: async ({ chapterNumber, signal }) => {
        if (chapterNumber === 1) return { chapterNumber: 1, draftStatus: "pending", draft: "d1" }
        entered.push("writer:2")
        return await new Promise<OverlappedWriterDraft<string>>((_, reject) => {
          signal.addEventListener("abort", () => {
            writerAborted()
            reject(new Error("parent aborted"))
          })
        })
      },
      runGate: async ({ signal }) => {
        entered.push("gate:1")
        return await new Promise<OverlappedGateOutcome<unknown>>((_, reject) => {
          signal.addEventListener("abort", () => {
            gateAborted()
            reject(new Error("parent aborted"))
          })
        })
      },
    })

    await vi.waitFor(() => expect(entered).toEqual(expect.arrayContaining(["gate:1", "writer:2"])))
    parentController.abort()
    await expect(abortedRun).rejects.toThrow()
    expect(gateAborted).toHaveBeenCalledTimes(1)
    expect(writerAborted).toHaveBeenCalledTimes(1)
  })

  it("opt-in 阶段计时：默认关闭零开销，开启后精确汇总各阶段耗时", async () => {
    const disabledCollector = new PipelineTimingCollector()
    expect(disabledCollector.isEnabled()).toBe(false)
    recordStartupPhaseTiming(disabledCollector, "boot", 10, 50)
    expect(disabledCollector.snapshot()).toEqual({ enabled: false, totalDurationMs: 0, entries: [], byPhase: {} })

    let tick = 100
    const enabledCollector = new PipelineTimingCollector({ enabled: true, now: () => tick })
    recordStartupPhaseTiming(enabledCollector, "startup:init", 100, 125, { mode: "desktop" })

    const res = await runOverlappedChapterPipeline({
      chapterNumbers: [1, 2],
      timingCollector: enabledCollector,
      runWriter: async ({ chapterNumber }) => {
        tick += chapterNumber === 1 ? 10 : 20
        return { chapterNumber, draftStatus: "pending", draft: `c${chapterNumber}` }
      },
      runGate: async ({ draft }) => {
        tick += 15
        return { chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false }
      },
    })

    expect(res.timings?.enabled).toBe(true)
    expect(res.timings?.byPhase["startup:init"]).toEqual({ count: 1, totalMs: 25, maxMs: 25 })
    expect(res.timings?.byPhase["writer"]?.count).toBe(2)
    expect(res.timings?.byPhase["writer"]?.totalMs).toBeGreaterThanOrEqual(30)
    expect(res.timings?.byPhase["gate"]?.count).toBe(2)
    expect(res.timings?.byPhase["gate"]?.totalMs).toBeGreaterThanOrEqual(30)
  })

  it("assertNoSalvageFailedGate 支持深层嵌套扫描与循环引用防护", () => {
    const deepBad = { l1: { l2: { l3: { l4: { salvage_failed_gate: true } } } } }
    expect(() => assertNoSalvageFailedGate(deepBad)).toThrowError(PipelineSafetyViolationError)

    const cyclic: Record<string, unknown> = { ok: true }
    cyclic.self = cyclic
    expect(() => assertNoSalvageFailedGate(cyclic)).not.toThrow()

    const cyclicWithNestedBad: Record<string, unknown> = {
      nested: { a: { b: { bypass_consistency_gate: true } } },
    }
    cyclicWithNestedBad.self = cyclicWithNestedBad
    expect(() => assertNoSalvageFailedGate(cyclicWithNestedBad)).toThrowError(PipelineSafetyViolationError)
  })

  it("stopOnGateFailure=false 且 abortInFlightWriterOnGateFailure=true 时，在途写手中止仍保持 haltedByGateBlock=false", async () => {
    const res = await runOverlappedChapterPipeline({
      chapterNumbers: [1, 2],
      stopOnGateFailure: false,
      abortInFlightWriterOnGateFailure: true,
      runWriter: async ({ chapterNumber, signal }) => {
        if (chapterNumber === 2) {
          return await new Promise<OverlappedWriterDraft<string>>((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("writer-aborted")))
          })
        }
        return { chapterNumber, draftStatus: "pending", draft: "d1" }
      },
      runGate: async ({ draft }) => ({ chapterNumber: draft.chapterNumber, passed: false, consistencyBlocked: true }),
    })

    expect(res.blockedChapters).toEqual([1])
    expect(res.haltedByGateBlock).toBe(false)
    expect(res.downstreamPromotionPaused).toBe(true)
    expect(res.chapters[1]?.writerError).toContain("writer-aborted")
  })

  it("#158.4: abortInFlightWriterOnGateFailure 默认开启并在显式 false 时允许跳过中止", async () => {
    const defaultAborted = createDeferred<boolean>()
    await runOverlappedChapterPipeline({
      chapterNumbers: [1, 2],
      runWriter: async ({ chapterNumber, signal }) => {
        if (chapterNumber === 2) {
          return await new Promise<OverlappedWriterDraft<string>>((_, reject) => {
            signal.addEventListener("abort", () => {
              defaultAborted.resolve(true)
              reject(new Error("default-aborted"))
            })
          })
        }
        return { chapterNumber, draftStatus: "pending", draft: "d1" }
      },
      runGate: async ({ draft }) => ({ chapterNumber: draft.chapterNumber, passed: false, consistencyBlocked: true }),
    })
    expect(await defaultAborted.promise).toBe(true)

    let optOutAborted = false
    const writer2Release = createDeferred<void>()
    const optOutPromise = runOverlappedChapterPipeline({
      chapterNumbers: [1, 2],
      abortInFlightWriterOnGateFailure: false,
      runWriter: async ({ chapterNumber, signal }) => {
        if (chapterNumber === 2) {
          signal.addEventListener("abort", () => { optOutAborted = true })
          await writer2Release.promise
        }
        return { chapterNumber, draftStatus: "pending", draft: `d${chapterNumber}` }
      },
      runGate: async ({ draft }) => ({ chapterNumber: draft.chapterNumber, passed: false, consistencyBlocked: true }),
    })
    writer2Release.resolve()
    const optOutRes = await optOutPromise
    expect(optOutAborted).toBe(false)
    expect(optOutRes.chapters[1]?.writerError).toBeUndefined()
  })
})
