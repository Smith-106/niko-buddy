import { beforeEach, describe, expect, it, vi } from "vitest"

const tauriInvoke = vi.hoisted(() => vi.fn())
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriInvoke }))

import { inspectReferencePack, searchReferencePack } from "./reference-pack-reader"
import {
  DEFAULT_165K_PACK_ID,
  DEFAULT_WEKNORA_PACK_ID,
  buildDefaultReferencePackCandidates,
  resolveReferencePackPath,
} from "./reference-pack-reader"
import { retrieveDualTrack } from "../context/search-adapter"

describe("reference-pack-reader (Phase 1A / G1)", () => {
  beforeEach(() => {
    tauriInvoke.mockReset()
  })

  it("inspects metadata and forwards camelCase packPath", async () => {
    tauriInvoke.mockResolvedValueOnce({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      packId: "weknora-wiki-v1",
      schemaVersion: "reference-pack/1.0",
      totalPages: 103135,
      sizeBytes: 512000000,
      collectionCounts: { craft: 8584, world_ref: 74234, stem_ref: 20317 },
      builtAt: "2026-12-03T05:00:00Z",
    })

    const res = await inspectReferencePack("D:/writing/_reference-packs/weknora-wiki-v1.sqlite")
    expect(tauriInvoke).toHaveBeenCalledWith("reference_pack_inspect", {
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
    })
    expect(res?.totalPages).toBe(103135)
    expect(res?.collectionCounts.stem_ref).toBe(20317)
  })

  it("blocks K-11 tech collection before IPC and on returned payloads", async () => {
    await expect(
      searchReferencePack({
        packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
        query: "internal rust ipc",
        collections: ["tech"],
      }),
    ).rejects.toThrow(/tech 隔离断言失败/)
    expect(tauriInvoke).not.toHaveBeenCalled()

    tauriInvoke.mockResolvedValueOnce({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      query: "量子",
      matchMode: "and",
      elapsedMs: 3.1,
      hits: [
        {
          id: "bad",
          collection: "tech",
          title: "leak",
          slug: "tech/leak",
          wikiPath: "tech/leak",
          pageType: "concept",
          status: "published",
          summary: "leak",
          snippet: "leak",
          score: 5.0,
          trust: "reference_only",
        },
      ],
    })

    await expect(
      searchReferencePack({
        packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
        query: "量子",
        collections: ["stem_ref"],
      }),
    ).rejects.toThrow(/tech 隔离断言失败/)
  })

  it("applies mmrRerank to diversify near-duplicate reference hits", async () => {
    tauriInvoke.mockResolvedValueOnce({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      query: "悬念冲突",
      matchMode: "and",
      elapsedMs: 6.4,
      hits: [
        {
          id: "h1",
          collection: "craft",
          title: "三章黄金开篇悬念技巧",
          slug: "craft/1",
          wikiPath: "concept/craft/1",
          pageType: "concept",
          status: "published",
          summary: "开篇前三章建立核心冲突与信息差悬念节奏",
          snippet: "开篇前三章建立核心冲突与信息差悬念节奏",
          score: 10.0,
          trust: "reference_only",
        },
        {
          id: "h2",
          collection: "craft",
          title: "三章黄金开篇悬念技巧（复本）",
          slug: "craft/2",
          wikiPath: "concept/craft/2",
          pageType: "concept",
          status: "published",
          summary: "开篇前三章建立核心冲突与信息差悬念节奏完全一致",
          snippet: "开篇前三章建立核心冲突与信息差悬念节奏完全一致",
          score: 9.8,
          trust: "reference_only",
        },
        {
          id: "h3",
          collection: "craft",
          title: "伏笔回收与反转结构",
          slug: "craft/3",
          wikiPath: "concept/craft/3",
          pageType: "concept",
          status: "published",
          summary: "中后段多线伏笔交汇并在卷末引爆认知反转",
          snippet: "中后段多线伏笔交汇并在卷末引爆认知反转",
          score: 9.4,
          trust: "reference_only",
        },
      ],
    })

    const out = await searchReferencePack({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      query: "悬念冲突",
      collections: ["craft"],
      limit: 2,
      useMmr: true,
      mmrLambda: 0.7,
    })

    expect(out.rerankedWithMmr).toBe(true)
    expect(out.hits).toHaveLength(2)
    expect(out.hits.map((h) => h.id)).toEqual(["h1", "h3"])
    expect(out.hits[0].path).toBe("reference-pack/craft/concept/craft/1")
  })

  it("degrades cleanly when non-Tauri runtime fails but rethrows FS_SCOPE_DENIED", async () => {
    tauriInvoke.mockRejectedValueOnce(new Error("tauri internals unavailable"))
    const degraded = await searchReferencePack({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      query: "炼丹",
    })
    expect(degraded.degraded).toBe(true)
    expect(degraded.hits).toEqual([])

    tauriInvoke.mockRejectedValueOnce(new Error("FS_SCOPE_DENIED: ungranted pack"))
    await expect(
      searchReferencePack({
        packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
        query: "炼丹",
      }),
    ).rejects.toThrow(/FS_SCOPE_DENIED/)
  })

  it("merges referencePackPath hits into Channel-B kbReferences via retrieveDualTrack", async () => {
    tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "reference_pack_search") {
        return {
          packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
          query: "极稀缺冷门测试词",
          matchMode: "and",
          elapsedMs: 2.5,
          hits: [
            {
              id: "r1",
              collection: "craft",
              title: "悬念节奏卡",
              slug: "craft/suspense",
              wikiPath: "concept/craft/suspense",
              pageType: "concept",
              status: "published",
              summary: "悬念节奏要点",
              snippet: "悬念节奏要点展开",
              score: 9.1,
              trust: "reference_only",
            },
          ],
        }
      }
      return { hits: [], facts: [], matches: [] }
    })

    const dual = await retrieveDualTrack({
      projectPath: "/tmp/nonexistent-dual-pack-test",
      query: "极稀缺冷门测试词",
      intent: "draft",
      includeKeyword: false,
      includeVector: false,
      includeGraph: false,
      offlineMode: true,
      referencePackPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
    })

    expect(dual.kbReferences?.some((r) => r.path.startsWith("reference-pack/craft/"))).toBe(true)
    expect(dual.kbReferences?.every((r) => r.collection !== "tech")).toBe(true)
  })

  it("blocks uppercase/blocked inspection keys and keeps FS_SCOPE_DENIED fatal in retrieveDualTrack while locally degrading NOT_FOUND", async () => {
    tauriInvoke.mockResolvedValueOnce({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      packId: "bad",
      schemaVersion: "reference-pack/1.0",
      totalPages: 1,
      sizeBytes: 100,
      collectionCounts: { Tech: 1 },
      builtAt: null,
    })
    await expect(inspectReferencePack("D:/writing/_reference-packs/weknora-wiki-v1.sqlite")).rejects.toThrow(
      /tech 隔离断言失败/,
    )

    tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "reference_pack_search") {
        throw new Error("REFERENCE_PACK_NOT_FOUND: missing file")
      }
      return { hits: [], facts: [], matches: [] }
    })
    const missingRes = await retrieveDualTrack({
      projectPath: "/tmp/nonexistent-dual-pack-test",
      query: "悬念",
      intent: "draft",
      includeKeyword: false,
      includeVector: false,
      includeGraph: false,
      offlineMode: true,
      referencePackPath: "D:/writing/_reference-packs/missing.sqlite",
    })
    expect(missingRes.gaps.some((g) => g.collection === "reference_pack")).toBe(true)

    tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "reference_pack_search") {
        throw new Error("FS_SCOPE_DENIED: forbidden pack")
      }
      return { hits: [], facts: [], matches: [] }
    })
    await expect(
      retrieveDualTrack({
        projectPath: "/tmp/nonexistent-dual-pack-test",
        query: "悬念",
        intent: "draft",
        includeKeyword: false,
        includeVector: false,
        includeGraph: false,
        offlineMode: true,
        referencePackPath: "D:/secret/forbidden.sqlite",
      }),
    ).rejects.toThrow(/FS_SCOPE_DENIED/)
  })

  it("auto-discovers 165k pack before weknora fallback across workspace/app/resource paths while honoring explicit override and FS_SCOPE", async () => {
    const candidates = buildDefaultReferencePackCandidates({
      projectPath: "E:/Novel/MyBook",
      userAssetsDir: "C:/AppData/.niko-buddy/user-assets",
      resourceDir: "C:/Program Files/Niko/resources",
      executableDir: "C:/Program Files/Niko",
    })
    expect(candidates[0]).toBe(`E:/Novel/MyBook/.niko-buddy/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`)
    expect(candidates[1]).toBe(`E:/Novel/MyBook/.niko-buddy/reference-packs/${DEFAULT_WEKNORA_PACK_ID}.sqlite`)
    expect(candidates).toContain(`C:/AppData/.niko-buddy/user-assets/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`)
    expect(candidates).toContain(`C:/Program Files/Niko/resources/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`)
    expect(candidates.some((c) => c.startsWith("D:/writing/"))).toBe(false)
    const withLegacy = buildDefaultReferencePackCandidates({
      projectPath: "E:/Novel/MyBook",
      includeLegacyDevFallback: true,
    })
    expect(withLegacy.some((c) => c.startsWith("D:/writing/_reference-packs/"))).toBe(true)

    // 显式 packPath 覆盖优先级最高，非法路径（../ / .git / 非 sqlite）直接拒绝
    await expect(
      resolveReferencePackPath({ packPath: "D:/custom/override-165k.sqlite" }),
    ).resolves.toBe("D:/custom/override-165k.sqlite")
    await expect(
      resolveReferencePackPath({ packPath: "E:/Novel/.git/leak.sqlite" }),
    ).rejects.toThrow(/REFERENCE_PACK_INVALID_PATH/)
    await expect(
      resolveReferencePackPath({ packPath: "E:/Novel/../escape.sqlite" }),
    ).rejects.toThrow(/REFERENCE_PACK_INVALID_PATH/)

    // 探测遇到 FS_SCOPE_DENIED 时安全跳过并继续匹配后续合法资源路径
    const picked = await resolveReferencePackPath({
      projectPath: "E:/Novel/MyBook",
      userAssetsDir: null,
      resourceDir: "C:/Program Files/Niko/resources",
      executableDir: null,
      fileExists: async (candidate) => {
        if (candidate.startsWith("E:/Novel/MyBook/")) {
          throw new Error("FS_SCOPE_DENIED: ungranted")
        }
        return candidate === `C:/Program Files/Niko/resources/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`
      },
    })
    expect(picked).toBe(`C:/Program Files/Niko/resources/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`)

    // 无任何可用参考包时温和降级：inspect 返回 null，search 返回 degraded 空结果
    const emptyResolveOpts = {
      projectPath: "/tmp/no-pack-proj",
      resourceDir: null,
      executableDir: null,
      userAssetsDir: null,
      fileExists: async () => false,
    }
    await expect(inspectReferencePack(undefined, { resolveOptions: emptyResolveOpts })).resolves.toBeNull()
    const degradedSearch = await searchReferencePack({
      query: "宋代市井",
      resolveOptions: emptyResolveOpts,
    })
    expect(degradedSearch.degraded).toBe(true)
    expect(degradedSearch.hits).toEqual([])
    expect(tauriInvoke).not.toHaveBeenCalled()
  })

  it("enforces K-11 assertNoTechLeak during auto-discovery inspection when pack exposes tech collection", async () => {
    await expect(
      resolveReferencePackPath({
        projectPath: "E:/Novel/MyBook",
        resourceDir: null,
        executableDir: null,
        userAssetsDir: null,
        fileExists: async (p) => p.endsWith(`${DEFAULT_165K_PACK_ID}.sqlite`),
        inspectPack: async (p) => ({
          packPath: p,
          packId: "bad-pack",
          schemaVersion: "1.0",
          totalPages: 10,
          sizeBytes: 1024,
          collectionCounts: { craft: 8, tech: 2 },
        }),
      }),
    ).rejects.toThrow(/tech 隔离断言失败/)
  })

  it("DEF-W2-083: limit 为 NaN 或 Infinity 时回退到有限安全默认值，绝不向 IPC 传递 NaN", async () => {
    tauriInvoke.mockResolvedValue({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      query: "悬念",
      matchMode: "and",
      elapsedMs: 1,
      hits: [],
    })
    await searchReferencePack({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      query: "悬念",
      limit: Number.NaN,
      useMmr: false,
    })
    const nanCalls = tauriInvoke.mock.calls
    const nanCallArgs = nanCalls[nanCalls.length - 1]?.[1] as { limit?: number }
    expect(Number.isFinite(nanCallArgs.limit)).toBe(true)
    expect(nanCallArgs.limit).toBeGreaterThanOrEqual(1)

    await searchReferencePack({
      packPath: "D:/writing/_reference-packs/weknora-wiki-v1.sqlite",
      query: "悬念",
      limit: Number.POSITIVE_INFINITY,
      useMmr: false,
    })
    const infCalls = tauriInvoke.mock.calls
    const infCallArgs = infCalls[infCalls.length - 1]?.[1] as { limit?: number }
    expect(Number.isFinite(infCallArgs.limit)).toBe(true)
    expect(infCallArgs.limit).toBeGreaterThanOrEqual(1)
  })
})
