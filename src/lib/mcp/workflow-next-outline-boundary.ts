// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * workflow-next-outline-boundary.ts — `workflow.next` 滚动大纲、卷章边界与弧末结算状态检测。
 */

import { parseChineseInteger } from "@/lib/novel/chapter"
import type { SegmentSummaries } from "@/lib/novel/context"
import type { ArcBoundary, NovelSessionStatus } from "@/lib/novel/control-plane"
import {
  checkFinaleAutoComplete,
  type OutlineModel,
  type StoryCompass,
  type VolumeMeta,
} from "@/lib/novel/director"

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
  outlineHorizonChapter?: number
  volumePlannedEndChapter?: number
  rollingOutlineTail: boolean
}

const CHAPTER_RANGE_NUM_PATTERN = "(?:\\d+|[零〇一二三四五六七八九十百千万亿萬億两]+)"
const CHAPTER_RANGE_SEP_PATTERN = "\\s*(?:[-~～–—至到]|--)\\s*"
const VOLUME_CHAPTER_RANGE_RE = new RegExp(
  [
    // 1) 左侧带 Ch./Chapter：Ch.1-Ch.30 / Ch.1-30 / Ch.1-第30章 / Ch.12-第二十章
    `(?:ch(?:apter)?\\.?\\s*(${CHAPTER_RANGE_NUM_PATTERN})${CHAPTER_RANGE_SEP_PATTERN}(?:ch(?:apter)?\\.?\\s*|第\\s*)?(${CHAPTER_RANGE_NUM_PATTERN})(?:\\s*[章节回])?)`,
    // 2) 左侧带 第...章/节/回：第89章–Ch.95 / 第89章–第95章 / 第89章-95章 / 第十二章-第二十章
    `(?:第\\s*(${CHAPTER_RANGE_NUM_PATTERN})\\s*[章节回]${CHAPTER_RANGE_SEP_PATTERN}(?:ch(?:apter)?\\.?\\s*|第\\s*)?(${CHAPTER_RANGE_NUM_PATTERN})(?:\\s*[章节回])?)`,
    // 3) 左侧带 第（无章字），右侧必带 Ch./Chapter 或 章/节/回：第1-30章 / 第十二-二十章 / 第89-Ch.95
    `(?:第\\s*(${CHAPTER_RANGE_NUM_PATTERN})${CHAPTER_RANGE_SEP_PATTERN}(?:ch(?:apter)?\\.?\\s*(${CHAPTER_RANGE_NUM_PATTERN})|(?:第\\s*)?(${CHAPTER_RANGE_NUM_PATTERN})\\s*[章节回]))`,
    // 4) 左侧裸数+章/节/回：89章-95章 / 89章-Ch.95
    `(?:(${CHAPTER_RANGE_NUM_PATTERN})\\s*[章节回]${CHAPTER_RANGE_SEP_PATTERN}(?:ch(?:apter)?\\.?\\s*|第\\s*)?(${CHAPTER_RANGE_NUM_PATTERN})(?:\\s*[章节回])?)`,
  ].join("|"),
  "gi",
)
const EXPLICIT_VOLUME_CLOSURE_RE = /(?:本卷完|卷末|卷终|全卷完结|本卷收官|volume\s*(?:end|complete|closed))/i

function parseChapterRangeToken(token: string | undefined): number | null {
  if (!token) return null
  if (/^\d+$/.test(token)) return Number.parseInt(token, 10)
  return parseChineseInteger(token)
}

function parseChapterRangeEndFromText(text: string | undefined): number | undefined {
  if (!text) return undefined
  const normalized = text.normalize("NFKC")
  let maxEnd = 0
  for (const match of normalized.matchAll(VOLUME_CHAPTER_RANGE_RE)) {
    const startToken = match[1] ?? match[3] ?? match[5] ?? match[8]
    const endToken = match[2] ?? match[4] ?? match[6] ?? match[7] ?? match[9]
    const start = parseChapterRangeToken(startToken)
    const end = parseChapterRangeToken(endToken)
    if (
      start !== null
      && end !== null
      && Number.isInteger(start)
      && Number.isInteger(end)
      && start > 0
      && end >= start
      && end > maxEnd
    ) {
      maxEnd = end
    }
  }
  return maxEnd > 0 ? maxEnd : undefined
}

function readOptionalPositiveIntField(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  let maxVal = 0
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === "number" && Number.isInteger(val) && val > maxVal) {
      maxVal = val
    }
  }
  return maxVal > 0 ? maxVal : undefined
}

function resolveVolumePlannedEndChapter(
  vol: OutlineModel["volumes"][number],
  matchedVolMetaForVol: VolumeMeta | undefined,
): number | undefined {
  const candidates: number[] = []
  if (matchedVolMetaForVol?.chapterRangeEnd && matchedVolMetaForVol.chapterRangeEnd > 0) {
    candidates.push(matchedVolMetaForVol.chapterRangeEnd)
  }
  const extraEnd = readOptionalPositiveIntField(vol as unknown as Record<string, unknown>, [
    "chapterRangeEnd",
    "plannedEndChapter",
    "plannedChaptersEnd",
    "targetEndChapter",
  ])
  if (extraEnd !== undefined) candidates.push(extraEnd)
  for (const arc of vol.arcs ?? []) {
    const end = arc.chapterRange?.[1]
    if (typeof end === "number" && Number.isInteger(end) && end > 0) candidates.push(end)
  }
  for (const bp of vol.productionKit?.chapterBlueprints ?? []) {
    if (typeof bp.chapter === "number" && Number.isInteger(bp.chapter) && bp.chapter > 0) {
      candidates.push(bp.chapter)
    }
  }
  const titleEnd = parseChapterRangeEndFromText(vol.title)
  if (titleEnd !== undefined) candidates.push(titleEnd)
  const arcTextEnd = parseChapterRangeEndFromText(vol.arc)
  if (arcTextEnd !== undefined) candidates.push(arcTextEnd)
  return candidates.length > 0 ? Math.max(...candidates) : undefined
}

function hasExplicitVolumeClosureMarker(
  vol: OutlineModel["volumes"][number],
  matchedCh: OutlineModel["volumes"][number]["chapters"][number],
): boolean {
  const volRec = vol as unknown as Record<string, unknown>
  const chRec = matchedCh as unknown as Record<string, unknown>
  if (volRec.volumeClosed === true || volRec.isVolumeEnd === true || chRec.isVolumeEnd === true) {
    return true
  }
  if (volRec.status === "closed" || volRec.status === "completed") return true
  return (
    EXPLICIT_VOLUME_CLOSURE_RE.test(matchedCh.arc)
    || EXPLICIT_VOLUME_CLOSURE_RE.test(matchedCh.title)
    || EXPLICIT_VOLUME_CLOSURE_RE.test(matchedCh.prose.goal)
  )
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

function findVolumeMetaForOutlineVolume(
  volumeNumber: number,
  chapterVolumes: readonly VolumeMeta[],
  matchedVolumeMeta: VolumeMeta | undefined,
): VolumeMeta | undefined {
  const direct = chapterVolumes.find((v) => v.volumeNumber === volumeNumber)
  if (direct) return direct
  return matchedVolumeMeta?.volumeNumber === volumeNumber ? matchedVolumeMeta : undefined
}

function hasFollowingVolume(
  volumeNumber: number,
  sortedVolumes: readonly OutlineModel["volumes"][number][],
  chapterVolumes: readonly VolumeMeta[],
): boolean {
  return (
    sortedVolumes.some((v) => v.number > volumeNumber)
    || chapterVolumes.some((v) => v.volumeNumber > volumeNumber)
  )
}

function detectRollingTailBeyondHorizon(
  lastCompletedChapter: number,
  sortedVolumes: readonly OutlineModel["volumes"][number][],
  chapterVolumes: readonly VolumeMeta[],
  matchedVolumeMeta: VolumeMeta | undefined,
): { outlineHorizonChapter?: number; volumePlannedEndChapter?: number; rollingOutlineTail: boolean; currentVolumeNumber?: number } {
  for (const vol of sortedVolumes) {
    const sortedChapters = [...vol.chapters].sort((a, b) => a.chapter - b.chapter)
    if (sortedChapters.length === 0) continue
    const horizon = sortedChapters[sortedChapters.length - 1]!.chapter
    const volMeta = findVolumeMetaForOutlineVolume(vol.number, chapterVolumes, matchedVolumeMeta)
    const plannedEnd = resolveVolumePlannedEndChapter(vol, volMeta)
    if (plannedEnd !== undefined && lastCompletedChapter >= horizon && lastCompletedChapter < plannedEnd) {
      return {
        outlineHorizonChapter: horizon,
        volumePlannedEndChapter: plannedEnd,
        rollingOutlineTail: true,
        currentVolumeNumber: vol.number,
      }
    }
  }
  return { rollingOutlineTail: false }
}

function countDistinctArcsUpTo(
  sortedChapters: readonly OutlineModel["volumes"][number]["chapters"][number][],
  endIdx: number,
): number {
  const seenArcs = new Set<string>()
  for (let i = 0; i <= endIdx; i += 1) {
    const name = sortedChapters[i]!.arc.trim()
    if (name) seenArcs.add(name)
  }
  return seenArcs.size
}

function isMatchedChapterVolumeEnd(input: {
  isAtListTail: boolean
  chapterCount: number
  explicitOpenRangeRemaining: boolean
  explicitClosure: boolean
  volumePlannedEndChapter: number | undefined
  lastCompletedChapter: number
  hasNextVolume: boolean
  volNumber: number
  storyCompass: StoryCompass | null
}): boolean {
  if (!input.isAtListTail) return false
  if (input.chapterCount > 1 && !input.explicitOpenRangeRemaining) return true
  if (input.explicitOpenRangeRemaining && !input.explicitClosure) return false
  const isExplicitFinaleVol =
    input.storyCompass?.finalVolumeDeclared === true
    && input.storyCompass.finalVolumeNumber === input.volNumber
  return (
    input.volumePlannedEndChapter === input.lastCompletedChapter
    || input.hasNextVolume
    || isExplicitFinaleVol
    || input.explicitClosure
  )
}

function detectIntraVolumeArcTransition(
  sortedChapters: readonly OutlineModel["volumes"][number]["chapters"][number][],
  chIdx: number,
  isVolumeEnd: boolean,
): { isIntraVolumeArcEnd: boolean; needsExpansion: boolean; nextArc: number } {
  if (isVolumeEnd) {
    return { isIntraVolumeArcEnd: false, needsExpansion: false, nextArc: 0 }
  }
  const currentArc = sortedChapters[chIdx]!.arc.trim()
  const nextChapter = sortedChapters[chIdx + 1]
  const nextArcName = nextChapter?.arc.trim() ?? ""
  const isIntraVolumeArcEnd = currentArc !== "" && nextArcName !== "" && nextArcName !== currentArc
  if (!isIntraVolumeArcEnd || !nextChapter) {
    return { isIntraVolumeArcEnd: false, needsExpansion: false, nextArc: 0 }
  }
  const needsExpansion =
    nextChapter.prose.goal.trim() === "" && nextChapter.prose.scenes.length === 0
  return {
    isIntraVolumeArcEnd: true,
    needsExpansion,
    nextArc: countDistinctArcsUpTo(sortedChapters, chIdx) + 1,
  }
}

function evaluateMatchedVolumeChapterBoundary(input: {
  vol: OutlineModel["volumes"][number]
  sortedChapters: readonly OutlineModel["volumes"][number]["chapters"][number][]
  chIdx: number
  lastCompletedChapter: number
  sortedVolumes: readonly OutlineModel["volumes"][number][]
  chapterVolumes: readonly VolumeMeta[]
  matchedVolumeMeta: VolumeMeta | undefined
  storyCompass: StoryCompass | null
}): Omit<DetectedArcVolumeBoundary, "matchedVolumeMeta" | "finaleAutoCompleted"> {
  const { vol, sortedChapters, chIdx, lastCompletedChapter, sortedVolumes, chapterVolumes, matchedVolumeMeta, storyCompass } = input
  const matchedCh = sortedChapters[chIdx]!
  const outlineHorizonChapter = sortedChapters[sortedChapters.length - 1]!.chapter
  const matchedVolMetaForVol = findVolumeMetaForOutlineVolume(vol.number, chapterVolumes, matchedVolumeMeta)
  const volumePlannedEndChapter = resolveVolumePlannedEndChapter(vol, matchedVolMetaForVol)
  const explicitOpenRangeRemaining =
    volumePlannedEndChapter !== undefined && lastCompletedChapter < volumePlannedEndChapter
  const explicitClosure = hasExplicitVolumeClosureMarker(vol, matchedCh)
  const hasNextVolume = hasFollowingVolume(vol.number, sortedVolumes, chapterVolumes)
  const isAtListTail = chIdx === sortedChapters.length - 1
  const arcLabel = matchedCh.arc.trim() || vol.arc.trim()

  if (isAtListTail && explicitOpenRangeRemaining && !explicitClosure) {
    return {
      isArcEnd: false,
      isVolumeEnd: false,
      hasNextVolume,
      needsExpansion: false,
      nextArc: 0,
      currentVolumeNumber: vol.number,
      arcLabel,
      outlineHorizonChapter,
      volumePlannedEndChapter,
      rollingOutlineTail: true,
    }
  }

  const isVolumeEnd = isMatchedChapterVolumeEnd({
    isAtListTail,
    chapterCount: sortedChapters.length,
    explicitOpenRangeRemaining,
    explicitClosure,
    volumePlannedEndChapter,
    lastCompletedChapter,
    hasNextVolume,
    volNumber: vol.number,
    storyCompass,
  })
  const intraArc = detectIntraVolumeArcTransition(sortedChapters, chIdx, isVolumeEnd)

  return {
    isArcEnd: isVolumeEnd || intraArc.isIntraVolumeArcEnd,
    isVolumeEnd,
    hasNextVolume,
    needsExpansion: intraArc.needsExpansion,
    nextArc: intraArc.nextArc,
    currentVolumeNumber: vol.number,
    arcLabel,
    outlineHorizonChapter,
    ...(volumePlannedEndChapter !== undefined ? { volumePlannedEndChapter } : {}),
    rollingOutlineTail: false,
  }
}

function detectBoundaryFromOutlineModel(
  lastCompletedChapter: number,
  outlineModel: OutlineModel,
  chapterVolumes: readonly VolumeMeta[],
  matchedVolumeMeta: VolumeMeta | undefined,
  storyCompass: StoryCompass | null,
): Omit<DetectedArcVolumeBoundary, "matchedVolumeMeta" | "finaleAutoCompleted"> | null {
  const sortedVolumes = [...outlineModel.volumes].sort((a, b) => a.number - b.number)
  for (const vol of sortedVolumes) {
    const sortedChapters = [...vol.chapters].sort((a, b) => a.chapter - b.chapter)
    const chIdx = sortedChapters.findIndex((c) => c.chapter === lastCompletedChapter)
    if (chIdx !== -1) {
      return evaluateMatchedVolumeChapterBoundary({
        vol,
        sortedChapters,
        chIdx,
        lastCompletedChapter,
        sortedVolumes,
        chapterVolumes,
        matchedVolumeMeta,
        storyCompass,
      })
    }
  }
  const beyond = detectRollingTailBeyondHorizon(
    lastCompletedChapter,
    sortedVolumes,
    chapterVolumes,
    matchedVolumeMeta,
  )
  if (!beyond.rollingOutlineTail) return null
  return {
    isArcEnd: false,
    isVolumeEnd: false,
    hasNextVolume: false,
    needsExpansion: false,
    nextArc: 0,
    currentVolumeNumber: beyond.currentVolumeNumber,
    arcLabel: "",
    ...(beyond.outlineHorizonChapter !== undefined ? { outlineHorizonChapter: beyond.outlineHorizonChapter } : {}),
    ...(beyond.volumePlannedEndChapter !== undefined ? { volumePlannedEndChapter: beyond.volumePlannedEndChapter } : {}),
    rollingOutlineTail: true,
  }
}

function detectOutlineArcAndVolumeBoundary(
  lastCompletedChapter: number,
  outlineModel: OutlineModel | null,
  chapterVolumes: readonly VolumeMeta[],
  storyCompass: StoryCompass | null,
): DetectedArcVolumeBoundary {
  const matchedVolumeMeta = findMatchedVolumeMeta(chapterVolumes, lastCompletedChapter)
  const fromOutline =
    outlineModel && outlineModel.volumes.length > 0
      ? detectBoundaryFromOutlineModel(
          lastCompletedChapter,
          outlineModel,
          chapterVolumes,
          matchedVolumeMeta,
          storyCompass,
        )
      : null

  let boundary: Omit<DetectedArcVolumeBoundary, "matchedVolumeMeta" | "finaleAutoCompleted"> = fromOutline ?? {
    isArcEnd: false,
    isVolumeEnd: false,
    hasNextVolume: false,
    needsExpansion: false,
    nextArc: 0,
    arcLabel: "",
    rollingOutlineTail: false,
  }

  if (!boundary.isArcEnd && !boundary.rollingOutlineTail && matchedVolumeMeta?.chapterRangeEnd === lastCompletedChapter) {
    boundary = {
      ...boundary,
      currentVolumeNumber: matchedVolumeMeta.volumeNumber,
      isVolumeEnd: true,
      isArcEnd: true,
      volumePlannedEndChapter: matchedVolumeMeta.chapterRangeEnd,
      hasNextVolume:
        Boolean(outlineModel?.volumes.some((v) => v.number > matchedVolumeMeta.volumeNumber))
        || chapterVolumes.some((v) => v.volumeNumber > matchedVolumeMeta.volumeNumber),
      arcLabel: matchedVolumeMeta.title,
    }
  }

  const finaleAutoCompleted =
    boundary.isVolumeEnd && boundary.currentVolumeNumber !== undefined && storyCompass
      ? checkFinaleAutoComplete({
          volumeComplete: true,
          finalVolumeDeclared: storyCompass.finalVolumeDeclared,
          currentVolumeNumber: boundary.currentVolumeNumber,
          finalVolumeNumber: storyCompass.finalVolumeNumber,
        }).completed
      : false

  return {
    ...boundary,
    matchedVolumeMeta,
    finaleAutoCompleted,
  }
}

function buildArcSettlementCandidateKeys(input: {
  lastCompletedChapter: number
  currentVolumeNumber?: number
  isVolumeEnd: boolean
  arcLabel: string
}): string[] {
  const { lastCompletedChapter, currentVolumeNumber, isVolumeEnd, arcLabel } = input
  const keys = [`chapter:${lastCompletedChapter}`]
  if (arcLabel) {
    // 已知卷号时强制使用卷作用域键 v{vol}:{arcLabel}，避免跨卷同名弧互相污染
    if (currentVolumeNumber !== undefined) {
      keys.push(`v${currentVolumeNumber}:${arcLabel}`)
    } else {
      keys.push(`arc:${arcLabel}`)
    }
  }
  if (currentVolumeNumber !== undefined && isVolumeEnd) {
    keys.push(`v${currentVolumeNumber}`, `volume:${currentVolumeNumber}`)
  }
  keys.push(String(lastCompletedChapter))
  return keys
}

function hasNonEmptySummaryKey(segmentSummaries: SegmentSummaries, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (segmentSummaries[key]?.trim()) return true
  }
  return false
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
  const candidateKeys = buildArcSettlementCandidateKeys({
    lastCompletedChapter,
    currentVolumeNumber,
    isVolumeEnd,
    arcLabel,
  })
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

  // 段摘要（0/1/2...）与弧结算解耦：仅认显式弧结算摘要键，避免普通滚动段摘要误跳过弧总结步骤
  const arcSummaryKeys = [`chapter:${lastCompletedChapter}`]
  if (arcLabel) {
    if (currentVolumeNumber !== undefined) {
      arcSummaryKeys.push(`v${currentVolumeNumber}:${arcLabel}`)
    } else {
      arcSummaryKeys.push(`arc:${arcLabel}`)
    }
  }
  const segHasArcSummary = hasNonEmptySummaryKey(segmentSummaries, arcSummaryKeys)

  const volumeSummaryKeys =
    currentVolumeNumber !== undefined
      ? [`volume:${currentVolumeNumber}`, `v${currentVolumeNumber}`]
      : []
  const segHasVolumeSummary = hasNonEmptySummaryKey(segmentSummaries, volumeSummaryKeys)

  return {
    hasArcReview: settledReview,
    hasArcSummary: settledSummary || segHasArcSummary,
    hasVolumeSummary:
      settledVolumeSummary || segHasVolumeSummary || Boolean(matchedVolumeMeta?.summary?.trim()),
  }
}

export function resolveArcAndFinaleState(input: {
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
  outlineHorizonChapter?: number
  volumePlannedEndChapter?: number
  rollingOutlineTail: boolean
} {
  const { lastCompletedChapter, outlineModel, chapterVolumes, segmentSummaries, storyCompass, status } = input
  if (lastCompletedChapter <= 0) {
    return {
      hasArcReview: false,
      hasArcSummary: false,
      hasVolumeSummary: false,
      finaleAutoCompleted: false,
      rollingOutlineTail: false,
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
      ...(boundary.outlineHorizonChapter !== undefined ? { outlineHorizonChapter: boundary.outlineHorizonChapter } : {}),
      ...(boundary.volumePlannedEndChapter !== undefined ? { volumePlannedEndChapter: boundary.volumePlannedEndChapter } : {}),
      rollingOutlineTail: boundary.rollingOutlineTail,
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
    ...(boundary.outlineHorizonChapter !== undefined ? { outlineHorizonChapter: boundary.outlineHorizonChapter } : {}),
    ...(boundary.volumePlannedEndChapter !== undefined ? { volumePlannedEndChapter: boundary.volumePlannedEndChapter } : {}),
    rollingOutlineTail: boundary.rollingOutlineTail,
  }
}
