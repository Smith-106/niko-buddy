// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import {
  advanceRemasterChapterStatus,
  evaluateRemasterCommitGates,
  loadRemasterCampaign,
  loadRemasterCampaignStore,
  queryRemasterQueue,
  upsertRemasterCampaign,
  type RemasterCampaignFsDeps,
} from "./remaster-campaign"

function createMemoryFs(initialFiles: Record<string, string> = {}) {
  const files = new Map<string, string>(
    Object.entries(initialFiles).map(([k, v]) => [k.replace(/\\/g, "/"), v]),
  )
  const dirs = new Set<string>()
  const createdDirs: string[] = []
  let tick = 0

  const deps: RemasterCampaignFsDeps = {
    fileExists: vi.fn(async (p: string) => files.has(p.replace(/\\/g, "/"))),
    readFile: vi.fn(async (p: string) => {
      const key = p.replace(/\\/g, "/")
      const val = files.get(key)
      if (val === undefined) throw new Error(`ENOENT: no such file ${key}`)
      return val
    }),
    writeFileAtomic: vi.fn(async (p: string, content: string) => {
      files.set(p.replace(/\\/g, "/"), content)
    }),
    createDirectory: vi.fn(async (p: string) => {
      const key = p.replace(/\\/g, "/")
      dirs.add(key)
      createdDirs.push(key)
    }),
    listDirectory: vi.fn(async (dirPath: string): Promise<FileNode[]> => {
      const prefix = `${dirPath.replace(/\\/g, "/").replace(/\/+$/, "")}/`
      const nodes: FileNode[] = []
      for (const filePath of files.keys()) {
        if (!filePath.startsWith(prefix)) continue
        const rest = filePath.slice(prefix.length)
        if (rest.includes("/")) continue
        nodes.push({ name: rest, path: filePath, is_dir: false })
      }
      if (nodes.length === 0 && !dirs.has(dirPath.replace(/\\/g, "/"))) {
        throw new Error(`ENOENT: no such directory ${dirPath}`)
      }
      return nodes
    }),
    now: () => {
      tick += 1
      return `2026-12-31T00:00:0${tick}.000Z`
    },
  }

  return { files, dirs, createdDirs, deps }
}

describe("remaster-campaign store & lifecycle", () => {
  it("loads empty store when missing or ENOENT race, and throws on malformed/invalid JSON", async () => {
    const { deps } = createMemoryFs()
    const empty = await loadRemasterCampaignStore("C:\\book\\", deps)
    expect(empty).toEqual({ schemaVersion: 1, campaigns: {} })
    expect(await loadRemasterCampaign("C:/book", "camp-1", deps)).toBeNull()

    // ENOENT race between fileExists and readFile
    const raceDeps: RemasterCampaignFsDeps = {
      fileExists: vi.fn(async () => true),
      readFile: vi.fn(async () => {
        throw new Error("ENOENT: vanished")
      }),
    }
    expect(await loadRemasterCampaignStore("C:/book", raceDeps)).toEqual({
      schemaVersion: 1,
      campaigns: {},
    })

    // Non-ENOENT read error propagates
    const ioErrDeps: RemasterCampaignFsDeps = {
      fileExists: vi.fn(async () => true),
      readFile: vi.fn(async () => {
        throw new Error("EACCES: permission denied")
      }),
    }
    await expect(loadRemasterCampaignStore("C:/book", ioErrDeps)).rejects.toThrow("EACCES")

    // Malformed JSON
    const badJson = createMemoryFs({ ["C:/book/.novel/remaster-campaigns.json"]: "{bad" })
    await expect(loadRemasterCampaignStore("C:/book", badJson.deps)).rejects.toThrow("Malformed JSON")

    // Wrong schemaVersion
    const badSchema = createMemoryFs({
      ["C:/book/.novel/remaster-campaigns.json"]: JSON.stringify({ schemaVersion: 2, campaigns: {} }),
    })
    await expect(loadRemasterCampaignStore("C:/book", badSchema.deps)).rejects.toThrow("Invalid schema")

    // Invalid campaign entry
    const badEntry = createMemoryFs({
      ["C:/book/.novel/remaster-campaigns.json"]: JSON.stringify({
        schemaVersion: 1,
        campaigns: { c1: "not-an-object" },
      }),
    })
    await expect(loadRemasterCampaignStore("C:/book", badEntry.deps)).rejects.toThrow("Invalid campaign entry")
  })

  it("creates and updates discrete cross-volume campaigns with deduped sorted chapters and atomic writes", async () => {
    const { files, deps } = createMemoryFs()
    const created = await upsertRemasterCampaign(
      "C:/book",
      {
        campaignId: "vol1-3-remaster",
        name: "31章跨卷旧章重制",
        targetChapters: [58, 12, 48, 12, 52, 55],
        baselineSha256ByChapter: { 48: "aaa111", 52: "bbb222" },
        lockedDownstreamFacts: [
          {
            factId: "fact-1",
            sourceChapter: 48,
            referencedByChapters: [80, 61, 80],
            anchorText: "青铜古剑断成两截",
            subject: "主角",
            predicate: "持有",
          },
          {
            factId: "",
            referencedByChapters: [90],
            anchorText: "ignored",
          },
        ],
        lockedResolvedForeshadowings: [
          { foreshadowingId: "fs-1", name: "黑袍使者真实身份", resolvedChapter: 40 },
          { foreshadowingId: "fs-bad", name: "ignored", resolvedChapter: 0 },
        ],
      },
      deps,
    )

    expect(created.targetChapters).toEqual([12, 48, 52, 55, 58])
    expect(created.quotaPerChapter).toBe(10)
    expect(created.statusByChapter).toEqual({
      12: "pending",
      48: "pending",
      52: "pending",
      55: "pending",
      58: "pending",
    })
    expect(created.lockedDownstreamFacts).toHaveLength(1)
    expect(created.lockedDownstreamFacts[0]?.referencedByChapters).toEqual([61, 80])
    expect(created.lockedResolvedForeshadowings).toHaveLength(1)
    expect(files.has("C:/book/.novel/remaster-campaigns.json")).toBe(true)

    // Advance one chapter status, then update campaign preserving existing status & createdAt
    await advanceRemasterChapterStatus(
      "C:/book",
      { campaignId: "vol1-3-remaster", chapterNumber: 48, status: "in_progress", baselineSha256: "ccc333" },
      deps,
    )

    const updated = await upsertRemasterCampaign(
      "C:/book",
      {
        campaignId: "vol1-3-remaster",
        name: "  ",
        targetChapters: [48, 52, 70],
        quotaPerChapter: 15,
        statusByChapter: { 70: "blocked" },
      },
      deps,
    )

    expect(updated.createdAt).toBe(created.createdAt)
    expect(updated.updatedAt).not.toBe(created.createdAt)
    expect(updated.name).toBeUndefined()
    expect(updated.quotaPerChapter).toBe(15)
    expect(updated.targetChapters).toEqual([48, 52, 70])
    expect(updated.statusByChapter).toEqual({ 48: "in_progress", 52: "pending", 70: "blocked" })
    expect(updated.baselineSha256ByChapter[48]).toBe("ccc333")
    expect(updated.lockedDownstreamFacts).toHaveLength(1)

    // Roundtrip load from serialized JSON
    const reloaded = await loadRemasterCampaign("C:/book", "vol1-3-remaster", deps)
    expect(reloaded).toEqual(updated)
  })

  it("validates campaignId, targetChapters, quotaPerChapter, and advanceRemasterChapterStatus errors", async () => {
    const { deps } = createMemoryFs()
    await expect(
      upsertRemasterCampaign("C:/book", { campaignId: "bad id!", targetChapters: [1] }, deps),
    ).rejects.toThrow("Invalid campaignId")
    await expect(
      upsertRemasterCampaign("C:/book", { campaignId: "c1", targetChapters: [] }, deps),
    ).rejects.toThrow("at least one valid target chapter")
    await expect(
      upsertRemasterCampaign("C:/book", { campaignId: "c1", targetChapters: [0] }, deps),
    ).rejects.toThrow("Invalid chapter number")
    await expect(
      upsertRemasterCampaign("C:/book", { campaignId: "c1", targetChapters: [1], quotaPerChapter: 99 }, deps),
    ).rejects.toThrow("quotaPerChapter must be within")
    await expect(
      upsertRemasterCampaign("C:/book", { campaignId: "c1", targetChapters: [1], quotaPerChapter: Number.NaN }, deps),
    ).rejects.toThrow("Invalid quotaPerChapter")

    await upsertRemasterCampaign("C:/book", { campaignId: "c1", targetChapters: [5] }, deps)

    await expect(
      advanceRemasterChapterStatus("C:/book", { campaignId: "c1", chapterNumber: 0, status: "verified" }, deps),
    ).rejects.toThrow("Invalid chapterNumber")
    await expect(
      advanceRemasterChapterStatus(
        "C:/book",
        { campaignId: "c1", chapterNumber: 5, status: "unknown" as unknown as "pending" },
        deps,
      ),
    ).rejects.toThrow("Invalid remaster chapter status")
    await expect(
      advanceRemasterChapterStatus("C:/book", { campaignId: "missing", chapterNumber: 5, status: "verified" }, deps),
    ).rejects.toThrow("not found")
    await expect(
      advanceRemasterChapterStatus("C:/book", { campaignId: "c1", chapterNumber: 9, status: "verified" }, deps),
    ).rejects.toThrow("not in campaign")
  })

  it("queries remaster queue ordered by repair-needed + lowest score first + status + chapter", async () => {
    const { deps } = createMemoryFs()
    await upsertRemasterCampaign(
      "C:/book",
      {
        campaignId: "camp-a",
        name: "A战役",
        targetChapters: [10, 20, 30, 40, 50, 60],
        statusByChapter: {
          10: "completed",
          20: "verified",
          30: "pending",
          40: "in_progress",
          50: "blocked",
          60: "pending",
        },
        lockedDownstreamFacts: [
          { factId: "f1", sourceChapter: 30, referencedByChapters: [70], anchorText: "玉佩碎裂" },
        ],
      },
      deps,
    )

    const queue = await queryRemasterQueue(
      "C:/book",
      {
        campaignId: "camp-a",
        scoresByChapter: { 30: 6.4, 40: 7.2, 50: 7.2, 20: 8.8 },
      },
      deps,
    )

    expect(queue.totalTargetChapters).toBe(6)
    expect(queue.remainingCount).toBe(5)
    expect(queue.counts).toEqual({
      pending: 2,
      in_progress: 1,
      verified: 1,
      completed: 1,
      blocked: 1,
    })
    // Repair-needed group: ch30 (6.4) < ch40 (7.2, in_progress) < ch50 (7.2, blocked) < ch60 (unscored) < ch20 (verified)
    expect(queue.items.map((i) => i.chapterNumber)).toEqual([30, 40, 50, 60, 20])
    expect(queue.items[0]?.lockedFactCount).toBe(1)

    const withCompletedAndLimit = await queryRemasterQueue(
      "C:/book",
      { includeCompleted: true, limit: 2 },
      deps,
    )
    expect(withCompletedAndLimit.items).toHaveLength(2)

    const missingCampaign = await queryRemasterQueue("C:/book", { campaignId: "nope" }, deps)
    expect(missingCampaign.campaigns).toEqual([])
    expect(missingCampaign.items).toEqual([])
  })
})

describe("evaluateRemasterCommitGates", () => {
  it("passes all three gates when anchors preserved, resolved foreshadowings intact, and chapter files unique", async () => {
    const { deps } = createMemoryFs({
      "C:/book/QM/chapters/048-battle.md": "---\ntitle: 旧章\n---\n正文",
      "C:/book/QM/chapters/048-battle.draft.md": "草稿不应算重章冲突",
      "C:/book/QM/chapters/049-after.md": "---\ntitle: 后续\n---\n正文",
      "C:/book/QM/chapters/readme.md": "非章节说明",
    })
    const campaign = await upsertRemasterCampaign(
      "C:/book",
      {
        campaignId: "remaster-1",
        targetChapters: [48, 52],
        lockedDownstreamFacts: [
          { factId: "f-48", sourceChapter: 48, referencedByChapters: [60, 72], anchorText: "断剑沉入寒潭" },
          { factId: "f-other", sourceChapter: 52, referencedByChapters: [80], anchorText: "别章锚点不检查" },
          { factId: "f-past", sourceChapter: 48, referencedByChapters: [30], anchorText: "无下游引用不检查" },
        ],
        lockedResolvedForeshadowings: [
          { foreshadowingId: "fs-1", name: "玄铁令牌来历", resolvedChapter: 35 },
        ],
      },
      deps,
    )

    const res = await evaluateRemasterCommitGates(
      {
        projectPath: "C:/book",
        chapterNumber: 48,
        campaignId: campaign.campaignId,
        content: "林渊看着断剑沉入寒潭，顺手收起了早年查明来历的玄铁令牌来历记录（已回收）。",
        snapshotCandidate: {
          foreshadowings: [{ id: "fs-1", name: "玄铁令牌来历", status: "resolved" }],
          foreshadowingChanges: ["已回收：玄铁令牌来历"],
        },
      },
      deps,
    )

    expect(res.passed).toBe(true)
    expect(res.blockingErrorCodes).toEqual([])
    expect(res.gates.downstreamFacts).toEqual({ passed: true, checkedCount: 1, violationCount: 0 })
    expect(res.gates.resolvedForeshadowings).toEqual({ passed: true, checkedCount: 1, violationCount: 0 })
    expect(res.gates.uniqueChapterFile).toEqual({
      passed: true,
      scannedFileCount: 3,
      duplicateChapters: {},
      errorCode: null,
    })
  })

  it("blocks on Gate 1 missing downstream fact anchor, Gate 2 resurrected foreshadowing, and Gate 3 duplicate chapter files", async () => {
    const { deps } = createMemoryFs({
      "C:/book/QM/chapters/048-old-v1.md": "旧稿",
      "C:/book/QM/chapters/第48章-new-v2.md": "分裂新稿",
      "C:/book/wiki/chapters/052-dup-a.md": "wiki版",
      "C:/book/QM/chapters/052-dup-b.md": "QM版",
    })
    const campaign = await upsertRemasterCampaign(
      "C:/book",
      {
        campaignId: "remaster-strict",
        targetChapters: [48],
        lockedDownstreamFacts: [
          { factId: "f-48-1", sourceChapter: 48, referencedByChapters: [61], anchorText: "签下三年血契" },
          { factId: "f-48-2", referencedByChapters: [65], anchorText: "密室藏有残图" },
        ],
        lockedResolvedForeshadowings: [
          { foreshadowingId: "fs-struct", name: "师兄卧底身份", resolvedChapter: 20 },
          { foreshadowingId: "fs-change", name: "古钟秘闻", resolvedChapter: 25 },
          { foreshadowingId: "fs-inline", name: "青玉吊坠", resolvedChapter: 30 },
        ],
      },
      deps,
    )

    const res = await evaluateRemasterCommitGates(
      {
        projectPath: "C:/book",
        chapterNumber: 48,
        campaign,
        content: "本章删去了旧情节，只在注释里写 伏笔: planted 青玉吊坠。",
        snapshotCandidate: {
          factTexts: ["密室藏有残图"],
          foreshadowings: [{ id: "fs-struct", name: "师兄卧底身份", status: "planted" }],
          foreshadowingChanges: ["埋设：古钟秘闻"],
        },
      },
      deps,
    )

    expect(res.passed).toBe(false)
    expect(res.gates.downstreamFacts).toEqual({ passed: false, checkedCount: 2, violationCount: 1 })
    expect(res.gates.resolvedForeshadowings).toEqual({ passed: false, checkedCount: 3, violationCount: 3 })
    expect(res.gates.uniqueChapterFile.passed).toBe(false)
    expect(res.gates.uniqueChapterFile.errorCode).toBe("DUPLICATE_CHAPTER_FILE_CONFLICT")
    expect(res.gates.uniqueChapterFile.duplicateChapters[48]).toHaveLength(2)
    expect(res.gates.uniqueChapterFile.duplicateChapters[52]).toHaveLength(2)
    expect(res.blockingErrorCodes).toEqual([
      "DOWNSTREAM_FACT_ANCHOR_MISSING",
      "RESOLVED_FORESHADOWING_RESURRECTED",
      "DUPLICATE_CHAPTER_FILE_CONFLICT",
    ])
  })

  it("reports CAMPAIGN_NOT_FOUND when campaignId does not exist, supports custom chapterDirs, and validates chapterNumber", async () => {
    const { deps } = createMemoryFs({
      "C:/book/custom/ch-1.md": "ok",
    })
    const missing = await evaluateRemasterCommitGates(
      {
        projectPath: "C:/book",
        chapterNumber: 1,
        campaignId: "non-existent",
        content: "正文",
        chapterDirs: ["C:/book/custom"],
      },
      deps,
    )
    expect(missing.passed).toBe(false)
    expect(missing.blockingErrorCodes).toEqual(["CAMPAIGN_NOT_FOUND"])

    await expect(
      evaluateRemasterCommitGates({ projectPath: "C:/book", chapterNumber: 0, content: "" }, deps),
    ).rejects.toThrow("Invalid chapterNumber")

    // Propagates non-ENOENT directory listing errors
    const errDeps: RemasterCampaignFsDeps = {
      ...deps,
      listDirectory: vi.fn(async () => {
        throw new Error("EIO: disk failure")
      }),
    }
    await expect(
      evaluateRemasterCommitGates({ projectPath: "C:/book", chapterNumber: 1, content: "正文" }, errDeps),
    ).rejects.toThrow("EIO")
  })

  it("handles legacy/partial JSON fields, multi-campaign queue tie-breaking, and default wall clock", async () => {
    const { files, deps } = createMemoryFs({
      ["C:/book/.novel/remaster-campaigns.json"]: JSON.stringify({
        schemaVersion: 1,
        campaigns: {
          "camp-z": {
            targetChapters: [5, 7],
            baselineSha256ByChapter: "bad",
            lockedDownstreamFacts: [
              "bad-item",
              { factId: "f1", anchorText: "锚点", referencedByChapters: [9] },
              { factId: 123, anchorText: 456, referencedByChapters: "bad" },
            ],
            lockedResolvedForeshadowings: [
              "bad-fs",
              { foreshadowingId: "fs1", name: "旧伏笔", resolvedChapter: 2 },
              { foreshadowingId: 99, name: 88, resolvedChapter: "bad" },
            ],
            statusByChapter: "bad",
          },
        },
      }),
    })

    // Loads partial JSON with safe fallbacks
    const loaded = await loadRemasterCampaign("C:/book", "camp-z", deps)
    expect(loaded?.campaignId).toBe("camp-z")
    expect(loaded?.quotaPerChapter).toBe(10)
    expect(loaded?.statusByChapter).toEqual({ 5: "pending", 7: "pending" })
    expect(loaded?.lockedDownstreamFacts).toHaveLength(1)
    expect(loaded?.lockedResolvedForeshadowings).toHaveLength(1)

    // Default now() without injecting deps.now + second campaign on same chapter to exercise campaignId tie-breaker
    const noNowDeps: RemasterCampaignFsDeps = {
      fileExists: deps.fileExists,
      readFile: deps.readFile,
      writeFileAtomic: deps.writeFileAtomic,
      createDirectory: deps.createDirectory,
      listDirectory: deps.listDirectory,
    }
    await upsertRemasterCampaign("C:/book", { campaignId: "camp-a", targetChapters: [5, 6] }, noNowDeps)
    await advanceRemasterChapterStatus(
      "C:/book",
      { campaignId: "camp-a", chapterNumber: 6, status: "verified" },
      noNowDeps,
    )
    await advanceRemasterChapterStatus(
      "C:/book",
      { campaignId: "camp-z", chapterNumber: 7, status: "completed" },
      noNowDeps,
    )
    expect(files.has("C:/book/.novel/remaster-campaigns.json")).toBe(true)

    const allQueue = await queryRemasterQueue(
      "C:/book",
      { includeCompleted: true, scoresByChapter: { 5: 7.0 } },
      noNowDeps,
    )
    expect(allQueue.campaigns.map((c) => c.campaignId)).toEqual(["camp-a", "camp-z"])
    // Same chapter 5 with same score 7.0 and status pending tie-breaks by campaignId ("camp-a" < "camp-z")
    expect(allQueue.items.slice(0, 2).map((i) => i.campaignId)).toEqual(["camp-a", "camp-z"])
    expect(allQueue.items[allQueue.items.length - 1]?.status).toBe("completed")

    // Gate 2 name-matching + non-revival prose mention + non-matching candidate skip
    const gateRes = await evaluateRemasterCommitGates(
      {
        projectPath: "C:/book",
        chapterNumber: 5,
        campaign: loaded!,
        content: "提到旧伏笔但没有状态复活标记。\n普通行。\n锚点仍在此处。",
        snapshotCandidate: {
          foreshadowings: [
            { name: "完全无关伏笔", status: "planted" },
            { name: "旧伏笔", status: "resolved" },
          ],
          foreshadowingChanges: ["埋设：其他伏笔"],
        },
        chapterDirs: ["C:/book/QM/chapters", "C:/book/QM/chapters"],
      },
      noNowDeps,
    )
    expect(gateRes.passed).toBe(true)

    // Standalone Gate 3 (no campaign & no campaignId) + duplicate file path dedup
    const dupPathDeps: RemasterCampaignFsDeps = {
      ...noNowDeps,
      listDirectory: vi.fn(async () => [
        { name: "005.md", path: "C:/book/QM/chapters/005.md", is_dir: false },
        { name: "005.md", path: "C:\\book\\QM\\chapters\\005.md", is_dir: false },
      ]),
    }
    const standalone = await evaluateRemasterCommitGates(
      { projectPath: "C:/book", chapterNumber: 5, content: "正文" },
      dupPathDeps,
    )
    expect(standalone.passed).toBe(true)
    expect(standalone.campaignId).toBeNull()
    expect(standalone.gates.uniqueChapterFile.scannedFileCount).toBe(1)
  })
})
