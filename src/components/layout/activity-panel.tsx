// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useState, useEffect, useRef, useCallback, useId } from "react"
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

const FS_PAGE_SIZE = 50

/** ③-5：watcher 启动错误含 Permission denied/Access denied/EACCES 时映射「目录无权限」文案。 */
function mapFileSyncError(raw: string | null | undefined): string {
  /* v8 ignore next -- 台账 activity-panel.tsx L29：两处调用点都带前置守卫（L269 `{fileSyncError && ...}`、L463 `task.status === "failed" && task.error && ...`），raw 恒非空 */
  if (!raw) return ""
  if (/Permission denied|Access denied|EACCES/i.test(raw)) return "目录无权限，无法监视该目录"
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

// 中文兜底（键已入 zh/en 双语语料，兜底防回退；镜像 FileSyncRow FILE_CHANGE_KIND_DEFAULT 模式）。
const FILE_TYPE_FALLBACK: Record<string, string> = {
  sources: "来源",
  entities: "实体",
  concepts: "概念",
  queries: "查询",
  synthesis: "综合",
  comparisons: "对比",
  index: "索引",
  log: "日志",
  file: "文件",
}

function getFileTypeInfo(path: string): { icon: typeof FileText; labelKey: string; fallback: string } {
  for (const [dir, icon] of Object.entries(FILE_TYPE_ICONS)) {
    if (path.includes(`/${dir}/`) || path.startsWith(`wiki/${dir}/`)) {
      /* v8 ignore next */
      return { icon, labelKey: FILE_TYPE_LABEL_KEYS[dir] ?? dir, fallback: FILE_TYPE_FALLBACK[dir] ?? dir }
    }
  }
  if (path.includes("index.md")) return { icon: Layout, labelKey: "activity.fileType.index", fallback: "索引" }
  if (path.includes("log.md")) return { icon: FileText, labelKey: "activity.fileType.log", fallback: "日志" }
  return { icon: FileText, labelKey: "activity.fileType.file", fallback: "文件" }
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
  const [queueTasks, setQueueTasks] = useState<IngestTask[]>([])
  const [fsKindFilter, setFsKindFilter] = useState<FileChangeKind | "all">("all")
  const [fsStatusFilter, setFsStatusFilter] = useState<FileChangeStatus | "all">("all")
  const [fsPage, setFsPage] = useState(0)
  const prevRunningRef = useRef(0)

  const runningCount = items.filter((i) => i.status === "running").length
  const hasItems = items.length > 0

  // Poll queue state
  useEffect(() => {
    const interval = setInterval(() => {
      setQueueTasks([...getQueue()])
    }, 1000)
    return () => clearInterval(interval)
  }, [])

  const queueSummary = getQueueSummary()
  const hasQueue = queueSummary.total > 0
  const hasFileSync = fileSyncTasks.length > 0 || Boolean(fileSyncError)
  const fileSyncPending = fileSyncTasks.filter((t) => t.status === "pending").length
  const fileSyncProcessing = fileSyncTasks.filter((t) => t.status === "processing").length
  const fileSyncFailed = fileSyncTasks.filter((t) => t.status === "failed").length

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
    rescanProjectFiles(project.id, normalizePath(project.path), useWikiStore.getState().sourceWatchConfig)
      .then((result) => {
        setFileSyncTasks(result.queue.tasks)
        useFileSyncStore.getState().setLastError(null)
      })
      .catch((err) => useFileSyncStore.getState().setLastError(String(err)))
  }, [project, setFileSyncTasks])

  const handleFileSyncRetry = useCallback((taskId: string) => {
    if (!project) return
    retryFileChangeTask(project.id, normalizePath(project.path), taskId)
      .then((queue) => {
        setFileSyncTasks(queue.tasks)
        useFileSyncStore.getState().setLastError(null)
      })
      .catch((err) => useFileSyncStore.getState().setLastError(String(err)))
  }, [project, setFileSyncTasks])

  const handleFileSyncIgnore = useCallback((taskId: string) => {
    if (!project) return
    ignoreFileChangeTask(project.id, normalizePath(project.path), taskId)
      .then((queue) => {
        setFileSyncTasks(queue.tasks)
        useFileSyncStore.getState().setLastError(null)
      })
      .catch((err) => useFileSyncStore.getState().setLastError(String(err)))
  }, [project, setFileSyncTasks])

  // Auto-expand when a new task starts running
  useEffect(() => {
    if (runningCount > 0 && prevRunningRef.current === 0) {
      setExpanded(true)
    }
    if ((hasQueue || hasFileSync) && !expanded) {
      setExpanded(true)
    }
    prevRunningRef.current = runningCount
  }, [runningCount, hasQueue, hasFileSync, expanded])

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
        <div id={panelId} role="region" aria-label={t("activity.fileSync", { defaultValue: "活动" })} className="max-h-64 overflow-y-auto border-t">
          {hasFileSync && (
            <div className="border-b border-border/50 px-3 py-1.5">
              <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>{t("activity.fileSync")}</span>
                <button
                  type="button"
                  onClick={handleFileSyncRescan}
                  className="rounded px-1.5 py-0.5 text-xs hover:bg-accent hover:text-foreground"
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
                  title={t("activity.filterKind", { defaultValue: "按类型筛选" })}
                  aria-label={t("activity.filterKind", { defaultValue: "按类型筛选" })}
                >
                  <option value="all">{t("activity.filterAllKinds", { defaultValue: "全部类型" })}</option>
                  <option value="created">{t("activity.fsKind.created", { defaultValue: "新建" })}</option>
                  <option value="modified">{t("activity.fsKind.modified", { defaultValue: "修改" })}</option>
                  <option value="deleted">{t("activity.fsKind.deleted", { defaultValue: "删除" })}</option>
                </select>
                <select
                  value={fsStatusFilter}
                  onChange={(e) => { setFsStatusFilter(e.target.value as FileChangeStatus | "all"); setFsPage(0) }}
                  className="rounded border bg-background px-1 py-0.5"
                  title={t("activity.filterStatus", { defaultValue: "按状态筛选" })}
                  aria-label={t("activity.filterStatus", { defaultValue: "按状态筛选" })}
                >
                  <option value="all">{t("activity.filterAllStatus", { defaultValue: "全部状态" })}</option>
                  <option value="pending">{t("activity.fsStatus.pending", { defaultValue: "待处理" })}</option>
                  <option value="processing">{t("activity.fsStatus.processing", { defaultValue: "处理中" })}</option>
                  <option value="done">{t("activity.fsStatus.done", { defaultValue: "完成" })}</option>
                  <option value="failed">{t("activity.fsStatus.failed", { defaultValue: "失败" })}</option>
                  <option value="superseded">{t("activity.fsStatus.superseded", { defaultValue: "已取代" })}</option>
                </select>
              </div>
              {fileSyncError && (
                <div className="mb-1 truncate text-xs text-destructive">{mapFileSyncError(fileSyncError)}</div>
              )}
              {(() => {
                const filtered = fileSyncTasks.filter(
                  (task) =>
                    (fsKindFilter === "all" || task.kind === fsKindFilter) &&
                    (fsStatusFilter === "all" || task.status === fsStatusFilter),
                )
                const pageCount = Math.max(1, Math.ceil(filtered.length / FS_PAGE_SIZE))
                const safePage = Math.min(fsPage, pageCount - 1)
                const pageTasks = filtered.slice(safePage * FS_PAGE_SIZE, safePage * FS_PAGE_SIZE + FS_PAGE_SIZE)
                return (
                  <>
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
                          className="rounded px-1.5 py-0.5 hover:bg-accent disabled:opacity-40"
                        >
                          {t("activity.prevPage", { defaultValue: "上一页" })}
                        </button>
                        <span>{t("activity.pageInfo", { page: safePage + 1, total: pageCount, defaultValue: `第 ${safePage + 1}/${pageCount} 页` })}</span>
                        <button
                          type="button"
                          onClick={() => setFsPage(Math.min(pageCount - 1, safePage + 1))}
                          disabled={safePage >= pageCount - 1}
                          className="rounded px-1.5 py-0.5 hover:bg-accent disabled:opacity-40"
                        >
                          {t("activity.nextPage", { defaultValue: "下一页" })}
                        </button>
                      </div>
                    )}
                  </>
                )
              })()}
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
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${((queueSummary.total - queueSummary.pending - queueSummary.processing) / Math.max(queueSummary.total, 1)) * 100}%` }}
                />
              </div>
            </div>
          )}

          {/* Queue tasks */}
          {queueTasks.filter((t) => t.status === "processing").map((task) => (
            <QueueRow key={task.id} task={task} onRetry={handleIngestRetry} onCancel={handleIngestCancel} />
          ))}
          {queueTasks.filter((t) => t.status === "pending").map((task) => (
            <QueueRow key={task.id} task={task} onRetry={handleIngestRetry} onCancel={handleIngestCancel} />
          ))}
          {queueTasks.filter((t) => t.status === "failed").map((task) => (
            <QueueRow key={task.id} task={task} onRetry={handleIngestRetry} onCancel={handleIngestCancel} />
          ))}

          {/* Activity items */}
          {items.map((item) => {
            // Find matching queue task for cancel button
            const matchingTask = item.status === "running"
              ? queueTasks.find((t) => t.status === "processing" && getFileName(t.sourcePath) === item.title)
              : undefined
            return (
              <ActivityRow
                key={item.id}
                item={item}
                onCancel={matchingTask ? () => handleIngestCancel(matchingTask.id) : undefined}
              />
            )
          })}
          {items.some((i) => i.status !== "running") && (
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

function QueueRow({ task, onRetry, onCancel }: { task: IngestTask; onRetry: (id: string) => void; onCancel: (id: string) => void }) {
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
}

const FILE_CHANGE_KIND_DEFAULT: Record<FileChangeTask["kind"], string> = {
  created: "新建",
  modified: "修改",
  deleted: "删除",
}

function FileSyncRow({ task, onRetry, onIgnore }: { task: FileChangeTask; onRetry: (id: string) => void; onIgnore: (id: string) => void }) {
  const { t } = useTranslation()
  const fileName = getFileName(task.path)
  // 旧实现用 `kind.charAt(0).toUpperCase() + slice(1)` 渲染英文枚举（Created/Modified/Deleted），
  // 中文界面里直接露英文；改走本地化键 + 中文兜底（键已入语料，兜底防回退）。
  const kindLabel = t(`activity.fsKind.${task.kind}`, {
    defaultValue: FILE_CHANGE_KIND_DEFAULT[task.kind],
  })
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
            <div className="mt-0.5 truncate text-xs text-destructive">{mapFileSyncError(task.error)}</div>
          )}
          {isConflict && (
            <div className="mt-0.5 text-xs text-warning-foreground">
              {task.status === "superseded"
                ? t("activity.fileSyncSuperseded", "文件在同步期间被外部修改，此任务已被新变更取代")
                : t("activity.fileSyncConflict", "文件在同步期间被外部修改，将自动重新同步")}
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
}

function ActivityRow({ item, onCancel }: { item: ActivityItem; onCancel?: () => void }) {
  const { t } = useTranslation()
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const project = useWikiStore((s) => s.project)

  function handleFileClick(filePath: string) {
    if (!project) return
    const pp = normalizePath(project.path)
    const fullPath = isAbsolutePath(filePath)
      ? normalizePath(filePath)
      : `${pp}/${filePath}`
    setSelectedFile(fullPath)
  }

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
        {item.status === "running" && onCancel && (
          <button
            type="button"
            onClick={onCancel}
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
            const { icon: Icon, labelKey, fallback } = getFileTypeInfo(filePath)
            const fileName = getFileName(filePath)
            return (
              <button
                key={filePath}
                type="button"
                onClick={() => handleFileClick(filePath)}
                className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-muted-foreground hover:bg-accent/50 hover:text-foreground transition-colors"
              >
                <Icon className="h-3 w-3 shrink-0" />
                <span className="text-xs font-medium text-muted-foreground w-14 shrink-0">{t(labelKey, { defaultValue: fallback })}</span>
                <span className="min-w-0 truncate">{fileName}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
