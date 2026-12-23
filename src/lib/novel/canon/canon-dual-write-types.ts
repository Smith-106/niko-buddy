/**
 * canon-dual-write-types.ts — Canon 影子双写公共类型定义。
 */

import type { EmbeddingConfig } from "@/types/app-config"
import type {
  CanonEntityUpsertDto,
  CanonEpisodeDto,
  CanonSupersedeRequestDto,
  CanonSupersedeResponse,
  CanonSupersedeResultDto,
  RawCanonEdge,
  RawCanonEvidenceSpan,
} from "./canon-wire-types"
import type { EvidenceSpan, MultiWayProjectionAuditLog } from "../review/projection-audit"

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
  /** W1-5：超过待写队列高水线溢出转入死信的记录数（未触发时省略或为 0）。 */
  overflowDeadLettered?: number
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
  /** W1-5：超过最大重试次数被隔离到死信队列的记录数（未触发时省略）。 */
  deadLettered?: number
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

export type CanonEdgeSanitizeInput = Omit<Partial<RawCanonEdge>, "edge_kind" | "modality"> &
  PreWriteCandidateNewEdge

/**
 * 53 号报告 P0-2 additive: canon_supersede_edges 返回结构 (同源复用 `CanonSupersedeResultDto`；
 * duplicate_skipped 供调用方观察冲突分类去重，conflict_notes 为审计诊断备注)。
 */
export type SupersedeResultShape = CanonSupersedeResultDto

export type SupersedeInvokeResult = CanonSupersedeResponse

export interface ReplayPendingOptions {
  /**
   * 仅在 `twoPhaseReconcile` 写后立即自愈时传入本次初始差异的 digest 集：
   * 对刚入队（`attempts <= 1`）的记录豁免首次退避窗口，允许立即重放一次；
   * 若仍失败，`attempts` 升至 2 后不再豁免，防止重试风暴。
   */
  immediateDigests?: ReadonlySet<string>
  /** W1-5：单条记录最大重试次数（超过后隔离至 `.novel/canon-deadletter.jsonl`，默认 8）。 */
  maxRetries?: number
  /** W1-5：可选死信落盘器注入（缺省走 `writeJsonlWithRotation`）。 */
  deadletterWriter?: (deadletterPath: string, lines: string[]) => Promise<void>
}
