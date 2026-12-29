// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 单往返读聚合工具（零 LLM）：
 * - `workflow.prepare_chapter_bundle`：单次调用聚合 `workflow.next` + `context.prepare_write(limit=50000)` + `rules.get(compact)` + `draft.list`；
 * - `review.audit_bundle`：单次调用聚合 `draft.read`/`chapter.read` + `gate.check_mechanical(compact)` + `rules.get(compact)` + `review.l9_diagnose`。
 */

import { evaluateSecrecyLocks, loadSecrecyLocks } from "@/lib/novel/canon"
import { readDraftChapterNumber } from "@/lib/novel/chapter"
import { parseContextBudgetOverrideParams } from "@/lib/novel/context"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import { auditProjectStyleDriftRadar, evaluateStyleDriftRadar24, extractDeAiChapterBody } from "@/lib/novel/de-ai"
import { buildUpcomingForeshadowingCalendar, loadForeshadowingTracker } from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { auditProjectPacingCadence, suggestProjectCastCallbacks } from "@/lib/novel/planning"
import { auditProjectCharacterVoices, scanProjectMacroFatigue } from "@/lib/novel/review"
import { logger, toErrorMessage } from "@/lib/utils"

import { runReviewL9Diagnose } from "./l9-diagnose-tool"
import type { MechanicalGateInput } from "./mechanical-gate"
import { selectChapter, summarizeDraftMetadata } from "./state-bridge-ops"
import { DRAFT_ID_PATTERN, type StateBridgeDeps } from "./state-bridge-types"

type DraftLister = (projectPath: string) => Promise<ChapterDraft[]>

function parsePositiveChapterNumber(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : null
}

function resolvePrepareTargetChapter(
  params: Record<string, unknown>,
  workflowNext: Record<string, unknown> | null | undefined,
): number {
  return (
    parsePositiveChapterNumber(params.targetChapter)
    ?? parsePositiveChapterNumber(workflowNext?.targetChapter)
    ?? parsePositiveChapterNumber(workflowNext?.nextChapter)
    ?? 1
  )
}

function buildPrepareWriteParams(
  targetChapter: number,
  limit: number,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const { overrides } = parseContextBudgetOverrideParams(params)
  const result: Record<string, unknown> = {
    targetChapter,
    includePlanningView: true,
    retrievalMode: "local_only",
    limit,
    ...overrides,
  }
  if (typeof params.task === "string" && params.task.trim()) result.task = params.task.trim()
  if (typeof params.povCharacter === "string" && params.povCharacter.trim()) {
    result.povCharacter = params.povCharacter.trim()
  }
  return result
}

async function collectPrepareBundleSidecars(
  projectPath: string,
  targetChapter: number,
): Promise<Record<string, unknown>> {
  const [macroFatigue, upcomingCalendar, pacingCadence, callbackSuggestions] = await Promise.all([
    scanProjectMacroFatigue(projectPath, { chapterNumber: targetChapter }).catch((err) => {
      logger.warn("mcp:bundle-tools", "scanProjectMacroFatigue skipped", { error: toErrorMessage(err) })
      return null
    }),
    loadForeshadowingTracker(projectPath)
      .then((store) => buildUpcomingForeshadowingCalendar(store, targetChapter))
      .catch((err) => {
        logger.warn("mcp:bundle-tools", "buildUpcomingForeshadowingCalendar skipped", { error: toErrorMessage(err) })
        return null
      }),
    auditProjectPacingCadence(projectPath, { chapterNumber: targetChapter, scanChapterWords: false }).catch((err) => {
      logger.warn("mcp:bundle-tools", "auditProjectPacingCadence skipped", { error: toErrorMessage(err) })
      return null
    }),
    suggestProjectCastCallbacks(projectPath, { currentChapter: targetChapter }).catch((err) => {
      logger.warn("mcp:bundle-tools", "suggestProjectCastCallbacks skipped", { error: toErrorMessage(err) })
      return null
    }),
  ])

  const sidecars: Record<string, unknown> = {}
  if (macroFatigue && macroFatigue.analyzedChapterCount > 0) {
    sidecars.macroFatigue = macroFatigue
    sidecars.cooldownBlacklist = macroFatigue.cooldownBlacklist
  }
  if (upcomingCalendar && upcomingCalendar.activeTotal > 0) sidecars.upcomingCalendar = upcomingCalendar
  if (
    pacingCadence
    && (pacingCadence.metrics.currentVolumeNumber !== null
      || pacingCadence.trippedFuses.length > 0
      || pacingCadence.metrics.observedChapterCount > 0
      || pacingCadence.nextVolumeExplorationTrigger.triggered)
  ) {
    sidecars.pacingCadence = pacingCadence
  }
  if (
    callbackSuggestions
    && (callbackSuggestions.suggestions.length > 0
      || callbackSuggestions.locationCallbacks.length > 0
      || callbackSuggestions.peakTransitionUpcoming)
  ) {
    sidecars.callbackSuggestions = callbackSuggestions
  }
  return sidecars
}

/** 单往返写前上下文聚合。 */
export async function runWorkflowPrepareChapterBundle(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<Record<string, unknown>> {
  const listDrafts = deps.listDrafts ?? fallbackListDrafts
  const workflowNextRunner =
    deps.workflowNext
    ?? (async (pp: string, p: Record<string, unknown>) =>
      (await import("./workflow-draft-tools")).runWorkflowNext(pp, p, {
        loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
        listChapters: deps.listChapters,
        listDrafts,
      }))

  const workflowNext = (await workflowNextRunner(
    projectPath,
    params.targetChapter !== undefined ? { targetChapter: params.targetChapter } : {},
  )) as Record<string, unknown>

  const inferredTarget = resolvePrepareTargetChapter(params, workflowNext)
  const limit =
    typeof params.limit === "number" && Number.isInteger(params.limit)
      ? Math.max(1_000, Math.min(50_000, params.limit))
      : 50_000

  const prepareRunner =
    deps.prepareWriteContext
    ?? (async (pp: string, p: Record<string, unknown>) =>
      (await import("./context-inspection")).runPrepareWriteContext(pp, p, {
        readProjectPath: deps.readProjectPath,
        listChapters: deps.listChapters,
        listDrafts,
        ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
      }))

  const rulesRunner = async () => {
    if (deps.readRulesSnapshot) {
      return deps.readRulesSnapshot(projectPath, ["bookRules", "writingStyle"], { compact: true })
    }
    const { collectRulesSnapshotReadOnly } = await import("./state-bridge-rules")
    return collectRulesSnapshotReadOnly(projectPath, ["bookRules", "writingStyle"], deps.readFileText, {
      compact: true,
    })
  }

  const includeDrafts = params.includeDrafts !== false
  const [preparedContext, rules, drafts, sidecars] = await Promise.all([
    prepareRunner(projectPath, buildPrepareWriteParams(inferredTarget, limit, params)),
    rulesRunner(),
    includeDrafts ? listDrafts(projectPath) : Promise.resolve([] as ChapterDraft[]),
    collectPrepareBundleSidecars(projectPath, inferredTarget),
  ])

  const sortedDrafts = [...drafts]
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    .slice(0, 12)
    .map((d) => summarizeDraftMetadata(projectPath, d))

  return {
    projectPath,
    targetChapter: inferredTarget,
    workflowNext,
    preparedContext,
    rules,
    ...sidecars,
    drafts: {
      total: drafts.length,
      items: sortedDrafts,
    },
    singleRoundtrip: true,
    zeroLlm: true,
  }
}

async function resolveAuditBundleTarget(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
  listDrafts: DraftLister,
): Promise<{
  hasDraft: boolean
  text: string
  chapterNumber: number | undefined
  targetMeta: Record<string, unknown>
}> {
  const hasDraft = typeof params.draftId === "string" && params.draftId.trim().length > 0
  const hasChapter = typeof params.chapter === "string" && params.chapter.trim().length > 0
  if (hasDraft === hasChapter) {
    throw new Error("review.audit_bundle: 必须且只能提供 `draftId` 或 `chapter` 之一")
  }
  if (hasDraft) {
    const draftId = (params.draftId as string).trim()
    if (!DRAFT_ID_PATTERN.test(draftId)) {
      throw new Error(`review.audit_bundle: 非法 draftId：${draftId}`)
    }
    const matched = deps.readDraft
      ? await deps.readDraft(projectPath, draftId)
      : (await listDrafts(projectPath)).find((d) => d.id === draftId) ?? null
    if (!matched) throw new Error(`review.audit_bundle: 找不到草稿 ${draftId}`)
    return {
      hasDraft: true,
      text: matched.content,
      chapterNumber: readDraftChapterNumber(matched.chapterName),
      targetMeta: { kind: "draft", ...summarizeDraftMetadata(projectPath, matched) },
    }
  }
  const chapters = await deps.listChapters(projectPath)
  if (chapters.length === 0) throw new Error("review.audit_bundle: 项目下没有正式章节")
  const selected = selectChapter(chapters, (params.chapter as string).trim())
  const text = await deps.readFileText(selected.path)
  return {
    hasDraft: false,
    text,
    chapterNumber: selected.number,
    targetMeta: {
      kind: "chapter",
      index: selected.index,
      number: selected.number,
      name: selected.name,
      path: selected.path,
    },
  }
}

async function runAuditBundleSidecarChecks(
  projectPath: string,
  text: string,
  chapterNumber: number | undefined,
  hasDraft: boolean,
): Promise<Record<string, unknown>> {
  const [secrecyLocksAudit, projectStyleDrift, characterVoiceAudit] = await Promise.all([
    loadSecrecyLocks(projectPath)
      .then((store) =>
        store.locks.length > 0
          ? evaluateSecrecyLocks({ chapterNumber: chapterNumber ?? 1, text, store })
          : null,
      )
      .catch((err) => {
        logger.warn("mcp:bundle-tools", "evaluateSecrecyLocks skipped", { error: toErrorMessage(err) })
        return null
      }),
    auditProjectStyleDriftRadar(projectPath, {
      ...(chapterNumber !== undefined ? { targetChapterNumber: chapterNumber } : {}),
      includeRetention: false,
    }).catch((err) => {
      logger.warn("mcp:bundle-tools", "auditProjectStyleDriftRadar skipped", { error: toErrorMessage(err) })
      return null
    }),
    auditProjectCharacterVoices(projectPath, {
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      chapterText: text,
    }).catch((err) => {
      logger.warn("mcp:bundle-tools", "auditProjectCharacterVoices skipped", { error: toErrorMessage(err) })
      return null
    }),
  ])
  const strippedDraftBody = hasDraft ? extractDeAiChapterBody(text) : ""
  const draftBody = strippedDraftBody.trim().length > 0 ? strippedDraftBody : text
  const draftStyleDrift =
    hasDraft && draftBody.trim().length > 0
      ? evaluateStyleDriftRadar24({
          chapterNumber: chapterNumber ?? 1,
          text: draftBody,
          baseline24D: projectStyleDrift?.resolvedBaseline24D ?? undefined,
          recentChapterTexts: projectStyleDrift?.recentChapterSamples ?? undefined,
        })
      : null
  const hasProjectDrift =
    projectStyleDrift
    && (projectStyleDrift.scannedChapterCount > 0 || !projectStyleDrift.schemaHealth.healthy)
  const hasVoiceAudit =
    characterVoiceAudit
    && (characterVoiceAudit.totalDialogues > 0
      || characterVoiceAudit.warnings.length > 0
      || characterVoiceAudit.voiceHomogenization.similarityMatrix.length > 0)
  return {
    ...(secrecyLocksAudit ? { secrecyLocksAudit } : {}),
    ...(hasProjectDrift ? { styleDriftRadar: projectStyleDrift } : {}),
    ...(draftStyleDrift ? { draftStyleDrift } : {}),
    ...(hasVoiceAudit ? { characterVoiceAudit } : {}),
  }
}

/** 单往返只读审校聚合（含正文 + SHA-256 + 机械门控 + 紧凑书规 + Track L9 结构诊断）。 */
export async function runReviewAuditBundle(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<Record<string, unknown>> {
  const listDrafts = deps.listDrafts ?? fallbackListDrafts
  const { hasDraft, text, chapterNumber, targetMeta } = await resolveAuditBundleTarget(
    projectPath,
    params,
    deps,
    listDrafts,
  )

  const gateRunner =
    deps.runMechanicalGate
    ?? (async (input: MechanicalGateInput) => {
      const { runMechanicalGateForMcp } = await import("./mechanical-gate")
      return runMechanicalGateForMcp(input, { readFileText: deps.readFileText })
    })
  const rulesRunner = async () => {
    if (deps.readRulesSnapshot) {
      return deps.readRulesSnapshot(projectPath, ["bookRules", "antiAi"], { compact: true })
    }
    const { collectRulesSnapshotReadOnly } = await import("./state-bridge-rules")
    return collectRulesSnapshotReadOnly(projectPath, ["bookRules", "antiAi"], deps.readFileText, {
      compact: true,
    })
  }

  const includeContent = params.includeContent !== false
  const [bodySha256, mechanicalGate, rules, l9Diagnosis, sidecarChecks] = await Promise.all([
    computeCheckpointDigest(text),
    gateRunner({ projectPath, text, chapterNumber, detailLevel: "compact" }),
    rulesRunner(),
    runReviewL9Diagnose(
      projectPath,
      {
        text,
        ...(hasDraft ? { draftId: (params.draftId as string).trim() } : {}),
        ...(params.targetOverall !== undefined ? { targetOverall: params.targetOverall } : {}),
        ...(params.dimensionScores !== undefined ? { dimensionScores: params.dimensionScores } : {}),
        ...(params.characterNames !== undefined ? { characterNames: params.characterNames } : {}),
      },
      {
        listDrafts,
        ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
        listChapters: deps.listChapters,
        readFileText: deps.readFileText,
        loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
      },
    ),
    runAuditBundleSidecarChecks(projectPath, text, chapterNumber, hasDraft),
  ])

  return {
    projectPath,
    target: targetMeta,
    bodySha256,
    ...(includeContent ? { content: text } : { contentOmitted: true, contentChars: text.length }),
    mechanicalGate,
    rules,
    l9Diagnosis,
    ...sidecarChecks,
    singleRoundtrip: true,
    zeroLlm: true,
  }
}
