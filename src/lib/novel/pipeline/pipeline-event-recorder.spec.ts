/**
 * pipeline-event-recorder.spec — 写作管线全生命周期事件 & 闭环遥测测试。
 */
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  emitClosureToolTelemetry,
  emitPipelineStageEvent,
  recordPipelineRunEvents,
  recordStageHeatMetric,
  STAGE_HEAT_MODULE,
  resolvePositiveChapterNumber,
} from "./pipeline-event-recorder"
import { setModuleHeatSink, type ModuleHit } from "../telemetry/module-heat"
import { createRunEventLedger } from "./run-event-ledger"

afterEach(() => {
  setModuleHeatSink(null)
})

describe("pipeline-event-recorder", () => {
  it("resolvePositiveChapterNumber 解析数字、章节字符串与非法输入", () => {
    expect(resolvePositiveChapterNumber(0)).toBe(0)
    expect(resolvePositiveChapterNumber(4)).toBe(4)
    expect(resolvePositiveChapterNumber(4.8)).toBeUndefined()
    expect(resolvePositiveChapterNumber("chapter-3")).toBe(3)
    expect(resolvePositiveChapterNumber("chapter_15")).toBe(15)
    expect(resolvePositiveChapterNumber("第 12 章")).toBe(12)
    expect(resolvePositiveChapterNumber(" 7 ")).toBe(7)
    expect(resolvePositiveChapterNumber(-1)).toBeUndefined()
    expect(resolvePositiveChapterNumber(Number.NaN)).toBeUndefined()
    expect(resolvePositiveChapterNumber("prologue")).toBeUndefined()
    expect(resolvePositiveChapterNumber(undefined)).toBeUndefined()
  })

  it("recordStageHeatMetric 映射阶段模块、记录耗时并将 partial 标为 ok=false", () => {
    const hits: ModuleHit[] = []
    setModuleHeatSink((hit) => hits.push(hit))

    recordStageHeatMetric({
      stage: "write_llm",
      latencyMs: 320.6,
      partial: false,
      chapterId: "chapter-2",
    })
    recordStageHeatMetric({
      stage: "kb_rebuild",
      latencyMs: 90,
      partial: true,
    })
    recordStageHeatMetric({
      stage: "non_existent_stage",
      latencyMs: 10,
    })

    expect(hits).toHaveLength(2)
    expect(hits[0]).toMatchObject({
      path: STAGE_HEAT_MODULE.write_llm.path,
      ok: true,
      ms: 321,
      detail: `${STAGE_HEAT_MODULE.write_llm.detail} (chapter-2)`,
    })
    expect(hits[1]).toMatchObject({
      path: STAGE_HEAT_MODULE.kb_rebuild.path,
      ok: false,
      ms: 90,
      detail: STAGE_HEAT_MODULE.kb_rebuild.detail,
    })
  })

  it("recordPipelineRunEvents 与 emitPipelineStageEvent 走注入 appendEvents 且异常非致命", async () => {
    const hits: ModuleHit[] = []
    setModuleHeatSink((hit) => hits.push(hit))

    const appendEvents = vi.fn(async () => createRunEventLedger())
    const ok = await emitPipelineStageEvent(
      {
        projectPath: "/proj",
        kind: "stage",
        actor: "system",
        chapterId: "第 5 章",
        modulePath: "src/lib/novel/chapter/deep-chapter-generation.ts",
        ok: true,
        ms: 145.4,
        detail: "stage:draft",
        payload: { stage: "draft" },
        ts: "2026-12-03T10:00:00.000Z",
      },
      { appendEvents },
    )

    expect(ok).toBe(true)
    expect(appendEvents).toHaveBeenCalledTimes(1)
    expect(appendEvents).toHaveBeenCalledWith(
      expect.any(Object),
      "/proj",
      [
        {
          ts: "2026-12-03T10:00:00.000Z",
          kind: "stage",
          actor: "system",
          chapterId: 5,
          evidenceRefs: [],
          payload: { stage: "draft" },
        },
      ],
    )
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({
      path: "src/lib/novel/chapter/deep-chapter-generation.ts",
      ok: true,
      ms: 145,
      detail: "stage:draft",
    })

    const failingAppend = vi.fn(async () => {
      throw new Error("disk read-only")
    })
    const failed = await recordPipelineRunEvents(
      "/proj",
      [{ ts: "2026-12-03T10:00:00.000Z", kind: "generate", actor: "writer", evidenceRefs: [] }],
      { appendEvents: failingAppend },
    )
    expect(failed).toBe(false)
  })

  it("emitClosureToolTelemetry 记录闭环模块与目标模块热度，并仅在提供 kind 时写账本", async () => {
    const hits: ModuleHit[] = []
    setModuleHeatSink((hit) => hits.push(hit))
    const appendEvents = vi.fn(async () => createRunEventLedger())

    await emitClosureToolTelemetry(
      {
        projectPath: "/proj",
        modulePath: "src/lib/novel/export-kit/export.ts",
        startedAtMs: Date.now() - 25,
        ok: true,
        detail: "export_book ok",
        kind: "stage",
        actor: "system",
        chapterId: "chapter-8",
        payload: { stage: "deliver" },
      },
      { appendEvents },
    )

    expect(hits.map((h) => h.path)).toEqual([
      "src/lib/novel/control-plane/main-control-closure-tools.ts",
      "src/lib/novel/export-kit/export.ts",
    ])
    expect(typeof hits[0]?.ms).toBe("number")
    expect(hits[0]?.ok).toBe(true)
    expect(appendEvents).toHaveBeenCalledTimes(1)

    // 未指定 kind 时仅记录模块热度，不写 run-events
    await emitClosureToolTelemetry(
      {
        projectPath: "/proj",
        modulePath: "src/lib/novel/control-plane/main-control-closure-tools.ts",
        startedAtMs: Date.now(),
        ok: false,
        detail: "record_review warn",
      },
      { appendEvents },
    )
    expect(hits).toHaveLength(3)
    expect(appendEvents).toHaveBeenCalledTimes(1)
  })

  it("空白 projectPath 拒绝写入且不发模块热度事件", async () => {
    const hits: ModuleHit[] = []
    setModuleHeatSink((hit) => hits.push(hit))
    const appendEvents = vi.fn(async () => createRunEventLedger())

    const batchOk = await recordPipelineRunEvents(
      "   ",
      [{ ts: "2026-12-03T10:00:00.000Z", kind: "generate", actor: "writer", evidenceRefs: [] }],
      { appendEvents },
    )
    const stageOk = await emitPipelineStageEvent(
      {
        projectPath: "   ",
        kind: "stage",
        actor: "system",
        modulePath: "src/lib/novel/chapter/deep-chapter-generation.ts",
      },
      { appendEvents },
    )
    await emitClosureToolTelemetry(
      {
        projectPath: "\t ",
        modulePath: "src/lib/novel/export-kit/export.ts",
        startedAtMs: Date.now(),
        ok: true,
        detail: "noop",
        kind: "stage",
      },
      { appendEvents },
    )

    expect(batchOk).toBe(false)
    expect(stageOk).toBe(false)
    expect(appendEvents).not.toHaveBeenCalled()
    expect(hits).toHaveLength(0)
  })
})
