import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: mocks.isTauri,
}))

import {
  deleteWikiFtsNative,
  getWikiFtsStatsNative,
  previewDeleteChunkKgRefsNative,
  queryScopedKgIdsNative,
  rebuildWikiFtsNative,
  searchWikiFtsNative,
  upsertChunkKgRefsNative,
  upsertWikiFtsNative,
} from "./wiki-fts-native"

describe("wiki-fts-native", () => {
  beforeEach(() => {
    mocks.invoke.mockReset()
    mocks.isTauri.mockReset()
    mocks.isTauri.mockReturnValue(true)
  })

  it("非 Tauri 环境时所有原生接口均短路返回 null", async () => {
    mocks.isTauri.mockReturnValue(false)

    expect(await rebuildWikiFtsNative("/P")).toBeNull()
    expect(await searchWikiFtsNative("/P", "关键词")).toBeNull()
    expect(await upsertWikiFtsNative("/P", "/P/wiki/a.md")).toBeNull()
    expect(await deleteWikiFtsNative("/P", "/P/wiki/a.md")).toBeNull()
    expect(await getWikiFtsStatsNative("/P")).toBeNull()
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it("rebuildWikiFtsNative 校验形态、补齐可选默认值并拦截异常", async () => {
    mocks.invoke.mockResolvedValueOnce({
      indexed: 12,
      skippedDrafts: 2,
      errors: ["e1", 42],
      elapsedMs: 18,
      dbPath: "/P/.wiki-fts.sqlite",
    })
    expect(await rebuildWikiFtsNative("C:\\book\\proj")).toEqual({
      indexed: 12,
      skippedDrafts: 2,
      errors: ["e1", "42"],
      elapsedMs: 18,
      dbPath: "/P/.wiki-fts.sqlite",
    })
    expect(mocks.invoke).toHaveBeenCalledWith("wiki_fts_rebuild", {
      projectPath: "C:/book/proj",
    })

    mocks.invoke.mockResolvedValueOnce({ indexed: 3, errors: [] })
    expect(await rebuildWikiFtsNative("/P")).toEqual({
      indexed: 3,
      skippedDrafts: 0,
      errors: [],
      elapsedMs: 0,
      dbPath: "",
    })

    mocks.invoke.mockResolvedValueOnce(null)
    expect(await rebuildWikiFtsNative("/P")).toBeNull()

    mocks.invoke.mockResolvedValueOnce(["not-a-record"])
    expect(await rebuildWikiFtsNative("/P")).toBeNull()

    mocks.invoke.mockResolvedValueOnce({ indexed: Number.POSITIVE_INFINITY, errors: [] })
    expect(await rebuildWikiFtsNative("/P")).toBeNull()

    mocks.invoke.mockRejectedValueOnce(new Error("rebuild boom"))
    expect(await rebuildWikiFtsNative("/P")).toBeNull()
  })

  it("searchWikiFtsNative 传默认与自定义 limit、过滤非法条目并拦截异常", async () => {
    mocks.invoke.mockResolvedValueOnce([
      { path: "/P/wiki/a.md", relPath: "a.md", title: "甲", snippet: "片段A", score: 0.9 },
      { path: "/P/wiki/b.md", title: "乙", snippet: "片段B", score: 0.7 },
      null,
      { path: "/P/wiki/bad.md", title: "坏", snippet: "少score" },
    ])
    expect(await searchWikiFtsNative("C:\\P", "玄铁")).toEqual([
      { path: "/P/wiki/a.md", relPath: "a.md", title: "甲", snippet: "片段A", score: 0.9 },
      { path: "/P/wiki/b.md", relPath: "/P/wiki/b.md", title: "乙", snippet: "片段B", score: 0.7 },
    ])
    expect(mocks.invoke).toHaveBeenCalledWith("wiki_fts_search", {
      projectPath: "C:/P",
      query: "玄铁",
      limit: 20,
    })

    mocks.invoke.mockResolvedValueOnce([])
    expect(await searchWikiFtsNative("/P", "玄铁", 5)).toEqual([])
    expect(mocks.invoke).toHaveBeenLastCalledWith("wiki_fts_search", {
      projectPath: "/P",
      query: "玄铁",
      limit: 5,
    })

    mocks.invoke.mockResolvedValueOnce({ unexpected: true })
    expect(await searchWikiFtsNative("/P", "玄铁")).toBeNull()

    mocks.invoke.mockRejectedValueOnce(new Error("search boom"))
    expect(await searchWikiFtsNative("/P", "玄铁")).toBeNull()
  })

  it("upsertWikiFtsNative 与 deleteWikiFtsNative 正确校验返回值并处理异常", async () => {
    mocks.invoke.mockResolvedValueOnce({
      updated: true,
      skippedDraft: true,
      relPath: "entities/a.md",
      virtualPath: "/P/wiki/entities/a.md",
    })
    expect(await upsertWikiFtsNative("C:\\P", "C:\\P\\wiki\\entities\\a.md")).toEqual({
      updated: true,
      skippedDraft: true,
      relPath: "entities/a.md",
      virtualPath: "/P/wiki/entities/a.md",
    })

    mocks.invoke.mockResolvedValueOnce({ updated: false, relPath: "entities/b.md" })
    expect(await upsertWikiFtsNative("/P", "/P/wiki/entities/b.md")).toEqual({
      updated: false,
      skippedDraft: false,
      relPath: "entities/b.md",
      virtualPath: "entities/b.md",
    })

    mocks.invoke.mockResolvedValueOnce("bad-upsert")
    expect(await upsertWikiFtsNative("/P", "/P/wiki/entities/b.md")).toBeNull()

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mocks.invoke.mockRejectedValueOnce(new Error("upsert fail"))
      expect(await upsertWikiFtsNative("/P", "/P/wiki/entities/b.md")).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith("[wiki-fts] wiki_fts_upsert failed:", "upsert fail")
    } finally {
      warnSpy.mockRestore()
    }

    mocks.invoke.mockResolvedValueOnce({ deleted: true, relPath: "entities/a.md" })
    expect(await deleteWikiFtsNative("C:\\P", "C:\\P\\wiki\\entities\\a.md")).toEqual({
      deleted: true,
      relPath: "entities/a.md",
    })

    mocks.invoke.mockResolvedValueOnce({ deleted: "yes", relPath: "entities/a.md" })
    expect(await deleteWikiFtsNative("/P", "/P/wiki/entities/a.md")).toBeNull()

    mocks.invoke.mockRejectedValueOnce(new Error("delete fail"))
    expect(await deleteWikiFtsNative("/P", "/P/wiki/entities/a.md")).toBeNull()
  })

  it("DEF-W2-052: throwOnError=true 时 IPC 失败或非法返回向上抛错，非 Tauri 仍安全返回 null", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("sqlite busy"))
    await expect(
      upsertWikiFtsNative("/P", "/P/wiki/entities/a.md", { throwOnError: true }),
    ).rejects.toThrow("sqlite busy")

    mocks.invoke.mockResolvedValueOnce("malformed-upsert")
    await expect(
      upsertWikiFtsNative("/P", "/P/wiki/entities/a.md", { throwOnError: true }),
    ).rejects.toThrow("invalid response")

    mocks.invoke.mockRejectedValueOnce(new Error("delete io err"))
    await expect(
      deleteWikiFtsNative("/P", "/P/wiki/entities/a.md", { throwOnError: true }),
    ).rejects.toThrow("delete io err")

    mocks.invoke.mockResolvedValueOnce({ deleted: "not-bool" })
    await expect(
      deleteWikiFtsNative("/P", "/P/wiki/entities/a.md", { throwOnError: true }),
    ).rejects.toThrow("invalid response")

    mocks.isTauri.mockReturnValue(false)
    expect(await upsertWikiFtsNative("/P", "/P/wiki/entities/a.md", { throwOnError: true })).toBeNull()
    expect(await deleteWikiFtsNative("/P", "/P/wiki/entities/a.md", { throwOnError: true })).toBeNull()
  })

  it("getWikiFtsStatsNative 校验字段、补齐默认值并拦截异常", async () => {
    mocks.invoke.mockResolvedValueOnce({
      ready: true,
      docCount: 42,
      wikiDir: "QM",
      dbPath: "/P/.fts.db",
      updatedAt: 1700000000,
    })
    expect(await getWikiFtsStatsNative("C:\\P")).toEqual({
      ready: true,
      docCount: 42,
      wikiDir: "QM",
      dbPath: "/P/.fts.db",
      updatedAt: 1700000000,
    })

    mocks.invoke.mockResolvedValueOnce({ ready: false, docCount: 0 })
    expect(await getWikiFtsStatsNative("/P")).toEqual({
      ready: false,
      docCount: 0,
      wikiDir: "wiki",
      dbPath: "",
      updatedAt: 0,
    })

    mocks.invoke.mockResolvedValueOnce({ ready: true, docCount: Number.NaN })
    expect(await getWikiFtsStatsNative("/P")).toBeNull()

    mocks.invoke.mockRejectedValueOnce(new Error("stats boom"))
    expect(await getWikiFtsStatsNative("/P")).toBeNull()
  })

  it("W2-1: chunk_kg_refs 双向血缘写入、删章预览与防剧透局部子图查询覆盖正常与回退路径", async () => {
    mocks.invoke.mockResolvedValueOnce({ upserted: 3, replacedDocs: 1, healed: false, lineageLost: false })
    expect(
      await upsertChunkKgRefsNative("C:\\P", [
        { chunkId: "c1", docRelPath: "chapters/ch1.md", chapterNum: 1, entityId: "e1", edgeId: "ed1" },
      ], ["chapters/ch1.md"]),
    ).toEqual({ upserted: 3, replacedDocs: 1, healed: false, lineageLost: false })

    mocks.invoke.mockResolvedValueOnce({ upserted: 1, healed: true, lineageLost: true })
    expect(await upsertChunkKgRefsNative("/P", [])).toEqual({ upserted: 1, replacedDocs: 0, healed: true, lineageLost: true })
    mocks.invoke.mockResolvedValueOnce({ bad: true })
    expect(await upsertChunkKgRefsNative("/P", [])).toBeNull()
    mocks.invoke.mockRejectedValueOnce(new Error("upsert err"))
    expect(await upsertChunkKgRefsNative("/P", [])).toBeNull()

    mocks.invoke.mockResolvedValueOnce({
      docRelPaths: ["chapters/ch1.md"],
      removedEntityIds: ["e1"],
      removedEdgeIds: ["ed1"],
      retainedEntityIds: ["e2"],
      removedWithEndpointRelations: ["ed_manual"],
      lineageAvailable: true,
      healed: false,
      lineageLost: false,
    })
    expect(await previewDeleteChunkKgRefsNative("/P", ["chapters/ch1.md"], 1, false)).toEqual({
      docRelPaths: ["chapters/ch1.md"],
      removedEntityIds: ["e1"],
      removedEdgeIds: ["ed1"],
      retainedEntityIds: ["e2"],
      removedWithEndpointRelations: ["ed_manual"],
      lineageAvailable: true,
      healed: false,
      lineageLost: false,
    })

    mocks.invoke.mockResolvedValueOnce({ lineageAvailable: false })
    expect(await previewDeleteChunkKgRefsNative("/P", [])).toEqual({
      docRelPaths: [],
      removedEntityIds: [],
      removedEdgeIds: [],
      retainedEntityIds: [],
      removedWithEndpointRelations: [],
      lineageAvailable: false,
      healed: false,
      lineageLost: false,
    })
    mocks.invoke.mockResolvedValueOnce({ invalid: true })
    expect(await previewDeleteChunkKgRefsNative("/P", [])).toBeNull()
    mocks.invoke.mockRejectedValueOnce(new Error("preview err"))
    expect(await previewDeleteChunkKgRefsNative("/P", [])).toBeNull()

    mocks.invoke.mockResolvedValueOnce({
      entityIds: ["e1"],
      edgeIds: ["ed1"],
      matchedChunkCount: 2,
      lineageAvailable: true,
      warning: null,
    })
    expect(await queryScopedKgIdsNative("/P", { maxChapter: 5, docPaths: ["chapters/ch1.md"] })).toEqual({
      entityIds: ["e1"],
      edgeIds: ["ed1"],
      matchedChunkCount: 2,
      lineageAvailable: true,
      warning: null,
    })
    mocks.invoke.mockResolvedValueOnce({ lineageAvailable: false, warning: "Fail-Closed" })
    expect(await queryScopedKgIdsNative("/P")).toEqual({
      entityIds: [],
      edgeIds: [],
      matchedChunkCount: 0,
      lineageAvailable: false,
      warning: "Fail-Closed",
    })
    mocks.invoke.mockResolvedValueOnce({ bad: 1 })
    expect(await queryScopedKgIdsNative("/P")).toBeNull()
    mocks.invoke.mockRejectedValueOnce(new Error("scoped err"))
    expect(await queryScopedKgIdsNative("/P")).toBeNull()

    mocks.isTauri.mockReturnValue(false)
    expect(await upsertChunkKgRefsNative("/P", [])).toBeNull()
    expect(await previewDeleteChunkKgRefsNative("/P", [])).toBeNull()
    expect(await queryScopedKgIdsNative("/P")).toBeNull()
  })
})
