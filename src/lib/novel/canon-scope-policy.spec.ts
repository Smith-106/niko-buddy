import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  bigramJaccardSimilarity,
  computeCharBigramSet,
  computeOfflineAtmosphereScore,
  CRAFT_RULE_CATALOG,
  extractProjectNameFromPath,
  filterCanonDocsByPovMask,
  isCrossGenreAtmosphereMismatch,
  measureSeedBundleGenreSeparability,
  parseDoesNotKnowFromPovText,
  rankCanonMarkdownFallback,
  rerankCanonHitsScoped,
  retrieveCraftRules,
  stripCorpusSampleHeader,
} from "./canon-scope-policy"

describe("canon-scope-policy (R5-A01 / R5-A02)", () => {
  it("extractProjectNameFromPath 解析项目名并兼容正反斜杠与空串", () => {
    expect(extractProjectNameFromPath("C:\\novels\\十日终焉\\")).toBe("十日终焉")
    expect(extractProjectNameFromPath("/workspace/8人")).toBe("8人")
    expect(extractProjectNameFromPath("   ")).toBeUndefined()
  })

  it("parseDoesNotKnowFromPovText 与 filterCanonDocsByPovMask 过滤 unknown secrets 与 knownBy 越权项", () => {
    const povText = "【白砚 知道】投票规则\n【白砚 不知道】真相层隐藏界面、山羊头面具；已、短"
    const forbidden = parseDoesNotKnowFromPovText(povText)
    expect(forbidden).toEqual(["真相层隐藏界面", "山羊头面具"])

    const docs = [
      { id: "safe-public", text: "投票规则公开通知", knownBy: ["*"] },
      { id: "secret-leak-text", text: "系统存在名为“真相层隐藏界面”的模块", knownBy: ["白砚"] },
      { id: "secret-wrong-pov", text: "常规档案记录", knownBy: ["苏未晞"] },
    ]
    const filtered = filterCanonDocsByPovMask(docs, {
      povCharacter: "白砚",
      forbiddenFacts: forbidden,
    })
    expect(filtered.allowed.map((d) => d.id)).toEqual(["safe-public"])
    expect(filtered.blockedIds).toEqual(["secret-leak-text", "secret-wrong-pov"])
    expect(filtered.blockedCount).toBe(2)
  })

  it("CRAFT_RULE_CATALOG 包含 14 条 T28 规则且 retrieveCraftRules 精确命中目标技法", () => {
    expect(CRAFT_RULE_CATALOG).toHaveLength(14)
    expect(CRAFT_RULE_CATALOG.find((r) => r.id === "craft.thrill-density")?.dimension).toBe("thrill")
    expect(CRAFT_RULE_CATALOG.find((r) => r.id === "craft.thrill-spacing")?.dimension).toBe("thrill")
    const thrill = retrieveCraftRules("都市悬疑章节的爽点密度与张弛节奏技法参考", { limit: 8 })
    expect(thrill.map((r) => r.id)).toContain("craft.thrill-density")
    expect(thrill.map((r) => r.id)).toContain("craft.tension-relax-alternation")

    const hooks = retrieveCraftRules("开篇钩子与章末钩子的技法范例检索", { limit: 8 })
    expect(hooks.map((r) => r.id)).toContain("craft.opening-hook")
    expect(hooks.map((r) => r.id)).toContain("craft.chapter-end-hook")
  })

  it("stripCorpusSampleHeader 剥离元数据头且 bigramJaccard / isCrossGenreAtmosphereMismatch 行为正确", () => {
    const raw = "# corpus-sample\n# genre: gufeng\n---\n\n沈家祠堂积了薄雪。"
    expect(stripCorpusSampleHeader(raw)).toBe("沈家祠堂积了薄雪。")
    const b1 = computeCharBigramSet(raw)
    const b2 = computeCharBigramSet("沈家祠堂夜雪")
    expect(b1.has("co")).toBe(false)
    expect(bigramJaccardSimilarity(b1, b2)).toBeGreaterThan(0)
    expect(isCrossGenreAtmosphereMismatch("dushi", "gufeng")).toBe(true)
    expect(isCrossGenreAtmosphereMismatch("dushi", "DUSHI")).toBe(false)
    expect(isCrossGenreAtmosphereMismatch("dushi", undefined)).toBe(false)
  })

  it("measureSeedBundleGenreSeparability 对空/单题材语料 fail-closed 返回 null，并在真实 60 条种子语料上通过校准", () => {
    expect(computeOfflineAtmosphereScore([])).toBeNull()
    const singleGenre = measureSeedBundleGenreSeparability([
      { genre: "gufeng", layer: "human", text: "祠堂积雪风声紧" },
      { genre: "gufeng", layer: "human", text: "夜雨孤灯驿站寒" },
    ])
    expect(singleGenre.available).toBe(false)
    expect(singleGenre.score).toBeNull()

    const corpusPath = join(process.cwd(), "src", "lib", "novel", "anti-ai-seeds.generated.json")
    const parsed = JSON.parse(readFileSync(corpusPath, "utf8")) as {
      samples: Array<{ file: string; genre: string; layer: string; text: string }>
    }
    const cal = measureSeedBundleGenreSeparability(parsed.samples)
    expect(cal.available).toBe(true)
    expect(cal.humanSampleCount).toBe(30)
    expect(cal.aiSampleCount).toBe(30)
    expect(cal.separabilityRatio).toBeGreaterThan(1.0)
    expect(cal.score).not.toBeNull()
    expect(cal.score!).toBeGreaterThanOrEqual(0.8)
  })

  it("rerankCanonHitsScoped 与 rankCanonMarkdownFallback 按作用域和段落重排", () => {
    const reranked = rerankCanonHitsScoped(
      "第三章 债务",
      [
        { id: "cross", subject: "chapter-他书-3", chapter: 3, score: 0.9 },
        { id: "other", subject: "chapter-8人-5", chapter: 5, score: 0.8 },
        { id: "same", subject: "chapter-8人-3", chapter: 3, score: 0.7 },
      ],
      { project: "8人" },
    )
    expect(reranked.map((h) => h.id)).toEqual(["same", "other"])

    const mdHits = rankCanonMarkdownFallback(
      "戒指 划痕",
      "无关首段内容。\n\n第4章 白鹭在戒指内侧刻下划痕。\n\n尾段其他设定。",
      "/novels/8人/wiki/canon.md",
      { project: "8人" },
    )
    expect(mdHits).toHaveLength(1)
    expect(mdHits[0]!.path).toBe("/novels/8人/wiki/canon.md")
    expect(mdHits[0]!.snippet).toContain("戒指")
  })

  it("R6-A06: rankCanonMarkdownFallback 在 hardInjectProtected=true 时注入同章零分 [protected] 设定", () => {
    const md = [
      "# 第4章",
      "第4章 门厅投票规则已公开宣布。",
      "",
      "- [protected] 时间循环每五日整点强制重置",
      "",
      "# 第5章",
      "- [protected] 第五章密室钥匙位置不可提前公开",
    ].join("\n")

    const withoutHard = rankCanonMarkdownFallback("第4章 门厅投票规则", md, "/novels/8人/wiki/canon.md", {
      project: "8人",
    })
    expect(withoutHard.some((h) => h.snippet.includes("时间循环每五日"))).toBe(false)

    const withHard = rankCanonMarkdownFallback("第4章 门厅投票规则", md, "/novels/8人/wiki/canon.md", {
      project: "8人",
      hardInjectProtected: true,
    })
    expect(withHard.some((h) => h.snippet.includes("门厅投票规则"))).toBe(true)
    expect(withHard.some((h) => h.snippet.includes("时间循环每五日"))).toBe(true)
    expect(withHard.some((h) => h.snippet.includes("第五章密室钥匙"))).toBe(false)
  })
})
