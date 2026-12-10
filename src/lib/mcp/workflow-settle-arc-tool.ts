// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * workflow-settle-arc-tool.ts — `workflow.settle_arc` 零 LLM 弧末/卷末结算工具实现。
 *
 * 原子持久化弧审阅/弧摘要/卷摘要/完本标记至 `.novel/status.json` 与 `.novel/segment-summaries.json`，
 * 绝不修改正式章节。提交 `bookCompleted=true` 前强制校验 StoryCompass 与完结六项清单（GAP-06）。
 */

import { loadSegmentSummariesStrict, saveSegmentSummariesChecked, type SegmentSummaries } from "@/lib/novel/context"
import { recordArcSettlement, withProjectLock, type NovelSessionStatus } from "@/lib/novel/control-plane"
import { checkCompleteBookAllowed, collectCompletionChecklistInput, evaluateCompletionChecklist, getChapterVolumes, loadOutlineModel, loadStoryCompass, type CompleteBookVerdict, type CompletionChecklistItem, type CompletionChecklistResult, type OutlineModelLoadResult, type StoryCompass, type VolumeMeta } from "@/lib/novel/director"
import { listScopeFiles } from "@/lib/novel/tools"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  assertObjectParams,
  assertProjectPath,
  readOptionalBoolParam,
  readOptionalIntParam,
  readOptionalNonEmptyTextParam,
  resolveChapterFileNumber,
} from "./workflow-draft-shared"

const WORKFLOW_SETTLE_ARC_KEYS = new Set([
  "chapterNumber",
  "volumeNumber",
  "arcLabel",
  "arcReview",
  "arcReviewNotes",
  "arcSummary",
  "arcSummaryCompleted",
  "volumeSummary",
  "volumeSummaryCompleted",
  "bookCompleted",
  "endingAnswered",
  "characterFatesClear",
  "userExpectationMet",
])

export interface WorkflowSettleArcDeps {
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  loadOutlineModel: (projectPath: string) => Promise<OutlineModelLoadResult>
  getChapterVolumes: (projectPath: string, chapterNumber: number) => Promise<VolumeMeta[]>
  loadSegmentSummaries: (projectPath: string) => Promise<SegmentSummaries>
  saveSegmentSummaries: (projectPath: string, data: SegmentSummaries) => Promise<boolean | void>
  recordArcSettlement: typeof recordArcSettlement
  loadStoryCompass: (projectPath: string) => Promise<StoryCompass>
  collectCompletionChecklistInput: typeof collectCompletionChecklistInput
  now: () => string
}

export interface WorkflowSettleArcCompletionGate {
  checked: boolean
  allowed: boolean
  compassVerdict: CompleteBookVerdict
  checklist: CompletionChecklistResult
  failedItems: CompletionChecklistItem[]
  refusalReasons: string[]
}

export interface WorkflowSettleArcResult {
  projectPath: string
  settlementKey: string
  chapterNumber: number | null
  volumeNumber: number | null
  arcLabel: string | null
  recordedAt: string
  updatedFields: {
    arcReview?: boolean
    arcSummary?: boolean
    volumeSummary?: boolean
    bookCompleted?: boolean
  }
  segmentSummariesUpdated: boolean
  statusJsonUpdated: boolean
  arcSettlementCompleted: NovelSessionStatus["arc_settlement_completed"] | null
  bookCompletedState: boolean | null
  refused?: boolean
  completionGate?: WorkflowSettleArcCompletionGate
  workflowHint: string
  meta: {
    llmCalls: 0
    formalChaptersMutated: false
  }
}

function parseEstimatedScaleRange(text: string): { min: number; max: number } | null {
  if (!text || /卷/.test(text)) return null
  const m = /(\d+)\s*[-~～至到]\s*(\d+)/.exec(text)
  if (!m) return null
  const min = Number.parseInt(m[1], 10)
  const max = Number.parseInt(m[2], 10)
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min <= 0 || max < min) {
    return null
  }
  return { min, max }
}

async function readOptionalSettleDep<T, F = T>(
  label: string,
  promise: Promise<T>,
  fallback: F,
): Promise<T | F> {
  return promise.catch((err) => {
    logger.warn("mcp:workflow.settle_arc", `${label} fallback`, {
      error: toErrorMessage(err),
    })
    return fallback
  })
}

async function resolveArcBoundaryMeta(
  projectPath: string,
  explicitChapter: number | undefined,
  explicitVolume: number | undefined,
  explicitArcLabel: string | undefined,
  deps: Pick<WorkflowSettleArcDeps, "listChapters" | "loadOutlineModel" | "getChapterVolumes">,
): Promise<{
  resolvedChapter: number | undefined
  resolvedVolume: number | undefined
  resolvedArcLabel: string
}> {
  const needsChapters = explicitChapter === undefined
  const needsOutline = explicitVolume === undefined || (explicitArcLabel ?? "") === ""

  // 并行加载首轮独立的 chapters 与 outlineModel，消除串行等待
  const [chapters, outlineLoad] = await Promise.all([
    needsChapters
      ? readOptionalSettleDep(
          "listChapters",
          deps.listChapters(projectPath),
          [] as Array<{ name: string; path: string }>,
        )
      : Promise.resolve([] as Array<{ name: string; path: string }>),
    needsOutline
      ? readOptionalSettleDep(
          "loadOutlineModel",
          deps.loadOutlineModel(projectPath),
          { model: null, migratedFrom: null } as OutlineModelLoadResult,
        )
      : Promise.resolve({ model: null, migratedFrom: null } as OutlineModelLoadResult),
  ])

  let resolvedChapter = explicitChapter
  if (needsChapters) {
    let maxCh = 0
    for (const ch of chapters) {
      const n = resolveChapterFileNumber(ch.name)
      if (n !== undefined && n > maxCh) maxCh = n
    }
    if (maxCh > 0) {
      resolvedChapter = maxCh
    } else if (chapters.length > 0) {
      resolvedChapter = chapters.length
    }
  }

  let resolvedVolume = explicitVolume
  let resolvedArcLabel = explicitArcLabel ?? ""
  if (needsOutline) {
    const model = outlineLoad?.model ?? null
    if (model && resolvedChapter !== undefined) {
      for (const vol of model.volumes) {
        const ch = vol.chapters.find((c) => c.chapter === resolvedChapter)
        if (!ch) continue
        if (resolvedVolume === undefined) resolvedVolume = vol.number
        if (!resolvedArcLabel) resolvedArcLabel = ch.arc.trim() || vol.arc.trim()
        break
      }
    }
    if (resolvedVolume === undefined && resolvedChapter !== undefined) {
      const metas = await readOptionalSettleDep(
        "getChapterVolumes",
        deps.getChapterVolumes(projectPath, resolvedChapter),
        [] as VolumeMeta[],
      )
      const hit =
        metas.find((v) => v.chapterRangeEnd === resolvedChapter)
        ?? metas.find(
          (v) =>
            v.chapterRangeStart !== undefined
            && v.chapterRangeEnd !== undefined
            && resolvedChapter! >= v.chapterRangeStart
            && resolvedChapter! <= v.chapterRangeEnd,
        )
      if (hit) {
        resolvedVolume = hit.volumeNumber
        if (!resolvedArcLabel) resolvedArcLabel = hit.title.trim()
      }
    }
  }

  return { resolvedChapter, resolvedVolume, resolvedArcLabel }
}

async function persistSettlementSummaries(
  projectPath: string,
  resolvedChapter: number | undefined,
  resolvedVolume: number | undefined,
  resolvedArcLabel: string,
  texts: {
    arcSummaryText: string | undefined
    volumeSummaryText: string | undefined
    arcReviewNotes: string | undefined
  },
  deps: Pick<WorkflowSettleArcDeps, "loadSegmentSummaries" | "saveSegmentSummaries">,
): Promise<boolean> {
  const { arcSummaryText, volumeSummaryText, arcReviewNotes } = texts
  if (arcSummaryText === undefined && volumeSummaryText === undefined && arcReviewNotes === undefined) {
    return false
  }
  let updated = false
  await withProjectLock(`segment-summaries:${normalizePath(projectPath)}`, async () => {
    const existingSummaries = await deps.loadSegmentSummaries(projectPath)
    const nextSummaries: SegmentSummaries = { ...existingSummaries }
    let wroteSummaryKey = false
    if (arcSummaryText !== undefined) {
      if (resolvedChapter !== undefined) {
        nextSummaries[`chapter:${resolvedChapter}`] = arcSummaryText
        wroteSummaryKey = true
      }
      if (resolvedArcLabel) {
        nextSummaries[`arc:${resolvedArcLabel}`] = arcSummaryText
        wroteSummaryKey = true
        if (resolvedVolume !== undefined) {
          nextSummaries[`v${resolvedVolume}:${resolvedArcLabel}`] = arcSummaryText
        }
      }
      if (resolvedChapter === undefined && !resolvedArcLabel && resolvedVolume !== undefined) {
        nextSummaries[`arc:v${resolvedVolume}`] = arcSummaryText
        wroteSummaryKey = true
      }
    }
    if (volumeSummaryText !== undefined && resolvedVolume !== undefined) {
      nextSummaries[`volume:${resolvedVolume}`] = volumeSummaryText
      nextSummaries[`v${resolvedVolume}`] = volumeSummaryText
      wroteSummaryKey = true
    }
    if (arcReviewNotes !== undefined) {
      if (resolvedChapter !== undefined) {
        nextSummaries[`arc_review:${resolvedChapter}`] = arcReviewNotes
        wroteSummaryKey = true
      } else if (resolvedVolume !== undefined) {
        nextSummaries[`arc_review:v${resolvedVolume}`] = arcReviewNotes
        wroteSummaryKey = true
      }
    }
    if (wroteSummaryKey) {
      const saved = await deps.saveSegmentSummaries(projectPath, nextSummaries)
      updated = saved !== false
    }
  })
  return updated
}

async function evaluateBookCompletionGate(
  projectPath: string,
  resolvedChapter: number | undefined,
  semanticFlags: {
    endingAnswered: boolean | undefined
    characterFatesClear: boolean | undefined
    userExpectationMet: boolean | undefined
  },
  deps: Pick<WorkflowSettleArcDeps, "loadStoryCompass" | "collectCompletionChecklistInput">,
): Promise<WorkflowSettleArcCompletionGate> {
  const effectiveEndingAnswered = semanticFlags.endingAnswered ?? false
  const effectiveCharacterFatesClear = semanticFlags.characterFatesClear ?? false
  const effectiveUserExpectationMet = semanticFlags.userExpectationMet ?? null

  let compass: StoryCompass
  try {
    compass = await deps.loadStoryCompass(projectPath)
  } catch (err) {
    const reason = `StoryCompass 读取失败或已损坏，完本门控 fail-closed 拒绝：${toErrorMessage(err)}`
    const compassVerdict: CompleteBookVerdict = { allowed: false, reason }
    const checklist = evaluateCompletionChecklist({
      completedChapters: 0,
      scaleRange: null,
      endingAnswered: effectiveEndingAnswered,
      openThreads: [],
      activeForeshadowCount: 0,
      characterFatesClear: effectiveCharacterFatesClear,
      userExpectationMet: effectiveUserExpectationMet,
    })
    const failedItems = checklist.items.filter((item) => item.blocking && !item.passed)
    const refusalReasons = [reason, ...failedItems.map((item) => `[${item.id}] ${item.detail}`)]
    return {
      checked: true,
      allowed: false,
      compassVerdict,
      checklist,
      failedItems,
      refusalReasons,
    }
  }

  const compassVerdict = checkCompleteBookAllowed(compass)
  let collected: Awaited<ReturnType<typeof collectCompletionChecklistInput>>
  try {
    collected = await deps.collectCompletionChecklistInput(
      projectPath,
      resolvedChapter ?? 0,
      {
        scaleRange: parseEstimatedScaleRange(compass.estimatedScale),
        endingAnswered: effectiveEndingAnswered,
        characterFatesClear: effectiveCharacterFatesClear,
        userExpectationMet: effectiveUserExpectationMet,
      },
    )
  } catch (err) {
    const detail = `完结清单采集失败，完本门控 fail-closed 拒绝：${toErrorMessage(err)}`
    const checklist = evaluateCompletionChecklist({
      completedChapters: 0,
      scaleRange: parseEstimatedScaleRange(compass.estimatedScale),
      endingAnswered: effectiveEndingAnswered,
      openThreads: compass.openThreads,
      activeForeshadowCount: 0,
      characterFatesClear: effectiveCharacterFatesClear,
      userExpectationMet: effectiveUserExpectationMet,
      loadErrors: [detail],
    })
    const failedItems = checklist.items.filter((item) => item.blocking && !item.passed)
    const refusalReasons = [
      ...(!compassVerdict.allowed && compassVerdict.reason ? [compassVerdict.reason] : []),
      ...failedItems.map((item) => `[${item.id}] ${item.detail}`),
    ]
    return {
      checked: true,
      allowed: false,
      compassVerdict,
      checklist,
      failedItems,
      refusalReasons,
    }
  }
  const mergedOpenThreads =
    compass.openThreads.length > 0
      ? [...new Set([...compass.openThreads, ...collected.openThreads])]
      : collected.openThreads
  const checklist = evaluateCompletionChecklist({
    ...collected,
    openThreads: mergedOpenThreads,
  })
  const failedItems = checklist.items.filter((item) => item.blocking && !item.passed)
  const refusalReasons: string[] = []
  if (!compassVerdict.allowed && compassVerdict.reason) {
    refusalReasons.push(compassVerdict.reason)
  }
  for (const item of failedItems) {
    if (item.id === "threads_closed" && compass.openThreads.length > 0 && !compassVerdict.allowed) {
      continue
    }
    refusalReasons.push(`[${item.id}] ${item.detail}`)
  }
  return {
    checked: true,
    allowed: compassVerdict.allowed && checklist.allPassed,
    compassVerdict,
    checklist,
    failedItems,
    refusalReasons,
  }
}

interface ParsedSettleArcRequestParams {
  explicitChapter: number | undefined
  explicitVolume: number | undefined
  explicitArcLabel: string | undefined
  effectiveArcReview: boolean | undefined
  arcReviewNotes: string | undefined
  effectiveArcSummary: boolean | undefined
  arcSummaryText: string | undefined
  effectiveVolumeSummary: boolean | undefined
  volumeSummaryText: string | undefined
  bookCompleted: boolean | undefined
  explicitEndingAnswered: boolean | undefined
  explicitCharacterFatesClear: boolean | undefined
  explicitUserExpectationMet: boolean | undefined
}

function parseSettleArcRequestParams(
  params: Record<string, unknown>,
  toolName: string,
): ParsedSettleArcRequestParams {
  assertObjectParams(params, WORKFLOW_SETTLE_ARC_KEYS, toolName)

  const explicitChapter = readOptionalIntParam(params, "chapterNumber", 1, 100_000, toolName)
  const explicitVolume = readOptionalIntParam(params, "volumeNumber", 1, 1_000, toolName)
  const explicitArcLabel = readOptionalNonEmptyTextParam(params, "arcLabel", 200, true, toolName)
  const arcReviewParam = readOptionalBoolParam(params, "arcReview", toolName)
  const arcReviewNotes = readOptionalNonEmptyTextParam(params, "arcReviewNotes", 8_000, false, toolName)
  const arcSummaryText = readOptionalNonEmptyTextParam(params, "arcSummary", 20_000, false, toolName)
  const arcSummaryCompletedParam = readOptionalBoolParam(params, "arcSummaryCompleted", toolName)
  const volumeSummaryText = readOptionalNonEmptyTextParam(params, "volumeSummary", 20_000, false, toolName)
  const volumeSummaryCompletedParam = readOptionalBoolParam(params, "volumeSummaryCompleted", toolName)
  const bookCompleted = readOptionalBoolParam(params, "bookCompleted", toolName)
  const explicitEndingAnswered = readOptionalBoolParam(params, "endingAnswered", toolName)
  const explicitCharacterFatesClear = readOptionalBoolParam(params, "characterFatesClear", toolName)
  const explicitUserExpectationMet = readOptionalBoolParam(params, "userExpectationMet", toolName)

  if (arcReviewParam === false && arcReviewNotes !== undefined) {
    throw new Error(`${toolName}: arcReview=false 与 arcReviewNotes 不可同时传入`)
  }
  if (arcSummaryCompletedParam === false && arcSummaryText !== undefined) {
    throw new Error(`${toolName}: arcSummaryCompleted=false 与 arcSummary 不可同时传入`)
  }
  if (volumeSummaryCompletedParam === false && volumeSummaryText !== undefined) {
    throw new Error(`${toolName}: volumeSummaryCompleted=false 与 volumeSummary 不可同时传入`)
  }

  const effectiveArcReview = arcReviewParam ?? (arcReviewNotes !== undefined ? true : undefined)
  const effectiveArcSummary = arcSummaryCompletedParam ?? (arcSummaryText !== undefined ? true : undefined)
  const effectiveVolumeSummary =
    volumeSummaryCompletedParam ?? (volumeSummaryText !== undefined ? true : undefined)

  if (
    effectiveArcReview === undefined
    && effectiveArcSummary === undefined
    && effectiveVolumeSummary === undefined
    && bookCompleted === undefined
  ) {
    throw new Error(
      `${toolName}: 至少需提供 arcReview / arcReviewNotes / arcSummary / arcSummaryCompleted / volumeSummary / volumeSummaryCompleted / bookCompleted 之一`,
    )
  }

  return {
    explicitChapter,
    explicitVolume,
    explicitArcLabel,
    effectiveArcReview,
    arcReviewNotes,
    effectiveArcSummary,
    arcSummaryText,
    effectiveVolumeSummary,
    volumeSummaryText,
    bookCompleted,
    explicitEndingAnswered,
    explicitCharacterFatesClear,
    explicitUserExpectationMet,
  }
}

export async function runWorkflowSettleArc(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<WorkflowSettleArcDeps>,
): Promise<WorkflowSettleArcResult> {
  const toolName = "workflow.settle_arc"
  assertProjectPath(projectPath, toolName)

  const {
    explicitChapter,
    explicitVolume,
    explicitArcLabel,
    effectiveArcReview,
    arcReviewNotes,
    effectiveArcSummary,
    arcSummaryText,
    effectiveVolumeSummary,
    volumeSummaryText,
    bookCompleted,
    explicitEndingAnswered,
    explicitCharacterFatesClear,
    explicitUserExpectationMet,
  } = parseSettleArcRequestParams(params, toolName)

  const deps: WorkflowSettleArcDeps = {
    listChapters: depsOverrides?.listChapters ?? ((pp) => listScopeFiles(pp, "chapters")),
    loadOutlineModel: depsOverrides?.loadOutlineModel ?? loadOutlineModel,
    getChapterVolumes: depsOverrides?.getChapterVolumes ?? getChapterVolumes,
    loadSegmentSummaries: depsOverrides?.loadSegmentSummaries ?? loadSegmentSummariesStrict,
    saveSegmentSummaries: depsOverrides?.saveSegmentSummaries ?? saveSegmentSummariesChecked,
    recordArcSettlement: depsOverrides?.recordArcSettlement ?? recordArcSettlement,
    loadStoryCompass: depsOverrides?.loadStoryCompass ?? loadStoryCompass,
    collectCompletionChecklistInput:
      depsOverrides?.collectCompletionChecklistInput ?? collectCompletionChecklistInput,
    now: depsOverrides?.now ?? (() => new Date().toISOString()),
  }

  const { resolvedChapter, resolvedVolume, resolvedArcLabel } = await resolveArcBoundaryMeta(
    projectPath,
    explicitChapter,
    explicitVolume,
    explicitArcLabel,
    deps,
  )

  if (volumeSummaryText !== undefined && resolvedVolume === undefined) {
    throw new Error(`${toolName}: 写入 volumeSummary 时必须能解析或显式传入 volumeNumber`)
  }

  const hasSettlementFlags =
    effectiveArcReview !== undefined
    || effectiveArcSummary !== undefined
    || effectiveVolumeSummary !== undefined
  let settlementKey = "book:complete"
  if (resolvedChapter !== undefined) {
    settlementKey = `chapter:${resolvedChapter}`
  } else if (resolvedVolume !== undefined) {
    settlementKey = `v${resolvedVolume}`
  } else if (hasSettlementFlags) {
    throw new Error(`${toolName}: 记录弧末/卷末结算标志时必须提供 chapterNumber 或 volumeNumber`)
  }

  const recordedAt = deps.now()
  let completionGate: WorkflowSettleArcCompletionGate | undefined
  if (bookCompleted === true) {
    completionGate = await evaluateBookCompletionGate(
      projectPath,
      resolvedChapter,
      {
        endingAnswered: explicitEndingAnswered,
        characterFatesClear: explicitCharacterFatesClear,
        userExpectationMet: explicitUserExpectationMet,
      },
      deps,
    )
    if (!completionGate.allowed) {
      return {
        projectPath,
        settlementKey,
        chapterNumber: resolvedChapter ?? null,
        volumeNumber: resolvedVolume ?? null,
        arcLabel: resolvedArcLabel || null,
        recordedAt,
        updatedFields: {},
        segmentSummariesUpdated: false,
        statusJsonUpdated: false,
        arcSettlementCompleted: null,
        bookCompletedState: false,
        refused: true,
        completionGate,
        workflowHint: `完本结算被 StoryCompass / 完结清单门控拒绝：${completionGate.refusalReasons.join("；")}。请先收束未完结长线与伏笔并更新指南针后再提交 bookCompleted=true。`,
        meta: {
          llmCalls: 0,
          formalChaptersMutated: false,
        },
      }
    }
  }

  const segmentSummariesUpdated = await persistSettlementSummaries(
    projectPath,
    resolvedChapter,
    resolvedVolume,
    resolvedArcLabel,
    { arcSummaryText, volumeSummaryText, arcReviewNotes },
    deps,
  )

  const updatedStatus = await deps.recordArcSettlement({
    projectPath,
    settlementKey,
    ...(effectiveArcReview !== undefined ? { arcReview: effectiveArcReview } : {}),
    ...(effectiveArcSummary !== undefined ? { arcSummary: effectiveArcSummary } : {}),
    ...(effectiveVolumeSummary !== undefined ? { volumeSummary: effectiveVolumeSummary } : {}),
    ...(bookCompleted !== undefined ? { bookCompleted } : {}),
    now: recordedAt,
  })

  const updatedFields: WorkflowSettleArcResult["updatedFields"] = {
    ...(effectiveArcReview !== undefined ? { arcReview: effectiveArcReview } : {}),
    ...(effectiveArcSummary !== undefined ? { arcSummary: effectiveArcSummary } : {}),
    ...(effectiveVolumeSummary !== undefined ? { volumeSummary: effectiveVolumeSummary } : {}),
    ...(bookCompleted !== undefined ? { bookCompleted } : {}),
  }

  const workflowHint =
    bookCompleted === true
      ? `全书完本结算已通过完结门控并持久化至 status.json（settlementKey=${settlementKey}, book_completed=true），后续请调用 workflow.next 验证已进入完结终态。`
      : `弧/卷末结算已原子持久化至 .novel/status.json（settlementKey=${settlementKey}）${segmentSummariesUpdated ? "并已同步更新段摘要（.novel/segment-summaries.json）" : ""}。请重新调用 workflow.next 获取下一推进步骤。`

  return {
    projectPath,
    settlementKey,
    chapterNumber: resolvedChapter ?? null,
    volumeNumber: resolvedVolume ?? null,
    arcLabel: resolvedArcLabel || null,
    recordedAt,
    updatedFields,
    segmentSummariesUpdated,
    statusJsonUpdated: updatedStatus !== null,
    arcSettlementCompleted: updatedStatus?.arc_settlement_completed ?? null,
    bookCompletedState: updatedStatus?.book_completed ?? null,
    ...(completionGate ? { refused: false, completionGate } : {}),
    workflowHint,
    meta: {
      llmCalls: 0,
      formalChaptersMutated: false,
    },
  }
}
