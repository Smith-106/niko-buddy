/**
 * 64 号实施（63 号共识 §6 缺口 8）：ChunkAnnotation — hit-rag 标注回注闭环 + MOD-05 HITL 治理.
 *
 * 吸收来源：reference/hit-rag（chunk 标注 → 版本化 → 召回消费闭环）模式；
 * 只借模式不借代码（license 核验同 55 号 W3-2 口径）。
 *
 * 定位：检索侧 chunk 级人工/反馈标注，标注随内容指纹版本化（内容变更 →
 * 指纹失配 → 标注自动失效），召回侧按标注极性加减分。支持修订原因（reason）、
 * 标签（tags）、极性/标签/修订审计日志（history）与别名标签合并归一化。
 * 持久化 `.niko-buddy/chunk-annotations.json`（writeFileAtomic 原子写，损坏 → 空库
 * 安全降级）。
 */

import { writeFileAtomic, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"

export type AnnotationPolarity = "positive" | "negative"

export type ChunkAnnotationHistoryAction =
  | "create"
  | "polarity_change"
  | "revise_reason"
  | "tags_update"
  | "tag_alias_merge"

export interface ChunkAnnotationHistoryEntry {
  at: string
  action: ChunkAnnotationHistoryAction
  polarity?: AnnotationPolarity
  weight?: 1 | -1
  reason?: string
  tags?: string[]
  previousReason?: string
  previousTags?: string[]
  note?: string
}

export interface ChunkAnnotation {
  /** chunk 身份 = chunkFingerprint(chunk.text)（继承 v1: 版本位语义）。 */
  chunkId: string
  polarity: AnnotationPolarity
  chapter: number
  /** 溯源 RetrievalTraceEntry id（feedback 源标注必填，人工标注可缺）。 */
  traceId?: string
  /** 标注权重（当前固定 ±1；未来可扩展分级）。 */
  weight: 1 | -1
  note?: string
  /** 修订原因（HITL 批注说明）。 */
  reason?: string
  /** 归一化标签集合。 */
  tags?: string[]
  /** 极性/标签/修订审计日志。 */
  history?: ChunkAnnotationHistoryEntry[]
  createdAt: string
  updatedAt?: string
}

export interface ChunkAnnotationStore {
  version: 1
  annotations: ChunkAnnotation[]
  /** 全局标签别名表（alias -> canonicalTag）。 */
  tagAliases?: Record<string, string>
  /** 跨条目操作审计日志（如别名合并）。 */
  history?: ChunkAnnotationHistoryEntry[]
  lastUpdated: string
}

export interface ChunkAnnotationSummary {
  chunkId: string
  boost: number
  polarity: AnnotationPolarity | null
  reason: string
  tags: string[]
  history: ChunkAnnotationHistoryEntry[]
  latestUpdatedAt?: string
}

export function createEmptyChunkAnnotationStore(): ChunkAnnotationStore {
  return { version: 1, annotations: [], lastUpdated: new Date().toISOString() }
}

const ANNOTATION_FILE = ".niko-buddy/chunk-annotations.json"

export function chunkAnnotationsPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${ANNOTATION_FILE}`
}

function resolveTagThroughAliases(
  tag: string,
  tagAliases?: Readonly<Record<string, string>>,
): string {
  let cur = tag.trim()
  if (!cur || !tagAliases) return cur
  const visited = new Set<string>()
  while (tagAliases[cur] && !visited.has(cur)) {
    visited.add(cur)
    cur = tagAliases[cur].trim()
  }
  return cur
}

/** 归一化标签数组：去空白、去重，并按别名表折叠。 */
export function normalizeAnnotationTags(
  tags: readonly string[] | undefined,
  tagAliases?: Readonly<Record<string, string>>,
): string[] {
  if (!tags || tags.length === 0) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of tags) {
    if (typeof raw !== "string") continue
    const resolved = resolveTagThroughAliases(raw, tagAliases)
    if (!resolved || seen.has(resolved)) continue
    seen.add(resolved)
    out.push(resolved)
  }
  return out
}

function sameTags(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const arrA = a ?? []
  const arrB = b ?? []
  if (arrA.length !== arrB.length) return false
  for (let i = 0; i < arrA.length; i += 1) {
    if (arrA[i] !== arrB[i]) return false
  }
  return true
}

/**
 * 追加标注（幂等：同 chunkId+polarity+chapter+weight 且无新 reason/tags 变更时跳过；
 * 正负各自累加不互删）。若相同记录携带新的 reason 或 tags，则就地修订并记入审计日志。
 * 纯函数：输入 store 不变，返回新 store。
 */
export function annotateChunk(
  store: ChunkAnnotationStore,
  a: ChunkAnnotation,
): ChunkAnnotationStore {
  const now = a.updatedAt ?? a.createdAt ?? new Date().toISOString()
  const normReason = a.reason?.trim() || undefined
  const normTags = normalizeAnnotationTags(a.tags, store.tagAliases)

  const existingIndex = store.annotations.findIndex(
    (x) =>
      x.chunkId === a.chunkId &&
      x.polarity === a.polarity &&
      x.chapter === a.chapter &&
      x.weight === a.weight,
  )

  if (existingIndex !== -1) {
    const existing = store.annotations[existingIndex]
    const prevReason = existing.reason?.trim() || undefined
    const prevTags = existing.tags ?? []
    const reasonChanged = normReason !== undefined && normReason !== prevReason
    const tagsChanged = a.tags !== undefined && !sameTags(normTags, prevTags)
    if (!reasonChanged && !tagsChanged) {
      return store
    }
    const nextHistory: ChunkAnnotationHistoryEntry[] = [
      ...(existing.history ?? []),
      ...(reasonChanged
        ? [
            {
              at: now,
              action: "revise_reason" as const,
              polarity: existing.polarity,
              weight: existing.weight,
              reason: normReason,
              previousReason: prevReason,
            },
          ]
        : []),
      ...(tagsChanged
        ? [
            {
              at: now,
              action: "tags_update" as const,
              polarity: existing.polarity,
              weight: existing.weight,
              tags: normTags,
              previousTags: prevTags,
            },
          ]
        : []),
    ]
    const updated: ChunkAnnotation = {
      ...existing,
      ...(normReason !== undefined ? { reason: normReason } : {}),
      ...(a.tags !== undefined ? { tags: normTags } : {}),
      history: nextHistory,
      updatedAt: now,
    }
    const nextAnnotations = store.annotations.map((item, idx) =>
      idx === existingIndex ? updated : item,
    )
    return {
      ...store,
      annotations: nextAnnotations,
      lastUpdated: new Date().toISOString(),
    }
  }

  const initialHistory: ChunkAnnotationHistoryEntry[] =
    a.history && a.history.length > 0
      ? [...a.history]
      : [
          {
            at: a.createdAt || now,
            action: "create",
            polarity: a.polarity,
            weight: a.weight,
            ...(normReason ? { reason: normReason } : {}),
            ...(normTags.length > 0 ? { tags: normTags } : {}),
          },
        ]

  const nextEntry: ChunkAnnotation = {
    ...a,
    ...(normReason !== undefined ? { reason: normReason } : {}),
    ...(normTags.length > 0 ? { tags: normTags } : {}),
    history: initialHistory,
  }

  return {
    ...store,
    version: 1,
    annotations: [...store.annotations, nextEntry],
    lastUpdated: new Date().toISOString(),
  }
}

export interface HitlAnnotationInput {
  chunkId: string
  polarity: AnnotationPolarity
  chapter?: number
  reason?: string
  tags?: readonly string[]
  traceId?: string
  now?: string
}

/**
 * HITL 交互标注入口：对指定 chunkId 设定当前极性（+1/-1）、修订原因与标签，
 * 若该 chunk 已有标注则保留并追加极性切换/修订原因/标签更新审计日志，
 * 确保 UI 点击 +1/-1 后 `annotationBoost(chunkId, store)` 立即变为 ±1。
 */
export function applyHitlChunkAnnotation(
  store: ChunkAnnotationStore,
  input: HitlAnnotationInput,
): ChunkAnnotationStore {
  const now = input.now ?? new Date().toISOString()
  const weight: 1 | -1 = input.polarity === "positive" ? 1 : -1
  const chapter = input.chapter ?? 0
  const hasReasonInput = input.reason !== undefined
  const cleanReason = input.reason?.trim() || undefined
  const hasTagsInput = input.tags !== undefined
  const normTags = hasTagsInput ? normalizeAnnotationTags(input.tags, store.tagAliases) : undefined

  const existingEntries = store.annotations.filter((x) => x.chunkId === input.chunkId)
  if (existingEntries.length === 0) {
    return annotateChunk(store, {
      chunkId: input.chunkId,
      polarity: input.polarity,
      chapter,
      weight,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(normTags && normTags.length > 0 ? { tags: normTags } : {}),
      createdAt: now,
    })
  }

  // 合并该 chunk 的已有历史与元数据为单一 HITL 权威记录，保证正负切换净分即刻为 ±1
  const base = existingEntries[existingEntries.length - 1]
  const combinedHistory: ChunkAnnotationHistoryEntry[] = []
  for (const entry of existingEntries) {
    if (entry.history && entry.history.length > 0) {
      combinedHistory.push(...entry.history)
    } else {
      combinedHistory.push({
        at: entry.createdAt,
        action: "create",
        polarity: entry.polarity,
        weight: entry.weight,
        ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.tags?.length ? { tags: entry.tags } : {}),
      })
    }
  }

  const prevPolarity = base.polarity
  const prevReason = base.reason?.trim() || undefined
  const prevTags = base.tags ?? []
  const nextReason = hasReasonInput ? cleanReason : prevReason
  const nextTags = hasTagsInput ? (normTags ?? []) : prevTags

  if (prevPolarity !== input.polarity) {
    combinedHistory.push({
      at: now,
      action: "polarity_change",
      polarity: input.polarity,
      weight,
      ...(nextReason ? { reason: nextReason } : {}),
      note: `${prevPolarity} -> ${input.polarity}`,
    })
  }
  if (hasReasonInput && nextReason !== prevReason) {
    combinedHistory.push({
      at: now,
      action: "revise_reason",
      polarity: input.polarity,
      weight,
      reason: nextReason,
      previousReason: prevReason,
    })
  }
  if (hasTagsInput && !sameTags(nextTags, prevTags)) {
    combinedHistory.push({
      at: now,
      action: "tags_update",
      polarity: input.polarity,
      weight,
      tags: nextTags,
      previousTags: prevTags,
    })
  }

  const mergedEntry: ChunkAnnotation = {
    chunkId: input.chunkId,
    polarity: input.polarity,
    chapter: chapter || base.chapter,
    weight,
    ...(input.traceId ?? base.traceId ? { traceId: input.traceId ?? base.traceId } : {}),
    ...(base.note ? { note: base.note } : {}),
    ...(nextReason !== undefined ? { reason: nextReason } : {}),
    ...(nextTags.length > 0 ? { tags: nextTags } : {}),
    history: combinedHistory,
    createdAt: base.createdAt,
    updatedAt: now,
  }

  let replaced = false
  const nextAnnotations: ChunkAnnotation[] = []
  for (const item of store.annotations) {
    if (item.chunkId === input.chunkId) {
      if (!replaced) {
        nextAnnotations.push(mergedEntry)
        replaced = true
      }
      continue
    }
    nextAnnotations.push(item)
  }

  return {
    ...store,
    version: 1,
    annotations: nextAnnotations,
    lastUpdated: now,
  }
}

/**
 * 别名标签合并归一化：将旧别名标签合并为规范主标签，持久化映射表并追溯写入各条目 history。
 */
export function mergeAnnotationTagAliases(
  store: ChunkAnnotationStore,
  aliasMap: Readonly<Record<string, string>>,
  now: string = new Date().toISOString(),
): ChunkAnnotationStore {
  const nextAliases: Record<string, string> = { ...(store.tagAliases ?? {}) }
  let aliasAdded = false

  for (const [rawAlias, rawCanon] of Object.entries(aliasMap)) {
    const alias = rawAlias.trim()
    const canon = rawCanon.trim()
    if (!alias || !canon || alias === canon) continue
    if (nextAliases[alias] !== canon) {
      nextAliases[alias] = canon
      aliasAdded = true
    }
  }

  if (!aliasAdded && Object.keys(nextAliases).length === 0) {
    return store
  }

  let anyTagsChanged = false
  const nextAnnotations = store.annotations.map((ann) => {
    if (!ann.tags || ann.tags.length === 0) return ann
    const normalized = normalizeAnnotationTags(ann.tags, nextAliases)
    if (sameTags(normalized, ann.tags)) return ann
    anyTagsChanged = true
    const entry: ChunkAnnotationHistoryEntry = {
      at: now,
      action: "tag_alias_merge",
      polarity: ann.polarity,
      weight: ann.weight,
      tags: normalized,
      previousTags: ann.tags,
    }
    return {
      ...ann,
      tags: normalized,
      history: [...(ann.history ?? []), entry],
      updatedAt: now,
    }
  })

  if (!aliasAdded && !anyTagsChanged) return store

  const storeHistoryEntry: ChunkAnnotationHistoryEntry = {
    at: now,
    action: "tag_alias_merge",
    note: Object.entries(aliasMap)
      .map(([a, c]) => `${a.trim()}->${c.trim()}`)
      .filter((s) => !s.startsWith("->") && !s.endsWith("->"))
      .join(", "),
  }

  return {
    ...store,
    version: 1,
    annotations: nextAnnotations,
    tagAliases: nextAliases,
    history: [...(store.history ?? []), storeHistoryEntry],
    lastUpdated: now,
  }
}

/** 查询标注审计历史（传入 chunkId 过滤单条，缺省返回全库聚合日志）。 */
export function getAnnotationHistory(
  store: ChunkAnnotationStore,
  chunkId?: string,
): Array<ChunkAnnotationHistoryEntry & { chunkId?: string }> {
  const entries: Array<ChunkAnnotationHistoryEntry & { chunkId?: string }> = []
  for (const ann of store.annotations) {
    if (chunkId !== undefined && ann.chunkId !== chunkId) continue
    const list =
      ann.history && ann.history.length > 0
        ? ann.history
        : [
            {
              at: ann.createdAt,
              action: "create" as const,
              polarity: ann.polarity,
              weight: ann.weight,
              ...(ann.reason ? { reason: ann.reason } : {}),
              ...(ann.tags?.length ? { tags: ann.tags } : {}),
            },
          ]
    for (const h of list) {
      entries.push({ ...h, chunkId: ann.chunkId })
    }
  }
  if (chunkId === undefined && store.history) {
    for (const h of store.history) {
      entries.push({ ...h })
    }
  }
  return entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
}

/** 聚合单条 chunk 的标注视图摘要（供 UI 卡片直接消费）。 */
export function getChunkAnnotationSummary(
  chunkId: string,
  store: ChunkAnnotationStore,
): ChunkAnnotationSummary {
  const matching = store.annotations.filter((a) => a.chunkId === chunkId)
  const boost = annotationBoost(chunkId, store)
  const latest = matching[matching.length - 1]
  const tagSet = new Set<string>()
  for (const m of matching) {
    for (const t of m.tags ?? []) tagSet.add(t)
  }
  return {
    chunkId,
    boost,
    polarity: boost > 0 ? "positive" : boost < 0 ? "negative" : latest?.polarity ?? null,
    reason: latest?.reason ?? latest?.note ?? "",
    tags: [...tagSet],
    history: getAnnotationHistory(store, chunkId),
    latestUpdatedAt: latest?.updatedAt ?? latest?.createdAt,
  }
}

/** 某 chunk 的净极性分（Σ⁺ − Σ⁻，clamp 到 [-1, 1]）。无标注返回 0。 */
export function annotationBoost(
  chunkId: string,
  store: ChunkAnnotationStore,
): number {
  let score = 0
  for (const a of store.annotations) {
    if (a.chunkId === chunkId) score += a.weight
  }
  return Math.max(-1, Math.min(1, score))
}

/**
 * 清理失效标注：liveFingerprints 为当前在库指纹集；标注 chunkId 不在其中
 * （内容已变/已删）→ 剔除。纯函数。
 */
export function pruneStaleAnnotations(
  store: ChunkAnnotationStore,
  liveFingerprints: ReadonlySet<string>,
): ChunkAnnotationStore {
  const kept = store.annotations.filter((a) => liveFingerprints.has(a.chunkId))
  if (kept.length === store.annotations.length) return store
  return { ...store, version: 1, annotations: kept, lastUpdated: new Date().toISOString() }
}

export async function saveChunkAnnotations(
  projectPath: string,
  store: ChunkAnnotationStore,
): Promise<void> {
  await writeFileAtomic(chunkAnnotationsPath(projectPath), JSON.stringify(store, null, 2))
}

/** 损坏/缺失 → 空库安全降级（检索永不因标注挂死）。 */
export async function loadChunkAnnotations(
  projectPath: string,
): Promise<ChunkAnnotationStore> {
  try {
    const raw = await readFile(chunkAnnotationsPath(projectPath))
    const parsed = JSON.parse(raw) as Partial<ChunkAnnotationStore>
    if (parsed && Array.isArray(parsed.annotations)) {
      const store: ChunkAnnotationStore = {
        version: parsed.version ?? 1,
        annotations: parsed.annotations.filter(isChunkAnnotation),
        lastUpdated: parsed.lastUpdated ?? new Date().toISOString(),
      }
      if (parsed.tagAliases && typeof parsed.tagAliases === "object") {
        store.tagAliases = parsed.tagAliases
      }
      if (Array.isArray(parsed.history)) {
        store.history = parsed.history
      }
      return store
    }
  } catch {
    // missing / unreadable / invalid JSON — empty store is the safe default
  }
  return createEmptyChunkAnnotationStore()
}

function isChunkAnnotation(value: unknown): value is ChunkAnnotation {
  const a = value as Partial<ChunkAnnotation>
  return Boolean(
    a &&
      typeof a.chunkId === "string" &&
      (a.polarity === "positive" || a.polarity === "negative") &&
      typeof a.chapter === "number" &&
      (a.weight === 1 || a.weight === -1),
  )
}
