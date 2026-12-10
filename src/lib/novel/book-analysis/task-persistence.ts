import { writeFileAtomic, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { getBookAnalysisStorePort } from "../host-port"
import { isDefaultMissingFileError } from "../projection-store"
import type { BookAnalysisTask } from "@/lib/novel/book-analysis/types"

const TASKS_FILE = ".niko-buddy/book-analysis-tasks.json"

function tasksFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${TASKS_FILE}`
}

/** Fields persisted to disk; volatile/large result fields are stripped (restored from per-book result dirs). */
type TaskSummary = Pick<
  BookAnalysisTask,
  | "id"
  | "projectPath"
  | "bookId"
  | "bookPath"
  | "config"
  | "metadata"
  | "progress"
  | "status"
  | "error"
  | "startedAt"
  | "updatedAt"
  | "chapters"
>

function toSummary(task: BookAnalysisTask): TaskSummary {
  return {
    id: task.id,
    projectPath: task.projectPath,
    bookId: task.bookId,
    bookPath: task.bookPath,
    config: task.config,
    metadata: task.metadata,
    progress: task.progress,
    status: task.status,
    error: task.error,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    chapters: task.chapters,
  }
}

/**
 * Loads persisted task summaries for a project.
 * Returns [] ONLY when the file does not exist; throws on non-ENOENT IO errors,
 * corrupt JSON, or non-array payloads so callers do not attach persistence and wipe disk state.
 */
export async function loadTaskSummaries(projectPath: string): Promise<BookAnalysisTask[]> {
  let raw: string
  try {
    raw = await readFile(tasksFilePath(projectPath))
  } catch (err) {
    if (isDefaultMissingFileError(err)) {
      return []
    }
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`book-analysis-tasks.json JSON 损坏，拒绝降级为空任务列表：${toErrorMessage(err)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error("book-analysis-tasks.json 根节点不是数组，拒绝降级为空任务列表")
  }
  return parsed as BookAnalysisTask[]
}

/** Subscribes to store changes and persists task summaries (debounced). Returns an unsubscribe function. */
export function attachTaskPersistence(projectPath: string): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  let previous = getBookAnalysisStorePort().getState()

  const unsubscribe = getBookAnalysisStorePort().subscribe((state) => {
    // Only persist if the task list reference changed.
    if (state.tasks === previous.tasks) {
      previous = state
      return
    }
    previous = state

    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      const summaries = state.tasks.map(toSummary)
      void writeFileAtomic(tasksFilePath(projectPath), JSON.stringify(summaries, null, 2)).catch((err) => {
        logger.warn("book-analysis-task-persistence", "failed to persist task summaries", {
          path: tasksFilePath(projectPath),
          error: toErrorMessage(err),
        })
      })
    }, 500)
  })

  return () => {
    if (timer) clearTimeout(timer)
    unsubscribe()
  }
}
