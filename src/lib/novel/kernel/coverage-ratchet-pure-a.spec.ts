import { afterEach, describe, expect, it, vi } from "vitest"
import { normalizeMojibakeWithScore } from "../export-kit/format-normalizer"
import { assembleScopedChannelACanon, rankScopedCanonDocsWithPrf } from "../context/bm25-ranking"
import {
  computeTemporalTightnessRank,
  expireFactInView,
  factsFromFactsFile,
  fromCanonGraph,
  getFactsAt,
  renderTemporalCanonBlock,
  type CanonFactBiTemporalInput,
  type TemporalFact,
} from "../memory/temporal-memory"
import {
  buildWorldBlueprintAxiomPack,
  buildWorldConstraintPack,
} from "../canon/world-constraint-gate"
import {
  applyTaintToFusedEntry,
  deduplicateResults,
  partitionDirectInjectionPool,
  resolveCandidateTaintState,
  shouldReplaceRepresentative,
  type AuditableRetrievalResult,
  type RankedNovelSearchResult,
} from "../context/retrieval-source-pipeline"
import { buildDiffHunks, summarizeHunkDecisions } from "../review/hunk-diff"
import {
  __resetAntiAiTelemetrySinkForTest,
  buildSlopAgg,
  createAntiAiTelemetrySink,
  serializePoolReportLine,
  shutdownAntiAiTelemetrySink,
  type TelemetrySinkDeps,
} from "../de-ai/anti-ai-telemetry-sink"
import type { WorldSampleEntry } from "../memory/asset-library"
import type { WorldAxiomRule, WorldBlueprint } from "../planning/world-blueprint"
import type { SourceTaintLedger } from "../memory/source-taint-tracker"
import type { AntiAiAnalysisReport } from "../de-ai/anti-ai-candidate-pool"
import type { SlopReport } from "../de-ai/mechanical-slop-detector"
import type { NovelSearchResult } from "../context/search-adapter"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("coverage-ratchet-pure-a: format-normalizer", () => {
  it("hits GBK decode non-CJK fallback and multi-pass partial mojibake improvement", () => {
    // 0x80 0x80 decodes under GBK as "€€" (no CJK chars) while scoring > 0 badness
    const gbkNonCjk = normalizeMojibakeWithScore("\u0080\u0080")
    expect(gbkNonCjk.changed).toBe(false)
    expect(gbkNonCjk.beforeScore).toBeGreaterThan(0)

    // Pass 0 repairs Ã© -> é via legacy fallback, leaving U+FFFD so currentScore > 0 and pass 1 executes
    const partialRepair = normalizeMojibakeWithScore("\u00C3\u00A9\uFFFD")
    expect(partialRepair.changed).toBe(true)
    expect(partialRepair.text).toBe("é\uFFFD")
    expect(partialRepair.afterScore).toBeLessThan(partialRepair.beforeScore)
    expect(partialRepair.afterScore).toBeGreaterThan(0)
  })
})

describe("coverage-ratchet-pure-a: bm25-ranking", () => {
  it("covers single-char bigram avgLen fallback and cross-chapter positive hits in assembleScopedChannelACanon", () => {
    // Single-char corpus gives baseRankMap.size > 0 while all bigram lengths are 0 -> avgLen falls back to 1
    const singleCharRanked = rankScopedCanonDocsWithPrf("剑", [
      { id: "d1", text: "剑", subject: "chapter-p-1" },
      { id: "d2", text: "刀", subject: "chapter-p-2" },
    ])
    expect(singleCharRanked[0]?.id).toBe("d1")

    // hardInjectProtected with chapter hint + cross-chapter positive match hits crossPositive.push(r)
    const assembled = assembleScopedChannelACanon(
      "第2章 霜寒剑诀",
      [
        { id: "same-pos", text: "霜寒剑诀起手式", subject: "chapter-p-2" },
        { id: "same-prot-zero", text: "无关设定", subject: "chapter-p-2", tier: "protected" },
        { id: "cross-pos", text: "霜寒剑诀源自北境", subject: "chapter-p-1" },
        { id: "other-zero", text: "完全无关", subject: "chapter-p-3" },
      ],
      { project: "p", hardInjectProtected: true },
    )
    expect(assembled.map((r) => r.id)).toEqual([
      "same-pos",
      "same-prot-zero",
      "cross-pos",
      "other-zero",
    ])
  })
})

describe("coverage-ratchet-pure-a: temporal-memory", () => {
  const baseFact = (overrides: Partial<TemporalFact>): TemporalFact => ({
    id: "f1",
    subject: "林渊",
    predicate: "持有",
    object: "玄铁剑",
    validFrom: 2,
    source: "chapter-2",
    ...overrides,
  })

  it("covers tightness rank without atChapter, expired_at filters, and expireFactInView edge branches", () => {
    const rankWithoutChapter = computeTemporalTightnessRank(baseFact({ validFrom: 10 }))
    expect(rankWithoutChapter).toBeGreaterThan(0)

    const facts: TemporalFact[] = [
      baseFact({ id: "exp-1", expired_at: 100 }),
      baseFact({ id: "exp-2", expiredAt: 200 }),
    ]

    // includeExpired: true keeps expired facts; sortByTightness with equal tightness hits idx tie-break
    expect(getFactsAt(5, undefined, facts, undefined, { includeExpired: true, sortByTightness: true })).toHaveLength(2)

    // asOfTransactionTime >= exp filters out exp-1 (100), keeps exp-2 (200)
    const asOf150 = getFactsAt(5, undefined, facts, undefined, { asOfTransactionTime: 150 })
    expect(asOf150.map((f) => f.id)).toEqual(["exp-2"])

    // expireFactInView missing id -> ok: false
    expect(expireFactInView(facts, "missing-id", 50)).toEqual({ ok: false })

    // expireFactInView non-finite timestamp -> Date.now() + existing min narrowing
    const res1 = expireFactInView(facts, "exp-1", Number.NaN, "soft")
    expect(res1).toEqual({ ok: true, note: "soft" })
    expect(facts[0]?.expired_at).toBe(100)

    const res2 = expireFactInView(facts, "exp-2", 120)
    expect(res2.ok).toBe(true)
    expect(facts[1]?.expired_at).toBe(120)
  })

  it("covers factsFromFactsFile id tiebreaks, fromCanonGraph tightness sorting, and same-chapter consolidated observation", () => {
    const projected = factsFromFactsFile({
      schema_version: "facts/1.0",
      facts: [
        { id: "a", subject: "林渊", predicate: "在", object: "北城", valid_at: 3, reference_time: 3, episodes: [3], source: "ch3" },
        { id: "c", subject: "林渊", predicate: "在", object: "东城", valid_at: 3, reference_time: 3, episodes: [3], source: "ch3" },
        { id: "b", subject: "林渊", predicate: "在", object: "南城", valid_at: 3, reference_time: 3, episodes: [3], source: "ch3" },
        { id: "b", subject: "林渊", predicate: "在", object: "南城", valid_at: 3, reference_time: 3, episodes: [3], source: "ch3" },
      ],
      episodes: [],
      next_id: 1,
    })
    expect(projected.map((f) => f.id)).toEqual(["a", "b", "b", "c"])

    const canonInputs: CanonFactBiTemporalInput[] = [
      { id: "e-no-tight", sourceId: "林渊", predicate: "持", targetId: "剑", edgeKind: "world_fact", archived: false, validAt: 2 },
      { id: "e-tight-a", sourceId: "林渊", predicate: "持", targetId: "刀", edgeKind: "world_fact", archived: false, validAt: 2, tightnessRank: 0.8 },
      { id: "e-tight-b", sourceId: "林渊", predicate: "持", targetId: "枪", edgeKind: "world_fact", archived: false, validAt: 2, tightnessRank: 0.8 },
      { id: "e-no-tight-2", sourceId: "林渊", predicate: "持", targetId: "戟", edgeKind: "world_fact", archived: false, validAt: 2 },
    ]
    const fromGraph = fromCanonGraph(canonInputs)
    expect(fromGraph.map((f) => f.id)).toEqual(["e-tight-a", "e-tight-b", "e-no-tight", "e-no-tight-2"])

    // Same validFrom observation + empty predicate/object tail branch
    const block = renderTemporalCanonBlock(5, [
      baseFact({ id: "o1", subject: "林渊", predicate: "", object: "", validFrom: 3 }),
      baseFact({ id: "o2", subject: "林渊", predicate: "", object: "", validFrom: 3 }),
    ])
    expect(block).toContain("[第3章起] 林渊（证据×2）")
  })
})

describe("coverage-ratchet-pure-a: world-constraint-gate", () => {
  it("covers undefined constraint arrays/entries and axiom fallback id/label/forbidTerms branches", () => {
    const sample = {
      entryId: "ws-1",
      transferableConstraints: undefined,
      softConstraints: [undefined as unknown as string, "forbid:禁术"],
    } as unknown as WorldSampleEntry
    const sampleWithUndefinedHard = {
      entryId: "ws-2",
      transferableConstraints: [undefined as unknown as string, "require:铁律"],
    } as unknown as WorldSampleEntry

    const pack = buildWorldConstraintPack({
      text: "正文含禁术但无锚点",
      samples: [sample, sampleWithUndefinedHard],
    })
    expect(pack.rules).toHaveLength(2)

    const blueprint: WorldBlueprint = {
      version: "1.1",
      worldType: "玄幻",
      layers: {},
      axiomsStructured: [
        null as unknown as WorldAxiomRule,
        {
          id: "ax-no-terms",
          title: "空禁词公理",
          statement: "无禁词",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: undefined as unknown as string[],
        },
        {
          id: undefined as unknown as string,
          title: "仅有标题",
          statement: "声明一",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["禁词A"],
        },
        {
          id: undefined as unknown as string,
          title: undefined as unknown as string,
          statement: "仅声明文本作为标签",
          authority: "fiction_overrides_reality",
          enforcement: "soft_warn",
          forbidTerms: ["禁词B"],
        },
        {
          id: "ax-id-only",
          title: "",
          statement: "",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["禁词C"],
        },
        {
          id: "",
          title: "",
          statement: "",
          authority: "fiction_overrides_reality",
          enforcement: "soft_warn",
          forbidTerms: ["禁词D"],
        },
      ],
    }

    const axiomPack = buildWorldBlueprintAxiomPack({
      text: "正文同时出现禁词A、禁词B、禁词C与禁词D。",
      blueprint,
      chapterNumber: 5,
    })
    expect(axiomPack.rules.map((r) => r.id)).toEqual([
      "world-axiom:仅有标题:0",
      "world-axiom:axiom:0",
      "world-axiom:ax-id-only:0",
      "world-axiom:axiom_1:0",
    ])
    const messages = axiomPack.rules.flatMap((r) =>
      r.run({ isFinale: false, chapterContent: "正文" }).map((f) => f.message),
    )
    expect(messages[0]).toContain("仅有标题")
    expect(messages[1]).toContain("仅声明文本作为标签")
    expect(messages[2]).toContain("ax-id-only")
    expect(messages[3]).toContain("未命名公理")
  })
})

describe("coverage-ratchet-pure-a: retrieval-source-pipeline", () => {
  it("covers audit string filtering, taint fallbacks, sorting tie-breaks, direct pool partition, and representative replacement", () => {
    // resolveCandidateTaintState with empty string in taintReasons & no reasons/dirtySources
    const taintState1 = resolveCandidateTaintState(
      {
        type: "keyword",
        path: "chapters/ch1.md",
        title: "Ch1",
        snippet: "s",
        relevance: 0.5,
        needs_review: true,
        taintReasons: ["", "manual"],
      },
      "chapters/ch1.md",
    )
    expect(taintState1.taintReasons).toEqual(["manual"])
    expect(taintState1.cleanResult.dirtySources).toBeUndefined()

    const taintState2 = resolveCandidateTaintState(
      {
        type: "keyword",
        path: "chapters/ch2.md",
        title: "Ch2",
        snippet: "s",
        relevance: 0.5,
        needs_review: true,
      },
      "chapters/ch2.md",
    )
    expect(taintState2.cleanResult.taintReasons).toBeUndefined()
    expect(taintState2.cleanResult.dirtySources).toBeUndefined()

    // applyTaintToFusedEntry without bestContribution / perSourceBest and without reasons/dirtySources
    const minimalEntry: {
      result: AuditableRetrievalResult
      fusionScore: number
      tainted: boolean
    } = {
      result: {
        type: "keyword",
        path: "chapters/ch3.md",
        title: "Ch3",
        snippet: "s",
        relevance: 0.5,
      },
      fusionScore: 1,
      tainted: false,
    }
    applyTaintToFusedEntry(minimalEntry, {}, true)
    expect(minimalEntry.tainted).toBe(true)
    expect(minimalEntry.fusionScore).toBeCloseTo(0.1)
    expect(minimalEntry.result.taintReasons).toBeUndefined()

    // deduplicateResults: unknown source type (fallback priority 9), tainted/untainted sort,
    // identical fusionScore with relevance/rank/type tie-breaks, and excludeTaintedFromDirectPool
    const unknownType = "custom_unknown" as unknown as NovelSearchResult["type"]
    const rankedInputs: RankedNovelSearchResult[] = [
      // Tainted first to force a.tainted === true vs b.tainted === false
      {
        type: "keyword",
        path: "chapters/tainted.md",
        title: "Tainted",
        snippet: "t",
        relevance: 0.99,
        sourceRank: 0,
        needs_review: true,
      },
      // Same fusionScore under rrfK=8: keyword rank=1 -> 1/10 = 0.1 vs canon rank=0 -> 0.9/9 = 0.1
      {
        type: "keyword",
        path: "chapters/tie-rank-a.md",
        title: "RankA",
        snippet: "a",
        relevance: 0.7,
        sourceRank: 1,
      },
      {
        type: "canon",
        path: "chapters/tie-rank-b.md",
        title: "RankB",
        snippet: "b",
        relevance: 0.7,
        sourceRank: 0,
      },
      // Same fusionScore (keyword rank=1 -> 0.1) but higher relevance (0.9 vs 0.7)
      {
        type: "keyword",
        path: "chapters/tie-rel.md",
        title: "RelHigh",
        snippet: "r",
        relevance: 0.9,
        sourceRank: 1,
      },
      // Same fusionScore, same relevance, same rank -> falls through to type/title
      {
        type: "keyword",
        path: "chapters/tie-same-rank-2.md",
        title: "RankA2",
        snippet: "a2",
        relevance: 0.7,
        sourceRank: 1,
      },
      // Unknown type initial entry & representative replacement
      {
        type: unknownType,
        path: "chapters/unknown.md",
        title: "Unknown1",
        snippet: "u1",
        relevance: 0.1,
        sourceRank: 5,
      },
      {
        type: unknownType,
        path: "chapters/unknown.md",
        title: "Unknown2",
        snippet: "u2",
        relevance: 0.8,
        sourceRank: 0,
      },
    ]

    const allOrdered = deduplicateResults(rankedInputs, 8)
    expect(allOrdered[allOrdered.length - 1]?.path).toBe("chapters/tainted.md")
    expect(allOrdered[0]?.path).toBe("chapters/tie-rel.md")
    // Reversed input order ensures comparator hits both a.tainted===true and a.tainted===false
    const taintedFirst = deduplicateResults(
      [
        { type: "keyword", path: "chapters/t1.md", title: "T1", snippet: "t", relevance: 0.9, sourceRank: 0, needs_review: true },
        { type: "keyword", path: "chapters/c1.md", title: "C1", snippet: "c", relevance: 0.1, sourceRank: 1 },
      ],
      4,
    )
    expect(taintedFirst.map((x) => x.path)).toEqual(["chapters/c1.md", "chapters/t1.md"])
    // canon rank=0 beats keyword rank=1 when fusionScore & relevance tie
    const rankBIdx = allOrdered.findIndex((x) => x.path === "chapters/tie-rank-b.md")
    const rankAIdx = allOrdered.findIndex((x) => x.path === "chapters/tie-rank-a.md")
    expect(rankBIdx).toBeLessThan(rankAIdx)

    const excluded = deduplicateResults(rankedInputs, 8, { excludeTaintedFromDirectPool: true })
    expect(excluded.some((x) => x.path === "chapters/tainted.md")).toBe(false)

    // partitionDirectInjectionPool: covers all combinations of item vs ledger taintReasons/dirtySources
    const ledger: SourceTaintLedger = {
      version: 1,
      entries: {
        "1": {
          chapterNumber: 1,
          path: "chapters/第1章.md",
          sourceRefs: [],
          sourceReceiptHash: "h1",
          needs_review: true,
          taintReasons: ["ledger_reason"],
          dirtySources: ["ledger_source"],
        },
        "2": {
          chapterNumber: 2,
          path: "chapters/第2章.md",
          sourceRefs: [],
          sourceReceiptHash: "h2",
          needs_review: true,
          taintReasons: [],
          dirtySources: [],
        },
      },
    }
    const partitioned = partitionDirectInjectionPool(
      [
        { type: "keyword", path: "chapters/第1章.md", title: "C1", snippet: "", relevance: 0.5 },
        { type: "keyword", path: "chapters/第2章.md", title: "C2", snippet: "", relevance: 0.5 },
        {
          type: "keyword",
          path: "chapters/第3章.md",
          title: "C3",
          snippet: "",
          relevance: 0.5,
          needs_review: true,
          taintReasons: ["item_reason"],
          dirtySources: ["item_source"],
        },
        {
          type: "keyword",
          path: "chapters/第4章.md",
          title: "C4",
          snippet: "",
          relevance: 0.5,
          needs_review: true,
        },
        { type: "keyword", path: "chapters/第5章.md", title: "C5", snippet: "", relevance: 0.5 },
      ],
      ledger,
    )
    expect(partitioned.directPool.map((x) => x.title)).toEqual(["C5"])
    expect(partitioned.taintedHoldout[0]?.taintReasons).toEqual(["ledger_reason"])
    expect(partitioned.taintedHoldout[0]?.dirtySources).toEqual(["ledger_source"])
    expect(partitioned.taintedHoldout[1]?.taintReasons).toBeUndefined()
    expect(partitioned.taintedHoldout[2]?.taintReasons).toEqual(["item_reason"])
    expect(partitioned.taintedHoldout[3]?.taintReasons).toBeUndefined()

    // shouldReplaceRepresentative: equal contribution & equal relevance -> sourceRank tie-break and type tie-break
    const existingRep = { bestContribution: 0.1, bestRelevance: 0.5, bestRank: 2, bestTypePriority: 1 }
    expect(
      shouldReplaceRepresentative(
        existingRep,
        { type: "vector", path: "p", title: "t", snippet: "", relevance: 0.5, sourceRank: 1 },
        0.1,
      ),
    ).toBe(true)
    expect(
      shouldReplaceRepresentative(
        existingRep,
        { type: "keyword", path: "p", title: "t", snippet: "", relevance: 0.5, sourceRank: 2 },
        0.1,
      ),
    ).toBe(true)
  })
})

describe("coverage-ratchet-pure-a: hunk-diff", () => {
  it("covers trailing delete tail in diffMiddleSlice and defaultDecision fallback in summarizeHunkDecisions", () => {
    // origMid=["A","B","C"], modMid=["X","A"] -> LCS matches "A", j reaches m before i reaches n -> trailing delete loop
    const hunks = buildDiffHunks("A\nB\nC", "X\nA")
    const summaryDefault = summarizeHunkDecisions(hunks, {})
    expect(summaryDefault.total).toBeGreaterThan(0)
    expect(summaryDefault.accepted).toBe(summaryDefault.total)
    expect(summaryDefault.rejected).toBe(0)
  })
})

describe("coverage-ratchet-pure-a: anti-ai-telemetry-sink", () => {
  it("covers buildSlopAgg fallbacks, optional line fields, default deps, and timer without unref", async () => {
    const emptyAgg = buildSlopAgg({
      tier3Hits: undefined,
      slopPenalty: undefined,
    } as unknown as SlopReport)
    expect(emptyAgg).toEqual({ tier3ClassCount: 0, tier3HitCount: 0, penalty: 0 })

    const missingCountAgg = buildSlopAgg({
      tier3Hits: [{ count: undefined }],
      slopPenalty: 2,
    } as unknown as SlopReport)
    expect(missingCountAgg).toEqual({ tier3ClassCount: 1, tier3HitCount: 0, penalty: 2 })

    const report: AntiAiAnalysisReport = {
      origin: "ai_draft",
      hasWarnings: true,
      warningCount: 1,
      factors: [
        {
          factor: "entropy",
          value: 0.4,
          threshold: 0.5,
          warn: true,
          unit: "bits",
          rawValue: 3.14,
          bucketCount: 12,
          description: "secret-desc",
        },
      ],
    } as unknown as AntiAiAnalysisReport

    const deps: TelemetrySinkDeps = {
      readFile: async () => "",
      writeFile: async () => {},
      createDirectory: async () => {},
      now: () => new Date("2026-01-02T03:04:05.000Z"),
    }
    const serialized = serializePoolReportLine(
      report,
      {
        chapter: 3,
        text: "第一句。第二句！",
        windowIndex: 1,
        windowCharOffset: 512,
        antiAiMode: "shadow",
        gateVerdict: "pass",
        sessionId: "sess-1",
        projectId: "proj-1",
      },
      deps,
    )
    const parsed = JSON.parse(serialized) as Record<string, unknown>
    expect(parsed.windowCharOffset).toBe(512)
    expect(parsed.gateVerdict).toBe("pass")
    expect(parsed.projectId).toBe("proj-1")
    const factors = parsed.factors as Array<Record<string, unknown>>
    expect(factors[0]?.rawValue).toBe(3.14)
    expect(factors[0]?.bucketCount).toBe(12)

    // Stub setInterval returning a handle without unref, and use default writeFile/createDirectory
    vi.stubGlobal("setInterval", () => ({ id: 1 }) as unknown as ReturnType<typeof setInterval>)
    vi.stubGlobal("clearInterval", () => {})

    const sink = createAntiAiTelemetrySink("D:/proj", "sess-default")
    sink.recordPoolReport(report, { chapter: 1, text: "正文测试。" })
    await sink.flush()
    await sink.dispose()
    expect(sink.currentSegmentPath()).toContain(".novel/telemetry/anti-ai/")

    // shutdownAntiAiTelemetrySink when activeSink is null hits early-return branch
    __resetAntiAiTelemetrySinkForTest()
    await shutdownAntiAiTelemetrySink()
  })
})
