// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { memo, useState, useEffect, useMemo, useRef, useCallback, useId } from "react"
import {
  ChevronUp, ChevronDown, Loader2, CheckCircle2, AlertCircle,
  FileText, Users, Lightbulb, BookOpen, GitMerge, BarChart3, HelpCircle, Layout,
  RotateCcw, X, Clock,
} from "lucide-react"
import { useActivityStore, type ActivityItem } from "@/stores/activity-store"
import { useWikiStore } from "@/stores/wiki-store"
import { useFileSyncStore } from "@/stores/file-sync-store"
import { normalizePath, getFileName, isAbsolutePath } from "@/lib/path-utils"
import { getQueue, getQueueSummary, retryTask, cancelTask, cancelAllTasks, type IngestTask } from "@/lib/ingest-queue"
import {
  ignoreFileChangeTask,
  rescanProjectFiles,
  retryFileChangeTask,
  type FileChangeKind,
  type FileChangeStatus,
  type FileChangeTask,
} from "@/commands/file-sync"
import { useTranslation } from "react-i18next"
import { requestConfirm } from "@/lib/confirm-dialog"
import { logger, toErrorMessage } from "@/lib/utils"

const FS_PAGE_SIZE = 50

/** ③-5：watcher 启动错误含 Permission denied/Access denied/EACCES 时映射「目录无权限」文案。 */
function mapFileSyncError(raw: string | null | undefined, t: (key: string) => string): string {
  /* v8 ignore next -- 台账 activity-panel.tsx L29：两处调用点都带前置守卫（L269 `{fileSyncError && ...}`、L463 `task.status === "failed" && task.error && ...`），raw 恒非空 */
  if (!raw) return ""
  if (/Permission denied|Access denied|EACCES/i.test(raw)) return t("activity.dirPermissionDenied")
  if (/TypeError|Cannot read properties of undefined|__TAURI_INTERNALS__/i.test(raw)) {
    return t("activity.fileSyncUnavailable")
  }
  return raw
}

const FILE_TYPE_ICONS: Record<string, typeof FileText> = {
  sources: BookOpen,
  entities: Users,
  concepts: Lightbulb,
  queries: HelpCircle,
  synthesis: GitMerge,
  comparisons: BarChart3,
}

const FILE_TYPE_LABEL_KEYS: Record<string, string> = {
  sources: "activity.fileType.sources",
  entities: "activity.fileType.entities",
  concepts: "activity.fileType.concepts",
  queries: "activity.fileType.queries",
  synthesis: "activity.fileType.synthesis",
  comparisons: "activity.fileType.comparisons",
}

function getFileTypeInfo(path: string): { icon: typeof FileText; labelKey: string } {
  for (const [dir, icon] of Object.entries(FILE_TYPE_ICONS)) {
    if (path.includes(`/${dir}/`) || path.startsWith(`wiki/${dir}/`)) {
      /* v8 ignore next */
      return { icon, labelKey: FILE_TYPE_LABEL_KEYS[dir] ?? dir }
    }
  }
  if (path.includes("index.md")) return { icon: Layout, labelKey: "activity.fileType.index" }
  if (path.includes("log.md")) return { icon: FileText, labelKey: "activity.fileType.log" }
  return { icon: FileText, labelKey: "activity.fileType.file" }
}

function runFileSyncAction(
  promise: Promise<FileChangeTask[]>,
  setFileSyncTasks: (tasks: FileChangeTask[]) => void,
  message: string,
  meta: Record<string, unknown>,
): void {
  promise
    .then((tasks) => {
      setFileSyncTasks(tasks)
      useFileSyncStore.getState().setLastError(null)
    })
    .catch((err) => {
      logger.warn("activity-panel", message, { ...meta, error: toErrorMessage(err) })
      useFileSyncStore.getState().setLastError(String(err))
    })
}

interface IngestQueuePollState {
  tasks: IngestTask[]
  signature: string
}

function computeIngestQueueSignature(
  tasks: readonly IngestTask[],
  summary: ReturnType<typeof getQueueSummary>,
): string {
  let sig = `${summary.pending}|${summary.processing}|${summary.failed}|${summary.total}#${tasks.length}`
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i]
    sig += `;${task.id}|${task.status}|${task.sourcePath}|${task.folderContext ?? ""}|${task.error ?? ""}`
  }
  return sig
}

function readInitialIngestQueueState(): IngestQueuePollState {
  const raw = getQueue()
  return {
    tasks: raw.length > 0 ? [...raw] : [],
    signature: computeIngestQueueSignature(raw, getQueueSummary()),
  }
}

/** 仅当队列条目或统计签名真正变化时才更新状态，页面隐藏时自动暂停 1 Hz 轮询。 */
function usePolledIngestQueue(): IngestTask[] {
  const [state, setState] = useState<IngestQueuePollState>(readInitialIngestQueueState)

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null

    const syncQueue = () => {
      const raw = getQueue()
      const nextSignature = computeIngestQueueSignature(raw, getQueueSummary())
      setState((prev) => (prev.signature === nextSignature ? prev : { tasks: [...raw], signature: nextSignature }))
    }

    const stopPolling = () => {
      if (intervalId !== null) {
        clearInterval(intervalId)
        intervalId = null
      }
    }

    const startPolling = () => {
      if (intervalId !== null) return
      intervalId = setInterval(syncQueue, 1000)
    }

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.hidden) {
        stopPolling()
      } else {
        syncQueue()
        startPolling()
      }
    }

    if (typeof document === "undefined" || !document.hidden) {
      startPolling()
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange)
    }

    return () => {
      stopPolling()
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange)
      }
    }
  }, [])

  return state.tasks
}

function useActivityPanelDerived(
  items: readonly ActivityItem[],
  queueTasks: readonly IngestTask[],
  fileSyncTasks: readonly FileChangeTask[],
  fsKindFilter: FileChangeKind | "all",
  fsStatusFilter: FileChangeStatus | "all",
  fsPage: number,
) {
  const { runningCount, hasCompletedItems } = useMemo(() => {
    let running = 0
    let completed = false
    for (const item of items) {
      if (item.status === "running") running += 1
      else completed = true
    }
    return { runningCount: running, hasCompletedItems: completed }
  }, [items])

  const { fileSyncPending, fileSyncProcessing, fileSyncFailed } = useMemo(() => {
    let pending = 0
    let processing = 0
    let failed = 0
    for (const task of fileSyncTasks) {
      if (task.status === "pending") pending += 1
      else if (task.status === "processing") processing += 1
      else if (task.status === "failed") failed += 1
    }
    return { fileSyncPending: pending, fileSyncProcessing: processing, fileSyncFailed: failed }
  }, [fileSyncTasks])

  const { processingTasks, pendingTasks, failedTasks, processingTaskIdByFileName } = useMemo(() => {
    const processing: IngestTask[] = []
    const pending: IngestTask[] = []
    const failed: IngestTask[] = []
    const byName = new Map<string, string>()
    for (const task of queueTasks) {
      if (task.status === "processing") {
        processing.push(task)
        const name = getFileName(task.sourcePath)
        if (!byName.has(name)) byName.set(name, task.id)
      } else if (task.status === "pending") {
        pending.push(task)
      } else if (task.status === "failed") {
        failed.push(task)
      }
    }
    return { processingTasks: processing, pendingTasks: pending, failedTasks: failed, processingTaskIdByFileName: byName }
  }, [queueTasks])

  const { pageTasks, pageCount, safePage } = useMemo(() => {
    const filtered = fileSyncTasks.filter(
      (task) =>
        (fsKindFilter === "all" || task.kind === fsKindFilter) &&
        (fsStatusFilter === "all" || task.status === fsStatusFilter),
    )
    const pages = Math.max(1, Math.ceil(filtered.length / FS_PAGE_SIZE))
    const clampedPage = Math.min(fsPage, pages - 1)
    return {
      pageTasks: filtered.slice(clampedPage * FS_PAGE_SIZE, clampedPage * FS_PAGE_SIZE + FS_PAGE_SIZE),
      pageCount: pages,
      safePage: clampedPage,
    }
  }, [fileSyncTasks, fsKindFilter, fsStatusFilter, fsPage])

  return {
    runningCount,
    hasCompletedItems,
    fileSyncPending,
    fileSyncProcessing,
    fileSyncFailed,
    processingTasks,
    pendingTasks,
    failedTasks,
    processingTaskIdByFileName,
    pageTasks,
    pageCount,
    safePage,
  }
}

export function ActivityPanel() {
  const { t } = useTranslation()
  const items = useActivityStore((s) => s.items)
  const clearDone = useActivityStore((s) => s.clearDone)
  const project = useWikiStore((s) => s.project)
  const fileSyncTasks = useFileSyncStore((s) => s.tasks)
  const setFileSyncTasks = useFileSyncStore((s) => s.setTasks)
  const fileSyncError = useFileSyncStore((s) => s.lastError)
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  const queueTasks = usePolledIngestQueue()
  const [fsKindFilter, setFsKindFilter] = useState<FileChangeKind | "all">("all")
  const [fsStatusFilter, setFsStatusFilter] = useState<FileChangeStatus | "all">("all")
  const [fsPage, setFsPage] = useState(0)
  const prevRunningRef = useRef(0)
  const prevHasActivityRef = useRef(false)

  const hasItems = items.length > 0
  const queueSummary = getQueueSummary()
  const hasQueue = queueSummary.total > 0
  const hasFileSync = fileSyncTasks.length > 0 || Boolean(fileSyncError)
  const {
    runningCount,
    hasCompletedItems,
    fileSyncPending,
    fileSyncProcessing,
    fileSyncFailed,
    processingTasks,
    pendingTasks,
    failedTasks,
    processingTaskIdByFileName,
    pageTasks,
    pageCount,
    safePage,
  } = useActivityPanelDerived(items, queueTasks, fileSyncTasks, fsKindFilter, fsStatusFilter, fsPage)

  // All hooks must be before any conditional return.
  // retryTask / cancelTask / cancelAllTasks all operate on the currently
  // active project implicitly (via module-scoped state in ingest-queue.ts)
  // — they take NO projectPath argument. An earlier version passed one in
  // and the extra arg silently became "taskId", making retry a no-op for
  // every failed task. Keep this minimal.
  const handleIngestRetry = useCallback((taskId: string) => {
    if (!project) return
    retryTask(taskId)
  }, [project])

  const handleIngestCancel = useCallback((taskId: string) => {
    if (!project) return
    cancelTask(taskId)
  }, [project])

  const handleCancelAll = useCallback(async () => {
    if (!project) return
    const activeCount = queueSummary.pending + queueSummary.processing
    /* v8 ignore next */
    if (activeCount === 0) return
    if (!(await requestConfirm(
      t("activity.cancelAllConfirm", { count: activeCount }),
    ))) return
    cancelAllTasks()
  }, [project, queueSummary.pending, queueSummary.processing, t])

  const handleFileSyncRescan = useCallback(() => {
    if (!project) return
    const p = rescanProjectFiles(project.id, normalizePath(project.path), useWikiStore.getState().sourceWatchConfig).then((r) => (Array.isArray(r?.queue?.tasks) ? r.queue.tasks : []))
    runFileSyncAction(p, setFileSyncTasks, "file sync rescan failed", {})
  }, [project, setFileSyncTasks])

  const handleFileSyncRetry = useCallback((taskId: string) => {
    if (!project) return
    const p = retryFileChangeTask(project.id, normalizePath(project.path), taskId).then((q) => (Array.isArray(q?.tasks) ? q.tasks : []))
    runFileSyncAction(p, setFileSyncTasks, "file sync task retry failed", { taskId })
  }, [project, setFileSyncTasks])

  const handleFileSyncIgnore = useCallback((taskId: string) => {
    if (!project) return
    const p = ignoreFileChangeTask(project.id, normalizePath(project.path), taskId).then((q) => (Array.isArray(q?.tasks) ? q.tasks : []))
    runFileSyncAction(p, setFileSyncTasks, "file sync task ignore failed", { taskId })
  }, [project, setFileSyncTasks])

  // Auto-expand only on rising edge (0 -> active) so users can collapse freely
  useEffect(() => {
    const hasActivity = hasQueue || hasFileSync
    if ((runningCount > 0 && prevRunningRef.current === 0) || (hasActivity && !prevHasActivityRef.current)) {
      setExpanded(true)
    }
    prevRunningRef.current = runningCount
    prevHasActivityRef.current = hasActivity
  }, [runningCount, hasQueue, hasFileSync])

  if (!hasItems && !hasQueue && !hasFileSync) return null

  const latestItem = items[0]

  // Build status text
  let statusText = ""
  if (queueSummary.processing > 0 || queueSummary.pending > 0) {
    const done = queueSummary.total - queueSummary.pending - queueSummary.processing
    statusText = t("activity.queueStatus", { done, total: queueSummary.total })
    if (queueSummary.failed > 0) statusText += t("activity.failedSuffix", { count: queueSummary.failed })
  } else if (runningCount > 0) {
    statusText = t("activity.processing", { title: latestItem?.title ?? "..." })
  } else if (queueSummary.failed > 0) {
    statusText = t("activity.taskFailed", { count: queueSummary.failed })
  } else if (fileSyncProcessing > 0 || fileSyncPending > 0) {
    statusText = t("activity.fileSyncPendingStatus", { count: fileSyncProcessing + fileSyncPending })
  } else if (fileSyncFailed > 0) {
    statusText = t("activity.fileSyncFailedStatus", { count: fileSyncFailed })
  } else if (fileSyncError) {
    statusText = t("activity.fileSyncFailed")
  } else {
    statusText = t("activity.done", { title: latestItem?.title ?? t("activity.allTasksDone") })
  }

  const isActive = runningCount > 0 || queueSummary.processing > 0 || queueSummary.pending > 0 || fileSyncProcessing > 0 || fileSyncPending > 0

  return (
    <div className="border-t bg-muted/30">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        aria-controls={panelId}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {isActive ? (
          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
        ) : queueSummary.failed > 0 || fileSyncFailed > 0 || fileSyncError ? (
          <AlertCircle className="h-3 w-3 shrink-0 text-destructive" />
        ) : (
          <CheckCircle2 className="h-3 w-3 shrink-0 text-success" />
        )}
        <span className="flex-1 truncate text-left">{statusText}</span>
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <ChevronUp className="h-3 w-3 shrink-0" />
        )}
      </button>

      {expanded && (
        <div id={panelId} role="region" aria-label={t("activity.fileSync")} className="max-h-64 overflow-y-auto border-t">
          {hasFileSync && (
            <div className="border-b border-border/50 px-3 py-1.5">
              <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>{t("activity.fileSync")}</span>
                <button
                  type="button"
                  onClick={handleFileSyncRescan}
                  className="min-h-6 rounded px-2 py-0.5 text-xs hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  title={t("activity.rescanTitle")}
                >
                  {t("activity.rescan")}
                </button>
              </div>
              <div className="mb-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                <select
                  value={fsKindFilter}
                  onChange={(e) => { setFsKindFilter(e.target.value as FileChangeKind | "all"); setFsPage(0) }}
                  className="rounded border bg-background px-1 py-0.5"
                  title={t("activity.filterKind")}
                  aria-label={t("activity.filterKind")}
                >
                  <option value="all">{t("activity.filterAllKinds")}</option>
                  <option value="created">{t("activity.fsKind.created")}</option>
                  <option value="modified">{t("activity.fsKind.modified")}</option>
                  <option value="deleted">{t("activity.fsKind.deleted")}</option>
                </select>
                <select
                  value={fsStatusFilter}
                  onChange={(e) => { setFsStatusFilter(e.target.value as FileChangeStatus | "all"); setFsPage(0) }}
                  className="rounded border bg-background px-1 py-0.5"
                  title={t("activity.filterStatus")}
                  aria-label={t("activity.filterStatus")}
                >
                  <option value="all">{t("activity.filterAllStatus")}</option>
                  <option value="pending">{t("activity.fsStatus.pending")}</option>
                  <option value="processing">{t("activity.fsStatus.processing")}</option>
                  <option value="done">{t("activity.fsStatus.done")}</option>
                  <option value="failed">{t("activity.fsStatus.failed")}</option>
                  <option value="superseded">{t("activity.fsStatus.superseded")}</option>
                </select>
              </div>
              {fileSyncError && (
                <div className="mb-1 truncate text-xs text-destructive">{mapFileSyncError(fileSyncError, t)}</div>
              )}
              {pageTasks.map((task) => (
                <FileSyncRow
                  key={task.id}
                  task={task}
                  onRetry={handleFileSyncRetry}
                  onIgnore={handleFileSyncIgnore}
                />
              ))}
              {pageCount > 1 && (
                <div className="mt-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                  <button
                    type="button"
                    onClick={() => setFsPage(Math.max(0, safePage - 1))}
                    disabled={safePage <= 0}
                    className="min-h-6 rounded px-2 py-0.5 hover:bg-accent disabled:opacity-40"
                  >
                    {t("activity.prevPage")}
                  </button>
                  <span>{t("activity.pageInfo", { page: safePage + 1, total: pageCount })}</span>
                  <button
                    type="button"
                    onClick={() => setFsPage(Math.min(pageCount - 1, safePage + 1))}
                    disabled={safePage >= pageCount - 1}
                    className="min-h-6 rounded px-2 py-0.5 hover:bg-accent disabled:opacity-40"
                  >
                    {t("activity.nextPage")}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Queue progress bar */}
          {hasQueue && (queueSummary.processing > 0 || queueSummary.pending > 0) && (
            <div className="px-3 py-1.5 border-b border-border/50">
              <div className="flex items-center justify-between text-xs text-muted-foreground mb-1 gap-2">
                <span>{t("activity.ingestQueue")}</span>
                <span className="flex-1 text-right">
                  {t("activity.completedProgress", {
                    done: queueSummary.total - queueSummary.pending - queueSummary.processing,
                    total: queueSummary.total,
                  })}
                </span>
                {queueSummary.pending + queueSummary.processing >= 2 && (
                  <button
                    type="button"
                    onClick={handleCancelAll}
                    className="rounded px-1.5 py-0.5 text-xs text-destructive hover:bg-destructive/10"
                    title={t("activity.cancelAllTitle")}
                  >
                    {t("activity.cancelAll")}
                  </button>
                )}
              </div>
              <div
                role="progressbar"
                aria-label={t("activity.ingestQueue")}
                aria-valuemin={0}
                aria-valuemax={Math.max(queueSummary.total, 1)}
                aria-valuenow={Math.max(0, queueSummary.total - queueSummary.pending - queueSummary.processing)}
                className="h-1.5 rounded-full bg-muted overflow-hidden"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width]"
                  style={{ width: `${((queueSummary.total - queueSummary.pending - queueSummary.processing) / Math.max(queueSummary.total, 1)) * 100}%` }}
                />
              </div>
            </div>
          )}

          {/* Queue tasks */}
          {processingTasks.map((task) => (
            <QueueRow key={task.id} task={task} onRetry={handleIngestRetry} onCancel={handleIngestCancel} />
          ))}
          {pendingTasks.map((task) => (
            <QueueRow key={task.id} task={task} onRetry={handleIngestRetry} onCancel={handleIngestCancel} />
          ))}
          {failedTasks.map((task) => (
            <QueueRow key={task.id} task={task} onRetry={handleIngestRetry} onCancel={handleIngestCancel} />
          ))}

          {/* Activity items */}
          {items.map((item) => {
            const matchingTaskId = item.status === "running"
              ? processingTaskIdByFileName.get(item.title)
              : undefined
            return (
              <ActivityRow
                key={item.id}
                item={item}
                cancelTaskId={matchingTaskId}
                onCancelTask={handleIngestCancel}
              />
            )
          })}
          {hasCompletedItems && (
            <button
              type="button"
              onClick={clearDone}
              className="w-full px-3 py-1 text-center text-xs text-muted-foreground hover:underline"
            >
              {t("activity.clearCompleted")}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

const QueueRow = memo(function QueueRow({ task, onRetry, onCancel }: { task: IngestTask; onRetry: (id: string) => void; onCancel: (id: string) => void }) {
  const { t } = useTranslation()
  const fileName = getFileName(task.sourcePath)

  return (
    <div className="px-3 py-2 text-xs border-b border-border/50">
      <div className="flex items-center gap-2">
        <div className="shrink-0">
          {task.status === "processing" && <Loader2 className="h-3 w-3 animate-spin text-primary" />}
          {task.status === "pending" && <Clock className="h-3 w-3 text-muted-foreground" />}
          {task.status === "failed" && <AlertCircle className="h-3 w-3 text-destructive" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-medium truncate">{fileName}</div>
          {task.folderContext && (
            <div className="text-xs text-muted-foreground truncate">{task.folderContext}</div>
          )}
          {task.status === "failed" && task.error && (
            <div className="text-xs text-destructive mt-0.5 truncate">{task.error}</div>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {task.status === "failed" && (
            <button
              type="button"
              onClick={() => onRetry(task.id)}
              className="p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
              title={t("activity.retry")}
              aria-label={t("activity.retry")}
            >
              <RotateCcw className="h-3 w-3 shrink-0" />
            </button>
          )}
          {(task.status === "pending" || task.status === "processing") && (
            <button
              type="button"
              onClick={() => onCancel(task.id)}
              className="p-0.5 rounded hover:bg-destructive/20 text-muted-foreground hover:text-destructive"
              title={t("activity.cancel")}
              aria-label={t("activity.cancel")}
            >
              <X className="h-3 w-3 shrink-0" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
})

const FileSyncRow = memo(function FileSyncRow({ task, onRetry, onIgnore }: { task: FileChangeTask; onRetry: (id: string) => void; onIgnore: (id: string) => void }) {
  const { t } = useTranslation()
  const fileName = getFileName(task.path)
  const kindLabel = t(`activity.fsKind.${task.kind}`)
  // v2.8 P1-3：冲突提示——处理中文件被外部修改（needsRerun）或任务被新变更取代（superseded）
  const isConflict = task.status === "superseded" || (task.status === "processing" && task.needsRerun)

  return (
    <div className="py-1.5 text-xs">
      <div className="flex items-center gap-2">
        <div className="shrink-0">
          {task.status === "processing" && <Loader2 className="h-3 w-3 animate-spin text-primary" />}
          {task.status === "pending" && <Clock className="h-3 w-3 text-muted-foreground" />}
          {task.status === "failed" && <AlertCircle className="h-3 w-3 text-destructive" />}
          {task.status === "superseded" && <GitMerge className="h-3 w-3 text-warning" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{fileName}</div>
          <div className="truncate text-xs text-muted-foreground">{kindLabel} - {task.path}</div>
          {task.status === "failed" && task.error && (
            <div className="mt-0.5 truncate text-xs text-destructive">{mapFileSyncError(task.error, t)}</div>
          )}
          {isConflict && (
            <div className="mt-0.5 text-xs text-warning-foreground">
              {task.status === "superseded"
                ? t("activity.fileSyncSuperseded")
                : t("activity.fileSyncConflict")}
            </div>
          )}
        </div>
        {task.status === "failed" && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => onRetry(task.id)}
              className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              title={t("activity.retry")}
              aria-label={t("activity.retry")}
            >
              <RotateCcw className="h-3 w-3 shrink-0" />
            </button>
            <button
              type="button"
              onClick={() => onIgnore(task.id)}
              className="rounded p-0.5 text-muted-foreground hover:bg-destructive/20 hover:text-destructive"
              title={t("activity.ignore")}
              aria-label={t("activity.ignore")}
            >
              <X className="h-3 w-3 shrink-0" />
            </button>
          </div>
        )}
      </div>
    </div>
  )
})

const ActivityRow = memo(function ActivityRow({ item, cancelTaskId, onCancelTask }: { item: ActivityItem; cancelTaskId?: string; onCancelTask: (id: string) => void }) {
  const { t } = useTranslation()
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const project = useWikiStore((s) => s.project)

  const handleFileClick = useCallback((filePath: string) => {
    if (!project) return
    const pp = normalizePath(project.path)
    const fullPath = isAbsolutePath(filePath)
      ? normalizePath(filePath)
      : `${pp}/${filePath}`
    setSelectedFile(fullPath)
  }, [project, setSelectedFile])

  return (
    <div className="px-3 py-2 text-xs border-b border-border/50 last:border-b-0">
      <div className="flex items-start gap-2">
        <div className="mt-0.5 shrink-0">
          {item.status === "running" && <Loader2 className="h-3 w-3 animate-spin text-primary" />}
          {item.status === "done" && <CheckCircle2 className="h-3 w-3 text-success" />}
          {item.status === "error" && <AlertCircle className="h-3 w-3 text-destructive" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{item.title}</div>
          <div className="text-muted-foreground mt-0.5 break-words">{item.detail}</div>
        </div>
        {item.status === "running" && cancelTaskId && (
          <button
            type="button"
            onClick={() => onCancelTask(cancelTaskId)}
            className="shrink-0 p-0.5 rounded hover:bg-destructive/20 text-muted-foreground hover:text-destructive"
            title={t("activity.cancel")}
            aria-label={t("activity.cancel")}
          >
            <X className="h-3 w-3 shrink-0" />
          </button>
        )}
      </div>

      {/* File list with types */}
      {item.filesWritten.length > 0 && item.status === "done" && (
        <div className="mt-1.5 ml-5 flex flex-col gap-0.5">
          {item.filesWritten.map((filePath) => {
            const { icon: Icon, labelKey } = getFileTypeInfo(filePath)
            const fileName = getFileName(filePath)
            return (
              <button
                key={filePath}
                type="button"
                onClick={() => handleFileClick(filePath)}
                className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-muted-foreground hover:bg-accent/50 hover:text-foreground transition-colors"
              >
                <Icon className="h-3 w-3 shrink-0" />
                <span className="text-xs font-medium text-muted-foreground w-14 shrink-0">{t(labelKey)}</span>
                <span className="min-w-0 truncate">{fileName}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
})
