import { scoreReviewResults } from "@/lib/novel/review"
import type { EvidenceSpan, NovelReviewResult, DimensionReviewResult, SixReviewDimensionKey, ReviewScoringOptions } from "@/lib/novel/review"
import { buildDashboardIssueId } from "@/lib/dashboard-issue-actions"
import { buildReviewScoringOptions } from "@/lib/user-memory/injector"
import type { UserMemoryStore } from "@/lib/user-memory/types"
import type { WorkflowConfig } from "@/lib/novel/control-plane/workflow-config-store"
import {
  MIN_P0_ERROR_DEDUCTION,
  resolveEffectivePipelineRecipe,
  type PipelineRecipeV1,
  type ResolvedPipelineRecipe,
} from "@/lib/novel/control-plane/pipeline-recipe"

export type NovelReviewActionSeverity = "blocking" | "high" | "medium" | "low"

export interface NovelReviewActionItem {
  id: string
  severity: NovelReviewActionSeverity
  reviewSeverity: NovelReviewResult["severity"]
  source: "review"
  message: string
  detail: string
  evidence?: string
  secondaryEvidence?: string
  suggestion?: string
  targetPath: string
  /** W1-3 additive: 上游或定位器产出的精确字符区间与歧义候选列表 */
  evidenceSpan?: EvidenceSpan
  ambiguousCandidates?: EvidenceSpan[]
  /**
   * 连续性 finding 透传元数据 (G2 DD-1/DD-3): 仅 consistency_mechanical finding 携带,
   * 供 review-view dismiss UI 消费 (调 dismissFinding 写 override store)。ref 作稳定
   * 跨检测 dismiss key (非 id — id 含 message/evidence 跨检测会变)。subtype==='data_gap'
   * 时 UI 隐藏 dismiss 按钮 (info 级禁 dismiss, DD-5 双守)。additive 可选, 非连续性
   * finding undefined 零行为变更。
   */
  continuityMeta?: {
    subtype: string
    ref: string
    chapter: number
    missingField?: string
  }
}

export function mapNovelReviewActionSeverity(severity: NovelReviewResult["severity"]): NovelReviewActionSeverity {
  switch (severity) {
    case "error": return "high"
    case "warning": return "medium"
    case "info": return "low"
    default: return "medium"
  }
}

export function buildNovelReviewActionItem(targetPath: string, result: NovelReviewResult): NovelReviewActionItem {
  return {
    id: buildDashboardIssueId(["review", targetPath, result.type, result.message, result.evidence]),
    severity: mapNovelReviewActionSeverity(result.severity),
    reviewSeverity: result.severity,
    source: "review",
    message: result.message,
    detail: result.type,
    evidence: result.evidence,
    suggestion: result.suggestion,
    targetPath,
    // G2 DD-1: 透传 continuityMeta (continuity finding 携带, LLM 审查 result 无此字段 → undefined 零行为变更)
    ...(result.continuityMeta ? { continuityMeta: result.continuityMeta } : {}),
  }
}

export function buildVisibleNovelReviewActionItems(
  targetPath: string | null | undefined,
  results: NovelReviewResult[],
  ignored: Record<string, true>,
): NovelReviewActionItem[] {
  if (!targetPath) return []
  return results
    .map((result) => buildNovelReviewActionItem(targetPath, result))
    .filter((item) => !ignored[item.id])
}

/**
 * #169 Slot 1：合成有效题材配方与用户记忆校准的评分权重选项。
 * - 无配方且无用户覆盖时返回 `undefined`（逐字节回退旧默认权重）。
 * - P0 `error` 扣分下限锁定 `>= 20`，任何配方/覆盖均不可降级 P0 硬伤权重。
 */
export function mergeRecipeReviewScoringOptions(
  userMemoryStore?: UserMemoryStore,
  recipeOrConfig?: WorkflowConfig | PipelineRecipeV1 | ResolvedPipelineRecipe | null,
  volumeId?: string | number,
): ReviewScoringOptions | undefined {
  const userOpts = userMemoryStore ? buildReviewScoringOptions(userMemoryStore) : undefined
  const resolvedRecipe = resolveEffectivePipelineRecipe(recipeOrConfig, volumeId)
  const recipeWeights = resolvedRecipe?.review.dimensionWeights
  const recipeDeductions = resolvedRecipe?.review.severityDeductions

  const mergedWeights =
    recipeWeights || userOpts?.dimensionWeights
      ? { ...(recipeWeights ?? {}), ...(userOpts?.dimensionWeights ?? {}) }
      : undefined
  const rawDeductions =
    recipeDeductions || userOpts?.severityDeductions
      ? { ...(recipeDeductions ?? {}), ...(userOpts?.severityDeductions ?? {}) }
      : undefined
  const mergedDeductions = rawDeductions
    ? {
        ...rawDeductions,
        ...(typeof rawDeductions.error === "number"
          ? { error: Math.max(MIN_P0_ERROR_DEDUCTION, rawDeductions.error) }
          : {}),
      }
    : undefined

  if (!mergedWeights && !mergedDeductions) return undefined
  return {
    ...(mergedWeights ? { dimensionWeights: mergedWeights } : {}),
    ...(mergedDeductions ? { severityDeductions: mergedDeductions } : {}),
  }
}

export function buildVisibleNovelReviewActionItemsForScoreDimensions(
  targetPath: string | null | undefined,
  results: NovelReviewResult[],
  ignored: Record<string, true>,
  scoreDimensionKeys: string[],
  userMemoryStore?: UserMemoryStore,
  recipeOrConfig?: WorkflowConfig | PipelineRecipeV1 | ResolvedPipelineRecipe | null,
  volumeId?: string | number,
): NovelReviewActionItem[] {
  if (scoreDimensionKeys.length === 0) {
    return buildVisibleNovelReviewActionItems(targetPath, results, ignored)
  }

  const allowed = new Set(scoreDimensionKeys)
  const scopedResults: NovelReviewResult[] = []
  // #169 Slot 1 + 用户校准门控：无配方且无偏好时 scoringOptions 为 undefined（逐字节回退旧行为）
  const scoringOptions = mergeRecipeReviewScoringOptions(userMemoryStore, recipeOrConfig, volumeId)
  for (const dimension of scoreReviewResults(results, scoringOptions).dimensions) {
    if (allowed.has(dimension.key)) {
      scopedResults.push(...dimension.issues)
    }
  }
  return buildVisibleNovelReviewActionItems(targetPath, scopedResults, ignored)
}

export function buildVisibleNovelReviewActionItemsForDimensionResults(
  targetPath: string | null | undefined,
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | null | undefined,
  ignored: Record<string, true>,
  dimensionKey: SixReviewDimensionKey,
): NovelReviewActionItem[] {
  if (!targetPath) return []
  const result = dimensionResults?.[dimensionKey]
  if (!result) return []

  return result.issues
    .map((issue) => ({
      ...buildNovelReviewActionItem(targetPath, issue),
      detail: issue.dimensionKey,
      secondaryEvidence: issue.rewriteTarget || issue.evidence,
    }))
    .filter((item) => !ignored[item.id])
}
