/**
 * review-pack-bridge.ts — T24 核心四包接入审查主链的纯协调桥（零 IO 零 LLM）
 *
 * 职责：
 *   1. 对单章正文仅执行一次 `precomputeTextFeatures(chapterContent)`，复用于机械预检与语义后评估；
 *   2. 机械预检阶段通过 `composeCoreRulePacks` 真实装配 `pack.continuity` + `pack.anti-ai-mech`，
 *      与外部/注入 P0/P1 findings 经 `combinePacks` + `runRuleStack` 统一求值与短路裁剪；
 *   3. 语义与六维后评估阶段通过 `composeCoreRulePacks` 真实装配 `pack.anti-ai-llm` +
 *      `pack.quality-six-dim`（复用同一份 `SharedTextFeatures`），参与 `runRuleStack` 规范化输出。
 *
 * 边界：纯函数零 IO 零 LLM，单函数圈复杂度 <= 12，防止 `review-adapter.ts` 突破 1200 行棘轮。
 *
 * @license MIT © Niko Buddy
 */

import { getGateForDimension, type AuditDimensionId, type GateKey } from "./audit-taxonomy"
import type { ContinuityFinding } from "./deterministic-continuity-engine"
import type { DimensionReviewResult, SixReviewDimensionKey } from "./dimension-review-adapter"
import { resolveAuditDimensionId, resolveReviewGateKey } from "./review-prompt-assembly"
import type { NovelReviewResult, RuleStackReviewEvaluation } from "./review-adapter"
import {
  combinePacks,
  runRuleStack,
  type RuleDefinition,
  type RuleFinding,
  type RulePackDefinition,
  type StackRunResult,
} from "../governance/rule-stack"
import { ANTI_AI_LLM_PACK_ID, type AntiAiLlmFindingInput } from "../packs/anti-ai-llm-pack"
import { ANTI_AI_MECH_PACK_ID, type AntiAiPoolLike } from "../packs/anti-ai-mech-pack"
import { CONTINUITY_PACK_ID, EMPTY_CONTINUITY_INPUT } from "../packs/continuity-pack"
import { QUALITY_SIX_DIM_PACK_ID } from "../packs/quality-six-dim-pack"
import {
  composeCoreRulePacks,
  precomputeTextFeatures,
  type SharedTextFeatures,
} from "../packs/shared-text-features"

export interface PreflightCorePackEvalInput {
  readonly chapterContent: string
  readonly sharedFeatures?: SharedTextFeatures
  readonly p0Results: readonly NovelReviewResult[]
  readonly slopBlocking: readonly NovelReviewResult[]
  readonly behaviorReview: readonly NovelReviewResult[]
  readonly rawContinuityFindings?: readonly ContinuityFinding[]
  readonly antiAiMode: "block" | "warn" | "off"
  readonly antiAiPool?: AntiAiPoolLike | null
  readonly characterNames?: readonly string[]
  readonly isFinale?: boolean
}

export interface RuleStackEvalSummary {
  readonly verdicts: StackRunResult["verdicts"]
  readonly shortCircuited: boolean
  readonly shortCircuitGate: StackRunResult["shortCircuitGate"]
  readonly executedRuleCount: number
  readonly escalatedCount: number
  readonly findingCount: number
  readonly qualityDiagnosticCount: number
}

export interface PreflightCorePackEvalResult {
  readonly sharedFeatures: SharedTextFeatures
  readonly evaluation: RuleStackReviewEvaluation
  readonly extraCompositeAntiAiFindings: NovelReviewResult[]
  readonly extraAntiAiFindings: NovelReviewResult[]
}

export interface PostReviewCorePackEvalInput {
  readonly chapterContent: string
  readonly sharedFeatures?: SharedTextFeatures
  readonly combinedFindings: readonly NovelReviewResult[]
  readonly gateOverrides: ReadonlyArray<GateKey | undefined>
  readonly llmFindings: readonly NovelReviewResult[]
  readonly sixDimResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  readonly genre?: string
  readonly isFinale?: boolean
}

function buildReviewFindingPacks(
  findings: readonly NovelReviewResult[],
  gateOverrides?: ReadonlyArray<GateKey | undefined>,
): { packs: RulePackDefinition[]; byId: Map<string, NovelReviewResult> } {
  const byId = new Map<string, NovelReviewResult>()
  const buckets: Record<GateKey, RuleDefinition[]> = {
    consistency: [],
    anti_ai: [],
    quality: [],
  }
  findings.forEach((finding, index) => {
    const gate = gateOverrides?.[index] ?? resolveReviewGateKey(finding.type)
    const ruleId = `review-${gate}-${String(index).padStart(4, "0")}`
    const resolvedDim = resolveAuditDimensionId(finding)
    const dimensionId = resolvedDim && getGateForDimension(resolvedDim) === gate ? resolvedDim : undefined
    byId.set(ruleId, finding)
    buckets[gate].push({
      id: ruleId,
      gate,
      run: () => [
        {
          ...(dimensionId ? { dimensionId } : {}),
          severity: finding.severity,
          message: finding.message || finding.type || "review finding",
        },
      ],
    })
  })
  return {
    byId,
    packs: [
      { id: "review-consistency", rules: buckets.consistency },
      { id: "review-anti-ai", rules: buckets.anti_ai },
      { id: "review-quality", rules: buckets.quality },
    ],
  }
}

const ANTI_AI_MECH_SUGGESTIONS: Readonly<Partial<Record<AuditDimensionId, string>>> = {
  slop_explanation: "删去“说白了/换句话说/这意味着”等解说腔，让事件与对话自然传达因果",
  slop_summary: "删去“综上所述/不难发现/毫无疑问”等总结腔，以具体动作或画面收束段落",
  slop_emotion_abstract: "用生理反应、动作与视角细节替代“心中五味杂陈/百感交集”等抽象情绪概述",
  de_ai_residual: "清理高权重 AI 残留词与过度去 AI 造成的语义空洞，补回贴合人物口吻的具体表达",
  behavioral_repetition: "减少重复动作标签，用差异化微动作替代，避免角色标签化",
  formulaic_transition: "削减“与此同时/就在这时/紧接着”等公式化转场，用场景动作或留白自然衔接",
  generic_description: "替换“空气仿佛凝固/复杂而微妙”等万金油描写为当前场景独有的感官细节",
  translationese: "改写“作为一名/在某种程度上/做出了决定”等欧化翻译腔为自然中文叙事",
  statistical_ai_signature: "打破均匀句段与高频复用片段：交错长短句、减少章内复读并调整标点节奏",
  slop_mechanical: "消除机械句式与套话堆积：拉大句长波动并增强具体场景细节",
}

function isCompositeCrossModalFinding(finding: RuleFinding): boolean {
  if (finding.ruleId !== "anti-ai-mech.slop-tier3") return false
  return (
    finding.message.includes("协同阻断") ||
    finding.message.includes("单因子阻断")
  )
}

function isQualityDiagnosticRule(ruleId: string): boolean {
  return ruleId === "six-dim.structure-stats" || ruleId.startsWith("quality-feature.")
}

function toCompositeAntiAiReviewResult(
  finding: RuleFinding,
  antiAiSeverity: "error" | "warning",
): NovelReviewResult {
  return {
    severity: antiAiSeverity,
    type: "anti_ai",
    dimensionId: "slop_mechanical",
    message: finding.message,
    evidence: "anti-ai-mech-pack 跨模态协同门控（零 LLM）",
    relatedMemory: "",
    suggestion: "消除统计特征与机械句式叠加：调整句长分布、删减套话并增强具体场景细节",
  }
}

function toAntiAiMechReviewResult(
  finding: RuleFinding,
  antiAiSeverity: "error" | "warning",
): NovelReviewResult {
  const dimId = finding.dimensionId
  return {
    severity: finding.severity === "error" ? antiAiSeverity : finding.severity,
    type: dimId ?? "anti_ai",
    ...(dimId ? { dimensionId: dimId } : {}),
    message: finding.message,
    evidence: `anti-ai-mech-pack:${finding.ruleId}（零 LLM）`,
    relatedMemory: "",
    suggestion:
      (dimId ? ANTI_AI_MECH_SUGGESTIONS[dimId] : undefined) ??
      "消除机械 AI 味表达：删减套话、丰富句式节奏并改用具体感官与动作细节",
  }
}

function toQualityDiagnosticReviewResult(finding: RuleFinding): NovelReviewResult {
  const dimId = finding.dimensionId
  return {
    severity: "info",
    type: dimId ?? "quality",
    ...(dimId ? { dimensionId: dimId } : {}),
    message: finding.message,
    evidence: `quality-feature-diagnostics:${finding.ruleId}（零 LLM）`,
    relatedMemory: "",
    suggestion: "结构特征参考指标（非阻断），可结合题材节奏与六维评审按需微调",
  }
}

function collectCoveredByIdAntiAiDims(
  byId: ReadonlyMap<string, NovelReviewResult>,
): Set<AuditDimensionId> {
  const covered = new Set<AuditDimensionId>()
  for (const origin of byId.values()) {
    if (resolveReviewGateKey(origin.type) !== "anti_ai") continue
    const dimId = resolveAuditDimensionId(origin)
    if (dimId) covered.add(dimId)
  }
  return covered
}

interface ProjectEvaluatedOptions {
  readonly collectCompositeAntiAi: boolean
  readonly collectAntiAiMech: boolean
  readonly antiAiSeverity: "error" | "warning"
}

function projectAntiAiMechFinding(
  rf: RuleFinding,
  coveredByIdAntiAiDims: ReadonlySet<AuditDimensionId>,
  seenRuleIds: Set<string>,
  options: ProjectEvaluatedOptions,
): { mapped: NovelReviewResult; isComposite: boolean; isDiagnostic: boolean } | null {
  if (!options.collectAntiAiMech || !rf.ruleId.startsWith("anti-ai-mech.")) return null
  if (rf.ruleId === "anti-ai-mech.slop-tier3") {
    if (coveredByIdAntiAiDims.has("slop_mechanical")) return null
    if (isCompositeCrossModalFinding(rf)) {
      if (!options.collectCompositeAntiAi) return null
      return {
        mapped: toCompositeAntiAiReviewResult(rf, options.antiAiSeverity),
        isComposite: true,
        isDiagnostic: false,
      }
    }
    return {
      mapped: toAntiAiMechReviewResult(rf, options.antiAiSeverity),
      isComposite: false,
      isDiagnostic: false,
    }
  }
  if (rf.ruleId.startsWith("anti-ai-mech.t19-")) {
    if (rf.ruleId === "anti-ai-mech.t19-sentence-entropy" && coveredByIdAntiAiDims.has("slop_mechanical")) {
      return null
    }
    if (seenRuleIds.has(rf.ruleId)) return null
    seenRuleIds.add(rf.ruleId)
    // T19 单因子统计告警保持非阻断遥测/诊断态（跨模态/双因子/极端自复读由 slop-tier3 升格进入主 findings）
    return {
      mapped: toAntiAiMechReviewResult(rf, options.antiAiSeverity),
      isComposite: false,
      isDiagnostic: true,
    }
  }
  if (rf.dimensionId && coveredByIdAntiAiDims.has(rf.dimensionId)) {
    return null
  }
  if (seenRuleIds.has(rf.ruleId)) return null
  seenRuleIds.add(rf.ruleId)
  return {
    mapped: toAntiAiMechReviewResult(rf, options.antiAiSeverity),
    isComposite: false,
    isDiagnostic: false,
  }
}

function projectEvaluatedFindings(
  stackResult: ReturnType<typeof runRuleStack>,
  byId: ReadonlyMap<string, NovelReviewResult>,
  options?: ProjectEvaluatedOptions,
): {
  orderedFindings: NovelReviewResult[]
  extraCompositeAntiAiFindings: NovelReviewResult[]
  extraAntiAiFindings: NovelReviewResult[]
  diagnosticFindings: NovelReviewResult[]
} {
  const orderedFindings: NovelReviewResult[] = []
  const extraCompositeAntiAiFindings: NovelReviewResult[] = []
  const extraAntiAiFindings: NovelReviewResult[] = []
  const diagnosticFindings: NovelReviewResult[] = []
  const coveredByIdAntiAiDims = collectCoveredByIdAntiAiDims(byId)
  const seenRuleIds = new Set<string>()
  for (const outcome of stackResult.outcomes) {
    if (!outcome.evaluated) continue
    for (const rf of outcome.findings) {
      const origin = byId.get(rf.ruleId)
      if (origin) {
        orderedFindings.push(rf.escalated ? { ...origin, severity: "error" } : origin)
        continue
      }
      if (isQualityDiagnosticRule(rf.ruleId) && rf.severity === "info") {
        diagnosticFindings.push(toQualityDiagnosticReviewResult(rf))
        continue
      }
      if (!options) continue
      const projected = projectAntiAiMechFinding(rf, coveredByIdAntiAiDims, seenRuleIds, options)
      if (!projected) continue
      if (projected.isDiagnostic) {
        diagnosticFindings.push(projected.mapped)
        continue
      }
      if (projected.isComposite) extraCompositeAntiAiFindings.push(projected.mapped)
      extraAntiAiFindings.push(projected.mapped)
      orderedFindings.push(projected.mapped)
    }
  }
  return { orderedFindings, extraCompositeAntiAiFindings, extraAntiAiFindings, diagnosticFindings }
}

/**
 * 从 T24 `StackRunResult` 提取规则栈评估摘要与非阻断 Quality 特征诊断（零 IO 零 LLM），
 * 供 `deep-chapter-review` 等上层编排消费。
 */
export function summarizeRuleStackEvaluation(
  stackResult: StackRunResult,
  preProjectedDiagnostics?: readonly NovelReviewResult[],
): {
  summary: RuleStackEvalSummary
  qualityDiagnostics: NovelReviewResult[]
} {
  const qualityDiagnostics = preProjectedDiagnostics
    ? preProjectedDiagnostics.filter((d) => d.evidence.startsWith("quality-feature-diagnostics:"))
    : stackResult.allFindings
        .filter((f) => isQualityDiagnosticRule(f.ruleId) && f.severity === "info")
        .map(toQualityDiagnosticReviewResult)
  return {
    summary: {
      verdicts: stackResult.verdicts,
      shortCircuited: stackResult.shortCircuited,
      shortCircuitGate: stackResult.shortCircuitGate,
      executedRuleCount: stackResult.executedRuleCount,
      escalatedCount: stackResult.escalatedCount,
      findingCount: stackResult.allFindings.length,
      qualityDiagnosticCount: qualityDiagnostics.length,
    },
    qualityDiagnostics,
  }
}

/**
 * 机械预检阶段 T24 核心规则包真接线：
 *   - 单次 `precomputeTextFeatures(chapterContent)`；
 *   - 通过 `composeCoreRulePacks` 装配 `pack.continuity` + `pack.anti-ai-mech`；
 *   - 与 P0/P1 预检 findings 经 `combinePacks` + `runRuleStack` 统一求值与 P0>P1 短路裁剪。
 */
export function evaluatePreflightWithCorePacks(
  input: PreflightCorePackEvalInput,
): PreflightCorePackEvalResult {
  const sharedFeatures = input.sharedFeatures ?? precomputeTextFeatures(input.chapterContent)
  const corePacks = composeCoreRulePacks({
    chapterContent: input.chapterContent,
    precomputedFeatures: sharedFeatures,
    continuity: {
      ...EMPTY_CONTINUITY_INPUT,
      precomputedFindings: input.rawContinuityFindings ?? [],
    },
    ...(input.antiAiPool ? { pool: input.antiAiPool } : {}),
    ...(input.characterNames ? { characterNames: input.characterNames } : {}),
    antiAiMode: input.antiAiMode,
    escalateCompositeToError: input.antiAiMode !== "off",
  })

  const preflightCorePacks = corePacks.filter(
    (p) => p.id === CONTINUITY_PACK_ID || p.id === ANTI_AI_MECH_PACK_ID,
  )
  const preMechanical = [...input.p0Results, ...input.slopBlocking, ...input.behaviorReview]
  const gateOverrides: GateKey[] = [
    ...input.p0Results.map(() => "consistency" as const),
    ...input.slopBlocking.map(() => "anti_ai" as const),
    ...input.behaviorReview.map(() => "anti_ai" as const),
  ]
  const { packs: reviewPacks, byId } = buildReviewFindingPacks(preMechanical, gateOverrides)
  const stackResult = runRuleStack(combinePacks([...preflightCorePacks, ...reviewPacks]), {
    isFinale: Boolean(input.isFinale),
  })

  const antiAiSeverity: "error" | "warning" = input.antiAiMode === "block" ? "error" : "warning"
  const { orderedFindings, extraCompositeAntiAiFindings, extraAntiAiFindings, diagnosticFindings } =
    projectEvaluatedFindings(stackResult, byId, {
      collectCompositeAntiAi: input.slopBlocking.length === 0 && input.antiAiMode !== "off",
      collectAntiAiMech: input.antiAiMode !== "off",
      antiAiSeverity,
    })

  return {
    sharedFeatures,
    extraCompositeAntiAiFindings,
    extraAntiAiFindings,
    evaluation: {
      stackResult,
      orderedFindings,
      diagnosticFindings,
      escalatedCount: stackResult.escalatedCount,
    },
  }
}

/**
 * 语义与六维后评估阶段 T24 核心规则包真接线：
 *   - 复用预检阶段共享 `SharedTextFeatures`（未提供时单次预计算，不重扫正文）；
 *   - 将 LLM 反 AI findings 投影进 `pack.anti-ai-llm`，将 `sixDimResults` + 共享特征喂入 `pack.quality-six-dim`；
 *   - 与综合 findings 经 `combinePacks` + `runRuleStack` 统一求值与优先级排序，并暴露非阻断 `diagnosticFindings`。
 */
export function evaluatePostReviewWithCorePacks(
  input: PostReviewCorePackEvalInput,
): RuleStackReviewEvaluation {
  const sharedFeatures = input.sharedFeatures ?? precomputeTextFeatures(input.chapterContent)
  const antiAiLlmInputs: AntiAiLlmFindingInput[] = input.llmFindings
    .filter((f) => resolveReviewGateKey(f.type) === "anti_ai")
    .map((f) => ({
      severity: f.severity,
      type: f.dimensionId ?? f.type,
      message: f.message,
    }))

  const corePacks = composeCoreRulePacks({
    chapterContent: input.chapterContent,
    precomputedFeatures: sharedFeatures,
    continuity: {
      ...EMPTY_CONTINUITY_INPUT,
      precomputedFindings: [],
    },
    llmFindings: antiAiLlmInputs,
    sixDimResults: input.sixDimResults ?? {},
    ...(input.genre ? { genre: input.genre } : {}),
    antiAiMode: "off",
  })

  const postCorePacks = corePacks.filter(
    (p) => p.id === ANTI_AI_LLM_PACK_ID || p.id === QUALITY_SIX_DIM_PACK_ID,
  )
  const { packs: reviewPacks, byId } = buildReviewFindingPacks(
    input.combinedFindings,
    input.gateOverrides,
  )
  const stackResult = runRuleStack(combinePacks([...reviewPacks, ...postCorePacks]), {
    isFinale: Boolean(input.isFinale),
  })
  const { orderedFindings, diagnosticFindings } = projectEvaluatedFindings(stackResult, byId)
  return {
    stackResult,
    orderedFindings,
    diagnosticFindings,
    escalatedCount: stackResult.escalatedCount,
  }
}
