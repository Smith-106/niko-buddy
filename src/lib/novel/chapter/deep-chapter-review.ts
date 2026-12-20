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
import { combinePacks, runRuleStack, type RuleFinding, type RulePackDefinition } from "../governance/rule-stack"
import { loadAcceptedTrainingRulePackFromProposals } from "./accept-draft-with-ingest"
import { buildWorldBlueprintAxiomPack, buildWorldConstraintPack } from "../canon/world-constraint-gate"
import { loadWorldBlueprint } from "../planning/world-blueprint"
import { runContinuityMechanicalPreflight, isReviewParseError, type NovelReviewResult } from "../review/review-adapter"
import { dimensionResultsToReviewResults, type SixReviewDimensionKey, type DimensionReviewResult } from "../review/dimension-review-adapter"
import type { SixDimStatus } from "./deep-chapter-decision-gates"
import { recordAntiAiShadowTelemetry } from "../de-ai/anti-ai-shadow-telemetry"
import { runReviewWithCircuitBreaker, type ReviewCircuitBreakerOptions } from "./deep-chapter-review-circuit-breaker"
import { runFactCheckMechanicalPreflight } from "../review/fact-check-preflight"
import { logger, toErrorMessage } from "@/lib/utils"
import type { DeepChapterGenerationCallbacks, DeepChapterGenerationDeps } from "./deep-chapter-generation"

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

function buildCircuitBreakerReviewOptions(
  callbacks: DeepChapterGenerationCallbacks,
  contextPack: ContextPack,
  preflightContinuity: NovelReviewResult[],
  preflightBookRules: { reviewResults: NovelReviewResult[] },
  preflightWorldConstraints: NovelReviewResult[],
  preflightFactCheck: { reviewResults: NovelReviewResult[] },
  genre?: string,
  runtimeConfig?: { novelConfig?: NovelConfig; llmConfig?: LlmConfig; traceRunId?: string },
): Record<string, unknown> {
  return {
    onThinking: callbacks.onThinking,
    contextPack,
    injectedContinuityResults: preflightContinuity,
    injectedBookRulesResults: preflightBookRules.reviewResults,
    injectedWorldConstraintResults: preflightWorldConstraints,
    ...(preflightFactCheck.reviewResults.length > 0 ? { injectedFactCheckResults: preflightFactCheck.reviewResults } : {}),
    ...(genre ? { genre } : {}),
    ...(runtimeConfig?.novelConfig ? { novelConfig: runtimeConfig.novelConfig } : {}),
    ...(runtimeConfig?.llmConfig ? { llmConfig: runtimeConfig.llmConfig } : {}),
    ...(runtimeConfig?.traceRunId ? { traceRunId: runtimeConfig.traceRunId } : {}),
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
  runtimeConfig: { novelConfig?: NovelConfig; llmConfig?: LlmConfig; traceRunId?: string; circuitBreaker?: ReviewCircuitBreakerOptions }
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
  const result = await runReviewWithCircuitBreaker({
    content: params.content,
    chapterNumber: params.chapterNumber,
    projectPath: params.projectPath,
    deps: params.deps,
    signal: params.signal,
    contextPack: params.contextPack,
    priorMechanicalResults: params.priorMechanicalResults,
    reviewOptions: params.reviewOptions,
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
  return result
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
  runtimeConfig?: { novelConfig?: NovelConfig; llmConfig?: LlmConfig; traceRunId?: string; circuitBreaker?: ReviewCircuitBreakerOptions },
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
}> {
  // (a) reviewChapter — signal-aware ternary (both branches must stay or
  // non-signal callers break). Matches the original stage-4 call shape.
  let reviewResults: NovelReviewResult[]
  const runSixDim = deps.runSixDimensionReview
  const sixDimController = new AbortController()
  const sixDimSignal = combineAbortSignals(signal, sixDimController.signal)
  const [preflightContinuity, preflightBookRules, preflightWorldConstraints, preflightFactCheck] = await Promise.all([
    runContinuityMechanicalPreflight(projectPath, chapterNumber, { chapterText: content }),
    runBookRulesMechanicalPreflight(projectPath, { chapterText: content }),
    runWorldConstraintMechanicalPreflight(projectPath, content, chapterNumber),
    runFactCheckMechanicalPreflight(projectPath, chapterNumber, { chapterText: content }),
  ])
  const priorMechanicalResults = [
    ...preflightContinuity,
    ...preflightBookRules.reviewResults,
    ...preflightWorldConstraints,
    ...preflightFactCheck.reviewResults,
  ]
  if (preflightFactCheck.blockingCount > 0) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段4：前置事实核查拦截",
      `检测到 ${preflightFactCheck.blockingCount} 处 P0 确定性事实矛盾，已前置短路语义审查与六维审查并转入自动返修。`,
    ))
    return { reviewResults: priorMechanicalResults, dimensionResults: {}, semanticReviewCompleted: false, sixDimStatus: "skipped", sixDimCoreFailed: false }
  }
  if (runtimeConfig?.circuitBreaker) {
    const reviewOptions = buildCircuitBreakerReviewOptions(callbacks, contextPack, preflightContinuity, preflightBookRules, preflightWorldConstraints, preflightFactCheck, genre, runtimeConfig)
    return runCircuitBreakerReviewBranch({
      content, chapterNumber, projectPath, deps, signal, contextPack, callbacks,
      priorMechanicalResults, reviewOptions, runtimeConfig,
      mergeSixDim: (outcome, base) => mergeSixDimReviewOutcome(outcome, content, chapterNumber, base),
    })
  }
  const sixDimP: Promise<SixDimOutcome> = runSixDim
    ? runSixDim({
        projectPath,
        chapterContent: content,
        chapterNumber,
        signal: sixDimSignal,
        priorReviewResults: priorMechanicalResults,
        contextPack,
        ...(runtimeConfig?.novelConfig ? { novelConfig: runtimeConfig.novelConfig } : {}),
        ...(runtimeConfig?.llmConfig ? { llmConfig: runtimeConfig.llmConfig } : {}),
        ...(runtimeConfig?.traceRunId ? { traceRunId: runtimeConfig.traceRunId } : {}),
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
    : Promise.resolve({ kind: "skipped" as const })
  let semanticReviewCompleted = false
  const reviewOptions = {
    onThinking: callbacks.onThinking,
    contextPack,
    injectedContinuityResults: preflightContinuity,
    injectedBookRulesResults: preflightBookRules.reviewResults,
    injectedWorldConstraintResults: preflightWorldConstraints,
    ...(preflightFactCheck.reviewResults.length > 0
      ? { injectedFactCheckResults: preflightFactCheck.reviewResults }
      : {}),
    ...(genre ? { genre } : {}),
    ...(runtimeConfig?.novelConfig ? { novelConfig: runtimeConfig.novelConfig } : {}),
    ...(runtimeConfig?.llmConfig ? { llmConfig: runtimeConfig.llmConfig } : {}),
    ...(runtimeConfig?.traceRunId ? { traceRunId: runtimeConfig.traceRunId } : {}),
    onSemanticReviewCompleted: () => { semanticReviewCompleted = true },
  }
  try {
    reviewResults = signal
      ? await deps.reviewChapter(projectPath, content, chapterNumber, reviewOptions, signal)
      : await deps.reviewChapter(projectPath, content, chapterNumber, reviewOptions)
  } catch (err) {
    // (b) log + rethrow (matches the original stage-4 ~1042-1044 pattern).
    // The 3 call sites previously each had their own try/catch with slightly
    // different log messages; consolidating into the helper eliminates that
    // copy-paste drift along with the 6-dim block.
    // F-16 (CWE-532): log only the message, not the full error object — streamChat
    // errors may carry provider request details (URL/headers) that should not
    // reach the app's stderr. Matches the :778 six-dim error-message extraction.
    logger.error("Deep Chapter", "Review failed", { error: toErrorMessage(err) })
    // F-1 (orphan 6-dim process): when reviewChapter throws, the `await
    // sixDimP` at the coalesce step below is unreachable, so the 6-dim review
    // launched in parallel would keep running as an orphan background LLM
    // stream (up to 6 dimensions × stream timeout). ISS-20260709-049: now
    // that runSixDimensionReview accepts an AbortSignal, abort the local
    // sixDimController to cascade-cancel the in-flight 6-dim LLM streams,
    // reclaiming the orphaned token/quota. sixDimP already normalizes rejections
    // to { kind: "failure" } (non-blocking) above so the abort surfaces as a
    // failure outcome (discarded: the coalesce step is unreachable on this path, and reviewChapter's failure
    // already fails the whole review). Attach a terminal .catch so the orphan
    // is explicitly owned (never becomes an unhandled rejection if the .catch
    // above is ever changed). The external signal is NOT aborted — only the
    // local controller, so the caller's cancel semantics are untouched.
    if (runSixDim) {
      sixDimController.abort()
      await sixDimP
      logger.warn("Deep Chapter", "6-dimension review aborted after reviewChapter failure (ISS-20260709-049 cascade-cancel).")
    }
    // 48号报告 §六-⑥ parseFailed 防误修订: 审查输出不可解析 (ReviewParseError,
    // 重试耗尽后) ⇒ 禁止基于不可信审计触发 LLM 自动返修正文 (对齐 inkos
    // chapter-review-cycle parseFailed → skip auto-revise 语义)。不 re-throw
    // 触发 watchdog paused, 而是返回 warning finding + reviewParseFailed=true
    // 让编排层走 manualHandoff 转人工。守 IC-02 "从不静默降级" 纪律。
    if (isReviewParseError(err)) {
      callbacks.onThinking?.(formatStageThinking(
        "阶段4：审稿解析失败保护",
        "重试耗尽，审查输出不可解析。禁止基于不可信审计自动返修正文，转人工处理。",
      ))
      return {
        reviewResults: [
          ...preflightContinuity,
          ...preflightBookRules.reviewResults,
          ...preflightWorldConstraints,
          ...preflightFactCheck.reviewResults,
          {
            severity: "warning" as const,
            type: "review_parse_failed",
            message: "审查输出解析失败（重试耗尽），已跳过自动修订以避免误改正文",
            evidence: err.parseMessage,
            relatedMemory: "review-adapter",
            suggestion: "换用更强模型或检查结构化输出格式后重跑审稿；正文未做任何自动改动。",
          },
        ],
        dimensionResults: {},
        reviewParseFailed: true,
        semanticReviewCompleted: false,
        sixDimStatus: "skipped",
        sixDimCoreFailed: false,
      }
    }
    throw err
  }
  // (c) coalesce — reviewChapter may return null/undefined.
  reviewResults = [...(reviewResults || [])]
  // (c)+(d) F-003 6-dim block: non-blocking. A 6-dim failure must not break
  // the main review flow.
  const mergedSixDim = mergeSixDimReviewOutcome(await sixDimP, content, chapterNumber, reviewResults)
  reviewResults = mergedSixDim.reviewResults
  const { dimensionResults, sixDimStatus, sixDimCoreFailed } = mergedSixDim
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
  // T24-01 影子遥测接线（#34 ≥200 章累积钟）：跑 mech 四因子仅供 sink 记录，
  // 不并入 reviewResults/gate（门裁语义零变更）。fire-and-forget，永不阻塞主评审。
  // 语料降级：生产无 corpus 则 n-gram/标点因子中性，PL/熵正常算。
  emitShadowTelemetryAsync(content, chapterNumber)
  return { reviewResults, dimensionResults, semanticReviewCompleted, sixDimStatus, sixDimCoreFailed }
}
