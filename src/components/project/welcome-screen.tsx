import { useEffect, useRef, useState } from "react"
import { FolderOpen, Plus, Clock, X, Database } from "lucide-react"
import { useFocusTrap } from "@/hooks/use-focus-trap"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { getRecentProjects, removeFromRecentProjects } from "@/lib/project-store"
import { clearOnboardingForceExpand } from "@/lib/onboarding-funnel"
import type { WikiProject } from "@/types/wiki"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"
import logoImg from "@/assets/niko-buddy-logo.png"
import { NetworkStatusBanner } from "@/components/layout/network-status-banner"
import { WelcomeWizard } from "./welcome-wizard"

interface WelcomeScreenProps {
  onCreateProject: () => void
  onOpenProject: () => void
  onSelectProject: (project: WikiProject) => void
  onConfigureLlm?: () => void
}

type TranslateFn = ReturnType<typeof useTranslation>["t"]

function RecentProjectsList({
  projects,
  onSelectProject,
  onRemoveRecent,
  t,
}: {
  projects: WikiProject[]
  onSelectProject: (project: WikiProject) => void
  onRemoveRecent: (e: React.MouseEvent, path: string) => void
  t: TranslateFn
}) {
  return (
    <section className="w-full" aria-label={t("welcome.recentProjects")}>
      <div className="mb-2.5 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{t("welcome.recentProjects")}</span>
      </div>
      <div className="editorial-paper-sheet overflow-hidden">
        {projects.map((proj) => (
          <div
            key={proj.path}
            className="group flex w-full items-center justify-between border-b border-border/60 px-4 py-3 text-left transition-colors last:border-b-0 hover:bg-accent/60"
          >
            <button
              type="button"
              onClick={() => {
                clearOnboardingForceExpand()
                onSelectProject(proj)
              }}
              className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="truncate text-sm font-semibold text-foreground">{proj.name}</div>
              <div className="truncate text-xs text-muted-foreground">
                {proj.path}
              </div>
            </button>
            <button
              type="button"
              onClick={(e) => onRemoveRecent(e, proj.path)}
              aria-label={t("welcome.removeRecentAria", { name: proj.name })}
              title={t("welcome.removeRecentAria", { name: proj.name })}
              className="ml-2 shrink-0 rounded-md p-1.5 opacity-60 transition-opacity hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100 focus:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </section>
  )
}

function WelcomeHeroColumn({
  novelMode,
  hasRecent,
  isRestoring,
  onCreateProject,
  onOpenProject,
  onConfigureLlm,
  onRequestRestore,
  t,
}: {
  novelMode: boolean
  hasRecent: boolean
  isRestoring: boolean
  onCreateProject: () => void
  onOpenProject: () => void
  onConfigureLlm?: () => void
  onRequestRestore: () => void
  t: TranslateFn
}) {
  return (
    <div className={`flex w-full flex-col gap-6 ${hasRecent ? "items-center lg:items-start" : "items-center"}`}>
      <header className={`flex flex-col items-center text-center ${hasRecent ? "lg:items-start lg:text-left" : ""}`}>
        <div className="editorial-paper-sheet mb-3 inline-flex h-14 w-14 items-center justify-center rounded-2xl p-2">
          <img
            src={logoImg}
            alt={t("iconSidebar.logoAlt")}
            className="h-10 w-10 rounded-xl"
          />
        </div>
        <h1 className="text-3xl font-semibold tracking-tight text-foreground">{t(novelMode ? "novel.app.title" : "app.title")}</h1>
        <p className="mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
          {t(novelMode ? "novel.app.subtitle" : "app.subtitle")}
        </p>
      </header>

      <div className={`flex w-full max-w-sm flex-wrap items-center justify-center gap-3 ${hasRecent ? "lg:justify-start" : ""}`}>
        <Button
          size="lg"
          className="min-w-[9.5rem] flex-1"
          onClick={() => {
            clearOnboardingForceExpand()
            onCreateProject()
          }}
        >
          <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
          {t("welcome.newProject")}
        </Button>
        <Button
          variant="outline"
          size="lg"
          className="min-w-[9.5rem] flex-1"
          onClick={() => {
            clearOnboardingForceExpand()
            onOpenProject()
          }}
        >
          <FolderOpen className="mr-2 h-4 w-4" aria-hidden="true" />
          {t("welcome.openProject")}
        </Button>
      </div>

      {/* Writer-first 3 步交互引导（兼容 quick-start 入口与折叠持久化） */}
      <WelcomeWizard
        onCreateProject={onCreateProject}
        onOpenProject={onOpenProject}
        onConfigureLlm={onConfigureLlm}
        hasRecentProjects={hasRecent}
      />

      {/* J01-T05：恢复数据降级为底部次级入口（ghost+小字），主操作=新建/打开 */}
      <div className={`flex w-full flex-wrap items-center justify-center gap-2 border-t border-border/60 pt-4 text-xs text-muted-foreground ${hasRecent ? "lg:justify-start" : ""}`}>
        <span>{t("welcome.restoreHint")}</span>
        <Button variant="ghost" size="sm" onClick={onRequestRestore} disabled={isRestoring}>
          <Database className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {isRestoring ? t("welcome.restoring") : t("welcome.restoreBackup")}
        </Button>
      </div>
    </div>
  )
}

function RestoreBackupConfirmDialog({
  open,
  dialogRef,
  onCancel,
  onConfirm,
  t,
}: {
  open: boolean
  dialogRef: React.RefObject<HTMLDivElement | null>
  onCancel: () => void
  onConfirm: () => void
  t: TranslateFn
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel() }}>
      <DialogContent
        ref={dialogRef}
        showCloseButton={false}
        tabIndex={-1}
        className="w-full max-w-sm gap-0 p-5 sm:max-w-sm"
        aria-labelledby="restore-backup-confirm-title"
        aria-describedby="restore-backup-confirm-desc"
      >
        <DialogTitle id="restore-backup-confirm-title" className="text-base font-semibold">
          {t("welcome.restoreConfirmTitle")}
        </DialogTitle>
        <DialogDescription id="restore-backup-confirm-desc" className="mt-2 text-sm text-muted-foreground">
          {t("welcome.restoreConfirmBody")}
        </DialogDescription>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onCancel}>
            {t("project.cancel")}
          </Button>
          <Button size="sm" onClick={onConfirm}>
            {t("welcome.restoreConfirmGo")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function WelcomeScreen({
  onCreateProject,
  onOpenProject,
  onSelectProject,
  onConfigureLlm,
}: WelcomeScreenProps) {
  const { t } = useTranslation()
  const novelMode = useWikiStore((s) => s.novelMode)
  const [recentProjects, setRecentProjects] = useState<WikiProject[]>([])
  const [isRestoring, setIsRestoring] = useState(false)
  // J01-T05 (F-001)：恢复数据为低频高危操作——需应用内确认，不直接用原生 alert/一键触发
  const [confirmRestore, setConfirmRestore] = useState(false)

  useEffect(() => {
    getRecentProjects().then(setRecentProjects).catch((err) => { logger.warn("welcome-screen", "getRecentProjects failed", { error: toErrorMessage(err) }) })
  }, [])

  const restoreDialogRef = useRef<HTMLDivElement | null>(null)
  useFocusTrap(restoreDialogRef, { active: confirmRestore, autoFocus: true, onEscape: () => setConfirmRestore(false) })

  async function handleRemoveRecent(e: React.MouseEvent, path: string) {
    e.stopPropagation()
    await removeFromRecentProjects(path)
    const updated = await getRecentProjects()
    setRecentProjects(updated)
  }

  async function handleRestoreBackup() {
    if (isRestoring) return
    setIsRestoring(true)
    try {
      const { importBackup } = await import("@/lib/backup/import")
      const result = await importBackup("full", undefined, (_progress) => {
      })
      if (result.success) {
        // 恢复成功后刷新最近项目列表
        const updated = await getRecentProjects()
        setRecentProjects(updated)
        toast.success(t("welcome.restoreSuccessSummary", { count: result.projects.filter(p => p.success).length }))
      } else {
        toast.error(t("welcome.restoreFailedWithError", { error: result.error || t("welcome.unknownError") }))
      }
    } catch (e) {
      toast.error(t("welcome.restoreFailedWithError", { error: toErrorMessage(e) }))
    } finally {
      setIsRestoring(false)
    }
  }

  const hasRecent = recentProjects.length > 0

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="editorial-studio-canvas subtle-scroll fixed inset-0 overflow-y-auto outline-none"
    >
      <NetworkStatusBanner />
      <div
        className={`mx-auto flex min-h-full w-full flex-col justify-center gap-6 px-4 py-8 sm:px-6 ${
          hasRecent ? "max-w-5xl" : "max-w-2xl items-center"
        }`}
      >
        <div
          className={
            hasRecent
              ? "grid w-full grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:items-start"
              : "flex w-full flex-col items-center gap-6"
          }
        >
          <WelcomeHeroColumn
            novelMode={novelMode}
            hasRecent={hasRecent}
            isRestoring={isRestoring}
            onCreateProject={onCreateProject}
            onOpenProject={onOpenProject}
            onConfigureLlm={onConfigureLlm}
            onRequestRestore={() => setConfirmRestore(true)}
            t={t}
          />
          {hasRecent && (
            <RecentProjectsList
              projects={recentProjects}
              onSelectProject={onSelectProject}
              onRemoveRecent={handleRemoveRecent}
              t={t}
            />
          )}
        </div>

        {/* J01-T05：恢复前应用内确认——说明操作性质+将进入文件选择；不直接用 alert */}
        {confirmRestore && (
          <RestoreBackupConfirmDialog
            open={confirmRestore}
            dialogRef={restoreDialogRef}
            onCancel={() => setConfirmRestore(false)}
            onConfirm={() => {
              setConfirmRestore(false)
              void handleRestoreBackup()
            }}
            t={t}
          />
        )}
      </div>
    </main>
  )
}