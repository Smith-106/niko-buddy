// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  extractCandidateEmbedding,
  packMultiHopComplementaryEvidence,
  pickCandidateTrustMeta,
  resolveDecoupledPoolSizes,
  type MultiHopCandidate,
} from "./context-multihop-packer"
import { buildQueryPlan, classifyNovelIntent, decomposeNovelQuery } from "./bm25-ranking"
import { routeNovelQueryTier, shouldTriggerMultiQueryFanout } from "./retrieval-confidence-gate"

describe("W1-1 & W1-2: decoupled pool sizes, multi-hop complementary packer & broad inventory routing", () => {
  it("resolveDecoupledPoolSizes decouples recallPool / rerankTopK / outputLimit for standard and broad queries", () => {
    const std = resolveDecoupledPoolSizes(6)
    expect(std).toEqual({ recallPool: 24, rerankTopK: 16, outputLimit: 6 })

    const large = resolveDecoupledPoolSizes(20)
    expect(large).toEqual({ recallPool: 80, rerankTopK: 40, outputLimit: 20 })

    const huge = resolveDecoupledPoolSizes(100)
    expect(huge.recallPool).toBeGreaterThanOrEqual(huge.rerankTopK)
    expect(huge.rerankTopK).toBeGreaterThanOrEqual(huge.outputLimit)

    const broad = resolveDecoupledPoolSizes(6, true)
    expect(broad).toEqual({
      recallPool: 36,
      rerankTopK: 24,
      outputLimit: 6,
      maxContextBudgetRatio: 0.35,
    })

    const fallback = resolveDecoupledPoolSizes(0)
    expect(fallback.outputLimit).toBe(6)
    expect(resolveDecoupledPoolSizes(Number.NaN, true).maxContextBudgetRatio).toBe(0.35)
  })

  it("packMultiHopComplementaryEvidence binds complementary partner via IDF coverage, titleLink and cross-chapter diversity", () => {
    const candidates: MultiHopCandidate[] = [
      {
        id: "c1",
        title: "玄铁断剑",
        snippet: "第三章林渊在古塔中拾得玄铁断剑，剑柄刻有「青云宗」秘纹。",
        path: "wiki/items/sword.md",
        chapter: 3,
        entity: "玄铁断剑",
        score: 0.9,
      },
      {
        id: "c2",
        title: "闲谈记录",
        snippet: "街口茶馆人来人往，玄铁断剑只是传闻。",
        path: "wiki/chapters/ch04.md",
        chapter: 4,
        entity: "茶馆",
        score: 0.7,
      },
      {
        id: "c3",
        title: "青云宗",
        snippet: "青云宗禁地封印着血月阵眼，唯有玄铁断剑可解开第十章的密室石门。",
        path: "wiki/orgs/qingyun.md",
        chapter: 10,
        entity: "青云宗",
        score: 0.65,
      },
    ]

    const packed = packMultiHopComplementaryEvidence(candidates, "玄铁断剑 血月阵眼 青云宗 密室", 500)
    expect(packed.leaderIndex).toBe(0)
    expect(packed.partnerIndex).toBe(2)
    expect(packed.items[0]?.role).toBe("leader")
    expect(packed.items[0]?.candidate.id).toBe("c1")
    expect(packed.items[1]?.role).toBe("partner")
    expect(packed.items[1]?.candidate.id).toBe("c3")
    expect(packed.items[2]?.role).toBe("supplement")
    expect(packed.usedChars).toBeLessThanOrEqual(500)
  })

  it("preserves paired CJK quotes/book-titles across sentence terminators and respects tight budgets", () => {
    const quoteDoc: MultiHopCandidate = {
      id: "q1",
      title: "遗嘱",
      snippet: "夜色渐沉。师父低声道：“切记！不可轻信白衣人。”随后递出《青云秘录》。末尾补充无关废话。".repeat(2),
      path: "wiki/chapters/ch05.md",
    }
    const packed = packMultiHopComplementaryEvidence([quoteDoc], "白衣人 青云秘录", 42)
    expect(packed.items).toHaveLength(1)
    expect(packed.items[0]?.text).toContain("“切记！不可轻信白衣人。”")
    expect(packed.usedChars).toBeLessThanOrEqual(42)

    // 极小预算截断单句不返回空，空输入或 0 预算早退
    const singleLong: MultiHopCandidate = {
      id: "long-1",
      title: "长句",
      path: "wiki/chapters/ch2.md",
      snippet: "这是一句超过二十个字符的完整长句用于测试极小预算回退裁剪逻辑。",
    }
    const tiny = packMultiHopComplementaryEvidence([singleLong], "完整长句", 5)
    expect(tiny.items[0]?.text.length).toBe(5)
    expect(packMultiHopComplementaryEvidence([], "q", 100).items).toEqual([])
    expect(packMultiHopComplementaryEvidence([quoteDoc], "q", 0).items).toEqual([])
  })

  it("coalesces overlapping same-path segments via coordinate priority and bounded 12-char suffix fallback", () => {
    // 1. 坐标重叠优先合并
    const coordDocs: MultiHopCandidate[] = [
      { id: "a", title: "ch1", path: "wiki/chapters/ch1.md", snippet: "ABCDEFGHIJ", charStart: 0, charEnd: 10 },
      { id: "b", title: "ch1", path: "wiki/chapters/ch1.md", snippet: "GHIJKLMNO", charStart: 6, charEnd: 15 },
      { id: "c", title: "ch1", path: "wiki/chapters/ch1.md", snippet: "GHI", charStart: 6, charEnd: 9 },
    ]
    const coordPacked = packMultiHopComplementaryEvidence(coordDocs, "ABCDEFGHIJKLMNO", 200)
    expect(coordPacked.items).toHaveLength(1)
    expect(coordPacked.items[0]?.text).toBe("ABCDEFGHIJKLMNO")

    // 2. 无坐标回退：>= 12 字重叠去重，< 12 字重复招式不误裁剪
    const shared14 = "玄铁重剑横扫千军破开阵门"
    const suffixDocs: MultiHopCandidate[] = [
      { id: "s1", title: "ch2", path: "wiki/chapters/ch2.md", snippet: `前情提要：${shared14}` },
      { id: "s2", title: "ch2", path: "wiki/chapters/ch2.md", snippet: `${shared14}，随后尘埃落定。` },
    ]
    const suffixPacked = packMultiHopComplementaryEvidence(suffixDocs, "玄铁重剑 尘埃落定", 200)
    expect(suffixPacked.items).toHaveLength(1)
    expect(suffixPacked.items[0]?.text).toBe(`前情提要：${shared14}，随后尘埃落定。`)

    const shortRepeatDocs: MultiHopCandidate[] = [
      { id: "r1", title: "ch3", path: "wiki/chapters/ch3.md", snippet: "第一招：破空斩！" },
      { id: "r2", title: "ch3", path: "wiki/chapters/ch3.md", snippet: "破空斩！连斩三剑。" },
    ]
    const shortPacked = packMultiHopComplementaryEvidence(shortRepeatDocs, "破空斩", 200)
    expect(shortPacked.items).toHaveLength(1)
    expect(shortPacked.items[0]?.text).toContain("第一招：破空斩！")
    expect(shortPacked.items[0]?.text).toContain("破空斩！连斩三剑。")

    // 超过 12 条输入强制截断至 12 条内
    const many = Array.from({ length: 16 }, (_, i) => ({
      id: `m-${i}`,
      title: `条目${i}`,
      path: `wiki/e/${i}.md`,
      snippet: `关于条目${i}的设定细节。\n换行继续。`,
    }))
    const manyPacked = packMultiHopComplementaryEvidence(many, "条目0 条目15", 10_000)
    expect(manyPacked.items.length).toBeLessThanOrEqual(12)

    // 同路径合并空左/空右段 + 空白候选跳过 + 循环中预算耗尽提前终止
    const edgeDocs: MultiHopCandidate[] = [
      { id: "e1", title: "空左", path: "wiki/edge/a.md", snippet: "" },
      { id: "e2", title: "非空右", path: "wiki/edge/a.md", snippet: "第一句测试内容。" },
      { id: "e3", title: "空右", path: "wiki/edge/a.md", snippet: "" },
      { id: "e4", title: "纯空白", path: "wiki/edge/b.md", snippet: "   \n  " },
      { id: "e5", title: "第三条", path: "wiki/edge/c.md", snippet: "第二句补充内容用于耗尽预算。" },
    ]
    const edgePacked = packMultiHopComplementaryEvidence(edgeDocs, "测试 补充", 100)
    expect(edgePacked.items.length).toBe(2)
    const tightPacked = packMultiHopComplementaryEvidence(edgeDocs, "测试 补充", 8)
    expect(tightPacked.usedChars).toBeLessThanOrEqual(8)
  })

  it("covers migrated pickCandidateTrustMeta & extractCandidateEmbedding helpers", () => {
    expect(pickCandidateTrustMeta(null)).toEqual({})
    expect(pickCandidateTrustMeta({ license: "CC0-1.0", adrScore: 0.9 })).toEqual({
      license: "CC0-1.0",
      adrScore: 0.9,
    })
    expect(pickCandidateTrustMeta({ meta: { license: "  ", adrScore: Number.NaN } })).toEqual({
      invalidTrustMeta: true,
    })
    expect(extractCandidateEmbedding(null)).toBeUndefined()
    expect(extractCandidateEmbedding({ embedding: [] })).toBeUndefined()
    expect(extractCandidateEmbedding({ embedding: [1, Number.NaN] })).toBeUndefined()
    expect(extractCandidateEmbedding({ embedding: [0.1, 0.2] })).toEqual([0.1, 0.2])
  })

  it("routes strict broad inventory queries to broad_inventory / broad tier without affecting ordinary queries", () => {
    expect(classifyNovelIntent(decomposeNovelQuery("列出所有未回收伏笔"))).toBe("broad_inventory")
    expect(classifyNovelIntent(decomposeNovelQuery("盘点全部登场人物"))).toBe("broad_inventory")
    expect(classifyNovelIntent(decomposeNovelQuery("林渊在第三章说了什么"))).not.toBe("broad_inventory")

    const broadPlan = buildQueryPlan("列出所有未回收伏笔")
    expect(broadPlan.intent).toBe("broad_inventory")
    expect(broadPlan.tier).toBe("broad")
    expect(broadPlan.route).toEqual({
      keyword: true,
      vector: true,
      canon: true,
      graph: true,
      recentChapters: true,
    })

    expect(routeNovelQueryTier("一共有多少势力登场").tier).toBe("broad")
    expect(routeNovelQueryTier("林渊的佩剑").tier).toBe("default")

    const fanout = shouldTriggerMultiQueryFanout({ query: "列出所有未回收伏笔" })
    expect(fanout.tier).toBe("broad")
    expect(fanout.shouldFanout).toBe(true)
    expect(fanout.reason).toBe("broad_inventory_fanout")
  })
})
