/**
 * thrill-pacing-repair.ts — G4 `thrill`（爽感）与 `pacing`（节奏）专项提分返修指令（纯函数、零 IO、零 LLM）。
 *
 * 严格遵循门控优先级：Consistency(P0) > Anti-AI(P1) > Quality(P2) (`productHardGate = false`)。
 * 当双维均高于目标阈值或执行失败占位时返回空串，保证默认返修/抛光提示词逐字节不变。
 */

import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import type { ChapterLiteraryContract } from "../de-ai/literary-contract"

export const DEFAULT_THRILL_TARGET = 8.5
export const DEFAULT_PACING_TARGET = 8.5
export const THRILL_PACING_DIRECTIVE_HEADER = "【爽感与节奏专项提分指令】"

export interface ThrillPacingThresholds {
  thrillTarget?: number
  pacingTarget?: number
}

export interface ThrillPacingDiagnosis {
  needsThrillLift: boolean
  needsPacingLift: boolean
  thrillScore: number | null
  pacingScore: number | null
  thrillIssues: string[]
  pacingIssues: string[]
  productHardGate: false
}

export interface BuildThrillPacingDirectiveInput {
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  p0Blocked?: boolean
  literaryContract?: ChapterLiteraryContract
  thresholds?: ThrillPacingThresholds
}

function summarizeDimIssues(result: DimensionReviewResult | undefined): string[] {
  if (!result || !Array.isArray(result.issues)) return []
  return result.issues
    .map((issue) => (typeof issue.message === "string" ? issue.message.trim() : ""))
    .filter((msg) => msg.length > 0)
    .slice(0, 3)
}

function needsDimensionLift(
  result: DimensionReviewResult | undefined,
  target: number,
): { lift: boolean; score: number | null; issues: string[] } {
  if (!result || result.executionFailed === true) {
    return { lift: false, score: null, issues: [] }
  }
  const score = typeof result.score === "number" && Number.isFinite(result.score) ? result.score : null
  if (score === null) {
    return { lift: false, score: null, issues: [] }
  }
  return {
    lift: score < target,
    score,
    issues: score < target ? summarizeDimIssues(result) : [],
  }
}

/**
 * 诊断六维评审中的 `thrill` 与 `pacing` 是否需要专项提分：
 * - 自动忽略 `executionFailed: true` 的失败占位结果；
 * - 返回纯数据诊断结果（`productHardGate: false`）。
 */
export function diagnoseThrillPacingNeeds(
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>,
  thresholds?: ThrillPacingThresholds,
): ThrillPacingDiagnosis {
  const thrillTarget = thresholds?.thrillTarget ?? DEFAULT_THRILL_TARGET
  const pacingTarget = thresholds?.pacingTarget ?? DEFAULT_PACING_TARGET
  const thrill = needsDimensionLift(dimensionResults?.thrill, thrillTarget)
  const pacing = needsDimensionLift(dimensionResults?.pacing, pacingTarget)
  return {
    needsThrillLift: thrill.lift,
    needsPacingLift: pacing.lift,
    thrillScore: thrill.score,
    pacingScore: pacing.score,
    thrillIssues: thrill.issues,
    pacingIssues: pacing.issues,
    productHardGate: false,
  }
}

/**
 * 生成定向 `thrill` / `pacing` 返修与抛光指令。
 * 若双维均未触及提分条件则返回 `""`，确保默认提示词零漂移。
 */
export function buildThrillPacingRepairDirective(
  input: BuildThrillPacingDirectiveInput,
): string {
  const thrillTarget = input.thresholds?.thrillTarget ?? DEFAULT_THRILL_TARGET
  const pacingTarget = input.thresholds?.pacingTarget ?? DEFAULT_PACING_TARGET
  const diagnosis = diagnoseThrillPacingNeeds(input.dimensionResults, input.thresholds)
  if (!diagnosis.needsThrillLift && !diagnosis.needsPacingLift) {
    return ""
  }

  const lines: string[] = [THRILL_PACING_DIRECTIVE_HEADER]
  if (input.p0Blocked) {
    lines.push(
      "P0 优先：必须先彻底修复全部一致性/事实矛盾（Consistency P0），严禁为追求爽感或节奏牺牲设定、人物认知边界或时间线。",
    )
  }

  if (diagnosis.needsThrillLift) {
    const scoreText = diagnosis.thrillScore !== null ? diagnosis.thrillScore.toFixed(1) : "n/a"
    lines.push(
      `- 爽感专项（当前 ${scoreText} < 目标 ${thrillTarget.toFixed(1)}）：落地「明确压迫源 → 主角能动反制/破局选择 → 具象收益或代价兑现」完整闭环，禁止主角被动受困或用总结句替代真实压制力。`,
    )
    if (diagnosis.thrillIssues.length > 0) {
      lines.push(`  审稿扣分点：${diagnosis.thrillIssues.join("；")}`)
    }
  }

  if (diagnosis.needsPacingLift) {
    const scoreText = diagnosis.pacingScore !== null ? diagnosis.pacingScore.toFixed(1) : "n/a"
    lines.push(
      `- 节奏专项（当前 ${scoreText} < 目标 ${pacingTarget.toFixed(1)}）：删减冗余铺垫、心理自白总结腔与拖沓过渡句，加快“危机介入→应对变招→结果反馈”节拍切换，并在章尾落出明确物理/局势/抉择钩子。`,
    )
    if (diagnosis.pacingIssues.length > 0) {
      lines.push(`  审稿扣分点：${diagnosis.pacingIssues.join("；")}`)
    }
  }

  if (input.literaryContract) {
    lines.push(`- 契约锚定：核心冲突须紧扣「${input.literaryContract.conflict}」`)
    if (input.literaryContract.thrillBeat) {
      lines.push(`  爽点节拍须落到「${input.literaryContract.thrillBeat}」`)
    }
    if (input.literaryContract.payoff) {
      lines.push(`  兑现点须完成「${input.literaryContract.payoff}」`)
    }
    lines.push(`  章尾钩子须收束到「${input.literaryContract.hook}」`)
  }

  lines.push(
    "- 红线守恒：严禁破坏 character 人设动机、continuity 连续性与既有正史设定，严禁引入 FIX-1 提前剧透（本专项属 Track B 质量增强，productHardGate=false）。",
  )

  return lines.join("\n")
}
