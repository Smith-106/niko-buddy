// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"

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
              snapshot: { s: 1 },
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
})
