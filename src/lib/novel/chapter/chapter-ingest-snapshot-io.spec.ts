import { describe, expect, it, vi } from "vitest"

// cleanupDeletedChapterResidualEntities 的 best-effort 契约：逐个 entity 文件读/删，
// 单个失败只记 warn 并继续，绝不中断整轮清扫。
const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  deleteFile: vi.fn(),
  listDirectory: vi.fn().mockRejectedValue(new Error("ENOENT")),
  fileExists: vi.fn().mockResolvedValue(true),
  createDirectory: vi.fn().mockResolvedValue(undefined),
  writeFileAtomic: vi.fn().mockResolvedValue(undefined),
  listEntityFiles: vi.fn(),
  warn: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    deleteFile: mocks.deleteFile,
    listDirectory: mocks.listDirectory,
    fileExists: mocks.fileExists,
    createDirectory: mocks.createDirectory,
    writeFileAtomic: mocks.writeFileAtomic,
  }
})

vi.mock("../canon/entity-subdir-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/entity-subdir-resolver")>()
  return { ...actual, listEntityFiles: mocks.listEntityFiles }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return { ...actual, logger: { ...actual.logger, warn: mocks.warn } }
})

import {
  DEFAULT_INGEST_OUTPUT_RETENTION_CHAPTERS,
  DEFAULT_SNAPSHOT_HISTORY_KEEP_OLD,
  DEFAULT_SNAPSHOT_HISTORY_KEEP_RECENT,
  DEFAULT_SNAPSHOT_HISTORY_OLD_CHAPTER_DISTANCE,
  archiveSnapshotJson,
  cleanupDeletedChapterResidualEntities,
  loadSnapshot,
  pruneSnapshotHistory,
  readSnapshotForReplacement,
  removeChapterVectorIndexFile,
  saveChapterIngestOutput,
} from "./chapter-ingest-snapshot-io"
import type { ChapterSnapshot } from "./chapter-ingest"

describe("cleanupDeletedChapterResidualEntities best-effort", () => {
  it("读失败跳过该文件、删失败只 warn，两者都不中断清扫", async () => {
    mocks.warn.mockClear()
    mocks.listEntityFiles.mockResolvedValue([
      { name: "only-3", path: "/p/wiki/entities/only-3.md" },
      { name: "unreadable", path: "/p/wiki/entities/unreadable.md" },
    ])
    // only-3 只引用第 3 章快照 token → 命中删除条件；unreadable 读失败。
    // 注意判定是 exact token（SNAPSHOT_SOURCE_TOKEN_RE 抽取后 Set 命中），非 includes 子串。
    mocks.readFile.mockImplementation(async (path: string) => {
      if (path.includes("unreadable")) throw new Error("read boom")
      return "source: 003.snapshot.json"
    })
    mocks.deleteFile.mockRejectedValue(new Error("delete boom"))

    const deleted = await cleanupDeletedChapterResidualEntities("/p", 3)

    // 删除失败的文件不计入已删清单，但清扫整体正常返回
    expect(deleted).toEqual([])
    expect(mocks.warn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "residual sweep read failed (non-fatal)",
      expect.objectContaining({ error: "read boom" }),
    )
    expect(mocks.warn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "residual sweep delete failed (non-fatal)",
      expect.objectContaining({ error: "delete boom" }),
    )
  })

  it("W5-1: saveChapterIngestOutput 透传 draftText 与 physicalExtractOptions 生成 physicalSlices", async () => {
    mocks.createDirectory.mockClear()
    mocks.writeFileAtomic.mockClear()
    const snapshot: ChapterSnapshot = {
      chapterId: "chapter-1",
      chapterNumber: 1,
      chapterTitle: "第1章 夜",
      summary: "摘要",
      characters: ["阿宁"],
      characterAliases: {},
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      sourceType: "chapter",
      sourceSequence: 1,
      revision: 1,
      snapshotId: "ch-0001-r1",
    }

    const output = await saveChapterIngestOutput("/p", snapshot, {
      title: "第1章 夜",
      draftText: "保险箱上锁紧闭。阿宁直接从保险箱取出密函。",
      physicalExtractOptions: { knownCharacters: ["阿宁"] },
    })

    expect(output.snapshotWikiFields.physicalSlices?.containerEvents.some((e) => !e.isOpen && e.takenOutItem === "密函")).toBe(true)
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(4)
  })

  it("Round 3: covers readSnapshotForReplacement and loadSnapshot failLoud validation branches", async () => {
    mocks.fileExists.mockResolvedValueOnce(false)
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: missing"))
    expect(await readSnapshotForReplacement("/p", 5)).toBeNull()

    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockRejectedValueOnce(new Error("EACCES: denied"))
    await expect(readSnapshotForReplacement("/p", 5)).rejects.toThrow("EACCES")

    // Empty object / wrong chapter / historical / dropped revision
    for (const bad of [
      {},
      { chapterNumber: 9, summary: "wrong" },
      { chapterNumber: 5, isHistorical: true, summary: "hist" },
      { chapterNumber: 5, revision: "bad-rev", summary: "bad" },
      { chapterNumber: 5, revision: Number.MAX_SAFE_INTEGER, summary: "max" },
      { chapterNumber: 5, revision: 2, snapshotId: "ch-0005-r9", summary: "mismatch" },
    ]) {
      mocks.readFile.mockResolvedValueOnce(JSON.stringify(bad))
      await expect(readSnapshotForReplacement("/p", 5)).rejects.toThrow("Invalid current snapshot data.")
    }

    // Valid snapshot with matching -rN suffix
    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({ chapterNumber: 5, revision: 2, snapshotId: "ch-0005-r2", summary: "ok" }),
    )
    const ok = await readSnapshotForReplacement("/p", 5)
    expect(ok?.snapshot.revision).toBe(2)

    // loadSnapshot failLoud with Error and non-Error throw
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockRejectedValueOnce(new Error("EIO boom"))
    await expect(loadSnapshot("/p", 5, { failLoud: true })).rejects.toThrow("EIO boom")

    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockRejectedValueOnce("raw-io-failure")
    await expect(loadSnapshot("/p", 5, { failLoud: true })).rejects.toThrow("raw-io-failure")

    // loadSnapshot failLoud with missing file still returns null
    mocks.fileExists.mockResolvedValueOnce(false)
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: no file"))
    expect(await loadSnapshot("/p", 5, { failLoud: true })).toBeNull()
  })

  it("Phase 3 Wave 3C: pruneSnapshotHistory 近章保留最新 3 份，超过 20 章的旧章仅保留最新 1 份，且 archiveSnapshotJson 自动触发", async () => {
    expect(DEFAULT_INGEST_OUTPUT_RETENTION_CHAPTERS).toBe(6)
    expect(DEFAULT_SNAPSHOT_HISTORY_KEEP_RECENT).toBe(3)
    expect(DEFAULT_SNAPSHOT_HISTORY_KEEP_OLD).toBe(1)
    expect(DEFAULT_SNAPSHOT_HISTORY_OLD_CHAPTER_DISTANCE).toBe(20)

    const disk = new Map<string, string[]>()
    disk.set("/p/.novel/snapshots/history/001", [
      "2026-01-01T00-00-01.000Z.snapshot.json",
      "2026-01-02T00-00-01.000Z.snapshot.json",
      "2026-01-03T00-00-01.000Z.snapshot.json",
    ])
    disk.set("/p/.novel/snapshots/history/030", [
      "2026-01-01T00-00-01.000Z.snapshot.json",
      "2026-01-02T00-00-01.000Z.snapshot.json",
      "2026-01-03T00-00-01.000Z.snapshot.json",
      "2026-01-04T00-00-01.000Z.snapshot.json",
      "2026-01-05T00-00-01.000Z.snapshot.json",
    ])

    mocks.deleteFile.mockReset().mockImplementation(async (filePath: string) => {
      const idx = filePath.lastIndexOf("/")
      const dir = filePath.slice(0, idx)
      const name = filePath.slice(idx + 1)
      const list = disk.get(dir)
      if (list) disk.set(dir, list.filter((n) => n !== name))
    })
    mocks.listDirectory.mockReset().mockImplementation(async (dir: string) => {
      if (dir === "/p/.novel/snapshots/history") {
        return [
          { name: "001", path: "/p/.novel/snapshots/history/001", is_dir: true },
          { name: "030", path: "/p/.novel/snapshots/history/030", is_dir: true },
        ]
      }
      if (dir === "/p/.novel/snapshots") {
        return [{ name: "030.snapshot.json", path: "/p/.novel/snapshots/030.snapshot.json", is_dir: false }]
      }
      const list = disk.get(dir)
      if (!list) throw new Error(`ENOENT: ${dir}`)
      return list.map((name) => ({ name, path: `${dir}/${name}`, is_dir: false }))
    })
    mocks.fileExists.mockReset().mockResolvedValue(false)
    mocks.writeFileAtomic.mockReset().mockImplementation(async (filePath: string) => {
      const idx = filePath.lastIndexOf("/")
      const dir = filePath.slice(0, idx)
      const name = filePath.slice(idx + 1)
      const list = disk.get(dir) ?? []
      list.push(name)
      disk.set(dir, list)
    })

    // 1. 直接手动调用 pruneSnapshotHistory
    const res = await pruneSnapshotHistory("/p")
    expect(res.scannedChapters).toEqual([1, 30])
    // ch1 (30 - 1 = 29 > 20): 保留 1 份，裁剪 2 份
    expect(disk.get("/p/.novel/snapshots/history/001")).toEqual(["2026-01-03T00-00-01.000Z.snapshot.json"])
    // ch30 (近章): 保留最新 3 份，裁剪 2 份
    expect(disk.get("/p/.novel/snapshots/history/030")).toEqual([
      "2026-01-03T00-00-01.000Z.snapshot.json",
      "2026-01-04T00-00-01.000Z.snapshot.json",
      "2026-01-05T00-00-01.000Z.snapshot.json",
    ])
    expect(res.prunedFiles).toHaveLength(4)

    // 2. archiveSnapshotJson 追加第 4 份后自动触发裁剪，仍保留最新 3 份
    await archiveSnapshotJson("/p", 30, '{"chapterNumber":30}')
    expect(disk.get("/p/.novel/snapshots/history/030")).toHaveLength(3)
  })

  it("Issue #215-5: saveChapterIngestOutput 在 skipVectorIndex=true 时跳过 *.vector-index.json 落盘，且 removeChapterVectorIndexFile 清理僵尸文件", async () => {
    mocks.createDirectory.mockReset().mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
    mocks.deleteFile.mockReset().mockResolvedValue(undefined)
    const snapshot: ChapterSnapshot = {
      chapterId: "chapter-15",
      chapterNumber: 15,
      chapterTitle: "第15章 暗夜",
      summary: "摘要",
      characters: ["阿宁"],
      characterAliases: {},
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      sourceType: "chapter",
      sourceSequence: 15,
      revision: 1,
      snapshotId: "ch-0015-r1",
    }

    await saveChapterIngestOutput("/p", snapshot, {
      title: "第15章 暗夜",
      skipVectorIndex: true,
      autoPrune: false,
    })

    const writtenPaths = mocks.writeFileAtomic.mock.calls.map(([p]) => String(p))
    expect(writtenPaths).toHaveLength(3)
    expect(writtenPaths.some((p) => p.endsWith("015.vector-index.json"))).toBe(false)
    expect(writtenPaths.some((p) => p.endsWith("015.output.json"))).toBe(true)
    expect(writtenPaths.some((p) => p.endsWith("015.wiki-patch.json"))).toBe(true)
    expect(writtenPaths.some((p) => p.endsWith("015.search-index.json"))).toBe(true)

    const removed = await removeChapterVectorIndexFile("/p", 15)
    expect(removed).toBe(true)
    expect(mocks.deleteFile).toHaveBeenCalledWith("/p/.novel/chapter-ingest-output/015.vector-index.json")
  })
})
