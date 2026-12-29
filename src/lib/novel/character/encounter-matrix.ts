import { normalizePath } from "@/lib/path-utils"
import { withProjectLock } from "../novel-locks"
import { canonicalizeForHash, type FoldContext } from "../projection-store"
import { createDomainContainerSliceStore, readRawDomainSlice } from "../domain-store-containers"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import { matchesAnyAlias } from "../book-analysis/alias-resolver"
import type { NameAliasMap } from "../book-analysis/types"

/**
 * R4 (S4 / ANL-013): EncounterMatrix projection — 谁见过谁（character_matrix
 * 的「见面矩阵」侧）。三模型共识（2026-08-27，deepseek-v4-pro + GLM-5.2 +
 * hy3，参考 Grok "Different Knowledge Bases for Writing AI"）：Grok 7 类
 * 真相文件中 character_matrix（谁见过谁/信息边界）是 Niko Buddy 最大缺口之一 —
 * CharacterState.relationships 是自由文本关系标签，无「见面事件」时间线。
 * 本投影补齐「谁与谁在何时共场/见面」的时序边，作为 character-state
 * SAME-LAYER sibling（NOT a Truth Files module — ANL-013 C4 forbids a
 * second truth source; ADR-26 + A23 must hold）。
 *
 * Fold-rebuildable (S3 F-002): re-derivable from the committed snapshot
 * sequence — ChapterSnapshot.characters[]（共现）与 characterStateChanges
 * 中的关系变更行 fold 出 MeetingEdge 确定性重建。Persistence uses
 * writeFileAtomic (fs.rs:1190 temp+fsync+rename) — crash-safe, same
 * contract as character-state.ts.
 *
 * MAINT-002: save/load delegated to createAtomicJsonStore (shared boilerplate
 * with emotional-arcs / resource-ledger / subplot-board).
 */

export interface MeetingEdge {
  /** Canonical character A (normalized via resolveCanonicalName upstream). */
  a: string
  /** Canonical character B. */
  b: string
  /** Chapter at which the two were co-present / met. */
  chapter: number
  /** Free-text context of the meeting (scene/location/occasion). */
  context: string
  /** Other characters who witnessed the meeting (canonical names). */
  witnessedBy: string[]
  /**
   * P2-IMP-09：同键内容修订留痕（TencentDB skill-versioning 模式，对齐快照 revision
   * 链语义——覆盖即记修订）。易变元数据：canonicalizeForHash 按 `*At` 约定剔除，
   * 不参与 live==replay 内容哈希 → 修订不影响 truth_fold_drift 判定。
   */
  revisedAt?: string
}

export interface EncounterMatrixStore {
  /** Append-only meeting edges (oldest first). */
  edges: MeetingEdge[]
  lastUpdated: string
}

/**
 * Issue #77：紧凑按章共现落盘格式（O(K) 替代 O(K^3)）。
 * 当某章全部见面边构成由 `foldMeetingEdges` 产出的标准完全图共现团（无自定义 context / revisedAt、
 * 且每条边的 witnessedBy 精确等于同章其余在场者）时，仅落盘一条 `{ chapter, participants }`；
 * 含自定义 context / 非完全图 / revisedAt 的边原样落入 `customEdges`，读盘无损还原为等价 `edges[]`，
 * 保证 `truthStoreHash` 与既有调用方零漂移、零破坏。
 */
export interface EncounterChapterScene {
  chapter: number
  participants: string[]
}

/**
 * Issue #91：标准完全图共现团内的稀疏单边覆写（仅存与标准团不同的 context /
 * revisedAt / witnessedBy 或翻转的 (a, b)），避免单条修订将整章 C(K,2) 边
 * 退化展开到 `customEdges`。
 */
export interface EncounterEdgeOverride {
  chapter: number
  a: string
  b: string
  context?: string
  witnessedBy?: string[]
  revisedAt?: string
}

export interface EncounterSparseScene {
  chapter: number
  participants: string[]
  pairs: Array<[number, number]>
}

interface EncounterMatrixWireV2 {
  formatVersion: 2
  chapterScenes: EncounterChapterScene[]
  sparseScenes?: EncounterSparseScene[]
  edgeOverrides?: EncounterEdgeOverride[]
  customEdges: MeetingEdge[]
  lastUpdated: string
}

export interface EncounterMatrixMigrationResult {
  migrated: boolean
  previousFormatVersion: 1 | 2 | "missing"
  bytesBefore: number
  bytesAfter: number
  edgeCount: number
  sceneCount: number
  overrideCount: number
  customEdgeCount: number
}

function encounterPairKey(chapter: number, a: string, b: string): string {
  return a < b ? `${chapter}\0${a}\0${b}` : `${chapter}\0${b}\0${a}`
}

function collectCliqueParticipants(edges: readonly MeetingEdge[]): string[] | null {
  const participants: string[] = []
  const seen = new Set<string>()
  for (const e of edges) {
    if (!e.a || !e.b || e.a === e.b) return null
    for (const name of [e.a, e.b]) {
      if (!seen.has(name)) {
        seen.add(name)
        participants.push(name)
      }
    }
  }
  const k = participants.length
  return k >= 2 && edges.length === (k * (k - 1)) / 2 ? participants : null
}

function matchesExpectedWitnesses(
  witnessedBy: readonly string[],
  participants: readonly string[],
  i: number,
  j: number,
): boolean {
  if (witnessedBy.length !== participants.length - 2) return false
  let wIdx = 0
  for (let m = 0; m < participants.length; m++) {
    if (m === i || m === j) continue
    if (witnessedBy[wIdx++] !== participants[m]) return false
  }
  return true
}

function buildEdgeOverrideIfNeeded(
  edge: MeetingEdge,
  participants: readonly string[],
  i: number,
  j: number,
): EncounterEdgeOverride | null {
  const canonicalOrder = edge.a === participants[i] && edge.b === participants[j]
  const sameWitnesses = matchesExpectedWitnesses(edge.witnessedBy, participants, i, j)
  if (canonicalOrder && edge.context === "" && edge.revisedAt === undefined && sameWitnesses) {
    return null
  }
  return {
    chapter: edge.chapter,
    a: edge.a,
    b: edge.b,
    ...(edge.context !== "" ? { context: edge.context } : {}),
    ...(!sameWitnesses ? { witnessedBy: [...edge.witnessedBy] } : {}),
    ...(edge.revisedAt !== undefined ? { revisedAt: edge.revisedAt } : {}),
  }
}

function extractCliqueWithOverrides(
  edges: readonly MeetingEdge[],
): { participants: string[]; overrides: EncounterEdgeOverride[] } | null {
  const participants = collectCliqueParticipants(edges)
  if (!participants) return null
  const overrides: EncounterEdgeOverride[] = []
  let idx = 0
  for (let i = 0; i < participants.length; i++) {
    for (let j = i + 1; j < participants.length; j++) {
      const edge = edges[idx++]
      const pi = participants[i]!
      const pj = participants[j]!
      const matchesPair = edge && ((edge.a === pi && edge.b === pj) || (edge.a === pj && edge.b === pi))
      if (!matchesPair) return null
      const override = buildEdgeOverrideIfNeeded(edge, participants, i, j)
      if (override) overrides.push(override)
    }
  }
  return { participants, overrides }
}

function collectSparseMemberSeed(first: MeetingEdge): { members: string[]; memberSet: Set<string> } {
  const members: string[] = []
  const memberSet = new Set<string>()
  for (const candidate of [first.a, first.b, ...first.witnessedBy]) {
    if (!candidate || memberSet.has(candidate)) continue
    memberSet.add(candidate)
    members.push(candidate)
  }
  return { members, memberSet }
}

function recordSparseEdgeOrdering(
  edge: MeetingEdge,
  memberSet: ReadonlySet<string>,
  expectedMemberCount: number,
  addOrderEdge: (from: string, to: string) => void,
): boolean {
  if (edge.context !== "" || edge.revisedAt !== undefined) return false
  if (!memberSet.has(edge.a) || !memberSet.has(edge.b) || edge.a === edge.b) return false
  if (edge.witnessedBy.length !== expectedMemberCount - 2) return false
  const seenInEdge = new Set<string>([edge.a, edge.b])
  for (let i = 0; i < edge.witnessedBy.length; i += 1) {
    const w = edge.witnessedBy[i]!
    if (!memberSet.has(w) || seenInEdge.has(w)) return false
    seenInEdge.add(w)
    if (i > 0) addOrderEdge(edge.witnessedBy[i - 1]!, w)
  }
  return true
}

function topologicalOrderSparseMembers(
  members: readonly string[],
  adj: ReadonlyMap<string, Set<string>>,
  inDegree: Map<string, number>,
): string[] | null {
  const queue = members.filter((name) => (inDegree.get(name) ?? 0) === 0)
  const ordered: string[] = []
  while (queue.length > 0) {
    const cur = queue.shift()!
    ordered.push(cur)
    for (const nxt of adj.get(cur) ?? []) {
      const deg = (inDegree.get(nxt) ?? 0) - 1
      inDegree.set(nxt, deg)
      if (deg === 0) queue.push(nxt)
    }
  }
  return ordered.length === members.length ? ordered : null
}

function reconstructSparseParticipantOrder(edges: readonly MeetingEdge[]): string[] | null {
  const first = edges[0]
  if (!first) return null
  const { members, memberSet } = collectSparseMemberSeed(first)
  if (members.length < 2) return null

  const adj = new Map<string, Set<string>>(members.map((name) => [name, new Set()]))
  const inDegree = new Map<string, number>(members.map((name) => [name, 0]))
  const addOrderEdge = (from: string, to: string) => {
    const next = adj.get(from)
    if (from === to || !next || next.has(to)) return
    next.add(to)
    inDegree.set(to, (inDegree.get(to) ?? 0) + 1)
  }

  for (const edge of edges) {
    if (!recordSparseEdgeOrdering(edge, memberSet, members.length, addOrderEdge)) return null
  }
  return topologicalOrderSparseMembers(members, adj, inDegree)
}

function extractSparseScene(edges: readonly MeetingEdge[]): EncounterSparseScene | null {
  if (edges.length === 0) return null
  const participants = reconstructSparseParticipantOrder(edges)
  if (!participants) return null
  const indexByName = new Map<string, number>(participants.map((n, idx) => [n, idx]))
  const pairs: Array<[number, number]> = []
  for (const edge of edges) {
    const idxA = indexByName.get(edge.a)
    const idxB = indexByName.get(edge.b)
    if (idxA === undefined || idxB === undefined) return null
    if (!matchesExpectedWitnesses(edge.witnessedBy, participants, idxA, idxB)) return null
    pairs.push([idxA, idxB])
  }
  return {
    chapter: edges[0]!.chapter,
    participants,
    pairs,
  }
}

/** 将运行态 `EncounterMatrixStore` 无损压缩为 v2 紧凑格式（供 `saveEncounterMatrix` 与测试使用）。 */
export function encodeEncounterMatrixCompact(storeData: EncounterMatrixStore): Record<string, unknown> {
  const byChapter = new Map<number, MeetingEdge[]>()
  const chapterOrder: number[] = []
  for (const edge of storeData.edges ?? []) {
    let bucket = byChapter.get(edge.chapter)
    if (!bucket) {
      bucket = []
      byChapter.set(edge.chapter, bucket)
      chapterOrder.push(edge.chapter)
    }
    bucket.push(edge)
  }
  const chapterScenes: EncounterChapterScene[] = []
  const sparseScenes: EncounterSparseScene[] = []
  const edgeOverrides: EncounterEdgeOverride[] = []
  const customEdges: MeetingEdge[] = []
  for (const chapter of chapterOrder) {
    const bucket = byChapter.get(chapter)!
    const extracted = extractCliqueWithOverrides(bucket)
    if (extracted) {
      chapterScenes.push({ chapter, participants: extracted.participants })
      if (extracted.overrides.length > 0) edgeOverrides.push(...extracted.overrides)
    } else {
      const sparse = extractSparseScene(bucket)
      if (sparse) {
        sparseScenes.push(sparse)
      } else {
        customEdges.push(...bucket)
      }
    }
  }
  const wire: EncounterMatrixWireV2 = {
    formatVersion: 2,
    chapterScenes,
    ...(sparseScenes.length > 0 ? { sparseScenes } : {}),
    ...(edgeOverrides.length > 0 ? { edgeOverrides } : {}),
    customEdges,
    lastUpdated: storeData.lastUpdated ?? "",
  }
  return wire as unknown as Record<string, unknown>
}

function buildEdgeOverrideMap(rawOverrides: unknown): Map<string, EncounterEdgeOverride> {
  const map = new Map<string, EncounterEdgeOverride>()
  if (!Array.isArray(rawOverrides)) return map
  for (const item of rawOverrides) {
    if (!item || typeof item !== "object") continue
    const ov = item as Partial<EncounterEdgeOverride>
    if (typeof ov.chapter !== "number" || !Number.isInteger(ov.chapter) || ov.chapter < 1) continue
    if (typeof ov.a !== "string" || !ov.a || typeof ov.b !== "string" || !ov.b) continue
    map.set(encounterPairKey(ov.chapter, ov.a, ov.b), {
      chapter: ov.chapter,
      a: ov.a,
      b: ov.b,
      ...(typeof ov.context === "string" ? { context: ov.context } : {}),
      ...(Array.isArray(ov.witnessedBy)
        ? { witnessedBy: ov.witnessedBy.filter((w): w is string => typeof w === "string") }
        : {}),
      ...(typeof ov.revisedAt === "string" ? { revisedAt: ov.revisedAt } : {}),
    })
  }
  return map
}

function decodeChapterSceneEdges(
  sceneRaw: unknown,
  overrideMap: ReadonlyMap<string, EncounterEdgeOverride>,
  out: MeetingEdge[],
): void {
  if (!sceneRaw || typeof sceneRaw !== "object") return
  const scene = sceneRaw as Partial<EncounterChapterScene>
  const chapter = typeof scene.chapter === "number" && Number.isInteger(scene.chapter) ? scene.chapter : 0
  const participants = Array.isArray(scene.participants)
    ? scene.participants.filter((n): n is string => typeof n === "string" && n.length > 0)
    : []
  if (chapter < 1 || participants.length < 2) return
  for (let i = 0; i < participants.length; i++) {
    for (let j = i + 1; j < participants.length; j++) {
      const a = participants[i]!
      const b = participants[j]!
      const defaultWitnesses = participants.filter((_, k) => k !== i && k !== j)
      const override = overrideMap.get(encounterPairKey(chapter, a, b))
      if (override) {
        out.push({
          a: override.a,
          b: override.b,
          chapter,
          context: override.context ?? "",
          witnessedBy: override.witnessedBy ? [...override.witnessedBy] : defaultWitnesses,
          ...(override.revisedAt !== undefined ? { revisedAt: override.revisedAt } : {}),
        })
      } else {
        out.push({ a, b, chapter, context: "", witnessedBy: defaultWitnesses })
      }
    }
  }
}

function isValidSparsePair(pair: unknown, participantCount: number): pair is [number, number] {
  if (!Array.isArray(pair) || pair.length !== 2) return false
  const [idxA, idxB] = pair
  if (typeof idxA !== "number" || typeof idxB !== "number") return false
  if (!Number.isInteger(idxA) || !Number.isInteger(idxB) || idxA === idxB) return false
  return idxA >= 0 && idxB >= 0 && idxA < participantCount && idxB < participantCount
}

function decodeSparseSceneEdges(sceneRaw: unknown, out: MeetingEdge[]): void {
  if (!sceneRaw || typeof sceneRaw !== "object") return
  const scene = sceneRaw as Partial<EncounterSparseScene>
  const chapter = typeof scene.chapter === "number" && Number.isInteger(scene.chapter) ? scene.chapter : 0
  const participants = Array.isArray(scene.participants)
    ? scene.participants.filter((n): n is string => typeof n === "string" && n.length > 0)
    : []
  if (chapter < 1 || participants.length < 2 || !Array.isArray(scene.pairs)) return
  for (const pair of scene.pairs) {
    if (!isValidSparsePair(pair, participants.length)) continue
    const [idxA, idxB] = pair
    const witnessedBy = participants.filter((_, k) => k !== idxA && k !== idxB)
    out.push({ a: participants[idxA]!, b: participants[idxB]!, chapter, context: "", witnessedBy })
  }
}

/** 从 v2 紧凑格式或遗留 v1 `{ edges }` 格式无损还原 `EncounterMatrixStore`（按章号规范升序对齐 fold 序，#162.1）。 */
export function decodeEncounterMatrixCompact(raw: Record<string, unknown>): EncounterMatrixStore {
  const lastUpdated = typeof raw.lastUpdated === "string" ? raw.lastUpdated : ""
  if (raw.formatVersion === 2 && Array.isArray(raw.chapterScenes)) {
    const edges: MeetingEdge[] = []
    const overrideMap = buildEdgeOverrideMap(raw.edgeOverrides)
    for (const sceneRaw of raw.chapterScenes) {
      decodeChapterSceneEdges(sceneRaw, overrideMap, edges)
    }
    if (Array.isArray(raw.sparseScenes)) {
      for (const sparseRaw of raw.sparseScenes) {
        decodeSparseSceneEdges(sparseRaw, edges)
      }
    }
    if (Array.isArray(raw.customEdges)) {
      for (const edgeRaw of raw.customEdges) {
        if (edgeRaw && typeof edgeRaw === "object") {
          edges.push(edgeRaw as MeetingEdge)
        }
      }
    }
    // #162.1：按章号稳定升序还原，避免 chapterScenes(近50章) 排在 sparseScenes/customEdges(早期首遇) 之前造成永动假漂移。
    edges.sort((x, y) => x.chapter - y.chapter)
    return { edges, lastUpdated }
  }
  return {
    edges: Array.isArray(raw.edges) ? (raw.edges as MeetingEdge[]) : [],
    lastUpdated,
  }
}

/**
 * Phase 3 Wave 3C：滑动窗口裁剪默认保留最近 50 章活跃共现边（同时永久保留每对角色的首次相遇边）。
 */
const DEFAULT_ENCOUNTER_MATRIX_RECENT_WINDOW = 50

export interface PruneEncounterMatrixOptions {
  /** 活跃共现边滑动窗口章数（默认 50）。 */
  recentWindowChapters?: number
  /** 可选显式当前章号（缺省取 store 中最大边章号）。 */
  currentChapter?: number
}

function unorderedCharacterPairKey(a: string, b: string): string {
  return a <= b ? `${a}\u0000${b}` : `${b}\u0000${a}`
}

/**
 * 窗口裁剪策略：保留每对角色的首次相遇记录 + 近 `recentWindowChapters`（默认 50）章活跃共现边，
 * 防止 450+ 章长篇的见面边集合无界增长。
 * 纯函数、确定性、对章数 <= 窗口的书库保持零改动。
 */
export function pruneEncounterMatrix(
  storeData: EncounterMatrixStore,
  opts?: PruneEncounterMatrixOptions,
): EncounterMatrixStore {
  if (!Array.isArray(storeData.edges) || storeData.edges.length === 0) {
    return storeData
  }
  const windowSize = Math.max(
    1,
    Math.floor(opts?.recentWindowChapters ?? DEFAULT_ENCOUNTER_MATRIX_RECENT_WINDOW),
  )
  let latestChapter =
    typeof opts?.currentChapter === "number" && Number.isFinite(opts.currentChapter)
      ? Math.floor(opts.currentChapter)
      : 0
  for (const edge of storeData.edges) {
    if (edge.chapter > latestChapter) latestChapter = edge.chapter
  }
  const recentMinChapter = latestChapter - windowSize + 1
  if (recentMinChapter <= 1) {
    return storeData
  }

  // 每对无序角色记录最早相遇边索引（最小 chapter；同章按首次出现序）
  const firstMeetingIdxByPair = new Map<string, { idx: number; chapter: number }>()
  for (let i = 0; i < storeData.edges.length; i++) {
    const edge = storeData.edges[i]!
    const pairKey = unorderedCharacterPairKey(edge.a, edge.b)
    const prev = firstMeetingIdxByPair.get(pairKey)
    if (!prev || edge.chapter < prev.chapter) {
      firstMeetingIdxByPair.set(pairKey, { idx: i, chapter: edge.chapter })
    }
  }
  const firstMeetingIndices = new Set<number>()
  for (const entry of firstMeetingIdxByPair.values()) {
    firstMeetingIndices.add(entry.idx)
  }

  const kept: MeetingEdge[] = []
  for (let i = 0; i < storeData.edges.length; i++) {
    const edge = storeData.edges[i]!
    if (edge.chapter >= recentMinChapter || firstMeetingIndices.has(i)) {
      kept.push(edge)
    }
  }
  if (kept.length === storeData.edges.length) {
    return storeData
  }
  return {
    ...storeData,
    edges: kept,
  }
}

/**
 * Issue #91 + Phase 3 Wave 3C：幂等迁移/压缩见面矩阵（单写者：本模块，写入 `.novel/characters-store.json`）。
 * 检测遗留 v1 `{ edges }`、独立旧文件或未裁剪/膨胀 v2，按窗口裁剪 + 紧凑 v2（`chapterScenes + edgeOverrides`）重写。
 */
export async function migrateEncounterMatrixV1ToV2(
  projectPath: string,
  opts?: { dryRun?: boolean },
): Promise<EncounterMatrixMigrationResult> {
  const pp = normalizePath(projectPath)
  return withProjectLock(`encounter-matrix:${pp}`, async () => {
    const rawSlice = await readRawDomainSlice(projectPath, "encounterMatrix")
    if (rawSlice.source === "missing" || !rawSlice.payload) {
      return {
        migrated: false,
        previousFormatVersion: "missing",
        bytesBefore: 0,
        bytesAfter: 0,
        edgeCount: 0,
        sceneCount: 0,
        overrideCount: 0,
        customEdgeCount: 0,
      }
    }
    const raw = rawSlice.rawText
    const bytesBefore = new TextEncoder().encode(raw).length
    const parsed = rawSlice.payload as Record<string, unknown>
    const previousFormatVersion: 1 | 2 = parsed.formatVersion === 2 ? 2 : 1
    const decoded = pruneEncounterMatrix(decodeEncounterMatrixCompact(parsed))
    const encoded = encodeEncounterMatrixCompact(decoded) as unknown as EncounterMatrixWireV2
    const compactJson = JSON.stringify(encoded)
    const bytesAfter = new TextEncoder().encode(compactJson).length
    const needsWrite = rawSlice.source === "legacy" || previousFormatVersion === 1 || raw.trim() !== compactJson
    if (needsWrite && !opts?.dryRun) {
      await store.save(projectPath, decoded)
    }
    return {
      migrated: needsWrite,
      previousFormatVersion,
      bytesBefore,
      bytesAfter: needsWrite ? bytesAfter : bytesBefore,
      edgeCount: decoded.edges.length,
      sceneCount: encoded.chapterScenes.length,
      overrideCount: encoded.edgeOverrides?.length ?? 0,
      customEdgeCount: encoded.customEdges.length,
    }
  })
}

/** Issue #91 / #98 维护压缩入口（委托给幂等 `migrateEncounterMatrixV1ToV2`）。 */
export async function compactEncounterMatrixFile(
  projectPath: string,
  opts?: { dryRun?: boolean },
): Promise<EncounterMatrixMigrationResult> {
  return migrateEncounterMatrixV1ToV2(projectPath, opts)
}

export function createEmptyEncounterMatrixStore(): EncounterMatrixStore {
  return { edges: [], lastUpdated: "" }
}

const store = createDomainContainerSliceStore<EncounterMatrixStore>(
  "encounterMatrix",
  createEmptyEncounterMatrixStore,
  {
    compact: true,
    encode: encodeEncounterMatrixCompact,
    decode: decodeEncounterMatrixCompact,
  },
)

export async function saveEncounterMatrix(
  projectPath: string,
  storeData: EncounterMatrixStore,
): Promise<void> {
  await store.save(projectPath, pruneEncounterMatrix(storeData))
}

export async function loadEncounterMatrix(
  projectPath: string,
): Promise<EncounterMatrixStore> {
  return store.load(projectPath)
}

/**
 * P2-IMP-09：内容 canonical 签名（易变元数据剔除，与 truthStoreHash/truth_fold_drift
 * 哈希口径一致）。仅用于幂等判定（相等 → no-op），不持久化。
 */
function contentSignature(edge: MeetingEdge): string {
  return JSON.stringify(canonicalizeForHash(edge))
}

/**
 * 追加一条见面边（P2-IMP-09 起为同键 upsert 末条胜，TencentDB skill-versioning 模式）。
 * E-03 (run-execute-1, 三模型共识): 幂等键修复 — 原实现只查 (a,b) 无序对、
 * 忽略 chapter, 导致同对角色跨章再见面被跳过, live ingest 与 rebuild 漂移。
 * 键为 (a,b,chapter) 三元组（a/b 无序）: 无同键 → 追加；
 * 同键且内容 canonical hash 相等 → 显式 no-op（防重复 ingest 抖动）；
 * 同键且内容不等 → 覆盖内容字段（末条胜）并记修订（revisedAt）。
 * 保留语义: 键字段即 id（a/b/chapter 不变），覆盖只动内容字段。
 * fold 纯性: 无隐式时钟, 时间戳只经显式 ctx.now 写入。
 * 供 chapter-ingest 投影循环在 accept 后调用；模型不得直接覆写。
 */
export function appendMeetingEdge(
  storeData: EncounterMatrixStore,
  edge: MeetingEdge,
  ctx?: FoldContext,
): EncounterMatrixStore {
  const idx = storeData.edges.findIndex(
    (e) =>
      e.chapter === edge.chapter &&
      ((e.a === edge.a && e.b === edge.b) || (e.a === edge.b && e.b === edge.a)),
  )
  if (idx === -1) {
    return {
      edges: [...storeData.edges, edge],
      lastUpdated: ctx?.now ?? storeData.lastUpdated,
    }
  }
  const existing = storeData.edges[idx]
  if (contentSignature(existing) === contentSignature(edge)) {
    return storeData
  }
  const replacement: MeetingEdge = ctx?.now ? { ...edge, revisedAt: ctx.now } : edge
  return {
    edges: storeData.edges.map((e, i) => (i === idx ? replacement : e)),
    lastUpdated: ctx?.now ?? storeData.lastUpdated,
  }
}

/**
 * E-03: 从 snapshot 确定性 fold 出见面边（纯函数，零 LLM）。
 * 共现口径: snapshot.characters 两两共现 (i<j 稳定排序定 a/b) 即见面边;
 * 角色名经 aliasMaps 归一为 canonical (join key 一致性, 验收⑦)。
 * 幂等键 (a,b,chapter) 由 appendMeetingEdge 保证。
 */
export function foldMeetingEdges(
  snapshot: ChapterSnapshot,
  aliasMaps?: readonly NameAliasMap[],
): MeetingEdge[] {
  const names = [...(snapshot.characters ?? [])]
  const edges: MeetingEdge[] = []
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = resolveEdgeName(names[i], aliasMaps)
      const b = resolveEdgeName(names[j], aliasMaps)
      if (!a || !b || a === b) continue
      const witnessedBy = names
        .filter((_, k) => k !== i && k !== j)
        .map((n) => resolveEdgeName(n, aliasMaps))
        .filter((n): n is string => Boolean(n) && n !== a && n !== b)
      edges.push({ a, b, chapter: snapshot.chapterNumber, context: "", witnessedBy })
    }
  }
  return edges
}

function resolveEdgeName(
  name: string,
  aliasMaps?: readonly NameAliasMap[],
): string {
  if (!aliasMaps || aliasMaps.length === 0) return name
  for (const map of aliasMaps) {
    if (matchesAnyAlias(name, map)) return map.canonical
  }
  return name
}

/**
 * 查询两人是否已见过面（任意方向），返回最早见面章。
 */
export function findFirstMeeting(
  storeData: EncounterMatrixStore,
  a: string,
  b: string,
): number | null {
  const hit = storeData.edges.find(
    (e) => (e.a === a && e.b === b) || (e.a === b && e.b === a),
  )
  return hit ? hit.chapter : null
}

/**
 * 查询某角色在指定章之前已见过面的角色集合（信息互通边界依据）。
 */
export function metBefore(
  storeData: EncounterMatrixStore,
  character: string,
  chapter: number,
  upTo: "past" | "inclusive" = "inclusive",
): string[] {
  const names = new Set<string>()
  for (const e of storeData.edges) {
    // P2-IMP-05：past 排除本章共现（本章见面≠已见面，堵信息泄漏）；inclusive 含本章。
    if (upTo === "past" ? e.chapter >= chapter : e.chapter > chapter) continue
    if (e.a === character) names.add(e.b)
    else if (e.b === character) names.add(e.a)
  }
  return [...names]
}

export function encounterMatrixToContextText(storeData: EncounterMatrixStore): string {
  if (storeData.edges.length === 0) return ""
  const lines = storeData.edges
    .map((e) => {
      const w = e.witnessedBy.length ? `（在场：${e.witnessedBy.join("、")}）` : ""
      return `第${e.chapter}章 ${e.a} × ${e.b}${w}：${e.context}`
    })
    .join("\n")
  return `【角色见面矩阵】\n${lines}`
}
