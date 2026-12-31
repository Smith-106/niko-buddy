// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterTitleAuditResult } from "@/lib/novel/chapter"
import type { FileNode } from "@/types/wiki"

const vfsFiles = vi.hoisted(() => new Map<string, string>())
const vfsDirs = vi.hoisted(() => new Set<string>())
const readOverrides = vi.hoisted(() => new Map<string, Error>())

const mockControls = vi.hoisted(() => ({
  isTauri: false,
  appDataDirResult: "" as string | Error,
  listScopeFilesOverride: null as null | ((projectPath: string, scope: "chapters" | "outlines") => Promise<{ name: string; path: string }[]>),
  auditChapterTitleOnce: null as null | ChapterTitleAuditResult,
  loadResourceLedgerError: null as Error | null,
  loadCharacterStatesError: null as Error | null,
  loadBookRulesError: null as Error | null,
  loadOutlineModelError: null as Error | null,
  loadOutlineModelOverride: null as null | { model: Record<string, unknown> | null; migratedFrom: null },
  loadEntityAliasesError: null as Error | null,
}))

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "")
}

function buildDirNodes(dirPath: string): FileNode[] {
  const prefix = `${norm(dirPath)}/`
  const out: FileNode[] = []
  for (const fullPath of [...vfsFiles.keys()].sort()) {
    if (!fullPath.startsWith(prefix)) continue
    const rel = fullPath.slice(prefix.length)
    if (rel.includes("/")) continue
    out.push({ name: rel, path: fullPath, is_dir: false })
  }
  if (out.length === 0 && !vfsDirs.has(norm(dirPath))) {
    throw new Error(`ENOENT: no such directory '${dirPath}'`)
  }
  return out
}

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => mockControls.isTauri,
  invoke: vi.fn(),
}))

vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: vi.fn(async () => {
    if (mockControls.appDataDirResult instanceof Error) {
      throw mockControls.appDataDirResult
    }
    return mockControls.appDataDirResult
  }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  const writeImpl = vi.fn(async (path: string, content: string) => {
    const key = norm(path)
    vfsFiles.set(key, content)
    const parent = key.slice(0, key.lastIndexOf("/"))
    if (parent) vfsDirs.add(parent)
  })
  return {
    ...actual,
    readFile: vi.fn(async (path: string) => {
      const key = norm(path)
      const err = readOverrides.get(key)
      if (err) throw err
      if (vfsFiles.has(key)) return vfsFiles.get(key)!
      throw new Error(`ENOENT: no such file '${path}'`)
    }),
    writeFile: writeImpl,
    writeFileAtomic: writeImpl,
    writeFilesAtomic: vi.fn(async (pairs: ReadonlyArray<readonly [string, string]>) => {
      for (const [p, content] of pairs) {
        await writeImpl(p, content)
      }
    }),
    createDirectory: vi.fn(async (path: string) => {
      vfsDirs.add(norm(path))
    }),
    fileExists: vi.fn(async (path: string) => {
      const key = norm(path)
      return vfsFiles.has(key) || vfsDirs.has(key)
    }),
    listDirectory: vi.fn(async (path: string) => buildDirNodes(path)),
    deleteFile: vi.fn(async (path: string) => {
      vfsFiles.delete(norm(path))
    }),
  }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    listScopeFiles: vi.fn(async (projectPath: string, scope: "chapters" | "outlines") => {
      if (mockControls.listScopeFilesOverride) {
        return mockControls.listScopeFilesOverride(projectPath, scope)
      }
      return actual.listScopeFiles(projectPath, scope)
    }),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    auditChapterTitle: vi.fn((input, options) => {
      if (mockControls.auditChapterTitleOnce) {
        const res = mockControls.auditChapterTitleOnce
        mockControls.auditChapterTitleOnce = null
        return res
      }
      return actual.auditChapterTitle(input, options)
    }),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadResourceLedger: vi.fn(async (projectPath: string) => {
      if (mockControls.loadResourceLedgerError) throw mockControls.loadResourceLedgerError
      return actual.loadResourceLedger(projectPath)
    }),
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCharacterStates: vi.fn(async (projectPath: string) => {
      if (mockControls.loadCharacterStatesError) throw mockControls.loadCharacterStatesError
      return actual.loadCharacterStates(projectPath)
    }),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadBookRulesReadOnly: vi.fn(async (projectPath: string) => {
      if (mockControls.loadBookRulesError) throw mockControls.loadBookRulesError
      return actual.loadBookRulesReadOnly(projectPath)
    }),
    loadEntityAliases: vi.fn(async (projectPath: string) => {
      if (mockControls.loadEntityAliasesError) throw mockControls.loadEntityAliasesError
      return actual.loadEntityAliases(projectPath)
    }),
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    loadOutlineModel: vi.fn(async (projectPath: string) => {
      if (mockControls.loadOutlineModelError) throw mockControls.loadOutlineModelError
      if (mockControls.loadOutlineModelOverride) {
        return mockControls.loadOutlineModelOverride as Awaited<ReturnType<typeof actual.loadOutlineModel>>
      }
      return actual.loadOutlineModel(projectPath)
    }),
  }
})

import { logger } from "@/lib/utils"
import {
  buildRemasterSnapshotCandidate,
  enforceRemasterCommitGatesIfEnabled,
  parseRemasterModeAndCampaignId,
} from "./remaster-commit-gate-helpers"
import {
  handleAuditPlatformAttribution,
  handleAuditRemasterQueue,
  handleAuditResolveRetconTicket,
  handleAuditScaleInflation,
  handlePlanningImportPlatformMetrics,
  handleReviewRetconPlan,
  handleRulesManageGlobalAssets,
  handleSnapshotRenameTitlesApply,
  handleSnapshotRenameTitlesPreview,
  handleWorkflowRemasterCampaign,
} from "./w4-industrial-handlers"

const PROJECT = "C:/books/cov-demo"
const GLOBAL_BASE = "C:/Users/cov-global"

const savedEnv: Record<string, string | undefined> = {}

function seedFile(path: string, content: string): void {
  const key = norm(path)
  vfsFiles.set(key, content)
  const parent = key.slice(0, key.lastIndexOf("/"))
  if (parent) vfsDirs.add(parent)
}

beforeEach(() => {
  vfsFiles.clear()
  vfsDirs.clear()
  readOverrides.clear()
  mockControls.isTauri = false
  mockControls.appDataDirResult = ""
  mockControls.listScopeFilesOverride = null
  mockControls.auditChapterTitleOnce = null
  mockControls.loadResourceLedgerError = null
  mockControls.loadCharacterStatesError = null
  mockControls.loadBookRulesError = null
  mockControls.loadOutlineModelError = null
  mockControls.loadOutlineModelOverride = null
  mockControls.loadEntityAliasesError = null

  savedEnv.NIKO_BUDDY_GLOBAL_ASSETS_DIR = process.env.NIKO_BUDDY_GLOBAL_ASSETS_DIR
  savedEnv.USERPROFILE = process.env.USERPROFILE
  savedEnv.HOME = process.env.HOME
})

afterEach(() => {
  for (const key of ["NIKO_BUDDY_GLOBAL_ASSETS_DIR", "USERPROFILE", "HOME"] as const) {
    const prev = savedEnv[key]
    if (prev === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = prev
    }
  }
  vi.restoreAllMocks()
})

// ── Part A: remaster-commit-gate-helpers.ts 全分支覆盖 ──────────────────────

describe("remaster-commit-gate-helpers full branch coverage", () => {
  it("parseRemasterModeAndCampaignId covers boolean/campaignId validation and inference", () => {
    expect(parseRemasterModeAndCampaignId({}, "draft.accept")).toEqual({ remasterMode: false })
    expect(parseRemasterModeAndCampaignId({ remasterMode: false, campaignId: null }, "draft.accept")).toEqual({
      remasterMode: false,
    })
    expect(parseRemasterModeAndCampaignId({ remasterMode: true }, "draft.accept")).toEqual({
      remasterMode: true,
    })
    expect(parseRemasterModeAndCampaignId({ campaignId: "  camp-alpha  " }, "draft.accept")).toEqual({
      remasterMode: true,
      campaignId: "camp-alpha",
    })
    expect(
      parseRemasterModeAndCampaignId({ remasterMode: false, campaignId: "camp-beta" }, "chapter.commit_bundle"),
    ).toEqual({
      remasterMode: true,
      campaignId: "camp-beta",
    })

    expect(() => parseRemasterModeAndCampaignId({ remasterMode: "yes" }, "draft.accept")).toThrow(
      "draft.accept: remasterMode 必须是布尔值",
    )
    expect(() => parseRemasterModeAndCampaignId({ remasterMode: null }, "draft.accept")).toThrow(
      "draft.accept: remasterMode 必须是布尔值",
    )
    expect(() => parseRemasterModeAndCampaignId({ campaignId: 123 }, "draft.accept")).toThrow(
      "draft.accept: campaignId 必须是 1..128 位单行非空字符串",
    )
    expect(() => parseRemasterModeAndCampaignId({ campaignId: "   " }, "draft.accept")).toThrow(
      "draft.accept: campaignId 必须是 1..128 位单行非空字符串",
    )
    expect(() => parseRemasterModeAndCampaignId({ campaignId: "a".repeat(129) }, "draft.accept")).toThrow(
      "draft.accept: campaignId 必须是 1..128 位单行非空字符串",
    )
    expect(() => parseRemasterModeAndCampaignId({ campaignId: "line1\nline2" }, "draft.accept")).toThrow(
      "draft.accept: campaignId 必须是 1..128 位单行非空字符串",
    )
    expect(() => parseRemasterModeAndCampaignId({ campaignId: "line1\rline2" }, "draft.accept")).toThrow(
      "draft.accept: campaignId 必须是 1..128 位单行非空字符串",
    )
  })

  it("buildRemasterSnapshotCandidate handles JSON strings, invalid JSON, arrays, objects, and extra patches", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})

    // 空与非法原始值均返回 undefined
    expect(buildRemasterSnapshotCandidate({ rawSnapshot: undefined, logScope: "test:scope" })).toBeUndefined()
    expect(buildRemasterSnapshotCandidate({ rawSnapshot: 42, logScope: "test:scope" })).toBeUndefined()
    expect(buildRemasterSnapshotCandidate({ rawSnapshot: [1, 2], logScope: "test:scope" })).toBeUndefined()
    expect(buildRemasterSnapshotCandidate({ rawSnapshot: "   ", logScope: "test:scope" })).toBeUndefined()
    expect(buildRemasterSnapshotCandidate({ rawSnapshot: "[1,2,3]", logScope: "test:scope" })).toBeUndefined()
    expect(buildRemasterSnapshotCandidate({ rawSnapshot: "null", logScope: "test:scope" })).toBeUndefined()

    // 损坏 JSON 触发 logger.warn 并返回 undefined
    expect(buildRemasterSnapshotCandidate({ rawSnapshot: "{not-json", logScope: "test:corrupt" })).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledWith(
      "test:corrupt",
      "failed to parse staged snapshot JSON for remaster commit gates",
      expect.objectContaining({ error: expect.any(String) }),
    )

    // 从有效 JSON 字符串提取 summary / 各类事实 / 伏笔 / 伏笔变更，并过滤脏条目
    const rawJson = JSON.stringify({
      summary: "  林渊破局出逃  ",
      newCanonFacts: ["  玄铁剑已断  ", "   ", { subject: "林渊", action: "入宗" }, null, 99],
      worldFacts: "not-an-array",
      events: [{ name: "山门试炼" }],
      foreshadowings: [
        "bad-entry",
        null,
        { id: " fs-1 ", name: " 玉佩身世 ", status: "planted" },
        { id: "   ", name: "黑袍人", status: "advanced" },
        { name: 123, status: "planted" },
        { name: "缺状态", status: null },
      ],
      foreshadowingChanges: ["推进玉佩线索", "   ", 123],
    })
    const combined = buildRemasterSnapshotCandidate({
      rawSnapshot: rawJson,
      logScope: "test:json",
      extraForeshadowingPatches: [
        { id: " p-1 ", name: "  古匣封印  ", status: "resolved" },
        { name: "   ", status: "planted" },
        { name: "残卷来源", status: "planted" },
        { name: 404, status: "planted" },
      ],
    })
    expect(combined).toEqual({
      factTexts: [
        "林渊破局出逃",
        "玄铁剑已断",
        JSON.stringify({ subject: "林渊", action: "入宗" }),
        JSON.stringify({ name: "山门试炼" }),
      ],
      foreshadowings: [
        { id: "fs-1", name: " 玉佩身世 ", status: "planted" },
        { name: "黑袍人", status: "advanced" },
        { id: "p-1", name: "古匣封印", status: "resolved" },
        { name: "残卷来源", status: "planted" },
      ],
      foreshadowingChanges: ["推进玉佩线索"],
    })

    // 仅对象快照：分别覆盖只含 factTexts、只含 foreshadowings、只含 foreshadowingChanges 与空对象
    expect(
      buildRemasterSnapshotCandidate({
        rawSnapshot: { summary: "   ", newCanonFacts: ["单条事实"], foreshadowings: "bad", foreshadowingChanges: "bad" },
        logScope: "test:facts-only",
      }),
    ).toEqual({ factTexts: ["单条事实"] })

    expect(
      buildRemasterSnapshotCandidate({
        rawSnapshot: undefined,
        logScope: "test:patches-only",
        extraForeshadowingPatches: [{ name: "独孤剑意", status: "planted" }],
      }),
    ).toEqual({ foreshadowings: [{ name: "独孤剑意", status: "planted" }] })

    expect(
      buildRemasterSnapshotCandidate({
        rawSnapshot: { foreshadowingChanges: ["暗线浮现"] },
        logScope: "test:changes-only",
      }),
    ).toEqual({ foreshadowingChanges: ["暗线浮现"] })

    expect(
      buildRemasterSnapshotCandidate({
        rawSnapshot: { summary: "", newCanonFacts: [], foreshadowings: [], foreshadowingChanges: [] },
        logScope: "test:empty-obj",
      }),
    ).toBeUndefined()
  })

  it("enforceRemasterCommitGatesIfEnabled covers disabled, missing chapter, default/custom evaluator, fsDeps, pass & fail-closed codes", async () => {
    type EnforceParams = Parameters<typeof enforceRemasterCommitGatesIfEnabled>[0]
    type EvaluatorFn = NonNullable<EnforceParams["evaluator"]>
    type FsDeps = NonNullable<EnforceParams["fsDeps"]>
    const customEval = vi.fn<EvaluatorFn>()

    // 未启用 remasterMode 且无 campaignId -> 直接返回，不触发 evaluator
    await enforceRemasterCommitGatesIfEnabled({
      projectPath: PROJECT,
      chapterNumber: undefined,
      content: "正文",
      remasterMode: false,
      evaluator: customEval,
    })
    expect(customEval).not.toHaveBeenCalled()

    // 仅传 campaignId（remasterMode=false）且缺少 chapterNumber -> 阻断
    await expect(
      enforceRemasterCommitGatesIfEnabled({
        projectPath: PROJECT,
        chapterNumber: undefined,
        content: "正文",
        remasterMode: false,
        campaignId: "camp-1",
      }),
    ).rejects.toThrow("REMASTER_GATE_BLOCKED: remasterMode 要求目标草稿具备有效章节号")

    const emptyGates = {
      downstreamFacts: { passed: true, checkedCount: 0, violationCount: 0 },
      resolvedForeshadowings: { passed: true, checkedCount: 0, violationCount: 0 },
      uniqueChapterFile: { passed: true, scannedFileCount: 0, duplicateChapters: {}, errorCode: null as "DUPLICATE_CHAPTER_FILE_CONFLICT" | null },
    }
    // 带 fsDeps + snapshotCandidate + campaignId 且通过
    customEval.mockResolvedValueOnce({
      passed: true,
      campaignId: "camp-1",
      chapterNumber: 1,
      blockingErrorCodes: [],
      violations: [],
      gates: emptyGates,
    })
    const fsDeps: FsDeps = {
      readFile: async () => "",
      listDirectory: async () => [],
    }
    await enforceRemasterCommitGatesIfEnabled({
      projectPath: PROJECT,
      chapterNumber: 1,
      content: "林渊手持玄铁剑",
      remasterMode: true,
      campaignId: "camp-1",
      snapshotCandidate: { factTexts: ["玄铁剑"] },
      evaluator: customEval,
      fsDeps,
    })
    expect(customEval).toHaveBeenCalledWith(
      {
        projectPath: PROJECT,
        chapterNumber: 1,
        content: "林渊手持玄铁剑",
        campaignId: "camp-1",
        snapshotCandidate: { factTexts: ["玄铁剑"] },
      },
      fsDeps,
    )

    // 失败且带多个 blockingErrorCodes
    customEval.mockResolvedValueOnce({
      passed: false,
      campaignId: null,
      chapterNumber: 2,
      blockingErrorCodes: ["DOWNSTREAM_FACT_ANCHOR_MISSING", "RESOLVED_FORESHADOWING_RESURRECTED"],
      violations: [
        { gate: "downstream_facts", errorCode: "DOWNSTREAM_FACT_ANCHOR_MISSING", chapterNumber: 2, message: "缺少玄铁剑" },
        { gate: "resolved_foreshadowings", errorCode: "RESOLVED_FORESHADOWING_RESURRECTED", chapterNumber: 2, message: "玉佩被复活" },
      ],
      gates: emptyGates,
    })
    await expect(
      enforceRemasterCommitGatesIfEnabled({
        projectPath: PROJECT,
        chapterNumber: 2,
        content: "正文",
        remasterMode: true,
        evaluator: customEval,
      }),
    ).rejects.toThrow(
      "REMASTER_GATE_BLOCKED(DOWNSTREAM_FACT_ANCHOR_MISSING,RESOLVED_FORESHADOWING_RESURRECTED): 缺少玄铁剑；玉佩被复活",
    )

    // 失败但 blockingErrorCodes 为空 -> 回退默认码 REMASTER_GATE_FAILED
    customEval.mockResolvedValueOnce({
      passed: false,
      campaignId: null,
      chapterNumber: 3,
      blockingErrorCodes: [],
      violations: [{ gate: "unique_chapter_file", errorCode: "DUPLICATE_CHAPTER_FILE_CONFLICT", chapterNumber: 3, message: "存在重名章节" }],
      gates: emptyGates,
    })
    await expect(
      enforceRemasterCommitGatesIfEnabled({
        projectPath: PROJECT,
        chapterNumber: 3,
        content: "正文",
        remasterMode: true,
        evaluator: customEval,
      }),
    ).rejects.toThrow("REMASTER_GATE_BLOCKED(REMASTER_GATE_FAILED): 存在重名章节")

    // 不传 evaluator 时走默认 evaluateRemasterCommitGates（基于 VFS 通过）
    seedFile(`${PROJECT}/QM/chapters/第1章 破局.md`, "旧正文")
    await expect(
      enforceRemasterCommitGatesIfEnabled({
        projectPath: PROJECT,
        chapterNumber: 1,
        content: "新正文",
        remasterMode: true,
      }),
    ).resolves.toBeUndefined()
  })
})

// ── Part B: w4-industrial-handlers.ts 全处理器与校验分支覆盖 ────────────────

describe("w4-industrial-handlers: remaster campaign & queue", () => {
  it("covers upsert/get/list/advance happy paths (all optional fields, multi-campaign sort, missing get)", async () => {
    // 最小参数 upsert（省略所有可选字段）
    const minRes = await handleWorkflowRemasterCampaign(
      { operation: "upsert", campaignId: "camp-z", targetChapters: [2, 1] },
      PROJECT,
    )
    expect(minRes.ok).toBe(true)

    // 全字段 upsert（含全部 5 种合法状态与可选 fact 字段）
    const fullRes = await handleWorkflowRemasterCampaign(
      {
        operation: "upsert",
        campaignId: "camp-a",
        name: "全卷大修",
        targetChapters: [1, 2, 3, 4, 5],
        quotaPerChapter: 12,
        baselineSha256ByChapter: { 1: "sha-1" },
        statusByChapter: {
          1: "pending",
          2: "in_progress",
          3: "verified",
          4: "completed",
          5: "blocked",
        },
        lockedDownstreamFacts: [
          { factId: "f1", anchorText: "青锋剑", referencedByChapters: [9] },
          {
            factId: "f2",
            anchorText: "断崖盟约",
            referencedByChapters: [10, 11],
            sourceChapter: 2,
            subject: "林渊",
            predicate: "立誓",
          },
        ],
        lockedResolvedForeshadowings: [
          { foreshadowingId: "fs1", name: "玉佩", resolvedChapter: 20 },
        ],
      },
      PROJECT,
    )
    expect(fullRes.ok).toBe(true)

    // list 触发多 campaignId 字典排序
    const listed = await handleWorkflowRemasterCampaign({ operation: "list" }, PROJECT)
    expect(listed.count).toBe(2)
    expect((listed.campaigns as Array<{ campaignId: string }>).map((c) => c.campaignId)).toEqual([
      "camp-a",
      "camp-z",
    ])

    // get 命中与未命中
    const found = await handleWorkflowRemasterCampaign({ operation: "get", campaignId: "camp-a" }, PROJECT)
    expect(found.found).toBe(true)
    const missing = await handleWorkflowRemasterCampaign({ operation: "get", campaignId: "camp-none" }, PROJECT)
    expect(missing.found).toBe(false)
    expect(missing.campaign).toBeNull()

    // advance 带 baselineSha256 与不带 baselineSha256
    const adv1 = await handleWorkflowRemasterCampaign(
      { operation: "advance", campaignId: "camp-a", chapterNumber: 1, status: "verified", baselineSha256: "sha-new" },
      PROJECT,
    )
    expect((adv1.campaign as { baselineSha256ByChapter: Record<number, string> }).baselineSha256ByChapter[1]).toBe(
      "sha-new",
    )
    const adv2 = await handleWorkflowRemasterCampaign(
      { operation: "advance", campaignId: "camp-a", chapterNumber: 2, status: "completed" },
      PROJECT,
    )
    expect((adv2.campaign as { statusByChapter: Record<number, string> }).statusByChapter[2]).toBe("completed")

    // audit.remaster_queue：无参数默认查询 + 全可选参数查询
    const qDefault = await handleAuditRemasterQueue({}, PROJECT)
    expect(qDefault.ok).toBe(true)
    const qFull = await handleAuditRemasterQueue(
      { campaignId: "camp-a", includeCompleted: true, limit: 3, scoresByChapter: { 1: 7.5, 5: 6.2 } },
      PROJECT,
    )
    expect(qFull.ok).toBe(true)
    expect((qFull.items as unknown[]).length).toBeLessThanOrEqual(3)
  })

  it("covers all validation errors for remaster_campaign and remaster_queue", async () => {
    await expect(handleWorkflowRemasterCampaign({}, PROJECT)).rejects.toThrow(/缺少必填非空字符串参数 `operation`/)
    await expect(handleWorkflowRemasterCampaign({ operation: 123 }, PROJECT)).rejects.toThrow(/必须是非空字符串/)
    await expect(handleWorkflowRemasterCampaign({ operation: "unknown" }, PROJECT)).rejects.toThrow(/不支持的 operation/)

    // targetChapters / posIntArray 校验
    await expect(
      handleWorkflowRemasterCampaign({ operation: "upsert", campaignId: "c1", targetChapters: [] }, PROJECT),
    ).rejects.toThrow(/必须是非空正整数数组/)
    await expect(
      handleWorkflowRemasterCampaign({ operation: "upsert", campaignId: "c1", targetChapters: [0] }, PROJECT),
    ).rejects.toThrow(/必须是正整数/)
    await expect(
      handleWorkflowRemasterCampaign({ operation: "upsert", campaignId: "c1", targetChapters: [1.5] }, PROJECT),
    ).rejects.toThrow(/必须是正整数/)

    // parseChapterRecord / baselineSha256ByChapter / statusByChapter 校验
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], baselineSha256ByChapter: "bad" },
        PROJECT,
      ),
    ).rejects.toThrow(/必须是按章号索引的对象/)
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], baselineSha256ByChapter: { 0: "abc" } },
        PROJECT,
      ),
    ).rejects.toThrow(/必须是正整数章号/)
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], baselineSha256ByChapter: { 1: "  " } },
        PROJECT,
      ),
    ).rejects.toThrow(/baselineSha256ByChapter\.1 必须是非空字符串/)
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], statusByChapter: { 1: "bad_status" } },
        PROJECT,
      ),
    ).rejects.toThrow(/非法（允许值/)

    // quotaPerChapter 边界校验
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], quotaPerChapter: 99 },
        PROJECT,
      ),
    ).rejects.toThrow(/必须是 \[1, 50\] 内的整数/)

    // lockedDownstreamFacts 校验
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], lockedDownstreamFacts: "bad" },
        PROJECT,
      ),
    ).rejects.toThrow(/`lockedDownstreamFacts` 必须是数组/)
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], lockedDownstreamFacts: ["bad"] },
        PROJECT,
      ),
    ).rejects.toThrow(/lockedDownstreamFacts\[0\] 必须是对象/)

    // lockedResolvedForeshadowings 校验
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], lockedResolvedForeshadowings: "bad" },
        PROJECT,
      ),
    ).rejects.toThrow(/`lockedResolvedForeshadowings` 必须是数组/)
    await expect(
      handleWorkflowRemasterCampaign(
        { operation: "upsert", campaignId: "c1", targetChapters: [1], lockedResolvedForeshadowings: [123] },
        PROJECT,
      ),
    ).rejects.toThrow(/lockedResolvedForeshadowings\[0\] 必须是对象/)
    await expect(
      handleWorkflowRemasterCampaign(
        {
          operation: "upsert",
          campaignId: "c1",
          targetChapters: [1],
          lockedResolvedForeshadowings: [{ foreshadowingId: "fs1", name: "玉佩" }],
        },
        PROJECT,
      ),
    ).rejects.toThrow(/resolvedChapter 必须是正整数/)

    // advance 缺少 chapterNumber
    await expect(
      handleWorkflowRemasterCampaign({ operation: "advance", campaignId: "c1", status: "verified" }, PROJECT),
    ).rejects.toThrow(/缺少正整数 `chapterNumber`/)

    // audit.remaster_queue 参数校验
    await expect(handleAuditRemasterQueue({ includeCompleted: "true" }, PROJECT)).rejects.toThrow(/必须是布尔值/)
    await expect(handleAuditRemasterQueue({ limit: -1 }, PROJECT)).rejects.toThrow(/必须是 \[0, 1000000\] 内的整数/)
    await expect(handleAuditRemasterQueue({ scoresByChapter: { 1: Number.NaN } }, PROJECT)).rejects.toThrow(/有限数字/)
  })
})

describe("w4-industrial-handlers: rename titles preview & apply", () => {
  it("covers preview ok=true, preview ok=false (missing chapter), auditTitles=false, apply with/without expectedFileSha256", async () => {
    const ch1Path = `${PROJECT}/QM/chapters/第1章 旧题.md`
    seedFile(ch1Path, "---\ntitle: \"第1章 旧题\"\n---\n\n# 第1章 旧题\n\n正文内容保持不变。\n")
    seedFile(`${PROJECT}/QM/log.md`, "- 第1章 旧题 完成\n")

    // preview ok=true，带所有选项与 titleAudit
    const previewOk = await handleSnapshotRenameTitlesPreview(
      {
        renames: { 1: "第1章 开局反杀退婚宗主当场跪地求饶" },
        updateH1: true,
        syncOutlines: false,
        syncLog: true,
        tokenTtlMs: 60_000,
        minOptimalLength: 10,
        maxOptimalLength: 30,
        topLimit: 5,
      },
      PROJECT,
    )
    expect(previewOk.ok).toBe(true)
    expect((previewOk.titleAudit as { totalChapters: number }).totalChapters).toBe(1)

    // preview auditTitles=false
    const previewSkipAudit = await handleSnapshotRenameTitlesPreview(
      { renames: { 1: "第1章 新标题测试" }, auditTitles: false },
      PROJECT,
    )
    expect(previewSkipAudit.titleAudit).toBeUndefined()

    // preview ok=false（目标章号不存在，命中 preview.ok=false 与 filePath 缺失分支）
    const previewMissing = await handleSnapshotRenameTitlesPreview(
      { renames: { 99: "第99章 不存在的章节标题测试" } },
      PROJECT,
    )
    expect(previewMissing.ok).toBe(false)
    expect((previewMissing.titleAudit as { results: Array<{ filePath?: string }> }).results[0]?.filePath).toBeUndefined()

    // apply 带 expectedFileSha256（含错误校验分支与正常传入分支）
    await expect(
      handleSnapshotRenameTitlesApply({ confirmToken: String(previewOk.confirmToken), expectedFileSha256: "bad" }, PROJECT),
    ).rejects.toThrow(/必须是字符串键值映射对象/)
    await expect(
      handleSnapshotRenameTitlesApply({ confirmToken: String(previewOk.confirmToken), expectedFileSha256: { [ch1Path]: "  " } }, PROJECT),
    ).rejects.toThrow(/必须是非空字符串/)

    // 传错误 sha 覆盖 expectedFileSha256 传递路径（apply 返回 ok: false 而不抛参错）
    const applyMismatch = await handleSnapshotRenameTitlesApply(
      { confirmToken: String(previewOk.confirmToken), expectedFileSha256: { [ch1Path]: "wrong-sha" } },
      PROJECT,
    )
    expect(applyMismatch.ok).toBe(false)

    // 重新 preview 并正常 apply（不传 expectedFileSha256）
    const preview2 = await handleSnapshotRenameTitlesPreview(
      { renames: { 1: "第1章 亮剑当场掀桌众人全懵了" } },
      PROJECT,
    )
    const applyOk = await handleSnapshotRenameTitlesApply({ confirmToken: String(preview2.confirmToken) }, PROJECT)
    expect(applyOk.ok).toBe(true)

    // renames 校验错误
    await expect(handleSnapshotRenameTitlesPreview({}, PROJECT)).rejects.toThrow(/缺少非空 `renames`/)
    await expect(handleSnapshotRenameTitlesPreview({ renames: { 1: "   " } }, PROJECT)).rejects.toThrow(
      /renames\.1 必须是非空字符串/,
    )
    await expect(handleSnapshotRenameTitlesPreview({ renames: { "1e2": "标题" } }, PROJECT)).rejects.toThrow(
      /必须是正整数章号/,
    )
  })
})

describe("w4-industrial-handlers: platform metrics import & attribution", () => {
  it("covers import_platform_metrics content/format/source/mode enum branches & errors", async () => {
    const tsv = "chapter\tcompletion_rate\treader_retention\n1\t92%\t88%\n2\t75%\t70%"
    const importedTsv = await handlePlanningImportPlatformMetrics(
      { content: tsv, format: "tsv", source: "qidian", mode: "replace" },
      PROJECT,
    )
    expect(importedTsv.ok).toBe(true)
    expect(importedTsv.parsedCount).toBe(2)

    const jsonPayload = JSON.stringify([
      { chapterNumber: 3, completionRate: 0.85, readerRetention: 0.8 },
    ])
    const importedJson = await handlePlanningImportPlatformMetrics(
      { content: jsonPayload, format: "json", source: "jinjiang", mode: "merge" },
      PROJECT,
    )
    expect(importedJson.ok).toBe(true)

    const csv = "chapter,completion_rate\n4,60%"
    const importedCsv = await handlePlanningImportPlatformMetrics(
      { content: csv, format: "csv", source: "other" },
      PROJECT,
    )
    expect(importedCsv.ok).toBe(true)

    await expect(handlePlanningImportPlatformMetrics({}, PROJECT)).rejects.toThrow(/缺少必填非空字符串参数 `content`/)
    await expect(handlePlanningImportPlatformMetrics({ content: csv, format: "yaml" }, PROJECT)).rejects.toThrow(/`format` 非法/)
    await expect(handlePlanningImportPlatformMetrics({ content: csv, source: "wechat" }, PROJECT)).rejects.toThrow(
      /`source` 非法/,
    )
    await expect(handlePlanningImportPlatformMetrics({ content: csv, mode: "append" }, PROJECT)).rejects.toThrow(/`mode` 非法/)
  })

  it("covers attribution title classification (all 6 types), discovery fallbacks, explicit features & options", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})

    // 导入 1..8 章指标
    const metricsJson = JSON.stringify([
      { chapterNumber: 1, completionRate: 0.92 },
      { chapterNumber: 2, completionRate: 0.89 },
      { chapterNumber: 3, completionRate: 0.86 },
      { chapterNumber: 4, completionRate: 0.82 },
      { chapterNumber: 5, completionRate: 0.78 },
      { chapterNumber: 6, completionRate: 0.72 },
      { chapterNumber: 7, completionRate: 0.65 },
      { chapterNumber: 8, completionRate: 0.55 },
    ])
    await handlePlanningImportPlatformMetrics({ content: metricsJson, format: "json", source: "fanqie", mode: "replace" }, PROJECT)

    // 章节磁盘文件：
    // - 序言.md（无章号，ch === null）
    // - 第1章 过渡.md（frontmatter 含标题 -> generic_number）
    // - 第1章 重复副本.md（重复章号 -> discovered.has(ch) 跳过）
    // - 第2章 鸿门宴.md（无 frontmatter，使用去 .md 文件名 -> conflict_punch）
    // - 第3章 密信真相.md（readFile 抛错，触发 logger.warn 并回退文件名 -> suspense_hook）
    // - 第99章 不在需求集合.md（!neededChapters.has(ch) 跳过）
    seedFile(`${PROJECT}/QM/chapters/序言.md`, "引子")
    seedFile(`${PROJECT}/QM/chapters/第1章 占位.md`, "---\ntitle: \"第1章 过渡\"\n---\n正文")
    seedFile(`${PROJECT}/QM/chapters/第1章 重复副本.md`, "重复")
    seedFile(`${PROJECT}/QM/chapters/第2章 鸿门宴生死赌局.md`, "无 frontmatter 正文")
    const ch3Path = `${PROJECT}/QM/chapters/第3章 隐藏密信背后的真相.md`
    seedFile(ch3Path, "正文")
    readOverrides.set(norm(ch3Path), new Error("EIO: disk error"))
    seedFile(`${PROJECT}/QM/chapters/第99章 番外.md`, "番外")

    // chapter 4: rhetorical -> emotion_hook
    // chapter 5: 0 hook -> plain_summary
    // chapter 6: explicit titleType -> 保留显式 titleType，跳过自动覆盖
    // chapter 7: chapterFeature 含 title 且无 titleType，自动推断
    // chapter 8: 无 title 也无磁盘文件 -> if (!title) continue
    const report = await handleAuditPlatformAttribution(
      {
        chapterTitles: {
          4: "第4章 难道你真以为这就结束了吗？",
          5: "第5章 平日里的小镇晨雾生活",
          6: "第6章 常规标题",
        },
        chapterFeatures: [
          { chapterNumber: 2, hookScore: 80, aiPenaltyScore: 10, wordCount: 3200 },
          { chapterNumber: 6, titleType: "suspense_hook", wordCount: 2500 },
          { chapterNumber: 7, title: "第7章 当场反杀对手" },
        ],
        cliffDropThreshold: 5,
        consecutiveDropChapters: 3,
        source: "fanqie",
        topCount: 2,
        weakHookThreshold: 40,
        highAiPenaltyThreshold: 35,
        minWordCount: 1500,
        maxWordCount: 6000,
      },
      PROJECT,
    )
    expect(report.ok).toBe(true)
    expect(report.sourceMatched).toBe(true)
    expect((report.retentionCliffs as unknown[]).length).toBeLessThanOrEqual(2)
    expect((report.titleAudits as Array<{ chapterNumber: number }>).map((a) => a.chapterNumber)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ])
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "readFile skipped for chapter title enrichment",
      expect.objectContaining({ path: norm(ch3Path) }),
    )

    // source 不匹配时返回空 metrics 归因且 sourceMatched=false
    const mismatchedSource = await handleAuditPlatformAttribution({ source: "qidian" }, PROJECT)
    expect(mismatchedSource.ok).toBe(true)
    expect(mismatchedSource.sourceMatched).toBe(false)
    expect(mismatchedSource.totalChapters).toBe(0)

    // 覆盖 classifyTitleTypeFromAudit 的防御性 "other" 分支（totalHookHits > 0 但四类数组为空）
    mockControls.auditChapterTitleOnce = {
      chapterNumber: 1,
      rawTitle: "第1章 自定义",
      normalizedTitle: "自定义",
      charCount: 3,
      lengthGrade: "critically_short",
      matchedHooks: { action: [], conflict: [], suspense: [], rhetorical: [] },
      hookCategoryCount: 1,
      totalHookHits: 1,
      hookDensity: 0.25,
      isOldLiteraryStyle: false,
      score: 70,
      grade: "B",
      priority: "P2",
      issues: [],
    }
    const otherRes = await handleAuditPlatformAttribution(
      {
        chapterTitles: {
          1: "第1章 自定义",
          2: "第2章 正常标题",
          3: "第3章 正常标题",
          4: "第4章 正常标题",
          5: "第5章 正常标题",
          6: "第6章 正常标题",
          7: "第7章 正常标题",
          8: "第8章 正常标题",
        },
      },
      PROJECT,
    )
    expect(otherRes.ok).toBe(true)

    // 覆盖 neededChapters.size === 0 早退分支（全部章节均已提供 titleType）
    const noDiscovery = await handleAuditPlatformAttribution(
      {
        chapterFeatures: [
          { chapterNumber: 1, titleType: "generic_number" },
          { chapterNumber: 2, titleType: "plain_summary" },
          { chapterNumber: 3, titleType: "suspense_hook" },
          { chapterNumber: 4, titleType: "conflict_punch" },
          { chapterNumber: 5, titleType: "emotion_hook" },
          { chapterNumber: 6, titleType: "other" },
          { chapterNumber: 7, titleType: "other" },
          { chapterNumber: 8, titleType: "other" },
        ],
      },
      PROJECT,
    )
    expect(noDiscovery.ok).toBe(true)
    expect(noDiscovery.titleAudits).toEqual([])

    // 覆盖 listScopeFiles 抛异常降级分支
    mockControls.listScopeFilesOverride = async () => {
      throw new Error("scope read failed")
    }
    const listFailRes = await handleAuditPlatformAttribution({}, PROJECT)
    expect(listFailRes.ok).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "listScopeFiles(chapters) skipped during platform attribution",
      expect.objectContaining({ error: "scope read failed" }),
    )

    // 覆盖参数校验错误分支
    await expect(
      handleAuditPlatformAttribution({ chapterTitles: { 1: "  " } }, PROJECT),
    ).rejects.toThrow(/chapterTitles\.1 必须是非空字符串/)
    await expect(
      handleAuditPlatformAttribution({ chapterFeatures: "bad" }, PROJECT),
    ).rejects.toThrow(/`chapterFeatures` 必须是数组/)
    await expect(
      handleAuditPlatformAttribution({ chapterFeatures: ["bad"] }, PROJECT),
    ).rejects.toThrow(/chapterFeatures\[0\] 必须是对象/)
    await expect(
      handleAuditPlatformAttribution({ chapterFeatures: [{}] }, PROJECT),
    ).rejects.toThrow(/chapterNumber 必须是正整数/)
    await expect(
      handleAuditPlatformAttribution({ chapterFeatures: [{ chapterNumber: 1, titleType: "bad_type" }] }, PROJECT),
    ).rejects.toThrow(/非法 titleType/)
    await expect(
      handleAuditPlatformAttribution({ cliffDropThreshold: 150 }, PROJECT),
    ).rejects.toThrow(/必须是 \[0, 100\] 内的有限数字/)
    await expect(
      handleAuditPlatformAttribution({ cliffDropThreshold: "0.1" }, PROJECT),
    ).rejects.toThrow(/必须是 \[0, 100\] 内的有限数字/)
  })
})

describe("w4-industrial-handlers: scale_inflation", () => {
  it("covers all 4 stores loaded, all 4 stores rejecting with logger.warn fallback, and all optional params", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})

    // 1) 四库全部加载成功
    seedFile(
      `${PROJECT}/.novel/resource-ledger.json`,
      JSON.stringify({ lastUpdated: "2026-12-31T00:00:00.000Z", entries: [] }),
    )
    seedFile(
      `${PROJECT}/.novel/character-states.json`,
      JSON.stringify({ lastUpdated: "2026-12-31T00:00:00.000Z", characters: [] }),
    )
    seedFile(
      `${PROJECT}/.novel/book-rules.json`,
      JSON.stringify({ version: "1.0", prohibitions: [], allowedDeviations: [] }),
    )
    mockControls.loadOutlineModelOverride = {
      model: { schemaVersion: 2, volumes: [], chapters: [] },
      migratedFrom: null,
    }

    const allLoaded = await handleAuditScaleInflation(
      {
        realmLadder: ["炼气", "筑基", "金丹"],
        currentChapter: 30,
        windowChapters: 20,
        windowStep: 10,
        alertMultiplier: 3.5,
        dormantThresholdChapters: 15,
        minTransitionChapters: 5,
        currencyKeywords: ["灵石", "银两"],
      },
      PROJECT,
    )
    expect(allLoaded.ok).toBe(true)
    expect(allLoaded.loadedSources).toEqual({
      resourceLedger: true,
      characterStates: true,
      bookRules: true,
      outlineModel: true,
    })

    // 2) 四库全部抛错降级，验证 4 个 catch 分支均触发 logger.warn
    mockControls.loadOutlineModelOverride = null
    mockControls.loadResourceLedgerError = new Error("ledger boom")
    mockControls.loadCharacterStatesError = new Error("char boom")
    mockControls.loadBookRulesError = new Error("rules boom")
    mockControls.loadOutlineModelError = new Error("outline boom")

    const allFailed = await handleAuditScaleInflation({}, PROJECT)
    expect(allFailed.ok).toBe(true)
    expect(allFailed.loadedSources).toEqual({
      resourceLedger: false,
      characterStates: false,
      bookRules: false,
      outlineModel: false,
    })
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "audit.scale_inflation resource-ledger fallback",
      { error: "ledger boom" },
    )
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "audit.scale_inflation character-states fallback",
      { error: "char boom" },
    )
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "audit.scale_inflation book-rules fallback",
      { error: "rules boom" },
    )
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "audit.scale_inflation outline-model fallback",
      { error: "outline boom" },
    )

    // 3) optStrArr 校验失败分支
    await expect(handleAuditScaleInflation({ realmLadder: "炼气" }, PROJECT)).rejects.toThrow(/必须是字符串数组/)
    await expect(handleAuditScaleInflation({ realmLadder: ["炼气", "  "] }, PROJECT)).rejects.toThrow(
      /`realmLadder\[1\]` 必须是非空字符串/,
    )
  })
})

describe("w4-industrial-handlers: retcon_plan & resolve_retcon_ticket", () => {
  it("covers create/list/compile_patch_plan/resolve full paths, alias fallback, readFile error & validation errors", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const ch1Path = `${PROJECT}/QM/chapters/第1章 拜师.md`
    const ch2Path = `${PROJECT}/QM/chapters/第2章 试剑.md`
    const ch3Path = `${PROJECT}/QM/chapters/第3章 下山.md`
    const ch1Text = "林渊加入青云宗。\n青云派掌门颔首。\n"
    const ch2Text = "林渊在青云宗练剑。\n"
    const ch3Text = "林渊离开青云宗。\n"
    seedFile(ch1Path, ch1Text)
    seedFile(ch2Path, ch2Text)
    seedFile(ch3Path, ch3Text)
    seedFile(
      `${PROJECT}/.novel/entity-aliases.json`,
      JSON.stringify({ version: 1, aliases: { 青云宗: ["青云派"] }, lastUpdated: "2026-12-31T00:00:00.000Z" }),
    )

    // 默认 operation 缺省时走 list
    const emptyList = await handleReviewRetconPlan({}, PROJECT)
    expect(emptyList.operation).toBe("list")
    expect(emptyList.count).toBe(0)

    // 权限拦截
    await expect(
      handleReviewRetconPlan(
        { operation: "create", title: "改名", targetEntity: "青云宗", oldFact: "青云宗", newFact: "玄天宗" },
        PROJECT,
      ),
    ).rejects.toThrow(/PERMISSION_DENIED/)

    // 正常 create（带所有可选参数：planId / extraTerms / replacementMap / contextRadiusLines / chapters）
    const created = await handleReviewRetconPlan(
      {
        operation: "create",
        planId: "plan-full",
        title: "宗门改名",
        targetEntity: "青云宗",
        oldFact: "青云宗",
        newFact: "玄天宗",
        extraTerms: ["青云山门"],
        replacementMap: { 青云宗: "玄天宗", 青云派: "玄天宗" },
        contextRadiusLines: 2,
        chapters: [
          { chapterNumber: 1, filePath: ch1Path, content: ch1Text },
          { chapterNumber: 2, filePath: ch2Path, content: ch2Text },
          { chapterNumber: 3, filePath: ch3Path, content: ch3Text },
        ],
      },
      PROJECT,
      { allowCreate: true },
    )
    expect(created.ok).toBe(true)
    const tickets = (created.plan as { tickets: Array<{ ticketId: string; chapterNumber: number; filePath: string }> }).tickets
    expect(tickets.length).toBe(3)

    // 最小参数 create + alias 加载抛错降级分支
    mockControls.loadEntityAliasesError = new Error("alias store locked")
    const createdMin = await handleReviewRetconPlan(
      {
        operation: "create",
        title: "最小计划",
        targetEntity: "无别名实体",
        oldFact: "旧设定",
        newFact: "新设定",
      },
      PROJECT,
      { allowCreate: true },
    )
    expect(createdMin.ok).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "loadEntityAliases fallback to empty store",
      { error: "alias store locked" },
    )
    mockControls.loadEntityAliasesError = null

    // list 过滤 planId + targetEntity / extraTerms 预览 + 空数组形式
    const listById = await handleReviewRetconPlan(
      { operation: "list", planId: "plan-full", targetEntity: "青云宗" },
      PROJECT,
    )
    expect(listById.count).toBe(1)
    expect(listById.expandedTermsPreview).toContain("青云派")

    const listArr = await handleReviewRetconPlan(
      { operation: "list", extraTerms: ["青云宗", "青云阁"] },
      PROJECT,
    )
    expect(listArr.count).toBe(2)
    expect(listArr.expandedTermsPreview).toEqual(expect.arrayContaining(["青云宗", "青云派", "青云阁"]))

    const listEmptyTerms = await handleReviewRetconPlan({ operation: "list", extraTerms: [] }, PROJECT)
    expect(listEmptyTerms.expandedTermsPreview).toBeUndefined()

    // create 带合法 canonSupersedeMeta（含 newEdges）+ 非法 canonSupersedeMeta 校验分支
    const expectedNewEdges = [
      { id: "edge-new-1", source_id: "char:linyuan", target_id: "org:xuantian", predicate: "member_of", edge_kind: "membership", valid_at: 5 },
      { id: "edge-new-2", source_id: "char:linyuan", target_id: "org:qingyun", predicate: "former_member_of", invalid_at: 5 },
    ]
    const withMeta = await handleReviewRetconPlan(
      {
        operation: "create",
        planId: "plan-with-meta",
        title: "带覆盖元数据",
        targetEntity: "青云宗",
        oldFact: "旧",
        newFact: "新",
        canonSupersedeMeta: {
          oldEdgeIds: ["e1"],
          capChapter: 5,
          causedBy: "plan-with-meta",
          newEdges: expectedNewEdges,
        },
        chapters: [{ chapterNumber: 1, filePath: ch1Path, content: ch1Text }],
      },
      PROJECT,
      { allowCreate: true },
    )
    expect(withMeta.ok).toBe(true)
    const createdPlan = withMeta.plan as { canonSupersedeMeta?: { newEdges?: unknown } }
    expect(createdPlan.canonSupersedeMeta?.newEdges).toEqual(expectedNewEdges)
    await expect(
      handleReviewRetconPlan(
        {
          operation: "create",
          title: "x",
          targetEntity: "a",
          oldFact: "b",
          newFact: "c",
          canonSupersedeMeta: {
            oldEdgeIds: ["e1"],
            capChapter: 2,
            newEdges: [{ source_id: "char:a", target_id: "org:b", predicate: "member_of" }],
          },
        },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/newEdges\[0\].*id/)
    await expect(
      handleReviewRetconPlan(
        { operation: "create", title: "x", targetEntity: "a", oldFact: "b", newFact: "c", canonSupersedeMeta: "bad" },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/canonSupersedeMeta.*必须是对象/)
    await expect(
      handleReviewRetconPlan(
        { operation: "create", title: "x", targetEntity: "a", oldFact: "b", newFact: "c", canonSupersedeMeta: { oldEdgeIds: [] } },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/oldEdgeIds/)
    await expect(
      handleReviewRetconPlan(
        { operation: "create", title: "x", targetEntity: "a", oldFact: "b", newFact: "c", canonSupersedeMeta: { oldEdgeIds: ["e1"] } },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/capChapter/)
    await expect(
      handleReviewRetconPlan(
        { operation: "create", title: "x", targetEntity: "a", oldFact: "b", newFact: "c", canonSupersedeMeta: { oldEdgeIds: ["e1"], capChapter: 2, newEdges: "bad" } },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/newEdges.*必须是数组/)
    await expect(
      handleReviewRetconPlan(
        { operation: "create", title: "x", targetEntity: "a", oldFact: "b", newFact: "c", canonSupersedeMeta: { oldEdgeIds: ["e1"], capChapter: 2, newEdges: ["bad"] } },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/newEdges\[0\] 必须是对象/)

    // resolve_retcon_ticket 覆盖全部 4 种状态及可选参数（notes / verifiedSha256）
    const t1 = tickets.find((t) => t.chapterNumber === 1)!
    const t2 = tickets.find((t) => t.chapterNumber === 2)!
    const t3 = tickets.find((t) => t.chapterNumber === 3)!

    const resPatched = await handleAuditResolveRetconTicket(
      { planId: "plan-full", ticketId: t3.ticketId, status: "patched", verifiedSha256: "sha-patched", notes: "" },
      PROJECT,
    )
    expect(resPatched.ok).toBe(true)

    const resPending = await handleAuditResolveRetconTicket(
      { planId: "plan-full", ticketId: t3.ticketId, status: "pending" },
      PROJECT,
    )
    expect(resPending.ok).toBe(true)

    const resDismissed = await handleAuditResolveRetconTicket(
      { planId: "plan-full", ticketId: t3.ticketId, status: "dismissed", notes: "无需改动" },
      PROJECT,
    )
    expect(resDismissed.ok).toBe(true)

    await expect(
      handleAuditResolveRetconTicket(
        { planId: "plan-full", ticketId: t3.ticketId, status: "dismissed", notes: 123 },
        PROJECT,
      ),
    ).rejects.toThrow(/`notes` 必须是字符串/)

    // compile_patch_plan：
    // - t1 通过 chapterContentsByPath 传入（命中 contentsByPath[filePath] !== undefined 跳过读盘）
    // - t2 读盘失败（命中 catch + logger.warn）
    // - t3 为 dismissed（跳过读盘）
    readOverrides.set(norm(ch2Path), new Error("ENOENT: moved"))
    const compiled = await handleReviewRetconPlan(
      {
        operation: "compile_patch_plan",
        planId: "plan-full",
        chapterContentsByPath: { [ch1Path]: ch1Text },
        maxEditsPerChunk: 5,
      },
      PROJECT,
    )
    expect(compiled.ok).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "compile_patch_plan failed to read ticket chapter",
      expect.objectContaining({ ticketId: t2.ticketId, error: "ENOENT: moved" }),
    )

    // 恢复 t2 可读并走无 maxEditsPerChunk 编译，再全部 verified
    readOverrides.delete(norm(ch2Path))
    const compiledDefault = await handleReviewRetconPlan(
      { operation: "compile_patch_plan", planId: "plan-full" },
      PROJECT,
    )
    expect(compiledDefault.ok).toBe(true)
    expect(compiledDefault.readyTicketCount).toBe(2)

    await handleAuditResolveRetconTicket({ planId: "plan-full", ticketId: t1.ticketId, status: "verified" }, PROJECT)
    const finalResolved = await handleAuditResolveRetconTicket(
      { planId: "plan-full", ticketId: t2.ticketId, status: "verified", notes: "全部核验通过" },
      PROJECT,
    )
    expect(finalResolved.readyForCanonSupersede).toBe(true)

    // 校验错误分支
    await expect(handleReviewRetconPlan({ operation: "drop" }, PROJECT)).rejects.toThrow(/不支持的 operation/)
    await expect(
      handleReviewRetconPlan({ operation: "compile_patch_plan", planId: "no-such-plan" }, PROJECT),
    ).rejects.toThrow(/RETCON_PLAN_NOT_FOUND/)
    await expect(
      handleReviewRetconPlan(
        { operation: "compile_patch_plan", planId: "plan-full", chapterContentsByPath: "bad" },
        PROJECT,
      ),
    ).rejects.toThrow(/`chapterContentsByPath` 必须是映射对象/)
    await expect(
      handleReviewRetconPlan(
        { operation: "compile_patch_plan", planId: "plan-full", chapterContentsByPath: { [ch1Path]: 123 } },
        PROJECT,
      ),
    ).rejects.toThrow(/必须是字符串/)
    await expect(
      handleReviewRetconPlan(
        { operation: "create", title: "x", targetEntity: "a", oldFact: "b", newFact: "c", chapters: "bad" },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/`chapters` 必须是数组/)
    await expect(
      handleReviewRetconPlan(
        { operation: "create", title: "x", targetEntity: "a", oldFact: "b", newFact: "c", chapters: ["bad"] },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/chapters\[0\] 必须是对象/)
    await expect(
      handleReviewRetconPlan(
        {
          operation: "create",
          title: "x",
          targetEntity: "a",
          oldFact: "b",
          newFact: "c",
          chapters: [{ filePath: ch1Path, content: "ok" }],
        },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/chapterNumber 必须是正整数/)
    await expect(
      handleReviewRetconPlan(
        {
          operation: "create",
          title: "x",
          targetEntity: "a",
          oldFact: "b",
          newFact: "c",
          chapters: [{ chapterNumber: 1, filePath: ch1Path, content: 123 }],
        },
        PROJECT,
        { allowCreate: true },
      ),
    ).rejects.toThrow(/content 必须是字符串/)
    await expect(
      handleAuditResolveRetconTicket({ planId: "plan-full", ticketId: t1.ticketId, status: "bad" }, PROJECT),
    ).rejects.toThrow(/`status` 非法/)
  })
})

describe("w4-industrial-handlers: rules.manage_global_assets", () => {
  it("covers all 3 asset categories, all 5 authority term categories, promote/link options & validation", async () => {
    // 1) anti_ai_lexicon（省略可选字段 -> 默认空数组）
    const p1 = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        globalBaseDir: GLOBAL_BASE,
        category: "anti_ai_lexicon",
        assetId: "lex-min",
        title: "最小词库",
        trustLevel: "untrusted",
        origin: "book-1",
        alsoLinkToProject: false,
        payload: {},
      },
      PROJECT,
    )
    expect(p1.ok).toBe(true)
    expect(p1.linked).toBe(false)

    // 2) authority_dictionary（覆盖全部 5 个合法词条类别及可选字段）
    const p2 = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        globalBaseDir: GLOBAL_BASE,
        category: "authority_dictionary",
        assetId: "auth-dict-v1",
        title: "权威词典",
        trustLevel: "reviewed",
        sourceFileNames: ["terms.json"],
        payload: {
          terms: [
            {
              id: "t1",
              category: "proper_noun",
              canonical: "青云宗",
              forbiddenVariants: ["青云派"],
              verbatimPhrase: "青云宗山门",
              exemptContexts: ["历史传闻"],
              note: "正统宗门名",
            },
            { id: "t2", category: "official_title", canonical: "太尉" },
            { id: "t3", category: "law_decree", canonical: "禁武令" },
            { id: "t4", category: "martial_skill", canonical: "玄铁剑诀" },
            { id: "t5", category: "oath_contract", canonical: "断崖血誓" },
          ],
        },
      },
      PROJECT,
    )
    expect(p2.ok).toBe(true)
    expect(p2.linked).toBe(true)

    // 3) shared_world_bible（带 tags 与不带 tags）
    const p3 = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        globalBaseDir: GLOBAL_BASE,
        category: "shared_world_bible",
        assetId: "world-v1",
        title: "共享世界观",
        payload: {
          entries: [
            { id: "w1", key: "continent", category: "geo", title: "九州", content: "九州大陆设定", tags: ["地理"] },
            { id: "w2", key: "calendar", category: "time", title: "纪元", content: "天启纪元" },
          ],
        },
      },
      PROJECT,
    )
    expect(p3.ok).toBe(true)

    // link（不传 trustLevel 与 origin）
    const linkedMin = await handleRulesManageGlobalAssets(
      {
        operation: "link",
        globalBaseDir: GLOBAL_BASE,
        category: "shared_world_bible",
        assetPath: String(p3.assetPath),
      },
      "C:/books/book-link-min",
    )
    expect(linkedMin.ok).toBe(true)
    expect(linkedMin.totalRefs).toBe(1)

    // 校验错误分支
    await expect(
      handleRulesManageGlobalAssets(
        { operation: "promote", globalBaseDir: GLOBAL_BASE, trustLevel: "superadmin" },
        PROJECT,
      ),
    ).rejects.toThrow(/`trustLevel` 非法/)
    await expect(
      handleRulesManageGlobalAssets(
        { operation: "promote", globalBaseDir: GLOBAL_BASE, category: "anti_ai_lexicon", assetId: "a", title: "n", payload: "bad" },
        PROJECT,
      ),
    ).rejects.toThrow(/`asset` 必须是包含 category 与 data 的对象/)
    await expect(
      handleRulesManageGlobalAssets(
        {
          operation: "promote",
          globalBaseDir: GLOBAL_BASE,
          category: "unknown_cat",
          assetId: "a",
          title: "n",
          payload: {},
        },
        PROJECT,
      ),
    ).rejects.toThrow(/`asset\.category` 非法/)
    await expect(
      handleRulesManageGlobalAssets(
        {
          operation: "promote",
          globalBaseDir: GLOBAL_BASE,
          category: "authority_dictionary",
          assetId: "a",
          title: "n",
          payload: { terms: "bad" },
        },
        PROJECT,
      ),
    ).rejects.toThrow(/`asset\.data\.terms` 必须是数组/)
    await expect(
      handleRulesManageGlobalAssets(
        {
          operation: "promote",
          globalBaseDir: GLOBAL_BASE,
          category: "authority_dictionary",
          assetId: "a",
          title: "n",
          payload: { terms: ["bad"] },
        },
        PROJECT,
      ),
    ).rejects.toThrow(/terms\[0\] 必须是对象/)
    await expect(
      handleRulesManageGlobalAssets(
        {
          operation: "promote",
          globalBaseDir: GLOBAL_BASE,
          category: "authority_dictionary",
          assetId: "a",
          title: "n",
          payload: { terms: [{ id: "t1", category: "bad_cat", canonical: "x" }] },
        },
        PROJECT,
      ),
    ).rejects.toThrow(/不是合法的权威词条类别/)
    await expect(
      handleRulesManageGlobalAssets(
        {
          operation: "promote",
          globalBaseDir: GLOBAL_BASE,
          category: "shared_world_bible",
          assetId: "a",
          title: "n",
          payload: { entries: "bad" },
        },
        PROJECT,
      ),
    ).rejects.toThrow(/`asset\.data\.entries` 必须是数组/)
    await expect(
      handleRulesManageGlobalAssets(
        {
          operation: "promote",
          globalBaseDir: GLOBAL_BASE,
          category: "shared_world_bible",
          assetId: "a",
          title: "n",
          payload: { entries: [42] },
        },
        PROJECT,
      ),
    ).rejects.toThrow(/entries\[0\] 必须是对象/)
    await expect(
      handleRulesManageGlobalAssets({ operation: "purge", globalBaseDir: GLOBAL_BASE }, PROJECT),
    ).rejects.toThrow(/不支持的 operation "purge"/)
  })

  it("covers resolveGlobalBaseDir fallbacks: env vars, Tauri appDataDir success/error, and final throw", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})

    // 1) 通过 NIKO_BUDDY_GLOBAL_ASSETS_DIR / USERPROFILE / HOME 依次解析
    process.env.NIKO_BUDDY_GLOBAL_ASSETS_DIR = "C:/env-niko-global"
    const resEnv = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        category: "anti_ai_lexicon",
        assetId: "env-lex",
        title: "环境词库",
        payload: { slopWords: ["蓦然"] },
      },
      PROJECT,
    )
    expect(resEnv.ok).toBe(true)
    expect(vfsFiles.has(norm(`C:/env-niko-global/${String(resEnv.assetPath)}`))).toBe(true)

    delete process.env.NIKO_BUDDY_GLOBAL_ASSETS_DIR
    process.env.USERPROFILE = "C:/env-userprofile"
    const resUserProfile = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        category: "anti_ai_lexicon",
        assetId: "env-up",
        title: "用户目录词库",
        payload: {},
      },
      PROJECT,
    )
    expect(resUserProfile.ok).toBe(true)
    expect(vfsFiles.has(norm(`C:/env-userprofile/${String(resUserProfile.assetPath)}`))).toBe(true)

    delete process.env.USERPROFILE
    process.env.HOME = "C:/env-home"
    const resHome = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        category: "anti_ai_lexicon",
        assetId: "env-home",
        title: "Home词库",
        payload: {},
      },
      PROJECT,
    )
    expect(resHome.ok).toBe(true)
    expect(vfsFiles.has(norm(`C:/env-home/${String(resHome.assetPath)}`))).toBe(true)

    // 2) 清空三个环境变量，开启 Tauri appDataDir 成功解析
    delete process.env.NIKO_BUDDY_GLOBAL_ASSETS_DIR
    delete process.env.USERPROFILE
    delete process.env.HOME
    mockControls.isTauri = true
    mockControls.appDataDirResult = "C:/tauri-appdata"
    const resTauri = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        category: "anti_ai_lexicon",
        assetId: "tauri-lex",
        title: "桌面端词库",
        payload: {},
      },
      PROJECT,
    )
    expect(resTauri.ok).toBe(true)
    expect(vfsFiles.has(norm(`C:/tauri-appdata/${String(resTauri.assetPath)}`))).toBe(true)

    // 3) Tauri appDataDir 抛错 -> logger.warn 后继续抛出无法解析错误
    mockControls.appDataDirResult = new Error("tauri path unavailable")
    await expect(
      handleRulesManageGlobalAssets({ operation: "promote" }, PROJECT),
    ).rejects.toThrow(/缺少必填参数 `globalBaseDir` 且无法自动解析用户全局目录/)
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:w4-industrial",
      "appDataDir resolution failed for globalBaseDir",
      { error: "tauri path unavailable" },
    )

    // 4) 非 Tauri 且无环境变量 -> 直接抛出无法解析错误
    mockControls.isTauri = false
    await expect(
      handleRulesManageGlobalAssets({ operation: "link" }, PROJECT),
    ).rejects.toThrow(/缺少必填参数 `globalBaseDir` 且无法自动解析用户全局目录/)
  })
})
