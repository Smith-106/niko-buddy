import { describe, expect, it } from "vitest"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import {
  THRILL_PACING_DIRECTIVE_HEADER,
  buildThrillPacingRepairDirective,
  diagnoseThrillPacingNeeds,
} from "./thrill-pacing-repair"

function makeDim(
  key: SixReviewDimensionKey,
  score: number,
  issues: string[] = [],
  executionFailed = false,
): DimensionReviewResult {
  return {
    dimensionKey: key,
    score,
    status: score >= 8.5 ? "pass" : "medium",
    summary: `${key}:${score}`,
    thinking: "",
    executionFailed,
    issues: issues.map((message) => ({
      dimensionKey: key,
      severity: "warning" as const,
      type: key,
      message,
      evidence: "excerpt",
      relatedMemory: "",
      suggestion: "improve",
    })),
  }
}

describe("thrill-pacing-repair 专项提分指令", () => {
  it("双维达到目标阈值或仅有 executionFailed 占位时返回空串（默认零提示词漂移）", () => {
    expect(buildThrillPacingRepairDirective({})).toBe("")
    expect(
      buildThrillPacingRepairDirective({
        dimensionResults: {
          thrill: makeDim("thrill", 8.8),
          pacing: makeDim("pacing", 8.6),
        },
      }),
    ).toBe("")
    expect(
      buildThrillPacingRepairDirective({
        dimensionResults: {
          thrill: makeDim("thrill", 0, [], true),
          pacing: makeDim("pacing", 9.0),
        },
      }),
    ).toBe("")
  })

  it("分别或同时针对偏低的 thrill / pacing 生成专项动作，并透传审稿扣分点", () => {
    const thrillOnly = buildThrillPacingRepairDirective({
      dimensionResults: {
        thrill: makeDim("thrill", 7.6, ["主角反制动作被一句话带过"]),
        pacing: makeDim("pacing", 8.9),
      },
    })
    expect(thrillOnly).toContain(THRILL_PACING_DIRECTIVE_HEADER)
    expect(thrillOnly).toContain("- 爽感专项")
    expect(thrillOnly).toContain("主角反制动作被一句话带过")
    expect(thrillOnly).not.toContain("- 节奏专项")

    const both = buildThrillPacingRepairDirective({
      dimensionResults: {
        thrill: makeDim("thrill", 7.5),
        pacing: makeDim("pacing", 7.4, ["前 800 字环境铺垫过慢"]),
      },
      p0Blocked: true,
      literaryContract: {
        conflict: "黑衣执事当众验牌施压",
        hook: "暗门后响起第三人的铜铃声",
        thrillBeat: "反压扣下对方腰牌",
        payoff: "渡口暗桩暗中倒戈",
      },
    })
    expect(both).toContain("P0 优先：必须先彻底修复全部一致性/事实矛盾")
    expect(both).toContain("爽感专项")
    expect(both).toContain("节奏专项")
    expect(both).toContain("前 800 字环境铺垫过慢")
    expect(both).toContain("黑衣执事当众验牌施压")
    expect(both).toContain("反压扣下对方腰牌")
    expect(both).toContain("暗门后响起第三人的铜铃声")
    expect(both).toContain("productHardGate=false")
  })

  it("diagnoseThrillPacingNeeds 保持 productHardGate=false 且可自定义阈值", () => {
    const diag = diagnoseThrillPacingNeeds(
      {
        thrill: makeDim("thrill", 8.4),
        pacing: makeDim("pacing", 8.7),
      },
      { thrillTarget: 8.5, pacingTarget: 9.0 },
    )
    expect(diag.productHardGate).toBe(false)
    expect(diag.needsThrillLift).toBe(true)
    expect(diag.needsPacingLift).toBe(true)
  })
})
