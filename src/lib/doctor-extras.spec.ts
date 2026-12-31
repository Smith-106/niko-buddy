import { describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn(async (p: string) =>
    p.endsWith("translation-drafts") ? [{ name: "1.md", path: p + "/1.md", is_dir: false }] : [],
  ),
  readFile: vi.fn<(p: string) => Promise<string>>(async () => ""),
  getWriterPluginStatus: vi.fn<() => Promise<unknown>>(async () => ({
    pluginName: "niko-buddy-writer",
    pluginVersion: "1.8.0",
    declarativeOnly: true,
    skillCount: 1,
    agentCount: 1,
    isolatedPluginPath: "/isolated",
    isolatedPluginUpToDate: true,
    projectPath: "/p/book",
    projectState: "synced",
    projectVersion: "1.8.0",
    projectHasClaudeMd: false,
    globalInstalled: false,
    globalEnabled: false,
    globalUpToDate: false,
    globalPath: null,
    parentCodeRepoWarning: null,
  })),
}))

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    getWriterPluginStatus: () => fsMocks.getWriterPluginStatus(),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
  }
})
vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return { ...actual, getCanonRevision: vi.fn(async () => 3) }
})
vi.mock("@/lib/novel/fts-index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/fts-index")>()
  return {
    ...actual,
    loadFtsIndex: vi.fn(async () => ({ version: 1, docs: {}, postings: {} })),
    rebuildWikiFtsIndex: vi.fn(async () => ({ indexed: 2, errors: [] as string[] })),
  }
})
vi.mock("@/lib/novel/canon/fanfic-canon-import", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon/fanfic-canon-import")>()
  return { ...actual, loadFanficMergeProposal: vi.fn(async () => null) }
})
vi.mock("@/lib/novel/planning/volume", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning/volume")>()
  return { ...actual, getChapterVolumes: vi.fn(async () => [{ volumeNumber: 2, title: "卷二", summary: "", chapterRangeStart: 1, chapterRangeEnd: 10 }]) }
})
vi.mock("@/lib/novel/novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/novel-session-status")>()
  return {
    ...actual,
    loadNovelSessionStatus: vi.fn(async () => ({
      current_task: { task_id: "t1", status: "running", chapter_number: 5 },
      stage_metrics: [
        { stage: "write_llm", tokenCost: 100, latencyMs: 50 },
        { stage: "six_dim", tokenCost: 200, latencyMs: 70 },
      ],
    })),
  }
})
vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
    triggerIdleCompaction: vi.fn(async () => ({ chunks_compacted: 1, old_fragments_cleared: 0 })),
    listExpectedVectorPageIds: vi.fn(async () => []),
    vectorReconcilePages: vi.fn(async () => ({
      deleted_pages: [],
      missing_pages: [],
      unchanged_pages: [],
      failed_pages: [],
      drifted: 0,
      pending_consumed: 0,
      skipped: true,
    })),
  }
})
vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>()
  return {
    ...actual,
    invoke: vi.fn(async () => ({ skipped: true, deleted_pages: [], upserted_pages: [], failed_pages: [] })),
  }
})

import {
  collectDoctorExtras,
  collectUserAuthorizedDiagnosticBundle,
  safeBackfillLegacyFacts,
  safeRebuildFtsIndex,
  safeRunVectorReconcile,
  safeTriggerVectorCompaction,
} from "./doctor-extras"
import { addFact, emptyFactsFile, saveFactsFile } from "@/lib/novel/canon/facts-store"

describe("doctor-extras", () => {
  it("聚合9项真实extras", async () => {
    const e = await collectDoctorExtras("/p/book")
    expect(e.canonDualWriteEnabled).toBe(true)
    expect(e.ftsIndexReady).toBe(true)
    expect(e.budgetTasks).toEqual([{ taskId: "t1" }])
    expect(e.translationDraftCount).toBe(1)
    expect(e.playGraphErrors).toBe(0)
    // 卷纲真源：第 2 卷（1-10 章）第 5 章 → 卷内第 5 章，段 = 承。
    expect(e.volumeArc?.volumeNumber).toBe(2)
    expect(e.volumeArc?.segment).toBe("承")
    expect(e.volumeArc?.completedInVolume).toBe(5)
    // budget 台账真源：stage_metrics 累计。
    expect(e.budgetTotals).toEqual({ tokenCost: 300, latencyMs: 120, entries: 2 })
    expect(e.openKbLintIssues).toBe(0)
    expect(e.openKbLintSummary?.scannedPages).toBe(0)
  })

  it("自愈动作成功路径", async () => {
    expect((await safeRebuildFtsIndex("/p/book")).indexed).toBe(2)
    expect((await safeTriggerVectorCompaction("/p/book")).ok).toBe(true)
    expect((await safeRunVectorReconcile("/p/book")).ok).toBe(true)
  })

  it("空清单对账诚实展示已跳过，不假报 deleted", async () => {
    const r = await safeRunVectorReconcile("/p/book")
    expect(r.ok).toBe(true)
    expect(r.skipped).toBe(true)
    expect(r.detail).toBe("skipped_no_manifest")
    expect(r.detail).not.toContain("deleted=")
  })
})

import { getCanonRevision } from "@/lib/novel/canon"
import { loadFtsIndex, rebuildWikiFtsIndex } from "@/lib/novel/fts-index"
import { loadFanficMergeProposal } from "@/lib/novel/canon/fanfic-canon-import"
import { loadNovelSessionStatus } from "@/lib/novel/novel-session-status"
import { getChapterVolumes } from "@/lib/novel/planning/volume"
import { listDirectory } from "@/commands/fs"
import { listExpectedVectorPageIds, triggerIdleCompaction, vectorReconcilePages } from "@/lib/embedding"

describe("doctor-extras 覆盖补齐：IO 兜底 + 自愈失败分支", () => {
  it("全部 IO 失败 → 兜底默认值（canon 关/fts 未就绪/空台账/零草稿/零错误）", async () => {
    vi.mocked(getCanonRevision).mockRejectedValueOnce(new Error("canon down"))
    vi.mocked(loadFtsIndex).mockRejectedValueOnce(new Error("fts down"))
    vi.mocked(loadNovelSessionStatus).mockRejectedValueOnce(new Error("status down"))
    vi.mocked(loadFanficMergeProposal).mockRejectedValueOnce(new Error("pending down"))
    vi.mocked(listDirectory).mockRejectedValueOnce(new Error("ls down"))
    const e = await collectDoctorExtras("/p/book")
    expect(e.canonDualWriteEnabled).toBe(false)
    expect(e.ftsIndexReady).toBe(false)
    expect(e.budgetTasks).toEqual([])
    expect(e.budgetTotals).toEqual({ tokenCost: 0, latencyMs: 0, entries: 0 })
    expect(e.volumeArc).toBeNull()
    expect(e.fanficMergePending).toBeNull()
    expect(e.translationDraftCount).toBe(0)
    expect(e.playGraphErrors).toBe(0)
  })

  it("completed 会话 → budgetCompleted 记账；fanfic pending 非空 → 透出 source/mode", async () => {
    vi.mocked(loadNovelSessionStatus).mockResolvedValueOnce({
      current_task: { task_id: "t9", status: "completed", chapter_number: 2 },
      stage_metrics: [],
    } as never)
    vi.mocked(loadFanficMergeProposal).mockResolvedValueOnce({ sourceBookId: "lib-1", mode: "au" } as never)
    const e = await collectDoctorExtras("/p/book")
    expect(e.budgetCompleted).toEqual(["t9"])
    expect(e.fanficMergePending).toEqual({ sourceBookId: "lib-1", mode: "au" })
  })

  it("卷纲读取抛错 → volumeArc 置 null（不中断整单采集）", async () => {
    vi.mocked(getChapterVolumes).mockRejectedValueOnce(new Error("volumes down"))
    const e = await collectDoctorExtras("/p/book")
    expect(e.volumeArc).toBeNull()
    // 台账仍正常累计（默认 session：100+200 tokenCost，50+70 latencyMs，两条）
    expect(e.budgetTotals).toEqual({ tokenCost: 300, latencyMs: 120, entries: 2 })
  })

  it("重建索引抛错 → indexed=0 + 错误信息（不抛）", async () => {
    vi.mocked(rebuildWikiFtsIndex).mockRejectedValueOnce(new Error("rebuild down"))
    const r = await safeRebuildFtsIndex("/p/book")
    expect(r.indexed).toBe(0)
    expect(r.errors.join("")).toContain("rebuild down")
  })

  it("向量压实抛错 → ok=false + 错误信息", async () => {
    vi.mocked(triggerIdleCompaction).mockRejectedValueOnce(new Error("compact down"))
    const r = await safeTriggerVectorCompaction("/p/book")
    expect(r.ok).toBe(false)
    expect(r.detail).toContain("compact down")
  })

  it("对账非跳过 → ok + deleted 计数", async () => {
    vi.mocked(listExpectedVectorPageIds).mockResolvedValueOnce(["ch-001"])
    vi.mocked(vectorReconcilePages).mockResolvedValueOnce({
      deleted_pages: ["a", "b"],
      missing_pages: [],
      unchanged_pages: ["ch-001"],
      failed_pages: [],
      drifted: 2,
      pending_consumed: 0,
      skipped: false,
    })
    const r = await safeRunVectorReconcile("/p/book")
    expect(r.ok).toBe(true)
    expect(r.detail).toBe("deleted=2")
    expect(vectorReconcilePages).toHaveBeenCalledWith("/p/book", ["ch-001"], { pruneStale: true })
  })

  it("对账非跳过且存在缺失页 → detail 同时附 missing 计数并输出真实路径存在性统计", async () => {
    vi.mocked(listExpectedVectorPageIds).mockResolvedValueOnce(["ch-001", "ch-002"])
    vi.mocked(vectorReconcilePages).mockResolvedValueOnce({
      deleted_pages: ["stale-1"],
      missing_pages: ["ch-002"],
      unchanged_pages: ["ch-001"],
      failed_pages: [],
      drifted: 2,
      pending_consumed: 0,
      skipped: false,
    })
    const r = await safeRunVectorReconcile("/p/book")
    expect(r.ok).toBe(true)
    expect(r.detail).toBe("deleted=1,missing=1")
    expect(r.pathStats).toEqual({
      expectedCount: 2,
      presentCount: 1,
      missingCount: 1,
      deletedCount: 1,
      failedCount: 0,
      inSync: false,
    })
  })

  it("对账非跳过全同步与存在 failed_pages 分支 → 诚实统计路径存在性", async () => {
    vi.mocked(listExpectedVectorPageIds).mockResolvedValueOnce(["ch-001"])
    vi.mocked(vectorReconcilePages).mockResolvedValueOnce({
      deleted_pages: [],
      missing_pages: [],
      unchanged_pages: ["ch-001"],
      failed_pages: [],
      drifted: 0,
      pending_consumed: 0,
      skipped: false,
    })
    const synced = await safeRunVectorReconcile("/p/book")
    expect(synced.ok).toBe(true)
    expect(synced.detail).toBe("deleted=0")
    expect(synced.pathStats).toEqual({
      expectedCount: 1,
      presentCount: 1,
      missingCount: 0,
      deletedCount: 0,
      failedCount: 0,
      inSync: true,
    })

    vi.mocked(listExpectedVectorPageIds).mockResolvedValueOnce(["ch-001", "ch-002"])
    vi.mocked(vectorReconcilePages).mockResolvedValueOnce({
      deleted_pages: [],
      missing_pages: [],
      unchanged_pages: ["ch-001"],
      failed_pages: ["ch-002"],
      drifted: 1,
      pending_consumed: 0,
      skipped: false,
    })
    const withFailed = await safeRunVectorReconcile("/p/book")
    expect(withFailed.ok).toBe(true)
    expect(withFailed.detail).toBe("deleted=0,failed=1")
    expect(withFailed.pathStats?.inSync).toBe(false)
    expect(withFailed.pathStats?.failedCount).toBe(1)
  })

  it("对账抛错 → ok=false + 错误信息", async () => {
    vi.mocked(vectorReconcilePages).mockRejectedValueOnce(new Error("invoke down"))
    const r = await safeRunVectorReconcile("/p/book")
    expect(r.ok).toBe(false)
    expect(r.detail).toContain("invoke down")
  })

  it("OpenKB wiki 存在断链与孤立条目时汇总 openKbLintIssues 与分维统计", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki")) {
        return [
          {
            name: "entities",
            path: "/p/book/wiki/entities",
            is_dir: true,
            children: [{ name: "hero.md", path: "/p/book/wiki/entities/hero.md", is_dir: false }],
          },
        ]
      }
      return []
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("hero.md")) {
        return "---\ntype: character\ntitle: 主角\nupdated: 2026-12-01\n---\n提及 [[broken-ref]]"
      }
      return ""
    })
    const e = await collectDoctorExtras("/p/book")
    expect(e.openKbLintIssues).toBeGreaterThanOrEqual(2)
    expect(e.openKbLintSummary?.scannedPages).toBe(1)
    expect(e.openKbLintSummary?.byDimension.broken_wikilink).toBe(1)
    expect(e.openKbLintSummary?.byDimension.orphan_entry).toBe(1)
    // #196.13：保留并透传 openKbLintIssueDetails（含精确 file 与 1-based line）
    const brokenDetail = e.openKbLintIssueDetails.find((d) => d.dimension === "broken_wikilink")
    expect(brokenDetail).toMatchObject({
      file: "wiki/entities/hero.md",
      line: 6,
      dimension: "broken_wikilink",
      severity: "error",
      target: "broken-ref",
    })
    expect(brokenDetail?.message).toContain("broken-ref")
  })

  it("collectUserAuthorizedDiagnosticBundle：未授权时 fail-closed 不读盘，授权后返回全脱敏诊断包", async () => {
    vi.mocked(loadNovelSessionStatus).mockClear()
    await expect(
      collectUserAuthorizedDiagnosticBundle("C:\\Users\\niko\\books\\demo", { userAuthorized: false }),
    ).rejects.toThrow("userAuthorized")
    expect(loadNovelSessionStatus).not.toHaveBeenCalled()

    const bundle = await collectUserAuthorizedDiagnosticBundle("C:\\Users\\niko\\books\\demo", {
      userAuthorized: true,
      configSummary: { apiKey: "sk-proj-leak123456", note: "Bearer tok_xyz_12345" },
      snapshotSummary: { content: "绝对禁止泄露的章节正文" },
    })
    const raw = JSON.stringify(bundle)
    expect(bundle.authorizedByUser).toBe(true)
    expect(raw).not.toContain("C:\\\\Users\\\\niko")
    expect(raw).not.toContain("sk-proj-leak123456")
    expect(raw).not.toContain("tok_xyz_12345")
    expect(raw).not.toContain("绝对禁止泄露的章节正文")
    expect(raw).not.toContain("books/demo")
    expect(bundle.payload.snapshotSummary?.projectPathHint).toBe("<PROJECT_ROOT>")
    expect(bundle.payload.doctorExtras?.canonDualWriteEnabled).toBe(true)

    const nonUsersBundle = await collectUserAuthorizedDiagnosticBundle("D:\\writing\\机密书名", {
      userAuthorized: true,
    })
    const nonUsersRaw = JSON.stringify(nonUsersBundle)
    expect(nonUsersBundle.payload.snapshotSummary?.projectPathHint).toBe("<PROJECT_ROOT>")
    expect(nonUsersRaw).not.toContain("writing")
    expect(nonUsersRaw).not.toContain("机密书名")

    const emptyPathBundle = await collectUserAuthorizedDiagnosticBundle("", { userAuthorized: true })
    expect(emptyPathBundle.payload.snapshotSummary?.projectPathHint).toBe("<NONE>")
  })

  it("Issue #148: collectDoctorExtras 只读探测 legacyFactsHealth 且 safeBackfillLegacyFacts 可执行一键自愈并容错", async () => {
    let seeded = emptyFactsFile()
    seeded = addFact(seeded, {
      subject: "沈青",
      predicate: "状态",
      object: "沈青分红比例定为三成",
      valid_at: 10,
      source: "chapter-ingest newCanonFacts",
    })
    seeded = addFact(seeded, {
      subject: "沈青",
      predicate: "状态",
      object: "沈青分红比例调整为五成",
      valid_at: 20,
      source: "chapter-ingest newCanonFacts",
    })
    const factsRaw = saveFactsFile(seeded)
    const promosRaw = JSON.stringify({
      records: {
        "canon-dual-write:ch-10:ep-1:1": {
          channel: "canon-dual-write",
          status: "promoted",
          indexMode: "fts_only",
        },
        "canon-dual-write:ch-11:ep-2:1": {
          channel: "canon-dual-write",
          status: "promoted",
        },
      },
    })

    const prevReadImpl = fsMocks.readFile.getMockImplementation()
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (String(p).endsWith(".novel/facts.json")) return factsRaw
      if (String(p).endsWith(".novel/promotions.json")) return promosRaw
      return ""
    })
    try {
      const extras = await collectDoctorExtras("/p/book")
      expect(extras.legacyFactsHealth).toMatchObject({
        factsTotal: 2,
        supersededFactsCount: 0,
        unstructuredFactsCount: 2,
        enrichableFactsCount: 2,
        potentialSupersedeCount: 1,
        promotionsMissingIndexModeCount: 1,
        promotionsFtsOnlyCount: 1,
        needsBackfill: true,
      })

      const healOk = await safeBackfillLegacyFacts("/p/book")
      expect(healOk.ok).toBe(true)
      expect(healOk.factsUpdated).toBe(true)
      expect(healOk.predicatesEnriched).toBe(2)
      expect(healOk.supersededCount).toBe(1)
      expect(healOk.promotionsBackfilledCount).toBe(1)
      expect(healOk.promotionsPendingWrite).toBe(false)

      fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: locked"))
      const healErr = await safeBackfillLegacyFacts("/p/book")
      expect(healErr.ok).toBe(false)
      expect(healErr.detail).toContain("EACCES")
    } finally {
      fsMocks.readFile.mockImplementation(prevReadImpl ?? (async () => ""))
    }
  })

  it("Issue #210-8: collectDoctorExtras 探测写作插件版本漂移并优雅降级异常", async () => {
    fsMocks.getWriterPluginStatus.mockResolvedValueOnce({
      pluginVersion: "1.8.0",
      projectState: "needs_update",
      projectVersion: "1.6.0",
      isolatedPluginUpToDate: true,
    })
    const drifted = await collectDoctorExtras("/p/book")
    expect(drifted.workspaceMaintenanceHints).toHaveLength(1)
    expect(drifted.workspaceMaintenanceHints?.[0]).toMatchObject({
      kind: "writer_plugin_drift",
      severity: "warn",
    })
    expect(drifted.workspaceMaintenanceHints?.[0]?.summary).toContain("1.6.0 -> 1.8.0")

    fsMocks.getWriterPluginStatus.mockRejectedValueOnce(new Error("IPC unavailable"))
    const degraded = await collectDoctorExtras("/p/book")
    expect(degraded.workspaceMaintenanceHints).toEqual([])
  })
})
