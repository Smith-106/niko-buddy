// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, BookOpen, ChevronLeft, ChevronRight, Pencil } from "lucide-react"
import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import { WikiReader } from "./wiki-reader"

export interface ProofreadChapterItem {
  path: string
  title: string
  chapterNumber?: number
  wordCount?: number
  statusLabel?: string
}

export interface DesktopProofreadReaderProps {
  /** 当前项目根路径（变化时自动清空只读章节缓存，防止跨书残留）。 */
  projectPath?: string
  /** 项目数据版本号（外部保存/合流/重摄取刷新时自动失效只读章节缓存）。 */
  dataVersion?: number
  /** 有序章节列表，用于跨章无缝连读上下翻页。 */
  chapters: readonly ProofreadChapterItem[]
  /** 编辑器当前打开的章节路径。 */
  currentPath: string | null
  /** 编辑器当前内存中的 Markdown 正文（包含未保存脏稿）。 */
  currentContent: string
  /** 可选：与 `currentContent` 成对记录的规范化归属路径，防止宿主异步切章期间错显旧章正文。 */
  contentPath?: string | null
  /** 编辑器是否存在未保存脏稿；为 true 时严禁覆盖或丢弃脏稿。 */
  hasUnsavedChanges?: boolean
  /** 干净态下由宿主 `onSelectChapter` 负责加载目标章内容时设为 true，避免二次重复读盘。 */
  hostLoadsSelectedChapter?: boolean
  /** 可选自定义只读章节加载器（默认使用 `@/commands/fs` 的 `readFile`）。 */
  loadChapterContent?: (chapterPath: string) => Promise<string>
  /** 干净态下跨章翻页后的宿主同步回调。 */
  onSelectChapter?: (chapterPath: string) => void
  /** 返回编辑态回调（由按钮或双击正文触发）。 */
  onExitToEdit: (targetPath?: string) => void
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest("a, button, input, select, textarea, [role='button']"))
}

interface ProofreadReaderHeaderProps {
  title: string
  currentIndex: number
  totalChapters: number
  wordCount?: number
  hasUnsavedChanges: boolean
  prevChapter: ProofreadChapterItem | null
  nextChapter: ProofreadChapterItem | null
  onNavigate: (chapter: ProofreadChapterItem) => void
  onExitToEdit: () => void
}

function ProofreadReaderHeader({
  title,
  currentIndex,
  totalChapters,
  wordCount,
  hasUnsavedChanges,
  prevChapter,
  nextChapter,
  onNavigate,
  onExitToEdit,
}: ProofreadReaderHeaderProps) {
  const { t } = useTranslation()

  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background/95 px-4 py-2 backdrop-blur">
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">
          <BookOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
          {t("editor.proofreadReader.readOnlyBadge", { defaultValue: "Proofread Read-Only" })}
        </span>
        <h2
          data-testid="proofread-chapter-title"
          className="truncate text-sm font-semibold text-foreground"
        >
          {title}
        </h2>
        {currentIndex >= 0 && totalChapters > 0 ? (
          <span
            data-testid="proofread-chapter-progress"
            className="shrink-0 tabular-nums text-xs text-muted-foreground"
          >
            {t("editor.proofreadReader.chapterProgress", {
              current: currentIndex + 1,
              total: totalChapters,
              defaultValue: "Chapter {{current}} / {{total}}",
            })}
          </span>
        ) : null}
        {typeof wordCount === "number" && wordCount > 0 ? (
          <span className="hidden shrink-0 tabular-nums text-xs text-muted-foreground sm:inline">
            {t("editor.proofreadReader.wordCount", {
              count: wordCount,
              defaultValue: "{{count}} words",
            })}
          </span>
        ) : null}
        {hasUnsavedChanges ? (
          <span
            data-testid="proofread-unsaved-badge"
            className="shrink-0 rounded-full border border-warning/50 bg-warning/10 px-2 py-0.5 text-[0.6875rem] font-medium text-warning"
          >
            {t("editor.proofreadReader.unsavedPreservedBadge", {
              defaultValue: "Unsaved draft preserved",
            })}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <span className="hidden text-[0.6875rem] text-muted-foreground lg:inline">
          {t("editor.proofreadReader.doubleClickHint", {
            defaultValue: "Double-click text to return to edit",
          })}
        </span>
        <button
          type="button"
          data-testid="proofread-prev-top-btn"
          disabled={!prevChapter}
          onClick={() => {
            if (prevChapter) onNavigate(prevChapter)
          }}
          title={
            prevChapter
              ? `${t("editor.proofreadReader.prevChapter", { defaultValue: "Previous Chapter" })}: ${prevChapter.title}`
              : t("editor.proofreadReader.noPrevChapter", { defaultValue: "First chapter" })
          }
          aria-label={t("editor.proofreadReader.prevChapter", { defaultValue: "Previous Chapter" })}
          className="inline-flex h-7 items-center gap-0.5 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">
            {t("editor.proofreadReader.prevChapter", { defaultValue: "Previous Chapter" })}
          </span>
        </button>
        <button
          type="button"
          data-testid="proofread-next-top-btn"
          disabled={!nextChapter}
          onClick={() => {
            if (nextChapter) onNavigate(nextChapter)
          }}
          title={
            nextChapter
              ? `${t("editor.proofreadReader.nextChapter", { defaultValue: "Next Chapter" })}: ${nextChapter.title}`
              : t("editor.proofreadReader.noNextChapter", { defaultValue: "Last chapter" })
          }
          aria-label={t("editor.proofreadReader.nextChapter", { defaultValue: "Next Chapter" })}
          className="inline-flex h-7 items-center gap-0.5 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
        >
          <span className="hidden sm:inline">
            {t("editor.proofreadReader.nextChapter", { defaultValue: "Next Chapter" })}
          </span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="proofread-exit-edit-btn"
          onClick={onExitToEdit}
          title={t("editor.proofreadReader.exitToEditTitle", {
            defaultValue: "Return to edit mode (preserves unsaved draft)",
          })}
          className="inline-flex h-7 items-center gap-1 rounded-md border border-primary/50 bg-primary/10 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("editor.proofreadReader.exitToEdit", { defaultValue: "Return to Edit" })}</span>
        </button>
      </div>
    </header>
  )
}

interface ProofreadReaderFooterProps {
  prevChapter: ProofreadChapterItem | null
  nextChapter: ProofreadChapterItem | null
  onNavigate: (chapter: ProofreadChapterItem) => void
}

function ProofreadReaderFooter({
  prevChapter,
  nextChapter,
  onNavigate,
}: ProofreadReaderFooterProps) {
  const { t } = useTranslation()

  return (
    <nav
      data-testid="proofread-chapter-footer"
      aria-label={t("editor.proofreadReader.regionAria", { defaultValue: "Desktop proofread reader" })}
      className="mt-12 grid grid-cols-1 gap-3 border-t border-border/70 pt-6 sm:grid-cols-2"
    >
      <button
        type="button"
        data-testid="proofread-prev-btn"
        disabled={!prevChapter}
        onClick={() => {
          if (prevChapter) onNavigate(prevChapter)
        }}
        className="flex min-w-0 items-center gap-2 rounded-xl border border-border/70 bg-card/80 px-4 py-3 text-left transition-colors hover:bg-accent/60 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <ChevronLeft className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="text-[0.6875rem] text-muted-foreground">
            {t("editor.proofreadReader.prevChapter", { defaultValue: "Previous Chapter" })}
          </div>
          <div className="truncate text-sm font-medium text-foreground">
            {prevChapter
              ? prevChapter.title
              : t("editor.proofreadReader.noPrevChapter", { defaultValue: "First chapter" })}
          </div>
        </div>
      </button>

      <button
        type="button"
        data-testid="proofread-next-btn"
        disabled={!nextChapter}
        onClick={() => {
          if (nextChapter) onNavigate(nextChapter)
        }}
        className="flex min-w-0 items-center justify-end gap-2 rounded-xl border border-border/70 bg-card/80 px-4 py-3 text-right transition-colors hover:bg-accent/60 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <div className="min-w-0 flex-1">
          <div className="text-[0.6875rem] text-muted-foreground">
            {t("editor.proofreadReader.nextChapter", { defaultValue: "Next Chapter" })}
          </div>
          <div className="truncate text-sm font-medium text-foreground">
            {nextChapter
              ? nextChapter.title
              : t("editor.proofreadReader.noNextChapter", { defaultValue: "Last chapter" })}
          </div>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </nav>
  )
}

interface ProofreadReaderBodyProps {
  loading: boolean
  readError: string | null
  parsedBody: string
}

function ProofreadReaderBody({ loading, readError, parsedBody }: ProofreadReaderBodyProps) {
  const { t } = useTranslation()
  if (loading) {
    return (
      <div
        data-testid="proofread-reader-loading"
        className="py-12 text-center text-sm text-muted-foreground"
      >
        {t("editor.proofreadReader.loading", { defaultValue: "Loading chapter content..." })}
      </div>
    )
  }
  if (readError) {
    return (
      <div
        role="alert"
        data-testid="proofread-reader-error"
        className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
      >
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          {t("editor.proofreadReader.readError", {
            detail: readError,
            defaultValue: "Failed to read chapter: {{detail}}",
          })}
        </span>
      </div>
    )
  }
  if (parsedBody.trim().length === 0) {
    return (
      <div
        data-testid="proofread-reader-empty"
        className="py-12 text-center text-sm text-muted-foreground"
      >
        {t("editor.proofreadReader.emptyContent", {
          defaultValue: "This chapter has no content yet",
        })}
      </div>
    )
  }
  return <WikiReader body={parsedBody} />
}

const MAX_PROOFREAD_CACHE_ENTRIES = 10

function putBoundedChapterCache(
  prev: ReadonlyMap<string, string>,
  key: string,
  value: string,
): Map<string, string> {
  const next = new Map(prev)
  next.delete(key)
  next.set(key, value)
  while (next.size > MAX_PROOFREAD_CACHE_ENTRIES) {
    const oldestKey = next.keys().next().value
    if (oldestKey === undefined) break
    next.delete(oldestKey)
  }
  return next
}

function useProofreadChapterContent(params: {
  projectPath?: string
  dataVersion?: number
  activePath: string | null
  normalizedActivePath: string | null
  isViewingEditorChapter: boolean
  isEditorContentSynced: boolean
  awaitingHostLoad: boolean
  currentContent: string
  loadChapterContent: (chapterPath: string) => Promise<string>
}): { loading: boolean; readError: string | null; parsedBody: string } {
  const {
    projectPath,
    dataVersion = 0,
    activePath,
    normalizedActivePath,
    isViewingEditorChapter,
    isEditorContentSynced,
    awaitingHostLoad,
    currentContent,
    loadChapterContent,
  } = params
  const [loadedByPath, setLoadedByPath] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [loading, setLoading] = useState(false)
  const [readError, setReadError] = useState<string | null>(null)
  const normalizedProjectPath = projectPath ? normalizePath(projectPath).trim() : ""

  useEffect(() => {
    setLoadedByPath(new Map())
    setReadError(null)
    setLoading(false)
  }, [normalizedProjectPath, dataVersion])

  const cachedLoadedContent = normalizedActivePath ? loadedByPath.get(normalizedActivePath) : undefined

  useEffect(() => {
    if (!activePath) {
      setLoading(false)
      setReadError(null)
      return
    }
    if (isViewingEditorChapter && isEditorContentSynced) {
      setLoading(false)
      setReadError(null)
      return
    }
    // #209-10：干净态切章已委托宿主加载时，等待宿主回传 currentContent，严禁发起二次重复读盘
    if (awaitingHostLoad) {
      setLoading(true)
      setReadError(null)
      return
    }
    if (cachedLoadedContent !== undefined) {
      setLoading(false)
      setReadError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setReadError(null)
    void loadChapterContent(activePath)
      .then((content) => {
        if (cancelled) return
        const normKey = normalizePath(activePath)
        setLoadedByPath((prev) => putBoundedChapterCache(prev, normKey, content))
        setLoading(false)
      })
      .catch((err: unknown) => {
        const detail = toErrorMessage(err)
        console.warn("[desktop-proofread-reader] failed to read chapter:", activePath, detail)
        if (cancelled) return
        setReadError(detail)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activePath, awaitingHostLoad, cachedLoadedContent, isEditorContentSynced, isViewingEditorChapter, loadChapterContent])

  const rawMarkdown = isViewingEditorChapter && isEditorContentSynced
    ? currentContent
    : (cachedLoadedContent ?? (activePath ? "" : currentContent))
  const parsedBody = useMemo(() => parseFrontmatter(rawMarkdown).body, [rawMarkdown])

  return { loading, readError, parsedBody }
}

/**
 * 桌面纯阅读校对态与跨章无缝连读组件：
 * - 复用既有只读 `WikiReader`，严格只读、零写盘、绝不丢弃未保存脏稿；
 * - 提供宽屏舒适阅读版心、上一章/下一章无缝连读导航及双击/按钮回切编辑态。
 */
export function DesktopProofreadReader({
  projectPath,
  dataVersion = 0,
  chapters,
  currentPath,
  currentContent,
  contentPath,
  hasUnsavedChanges = false,
  hostLoadsSelectedChapter = false,
  loadChapterContent = readFile,
  onSelectChapter,
  onExitToEdit,
}: DesktopProofreadReaderProps) {
  const { t } = useTranslation()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [activePath, setActivePath] = useState<string | null>(
    () => currentPath ?? chapters[0]?.path ?? null,
  )
  const normalizedProjectPath = projectPath ? normalizePath(projectPath).trim() : ""
  const prevProjectPathRef = useRef(normalizedProjectPath)

  useEffect(() => {
    const projectChanged = prevProjectPathRef.current !== normalizedProjectPath
    prevProjectPathRef.current = normalizedProjectPath
    if (projectChanged) {
      setActivePath(currentPath ?? chapters[0]?.path ?? null)
      return
    }
    if (currentPath) {
      setActivePath(currentPath)
    } else if (chapters.length > 0) {
      setActivePath((prev) => prev ?? chapters[0]?.path ?? null)
    }
  }, [currentPath, chapters, normalizedProjectPath])

  const normalizedCurrentPath = currentPath ? normalizePath(currentPath) : null
  const normalizedActivePath = activePath ? normalizePath(activePath) : null
  const normalizedContentPath = contentPath ? normalizePath(contentPath) : null
  const isViewingEditorChapter = Boolean(
    normalizedActivePath && normalizedCurrentPath && normalizedActivePath === normalizedCurrentPath,
  )
  const isEditorContentSynced = !normalizedContentPath || normalizedContentPath === normalizedActivePath
  const awaitingHostLoad = Boolean(
    hostLoadsSelectedChapter
      && !hasUnsavedChanges
      && onSelectChapter
      && normalizedActivePath
      && (!isViewingEditorChapter || !isEditorContentSynced),
  )

  const currentIndex = useMemo(() => {
    if (!normalizedActivePath) return -1
    return chapters.findIndex((item) => normalizePath(item.path) === normalizedActivePath)
  }, [chapters, normalizedActivePath])

  const activeChapter = currentIndex >= 0 ? chapters[currentIndex] : null
  const prevChapter = currentIndex > 0 ? (chapters[currentIndex - 1] ?? null) : null
  const nextChapter =
    currentIndex >= 0 && currentIndex < chapters.length - 1
      ? (chapters[currentIndex + 1] ?? null)
      : null

  const { loading, readError, parsedBody } = useProofreadChapterContent({
    projectPath,
    dataVersion,
    activePath,
    normalizedActivePath,
    isViewingEditorChapter,
    isEditorContentSynced,
    awaitingHostLoad,
    currentContent,
    loadChapterContent,
  })

  const handleNavigate = useCallback(
    (chapter: ProofreadChapterItem) => {
      setActivePath(chapter.path)
      if (scrollRef.current) {
        scrollRef.current.scrollTop = 0
      }
      if (!hasUnsavedChanges) {
        onSelectChapter?.(chapter.path)
      }
    },
    [hasUnsavedChanges, onSelectChapter],
  )

  const handleExitToEdit = useCallback(() => {
    const targetPath = hasUnsavedChanges
      ? (currentPath ?? activePath ?? undefined)
      : (activePath ?? currentPath ?? undefined)
    onExitToEdit(targetPath)
  }, [activePath, currentPath, hasUnsavedChanges, onExitToEdit])

  const handleSurfaceDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (isInteractiveTarget(event.target)) return
      handleExitToEdit()
    },
    [handleExitToEdit],
  )

  const resolvedTitle =
    activeChapter?.title
    ?? t("editor.proofreadReader.untitledChapter", { defaultValue: "Untitled Chapter" })

  return (
    <section
      data-testid="desktop-proofread-reader"
      aria-label={t("editor.proofreadReader.regionAria", { defaultValue: "Desktop proofread reader" })}
      className="flex h-full min-h-0 w-full flex-col bg-background"
    >
      <ProofreadReaderHeader
        title={resolvedTitle}
        currentIndex={currentIndex}
        totalChapters={chapters.length}
        wordCount={activeChapter?.wordCount}
        hasUnsavedChanges={hasUnsavedChanges}
        prevChapter={prevChapter}
        nextChapter={nextChapter}
        onNavigate={handleNavigate}
        onExitToEdit={handleExitToEdit}
      />

      <div
        ref={scrollRef}
        className="subtle-scroll editorial-studio-canvas min-h-0 flex-1 overflow-auto"
      >
        <div className="mx-auto w-full min-w-0 max-w-[48rem] px-6 py-8 sm:px-10 xl:max-w-[54rem]">
          <article
            data-testid="proofread-reader-surface"
            onDoubleClick={handleSurfaceDoubleClick}
            className="editorial-paper-sheet rounded-2xl border border-border/70 bg-card px-8 py-8 shadow-sm sm:px-12 sm:py-10"
          >
            <ProofreadReaderBody
              loading={loading}
              readError={readError}
              parsedBody={parsedBody}
            />
            <ProofreadReaderFooter
              prevChapter={prevChapter}
              nextChapter={nextChapter}
              onNavigate={handleNavigate}
            />
          </article>
        </div>
      </div>
    </section>
  )
}
