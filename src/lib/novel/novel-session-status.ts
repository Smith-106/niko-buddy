import { createDirectory, deleteFile, listDirectory, readFile, writeFileAtomic, writeFilesAtomic } from "@/commands/fs"
import { listen } from "@tauri-apps/api/event"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { pad, toErrorMessage, logger } from "@/lib/utils"
import { withProjectLock } from "./novel-locks"
import type { DraftAutoArmStatus } from "./governance/auto-arm-status"
import type {
  DeepChapterDecisionGates,
  DeepChapterGenerationResumeCheckpoint,
  DeepChapterGenerationResumeStage,
} from "./chapter/deep-chapter-generation"
import type { DraftGateStatus } from "./lifecycle-types"
import type { NovelReviewResult } from "./review/review-adapter"
import type { DimensionReviewResult, SixReviewDimensionKey } from "./review/dimension-review-adapter"
import type { LlmSessionCacheTelemetry } from "@/lib/llm-request-trace"
import { recordStageHeatMetric } from "./pipeline/pipeline-event-recorder"
import {
  canReuseExistingSession,
  cloneDecisionGates,
  isSameSessionBase,
  createBaseStatus,
  mergeEvidenceRefs,
  stageToActiveStepIndex,
} from "./kernel/novel-status-construction"
import type { DeepChapterSessionInput } from "./kernel/novel-status-construction"
export { resolveInterruptedSessionResumeCheckpoint, resolveStatusResumeCheckpoint } from "./kernel/novel-status-construction"
import type {
  AcceptDeepChapterDraftInput, AntiAiMode, ArcSettlementRecord, BuildLifecycleStatusOverrides,
  CanonMigrationMode, ChaseDebt, ChaseDebtEvent, CompleteDeepChapterSessionInput,
  DraftDecisionInput, DraftDecisionMode, DraftWriteBaseline, ExternalDraftReviewRoundEntry, ExternalDraftStatusEntry,
  FindingRewriteDraftInput, MarkExternalDraftAcceptedInput, NovelDraftArtifact, NovelDraftStatus,
  NovelSessionLifecycleStatus, NovelSessionStatusLoadResult, NovelSessionStatusMutator,
  PauseDeepChapterSessionInput, PendingDraftFile, PersistDeepChapterCheckpointInput,
  RecordArcSettlementInput, RouteShellMode, StageMetricEntry, SyncExternalDraftStatusInput,
  WriteDraftArtifactOptions,
} from "./pipeline/novel-session-status-types"
export type {
  AcceptDeepChapterDraftInput, AntiAiMode, ArcSettlementRecord, BuildLifecycleStatusOverrides,
  CanonMigrationMode, ChaseDebt, ChaseDebtEvent, ChaseDebtStatus, ChaseDebtType,
  ExternalDraftReviewRoundEntry, ExternalDraftStatusEntry, FindingRewriteDraftInput, MarkExternalDraftAcceptedInput,
  NovelDraftArtifact, NovelDraftStatus, NovelGateStatus, NovelSessionLifecycleStatus,
  NovelSessionStatusMutator, RecordArcSettlementInput, RouteShellMode, StageMetricEntry,
  SyncExternalDraftStatusInput,
} from "./pipeline/novel-session-status-types"
import {
  accrueAllChaseDebtInterest, accrueChaseDebtInterest, computeChaseDebtState,
  createChaseDebtFromHook, updateChaseDebtStatus,
} from "./pipeline/novel-session-status-chase-debt"
export {
  accrueAllChaseDebtInterest, accrueChaseDebtInterest, computeChaseDebtState,
  createChaseDebtFromHook, updateChaseDebtStatus,
}
import {
  assertManagedDeepChapterDraft, buildDraftAdoptionGateReviewUpdate, buildDraftArtifacts,
  buildDraftWriteFiles, computeNextStatusFields, createManagedAdoptionGate,
  digestManagedDraftBody, getManagedDraftAdoptionGate, isStatusFileMissingError,
  migrateNovelSessionStatus, parseNovelDraftArtifact, preparePersistPayload, preverifyBatchFiles,
  validateAndBackfillNovelSessionStatus, validateLoadedStatusStructure, verifyDraftArtifact,
  verifyJsonReadback, verifySupersededDraft,
} from "./pipeline/novel-session-status-validation"
export { digestManagedDraftBody, getManagedDraftAdoptionGate, migrateNovelSessionStatus, validateAndBackfillNovelSessionStatus }
import {
  getExternalDraftFuseExtension, getExternalDraftReviewHistory, getExternalDraftRevisionCount,
  grantExternalDraftFuseExtensionWithUpdater, isActiveChatDeepChapterSession,
  markExternalDraftAcceptedInStatusWithUpdater, reconcileArchivedDraftsInStatusWithUpdater,
  recordArcSettlementWithUpdater, setCanonMigrationModeWithUpdater,
  syncExternalDraftToSessionStatusWithUpdater,
  type ReconcileArchivedDraftsStatusInput,
} from "./pipeline/novel-session-status-external"
export type { ReconcileArchivedDraftsStatusInput }
export { getExternalDraftFuseExtension, getExternalDraftReviewHistory, getExternalDraftRevisionCount, isActiveChatDeepChapterSession, reconcileArchivedDraftsInStatusWithUpdater }
import {
  buildAcceptOverrides, buildCheckpointOverrides, buildCompletedOverrides,
  buildPausedOrBlockedOverrides, buildRejectOverrides, resolveAcceptedChaseDebt,
  validateManagedAcceptPreconditions,
} from "./pipeline/novel-session-status-lifecycle-helpers"
import {
  computeStatusCasRetryDelayMs, isStatusCasConflictError, MAX_STATUS_CAS_RETRIES,
  mergeConcurrentStatusUpdates, runWithCasConflictRetry,
} from "./pipeline/novel-session-status-merge"
export { isStatusCasConflictError, MAX_STATUS_CAS_RETRIES, mergeConcurrentStatusUpdates }

export interface NovelSessionStatus {
  schema_version: "1"
  session_id: string
  source: "deep_chapter_generation"
  created_at: string
  updated_at: string
  status: NovelSessionLifecycleStatus
  active_step_index: number | null
  current_task: {
    task_id: string
    conversation_id: string
    user_request: string
    chapter_number?: number
    checkpoint_stage: DeepChapterGenerationResumeStage | "started" | "completed"
    status: NovelSessionLifecycleStatus
    last_error?: string
  }
  draft: {
    draft_id: string
    file_path: string
    draft_status: NovelDraftStatus
    checkpoint_stage?: DeepChapterGenerationResumeStage
    updated_at: string
    accepted_at?: string
    rejected_at?: string
    formal_chapter_path?: string
  }
  decision_gates: DeepChapterDecisionGates
  resume_checkpoint?: DeepChapterGenerationResumeCheckpoint
  evidence_refs: string[]
  /**
   * F-003 (ANL-010 C1): additive field persisting the 6-dimension review results.
   */
  dimension_results?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  /**
   * EPIC-002 / TASK-013 / Story 2.3: additive field persisting structured stage-level metrics.
   * HARD-1 (status.json sole truth-source): structured metrics live ON status.json.
   */
  stage_metrics?: StageMetricEntry[]
  /** W2-2: 会话级真实 LLM 前缀缓存与 token 遥测汇总（additive-optional）。 */
  llm_cache_telemetry?: LlmSessionCacheTelemetry
  /** Track L9 自动抬分闭环运行报告（additive-optional，productHardGate=false）。 */
  l9_lift_report?: import("./chapter/deep-chapter-l9-lifter").TrackL9LiftReport
  /** Wave B: write/review split job state (additive). Review never blocks write. */
  review_job?: import("./chapter/write-review-split").ReviewJobState
  /** S2b (roadmap R07): chase_debt 追读债务台账 (additive-optional)。 */
  chase_debt?: {
    debts: ChaseDebt[]
    /** 防重复计息事件日志 */
    debt_events: ChaseDebtEvent[]
    updated_at: string
  }
  /** 55 号设计 W2-4 (54⑨ 收尾): avoid-ai 审计摘要 (additive-optional)。 */
  avoid_ai_summary?: {
    score: number
    label: string
    issueCount: number
    issueTypes: string[]
    updatedAt: string
  }
  /** Wave 4 (v2.5.0): 批量去AI味批次状态 (additive-optional)。 */
  de_ai_batch?: import("./de-ai-batch/types").DeAiBatchState
  /** 整书质量门优化批次状态 (additive-optional)。 */
  book_optimization?: import("./book-optimization/types").BookOptimizationState
  /** 当前步骤摘要（短哈希/文本）, additive-optional, 缺省 undefined。 */
  step_digest?: string
  /** route() 薄壳模式开关: legacy(默认) / route / 自定义。项目级隔离。 */
  route_shell_mode?: RouteShellMode
  /** canon 迁移开关: legacy(默认, 一键回退) / dual / shadow / 自定义。项目级隔离。 */
  canon_migration?: CanonMigrationMode
  /** anti_ai 三档开关: warn(默认，与 DEFAULT_NOVEL_CONFIG 一致) / block / off / 自定义。项目级隔离。 */
  anti_ai_mode?: AntiAiMode
  /** 波2-A (consensus plan 模块 10/波2): draft-autoarm 裁定落盘 (additive-optional)。 */
  draft_auto_arm?: DraftAutoArmStatus
  /** 章节级外部草稿持久修订计数器（key = externalDraftTargetKey，value = 已修订轮次）。 */
  external_draft_revisions?: Record<string, number>
  /** 章节级人工放行追加精磨轮次（key = externalDraftTargetKey，单调累加）。 */
  external_draft_fuse_extensions?: Record<string, number>
  /** 章节级近期审稿轨迹（key = externalDraftTargetKey，最多 20 轮）。 */
  external_draft_review_history?: Record<string, ExternalDraftReviewRoundEntry[]>
  /** 外部草稿（`.qm-drafts/`）按 `draft_id` 索引的状态映射（additive-optional）。 */
  external_draft_states?: Record<string, ExternalDraftStatusEntry>
  /** 待重写章节队列（route() Branch 4 输入，additive-optional）。 */
  pending_rewrites?: number[]
  /** 周期全局审阅间隔（每 N 章触发一次 global_review；0 或缺省为关闭，additive-optional）。 */
  review_interval?: number
  /** 上次完成周期全局审阅时的章号（global_review 去重水位，additive-optional）。 */
  last_global_review_chapter?: number
  /** 弧末结算完成记录（按边界键记录 arc_review / arc_summary / volume_summary，additive-optional）。 */
  arc_settlement_completed?: Record<string, ArcSettlementRecord>
  /** 全书完结标记（route() Branch 1 `phase: "complete"` 显式终态开关，additive-optional）。 */
  book_completed?: boolean
}

/**
 * STORE 禁用注记（T09 / ADR-16）: status.json 是运行时唯一真源, 永远经
 * `writeFileAtomic` (Rust fs 后端) 直接原子写入 .novel/status.json; 绝不经过
 * `@tauri-apps/plugin-store` 路由。
 */
const NOVEL_DIR = ".novel"
const DRAFTS_DIR = "drafts"
const STATUS_FILE = "status.json"

export function createNovelSessionId(now: Date = new Date()): string {
  return `novel-${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
}

function novelDirPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${NOVEL_DIR}`
}

export function novelSessionStatusPath(projectPath: string): string {
  return `${novelDirPath(projectPath)}/${STATUS_FILE}`
}

function draftsDirPath(projectPath: string): string {
  return `${novelDirPath(projectPath)}/${DRAFTS_DIR}`
}

/**
 * SEC-001 (odyssey): sanitize draftId (= conversationId) before interpolating into a drafts/ path.
 */
function sanitizeDraftId(draftId: string): string {
  return draftId.replace(/[^a-zA-Z0-9_-]/g, "-")
}

export function novelDraftArtifactPath(projectPath: string, draftId: string): string {
  return `${draftsDirPath(projectPath)}/${sanitizeDraftId(draftId)}.json`
}

function novelSupersededDraftArtifactPath(projectPath: string, draftId: string, timestamp: string): string {
  const safeTimestamp = timestamp.replace(/[:.]/g, "-")
  return `${draftsDirPath(projectPath)}/${sanitizeDraftId(draftId)}.superseded.${safeTimestamp}.json`
}

async function ensureNovelSessionDirs(projectPath: string): Promise<void> {
  await createDirectory(novelDirPath(projectPath))
  await createDirectory(draftsDirPath(projectPath))
}

async function writeVerifiedJson<T>(
  path: string,
  payload: T,
  label: string,
  verify: (parsed: unknown) => boolean,
): Promise<void> {
  await writeFileAtomic(path, JSON.stringify(payload, null, 2))
  await verifyJsonReadback(path, label, verify, (p) => readFile(p))
}

async function prepareDraftWrites(
  input: DeepChapterSessionInput,
  sessionId: string,
  draftStatus: NovelDraftStatus,
  checkpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  reviewResults: NovelReviewResult[],
  options: WriteDraftArtifactOptions = {},
  baseline?: DraftWriteBaseline,
): Promise<{ filePath: string; files: PendingDraftFile[] }> {
  const now = new Date().toISOString()
  const existing = baseline ? baseline.draft : await loadNovelDraftArtifact(input.projectPath, input.conversationId)
  const paths = {
    filePath: novelDraftArtifactPath(input.projectPath, input.conversationId),
    supersededPath: novelSupersededDraftArtifactPath(input.projectPath, input.conversationId, now),
  }
  return buildDraftWriteFiles(input, sessionId, draftStatus, checkpoint, reviewResults, options, existing, paths, baseline)
}

/**
 * 单次 writeFilesAtomic 批量提交（draft 工件 + status.json 同批守卫写）。
 */
async function commitDraftAndStatusBatch(
  projectPath: string,
  draftFiles: PendingDraftFile[],
  status: NovelSessionStatus,
  verifyAfterCommit = true,
  expectedStatus?: string | null,
): Promise<void> {
  await ensureNovelSessionDirs(projectPath)
  const statusPath = novelSessionStatusPath(projectPath)
  const capturedStatus = status
  const allFiles: PendingDraftFile[] = [
    ...draftFiles,
    {
      path: statusPath,
      content: JSON.stringify(capturedStatus, null, 2),
      label: "小说会话状态文件",
      verify: (parsed) => {
        const candidate = parsed as Partial<NovelSessionStatus> | null
        return candidate?.session_id === capturedStatus.session_id
          && candidate?.current_task?.conversation_id === capturedStatus.current_task.conversation_id
          && candidate?.status === capturedStatus.status
          && candidate?.draft?.draft_status === capturedStatus.draft.draft_status
      },
      expectedContent: expectedStatus,
    },
  ]
  if (!verifyAfterCommit) {
    preverifyBatchFiles(allFiles)
  }
  if (expectedStatus === undefined) {
    await writeFilesAtomic(allFiles.map((f) => [f.path, f.content] as [string, string]))
  } else {
    await writeFilesAtomic(
      allFiles.map((f) => [f.path, f.content] as [string, string]),
      allFiles.map((f) => {
        if (f.expectedContent === undefined) {
          throw new Error("Missing expected bytes for session batch")
        }
        return f.expectedContent
      }),
    )
  }
  if (!verifyAfterCommit) return
  for (const f of allFiles) {
    await verifyJsonReadback(f.path, f.label, f.verify, (p) => readFile(p))
  }
}

/**
 * ADR-31 (EPIC-000, lifecycle-twin factory extraction): single source of truth
 * for constructing a `next` NovelSessionStatus from a `base` + delta overrides.
 */
export function buildNextStatus(
  base: NovelSessionStatus,
  overrides: BuildLifecycleStatusOverrides,
): NovelSessionStatus {
  return computeNextStatusFields(base, overrides)
}

/**
 * ISS-20260709-005/027：lifecycle 孪生收敛到 buildLifecycleStatus 工厂。
 */
export const buildLifecycleStatus = buildNextStatus

export async function persistCheckpointBase(
  projectPath: string,
  sessionId: string,
  next: NovelSessionStatus,
  evidenceEntries?: string[],
): Promise<void> {
  preparePersistPayload(sessionId, next, evidenceEntries)
  await saveNovelSessionStatus(projectPath, next)
}

async function persistCheckpointBaseWithinLock(
  projectPath: string,
  sessionId: string,
  next: NovelSessionStatus,
  evidenceEntries?: string[],
  draftFiles: PendingDraftFile[] = [],
  verifyAfterCommit = true,
  expectedStatus?: string | null,
): Promise<void> {
  preparePersistPayload(sessionId, next, evidenceEntries)
  await commitDraftAndStatusBatch(projectPath, draftFiles, next, verifyAfterCommit, expectedStatus)
}

/**
 * EPIC-002 / ADR-30 / TASK-013 / Story 2.3: 追加一条结构化阶段指标到 status.json `stage_metrics`。
 */
export async function appendStageMetric(
  projectPath: string,
  entry: StageMetricEntry,
): Promise<void> {
  try {
    recordStageHeatMetric(entry)
    // ST-1: load→modify→write 收进同一把 session-status 锁。
    await updateNovelSessionStatus(projectPath, (existing) => {
      if (!existing) return null
      const metrics = Array.isArray(existing.stage_metrics) ? existing.stage_metrics : []
      const STAGE_METRICS_MAX = 1024
      const next = [...metrics, entry]
      while (next.length > STAGE_METRICS_MAX) {
        next.shift()
      }
      return buildNextStatus(existing, {
        updated_at: new Date().toISOString(),
        status: existing.status,
        stage_metrics: next,
      })
    })
  } catch (err) {
    // non-fatal — 阶段指标采集失败不阻断主链
    // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变。
    logger.warn("Novel Session", "stage metrics append failed (non-fatal)", { error: toErrorMessage(err) })
  }
}

async function writeDraftArtifact(
  input: DeepChapterSessionInput,
  sessionId: string,
  draftStatus: NovelDraftStatus,
  checkpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  reviewResults: NovelReviewResult[],
  options: WriteDraftArtifactOptions = {},
): Promise<string> {
  const now = new Date().toISOString()
  const draftId = input.conversationId
  const existing = await loadNovelDraftArtifact(input.projectPath, draftId)
  const { filePath, artifact, supersededPath, supersededArtifact } = buildDraftArtifacts(
    input,
    sessionId,
    draftStatus,
    checkpoint,
    reviewResults,
    options,
    existing,
    now,
    {
      filePath: novelDraftArtifactPath(input.projectPath, draftId),
      supersededPath: novelSupersededDraftArtifactPath(input.projectPath, draftId, now),
    },
  )
  if (supersededPath && supersededArtifact) {
    await ensureNovelSessionDirs(input.projectPath)
    await writeVerifiedJson(
      supersededPath,
      supersededArtifact,
      "superseded 草稿文件",
      (parsed) => verifySupersededDraft(parsed, draftId, filePath),
    )
  }
  await ensureNovelSessionDirs(input.projectPath)
  await writeVerifiedJson(
    filePath,
    artifact,
    "草稿文件",
    (parsed) => verifyDraftArtifact(parsed, draftId, input.conversationId, sessionId, draftStatus, artifact.content, artifact.adoption_gate),
  )
  void sessionId
  return filePath
}

async function loadDraftForWrite(projectPath: string, draftId: string): Promise<DraftWriteBaseline> {
  let raw: string
  try {
    raw = await readFile(novelDraftArtifactPath(projectPath, draftId), { exactUtf8: true })
  } catch (err) {
    if (isStatusFileMissingError(err)) return { draft: null, raw: null }
    throw err
  }
  const draft = parseNovelDraftArtifact(raw)
  if (!draft) throw new Error("Cannot overwrite an invalid draft artifact")
  return { draft, raw }
}

export async function loadNovelDraftArtifact(
  projectPath: string,
  draftId: string,
): Promise<NovelDraftArtifact | null> {
  try {
    return parseNovelDraftArtifact(await readFile(novelDraftArtifactPath(projectPath, draftId)))
  } catch (err) {
    // ISS-20260709-025 PAT-IM2: 草稿解析降级记诊断（控制流不变，仍返回 null）。
    logger.warn("Novel Session", "parse draft artifact failed, degrade to null (non-fatal)", { error: toErrorMessage(err) })
    return null
  }
}

/**
 * 显式可信复核持久化 seam（chat re-review 上游）。
 */
export async function recordManagedDraftAdoptionGate(input: {
  projectPath: string
  reviewed: NovelDraftArtifact
  chapterNumber: number
  decisionGates: DeepChapterDecisionGates
  reviewResults: NovelReviewResult[]
  finalConsistencyReviewed: boolean
}): Promise<DraftGateStatus> {
  return withSessionStatusLock(input.projectPath, async () => {
    const baseline = await loadDraftForWrite(input.projectPath, input.reviewed.conversation_id)
    const current = assertManagedDeepChapterDraft(baseline.draft, input.reviewed.conversation_id, "accept")
    const { raw, gateStatus } = await buildDraftAdoptionGateReviewUpdate({
      current,
      reviewed: input.reviewed,
      chapterNumber: input.chapterNumber,
      decisionGates: input.decisionGates,
      reviewResults: input.reviewResults,
      finalConsistencyReviewed: input.finalConsistencyReviewed,
    })
    const path = novelDraftArtifactPath(input.projectPath, current.draft_id)
    await writeFilesAtomic([[path, raw]], [baseline.raw])
    if (await readFile(path, { exactUtf8: true }) !== raw) throw new Error("Could not verify the saved draft review")
    return gateStatus
  })
}

export async function requireManagedDeepChapterDraft(
  projectPath: string,
  conversationId: string,
  mode: DraftDecisionMode,
): Promise<NovelDraftArtifact> {
  return assertManagedDeepChapterDraft(
    await loadNovelDraftArtifact(projectPath, conversationId),
    conversationId,
    mode,
  )
}

/**
 * DF-1: 战役批量验收通道的受管草稿注册点。
 */
export async function registerManagedCampaignDraft(input: {
  projectPath: string
  conversationId: string
  userRequest: string
  chapterNumber: number
  finalContent: string
  reviewResults?: NovelReviewResult[]
  decisionGates?: DeepChapterDecisionGates
  finalConsistencyReviewed?: boolean
}): Promise<string> {
  return withSessionStatusLock(input.projectPath, async () => {
    const existing = await loadNovelSessionStatus(input.projectPath)
    const sessionId = existing?.session_id ?? createNovelSessionId(new Date())
    const adoptionGate = await createManagedAdoptionGate(
      input.chapterNumber,
      input.finalContent,
      input.decisionGates,
      input.finalConsistencyReviewed ?? false,
    )
    return writeDraftArtifact(
      {
        projectPath: input.projectPath,
        conversationId: input.conversationId,
        userRequest: input.userRequest,
        chapterNumber: input.chapterNumber,
      },
      sessionId,
      "ready",
      undefined,
      input.reviewResults ?? [],
      { finalContent: input.finalContent, decisionGates: input.decisionGates, adoptionGate },
    )
  })
}

const MAX_CORRUPT_STATUS_BACKUPS = 10

async function pruneOldCorruptStatusBackups(projectPath: string): Promise<void> {
  try {
    const dir = novelDirPath(projectPath)
    const entries = await listDirectory(dir)
    const corruptFiles = entries
      .filter((e) => !e.is_dir && /^status\.corrupt-.*\.json$/.test(e.name))
      .map((e) => e.name)
      .sort()
    if (corruptFiles.length <= MAX_CORRUPT_STATUS_BACKUPS) return
    const toRemove = corruptFiles.slice(0, corruptFiles.length - MAX_CORRUPT_STATUS_BACKUPS)
    for (const name of toRemove) {
      await deleteFile(`${dir}/${name}`).catch((err) => {
        logger.warn("Novel Session", "failed to prune aged corrupt status backup", { name, error: toErrorMessage(err) })
      })
    }
  } catch (err) {
    logger.warn("Novel Session", "pruneOldCorruptStatusBackups skipped", { error: toErrorMessage(err) })
  }
}

async function preserveCorruptStatusFile(projectPath: string, raw: string): Promise<string | null> {
  const statusPath = novelSessionStatusPath(projectPath)
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const corruptPath = `${novelDirPath(projectPath)}/status.corrupt-${stamp}.json`
    await writeFileAtomic(corruptPath, raw)
    await pruneOldCorruptStatusBackups(projectPath)
    // ISS-20260709-050: 脱敏 — 只记路径，不记原文/错误对象。
    logger.error("Novel Session", "corrupted status.json detected, original preserved", { status: statusPath, preservedTo: corruptPath })
    return corruptPath
  } catch (error) {
    logger.error("Novel Session", "FAILED to preserve corrupt status.json, refuse overwrite", { status: statusPath, error: toErrorMessage(error) })
    return null
  }
}

async function loadNovelSessionStatusDetailed(
  projectPath: string,
  exactForWrite = false,
): Promise<NovelSessionStatusLoadResult> {
  let raw: string | undefined
  try {
    raw = exactForWrite
      ? await readFile(novelSessionStatusPath(projectPath), { exactUtf8: true })
      : await readFile(novelSessionStatusPath(projectPath))
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Partial<NovelSessionStatus>
    const migrated = migrateNovelSessionStatus(parsed)
    if (migrated.status === "unsupported_version") {
      logger.warn("Novel Session", "unsupported schema_version in status.json, refusing destructive overwrite", {
        status: novelSessionStatusPath(projectPath),
        foundVersion: migrated.foundVersion,
        supportedVersion: migrated.supportedVersion,
      })
      return { status: null, raw, unsupportedSchemaVersion: migrated.foundVersion }
    }
    const validated = validateLoadedStatusStructure(parsed)
    if (!validated) {
      return { status: null, corrupt: { preservedTo: await preserveCorruptStatusFile(projectPath, raw) }, raw }
    }
    return { status: validated, raw }
  } catch (err) {
    // ISS-20260709-025 PAT-IM2: 记诊断（读失败 vs 解析失败分支不变）。
    if (raw === undefined && isStatusFileMissingError(err)) {
      logger.info("Novel Session", "status.json not present yet, degrade to null", { status: novelSessionStatusPath(projectPath) })
      return { status: null, raw: null }
    }
    if (exactForWrite && raw === undefined) throw err
    logger.warn("Novel Session", "load session detailed failed, degrade to null (non-fatal)", { error: toErrorMessage(err) })
    if (raw === undefined || raw.length === 0) return { status: null, raw: raw ?? null }
    return { status: null, corrupt: { preservedTo: await preserveCorruptStatusFile(projectPath, raw) }, raw }
  }
}

export async function loadNovelSessionStatus(projectPath: string): Promise<NovelSessionStatus | null> {
  return (await loadNovelSessionStatusDetailed(projectPath)).status
}

async function loadNovelSessionStatusForWrite(
  projectPath: string,
  action: string,
): Promise<NovelSessionStatusLoadResult> {
  const loaded = await loadNovelSessionStatusDetailed(projectPath, true)
  if (loaded.unsupportedSchemaVersion !== undefined) {
    throw new Error(
      `[novel-session-status] status.json 使用不受支持的 schema_version=${loaded.unsupportedSchemaVersion}（当前仅支持 1），拒绝执行 ${action}（${novelSessionStatusPath(projectPath)}）`,
    )
  }
  if (loaded.corrupt || loaded.raw === undefined) {
    throw new Error(
      `[novel-session-status] 拒绝在损坏或不可读的 status.json 上执行 ${action}（${novelSessionStatusPath(projectPath)}）`,
    )
  }
  return loaded
}

function sessionStatusLockKey(projectPath: string): string {
  return `session-status:${normalizePath(projectPath)}`
}

/** ST-1: 复用 novel-locks 既有 FIFO 互斥的 session-status 锁包装。 */
function withSessionStatusLock<T>(projectPath: string, fn: () => Promise<T>): Promise<T> {
  return withProjectLock(sessionStatusLockKey(projectPath), fn)
}

function canUseNativeStatusCasWrite(): boolean {
  return typeof writeFilesAtomic === "function"
}

function verifyStatusShape(status: NovelSessionStatus): (parsed: unknown) => boolean {
  return (parsed) => {
    const candidate = parsed as Partial<NovelSessionStatus> | null
    return candidate?.session_id === status.session_id
      && candidate?.current_task?.conversation_id === status.current_task.conversation_id
      && candidate?.status === status.status
      && candidate?.draft?.draft_status === status.draft.draft_status
  }
}

async function writeNovelSessionStatusUnlocked(
  projectPath: string,
  status: NovelSessionStatus,
  expectedRaw?: string | null,
): Promise<void> {
  await ensureNovelSessionDirs(projectPath)
  const statusPath = novelSessionStatusPath(projectPath)
  const verifier = verifyStatusShape(status)
  if (expectedRaw !== undefined && canUseNativeStatusCasWrite()) {
    const serialized = JSON.stringify(status, null, 2)
    await writeFilesAtomic([[statusPath, serialized]], [expectedRaw])
    await verifyJsonReadback(statusPath, "小说会话状态文件", verifier, (p) => readFile(p))
    return
  }
  await writeVerifiedJson(statusPath, status, "小说会话状态文件", verifier)
}

async function withStatusCasRetry<T>(
  projectPath: string,
  action: "save" | "update",
  runAttempt: (loaded: NovelSessionStatusLoadResult, attempt: number) => Promise<T>,
): Promise<T> {
  return withSessionStatusLock(projectPath, async () => {
    for (let attempt = 0; attempt <= MAX_STATUS_CAS_RETRIES; attempt += 1) {
      const loaded = await loadNovelSessionStatusForWrite(projectPath, action)
      try {
        return await runAttempt(loaded, attempt)
      } catch (err) {
        if (!isStatusCasConflictError(err) || attempt >= MAX_STATUS_CAS_RETRIES) {
          if (isStatusCasConflictError(err)) {
            throw new Error(
              `STATUS_CAS_CONFLICT_EXHAUSTED: .novel/status.json ${action === "save" ? "保存" : "并发写入"} CAS 重试 ${MAX_STATUS_CAS_RETRIES} 次后仍冲突（${novelSessionStatusPath(projectPath)}）: ${toErrorMessage(err)}`,
            )
          }
          throw err
        }
        await new Promise((resolve) => setTimeout(resolve, computeStatusCasRetryDelayMs(attempt)))
      }
    }
    throw new Error(`STATUS_CAS_CONFLICT_EXHAUSTED: ${novelSessionStatusPath(projectPath)}`)
  })
}

export async function saveNovelSessionStatus(
  projectPath: string,
  status: NovelSessionStatus,
): Promise<void> {
  await withStatusCasRetry(projectPath, "save", async (loaded, attempt) => {
    const toWrite = attempt > 0 && loaded.status
      ? mergeConcurrentStatusUpdates(null, status, loaded.status)
      : status
    await writeNovelSessionStatusUnlocked(projectPath, toWrite, loaded.raw ?? null)
  })
}

export async function updateNovelSessionStatus(
  projectPath: string,
  mutator: NovelSessionStatusMutator,
): Promise<NovelSessionStatus | null> {
  return withStatusCasRetry(projectPath, "update", async (loaded) => {
    const next = await mutator(loaded.status)
    if (!next) return null
    await writeNovelSessionStatusUnlocked(projectPath, next, loaded.raw ?? null)
    return next
  })
}

/**
 * 多 Subagent 快照写盘原子合流入口：在会话锁 + 字节级 CAS 重试环内，
 * 将基于 `baseStatus` 产出的 `localStatus` 与磁盘最新真源三方合流落盘。
 */
export async function mergeNovelSessionStatusAtomically(
  projectPath: string,
  baseStatus: NovelSessionStatus | null,
  localStatus: NovelSessionStatus,
): Promise<NovelSessionStatus> {
  const merged = await updateNovelSessionStatus(projectPath, (latest) => {
    if (!latest) return localStatus
    return mergeConcurrentStatusUpdates(baseStatus, localStatus, latest)
  })
  return merged ?? localStatus
}

async function runWithStatusCasRetryLoop<T>(projectPath: string, actionLabel: string, task: () => Promise<T>): Promise<T> {
  return withSessionStatusLock(projectPath, () =>
    runWithCasConflictRetry(novelSessionStatusPath(projectPath), actionLabel, task, toErrorMessage),
  )
}

export async function startDeepChapterSession(input: DeepChapterSessionInput): Promise<NovelSessionStatus> {
  // resumeCheckpoint 涉及 [draft, status] 两文件 R4 原子事务，发生外部竞写时必须 fail-closed 拒写。
  if (input.resumeCheckpoint) {
    return withSessionStatusLock(input.projectPath, () => startDeepChapterSessionWithinLock(input))
  }
  return runWithStatusCasRetryLoop(input.projectPath, "启动深章会话", () => startDeepChapterSessionWithinLock(input))
}

async function startDeepChapterSessionWithinLock(input: DeepChapterSessionInput): Promise<NovelSessionStatus> {
  const now = new Date().toISOString()
  const loaded = await loadNovelSessionStatusDetailed(input.projectPath, true)
  if (loaded.unsupportedSchemaVersion !== undefined) {
    throw new Error(`[novel-session-status] status.json 使用不受支持的 schema_version=${loaded.unsupportedSchemaVersion}，拒绝启动新会话覆盖（${novelSessionStatusPath(input.projectPath)}）`)
  }
  if (loaded.corrupt && loaded.corrupt.preservedTo === null) {
    throw new Error(`[novel-session-status] 拒绝覆盖未保全的损坏 status.json（${novelSessionStatusPath(input.projectPath)}）：preservation failed`)
  }
  const existing = loaded.status
  const sessionId = canReuseExistingSession(existing, input) ? existing.session_id : createNovelSessionId(new Date(now))
  const createdAt = canReuseExistingSession(existing, input) ? existing.created_at : now
  const draftPath = novelDraftArtifactPath(input.projectPath, input.conversationId)
  const next = createBaseStatus(input, sessionId, createdAt, draftPath, existing)
  next.updated_at = now
  next.active_step_index = stageToActiveStepIndex(input.resumeCheckpoint?.stage ?? "started")
  next.current_task.checkpoint_stage = input.resumeCheckpoint?.stage ?? "started"
  next.draft.checkpoint_stage = input.resumeCheckpoint?.stage
  next.resume_checkpoint = input.resumeCheckpoint
  if (input.resumeCheckpoint) {
    if (loaded.raw === undefined) throw new Error("Missing expected bytes for resumed session")
    const baseline = await loadDraftForWrite(input.projectPath, input.conversationId)
    const prepared = await prepareDraftWrites(
      input, sessionId, "pending", input.resumeCheckpoint,
      input.resumeCheckpoint.reviewResults ?? [], { decisionGates: input.resumeCheckpoint.decisionGates }, baseline,
    )
    next.draft.file_path = prepared.filePath
    next.decision_gates = cloneDecisionGates(input.resumeCheckpoint.decisionGates)
    next.evidence_refs = mergeEvidenceRefs(prepared.filePath)
    await persistCheckpointBaseWithinLock(input.projectPath, sessionId, next, undefined, prepared.files, false, loaded.raw)
    return next
  }
  await writeNovelSessionStatusUnlocked(input.projectPath, next, loaded.raw)
  return next
}

export async function persistDeepChapterCheckpoint(input: PersistDeepChapterCheckpointInput): Promise<NovelSessionStatus> {
  return runWithStatusCasRetryLoop(input.projectPath, "保存深章检查点", () => persistDeepChapterCheckpointWithinLock(input))
}

async function persistDeepChapterCheckpointWithinLock(input: PersistDeepChapterCheckpointInput): Promise<NovelSessionStatus> {
  const loaded = await loadNovelSessionStatusForWrite(input.projectPath, "persist checkpoint")
  const existing = loaded.status
  const now = new Date().toISOString()
  const base = isSameSessionBase(existing, input.sessionId)
    ? existing
    : createBaseStatus(input, input.sessionId, now, novelDraftArtifactPath(input.projectPath, input.conversationId), existing)
  const baseline = await loadDraftForWrite(input.projectPath, input.conversationId)
  const prepared = await prepareDraftWrites(
    input, input.sessionId, "pending", input.checkpoint,
    input.checkpoint.reviewResults ?? [], { decisionGates: input.checkpoint.decisionGates }, baseline,
  )
  const next = buildLifecycleStatus(base, buildCheckpointOverrides(input, prepared.filePath, base, now))
  await persistCheckpointBaseWithinLock(input.projectPath, input.sessionId, next, undefined, prepared.files, true, loaded.raw)
  return next
}

export async function completeDeepChapterSession(
  input: CompleteDeepChapterSessionInput,
): Promise<NovelSessionStatus> {
  return withSessionStatusLock(input.projectPath, () => completeDeepChapterSessionWithinLock(input))
}

async function completeDeepChapterSessionWithinLock(
  input: CompleteDeepChapterSessionInput,
): Promise<NovelSessionStatus> {
  const loaded = await loadNovelSessionStatusForWrite(input.projectPath, "complete session")
  const existing = loaded.status
  const now = new Date().toISOString()
  const base = isSameSessionBase(existing, input.sessionId)
    ? existing
    : createBaseStatus(
      input,
      input.sessionId,
      now,
      novelDraftArtifactPath(input.projectPath, input.conversationId),
      existing,
    )
  const adoptionGate = await createManagedAdoptionGate(
    input.checkpoint?.chapterNumber ?? input.chapterNumber,
    input.finalContent,
    input.decisionGates,
    input.finalConsistencyReviewed ?? false,
  )
  const baseline = await loadDraftForWrite(input.projectPath, input.conversationId)
  const prepared = await prepareDraftWrites(
    input,
    input.sessionId,
    "ready",
    input.checkpoint,
    input.reviewResults ?? [],
    {
      finalContent: input.finalContent,
      decisionGates: input.decisionGates ?? input.checkpoint?.decisionGates ?? base.decision_gates,
      adoptionGate,
      contextUsage: input.contextUsage,
    },
    baseline,
  )
  const next = buildLifecycleStatus(base, buildCompletedOverrides(input, prepared.filePath, base, now))
  await persistCheckpointBaseWithinLock(input.projectPath, input.sessionId, next, undefined, prepared.files, true, loaded.raw)
  return next
}

export async function pauseDeepChapterSession(
  input: PauseDeepChapterSessionInput,
): Promise<NovelSessionStatus> {
  return withSessionStatusLock(input.projectPath, () => pauseDeepChapterSessionWithinLock(input))
}

async function pauseDeepChapterSessionWithinLock(
  input: PauseDeepChapterSessionInput,
): Promise<NovelSessionStatus> {
  return pauseOrBlockDeepChapterSessionWithinLock("paused", input)
}

export async function markSessionInterrupted(projectPath: string): Promise<NovelSessionStatus | null> {
  return withSessionStatusLock(projectPath, () => markSessionInterruptedWithinLock(projectPath))
}

async function markSessionInterruptedWithinLock(
  projectPath: string,
): Promise<NovelSessionStatus | null> {
  const loaded = await loadNovelSessionStatusDetailed(projectPath, true)
  if (loaded.corrupt || loaded.unsupportedSchemaVersion !== undefined || !loaded.status || loaded.raw === undefined) return null
  const existing = loaded.status
  if (existing.status !== "running" && existing.status !== "paused") return existing
  const now = new Date().toISOString()
  const next = buildLifecycleStatus(existing, {
    updated_at: now,
    status: "interrupted",
    current_task: {
      ...existing.current_task,
      status: "interrupted",
    },
  })
  await persistCheckpointBaseWithinLock(projectPath, existing.session_id, next, undefined, [], true, loaded.raw)
  return next
}

export async function blockDeepChapterSession(
  input: PauseDeepChapterSessionInput,
): Promise<NovelSessionStatus> {
  return withSessionStatusLock(input.projectPath, () => blockDeepChapterSessionWithinLock(input))
}

async function blockDeepChapterSessionWithinLock(
  input: PauseDeepChapterSessionInput,
): Promise<NovelSessionStatus> {
  return pauseOrBlockDeepChapterSessionWithinLock("blocked", input)
}

async function pauseOrBlockDeepChapterSessionWithinLock(
  lifecycleStatus: "paused" | "blocked",
  input: PauseDeepChapterSessionInput,
): Promise<NovelSessionStatus> {
  const loaded = await loadNovelSessionStatusForWrite(input.projectPath, `${lifecycleStatus} session`)
  const existing = loaded.status
  const now = new Date().toISOString()
  const base = isSameSessionBase(existing, input.sessionId)
    ? existing
    : createBaseStatus(
      input,
      input.sessionId,
      now,
      novelDraftArtifactPath(input.projectPath, input.conversationId),
      existing,
    )
  let draftPath = base.draft.file_path
  let draftFiles: PendingDraftFile[] = []
  if (input.checkpoint) {
    const baseline = await loadDraftForWrite(input.projectPath, input.conversationId)
    const prepared = await prepareDraftWrites(
      input,
      input.sessionId,
      "pending",
      input.checkpoint,
      input.checkpoint.reviewResults ?? [],
      { decisionGates: input.checkpoint.decisionGates ?? base.decision_gates },
      baseline,
    )
    draftPath = prepared.filePath
    draftFiles = prepared.files
  }
  const next = buildLifecycleStatus(base, buildPausedOrBlockedOverrides(lifecycleStatus, input, draftPath, base, now))
  await persistCheckpointBaseWithinLock(input.projectPath, input.sessionId, next, undefined, draftFiles, true, loaded.raw)
  return next
}

function resolveDecisionBaseStatus(
  existing: NovelSessionStatus | null,
  input: DraftDecisionInput,
  sessionId: string,
  now: string,
): NovelSessionStatus {
  if (existing && existing.session_id === sessionId) return existing
  return createBaseStatus(
    input,
    sessionId,
    now,
    novelDraftArtifactPath(input.projectPath, input.conversationId),
    existing,
  )
}

export async function acceptDeepChapterDraft(
  input: AcceptDeepChapterDraftInput,
): Promise<NovelSessionStatus> {
  return withSessionStatusLock(input.projectPath, () => acceptDeepChapterDraftWithinLock(input))
}

async function acceptDeepChapterDraftWithinLock(
  input: AcceptDeepChapterDraftInput,
): Promise<NovelSessionStatus> {
  const loaded = await loadNovelSessionStatusDetailed(input.projectPath, true)
  if (loaded.unsupportedSchemaVersion !== undefined) {
    throw new Error(`Cannot accept with unsupported session status schema_version=${loaded.unsupportedSchemaVersion}`)
  }
  if (loaded.corrupt || loaded.raw === undefined) {
    throw new Error("Cannot accept with an unreadable session status")
  }
  const existing = loaded.status
  const baseline = await loadDraftForWrite(input.projectPath, input.conversationId)
  const draft = assertManagedDeepChapterDraft(baseline.draft, input.conversationId, "accept")
  const chapterNumber = await validateManagedAcceptPreconditions(input, draft)
  const now = new Date().toISOString()
  // assertManagedDeepChapterDraft 已保证 draft.session_id 非空
  const sessionId: string = input.sessionId || (draft.session_id as string)
  const decisionInput = {
    ...input,
    sessionId,
  }
  const base = resolveDecisionBaseStatus(existing, decisionInput, sessionId, now)
  const baseCheckpoint = base.current_task.conversation_id === draft.conversation_id ? base.resume_checkpoint : undefined
  const checkpoint = draft.checkpoint
    ?? (baseCheckpoint?.chapterNumber === undefined || baseCheckpoint.chapterNumber === chapterNumber ? baseCheckpoint : undefined)
    ?? input.resumeCheckpoint
  const reviewResults = draft?.review_results ?? checkpoint?.reviewResults ?? []
  const decisionGates = draft?.decision_gates ?? checkpoint?.decisionGates ?? base.decision_gates
  const prepared = await prepareDraftWrites(
    {
      ...input,
      chapterNumber,
      resumeCheckpoint: checkpoint,
    },
    base.session_id,
    "accepted",
    checkpoint,
    reviewResults,
    {
      finalContent: draft?.content,
      acceptedAt: now,
      formalChapterPath: input.formalChapterPath,
      decisionGates,
      adoptionGate: draft.adoption_gate,
    },
    baseline,
  )
  const draftPath = prepared.filePath
  const next = buildLifecycleStatus(
    base,
    buildAcceptOverrides(base, input, draft, chapterNumber, checkpoint, draftPath, decisionGates, now),
  )
  const withChaseDebt: NovelSessionStatus = {
    ...next,
    chase_debt: resolveAcceptedChaseDebt(next, chapterNumber, draft.content, now),
  }
  const rollback = await input.writeVerifiedChapter()
  try {
    await persistCheckpointBaseWithinLock(input.projectPath, base.session_id, withChaseDebt, undefined, prepared.files, false, loaded.raw)
  } catch (error) {
    try {
      await rollback()
    } catch (rollbackError) {
      throw new Error(`Failed to roll back formal chapter write: ${toErrorMessage(rollbackError)}; original error: ${toErrorMessage(error)}`)
    }
    throw error
  }
  return withChaseDebt
}

export async function rejectDeepChapterDraft(
  input: DraftDecisionInput,
): Promise<NovelSessionStatus> {
  return withSessionStatusLock(input.projectPath, () => rejectDeepChapterDraftWithinLock(input))
}

async function rejectDeepChapterDraftWithinLock(
  input: DraftDecisionInput,
): Promise<NovelSessionStatus> {
  const loaded = await loadNovelSessionStatusForWrite(input.projectPath, "reject draft")
  const existing = loaded.status
  const baseline = await loadDraftForWrite(input.projectPath, input.conversationId)
  const draft = assertManagedDeepChapterDraft(baseline.draft, input.conversationId, "reject")
  const now = new Date().toISOString()
  // assertManagedDeepChapterDraft 已保证 draft.session_id 非空
  const sessionId: string = input.sessionId || (draft.session_id as string)
  const decisionInput = {
    ...input,
    sessionId,
  }
  const base = resolveDecisionBaseStatus(existing, decisionInput, sessionId, now)
  const checkpoint = draft?.checkpoint ?? base.resume_checkpoint ?? input.resumeCheckpoint
  const chapterNumber = draft?.chapter_number ?? checkpoint?.chapterNumber ?? base.current_task.chapter_number ?? input.chapterNumber
  const reviewResults = draft?.review_results ?? checkpoint?.reviewResults ?? []
  const decisionGates = draft?.decision_gates ?? checkpoint?.decisionGates ?? base.decision_gates
  const prepared = await prepareDraftWrites(
    {
      ...input,
      chapterNumber,
    },
    base.session_id,
    "rejected",
    checkpoint,
    reviewResults,
    {
      finalContent: draft?.content,
      rejectedAt: now,
      decisionGates,
    },
    baseline,
  )
  const draftPath = prepared.filePath
  const next = buildLifecycleStatus(
    base,
    buildRejectOverrides(base, input, checkpoint, chapterNumber, draftPath, decisionGates, now),
  )
  await persistCheckpointBaseWithinLock(input.projectPath, base.session_id, next, undefined, prepared.files, true, loaded.raw)
  return next
}

// Finding-rewrite draft helpers (RPC-2 / TASK-007 — 锁内原子读写 + 状态转移防并发覆盖)
export async function writeFindingRewriteDraft(
  projectPath: string,
  sessionId: string,
  input: FindingRewriteDraftInput,
): Promise<void> {
  const path = novelDraftArtifactPath(projectPath, `finding-rewrite-${sessionId}`)
  await withProjectLock(`finding-rewrite:${path}`, async () => {
    await createDirectory(path.replace(/[^/]+$/, ""))
    const now = new Date().toISOString()
    const draft = {
      draft_id: `finding-rewrite-${sessionId}`,
      chapter_id: input.chapterId,
      original_text: input.originalText,
      replacement_text: input.replacementText,
      finding_id: input.findingId,
      draft_status: "pending" as const,
      created_at: now,
      updated_at: now,
    }
    await writeFileAtomic(path, JSON.stringify(draft, null, 2))
  })
}

async function updateFindingRewriteDraftStatus(
  projectPath: string,
  sessionId: string,
  nextStatus: "accepted" | "rejected",
): Promise<void> {
  const path = novelDraftArtifactPath(projectPath, `finding-rewrite-${sessionId}`)
  await withProjectLock(`finding-rewrite:${path}`, async () => {
    const raw = await readFile(path)
    const draft = JSON.parse(raw) as { draft_status: NovelDraftStatus; updated_at: string; [key: string]: unknown }
    if (draft.draft_status === nextStatus) return
    if (draft.draft_status !== "pending") {
      throw new Error(`Finding rewrite draft status conflict: ${draft.draft_status} -> ${nextStatus}`)
    }
    draft.draft_status = nextStatus
    draft.updated_at = new Date().toISOString()
    await writeFileAtomic(path, JSON.stringify(draft, null, 2))
  })
}

export async function acceptFindingRewriteDraft(projectPath: string, sessionId: string): Promise<void> {
  await updateFindingRewriteDraftStatus(projectPath, sessionId, "accepted")
}

export async function rejectFindingRewriteDraft(projectPath: string, sessionId: string): Promise<void> {
  await updateFindingRewriteDraftStatus(projectPath, sessionId, "rejected")
}

// status.json 真源跨进程监听
export async function subscribeStatusJson(
  projectPath: string,
  onStatus: (status: NovelSessionStatus | null) => void | Promise<void>,
): Promise<() => void> {
  if (!isTauri()) return () => {}
  const expectedProjectKey = normalizePath(projectPath).toLowerCase()
  let requestSeq = 0
  let latestAppliedSeq = 0
  let applyChain: Promise<void> = Promise.resolve()
  return listen<{ projectId?: string } | undefined>("novel-status-changed", (event) => {
    const payloadProjectId = event?.payload?.projectId
    if (payloadProjectId && normalizePath(payloadProjectId).toLowerCase() !== expectedProjectKey) return
    const seq = ++requestSeq
    void loadNovelSessionStatus(projectPath)
      .then((status) => {
        applyChain = applyChain.then(async () => {
          if (seq < latestAppliedSeq) return
          latestAppliedSeq = seq
          await onStatus(status)
        }).catch((err) => {
          logger.warn("Novel Session", "status.json watcher onStatus failed (non-fatal)", { error: toErrorMessage(err) })
        })
      })
      .catch((err) => {
        logger.warn("Novel Session", "status.json watcher reload failed (non-fatal)", { error: toErrorMessage(err) })
      })
  })
}

// 外部草稿（.qm-drafts/）↔ .novel/status.json 唯一真源桥接（委托）

const externalStatusDeps = {
  createSessionId: createNovelSessionId,
  draftArtifactPath: novelDraftArtifactPath,
}

export async function syncExternalDraftToSessionStatus(
  input: SyncExternalDraftStatusInput,
): Promise<NovelSessionStatus | null> {
  return syncExternalDraftToSessionStatusWithUpdater(input, updateNovelSessionStatus, externalStatusDeps)
}

export async function markExternalDraftAcceptedInStatus(
  input: MarkExternalDraftAcceptedInput,
): Promise<NovelSessionStatus | null> {
  return markExternalDraftAcceptedInStatusWithUpdater(input, updateNovelSessionStatus, externalStatusDeps)
}

export async function reconcileArchivedDraftsInStatus(
  input: ReconcileArchivedDraftsStatusInput,
): Promise<NovelSessionStatus | null> {
  return reconcileArchivedDraftsInStatusWithUpdater(input, updateNovelSessionStatus)
}

export async function setCanonMigrationMode(
  projectPath: string,
  mode: CanonMigrationMode,
  options?: { onlyIfUnset?: boolean; createIfMissing?: boolean; now?: string },
): Promise<NovelSessionStatus | null> {
  return setCanonMigrationModeWithUpdater(projectPath, mode, updateNovelSessionStatus, externalStatusDeps, options)
}

export async function recordArcSettlement(
  input: RecordArcSettlementInput,
): Promise<NovelSessionStatus | null> {
  return recordArcSettlementWithUpdater(input, updateNovelSessionStatus, externalStatusDeps)
}
export function grantExternalDraftFuseExtension(projectPath: string, targetKey: string, deltaRounds = 5, nowIso?: string) {
  return grantExternalDraftFuseExtensionWithUpdater(projectPath, targetKey, deltaRounds, updateNovelSessionStatus, externalStatusDeps, nowIso)
}
