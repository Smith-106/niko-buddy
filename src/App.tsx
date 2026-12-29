import { Suspense, lazy, useState, useEffect, useLayoutEffect, useRef, useCallback } from "react"
import i18n from "@/i18n"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { isTauri, pickDirectory } from "@/lib/platform"
import { openProject } from "@/commands/fs"
import { saveScheduledImportConfig } from "@/lib/project-store"
import { setupAutoSave } from "@/lib/auto-save"
import { hydrateProjectOnOpen, initializeApp } from "@/lib/composition-root"
import { APP_LOCK_CONFIGURED_STORAGE_KEY, AppLockOverlay } from "@/components/lock/AppLockOverlay"
import { logger, safeStorageGet, toErrorMessage } from "@/lib/utils"
import { ErrorBoundary } from "@/components/error-boundary"
import { requestConfirm, subscribeConfirmDialog } from "@/lib/confirm-dialog"
import { advanceProjectGeneration, armColdStartResetSkip } from "@/lib/project-reset-registry"
import { formatAppTitle } from "@/lib/app-title"
import { resetProjectState } from "@/lib/reset-project-state"
import { toast } from "@/lib/toast"
import { formatOperationError } from "@/lib/format-operation-error"
import type { WikiProject } from "@/types/wiki"
import { applyTheme, watchSystemTheme } from "@/lib/theme-utils"
import {
  markCloudAiConsentHostFailed,
  markCloudAiConsentHostMounted,
} from "@/lib/privacy-consent"

// AUD-P01：将主工作台、写入确认门宿主与模型配置弹窗切到按需懒加载，
// 避免冷启动首屏预载整个 novel 运行时、Milkdown/KaTeX 编辑器与大型设置视图。
const AppLayout = lazy(() =>
  import("@/components/layout/app-layout").then((m) => ({ default: m.AppLayout })),
)
const CreateProjectDialog = lazy(() =>
  import("@/components/project/create-project-dialog").then((m) => ({
    default: m.CreateProjectDialog,
  })),
)
const GateHost = lazy(() =>
  import("@/components/gate/GateHost").then((m) => ({ default: m.GateHost })),
)
const LlmConfigDialog = lazy(() =>
  import("@/components/project/llm-config-dialog").then((m) => ({
    default: m.LlmConfigDialog,
  })),
)
const WelcomeScreen = lazy(() =>
  import("@/components/project/welcome-screen").then((m) => ({
    default: m.WelcomeScreen,
  })),
)
const LazyConfirmDialogHost = lazy(() =>
  import("@/components/ui/confirm-dialog-host").then((m) => ({
    default: m.ConfirmDialogHost,
  })),
)
const LazyCloudAiConsentDialog = lazy(() =>
  import("@/components/legal/cloud-ai-consent-dialog").then((m) => ({
    default: m.CloudAiConsentDialog,
  })),
)

function DeferredConfirmDialogHost() {
  const [shouldMount, setShouldMount] = useState(false)

  useEffect(() => {
    return subscribeConfirmDialog((active) => {
      if (active) setShouldMount(true)
    })
  }, [])

  if (!shouldMount) return null
  return (
    <Suspense fallback={null}>
      <LazyConfirmDialogHost />
    </Suspense>
  )
}

function WorkspaceLoadingFallback() {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="workspace-loading-skeleton"
      className="flex h-screen flex-col bg-background text-muted-foreground"
    >
      <span className="sr-only">{i18n.t("common.loading")}</span>
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/60 bg-muted/30 px-4">
        <div className="h-4 w-28 animate-pulse rounded bg-muted/70" />
        <div className="h-5 w-44 animate-pulse rounded-lg bg-muted/60" />
        <div className="flex items-center gap-2">
          <div className="h-5 w-5 animate-pulse rounded-md bg-muted/60" />
          <div className="h-5 w-5 animate-pulse rounded-md bg-muted/60" />
        </div>
      </div>
      <div className="flex min-h-0 flex-1 gap-4 p-6">
        <div className="hidden w-52 shrink-0 flex-col gap-3 rounded-xl border border-border/40 bg-muted/25 p-4 md:flex">
          <div className="h-4 w-24 animate-pulse rounded bg-muted/70" />
          <div className="h-3.5 w-full animate-pulse rounded bg-muted/55" />
          <div className="h-3.5 w-5/6 animate-pulse rounded bg-muted/55" />
          <div className="h-3.5 w-4/6 animate-pulse rounded bg-muted/55" />
        </div>
        <div className="flex flex-1 flex-col gap-4 rounded-xl border border-border/40 bg-muted/20 p-6">
          <div className="h-6 w-56 animate-pulse rounded-lg bg-muted/70" />
          <div className="h-3.5 w-full animate-pulse rounded bg-muted/55" />
          <div className="h-3.5 w-11/12 animate-pulse rounded bg-muted/55" />
          <div className="h-3.5 w-3/4 animate-pulse rounded bg-muted/55" />
        </div>
      </div>
    </div>
  )
}

const SWITCH_RELEASE_TIMEOUT_MS = 2_000

function GateHostErrorBanner({ onReload }: { onReload: () => void }) {
  return (
    <div
      role="alert"
      data-testid="gate-host-error-banner"
      className="fixed top-10 inset-x-0 z-[70] flex items-center justify-between gap-3 border-b border-destructive/40 bg-destructive/15 px-4 py-2 text-xs text-destructive backdrop-blur-sm"
    >
      <span className="min-w-0 flex-1">
        {i18n.t("gate.hostCrashed.message")}
      </span>
      <button
        type="button"
        data-testid="gate-host-reload"
        onClick={onReload}
        className="shrink-0 rounded-md border border-destructive/40 bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
      >
        {i18n.t("gate.hostCrashed.reload")}
      </button>
    </div>
  )
}

async function releaseCurrentProjectBeforeSwitch(): Promise<void> {
  // 立即推进代际令牌，令旧项目尚未完成的 fire-and-forget 后台同步任务失效。
  advanceProjectGeneration()

  const tasks: Promise<unknown>[] = [
    import("@/lib/scheduled-import")
      .then(({ stopScheduledImport }) => stopScheduledImport())
      .catch((err) => {
        logger.warn("App", "stopScheduledImport failed on switch", { error: toErrorMessage(err) })
      }),
  ]

  // Save current project's scheduled import config and release ownership before clearing
  const currentProject = useWikiStore.getState().project
  if (currentProject) {
    const currentConfig = useWikiStore.getState().scheduledImportConfig
    tasks.push(
      saveScheduledImportConfig(currentProject.path, currentConfig).catch((err) => {
        logger.warn("App", "saveScheduledImportConfig failed on switch", {
          error: toErrorMessage(err),
        })
      }),
    )
    // 54 号设计隐患 1: 切换项目时有序释放占用（含 2000ms 超时兜底防止卡死切屏）
    tasks.push(
      import("@/lib/project-owner")
        .then(({ releaseProjectOwnership }) => releaseProjectOwnership(currentProject.path))
        .catch((err) => {
          logger.warn("App", "releaseProjectOwnership failed on switch", {
            error: toErrorMessage(err),
          })
        }),
    )
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timeoutId = setTimeout(() => resolve("timeout"), SWITCH_RELEASE_TIMEOUT_MS)
  })
  try {
    const outcome = await Promise.race([
      Promise.allSettled(tasks).then(() => "settled" as const),
      timeoutPromise,
    ])
    if (outcome === "timeout") {
      logger.warn("App", "releaseCurrentProjectBeforeSwitch timed out; proceeding with switch", {
        timeoutMs: SWITCH_RELEASE_TIMEOUT_MS,
      })
    }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
  }
}

function useProjectWorkspaceActions() {
  const setProject = useWikiStore((s) => s.setProject)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  // 防止快速连点打开/创建/切回项目时的异步竞态互相覆盖工作区状态。
  const projectActionEpochRef = useRef(0)

  async function openAndHydrateProject(targetPath: string) {
    const epoch = ++projectActionEpochRef.current
    try {
      const proj = await openProject(targetPath)
      if (epoch !== projectActionEpochRef.current) return
      // 54 号设计隐患 1: 项目占用锁 (防跨应用 .niko-buddy/.novel 互相覆盖)
      const claim = await import("@/lib/project-owner").then((m) => m.claimProjectOwnership(proj.path))
      if (epoch !== projectActionEpochRef.current) return
      if (!claim.ok && claim.conflict && claim.occupant) {
        const started = new Date(claim.occupant.startedAt).toLocaleTimeString()
        if (!(await requestConfirm(i18n.t("common.projectOccupiedConfirm", { app: claim.occupant.app, started })))) return
        if (epoch !== projectActionEpochRef.current) return
      }
      await hydrateProjectOnOpen(proj)
    } catch (err) {
      if (epoch !== projectActionEpochRef.current) return
      // R2-001 / UX-G3-D4-01: 业务前缀直接作为第三参传入 formatOperationError，杜绝双前缀与直写中文。
      const formatted = formatOperationError(i18n.t, err, i18n.t("common.openProjectFailed"))
      toast.error(i18n.t("common.openProjectFailedHint", { error: formatted }))
    }
  }

  async function handleSelectRecent(proj: WikiProject) {
    await openAndHydrateProject(proj.path)
  }

  async function handleOpenProject() {
    const path = await pickDirectory()
    if (path) await openAndHydrateProject(path)
  }

  async function handleProjectCreated(
    proj: WikiProject,
    options?: { landingView?: WikiState["activeView"] },
  ) {
    const epoch = ++projectActionEpochRef.current
    try {
      // 新建项目：默认 novel 项目落 director 写作生产台（J01-T02 F-005）；
      // 若通过零 Key Antigravity 路径创建，则按显式 landingView 落 antigravityAcp。
      await hydrateProjectOnOpen(proj, {
        fromCreate: true,
        ...(options?.landingView ? { landingView: options.landingView } : {}),
      })
    } catch (err) {
      if (epoch !== projectActionEpochRef.current) return
      const formatted = formatOperationError(i18n.t, err, i18n.t("common.initProjectFailed"))
      toast.error(i18n.t("common.initProjectFailedHint", { error: formatted }))
    }
  }

  async function handleSwitchProject() {
    const epoch = ++projectActionEpochRef.current
    await releaseCurrentProjectBeforeSwitch()
    if (epoch !== projectActionEpochRef.current) return
    // Clear all per-project state BEFORE flipping back to the welcome screen
    // so old data cannot leak in via any async render pass.
    await resetProjectState()
    if (epoch !== projectActionEpochRef.current) return
    setProject(null)
    setFileTree([])
    setSelectedFile(null)
  }

  return { handleSelectRecent, handleOpenProject, handleProjectCreated, handleSwitchProject }
}

/** 已解锁并完成初始化后的主工作区壳层（含欢迎屏、工作台、建项与模型配置弹窗）。 */
function AppWorkspaceShell() {
  const project = useWikiStore((s) => s.project)
  const { handleSelectRecent, handleOpenProject, handleProjectCreated, handleSwitchProject } =
    useProjectWorkspaceActions()
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [hasOpenedCreateDialog, setHasOpenedCreateDialog] = useState(false)
  const [showLlmConfigDialog, setShowLlmConfigDialog] = useState(false)
  const [hasOpenedLlmConfigDialog, setHasOpenedLlmConfigDialog] = useState(false)
  // 记录是否从新建项目弹窗跳转去配置模型，关闭模型配置后自动回到建项弹窗并保留草稿。
  const returnToCreateAfterLlmRef = useRef(false)
  const openCreateDialog = () => { setHasOpenedCreateDialog(true); setShowCreateDialog(true) }

  function handleConfigureLlmFromWelcome() {
    returnToCreateAfterLlmRef.current = false
    setHasOpenedLlmConfigDialog(true)
    setShowLlmConfigDialog(true)
  }

  function handleConfigureLlmFromCreate() {
    returnToCreateAfterLlmRef.current = true
    setHasOpenedLlmConfigDialog(true)
    setShowLlmConfigDialog(true)
  }

  function handleLlmConfigOpenChange(open: boolean) {
    setShowLlmConfigDialog(open)
    if (!open && returnToCreateAfterLlmRef.current) {
      returnToCreateAfterLlmRef.current = false
      openCreateDialog()
    }
  }

  const handleSwitchProjectRef = useRef(handleSwitchProject)
  handleSwitchProjectRef.current = handleSwitchProject
  useEffect(() => {
    const onRequestSwitch = (event: Event) => {
      event.preventDefault()
      void handleSwitchProjectRef.current()
    }
    window.addEventListener("qmai:switch-project", onRequestSwitch)
    return () => window.removeEventListener("qmai:switch-project", onRequestSwitch)
  }, [])

  return (
    <>
      {!project ? (
        <ErrorBoundary resetKeys={["welcome"]}>
          <Suspense fallback={<WorkspaceLoadingFallback />}>
            <WelcomeScreen
              onCreateProject={openCreateDialog}
              onOpenProject={handleOpenProject}
              onSelectProject={handleSelectRecent}
              onConfigureLlm={handleConfigureLlmFromWelcome}
            />
          </Suspense>
        </ErrorBoundary>
      ) : (
        <ErrorBoundary resetKeys={[project.path]}>
          <Suspense fallback={<WorkspaceLoadingFallback />}>
            <AppLayout onSwitchProject={handleSwitchProject} />
          </Suspense>
        </ErrorBoundary>
      )}
      {hasOpenedCreateDialog ? (
        <ErrorBoundary resetKeys={[showCreateDialog]}>
          <Suspense fallback={null}>
            <CreateProjectDialog
              open={showCreateDialog}
              onOpenChange={setShowCreateDialog}
              onCreated={handleProjectCreated}
              onConfigureLlm={handleConfigureLlmFromCreate}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}
      {/* P0-02：独立模型配置框在无项目欢迎屏与已开项目建项弹窗中统一可用，关闭后按来源回到建项弹窗 */}
      {hasOpenedLlmConfigDialog ? (
        <ErrorBoundary resetKeys={[showLlmConfigDialog]}>
          <Suspense fallback={null}>
            <LlmConfigDialog
              open={showLlmConfigDialog}
              onOpenChange={handleLlmConfigOpenChange}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </>
  )
}

function App() {
  const project = useWikiStore((s) => s.project)
  const uiFontSizeScale = useWikiStore((s) => s.uiFontSizeScale)
  const communitySummaryError = useWikiStore((s) => s.communitySummaryError)
  const setCommunitySummaryError = useWikiStore((s) => s.setCommunitySummaryError)
  const [loading, setLoading] = useState(true)
  const [gateHostRetryKey, setGateHostRetryKey] = useState(0)
  // 桌面端或曾配置过应用锁时先保持锁定未就绪，待 AppLockOverlay 验证/确认未配置后再初始化与写盘。
  const [lockReady, setLockReady] = useState(
    () => !isTauri() && safeStorageGet(APP_LOCK_CONFIGURED_STORAGE_KEY) !== "1",
  )
  const [runtimeLocked, setRuntimeLocked] = useState(false)
  const handleLockReady = useCallback(() => {
    setLockReady(true)
  }, [])
  const handleLockStateChange = useCallback((locked: boolean) => {
    setRuntimeLocked(locked)
  }, [])
  const handleReloadGateHost = useCallback(() => {
    setGateHostRetryKey((prev) => prev + 1)
  }, [])
  const handleConsentDialogError = useCallback(() => {
    markCloudAiConsentHostFailed()
  }, [])

  // 同步声明云端 AI 知情同意 UI 宿主已挂载，确保懒块加载期间出站请求必须等待或 fail-closed。
  useLayoutEffect(() => {
    markCloudAiConsentHostMounted(true)
    return () => {
      markCloudAiConsentHostMounted(false)
    }
  }, [])

  useEffect(() => {
    document.documentElement.style.fontSize = `${Math.round(uiFontSizeScale * 100)}%`
  }, [uiFontSizeScale])

  // 监听社区摘要生成错误，弹窗提示
  useEffect(() => {
    if (communitySummaryError) {
      toast.error(i18n.t("novel.settings.communitySummaryFailed", { message: communitySummaryError }))
      setCommunitySummaryError(null)
    }
  }, [communitySummaryError, setCommunitySummaryError])

  // 仅在应用锁确认放行且当前未处于运行期锁屏态时保持自动保存活跃，锁屏期间绝不写盘
  useEffect(() => {
    if (!lockReady || runtimeLocked) return
    return setupAutoSave()
  }, [lockReady, runtimeLocked])

  const coldStartArmedRef = useRef(false)
  useEffect(() => {
    if (!lockReady) return
    // 冷启动初始化前仅启用一次空会话跳过守卫，避免首次打开项目时无条件加载重型后台清理模块。
    if (!coldStartArmedRef.current) {
      coldStartArmedRef.current = true
      armColdStartResetSkip()
    }
    let cancelled = false
    void initializeApp().finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [lockReady])

  // 监听系统主题变化，当设置为跟随系统时自动切换
  const theme = useWikiStore((s) => s.theme)
  useEffect(() => {
    const handleSyncTheme = (event: Event) => {
      const next = (event as CustomEvent<string>).detail
      if (next === "light" || next === "dark" || next === "deep-blue" || next === "eye-care" || next === "paper-ink" || next === "system") {
        useWikiStore.getState().setTheme(next)
      }
    }
    window.addEventListener("qmai:sync-theme", handleSyncTheme)
    return () => window.removeEventListener("qmai:sync-theme", handleSyncTheme)
  }, [])
  useEffect(() => {
    if (theme === "system") {
      applyTheme("system")
      const unwatch = watchSystemTheme(() => {
        applyTheme("system")
      })
      return unwatch
    } else {
      applyTheme(theme)
    }
  }, [theme])

  useEffect(() => {
    const title = formatAppTitle(project?.name)
    document.title = title
    if (isTauri()) {
      import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title))
        .catch((err) => { logger.warn("App", "setWindowTitle failed", { error: toErrorMessage(err) }) })
    }
  }, [project?.name])

  return (
    <>
      {!lockReady || runtimeLocked || loading ? (
        <WorkspaceLoadingFallback />
      ) : (
        <AppWorkspaceShell />
      )}
      {/* 门与锁最后挂载：欢迎屏与主布局都是 fixed inset-0，先挂会被遮住指针事件。 */}
      <AppLockOverlay onReady={handleLockReady} onLockStateChange={handleLockStateChange} />
      {lockReady && !runtimeLocked && !loading && Boolean(project) && isTauri() ? (
        <ErrorBoundary
          key={gateHostRetryKey}
          resetKeys={[gateHostRetryKey, project?.path]}
          fallback={<GateHostErrorBanner onReload={handleReloadGateHost} />}
        >
          <Suspense fallback={null}>
            <GateHost key={gateHostRetryKey} />
          </Suspense>
        </ErrorBoundary>
      ) : null}
      <ErrorBoundary fallback={null}>
        <DeferredConfirmDialogHost />
      </ErrorBoundary>
      <ErrorBoundary fallback={null} onError={handleConsentDialogError}>
        <Suspense fallback={null}>
          <LazyCloudAiConsentDialog />
        </Suspense>
      </ErrorBoundary>
    </>
  )
}

export default App
