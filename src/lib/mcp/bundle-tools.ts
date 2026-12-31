// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 单往返读聚合工具（零 LLM）：
 * - `workflow.prepare_chapter_bundle`：单次调用聚合 `workflow.next` + `context.prepare_write(limit=50000)` + `rules.get(bookRules,writingStyle,antiAi,compact=true)` + `draft.list`；
 * - `review.audit_bundle`：单次调用聚合 `draft.read`/`chapter.read` + `gate.check_mechanical(compact)` + `rules.get(compact)` + `review.l9_diagnose`。
 */

import { evaluateSecrecyLocks, loadSecrecyLocks } from "@/lib/novel/canon"
import { readDraftChapterNumber } from "@/lib/novel/chapter"
import { parseContextBudgetOverrideParams, runPrepareWriteSidecars } from "@/lib/novel/context"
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
import { loadLatestVolumeHandoffPack } from "./volume-handoff-pack"

type DraftLister = (projectPath: string) => Promise<ChapterDraft[]>

function parsePositiveChapterNumber(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : null
}

function resolvePrepareTargetChapter(
  params: Record<string, unknown>,
  workflowNext: Record<string, unknown> | null | undefined,
): { targetChapter: number; chapterNumberFallback: boolean } {
  const resolved =
    parsePositiveChapterNumber(params.targetChapter)
    ?? parsePositiveChapterNumber(workflowNext?.targetChapter)
    ?? parsePositiveChapterNumber(workflowNext?.nextChapter)
  if (resolved !== null) {
    return { targetChapter: resolved, chapterNumberFallback: false }
  }
  return { targetChapter: 1, chapterNumberFallback: true }
}

function buildPrepareWriteParams(
  targetChapter: number | undefined,
  limit: number,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const { overrides } = parseContextBudgetOverrideParams(params)
  const result: Record<string, unknown> = {
    includePlanningView: true,
    retrievalMode: "local_only",
    limit,
    ...overrides,
  }
  if (targetChapter !== undefined) result.targetChapter = targetChapter
  if (typeof params.prepareId === "string" && params.prepareId.trim()) {
    result.prepareId = params.prepareId.trim()
  }
  if (typeof params.page === "number" && Number.isInteger(params.page) && params.page >= 1) {
    result.page = params.page
  } else if (typeof params.offset === "number" && Number.isInteger(params.offset) && params.offset >= 0) {
    result.offset = params.offset
  }
  if (typeof params.task === "string" && params.task.trim()) result.task = params.task.trim()
  if (typeof params.povCharacter === "string" && params.povCharacter.trim()) {
    result.povCharacter = params.povCharacter.trim()
  }
  return result
}

function unwrapSidecarResult<T>(
  settled: PromiseSettledResult<T>,
  name: string,
  label: string,
  degradedSidecars: string[],
  warnings: string[],
): T | null {
  if (settled.status === "fulfilled") return settled.value
  const reason = toErrorMessage(settled.reason)
  logger.warn("mcp:bundle-tools", `${label} skipped`, { error: reason })
  degradedSidecars.push(name)
  warnings.push(`sidecar "${name}" 读取失败已降级：${reason}`)
  return null
}

async function collectPrepareBundleSidecars(
  projectPath: string,
  targetChapter: number,
): Promise<{ sidecars: Record<string, unknown>; degradedSidecars: string[]; warnings: string[] }> {
  const result = await runPrepareWriteSidecars(projectPath, targetChapter, {
    scanMacroFatigue: scanProjectMacroFatigue,
    loadForeshadowingCalendar: async (pp, ch) =>
      buildUpcomingForeshadowingCalendar(await loadForeshadowingTracker(pp), ch),
    auditPacingCadence: auditProjectPacingCadence,
    suggestCastCallbacks: suggestProjectCastCallbacks,
  })
  return {
    sidecars: result.sidecars as Record<string, unknown>,
    degradedSidecars: result.degradedSidecars,
    warnings: result.warnings,
  }
}

function resolveFinalBundleTargetChapter(input: {
  params: Record<string, unknown>
  inferredTarget: number
  chapterNumberFallback: boolean
  preparedContext: unknown
}): { finalTargetChapter: number; effectiveFallback: boolean } {
  const hasPrepareId = typeof input.params.prepareId === "string" && input.params.prepareId.trim().length > 0
  const hasExplicitTarget = parsePositiveChapterNumber(input.params.targetChapter) !== null
  const resolvedFromPrepare =
    input.preparedContext && typeof input.preparedContext === "object"
      ? parsePositiveChapterNumber((input.preparedContext as Record<string, unknown>).targetChapter)
      : null
  const usePrepareTarget = hasPrepareId && !hasExplicitTarget && resolvedFromPrepare !== null
  return {
    finalTargetChapter: usePrepareTarget ? resolvedFromPrepare : input.inferredTarget,
    effectiveFallback: input.chapterNumberFallback && !usePrepareTarget,
  }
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

  const { targetChapter: inferredTarget, chapterNumberFallback } = resolvePrepareTargetChapter(
    params,
    workflowNext,
  )
  const omitTargetForPreparePaging =
    typeof params.prepareId === "string"
    && params.prepareId.trim().length > 0
    && parsePositiveChapterNumber(params.targetChapter) === null
  const prepareTargetArg = omitTargetForPreparePaging ? undefined : inferredTarget
  const limit =
    typeof params.limit === "number" && Number.isInteger(params.limit)
      ? Math.max(1_000, Math.min(50_000, params.limit))
      : 50_000

  const prepareRunner =
    deps.prepareWriteContext
    ?? (async (pp: string, p: Record<string, unknown>) =>
      (await import("./context-inspection-prepare")).runPrepareWriteContext(pp, p, {
        readProjectPath: deps.readProjectPath,
        listChapters: deps.listChapters,
        listDrafts,
        ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
        readFileText: deps.readFileText,
      }))

  const rulesRunner = async () => {
    const sections = ["bookRules", "writingStyle", "antiAi"] as const
    if (deps.readRulesSnapshot) {
      return deps.readRulesSnapshot(projectPath, [...sections], { compact: true })
    }
    const { collectRulesSnapshotReadOnly } = await import("./state-bridge-rules")
    return collectRulesSnapshotReadOnly(projectPath, [...sections], deps.readFileText, {
      compact: true,
    })
  }

  const targetVolume =
    parsePositiveChapterNumber(params.targetVolume)
    ?? parsePositiveChapterNumber(workflowNext?.volumeNumber)
    ?? parsePositiveChapterNumber(workflowNext?.currentVolume)
    ?? undefined

  const includeDrafts = params.includeDrafts !== false
  const [preparedContext, rules, drafts, sidecarResult, volumeHandoffAnchor] = await Promise.all([
    prepareRunner(projectPath, buildPrepareWriteParams(prepareTargetArg, limit, params)),
    rulesRunner(),
    includeDrafts ? listDrafts(projectPath) : Promise.resolve([] as ChapterDraft[]),
    collectPrepareBundleSidecars(projectPath, inferredTarget),
    loadLatestVolumeHandoffPack(projectPath, targetVolume, {
      ...(deps.listDirectory ? { listDirectory: deps.listDirectory } : {}),
      readFile: deps.readFileText,
    }).catch((err) => {
      logger.warn("mcp:bundle-tools", "loadLatestVolumeHandoffPack skipped", {
        error: toErrorMessage(err),
      })
      return null
    }),
  ])

  const { finalTargetChapter, effectiveFallback } = resolveFinalBundleTargetChapter({
    params,
    inferredTarget,
    chapterNumberFallback,
    preparedContext,
  })

  const warnings: string[] = []
  if (effectiveFallback) {
    warnings.push(
      "未指定有效 targetChapter 且 workflowNext 未返回正整数章号，已回退至第 1 章（chapterNumberFallback=true）。",
    )
  }
  warnings.push(...sidecarResult.warnings)

  const sortedDrafts = [...drafts]
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    .slice(0, 12)
    .map((d) => summarizeDraftMetadata(projectPath, d))

  return {
    projectPath,
    targetChapter: finalTargetChapter,
    ...(effectiveFallback ? { chapterNumberFallback: true } : {}),
    workflowNext,
    preparedContext,
    rules,
    ...(volumeHandoffAnchor ? { volumeHandoffAnchor } : {}),
    ...sidecarResult.sidecars,
    drafts: {
      total: drafts.length,
      items: sortedDrafts,
    },
    degradedSidecars: sidecarResult.degradedSidecars,
    ...(warnings.length > 0 ? { warnings } : {}),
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
): Promise<{ sidecars: Record<string, unknown>; degradedSidecars: string[]; warnings: string[] }> {
  const degradedSidecars: string[] = []
  const warnings: string[] = []
  const [secrecyRes, driftRes, voiceRes] = await Promise.allSettled([
    loadSecrecyLocks(projectPath).then((store) =>
      store.locks.length > 0
        ? evaluateSecrecyLocks({ chapterNumber: chapterNumber ?? 1, text, store })
        : null,
    ),
    auditProjectStyleDriftRadar(projectPath, {
      ...(chapterNumber !== undefined ? { targetChapterNumber: chapterNumber } : {}),
      includeRetention: false,
    }),
    auditProjectCharacterVoices(projectPath, {
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      chapterText: text,
    }),
  ])
  const secrecyLocksAudit = unwrapSidecarResult(secrecyRes, "secrecyLocksAudit", "evaluateSecrecyLocks", degradedSidecars, warnings)
  const projectStyleDrift = unwrapSidecarResult(driftRes, "styleDriftRadar", "auditProjectStyleDriftRadar", degradedSidecars, warnings)
  const characterVoiceAudit = unwrapSidecarResult(voiceRes, "characterVoiceAudit", "auditProjectCharacterVoices", degradedSidecars, warnings)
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
    sidecars: {
      ...(secrecyLocksAudit ? { secrecyLocksAudit } : {}),
      ...(hasProjectDrift ? { styleDriftRadar: projectStyleDrift } : {}),
      ...(draftStyleDrift ? { draftStyleDrift } : {}),
      ...(hasVoiceAudit ? { characterVoiceAudit } : {}),
    },
    degradedSidecars,
    warnings,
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

  const auditWarnings: string[] = []
  const chapterNumberFallback = chapterNumber === undefined
  if (chapterNumberFallback) {
    auditWarnings.push("未能从目标草稿/章节名解析正整数章号，部分旁路审计已回退至第 1 章（chapterNumberFallback=true）。")
  }
  auditWarnings.push(...sidecarChecks.warnings)

  return {
    projectPath,
    target: targetMeta,
    ...(chapterNumberFallback ? { chapterNumberFallback: true } : {}),
    bodySha256,
    ...(includeContent ? { content: text } : { contentOmitted: true, contentChars: text.length }),
    mechanicalGate,
    rules,
    l9Diagnosis,
    ...sidecarChecks.sidecars,
    degradedSidecars: sidecarChecks.degradedSidecars,
    ...(auditWarnings.length > 0 ? { warnings: auditWarnings } : {}),
    singleRoundtrip: true,
    zeroLlm: true,
  }
}
