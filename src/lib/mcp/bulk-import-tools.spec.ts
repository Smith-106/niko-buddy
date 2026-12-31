// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import { parseFrontmatter } from "@/lib/frontmatter"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { isPotentialBridgeWriteLeaseOp, resolveBridgeWriteLeaseResources } from "./state-bridge-types"

const mockedBulkDeps = vi.hoisted(() => ({
  runEntityUpsert: vi.fn(async () => ({ ok: true })),
  runForeshadowingUpsert: vi.fn(async () => ({ ok: true })),
  runSubplotUpsert: vi.fn(async () => ({ ok: true })),
  upsertCharacterEntityFromParams: vi.fn(async () => ({ ok: true })),
  runStewardBridgeRequest: vi.fn(async () => ({ ok: true })),
}))

vi.mock("./formal-commit-tools", () => ({
  runEntityUpsert: (...args: unknown[]) => mockedBulkDeps.runEntityUpsert(...(args as [])),
}))
vi.mock("./planning-write-tools", () => ({
  runForeshadowingUpsert: (...args: unknown[]) => mockedBulkDeps.runForeshadowingUpsert(...(args as [])),
  runSubplotUpsert: (...args: unknown[]) => mockedBulkDeps.runSubplotUpsert(...(args as [])),
}))
vi.mock("./state-bridge-ops", () => ({
  upsertCharacterEntityFromParams: (...args: unknown[]) =>
    mockedBulkDeps.upsertCharacterEntityFromParams(...(args as [])),
}))
vi.mock("./steward-bridge", () => ({
  runStewardBridgeRequest: (...args: unknown[]) =>
    mockedBulkDeps.runStewardBridgeRequest(...(args as [])),
}))

import {
  runBulkSeedPlanningGraph,
  runChapterBatchImportVerified,
} from "./bulk-import-tools"

describe("bulk-import-tools", () => {
  it("supports dryRun and rolls back modified state files on failure", async () => {
    const dry = await runBulkSeedPlanningGraph("/book/demo", {
      dryRun: true,
      characters: [{ name: "林舟" }],
      foreshadowing: [{ title: "古玉" }],
    })
    expect(dry.dryRun).toBe(true)
    expect(dry.totalPlanned).toBe(2)
    expect(dry.executed).toBe(0)

    const files = new Map<string, string>([
      ["/book/demo/.novel/plot-store.json", '{"old":true}'],
      ["/book/demo/.novel/outline-model.json", '{"outline":"old"}'],
      ["/book/demo/.novel/timeline.json", '{"events":[]}'],
    ])
    await expect(
      runBulkSeedPlanningGraph(
        "/book/demo",
        {
          characters: [{ name: "林舟" }],
          foreshadowing: [{ title: "古玉" }],
          subplots: [{ title: "暗线" }],
          storylines: [{ title: "主线" }],
          chronicle: [{ title: "大事" }],
        },
        {
          readFileText: async (p) => {
            const v = files.get(p)
            if (v === undefined) throw new Error("ENOENT")
            return v
          },
          writeFileAtomic: async (p, content) => {
            files.set(p, content)
          },
          deleteFile: async (p) => {
            files.delete(p)
          },
          upsertCharacter: async () => ({ ok: true }),
          upsertForeshadowing: async () => {
            files.set("/book/demo/.novel/plot-store.json", '{"corrupted":true}')
            throw new Error("boom")
          },
        },
      ),
    ).rejects.toThrow("已回滚 3 个状态文件")
    expect(files.get("/book/demo/.novel/plot-store.json")).toBe('{"old":true}')
    expect(files.get("/book/demo/.novel/outline-model.json")).toBe('{"outline":"old"}')
    expect(files.get("/book/demo/.novel/timeline.json")).toBe('{"events":[]}')
  })

  it("writes verified chapters to wiki/chapters with final frontmatter when committing snapshots", async () => {
    const body = "正文内容。"
    const sha = await computeCheckpointDigest(body)
    const written = new Map<string, string>()
    const commitInteractiveSnapshot = vi.fn().mockResolvedValue({})

    const res = await runChapterBatchImportVerified(
      "/book/demo",
      {
        commitSnapshots: true,
        chapters: [
          {
            chapterNumber: 1,
            title: "初见",
            content: body,
            expectedSha256: sha,
            snapshot: { summary: "开篇" },
          },
        ],
      },
      {
        readFileText: async () => {
          throw new Error("ENOENT")
        },
        createDirectory: async () => undefined,
        writeFileAtomic: async (p, c) => {
          written.set(p, c)
        },
        deleteFile: async (p) => {
          written.delete(p)
        },
        prepareInteractiveSnapshot: async () => ({ ok: true, prepared: { ch: 1 } }) as never,
        commitInteractiveSnapshot,
        bumpDataVersion: vi.fn(),
        novelMode: true,
      },
    )

    expect(res.importedChapters).toEqual([1])
    expect(res.committedSnapshots).toEqual([1])
    const savedEntry = Array.from(written.entries())[0]
    expect(savedEntry?.[0]).toContain("/wiki/chapters/001-初见.md")
    expect(savedEntry?.[1]).toContain("chapter_status: final")
    expect(commitInteractiveSnapshot).toHaveBeenCalledTimes(1)
  })

  it("covers validation errors, outline warning, steward collections, and rollback error logging", async () => {
    await expect(runBulkSeedPlanningGraph("/book/demo", {})).rejects.toThrow("至少需要提供")
    await expect(
      runBulkSeedPlanningGraph("/book/demo", { characters: "bad" }),
    ).rejects.toThrow("必须是对象数组")
    await expect(
      runBulkSeedPlanningGraph("/book/demo", { characters: [null] }),
    ).rejects.toThrow("必须是对象")

    const stewardCalls: string[] = []
    const files = new Map<string, string>()
    const okRes = await runBulkSeedPlanningGraph(
      "/book/demo",
      {
        worldSections: [{ title: "世界" }],
        entities: [{ name: "神器" }],
        characters: [{ name: "林舟" }],
        foreshadowing: [{ title: "玉佩" }],
        subplots: [{ title: "支线" }],
        storylines: [{ title: "主线" }],
        sceneBeats: [{ title: "拍点" }],
        chronicle: [{ title: "事件" }],
        characterStates: [{ character: "林舟" }],
        outlines: [{ title: "大纲" }],
      },
      {
        readFileText: async () => {
          throw new Error("ENOENT")
        },
        writeFileAtomic: async (p, c) => {
          files.set(p, c)
        },
        deleteFile: async (p) => {
          files.delete(p)
        },
        upsertEntity: async () => ({ ok: true }),
        upsertCharacter: async () => ({ ok: true }),
        upsertForeshadowing: async () => ({ ok: true }),
        upsertSubplot: async () => ({ ok: true }),
        runSteward: async (op) => {
          stewardCalls.push(op)
          return { ok: true }
        },
        bumpDataVersion: vi.fn(),
      },
    )
    expect(okRes.executed).toBe(9)
    expect(okRes.warnings.length).toBe(1)
    expect(stewardCalls.length).toBe(5)

    // 覆盖 deleteFile 回滚分支及回滚抛错时的 warn 日志路径
    await expect(
      runBulkSeedPlanningGraph(
        "/book/demo",
        { worldSections: [{ title: "W" }] },
        {
          readFileText: async () => {
            throw new Error("ENOENT")
          },
          writeFileAtomic: async () => undefined,
          deleteFile: async () => {
            throw new Error("delete denied")
          },
          runSteward: async () => {
            throw new Error("steward boom")
          },
        },
      ),
    ).rejects.toThrow("已回滚")

    await expect(runChapterBatchImportVerified("/book/demo", { chapters: [] })).rejects.toThrow("非空数组")
    await expect(
      runChapterBatchImportVerified("/book/demo", { chapters: [null] }),
    ).rejects.toThrow("必须是对象")
    await expect(
      runChapterBatchImportVerified("/book/demo", {
        chapters: [{ chapterNumber: 0, title: "t", content: "c" }],
      }),
    ).rejects.toThrow("chapterNumber 非法")
    await expect(
      runChapterBatchImportVerified("/book/demo", {
        chapters: [
          { chapterNumber: 1, title: "a", content: "c" },
          { chapterNumber: 1, title: "b", content: "d" },
        ],
      }),
    ).rejects.toThrow("重复章号")
    await expect(
      runChapterBatchImportVerified("/book/demo", {
        chapters: [{ chapterNumber: 1, title: " ", content: "c" }],
      }),
    ).rejects.toThrow("为空")
    await expect(
      runChapterBatchImportVerified("/book/demo", {
        chapters: [{ chapterNumber: 1, title: "t", content: "c", expectedSha256: "deadbeef" }],
      }),
    ).rejects.toThrow("SHA-256 不匹配")
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        { chapters: [{ chapterNumber: 1, title: "t", content: "c" }] },
        { readFileText: async () => "existing" },
      ),
    ).rejects.toThrow("已存在")

    const dryImport = await runChapterBatchImportVerified(
      "/book/demo",
      {
        dryRun: true,
        overwriteExisting: true,
        chapters: [
          { chapterNumber: 2, title: "二", content: "b" },
          { chapterNumber: 1, title: "一", content: "a" },
        ],
      },
      { readFileText: async () => "old" },
    )
    expect(dryImport.dryRun).toBe(true)
    expect(dryImport.totalPlanned).toBe(2)

    // 覆盖快照预检失败触发逆序回滚（含覆盖前态恢复 + 新建文件删除）
    const written = new Map<string, string>()
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          overwriteExisting: true,
          commitSnapshots: true,
          chapters: [
            {
              chapterNumber: 1,
              title: "一",
              content: "---\nchapter_status: final\n---\n已终稿",
              snapshot: { summary: "第一章有效摘要" },
            },
          ],
        },
        {
          readFileText: async () => "prev-content",
          createDirectory: async () => undefined,
          writeFileAtomic: async (p, c) => {
            written.set(p, c)
          },
          deleteFile: async (p) => {
            written.delete(p)
          },
          prepareInteractiveSnapshot: async () => ({ ok: false, error: "bad snap" }) as never,
        },
      ),
    ).rejects.toThrow("已逆序回滚")
    expect(Array.from(written.values())[0]).toBe("prev-content")

    // 无 snapshot 时只落盘不提交快照，并覆盖 deleteFile 路径
    const deleted: string[] = []
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          commitSnapshots: false,
          chapters: [{ chapterNumber: 1, title: "一", content: "body" }],
        },
        {
          readFileText: async () => {
            throw new Error("ENOENT")
          },
          createDirectory: async () => undefined,
          writeFileAtomic: async () => undefined,
          deleteFile: async (p) => {
            deleted.push(p)
          },
          bumpDataVersion: () => {
            throw new Error("bump fail")
          },
        },
      ),
    ).rejects.toThrow("bump fail")
    expect(deleted.length).toBe(0)

    // 覆盖 defaultResolveChapterPath 纯非法标题回退、以及默认 bumpDataVersion 分支
    const fallbackWritten = new Map<string, string>()
    const resFallbackTitle = await runChapterBatchImportVerified(
      "/book/demo",
      {
        commitSnapshots: false,
        chapters: [{ chapterNumber: 3, title: "\\/:*?\"<>|", content: "body3" }],
      },
      {
        readFileText: async () => {
          throw new Error("ENOENT")
        },
        createDirectory: async () => undefined,
        writeFileAtomic: async (p, c) => {
          fallbackWritten.set(p, c)
        },
        deleteFile: async () => undefined,
      },
    )
    expect(resFallbackTitle.importedChapters).toEqual([3])
    expect(Array.from(fallbackWritten.keys())[0]).toContain("/wiki/chapters/003----------.md")

    // 覆盖 batch_import 既有文件在第二章失败时逆序回滚恢复旧内容
    const files2 = new Map<string, string>([
      ["/book/demo/wiki/chapters/001-甲.md", "old-ch1"],
    ])
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          overwriteExisting: true,
          commitSnapshots: false,
          chapters: [
            { chapterNumber: 1, title: "甲", content: "new-ch1" },
            { chapterNumber: 2, title: "乙", content: "new-ch2" },
          ],
        },
        {
          readFileText: async (p) => {
            const v = files2.get(p)
            if (v === undefined) throw new Error("ENOENT")
            return v
          },
          createDirectory: async () => undefined,
          writeFileAtomic: async (p, c) => {
            if (p.includes("002-乙.md")) throw new Error("disk full ch2")
            files2.set(p, c)
          },
          deleteFile: async (p) => {
            files2.delete(p)
          },
        },
      ),
    ).rejects.toThrow("已逆序回滚")
    expect(files2.get("/book/demo/wiki/chapters/001-甲.md")).toBe("old-ch1")

    // 覆盖 runBulkSeedPlanningGraph 默认 bumpDataVersion 与非对象 snapshot 忽略分支
    const seedDefaultBump = await runBulkSeedPlanningGraph(
      "/book/demo",
      { characters: [{ name: "甲" }] },
      {
        readFileText: async () => {
          throw new Error("ENOENT")
        },
        writeFileAtomic: async () => undefined,
        deleteFile: async () => undefined,
        upsertCharacter: async () => ({ ok: true }),
      },
    )
    expect(seedDefaultBump.executed).toBe(1)

    // 覆盖 snapshot 传非对象（如数组）时忽略且正常导入
    const badSnapIgnored = await runChapterBatchImportVerified(
      "/book/demo",
      {
        commitSnapshots: true,
        chapters: [{ chapterNumber: 4, title: "四", content: "body4", snapshot: ["not-obj"] }],
      },
      {
        readFileText: async () => {
          throw new Error("ENOENT")
        },
        createDirectory: async () => undefined,
        writeFileAtomic: async () => undefined,
        deleteFile: async () => undefined,
      },
    )
    expect(badSnapIgnored.committedSnapshots).toEqual([])
  })

  it("invokes default collection upserters and steward bridge when deps are omitted", async () => {
    Object.values(mockedBulkDeps).forEach((fn) => fn.mockClear())
    const res = await runBulkSeedPlanningGraph(
      "/book/demo",
      {
        worldSections: [{ title: "W1" }],
        entities: [{ name: "E1" }],
        characters: [{ name: "C1" }],
        foreshadowing: [{ title: "F1" }],
        subplots: [{ title: "S1" }],
      },
      {
        readFileText: async () => {
          throw new Error("ENOENT")
        },
        writeFileAtomic: async () => undefined,
        deleteFile: async () => undefined,
      },
    )
    expect(res.executed).toBe(5)
    expect(mockedBulkDeps.upsertCharacterEntityFromParams).toHaveBeenCalledTimes(1)
    expect(mockedBulkDeps.runEntityUpsert).toHaveBeenCalledTimes(1)
    expect(mockedBulkDeps.runForeshadowingUpsert).toHaveBeenCalledTimes(1)
    expect(mockedBulkDeps.runSubplotUpsert).toHaveBeenCalledTimes(1)
    expect(mockedBulkDeps.runStewardBridgeRequest).toHaveBeenCalledTimes(1)
  })

  it("covers remaining validation/rollback/default-dep edge branches", async () => {
    // 1. 标题非字符串、正文非字符串、expectedSha256 为非字符串/空串
    await expect(
      runChapterBatchImportVerified("/book/demo", {
        chapters: [{ chapterNumber: 1, title: 123, content: "body" }],
      }),
    ).rejects.toThrow("为空")
    await expect(
      runChapterBatchImportVerified("/book/demo", {
        chapters: [{ chapterNumber: 1, title: "第一章", content: 456 }],
      }),
    ).rejects.toThrow("为空")

    // 2. 空 expectedSha256（含空格）视为未提供 + 非对象 snapshot 忽略
    const shaBlankRes = await runChapterBatchImportVerified(
      "/book/demo",
      {
        dryRun: true,
        chapters: [{ chapterNumber: 1, title: "第一章", content: "正文", expectedSha256: "   " }],
      },
      { readFileText: async () => { throw new Error("ENOENT") } },
    )
    expect(shaBlankRes.totalPlanned).toBe(1)

    // 3. runBulkSeedPlanningGraph 非法集合（非数组/重复空集合）与无 stateFile 集合（outlines）
    const outlineOnly = await runBulkSeedPlanningGraph("/book/demo", {
      outlines: [{ title: "主大纲" }],
    })
    expect(outlineOnly.executed).toBe(0)
    expect(outlineOnly.warnings.length).toBe(1)

    // 4. dryRun: false 且 prepareInteractiveSnapshot 抛错时回滚新建章节文件（target.previous === null）
    const written = new Map<string, string>()
    const deleted: string[] = []
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          commitSnapshots: true,
          chapters: [{ chapterNumber: 2, title: "二", content: "正文二", snapshot: { summary: "s2" } }],
        },
        {
          readFileText: async () => { throw new Error("ENOENT") },
          createDirectory: async () => undefined,
          writeFileAtomic: async (p, c) => { written.set(p, c) },
          deleteFile: async (p) => { deleted.push(p); written.delete(p) },
          prepareInteractiveSnapshot: async () => { throw new Error("prepare boom") },
        },
      ),
    ).rejects.toThrow("已逆序回滚")
    expect(deleted.length).toBe(1)

    // 5. chapterNumber=5, snapshot 已有 final frontmatter 时保留原 contentToWrite，且 commitSnapshots=true 正常提交
    const finalContent = "---\ntitle: 五\nchapter_status: final\n---\n终稿正文"
    const writtenFinal: string[] = []
    const resFinal = await runChapterBatchImportVerified(
      "/book/demo",
      {
        commitSnapshots: true,
        chapters: [{ chapterNumber: 5, title: "五", content: finalContent, snapshot: { summary: "s5" } }],
      },
      {
        readFileText: async () => { throw new Error("ENOENT") },
        createDirectory: async () => undefined,
        writeFileAtomic: async (_p, c) => { writtenFinal.push(c) },
        deleteFile: async () => undefined,
        prepareInteractiveSnapshot: async () => ({ ok: true, prepared: { ch: 5 } }) as never,
        commitInteractiveSnapshot: async () => ({}) as never,
      },
    )
    expect(resFinal.committedSnapshots).toEqual([5])
    expect(writtenFinal[0]).toBe(finalContent)
  })

  it("Issue #149: 非 ENOENT 读取错误（EACCES/EBUSY）fail-closed 中止，绝不把已有文件记为 null 并在回滚时物理删除", async () => {
    const deleteFile = vi.fn(async () => undefined)
    const writeFileAtomic = vi.fn(async () => undefined)
    const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })

    await expect(
      runBulkSeedPlanningGraph(
        "/book/demo",
        {
          foreshadowing: [{ name: "天命残碑", plantedChapter: 1 }],
        },
        {
          readFileText: async () => {
            throw eacces
          },
          writeFileAtomic,
          deleteFile,
        },
      ),
    ).rejects.toThrow(/EACCES|permission denied/i)
    expect(deleteFile).not.toHaveBeenCalled()
    expect(writeFileAtomic).not.toHaveBeenCalled()

    const ebusy = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" })
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          chapters: [{ chapterNumber: 1, title: "第一章", content: "正文内容" }],
        },
        {
          readFileText: async () => {
            throw ebusy
          },
          createDirectory: async () => undefined,
          writeFileAtomic,
          deleteFile,
        },
      ),
    ).rejects.toThrow(/EBUSY|busy/i)
    expect(deleteFile).not.toHaveBeenCalled()
    expect(writeFileAtomic).not.toHaveBeenCalled()
  })

  it("Issue #207-1 & #207-5: 锁/租约校验 + findChapterFileByNumber 原位覆写保留 frontmatter + 快照健全性阻断 + 全真源回滚 + living docs 同步", async () => {
    // 1) state-bridge-types 租约登记
    expect(isPotentialBridgeWriteLeaseOp("chapter-batch-import-verified")).toBe(true)
    expect(resolveBridgeWriteLeaseResources("chapter-batch-import-verified", { dryRun: false })).toEqual(["canon"])
    expect(resolveBridgeWriteLeaseResources("chapter-batch-import-verified", { dryRun: true })).toEqual([])

    // 2) Phase 1 快照健全性门禁阻断空壳与章号失配快照（零写盘）
    const sanityWriteSpy = vi.fn(async () => undefined)
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          commitSnapshots: true,
          chapters: [{ chapterNumber: 48, title: "暗流", content: "正文", snapshot: { s: 1 } }],
        },
        { readFileText: async () => { throw new Error("ENOENT") }, writeFileAtomic: sanityWriteSpy },
      ),
    ).rejects.toThrow(/SNAPSHOT_SANITY_BLOCKED/)
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          commitSnapshots: true,
          chapters: [
            {
              chapterNumber: 48,
              title: "暗流",
              content: "正文",
              snapshot: { chapterNumber: 99, summary: "章号不匹配摘要" },
            },
          ],
        },
        { readFileText: async () => { throw new Error("ENOENT") }, writeFileAtomic: sanityWriteSpy },
      ),
    ).rejects.toThrow(/SNAPSHOT_SANITY_BLOCKED/)
    expect(sanityWriteSpy).not.toHaveBeenCalled()

    // 3) 租约冲突拦截（chapter:N 与 canon）与 withLock 包裹
    const lockSpy = vi.fn()
    const withLock = async <T,>(pp: string, fn: () => Promise<T>): Promise<T> => {
      lockSpy(pp)
      return fn()
    }
    const leaseConflict = {
      ok: false as const,
      code: "LEASE_CONFLICT" as const,
      resource: "chapter:48",
      activeLease: {
        resource: "chapter:48",
        holder: "other-agent",
        etag: "e1",
        acquiredAt: 1,
        renewedAt: 1,
        expiresAt: 9999999,
        revision: 1,
      },
    }
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          chapters: [{ chapterNumber: 48, title: "暗流", content: "正文" }],
          leaseHolder: "me",
        },
        {
          readFileText: async () => { throw new Error("ENOENT") },
          findChapterFileByNumber: async () => null,
          withLock,
          assertLease: async () => leaseConflict,
        },
      ),
    ).rejects.toThrow(/LEASE_CONFLICT/)
    expect(lockSpy).toHaveBeenCalledTimes(1)

    // 4) findChapterFileByNumber 命中已有 chapter-048.md：overwriteExisting=false 拒绝；true 原位更新并保留原 frontmatter + 触发 living docs
    const existingChapterPath = "/book/demo/wiki/chapters/chapter-048.md"
    const existingChapterRaw = [
      "---",
      "type: chapter",
      "chapter_number: 48",
      "title: 旧标题",
      "created: 2026-01-01",
      "timelineMode: flashback",
      "storyDayOffset: -10",
      "chapter_status: draft",
      "---",
      "",
      "旧正文内容",
    ].join("\n")
    const fsFiles = new Map<string, string>([[existingChapterPath, existingChapterRaw]])

    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          overwriteExisting: false,
          chapters: [{ chapterNumber: 48, title: "新标题", content: "新正文内容" }],
        },
        {
          findChapterFileByNumber: async (_pp, ch) => (ch === 48 ? existingChapterPath : null),
          readFileText: async (p) => {
            const v = fsFiles.get(p)
            if (v === undefined) throw new Error("ENOENT")
            return v
          },
        },
      ),
    ).rejects.toThrow(/已存在/)

    const syncLivingDocsSpy = vi.fn(async () => ({ logUpdated: true, overviewUpdated: true, errors: [] }))
    const invalidateSpy = vi.fn()
    const okLeaseSpy = vi.fn(async (_pp: string, input: { resource: string }) => ({
      ok: true as const,
      leaseEnforced: true,
      resource: input.resource,
    }))
    const importRes = await runChapterBatchImportVerified(
      "/book/demo",
      {
        overwriteExisting: true,
        commitSnapshots: true,
        leaseHolder: "writer-a",
        leaseEtag: "etag-a",
        chapters: [
          {
            chapterNumber: 48,
            title: "雨夜破局",
            content: "新精修正文，林墨推门入殿。",
            snapshot: { summary: "林墨雨夜入殿破局", characters: ["林墨"] },
          },
        ],
      },
      {
        findChapterFileByNumber: async (_pp, ch) => (ch === 48 ? existingChapterPath : null),
        readFileText: async (p) => {
          const v = fsFiles.get(p)
          if (v === undefined) throw new Error("ENOENT")
          return v
        },
        writeFileAtomic: async (p, c) => { fsFiles.set(p, c) },
        deleteFile: async (p) => { fsFiles.delete(p) },
        createDirectory: async () => undefined,
        listDirectory: async () => [],
        assertLease: okLeaseSpy,
        withLock,
        invalidateChapterCache: invalidateSpy,
        loadSnapshot: async () => null,
        prepareInteractiveSnapshot: async () => ({ ok: true, prepared: { ch: 48 } }) as never,
        commitInteractiveSnapshot: async () => ({}) as never,
        syncLivingDocs: syncLivingDocsSpy,
        bumpDataVersion: () => undefined,
      },
    )
    expect(importRes.importedChapters).toEqual([48])
    expect(importRes.committedSnapshots).toEqual([48])
    // 严格原位更新 chapter-048.md，零生成重复文件 048-雨夜破局.md
    expect([...fsFiles.keys()]).toEqual([existingChapterPath])
    const updatedMd = fsFiles.get(existingChapterPath)!
    const parsedUpdated = parseFrontmatter(updatedMd)
    expect(parsedUpdated.frontmatter).not.toBeNull()
    expect(parsedUpdated.frontmatter?.created).toBe("2026-01-01")
    expect(parsedUpdated.frontmatter?.timelineMode).toBe("flashback")
    expect(String(parsedUpdated.frontmatter?.storyDayOffset)).toBe("-10")
    expect(updatedMd).toContain("title: 雨夜破局")
    expect(updatedMd).toContain("chapter_status: final")
    expect(updatedMd).toContain("新精修正文，林墨推门入殿。")
    expect(okLeaseSpy).toHaveBeenCalledWith("/book/demo", expect.objectContaining({ resource: "chapter:48", holder: "writer-a", etag: "etag-a" }))
    expect(okLeaseSpy).toHaveBeenCalledWith("/book/demo", expect.objectContaining({ resource: "canon", holder: "writer-a", etag: "etag-a" }))
    expect(invalidateSpy).toHaveBeenCalledWith("/book/demo")
    expect(syncLivingDocsSpy).toHaveBeenCalledWith("/book/demo", expect.objectContaining({ chapterNumber: 48, chapterTitle: "雨夜破局" }))

    // 5) 批量中途失败全真源回滚：已提交快照 + .novel/* + overview.md + wiki/entities/*.md 全恢复
    const txFiles = new Map<string, string>([
      ["/book/demo/.novel/facts.json", '{"facts":[{"id":"orig"}]}'],
      ["/book/demo/.novel/status.json", '{"status":"idle"}'],
      ["/book/demo/wiki/overview.md", "# 原概览"],
      ["/book/demo/wiki/entities/林墨.md", "# 林墨原卡"],
    ])
    const deleteSnapSpy = vi.fn(async () => undefined)
    let commitCall = 0
    await expect(
      runChapterBatchImportVerified(
        "/book/demo",
        {
          commitSnapshots: true,
          chapters: [
            { chapterNumber: 1, title: "一", content: "正文一", snapshot: { summary: "第一章摘要" } },
            { chapterNumber: 2, title: "二", content: "正文二", snapshot: { summary: "第二章摘要" } },
          ],
        },
        {
          findChapterFileByNumber: async () => null,
          readFileText: async (p) => {
            const v = txFiles.get(p)
            if (v === undefined) throw new Error("ENOENT")
            return v
          },
          writeFileAtomic: async (p, c) => { txFiles.set(p, c) },
          deleteFile: async (p) => { txFiles.delete(p) },
          createDirectory: async () => undefined,
          listDirectory: async (dir) =>
            [...txFiles.keys()]
              .filter((k) => k.startsWith(`${dir}/`))
              .map((k) => ({ name: k.slice(dir.length + 1), path: k, is_dir: false })),
          assertLease: okLeaseSpy,
          loadSnapshot: async () => null,
          deleteChapterSnapshots: (async (...args: unknown[]) => {
            ;(deleteSnapSpy as (...a: unknown[]) => unknown)(...args)
            return true
          }) as never,
          prepareInteractiveSnapshot: async () => ({ ok: true, prepared: {} }) as never,
          commitInteractiveSnapshot: async () => {
            commitCall += 1
            if (commitCall === 1) {
              txFiles.set("/book/demo/.novel/facts.json", '{"facts":[{"id":"dirty"}]}')
              txFiles.set("/book/demo/.novel/status.json", '{"status":"dirty"}')
              txFiles.set("/book/demo/wiki/overview.md", "# 脏概览")
              txFiles.set("/book/demo/wiki/entities/林墨.md", "# 林墨脏卡")
              txFiles.set("/book/demo/wiki/entities/新增角色.md", "# 应删除")
              return {} as never
            }
            throw new Error("chapter 2 commit boom")
          },
        },
      ),
    ).rejects.toThrow(/已逆序回滚/)
    expect(deleteSnapSpy).toHaveBeenCalledWith("/book/demo", 1)
    expect(txFiles.get("/book/demo/.novel/facts.json")).toBe('{"facts":[{"id":"orig"}]}')
    expect(txFiles.get("/book/demo/.novel/status.json")).toBe('{"status":"idle"}')
    expect(txFiles.get("/book/demo/wiki/overview.md")).toBe("# 原概览")
    expect(txFiles.get("/book/demo/wiki/entities/林墨.md")).toBe("# 林墨原卡")
    expect(txFiles.has("/book/demo/wiki/entities/新增角色.md")).toBe(false)

    // 6) bulk.seed_planning_graph 写入实体后失败同样回滚 wiki/entities/*.md
    const seedFiles = new Map<string, string>([
      ["/book/demo/wiki/entities/旧角色.md", "# 旧角色"],
    ])
    await expect(
      runBulkSeedPlanningGraph(
        "/book/demo",
        {
          entities: [{ name: "新门派" }],
          foreshadowing: [{ name: "失败伏笔" }],
        },
        {
          readFileText: async (p) => {
            const v = seedFiles.get(p)
            if (v === undefined) throw new Error("ENOENT")
            return v
          },
          writeFileAtomic: async (p, c) => { seedFiles.set(p, c) },
          deleteFile: async (p) => { seedFiles.delete(p) },
          listDirectory: async (dir) =>
            [...seedFiles.keys()]
              .filter((k) => k.startsWith(`${dir}/`))
              .map((k) => ({ name: k.slice(dir.length + 1), path: k, is_dir: false })),
          assertLease: okLeaseSpy,
          upsertEntity: async () => {
            seedFiles.set("/book/demo/wiki/entities/旧角色.md", "# 被改写")
            seedFiles.set("/book/demo/wiki/entities/新门派.md", "# 新增实体")
          },
          upsertForeshadowing: async () => {
            throw new Error("foreshadow fail")
          },
        },
      ),
    ).rejects.toThrow(/写入中断并已回滚/)
    expect(seedFiles.get("/book/demo/wiki/entities/旧角色.md")).toBe("# 旧角色")
    expect(seedFiles.has("/book/demo/wiki/entities/新门派.md")).toBe(false)
  })
})
