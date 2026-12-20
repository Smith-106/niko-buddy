/**
 * md-lancedb-reconcile.ts — MOD-10-ts 纯函数核心模块：
 *   1. MD-LanceDB 五态纯函数对账（in_sync / missing_in_index / stale_hash / orphan_row / orphan_deleted_file）
 *   2. 0..N 整数序号 ↔ 真实 CanonEdge UUID 防幻觉双向映射
 *   3. 带 proof_count 的 Temporal Observations 巩固器
 *
 * 边界纪律：全模块纯函数零 IO、零 LLM、零 any；持久化若需落盘由调用方严格走 `.niko-buddy/` 白名单。
 */

import { resolveCanonicalName } from "../character/character-cognition"
import type { NameAliasMap } from "../book-analysis/types"

// ============================================================================
// 1. MD ↔ LanceDB 五态纯函数对账
// ============================================================================

export type ReconcileFiveState =
  | "in_sync"
  | "missing_in_index"
  | "stale_hash"
  | "orphan_row"
  | "orphan_deleted_file"

export interface MdDiskFileEntry {
  path: string
  contentHash: string
  /** 显式墓碑/已删除标记（用于识别 orphan_deleted_file）。 */
  deleted?: boolean
}

export interface LanceDbIndexRow {
  rowId: string
  path: string
  contentHash: string
}

export type ReconcileActionType = "keep" | "upsert" | "rebuild" | "delete"

export interface ReconcileEntry {
  state: ReconcileFiveState
  path: string
  action: ReconcileActionType
  rowIds: string[]
  diskHash?: string
  indexHashes: string[]
}

export interface ReconcileMdLanceDbOptions {
  /** 外部显式已知已删除的文件路径列表（如 fs delete 事件或墓碑记录）。 */
  deletedPaths?: readonly string[]
}

export interface ReconcileMdLanceDbResult {
  entries: ReconcileEntry[]
  counts: Record<ReconcileFiveState, number>
  actions: {
    keepPaths: string[]
    upsertPaths: string[]
    rebuildPaths: string[]
    deleteRowIds: string[]
    deletePaths: string[]
  }
  inSync: boolean
}

function normalizeReconcilePath(p: string): string {
  return p.replace(/\\/g, "/").trim()
}

/**
 * 五态纯函数对账：识别 `in_sync` / `missing_in_index` / `stale_hash` /
 * `orphan_row` / `orphan_deleted_file`，输出零残留清理与重建动作集。
 */
export function reconcileMdLanceDb(
  diskFiles: readonly MdDiskFileEntry[],
  indexRows: readonly LanceDbIndexRow[],
  opts: ReconcileMdLanceDbOptions = {},
): ReconcileMdLanceDbResult {
  const liveDiskByPath = new Map<string, string>()
  const deletedPathSet = new Set<string>(
    (opts.deletedPaths ?? []).map(normalizeReconcilePath).filter(Boolean),
  )

  for (const file of diskFiles) {
    const norm = normalizeReconcilePath(file.path)
    if (!norm) continue
    if (file.deleted) {
      deletedPathSet.add(norm)
      liveDiskByPath.delete(norm)
    } else {
      deletedPathSet.delete(norm)
      liveDiskByPath.set(norm, file.contentHash)
    }
  }

  const rowsByPath = new Map<string, LanceDbIndexRow[]>()
  for (const row of indexRows) {
    const norm = normalizeReconcilePath(row.path)
    if (!norm) continue
    const list = rowsByPath.get(norm) ?? []
    list.push({ ...row, path: norm })
    rowsByPath.set(norm, list)
  }

  const allPaths = new Set<string>([
    ...liveDiskByPath.keys(),
    ...rowsByPath.keys(),
  ])
  for (const dp of deletedPathSet) {
    if (rowsByPath.has(dp)) allPaths.add(dp)
  }

  const counts: Record<ReconcileFiveState, number> = {
    in_sync: 0,
    missing_in_index: 0,
    stale_hash: 0,
    orphan_row: 0,
    orphan_deleted_file: 0,
  }
  const keepPaths: string[] = []
  const upsertPaths: string[] = []
  const rebuildPaths: string[] = []
  const deleteRowIds: string[] = []
  const deletePaths: string[] = []
  const entries: ReconcileEntry[] = []

  const sortedPaths = [...allPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  for (const path of sortedPaths) {
    const diskHash = liveDiskByPath.get(path)
    const rows = rowsByPath.get(path) ?? []
    const rowIds = rows.map((r) => r.rowId)
    const indexHashes = [...new Set(rows.map((r) => r.contentHash))]

    if (diskHash !== undefined) {
      if (rows.length === 0) {
        counts.missing_in_index += 1
        upsertPaths.push(path)
        entries.push({
          state: "missing_in_index",
          path,
          action: "upsert",
          rowIds: [],
          diskHash,
          indexHashes: [],
        })
        continue
      }
      const allMatch = rows.every((r) => r.contentHash === diskHash)
      if (allMatch) {
        counts.in_sync += 1
        keepPaths.push(path)
        entries.push({
          state: "in_sync",
          path,
          action: "keep",
          rowIds,
          diskHash,
          indexHashes,
        })
      } else {
        counts.stale_hash += 1
        rebuildPaths.push(path)
        deleteRowIds.push(...rowIds)
        entries.push({
          state: "stale_hash",
          path,
          action: "rebuild",
          rowIds,
          diskHash,
          indexHashes,
        })
      }
      continue
    }

    // 磁盘上不存在现行文件，但索引中仍有行
    if (rows.length > 0) {
      const state: ReconcileFiveState = deletedPathSet.has(path)
        ? "orphan_deleted_file"
        : "orphan_row"
      counts[state] += 1
      deletePaths.push(path)
      deleteRowIds.push(...rowIds)
      entries.push({
        state,
        path,
        action: "delete",
        rowIds,
        indexHashes,
      })
    }
  }

  return {
    entries,
    counts,
    actions: {
      keepPaths,
      upsertPaths,
      rebuildPaths,
      deleteRowIds,
      deletePaths,
    },
    inSync:
      counts.missing_in_index === 0 &&
      counts.stale_hash === 0 &&
      counts.orphan_row === 0 &&
      counts.orphan_deleted_file === 0,
  }
}

// ============================================================================
// 2. 0..N 整数序号 ↔ 真实 CanonEdge ID 防幻觉双向映射
// ============================================================================

export interface SequentialEdgeIdEntry {
  index: number
  id: string
}

export interface ResolveSequentialEdgeIdsResult {
  resolvedIds: string[]
  invalidTokens: Array<number | string>
  hasHallucinations: boolean
}

export interface SequentialEdgeIdMap {
  readonly size: number
  readonly entries: readonly SequentialEdgeIdEntry[]
  readonly indexToId: ReadonlyMap<number, string>
  readonly idToIndex: ReadonlyMap<string, number>
  toPromptItems: <T extends { id: string }>(
    items: readonly T[],
  ) => Array<Omit<T, "id"> & { idx: number }>
  resolveIndex: (token: number | string) => string | null
  resolveAll: (tokens: readonly (number | string)[]) => ResolveSequentialEdgeIdsResult
}

function parseStrictNonNegativeInt(token: number | string): number | null {
  if (typeof token === "number") {
    return Number.isInteger(token) && token >= 0 ? token : null
  }
  const trimmed = token.trim().replace(/^#/, "")
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

/**
 * 构建 0..N-1 整数序号 ↔ 真实 CanonEdge ID 的双向映射。
 * 冲突合并提示词中只暴露整数 `idx`，杜绝 LLM 捏造/篡改 UUID。
 */
export function createSequentialEdgeIdMap(
  edgesOrIds: readonly (string | { id: string })[],
): SequentialEdgeIdMap {
  const indexToId = new Map<number, string>()
  const idToIndex = new Map<string, number>()
  const entries: SequentialEdgeIdEntry[] = []

  for (const item of edgesOrIds) {
    const id = (typeof item === "string" ? item : item.id).trim()
    if (!id || idToIndex.has(id)) continue
    const index = entries.length
    indexToId.set(index, id)
    idToIndex.set(id, index)
    entries.push({ index, id })
  }

  const resolveIndex = (token: number | string): string | null => {
    const idx = parseStrictNonNegativeInt(token)
    if (idx === null) return null
    return indexToId.get(idx) ?? null
  }

  const resolveAll = (
    tokens: readonly (number | string)[],
  ): ResolveSequentialEdgeIdsResult => {
    const resolvedIds: string[] = []
    const seenResolved = new Set<string>()
    const invalidTokens: Array<number | string> = []

    for (const token of tokens) {
      const realId = resolveIndex(token)
      if (realId === null) {
        invalidTokens.push(token)
        continue
      }
      if (!seenResolved.has(realId)) {
        seenResolved.add(realId)
        resolvedIds.push(realId)
      }
    }

    return {
      resolvedIds,
      invalidTokens,
      hasHallucinations: invalidTokens.length > 0,
    }
  }

  const toPromptItems = <T extends { id: string }>(
    items: readonly T[],
  ): Array<Omit<T, "id"> & { idx: number }> => {
    const mapped: Array<Omit<T, "id"> & { idx: number }> = []
    for (const item of items) {
      const idx = idToIndex.get(item.id.trim())
      if (idx === undefined) continue
      const { id: _omitted, ...rest } = item
      mapped.push({ ...rest, idx })
    }
    return mapped
  }

  return {
    size: entries.length,
    entries,
    indexToId,
    idToIndex,
    toPromptItems,
    resolveIndex,
    resolveAll,
  }
}

/**
 * 将 LLM 输出的整数序号列表精准还原为真实 CanonEdge ID（拦截越界/非整数/幻觉 UUID）。
 */
export function resolveSequentialEdgeIds(
  map: SequentialEdgeIdMap,
  rawIndices: readonly (number | string)[],
): ResolveSequentialEdgeIdsResult {
  return map.resolveAll(rawIndices)
}

// ============================================================================
// 3. 带 proof_count 的 Temporal Observations 巩固器
// ============================================================================

export interface ObservationFactInput {
  id?: string
  subject: string
  predicate: string
  object: string
  validFrom?: number
  validUntil?: number
  expired_at?: number | null
  expiredAt?: number | null
  confidence?: number
  source?: string
}

export interface ConsolidateObservationsOptions {
  /** 归并成稳健观测所需的最小独立证据数（默认 2）。 */
  minProofCount?: number
  /** 别名映射（同实体不同别名折叠到同一观测）。 */
  aliasMap?: NameAliasMap
  /** 是否纳入已 expired_at 撤回的事实（默认 false，跳过已撤回事实）。 */
  includeExpired?: boolean
}

export interface TemporalObservation {
  id: string
  subject: string
  predicate: string
  object: string
  proof_count: number
  evidenceIds: string[]
  sources: string[]
  firstValidFrom: number
  latestValidFrom: number
  confidence: number
  statement: string
}

export interface ConsolidateObservationsResult {
  observations: TemporalObservation[]
  totalInputFacts: number
  consolidatedFactCount: number
  droppedExpiredCount: number
  minProofCount: number
}

function normAtom(value: string): string {
  return value.trim().replace(/\s+/g, " ")
}

/**
 * 从高频重复事实归并稳健观测结论并记录 `proof_count`。
 * 自动排除已 `expired_at` 撤回的事实（除非显式 `includeExpired: true`），
 * 对同 `id` 重复输入去重后再统计独立支撑次数 `proof_count`。
 */
export function consolidateTemporalObservations(
  facts: readonly ObservationFactInput[],
  opts: ConsolidateObservationsOptions = {},
): ConsolidateObservationsResult {
  const minProofCount = Math.max(1, Math.trunc(opts.minProofCount ?? 2))
  const includeExpired = opts.includeExpired === true
  const seenFactIds = new Set<string>()
  let droppedExpiredCount = 0

  interface Bucket {
    subject: string
    predicate: string
    object: string
    proofCount: number
    evidenceIds: string[]
    sources: string[]
    sourceSet: Set<string>
    firstValidFrom: number
    latestValidFrom: number
    confidenceSum: number
    confidenceCount: number
  }

  const buckets = new Map<string, Bucket>()

  for (let i = 0; i < facts.length; i += 1) {
    const f = facts[i]
    const expired = f.expired_at ?? f.expiredAt
    if (!includeExpired && expired != null) {
      droppedExpiredCount += 1
      continue
    }

    const fid = typeof f.id === "string" && f.id.trim() ? f.id.trim() : ""
    if (fid) {
      if (seenFactIds.has(fid)) continue
      seenFactIds.add(fid)
    }

    const subject = normAtom(resolveCanonicalName(f.subject, opts.aliasMap))
    const predicate = normAtom(f.predicate)
    const object = normAtom(f.object)
    if (!subject && !predicate && !object) continue

    const key = `${subject}\u0000${predicate}\u0000${object}`
    const validFrom = typeof f.validFrom === "number" && Number.isFinite(f.validFrom) ? f.validFrom : 0
    const src = typeof f.source === "string" ? f.source.trim() : ""
    const conf = typeof f.confidence === "number" && Number.isFinite(f.confidence) ? f.confidence : null

    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = {
        subject,
        predicate,
        object,
        proofCount: 0,
        evidenceIds: [],
        sources: [],
        sourceSet: new Set<string>(),
        firstValidFrom: validFrom,
        latestValidFrom: validFrom,
        confidenceSum: 0,
        confidenceCount: 0,
      }
      buckets.set(key, bucket)
    }

    bucket.proofCount += 1
    if (fid) bucket.evidenceIds.push(fid)
    if (src && !bucket.sourceSet.has(src)) {
      bucket.sourceSet.add(src)
      bucket.sources.push(src)
    }
    if (validFrom < bucket.firstValidFrom) bucket.firstValidFrom = validFrom
    if (validFrom > bucket.latestValidFrom) bucket.latestValidFrom = validFrom
    if (conf !== null) {
      bucket.confidenceSum += conf
      bucket.confidenceCount += 1
    }
  }

  const observations: TemporalObservation[] = []
  let consolidatedFactCount = 0
  let obsSeq = 1

  const sortedBuckets = [...buckets.values()].sort(
    (a, b) =>
      b.proofCount - a.proofCount ||
      (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0) ||
      (a.predicate < b.predicate ? -1 : a.predicate > b.predicate ? 1 : 0) ||
      (a.object < b.object ? -1 : a.object > b.object ? 1 : 0),
  )

  for (const b of sortedBuckets) {
    if (b.proofCount < minProofCount) continue
    consolidatedFactCount += b.proofCount
    const avgConf = b.confidenceCount > 0 ? b.confidenceSum / b.confidenceCount : 0.75
    const proofBonus = Math.min(0.2, Math.max(0, (b.proofCount - 1) * 0.05))
    const confidence = Math.round(Math.min(1, avgConf + proofBonus) * 1_000_000) / 1_000_000
    const tail = [b.predicate, b.object].filter(Boolean).join(" ")
    const statement = `${b.subject}${tail ? ` ${tail}` : ""}（证据×${b.proofCount}）`

    observations.push({
      id: `obs-${obsSeq}`,
      subject: b.subject,
      predicate: b.predicate,
      object: b.object,
      proof_count: b.proofCount,
      evidenceIds: b.evidenceIds,
      sources: b.sources,
      firstValidFrom: b.firstValidFrom,
      latestValidFrom: b.latestValidFrom,
      confidence,
      statement,
    })
    obsSeq += 1
  }

  return {
    observations,
    totalInputFacts: facts.length,
    consolidatedFactCount,
    droppedExpiredCount,
    minProofCount,
  }
}
