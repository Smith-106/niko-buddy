import { describe, expect, it } from "vitest"
import {
  aggregateReviewDimension,
  anonymousId,
  buildConsensusCanonDigest,
  CONSENSUS_CANON_DIGEST_MAX_CHARS,
  CONSENSUS_DISPUTE_THRESHOLD,
  pickBestDraft,
  type DebateBallot,
} from "./consensus-aggregate"

function ballot(id: string, score: number, summary = `summary-${id}`): DebateBallot {
  return { anonymousId: id, score, status: "pass", summary, issues: [] }
}

describe("anonymousId", () => {
  it("maps index to A/B/C codes", () => {
    expect(anonymousId(0)).toBe("A")
    expect(anonymousId(1)).toBe("B")
    expect(anonymousId(2)).toBe("C")
  })
})

describe("aggregateReviewDimension", () => {
  it("single ballot passes through (退化等价)", () => {
    const out = aggregateReviewDimension("thrill", [ballot("A", 8.5, "single")])
    expect(out.result.score).toBe(8.5)
    expect(out.result.summary).toBe("single")
    expect(out.disputed).toBe(false)
  })

  it("odd count takes the middle score", () => {
    const out = aggregateReviewDimension("thrill", [ballot("A", 6), ballot("B", 9), ballot("C", 8)])
    expect(out.result.score).toBe(8)
    expect(out.disputed).toBe(true) // spread 3 > 2
    expect(out.result.summary).toContain("共识分歧")
  })

  it("even count averages middle two to one decimal", () => {
    const out = aggregateReviewDimension("pacing", [ballot("A", 7), ballot("B", 8)])
    expect(out.result.score).toBe(7.5)
  })

  it("representative ballot is the one closest to median; issues carried over", () => {
    const withIssues = { ...ballot("B", 8), issues: [{ dimensionKey: "thrill" as const, severity: "warning" as const, type: "thrill" as const, message: "m", evidence: "e", relatedMemory: "", suggestion: "", impact: "i", rewriteTarget: "" }] }
    const out = aggregateReviewDimension("thrill", [ballot("A", 7.9), withIssues, ballot("C", 8.1)])
    expect(out.result.score).toBe(8)
    expect(out.result.issues).toHaveLength(1)
  })

  it("spread exactly at threshold is not disputed", () => {
    const out = aggregateReviewDimension("pull", [ballot("A", 7), ballot("B", 7 + CONSENSUS_DISPUTE_THRESHOLD)])
    expect(out.disputed).toBe(false)
  })

  it("空票集 fail-loud：拒绝聚合并指名 no ballots", () => {
    expect(() => aggregateReviewDimension("thrill", [])).toThrow("consensus aggregate: no ballots")
  })
})

describe("pickBestDraft", () => {
  const candidates = [
    { anonymousId: "A", content: "draft-A" },
    { anonymousId: "B", content: "draft-B" },
    { anonymousId: "C", content: "draft-C" },
  ]

  it("picks highest average peer score excluding self-evaluation", () => {
    const evals = [
      { voter: "A", candidate: "B", score: 9, rationale: "r-B1" },
      { voter: "C", candidate: "B", score: 8, rationale: "r-B2" },
      { voter: "B", candidate: "A", score: 6, rationale: "r-A1" },
      { voter: "C", candidate: "A", score: 7, rationale: "r-A2" },
      { voter: "A", candidate: "C", score: 5, rationale: "r-C1" },
      { voter: "B", candidate: "C", score: 9.6, rationale: "r-C2" },
    ]
    const out = pickBestDraft(candidates, evals)
    // A 平均 6.5，B 平均 8.5（排除 B 自评 A？否——排除的是 candidate===voter）
    expect(out.winner.anonymousId).toBe("B")
    expect(out.winner.content).toBe("draft-B")
    expect(out.rationaleDigest).toContain("r-B1")
  })

  it("self-evaluation does not count", () => {
    const evals = [
      { voter: "A", candidate: "A", score: 10, rationale: "self" },
      { voter: "B", candidate: "A", score: 4, rationale: "peer" },
    ]
    const out = pickBestDraft(candidates.slice(0, 1), evals)
    expect(out.averageScores[0]!.average).toBe(4)
  })

  it("tie breaks deterministically to first candidate in array order", () => {
    const two = [
      { anonymousId: "A", content: "dA" },
      { anonymousId: "B", content: "dB" },
    ]
    const evals = [
      { voter: "B", candidate: "A", score: 8, rationale: "" },
      { voter: "A", candidate: "B", score: 8, rationale: "" },
    ]
    const out = pickBestDraft(two, evals)
    expect(out.winner.anonymousId).toBe("A")
  })

  it("no evaluations → all zero averages, first candidate wins", () => {
    const out = pickBestDraft(candidates, [])
    expect(out.winner.anonymousId).toBe("A")
    expect(out.averageScores.every((a) => a.average === 0)).toBe(true)
  })

  it("空候选集 fail-loud：不给幽灵稿胜出", () => {
    expect(() => pickBestDraft([], [])).toThrow("consensus aggregate: no candidates")
  })

  it("rationaleDigest sorts winner peer evaluations descending and caps at top 3", () => {
    const four = [
      { anonymousId: "A", content: "dA" },
      { anonymousId: "B", content: "dB" },
      { anonymousId: "C", content: "dC" },
      { anonymousId: "D", content: "dD" },
      { anonymousId: "E", content: "dE" },
    ]
    const evals = [
      { voter: "B", candidate: "A", score: 7.5, rationale: "r-low" },
      { voter: "C", candidate: "A", score: 9.8, rationale: "r-top1" },
      { voter: "D", candidate: "A", score: 8.6, rationale: "r-top3" },
      { voter: "E", candidate: "A", score: 9.2, rationale: "r-top2" },
    ]
    const out = pickBestDraft(four, evals)
    expect(out.winner.anonymousId).toBe("A")
    expect(out.rationaleDigest).toBe("C(9.8): r-top1；E(9.2): r-top2；D(8.6): r-top3")
  })
})

describe("buildConsensusCanonDigest", () => {
  it("returns empty string when all inputs are absent or taskBrief is tiny placeholder", () => {
    expect(buildConsensusCanonDigest(null)).toBe("")
    expect(buildConsensusCanonDigest({})).toBe("")
    expect(buildConsensusCanonDigest({ taskBrief: "tb" })).toBe("")
    expect(buildConsensusCanonDigest({ canonRules: "   ", taskBrief: "短占位" })).toBe("")
    expect(buildConsensusCanonDigest({ taskBrief: "aa\nbb\ncc\ndd\nee" })).toBe("")
    expect(buildConsensusCanonDigest({ canonRules: "x" }, Number.NaN)).toBe("")
    expect(buildConsensusCanonDigest({ canonRules: "x" }, -10)).toBe("")
  })

  it("falls back to canonRules/outline when base/blueprint absent and plain taskBrief lines when no hint keyword matches", () => {
    const digest = buildConsensusCanonDigest({
      canonRules: "基础正典条目",
      outline: "第9章追查账册",
      taskBrief: "第一行纯情节描述不含关键词\n第二行人物心理活动同样无关键词",
    })
    expect(digest).toContain("[正典规则] 基础正典条目")
    expect(digest).toContain("[计划/大纲] 第9章追查账册")
    expect(digest).toContain("[任务书约束] 第一行纯情节描述不含关键词 第二行人物心理活动同样无关键词")
  })

  it("assembles priority sections (canonRulesBase > canonRules, worldBlueprint, mustAvoid, planBlueprint > outline, taskBrief)", () => {
    const digest = buildConsensusCanonDigest({
      canonRulesBase: "主角不可凭空知晓幕后真凶",
      canonRules: "被 base 覆盖的旧规则",
      worldBlueprint: "低魔民国背景，灵气枯竭",
      mustAvoid: "禁止出现现代智能手机",
      planBlueprint: "第8章潜入祠堂核对族谱",
      outline: "被 planBlueprint 覆盖的大纲",
      taskBrief: "普通描述行\n约束：必须承接上一章门缝冷光\n红线：不得提前揭露小晴真实身份",
    })
    expect(digest).toContain("[正典规则] 主角不可凭空知晓幕后真凶")
    expect(digest).not.toContain("被 base 覆盖的旧规则")
    expect(digest).toContain("[世界蓝图] 低魔民国背景，灵气枯竭")
    expect(digest).toContain("[禁止项] 禁止出现现代智能手机")
    expect(digest).toContain("[计划/大纲] 第8章潜入祠堂核对族谱")
    expect(digest).not.toContain("被 planBlueprint 覆盖的大纲")
    expect(digest).toContain("[任务书约束]")
    expect(digest).toContain("必须承接上一章门缝冷光")
    expect(digest.length).toBeLessThanOrEqual(CONSENSUS_CANON_DIGEST_MAX_CHARS)
  })

  it("strictly bounds output length to maxChars", () => {
    const huge = "甲".repeat(3000)
    const defaultBound = buildConsensusCanonDigest({
      canonRules: huge,
      worldBlueprint: huge,
      mustAvoid: huge,
      outline: huge,
    })
    expect(defaultBound.length).toBeLessThanOrEqual(CONSENSUS_CANON_DIGEST_MAX_CHARS)
    expect(defaultBound.length).toBeGreaterThan(0)

    const customBound = buildConsensusCanonDigest({ canonRules: huge }, 120)
    expect(customBound.length).toBeLessThanOrEqual(120)
    expect(buildConsensusCanonDigest({ canonRules: huge }, 0)).toBe("")
    // remaining <= prefix.length + 1 立即跳出（"[正典规则] " 长度为 7）
    expect(buildConsensusCanonDigest({ canonRules: "正典内容" }, 8)).toBe("")
    // 首段即耗尽预算（usedChars >= limit）时停止追加后续段落
    const exactFit = buildConsensusCanonDigest(
      { canonRules: "正典内容很长很长很长", worldBlueprint: "世界设定" },
      12,
    )
    expect(exactFit.length).toBeLessThanOrEqual(12)
    expect(exactFit).not.toContain("[世界蓝图]")
  })
})
