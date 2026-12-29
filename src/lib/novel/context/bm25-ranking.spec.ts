import { describe, expect, it } from "vitest"
import {
  assembleScopedChannelACanon,
  isCrossChapterContinuityQuery,
  rankByBm25,
  rankScopedCanonDocsWithPrf,
  stripChapterHintForScoring,
  tokenizeForBm25,
} from "./bm25-ranking"

describe("tokenizeForBm25（中文 bigram + ASCII 词元混合切分）", () => {
  it("ASCII 连续串按词元保留并小写化", () => {
    expect(tokenizeForBm25("Hello World 42")).toEqual(["hello", "world", "42"])
  })

  it("中文按字符 bigram 切分，同时收束单字 token（单字查询可命中）", () => {
    expect(tokenizeForBm25("林澈跑了")).toEqual(["林澈", "林", "澈跑", "澈", "跑了", "跑", "了"])
  })

  it("终验 P1：单字 CJK 查询不再恒 0 分——单字 token 与文档单字匹配", () => {
    const docs = [
      { id: "乙", text: "剑 剑 剑 设定" },
      { id: "甲", text: "剑 设定" },
    ]
    const ranked = rankByBm25("剑", docs)
    // 乙词频高 → 真实 BM25 区分（不再依赖输入序巧合）
    expect(ranked[0]!.id).toBe("乙")
    expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score)
    // 输入序反转同样成立
    const reversed = rankByBm25("剑", [...docs].reverse())
    expect(reversed[0]!.id).toBe("乙")
  })

  it("混合文本：ASCII 词与中文 bigram 共存", () => {
    const tokens = tokenizeForBm25("AI 写作 AI")
    expect(tokens).toContain("ai")
    expect(tokens).toContain("写作")
  })

  it("确定性：同输入两次切分全等", () => {
    const t = "确定性切分 test 123"
    expect(tokenizeForBm25(t)).toEqual(tokenizeForBm25(t))
  })
})

describe("rankByBm25（Okapi BM25，吸收自 inkos retrieval FTS5/BM25 模式）", () => {
  it("含查询词的文档得分高于不含者", () => {
    const docs = [
      { id: "d1", text: "讲述一位刑警追查连环案件的故事" },
      { id: "d2", text: "描写小镇风光与四季变化" },
      { id: "d3", text: "刑警搭档破案，案件背后另有隐情" },
    ]
    const ranked = rankByBm25("刑警 案件", docs)
    const scores = new Map(ranked.map((r) => [r.id, r.score]))
    expect(scores.get("d1")!).toBeGreaterThan(scores.get("d2")!)
    expect(scores.get("d3")!).toBeGreaterThan(scores.get("d2")!)
  })

  it("词频越高得分越高（TF 项生效）", () => {
    const docs = [
      { id: "once", text: "伏笔埋设" },
      { id: "twice", text: "伏笔埋设与伏笔回收" },
    ]
    const ranked = rankByBm25("伏笔", docs)
    const scores = new Map(ranked.map((r) => [r.id, r.score]))
    expect(scores.get("twice")!).toBeGreaterThan(scores.get("once")!)
  })

  it("长文档稀释效应（长度归一 b 参数生效）：短文档命中得分更高", () => {
    const docs = [
      { id: "short", text: "刑警办案" },
      {
        id: "long",
        text:
          "刑警办案" + "。这是一大段与查询完全无关的填充内容，用来稀释词频与长度归一化的作用，让同样的命中词出现在更长的文档里。",
      },
    ]
    const ranked = rankByBm25("刑警", docs)
    expect(ranked[0].id).toBe("short")
  })

  it("查询为空返回全零分", () => {
    const ranked = rankByBm25("", [{ id: "a", text: "文本" }])
    expect(ranked).toEqual([{ id: "a", score: 0 }])
  })

  it("docs 为空返回空数组；确定性双跑全等", () => {
    expect(rankByBm25("任意", [])).toEqual([])
    const docs = [
      { id: "a", text: "向量检索与全文检索" },
      { id: "b", text: "混合召回策略" },
    ]
    expect(JSON.stringify(rankByBm25("检索", docs))).toBe(
      JSON.stringify(rankByBm25("检索", docs)),
    )
  })
})

describe("decomposeNovelQuery（zero-LLM 查询分解）", () => {
  it("引号字面量提取：四组引号 + 空字面量丢弃", async () => {
    const { decomposeNovelQuery } = await import("./bm25-ranking")
    const d = decomposeNovelQuery("找「青云山」和“星辰剑”还有『九霄诀』以及 \"Lin Che\" 的剧情")
    expect(d.verbatim).toEqual(["青云山", "星辰剑", "九霄诀", "Lin Che"])
    expect(d.rest).not.toContain("青云山")
    // 不成对引号不提取
    const d2 = decomposeNovelQuery("他说了「没说完的话")
    expect(d2.verbatim).toEqual([])
    // 空字面量丢弃但仍裁剪
    const d3 = decomposeNovelQuery("查「」的下落")
    expect(d3.verbatim).toEqual([])
    expect(d3.rest).toContain("的下落")
  })

  it("实体前缀提及 + 别名命中 + 残查询归一", async () => {
    const { decomposeNovelQuery } = await import("./bm25-ranking")
    const d = decomposeNovelQuery(
      "character:林澈 在 location:青云山 和 item:星辰剑 做了什么",
      { aliases: new Map([["阿澈", "林澈"]]) },
    )
    expect(d.entityMentions).toContain("character:林澈")
    expect(d.entityMentions).toContain("location:青云山")
    expect(d.entityMentions).toContain("item:星辰剑")
    expect(d.facets).toMatchObject({ character: "林澈", location: "青云山", item: "星辰剑" })
    // 别名命中追加 character 实体并裁剪原文
    const d2 = decomposeNovelQuery("阿澈去了哪里", { aliases: new Map([["阿澈", "林澈"]]) })
    expect(d2.entityMentions).toContain("character:林澈")
    expect(d2.facets.character).toBe("林澈")
    expect(d2.rest).not.toContain("阿澈")
    // 空别名不命中；无实体时 facets 为空、rest 即原查询
    const d3 = decomposeNovelQuery("今晚月色真美")
    expect(d3.entityMentions).toEqual([])
    expect(d3.facets).toEqual({})
    expect(d3.rest).toBe("今晚月色真美")
    expect(d3.original).toBe("今晚月色真美")
  })

  it("同一分面保留首个 facet，同时通过 matchAll 完整拾取后续同分面提及 (#127.4)", async () => {
    const { decomposeNovelQuery } = await import("./bm25-ranking")
    const d = decomposeNovelQuery("character:林澈 与 character:沈鸢 的对手戏")
    expect(d.facets.character).toBe("林澈")
    expect(d.entityMentions).toEqual(["character:林澈", "character:沈鸢"])
  })
})

describe("classifyNovelIntent（确定性意图路由）", () => {
  it("五类意图全覆盖", async () => {
    const { decomposeNovelQuery, classifyNovelIntent } = await import("./bm25-ranking")
    expect(classifyNovelIntent(decomposeNovelQuery("找「青云山」在哪一章"))).toBe("verbatim_lookup")
    expect(classifyNovelIntent(decomposeNovelQuery("character:林澈 现在知道什么"))).toBe("entity_fact")
    expect(classifyNovelIntent(decomposeNovelQuery("林澈后来去了哪里"))).toBe("continuity_check")
    expect(classifyNovelIntent(decomposeNovelQuery("这段文风如何"))).toBe("style_lookup")
    expect(classifyNovelIntent(decomposeNovelQuery("今晚月色真美"))).toBe("scene_search")
  })
})

describe("buildQueryPlan（意图剪枝 + verbatim 闸门）", () => {
  it("五类意图路由剪枝各不相同", async () => {
    const { buildQueryPlan } = await import("./bm25-ranking")
    const verbatim = buildQueryPlan("找「青云山」在哪一章")
    expect(verbatim.intent).toBe("verbatim_lookup")
    expect(verbatim.route).toEqual({ keyword: true, vector: false, canon: true, graph: false, recentChapters: true })
    const entity = buildQueryPlan("character:林澈 现在知道什么")
    expect(entity.intent).toBe("entity_fact")
    expect(entity.route.graph).toBe(true)
    expect(entity.route.recentChapters).toBe(false)
    const continuity = buildQueryPlan("林澈后来去了哪里")
    expect(continuity.intent).toBe("continuity_check")
    expect(continuity.route.recentChapters).toBe(true)
    const style = buildQueryPlan("这段文风如何")
    expect(style.intent).toBe("style_lookup")
    expect(style.route).toEqual({ keyword: true, vector: false, canon: false, graph: false, recentChapters: false })
    const scene = buildQueryPlan("今晚月色真美")
    expect(scene.intent).toBe("scene_search")
    expect(scene.route).toEqual({ keyword: true, vector: true, canon: true, graph: true, recentChapters: true })
  })

  it("verbatim 闸门：全命中 pass / 部分命中 / 无 corpus 不 gate", async () => {
    const { buildQueryPlan } = await import("./bm25-ranking")
    const titles = new Set(["第一章 青云山之战", "第二章 星辰剑出鞘"])
    const allHit = buildQueryPlan("找「青云山」和「星辰剑」", titles)
    expect(allHit.verbatimGate).toEqual({ pass: true, hits: ["青云山", "星辰剑"], missed: [] })
    const partial = buildQueryPlan("找「青云山」和「九霄诀」", titles)
    expect(partial.verbatimGate.pass).toBe(false)
    expect(partial.verbatimGate.hits).toEqual(["青云山"])
    expect(partial.verbatimGate.missed).toEqual(["九霄诀"])
    const noCorpus = buildQueryPlan("找「青云山」", undefined)
    expect(noCorpus.verbatimGate).toEqual({ pass: false, hits: [], missed: [] })
  })
})

describe("decomposeNovelQuery 覆盖补齐第二轮（85/174/182）", () => {
  it("rankByBm25：查询词全局缺失时全零分", async () => {
    const { rankByBm25 } = await import("./bm25-ranking")
    const ranked = rankByBm25("xyzzyqq", [{ id: "a", text: "完全无关的文本内容" }])
    expect(ranked).toHaveLength(1)
    expect(ranked[0]).toMatchObject({ id: "a", score: 0 })
  })

  it("同分面前缀二次命中：分面只保留首个（facets 已占用分支）", async () => {
    const { decomposeNovelQuery } = await import("./bm25-ranking")
    const d = decomposeNovelQuery(`character:AB${"，".repeat(30)}character:CD`)
    expect(d.entityMentions).toEqual(["character:AB", "character:CD"])
    expect(d.facets.character).toBe("AB")
  })

  it("别名命中时分面已被前缀占用则不再覆盖", async () => {
    const { decomposeNovelQuery } = await import("./bm25-ranking")
    const d = decomposeNovelQuery("character:林澈，派阿澈出门", {
      aliases: new Map([["阿澈", "林澈"]]),
    })
    expect(d.entityMentions).toEqual(["character:林澈", "character:林澈"])
    expect(d.facets.character).toBe("林澈")
  })

  it("MOD-06-ts：buildQueryPlan 消费三级零成本查询路由与双层关键词", async () => {
    const { buildQueryPlan } = await import("./bm25-ranking")
    const skipPlan = buildQueryPlan("你好")
    expect(skipPlan.tier).toBe("skip")
    expect(skipPlan.route).toEqual({
      keyword: false,
      vector: false,
      canon: false,
      graph: false,
      recentChapters: false,
    })

    const llmPlan = buildQueryPlan("为什么林澈和沈鸢的关系网在第8章发生变化？")
    expect(llmPlan.tier).toBe("llm")
    expect(llmPlan.dualLevel?.ll_keywords).toContain("第8章")
    expect(llmPlan.dualLevel?.hl_keywords).toContain("为什么")
  })
})

describe("A-02: 标点切分与作用域隔离排序 (rankScopedCanonDocs)", () => {
  it("tokenizeForBm25 按标点/空白分段且不产出污染 bigram", async () => {
    const { tokenizeForBm25 } = await import("./bm25-ranking")
    const toks = tokenizeForBm25("林澈，持剑！")
    expect(toks).toContain("林澈")
    expect(toks).toContain("持剑")
    expect(toks).not.toContain("，")
    expect(toks).not.toContain("！")
    expect(toks).not.toContain("澈，")
    expect(toks).not.toContain("，持")
  })

  it("parseChineseOrArabicInt & extractChapterNumberHint 正确解析章节号且不误匹配第X轮", async () => {
    const { parseChineseOrArabicInt, extractChapterNumberHint } = await import("./bm25-ranking")
    expect(parseChineseOrArabicInt("2")).toBe(2)
    expect(parseChineseOrArabicInt("十二")).toBe(12)
    expect(parseChineseOrArabicInt("二十")).toBe(20)
    expect(parseChineseOrArabicInt("一百零三")).toBe(103)
    expect(parseChineseOrArabicInt("一百三十一")).toBe(131)
    expect(extractChapterNumberHint("写第二章投票环节")).toBe(2)
    expect(extractChapterNumberHint("十日终焉·第一百三十一章：戒指内侧刻字")).toBe(131)
    expect(extractChapterNumberHint("chapter-8人-6")).toBe(6)
    expect(extractChapterNumberHint("第三轮投票结果与候选人现状盘点")).toBeNull()
  })

  it("isSubjectInProjectScope 与 rankScopedCanonDocs 过滤跨书毒块并优先命中对应章节", async () => {
    const { isSubjectInProjectScope, rankScopedCanonDocs } = await import("./bm25-ranking")
    expect(isSubjectInProjectScope("chapter-8人-2", "8人")).toBe(true)
    expect(isSubjectInProjectScope("chapter-十日终焉-1", "8人")).toBe(false)
    expect(isSubjectInProjectScope("general-note", "8人")).toBe(true)

    const ranked = rankScopedCanonDocs(
      "写第二章投票线索",
      [
        { id: "crossbook", subject: "chapter-other-2", text: "写第二章投票线索 完全一致高分" },
        { id: "ch5", subject: "chapter-8人-5", text: "投票线索在第五章" },
        { id: "ch2", subject: "chapter-8人-2", text: "候选人平板资料记录" },
      ],
      { project: "8人", scopeIsolation: true, chapterPrioritization: true },
    )
    // W15 (R4-A03): 默认 includeZeroScoreSameChapter=false，零分同章 ch2 不越过正分 ch5
    expect(ranked.map((r) => r.id)).toEqual(["ch5", "ch2"])

    // 正分同章仍优先于正分他章
    const positiveSameChapter = rankScopedCanonDocs(
      "写第二章投票线索",
      [
        { id: "crossbook", subject: "chapter-other-2", text: "写第二章投票线索 完全一致高分" },
        { id: "ch5", subject: "chapter-8人-5", text: "投票线索在第五章" },
        { id: "ch2-hit", subject: "chapter-8人-2", text: "第二章投票线索记录" },
      ],
      { project: "8人", scopeIsolation: true, chapterPrioritization: true },
    )
    expect(positiveSameChapter.map((r) => r.id)).toEqual(["ch2-hit", "ch5"])

    // 显式 includeZeroScoreSameChapter=true 保留结构性同章置顶语义
    const withZeroBoost = rankScopedCanonDocs(
      "写第二章投票线索",
      [
        { id: "crossbook", subject: "chapter-other-2", text: "写第二章投票线索 完全一致高分" },
        { id: "ch5", subject: "chapter-8人-5", text: "投票线索在第五章" },
        { id: "ch2", subject: "chapter-8人-2", text: "候选人平板资料记录" },
      ],
      { project: "8人", scopeIsolation: true, chapterPrioritization: true, includeZeroScoreSameChapter: true },
    )
    expect(withZeroBoost.map((r) => r.id)).toEqual(["ch2", "ch5"])
  })

  it("R5-A01: stripChapterHintForScoring 与 isCrossChapterContinuityQuery 识别跨章伏笔但排除日常物名误触发", () => {
    expect(stripChapterHintForScoring("第3章 苏家债务核对")).toBe("苏家债务核对")
    expect(stripChapterHintForScoring("（chapter-6）投票规则")).toBe("投票规则")
    expect(stripChapterHintForScoring("第5章")).toBe("第5章")

    expect(isCrossChapterContinuityQuery("第五章戒指密钥伏笔回收进度核查")).toBe(true)
    expect(isCrossChapterContinuityQuery("前文回顾：姐姐下落线索")).toBe(true)
    // "回收绳" 等含"回收"二字的普通日常物体不能误判为跨章连续性查询
    expect(isCrossChapterContinuityQuery("第3章 回收绳 长度确认")).toBe(false)
  })

  it("R5-A01: rankScopedCanonDocsWithPrf 通过 bigram/ASCII 1-hop PRF 提升二跳关联，且禁止单字伪桥接", () => {
    const docs = [
      { id: "bridge", subject: "chapter-8人-2", text: "助学金 账本 记录 四万八 凭证 是 不" },
      { id: "target", subject: "chapter-8人-2", text: "四万八 凭证 由 校务处 转入" },
      { id: "noise", subject: "chapter-8人-5", text: "今 日 是 非 之 事 不 再 提" },
    ]
    const ranked = rankScopedCanonDocsWithPrf("第2章 助学金", docs, {
      project: "8人",
      scopeIsolation: true,
      chapterPrioritization: true,
    })
    // target 通过 "四万八/凭证" 2-hop bigram 扩展进入 top-2，noise 虽与 bridge 共现单字 "是/不" 但不触发伪桥接
    expect(ranked.slice(0, 2).map((r) => r.id)).toEqual(["bridge", "target"])
    const noiseEntry = ranked.find((r) => r.id === "noise")
    expect(noiseEntry?.score).toBe(0)
  })

  it("R5-A01: assembleScopedChannelACanon 在 hardInjectProtected=true 时注入同章零分 protected 设定并兼顾跨章伏笔", () => {
    const docs = [
      { id: "same-hit", subject: "chapter-8人-6", tier: "normal", text: "投票流程说明" },
      { id: "same-prot-zero", subject: "chapter-8人-6", tier: "protected", text: "净土计划已经终止，所有候选人获得释放" },
      { id: "other-ch", subject: "chapter-8人-4", tier: "protected", text: "第四章 戒指 密钥" },
    ]
    const assembled = assembleScopedChannelACanon("第6章 投票", docs, {
      project: "8人",
      hardInjectProtected: true,
    })
    expect(assembled.map((r) => r.id)).toEqual(["same-hit", "same-prot-zero", "other-ch"])

    // 跨章伏笔回顾查询不应被当章零分 protected 强行压制跨章正得分命中
    const crossQuery = assembleScopedChannelACanon("第6章 戒指 伏笔回收进度核查", docs, {
      project: "8人",
      hardInjectProtected: true,
    })
    expect(crossQuery[0]!.id).toBe("other-ch")
  })

  it("R6-A06: PRF 剔除 hapax bigram 并按语料 IDF 优先保留稀有实体词，避免低码位常见词挤占 16 词槽位", () => {
    const asciiFillers =
      "aa bb cc dd ee ff gg hh ii jj kk ll mm nn oo pp qq rr ss tt"
    const hapaxDocs = [
      { id: "fb", subject: "chapter-8人-1", text: `钟声 ${asciiFillers} 齐夏` },
      { id: "target", subject: "chapter-8人-1", text: "齐夏" },
    ]
    const hapaxFiltered = rankScopedCanonDocsWithPrf("第1章 钟声", hapaxDocs, {
      project: "8人",
      scopeIsolation: true,
      chapterPrioritization: true,
    })
    expect(hapaxFiltered.find((r) => r.id === "target")?.score).toBeGreaterThan(0)

    const idfDocs = [
      { id: "fb", subject: "chapter-8人-1", text: `钟声 ${asciiFillers} 齐夏` },
      { id: "target", subject: "chapter-8人-1", text: "齐夏" },
      { id: "common-a", subject: "chapter-8人-2", text: asciiFillers },
      { id: "common-b", subject: "chapter-8人-3", text: asciiFillers },
    ]
    const idfPrioritized = rankScopedCanonDocsWithPrf("第1章 钟声", idfDocs, {
      project: "8人",
      scopeIsolation: true,
      chapterPrioritization: true,
    })
    expect(idfPrioritized.find((r) => r.id === "target")?.score).toBeGreaterThan(0)
  })

  it("Wave 8D-5B: parseChineseOrArabicInt handles 万 / invalid / empty / zero and rankScopedCanonDocsWithPrf handles empty/short-token docs", async () => {
    const { parseChineseOrArabicInt } = await import("./bm25-ranking")
    expect(parseChineseOrArabicInt("一万二")).toBe(10002)
    expect(parseChineseOrArabicInt("两万三千")).toBe(23000)
    expect(parseChineseOrArabicInt("甲乙")).toBeNull()
    expect(parseChineseOrArabicInt("")).toBeNull()
    expect(parseChineseOrArabicInt("0")).toBeNull()

    // Docs with only single-char tokens so bigram PRF yields zero 2-char terms (rankByBigramOnlyBm25 early return)
    const singleCharRanked = rankScopedCanonDocsWithPrf(
      "a",
      [
        { id: "d1", subject: "chapter-8人-1", text: "a b c" },
        { id: "d2", subject: "chapter-8人-2", text: "x y z" },
      ],
      { project: "8人", scopeIsolation: true, chapterPrioritization: true },
    )
    expect(singleCharRanked).toHaveLength(2)

    // 覆盖 assembleScopedChannelACanon 的 restZero + crossPositive + limit 截断分支及 PRF 空数组早退
    expect(rankScopedCanonDocsWithPrf("第1章 钟声", [], { project: "8人" })).toEqual([])
    const limited = assembleScopedChannelACanon(
      "第2章 助学金",
      [
        { id: "zero-other", subject: "chapter-8人-5", text: "无关正文内容" },
        { id: "cross-pos", subject: "chapter-8人-4", text: "助学金 流水" },
        { id: "same-prot", subject: "chapter-8人-2", text: "固定背景设定", tier: "protected" },
        { id: "same-pos", subject: "chapter-8人-2", text: "助学金 核对" },
      ],
      { project: "8人", hardInjectProtected: true, limit: 3 },
    )
    expect(limited.map((r) => r.id)).toEqual(["same-pos", "same-prot", "cross-pos"])

    const zeroBoostPrf = rankScopedCanonDocsWithPrf(
      "第2章 助学金",
      [
        { id: "other", subject: "chapter-8人-5", text: "助学金 核对" },
        { id: "same-zero", subject: "chapter-8人-2", text: "无关描述" },
      ],
      { project: "8人", includeZeroScoreSameChapter: true, prfWeight: 0 },
    )
    expect(zeroBoostPrf[0]?.id).toBe("same-zero")
  })

  it("#127.4: decomposeNovelQuery 使用 matchAll 不跳过第二个实体前缀、别名按长度降序、BM25 过滤单字虚词", async () => {
    const { decomposeNovelQuery } = await import("./bm25-ranking")
    const multi = decomposeNovelQuery("character:林逸 和 character:苏璃 在 location:青云宗")
    expect(multi.entityMentions).toEqual(
      expect.arrayContaining(["character:林逸", "character:苏璃", "location:青云宗"]),
    )

    const aliases = new Map<string, string>([
      ["青云", "青云子"],
      ["青云宗掌门", "玄天真人"],
    ])
    const aliasDec = decomposeNovelQuery("青云宗掌门亲自出面", { aliases })
    expect(aliasDec.entityMentions).toContain("character:玄天真人")
    expect(aliasDec.entityMentions).not.toContain("character:青云子")

    // 高频单字虚词「的/了/在」不应让仅含虚词的文档反超含实词的文档
    const ranked = rankByBm25("林逸的佩剑", [
      { id: "noise", text: "的的的了了在在是和与" },
      { id: "hit", text: "林逸拔出佩剑迎敌" },
    ])
    expect(ranked[0]?.id).toBe("hit")
    expect(ranked[1]?.score).toBe(0)
  })
})
