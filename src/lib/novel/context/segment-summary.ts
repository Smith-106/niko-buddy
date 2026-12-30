// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * segment-summary.ts — 段摘要滚动最小版（B2 中期改进）。
 *
 * 背景（P0-4）：50 章+远期记忆无滚动压缩，campaign-memory 只带上一章
 * （1500/800/400），related-chapters 至多 5 条反查，必超预算截断/遗忘。
 * 本模块提供最小滚动单位：每 SEGMENT_SIZE 章一段，按章号分组，
 * 取每段首尾拼摘要输入，供后续 LLM 压缩或直接拼入 carryover。
 *
 * 机械层：纯函数（零 IO / 零时钟 / 零模型调用）+ 薄持久层
 * （.novel/segment-summaries.json 经 writeFileAtomic，读失败回 {}）。
 * 默认安全：load 失败降级为空对象，调用侧直通不断链；
 * save 失败吞掉（best-effort，不抛）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { isDefaultMissingFileError } from "../projection-store"

/** 段大小（章数）：每 10 章一段，segmentIndex = floor((chapter-1)/10)。 */
export const SEGMENT_SIZE = 10

/** 运行期落盘相对路径（ADR-16：每项目运行期数据在 `.novel/`）。 */
export const SEGMENT_SUMMARIES_FILE = ".novel/segment-summaries.json"

/** 段摘要表：key = String(segmentIndex)，value = 该段摘要文本。 */
export type SegmentSummaries = Record<string, string>

/** 段摘要输入的最小章单元。 */
export interface SegmentChapterInput {
  /** 章号（1-based）。 */
  chapterNumber: number
  /** 本章摘要/正文片段（调用侧已截断，原文原样拼）。 */
  summary: string
}

/**
 * 章号 → 段索引（纯函数）。
 * 非法章号（<1/非有限）归 0 段，避免负索引污染分组。
 */
export function segmentIndexForChapter(chapterNumber: number): number {
  if (!Number.isFinite(chapterNumber) || chapterNumber < 1) return 0
  return Math.floor((Math.floor(chapterNumber) - 1) / SEGMENT_SIZE)
}

/**
 * 段索引 → 章号区间（纯函数，1-based 闭区间）。
 */
export function segmentRange(segmentIndex: number): { startChapter: number; endChapter: number } {
  const idx = Number.isFinite(segmentIndex) && segmentIndex >= 0 ? Math.floor(segmentIndex) : 0
  return {
    startChapter: idx * SEGMENT_SIZE + 1,
    endChapter: (idx + 1) * SEGMENT_SIZE,
  }
}

/**
 * 按章号分组（纯函数，不突变入参）。
 * @returns Map<segmentIndex, 按章号升序的章号列表>。
 */
export function groupChapterNumbersBySegment(
  chapterNumbers: readonly number[],
): Map<number, number[]> {
  const groups = new Map<number, number[]>()
  for (const n of chapterNumbers) {
    const idx = segmentIndexForChapter(n)
    const list = groups.get(idx)
    if (list) {
      list.push(n)
    } else {
      groups.set(idx, [n])
    }
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a - b)
  }
  return groups
}

/**
 * 取每段首尾拼摘要输入（纯函数）。
 *
 * - 按章号分组（SEGMENT_SIZE=10）；
 * - 每段只取首章与尾章的 summary 拼入（单章段只取一次）；
 * - 空输入（含全空白 summary）返回 ""（调用侧据此跳过注入）。
 */
export function buildSegmentSummaryInput(
  chapters: readonly SegmentChapterInput[],
  options?: { beforeChapter?: number },
): string {
  const cutoff = normalizePositiveIntOption(options?.beforeChapter)
  const valid = chapters.filter(
    (c) =>
      Number.isFinite(c.chapterNumber) &&
      c.chapterNumber >= 1 &&
      (cutoff === undefined || Math.floor(c.chapterNumber) < cutoff) &&
      typeof c.summary === "string" &&
      c.summary.trim().length > 0,
  )
  if (valid.length === 0) return ""

  const bySegment = new Map<number, SegmentChapterInput[]>()
  for (const c of valid) {
    const idx = segmentIndexForChapter(c.chapterNumber)
    const list = bySegment.get(idx)
    if (list) {
      list.push(c)
    } else {
      bySegment.set(idx, [c])
    }
  }
  const ordered = [...bySegment.entries()].sort((a, b) => a[0] - b[0])
  const lines: string[] = []
  for (const [idx, list] of ordered) {
    const sorted = [...list].sort((a, b) => a.chapterNumber - b.chapterNumber)
    const { startChapter, endChapter } = segmentRange(idx)
    const head = sorted[0]
    const tail = sorted[sorted.length - 1]
    if (sorted.length === 1 || head.chapterNumber === tail.chapterNumber) {
      lines.push(`【段${idx} 第${startChapter}-${endChapter}章】第${head.chapterNumber}章：${head.summary}`)
    } else {
      lines.push(
        `【段${idx} 第${startChapter}-${endChapter}章】首第${head.chapterNumber}章：${head.summary}｜尾第${tail.chapterNumber}章：${tail.summary}`,
      )
    }
  }
  return lines.join("\n")
}

function parseSegmentKeyRank(key: string): { priority: number; ordinal: number } | null {
  if (/^\d+$/.test(key)) {
    const idx = Number(key)
    if (Number.isFinite(idx) && idx >= 0) {
      return { priority: 2, ordinal: segmentRange(idx).endChapter }
    }
  }
  const chMatch = /^(?:chapter|arc_review):(\d+)$/.exec(key)
  if (chMatch) {
    const ch = Number(chMatch[1])
    if (Number.isFinite(ch) && ch >= 0) {
      return { priority: 2, ordinal: ch }
    }
  }
  const volMatch =
    /^(?:volume:|v)(\d+)$/.exec(key) ??
    /^(?:arc|arc_review):v(\d+)$/.exec(key) ??
    /^v(\d+):(.+)$/.exec(key)
  if (volMatch) {
    const vol = Number(volMatch[1])
    if (Number.isFinite(vol) && vol >= 0) {
      return { priority: 1, ordinal: vol }
    }
  }
  return null
}

/**
 * 取最新段摘要文本（纯函数，只读，#139.4）。
 * 同时支持纯数字段键、`chapter:<N>`、`arc_review:<N>` 与 `volume:<V>` 键按序解析回退。
 * 空表/null/undefined → ""（调用侧直通）。
 */
export function getLatestSegmentSummaryText(
  store: SegmentSummaries | null | undefined,
): string {
  if (!store || typeof store !== "object") return ""
  const candidates: Array<{ key: string; value: string; priority: number; ordinal: number }> = []
  for (const [key, rawVal] of Object.entries(store)) {
    if (typeof rawVal !== "string" || !rawVal.trim()) continue
    const rank = parseSegmentKeyRank(key)
    if (!rank) continue
    candidates.push({ key, value: rawVal, priority: rank.priority, ordinal: rank.ordinal })
  }
  if (candidates.length === 0) return ""
  candidates.sort((a, b) => a.priority - b.priority || a.ordinal - b.ordinal || a.key.localeCompare(b.key))
  return candidates[candidates.length - 1]!.value
}

/**
 * 将已结算章节滚动合成为每 10 章一段的段摘要条目（供 arc settlement / 每 10 章收尾接线，#139.4）。
 * 纯函数，保留原 store 中的 chapter:/volume:/arc_review: 键并补充/刷新对应数字段键。
 */
export function upsertRollingSegmentSummaries(
  existing: SegmentSummaries,
  chapters: readonly SegmentChapterInput[],
  options?: { beforeChapter?: number },
): SegmentSummaries {
  const cutoff = normalizePositiveIntOption(options?.beforeChapter)
  const valid = chapters.filter(
    (c) =>
      Number.isFinite(c.chapterNumber) &&
      c.chapterNumber >= 1 &&
      (cutoff === undefined || Math.floor(c.chapterNumber) < cutoff) &&
      typeof c.summary === "string" &&
      c.summary.trim().length > 0,
  )
  if (valid.length === 0) return { ...existing }
  const bySegment = new Map<number, SegmentChapterInput[]>()
  for (const c of valid) {
    const idx = segmentIndexForChapter(c.chapterNumber)
    const list = bySegment.get(idx) ?? []
    list.push(c)
    bySegment.set(idx, list)
  }
  const next: SegmentSummaries = { ...existing }
  for (const [idx, list] of bySegment.entries()) {
    const rendered = buildSegmentSummaryInput(list, options)
    if (rendered) next[String(idx)] = rendered
  }
  return next
}

/** 段摘要运行期路径：`{projectPath}/.novel/segment-summaries.json`。 */
export function segmentSummariesFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${SEGMENT_SUMMARIES_FILE}`
}

/**
 * 严格加载段摘要表（RMW 写路径专用，DEF-W2-071）：
 * 仅文件缺失（isDefaultMissingFileError）或空文件返回 {}；
 * 非 ENOENT I/O 错误、损坏 JSON 或非对象根节点一律 fail-closed 向上抛出。
 */
export async function loadSegmentSummariesStrict(projectPath: string): Promise<SegmentSummaries> {
  const filePath = segmentSummariesFilePath(projectPath)
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isDefaultMissingFileError(err)) return {}
    throw err
  }
  if (!raw || raw.trim().length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`段摘要文件损坏（${filePath}）：${toErrorMessage(err)}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`段摘要文件格式非法（${filePath}）：根节点必须为对象`)
  }
  const out: SegmentSummaries = {}
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

/**
 * 加载段摘要表（只读降级路径）。文件缺失/不可读/JSON 非法 → {}（不抛）。
 */
export async function loadSegmentSummaries(projectPath: string): Promise<SegmentSummaries> {
  try {
    return await loadSegmentSummariesStrict(projectPath)
  } catch (err) {
    logger.warn("SegmentSummary", "loadSegmentSummaries failed, fallback empty", {
      projectPath,
      error: toErrorMessage(err),
    })
    return {}
  }
}

/**
 * 保存段摘要表并显式返回是否成功落盘（写失败记录警告并返回 false，不抛）。
 * 当 arc settlement 写入 `chapter:<N>` 键时，同步为对应 10 章段补充滚动段摘要键（若尚未手写该段）。
 */
export async function saveSegmentSummariesChecked(
  projectPath: string,
  data: SegmentSummaries,
): Promise<boolean> {
  try {
    const pp = normalizePath(projectPath)
    const settledChapters: SegmentChapterInput[] = []
    for (const [key, val] of Object.entries(data)) {
      const m = /^chapter:(\d+)$/.exec(key)
      if (m && typeof val === "string" && val.trim()) {
        const ch = Number(m[1])
        if (Number.isFinite(ch) && ch >= 1) {
          settledChapters.push({ chapterNumber: ch, summary: val.trim() })
        }
      }
    }
    const payload = settledChapters.length > 0
      ? upsertRollingSegmentSummaries(data, settledChapters)
      : data
    await createDirectory(`${pp}/.novel`)
    await writeFileAtomic(segmentSummariesFilePath(pp), JSON.stringify(payload, null, 2))
    return true
  } catch (error) {
    logger.warn("SegmentSummary", "保存段摘要失败", {
      error: toErrorMessage(error),
    })
    return false
  }
}

/**
 * 保存段摘要表（best-effort：写失败吞掉，不抛，不断链）。
 */
export async function saveSegmentSummaries(
  projectPath: string,
  data: SegmentSummaries,
): Promise<void> {
  await saveSegmentSummariesChecked(projectPath, data)
}

export interface FormatSegmentSummariesOptions {
  /** 仅注入早于当前章（< beforeChapter）的段摘要与章节结算，防止未来章节剧透。 */
  beforeChapter?: number
  /** 当前章所属卷号（>=1）；缺少 volumeEndChapters 映射时仅允许 < beforeVolume 的卷总结注入。 */
  beforeVolume?: number
  /** 已知各卷的末章号映射（volumeNumber -> endChapter）；存在映射时仅允许 endChapter < beforeChapter。 */
  volumeEndChapters?: Readonly<Record<number, number>>
  /** 已知各弧标签的末章号映射（arcLabel -> endChapter）；存在映射时仅允许 endChapter < beforeChapter。 */
  arcEndChapters?: Readonly<Record<string, number>>
  /** 最大输出字符预算（默认 3000）。 */
  maxChars?: number
}

const DEFAULT_SEGMENT_SUMMARY_MAX_CHARS = 3000

/**
 * 判断摘要表中是否包含卷/弧级摘要键（除纯数字段、`chapter:<N>`、`arc_review:<N>` 之外的键），
 * 以便调用方按需加载卷-章边界映射。
 */
export function hasVolumeOrArcSummaryKeys(store: SegmentSummaries | null | undefined): boolean {
  if (!store || typeof store !== "object") return false
  for (const [key, rawVal] of Object.entries(store)) {
    if (typeof rawVal !== "string" || !rawVal.trim()) continue
    if (/^\d+$/.test(key) || /^(?:chapter|arc_review):(\d+)$/.test(key)) continue
    return true
  }
  return false
}

/**
 * 将 `.novel/segment-summaries.json` 格式化为可供 ContextPack 注入的跨章段摘要文本。
 *
 * - 空表或无匹配条目返回 `""`（保证无数据时零字节增量）；
 * - 当传入有效 `beforeChapter`（>=1）时：
 *   - 过滤 `segmentRange(idx).startChapter >= beforeChapter` 的数字段及 `chapter:<N>` / `arc_review:<N>`（`N >= beforeChapter`）；
 *   - 对 `volume:<V>` / `v<V>` / `arc:v<V>` / `arc_review:v<V>` / `v<V>:<arcLabel>` 按 `volumeEndChapters` / `beforeVolume` 过滤；
 *     若缺少可验证的卷边界映射则 fail-closed 拦截，防止未来卷剧透；
 *   - 对 `arc:<label>` 与其他别名键，在缺失 `< beforeChapter` 边界映射时同样 fail-closed 拦截；
 * - 按正文去重并控制在 `maxChars` 预算内。
 */
function collectFutureOnlySummaryValues(
  entries: ReadonlyArray<[string, unknown]>,
  beforeChapter: number | undefined,
  isVolumeAllowed: (volNum: number) => boolean,
): Set<string> {
  const futureOnlyValues = new Set<string>()
  const passedScopedValues = new Set<string>()
  for (const [key, rawVal] of entries) {
    const val = typeof rawVal === "string" ? rawVal.trim() : ""
    if (!val) continue
    const chMatch = /^(?:chapter|arc_review):(\d+)$/.exec(key)
    if (chMatch) {
      const ch = Number(chMatch[1])
      if (beforeChapter !== undefined && ch >= beforeChapter) futureOnlyValues.add(val)
      else passedScopedValues.add(val)
      continue
    }
    const volMatch =
      /^(?:volume:|v)(\d+)$/.exec(key) ??
      /^(?:arc|arc_review):v(\d+)$/.exec(key) ??
      /^v(\d+):(.+)$/.exec(key)
    if (volMatch) {
      if (isVolumeAllowed(Number(volMatch[1]))) passedScopedValues.add(val)
      else futureOnlyValues.add(val)
    }
  }
  for (const val of passedScopedValues) futureOnlyValues.delete(val)
  return futureOnlyValues
}

function truncateOrderedSummaryLines(
  ordered: ReadonlyArray<{ line: string; val: string }>,
  maxChars: number,
): string {
  const seenValues = new Set<string>()
  const outputLines: string[] = []
  let totalChars = 0
  for (const item of ordered) {
    if (seenValues.has(item.val)) continue
    seenValues.add(item.val)
    const sepLen = outputLines.length > 0 ? 1 : 0
    if (totalChars + sepLen + item.line.length <= maxChars) {
      outputLines.push(item.line)
      totalChars += sepLen + item.line.length
    } else {
      const remaining = maxChars - totalChars - sepLen
      if (remaining >= 16) outputLines.push(`${item.line.slice(0, remaining - 1)}…`)
      break
    }
  }
  return outputLines.join("\n")
}

interface SummaryBuckets {
  numericLines: Array<{ order: number; line: string; val: string }>
  chapterLines: Array<{ order: number; line: string; val: string }>
  arcReviewLines: Array<{ order: number; line: string; val: string }>
  volumeLines: Array<{ order: number; key: string; line: string; val: string }>
  aliasLines: Array<{ key: string; line: string; val: string }>
}

function classifyVolumeSummaryEntry(
  key: string,
  val: string,
  isVolumeAllowed: (volNum: number) => boolean,
  volumeLines: SummaryBuckets["volumeLines"],
): boolean {
  const direct = /^(?:volume:|v)(\d+)$/.exec(key)
  if (direct) {
    const volNum = Number(direct[1])
    if (isVolumeAllowed(volNum)) volumeLines.push({ order: volNum, key, val, line: `- [第${volNum}卷总结] ${val}` })
    return true
  }
  const arcVol = /^arc:v(\d+)$/.exec(key)
  if (arcVol) {
    const volNum = Number(arcVol[1])
    if (isVolumeAllowed(volNum)) volumeLines.push({ order: volNum, key, val, line: `- [第${volNum}卷弧结] ${val}` })
    return true
  }
  const revVol = /^arc_review:v(\d+)$/.exec(key)
  if (revVol) {
    const volNum = Number(revVol[1])
    if (isVolumeAllowed(volNum)) volumeLines.push({ order: volNum, key, val, line: `- [第${volNum}卷弧审视] ${val}` })
    return true
  }
  const volArc = /^v(\d+):(.+)$/.exec(key)
  if (volArc) {
    const volNum = Number(volArc[1])
    if (isVolumeAllowed(volNum)) volumeLines.push({ order: volNum, key, val, line: `- [第${volNum}卷·${volArc[2]}] ${val}` })
    return true
  }
  return false
}

const ROLLING_SEGMENT_PREFIX_RE = /^【段\d+\s+第\d+-\d+章】/
const ROLLING_SEGMENT_CHAPTER_RE = /(?:^|[】｜])(?:首|尾)?第(\d+)章：/g

function collectSafeChaptersBySegment(
  entries: ReadonlyArray<[string, unknown]>,
  beforeChapter: number | undefined,
): Map<number, SegmentChapterInput[]> {
  const bySegment = new Map<number, SegmentChapterInput[]>()
  if (beforeChapter === undefined) return bySegment
  for (const [key, rawVal] of entries) {
    const m = /^chapter:(\d+)$/.exec(key)
    const val = typeof rawVal === "string" ? rawVal.trim() : ""
    if (!m || !val) continue
    const ch = Number(m[1])
    if (!Number.isFinite(ch) || ch < 1 || ch >= beforeChapter) continue
    const idx = segmentIndexForChapter(ch)
    const list = bySegment.get(idx) ?? []
    list.push({ chapterNumber: ch, summary: val })
    bySegment.set(idx, list)
  }
  return bySegment
}

function hasRollingSegmentFutureChapter(val: string, beforeChapter: number): boolean {
  if (!ROLLING_SEGMENT_PREFIX_RE.test(val)) return false
  ROLLING_SEGMENT_CHAPTER_RE.lastIndex = 0
  for (const match of val.matchAll(ROLLING_SEGMENT_CHAPTER_RE)) {
    const ch = Number(match[1])
    if (Number.isFinite(ch) && ch >= beforeChapter) return true
  }
  return false
}

function sanitizeNumericSegmentValue(
  idx: number,
  val: string,
  beforeChapter: number | undefined,
  futureOnlyValues: Set<string>,
  safeChaptersBySegment: Map<number, SegmentChapterInput[]>,
): string | null {
  if (beforeChapter === undefined) return val
  const containsFutureVal = [...futureOnlyValues].some((fv) => val.includes(fv))
  if (!containsFutureVal && !hasRollingSegmentFutureChapter(val, beforeChapter)) {
    return val
  }
  const safeChapters = safeChaptersBySegment.get(idx)
  if (!safeChapters || safeChapters.length === 0) return null
  const rebuilt = buildSegmentSummaryInput(safeChapters, { beforeChapter })
  return rebuilt || null
}

function classifySummaryEntry(
  key: string,
  val: string,
  buckets: SummaryBuckets,
  ctx: {
    beforeChapter: number | undefined
    arcEndChapters: Record<string, number> | undefined
    futureOnlyValues: Set<string>
    safeChaptersBySegment: Map<number, SegmentChapterInput[]>
    isVolumeAllowed: (volNum: number) => boolean
  },
): void {
  const { beforeChapter, arcEndChapters, futureOnlyValues, safeChaptersBySegment, isVolumeAllowed } = ctx
  if (/^\d+$/.test(key)) {
    const idx = Number(key)
    const range = segmentRange(idx)
    if (beforeChapter === undefined || range.startChapter < beforeChapter) {
      const safeVal = sanitizeNumericSegmentValue(
        idx,
        val,
        beforeChapter,
        futureOnlyValues,
        safeChaptersBySegment,
      )
      if (safeVal) {
        buckets.numericLines.push({
          order: idx,
          val: safeVal,
          line: `- [第${range.startChapter}-${range.endChapter}章段摘要] ${safeVal}`,
        })
      }
    }
    return
  }
  const chMatch = /^chapter:(\d+)$/.exec(key)
  if (chMatch) {
    const ch = Number(chMatch[1])
    if (beforeChapter === undefined || ch < beforeChapter) {
      buckets.chapterLines.push({ order: ch, val, line: `- [第${ch}章阶段小结] ${val}` })
    }
    return
  }
  const revChMatch = /^arc_review:(\d+)$/.exec(key)
  if (revChMatch) {
    const ch = Number(revChMatch[1])
    if (beforeChapter === undefined || ch < beforeChapter) {
      buckets.arcReviewLines.push({ order: ch, val, line: `- [第${ch}章弧审视] ${val}` })
    }
    return
  }
  if (classifyVolumeSummaryEntry(key, val, isVolumeAllowed, buckets.volumeLines)) return
  if (futureOnlyValues.has(val)) return

  const arcLabelMatch = /^arc:(.+)$/.exec(key)
  if (arcLabelMatch) {
    if (beforeChapter !== undefined) {
      const arcEnd = beforeChapter > 1 ? arcEndChapters?.[arcLabelMatch[1].trim()] : undefined
      if (typeof arcEnd !== "number" || !Number.isFinite(arcEnd) || arcEnd >= beforeChapter) return
    }
    buckets.aliasLines.push({ key, val, line: `- [${key}] ${val}` })
    return
  }
  if (beforeChapter === undefined) {
    buckets.aliasLines.push({ key, val, line: `- [${key}] ${val}` })
  }
}

function normalizePositiveIntOption(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}

export function formatSegmentSummariesForContext(
  store: SegmentSummaries | null | undefined,
  options?: FormatSegmentSummariesOptions,
): string {
  if (!store || typeof store !== "object") return ""
  const entries = Object.entries(store)
  if (entries.length === 0) return ""

  const beforeChapter = normalizePositiveIntOption(options?.beforeChapter)
  const beforeVolume = normalizePositiveIntOption(options?.beforeVolume)
  const maxChars =
    typeof options?.maxChars === "number" && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : DEFAULT_SEGMENT_SUMMARY_MAX_CHARS

  const isVolumeAllowed = (volNum: number): boolean => {
    if (beforeChapter === undefined) return true
    if (beforeChapter <= 1) return false
    const mappedEnd = options?.volumeEndChapters?.[volNum]
    if (typeof mappedEnd === "number" && Number.isFinite(mappedEnd)) return mappedEnd < beforeChapter
    return beforeVolume !== undefined ? volNum < beforeVolume : false
  }

  const futureOnlyValues = collectFutureOnlySummaryValues(entries, beforeChapter, isVolumeAllowed)
  const safeChaptersBySegment = collectSafeChaptersBySegment(entries, beforeChapter)
  const buckets: SummaryBuckets = { numericLines: [], chapterLines: [], arcReviewLines: [], volumeLines: [], aliasLines: [] }
  const ctx = { beforeChapter, arcEndChapters: options?.arcEndChapters, futureOnlyValues, safeChaptersBySegment, isVolumeAllowed }

  for (const [key, rawVal] of entries) {
    const val = typeof rawVal === "string" ? rawVal.trim() : ""
    if (val) classifySummaryEntry(key, val, buckets, ctx)
  }

  buckets.numericLines.sort((a, b) => a.order - b.order)
  buckets.chapterLines.sort((a, b) => a.order - b.order)
  buckets.arcReviewLines.sort((a, b) => a.order - b.order)
  buckets.volumeLines.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
  buckets.aliasLines.sort((a, b) => a.key.localeCompare(b.key))

  return truncateOrderedSummaryLines(
    [...buckets.numericLines, ...buckets.chapterLines, ...buckets.arcReviewLines, ...buckets.volumeLines, ...buckets.aliasLines],
    maxChars,
  )
}
