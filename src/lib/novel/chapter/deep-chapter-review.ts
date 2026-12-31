/**
 * deep-chapter-review — 全书审查执行子模块（arch-risk W4 god-object 拆分）。
 *
 * 从 deep-chapter-generation.ts 抽出的独立导出函数 runFullReviewWithSixDim：
 * reviewChapter + 6-dim 并发审查 + 机械预检。主文件只做编排——审查执行逻辑
 * 独立可测，不再埋在编排体里。
 */

import { combineAbortSignals } from "@/lib/llm-client"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { formatStageThinking } from "./chapter-utils"
import type { ContextPack } from "../context/context-engine"
import { runBookRulesMechanicalPreflight } from "../planning/book-rules"
import type { WorldSampleEntry } from "../memory/asset-library"
import { loadAssetLibraryArtifact } from "../memory/asset-library-store"
import {
  combinePacks,
  runRuleStack,
  type RuleFinding,
  type RulePackDefinition,
  type StackRunResult,
} from "../governance/rule-stack"
import { loadAcceptedTrainingRulePackFromProposals } from "./accept-draft-with-ingest"
import { buildWorldBlueprintAxiomPack, buildWorldConstraintPack } from "../canon/world-constraint-gate"
import { loadWorldBlueprint } from "../planning/world-blueprint"
import { runContinuityMechanicalPreflight, isReviewParseError, type NovelReviewResult } from "../review/review-adapter"
import { runUnifiedMechanicalGate } from "../review/unified-mechanical-gate"
import { COMPLIANCE_PLATFORMS, type CompliancePlatform } from "../de-ai/compliance-originality-guard"
import { resolveReviewGateKey } from "../review/review-prompt-assembly"
import {
  evaluatePostReviewWithCorePacks,
  summarizeRuleStackEvaluation,
  type RuleStackEvalSummary,
} from "../review/review-pack-bridge"
import { dimensionResultsToReviewResults, type SixReviewDimensionKey, type DimensionReviewResult } from "../review/dimension-review-adapter"
import type { BookStructureProfile } from "../book-analysis/types"
import type { SixDimStatus } from "./deep-chapter-decision-gates"
import { recordAntiAiShadowTelemetry } from "../de-ai/anti-ai-shadow-telemetry"
import { runReviewWithCircuitBreaker, type ReviewCircuitBreakerOptions } from "./deep-chapter-review-circuit-breaker"
import { runFactCheckMechanicalPreflight } from "../review/fact-check-preflight"
import { logger, toErrorMessage } from "@/lib/utils"
import type { DeepChapterGenerationCallbacks, DeepChapterGenerationDeps } from "./deep-chapter-generation"
import type { WorkflowConfig } from "../control-plane/workflow-config-store"

interface FullReviewRuntimeConfig {
  novelConfig?: NovelConfig
  llmConfig?: LlmConfig
  traceRunId?: string
  isFinale?: boolean
  onRuleStackResult?: (stackResult: StackRunResult) => void
  circuitBreaker?: ReviewCircuitBreakerOptions
  writingStyleContext?: string
  structureProfile?: BookStructureProfile | string
  workflowConfig?: WorkflowConfig | null
}

export type SixDimOutcome =
  | { kind: "success"; results: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> }
  | { kind: "failure"; error: unknown }
  | { kind: "skipped" }

/** ISS-20260709-049: 穷尽分支断言 — 新增 kind 必须在此 switch 显式处理，否则编译期报错。 */
export function assertNeverSixDimOutcome(value: never): never {
  throw new Error(`Unhandled SixDimOutcome kind: ${JSON.stringify(value)}`)
}

const WORLD_SAMPLE_MEMORY_PATH = ".novel/asset-library/world_sample.json"
const WORLD_BLUEPRINT_MEMORY_PATH = ".novel/world-blueprint.json"
const POST_ACCEPT_PROPOSALS_MEMORY_PATH = ".novel/post-accept-proposals.json"

function worldRuleFindingToReviewResult(finding: RuleFinding): NovelReviewResult {
  if (finding.layer === "learned_training") {
    return {
      severity: finding.severity === "error" ? "warning" : finding.severity,
      type: finding.dimensionId ?? "quality",
      message: finding.message,
      evidence: finding.ruleId,
      relatedMemory: POST_ACCEPT_PROPOSALS_MEMORY_PATH,
      suggestion: "来自已人工采纳的续写学习规则（质量参考，不阻塞一致性或反AI门控）",
    }
  }
  const isError = finding.severity === "error"
  const isAxiom = finding.ruleId.startsWith("world-axiom:")
  return {
    severity: finding.severity,
    type: "consistency_mechanical",
    message: finding.message,
    evidence: finding.ruleId,
    relatedMemory: isAxiom ? WORLD_BLUEPRINT_MEMORY_PATH : WORLD_SAMPLE_MEMORY_PATH,
    suggestion: isAxiom
      ? (isError
          ? "违反世界观宪法硬约束，请修改正文使其满足世界宪法公理"
          : "触发世界观宪法软约束提示，请核对世界宪法设定一致性")
      : (isError
          ? "违反世界样本硬约束，请修改正文使其满足世界观设定约束"
          : "触发世界样本软约束提示，请核对世界观设定一致性"),
  }
}

async function runWorldConstraintMechanicalPreflight(
  projectPath: string,
  chapterText: string,
  chapterNumber?: number,
): Promise<NovelReviewResult[]> {
  let failedMemoryPath = WORLD_SAMPLE_MEMORY_PATH
  try {
    // DEF-018: 严格读取 world_sample.json 与 world-blueprint.json（区分缺失 vs 篡改/损坏/读取失败），
    // 防止资产库/蓝图被篡改或 RuleStack 完整性异常被吞为 [] 导致世界观硬约束失效。
    const [artifact, blueprint] = await Promise.all([
      loadAssetLibraryArtifact(projectPath, "world_sample", undefined, { strict: true }),
      loadWorldBlueprint(projectPath).catch((err: unknown) => {
        failedMemoryPath = WORLD_BLUEPRINT_MEMORY_PATH
        throw err
      }),
    ])
    const samples: readonly WorldSampleEntry[] = artifact
      ? (artifact.entries as readonly WorldSampleEntry[])
      : []
    const samplePack = buildWorldConstraintPack({ text: chapterText, samples })
    let axiomPack: RulePackDefinition
    try {
      axiomPack = buildWorldBlueprintAxiomPack({ text: chapterText, blueprint, chapterNumber })
    } catch (err) {
      failedMemoryPath = WORLD_BLUEPRINT_MEMORY_PATH
      throw err
    }
    let learnedPack: RulePackDefinition | null = null
    try {
      learnedPack = await loadAcceptedTrainingRulePackFromProposals(projectPath)
    } catch (err) {
      logger.warn("Deep Chapter", "Learned training rule pack degraded (non-blocking)", {
        error: toErrorMessage(err),
      })
    }
    const stack = combinePacks([samplePack, axiomPack, ...(learnedPack ? [learnedPack] : [])])
    const stackResult = runRuleStack(stack, { isFinale: false, chapterContent: chapterText })
    return stackResult.allFindings.map(worldRuleFindingToReviewResult)
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("Deep Chapter", "World constraint preflight failed (fail-closed)", {
      error: detail,
    })
    return [{
      severity: "error",
      type: "consistency_mechanical",
      message: `世界约束预检失败（已按 Fail-Closed 阻断）：${detail}`,
      evidence: "world_constraint_preflight_failed",
      relatedMemory: failedMemoryPath,
      suggestion: "请检查 .novel/asset-library/world_sample.json 与 .novel/world-blueprint.json 完整性后再重试审查。",
    }]
  }
}

function mergeSixDimReviewOutcome(
  sixDimOutcome: SixDimOutcome,
  content: string,
  chapterNumber: number | undefined,
  baseReviewResults: NovelReviewResult[],
): {
  reviewResults: NovelReviewResult[]
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  sixDimStatus: SixDimStatus
  sixDimCoreFailed: boolean
} {
  let reviewResults = baseReviewResults
  let dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {}
  let sixDimStatus: SixDimStatus = "skipped"
  let sixDimCoreFailed = false
  // ISS-20260709-049: 穷尽处理三分支（success/failure/skipped），default 编译期兜底。
  // DEF-032: 显式追踪 sixDimStatus 与 sixDimCoreFailed，避免 6-dim 全挂或核心维失败被下游自动采纳。
  switch (sixDimOutcome.kind) {
    case "failure": {
      sixDimStatus = "failed"
      const errMsg = toErrorMessage(sixDimOutcome.error)
      logger.error("Deep Chapter", "6-dimension review failed (non-blocking)", { error: errMsg })
      reviewResults = [
        ...reviewResults,
        {
          severity: "info",
          type: "quality",
          message: `[6-dim review unavailable: ${errMsg}]`,
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ]
      break
    }
    case "success": {
      dimensionResults = sixDimOutcome.results
      const entries = Object.entries(dimensionResults).filter(
        (entry): entry is [SixReviewDimensionKey, DimensionReviewResult] => Boolean(entry[1]),
      )
      if (entries.length > 0) {
        const failedEntries = entries.filter(([, result]) => result.executionFailed === true)
        sixDimCoreFailed = failedEntries.some(([key]) => key === "consistency" || key === "continuity")
        if (failedEntries.length === entries.length) {
          sixDimStatus = "failed"
        } else if (failedEntries.length > 0) {
          sixDimStatus = "partial_failed"
        } else {
          sixDimStatus = "complete"
        }
        reviewResults = [
          ...reviewResults,
          ...dimensionResultsToReviewResults(dimensionResults, content),
        ]
      } else {
        sixDimStatus = "skipped"
        logger.warn("Deep Chapter", "6-dimension review returned empty results (skipped or config drift)", {
          chapterNumber,
        })
      }
      break
    }
    case "skipped": {
      sixDimStatus = "skipped"
      break
    }
    default: {
      /* v8 ignore start -- 台账 deep-chapter-review.ts L198-199：switch(sixDimOutcome) 已穷举 SixDimOutcome 联合的全部成员，default 是编译期 exhaustiveness 断言（assertNever 的参数类型是 never），运行期不可达 */
      assertNeverSixDimOutcome(sixDimOutcome)
      break
      /* v8 ignore stop */
    }
  }
  return { reviewResults, dimensionResults, sixDimStatus, sixDimCoreFailed }
}

function isMechanicalAntiAiFinding(finding: NovelReviewResult): boolean {
  if (resolveReviewGateKey(finding.type) !== "anti_ai") return false
  const evidence = finding.evidence ?? ""
  return (
    evidence.startsWith("anti-ai-mech-pack:") ||
    evidence.startsWith("anti-ai-mech-pack ") ||
    evidence.includes("机械正则检测") ||
    evidence.includes("零 LLM") ||
    evidence.startsWith("角色行为模式检测:")
  )
}

function evaluateCoreRuleStackPostSixDim(params: {
  chapterContent: string
  reviewResults: readonly NovelReviewResult[]
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  capturedStackResult?: StackRunResult
  genre?: string
  isFinale?: boolean
  onRuleStackResult?: (stackResult: StackRunResult) => void
}): {
  ruleStackSummary: RuleStackEvalSummary
  qualityDiagnostics: NovelReviewResult[]
} {
  const hasSixDim = Object.keys(params.dimensionResults).length > 0
  const hasCapturedDiagnostics = Boolean(
    params.capturedStackResult?.allFindings.some(
      (f) => f.ruleId === "six-dim.structure-stats" || f.ruleId.startsWith("quality-feature."),
    ),
  )
  const needsPostEval =
    hasSixDim ||
    !params.capturedStackResult ||
    (!params.capturedStackResult.shortCircuited && !hasCapturedDiagnostics)
  const llmFindings = params.reviewResults.filter((r) => !isMechanicalAntiAiFinding(r))
  const postEval = needsPostEval
    ? evaluatePostReviewWithCorePacks({
        chapterContent: params.chapterContent,
        combinedFindings: params.reviewResults,
        gateOverrides: params.reviewResults.map(() => undefined),
        llmFindings,
        sixDimResults: params.dimensionResults,
        ...(params.genre ? { genre: params.genre } : {}),
        isFinale: params.isFinale,
      })
    : null
  const finalStackResult = postEval?.stackResult ?? params.capturedStackResult!
  params.onRuleStackResult?.(finalStackResult)
  const { summary: ruleStackSummary, qualityDiagnostics } = summarizeRuleStackEvaluation(
    finalStackResult,
    postEval?.diagnosticFindings,
  )
  return { ruleStackSummary, qualityDiagnostics }
}

function buildCircuitBreakerReviewOptions(
  callbacks: DeepChapterGenerationCallbacks,
  contextPack: ContextPack,
  preflightContinuity: NovelReviewResult[],
  preflightBookRules: { reviewResults: NovelReviewResult[] },
  preflightWorldConstraints: NovelReviewResult[],
  preflightFactCheck: { reviewResults: NovelReviewResult[] },
  genre?: string,
  runtimeConfig?: FullReviewRuntimeConfig,
  extra?: {
    onSemanticReviewCompleted?: () => void
    onRuleStackResult?: (stackResult: StackRunResult) => void
    unifiedGateExtraResults?: readonly NovelReviewResult[]
  },
): Record<string, unknown> {
  const effectiveStyle = (runtimeConfig?.writingStyleContext ?? contextPack.writingStyle ?? "").trim()
  const mergedWorldConstraints =
    extra?.unifiedGateExtraResults && extra.unifiedGateExtraResults.length > 0
      ? [...preflightWorldConstraints, ...extra.unifiedGateExtraResults]
      : preflightWorldConstraints
  return {
    onThinking: callbacks.onThinking,
    contextPack,
    injectedContinuityResults: preflightContinuity,
    injectedBookRulesResults: preflightBookRules.reviewResults,
    injectedWorldConstraintResults: mergedWorldConstraints,
    ...(preflightFactCheck.reviewResults.length > 0 ? { injectedFactCheckResults: preflightFactCheck.reviewResults } : {}),
    ...(genre ? { genre } : {}),
    ...(effectiveStyle ? { writingStyleContext: effectiveStyle } : {}),
    ...(runtimeConfig?.structureProfile ? { structureProfile: runtimeConfig.structureProfile } : {}),
    ...(runtimeConfig?.novelConfig ? { novelConfig: runtimeConfig.novelConfig } : {}),
    ...(runtimeConfig?.llmConfig ? { llmConfig: runtimeConfig.llmConfig } : {}),
    ...(runtimeConfig?.traceRunId ? { traceRunId: runtimeConfig.traceRunId } : {}),
    ...(runtimeConfig?.isFinale !== undefined ? { isFinale: runtimeConfig.isFinale } : {}),
    ...(extra?.onSemanticReviewCompleted ? { onSemanticReviewCompleted: extra.onSemanticReviewCompleted } : {}),
    ...(extra?.onRuleStackResult ? { onRuleStackResult: extra.onRuleStackResult } : {}),
  }
}

function emitShadowTelemetryAsync(content: string, chapterNumber: number | undefined): void {
  void recordAntiAiShadowTelemetry(content, chapterNumber).catch((err) => {
    logger.warn("Deep Chapter", "recordAntiAiShadowTelemetry failed (non-fatal)", { error: toErrorMessage(err) })
  })
}

async function runCircuitBreakerReviewBranch(params: {
  content: string
  chapterNumber: number | undefined
  projectPath: string
  deps: DeepChapterGenerationDeps
  signal: AbortSignal | undefined
  contextPack: ContextPack
  callbacks: DeepChapterGenerationCallbacks
  priorMechanicalResults: NovelReviewResult[]
  reviewOptions: Record<string, unknown>
  runtimeConfig: FullReviewRuntimeConfig
  mergeSixDim: (
    outcome: SixDimOutcome,
    baseReviewResults: NovelReviewResult[],
  ) => {
    reviewResults: NovelReviewResult[]
    dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
    sixDimStatus: SixDimStatus
    sixDimCoreFailed: boolean
  }
}) {
  let capturedReviewStack: StackRunResult | undefined
  const result = await runReviewWithCircuitBreaker({
    content: params.content,
    chapterNumber: params.chapterNumber,
    projectPath: params.projectPath,
    deps: params.deps,
    signal: params.signal,
    contextPack: params.contextPack,
    priorMechanicalResults: params.priorMechanicalResults,
    reviewOptions: {
      ...params.reviewOptions,
      onRuleStackResult: (sr: StackRunResult) => {
        capturedReviewStack = sr
      },
    },
    runtimeConfig: params.runtimeConfig,
    onSemanticReviewCompleted: () => {},
    onParseError: () => {
      params.callbacks.onThinking?.(formatStageThinking(
        "阶段4：审稿解析失败保护",
        "重试耗尽，审查输出不可解析。禁止基于不可信审计自动返修正文，转人工处理。",
      ))
    },
    mergeSixDim: params.mergeSixDim,
  })
  if (!result.reviewTelemetry.breakerTripped) {
    emitShadowTelemetryAsync(params.content, params.chapterNumber)
  }
  if (result.reviewParseFailed) return result
  const { ruleStackSummary, qualityDiagnostics } = evaluateCoreRuleStackPostSixDim({
    chapterContent: params.content,
    reviewResults: result.reviewResults,
    dimensionResults: result.dimensionResults,
    capturedStackResult: capturedReviewStack,
    genre: typeof params.reviewOptions.genre === "string" ? params.reviewOptions.genre : undefined,
    isFinale: params.runtimeConfig.isFinale,
    onRuleStackResult: params.runtimeConfig.onRuleStackResult,
  })
  return { ...result, ruleStackSummary, qualityDiagnostics }
}

function launchSixDimReviewPromise(params: {
  runSixDim: DeepChapterGenerationDeps["runSixDimensionReview"]
  projectPath: string
  content: string
  chapterNumber: number | undefined
  sixDimSignal: AbortSignal | undefined
  priorMechanicalResults: NovelReviewResult[]
  contextPack: ContextPack
  runtimeConfig?: FullReviewRuntimeConfig
}): Promise<SixDimOutcome> {
  if (!params.runSixDim) return Promise.resolve({ kind: "skipped" as const })
  const effectiveStyle = (params.runtimeConfig?.writingStyleContext ?? params.contextPack.writingStyle ?? "").trim()
  return params.runSixDim({
    projectPath: params.projectPath,
    chapterContent: params.content,
    chapterNumber: params.chapterNumber,
    signal: params.sixDimSignal,
    priorReviewResults: params.priorMechanicalResults,
    contextPack: params.contextPack,
    ...(effectiveStyle ? { writingStyleContext: effectiveStyle } : {}),
    ...(params.runtimeConfig?.structureProfile ? { structureProfile: params.runtimeConfig.structureProfile } : {}),
    ...(params.runtimeConfig?.novelConfig ? { novelConfig: params.runtimeConfig.novelConfig } : {}),
    ...(params.runtimeConfig?.llmConfig ? { llmConfig: params.runtimeConfig.llmConfig } : {}),
    ...(params.runtimeConfig?.traceRunId ? { traceRunId: params.runtimeConfig.traceRunId } : {}),
    ...(params.runtimeConfig?.workflowConfig !== undefined ? { workflowConfig: params.runtimeConfig.workflowConfig } : {}),
  })
    .then((res) => ({
      kind: "success" as const,
      results: res as Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>,
    }))
    .catch((err: unknown) => {
      // 非阻塞：记录脱敏告警并返回 failure outcome，保持 6-dim 非阻塞契约
      logger.warn("Deep Chapter", "runSixDim rejected (non-blocking)", { error: toErrorMessage(err) })
      return { kind: "failure" as const, error: err }
    })
}

function buildParseFailureReviewOutput(
  priorMechanicalResults: NovelReviewResult[],
  parseMessage: string,
  callbacks: DeepChapterGenerationCallbacks,
) {
  callbacks.onThinking?.(formatStageThinking(
    "阶段4：审稿解析失败保护",
    "重试耗尽，审查输出不可解析。禁止基于不可信审计自动返修正文，转人工处理。",
  ))
  return {
    reviewResults: [
      ...priorMechanicalResults,
      {
        severity: "warning" as const,
        type: "review_parse_failed",
        message: "审查输出解析失败（重试耗尽），已跳过自动修订以避免误改正文",
        evidence: parseMessage,
        relatedMemory: "review-adapter",
        suggestion: "换用更强模型或检查结构化输出格式后重跑审稿；正文未做任何自动改动。",
      },
    ],
    dimensionResults: {},
    reviewParseFailed: true,
    semanticReviewCompleted: false,
    sixDimStatus: "skipped" as const,
    sixDimCoreFailed: false,
  }
}

function finalizePostSixDimReview(params: {
  content: string
  chapterNumber: number | undefined
  baseReviewResults: NovelReviewResult[]
  sixDimOutcome: SixDimOutcome
  semanticReviewCompleted: boolean
  capturedReviewStack: StackRunResult | undefined
  genre?: string
  runtimeConfig?: {
    isFinale?: boolean
    onRuleStackResult?: (stackResult: StackRunResult) => void
  }
}) {
  const mergedSixDim = mergeSixDimReviewOutcome(
    params.sixDimOutcome,
    params.content,
    params.chapterNumber,
    params.baseReviewResults,
  )
  const { reviewResults, dimensionResults, sixDimStatus, sixDimCoreFailed } = mergedSixDim
  // ISS-20260719-002 (option C1 真接线已激活): 机械预检在 sixDimP 启动前先跑
  // (见上方 preflightContinuity), 结果注入 6-dim 的 priorReviewResults 激活
  // continuity 维度短路 (dimension-review-adapter.ts:404-422), 命中 consistency_mechanical
  // findings 时 6-dim continuity 维度产 pass 占位跳 LLM。此处仅记短路激活频次信号
  // (CWE-532 脱敏, 只记 count 不引用 findings 正文), 供未来 plan session 评估短路收益
  // (省了多少 continuity LLM token)。短路未命中 (mechanical=0 或 6-dim 仍跑 continuity)
  // 不记。守 logger 双参 scope='Deep Chapter'。
  const mechanicalContinuityCount = reviewResults.filter(
    (r) => r.type === "consistency_mechanical",
  ).length
  if (mechanicalContinuityCount > 0 && dimensionResults.continuity) {
    logger.warn("Deep Chapter", "ISS-20260719-002 continuity 短路接线运行信号", {
      mechanical_findings: mechanicalContinuityCount,
      six_dim_continuity_status: dimensionResults.continuity.status,
    })
  }
  const { ruleStackSummary, qualityDiagnostics } = evaluateCoreRuleStackPostSixDim({
    chapterContent: params.content,
    reviewResults,
    dimensionResults,
    capturedStackResult: params.capturedReviewStack,
    genre: params.genre,
    isFinale: params.runtimeConfig?.isFinale,
    onRuleStackResult: params.runtimeConfig?.onRuleStackResult,
  })
  // T24-01 影子遥测接线（#34 ≥200 章累积钟）：跑 mech 四因子仅供 sink 记录，
  // 不并入 reviewResults/gate（门裁语义零变更）。fire-and-forget，永不阻塞主评审。
  // 语料降级：生产无 corpus 则 n-gram/标点因子中性，PL/熵正常算。
  emitShadowTelemetryAsync(params.content, params.chapterNumber)
  return {
    reviewResults,
    dimensionResults,
    semanticReviewCompleted: params.semanticReviewCompleted,
    sixDimStatus,
    sixDimCoreFailed,
    ruleStackSummary,
    qualityDiagnostics,
  }
}

function resolveNovelComplianceConfig(novelConfig?: NovelConfig): {
  platform?: CompliancePlatform
  customRedlines?: readonly string[]
} {
  if (!novelConfig) return {}
  const rec = novelConfig as unknown as Record<string, unknown>
  const rawPlatform = rec.platform ?? rec.compliancePlatform
  const platform =
    typeof rawPlatform === "string" && (COMPLIANCE_PLATFORMS as readonly string[]).includes(rawPlatform.trim())
      ? (rawPlatform.trim() as CompliancePlatform)
      : undefined
  const customRedlines = Array.isArray(rec.customRedlines)
    ? rec.customRedlines
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
    : undefined
  return {
    ...(platform ? { platform } : {}),
    ...(customRedlines && customRedlines.length > 0 ? { customRedlines } : {}),
  }
}

export async function runFullReviewWithSixDim(
  content: string,
  chapterNumber: number | undefined,
  projectPath: string,
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
  contextPack: ContextPack,
  callbacks: DeepChapterGenerationCallbacks,
  genre?: string,
  runtimeConfig?: FullReviewRuntimeConfig,
): Promise<{
  reviewResults: NovelReviewResult[]
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  /** 48号报告 §六-⑥: 审查输出不可解析且重试耗尽 ⇒ 禁止 LLM 自动修订正文, 转人工。 */
  reviewParseFailed?: boolean
  /** A01: 仅当语义审查在输入内容上实际跑过回调标记时为 true。 */
  semanticReviewCompleted?: boolean
  /** DEF-032: 6-dim 审查执行健康态（complete / partial_failed / failed / skipped）。 */
  sixDimStatus?: SixDimStatus
  /** DEF-032: 核心一致性/连续性维度（consistency/continuity）是否发生执行失败。 */
  sixDimCoreFailed?: boolean
  /** T24 核心规则栈评估摘要（含 6-dim 后评估与 reviewChapter 回调结果）。 */
  ruleStackSummary?: RuleStackEvalSummary
  /** T24 Quality 9 条零 LLM 特征诊断（全部 info 非阻断，独立于阻断门 findings 暴露）。 */
  qualityDiagnostics?: NovelReviewResult[]
}> {
  // (a) reviewChapter — signal-aware ternary (both branches must stay or
  // non-signal callers break). Matches the original stage-4 call shape.
  let reviewResults: NovelReviewResult[]
  const runSixDim = deps.runSixDimensionReview
  const sixDimController = new AbortController()
  const sixDimSignal = combineAbortSignals(signal, sixDimController.signal)
  const complianceFromConfig = resolveNovelComplianceConfig(runtimeConfig?.novelConfig)
  const [preflightContinuity, preflightBookRules, preflightWorldConstraints, preflightFactCheck, unifiedExtraGuards] = await Promise.all([
    runContinuityMechanicalPreflight(projectPath, chapterNumber, { chapterText: content }),
    runBookRulesMechanicalPreflight(projectPath, { chapterText: content }),
    runWorldConstraintMechanicalPreflight(projectPath, content, chapterNumber),
    runFactCheckMechanicalPreflight(projectPath, chapterNumber, { chapterText: content }),
    runUnifiedMechanicalGate({
      projectPath,
      text: content,
      chapterNumber,
      genre,
      ...(complianceFromConfig.platform ? { platform: complianceFromConfig.platform } : {}),
      ...(complianceFromConfig.customRedlines ? { customRedlines: complianceFromConfig.customRedlines } : {}),
      ...(runtimeConfig?.workflowConfig !== undefined ? { workflowConfig: runtimeConfig.workflowConfig } : {}),
      guards: {
        continuity: false,
        bookRules: false,
        worldBlueprint: false,
        declarativeInvariants: true,
        secrecyLocks: true,
        spatiotemporal: true,
        zeroFrameSeam: true,
        complianceOriginality: true,
        socialAddress: true,
      },
    }),
  ])
  const socialAddressAdvisories = unifiedExtraGuards.socialAddressReviewResults.filter(
    (r) => r.type === "social_address_advisory",
  )
  const unifiedExtraResults = [
    ...unifiedExtraGuards.p0ReviewResults,
    ...unifiedExtraGuards.p1ReviewResults,
    ...socialAddressAdvisories,
  ]
  const priorMechanicalResults = [
    ...preflightContinuity,
    ...preflightBookRules.reviewResults,
    ...preflightWorldConstraints,
    ...preflightFactCheck.reviewResults,
    ...unifiedExtraResults,
  ]
  if (preflightFactCheck.blockingCount > 0) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段4：前置事实核查拦截",
      `检测到 ${preflightFactCheck.blockingCount} 处 P0 确定性事实矛盾，已前置短路语义审查与六维审查并转入自动返修。`,
    ))
    return { reviewResults: priorMechanicalResults, dimensionResults: {}, semanticReviewCompleted: false, sixDimStatus: "skipped", sixDimCoreFailed: false }
  }
  if (runtimeConfig?.circuitBreaker) {
    const reviewOptions = buildCircuitBreakerReviewOptions(callbacks, contextPack, preflightContinuity, preflightBookRules, preflightWorldConstraints, preflightFactCheck, genre, runtimeConfig, { unifiedGateExtraResults: unifiedExtraResults })
    return runCircuitBreakerReviewBranch({
      content, chapterNumber, projectPath, deps, signal, contextPack, callbacks,
      priorMechanicalResults, reviewOptions, runtimeConfig,
      mergeSixDim: (outcome, base) => mergeSixDimReviewOutcome(outcome, content, chapterNumber, base),
    })
  }
  const sixDimP = launchSixDimReviewPromise({
    runSixDim,
    projectPath,
    content,
    chapterNumber,
    sixDimSignal,
    priorMechanicalResults,
    contextPack,
    runtimeConfig,
  })
  let semanticReviewCompleted = false
  let capturedReviewStack: StackRunResult | undefined
  const reviewOptions = buildCircuitBreakerReviewOptions(
    callbacks,
    contextPack,
    preflightContinuity,
    preflightBookRules,
    preflightWorldConstraints,
    preflightFactCheck,
    genre,
    runtimeConfig,
    {
      onSemanticReviewCompleted: () => { semanticReviewCompleted = true },
      onRuleStackResult: (sr) => { capturedReviewStack = sr },
      unifiedGateExtraResults: unifiedExtraResults,
    },
  )
  try {
    reviewResults = signal
      ? await deps.reviewChapter(projectPath, content, chapterNumber, reviewOptions, signal)
      : await deps.reviewChapter(projectPath, content, chapterNumber, reviewOptions)
  } catch (err) {
    // F-16 (CWE-532): 仅记录脱敏错误消息，不泄露请求头/URL。
    logger.error("Deep Chapter", "Review failed", { error: toErrorMessage(err) })
    // F-1 / ISS-20260709-049: reviewChapter 失败时级联取消并行 6-dim 流，避免孤儿后台请求。
    if (runSixDim) {
      sixDimController.abort()
      await sixDimP
      logger.warn("Deep Chapter", "6-dimension review aborted after reviewChapter failure (ISS-20260709-049 cascade-cancel).")
    }
    // 48号报告 §六-⑥ parseFailed 防误修订：解析失败转人工，禁止自动返修正文。
    if (isReviewParseError(err)) {
      return buildParseFailureReviewOutput(priorMechanicalResults, err.parseMessage, callbacks)
    }
    throw err
  }
  // (c) coalesce — reviewChapter may return null/undefined.
  reviewResults = [...(reviewResults || [])]
  // (c)+(d) F-003 6-dim block: non-blocking. A 6-dim failure must not break
  // the main review flow.
  return finalizePostSixDimReview({
    content,
    chapterNumber,
    baseReviewResults: reviewResults,
    sixDimOutcome: await sixDimP,
    semanticReviewCompleted,
    capturedReviewStack,
    genre,
    runtimeConfig,
  })
}
