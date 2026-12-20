import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CanonSearchHit } from "../canon/canon-graph-client"

const mocks = vi.hoisted(() => ({
  retrieveDualTrack: vi.fn(),
  novelMixedSearch: vi.fn(),
  searchWiki: vi.fn(),
  rerankCandidates: vi.fn(),
  runVectorSearchShared: vi.fn(),
  searchCanonHybrid: vi.fn(
    async (
      _pp: string,
      _q: string,
      _opts?: { onMeta?: (m: { degraded: boolean; graphTruncated: boolean }) => void },
    ): Promise<CanonSearchHit[]> => [],
  ),
  fetchEmbedding: vi.fn(async (): Promise<number[] | null> => null),
  resolveChapterPovCharacter: vi.fn<(...args: unknown[]) => Promise<string | null>>(),
  visibleInfoFor: vi.fn<(...args: unknown[]) => Promise<string>>(async () => ""),
  loadSourceTaintLedger: vi.fn(async () => null),
  buildRetrievalGraph: vi.fn(),
  getRelatedNodes: vi.fn(),
  searchCommunitySummaries: vi.fn(),
  readFile: vi.fn(),
}))

vi.mock("./search-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./search-adapter")>()
  return {
    ...actual,
    retrieveDualTrack: mocks.retrieveDualTrack,
    novelMixedSearch: mocks.novelMixedSearch,
  }
})

vi.mock("@/lib/search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/search")>()
  return { ...actual, searchWiki: mocks.searchWiki }
})

vi.mock("@/lib/rerank", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rerank")>()
  return { ...actual, rerankCandidates: mocks.rerankCandidates }
})

vi.mock("./vector-search-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vector-search-core")>()
  return { ...actual, runVectorSearchShared: mocks.runVectorSearchShared }
})

vi.mock("../canon/canon-graph-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-graph-client")>()
  return { ...actual, searchCanonHybrid: mocks.searchCanonHybrid }
})

vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return { ...actual, fetchEmbedding: mocks.fetchEmbedding, fetchEmbeddingsBatch: undefined as never }
})

vi.mock("../character/character-cognition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-cognition")>()
  return { ...actual, resolveChapterPovCharacter: mocks.resolveChapterPovCharacter }
})

vi.mock("../memory/process-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/process-library")>()
  return { ...actual, visibleInfoFor: mocks.visibleInfoFor }
})

vi.mock("../memory/source-taint-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/source-taint-tracker")>()
  return { ...actual, loadSourceTaintLedger: mocks.loadSourceTaintLedger }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: mocks.readFile }
})

vi.mock("@/lib/graph-relevance", () => ({
  buildRetrievalGraph: mocks.buildRetrievalGraph,
  getRelatedNodes: mocks.getRelatedNodes,
}))

vi.mock("../memory/community-summary", () => ({
  searchCommunitySummaries: mocks.searchCommunitySummaries,
}))

vi.mock("./context-firewall", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context-firewall")>()
  return {
    ...actual,
    sanitizeContextWithFirewall: (text: string, meta?: unknown) => {
      if (text.includes("__FIREWALL_BLOCK__")) {
        return {
          sanitizedText: "",
          allowed: false,
          blockedByTrust: true,
          trustScore: 0,
          strippedCount: 1,
          strippedSegments: [],
          flaggedReasons: ["trust_blocked"],
          originalLength: text.length,
          retainedLength: 0,
        }
      }
      if (text.includes("__FIREWALL_EMPTY_STRIP__")) {
        return {
          sanitizedText: "",
          allowed: true,
          blockedByTrust: false,
          trustScore: 0.9,
          strippedCount: 1,
          strippedSegments: [],
          flaggedReasons: [],
          originalLength: text.length,
          retainedLength: 0,
        }
      }
      if (text.includes("__FIREWALL_CLEAN_STRIP__")) {
        return {
          sanitizedText: "清洗后的社区摘要",
          allowed: true,
          blockedByTrust: false,
          trustScore: 0.9,
          strippedCount: 1,
          strippedSegments: [],
          flaggedReasons: [],
          originalLength: text.length,
          retainedLength: 8,
        }
      }
      return actual.sanitizeContextWithFirewall(text, meta as never)
    },
  }
})

vi.mock("../skills/prompt-injection-auditor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../skills/prompt-injection-auditor")>()
  return {
    ...actual,
    applyInjectionAuditToText: (text: string, opts?: unknown) => {
      if (text.includes("__INJ_DROP__")) {
        return { text: "", changed: true, verdict: { action: "drop", matchedRules: ["r"] } }
      }
      if (text.includes("__INJ_SAN_EMPTY__")) {
        return { text: "", changed: true, verdict: { action: "sanitize", matchedRules: ["r"] } }
      }
      return actual.applyInjectionAuditToText(text, opts as never)
    },
  }
})

vi.mock("./rag-trust-audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rag-trust-audit")>()
  return {
    ...actual,
    isRagTrustAllowed: (verdict: { allowed: boolean; reason?: string }) => {
      return actual.isRagTrustAllowed(verdict as never)
    },
    auditRagSource: (meta: { license?: string; adrScore?: number }) => {
      if (meta.license === "BLOCKED_LIC") {
        return { allowed: false, trustScore: 0, reason: "blocked" }
      }
      return actual.auditRagSource(meta)
    },
  }
})

import {
  __setGapRecorderForTests,
  runVectorSearchForContext,
  searchGraphRelevantContent,
  searchRelevantContentUnified,
} from "./context-retrieval"
import type { ContextGap } from "./context-data-source"

describe("context-retrieval coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __setGapRecorderForTests(null, false)
    mocks.retrieveDualTrack.mockResolvedValue({
      ranked: [],
      hardInject: [],
      gaps: [],
      usage: { hardInjectChars: 0, truncatedCount: 0 },
      kbReferences: [],
    })
    mocks.novelMixedSearch.mockResolvedValue([])
    mocks.searchWiki.mockResolvedValue([])
    mocks.searchCanonHybrid.mockResolvedValue([])
    mocks.runVectorSearchShared.mockResolvedValue([])
    mocks.rerankCandidates.mockImplementation(async (_q, items) => items)
    mocks.resolveChapterPovCharacter.mockResolvedValue("林渊")
    mocks.visibleInfoFor.mockResolvedValue("")
    mocks.loadSourceTaintLedger.mockResolvedValue(null)
  })

  afterEach(() => {
    __setGapRecorderForTests(null, false)
  })

  it("handles tier-skip, degraded search catches, dual-track gaps & truncation, injection/trust drops, and canon/kb firewall filters", async () => {
    expect(
      await searchRelevantContentUnified("/proj", "你好", 1, 5, { enableQueryTierSkip: true }),
    ).toBe("")

    const recorded: Array<{ ref: string; reason: string }> = []
    const buildSession = {
      recordGap: vi.fn(),
      recordTruncated: vi.fn(),
    }

    // Dual-track: PoV reject caught, retrieveDualTrack reject -> gap via recordGap
    mocks.resolveChapterPovCharacter.mockRejectedValueOnce(new Error("pov fail"))
    mocks.retrieveDualTrack.mockRejectedValueOnce(new Error("dual down"))
    mocks.searchWiki.mockRejectedValueOnce(new Error("wiki down"))
    mocks.runVectorSearchShared.mockRejectedValueOnce(new Error("vec down"))
    await searchRelevantContentUnified("/proj", "我 和 他", 2, 5, {
      novelConfig: { dualKbRoutingEnabled: true } as never,
      recordGap: (ref, reason) => recorded.push({ ref, reason: reason ?? "datasource_error" }),
    })
    expect(recorded.map((g) => g.ref)).toEqual(
      expect.arrayContaining([
        "searchResults:semantic",
        "searchResults:keyword",
        "searchResults:vector",
      ]),
    )

    // Mixed mode failure catch + non-authoritative/blocked candidates + rerank reject rollback
    mocks.novelMixedSearch.mockRejectedValueOnce(new Error("mixed down"))
    mocks.searchWiki.mockResolvedValueOnce([
      { path: "/proj/wiki/entities/notes.md", title: "BadLic", snippet: "bad", meta: { license: "BLOCKED_LIC", adrScore: 0.9 } },
      { path: "/proj/wiki/entities/blocked-grade.md", title: "BlockedGrade", snippet: "blocked grade" },
      { path: "/proj/wiki/entities/inj-drop.md", title: "InjDrop", snippet: "__INJ_DROP__" },
      { path: "/proj/wiki/entities/inj-san.md", title: "InjSan", snippet: "__INJ_SAN_EMPTY__" },
      { path: ".novel/tmp.md", title: "NonAuth", snippet: "ignored non-auth" },
    ])
    mocks.runVectorSearchShared.mockResolvedValueOnce([
      { path: "/proj/wiki/chapters/chapter-002.md", title: "VecKeep", snippet: "真实向量片段", needs_review: true },
    ])
    mocks.rerankCandidates.mockRejectedValueOnce(new Error("rerank timeout"))

    const mixedOut = await searchRelevantContentUnified("/proj", "灵脉之谜", 3, 4, {
      novelConfig: { dualKbRoutingEnabled: false, trustFilterEnabled: true } as never,
      trustGrades: { "/proj/wiki/entities/blocked-grade.md": "blocked" },
      excludeTaintedFromDirectPool: false,
      recordGap: (ref, reason) => recorded.push({ ref, reason: reason ?? "datasource_error" }),
      strictConfidenceGate: true,
    })
    expect(mixedOut).toContain("VecKeep")
    expect(recorded.some((g) => g.ref.includes("trust:"))).toBe(true)
    expect(recorded.some((g) => g.ref.includes("injection:"))).toBe(true)

    // Dual-track gaps (hardInject vs generic), truncated usage Notice, canonHits & kbReferences filters
    mocks.retrieveDualTrack.mockResolvedValueOnce({
      ranked: [
        { type: "chapter", path: "/proj/wiki/chapters/chapter-001.md", title: "C1", snippet: "正文一", needs_review: true },
      ],
      hardInject: [{ id: "h1" }],
      gaps: [
        { collection: "hardInject", message: "budget_exceeded:cap" },
        { collection: "vector", message: "" },
      ],
      usage: { hardInjectChars: 120, truncatedCount: 2 },
      kbReferences: [
        { collection: "ref", path: "/kb/1.md", title: "BlockedRef", trust: "blocked" },
        { collection: "ref", path: "/kb/unknown.md", title: "UnknownTrustRef", summary: "未知等级应拦截", trust: "verified" },
        { collection: "ref", path: "/kb/2.md", title: "FWBlock", summary: "__FIREWALL_BLOCK__", trust: "reference_only" },
        { collection: "ref", path: "/kb/3.md", title: "FWEmpty", summary: "__FIREWALL_EMPTY_STRIP__", trust: "reference_only" },
        { collection: "ref", path: "/kb/4.md", title: "KBOK", summary: "可靠参考", trust: "full" },
      ],
    })
    mocks.searchWiki.mockResolvedValueOnce([])
    mocks.searchCanonHybrid.mockResolvedValueOnce([
      { id: "ch1", kind: "fact", entityType: "rule", score: 0.9, title: "CanonBlocked", snippet: "__FIREWALL_BLOCK__", referenceChapter: 1 },
      { id: "ch2", kind: "fact", entityType: "rule", score: 0.8, title: "CanonEmpty", snippet: "__FIREWALL_EMPTY_STRIP__" },
      { id: "ch3", kind: "fact", entityType: "rule", score: 0.7, title: "CanonKeep", snippet: "不可违背的正史铁律" },
    ])

    const dualOut = await searchRelevantContentUnified("/proj", "查找伏笔", 4, 6, {
      novelConfig: { dualKbRoutingEnabled: true } as never,
      buildSession: buildSession as never,
    })
    expect(buildSession.recordTruncated).toHaveBeenCalledWith("hardInject", "protected", 122, 120)
    expect(buildSession.recordGap).toHaveBeenCalled()
    expect(dualOut).toContain("CanonKeep")
    expect(dualOut).toContain("KBOK")
    expect(dualOut).not.toContain("UnknownTrustRef")
  })

  it("runVectorSearchForContext records truncation gaps via buildSession and global gapSink", async () => {
    const buildSession = { recordGap: vi.fn(), recordTruncated: vi.fn() }
    mocks.runVectorSearchShared.mockImplementationOnce(async ({ selectCandidates }) => {
      const selected = selectCandidates(
        [
          { title: "A", path: "wiki/a.md", snippet: "ok", score: 0.9, matchedChunks: [{ text: "ok", score: 0.9 }] },
          { title: "B", path: "wiki/b.md", snippet: "noise", score: 0.1, matchedChunks: [{ text: "noise", score: 0.1 }] },
        ],
        5,
      )
      return selected
    })
    const res1 = await runVectorSearchForContext("/proj", "q", 5, {
      buildSession: buildSession as never,
    })
    expect(res1).toHaveLength(1)
    expect(buildSession.recordTruncated).toHaveBeenCalledWith("vector-context", "compressible", 2, 1)

    const sink: ContextGap[] = []
    __setGapRecorderForTests(sink, true)
    mocks.runVectorSearchShared.mockImplementationOnce(async ({ selectCandidates }) =>
      selectCandidates(
        [
          { title: "A", path: "wiki/a.md", snippet: "ok", score: 0.9, matchedChunks: [{ text: "ok", score: 0.9 }] },
          { title: "B", path: "wiki/b.md", snippet: "noise", score: 0.1, matchedChunks: [{ text: "noise", score: 0.1 }] },
        ],
        5,
      ),
    )
    await runVectorSearchForContext("/proj", "q", 5, { offlineMode: true })
    expect(sink).toHaveLength(1)
    expect(sink[0]?.ref).toBe("vector-context")
  })

  it("searchGraphRelevantContent covers empty graph, id match, read error, rerank catch, community sanitize/error, truncation & fatal catch", async () => {
    mocks.buildRetrievalGraph.mockResolvedValueOnce({ nodes: new Map() })
    expect(await searchGraphRelevantContent("/proj", "空图", 1)).toBe("")

    const buildSession = { recordGap: vi.fn(), recordTruncated: vi.fn() }
    const nodes = new Map(
      Array.from({ length: 12 }, (_, idx) => [
        `node-${idx}`,
        {
          id: idx === 0 ? "secret-key" : `n${idx}`,
          title: idx === 0 ? "别名标题" : `角色${idx}`,
          type: "entity",
          path: `/proj/wiki/${idx}.md`,
          sources: [],
          outLinks: new Set<string>(),
          inLinks: new Set<string>(),
          relationEdges: [],
        },
      ]),
    )
    mocks.buildRetrievalGraph.mockResolvedValueOnce({
      nodes,
      truncated: true,
      originalCount: 20,
      retainedCount: 15,
    })
    mocks.readFile.mockRejectedValue(new Error("read denied"))
    mocks.getRelatedNodes.mockReturnValue(
      Array.from(nodes.values()).map((node, i) => ({ node, relevance: 1 - i * 0.05 })),
    )
    mocks.rerankCandidates.mockRejectedValueOnce(new Error("graph rerank down"))
    mocks.searchCommunitySummaries.mockResolvedValueOnce("__FIREWALL_CLEAN_STRIP__")

    const gOut = await searchGraphRelevantContent("/proj", "secret-key 相关线索", 2, {
      buildSession: buildSession as never,
      offlineMode: false,
      llmConfig: {} as never,
      rerankConfig: {} as never,
    })
    expect(gOut).toContain("清洗后的社区摘要")
    expect(buildSession.recordTruncated).toHaveBeenCalledWith("graphSearchResults", "compressible", 20, 0)

    // Gap sink truncation via >10 scored nodes without graph.truncated + community summary rejection
    const sink: ContextGap[] = []
    __setGapRecorderForTests(sink, true)
    mocks.buildRetrievalGraph.mockResolvedValueOnce({ nodes })
    mocks.readFile.mockResolvedValue("关联正文片段")
    mocks.searchCommunitySummaries.mockRejectedValueOnce(new Error("community offline"))
    const recorded: Array<{ ref: string; reason?: string }> = []
    await searchGraphRelevantContent("/proj", "secret-key 线索", 2, {
      recordGap: (ref, reason) => recorded.push({ ref, reason }),
    })
    expect(sink.some((g) => g.ref === "graphSearchResults")).toBe(true)
    expect(recorded.some((g) => g.ref === "graphSearchResults:community")).toBe(true)

    // Fatal buildRetrievalGraph catch
    mocks.buildRetrievalGraph.mockRejectedValueOnce(new Error("graph fatal"))
    expect(
      await searchGraphRelevantContent("/proj", "崩了", 3, {
        recordGap: (ref, reason) => recorded.push({ ref, reason }),
      }),
    ).toBe("")
    expect(recorded.some((g) => g.ref === "graphSearchResults")).toBe(true)
  })

  it("Wave 28: covers taintReasons/needs_review/undefined snippet, pathless rerank fallbacks, dual-track optional guards, POV reject & firewall strip, and graph truncation defaults", async () => {
    const recorded: Array<{ ref: string; reason?: string }> = []

    // 1. 空白 task (L747), dual-track 无 chapterNumber (L572), taintLedger: null (L589), trustFilterEnabled: false (L596/L821)
    mocks.retrieveDualTrack.mockResolvedValueOnce({
      ranked: [
        {
          type: "chapter",
          path: "/proj/wiki/chapters/chapter-001.md",
          title: "TaintedSem",
          snippet: "带污点语义命中",
          relevance: 0.5,
          needs_review: true,
          taintReasons: ["上游修订"],
          dirtySources: ["chapter:1"],
        },
        {
          type: "chapter",
          path: "/proj/wiki/chapters/chapter-002.md",
          title: "PeerSem",
          snippet: "用于触发低置信度重排闸门",
          relevance: 0.45,
        },
      ],
      hardInject: [],
      gaps: [],
      usage: { hardInjectChars: 0, truncatedCount: 0 },
      kbReferences: [],
    })
    mocks.searchWiki.mockResolvedValueOnce([
      {
        path: "/proj/wiki/entities/idx.md",
        title: "TaintedIdx",
        snippet: "带污点索引命中",
        needs_review: true,
      },
    ])
    mocks.runVectorSearchShared.mockResolvedValueOnce([
      {
        path: "/proj/wiki/entities/vec-empty.md",
        title: "VecUndefSnippet",
        snippet: undefined,
      },
    ])
    // rerankCandidates 返回含无 path 的条目，触发 L318/L319/L322/L422/L426/L439/L443 回退
    mocks.rerankCandidates.mockResolvedValueOnce([
      {
        id: "r1",
        path: "/proj/wiki/chapters/chapter-001.md",
        title: "TaintedSem",
        snippet: "带污点语义命中",
        source: "chapter",
        needs_review: true,
        taintReasons: ["上游修订"],
        dirtySources: ["chapter:1"],
      },
      {
        id: "r1b",
        path: undefined,
        title: "NoLicAdrOnly",
        snippet: "only adr",
        source: "index",
        adrScore: 0.9,
      },
      {
        id: "r2",
        path: undefined,
        title: "NoPathTrustFail",
        snippet: "bad lic",
        source: "index",
        license: "BLOCKED_LIC",
      },
      {
        id: "r3",
        path: undefined,
        title: "NoPathInjDrop",
        snippet: "__INJ_DROP__",
        source: "index",
      },
      {
        id: "r4",
        path: undefined,
        title: "NoPathInjSan",
        snippet: "__INJ_SAN_EMPTY__",
        source: "index",
      },
    ])
    mocks.searchCanonHybrid.mockResolvedValueOnce([
      { id: "c-nosnip", kind: "fact", entityType: "rule", score: 0.6, title: "仅标题Canon", snippet: undefined as unknown as string },
    ])
    const out1 = await searchRelevantContentUnified("/proj", "   ", undefined, 4, {
      novelConfig: { dualKbRoutingEnabled: true, trustFilterEnabled: false } as never,
      taintLedger: null,
      excludeTaintedFromDirectPool: false,
      recordGap: (ref, reason) => recorded.push({ ref, reason }),
    })
    expect(out1).toContain("TaintedSem")
    expect(out1).toContain("仅标题Canon")
    expect(recorded.map((g) => g.ref)).toEqual(
      expect.arrayContaining([
        "searchResults:trust:NoPathTrustFail",
        "searchResults:injection:NoPathInjDrop",
        "searchResults:injection:NoPathInjSan",
      ]),
    )

    // 2. filterCanonHitsWithPovMask: dualKbRoutingEnabled=false 时 resolveChapterPovCharacter 拒绝 -> 命中 L679-685 catch
    mocks.novelMixedSearch.mockResolvedValueOnce([])
    mocks.resolveChapterPovCharacter.mockRejectedValueOnce(new Error("pov store offline"))
    mocks.searchCanonHybrid.mockResolvedValueOnce([
      { id: "c-keep", kind: "fact", entityType: "rule", score: 0.8, title: "正史保留", snippet: "铁律正文" },
    ])
    const out2 = await searchRelevantContentUnified("/proj", "铁律", 3, 4, {
      novelConfig: { dualKbRoutingEnabled: false } as never,
    })
    expect(out2).toContain("正史保留")

    // 3. filterCanonHitsWithPovMask: visibleInfoFor 命中防火墙剥离 -> 命中 L701 strippedCount > 0
    mocks.novelMixedSearch.mockResolvedValueOnce([])
    mocks.resolveChapterPovCharacter.mockResolvedValueOnce("林渊")
    mocks.visibleInfoFor.mockResolvedValueOnce("__FIREWALL_CLEAN_STRIP__")
    mocks.searchCanonHybrid.mockResolvedValueOnce([
      { id: "c-pov", kind: "fact", entityType: "rule", score: 0.8, title: "POV正史", snippet: "合法正文" },
    ])
    const out3 = await searchRelevantContentUnified("/proj", "合法", 3, 4, {
      novelConfig: { dualKbRoutingEnabled: false } as never,
    })
    expect(out3).toContain("POV正史")

    // 4. runVectorSearchForContext: 有过滤但无 buildSession 且 gapsActive=false (L884 false)
    __setGapRecorderForTests(null, false)
    mocks.runVectorSearchShared.mockImplementationOnce(async ({ selectCandidates }) =>
      selectCandidates(
        [
          { title: "A", path: "wiki/a.md", snippet: "ok", score: 0.9, matchedChunks: [{ text: "ok", score: 0.9 }] },
          { title: "B", path: "wiki/b.md", snippet: "noise", score: 0.1, matchedChunks: [{ text: "noise", score: 0.1 }] },
        ],
        5,
      ),
    )
    expect(await runVectorSearchForContext("/proj", "q", 5)).toHaveLength(1)

    // 5. searchGraphRelevantContent: truncated=true 但省略 originalCount/retainedCount (L918/L921), gapsActive=false (L938 false), embeddingConfig 有值且 offlineMode undefined (L1039)
    const nodes = new Map([
      [
        "n1",
        {
          id: "n1",
          title: "林渊",
          type: "entity",
          path: "/proj/wiki/n1.md",
          sources: [],
          outLinks: new Set<string>(),
          inLinks: new Set<string>(),
          relationEdges: [],
        },
      ],
    ])
    mocks.buildRetrievalGraph.mockResolvedValueOnce({ nodes, truncated: true })
    mocks.getRelatedNodes.mockReturnValueOnce([{ node: nodes.get("n1"), relevance: 0.9 }])
    mocks.readFile.mockResolvedValueOnce("林渊片段")
    mocks.searchCommunitySummaries.mockResolvedValueOnce("")
    const gOut = await searchGraphRelevantContent("/proj", "林渊线索", 2, {
      embeddingConfig: { enabled: true, endpoint: "http://e", apiKey: "k", model: "m" },
    })
    expect(gOut).toContain("图检索截断警示")
    expect(gOut).toContain("downstream_graph_truncated")
    expect(mocks.searchCommunitySummaries).toHaveBeenCalledWith(
      "/proj",
      "林渊线索",
      3,
      expect.objectContaining({ model: "m" }),
      undefined,
    )

    // 6. Local Rust rerank + dense candidate embedding enrichment + extractCandidateEmbedding finite check
    const prevWin = (globalThis as { window?: unknown }).window
    ;(globalThis as unknown as { window?: Record<string, unknown> }).window = { __TAURI_INTERNALS__: {} }
    try {
      mocks.novelMixedSearch.mockResolvedValueOnce([
        { path: "/proj/wiki/entities/c1.md", title: "青铜钥匙", snippet: "线索一", type: "entity", relevance: 0.55, embedding: [0.1, 0.2] },
        { path: "/proj/wiki/entities/c2.md", title: "黑雾", snippet: "线索二", type: "entity", relevance: 0.54, embedding: [Number.NaN] },
      ])
      mocks.searchWiki.mockResolvedValueOnce([])
      mocks.runVectorSearchShared.mockResolvedValueOnce([])
      mocks.fetchEmbedding
        .mockResolvedValueOnce([0.5, 0.5, 0.5]) // canon hybrid query embedding
        .mockResolvedValueOnce([0.5, 0.5, 0.5]) // rerank queryEmbedding (len 3 != 2 so hasExistingDense is false)
        .mockResolvedValueOnce([0.3, 0.4, 0.5]) // candidate 1 embedding
        .mockResolvedValueOnce(null) // candidate 2 embedding fails -> keeps original
      mocks.rerankCandidates.mockImplementationOnce(async (_q: string, cands: unknown[]) => cands)
      const enrichedOut = await searchRelevantContentUnified("/proj", "青铜钥匙", 3, 4, {
        novelConfig: { dualKbRoutingEnabled: false, usefulnessRerankEnabled: true, trustFilterEnabled: false } as never,
        rerankConfig: { enabled: false, endpoint: "", apiKey: "", model: "" } as never,
        embeddingConfig: { enabled: true, endpoint: "https://e.example.com", apiKey: "k", model: "m" },
      })
      expect(enrichedOut).toContain("青铜钥匙")
      expect(mocks.rerankCandidates).toHaveBeenLastCalledWith(
        expect.stringContaining("青铜钥匙"),
        expect.arrayContaining([
          expect.objectContaining({ title: "青铜钥匙", embedding: [0.3, 0.4, 0.5] }),
        ]),
        expect.objectContaining({ useLocalRustRerank: true, queryEmbedding: [0.5, 0.5, 0.5] }),
      )
    } finally {
      if (prevWin === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: unknown }).window = prevWin
      }
    }
  })

  it("Round 3: covers index/vector embeddings, non-finite adrScore trust block, hit.vr.embedding, and graph local Rust rerank", async () => {
    const recorded: Array<{ ref: string; reason?: string }> = []
    mocks.novelMixedSearch.mockResolvedValueOnce([])
    mocks.searchWiki.mockResolvedValueOnce([
      { path: "/proj/wiki/entities/idx-emb.md", title: "IdxEmb", snippet: "索引向量", embedding: [0.1, 0.2], needs_review: true },
    ])
    mocks.runVectorSearchShared.mockResolvedValueOnce([
      { path: "/proj/wiki/entities/vec-emb.md", title: "VecEmb", snippet: "向量条目", embedding: [0.3, 0.4], needs_review: true },
    ])
    mocks.rerankCandidates.mockResolvedValueOnce([
      { id: "nan-adr", path: undefined, title: "NaNAdr", snippet: "bad", source: "index", adrScore: Number.NaN },
      { id: "ok-idx", path: "/proj/wiki/entities/idx-emb.md", title: "IdxEmb", snippet: "索引向量", source: "index" },
    ])
    const out = await searchRelevantContentUnified("/proj", "向量检索测试", 3, 4, {
      novelConfig: { dualKbRoutingEnabled: false, trustFilterEnabled: true } as never,
      recordGap: (ref, reason) => recorded.push({ ref, reason }),
    })
    expect(out).toContain("IdxEmb")
    expect(recorded.some((g) => g.ref === "searchResults:trust:NaNAdr")).toBe(true)

    // hit.vr.embedding passthrough (L998)
    mocks.runVectorSearchShared.mockResolvedValueOnce([
      { title: "EmbHit", snippet: "有向量", path: "wiki/emb.md", vr: { embedding: [0.5, 0.6] } },
    ])
    const vecOut = await runVectorSearchForContext("/proj", "q", 3)
    expect(vecOut[0]?.embedding).toEqual([0.5, 0.6])

    // graph local Rust rerank (L1070)
    const prevWin = (globalThis as { window?: unknown }).window
    ;(globalThis as unknown as { window?: Record<string, unknown> }).window = { __TAURI_INTERNALS__: {} }
    try {
      const nodes = new Map([
        [
          "g1",
          {
            id: "g1",
            title: "青铜门",
            type: "entity",
            path: "/proj/wiki/g1.md",
            sources: [],
            outLinks: new Set<string>(),
            inLinks: new Set<string>(),
            relationEdges: [],
          },
        ],
      ])
      const g2 = {
        id: "g2",
        title: "青铜钥匙",
        type: "entity",
        path: "/proj/wiki/g2.md",
        sources: [],
        outLinks: new Set<string>(),
        inLinks: new Set<string>(),
        relationEdges: [],
      }
      mocks.buildRetrievalGraph.mockResolvedValueOnce({ nodes })
      mocks.getRelatedNodes.mockReturnValueOnce([{ node: g2, relevance: 0.9 }])
      mocks.readFile.mockResolvedValueOnce("青铜钥匙线索")
      mocks.searchCommunitySummaries.mockResolvedValueOnce("")
      mocks.rerankCandidates.mockImplementationOnce(async (_q: string, cands: unknown[]) => cands)
      const gOut = await searchGraphRelevantContent("/proj", "青铜门", 2, {
        rerankConfig: { enabled: false } as never,
      })
      expect(gOut).toContain("青铜钥匙")
      expect(mocks.rerankCandidates).toHaveBeenLastCalledWith(
        "青铜门",
        expect.any(Array),
        expect.objectContaining({ useLocalRustRerank: true }),
      )
    } finally {
      if (prevWin === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: unknown }).window = prevWin
      }
    }
  })

  it("B-15: searchCanonHybrid 触发 onMeta degraded/graphTruncated 时记录对应 retrieval gap", async () => {
    const recorded: Array<{ ref: string; reason?: string }> = []
    mocks.novelMixedSearch.mockResolvedValue([])
    mocks.searchCanonHybrid.mockImplementationOnce(async (_pp: string, _q: string, opts?: { onMeta?: (m: { degraded: boolean; graphTruncated: boolean }) => void }) => {
      opts?.onMeta?.({ degraded: true, graphTruncated: false })
      return []
    })
    await searchRelevantContentUnified("/proj", "铁律", 3, 4, {
      novelConfig: { dualKbRoutingEnabled: false } as never,
      recordGap: (ref, reason) => recorded.push({ ref, reason }),
    })

    mocks.searchCanonHybrid.mockImplementationOnce(async (_pp: string, _q: string, opts?: { onMeta?: (m: { degraded: boolean; graphTruncated: boolean }) => void }) => {
      opts?.onMeta?.({ degraded: false, graphTruncated: true })
      return []
    })
    await searchRelevantContentUnified("/proj", "铁律", 3, 4, {
      novelConfig: { dualKbRoutingEnabled: false } as never,
      recordGap: (ref, reason) => recorded.push({ ref, reason }),
    })

    mocks.searchCanonHybrid.mockImplementationOnce(async (_pp: string, _q: string, opts?: { onMeta?: (m: { degraded: boolean; graphTruncated: boolean }) => void }) => {
      opts?.onMeta?.({ degraded: false, graphTruncated: false })
      return []
    })
    await searchRelevantContentUnified("/proj", "铁律", 3, 4, {
      novelConfig: { dualKbRoutingEnabled: false } as never,
      recordGap: (ref, reason) => recorded.push({ ref, reason }),
    })

    expect(recorded).toContainEqual({ ref: "searchResults:canon:degraded", reason: "datasource_error" })
    expect(recorded).toContainEqual({ ref: "searchResults:canon:truncated", reason: "budget_exceeded" })
  })
})
