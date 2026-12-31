// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Direct unit tests for all 8 exported Phase-2 moat MCP handlers in `moat-handlers.ts`
 * plus chapter delete / rename / rollback linkage invariants (#203.13).
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StateBridgeDeps } from "./state-bridge-types"

const domainMocks = vi.hoisted(() => ({
  upsertDeclarativeInvariants: vi.fn(),
  upsertSecrecyLocks: vi.fn(),
  loadSecrecyLocks: vi.fn(),
  evaluateSecrecyLocks: vi.fn(),
  scanProjectMacroFatigue: vi.fn(),
  upsertPacingBlueprint: vi.fn(),
  auditProjectPacingCadence: vi.fn(),
  loadForeshadowingTracker: vi.fn(),
  getForeshadowingWatermark: vi.fn(),
  buildUpcomingForeshadowingCalendar: vi.fn(),
  auditProjectCharacterVoices: vi.fn(),
  formatCharacterVoiceAuditDigest: vi.fn(),
  suggestProjectCastCallbacks: vi.fn(),
  castCallbacksToContextText: vi.fn(),
}))

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    upsertDeclarativeInvariants: domainMocks.upsertDeclarativeInvariants,
    upsertSecrecyLocks: domainMocks.upsertSecrecyLocks,
    loadSecrecyLocks: domainMocks.loadSecrecyLocks,
    evaluateSecrecyLocks: domainMocks.evaluateSecrecyLocks,
  }
})

vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    scanProjectMacroFatigue: domainMocks.scanProjectMacroFatigue,
    auditProjectCharacterVoices: domainMocks.auditProjectCharacterVoices,
    formatCharacterVoiceAuditDigest: domainMocks.formatCharacterVoiceAuditDigest,
  }
})

vi.mock("@/lib/novel/planning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning")>()
  return {
    ...actual,
    upsertPacingBlueprint: domainMocks.upsertPacingBlueprint,
    auditProjectPacingCadence: domainMocks.auditProjectPacingCadence,
    suggestProjectCastCallbacks: domainMocks.suggestProjectCastCallbacks,
    castCallbacksToContextText: domainMocks.castCallbacksToContextText,
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: domainMocks.loadForeshadowingTracker,
    getForeshadowingWatermark: domainMocks.getForeshadowingWatermark,
    buildUpcomingForeshadowingCalendar: domainMocks.buildUpcomingForeshadowingCalendar,
  }
})

import {
  runAuditPacingCadence,
  runForeshadowingUpcomingCalendar,
  runGateCheckSecrecyLocks,
  runPlanningSuggestCallbacks,
  runPlanningUpsertPacingBlueprint,
  runReviewAuditCharacterVoices,
  runReviewMacroFatigueScan,
  runRulesUpsertInvariants,
} from "./moat-handlers"

function makeDeps(overrides: Partial<StateBridgeDeps> = {}): StateBridgeDeps {
  return {
    listChapters: vi.fn(async () => [
      { name: "第1章 开篇", path: "/proj/wiki/chapters/chapter-001.md", number: 1 },
      { name: "第5章 暗室", path: "/proj/wiki/chapters/chapter-005.md", number: 5 },
    ]),
    readFileText: vi.fn(async () => "林渊推开青铜门，暗室里只余一盏残灯。"),
    readDraft: vi.fn(async () => ({
      id: "draft_ch_005",
      chapterName: "第5章 暗室",
      content: "草稿正文：白鹭的暗记尚未揭晓。",
      status: "pending" as const,
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    })),
    listDrafts: vi.fn(async () => []),
    ...overrides,
  } as unknown as StateBridgeDeps
}

describe("moat-handlers: direct unit coverage for all 8 exported handlers (#203.13)", () => {
  beforeEach(() => {
    for (const fn of Object.values(domainMocks)) fn.mockReset()
  })

  it("1. runRulesUpsertInvariants validates required payload and delegates merge/replace", async () => {
    await expect(runRulesUpsertInvariants("/proj", {})).rejects.toThrow("至少须提供 invariants 或 secrecyLocks")

    domainMocks.upsertDeclarativeInvariants.mockResolvedValue({ schemaVersion: 1, rules: ["r1"] })
    domainMocks.upsertSecrecyLocks.mockResolvedValue({ schemaVersion: 1, locks: [{ id: "lock-1" }] })

    const res = await runRulesUpsertInvariants("/proj", {
      merge: false,
      invariants: { currency: "银两" },
      secrecyLocks: [{ id: "lock-1", secret: "真凶身份", revealChapter: 20 }],
    })
    expect(res).toMatchObject({
      ok: true,
      projectPath: "/proj",
      merge: false,
      invariants: { schemaVersion: 1, rules: ["r1"] },
      secrecyLocks: { schemaVersion: 1, locks: [{ id: "lock-1" }] },
    })
    expect(domainMocks.upsertDeclarativeInvariants).toHaveBeenCalledWith("/proj", { currency: "银两" }, { merge: false })
    expect(domainMocks.upsertSecrecyLocks).toHaveBeenCalledWith(
      "/proj",
      [{ id: "lock-1", secret: "真凶身份", revealChapter: 20 }],
      { merge: false },
    )
  })

  it("2. runGateCheckSecrecyLocks supports text, draftId, chapterNumber and rejects invalid inputs", async () => {
    const deps = makeDeps()
    const fallbackLister = vi.fn(async () => [])
    domainMocks.loadSecrecyLocks.mockResolvedValue({ schemaVersion: 1, locks: [], updatedAt: "2026-12-29T00:00:00Z" })
    domainMocks.evaluateSecrecyLocks.mockReturnValue({ passed: true, violations: [] })

    await expect(runGateCheckSecrecyLocks("/proj", {}, deps, fallbackLister)).rejects.toThrow("必须提供 text、draftId 或 chapterNumber")
    await expect(
      runGateCheckSecrecyLocks("/proj", { draftId: "../evil" }, deps, fallbackLister),
    ).rejects.toThrow("非法 draftId")

    // text + inline locks
    const viaText = await runGateCheckSecrecyLocks(
      "/proj",
      { text: "正文测试", chapterNumber: 3, locks: [{ id: "l1" }] },
      deps,
      fallbackLister,
    )
    expect(viaText).toMatchObject({ ok: true, chapterNumber: 3, passed: true, zeroLlm: true })
    expect(domainMocks.loadSecrecyLocks).not.toHaveBeenCalled()

    // draftId path
    const viaDraft = await runGateCheckSecrecyLocks(
      "/proj",
      { draftId: "draft_ch_005" },
      deps,
      fallbackLister,
    )
    expect(viaDraft).toMatchObject({ ok: true, chapterNumber: 5, passed: true, zeroLlm: true })

    // chapterNumber path (selects 2nd chapter in sorted list)
    const viaChapter = await runGateCheckSecrecyLocks(
      "/proj",
      { chapterNumber: 2 },
      deps,
      fallbackLister,
    )
    expect(viaChapter).toMatchObject({ ok: true, chapterNumber: 5, zeroLlm: true })
    expect(deps.readFileText).toHaveBeenCalledWith("/proj/wiki/chapters/chapter-005.md")
  })

  it("3. runReviewMacroFatigueScan clamps windowChapters into [2, 100]", async () => {
    domainMocks.scanProjectMacroFatigue.mockResolvedValue({ fatigueScore: 0.25, warnings: [] })
    const res = await runReviewMacroFatigueScan("/proj", { chapterNumber: 8, windowChapters: 500 })
    expect(domainMocks.scanProjectMacroFatigue).toHaveBeenCalledWith("/proj", {
      chapterNumber: 8,
      windowChapters: 100,
    })
    expect(res).toMatchObject({ ok: true, fatigueScore: 0.25, zeroLlm: true })
  })

  it("4. runPlanningUpsertPacingBlueprint rejects non-object blueprint and delegates upsert", async () => {
    await expect(runPlanningUpsertPacingBlueprint("/proj", { blueprint: null })).rejects.toThrow("必须提供 blueprint 对象")
    await expect(runPlanningUpsertPacingBlueprint("/proj", { blueprint: [] })).rejects.toThrow("必须提供 blueprint 对象")

    domainMocks.upsertPacingBlueprint.mockResolvedValue({ schemaVersion: 1, volumes: [] })
    const res = await runPlanningUpsertPacingBlueprint("/proj", {
      blueprint: { targetPeakInterval: 10 },
      merge: true,
    })
    expect(res).toMatchObject({ ok: true, merge: true, blueprint: { schemaVersion: 1, volumes: [] } })
  })

  it("5. runAuditPacingCadence forwards valid integer chapterNumber/volumeNumber", async () => {
    domainMocks.auditProjectPacingCadence.mockResolvedValue({ cadenceStatus: "healthy", alerts: [] })
    const res = await runAuditPacingCadence("/proj", { chapterNumber: 12, volumeNumber: 2 })
    expect(domainMocks.auditProjectPacingCadence).toHaveBeenCalledWith("/proj", {
      chapterNumber: 12,
      volumeNumber: 2,
    })
    expect(res).toMatchObject({ ok: true, cadenceStatus: "healthy", zeroLlm: true })
  })

  it("6. runForeshadowingUpcomingCalendar infers latest chapter and respects aheadChapters clamp", async () => {
    const deps = makeDeps()
    domainMocks.loadForeshadowingTracker.mockResolvedValue({ items: [{ id: "f1", plantedChapter: 2 }] })
    domainMocks.getForeshadowingWatermark.mockReturnValue(2)
    domainMocks.buildUpcomingForeshadowingCalendar.mockReturnValue({ dueSoon: [], overdue: [] })

    const res = await runForeshadowingUpcomingCalendar("/proj", { aheadChapters: 2000 }, deps)
    expect(domainMocks.buildUpcomingForeshadowingCalendar).toHaveBeenCalledWith(
      { items: [{ id: "f1", plantedChapter: 2 }] },
      5,
      1000,
    )
    expect(res).toMatchObject({ ok: true, zeroLlm: true })
  })

  it("7. runReviewAuditCharacterVoices validates draftId, clamps similarityThreshold, and includes digest", async () => {
    const deps = makeDeps()
    const fallbackLister = vi.fn(async () => [])
    domainMocks.auditProjectCharacterVoices.mockResolvedValue({ pairs: [], passed: true })
    domainMocks.formatCharacterVoiceAuditDigest.mockReturnValue("VOICE_DIGEST_OK")

    await expect(
      runReviewAuditCharacterVoices("/proj", { draftId: "bad/id" }, deps, fallbackLister),
    ).rejects.toThrow("非法 draftId")

    const res = await runReviewAuditCharacterVoices(
      "/proj",
      { draftId: "draft_ch_005", windowChapters: 999, similarityThreshold: 1.5 },
      deps,
      fallbackLister,
    )
    expect(domainMocks.auditProjectCharacterVoices).toHaveBeenCalledWith("/proj", {
      chapterNumber: 5,
      chapterText: "草稿正文：白鹭的暗记尚未揭晓。",
      windowChapters: 50,
      similarityThreshold: 0.99,
    })
    expect(res).toMatchObject({ ok: true, digest: "VOICE_DIGEST_OK", zeroLlm: true })
  })

  it("8. runPlanningSuggestCallbacks infers currentChapter, parses targetPeak, and formats contextText", async () => {
    const deps = makeDeps()
    domainMocks.suggestProjectCastCallbacks.mockResolvedValue({ suggestions: [{ name: "苏未晞" }] })
    domainMocks.castCallbacksToContextText.mockReturnValue("CALLBACK_CONTEXT")

    const res = await runPlanningSuggestCallbacks(
      "/proj",
      { targetPeak: "卷末高潮", protagonistName: "林渊", minAbsenceChapters: 4, maxSuggestions: 30 },
      deps,
    )
    expect(domainMocks.suggestProjectCastCallbacks).toHaveBeenCalledWith("/proj", {
      currentChapter: 5,
      targetPeak: "卷末高潮",
      protagonistName: "林渊",
      minAbsenceChapters: 4,
      maxSuggestions: 15,
    })
    expect(res).toMatchObject({ ok: true, contextText: "CALLBACK_CONTEXT", zeroLlm: true })
  })
})

describe("chapter delete / rename / rollback linkage invariants (#203.13)", () => {
  beforeEach(() => {
    for (const fn of Object.values(domainMocks)) fn.mockReset()
  })

  it("tracks chapter delete, rename, and rollback cleanly across listChapters, secrecy check, and calendar watermark", async () => {
    let chapterFiles = [
      { name: "第1章 开篇", path: "/proj/wiki/chapters/chapter-001.md", number: 1, content: "第一章正文" },
      { name: "第2章 迷雾", path: "/proj/wiki/chapters/chapter-002.md", number: 2, content: "第二章正文" },
      { name: "第3章 暗门", path: "/proj/wiki/chapters/chapter-003.md", number: 3, content: "第三章正文" },
    ]
    const snapshot = chapterFiles.map((c) => ({ ...c }))
    const deps = makeDeps({
      listChapters: vi.fn(async () => chapterFiles.map(({ name, path, number }) => ({ name, path, number }))),
      readFileText: vi.fn(async (targetPath: string) => {
        const hit = chapterFiles.find((c) => c.path === targetPath)
        if (!hit) throw new Error(`ENOENT: ${targetPath}`)
        return hit.content
      }),
    })
    domainMocks.loadSecrecyLocks.mockResolvedValue({ schemaVersion: 1, locks: [], updatedAt: "2026-12-29T00:00:00Z" })
    domainMocks.evaluateSecrecyLocks.mockReturnValue({ passed: true, violations: [] })
    domainMocks.loadForeshadowingTracker.mockResolvedValue({ items: [] })
    domainMocks.getForeshadowingWatermark.mockReturnValue(1)
    domainMocks.buildUpcomingForeshadowingCalendar.mockImplementation((_store, currentChapter: number) => ({
      currentChapter,
      dueSoon: [],
    }))

    // 1. Delete chapter 3 -> watermark drops from 3 to 2
    chapterFiles = chapterFiles.filter((c) => c.number !== 3)
    const afterDelete = await runForeshadowingUpcomingCalendar("/proj", {}, deps)
    expect(afterDelete.currentChapter).toBe(2)

    // 2. Rename chapter 2 -> chapter-002-revised.md -> secrecy check reads new renamed path
    chapterFiles = chapterFiles.map((c) =>
      c.number === 2
        ? { ...c, name: "第2章 迷雾修订", path: "/proj/wiki/chapters/chapter-002-revised.md", content: "修订后第二章" }
        : c,
    )
    const afterRename = await runGateCheckSecrecyLocks("/proj", { chapterNumber: 2 }, deps, vi.fn(async () => []))
    expect(afterRename.ok).toBe(true)
    expect(deps.readFileText).toHaveBeenCalledWith("/proj/wiki/chapters/chapter-002-revised.md")

    // 3. Rollback to pre-delete snapshot -> chapter 3 restored & watermark returns to 3
    chapterFiles = snapshot.map((c) => ({ ...c }))
    const afterRollback = await runForeshadowingUpcomingCalendar("/proj", {}, deps)
    expect(afterRollback.currentChapter).toBe(3)
  })

  it("#216-3: runRulesUpsertInvariants 透传错键 warnings，runGateCheckSecrecyLocks 输出内联错键 warnings 与只读 unlockHints", async () => {
    const deps = makeDeps()
    const fallbackLister = vi.fn(async () => [])
    domainMocks.upsertSecrecyLocks.mockResolvedValue({
      schemaVersion: 1,
      locks: [{ secretId: "lock-1", holders: ["林渊"], forbiddenWitnesses: ["苏清璃"], triggerLexemes: ["秘辛"], status: "active" }],
      updatedAt: "2026-12-30T00:00:00Z",
      warnings: [
        {
          code: "UNKNOWN_LOCK_FIELD",
          secretId: "lock-1",
          field: "unlockedChapter",
          suggestedField: "unlockedAtChapter",
          message: "未知字段 unlockedChapter",
        },
      ],
    })
    const upsertRes = await runRulesUpsertInvariants("/proj", {
      secrecyLocks: [{ secretId: "lock-1", unlockedChapter: 66 }],
    })
    expect(upsertRes.warnings).toHaveLength(1)
    expect((upsertRes.warnings as Array<{ field: string }>)[0]?.field).toBe("unlockedChapter")

    domainMocks.loadForeshadowingTracker.mockResolvedValue({
      items: [{ id: "fs-1", name: "锈疫源头", status: "resolved", resolvedChapter: 66 }],
    })
    domainMocks.evaluateSecrecyLocks.mockReturnValue({
      passed: true,
      chapterNumber: 66,
      activeLockCount: 1,
      leakCount: 0,
      findings: [],
      tensionBoard: [],
    })
    const gateRes = await runGateCheckSecrecyLocks(
      "/proj",
      {
        text: "第66章正文。",
        chapterNumber: 66,
        locks: [
          {
            secretId: "lock-rust",
            title: "锈疫源头",
            holders: ["林渊"],
            forbiddenWitnesses: ["苏清璃"],
            triggerLexemes: ["锈疫母株"],
            unlockCondition: "第66章揭晓",
            plantedChapter: 3,
            unlockedChapter: 66,
          },
        ],
      },
      deps,
      fallbackLister,
    )
    expect((gateRes.warnings as Array<{ field: string }>).some((w) => w.field === "unlockedChapter")).toBe(true)
    expect(gateRes.unlockHints).toEqual([
      expect.objectContaining({
        secretId: "lock-rust",
        matchedForeshadowingIds: ["fs-1"],
        suggestedUnlockedAtChapter: 66,
      }),
    ])
  })
})
