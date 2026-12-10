import { Suspense, lazy, useState, useEffect, useRef, useCallback } from "react"
import i18n from "@/i18n"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { isTauri, pickDirectory } from "@/lib/platform"
import { openProject } from "@/commands/fs"
import { saveScheduledImportConfig } from "@/lib/project-store"
import { setupAutoSave } from "@/lib/auto-save"
import { hydrateProjectOnOpen, initializeApp } from "@/lib/composition-root"
import { APP_LOCK_CONFIGURED_STORAGE_KEY, AppLockOverlay } from "@/components/lock/AppLockOverlay"
import { logger, safeStorageGet, toErrorMessage } from "@/lib/utils"
import { ConfirmDialogHost } from "@/components/ui/confirm-dialog-host"
import { ErrorBoundary } from "@/components/error-boundary"
import { requestConfirm } from "@/lib/confirm-dialog"
import { WelcomeScreen } from "@/components/project/welcome-screen"
import { advanceProjectGeneration, armColdStartResetSkip } from "@/lib/project-reset-registry"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { formatAppTitle } from "@/lib/app-title"
import { resetProjectState } from "@/lib/reset-project-state"
import { toast } from "@/lib/toast"
import { formatOperationError } from "@/lib/format-operation-error"
import type { WikiProject } from "@/types/wiki"
import { applyTheme, watchSystemTheme } from "@/lib/theme-utils"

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
const LlmProviderSection = lazy(() =>
  import("@/components/settings/sections/llm-provider-section").then((m) => ({
    default: m.LlmProviderSection,
  })),
)

function WorkspaceLoadingFallback() {
  return (
    <div className="flex h-screen items-center justify-center bg-background text-muted-foreground">
      {i18n.t("common.loading")}
    </div>
  )
}

function releaseCurrentProjectBeforeSwitch(): void {
  // 立即推进代际令牌，令旧项目尚未完成的 fire-and-forget 后台同步任务失效。
  advanceProjectGeneration()
  // Stop scheduled import before switching projects
  import("@/lib/scheduled-import").then(({ stopScheduledImport }) => {
    stopScheduledImport()
  }).catch((err) => { logger.warn("App", "stopScheduledImport failed on switch", { error: toErrorMessage(err) }) })

  // Save current project's scheduled import config before clearing
  const currentProject = useWikiStore.getState().project
  if (currentProject) {
    const currentConfig = useWikiStore.getState().scheduledImportConfig
    saveScheduledImportConfig(currentProject.path, currentConfig).catch((err) => { logger.warn("App", "saveScheduledImportConfig failed on switch", { error: toErrorMessage(err) }) })
    // 54 号设计隐患 1: 切换项目时释放占用 (仅释放本应用记录, fire-and-forget)
    import("@/lib/project-owner").then(({ releaseProjectOwnership }) =>
      releaseProjectOwnership(currentProject.path),
    ).catch((err) => { logger.warn("App", "releaseProjectOwnership failed on switch", { error: toErrorMessage(err) }) })
  }
}

/** 已解锁并完成初始化后的主工作区壳层（含欢迎屏、工作台、建项与模型配置弹窗）。 */
function AppWorkspaceShell() {
  const project = useWikiStore((s) => s.project)
  const setProject = useWikiStore((s) => s.setProject)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [hasOpenedCreateDialog, setHasOpenedCreateDialog] = useState(false)
  const [showLlmConfigDialog, setShowLlmConfigDialog] = useState(false)
  // 记录是否从新建项目弹窗跳转去配置模型，关闭模型配置后自动回到建项弹窗并保留草稿。
  const returnToCreateAfterLlmRef = useRef(false)
  const openCreateDialog = () => { setHasOpenedCreateDialog(true); setShowCreateDialog(true) }

  async function openAndHydrateProject(targetPath: string) {
    try {
      const proj = await openProject(targetPath)
      // 54 号设计隐患 1: 项目占用锁 (防跨应用 .niko-buddy/.novel 互相覆盖)
      const claim = await import("@/lib/project-owner").then((m) => m.claimProjectOwnership(proj.path))
      if (!claim.ok && claim.conflict && claim.occupant) {
        const started = new Date(claim.occupant.startedAt).toLocaleTimeString()
        if (!(await requestConfirm(i18n.t("common.projectOccupiedConfirm", { app: claim.occupant.app, started })))) return
      }
      await hydrateProjectOnOpen(proj)
    } catch (err) {
      // R2-001 / UX-G3-D4-01: 业务前缀直接作为第三参传入 formatOperationError，杜绝双前缀与直写中文。
      const formatted = formatOperationError(
        i18n.t,
        err,
        i18n.t("common.openProjectFailed"),
      )
      toast.error(
        i18n.t("common.openProjectFailedHint", {
          error: formatted,
        }),
      )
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
    try {
      // 新建项目：默认 novel 项目落 director 写作生产台（J01-T02 F-005）；
      // 若通过零 Key Antigravity 路径创建，则按显式 landingView 落 antigravityAcp。
      await hydrateProjectOnOpen(proj, {
        fromCreate: true,
        ...(options?.landingView ? { landingView: options.landingView } : {}),
      })
    } catch (err) {
      const formatted = formatOperationError(
        i18n.t,
        err,
        i18n.t("common.initProjectFailed"),
      )
      toast.error(
        i18n.t("common.initProjectFailedHint", {
          error: formatted,
        }),
      )
    }
  }

  async function handleSwitchProject() {
    releaseCurrentProjectBeforeSwitch()
    // Clear all per-project state BEFORE flipping back to the welcome screen
    // so old data cannot leak in via any async render pass.
    await resetProjectState()
    setProject(null)
    setFileTree([])
    setSelectedFile(null)
  }

  function handleConfigureLlmFromWelcome() {
    returnToCreateAfterLlmRef.current = false
    setShowLlmConfigDialog(true)
  }

  function handleConfigureLlmFromCreate() {
    returnToCreateAfterLlmRef.current = true
    setShowLlmConfigDialog(true)
  }

  function handleLlmConfigOpenChange(open: boolean) {
    setShowLlmConfigDialog(open)
    if (!open && returnToCreateAfterLlmRef.current) {
      returnToCreateAfterLlmRef.current = false
      openCreateDialog()
    }
  }

  return (
    <>
      {!project ? (
        <WelcomeScreen
          onCreateProject={openCreateDialog}
          onOpenProject={handleOpenProject}
          onSelectProject={handleSelectRecent}
          onConfigureLlm={handleConfigureLlmFromWelcome}
        />
      ) : (
        <Suspense fallback={<WorkspaceLoadingFallback />}>
          <AppLayout onSwitchProject={handleSwitchProject} />
        </Suspense>
      )}
      {hasOpenedCreateDialog ? (
        <Suspense fallback={null}>
          <CreateProjectDialog
            open={showCreateDialog}
            onOpenChange={setShowCreateDialog}
            onCreated={handleProjectCreated}
            onConfigureLlm={handleConfigureLlmFromCreate}
          />
        </Suspense>
      ) : null}
      {/* P0-02：独立模型配置框在无项目欢迎屏与已开项目建项弹窗中统一可用，关闭后按来源回到建项弹窗 */}
      <Dialog open={showLlmConfigDialog} onOpenChange={handleLlmConfigOpenChange}>
        <DialogContent
          className="max-h-[85vh] overflow-y-auto overflow-x-hidden sm:max-w-2xl"
          closeLabel={i18n.t("common.close")}
        >
          <DialogHeader>
            <DialogTitle>{i18n.t("settings.sections.llm.title")}</DialogTitle>
            <DialogDescription>{i18n.t("settings.sections.llm.description")}</DialogDescription>
          </DialogHeader>
          {showLlmConfigDialog ? <Suspense fallback={null}><LlmProviderSection hideHeader /></Suspense> : null}
        </DialogContent>
      </Dialog>
    </>
  )
}

function App() {
  const project = useWikiStore((s) => s.project)
  const uiFontSizeScale = useWikiStore((s) => s.uiFontSizeScale)
  const communitySummaryError = useWikiStore((s) => s.communitySummaryError)
  const setCommunitySummaryError = useWikiStore((s) => s.setCommunitySummaryError)
  const [loading, setLoading] = useState(true)
  // 桌面端或曾配置过应用锁时先保持锁定未就绪，待 AppLockOverlay 验证/确认未配置后再初始化与写盘。
  const [lockReady, setLockReady] = useState(
    () => !isTauri() && safeStorageGet(APP_LOCK_CONFIGURED_STORAGE_KEY) !== "1",
  )
  const handleLockReady = useCallback(() => {
    setLockReady(true)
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

  // 仅在应用锁确认放行后启动自动保存与初始化，锁屏/IPC 阻断态绝不提前读取项目或写盘
  useEffect(() => {
    if (!lockReady) return
    return setupAutoSave()
  }, [lockReady])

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
      {!lockReady || loading ? (
        <div className="flex h-screen items-center justify-center bg-background text-muted-foreground">
          {i18n.t("common.loading")}
        </div>
      ) : (
        <AppWorkspaceShell />
      )}
      {/* 门与锁最后挂载：欢迎屏与主布局都是 fixed inset-0，先挂会被遮住指针事件。 */}
      <AppLockOverlay onReady={handleLockReady} />
      {lockReady && !loading && Boolean(project) && isTauri() ? (
        <ErrorBoundary fallback={null}>
          <Suspense fallback={null}>
            <GateHost />
          </Suspense>
        </ErrorBoundary>
      ) : null}
      <ConfirmDialogHost />
    </>
  )
}

export default App
