import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  fileExists: vi.fn(),
  getResourceDir: vi.fn(),
  getExecutableDir: vi.fn(),
  appDataDir: vi.fn(),
  join: vi.fn(async (...parts: string[]) => parts.join("/").replace(/\/+/g, "/")),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/commands/fs", () => ({
  fileExists: mocks.fileExists,
  getResourceDir: mocks.getResourceDir,
  getExecutableDir: mocks.getExecutableDir,
}))

vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: mocks.appDataDir,
  join: mocks.join,
}))

import {
  DEFAULT_165K_PACK_ID,
  DEFAULT_WEKNORA_PACK_ID,
  buildDefaultReferencePackCandidates,
  clearReferencePackCaches,
  inspectReferencePack,
  isSafeReferencePackPath,
  resolveReferencePackPath,
  searchReferencePack,
  type ReferencePackInspectResult,
} from "./reference-pack-reader"

describe("reference-pack-reader (Wave 25 branch coverage)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearReferencePackCaches()
    mocks.getResourceDir.mockResolvedValue(null)
    mocks.getExecutableDir.mockResolvedValue(null)
    mocks.appDataDir.mockResolvedValue("C:/AppData")
    mocks.join.mockImplementation(async (...parts: string[]) =>
      parts.join("/").replace(/\/+/g, "/"),
    )
    mocks.fileExists.mockResolvedValue(false)
  })

  it("validates pack path safety across empty, control chars, traversal, git and extensions", () => {
    expect(isSafeReferencePackPath("")).toBe(false)
    expect(isSafeReferencePackPath("   ")).toBe(false)
    expect(isSafeReferencePackPath("E:/packs/bad\u0007.sqlite")).toBe(false)
    expect(isSafeReferencePackPath("E:/packs/../escape.sqlite")).toBe(false)
    expect(isSafeReferencePackPath("E:/packs/.git /hooks.sqlite")).toBe(false)
    expect(isSafeReferencePackPath("E:/packs/notes.txt")).toBe(false)
    expect(isSafeReferencePackPath("E:/packs/corpus.sqlite3")).toBe(true)
    expect(isSafeReferencePackPath("E:/packs/corpus.db")).toBe(true)
  })

  it("builds candidates with packIds fallback, invalid dir skipping and deduplication", () => {
    const emptyPackFallback = buildDefaultReferencePackCandidates({
      projectPath: "   ",
      userAssetsDir: "E:/bad\u0001dir",
      resourceDir: "E:/bad/../res",
      executableDir: "E:/repo/.git",
      packIds: [],
    })
    expect(emptyPackFallback).toEqual([])

    const candidates = buildDefaultReferencePackCandidates({
      projectPath: "E:/Shared/Dir",
      userAssetsDir: "E:/Shared/Dir/.niko-buddy",
      resourceDir: "E:/Shared/Dir",
      executableDir: "E:/Shared/Dir",
      packIds: ["  ", "bad/id", "bad\\id", "ctrl\u0000id", "custom-pack"],
    })
    expect(candidates).toEqual([
      "E:/Shared/Dir/.niko-buddy/reference-packs/custom-pack.sqlite",
      "E:/Shared/Dir/_reference-packs/custom-pack.sqlite",
      "E:/Shared/Dir/reference-packs/custom-pack.sqlite",
      "E:/Shared/Dir/.niko-buddy/_reference-packs/custom-pack.sqlite",
      "E:/Shared/Dir/custom-pack.sqlite",
    ])
  })

  it("loads default app dirs when omitted and handles settled rejections or explicit dirs", async () => {
    mocks.getResourceDir.mockResolvedValueOnce("C:/Res")
    mocks.getExecutableDir.mockResolvedValueOnce("C:/Bin")
    mocks.appDataDir.mockResolvedValueOnce("C:/App")
    mocks.fileExists.mockImplementation(async (p: string) =>
      p.includes("user-assets/reference-packs/"),
    )

    const resolvedFromDefault = await resolveReferencePackPath({
      projectPath: "E:/Book",
    })
    expect(resolvedFromDefault).toBe(
      `C:/App/.niko-buddy/user-assets/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`,
    )

    clearReferencePackCaches()
    mocks.getResourceDir.mockRejectedValueOnce(new Error("no resource dir"))
    mocks.getExecutableDir.mockRejectedValueOnce(new Error("no exe dir"))
    mocks.appDataDir.mockRejectedValueOnce(new Error("no app data"))
    mocks.fileExists.mockResolvedValue(false)

    const resolvedAfterRejects = await resolveReferencePackPath({
      projectPath: "E:/Book",
    })
    expect(resolvedAfterRejects).toBeNull()

    const customLoadAppDirs = vi.fn(async () => ({
      resourceDir: "C:/ShouldNotBeCalled",
      executableDir: null,
      userAssetsDir: null,
    }))
    const foundWithAllExplicitDirs = await resolveReferencePackPath({
      projectPath: "E:/Book",
      resourceDir: "C:/ExplicitRes",
      executableDir: "C:/ExplicitExe",
      userAssetsDir: "C:/ExplicitUser",
      loadAppDirs: customLoadAppDirs,
      fileExists: async (p) =>
        p === `C:/ExplicitExe/reference-packs/${DEFAULT_WEKNORA_PACK_ID}.sqlite`,
    })
    expect(customLoadAppDirs).not.toHaveBeenCalled()
    expect(foundWithAllExplicitDirs).toBe(
      `C:/ExplicitExe/reference-packs/${DEFAULT_WEKNORA_PACK_ID}.sqlite`,
    )
  })

  it("handles inspectPack null, corrupted candidate errors, and blocked leakage during discovery", async () => {
    const picked = await resolveReferencePackPath({
      projectPath: "E:/Book",
      resourceDir: "C:/Res",
      executableDir: null,
      userAssetsDir: null,
      fileExists: async () => true,
      inspectPack: async (candidate) => {
        if (candidate.startsWith("E:/Book") && candidate.endsWith(`${DEFAULT_165K_PACK_ID}.sqlite`)) {
          return null
        }
        if (candidate.endsWith(`${DEFAULT_WEKNORA_PACK_ID}.sqlite`) && candidate.startsWith("E:/Book")) {
          throw new Error("corrupt header")
        }
        return {
          packPath: candidate,
          packId: "ok-pack",
          schemaVersion: "1.0",
          totalPages: 2,
          sizeBytes: 512,
          collectionCounts: { craft: 2 },
        }
      },
    })
    expect(picked).toBe(`C:/Res/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`)

    await expect(
      resolveReferencePackPath({
        projectPath: "E:/Book",
        resourceDir: null,
        executableDir: null,
        userAssetsDir: null,
        fileExists: async () => true,
        inspectPack: async (candidate): Promise<ReferencePackInspectResult | null> => ({
          packPath: candidate,
          packId: "blocked-pack",
          schemaVersion: "1.0",
          totalPages: 1,
          sizeBytes: 128,
          collectionCounts: { blocked: 1 },
        }),
      }),
    ).rejects.toThrow(/tech 隔离断言失败/)

    const fallbackAfterNonError = await resolveReferencePackPath({
      projectPath: "E:/Book",
      resourceDir: null,
      executableDir: null,
      userAssetsDir: null,
      fileExists: async () => true,
      inspectPack: async () => {
        throw "string failure"
      },
    })
    expect(fallbackAfterNonError).toBeNull()
  })

  it("handles inspectReferencePack validation, blocked keys, strict vs degraded error modes", async () => {
    await expect(inspectReferencePack("   ")).rejects.toThrow(/REFERENCE_PACK_INVALID_PATH/)

    mocks.invoke.mockResolvedValueOnce({
      packPath: "D:/packs/ok.sqlite",
      packId: "blocked-col",
      schemaVersion: "1.0",
      totalPages: 1,
      sizeBytes: 100,
      collectionCounts: { blocked: 3 },
    })
    await expect(inspectReferencePack("D:/packs/ok.sqlite")).rejects.toThrow(/tech 隔离断言失败/)

    mocks.invoke.mockResolvedValueOnce({
      packPath: "D:/packs/ok.sqlite",
      packId: "clean",
      schemaVersion: "1.0",
      totalPages: 4,
      sizeBytes: 256,
      collectionCounts: { craft: 4 },
    })
    await expect(inspectReferencePack("D:/packs/ok.sqlite")).resolves.toMatchObject({
      packId: "clean",
      totalPages: 4,
    })

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mocks.invoke.mockRejectedValueOnce("raw-non-error-fail")
      await expect(inspectReferencePack("D:/packs/ok.sqlite")).resolves.toBeNull()

      mocks.invoke.mockRejectedValueOnce(new Error("host unavailable"))
      await expect(inspectReferencePack("D:/packs/ok.sqlite", { strict: true })).rejects.toThrow(
        /host unavailable/,
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("covers searchReferencePack validation, collection normalization, MMR toggle and fallback fields", async () => {
    await expect(
      searchReferencePack({ packPath: "   ", query: "test" }),
    ).rejects.toThrow(/REFERENCE_PACK_INVALID_PATH/)

    await expect(
      searchReferencePack({
        packPath: "D:/packs/ok.sqlite",
        query: "test",
        collections: ["blocked"],
      }),
    ).rejects.toThrow(/tech 隔离断言失败/)

    mocks.invoke.mockResolvedValueOnce({
      packPath: undefined,
      query: undefined,
      matchMode: undefined,
      elapsedMs: undefined,
      hits: null,
    })
    const noHitsRes = await searchReferencePack({
      packPath: "D:/packs/ok.sqlite",
      query: "空命中",
      collections: ["   "],
      useMmr: false,
    })
    expect(noHitsRes).toEqual({
      packPath: "D:/packs/ok.sqlite",
      query: "空命中",
      matchMode: "and",
      elapsedMs: 0,
      rerankedWithMmr: false,
      degraded: false,
      hits: [],
    })

    mocks.invoke.mockResolvedValueOnce({
      packPath: "D:/packs/ok.sqlite",
      query: "悬念",
      matchMode: "or",
      elapsedMs: 4.5,
      hits: [
        {
          id: "id-only",
          collection: "craft",
          title: "标题一",
          slug: "",
          wikiPath: "",
          pageType: "note",
          status: "published",
          summary: "摘要甲",
          snippet: "片段甲",
          score: Number.NaN,
          trust: "reference_only",
        },
        {
          id: "id-slug",
          collection: "craft",
          title: "标题二",
          slug: "craft/two",
          wikiPath: "",
          pageType: "note",
          status: "published",
          summary: "摘要乙",
          snippet: "片段乙",
          score: 3.2,
          trust: "reference_only",
        },
      ],
    })
    const mmrRes = await searchReferencePack({
      packPath: "D:/packs/ok.sqlite",
      query: "悬念",
      collections: ["  craft ", "CRAFT", ""],
      limit: 5,
      includeDrafts: true,
      useMmr: true,
      mmrLambda: 0.7,
    })
    expect(mmrRes.rerankedWithMmr).toBe(true)
    expect(mmrRes.hits).toHaveLength(2)
    expect(mmrRes.hits.map((h) => h.path)).toEqual(
      expect.arrayContaining(["reference-pack/craft/craft/two", "reference-pack/craft/id-only"]),
    )
    const nanHit = mmrRes.hits.find((h) => h.id === "id-only")
    expect(nanHit?.relevance).toBe(0)

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mocks.invoke.mockRejectedValueOnce("search fail string")
      const softFail = await searchReferencePack({
        packPath: "D:/packs/ok.sqlite",
        query: "fallback",
      })
      expect(softFail.degraded).toBe(true)

      mocks.invoke.mockRejectedValueOnce(new Error("fatal strict error"))
      await expect(
        searchReferencePack({
          packPath: "D:/packs/ok.sqlite",
          query: "fatal",
          strict: true,
        }),
      ).rejects.toThrow(/fatal strict error/)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
