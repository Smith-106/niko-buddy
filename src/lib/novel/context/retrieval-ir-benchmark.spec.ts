// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * retrieval-ir-benchmark.spec.ts — D2.2 真实 N=361 7 流派 IR 基准 + 单次批嵌入 + 直连交叉编码重排端到端回归。
 *
 * 验证：
 *  1. 在真实 `internal-eval-set.generated.json` (N=361, 7 流派, 5 意图) 上，
 *     Intent 路由 + BM25 相比无序/未排序基线给出显著可复现的 Recall@3、Recall@5、MRR@5 与 NDCG@5 增益；
 *  2. `enrichCandidatesForLocalRerank` 对多条候选仅发起 1 次批量嵌入调用（消除 N-way query-time 扇出）；
 *  3. `rerankCandidates` 在真实 `/v1/rerank` 交叉编码端点下通过 `requestDirectRerank` 完成端到端排序反转并提升 MRR。
 */

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { rankByBm25 } from "./bm25-ranking"
import { diagnoseFirstEvidenceLoss, mcnemarExactPValue } from "./retrieval-funnel-diagnostics"
import { reorderByUsefulness, routeByQueryIntent, type NovelSearchResult } from "./search-adapter"
import { reorderByEntityBoost } from "../canon/entity-boost"
import { enrichCandidatesForLocalRerank } from "./context-retrieval-hard-inject"
import kbRoutingView from "../kb/kb-routing-view.generated.json"

const internalEvalSet = JSON.parse(
  readFileSync(
    resolve(__dirname, "..", "..", "..", "..", "eval-harness", "kb-eval", "internal-eval-set.generated.json"),
    "utf8",
  ),
) as unknown

const httpFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/tauri-fetch", () => ({
  getHttpFetch: vi.fn(async () => httpFetchMock),
}))

import { rerankCandidates } from "@/lib/rerank"

type EvalRow = {
  query: string
  intent: string
  expectedCollection: string
  gold: string
  genre: string
}

type RoutingView = {
  collections: Record<string, Array<{ name?: string; title?: string; domain?: string[] }>>
}

const EVAL_ROWS = (internalEvalSet as unknown as { queries: EvalRow[] }).queries
const VIEW = kbRoutingView as unknown as RoutingView

function entryText(entry: { name?: string; title?: string; domain?: string[] }): string {
  const domain = Array.isArray(entry.domain) ? entry.domain.join(" ") : ""
  return `${entry.name ?? ""} ${entry.title ?? ""} ${domain}`.toLowerCase()
}

function computeIrMetrics(ranks: number[], k: number) {
  let hits = 0
  let rrSum = 0
  let ndcgSum = 0
  for (const r of ranks) {
    if (r > 0 && r <= k) {
      hits += 1
      rrSum += 1 / r
      ndcgSum += 1 / Math.log2(r + 1)
    }
  }
  const n = ranks.length || 1
  return {
    recallAtK: hits / n,
    mrrAtK: rrSum / n,
    ndcgAtK: ndcgSum / n,
  }
}

describe("D2.2 检索召回与重排质量基准 (N=361 真实查询集 + 批嵌入 + 直连重排)", () => {
  it("N=361 7 流派查询集上 Intent 路由 + BM25 显著超越未排序基线（Recall@3 / Recall@5 / MRR@5 / NDCG@5）", () => {
    expect(EVAL_ROWS.length).toBeGreaterThanOrEqual(300)

    const bm25Ranks: number[] = []
    const unrankedRanks: number[] = []
    let mcnemarB = 0
    let mcnemarC = 0

    for (const row of EVAL_ROWS) {
      const routedCollections = routeByQueryIntent(row.intent).collections.filter((c) => c !== "tech")
      const docs: Array<{ id: string; text: string }> = []
      for (const col of routedCollections) {
        for (const entry of VIEW.collections[col] ?? []) {
          docs.push({ id: String(entry.name ?? ""), text: entryText(entry) })
        }
      }
      const unrankedIdx = docs.findIndex((d) => d.id === row.gold)
      const unrankedRank = unrankedIdx >= 0 ? unrankedIdx + 1 : 0
      unrankedRanks.push(unrankedRank)

      const ranked = rankByBm25(row.query, docs)
      const rankedIdx = ranked.findIndex((d) => d.id === row.gold)
      const rankedRank = rankedIdx >= 0 ? rankedIdx + 1 : 0
      bm25Ranks.push(rankedRank)

      const baseHit = unrankedRank > 0 && unrankedRank <= 5
      const bm25Hit = rankedRank > 0 && rankedRank <= 5
      if (bm25Hit && !baseHit) mcnemarB += 1
      if (!bm25Hit && baseHit) mcnemarC += 1
    }

    const base5 = computeIrMetrics(unrankedRanks, 5)
    const bm25At3 = computeIrMetrics(bm25Ranks, 3)
    const bm25At5 = computeIrMetrics(bm25Ranks, 5)

    // 真实 N=361 基准硬门槛 + 相对基线显著增益 + W1-6 精确双侧 McNemar 显著性守卫
    expect(bm25At3.recallAtK).toBeGreaterThanOrEqual(0.8)
    expect(bm25At5.recallAtK).toBeGreaterThanOrEqual(0.85)
    expect(bm25At5.mrrAtK).toBeGreaterThanOrEqual(0.7)
    expect(bm25At5.ndcgAtK).toBeGreaterThanOrEqual(0.75)
    expect(bm25At5.recallAtK - base5.recallAtK).toBeGreaterThanOrEqual(0.6)
    expect(bm25At5.mrrAtK - base5.mrrAtK).toBeGreaterThanOrEqual(0.55)
    expect(mcnemarB).toBeGreaterThan(mcnemarC)
    expect(mcnemarExactPValue(mcnemarB, mcnemarC)).toBeLessThan(1e-10)

    // W1-6 检索漏斗首失归因冒烟：校验单调子集不变量
    const sampleRow = EVAL_ROWS[0]!
    const sampleDocs = (VIEW.collections[sampleRow.expectedCollection] ?? []).map((e) => String(e.name ?? ""))
    const sampleRanked = rankByBm25(
      sampleRow.query,
      (VIEW.collections[sampleRow.expectedCollection] ?? []).map((e) => ({ id: String(e.name ?? ""), text: entryText(e) })),
    ).map((r) => r.id)
    const funnel = diagnoseFirstEvidenceLoss([sampleRow.gold], [
      { stage: "recall", keptIds: sampleDocs, droppedCount: 0 },
      { stage: "rerank", keptIds: sampleRanked.slice(0, 5), droppedCount: Math.max(0, sampleDocs.length - 5) },
    ])
    expect(funnel.monotonicValid).toBe(true)
  })

  it("enrichCandidatesForLocalRerank 对 6 条缺向量候选仅发 1 次批量嵌入调用且保留已有向量", async () => {
    const singleSpy = vi.fn(async () => [0, 0])
    const batchSpy = vi.fn(async (texts: readonly string[]) => texts.map((_, i) => [1, i + 1]))

    const candidates = [
      { title: "已嵌入", snippet: "skip", embedding: [0.5, 0.5] },
      { title: "候选1", snippet: "片段1" },
      { title: "候选2", snippet: "片段2" },
      { title: "候选3", snippet: "片段3" },
      { title: "候选4", snippet: "片段4" },
      { title: "候选5", snippet: "片段5" },
      { title: "候选6", snippet: "片段6" },
    ]
    const enriched = await enrichCandidatesForLocalRerank(
      candidates,
      [1, 0],
      { enabled: true, endpoint: "https://api.example.com/v1", model: "emb-1", apiKey: "k" },
      6,
      singleSpy,
      batchSpy,
    )

    expect(singleSpy).not.toHaveBeenCalled()
    expect(batchSpy).toHaveBeenCalledTimes(1)
    expect(batchSpy.mock.calls[0]?.[0]).toHaveLength(6)
    expect(enriched[0]?.embedding).toEqual([0.5, 0.5])
    expect(enriched[6]?.embedding).toEqual([1, 6])
  })

  it("rerankCandidates 通过直连 /v1/rerank 交叉编码端点将隐藏在末位的强相关伏笔拉升至 Top-1", async () => {
    httpFetchMock.mockReset()
    httpFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [
          { index: 2, relevance_score: 0.96 },
          { index: 0, relevance_score: 0.31 },
          { index: 1, relevance_score: 0.14 },
        ],
      }),
    })

    const candidates = [
      { id: "c1", title: "无关日常", snippet: "主角吃早饭。" },
      { id: "c2", title: "路人对话", snippet: "街口天气晴朗。" },
      { id: "c3", title: "玄铁断剑伏笔", snippet: "第三章埋下的玄铁断剑在血月夜产生共鸣。" },
    ]

    const reranked = await rerankCandidates(
      "血月夜玄铁断剑异动",
      candidates,
      {
        topK: 3,
        offlineMode: false,
        llmConfig: {
          provider: "openai",
          apiKey: "sk-main",
          model: "gpt-4o-mini",
          ollamaUrl: "",
          customEndpoint: "",
          maxContextSize: 128_000,
        },
        rerankConfig: {
          enabled: true,
          useMainLlm: false,
          provider: "custom",
          customEndpoint: "https://rerank.example.com/v1/rerank",
          apiKey: "sk-rerank",
          model: "bge-reranker-v2-m3",
          ollamaUrl: "",
          maxCandidates: 10,
        },
      },
    )

    expect(httpFetchMock).toHaveBeenCalledTimes(1)
    const [url] = httpFetchMock.mock.calls[0] as [string]
    expect(url).toBe("https://rerank.example.com/v1/rerank")
    expect(reranked[0]?.id).toBe("c3")
    expect(reranked[1]?.id).toBe("c1")
  })

  it("多章节中文小说黄金检索链路（BM25 + usefulnessRerank 冲突否决/实体命中/去重 + entityBoost）显著提升 Top-1 与 MRR", () => {
    const candidates: NovelSearchResult[] = [
      {
        type: "keyword",
        path: "wiki/notes/conflict.md",
        title: "已废弃草稿：玄铁断剑与血月",
        snippet: "【冲突】玄铁断剑在血月夜彻底崩碎，林尘失去了剑。",
        relevance: 0.99,
      },
      {
        type: "recent_chapter",
        path: "wiki/chapters/chapter-002.md",
        title: "第二章 客栈投宿",
        snippet: "傍晚天降小雨，商队在城西客栈落脚喝茶。",
        relevance: 0.72,
      },
      {
        type: "vector",
        path: "wiki/chapters/chapter-005.md",
        title: "第五章 血月共鸣",
        snippet: "血月当空，林尘怀中的玄铁断剑发出龙吟般的低鸣，剑脊浮现残月符文。",
        relevance: 0.65,
      },
      {
        type: "canon",
        path: "wiki/world/sword-canon.md",
        title: "设定：玄铁断剑与血月",
        snippet: "林尘持有玄铁断剑，血月夜显现残月符文。",
        relevance: 0.9,
      },
    ]

    const bm25Ordered = rankByBm25(
      "血月夜林尘玄铁断剑残月符文",
      candidates.map((c) => ({ id: c.path, text: `${c.title} ${c.snippet}` })),
    )
    const byPath = new Map(candidates.map((c) => [c.path, c]))
    const bm25Candidates = bm25Ordered.map((r) => byPath.get(r.id)!)

    const usefulnessOrdered = reorderByUsefulness(bm25Candidates, {
      entityHints: ["林尘", "玄铁断剑"],
      hardInjectRefs: new Set(["wiki/world/sword-canon.md"]),
      chapterNumber: 12,
    })
    const finalOrdered = reorderByEntityBoost(usefulnessOrdered, ["林尘", "玄铁断剑"], 0.4)

    // 冲突条目被 usefulnessRerank 否决剔除，已硬注入条目被降权避免重复占槽，真正黄金伏笔稳居 Top-1
    expect(finalOrdered.some((c) => c.path === "wiki/notes/conflict.md")).toBe(false)
    expect(finalOrdered[0]?.path).toBe("wiki/chapters/chapter-005.md")
    expect(finalOrdered.findIndex((c) => c.path === "wiki/chapters/chapter-005.md")).toBeLessThan(
      finalOrdered.findIndex((c) => c.path === "wiki/world/sword-canon.md"),
    )
  })

  it("enrichCandidatesForLocalRerank 覆盖禁用早退、已齐备早退与单条回退嵌入分支", async () => {
    const base = [
      { title: "甲", snippet: "第一条候选" },
      { title: "乙", snippet: "第二条候选", embedding: [0.5, 0.5] },
    ]
    const singleSpy = vi.fn(async () => [0.2, 0.8])

    // 1) 未传 queryEmbedding 或未启用嵌入 → 原样早退
    const skipped = await enrichCandidatesForLocalRerank(base, undefined, { enabled: false, model: "" } as never, 4, singleSpy)
    expect(skipped).toBe(base)
    expect(singleSpy).not.toHaveBeenCalled()

    // 2) 所有候选已具备等长向量 → 早退不重复嵌入
    const ready = [{ title: "丙", snippet: "已有向量", embedding: [1, 0] }]
    const unchanged = await enrichCandidatesForLocalRerank(ready, [1, 0], { enabled: true, model: "bge-m3" } as never, 4, singleSpy)
    expect(unchanged).toBe(ready)
    expect(singleSpy).not.toHaveBeenCalled()

    // 3) 未提供批嵌入回调时回退到逐条 resolveEmbedding，并跳过维度不匹配的向量
    const enriched = await enrichCandidatesForLocalRerank(base, [1, 0], { enabled: true, model: "bge-m3" } as never, 4, singleSpy)
    expect(singleSpy).toHaveBeenCalledTimes(1)
    expect(enriched[0]?.embedding).toEqual([0.2, 0.8])
    expect(enriched[1]?.embedding).toEqual([0.5, 0.5])
  })
})
