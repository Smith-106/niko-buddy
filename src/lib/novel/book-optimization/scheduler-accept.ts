// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — Draft-first 人工采纳（DI-2 冲突守卫 + 采纳后章序记忆同步）、驳回与批次丢弃。
 */

import { deleteFile, readFile, writeFileAtomic } from "@/commands/fs"
import { replaceWholeChapterBodyIfUnchanged } from "@/lib/chapter-selection"
import {
  arePathsEqual,
  hasUnsafeEncodedPathTokens,
  isFilesystemRootPath,
  isPathInside,
  normalizeLexicalPath,
} from "@/lib/path-utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { ingestChapter } from "../chapter/chapter-ingest"
import { findChapterFileByNumber, invalidateChapterCache } from "../chapter/chapter-utils"
import { withProjectLock } from "../novel-locks"
import {
  bookOptimizationDraftPath,
  clearBookOptimizationDrafts,
  loadBookOptimizationDraftDetailed,
} from "./drafts"
import { loadBookOptimizationState, updateBookOptimizationState } from "./resume"
import { defaultNow, type BookOptimizationDeps } from "./scheduler-eval"
import type {
  BookOptimizationAcceptResult,
  BookOptimizationChapterStatus,
  BookOptimizationDraftArtifact,
  BookOptimizationIngestStatus,
  BookOptimizationState,
} from "./types"

export interface BookOptimizationAcceptError {
  chapterNumber: number
  reason:
    | "draft_corrupt"
    | "draft_read_error"
    | "draft_schema_mismatch"
    | "draft_batch_mismatch"
    | "invalid_chapter_path"
    | "chapter_read_error"
  error: string
}

export interface BookOptimizationAcceptExtendedResult extends BookOptimizationAcceptResult {
  errors?: BookOptimizationAcceptError[]
}

export interface AcceptBookOptimizationOptions {
  chapterNumbers?: number[]
  /** 是否允许采纳 `manual_review` 态的最佳稿（需作者显式勾选确认，默认 false 仅采纳 `ready`）。 */
  allowManualReview?: boolean
  /** 采纳后是否按章序同步记忆摄取与 Canon（先 accept 后 ingest）。 */
  ingestAfterAccept?: boolean
  reviewModel?: string
  signal?: AbortSignal
  onProgress?: (info: { phase: "accept" | "ingest"; chapterNumber: number; index: number; total: number }) => void
  deps?: Pick<
    BookOptimizationDeps,
    "findChapterFileByNumber" | "readFile" | "writeFileAtomic" | "ingestChapter" | "invalidateChapterCache" | "syncWikiFtsAfterWrite" | "now"
  >
}

interface PreparedAcceptChapter {
  chapterNumber: number
  filePath: string
  artifact: BookOptimizationDraftArtifact
  targetIndex: number
}

interface AcceptedChapterRecord {
  chapterNumber: number
  filePath: string
  acceptedAt: string
}

interface AppliedIngestUpdate {
  chapterNumber: number
  status: BookOptimizationIngestStatus
  message?: string
  updatedAt: string
}

function resolveAllowedBookOptimizationChapterPath(
  projectPath: string,
  filePath: string,
): string | null {
  if (typeof projectPath !== "string" || typeof filePath !== "string") return null
  if (!projectPath.trim() || !filePath.trim()) return null
  if (/[\x00-\x1f\x7f]/.test(projectPath) || /[\x00-\x1f\x7f]/.test(filePath)) return null
  if (hasUnsafeEncodedPathTokens(filePath)) return null
  if (/[\\/]$/.test(filePath.trim())) return null
  if (filePath.split(/[\\/]+/).some((seg) => seg === "..")) return null

  const normProject = normalizeLexicalPath(projectPath)
  const normFile = normalizeLexicalPath(filePath)
  if (!normProject || !normFile || isFilesystemRootPath(normProject)) return null

  const fileName = normFile.split("/").pop() ?? ""
  if (!fileName || fileName === ".md" || !/\.md$/i.test(fileName)) return null

  const base = normProject.replace(/\/+$/, "")
  const allowedRoots = [
    normalizeLexicalPath(`${base}/wiki/chapters`),
    normalizeLexicalPath(`${base}/QM/chapters`),
  ].filter((root): root is string => root !== null)

  const insideAllowedRoot = allowedRoots.some(
    (root) => isPathInside(normFile, root) && !arePathsEqual(normFile, root),
  )
  return insideAllowedRoot ? normFile : null
}

/** 校验整书优化写回目标路径严格位于当前项目的 `wiki/chapters` 或 `QM/chapters` 内且为 `.md` 文件（CWE-22 防护）。 */
export function isAllowedBookOptimizationChapterPath(
  projectPath: string,
  filePath: string,
): boolean {
  return resolveAllowedBookOptimizationChapterPath(projectPath, filePath) !== null
}

async function prepareAcceptCandidates(
  projectPath: string,
  state: BookOptimizationState,
  targets: readonly number[],
  eligibleStatuses: ReadonlySet<BookOptimizationChapterStatus>,
  findChapter: typeof findChapterFileByNumber,
  signal?: AbortSignal,
): Promise<{
  prepared: PreparedAcceptChapter[]
  skipped: number
  conflicts: BookOptimizationAcceptResult["conflicts"]
  errors: BookOptimizationAcceptError[]
}> {
  const prepared: PreparedAcceptChapter[] = []
  let skipped = 0
  const conflicts: BookOptimizationAcceptResult["conflicts"] = []
  const errors: BookOptimizationAcceptError[] = []

  for (let i = 0; i < targets.length; i++) {
    if (signal?.aborted) {
      skipped += targets.length - i
      break
    }
    const chapterNumber = targets[i]
    const chapter = state.perChapter[chapterNumber]
    if (!chapter || !eligibleStatuses.has(chapter.status)) {
      skipped += 1
      continue
    }
    const loadedDraft = await loadBookOptimizationDraftDetailed(projectPath, chapterNumber, state.batchId)
    if (!loadedDraft.artifact) {
      if (loadedDraft.reason === "missing") {
        skipped += 1
      } else {
        const reason: BookOptimizationAcceptError["reason"] =
          loadedDraft.reason === "corrupt"
            ? "draft_corrupt"
            : loadedDraft.reason === "schema_mismatch"
              ? "draft_schema_mismatch"
              : loadedDraft.reason === "batch_mismatch"
                ? "draft_batch_mismatch"
                : "draft_read_error"
        errors.push({ chapterNumber, reason, error: loadedDraft.error ?? "草稿工件不可读" })
      }
      continue
    }
    const artifact = loadedDraft.artifact
    if (!artifact.candidateContent.trim()) {
      conflicts.push({ chapterNumber, reason: "empty" })
      skipped += 1
      continue
    }
    // Phase 1：在缓存失效前统一解析章节路径（单次索引命中，避免循环内 O(K*M) 重建）。
    const rawPath = (await findChapter(projectPath, chapterNumber)) ?? artifact.sourcePath
    if (!rawPath) {
      skipped += 1
      continue
    }
    const safePath = resolveAllowedBookOptimizationChapterPath(projectPath, rawPath)
    if (!safePath) {
      logger.warn("book-optimization", "rejected unsafe chapter path during accept", {
        chapterNumber,
        rawPath,
      })
      errors.push({
        chapterNumber,
        reason: "invalid_chapter_path",
        error: `章节写回路径越界或非法，已拒绝：${rawPath}`,
      })
      continue
    }
    if (signal?.aborted) {
      skipped += targets.length - i
      break
    }
    prepared.push({ chapterNumber, filePath: safePath, artifact, targetIndex: i })
  }

  return { prepared, skipped, conflicts, errors }
}

async function commitPreparedChapterWrites(input: {
  projectPath: string
  prepared: readonly PreparedAcceptChapter[]
  totalTargets: number
  readText: typeof readFile
  writeAtomic: typeof writeFileAtomic
  now: () => string
  signal?: AbortSignal
  onProgress?: AcceptBookOptimizationOptions["onProgress"]
  conflicts: BookOptimizationAcceptResult["conflicts"]
  errors: BookOptimizationAcceptError[]
  acceptedChapters: AcceptedChapterRecord[]
}): Promise<{ skipped: number }> {
  let skipped = 0
  await withProjectLock(input.projectPath, async () => {
    for (let i = 0; i < input.prepared.length; i++) {
      if (input.signal?.aborted) {
        skipped += input.prepared.length - i
        break
      }
      const item = input.prepared[i]!
      let currentContent: string
      try {
        currentContent = await input.readText(item.filePath)
      } catch (err) {
        const error = toErrorMessage(err)
        logger.warn("book-optimization", "readFile failed during accept conflict check", {
          chapterNumber: item.chapterNumber,
          filePath: item.filePath,
          error,
        })
        input.errors.push({ chapterNumber: item.chapterNumber, reason: "chapter_read_error", error })
        continue
      }
      if (input.signal?.aborted) {
        skipped += input.prepared.length - i
        break
      }
      const merged = replaceWholeChapterBodyIfUnchanged(
        currentContent,
        item.artifact.originalContent,
        item.artifact.candidateContent,
      )
      if (!merged.ok) {
        input.conflicts.push({ chapterNumber: item.chapterNumber, reason: merged.reason })
        skipped += 1
        continue
      }
      input.onProgress?.({
        phase: "accept",
        chapterNumber: item.chapterNumber,
        index: item.targetIndex + 1,
        total: input.totalTargets,
      })
      await input.writeAtomic(item.filePath, merged.merged)
      input.acceptedChapters.push({
        chapterNumber: item.chapterNumber,
        filePath: item.filePath,
        acceptedAt: input.now(),
      })
    }
  })
  return { skipped }
}

async function persistAcceptedChapterStates(
  projectPath: string,
  batchId: string,
  acceptedChapters: readonly AcceptedChapterRecord[],
  now: () => string,
): Promise<void> {
  if (acceptedChapters.length === 0) return
  await updateBookOptimizationState(projectPath, (current) => {
    if (!current || current.batchId !== batchId) return null
    const nextPerChapter = { ...current.perChapter }
    let changed = false
    for (const item of acceptedChapters) {
      const existing = nextPerChapter[item.chapterNumber]
      if (!existing) continue
      nextPerChapter[item.chapterNumber] = {
        ...existing,
        status: "accepted",
        updatedAt: item.acceptedAt,
      }
      changed = true
    }
    if (!changed) return null
    return {
      ...current,
      perChapter: nextPerChapter,
      updatedAt: now(),
    }
  })
}

async function persistIngestOutcomes(
  projectPath: string,
  batchId: string,
  updates: readonly AppliedIngestUpdate[],
  now: () => string,
): Promise<void> {
  if (updates.length === 0) return
  await updateBookOptimizationState(projectPath, (current) => {
    if (!current || current.batchId !== batchId) return null
    const nextPerChapter = { ...current.perChapter }
    let changed = false
    for (const upd of updates) {
      const existing = nextPerChapter[upd.chapterNumber]
      if (!existing) continue
      nextPerChapter[upd.chapterNumber] = {
        ...existing,
        ingestStatus: upd.status,
        ingestMessage: upd.message,
        updatedAt: upd.updatedAt,
      }
      changed = true
    }
    if (!changed) return null
    return {
      ...current,
      perChapter: nextPerChapter,
      updatedAt: now(),
    }
  })
}

async function runSequentialPostAcceptIngest(
  projectPath: string,
  acceptedChapters: readonly AcceptedChapterRecord[],
  options: AcceptBookOptimizationOptions,
  runIngest: typeof ingestChapter,
  now: () => string,
): Promise<{
  ingestResults: BookOptimizationAcceptResult["ingestResults"]
  appliedUpdates: AppliedIngestUpdate[]
}> {
  const ingestResults: BookOptimizationAcceptResult["ingestResults"] = []
  const appliedUpdates: AppliedIngestUpdate[] = []
  for (let i = 0; i < acceptedChapters.length; i++) {
    const { chapterNumber, filePath } = acceptedChapters[i]
    if (options.signal?.aborted) {
      ingestResults.push({ chapterNumber, status: "skipped", message: "已中止后续记忆同步" })
      continue
    }
    options.onProgress?.({
      phase: "ingest",
      chapterNumber,
      index: i + 1,
      total: acceptedChapters.length,
    })
    try {
      const res = await runIngest(projectPath, filePath, options.reviewModel, options.signal)
      let status: BookOptimizationIngestStatus = "ok"
      let message: string | undefined
      const validationFailedWarning = res.snapshot?.validationWarnings?.find(
        (w) => w.type === "validation_failed",
      )
      if (!res.snapshot || res.failReason) {
        status = "failed"
        message = res.failReason ?? "记忆摄取未生成有效快照"
      } else if (
        validationFailedWarning
        || (res.failedProjections && res.failedProjections.length > 0)
        || res.projectionError
        || res.factsStoreFailed
        || res.ledgerSaveFailed
      ) {
        status = "partial"
        message =
          validationFailedWarning?.message
          ?? res.projectionError?.message
          ?? (res.failedProjections?.length
            ? `部分投影未同步：${res.failedProjections.join(", ")}`
            : "部分记忆投影降级")
      }
      appliedUpdates.push({ chapterNumber, status, message, updatedAt: now() })
      ingestResults.push({ chapterNumber, status, message })
    } catch (err) {
      if (options.signal?.aborted) {
        ingestResults.push({ chapterNumber, status: "skipped", message: "已中止后续记忆同步" })
        continue
      }
      const message = toErrorMessage(err)
      appliedUpdates.push({ chapterNumber, status: "failed", message, updatedAt: now() })
      ingestResults.push({ chapterNumber, status: "failed", message })
    }
  }
  return { ingestResults, appliedUpdates }
}

/**
 * 人工确认采纳整书优化草稿（Draft-first 硬边界）：
 * 1. Phase 1 预解析并校验章节路径、批次与草稿 Schema；
 * 2. Phase 2 在项目锁内校验磁盘未变更（DI-2 冲突守卫）并原子写回正式章节；
 * 3. 写回结束后单次失效章节缓存、单次同步 FTS，并通过锁内增量合并回写状态与按章序执行记忆摄取。
 */
export async function acceptBookOptimizationDrafts(
  projectPath: string,
  options: AcceptBookOptimizationOptions = {},
): Promise<BookOptimizationAcceptExtendedResult> {
  const deps = options.deps ?? {}
  const now = deps.now ?? defaultNow
  const findChapter = deps.findChapterFileByNumber ?? findChapterFileByNumber
  const readText = deps.readFile ?? readFile
  const writeAtomic = deps.writeFileAtomic ?? writeFileAtomic
  const runIngest = deps.ingestChapter ?? ingestChapter
  const invalidateCache = deps.invalidateChapterCache ?? invalidateChapterCache
  const syncFts = deps.syncWikiFtsAfterWrite ?? syncWikiFtsAfterWrite

  if (options.signal?.aborted) {
    return { accepted: 0, skipped: 0, conflicts: [], ingestResults: [], errors: [] }
  }

  const state = await loadBookOptimizationState(projectPath)
  if (!state || options.signal?.aborted) {
    return { accepted: 0, skipped: 0, conflicts: [], ingestResults: [], errors: [] }
  }

  const rawTargets = options.chapterNumbers ?? Object.keys(state.perChapter).map(Number)
  const targets = [...new Set(rawTargets)].sort((a, b) => a - b)
  const eligibleStatuses = new Set<BookOptimizationChapterStatus>(
    options.allowManualReview ? ["ready", "manual_review"] : ["ready"],
  )

  const phase1 = await prepareAcceptCandidates(projectPath, state, targets, eligibleStatuses, findChapter, options.signal)
  let skipped = phase1.skipped
  const conflicts = phase1.conflicts
  const errors = phase1.errors
  const acceptedChapters: AcceptedChapterRecord[] = []

  let writeError: unknown = null
  try {
    if (phase1.prepared.length > 0) {
      const phase2 = await commitPreparedChapterWrites({
        projectPath,
        prepared: phase1.prepared,
        totalTargets: targets.length,
        readText,
        writeAtomic,
        now,
        signal: options.signal,
        onProgress: options.onProgress,
        conflicts,
        errors,
        acceptedChapters,
      })
      skipped += phase2.skipped
    }
  } catch (err) {
    writeError = err
  } finally {
    if (acceptedChapters.length > 0) {
      invalidateCache(projectPath)
      const acceptedPaths = acceptedChapters.map((c) => c.filePath)
      try {
        await syncFts(projectPath, acceptedPaths)
      } catch (ftsErr) {
        logger.warn("book-optimization", "syncWikiFtsAfterWrite failed (non-fatal)", {
          projectPath,
          acceptedCount: acceptedPaths.length,
          error: toErrorMessage(ftsErr),
        })
      }
    }
  }

  const shouldIngest = options.ingestAfterAccept ?? state.policy.ingestAfterAccept
  let ingestResults: BookOptimizationAcceptResult["ingestResults"] = []

  if (acceptedChapters.length > 0) {
    const saveAccepted = persistAcceptedChapterStates(projectPath, state.batchId, acceptedChapters, now)
    if (writeError !== null) {
      await saveAccepted.catch((saveErr) => {
        logger.warn("book-optimization", "persistAcceptedChapterStates failed after partial accept error", {
          projectPath,
          error: toErrorMessage(saveErr),
        })
      })
    } else {
      await saveAccepted
    }

    if (shouldIngest) {
      const runAndPersistIngest = async () => {
        const outcome = await runSequentialPostAcceptIngest(projectPath, acceptedChapters, options, runIngest, now)
        ingestResults = outcome.ingestResults
        await persistIngestOutcomes(projectPath, state.batchId, outcome.appliedUpdates, now)
      }
      if (writeError !== null) {
        await runAndPersistIngest().catch((ingestErr) => {
          logger.warn("book-optimization", "post-accept ingest failed after partial accept error", {
            projectPath,
            error: toErrorMessage(ingestErr),
          })
        })
      } else {
        await runAndPersistIngest()
      }
    }
  }

  if (writeError !== null) {
    throw writeError
  }

  return { accepted: acceptedChapters.length, skipped, conflicts, ingestResults, errors }
}

/** 驳回单章优化草稿（保留工件供审计，绝不改动原章）。 */
export async function rejectBookOptimizationDraft(
  projectPath: string,
  chapterNumber: number,
): Promise<boolean> {
  const updated = await updateBookOptimizationState(projectPath, (current) => {
    if (!current) return null
    const chapter = current.perChapter[chapterNumber]
    if (!chapter || (chapter.status !== "ready" && chapter.status !== "manual_review")) {
      return null
    }
    const timestamp = defaultNow()
    return {
      ...current,
      perChapter: {
        ...current.perChapter,
        [chapterNumber]: {
          ...chapter,
          status: "rejected",
          updatedAt: timestamp,
        },
      },
      updatedAt: timestamp,
    }
  })
  return updated !== null
}

const DISCARD_DELETE_CONCURRENCY = 6

/** 丢弃当前整书优化批次并清理草稿工件。 */
export async function discardBookOptimizationBatch(projectPath: string): Promise<boolean> {
  let chaptersToDelete: number[] = []
  const updated = await updateBookOptimizationState(projectPath, (current) => {
    if (!current) return null
    chaptersToDelete = Object.keys(current.perChapter).map(Number)
    return {
      ...current,
      phase: "idle",
      queue: [],
      perChapter: {},
      updatedAt: defaultNow(),
    }
  })
  if (!updated) return false
  const validChapters = chaptersToDelete.filter((n) => Number.isSafeInteger(n) && n > 0)
  if (validChapters.length > 0) {
    let cursor = 0
    const workerCount = Math.min(DISCARD_DELETE_CONCURRENCY, validChapters.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < validChapters.length) {
          const chapterNumber = validChapters[cursor++]!
          const draftPath = bookOptimizationDraftPath(projectPath, chapterNumber)
          try {
            await deleteFile(draftPath)
          } catch (err) {
            if (!isFileNotFoundError(err)) {
              logger.warn("book-optimization", "discard draft file delete failed", {
                projectPath,
                chapterNumber,
                path: draftPath,
                error: toErrorMessage(err),
              })
            }
          }
        }
      }),
    )
  }
  await clearBookOptimizationDrafts(projectPath)
  return true
}
