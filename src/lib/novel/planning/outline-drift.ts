// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * outline-drift.ts — 大纲-正文实时双向漂移检测与弹性重锚引擎（Issue #116）。
 *
 * 零 LLM 确定性对照三大真源：
 *   1. 已提交正式章节（经 `discoverProjectChapterFiles`）与章节摘要（`loadChapterSummaries`）
 *   2. 结构化大纲侧车（`.novel/outline-model.json`）
 *   3. 滚动规划指南针（`.novel/story-compass.json`）
 *
 * 量化指标：
 *   - 章号偏移 `> 3` 章 100% 检出并升级为 `major_drift`；
 *   - 弹性重锚支持 `dryRun: true`（默认）预览 diff；重锚后大纲/蓝图/指南针卷界冲突归零。
 */

import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { loadChapterSummaries, type ChapterSummaryEntry } from "../chapter/chapter-summaries"
import { assertLeaseWritable } from "../control-plane/resource-leases"
import { withProjectLock } from "../novel-locks"
import { discoverProjectChapterFiles, type DiscoveredChapterFile } from "./chapter-dir-discovery"
import {
  flattenOutlineChapters,
  outlineChapterId,
  validateOutlineModel,
  type OutlineModel,
  type OutlineModelChapter,
  type OutlineModelVolume,
} from "./outline-model"
import {
  loadOutlineModel,
  outlineModelLockKey,
  saveOutlineModelUnlocked,
} from "./outline-model-store"
import { loadStoryCompass, saveStoryCompass, type StoryCompass } from "./story-compass"

const DEFAULT_DRIFT_THRESHOLD_CHAPTERS = 3
const DEFAULT_MAX_SHIFT_CHAPTERS = 15

export type OutlineDriftSeverity = "aligned" | "minor_drift" | "major_drift"

export interface AuditOutlineDriftOptions {
  fromChapter?: number
  toChapter?: number
  driftThresholdChapters?: number
}

export interface MilestoneAlignment {
  milestoneId: string
  volume: number
  plannedChapter: number
  actualChapter: number | null
  offsetChapters: number
  title: string
  status: "aligned" | "early" | "delayed" | "missed"
  matchScore: number
}

export interface UnplannedBranchItem {
  chapter: number
  summary: string
  reason: string
}

export interface MissedMilestoneItem {
  milestoneId: string
  volume: number
  plannedChapter: number
  title: string
  goal: string
  overdueByChapters: number
}

export type VolumeBoundaryConflictCode =
  | "volume_overlap"
  | "volume_gap"
  | "prose_exceeds_outline"
  | "compass_scale_mismatch"
  | "compass_volume_mismatch"

export interface VolumeBoundaryConflict {
  code: VolumeBoundaryConflictCode
  severity: "p0" | "p1"
  volume?: number
  message: string
  outlineRange?: [number, number]
  actualRange?: [number, number]
  compassScale?: string
}

export interface OutlineDriftReport {
  latestCommittedChapter: number
  committedChapterCount: number
  plannedChapterCount: number
  maxPlannedChapter: number
  driftThresholdChapters: number
  chapterOffsetDrift: number
  signedChapterOffset: number
  milestoneAlignments: MilestoneAlignment[]
  unplannedBranches: UnplannedBranchItem[]
  missedMilestones: MissedMilestoneItem[]
  volumeBoundaryConflicts: VolumeBoundaryConflict[]
  unresolvedOpenThreads: string[]
  severity: OutlineDriftSeverity
  recommendedActions: string[]
  zeroLlm: true
}

export interface CustomMilestoneOverride {
  milestoneId: string
  targetChapter: number
}

export interface ReanchorOutlineOptions {
  dryRun?: boolean
  maxShiftChapters?: number
  preserveVolumeBoundaries?: boolean
  customMilestoneOverrides?: CustomMilestoneOverride[]
  driftThresholdChapters?: number
  now?: string
  leaseHolder?: string
  leaseEtag?: string
}

export interface OutlineVolumeRangeSummary {
  volume: number
  title: string
  startChapter: number
  endChapter: number
  chapterCount: number
}

export interface OutlineReanchorChange {
  kind: "chapter_shifted" | "chapter_added" | "volume_rebounded" | "compass_updated"
  targetId: string
  from: string | number
  to: string | number
  reason: string
}

export interface OutlineReanchorDiffPreview {
  before: {
    volumes: OutlineVolumeRangeSummary[]
    maxPlannedChapter: number
    compassEstimatedScale: string
    volumeBoundaryConflictsBefore: number
  }
  after: {
    volumes: OutlineVolumeRangeSummary[]
    maxPlannedChapter: number
    compassEstimatedScale: string
    volumeBoundaryConflictsAfter: number
  }
  changes: OutlineReanchorChange[]
  volumeBoundaryConflictsAfter: number
}

export interface ReanchorOutlineResult {
  applied: boolean
  dryRun: boolean
  driftReportBefore: OutlineDriftReport
  diffPreview: OutlineReanchorDiffPreview
  updatedModel: OutlineModel | null
  updatedCompass: StoryCompass
  zeroLlm: true
}

export interface OutlineDriftDeps {
  discoverChapters?: (projectPath: string) => Promise<DiscoveredChapterFile[]>
  loadSummaries?: (projectPath: string) => Promise<{ entries: ChapterSummaryEntry[] }>
  loadOutline?: (projectPath: string) => Promise<{ model: OutlineModel | null; error?: string }>
  saveOutline?: (projectPath: string, model: OutlineModel) => Promise<void>
  loadCompass?: (projectPath: string) => Promise<StoryCompass>
  saveCompass?: (projectPath: string, compass: StoryCompass) => Promise<void>
  assertLease?: typeof assertLeaseWritable
}

const TOKEN_SPLIT_RE = /[\s，。！？、；：“”"'‘’（）()【】\[\]《》<>—…·:：,.!?/\\|-]+/
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g

function extractTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const normalized = text.trim().toLowerCase()
  if (!normalized) return tokens
  for (const part of normalized.split(TOKEN_SPLIT_RE)) {
    if (part.length >= 2) tokens.add(part)
  }
  CJK_RUN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = CJK_RUN_RE.exec(normalized)) !== null) {
    const seg = m[0]
    for (let i = 0; i <= seg.length - 2; i += 1) {
      tokens.add(seg.slice(i, i + 2))
    }
  }
  return tokens
}

function buildSummaryCorpus(entry: ChapterSummaryEntry): string {
  const parts = [
    entry.happened,
    entry.endingHook,
    ...entry.keyReveals,
    ...entry.stateChanges.map((sc) => `${sc.entity} ${sc.change}`),
  ]
  return parts.filter(Boolean).join(" ")
}

interface PrecomputedSummary {
  entry: ChapterSummaryEntry
  lowerCorpus: string
  tokens: Set<string>
}

interface PrecomputedMilestone {
  titleLower: string
  entitiesLower: string[]
  planTokens: Set<string>
}

function precomputeSummary(entry: ChapterSummaryEntry): PrecomputedSummary {
  const corpus = buildSummaryCorpus(entry)
  const trimmed = corpus.trim()
  return {
    entry,
    lowerCorpus: trimmed ? corpus.toLowerCase() : "",
    tokens: trimmed ? extractTokens(corpus) : new Set<string>(),
  }
}

function precomputeMilestone(milestone: OutlineModelChapter): PrecomputedMilestone {
  const title = milestone.title.trim()
  const planText = [milestone.title, milestone.prose.goal, ...milestone.prose.scenes].join(" ")
  return {
    titleLower: title.length >= 2 ? title.toLowerCase() : "",
    entitiesLower: milestone.entities
      .map((e) => e.trim())
      .filter((e) => e.length >= 2)
      .map((e) => e.toLowerCase()),
    planTokens: extractTokens(planText),
  }
}

function scoreMilestoneAgainstPrecomputedSummary(
  ms: PrecomputedMilestone,
  summary: PrecomputedSummary,
): number {
  if (!summary.lowerCorpus) return 0
  let score = 0

  if (ms.titleLower && summary.lowerCorpus.includes(ms.titleLower)) {
    score += 0.45
  }

  if (ms.entitiesLower.length > 0) {
    let matchedEntities = 0
    for (const ent of ms.entitiesLower) {
      if (summary.lowerCorpus.includes(ent)) matchedEntities += 1
    }
    score += 0.35 * (matchedEntities / ms.entitiesLower.length)
  }

  if (ms.planTokens.size > 0) {
    let overlap = 0
    for (const tok of ms.planTokens) {
      if (summary.tokens.has(tok)) overlap += 1
    }
    score += 0.35 * (overlap / Math.min(ms.planTokens.size, 24))
  }

  return Math.min(1, Math.round(score * 1000) / 1000)
}

function summarizeVolumeRanges(model: OutlineModel | null): OutlineVolumeRangeSummary[] {
  if (!model) return []
  return model.volumes
    .slice()
    .sort((a, b) => a.number - b.number)
    .map((vol) => {
      const nums = vol.chapters.map((c) => c.chapter).sort((a, b) => a - b)
      return {
        volume: vol.number,
        title: vol.title,
        startChapter: nums[0] ?? 0,
        endChapter: nums[nums.length - 1] ?? 0,
        chapterCount: nums.length,
      }
    })
}

function parseScaleChapterBounds(estimatedScale: string): [number, number] | null {
  const chPrefixRange = /Ch\.?\s*(\d+)\s*[-–—~至]\s*(\d+)/i.exec(estimatedScale)
  const chSuffixRange = /(?:约|第)?\s*(\d+)\s*[-–—~至]\s*(\d+)\s*章/.exec(estimatedScale)
  const matched = chPrefixRange ?? chSuffixRange
  if (matched) {
    const min = Number(matched[1])
    const max = Number(matched[2])
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return [min, max]
    }
  }
  const singleCh = /(?:预计|约|共|计划|全书|目标|总计)\s*(\d+)\s*章|(?:^|[^\d第\s])\s*(\d+)\s*章/.exec(estimatedScale)
  if (singleCh) {
    const max = Number(singleCh[1] ?? singleCh[2])
    if (Number.isFinite(max) && max >= 1) {
      return [1, max]
    }
  }
  return null
}

function parseScaleVolumeBounds(estimatedScale: string): [number, number] | null {
  const volRange = /(\d+)\s*[-–—~至]\s*(\d+)\s*卷/.exec(estimatedScale)
  if (volRange) {
    const min = Number(volRange[1])
    const max = Number(volRange[2])
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return [min, max]
    }
  }
  return null
}

function detectCompassBoundaryConflicts(
  ranges: readonly OutlineVolumeRangeSummary[],
  maxPlanned: number,
  compass: StoryCompass,
  latestCommittedChapter: number,
  driftThresholdChapters: number,
): VolumeBoundaryConflict[] {
  const conflicts: VolumeBoundaryConflict[] = []
  const scaleText = compass.estimatedScale.trim()
  if (scaleText) {
    const chBounds = parseScaleChapterBounds(scaleText)
    if (chBounds && latestCommittedChapter > chBounds[1]) {
      conflicts.push({
        code: "compass_scale_mismatch",
        severity: latestCommittedChapter - chBounds[1] > driftThresholdChapters ? "p0" : "p1",
        actualRange: [1, latestCommittedChapter],
        compassScale: scaleText,
        message: `story-compass 规模区间「${scaleText}」上限低于已提交正文第 ${latestCommittedChapter} 章`,
      })
    } else if (chBounds && maxPlanned > 0 && Math.abs(chBounds[1] - maxPlanned) > driftThresholdChapters) {
      conflicts.push({
        code: "compass_scale_mismatch",
        severity: "p1",
        outlineRange: [1, maxPlanned],
        compassScale: scaleText,
        message: `story-compass 规模「${scaleText}」与 outline-model 上限（第 ${maxPlanned} 章）偏差超 ${driftThresholdChapters} 章`,
      })
    }

    const volBounds = parseScaleVolumeBounds(scaleText)
    if (volBounds && ranges.length > volBounds[1]) {
      conflicts.push({
        code: "compass_volume_mismatch",
        severity: "p1",
        compassScale: scaleText,
        message: `story-compass 规划卷数「${scaleText}」少于 outline-model 实际卷数（${ranges.length} 卷）`,
      })
    }
  }

  if (compass.finalVolumeDeclared && compass.finalVolumeNumber !== undefined) {
    const maxVol = ranges.reduce((m, r) => Math.max(m, r.volume), 0)
    if (maxVol > compass.finalVolumeNumber) {
      conflicts.push({
        code: "compass_volume_mismatch",
        severity: "p0",
        volume: maxVol,
        message: `story-compass 已宣告第 ${compass.finalVolumeNumber} 卷为收官卷，但 outline-model 存在第 ${maxVol} 卷`,
      })
    }
  }
  return conflicts
}

export function detectVolumeBoundaryConflicts(
  model: OutlineModel | null,
  compass: StoryCompass,
  latestCommittedChapter: number,
  driftThresholdChapters: number,
): VolumeBoundaryConflict[] {
  const conflicts: VolumeBoundaryConflict[] = []
  const ranges = summarizeVolumeRanges(model)

  for (let i = 0; i < ranges.length - 1; i += 1) {
    const cur = ranges[i]
    const next = ranges[i + 1]
    if (cur.chapterCount === 0 || next.chapterCount === 0) continue
    if (cur.endChapter >= next.startChapter) {
      conflicts.push({
        code: "volume_overlap",
        severity: "p0",
        volume: next.volume,
        outlineRange: [cur.startChapter, cur.endChapter],
        actualRange: [next.startChapter, next.endChapter],
        message: `卷 ${cur.volume}（${cur.startChapter}-${cur.endChapter}）与卷 ${next.volume}（${next.startChapter}-${next.endChapter}）存在章号重叠`,
      })
    } else if (cur.endChapter + 1 < next.startChapter) {
      conflicts.push({
        code: "volume_gap",
        severity: "p1",
        volume: next.volume,
        outlineRange: [cur.endChapter, next.startChapter],
        message: `卷 ${cur.volume}（止于第 ${cur.endChapter} 章）与卷 ${next.volume}（始于第 ${next.startChapter} 章）之间存在空洞`,
      })
    }
  }

  const maxPlanned = ranges.reduce((max, r) => Math.max(max, r.endChapter), 0)
  if (model && maxPlanned > 0 && latestCommittedChapter > maxPlanned) {
    const overshoot = latestCommittedChapter - maxPlanned
    conflicts.push({
      code: "prose_exceeds_outline",
      severity: overshoot > driftThresholdChapters ? "p0" : "p1",
      outlineRange: [1, maxPlanned],
      actualRange: [1, latestCommittedChapter],
      message: `正文已提交至第 ${latestCommittedChapter} 章，超出 outline-model 规划上限（第 ${maxPlanned} 章）达 ${overshoot} 章`,
    })
  }

  conflicts.push(
    ...detectCompassBoundaryConflicts(
      ranges,
      maxPlanned,
      compass,
      latestCommittedChapter,
      driftThresholdChapters,
    ),
  )
  return conflicts
}

function alignMilestonesWithSummaries(
  milestones: readonly OutlineModelChapter[],
  summaries: readonly ChapterSummaryEntry[],
  latestCommittedChapter: number,
): {
  alignments: MilestoneAlignment[]
  missed: MissedMilestoneItem[]
  matchedSummaryChapters: Set<number>
} {
  // 预计算每章摘要语料与词元集合，将 O(M*N) 分词收敛为 O(M+N)（Issue #150）
  const precomputedSummaries = summaries.map(precomputeSummary)
  const summaryByChapter = new Map<number, PrecomputedSummary>()
  for (const ps of precomputedSummaries) {
    summaryByChapter.set(ps.entry.chapter, ps)
  }

  const alignments: MilestoneAlignment[] = []
  const missed: MissedMilestoneItem[] = []
  const matchedSummaryChapters = new Set<number>()

  for (const ms of milestones) {
    const preMs = precomputeMilestone(ms)
    const sameEntry = summaryByChapter.get(ms.chapter)
    const sameScore = sameEntry ? scoreMilestoneAgainstPrecomputedSummary(preMs, sameEntry) : 0
    let bestChapter: number | null = sameScore >= 0.25 ? ms.chapter : null
    let bestScore = sameScore

    for (const preSummary of precomputedSummaries) {
      const s = scoreMilestoneAgainstPrecomputedSummary(preMs, preSummary)
      const beatsSame =
        preSummary.entry.chapter === ms.chapter ? s >= 0.25 : s >= 0.3 && s >= sameScore + 0.12
      if (beatsSame && s > bestScore) {
        bestScore = s
        bestChapter = preSummary.entry.chapter
      }
    }

    if (bestChapter !== null) {
      matchedSummaryChapters.add(bestChapter)
      const offset = bestChapter - ms.chapter
      const status = offset === 0 ? "aligned" : offset < 0 ? "early" : "delayed"
      alignments.push({
        milestoneId: ms.id,
        volume: ms.volume,
        plannedChapter: ms.chapter,
        actualChapter: bestChapter,
        offsetChapters: offset,
        title: ms.title,
        status,
        matchScore: bestScore,
      })
    } else if (ms.chapter <= latestCommittedChapter) {
      missed.push({
        milestoneId: ms.id,
        volume: ms.volume,
        plannedChapter: ms.chapter,
        title: ms.title,
        goal: ms.prose.goal,
        overdueByChapters: latestCommittedChapter - ms.chapter,
      })
      alignments.push({
        milestoneId: ms.id,
        volume: ms.volume,
        plannedChapter: ms.chapter,
        actualChapter: null,
        offsetChapters: latestCommittedChapter - ms.chapter,
        title: ms.title,
        status: "missed",
        matchScore: bestScore,
      })
    } else {
      alignments.push({
        milestoneId: ms.id,
        volume: ms.volume,
        plannedChapter: ms.chapter,
        actualChapter: null,
        offsetChapters: 0,
        title: ms.title,
        status: "aligned",
        matchScore: 0,
      })
    }
  }

  return { alignments, missed, matchedSummaryChapters }
}

function buildRecommendedActions(
  severity: OutlineDriftSeverity,
  chapterOffsetDrift: number,
  threshold: number,
  conflicts: readonly VolumeBoundaryConflict[],
  missed: readonly MissedMilestoneItem[],
  unplanned: readonly UnplannedBranchItem[],
): string[] {
  const actions: string[] = []
  if (chapterOffsetDrift > threshold) {
    actions.push(
      `运行 planning.reanchor_outline(dryRun=true) 预览重锚方案，消化当前 ${chapterOffsetDrift} 章偏移`,
    )
  }
  if (conflicts.length > 0) {
    actions.push(`修复 ${conflicts.length} 项大纲/指南针卷界冲突，使三源章号范围重新对齐`)
  }
  if (missed.length > 0) {
    const names = missed.slice(0, 3).map((m) => `${m.milestoneId}(${m.title})`).join("、")
    actions.push(`补回收或重排 ${missed.length} 个逾期未触发里程碑：${names}`)
  }
  if (unplanned.length > 0) {
    actions.push(`将 ${unplanned.length} 章计划外支线纳入大纲或裁剪过渡篇幅`)
  }
  if (actions.length === 0 && severity === "aligned") {
    actions.push("大纲、正文与指南针保持对齐，无需重锚")
  }
  return actions
}

function collectUnplannedBranches(
  scopedSummaries: readonly ChapterSummaryEntry[],
  matchedSummaryChapters: ReadonlySet<number>,
  plannedChapterSet: ReadonlySet<number>,
  maxPlannedChapter: number,
): UnplannedBranchItem[] {
  const branches: UnplannedBranchItem[] = []
  for (const s of scopedSummaries) {
    if (matchedSummaryChapters.has(s.chapter)) continue
    if (maxPlannedChapter > 0 && s.chapter > maxPlannedChapter) {
      branches.push({
        chapter: s.chapter,
        summary: s.happened.slice(0, 120),
        reason: `章号超出大纲规划上限（第 ${maxPlannedChapter} 章）`,
      })
    } else if (!plannedChapterSet.has(s.chapter) && s.happened.trim().length > 0) {
      branches.push({
        chapter: s.chapter,
        summary: s.happened.slice(0, 120),
        reason: "正文摘要未匹配到任何已规划大纲里程碑",
      })
    }
  }
  return branches
}

function computeDriftOffsetsAndSeverity(
  alignments: readonly MilestoneAlignment[],
  latestCommittedChapter: number,
  maxPlannedChapter: number,
  threshold: number,
  conflicts: readonly VolumeBoundaryConflict[],
  missed: readonly MissedMilestoneItem[],
  unplanned: readonly UnplannedBranchItem[],
): { chapterOffsetDrift: number; signedChapterOffset: number; severity: OutlineDriftSeverity } {
  let maxMilestoneAbsOffset = 0
  let signedSum = 0
  let signedCount = 0
  for (const al of alignments) {
    if (al.actualChapter === null) continue
    maxMilestoneAbsOffset = Math.max(maxMilestoneAbsOffset, Math.abs(al.offsetChapters))
    signedSum += al.offsetChapters
    signedCount += 1
  }
  const tailOvershoot =
    maxPlannedChapter > 0 ? Math.max(0, latestCommittedChapter - maxPlannedChapter) : 0
  const chapterOffsetDrift = Math.max(maxMilestoneAbsOffset, tailOvershoot)
  const signedChapterOffset = signedCount > 0 ? Math.round(signedSum / signedCount) : tailOvershoot

  const hasP0Conflict = conflicts.some((c) => c.severity === "p0")
  if (chapterOffsetDrift > threshold || hasP0Conflict || missed.length >= 2) {
    return { chapterOffsetDrift, signedChapterOffset, severity: "major_drift" }
  }
  const hasMinor =
    chapterOffsetDrift > 0 || conflicts.length > 0 || missed.length > 0 || unplanned.length > 0
  return {
    chapterOffsetDrift,
    signedChapterOffset,
    severity: hasMinor ? "minor_drift" : "aligned",
  }
}

/**
 * 纯函数核心：根据已加载的章节清单、章节摘要、结构化大纲与指南针生成漂移审计报告。
 */
export function evaluateOutlineDrift(params: {
  committedChapters: readonly number[]
  summaries: readonly ChapterSummaryEntry[]
  model: OutlineModel | null
  compass: StoryCompass
  options?: AuditOutlineDriftOptions
}): OutlineDriftReport {
  const opts = params.options ?? {}
  const threshold =
    typeof opts.driftThresholdChapters === "number" && opts.driftThresholdChapters >= 0
      ? Math.trunc(opts.driftThresholdChapters)
      : DEFAULT_DRIFT_THRESHOLD_CHAPTERS

  const uniqueCommitted = [...new Set(params.committedChapters.filter((n) => n >= 1))]
  const summaryNums = params.summaries.map((s) => s.chapter).filter((n) => n >= 1)
  const allCommitted = [...new Set([...uniqueCommitted, ...summaryNums])].sort((a, b) => a - b)
  const latestCommittedChapter = allCommitted[allCommitted.length - 1] ?? 0

  const allPlanned = params.model ? flattenOutlineChapters(params.model) : []
  const maxPlannedChapter = allPlanned.reduce((m, c) => Math.max(m, c.chapter), 0)

  const fromCh = opts.fromChapter ?? 1
  const toCh = opts.toChapter ?? Number.MAX_SAFE_INTEGER
  const scopedPlanned = allPlanned.filter((c) => c.chapter >= fromCh && c.chapter <= toCh)
  const scopedSummaries = params.summaries.filter((s) => s.chapter >= fromCh && s.chapter <= toCh)

  const { alignments, missed, matchedSummaryChapters } = alignMilestonesWithSummaries(
    scopedPlanned,
    scopedSummaries,
    latestCommittedChapter,
  )

  const plannedChapterSet = new Set(allPlanned.map((c) => c.chapter))
  const unplannedBranches = collectUnplannedBranches(
    scopedSummaries,
    matchedSummaryChapters,
    plannedChapterSet,
    maxPlannedChapter,
  )

  const volumeBoundaryConflicts = detectVolumeBoundaryConflicts(
    params.model,
    params.compass,
    latestCommittedChapter,
    threshold,
  )

  const { chapterOffsetDrift, signedChapterOffset, severity } = computeDriftOffsetsAndSeverity(
    alignments,
    latestCommittedChapter,
    maxPlannedChapter,
    threshold,
    volumeBoundaryConflicts,
    missed,
    unplannedBranches,
  )

  return {
    latestCommittedChapter,
    committedChapterCount: allCommitted.length,
    plannedChapterCount: allPlanned.length,
    maxPlannedChapter,
    driftThresholdChapters: threshold,
    chapterOffsetDrift,
    signedChapterOffset,
    milestoneAlignments: alignments,
    unplannedBranches,
    missedMilestones: missed,
    volumeBoundaryConflicts,
    unresolvedOpenThreads: [...params.compass.openThreads],
    severity,
    recommendedActions: buildRecommendedActions(
      severity,
      chapterOffsetDrift,
      threshold,
      volumeBoundaryConflicts,
      missed,
      unplannedBranches,
    ),
    zeroLlm: true,
  }
}

function defaultDeps(): Required<OutlineDriftDeps> {
  return {
    discoverChapters: (pp) => discoverProjectChapterFiles(pp, "outline-drift"),
    loadSummaries: (pp) => loadChapterSummaries(pp),
    loadOutline: (pp) => loadOutlineModel(pp),
    saveOutline: async (pp, model) => {
      await saveOutlineModelUnlocked(pp, model)
    },
    loadCompass: (pp) => loadStoryCompass(pp),
    saveCompass: (pp, compass) => saveStoryCompass(pp, compass),
    assertLease: assertLeaseWritable,
  }
}

async function loadSummariesStrict(
  loadSummariesFn: (projectPath: string) => Promise<{ entries: ChapterSummaryEntry[] }>,
  projectPath: string,
  contextLabel: string,
): Promise<{ entries: ChapterSummaryEntry[] }> {
  try {
    return await loadSummariesFn(projectPath)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { entries: [] as ChapterSummaryEntry[] }
    }
    const detail = toErrorMessage(err)
    logger.warn("outline-drift", `loadChapterSummaries failed during ${contextLabel} (fail-closed)`, {
      projectPath,
      error: detail,
    })
    throw new Error(
      `outline-drift: 读取章节摘要失败（fail-closed，仅缺失文件允许降级为空）：${detail}`,
    )
  }
}

export async function auditOutlineDrift(
  projectPath: string,
  options: AuditOutlineDriftOptions = {},
  deps: OutlineDriftDeps = {},
): Promise<OutlineDriftReport> {
  const io = { ...defaultDeps(), ...deps }
  const [files, summariesStore, outlineRes, compass] = await Promise.all([
    io.discoverChapters(projectPath),
    loadSummariesStrict(io.loadSummaries, projectPath, "audit"),
    io.loadOutline(projectPath),
    io.loadCompass(projectPath),
  ])

  if (outlineRes.error) {
    throw new Error(`outline-drift: 读取 .novel/outline-model.json 失败（fail-closed）：${outlineRes.error}`)
  }

  const committedChapters = files
    .map((f) => f.byName)
    .filter((n): n is number => typeof n === "number" && n >= 1)

  return evaluateOutlineDrift({
    committedChapters,
    summaries: summariesStore.entries,
    model: outlineRes.model,
    compass,
    options,
  })
}

function cloneOutlineModel(model: OutlineModel, now: string): OutlineModel {
  return {
    schemaVersion: model.schemaVersion,
    updatedAt: now,
    volumes: model.volumes
      .slice()
      .sort((a, b) => a.number - b.number)
      .map((vol) => ({
        ...vol,
        chapters: vol.chapters
          .slice()
          .sort((a, b) => a.chapter - b.chapter)
          .map((ch) => ({
            ...ch,
            entities: [...ch.entities],
            constraints: [...ch.constraints],
            foreshadow: { plant: [...ch.foreshadow.plant], payoff: [...ch.foreshadow.payoff] },
            prose: { ...ch.prose, scenes: [...ch.prose.scenes] },
          })),
      })),
  }
}

function createContinuationChapter(
  volume: number,
  chapter: number,
  now: string,
): OutlineModelChapter {
  return {
    id: outlineChapterId(volume, chapter),
    volume,
    chapter,
    title: `第${chapter}章（弹性重锚补齐）`,
    pov: "",
    arc: "reanchored-continuation",
    entities: [],
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    prose: {
      goal: `弹性重锚对齐已提交正文第 ${chapter} 章`,
      scenes: [],
      emotion: "",
    },
    updatedAt: now,
  }
}

function buildMilestoneOverrideMap(
  overrides: readonly CustomMilestoneOverride[] | undefined,
): Map<string, number> {
  const map = new Map<string, number>()
  for (const ov of overrides ?? []) {
    if (ov.milestoneId.trim() && Number.isInteger(ov.targetChapter) && ov.targetChapter >= 1) {
      map.set(ov.milestoneId.trim(), ov.targetChapter)
    }
  }
  return map
}

function applyInitialMilestoneShifts(
  nextModel: OutlineModel,
  overrideMap: ReadonlyMap<string, number>,
  autoShift: number,
  latestCommittedChapter: number,
  changes: OutlineReanchorChange[],
): void {
  for (const vol of nextModel.volumes) {
    for (const ch of vol.chapters) {
      const override = overrideMap.get(ch.id)
      if (override !== undefined && override !== ch.chapter) {
        changes.push({
          kind: "chapter_shifted",
          targetId: ch.id,
          from: ch.chapter,
          to: override,
          reason: "应用 customMilestoneOverrides 显式重锚",
        })
        ch.chapter = override
        continue
      }
      if (autoShift === 0 || ch.chapter <= latestCommittedChapter) continue
      const shifted = Math.max(1, ch.chapter + autoShift)
      if (shifted !== ch.chapter) {
        changes.push({
          kind: "chapter_shifted",
          targetId: ch.id,
          from: ch.chapter,
          to: shifted,
          reason: `按漂移偏移量 ${autoShift > 0 ? `+${autoShift}` : autoShift} 章弹性重锚`,
        })
        ch.chapter = shifted
      }
    }
  }
}

function normalizeVolumeBoundariesContiguously(
  nextModel: OutlineModel,
  preserveBounds: boolean,
  now: string,
  changes: OutlineReanchorChange[],
): number {
  let prevVolumeEnd = 0
  for (let volIdx = 0; volIdx < nextModel.volumes.length; volIdx += 1) {
    const vol = nextModel.volumes[volIdx]
    if (vol.chapters.length === 0) continue
    vol.chapters.sort((a, b) => a.chapter - b.chapter)
    const originalFirst = vol.chapters[0].chapter

    if (volIdx > 0) {
      const desiredStart = prevVolumeEnd + 1
      const delta = desiredStart - originalFirst
      if (delta !== 0) {
        for (const ch of vol.chapters) ch.chapter = Math.max(1, ch.chapter + delta)
        changes.push({
          kind: "volume_rebounded",
          targetId: `volume:${vol.number}`,
          from: originalFirst,
          to: desiredStart,
          reason: `消除卷 ${vol.number} 边界重叠/空洞，起始章对齐至第 ${desiredStart} 章`,
        })
      }
    }

    let minAllowed = volIdx === 0 ? Math.max(1, vol.chapters[0].chapter) : prevVolumeEnd + 1
    for (const ch of vol.chapters) {
      const target = preserveBounds ? Math.max(ch.chapter, minAllowed) : minAllowed
      if (ch.chapter !== target) {
        changes.push({
          kind: "volume_rebounded",
          targetId: ch.id,
          from: ch.chapter,
          to: target,
          reason: `卷 ${vol.number} 章节号单调重锚至第 ${target} 章`,
        })
        ch.chapter = target
      }
      ch.volume = vol.number
      ch.id = outlineChapterId(vol.number, ch.chapter)
      ch.updatedAt = now
      minAllowed = ch.chapter + 1
    }
    prevVolumeEnd = vol.chapters[vol.chapters.length - 1].chapter
  }
  return prevVolumeEnd
}

function reanchorOutlineModelData(
  model: OutlineModel,
  drift: OutlineDriftReport,
  options: ReanchorOutlineOptions,
  now: string,
): { model: OutlineModel; changes: OutlineReanchorChange[] } {
  const maxShift =
    typeof options.maxShiftChapters === "number" && options.maxShiftChapters >= 0
      ? Math.trunc(options.maxShiftChapters)
      : DEFAULT_MAX_SHIFT_CHAPTERS
  const overrideMap = buildMilestoneOverrideMap(options.customMilestoneOverrides)
  const autoShift = Math.max(-maxShift, Math.min(maxShift, drift.signedChapterOffset))
  const nextModel = cloneOutlineModel(model, now)
  const changes: OutlineReanchorChange[] = []

  applyInitialMilestoneShifts(
    nextModel,
    overrideMap,
    autoShift,
    drift.latestCommittedChapter,
    changes,
  )

  const currentMax = normalizeVolumeBoundariesContiguously(
    nextModel,
    options.preserveVolumeBoundaries !== false,
    now,
    changes,
  )

  if (drift.latestCommittedChapter > currentMax && nextModel.volumes.length > 0) {
    const lastVol: OutlineModelVolume = nextModel.volumes[nextModel.volumes.length - 1]
    for (let chNum = currentMax + 1; chNum <= drift.latestCommittedChapter; chNum += 1) {
      const added = createContinuationChapter(lastVol.number, chNum, now)
      lastVol.chapters.push(added)
      changes.push({
        kind: "chapter_added",
        targetId: added.id,
        from: currentMax,
        to: chNum,
        reason: `补齐正文已提交第 ${chNum} 章大纲锚点`,
      })
    }
  }

  return { model: nextModel, changes }
}

function reanchorStoryCompassData(
  compass: StoryCompass,
  updatedModel: OutlineModel | null,
  latestCommittedChapter: number,
  changes: OutlineReanchorChange[],
  now: string,
): StoryCompass {
  const ranges = summarizeVolumeRanges(updatedModel)
  const maxPlanned = ranges.reduce((m, r) => Math.max(m, r.endChapter), 0)
  const maxVol = ranges.reduce((m, r) => Math.max(m, r.volume), 0)
  const effectiveMaxChapter = Math.max(maxPlanned, latestCommittedChapter)

  const nextCompass: StoryCompass = {
    ...compass,
    openThreads: [...compass.openThreads],
    lastUpdated: now,
  }

  if (effectiveMaxChapter > 0 && compass.estimatedScale.trim()) {
    const chBounds = parseScaleChapterBounds(compass.estimatedScale)
    const volBounds = parseScaleVolumeBounds(compass.estimatedScale)
    const needsChapterUpdate =
      chBounds !== null &&
      (latestCommittedChapter > chBounds[1] ||
        (maxPlanned > 0 && Math.abs(chBounds[1] - maxPlanned) > DEFAULT_DRIFT_THRESHOLD_CHAPTERS))
    const needsVolumeUpdate = volBounds !== null && maxVol > volBounds[1]

    if (needsChapterUpdate || needsVolumeUpdate) {
      const targetScale =
        maxVol > 0
          ? `预计 ${maxVol}-${Math.max(maxVol, volBounds?.[1] ?? maxVol)} 卷（约 1-${effectiveMaxChapter} 章）`
          : `约 1-${effectiveMaxChapter} 章`
      changes.push({
        kind: "compass_updated",
        targetId: "story-compass.estimatedScale",
        from: compass.estimatedScale,
        to: targetScale,
        reason: "同步 story-compass 规模区间以对齐重锚后的大纲与正文",
      })
      nextCompass.estimatedScale = targetScale
    }
  }

  if (
    nextCompass.finalVolumeDeclared &&
    nextCompass.finalVolumeNumber !== undefined &&
    maxVol > nextCompass.finalVolumeNumber
  ) {
    changes.push({
      kind: "compass_updated",
      targetId: "story-compass.finalVolumeNumber",
      from: nextCompass.finalVolumeNumber,
      to: maxVol,
      reason: "顺延收官卷号以消除与 outline-model 的卷界冲突",
    })
    nextCompass.finalVolumeNumber = maxVol
  }

  return nextCompass
}

async function persistReanchoredPairAtomic(
  projectPath: string,
  originalModel: OutlineModel | null,
  updatedModel: OutlineModel | null,
  updatedCompass: StoryCompass,
  io: Required<OutlineDriftDeps>,
): Promise<void> {
  if (updatedModel) {
    await io.saveOutline(projectPath, updatedModel)
  }
  try {
    await io.saveCompass(projectPath, updatedCompass)
  } catch (compassErr) {
    if (updatedModel && originalModel) {
      try {
        await io.saveOutline(projectPath, originalModel)
      } catch (rollbackErr) {
        logger.warn("outline-drift", "Failed to rollback outline-model.json after saveCompass failure", {
          projectPath,
          error: toErrorMessage(rollbackErr),
        })
      }
    }
    throw new Error(
      `outline-drift: 写入 story-compass.json 失败，已回滚 outline-model.json：${toErrorMessage(compassErr)}`,
    )
  }
}

async function executeReanchorOutlineCore(
  projectPath: string,
  options: ReanchorOutlineOptions,
  io: Required<OutlineDriftDeps>,
  dryRun: boolean,
  now: string,
  threshold: number,
): Promise<ReanchorOutlineResult> {
  if (!dryRun) {
    const leaseHolder = options.leaseHolder?.trim() || undefined
    const leaseEtag = options.leaseEtag?.trim() || undefined
    const leaseCheck = await io.assertLease(projectPath, {
      resource: "planning",
      ...(leaseHolder ? { holder: leaseHolder } : {}),
      ...(leaseEtag ? { etag: leaseEtag } : {}),
    })
    if (!leaseCheck.ok) {
      throw new Error(
        `LEASE_CONFLICT: 规划资源 ${leaseCheck.resource} 已被 ${leaseCheck.activeLease.holder} 持有（expiresAt=${leaseCheck.activeLease.expiresAt}），请先获取或释放租约`,
      )
    }
  }

  const [files, summariesStore, outlineRes, compass] = await Promise.all([
    io.discoverChapters(projectPath),
    loadSummariesStrict(io.loadSummaries, projectPath, "reanchor"),
    io.loadOutline(projectPath),
    io.loadCompass(projectPath),
  ])

  if (outlineRes.error) {
    throw new Error(`outline-drift: 读取 .novel/outline-model.json 失败（fail-closed）：${outlineRes.error}`)
  }

  const committedChapters = files
    .map((f) => f.byName)
    .filter((n): n is number => typeof n === "number" && n >= 1)

  const driftBefore = evaluateOutlineDrift({
    committedChapters,
    summaries: summariesStore.entries,
    model: outlineRes.model,
    compass,
    options: { driftThresholdChapters: threshold },
  })

  const beforeVolumes = summarizeVolumeRanges(outlineRes.model)
  const changes: OutlineReanchorChange[] = []
  let updatedModel: OutlineModel | null = null

  if (outlineRes.model) {
    const reanchored = reanchorOutlineModelData(outlineRes.model, driftBefore, options, now)
    updatedModel = reanchored.model
    changes.push(...reanchored.changes)
    const validation = validateOutlineModel(updatedModel)
    if (!validation.ok) {
      throw new Error(`弹性重锚产物未通过大纲校验：${validation.issues.join("；")}`)
    }
  }

  const updatedCompass = reanchorStoryCompassData(
    compass,
    updatedModel,
    driftBefore.latestCommittedChapter,
    changes,
    now,
  )

  const afterConflicts = detectVolumeBoundaryConflicts(
    updatedModel,
    updatedCompass,
    driftBefore.latestCommittedChapter,
    threshold,
  )
  const afterVolumes = summarizeVolumeRanges(updatedModel)
  const afterMaxPlanned = afterVolumes.reduce((m, r) => Math.max(m, r.endChapter), 0)

  const diffPreview: OutlineReanchorDiffPreview = {
    before: {
      volumes: beforeVolumes,
      maxPlannedChapter: driftBefore.maxPlannedChapter,
      compassEstimatedScale: compass.estimatedScale,
      volumeBoundaryConflictsBefore: driftBefore.volumeBoundaryConflicts.length,
    },
    after: {
      volumes: afterVolumes,
      maxPlannedChapter: afterMaxPlanned,
      compassEstimatedScale: updatedCompass.estimatedScale,
      volumeBoundaryConflictsAfter: afterConflicts.length,
    },
    changes,
    volumeBoundaryConflictsAfter: afterConflicts.length,
  }

  if (!dryRun) {
    await persistReanchoredPairAtomic(
      projectPath,
      outlineRes.model,
      updatedModel,
      updatedCompass,
      io,
    )
  }

  return {
    applied: !dryRun,
    dryRun,
    driftReportBefore: driftBefore,
    diffPreview,
    updatedModel,
    updatedCompass,
    zeroLlm: true,
  }
}

/**
 * 计算并（在 `dryRun: false` 时）在统一项目锁内原子落盘大纲与指南针的弹性重锚方案；
 * 若第二文件 `story-compass.json` 写失败，自动回滚 `outline-model.json` 旧快照。
 */
export async function reanchorOutline(
  projectPath: string,
  options: ReanchorOutlineOptions = {},
  deps: OutlineDriftDeps = {},
): Promise<ReanchorOutlineResult> {
  const dryRun = options.dryRun !== false
  const now = options.now ?? new Date().toISOString()
  const threshold =
    typeof options.driftThresholdChapters === "number" && options.driftThresholdChapters >= 0
      ? Math.trunc(options.driftThresholdChapters)
      : DEFAULT_DRIFT_THRESHOLD_CHAPTERS

  const io = { ...defaultDeps(), ...deps }
  if (dryRun) {
    return executeReanchorOutlineCore(projectPath, options, io, true, now, threshold)
  }
  return withProjectLock(outlineModelLockKey(projectPath), () =>
    executeReanchorOutlineCore(projectPath, options, io, false, now, threshold),
  )
}
