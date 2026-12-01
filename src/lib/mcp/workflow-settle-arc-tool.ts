// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * workflow-settle-arc-tool.ts — `workflow.settle_arc` 零 LLM 弧末/卷末结算工具实现。
 *
 * 原子持久化弧审阅/弧摘要/卷摘要/完本标记至 `.novel/status.json` 与 `.novel/segment-summaries.json`，
 * 绝不修改正式章节。
 */

import {
  getChapterVolumes,
  listScopeFiles,
  loadOutlineModel,
  loadSegmentSummaries,
  recordArcSettlement,
  saveSegmentSummariesChecked,
  withProjectLock,
  type NovelSessionStatus,
  type OutlineModelLoadResult,
  type SegmentSummaries,
  type VolumeMeta,
} from "@/lib/novel"
import { normalizePath } from "@/lib/path-utils"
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
])

export interface WorkflowSettleArcDeps {
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  loadOutlineModel: (projectPath: string) => Promise<OutlineModelLoadResult>
  getChapterVolumes: (projectPath: string, chapterNumber: number) => Promise<VolumeMeta[]>
  loadSegmentSummaries: (projectPath: string) => Promise<SegmentSummaries>
  saveSegmentSummaries: (projectPath: string, data: SegmentSummaries) => Promise<boolean | void>
  recordArcSettlement: typeof recordArcSettlement
  now: () => string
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
  workflowHint: string
  meta: {
    llmCalls: 0
    formalChaptersMutated: false
  }
}

export async function runWorkflowSettleArc(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<WorkflowSettleArcDeps>,
): Promise<WorkflowSettleArcResult> {
  const toolName = "workflow.settle_arc"
  assertProjectPath(projectPath, toolName)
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

  const deps: WorkflowSettleArcDeps = {
    listChapters: depsOverrides?.listChapters ?? ((pp) => listScopeFiles(pp, "chapters")),
    loadOutlineModel: depsOverrides?.loadOutlineModel ?? loadOutlineModel,
    getChapterVolumes: depsOverrides?.getChapterVolumes ?? getChapterVolumes,
    loadSegmentSummaries: depsOverrides?.loadSegmentSummaries ?? loadSegmentSummaries,
    saveSegmentSummaries: depsOverrides?.saveSegmentSummaries ?? saveSegmentSummariesChecked,
    recordArcSettlement: depsOverrides?.recordArcSettlement ?? recordArcSettlement,
    now: depsOverrides?.now ?? (() => new Date().toISOString()),
  }

  let resolvedChapter = explicitChapter
  if (resolvedChapter === undefined) {
    const chapters = await deps.listChapters(projectPath).catch(() => [] as Array<{ name: string; path: string }>)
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
  if (resolvedVolume === undefined || resolvedArcLabel === "") {
    const outlineLoad = await deps
      .loadOutlineModel(projectPath)
      .catch(() => ({ model: null, migratedFrom: null } as OutlineModelLoadResult))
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
      const metas = await deps.getChapterVolumes(projectPath, resolvedChapter).catch(() => [] as VolumeMeta[])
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

  let segmentSummariesUpdated = false
  if (arcSummaryText !== undefined || volumeSummaryText !== undefined || arcReviewNotes !== undefined) {
    await withProjectLock(`segment-summaries:${normalizePath(projectPath)}`, async () => {
      const existingSummaries = await deps.loadSegmentSummaries(projectPath).catch(() => ({} as SegmentSummaries))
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
        segmentSummariesUpdated = saved !== false
      }
    })
  }

  const recordedAt = deps.now()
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
      ? `全书完本结算已持久化至 status.json（settlementKey=${settlementKey}, book_completed=true），后续请调用 workflow.next 验证已进入完结终态。`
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
    workflowHint,
    meta: {
      llmCalls: 0,
      formalChaptersMutated: false,
    },
  }
}
