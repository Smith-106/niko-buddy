import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "../../novel-config-defaults"

const mocks = vi.hoisted(() => ({
  searchWiki: vi.fn(),
  readFile: vi.fn(),
  listDirectory: vi.fn(),
  rerankCandidates: vi.fn(),
  searchByEmbedding: vi.fn(),
  fetchEmbedding: vi.fn(),
  getFactsKnownBy: vi.fn(),
  searchCanonHybrid: vi.fn(),
  visibleInfoFor: vi.fn(),
  loadSnapshot: vi.fn(),
  listSnapshots: vi.fn(),
  loadSourceTaintLedger: vi.fn(),
}))

vi.mock("@/lib/search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/search")>()
  return {
    ...actual,
    searchWiki: (...args: unknown[]) => mocks.searchWiki(...args),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    listDirectory: (...args: unknown[]) => mocks.listDirectory(...args),
  }
})

vi.mock("@/lib/rerank", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rerank")>()
  return {
    ...actual,
    rerankCandidates: (...args: unknown[]) => mocks.rerankCandidates(...args),
  }
})

vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
    searchByEmbedding: (...args: unknown[]) => mocks.searchByEmbedding(...args),
    fetchEmbedding: (...args: unknown[]) => mocks.fetchEmbedding(...args),
  }
})

vi.mock("../canon/canon-graph-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-graph-client")>()
  return {
    ...actual,
    getFactsKnownBy: (...args: unknown[]) => mocks.getFactsKnownBy(...args),
    searchCanonHybrid: (...args: unknown[]) => mocks.searchCanonHybrid(...args),
  }
})

vi.mock("../memory/process-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/process-library")>()
  return {
    ...actual,
    visibleInfoFor: (...args: unknown[]) => mocks.visibleInfoFor(...args),
  }
})

vi.mock("../chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest")>()
  return {
    ...actual,
    loadSnapshot: (...args: unknown[]) => mocks.loadSnapshot(...args),
    listSnapshots: (...args: unknown[]) => mocks.listSnapshots(...args),
  }
})

vi.mock("../memory/source-taint-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/source-taint-tracker")>()
  return {
    ...actual,
    loadSourceTaintLedger: (...args: unknown[]) => mocks.loadSourceTaintLedger(...args),
  }
})

import { createContextBuildSession } from "../context/context-engine-gaps"
import { searchRelevantContentUnified } from "../context/context-retrieval"
import { assertNoTechLeak, retrieveDualTrack } from "../context/search-adapter"
import { rankScopedCanonDocs } from "../context/bm25-ranking"
import { kbRoutingView } from "../context/search-strategy"

describe("W15 (R4-A03): eval-gov-context-retrieval 端到端集成测试", () => {
  const pp = "/novels/demo"

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.searchWiki.mockResolvedValue([])
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    mocks.listDirectory.mockResolvedValue([])
    mocks.rerankCandidates.mockImplementation(async (_q: string, items: unknown[]) => items)
    mocks.searchByEmbedding.mockResolvedValue([])
    mocks.fetchEmbedding.mockResolvedValue(null)
    mocks.getFactsKnownBy.mockResolvedValue([])
    mocks.searchCanonHybrid.mockResolvedValue([])
    mocks.visibleInfoFor.mockResolvedValue("")
    mocks.loadSnapshot.mockResolvedValue(null)
    mocks.listSnapshots.mockResolvedValue([])
    mocks.loadSourceTaintLedger.mockResolvedValue({ version: 1, entries: {} })
  })

  it("DEFAULT_NOVEL_CONFIG 默认开启 trustFilterEnabled，端到端剔除 blocked 并保留 dual.gaps 与 dual.kbReferences", async () => {
    expect(DEFAULT_NOVEL_CONFIG.retrieval.trustFilterEnabled).toBe(true)

    const cols = (kbRoutingView as { collections?: Record<string, Array<{ name?: string; title?: string }>> }).collections ?? {}
    const craftEntries = cols["craft"] ?? []
    const sampleEntry = craftEntries.find((e) => typeof e.name === "string" && e.name.length >= 2)
    expect(sampleEntry).toBeTruthy()
    const query = `第三章 ${sampleEntry?.title || sampleEntry?.name || "节奏"} 冲突`

    const allowedPath = `${pp}/wiki/entities/林渊.md`
    const blockedPath = `${pp}/wiki/entities/毒草设定.md`
    mocks.searchWiki.mockResolvedValue([
      { path: allowedPath, title: "林渊设定", snippet: `${sampleEntry?.name ?? "节奏"} 相关合法核心设定`, score: 0.9, titleMatch: true, images: [] },
      { path: blockedPath, title: "受阻设定", snippet: "来自 blocked 条目的污染片段", score: 0.95, titleMatch: true, images: [] },
    ])

    // 验证 retrieveDualTrack 直接链路（blocked 被剔除 + assertNoTechLeak 零泄露）
    const dual = await retrieveDualTrack({
      projectPath: pp,
      query,
      chapterNumber: 3,
      intent: "draft",
      trustFilterEnabled: DEFAULT_NOVEL_CONFIG.retrieval.trustFilterEnabled,
      trustGrades: {
        [allowedPath.toLowerCase()]: "full",
        [blockedPath.toLowerCase()]: "blocked",
      },
      includeKeyword: true,
      includeVector: false,
      includeGraph: false,
      includeRecentChapters: false,
    })
    expect(dual.ranked.some((r) => r.path === allowedPath)).toBe(true)
    expect(dual.ranked.some((r) => r.path === blockedPath)).toBe(false)
    expect(dual.gaps.some((g) => g.collection === "trust" && g.message.includes("trust_blocked"))).toBe(true)
    expect(() => assertNoTechLeak(dual.kbReferences ?? [])).not.toThrow()

    // 验证 searchRelevantContentUnified 端到端保留 dual.gaps、kbReferences，并与默认 trustFilterEnabled 合流
    const buildSession = createContextBuildSession(null)
    const out = await searchRelevantContentUnified(pp, query, 3, 5, {
      novelConfig: { ...DEFAULT_NOVEL_CONFIG, dualKbRoutingEnabled: true },
      trustGrades: {
        [allowedPath.toLowerCase()]: "full",
        [blockedPath.toLowerCase()]: "blocked",
      },
      buildSession,
    })
    expect(out).toContain("林渊设定")
    expect(out).not.toContain("受阻设定")
    if ((dual.kbReferences ?? []).length > 0) {
      expect(out).toContain("[KB:")
    }
    expect(buildSession.collectGaps().some((g) => g.ref.startsWith("dualTrack:trust:trust_blocked"))).toBe(true)
  })

  it("rankScopedCanonDocs 默认阻断跨书毒块并阻止零分同章文档篡位", () => {
    const ranked = rankScopedCanonDocs(
      "第二章 地铁 密码",
      [
        { id: "cross-1", subject: "chapter-他书-2", text: "第二章 地铁 密码 全匹配毒块" },
        { id: "zero-same", subject: "chapter-本书-2", text: "无关背景卡片" },
        { id: "hit-other", subject: "chapter-本书-4", text: "第四章 地铁 密码 记录" },
      ],
      { project: "本书" },
    )
    expect(ranked.map((r) => r.id)).toEqual(["hit-other", "zero-same"])
  })

  it("W19 (R5-A01): retrieveDualTrack 在 POV 认知遮蔽与 trustFilter 共存时保留 process_library 指令并记录 canon_pov_mask gaps", async () => {
    mocks.visibleInfoFor.mockResolvedValue("【白砚 知道】公开投票规则\n【白砚 不知道】真相层隐藏界面、山羊头面具")
    const leakedPath = `${pp}/wiki/entities/真相档案.md`
    const blockedPath = `${pp}/wiki/entities/毒草设定.md`
    const safePath = `${pp}/wiki/entities/公开规则.md`
    mocks.searchWiki.mockResolvedValue([
      { path: safePath, title: "公开规则", snippet: "第三轮公开投票规则", score: 0.85, titleMatch: true, images: [] },
      { path: leakedPath, title: "内部设定", snippet: "系统包含真相层隐藏界面与山羊头面具", score: 0.95, titleMatch: true, images: [] },
      { path: blockedPath, title: "受阻设定", snippet: "blocked 污染设定", score: 0.99, titleMatch: true, images: [] },
    ])

    const dual = await retrieveDualTrack({
      projectPath: pp,
      query: "第3章 投票规则",
      chapterNumber: 3,
      povCharacter: "白砚",
      intent: "draft",
      trustFilterEnabled: true,
      trustGrades: {
        [safePath.toLowerCase()]: "full",
        [leakedPath.toLowerCase()]: "full",
        [blockedPath.toLowerCase()]: "blocked",
      },
      includeKeyword: true,
      includeVector: false,
      includeGraph: false,
      includeRecentChapters: false,
    })

    expect(dual.ranked.map((r) => r.path)).toEqual([safePath])
    expect(dual.hardInject.some((item) => item.source === "process_library")).toBe(true)
    expect(dual.gaps.some((g) => g.collection === "canon_pov_mask" && g.message.includes("pov_mask_blocked"))).toBe(true)
    expect(dual.gaps.some((g) => g.collection === "trust" && g.message.includes("trust_blocked"))).toBe(true)
  })
})
