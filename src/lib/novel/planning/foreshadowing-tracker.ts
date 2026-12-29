import { createDomainContainerSliceStore } from "../domain-store-containers"

export type ForeshadowingStatus = "planted" | "advanced" | "resolved" | "abandoned"

/** 章节号安全上限：防止恶意或损坏快照的超大章号（如 1e9）拖垮下游时间链/滑窗计算。 */
export const FORESHADOWING_MAX_CHAPTER = 100_000

/** 状态转移合法性：markAbandoned 仅允许 planted/advanced → abandoned。 */
export const ABANDONABLE_STATUSES: readonly ForeshadowingStatus[] = ["planted", "advanced"]

export type ForeshadowingSource = "manual" | "mcp" | "snapshot"

/** 伏笔跨度层级：用于区分短线微伏笔与跨卷/史诗长线伏笔的提醒窗口。 */
export type ForeshadowingHorizon = "micro" | "arc" | "volume" | "epic"

export const FORESHADOWING_HORIZONS: readonly ForeshadowingHorizon[] = [
  "micro",
  "arc",
  "volume",
  "epic",
]

export interface Foreshadowing {
  id: string
  name: string
  description: string
  status: ForeshadowingStatus
  plantedChapter: number
  advancedChapters: number[]
  resolvedChapter?: number
  relatedCharacters: string[]
  relatedEvents: string[]
  notes: string
  /** 条目来源（Issue #51）：区分人工/MCP 维护与快照折叠，防止重建投影时清空人工/MCP 条目。 */
  source?: ForeshadowingSource
  /** 伏笔跨度层级（Issue #104-1）：micro/arc/volume/epic。 */
  horizon?: ForeshadowingHorizon
  /** 预期回收所在卷号（正整数）。 */
  targetVolume?: number
  /** 预期回收章节窗口 `[minChapter, maxChapter]`。 */
  targetPayoffRange?: [number, number]
  /** 下次计划触达/推进章节号（正整数）。 */
  nextTouchChapter?: number
}

export interface ForeshadowingStore {
  items: Foreshadowing[]
  lastUpdated: string
}

export function createEmptyForeshadowingStore(): ForeshadowingStore {
  return { items: [], lastUpdated: new Date().toISOString() }
}

function clampPositiveChapter(value: unknown, fallback = 1): number {
  const num = typeof value === "number" ? Math.floor(value) : Number.NaN
  if (!Number.isFinite(num) || num < 1) {
    return Math.min(Math.max(1, Math.floor(fallback)), FORESHADOWING_MAX_CHAPTER)
  }
  return Math.min(num, FORESHADOWING_MAX_CHAPTER)
}

function isForeshadowingHorizon(value: unknown): value is ForeshadowingHorizon {
  return (
    value === "micro" ||
    value === "arc" ||
    value === "volume" ||
    value === "epic"
  )
}

function sanitizeOptionalPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return undefined
  }
  return Math.min(Math.floor(value), FORESHADOWING_MAX_CHAPTER)
}

function sanitizeTargetPayoffRange(value: unknown): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined
  const [rawStart, rawEnd] = value
  if (
    typeof rawStart !== "number" ||
    !Number.isFinite(rawStart) ||
    typeof rawEnd !== "number" ||
    !Number.isFinite(rawEnd)
  ) {
    return undefined
  }
  const clampedStart = Math.min(Math.max(1, Math.floor(rawStart)), FORESHADOWING_MAX_CHAPTER)
  const clampedEnd = Math.min(Math.max(1, Math.floor(rawEnd)), FORESHADOWING_MAX_CHAPTER)
  return clampedStart <= clampedEnd ? [clampedStart, clampedEnd] : [clampedEnd, clampedStart]
}

function sanitizeAdvancedChapters(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<number>()
  for (const ch of raw) {
    if (typeof ch === "number" && Number.isFinite(ch) && ch >= 1) {
      seen.add(Math.min(Math.floor(ch), FORESHADOWING_MAX_CHAPTER))
    }
  }
  return Array.from(seen).sort((a, b) => a - b)
}

function setOrDeleteField<K extends keyof Foreshadowing>(
  target: Foreshadowing,
  key: K,
  value: Foreshadowing[K] | undefined,
): void {
  if (value !== undefined) {
    target[key] = value
  } else if (key in target) {
    delete target[key]
  }
}

export function sanitizeForeshadowingItem(item: Foreshadowing): Foreshadowing {
  const sanitized: Foreshadowing = {
    ...item,
    plantedChapter: clampPositiveChapter(item.plantedChapter, 1),
    advancedChapters: sanitizeAdvancedChapters(item.advancedChapters),
  }
  setOrDeleteField(sanitized, "resolvedChapter", sanitizeOptionalPositiveInt(item.resolvedChapter))
  setOrDeleteField(
    sanitized,
    "horizon",
    isForeshadowingHorizon(item.horizon) ? item.horizon : undefined,
  )
  setOrDeleteField(sanitized, "targetVolume", sanitizeOptionalPositiveInt(item.targetVolume))
  setOrDeleteField(
    sanitized,
    "targetPayoffRange",
    sanitizeTargetPayoffRange(item.targetPayoffRange),
  )
  setOrDeleteField(
    sanitized,
    "nextTouchChapter",
    sanitizeOptionalPositiveInt(item.nextTouchChapter),
  )
  return sanitized
}

function foreshadowingLastActivityChapter(item: Foreshadowing): number {
  let latest =
    typeof item.plantedChapter === "number" && Number.isFinite(item.plantedChapter) && item.plantedChapter >= 1
      ? Math.min(Math.floor(item.plantedChapter), FORESHADOWING_MAX_CHAPTER)
      : 0
  if (
    typeof item.resolvedChapter === "number" &&
    Number.isFinite(item.resolvedChapter) &&
    item.resolvedChapter >= 1
  ) {
    latest = Math.max(latest, Math.min(Math.floor(item.resolvedChapter), FORESHADOWING_MAX_CHAPTER))
  }
  for (const ch of item.advancedChapters ?? []) {
    if (typeof ch === "number" && Number.isFinite(ch) && ch >= 1) {
      latest = Math.max(latest, Math.min(Math.floor(ch), FORESHADOWING_MAX_CHAPTER))
    }
  }
  return latest
}

/**
 * 百章级伏笔留存策略（确定性纯函数）：
 * - 当活跃伏笔（planted/advanced）数量 <= cap 时，绝不驱逐任何活跃伏笔；
 * - 优先驱逐最早的已回收/已废弃（resolved/abandoned）伏笔；
 * - 最终恢复原相对顺序，不修改入参数组。
 */
export function retainForeshadowingItems(
  items: readonly Foreshadowing[],
  cap: number,
): Foreshadowing[] {
  if (cap <= 0 || items.length === 0) return []
  if (items.length <= cap) return [...items]

  const active: Array<{ index: number; latestChapter: number }> = []
  const inactive: Array<{ index: number; latestChapter: number }> = []

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    const entry = { index: i, latestChapter: foreshadowingLastActivityChapter(item) }
    if (item.status === "planted" || item.status === "advanced") {
      active.push(entry)
    } else {
      inactive.push(entry)
    }
  }

  const keptIndices = new Set<number>()
  if (active.length <= cap) {
    for (const entry of active) keptIndices.add(entry.index)
    const remainingSlots = cap - active.length
    if (remainingSlots > 0 && inactive.length > 0) {
      inactive.sort((a, b) => {
        if (b.latestChapter !== a.latestChapter) return b.latestChapter - a.latestChapter
        return b.index - a.index
      })
      for (let i = 0; i < remainingSlots && i < inactive.length; i += 1) {
        keptIndices.add(inactive[i].index)
      }
    }
  } else {
    active.sort((a, b) => {
      if (b.latestChapter !== a.latestChapter) return b.latestChapter - a.latestChapter
      return b.index - a.index
    })
    for (let i = 0; i < cap && i < active.length; i += 1) {
      keptIndices.add(active[i].index)
    }
  }

  return items.filter((_, index) => keptIndices.has(index))
}

// E-03 + Phase 3 Wave 3C: 统一经 createDomainContainerSliceStore 落盘至
// `.novel/plot-store.json` 的 `foreshadowing` 分片（旧 `.novel/foreshadowing-tracker.json` 只读回退）。
const store = createDomainContainerSliceStore<ForeshadowingStore>(
  "foreshadowing",
  createEmptyForeshadowingStore,
  { arrayFieldCaps: { items: { cap: 500, retain: retainForeshadowingItems } } },
)

export async function saveForeshadowingTracker(
  projectPath: string,
  storeData: ForeshadowingStore,
): Promise<void> {
  await store.save(projectPath, storeData)
}

export async function loadForeshadowingTracker(
  projectPath: string,
): Promise<ForeshadowingStore> {
  const loaded = await store.load(projectPath)
  const rawItems = Array.isArray(loaded.items) ? loaded.items : []
  return {
    ...loaded,
    items: rawItems.map(sanitizeForeshadowingItem),
  }
}

/**
 * 当前活跃伏笔（planted/advanced）：编辑器注入通道的上游真源。
 * resolved/abandoned 视为已退出伏笔链（与 markAbandoned/toContextText/debt 分析同口径）。
 */
export function getActiveForeshadowings(store: ForeshadowingStore): Foreshadowing[] {
  return store.items.filter((f) => f.status === "planted" || f.status === "advanced")
}

/**
 * 伏笔库章节水位：items 引用的最大章节号（至少 1）。
 * 与 foreshadowing-panel 甘特 current 口径一致：无独立 currentChapter 真源时，
 * 以库内最大引用为水位，避免在编辑器侧发明章节解析启发式。
 */
export function getForeshadowingWatermark(items: readonly Foreshadowing[]): number {
  let max = 1
  for (const f of items) {
    if (typeof f.plantedChapter === "number" && Number.isFinite(f.plantedChapter) && f.plantedChapter >= 1) {
      max = Math.max(max, Math.min(Math.floor(f.plantedChapter), FORESHADOWING_MAX_CHAPTER))
    }
    if (typeof f.resolvedChapter === "number" && Number.isFinite(f.resolvedChapter) && f.resolvedChapter >= 1) {
      max = Math.max(max, Math.min(Math.floor(f.resolvedChapter), FORESHADOWING_MAX_CHAPTER))
    }
    for (const a of f.advancedChapters ?? []) {
      if (typeof a === "number" && Number.isFinite(a) && a >= 1) {
        max = Math.max(max, Math.min(Math.floor(a), FORESHADOWING_MAX_CHAPTER))
      }
    }
  }
  return max
}
/**
 * 将伏笔标记为「已废弃」：合法转移为 planted/advanced → abandoned；
 * 已是 resolved 或 abandoned 的项拒绝变更并抛错（防误弃已回收/已废弃伏笔）。
 * 返回变更后的新对象（immutable），不原地改写入参。
 */
export function markAbandoned(f: Foreshadowing): Foreshadowing {
  if (f.status === "resolved" || f.status === "abandoned") {
    throw new Error(
      `无法废弃已 ${f.status} 的伏笔 "${f.name}"（仅 planted/advanced 可 → abandoned）`,
    )
  }
  return { ...f, status: "abandoned" }
}

export function foreshadowingToContextText(store: ForeshadowingStore): string {
  // abandoned 视为已退出活跃伏笔链：不进入生成链上下文（与 resolved 等价过滤）。
  const unresolved = getActiveForeshadowings(store)
  if (unresolved.length === 0) return ""
  return unresolved
    .map(
      (f) =>
        `- [${f.status === "planted" ? "已埋设" : "推进中"}] ${f.name}：${f.description}（第${f.plantedChapter}章埋设）`,
    )
    .join("\n")
}