// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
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

export function BookAnalysisSidebarPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const { setSelectedLibraryBookId, sidebarRefreshCounter, triggerSidebarRefresh } = useBookAnalysisStore()
  const tasks = useBookAnalysisStore((s) => s.tasks)
  const cancelTask = useBookAnalysisStore((s) => s.cancelTask)
  const retryTask = useBookAnalysisStore((s) => s.retryTask)
  const requestReopenChapterSelection = useBookAnalysisStore((s) => s.requestReopenChapterSelection)
  const [books, setBooks] = useState<BookItem[]>([])
  const [loading, setLoading] = useState(false)
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null)
  const [bookAuraCount, setBookAuraCount] = useState<Record<string, number>>({})

  // 正在运行的任务：识别已完成的任务退出"运行中"，不再显示 Loader2 转圈
  const runningTasks = tasks.filter((t) => t.status === "running" && t.progress.recognitionStatus !== "done")
  // 识别完成、等待用户处理（点"现在处理"重新打开面板）的任务
  const recognitionDoneTasks = tasks.filter((t) => t.status === "running" && t.progress.recognitionStatus === "done")
  // 失败任务：显示错误信息 + 重试按钮
  const errorTasks = tasks.filter((t) => t.status === "error")

  const handleReopenRecognition = (taskId: string) => {
    requestReopenChapterSelection(taskId)
    setActiveView("bookAnalysis")
  }

  const handleRetryTask = (taskId: string) => {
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
  }

  const loadBooksRef = useRef<() => Promise<void>>(async () => {})

  async function loadBooks() {
    if (!project?.path) return

    setLoading(true)
    try {
      const bookAnalysisDir = normalizePath(joinPath(project.path, "book-analysis"))

      try {
        const items = await listDirectory(bookAnalysisDir)
        const bookItems: BookItem[] = []

        for (const item of items) {
          if (item.is_dir && item.name.startsWith("book-")) {
            try {
              const metadataPath = joinPath(item.path, "metadata.json")
              const metadataContent = await readFile(metadataPath)
              const metadata: BookAnalysisMetadata = JSON.parse(metadataContent)

              // 统计角色和技能数量
              const charactersCount = await countBookSubdirFiles(joinPath(item.path, "characters"), ".json", item.name, "characters")
              const skillsCount = await countBookSubdirFiles(joinPath(item.path, "skills"), ".md", item.name, "skills")

              bookItems.push({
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
              })
            } catch (err) {
              console.error(`Failed to load book ${item.name}:`, err)
            }
          }
        }

        // 按更新时间排序
        bookItems.sort((a, b) => b.updatedAt - a.updatedAt)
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
  }

  useEffect(() => {
    loadBooksRef.current = loadBooks
  })

  useEffect(() => {
    if (project?.path && sidebarRefreshCounter >= 0) {
      void loadBooksRef.current()
    }
  }, [project?.path, sidebarRefreshCounter])

  async function refreshAuraCounts(items: BookItem[]) {
    /* v8 ignore next */
    if (!project?.path) {
      setBookAuraCount({})
      return
    }
    try {
      const auras = await listCharacterAuras(project.path)
      const aurasFromBook = auras.filter((aura) => !aura.builtIn)
      const counts: Record<string, number> = {}
      await Promise.all(
        items.map(async (book) => {
          const ids = aurasFromBook
            .filter((aura) => aura.category === "拆书角色")
            .filter((aura) => {
              const note = aura.sourceNote ?? ""
              return note.includes(`《${book.title}》`)
            })
            .map((aura) => aura.id)
          // 不统计孤儿列表，统计"所有属于这本书的灵魂"
          counts[book.id] = ids.length
        }),
      )
      setBookAuraCount(counts)
    } catch (error) {
      // 静默失败，不影响主列表
      console.warn("[book-analysis] 统计灵魂数失败", error)
      setBookAuraCount({})
    }
  }

  const handleViewBook = async (book: BookItem) => {
    // 选中作品，三栏布局会自动显示详情
    setSelectedBookId(book.id)
    setSelectedLibraryBookId(book.id)
    setActiveView("bookAnalysis")
  }

  const handleDeleteBook = async (book: BookItem) => {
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
      await loadBooks()
      if (selectedBookId === book.id) {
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
  }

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
            <div
              key={book.id}
              className={`flex w-full items-start gap-2 rounded-lg border px-3 py-2 text-left text-sm transition ${
                selectedBookId === book.id
                  ? "border-primary bg-primary/10"
                  : "bg-background hover:bg-muted"
              }`}
            >
              <button
                type="button"
                onClick={() => handleViewBook(book)}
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
                  {(bookAuraCount[book.id] ?? 0) > 0 && (
                    <span className="mt-1 flex items-center gap-1 text-xs text-primary">
                      <CheckCircle2 className="h-3 w-3 shrink-0" />
                      已添加 {bookAuraCount[book.id]} 个灵魂
                    </span>
                  )}
                </span>
              </button>
              <button
                type="button"
                onClick={() => handleDeleteBook(book)}
                className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                title={t("bookAnalysis.deleteWork")}
                aria-label={t("bookAnalysis.deleteWork")}
              >
                <Trash2 className="h-4 w-4 shrink-0" />
              </button>
            </div>
          ))
        )}
      </div>

      {/* 提取进度区域 */}
      {(runningTasks.length > 0 || recognitionDoneTasks.length > 0 || errorTasks.length > 0) && (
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
                    onClick={() => handleRetryTask(task.id)}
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
                    onClick={() => handleReopenRecognition(task.id)}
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
                    onClick={() => cancelTask(task.id)}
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
      )}
    </div>
  )
}
