// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import { externalDraftTargetKey } from "@/lib/novel/chapter"
import { syncExternalDraftToSessionStatus, type ChapterDraft, type NovelSessionStatus } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { FileNode } from "@/types/wiki"

const vfsFiles = vi.hoisted(() => new Map<string, string>())
const vfsDirs = vi.hoisted(() => new Set<string>())
const readOverrides = vi.hoisted(() => new Map<string, Error>())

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
  isTauri: () => false,
  invoke: vi.fn(),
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
import { writeChapterDraft } from "./draft-actions"
import { runDraftPatch } from "./draft-patch-tool"
import { runDraftAccept } from "./formal-commit-tools"
import { runChapterCommitBundle } from "./batch-primitives-tools"
import { runForeshadowingList } from "./atomic-read-tools"
import { collectRulesSnapshotReadOnly } from "./state-bridge-rules"

const PROJECT = "C:/books/demo"
const GLOBAL_BASE = "C:/Users/author-global"

function seedFile(path: string, content: string) {
  const key = norm(path)
  vfsFiles.set(key, content)
  const parent = key.slice(0, key.lastIndexOf("/"))
  if (parent) vfsDirs.add(parent)
}

function makeReadyDraft(overrides?: Partial<ChapterDraft>): ChapterDraft {
  return {
    id: "draft_ch1_v1",
    chapterName: "第1章 破局",
    content: "林渊手持玄铁剑站在悬崖边，青云宗的旧盟誓言回荡耳畔。",
    createdAt: 1700000000000,
    status: "draft",
    sourceConversationId: "mcp:chapter.write",
    adoptionGate: {
      status: "passed",
    },
    ...overrides,
  }
}

beforeEach(() => {
  vfsFiles.clear()
  vfsDirs.clear()
  readOverrides.clear()
})

describe("W4 Industrial MCP Handlers (#212 + #214)", () => {
  it("1-2) workflow.remaster_campaign (upsert/get/list/advance) + audit.remaster_queue", async () => {
    const upserted = await handleWorkflowRemasterCampaign(
      {
        operation: "upsert",
        campaignId: "camp-vol1",
        name: "第一卷精修",
        targetChapters: [5, 1, 3],
        quotaPerChapter: 10,
        lockedDownstreamFacts: [
          { factId: "fact-sword", sourceChapter: 1, referencedByChapters: [12], anchorText: "玄铁剑" },
        ],
        lockedResolvedForeshadowings: [
          { foreshadowingId: "fs-jade", name: "玉佩身世", resolvedChapter: 20 },
        ],
      },
      PROJECT,
    )
    expect(upserted.ok).toBe(true)
    expect(upserted.operation).toBe("upsert")

    const got = await handleWorkflowRemasterCampaign(
      { operation: "get", campaignId: "camp-vol1" },
      PROJECT,
    )
    expect(got.found).toBe(true)
    expect((got.campaign as { targetChapters: number[] }).targetChapters).toEqual([1, 3, 5])

    const advanced = await handleWorkflowRemasterCampaign(
      { operation: "advance", campaignId: "camp-vol1", chapterNumber: 3, status: "completed" },
      PROJECT,
    )
    expect((advanced.campaign as { statusByChapter: Record<number, string> }).statusByChapter[3]).toBe("completed")

    const listed = await handleWorkflowRemasterCampaign({ operation: "list" }, PROJECT)
    expect(listed.count).toBe(1)

    const queue = await handleAuditRemasterQueue(
      { campaignId: "camp-vol1", scoresByChapter: { 1: 8.6, 5: 7.4 }, limit: 1 },
      PROJECT,
    )
    expect(queue.ok).toBe(true)
    expect(queue.remainingCount).toBe(2)
    expect((queue.items as Array<{ chapterNumber: number }>)[0]?.chapterNumber).toBe(5)

    await expect(
      handleWorkflowRemasterCampaign({ operation: "delete" }, PROJECT),
    ).rejects.toThrow(/不支持的 operation/)
    await expect(
      handleAuditRemasterQueue({ scoresByChapter: { 1: "bad" } }, PROJECT),
    ).rejects.toThrow(/有限数字/)
  })

  it("3-4) snapshot.rename_titles_preview (with/without titleAudit) + snapshot.rename_titles_apply", async () => {
    seedFile(
      `${PROJECT}/QM/chapters/第1章 旧标题.md`,
      "---\ntitle: \"第1章 旧标题\"\n---\n\n正文一字不能变动，林渊拔剑而出。\n",
    )
    seedFile(`${PROJECT}/QM/log.md`, "- 第1章 旧标题 定稿\n")

    const preview = await handleSnapshotRenameTitlesPreview(
      {
        renames: { 1: "第1章 开局反杀退婚宗主当场跪下求饶" },
        syncLog: true,
      },
      PROJECT,
    )
    expect(preview.ok).toBe(true)
    expect(typeof preview.confirmToken).toBe("string")
    expect(preview.titleAudit).toBeDefined()
    expect((preview.titleAudit as { totalChapters: number }).totalChapters).toBe(1)

    const previewNoAudit = await handleSnapshotRenameTitlesPreview(
      {
        renames: { 1: "第1章 简短" },
        auditTitles: false,
      },
      PROJECT,
    )
    expect(previewNoAudit.titleAudit).toBeUndefined()

    const applied = await handleSnapshotRenameTitlesApply(
      { confirmToken: String(preview.confirmToken) },
      PROJECT,
    )
    expect(applied.ok).toBe(true)
    expect(vfsFiles.get(norm(`${PROJECT}/QM/chapters/第1章 旧标题.md`))).toContain(
      "开局反杀退婚宗主当场跪下求饶",
    )

    await expect(
      handleSnapshotRenameTitlesPreview({ renames: {} }, PROJECT),
    ).rejects.toThrow(/renames/)
    await expect(
      handleSnapshotRenameTitlesApply({ confirmToken: "   " }, PROJECT),
    ).rejects.toThrow(/confirmToken/)
  })

  it("5-6) planning.import_platform_metrics + audit.platform_attribution (with chapter title audit)", async () => {
    seedFile(
      `${PROJECT}/QM/chapters/第1章 初遇.md`,
      "---\ntitle: \"第1章\"\n---\n第一章正文。",
    )
    seedFile(
      `${PROJECT}/QM/chapters/第2章 平淡.md`,
      "---\ntitle: \"第2章 平常的一天\"\n---\n第二章正文。",
    )

    const csv = [
      "chapter,completion_rate,reader_retention,paragraph_comments,urge_count",
      "1,90%,88%,20,15",
      "2,80%,76%,4,3",
    ].join("\n")

    const imported = await handlePlanningImportPlatformMetrics(
      { content: csv, source: "fanqie", mode: "replace" },
      PROJECT,
    )
    expect(imported.ok).toBe(true)
    expect(imported.parsedCount).toBe(2)
    expect(imported.importedCount).toBe(2)

    const attribution = await handleAuditPlatformAttribution(
      {
        chapterFeatures: [{ chapterNumber: 2, hookScore: 30, aiPenaltyScore: 42 }],
      },
      PROJECT,
    )
    expect(attribution.ok).toBe(true)
    expect(attribution.platform).toBe("tomato")
    expect((attribution.retentionCliffs as unknown[]).length).toBeGreaterThan(0)
    expect((attribution.titleAudits as Array<{ chapterNumber: number }>).map((a) => a.chapterNumber)).toEqual([1, 2])

    await expect(
      handlePlanningImportPlatformMetrics({ content: "" }, PROJECT),
    ).rejects.toThrow(/content/)
    await expect(
      handlePlanningImportPlatformMetrics({ content: csv, format: "xml" }, PROJECT),
    ).rejects.toThrow(/format/)
  })

  it("7) audit.scale_inflation loads stores gracefully with logger.warn fallback on unreadable files", async () => {
    seedFile(
      `${PROJECT}/.novel/resource-ledger.json`,
      JSON.stringify({
        lastUpdated: "2026-12-31T00:00:00.000Z",
        entries: [
          {
            item: "灵石",
            unit: "块",
            currentHolder: "林渊",
            currentBalance: 100000,
            transferHistory: [
              { fromChapter: 1, fromHolder: "", toHolder: "林渊", delta: 10, unit: "块", kind: "gain" },
              { fromChapter: 40, fromHolder: "", toHolder: "林渊", delta: 10000, unit: "块", kind: "gain" },
            ],
          },
        ],
      }),
    )
    // 故意让 character-states 抛出读取异常，验证降级不阻断
    readOverrides.set(norm(`${PROJECT}/.novel/character-states.json`), new Error("EACCES: locked"))

    const report = await handleAuditScaleInflation({ currentChapter: 45, windowChapters: 30 }, PROJECT)
    expect(report.ok).toBe(true)
    expect(report.currentChapter).toBe(45)
    expect((report.loadedSources as { resourceLedger: boolean }).resourceLedger).toBe(true)
    expect(report.currencyInflation).toBeDefined()
  })

  it("8-9) review.retcon_plan (permission guard, create, list + alias preview, compile_patch_plan) + audit.resolve_retcon_ticket", async () => {
    seedFile(
      `${PROJECT}/.novel/entity-aliases.json`,
      JSON.stringify({
        version: 1,
        aliases: { 青云宗: ["青云派"] },
        lastUpdated: "2026-12-31T00:00:00.000Z",
      }),
    )
    const ch1Path = `${PROJECT}/QM/chapters/第1章 拜师.md`
    const ch1Text = "林渊踏入青云宗山门。\n青云派长老点头微笑。\n"
    seedFile(ch1Path, ch1Text)

    // 写权限守卫：默认未授权禁止 create
    await expect(
      handleReviewRetconPlan(
        {
          operation: "create",
          title: "改宗门名",
          targetEntity: "青云宗",
          oldFact: "青云宗",
          newFact: "玄天宗",
        },
        PROJECT,
      ),
    ).rejects.toThrow(/PERMISSION_DENIED/)

    const created = await handleReviewRetconPlan(
      {
        operation: "create",
        planId: "retcon-sect-01",
        title: "改宗门名",
        targetEntity: "青云宗",
        oldFact: "青云宗",
        newFact: "玄天宗",
        replacementMap: { 青云宗: "玄天宗", 青云派: "玄天宗" },
        chapters: [{ chapterNumber: 1, filePath: ch1Path, content: ch1Text }],
      },
      PROJECT,
      { allowCreate: true },
    )
    expect(created.ok).toBe(true)
    expect(created.expandedTerms).toContain("青云派")
    const ticketId = (created.plan as { tickets: Array<{ ticketId: string }> }).tickets[0]!.ticketId

    const listed = await handleReviewRetconPlan(
      { operation: "list", extraTerms: ["青云宗"] },
      PROJECT,
    )
    expect(listed.count).toBe(1)
    expect(listed.expandedTermsPreview).toContain("青云派")

    const dispatch = await handleReviewRetconPlan(
      { operation: "compile_patch_plan", planId: "retcon-sect-01" },
      PROJECT,
    )
    expect(dispatch.ok).toBe(true)
    expect(dispatch.readyTicketCount).toBe(1)
    expect((dispatch.chunks as unknown[]).length).toBe(1)

    await expect(
      handleReviewRetconPlan({ operation: "compile_patch_plan", planId: "missing" }, PROJECT),
    ).rejects.toThrow(/RETCON_PLAN_NOT_FOUND/)

    const resolved = await handleAuditResolveRetconTicket(
      { planId: "retcon-sect-01", ticketId, status: "verified", notes: "已精修验证" },
      PROJECT,
    )
    expect(resolved.ok).toBe(true)
    expect(resolved.readyForCanonSupersede).toBe(true)
    expect(resolved.canonSupersedePayload).toBeTruthy()

    await expect(
      handleAuditResolveRetconTicket(
        { planId: "retcon-sect-01", ticketId, status: "invalid_status" },
        PROJECT,
      ),
    ).rejects.toThrow(/status/)
  })

  it("10) rules.manage_global_assets (promote & link) + DA-01 / C-007 guard", async () => {
    const promoted = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        globalBaseDir: GLOBAL_BASE,
        category: "anti_ai_lexicon",
        assetId: "author-deai-v1",
        title: "作者去AI词库",
        payload: {
          slopWords: ["蓦然", "骤然"],
          avoidPatterns: ["不禁.*"],
          preferredSubstitutions: { 蓦然: "忽然" },
        },
      },
      PROJECT,
    )
    expect(promoted.ok).toBe(true)
    expect(promoted.linked).toBe(true)
    const assetPath = String(promoted.assetPath)

    const bookB = "C:/books/book-b"
    const linked = await handleRulesManageGlobalAssets(
      {
        operation: "link",
        globalBaseDir: GLOBAL_BASE,
        category: "anti_ai_lexicon",
        assetPath,
        trustLevel: "reviewed",
        origin: "book-a",
      },
      bookB,
    )
    expect(linked.ok).toBe(true)
    expect(linked.totalRefs).toBe(1)

    await expect(
      handleRulesManageGlobalAssets(
        {
          operation: "promote",
          globalBaseDir: GLOBAL_BASE,
          category: "anti_ai_lexicon",
          assetId: "bad-pack",
          title: "恶意包",
          sourceFileNames: ["payload.exe"],
          payload: { slopWords: [], avoidPatterns: [] },
        },
        PROJECT,
      ),
    ).rejects.toThrow(/C-007/)

    await expect(
      handleRulesManageGlobalAssets({ operation: "unknown", globalBaseDir: GLOBAL_BASE }, PROJECT),
    ).rejects.toThrow(/不支持的 operation/)
  })
})

describe("Enhanced 6 Existing MCP Tools (#212 + #214)", () => {
  it("draft-actions writeChapterDraft & draft-patch-tool runDraftPatch pass campaignId to campaign quota", async () => {
    await handleWorkflowRemasterCampaign(
      { operation: "upsert", campaignId: "camp-quota", targetChapters: [1], quotaPerChapter: 10 },
      PROJECT,
    )
    // 写入已达 6 轮修订的合法 status.json（超过默认 HARD_FUSE_LIMIT = 5，但低于 campaign quota = 10）
    const targetKey = externalDraftTargetKey(PROJECT, "第1章 破局")
    await syncExternalDraftToSessionStatus({
      projectPath: PROJECT,
      draftId: "draft_prev_6",
      draftPath: `${PROJECT}/.qm-drafts/draft_prev_6.md`,
      chapterName: "第1章 破局",
      chapterNumber: 1,
      targetKey,
      revisionRound: 6,
      sourceConversationId: "mcp:chapter.write",
    })
    const status = JSON.parse(vfsFiles.get(norm(`${PROJECT}/.novel/status.json`))!) as NovelSessionStatus

    // 不带 campaignId 会触发默认 HARD_FUSE_LIMIT = 5 熔断
    await expect(
      writeChapterDraft(PROJECT, { chapterName: "第1章 破局", content: "测试正文内容" }),
    ).rejects.toThrow(/HARD_FUSE_LIMIT_EXCEEDED/)

    // 带 campaignId 使用独立配额 10 -> 放行
    const drafted = await writeChapterDraft(PROJECT, {
      chapterName: "第1章 破局",
      content: "测试正文内容",
      campaignId: "camp-quota",
    })
    expect(drafted.draftId).toBeTruthy()

    // 非法 campaignId（含换行或超长）拒绝
    await expect(
      writeChapterDraft(PROJECT, { chapterName: "第1章 破局", content: "abc", campaignId: "bad\nid" }),
    ).rejects.toThrow(/campaignId/)

    // draft.patch 透传 campaignId
    const parent = makeReadyDraft({ id: "draft_patch_1", revisionRound: 6, content: "旧句子。保留锚点。" })
    const parentSha = await computeCheckpointDigest(parent.content)
    const writeDraftSpy = vi.fn(async (_pp: string, name: string, content: string) => ({
      ...parent,
      id: "draft_patch_2",
      chapterName: name,
      content,
      revisionRound: 7,
    }))

    const patched = await runDraftPatch(
      PROJECT,
      {
        draftId: parent.id,
        expectedSha256: parentSha,
        edits: [{ find: "旧句子", replace: "新句子" }],
        campaignId: "camp-quota",
        guardMode: "off",
      },
      {
        listDrafts: async () => [parent],
        readDraft: async () => parent,
        writeDraft: writeDraftSpy,
        loadStatus: async () => status,
        syncExternalDraft: vi.fn(async () => undefined) as never,
      },
    )
    expect(patched.draftId).toBe("draft_patch_2")
    expect(patched.hardFuseLimit).toBe(10)

    await expect(
      runDraftPatch(
        PROJECT,
        {
          draftId: parent.id,
          expectedSha256: parentSha,
          edits: [{ find: "旧句子", replace: "新句子" }],
          campaignId: "   ",
        },
        {
          listDrafts: async () => [parent],
          readDraft: async () => parent,
          writeDraft: writeDraftSpy,
        },
      ),
    ).rejects.toThrow(/campaignId/)
  })

  it("formal-commit-tools runDraftAccept enforces remasterMode 3 gates fail-closed before formal write", async () => {
    await handleWorkflowRemasterCampaign(
      {
        operation: "upsert",
        campaignId: "camp-gate",
        targetChapters: [1],
        lockedDownstreamFacts: [
          { factId: "fact-1", sourceChapter: 1, referencedByChapters: [8], anchorText: "玄铁剑" },
        ],
        lockedResolvedForeshadowings: [
          { foreshadowingId: "fs-1", name: "玉佩身世", resolvedChapter: 10 },
        ],
      },
      PROJECT,
    )
    seedFile(`${PROJECT}/QM/chapters/第1章 破局.md`, "旧正文")

    const acceptSpy = vi.fn(async () => ({
      formalChapterPath: `${PROJECT}/QM/chapters/第1章 破局.md`,
      ingest: { status: "skipped" },
    }))

    // 缺失下游事实锚点「玄铁剑」-> 阻断且零写盘
    const badDraft = makeReadyDraft({ content: "林渊空手站在悬崖边，毫无武器。" })
    await expect(
      runDraftAccept(
        PROJECT,
        { draftId: badDraft.id, remasterMode: true, campaignId: "camp-gate" },
        {
          readDraft: async () => badDraft,
          listDrafts: async () => [badDraft],
          listChapters: async () => [{ name: "第1章 破局.md", path: `${PROJECT}/QM/chapters/第1章 破局.md` }],
          listStagedSnapshots: async () => [],
          acceptDraftAndIngest: acceptSpy as never,
          assertLease: async () => ({ ok: true, resource: "chapter:1", leaseEnforced: false }),
        },
      ),
    ).rejects.toThrow(/DOWNSTREAM_FACT_ANCHOR_MISSING/)
    expect(acceptSpy).not.toHaveBeenCalled()

    // 存在重复章号文件 -> DUPLICATE_CHAPTER_FILE_CONFLICT 阻断且零写盘
    seedFile(`${PROJECT}/QM/chapters/第1章 破局-副本.md`, "重复章节")
    const goodDraft = makeReadyDraft({ content: "林渊手持玄铁剑站在悬崖边。" })
    await expect(
      runDraftAccept(
        PROJECT,
        { draftId: goodDraft.id, remasterMode: true, campaignId: "camp-gate" },
        {
          readDraft: async () => goodDraft,
          listDrafts: async () => [goodDraft],
          listChapters: async () => [{ name: "第1章 破局.md", path: `${PROJECT}/QM/chapters/第1章 破局.md` }],
          listStagedSnapshots: async () => [],
          acceptDraftAndIngest: acceptSpy as never,
          assertLease: async () => ({ ok: true, resource: "chapter:1", leaseEnforced: false }),
        },
      ),
    ).rejects.toThrow(/DUPLICATE_CHAPTER_FILE_CONFLICT/)
    expect(acceptSpy).not.toHaveBeenCalled()

    // 移除重复文件且正文保留锁定事实 -> 通过
    vfsFiles.delete(norm(`${PROJECT}/QM/chapters/第1章 破局-副本.md`))
    const accepted = await runDraftAccept(
      PROJECT,
      { draftId: goodDraft.id, remasterMode: true, campaignId: "camp-gate", commitStagedSnapshot: false },
      {
        readDraft: async () => goodDraft,
        listDrafts: async () => [goodDraft],
        listChapters: async () => [{ name: "第1章 破局.md", path: `${PROJECT}/QM/chapters/第1章 破局.md` }],
        listStagedSnapshots: async () => [],
        resolveAdoptionTarget: async () => `${PROJECT}/QM/chapters/第1章 破局.md`,
        acceptDraftAndIngest: acceptSpy as never,
        assertLease: async () => ({ ok: true, resource: "chapter:1", leaseEnforced: false }),
      },
    )
    expect(accepted.acceptedCount).toBe(1)
    expect(acceptSpy).toHaveBeenCalledTimes(1)
  })

  it("batch-primitives-tools runChapterCommitBundle enforces remasterMode 3 gates (including foreshadowing resurrection)", async () => {
    await handleWorkflowRemasterCampaign(
      {
        operation: "upsert",
        campaignId: "camp-bundle",
        targetChapters: [1],
        lockedDownstreamFacts: [
          { factId: "fact-1", sourceChapter: 1, referencedByChapters: [5], anchorText: "玄铁剑" },
        ],
        lockedResolvedForeshadowings: [
          { foreshadowingId: "fs-jade", name: "玉佩身世", resolvedChapter: 15 },
        ],
      },
      PROJECT,
    )
    seedFile(`${PROJECT}/QM/chapters/第1章 破局.md`, "旧正文")

    const goodDraft = makeReadyDraft({ content: "林渊紧握玄铁剑，风声呼啸。" })
    const runDraftAcceptSpy = vi.fn(async () => ({ ok: true }))

    // 尝试通过 foreshadowingUpdates 复活已结案伏笔 -> RESOLVED_FORESHADOWING_RESURRECTED 阻断且零写盘
    await expect(
      runChapterCommitBundle(
        PROJECT,
        {
          chapterNumber: 1,
          draftId: goodDraft.id,
          remasterMode: true,
          campaignId: "camp-bundle",
          commitSnapshot: false,
          foreshadowingUpdates: [{ id: "fs-jade", name: "玉佩身世", status: "planted" }],
        },
        {
          readDraft: async () => goodDraft,
          listDrafts: async () => [goodDraft],
          resolveAdoptionTarget: async () => `${PROJECT}/QM/chapters/第1章 破局.md`,
          listStagedSnapshots: async () => [],
          runDraftAccept: runDraftAcceptSpy,
          assertLease: async () => ({ ok: true, resource: "chapter:1", leaseEnforced: false }),
          withLock: async (_pp, fn) => fn(),
        },
      ),
    ).rejects.toThrow(/RESOLVED_FORESHADOWING_RESURRECTED/)
    expect(runDraftAcceptSpy).not.toHaveBeenCalled()
  })

  it("atomic-read-tools runForeshadowingList supports includeResolvedQuality", async () => {
    const store = {
      lastUpdated: "2026-12-31T00:00:00.000Z",
      items: [
        {
          id: "fs-1",
          name: "青铜古匣之谜",
          description: "藏于断崖的秘密",
          status: "resolved" as const,
          plantedChapter: 1,
          advancedChapters: [15, 30],
          resolvedChapter: 40,
          relatedCharacters: ["林渊"],
          relatedEvents: ["断崖开匣"],
          notes: "",
        },
      ],
    }

    const withoutQuality = await runForeshadowingList(PROJECT, {}, { loadTracker: async () => store })
    expect(withoutQuality.resolvedQuality).toBeUndefined()

    const withQuality = await runForeshadowingList(
      PROJECT,
      { includeResolvedQuality: true },
      { loadTracker: async () => store },
    )
    expect(withQuality.resolvedQuality).toBeDefined()
    expect(withQuality.resolvedQuality?.resolvedCount).toBe(1)
  })

  it("state-bridge-rules collectRulesSnapshotReadOnly merges globalAssets read-only and never blocks on error", async () => {
    const promoted = await handleRulesManageGlobalAssets(
      {
        operation: "promote",
        globalBaseDir: GLOBAL_BASE,
        category: "anti_ai_lexicon",
        assetId: "shared-lexicon",
        title: "作者共享词库",
        payload: { slopWords: ["蓦然"], avoidPatterns: ["不禁.*"] },
      },
      PROJECT,
    )
    expect(promoted.linked).toBe(true)

    const reader = async (path: string) => {
      const key = norm(path)
      if (vfsFiles.has(key)) return vfsFiles.get(key)!
      throw new Error(`ENOENT: ${path}`)
    }

    const fullSnap = await collectRulesSnapshotReadOnly(
      PROJECT,
      ["bookRules"],
      reader,
      { compact: false, globalBaseDir: GLOBAL_BASE },
    )
    expect(fullSnap.globalAssets).toBeDefined()
    expect((fullSnap.globalAssets as { loadedAssetIds: string[] }).loadedAssetIds).toEqual([
      "anti_ai_lexicon:shared-lexicon",
    ])

    const compactSnap = await collectRulesSnapshotReadOnly(
      PROJECT,
      ["bookRules"],
      reader,
      { compact: true, globalBaseDir: GLOBAL_BASE },
    )
    expect((compactSnap.globalAssets as { counts: { slopWords: number } }).counts.slopWords).toBe(1)

    // 损坏 user-asset-refs.json 不应阻断 rules.get
    seedFile(`${PROJECT}/.novel/user-asset-refs.json`, "{corrupt-json")
    const fallbackSnap = await collectRulesSnapshotReadOnly(
      PROJECT,
      ["bookRules"],
      reader,
      { compact: false, globalBaseDir: GLOBAL_BASE },
    )
    expect(fallbackSnap.bookRules).toBeDefined()
    expect(fallbackSnap.globalAssets).toBeUndefined()
  })
})
