/**
 * `state-bridge` 公共协议类型、白名单常量与共享校验常量（从 `state-bridge.ts` 拆分）。
 */

import type {
  AssertLeaseWritableInput,
  AssertLeaseWritableResult,
  ChapterDraft,
} from "@/lib/novel/control-plane"
import type { DirectorPersistedFile, DirectorSnapshot, OutlineModel } from "@/lib/novel/director"
import type { WorldBlueprint } from "@/lib/novel/canon"
import type { PipelineTelemetryEventInput } from "@/lib/novel/telemetry"
import { normalizePath } from "@/lib/path-utils"

import type { DeductionReadDeps } from "./deduction-read-tools"
import type { MechanicalGateAnyReport, MechanicalGateInput } from "./mechanical-gate"

/** Rust → WebView 的请求事件名（与 Rust 侧 `state_bridge::REQUEST_EVENT` 必须一致）。 */
export const STATE_REQUEST_EVENT = "mcp:state-request"
/** WebView 卸载前的快速中止控制信号 ID（与 Rust 侧 `state_bridge::BRIDGE_UNLOADING_SIGNAL_ID` 一致）。 */
export const BRIDGE_UNLOADING_SIGNAL_ID = "__bridge_epoch_unloading__"
/** WebView 监听器就绪的控制信号 ID（与 Rust 侧 `state_bridge::BRIDGE_READY_SIGNAL_ID` 一致）。 */
export const BRIDGE_READY_SIGNAL_ID = "__bridge_epoch_ready__"

/** 桥支持的操作。P0 只读 / P1 增单键写入 / P2 增项目动作 / P4 增一窗口全流程编排。 */
export type StateOp =
  | "get"
  | "list"
  | "schema"
  | "set"
  | "project"
  | "project-activate"
  | "project-state"
  | "chapter-list"
  | "chapter-read"
  | "pipeline-start"
  | "pipeline-start-batch"
  | "pipeline-status"
  | "director-advance"
  | "outline-generate"
  | "character-upsert"
  | "draft-write"
  | "draft-list"
  | "draft-read"
  | "rules-get"
  | "gate-check-mechanical"
  | "formal-path"
  | "context-prepare-start"
  | "context-prepare-poll"
  | "director-check"
  | "outline-write"
  | "workflow-next"
  | "draft-patch"
  | "draft-record-review"
  | "foreshadowing-list"
  | "character-read"
  | "outline-read"
  | "style-exemplars"
  | "chapter-search"
  | "draft-diff"
  | "audit-longform-health"
  | "director-upsert-world"
  | "director-commit-phase"
  | "rules-upsert-book-rules"
  | "compass-update"
  | "foreshadowing-upsert"
  | "subplot-upsert"
  | "skills-list"
  | "skills-get"
  | "deduction-list"
  | "deduction-read"
  | "workflow-settle-arc"
  | "steward-planning-read"
  | "steward-planning-write"
  | "steward-world-read"
  | "steward-world-write"
  | "steward-character-read"
  | "steward-character-write"
  | "steward-review-read"
  | "steward-review-write"
  | "steward-creative-read"
  | "steward-creative-write"
  | "steward-ops-read"
  | "steward-ops-write"
  | "steward-ui-navigate"
  | "reference-pack-inspect"
  | "reference-pack-search"
  | "workflow-prepare-chapter-bundle"
  | "review-audit-bundle"
  | "review-l9-diagnose"
  | "draft-rollback-if-regressed"
  | "snapshot-stage-candidate"
  | "snapshot-prune-orphans"
  | "snapshot-backfill-legacy-facts"
  | "draft-accept"
  | "draft-archive"
  | "snapshot-commit"
  | "entity-upsert"
  | "entity-merge-aliases"
  | "projection-rebuild-community-summary"
  | "projection-retry-failed"
  | "proposals-list"
  | "proposals-resolve"
  | "audit-list-chase-debts"
  | "audit-resolve-chase-debt"
  | "bulk-seed-planning-graph"
  | "chapter-batch-import-verified"
  | "knowledge-search"
  | "knowledge-list"
  | "knowledge-read"
  | "web-search"
  | "web-read-page"
  | "rules_upsert_invariants"
  | "gate_check_secrecy_locks"
  | "review_macro_fatigue_scan"
  | "planning_upsert_pacing_blueprint"
  | "audit_pacing_cadence"
  | "chapter_commit_bundle"
  | "batch_prepare_volume_pack"
  | "review_compare_revisions"
  | "foreshadowing_upcoming_calendar"
  | "review_audit_character_voices"
  | "planning_suggest_callbacks"
  | "audit.outline_drift"
  | "planning.reanchor_outline"
  | "world.upsert_topology"
  | "gate.check_spatiotemporal"
  | "canon.detect_contradictions"
  | "canon.auto_supersede_preview"
  | "canon.auto_supersede_plan"
  | "ops.acquire_lease"
  | "ops.renew_lease"
  | "ops.release_lease"
  | "ops.list_leases"
  | "ops.pipeline_telemetry"
  | "audit.setup_payoff_sufficiency"
  | "planning.link_causal_chain"
  | "audit.commercial_conversion"
  | "review.scene_info_delta"
  | "editorial.list_annotations"
  | "editorial.compile_patch_plan"
  | "editorial.batch_unit_status"
  | "editorial.batch_unit_action"
  | "gate.check_compliance_and_originality"
  | "audit-ledger-hygiene"
  | "snapshot-validate"
  | "snapshot-repair-ledger-hygiene"
  | "workflow.remaster_campaign"
  | "audit.remaster_queue"
  | "snapshot.rename_titles_preview"
  | "snapshot.rename_titles_apply"
  | "audit.review_ledger_heatmap"
  | "rules.get_canonical_terms"
  | "rules.upsert_canonical_terms"
  | "gate.check_social_address"
  | "gate.check_zh_proofread"
  | "review.cast_balance"
  | "canon.world_replay_diff"
  | "ops.production_cockpit"
  | "ops.refactor_plan"
  | "ops.job_status"
  | "audit.platform_attribution"
  | "planning.import_platform_metrics"
  | "audit.scale_inflation"
  | "review.retcon_plan"
  | "review.retcon_plan_create"
  | "audit.resolve_retcon_ticket"
  | "rules.manage_global_assets"

export interface StateRequestPayload {
  id: string
  op: StateOp
  /** `get` 用。 */
  key?: string
  /** `chapter-read` 用：章节序号（1 起）或文件名。 */
  path?: string
  /** `chapter-read` 用：起始行（0 起）。 */
  offset?: number
  /** `chapter-read` 用：最多返回行数。 */
  limit?: number
  /** `set` 用：待写入的值（已由 Rust 侧透传的 JSON）。 */
  value?: unknown
  /** 项目动作用：原样透传的参数对象（各 op 自行校验，桥不解释）。 */
  params?: Record<string, unknown>
  /** 单次往返项目漂移校验：非豁免 op 若与当前活跃项目路径不一致则 fail-closed 拒绝执行。 */
  expectedProjectPath?: string
}

/** 项目漂移拒绝前缀（与 Rust 侧单次往返校验约定严格一致）。 */
export const PROJECT_DRIFT_ERROR_PREFIX = "__MCP_BRIDGE_PROJECT_DRIFT__:"

/** 免除 `expectedProjectPath` 项目漂移校验的操作集合（与 Rust `shared.rs` 一致）。 */
export const PROJECT_DRIFT_EXEMPT_OPS: ReadonlySet<StateOp> = new Set<StateOp>([
  "schema",
  "list",
  "get",
  "set",
  "project",
  "project-activate",
  "web-search",
  "web-read-page",
])

/**
 * 归一化项目路径用于跨平台比较：
 * 统一 `\\` -> `/`，剥离 `//?/`（及 `//?/UNC/`）前缀与尾随 `/`，
 * Windows 盘符路径或 UNC 路径按大小写不敏感比较。
 */
function normalizeProjectPathForCompare(raw: string): string {
  let normalized = raw.trim().replace(/\\/g, "/")
  if (/^\/\/\?\/UNC\//i.test(normalized)) {
    normalized = `//${normalized.slice(8)}`
  } else if (normalized.startsWith("//?/")) {
    normalized = normalized.slice(4)
  }
  while (
    normalized.length > 1
    && normalized.endsWith("/")
    && !/^[a-zA-Z]:\/$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1)
  }
  if (/^[a-zA-Z]:(?:\/|$)/.test(normalized) || normalized.startsWith("//")) {
    return normalized.toLowerCase()
  }
  return normalized
}

/** 判断两个项目路径是否指向同一项目（Windows 盘符与 UNC 路径大小写与斜杠不敏感）。 */
export function areProjectPathsEqual(a: string, b: string): boolean {
  const left = a.trim()
  const right = b.trim()
  if (!left || !right) return false
  return normalizeProjectPathForCompare(left) === normalizeProjectPathForCompare(right)
}

/**
 * 校验当前活跃项目路径是否相对 `expectedProjectPath` 发生漂移。
 *
 * 约定：若提供非空 `expectedProjectPath`，当未打开项目或路径归一化后不一致时，
 * 统一返回 `${PROJECT_DRIFT_ERROR_PREFIX}${activeProjectPath ?? ""}` 哨兵错误。
 */
export function checkExpectedProjectDrift(
  activeProjectPath: string | null | undefined,
  expectedProjectPath: string | undefined,
): string | null {
  const expected = typeof expectedProjectPath === "string" ? expectedProjectPath.trim() : ""
  if (!expected) return null
  const active = typeof activeProjectPath === "string" ? activeProjectPath.trim() : ""
  if (!active || !areProjectPathsEqual(active, expected)) {
    return `${PROJECT_DRIFT_ERROR_PREFIX}${active}`
  }
  return null
}

export interface StateResponse {
  ok: boolean
  value?: unknown
  error?: string
}

import mcpContracts from "./mcp-contracts.json"

/** `chapter.read` 与 `draft.read` 的默认返回行数上限：单章动辄上万字，不设限会撑爆 MCP 响应。 */
export const DEFAULT_CHAPTER_LIMIT = 200
/** `chapter.read` 与 `draft.read` 的硬上限：客户端可以要更多，但不能无限（与 Rust `DRAFT_READ_MAX_LIMIT` 同源；DEF-057）。 */
export const MAX_CHAPTER_LIMIT = mcpContracts.draftReadMaxLimit
/** `gate.check_mechanical` 待检正文硬上限（字符数）。 */
export const MAX_MECHANICAL_GATE_TEXT_CHARS = 100_000
/** `outline-write` 大纲内容硬上限（字符数）。 */
export const MAX_OUTLINE_WRITE_CHARS = 200_000

export const DRAFT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
export const MAX_OUTLINE_FILENAME_CHARS = 128
export const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
export const FORBIDDEN_FILENAME_CHAR_RE = /[\\/:*?"<>|]/
export const OUTLINE_WRITE_PARAM_KEYS = new Set(["filename", "content", "syncModel", "leaseHolder", "leaseEtag"])

export const RULES_SECTIONS = ["writingStyle", "antiAi", "bookRules", "planning"] as const
export type RulesSection = (typeof RULES_SECTIONS)[number]
export const RULES_SECTION_SET: ReadonlySet<string> = new Set(RULES_SECTIONS)

/** `rules.get` 的 `novelConfig` 公开标量白名单（严禁 spread `novelConfig` / `llmConfig` / `providerConfigs` / 凭据）。 */
export const RULES_PUBLIC_NOVEL_CONFIG_KEYS = [
  "genre",
  "chapterTargetChars",
  "contextTokenBudget",
  "recentSummaryWindow",
  "searchTopK",
  "dialoguePunctuationStyle",
  "paragraphIndent",
  "quoteConvention",
  "preWriteGateMode",
  "deepChapterReview",
  "literaryPolishAfterGate",
  "autoPlanningEnabled",
  "autoGenerateChapterTitle",
  "hardInjectEnabled",
  "outlineThrillSoftGateEnabled",
  "stateDeltaLightCheckEnabled",
  "stateDeltaBlocksTrackA",
  "trustFilterEnabled",
  "dualKbRoutingEnabled",
] as const

/**
 * 桥的依赖注入点。
 */
export interface StateBridgeDeps {
  readProjectPath: () => string
  loadStatus: (projectPath: string) => Promise<unknown>
  listChapters: (projectPath: string) => Promise<{ name: string; path: string }[]>
  readFileText: (path: string) => Promise<string>
  /** 读一个设置项的当前值（可写键走 store，其余走原始存储）。 */
  readSetting: (key: string) => unknown
  /** 写入一个设置项，返回落盘后的实际值（可能与传入不同，如钳制）。 */
  writeSetting: (key: string, value: unknown) => Promise<unknown>
  /** 起一个深章生成长任务，立刻返回 taskId。 */
  startPipeline: (params: Record<string, unknown>) => unknown
  /** 一次起多个深章任务（批量）；校验失败时不启动任何一个。 */
  startPipelineBatch: (params: Record<string, unknown>) => unknown
  /** 起一个导演阶段推进任务，立刻返回 taskId。 */
  startDirectorAdvance: (params: Record<string, unknown>) => unknown
  /** 起一个大纲生成任务，立刻返回 taskId。 */
  startOutlineGeneration: (params: Record<string, unknown>) => unknown
  /** 建/改一个角色实体（`wiki/entities/characters/*.md`）。 */
  upsertCharacter: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** 查长任务快照；未知 id 返回 `null`。 */
  readPipeline: (taskId: string) => unknown
  /** 写章节草稿（Draft-first）。 */
  writeChapterDraft: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** 草稿写入成功后的 UI 刷新回调（默认 `useWikiStore.getState().bumpDataVersion()`）。 */
  onDraftWritten?: () => void
  /** 只读列出项目草稿（默认 `listChapterDrafts`）。 */
  listDrafts?: (projectPath: string) => Promise<ChapterDraft[]>
  /** O(1) 按 ID 单读草稿（默认 `readChapterDraftById`；测试仅注入 `listDrafts` 时自动回退）。 */
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  /** 读取公开只读规则快照（未注入时默认走纯 `deps.readFileText` 零写盘聚合）。 */
  readRulesSnapshot?: (
    projectPath: string,
    sections: readonly RulesSection[],
    options?: { compact?: boolean },
  ) => Promise<unknown>
  /** 运行零 LLM 机械门控（未注入时默认调用 `runMechanicalGateForMcp`）。 */
  runMechanicalGate?: (input: MechanicalGateInput) => Promise<MechanicalGateAnyReport>
  /** 把「章节名 / 记忆名」解析成正式文件的**虚拟路径**。 */
  resolveFormalPath: (projectPath: string, params: Record<string, unknown>) => unknown
  /** 零 LLM 只读写作上下文准备（`context-prepare-start/poll`；未注入时默认走 `runPrepareWriteContext`）。 */
  prepareWriteContext?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** 零 LLM 只读导演状态检查依赖（`director-check`；未注入时默认走 `@/lib/novel` 只读 loader）。 */
  directorCheckDeps?: {
    hasPersistedDirectorState?: (projectPath: string) => Promise<boolean>
    loadDirectorPersisted?: (projectPath: string) => Promise<DirectorPersistedFile>
    loadWorldBlueprint?: (projectPath: string) => Promise<WorldBlueprint | null>
    collectProjectSnapshot?: (
      projectPath: string,
      idea: { title: string; genre: string; coreConflict: string },
    ) => Promise<DirectorSnapshot>
  }
  /** `outline-write` 文件与大纲模型侧车写入依赖（未注入时默认走 `@/commands/fs` 与 `saveOutlineModel`）。 */
  outlineWriteDeps?: {
    createDirectory?: (path: string) => Promise<void>
    writeFileAtomic?: (path: string, contents: string) => Promise<void>
    saveOutlineModel?: (projectPath: string, model: OutlineModel) => Promise<{ path: string }>
  }
  workflowNext?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  draftPatch?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  draftRecordReview?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  foreshadowingList?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  characterRead?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  outlineRead?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  styleExemplars?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  chapterSearch?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  draftDiff?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  auditLongformHealth?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  directorUpsertWorld?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  directorCommitPhase?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  rulesUpsertBookRules?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  compassUpdate?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  foreshadowingUpsert?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  subplotUpsert?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  skillsList?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  skillsGet?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  listDirectory?: DeductionReadDeps["listDirectory"]
  deductionList?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  deductionRead?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  workflowSettleArc?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  workflowPrepareChapterBundle?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  reviewAuditBundle?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  reviewL9Diagnose?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  draftRollbackIfRegressed?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  snapshotStageCandidate?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  snapshotPruneOrphans?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  draftAccept?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  draftArchive?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  snapshotCommit?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  entityUpsert?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  entityMergeAliases?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  projectionRebuildCommunitySummary?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  projectionRetryFailed?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  proposalsList?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  proposalsResolve?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  auditListChaseDebts?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  auditResolveChaseDebt?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  bulkSeedPlanningGraph?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  chapterBatchImportVerified?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  knowledgeSearch?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  knowledgeList?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  knowledgeRead?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  webSearch?: (params: Record<string, unknown>) => Promise<unknown>
  webReadPage?: (params: Record<string, unknown>) => Promise<unknown>
  /** 总管家 7 大域零 LLM / 受控桥接处理器（未注入时默认动态加载 `./steward-bridge`）。 */
  runStewardOp?: (
    op: StateOp,
    projectPath: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>
  activateProject?: (params: {
    path: string
    name?: string
    mode: "create" | "open" | "switch"
  }) => Promise<unknown>
  /** 生产流水线遥测埋点（默认在 `state-bridge.ts` 绑定 `recordPipelineTelemetryEvent`）。 */
  recordPipelineTelemetry?: (
    projectPath: string,
    input: PipelineTelemetryEventInput,
  ) => Promise<unknown>
  /** 可选资源租约校验器覆盖（未注入时默认走 `assertLeaseWritable`）。 */
  assertLeaseWritable?: (
    projectPath: string,
    input: AssertLeaseWritableInput,
  ) => Promise<AssertLeaseWritableResult>
}

const BRIDGE_PLANNING_LEASE_OPS: ReadonlySet<StateOp> = new Set<StateOp>([
  "character-upsert",
  "outline-write",
  "director-upsert-world",
  "director-commit-phase",
  "rules-upsert-book-rules",
  "compass-update",
  "foreshadowing-upsert",
  "subplot-upsert",
  "workflow-settle-arc",
  "steward-planning-write",
  "steward-world-write",
  "steward-character-write",
  "steward-review-write",
  "steward-creative-write",
  "entity-upsert",
  "audit-resolve-chase-debt",
  "bulk-seed-planning-graph",
  "rules_upsert_invariants",
  "planning_upsert_pacing_blueprint",
  "world.upsert_topology",
  "planning.link_causal_chain",
  "editorial.batch_unit_action",
  "rules.upsert_canonical_terms",
  "rules.manage_global_assets",
  "review.retcon_plan_create",
  "audit.resolve_retcon_ticket",
  "planning.import_platform_metrics",
])

const BRIDGE_CANON_LEASE_OPS: ReadonlySet<StateOp> = new Set<StateOp>([
  "snapshot-commit",
  "snapshot-backfill-legacy-facts",
  "snapshot-prune-orphans",
  "snapshot.rename_titles_apply",
  "entity-merge-aliases",
  "projection-rebuild-community-summary",
  "projection-retry-failed",
  "proposals-resolve",
])

/** 判断 op 是否可能受资源租约保护（用于避免对只读 op 提前读取 `payload.params`）。 */
export function isPotentialBridgeWriteLeaseOp(op: StateOp): boolean {
  return (
    op === "planning.reanchor_outline"
    || op === "canon.auto_supersede_plan"
    || op === "workflow.remaster_campaign"
    || op === "snapshot-backfill-legacy-facts"
    || op === "snapshot-prune-orphans"
    || op === "projection-retry-failed"
    || op === "snapshot-repair-ledger-hygiene"
    || op === "chapter-batch-import-verified"
    || BRIDGE_PLANNING_LEASE_OPS.has(op)
    || BRIDGE_CANON_LEASE_OPS.has(op)
  )
}

/**
 * 解析桥接写操作对应的共享资源租约键集合（`planning` / `canon`）；
 * - `planning.reanchor_outline` / `canon.auto_supersede_plan` 仅在 `dryRun === false` 时校验；
 * - `workflow.remaster_campaign` 在 `operation === "list" | "get"` 时免检，其余写动作校验 `planning`；
 * - `snapshot-backfill-legacy-facts` / `snapshot-prune-orphans` / `projection-retry-failed` / `chapter-batch-import-verified` 默认写盘，仅在 `dryRun === true` 时免检租约；
 * - `snapshot-repair-ledger-hygiene` 在 `dryRun === false` 时同时修复 planning 域（resourceLedger/foreshadowing）与 canon 域（sourceTaint），故同时校验 `planning` 与 `canon`。
 */
export function resolveBridgeWriteLeaseResources(
  op: StateOp,
  params?: Record<string, unknown>,
): ReadonlyArray<"planning" | "canon"> {
  if (op === "planning.reanchor_outline") {
    return params?.dryRun === false ? ["planning"] : []
  }
  if (op === "canon.auto_supersede_plan") {
    return params?.dryRun === false ? ["canon"] : []
  }
  if (op === "workflow.remaster_campaign") {
    return params?.operation === "list" || params?.operation === "get" ? [] : ["planning"]
  }
  if (
    op === "snapshot-backfill-legacy-facts"
    || op === "snapshot-prune-orphans"
    || op === "projection-retry-failed"
    || op === "chapter-batch-import-verified"
  ) {
    return params?.dryRun === true ? [] : ["canon"]
  }
  if (op === "snapshot-repair-ledger-hygiene") {
    return params?.dryRun === false ? ["planning", "canon"] : []
  }
  if (BRIDGE_PLANNING_LEASE_OPS.has(op)) return ["planning"]
  if (BRIDGE_CANON_LEASE_OPS.has(op)) return ["canon"]
  return []
}

export function projectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}
