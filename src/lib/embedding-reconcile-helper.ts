// SPDX-License-Identifier: GPL-3.0-only
/**
 * 向量重索引尾部对账与定向漂移修复辅助模块。
 *
 * 将 `embedAllPages` 尾部的 `vector_run_startup_reconcile` 载荷收缩为轻量清单
 * （仅携带 `(page_id, chunk_index)`，省略 `chunk_text` / `heading_path` / Float32 向量），
 * 避免百万字长篇单次 IPC 传输 40–150 MB JSON；若检测到罕见漂移页（`failed_pages`），
 * 仅对受影响页执行有界定向重嵌补写并再对账一次。
 */

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { logger, toErrorMessage } from "@/lib/utils"

/** 单次漂移修复最多重嵌的页面数上限，避免异常全库漂移放大外部嵌入 API 调用量。 */
const MAX_DRIFT_REPAIR_PAGES = 50
/** 定向漂移修复的有界并发度（读盘与 upsert 并发，指纹索引仍受底层 FIFO 队列串行保护）。 */
const DRIFT_REPAIR_CONCURRENCY = 4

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
