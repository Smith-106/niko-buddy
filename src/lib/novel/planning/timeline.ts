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
  if (typeof raw !== "string" || !raw.trim()) {
    return { version: 1, entries: [], serial: 0, updatedAt: "" }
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

function normalizeTimelineEventForMatch(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s，。！？、；："'“”‘’「」『』（）()【】\[\]—–\-,.!?;:]+/g, "")
}

function buildCharBigrams(text: string): Set<string> {
  const chars = [...text]
  const set = new Set<string>()
  if (chars.length <= 1) {
    if (chars.length === 1) set.add(chars[0]!)
    return set
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    set.add(chars[i]! + chars[i + 1]!)
  }
  return set
}

function timelineEventDiceSimilarity(a: string, b: string): number {
  const na = normalizeTimelineEventForMatch(a)
  const nb = normalizeTimelineEventForMatch(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return 0.9
  const ba = buildCharBigrams(na)
  const bb = buildCharBigrams(nb)
  let intersect = 0
  for (const tok of ba) {
    if (bb.has(tok)) intersect += 1
  }
  return (2 * intersect) / (ba.size + bb.size)
}

/** 派生稳定事件键（归一化前 24 字符核心干），用于快照重提取幂等合并（#139.5）。 */
export function deriveSnapshotTimelineEventKey(chapterNumber: number, event: string): string {
  const norm = normalizeTimelineEventForMatch(event)
  return `snap:ch${chapterNumber}:${norm.slice(0, 24)}`
}

const TIMELINE_SIMILARITY_MERGE_THRESHOLD = 0.65

/**
 * 一次性纯函数去重整理 helper（#139.5）：
 * 对同章精确重复、同 `eventKey` 或高相似度改写复述事件（Dice >= 0.65）归并保留更完整描述，按章号升序返回。
 */
export function dedupeTimelineEntries(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const out: TimelineEntry[] = []
  for (const entry of entries) {
    const cleanEvent = entry.event.trim()
    if (!cleanEvent) continue
    const matchIdx = out.findIndex((existing) => {
      if (existing.chapterNumber !== entry.chapterNumber) return false
      if (entry.eventKey && existing.eventKey && entry.eventKey === existing.eventKey) return true
      if (existing.event.trim() === cleanEvent) return true
      return timelineEventDiceSimilarity(existing.event, cleanEvent) >= TIMELINE_SIMILARITY_MERGE_THRESHOLD
    })
    if (matchIdx >= 0) {
      const prev = out[matchIdx]!
      // 保留信息量更完整（更长）的描述并合并可选元数据
      if (cleanEvent.length >= prev.event.trim().length) {
        out[matchIdx] = {
          ...prev,
          ...entry,
          event: cleanEvent,
        }
      }
      continue
    }
    out.push({ ...entry, event: cleanEvent })
  }
  out.sort((a, b) => a.chapterNumber - b.chapterNumber)
  return out
}

/** 一次性去重整理 `.novel/timeline.json`（短锁 RMW，返回清除的重复条数，#139.5）。 */
export async function dedupeTimelineStore(
  projectPath: string,
): Promise<{ beforeCount: number; afterCount: number; removedCount: number }> {
  const pp = normalizePath(projectPath)
  return withProjectLock(`timeline:${pp}`, async () => {
    const tl = await loadTimeline(pp)
    const beforeCount = tl.entries.length
    const deduped = dedupeTimelineEntries(tl.entries)
    const removedCount = Math.max(0, beforeCount - deduped.length)
    if (removedCount > 0) {
      if (tl.serial === Number.MAX_SAFE_INTEGER) throw new Error("Timeline serial is exhausted")
      tl.entries = deduped
      tl.serial++
      await saveTimeline(pp, tl)
    }
    return { beforeCount, afterCount: deduped.length, removedCount }
  })
}

/** 创建空的时间线存储结构（供 PROJECTION_REGISTRY 折叠与重建复用，#162.4）。 */
export function createEmptyTimelineFile(ctx?: { now?: string }): TimelineFile {
  return { version: 1, entries: [], serial: 0, updatedAt: ctx?.now ?? "" }
}

function isManualTimelineEntry(entry: TimelineEntry): boolean {
  if (entry.calendarLabel?.trim() || entry.era?.trim()) return true
  if (entry.importance && entry.importance !== "minor") return true
  if (entry.eventKey && !entry.eventKey.startsWith("snap:")) return true
  return false
}

/**
 * #162.4：纯函数折叠单章快照的 `timelineEvents` 到 `TimelineFile`。
 * 先移除该章既有快照派生条目（保留人工/带历法或非 `snap:` 主键的条目），再写入新条目并按章号升序，
 * 确保重提交修改或清空 `timelineEvents` 时彻底清除该章过时时间线事件。
 */
export function applySnapshotToTimelineFile(
  store: TimelineFile,
  snapshot: { chapterNumber: number; timelineEvents?: readonly string[] },
  ctx?: { now?: string },
): TimelineFile {
  const ch = snapshot.chapterNumber
  const kept = (store.entries ?? []).filter(
    (e) => e.chapterNumber !== ch || isManualTimelineEntry(e),
  )
  const nextEntries = [...kept]
  for (const rawEvent of snapshot.timelineEvents ?? []) {
    const event = rawEvent.trim()
    if (!event) continue
    const eventKey = deriveSnapshotTimelineEventKey(ch, event)
    const dupIdx = nextEntries.findIndex(
      (e) =>
        e.chapterNumber === ch &&
        (e.event === event ||
          (e.eventKey && e.eventKey === eventKey) ||
          timelineEventDiceSimilarity(e.event, event) >= TIMELINE_SIMILARITY_MERGE_THRESHOLD),
    )
    if (dupIdx >= 0) {
      const prev = nextEntries[dupIdx]!
      if (!isManualTimelineEntry(prev)) {
        nextEntries[dupIdx] = { ...prev, event, eventKey }
      }
      continue
    }
    nextEntries.push({ chapterNumber: ch, event, eventKey })
  }
  nextEntries.sort((a, b) => a.chapterNumber - b.chapterNumber)
  return {
    version: 1,
    entries: nextEntries,
    serial: store.serial,
    updatedAt: ctx?.now ?? store.updatedAt,
    ...(store.calendar ? { calendar: store.calendar } : {}),
  }
}

/**
 * #162.4：重建/漂移校验时保留 `.novel/timeline.json` 的手工历法配置、递增 `serial` 与人工年表条目，
 * 同时让快照派生条目完全以 committed snapshots 重放为准（清除错误历史事件）。
 */
export function preserveManualTimelineOverlay(
  live: TimelineFile | null,
  replayed: TimelineFile,
): TimelineFile {
  if (!live) return replayed
  const manualEntries = (live.entries ?? []).filter(isManualTimelineEntry)
  const merged = [...replayed.entries]
  for (const entry of manualEntries) {
    const exists = merged.some(
      (e) =>
        e.chapterNumber === entry.chapterNumber &&
        ((entry.eventKey && e.eventKey === entry.eventKey) || e.event === entry.event),
    )
    if (!exists) merged.push(entry)
  }
  merged.sort((a, b) => a.chapterNumber - b.chapterNumber)
  return {
    version: 1,
    entries: merged,
    serial: live.serial,
    updatedAt: replayed.updatedAt || live.updatedAt,
    ...(live.calendar ? { calendar: live.calendar } : {}),
  }
}

/** #162.4：供 PROJECTION_REGISTRY 落盘使用的时间线写回入口（短锁原子写，保留 serial 与 calendar）。 */
export async function saveTimelineFromProjection(
  projectPath: string,
  data: TimelineFile,
): Promise<void> {
  const pp = normalizePath(projectPath)
  await withProjectLock(`timeline:${pp}`, async () => {
    const toWrite: TimelineFile = {
      version: 1,
      entries: [...(data.entries ?? [])].sort((a, b) => a.chapterNumber - b.chapterNumber),
      serial: Number.isSafeInteger(data.serial) && data.serial >= 0 ? data.serial : 0,
      updatedAt: data.updatedAt || todayStamp(),
      ...(data.calendar ? { calendar: data.calendar } : {}),
    }
    await writeFileAtomic(timelinePath(pp), JSON.stringify(toWrite, null, 2))
  })
}

/**
 * 合并快照时间线事件（同章精确/稳定 eventKey/高相似度幂等合并，防重提取无限双写，#139.5）。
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
  options?: { attachStableEventKey?: boolean },
): Promise<void> {
  if (!timelineEvents || timelineEvents.length === 0) return

  await withProjectLock(`timeline:${normalizePath(projectPath)}`, async () => {
    const tl = await loadTimeline(projectPath)
    let mutated = false

    for (const rawEvent of timelineEvents) {
      const event = rawEvent.trim()
      if (!event) continue
      const candidateKey = deriveSnapshotTimelineEventKey(chapterNumber, event)
      const existingIdx = tl.entries.findIndex((e) => {
        if (e.chapterNumber !== chapterNumber) return false
        if (e.event === event) return true
        if (e.eventKey && e.eventKey === candidateKey) return true
        return timelineEventDiceSimilarity(e.event, event) >= TIMELINE_SIMILARITY_MERGE_THRESHOLD
      })
      if (existingIdx >= 0) {
        const existingEntry = tl.entries[existingIdx]!
        if (existingEntry.event !== event) {
          if (tl.serial === Number.MAX_SAFE_INTEGER) throw new Error("Timeline serial is exhausted")
          tl.serial++
          tl.entries[existingIdx] = {
            ...existingEntry,
            event,
            ...(options?.attachStableEventKey ? { eventKey: candidateKey } : {}),
          }
          mutated = true
        }
        continue
      }
      if (tl.serial === Number.MAX_SAFE_INTEGER) throw new Error("Timeline serial is exhausted")
      tl.serial++
      tl.entries.push({
        chapterNumber,
        event,
        ...(options?.attachStableEventKey ? { eventKey: candidateKey } : {}),
      })
      mutated = true
    }

    if (mutated) {
      tl.entries.sort((a, b) => a.chapterNumber - b.chapterNumber)
      await saveTimeline(projectPath, tl)
    }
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