import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { getWikiStorePort } from "./host-port"
import { streamChat, streamChatWithFailover, getLlmRequestTraceSnapshot, subscribeLlmRequestTrace, setMetricsFilePath, getMetricsTraceId, setMetricsTraceId, flushMetrics, setContinuityMetricsFilePath, flushContinuityMetrics } from "@/lib/llm-client"
import { getLogTraceId, logger, setLogTraceId, toErrorMessage } from "@/lib/utils"
import { resolveOptionalRoleModel } from "./model-resolver"

import {
  buildContextPack,
  contextPackToPrompt,
  hasContextPackLoadFailure,
  type ContextPack,
} from "./context-engine"
import { reviewChapter, type NovelReviewResult } from "./review-adapter"
import { runSixDimensionReview } from "./dimension-review-adapter"
import {  } from "./novel-skill-hooks"
import { formatStageThinking } from "./chapter-utils"
import { ensureChapterTitle, generateChapterTitle, type ChapterTitleSource } from "./chapter-title-generator"
import i18n from "@/i18n"
import { recordChapterGateEvidence } from "./deep-chapter-gate-evidence"
import { formatNormalize } from "./format-normalizer"
import { emitPipelineStageEvent } from "./pipeline-event-recorder"
import {  } from "@/lib/user-memory/session"
import type { UserMemoryStore } from "@/lib/user-memory/types"
import { loadNovelSessionStatus } from "./novel-session-status"
import {} from "./character-cognition"
import {
  formatThrillSoftGateThinkingWithAck,
  isThrillSoftGateAcknowledged,
  runOutlineThrillSoftGate,
} from "./outline-thrill-checkpoints"
import {  } from "./structure-first-rewrite"
import {
  pollWatchdog,
  type WatchdogState,
} from "./watchdog"
import { createStatusWriteMerger } from "./status-write-merge"
import { createChapterPipelineGuard } from "./pipeline-concurrency"
import { resolveChapterLengthSpec, type ChapterLengthSpec } from "./deep-chapter-prompts"

import type {
  DeepChapterDecisionGates,
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResult,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-types"
export type {
  DeepChapterGenerationInput,
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationResult,
  DeepChapterDecisionGateKey,
  DeepChapterGateVerdict,
  DeepChapterDecisionGate,
  DeepChapterDecisionGates,
  DeepChapterGenerationResumeStage,
  DeepChapterGenerationResumeCheckpoint,
  DeepChapterGenerationDeps,
} from "./deep-chapter-types"
import {
  buildDeepChapterResult,
  createTrackedGenerationSession,
  runPostDeliveryAudits,
  runPostDraftStateDeltaLightCheck,
  runStage76FinalConsistencyReview,
  type Stage45OutcomeLike,
} from "./deep-chapter-finalization"

/**
 * RV-001：标题来源 → i18n 键（固定映射，不用模板字面量拼 key）。
 *
 * `disabled` 不发提示（开关关掉时静默，不算异常），故不在此表内。
 */
const TITLE_SOURCE_KEYS: Record<Exclude<ChapterTitleSource, "disabled">, string> = {
  content: "mainControl.draftTitleSourceModel",
  generated: "mainControl.draftTitleSourceGenerated",
  fallback: "mainControl.draftTitleSourceFallback",
}

export const DEFAULT_DEEP_CHAPTER_DEPS: DeepChapterGenerationDeps = {
  buildContextPack,
  contextPackToPrompt,
  reviewChapter,
  runSixDimensionReview,
  streamChat: (config, messages, callbacks, signal, requestOverrides) =>
    config.claudeCliFailoverEnabled === true && typeof streamChatWithFailover === "function"
      ? streamChatWithFailover(config, messages, callbacks, signal, requestOverrides, {
          failoverEnabled: true,
        })
      : streamChat(config, messages, callbacks, signal, requestOverrides),
  // 延迟读取模块导出，避免仅部分 mock `@/lib/llm-client` 的测试套件在模块加载阶段因缺失此具名导出崩溃。
  getLlmRequestTraceSnapshot: () => {
    try {
      return typeof getLlmRequestTraceSnapshot === "function"
        ? getLlmRequestTraceSnapshot()
        : { requests: [], omittedRequestCount: 0 }
    } catch (err) {
      logger.warn("DeepChapterGeneration", "getLlmRequestTraceSnapshot failed, degrading to empty snapshot", {
        error: toErrorMessage(err),
      })
      return { requests: [], omittedRequestCount: 0 }
    }
  },
  subscribeLlmRequestTrace: (listener) => {
    try {
      return typeof subscribeLlmRequestTrace === "function"
        ? subscribeLlmRequestTrace(listener)
        : () => {}
    } catch (err) {
      logger.warn("DeepChapterGeneration", "subscribeLlmRequestTrace failed, degrading to noop unsubscribe", {
        error: toErrorMessage(err),
      })
      return () => {}
    }
  },
}

// DEBT-20260824-T24-02 偿还：本地硬编码集已迁移到 review-adapter.resolveReviewGateKey
// （GATE_MAPPING 唯一真源），保留以下引用锚点防止遗留 import 被误删。
// CONSISTENCY_REVIEW_TYPES / ANTI_AI_REVIEW_TYPES 已删除，resolveDecisionGateKey
// 现在委托给 review-adapter 的 resolveReviewGateKey。

// ── route-shell 子模块（M8-2 增量切片）─────────────────────────
// T10 route 薄壳 + role→model 解析 + route-runtime 纯函数已抽离到
// deep-chapter-route-shell.ts；import 供本模块编排使用 + re-export 保持
// 外部 import 路径不变（route-shell.spec / b-improvements 零改动）。
import {
  bindDeepChapterObservability,
  buildDeepChapterRouteRuntime,
  computeStepDigest, scheduleMergedStepDigest,
  resolveNextStageViaRoute,
  resolveRoleModel,
  selectRouteStageConfig,
} from "./deep-chapter-route-shell"
export {
  buildDeepChapterRouteRuntime,
  computeStepDigest,
  resolveAntiAiMode,
  resolveDeepChapterRoleConfigs,
  resolveNextStageViaRoute,
  resolveRoleModel,
  resolveRouteShellMode,
  selectRouteStageConfig,
  shouldUseDeepChapterGeneration,
  stageShortLabelForDisplay,
} from "./deep-chapter-route-shell"
export type { DeepChapterRouteRuntime } from "./deep-chapter-route-shell"

// ── 决策门子模块（arch-risk W4 god-object 拆分）─────────────────────────
// DeepChapterDecisionGate*/buildDecisionGates/collect*Issues/createEmpty* 已抽离
// 到 deep-chapter-decision-gates.ts；import 供本模块编排使用 + re-export 保持
// 外部 import 路径不变。改决策门逻辑只动子模块，不再动本编排体。
import {
  assertNotAborted,
  countChapterChars,
} from "./deep-chapter-utils"
import {
  isMetaDraftContent,
} from "./deep-chapter-task-brief"

// F4-6（Round-4 评估）：thinking 格式化簇已迁至 ./deep-chapter-utils
//（巨石拆分第 6 步）。本地 import 供内部调用点使用，并 re-export 保持既有
// import 面。
export {
  formatContextThinking,
  formatReviewIssueList,
  formatReviewThinking,
  resolveGoldenThreeThinkingHints,
} from "./deep-chapter-utils"

export {
  buildDecisionGates,
  collectBlockingIssues,
  collectLiteraryPolishIssues,
  collectRepairIssues,
  createEmptyDecisionGate,
  emptyDecisionGates,
} from "./deep-chapter-decision-gates"
// ISS-20260712-ARCH-1: trimForThinking 供 deep-chapter-task-brief 复用，re-export。
export { trimForThinking } from "./deep-chapter-utils"

// ── 审查执行子模块（arch-risk W4 god-object 拆分）─────────────────────────
// runFullReviewWithSixDim 已抽离到 deep-chapter-review.ts；import 供编排使用 +
// re-export 保持外部 import 路径不变。
export { runFullReviewWithSixDim } from "./deep-chapter-review"

// ── 连贯性预检子模块（arch-risk W4 god-object 拆分）───────────────────────
// runContinuityPreCheck/checkContinuityCritical/buildPlotForecastHint 已抽离到
// deep-chapter-continuity.ts；import 供编排使用。
import { runContinuityPreCheck } from "./deep-chapter-continuity"

// ── 运行时支撑 / 上下文装配 / 审稿返修子模块（P1 巨文件拆分）───────────────
// 常量与纯函数（残差策略/checkpoint 谓词/契约核对/流式收集）已抽离到
// deep-chapter-runtime-support.ts；阶段1-3 上下文装配与生成抽离到
// deep-chapter-context-assembly.ts；阶段4-5 审稿返修抽离到
// deep-chapter-review-repair.ts。本文件保留编排体。
// 对外 API 不变：以下符号仍从本模块 re-export（spec/调用方零改动）。
import {
  USER_ABORT_MESSAGE,
  createPartialState,
  notePartialState,
  clearPartialState,
  noteDraftPartialState,
} from "./deep-chapter-runtime-support"
export {
  applyChapterContractCheck,
  evaluateResidualPolicyForInput,
  hasResidualOptIn,
  resolveStructurePlanForResidual,
} from "./deep-chapter-runtime-support"
import {
  assembleContext,
  formatSceneBreakdownForPrompt,
  generateDraft,
  generateTaskBrief,
  runSceneBreakdownStage,
} from "./deep-chapter-context-assembly"
import { runReviewAndRepair } from "./deep-chapter-review-repair"
import { executeStage6SpanPolish } from "./deep-chapter-stage6-polish"

/**
 * R2-W09 IC-02 门控守卫：当上下文包因整包构建失败降级为空包时，阻断绿灯自动采纳
 * （consistency 门不得为 passed，overall 不得为 pass/warning）。
 */
function applyContextPackFailureGateGuard(
  gates: DeepChapterDecisionGates,
  contextPackLoadFailed: boolean,
): DeepChapterDecisionGates {
  if (!contextPackLoadFailed) return gates
  const consistency =
    gates.consistency.status === "passed"
      ? {
          ...gates.consistency,
          status: "pending" as const,
          verdict: "pending" as const,
          manual_review_required: true,
        }
      : {
          ...gates.consistency,
          manual_review_required: true,
        }
  const overall =
    gates.overall === "pass" || gates.overall === "warning"
      ? ("pending" as const)
      : gates.overall
  return {
    ...gates,
    consistency,
    overall,
  }
}

function persistChapterGateEvidence(
  input: DeepChapterGenerationInput, novelConfig: DeepChapterGenerationInput["novelConfig"],
  writingConfig: LlmConfig, deps: DeepChapterGenerationDeps, decisionGates: DeepChapterDecisionGates, retryCount: number,
) {
  return recordChapterGateEvidence({
    projectPath: input.projectPath, decisionGates, retryCount, chapterNumber: input.chapterNumber,
    modelId: writingConfig.model, llmMediated: Boolean((novelConfig as { deepChapterReview?: boolean }).deepChapterReview),
    intent: input.resumeCheckpoint ? "resume" : undefined,
  }, deps.gateEvidence)
}

async function applyRouteSelectionPhase(
  input: DeepChapterGenerationInput,
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  novelConfig: NovelConfig,
  baseWritingConfig: LlmConfig,
  callbacks: DeepChapterGenerationCallbacks,
  statusMerger: ReturnType<typeof createStatusWriteMerger> | undefined,
): Promise<LlmConfig> {
  // ── T10 薄编排化：route() 接入（默认 legacy 分支，A-35 字节级等价不破）──
  // legacy（route_shell_mode 缺省/非 "route"）：routeInstruction === null，
  // 下方既有顺序流水线一字不改运行，所有现有 deep-chapter *.spec.ts 零回归。
  // route：routeInstruction 由 control-kernel.route() 纯函数裁定（13 分支互斥），
  // 驱动阶段机。
  const routeRuntime = buildDeepChapterRouteRuntime(input, resumeCheckpoint, novelConfig)
  const routeInstruction = resolveNextStageViaRoute(input, novelConfig, routeRuntime)
  if (!routeInstruction) return baseWritingConfig

  // T07 × T09 step_digest：基于 checkpoint-digest 计算当前步骤幂等摘要（落 status.json 用）。
  const stepDigest = await computeStepDigest(routeInstruction.action, routeRuntime)
  // DEBT-20260820-01 + W5-1：先读取完整 NovelSessionStatus 再经 statusMerger 整快照回写，避免覆盖其他字段
  if (statusMerger) await scheduleMergedStepDigest(statusMerger, loadNovelSessionStatus, input.projectPath, stepDigest)
  // T33 角色绑定：按 route() 裁定的角色取真实 per-role 模型（未配置角色模型时
  // 回退写作模型，与旧行为位级等价）。内容角色会真正接管本次内容阶段的执行
  // 模型（selectRouteStageConfig）；审阅类角色仍由 review-adapter 解析，避免
  // reviewModel 双重应用。
  const routeRoleConfig = resolveRoleModel(routeInstruction.role, { writingConfig: baseWritingConfig, novelConfig })
  const stageWritingConfig = selectRouteStageConfig(routeInstruction.role, routeRoleConfig, baseWritingConfig)
  callbacks.onThinking?.(formatStageThinking(
    "阶段路由(route)",
    `route() 裁定: action=${routeInstruction.action} role=${routeInstruction.role ?? "-"} model=${routeRoleConfig.model} stageModel=${stageWritingConfig.model} reason=${routeInstruction.reason}`,
  ))
  return stageWritingConfig
}

interface ContextPreparationResult {
  contextPack: ContextPack
  customDeAiSkill: string | null
  userMemoryStore: UserMemoryStore | null
  outlinePrompt: string
  contextPrompt: string
  stageContextPrompt: string
  cachePrefix: string | undefined
  contextPackLoadFailed: boolean
  manualReviewReasons: string[]
  thrilSoftGateReviewResults: NovelReviewResult[]
}

async function prepareContextAndScenesPhase(params: {
  input: DeepChapterGenerationInput
  novelConfig: NovelConfig
  plannerConfig: LlmConfig
  trackedDeps: DeepChapterGenerationDeps
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined
  callbacks: DeepChapterGenerationCallbacks
  signal: AbortSignal | undefined
  llmTraceRunId: string
  pipelineGuard: ReturnType<typeof createChapterPipelineGuard>
  notePartial: (reason: string) => void
  advanceStageBoundary: () => Promise<void>
}): Promise<ContextPreparationResult> {
  const {
    input, novelConfig, plannerConfig, trackedDeps, resumeCheckpoint, callbacks,
    signal, llmTraceRunId, pipelineGuard, notePartial, advanceStageBoundary,
  } = params
  // 阶段0：前情分析
  const previousChaptersAnalysis = await runPreviousChaptersAnalysis(
    input, plannerConfig, novelConfig, resumeCheckpoint, callbacks, signal, llmTraceRunId,
  )
  await advanceStageBoundary()

  // 阶段1：上下文装配（Phase 1 统一 De-AI 运行时：优先 de-ai-skills.json → de-ai-skill.txt → 场景 bundle + 分级覆盖）
  const { loadUnifiedDeAiSkillPrompt } = await import("./de-ai-adapter")
  const ctx1 = await assembleContext(
    trackedDeps, input, callbacks, resumeCheckpoint, signal, previousChaptersAnalysis, loadUnifiedDeAiSkillPrompt,
  )
  const { contextPack, customDeAiSkill, userMemoryStore, outlinePrompt, contextPrompt: rawContextPrompt, cachePrefix } = ctx1
  pipelineGuard.mark("context")
  const contextPackLoadFailed = hasContextPackLoadFailure(contextPack)
  await emitPipelineStageEvent({ projectPath: input.projectPath, kind: "retrieval", actor: "system", chapterId: input.chapterNumber, modulePath: "src/lib/novel/context-engine.ts", ok: !contextPackLoadFailed, detail: "章节上下文装配" })
  const manualReviewReasons: string[] = []
  if (contextPackLoadFailed) {
    manualReviewReasons.push("上下文包构建失败（IC-02 降级空包），禁止自动采纳")
  }
  await advanceStageBoundary()

  // TASK-007: 确定性连续性引擎生成层预检 (grill GRL-011 Decision 1.3 bullet 模式)。
  // 非阻断: 只产提醒级 bullet 文本拼入任务书 prompt 末尾, 不阻止 generateDraft。
  // 空守卫: 预检返回 "" 时 contextPrompt 不变 (不污染 prompt)。阻断职责归审查层
  // (TASK-008)。logger 双参 scope='continuity-engine'。
  const continuityPreCheckText = await runContinuityPreCheck(input.projectPath, input.chapterNumber)
  const contextPrompt = continuityPreCheckText ? rawContextPrompt + continuityPreCheckText : rawContextPrompt
  await advanceStageBoundary()

  // Quality Foundation v1 / FR-S1: outline thril soft-gate (pre-write).
  // Non-blocking: surfaces checklist via onThinking; FIX-1 fails are warnings, not Track A errors.
  // Continuing generation after this stage is the acknowledge path (not silent skip).
  const thrilSoftGateReviewResults = runPreWriteOutlineThrillSoftGate(
    outlinePrompt,
    input.chapterNumber,
    novelConfig,
    callbacks,
  )
  await advanceStageBoundary()

  // 阶段1.5：场景拆解（R2-W06 闭环接线：sceneBreakdownEnabled=true 且拆解非空时注入下游任务书与初稿）
  const sceneBreakdownResult = await runSceneBreakdownStage(
    input, novelConfig, resumeCheckpoint, contextPack, callbacks, signal, notePartial, llmTraceRunId,
  )
  const sceneBreakdownPrompt = novelConfig.sceneBreakdownEnabled
    ? formatSceneBreakdownForPrompt(sceneBreakdownResult)
    : ""
  const stageContextPrompt = sceneBreakdownPrompt
    ? [contextPrompt, sceneBreakdownPrompt].filter(Boolean).join("\n\n")
    : contextPrompt
  await advanceStageBoundary()

  return {
    contextPack,
    customDeAiSkill,
    userMemoryStore,
    outlinePrompt,
    contextPrompt,
    stageContextPrompt,
    cachePrefix,
    contextPackLoadFailed,
    manualReviewReasons,
    thrilSoftGateReviewResults,
  }
}

async function runDraftAndDeltaPhase(params: {
  input: DeepChapterGenerationInput
  novelConfig: NovelConfig
  plannerConfig: LlmConfig
  writingConfig: LlmConfig
  trackedDeps: DeepChapterGenerationDeps
  signal: AbortSignal | undefined
  callbacks: DeepChapterGenerationCallbacks
  prep: ContextPreparationResult
  lengthSpec: ChapterLengthSpec
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined
  partialState: ReturnType<typeof createPartialState>
  clearPartial: () => void
  watchdog: WatchdogState | undefined
  pipelineGuard: ReturnType<typeof createChapterPipelineGuard>
  pollWatchdogAtBoundary: () => void
  statusMerger: ReturnType<typeof createStatusWriteMerger> | undefined
  advanceStageBoundary: () => Promise<void>
}): Promise<{
  taskBrief: string
  draftContent: string
  stateDeltaReviewResults: NovelReviewResult[]
}> {
  const {
    input, novelConfig, plannerConfig, writingConfig, trackedDeps, signal, callbacks,
    prep, lengthSpec, resumeCheckpoint, partialState, clearPartial, watchdog,
    pipelineGuard, pollWatchdogAtBoundary, statusMerger, advanceStageBoundary,
  } = params
  // 阶段2 + 2.5：任务书生成 + 纠偏
  const taskBrief = await generateTaskBrief(
    input, plannerConfig, trackedDeps, signal, callbacks,
    prep.outlinePrompt, prep.stageContextPrompt, lengthSpec, resumeCheckpoint, prep.contextPack, prep.cachePrefix,
    watchdog,
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  pipelineGuard.mark("task_brief")
  pollWatchdogAtBoundary()
  await statusMerger?.drain()

  // 阶段3 + 3.5：正文初稿 + 草稿纠偏（CORR-107：first-wins + 成功清除）
  const draftNotePartial = (reason: string) => {
    noteDraftPartialState(partialState, reason)
  }
  const rawDraftContent = await generateDraft(
    input, writingConfig, trackedDeps, signal, callbacks,
    prep.outlinePrompt, prep.stageContextPrompt, taskBrief, lengthSpec, resumeCheckpoint, prep.cachePrefix,
    draftNotePartial, clearPartial, watchdog,
    // F07: 用户确认的章节计划原文（原样透传；缺省 undefined → 提示词逐字节不变）。
    input.planBlueprint,
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  // 编排层成功点：draft 阶段零 partial + 内容完整 ⇒ 清除早期 partial（真正完整成功；降级/兜底不调）。
  if (!partialState.draftStageHadPartial) {
    const draftComplete = rawDraftContent.trim().length > 0 && !isMetaDraftContent(rawDraftContent) && countChapterChars(rawDraftContent) >= lengthSpec.minChars
    if (draftComplete) {
      clearPartial()
    }
  }
  await emitPipelineStageEvent({ projectPath: input.projectPath, kind: "generate", actor: "writer", chapterId: input.chapterNumber, modulePath: "src/lib/novel/deep-chapter-generation.ts", ok: rawDraftContent.trim().length > 0, detail: "章节初稿生成" })
  // 54 号设计 ②: format-normalizer 机械层接线 (character-arc humanizer-zh 吸收)。
  // Draft-first: 规范化只作用于草稿 (pending 阶段), 不直接回填正式正文;
  // 替换字典+AI 套话删除在审稿/返修前完成, 后续流程基于规范化草稿。
  // additive: 纯函数零 LLM, 默认 enableColloquial=false 保留口癖。
  const normalized = formatNormalize(rawDraftContent)
  if (normalized.changed) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段3.5：机械层规范化",
      [
        `替换 ${normalized.replacementCount} 处 · 删除套话 ${normalized.deleteCount} 处 · 感叹号降级 ${normalized.exclamationReduced} 处 · 连续标点修复 ${normalized.repeatedPunctFixed} 处`,
        normalized.text.length !== rawDraftContent.length
          ? `文本长度 ${rawDraftContent.length} → ${normalized.text.length}`
          : "文本长度不变",
      ].join("\n"),
    ))
  }
  const draftContent = normalized.text
  pipelineGuard.mark("draft")
  assertNotAborted(signal, USER_ABORT_MESSAGE)

  // Quality Foundation v1 / FR-C1: post-draft StateDelta light-check (warn-only by default).
  // Non-fatal: extract/check failures never block generation; results merge into reviewResults.
  const stateDeltaReviewResults = await runPostDraftStateDeltaLightCheck(
    input.projectPath,
    draftContent,
    input.chapterNumber,
    novelConfig,
    callbacks,
  )
  await advanceStageBoundary()
  return { taskBrief, draftContent, stateDeltaReviewResults }
}

async function runPolishAndTitlePhase(params: {
  input: DeepChapterGenerationInput
  novelConfig: NovelConfig
  writingConfig: LlmConfig
  polishConfig: LlmConfig
  trackedDeps: DeepChapterGenerationDeps
  callbacks: DeepChapterGenerationCallbacks
  signal: AbortSignal | undefined
  prep: ContextPreparationResult
  taskBrief: string
  stage45: Stage45OutcomeLike
  lengthSpec: ChapterLengthSpec
  notePartial: (reason: string) => void
  watchdog: WatchdogState | undefined
  llmTraceRunId: string
}): Promise<string> {
  const {
    input, novelConfig, writingConfig, polishConfig, trackedDeps, callbacks, signal,
    prep, taskBrief, stage45, lengthSpec, notePartial, watchdog, llmTraceRunId,
  } = params
  // 阶段7：简单审查与去AI味
  const finalContent = await finalPolishChapter(
    polishConfig,
    prep.outlinePrompt,
    prep.contextPrompt,
    taskBrief,
    stage45.currentContent,
    input,
    prep.contextPack,
    callbacks,
    trackedDeps,
    signal,
    prep.customDeAiSkill || undefined,
    prep.userMemoryStore ?? undefined,
    lengthSpec,
    prep.cachePrefix,
    notePartial,
    watchdog,
  )
  callbacks.onThinking?.(formatStageThinking(
    "阶段7：完成",
    stage45.revised
      ? "采用返修并完成简单审查、去AI味后的正文作为最终正文。"
      : "未发现阻断问题，已完成最后一遍简单审查与去AI味。",
  ))
  // 55 号设计 W1-4 (54② 收尾): 终稿回流幂等再规范化。
  // stage4.5 LLM 返修 + stage6 finalPolish 的输出不再过 normalizer (54 号半接线缺口);
  // 此处补一次幂等 normalize, 保证审计对象 = 最终交付物 (顺序不可颠倒)。
  // 纯函数零 LLM; 空内容/无替换 → 零开销路径。
  const finalNormalized = formatNormalize(finalContent)
  const normalizedContent = finalNormalized.text
  if (finalNormalized.changed) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段7：终稿规范化",
      `终稿回流规范化: 替换 ${finalNormalized.replacementCount} 处, 删除 ${finalNormalized.deleteCount} 处`,
    ))
  }
  // RV-001：标题生成真接线（唯一开关 = `novelConfig.autoGenerateChapterTitle` 真值）。
  // 只在「有章号 + 开关开 + 正文里没有富标题」时多跑一次 LLM；任何失败降级「第N章」，
  // 绝不阻断正文（ensureChapterTitle 内部 try/catch，本段不抛）。
  const titleOutcome = await ensureChapterTitle(normalizedContent, {
    chapterNumber: input.chapterNumber,
    llmConfig: writingConfig,
    autoGenerateChapterTitle: novelConfig.autoGenerateChapterTitle,
    signal,
    // 显式绑定生产 LLM 入口（便于审计「谁真的在调 generateChapterTitle」）。
    generateTitle: generateChapterTitle,
    traceRunId: llmTraceRunId,
  })
  if (titleOutcome.source === "generated" || titleOutcome.source === "content") {
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.5：章节标题",
      i18n.t("mainControl.draftTitleDone", {
        title: titleOutcome.title,
        source: i18n.t(TITLE_SOURCE_KEYS[titleOutcome.source]),
      }),
    ))
  } else if (titleOutcome.source === "fallback") {
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.5：章节标题",
      i18n.t("mainControl.draftTitleFailed", {
        n: input.chapterNumber ?? 0,
        message: titleOutcome.error ?? "",
      }),
    ))
  }
  return titleOutcome.content
}

async function runPolishAndFinalDeliveryPhase(params: {
  input: DeepChapterGenerationInput
  novelConfig: NovelConfig
  writingConfig: LlmConfig
  polishConfig: LlmConfig
  trackedDeps: DeepChapterGenerationDeps
  callbacks: DeepChapterGenerationCallbacks
  signal: AbortSignal | undefined
  prep: ContextPreparationResult
  taskBrief: string
  draftContent: string
  stage45: Stage45OutcomeLike
  mergedReviewResults: NovelReviewResult[]
  effectiveGenre: string | undefined
  lengthSpec: ChapterLengthSpec
  partialState: ReturnType<typeof createPartialState>
  notePartial: (reason: string) => void
  watchdog: WatchdogState | undefined
  llmTraceRunId: string
  recheckStateDelta: (content: string) => Promise<NovelReviewResult[]>
  pipelineGuard: ReturnType<typeof createChapterPipelineGuard>
  collectRunLlmCacheTelemetry: () => ReturnType<ReturnType<typeof createTrackedGenerationSession>["collectRunLlmCacheTelemetry"]>
}): Promise<DeepChapterGenerationResult> {
  const {
    input, novelConfig, writingConfig, polishConfig, trackedDeps, callbacks, signal,
    prep, taskBrief, draftContent, stage45, mergedReviewResults, effectiveGenre,
    lengthSpec, partialState, notePartial, watchdog, llmTraceRunId, recheckStateDelta,
    pipelineGuard, collectRunLlmCacheTelemetry,
  } = params
  const deliveredBeforeStage76 = await runPolishAndTitlePhase({
    input, novelConfig, writingConfig, polishConfig, trackedDeps, callbacks, signal,
    prep, taskBrief, stage45, lengthSpec, notePartial, watchdog, llmTraceRunId,
  })
  const stage76State = await runStage76FinalConsistencyReview({
    input, novelConfig, trackedDeps, callbacks, signal, contextPack: prep.contextPack,
    effectiveGenre, llmTraceRunId, taskBrief, draftContent, stage45, mergedReviewResults,
    thrilSoftGateReviewResults: prep.thrilSoftGateReviewResults,
    deliveredContent: deliveredBeforeStage76,
    partialReason: partialState.reason,
    recheckStateDelta,
  })

  // R2-W09 IC-02：上下文包整包构建失败时强制转人工且阻断绿灯自动采纳
  const finalDecisionGates = applyContextPackFailureGateGuard(stage76State.finalDecisionGates, prep.contextPackLoadFailed)
  const finalManualReviewRequired = stage45.manualReviewRequired || prep.contextPackLoadFailed
  if (prep.manualReviewReasons.length > 0) {
    callbacks.onThinking?.(formatStageThinking("阶段7.6：人工复核约束", prep.manualReviewReasons.join("\n")))
  }
  await persistChapterGateEvidence(input, novelConfig, writingConfig, trackedDeps, finalDecisionGates, stage45.retryCount)
  callbacks.onFinalContent?.(stage76State.deliveredContent)
  await runPostDeliveryAudits(input.projectPath, input.chapterNumber, stage76State.deliveredContent, callbacks)
  pipelineGuard.mark("final_polish")
  return buildDeepChapterResult({
    finalContent: stage76State.deliveredContent,
    taskBrief,
    draftContent,
    reviewResults: stage76State.finalReviewResults,
    stage45,
    decisionGates: finalDecisionGates,
    manualReviewRequired: finalManualReviewRequired,
    partialReason: partialState.reason,
    contextPack: prep.contextPack,
    llmCacheTelemetry: collectRunLlmCacheTelemetry(),
    pipelineTimings: pipelineGuard.snapshot(),
    dimensionResults: stage76State.finalDimensionResults,
    finalConsistencyReviewed:
      stage76State.finalSemanticallyReviewedContent === stage76State.deliveredContent && !finalManualReviewRequired,
  })
}

/** 深度章节生成主编排入口：串联路由、上下文装配、任务书/初稿生成、审稿返修、润色与终稿复核。 */
export async function runDeepChapterGeneration(
  input: DeepChapterGenerationInput,
  callbacks: DeepChapterGenerationCallbacks = {},
  deps: DeepChapterGenerationDeps = DEFAULT_DEEP_CHAPTER_DEPS,
  signal?: AbortSignal,
): Promise<DeepChapterGenerationResult> {
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  const pipelineGuard = createChapterPipelineGuard(input)
  // ISS-20260709-019/020 & ISS-20260719-CE-001: 绑定 metrics/continuity sink 与隔离可还原的 runTraceId
  const { restoreTrace } = bindDeepChapterObservability(input.projectPath, input.chapterNumber, {
    setMetricsFilePath,
    setContinuityMetricsFilePath,
    getMetricsTraceId,
    setMetricsTraceId,
    getLogTraceId,
    setLogTraceId,
  })
  const { llmTraceRunId, trackedDeps, collectRunLlmCacheTelemetry, unsubscribeLlmTrace } =
    createTrackedGenerationSession(deps, input.chapterNumber)
  let statusMerger: ReturnType<typeof createStatusWriteMerger> | undefined
  try {
    // ISS-20260709-045: 散装闭包改类型化状态对象（CORR-107 语义不变：first-wins + 成功清除）。
    const partialState = createPartialState()
    const notePartial = (reason: string) => notePartialState(partialState, reason)
    const clearPartial = () => clearPartialState(partialState)
    const resumeCheckpoint = input.resumeCheckpoint
    const baseWritingConfig = resolveWritingConfig(input.llmConfig)
    const novelConfig = input.novelConfig
    const lengthSpec = resolveCurrentChapterLengthSpec(novelConfig)

    // ── DEBT-20260822-t34-wiring：watchdog + status-write-merger ──
    const watchdog = input.watchdog
    statusMerger = input.snapshotWriter
      ? createStatusWriteMerger({ write: input.snapshotWriter, now: () => Date.now() })
      : undefined
    const pollWatchdogAtBoundary = () => { if (watchdog) pollWatchdog(watchdog, Date.now()) }
    const advanceStageBoundary = async () => {
      assertNotAborted(signal, USER_ABORT_MESSAGE)
      pollWatchdogAtBoundary()
      await statusMerger?.drain()
    }

    const writingConfig = await applyRouteSelectionPhase(
      input, resumeCheckpoint, novelConfig, baseWritingConfig, callbacks, statusMerger,
    )
    // 可选角色模型槽位解析：槽位留空时原样返回 writingConfig（零行为变更、零 store 读取）。
    const plannerConfig = resolveOptionalRoleModel(writingConfig, novelConfig, "planner")
    const polishConfig = resolveOptionalRoleModel(writingConfig, novelConfig, "polish")

    const prep = await prepareContextAndScenesPhase({
      input, novelConfig, plannerConfig, trackedDeps, resumeCheckpoint, callbacks,
      signal, llmTraceRunId, pipelineGuard, notePartial, advanceStageBoundary,
    })
    const { taskBrief, draftContent, stateDeltaReviewResults } = await runDraftAndDeltaPhase({
      input, novelConfig, plannerConfig, writingConfig, trackedDeps, signal, callbacks,
      prep, lengthSpec, resumeCheckpoint, partialState, clearPartial, watchdog,
      pipelineGuard, pollWatchdogAtBoundary, statusMerger, advanceStageBoundary,
    })

    const effectiveGenre = input.genre ?? novelConfig.genre
    // 阶段4-5：AI 审稿 + 返修循环（R2-W05：注入初稿 StateDelta 轻检 findings 与返修重检回调，纳入 P0 consistency 门）
    const recheckStateDelta = (content: string) =>
      runPostDraftStateDeltaLightCheck(input.projectPath, content, input.chapterNumber, novelConfig, callbacks)
    const stage45 = await runReviewAndRepair({
      generation: { input, novelConfig, writingConfig, contextPack: prep.contextPack, draftContent, resumeCheckpoint },
      prompts: { outlinePrompt: prep.outlinePrompt, contextPrompt: prep.contextPrompt, taskBrief, lengthSpec, cachePrefix: prep.cachePrefix },
      runtime: { deps: trackedDeps, signal, notePartial, watchdog, traceRunId: llmTraceRunId },
      callbacks,
      stateDelta: { initialResults: stateDeltaReviewResults, recheck: recheckStateDelta },
    })
    pipelineGuard.mark("review_repair")
    const includeInitialStateDelta =
      !stage45.revised && !stage45.reviewResults.some((item) => item.type === "state_delta_light_check")
    const mergedReviewResults = [
      ...prep.thrilSoftGateReviewResults,
      ...(includeInitialStateDelta ? stateDeltaReviewResults : []),
      ...stage45.reviewResults,
    ]
    if (stage45.manualHandoff) {
      const guardedHandoffGates = applyContextPackFailureGateGuard(stage45.decisionGates, prep.contextPackLoadFailed)
      await persistChapterGateEvidence(input, novelConfig, writingConfig, trackedDeps, guardedHandoffGates, stage45.retryCount)
      callbacks.onFinalContent?.(stage45.currentContent)
      // DEBT-20260822-t34-wiring: run-end flush of pending status writes.
      // R1-F2：flush 失败不再裸吞，记 warn 留痕（仍不阻断 run 返回）。
      if (statusMerger) {
        await statusMerger.flush().catch((err: unknown) => {
          /* v8 ignore next -- 台账 deep-chapter-generation.ts L635-639：legacy 路径 pending 恒空，flush 不抛错 */
          logger.warn("deep-chapter", `status flush failed (manualHandoff): ${toErrorMessage(err)}`)
        })
      }
      return buildDeepChapterResult({
        finalContent: stage45.currentContent,
        taskBrief,
        draftContent,
        reviewResults: mergedReviewResults,
        stage45,
        decisionGates: guardedHandoffGates,
        manualReviewRequired: true,
        partialReason: partialState.reason,
        contextPack: prep.contextPack,
        llmCacheTelemetry: collectRunLlmCacheTelemetry(),
        pipelineTimings: pipelineGuard.snapshot(),
        dimensionResults: stage45.dimensionResults,
      })
    }
    await advanceStageBoundary()

    return await runPolishAndFinalDeliveryPhase({
      input, novelConfig, writingConfig, polishConfig, trackedDeps, callbacks, signal,
      prep, taskBrief, draftContent, stage45, mergedReviewResults, effectiveGenre,
      lengthSpec, partialState, notePartial, watchdog, llmTraceRunId,
      recheckStateDelta, pipelineGuard, collectRunLlmCacheTelemetry,
    })
  } finally {
    unsubscribeLlmTrace?.()
    if (statusMerger) {
      await statusMerger.flush().catch((err: unknown) => {
        /* v8 ignore next -- 台账 deep-chapter-generation.ts L834-838：同上（run-end 侧） */
        logger.warn("deep-chapter", `status flush failed (run-end): ${toErrorMessage(err)}`)
      })
    }
    // 两者内部已捕获全部异常并仅记日志，不会 reject，失败不影响生成结果；内层 finally 兜底还原 traceId
    try {
      await flushMetrics()
      await flushContinuityMetrics()
    } finally {
      restoreTrace()
    }
  }
}

/**
 * Quality Foundation v1: pre-write outline thril soft-gate.
 * Heuristic checklist on outline text; never hard-blocks generation.
 * FIX-1 conflict is warning with type outline_thrill_fix1 (not ackable as literary pass).
 */
function runPreWriteOutlineThrillSoftGate(
  outlinePrompt: string,
  chapterNumber: number | undefined,
  novelConfig: NovelConfig,
  callbacks: DeepChapterGenerationCallbacks,
): NovelReviewResult[] {
  if (novelConfig.outlineThrillSoftGateEnabled === false) return []
  try {
    const outlineText = [
      outlinePrompt,
      // chapter-specific outline may already be inside pack-rendered outlinePrompt
    ].filter(Boolean).join("\n\n")
    const { results, reviewResults, summary } = runOutlineThrillSoftGate(
      outlineText,
      chapterNumber,
    )
    const ackMap = getWikiStorePort().getState().thrilSoftGateAcknowledgedByChapter
    const acknowledged = isThrillSoftGateAcknowledged(ackMap, chapterNumber)
    const thinking = formatThrillSoftGateThinkingWithAck(results, acknowledged)
    callbacks.onThinking?.(formatStageThinking("阶段1.2：大纲 thril 软门", thinking))
    if (summary.fix1Blocked) {
      logger.warn("DeepChapter", "outline thril soft-gate: FIX-1 conflict cue", {
        chapterNumber,
        failCount: summary.failCount,
        acknowledged,
      })
    }
    return reviewResults
  } catch (error) {
    logger.warn("DeepChapter", "outline thril soft-gate failed (non-fatal)", {
      error: toErrorMessage(error),
    })
    return []
  }
}

// 阶段0：前情分析（仅当章节号>1，且设置开启时；记忆库的近期摘要与上一章结尾仍会注入）
async function runPreviousChaptersAnalysis(
  input: DeepChapterGenerationInput,
  writingConfig: LlmConfig,
  novelConfig: NovelConfig,
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  callbacks: DeepChapterGenerationCallbacks,
  signal?: AbortSignal,
  traceRunId?: string,
): Promise<string> {
  if (!(input.chapterNumber && input.chapterNumber > 1 && !resumeCheckpoint && novelConfig.deepPreviousChaptersAnalysis)) {
    return ""
  }
  callbacks.onThinking?.(formatStageThinking("阶段0：前情分析", "正在读取并分析前3章完整内容..."))
  const { analyzePreviousChapters } = await import("./previous-chapters-analysis")
  const normalizedTraceRunId = traceRunId?.trim() || undefined
  let previousChaptersAnalysis = ""
  try {
    previousChaptersAnalysis = await analyzePreviousChapters(
      input.projectPath, input.chapterNumber, writingConfig, 3, signal,
      ...(normalizedTraceRunId ? [normalizedTraceRunId] : []),
    )
    if (previousChaptersAnalysis) {
      callbacks.onThinking?.(formatStageThinking(
        "阶段0：前情分析",
        `已完成前情分析（${previousChaptersAnalysis.length}字）\n\n${previousChaptersAnalysis.slice(0, 500)}...`,
      ))
    }
  } catch (error) {
    // F-16 (CWE-532): message-only to avoid leaking provider request details.
    logger.error("deep-chapter-generation", "前情分析失败", { error: toErrorMessage(error) })
  }
  return previousChaptersAnalysis
}

async function finalPolishChapter(
  writingConfig: LlmConfig,
  outlinePrompt: string,
  contextPrompt: string,
  taskBrief: string,
  currentContent: string,
  input: DeepChapterGenerationInput,
  contextPack: ContextPack,
  callbacks: DeepChapterGenerationCallbacks,
  deps: DeepChapterGenerationDeps,
  signal?: AbortSignal,
  customDeAiSkill?: string,
  userMemoryStore?: UserMemoryStore,
  lengthSpec: ChapterLengthSpec = resolveChapterLengthSpec(),
  cachePrefix?: string,
  onPartial?: (reason: string) => void,
  watchdog?: WatchdogState,
): Promise<string> {
  const result = await executeStage6SpanPolish({
    writingConfig,
    outlinePrompt,
    contextPrompt,
    taskBrief,
    currentContent,
    input,
    contextPack,
    callbacks,
    deps,
    signal,
    customDeAiSkill,
    userMemoryStore,
    lengthSpec,
    cachePrefix,
    onPartial,
    watchdog,
  })
  return result.content
}

// ── 解析/缓存辅助子模块（arch-risk W4 god-object 拆分）────────────────────
// resolveCurrentChapterLengthSpec/resolveWritingConfig/applyCachePrefix 已抽离到
// deep-chapter-resolve.ts；import 供编排使用 + applyCachePrefix re-export。
import {
  resolveCurrentChapterLengthSpec,
  resolveWritingConfig,
} from "./deep-chapter-resolve"
export { applyCachePrefix } from "./deep-chapter-resolve"
