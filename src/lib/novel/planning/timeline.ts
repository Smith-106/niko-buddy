import { readFile, writeFileAtomic } from "@/commands/fs"
import { todayStamp } from "@/lib/utils"
import { normalizePath } from "@/lib/path-utils"
import { isMissingFile } from "../chapter/chapter-ingest-utils"
import { withProjectLock } from "../novel-locks"

export const TIMELINE_IMPORTANCE_LEVELS = ["minor", "major", "turning_point"] as const
export type TimelineEventImportance = (typeof TIMELINE_IMPORTANCE_LEVELS)[number]

/**
 * 自定义世界历法锚点：将指定章号绑定到作品历法日期与纪元名称。
 */
export interface StoryCalendarAnchor {
  chapterNumber: number
  calendarDate: string
  era?: string
  note?: string
}

/**
 * 作品自定义历法配置（additive optional，存放于 `.novel/timeline.json` 内部，零新真源）。
 */
export interface StoryCalendarConfig {
  calendarName: string
  epochLabel: string
  chapterUnitLabel: string
  anchors: StoryCalendarAnchor[]
}

/**
 * 时间线条目结构。
 * MIT licensed implementation.
 */
export interface TimelineEntry {
  chapterNumber: number
  event: string
  /** Wave A additive: 可选幂等主键，同 `(chapterNumber, eventKey)` 更新覆盖而非重复追加。 */
  eventKey?: string
  /** 可选：该事件的显式历法日期文本（如「天元三年秋」）。 */
  calendarLabel?: string
  /** 可选：所属纪元标签。 */
  era?: string
  /** 可选：视觉重要度层级（默认 minor）。 */
  importance?: TimelineEventImportance
}

/**
 * Timeline 文件存储结构。
 * MIT licensed implementation.
 */
export interface TimelineFile {
  version: 1
  entries: TimelineEntry[]
  serial: number
  updatedAt: string
  /** 可选：作品自定义历法与章号锚点映射（缺失时按纯章号序渲染）。 */
  calendar?: StoryCalendarConfig
}

function isValidImportance(value: unknown): value is TimelineEventImportance {
  return value === "minor" || value === "major" || value === "turning_point"
}

function isValidTimelineEntry(entry: unknown): entry is TimelineEntry {
  if (entry == null || typeof entry !== "object") return false
  const e = entry as Record<string, unknown>
  if (!Number.isSafeInteger(e.chapterNumber) || typeof e.event !== "string") return false
  if (e.eventKey !== undefined && typeof e.eventKey !== "string") return false
  if (e.calendarLabel !== undefined && typeof e.calendarLabel !== "string") return false
  if (e.era !== undefined && typeof e.era !== "string") return false
  if (e.importance !== undefined && !isValidImportance(e.importance)) return false
  return true
}

function isValidCalendarConfig(value: unknown): value is StoryCalendarConfig {
  if (value == null || typeof value !== "object") return false
  const c = value as Record<string, unknown>
  if (
    typeof c.calendarName !== "string" ||
    typeof c.epochLabel !== "string" ||
    typeof c.chapterUnitLabel !== "string" ||
    !Array.isArray(c.anchors)
  ) {
    return false
  }
  return c.anchors.every((anchor) => {
    if (anchor == null || typeof anchor !== "object") return false
    const a = anchor as Record<string, unknown>
    return (
      Number.isSafeInteger(a.chapterNumber) &&
      (a.chapterNumber as number) > 0 &&
      typeof a.calendarDate === "string" &&
      (a.era === undefined || typeof a.era === "string") &&
      (a.note === undefined || typeof a.note === "string")
    )
  })
}

function sanitizeTimelineEntry(entry: TimelineEntry): TimelineEntry {
  const ch = Math.trunc(entry.chapterNumber)
  if (!Number.isSafeInteger(ch) || ch <= 0) {
    throw new Error("Timeline chapterNumber must be a positive safe integer")
  }
  const out: TimelineEntry = {
    chapterNumber: ch,
    event: entry.event.trim(),
  }
  const eventKey = entry.eventKey?.trim()
  if (eventKey) out.eventKey = eventKey
  const cal = entry.calendarLabel?.trim()
  if (cal) out.calendarLabel = cal
  const era = entry.era?.trim()
  if (era) out.era = era
  if (entry.importance && isValidImportance(entry.importance) && entry.importance !== "minor") {
    out.importance = entry.importance
  }
  return out
}

function sanitizeCalendarConfig(config: StoryCalendarConfig): StoryCalendarConfig {
  const deduped = new Map<number, StoryCalendarAnchor>()
  for (const raw of config.anchors) {
    const ch = Math.trunc(raw.chapterNumber)
    const date = raw.calendarDate.trim()
    if (!Number.isSafeInteger(ch) || ch <= 0 || !date) continue
    const anchor: StoryCalendarAnchor = {
      chapterNumber: ch,
      calendarDate: date,
    }
    const era = raw.era?.trim()
    if (era) anchor.era = era
    const note = raw.note?.trim()
    if (note) anchor.note = note
    deduped.set(ch, anchor)
  }
  return {
    calendarName: config.calendarName.trim(),
    epochLabel: config.epochLabel.trim(),
    chapterUnitLabel: config.chapterUnitLabel.trim(),
    anchors: [...deduped.values()].sort((a, b) => a.chapterNumber - b.chapterNumber),
  }
}

/**
 * 构建 timeline 文件的存储路径。
 * MIT licensed implementation.
 *
 * @param projectPath - 项目根路径
 * @returns timeline JSON 文件的绝对路径
 */
function timelinePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/timeline.json`
}

/**
 * 加载时间线数据。
 * MIT licensed implementation.
 *
 * @param projectPath - 项目根路径
 * @returns TimelineFile 对象（如果不存在则返回空结构）
 */
export async function loadTimeline(projectPath: string): Promise<TimelineFile> {
  const path = timelinePath(projectPath)
  let raw: string
  try {
    raw = await readFile(path, { exactUtf8: true })
  } catch (error) {
    if (await isMissingFile(path, error)) return { version: 1, entries: [], serial: 0, updatedAt: "" }
    throw error
  }
  const data: TimelineFile = JSON.parse(raw.replace(/^\uFEFF/, ""))
  if (data?.version !== 1 || !Array.isArray(data.entries)
    || !Number.isSafeInteger(data.serial) || data.serial < 0
    || typeof data.updatedAt !== "string"
    || data.entries.some(entry => !isValidTimelineEntry(entry))
    || (data.calendar !== undefined && !isValidCalendarConfig(data.calendar))) {
    throw new Error(`Invalid timeline document: ${path}`)
  }
  return data
}

/**
 * 保存时间线数据到文件。
 * MIT licensed implementation.
 *
 * @param projectPath - 项目根路径
 * @param data - Timeline 数据对象
 */
async function saveTimeline(projectPath: string, data: TimelineFile): Promise<void> {
  const path = timelinePath(projectPath)
  data.updatedAt = todayStamp()
  await writeFileAtomic(path, JSON.stringify(data, null, 2))
}

/**
 * 合并快照时间线事件（去重）。
 * MIT licensed implementation.
 *
 * @param projectPath - 项目根路径
 * @param chapterNumber - 章节编号
 * @param timelineEvents - 要添加的事件列表
 */
export async function mergeSnapshotTimeline(
  projectPath: string,
  chapterNumber: number,
  timelineEvents: string[],
): Promise<void> {
  if (!timelineEvents || timelineEvents.length === 0) return

  await withProjectLock(`timeline:${normalizePath(projectPath)}`, async () => {
    const tl = await loadTimeline(projectPath)

    // 使用 Set 进行去重
    const existing = new Set(tl.entries.map((e) => `${e.chapterNumber}:${e.event}`))

    for (const event of timelineEvents) {
      const key = `${chapterNumber}:${event}`
      if (!existing.has(key)) {
        if (tl.serial === Number.MAX_SAFE_INTEGER) throw new Error("Timeline serial is exhausted")
        tl.serial++
        tl.entries.push({ chapterNumber, event })
        existing.add(key)
      }
    }

    tl.entries.sort((a, b) => a.chapterNumber - b.chapterNumber)
    await saveTimeline(projectPath, tl)
  })
}

/**
 * 移除指定章节的全部时间线事件（短锁 RMW，供删章联动清理）。
 * 文件缺失或无该章事件时零写盘并返回 false；坏文档或读错 fail-loud 上抛。
 */
export async function removeChapterTimelineEvents(
  projectPath: string,
  chapterNumber: number,
): Promise<boolean> {
  const pp = normalizePath(projectPath)
  return withProjectLock(`timeline:${pp}`, async () => {
    const tl = await loadTimeline(pp)
    const remaining = tl.entries.filter((e) => e.chapterNumber !== chapterNumber)
    if (remaining.length === tl.entries.length) return false
    if (tl.serial === Number.MAX_SAFE_INTEGER) throw new Error("Timeline serial is exhausted")
    tl.entries = remaining
    tl.serial++
    await saveTimeline(pp, tl)
    return true
  })
}

/**
 * 获取时间线事件（按章节排序）。
 * MIT licensed implementation.
 *
 * @param projectPath - 项目根路径
 * @returns 排序后的 TimelineEntry 列表
 */
export async function getTimelineEvents(
  projectPath: string,
): Promise<TimelineEntry[]> {
  const tl = await loadTimeline(projectPath)
  return tl.entries.slice().sort((a, b) => a.chapterNumber - b.chapterNumber)
}

/**
 * 保存作品自定义历法与章号锚点映射（短锁 RMW，写回 `.novel/timeline.json`）。
 */
export async function saveTimelineCalendar(
  projectPath: string,
  calendar: StoryCalendarConfig | null,
): Promise<TimelineFile> {
  const pp = normalizePath(projectPath)
  return withProjectLock(`timeline:${pp}`, async () => {
    const tl = await loadTimeline(pp)
    if (tl.serial === Number.MAX_SAFE_INTEGER) throw new Error("Timeline serial is exhausted")
    if (calendar === null) {
      delete tl.calendar
    } else {
      tl.calendar = sanitizeCalendarConfig(calendar)
    }
    tl.serial++
    await saveTimeline(pp, tl)
    return tl
  })
}

function matchesTimelineKey(
  item: TimelineEntry,
  chapterNumber: number,
  event: string,
  eventKey?: string,
): boolean {
  if (item.chapterNumber !== chapterNumber) return false
  const cleanKey = eventKey?.trim()
  if (cleanKey) return (item.eventKey?.trim() ?? "") === cleanKey
  return item.event === event
}

/**
 * 新增或更新单条故事年表事件（支持 `(chapterNumber, eventKey)` 幂等主键覆写与附加历法日期/纪元/重要度；短锁 RMW）。
 */
export async function upsertTimelineEntry(
  projectPath: string,
  entry: TimelineEntry,
  originalMatch?: { chapterNumber: number; event: string; eventKey?: string },
): Promise<TimelineFile> {
  const clean = sanitizeTimelineEntry(entry)
  if (!clean.event) throw new Error("Timeline event text cannot be empty")
  const pp = normalizePath(projectPath)
  return withProjectLock(`timeline:${pp}`, async () => {
    const tl = await loadTimeline(pp)
    if (tl.serial === Number.MAX_SAFE_INTEGER) throw new Error("Timeline serial is exhausted")
    const targetChapter = originalMatch?.chapterNumber ?? clean.chapterNumber
    const targetEvent = originalMatch?.event ?? clean.event
    const targetKey = originalMatch?.eventKey ?? clean.eventKey
    const idx = tl.entries.findIndex((item) =>
      matchesTimelineKey(item, targetChapter, targetEvent, targetKey),
    )
    if (idx >= 0) {
      tl.entries[idx] = clean
      tl.entries = tl.entries.filter(
        (item, i) =>
          i === idx ||
          !matchesTimelineKey(item, clean.chapterNumber, clean.event, clean.eventKey),
      )
    } else {
      const dupIdx = tl.entries.findIndex((item) =>
        matchesTimelineKey(item, clean.chapterNumber, clean.event, clean.eventKey),
      )
      if (dupIdx >= 0) {
        tl.entries[dupIdx] = clean
        tl.entries = tl.entries.filter(
          (item, i) =>
            i === dupIdx ||
            !matchesTimelineKey(item, clean.chapterNumber, clean.event, clean.eventKey),
        )
      } else {
        tl.entries.push(clean)
      }
    }
    tl.entries.sort((a, b) => a.chapterNumber - b.chapterNumber)
    tl.serial++
    await saveTimeline(pp, tl)
    return tl
  })
}

/**
 * 删除单条故事年表事件（短锁 RMW；未命中时零写盘返回 false）。
 */
export async function deleteTimelineEntry(
  projectPath: string,
  chapterNumber: number,
  event: string,
  eventKey?: string,
): Promise<boolean> {
  const pp = normalizePath(projectPath)
  return withProjectLock(`timeline:${pp}`, async () => {
    const tl = await loadTimeline(pp)
    const idx = tl.entries.findIndex((item) =>
      matchesTimelineKey(item, chapterNumber, event, eventKey),
    )
    if (idx < 0) return false
    if (tl.serial === Number.MAX_SAFE_INTEGER) throw new Error("Timeline serial is exhausted")
    tl.entries.splice(idx, 1)
    tl.serial++
    await saveTimeline(pp, tl)
    return true
  })
}

const MAX_TIMELINE_ANCHORS_IN_CONTEXT = 12
const MAX_TIMELINE_MAJOR_ENTRIES = 20
const MAX_TIMELINE_RECENT_ENTRIES = 15

/**
 * 将 `.novel/timeline.json`（含自定义作品历法与事件年表）格式化为紧凑上下文文本。
 * `beforeChapter` > 0 时仅包含已发生章节事件（防止未来章节剧透）；空文件返回 ""。
 */
export function formatTimelineFileForContext(
  file: TimelineFile | null | undefined,
  beforeChapter?: number,
): string {
  if (!file) return ""
  const lines: string[] = []
  const hasChapterGate =
    typeof beforeChapter === "number" && Number.isFinite(beforeChapter) && beforeChapter > 0

  if (file.calendar) {
    const cal = file.calendar
    const headerParts = [
      cal.calendarName?.trim() ? `历法：${cal.calendarName.trim()}` : "",
      cal.epochLabel?.trim() ? `纪元：${cal.epochLabel.trim()}` : "",
      cal.chapterUnitLabel?.trim() ? `章单位：${cal.chapterUnitLabel.trim()}` : "",
    ].filter(Boolean)
    if (headerParts.length > 0) {
      lines.push(headerParts.join("；"))
    }
    const anchors = (cal.anchors ?? [])
      .filter((a) => !hasChapterGate || a.chapterNumber <= beforeChapter!)
      .slice()
      .sort((a, b) => a.chapterNumber - b.chapterNumber)
      .slice(-MAX_TIMELINE_ANCHORS_IN_CONTEXT)
    if (anchors.length > 0) {
      const anchorStr = anchors
        .map((a) => {
          const eraPart = a.era?.trim() ? `${a.era.trim()}·` : ""
          return `第${a.chapterNumber}章=${eraPart}${a.calendarDate}`
        })
        .join(" / ")
      lines.push(`历法锚点：${anchorStr}`)
    }
  }

  const eligibleEntries = (file.entries ?? [])
    .filter((e) => e && typeof e.event === "string" && e.event.trim().length > 0)
    .filter((e) => !hasChapterGate || e.chapterNumber < beforeChapter!)
    .slice()
    .sort((a, b) => a.chapterNumber - b.chapterNumber)

  if (eligibleEntries.length > 0) {
    const major = eligibleEntries
      .filter((e) => e.importance === "turning_point" || e.importance === "major")
      .slice(-MAX_TIMELINE_MAJOR_ENTRIES)
    const recent = eligibleEntries.slice(-MAX_TIMELINE_RECENT_ENTRIES)
    const seen = new Set<string>()
    const merged: TimelineEntry[] = []
    for (const item of [...major, ...recent]) {
      const key = `${item.chapterNumber}:${item.event}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
    merged.sort((a, b) => a.chapterNumber - b.chapterNumber)
    for (const item of merged) {
      const dateTags = [item.era?.trim(), item.calendarLabel?.trim()].filter(Boolean).join("·")
      const datePrefix = dateTags ? `[${dateTags}]` : ""
      lines.push(`第${item.chapterNumber}章${datePrefix}：${item.event.trim()}`)
    }
  }

  return lines.join("\n")
}