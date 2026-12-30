/**
 * retrieval-source-pipeline.spec.ts — 多源检索公共层纯函数行为守卫
 *
 * 拆分自 search-adapter.ts（纯搬迁）。本 spec 钉住「搬迁前后语义不变」：
 * 源权重 / RRF 融合排序 / 去重代表选择 / 单源超时包装。
 */
import { describe, expect, it, vi } from "vitest"
import {
  SOURCE_RRF_K_DEFAULT,
  SOURCE_TIE_PRIORITY,
  SOURCE_WEIGHTS,
  deduplicateResults,
  normalizeResultPath,
  partitionDirectInjectionPool,
  rankSourceResults,
  resolveEffectiveSourceWeights,
  toPublicResult,
  withTimeout,
} from "./retrieval-source-pipeline"
import { bindChapterSourceReceipt, createEmptySourceTaintLedger, propagateCanonSourceTaint } from "../memory/source-taint-tracker"
import type { NovelSearchResult } from "./search-adapter"

function item(type: NovelSearchResult["type"], path: string, relevance: number, title = path): NovelSearchResult {
  return { type, path, title, snippet: "", relevance }
}

describe("retrieval-source-pipeline", () => {
  it("源权重与 tie 优先级覆盖全部检索类型，且 keyword 优先级最高", () => {
    const types: NovelSearchResult["type"][] = ["keyword", "vector", "graph", "canon", "recent_chapter"]
    for (const t of types) {
      expect(SOURCE_WEIGHTS[t]).toBeGreaterThan(0)
      expect(SOURCE_TIE_PRIORITY[t]).toBeGreaterThanOrEqual(0)
    }
    expect(Math.min(...types.map((t) => SOURCE_TIE_PRIORITY[t]))).toBe(SOURCE_TIE_PRIORITY.keyword)
    expect(SOURCE_RRF_K_DEFAULT).toBe(60)
  })

  it("normalizeResultPath 统一分隔符并小写", () => {
    expect(normalizeResultPath("A\\B\\C.MD")).toBe("a/b/c.md")
  })

  it("toPublicResult 只保留公开字段（丢弃 sourceRank）", () => {
    const ranked = { ...item("vector", "/p/a.md", 0.5), sourceRank: 3 }
    expect(toPublicResult(ranked)).toEqual({
      type: "vector",
      path: "/p/a.md",
      title: "/p/a.md",
      snippet: "",
      relevance: 0.5,
    })
  })

  it("rankSourceResults 按到达顺序标注 sourceRank", () => {
    const ranked = rankSourceResults([item("keyword", "/p/a.md", 1), item("vector", "/p/b.md", 1)])
    expect(ranked.map((r) => r.sourceRank)).toEqual([0, 1])
  })

  it("deduplicateResults 融合同路径多源结果并按 RRF 分数排序", () => {
    // 同 path 的 keyword(rank0) + vector(rank1) 融合分数 = 1/61 + 1/62 ≈ 0.03252
    const fused = deduplicateResults(rankSourceResults([
      item("keyword", "/p/a.md", 0.9),
      item("vector", "/p/A.md", 0.4),
      item("graph", "/p/c.md", 0.2),
    ]))
    expect(fused).toHaveLength(2)
    expect(fused[0].path).toBe("/p/a.md")
    // 代表结果取贡献更高的一源（keyword rank0）
    expect(fused[0].title).toBe("/p/a.md")
    expect(fused[0].relevance).toBeGreaterThan(fused[1].relevance)
  })

  it("deduplicateResults 无重复时保持加权分数语义（weight/(k+rank+1)）", () => {
    const fused = deduplicateResults(rankSourceResults([item("graph", "/p/x.md", 0.7, "x")]))
    expect(fused[0].relevance).toBeCloseTo(SOURCE_WEIGHTS.graph / (SOURCE_RRF_K_DEFAULT + 0 + 1), 6)
  })

  it("R2-M08: deduplicateResults 单源同路径取最高 RRF 不叠加（消除 3× Canon 虚增），跨源正常叠加", () => {
    // 同一 canon 源命中 3 段同路径窗口：只取最高分 0.9/61，不叠加 0.9/61 + 0.9/62 + 0.9/63
    const canonOnly = deduplicateResults([
      { ...item("canon", "/p/wiki/canon.md", 0.8, "canon-w2"), sourceRank: 2 },
      { ...item("canon", "/p/wiki/canon.md", 1.0, "canon-w0"), sourceRank: 0 },
      { ...item("canon", "/p/wiki/canon.md", 0.9, "canon-w1"), sourceRank: 1 },
    ])
    expect(canonOnly).toHaveLength(1)
    expect(canonOnly[0].relevance).toBeCloseTo(SOURCE_WEIGHTS.canon / (SOURCE_RRF_K_DEFAULT + 1), 6)
    expect(canonOnly[0].title).toBe("canon-w0")

    // 跨源（keyword + vector）同路径仍正常叠加，但单源内重复仍去重取最高
    const crossSource = deduplicateResults([
      { ...item("keyword", "/p/wiki/entities/a.md", 0.9, "kw0"), sourceRank: 0 },
      { ...item("keyword", "/p/wiki/entities/a.md", 0.8, "kw1"), sourceRank: 1 },
      { ...item("vector", "/p/wiki/entities/a.md", 0.95, "vec0"), sourceRank: 0 },
    ])
    expect(crossSource).toHaveLength(1)
    expect(crossSource[0].relevance).toBeCloseTo(2 / (SOURCE_RRF_K_DEFAULT + 1), 6)
  })

  it("withTimeout 正常 resolve 并透传 reject", async () => {
    await expect(withTimeout(Promise.resolve(42), 50, "ok")).resolves.toBe(42)
    await expect(withTimeout(Promise.reject(new Error("boom")), 50, "bad")).rejects.toThrow("boom")
  })

  it("withTimeout 超时抛出带 label 的错误", async () => {
    vi.useFakeTimers()
    try {
      const pending = withTimeout(new Promise<number>(() => {}), 10, "slow")
      const assertion = expect(pending).rejects.toThrow("slow search timed out after 10ms")
      await vi.advanceTimersByTimeAsync(20)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it("MOD-09: needs_review=true 或污点台账命中章节在 RRF 排序中降权并移出前排直通注入池（保留可审计标志）", () => {
    let ledger = createEmptySourceTaintLedger()
    ledger = bindChapterSourceReceipt(ledger, {
      chapterNumber: 2,
      path: "/proj/wiki/chapters/chapter-002.md",
      sourceRefs: [{ sourceId: "canon:ring", versionOrHash: "v1" }],
    }).ledger
    const propagated = propagateCanonSourceTaint(ledger, [{ sourceId: "canon:ring", versionOrHash: "v2" }])

    const ranked = deduplicateResults(
      [
        { ...item("keyword", "/proj/wiki/chapters/chapter-002.md", 0.98, "第2章"), sourceRank: 0 },
        { ...item("keyword", "/proj/wiki/chapters/chapter-003.md", 0.70, "第3章"), sourceRank: 2 },
      ],
      60,
      { taintLedger: propagated.ledger },
    )

    expect(ranked).toHaveLength(2)
    expect(ranked[0]?.path).toBe("/proj/wiki/chapters/chapter-003.md")
    expect(ranked[1]?.path).toBe("/proj/wiki/chapters/chapter-002.md")
    expect(ranked[1]?.needs_review).toBe(true)
    expect(ranked[1]?.dirtySources).toContain("canon:ring")

    const { directPool, taintedHoldout } = partitionDirectInjectionPool(ranked, propagated.ledger)
    expect(directPool.map((x) => x.path)).toEqual(["/proj/wiki/chapters/chapter-003.md"])
    expect(taintedHoldout.map((x) => x.path)).toEqual(["/proj/wiki/chapters/chapter-002.md"])
    expect(taintedHoldout[0]?.needs_review).toBe(true)
  })

  it("OBS-STD-1: 仅内联 needs_review=true（无 ledger/taintedPaths）时同路径后续干净分支仍按 0.1x 计分且不丢失审计字段", () => {
    const taintedFirst = deduplicateResults([
      {
        ...item("keyword", "/proj/wiki/chapters/chapter-001.md", 0.5, "首分支污点"),
        sourceRank: 1,
        needs_review: true,
        taintReasons: ["正史已改"],
        dirtySources: ["canon:sword"],
      },
      {
        ...item("vector", "/proj/wiki/chapters/chapter-001.md", 0.99, "次分支干净高分"),
        sourceRank: 0,
      },
      {
        ...item("keyword", "/proj/wiki/chapters/chapter-002.md", 0.7, "正常章"),
        sourceRank: 0,
      },
    ])

    const cleanFirst = deduplicateResults([
      {
        ...item("vector", "/proj/wiki/chapters/chapter-001.md", 0.99, "首分支干净高分"),
        sourceRank: 0,
      },
      {
        ...item("keyword", "/proj/wiki/chapters/chapter-001.md", 0.5, "次分支污点"),
        sourceRank: 1,
        needs_review: true,
        taintReasons: ["正史已改"],
        dirtySources: ["canon:sword"],
      },
      {
        ...item("keyword", "/proj/wiki/chapters/chapter-002.md", 0.7, "正常章"),
        sourceRank: 0,
      },
    ])

    expect(taintedFirst[0]?.path).toBe("/proj/wiki/chapters/chapter-002.md")
    expect(taintedFirst[1]?.needs_review).toBe(true)
    expect(taintedFirst[1]?.taintReasons).toEqual(["正史已改"])
    expect(taintedFirst[1]?.dirtySources).toEqual(["canon:sword"])
    expect(taintedFirst[1]?.relevance).toBeCloseTo(0.1 / 62 + 0.1 / 61, 6)
    expect(cleanFirst[1]?.relevance).toBe(taintedFirst[1]?.relevance)
    expect(cleanFirst[1]?.dirtySources).toEqual(["canon:sword"])
  })

  it("覆盖融合排序平局拆解（bestTypePriority 与 title localeCompare）及同路径优选比较", () => {
    const fused = deduplicateResults([
      { ...item("keyword", "/proj/wiki/a.md", 0.5, "乙"), sourceRank: 0 },
      { ...item("keyword", "/proj/wiki/b.md", 0.5, "甲"), sourceRank: 0 },
      { ...item("vector", "/proj/wiki/c.md", 0.5, "丙"), sourceRank: 0 },
      // 同路径同分同秩不同类型：触发 shouldReplaceBest 末行 SOURCE_TIE_PRIORITY 比较
      { ...item("graph", "/proj/wiki/d.md", 0.5, "丁-图谱"), sourceRank: 0 },
      { ...item("keyword", "/proj/wiki/d.md", 0.5, "丁-关键词"), sourceRank: 0 },
    ])
    expect(fused.map((r) => r.path)).toContain("/proj/wiki/a.md")
    expect(fused.map((r) => r.path)).toContain("/proj/wiki/b.md")
    expect(fused.map((r) => r.path)).toContain("/proj/wiki/c.md")
    const mergedD = fused.find((r) => r.path === "/proj/wiki/d.md")
    expect(mergedD?.title).toBe("丁-关键词")
  })

  it("#169 Slot 2: supports 5-key sourceWeights override in deduplicateResults while keeping defaults unchanged", () => {
    expect(resolveEffectiveSourceWeights(undefined)).toBe(SOURCE_WEIGHTS)
    const customWeights = {
      keyword: 0.6,
      vector: 0.7,
      graph: 1.4,
      canon: 1.6,
      recent_chapter: 1.3,
    } as const
    expect(resolveEffectiveSourceWeights(customWeights)).toEqual(customWeights)

    const inputs = [
      { ...item("keyword", "/proj/wiki/kw.md", 0.9, "kw"), sourceRank: 0 },
      { ...item("vector", "/proj/wiki/vec.md", 0.9, "vec"), sourceRank: 0 },
      { ...item("graph", "/proj/wiki/graph.md", 0.9, "graph"), sourceRank: 0 },
      { ...item("canon", "/proj/wiki/canon.md", 0.9, "canon"), sourceRank: 0 },
      { ...item("recent_chapter", "/proj/wiki/recent.md", 0.9, "recent"), sourceRank: 0 },
    ]

    const defaultRanked = deduplicateResults(inputs)
    expect(defaultRanked[0]?.type).toBe("keyword")
    expect(defaultRanked[defaultRanked.length - 1]?.type).toBe("recent_chapter")

    const overriddenRanked = deduplicateResults(inputs, 60, { sourceWeights: customWeights })
    expect(overriddenRanked.map((r) => r.type)).toEqual([
      "canon",
      "graph",
      "recent_chapter",
      "vector",
      "keyword",
    ])
    expect(overriddenRanked[0]?.relevance).toBeCloseTo(1.6 / 61, 6)
    expect(overriddenRanked[2]?.relevance).toBeCloseTo(1.3 / 61, 6)
  })
})
