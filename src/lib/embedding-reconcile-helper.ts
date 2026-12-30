// SPDX-License-Identifier: GPL-3.0-only
/**
 * 向量重索引尾部对账与定向漂移修复辅助模块。
 *
 * 将 `embedAllPages` 尾部的 `vector_run_startup_reconcile` 载荷收缩为轻量清单
 * （仅携带 `(page_id, chunk_index)`，省略 `chunk_text` / `heading_path` / Float32 向量），
 * 避免百万字长篇单次 IPC 传输 40–150 MB JSON；若检测到罕见漂移页（`failed_pages`），
 * 仅对受影响页执行有界定向重嵌补写并再对账一次。
 */

import { readFile, listDirectory } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { getRustAirGapMode } from "@/lib/tauri-fetch"
import {
  isExcludedVectorPageId,
  isExcludedVectorSubdir,
  isLocalDraftFilename,
} from "@/lib/vector-index-filter"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

/** 单次漂移修复最多重嵌的页面数上限，避免异常全库漂移放大外部嵌入 API 调用量。 */
const MAX_DRIFT_REPAIR_PAGES = 50
/** 定向漂移修复的有界并发度（读盘与 upsert 并发，指纹索引仍受底层 FIFO 队列串行保护）。 */
const DRIFT_REPAIR_CONCURRENCY = 4
/** #196.11: 启动期 missing_pages 低优补嵌默认单批页数上限（防大库冷启动打爆外部配额）。 */
const DEFAULT_MISSING_PAGE_BACKFILL_MAX_PAGES = 20
/** #196.11: 启动期 missing_pages 低优补嵌并发度。 */
const DEFAULT_MISSING_PAGE_BACKFILL_CONCURRENCY = 2
/** #196.11: 启动期 missing_pages 批间让步间隔（ms）。 */
const DEFAULT_MISSING_PAGE_BACKFILL_YIELD_MS = 120
/** #196.11: 空闲压实默认延迟（ms），避开首屏加载与首轮交互高峰。 */
const DEFAULT_IDLE_COMPACTION_DELAY_MS = 15_000

/** Rust `ReconcileReport` 的线上形态（snake_case：该结构无 serde rename_all）。 */
export interface VectorReconcileReport {
  upserted_pages: string[]
  deleted_pages: string[]
  unchanged_pages: string[]
  failed_pages: string[]
  drifted: number
  pending_consumed: number
  skipped: boolean
}

export interface PageReconcileReport {
  deleted_pages: string[]
  missing_pages: string[]
  unchanged_pages: string[]
  failed_pages: string[]
  drifted: number
  pending_consumed: number
  skipped: boolean
}

/** `ExpectedChunkInput` 的线上形态（Rust `Deserialize` 字段名即协议名）。 */
export interface ExpectedChunkInputWire {
  page_id: string
  chunk_index: number
  chunk_text: string
  heading_path: string
  embedding: number[]
}

/**
 * 重索引尾部对账结果：
 *  - `ran`：Rust 侧已执行，`report` 为对账报告（含 skipped 无清单分支）；
 *  - `skipped`：本次有页读取/嵌入失败，清单不完整 → 不对账，避免把失败页误判为陈旧页删除；
 *  - `failed`：对账命令本身失败（可见，不静默）。
 */
export type EmbeddingReconcileOutcome =
  | { status: "ran"; report: VectorReconcileReport }
  | { status: "skipped"; failedPageIds: string[] }
  | { status: "failed"; error: string }

interface WireSourceChunkRow {
  chunkIndex: number
  chunkText: string
  headingPath: string
  embedding: number[]
}

/** 追加单页轻量清单条目（零正文、零 Float32 向量，兼容 `ExpectedChunkInput` 协议）。 */
export function appendManifestChunkEntries(
  expected: ExpectedChunkInputWire[],
  pageId: string,
  rows: readonly { chunkIndex: number }[],
): void {
  for (const row of rows) {
    expected.push({
      page_id: pageId,
      chunk_index: row.chunkIndex,
      chunk_text: "",
      heading_path: "",
      embedding: [],
    })
  }
}

/**
 * 写入单页向量分块；若因切换嵌入模型导致维度与旧表不匹配，
 * 仅携带当前单页完整向量调用 `vector_run_startup_reconcile` 原子重建 Float16 表，
 * 避免全书缓存所有 Float32 向量。
 */
export async function upsertPageChunksAllowingDimRebuild(
  projectPath: string,
  pageId: string,
  rows: readonly WireSourceChunkRow[],
  upsertChunks: (
    projectPath: string,
    pageId: string,
    chunks: WireSourceChunkRow[],
  ) => Promise<void>,
): Promise<void> {
  try {
    await upsertChunks(projectPath, pageId, rows as WireSourceChunkRow[])
  } catch (err) {
    const errMsg = toErrorMessage(err)
    if (!/does not match existing Float(?:16|32) table dim/i.test(errMsg)) throw err
    logger.warn("Embedding", "向量维度与现有表不一致，触发单页原子重建表结构", {
      pageId,
      error: errMsg,
    })
    await invokeTyped("vector_run_startup_reconcile", {
      projectPath,
      expected: rows.map((row) => ({
        page_id: pageId,
        chunk_index: row.chunkIndex,
        chunk_text: row.chunkText,
        heading_path: row.headingPath,
        embedding: row.embedding.map((v) => Math.fround(v)),
      })),
    })
  }
}

async function runBoundedWorkers<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (signal?.aborted) return
      const idx = nextIndex
      if (idx >= items.length) return
      nextIndex += 1
      await worker(items[idx])
    }
  })
  await Promise.all(runners)
}

function replaceManifestEntriesForRepairedPages(
  expected: readonly ExpectedChunkInputWire[],
  repairedChunkIndexesByPage: ReadonlyMap<string, number[]>,
): ExpectedChunkInputWire[] {
  if (repairedChunkIndexesByPage.size === 0) return expected.slice()
  const updated: ExpectedChunkInputWire[] = []
  const emitted = new Set<string>()
  for (const entry of expected) {
    const replacement = repairedChunkIndexesByPage.get(entry.page_id)
    if (!replacement) {
      updated.push(entry)
      continue
    }
    if (!emitted.has(entry.page_id)) {
      emitted.add(entry.page_id)
      for (const chunkIndex of replacement) {
        updated.push({
          page_id: entry.page_id,
          chunk_index: chunkIndex,
          chunk_text: "",
          heading_path: "",
          embedding: [],
        })
      }
    }
  }
  return updated
}

interface StartupReconcileWithRepairParams {
  projectPath: string
  expected: ExpectedChunkInputWire[]
  pagePathById: ReadonlyMap<string, string>
  signal?: AbortSignal
  repairPage: (pageId: string, filePath: string) => Promise<number[] | null>
}

/**
 * 执行轻量清单对账；若 Rust 报告 `failed_pages` 包含本次已扫描页面，
 * 仅对这些漂移页（上限 50 页、有界并发 4）重嵌并重写入，随后再执行一次轻量对账收敛结果。
 */
export async function runStartupReconcileWithDriftRepair(
  params: StartupReconcileWithRepairParams,
): Promise<EmbeddingReconcileOutcome> {
  const { projectPath, expected, pagePathById, signal, repairPage } = params
  try {
    const initialReport = await invokeTyped("vector_run_startup_reconcile", {
      projectPath,
      expected,
    })
    const failedPages = Array.isArray(initialReport?.failed_pages)
      ? initialReport.failed_pages
      : []
    if (failedPages.length === 0 || signal?.aborted) {
      return { status: "ran", report: initialReport }
    }

    const candidates = Array.from(new Set(failedPages))
      .filter((pageId) => pagePathById.has(pageId))
      .slice(0, MAX_DRIFT_REPAIR_PAGES)
    if (candidates.length === 0) {
      return { status: "ran", report: initialReport }
    }

    const repairedChunkIndexes = new Map<string, number[]>()
    await runBoundedWorkers(candidates, DRIFT_REPAIR_CONCURRENCY, signal, async (pageId) => {
      const filePath = pagePathById.get(pageId)
      if (!filePath || signal?.aborted) return
      try {
        const chunkIndexes = await repairPage(pageId, filePath)
        if (chunkIndexes && chunkIndexes.length > 0) {
          repairedChunkIndexes.set(pageId, chunkIndexes)
        }
      } catch (err) {
        logger.warn("Embedding", "漂移页定向重嵌补写失败", {
          pageId,
          error: toErrorMessage(err),
        })
      }
    })

    if (repairedChunkIndexes.size === 0 || signal?.aborted) {
      return { status: "ran", report: initialReport }
    }

    const settledExpected = replaceManifestEntriesForRepairedPages(expected, repairedChunkIndexes)
    const settledReport = await invokeTyped("vector_run_startup_reconcile", {
      projectPath,
      expected: settledExpected,
    })
    return { status: "ran", report: settledReport }
  } catch (error) {
    logger.warn("Embedding", "vector_run_startup_reconcile 执行失败", {
      error: toErrorMessage(error),
    })
    return {
      status: "failed",
      error: toErrorMessage(error),
    }
  }
}

function collectMarkdownPathMap(nodes: FileNode[], out: Map<string, string>): void {
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      if (!isExcludedVectorSubdir(node.name)) {
        collectMarkdownPathMap(node.children, out)
      }
    } else if (!node.is_dir && node.name.endsWith(".md") && !isLocalDraftFilename(node.name)) {
      const id = node.name.replace(/\.md$/, "")
      if (!isExcludedVectorPageId(id) && !out.has(id)) {
        out.set(id, node.path)
      }
    }
  }
}

async function listActiveWikiTreeForBackfill(pp: string): Promise<FileNode[] | null> {
  try {
    const wikiTree = await listDirectory(`${pp}/wiki`)
    if (Array.isArray(wikiTree) && wikiTree.length > 0) return wikiTree
  } catch (err) {
    logger.warn("Embedding", "backfill listDirectory wiki failed, falling back to QM/", {
      error: toErrorMessage(err),
    })
  }
  try {
    const qmTree = await listDirectory(`${pp}/QM`)
    if (Array.isArray(qmTree) && qmTree.length > 0) return qmTree
  } catch (err) {
    logger.warn("Embedding", "backfill listDirectory QM failed", {
      error: toErrorMessage(err),
    })
  }
  return null
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export interface BackfillMissingPagesParams {
  projectPath: string
  missingPageIds: readonly string[]
  embeddingConfig: EmbeddingConfig
  offlineMode?: boolean
  isAirGapEnabled?: () => Promise<boolean>
  signal?: AbortSignal
  maxPages?: number
  concurrency?: number
  yieldMs?: number
  listWikiTree?: (projectPath: string) => Promise<FileNode[] | null>
  readPageContent?: (filePath: string) => Promise<string>
  embedSinglePage?: (
    projectPath: string,
    pageId: string,
    title: string,
    content: string,
    cfg: EmbeddingConfig,
  ) => Promise<void>
}

export interface BackfillMissingPagesResult {
  attempted: number
  succeeded: number
  failed: number
  skippedReason?: "empty" | "disabled" | "aborted" | "offline" | "air_gap"
}

/**
 * #196.11: 消费启动向量对账返回的 `missing_pages`，在严格 Air-Gap / 离线护栏与
 * 有界限流（默认单批 <= 20 页、并发 2、可取消）下执行低优先级补嵌。
 */
export async function backfillMissingPages(
  params: BackfillMissingPagesParams,
): Promise<BackfillMissingPagesResult> {
  const { projectPath, missingPageIds, embeddingConfig, signal } = params
  if (signal?.aborted) {
    return { attempted: 0, succeeded: 0, failed: 0, skippedReason: "aborted" }
  }
  if (!embeddingConfig?.enabled || !embeddingConfig.model?.trim() || !embeddingConfig.endpoint?.trim()) {
    return { attempted: 0, succeeded: 0, failed: 0, skippedReason: "disabled" }
  }
  if (params.offlineMode === true) {
    return { attempted: 0, succeeded: 0, failed: 0, skippedReason: "offline" }
  }
  const checkAirGap = params.isAirGapEnabled ?? getRustAirGapMode
  if (await checkAirGap()) {
    return { attempted: 0, succeeded: 0, failed: 0, skippedReason: "air_gap" }
  }
  if (signal?.aborted) {
    return { attempted: 0, succeeded: 0, failed: 0, skippedReason: "aborted" }
  }

  const limit = Math.max(
    1,
    Math.min(
      MAX_DRIFT_REPAIR_PAGES,
      Math.floor(params.maxPages ?? DEFAULT_MISSING_PAGE_BACKFILL_MAX_PAGES),
    ),
  )
  const candidates = Array.from(new Set(missingPageIds))
    .filter((id) => Boolean(id) && !isExcludedVectorPageId(id))
    .slice(0, limit)
  if (candidates.length === 0) {
    return { attempted: 0, succeeded: 0, failed: 0, skippedReason: "empty" }
  }

  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const tree = await (params.listWikiTree ?? listActiveWikiTreeForBackfill)(pp)
  if (!tree || signal?.aborted) {
    return {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      skippedReason: signal?.aborted ? "aborted" : "empty",
    }
  }
  const pagePathById = new Map<string, string>()
  collectMarkdownPathMap(tree, pagePathById)
  const targets = candidates.filter((id) => pagePathById.has(id))
  if (targets.length === 0) {
    return { attempted: 0, succeeded: 0, failed: 0, skippedReason: "empty" }
  }

  const readContent = params.readPageContent ?? readFile
  const embedSingle =
    params.embedSinglePage ??
    (async (projPath, pageId, title, content, cfg) => {
      const { embedPage } = await import("@/lib/embedding")
      await embedPage(projPath, pageId, title, content, cfg)
    })
  const concurrency = Math.max(
    1,
    Math.min(DRIFT_REPAIR_CONCURRENCY, Math.floor(params.concurrency ?? DEFAULT_MISSING_PAGE_BACKFILL_CONCURRENCY)),
  )
  const yieldMs = Math.max(0, Math.floor(params.yieldMs ?? DEFAULT_MISSING_PAGE_BACKFILL_YIELD_MS))

  let attempted = 0
  let succeeded = 0
  let failed = 0
  await runBoundedWorkers(targets, concurrency, signal, async (pageId) => {
    const filePath = pagePathById.get(pageId)
    if (!filePath || signal?.aborted) return
    attempted += 1
    try {
      const content = await readContent(filePath)
      if (signal?.aborted) return
      const { frontmatter } = parseFrontmatter(content)
      const title = (frontmatter?.title as string | undefined)?.trim() || pageId
      await embedSingle(pp, pageId, title, content, embeddingConfig)
      succeeded += 1
    } catch (err) {
      failed += 1
      logger.warn("Embedding", "missing_pages 后台补嵌失败（非阻断）", {
        pageId,
        error: toErrorMessage(err),
      })
    }
    if (yieldMs > 0) {
      await waitAbortable(yieldMs, signal)
    }
  })

  return { attempted, succeeded, failed }
}

export interface IdleCompactionScheduleParams {
  projectPath: string
  delayMs?: number
  signal?: AbortSignal
  runCompaction?: (projectPath: string) => Promise<unknown>
}

export interface IdleCompactionHandle {
  cancel: () => void
  promise: Promise<boolean>
}

/**
 * #196.11: 延迟 + 空闲窗口调度本地 LanceDB `triggerIdleCompaction`（纯本地磁盘压实，零外联），
 * 提供确定性 `cancel()` 与 `AbortSignal` 双重取消句柄，避免切换项目或退出时残留定时任务。
 */
export function scheduleIdleVectorCompaction(
  params: IdleCompactionScheduleParams,
): IdleCompactionHandle {
  const { projectPath, signal } = params
  const delayMs = Math.max(0, Math.floor(params.delayMs ?? DEFAULT_IDLE_COMPACTION_DELAY_MS))
  let cancelled = Boolean(signal?.aborted)
  let timerId: ReturnType<typeof setTimeout> | null = null
  let idleId: number | null = null
  let settle: ((ran: boolean) => void) | null = null

  const clearScheduled = () => {
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
    if (idleId !== null && typeof window !== "undefined") {
      const cancelIdle = (window as unknown as { cancelIdleCallback?: (id: number) => void })
        .cancelIdleCallback
      if (typeof cancelIdle === "function") {
        cancelIdle(idleId)
      }
      idleId = null
    }
  }

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    clearScheduled()
    signal?.removeEventListener("abort", cancel)
    settle?.(false)
    settle = null
  }

  const promise = new Promise<boolean>((resolve) => {
    if (cancelled) {
      resolve(false)
      return
    }
    settle = resolve
    const execute = async () => {
      if (cancelled || signal?.aborted) {
        cancel()
        return
      }
      signal?.removeEventListener("abort", cancel)
      try {
        const runner =
          params.runCompaction ??
          (async (pp: string) => {
            const { triggerIdleCompaction } = await import("@/lib/embedding")
            return triggerIdleCompaction(pp)
          })
        await runner(projectPath)
        settle?.(true)
      } catch (err) {
        logger.warn("Embedding", "空闲向量压实失败（非阻断）", {
          projectPath,
          error: toErrorMessage(err),
        })
        settle?.(false)
      } finally {
        settle = null
      }
    }

    const enqueueIdle = () => {
      timerId = null
      if (cancelled || signal?.aborted) {
        cancel()
        return
      }
      const win =
        typeof window !== "undefined"
          ? (window as unknown as {
              requestIdleCallback?: (cb: () => void, options?: { timeout?: number }) => number
            })
          : null
      if (win && typeof win.requestIdleCallback === "function") {
        idleId = win.requestIdleCallback(
          () => {
            idleId = null
            void execute()
          },
          { timeout: 5_000 },
        )
        return
      }
      void execute()
    }

    signal?.addEventListener("abort", cancel, { once: true })
    timerId = setTimeout(enqueueIdle, delayMs)
  })

  return { cancel, promise }
}
