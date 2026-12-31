// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AssertLeaseWritableResult, ChapterDraft } from "@/lib/novel/control-plane"
import type { StateBridgeDeps, StateOp, StateResponse } from "./state-bridge-types"

const defaultLeaseMock = vi.hoisted(() => ({
  assertLeaseWritable: vi.fn(
    async (_pp: string, input: { resource: string }): Promise<AssertLeaseWritableResult> => ({
      ok: true,
      leaseEnforced: false,
      resource: input.resource,
    }),
  ),
}))

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    assertLeaseWritable: (...args: Parameters<typeof actual.assertLeaseWritable>) =>
      defaultLeaseMock.assertLeaseWritable(...args),
  }
})

import {
  dispatchWithBridgeTelemetry,
  enforceBridgeWriteLeaseIfNeeded,
  extractTelemetryOutcomeAndGates,
  resolveBridgeTelemetryStage,
} from "./state-bridge-telemetry"

type TelemetryEvent = Parameters<NonNullable<StateBridgeDeps["recordPipelineTelemetry"]>>[1]

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_uuid_01",
    chapterName: "第18章 风起云涌.md",
    content: "正文",
    createdAt: 1_700_000_000_000,
    status: "draft",
    ...overrides,
  }
}

function makeDeps(overrides: Partial<StateBridgeDeps> = {}): StateBridgeDeps {
  return {
    readProjectPath: () => "/books/demo",
    loadStatus: async () => null,
    listChapters: async () => [],
    readFileText: async () => "",
    readSetting: () => null,
    writeSetting: async (_k, v) => v,
    startPipeline: () => ({ ok: false }),
    startPipelineBatch: () => ({ ok: false }),
    startDirectorAdvance: () => ({ ok: false }),
    startOutlineGeneration: () => ({ ok: false }),
    upsertCharacter: async () => ({}),
    readPipeline: () => null,
    writeChapterDraft: async () => ({}),
    resolveFormalPath: () => ({}),
    ...overrides,
  }
}

function conflictLease(resource: string, holder = "other-holder"): AssertLeaseWritableResult {
  return {
    ok: false,
    code: "LEASE_CONFLICT",
    resource,
    activeLease: {
      resource,
      holder,
      etag: "etag-other",
      acquiredAt: 1_700_000_000_000,
      renewedAt: 1_700_000_000_000,
      expiresAt: 1_700_000_600_000,
      revision: 1,
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("state-bridge-telemetry coverage: resolveBridgeTelemetryStage & extractTelemetryOutcomeAndGates", () => {
  it("maps all 6 telemetry ops and returns undefined for non-telemetry ops", () => {
    const expected: Array<[StateOp, string | undefined]> = [
      ["draft-write", "draft"],
      ["gate-check-mechanical", "gate"],
      ["draft-record-review", "blind_review"],
      ["draft-patch", "patch"],
      ["draft-accept", "commit"],
      ["chapter_commit_bundle", "commit"],
      ["get", undefined],
      ["chapter-list", undefined],
    ]
    for (const [op, stage] of expected) {
      expect(resolveBridgeTelemetryStage(op)).toBe(stage)
    }
  })

  it("extracts outcomes for failed responses, non-record values, value.ok=false, mechanical gates, and review verdicts", () => {
    // 1) !response.ok：含各种前缀与无前缀回退
    expect(
      extractTelemetryOutcomeAndGates("draft-write", { ok: false, error: "LEASE_CONFLICT: held" }),
    ).toEqual({ outcome: "fail", blockingGates: ["LEASE_CONFLICT"] })
    expect(
      extractTelemetryOutcomeAndGates("draft-write", { ok: false, error: "TIMEOUT(5000ms)" }),
    ).toEqual({ outcome: "fail", blockingGates: ["TIMEOUT"] })
    expect(
      extractTelemetryOutcomeAndGates("draft-write", { ok: false, error: "纯中文错误，无错误码" }),
    ).toEqual({ outcome: "fail", blockingGates: ["draft-write"] })
    expect(
      extractTelemetryOutcomeAndGates("draft-write", { ok: false, error: "   " }),
    ).toEqual({ outcome: "fail", blockingGates: ["draft-write"] })

    // 2) response.ok && value 非 plain record
    for (const nonRec of [null, undefined, "ok", 42, []]) {
      expect(extractTelemetryOutcomeAndGates("draft-write", { ok: true, value: nonRec })).toEqual({
        outcome: "pass",
        blockingGates: [],
      })
    }

    // 3) response.ok && value.ok === false
    expect(
      extractTelemetryOutcomeAndGates("chapter_commit_bundle", {
        ok: true,
        value: { ok: false, rolledBack: true, error: "SNAP_ERR: boom" },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["SNAP_ERR"] })
    expect(
      extractTelemetryOutcomeAndGates("chapter_commit_bundle", {
        ok: true,
        value: { ok: false, rolledBack: true, error: "无前缀" },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["chapter_commit_bundle_rolled_back"] })
    expect(
      extractTelemetryOutcomeAndGates("chapter_commit_bundle", {
        ok: true,
        value: { ok: false, rolledBack: false },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["chapter_commit_bundle_failed"] })

    // 4) gate-check-mechanical 全路径：blockingCodes 去重与 10 上限、issues 过滤、summary 兜底、p0Count/p1ErrorCount/passed=false 兜底标签
    const manyCodes = Array.from({ length: 12 }, (_, i) => `CODE_${i}`)
    const mechCapped = extractTelemetryOutcomeAndGates("gate-check-mechanical", {
      ok: true,
      value: {
        summary: { verdict: "FAIL", blockingGate: "tail_gate", p0ErrorCount: 1 },
        blockingCodes: [null, "  ", "CODE_0", ...manyCodes],
        issues: [
          null,
          { code: "EXTRA_1", severity: "error", priority: "P1" },
          { code: "EXTRA_2", severity: "warn", priority: "P0" },
        ],
      },
    })
    expect(mechCapped.outcome).toBe("fail")
    expect(mechCapped.blockingGates).toHaveLength(10)
    expect(mechCapped.blockingGates[0]).toBe("CODE_0")

    // 无 code 时分别回退 mechanical_gate_p0 / mechanical_gate_p1 / mechanical_gate_fail
    expect(
      extractTelemetryOutcomeAndGates("gate-check-mechanical", {
        ok: true,
        value: { p0Count: 2 },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["mechanical_gate_p0"] })
    expect(
      extractTelemetryOutcomeAndGates("gate-check-mechanical", {
        ok: true,
        value: { summary: { p1ErrorCount: 1 } },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["mechanical_gate_p1"] })
    expect(
      extractTelemetryOutcomeAndGates("gate-check-mechanical", {
        ok: true,
        value: { passed: false, issues: [{ code: "ign", severity: "warn", priority: "P2" }] },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["mechanical_gate_fail"] })
    expect(
      extractTelemetryOutcomeAndGates("gate-check-mechanical", {
        ok: true,
        value: { verdict: "pass", summary: { p0ErrorCount: 0, p1ErrorCount: 0 } },
      }),
    ).toEqual({ outcome: "pass", blockingGates: [] })

    // 5) draft-record-review 全路径
    expect(
      extractTelemetryOutcomeAndGates("draft-record-review", {
        ok: true,
        value: { passed: false },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["blind_review_fail"] })
    expect(
      extractTelemetryOutcomeAndGates("draft-record-review", {
        ok: true,
        value: { verdict: "reject", blockingGate: "anti_ai" },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["blind_review_anti_ai"] })
    expect(
      extractTelemetryOutcomeAndGates("draft-record-review", {
        ok: true,
        value: { gates: { consistency: "fail" } },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["blind_review_fail"] })
    expect(
      extractTelemetryOutcomeAndGates("draft-record-review", {
        ok: true,
        value: { gates: { anti_ai: "fail" } },
      }),
    ).toEqual({ outcome: "fail", blockingGates: ["blind_review_fail"] })

    // rework 与 manual_review 与 warning+finalize_ready
    expect(
      extractTelemetryOutcomeAndGates("draft-record-review", {
        ok: true,
        value: { verdict: "revise" },
      }),
    ).toEqual({ outcome: "rework", blockingGates: ["blind_review_rework"] })
    expect(
      extractTelemetryOutcomeAndGates("draft-record-review", {
        ok: true,
        value: { overallVerdict: "pass", recommendedAction: "manual_decision_required" },
      }),
    ).toEqual({ outcome: "rework", blockingGates: ["blind_review_manual_review"] })
    expect(
      extractTelemetryOutcomeAndGates("draft-record-review", {
        ok: true,
        value: { overallVerdict: "warning", recommendedAction: "finalize_ready" },
      }),
    ).toEqual({ outcome: "pass", blockingGates: [] })
    expect(
      extractTelemetryOutcomeAndGates("draft-record-review", {
        ok: true,
        value: { overallVerdict: "warning" },
      }),
    ).toEqual({ outcome: "rework", blockingGates: ["blind_review_rework"] })

    // 其他 op 正常通过
    expect(
      extractTelemetryOutcomeAndGates("draft-patch", { ok: true, value: { ok: true } }),
    ).toEqual({ outcome: "pass", blockingGates: [] })
  })
})

describe("state-bridge-telemetry coverage: dispatchWithBridgeTelemetry single & minorPatch & failureCategory", () => {
  it("skips recording when recorder or projectPath is absent, handles thrown errors and undefined response fallback", async () => {
    const resNoRec = await dispatchWithBridgeTelemetry(
      { id: "1", op: "draft-write", params: { chapterNumber: 5 } },
      makeDeps(),
      async () => [],
      "draft",
      async () => ({ ok: true, value: {} }),
    )
    expect(resNoRec.ok).toBe(true)

    const recorded: TelemetryEvent[] = []
    const recordPipelineTelemetry = vi.fn(async (_pp: string, ev: TelemetryEvent) => {
      recorded.push(ev)
      return {}
    })

    // 空项目路径或 undefined 不记录
    await dispatchWithBridgeTelemetry(
      { id: "2", op: "draft-write", params: { chapterNumber: 5 } },
      makeDeps({ readProjectPath: () => "   ", recordPipelineTelemetry }),
      async () => [],
      "draft",
      async () => ({ ok: true, value: {} }),
    )
    await dispatchWithBridgeTelemetry(
      { id: "2b", op: "draft-write", params: { chapterNumber: 5 } },
      makeDeps({ readProjectPath: () => undefined as unknown as string, recordPipelineTelemetry }),
      async () => [],
      "draft",
      async () => ({ ok: true, value: {} }),
    )
    expect(recorded).toHaveLength(0)

    // run 抛出非 Error 字符串，finally 记 fail 且按中文“超时”归类 infra
    await expect(
      dispatchWithBridgeTelemetry(
        { id: "3", op: "draft-write", params: { chapter: 6 } },
        makeDeps({ recordPipelineTelemetry }),
        async () => [],
        "draft",
        async () => {
          throw "网络超时了"
        },
      ),
    ).rejects.toBe("网络超时了")

    // run 返回 undefined（极端防御分支） -> fallback "unknown_error"，归类 infra
    await dispatchWithBridgeTelemetry(
      { id: "4", op: "draft-write", params: { chapterNumber: 7 } },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "draft",
      async () => undefined as unknown as StateResponse,
    )

    // 非 infra 错误 -> 归类 content
    await dispatchWithBridgeTelemetry(
      { id: "5", op: "gate-check-mechanical", params: { chapterNumber: 8 } },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "gate",
      async () => ({
        ok: true,
        value: {
          verdict: "fail",
          blockingCodes: ["TIMEOUT", "CONSISTENCY_P0"],
          error: "普通一致性冲突",
        },
      }),
    )

    // recorder 抛错时吞掉错误，不阻断主响应
    const throwingRecorder = vi.fn(async () => {
      throw new Error("TELEMETRY_DISK_FULL")
    })
    const okDespiteTelemetryErr = await dispatchWithBridgeTelemetry(
      { id: "6", op: "draft-write", params: { chapterNumber: 9 } },
      makeDeps({ recordPipelineTelemetry: throwingRecorder }),
      async () => [],
      "draft",
      async () => ({ ok: true, value: { saved: true } }),
    )
    expect(okDespiteTelemetryErr).toEqual({ ok: true, value: { saved: true } })

    expect(recorded).toHaveLength(3)
    expect(recorded[0]).toMatchObject({ chapterNumber: 6, outcome: "fail", failureCategory: "infra" })
    expect(recorded[1]).toMatchObject({ chapterNumber: 7, outcome: "fail", blockingGates: ["draft-write"], failureCategory: "content" })
    expect(recorded[2]).toMatchObject({ chapterNumber: 8, outcome: "fail", failureCategory: "content" })
  })

  it("resolves chapterNumber from params, response target/value, draftIds, readDraft, listDrafts, fallbackListDrafts, and handles lookup errors", async () => {
    const recorded: TelemetryEvent[] = []
    const recordPipelineTelemetry = vi.fn(async (_pp: string, ev: TelemetryEvent) => {
      recorded.push(ev)
      return {}
    })

    // 1) params.draftId 含章号（匹配 ^(?:chapter|ch)）
    await dispatchWithBridgeTelemetry(
      { id: "c1", op: "draft-patch", params: { draftId: "ch21-v1" } },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "patch",
      async () => ({ ok: true, value: "not-a-record" }),
    )

    // 2) response.value.target.number
    await dispatchWithBridgeTelemetry(
      { id: "c2", op: "draft-accept", params: {} },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "commit",
      async () => ({ ok: true, value: { target: { number: 22 } } }),
    )

    // 3) response.value.target.chapterName
    await dispatchWithBridgeTelemetry(
      { id: "c3", op: "draft-accept" },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "commit",
      async () => ({ ok: true, value: { target: { chapterName: "第23章.md" } } }),
    )

    // 4) response.value.chapterName
    await dispatchWithBridgeTelemetry(
      { id: "c4", op: "draft-write", params: { chapterNumber: 0 } },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "draft",
      async () => ({ ok: true, value: { chapterName: "第24章.md" } }),
    )

    // 5) response.value.draftId + deps.listDrafts 反查
    const d25 = makeDraft({ id: "uuid_25", chapterName: "第25章.md" })
    await dispatchWithBridgeTelemetry(
      { id: "c5", op: "draft-write", params: {} },
      makeDeps({
        listDrafts: async () => [d25],
        recordPipelineTelemetry,
      }),
      async () => [],
      "draft",
      async () => ({ ok: true, value: { draftId: "uuid_25" } }),
    )

    // 6) params.draftIds（首元素为空白，次元素有效）走 fallbackListDrafts（单元素不进 batch）
    const d26 = makeDraft({ id: "uuid_26", chapterName: "第26章.md" })
    await dispatchWithBridgeTelemetry(
      { id: "c6", op: "draft-accept", params: { draftIds: ["  ", "uuid_26"] } },
      makeDeps({ recordPipelineTelemetry }),
      async () => [d26],
      "commit",
      async () => ({ ok: true, value: {} }),
    )

    // 7) 无 draftId 且无章号（含全空白 draftIds + 非 plain record 响应、以及无 listDrafts/fallbackListDrafts） -> 不记录
    await dispatchWithBridgeTelemetry(
      { id: "c7", op: "draft-write", params: {} },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "draft",
      async () => ({ ok: true, value: {} }),
    )
    await dispatchWithBridgeTelemetry(
      { id: "c7b", op: "draft-accept", params: { draftIds: ["   "] } },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "commit",
      async () => ({ ok: true, value: null }),
    )
    await dispatchWithBridgeTelemetry(
      { id: "c7c", op: "draft-patch", params: { draftId: "uuid_no_lister" } },
      makeDeps({ recordPipelineTelemetry }),
      undefined as unknown as () => Promise<ChapterDraft[]>,
      "patch",
      async () => ({ ok: true, value: {} }),
    )
    await dispatchWithBridgeTelemetry(
      { id: "c7d", op: "draft-patch", params: { draftId: "uuid_not_in_list" } },
      makeDeps({ listDrafts: async () => [], recordPipelineTelemetry }),
      async () => [],
      "patch",
      async () => ({ ok: true, value: {} }),
    )

    // 8) readDraft 返回 null 或抛错 -> 不记录且不抛错
    await dispatchWithBridgeTelemetry(
      { id: "c8", op: "draft-patch", params: { draftId: "uuid_missing" } },
      makeDeps({
        readDraft: async () => null,
        recordPipelineTelemetry,
      }),
      async () => [],
      "patch",
      async () => ({ ok: true, value: {} }),
    )
    await dispatchWithBridgeTelemetry(
      { id: "c9", op: "draft-patch", params: { draftId: "uuid_boom" } },
      makeDeps({
        readDraft: async () => {
          throw new Error("READ_DRAFT_ERR")
        },
        recordPipelineTelemetry,
      }),
      async () => [],
      "patch",
      async () => ({ ok: true, value: {} }),
    )

    expect(recorded.map((e) => e.chapterNumber)).toEqual([21, 22, 23, 24, 25, 26])
  })

  it("covers all minorPatch edit formats (find/replace, oldText/newText, replacement lines, response fallback, rejections)", async () => {
    const recorded: TelemetryEvent[] = []
    const recordPipelineTelemetry = vi.fn(async (_pp: string, ev: TelemetryEvent) => {
      recorded.push(ev)
      return {}
    })
    const deps = makeDeps({ recordPipelineTelemetry })

    const runPatch = async (params: Record<string, unknown>, value: unknown) => {
      await dispatchWithBridgeTelemetry(
        { id: "p", op: "draft-patch", params: { chapterNumber: 30, ...params } },
        deps,
        async () => [],
        "patch",
        async () => ({ ok: true, value }),
      )
    }

    // 1) find/replace 局部小改动（含公共前后缀）-> true
    await runPatch(
      { edits: [{ find: "他拿起旧剑走向前", replace: "他拿起新剑走向前" }] },
      { ok: true, deltaChars: 0 },
    )
    // 2) replacement 单行 / 跨1行（合法）-> true
    await runPatch(
      {
        edits: [
          { replacement: "短句" },
          { startLine: 3, endLine: 4, replacement: "微调" },
        ],
      },
      { ok: true },
    )
    // 3) replacement 跨 > 1 行 -> undefined
    await runPatch(
      { edits: [{ startLine: 1, endLine: 5, replacement: "短句" }] },
      { ok: true },
    )
    // 4) edits > 2 条 -> undefined
    await runPatch(
      {
        edits: [
          { find: "a", replace: "b" },
          { find: "c", replace: "d" },
          { find: "e", replace: "f" },
        ],
      },
      { ok: true },
    )
    // 5) 非法 edit 对象（null 或未知字段）-> undefined
    await runPatch({ edits: [null] }, { ok: true })
    await runPatch({ edits: [{ foo: "bar" }] }, { ok: true })
    // 6) changedChars <= 12 但 reported deltaChars > 10 -> undefined
    await runPatch({ edits: [{ find: "旧", replace: "新" }] }, { ok: true, deltaChars: -15 })
    // 7) value.rejected === true -> undefined
    await runPatch({ edits: [{ find: "旧", replace: "新" }] }, { ok: true, rejected: true })
    // 8) 无 edits，走 response fallback：满足条件 -> true；不满足 -> undefined；以及 payload.params 省略
    await runPatch({}, { editsApplied: 2, deltaChars: -10 })
    await runPatch({}, { editsApplied: 3, deltaChars: 0 })
    await runPatch({}, { editsApplied: 1, deltaChars: 11 })
    await dispatchWithBridgeTelemetry(
      { id: "p-noparams", op: "draft-patch" },
      deps,
      async () => [],
      "patch",
      async () => ({ ok: true, value: { chapterNumber: 30, editsApplied: 1, deltaChars: 0 } }),
    )

    expect(recorded.map((e) => e.minorPatch)).toEqual([
      true,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      true,
    ])
  })
})

describe("state-bridge-telemetry coverage: batch results & draftIds & write leases", () => {
  it("handles batch results with mixed items, draftId cache, error fallbacks, and recorder errors", async () => {
    const recorded: TelemetryEvent[] = []
    let callCount = 0
    const recordPipelineTelemetry = vi.fn(async (_pp: string, ev: TelemetryEvent) => {
      callCount += 1
      if (callCount === 2) throw new Error("BATCH_RECORDER_ERR")
      recorded.push(ev)
      return {}
    })

    const listDraftsSpy = vi.fn(async () => [
      makeDraft({ id: "uuid_a", chapterName: "第41章.md" }),
      makeDraft({ id: "uuid_b", chapterName: "第42章.md" }),
    ])

    await dispatchWithBridgeTelemetry(
      { id: "b1", op: "draft-accept", params: {} },
      makeDeps({
        listDrafts: listDraftsSpy,
        recordPipelineTelemetry,
      }),
      async () => [],
      "commit",
      async () => ({
        ok: true,
        value: {
          results: [
            null, // 非 plain record 跳过
            { chapterName: "第40章.md", ok: true, durationMs: 50.6 },
            { draftId: "uuid_a", ok: false, error: "无前缀失败" }, // 触发 recorder 抛错被吞，不中断后续
            { draftId: "uuid_b", ok: false, error: "ETIMEDOUT: 超时", durationMs: -5 }, // 命中 listDrafts 缓存，负 durationMs 回退均摊
            { draftId: "uuid_missing", ok: true }, // 找不到章号跳过
            { draftId: "chapter-43", ok: true }, // 直接从 draftId 解析章号
          ],
        },
      }),
    )

    // cachedDrafts.list 保证 listDrafts 只被调用 1 次
    expect(listDraftsSpy).toHaveBeenCalledTimes(1)
    expect(recorded).toHaveLength(3)
    expect(recorded[0]).toMatchObject({ chapterNumber: 40, outcome: "pass", durationMs: 51 })
    expect(recorded[1]).toMatchObject({
      chapterNumber: 42,
      outcome: "fail",
      blockingGates: ["ETIMEDOUT"],
      failureCategory: "infra",
    })
    expect(recorded[2]).toMatchObject({ chapterNumber: 43, outcome: "pass" })

    // results 全部无法解析 -> 返回 null 并回退到 params.draftIds 批量拆分（含空白/去重/失败响应）
    recorded.length = 0
    callCount = 0
    const readDraftSpy = vi.fn(async (_pp: string, id: string) => {
      if (id === "u50") return makeDraft({ id: "u50", chapterName: "第50章.md" })
      if (id === "u51") return makeDraft({ id: "u51", chapterName: "第51章.md" })
      if (id === "u_err") throw new Error("DRAFT_LOOKUP_ERR")
      return null
    })
    await dispatchWithBridgeTelemetry(
      {
        id: "b2",
        op: "draft-accept",
        params: { draftIds: ["  ", "u50", "u50", "u51", "u_err", "u_none"] },
      },
      makeDeps({
        readDraft: readDraftSpy,
        recordPipelineTelemetry,
      }),
      async () => [],
      "commit",
      async () => ({ ok: false, error: "LEASE_CONFLICT: busy", value: { results: [null, { ok: true }] } }),
    )
    expect(recorded).toHaveLength(1) // call 2 threw BATCH_RECORDER_ERR
    expect(recorded[0]).toMatchObject({
      chapterNumber: 50,
      outcome: "fail",
      blockingGates: ["LEASE_CONFLICT"],
      failureCategory: "infra",
    })

    // results 全项无法解析且无 draftIds -> 回退单条且跳过记录
    recorded.length = 0
    callCount = 10
    await dispatchWithBridgeTelemetry(
      { id: "b2b", op: "draft-accept", params: {} },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "commit",
      async () => ({ ok: true, value: { results: [null, { ok: true }] } }),
    )
    expect(recorded).toHaveLength(0)

    // params.draftIds 全部解析出 <= 1 章且无任何 listFn 时返回 null 回退单条
    recorded.length = 0
    callCount = 10
    await dispatchWithBridgeTelemetry(
      {
        id: "b3",
        op: "draft-accept",
        params: { draftIds: ["unknown_1", "unknown_2"] },
      },
      makeDeps({ recordPipelineTelemetry }),
      undefined as unknown as () => Promise<ChapterDraft[]>,
      "commit",
      async () => ({ ok: true, value: { ok: false, error: "batch err" } }),
    )
    expect(recorded).toHaveLength(0)

    // params.draftIds 成功响应且 value.ok === false，解析出 2 章
    await dispatchWithBridgeTelemetry(
      {
        id: "b4",
        op: "draft-accept",
        params: { draftIds: ["ch60", "ch61"] },
      },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
      "commit",
      async () => ({ ok: true, value: { ok: false, error: "COMMIT_ABORTED: partial" } }),
    )
    expect(recorded).toHaveLength(2)
    expect(recorded.map((e) => e.chapterNumber)).toEqual([60, 61])
    expect(recorded[0]).toMatchObject({ outcome: "fail", blockingGates: ["COMMIT_ABORTED"], failureCategory: "content" })
  })

  it("enforces write leases across exempt ops, empty paths, actor fallback, multi-resource checks, and default assertLeaseWritable", async () => {
    const checkSpy = vi.fn(
      async (_pp: string, input: { resource: string; holder?: string; etag?: string }): Promise<AssertLeaseWritableResult> => ({
        ok: true,
        leaseEnforced: true,
        resource: input.resource,
      }),
    )

    // 1) 非写租约 op 直接跳过
    await enforceBridgeWriteLeaseIfNeeded({ id: "l1", op: "get" }, makeDeps({ assertLeaseWritable: checkSpy }))
    expect(checkSpy).not.toHaveBeenCalled()

    // 2) 潜在写租约 op 但 dryRun / read-only operation 免检
    await enforceBridgeWriteLeaseIfNeeded(
      { id: "l2", op: "workflow.remaster_campaign", params: { operation: "list" } },
      makeDeps({ assertLeaseWritable: checkSpy }),
    )
    await enforceBridgeWriteLeaseIfNeeded(
      { id: "l3", op: "planning.reanchor_outline", params: { dryRun: true } },
      makeDeps({ assertLeaseWritable: checkSpy }),
    )
    expect(checkSpy).not.toHaveBeenCalled()

    // 3) 空项目路径或 undefined 直接跳过
    await enforceBridgeWriteLeaseIfNeeded(
      { id: "l4", op: "character-upsert", params: {} },
      makeDeps({ readProjectPath: () => "  ", assertLeaseWritable: checkSpy }),
    )
    await enforceBridgeWriteLeaseIfNeeded(
      { id: "l4b", op: "character-upsert", params: {} },
      makeDeps({ readProjectPath: () => undefined as unknown as string, assertLeaseWritable: checkSpy }),
    )
    expect(checkSpy).not.toHaveBeenCalled()

    // 4) canon.auto_supersede_plan 未传 leaseHolder 时回退 params.actor，并透传 leaseEtag
    await enforceBridgeWriteLeaseIfNeeded(
      {
        id: "l5",
        op: "canon.auto_supersede_plan",
        params: { dryRun: false, actor: "auto-bot", leaseEtag: "etag-1" },
      },
      makeDeps({ assertLeaseWritable: checkSpy }),
    )
    expect(checkSpy).toHaveBeenCalledWith("/books/demo", {
      resource: "canon",
      holder: "auto-bot",
      etag: "etag-1",
    })

    // 5) 多资源（planning + canon）：首个通过、第二个冲突抛 LEASE_CONFLICT
    const seen: string[] = []
    await expect(
      enforceBridgeWriteLeaseIfNeeded(
        {
          id: "l6",
          op: "snapshot-repair-ledger-hygiene",
          params: { dryRun: false, leaseHolder: "writer-1" },
        },
        makeDeps({
          assertLeaseWritable: async (_pp, input) => {
            seen.push(input.resource)
            return input.resource === "canon"
              ? conflictLease("canon", "canon-holder")
              : { ok: true, leaseEnforced: true, resource: input.resource }
          },
        }),
      ),
    ).rejects.toThrow("LEASE_CONFLICT")
    expect(seen).toEqual(["planning", "canon"])

    // 6) 未注入 deps.assertLeaseWritable 时走默认 assertLeaseWritable
    await enforceBridgeWriteLeaseIfNeeded(
      { id: "l7", op: "character-upsert", params: { leaseHolder: "me" } },
      makeDeps(),
    )
    expect(defaultLeaseMock.assertLeaseWritable).toHaveBeenCalledWith("/books/demo", {
      resource: "planning",
      holder: "me",
    })
  })
})
