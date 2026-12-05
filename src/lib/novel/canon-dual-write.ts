/**
 * canon-dual-write.ts — Canon 影子双写编排（T15 / F-14）。
 * 1. `shadowWriteCanon`: 并行写旧 view 适配器 + 新 canon_store，随后 `reconcileCanon` / 多路投影对账。
 * 2. 写失败入 `.novel/canon-pending.jsonl`（digest 幂等 + 指数退避），由 `replayPendingQueue` 重放自愈。
 * 3. `retireAfterT5`: T18 过关且达 T+5 后由 canon_store 接管唯一正典源；纯控制零 LLM。
 */

import {
  canonGetRevision,
  canonIngestEpisode,
  canonLoadDivergenceTrace,
  canonQuery,
  canonSaveDivergenceTrace,
  canonSupersedeEdges,
  canonUpsertEntities,
} from "@/commands/canon"
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { splitJsonlLines, writeJsonlWithRotation, type JsonlRotationOptions } from "./jsonl-rotation"
import { normalizePath } from "@/lib/path-utils"
import type { EmbeddingConfig } from "@/types/app-config"
import { getWikiStorePort } from "./host-port"
import { computeCheckpointDigestOf } from "./checkpoint-digest"
import { twoPhaseReconcile } from "./canon-reconcile"
import { enrichCanonEntitiesWithEmbeddings } from "./canon-entity-embedding"
import {
  checkCanonPreWrite,
  DEFAULT_PRE_WRITE_GATE_MODE,
  type PreWriteGateInput,
  type PreWriteGateMode,
} from "./canon-pre-write-gate"
import {
  CANON_EDGE_KINDS,
  normalizeEdgeKind,
  normalizeModality,
  type CanonEdgeFilter,
  type CanonEdgeKind,
  type CanonEntityUpsertDto,
  type CanonEpisodeDto,
  type CanonSupersedeRequestDto,
  type CanonSupersedeResponse,
  type CanonSupersedeResultDto,
  type CanonWriteEdgeDto,
  type CanonWriteSupersedeRequestDto,
  type RawCanonEdge,
  type RawCanonEvidenceSpan,
} from "./canon-wire-types"
import { appendFoldConflictLog, promote } from "./promotion-bridge"
import { isMissingFile } from "./chapter-ingest-utils"
import { canonicalLockKey, withProjectLock } from "./novel-locks"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  buildMultiWayProjectionAudit, embedEvidenceSpanInCanonPayload, locateEvidenceSpan, sanitizeRawEvidenceSpan,
  type EvidenceSpan, type MultiWayProjectionAuditLog,
} from "./projection-audit"
export { buildMultiWayProjectionAudit, locateEvidenceSpan, type EvidenceSpan, type MultiWayProjectionAuditLog }

// ──────────────────────────────────────────────────────────────────────────
// canon revision 持久化 TS 侧预热（DEBT-20260820-13）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 从 canon_store 持久化存储获取当前项目 canon revision。
 * 进程重启后调用，使 TS 侧缓存从持久化 revision 预热，避免缓存击穿。
 * 返回 `max_revision`（0 = 新库/无写入记录）。
 */
export async function getCanonRevision(projectPath: string): Promise<number> {
  try {
    const res = await canonGetRevision(projectPath)
    return res.max_revision
  } catch {
    return 0
  }
}

/**
 * TS 侧缓存预热：从持久化 revision 初始化缓存。
 * 在应用启动/项目打开时调用，确保缓存 revision 与持久化状态一致。
 *
 * @param projectPath 项目路径
 * @param setCacheRevision 设置缓存 revision 的回调（由缓存层实现）
 */
export async function warmCanonCacheFromRevision(
  projectPath: string,
  setCacheRevision: (rev: number) => void,
): Promise<void> {
  const rev = await getCanonRevision(projectPath)
  if (rev > 0) {
    setCacheRevision(rev)
  }
}

// ──────────────────────────────────────────────────────────────────────────
// divergence trace 持久化（DEBT-20260820-15b 偿还：差异留痕写入 canon_store）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 将 divergence trace JSON 持久化到 canon_store meta 表。
 * twoPhaseReconcile 告警后调用，确保差异留痕可供后续审计/诊断查询。
 * 与 revision 使用独立键（canon_divergence_trace），互不覆盖。
 */
export async function saveDivergenceTrace(
  projectPath: string,
  traceJson: string,
): Promise<void> {
  try {
    await canonSaveDivergenceTrace(projectPath, traceJson)
  } catch (err) {
    // divergence trace 是非致命审计操作，写入失败不阻断主流程
    console.warn("[canon] saveDivergenceTrace failed (non-fatal):", toErrorMessage(err))
  }
}

/**
 * 55 号设计 W2-2 (54⑤ 收尾): 读取 divergence trace JSON (读路径)。
 * 不存在或不可读时返回空字符串 (与 save 对称的审计读接口)。
 */
export async function loadDivergenceTrace(projectPath: string): Promise<string> {
  try {
    return await canonLoadDivergenceTrace(projectPath)
  } catch (err) {
    console.warn("[canon] loadDivergenceTrace failed (non-fatal):", toErrorMessage(err))
    return ""
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 退避常量（指数退避 + 封顶）
// ──────────────────────────────────────────────────────────────────────────

/** 退避基值（首次失败后 nextRetryAt = now + BASE）。 */
export const BACKOFF_BASE_MS = 1000
/** 退避因子（指数 2）。 */
export const BACKOFF_FACTOR = 2
/** 退避封顶（5 分钟；超过后不再增长，防止无限膨胀）。 */
export const BACKOFF_MAX_MS = 5 * 60 * 1000

/**
 * 计算第 `attempts` 次失败后的退避间隔（毫秒）：`BASE * FACTOR^(attempts-1)`，封顶 `BACKOFF_MAX_MS`。
 * `attempts <= 1` 一律按 1 处理（首次失败取 BASE）。
 */
export function computeBackoffMs(attempts: number): number {
  const a = Math.max(1, attempts)
  const delay = BACKOFF_BASE_MS * Math.pow(BACKOFF_FACTOR, a - 1)
  return Math.min(delay, BACKOFF_MAX_MS)
}

// ──────────────────────────────────────────────────────────────────────────
// 类型
// ──────────────────────────────────────────────────────────────────────────

/** 单次写结果（旧 view / 新 canon 均以此契约返回，绝不抛错外泄）。 */
export interface WriteOutcome {
  ok: boolean
  /** 失败原因（ok=false 时）。 */
  error?: string
  /** 写后 canon revision（canon 侧成功时由 IPC 返回）。 */
  revision?: number
  /**
   * 53 号报告 P1-2 additive: 写前门控命中标记 (BLOCK 且 block 模式时
   * ok=false 并填充; warn/duplicate 模式时 ok=true 仅记录, 供审计追溯)。
   */
  gate?: "pre_write_block" | "pre_write_warn" | "pre_write_duplicate"
}

/** 写入 `canon_entities` 的实体输入结构（同源复用 `CanonEntityUpsertDto`，对齐 Rust `CanonEntity` v5）。 */
export type CanonEntityUpsertInput = CanonEntityUpsertDto

export interface CanonEntitySnapshotInput {
  chapterNumber: number
  characters?: string[]
  characterAliases?: Record<string, string[]>
  characterDetails?: Record<string, { identity?: string; faction?: string; goals?: string; arcChange?: string }>
  locations?: string[]
  locationDetails?: Record<string, { region?: string; type?: string; controller?: string; hiddenInfo?: string }>
  organizations?: string[]
  organizationDetails?: Record<string, { leader?: string; members?: string; goals?: string; resources?: string }>
  items?: string[]
  itemDetails?: Record<string, { holder?: string; previousHolders?: string; abilities?: string }>
}

export interface CanonUpsertEntitiesOutcome {
  ok: boolean
  upserted: number
  maxRevision?: number
  error?: string
}

/**
 * 从章节快照抽取标准化 `CanonEntityUpsertInput[]`（去重保序），供 `canon_upsert_entities` 入库与 FTS 建索引。
 */
export function buildCanonEntitiesFromSnapshot(
  snapshot: CanonEntitySnapshotInput,
): CanonEntityUpsertInput[] {
  const chapter = Number.isFinite(snapshot.chapterNumber) && snapshot.chapterNumber >= 0
    ? Math.trunc(snapshot.chapterNumber)
    : 0
  const byId = new Map<string, CanonEntityUpsertInput>()

  const pushEntity = (
    type: string,
    rawName: string,
    extra: { wish?: string[]; significant_details?: string[] } = {},
  ): void => {
    const name = rawName.trim()
    if (!name) return
    const id = `${type}:${name}`
    if (byId.has(id)) return
    byId.set(id, {
      id,
      type,
      canonical_name: name,
      first_seen_chapter: chapter,
      ...(extra.wish && extra.wish.length > 0 ? { wish: extra.wish } : {}),
      ...(extra.significant_details && extra.significant_details.length > 0
        ? { significant_details: extra.significant_details }
        : {}),
    })
  }

  for (const name of snapshot.characters ?? []) {
    const trimmed = name.trim()
    if (!trimmed) continue
    const detail = snapshot.characterDetails?.[trimmed] ?? snapshot.characterDetails?.[name]
    const aliases = snapshot.characterAliases?.[trimmed] ?? snapshot.characterAliases?.[name] ?? []
    const sigDetails = [
      ...aliases.map((a) => a.trim()).filter(Boolean),
      detail?.identity?.trim() ?? "",
      detail?.faction?.trim() ?? "",
      detail?.arcChange?.trim() ?? "",
    ].filter(Boolean)
    const wish = detail?.goals?.trim() ? [detail.goals.trim()] : undefined
    pushEntity("character", trimmed, { wish, significant_details: sigDetails })
  }

  for (const loc of snapshot.locations ?? []) {
    const trimmed = loc.trim()
    if (!trimmed) continue
    const detail = snapshot.locationDetails?.[trimmed] ?? snapshot.locationDetails?.[loc]
    const sigDetails = detail
      ? [detail.region, detail.type, detail.controller, detail.hiddenInfo]
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
      : []
    pushEntity("location", trimmed, { significant_details: sigDetails })
  }

  for (const org of snapshot.organizations ?? []) {
    const trimmed = org.trim()
    if (!trimmed) continue
    const detail = snapshot.organizationDetails?.[trimmed] ?? snapshot.organizationDetails?.[org]
    const sigDetails = detail
      ? [detail.leader, detail.members, detail.goals, detail.resources]
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
      : []
    pushEntity("faction", trimmed, { significant_details: sigDetails })
  }

  for (const item of snapshot.items ?? []) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const detail = snapshot.itemDetails?.[trimmed] ?? snapshot.itemDetails?.[item]
    const sigDetails = detail
      ? [detail.holder, detail.previousHolders, detail.abilities]
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
      : []
    pushEntity("item", trimmed, { significant_details: sigDetails })
  }

  return [...byId.values()]
}

/**
 * 批量 upsert `canon_entities` 并刷新 schema v5 `fts_text`。非致命捕获 IPC 异常。
 */
export async function upsertCanonEntities(
  projectPath: string,
  entities: CanonEntityUpsertInput[],
  options?: { embeddingConfig?: EmbeddingConfig; offlineMode?: boolean },
): Promise<CanonUpsertEntitiesOutcome> {
  if (entities.length === 0) return { ok: true, upserted: 0 }
  try {
    const payload = options?.embeddingConfig?.enabled ? await enrichCanonEntitiesWithEmbeddings(entities, options) : entities
    const res = await canonUpsertEntities(normalizePath(projectPath), payload)
    return {
      ok: true,
      upserted: res.upserted,
      maxRevision: res.max_revision,
    }
  } catch (err) {
    return { ok: false, upserted: 0, error: toErrorMessage(err) }
  }
}

/** 写前一致性门控支持的候选新边结构（兼容局部新边缺省 `edge_kind` 的写路径）。 */
export type PreWriteCandidateNewEdge = {
  id: string
  source_id: string
  target_id: string
  predicate: string
  edge_kind?: string
  digest?: string | null
  valid_at?: number | null
  invalid_at?: number | null
  modality?: string | null
  evidence_span?: RawCanonEvidenceSpan | null
}

/** 写入 `canon_ingest_episode` 的兼容负载（收敛到 `CanonEpisodeDto` 与部分字段测例）。 */
export type CanonEpisodeInput = CanonEpisodeDto | Partial<CanonEpisodeDto>

/** 写入 `canon_supersede_edges` 的兼容负载（收敛到 `CanonSupersedeRequestDto` 与写前门控候选请求）。 */
export type CanonSupersedeRequestInput =
  | CanonSupersedeRequestDto
  | {
      old_edge_ids?: string[]
      cap_chapter?: number
      new_edges?: PreWriteCandidateNewEdge[]
      caused_by?: string | null
    }

/** 新 canon_store 写负载（与 T13 IPC 命令一一对应）。 */
export type CanonCanonPayload =
  | { kind: "episode"; episode: CanonEpisodeInput }
  | { kind: "entities"; entities: CanonEntityUpsertInput[]; embeddingConfig?: EmbeddingConfig; offlineMode?: boolean }
  | { kind: "supersede"; request: CanonSupersedeRequestInput }
  | { kind: "supersede_by_digest"; request: { oldDigest: string; capChapter: number; newDigest: string; knownBy?: string[]; revealedAt?: number; causedBy?: string } }
// 注：`supersede` 分支兼容 `CanonSupersedeRequestDto` 与写前门控候选新边负载，
// 调用方注入的 `caused_by` 等字段原样经 IPC 下发。

/** 单个双写操作：旧 view 负载 + 新 canon 负载 + 可选预置 digest / 派生内容。 */
export interface CanonDualWriteOp {
  /** 预置幂等键；省略则按 `content ?? canonPayload` 派生 SHA-256 digest。 */
  digest?: string
  /** 派生 digest 的稳定内容；省略则回退到 `canonPayload`。 */
  content?: unknown
  /** 旧 snapshot-derived view 适配器负载。 */
  legacyPayload: unknown
  /** 新 canon_store 负载。 */
  canonPayload: CanonCanonPayload
  /** MOD-16：可选章节段落级原文偏移溯源字段。 */
  evidenceSpan?: EvidenceSpan
}

/** 持久待写队列记录（`.novel/canon-pending.jsonl` 单行 JSON）。 */
export interface CanonPendingRecord {
  /** 幂等键（SHA-256），同 digest = 同一逻辑写，去重依据。 */
  digest: string
  /** 入队时间（epoch ms）。 */
  createdAt: number
  /** 已尝试次数（含首次失败）。 */
  attempts: number
  /** 下次可重放时间（epoch ms，退避封顶）。 */
  nextRetryAt: number
  /** 最近失败原因。 */
  lastError?: string
  /** 旧 view 负载（重放原样写回）。 */
  legacyPayload: unknown
  /** 新 canon 负载（重放原样写回）。 */
  canonPayload: CanonCanonPayload
}

/** 双写依赖（全部副作用注入；默认实现见 `defaultCanonDualWriteDeps`）。 */
export interface CanonDualWriteDeps {
  /** 写旧 snapshot-derived view（T16 替换为真实投影写回；当前为对账占位）。 */
  writeLegacy: (projectPath: string, payload: unknown) => Promise<WriteOutcome>
  /** 可选批量写旧 snapshot-derived view（每章一次锁 + 一次读 + 一次原子写，消除 O(N^2) 重写）。 */
  writeLegacyBatch?: (projectPath: string, payloads: unknown[]) => Promise<WriteOutcome[]>
  /** 写新 canon_store（默认 `canonStoreWriter`：IPC）。 */
  writeCanon: (projectPath: string, payload: CanonCanonPayload) => Promise<WriteOutcome>
  /** 可选：同步实体到 `canon_entities` + `fts_text`（默认 `upsertCanonEntities`）。 */
  upsertEntities?: (projectPath: string, entities: CanonEntityUpsertInput[], options?: { embeddingConfig?: EmbeddingConfig; offlineMode?: boolean }) => Promise<CanonUpsertEntitiesOutcome>
  /** 读待写队列原始文本（不存在/失败返回空串）。 */
  queueRead: (queuePath: string) => Promise<string>
  /** 持久化待写队列（原子写）。 */
  queueWrite: (queuePath: string, contents: string) => Promise<void>
}

/** 单次双写结果（含 digest + 两侧 outcome + 一致性）。 */
export interface CanonWriteOutcome {
  digest: string
  legacy: WriteOutcome
  canon: WriteOutcome
  /** 两侧均 ok 才一致。 */
  consistent: boolean
  /** MOD-16：原文段落级偏移溯源（存在时透传）。 */
  evidenceSpan?: EvidenceSpan
}

/** `shadowWriteCanon` 汇总报告。 */
export interface ShadowWriteReport {
  /** 双写一致（两侧成功）的操作数。 */
  written: number
  /** 失败入队的操作数。 */
  queued: number
  /** 逐操作结果。 */
  results: CanonWriteOutcome[]
  /** 对账报告。 */
  reconcile: { consistent: boolean; divergences: { digest: string; reasons: string[] }[] }
  /** MOD-16：结构化多路投影对账日志（markdown / sqlite_canon / lancedb）。 */
  projectionAudit?: MultiWayProjectionAuditLog
}

/** `replayPendingQueue` 汇总报告。 */
export interface ReplayReport {
  /** 队列原长度。 */
  total: number
  /** 重放成功（出队）。 */
  succeeded: number
  /** 重放失败（重新退避入队）。 */
  rescheduled: number
  /** 未到退避时间（跳过保留）。 */
  skipped: number
  /** 重放后剩余队列长度。 */
  remaining: number
}

/** T+5 退役状态（ADR-26 §2/§3）。 */
export interface CanonRetireState {
  /** T18 垂直切片硬门通过时间戳；null = 未过，维持双写对账态。 */
  t18PassedAt: number | null
  /** 退役基准章（T18 通过时当前章）。 */
  baselineChapter: number
  /** 当前章。 */
  currentChapter: number
  /** T+章阈值，默认 5。 */
  tPlusChapters?: number
}

// ──────────────────────────────────────────────────────────────────────────
// 运行期队列路径（ADR-16：每项目 `.novel/`）
// ──────────────────────────────────────────────────────────────────────────

/** 待写队列运行期路径：`{projectPath}/.novel/canon-pending.jsonl`。 */
export function canonPendingQueuePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/canon-pending.jsonl`
}

/** 取路径父目录（供 `createDirectory` 确保 `.novel/` 存在）。导出用于可测性。 */
export function parentDir(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"))
  return idx < 0 ? "." : p.slice(0, idx)
}

// ──────────────────────────────────────────────────────────────────────────
// 写适配器（默认）
// ──────────────────────────────────────────────────────────────────────────

/** 写前 gate 模式读取：读取 NovelConfig.preWriteGateMode，缺省/异常回退 warn。 */
export function resolvePreWriteGateMode(): PreWriteGateMode {
  try {
    const mode = getWikiStorePort().getState().novelConfig.preWriteGateMode
    return mode === "block" ? "block" : DEFAULT_PRE_WRITE_GATE_MODE
  } catch {
    // store 不可用 (非 UI 环境/早期启动) → fail-safe 回退 warn, 不阻断写可用性
    return DEFAULT_PRE_WRITE_GATE_MODE
  }
}

function isCanonEdgeKind(value: unknown): value is CanonEdgeKind {
  return typeof value === "string" && (CANON_EDGE_KINDS as readonly string[]).includes(value)
}

/**
 * 构造写前门控候选边查询过滤：仅在批内全部新边均声明有效非空 `source_id` /
 * `predicate` / `edge_kind` 时才附加对应过滤键（与 `allDeclareEdgeKind` 对齐），
 * 防止混合批次漏查候选冲突边，并严禁向 Rust `CanonEdgeFilter` 传空数组 `[]`。
 */
function buildPreWriteCandidateFilter(
  newEdges: readonly PreWriteCandidateNewEdge[],
): CanonEdgeFilter {
  const filter: CanonEdgeFilter = { archived: false }
  const allDeclareSourceId =
    newEdges.length > 0 &&
    newEdges.every((e) => typeof e.source_id === "string" && e.source_id.trim().length > 0)
  if (allDeclareSourceId) {
    const entityIds = [...new Set(newEdges.map((e) => e.source_id.trim()))]
    if (entityIds.length > 0) {
      filter.entity_ids = entityIds
    }
  }
  const allDeclarePredicate =
    newEdges.length > 0 &&
    newEdges.every((e) => typeof e.predicate === "string" && e.predicate.trim().length > 0)
  if (allDeclarePredicate) {
    const predicates = [...new Set(newEdges.map((e) => e.predicate.trim()))]
    if (predicates.length > 0) {
      filter.predicates = predicates
    }
  }
  const allDeclareEdgeKind =
    newEdges.length > 0 && newEdges.every((e) => isCanonEdgeKind(e.edge_kind))
  if (allDeclareEdgeKind) {
    const edgeKinds = [...new Set(newEdges.map((e) => e.edge_kind as CanonEdgeKind))]
    if (edgeKinds.length > 0) {
      filter.edge_kinds = edgeKinds
    }
  }
  return filter
}

type CanonEdgeSanitizeInput = Omit<Partial<RawCanonEdge>, "edge_kind" | "modality"> &
  PreWriteCandidateNewEdge

function requireNonEmptyWriteString(value: unknown, fieldLabel: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Canon write validation failed: missing or blank ${fieldLabel}`)
  }
  return value.trim()
}

/** 清洗并校验待写入 Rust `CanonEdge` 的单条边 DTO（必填非空，非 Option 默认字段省略 null）。 */
export function sanitizeCanonWriteEdge(raw: CanonEdgeSanitizeInput): CanonWriteEdgeDto {
  if (!raw || typeof raw !== "object") {
    throw new Error("Canon write validation failed: edge payload must be an object")
  }
  const rawRecord = raw as Record<string, unknown>
  const out: CanonWriteEdgeDto = {
    id: requireNonEmptyWriteString(raw.id, "edge.id"),
    source_id: requireNonEmptyWriteString(raw.source_id ?? rawRecord.entity_a, "edge.source_id"),
    target_id: requireNonEmptyWriteString(raw.target_id ?? rawRecord.entity_b, "edge.target_id"),
    predicate: requireNonEmptyWriteString(raw.predicate, "edge.predicate"),
    edge_kind: normalizeEdgeKind(raw.edge_kind),
  }

  // Option<T> 字段：仅当显式传入（非 undefined）时透传（允许 null 对应 Rust None）
  if (raw.valid_at !== undefined) out.valid_at = raw.valid_at
  if (raw.invalid_at !== undefined) out.invalid_at = raw.invalid_at
  if (raw.reference_time !== undefined) out.reference_time = raw.reference_time
  if (raw.revealed_at !== undefined) out.revealed_at = raw.revealed_at
  if (raw.confidence !== undefined) out.confidence = raw.confidence
  if (raw.source_chapter !== undefined) out.source_chapter = raw.source_chapter
  if (raw.beat_label !== undefined) out.beat_label = raw.beat_label
  if (raw.beat_hit !== undefined) out.beat_hit = raw.beat_hit
  if (raw.foreshadow_planted_at !== undefined) out.foreshadow_planted_at = raw.foreshadow_planted_at
  if (raw.hook_type !== undefined) out.hook_type = raw.hook_type
  if (raw.payoff_chapter !== undefined) out.payoff_chapter = raw.payoff_chapter
  if (raw.recorded_revision !== undefined) out.recorded_revision = raw.recorded_revision
  if (raw.created_at !== undefined) out.created_at = raw.created_at
  if (raw.expired_at !== undefined) out.expired_at = raw.expired_at
  const span = sanitizeRawEvidenceSpan(raw.evidence_span)
  if (span !== undefined) out.evidence_span = span

  // 非 Option #[serde(default)] 字段：严禁写 null，仅写入合法非空值
  if (Array.isArray(raw.known_by)) {
    out.known_by = raw.known_by.filter((v): v is string => typeof v === "string")
  }
  if (typeof raw.digest === "string") {
    out.digest = raw.digest
  }
  const normalizedModality = normalizeModality(raw.modality)
  if (normalizedModality !== null) {
    out.modality = normalizedModality
  }
  if (typeof raw.archived === "boolean") {
    out.archived = raw.archived
  }

  return out
}

/**
 * 校验并构造 `canon_ingest_episode` 严格写 DTO，
 * 省略 Rust 非 `Option` `#[serde(default)]` 字段上的 `null`/`undefined`。
 */
export function buildCanonEpisodeDto(raw: CanonEpisodeInput): CanonEpisodeDto {
  if (!raw || typeof raw !== "object") {
    throw new Error("Canon write validation failed: episode payload must be an object")
  }
  if (typeof raw.chapter_number !== "number" || !Number.isFinite(raw.chapter_number)) {
    throw new Error("Canon write validation failed: episode.chapter_number must be a finite number")
  }
  const out: CanonEpisodeDto = {
    id: requireNonEmptyWriteString(raw.id, "episode.id"),
    chapter_number: raw.chapter_number,
    entity_id: requireNonEmptyWriteString(raw.entity_id, "episode.entity_id"),
  }

  // Option<T> 字段
  if (raw.reference_time !== undefined) out.reference_time = raw.reference_time
  if (raw.hook_type !== undefined) out.hook_type = raw.hook_type
  if (raw.conflict_caliber !== undefined) out.conflict_caliber = raw.conflict_caliber
  if (raw.craft_meta !== undefined) out.craft_meta = raw.craft_meta
  if (raw.embedding_model !== undefined) out.embedding_model = raw.embedding_model
  if (raw.embedding_version !== undefined) out.embedding_version = raw.embedding_version
  const span = sanitizeRawEvidenceSpan(raw.evidence_span)
  if (span !== undefined) out.evidence_span = span

  // 非 Option #[serde(default)] 字段：仅写入有效非 null 值
  if (typeof raw.narrative_stage === "string") out.narrative_stage = raw.narrative_stage
  if (typeof raw.summary === "string") out.summary = raw.summary
  if (typeof raw.digest === "string") out.digest = raw.digest
  if (Array.isArray(raw.beat_hits)) out.beat_hits = [...raw.beat_hits]
  if (Array.isArray(raw.tension_curve)) {
    out.tension_curve = raw.tension_curve.filter(
      (n): n is number => typeof n === "number" && Number.isFinite(n),
    )
  }
  if (Array.isArray(raw.arc_closure)) out.arc_closure = [...raw.arc_closure]
  if (raw.narrative_mode === "snyder_commercial" || raw.narrative_mode === "longform_padding") {
    out.narrative_mode = raw.narrative_mode
  }
  if (typeof raw.archived === "boolean") out.archived = raw.archived

  return out
}

/**
 * 校验并构造 `canon_supersede_edges` 严格写请求 DTO，
 * 对每条 `new_edges` 执行 `sanitizeCanonWriteEdge` 以消除 `null` 与 `as` 强转。
 */
export function buildCanonSupersedeRequestDto(
  raw: CanonSupersedeRequestInput,
): CanonWriteSupersedeRequestDto {
  if (!raw || typeof raw !== "object") {
    throw new Error("Canon write validation failed: supersede request must be an object")
  }
  if (typeof raw.cap_chapter !== "number" || !Number.isFinite(raw.cap_chapter)) {
    throw new Error("Canon write validation failed: supersede.cap_chapter must be a finite number")
  }
  if (raw.old_edge_ids !== undefined && !Array.isArray(raw.old_edge_ids)) {
    throw new Error("Canon write validation failed: supersede.old_edge_ids must be an array")
  }
  if (raw.new_edges !== undefined && !Array.isArray(raw.new_edges)) {
    throw new Error("Canon write validation failed: supersede.new_edges must be an array")
  }
  const oldEdgeIds = (raw.old_edge_ids ?? []).filter((id): id is string => typeof id === "string")
  const sanitizedEdges = (raw.new_edges ?? []).map((edge) =>
    sanitizeCanonWriteEdge(edge as CanonEdgeSanitizeInput),
  )
  const out: CanonWriteSupersedeRequestDto = {
    old_edge_ids: oldEdgeIds,
    cap_chapter: raw.cap_chapter,
    new_edges: sanitizedEdges,
  }
  if (raw.caused_by !== undefined) {
    out.caused_by = raw.caused_by
  }
  return out
}

/**
 * 查询可能被本次 `world_fact` / 模态 supersede 取代的先序活跃边。
 * 严守 Rust `CanonEdgeFilter` 契约：绝不传空 `[]` 给 `entity_ids` / `predicates` / `edge_kinds`。
 * 离线 / 非 Tauri / `canon.db` 缺失时非致命降级 `[]`。
 * 供 `chapter-ingest.ts` 与 `canon-backfill.ts` 共用，无循环依赖。
 */
export async function resolvePriorEdgesForSupersede(
  projectPath: string,
  candidateEdges: ReadonlyArray<{ source_id: string; predicate: string }>,
): Promise<RawCanonEdge[]> {
  const entityIds = [
    ...new Set(
      candidateEdges
        .map((e) => e.source_id)
        .filter((id) => typeof id === "string" && id.trim().length > 0),
    ),
  ]
  const predicates = [
    ...new Set(
      candidateEdges
        .map((e) => e.predicate)
        .filter((p) => typeof p === "string" && p.trim().length > 0),
    ),
  ]
  if (entityIds.length === 0 || predicates.length === 0) return []
  const filter: CanonEdgeFilter = {
    archived: false,
    edge_kinds: ["world_fact"],
    entity_ids: entityIds,
    predicates,
  }
  try {
    const res = await canonQuery(projectPath, filter)
    return Array.isArray(res?.edges) ? res.edges : []
  } catch {
    return []
  }
}

/**
 * 53 号报告 P1-2 + v2.35: 写前 gate 候选现存边拉取（定向过滤替代全表 `{}` 扫描）。
 * - mode === "block" 时读错 fail-closed 抛错（绝不跳过硬冲突校验）；
 * - mode === "warn" 时降级空数组（观察期不阻断写可用性）。
 */
async function queryCandidateEdgesForPreWrite(
  projectPath: string,
  newEdges: readonly PreWriteCandidateNewEdge[],
  mode: PreWriteGateMode,
): Promise<PreWriteGateInput["existingEdges"]> {
  const filter = buildPreWriteCandidateFilter(newEdges)
  try {
    const res = await canonQuery(projectPath, filter)
    return (res?.edges ?? []).map((e) => ({
      id: e.id,
      sourceId: e.source_id,
      targetId: e.target_id,
      predicate: e.predicate,
      digest: e.digest ?? undefined,
      validAt: e.valid_at ?? null,
      invalidAt: e.invalid_at ?? null,
      modality: e.modality ?? null,
    }))
  } catch (err) {
    if (mode === "block") {
      throw err
    }
    // warn-only 模式拉取失败 → 降级 PASS (观察期不阻断写可用性)
    return []
  }
}

/**
 * 新 canon_store 写适配器（默认 `writeCanon`）：按 payload.kind 分发到 T13 IPC。
 * 内部捕获异常 → `WriteOutcome`（绝不上抛，保证双写编排不被单次写抛错中断）。
 */
export async function canonStoreWriter(
  projectPath: string,
  payload: CanonCanonPayload,
): Promise<WriteOutcome> {
  try {
    if (payload.kind === "episode") {
      const sanitizedEpisode = buildCanonEpisodeDto(payload.episode)
      const res = await canonIngestEpisode(projectPath, sanitizedEpisode)
      return { ok: true, revision: res.max_revision }
    }
    if (payload.kind === "entities") {
      // 复用 upsertCanonEntities，避免与 canonStoreWriter 重复封装 IPC 调用与路径归一化
      const res = await upsertCanonEntities(projectPath, payload.entities, { embeddingConfig: payload.embeddingConfig, offlineMode: payload.offlineMode })
      if (!res.ok) {
        return { ok: false, error: res.error }
      }
      return res.maxRevision !== undefined
        ? { ok: true, revision: res.maxRevision }
        : { ok: true }
    }
    if (payload.kind === "supersede_by_digest") {
      // DEBT-20260621-30b：按 oldDigest 查边，再调 supersede 封顶旧边
      const { oldDigest, capChapter } = payload.request
      const queryRes = await canonQuery(projectPath, { digest: [oldDigest] })
      const oldEdgeIds = (queryRes.edges ?? []).map((e) => e.id)
      if (oldEdgeIds.length === 0) {
        // 无边可封顶：幂等跳过（旧边已被前次 supersede 处理或不存在）
        return { ok: true }
      }
      const res = await canonSupersedeEdges(projectPath, {
        old_edge_ids: oldEdgeIds,
        cap_chapter: capChapter,
        new_edges: [],
        // §B causedBy：按 digest 回填 supersede 的高审计粒度标记
        caused_by: "backfill-by-digest",
      })
      return { ok: true, revision: res.max_revision }
    }
    if (payload.kind === "supersede") {
      // 53 号报告 P1-2 / B8: 写前一致性门控 (lore-weave L1 硬锁模式)。模式经
      // resolvePreWriteGateMode 读 NovelConfig.preWriteGateMode (默认 warn 观察期
      // 零行为变更; 显式 block 时 BLOCK 硬拦)。gate 不 invoke, 不进 pending 队列。
      // warn 语义: BLOCK 降级只记录 gate 标记继续写 (不静默丢写, 审计可追溯)
      let gateHit: "pre_write_warn" | "pre_write_duplicate" | undefined = undefined
      const request = payload.request
      const newEdges: PreWriteCandidateNewEdge[] = request.new_edges ?? []
      const oldEdgeIds = request.old_edge_ids ?? []
      let effectiveRequest: CanonSupersedeRequestInput = payload.request
      if (newEdges.length > 0) {
        const mode = resolvePreWriteGateMode()
        const existingEdges = await queryCandidateEdgesForPreWrite(projectPath, newEdges, mode)
        // 调用前对 old_edge_ids 应用单调虚拟封顶 min(e.invalidAt ?? +∞, cap_chapter)，
        // 避免合法 supersede 被待封顶旧边误判为区间重叠冲突。
        const oldEdgeIdSet = new Set(oldEdgeIds)
        const capChapter =
          typeof request.cap_chapter === "number" && Number.isFinite(request.cap_chapter)
            ? request.cap_chapter
            : undefined
        const effectiveExistingEdges =
          oldEdgeIdSet.size > 0 && capChapter !== undefined
            ? existingEdges.map((e) => {
                if (!oldEdgeIdSet.has(e.id)) return e
                const cappedInvalidAt =
                  e.invalidAt == null ? capChapter : Math.min(e.invalidAt, capChapter)
                return { ...e, invalidAt: cappedInvalidAt }
              })
            : existingEdges
        const gateResult = checkCanonPreWrite(
          {
            newEdges: newEdges.map((e) => ({
              id: e.id,
              sourceId: e.source_id,
              targetId: e.target_id,
              predicate: e.predicate,
              digest: e.digest ?? undefined,
              validAt: e.valid_at ?? null,
              invalidAt: e.invalid_at ?? null,
              modality: e.modality ?? null,
            })),
            existingEdges: effectiveExistingEdges,
          },
          { mode },
        )
        if (gateResult.state === "BLOCK") {
          return {
            ok: false,
            gate: "pre_write_block",
            error: `写前一致性门控拦截（L1 硬冲突）：${gateResult.conflicts
              .filter((c) => c.reason.startsWith("BLOCK"))
              .map((c) => c.reason)
              .join("; ")}`,
          }
        }
        // 批内命中 DUPLICATE 仅剔除重复边，不丢其余合法边与 old_edge_ids
        const duplicateNewEdgeIds = new Set(
          gateResult.conflicts
            .filter((c) => c.code === "duplicate_digest_overlap")
            .map((c) => c.newEdgeId),
        )
        const filteredNewEdges =
          duplicateNewEdgeIds.size > 0
            ? newEdges.filter((e) => !duplicateNewEdgeIds.has(e.id))
            : newEdges
        // warn-only 语义 (53 号设计 P1-2 决策 2): WARN/BLOCK 降级只记录 gate
        // 标记, 继续写 (不静默丢写, 审计可追溯)
        if (gateResult.state === "WARN") {
          gateHit = "pre_write_warn"
          // E-05 (C-9): 写前门 WARN 命中 → 冲突仲裁日志（报告工件非真相文件，
          // 可删重建；实然优先已编码在 warn-only 降级语义中）。
          await appendFoldConflictLog(projectPath, {
            ts: new Date().toISOString(),
            source: "pre-write-gate",
            chapter: String(request.cap_chapter ?? "?"),
            subject: filteredNewEdges.map((e) => e.id).join(",") || newEdges.map((e) => e.id).join(",") || "supersede",
            shouldSide: "canon 写前门 WARN（L1 硬冲突候选）",
            actualSide: "actual-first（warn-only 降级继续写）",
            resolution: "actual-first",
            note: gateResult.conflicts.map((c) => c.reason).join("; "),
          })
        } else if (duplicateNewEdgeIds.size > 0) {
          gateHit = "pre_write_duplicate"
        }
        if (duplicateNewEdgeIds.size > 0) {
          if (filteredNewEdges.length === 0 && oldEdgeIds.length === 0) {
            // 整批全为重复边且无待封顶旧边：幂等跳过写 (审计可追溯)
            return { ok: true, gate: "pre_write_duplicate" }
          }
          effectiveRequest = { ...payload.request, new_edges: filteredNewEdges }
        }
      }
      // 门控通过/降级/剔重后继续写 (gateHit 由本分支携带)
      const sanitizedRequest = buildCanonSupersedeRequestDto(effectiveRequest)
      const res = await canonSupersedeEdges(projectPath, sanitizedRequest)
      return { ok: true, revision: res.max_revision, ...(gateHit ? { gate: gateHit } : {}) }
    }
    // 未知 kind 兜底 (兼容旧调用方直接传 request; TS 收窄后 payload 为 never,
    // 运行时仅当既有调用方以非 discriminated 形状传入时到达；统一经 DTO 构造器校验并剥离 null)
    const fallbackReq = (payload as { request: CanonSupersedeRequestInput }).request
    const normalizedFallback = buildCanonSupersedeRequestDto(fallbackReq)
    const res = await canonSupersedeEdges(projectPath, normalizedFallback)
    return { ok: true, revision: res.max_revision }
  } catch (err) {
    return { ok: false, error: toErrorMessage(err) }
  }
}

/**
 * 53 号报告 P0-2 additive: canon_supersede_edges 返回结构 (同源复用 `CanonSupersedeResultDto`；
 * duplicate_skipped 供调用方观察冲突分类去重，conflict_notes 为审计诊断备注)。
 */
export type SupersedeResultShape = CanonSupersedeResultDto

export type SupersedeInvokeResult = CanonSupersedeResponse
/**
 * M2-03：队列 / legacy JSONL 读错误分类——仅文件真正缺失（ENOENT 或
 * `isMissingFile` 复核为缺失）返回 true；权限/IO/锁等非缺失错误必须 fail-closed
 * 上抛，绝不视为空文件而覆写清零队列。
 */
async function isQueueFileMissing(filePath: string, err: unknown): Promise<boolean> {
  if (/\bENOENT\b/i.test(toErrorMessage(err))) return true
  return isMissingFile(filePath, err)
}

/**
 * 旧 snapshot-derived view 写适配器（真实投影写回，DEBT-20260820-15 偿还）。
 * 将 T16 双写钩子产生的 `{ kind: "snapshot_fact", chapterNumber, fact }` 负载
 * 写入 `.novel/canon-legacy.jsonl` 文件（每行包含章节号、事实文本、时间戳），
 * 作为旧 view 的持久化投影。与 T16 `buildCanonDualWriteOps` 的输入契约对齐：
 * 接受 `{ kind: "snapshot_fact", chapterNumber, fact }` 格式的负载。
 *
 * 返回 `WriteOutcome` 保证与 `canonStoreWriter` 同契约、可被 `safeWrite` 统一包裹。
 * 写失败（如权限/磁盘满）返回 `{ ok: false, error }`，不中断双写编排。
 */
function isSnapshotFactPayload(
  payload: unknown,
): payload is { kind: "snapshot_fact"; chapterNumber: number; fact: string } {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { kind?: unknown }).kind === "snapshot_fact"
  )
}

/**
 * 批量写旧 snapshot-derived view（`.novel/canon-legacy/canon-legacy.jsonl`）。
 * 仅处理 `kind === "snapshot_fact"` 负载（其余负载 0 磁盘 IO 直接返回 ok）；
 * 存在待写项时仅获取 `canon-legacy:${pp}` 锁一次、执行一次 `createDirectory` +
 * 一次 `readFile`（保留 `isQueueFileMissing` fail-closed 守卫）+ 一次 `writeFileAtomic`，
 * 消除逐条重写导致的 O(N^2) 放大。
 */
export async function snapshotLegacyBatchWriter(
  projectPath: string,
  payloads: unknown[],
  rotationOptions?: JsonlRotationOptions,
): Promise<WriteOutcome[]> {
  if (payloads.length === 0) return []
  const factIndices: number[] = []
  const factPayloads: Array<{ chapterNumber: number; fact: string }> = []
  for (let i = 0; i < payloads.length; i++) {
    const p = payloads[i]
    if (isSnapshotFactPayload(p)) {
      factIndices.push(i)
      factPayloads.push({ chapterNumber: p.chapterNumber, fact: p.fact })
    }
  }
  const outcomes: WriteOutcome[] = payloads.map(() => ({ ok: true }))
  if (factPayloads.length === 0) {
    return outcomes
  }
  try {
    const pp = normalizePath(projectPath)
    const legacyDir = `${pp}/.novel/canon-legacy`
    const legacyPath = `${legacyDir}/canon-legacy.jsonl`
    await withProjectLock(`canon-legacy:${pp}`, async () => {
      await createDirectory(legacyDir)
      const writtenAt = Date.now()
      const newLines = factPayloads.map((p) =>
        JSON.stringify({ chapterNumber: p.chapterNumber, fact: p.fact, writtenAt }),
      )
      // 追加写入：先读现有内容，一次追加全部新行，超阈原子轮转归档；非缺失读错 fail-closed 上抛
      let existing = ""
      try {
        existing = await readFile(legacyPath)
      } catch (err) {
        if (!(await isQueueFileMissing(legacyPath, err))) {
          throw err
        }
      }
      await writeJsonlWithRotation({
        filePath: legacyPath,
        archiveDir: `${pp}/.novel/archive`,
        stem: "canon-legacy",
        lines: [...splitJsonlLines(existing), ...newLines],
        ensureActiveDir: false,
        ...rotationOptions,
      })
    })
    return outcomes
  } catch (err) {
    const failed: WriteOutcome = { ok: false, error: toErrorMessage(err) }
    for (const idx of factIndices) {
      outcomes[idx] = failed
    }
    return outcomes
  }
}

export async function snapshotLegacyWriter(
  projectPath: string,
  payload: unknown,
): Promise<WriteOutcome> {
  const [outcome] = await snapshotLegacyBatchWriter(projectPath, [payload])
  return outcome ?? { ok: true }
}

/**
 * 默认双写依赖：真实 IPC + 真实 fs 原子写（运行期使用）。
 * `queueRead` 仅在文件缺失时返回空串（视为空队列），其他 IO/权限错误 fail-closed 上抛；
 * `queueWrite` 先确保 `.novel/` 目录再原子写，保证崩溃中途中途写不损坏队列
 * （与 projection-status-ledger 同契约）。
 */
export function defaultCanonDualWriteDeps(): CanonDualWriteDeps {
  return {
    writeLegacy: snapshotLegacyWriter,
    writeLegacyBatch: snapshotLegacyBatchWriter,
    writeCanon: canonStoreWriter,
    upsertEntities: upsertCanonEntities,
    queueRead: async (queuePath: string): Promise<string> => {
      try {
        return await readFile(queuePath)
      } catch (err) {
        if (await isQueueFileMissing(queuePath, err)) return ""
        throw err
      }
    },
    queueWrite: async (queuePath: string, contents: string): Promise<void> => {
      await createDirectory(parentDir(queuePath))
      await writeFileAtomic(queuePath, contents)
    },
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 内部：安全写（吞掉适配器抛错 → WriteOutcome）
// ──────────────────────────────────────────────────────────────────────────

async function safeWrite<P>(
  fn: (projectPath: string, payload: P) => Promise<WriteOutcome>,
  projectPath: string,
  payload: P,
): Promise<WriteOutcome> {
  try {
    return await fn(projectPath, payload)
  } catch (err) {
    return { ok: false, error: toErrorMessage(err) }
  }
}

async function safeWriteLegacyBatch(
  fn: (projectPath: string, payloads: unknown[]) => Promise<WriteOutcome[]>,
  projectPath: string,
  payloads: unknown[],
): Promise<WriteOutcome[]> {
  try {
    const outcomes = await fn(projectPath, payloads)
    return payloads.map(
      (_, idx) => outcomes[idx] ?? { ok: false, error: "legacy batch outcome missing" },
    )
  } catch (err) {
    const failed: WriteOutcome = { ok: false, error: toErrorMessage(err) }
    return payloads.map(() => failed)
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 单次双写尝试（并行写两侧 + 计算 digest）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 对一个操作并行写旧 view + 新 canon，返回带 digest 的结果。
 * digest 优先用 `op.digest`，否则按 `op.content ?? op.canonPayload` 派生 SHA-256（T07 幂等键）。
 * 任一适配器抛错都被 `safeWrite` 转换为 `ok:false` 的 `WriteOutcome`，不中断编排。
 */
export async function attemptDualWrite(
  deps: CanonDualWriteDeps,
  projectPath: string,
  op: CanonDualWriteOp,
): Promise<CanonWriteOutcome> {
  const digest = op.digest ?? (await computeCheckpointDigestOf(op.content ?? op.canonPayload))
  const [legacy, canon] = await Promise.all([
    safeWrite(deps.writeLegacy, projectPath, op.legacyPayload),
    safeWrite(deps.writeCanon, projectPath, op.canonPayload),
  ])
  return {
    digest,
    legacy,
    canon,
    consistent: legacy.ok && canon.ok,
    ...(op.evidenceSpan ? { evidenceSpan: op.evidenceSpan } : {}),
  }
}

/** 为双写操作附加章节段落级原文偏移溯源 `evidenceSpan`。 */
export function attachEvidenceSpanToOp(
  op: CanonDualWriteOp,
  chapterText: string,
  chapterNumber: number,
  snippetHint?: string,
): CanonDualWriteOp {
  const hint = snippetHint ?? (op.canonPayload.kind === "episode" ? op.canonPayload.episode.summary : undefined)
  if (!hint) return op
  const span = locateEvidenceSpan(chapterText, hint, chapterNumber)
  return span ? { ...op, canonPayload: embedEvidenceSpanInCanonPayload(op.canonPayload, span), evidenceSpan: span } : op
}

/**
 * 批量双写：当 `deps.writeLegacyBatch` 注入时，将整批旧 view 写合并为单次原子批写，
 * 同时按序逐条执行 `safeWrite(deps.writeCanon, ...)` 以严格保持 supersede 顺序语义；
 * 未注入时无缝回退逐条 `attemptDualWrite`。
 */
async function executeDualWriteBatch(
  deps: CanonDualWriteDeps,
  projectPath: string,
  ops: CanonDualWriteOp[],
): Promise<CanonWriteOutcome[]> {
  if (ops.length === 0) return []
  if (!deps.writeLegacyBatch) {
    const outcomes: CanonWriteOutcome[] = []
    for (const op of ops) {
      outcomes.push(await attemptDualWrite(deps, projectPath, op))
    }
    return outcomes
  }
  const digests = await Promise.all(
    ops.map((op) => op.digest ?? computeCheckpointDigestOf(op.content ?? op.canonPayload)),
  )
  const legacyPromise = safeWriteLegacyBatch(
    deps.writeLegacyBatch,
    projectPath,
    ops.map((op) => op.legacyPayload),
  )
  const canonOutcomes: WriteOutcome[] = []
  for (const op of ops) {
    canonOutcomes.push(await safeWrite(deps.writeCanon, projectPath, op.canonPayload))
  }
  const legacyOutcomes = await legacyPromise
  return ops.map((op, idx) => {
    const legacy = legacyOutcomes[idx]!
    const canon = canonOutcomes[idx]!
    return {
      digest: digests[idx]!,
      legacy,
      canon,
      consistent: legacy.ok && canon.ok,
      ...(op.evidenceSpan ? { evidenceSpan: op.evidenceSpan } : {}),
    }
  })
}

// ──────────────────────────────────────────────────────────────────────────
// 对账（reconcile）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 单对 outcome 对账：成功/失败原因。
 */
export function reconcileCanon(
  legacy: WriteOutcome,
  canon: WriteOutcome,
): { consistent: boolean; divergences: string[] } {
  const divergences: string[] = []
  if (!legacy.ok) divergences.push(`legacy_write_failed:${legacy.error ?? "unknown"}`)
  if (!canon.ok) divergences.push(`canon_write_failed:${canon.error ?? "unknown"}`)
  return { consistent: divergences.length === 0, divergences }
}

/**
 * 批量结果对账：汇总所有不一致项的 digest + 原因。
 * T17 将在本结果基础上做两阶段重放补齐 + 差异告警（不静默吞差异）。
 */
export function reconcileOutcomes(results: CanonWriteOutcome[]): {
  consistent: boolean
  divergences: { digest: string; reasons: string[] }[]
} {
  const divergences = results
    .filter((r) => !r.consistent)
    .map((r) => {
      const reasons: string[] = []
      if (!r.legacy.ok) reasons.push(`legacy:${r.legacy.error ?? "unknown"}`)
      if (!r.canon.ok) reasons.push(`canon:${r.canon.error ?? "unknown"}`)
      return { digest: r.digest, reasons }
    })
  return { consistent: divergences.length === 0, divergences }
}

// ──────────────────────────────────────────────────────────────────────────
// 持久待写队列 IO（JSONL，digest 幂等）
// ──────────────────────────────────────────────────────────────────────────

/** 单行序列化。 */
function serializeRecord(rec: CanonPendingRecord): string {
  return JSON.stringify(rec)
}

/**
 * 读待写队列：解析 JSONL，跳过空行与畸形行（容错，绝不让坏行阻断重放）。
 * 仅当 `queueRead` 报错为文件缺失（ENOENT / `isMissingFile`）时返回 `[]`；
 * 其他 IO/权限错误 fail-closed 原样上抛，绝不清零覆盖待写队列。
 */
export async function loadPendingQueue(
  deps: CanonDualWriteDeps,
  queuePath: string,
): Promise<CanonPendingRecord[]> {
  let raw: string
  try {
    raw = await deps.queueRead(queuePath)
  } catch (err) {
    if (await isQueueFileMissing(queuePath, err)) return []
    throw err
  }
  if (!raw) return []
  const out: CanonPendingRecord[] = []
  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as CanonPendingRecord
      if (parsed && typeof parsed.digest === "string") out.push(parsed)
    } catch (err) {
      // 畸形行：记诊断并跳过（容错，不阻断合法记录重放）
      logger.warn("canon-dual-write", "Skipping malformed pending queue line", {
        queuePath,
        error: toErrorMessage(err),
      })
    }
  }
  return out
}

/**
 * 写待写队列：JSONL，末尾换行（空队列写空串）。
 */
export async function savePendingQueue(
  deps: CanonDualWriteDeps,
  queuePath: string,
  records: CanonPendingRecord[],
): Promise<void> {
  const contents = records.map(serializeRecord).join("\n") + (records.length ? "\n" : "")
  await deps.queueWrite(queuePath, contents)
}

/**
 * 合并待写队列（digest 幂等）：把 `incoming` 并入 `existing`。
 * 同 digest 已存在 → 保留既有退避调度（attempts/nextRetryAt），仅刷新负载 + 错误；
 * 不存在 → 追加。返回按首次出现顺序去重后的记录集。
 */
export function mergePending(
  existing: CanonPendingRecord[],
  incoming: CanonPendingRecord[],
): CanonPendingRecord[] {
  const byDigest = new Map<string, CanonPendingRecord>()
  for (const r of existing) byDigest.set(r.digest, r)
  for (const r of incoming) {
    const prev = byDigest.get(r.digest)
    if (prev) {
      byDigest.set(r.digest, {
        ...prev,
        legacyPayload: r.legacyPayload,
        canonPayload: r.canonPayload,
        lastError: r.lastError,
      })
    } else {
      byDigest.set(r.digest, r)
    }
  }
  return [...byDigest.values()]
}

/** 由失败结果构造待写记录（首次失败：attempts=1，nextRetryAt=now+BASE）。 */
export function buildPendingRecord(
  outcome: CanonWriteOutcome,
  op: CanonDualWriteOp,
  now: number,
): CanonPendingRecord {
  const reasons: string[] = []
  if (!outcome.legacy.ok) reasons.push(`legacy:${outcome.legacy.error ?? "unknown"}`)
  if (!outcome.canon.ok) reasons.push(`canon:${outcome.canon.error ?? "unknown"}`)
  return {
    digest: outcome.digest,
    createdAt: now,
    attempts: 1,
    nextRetryAt: now + computeBackoffMs(1),
    lastError: reasons.join("; "),
    legacyPayload: op.legacyPayload,
    canonPayload: op.canonPayload,
  }
}

/** 重放失败后重新退避调度（attempts+1，nextRetryAt=now+退避封顶）。 */
export function reschedule(rec: CanonPendingRecord, now: number): CanonPendingRecord {
  const attempts = rec.attempts + 1
  return {
    ...rec,
    attempts,
    nextRetryAt: now + computeBackoffMs(attempts),
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 编排入口
// ──────────────────────────────────────────────────────────────────────────

/**
 * 影子双写编排：逐操作并行双写 + 对账；任一失败落入持久待写队列（digest 去重 + 退避封顶）。
 *
 * - 全部成功 → 不入队，对账一致。
 * - 部分失败 → 失败项并入既有队列（按 `.novel/canon-pending.jsonl` 持久化）后返回。
 * - 返回每操作结果与对账报告，供 T16 调用点与 T17 reconcile 使用。
 *
 * @param deps 双写依赖（默认见 `defaultCanonDualWriteDeps`）。
 * @param projectPath 项目路径（亦作 canon DB 路径与队列父目录）。
 * @param ops 双写操作集。
 * @param now 当前时间（epoch ms），用于退避调度与入队时间戳。
 */
export async function shadowWriteCanon(
  deps: CanonDualWriteDeps,
  projectPath: string,
  ops: CanonDualWriteOp[],
  now: number,
  /** E-05 (C-4/C-6): 晋升通道接线。缺省 undefined = 不晋升（向后兼容）。
   *  ingest 路径（T16 钩子）传 "canon-dual-write"；backfill 路径在
   *  canon-backfill.ts 循环内自行按章晋升（带 snapshot revision）。 */
  promoteChannel?: "canon-dual-write",
  /** R3-M01: 透传自 ChapterSnapshot.revision（缺省 1，保既有单测向后兼容）。 */
  snapshotRevision?: number,
): Promise<ShadowWriteReport> {
  const pp = normalizePath(projectPath)
  const queuePath = canonPendingQueuePath(pp)
  const results: CanonWriteOutcome[] = await executeDualWriteBatch(deps, projectPath, ops)
  const incoming: CanonPendingRecord[] = []
  for (let i = 0; i < ops.length; i++) {
    const outcome = results[i]!
    const op = ops[i]!
    // pre_write_block 是写前 L1 硬冲突拦截，绝不入 .novel/canon-pending.jsonl 重试队列
    if (!outcome.consistent && outcome.canon.gate !== "pre_write_block") {
      incoming.push(buildPendingRecord(outcome, op, now))
    }
  }
  if (incoming.length > 0) {
    await withProjectLock(`canon-pending:${pp}`, async () => {
      const existing = await loadPendingQueue(deps, queuePath)
      const merged = mergePending(existing, incoming)
      await savePendingQueue(deps, queuePath, merged)
    })
  }
  // 54 号设计 ⑤: 写后对账薄编排 (lore-weave twoPhaseReconcile 吸收)。
  // 一致时 noop 零开销; 不一致时重放待写队列; 重放后仍不一致才 alerted。
  // 重放事件全程 trace 留痕, 绝不静默吞差异。
  const reconcile = await twoPhaseReconcile(deps, projectPath, results, now)
  // E-05 (C-4/C-6) + R3-M01: canon-dual-write 通道晋升接线。
  // reconcile 一致 → 对 episode 类 ops 批量晋升（含经 twoPhaseReconcile 重放自愈的
  // replayedDigests，确保瞬态失败自愈后凭证不遗漏）。
  // 使用真实 snapshotRevision 与 episode.id 作为 entity，使同章多条事实拥有唯一 replayKey。
  if (promoteChannel === "canon-dual-write" && reconcile.finalConsistent) {
    const replayedDigests = new Set(reconcile.replayedDigests)
    const effectiveRevision =
      typeof snapshotRevision === "number" &&
      Number.isInteger(snapshotRevision) &&
      snapshotRevision >= 1
        ? snapshotRevision
        : 1
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      const outcome = results[i]
      const settled = outcome.consistent || replayedDigests.has(outcome.digest)
      if (!settled || op.canonPayload.kind !== "episode") continue
      const ep = op.canonPayload.episode
      const chapterId =
        typeof ep.entity_id === "string" ? ep.entity_id : `ch${ep.chapter_number}`
      // DEBUG#8 修复（defensive D1）：chapter_number 非法时不再静默归为 0（会污染凭证层持久化）。
      // 校验为有限正整数再晋升；非法则 warn 跳过，保留重放收敛语义（非致命）。
      const parsedChapter = Number(ep.chapter_number)
      if (!Number.isFinite(parsedChapter) || !Number.isInteger(parsedChapter) || parsedChapter < 1) {
        logger.warn(
          "promotion-bridge",
          `canon-dual-write promote skipped: invalid chapter_number=${JSON.stringify(ep.chapter_number)} (chapterId=${chapterId})`,
        )
        continue
      }
      const resolvedDigest = op.digest ?? outcome.digest
      const episodeEntity =
        typeof ep.id === "string" && ep.id.trim().length > 0
          ? ep.id.trim()
          : (resolvedDigest ? `ch${parsedChapter}-ep-${resolvedDigest.slice(0, 12)}` : chapterId)
      try {
        await promote({
          channel: "canon-dual-write",
          projectPath,
          chapterId,
          chapterNumber: parsedChapter,
          revision: effectiveRevision,
          entity: episodeEntity,
          gateContext: { isFinalChapter: true, dualWriteConsistent: true },
          contentDigestPrefix: resolvedDigest ? resolvedDigest.slice(0, 16) : undefined,
        })
      } catch (err) {
        logger.warn(
          "promotion-bridge",
          `canon-dual-write promote failed (non-fatal): ${toErrorMessage(err)}`,
        )
      }
    }
  }
  return {
    written: results.filter((r) => r.consistent).length,
    queued: incoming.length,
    results,
    reconcile: {
      consistent: reconcile.finalConsistent,
      divergences: reconcile.finalDivergences.map((d) => ({
        digest: d.digest,
        reasons: d.reasons,
      })),
    },
    projectionAudit: buildMultiWayProjectionAudit({ projectPath: pp, timestamp: now, outcomes: results }),
  }
}

/**
 * 进程内正在重放中的 digest 集合（按归一项目键分桶）。
 * 配合 `canon-pending:${pp}` 短临界区锁，避免 Phase B 锁外重放期间并发
 * `replayPendingQueue` 重复认领同一 digest。
 */
const inFlightReplayDigests = new Map<string, Set<string>>()

function pendingPayloadSignature(
  rec: Pick<CanonPendingRecord, "legacyPayload" | "canonPayload">,
): string {
  return JSON.stringify([rec.legacyPayload ?? null, rec.canonPayload])
}

export interface ReplayPendingOptions {
  /**
   * 仅在 `twoPhaseReconcile` 写后立即自愈时传入本次初始差异的 digest 集：
   * 对刚入队（`attempts <= 1`）的记录豁免首次退避窗口，允许立即重放一次；
   * 若仍失败，`attempts` 升至 2 后不再豁免，防止重试风暴。
   */
  immediateDigests?: ReadonlySet<string>
}

/**
 * 按序重放持久待写队列（重启 / 下次 ingest / twoPhaseReconcile 调用）：
 * 三段无嵌套锁实现（严守 novel-locks 单锁单临界区铁律，`canon-pending` 绝不与
 * `canon-legacy` 嵌套持锁）：
 *   - Phase A（持 `canon-pending:${pp}` 锁）：读队列，跳过 in-flight 与未到期且无豁免项，
 *     认领待重放项并登记进 `inFlightReplayDigests`。
 *   - Phase B（锁外）：对认领项执行 `attemptDualWrite`，记录成功或 `reschedule(rec, now)`。
 *   - Phase C（持 `canon-pending:${pp}` 锁）：重读最新队列并合并（保留并发新写入与新 payload，
 *     出队成功且未被覆写的已认领项，更新失败项退避），落盘写回；`finally` 必释放 in-flight。
 *
 * 返回重放统计（total/succeeded/rescheduled/skipped/remaining）。
 */
export async function replayPendingQueue(
  deps: CanonDualWriteDeps,
  projectPath: string,
  now: number,
  options?: ReplayPendingOptions,
): Promise<ReplayReport> {
  const pp = normalizePath(projectPath)
  const queuePath = canonPendingQueuePath(pp)
  const lockKey = `canon-pending:${pp}`
  const projectKey = canonicalLockKey(pp)

  // Phase A（持 canon-pending 锁）：加载队列并认领待重放项
  let total = 0
  let skipped = 0
  const toReplay: CanonPendingRecord[] = []
  const claimedSignatures = new Map<string, string>()

  const nothingToReplay = await withProjectLock(lockKey, async () => {
    const queue = await loadPendingQueue(deps, queuePath)
    total = queue.length
    let inFlight = inFlightReplayDigests.get(projectKey)
    for (const rec of queue) {
      if (inFlight?.has(rec.digest)) {
        skipped += 1
        continue
      }
      const bypassInitialBackoff = Boolean(
        options?.immediateDigests?.has(rec.digest) && rec.attempts <= 1,
      )
      if (rec.nextRetryAt > now && !bypassInitialBackoff) {
        skipped += 1
        continue
      }
      if (!inFlight) {
        inFlight = new Set<string>()
        inFlightReplayDigests.set(projectKey, inFlight)
      }
      inFlight.add(rec.digest)
      toReplay.push(rec)
      claimedSignatures.set(rec.digest, pendingPayloadSignature(rec))
    }
    if (toReplay.length === 0) {
      // R2-REV-002: 无待重放项且未修改队列时直接返回，避免平白落盘空 .novel/canon-pending.jsonl。
      return true
    }
    return false
  })

  if (nothingToReplay) {
    return {
      total,
      succeeded: 0,
      rescheduled: 0,
      skipped,
      remaining: total,
    }
  }

  let succeeded = 0
  let rescheduled = 0
  let remainingCount = 0

  try {
    // Phase B（锁外）：执行双写（toReplay.length > 1 且有 writeLegacyBatch 时合并为一次 legacy 原子写，
    // 仍严格按序写 canon 并保持无嵌套锁纪律）
    const succeededDigests = new Set<string>()
    const rescheduledByDigest = new Map<string, CanonPendingRecord>()
    const replayOps: CanonDualWriteOp[] = toReplay.map((rec) => ({
      digest: rec.digest,
      legacyPayload: rec.legacyPayload,
      canonPayload: rec.canonPayload,
    }))
    let replayOutcomes: CanonWriteOutcome[]
    if (deps.writeLegacyBatch && replayOps.length > 1) {
      replayOutcomes = await executeDualWriteBatch(deps, projectPath, replayOps)
    } else {
      replayOutcomes = []
      for (const op of replayOps) {
        replayOutcomes.push(await attemptDualWrite(deps, projectPath, op))
      }
    }
    for (let i = 0; i < toReplay.length; i++) {
      const rec = toReplay[i]!
      const outcome = replayOutcomes[i]!
      if (outcome.consistent) {
        succeeded += 1
        succeededDigests.add(rec.digest)
      } else {
        rescheduled += 1
        rescheduledByDigest.set(rec.digest, reschedule(rec, now))
      }
    }

    // Phase C（持 canon-pending 锁）：重读最新队列并合并，保留并发新写入与新 payload
    remainingCount = await withProjectLock(lockKey, async () => {
      const latest = await loadPendingQueue(deps, queuePath)
      const mergedRemaining: CanonPendingRecord[] = []
      for (const rec of latest) {
        const claimedSig = claimedSignatures.get(rec.digest)
        if (claimedSig === undefined) {
          mergedRemaining.push(rec)
          continue
        }
        const overwritten = pendingPayloadSignature(rec) !== claimedSig
        if (succeededDigests.has(rec.digest)) {
          if (overwritten) {
            mergedRemaining.push(rec)
          }
          continue
        }
        const nextRec = rescheduledByDigest.get(rec.digest)
        if (nextRec) {
          if (overwritten) {
            mergedRemaining.push({
              ...rec,
              attempts: Math.max(rec.attempts, nextRec.attempts),
              nextRetryAt: Math.max(rec.nextRetryAt, nextRec.nextRetryAt),
            })
          } else {
            mergedRemaining.push(nextRec)
          }
          continue
        }
        mergedRemaining.push(rec)
      }
      await savePendingQueue(deps, queuePath, mergedRemaining)
      return mergedRemaining.length
    })
  } finally {
    const inFlight = inFlightReplayDigests.get(projectKey)
    if (inFlight) {
      for (const rec of toReplay) {
        inFlight.delete(rec.digest)
      }
      if (inFlight.size === 0) {
        inFlightReplayDigests.delete(projectKey)
      }
    }
  }

  return {
    total,
    succeeded,
    rescheduled,
    skipped,
    remaining: remainingCount,
  }
}

// ──────────────────────────────────────────────────────────────────────────
// T+5 退役检查（ADR-26 §2/§3）
// ──────────────────────────────────────────────────────────────────────────

/**
 * T+5 退役判定：T18 垂直切片硬门通过（t18PassedAt 非 null）且当前章达
 * `baselineChapter + (tPlusChapters ?? 5)` 后，`canon_store` 取代旧 view 成为唯一正典源。
 * 未过 T18 → 维持双写对账态（返回 false）。
 */
export function retireAfterT5(state: CanonRetireState): boolean {
  if (state.t18PassedAt == null) return false
  const tPlus = state.tPlusChapters ?? 5
  return state.currentChapter >= state.baselineChapter + tPlus
}
