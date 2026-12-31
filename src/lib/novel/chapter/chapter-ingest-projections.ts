/**
 * chapter-ingest (A) 波拆分第 3 步：投影落盘与社区摘要重建。
 *
 * 承载 `ingestChapter` 的 **project 段**（commit-then-project 的 project 部分）：
 * 向量嵌入 / graph 实体页 / wiki-patch 字段 / 注册表 fold 投影 / 结构化记忆
 * 导出 / syncSnapshotToMemory / 社区摘要定期重建，以及贯穿全程的
 * ProjectionStatusLedger 记账与审计。
 *
 * 设计约束（只搬不改）：
 *   - `runProjection` 失败**不中断循环**：单个投影失败只记 ledger `failed` +
 *     审计，随后继续下一个投影。这是 F-002 的核心可恢复性契约。
 *   - `runProjection` 仍**遍历 PROJECTION_REGISTRY**（不内联硬编码 9 段），
 *     ingest / rebuild / drift / sync 四路径同源的结构保证不破。
 *   - 非 `Error` 抛错经 `toErrorMessage` 归一后记账本，语义零变化。
 *   - ledger 增量合并在 `finally`（含 1 次重试），两次均失败只置
 *     `ledgerSaveFailed=true`，永不阻断主链。
 *
 * `syncSnapshotToMemory` / `exportStructuredMemoryToWiki` 由调用方注入
 * （它们定义在母模块，直接 import 会造成运行时循环依赖）。
 */
import { readFile } from "@/commands/fs"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { resolveNovelCommunitySummary } from "@/lib/novel-config-defaults"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmbeddingConfig, LlmConfig, NovelConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { writePatchFieldsToWiki, writeSnapshotToWiki } from "../graph-adapter"
import { removeChapterVectorIndexFile } from "./chapter-ingest-snapshot-io"
import {
  buildAliasMapsFromSnapshot,
  extractTimelineModeFromFrontmatter,
  isMainlineHeadProtectedTimelineMode,
} from "./chapter-snapshot-normalize"
import { shouldRebuildCommunitySummaries, generateCommunitySummaries } from "../memory/community-summary"
import { loadSecrecyLocks, suggestSecrecyLockUnlocks, type SecrecyLockUnlockHint } from "../canon"
import { loadForeshadowingTracker } from "../planning/foreshadowing-tracker"
import { resolveNovelModel } from "../tools/model-resolver"
import {
  appendProjectionAuditEntry,
  emptyLedger,
  recordProjectionStatus,
  resettleInterruptedCommunitySummaries,
  PROJECTION_REGISTRY,
  type ProjectionAuditEntry,
  type ProjectionAuditStatus,
  type ProjectionFoldContext,
  type ProjectionStatusLedger,
  withProjectionStoreWriteLock,
} from "../projection-status-ledger"
import { canonicalLockKey } from "../novel-locks"

import type { ChapterSnapshot, IngestProjectionError, IngestProjectionReceipt, SyncSnapshotToMemoryResult } from "./chapter-ingest"

const activeCommunitySummaryAttempts = new Set<string>()

const communitySummaryTails = new Map<string, Promise<void>>()

async function enqueueCommunitySummary(projectPath: string, run: () => Promise<void>): Promise<void> {
  const key = canonicalLockKey(projectPath)
  // Only the queue tail absorbs errors; the caller still sees its own job outcome.
  const result = (communitySummaryTails.get(key) ?? Promise.resolve()).then(run)
  const tail = result.then(() => undefined, () => undefined)
  communitySummaryTails.set(key, tail)
  try {
    await result
  } finally {
    if (communitySummaryTails.get(key) === tail) communitySummaryTails.delete(key)
  }
}

/** 下一次有效摄取归结无人持有的 pending；不重放社区摘要模型。 */
export async function recoverInterruptedCommunitySummaryAttempts(pp: string): Promise<void> {
  await resettleInterruptedCommunitySummaries(pp, activeCommunitySummaryAttempts)
}

export interface RunIngestProjectionsParams {
  pp: string
  chapterPath: string
  /** 章号（frontmatter 已校验 > 0；不取 snapshot?.chapterNumber，见 CORR-111）。 */
  chapterNo: number
  /** 章节原始全文（向量嵌入源）。 */
  content: string
  fm: Record<string, unknown>
  snapshot: ChapterSnapshot | null
  embCfg: EmbeddingConfig
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  options: {
    now?: string
    onCommunitySummaryError?: (message: string) => void
    /** 传入 true 时同步等待社区摘要（批处理回读验证用）；普通 ingest 不传。 */
    awaitCommunitySummary?: boolean
    /** 调用方取消信号（如 state-bridge-cancel）；同步/await 模式下透传至向量与社区摘要。 */
    signal?: AbortSignal
  }
  /** 结构化记忆导出（母模块函数，注入避免循环依赖）。 */
  exportStructuredMemoryToWiki: (projectPath: string, snapshot: ChapterSnapshot) => Promise<string[]>
  /** 快照→记忆同步（母模块函数，注入避免循环依赖）。 */
  syncSnapshotToMemory: (
    projectPath: string,
    snapshot: ChapterSnapshot,
    options?: { timelineMode?: NonNullable<ChapterSnapshot["timelineMode"]> },
  ) => Promise<SyncSnapshotToMemoryResult>
  /**
   * #207.2：历史旧章重摄取时按章号升序加载有效快照集（由母模块注入，避免引入 fs 静态耦合）。
   * 返回非空数组表示当前为历史重摄取，应对 fold_rebuildable 投影执行升序全量重放。
   */
  loadHistoricalReplaySnapshots?: (
    projectPath: string,
    snapshot: ChapterSnapshot,
  ) => Promise<ChapterSnapshot[] | null>
  /** 账本增量合并（含恰好 1 次重试；母模块函数，注入避免循环依赖）。 */
  saveProjectionLedgerWithSingleRetry: (
    projectPath: string,
    ledger: ProjectionStatusLedger,
    expected?: ProjectionStatusLedger["chapters"],
  ) => Promise<boolean | "superseded">
}

export interface RunIngestProjectionsResult {
  /** syncSnapshotToMemory 返回的记忆同步时间（未跑到则 undefined）。 */
  memorySyncedAt: string | undefined
  /** finally 落盘（含 1 次重试）的已知结果；包装层异常时未知。 */
  ledgerSaveFailed?: boolean
  /** 包装层失败不冒充某个投影 id 落盘失败。 */
  projectionError?: IngestProjectionError
  /** 本次投影落盘失败的投影 id（runProjection catch + sync 内层失败 + 叶子部分失败上报）。 */
  failedProjections: string[]
  /** 本次实际 committed 的投影 id（recordProjectionStatus 成功记 committed 时列入）。 */
  committedProjections: string[]
  /** deferred（异步）已调度但本次未验证结果的投影 id；不并入 failed。 */
  pendingProjections: string[]
  /** sync 后仍存在未折叠记忆漂移的文件清单（仅告警上报，不将整个投影误判为失败）。 */
  driftSuspected?: string[]
  /** sync 持久化链 receipt（本次 sync 有持久化链时携带）。 */
  projectionReceipt?: IngestProjectionReceipt
  /** Issue #216-3：摄取后根据 unlockCondition 与已回收伏笔生成的只读保密锁解锁核验提示（绝不自动改锁）。 */
  secrecyUnlockHints?: SecrecyLockUnlockHint[]
  /**
   * 锁外等待社区摘要完成回调（内部编排用：`awaitCommunitySummary: true` 时在锁内
   * 落盘 durable pending cell 后释放章锁，由调用方于锁外 await 完成终态落账）。
   */
  finalizeAwaitedCommunitySummary?: () => Promise<RunIngestProjectionsResult>
}

/**
 * 执行全部派生投影并落账本：单投影失败记 ledger 后继续（异常不外溢到
 * 调用方）；ledger 落盘失败只置标志。
 */
interface IngestProjectionRunState {
  pp: string
  chapterNo: number
  projectionDelta: ReturnType<typeof recordProjectionStatus>
  memorySyncedAt?: string
  ledgerSaveFailed?: boolean
  failedProjections: Set<string>
  driftSuspected: string[]
  projectionReceipt?: IngestProjectionReceipt
  secrecyUnlockHints?: SecrecyLockUnlockHint[]
  pendingProjections: string[]
  committedProjections: string[]
}

async function appendProjectionAuditSafe(
  state: IngestProjectionRunState,
  projection: string,
  status: ProjectionAuditStatus,
  durationMs: number,
  error?: string,
): Promise<void> {
  const entry: ProjectionAuditEntry = {
    projection,
    chapter: state.chapterNo,
    status,
    durationMs,
    ...(error !== undefined ? { error } : {}),
    timestamp: new Date().toISOString(),
  }
  try {
    await appendProjectionAuditEntry(state.pp, entry)
  } catch (err) {
    state.projectionDelta = {
      ...state.projectionDelta,
      auditTrail: [...(state.projectionDelta.auditTrail ?? []), entry],
    }
    logger.warn("Chapter Ingest", "Projection audit append failed (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
}

async function executeTrackedProjection(
  state: IngestProjectionRunState,
  projection: string,
  fn: (reportFailure: (cause: unknown) => void) => Promise<void>,
): Promise<void> {
  const startedAt = Date.now()
  try {
    let failure: { cause: unknown } | undefined
    await fn(cause => { failure ??= { cause } })
    if (failure) throw failure.cause
    state.projectionDelta = recordProjectionStatus(state.projectionDelta, state.chapterNo, projection, "committed")
    state.committedProjections.push(projection)
    await appendProjectionAuditSafe(state, projection, "committed", Date.now() - startedAt)
  } catch (err) {
    const message = toErrorMessage(err)
    logger.warn("Chapter Ingest", `Projection "${projection}" failed`, { error: message })
    state.failedProjections.add(projection)
    state.projectionDelta = recordProjectionStatus(state.projectionDelta, state.chapterNo, projection, "failed", message)
    await appendProjectionAuditSafe(state, projection, "failed", Date.now() - startedAt, message)
  }
}

const MAINLINE_HEAD_PROTECTED_PROJECTIONS = new Set([
  "cognition",
  "character",
  "foreshadow",
  "resource_ledger",
])

async function resolveHistoricalReplaySnapshots(
  params: RunIngestProjectionsParams,
  snapshot: ChapterSnapshot,
): Promise<ChapterSnapshot[] | null> {
  if (!params.loadHistoricalReplaySnapshots) return null
  if (!Number.isInteger(snapshot.chapterNumber) || snapshot.chapterNumber <= 0) return null
  try {
    return await params.loadHistoricalReplaySnapshots(params.pp, snapshot)
  } catch (err) {
    logger.warn("Chapter Ingest", "historical reingest ascending snapshot load failed, falling back to guarded single fold", {
      chapter: snapshot.chapterNumber,
      error: toErrorMessage(err),
    })
    return null
  }
}

async function applyRegisteredFoldProjections(
  pp: string,
  state: IngestProjectionRunState,
  effectiveSnapshot: ChapterSnapshot,
  foldCtx: ProjectionFoldContext,
  skipHeadUpdate: boolean,
  historicalReplaySnapshots: ChapterSnapshot[] | null,
): Promise<void> {
  // P2-IMP-14: store-backed fold_rebuildable 投影经注册表同源遍历
  for (const [projection, entry] of Object.entries(PROJECTION_REGISTRY)) {
    const { load, createEmpty, applyToStore, save } = entry
    if (!load || !createEmpty || !applyToStore || !save) continue
    if (skipHeadUpdate && MAINLINE_HEAD_PROTECTED_PROJECTIONS.has(projection)) continue
    if (historicalReplaySnapshots && entry.foldFromSnapshot) {
      await executeTrackedProjection(state, projection, async () => {
        await withProjectionStoreWriteLock(pp, async () => {
          const loaded = await load(pp)
          const replayCtx: ProjectionFoldContext = { now: foldCtx.now }
          const replayed = entry.foldFromSnapshot!(historicalReplaySnapshots, replayCtx)
          const nextStore = entry.preserveManualOverlay
            ? entry.preserveManualOverlay(loaded, replayed, historicalReplaySnapshots, replayCtx)
            : replayed
          await save(pp, nextStore)
        })
      })
      continue
    }
    if (entry.shouldApply && !entry.shouldApply(effectiveSnapshot)) continue
    await executeTrackedProjection(state, projection, async () => {
      await withProjectionStoreWriteLock(pp, async () => {
        const loaded = await load(pp)
        const base = loaded ?? createEmpty(foldCtx)
        await save(pp, applyToStore(base, effectiveSnapshot, foldCtx))
      })
    })
  }
}

async function collectSecrecyUnlockHintsBestEffort(
  pp: string,
  chapterNo: number,
  snapshot: ChapterSnapshot,
): Promise<SecrecyLockUnlockHint[]> {
  try {
    const [locksStore, foreshadowingStore] = await Promise.all([
      loadSecrecyLocks(pp),
      loadForeshadowingTracker(pp),
    ])
    if (!locksStore || locksStore.locks.length === 0) return []
    return suggestSecrecyLockUnlocks({
      store: locksStore,
      currentChapter: chapterNo,
      foreshadowings: foreshadowingStore?.items ?? [],
      chapterEvents: snapshot.events,
      chapterSummary: snapshot.summary,
    })
  } catch (err) {
    logger.warn("Chapter Ingest", "Best-effort secrecy unlock hints check failed (non-fatal)", {
      chapter: chapterNo,
      error: toErrorMessage(err),
    })
    return []
  }
}

async function runSnapshotProjectionSuite(
  params: RunIngestProjectionsParams,
  state: IngestProjectionRunState,
): Promise<void> {
  const { pp, snapshot, options, exportStructuredMemoryToWiki, syncSnapshotToMemory } = params
  const effectiveTimelineMode =
    snapshot?.timelineMode ?? extractTimelineModeFromFrontmatter(params.fm)
  const skipHeadUpdate = isMainlineHeadProtectedTimelineMode(effectiveTimelineMode)
  /* v8 ignore next -- defensive guard: alias-map projection requires non-null snapshot */
  if (snapshot) {
    const effectiveSnapshot: ChapterSnapshot =
      effectiveTimelineMode && !snapshot.timelineMode
        ? { ...snapshot, timelineMode: effectiveTimelineMode }
        : snapshot
    // PERF-NEW-05: compute alias maps once for this snapshot and reuse across
    // all projection closures (was recomputed 4x — character/cognition/
    // emotional-arc/resource-ledger — for the same snapshot).
    const aliasMaps = buildAliasMapsFromSnapshot(effectiveSnapshot)
    const foldCtx: ProjectionFoldContext = {
      now: options.now ?? new Date().toISOString(),
      aliasMaps,
    }
    // #208.2：回忆/番外章严禁覆写主线 Wiki 实体页与实体字段补丁。
    if (!skipHeadUpdate) {
      await executeTrackedProjection(state, "graph_entity_pages", async reportFailure => {
        await writeSnapshotToWiki(pp, effectiveSnapshot, reportFailure)
      })
      await executeTrackedProjection(state, "graph_entity_patch_fields", async reportFailure => {
        const patchPath = `${pp}/.novel/chapter-ingest-output/${String(effectiveSnapshot.chapterNumber).padStart(3, "0")}.wiki-patch.json`
        const patchJson = await readFile(patchPath)
        const patch = JSON.parse(patchJson)
        await writePatchFieldsToWiki(pp, patch, reportFailure)
      })
    }

    // #207.2：历史旧章重摄取（chapterNumber < maxCommittedChapter）时按章号升序全量重放 fold_rebuildable 投影，
    // 并通过 preserveManualOverlay 保留手工/MCP 叠加态，根治旧章覆写复活已结案伏笔与资源台账倒流。
    const historicalReplaySnapshots = await resolveHistoricalReplaySnapshots(params, effectiveSnapshot)

    await applyRegisteredFoldProjections(
      pp,
      state,
      effectiveSnapshot,
      foldCtx,
      skipHeadUpdate,
      historicalReplaySnapshots,
    )

    const unlockHints = await collectSecrecyUnlockHintsBestEffort(pp, params.chapterNo, effectiveSnapshot)
    if (unlockHints.length > 0) {
      state.secrecyUnlockHints = unlockHints
    }

    await executeTrackedProjection(state, "summary_structured_memory", async () => {
      await exportStructuredMemoryToWiki(pp, effectiveSnapshot)
    })
  }

  /* v8 ignore next -- defensive guard: memory sync projection requires non-null snapshot */
  if (snapshot) {
    const syncSnapshot =
      effectiveTimelineMode && !snapshot.timelineMode
        ? { ...snapshot, timelineMode: effectiveTimelineMode }
        : snapshot
    await executeTrackedProjection(state, "sync_snapshot_to_memory", async reportFailure => {
      const res = await syncSnapshotToMemory(
        pp,
        syncSnapshot,
        effectiveTimelineMode ? { timelineMode: effectiveTimelineMode } : undefined,
      )
      state.memorySyncedAt = res.memorySyncedAt
      state.projectionReceipt = res.projectionReceipt
      if (res.driftSuspected.length > 0) {
        state.driftSuspected = [...res.driftSuspected]
        logger.warn(
          "Chapter Ingest",
          `Snapshot memory sync detected residual drift: ${res.driftSuspected.join(", ")}`,
          { chapter: state.chapterNo, driftSuspected: res.driftSuspected },
        )
      }
      for (const id of res.failedProjections) state.failedProjections.add(id)
      if (res.failedProjections.length > 0) {
        reportFailure(
          new Error(`Snapshot memory projections failed: ${res.failedProjections.join(", ")}`),
        )
      }
    })
  }
}

function resolveCommunitySummaryConfig(
  params: RunIngestProjectionsParams,
): RunIngestProjectionsParams["novelConfig"] | null {
  const { llmConfig, novelConfig, chapterNo } = params
  const summaryLlmConfig = resolveNovelModel(llmConfig, novelConfig, "summary")
  if (hasUsableLlm(summaryLlmConfig)) return novelConfig
  const extractLlmConfig = resolveNovelModel(llmConfig, novelConfig, "extract")
  if (hasUsableLlm(extractLlmConfig)) {
    return { ...novelConfig, summaryModel: novelConfig.extractModel?.trim() ?? "" }
  }
  logger.info("Chapter Ingest", "跳过社区摘要重建：未配置可用摘要或提取模型（zero-LLM 安全降级）", {
    chapter: chapterNo,
  })
  return null
}

type PostLockCommunitySummary = {
  mode: "defer" | "await"
  attemptId: string
  run: () => Promise<{
    result: { startedAt: number; status: "committed" } | { startedAt: number; status: "failed"; message: string }
    persisted: boolean | "superseded"
  }>
}

async function scheduleOrRunCommunitySummary(
  params: RunIngestProjectionsParams,
  state: IngestProjectionRunState,
): Promise<PostLockCommunitySummary | undefined> {
  const { pp, chapterNo, snapshot, embCfg, llmConfig, novelConfig, options, saveProjectionLedgerWithSingleRetry } = params
  const communitySummaryCfg = resolveNovelCommunitySummary(novelConfig)
  const deferCommunitySummary = communitySummaryCfg.async && !options.awaitCommunitySummary
  const awaitOutsideLock = Boolean(options.awaitCommunitySummary)
  if (!snapshot || !shouldRebuildCommunitySummaries(snapshot.chapterNumber, novelConfig)) {
    return undefined
  }
  const effectiveNovelConfig = resolveCommunitySummaryConfig(params)
  if (!effectiveNovelConfig) return undefined

  const projection = "community_summary"
  const effectiveSignal = deferCommunitySummary ? undefined : options.signal
  const apply = async () => {
    const startedAt = Date.now()
    try {
      if (effectiveSignal?.aborted) {
        throw new Error("Community summary generation cancelled")
      }
      await enqueueCommunitySummary(pp, async () => {
        let failure: { cause: unknown } | undefined
        if (effectiveSignal) {
          await generateCommunitySummaries(
            pp,
            llmConfig,
            effectiveNovelConfig,
            embCfg,
            cause => { failure ??= { cause } },
            { signal: effectiveSignal },
          )
        } else {
          await generateCommunitySummaries(pp, llmConfig, effectiveNovelConfig, embCfg, cause => { failure ??= { cause } })
        }
        if (failure) throw failure.cause
      })
      return { startedAt, status: "committed" as const }
    } catch (error) {
      return { startedAt, status: "failed" as const, message: toErrorMessage(error) }
    }
  }
  const notify = (message: string) => {
    logger.warn("Chapter Ingest", "社区摘要生成失败", { error: message })
    const onErr = options.onCommunitySummaryError ?? ((msg: string) => getWikiStorePort().getState().setCommunitySummaryError(msg))
    onErr(message)
  }

  if (deferCommunitySummary || awaitOutsideLock) {
    const attemptId = crypto.randomUUID()
    const pending = recordProjectionStatus(emptyLedger(), chapterNo, projection, "pending")
    pending.chapters[String(chapterNo)][projection].attemptId = attemptId
    state.projectionDelta = {
      ...state.projectionDelta,
      chapters: {
        ...state.projectionDelta.chapters,
        [String(chapterNo)]: {
          ...state.projectionDelta.chapters[String(chapterNo)],
          ...pending.chapters[String(chapterNo)],
        },
      },
    }
    state.pendingProjections.push(projection)
    const run = async () => {
      const result = await apply()
      const message = result.status === "failed" ? result.message : undefined
      const delta = recordProjectionStatus(emptyLedger(), chapterNo, projection, result.status, message)
      const audit: ProjectionAuditEntry = {
        projection,
        chapter: chapterNo,
        status: result.status === "failed" ? "failed" : "rebuild",
        durationMs: Date.now() - result.startedAt,
        ...(message !== undefined ? { error: message } : {}),
        timestamp: delta.chapters[String(chapterNo)][projection].updated_at,
      }
      const persisted = await saveProjectionLedgerWithSingleRetry(pp, { ...delta, auditTrail: [audit] }, pending.chapters)
      if (persisted === false) notify("Community summary finished but its final status could not be saved.")
      else if (persisted === true && message !== undefined) notify(message)
      return { result, persisted }
    }
    return { mode: awaitOutsideLock ? "await" : "defer", attemptId, run }
  }

  const result = await apply()
  const message = result.status === "failed" ? result.message : undefined
  state.projectionDelta = recordProjectionStatus(state.projectionDelta, chapterNo, projection, result.status, message)
  if (result.status === "committed") state.committedProjections.push(projection)
  else state.failedProjections.add(projection)
  await appendProjectionAuditSafe(
    state,
    projection,
    result.status === "committed" ? "rebuild" : "failed",
    Date.now() - result.startedAt,
    message,
  )
  if (message !== undefined) notify(message)
  return undefined
}

function createAwaitedCommunityFinalizer(
  state: IngestProjectionRunState,
  postLockCommunitySummary: PostLockCommunitySummary,
): () => Promise<RunIngestProjectionsResult> {
  const { attemptId, run } = postLockCommunitySummary
  return async (): Promise<RunIngestProjectionsResult> => {
    try {
      const { result, persisted } = await run()
      const finalFailed = new Set(state.failedProjections)
      const finalCommitted = [...state.committedProjections]
      const finalPending: string[] = []
      let finalLedgerSaveFailed = Boolean(state.ledgerSaveFailed)
      if (persisted === false) {
        finalLedgerSaveFailed = true
        finalFailed.add("community_summary")
      } else if (persisted === "superseded") {
        if (result.status === "failed") finalFailed.add("community_summary")
        else finalPending.push("community_summary")
      } else if (result.status === "committed") {
        finalCommitted.push("community_summary")
      } else {
        finalFailed.add("community_summary")
      }
      return {
        memorySyncedAt: state.memorySyncedAt,
        ledgerSaveFailed: finalLedgerSaveFailed,
        failedProjections: [...finalFailed],
        committedProjections: finalCommitted,
        pendingProjections: finalPending,
        ...(state.driftSuspected.length > 0 ? { driftSuspected: [...state.driftSuspected] } : {}),
        ...(state.projectionReceipt ? { projectionReceipt: state.projectionReceipt } : {}),
      }
    } finally {
      activeCommunitySummaryAttempts.delete(attemptId)
    }
  }
}

export async function runIngestProjections(
  params: RunIngestProjectionsParams,
): Promise<RunIngestProjectionsResult> {
  const { pp, chapterPath, chapterNo, content, fm, embCfg, saveProjectionLedgerWithSingleRetry } = params
  const state: IngestProjectionRunState = {
    pp,
    chapterNo,
    projectionDelta: recordProjectionStatus(emptyLedger(), chapterNo, "chapter_ingest_output", "committed"),
    failedProjections: new Set<string>(),
    driftSuspected: [],
    pendingProjections: [],
    committedProjections: ["chapter_ingest_output"],
  }
  let postLockCommunitySummary: PostLockCommunitySummary | undefined

  try {
    if (embCfg.enabled && embCfg.model) {
      await executeTrackedProjection(state, "vector", async reportFailure => {
        const { embedPage } = await import("@/lib/embedding")
        const pageId = chapterPath.split(/[/\\]/).pop()!.replace(/\.md$/, "")
        if (pageId) {
          const title = typeof fm?.title === "string" ? fm.title : pageId
          if (params.options.signal) {
            await embedPage(pp, pageId, title, content, embCfg, reportFailure, { signal: params.options.signal })
          } else {
            await embedPage(pp, pageId, title, content, embCfg, reportFailure)
          }
        }
      })
      if (state.failedProjections.has("vector")) {
        await removeChapterVectorIndexFile(pp, chapterNo)
      }
    }

    await runSnapshotProjectionSuite(params, state)
    postLockCommunitySummary = await scheduleOrRunCommunitySummary(params, state)
  } finally {
    const attemptId = postLockCommunitySummary?.attemptId
    if (attemptId) activeCommunitySummaryAttempts.add(attemptId)
    try {
      state.ledgerSaveFailed = (await saveProjectionLedgerWithSingleRetry(pp, state.projectionDelta)) === false
    } finally {
      if (attemptId && state.ledgerSaveFailed !== false) activeCommunitySummaryAttempts.delete(attemptId)
    }
  }

  let finalizeAwaitedCommunitySummary: (() => Promise<RunIngestProjectionsResult>) | undefined
  if (postLockCommunitySummary) {
    const { mode, attemptId, run } = postLockCommunitySummary
    if (state.ledgerSaveFailed !== false) {
      state.pendingProjections.length = 0
      state.failedProjections.add("community_summary")
    } else if (mode === "defer") {
      void run()
        .catch(err => logger.warn("Chapter Ingest", "Deferred community summary failed", { error: toErrorMessage(err) }))
        .finally(() => activeCommunitySummaryAttempts.delete(attemptId))
    } else {
      finalizeAwaitedCommunitySummary = createAwaitedCommunityFinalizer(state, postLockCommunitySummary)
    }
  }

  return {
    memorySyncedAt: state.memorySyncedAt,
    ledgerSaveFailed: state.ledgerSaveFailed,
    failedProjections: [...state.failedProjections],
    committedProjections: state.committedProjections,
    pendingProjections: state.pendingProjections,
    ...(state.driftSuspected.length > 0 ? { driftSuspected: [...state.driftSuspected] } : {}),
    ...(state.projectionReceipt ? { projectionReceipt: state.projectionReceipt } : {}),
    ...(state.secrecyUnlockHints && state.secrecyUnlockHints.length > 0
      ? { secrecyUnlockHints: state.secrecyUnlockHints }
      : {}),
    ...(finalizeAwaitedCommunitySummary ? { finalizeAwaitedCommunitySummary } : {}),
  }
}
