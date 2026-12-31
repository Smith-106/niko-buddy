// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * unified-mechanical-gate.ts — API 与 MCP 共用的零 LLM、只读机械门控统一运行器（#171.1a）。
 *
 * 职责边界：
 * 1. 严格只读（零磁盘写），封装 MCP 7 守卫 + 合规原创度护栏统一协议，供 `mcp/mechanical-gate.ts`
 *    与 `novel/chapter/deep-chapter-review.ts` 共用，消除双轨漂移。
 * 2. 严守门控优先级 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`：
 *    - 任意 P0 error 必将 `blockingGate` 置为 `"consistency"`，不可被 P1/P2 翻转；
 *    - 仅 P1 error 时 `blockingGate` 为 `"anti_ai"`；
 *    - `quality.status` 恒为 `"pending"`，`verdict` 永不返回冒充语义审查通过的 `"pass"`。
 */

import { readFile } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import type { SecrecyLockRule as SecrecyLockRuleCore } from "../canon/secrecy-locks"
import { evaluateWorldBlueprintAxioms } from "../canon/world-constraint-gate"
import { loadCharacterStates, type CharacterStateStore } from "../character/character-state"
import type { CompliancePlatform } from "../de-ai/compliance-originality-guard"
import { extractDeAiChapterBody, type DeAiDetectResult } from "../de-ai/de-ai-adapter"
import {
  evaluateBookRulesMechanicalPreflight,
  loadBookRulesReadOnly,
  type BookRules,
  type RuleFinding,
} from "../planning/book-rules"
import { runCanonicalTermsMechanicalGuard } from "../planning/canonical-terms"
import { loadWorldBlueprintReadOnly, type WorldBlueprint } from "../planning/world-blueprint"
import type { GenreProfile } from "../genre-profile"
import type {
  PipelineRecipeV1,
  ResolvedPipelineRecipe,
} from "../control-plane/pipeline-recipe"
import type { WorkflowConfig } from "../control-plane/workflow-config-store"
import { runContinuityMechanicalPreflight, type NovelReviewResult } from "./review-adapter"
import {
  SOCIAL_ADDRESS_RULES_FILE,
  evaluateSocialAddressGate,
  loadSocialAddressRulesReadOnly,
  type SocialAddressRule,
} from "./social-address-gate"
import type { ZeroFrameSeamReport } from "./zero-frame-seam-verifier"
import {
  defaultEvaluateDeclarativeInvariantsGuard,
  defaultEvaluateSecrecyLocksGuard,
  defaultEvaluateSpatiotemporalGuard,
  defaultEvaluateZeroFrameSeamGuard,
  evaluateComplianceGuard,
  isStrictMissingFileError,
  loadOptionalWorkflowConfigReadOnly,
  resolveRecipeAndGenre,
} from "./unified-mechanical-gate-helpers"

export { isStrictMissingFileError }

export interface UnifiedMechanicalGateGuards {
  readonly continuity?: boolean
  readonly bookRules?: boolean
  readonly worldBlueprint?: boolean
  readonly declarativeInvariants?: boolean
  readonly secrecyLocks?: boolean
  readonly spatiotemporal?: boolean
  readonly zeroFrameSeam?: boolean
  readonly complianceOriginality?: boolean
  readonly canonicalTerms?: boolean
  readonly socialAddress?: boolean
}

export interface UnifiedMechanicalGateIssue {
  priority: "P0" | "P1"
  gate: "consistency" | "anti_ai"
  severity: "error" | "warning" | "info"
  type: string
  message: string
  evidence: string
  suggestion: string
  continuityMeta?: NovelReviewResult["continuityMeta"]
}

export interface UnifiedMechanicalGateBucketSummary {
  priority: "P0" | "P1"
  status: "failed" | "warning" | "mechanical_passed_pending_semantic"
  verdict: "fail" | "warning" | "pending"
  errorCount: number
  warningCount: number
  infoCount: number
  issues: UnifiedMechanicalGateIssue[]
}

export interface UnifiedMechanicalQualityGateSummary {
  priority: "P2"
  status: "pending"
  verdict: "pending"
  note: string
}

export interface UnifiedMechanicalGateSummary {
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  blockingGate: "consistency" | "anti_ai" | null
  p0ErrorCount: number
  p0WarningCount: number
  p1ErrorCount: number
  p1WarningCount: number
  p2Status: "pending"
  nextAction: string
}

export interface UnifiedMechanicalGateInput {
  projectPath: string
  text: string
  chapterNumber?: number
  genre?: string
  characterNames?: readonly string[]
  platform?: CompliancePlatform
  customRedlines?: readonly string[]
  previousChapterContent?: string
  /** 可选是否启用跨章零帧衔接核验（默认 true）。 */
  includeSeamCheck?: boolean
  /** 可选是否返回非阻断过程库审计发现（默认 true；MCP compact 模式传 false 以消除全书历史噪声）。 */
  includeNonBlockingAudit?: boolean
  /** 细粒度 7 守卫 + 合规原创度开关（全部默认 true）。 */
  guards?: UnifiedMechanicalGateGuards
  /** 调用方已预计算并希望并入统一门控的额外 P0 / P1 结果（如 world_sample / factCheck）。 */
  extraP0Results?: readonly NovelReviewResult[]
  extraP1Results?: readonly NovelReviewResult[]
  socialAddressRules?: readonly SocialAddressRule[]
  socialAddressContext?: "public" | "private"
  /** 可选项目工作流配置（用于解析 PipelineRecipe / GenreProfile）。 */
  workflowConfig?: WorkflowConfig | null
  /** 可选显式 PipelineRecipe（优先于 workflowConfig.recipe）。 */
  recipe?: PipelineRecipeV1
  /** 可选分卷标识（用于命中 recipe.volumeOverrides）。 */
  volumeId?: string | number
}

export interface UnifiedMechanicalGateDeps {
  readFileText?: (path: string) => Promise<string>
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  runContinuityPreflight?: (
    projectPath: string,
    chapterNumber: number | undefined,
    options?: {
      chapterText?: string
      readOnly?: boolean
      includeNonBlockingAudit?: boolean
    },
  ) => Promise<NovelReviewResult[]>
  loadCharacterNames?: (projectPath: string) => Promise<string[]>
  /** 可选共享角色状态 Promise（避免默认路径重复读盘）。 */
  sharedCharStorePromise?: Promise<CharacterStateStore>
  /** 可选外部守卫评估器（供 MCP 复用带 mtime 缓存的只读实现）。 */
  evaluateDeclarativeInvariantsGuard?: (
    projectPath: string,
    body: string,
    chapterNumber: number | undefined,
    readFileText: (path: string) => Promise<string>,
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>,
  ) => Promise<{ reviewResults: NovelReviewResult[]; loadError?: string }>
  evaluateSecrecyLocksGuard?: (
    projectPath: string,
    body: string,
    chapterNumber: number | undefined,
    readFileText: (path: string) => Promise<string>,
  ) => Promise<{ reviewResults: NovelReviewResult[]; activeLocks: SecrecyLockRuleCore[]; loadError?: string }>
  evaluateSpatiotemporalGuard?: (
    projectPath: string,
    body: string,
    chapterNumber: number | undefined,
    readFileText: (path: string) => Promise<string>,
    options?: {
      listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
      characterStatesPromise?: Promise<CharacterStateStore | null>
      previousChapterContent?: string
    },
  ) => Promise<{ p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[]; loadError?: string }>
  evaluateZeroFrameSeamGuard?: (
    projectPath: string,
    body: string,
    chapterNumber: number | undefined,
    readFileText: (path: string) => Promise<string>,
    options?: {
      previousChapterContent?: string
      /** 可选是否启用跨章零帧衔接核验（默认 true）。 */
  includeSeamCheck?: boolean
  /** 可选是否返回非阻断过程库审计发现（默认 true；MCP compact 模式传 false 以消除全书历史噪声）。 */
  includeNonBlockingAudit?: boolean
      knownCharacters?: readonly string[]
      activeSecrecyLocks?: readonly SecrecyLockRuleCore[]
      listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
    },
  ) => Promise<{
    report?: ZeroFrameSeamReport
    p0ReviewResults: NovelReviewResult[]
    p1ReviewResults: NovelReviewResult[]
  }>
}

export interface UnifiedMechanicalGateResult {
  body: string
  characterNames: string[]
  bookRulesLoad: Awaited<ReturnType<typeof loadBookRulesReadOnly>>
  bookRulesMetric: {
    loaded: boolean
    verdict: "comply" | "violate"
    findings: RuleFinding[]
    schemaErrors?: Awaited<ReturnType<typeof loadBookRulesReadOnly>>["schemaErrors"]
  }
  worldBlueprintLoad: Awaited<ReturnType<typeof loadWorldBlueprintReadOnly>>
  continuityResults: NovelReviewResult[]
  bookRulesReviewResults: NovelReviewResult[]
  worldBlueprintReviewResults: NovelReviewResult[]
  invariantsReviewResults: NovelReviewResult[]
  canonicalTermsReviewResults: NovelReviewResult[]
  socialAddressReviewResults: NovelReviewResult[]
  secrecyLocksReviewResults: NovelReviewResult[]
  spatiotemporalP0Results: NovelReviewResult[]
  spatiotemporalP1Results: NovelReviewResult[]
  zeroFrameSeamP0Results: NovelReviewResult[]
  zeroFrameSeamP1Results: NovelReviewResult[]
  complianceP0Results: NovelReviewResult[]
  complianceP1Results: NovelReviewResult[]
  loadFailures: NovelReviewResult[]
  zeroFrameSeam?: ZeroFrameSeamReport
  p0ReviewResults: NovelReviewResult[]
  p1ReviewResults: NovelReviewResult[]
  p0Issues: UnifiedMechanicalGateIssue[]
  p1Issues: UnifiedMechanicalGateIssue[]
  consistencyBucket: UnifiedMechanicalGateBucketSummary
  antiAiBucket: UnifiedMechanicalGateBucketSummary
  qualityGate: UnifiedMechanicalQualityGateSummary
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  blockingGate: "consistency" | "anti_ai" | null
  dedupedIssues: UnifiedMechanicalGateIssue[]
  summary: UnifiedMechanicalGateSummary
  enabledGuards: Required<Omit<UnifiedMechanicalGateGuards, "canonicalTerms" | "socialAddress">>
  /** 由入参 genre / PipelineRecipe / GenreProfile 归一化得到的有效题材名。 */
  resolvedGenre?: string
  /** 解析后的 GenreProfile（供下游 De-AI / 审查消费）。 */
  genreProfile?: GenreProfile
  /** 解析后的 PipelineRecipe（按卷覆写合并后，且保持 consistencyHardGateLocked: true）。 */
  resolvedRecipe?: ResolvedPipelineRecipe
}

function severityRank(severity: "error" | "warning" | "info"): number {
  if (severity === "error") return 0
  if (severity === "warning") return 1
  return 2
}

function priorityRank(priority: "P0" | "P1"): number {
  return priority === "P0" ? 0 : 1
}

export function makeMechanicalLoadError(
  source: string,
  relatedMemory: string,
  detail: string,
): NovelReviewResult {
  return {
    severity: "error",
    type: "consistency_mechanical",
    message: `${source}加载失败（已按 Fail-Closed 阻断）：${detail}`,
    evidence: `mechanical_gate_load_error (${relatedMemory}): ${detail}`,
    relatedMemory,
    suggestion: `请检查并修复 ${relatedMemory} 的读取权限或 JSON 格式后重跑 gate.check_mechanical`,
  }
}

export function dedupeMechanicalIssues(
  issues: readonly UnifiedMechanicalGateIssue[],
): UnifiedMechanicalGateIssue[] {
  const sorted = [...issues].sort(
    (a, b) => priorityRank(a.priority) - priorityRank(b.priority) || severityRank(a.severity) - severityRank(b.severity),
  )
  const byKey = new Map<string, UnifiedMechanicalGateIssue>()
  const result: UnifiedMechanicalGateIssue[] = []
  for (const issue of sorted) {
    const key = `${issue.priority}\0${issue.gate}\0${issue.type}\0${(issue.message ?? "").trim()}\0${(issue.evidence ?? "").trim()}`
    const existing = byKey.get(key)
    if (!existing) {
      const cloned: UnifiedMechanicalGateIssue = { ...issue }
      byKey.set(key, cloned)
      result.push(cloned)
    } else if (!existing.continuityMeta && issue.continuityMeta) {
      existing.continuityMeta = issue.continuityMeta
    }
  }
  return result
}

export function resolveUnifiedMechanicalNextAction(
  verdict: UnifiedMechanicalGateSummary["verdict"],
  blockingGate: UnifiedMechanicalGateSummary["blockingGate"],
): string {
  if (blockingGate === "consistency") return "fix_p0_consistency_then_recheck"
  if (blockingGate === "anti_ai") return "fix_p1_anti_ai_then_recheck"
  if (verdict === "warning") return "review_warnings_then_semantic_review"
  return "proceed_to_p2_semantic_review"
}

export function summarizeMechanicalBucket(
  priority: "P0" | "P1",
  issues: readonly UnifiedMechanicalGateIssue[],
): UnifiedMechanicalGateBucketSummary {
  const sorted = [...issues].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
  const errorCount = sorted.filter((i) => i.severity === "error").length
  const warningCount = sorted.filter((i) => i.severity === "warning").length
  const infoCount = sorted.filter((i) => i.severity === "info").length
  const status: UnifiedMechanicalGateBucketSummary["status"] =
    errorCount > 0
      ? "failed"
      : warningCount > 0
        ? "warning"
        : "mechanical_passed_pending_semantic"
  const verdict: UnifiedMechanicalGateBucketSummary["verdict"] =
    errorCount > 0 ? "fail" : warningCount > 0 ? "warning" : "pending"
  return { priority, status, verdict, errorCount, warningCount, infoCount, issues: sorted }
}

export function summarizeUnifiedMechanicalBuckets(
  p0Issues: readonly UnifiedMechanicalGateIssue[],
  p1ReviewResults: readonly NovelReviewResult[],
): {
  consistencyBucket: UnifiedMechanicalGateBucketSummary
  antiAiBucket: UnifiedMechanicalGateBucketSummary
  qualityGate: UnifiedMechanicalQualityGateSummary
  blockingGate: "consistency" | "anti_ai" | null
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  dedupedIssues: UnifiedMechanicalGateIssue[]
  summary: UnifiedMechanicalGateSummary
  p1Issues: UnifiedMechanicalGateIssue[]
} {
  const p1Issues: UnifiedMechanicalGateIssue[] = p1ReviewResults.map((r) => ({
    priority: "P1",
    gate: "anti_ai",
    severity: r.severity,
    type: r.type,
    message: r.message,
    evidence: r.evidence,
    suggestion: r.suggestion,
  }))
  const consistencyBucket = summarizeMechanicalBucket("P0", p0Issues)
  const antiAiBucket = summarizeMechanicalBucket("P1", p1Issues)
  const qualityGate: UnifiedMechanicalQualityGateSummary = {
    priority: "P2",
    status: "pending",
    verdict: "pending",
    note: "质量门控 (P2) 需经语义审查评估；本次仅完成零 LLM 机械预检，未执行语义审查。",
  }
  const blockingGate: "consistency" | "anti_ai" | null =
    consistencyBucket.errorCount > 0
      ? "consistency"
      : antiAiBucket.errorCount > 0
        ? "anti_ai"
        : null
  const hasAnyWarning = consistencyBucket.warningCount > 0 || antiAiBucket.warningCount > 0
  const verdict: "fail" | "warning" | "mechanical_pass_pending_semantic" =
    blockingGate !== null ? "fail" : hasAnyWarning ? "warning" : "mechanical_pass_pending_semantic"
  const dedupedIssues = dedupeMechanicalIssues([...consistencyBucket.issues, ...antiAiBucket.issues])
  const summary: UnifiedMechanicalGateSummary = {
    verdict,
    blockingGate,
    p0ErrorCount: dedupedIssues.filter((i) => i.priority === "P0" && i.severity === "error").length,
    p0WarningCount: dedupedIssues.filter((i) => i.priority === "P0" && i.severity === "warning").length,
    p1ErrorCount: dedupedIssues.filter((i) => i.priority === "P1" && i.severity === "error").length,
    p1WarningCount: dedupedIssues.filter((i) => i.priority === "P1" && i.severity === "warning").length,
    p2Status: "pending",
    nextAction: resolveUnifiedMechanicalNextAction(verdict, blockingGate),
  }
  return {
    consistencyBucket,
    antiAiBucket,
    qualityGate,
    blockingGate,
    verdict,
    dedupedIssues,
    summary,
    p1Issues,
  }
}

export function resolveBookRulesGateMetric(
  bookRulesLoad: Awaited<ReturnType<typeof loadBookRulesReadOnly>>,
  bookRulesValidation: ReturnType<typeof evaluateBookRulesMechanicalPreflight>["validation"],
): UnifiedMechanicalGateResult["bookRulesMetric"] {
  const hasSchemaErrors = (bookRulesLoad.schemaErrors?.length ?? 0) > 0
  const hasLoadError = Boolean(bookRulesLoad.loadError)
  return {
    loaded: bookRulesLoad.loaded,
    verdict: bookRulesValidation.verdict === "violate" || hasSchemaErrors || hasLoadError ? "violate" : "comply",
    findings: bookRulesValidation.findings,
    ...(hasSchemaErrors ? { schemaErrors: bookRulesLoad.schemaErrors } : {}),
  }
}

export function applyDeAiStructuralSignals(
  deAiDetection: DeAiDetectResult,
  p1ReviewResults: NovelReviewResult[],
): void {
  const { tierAudit, repeatedOpenings = [], distanceRepetitions = [] } = deAiDetection
  if (tierAudit && (tierAudit.tier1a.hitCount > 0 || tierAudit.combinedWeightedScore >= 3)) {
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `分级去 AI 味子分警告: ${tierAudit.summary}`,
      evidence: `tier1a=${tierAudit.tier1a.hitCount}(${tierAudit.tier1a.subscore}), tier1b=${tierAudit.tier1b.hitCount}(${tierAudit.tier1b.subscore}), weighted=${tierAudit.combinedWeightedScore}`,
      relatedMemory: "",
      suggestion: "优先清理 Tier-1A 高频 AI 指纹词，并适度精简 Tier-1B 装饰性长句",
    })
  }
  if (repeatedOpenings.length > 0) {
    const top = repeatedOpenings.slice(0, 3)
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `同章段首重复 (H11): ${top.map((h) => `「${h.opening}」×${h.count}（第${h.paragraphs.join("、")}段）`).join("；")}`,
      evidence: JSON.stringify(top),
      relatedMemory: "",
      suggestion: "改写同章高频相似段落开头，避免连续或跨段采用相同句式起手",
    })
  }
  if (distanceRepetitions.length > 0) {
    const top = distanceRepetitions.slice(0, 3)
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `跨段远距句式重复 (X20): ${top.map((h) => `「${h.phrase}」×${h.count}（跨${h.maxParaGap}段：第${h.paragraphs.join("、")}段）`).join("；")}`,
      evidence: JSON.stringify(top),
      relatedMemory: "",
      suggestion: "替换远距复现的固定句式或意象短语，保持段落间表达差异",
    })
  }
}

export function buildDeAiSummaryFields(deAiDetection: DeAiDetectResult): {
  tier1aHits: number
  tier1bHits: number
  tier1ABWeightedScore: number
  repeatedOpeningCount: number
  distanceRepetitionCount: number
} {
  return {
    tier1aHits: deAiDetection.tierAudit?.tier1a.hitCount ?? 0,
    tier1bHits: deAiDetection.tierAudit?.tier1b.hitCount ?? 0,
    tier1ABWeightedScore: deAiDetection.tierAudit?.combinedWeightedScore ?? 0,
    repeatedOpeningCount: deAiDetection.repeatedOpenings?.length ?? 0,
    distanceRepetitionCount: deAiDetection.distanceRepetitions?.length ?? 0,
  }
}

export function buildDeAiSignalsMetric(deAiDetection: DeAiDetectResult): {
  tierAudit?: DeAiDetectResult["tierAudit"]
  repeatedOpenings: NonNullable<DeAiDetectResult["repeatedOpenings"]>
  distanceRepetitions: NonNullable<DeAiDetectResult["distanceRepetitions"]>
} {
  return {
    ...(deAiDetection.tierAudit ? { tierAudit: deAiDetection.tierAudit } : {}),
    repeatedOpenings: deAiDetection.repeatedOpenings ?? [],
    distanceRepetitions: deAiDetection.distanceRepetitions ?? [],
  }
}

function resolveEnabledGuards(guards?: UnifiedMechanicalGateGuards): Required<Omit<UnifiedMechanicalGateGuards, "canonicalTerms" | "socialAddress">> {
  return {
    continuity: guards?.continuity !== false,
    bookRules: guards?.bookRules !== false,
    worldBlueprint: guards?.worldBlueprint !== false,
    declarativeInvariants: guards?.declarativeInvariants !== false,
    secrecyLocks: guards?.secrecyLocks !== false,
    spatiotemporal: guards?.spatiotemporal !== false,
    zeroFrameSeam: guards?.zeroFrameSeam !== false,
    complianceOriginality: guards?.complianceOriginality !== false,
  }
}

function emptyBookRulesLoad(): Awaited<ReturnType<typeof loadBookRulesReadOnly>> {
  return {
    rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } as BookRules,
    loaded: false,
  }
}

function evaluateWorldBlueprintP0(
  blueprint: WorldBlueprint | null,
  body: string,
  chapterNumber: number | undefined,
): NovelReviewResult[] {
  const out: NovelReviewResult[] = []
  try {
    for (const f of evaluateWorldBlueprintAxioms({ text: body, blueprint, chapterNumber })) {
      out.push({
        severity: f.severity,
        type: "consistency_mechanical",
        message: f.message,
        evidence: f.evidence ?? f.ruleId,
        relatedMemory: ".novel/world-blueprint.json",
        suggestion: f.severity === "error"
          ? "违反世界观宪法硬约束，请修改正文使其满足世界宪法公理"
          : "触发世界观宪法软约束提示，请核对世界宪法设定一致性",
      })
    }
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("unified-mechanical-gate", "evaluateWorldBlueprintAxioms failed (fail-closed)", { error: detail })
    out.push(makeMechanicalLoadError("世界观蓝图宪法", ".novel/world-blueprint.json", detail))
  }
  return out
}

function resolveSharedCharStorePromise(
  input: UnifiedMechanicalGateInput,
  depsOverrides?: UnifiedMechanicalGateDeps,
): Promise<CharacterStateStore> | undefined {
  if (depsOverrides?.sharedCharStorePromise) return depsOverrides.sharedCharStorePromise
  if (
    input.characterNames === undefined
    && depsOverrides?.loadCharacterNames === undefined
    && depsOverrides?.runContinuityPreflight === undefined
  ) {
    return loadCharacterStates(input.projectPath)
  }
  return undefined
}

function runContinuityGuardLoad(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  sharedCharStorePromise: Promise<CharacterStateStore> | undefined,
  includeNonBlockingAudit: boolean,
  depsOverrides?: UnifiedMechanicalGateDeps,
): Promise<NovelReviewResult[]> {
  if (sharedCharStorePromise && !depsOverrides?.runContinuityPreflight) {
    return runContinuityMechanicalPreflight(projectPath, chapterNumber, {
      chapterText: body,
      readOnly: true,
      includeNonBlockingAudit,
      prefetchedSources: { characterStates: sharedCharStorePromise },
    })
  }
  const runner = depsOverrides?.runContinuityPreflight ?? runContinuityMechanicalPreflight
  return runner(projectPath, chapterNumber, {
    chapterText: body,
    readOnly: true,
    includeNonBlockingAudit,
  })
}

function extractTrimmedCharacterNames(store: CharacterStateStore): string[] {
  return (store.characters ?? []).map((c) => c.characterName.trim()).filter((n) => n.length > 0)
}

function resolveUnifiedGateCharacterNames(
  input: UnifiedMechanicalGateInput,
  sharedCharStorePromise: Promise<CharacterStateStore> | undefined,
  depsOverrides: UnifiedMechanicalGateDeps | undefined,
  loadFailures: NovelReviewResult[],
): Promise<string[]> {
  if (input.characterNames !== undefined) {
    return Promise.resolve([...input.characterNames].map((n) => n.trim()).filter((n) => n.length > 0))
  }
  let promise: Promise<string[]>
  if (sharedCharStorePromise) {
    promise = sharedCharStorePromise.then(extractTrimmedCharacterNames)
  } else if (depsOverrides?.loadCharacterNames) {
    promise = depsOverrides.loadCharacterNames(input.projectPath)
  } else {
    promise = loadCharacterStates(input.projectPath).then(extractTrimmedCharacterNames)
  }
  return promise.catch((err) => {
    if (!isStrictMissingFileError(err)) {
      const detail = toErrorMessage(err)
      logger.warn("unified-mechanical-gate", "loadCharacterNames failed (fail-closed)", { error: detail })
      loadFailures.push(makeMechanicalLoadError("角色状态文件", ".novel/character-states.json", detail))
    }
    return [] as string[]
  })
}

function collectGuardLoadFailures(
  loads: {
    bookRulesLoad: { loadError?: string }
    worldBlueprintLoad: { loadError?: string }
    invariantsLoad: { loadError?: string }
    secrecyLocksLoad: { loadError?: string }
    spatiotemporalLoad: { loadError?: string }
    canonicalTermsLoad: { loadError?: string }
    socialAddressLoad: { loadError?: string }
  },
  loadFailures: NovelReviewResult[],
): void {
  const entries: ReadonlyArray<readonly [string, string, string | undefined]> = [
    ["书籍治理规则文件", ".novel/book-rules.json", loads.bookRulesLoad.loadError],
    ["世界观蓝图文件", ".novel/world-blueprint.json", loads.worldBlueprintLoad.loadError],
    ["声明式不变量文件", ".novel/invariants.json", loads.invariantsLoad.loadError],
    ["信息差保密锁文件", ".novel/secrecy-locks.json", loads.secrecyLocksLoad.loadError],
    ["世界地理拓扑文件", ".novel/world-topology.json", loads.spatiotemporalLoad.loadError],
    ["权威词典文件", ".novel/canonical-terms.json", loads.canonicalTermsLoad.loadError],
    ["有向称谓规则文件", SOCIAL_ADDRESS_RULES_FILE, loads.socialAddressLoad.loadError],
  ]
  for (const [source, relatedMemory, loadError] of entries) {
    if (loadError) loadFailures.push(makeMechanicalLoadError(source, relatedMemory, loadError))
  }
}

async function loadUnifiedGateGuards(params: {
  input: UnifiedMechanicalGateInput
  body: string
  chapterNumber: number | undefined
  enabledGuards: Required<Omit<UnifiedMechanicalGateGuards, "canonicalTerms" | "socialAddress">>
  readFileText: (path: string) => Promise<string>
  depsOverrides?: UnifiedMechanicalGateDeps
}) {
  const { input, body, chapterNumber, enabledGuards, readFileText, depsOverrides } = params
  const listChapters = depsOverrides?.listChapters
  const loadFailures: NovelReviewResult[] = []
  const sharedCharStorePromise = resolveSharedCharStorePromise(input, depsOverrides)
  const invariantsEval = depsOverrides?.evaluateDeclarativeInvariantsGuard ?? defaultEvaluateDeclarativeInvariantsGuard
  const secrecyEval = depsOverrides?.evaluateSecrecyLocksGuard ?? defaultEvaluateSecrecyLocksGuard
  const spatioEval = depsOverrides?.evaluateSpatiotemporalGuard ?? defaultEvaluateSpatiotemporalGuard
  const seamEval = depsOverrides?.evaluateZeroFrameSeamGuard ?? defaultEvaluateZeroFrameSeamGuard
  const shouldLoadSocialAddress = input.guards?.socialAddress !== false && input.socialAddressRules === undefined
  const shouldLoadWorkflowConfig = input.workflowConfig === undefined && input.recipe === undefined

  const [
    continuityResults,
    bookRulesLoad,
    worldBlueprintLoad,
    invariantsLoad,
    secrecyLocksLoad,
    spatiotemporalLoad,
    characterNames,
    canonicalTermsLoad,
    socialAddressLoad,
    diskWorkflowConfig,
  ] = await Promise.all([
      enabledGuards.continuity
        ? runContinuityGuardLoad(
            input.projectPath,
            body,
            chapterNumber,
            sharedCharStorePromise,
            input.includeNonBlockingAudit !== false,
            depsOverrides,
          )
        : Promise.resolve([] as NovelReviewResult[]),
      enabledGuards.bookRules
        ? loadBookRulesReadOnly(input.projectPath, readFileText, { failOnCorrupt: true })
        : Promise.resolve(emptyBookRulesLoad()),
      enabledGuards.worldBlueprint
        ? loadWorldBlueprintReadOnly(input.projectPath, readFileText, { failOnCorrupt: true })
        : Promise.resolve({ blueprint: null, loaded: false } as Awaited<ReturnType<typeof loadWorldBlueprintReadOnly>>),
      enabledGuards.declarativeInvariants
        ? invariantsEval(input.projectPath, body, chapterNumber, readFileText, listChapters)
        : Promise.resolve({ reviewResults: [] as NovelReviewResult[], loadError: undefined as string | undefined }),
      enabledGuards.secrecyLocks
        ? secrecyEval(input.projectPath, body, chapterNumber, readFileText)
        : Promise.resolve({ reviewResults: [] as NovelReviewResult[], activeLocks: [] as SecrecyLockRuleCore[], loadError: undefined as string | undefined }),
      enabledGuards.spatiotemporal
        ? spatioEval(input.projectPath, body, chapterNumber, readFileText, {
            listChapters,
            characterStatesPromise: sharedCharStorePromise,
            previousChapterContent: input.previousChapterContent,
          })
        : Promise.resolve({ p0ReviewResults: [] as NovelReviewResult[], p1ReviewResults: [] as NovelReviewResult[], loadError: undefined as string | undefined }),
      resolveUnifiedGateCharacterNames(input, sharedCharStorePromise, depsOverrides, loadFailures),
      runCanonicalTermsMechanicalGuard(input.projectPath, body, readFileText, input.guards?.canonicalTerms !== false),
      shouldLoadSocialAddress
        ? loadSocialAddressRulesReadOnly(input.projectPath, readFileText)
        : Promise.resolve({} as Awaited<ReturnType<typeof loadSocialAddressRulesReadOnly>>),
      shouldLoadWorkflowConfig
        ? loadOptionalWorkflowConfigReadOnly(input.projectPath, readFileText)
        : Promise.resolve(undefined),
    ])

  collectGuardLoadFailures(
    {
      bookRulesLoad,
      worldBlueprintLoad,
      invariantsLoad,
      secrecyLocksLoad,
      spatiotemporalLoad,
      canonicalTermsLoad,
      socialAddressLoad,
    },
    loadFailures,
  )

  const zeroFrameSeamLoad = enabledGuards.zeroFrameSeam && input.includeSeamCheck !== false
    ? await seamEval(input.projectPath, body, chapterNumber, readFileText, {
        previousChapterContent: input.previousChapterContent,
        includeSeamCheck: input.includeSeamCheck,
        knownCharacters: characterNames,
        activeSecrecyLocks: secrecyLocksLoad.activeLocks,
        listChapters,
      })
    : { p0ReviewResults: [] as NovelReviewResult[], p1ReviewResults: [] as NovelReviewResult[] }

  return {
    continuityResults,
    bookRulesLoad,
    worldBlueprintLoad,
    invariantsLoad,
    canonicalTermsLoad,
    socialAddressLoad,
    diskWorkflowConfig,
    secrecyLocksLoad,
    spatiotemporalLoad,
    zeroFrameSeamLoad,
    characterNames,
    loadFailures,
  }
}

/**
 * 统一只读 7 守卫机械门控运行器（API 深度审稿 + MCP `gate.check_mechanical` 共享内核）。
 * 零 LLM、零写盘，严守 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`。
 */
export async function runUnifiedMechanicalGate(
  input: UnifiedMechanicalGateInput,
  depsOverrides?: UnifiedMechanicalGateDeps,
): Promise<UnifiedMechanicalGateResult> {
  const readFileText = depsOverrides?.readFileText ?? ((path: string) => readFile(path))
  const enabledGuards = resolveEnabledGuards(input.guards)
  const rawText = input.text ?? ""
  const extracted = extractDeAiChapterBody(rawText)
  const body = extracted.trim().length > 0 ? extracted : rawText
  const chapterNumber =
    typeof input.chapterNumber === "number" && Number.isInteger(input.chapterNumber) && input.chapterNumber >= 1
      ? input.chapterNumber
      : undefined
  const loaded = await loadUnifiedGateGuards({ input, body, chapterNumber, enabledGuards, readFileText, depsOverrides })

  const { validation: bookRulesValidation, reviewResults: bookRulesReviewResults } = enabledGuards.bookRules
    ? evaluateBookRulesMechanicalPreflight(
        loaded.bookRulesLoad.rules,
        body,
        loaded.characterNames,
        loaded.bookRulesLoad.loaded,
        loaded.bookRulesLoad.schemaErrors,
        chapterNumber,
      )
    : { validation: { verdict: "comply" as const, findings: [] as RuleFinding[] }, reviewResults: [] as NovelReviewResult[] }
  const bookRulesMetric = resolveBookRulesGateMetric(loaded.bookRulesLoad, bookRulesValidation)
  const worldBlueprintReviewResults = enabledGuards.worldBlueprint
    ? evaluateWorldBlueprintP0(loaded.worldBlueprintLoad.blueprint, body, chapterNumber)
    : []
  const recipeContext = resolveRecipeAndGenre(input, loaded.diskWorkflowConfig)
  const complianceOutcome = enabledGuards.complianceOriginality
    ? evaluateComplianceGuard(body, recipeContext.resolvedGenre, input.platform, input.customRedlines)
    : { p0ReviewResults: [] as NovelReviewResult[], p1ReviewResults: [] as NovelReviewResult[] }
  const effectiveSocialAddressRules = input.socialAddressRules ?? loaded.socialAddressLoad.store?.rules
  const effectiveSocialAddressContext =
    input.socialAddressContext ?? loaded.socialAddressLoad.store?.defaultContext
  const socialAddressOutcome = evaluateSocialAddressGate({
    text: body,
    rules: effectiveSocialAddressRules,
    chapterNumber,
    sceneContext: effectiveSocialAddressContext,
    knownCharacters: loaded.characterNames,
    enabled: input.guards?.socialAddress,
  })

  const p0ReviewResults: NovelReviewResult[] = [
    ...loaded.continuityResults,
    ...loaded.loadFailures,
    ...loaded.invariantsLoad.reviewResults,
    ...loaded.canonicalTermsLoad.p0ReviewResults,
    ...socialAddressOutcome.p0ReviewResults,
    ...loaded.secrecyLocksLoad.reviewResults,
    ...loaded.spatiotemporalLoad.p0ReviewResults,
    ...loaded.zeroFrameSeamLoad.p0ReviewResults,
    ...bookRulesReviewResults,
    ...worldBlueprintReviewResults,
    ...complianceOutcome.p0ReviewResults,
    ...(input.extraP0Results ?? []),
  ]
  const p1ReviewResults: NovelReviewResult[] = [
    ...loaded.spatiotemporalLoad.p1ReviewResults,
    ...loaded.zeroFrameSeamLoad.p1ReviewResults,
    ...complianceOutcome.p1ReviewResults,
    ...socialAddressOutcome.p1ReviewResults,
    ...(input.extraP1Results ?? []),
  ]
  const p0Issues: UnifiedMechanicalGateIssue[] = p0ReviewResults.map((r) => ({
    priority: "P0",
    gate: "consistency",
    severity: r.severity,
    type: r.type,
    message: r.message,
    evidence: r.evidence,
    suggestion: r.suggestion,
    ...(r.continuityMeta ? { continuityMeta: r.continuityMeta } : {}),
  }))

  const buckets = summarizeUnifiedMechanicalBuckets(p0Issues, p1ReviewResults)
  return {
    body,
    characterNames: loaded.characterNames,
    bookRulesLoad: loaded.bookRulesLoad,
    bookRulesMetric,
    worldBlueprintLoad: loaded.worldBlueprintLoad,
    continuityResults: loaded.continuityResults,
    bookRulesReviewResults,
    worldBlueprintReviewResults,
    invariantsReviewResults: loaded.invariantsLoad.reviewResults,
    canonicalTermsReviewResults: loaded.canonicalTermsLoad.p0ReviewResults,
    socialAddressReviewResults: socialAddressOutcome.allReviewResults,
    secrecyLocksReviewResults: loaded.secrecyLocksLoad.reviewResults,
    spatiotemporalP0Results: loaded.spatiotemporalLoad.p0ReviewResults,
    spatiotemporalP1Results: loaded.spatiotemporalLoad.p1ReviewResults,
    zeroFrameSeamP0Results: loaded.zeroFrameSeamLoad.p0ReviewResults,
    zeroFrameSeamP1Results: loaded.zeroFrameSeamLoad.p1ReviewResults,
    complianceP0Results: complianceOutcome.p0ReviewResults,
    complianceP1Results: complianceOutcome.p1ReviewResults,
    loadFailures: loaded.loadFailures,
    zeroFrameSeam: loaded.zeroFrameSeamLoad.report,
    p0ReviewResults,
    p1ReviewResults,
    p0Issues,
    ...buckets,
    enabledGuards,
    ...(recipeContext.resolvedGenre ? { resolvedGenre: recipeContext.resolvedGenre } : {}),
    ...(recipeContext.genreProfile ? { genreProfile: recipeContext.genreProfile } : {}),
    ...(recipeContext.resolvedRecipe ? { resolvedRecipe: recipeContext.resolvedRecipe } : {}),
  }
}
