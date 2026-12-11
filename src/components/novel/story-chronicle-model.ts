// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * story-chronicle-model.ts — 双轨故事年表（世界纪年轨 + 正文故事轨 + 自定义历法映射）纯模型。
 *
 * 零 IO、零硬编码 CJK；遵循 QMAI 诚实性契约：
 * - 单条事件显式填写历法日期或精确命中历法锚点章时标记 `exact: true`；
 * - 未精确命中时仅诚实展示「自第 N 章锚点起所属区间」（`exact: false`），绝不伪造插值日期。
 */

import type {
  StoryCalendarAnchor,
  StoryCalendarConfig,
  TimelineEntry,
  TimelineEventImportance,
} from "@/lib/novel"
import type { WorldTimelineEvent } from "./world-history-timeline"

export type ChronicleTrackFilter = "dual" | "world" | "story"
export type ChronicleImportanceFilter = "all" | "major_plus" | "turning_point"

export interface ResolvedCalendarSpan {
  readonly label: string
  readonly era?: string
  readonly exact: boolean
  readonly anchorChapter?: number
}

export interface ChronicleStoryEvent {
  readonly id: string
  readonly chapterNumber: number
  readonly event: string
  readonly importance: TimelineEventImportance
  readonly calendar: ResolvedCalendarSpan | null
  readonly rawEntry: TimelineEntry
}

export interface ChronicleKpis {
  readonly worldEventsCount: number
  readonly storyEventsCount: number
  readonly turningPointCount: number
  readonly anchorCount: number
  readonly coveredChapters: number
}

export interface ChronicleStoryFilterOptions {
  readonly search: string
  readonly importance: ChronicleImportanceFilter
  readonly rangeFrom: string
  readonly rangeTo: string
  readonly era: string
}

export function createDefaultCalendarConfig(): StoryCalendarConfig {
  return {
    calendarName: "",
    epochLabel: "",
    chapterUnitLabel: "",
    anchors: [],
  }
}

export function resolveCalendarForChapter(
  chapterNumber: number,
  entry: Pick<TimelineEntry, "calendarLabel" | "era">,
  calendar?: StoryCalendarConfig,
): ResolvedCalendarSpan | null {
  const explicitLabel = entry.calendarLabel?.trim()
  const explicitEra = entry.era?.trim()
  if (explicitLabel) {
    return {
      label: explicitLabel,
      ...(explicitEra ? { era: explicitEra } : {}),
      exact: true,
      anchorChapter: chapterNumber,
    }
  }
  const anchors = calendar?.anchors ?? []
  if (anchors.length === 0) {
    return explicitEra ? { label: explicitEra, era: explicitEra, exact: true } : null
  }
  const sorted = anchors.slice().sort((a, b) => a.chapterNumber - b.chapterNumber)
  let matched: StoryCalendarAnchor | null = null
  for (const anchor of sorted) {
    if (anchor.chapterNumber <= chapterNumber) {
      matched = anchor
    } else {
      break
    }
  }
  if (!matched) {
    return explicitEra ? { label: explicitEra, era: explicitEra, exact: true } : null
  }
  const era = explicitEra || matched.era
  return {
    label: matched.calendarDate,
    ...(era ? { era } : {}),
    exact: matched.chapterNumber === chapterNumber,
    anchorChapter: matched.chapterNumber,
  }
}

export function buildChronicleStoryEvents(
  entries: readonly TimelineEntry[],
  calendar?: StoryCalendarConfig,
): ChronicleStoryEvent[] {
  return entries
    .slice()
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
    .map((entry, idx) => ({
      id: `${entry.chapterNumber}-${idx}-${entry.event.slice(0, 20)}`,
      chapterNumber: entry.chapterNumber,
      event: entry.event,
      importance: entry.importance ?? "minor",
      calendar: resolveCalendarForChapter(entry.chapterNumber, entry, calendar),
      rawEntry: entry,
    }))
}

export function filterChronicleWorldEvents(
  events: readonly WorldTimelineEvent[],
  search: string,
  era: string,
): WorldTimelineEvent[] {
  const q = search.trim().toLowerCase()
  const eraLower = era.trim().toLowerCase()
  return events.filter((ev) => {
    if (eraLower && ev.era.toLowerCase() !== eraLower) return false
    if (!q) return true
    return `${ev.era}\n${ev.title}\n${ev.detail}`.toLowerCase().includes(q)
  })
}

export function filterChronicleStoryEvents(
  events: readonly ChronicleStoryEvent[],
  opts: ChronicleStoryFilterOptions,
): ChronicleStoryEvent[] {
  const q = opts.search.trim().toLowerCase()
  const eraLower = opts.era.trim().toLowerCase()
  const parsedFrom = opts.rangeFrom.trim() === "" ? -Infinity : Number(opts.rangeFrom)
  const parsedTo = opts.rangeTo.trim() === "" ? Infinity : Number(opts.rangeTo)
  const fromNum = Number.isNaN(parsedFrom) ? -Infinity : parsedFrom
  const toNum = Number.isNaN(parsedTo) ? Infinity : parsedTo

  return events.filter((item) => {
    if (item.chapterNumber < fromNum || item.chapterNumber > toNum) return false
    if (opts.importance === "turning_point" && item.importance !== "turning_point") return false
    if (opts.importance === "major_plus" && item.importance === "minor") return false
    if (eraLower && (item.calendar?.era ?? "").toLowerCase() !== eraLower) return false
    if (!q) return true
    const corpus = `${item.event}\n${item.calendar?.label ?? ""}\n${item.calendar?.era ?? ""}`.toLowerCase()
    return corpus.includes(q)
  })
}

export function collectDistinctEras(
  worldEvents: readonly WorldTimelineEvent[],
  storyEvents: readonly ChronicleStoryEvent[],
  calendar?: StoryCalendarConfig,
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (raw?: string) => {
    const trimmed = raw?.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }
  for (const ev of worldEvents) add(ev.era)
  for (const anchor of calendar?.anchors ?? []) add(anchor.era)
  for (const ev of storyEvents) add(ev.calendar?.era)
  return out
}

export function buildChronicleKpis(
  worldEvents: readonly WorldTimelineEvent[],
  storyEvents: readonly ChronicleStoryEvent[],
  calendar?: StoryCalendarConfig,
): ChronicleKpis {
  const chapters = new Set(storyEvents.map((e) => e.chapterNumber))
  return {
    worldEventsCount: worldEvents.length,
    storyEventsCount: storyEvents.length,
    turningPointCount: storyEvents.filter((e) => e.importance === "turning_point").length,
    anchorCount: calendar?.anchors.length ?? 0,
    coveredChapters: chapters.size,
  }
}

export function upsertCalendarAnchor(
  calendar: StoryCalendarConfig,
  anchor: StoryCalendarAnchor,
): StoryCalendarConfig {
  const ch = Math.trunc(anchor.chapterNumber)
  const cleanDate = anchor.calendarDate.trim()
  if (!Number.isSafeInteger(ch) || ch <= 0 || !cleanDate) return calendar
  const filtered = calendar.anchors.filter((a) => a.chapterNumber !== ch)
  const nextAnchor: StoryCalendarAnchor = {
    chapterNumber: ch,
    calendarDate: cleanDate,
    ...(anchor.era?.trim() ? { era: anchor.era.trim() } : {}),
    ...(anchor.note?.trim() ? { note: anchor.note.trim() } : {}),
  }
  return {
    ...calendar,
    anchors: [...filtered, nextAnchor].sort((a, b) => a.chapterNumber - b.chapterNumber),
  }
}

export function removeCalendarAnchor(
  calendar: StoryCalendarConfig,
  chapterNumber: number,
): StoryCalendarConfig {
  return {
    ...calendar,
    anchors: calendar.anchors.filter((a) => a.chapterNumber !== chapterNumber),
  }
}
