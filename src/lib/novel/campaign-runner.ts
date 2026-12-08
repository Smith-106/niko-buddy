// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 预演式批量战役调度器 (Autonomous Draft Campaign Runner)
 *
 * 核心设计目标：
 * 1. 自动化跨章推进：支持长程批量自主写作任务（如连写第 N 到第 N+K 章），
 *    自动串联上下文装配、分章计划、正文起草与三级门控自愈回路。
 * 2. 严格守卫 Draft-first 安全边界：
 *    - 战役运行期间所有产出物皆保存在内存沙箱与独立草稿态（pending/ready）中，
 *      未经作者明确 Accept 前禁止向正式目录（wiki/chapters/*.md）覆盖写入 final 态，
 *      禁止向底层的正式 Canon 事实库直接落盘，杜绝级联幻觉与知识库污染。
 * 3. 动态前情传递：
 *    - 当连续生成第 M+1 章时，自动将前序在沙箱中生成的第 M 章作为连续性参考输入，
 *      保证多章批量生成时的叙事、人物性格与情节因果高度连贯。
 * 4. 批量验收晋升：
 *    - 提供 batchAcceptCampaignDrafts 事务化批量提交接口，经作者统一审阅后一键
 *      落盘正式正文，并顺序触发章节摄取与事实双写。
 *    - DF-1: 战役路径不经过聊天会话生命周期，验收前必须先注册（复用）受管草稿
 *      （ready），accept 的 Draft-first 校验才成立；晋升失败必须如实失败
 *      （不降级直写正式正文、不计入 acceptedCount），acceptedCount 只统计
 *      真源落接受态的章节。
 */

import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"

import type { LlmSessionCacheTelemetry } from "@/lib/llm-request-trace"
import { estimateTokens } from "@/lib/token-estimator"
import { normalizePath } from "@/lib/path-utils"
import { recordModuleHit } from "./module-heat"
import { createDirectory } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"

function countWords(text: string): number {
  return text.replace(/\s/g, "").length
}
import { buildCarryoverContext } from "./campaign-memory"
// C6 接线（B2 段摘要滚动最小版）：最新段摘要文本来源；load 失败降级 "" 不阻断巡航。
import { getLatestSegmentSummaryText, loadSegmentSummaries } from "./segment-summary"
// B2 弧结算真实边界（P1-6）：纯函数边界解析 + 大纲模型/卷册元数据读取（失败非致命）。
import { resolveArcEndChapterForChapter, shouldTriggerArcSettlement } from "./arc-settlement"
import type { OutlineModel } from "./outline-model"
import { loadOutlineModel } from "./outline-model-store"
import { getChapterVolumes, type VolumeMeta } from "./volume"
import {
  assembleChapterRequest,
  buildBaseRequest,
  buildCharacterConstraint,
  buildInterviewAnchor,
  buildPovConstraint,
  buildStageHint,
  enrichWithEventPool,
} from "./chapter-request-builder"
import { listBindableNovelCharacters } from "./bindable-characters"
import {
  DISMANTLING_DIRECTIVE_MAX_CHARS,
  buildEnabledDismantlingDirective,
  loadDismantlingLibrary,
} from "./dismantling"
import { loadBinding } from "./story-simulation/framework-binding"
import {
  runDeepChapterGeneration,
  type DeepChapterDecisionGates,
} from "./deep-chapter-generation"
import {
  assertNoSalvageFailedGate,
  PipelineTimingCollector,
  runOverlappedChapterPipeline,
  type OverlappedGateOutcome,
  type PipelineTimingSummary,
} from "./pipeline-concurrency"
import type { NovelReviewResult } from "./review-adapter"
import {
  buildArbitrationRequest,
  type ArbitrationDirective,
  type ArbitrationRequest,
} from "./cruise-arbitration"
import { decidePausedChapter, type PausedChapterDecision } from "./cruise-wiring"
import { chapterMarkdownHasBody, readManagedChapterHeader } from "./chapter-save-strategy"
import { findChapterFileByNumber, invalidateChapterCache } from "./chapter-utils"
import { resolveChapterTitle } from "./chapter-typography"
import { decideDraftAdoptionGate } from "./deep-chapter-decision-gates"
import { markChapterDraftSaved, writeDraft } from "./draft-manager"
import { DRAFTS_DIR, type DraftGateStatus } from "./lifecycle-types"
import { buildManagedChapterDocument, commitAcceptedDeepChapterDraft, readManagedChapterForWrite } from "./formal-writeback"
import {
  appendStageMetric,
  buildNextStatus,
  digestManagedDraftBody,
  markExternalDraftAcceptedInStatus,
  registerManagedCampaignDraft,
  syncExternalDraftToSessionStatus,
  updateNovelSessionStatus,
} from "./novel-session-status"

/**
 * M2 巡航满血预设：缺省 novelConfig 时默认开启场景拆解（sceneBreakdownEnabled），
 * 群戏/多线结构密度提升；显式传入的 novelConfig 仍优先，零破坏。
 * 大纲多智能体编排已按 opt-in（novelConfig.enableMultiAgentOutline === true）接线至 autonomous-incubator 阶段 4（缺省关闭，避免重型一次性任务自动触发）。
 */
export const CRUISE_FULL_CONFIG: NovelConfig = {
  ...DEFAULT_NOVEL_CONFIG,
  sceneBreakdownEnabled: true,
}

export interface CampaignChapterResult {
  chapterNumber: number
  title?: string
  content: string
  taskBrief: string
  draftContent: string
  decisionGates?: DeepChapterDecisionGates
  reviewedBodySha256?: string
  reviewResults: NovelReviewResult[]
  revised: boolean
  wordCount: number
  /** W2-2: 真实 token 开销（来自 genResult.llmCacheTelemetry.totalTokens）。 */
  tokenCost?: number
  /** W2-2: 本章深成运行采集的 LLM 前缀缓存遥测汇总。 */
  llmCacheTelemetry?: LlmSessionCacheTelemetry
  status: "ready" | "failed" | "blocked" | "partial"
  error?: string
  /**
   * F3 仲裁跳章标记：经 arbitrationProvider 返回 skip-chapter 指令后置 true，
   * 原 blocked/partial 现场保留备查，战役继续推进下一章。缺省 undefined。
   */
  skipped?: boolean
  /** 全自动巡航模式下是否已自动提交晋升正式章节 */
  autoAccepted?: boolean
  /** 全自动巡航模式下是否已有可验证的事实库摄取回执 */
  autoIngested?: boolean
  /** 未自动晋升时落盘到 `.qm-drafts/` 的待审草稿 ID */
  draftId?: string
  /** 未自动晋升时落盘到 `.qm-drafts/<draftId>.md` 的完整路径 */
  draftPath?: string
  /** 本章是否命中弧末结算边界并触发了 arc-settlement 信号 */
  arcSettlementTriggered?: boolean
  /** 本章命中的弧尾章号（未命中时 undefined） */
  arcEndChapter?: number
}

/**
 * 解析 Campaign 未自动晋升章写入 `.qm-drafts/` 时的真实门控标记。
 * 严格约束：仅当 `status === "ready"` 且已计算 `reviewedBodySha256`（通过全量语义审校）时
 * 才允许标为 `"passed"`；截断/拦截/人工复核/未过审草稿一律诚实标为对应阻塞态或 `"unassessed"`。
 */
export function resolveCampaignDraftAdoptionGate(input: {
  status: CampaignChapterResult["status"]
  reviewedBodySha256?: string
  partial?: boolean
  manualReviewRequired?: boolean
  finalConsistencyReviewed?: boolean
  decisionGates?: DeepChapterDecisionGates
}): DraftGateStatus {
  assertNoSalvageFailedGate(input, "resolveCampaignDraftAdoptionGate")
  const isPartial = Boolean(input.partial || input.status === "partial")
  if (isPartial) return "partial"
  if (input.status === "ready" && Boolean(input.reviewedBodySha256)) {
    return "passed"
  }
  if (input.decisionGates) {
    const decided = decideDraftAdoptionGate(input.decisionGates, {
      reviewed: input.finalConsistencyReviewed === true,
      manualReviewRequired: input.manualReviewRequired,
      partial: isPartial,
    })
    return decided === "passed" ? "unassessed" : decided
  }
  if (input.manualReviewRequired) return "manual_review"
  if (input.status === "blocked") return "blocked"
  return "unassessed"
}

export interface CampaignRunOptions {
  projectPath: string
  /** 起始章节号 (1-based) */
  startChapter: number
  /** 本次战役连续生成章数 */
  chapterCount: number
  llmConfig: LlmConfig
  novelConfig?: NovelConfig
  /** 可选题材覆盖；缺省回退 novelConfig.genre 透传至深章生成与审查门控。 */
  genre?: string
  incubationSkeletons?: ReadonlyMap<string, string>
  /**
   * 全自动巡航推进模式 (Autonomous Cruise Mode)
   * 仅当同时显式提供 `confirmAutoAccept: true` 二次硬确认时，单章门控全绿才会
   * 自动原地提交正式章节并执行事实库摄取；否则降级为草稿模式，保留在 ready 态。
   */
  cruiseMode?: boolean
  /**
   * Draft-first 二次硬确认：必须与 `cruiseMode: true` 同时为 true 才允许巡航自动
   * 调用 batchAcceptCampaignDrafts 写入正式章节；缺省或 false 时仅保留 ready 草稿。
   */
  confirmAutoAccept?: boolean
  /**
   * 可选显式弧尾章号列表（1-based）；缺省时自动从 outline-model.json 与卷册元数据解析。
   */
  arcEndChapters?: readonly number[]
  /**
   * F3 仲裁执行闭环：cruise-paused 分支的仲裁指令提供者。
   * 缺省 undefined → 保持现有 paused 行为（安全挂起待人工介入）；
   * 返回 null 亦视为无指令，走现有 paused 行为。
   */
  arbitrationProvider?: (req: ArbitrationRequest) => Promise<ArbitrationDirective | null>
  /** 自定义每章任务指令生成器，若未提供则根据默认模式自动生成任务请求 */
  buildChapterRequest?: (chapterNumber: number) => string | Promise<string>
  /**
   * 事件池动态注入开关（E2 成本闸）：默认关闭零成本；开启后默认分支每章多 1 次
   * LLM 调用生成事件候选，失败自动直通不断巡航。
   */
  enableEventPool?: boolean
  /** 每章开始时的回调 */
  onChapterStart?: (chapterNumber: number, current: number, total: number) => void
  /** 每章完成时的回调 */
  onChapterComplete?: (chapterNumber: number, result: CampaignChapterResult) => void
  /** 整体进度或状态更新回调 */
  onProgress?: (info: { stage: string; current: number; total: number; message: string }) => void
  signal?: AbortSignal
  /** P1-2 opt-in：开启 gate(n-1) || writer(n) 重叠调度（默认关闭，保持串行等价）。 */
  overlapGateWithWriter?: boolean
  /** P1-2 opt-in：门控阻断时中止在途 writer(n)（默认 false，保留隔离 pending 草稿）。 */
  abortInFlightWriterOnGateFailure?: boolean
  /** P1-2 opt-in：开启阶段墙钟耗时采样。 */
  enableTimingTrace?: boolean
  /** P1-2 opt-in：自定义重叠门控评估器（缺省基于 decisionGates 机械判定）。 */
  overlapGateEvaluator?: (draft: CampaignOverlappedDraft) => Promise<OverlappedGateOutcome>
}

export interface CampaignOverlappedDraft {
  chapterNumber: number
  userRequest: string
  genResult: Awaited<ReturnType<typeof runDeepChapterGeneration>>
}

export interface CampaignReport {
  projectPath: string
  startChapter: number
  endChapter: number
  totalChapters: number
  completedChapters: number
  totalWords: number
  startTime: string
  endTime: string
  results: CampaignChapterResult[]
  /** 本次战役是否命中至少一个弧末结算边界 */
  arcSettlementTriggered?: boolean
  /** 本次战役触发弧末结算边界的章号列表 */
  arcSettlementChapters?: number[]
  overlappedPairs?: Array<{ gateChapter: number; writerChapter: number }>
  pipelineTimings?: PipelineTimingSummary
  summary: {
    allPassed: boolean
    readyCount: number
    failedCount: number
  }
}

export interface BatchAcceptResult {
  acceptedCount: number
  chapterPaths: string[]
  ingestedCount: number
}

/**
 * H1 晋升收拢：可验收过滤纯函数。
 * 仅保留就绪、未自动落盘、带复核凭证且正文非空的草稿；正式接受时重新验证门控与正文摘要。
 */
export function filterAcceptableChapters(
  chapterResults: CampaignChapterResult[],
): CampaignChapterResult[] {
  return chapterResults.filter((c) => c.status === "ready" && !c.autoAccepted && !!c.reviewedBodySha256 && c.content.trim().length > 0)
}

/**
 * F2 零成本视点提取（尽力而为纯读）：从框架绑定对象上探测视点人物声明。
 * FrameworkBinding 标准形态无视点字段，未声明时返回 null（绝不臆造 POV）。
 */
function extractBindingPovName(binding: unknown): string | null {
  if (typeof binding !== "object" || binding === null) return null
  const rec = binding as unknown as Record<string, unknown>
  const candidates: unknown[] = [
    rec["povCharacter"],
    rec["pov"],
    rec["povName"],
    rec["viewpointCharacter"],
    rec["viewpoint"],
  ]
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c.trim()
  }
  return null
}

/**
 * R3 无头遥测私有纯函数（不导出）：墙钟差，负值钳 0。
 */
function stageLatencyMs(t0: number): number {
  const d = Date.now() - t0
  return d < 0 ? 0 : d
}

/**
 * R3 无头遥测私有纯函数（不导出）：战役 partial 唯一规则。
 * ready 且未 skip → false；partial/blocked/failed 或 skipped → true。
 */
function campaignPartial(status: CampaignChapterResult["status"], skipped?: boolean): boolean {
  return !(status === "ready" && !skipped)
}

function buildCampaignChapterStageMetric(
  chapterNumber: number,
  result: CampaignChapterResult,
  startedAtMs: number,
) {
  const telemetry = result.llmCacheTelemetry
  const realTokenCost = typeof result.tokenCost === "number" && Number.isFinite(result.tokenCost) && result.tokenCost > 0 ? result.tokenCost : undefined
  return {
    stage: "campaign:chapter" as const,
    chapterId: `chapter-${String(chapterNumber).padStart(3, "0")}`,
    tokenCost: realTokenCost ?? (result.content ? estimateTokens(result.content) : 0),
    ...(telemetry ? {
      inputTokens: telemetry.inputTokens, outputTokens: telemetry.outputTokens,
      cachedInputTokens: telemetry.cachedInputTokens, cacheHitRatePct: telemetry.hitRatePct, savedTokens: telemetry.savedTokens,
    } : {}),
    latencyMs: stageLatencyMs(startedAtMs), partial: campaignPartial(result.status, result.skipped), timestamp: new Date().toISOString(),
  }
}

function describeCruisePause(chapter: CampaignChapterResult): string {
  if (chapter.status !== "ready") return `门控未通过(${chapter.status})`
  return chapter.reviewedBodySha256 ? "正式正文未验收落盘" : "缺少与正文绑定的复核凭证"
}

async function resolveCampaignChapterInputs(
  pp: string, currentChapterNum: number, endChapter: number, previousDraftSummary: string, options: CampaignRunOptions,
): Promise<{ userRequest: string; dismantlingDirective?: string; dismantlingStructureDirective?: string }> {
  let userRequest: string
  if (options.buildChapterRequest) {
    userRequest = await options.buildChapterRequest(currentChapterNum)
  } else {
    let characterNames: string[] = []
    try { characterNames = await listBindableNovelCharacters(pp) } catch (err) { logger.warn("campaign-runner", "listBindableNovelCharacters failed", { error: toErrorMessage(err) }); characterNames = [] }
    let povName: string | null = null
    try { povName = extractBindingPovName(await loadBinding(pp)) } catch (err) { logger.warn("campaign-runner", "loadBinding failed", { error: toErrorMessage(err) }); povName = null }
    const povOthers = povName ? characterNames.filter((n) => n !== povName) : characterNames
    userRequest = assembleChapterRequest({
      base: buildBaseRequest(currentChapterNum), character: buildCharacterConstraint(characterNames),
      pov: buildPovConstraint(povName, povOthers), interview: buildInterviewAnchor([]),
      stage: buildStageHint(currentChapterNum, endChapter), carryover: previousDraftSummary,
    })
    if (options.enableEventPool) {
      userRequest = await enrichWithEventPool({
        request: userRequest, projectPath: pp, llmConfig: options.llmConfig,
        characters: characterNames, chapterNumber: currentChapterNum, totalChapters: endChapter,
      })
    }
  }
  const dismantlingDirective = previousDraftSummary
    ? `【前序连贯性前情承接】上一章正文概要/选段：\n${previousDraftSummary.slice(0, 1500)}` : undefined
  let dismantlingStructureDirective: string | undefined
  try {
    dismantlingStructureDirective = buildEnabledDismantlingDirective(await loadDismantlingLibrary(pp), DISMANTLING_DIRECTIVE_MAX_CHARS) || undefined
  } catch (dismantlingErr) {
    logger.warn("campaign-runner", "loadDismantlingLibrary failed (non-fatal)", { error: toErrorMessage(dismantlingErr) })
  }
  return { userRequest, dismantlingDirective, dismantlingStructureDirective }
}

async function persistCampaignPendingDraft(
  pp: string, currentChapterNum: number, genResult: CampaignOverlappedDraft["genResult"],
  attemptStatus: CampaignChapterResult["status"], reviewedBodySha256?: string, forceUnassessed = false,
): Promise<{ draftId?: string; draftPath?: string }> {
  const persistableBody = genResult.finalContent.trim().length > 0 ? genResult.finalContent : genResult.draftContent
  if (persistableBody.trim().length === 0) return {}
  const isPartial = attemptStatus === "partial" || Boolean(genResult.partial)
  const adoptionGate: DraftGateStatus = forceUnassessed ? "unassessed" : resolveCampaignDraftAdoptionGate({
    status: attemptStatus, reviewedBodySha256, partial: isPartial, manualReviewRequired: genResult.manualReviewRequired,
    finalConsistencyReviewed: genResult.finalConsistencyReviewed, decisionGates: genResult.decisionGates,
  })
  try {
    const sourceConversationId = `autonomous-campaign:chapter-${currentChapterNum}`
    const writtenDraft = await writeDraft(pp, `第${currentChapterNum}章`, persistableBody, { sourceConversationId, partial: isPartial, adoptionGate })
    const draftId = writtenDraft.id, draftPath = `${pp.replace(/\/+$/, "")}/${DRAFTS_DIR}/${writtenDraft.id}.md`
    try {
      await syncExternalDraftToSessionStatus({
        projectPath: pp, draftId, draftPath, chapterName: writtenDraft.chapterName ?? `第${currentChapterNum}章`,
        chapterNumber: currentChapterNum, targetKey: `chapter:${currentChapterNum}`, sourceConversationId,
      })
    } catch (syncErr) {
      logger.warn("campaign-runner", "sync external chapter draft to session status failed (non-fatal)", {
        projectPath: pp, draftId, chapterNumber: currentChapterNum, error: toErrorMessage(syncErr),
      })
    }
    return { draftId, draftPath }
  } catch (draftErr) {
    logger.warn("campaign-runner", "persist unaccepted chapter draft failed (non-fatal)", {
      projectPath: pp, chapterNumber: currentChapterNum, error: toErrorMessage(draftErr),
    })
    return {}
  }
}

async function recordCampaignStageMetricSafe(pp: string, chapterNumber: number, result: CampaignChapterResult, t0: number): Promise<void> {
  try {
    if (typeof appendStageMetric === "function") await appendStageMetric(pp, buildCampaignChapterStageMetric(chapterNumber, result, t0))
  } catch (err) { logger.warn("campaign-runner", "appendStageMetric failed (non-fatal)", { error: toErrorMessage(err) }) }
}

function toOverlappedChapterResult(
  draft: CampaignOverlappedDraft, status: CampaignChapterResult["status"],
  extra: Partial<Pick<CampaignChapterResult, "reviewedBodySha256" | "autoAccepted" | "autoIngested" | "draftId" | "draftPath">> = {},
): CampaignChapterResult {
  const { chapterNumber, genResult } = draft
  return {
    chapterNumber, content: genResult.finalContent, taskBrief: genResult.taskBrief, draftContent: genResult.draftContent,
    decisionGates: genResult.decisionGates, reviewResults: genResult.reviewResults, revised: genResult.revised,
    wordCount: countWords(genResult.finalContent), status, ...extra,
  }
}

async function updateCampaignSessionPointerSafe(
  pp: string, updatedAt: string, status: "running" | "completed" | "blocked", activeStepIndex: number, phase: "start" | "end",
): Promise<void> {
  try {
    await updateNovelSessionStatus(pp, (s) =>
      s ? buildNextStatus(s, { updated_at: updatedAt, status, active_step_index: activeStepIndex }) : null,
    )
  } catch (err) {
    console.warn(`[campaign-runner] R3 ${phase} pointer telemetry failed (non-fatal):`, err)
  }
}

async function loadLatestSegmentSummarySafe(pp: string): Promise<string> {
  try {
    return getLatestSegmentSummaryText(await loadSegmentSummaries(pp))
  } catch (err) {
    logger.warn("campaign-runner", "loadSegmentSummaries failed (non-fatal)", { error: toErrorMessage(err) })
    return ""
  }
}

async function loadOutlineModelSafe(pp: string): Promise<OutlineModel | null> {
  try {
    const loadedOutline = await loadOutlineModel(pp)
    return loadedOutline?.model ?? null
  } catch (outlineErr) {
    logger.warn("campaign-runner", "loadOutlineModel failed during campaign init (non-fatal)", { projectPath: pp, error: toErrorMessage(outlineErr) })
    return null
  }
}

async function resolveArbitrationDecisionSafe(
  chapterNum: number, current: number, total: number, activeResult: CampaignChapterResult,
  arbitrationProvider: CampaignRunOptions["arbitrationProvider"], onProgress: CampaignRunOptions["onProgress"],
): Promise<PausedChapterDecision | null> {
  const arbitrationRequest = buildArbitrationRequest(activeResult)
  onProgress?.({ stage: "arbitration-pending", current, total, message: JSON.stringify(arbitrationRequest) })
  if (!arbitrationProvider) {
    console.warn(`[campaign-runner] 第 ${chapterNum} 章门控未通过(${activeResult.status})，未配置 arbitrationProvider，保持安全挂起待人工审阅。`)
    onProgress?.({ stage: "arbitration-no-provider", current, total, message: `[第 ${chapterNum} 章] 未配置仲裁指令提供者，保持安全挂起待人工审阅。` })
    return null
  }
  let directive: ArbitrationDirective | null = null
  try {
    directive = await arbitrationProvider(arbitrationRequest)
  } catch (providerErr) {
    console.warn(`[campaign-runner] 第 ${chapterNum} 章仲裁指令获取失败，保持安全挂起:`, providerErr)
  }
  try {
    return decidePausedChapter(arbitrationRequest, directive)
  } catch (decisionErr) {
    console.warn(`[campaign-runner] 第 ${chapterNum} 章仲裁指令非法，保持安全挂起:`, decisionErr)
    return null
  }
}

async function evaluateChapterArcSettlement(
  pp: string, chapterNum: number, current: number, total: number, result: CampaignChapterResult,
  outlineModel: OutlineModel | null, explicitArcEnds: readonly number[] | undefined,
  arcSettlementChapters: number[], onProgress: CampaignRunOptions["onProgress"],
): Promise<void> {
  let chapterVolumes: VolumeMeta[] = []
  try {
    chapterVolumes = await getChapterVolumes(pp, chapterNum)
  } catch (volErr) {
    logger.warn("campaign-runner", "getChapterVolumes failed during arc settlement check (non-fatal)", { projectPath: pp, chapterNumber: chapterNum, error: toErrorMessage(volErr) })
    chapterVolumes = []
  }
  const arcEndChapter = resolveArcEndChapterForChapter(chapterNum, { outlineModel, volumes: chapterVolumes, explicitArcEnds })
  if (!shouldTriggerArcSettlement(chapterNum, arcEndChapter)) return
  result.arcSettlementTriggered = true
  if (arcEndChapter !== null) result.arcEndChapter = arcEndChapter
  arcSettlementChapters.push(chapterNum)
  onProgress?.({ stage: "arc-settlement", current, total, message: `[第 ${chapterNum} 章] 弧边界（第 ${arcEndChapter} 章）到达，待结算（当前仅可观测，不自动执行）。` })
}

async function resolveOverlappedGateWithArbitration(
  pp: string, options: CampaignRunOptions, draft: CampaignOverlappedDraft,
  chapterIndex: number, total: number, canAutoAccept: boolean, downstreamBlocked: boolean,
  retryDraftFn: (chapterNumber: number, revisedBrief: string) => Promise<CampaignOverlappedDraft>,
): Promise<{ outcome: OverlappedGateOutcome; result: CampaignChapterResult; blocked: boolean }> {
  let evaluated = await evaluateOverlappedChapterGate(pp, options, draft, canAutoAccept, downstreamBlocked)
  if (evaluated.result.status !== "ready" && (options.cruiseMode === true || Boolean(options.arbitrationProvider))) {
    const decision = await resolveArbitrationDecisionSafe(
      draft.chapterNumber, chapterIndex + 1, total, evaluated.result, options.arbitrationProvider, options.onProgress,
    )
    if (decision?.disposition === "retry" && decision.taskBrief !== undefined) {
      options.onProgress?.({ stage: "arbitration-retry", current: chapterIndex + 1, total, message: `[第 ${draft.chapterNumber} 章] 仲裁指令 retry，正在用修订任务书重跑本章...` })
      const retryDraft = await retryDraftFn(draft.chapterNumber, decision.taskBrief)
      evaluated = await evaluateOverlappedChapterGate(pp, options, retryDraft, canAutoAccept, downstreamBlocked)
    }
    if (evaluated.result.status !== "ready" && decision?.disposition === "skip") {
      evaluated = {
        blocked: false,
        outcome: { chapterNumber: draft.chapterNumber, passed: true, consistencyBlocked: false, antiAiBlocked: false, manualReviewRequired: false, reason: evaluated.outcome.reason },
        result: { ...evaluated.result, skipped: true, autoAccepted: false },
      }
      options.onProgress?.({ stage: "arbitration-skip", current: chapterIndex + 1, total, message: `[第 ${draft.chapterNumber} 章] 仲裁指令 skip，本章已标记跳过，全自动巡航继续推进下一章。` })
    }
  }
  return evaluated
}

async function evaluateOverlappedChapterGate(
  pp: string, options: CampaignRunOptions, draft: CampaignOverlappedDraft,
  canAutoAccept: boolean, downstreamBlocked: boolean,
): Promise<{ outcome: OverlappedGateOutcome; result: CampaignChapterResult; blocked: boolean }> {
  const { chapterNumber, genResult } = draft
  const novelConfig = options.novelConfig ?? CRUISE_FULL_CONFIG
  const rawOutcome: OverlappedGateOutcome = options.overlapGateEvaluator
    ? await options.overlapGateEvaluator(draft)
    : (() => {
        const decided = decideDraftAdoptionGate(genResult.decisionGates, { reviewed: genResult.finalConsistencyReviewed === true })
        const consistencyBlocked = genResult.decisionGates.consistency.status === "failed"
        const antiAiBlocked = genResult.decisionGates.anti_ai.status === "failed"
        return {
          chapterNumber, passed: !consistencyBlocked && !antiAiBlocked && decided === "passed",
          consistencyBlocked, antiAiBlocked, manualReviewRequired: genResult.manualReviewRequired,
        }
      })()
  const outcome: OverlappedGateOutcome = {
    ...rawOutcome,
    passed: rawOutcome.passed && !genResult.manualReviewRequired,
    manualReviewRequired: Boolean(rawOutcome.manualReviewRequired || genResult.manualReviewRequired),
  }
  const blocked = !outcome.passed || outcome.consistencyBlocked || Boolean(outcome.antiAiBlocked) || Boolean(outcome.manualReviewRequired)
  const isBlockedNow = downstreamBlocked || blocked
  const status: CampaignChapterResult["status"] = blocked ? "blocked" : genResult.partial ? "partial" : "ready"
  const reviewedBodySha256 = !isBlockedNow && status === "ready" && genResult.finalContent.trim().length > 0
    ? await digestManagedDraftBody(chapterNumber, genResult.finalContent) : undefined
  let autoAccepted = false, autoIngested = false
  if (!isBlockedNow && canAutoAccept && reviewedBodySha256) {
    const res = await batchAcceptCampaignDrafts(pp, [toOverlappedChapterResult(draft, "ready", { reviewedBodySha256 })],
      { autoIngest: true, llmConfig: options.llmConfig, novelConfig, incubationSkeletons: options.incubationSkeletons })
    autoAccepted = res.acceptedCount > 0; autoIngested = res.ingestedCount > 0
  }
  const persisted = autoAccepted ? {} : await persistCampaignPendingDraft(pp, chapterNumber, genResult, status, reviewedBodySha256, isBlockedNow)
  return { outcome, blocked, result: toOverlappedChapterResult(draft, status, { reviewedBodySha256, autoAccepted, autoIngested, ...persisted }) }
}

async function runOverlappedCampaignMode(
  options: CampaignRunOptions, pp: string, startTime: string, timing: PipelineTimingCollector,
): Promise<CampaignReport> {
  const total = Math.max(1, options.chapterCount), endChapter = options.startChapter + total - 1
  const novelConfig = options.novelConfig ?? CRUISE_FULL_CONFIG, canAutoAccept = options.cruiseMode === true && options.confirmAutoAccept === true
  const results: CampaignChapterResult[] = [], chapterT0 = new Map<number, number>(), arcSettlementChapters: number[] = []
  let totalWords = 0, downstreamBlocked = false
  const chapterNumbers = Array.from({ length: total }, (_, i) => options.startChapter + i)
  const outlineModel = await loadOutlineModelSafe(pp)
  await updateCampaignSessionPointerSafe(pp, startTime, "running", options.startChapter, "start")

  const runChapterGen = async (chapterNumber: number, index: number, userRequest: string, inputs?: Awaited<ReturnType<typeof resolveCampaignChapterInputs>>, writerSignal?: AbortSignal) => {
    const effectiveGenre = options.genre ?? novelConfig.genre
    return runDeepChapterGeneration({
      projectPath: pp, userRequest, chapterNumber, ...(effectiveGenre ? { genre: effectiveGenre } : {}),
      llmConfig: options.llmConfig, novelConfig, dismantlingStructureDirective: inputs?.dismantlingStructureDirective,
      dismantlingReferenceDirective: inputs?.dismantlingDirective,
      ...(options.enableTimingTrace ? { enableTimingTrace: true, timingCollector: timing } : {}),
    }, { onThinking: (t) => options.onProgress?.({ stage: "thinking", current: index + 1, total, message: `[第 ${chapterNumber} 章] ${t.slice(0, 80)}` }) }, undefined, writerSignal)
  }

  const pipelineRes = await runOverlappedChapterPipeline<CampaignOverlappedDraft, unknown>({
    chapterNumbers, timingCollector: timing, signal: options.signal,
    abortInFlightWriterOnGateFailure: options.abortInFlightWriterOnGateFailure,
    onGateBlocked: () => { downstreamBlocked = true },
    runWriter: async ({ chapterNumber, index, carryoverSummary, signal: writerSignal }) => {
      chapterT0.set(chapterNumber, Date.now())
      options.onChapterStart?.(chapterNumber, index + 1, total)
      options.onProgress?.({ stage: "generating", current: index + 1, total, message: `正在调度生成第 ${chapterNumber} 章 (${index + 1}/${total})...` })
      const inputs = await resolveCampaignChapterInputs(pp, chapterNumber, endChapter, carryoverSummary, options)
      const genResult = await runChapterGen(chapterNumber, index, inputs.userRequest, inputs, writerSignal)
      const latestSegmentSummary = await loadLatestSegmentSummarySafe(pp)
      return {
        chapterNumber, draftStatus: "pending", draft: { chapterNumber, userRequest: inputs.userRequest, genResult },
        carryoverSummary: buildCarryoverContext({ chapterNumber, content: genResult.finalContent, segmentSummary: latestSegmentSummary }),
      }
    },
    runGate: async ({ draft }) => {
      const idx = draft.chapterNumber - options.startChapter
      const evaluated = await resolveOverlappedGateWithArbitration(
        pp, options, draft.draft, idx, total, canAutoAccept, downstreamBlocked,
        async (chNum, revisedBrief) => ({ chapterNumber: chNum, userRequest: revisedBrief, genResult: await runChapterGen(chNum, chNum - options.startChapter, revisedBrief, undefined, options.signal) }),
      )
      if (evaluated.blocked) downstreamBlocked = true
      totalWords += evaluated.result.wordCount
      results.push(evaluated.result); options.onChapterComplete?.(draft.chapterNumber, evaluated.result)
      await recordCampaignStageMetricSafe(pp, draft.chapterNumber, evaluated.result, chapterT0.get(draft.chapterNumber) ?? Date.now())
      if (evaluated.result.status === "ready" && !evaluated.result.skipped) {
        await evaluateChapterArcSettlement(pp, draft.chapterNumber, idx + 1, total, evaluated.result, outlineModel, options.arcEndChapters, arcSettlementChapters, options.onProgress)
      }
      return evaluated.outcome
    },
  })

  for (const ch of pipelineRes.chapters) {
    if (ch.draft && !ch.gate) {
      const { genResult, chapterNumber } = ch.draft
      const status: CampaignChapterResult["status"] = genResult.manualReviewRequired ? "blocked" : genResult.partial ? "partial" : "ready"
      const persisted = await persistCampaignPendingDraft(pp, chapterNumber, genResult, status, undefined, true)
      const item = toOverlappedChapterResult(ch.draft, status, { autoAccepted: false, autoIngested: false, ...persisted })
      totalWords += item.wordCount; results.push(item); options.onChapterComplete?.(chapterNumber, item)
      await recordCampaignStageMetricSafe(pp, chapterNumber, item, chapterT0.get(chapterNumber) ?? Date.now())
    } else if (ch.writerError && !results.some((r) => r.chapterNumber === ch.chapterNumber)) {
      const failed: CampaignChapterResult = {
        chapterNumber: ch.chapterNumber, content: "", taskBrief: "", draftContent: "", reviewResults: [],
        revised: false, wordCount: 0, status: "failed", error: ch.writerError, autoAccepted: false, autoIngested: false,
      }
      results.push(failed); options.onChapterComplete?.(ch.chapterNumber, failed)
    }
  }
  const endTime = new Date().toISOString()
  const readyCount = results.filter((r) => r.status === "ready").length, failedCount = results.filter((r) => r.status === "failed" || r.status === "blocked").length
  const allPassed = !pipelineRes.downstreamPromotionPaused && !pipelineRes.haltedByGateBlock && failedCount === 0 && readyCount === total
    && (!canAutoAccept || results.every((result) => result.autoAccepted === true))
  await updateCampaignSessionPointerSafe(pp, endTime, allPassed ? "completed" : "blocked", endChapter, "end")
  return {
    projectPath: pp, startChapter: options.startChapter, endChapter, totalChapters: total, completedChapters: results.length,
    totalWords, startTime, endTime, results, overlappedPairs: pipelineRes.overlappedPairs,
    arcSettlementTriggered: arcSettlementChapters.length > 0, arcSettlementChapters,
    ...(timing.isEnabled() ? { pipelineTimings: timing.snapshot() } : {}),
    summary: { allPassed, readyCount, failedCount },
  }
}

/**
 * 启动预演式批量战役调度
 */
export async function runAutonomousDraftCampaign(
  options: CampaignRunOptions,
): Promise<CampaignReport> {
  assertNoSalvageFailedGate(options, "runAutonomousDraftCampaign")
  const {
    projectPath, startChapter, chapterCount, llmConfig, novelConfig = CRUISE_FULL_CONFIG,
    cruiseMode = false, confirmAutoAccept = false, arcEndChapters, incubationSkeletons,
    arbitrationProvider, buildChapterRequest, enableEventPool = false,
    onChapterStart, onChapterComplete, onProgress, signal,
  } = options

  const pp = normalizePath(projectPath)
  const startTime = new Date().toISOString()
  const timing = new PipelineTimingCollector({ enabled: options.enableTimingTrace === true })
  if (options.overlapGateWithWriter) {
    return runOverlappedCampaignMode(options, pp, startTime, timing)
  }
  const results: CampaignChapterResult[] = []
  const arcSettlementChapters: number[] = []
  let totalWords = 0
  let previousDraftSummary = ""

  const total = Math.max(1, chapterCount)
  const endChapter = startChapter + total - 1
  const canAutoAccept = cruiseMode === true && confirmAutoAccept === true

  if (cruiseMode && !canAutoAccept) {
    logger.warn(
      "campaign-runner",
      "cruiseMode requested without confirmAutoAccept; keeping campaign drafts in ready state",
      { projectPath: pp, startChapter, chapterCount: total },
    )
    onProgress?.({
      stage: "cruise-draft-only",
      current: 0,
      total,
      message: "已开启巡航但未提供 confirmAutoAccept 二次确认，Draft-first 边界已降级为草稿模式：通过门控的章节仅保持 ready 待审态，不自动写入正式章节。",
    })
  }

  const outlineModel = await loadOutlineModelSafe(pp)

  // R3：战役起笔顶层指针（running + active_step_index=startChapter，经 buildNextStatus 工厂；失败非致命，永不阻断巡航）
  await updateCampaignSessionPointerSafe(pp, startTime, "running", startChapter, "start")

  for (let idx = 0; idx < total; idx++) {
    if (signal?.aborted) {
      throw new Error("批量战役已被用户取消")
    }

    const currentChapterNum = startChapter + idx
    onChapterStart?.(currentChapterNum, idx + 1, total)
    onProgress?.({
      stage: "generating",
      current: idx + 1,
      total,
      message: `正在调度生成第 ${currentChapterNum} 章 (${idx + 1}/${total})...`,
    })
    // R3：章起始墙钟（enrichWithEventPool 与 auto-accept 耗时计入本章，不单列）
    const chapterT0 = Date.now()

    const { userRequest, dismantlingDirective, dismantlingStructureDirective } = await resolveCampaignChapterInputs(
      pp, currentChapterNum, endChapter, previousDraftSummary,
      { ...options, buildChapterRequest, enableEventPool, llmConfig },
    )
    // F3：本章是否已用仲裁 revisedBrief 重跑过（单章最多重跑一次，第二次仍失败则 paused）
    let retriedOnce = false

    // F3：单章生成尝试（含门控映射与巡航自动晋升），首跑与仲裁 retry 重跑共用。
    const attemptChapter = async (requestText: string): Promise<CampaignChapterResult> => {
      const effectiveGenre = options.genre ?? novelConfig.genre
      const genResult = await runDeepChapterGeneration(
        {
          projectPath: pp,
          userRequest: requestText,
          chapterNumber: currentChapterNum,
          ...(effectiveGenre ? { genre: effectiveGenre } : {}),
          llmConfig,
          novelConfig,
          dismantlingStructureDirective,
          dismantlingReferenceDirective: dismantlingDirective,
          ...(options.enableTimingTrace ? { enableTimingTrace: true, timingCollector: timing } : {}),
        },
        {
          onThinking: (thinking) => {
            onProgress?.({
              stage: "thinking",
              current: idx + 1,
              total,
              message: `[第 ${currentChapterNum} 章] ${thinking.slice(0, 80)}`,
            })
          },
        },
        undefined,
        signal,
      )

      const finalTxt = genResult.finalContent
      const words = countWords(finalTxt)
      totalWords += words

      const attemptStatus: CampaignChapterResult["status"] = genResult.manualReviewRequired
        ? "blocked"
        : genResult.partial
          ? "partial"
          : "ready"
      const reviewedBodySha256 = attemptStatus === "ready"
        && finalTxt.trim().length > 0
        && decideDraftAdoptionGate(genResult.decisionGates, { reviewed: genResult.finalConsistencyReviewed === true }) === "passed"
        ? await digestManagedDraftBody(currentChapterNum, finalTxt)
        : undefined

      let isAutoAccepted = false
      let isAutoIngested = false
      // 全自动巡航推进：仅在同时满足 cruiseMode === true && confirmAutoAccept === true 且门控全绿时自动提交晋升
      if (canAutoAccept && reviewedBodySha256) {
        onProgress?.({
          stage: "auto-accepting",
          current: idx + 1,
          total,
          message: `[第 ${currentChapterNum} 章] 门控全绿，全自动巡航正在提交晋升并摄取事实库...`,
        })
        try {
          const acceptRes = await batchAcceptCampaignDrafts(
            pp,
            [
              {
                chapterNumber: currentChapterNum,
                content: finalTxt,
                taskBrief: genResult.taskBrief,
                draftContent: genResult.draftContent,
                reviewResults: genResult.reviewResults,
                decisionGates: genResult.decisionGates,
                reviewedBodySha256,
                revised: genResult.revised,
                wordCount: words,
                status: "ready",
              },
            ],
            {
              autoIngest: true,
              llmConfig,
              novelConfig,
              incubationSkeletons,
            },
          )
          isAutoAccepted = acceptRes.acceptedCount > 0
          isAutoIngested = acceptRes.ingestedCount > 0
        } catch (acceptErr) {
          console.warn(`[campaign-runner] 第 ${currentChapterNum} 章全自动巡航晋升失败:`, acceptErr)
        }
      }

      const { draftId, draftPath } = isAutoAccepted
        ? {}
        : await persistCampaignPendingDraft(pp, currentChapterNum, genResult, attemptStatus, reviewedBodySha256)

      const realTokenCost =
        genResult.llmCacheTelemetry
        && Number.isFinite(genResult.llmCacheTelemetry.totalTokens)
        && genResult.llmCacheTelemetry.totalTokens > 0
          ? genResult.llmCacheTelemetry.totalTokens
          : undefined

      return {
        chapterNumber: currentChapterNum,
        content: finalTxt,
        taskBrief: genResult.taskBrief,
        draftContent: genResult.draftContent,
        decisionGates: genResult.decisionGates,
        reviewedBodySha256,
        reviewResults: genResult.reviewResults,
        revised: genResult.revised,
        wordCount: words,
        ...(realTokenCost !== undefined ? { tokenCost: realTokenCost } : {}),
        ...(genResult.llmCacheTelemetry ? { llmCacheTelemetry: genResult.llmCacheTelemetry } : {}),
        status: attemptStatus,
        autoAccepted: isAutoAccepted,
        autoIngested: isAutoIngested,
        ...(draftId ? { draftId } : {}),
        ...(draftPath ? { draftPath } : {}),
      }
    }

    try {
      let activeResult = await attemptChapter(userRequest)
      let stageMetricRecorded = false
      recordModuleHit({
        path: "src/lib/novel/campaign-runner.ts",
        at: Date.now(),
        ok: activeResult.status === "ready",
        detail: `巡航第${currentChapterNum}章 ${activeResult.status}`,
      })

      results.push(activeResult)
      onChapterComplete?.(currentChapterNum, activeResult)

      // 草稿生成就绪不等于正式落盘。已确认自动落盘时未采纳即暂停；草稿巡航模式下就绪草稿保持 ready 继续推进。
      if (
        (canAutoAccept && (activeResult.status !== "ready" || activeResult.autoAccepted !== true))
        || (cruiseMode && !canAutoAccept && activeResult.status !== "ready")
      ) {
        let retrySucceeded = false
        if (activeResult.status !== "ready") {
          const decision = await resolveArbitrationDecisionSafe(
            currentChapterNum, idx + 1, total, activeResult, arbitrationProvider, onProgress,
          )
          // retry：本章用 revisedBrief 重跑一次；成功则继续下一章，仍失败则 paused
          if (decision?.disposition === "retry" && decision.taskBrief !== undefined && !retriedOnce) {
            retriedOnce = true
            onProgress?.({ stage: "arbitration-retry", current: idx + 1, total, message: `[第 ${currentChapterNum} 章] 仲裁指令 retry，正在用修订任务书重跑本章...` })
            const retryResult = await attemptChapter(decision.taskBrief)
            results[results.length - 1] = retryResult
            onChapterComplete?.(currentChapterNum, retryResult)
            stageMetricRecorded = true
            await recordCampaignStageMetricSafe(pp, currentChapterNum, retryResult, chapterT0)
            if (retryResult.status === "ready" && (!canAutoAccept || retryResult.autoAccepted === true)) {
              activeResult = retryResult
              retrySucceeded = true
            } else {
              onProgress?.({ stage: "cruise-paused", current: idx + 1, total, message: `[第 ${currentChapterNum} 章] 重跑后：${describeCruisePause(retryResult)}，全自动巡航已安全挂起并等待人工审阅。` })
              break
            }
          }
          // skip：标记跳过并继续下一章（跳过章不污染后章前情承接）
          if (!retrySucceeded && decision?.disposition === "skip") {
            const skippedResult: CampaignChapterResult = { ...activeResult, skipped: true, autoAccepted: false }
            results[results.length - 1] = skippedResult
            onChapterComplete?.(currentChapterNum, skippedResult)
            stageMetricRecorded = true
            await recordCampaignStageMetricSafe(pp, currentChapterNum, skippedResult, chapterT0)
            onProgress?.({ stage: "arbitration-skip", current: idx + 1, total, message: `[第 ${currentChapterNum} 章] 仲裁指令 skip，本章已标记跳过，全自动巡航继续推进下一章。` })
            continue
          }
        }

        if (!retrySucceeded) {
          onProgress?.({
            stage: "cruise-paused",
            current: idx + 1,
            total,
            message: `[第 ${currentChapterNum} 章] ${describeCruisePause(activeResult)}，全自动巡航已安全挂起并等待人工审阅。`,
          })
          // R3：暂停挂起章终局 1 条（原始 activeResult 为终局；retry/skip 已写过的不重复；吞错永不阻断主链）
          stageMetricRecorded = true
          await recordCampaignStageMetricSafe(pp, currentChapterNum, activeResult, chapterT0)
          break
        }
      }

      // R3：直通章终局 1 条（cruise ready + 非 cruise 全量；仲裁改写章已记终局的不重复写；吞错永不阻断主链）
      if (!stageMetricRecorded) {
        await recordCampaignStageMetricSafe(pp, currentChapterNum, activeResult, chapterT0)
      }

      // 更新前情记忆给下一章沙箱消费（结构化承接：承接章号 + 任务简报? + 远期段摘要? + 末段收束 + 开端锚点；
      // C6 接线：最新段摘要 best-effort 读入，失败/为空时直通不断链）。
      const latestSegmentSummary = await loadLatestSegmentSummarySafe(pp)
      previousDraftSummary = buildCarryoverContext({
        chapterNumber: currentChapterNum,
        content: activeResult.content,
        segmentSummary: latestSegmentSummary,
      })
      // B2 弧结算真实边界接线（显式 arcEndChapters → outlineModel → 卷册元数据，读取失败非致命降级）。
      await evaluateChapterArcSettlement(
        pp, currentChapterNum, idx + 1, total, activeResult, outlineModel, arcEndChapters, arcSettlementChapters, onProgress,
      )
    } catch (err) {
      const errorMsg = toErrorMessage(err)
      const failedResult: CampaignChapterResult = {
        chapterNumber: currentChapterNum,
        content: "",
        taskBrief: "",
        draftContent: "",
        reviewResults: [],
        revised: false,
        wordCount: 0,
        status: "failed",
        error: errorMsg,
      }
      results.push(failedResult)
      onChapterComplete?.(currentChapterNum, failedResult)
      // R3：catch failed 终局 1 条（wordCount=0，partial:true；吞错永不阻断主链）
      await recordCampaignStageMetricSafe(pp, currentChapterNum, failedResult, chapterT0)
      // 若出现不可恢复的异常（例如用户手动中断或巡航遇到系统错误），跳出
      if (signal?.aborted || cruiseMode) break
    }
  }

  const endTime = new Date().toISOString()
  const readyCount = results.filter((r) => r.status === "ready").length
  const failedCount = results.filter((r) => r.status === "failed" || r.status === "blocked").length
  const allPassed = failedCount === 0 && readyCount === total
    && (!canAutoAccept || results.every((result) => result.autoAccepted === true))

  // R3：战役收笔顶层指针（completed/blocked + active_step_index=endChapter；paused 仍由人工挂起路径写入，本轮只用二值）
  await updateCampaignSessionPointerSafe(pp, endTime, allPassed ? "completed" : "blocked", endChapter, "end")

  return {
    projectPath: pp,
    startChapter,
    endChapter,
    totalChapters: total,
    completedChapters: results.length,
    totalWords,
    startTime,
    endTime,
    results,
    arcSettlementTriggered: arcSettlementChapters.length > 0,
    arcSettlementChapters,
    ...(timing.isEnabled() ? { pipelineTimings: timing.snapshot() } : {}),
    summary: {
      allPassed,
      readyCount,
      failedCount,
    },
  }
}

/**
 * 批量验收晋升：将通过的战役草稿一键提交为正式章节
 */
export async function batchAcceptCampaignDrafts(
  projectPath: string,
  chapterResults: CampaignChapterResult[],
  options?: {
    /** 自动执行章节事实摄取 */
    autoIngest?: boolean
    llmConfig?: LlmConfig
    novelConfig?: NovelConfig
    incubationSkeletons?: ReadonlyMap<string, string>
    onProgress?: (current: number, total: number, path: string) => void
  },
): Promise<BatchAcceptResult> {
  assertNoSalvageFailedGate(options, "batchAcceptCampaignDrafts")
  const pp = normalizePath(projectPath)
  const chapterDir = `${pp}/wiki/chapters`
  await createDirectory(chapterDir)

  const chapterPaths: string[] = []
  let acceptedCount = 0
  let ingestedCount = 0

  // 纯过滤只判断可尝试验收的草稿；正式提交前仍须重算。
  const validChapters = filterAcceptableChapters(chapterResults)
  const total = validChapters.length

  for (let i = 0; i < total; i++) {
    const ch = validChapters[i]
    const chapterNum = ch.chapterNumber
    const fileName = `chapter-${String(chapterNum).padStart(3, "0")}.md`
    let filePath = `${chapterDir}/${fileName}`
    try {
      const body = ch.content
      const gates = ch.decisionGates
      if (!Number.isSafeInteger(chapterNum) || chapterNum < 1 || !gates
        || decideDraftAdoptionGate(gates, { reviewed: true }) !== "passed"
        || ch.reviewedBodySha256 !== await digestManagedDraftBody(chapterNum, body)) continue

      filePath = await findChapterFileByNumber(pp, chapterNum) ?? filePath
      options?.onProgress?.(i + 1, total, filePath)
      const existingContent = await readManagedChapterForWrite(filePath)
      const expectedSkeleton = options?.incubationSkeletons?.get(filePath)
      const skeletonHeader = expectedSkeleton === undefined ? null : readManagedChapterHeader(expectedSkeleton)
      const replacingSkeleton = expectedSkeleton !== undefined && existingContent === expectedSkeleton
        && skeletonHeader?.frontmatter?.type === "chapter" && skeletonHeader.chapterNumber === chapterNum
        && skeletonHeader.frontmatter.chapter_status === "planned"
      if (expectedSkeleton !== undefined && !replacingSkeleton) continue
      if (!replacingSkeleton && existingContent !== null && chapterMarkdownHasBody(existingContent.replace(/^\uFEFF/, ""))) continue

      const title = resolveChapterTitle(body, (ch.title ?? "").trim() || `第${chapterNum}章`)
      const finalContent = buildManagedChapterDocument(chapterNum, title, body, "autonomous-campaign")
      const userRequest = ch.taskBrief?.trim() ? ch.taskBrief : `请撰写第 ${chapterNum} 章正文。`
      const conversationId = `autonomous-campaign-${chapterNum}-${crypto.randomUUID()}`
      // DF-1：先注册 ready 受管草稿，再走正式晋升。任一步失败都不直写正文、不计入成功。
      await registerManagedCampaignDraft({
        projectPath: pp,
        conversationId,
        userRequest,
        chapterNumber: chapterNum,
        finalContent: body,
        reviewResults: ch.reviewResults,
        decisionGates: gates,
        finalConsistencyReviewed: true,
      })
      await commitAcceptedDeepChapterDraft({
        projectPath: pp,
        conversationId,
        userRequest,
        chapterNumber: chapterNum,
        chapterPath: filePath,
        finalChapterContent: finalContent,
        expectedExistingContent: existingContent,
        ...(replacingSkeleton ? { overwriteExisting: true } : {}),
      })
      if (ch.draftId) {
        try {
          await markChapterDraftSaved(pp, ch.draftId)
        } catch (draftSyncErr) {
          console.warn(`[campaign-batch-accept] 同步草稿 ${ch.draftId} 为 saved 失败（非致命）:`, draftSyncErr)
        }
        try {
          await markExternalDraftAcceptedInStatus({
            projectPath: pp,
            draftId: ch.draftId,
            formalChapterPath: filePath,
            chapterNumber: chapterNum,
            chapterName: title,
            finalChapterContent: finalContent,
          })
        } catch (statusSyncErr) {
          console.warn(
            `[campaign-batch-accept] 同步外部草稿 ${ch.draftId} 至 session status 为 accepted 失败（非致命）:`,
            statusSyncErr,
          )
        }
      }
      invalidateChapterCache(pp)
      chapterPaths.push(filePath)
      acceptedCount += 1
    } catch (commitErr) {
      console.warn(`[campaign-batch-accept] 正式晋升通道失败，未直写 ${filePath}:`, commitErr)
    }
  }

  // 顺序执行事实摄取与双写
  if (options?.autoIngest && options?.llmConfig && chapterPaths.length > 0) {
    try {
      const [{ ingestChapter }, { defaultCanonDualWriteDeps }, { readBackMemoryIngest }] = await Promise.all([
        import("./chapter-ingest"),
        import("./canon-dual-write"),
        import("./accept-draft-with-ingest"),
      ])
      for (const chPath of chapterPaths) {
        try {
          const result = await ingestChapter(pp, chPath, options.llmConfig?.model ?? "default", undefined, {
            canonDualWriteDeps: defaultCanonDualWriteDeps(),
            llmConfig: options.llmConfig,
            novelConfig: options.novelConfig,
            awaitCommunitySummary: true,
          })
          if ((await readBackMemoryIngest(pp, chPath, result)).ingest === "ok") ingestedCount++
        } catch (e) {
          console.warn(`[campaign-batch-accept] 摄取 ${chPath} 异常:`, e)
        }
      }
    } catch (e) {
      console.warn("[campaign-batch-accept] 加载摄取模块失败:", e)
    }
  }

  recordModuleHit({
    path: "src/lib/novel/campaign-runner.ts",
    at: Date.now(),
    ok: acceptedCount > 0,
    detail: `批量晋升 ${acceptedCount} 章 / 摄取 ${ingestedCount}`,
  })

  return {
    acceptedCount,
    chapterPaths,
    ingestedCount,
  }
}
