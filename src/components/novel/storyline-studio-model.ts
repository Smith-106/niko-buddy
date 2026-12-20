// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * storyline-studio-model.ts — 独立故事线工作室（Storyline Studio）纯推导与不可变编辑层。
 *
 * 零 IO、零硬编码 CJK；复用 `.novel/subplot-board.json` 与 `.novel/outline-model.json` 真源，
 * 产出统一多线泳道模型（主线卷弧 + 可编辑支线）、休眠/逾期诊断与进度计算。
 */

import type { Subplot, SubplotBoardStore, SubplotStatus } from "@/lib/novel/canon"
import type { OutlineModel } from "@/lib/novel/director"
import type { Foreshadowing } from "@/lib/novel/memory"

export type StorylineKind = "main_arc" | "subplot"
export type StorylineHealth = "healthy" | "dormant" | "overdue" | "resolved" | "abandoned"
export type StorylineViewMode = "swimlane" | "board"
export type StorylineKindFilter = "all" | StorylineKind
export type StorylineStatusFilter = "all" | SubplotStatus

export interface StorylineStageMilestone {
  readonly chapterNumber?: number
  readonly text: string
  readonly kind: "start" | "progress" | "target" | "resolved"
}

export interface StorylineTrackItem {
  readonly id: string
  readonly kind: StorylineKind
  readonly title: string
  readonly status: SubplotStatus
  readonly abandoned: boolean
  readonly health: StorylineHealth
  readonly startChapter: number
  readonly lastChapter: number
  readonly targetResolutionChapter?: number
  readonly resolvedChapter?: number
  readonly relatedCharacters: readonly string[]
  readonly summary: string
  readonly notes: string
  readonly milestones: readonly StorylineStageMilestone[]
  readonly chapterPoints: readonly number[]
  readonly linkedForeshadowingCount: number
  readonly progressPct: number
  readonly editable: boolean
  readonly rawSubplot?: Subplot
}

export interface StorylineKpis {
  readonly totalTracks: number
  readonly mainArcCount: number
  readonly subplotCount: number
  readonly activeCount: number
  readonly alertCount: number
  readonly resolvedCount: number
  readonly completionPct: number
}

export interface StorylineFilterOptions {
  readonly search: string
  readonly kindFilter: StorylineKindFilter
  readonly statusFilter: StorylineStatusFilter
  readonly characterFilter: string
  readonly onlyAlerts: boolean
}

export interface SubplotEditorPayload {
  readonly id?: string
  readonly title: string
  readonly status: SubplotStatus
  readonly startChapter: number
  readonly targetResolutionChapter?: number
  readonly resolvedChapter?: number
  readonly relatedCharacters: readonly string[]
  readonly summary: string
  readonly notes: string
  readonly abandoned?: boolean
}

const CHAR_SPLIT_RE = /[,;\n\r\u3001\uff0c\uff1b]+/
const CHAPTER_NUM_RE = /(?:ch\.?|#|\u7b2c)\s*(\d+)/i

export function splitStorylineCharacters(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(CHAR_SPLIT_RE)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function extractChapterFromProgress(line: string): number | undefined {
  const m = CHAPTER_NUM_RE.exec(line)
  if (!m) return undefined
  const num = Number(m[1])
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

function countLinkedForeshadowings(
  title: string,
  characters: readonly string[],
  foreshadows: readonly Foreshadowing[],
): number {
  const terms = [title, ...characters]
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2)
  if (terms.length === 0) return 0
  return foreshadows.filter((f) => {
    const corpus = `${f.name}\n${f.description}`.toLowerCase()
    return terms.some((term) => corpus.includes(term))
  }).length
}

/** 从结构化大纲（outline-model.json）只读派生主线/卷弧泳道。 */
export function deriveMainArcTracks(
  outline: OutlineModel | null,
  foreshadows: readonly Foreshadowing[],
  watermark: number,
): StorylineTrackItem[] {
  if (!outline || outline.volumes.length === 0) return []
  const tracks: StorylineTrackItem[] = []
  const sortedVolumes = outline.volumes.slice().sort((a, b) => a.number - b.number)

  for (const vol of sortedVolumes) {
    const chapters = vol.chapters.slice().sort((a, b) => a.chapter - b.chapter)
    if (chapters.length === 0) continue
    const startChapter = chapters[0]!.chapter
    const endChapter = chapters[chapters.length - 1]!.chapter
    const chars = [...new Set(chapters.flatMap((c) => c.entities).filter(Boolean))].slice(0, 8)
    const done = watermark > 0 && watermark >= endChapter
    const started = watermark >= startChapter
    const status: SubplotStatus = done ? "resolved" : started ? "active" : "proposed"
    const span = Math.max(1, endChapter - startChapter + 1)
    const covered = watermark <= 0
      ? 0
      : Math.max(0, Math.min(span, watermark - startChapter + 1))
    const progressPct = done ? 100 : Math.round((covered / span) * 100)

    const milestones: StorylineStageMilestone[] = chapters.map((ch, idx) => ({
      chapterNumber: ch.chapter,
      text: ch.prose.goal || ch.title || `#${ch.chapter}`,
      kind: idx === 0 ? "start" : idx === chapters.length - 1 ? "target" : "progress",
    }))
    const title = vol.arc.trim() || vol.title.trim() || `V${vol.number}`

    tracks.push({
      id: `main-arc-v${vol.number}`,
      kind: "main_arc",
      title,
      status,
      abandoned: false,
      health: done ? "resolved" : "healthy",
      startChapter,
      lastChapter: Math.max(startChapter, Math.min(endChapter, watermark || startChapter)),
      targetResolutionChapter: endChapter,
      resolvedChapter: done ? endChapter : undefined,
      relatedCharacters: chars,
      summary: vol.title || vol.arc,
      notes: "",
      milestones,
      chapterPoints: chapters.map((c) => c.chapter),
      linkedForeshadowingCount: countLinkedForeshadowings(title, chars, foreshadows),
      progressPct,
      editable: false,
    })
  }
  return tracks
}

function classifySubplotHealth(
  item: Subplot,
  watermark: number,
  dormantGap: number,
): StorylineHealth {
  if (item.abandoned) return "abandoned"
  if (item.status === "resolved") return "resolved"
  if (
    typeof item.targetResolutionChapter === "number" &&
    watermark > item.targetResolutionChapter
  ) {
    return "overdue"
  }
  const latest = item.lastSeenChapter ?? item.startChapter
  if (item.status === "active" && watermark > 0 && watermark - latest >= dormantGap) {
    return "dormant"
  }
  return "healthy"
}

function computeSubplotProgressPct(item: Subplot, lastChapter: number): number {
  if (item.status === "resolved") return 100
  if (item.status === "proposed") return 10
  if (
    typeof item.targetResolutionChapter === "number" &&
    item.targetResolutionChapter > item.startChapter
  ) {
    const ratio =
      (lastChapter - item.startChapter) /
      (item.targetResolutionChapter - item.startChapter)
    return Math.max(15, Math.min(95, Math.round(ratio * 100)))
  }
  return Math.min(90, 20 + item.progress.length * 15)
}

/** 从 `.novel/subplot-board.json` 派生可编辑支线故事线泳道。 */
export function deriveSubplotTracks(
  store: SubplotBoardStore,
  foreshadows: readonly Foreshadowing[],
  watermark: number,
  dormantGap = 8,
): StorylineTrackItem[] {
  return store.items.map((item) => {
    const milestones: StorylineStageMilestone[] = [
      { chapterNumber: item.startChapter, text: item.summary || item.title, kind: "start" },
    ]
    const pointSet = new Set<number>([item.startChapter])
    for (const line of item.progress) {
      const ch = extractChapterFromProgress(line)
      if (ch) pointSet.add(ch)
      milestones.push({ chapterNumber: ch, text: line, kind: "progress" })
    }
    if (typeof item.lastSeenChapter === "number" && item.lastSeenChapter > 0) {
      pointSet.add(item.lastSeenChapter)
    }
    if (typeof item.targetResolutionChapter === "number" && item.targetResolutionChapter > 0) {
      pointSet.add(item.targetResolutionChapter)
    }
    if (typeof item.resolvedChapter === "number" && item.resolvedChapter > 0) {
      pointSet.add(item.resolvedChapter)
      milestones.push({
        chapterNumber: item.resolvedChapter,
        text: item.title,
        kind: "resolved",
      })
    }
    const chapterPoints = [...pointSet].filter((n) => n > 0).sort((a, b) => a - b)
    const lastChapter =
      item.resolvedChapter ??
      item.lastSeenChapter ??
      (chapterPoints.length > 0 ? chapterPoints[chapterPoints.length - 1]! : item.startChapter)
    const health = classifySubplotHealth(item, watermark, dormantGap)

    return {
      id: item.id,
      kind: "subplot",
      title: item.title,
      status: item.status,
      abandoned: Boolean(item.abandoned),
      health,
      startChapter: item.startChapter,
      lastChapter,
      targetResolutionChapter: item.targetResolutionChapter,
      resolvedChapter: item.resolvedChapter,
      relatedCharacters: item.relatedCharacters,
      summary: item.summary,
      notes: item.notes,
      milestones,
      chapterPoints,
      linkedForeshadowingCount: countLinkedForeshadowings(
        item.title,
        item.relatedCharacters,
        foreshadows,
      ),
      progressPct: computeSubplotProgressPct(item, lastChapter),
      editable: true,
      rawSubplot: item,
    }
  })
}

export function buildStorylineKpis(tracks: readonly StorylineTrackItem[]): StorylineKpis {
  const totalTracks = tracks.length
  const mainArcCount = tracks.filter((t) => t.kind === "main_arc").length
  const subplotCount = tracks.filter((t) => t.kind === "subplot").length
  const activeCount = tracks.filter((t) => t.status === "active" && !t.abandoned).length
  const alertCount = tracks.filter((t) => t.health === "dormant" || t.health === "overdue").length
  const resolvedCount = tracks.filter((t) => t.status === "resolved").length
  const completionPct =
    totalTracks === 0 ? 0 : Math.round((resolvedCount / totalTracks) * 100)
  return {
    totalTracks,
    mainArcCount,
    subplotCount,
    activeCount,
    alertCount,
    resolvedCount,
    completionPct,
  }
}

export function filterStorylineTracks(
  tracks: readonly StorylineTrackItem[],
  opts: StorylineFilterOptions,
): StorylineTrackItem[] {
  const q = opts.search.trim().toLowerCase()
  const charFilter = opts.characterFilter.trim().toLowerCase()
  return tracks.filter((track) => {
    if (opts.kindFilter !== "all" && track.kind !== opts.kindFilter) return false
    if (opts.statusFilter !== "all" && track.status !== opts.statusFilter) return false
    if (opts.onlyAlerts && track.health !== "dormant" && track.health !== "overdue") return false
    if (
      charFilter &&
      !track.relatedCharacters.some((c) => c.toLowerCase() === charFilter)
    ) {
      return false
    }
    if (!q) return true
    const corpus = [
      track.title,
      track.summary,
      track.notes,
      ...track.relatedCharacters,
      ...track.milestones.map((m) => m.text),
    ]
      .join("\n")
      .toLowerCase()
    return corpus.includes(q)
  })
}

export function computeSwimlaneSpan(
  tracks: readonly StorylineTrackItem[],
  watermark: number,
): { minChapter: number; maxChapter: number } {
  const nums: number[] = []
  if (watermark > 0) nums.push(watermark)
  for (const t of tracks) {
    if (t.startChapter > 0) nums.push(t.startChapter)
    if (t.lastChapter > 0) nums.push(t.lastChapter)
    if (t.targetResolutionChapter && t.targetResolutionChapter > 0) {
      nums.push(t.targetResolutionChapter)
    }
  }
  if (nums.length === 0) return { minChapter: 1, maxChapter: 10 }
  const minChapter = Math.min(...nums)
  const maxChapter = Math.max(minChapter + 1, ...nums)
  return { minChapter, maxChapter }
}

function toSafePositiveInt(val: number | undefined): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined
  const n = Math.trunc(val)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export function upsertSubplotInStore(
  store: SubplotBoardStore,
  payload: SubplotEditorPayload,
  nowStamp: string,
): { nextStore: SubplotBoardStore; savedId: string } {
  const trimmedTitle = payload.title.trim()
  const existingIdx = payload.id
    ? store.items.findIndex((i) => i.id === payload.id)
    : -1
  const existing = existingIdx >= 0 ? store.items[existingIdx]! : null
  const id = existing?.id ?? payload.id ?? `sub_${Date.now()}_${store.items.length + 1}`
  const safeStart = toSafePositiveInt(payload.startChapter) ?? existing?.startChapter ?? 1
  const safeTarget = toSafePositiveInt(payload.targetResolutionChapter)
  const safeResolved =
    payload.status === "resolved"
      ? (toSafePositiveInt(payload.resolvedChapter) ?? existing?.resolvedChapter)
      : undefined
  const abandoned = payload.abandoned !== undefined ? payload.abandoned : existing?.abandoned

  const nextItem: Subplot = {
    id,
    title: trimmedTitle,
    status: payload.status,
    startChapter: safeStart,
    relatedCharacters: [...payload.relatedCharacters],
    summary: payload.summary.trim(),
    progress: existing ? [...existing.progress] : [],
    notes: payload.notes.trim(),
    lastSeenChapter: existing?.lastSeenChapter ?? safeStart,
    ...(safeTarget !== undefined ? { targetResolutionChapter: safeTarget } : {}),
    ...(safeResolved !== undefined ? { resolvedChapter: safeResolved } : {}),
    ...(abandoned ? { abandoned: true } : {}),
  }

  const nextItems =
    existingIdx >= 0
      ? store.items.map((item, idx) => (idx === existingIdx ? nextItem : item))
      : [...store.items, nextItem]

  return {
    nextStore: { items: nextItems, lastUpdated: nowStamp },
    savedId: id,
  }
}

export function appendSubplotProgressInStore(
  store: SubplotBoardStore,
  subplotId: string,
  progressText: string,
  chapterNumber: number | undefined,
  nowStamp: string,
): SubplotBoardStore {
  const cleanText = progressText.trim()
  if (!cleanText) return store
  const ch = toSafePositiveInt(chapterNumber)
  const entry = ch ? `Ch.${ch}: ${cleanText}` : cleanText

  const nextItems = store.items.map((item) => {
    if (item.id !== subplotId) return item
    const nextLastSeen =
      ch !== undefined ? Math.max(item.lastSeenChapter ?? 0, ch) : item.lastSeenChapter
    return {
      ...item,
      status: item.status === "proposed" ? "active" : item.status,
      progress: [...item.progress, entry],
      ...(nextLastSeen !== undefined ? { lastSeenChapter: nextLastSeen } : {}),
    }
  })
  return { items: nextItems, lastUpdated: nowStamp }
}

export function updateSubplotStatusInStore(
  store: SubplotBoardStore,
  subplotId: string,
  status: SubplotStatus,
  resolvedChapter: number | undefined,
  nowStamp: string,
): SubplotBoardStore {
  const nextItems = store.items.map((item) => {
    if (item.id !== subplotId) return item
    const next: Subplot = { ...item, status }
    if (status === "resolved") {
      const safeResolved = toSafePositiveInt(resolvedChapter)
      next.resolvedChapter =
        safeResolved ?? item.resolvedChapter ?? item.lastSeenChapter ?? item.startChapter
    } else {
      delete next.resolvedChapter
    }
    return next
  })
  return { items: nextItems, lastUpdated: nowStamp }
}

export function deleteSubplotFromStore(
  store: SubplotBoardStore,
  subplotId: string,
  nowStamp: string,
): SubplotBoardStore {
  return {
    items: store.items.filter((i) => i.id !== subplotId),
    lastUpdated: nowStamp,
  }
}
