import { useEffect, useRef, useState } from "react"
import { FolderOpen, Plus, Clock, X, Database } from "lucide-react"
import { useFocusTrap } from "@/hooks/use-focus-trap"
import { Button } from "@/components/ui/button"
import { getRecentProjects, removeFromRecentProjects } from "@/lib/project-store"
import type { WikiProject } from "@/types/wiki"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { importBackup } from "@/lib/backup/import"
import { logger, toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"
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
    <div className="w-full max-w-md">
      <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
        <Clock className="h-3.5 w-3.5" />
        {t("welcome.recentProjects")}
      </div>
      <div className="rounded-lg border">
        {projects.map((proj) => (
          <div
            key={proj.path}
            className="group flex w-full items-center justify-between border-b px-4 py-3 text-left transition-colors last:border-b-0 hover:bg-accent"
          >
            <button
              type="button"
              onClick={() => onSelectProject(proj)}
              className="min-w-0 flex-1 text-left"
            >
              <div className="truncate text-sm font-medium">{proj.name}</div>
              <div className="truncate text-xs text-muted-foreground">
                {proj.path}
              </div>
            </button>
            <button
              type="button"
              onClick={(e) => onRemoveRecent(e, proj.path)}
              aria-label={t("welcome.removeRecentAria", { name: proj.name })}
              title={t("welcome.removeRecentAria", { name: proj.name })}
              className="ml-2 shrink-0 rounded p-1 opacity-0 transition-opacity hover:bg-destructive/10 group-hover:opacity-100 focus:opacity-100"
            >
              <X className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

function RestoreBackupConfirmDialog({
  dialogRef,
  onCancel,
  onConfirm,
  t,
}: {
  dialogRef: React.RefObject<HTMLDivElement | null>
  onCancel: () => void
  onConfirm: () => void
  t: TranslateFn
}) {
  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div className="w-full max-w-sm rounded-lg border bg-background p-5 elevation-3">
        <h2 className="text-base font-semibold">
          {t("welcome.restoreConfirmTitle")}
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t("welcome.restoreConfirmBody")}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onCancel}>
            {t("project.cancel")}
          </Button>
          <Button size="sm" onClick={onConfirm}>
            {t("welcome.restoreConfirmGo")}
          </Button>
        </div>
      </div>
    </div>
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

  useEffect(() => {
    if (!confirmRestore) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setConfirmRestore(false)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [confirmRestore])

  const restoreDialogRef = useRef<HTMLDivElement | null>(null)
  useFocusTrap(restoreDialogRef, { active: confirmRestore, autoFocus: true })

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

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-background">
      <div className="flex flex-col items-center gap-8 px-4">
        <div className="text-center">
          <h1 className="text-3xl font-bold">{t(novelMode ? "novel.app.title" : "app.title")}</h1>
          <p className="mt-2 text-muted-foreground">
            {t(novelMode ? "novel.app.subtitle" : "app.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap justify-center gap-3">
          <Button onClick={onCreateProject}>
            <Plus className="mr-2 h-4 w-4" />
            {t("welcome.newProject")}
          </Button>
          <Button variant="outline" onClick={onOpenProject}>
            <FolderOpen className="mr-2 h-4 w-4" />
            {t("welcome.openProject")}
          </Button>
          {/* J01-T05：恢复数据降级为次级入口（ghost+小字），主操作=新建/打开 */}
          <Button variant="ghost" size="sm" onClick={() => setConfirmRestore(true)} disabled={isRestoring}>
            <Database className="mr-2 h-4 w-4" />
            {isRestoring ? t("welcome.restoring") : t("welcome.restoreBackup")}
          </Button>
        </div>

        {/* Writer-first 3 步交互引导（兼容 quick-start 入口与折叠持久化） */}
        <WelcomeWizard
          onCreateProject={onCreateProject}
          onOpenProject={onOpenProject}
          onConfigureLlm={onConfigureLlm}
          hasRecentProjects={recentProjects.length > 0}
        />

        {recentProjects.length > 0 && (
          <RecentProjectsList
            projects={recentProjects}
            onSelectProject={onSelectProject}
            onRemoveRecent={handleRemoveRecent}
            t={t}
          />
        )}

        {/* J01-T05：恢复前应用内确认——说明操作性质+将进入文件选择；不直接用 alert */}
        {confirmRestore && (
          <RestoreBackupConfirmDialog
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
    </div>
  )
}