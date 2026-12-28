// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家 Wave 1 · 规划与长篇台账域总管（`planning_studio`）。
 *
 * 接管视图：
 * - `sceneBeats`（场景细纲，真源 `.novel/outline-model.json`）
 * - `storylineStudio`（故事线与支线泳道，真源 `.novel/subplot-board.json` + `.novel/outline-model.json`）
 * - `storyChronicle`（故事年表与自定义历法，真源 `.novel/timeline.json`）
 * - `stateLedger`（角色状态/物品账本/修炼进度，真源 `.novel/character-states.json` + `.novel/resource-ledger.json`）
 * - `foreshadowingMap`（伏笔看板摘要，真源 `.novel/foreshadowing.json`）
 *
 * 硬边界：不新建第二持久化状态文件；全部删除操作强制 `hard_confirm`；绝不直写正式章节正文。
 */

import type { Tool } from "@/lib/agent/types"
import type { MainControlAutonomyMode } from "@/types/app-config"
import { normalizePath } from "@/lib/path-utils"
import { todayStamp, toErrorMessage } from "@/lib/utils"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import {
  resolveStewardActionPermission,
  tryStewardBumpDataVersion,
  type StewardRiskTier,
} from "./main-control-steward-policy"
import { withProjectLock } from "../novel-locks"
import type { OutlineSceneBeat, SceneBeatFunction } from "../director/scene-beats"
import type { Subplot, SubplotStatus } from "../planning/subplot-board"
import type { StoryCalendarConfig, TimelineEventImportance } from "../planning/timeline"
import type { CharacterState } from "../character/character-state"
import {
  handleEvaluatePreLaunchMaturity,
  handleInspectVolumeProductionKit,
  handleReconcileDoubleEntryLedger,
} from "./main-control-steward-planning-wave-c"
import {
  handleUpsertEmotionalArc,
  handleUpsertResourceLedger,
} from "./main-control-steward-planning-ledgers"

export const PLANNING_STUDIO_ACTION_TIERS: Readonly<Record<string, StewardRiskTier>> = Object.freeze({
  list_scene_beats: "read",
  upsert_scene_beat: "routine_write",
  delete_scene_beat: "hard_confirm",
  list_storylines: "read",
  upsert_storyline: "routine_write",
  delete_storyline: "hard_confirm",
  list_chronicle_events: "read",
  upsert_chronicle_event: "routine_write",
  delete_chronicle_event: "hard_confirm",
  inspect_state_ledger: "read",
  upsert_character_state: "routine_write",
  upsert_emotional_arc: "routine_write",
  upsert_resource_ledger: "routine_write",
  inspect_foreshadowing_board: "read",
  inspect_volume_production_kit: "read",
  reconcile_double_entry_ledger: "read",
  evaluate_pre_launch_maturity: "read",
})

export interface PlanningStudioDeps {
  bumpDataVersion?: () => void
}

function tryBumpDataVersion(deps?: PlanningStudioDeps): void {
  tryStewardBumpDataVersion("steward-planning", deps?.bumpDataVersion)
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value)
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed)
  }
  return undefined
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean)
  }
  if (typeof value === "string" && value.trim()) {
    return value
      .split(/[,，、;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return []
}

function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

const VALID_SCENE_FUNCTIONS = new Set<SceneBeatFunction>([
  "hook",
  "escalation",
  "turning",
  "payoff",
  "foreshadow",
  "transition",
  "cliffhanger",
])

const VALID_SUBPLOT_STATUSES = new Set<SubplotStatus>([
  "proposed",
  "active",
  "paused",
  "resolved",
])

const VALID_IMPORTANCE = new Set<TimelineEventImportance>([
  "minor",
  "major",
  "turning_point",
])

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed)
  }
  return undefined
}

function buildSceneBeatPaginationMeta(
  total: number,
  filteredTotal: number,
  offset: number,
  limit: number,
  returnedCount: number,
): {
  total: number
  filteredTotal: number
  returnedCount: number
  offset: number
  limit: number
  page: number
  totalPages: number
  hasMore: boolean
  nextOffset: number | null
} {
  const totalPages = filteredTotal === 0 ? 0 : Math.ceil(filteredTotal / limit)
  const page = Math.floor(offset / limit) + 1
  const hasMore = offset + returnedCount < filteredTotal
  return {
    total,
    filteredTotal,
    returnedCount,
    offset,
    limit,
    page,
    totalPages,
    hasMore,
    nextOffset: hasMore ? offset + returnedCount : null,
  }
}

function parseListSceneBeatsArgs(params: Record<string, unknown>) {
  const targetChapter = asPositiveInt(params.chapterNumber)
  const volume = asPositiveInt(params.volume) ?? asPositiveInt(params.volumeNumber)
  const fromChapter = asPositiveInt(params.fromChapter)
  const toChapter = asPositiveInt(params.toChapter)
  const summaryOnly = params.summaryOnly === true
  const rawPage = asPositiveInt(params.page)
  const rawOffset = asNonNegativeInt(params.offset)
  const rawLimit = asPositiveInt(params.limit)
  if (rawPage !== undefined && rawOffset !== undefined) {
    return { ok: false as const, error: "错误：list_scene_beats 参数冲突，page 与 offset 不能同时传入。" }
  }
  if (fromChapter !== undefined && toChapter !== undefined && fromChapter > toChapter) {
    return {
      ok: false as const,
      error: `错误：list_scene_beats 参数冲突，fromChapter (${fromChapter}) 不能大于 toChapter (${toChapter})。`,
    }
  }
  const hasExtendedFilter =
    volume !== undefined
    || fromChapter !== undefined
    || toChapter !== undefined
    || params.summaryOnly !== undefined
    || rawPage !== undefined
    || rawOffset !== undefined
    || rawLimit !== undefined
  return { ok: true as const, targetChapter, volume, fromChapter, toChapter, summaryOnly, rawPage, rawOffset, rawLimit, hasExtendedFilter }
}

async function handleListSceneBeats(projectPath: string, params: Record<string, unknown>): Promise<string> {
  const [{ loadOutlineModel }, { flattenOutlineChapters }, { assessBeatSheetCompleteness }] = await Promise.all([
    import("../planning/outline-model-store"),
    import("../planning/outline-model"),
    import("../director/scene-beats"),
  ])
  const args = parseListSceneBeatsArgs(params)
  if (!args.ok) return args.error
  const { targetChapter, volume, fromChapter, toChapter, summaryOnly, rawPage, rawOffset, rawLimit, hasExtendedFilter } = args
  const { model } = await loadOutlineModel(projectPath)
  const chapters = model ? flattenOutlineChapters(model) : []
  if (chapters.length === 0 && !hasExtendedFilter) {
    return formatMainControlMcpOutput({ ok: true, totalChapters: 0, chapters: [] })
  }

  const filtered = chapters.filter((ch) => {
    if (targetChapter && ch.chapter !== targetChapter) return false
    if (volume && ch.volume !== volume) return false
    if (fromChapter && ch.chapter < fromChapter) return false
    if (toChapter && ch.chapter > toChapter) return false
    return true
  })

  const defaultLimit = summaryOnly ? 50 : filtered.length > 20 ? 20 : Math.max(1, filtered.length)
  const limit = Math.min(100, Math.max(1, rawLimit ?? defaultLimit))
  const offset = rawPage !== undefined ? (rawPage - 1) * limit : (rawOffset ?? 0)
  const mappedChapters = filtered.slice(offset, offset + limit).map((ch) => {
    const beats = ch.sceneBeats ?? []
    const assessment = assessBeatSheetCompleteness(beats)
    return summaryOnly
      ? {
          volume: ch.volume,
          chapter: ch.chapter,
          title: ch.title,
          beatCount: beats.length,
          completeBeatCount: assessment.completeBeatCount,
          beatTitles: beats.map((b) => b.title),
        }
      : { volume: ch.volume, chapter: ch.chapter, title: ch.title, pov: ch.pov, goal: ch.prose.goal, beats, assessment }
  })
  const pagination = buildSceneBeatPaginationMeta(
    chapters.length,
    filtered.length,
    offset,
    limit,
    mappedChapters.length,
  )
  return formatMainControlMcpOutput({
    ok: true,
    totalChapters: chapters.length,
    summaryOnly,
    ...pagination,
    pagination,
    chapters: mappedChapters,
  })
}

async function handleUpsertSceneBeat(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: PlanningStudioDeps,
): Promise<string> {
  const chapterNumber = asPositiveInt(params.chapterNumber)
  if (!chapterNumber) {
    return "错误：upsert_scene_beat 需要正整数 chapterNumber。"
  }
  const volumeNumber = asPositiveInt(params.volumeNumber) ?? 1
  const [{ loadOutlineModel, saveOutlineModel }, { emptyOutlineModel, flattenOutlineChapters }, { createSceneBeatId, upsertChapterSceneBeats, assessBeatSheetCompleteness }] =
    await Promise.all([
      import("../planning/outline-model-store"),
      import("../planning/outline-model"),
      import("../director/scene-beats"),
    ])

  const lockKey = `outline-model:${normalizePath(projectPath)}`
  return withProjectLock(lockKey, async () => {
    const stamp = todayStamp()
    const loadedOutline = await loadOutlineModel(projectPath)
    const baseModel = loadedOutline.model ?? emptyOutlineModel(stamp)
    const existingChapter = flattenOutlineChapters(baseModel).find((c) => c.chapter === chapterNumber)
    const existingBeats = existingChapter?.sceneBeats ? [...existingChapter.sceneBeats] : []

    const rawBeatsList = Array.isArray(params.beats) ? params.beats : null
    let nextBeats: OutlineSceneBeat[]
    if (rawBeatsList) {
      nextBeats = rawBeatsList
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item, idx) => {
          const fnRaw = asNonEmptyString(item.sceneFunction) as SceneBeatFunction
          const sceneFunction: SceneBeatFunction = VALID_SCENE_FUNCTIONS.has(fnRaw) ? fnRaw : "escalation"
          const beatId = asNonEmptyString(item.id) || createSceneBeatId(chapterNumber, idx)
          const targetWords = asPositiveInt(item.targetWords)
          const chars = asStringList(item.characters)
          return {
            id: beatId,
            title: asNonEmptyString(item.title) || `场景 ${idx + 1}`,
            entryState: asNonEmptyString(item.entryState),
            goal: asNonEmptyString(item.goal),
            keyChoice: asNonEmptyString(item.keyChoice),
            consequence: asNonEmptyString(item.consequence),
            exitState: asNonEmptyString(item.exitState),
            sceneFunction,
            ...(asNonEmptyString(item.pov) ? { pov: asNonEmptyString(item.pov) } : {}),
            ...(chars.length > 0 ? { characters: chars } : {}),
            ...(targetWords ? { targetWords } : {}),
          }
        })
    } else {
      const beatInput = (params.beat && typeof params.beat === "object"
        ? params.beat
        : params) as Record<string, unknown>
      nextBeats = mergeSingleSceneBeat(chapterNumber, existingBeats, beatInput, createSceneBeatId)
    }

    const nextModel = upsertChapterSceneBeats(baseModel, {
      volume: existingChapter?.volume ?? volumeNumber,
      chapter: chapterNumber,
      title: asNonEmptyString(params.chapterTitle) || existingChapter?.title || `第${chapterNumber}章`,
      beats: nextBeats,
      updatedAt: stamp,
      ...(typeof params.pov === "string" ? { pov: params.pov } : {}),
      ...(typeof params.chapterGoal === "string" ? { goal: params.chapterGoal } : {}),
    })
    await saveOutlineModel(projectPath, nextModel)
    tryBumpDataVersion(deps)
    return formatMainControlMcpOutput({
      ok: true,
      chapterNumber,
      beatCount: nextBeats.length,
      assessment: assessBeatSheetCompleteness(nextBeats),
      beats: nextBeats,
    })
  })
}

function mergeSingleSceneBeat(
  chapterNumber: number,
  existingBeats: OutlineSceneBeat[],
  beatInput: Record<string, unknown>,
  createSceneBeatId: (chapter: number, index: number) => string,
): OutlineSceneBeat[] {
  const beatId = asNonEmptyString(beatInput.beatId ?? beatInput.id)
  const fnRaw = asNonEmptyString(beatInput.sceneFunction) as SceneBeatFunction
  const sceneFunction: SceneBeatFunction = VALID_SCENE_FUNCTIONS.has(fnRaw) ? fnRaw : "escalation"
  const targetWords = asPositiveInt(beatInput.targetWords)
  const chars = asStringList(beatInput.characters)
  const existingIdx = beatId ? existingBeats.findIndex((b) => b.id === beatId) : -1
  const prev = existingIdx >= 0 ? existingBeats[existingIdx] : undefined
  const pov = asNonEmptyString(beatInput.pov) || prev?.pov
  const mergedChars = chars.length > 0 ? chars : prev?.characters
  const mergedTargetWords = targetWords ?? prev?.targetWords
  const mergedBeat: OutlineSceneBeat = {
    id: beatId || createSceneBeatId(chapterNumber, existingBeats.length),
    title: asNonEmptyString(beatInput.title) || prev?.title || `场景 ${existingBeats.length + 1}`,
    entryState: asNonEmptyString(beatInput.entryState) || prev?.entryState || "",
    goal: asNonEmptyString(beatInput.goal) || prev?.goal || "",
    keyChoice: asNonEmptyString(beatInput.keyChoice) || prev?.keyChoice || "",
    consequence: asNonEmptyString(beatInput.consequence) || prev?.consequence || "",
    exitState: asNonEmptyString(beatInput.exitState) || prev?.exitState || "",
    sceneFunction: VALID_SCENE_FUNCTIONS.has(fnRaw) ? fnRaw : (prev?.sceneFunction ?? sceneFunction),
    ...(pov ? { pov } : {}),
    ...(mergedChars ? { characters: mergedChars } : {}),
    ...(mergedTargetWords ? { targetWords: mergedTargetWords } : {}),
  }
  return existingIdx >= 0
    ? existingBeats.map((b, i) => (i === existingIdx ? mergedBeat : b))
    : [...existingBeats, mergedBeat]
}

async function handleDeleteSceneBeat(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: PlanningStudioDeps,
): Promise<string> {
  const chapterNumber = asPositiveInt(params.chapterNumber)
  if (!chapterNumber) {
    return "错误：delete_scene_beat 需要正整数 chapterNumber。"
  }
  const beatId = asNonEmptyString(params.beatId ?? params.id)
  const [{ loadOutlineModel, saveOutlineModel }, { flattenOutlineChapters }, { upsertChapterSceneBeats }] =
    await Promise.all([
      import("../planning/outline-model-store"),
      import("../planning/outline-model"),
      import("../director/scene-beats"),
    ])

  const lockKey = `outline-model:${normalizePath(projectPath)}`
  return withProjectLock(lockKey, async () => {
    const { model } = await loadOutlineModel(projectPath)
    if (!model) return `错误：未找到大纲模型，第 ${chapterNumber} 章无可删除场景细纲。`
    const existingChapter = flattenOutlineChapters(model).find((c) => c.chapter === chapterNumber)
    if (!existingChapter) return `错误：大纲中未找到第 ${chapterNumber} 章。`
    const currentBeats = existingChapter.sceneBeats ?? []
    const nextBeats = beatId ? currentBeats.filter((b) => b.id !== beatId) : []
    if (beatId && nextBeats.length === currentBeats.length) {
      return `错误：第 ${chapterNumber} 章未找到 beatId="${beatId}"。`
    }
    const nextModel = upsertChapterSceneBeats(model, {
      volume: existingChapter.volume,
      chapter: chapterNumber,
      title: existingChapter.title,
      beats: nextBeats,
      updatedAt: todayStamp(),
    })
    await saveOutlineModel(projectPath, nextModel)
    tryBumpDataVersion(deps)
    return formatMainControlMcpOutput({
      ok: true,
      chapterNumber,
      removedCount: currentBeats.length - nextBeats.length,
      remainingBeatCount: nextBeats.length,
    })
  })
}

async function handleListStorylines(projectPath: string, params: Record<string, unknown>): Promise<string> {
  const [{ loadSubplotBoard }, { loadOutlineModel }] = await Promise.all([
    import("../planning/subplot-board"),
    import("../planning/outline-model-store"),
  ])
  const [board, outlineResult] = await Promise.all([
    loadSubplotBoard(projectPath),
    loadOutlineModel(projectPath),
  ])
  const statusFilter = asNonEmptyString(params.status)
  const mainArcs = (outlineResult.model?.volumes ?? []).map((vol) => ({
    id: `main-arc-v${vol.number}`,
    volume: vol.number,
    title: vol.arc.trim() || vol.title.trim() || `第${vol.number}卷`,
    chapterCount: vol.chapters.length,
    startChapter: vol.chapters[0]?.chapter ?? 0,
    endChapter: vol.chapters[vol.chapters.length - 1]?.chapter ?? 0,
  }))
  const subplots = board.items.filter((item) => !statusFilter || item.status === statusFilter)
  return formatMainControlMcpOutput({
    ok: true,
    mainArcCount: mainArcs.length,
    subplotCount: subplots.length,
    mainArcs,
    subplots,
  })
}

async function handleUpsertStoryline(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: PlanningStudioDeps,
): Promise<string> {
  const title = asNonEmptyString(params.title)
  const idInput = asNonEmptyString(params.id)
  if (!title && !idInput) {
    return "错误：upsert_storyline 需要 title 或已有支线 id。"
  }
  const { loadSubplotBoard, saveSubplotBoard } = await import("../planning/subplot-board")
  const lockKey = `subplot-board:${normalizePath(projectPath)}`
  return withProjectLock(lockKey, async () => {
    const board = await loadSubplotBoard(projectPath)
    const idx = board.items.findIndex(
      (item) => (idInput && item.id === idInput) || (title && item.title === title),
    )
    const prev = idx >= 0 ? board.items[idx] : undefined
    const statusRaw = asNonEmptyString(params.status) as SubplotStatus
    const status: SubplotStatus = VALID_SUBPLOT_STATUSES.has(statusRaw)
      ? statusRaw
      : (prev?.status ?? "active")
    const startChapter = asPositiveInt(params.startChapter) ?? prev?.startChapter ?? 1
    const targetResolutionChapter =
      asPositiveInt(params.targetResolutionChapter) ?? prev?.targetResolutionChapter
    const resolvedChapter = asPositiveInt(params.resolvedChapter) ?? prev?.resolvedChapter
    const relatedCharacters =
      params.relatedCharacters !== undefined
        ? asStringList(params.relatedCharacters)
        : (prev?.relatedCharacters ?? [])
    const progressNote = asNonEmptyString(params.progressNote)
    const progress = [
      ...(prev?.progress ?? []),
      ...(progressNote ? [progressNote] : []),
    ]
    const nextItem: Subplot = {
      id: prev?.id ?? (idInput || `subplot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
      title: title || prev!.title,
      status,
      startChapter,
      ...(targetResolutionChapter ? { targetResolutionChapter } : {}),
      ...(resolvedChapter ? { resolvedChapter } : {}),
      relatedCharacters,
      summary: typeof params.summary === "string" ? params.summary.trim() : (prev?.summary ?? ""),
      progress,
      notes: typeof params.notes === "string" ? params.notes.trim() : (prev?.notes ?? ""),
      ...(typeof params.abandoned === "boolean"
        ? { abandoned: params.abandoned }
        : prev?.abandoned !== undefined
          ? { abandoned: prev.abandoned }
          : {}),
      ...(asPositiveInt(params.lastSeenChapter)
        ? { lastSeenChapter: asPositiveInt(params.lastSeenChapter) }
        : prev?.lastSeenChapter
          ? { lastSeenChapter: prev.lastSeenChapter }
          : {}),
    }
    const items =
      idx >= 0
        ? board.items.map((item, i) => (i === idx ? nextItem : item))
        : [...board.items, nextItem]
    await saveSubplotBoard(projectPath, { items, lastUpdated: todayStamp() })
    tryBumpDataVersion(deps)
    return formatMainControlMcpOutput({
      ok: true,
      mode: idx >= 0 ? "updated" : "created",
      storyline: nextItem,
      totalSubplots: items.length,
    })
  })
}

async function handleDeleteStoryline(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: PlanningStudioDeps,
): Promise<string> {
  const idInput = asNonEmptyString(params.id)
  const titleInput = asNonEmptyString(params.title)
  if (!idInput && !titleInput) {
    return "错误：delete_storyline 需要 id 或 title。"
  }
  const { loadSubplotBoard, saveSubplotBoard } = await import("../planning/subplot-board")
  const lockKey = `subplot-board:${normalizePath(projectPath)}`
  return withProjectLock(lockKey, async () => {
    const board = await loadSubplotBoard(projectPath)
    const nextItems = board.items.filter(
      (item) => !((idInput && item.id === idInput) || (titleInput && item.title === titleInput)),
    )
    if (nextItems.length === board.items.length) {
      return `错误：未找到匹配的支线（id="${idInput}", title="${titleInput}"）。`
    }
    await saveSubplotBoard(projectPath, { items: nextItems, lastUpdated: todayStamp() })
    tryBumpDataVersion(deps)
    return formatMainControlMcpOutput({
      ok: true,
      deletedCount: board.items.length - nextItems.length,
      remainingSubplots: nextItems.length,
    })
  })
}

async function handleListChronicleEvents(projectPath: string, params: Record<string, unknown>): Promise<string> {
  const { loadTimeline } = await import("../planning/timeline")
  const timeline = await loadTimeline(projectPath)
  const fromChapter = asPositiveInt(params.fromChapter)
  const toChapter = asPositiveInt(params.toChapter)
  const eraFilter = asNonEmptyString(params.era).toLowerCase()
  const entries = timeline.entries
    .filter((entry) => {
      if (fromChapter && entry.chapterNumber < fromChapter) return false
      if (toChapter && entry.chapterNumber > toChapter) return false
      if (eraFilter && (entry.era ?? "").toLowerCase() !== eraFilter) return false
      return true
    })
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
  return formatMainControlMcpOutput({
    ok: true,
    totalEntries: timeline.entries.length,
    filteredCount: entries.length,
    calendar: timeline.calendar ?? null,
    entries,
  })
}

async function handleUpsertChronicleEvent(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: PlanningStudioDeps,
): Promise<string> {
  const { upsertTimelineEntry, saveTimelineCalendar } = await import("../planning/timeline")
  if (params.calendar && typeof params.calendar === "object") {
    const rawCal = params.calendar as Record<string, unknown>
    const rawAnchors = Array.isArray(rawCal.anchors) ? rawCal.anchors : []
    const calendar: StoryCalendarConfig = {
      calendarName: asNonEmptyString(rawCal.calendarName),
      epochLabel: asNonEmptyString(rawCal.epochLabel),
      chapterUnitLabel: asNonEmptyString(rawCal.chapterUnitLabel),
      anchors: rawAnchors
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
        .map((a) => ({
          chapterNumber: asPositiveInt(a.chapterNumber) ?? 1,
          calendarDate: asNonEmptyString(a.calendarDate),
          ...(asNonEmptyString(a.era) ? { era: asNonEmptyString(a.era) } : {}),
          ...(asNonEmptyString(a.note) ? { note: asNonEmptyString(a.note) } : {}),
        }))
        .filter((a) => Boolean(a.calendarDate)),
    }
    const saved = await saveTimelineCalendar(projectPath, calendar)
    tryBumpDataVersion(deps)
    return formatMainControlMcpOutput({
      ok: true,
      updated: "calendar",
      calendar: saved.calendar ?? null,
      totalEntries: saved.entries.length,
    })
  }

  const chapterNumber = asPositiveInt(params.chapterNumber)
  const event = asNonEmptyString(params.event)
  if (!chapterNumber || !event) {
    return "错误：upsert_chronicle_event 需要正整数 chapterNumber 与非空 event（或传入 calendar 对象）。"
  }
  const eventKey = asNonEmptyString(params.eventKey)
  const importanceRaw = asNonEmptyString(params.importance) as TimelineEventImportance
  const saved = await upsertTimelineEntry(projectPath, {
    chapterNumber,
    event,
    ...(eventKey ? { eventKey } : {}),
    ...(asNonEmptyString(params.calendarLabel) ? { calendarLabel: asNonEmptyString(params.calendarLabel) } : {}),
    ...(asNonEmptyString(params.era) ? { era: asNonEmptyString(params.era) } : {}),
    ...(VALID_IMPORTANCE.has(importanceRaw) ? { importance: importanceRaw } : {}),
  })
  tryBumpDataVersion(deps)
  return formatMainControlMcpOutput({
    ok: true,
    chapterNumber,
    event,
    ...(eventKey ? { eventKey } : {}),
    totalEntries: saved.entries.length,
  })
}

async function handleDeleteChronicleEvent(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: PlanningStudioDeps,
): Promise<string> {
  const chapterNumber = asPositiveInt(params.chapterNumber)
  const event = asNonEmptyString(params.event)
  if (!chapterNumber || !event) {
    return "错误：delete_chronicle_event 需要 chapterNumber 与 event。"
  }
  const { deleteTimelineEntry } = await import("../planning/timeline")
  const deleted = await deleteTimelineEntry(projectPath, chapterNumber, event)
  if (!deleted) {
    return `错误：故事年表中未找到第 ${chapterNumber} 章事件「${event}」。`
  }
  tryBumpDataVersion(deps)
  return formatMainControlMcpOutput({ ok: true, deleted: true, chapterNumber, event })
}

async function handleInspectStateLedger(projectPath: string, params: Record<string, unknown>): Promise<string> {
  const [
    { loadCharacterStates },
    { loadResourceLedger },
    { sliceCharacterStateStoreAsOf },
    { sliceResourceLedgerAsOf },
  ] = await Promise.all([
    import("../character/character-state"),
    import("../memory/resource-ledger"),
    import("../character/character-state-slice"),
    import("../memory/resource-ledger-slice"),
  ])
  const [charStoreRaw, resStoreRaw] = await Promise.all([
    loadCharacterStates(projectPath),
    loadResourceLedger(projectPath),
  ])
  const asOfChapter = asNonNegativeInt(params.asOfChapter)
  const dedupeCanonical = params.dedupeCanonical !== false
  const charSlice = sliceCharacterStateStoreAsOf(charStoreRaw, asOfChapter)
  const resSlice = sliceResourceLedgerAsOf(resStoreRaw, asOfChapter, { dedupeCanonical })
  const charStore = charSlice.store
  const resStore = resSlice.store
  const characterName = asNonEmptyString(params.characterName).toLowerCase()
  const characters = characterName
    ? charStore.characters.filter((c) => c.characterName.toLowerCase().includes(characterName))
    : charStore.characters.slice(0, 60)
  const resources = characterName
    ? resStore.entries.filter(
        (r) =>
          r.currentHolder.toLowerCase().includes(characterName) ||
          r.item.toLowerCase().includes(characterName),
      )
    : resStore.entries.slice(0, 80)
  const hasSliceMeta = asOfChapter !== undefined || resSlice.mergedCanonicalCount > 0 || params.dedupeCanonical !== undefined
  return formatMainControlMcpOutput({
    ok: true,
    totalCharacters: charStore.characters.length,
    totalResources: resStore.entries.length,
    ...(hasSliceMeta
      ? {
          asOfChapter: asOfChapter ?? null,
          dedupeCanonical,
          filteredFutureCharacterCount: charSlice.filteredFutureCount,
          filteredFutureResourceCount: resSlice.filteredFutureCount,
          mergedCanonicalResourceCount: resSlice.mergedCanonicalCount,
        }
      : {}),
    characters,
    resources,
  })
}

async function applyWaveAStateLedgerUpsert(input: {
  projectPath: string
  characterName: string
  chapterNumber: number
  stamp: string
  prevChar: import("../character/character-state").CharacterState | undefined
  nextChar: import("../character/character-state").CharacterState
  allCharacters: import("../character/character-state").CharacterState[]
  charIdx: number
  params: Record<string, unknown>
  saveCharacterStates: (pp: string, store: import("../character/character-state").CharacterStateStore) => Promise<void>
  loadResourceLedger: (pp: string) => Promise<import("../memory/resource-ledger").ResourceLedgerStore>
  saveResourceLedger: (pp: string, store: import("../memory/resource-ledger").ResourceLedgerStore) => Promise<void>
}): Promise<{
  finalChar: import("../character/character-state").CharacterState
  prunedSnapshots: number
  updatedItem?: string
  canonicalKey?: string
  prunedFutureResources: number
}> {
  const { recordCharacterStateChapterSnapshot } = await import("../character/character-state-slice")
  const {
    upsertResourceEntryWithCanonicalKey,
    pruneResourceLedgerFutureAfterChapter,
    normalizeResourceCanonicalKey,
  } = await import("../memory/resource-ledger-slice")
  const overwriteFuture = input.params.overwriteFuture === true
  const pruneFutureAfterChapter = asNonNegativeInt(input.params.pruneFutureAfterChapter)
  const note = asNonEmptyString(input.params.note) || undefined
  const snapRes = recordCharacterStateChapterSnapshot(
    input.prevChar,
    input.nextChar,
    input.chapterNumber,
    { overwriteFuture, pruneFutureAfterChapter, note },
  )
  const finalChar = snapRes.state
  const nextCharacters =
    input.charIdx >= 0
      ? input.allCharacters.map((c, i) => (i === input.charIdx ? finalChar : c))
      : [...input.allCharacters, finalChar]
  await input.saveCharacterStates(input.projectPath, {
    characters: nextCharacters,
    lastUpdated: input.stamp,
  })

  let updatedItem: string | undefined
  let canonicalKey: string | undefined
  let prunedFutureResources = 0
  const itemName = asNonEmptyString(input.params.itemName)
  const explicitCanonicalKey = asNonEmptyString(input.params.canonicalKey) || undefined
  if (itemName) {
    const ledger = await input.loadResourceLedger(input.projectPath)
    const itemUnit = asNonEmptyString(input.params.itemUnit) || undefined
    const hasBalance =
      typeof input.params.itemBalance === "number" && Number.isFinite(input.params.itemBalance)
    const resUpsert = upsertResourceEntryWithCanonicalKey(
      ledger,
      {
        item: itemName,
        canonicalKey: explicitCanonicalKey,
        holder: input.characterName,
        chapterNumber: input.chapterNumber,
        balance: hasBalance ? (input.params.itemBalance as number) : undefined,
        unit: itemUnit,
        notes: note,
        overwriteFuture,
        pruneFutureAfterChapter,
      },
      input.stamp,
    )
    await input.saveResourceLedger(input.projectPath, resUpsert.store)
    updatedItem = itemName
    canonicalKey = resUpsert.canonicalKey
    prunedFutureResources = resUpsert.prunedFutureCount
  } else if (pruneFutureAfterChapter !== undefined && explicitCanonicalKey) {
    const ledger = await input.loadResourceLedger(input.projectPath)
    const key = normalizeResourceCanonicalKey(explicitCanonicalKey, explicitCanonicalKey)
    const pruned = pruneResourceLedgerFutureAfterChapter(ledger, pruneFutureAfterChapter, input.stamp, key)
    await input.saveResourceLedger(input.projectPath, pruned.store)
    canonicalKey = key
    prunedFutureResources = pruned.prunedFutureCount
  }
  return { finalChar, prunedSnapshots: snapRes.prunedSnapshots, updatedItem, canonicalKey, prunedFutureResources }
}

async function handleUpsertCharacterState(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: PlanningStudioDeps,
): Promise<string> {
  const characterName = asNonEmptyString(params.characterName)
  if (!characterName) {
    return "错误：upsert_character_state 需要非空 characterName。"
  }
  const [{ loadCharacterStates, saveCharacterStates, recordCultivationBreakthrough }, { loadResourceLedger, saveResourceLedger }] =
    await Promise.all([
      import("../character/character-state"),
      import("../memory/resource-ledger"),
    ])

  const lockKey = `state-ledger:${normalizePath(projectPath)}`
  return withProjectLock(lockKey, async () => {
    const store = await loadCharacterStates(projectPath)
    const chapterNumber = asPositiveInt(params.chapterNumber) ?? 1
    const stamp = todayStamp()
    const idx = store.characters.findIndex((c) => c.characterName === characterName)
    const prev = idx >= 0 ? store.characters[idx] : undefined
    let nextChar: CharacterState = {
      characterName,
      currentLocation:
        typeof params.currentLocation === "string"
          ? params.currentLocation.trim()
          : (prev?.currentLocation ?? ""),
      status:
        typeof params.status === "string" ? params.status.trim() : (prev?.status ?? "正常"),
      equipment:
        params.equipment !== undefined ? asStringList(params.equipment) : (prev?.equipment ?? []),
      abilities:
        params.abilities !== undefined ? asStringList(params.abilities) : (prev?.abilities ?? []),
      relationships: prev?.relationships ?? {},
      lastUpdatedChapter: Math.max(prev?.lastUpdatedChapter ?? 0, chapterNumber),
      lastUpdatedAt: stamp,
      source: prev?.source === "manual" ? "manual" as const : "mcp" as const,
      ...(prev?.emotion ? { emotion: prev.emotion } : {}),
      ...(prev?.cultivation ? { cultivation: prev.cultivation } : {}),
      ...(typeof params.isAlive === "boolean"
        ? { isAlive: params.isAlive }
        : prev?.isAlive !== undefined
          ? { isAlive: prev.isAlive }
          : {}),
      ...(asPositiveInt(params.deathChapter)
        ? { deathChapter: asPositiveInt(params.deathChapter) }
        : prev?.deathChapter !== undefined
          ? { deathChapter: prev.deathChapter }
          : {}),
    }

    const realm = asNonEmptyString(params.realm)
    if (realm) {
      nextChar = recordCultivationBreakthrough(
        nextChar,
        {
          chapter: chapterNumber,
          realm,
          ...(asNonEmptyString(params.stage) ? { stage: asNonEmptyString(params.stage) } : {}),
          ...(asNonEmptyString(params.note) ? { note: asNonEmptyString(params.note) } : {}),
        },
        stamp,
      )
      const system = asNonEmptyString(params.system)
      const bottleneck = asNonEmptyString(params.bottleneck)
      const powerNote = asNonEmptyString(params.powerNote)
      if (nextChar.cultivation && (system || bottleneck || powerNote)) {
        nextChar = {
          ...nextChar,
          cultivation: {
            ...nextChar.cultivation,
            ...(system ? { system } : {}),
            ...(bottleneck ? { bottleneck } : {}),
            ...(powerNote ? { powerNote } : {}),
          },
        }
      }
    }

    const upsertRes = await applyWaveAStateLedgerUpsert({
      projectPath,
      characterName,
      chapterNumber,
      stamp,
      prevChar: prev,
      nextChar,
      allCharacters: store.characters,
      charIdx: idx,
      params,
      saveCharacterStates,
      loadResourceLedger,
      saveResourceLedger,
    })

    tryBumpDataVersion(deps)
    return formatMainControlMcpOutput({
      ok: true,
      character: upsertRes.finalChar,
      ...(upsertRes.updatedItem ? { updatedItem: upsertRes.updatedItem } : {}),
      ...(upsertRes.canonicalKey ? { canonicalKey: upsertRes.canonicalKey } : {}),
      ...(upsertRes.prunedSnapshots > 0 ? { prunedSnapshots: upsertRes.prunedSnapshots } : {}),
      ...(upsertRes.prunedFutureResources > 0
        ? { prunedFutureResources: upsertRes.prunedFutureResources }
        : {}),
    })
  })
}

async function handleInspectForeshadowingBoard(projectPath: string): Promise<string> {
  const { loadForeshadowingTracker } = await import("../planning/foreshadowing-tracker")
  const tracker = await loadForeshadowingTracker(projectPath)
  const planted = tracker.items.filter((i) => i.status === "planted")
  const advanced = tracker.items.filter((i) => i.status === "advanced")
  const resolved = tracker.items.filter((i) => i.status === "resolved")
  return formatMainControlMcpOutput({
    ok: true,
    summary: {
      total: tracker.items.length,
      planted: planted.length,
      advanced: advanced.length,
      resolved: resolved.length,
    },
    items: tracker.items.slice(0, 80),
  })
}

export function createPlanningStudioTool(
  projectPath: string,
  autonomyMode: MainControlAutonomyMode,
  deps?: PlanningStudioDeps,
): Tool {
  return {
    name: "planning_studio",
    description:
      "规划与长篇台账域总管：统一操作「场景细纲（sceneBeats）」「故事线（storylineStudio）」「故事年表（storyChronicle）」「状态与物品/修炼进度（stateLedger）」「伏笔看板（foreshadowingMap）」。读操作自动执行，常规写按自主模式门控，删除操作始终须人工确认。",
    category: "action",
    permission: "confirm",
    resolvePermission: (params) => {
      const action = asNonEmptyString(params.action)
      // 整章细纲数组覆写（含空数组清空）与历法配置替换属于高影响整份覆写，始终强制 confirm
      if (action === "upsert_scene_beat" && Array.isArray(params.beats)) return "confirm"
      if (
        action === "upsert_chronicle_event" &&
        params.calendar !== undefined &&
        params.calendar !== null &&
        typeof params.calendar === "object"
      ) {
        return "confirm"
      }
      return resolveStewardActionPermission(PLANNING_STUDIO_ACTION_TIERS, params, autonomyMode)
    },
    parameters: {
      action: {
        type: "string",
        description: "操作动作",
        enum: Object.keys(PLANNING_STUDIO_ACTION_TIERS),
        required: true,
      },
      chapterNumber: { type: "integer", description: "章号（>=1）" },
      volumeNumber: { type: "integer", description: "卷号（>=1，默认 1）" },
      chapterTitle: { type: "string", description: "章节标题" },
      chapterGoal: { type: "string", description: "章节目标" },
      beatId: { type: "string", description: "场景节拍 ID" },
      beat: { type: "object", description: "单条 6 要素场景细纲对象（title/entryState/goal/keyChoice/consequence/exitState/sceneFunction/pov/characters/targetWords）" },
      beats: { type: "array", description: "整章场景细纲数组（覆盖本章节拍序列时传入）" },
      id: { type: "string", description: "支线 ID 或条目 ID" },
      title: { type: "string", description: "支线标题或场景标题" },
      status: { type: "string", description: "状态（支线: proposed/active/paused/resolved；角色状态自由文本）" },
      startChapter: { type: "integer", description: "支线起始章号" },
      targetResolutionChapter: { type: "integer", description: "支线目标回收章号" },
      resolvedChapter: { type: "integer", description: "支线实际回收章号" },
      relatedCharacters: { type: "array", description: "关联角色列表" },
      summary: { type: "string", description: "支线摘要" },
      progressNote: { type: "string", description: "追加一条支线进展记录" },
      notes: { type: "string", description: "备注" },
      abandoned: { type: "boolean", description: "是否标记废弃" },
      event: { type: "string", description: "年表事件描述" },
      calendarLabel: { type: "string", description: "历法日期文本" },
      era: { type: "string", description: "所属纪元" },
      importance: { type: "string", description: "年表重要度（minor/major/turning_point）" },
      calendar: { type: "object", description: "自定义作品历法配置（calendarName/epochLabel/chapterUnitLabel/anchors）" },
      fromChapter: { type: "integer", description: "起始章筛选" },
      toChapter: { type: "integer", description: "结束章筛选" },
      characterName: { type: "string", description: "角色名" },
      currentLocation: { type: "string", description: "角色当前位置" },
      equipment: { type: "array", description: "角色装备列表" },
      abilities: { type: "array", description: "角色能力列表" },
      realm: { type: "string", description: "修炼/战力境界（传入时记录突破）" },
      stage: { type: "string", description: "修炼小阶" },
      system: { type: "string", description: "战力/修炼体系名" },
      bottleneck: { type: "string", description: "当前瓶颈" },
      powerNote: { type: "string", description: "功法/体质备注" },
      itemName: { type: "string", description: "物品名（同步登记至物品台账）" },
      itemBalance: { type: "number", description: "物品结余数量" },
      itemUnit: { type: "string", description: "物品计量单位" },
      isAlive: { type: "boolean", description: "角色存活标记" },
      deathChapter: { type: "integer", description: "角色死亡章号" },
    },
    generatePreview: async (params) => {
      const action = asNonEmptyString(params.action)
      const isBulkReplace =
        (action === "upsert_scene_beat" && Array.isArray(params.beats)) ||
        (action === "upsert_chronicle_event" &&
          params.calendar !== undefined &&
          params.calendar !== null &&
          typeof params.calendar === "object")
      const tier = isBulkReplace ? "hard_confirm" : (PLANNING_STUDIO_ACTION_TIERS[action] ?? "hard_confirm")
      return `【规划与台账总管 · ${tier === "hard_confirm" ? "高危确认" : "常规写入"}】即将执行 planning_studio.${action || "(未知)"}。\n参数摘要：${JSON.stringify(params).slice(0, 420)}`
    },
    execute: async (params) => {
      try {
        const action = asNonEmptyString(params.action)
        switch (action) {
          case "list_scene_beats":
            return await handleListSceneBeats(projectPath, params)
          case "upsert_scene_beat":
            return await handleUpsertSceneBeat(projectPath, params, deps)
          case "delete_scene_beat":
            return await handleDeleteSceneBeat(projectPath, params, deps)
          case "list_storylines":
            return await handleListStorylines(projectPath, params)
          case "upsert_storyline":
            return await handleUpsertStoryline(projectPath, params, deps)
          case "delete_storyline":
            return await handleDeleteStoryline(projectPath, params, deps)
          case "list_chronicle_events":
            return await handleListChronicleEvents(projectPath, params)
          case "upsert_chronicle_event":
            return await handleUpsertChronicleEvent(projectPath, params, deps)
          case "delete_chronicle_event":
            return await handleDeleteChronicleEvent(projectPath, params, deps)
          case "inspect_state_ledger":
            return await handleInspectStateLedger(projectPath, params)
          case "upsert_character_state":
            return await handleUpsertCharacterState(projectPath, params, deps)
          case "upsert_emotional_arc":
            return await handleUpsertEmotionalArc(projectPath, params, deps)
          case "upsert_resource_ledger":
            return await handleUpsertResourceLedger(projectPath, params, deps)
          case "inspect_foreshadowing_board":
            return await handleInspectForeshadowingBoard(projectPath)
          case "inspect_volume_production_kit":
            return await handleInspectVolumeProductionKit(projectPath, params)
          case "reconcile_double_entry_ledger":
            return await handleReconcileDoubleEntryLedger(projectPath, params)
          case "evaluate_pre_launch_maturity":
            return await handleEvaluatePreLaunchMaturity(projectPath)
          default:
            return `错误：planning_studio 不支持的 action「${action || "(空)"}」。`
        }
      } catch (err) {
        return `错误：planning_studio 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}
