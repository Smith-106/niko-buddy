// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * workflow-next-tool.ts — `workflow.next` 确定性工作流路由工具实现。
 *
 * 严格零 LLM / 零磁盘写，纯调用 `@/lib/novel` 中的 `routeControlState` + `firstFailedGate`。
 */

import { readFile } from "@/commands/fs"
import { loadWorldBlueprint, type WorldBlueprint } from "@/lib/novel/canon"
import { externalDraftTargetKey, listChapterDrafts, readDraftChapterNumber, type DeepChapterDecisionGate, type DeepChapterDecisionGates } from "@/lib/novel/chapter"
import { loadSegmentSummaries, segmentIndexForChapter, type SegmentSummaries } from "@/lib/novel/context"
import { ARBITER_CONSULT_LIMIT, DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD, GATE_PRIORITY, HARD_FUSE_LIMIT, evaluateSimulationLookahead, firstFailedGate, getExternalDraftRevisionCount, loadNovelSessionStatus, routeControlState, type ArcBoundary, type ChapterDraft, type ExternalDraftStatusEntry, type GateVerdict, type KernelAntiAiMode, type KernelRouteShellMode, type NovelDraftStatus, type NovelSessionStatus, type RevisionTrajectoryKind, type RouteControlState, type RouteGates, type RouteInstruction, type SimulationLookaheadStatus } from "@/lib/novel/control-plane"
import { evaluateChapterConvergenceFromStatus, resolveChapterFuseEvaluation } from "./draft-fuse-helpers"
import {
  appendConvergenceHintToWorkflowHint,
  type DraftConvergenceHint,
  type DraftRecommendedAction,
} from "./draft-convergence-helpers"
import {
  assessWorkflowNextConcurrency,
  type SameChapterConcurrencyWarning,
} from "./draft-concurrency-helpers"
import { getEmbeddedCalibratedIndexMeta } from "@/lib/novel/de-ai"
import { checkFinaleAutoComplete, collectProjectSnapshot, getChapterVolumes, hasPersistedDirectorState, loadDirectorPersisted, loadFrameworks, loadOutlineModel, loadStoryCompass, type DirectorPersistedFile, type DirectorSnapshot, type OutlineModel, type OutlineModelLoadResult, type StoryCompass, type StoryFramework, type VolumeMeta } from "@/lib/novel/director"
import { listScopeFiles } from "@/lib/novel/tools"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  DRAFT_ID_PATTERN,
  assertObjectParams,
  assertProjectPath,
  resolveChapterFileNumber,
} from "./workflow-draft-shared"

const WORKFLOW_NEXT_KEYS = new Set(["targetChapter", "draftId"])

export type RecommendedMcpProfile = "architect" | "writer-sub" | "reviewer"

export interface WorkflowNextDeps {
  loadStatus: (projectPath: string) => Promise<NovelSessionStatus | null>
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  hasPersistedDirectorState: (projectPath: string) => Promise<boolean>
  loadDirectorPersisted: (projectPath: string) => Promise<DirectorPersistedFile>
  loadWorldBlueprint: (projectPath: string) => Promise<WorldBlueprint | null>
  collectProjectSnapshot: (
    projectPath: string,
    idea: { title: string; genre: string; coreConflict: string },
  ) => Promise<DirectorSnapshot>
  loadOutlineModel?: (projectPath: string) => Promise<OutlineModelLoadResult>
  loadSegmentSummaries?: (projectPath: string) => Promise<SegmentSummaries>
  loadStoryCompass?: (projectPath: string) => Promise<StoryCompass | null>
  getChapterVolumes?: (projectPath: string, chapterNumber: number) => Promise<VolumeMeta[]>
  loadFrameworks?: (projectPath: string) => Promise<StoryFramework[]>
}

export interface WorkflowNextResult {
  projectPath: string
  targetChapter: number
  activeDraftId: string | null
  revisionRound: number
  hardFuseLimit: number
  baseFuseLimit?: number
  fuseExtensionRounds?: number
  revisionTrajectory?: RevisionTrajectoryKind
  arbiterConsultLimit: number
  hardFuseTripped: boolean
  instruction: RouteInstruction
  firstFailedGate: (typeof GATE_PRIORITY)[number] | null
  gatePriority: readonly (typeof GATE_PRIORITY)[number][]
  recommendedProfile: RecommendedMcpProfile
  recommendedTools: string[]
  requiresHumanAccept: boolean
  convergenceHint: DraftConvergenceHint | null
  recommendedAction: DraftRecommendedAction
  activeDraftSha256: string | null
  activeDraftCreatedAt: number | null
  sameChapterActiveDraftCount: number
  concurrencyWarning: SameChapterConcurrencyWarning | null
  lookaheadSaturated: boolean
  lookaheadStatus: SimulationLookaheadStatus
  workflowHint: string
  controlState: RouteControlState
  summary: {
    formalChapterCount: number
    activeDraftCount: number
    hasSessionStatus: boolean
    sessionStatus: NovelSessionStatus["status"] | null
    draftStatus: NovelDraftStatus | null
  }
  meta: {
    readOnly: true
    llmCalls: 0
    diskWrites: 0
  }
}

function mapDecisionGateToRouteVerdict(gate?: DeepChapterDecisionGate): GateVerdict {
  if (!gate) return "pending"
  if (gate.status === "failed" || gate.verdict === "fail" || gate.verdict === "manual_review") {
    return "fail"
  }
  if (gate.status === "passed" || gate.verdict === "pass" || gate.verdict === "warning") {
    return "pass"
  }
  return "pending"
}

function normalizeKernelAntiAiMode(raw: unknown): KernelAntiAiMode {
  if (raw === "off" || raw === "warn" || raw === "block") return raw
  // MCP 外部写作评审默认按 block 路由 P1 失败，避免高风险去 AI 味问题静默跳过修订。
  return "block"
}

function normalizeKernelShellMode(raw: unknown): KernelRouteShellMode {
  if (raw === "legacy" || raw === "consult" || raw === "authoritative") return raw
  return "legacy"
}

function resolveRecommendedProfile(instruction: RouteInstruction): RecommendedMcpProfile {
  switch (instruction.action) {
    case "foundation_fill":
      return "architect"
    case "arc_transition":
      return instruction.arcStep === "expand_arc" || instruction.arcStep === "new_volume"
        ? "architect"
        : "writer-sub"
    case "review":
    case "global_review":
    case "judge":
    case "arbitrate":
      return "reviewer"
    default:
      return "writer-sub"
  }
}

function resolveRecommendedTools(instruction: RouteInstruction): string[] {
  switch (instruction.action) {
    case "foundation_fill":
      return ["director.check", "outline.read", "outline.write", "character.upsert"]
    case "context_assembly":
    case "scene_breakdown":
    case "task_brief":
      return ["context.prepare_write", "rules.get", "foreshadowing.list", "outline.read"]
    case "write_draft":
    case "rewrite":
      return ["context.prepare_write", "chapter.write", "gate.check_mechanical"]
    case "review":
    case "global_review":
      return [
        "draft.read",
        "gate.check_mechanical",
        "context.prepare_write",
        "canon.query",
        "foreshadowing.list",
        "draft.record_review",
      ]
    case "revise":
      return ["draft.read", "draft.patch", "gate.check_mechanical"]
    case "judge":
      return ["draft.read", "project.state"]
    case "arbitrate":
      return ["draft.read", "project.state", "gate.check_mechanical"]
    case "arc_transition":
      return instruction.arcStep === "expand_arc" || instruction.arcStep === "new_volume"
        ? ["outline.read", "outline.write", "foreshadowing.list", "character.read", "workflow.settle_arc"]
        : ["outline.read", "foreshadowing.list", "character.read", "workflow.settle_arc"]
    case "halt":
      return ["project.state"]
  }
}

function buildWorkflowNextHint(input: {
  instruction: RouteInstruction
  activeDraftId: string | null
  activeDraftPartial?: boolean
  targetChapter: number
  firstFailedGate: (typeof GATE_PRIORITY)[number] | null
}): string {
  const { instruction, activeDraftId, activeDraftPartial, targetChapter, firstFailedGate: failed } = input
  const draftLabel = activeDraftId ?? `第${targetChapter}章草稿`
  switch (instruction.action) {
    case "review":
    case "global_review":
      return `当前推荐以 reviewer profile 审阅 ${draftLabel}（draft.read / gate.check_mechanical / context.prepare_write / canon.query / foreshadowing.list）；审阅完成后请直接调用 draft.record_review 将结构化门控结论（gates、blockingIssues、dimensionScores）持久化回写至草稿 frontmatter 与 status.json。`
    case "revise":
      if (activeDraftPartial) {
        return `草稿 ${draftLabel} 为未完成片段（partial: true），不能触发 ready 或人工终审。请由 writer-sub 调用 draft.read 获取 bodySha256 后使用 draft.patch 补全完整章节内容${failed ? `，并修复阻塞门控（首要阻塞：${failed}，优先级 P0 > P1 > P2）` : ""}，再重新审阅与执行 gate.check_mechanical 复检。`
      }
      return `草稿 ${draftLabel} 存在未通过门控（首要阻塞：${failed ?? "待核查"}，优先级 P0 > P1 > P2）。请由 writer-sub 调用 draft.read 获取 bodySha256 后使用 draft.patch 精准修订，再运行 gate.check_mechanical 复检。`
    case "judge":
      return `草稿 ${draftLabel} 门控已就绪，请通知用户在 Niko Buddy 应用内人工审阅并采纳（任何自动化路径均不会自动 accept）。`
    case "arbitrate":
      return `草稿 ${draftLabel} 需要人工仲裁（已触发硬熔断或阻塞门控），请先核查状态并交由用户人工决定。`
    case "foundation_fill":
      return `第${targetChapter}章开写前规划前置存在缺项，请由 architect profile 补齐设定、大纲或角色后再进入正文撰写。`
    case "arc_transition":
      if (instruction.arcStep === "expand_arc" || instruction.arcStep === "new_volume") {
        return `第${targetChapter}章处于卷/弧扩展节点（${instruction.arcStep}），请先核查大纲与伏笔并由 architect 调用 outline.write 补充后续卷章规划（或如全书已收束则调用 workflow.settle_arc 提交 bookCompleted: true）。`
      }
      return `第${targetChapter}章处于卷/弧过渡结算节点（${instruction.arcStep ?? "arc_review"}），请核查大纲、伏笔账本与角色状态后调用 workflow.settle_arc 回写结算记录与摘要。`
    case "write_draft":
    case "rewrite":
      return `请由 writer-sub 结合 context.prepare_write 产出第${targetChapter}章草稿，通过 chapter.write 写入待审区后再运行 gate.check_mechanical。`
    case "context_assembly":
    case "scene_breakdown":
    case "task_brief":
      return `请由 writer-sub 调用 context.prepare_write、rules.get、foreshadowing.list 与 outline.read 组装第${targetChapter}章写作上下文。`
    case "halt":
      return "当前工作流已暂停，请通过 project.state 检查项目状态后再决定后续动作。"
  }
}

interface DetectedArcVolumeBoundary {
  isArcEnd: boolean
  isVolumeEnd: boolean
  hasNextVolume: boolean
  needsExpansion: boolean
  nextArc: number
  currentVolumeNumber?: number
  arcLabel: string
  matchedVolumeMeta?: VolumeMeta
  finaleAutoCompleted: boolean
}

function findMatchedVolumeMeta(
  chapterVolumes: readonly VolumeMeta[],
  lastCompletedChapter: number,
): VolumeMeta | undefined {
  return (
    chapterVolumes.find((v) => v.chapterRangeEnd === lastCompletedChapter)
    ?? chapterVolumes.find(
      (v) =>
        v.chapterRangeStart !== undefined
        && v.chapterRangeEnd !== undefined
        && lastCompletedChapter >= v.chapterRangeStart
        && lastCompletedChapter <= v.chapterRangeEnd,
    )
  )
}

function detectOutlineArcAndVolumeBoundary(
  lastCompletedChapter: number,
  outlineModel: OutlineModel | null,
  chapterVolumes: readonly VolumeMeta[],
  storyCompass: StoryCompass | null,
): DetectedArcVolumeBoundary {
  let isArcEnd = false
  let isVolumeEnd = false
  let hasNextVolume = false
  let needsExpansion = false
  let nextArc = 0
  let currentVolumeNumber: number | undefined
  let arcLabel = ""
  const matchedVolumeMeta = findMatchedVolumeMeta(chapterVolumes, lastCompletedChapter)

  if (outlineModel && outlineModel.volumes.length > 0) {
    const sortedVolumes = [...outlineModel.volumes].sort((a, b) => a.number - b.number)
    for (const vol of sortedVolumes) {
      const sortedChapters = [...vol.chapters].sort((a, b) => a.chapter - b.chapter)
      const chIdx = sortedChapters.findIndex((c) => c.chapter === lastCompletedChapter)
      if (chIdx === -1) continue

      const matchedCh = sortedChapters[chIdx]!
      const matchedVolMetaForVol =
        chapterVolumes.find((v) => v.volumeNumber === vol.number)
        ?? (matchedVolumeMeta?.volumeNumber === vol.number ? matchedVolumeMeta : undefined)
      const explicitRangeEnd = matchedVolMetaForVol?.chapterRangeEnd
      const explicitOpenRangeRemaining =
        explicitRangeEnd !== undefined && lastCompletedChapter < explicitRangeEnd
      const matchesExplicitRangeEnd = explicitRangeEnd === lastCompletedChapter
      const isExplicitFinaleVol =
        storyCompass?.finalVolumeDeclared === true && storyCompass.finalVolumeNumber === vol.number
      currentVolumeNumber = vol.number
      hasNextVolume =
        sortedVolumes.some((v) => v.number > vol.number)
        || chapterVolumes.some((v) => v.volumeNumber > vol.number)
      const isClosedMultiChapterTail =
        chIdx === sortedChapters.length - 1
        && sortedChapters.length > 1
        && !explicitOpenRangeRemaining
      const isExplicitVolClosure =
        chIdx === sortedChapters.length - 1
        && !explicitOpenRangeRemaining
        && (matchesExplicitRangeEnd || hasNextVolume || isExplicitFinaleVol)
      isVolumeEnd = isClosedMultiChapterTail || isExplicitVolClosure

      const currentArc = matchedCh.arc.trim()
      const nextChapterInVol = sortedChapters[chIdx + 1]
      const nextArcName = nextChapterInVol?.arc.trim() ?? ""
      const isIntraVolumeArcEnd =
        !isVolumeEnd && currentArc !== "" && nextArcName !== "" && nextArcName !== currentArc

      isArcEnd = isVolumeEnd || isIntraVolumeArcEnd
      arcLabel = currentArc || vol.arc.trim()

      if (isIntraVolumeArcEnd && nextChapterInVol) {
        const seenArcs = new Set<string>()
        for (let i = 0; i <= chIdx; i += 1) {
          const name = sortedChapters[i]!.arc.trim()
          if (name) seenArcs.add(name)
        }
        nextArc = seenArcs.size + 1
        needsExpansion =
          nextChapterInVol.prose.goal.trim() === "" && nextChapterInVol.prose.scenes.length === 0
      }
      break
    }
  }

  if (!isArcEnd && matchedVolumeMeta && matchedVolumeMeta.chapterRangeEnd === lastCompletedChapter) {
    currentVolumeNumber = matchedVolumeMeta.volumeNumber
    isVolumeEnd = true
    isArcEnd = true
    hasNextVolume =
      Boolean(outlineModel?.volumes.some((v) => v.number > matchedVolumeMeta.volumeNumber))
      || chapterVolumes.some((v) => v.volumeNumber > matchedVolumeMeta.volumeNumber)
    arcLabel = matchedVolumeMeta.title
  }

  let finaleAutoCompleted = false
  if (isVolumeEnd && currentVolumeNumber !== undefined && storyCompass) {
    const finale = checkFinaleAutoComplete({
      volumeComplete: true,
      finalVolumeDeclared: storyCompass.finalVolumeDeclared,
      currentVolumeNumber,
      finalVolumeNumber: storyCompass.finalVolumeNumber,
    })
    finaleAutoCompleted = finale.completed
  }

  return {
    isArcEnd,
    isVolumeEnd,
    hasNextVolume,
    needsExpansion,
    nextArc,
    currentVolumeNumber,
    arcLabel,
    matchedVolumeMeta,
    finaleAutoCompleted,
  }
}

function collectArcSettlementFlags(input: {
  lastCompletedChapter: number
  currentVolumeNumber?: number
  isVolumeEnd: boolean
  arcLabel: string
  segmentSummaries: SegmentSummaries
  status: NovelSessionStatus | null
  matchedVolumeMeta?: VolumeMeta
}) {
  const { lastCompletedChapter, currentVolumeNumber, isVolumeEnd, arcLabel, segmentSummaries, status, matchedVolumeMeta } = input
  const candidateKeys = [
    `chapter:${lastCompletedChapter}`,
    ...(currentVolumeNumber !== undefined && arcLabel ? [`v${currentVolumeNumber}:${arcLabel}`] : []),
    ...(arcLabel ? [`arc:${arcLabel}`] : []),
    ...(currentVolumeNumber !== undefined && isVolumeEnd
      ? [`v${currentVolumeNumber}`, `volume:${currentVolumeNumber}`]
      : []),
    String(lastCompletedChapter),
  ]
  const settlementMap = status?.arc_settlement_completed ?? {}
  let settledReview = false
  let settledSummary = false
  let settledVolumeSummary = false
  for (const key of candidateKeys) {
    const rec = settlementMap[key]
    if (!rec) continue
    if (rec.arc_review === true) settledReview = true
    if (rec.arc_summary === true) settledSummary = true
    if (rec.volume_summary === true) settledVolumeSummary = true
  }

  const segKey = String(segmentIndexForChapter(lastCompletedChapter))
  const segHasArcSummary = Boolean(
    segmentSummaries[segKey]?.trim()
    || segmentSummaries[`chapter:${lastCompletedChapter}`]?.trim()
    || (currentVolumeNumber !== undefined && arcLabel && segmentSummaries[`v${currentVolumeNumber}:${arcLabel}`]?.trim())
    || (arcLabel && segmentSummaries[`arc:${arcLabel}`]?.trim()),
  )
  const segHasVolumeSummary = Boolean(
    currentVolumeNumber !== undefined
      && (segmentSummaries[`volume:${currentVolumeNumber}`]?.trim()
        || segmentSummaries[`v${currentVolumeNumber}`]?.trim()),
  )

  return {
    hasArcReview: settledReview,
    hasArcSummary: settledSummary || segHasArcSummary,
    hasVolumeSummary:
      settledVolumeSummary || segHasVolumeSummary || Boolean(matchedVolumeMeta?.summary?.trim()),
  }
}

function resolveArcAndFinaleState(input: {
  lastCompletedChapter: number
  outlineModel: OutlineModel | null
  chapterVolumes: readonly VolumeMeta[]
  segmentSummaries: SegmentSummaries
  storyCompass: StoryCompass | null
  status: NovelSessionStatus | null
}): {
  arcBoundary?: ArcBoundary
  hasArcReview: boolean
  hasArcSummary: boolean
  hasVolumeSummary: boolean
  finaleAutoCompleted: boolean
} {
  const { lastCompletedChapter, outlineModel, chapterVolumes, segmentSummaries, storyCompass, status } = input
  if (lastCompletedChapter <= 0) {
    return {
      hasArcReview: false,
      hasArcSummary: false,
      hasVolumeSummary: false,
      finaleAutoCompleted: false,
    }
  }

  const boundary = detectOutlineArcAndVolumeBoundary(
    lastCompletedChapter,
    outlineModel,
    chapterVolumes,
    storyCompass,
  )
  if (!boundary.isArcEnd) {
    return {
      hasArcReview: false,
      hasArcSummary: false,
      hasVolumeSummary: false,
      finaleAutoCompleted: boundary.finaleAutoCompleted,
    }
  }

  const settlement = collectArcSettlementFlags({
    lastCompletedChapter,
    currentVolumeNumber: boundary.currentVolumeNumber,
    isVolumeEnd: boundary.isVolumeEnd,
    arcLabel: boundary.arcLabel,
    segmentSummaries,
    status,
    matchedVolumeMeta: boundary.matchedVolumeMeta,
  })
  const needsNewVolume =
    boundary.isVolumeEnd && !boundary.hasNextVolume && !boundary.finaleAutoCompleted

  return {
    arcBoundary: {
      isArcEnd: true,
      isVolumeEnd: boundary.isVolumeEnd,
      needsExpansion: boundary.needsExpansion,
      needsNewVolume,
      nextArc: boundary.nextArc,
    },
    hasArcReview: settlement.hasArcReview,
    hasArcSummary: settlement.hasArcSummary,
    hasVolumeSummary: settlement.hasVolumeSummary,
    finaleAutoCompleted: boundary.finaleAutoCompleted,
  }
}

function parseWorkflowNextParams(
  projectPath: string,
  params: Record<string, unknown>,
): { explicitTargetChapter?: number; explicitDraftId?: string } {
  const toolName = "workflow.next"
  assertProjectPath(projectPath, toolName)
  assertObjectParams(params, WORKFLOW_NEXT_KEYS, toolName)

  let explicitTargetChapter: number | undefined
  if (params.targetChapter !== undefined) {
    if (
      typeof params.targetChapter !== "number"
      || !Number.isInteger(params.targetChapter)
      || params.targetChapter < 1
    ) {
      throw new Error(`${toolName} 的 targetChapter 必须是 >= 1 的整数`)
    }
    explicitTargetChapter = params.targetChapter
  }

  let explicitDraftId: string | undefined
  if (params.draftId !== undefined) {
    if (typeof params.draftId !== "string" || !DRAFT_ID_PATTERN.test(params.draftId.trim())) {
      throw new Error(`${toolName} 的 draftId 非法（仅允许 1-128 位字母、数字、下划线或连字符）`)
    }
    explicitDraftId = params.draftId.trim()
  }

  return { explicitTargetChapter, explicitDraftId }
}

async function readOptionalWorkflowDep<T, F = T>(
  label: string,
  promise: Promise<T>,
  fallback: F,
): Promise<T | F> {
  return promise.catch((err) => {
    logger.warn("mcp:workflow.next", `${label} fallback`, {
      error: toErrorMessage(err),
    })
    return fallback
  })
}

const EMPTY_DIRECTOR_IDEA = { title: "", genre: "", coreConflict: "" }

function isMissingDirectorFileError(err: unknown): boolean {
  if (isFileNotFoundError(err)) return true
  return /ENOENT|not found|no such file|does not exist|os error 2|系统找不到/i.test(toErrorMessage(err))
}

/** 单次读盘合并探测 `.novel/director-pipeline.json` 存在性与 ideaInput，消除双读。 */
async function loadDirectorPresenceAndIdeaSingleRead(
  projectPath: string,
): Promise<{ hasDirector: boolean; ideaInput: { title: string; genre: string; coreConflict: string } }> {
  const filePath = `${normalizePath(projectPath).replace(/\/+$/, "")}/.novel/director-pipeline.json`
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (!isMissingDirectorFileError(err)) {
      logger.warn("mcp:workflow.next", "director-pipeline.json read fallback", {
        error: toErrorMessage(err),
      })
    }
    return { hasDirector: false, ideaInput: { ...EMPTY_DIRECTOR_IDEA } }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const ideaRaw = (parsed as Record<string, unknown>).ideaInput
      if (ideaRaw && typeof ideaRaw === "object" && !Array.isArray(ideaRaw)) {
        const rec = ideaRaw as Record<string, unknown>
        return {
          hasDirector: true,
          ideaInput: {
            title: typeof rec.title === "string" ? rec.title : "",
            genre: typeof rec.genre === "string" ? rec.genre : "",
            coreConflict: typeof rec.coreConflict === "string" ? rec.coreConflict : "",
          },
        }
      }
    }
    return { hasDirector: true, ideaInput: { ...EMPTY_DIRECTOR_IDEA } }
  } catch (err) {
    logger.warn("mcp:workflow.next", "director-pipeline.json parse fallback", {
      error: toErrorMessage(err),
    })
    return { hasDirector: true, ideaInput: { ...EMPTY_DIRECTOR_IDEA } }
  }
}

async function loadWorkflowNextStage2State(
  projectPath: string,
  completedChapters: number,
  lastCompletedChapter: number,
  deps: Required<Omit<WorkflowNextDeps, "loadFrameworks">>,
  depsOverrides?: Partial<WorkflowNextDeps>,
) {
  // 规划期（0 章无草稿）：仅加载导演态、世界蓝图、大纲模型与项目快照（跳过弧末摘要/指南针/卷元数据）。
  if (completedChapters === 0) {
    const hasCustomDirectorLoader =
      depsOverrides?.hasPersistedDirectorState !== undefined
      || depsOverrides?.loadDirectorPersisted !== undefined
    const [directorInfo, worldBlueprint, outlineModelLoad] = await Promise.all([
      hasCustomDirectorLoader
        ? Promise.all([
            readOptionalWorkflowDep("hasPersistedDirectorState", deps.hasPersistedDirectorState(projectPath), false),
            readOptionalWorkflowDep("loadDirectorPersisted", deps.loadDirectorPersisted(projectPath), null),
          ]).then(([hasDirector, persisted]) => ({
            hasDirector,
            ideaInput: persisted?.ideaInput ?? { ...EMPTY_DIRECTOR_IDEA },
          }))
        : loadDirectorPresenceAndIdeaSingleRead(projectPath),
      readOptionalWorkflowDep("loadWorldBlueprint", deps.loadWorldBlueprint(projectPath), null),
      readOptionalWorkflowDep("loadOutlineModel", deps.loadOutlineModel(projectPath), { model: null, migratedFrom: null } as OutlineModelLoadResult),
    ])
    const directorSnapshot = await readOptionalWorkflowDep(
      "collectProjectSnapshot",
      deps.collectProjectSnapshot(projectPath, directorInfo.ideaInput),
      null,
    )
    return {
      hasDirector: directorInfo.hasDirector,
      worldBlueprint,
      outlineModel: outlineModelLoad?.model ?? null,
      segmentSummaries: {} as SegmentSummaries,
      storyCompass: null as StoryCompass | null,
      directorSnapshot,
      chapterVolumes: [] as VolumeMeta[],
    }
  }

  // 成章后写作推进（>0 章无在途草稿）：单轮并发加载弧末/卷末/终局判定所需 4 路文件，跳过规划期 3 文件。
  const [outlineModelLoad, segmentSummaries, storyCompass, chapterVolumes] = await Promise.all([
    readOptionalWorkflowDep("loadOutlineModel", deps.loadOutlineModel(projectPath), { model: null, migratedFrom: null } as OutlineModelLoadResult),
    readOptionalWorkflowDep("loadSegmentSummaries", deps.loadSegmentSummaries(projectPath), {} as SegmentSummaries),
    readOptionalWorkflowDep("loadStoryCompass", deps.loadStoryCompass(projectPath), null),
    lastCompletedChapter > 0
      ? readOptionalWorkflowDep("getChapterVolumes", deps.getChapterVolumes(projectPath, lastCompletedChapter), [] as VolumeMeta[])
      : Promise.resolve([] as VolumeMeta[]),
  ])
  return {
    hasDirector: false,
    worldBlueprint: null as WorldBlueprint | null,
    outlineModel: outlineModelLoad?.model ?? null,
    segmentSummaries,
    storyCompass,
    directorSnapshot: null as DirectorSnapshot | null,
    chapterVolumes,
  }
}

async function loadWorkflowNextProjectState(
  projectPath: string,
  parsed: { explicitTargetChapter?: number; explicitDraftId?: string },
  depsOverrides?: Partial<WorkflowNextDeps>,
) {
  const deps: Required<Omit<WorkflowNextDeps, "loadFrameworks">> = {
    loadStatus: depsOverrides?.loadStatus ?? loadNovelSessionStatus,
    listChapters: depsOverrides?.listChapters ?? ((pp) => listScopeFiles(pp, "chapters")),
    listDrafts: depsOverrides?.listDrafts ?? listChapterDrafts,
    hasPersistedDirectorState: depsOverrides?.hasPersistedDirectorState ?? hasPersistedDirectorState,
    loadDirectorPersisted: depsOverrides?.loadDirectorPersisted ?? loadDirectorPersisted,
    loadWorldBlueprint: depsOverrides?.loadWorldBlueprint ?? loadWorldBlueprint,
    collectProjectSnapshot: depsOverrides?.collectProjectSnapshot ?? collectProjectSnapshot,
    loadOutlineModel: depsOverrides?.loadOutlineModel ?? loadOutlineModel,
    loadSegmentSummaries: depsOverrides?.loadSegmentSummaries ?? loadSegmentSummaries,
    loadStoryCompass: depsOverrides?.loadStoryCompass ?? loadStoryCompass,
    getChapterVolumes: depsOverrides?.getChapterVolumes ?? getChapterVolumes,
  }

  // Stage 1：仅加载 3 路热路径必需数据（状态、正式章、草稿）；若存在在途草稿直接跳过全部 6 路冷文件。
  const [status, chapters, drafts] = await Promise.all([
    readOptionalWorkflowDep("loadStatus", deps.loadStatus(projectPath), null),
    readOptionalWorkflowDep("listChapters", deps.listChapters(projectPath), [] as Array<{ name: string; path: string }>),
    readOptionalWorkflowDep("listDrafts", deps.listDrafts(projectPath), [] as ChapterDraft[]),
  ])

  let maxFormalChapter = 0
  for (const ch of chapters) {
    const n = resolveChapterFileNumber(ch.name)
    if (n !== undefined && n > maxFormalChapter) maxFormalChapter = n
  }
  const completedChapters = chapters.length
  const lastCompletedChapter = maxFormalChapter > 0 ? maxFormalChapter : completedChapters
  const defaultNextChapter = Math.max(maxFormalChapter, completedChapters) + 1

  const activeDrafts = drafts
    .filter((d) => d.status === "draft")
    .sort((a, b) => b.createdAt - a.createdAt || (b.revisionRound ?? 0) - (a.revisionRound ?? 0))

  let activeDraft: ChapterDraft | undefined
  if (parsed.explicitDraftId !== undefined) {
    activeDraft = drafts.find((d) => d.id === parsed.explicitDraftId)
    if (!activeDraft) {
      throw new Error(`找不到草稿：${parsed.explicitDraftId}`)
    }
  } else if (parsed.explicitTargetChapter !== undefined) {
    activeDraft = activeDrafts.find(
      (d) => readDraftChapterNumber(d.chapterName) === parsed.explicitTargetChapter,
    )
  } else {
    activeDraft = activeDrafts[0]
  }

  const stage2 = activeDraft
    ? {
        hasDirector: false,
        worldBlueprint: null as WorldBlueprint | null,
        outlineModel: null as OutlineModel | null,
        segmentSummaries: {} as SegmentSummaries,
        storyCompass: null as StoryCompass | null,
        directorSnapshot: null as DirectorSnapshot | null,
        chapterVolumes: [] as VolumeMeta[],
      }
    : await loadWorkflowNextStage2State(
        projectPath,
        completedChapters,
        lastCompletedChapter,
        deps,
        depsOverrides,
      )

  const draftChapterNum = activeDraft ? readDraftChapterNumber(activeDraft.chapterName) : undefined
  const targetChapter = parsed.explicitTargetChapter ?? draftChapterNum ?? defaultNextChapter

  return {
    status,
    ...stage2,
    completedChapters,
    lastCompletedChapter,
    activeDrafts,
    activeDraft,
    targetChapter,
  }
}

function detectFoundationMissing(params: {
  completedChapters: number
  activeDraft?: ChapterDraft
  hasDirector: boolean
  directorSnapshot: DirectorSnapshot | null
  worldBlueprint: WorldBlueprint | null
  outlineModel: OutlineModel | null
}): string[] {
  // 规划期缺项探测：空白新项目（0 章无草稿且无 director-pipeline.json）仍检测 world/protagonist/outline。
  const { completedChapters, activeDraft, hasDirector, directorSnapshot, worldBlueprint, outlineModel } = params
  const foundationMissing: string[] = []
  if (completedChapters !== 0 || activeDraft) return foundationMissing

  if (hasDirector && directorSnapshot) {
    if (!directorSnapshot.idea.title.trim()) foundationMissing.push("title")
    if (!directorSnapshot.idea.genre.trim()) foundationMissing.push("genre")
    if (!directorSnapshot.idea.coreConflict.trim()) foundationMissing.push("coreConflict")
    if (!directorSnapshot.worldComplete && !worldBlueprint?.layers) foundationMissing.push("world")
    if (!directorSnapshot.protagonistNamed) foundationMissing.push("protagonist")
    if (!directorSnapshot.frameworkChosen && !(outlineModel && outlineModel.volumes.length > 0)) {
      foundationMissing.push("outline")
    }
  } else if (!hasDirector) {
    if (!directorSnapshot?.worldComplete && !worldBlueprint?.layers) foundationMissing.push("world")
    if (!directorSnapshot?.protagonistNamed) foundationMissing.push("protagonist")
    if (!directorSnapshot?.frameworkChosen && !(outlineModel && outlineModel.volumes.length > 0)) {
      foundationMissing.push("outline")
    }
  }
  return foundationMissing
}

function deriveRouteStage(params: {
  status: NovelSessionStatus | null
  activeDraft?: ChapterDraft
  activeDraftArmedReady: boolean
  resolvedDecisionGates?: DeepChapterDecisionGates
  gates: RouteGates
  targetChapter: number
}): RouteControlState["stage"] {
  const { status, activeDraft, activeDraftArmedReady, resolvedDecisionGates, gates, targetChapter } = params
  if (activeDraft) {
    if (activeDraft.status === "saved" || activeDraftArmedReady) return "done"
    if (activeDraft.partial === true) return "revision"
    if (
      resolvedDecisionGates?.overall === "fail"
      && gates.quality === "fail"
      && gates.consistency === "pass"
      && gates.anti_ai === "pass"
    ) {
      return "revision"
    }
    return "review"
  }
  const cp = status?.current_task.checkpoint_stage
  if (status && status.current_task.chapter_number === targetChapter && (cp === "after_context" || cp === "after_task_brief")) {
    return "draft"
  }
  return "context"
}

function resolveWorkflowStageAndGates(params: {
  status: NovelSessionStatus | null
  activeDraft?: ChapterDraft
  primaryMatchesActiveDraft: boolean
  externalDraftState?: ExternalDraftStatusEntry
  hardFuseTripped: boolean
  targetChapter: number
}) {
  const { status, activeDraft, primaryMatchesActiveDraft, externalDraftState, hardFuseTripped, targetChapter } = params
  const resolvedDecisionGates: DeepChapterDecisionGates | undefined = primaryMatchesActiveDraft
    ? status?.decision_gates
    : externalDraftState?.decision_gates
  const resolvedDraftStatus: NovelDraftStatus | null = activeDraft && !primaryMatchesActiveDraft
    ? (externalDraftState?.draft_status ?? null)
    : (status?.draft.draft_status ?? null)
  const resolvedAutoArm = primaryMatchesActiveDraft ? status?.draft_auto_arm : externalDraftState?.draft_auto_arm

  const gates: RouteGates = resolvedDecisionGates
    ? {
        consistency: mapDecisionGateToRouteVerdict(resolvedDecisionGates.consistency),
        anti_ai: mapDecisionGateToRouteVerdict(resolvedDecisionGates.anti_ai),
        quality: mapDecisionGateToRouteVerdict(resolvedDecisionGates.quality),
      }
    : { consistency: "pending", anti_ai: "pending", quality: "pending" }

  const antiAiMode = normalizeKernelAntiAiMode(status?.anti_ai_mode)
  const hasBlockingGateFailure =
    gates.consistency === "fail"
    || (gates.anti_ai === "fail" && antiAiMode === "block")
    || resolvedDecisionGates?.overall === "fail"
  const activeDraftArmedReady =
    Boolean(activeDraft)
    && activeDraft?.partial !== true
    && !hasBlockingGateFailure
    && (resolvedDraftStatus === "ready" || resolvedAutoArm?.armed === true)
  const hasPendingMandatoryGate =
    Boolean(activeDraft)
    && !hasBlockingGateFailure
    && !activeDraftArmedReady
    && (gates.consistency === "pending" || gates.anti_ai === "pending")

  const manualReviewRequired = Boolean(
    hardFuseTripped
    || (primaryMatchesActiveDraft && (status?.status === "blocked" || status?.decision_gates.overall === "manual_review"))
    || externalDraftState?.decision_gates.overall === "manual_review"
    || activeDraft?.adoptionGate?.status === "manual_review",
  )

  const stage = deriveRouteStage({
    status,
    activeDraft,
    activeDraftArmedReady,
    resolvedDecisionGates,
    gates,
    targetChapter,
  })

  return { resolvedDraftStatus, gates, antiAiMode, hasPendingMandatoryGate, manualReviewRequired, stage }
}

function buildRoutingControlState(params: {
  status: NovelSessionStatus | null
  phase: RouteControlState["phase"]
  stage: RouteControlState["stage"]
  targetChapter: number
  completedChapters: number
  gates: RouteGates
  antiAiMode: KernelAntiAiMode
  manualReviewRequired: boolean
  foundationMissing: string[]
  arcAndFinale: ReturnType<typeof resolveArcAndFinaleState>
  hasPendingMandatoryGate: boolean
}): { controlState: RouteControlState; routingControlState: RouteControlState } {
  const {
    status,
    phase,
    stage,
    targetChapter,
    completedChapters,
    gates,
    antiAiMode,
    manualReviewRequired,
    foundationMissing,
    arcAndFinale,
    hasPendingMandatoryGate,
  } = params
  const pendingRewrites: number[] = Array.isArray(status?.pending_rewrites)
    ? status.pending_rewrites.filter(
        (n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1,
      )
    : []
  const reviewInterval =
    typeof status?.review_interval === "number"
    && Number.isInteger(status.review_interval)
    && status.review_interval >= 0
      ? status.review_interval
      : 0
  const lastGlobalReviewChapter =
    typeof status?.last_global_review_chapter === "number"
    && Number.isInteger(status.last_global_review_chapter)
    && status.last_global_review_chapter >= 0
      ? status.last_global_review_chapter
      : 0

  const controlState: RouteControlState = {
    phase,
    stage,
    chapterNumber: targetChapter,
    completedChapters,
    pendingRewrites,
    gates,
    antiAiMode,
    blockThresholdApplied: getEmbeddedCalibratedIndexMeta() !== null,
    manualReviewRequired,
    foundationMissing,
    planningTier: foundationMissing.length > 0 ? "long" : "",
    reviewInterval,
    lastGlobalReviewChapter,
    ...(arcAndFinale.arcBoundary ? { arcBoundary: arcAndFinale.arcBoundary } : {}),
    hasArcReview: arcAndFinale.hasArcReview,
    hasArcSummary: arcAndFinale.hasArcSummary,
    hasVolumeSummary: arcAndFinale.hasVolumeSummary,
    shellMode: normalizeKernelShellMode(status?.route_shell_mode),
  }

  // P0 consistency 或 P1 anti_ai 仍 pending 时，控制核仅在三门全 pending 时路由 review；
  // 向 routeControlState 传入规范化全 pending 门控阻断早跳 judge，同时保留返回体中的真实逐门控摘要。
  const routingControlState: RouteControlState =
    stage === "review" && hasPendingMandatoryGate
      ? {
          ...controlState,
          stage: "review",
          gates: {
            consistency: "pending",
            anti_ai: "pending",
            quality: "pending",
          },
        }
      : controlState

  return { controlState, routingControlState }
}

async function resolveWorkflowNextFuse(
  projectPath: string,
  targetKey: string | undefined,
  currentRound: number,
  status: NovelSessionStatus | null,
) {
  if (!targetKey) {
    return {
      baseLimit: HARD_FUSE_LIMIT,
      extensionRounds: 0,
      effectiveLimit: HARD_FUSE_LIMIT,
      tripped: currentRound >= HARD_FUSE_LIMIT,
      trajectory: "insufficient_history" as RevisionTrajectoryKind,
    }
  }
  return resolveChapterFuseEvaluation({
    projectPath,
    targetKey,
    currentRound,
    status,
  })
}

async function resolveActiveDraftRoundState(
  projectPath: string,
  activeDraft: Awaited<ReturnType<typeof loadWorkflowNextProjectState>>["activeDraft"],
  status: NovelSessionStatus | null,
) {
  const activeDraftTargetKey = activeDraft
    ? externalDraftTargetKey(projectPath, activeDraft.chapterName)
    : undefined
  const primaryMatchesActiveDraft = Boolean(
    status && activeDraft && status.draft.draft_id === activeDraft.id,
  )
  const externalDraftState: ExternalDraftStatusEntry | undefined =
    activeDraft && !primaryMatchesActiveDraft
      ? status?.external_draft_states?.[activeDraft.id]
      : undefined
  const persistedChapterRound = activeDraftTargetKey
    ? getExternalDraftRevisionCount(status, activeDraftTargetKey)
    : 0
  const revisionRound = Math.max(
    activeDraft?.revisionRound ?? 0,
    externalDraftState?.revision_round ?? 0,
    persistedChapterRound,
  )
  const fuseEval = await resolveWorkflowNextFuse(
    projectPath,
    activeDraftTargetKey,
    revisionRound,
    status,
  )
  return { primaryMatchesActiveDraft, externalDraftState, revisionRound, fuseEval }
}

async function computeWorkflowNextWaveDSignals(params: {
  projectPath: string
  activeDraft?: ChapterDraft
  activeDrafts: readonly ChapterDraft[]
  status: NovelSessionStatus | null
  resolvedDraftStatus: NovelDraftStatus | null
  gates: RouteGates
  hardFuseTripped: boolean
  latestFormalChapter: number
  depsOverrides?: Partial<WorkflowNextDeps>
  baseHint: string
}) {
  const targetKey = params.activeDraft
    ? externalDraftTargetKey(params.projectPath, params.activeDraft.chapterName)
    : undefined
  const convergence = evaluateChapterConvergenceFromStatus({
    status: params.status,
    targetKey,
    partial: params.activeDraft?.partial === true,
    p0Passed: params.gates.consistency === "pass",
    p1Passed: params.gates.anti_ai === "pass",
    qualityGate: params.gates.quality,
    readyStatusConfirmed: params.resolvedDraftStatus === "ready",
    fuseBlocked: params.hardFuseTripped,
  })
  const concurrency = await assessWorkflowNextConcurrency({
    projectPath: params.projectPath,
    activeDraft: params.activeDraft,
    activeDrafts: params.activeDrafts,
  })
  const fwLoader = params.depsOverrides?.loadFrameworks ?? loadFrameworks
  const frameworks = await readOptionalWorkflowDep("loadFrameworks", fwLoader(params.projectPath), [] as StoryFramework[])
  const lookaheadStatus = evaluateSimulationLookahead({
    frameworks,
    latestFormalChapter: params.latestFormalChapter,
    threshold: DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD,
  })
  let workflowHint = appendConvergenceHintToWorkflowHint(params.baseHint, convergence)
  if (concurrency.concurrencyWarning) {
    workflowHint = `${workflowHint}【并发预警】${concurrency.concurrencyWarning.message}`
  }
  if (lookaheadStatus.lookaheadSaturated && lookaheadStatus.warning) {
    workflowHint = `${workflowHint}【造卡节流】${lookaheadStatus.warning}`
  }
  return { convergence, concurrency, lookaheadStatus, workflowHint }
}

function buildWorkflowNextResult(p: {
  projectPath: string; targetChapter: number; activeDraftId: string | null; revisionRound: number
  fuseEval: Awaited<ReturnType<typeof resolveWorkflowNextFuse>>; hardFuseTripped: boolean
  instruction: RouteInstruction; failedGate: (typeof GATE_PRIORITY)[number] | undefined
  recommendedProfile: RecommendedMcpProfile; recommendedTools: string[]; requiresHumanAccept: boolean
  waveD: Awaited<ReturnType<typeof computeWorkflowNextWaveDSignals>>; controlState: RouteControlState
  completedChapters: number; activeDraftCount: number; status: NovelSessionStatus | null
  draftStatus: NovelDraftStatus | null
}): WorkflowNextResult {
  const { fuseEval, waveD, status } = p
  return {
    projectPath: p.projectPath, targetChapter: p.targetChapter, activeDraftId: p.activeDraftId,
    revisionRound: p.revisionRound, hardFuseLimit: fuseEval.effectiveLimit, baseFuseLimit: fuseEval.baseLimit,
    fuseExtensionRounds: fuseEval.extensionRounds, revisionTrajectory: fuseEval.trajectory,
    arbiterConsultLimit: ARBITER_CONSULT_LIMIT, hardFuseTripped: p.hardFuseTripped, instruction: p.instruction,
    firstFailedGate: p.failedGate ?? null, gatePriority: [...GATE_PRIORITY],
    recommendedProfile: p.recommendedProfile, recommendedTools: p.recommendedTools,
    requiresHumanAccept: p.requiresHumanAccept,
    convergenceHint: waveD.convergence.convergenceHint, recommendedAction: waveD.convergence.recommendedAction,
    activeDraftSha256: waveD.concurrency.activeDraftSha256,
    activeDraftCreatedAt: waveD.concurrency.activeDraftCreatedAt,
    sameChapterActiveDraftCount: waveD.concurrency.sameChapterActiveDraftCount,
    concurrencyWarning: waveD.concurrency.concurrencyWarning,
    lookaheadSaturated: waveD.lookaheadStatus.lookaheadSaturated, lookaheadStatus: waveD.lookaheadStatus,
    workflowHint: waveD.workflowHint, controlState: p.controlState,
    summary: {
      formalChapterCount: p.completedChapters, activeDraftCount: p.activeDraftCount,
      hasSessionStatus: status !== null, sessionStatus: status?.status ?? null, draftStatus: p.draftStatus,
    },
    meta: { readOnly: true, llmCalls: 0, diskWrites: 0 },
  }
}

export async function runWorkflowNext(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<WorkflowNextDeps>,
): Promise<WorkflowNextResult> {
  const parsed = parseWorkflowNextParams(projectPath, params)
  const loaded = await loadWorkflowNextProjectState(projectPath, parsed, depsOverrides)
  const {
    status,
    hasDirector,
    worldBlueprint,
    outlineModel,
    segmentSummaries,
    storyCompass,
    completedChapters,
    lastCompletedChapter,
    activeDrafts,
    activeDraft,
    directorSnapshot,
    chapterVolumes,
    targetChapter,
  } = loaded

  const { primaryMatchesActiveDraft, externalDraftState, revisionRound, fuseEval } =
    await resolveActiveDraftRoundState(projectPath, activeDraft, status)
  const hardFuseTripped = fuseEval.tripped

  const foundationMissing = detectFoundationMissing({
    completedChapters,
    activeDraft,
    hasDirector,
    directorSnapshot,
    worldBlueprint,
    outlineModel,
  })

  // 弧末边界与终局自动完结判定（仅在无在途未采纳草稿且已有成章时检测）
  const arcAndFinale =
    completedChapters > 0 && !activeDraft
      ? resolveArcAndFinaleState({
          lastCompletedChapter,
          outlineModel,
          chapterVolumes,
          segmentSummaries,
          storyCompass,
          status,
        })
      : {
          hasArcReview: false,
          hasArcSummary: false,
          hasVolumeSummary: false,
          finaleAutoCompleted: false,
        }

  const bookCompleted = Boolean(
    status?.book_completed === true || (!activeDraft && arcAndFinale.finaleAutoCompleted),
  )
  const phase: RouteControlState["phase"] = bookCompleted
    ? "complete"
    : foundationMissing.length > 0
      ? "planning"
      : "writing"

  const stageAndGates = resolveWorkflowStageAndGates({
    status,
    activeDraft,
    primaryMatchesActiveDraft,
    externalDraftState,
    hardFuseTripped,
    targetChapter,
  })
  const { controlState, routingControlState } = buildRoutingControlState({
    status,
    phase,
    stage: stageAndGates.stage,
    targetChapter,
    completedChapters,
    gates: stageAndGates.gates,
    antiAiMode: stageAndGates.antiAiMode,
    manualReviewRequired: stageAndGates.manualReviewRequired,
    foundationMissing,
    arcAndFinale,
    hasPendingMandatoryGate: stageAndGates.hasPendingMandatoryGate,
  })

  const instruction = routeControlState(routingControlState)
  const failedGate = firstFailedGate(controlState.gates)
  const recommendedProfile = resolveRecommendedProfile(instruction)
  const recommendedTools = resolveRecommendedTools(instruction)
  const requiresHumanAccept =
    instruction.action === "judge" || instruction.action === "arbitrate"
  const baseWorkflowHint = buildWorkflowNextHint({
    instruction,
    activeDraftId: activeDraft?.id ?? null,
    activeDraftPartial: activeDraft?.partial === true,
    targetChapter,
    firstFailedGate: failedGate ?? null,
  })
  const waveD = await computeWorkflowNextWaveDSignals({
    projectPath,
    activeDraft,
    activeDrafts,
    status,
    resolvedDraftStatus: stageAndGates.resolvedDraftStatus,
    gates: controlState.gates,
    hardFuseTripped,
    latestFormalChapter: lastCompletedChapter,
    depsOverrides,
    baseHint: baseWorkflowHint,
  })

  return buildWorkflowNextResult({
    projectPath,
    targetChapter,
    activeDraftId: activeDraft?.id ?? null,
    revisionRound,
    fuseEval,
    hardFuseTripped,
    instruction,
    failedGate,
    recommendedProfile,
    recommendedTools,
    requiresHumanAccept,
    waveD,
    controlState,
    completedChapters,
    activeDraftCount: activeDrafts.length,
    status,
    draftStatus: stageAndGates.resolvedDraftStatus,
  })
}
