// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 伏笔管理面板纯辅助逻辑（F1-F15 拆分）：
 * - 表单校验与规范化（复用 @/lib/novel 既有 Foreshadowing 模型，兼容 MCP 写工具与快照）
 * - 500 条目容量上限断言
 * - 状态分桶聚合（planted / advanced / resolved / abandoned）与筛选
 * - 安全 markAbandoned 状态转移守卫（拒绝空 ID 与非 planted/advanced 的非法跨态）
 * - 甘特图窗口/超期计算与章节分组
 *
 * Check #15 合规：本模块严禁直接读写磁盘，所有持久化统一由 foreshadowing-panel.tsx
 * 通过 saveForeshadowingTracker + bumpDataVersion 执行。
 */

import { ABANDONABLE_STATUSES, getForeshadowingWatermark, markAbandoned } from "@/lib/novel/memory"
import type { Foreshadowing, ForeshadowingStatus, ForeshadowingStore } from "@/lib/novel/memory"

export const FORESHADOWING_MAX_ITEMS = 500
export const FORESHADOWING_MAX_CHAPTER = 100_000
export const FORESHADOWING_MAX_NAME_CHARS = 200
export const FORESHADOWING_MAX_TEXT_CHARS = 2_000
export const FORESHADOWING_MAX_LIST_ITEMS = 100
export const FORESHADOWING_MAX_CHAR_ITEM_CHARS = 128
export const FORESHADOWING_MAX_EVENT_ITEM_CHARS = 200

export const FORESHADOWING_GANTT_PLANTED_STALE = 5
export const FORESHADOWING_GANTT_ADVANCED_STALE = 10
export const FORESHADOWING_GANTT_MAX_ROWS = 60

export type ForeshadowingFilterBucket =
  | "all"
  | "unresolved"
  | "planted"
  | "advanced"
  | "resolved"
  | "abandoned"

export type ForeshadowingGanttLevel = "critical" | "warning" | "normal"

export interface ForeshadowingGanttBar {
  start: number
  end: number
  level: ForeshadowingGanttLevel
}

export interface ForeshadowingGanttStats {
  win: { min: number; max: number }
  span: number
  rows: Foreshadowing[]
  current: number
}

export interface ForeshadowingBuckets {
  all: Foreshadowing[]
  unresolved: Foreshadowing[]
  planted: Foreshadowing[]
  advanced: Foreshadowing[]
  resolved: Foreshadowing[]
  abandoned: Foreshadowing[]
}

export interface ForeshadowingFormDraft {
  name: string
  description: string
  status: ForeshadowingStatus
  plantedChapter: string
  advancedChaptersText: string
  resolvedChapter: string
  relatedCharactersText: string
  relatedEventsText: string
  notes: string
}

export type ForeshadowingValidationErrorCode =
  | "nameRequired"
  | "nameTooLong"
  | "nameSingleLine"
  | "nameDuplicate"
  | "plantedChapterInvalid"
  | "resolvedChapterInvalid"
  | "advancedChaptersInvalid"
  | "descriptionTooLong"
  | "notesTooLong"
  | "capacityExceeded"
  | "invalidId"
  | "notFound"
  | "invalidTransition"
  | "cannotCreateAbandoned"

export type ForeshadowingActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ForeshadowingValidationErrorCode }

interface NormalizedForeshadowingFields {
  name: string
  description: string
  status: ForeshadowingStatus
  plantedChapter: number
  advancedChapters: number[]
  resolvedChapter?: number
  relatedCharacters: string[]
  relatedEvents: string[]
  notes: string
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const POSITIVE_INT_TOKEN_RE = /^\d+$/

/** 规范化外部数组输入，防止旧快照缺字段导致运行时异常。 */
export function safeArray<T>(input: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(input) ? input : []
}

/** 计算甘特图展示窗口 [min, max]。 */
export function getForeshadowingGanttWindow(
  items: readonly Foreshadowing[],
  currentChapter: number,
): { min: number; max: number } {
  let min = currentChapter
  let max = currentChapter
  for (const f of safeArray(items)) {
    min = Math.min(min, f.plantedChapter)
    max = Math.max(max, f.plantedChapter)
    if (typeof f.resolvedChapter === "number") max = Math.max(max, f.resolvedChapter)
    for (const a of f.advancedChapters ?? []) max = Math.max(max, a)
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 1, max: 1 }
  return { min, max: Math.max(max, min) }
}

/** 计算单条伏笔的甘特区间与逾期告警等级（abandoned 视为已退出，恒 normal）。 */
export function getForeshadowingGanttBar(
  f: Foreshadowing,
  currentChapter: number,
): ForeshadowingGanttBar {
  const start = f.plantedChapter
  const end = typeof f.resolvedChapter === "number" ? f.resolvedChapter : currentChapter
  let level: ForeshadowingGanttLevel = "normal"
  if (f.status === "planted" && currentChapter - f.plantedChapter >= FORESHADOWING_GANTT_PLANTED_STALE) {
    level = "critical"
  } else if (f.status === "advanced") {
    const adv = safeArray(f.advancedChapters)
    const last = adv.length > 0 ? Math.max(...adv) : undefined
    if (last !== undefined && currentChapter - last >= FORESHADOWING_GANTT_ADVANCED_STALE) level = "warning"
  }
  return { start, end: Math.max(end, start), level }
}

/** 纯计算甘特图渲染统计数据（含 60 行截断）。 */
export function computeForeshadowingGanttStats(items: readonly Foreshadowing[]): ForeshadowingGanttStats {
  const list = safeArray(items)
  const maxPlanted = Math.max(...list.map((f) => f.plantedChapter), 1)
  const win = getForeshadowingGanttWindow(list, maxPlanted)
  const span = Math.max(win.max - win.min, 1)
  const rows = [...list]
    .sort((a, b) => a.plantedChapter - b.plantedChapter)
    .slice(0, FORESHADOWING_GANTT_MAX_ROWS)
  return { win, span, rows, current: win.max }
}

/** 按章节号分组并升序排列，缺省章节号落入 "?" 桶并排在末尾。 */
export function groupForeshadowingsByChapter(
  items: readonly Foreshadowing[],
  chapterOf: (item: Foreshadowing) => number | undefined,
): Array<{ chapter: number | undefined; items: Foreshadowing[] }> {
  const order: Array<number | undefined> = []
  const buckets = new Map<string, Foreshadowing[]>()
  for (const item of safeArray(items)) {
    const chapter = chapterOf(item)
    const key = chapter === undefined ? "?" : String(chapter)
    const bucket = buckets.get(key)
    if (bucket) bucket.push(item)
    else {
      buckets.set(key, [item])
      order.push(chapter)
    }
  }
  return order
    .map((chapter) => ({
      chapter,
      items: buckets.get(chapter === undefined ? "?" : String(chapter)) ?? [],
    }))
    .sort((a, b) => (a.chapter ?? Number.POSITIVE_INFINITY) - (b.chapter ?? Number.POSITIVE_INFINITY))
}

/** 按章节范围（planted / advanced / resolved 任一命中）过滤伏笔列表。 */
export function filterForeshadowingsByChapterRange(
  items: readonly Foreshadowing[],
  rangeFrom: string,
  rangeTo: string,
): Foreshadowing[] {
  const list = safeArray(items)
  const fromNum = rangeFrom.trim() === "" ? -Infinity : Number(rangeFrom)
  const toNum = rangeTo.trim() === "" ? Infinity : Number(rangeTo)
  const inRange = (n: number) => n >= fromNum && n <= toNum
  return list.filter(
    (f) =>
      inRange(f.plantedChapter) ||
      (typeof f.resolvedChapter === "number" && inRange(f.resolvedChapter)) ||
      (f.advancedChapters ?? []).some(inRange),
  )
}

/**
 * 将伏笔列表按状态聚合分桶：
 * - `unresolved` 容纳 planted / advanced 与历史未知状态（与既有未解决口径一致）；
 * - `planted` / `advanced` / `resolved` / `abandoned` 各自严格分桶；
 * - `abandoned` 独立成桶，不再混入 `unresolved` 或 `resolved`。
 */
export function bucketForeshadowings(items: readonly Foreshadowing[]): ForeshadowingBuckets {
  const all: Foreshadowing[] = []
  const unresolved: Foreshadowing[] = []
  const planted: Foreshadowing[] = []
  const advanced: Foreshadowing[] = []
  const resolved: Foreshadowing[] = []
  const abandoned: Foreshadowing[] = []

  for (const item of safeArray(items)) {
    all.push(item)
    if (item.status === "resolved") {
      resolved.push(item)
    } else if (item.status === "abandoned") {
      abandoned.push(item)
    } else {
      unresolved.push(item)
      if (item.status === "planted") {
        planted.push(item)
      } else if (item.status === "advanced") {
        advanced.push(item)
      }
    }
  }

  return { all, unresolved, planted, advanced, resolved, abandoned }
}

/** 按筛选桶位过滤伏笔条目。 */
export function filterForeshadowings(
  items: readonly Foreshadowing[],
  filter: ForeshadowingFilterBucket,
): Foreshadowing[] {
  const buckets = bucketForeshadowings(items)
  switch (filter) {
    case "all":
      return buckets.all
    case "unresolved":
      return buckets.unresolved
    case "planted":
      return buckets.planted
    case "advanced":
      return buckets.advanced
    case "resolved":
      return buckets.resolved
    case "abandoned":
      return buckets.abandoned
  }
}

/** 判断伏笔条目总数是否达到 500 上限。 */
export function isForeshadowingAtCapacity(items: readonly Foreshadowing[]): boolean {
  return safeArray(items).length >= FORESHADOWING_MAX_ITEMS
}

/** 500 条目容量上限断言：达到或超过上限时拒绝继续新增。 */
export function assertForeshadowingCapacity(
  items: readonly Foreshadowing[],
): ForeshadowingActionResult<true> {
  if (isForeshadowingAtCapacity(items)) {
    return { ok: false, code: "capacityExceeded" }
  }
  return { ok: true, value: true }
}

/** 构造新建表单初始草稿。 */
export function createEmptyFormDraft(defaultChapter = 1): ForeshadowingFormDraft {
  const safeChapter =
    Number.isSafeInteger(defaultChapter) && defaultChapter >= 1
      ? Math.min(defaultChapter, FORESHADOWING_MAX_CHAPTER)
      : 1
  return {
    name: "",
    description: "",
    status: "planted",
    plantedChapter: String(safeChapter),
    advancedChaptersText: "",
    resolvedChapter: "",
    relatedCharactersText: "",
    relatedEventsText: "",
    notes: "",
  }
}

/** 将现有伏笔条目转为表单编辑草稿。 */
export function foreshadowingToFormDraft(item: Foreshadowing): ForeshadowingFormDraft {
  const adv = safeArray(item.advancedChapters)
  const chars = safeArray(item.relatedCharacters)
  const events = safeArray(item.relatedEvents)
  return {
    name: item.name ?? "",
    description: item.description ?? "",
    status: item.status ?? "planted",
    plantedChapter: Number.isFinite(item.plantedChapter) ? String(item.plantedChapter) : "1",
    advancedChaptersText: adv.join(", "),
    resolvedChapter:
      typeof item.resolvedChapter === "number" && Number.isFinite(item.resolvedChapter)
        ? String(item.resolvedChapter)
        : "",
    relatedCharactersText: chars.join(", "),
    relatedEventsText: events.join(", "),
    notes: item.notes ?? "",
  }
}

/**
 * 生成确定性 ASCII 伏笔 ID（兼容 MCP `validateAsciiId` 的 `[a-zA-Z0-9_-]{1,128}` 约束）。
 */
export function generateForeshadowingId(
  name: string,
  existingIds: ReadonlySet<string>,
): string {
  let hash = 0x811c9dc5
  const trimmed = name.trim()
  for (let i = 0; i < trimmed.length; i += 1) {
    hash ^= trimmed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  const hex = (hash >>> 0).toString(16).padStart(8, "0")
  const base = `fs_${hex}`
  let candidate = base
  let suffix = 2
  while (existingIds.has(candidate)) {
    candidate = `${base}_${suffix}`
    suffix += 1
  }
  return candidate
}

function parsePositiveChapter(raw: string): number | null {
  const trimmed = raw.trim()
  if (!POSITIVE_INT_TOKEN_RE.test(trimmed)) return null
  const num = Number(trimmed)
  if (!Number.isSafeInteger(num) || num < 1 || num > FORESHADOWING_MAX_CHAPTER) return null
  return num
}

function parseAdvancedChapters(raw: string): number[] | null {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const tokens = trimmed.split(/[,，、\s]+/).filter(Boolean)
  if (tokens.length > FORESHADOWING_MAX_CHAPTER) return null
  const seen = new Set<number>()
  for (const token of tokens) {
    const parsed = parsePositiveChapter(token)
    if (parsed === null) return null
    seen.add(parsed)
  }
  const sorted = [...seen].sort((a, b) => a - b)
  return sorted.length <= 200 ? sorted : null
}

function parseTagList(raw: string, maxItems: number, maxItemChars: number): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const parts = trimmed.split(/[,，、\n]+/)
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of parts) {
    const cleaned = part.replace(CONTROL_CHAR_RE, " ").trim().slice(0, maxItemChars)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= maxItems) break
  }
  return out
}

/** 校验并规范化伏笔创建/编辑表单草稿。 */
export function validateAndNormalizeForeshadowingDraft(
  draft: ForeshadowingFormDraft,
  existingItems: readonly Foreshadowing[],
  options?: { editingId?: string; currentStatus?: ForeshadowingStatus },
): ForeshadowingActionResult<NormalizedForeshadowingFields> {
  const items = safeArray(existingItems)
  const editingId = options?.editingId?.trim() || undefined

  if (!editingId) {
    const capCheck = assertForeshadowingCapacity(items)
    if (!capCheck.ok) return capCheck
    if (draft.status === "abandoned") {
      return { ok: false, code: "cannotCreateAbandoned" }
    }
  } else {
    const currentStatus = options?.currentStatus
    if (draft.status === "abandoned" && currentStatus === "resolved") {
      return { ok: false, code: "invalidTransition" }
    }
    if (currentStatus === "abandoned" && draft.status !== "abandoned") {
      return { ok: false, code: "invalidTransition" }
    }
  }

  const rawName = draft.name ?? ""
  if (CONTROL_CHAR_RE.test(rawName)) {
    return { ok: false, code: "nameSingleLine" }
  }
  const name = rawName.trim()
  if (!name) {
    return { ok: false, code: "nameRequired" }
  }
  if (name.length > FORESHADOWING_MAX_NAME_CHARS) {
    return { ok: false, code: "nameTooLong" }
  }
  const duplicated = items.some(
    (entry) => entry.id !== editingId && entry.name.trim() === name,
  )
  if (duplicated) {
    return { ok: false, code: "nameDuplicate" }
  }

  const plantedChapter = parsePositiveChapter(draft.plantedChapter ?? "")
  if (plantedChapter === null) {
    return { ok: false, code: "plantedChapterInvalid" }
  }

  const advancedChapters = parseAdvancedChapters(draft.advancedChaptersText ?? "")
  if (advancedChapters === null) {
    return { ok: false, code: "advancedChaptersInvalid" }
  }

  let resolvedChapter: number | undefined
  if (draft.status === "resolved") {
    const rawResolved = (draft.resolvedChapter ?? "").trim()
    if (rawResolved !== "") {
      const parsed = parsePositiveChapter(rawResolved)
      if (parsed === null) {
        return { ok: false, code: "resolvedChapterInvalid" }
      }
      resolvedChapter = parsed
    }
  }

  const description = (draft.description ?? "").trim()
  if (description.length > FORESHADOWING_MAX_TEXT_CHARS) {
    return { ok: false, code: "descriptionTooLong" }
  }

  const notes = (draft.notes ?? "").trim()
  if (notes.length > FORESHADOWING_MAX_TEXT_CHARS) {
    return { ok: false, code: "notesTooLong" }
  }

  return {
    ok: true,
    value: {
      name,
      description,
      status: draft.status,
      plantedChapter,
      advancedChapters,
      ...(resolvedChapter !== undefined ? { resolvedChapter } : {}),
      relatedCharacters: parseTagList(
        draft.relatedCharactersText ?? "",
        FORESHADOWING_MAX_LIST_ITEMS,
        FORESHADOWING_MAX_CHAR_ITEM_CHARS,
      ),
      relatedEvents: parseTagList(
        draft.relatedEventsText ?? "",
        FORESHADOWING_MAX_LIST_ITEMS,
        FORESHADOWING_MAX_EVENT_ITEM_CHARS,
      ),
      notes,
    },
  }
}

/** 纯函数：校验并向伏笔列表新增一条条目（强制 500 上限守卫，不修改原数组）。 */
export function addForeshadowingToItems(
  items: readonly Foreshadowing[],
  draft: ForeshadowingFormDraft,
): ForeshadowingActionResult<{ items: Foreshadowing[]; created: Foreshadowing }> {
  const list = safeArray(items)
  const normalized = validateAndNormalizeForeshadowingDraft(draft, list)
  if (!normalized.ok) return normalized

  const existingIds = new Set(list.map((entry) => entry.id))
  const created: Foreshadowing = {
    id: generateForeshadowingId(normalized.value.name, existingIds),
    ...normalized.value,
  }
  return {
    ok: true,
    value: {
      items: [...list, created],
      created,
    },
  }
}

/** 安全状态转移守卫：校验非空 ID 与合法态（仅 planted/advanced → abandoned），委托 domain `markAbandoned`。 */
export function tryMarkAbandoned(
  item: Foreshadowing,
): ForeshadowingActionResult<Foreshadowing> {
  if (!item || typeof item.id !== "string" || item.id.trim() === "") {
    return { ok: false, code: "invalidId" }
  }
  if (!ABANDONABLE_STATUSES.includes(item.status)) {
    return { ok: false, code: "invalidTransition" }
  }
  try {
    return { ok: true, value: markAbandoned(item) }
  } catch {
    return { ok: false, code: "invalidTransition" }
  }
}

/** 纯函数：原位更新指定 ID 伏笔条目（包含状态转移守卫，不修改原数组）。 */
export function updateForeshadowingInItems(
  items: readonly Foreshadowing[],
  id: string,
  draft: ForeshadowingFormDraft,
): ForeshadowingActionResult<{ items: Foreshadowing[]; updated: Foreshadowing }> {
  const trimmedId = typeof id === "string" ? id.trim() : ""
  if (!trimmedId) {
    return { ok: false, code: "invalidId" }
  }
  const list = safeArray(items)
  const index = list.findIndex((entry) => entry.id === trimmedId)
  if (index < 0) {
    return { ok: false, code: "notFound" }
  }

  const existing = list[index]
  const normalized = validateAndNormalizeForeshadowingDraft(draft, list, {
    editingId: trimmedId,
    currentStatus: existing.status,
  })
  if (!normalized.ok) return normalized

  let base = existing
  if (normalized.value.status === "abandoned" && existing.status !== "abandoned") {
    const abandonedResult = tryMarkAbandoned(existing)
    if (!abandonedResult.ok) return abandonedResult
    base = abandonedResult.value
  }

  const updated: Foreshadowing = {
    id: base.id,
    name: normalized.value.name,
    description: normalized.value.description,
    status: normalized.value.status,
    plantedChapter: normalized.value.plantedChapter,
    advancedChapters: normalized.value.advancedChapters,
    ...(normalized.value.resolvedChapter !== undefined
      ? { resolvedChapter: normalized.value.resolvedChapter }
      : {}),
    relatedCharacters: normalized.value.relatedCharacters,
    relatedEvents: normalized.value.relatedEvents,
    notes: normalized.value.notes,
  }

  const next = [...list]
  next[index] = updated
  return {
    ok: true,
    value: {
      items: next,
      updated,
    },
  }
}

/** 纯函数：在指定章节为活跃伏笔记录推进节点（校验 ID/存在性/活跃态，自动去重排序并钳制章号上限）。 */
export function advanceForeshadowingInItems(
  items: readonly Foreshadowing[],
  id: string,
  chapter?: number,
): ForeshadowingActionResult<{ items: Foreshadowing[]; updated: Foreshadowing }> {
  const trimmedId = typeof id === "string" ? id.trim() : ""
  if (!trimmedId) {
    return { ok: false, code: "invalidId" }
  }
  const list = safeArray(items)
  const index = list.findIndex((entry) => entry.id === trimmedId)
  if (index < 0) {
    return { ok: false, code: "notFound" }
  }
  const target = list[index]
  if (target.status === "resolved" || target.status === "abandoned") {
    return { ok: false, code: "invalidTransition" }
  }
  const watermark = Math.min(Math.max(1, getForeshadowingWatermark(list)), FORESHADOWING_MAX_CHAPTER)
  const clampedPlanted =
    typeof target.plantedChapter === "number" &&
    Number.isFinite(target.plantedChapter) &&
    target.plantedChapter >= 1
      ? Math.min(Math.floor(target.plantedChapter), FORESHADOWING_MAX_CHAPTER)
      : 1
  const rawChapter =
    typeof chapter === "number" && Number.isFinite(chapter) && chapter >= 1
      ? Math.min(Math.floor(chapter), FORESHADOWING_MAX_CHAPTER)
      : watermark
  const nextChapter = Math.max(clampedPlanted, rawChapter)
  const existingAdvanced = safeArray(target.advancedChapters)
    .filter((ch) => typeof ch === "number" && Number.isFinite(ch) && ch >= 1)
    .map((ch) => Math.min(Math.floor(ch), FORESHADOWING_MAX_CHAPTER))
  const nextAdvanced = Array.from(new Set([...existingAdvanced, nextChapter])).sort((a, b) => a - b)

  const updated: Foreshadowing = {
    ...target,
    status: target.status === "planted" ? "advanced" : target.status,
    advancedChapters: nextAdvanced,
  }
  const next = [...list]
  next[index] = updated
  return {
    ok: true,
    value: {
      items: next,
      updated,
    },
  }
}

/** 纯函数：将指定 ID 伏笔快速标记为已回收（自动对齐当前库章节水位）。 */
export function resolveForeshadowingInItems(
  items: readonly Foreshadowing[],
  id: string,
  resolvedChapter?: number,
): ForeshadowingActionResult<{ items: Foreshadowing[]; updated: Foreshadowing }> {
  const trimmedId = typeof id === "string" ? id.trim() : ""
  if (!trimmedId) {
    return { ok: false, code: "invalidId" }
  }
  const list = safeArray(items)
  const index = list.findIndex((entry) => entry.id === trimmedId)
  if (index < 0) {
    return { ok: false, code: "notFound" }
  }
  const target = list[index]
  if (target.status === "resolved" || target.status === "abandoned") {
    return { ok: false, code: "invalidTransition" }
  }
  const watermark = getForeshadowingWatermark(list)
  const nextChapter =
    typeof resolvedChapter === "number" &&
    Number.isSafeInteger(resolvedChapter) &&
    resolvedChapter >= 1
      ? Math.min(resolvedChapter, FORESHADOWING_MAX_CHAPTER)
      : Math.max(target.plantedChapter || 1, watermark)

  const updated: Foreshadowing = {
    ...target,
    status: "resolved",
    resolvedChapter: nextChapter,
  }
  const next = [...list]
  next[index] = updated
  return {
    ok: true,
    value: {
      items: next,
      updated,
    },
  }
}

/** 纯函数：按 ID 废弃伏笔，执行非空 ID 与合法态守卫，返回新数组。 */
export function abandonForeshadowingInItems(
  items: readonly Foreshadowing[],
  id: string,
): ForeshadowingActionResult<{ items: Foreshadowing[]; updated: Foreshadowing }> {
  const trimmedId = typeof id === "string" ? id.trim() : ""
  if (!trimmedId) {
    return { ok: false, code: "invalidId" }
  }
  const list = safeArray(items)
  const index = list.findIndex((entry) => entry.id === trimmedId)
  if (index < 0) {
    return { ok: false, code: "notFound" }
  }
  const marked = tryMarkAbandoned(list[index])
  if (!marked.ok) return marked

  const next = [...list]
  next[index] = marked.value
  return {
    ok: true,
    value: {
      items: next,
      updated: marked.value,
    },
  }
}

/** 纯函数：按 ID 删除伏笔，拒绝空 ID 与不存在的条目，返回新数组。 */
export function deleteForeshadowingFromItems(
  items: readonly Foreshadowing[],
  id: string,
): ForeshadowingActionResult<{ items: Foreshadowing[]; removed: Foreshadowing }> {
  const trimmedId = typeof id === "string" ? id.trim() : ""
  if (!trimmedId) {
    return { ok: false, code: "invalidId" }
  }
  const list = safeArray(items)
  const index = list.findIndex((entry) => entry.id === trimmedId)
  if (index < 0) {
    return { ok: false, code: "notFound" }
  }
  const removed = list[index]
  return {
    ok: true,
    value: {
      items: list.filter((_, idx) => idx !== index),
      removed,
    },
  }
}

/** 构造供 saveForeshadowingTracker 写盘的新 Store 对象。 */
export function buildForeshadowingStore(
  items: readonly Foreshadowing[],
  now?: string,
): ForeshadowingStore {
  return {
    items: [...safeArray(items)],
    lastUpdated: now ?? new Date().toISOString(),
  }
}
