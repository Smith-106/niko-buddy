// SPDX-License-Identifier: GPL-3.0-only

import { useState, useCallback, useId } from "react"
import { useTranslation } from "react-i18next"
import {
  Download,
  Upload,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Database,
  FileDown,
  Wrench,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { exportBackup, cancelBackup } from "@/lib/backup/export"
import { importBackup } from "@/lib/backup/import"
import { runCanonHistoryBackfill } from "@/lib/novel/canon"
import type { CanonBackfillReport } from "@/lib/novel/canon"
import { useWikiStore } from "@/stores/wiki-store"
import { requestConfirm } from "@/lib/confirm-dialog"
import { PrivacyPolicySection } from "./privacy-policy-section"
import type {
  ExportResult,
  ImportResult,
  ImportStrategy,
  BackupProgressPayload,
} from "@/lib/backup/types"

/** Format byte count into a human-readable file size string. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function useBackupTransferActions() {
  const { t } = useTranslation()
  const [isExporting, setIsExporting] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [exportResult, setExportResult] = useState<ExportResult | null>(null)
  const [importResult, setImportResult] = useState<ImportResult | null>(null)
  const [importStrategy, setImportStrategy] = useState<ImportStrategy>("full")
  const [progress, setProgress] = useState<BackupProgressPayload | null>(null)

  const handleProgress = useCallback((payload: BackupProgressPayload) => {
    setProgress(payload)
  }, [])

  async function handleExport() {
    setIsExporting(true)
    setExportResult(null)
    setProgress(null)
    try {
      const result = await exportBackup(handleProgress)
      setExportResult(result)
    } catch (err) {
      setExportResult({
        success: false,
        warnings: [],
        fileCount: 0,
        totalSize: 0,
        error: String(err),
      })
    } finally {
      setIsExporting(false)
      setProgress((p) => (p && p.stage === "done" ? p : null))
    }
  }

  async function handleImport() {
    // B 波二次确认：完全覆盖会清除当前所有数据，global-only 只换全局配置；先确认再执行。
    const strategyLabel = importStrategy === "full"
      ? t("settings.sections.dataManagement.importStrategyFullShort")
      : t("settings.sections.dataManagement.importStrategyGlobalOnlyShort")
    if (!(await requestConfirm(t("settings.sections.dataManagement.importConfirm", { strategy: strategyLabel })))) return
    if (importStrategy === "full" && !(await requestConfirm(t("settings.sections.dataManagement.importConfirmFull2")))) return
    setIsImporting(true)
    setImportResult(null)
    setProgress(null)
    try {
      const result = await importBackup(importStrategy, undefined, handleProgress)
      setImportResult(result)
    } catch (err) {
      setImportResult({
        success: false,
        appState: null,
        localStorageData: null,
        projects: [],
        warnings: [],
        error: String(err),
      })
    } finally {
      setIsImporting(false)
      setProgress((p) => (p && p.stage === "done" ? p : null))
    }
  }

  return {
    isExporting,
    isImporting,
    exportResult,
    importResult,
    importStrategy,
    setImportStrategy,
    progress,
    handleExport,
    handleImport,
  }
}

function useProjectMaintenanceActions(projectPath?: string) {
  const [isBackfillingCanon, setIsBackfillingCanon] = useState(false)
  const [canonBackfillReport, setCanonBackfillReport] = useState<CanonBackfillReport | null>(null)
  const [canonBackfillError, setCanonBackfillError] = useState("")

  async function handleCanonBackfill() {
    setIsBackfillingCanon(true)
    setCanonBackfillReport(null)
    setCanonBackfillError("")
    try {
      const report = await runCanonHistoryBackfill(projectPath!)
      setCanonBackfillReport(report)
    } catch (err) {
      setCanonBackfillError(String(err))
    } finally {
      setIsBackfillingCanon(false)
    }
  }

  return {
    isBackfillingCanon,
    canonBackfillReport,
    canonBackfillError,
    handleCanonBackfill,
  }
}

function BackupProgressBanner({ progress }: { progress: BackupProgressPayload }) {
  return (
    <div className="rounded-lg border p-4 space-y-2">
      <p className="text-sm font-medium">{progress.message}</p>
      <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
        <div
          className="h-full bg-primary transition-[width] duration-300"
          style={{
            width: `${progress.total > 0 ? (progress.current / progress.total) * 100 : 0}%`,
          }}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        {progress.current} / {progress.total}
      </p>
    </div>
  )
}

function BackupExportCard({
  isBusy,
  isExporting,
  exportResult,
  onExport,
}: {
  isBusy: boolean
  isExporting: boolean
  exportResult: ExportResult | null
  onExport: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Download className="h-5 w-5 shrink-0 text-primary" />
        <h3 className="font-medium">
          {t("settings.sections.dataManagement.exportTitle")}
        </h3>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("settings.sections.dataManagement.exportDescription")}
      </p>
      <Button onClick={onExport} disabled={isBusy}>
        {isExporting ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
            {t("settings.sections.dataManagement.exporting")}
          </>
        ) : (
          <>
            <Download className="mr-2 h-4 w-4 shrink-0" />
            {t("settings.sections.dataManagement.exportButton")}
          </>
        )}
      </Button>
      {isExporting && (
        <Button variant="outline" onClick={() => void cancelBackup().catch((err: unknown) => console.warn("[backup] cancel_backup failed (ignored):", err))}>
          {t("settings.sections.dataManagement.cancelExport")}
        </Button>
      )}
      {exportResult && (
        <div className="text-sm space-y-1">
          {exportResult.success ? (
            <div className="flex items-start gap-2 text-success-foreground">
              <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
              <div>
                <p>{t("settings.sections.dataManagement.exportSuccess")}</p>
                <p className="text-muted-foreground">
                  {t("settings.sections.dataManagement.fileCount", { count: exportResult.fileCount, size: formatSize(exportResult.totalSize) })}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-2 text-destructive">
              <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
              <p>{exportResult.error}</p>
            </div>
          )}
          {exportResult.warnings.length > 0 && (
            <div className="text-warning-foreground text-xs space-y-1">
              {exportResult.warnings.map((w, i) => (
                <p key={`export-warn-${w.slice(0, 32)}-${i}`}>⚠ {w}</p>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function CanonBackfillCard({
  hasProject,
  isBusy,
  isBackfillingCanon,
  canonBackfillError,
  canonBackfillReport,
  onBackfill,
}: {
  hasProject: boolean
  isBusy: boolean
  isBackfillingCanon: boolean
  canonBackfillError: string
  canonBackfillReport: CanonBackfillReport | null
  onBackfill: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Database className="h-5 w-5 shrink-0 text-primary" />
        <h3 className="font-medium">
          {t("settings.sections.dataManagement.canonBackfillTitle")}
        </h3>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("settings.sections.dataManagement.canonBackfillDescription")}
      </p>
      <Button onClick={onBackfill} disabled={isBusy || !hasProject}>
        {isBackfillingCanon ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
            {t("settings.sections.dataManagement.canonBackfillRunning")}
          </>
        ) : (
          <>
            <Database className="mr-2 h-4 w-4 shrink-0" />
            {t("settings.sections.dataManagement.canonBackfillButton")}
          </>
        )}
      </Button>
      {!hasProject && (
        <p className="text-sm text-muted-foreground">
          {t("settings.sections.dataManagement.canonBackfillNoProject")}
        </p>
      )}
      {canonBackfillError && (
        <div className="flex items-start gap-2 text-destructive text-sm">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          <p>{canonBackfillError}</p>
        </div>
      )}
      {canonBackfillReport && (
        <div className="text-sm space-y-1">
          <p>
            {t("settings.sections.dataManagement.canonBackfillSummary", { selected: canonBackfillReport.selectedChapters.length, discovered: canonBackfillReport.discoveredChapters.length, written: canonBackfillReport.factsWritten, queued: canonBackfillReport.factsQueued, empty: canonBackfillReport.perChapter.filter((chapter) => chapter.status === "no-facts").length, unreadable: canonBackfillReport.perChapter.filter((chapter) => chapter.status === "snapshot-unreadable").length })}
          </p>
          <p className={canonBackfillReport.consistent ? "text-success-foreground" : "text-warning-foreground"}>
            {canonBackfillReport.consistent
              ? t("settings.sections.dataManagement.canonBackfillConsistent")
              : t("settings.sections.dataManagement.canonBackfillDivergent")}
          </p>
        </div>
      )}
    </div>
  )
}

function BackupImportCard({
  importStrategyLabelId,
  importStrategy,
  onSelectStrategy,
  isBusy,
  isImporting,
  importResult,
  onImport,
}: {
  importStrategyLabelId: string
  importStrategy: ImportStrategy
  onSelectStrategy: (strategy: ImportStrategy) => void
  isBusy: boolean
  isImporting: boolean
  importResult: ImportResult | null
  onImport: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Upload className="h-5 w-5 shrink-0 text-primary" />
        <h3 className="font-medium">
          {t("settings.sections.dataManagement.importTitle")}
        </h3>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("settings.sections.dataManagement.importDescription")}
      </p>

      {/* Import strategy radio */}
      <div className="space-y-2">
        <span id={importStrategyLabelId} className="block text-sm font-medium">
          {t("settings.sections.dataManagement.importStrategy")}
        </span>
        <div role="radiogroup" aria-labelledby={importStrategyLabelId} className="space-y-1">
          {([
            { value: "full" as const, label: t("settings.sections.dataManagement.importStrategyFull") },
            { value: "global-only" as const, label: t("settings.sections.dataManagement.importStrategyGlobalOnly") },
          ]).map((opt) => (
            <label key={opt.value} className="flex min-h-6 items-center gap-2 text-sm cursor-pointer">
              <input
                type="radio"
                name="import-strategy"
                value={opt.value}
                checked={importStrategy === opt.value}
                onChange={(e) => onSelectStrategy(e.target.value as ImportStrategy)}
                className="cursor-pointer"
              />
              {opt.label}
            </label>
          ))}
        </div>
      </div>

      <Button onClick={onImport} disabled={isBusy} variant="outline">
        {isImporting ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
            {t("settings.sections.dataManagement.importing")}
          </>
        ) : (
          <>
            <Upload className="mr-2 h-4 w-4 shrink-0" />
            {t("settings.sections.dataManagement.importButton")}
          </>
        )}
      </Button>

      {importResult && (
        <div className="text-sm space-y-1">
          {importResult.success ? (
            <div className="flex items-start gap-2 text-success-foreground">
              <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
              <div>
                <p>{t("settings.sections.dataManagement.importSuccess")}</p>
                {importResult.projects?.length > 0 && (
                  <p className="text-muted-foreground">
                    {t("settings.sections.dataManagement.restoredProjects", { count: importResult.projects.filter((p) => p.success).length })}
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-2 text-destructive">
              <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
              <p>{importResult.error}</p>
            </div>
          )}
          {importResult.warnings?.length > 0 && (
            <div className="text-warning-foreground text-xs space-y-1">
              {importResult.warnings.map((w, i) => (
                <p key={`import-warn-${w.slice(0, 32)}-${i}`}>⚠ {w}</p>
              ))}
            </div>
          )}
          {importResult.projects?.some((p) => !p.success) && (
            <div className="text-destructive text-xs space-y-1">
              {importResult.projects.filter((p) => !p.success).map((p, i) => (
                <p key={`import-err-${p.id}-${i}`}>✗ {p.id}: {p.error}</p>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Data management section: export and import full application backups.
 * Supports full-overwrite and global-only import strategies.
 */
export function DataManagementSection() {
  const { t } = useTranslation()
  const currentProject = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setBackupExportTab = useWikiStore((s) => s.setBackupExportTab)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const transfer = useBackupTransferActions()
  const maintenance = useProjectMaintenanceActions(currentProject?.path)

  const isBusy = transfer.isExporting || transfer.isImporting || maintenance.isBackfillingCanon
  const importStrategyLabelId = `${useId()}-import-strategy`
  const hasProject = Boolean(currentProject?.path)

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h2 className="text-xl font-semibold">
          {t("settings.sections.dataManagement.title")}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.dataManagement.description")}
        </p>
      </div>

      {/* Progress bar */}
      {transfer.progress && isBusy && <BackupProgressBanner progress={transfer.progress} />}

      {/* Export card */}
      <BackupExportCard
        isBusy={isBusy}
        isExporting={transfer.isExporting}
        exportResult={transfer.exportResult}
        onExport={transfer.handleExport}
      />

      {/* Unified manuscript export deep-link card */}
      <div className="rounded-lg border p-4 space-y-3">
        <div className="flex items-center gap-2">
          <FileDown className="h-5 w-5 shrink-0 text-primary" />
          <h3 className="font-medium">
            {t("settings.sections.dataManagement.openExportCenterTitle", {
              defaultValue: "Manuscript Export (TXT / Word / EPUB / PDF)",
            })}
          </h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.sections.dataManagement.openExportCenterDesc", {
            defaultValue:
              "Manuscript exports are unified in Export Center with chapter ranges, draft inclusion, TXT layout options, and export history.",
          })}
        </p>
        <Button
          variant="outline"
          data-testid="data-management-open-export-center"
          onClick={() => {
            setBackupExportTab?.("manuscript")
            setActiveView?.("backupExport")
          }}
        >
          <FileDown className="mr-2 h-4 w-4 shrink-0" />
          {t("settings.sections.dataManagement.openExportCenterBtn", {
            defaultValue: "Open Export Center",
          })}
        </Button>
      </div>

      {/* Canon snapshot backfill — current project only */}
      <CanonBackfillCard
        hasProject={hasProject}
        isBusy={isBusy}
        isBackfillingCanon={maintenance.isBackfillingCanon}
        canonBackfillError={maintenance.canonBackfillError}
        canonBackfillReport={maintenance.canonBackfillReport}
        onBackfill={() => void maintenance.handleCanonBackfill()}
      />

      {/* Vector store health & legacy cleanup deep-link card */}
      <div className="rounded-lg border p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Wrench className="h-5 w-5 shrink-0 text-primary" />
          <h3 className="font-medium">
            {t("settings.sections.dataManagement.openMaintenanceTitle", {
              defaultValue: "Vector Store Health & Legacy Cleanup",
            })}
          </h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.sections.dataManagement.openMaintenanceDesc", {
            defaultValue:
              "Vector chunk stats, compaction, reconciliation, and double-confirmed legacy table cleanup are unified in Maintenance.",
          })}
        </p>
        <Button
          variant="outline"
          data-testid="data-management-open-maintenance"
          onClick={() => setActiveSettingsCategory?.("maintenance")}
        >
          <Wrench className="mr-2 h-4 w-4 shrink-0" />
          {t("settings.sections.dataManagement.openMaintenanceBtn", {
            defaultValue: "Open Maintenance",
          })}
        </Button>
      </div>

      {/* Import card */}
      <BackupImportCard
        importStrategyLabelId={importStrategyLabelId}
        importStrategy={transfer.importStrategy}
        onSelectStrategy={transfer.setImportStrategy}
        isBusy={isBusy}
        isImporting={transfer.isImporting}
        importResult={transfer.importResult}
        onImport={transfer.handleImport}
      />

      {/* Privacy policy, cloud AI consent & Rust air-gap compliance card */}
      <PrivacyPolicySection />

      {/* Security warning */}
      <div role="note" className="rounded-lg border border-warning/60 bg-warning/10 p-3 text-sm text-warning-foreground">
        <div className="flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
          <p>
            {t("settings.sections.dataManagement.securityWarning")}
          </p>
        </div>
      </div>
    </div>
  )
}
