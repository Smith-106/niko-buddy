import { describe, expect, it } from "vitest"
import {
  bigramJaccardSimilarity,
  extractProjectNameFromPath,
  filterCanonDocsByPovMask,
  isCrossGenreAtmosphereMismatch,
  measureSeedBundleGenreSeparability,
  parseDoesNotKnowFromPovText,
  rankCanonMarkdownFallback,
  rerankCanonHitsScoped,
  retrieveCraftRules,
} from "./canon-scope-policy"

describe("canon-scope-policy (Wave 28 branch coverage)", () => {
  it("covers extractProjectNameFromPath bare name and trailing whitespace segment", () => {
    expect(extractProjectNameFromPath("十日终焉")).toBe("十日终焉")
    expect(extractProjectNameFromPath("novels/   ")).toBeUndefined()
    expect(extractProjectNameFromPath("   ")).toBeUndefined()
  })

  it("covers parseDoesNotKnowFromPovText empty/blank guard", () => {
    expect(parseDoesNotKnowFromPovText("")).toEqual([])
    expect(parseDoesNotKnowFromPovText("   \n\t  ")).toEqual([])
  })

  it("covers filterCanonDocsByPovMask docId fallback chain and empty combined text", () => {
    const res = filterCanonDocsByPovMask(
      [
        { ref: "ref-1", knownBy: ["苏璃"] },
        { title: "title-2", knownBy: ["苏璃"] },
        { subject: "subj-3", knownBy: ["苏璃"] },
        { knownBy: ["苏璃"] },
        { id: "empty-doc" },
      ],
      { povCharacter: "林渊", forbiddenFacts: ["密室机关"] },
    )
    expect(res.blockedIds).toEqual(["ref-1", "title-2", "subj-3", "unknown"])
    expect(res.blockedCount).toBe(4)
    expect(res.allowed.map((d) => d.id)).toEqual(["empty-doc"])
  })

  it("covers retrieveCraftRules blank query, default limit, and exact rule.id / packId matches", () => {
    expect(retrieveCraftRules("   ")).toEqual([])

    const byId = retrieveCraftRules("craft.thrill-density")
    expect(byId[0]?.id).toBe("craft.thrill-density")

    const byPack = retrieveCraftRules("craft.mckee-ghost-wound")
    expect(byPack[0]?.id).toBe("craft.ghost-unrevealed")

    const defaultLimited = retrieveCraftRules("爽点 钩子 伏笔 节奏 细节 转场 结局 麦基 开篇")
    expect(defaultLimited.length).toBeLessThanOrEqual(6)
    expect(defaultLimited.length).toBeGreaterThan(0)
  })

  it("covers bigramJaccardSimilarity empty sets and isCrossGenreAtmosphereMismatch undefined inputs", () => {
    expect(bigramJaccardSimilarity(new Set(), new Set(["ab"]))).toBe(0)
    expect(bigramJaccardSimilarity(new Set(["ab"]), new Set())).toBe(0)
    expect(isCrossGenreAtmosphereMismatch(undefined, "玄幻")).toBe(false)
    expect(isCrossGenreAtmosphereMismatch("玄幻", undefined)).toBe(false)
  })

  it("covers measureSeedBundleGenreSeparability cross=0 with intra>0, cross=0 with intra=0, and ratio<=1", () => {
    // cross === 0 且 intra > 0 -> ratio = 1.5
    const perfectDisjoint = measureSeedBundleGenreSeparability([
      { genre: "玄幻", text: "青莲剑诀破虚空" },
      { genre: "玄幻", text: "青莲剑诀斩星河" },
      { genre: "科幻", text: "量子引擎跃迁矩阵" },
      { genre: "科幻", text: "量子引擎轨道跃迁" },
    ])
    expect(perfectDisjoint.available).toBe(true)
    expect(perfectDisjoint.crossGenreHumanJaccard).toBe(0)
    expect(perfectDisjoint.separabilityRatio).toBe(1.5)
    expect(perfectDisjoint.score).toBe(1)

    // cross === 0 且 intra === 0 -> ratio = 0, 命中 ratio <= 1.0 分支
    const allDisjoint = measureSeedBundleGenreSeparability([
      { genre: "a", text: "甲乙丙丁" },
      { genre: "a", text: "戊己庚辛" },
      { genre: "b", text: "子丑寅卯" },
      { genre: "b", text: "辰巳午未" },
    ])
    expect(allDisjoint.available).toBe(true)
    expect(allDisjoint.separabilityRatio).toBe(0)
    expect(allDisjoint.score).toBe(0)

    // cross > intra > 0 -> 0 < ratio <= 1.0
    const inverted = measureSeedBundleGenreSeparability([
      { genre: "x", text: "星海远征铁舰" },
      { genre: "x", text: "幽暗古堡晚钟" },
      { genre: "y", text: "星海远征铁舰" },
      { genre: "y", text: "幽暗古堡晚钟" },
    ])
    expect(inverted.available).toBe(true)
    expect(inverted.separabilityRatio).toBeLessThanOrEqual(1)
    expect(inverted.score).toBe(0)
  })

  it("covers rerankCanonHitsScoped without project, non-finite score, and equal-score tiebreaker", () => {
    const hits = [
      { id: "first", score: Number.NaN },
      { id: "second", score: 0 },
      { id: "third", score: 0.8 },
    ]
    const ranked = rerankCanonHitsScoped("普通查询", hits)
    expect(ranked.map((h) => h.id)).toEqual(["third", "first", "second"])
  })

  it("covers rankCanonMarkdownFallback blank content, heading without chapter, no-project subjects, duplicate snippet dedupe, and zero-hit fallback", () => {
    expect(rankCanonMarkdownFallback("灵脉", "   \n  ", "wiki/canon.md")).toEqual([])

    // 标题不含章号 + 无 project (chapter-1 与 undefined subject) + 重复 3 行窗口去重
    const repeatedMd = [
      "## 世界观总则",
      "灵泉永不枯竭",
      "灵泉永不枯竭",
      "灵泉永不枯竭",
      "灵泉永不枯竭",
      "### 第 2 章 补充",
      "玄铁剑藏于地宫",
    ].join("\n")
    const matched = rankCanonMarkdownFallback("灵泉永不枯竭", repeatedMd, "wiki/canon.md")
    expect(matched.length).toBeGreaterThan(0)
    expect(new Set(matched.map((m) => m.snippet)).size).toBe(matched.length)

    // 无 project 且含章号命中
    const chMatched = rankCanonMarkdownFallback("第2章 玄铁剑", repeatedMd, "wiki/canon.md")
    expect(chMatched[0]?.snippet).toContain("玄铁剑")

    // 零命中安全回退前 500 字符 (relevance = 0.5)
    const fallback = rankCanonMarkdownFallback("zzzz完全不存在", "## 总纲\n山河万里", "wiki/canon.md")
    expect(fallback).toEqual([
      {
        type: "canon",
        path: "wiki/canon.md",
        title: "正史规则",
        snippet: "## 总纲 山河万里",
        relevance: 0.5,
      },
    ])
  })
})
