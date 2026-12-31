import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import type { EmbeddingConfig, LlmConfig, NovelConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { isRequestCancelledError } from "@/lib/llm-client"
import { logger, toErrorMessage } from "@/lib/utils"
import { canonicalizeSnapshotCharacters, writeSnapshotToWiki } from "../graph-adapter"
export {
  snapshotFilePrefix,
  snapshotHistoryDir,
  snapshotHistoryFileName,
  snapshotJsonPath,
  snapshotMarkdownPath,
  snapshotSourceFileNameCandidates,
  snapshotToMarkdown,
  hasSnapshotSourceReference,
  isOnlyCurrentChapterSource,
} from "../memory/snapshot-paths"
import {
  archiveSnapshotJson,
  backupSnapshotBeforeOverwrite,
  listSnapshots,
  readSnapshotForReplacement,
  saveSnapshot,
  withSnapshotWriteLock,
} from "./chapter-ingest-snapshot-io"
import { assertUniqueFinalChapterSource } from "../memory/snapshot-scanner"
export {
  backupSnapshotBeforeOverwrite,
  cleanupDeletedChapterResidualEntities,
  isNotFoundError,
  listSnapshots,
  loadSnapshot,
  pruneSnapshotHistory,
  saveChapterIngestOutput,
} from "./chapter-ingest-snapshot-io"
import {
  loadValidMemorySnapshots,
  materializeNextCurrentSnapshot,
  readCurrentSnapshot,
} from "./chapter-ingest-history"
export {
  listSnapshotHistory,
  saveEditedSnapshot,
  type SnapshotHistoryEntry,
} from "./chapter-ingest-history"
import {
  cleanupSupersededEntityFiles,
  preserveManualCharacterOverlay,
  preserveManualEmotionalArcOverlay,
  preserveManualForeshadowingOverlay,
  preserveManualResourceLedgerOverlay,
  preserveManualSubplotOverlay,
  preserveManualTimelineOverlay,
  rebuildRegistryProjections,
  registryAliasMaps,
  storeEntry,
  syncFoldProjectionIds,
  writeStructuredMemoryDocuments,
  type ProjectionSelfHealResult,
} from "./chapter-ingest-fold-registry"
import {
  applySnapshotToTimelineFile,
  createEmptyTimelineFile,
  loadTimeline,
  saveTimelineFromProjection,
} from "../planning/timeline"
export {
  cleanupSupersededEntityFiles,
  rebuildDerivedMemoryFromSnapshots,
  rebuildRegistryProjections,
  replayFailedProjectionsFromLedger,
  selfHealFailedProjections,
  type ProjectionSelfHealResult,
} from "./chapter-ingest-fold-registry"
export {
  autoRepairTruthFoldDrift,
  computeTruthFoldDrift,
  emitTruthFoldDriftAlarm,
  sampleTruthFoldDrift,
  type DriftAutoRepairResult,
  type TruthFoldDrift,
} from "./chapter-ingest-drift"
import {
  extractJsonObjectFromModelText,
  extractSnapshotWithLLM,
  normalizeOutlineIngestError,
} from "./chapter-ingest-extraction"
export {
  deleteChapterSnapshots,
  extractFirstBalancedJsonObject,
  extractJsonObjectFromModelText,
  extractSnapshotWithLLM,
  normalizeOutlineIngestError,
  restoreSnapshotHistory,
  type DeleteChapterSnapshotsOptions,
} from "./chapter-ingest-extraction"
import { resolveIngestTarget } from "./chapter-ingest-ingest-guards"
import {
  commitIngestSnapshot,
  type CommitIngestSnapshotResult,
} from "./chapter-ingest-commit"
import { runIngestProjections, type RunIngestProjectionsResult } from "./chapter-ingest-projections"
import { resolveNovelModel } from "../tools/model-resolver"
export { buildSnapshotMemorySyncPreview } from "../memory/snapshot-preview"
export {
  backupCommunitySummariesLastGood,
  restoreCommunitySummariesLastGood,
} from "../memory/community-summary-recovery"
import { emptyCognitionState, mergeCognitionFromSnapshot, loadCognitionState, saveCognitionState } from "../character/character-cognition"
import { createEmptyCharacterStateStore, loadCharacterStates, saveCharacterStates } from "../character/character-state"
import { createEmptyForeshadowingStore, loadForeshadowingTracker, saveForeshadowingTracker } from "../planning/foreshadowing-tracker"
import { createEmptyEmotionalArcStore, loadEmotionalArcs, saveEmotionalArcs } from "../planning/emotional-arcs"
import { createEmptySubplotBoardStore, loadSubplotBoard, saveSubplotBoard } from "../planning/subplot-board"
import { createEmptyResourceLedgerStore, loadResourceLedger, saveResourceLedger } from "../memory/resource-ledger"
import { loadEncounterMatrix, saveEncounterMatrix, appendMeetingEdge, foldMeetingEdges, createEmptyEncounterMatrixStore, pruneEncounterMatrix } from "../character/encounter-matrix"
import { DOMAIN_SLICE_SPECS } from "../domain-store-containers"
import { loadChapterSummaries, saveChapterSummaries, upsertChapterSummary, foldChapterSummary, createEmptyChapterSummariesStore } from "./chapter-summaries"
import { loadParticleLedger, saveParticleLedger, appendParticleEntry, foldParticleEntries, createEmptyParticleLedgerStore } from "../memory/particle-ledger"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { createChapterPipeline } from "./chapter-pipeline"
import { clearGraphCache } from "@/lib/graph-relevance"
import { clearTemporalFactsCache } from "../context/context-engine"
import { sliceChapterForReview } from "./chapter-window"
import {
  appendProjectionAuditEntry,
  type ProjectionAuditEntry,
  emptyLedger,
  recordProjectionStatus,
  registerProjections,
  PROJECTION_REGISTRY,
  type ProjectionRegistryEntry,
  type ProjectionStatusLedger,
  withProjectionStoreWriteLock,
} from "../projection-status-ledger"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { defaultCanonDualWriteDeps } from "../canon/canon-dual-write"
import {
  recordIngestSourceReceipt,
  computeSourceReceiptHash,
  propagateCanonSourceTaint,
  bindChapterSourceReceipt,
  isChapterSourceTainted,
  loadSourceTaintLedger,
  saveSourceTaintLedger,
} from "../memory/source-taint-tracker"
export {
  computeSourceReceiptHash,
  propagateCanonSourceTaint,
  bindChapterSourceReceipt,
  isChapterSourceTainted,
  loadSourceTaintLedger,
  saveSourceTaintLedger,
}
import {
  extractTimelineModeFromFrontmatter,
  normalizeChapterSnapshot,
} from "./chapter-snapshot-normalize"
import type {
  BuildCanonDualWriteOpsOptions,
  ChapterSnapshot,
  CharacterDetail,
  EventDetail,
  IngestChapterOptions,
  IngestFailReason,
  IngestProjectionError,
  IngestProjectionReceipt,
  IngestResult,
  ItemDetail,
  LocationDetail,
  ModalityFact,
  OrganizationDetail,
  PreparedChapterIngest,
  SnapshotParticleUpdate,
  SyncProjectionFailureDetail,
  SyncSnapshotToMemoryResult,
  ValidationWarning,
} from "./chapter-ingest-types"
export type {
  BuildCanonDualWriteOpsOptions,
  ChapterSnapshot,
  CharacterDetail,
  EventDetail,
  IngestChapterOptions,
  IngestFailReason,
  IngestProjectionError,
  IngestProjectionReceipt,
  IngestResult,
  ItemDetail,
  LocationDetail,
  ModalityFact,
  OrganizationDetail,
  PreparedChapterIngest,
  SnapshotParticleUpdate,
  SyncProjectionFailureDetail,
  SyncSnapshotToMemoryResult,
  ValidationWarning,
}
export {
  collectSnapshotKnownBy,
  extractFrontmatterNumber,
  extractFrontmatterString,
  findMatchingPriorEdgeIds,
  isCanonDualWriteEligible,
  parseCanonFactTriple,
  parseFactsSubject,
} from "./chapter-ingest-utils"
import {
  buildCanonDualWriteOps,
  maybeReadBackCanonEvidenceCount,
  readBackChapterCanonEvidence,
  runCanonDualWriteHook,
  runCanonDualWriteHookOutcome,
} from "./chapter-ingest-canon-dual-write"
export {
  buildCanonDualWriteOps,
  readBackChapterCanonEvidence,
  runCanonDualWriteHook,
  runCanonDualWriteHookOutcome,
}
import {
  bindIngestSource,
  buildOutlineExtractionPrompts,
  buildSyncProjectionReceipt,
  drainPromotionRetryQueue,
  exportStructuredMemoryToWiki,
  prepareChapterIngest,
  reconcileSyncDriftSuspected,
  replayCanonPendingQueue,
  runEntryProjectionSelfHeal,
  saveProjectionLedgerWithSingleRetry,
  streamOutlineSnapshotJson,
} from "./chapter-ingest-helpers"
export {
  exportStructuredMemoryToWiki,
  prepareChapterIngest,
  saveProjectionLedgerWithSingleRetry,
}
import {
  applyCharacterStateChangesToStore,
  applyForeshadowingChangesToStore,
  applyEmotionalArcsToStore,
  applyResourceLedgerToStore,
  applySubplotChangesToStore,
} from "./chapter-ingest-store-apply"
export {
  applyCharacterStateChangesToStore,
  applyForeshadowingChangesToStore,
  applyEmotionalArcsToStore,
  applyResourceLedgerToStore,
  applySubplotChangesToStore,
} from "./chapter-ingest-store-apply"

/**
 * P1-IMP-12：rebuild 重嵌契约常量（LightRAG chunk_schema 单真源模式）。
 * 向量重建的唯一源文本来自 snapshot.summary——非原始正文。
 */
export const REBUILD_REEMBED_SOURCE = "snapshot.summary" as const

export function ingestChapter(
  projectPath: string,
  chapterPath: string,
  _reviewModel?: string,
  signal?: AbortSignal,
  options: IngestChapterOptions = {},
): Promise<IngestResult> {
  return ingestChapterInternal(projectPath, chapterPath, signal, options)
}

export function commitPreparedChapterIngest(
  projectPath: string,
  prepared: PreparedChapterIngest,
  beforeFormalEffects?: () => Promise<void>,
  signal?: AbortSignal,
): Promise<IngestResult> {
  return ingestChapterInternal(projectPath, prepared.source.readPath, signal, {
    canonDualWriteDeps: defaultCanonDualWriteDeps(),
    requireUniqueFinalChapter: true,
  }, prepared, beforeFormalEffects)
}

async function extractValidatedSnapshot(params: {
  pp: string
  chapterNumber: number
  body: string
  runtimeLlmConfig: LlmConfig
  novelConfig: NovelConfig
  signal: AbortSignal | undefined
  prepared?: PreparedChapterIngest
}): Promise<{ ok: true; snapshot: ChapterSnapshot } | { ok: false; result: IngestResult }> {
  const { pp, chapterNumber, body, runtimeLlmConfig, novelConfig, signal, prepared } = params
  let extractedSnapshot = prepared?.snapshot
  if (!prepared) {
    try {
      extractedSnapshot = await extractSnapshotWithLLM(chapterNumber, body, runtimeLlmConfig, signal, {
        projectPath: pp,
        novelConfig,
      }) ?? undefined
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && isRequestCancelledError(err))) {
        return { ok: false, result: { snapshot: null, failReason: "cancelled" as IngestFailReason } }
      }
      throw err
    }
  }
  const snapshot = extractedSnapshot ? canonicalizeSnapshotCharacters(extractedSnapshot) : null
  if (!snapshot) {
    return { ok: false, result: { snapshot: null, failReason: "extract_failed" as IngestFailReason } }
  }
  return { ok: true, snapshot }
}

async function ingestChapterInternal(
  projectPath: string,
  chapterPath: string,
  signal: AbortSignal | undefined,
  options: IngestChapterOptions = {},
  prepared?: PreparedChapterIngest,
  beforeFormalEffects?: () => Promise<void>,
): Promise<IngestResult> {
  const target = await resolveIngestTarget(projectPath, chapterPath, options, {
    requireExtractionModel: !prepared,
    expectedContentSha256: prepared?.source.contentSha256,
  })
  if (!target.ok) return target.result
  const { pp, runtimeLlmConfig, llmConfig, novelConfig, chapterNumber, body, content, fm } = target

  const sourceRead = await bindIngestSource(chapterPath, { chapterNumber, body, content })
  if (
    prepared &&
    (prepared.source.chapterNumber !== chapterNumber ||
      prepared.snapshot.chapterNumber !== chapterNumber ||
      prepared.source.bodySha256 !== sourceRead.bodySha256 ||
      prepared.source.contentSha256 !== sourceRead.contentSha256)
  ) {
    return { snapshot: null, failReason: "source_changed" as IngestFailReason }
  }

  const verifySourceIdentity = options.requireUniqueFinalChapter
    ? () => assertUniqueFinalChapterSource(pp, chapterPath, chapterNumber)
    : undefined
  await verifySourceIdentity?.()
  await beforeFormalEffects?.()

  await replayCanonPendingQueue(options.canonDualWriteDeps, pp)
  const entrySelfHeal = await runEntryProjectionSelfHeal(pp, options.now)
  if (signal?.aborted) return { snapshot: null, failReason: "cancelled" }

  const extracted = await extractValidatedSnapshot({
    pp, chapterNumber, body, runtimeLlmConfig, novelConfig, signal, prepared,
  })
  if (!extracted.ok) return extracted.result
  // #208.2：入库前自动从章节 frontmatter 兜底提取并持久化 timelineMode，防止历史重放与全量重建穿透主线头态保护。
  const fmTimelineMode = extractTimelineModeFromFrontmatter(fm as Record<string, unknown>)
  const snapshot: ChapterSnapshot =
    !extracted.snapshot.timelineMode && fmTimelineMode
      ? { ...extracted.snapshot, timelineMode: fmTimelineMode }
      : extracted.snapshot

  let reservedPendingChapters: ProjectionStatusLedger["chapters"] | undefined
  const embCfg = options.embeddingConfig ?? getWikiStorePort().getState()?.embeddingConfig
  const commitResult: CommitIngestSnapshotResult = await commitIngestSnapshot({
    pp,
    snapshot,
    fm: fm as Record<string, unknown>,
    canonDualWriteDeps: options.canonDualWriteDeps,
    runCanonDualWriteHook: runCanonDualWriteHookOutcome,
    sourceRead,
    signal,
    verifySourceIdentity, ...(embCfg?.enabled ? { embeddingConfig: embCfg } : {}),
    onPersistenceStart: verifySourceIdentity ? async () => {
      const pendingDelta = buildIngestStatusDelta(chapterNumber, "pending", undefined, crypto.randomUUID())
      if (await saveProjectionLedgerWithSingleRetry(pp, pendingDelta) !== true) {
        throw new Error("Could not save the reingest reservation; the current snapshot was not replaced")
      }
      reservedPendingChapters = pendingDelta.chapters
    } : undefined,
    onPersistenceFailure: async (error) => {
      await saveProjectionLedgerWithSingleRetry(pp, buildIngestStatusDelta(chapterNumber, "failed", error), reservedPendingChapters)
    },
  })
  if (commitResult.status !== "committed") {
    const failReason: IngestFailReason = commitResult.status
    return { snapshot: null, failReason }
  }

  await drainPromotionRetryQueue(pp, options.now)

  const projectionRun = await executeLockedChapterProjections({
    pp,
    chapterPath,
    chapterNumber,
    content,
    fm: fm as Record<string, unknown>,
    commitResult,
    embCfg,
    llmConfig,
    novelConfig,
    options,
    signal,
    reservedPendingChapters,
  })
  const sourceReceiptHash = await recordIngestSourceReceipt(pp, chapterPath, commitResult.snapshot, projectionRun.memorySyncedAt)
  const evidenceReadBackCount = await maybeReadBackCanonEvidenceCount(pp, chapterNumber, commitResult.canonOutcome)
  return buildIngestSuccessResult({ snapshot, entrySelfHeal, commitResult, projectionRun, evidenceReadBackCount, sourceReceiptHash })
}

function buildIngestStatusDelta(
  chapterNumber: number,
  status: "pending" | "failed",
  error?: string,
  attemptId?: string,
): ProjectionStatusLedger {
  let delta = recordProjectionStatus(emptyLedger(), chapterNumber, "chapter_ingest_output", status, error)
  delta = recordProjectionStatus(delta, chapterNumber, "sync_snapshot_to_memory", status, error)
  if (attemptId !== undefined) {
    const cells = delta.chapters[String(chapterNumber)]
    if (cells?.chapter_ingest_output) cells.chapter_ingest_output.attemptId = attemptId
    if (cells?.sync_snapshot_to_memory) cells.sync_snapshot_to_memory.attemptId = attemptId
  }
  return delta
}

async function executeLockedChapterProjections(params: {
  pp: string
  chapterPath: string
  chapterNumber: number
  content: string
  fm: Record<string, unknown>
  commitResult: Extract<CommitIngestSnapshotResult, { status: "committed" }>
  embCfg: EmbeddingConfig
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  options: IngestChapterOptions
  signal?: AbortSignal
  reservedPendingChapters: ProjectionStatusLedger["chapters"] | undefined
}): Promise<RunIngestProjectionsResult> {
  const { pp, chapterPath, chapterNumber, content, fm, commitResult, embCfg, llmConfig, novelConfig, options, signal, reservedPendingChapters } = params
  let projectionStage: IngestProjectionError["stage"] = "source_fence"
  const lockedProjectionRun: RunIngestProjectionsResult = await withSnapshotWriteLock(pp, chapterNumber, async () => {
    const extractionSha256 = commitResult.receipt?.snapshotJsonSha256AtExtractionCommit
    if (extractionSha256) {
      await readMatchingExtraction(pp, chapterNumber, extractionSha256)
    }
    projectionStage = "projection_runner"
    return runIngestProjections({
      pp,
      chapterPath,
      chapterNo: chapterNumber,
      content,
      fm,
      snapshot: commitResult.snapshot,
      embCfg,
      llmConfig,
      novelConfig,
      options: {
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.onCommunitySummaryError !== undefined ? { onCommunitySummaryError: options.onCommunitySummaryError } : {}),
        ...(options.awaitCommunitySummary !== undefined ? { awaitCommunitySummary: options.awaitCommunitySummary } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
      exportStructuredMemoryToWiki,
      syncSnapshotToMemory: (path, extract, syncOpts) =>
        syncSnapshotToMemoryUnlocked(path, extract, undefined, extractionSha256, {
          skipDirectStoreFolds: true,
          ...(syncOpts?.timelineMode ? { timelineMode: syncOpts.timelineMode } : {}),
        }),
      loadHistoricalReplaySnapshots: async (path, extract) => {
        const committed = await listSnapshots(path)
        if (!committed.some((ch) => ch > extract.chapterNumber)) return null
        return loadValidMemorySnapshots(path, extract)
      },
      saveProjectionLedgerWithSingleRetry,
    })
  }).catch(async (err): Promise<RunIngestProjectionsResult> => {
    const message = toErrorMessage(err)
    if (reservedPendingChapters !== undefined) {
      await saveProjectionLedgerWithSingleRetry(pp, buildIngestStatusDelta(chapterNumber, "failed", message), reservedPendingChapters)
    }
    logger.warn("Chapter Ingest", "Committed snapshot projections could not be verified", { stage: projectionStage, error: message })
    return {
      memorySyncedAt: undefined,
      failedProjections: [],
      pendingProjections: [],
      committedProjections: [],
      projectionError: { stage: projectionStage, message },
    }
  })

  if (!lockedProjectionRun.finalizeAwaitedCommunitySummary) {
    return lockedProjectionRun
  }
  return lockedProjectionRun.finalizeAwaitedCommunitySummary().catch((err): RunIngestProjectionsResult => {
    const message = toErrorMessage(err)
    logger.warn("Chapter Ingest", "Committed snapshot projections could not be verified", { stage: "projection_runner", error: message })
    return {
      memorySyncedAt: undefined,
      failedProjections: [],
      pendingProjections: [],
      committedProjections: [],
      projectionError: { stage: "projection_runner", message },
    }
  })
}

function buildIngestSuccessResult(params: {
  snapshot: ChapterSnapshot
  entrySelfHeal: ProjectionSelfHealResult
  commitResult: Extract<CommitIngestSnapshotResult, { status: "committed" }>
  projectionRun: RunIngestProjectionsResult
  evidenceReadBackCount: number | undefined
  sourceReceiptHash: string | undefined
}): IngestResult {
  const { snapshot, entrySelfHeal, commitResult, projectionRun, evidenceReadBackCount, sourceReceiptHash } = params
  return {
    snapshot: { ...snapshot, memorySyncedAt: projectionRun.memorySyncedAt },
    selfHeal: entrySelfHeal,
    ...(projectionRun.ledgerSaveFailed !== undefined ? { ledgerSaveFailed: projectionRun.ledgerSaveFailed } : {}),
    ...(projectionRun.projectionError ? { projectionError: projectionRun.projectionError } : {}),
    factsStoreFailed: commitResult.factsStoreFailed,
    failedProjections: projectionRun.failedProjections,
    committedProjections: projectionRun.committedProjections,
    pendingProjections: projectionRun.pendingProjections,
    ...(projectionRun.projectionReceipt ? { projectionReceipt: projectionRun.projectionReceipt } : {}),
    ...(commitResult.sourceBinding ? { sourceBinding: commitResult.sourceBinding } : {}),
    canonOutcome: commitResult.canonOutcome,
    ...(commitResult.receipt ? { receipt: commitResult.receipt } : {}),
    ...(evidenceReadBackCount !== undefined ? { evidenceReadBackCount } : {}),
    ...(sourceReceiptHash ? { sourceReceiptHash } : {}),
  }
}

export const ingestChapterPipeline = createChapterPipeline({ ingestChapter })

async function readMatchingExtraction(
  pp: string,
  chapterNumber: number,
  expectedSha256: string,
): Promise<{ raw: string; snapshot: ChapterSnapshot }> {
  const current = await readSnapshotForReplacement(pp, chapterNumber)
  if (!current || (await computeCheckpointDigest(current.raw)) !== expectedSha256) {
    throw new Error("Current snapshot no longer matches the extraction commit.")
  }
  return current
}

export interface SyncSnapshotToMemoryOptions {
  /** 跳过单章直写 store fold（通常由调用方统一执行全量升序重建）。 */
  skipDirectStoreFolds?: boolean
  /** 显式标记本次为历史章重放（跳过单章覆盖式 store fold 与破坏性旧实体卡清理）。 */
  historicalReplay?: boolean
  /** 仅在明确确认安全时允许历史重放执行旧实体清理（默认 false，防止误删后续活跃实体卡）。 */
  allowSupersededCleanup?: boolean
  /** #174 双时间轴模式：flashback / sidestory 透传 skipHeadUpdate: true，阻断覆写主线角色 head。 */
  timelineMode?: "mainline" | "flashback" | "interlude" | "sidestory"
}

export async function syncSnapshotToMemory(
  projectPath: string,
  snapshot: ChapterSnapshot,
  onDataVersionBump?: () => void,
  options?: SyncSnapshotToMemoryOptions,
): Promise<SyncSnapshotToMemoryResult> {
  const pp = normalizePath(projectPath)
  return withSnapshotWriteLock(pp, snapshot.chapterNumber, () =>
    syncSnapshotToMemoryUnlocked(pp, snapshot, onDataVersionBump, undefined, options))
}

async function resolveSyncBaselineSnapshot(
  pp: string,
  chapterNumber: number,
  expectedExtractionSha256: string | undefined,
): Promise<{ extractionHistoryPath: string | undefined; currentSnapshot: ChapterSnapshot | null }> {
  if (expectedExtractionSha256 !== undefined) {
    const current = await readMatchingExtraction(pp, chapterNumber, expectedExtractionSha256)
    const extractionHistoryPath = await archiveSnapshotJson(
      pp,
      chapterNumber,
      JSON.stringify({ ...JSON.parse(current.raw), isHistorical: true }, null, 2),
    )
    return { extractionHistoryPath, currentSnapshot: current.snapshot }
  }
  return {
    extractionHistoryPath: undefined,
    currentSnapshot: await readCurrentSnapshot(pp, chapterNumber),
  }
}

const MAINLINE_HEAD_PROTECTED_SYNC_PROJECTIONS = new Set([
  "cognition",
  "character",
  "foreshadow",
  "resource_ledger",
])

function isMainlineHeadProtectedMode(
  timelineMode?: "mainline" | "flashback" | "interlude" | "sidestory",
): boolean {
  return timelineMode === "flashback" || timelineMode === "sidestory"
}

async function runSyncStoreFoldsLocked(
  pp: string,
  syncedSnapshot: ChapterSnapshot,
  expectedExtractionSha256: string | undefined,
  failedProjections: string[],
  failedProjectionDetails: SyncProjectionFailureDetail[],
  options?: { skipDirectStoreFolds?: boolean; skipHeadUpdate?: boolean },
): Promise<ChapterSnapshot> {
  const foldAudit: ProjectionAuditEntry[] = []
  try {
    return await withProjectionStoreWriteLock(pp, async () => {
      if (expectedExtractionSha256 === undefined) {
        await backupSnapshotBeforeOverwrite(pp, syncedSnapshot.chapterNumber)
      } else {
        await readMatchingExtraction(pp, syncedSnapshot.chapterNumber, expectedExtractionSha256)
      }
      const committedSnapshot = await saveSnapshot(pp, syncedSnapshot)
      if (!options?.skipDirectStoreFolds) {
        for (const id of syncFoldProjectionIds()) {
          // #208.2：回忆/番外模式下 skipHeadUpdate 覆盖全部主线头态投影（character/cognition/foreshadow/resource_ledger）。
          if (options?.skipHeadUpdate && MAINLINE_HEAD_PROTECTED_SYNC_PROJECTIONS.has(id)) continue
          const entry = PROJECTION_REGISTRY[id]
          if (!entry) continue
          const { load, createEmpty, applyToStore, save } = entry
          if (!load || !createEmpty || !applyToStore || !save) continue
          if (entry.shouldApply && !entry.shouldApply(syncedSnapshot)) continue
          const startedAt = Date.now()
          let status: ProjectionAuditEntry["status"] = "committed"
          let error: string | undefined
          try {
            const loaded = await load(pp)
            await save(pp, applyToStore(loaded ?? createEmpty({}), syncedSnapshot, {}))
          } catch (err) {
            failedProjections.push(id)
            status = "failed"
            error = toErrorMessage(err)
            failedProjectionDetails.push({ projection: id, reason: error })
          }
          foldAudit.push({
            projection: id, chapter: syncedSnapshot.chapterNumber, status,
            durationMs: Date.now() - startedAt, timestamp: new Date().toISOString(),
            ...(error !== undefined ? { error } : {}),
          })
        }
      }
      return committedSnapshot
    })
  } finally {
    for (const event of foldAudit) {
      try {
        await appendProjectionAuditEntry(pp, event)
      } catch (err) {
        // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变。
        logger.warn("Chapter Ingest", "projection audit append failed (non-fatal)", { projection: event.projection, error: toErrorMessage(err) })
      }
    }
  }
}

async function detectHistoricalChapterReplay(
  pp: string,
  chapterNumber: number,
  options?: SyncSnapshotToMemoryOptions,
): Promise<boolean> {
  if (options?.historicalReplay !== undefined) return options.historicalReplay
  if (!Number.isInteger(chapterNumber) || chapterNumber <= 0) return false
  try {
    const committed = await listSnapshots(pp)
    return committed.some((ch) => ch > chapterNumber)
  } catch (err) {
    logger.warn("Chapter Ingest", "listSnapshots failed during historical replay check (non-fatal)", {
      chapterNumber,
      error: toErrorMessage(err),
    })
    return false
  }
}

async function runHistoricalSyncStoreReplay(
  pp: string,
  syncedSnapshot: ChapterSnapshot,
  failedProjections: string[],
  failedProjectionDetails: SyncProjectionFailureDetail[],
): Promise<void> {
  const replayIds = [...syncFoldProjectionIds()]
  if (replayIds.length === 0) return
  try {
    await rebuildRegistryProjections(
      pp,
      { now: new Date().toISOString() },
      new Set(replayIds),
      syncedSnapshot,
    )
  } catch (err) {
    const reason = toErrorMessage(err)
    logger.warn("Chapter Ingest", "historical ascending store rebuild failed", {
      chapterNumber: syncedSnapshot.chapterNumber,
      error: reason,
    })
    for (const id of replayIds) {
      if (!failedProjections.includes(id)) failedProjections.push(id)
    }
    failedProjectionDetails.push({
      projection: "sync_snapshot_to_memory",
      reason: `historical ascending rebuild failed: ${reason}`,
    })
  }
}

async function syncSnapshotToMemoryUnlocked(
  pp: string,
  snapshot: ChapterSnapshot,
  onDataVersionBump: (() => void) | undefined,
  expectedExtractionSha256: string | undefined,
  options?: SyncSnapshotToMemoryOptions,
): Promise<SyncSnapshotToMemoryResult> {
  const { extractionHistoryPath, currentSnapshot } = await resolveSyncBaselineSnapshot(
    pp, snapshot.chapterNumber, expectedExtractionSha256,
  )
  const memorySyncedAt = new Date().toISOString()
  const effectiveTimelineMode = options?.timelineMode ?? snapshot.timelineMode
  const normalizedSnapshot = normalizeChapterSnapshot(
    {
      ...snapshot,
      memorySyncedAt,
      ...(effectiveTimelineMode ? { timelineMode: effectiveTimelineMode } : {}),
    },
    { chapterId: snapshot.chapterId, chapterNumber: snapshot.chapterNumber },
  )
  /* v8 ignore next -- defensive guard: normalizeChapterSnapshot always returns an object for valid ChapterSnapshot spread */
  if (!normalizedSnapshot) {
    throw new Error("Invalid snapshot data.")
  }
  const syncedSnapshot = materializeNextCurrentSnapshot(normalizedSnapshot, currentSnapshot)
  const isHistoricalReplay = await detectHistoricalChapterReplay(pp, syncedSnapshot.chapterNumber, options)

  const failedProjections: string[] = []
  const failedProjectionDetails: SyncProjectionFailureDetail[] = []
  const reportGraphFailure = (err?: unknown, context?: { targetEntity?: string; phase?: string }) => {
    if (!failedProjections.includes("graph_entity_pages")) failedProjections.push("graph_entity_pages")
    const reason = err !== undefined ? toErrorMessage(err) : "graph_entity_pages 写入或清理失败"
    failedProjectionDetails.push({
      projection: "graph_entity_pages",
      reason: context?.phase ? `[${context.phase}] ${reason}` : reason,
      ...(context?.targetEntity ? { targetEntity: context.targetEntity } : {}),
    })
  }

  const skipHeadUpdate = isMainlineHeadProtectedMode(effectiveTimelineMode)
  const foldOptions = isHistoricalReplay
    ? { ...options, skipDirectStoreFolds: true, skipHeadUpdate }
    : { ...options, skipHeadUpdate }
  const saved = await runSyncStoreFoldsLocked(
    pp,
    syncedSnapshot,
    expectedExtractionSha256,
    failedProjections,
    failedProjectionDetails,
    foldOptions,
  )
  if (isHistoricalReplay && !options?.skipDirectStoreFolds) {
    // Issue #83 P0 + #208.2：历史章重放按章号升序全量重建直写 store（并保留手工叠加态）；
    // 每个已持久化 timelineMode 为 flashback/sidestory 的快照均在 applyToStore 入口自动跳过主线头态写口。
    await runHistoricalSyncStoreReplay(pp, saved, failedProjections, failedProjectionDetails)
  }
  // #208.2：回忆/番外模式下阻断 writeSnapshotToWiki 及其 superseded 实体页清理，保护主线实体页头态。
  const writtenEntityPaths = skipHeadUpdate
    ? []
    : await writeSnapshotToWiki(pp, syncedSnapshot, reportGraphFailure)
  const shouldCleanupSuperseded =
    !skipHeadUpdate
    && !failedProjections.includes("graph_entity_pages")
    && (!isHistoricalReplay || options?.allowSupersededCleanup === true)
  if (shouldCleanupSuperseded) {
    await cleanupSupersededEntityFiles(pp, syncedSnapshot, writtenEntityPaths, reportGraphFailure)
  }
  const memoryPagePaths = await exportStructuredMemoryToWiki(pp, syncedSnapshot)

  if (expectedExtractionSha256 !== undefined) {
    const postWrite = await readSnapshotForReplacement(pp, syncedSnapshot.chapterNumber)
    if (!postWrite || postWrite.snapshot.snapshotId !== saved.snapshotId || postWrite.snapshot.revision !== saved.revision) {
      failedProjections.push("sync_snapshot_to_memory")
      failedProjectionDetails.push({
        projection: "sync_snapshot_to_memory",
        reason: "post-write snapshot identity/revision mismatch",
      })
    }
  }

  clearTemporalFactsCache(pp)
  clearGraphCache()
  const bump = onDataVersionBump ?? (() => getWikiStorePort().getState().bumpDataVersion())
  bump()

  const driftSuspected = await reconcileSyncDriftSuspected(pp)
  const projectionReceipt = await buildSyncProjectionReceipt(extractionHistoryPath, saved, failedProjections)
  return {
    writtenEntityPaths,
    memoryPagePaths,
    memorySyncedAt,
    driftSuspected,
    failedProjections,
    ...(failedProjectionDetails.length > 0 ? { failedProjectionDetails } : {}),
    ...(projectionReceipt ? { projectionReceipt } : {}),
  }
}

const CHAPTER_INGEST_PROJECTIONS: Record<string, ProjectionRegistryEntry> = {
  // —— 9 个 store-backed fold_rebuildable 投影（物理合并至 4 个域容器，drift 9 类同源）——
  cognition: storeEntry("cognition-state.json", {
    containerFile: DOMAIN_SLICE_SPECS.cognitionState.containerFile,
    load: loadCognitionState,
    createEmpty: () => emptyCognitionState(),
    applyToStore: (store, snapshot, ctx) =>
      isMainlineHeadProtectedMode(snapshot.timelineMode)
        ? store
        : mergeCognitionFromSnapshot(store, snapshot, registryAliasMaps(ctx, snapshot)),
    save: saveCognitionState,
    shouldApply: (snapshot) => snapshot.knowledgeChanges.length > 0,
    syncDirectWrite: true,
  }),
  character: storeEntry("character-states.json", {
    containerFile: DOMAIN_SLICE_SPECS.characterStates.containerFile,
    load: loadCharacterStates,
    createEmpty: () => createEmptyCharacterStateStore(),
    applyToStore: (store, snapshot, ctx) =>
      isMainlineHeadProtectedMode(snapshot.timelineMode)
        ? store
        : applyCharacterStateChangesToStore(store, snapshot, registryAliasMaps(ctx, snapshot), ctx),
    save: saveCharacterStates,
    shouldApply: (snapshot) =>
      snapshot.characterStateChanges.length > 0
      || Object.keys(snapshot.characterDetails ?? {}).length > 0,
    syncDirectWrite: true,
    preserveManualOverlay: preserveManualCharacterOverlay,
  }),
  foreshadow: storeEntry("foreshadowing-tracker.json", {
    containerFile: DOMAIN_SLICE_SPECS.foreshadowing.containerFile,
    load: loadForeshadowingTracker,
    createEmpty: () => createEmptyForeshadowingStore(),
    applyToStore: (store, snapshot, ctx) =>
      isMainlineHeadProtectedMode(snapshot.timelineMode)
        ? store
        : applyForeshadowingChangesToStore(store, snapshot, ctx),
    save: saveForeshadowingTracker,
    shouldApply: (snapshot) => snapshot.foreshadowingChanges.length > 0,
    syncDirectWrite: true,
    preserveManualOverlay: preserveManualForeshadowingOverlay,
  }),
  emotional_arc: storeEntry("emotional-arcs.json", {
    containerFile: DOMAIN_SLICE_SPECS.emotionalArcs.containerFile,
    load: loadEmotionalArcs,
    createEmpty: (ctx) => createEmptyEmotionalArcStore(ctx.now),
    applyToStore: (store, snapshot, ctx) =>
      applyEmotionalArcsToStore(store, snapshot, registryAliasMaps(ctx, snapshot), ctx),
    save: saveEmotionalArcs,
    syncDirectWrite: true,
    preserveManualOverlay: preserveManualEmotionalArcOverlay,
  }),
  resource_ledger: storeEntry("resource-ledger.json", {
    containerFile: DOMAIN_SLICE_SPECS.resourceLedger.containerFile,
    load: loadResourceLedger,
    createEmpty: () => createEmptyResourceLedgerStore(),
    applyToStore: (store, snapshot, ctx) =>
      isMainlineHeadProtectedMode(snapshot.timelineMode)
        ? store
        : applyResourceLedgerToStore(store, snapshot, registryAliasMaps(ctx, snapshot), ctx),
    save: saveResourceLedger,
    syncDirectWrite: true,
    preserveManualOverlay: preserveManualResourceLedgerOverlay,
  }),
  subplot_board: storeEntry("subplot-board.json", {
    containerFile: DOMAIN_SLICE_SPECS.subplotBoard.containerFile,
    load: loadSubplotBoard,
    createEmpty: (ctx) => createEmptySubplotBoardStore(ctx.now),
    applyToStore: (store, snapshot, ctx) => applySubplotChangesToStore(store, snapshot, ctx),
    save: saveSubplotBoard,
    syncDirectWrite: true,
    preserveManualOverlay: preserveManualSubplotOverlay,
  }),
  encounter_matrix: storeEntry("encounter-matrix.json", {
    containerFile: DOMAIN_SLICE_SPECS.encounterMatrix.containerFile,
    load: loadEncounterMatrix,
    createEmpty: () => createEmptyEncounterMatrixStore(),
    applyToStore: (store, snapshot, ctx) => {
      // #207.2：增量 fold 严禁截断历史章节；重摄取旧章时先替换该章自动共现边（保留带人工 context 的边及其他章节边），
      // 再按章号稳定升序排列，避免历史丢失与排序漂移。
      const incoming = foldMeetingEdges(snapshot, registryAliasMaps(ctx, snapshot))
      const preservedEdges = store.edges.filter(
        (e) => e.chapter !== snapshot.chapterNumber || Boolean(e.context?.trim()),
      )
      let next = {
        ...store,
        edges: preservedEdges,
      }
      for (const edge of incoming) {
        next = appendMeetingEdge(next, edge, ctx)
      }
      const sortedEdges = [...next.edges].sort((a, b) => a.chapter - b.chapter)
      return {
        ...next,
        edges: sortedEdges,
        lastUpdated: ctx.now ?? next.lastUpdated,
      }
    },
    finalizeReplay: pruneEncounterMatrix,
    save: saveEncounterMatrix,
    syncDirectWrite: true,
  }),
  chapter_summaries: storeEntry("chapter-summaries.json", {
    containerFile: DOMAIN_SLICE_SPECS.chapterSummaries.containerFile,
    load: loadChapterSummaries,
    createEmpty: () => createEmptyChapterSummariesStore(),
    applyToStore: (store, snapshot, ctx) =>
      upsertChapterSummary(store, foldChapterSummary(snapshot), ctx),
    save: saveChapterSummaries,
    syncDirectWrite: true,
  }),
  particle_ledger: storeEntry("particle-ledger.json", {
    containerFile: DOMAIN_SLICE_SPECS.particleLedger.containerFile,
    load: loadParticleLedger,
    createEmpty: () => createEmptyParticleLedgerStore(),
    applyToStore: (store, snapshot, ctx) => {
      let next = store
      for (const entry of foldParticleEntries(snapshot, registryAliasMaps(ctx, snapshot))) {
        next = appendParticleEntry(next, entry, ctx)
      }
      return next
    },
    save: saveParticleLedger,
    syncDirectWrite: true,
  }),
  timeline: storeEntry("timeline.json", {
    load: loadTimeline,
    createEmpty: (ctx) => createEmptyTimelineFile(ctx),
    applyToStore: (store, snapshot, ctx) => applySnapshotToTimelineFile(store, snapshot, ctx),
    save: saveTimelineFromProjection,
    syncDirectWrite: true,
    preserveManualOverlay: preserveManualTimelineOverlay,
  }),
  // —— 非 store 型投影入表（三方键集等值成员；rebuildable 标记驱动自愈门槛）——
  summary_structured_memory: {
    category: "fold_rebuildable",
    rebuildable: true,
    file: null,
    rebuildFromSnapshots: async (projectPath, snapshots) => {
      await writeStructuredMemoryDocuments(projectPath, snapshots)
    },
  },
  sync_snapshot_to_memory: { category: "fold_rebuildable", rebuildable: false, file: null },
  vector: { category: "single_snapshot_idempotent", rebuildable: false, file: null },
  snapshot: { category: "single_snapshot_idempotent", rebuildable: false, file: null },
  chapter_ingest_output: { category: "single_snapshot_idempotent", rebuildable: false, file: null },
  graph_entity_pages: { category: "mutates_existing_non_rebuildable", rebuildable: false, file: null },
  graph_entity_patch_fields: { category: "mutates_existing_non_rebuildable", rebuildable: false, file: null },
  community_summary: { category: "mutates_existing_non_rebuildable", rebuildable: false, file: null },
}

// Vite Dev HMR 热更新会重新执行 chapter-ingest.ts，而 projection-status-ledger.ts 未改动时仍持有旧注册表；
// 仅在 Vite HMR 环境中清理本模块条目并挂接 dispose，生产与测试保持严格 fail-loud 重复注册检测不变。
const hot = import.meta.hot
if (hot) {
  for (const id of Object.keys(CHAPTER_INGEST_PROJECTIONS)) {
    delete PROJECTION_REGISTRY[id]
  }
  hot.dispose(() => {
    for (const id of Object.keys(CHAPTER_INGEST_PROJECTIONS)) {
      delete PROJECTION_REGISTRY[id]
    }
  })
}
registerProjections(CHAPTER_INGEST_PROJECTIONS)

function parseAndNormalizeOutlineSnapshot(
  result: string,
  chapterId: string,
  outlineNumber: number,
  outlineName: string,
): ChapterSnapshot | null {
  const jsonText = extractJsonObjectFromModelText(result)
  if (!jsonText) {
    logger.error("Outline Ingest", "ingestOutline: model returned no parseable JSON object", { outline: outlineName })
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (error) {
    if (error instanceof SyntaxError) {
      logger.error("Outline Ingest", "Malformed outline JSON", { outline: outlineName, error: error.message })
      return null
    }
    throw error
  }
  const record = (parsed ?? {}) as Record<string, unknown>
  const snapshot = normalizeChapterSnapshot({
    ...record,
    chapterId,
    chapterNumber: outlineNumber,
    chapterTitle: outlineName,
    entityIsNew: {},
    validationWarnings: [],
  }, { chapterId, chapterNumber: outlineNumber })
  /* v8 ignore next -- defensive guard: outlineNumber and chapterId are guaranteed non-empty so normalizeChapterSnapshot returns non-null */
  if (!snapshot) {
    logger.error("Outline Ingest", "normalizeChapterSnapshot returned null: parsed payload is not a valid snapshot object", { outline: outlineName })
    return null
  }
  return snapshot
}

export async function ingestOutline(
  projectPath: string,
  outlinePath: string,
  signal?: AbortSignal,
  options: IngestChapterOptions = {},
): Promise<ChapterSnapshot | null> {
  const pp = normalizePath(projectPath)
  const llmConfig = options.llmConfig ?? getWikiStorePort().getState().llmConfig
  const novelConfig = options.novelConfig ?? getWikiStorePort().getState().novelConfig
  const runtimeLlmConfig = resolveNovelModel(llmConfig, novelConfig, "extract")
  if (!hasUsableLlm(runtimeLlmConfig)) return null

  const content = await readFile(outlinePath)
  const body = sliceChapterForReview(content)
  const normalizedOutlinePath = normalizePath(outlinePath)
  const fileName = normalizedOutlinePath.split("/").pop()!
  const outlineName = fileName.replace(/\.\w+$/, "")

  let hash = 0
  for (let i = 0; i < outlineName.length; i++) {
    hash = ((hash << 5) - hash + outlineName.charCodeAt(i)) | 0
  }
  const outlineNumber = -(Math.abs(hash % 999) + 1)
  const chapterId = `outline-${outlineName}`
  const { systemPrompt, userPrompt } = await buildOutlineExtractionPrompts(pp, body, novelConfig, runtimeLlmConfig)

  try {
    const result = await streamOutlineSnapshotJson(runtimeLlmConfig, systemPrompt, userPrompt, signal)
    const snapshot = parseAndNormalizeOutlineSnapshot(result, chapterId, outlineNumber, outlineName)
    if (!snapshot) return null
    // #208.2：大纲摄取同步透传 frontmatter 声明的 timelineMode，补齐全仓第 2 处 syncSnapshotToMemory 生产调用。
    const { frontmatter: outlineFm } = parseFrontmatter(content)
    const outlineTimelineMode = extractTimelineModeFromFrontmatter(outlineFm)
    const effectiveOutlineMode = snapshot.timelineMode ?? outlineTimelineMode
    const snapshotWithTimeline =
      effectiveOutlineMode && !snapshot.timelineMode
        ? { ...snapshot, timelineMode: effectiveOutlineMode }
        : snapshot
    const syncResult = await syncSnapshotToMemory(
      pp,
      snapshotWithTimeline,
      undefined,
      effectiveOutlineMode ? { timelineMode: effectiveOutlineMode } : undefined,
    )
    return { ...snapshotWithTimeline, memorySyncedAt: syncResult.memorySyncedAt }
  } catch (err) {
    logger.error("Outline Ingest", "Failed", { outline: outlineName, error: toErrorMessage(err) })
    throw normalizeOutlineIngestError(err)
  }
}
