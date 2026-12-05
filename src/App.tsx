import { useState, useEffect, useRef } from "react"
import i18n from "@/i18n"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { isTauri, pickDirectory } from "@/lib/platform"
import { openProject } from "@/commands/fs"
import { saveScheduledImportConfig } from "@/lib/project-store"
import { setupAutoSave } from "@/lib/auto-save"
import { hydrateProjectOnOpen, initializeApp } from "@/lib/composition-root"
import { AppLayout } from "@/components/layout/app-layout"
import { AppLockOverlay } from "@/components/lock/AppLockOverlay"
import { GateHost } from "@/components/gate/GateHost"
import { ConfirmDialogHost } from "@/components/ui/confirm-dialog-host"
import { requestConfirm } from "@/lib/confirm-dialog"
import { WelcomeScreen } from "@/components/project/welcome-screen"
import { CreateProjectDialog } from "@/components/project/create-project-dialog"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { LlmProviderSection } from "@/components/settings/sections/llm-provider-section"
import { formatAppTitle } from "@/lib/app-title"
import { resetProjectState } from "@/lib/reset-project-state"
import { toast } from "@/lib/toast"
import { formatOperationError } from "@/lib/format-operation-error"
import type { WikiProject } from "@/types/wiki"
import { applyTheme, watchSystemTheme } from "@/lib/theme-utils"

function App() {
  const project = useWikiStore((s) => s.project)
  const setProject = useWikiStore((s) => s.setProject)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const uiFontSizeScale = useWikiStore((s) => s.uiFontSizeScale)
  const communitySummaryError = useWikiStore((s) => s.communitySummaryError)
  const setCommunitySummaryError = useWikiStore((s) => s.setCommunitySummaryError)
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [showLlmConfigDialog, setShowLlmConfigDialog] = useState(false)
  // 记录是否从新建项目弹窗跳转去配置模型，关闭模型配置后自动回到建项弹窗并保留草稿。
  const returnToCreateAfterLlmRef = useRef(false)
  const [loading, setLoading] = useState(true)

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

  // Set up auto-save once on mount
  useEffect(() => {
    setupAutoSave()
  }, [])

  // 启动编排（组合根）：加载全部持久化配置并自动打开上次项目
  useEffect(() => {
    let cancelled = false
    void initializeApp().finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [])

  // 监听系统主题变化，当设置为跟随系统时自动切换
  const theme = useWikiStore((s) => s.theme)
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
        .catch(() => {})
    }
  }, [project?.name])

  async function handleSelectRecent(proj: WikiProject) {
    try {
      const validated = await openProject(proj.path)
      // 54 号设计隐患 1: 项目占用锁 (防跨应用 .niko-buddy/.novel 互相覆盖)
      const claim = await import("@/lib/project-owner").then((m) => m.claimProjectOwnership(validated.path))
      if (!claim.ok && claim.conflict && claim.occupant) {
        const started = new Date(claim.occupant.startedAt).toLocaleTimeString()
        if (!(await requestConfirm(`该项目正被「${claim.occupant.app}」占用（${started} 起）。\n两个引擎实例同时写入 .niko-buddy/ 与 .novel/status.json 会互相覆盖。\n\n确定继续打开？`))) return
      }
      await hydrateProjectOnOpen(validated)
    } catch (err) {
      // R2-001 / UX-G3-D4-01: 业务前缀直接作为第三参传入 formatOperationError，杜绝双前缀与直写中文。
      const formatted = formatOperationError(
        i18n.t,
        err,
        i18n.t("common.openProjectFailed", "打开项目失败"),
      )
      toast.error(
        i18n.t("common.openProjectFailedHint", {
          error: formatted,
          defaultValue: `${formatted}。请检查目录是否存在且可读，或换个目录重试。`,
        }),
      )
    }
  }

  async function handleOpenProject() {
    const path = await pickDirectory()
    if (!path) return
    try {
      const proj = await openProject(path)
      // 54 号设计隐患 1: 项目占用锁 (防跨应用 .niko-buddy/.novel 互相覆盖)
      const claim = await import("@/lib/project-owner").then((m) => m.claimProjectOwnership(proj.path))
      if (!claim.ok && claim.conflict && claim.occupant) {
        const started = new Date(claim.occupant.startedAt).toLocaleTimeString()
        if (!(await requestConfirm(`该项目正被「${claim.occupant.app}」占用（${started} 起）。\n两个引擎实例同时写入 .niko-buddy/ 与 .novel/status.json 会互相覆盖。\n\n确定继续打开？`))) return
      }
      await hydrateProjectOnOpen(proj)
    } catch (err) {
      const formatted = formatOperationError(
        i18n.t,
        err,
        i18n.t("common.openProjectFailed", "打开项目失败"),
      )
      toast.error(
        i18n.t("common.openProjectFailedHint", {
          error: formatted,
          defaultValue: `${formatted}。请检查目录是否存在且可读，或换个目录重试。`,
        }),
      )
    }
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
        i18n.t("common.initProjectFailed", "项目创建后初始化失败"),
      )
      toast.error(
        i18n.t("common.initProjectFailedHint", {
          error: formatted,
          defaultValue: `${formatted}。请重新打开该项目，或查看日志后重试。`,
        }),
      )
    }
  }

  async function handleSwitchProject() {
    // Stop scheduled import before switching projects
    import("@/lib/scheduled-import").then(({ stopScheduledImport }) => {
      stopScheduledImport()
    }).catch(() => {})

    // Save current project's scheduled import config before clearing
    const currentProject = useWikiStore.getState().project
    if (currentProject) {
      const currentConfig = useWikiStore.getState().scheduledImportConfig
      saveScheduledImportConfig(currentProject.path, currentConfig).catch(() => {})
      // 54 号设计隐患 1: 切换项目时释放占用 (仅释放本应用记录, fire-and-forget)
      import("@/lib/project-owner").then(({ releaseProjectOwnership }) =>
        releaseProjectOwnership(currentProject.path),
      ).catch(() => {})
    }

    // Clear all per-project state BEFORE flipping back to the welcome screen
    // so old data cannot leak in via any async render pass.
    await resetProjectState()
    setProject(null)
    setFileTree([])
    setSelectedFile(null)
  }

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background text-muted-foreground">
        Loading...
      </div>
    )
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
      setShowCreateDialog(true)
    }
  }

  return (
    <>
      {!project ? (
        <WelcomeScreen
          onCreateProject={() => setShowCreateDialog(true)}
          onOpenProject={handleOpenProject}
          onSelectProject={handleSelectRecent}
          onConfigureLlm={handleConfigureLlmFromWelcome}
        />
      ) : (
        <AppLayout onSwitchProject={handleSwitchProject} />
      )}
      <CreateProjectDialog
        open={showCreateDialog}
        onOpenChange={setShowCreateDialog}
        onCreated={handleProjectCreated}
        onConfigureLlm={handleConfigureLlmFromCreate}
      />
      {/* P0-02：独立模型配置框在无项目欢迎屏与已开项目建项弹窗中统一可用，关闭后按来源回到建项弹窗 */}
      <Dialog open={showLlmConfigDialog} onOpenChange={handleLlmConfigOpenChange}>
        <DialogContent
          className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"
          closeLabel={i18n.t("common.close")}
        >
          <DialogHeader>
            <DialogTitle>{i18n.t("settings.sections.llm.title")}</DialogTitle>
            <DialogDescription>{i18n.t("settings.sections.llm.description")}</DialogDescription>
          </DialogHeader>
          <LlmProviderSection />
        </DialogContent>
      </Dialog>
      {/* 门与锁最后挂载：欢迎屏与主布局都是 fixed inset-0，先挂会被遮住指针事件。 */}
      <AppLockOverlay />
      <GateHost />
      <ConfirmDialogHost />
    </>
  )
}

export default App
