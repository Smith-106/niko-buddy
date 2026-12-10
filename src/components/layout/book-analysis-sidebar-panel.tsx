// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useShallow } from "zustand/react/shallow"
import { useWikiStore } from "@/stores/wiki-store"
import { useBookAnalysisStore, type BookAnalysisTask } from "@/stores/book-analysis-store"
import { Button } from "@/components/ui/button"
import { BookOpen, Trash2, RefreshCw, Loader2, Square, CheckCircle2, AlertTriangle, RotateCcw } from "lucide-react"
import { listDirectory, readFile, deleteFile } from "@/commands/fs"
import { joinPath, normalizePath, getFileName } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { listCharacterAuras } from "@/lib/novel/character"
import type { BookAnalysisMetadata } from "@/lib/novel/book-analysis"
import { PanelHeaderWithHelp } from "@/components/layout/panel-header-with-help"
import { requestConfirm } from "@/lib/confirm-dialog"
import { logger, toErrorMessage } from "@/lib/utils"

interface BookItem {
  id: string
  title: string
  author?: string
  totalChapters: number
  totalWords: number
  createdAt: number
  updatedAt: number
  charactersCount: number
  skillsCount: number
  path: string
}

async function countBookSubdirFiles(dirPath: string, suffix: string, bookId: string, kind: string): Promise<number> {
  try {
    const entries = await listDirectory(dirPath)
    return entries.filter((f) => !f.is_dir && f.name.endsWith(suffix)).length
  } catch (err) {
    logger.warn("BookAnalysisSidebar", `failed to list book ${kind} directory, assuming 0`, { bookId, error: toErrorMessage(err) })
    return 0
  }
}

const BOOK_LOAD_CONCURRENCY = 6

async function loadBookAnalysisItems(bookAnalysisDir: string): Promise<BookItem[]> {
  const items = await listDirectory(bookAnalysisDir)
  const bookDirs = items.filter((item) => item.is_dir && item.name.startsWith("book-"))
  if (bookDirs.length === 0) return []
  const results = new Array<BookItem | null>(bookDirs.length)
  let nextIndex = 0
  const workerCount = Math.min(BOOK_LOAD_CONCURRENCY, bookDirs.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < bookDirs.length) {
        const currentIndex = nextIndex
        nextIndex += 1
        const item = bookDirs[currentIndex]
        try {
          const metadataContent = await readFile(joinPath(item.path, "metadata.json"))
          const metadata: BookAnalysisMetadata = JSON.parse(metadataContent)
          const [charactersCount, skillsCount] = await Promise.all([
            countBookSubdirFiles(joinPath(item.path, "characters"), ".json", item.name, "characters"),
            countBookSubdirFiles(joinPath(item.path, "skills"), ".md", item.name, "skills"),
          ])
          results[currentIndex] = {
            id: item.name,
            title: metadata.title,
            author: metadata.author,
            totalChapters: metadata.totalChapters,
            totalWords: metadata.totalWords,
            createdAt: metadata.createdAt,
            updatedAt: metadata.updatedAt,
            charactersCount,
            skillsCount,
            path: item.path,
          }
        } catch (err) {
          console.error(`Failed to load book ${item.name}:`, err)
          results[currentIndex] = null
        }
      }
    }),
  )
  const bookItems: BookItem[] = []
  for (const item of results) {
    if (item) bookItems.push(item)
  }
  bookItems.sort((a, b) => b.updatedAt - a.updatedAt)
  return bookItems
}

const BookLibraryItemCard = memo(function BookLibraryItemCard({
  book,
  selected,
  auraCount,
  deleteLabel,
  onView,
  onDelete,
}: {
  book: BookItem
  selected: boolean
  auraCount: number
  deleteLabel: string
  onView: (book: BookItem) => void
  onDelete: (book: BookItem) => void
}) {
  return (
    <div
      className={`flex w-full items-start gap-2 rounded-lg border px-3 py-2 text-left text-sm transition ${
        selected
          ? "border-primary bg-primary/10"
          : "bg-background hover:bg-muted"
      }`}
    >
      <button
        type="button"
        onClick={() => onView(book)}
        className="flex min-w-0 flex-1 items-start gap-2 text-left"
      >
        <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{book.title}</span>
          {book.author && (
            <span className="block text-xs text-muted-foreground mt-0.5">
              {book.author}
            </span>
          )}
          <span className="mt-1 block text-xs tabular-nums text-muted-foreground">
            {book.totalChapters} 章 · {book.charactersCount} 角色 · {book.skillsCount} 技能
          </span>
          {auraCount > 0 && (
            <span className="mt-1 flex items-center gap-1 text-xs text-primary">
              <CheckCircle2 className="h-3 w-3 shrink-0" />
              已添加 {auraCount} 个灵魂
            </span>
          )}
        </span>
      </button>
      <button
        type="button"
        onClick={() => onDelete(book)}
        className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
        title={deleteLabel}
        aria-label={deleteLabel}
      >
        <Trash2 className="h-4 w-4 shrink-0" />
      </button>
    </div>
  )
})

const BookAnalysisTaskFooter = memo(function BookAnalysisTaskFooter({
  errorTasks,
  recognitionDoneTasks,
  runningTasks,
  onRetryTask,
  onReopenRecognition,
  onCancelTask,
}: {
  errorTasks: BookAnalysisTask[]
  recognitionDoneTasks: BookAnalysisTask[]
  runningTasks: BookAnalysisTask[]
  onRetryTask: (taskId: string) => void
  onReopenRecognition: (taskId: string) => void
  onCancelTask: (taskId: string) => void
}) {
  const { t } = useTranslation()
  if (runningTasks.length === 0 && recognitionDoneTasks.length === 0 && errorTasks.length === 0) return null
  return (
    <div className="shrink-0 border-t px-3 py-2 space-y-2">
      {/* 失败任务：任务名 + 错误信息 + 重试按钮 */}
      {errorTasks.map((task) => {
        const taskName = task.metadata?.title || getFileName(task.config.sourcePath) || t("appLayout.bookAnalysis.error")
        return (
          <div key={task.id} className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs min-w-0">
              <AlertTriangle className="h-3 w-3 shrink-0 text-destructive" />
              <span className="font-medium text-foreground truncate min-w-0">{taskName}</span>
              <button
                type="button"
                onClick={() => onRetryTask(task.id)}
                className="ml-auto flex shrink-0 items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary hover:bg-primary/20 transition-colors"
                title={t("appLayout.bookAnalysis.retry")}
              >
                <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                {t("appLayout.bookAnalysis.retry")}
              </button>
            </div>
            {task.error && (
              <div className="text-xs text-destructive/90 truncate">{task.error}</div>
            )}
          </div>
        )
      })}
      {/* 识别完成、待处理：显示"现在处理"按钮，不再转圈 */}
      {recognitionDoneTasks.map((task) => {
        const stageLabel = task.progress.stageLabel || "识别完成"
        return (
          <div key={task.id} className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs min-w-0">
              <CheckCircle2 className="h-3 w-3 shrink-0 text-success" />
              <span className="font-medium text-foreground truncate min-w-0">{stageLabel}</span>
              <button
                type="button"
                onClick={() => onReopenRecognition(task.id)}
                className="ml-auto flex shrink-0 items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary hover:bg-primary/20 transition-colors"
                title={t("appLayout.bookAnalysis.openCharacterPicker")}
              >
                现在处理
              </button>
            </div>
          </div>
        )
      })}
      {/* 运行中：显示进度条 + 停止按钮 */}
      {runningTasks.map((task) => {
        const stageLabel = task.progress.stageLabel || "处理中"
        const percentage = task.progress.percentage ?? 0
        return (
          <div key={task.id} className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs min-w-0">
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />
              <span className="font-medium text-foreground truncate min-w-0">{stageLabel}</span>
              <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{percentage}%</span>
              <button
                type="button"
                onClick={() => onCancelTask(task.id)}
                className="flex shrink-0 items-center gap-1 rounded-md bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive hover:bg-destructive/20 transition-colors"
                title={t("appLayout.bookAnalysis.stopNow")}
              >
                <Square className="h-2.5 w-2.5 shrink-0" />
                停止
              </button>
            </div>
            <div className="h-1.5 bg-secondary rounded-full overflow-hidden">
              <div
                className="h-full bg-primary transition-[width] duration-300"
                style={{ width: `${percentage}%` }}
              />
            </div>
            {task.progress.currentItem && (
              <div className="text-xs text-muted-foreground truncate">{task.progress.currentItem}</div>
            )}
          </div>
        )
      })}
    </div>
  )
})

export function BookAnalysisSidebarPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const {
    setSelectedLibraryBookId,
    sidebarRefreshCounter,
    triggerSidebarRefresh,
    tasks,
    cancelTask,
    retryTask,
    requestReopenChapterSelection,
  } = useBookAnalysisStore(
    useShallow((s) => ({
      setSelectedLibraryBookId: s.setSelectedLibraryBookId,
      sidebarRefreshCounter: s.sidebarRefreshCounter,
      triggerSidebarRefresh: s.triggerSidebarRefresh,
      tasks: s.tasks,
      cancelTask: s.cancelTask,
      retryTask: s.retryTask,
      requestReopenChapterSelection: s.requestReopenChapterSelection,
    })),
  )
  const [books, setBooks] = useState<BookItem[]>([])
  const [loading, setLoading] = useState(false)
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null)
  const [bookAuraCount, setBookAuraCount] = useState<Record<string, number>>({})

  const { runningTasks, recognitionDoneTasks, errorTasks } = useMemo(() => {
    const running: BookAnalysisTask[] = []
    const recognitionDone: BookAnalysisTask[] = []
    const errors: BookAnalysisTask[] = []
    for (const task of tasks) {
      if (task.status === "error") errors.push(task)
      else if (task.status === "running") {
        if (task.progress.recognitionStatus === "done") recognitionDone.push(task)
        else running.push(task)
      }
    }
    return { runningTasks: running, recognitionDoneTasks: recognitionDone, errorTasks: errors }
  }, [tasks])

  const handleReopenRecognition = useCallback((taskId: string) => {
    requestReopenChapterSelection(taskId)
    setActiveView("bookAnalysis")
  }, [requestReopenChapterSelection, setActiveView])

  const handleRetryTask = useCallback((taskId: string) => {
    const result = retryTask(taskId)
    if (result.ok) {
      setActiveView("bookAnalysis")
    } else {
      toast.error(
        result.reason === "already_running"
          ? "同一项目已有拆书任务在运行，请稍后再试"
          : "任务重试失败，请稍后再试",
      )
    }
  }, [retryTask, setActiveView])

  const loadBooksRef = useRef<() => Promise<void>>(async () => {})

  const refreshAuraCounts = useCallback(async (items: BookItem[]) => {
    /* v8 ignore next */
    if (!project?.path) {
      setBookAuraCount({})
      return
    }
    try {
      const auras = await listCharacterAuras(project.path)
      const bookRoleAuras = auras.filter((aura) => !aura.builtIn && aura.category === "拆书角色")
      const counts: Record<string, number> = {}
      for (const book of items) {
        const marker = `《${book.title}》`
        let count = 0
        for (const aura of bookRoleAuras) {
          if ((aura.sourceNote ?? "").includes(marker)) count += 1
        }
        counts[book.id] = count
      }
      setBookAuraCount(counts)
    } catch (error) {
      // 静默失败，不影响主列表
      console.warn("[book-analysis] 统计灵魂数失败", error)
      setBookAuraCount({})
    }
  }, [project?.path])

  const loadBooks = useCallback(async () => {
    if (!project?.path) return

    setLoading(true)
    try {
      const bookAnalysisDir = normalizePath(joinPath(project.path, "book-analysis"))
      try {
        const bookItems = await loadBookAnalysisItems(bookAnalysisDir)
        setBooks(bookItems)
        // 计算每本书对应的"已添加灵魂"数量（feature 优化 5）
        await refreshAuraCounts(bookItems)
      } catch (err) {
        logger.warn("BookAnalysisSidebar", "book-analysis directory unavailable; falling back to empty list", { error: toErrorMessage(err) })
        setBooks([])
        setBookAuraCount({})
      }
    } finally {
      setLoading(false)
    }
  }, [project?.path, refreshAuraCounts])

  useEffect(() => {
    loadBooksRef.current = loadBooks
  }, [loadBooks])

  useEffect(() => {
    if (project?.path && sidebarRefreshCounter >= 0) {
      void loadBooksRef.current()
    }
  }, [project?.path, sidebarRefreshCounter])

  const handleViewBook = useCallback((book: BookItem) => {
    // 选中作品，三栏布局会自动显示详情
    setSelectedBookId(book.id)
    setSelectedLibraryBookId(book.id)
    setActiveView("bookAnalysis")
  }, [setActiveView, setSelectedLibraryBookId])

  const selectedBookIdRef = useRef(selectedBookId)
  selectedBookIdRef.current = selectedBookId

  const handleDeleteBook = useCallback(async (book: BookItem) => {
    const confirmed = await requestConfirm(
      `确认删除作品"${book.title}"吗？\n\n这将删除：\n- 所有角色信息\n- 所有生成的技能\n- 分析元数据\n\n此操作无法撤销。`
    )
    if (!confirmed) return

    const projectPath = project?.path
    if (!projectPath) {
      toast.error("当前没有打开任何项目，无法删除")
      return
    }

    try {
      await deleteFile(book.path)
      // 同步清理由该作品生成的孤儿灵魂（feature 优化 4）
      const cleaned = await import("@/lib/novel/book-analysis").then((m) => m.deleteOrphanAurasForBook(projectPath, book.title)).catch((err) => {
        logger.warn("BookAnalysisSidebar", "failed to clean orphan auras after book delete", {
          bookId: book.id,
          error: toErrorMessage(err),
        })
        return 0
      })
      await loadBooksRef.current()
      if (selectedBookIdRef.current === book.id) {
        setSelectedBookId(null)
        setSelectedLibraryBookId(null)
      }
      // 触发主面板刷新 libraryState
      triggerSidebarRefresh()
      if (cleaned > 0) {
        toast.success(`已删除作品「${book.title}」，并清理了 ${cleaned} 个孤儿灵魂`)
      } else {
        toast.success(`已删除作品「${book.title}」`)
      }
    } catch (err) {
      console.error("Failed to delete book:", err)
      toast.error("删除作品失败，请稍后重试")
    }
  }, [project?.path, setSelectedLibraryBookId, triggerSidebarRefresh])

  const handleDeleteBookClick = useCallback((book: BookItem) => {
    void handleDeleteBook(book)
  }, [handleDeleteBook])

  const deleteWorkLabel = t("bookAnalysis.deleteWork")

  return (
    <div className="flex h-full flex-col">
      {/* 标题栏 */}
      <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
        <div className="min-w-0">
          <PanelHeaderWithHelp title={t("bookAnalysis.library")} helpKey="bookAnalysis" />
          <div className="mt-0.5 text-xs text-muted-foreground">
            已分析 {books.length} 部作品
          </div>
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          onClick={loadBooks}
          disabled={loading}
          title={t("appLayout.bookAnalysis.refresh")}
          aria-label={t("appLayout.bookAnalysis.refresh")}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {/* 作品列表 */}
      <div className="scroll-fade-bottom subtle-scroll min-h-0 flex-1 space-y-2 overflow-y-auto p-2 pb-5">
        {loading ? (
          <div className="px-2 py-4 text-xs text-muted-foreground">正在加载...</div>
        ) : books.length === 0 ? (
          <div className="rounded-lg border border-dashed p-4 text-xs leading-5 text-muted-foreground">
            还没有作品。点击主面板的"导入小说"按钮开始分析。
          </div>
        ) : (
          books.map((book) => (
            <BookLibraryItemCard
              key={book.id}
              book={book}
              selected={selectedBookId === book.id}
              auraCount={bookAuraCount[book.id] ?? 0}
              deleteLabel={deleteWorkLabel}
              onView={handleViewBook}
              onDelete={handleDeleteBookClick}
            />
          ))
        )}
      </div>

      <BookAnalysisTaskFooter
        errorTasks={errorTasks}
        recognitionDoneTasks={recognitionDoneTasks}
        runningTasks={runningTasks}
        onRetryTask={handleRetryTask}
        onReopenRecognition={handleReopenRecognition}
        onCancelTask={cancelTask}
      />
    </div>
  )
}
