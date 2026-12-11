// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Workbench read-only 3-state status projection derived strictly from
 * `.novel/status.json` (`loadNovelSessionStatus`) and `wiki/chapters/` listing.
 * Never creates or writes a second session status file.
 */

import { listDirectory } from "@/commands/fs"
import { flattenMdFiles } from "./knowledge-tree-helpers"
import { extractChapterNumber, parseChapterOrdinal } from "@/lib/novel/chapter"
import { loadNovelSessionStatus, type NovelSessionStatus } from "@/lib/novel/control-plane"
import { isTauri } from "@/lib/platform"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

export interface WorkbenchStatusProjectionPreloaded {
  readonly status?: NovelSessionStatus | null | Promise<NovelSessionStatus | null>
  readonly chapterEntries?: FileNode[] | Promise<FileNode[]>
}

export interface WorkbenchStatusProjectionDeps {
  readonly isTauri?: () => boolean
  readonly loadNovelSessionStatus?: (projectPath: string) => Promise<NovelSessionStatus | null>
  readonly listDirectory?: (dirPath: string) => Promise<FileNode[]>
}

export type WorkbenchBookStage = "no_project" | "new_book" | "imported_book" | "active_serial"
export type WorkbenchChapterGateState = "pass" | "repair" | "draft" | "none"

export interface WorkbenchChapterGateMeta {
  readonly gateState: WorkbenchChapterGateState
  readonly score: number | null
}

export interface WorkbenchReviewSummary {
  readonly passedChapters: number
  readonly pendingDraftChapters: number
  readonly repairChapters: number
  readonly hasPendingDraft: boolean
  readonly pendingDraftStatus: string | null
}

type BookOptimizationPerChapterMap = NonNullable<
  NonNullable<NovelSessionStatus["book_optimization"]>["perChapter"]
>
export type WorkbenchOptimizationChapterEntry = BookOptimizationPerChapterMap[number]

export interface WorkbenchStatusProjection {
  readonly stage: WorkbenchBookStage
  readonly chapterCount: number
  readonly latestChapterNumber: number | null
  readonly hasPendingDraft: boolean
  readonly pendingDraftStatus: string | null
  readonly hasOptimizationBaseline: boolean
  readonly loaded: boolean
}

const CN_EPISODE_RE = /第\s*(\d+)\s*话/
const PREFIXED_CHAPTER_RE = /(?:^|[^a-z])ch(?:apter)?[-_ ]?(\d+)/i
const SHORT_CHAPTER_RE = /(?:^|[^a-z])c[-_ ]?(\d+)/i

/** 判断文件名是否为工作台有效正文 Markdown（排除 index.md / readme.md，大小写不敏感）。 */
export function isWorkbenchContentMdFile(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  return lower.endsWith(".md") && lower !== "index.md" && lower !== "readme.md"
}

/** 统计工作台有效正文 Markdown 文件数量（单一过滤真源）。 */
export function countWorkbenchContentMdFiles(fileNames: readonly string[]): number {
  let count = 0
  for (const name of fileNames) {
    if (isWorkbenchContentMdFile(name)) count += 1
  }
  return count
}

/**
 * 解析工作台章节文件名中的正整数章号（单一真源）：
 * - 复用 `@/lib/novel/chapter` 的 `parseChapterOrdinal`（中文/阿拉伯序数）与 `extractChapterNumber`；
 * - 优先识别显式 `第N话`、`ch(apter)-N`、`c-N` 标识，避免卷号抢占章号。
 */
export function parseWorkbenchChapterNumber(fileName: string): number | null {
  if (!isWorkbenchContentMdFile(fileName)) return null
  const ordinal = parseChapterOrdinal(fileName)
  if (ordinal !== null && Number.isFinite(ordinal) && ordinal > 0) return ordinal
  const episodeMatch = fileName.match(CN_EPISODE_RE)
  if (episodeMatch?.[1]) {
    const parsed = Number.parseInt(episodeMatch[1], 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  const prefixedMatch = fileName.match(PREFIXED_CHAPTER_RE) ?? fileName.match(SHORT_CHAPTER_RE)
  if (prefixedMatch?.[1]) {
    const parsed = Number.parseInt(prefixedMatch[1], 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  const extracted = extractChapterNumber(fileName)
  return extracted !== null && Number.isFinite(extracted) && extracted > 0 ? extracted : null
}

/** 判断 `book_optimization` 是否存在有效基线（排除已丢弃/空的 `{ phase: "idle", queue: [], perChapter: {} }`）。 */
export function hasActiveBookOptimizationBaseline(
  opt: NovelSessionStatus["book_optimization"] | null | undefined,
): boolean {
  if (!opt || typeof opt !== "object") return false
  const queueCount = Array.isArray(opt.queue) ? opt.queue.length : 0
  const perChapterCount =
    opt.perChapter && typeof opt.perChapter === "object"
      ? Object.keys(opt.perChapter).length
      : 0
  if (queueCount > 0 || perChapterCount > 0) return true
  if (typeof opt.phase === "string") {
    return opt.phase !== "idle"
  }
  if ("queue" in opt || "perChapter" in opt) return false
  return Object.keys(opt).length > 0
}

/** 单一真源：将 `book_optimization.perChapter[n]` 归类为 pass / draft / repair / none 与分数。 */
export function classifyBookOptimizationChapterGate(
  entry: WorkbenchOptimizationChapterEntry | null | undefined,
): WorkbenchChapterGateMeta {
  if (!entry) return { gateState: "none", score: null }
  const snap = entry.after ?? entry.before
  const score = typeof snap?.sixDimMedian === "number" ? snap.sixDimMedian : null
  if (entry.status === "accepted" || (entry.status === "passed" && snap?.overallPassed !== false)) {
    return { gateState: "pass", score }
  }
  if (entry.status === "ready") {
    return { gateState: "draft", score }
  }
  if (
    entry.status === "failed" ||
    entry.status === "rejected" ||
    entry.status === "manual_review" ||
    snap?.overallPassed === false
  ) {
    return { gateState: "repair", score }
  }
  return { gateState: "none", score }
}

/** 单一真源：汇总会话审查进度与待采纳草稿状态（统一顶层 `draft` 与 `book_optimization.perChapter[*].status === "ready"`）。 */
export function summarizeWorkbenchReviewStatus(
  status: NovelSessionStatus | null,
): WorkbenchReviewSummary {
  let passedChapters = 0
  let pendingDraftChapters = 0
  let repairChapters = 0
  const perChapter = status?.book_optimization?.perChapter
  if (perChapter) {
    for (const entry of Object.values(perChapter)) {
      const { gateState } = classifyBookOptimizationChapterGate(entry)
      if (gateState === "pass") passedChapters += 1
      else if (gateState === "draft") pendingDraftChapters += 1
      else if (gateState === "repair") repairChapters += 1
    }
  }
  const rawDraftStatus = status?.draft?.draft_status ?? null
  const topPending = rawDraftStatus === "pending" || rawDraftStatus === "ready"
  const hasPendingDraft = topPending || pendingDraftChapters > 0
  const pendingDraftStatus = topPending ? rawDraftStatus : pendingDraftChapters > 0 ? "ready" : null
  return {
    passedChapters,
    pendingDraftChapters,
    repairChapters,
    hasPendingDraft,
    pendingDraftStatus,
  }
}

function hasActiveSerialSignals(status: NovelSessionStatus | null): boolean {
  if (!status) return false
  if (hasActiveBookOptimizationBaseline(status.book_optimization)) return true
  if (status.dimension_results && Object.keys(status.dimension_results).length > 0) return true
  if (status.draft?.accepted_at || status.draft?.draft_status === "pending" || status.draft?.draft_status === "ready") {
    return true
  }
  if (status.current_task?.chapter_number && status.current_task.chapter_number > 0) return true
  return status.status === "running" || status.status === "paused" || status.status === "completed"
}

export function deriveWorkbenchStatusProjection(args: {
  hasProject: boolean
  status: NovelSessionStatus | null
  chapterFileNames: readonly string[]
  loaded: boolean
}): WorkbenchStatusProjection {
  const { hasProject, status, chapterFileNames, loaded } = args
  if (!hasProject) {
    return {
      stage: "no_project",
      chapterCount: 0,
      latestChapterNumber: null,
      hasPendingDraft: false,
      pendingDraftStatus: null,
      hasOptimizationBaseline: false,
      loaded,
    }
  }

  const mdChapters = chapterFileNames.filter(isWorkbenchContentMdFile)
  const parsedNumbers = mdChapters
    .map(parseWorkbenchChapterNumber)
    .filter((num): num is number => num !== null)
  const maxParsed = parsedNumbers.length > 0 ? Math.max(...parsedNumbers) : null
  const statusChapter = status?.current_task?.chapter_number
  const latestChapterNumber =
    typeof statusChapter === "number" && statusChapter > 0
      ? Math.max(statusChapter, maxParsed ?? 0)
      : maxParsed

  const review = summarizeWorkbenchReviewStatus(status)
  const { hasPendingDraft, pendingDraftStatus } = review
  const hasOptimizationBaseline = hasActiveBookOptimizationBaseline(status?.book_optimization)

  if (!loaded) {
    return {
      stage: "active_serial",
      chapterCount: mdChapters.length,
      latestChapterNumber,
      hasPendingDraft,
      pendingDraftStatus,
      hasOptimizationBaseline,
      loaded: false,
    }
  }

  if (mdChapters.length === 0) {
    return {
      stage: "new_book",
      chapterCount: 0,
      latestChapterNumber: null,
      hasPendingDraft,
      pendingDraftStatus,
      hasOptimizationBaseline,
      loaded: true,
    }
  }

  const stage: WorkbenchBookStage = hasActiveSerialSignals(status) ? "active_serial" : "imported_book"
  return {
    stage,
    chapterCount: mdChapters.length,
    latestChapterNumber,
    hasPendingDraft,
    pendingDraftStatus,
    hasOptimizationBaseline,
    loaded: true,
  }
}

export async function loadWorkbenchStatusProjection(
  projectPath: string,
  preloaded?: WorkbenchStatusProjectionPreloaded,
  deps?: WorkbenchStatusProjectionDeps,
): Promise<WorkbenchStatusProjection> {
  const normalized = normalizePath(projectPath).trim()
  if (!normalized) {
    return deriveWorkbenchStatusProjection({
      hasProject: false,
      status: null,
      chapterFileNames: [],
      loaded: true,
    })
  }
  const checkIsTauri = deps?.isTauri ?? isTauri
  if (!checkIsTauri()) {
    return deriveWorkbenchStatusProjection({
      hasProject: true,
      status: null,
      chapterFileNames: [],
      loaded: false,
    })
  }
  const fetchStatus = deps?.loadNovelSessionStatus ?? loadNovelSessionStatus
  const fetchDirectory = deps?.listDirectory ?? listDirectory
  const [status, chapterEntries] = await Promise.all([
    preloaded?.status !== undefined
      ? Promise.resolve(preloaded.status).catch((error: unknown) => {
          logger.warn("[workbench-status] preloaded status failed", toErrorMessage(error))
          return null
        })
      : fetchStatus(normalized).catch((error: unknown) => {
          logger.warn("[workbench-status] loadNovelSessionStatus failed", toErrorMessage(error))
          return null
        }),
    preloaded?.chapterEntries !== undefined
      ? Promise.resolve(preloaded.chapterEntries).catch((error: unknown) => {
          logger.warn("[workbench-status] preloaded chapterEntries failed", toErrorMessage(error))
          return []
        })
      : fetchDirectory(`${normalized}/wiki/chapters`).catch((error: unknown) => {
          logger.warn("[workbench-status] listDirectory chapters failed", toErrorMessage(error))
          return []
        }),
  ])
  const chapterFileNames = flattenMdFiles(chapterEntries).map((entry) => entry.name)
  return deriveWorkbenchStatusProjection({
    hasProject: true,
    status,
    chapterFileNames,
    loaded: true,
  })
}
