// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #70：单章/定向失败投影重试引擎（`projection.retry_failed`）。
 *
 * 读取 `.novel/projection-status.json` 中 `status === "failed"` 的单元，按投影类型精准重放：
 * - store-backed `fold_rebuildable` 投影 → `rebuildRegistryProjections`
 * - `sync_snapshot_to_memory` → `syncSnapshotToMemory`
 * - `graph_entity_pages` → `writeSnapshotToWiki`
 * - `graph_entity_patch_fields` → 读取 `.novel/chapter-ingest-output/<pad3>.wiki-patch.json` + `writePatchFieldsToWiki`
 * - `summary_structured_memory` → `exportStructuredMemoryToWiki`
 * - `community_summary` → 委托调用方注入的三层模型回退重建回调
 * - `vector` → 若已启用嵌入模型且章节摘要非空则重新嵌入，否则明确返回 skipped
 *
 * 成功重试的单元通过 `mergeProjectionLedgerDelta` 原子置为 `committed`（清除 `last_error`）
 * 并记录 `auditTrail(status: "rebuild")`；失败单元保留 `failed` 并在返回体中显式列出。
 */

import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmbeddingConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { writePatchFieldsToWiki, writeSnapshotToWiki } from "../graph-adapter"
import {
  emptyLedger,
  loadProjectionStatusLedger,
  mergeProjectionLedgerDelta,
  PROJECTION_CATEGORIES,
  PROJECTION_REGISTRY,
  recordProjectionStatus,
  type ProjectionAuditEntry,
  type ProjectionStatusLedger,
} from "../projection-status-ledger"
import {
  listSnapshots,
  loadSnapshot,
  syncSnapshotToMemory,
  type ChapterSnapshot,
  type SyncProjectionFailureDetail,
} from "./chapter-ingest"
import { exportStructuredMemoryToWiki } from "./chapter-ingest-helpers"
import { rebuildRegistryProjections } from "./chapter-ingest-fold-registry"
import { findChapterFileByNumber } from "./chapter-utils"

export interface RetryFailedProjectionsOptions {
  /** 仅重试指定章号（缺省则扫描账本全部章节的 failed 项）。 */
  chapterNumber?: number
  /** 仅重试指定投影名（缺省则扫描全部失败投影）。 */
  projection?: string
  /** 仅预览待重试的失败投影清单，不执行重放、不写账本。 */
  dryRun?: boolean
  /** 可选注入当前时间（用于确定性测试）。 */
  now?: string
  /** 可选社区摘要重建委托（由 MCP 层接入 `runProjectionRebuildCommunitySummary`）。 */
  rebuildCommunitySummary?: (chapterNumber: number) => Promise<{
    ok: boolean
    rebuilt?: boolean
    error?: string
    errorCode?: string
    message?: string
  }>
  /** 可选嵌入配置覆盖（用于测试）。 */
  embeddingConfig?: EmbeddingConfig
}

export interface RetryFailedProjectionItem {
  chapterNumber: number
  projection: string
  previousError?: string
}

export interface RetryFailedProjectionFailure extends RetryFailedProjectionItem {
  error: string
  reason?: string
  targetEntity?: string
  subProjectionErrors?: SyncProjectionFailureDetail[]
}

export interface RetryFailedProjectionsResult {
  ok: boolean
  dryRun: boolean
  beforeFailedCount: number
  afterFailedCount: number
  matchedCount: number
  retriedCount: number
  healed: RetryFailedProjectionItem[]
  stillFailed: RetryFailedProjectionFailure[]
  skipped: Array<RetryFailedProjectionItem & { reason: string }>
  matched?: RetryFailedProjectionItem[]
}

export interface RetryFailedProjectionsDeps {
  loadLedger?: typeof loadProjectionStatusLedger
  mergeLedgerDelta?: typeof mergeProjectionLedgerDelta
  rebuildRegistry?: typeof rebuildRegistryProjections
  listCommittedSnapshots?: typeof listSnapshots
  loadChapterSnapshot?: typeof loadSnapshot
  syncMemory?: typeof syncSnapshotToMemory
  writeWiki?: typeof writeSnapshotToWiki
  writeWikiPatch?: typeof writePatchFieldsToWiki
  exportMemoryWiki?: typeof exportStructuredMemoryToWiki
  readTextFile?: typeof readFile
  findChapterFile?: typeof findChapterFileByNumber
  embedChapter?: (
    projectPath: string,
    pageId: string,
    title: string,
    summary: string,
    config: EmbeddingConfig,
  ) => Promise<void>
}

interface ResolvedRetryDeps {
  loadLedger: typeof loadProjectionStatusLedger
  mergeLedgerDelta: typeof mergeProjectionLedgerDelta
  rebuildRegistry: typeof rebuildRegistryProjections
  listCommittedSnapshots: typeof listSnapshots
  loadChapterSnapshot: typeof loadSnapshot
  syncMemory: typeof syncSnapshotToMemory
  writeWiki: typeof writeSnapshotToWiki
  writeWikiPatch: typeof writePatchFieldsToWiki
  exportMemoryWiki: typeof exportStructuredMemoryToWiki
  readTextFile: typeof readFile
  findChapterFile: typeof findChapterFileByNumber
  embedChapter?: RetryFailedProjectionsDeps["embedChapter"]
}

interface RetryRunState {
  pp: string
  nowIso: string
  options: RetryFailedProjectionsOptions
  deps: ResolvedRetryDeps
  snapshotCache: Map<number, ChapterSnapshot | null>
  committedSnapshotsCache?: number[] | null
  communityStatus: "none" | "ok" | "failed"
  delta: ProjectionStatusLedger
  auditTrail: ProjectionAuditEntry[]
  healed: RetryFailedProjectionItem[]
  stillFailed: RetryFailedProjectionFailure[]
  skipped: Array<RetryFailedProjectionItem & { reason: string }>
}

function collectFailedCells(
  ledger: ProjectionStatusLedger,
  chapterFilter?: number,
  projectionFilter?: string,
): { totalFailed: number; matched: RetryFailedProjectionItem[] } {
  let totalFailed = 0
  const matched: RetryFailedProjectionItem[] = []
  const chapterKeys = Object.keys(ledger.chapters ?? {}).sort((a, b) => Number(a) - Number(b))
  for (const chKey of chapterKeys) {
    const chNum = Number(chKey)
    if (!Number.isInteger(chNum) || chNum < 1) continue
    const cells = ledger.chapters[chKey] ?? {}
    for (const [projection, entry] of Object.entries(cells)) {
      if (entry?.status !== "failed") continue
      totalFailed++
      if (chapterFilter !== undefined && chNum !== chapterFilter) continue
      if (projectionFilter !== undefined && projection !== projectionFilter) continue
      matched.push({
        chapterNumber: chNum,
        projection,
        ...(entry.last_error ? { previousError: entry.last_error } : {}),
      })
    }
  }
  return { totalFailed, matched }
}

function isStoreBackedFoldProjection(projection: string): boolean {
  const entry = PROJECTION_REGISTRY[projection]
  return Boolean(
    PROJECTION_CATEGORIES[projection] === "fold_rebuildable"
    && entry?.rebuildable
    && entry.foldFromSnapshot
    && entry.save,
  )
}

function markHealed(state: RetryRunState, item: RetryFailedProjectionItem, durationMs: number): void {
  state.healed.push(item)
  state.delta = recordProjectionStatus(state.delta, item.chapterNumber, item.projection, "committed")
  state.auditTrail.push({
    projection: item.projection,
    chapter: item.chapterNumber,
    status: "rebuild",
    durationMs,
    timestamp: state.nowIso,
  })
}

function markFailed(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
  durationMs: number,
  error: string,
  detail?: {
    reason?: string
    targetEntity?: string
    subProjectionErrors?: SyncProjectionFailureDetail[]
  },
): void {
  state.stillFailed.push({
    ...item,
    error,
    ...(detail?.reason ? { reason: detail.reason } : { reason: error }),
    ...(detail?.targetEntity ? { targetEntity: detail.targetEntity } : {}),
    ...(detail?.subProjectionErrors && detail.subProjectionErrors.length > 0
      ? { subProjectionErrors: detail.subProjectionErrors }
      : {}),
  })
  state.delta = recordProjectionStatus(state.delta, item.chapterNumber, item.projection, "failed", error)
  state.auditTrail.push({
    projection: item.projection,
    chapter: item.chapterNumber,
    status: "failed",
    durationMs,
    error,
    timestamp: state.nowIso,
  })
}

async function getSnapshotCached(state: RetryRunState, chapterNumber: number): Promise<ChapterSnapshot | null> {
  if (state.snapshotCache.has(chapterNumber)) {
    return state.snapshotCache.get(chapterNumber) ?? null
  }
  const snap = await state.deps.loadChapterSnapshot(state.pp, chapterNumber)
  state.snapshotCache.set(chapterNumber, snap)
  return snap
}

async function retryStoreBackedFoldBatch(
  state: RetryRunState,
  storeFoldItems: RetryFailedProjectionItem[],
): Promise<void> {
  if (storeFoldItems.length === 0) return
  const startedAt = Date.now()
  const onlyIds = new Set(storeFoldItems.map((i) => i.projection))
  try {
    const { rebuilt, snapshots } = await state.deps.rebuildRegistry(state.pp, { now: state.nowIso }, onlyIds)
    const durationMs = Date.now() - startedAt
    const replayedChapters = new Set(
      (snapshots ?? [])
        .map((snap) => snap.chapterNumber)
        .filter((ch) => Number.isInteger(ch) && ch >= 1),
    )
    for (const item of storeFoldItems) {
      if (!rebuilt.includes(item.projection)) {
        markFailed(state, item, durationMs, `注册表未产出投影 ${item.projection}`)
      } else if (replayedChapters.has(item.chapterNumber)) {
        markHealed(state, item, durationMs)
      } else {
        state.skipped.push({
          ...item,
          reason: `第 ${item.chapterNumber} 章未被本轮注册表重放覆盖（可能缺少有效已提交快照或已跳过/损坏），未标记 healed`,
        })
      }
    }
  } catch (err) {
    const durationMs = Date.now() - startedAt
    const msg = toErrorMessage(err)
    for (const item of storeFoldItems) {
      markFailed(state, item, durationMs, msg)
    }
  }
}

async function retryCommunitySummaryItem(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
): Promise<void> {
  if (!state.options.rebuildCommunitySummary) {
    state.skipped.push({ ...item, reason: "community_summary_handler_unavailable" })
    return
  }
  if (state.communityStatus === "ok") {
    markHealed(state, item, 0)
    return
  }
  if (state.communityStatus === "failed") {
    markFailed(state, item, 0, "本轮社区摘要重建已失败")
    return
  }
  const startedAt = Date.now()
  try {
    const res = await state.options.rebuildCommunitySummary(item.chapterNumber)
    const durationMs = Date.now() - startedAt
    if (res.ok && res.rebuilt) {
      state.communityStatus = "ok"
      markHealed(state, item, durationMs)
    } else if (res.errorCode === "NO_USABLE_SUMMARY_MODEL") {
      state.skipped.push({ ...item, reason: res.message || "NO_USABLE_SUMMARY_MODEL" })
    } else {
      state.communityStatus = "failed"
      markFailed(state, item, durationMs, res.error || res.message || "community_summary 重建失败")
    }
  } catch (err) {
    state.communityStatus = "failed"
    markFailed(state, item, Date.now() - startedAt, toErrorMessage(err))
  }
}

async function retryGraphPatchFieldsItem(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
): Promise<void> {
  const startedAt = Date.now()
  const pad3 = String(item.chapterNumber).padStart(3, "0")
  const patchPath = `${state.pp}/.novel/chapter-ingest-output/${pad3}.wiki-patch.json`
  let patchText: string
  try {
    patchText = await state.deps.readTextFile(patchPath)
  } catch (err) {
    state.skipped.push({
      ...item,
      reason: `缺少 patch 文件 (${pad3}.wiki-patch.json): ${toErrorMessage(err)}`,
    })
    return
  }
  try {
    const patch = JSON.parse(patchText)
    let failureCause: unknown
    let failureTarget: string | undefined
    await state.deps.writeWikiPatch(state.pp, patch, (cause, ctx) => {
      failureCause ??= cause
      if (!failureTarget && ctx?.targetEntity) failureTarget = ctx.targetEntity
    })
    if (failureCause !== undefined) {
      const msg = toErrorMessage(failureCause)
      markFailed(state, item, Date.now() - startedAt, msg, {
        reason: msg,
        ...(failureTarget ? { targetEntity: failureTarget } : {}),
      })
      return
    }
    markHealed(state, item, Date.now() - startedAt)
  } catch (err) {
    markFailed(state, item, Date.now() - startedAt, toErrorMessage(err))
  }
}

async function retryVectorItem(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
  snapshot: ChapterSnapshot,
  startedAt: number,
): Promise<void> {
  const embCfg = state.options.embeddingConfig ?? getWikiStorePort().getState()?.embeddingConfig
  if (!embCfg?.enabled || !embCfg.model) {
    state.skipped.push({ ...item, reason: "embedding_disabled" })
    return
  }
  if (!snapshot.summary?.trim()) {
    state.skipped.push({ ...item, reason: "snapshot_summary_empty" })
    return
  }
  const pad3 = String(item.chapterNumber).padStart(3, "0")
  const chapterFilePath = await state.deps.findChapterFile(state.pp, item.chapterNumber)
  const fileStem = chapterFilePath
    ? normalizePath(chapterFilePath).split("/").pop()?.replace(/\.md$/i, "") ?? ""
    : ""
  const pageId = fileStem || `chapter-${pad3}`
  const title = snapshot.chapterTitle || pageId
  if (state.deps.embedChapter) {
    await state.deps.embedChapter(state.pp, pageId, title, snapshot.summary, embCfg)
  } else {
    const { embedPage } = await import("@/lib/embedding")
    await embedPage(state.pp, pageId, title, snapshot.summary, embCfg)
  }
  markHealed(state, item, Date.now() - startedAt)
}

async function isHistoricalChapterRetry(state: RetryRunState, chapterNumber: number): Promise<boolean> {
  if (state.committedSnapshotsCache !== undefined) {
    return (state.committedSnapshotsCache ?? []).some((ch) => ch > chapterNumber)
  }
  try {
    const committed = await state.deps.listCommittedSnapshots(state.pp)
    state.committedSnapshotsCache = committed
    return committed.some((ch) => ch > chapterNumber)
  } catch (err) {
    state.committedSnapshotsCache = null
    logger.warn("ProjectionRetry", "listCommittedSnapshots failed before historical replay check", {
      chapterNumber,
      error: toErrorMessage(err),
    })
    return false
  }
}

async function retrySyncSnapshotToMemoryItem(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
  snapshot: ChapterSnapshot,
  startedAt: number,
): Promise<void> {
  const isHistoricalReplay = await isHistoricalChapterRetry(state, item.chapterNumber)
  const res = isHistoricalReplay
    ? await state.deps.syncMemory(state.pp, snapshot, undefined, {
        historicalReplay: true,
        allowSupersededCleanup: false,
      })
    : await state.deps.syncMemory(state.pp, snapshot)
  if (res.failedProjections.length > 0 || res.driftSuspected.length > 0) {
    const details = res.failedProjectionDetails ?? []
    const firstDetail = details[0]
    const detailSummary = details
      .map((d) =>
        d.targetEntity
          ? `${d.projection}(${d.targetEntity}): ${d.reason}`
          : `${d.projection}: ${d.reason}`,
      )
      .join("; ")
    const baseMsg = `sync_snapshot_to_memory 未完全收敛 (failed=${res.failedProjections.join(",") || "none"}, drift=${res.driftSuspected.join(",") || "none"})`
    const fullMsg = detailSummary ? `${baseMsg} — ${detailSummary}` : baseMsg
    markFailed(state, item, Date.now() - startedAt, fullMsg, {
      reason: firstDetail?.reason ?? baseMsg,
      ...(firstDetail?.targetEntity ? { targetEntity: firstDetail.targetEntity } : {}),
      ...(details.length > 0 ? { subProjectionErrors: details } : {}),
    })
    return
  }
  markHealed(state, item, Date.now() - startedAt)
}

async function retryGraphEntityPagesItem(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
  snapshot: ChapterSnapshot,
  startedAt: number,
): Promise<void> {
  const isHistoricalReplay = await isHistoricalChapterRetry(state, item.chapterNumber)
  let failureCause: unknown
  let failureTarget: string | undefined
  const onFailure = (cause: unknown, ctx?: { targetEntity?: string }) => {
    failureCause ??= cause
    if (!failureTarget && ctx?.targetEntity) failureTarget = ctx.targetEntity
  }
  if (isHistoricalReplay) {
    await state.deps.writeWiki(state.pp, snapshot, onFailure, { historicalReplay: true })
  } else {
    await state.deps.writeWiki(state.pp, snapshot, onFailure)
  }
  if (failureCause !== undefined) {
    const msg = toErrorMessage(failureCause)
    markFailed(state, item, Date.now() - startedAt, msg, {
      reason: msg,
      ...(failureTarget ? { targetEntity: failureTarget } : {}),
    })
    return
  }
  markHealed(state, item, Date.now() - startedAt)
}

async function retrySummaryStructuredMemoryItem(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
  snapshot: ChapterSnapshot,
  startedAt: number,
): Promise<void> {
  const isHistoricalReplay = await isHistoricalChapterRetry(state, item.chapterNumber)
  if (isHistoricalReplay) {
    await state.deps.exportMemoryWiki(state.pp, snapshot, { historicalReplay: true })
  } else {
    await state.deps.exportMemoryWiki(state.pp, snapshot)
  }
  markHealed(state, item, Date.now() - startedAt)
}

async function retrySnapshotBackedItem(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
): Promise<void> {
  const startedAt = Date.now()
  const snapshot = await getSnapshotCached(state, item.chapterNumber)
  if (!snapshot) {
    state.skipped.push({
      ...item,
      reason: `第 ${item.chapterNumber} 章无已提交快照 (.novel/snapshots/ch-${item.chapterNumber}.json)，无法确定性重放`,
    })
    return
  }
  try {
    if (item.projection === "sync_snapshot_to_memory") {
      await retrySyncSnapshotToMemoryItem(state, item, snapshot, startedAt)
      return
    }
    if (item.projection === "graph_entity_pages") {
      await retryGraphEntityPagesItem(state, item, snapshot, startedAt)
      return
    }
    if (item.projection === "summary_structured_memory") {
      await retrySummaryStructuredMemoryItem(state, item, snapshot, startedAt)
      return
    }
    if (item.projection === "vector") {
      await retryVectorItem(state, item, snapshot, startedAt)
      return
    }
    state.skipped.push({ ...item, reason: `暂不支持定向重放投影类型: ${item.projection}` })
  } catch (err) {
    logger.warn("ProjectionRetry", `retry failed for ch${item.chapterNumber}:${item.projection}`, {
      error: toErrorMessage(err),
    })
    markFailed(state, item, Date.now() - startedAt, toErrorMessage(err))
  }
}

async function retrySingleNonStoreItem(
  state: RetryRunState,
  item: RetryFailedProjectionItem,
): Promise<void> {
  if (item.projection === "community_summary") {
    await retryCommunitySummaryItem(state, item)
    return
  }
  if (item.projection === "snapshot" || item.projection === "chapter_ingest_output") {
    state.skipped.push({
      ...item,
      reason: `投影 ${item.projection} 为快照原始产物，请重新提交或提取第 ${item.chapterNumber} 章快照`,
    })
    return
  }
  if (item.projection === "graph_entity_patch_fields") {
    await retryGraphPatchFieldsItem(state, item)
    return
  }
  await retrySnapshotBackedItem(state, item)
}

function resolveRetryDeps(deps: RetryFailedProjectionsDeps): ResolvedRetryDeps {
  return {
    loadLedger: deps.loadLedger ?? loadProjectionStatusLedger,
    mergeLedgerDelta: deps.mergeLedgerDelta ?? mergeProjectionLedgerDelta,
    rebuildRegistry: deps.rebuildRegistry ?? rebuildRegistryProjections,
    listCommittedSnapshots: deps.listCommittedSnapshots ?? listSnapshots,
    loadChapterSnapshot: deps.loadChapterSnapshot ?? loadSnapshot,
    syncMemory: deps.syncMemory ?? syncSnapshotToMemory,
    writeWiki: deps.writeWiki ?? writeSnapshotToWiki,
    writeWikiPatch: deps.writeWikiPatch ?? writePatchFieldsToWiki,
    exportMemoryWiki: deps.exportMemoryWiki ?? exportStructuredMemoryToWiki,
    readTextFile: deps.readTextFile ?? readFile,
    findChapterFile: deps.findChapterFile ?? findChapterFileByNumber,
    embedChapter: deps.embedChapter,
  }
}

/**
 * 精准重试 `.novel/projection-status.json` 中记录的失败投影单元（Issue #70）。
 */
export async function retryFailedProjections(
  projectPath: string,
  options: RetryFailedProjectionsOptions = {},
  deps: RetryFailedProjectionsDeps = {},
): Promise<RetryFailedProjectionsResult> {
  const pp = normalizePath(projectPath)
  const resolved = resolveRetryDeps(deps)
  const projectionFilter = options.projection?.trim() || undefined
  const ledger = await resolved.loadLedger(pp)
  const { totalFailed: beforeFailedCount, matched } = collectFailedCells(
    ledger,
    options.chapterNumber,
    projectionFilter,
  )

  if (options.dryRun || matched.length === 0) {
    return {
      ok: true,
      dryRun: Boolean(options.dryRun),
      beforeFailedCount,
      afterFailedCount: beforeFailedCount,
      matchedCount: matched.length,
      retriedCount: 0,
      healed: [],
      stillFailed: [],
      skipped: [],
      ...(options.dryRun ? { matched } : {}),
    }
  }

  const state: RetryRunState = {
    pp,
    nowIso: options.now ?? new Date().toISOString(),
    options,
    deps: resolved,
    snapshotCache: new Map(),
    communityStatus: "none",
    delta: emptyLedger(),
    auditTrail: [],
    healed: [],
    stillFailed: [],
    skipped: [],
  }

  const storeFoldItems = matched.filter((item) => isStoreBackedFoldProjection(item.projection))
  await retryStoreBackedFoldBatch(state, storeFoldItems)

  const otherItems = matched.filter((item) => !isStoreBackedFoldProjection(item.projection))
  for (const item of otherItems) {
    await retrySingleNonStoreItem(state, item)
  }

  if (Object.keys(state.delta.chapters).length > 0 || state.auditTrail.length > 0) {
    await resolved.mergeLedgerDelta(pp, {
      chapters: state.delta.chapters,
      auditTrail: state.auditTrail,
    })
  }

  const afterLedger = await resolved.loadLedger(pp)
  const { totalFailed: afterFailedCount } = collectFailedCells(afterLedger)

  return {
    ok: state.stillFailed.length === 0,
    dryRun: false,
    beforeFailedCount,
    afterFailedCount,
    matchedCount: matched.length,
    retriedCount: state.healed.length + state.stillFailed.length,
    healed: state.healed,
    stillFailed: state.stillFailed,
    skipped: state.skipped,
  }
}
