import { describe, expect, it } from "vitest"
import {
  assembleScopedChannelACanon,
  extractChapterNumberHint,
  parseChineseOrArabicInt,
  rankScopedCanonDocs,
  rankScopedCanonDocsWithPrf,
} from "./bm25-ranking"

describe("bm25-ranking (Wave 28 branch coverage)", () => {
  it("covers parseChineseOrArabicInt empty, zero, unsafe int, 万 unit, invalid char and zero-value Chinese", () => {
    expect(parseChineseOrArabicInt("")).toBeNull()
    expect(parseChineseOrArabicInt("   ")).toBeNull()
    expect(parseChineseOrArabicInt("0")).toBeNull()
    expect(parseChineseOrArabicInt("99999999999999999999")).toBeNull()
    expect(parseChineseOrArabicInt("二万三千四百五十六")).toBe(23456)
    expect(parseChineseOrArabicInt("一万零五")).toBe(10005)
    expect(parseChineseOrArabicInt("甲乙")).toBeNull()
    expect(parseChineseOrArabicInt("零")).toBeNull()
  })

  it("covers extractChapterNumberHint zero Chinese fallback and English chapter syntax", () => {
    expect(extractChapterNumberHint("第零章 无效序数")).toBeNull()
    expect(extractChapterNumberHint("See chapter 12 for clues")).toBe(12)
    expect(extractChapterNumberHint("Chapter 0 invalid")).toBeNull()
  })

  it("covers rankScopedCanonDocs without project/scopeIsolation, without chapterPrioritization, and without chapter hint", () => {
    const docs = [
      { id: "d1", subject: undefined, text: "青云剑诀破空而出" },
      { id: "d2", subject: "chapter-proj", text: "青云剑诀残卷现世" },
      { id: "d3", subject: "chapter-proj-3", text: "第三章青云剑诀" },
      { id: "d4", subject: "chapter-other-3", text: "青云剑诀外传" },
    ]
    const unisolated = rankScopedCanonDocs("第3章 青云剑诀", docs, {
      project: "proj",
      scopeIsolation: false,
    })
    expect(unisolated).toHaveLength(4)
    expect(unisolated[0]?.id).toBe("d3")

    const noPrior = rankScopedCanonDocs("第3章 青云剑诀", docs, {
      chapterPrioritization: false,
    })
    expect(noPrior).toHaveLength(4)

    const noHint = rankScopedCanonDocs("青云剑诀", docs)
    expect(noHint).toHaveLength(4)
  })

  it("covers rankScopedCanonDocsWithPrf empty scope, zero base hits, single-char avgLen fallback, repeated bigrams, maxExpansionTerms=0, and df/tf tiebreakers", () => {
    // 空结果与项目过滤后为空
    expect(rankScopedCanonDocsWithPrf("青莲", [])).toEqual([])
    expect(
      rankScopedCanonDocsWithPrf(
        "青莲",
        [{ id: "other", subject: "chapter-beta-1", text: "青莲剑气" }],
        { project: "alpha" },
      ),
    ).toEqual([])

    // 零命中跳过 PRF (baseRankMap.size === 0)，且无 project 走 [...docs]
    const zeroRanked = rankScopedCanonDocsWithPrf("完全无关词", [
      { id: "z1", text: "星辰大海" },
      { id: "z2", text: "古刹钟声" },
    ])
    expect(zeroRanked.every((r) => r.score === 0)).toBe(true)

    // 仅单字分段 -> totalLen === 0 触发 buildBigramCorpusStats avgLen || 1
    const singleCharRanked = rankScopedCanonDocsWithPrf("甲", [
      { id: "s1", text: "甲 乙 丙" },
      { id: "s2", text: "丁 戊" },
    ])
    expect(singleCharRanked[0]?.id).toBe("s1")
    expect(singleCharRanked[0]?.score).toBeGreaterThan(0)

    // maxExpansionTerms=0 触发 extractBigramExpansionTerms 早退
    const noExpand = rankScopedCanonDocsWithPrf(
      "剑诀",
      [
        { id: "e1", text: "剑诀 寒霜 寒霜" },
        { id: "e2", text: "寒霜 冰魄" },
      ],
      { maxExpansionTerms: 0 },
    )
    expect(noExpand[0]?.id).toBe("e1")

    // 覆盖 tf.has(tok) 重复 bigram、dfDiff !== 0 与 tfDiff !== 0 排序分支
    const prfDocs = [
      { id: "p1", text: "核心 龙渊 龙渊 凤鸣 玉佩" },
      { id: "p2", text: "核心 龙渊 玄铁" },
      { id: "p3", text: "凤鸣 凤鸣 玉佩 玄铁" },
      { id: "p4", text: "玄铁 寒梅" },
    ]
    const prfRes = rankScopedCanonDocsWithPrf("核心", prfDocs, {
      feedbackTopDocs: 2,
      maxExpansionTerms: 6,
    })
    expect(prfRes.map((r) => r.id).slice(0, 2)).toEqual(["p2", "p1"])
    expect(prfRes.find((r) => r.id === "p3")?.score).toBeGreaterThan(0)

    // 同 dfDiff=0、不同 tfDiff（feedbackTopDocs=1 时所有候选词 feedback df 均为 1）
    const tfTieDocs = [
      { id: "t1", text: "线索 暗影 暗影 孤灯" },
      { id: "t2", text: "暗影 孤灯" },
    ]
    const tfTieRes = rankScopedCanonDocsWithPrf("线索", tfTieDocs, {
      feedbackTopDocs: 1,
      maxExpansionTerms: 2,
    })
    expect(tfTieRes.find((r) => r.id === "t2")?.score).toBeGreaterThan(0)
  })

  it("covers assembleScopedChannelACanon positive, zero, and negative limit options", () => {
    const docs = [
      { id: "a1", subject: "chapter-p-2", text: "灵泉秘境", tier: "protected" },
      { id: "a2", subject: "chapter-p-2", text: "无关设定", tier: "protected" },
      { id: "a3", subject: "chapter-p-1", text: "灵泉往事" },
    ]
    expect(assembleScopedChannelACanon("第2章 灵泉", docs, { limit: 1 })).toHaveLength(1)
    expect(assembleScopedChannelACanon("第2章 灵泉", docs, { limit: 0 })).toEqual([])
    expect(assembleScopedChannelACanon("第2章 灵泉", docs, { limit: -1 })).toHaveLength(3)
  })
})
