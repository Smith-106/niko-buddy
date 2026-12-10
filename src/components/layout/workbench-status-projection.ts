// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Workbench read-only 3-state status projection derived strictly from
 * `.novel/status.json` (`loadNovelSessionStatus`) and `wiki/chapters/` listing.
 * Never creates or writes a second session status file.
 */

import { listDirectory } from "@/commands/fs"
import { flattenMdFiles } from "./knowledge-tree-helpers"
import { loadNovelSessionStatus, type NovelSessionStatus } from "@/lib/novel/control-plane"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

export interface WorkbenchStatusProjectionPreloaded {
  readonly status?: NovelSessionStatus | null | Promise<NovelSessionStatus | null>
  readonly chapterEntries?: FileNode[] | Promise<FileNode[]>
}

export type WorkbenchBookStage = "no_project" | "new_book" | "imported_book" | "active_serial"

export interface WorkbenchStatusProjection {
  readonly stage: WorkbenchBookStage
  readonly chapterCount: number
  readonly latestChapterNumber: number | null
  readonly hasPendingDraft: boolean
  readonly pendingDraftStatus: string | null
  readonly hasOptimizationBaseline: boolean
  readonly loaded: boolean
}

const CHAPTER_NUMBER_RE = /(\d+)/

function parseChapterNumber(fileName: string): number | null {
  const lower = fileName.toLowerCase()
  if (!lower.endsWith(".md") || lower === "index.md" || lower === "readme.md") return null
  const match = fileName.match(CHAPTER_NUMBER_RE)
  if (!match) return null
  const parsed = Number.parseInt(match[1], 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function hasActiveSerialSignals(status: NovelSessionStatus | null): boolean {
  if (!status) return false
  if (status.book_optimization) return true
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

  const mdChapters = chapterFileNames.filter((name) => {
    const lower = name.toLowerCase()
    return lower.endsWith(".md") && lower !== "index.md" && lower !== "readme.md"
  })
  const parsedNumbers = mdChapters
    .map(parseChapterNumber)
    .filter((num): num is number => num !== null)
  const maxParsed = parsedNumbers.length > 0 ? Math.max(...parsedNumbers) : null
  const statusChapter = status?.current_task?.chapter_number
  const latestChapterNumber =
    typeof statusChapter === "number" && statusChapter > 0
      ? Math.max(statusChapter, maxParsed ?? 0)
      : maxParsed

  const draftStatus = status?.draft?.draft_status ?? null
  const hasPendingDraft = draftStatus === "pending" || draftStatus === "ready"
  const hasOptimizationBaseline = Boolean(status?.book_optimization)

  if (!loaded) {
    return {
      stage: "active_serial",
      chapterCount: mdChapters.length,
      latestChapterNumber,
      hasPendingDraft,
      pendingDraftStatus: hasPendingDraft ? draftStatus : null,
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
      pendingDraftStatus: hasPendingDraft ? draftStatus : null,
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
    pendingDraftStatus: hasPendingDraft ? draftStatus : null,
    hasOptimizationBaseline,
    loaded: true,
  }
}

export async function loadWorkbenchStatusProjection(
  projectPath: string,
  preloaded?: WorkbenchStatusProjectionPreloaded,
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
  const [status, chapterEntries] = await Promise.all([
    preloaded?.status !== undefined
      ? Promise.resolve(preloaded.status)
      : loadNovelSessionStatus(normalized).catch((error: unknown) => {
          logger.warn("[workbench-status] loadNovelSessionStatus failed", toErrorMessage(error))
          return null
        }),
    preloaded?.chapterEntries !== undefined
      ? Promise.resolve(preloaded.chapterEntries)
      : listDirectory(`${normalized}/wiki/chapters`).catch((error: unknown) => {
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
