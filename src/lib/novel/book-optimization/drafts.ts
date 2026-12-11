// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — 草稿工件 IO（Draft-first 硬边界）。
 *
 * 候选稿与改前后门控证据落 `.novel/book-optimization-drafts/{chapterNumber}.json`；
 * 批次状态真源仍在 `.novel/status.json` 的 `book_optimization` 字段。
 */

import { createDirectory, deleteFile, fileExists, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { z } from "zod"
import { BOOK_OPTIMIZATION_SCHEMA_LITERAL, bookOptimizationGateSnapshotSchema } from "./schema"
import type { BookOptimizationDraftArtifact } from "./types"

const BOOK_OPTIMIZATION_DRAFTS_DIR = "book-optimization-drafts"
const DRAFT_IO_CONCURRENCY = 6

async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let cursor = 0
  const workerCount = Math.min(Math.max(1, limit), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++
        await worker(items[idx]!)
      }
    }),
  )
}

const bookOptimizationDraftArtifactSchema = z
  .object({
    schemaVersion: z.literal(BOOK_OPTIMIZATION_SCHEMA_LITERAL),
    batchId: z.string().min(1),
    chapterNumber: z.number().int().positive().refine((n) => Number.isSafeInteger(n)),
    sourcePath: z.string(),
    title: z.string(),
    originalContent: z.string(),
    candidateContent: z.string(),
    before: bookOptimizationGateSnapshotSchema,
    after: bookOptimizationGateSnapshotSchema,
    retriesUsed: z.number().int().nonnegative(),
    status: z.enum(["ready", "manual_review"]),
    degradedRollbackCount: z.number().int().nonnegative(),
    preserveMissing: z.array(z.string()),
    repairNotes: z.array(z.string()),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough()

export function bookOptimizationDraftsDirPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/${BOOK_OPTIMIZATION_DRAFTS_DIR}`
}

/**
 * 校验章节号为正安全整数（fail-closed 路径穿越防护，REV2-057 / CWE-22）。
 * 防止运行期传入 `"../status"`、`0`、`-1`、`1.5`、`NaN`、`Infinity` 等非法值逃逸草稿目录。
 */
export function assertValidBookOptimizationChapterNumber(
  chapterNumber: unknown,
): asserts chapterNumber is number {
  if (typeof chapterNumber !== "number" || !Number.isSafeInteger(chapterNumber) || chapterNumber <= 0) {
    throw new Error(`非法整书优化章节号：${String(chapterNumber)}（必须为正安全整数）`)
  }
}

export function bookOptimizationDraftPath(projectPath: string, chapterNumber: number): string {
  assertValidBookOptimizationChapterNumber(chapterNumber)
  return `${bookOptimizationDraftsDirPath(projectPath)}/${chapterNumber}.json`
}

export async function saveBookOptimizationDraft(
  projectPath: string,
  artifact: BookOptimizationDraftArtifact,
): Promise<string> {
  const path = bookOptimizationDraftPath(projectPath, artifact.chapterNumber)
  await createDirectory(bookOptimizationDraftsDirPath(projectPath))
  await writeFileAtomic(path, JSON.stringify(artifact, null, 2))
  return path
}

export interface BookOptimizationDraftLoadResult {
  artifact: BookOptimizationDraftArtifact | null
  reason?: "missing" | "corrupt" | "read_error" | "schema_mismatch" | "batch_mismatch"
  error?: string
}

export async function loadBookOptimizationDraftDetailed(
  projectPath: string,
  chapterNumber: number,
  expectedBatchId?: string,
): Promise<BookOptimizationDraftLoadResult> {
  if (!Number.isSafeInteger(chapterNumber) || chapterNumber <= 0) {
    const error = `非法章节号：${String(chapterNumber)}`
    logger.warn("book-optimization-drafts", "invalid chapter number requested", { chapterNumber, error })
    return { artifact: null, reason: "schema_mismatch", error }
  }
  const path = bookOptimizationDraftPath(projectPath, chapterNumber)
  let raw: string
  try {
    raw = await readFile(path)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { artifact: null, reason: "missing" }
    }
    const error = toErrorMessage(err)
    logger.warn("book-optimization-drafts", "failed to read draft artifact", { path, error })
    return { artifact: null, reason: "read_error", error }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""))
  } catch (err) {
    const error = toErrorMessage(err)
    logger.warn("book-optimization-drafts", "draft artifact JSON corrupt", { path, error })
    return { artifact: null, reason: "corrupt", error }
  }
  const validated = bookOptimizationDraftArtifactSchema.safeParse(parsed)
  if (!validated.success || validated.data.chapterNumber !== chapterNumber) {
    const detail = validated.success
      ? `chapterNumber=${validated.data.chapterNumber}`
      : validated.error.issues[0]?.message ?? "schema 校验未通过"
    const error = `草稿 schema 或章节号不匹配（期望 ${BOOK_OPTIMIZATION_SCHEMA_LITERAL} / #${chapterNumber}：${detail}）`
    logger.warn("book-optimization-drafts", "draft artifact schema mismatch", { path, error })
    return { artifact: null, reason: "schema_mismatch", error }
  }
  const artifact = validated.data as BookOptimizationDraftArtifact
  if (expectedBatchId !== undefined && artifact.batchId !== expectedBatchId) {
    const error = `草稿批次不匹配（期望 ${expectedBatchId}，实际 ${artifact.batchId}）`
    logger.warn("book-optimization-drafts", "draft artifact batchId mismatch", {
      path,
      expectedBatchId,
      actualBatchId: artifact.batchId,
    })
    return { artifact: null, reason: "batch_mismatch", error }
  }
  return { artifact }
}

export async function loadBookOptimizationDraft(
  projectPath: string,
  chapterNumber: number,
  expectedBatchId?: string,
): Promise<BookOptimizationDraftArtifact | null> {
  const loaded = await loadBookOptimizationDraftDetailed(projectPath, chapterNumber, expectedBatchId)
  return loaded.artifact
}

export async function deleteBookOptimizationDraft(
  projectPath: string,
  chapterNumber: number,
): Promise<boolean> {
  const path = bookOptimizationDraftPath(projectPath, chapterNumber)
  if (!(await fileExists(path))) return false
  await deleteFile(path)
  return true
}

/** 清理草稿目录下全部历史章节草稿文件（含过期/损坏的 `{n}.json`），目录不存在时返回 0；真实 IO/权限错误记录并上抛（REV2-051）。 */
export async function clearBookOptimizationDrafts(projectPath: string): Promise<number> {
  const dir = bookOptimizationDraftsDirPath(projectPath)
  let entries: Array<{ name: string; path: string; is_dir?: boolean }>
  try {
    entries = await listDirectory(dir)
  } catch (err) {
    if (isFileNotFoundError(err)) return 0
    logger.error("book-optimization-drafts", "clear drafts directory list failed", {
      dir,
      error: toErrorMessage(err),
    })
    throw err
  }
  const draftFiles = entries.filter((entry) => !entry.is_dir && /^(\d+)\.json$/.test(entry.name))
  let removed = 0
  const deleteFailures: Array<{ path: string; error: unknown }> = []
  await runWithBoundedConcurrency(draftFiles, DRAFT_IO_CONCURRENCY, async (entry) => {
    try {
      await deleteFile(entry.path)
      removed += 1
    } catch (err) {
      if (isFileNotFoundError(err)) return
      logger.error("book-optimization-drafts", "failed to delete stale draft file", {
        path: entry.path,
        error: toErrorMessage(err),
      })
      deleteFailures.push({ path: entry.path, error: err })
    }
  })
  if (deleteFailures.length === 1) {
    throw deleteFailures[0]!.error
  }
  if (deleteFailures.length > 1) {
    const detail = deleteFailures
      .map((item) => `${item.path}: ${toErrorMessage(item.error)}`)
      .join("；")
    throw new Error(`清理整书优化草稿失败（${deleteFailures.length} 个文件）：${detail}`)
  }
  return removed
}

export async function listBookOptimizationDrafts(
  projectPath: string,
  expectedBatchId?: string,
): Promise<BookOptimizationDraftArtifact[]> {
  const dir = bookOptimizationDraftsDirPath(projectPath)
  let entries: Array<{ name: string; path: string; is_dir?: boolean }>
  try {
    entries = await listDirectory(dir)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return []
    }
    logger.warn("book-optimization-drafts", "list drafts directory failed", {
      dir,
      error: toErrorMessage(err),
    })
    throw err
  }
  const chapterNumbers: number[] = []
  for (const entry of entries) {
    if (entry.is_dir) continue
    const match = entry.name.match(/^(\d+)\.json$/)
    if (!match?.[1]) continue
    chapterNumbers.push(Number.parseInt(match[1], 10))
  }
  const results: BookOptimizationDraftArtifact[] = []
  await runWithBoundedConcurrency(chapterNumbers, DRAFT_IO_CONCURRENCY, async (chapterNumber) => {
    const loaded = await loadBookOptimizationDraft(projectPath, chapterNumber, expectedBatchId)
    if (loaded) results.push(loaded)
  })
  return results.sort((a, b) => a.chapterNumber - b.chapterNumber)
}
