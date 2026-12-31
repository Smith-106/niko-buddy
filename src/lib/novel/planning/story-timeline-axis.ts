// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * story-timeline-axis.ts — 非线性叙事双时间轴元模型（`timelineMode`）与只读故事时钟推演器（Issue #174）。
 *
 * 设计红线：
 * - 字段严格命名为 `timelineMode`（规避 `beat-model.ts` 已占用的 `narrativeMode`）；
 * - 100% 纯函数、零 I/O、零 LLM、零新 `.novel/*.json` 真源，复用 `.novel/timeline.json` 既有 `StoryCalendarConfig`；
 * - 未配置历法或未标注 `timelineMode` 的旧项目 100% 无损退化为 `mainline`；
 * - `flashback` / `sidestory` 阻断覆写主线 `characterStates` head，防止回忆/番外污染主线最新态。
 */

import type { StoryCalendarAnchor, StoryCalendarConfig, TimelineEntry, TimelineFile } from "./timeline"
import type { ChapterSeasonDateAnchor, SeasonName } from "./volume-production-kit"

export type StoryTimelineMode = "mainline" | "flashback" | "interlude" | "sidestory"

export interface ChapterTimelineMeta {
  readonly timelineMode: StoryTimelineMode
  readonly storyDayOffset?: number
  readonly storyDateLabel?: string
  readonly isExplicitMode: boolean
  readonly blocksMainlineHeadWrite: boolean
}

export interface StoryDeadlineInput {
  readonly id?: string
  readonly title: string
  readonly targetChapter?: number
  readonly targetStoryDay?: number
  readonly targetDateLabel?: string
}

export interface StoryCharacterAgeInput {
  readonly characterName: string
  readonly baseAge?: number
  readonly birthStoryYear?: number
}

export interface DerivedCharacterAge {
  readonly characterName: string
  readonly age: number
  readonly source: "birth_story_year" | "base_age_offset" | "base_age_static"
}

export type StoryCountdownUrgency = "overdue" | "due_now" | "imminent" | "upcoming"
export type StoryCountdownUnit = "days" | "chapters"

export interface StoryCountdownItem {
  readonly id: string
  readonly title: string
  readonly remainingValue: number
  readonly unit: StoryCountdownUnit
  readonly urgency: StoryCountdownUrgency
  readonly targetDateLabel?: string
  readonly source: "explicit" | "timeline"
}

export interface DeriveStoryClockInput {
  readonly currentChapter: number
  readonly chapterFrontmatter?: Readonly<Record<string, unknown>> | string | null
  readonly timelineMode?: StoryTimelineMode
  readonly storyDayOffset?: number
  readonly timelineFile?: TimelineFile | null
  readonly calendar?: StoryCalendarConfig | null
  readonly seasonAnchors?: readonly { readonly chapter: number; readonly seasonAnchor: ChapterSeasonDateAnchor }[]
  readonly currentStoryYear?: number
  readonly currentStoryDay?: number
  readonly characterAges?: readonly StoryCharacterAgeInput[]
  readonly deadlines?: readonly StoryDeadlineInput[]
  readonly maxCountdowns?: number
}

export interface StoryClockSummary {
  readonly currentChapter: number
  readonly meta: ChapterTimelineMeta
  readonly hasCalendarConfig: boolean
  readonly usesChapterFallbackLabel: boolean
  readonly calendarName?: string
  readonly eraLabel?: string
  readonly calendarDateLabel: string
  readonly season: SeasonName | null
  readonly seasonLabel: string | null
  readonly climateHint: string | null
  readonly effectiveStoryDay?: number
  readonly derivedAges: readonly DerivedCharacterAge[]
  readonly countdowns: readonly StoryCountdownItem[]
}

const MODE_ALIAS_MAP: Readonly<Record<string, StoryTimelineMode>> = {
  mainline: "mainline",
  main: "mainline",
  主线: "mainline",
  flashback: "flashback",
  memory: "flashback",
  回忆: "flashback",
  闪回: "flashback",
  倒叙: "flashback",
  interlude: "interlude",
  插叙: "interlude",
  过场: "interlude",
  间章: "interlude",
  sidestory: "sidestory",
  side_story: "sidestory",
  "side-story": "sidestory",
  spinoff: "sidestory",
  番外: "sidestory",
  外传: "sidestory",
  支线: "sidestory",
}

const SEASON_LABELS: Readonly<Record<SeasonName, string>> = {
  spring: "春季",
  summer: "夏季",
  autumn: "秋季",
  winter: "冬季",
}

const SEASON_CLIMATE_HINTS: Readonly<Record<SeasonName, string>> = {
  spring: "春季 · 昼渐长，注意春寒/雨水与万物复苏细节",
  summer: "夏季 · 暑热多雨，注意衣物轻薄、日照时长与雷阵雨约束",
  autumn: "秋季 · 凉燥霜降，注意落叶寒意与入夜降温细节",
  winter: "冬季 · 严寒昼短，注意御寒着装、霜雪封路与炭火取暖",
}

const SEASON_KEYWORD_RULES: ReadonlyArray<{ readonly season: SeasonName; readonly pattern: RegExp }> = [
  { season: "spring", pattern: /春|正月|二月|三月|孟春|仲春|季春|立春|雨水|惊蛰|春分|清明|谷雨/ },
  { season: "summer", pattern: /夏|四月|五月|六月|孟夏|仲夏|季夏|立夏|小满|芒种|夏至|小暑|大暑|酷暑/ },
  { season: "autumn", pattern: /秋|七月|八月|九月|孟秋|仲秋|季秋|立秋|处暑|白露|秋分|寒露|霜降|中秋/ },
  { season: "winter", pattern: /冬|十月|十一月|十二月|腊月|孟冬|仲冬|季冬|立冬|小雪|大雪|冬至|小寒|大寒|寒冬|隆冬/ },
]

const TIMELINE_DEADLINE_RE = /约定|之约|期限|限期|大比|考核|倒计时|决战|启程|婚期|截期|会盟/
const FRONTMATTER_BLOCK_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const DEFAULT_MAX_COUNTDOWNS = 3

function normalizeTimelineMode(raw: unknown): StoryTimelineMode | null {
  if (typeof raw !== "string") return null
  const key = raw.trim().toLowerCase()
  return key ? (MODE_ALIAS_MAP[key] ?? null) : null
}

function parseFiniteInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw)
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return undefined
}

function cleanOptionalText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function parseFrontmatterStringFields(markdown: string): Record<string, string> {
  const normalized = markdown.replace(/^\uFEFF/, "")
  const match = FRONTMATTER_BLOCK_RE.exec(normalized)
  if (!match) return {}
  const fields: Record<string, string> = {}
  const lines = match[1]!.split(/\r?\n/)
  for (const line of lines) {
    const idx = line.indexOf(":")
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const val = stripYamlQuotes(line.slice(idx + 1))
    if (key && val) fields[key] = val
  }
  return fields
}

/**
 * 判定该时间轴模式是否应阻断覆写主线 `characterStates` head。
 * `flashback`（回忆/闪回）与 `sidestory`（番外/支线）返回 `true`；
 * `mainline` / `interlude` / 未配置旧项目缺省返回 `false`。
 */
export function shouldBlockMainlineHeadWrite(mode?: StoryTimelineMode | null): boolean {
  return mode === "flashback" || mode === "sidestory"
}

/**
 * 从章节 frontmatter 对象或 Markdown 头部解析 `timelineMode` 与 `storyDayOffset`。
 * 未标注或非法取值时 100% 退化为 `mainline`。
 */
export function parseChapterTimelineMeta(
  input?: Readonly<Record<string, unknown>> | string | null,
): ChapterTimelineMeta {
  const source: Readonly<Record<string, unknown>> =
    typeof input === "string"
      ? parseFrontmatterStringFields(input)
      : input && typeof input === "object"
        ? input
        : {}

  const parsedMode = normalizeTimelineMode(source.timelineMode ?? source.timeline_mode)
  const timelineMode: StoryTimelineMode = parsedMode ?? "mainline"
  const storyDayOffset = parseFiniteInt(source.storyDayOffset ?? source.story_day_offset)
  const storyDateLabel = cleanOptionalText(source.storyDateLabel ?? source.story_date_label)

  return {
    timelineMode,
    ...(storyDayOffset !== undefined ? { storyDayOffset } : {}),
    ...(storyDateLabel !== undefined ? { storyDateLabel } : {}),
    isExplicitMode: parsedMode !== null,
    blocksMainlineHeadWrite: shouldBlockMainlineHeadWrite(timelineMode),
  }
}

function findLatestCalendarAnchor(
  anchors: readonly StoryCalendarAnchor[] | undefined,
  currentChapter: number,
): StoryCalendarAnchor | undefined {
  if (!anchors || anchors.length === 0) return undefined
  let best: StoryCalendarAnchor | undefined
  for (const anchor of anchors) {
    if (anchor.chapterNumber <= currentChapter) {
      if (!best || anchor.chapterNumber >= best.chapterNumber) best = anchor
    }
  }
  return best
}

function findLatestTimelineLabelEntry(
  entries: readonly TimelineEntry[] | undefined,
  currentChapter: number,
): TimelineEntry | undefined {
  if (!entries || entries.length === 0) return undefined
  let best: TimelineEntry | undefined
  for (const entry of entries) {
    if (entry.chapterNumber <= currentChapter && cleanOptionalText(entry.calendarLabel)) {
      if (!best || entry.chapterNumber >= best.chapterNumber) best = entry
    }
  }
  return best
}

function findLatestSeasonAnchor(
  anchors: readonly { readonly chapter: number; readonly seasonAnchor: ChapterSeasonDateAnchor }[] | undefined,
  currentChapter: number,
): ChapterSeasonDateAnchor | undefined {
  if (!anchors || anchors.length === 0) return undefined
  let bestChapter = -1
  let best: ChapterSeasonDateAnchor | undefined
  for (const item of anchors) {
    if (item.chapter <= currentChapter && item.chapter >= bestChapter) {
      bestChapter = item.chapter
      best = item.seasonAnchor
    }
  }
  return best
}

function inferSeasonFromDateLabel(label: string): SeasonName | null {
  for (const rule of SEASON_KEYWORD_RULES) {
    if (rule.pattern.test(label)) return rule.season
  }
  return null
}

function inferSeasonFromStoryDay(dayIndex: number | undefined): SeasonName | null {
  if (dayIndex === undefined || !Number.isFinite(dayIndex)) return null
  const normalizedDay = ((Math.trunc(dayIndex) % 360) + 360) % 360
  const bucket = Math.floor(normalizedDay / 90)
  const seasons: readonly SeasonName[] = ["spring", "summer", "autumn", "winter"]
  return seasons[bucket] ?? null
}

function deriveCharacterAgesReadOnly(
  inputs: readonly StoryCharacterAgeInput[] | undefined,
  currentStoryYear: number | undefined,
  effectiveStoryDay: number | undefined,
): DerivedCharacterAge[] {
  if (!inputs || inputs.length === 0) return []
  const out: DerivedCharacterAge[] = []
  for (const item of inputs) {
    const name = cleanOptionalText(item.characterName)
    if (!name) continue
    if (
      item.birthStoryYear !== undefined
      && Number.isFinite(item.birthStoryYear)
      && currentStoryYear !== undefined
      && Number.isFinite(currentStoryYear)
    ) {
      out.push({
        characterName: name,
        age: Math.max(0, Math.trunc(currentStoryYear) - Math.trunc(item.birthStoryYear)),
        source: "birth_story_year",
      })
      continue
    }
    if (item.baseAge !== undefined && Number.isFinite(item.baseAge)) {
      const yearDelta = effectiveStoryDay !== undefined ? Math.floor(effectiveStoryDay / 365) : 0
      out.push({
        characterName: name,
        age: Math.max(0, Math.trunc(item.baseAge) + yearDelta),
        source: effectiveStoryDay !== undefined ? "base_age_offset" : "base_age_static",
      })
    }
  }
  return out
}

function classifyCountdownUrgency(
  remainingValue: number,
  unit: StoryCountdownUnit,
): StoryCountdownUrgency {
  if (remainingValue < 0) return "overdue"
  if (remainingValue === 0) return "due_now"
  const imminentCap = unit === "days" ? 7 : 3
  return remainingValue <= imminentCap ? "imminent" : "upcoming"
}

const URGENCY_RANK: Readonly<Record<StoryCountdownUrgency, number>> = {
  overdue: 0,
  due_now: 1,
  imminent: 2,
  upcoming: 3,
}

function collectExplicitCountdowns(
  deadlines: readonly StoryDeadlineInput[] | undefined,
  currentChapter: number,
  effectiveStoryDay: number | undefined,
): StoryCountdownItem[] {
  if (!deadlines || deadlines.length === 0) return []
  const items: StoryCountdownItem[] = []
  deadlines.forEach((dl, idx) => {
    const title = cleanOptionalText(dl.title)
    if (!title) return
    const id = cleanOptionalText(dl.id) ?? `deadline-${idx + 1}`
    const targetDateLabel = cleanOptionalText(dl.targetDateLabel)
    if (
      dl.targetStoryDay !== undefined
      && Number.isFinite(dl.targetStoryDay)
      && effectiveStoryDay !== undefined
    ) {
      const remainingValue = Math.trunc(dl.targetStoryDay) - effectiveStoryDay
      items.push({
        id,
        title,
        remainingValue,
        unit: "days",
        urgency: classifyCountdownUrgency(remainingValue, "days"),
        ...(targetDateLabel ? { targetDateLabel } : {}),
        source: "explicit",
      })
      return
    }
    if (dl.targetChapter !== undefined && Number.isFinite(dl.targetChapter)) {
      const remainingValue = Math.trunc(dl.targetChapter) - currentChapter
      items.push({
        id,
        title,
        remainingValue,
        unit: "chapters",
        urgency: classifyCountdownUrgency(remainingValue, "chapters"),
        ...(targetDateLabel ? { targetDateLabel } : {}),
        source: "explicit",
      })
    }
  })
  return items
}

function collectTimelineCountdowns(
  entries: readonly TimelineEntry[] | undefined,
  currentChapter: number,
): StoryCountdownItem[] {
  if (!entries || entries.length === 0) return []
  const items: StoryCountdownItem[] = []
  for (const entry of entries) {
    if (entry.chapterNumber <= currentChapter) continue
    const title = cleanOptionalText(entry.event)
    if (!title) continue
    const isTracked =
      entry.importance === "turning_point"
      || entry.importance === "major"
      || TIMELINE_DEADLINE_RE.test(title)
    if (!isTracked) continue
    const remainingValue = entry.chapterNumber - currentChapter
    const targetDateLabel = cleanOptionalText(entry.calendarLabel)
    items.push({
      id: entry.eventKey ? `tl:${entry.eventKey}` : `tl:ch${entry.chapterNumber}:${title.slice(0, 12)}`,
      title,
      remainingValue,
      unit: "chapters",
      urgency: classifyCountdownUrgency(remainingValue, "chapters"),
      ...(targetDateLabel ? { targetDateLabel } : {}),
      source: "timeline",
    })
  }
  return items
}

function resolveEffectiveMeta(input: DeriveStoryClockInput): ChapterTimelineMeta {
  const parsed = parseChapterTimelineMeta(input.chapterFrontmatter)
  const timelineMode = input.timelineMode ?? parsed.timelineMode
  const storyDayOffset =
    input.storyDayOffset !== undefined && Number.isFinite(input.storyDayOffset)
      ? Math.trunc(input.storyDayOffset)
      : parsed.storyDayOffset
  return {
    timelineMode,
    ...(storyDayOffset !== undefined ? { storyDayOffset } : {}),
    ...(parsed.storyDateLabel !== undefined ? { storyDateLabel: parsed.storyDateLabel } : {}),
    isExplicitMode: input.timelineMode !== undefined || parsed.isExplicitMode,
    blocksMainlineHeadWrite: shouldBlockMainlineHeadWrite(timelineMode),
  }
}

function resolveEffectiveStoryDay(
  currentStoryDay: number | undefined,
  seasonAnchor: ChapterSeasonDateAnchor | undefined,
  storyDayOffset: number | undefined,
): number | undefined {
  const baseDay =
    currentStoryDay !== undefined && Number.isFinite(currentStoryDay)
      ? Math.trunc(currentStoryDay)
      : seasonAnchor !== undefined && Number.isFinite(seasonAnchor.dayIndex)
        ? Math.trunc(seasonAnchor.dayIndex)
        : undefined
  if (baseDay !== undefined) {
    return baseDay + (storyDayOffset ?? 0)
  }
  return storyDayOffset
}

function resolveCalendarDisplay(
  input: DeriveStoryClockInput,
  currentChapter: number,
  meta: ChapterTimelineMeta,
  matchedSeasonAnchor: ChapterSeasonDateAnchor | undefined,
): {
  hasCalendarConfig: boolean
  usesChapterFallbackLabel: boolean
  calendarName?: string
  eraLabel?: string
  calendarDateLabel: string
} {
  const calendar = input.calendar ?? input.timelineFile?.calendar ?? null
  const calendarName = cleanOptionalText(calendar?.calendarName)
  const hasCalendarConfig = Boolean(calendar && (calendarName || calendar.anchors.length > 0))
  const matchedAnchor = findLatestCalendarAnchor(calendar?.anchors, currentChapter)
  const matchedEntry = findLatestTimelineLabelEntry(input.timelineFile?.entries, currentChapter)
  const customChapterUnit = cleanOptionalText(calendar?.chapterUnitLabel)
  const unitLabel = customChapterUnit ?? "章"
  const explicitDateLabel =
    meta.storyDateLabel
    ?? cleanOptionalText(matchedAnchor?.calendarDate)
    ?? cleanOptionalText(matchedSeasonAnchor?.label)
    ?? cleanOptionalText(matchedEntry?.calendarLabel)
  const usesChapterFallbackLabel = explicitDateLabel === undefined && customChapterUnit === undefined
  const calendarDateLabel = explicitDateLabel ?? `第 ${currentChapter} ${unitLabel}`
  const eraLabel =
    cleanOptionalText(matchedAnchor?.era)
    ?? cleanOptionalText(matchedEntry?.era)
    ?? cleanOptionalText(calendar?.epochLabel)
  return {
    hasCalendarConfig,
    usesChapterFallbackLabel,
    ...(calendarName ? { calendarName } : {}),
    ...(eraLabel ? { eraLabel } : {}),
    calendarDateLabel,
  }
}

function buildSortedCountdowns(
  input: DeriveStoryClockInput,
  currentChapter: number,
  effectiveStoryDay: number | undefined,
): StoryCountdownItem[] {
  const maxCountdowns =
    input.maxCountdowns !== undefined && Number.isFinite(input.maxCountdowns)
      ? Math.max(0, Math.trunc(input.maxCountdowns))
      : DEFAULT_MAX_COUNTDOWNS
  const all = [
    ...collectExplicitCountdowns(input.deadlines, currentChapter, effectiveStoryDay),
    ...collectTimelineCountdowns(input.timelineFile?.entries, currentChapter),
  ].sort((a, b) => {
    const rankDiff = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency]
    if (rankDiff !== 0) return rankDiff
    if (a.source !== b.source) return a.source === "explicit" ? -1 : 1
    return a.remainingValue - b.remainingValue
  })
  return all.slice(0, maxCountdowns)
}

/**
 * 复用 `.novel/timeline.json` 既有 `StoryCalendarConfig` 与章节元数据，
 * 确定性派生只读故事时钟摘要（历法日期、季节气候约束、派生年龄、临期约定倒计时与主线头态保护状态）。
 */
export function deriveStoryClockSummary(input: DeriveStoryClockInput): StoryClockSummary {
  const safeChapter = Number.isFinite(input.currentChapter) ? Math.trunc(input.currentChapter) : 1
  const currentChapter = Math.max(1, safeChapter)
  const meta = resolveEffectiveMeta(input)
  const matchedSeasonAnchor = findLatestSeasonAnchor(input.seasonAnchors, currentChapter)
  const calendarDisplay = resolveCalendarDisplay(input, currentChapter, meta, matchedSeasonAnchor)
  const effectiveStoryDay = resolveEffectiveStoryDay(
    input.currentStoryDay,
    matchedSeasonAnchor,
    meta.storyDayOffset,
  )
  // #208.2：回忆/番外模式下优先依据本章 storyDateLabel / storyDayOffset 推导季节，
  // 防止被主线章节的 matchedSeasonAnchor 强行覆盖。
  const nonMainlineSeason: SeasonName | null = meta.blocksMainlineHeadWrite
    ? ((meta.storyDateLabel ? inferSeasonFromDateLabel(meta.storyDateLabel) : null)
      ?? (meta.storyDayOffset !== undefined ? inferSeasonFromStoryDay(effectiveStoryDay) : null))
    : null
  const season: SeasonName | null =
    nonMainlineSeason
    ?? matchedSeasonAnchor?.season
    ?? inferSeasonFromDateLabel(calendarDisplay.calendarDateLabel)
    ?? inferSeasonFromStoryDay(effectiveStoryDay)

  return {
    currentChapter,
    meta,
    ...calendarDisplay,
    season,
    seasonLabel: season ? SEASON_LABELS[season] : null,
    climateHint: season ? SEASON_CLIMATE_HINTS[season] : null,
    ...(effectiveStoryDay !== undefined ? { effectiveStoryDay } : {}),
    derivedAges: deriveCharacterAgesReadOnly(input.characterAges, input.currentStoryYear, effectiveStoryDay),
    countdowns: buildSortedCountdowns(input, currentChapter, effectiveStoryDay),
  }
}
