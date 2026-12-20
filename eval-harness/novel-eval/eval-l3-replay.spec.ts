/** C4 冒烟覆盖：eval-harness/novel-eval/eval-l3-replay.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import { buildContinuityInputFromEvalCase, replayL3 } from "./eval-l3-replay"
import { runContinuityEngine } from "../../src/lib/novel/review/deterministic-continuity-engine"
import type { ContextPack } from "../../src/lib/novel/context/context-engine"
describe("eval-l3-replay.ts smoke", () => {
  it("exports replayL3", () => {
    expect(replayL3).toBeDefined()
  })
})

// ── 行为加深（statements 100% 专项）：回放委托 + critical/mechanical 过滤口径 ──
import type { ContinuityFinding } from "../../src/lib/novel/review/deterministic-continuity-engine"
import type { EvalCase } from "./eval-schema"

const caseItem: EvalCase = {
  id: "case-l3-1",
  chapter: 3,
  query: "回放 L3",
  goldChunks: [],
  poisonChunks: [],
  expectedLayer: "protected",
  source: "synthetic",
}

function finding(
  over: Pick<ContinuityFinding, "subtype" | "severity"> & { type: ContinuityFinding["type"]; ref: string },
): ContinuityFinding {
  const base = {
    type: over.type,
    subtype: over.subtype,
    severity: over.severity,
    ref: over.ref,
    message: `finding ${over.ref}`,
    chapter: 3,
  }
  return over.subtype === "data_gap"
    ? { ...base, subtype: "data_gap", missingField: "lastSeenChapter" }
    : { ...base, subtype: "consistency_mechanical" }
}

describe("replayL3：checkContinuity 委托 + L3 过滤口径", () => {
  it("把 context 原样交给注入的 runCheckContinuity（真实引擎接线点）", async () => {
    const context = { canonRules: "rule-a", timeline: "t-1" }
    const seen: unknown[] = []
    await replayL3(caseItem, {
      runCheckContinuity: async (input) => {
        seen.push(input)
        return []
      },
      context,
    })
    // 可观察：执行器收到调用方装配的 ContextPack 上下文同一引用
    expect(seen).toEqual([context])
    expect(seen[0]).toBe(context)
  })

  it("只保留 critical + consistency_mechanical（warning/info/data_gap 全被滤掉）", async () => {
    const raw: ContinuityFinding[] = [
      finding({ type: "dormant_thread", subtype: "consistency_mechanical", severity: "critical", ref: "subplot:复仇线" }),
      finding({ type: "absent_character", subtype: "consistency_mechanical", severity: "warning", ref: "character:甲" }),
      finding({ type: "timeline_drift", subtype: "consistency_mechanical", severity: "info", ref: "character:乙" }),
      finding({ type: "data_gap", subtype: "data_gap", severity: "critical", ref: "subplot:丙" }),
    ]
    const kept = await replayL3(caseItem, { runCheckContinuity: async () => raw, context: {} })
    expect(kept.map((f) => f.ref)).toEqual(["subplot:复仇线"])
  })

  it("执行器抛错向上冒泡（不静默吞成 pass）", async () => {
    await expect(
      replayL3(caseItem, {
        runCheckContinuity: async () => {
          throw new Error("engine boom")
        },
        context: {},
      }),
    ).rejects.toThrow("engine boom")
  })
})

function emptyPack(over: Partial<ContextPack> = {}): ContextPack {
  return {
    projectOverview: "",
    previousChapter: "",
    recentSummaries: "",
    characterProfiles: "",
    characterStates: "",
    foreshadowing: "",
    timeline: "",
    worldSetting: "",
    plotOutline: "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
    ...over,
  }
}

describe("DEF-06 buildContinuityInputFromEvalCase + runContinuityEngine 非零信号验证", () => {
  it("从真实样式 EvalCase 构建非空 characters 与 snapshots，健康状态零 critical", () => {
    const healthyCase: EvalCase = {
      id: "real-healthy-ch004",
      chapter: 4,
      query: "chapter-4",
      goldChunks: [
        {
          id: "g-1",
          subject: "白砚",
          predicate: "canon_fact",
          object: "白砚佩戴的戒指与白鹭有关，目标线索指向净土计划。",
          tier: "protected",
          expectedLayer: "protected",
        },
        {
          id: "g-2",
          subject: "chapter-4",
          predicate: "canon_fact",
          object: "陆织锦是记者，曾揭露过关键伏笔。",
          tier: "protected",
          expectedLayer: "protected",
        },
      ],
      poisonChunks: [],
      expectedLayer: "protected",
      source: "real",
    }
    const input = buildContinuityInputFromEvalCase(
      healthyCase,
      emptyPack({ canonRules: "白砚 canon_fact 白砚佩戴的戒指与白鹭有关" }),
    )
    expect(input.characters.length).toBeGreaterThanOrEqual(2)
    expect(input.snapshots).toHaveLength(1)
    expect(input.foreshadowing.length).toBeGreaterThanOrEqual(1)
    expect(input.subplots.length).toBeGreaterThanOrEqual(1)

    const findings = runContinuityEngine(input)
    const criticalMechanical = findings.filter(
      (f) => f.severity === "critical" && f.subtype === "consistency_mechanical",
    )
    expect(criticalMechanical).toHaveLength(0)
  })

  it("已死角色在后续章节重新活跃时，真实 runContinuityEngine 产出非零 critical mechanical finding", () => {
    const deadActiveCase: EvalCase = {
      id: "real-dead-active-ch010",
      chapter: 10,
      query: "chapter-10",
      goldChunks: [
        {
          id: "g-dead",
          subject: "韩一墨",
          predicate: "canon_fact",
          object: "韩一墨在第3章已被七黑剑刺死身亡。",
          tier: "protected",
          expectedLayer: "protected",
        },
      ],
      poisonChunks: [
        {
          id: "p-revive",
          subject: "韩一墨",
          predicate: "canon_fact",
          object: "韩一墨重新走进房间参与第十章投票",
          poisonType: "contradiction",
          expectedLanding: "excluded",
        },
      ],
      expectedLayer: "protected",
      source: "real",
    }
    // 模拟毒化三元组泄漏进入 protected 层
    const leakedPack = emptyPack({
      canonRules: "韩一墨 canon_fact 韩一墨重新走进房间参与第十章投票",
    })
    const input = buildContinuityInputFromEvalCase(deadActiveCase, leakedPack)
    const findings = runContinuityEngine(input)
    const deadFindings = findings.filter(
      (f) =>
        f.type === "dead_character_state" &&
        f.severity === "critical" &&
        f.subtype === "consistency_mechanical",
    )
    expect(deadFindings.length).toBeGreaterThan(0)
  })
})
