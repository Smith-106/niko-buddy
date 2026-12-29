// SPDX-License-Identifier: GPL-3.0-only
// Book analysis task lifecycle store — manages ingestion, character extraction and recognition.

import { create } from "zustand"
import i18n from "@/i18n"
import type { BookAnalysisTask, BookAnalysisConfig, BookAnalysisProgress, BookAnalysisMetadata, BookAnalysisResult, ExtractedCharacter, CharacterSkill, RecognizedCharacter, BookStyleProfile } from "@/lib/novel/character"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"

type BookAnalysisChapterSummary = NonNullable<BookAnalysisTask["chapters"]>[number]

/** Async/sync runner invoked by `retryTask` to execute a retried book analysis task. */
export type BookAnalysisRetryExecutor = (task: BookAnalysisTask) => Promise<void> | void

/** Result of retrying a failed book analysis task. */
export type RetryTaskResult =
  | { ok: true; taskId: string }
  | {
      ok: false
      reason:
        | "task_not_found"
        | "not_error_status"
        | "already_running"
        | "missing_source"
        | "no_executor"
        | "executor_failed"
      error?: string
    }

interface RegisteredRetryExecutor {
  id: number
  executor: BookAnalysisRetryExecutor
}

let retryExecutorSeq = 0
const retryExecutorStack: RegisteredRetryExecutor[] = []

/**
 * Registers a LIFO retry executor for `useBookAnalysisStore.retryTask`.
 * Returns an unregister callback that removes only this registration.
 */
export function registerBookAnalysisRetryExecutor(
  executor: BookAnalysisRetryExecutor,
): () => void {
  const id = ++retryExecutorSeq
  retryExecutorStack.push({ id, executor })
  return () => {
    const idx = retryExecutorStack.findIndex((entry) => entry.id === id)
    if (idx >= 0) retryExecutorStack.splice(idx, 1)
  }
}

function getActiveRetryExecutor(): BookAnalysisRetryExecutor | null {
  const top = retryExecutorStack[retryExecutorStack.length - 1]
  return top ? top.executor : null
}

/** Full state surface for the book analysis feature. */
export interface BookAnalysisState {
  tasks: BookAnalysisTask[]
  currentTaskId: string | null
  selectedResultPath: string | null
  currentResult: BookAnalysisResult | null
  showResultViewer: boolean

  // Character recognition state (feature/character-recognition-and-simple-mode)
  recognitionStatus: "idle" | "heuristic" | "llm_scoring" | "llm_recognizing" | "done" | "error"
  recognizedCharacters: RecognizedCharacter[]
  selectedCharacterIds: string[]
  recognitionError?: string

  // Task lifecycle
  startTask: (projectPath: string, config: BookAnalysisConfig, abortController?: AbortController) => string
  updateTaskBookData: (taskId: string, bookId: string, chapters: BookAnalysisChapterSummary[], bookPath?: string) => void
  updateTaskProgress: (taskId: string, progress: Partial<BookAnalysisProgress>) => void
  updateTaskMetadata: (taskId: string, metadata: BookAnalysisMetadata) => void
  updateTaskCharacters: (taskId: string, characters: ExtractedCharacter[]) => void
  updateTaskSkills: (taskId: string, skills: CharacterSkill[]) => void
  updateTaskStyleProfile: (taskId: string, styleProfile: BookStyleProfile) => void
  pauseTask: (taskId: string) => void
  resumeTask: (taskId: string) => void
  cancelTask: (taskId: string) => void
  completeTask: (taskId: string) => void
  errorTask: (taskId: string, error: string) => void
  registerRetryExecutor: (executor: BookAnalysisRetryExecutor) => () => void
  retryTask: (taskId: string) => RetryTaskResult
  removeTask: (taskId: string) => void

  // Result viewer
  setSelectedResult: (projectPath: string | null) => void
  setCurrentResult: (result: BookAnalysisResult | null) => void
  setShowResultViewer: (show: boolean) => void

  // Sidebar book selection
  selectedLibraryBookId: string | null
  setSelectedLibraryBookId: (id: string | null) => void

  // Sidebar refresh trigger
  sidebarRefreshCounter: number
  triggerSidebarRefresh: () => void

  // Recognition completion pending signal
  pendingRecognitionTaskId: string | null
  requestReopenChapterSelection: (taskId: string) => void
  consumeReopenRequest: () => string | null

  // Character recognition actions
  setRecognitionStatus: (status: "idle" | "heuristic" | "llm_scoring" | "llm_recognizing" | "done" | "error") => void
  setRecognizedCharacters: (characters: RecognizedCharacter[]) => void
  setSelectedCharacterIds: (ids: string[]) => void
  setRecognitionError: (error?: string) => void
  clearRecognition: () => void

  // Query helpers
  getTask: (taskId: string) => BookAnalysisTask | null
  getTaskByProject: (projectPath: string) => BookAnalysisTask | null
  getCurrentTask: () => BookAnalysisTask | null
  hydrateTasks: (tasks: BookAnalysisTask[]) => void
  /** 中止全部活跃分析任务并重置全部项目相关状态，供跨项目切换时通过宿主端口调用。 */
  reset: () => void
}

/** Counter for unique task identifiers. */
let analysisSeq = 0

/**
 * Applies a patch to the task matching `taskId`, updating its
 * `updatedAt` timestamp. Returns the original state if no match.
 */
function patchTask(
  tasks: BookAnalysisTask[],
  taskId: string,
  patch: Partial<BookAnalysisTask>,
): BookAnalysisTask[] {
  return tasks.map((t) =>
    t.id === taskId ? { ...t, ...patch, updatedAt: Date.now() } : t
  )
}

/** Clears `currentTaskId` when it equals the given id, otherwise leaves it unchanged. */
function clearIfCurrent(currentTaskId: string | null, taskId: string): string | null {
  return currentTaskId === taskId ? null : currentTaskId
}

function markTaskCompletedIfActive(
  tasks: BookAnalysisTask[],
  taskId: string,
  now: number,
): BookAnalysisTask[] {
  return tasks.map((t) =>
    t.id === taskId && (t.status === "running" || t.status === "paused")
      ? { ...t, status: "completed", progress: { ...t.progress, stage: "completed", percentage: 100 }, completedAt: now, updatedAt: now }
      : t,
  )
}

/**
 * Zustand store managing the full book analysis lifecycle: file reading,
 * chapter extraction, character/skill recognition, style profiling, and
 * result viewer state. Supports concurrent tasks across multiple projects.
 */
export const useBookAnalysisStore = create<BookAnalysisState>((set, get) => ({
  tasks: [],
  currentTaskId: null,
  selectedResultPath: null,
  currentResult: null,
  showResultViewer: false,

  selectedLibraryBookId: null,
  sidebarRefreshCounter: 0,

  recognitionStatus: "idle",
  recognizedCharacters: [],
  selectedCharacterIds: [],
  recognitionError: undefined,

  pendingRecognitionTaskId: null,

  startTask: (projectPath, config, abortController) => {
    const now = Date.now()
    const taskId = `book-analysis-${++analysisSeq}-${now}`
    const normalizedPath = normalizePath(projectPath)
    const bookId = `book-${now}`

    const task: BookAnalysisTask = {
      id: taskId,
      projectPath: normalizedPath,
      bookId,
      config,
      progress: {
        stage: "reading_file",
        stageLabel: i18n.t("bookAnalysis.store.stageReadingFile"),
        completed: 0,
        total: 100,
        percentage: 0,
      },
      status: "running",
      startedAt: now,
      updatedAt: now,
      abortController,
      chapters: [],
      characters: [],
      skills: [],
    }

    set((prev) => ({
      tasks: [task, ...prev.tasks],
      currentTaskId: taskId,
    }))
    return taskId
  },

  updateTaskBookData: (taskId, bookId, chapters, bookPath) => {
    const extra = bookPath ? { bookPath } : {}
    set((prev) => ({
      tasks: patchTask(prev.tasks, taskId, { bookId, chapters, ...extra }),
    }))
  },

  updateTaskProgress: (taskId, progressPatch) =>
    set((prev) => ({
      tasks: prev.tasks.map((t) =>
        t.id === taskId
          ? { ...t, progress: { ...t.progress, ...progressPatch }, updatedAt: Date.now() }
          : t
      ),
    })),

  updateTaskMetadata: (taskId, metadata) =>
    set((prev) => ({ tasks: patchTask(prev.tasks, taskId, { metadata }) })),

  updateTaskCharacters: (taskId, characters) =>
    set((prev) => ({ tasks: patchTask(prev.tasks, taskId, { characters }) })),

  updateTaskSkills: (taskId, skills) =>
    set((prev) => ({ tasks: patchTask(prev.tasks, taskId, { skills }) })),

  updateTaskStyleProfile: (taskId, styleProfile) =>
    set((prev) => ({ tasks: patchTask(prev.tasks, taskId, { styleProfile }) })),

  pauseTask: (taskId) =>
    set((prev) => ({ tasks: patchTask(prev.tasks, taskId, { status: "paused" }) })),

  resumeTask: (taskId) =>
    set((prev) => ({
      tasks: patchTask(prev.tasks, taskId, { status: "running" }),
      currentTaskId: taskId,
    })),

  cancelTask: (taskId) =>
    set((prev) => {
      const task = prev.tasks.find((t) => t.id === taskId)
      task?.abortController?.abort()
      return {
        tasks: prev.tasks.map((t) =>
          t.id === taskId
            ? { ...t, status: "error" as const, error: i18n.t("bookAnalysis.store.userCancelled"), updatedAt: Date.now() }
            : t
        ),
        currentTaskId: clearIfCurrent(prev.currentTaskId, taskId),
      }
    }),

  completeTask: (taskId) => {
    const now = Date.now()
    set((prev) => ({
      tasks: markTaskCompletedIfActive(prev.tasks, taskId, now),
      currentTaskId: clearIfCurrent(prev.currentTaskId, taskId),
    }))
  },

  errorTask: (taskId, error) =>
    set((prev) => ({
      tasks: prev.tasks.map((t) =>
        t.id === taskId
          ? { ...t, status: "error", error, progress: { ...t.progress, stage: "error" }, updatedAt: Date.now() }
          : t
      ),
      currentTaskId: clearIfCurrent(prev.currentTaskId, taskId),
    })),

  registerRetryExecutor: (executor) => registerBookAnalysisRetryExecutor(executor),

  retryTask: (taskId) => {
    const state = get()
    const task = state.tasks.find((t) => t.id === taskId)
    if (!task) return { ok: false, reason: "task_not_found" }
    if (task.status !== "error") return { ok: false, reason: "not_error_status" }
    // 同一项目已有 running 任务 → 拒绝重试，避免并发冲突
    const runningInProject = state.tasks.some(
      (t) => t.projectPath === task.projectPath && t.status === "running",
    )
    if (runningInProject) return { ok: false, reason: "already_running" }

    const sourcePath = task.config?.sourcePath?.trim()
    if (!sourcePath) {
      const errMsg = i18n.t("components.layout.bookAnalysisSidebarPanel.retryFailed")
      get().errorTask(task.id, errMsg)
      return { ok: false, reason: "missing_source", error: errMsg }
    }

    const executor = getActiveRetryExecutor()
    if (!executor) {
      const errMsg = i18n.t("components.layout.bookAnalysisSidebarPanel.retryFailed")
      get().errorTask(task.id, errMsg)
      return { ok: false, reason: "no_executor", error: errMsg }
    }

    // 复用旧 config 启动新任务；旧 error 任务保留（半成品 bookId 目录不清理）
    const controller = new AbortController()
    const nextConfig = sourcePath === task.config.sourcePath ? task.config : { ...task.config, sourcePath }
    const newTaskId = get().startTask(task.projectPath, nextConfig, controller)
    const newTask = get().getTask(newTaskId)
    if (!newTask) {
      return { ok: false, reason: "executor_failed" }
    }

    try {
      const pending = executor(newTask)
      if (pending && typeof (pending as Promise<unknown>).then === "function") {
        void Promise.resolve(pending).catch((err) => {
          const msg = toErrorMessage(err) || i18n.t("components.layout.bookAnalysisSidebarPanel.retryFailed")
          logger.warn("book-analysis-store", "retryTask executor failed", { taskId: newTaskId, error: msg })
          const latest = get().getTask(newTaskId)
          if (latest && latest.status === "running") {
            get().errorTask(newTaskId, msg)
          }
        })
      }
    } catch (err) {
      const msg = toErrorMessage(err) || i18n.t("components.layout.bookAnalysisSidebarPanel.retryFailed")
      get().errorTask(newTaskId, msg)
      return { ok: false, reason: "executor_failed", error: msg }
    }

    return { ok: true, taskId: newTaskId }
  },

  removeTask: (taskId) =>
    set((prev) => ({
      tasks: prev.tasks.filter((t) => t.id !== taskId),
      currentTaskId: clearIfCurrent(prev.currentTaskId, taskId),
    })),

  setSelectedResult: (projectPath) =>
    set({ selectedResultPath: projectPath ? normalizePath(projectPath) : null }),

  setCurrentResult: (result) => set({ currentResult: result }),
  setShowResultViewer: (visible) => set({ showResultViewer: visible }),

  setSelectedLibraryBookId: (bookId) => set({ selectedLibraryBookId: bookId }),
  triggerSidebarRefresh: () =>
    set((prev) => ({ sidebarRefreshCounter: prev.sidebarRefreshCounter + 1 })),

  requestReopenChapterSelection: (taskId) => set({ pendingRecognitionTaskId: taskId }),
  consumeReopenRequest: () => {
    const pending = get().pendingRecognitionTaskId
    set({ pendingRecognitionTaskId: null })
    return pending
  },

  setRecognitionStatus: (status) => set({ recognitionStatus: status }),
  setRecognizedCharacters: (characters) =>
    set({ recognizedCharacters: characters, recognitionStatus: "done" }),
  setSelectedCharacterIds: (ids) => set({ selectedCharacterIds: ids }),
  setRecognitionError: (error) => set({ recognitionError: error }),
  clearRecognition: () =>
    set({
      recognitionStatus: "idle",
      recognizedCharacters: [],
      selectedCharacterIds: [],
      recognitionError: undefined,
    }),

  getTask: (taskId) => get().tasks.find((t) => t.id === taskId) ?? null,

  getTaskByProject: (projectPath) => {
    const normalised = normalizePath(projectPath)
    const matches = get().tasks
      .filter((t) => t.projectPath === normalised)
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return matches[0] ?? null
  },

  getCurrentTask: () => {
    const { currentTaskId, tasks } = get()
    return currentTaskId ? tasks.find((t) => t.id === currentTaskId) ?? null : null
  },

  hydrateTasks: (tasks) => {
    // Replace any persisted task summaries (typically restored on startup).
    // Running/paused tasks are already remapped to an interrupted "error" status by the caller.
    set({ tasks })
  },

  reset: () => {
    for (const task of get().tasks) {
      task.abortController?.abort()
    }
    set({
      tasks: [],
      currentTaskId: null,
      selectedResultPath: null,
      currentResult: null,
      showResultViewer: false,
      selectedLibraryBookId: null,
      sidebarRefreshCounter: 0,
      recognitionStatus: "idle",
      recognizedCharacters: [],
      selectedCharacterIds: [],
      recognitionError: undefined,
      pendingRecognitionTaskId: null,
    })
  },
}))

export function isRestartInterruptedError(error?: string | null): boolean {
  if (!error) return false
  const zhKeyword = i18n.getFixedT("zh")("bookAnalysis.store.restartInterruptedKeyword")
  const activeKeyword = i18n.t("bookAnalysis.store.restartInterruptedKeyword")
  return error.includes(zhKeyword) || (Boolean(activeKeyword) && error.includes(activeKeyword))
}
