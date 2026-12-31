import type { EmbeddingConfig, LlmConfig, NovelConfig } from "@/types/app-config"
import type {
  CanonDualWriteOutcome,
  IngestCommitReceipt,
  IngestSourceBinding,
} from "./chapter-ingest-commit"
import type { ProjectionSelfHealResult } from "./chapter-ingest-fold-registry"
import type { CanonDualWriteDeps } from "../canon/canon-dual-write"
import type { RawCanonEdge } from "../canon/canon-graph-client"

export interface ValidationWarning {
  type: "entity_new" | "canon_conflict" | "truth_authority_conflict" | "validation_failed"
  message: string
}

export interface CharacterDetail {
  identity: string
  faction: string
  goals: string
  arcChange: string
}

export interface LocationDetail {
  region: string
  type: string
  controller: string
  hiddenInfo: string
}

export interface OrganizationDetail {
  leader: string
  members: string
  goals: string
  resources: string
}

export interface ItemDetail {
  holder: string
  previousHolders: string
  abilities: string
  limitations: string
  origin: string
}

export interface EventDetail {
  cause: string
  process: string
  relatedForeshadowing: string
  relatedConflicts: string
  followUpItems: string
}

export interface ModalityFact {
  /** 认知主体（角色名；读端折叠 canonical name）。 */
  subject: string
  /** 认知谓词（认为/怀疑/假设…）。 */
  predicate: string
  /** 认知对象（事实内容；读端作为 object 渲染）。 */
  object: string
}

/**
 * Issue #80：快照显式粒子账本增量（身体暗伤/疤痕/异化、器物损毁、秘印、资财与修为等持久物理/资源痕记）。
 */
export interface SnapshotParticleUpdate {
  /** 归属实体（角色名或持有者名）。 */
  entity: string
  /** 粒子分类（可选：money | injury | technique 或扩展语义标签 scar | prop | fatigue | secret_mark | artifact）。 */
  kind?: "money" | "injury" | "technique" | "scar" | "prop" | "fatigue" | "secret_mark" | "artifact"
  /** 部位、器物或维度名称（如「右臂」「白玉律尺尺脊」「灵石」「心口镇山副符」）。 */
  partOrAspect: string
  /** 当前状态描述（如「玄铜化」「冰裂」「折断」「冻伤」「愈合」）。 */
  status: string
  /** 是否可逆（可选，默认 true；false 时在账本备注标记不可逆）。 */
  reversible?: boolean
  /** 可选增量值（如银两/伤势 +1/-1）。 */
  delta?: number
  /** 可选触发说明。 */
  note?: string
}

export type SnapshotTimelineMode = "mainline" | "flashback" | "interlude" | "sidestory"

export interface ChapterSnapshot {
  chapterId: string
  chapterNumber: number
  chapterTitle?: string
  summary: string
  characters: string[]
  characterAliases?: Record<string, string[]>
  locations: string[]
  organizations: string[]
  items: string[]
  events: string[]
  characterStateChanges: string[]
  relationshipChanges: string[]
  knowledgeChanges: string[]
  foreshadowingChanges: string[]
  newCanonFacts: string[]
  /** T3 写端（路线 B）：角色认知事实（「X 认为…」）。可选，旧数据无此字段 → Assertive 保底。 */
  beliefFacts?: ModalityFact[]
  /** T3 写端（路线 B）：假设事实（「…假设…」）。可选，旧数据无此字段 → Assertive 保底。 */
  hypothesisFacts?: ModalityFact[]
  timelineEvents: string[]
  conflicts: string[]
  endingHook: string
  graphNodes: string[]
  graphEdges: string[]
  sourceType?: "chapter" | "outline"
  sourceSequence?: number
  revision?: number
  snapshotId?: string
  supersedes?: string
  isHistorical?: boolean
  entityIsNew?: Record<string, boolean>
  validationWarnings?: ValidationWarning[]
  memorySyncedAt?: string
  characterDetails?: Record<string, CharacterDetail>
  locationDetails?: Record<string, LocationDetail>
  organizationDetails?: Record<string, OrganizationDetail>
  itemDetails?: Record<string, ItemDetail>
  eventDetails?: Record<string, EventDetail>
  /**
   * P2-IMP-12 (M3a): 本章 POV 角色声明（快照人工真源）。
   */
  povCharacter?: string
  /** 本章在场角色列表（供 canon.facts_known_by 精准归因，Issue #52）。 */
  presentCharacters?: string[]
  /** Issue #80：显式粒子账本变更（直供 foldParticleEntries 折叠至 `.novel/particle-ledger.json`）。 */
  particleUpdates?: SnapshotParticleUpdate[]
  /** Issue #174 / #208.2：双时间轴模式持久化（flashback / sidestory 在增量与全量重放时阻断覆写主线头态）。 */
  timelineMode?: SnapshotTimelineMode
}

export type IngestFailReason =
  | "no_llm"
  | "not_chapter"
  | "not_final"
  | "invalid_chapter_number"
  | "duplicate_chapter_number"
  | "extract_failed"
  | "cancelled"
  /** 提交前同路径完整内容与本次提取读取不一致（本次不提交）。 */
  | "source_changed"
  /** 提交前同路径源已不可读（本次不提交；入口初次 read 的既有行为不变）。 */
  | "source_unavailable"

export interface IngestProjectionError {
  stage: "source_fence" | "projection_runner"
  message: string
}

export interface IngestResult {
  snapshot: ChapterSnapshot | null
  failReason?: IngestFailReason
  selfHeal?: ProjectionSelfHealResult
  ledgerSaveFailed?: boolean
  projectionError?: IngestProjectionError
  sourceBinding?: IngestSourceBinding
  canonOutcome?: CanonDualWriteOutcome
  receipt?: IngestCommitReceipt
  factsStoreFailed?: boolean
  failedProjections?: readonly string[]
  committedProjections?: readonly string[]
  pendingProjections?: readonly string[]
  projectionReceipt?: IngestProjectionReceipt
  sourceReceiptHash?: string
  evidenceReadBackCount?: number
}

/** sync 阶段持久化链 receipt：extraction 归档路径 + saveSnapshot 实际写盘的 snapshotId/revision + 同序列化 JSON SHA。 */
export interface IngestProjectionReceipt {
  extractionHistoryPath: string
  snapshotId: string
  revision: number
  snapshotJsonSha256: string
}

/** ISS-20260709-023 (DC-7) 渐进式 DI: 可选 store 字段注入。 */
export interface IngestChapterOptions {
  llmConfig?: LlmConfig
  novelConfig?: NovelConfig
  novelMode?: boolean
  embeddingConfig?: EmbeddingConfig
  onCommunitySummaryError?: (message: string) => void
  canonDualWriteDeps?: CanonDualWriteDeps
  now?: string
  awaitCommunitySummary?: boolean
  requireUniqueFinalChapter?: boolean
}

export interface BuildCanonDualWriteOpsOptions {
  /** 可选：用于按目标实体/谓词查询先序活跃 world_fact 边以填充 `old_edge_ids`。 */
  projectPath?: string
  /** 可选：直接注入现存边快照（优先于 `projectPath` IPC 查询，用于单测与离线计算）。 */
  existingEdges?: readonly RawCanonEdge[]
  /** MOD-16 可选：章节正文文本，用于为双写操作附加段落级原文偏移溯源 `evidenceSpan`。 */
  chapterText?: string
}

export type PreparedChapterIngest = {
  snapshot: ChapterSnapshot
  source: IngestSourceBinding
}

export interface SyncProjectionFailureDetail {
  projection: string
  reason: string
  targetEntity?: string
}

export interface SyncSnapshotToMemoryResult {
  writtenEntityPaths: string[]
  memoryPagePaths: string[]
  memorySyncedAt: string
  driftSuspected: string[]
  failedProjections: string[]
  failedProjectionDetails?: SyncProjectionFailureDetail[]
  projectionReceipt?: IngestProjectionReceipt
}
