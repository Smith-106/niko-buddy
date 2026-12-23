import { describe, expect, it } from "vitest"
import {
  DEFAULT_CONFIDENCE_RERANK_TAU,
  DEFAULT_MULTI_QUERY_FANOUT_TAU,
  buildGraphTruncationState,
  formatGraphTruncationNotice,
  routeNovelQueryTier,
  shouldTriggerConfidenceRerank,
  shouldTriggerMultiQueryFanout,
  splitDualLevelKeywords,
} from "./retrieval-confidence-gate"

describe("retrieval-confidence-gate (MOD-06-ts)", () => {
  it("routeNovelQueryTier 实现 skip / llm / default 三级零成本路由", () => {
    expect(routeNovelQueryTier("").tier).toBe("skip")
    expect(routeNovelQueryTier("   ...！？ ").tier).toBe("skip")
    expect(routeNovelQueryTier("你好").tier).toBe("skip")
    expect(routeNovelQueryTier("ok").tier).toBe("skip")

    expect(routeNovelQueryTier("为什么林澈和沈鸢的关系网会在第12章发生转变？").tier).toBe("llm")
    expect(routeNovelQueryTier("梳理全书伏笔因果脉络与主题演进").tier).toBe("llm")

    expect(routeNovelQueryTier("「青云山」第3章").tier).toBe("default")
    expect(routeNovelQueryTier("character:林澈 佩剑").tier).toBe("default")
  })

  it("splitDualLevelKeywords 区分 ll_keywords（具体实体/事件）与 hl_keywords（跨章主题/因果）", () => {
    const hybrid = splitDualLevelKeywords("character:林澈 与「轩辕剑」在第5章的伏笔因果与背叛")
    expect(hybrid.ll_keywords).toContain("林澈")
    expect(hybrid.ll_keywords).toContain("轩辕剑")
    expect(hybrid.ll_keywords).toContain("第5章")
    expect(hybrid.hl_keywords).toContain("伏笔")
    expect(hybrid.hl_keywords).toContain("因果")
    expect(hybrid.hl_keywords).toContain("背叛")
    expect(hybrid.recommendedMode).toBe("hybrid")

    const localOnly = splitDualLevelKeywords("「青云山」 断水剑", {
      aliases: new Map([["断水剑", "轩辕剑"]]),
    })
    expect(localOnly.ll_keywords).toEqual(["青云山", "轩辕剑"])
    expect(localOnly.hl_keywords).toEqual([])
    expect(localOnly.recommendedMode).toBe("local")

    const globalOnly = splitDualLevelKeywords("成长弧 主题 因果")
    expect(globalOnly.ll_keywords).toEqual([])
    expect(globalOnly.hl_keywords).toEqual(expect.arrayContaining(["因果", "主题", "成长弧"]))
    expect(globalOnly.recommendedMode).toBe("global")

    expect(splitDualLevelKeywords("   ").recommendedMode).toBe("bypass")
  })

  it("STD-13: 别名替换具备词界保护与长词优先，预编译高层规则保持英文词界精确匹配", () => {
    const aliasBoundary = splitDualLevelKeywords("Linhai 和 Alina 寻找 Lin 的 foreshadowing", {
      aliases: new Map([
        ["Lin", "林澈"],
        ["Linhai", "林海"],
      ]),
    })
    // "Lin" 不得误匹配 "Alina"，"Linhai" 优先命中 "林海" 后独立 "Lin" 命中 "林澈"
    expect(aliasBoundary.ll_keywords).toEqual(["林海", "林澈", "Alina", "寻找"])
    // "foreshadowing" 精确命中，不得误匹配 "foreshadow"
    expect(aliasBoundary.hl_keywords).toEqual(["foreshadowing"])
    expect(aliasBoundary.recommendedMode).toBe("hybrid")

    const partialEnglish = splitDualLevelKeywords("search Alina for arc", {
      aliases: new Map([["Lin", "林澈"]]),
    })
    expect(partialEnglish.ll_keywords).toEqual(["search", "Alina", "for"])
    expect(partialEnglish.hl_keywords).toEqual(["arc"])
  })

  it("shouldTriggerConfidenceRerank：top1 - top2 < τ 触发重排，高置信单跳跳过重排", () => {
    expect(DEFAULT_CONFIDENCE_RERANK_TAU).toBe(0.5)
    expect(shouldTriggerConfidenceRerank([{ relevance: 0.9 }]).shouldRerank).toBe(false)

    const highConf = shouldTriggerConfidenceRerank([
      { relevance: 0.92 },
      { relevance: 0.30 },
    ])
    expect(highConf.shouldRerank).toBe(false)
    expect(highConf.margin).toBeCloseTo(0.62, 5)
    expect(highConf.reason).toBe("high_confidence_margin")

    const lowConf = shouldTriggerConfidenceRerank([
      { relevance: 0.68 },
      { relevance: 0.55 },
    ])
    expect(lowConf.shouldRerank).toBe(true)
    expect(lowConf.margin).toBeCloseTo(0.13, 5)
    expect(lowConf.reason).toBe("low_confidence_margin")

    // 无序输入仍按 top1/top2 判定
    const unordered = shouldTriggerConfidenceRerank([0.1, 0.95, 0.2])
    expect(unordered.shouldRerank).toBe(false)
    expect(unordered.top1).toBe(0.95)
    expect(unordered.top2).toBe(0.2)
  })

  it("shouldTriggerMultiQueryFanout：τ = 0.5 控制 multi-query 扇出", () => {
    expect(DEFAULT_MULTI_QUERY_FANOUT_TAU).toBe(0.5)

    const skipRes = shouldTriggerMultiQueryFanout({ query: "谢谢" })
    expect(skipRes.shouldFanout).toBe(false)
    expect(skipRes.tier).toBe("skip")

    const highConfDefault = shouldTriggerMultiQueryFanout({
      query: "林澈 佩剑",
      initialCandidates: [{ relevance: 0.95 }, { relevance: 0.25 }],
    })
    expect(highConfDefault.shouldFanout).toBe(false)
    expect(highConfDefault.maxQueries).toBe(1)
    expect(highConfDefault.reason).toBe("high_confidence_single_hop")

    const lowConfDefault = shouldTriggerMultiQueryFanout({
      query: "林澈 佩剑",
      initialCandidates: [{ relevance: 0.6 }, { relevance: 0.45 }],
    })
    expect(lowConfDefault.shouldFanout).toBe(true)
    expect(lowConfDefault.maxQueries).toBe(3)
    expect(lowConfDefault.reason).toBe("low_confidence_fanout")

    const llmComplex = shouldTriggerMultiQueryFanout({
      query: "为什么林澈会在第8章放弃轩辕剑？",
      initialCandidates: [{ relevance: 0.99 }, { relevance: 0.1 }],
    })
    expect(llmComplex.shouldFanout).toBe(true)
    expect(llmComplex.tier).toBe("llm")
  })

  it("buildGraphTruncationState & formatGraphTruncationNotice 正确格式化图截断声明", () => {
    const clean = buildGraphTruncationState({ originalCount: 6, retainedCount: 6 })
    expect(clean.truncated).toBe(false)
    expect(clean.noticeText).toBe("")
    expect(formatGraphTruncationNotice({ originalCount: 6, retainedCount: 6 })).toBe("")

    const notice = formatGraphTruncationNotice({
      stage: "graph_nodes",
      originalCount: 18,
      retainedCount: 10,
      reason: "top_k_cap",
    })
    expect(notice).toContain("[图检索截断警示]")
    expect(notice).toContain("原始 18 条")
    expect(notice).toContain("保留 10 条")
    expect(notice).toContain("省略 8 条")
    expect(notice).toContain("top_k_cap")

    // 无初始候选 / 单候选高低分 / 非法 tau 边界测试
    expect(
      shouldTriggerMultiQueryFanout({ query: "林澈 佩剑" }).reason,
    ).toBe("unscored_default_fanout")
    expect(
      shouldTriggerMultiQueryFanout({ query: "林澈 佩剑", initialCandidates: [{ relevance: 0.9 }] }).shouldFanout,
    ).toBe(false)
    expect(
      shouldTriggerMultiQueryFanout({ query: "林澈 佩剑", initialCandidates: [{ relevance: 0.2 }] }).shouldFanout,
    ).toBe(true)
    expect(shouldTriggerConfidenceRerank([{ score: 0.9 }, { score: 0.2 }], -1).tau).toBe(0.5)

    // 补充边界分支：非法分数/空候选、双高层主题词与混合高低词 llm 路由、别名空键与标点过滤、显式 truncated=true + 空白 reason、非法 fanout tau/maxQueries
    expect(shouldTriggerConfidenceRerank([Number.NaN, {} as never, { score: Number.POSITIVE_INFINITY }]).top1).toBe(0)
    expect(routeNovelQueryTier("伏笔 主题").tier).toBe("llm")
    expect(routeNovelQueryTier("林澈 沈鸢 成长弧").tier).toBe("llm")
    expect(
      splitDualLevelKeywords("林澈 断水剑 ...！", {
        aliases: new Map([
          ["", "忽略"],
          ["断水剑", ""],
          ["林澈", "林渊"],
        ]),
      }).ll_keywords,
    ).toContain("林渊")
    expect(splitDualLevelKeywords("...！？").recommendedMode).toBe("local")
    expect(
      shouldTriggerMultiQueryFanout({
        query: "林澈 佩剑",
        tau: Number.NaN,
        maxQueries: 0,
        initialCandidates: [{ relevance: 0.9 }, { relevance: 0.2 }],
      }).tau,
    ).toBe(0.5)
    const explicitTrunc = buildGraphTruncationState({
      originalCount: 10,
      retainedCount: 10,
      truncated: true,
      reason: "   ",
    })
    expect(explicitTrunc.truncated).toBe(true)
    expect(explicitTrunc.droppedCount).toBe(1)
    expect(explicitTrunc.reason).toBe("top_k_cap")
  })
})
