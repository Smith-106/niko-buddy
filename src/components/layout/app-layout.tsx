// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState } from "react"
import { useWikiStore } from "@/stores/wiki-store"
import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { IconSidebar } from "./icon-sidebar"
import { SidebarPanel } from "./sidebar-panel"
import { ContentArea } from "./content-area"
import { ActivityPanel } from "./activity-panel"
import { useOutlineGenerationStore, type OutlineGenerationTask, type OutlineGenerationState } from "@/stores/outline-generation-store"
import type { BookAnalysisTask } from "@/lib/novel/character"
import { openGeneratedOutline, runOutlineIngestTask } from "@/lib/novel/director"
import { useBookAnalysisStore, isRestartInterruptedError } from "@/stores/book-analysis-store"
import { ErrorBoundary } from "@/components/error-boundary"
import { ResizeSplitter } from "@/components/ui/resize-splitter"
import { clampSidebarWidth } from "@/lib/workspace-layout"
import { recordRecentView } from "./workbench-helpers"
import { TitleBar } from "./title-bar"
import { CommandPalette } from "./command-palette"
import { useTranslation } from "react-i18next"
import { AlertTriangle, HelpCircle, X } from "lucide-react"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useFocusTrap } from "@/hooks/use-focus-trap"
import {
  useUnsavedCloseGuard,
  useUnsavedRegistryDirty,
  type UnsavedCloseGuardOptions,
} from "./use-unsaved-close-guard"

const USAGE_GUIDE_PROMPT_DISMISSED_KEY = "niko-buddy-usage-guide-prompt-dismissed"

/**
 * 检测是否存在阻塞型模态浮层（应用锁、确认门、通用 Dialog/AlertDialog）。
 * 显式排除命令面板自身（data-testid="command-palette"），确保 Ctrl/⌘+K 仍可关闭自身，
 * 同时阻止全局捕获快捷键穿透应用锁与不可逆确认弹窗。
 */
function hasBlockingModalOverlay(): boolean {
  const nodes = document.querySelectorAll(
    '[data-testid="app-lock-overlay"], [role="alertdialog"]:not([data-inline-alert="true"]), [role="dialog"][aria-modal="true"], [data-slot="dialog-content"]',
  )
  for (const node of nodes) {
    if (node.getAttribute("data-testid") === "command-palette") continue
    if (node.closest('[data-testid="command-palette"]')) continue
    if (
      node.hasAttribute("hidden") ||
      node.hasAttribute("data-closed") ||
      node.getAttribute("aria-hidden") === "true"
    ) {
      continue
    }
    return true
  }
  return false
}

interface AppLayoutProps {
  onSwitchProject: () => void
  /** 可选外部注入未保存变更标记（与 store/编辑器实时脏态合并）。 */
  hasUnsavedChanges?: boolean
  /** 可选关闭保护钩子配置（用于测试或定制窗口关闭收尾）。 */
  closeGuardOptions?: Pick<UnsavedCloseGuardOptions, "isTauriEnv" | "getWindow" | "onConfirmClose">
}

function resolveBookAnalysisCopy(
  task: BookAnalysisTask | null,
  t: (key: string) => string,
): { title: string; description: string; dismissLabel: string } {
  if (!task) return { title: "", description: "", dismissLabel: "" }
  const title = task.status === "running"
    ? task.progress.stage === "extracting_characters"
      ? t("appLayout.bookAnalysis.extractingCharacters")
      : task.progress.stage === "analyzing_six_dimension"
        ? t("appLayout.bookAnalysis.analyzingSixDimension")
        : task.progress.stage === "generating_skills"
          ? t("appLayout.bookAnalysis.generatingSkills")
          : t("appLayout.bookAnalysis.running")
    : task.status === "error"
      ? t("appLayout.bookAnalysis.error")
      : t("appLayout.bookAnalysis.completed")

  const description = task.status === "running"
    ? task.progress.stageLabel || t("appLayout.bookAnalysis.processing")
    : task.status === "error"
      ? isRestartInterruptedError(task.error)
        ? t("appLayout.bookAnalysis.restartInterrupted")
        : task.error || t("appLayout.bookAnalysis.errorDescription")
      : task.progress.stageLabel || t("appLayout.bookAnalysis.completedDescription")

  const dismissLabel = task.status === "running"
    ? t("appLayout.bookAnalysis.handleLater")
    : t("common.close")

  return { title, description, dismissLabel }
}

function useAggregatedUnsavedChanges(explicitHasUnsavedChanges?: boolean): boolean {
  const skillDirty = useWikiStore((s) => Boolean(s?.skillLibraryDraftDirty))
  const writingSkillDirty = useWikiStore((s) => Boolean(s?.writingSkillLibraryDraftDirty))
  const settingsDirty = useWikiStore((s) => Boolean(s?.settingsDraftDirty))
  const finalSaving = useWikiStore((s) => Boolean(s?.finalChapterSave?.saving))
  const acpDraftPending = useAntigravityAcpStore((s) => Boolean(s?.hasRecentDraftWrite))
  const editorDirty = useUnsavedRegistryDirty()
  return Boolean(
    explicitHasUnsavedChanges ||
    skillDirty ||
    writingSkillDirty ||
    settingsDirty ||
    finalSaving ||
    acpDraftPending ||
    editorDirty,
  )
}

function UnsavedCloseConfirmDialog({
  open,
  onStay,
  onConfirmExit,
}: {
  open: boolean
  onStay: () => void
  onConfirmExit: () => void
}) {
  const { t } = useTranslation()

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onStay()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [open, onStay])

  const dialogRef = useRef<HTMLDivElement | null>(null)
  useFocusTrap(dialogRef, { active: open, autoFocus: true })

  if (!open) return null

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      data-testid="unsaved-close-guard-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="unsaved-close-guard-title"
      aria-describedby="unsaved-close-guard-desc"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={(e) => {
        if (e.target === e.currentTarget) onStay()
      }}
    >
      <div className="w-full max-w-md rounded-lg border bg-background p-5 elevation-3">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning-foreground" />
          <div className="min-w-0">
            <h2 id="unsaved-close-guard-title" className="text-base font-semibold">
              {t("appLayout.closeGuard.title")}
            </h2>
            <p id="unsaved-close-guard-desc" className="mt-1.5 text-sm text-muted-foreground">
              {t("appLayout.closeGuard.description")}
            </p>
            <p className="mt-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground">
              {t("appLayout.closeGuard.unsavedHint")}
            </p>
          </div>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            data-testid="unsaved-close-guard-stay"
            onClick={onStay}
            className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium hover:bg-accent"
          >
            {t("appLayout.closeGuard.stay")}
          </button>
          <button
            type="button"
            data-testid="unsaved-close-guard-confirm"
            onClick={onConfirmExit}
            className="rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/90"
          >
            {t("appLayout.closeGuard.confirmExit")}
          </button>
        </div>
      </div>
    </div>
  )
}

interface AppLayoutFloatingNotificationsProps {
  latestOutlineTask: {
    id: string
    status: string
    kind: string
    displayTitle?: string | null
    message?: string | null
    outlinePath?: string | null
  } | null
  latestBookAnalysisTask: {
    id: string
    status: string
    error?: string | null
    progress: { percentage?: number; currentItem?: string }
  } | null
  bookAnalysisTitle: string
  bookAnalysisDescription: string
  bookAnalysisDismissLabel: string
  onOpenOutline: (id: string) => Promise<void>
  onRunOutlineIngest: (id: string) => Promise<unknown>
  onRemoveOutline: (id: string) => void
  onDismissRunningBookAnalysis: (id: string) => void
  onRemoveBookAnalysis: (id: string) => void
  onRetryBookAnalysis: (id: string) => void
  onOpenBookAnalysisView: () => void
}

type OutlineToastTask = NonNullable<AppLayoutFloatingNotificationsProps["latestOutlineTask"]>
type BookAnalysisToastTask = NonNullable<AppLayoutFloatingNotificationsProps["latestBookAnalysisTask"]>

function OutlineNotificationCard({
  task,
  onOpenOutline,
  onRunOutlineIngest,
  onRemoveOutline,
}: {
  task: OutlineToastTask
  onOpenOutline: (taskId: string) => Promise<void>
  onRunOutlineIngest: (taskId: string) => Promise<unknown>
  onRemoveOutline: (taskId: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-3 right-3 z-50 w-80 max-w-[calc(100vw-1.5rem)] rounded-lg border bg-background p-3 elevation-3"
    >
      <div className="text-sm font-medium">
        {task.status === "generating"
          ? task.kind === "refine"
            ? (task.displayTitle && task.displayTitle !== t("novel.outlineGenerator.refineTitle")
              ? t("novel.outlineGenerator.sectionGenerating", { title: task.displayTitle })
              : t("novel.outlineGenerator.refining"))
            : t("novel.outlineGenerator.generatingTitle")
          : task.status === "error"
            ? t("novel.outlineGenerator.error")
            : task.kind === "refine"
              ? t("novel.outlineGenerator.refineTitle")
              : t("novel.outlineGenerator.generatedTitle")}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">
        {task.status === "generating"
          ? t("novel.outlineGenerator.generationMayTakeLong")
          : task.status === "error"
            ? task.message
            : task.kind === "refine"
              ? task.message
              : t("novel.outlineGenerator.generatedDescription")}
      </div>
      <div className="mt-3 flex gap-2">
        {task.outlinePath ? (
          <>
            <button
              type="button"
              className="rounded-md border px-3 py-1.5 text-xs transition-colors hover:bg-accent"
              onClick={async () => {
                await onOpenOutline(task.id)
              }}
            >
              {t("novel.outlineGenerator.openOutline")}
            </button>
            {task.kind === "outline" ? (
              <button
                type="button"
                className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors hover:bg-primary/90"
                onClick={async () => {
                  await onRunOutlineIngest(task.id)
                }}
              >
                {t("novel.outlineGenerator.ingestNow")}
              </button>
            ) : null}
          </>
        ) : null}
        <button
          type="button"
          className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={() => onRemoveOutline(task.id)}
        >
          {t("novel.outlineGenerator.handleLater")}
        </button>
      </div>
    </div>
  )
}

function BookAnalysisNotificationCard({
  task,
  hasOutlineToast,
  title,
  description,
  dismissLabel,
  onDismissRunning,
  onRemove,
  onRetry,
  onOpenView,
}: {
  task: BookAnalysisToastTask
  hasOutlineToast: boolean
  title: string
  description: string
  dismissLabel: string
  onDismissRunning: (taskId: string) => void
  onRemove: (taskId: string) => void
  onRetry: (taskId: string) => void
  onOpenView: () => void
}) {
  const { t } = useTranslation()
  const handleDismiss = () => {
    if (task.status === "running") onDismissRunning(task.id)
    else onRemove(task.id)
  }
  return (
    <div
      role="status"
      aria-live="polite"
      className={`fixed z-50 w-80 max-w-[calc(100vw-1.5rem)] rounded-lg border bg-background p-3 elevation-3 ${hasOutlineToast ? "bottom-[calc(0.75rem+13rem)]" : "bottom-3"} right-3`}
    >
      <button
        type="button"
        onClick={handleDismiss}
        className="absolute right-1.5 top-1.5 inline-flex min-h-6 min-w-6 items-center justify-center rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        title={t("common.close")}
        aria-label={t("appLayout.bookAnalysis.closeNotification")}
      >
        <X className="h-3.5 w-3.5" />
      </button>
      <div className="text-sm font-medium pr-5">{title}</div>
      <div className="mt-1 text-xs text-muted-foreground">{description}</div>
      {task.status === "running" && (
        <div className="mt-2">
          <div className="h-1.5 bg-secondary rounded-full overflow-hidden">
            <div
              className="h-full bg-primary transition-[width] duration-300"
              style={{ width: `${task.progress.percentage ?? 0}%` }}
            />
          </div>
          {task.progress.currentItem && (
            <div className="mt-1 text-xs text-muted-foreground truncate">
              {task.progress.currentItem}
            </div>
          )}
        </div>
      )}
      <div className="mt-3 flex gap-2">
        {task.status === "error" && isRestartInterruptedError(task.error) && (
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors hover:bg-primary/90"
            onClick={() => onRetry(task.id)}
          >
            {t("appLayout.bookAnalysis.retry")}
          </button>
        )}
        {task.status === "completed" && (
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors hover:bg-primary/90"
            onClick={() => {
              onOpenView()
              onRemove(task.id)
            }}
          >
            {t("appLayout.bookAnalysis.viewResult")}
          </button>
        )}
        <button
          type="button"
          className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={handleDismiss}
        >
          {dismissLabel}
        </button>
      </div>
    </div>
  )
}

function AppLayoutFloatingNotifications({
  latestOutlineTask,
  latestBookAnalysisTask,
  bookAnalysisTitle,
  bookAnalysisDescription,
  bookAnalysisDismissLabel,
  onOpenOutline,
  onRunOutlineIngest,
  onRemoveOutline,
  onDismissRunningBookAnalysis,
  onRemoveBookAnalysis,
  onRetryBookAnalysis,
  onOpenBookAnalysisView,
}: AppLayoutFloatingNotificationsProps) {
  return (
    <>
      {latestOutlineTask && (
        <OutlineNotificationCard
          task={latestOutlineTask}
          onOpenOutline={onOpenOutline}
          onRunOutlineIngest={onRunOutlineIngest}
          onRemoveOutline={onRemoveOutline}
        />
      )}
      {latestBookAnalysisTask && (
        <BookAnalysisNotificationCard
          task={latestBookAnalysisTask}
          hasOutlineToast={Boolean(latestOutlineTask)}
          title={bookAnalysisTitle}
          description={bookAnalysisDescription}
          dismissLabel={bookAnalysisDismissLabel}
          onDismissRunning={onDismissRunningBookAnalysis}
          onRemove={onRemoveBookAnalysis}
          onRetry={onRetryBookAnalysis}
          onOpenView={onOpenBookAnalysisView}
        />
      )}
    </>
  )
}

function useResponsiveShellMode(): { isMobile: boolean; isTablet: boolean } {
  const readMatches = (query: string) =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false
  const [isMobile, setIsMobile] = useState(() => readMatches("(max-width: 767px)"))
  const [isTablet, setIsTablet] = useState(() => readMatches("(min-width: 768px) and (max-width: 1023px)"))
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mqMobile = window.matchMedia("(max-width: 767px)")
    const mqTablet = window.matchMedia("(min-width: 768px) and (max-width: 1023px)")
    const sync = () => {
      setIsMobile(mqMobile.matches)
      setIsTablet(mqTablet.matches)
    }
    sync()
    mqMobile.addEventListener?.("change", sync)
    mqTablet.addEventListener?.("change", sync)
    return () => {
      mqMobile.removeEventListener?.("change", sync)
      mqTablet.removeEventListener?.("change", sync)
    }
  }, [])
  return { isMobile, isTablet }
}

function UsageGuidePromptStrip({
  onDismiss,
  onOpenGuide,
}: {
  onDismiss: () => void
  onOpenGuide: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      role="region"
      aria-label={t("appLayout.usageGuidePrompt.title")}
      data-testid="usage-guide-prompt"
      className="flex shrink-0 items-center justify-between gap-2 border-b border-primary/20 bg-primary/5 px-3 py-0.5 text-xs"
    >
      <button
        type="button"
        onClick={onOpenGuide}
        className="flex min-h-7 min-w-0 flex-1 items-center gap-2 py-1 text-left transition-colors hover:text-primary"
      >
        <HelpCircle className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="shrink-0 font-medium text-foreground">{t("appLayout.usageGuidePrompt.title")}</span>
        <span className="min-w-0 truncate text-muted-foreground">
          {t("appLayout.usageGuidePrompt.description")}
        </span>
      </button>
      <button
        type="button"
        onClick={onDismiss}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        title={t("common.close")}
        aria-label={t("appLayout.usageGuidePrompt.close")}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

function useResponsiveShellDrawers(focusMode: boolean, isSettings: boolean) {
  const { isMobile, isTablet } = useResponsiveShellMode()
  const isCompactViewport = isMobile || isTablet
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [compactSidebarOpen, setCompactSidebarOpen] = useState(false)

  useEffect(() => {
    if (localStorage.getItem("lk-sidebar-collapsed") === "1") setSidebarCollapsed(true)
  }, [])
  useEffect(() => {
    localStorage.setItem("lk-sidebar-collapsed", sidebarCollapsed ? "1" : "0")
  }, [sidebarCollapsed])
  useEffect(() => {
    if (!isCompactViewport) {
      setMobileNavOpen(false)
      setCompactSidebarOpen(false)
    }
  }, [isCompactViewport])
  useEffect(() => {
    if (!mobileNavOpen && !compactSidebarOpen) return
    const onEsc = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        setMobileNavOpen(false)
        setCompactSidebarOpen(false)
      }
    }
    window.addEventListener("keydown", onEsc)
    return () => window.removeEventListener("keydown", onEsc)
  }, [mobileNavOpen, compactSidebarOpen])

  const closeOverlays = useCallback(() => {
    setMobileNavOpen(false)
    setCompactSidebarOpen(false)
  }, [])
  const handleToggleSidebar = useCallback(() => {
    if (isCompactViewport) {
      setMobileNavOpen(false)
      setCompactSidebarOpen((v) => !v)
      return
    }
    setSidebarCollapsed((v) => !v)
  }, [isCompactViewport])
  const handleOpenSidebar = useCallback(() => {
    if (isCompactViewport) {
      setMobileNavOpen(false)
      setCompactSidebarOpen(true)
      return
    }
    setSidebarCollapsed(false)
  }, [isCompactViewport])
  const handleToggleMobileNav = useCallback(() => {
    setCompactSidebarOpen(false)
    setMobileNavOpen((v) => !v)
  }, [])

  const showOverlayBackdrop = !focusMode && ((isMobile && mobileNavOpen) || (isCompactViewport && !isSettings && compactSidebarOpen))
  const showSidebar = !isSettings && !focusMode && (isCompactViewport ? compactSidebarOpen : !sidebarCollapsed)

  return {
    isMobile,
    isCompactViewport,
    mobileNavOpen,
    showOverlayBackdrop,
    showSidebar,
    closeOverlays,
    closeMobileNav: () => setMobileNavOpen(false),
    handleToggleSidebar,
    handleOpenSidebar,
    handleToggleMobileNav,
  }
}

function useAppLayoutGlobalShortcuts(params: {
  setCommandPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>
  setFocusMode: (focus: boolean) => void
}) {
  const { setCommandPaletteOpen, setFocusMode } = params
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || !(event.ctrlKey || event.metaKey) || event.altKey) return
      if (hasBlockingModalOverlay()) return
      const key = event.key.toLowerCase()
      if (key === "k") {
        event.preventDefault()
        setCommandPaletteOpen((prev) => !prev)
        return
      }
      if (!event.shiftKey && event.key === "\\") {
        event.preventDefault()
        setFocusMode(!useWikiStore.getState().focusMode)
        return
      }
      if (!event.shiftKey && event.key === ",") {
        event.preventDefault()
        useWikiStore.getState().setActiveView("settings")
        return
      }
      if (!event.shiftKey && key === "j") {
        event.preventDefault()
        const state = useWikiStore.getState()
        if (state.focusMode) {
          window.dispatchEvent(new CustomEvent("niko-toggle-ai-chat"))
        } else {
          const next = !state.chatExpanded
          state.setChatExpanded?.(next)
          if (next) {
            requestAnimationFrame(() => {
              document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input-textarea"]')?.focus()
            })
          }
        }
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [setCommandPaletteOpen, setFocusMode])
}

export function AppLayout({ onSwitchProject, hasUnsavedChanges, closeGuardOptions }: AppLayoutProps) {
  const { t } = useTranslation()
  const effectiveHasUnsavedChanges = useAggregatedUnsavedChanges(hasUnsavedChanges)
  const closeGuard = useUnsavedCloseGuard({
    hasUnsavedChanges: effectiveHasUnsavedChanges,
    ...closeGuardOptions,
  })
  const project = useWikiStore((s) => s.project)
  const activeView = useWikiStore((s) => s.activeView)
  // 工作台「最近使用」：只记视图 id 到 localStorage（批次三·12）
  useEffect(() => {
    recordRecentView(activeView)
  }, [activeView])
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const outlineTasks = useOutlineGenerationStore((s: OutlineGenerationState) => s.tasks)
  const removeOutlineTask = useOutlineGenerationStore((s: OutlineGenerationState) => s.removeTask)
  const bookAnalysisTasks = useBookAnalysisStore((s) => s.tasks)
  const removeBookAnalysisTask = useBookAnalysisStore((s) => s.removeTask)
  const retryBookAnalysisTask = useBookAnalysisStore((s) => s.retryTask)
  const [leftWidth, setLeftWidth] = useState(220)
  // 写作专注模式（store 持久化，默认关）：开时隐藏图标侧边栏与侧边面板，编辑区全宽。
  const focusMode = useWikiStore((s) => s.focusMode)
  const setFocusMode = useWikiStore((s) => s.setFocusMode)
  const isSettings = activeView === "settings"
  const drawers = useResponsiveShellDrawers(focusMode, isSettings)
  // 命令面板（Ctrl/⌘+K）：findings-1 F-12 / findings-4 ROI #1 — 键盘直达全部视图与章节
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [usageGuidePromptDismissed, setUsageGuidePromptDismissed] = useState(() => {
    /* v8 ignore next */
    if (typeof localStorage === "undefined") return false
    return localStorage.getItem(USAGE_GUIDE_PROMPT_DISMISSED_KEY) === "1"
  })
  // 拆书分析通知：用户手动关闭的任务ID集合（运行中关闭后不再显示，完成后重新弹出）
  const [dismissedBookAnalysisTaskIds, setDismissedBookAnalysisTaskIds] = useState<Set<string>>(new Set())
  const containerRef = useRef<HTMLDivElement>(null)
  const latestOutlineTask = outlineTasks
    .filter((task: OutlineGenerationTask) => (
      task.status === "generating" ||
      task.status === "generated" ||
      task.status === "error"
    ))
    .sort((a: OutlineGenerationTask, b: OutlineGenerationTask) => b.updatedAt - a.updatedAt)[0] ?? null

  // 拆书分析后台任务：正在运行或刚完成
  // 运行中的任务如果被用户关闭则不显示，但完成后重新弹出
  const latestBookAnalysisTask = bookAnalysisTasks
    .filter((task) => {
      if (task.status !== "running" && task.status !== "completed" && task.status !== "error") return false
      // 完成或出错时总是显示
      if (task.status === "completed" || task.status === "error") return true
      // 运行中：如果用户关闭过则不显示
      return !dismissedBookAnalysisTaskIds.has(task.id)
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null

  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (!project) return
      try {
        const tree = await listDirectory(normalizePath(project.path))
        if (!cancelled) setFileTree(tree)
      } catch (err) {
        console.error("Failed to load file tree:", err)
      }
    })()
    return () => { cancelled = true }
  }, [project, setFileTree])

  const resolveSidebarWidth = useCallback(({ clientX }: { clientX: number }) => {
    if (!containerRef.current) return null
    const rect = containerRef.current.getBoundingClientRect()
    return clampSidebarWidth(clientX - rect.left)
  }, [])

  useAppLayoutGlobalShortcuts({ setCommandPaletteOpen, setFocusMode })

  const dismissUsageGuidePrompt = useCallback(() => {
    setUsageGuidePromptDismissed(true)
    localStorage.setItem(USAGE_GUIDE_PROMPT_DISMISSED_KEY, "1")
  }, [])

  const bookAnalysisCopy = resolveBookAnalysisCopy(latestBookAnalysisTask, t)

  return (
    <div
      className="flex h-screen flex-col bg-background text-foreground"
      data-has-unsaved-changes={effectiveHasUnsavedChanges ? "true" : "false"}
    >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-2 focus:z-[60] focus:rounded-md focus:border focus:border-primary focus:bg-background focus:px-3 focus:py-1.5 focus:text-xs focus:font-medium focus:text-foreground focus:elevation-3"
      >
        {t("appLayout.skipToContent")}
      </a>
      <TitleBar
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        mobileNavOpen={drawers.mobileNavOpen}
        onToggleMobileNav={drawers.isMobile && !focusMode ? drawers.handleToggleMobileNav : undefined}
      />
      <AppLayoutFloatingNotifications
        latestOutlineTask={latestOutlineTask}
        latestBookAnalysisTask={latestBookAnalysisTask}
        bookAnalysisTitle={bookAnalysisCopy.title}
        bookAnalysisDescription={bookAnalysisCopy.description}
        bookAnalysisDismissLabel={bookAnalysisCopy.dismissLabel}
        onOpenOutline={openGeneratedOutline}
        onRunOutlineIngest={runOutlineIngestTask}
        onRemoveOutline={removeOutlineTask}
        onDismissRunningBookAnalysis={(id) =>
          setDismissedBookAnalysisTaskIds((prev) => new Set(prev).add(id))
        }
        onRemoveBookAnalysis={removeBookAnalysisTask}
        onRetryBookAnalysis={(id) => {
          const result = retryBookAnalysisTask(id)
          if (result.ok) setActiveView("bookAnalysis")
        }}
        onOpenBookAnalysisView={() => setActiveView("bookAnalysis")}
      />
      {!isSettings && !usageGuidePromptDismissed && !focusMode && (
        <UsageGuidePromptStrip
          onDismiss={dismissUsageGuidePrompt}
          onOpenGuide={() => {
            dismissUsageGuidePrompt()
            setActiveSettingsCategory("usage-guide")
            setActiveView("settings")
          }}
        />
      )}
      <div className="relative flex min-h-0 flex-1">
        {drawers.showOverlayBackdrop && (
          <div
            aria-hidden="true"
            onClick={drawers.closeOverlays}
            className="fixed inset-x-0 bottom-0 top-10 z-30 bg-black/40"
          />
        )}
        {!focusMode && (!drawers.isMobile || drawers.mobileNavOpen) && (
          <div className={drawers.isMobile ? "fixed bottom-0 left-0 top-10 z-40 elevation-3" : "flex h-full shrink-0"}>
            <IconSidebar
              onToggleSidebar={drawers.handleToggleSidebar}
              onOpenSidebar={drawers.handleOpenSidebar}
              onNavigate={drawers.isMobile ? drawers.closeMobileNav : undefined}
              onSwitchProject={onSwitchProject}
            />
          </div>
        )}
        <div ref={containerRef} className="flex min-w-0 flex-1 overflow-hidden">
        {drawers.showSidebar && (
          <aside
            aria-label={t("appLayout.sidebar")}
            className={
              drawers.isCompactViewport
                ? `fixed bottom-0 top-10 z-40 flex w-72 max-w-[85vw] flex-col overflow-hidden border-r bg-sidebar elevation-3 ${drawers.isMobile ? "left-0" : "left-44"}`
                : "flex shrink-0"
            }
          >
            <div
              className="flex min-h-0 flex-1 flex-col overflow-hidden border-r bg-sidebar"
              style={drawers.isCompactViewport ? undefined : { width: leftWidth }}
            >
              <div className="min-h-0 flex-1 overflow-hidden">
                <ErrorBoundary key={`sidebar:${project?.id ?? "none"}:${activeView}`}><SidebarPanel /></ErrorBoundary>
              </div>
              <ErrorBoundary key={`activity:${project?.id ?? "none"}`}><ActivityPanel /></ErrorBoundary>
            </div>
            {!drawers.isCompactViewport && (
              <ResizeSplitter
                orientation="vertical"
                value={leftWidth}
                min={150}
                max={400}
                ariaLabel={t("appLayout.resizeSidebar")}
                resolveDragValue={resolveSidebarWidth}
                onChange={setLeftWidth}
              />
            )}
          </aside>
        )}
        <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 overflow-hidden outline-none">
          <ErrorBoundary key={`main:${project?.id ?? "none"}:${activeView}`}>
            <ContentArea />
          </ErrorBoundary>
        </main>
        </div>
      </div>
      <ErrorBoundary key={`palette:${project?.id ?? "none"}:${commandPaletteOpen ? "open" : "closed"}`}><CommandPalette open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen} /></ErrorBoundary>
      <UnsavedCloseConfirmDialog
        open={closeGuard.closeConfirmOpen}
        onStay={closeGuard.cancelClose}
        onConfirmExit={() => void closeGuard.confirmClose()}
      />
    </div>
  )
}
