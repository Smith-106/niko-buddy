// SPDX-License-Identifier: GPL-3.0-only

import { useCallback, useEffect, useRef, useState } from "react"
import { useWikiStore } from "@/stores/wiki-store"
import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { IconSidebar } from "./icon-sidebar"
import { SidebarPanel } from "./sidebar-panel"
import { ContentArea } from "./content-area"
import { ActivityPanel } from "./activity-panel"
import { useOutlineGenerationStore, type OutlineGenerationTask, type OutlineGenerationState } from "@/stores/outline-generation-store"
import type { BookAnalysisStage, BookAnalysisTask } from "@/lib/novel/character"
import {
  useBookAnalysisStore,
  isRestartInterruptedError,
  registerBookAnalysisRetryExecutor,
} from "@/stores/book-analysis-store"
import { toast } from "@/lib/toast"
import { ErrorBoundary } from "@/components/error-boundary"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { ResizeSplitter } from "@/components/ui/resize-splitter"
import { clampSidebarWidth } from "@/lib/workspace-layout"
import { recordRecentView } from "./workbench-helpers"
import { TitleBar } from "./title-bar"
import { NetworkStatusBanner } from "./network-status-banner"
import { UpdateAvailableBanner } from "./update-available-banner"
import { VaultStatusBanner } from "@/components/settings/sections/vault-status-banner"
import { CommandPalette } from "./command-palette"
import { AppLayoutFloatingNotifications } from "./notification-stack"
import {
  getViewChromePolicy,
  shouldAutoCollapseForBookOptimization,
} from "./view-chrome-policy"
import {
  BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT,
  subscribeSidebarExpand,
  useIsBelowBookOptSidebarBreakpoint,
} from "./sidebar-breakpoint"
import { useTranslation } from "react-i18next"
import { AlertTriangle, HelpCircle, X } from "lucide-react"
import { logger, toErrorMessage } from "@/lib/utils"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useFocusTrap } from "@/hooks/use-focus-trap"
import {
  useUnsavedCloseGuard,
  useUnsavedRegistryDirty,
  type UnsavedCloseGuardOptions,
} from "./use-unsaved-close-guard"

const USAGE_GUIDE_PROMPT_DISMISSED_KEY = "niko-buddy-usage-guide-prompt-dismissed"
const SIDEBAR_COLLAPSED_STORAGE_KEY = "lk-sidebar-collapsed"

function readPersistedSidebarCollapsed(): boolean {
  if (typeof localStorage === "undefined") return false
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1"
  } catch (err) {
    logger.warn("AppLayout", "failed to read sidebar collapsed preference", {
      error: toErrorMessage(err),
    })
    return false
  }
}

function persistSidebarCollapsed(collapsed: boolean): void {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0")
  } catch (err) {
    logger.warn("AppLayout", "failed to persist sidebar collapsed preference", {
      error: toErrorMessage(err),
    })
  }
}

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

async function executeFallbackBookAnalysisRetry(task: BookAnalysisTask): Promise<void> {
  const abortController = task.abortController ?? new AbortController()
  const store = useBookAnalysisStore.getState()
  store.clearRecognition?.()
  try {
    const [{ splitNovelIntoChapters }, { resolveModelConfig }] = await Promise.all([
      import("@/lib/novel/book-analysis"),
      import("@/lib/novel/tools"),
    ])
    const wikiState = useWikiStore.getState()
    const analysisLlmConfig = wikiState.aiChatModel
      ? resolveModelConfig(wikiState.aiChatModel, wikiState.llmConfig, wikiState.providerConfigs)
      : wikiState.llmConfig
    const splitResult = await splitNovelIntoChapters(
      task.config.sourcePath,
      task.projectPath,
      analysisLlmConfig,
      (progress) => {
        useBookAnalysisStore.getState().updateTaskProgress?.(task.id, {
          stage: progress.stage as BookAnalysisStage,
          stageLabel: progress.stageLabel,
          completed: progress.completed,
          total: progress.total,
          percentage: progress.percentage,
          currentItem: progress.currentItem,
        })
      },
      abortController.signal,
    )
    const latestStore = useBookAnalysisStore.getState()
    if (splitResult.success) {
      latestStore.updateTaskMetadata?.(task.id, splitResult.metadata)
      latestStore.updateTaskBookData?.(task.id, splitResult.bookId, splitResult.chapters, splitResult.bookPath)
      latestStore.triggerSidebarRefresh?.()
      latestStore.requestReopenChapterSelection?.(task.id)
    } else if (!abortController.signal.aborted) {
      latestStore.errorTask?.(task.id, "Book analysis split failed")
    }
  } catch (error) {
    const errorMessage = toErrorMessage(error)
    if (!abortController.signal.aborted && !/取消|已停止/.test(errorMessage)) {
      useBookAnalysisStore.getState().errorTask?.(task.id, errorMessage)
    }
  }
}

/**
 * 独立承接后台任务（大纲生成/拆书分析）store 订阅的通知宿主，
 * 避免后台进度每次刷新触发整个 AppLayout 壳层重渲染。
 */
function AppLayoutNotificationsHost() {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path ?? null)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const outlineTasks = useOutlineGenerationStore((s: OutlineGenerationState) => s.tasks)
  const removeOutlineTask = useOutlineGenerationStore((s: OutlineGenerationState) => s.removeTask)
  const bookAnalysisTasks = useBookAnalysisStore((s) => s.tasks)
  const removeBookAnalysisTask = useBookAnalysisStore((s) => s.removeTask)
  const retryBookAnalysisTask = useBookAnalysisStore((s) => s.retryTask)
  // 拆书分析通知：用户手动关闭的任务 ID 集合（运行中关闭后不再显示，完成后重新弹出）
  const [dismissedBookAnalysisTaskIds, setDismissedBookAnalysisTaskIds] = useState<Set<string>>(
    () => new Set(),
  )

  useEffect(() => registerBookAnalysisRetryExecutor(executeFallbackBookAnalysisRetry), [])

  const normalizedProjectPath = projectPath ? normalizePath(projectPath) : null
  const latestOutlineTask = outlineTasks
    .filter((task: OutlineGenerationTask) => {
      if (
        task.status !== "generating" &&
        task.status !== "generated" &&
        task.status !== "error"
      ) {
        return false
      }
      // BUG-06: 仅渲染归属于当前打开项目的大纲浮动通知，防止切项目后旧任务通知串扰
      if (task.projectPath) {
        if (!normalizedProjectPath) return false
        if (normalizePath(task.projectPath) !== normalizedProjectPath) return false
      }
      return true
    })
    .sort((a: OutlineGenerationTask, b: OutlineGenerationTask) => b.updatedAt - a.updatedAt)[0] ?? null

  // 拆书分析后台任务：运行中若被用户手动关闭则隐藏，完成或出错时重新弹出
  const latestBookAnalysisTask = bookAnalysisTasks
    .filter((task) => {
      if (task.status !== "running" && task.status !== "completed" && task.status !== "error") return false
      if (task.status === "completed" || task.status === "error") return true
      return !dismissedBookAnalysisTaskIds.has(task.id)
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null

  const handleOpenOutline = useCallback(async (taskId: string) => {
    const { openGeneratedOutline } = await import("@/lib/novel/director")
    return openGeneratedOutline(taskId)
  }, [])

  const handleRunOutlineIngest = useCallback(async (taskId: string) => {
    const { runOutlineIngestTask } = await import("@/lib/novel/director")
    return runOutlineIngestTask(taskId)
  }, [])

  const bookAnalysisCopy = resolveBookAnalysisCopy(latestBookAnalysisTask, t)

  return (
    <>
      <NetworkStatusBanner />
      <UpdateAvailableBanner />
      <VaultStatusBanner />
      <AppLayoutFloatingNotifications
      latestOutlineTask={latestOutlineTask}
      latestBookAnalysisTask={latestBookAnalysisTask}
      bookAnalysisTitle={bookAnalysisCopy.title}
      bookAnalysisDescription={bookAnalysisCopy.description}
      bookAnalysisDismissLabel={bookAnalysisCopy.dismissLabel}
      onOpenOutline={handleOpenOutline}
      onRunOutlineIngest={handleRunOutlineIngest}
      onRemoveOutline={removeOutlineTask}
      onDismissRunningBookAnalysis={(id) =>
        setDismissedBookAnalysisTaskIds((prev) => new Set(prev).add(id))
      }
      onRemoveBookAnalysis={removeBookAnalysisTask}
      onRetryBookAnalysis={(id) => {
        const result = retryBookAnalysisTask(id)
        if (result.ok) {
          setActiveView("bookAnalysis")
        } else {
          toast.error(
            result.reason === "already_running"
              ? t("components.layout.bookAnalysisSidebarPanel.retryAlreadyRunning")
              : result.error || t("components.layout.bookAnalysisSidebarPanel.retryFailed"),
          )
        }
      }}
      onOpenBookAnalysisView={() => setActiveView("bookAnalysis")}
    />
    </>
  )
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
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useFocusTrap(dialogRef, { active: open, autoFocus: true, onEscape: onStay })

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onStay() }}>
      <DialogContent
        ref={dialogRef}
        showCloseButton={false}
        tabIndex={-1}
        data-testid="unsaved-close-guard-dialog"
        aria-labelledby="unsaved-close-guard-title"
        aria-describedby="unsaved-close-guard-desc"
        className="w-full max-w-md gap-0 p-5 sm:max-w-md"
        onClick={(e) => { if (e.target === e.currentTarget) onStay() }}
      >
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning-foreground" />
          <div className="min-w-0">
            <DialogTitle id="unsaved-close-guard-title" className="text-base font-semibold">
              {t("appLayout.closeGuard.title")}
            </DialogTitle>
            <DialogDescription id="unsaved-close-guard-desc" className="mt-1.5 text-sm text-muted-foreground">
              {t("appLayout.closeGuard.description")}
            </DialogDescription>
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
      </DialogContent>
    </Dialog>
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

function useResponsiveShellDrawers(
  focusMode: boolean,
  activeView: string,
  novelMode: boolean,
  selectedReviewDimension: string | null,
) {
  const { isMobile, isTablet } = useResponsiveShellMode()
  const isCompactViewport = isMobile || isTablet
  const isSettings = activeView === "settings"
  const chromePolicy = getViewChromePolicy(activeView, novelMode)
  const isPolicyCollapsed = chromePolicy.sidebarMode === "collapsed"
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readPersistedSidebarCollapsed)
  const lastPersistedCollapsedRef = useRef<boolean>(sidebarCollapsed)
  const [bookOptExpandedOverride, setBookOptExpandedOverride] = useState(false)
  // 仅追踪是否跨过整书优化自动收起断点（1360px），复用共享订阅避免重复 resize 监听器。
  const isBelowBookOptBreakpoint = useIsBelowBookOptSidebarBreakpoint()
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [compactSidebarOpen, setCompactSidebarOpen] = useState(false)

  useEffect(() => {
    if (lastPersistedCollapsedRef.current === sidebarCollapsed) return
    lastPersistedCollapsedRef.current = sidebarCollapsed
    persistSidebarCollapsed(sidebarCollapsed)
  }, [sidebarCollapsed])
  useEffect(() => {
    if (selectedReviewDimension !== "book-optimization") {
      setBookOptExpandedOverride(false)
    }
  }, [selectedReviewDimension])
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

  const effectiveViewportWidth = isBelowBookOptBreakpoint
    ? BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT - 1
    : BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT
  const isBookOptAutoCollapseViewport = shouldAutoCollapseForBookOptimization(
    activeView,
    selectedReviewDimension,
    effectiveViewportWidth,
  )
  const autoCollapsedBookOpt = isBookOptAutoCollapseViewport && !bookOptExpandedOverride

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
    if (isBookOptAutoCollapseViewport) {
      const isExpandedInBookOpt = !sidebarCollapsed && bookOptExpandedOverride
      if (isExpandedInBookOpt) {
        setBookOptExpandedOverride(false)
      } else {
        setSidebarCollapsed(false)
        setBookOptExpandedOverride(true)
      }
      return
    }
    setSidebarCollapsed((v) => !v)
  }, [isCompactViewport, isBookOptAutoCollapseViewport, sidebarCollapsed, bookOptExpandedOverride])
  const handleOpenSidebar = useCallback(() => {
    if (isCompactViewport) {
      setMobileNavOpen(false)
      setCompactSidebarOpen(true)
      return
    }
    if (isBookOptAutoCollapseViewport) {
      setSidebarCollapsed(false)
      setBookOptExpandedOverride(true)
      return
    }
    setSidebarCollapsed(false)
  }, [isCompactViewport, isBookOptAutoCollapseViewport])
  const handleToggleMobileNav = useCallback(() => {
    setCompactSidebarOpen(false)
    setMobileNavOpen((v) => !v)
  }, [])

  useEffect(() => subscribeSidebarExpand(handleOpenSidebar), [handleOpenSidebar])

  const showOverlayBackdrop =
    !focusMode && ((isMobile && mobileNavOpen) || (isCompactViewport && !isSettings && !isPolicyCollapsed && compactSidebarOpen))
  const showSidebar =
    !isSettings &&
    !isPolicyCollapsed &&
    !focusMode &&
    (isCompactViewport ? compactSidebarOpen : !sidebarCollapsed && !autoCollapsedBookOpt)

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
      if (!event.shiftKey && key === "k") {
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
  const [leftWidth, setLeftWidth] = useState(220)
  const sidebarPanelRef = useRef<HTMLDivElement>(null)
  const widthRafRef = useRef<number | null>(null)
  const pendingWidthRef = useRef<number | null>(null)
  // 写作专注模式（store 持久化，默认关）：开时隐藏图标侧边栏与侧边面板，编辑区全宽。
  const focusMode = useWikiStore((s) => s.focusMode)
  const setFocusMode = useWikiStore((s) => s.setFocusMode)
  const novelMode = useWikiStore((s) => s.novelMode ?? true)
  const selectedReviewDimension = useWikiStore((s) => s.selectedReviewDimension ?? null)
  const isSettings = activeView === "settings"
  const drawers = useResponsiveShellDrawers(focusMode, activeView, novelMode, selectedReviewDimension)
  // 命令面板（Ctrl/⌘+K）：findings-1 F-12 / findings-4 ROI #1 — 键盘直达全部视图与章节
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [usageGuidePromptDismissed, setUsageGuidePromptDismissed] = useState(() => {
    /* v8 ignore next -- SSR/non-browser guard when localStorage is unavailable */
    if (typeof localStorage === "undefined") return false
    return localStorage.getItem(USAGE_GUIDE_PROMPT_DISMISSED_KEY) === "1"
  })
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    return () => {
      if (widthRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(widthRafRef.current)
        widthRafRef.current = null
      }
    }
  }, [])

  // 拖拽侧栏宽度时即时写 DOM 宽度并用 rAF 合并 React 状态更新，避免高刷鼠标每帧多次整壳重渲染。
  const handleSidebarWidthChange = useCallback((nextWidth: number) => {
    if (sidebarPanelRef.current) {
      sidebarPanelRef.current.style.width = `${nextWidth}px`
    }
    pendingWidthRef.current = nextWidth
    if (typeof requestAnimationFrame !== "function") {
      setLeftWidth(nextWidth)
      return
    }
    if (widthRafRef.current !== null) return
    widthRafRef.current = requestAnimationFrame(() => {
      widthRafRef.current = null
      const latest = pendingWidthRef.current
      if (latest !== null) setLeftWidth(latest)
    })
  }, [])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (!project) return
      const normalizedPath = normalizePath(project.path)
      // composition-root 已为当前项目完成首次文件树加载（含空项目）时跳过重复 listDirectory IPC。
      const storeState = useWikiStore.getState?.()
      if (
        storeState?.fileTreeProjectPath === normalizedPath &&
        Array.isArray(storeState.fileTree)
      ) {
        return
      }
      try {
        const tree = await listDirectory(normalizedPath)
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
      <AppLayoutNotificationsHost />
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
              ref={sidebarPanelRef}
              className="flex min-h-0 flex-1 flex-col overflow-hidden border-r bg-sidebar"
              style={drawers.isCompactViewport ? undefined : { width: leftWidth }}
            >
              <div className="min-h-0 flex-1 overflow-hidden">
                <ErrorBoundary key={`sidebar:${project?.id ?? "none"}`} resetKeys={[project?.id, activeView]}>
                  <SidebarPanel />
                </ErrorBoundary>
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
                onChange={handleSidebarWidthChange}
              />
            )}
          </aside>
        )}
        <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 overflow-hidden outline-none">
          <ErrorBoundary key={`main:${project?.id ?? "none"}`} resetKeys={[project?.id, activeView]}>
            <ContentArea />
          </ErrorBoundary>
        </main>
        </div>
      </div>
      {commandPaletteOpen ? (
        <ErrorBoundary key={`palette:${project?.id ?? "none"}`} resetKeys={[project?.id]}>
          <CommandPalette open onOpenChange={setCommandPaletteOpen} />
        </ErrorBoundary>
      ) : null}
      <UnsavedCloseConfirmDialog
        open={closeGuard.closeConfirmOpen}
        onStay={closeGuard.cancelClose}
        onConfirmExit={() => void closeGuard.confirmClose()}
      />
    </div>
  )
}
