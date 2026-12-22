/**
 * quality-six-dim-pack.spec.ts — T24 六维评审规则包单测
 *
 * 蓝图 §6 T24 (TASK-P3-24) 收敛面:
 *   - 包结构: id / 7 规则（6 维 + 结构统计）/ 门归属与 DIM_TO_GATE_TYPE 同口径;
 *   - 投影: status 下限 × issue severity 取 max; 空 issue → info 摘要;
 *   - 共享特征预计算消费: features 注入产出结构统计 info 规则。
 *
 * 执行纪律: ADR-19 零模型调用。
 */
import { describe, expect, it } from "vitest"
import type { DimensionReviewIssue, DimensionReviewResult } from "../review/dimension-review-adapter"
import {
  createQualitySixDimPack,
  QUALITY_SIX_DIM_PACK_ID,
  SIX_DIM_KEY_GATE,
  type QualitySixDimInputs,
} from "./quality-six-dim-pack"
import { precomputeTextFeatures } from "./shared-text-features"
import { combinePacks, runRuleStack } from "../governance/rule-stack"

// ============================================================================
// Fixture
// ============================================================================

function dimResult(
  key: DimensionReviewResult["dimensionKey"],
  over: Partial<DimensionReviewResult> = {},
): DimensionReviewResult {
  return {
    dimensionKey: key,
    score: 8.5,
    status: "pass",
    summary: `${key} 摘要`,
    thinking: "",
    issues: [],
    ...over,
  }
}

function issue(over: Partial<DimensionReviewIssue> = {}): DimensionReviewIssue {
  return {
    severity: "warning",
    type: "thrill",
    dimensionKey: "thrill",
    message: "爽点未兑现",
    evidence: "",
    relatedMemory: "",
    suggestion: "",
    ...over,
  }
}

describe("quality-six-dim-pack 包结构", () => {
  it("包 id 固定 + 15 条规则（6 维投影 + 9 条共享特征诊断），门归属与 DIM_TO_GATE_TYPE 三门口径一致", () => {
    const pack = createQualitySixDimPack({ results: {} })
    expect(pack.id).toBe(QUALITY_SIX_DIM_PACK_ID)
    expect(pack.rules.map((r) => r.id)).toEqual([
      "six-dim.thrill",
      "six-dim.pacing",
      "six-dim.pull",
      "six-dim.character",
      "six-dim.consistency",
      "six-dim.continuity",
      "six-dim.structure-stats",
      "quality-feature.dialogue-quality",
      "quality-feature.description-vividness",
      "quality-feature.emotional-impact",
      "quality-feature.narrative-innovation",
      "quality-feature.consistency-of-voice",
      "quality-feature.scene-craft",
      "quality-feature.tension-curve",
      "quality-feature.worldbuilding-immersion",
    ])
    for (const rule of pack.rules) {
      expect(rule.gate).toBe(SIX_DIM_KEY_GATE[rule.id.replace("six-dim.", "") as keyof typeof SIX_DIM_KEY_GATE] ?? rule.gate)
    }
    // combinePacks 维度-门一致性校验通过（T22 GATE_MAPPING 守卫）
    expect(() => combinePacks([pack])).not.toThrow()
  })
})

describe("六维结果投影", () => {
  it("status error → error；high/medium → warning 下限；issue 更严重时取 issue", () => {
    const pack = createQualitySixDimPack({
      results: {
        thrill: dimResult("thrill", { status: "error" }),
        pacing: dimResult("pacing", { status: "medium", issues: [issue({ severity: "warning" })] }),
        pull: dimResult("pull", { status: "low", issues: [issue({ severity: "error", message: "空钩子" })] }),
      },
    })
    const result = runRuleStack(combinePacks([pack]), { isFinale: false })
    const byRule = new Map(result.allFindings.map((f) => [f.ruleId, f]))
    expect(byRule.get("six-dim.thrill")?.severity).toBe("error")
    expect(byRule.get("six-dim.pacing")?.severity).toBe("warning")
    expect(byRule.get("six-dim.pull")?.severity).toBe("error")
    expect(byRule.get("six-dim.pull")?.message).toContain("[六维:pull]")
  })

  it("维度→37 维槽位映射：character→character_consistency (consistency 门)，thrill→thrill_density (quality 门)", () => {
    const pack = createQualitySixDimPack({
      results: {
        character: dimResult("character", { status: "high", issues: [issue({ dimensionKey: "character", message: "动机断裂" })] }),
        continuity: dimResult("continuity", { status: "pass" }),
      },
    })
    const result = runRuleStack(combinePacks([pack]), { isFinale: false })
    const charFinding = result.allFindings.find((f) => f.ruleId === "six-dim.character")
    expect(charFinding?.gate).toBe("consistency")
    expect(charFinding?.dimensionId).toBe("character_consistency")
    const contFinding = result.allFindings.find((f) => f.ruleId === "six-dim.continuity")
    expect(contFinding?.severity).toBe("info")
    expect(contFinding?.message).toContain("score")
  })

  it("缺维 → 对应规则空产出；features 注入 → 产出全部 9 条共享特征 info 诊断（含结构统计）且永不阻断", () => {
    const features = precomputeTextFeatures("第一句很短。\n\n第二句稍微长一点点，带一点画面。\n\n第三句又变短了。")
    const pack = createQualitySixDimPack({ results: {}, features })
    const result = runRuleStack(combinePacks([pack]), { isFinale: false })
    expect(result.allFindings).toHaveLength(9)
    expect(result.allFindings.every((f) => f.severity === "info" && f.gate === "quality")).toBe(true)
    const structureFinding = result.allFindings.find((f) => f.ruleId === "six-dim.structure-stats")
    expect(structureFinding).toBeDefined()
    expect(structureFinding!.severity).toBe("info")
    expect(structureFinding!.message).toContain("[共享特征预计算]")
    // 无 features 时所有特征规则空产出
    const bare = runRuleStack(combinePacks([createQualitySixDimPack({ results: {} })]), { isFinale: false })
    expect(bare.allFindings).toEqual([])
  })

  it("空 summary 与缺省 results 兜底回退文案及空产出，且模块不再导出 eval 运行器", async () => {
    const fallbackPack = createQualitySixDimPack({
      results: {
        thrill: dimResult("thrill", { status: "error", summary: "" }),
        continuity: dimResult("continuity", { status: "pass", summary: "" }),
      },
    })
    const res = runRuleStack(combinePacks([fallbackPack]), { isFinale: false })
    const byRule = new Map(res.allFindings.map((f) => [f.ruleId, f]))
    expect(byRule.get("six-dim.thrill")?.message).toContain("无 issue 明细")
    expect(byRule.get("six-dim.continuity")?.message).toContain("pass")

    const nullishPack = createQualitySixDimPack({
      results: undefined as unknown as QualitySixDimInputs["results"],
    })
    expect(runRuleStack(combinePacks([nullishPack]), { isFinale: false }).allFindings).toEqual([])

    const mod = await import("./quality-six-dim-pack")
    expect("runSixDimBounded" in mod).toBe(false)
    expect("deriveSixDimVerdict" in mod).toBe(false)
    expect("DEFAULT_SIX_DIM_CONCURRENCY" in mod).toBe(false)
  })
})
