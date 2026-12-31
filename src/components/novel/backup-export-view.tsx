// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * T34c 项目级一键备份/恢复/导出视图。
 *
 * 与设置页「数据管理」的**全局**备份（i18n exportTitle，打包所有项目配置 +
 * app-state）严格区分：本视图是**单项目**入口，包内容 =
 * `.novel/status.json`（会话状态唯一真源）+ `.novel/drafts/`（草稿工件）+
 * `.niko-buddy/lancedb/`（Canon 三表 LanceDB 快照），zip + SHA-256 校验和
 * （sidecar `.sha256` + 包内 manifest 双层校验）。
 *
 * - 导出：save 对话框选路径 → `canon_export_project`；可选本地口令
 *   （AES-256，纯本地，不上云、不持久化）。
 * - 恢复：open 对话框选 zip → 二次确认 → `canon_restore_project`
 *   （校验通过后原子替换；替换前自动备份现状）。
 * - 自动备份：supersede / schema 迁移前由编排层或用户手动触发
 *   `canon_auto_backup`。
 */

import { Suspense, lazy, useCallback, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import { Pagination, PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  ArchiveRestore,
  BadgeCheck,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  FileSearch,
  History,
  KeyRound,
  Loader2,
  ShieldCheck,
} from "lucide-react"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { requestConfirm } from "@/lib/confirm-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { pickOpen, pickSave } from "@/commands/fs"
import { cancelBackup } from "@/lib/backup/export"
import { CloudBackupPanel } from "@/components/backup/CloudBackupPanel"
import { SnapshotTimeline } from "@/components/timemachine/SnapshotTimeline"
import { setDeviceId } from "@/lib/device-id"
import type { BackupProgressPayload, ProjectBackupScopeInventory } from "@/lib/backup/types"
import { pad } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import {
  BackupWarnings,
  emptyFailedExport,
  emptyFailedRestore,
  emptyFailedVerify,
  formatBackupSize,
  useBackupExportLifecycle,
  type BackupBusyMode,
  type BackupHistoryEntry,
  type BackupTranslateFn,
  type CanonAutoBackupResult,
  type CanonBackupComponentCounts,
  type CanonExportProgressPayload,
  type CanonExportResult,
  type CanonRestoreResult,
  type CanonVerifyResult,
} from "./backup-export-contracts"

export type {
  CanonBackupComponentCounts,
  CanonExportRequest,
  CanonExportResult,
  CanonRestoreRequest,
  CanonRestoreResult,
  CanonVerifyRequest,
  CanonVerifyResult,
  CanonAutoBackupRequest,
  CanonAutoBackupResult,
  CanonExportProgressPayload,
  BackupHistoryEntry,
} from "./backup-export-contracts"

import type {
  CanonAutoBackupRequest,
  CanonExportRequest,
  CanonRestoreRequest,
  CanonVerifyRequest,
} from "./backup-export-contracts"

// ── invoke 薄封装（导出供测试替身断言）──

export function invokeCanonExportProject(request: CanonExportRequest): Promise<CanonExportResult> {
  return invokeTyped("canon_export_project", { request })
}

export function invokeCanonRestoreProject(request: CanonRestoreRequest): Promise<CanonRestoreResult> {
  return invokeTyped("canon_restore_project", { request })
}

export function invokeCanonVerifyExport(request: CanonVerifyRequest): Promise<CanonVerifyResult> {
  return invokeTyped("canon_verify_export", { request })
}

export function invokeCanonAutoBackup(request: CanonAutoBackupRequest): Promise<CanonAutoBackupResult> {
  return invokeTyped("canon_auto_backup", { request })
}

/** 导出包默认文件名：niko-buddy-project-backup-YYYYMMDD-HHMMSS.zip */
export function defaultExportName(now: Date = new Date()): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `niko-buddy-project-backup-${stamp}.zip`
}

interface BackupActionCtx {
  projectPath: string
  passphrase: string
  t: BackupTranslateFn
  mountedRef: MutableRefObject<boolean>
  projectGenRef: MutableRefObject<number>
  setIsBusy: Dispatch<SetStateAction<BackupBusyMode>>
  refreshBackupHistory: () => Promise<void>
  refreshScopeInventory: () => Promise<void>
}

function formatVerifyComponents(
  counts: CanonBackupComponentCounts | undefined,
  t: BackupTranslateFn,
): string {
  const sep = t("novel.backupExport.listSeparator")
  if (!counts) {
    return [
      t("novel.backupExport.restoreComponentWiki"),
      t("novel.backupExport.restoreComponentStatus"),
      t("novel.backupExport.restoreComponentCanon"),
    ].join(sep)
  }
  const items: Array<[number, string]> = [
    [counts.wiki, t("novel.backupExport.restoreComponentWiki")],
    [counts.snapshots, t("novel.backupExport.restoreComponentSnapshots")],
    [counts.qmDrafts, t("novel.backupExport.restoreComponentQmDrafts")],
    [counts.drafts, t("novel.backupExport.restoreComponentDrafts")],
    [counts.status, t("novel.backupExport.restoreComponentStatus")],
    [counts.canonLancedb, t("novel.backupExport.restoreComponentCanon")],
    [counts.rootDocs, t("novel.backupExport.restoreComponentRootDocs")],
  ]
  const active = items.filter(([count]) => count > 0).map(([count, label]) => `${label}(${count})`)
  return active.length > 0 ? active.join(sep) : t("novel.backupExport.scopeEmpty")
}

async function runVerifiedBackupRestore(
  ctx: BackupActionCtx,
  zipPath: string,
  gen: number,
  setRestoreResult: Dispatch<SetStateAction<CanonRestoreResult | null>>,
  suffixLabel?: string,
) {
  const { projectPath, passphrase, t, mountedRef, projectGenRef } = ctx
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  const trimmedPassphrase = passphrase.trim() || null
  const verified = await invokeCanonVerifyExport({
    zipPath,
    passphrase: trimmedPassphrase,
  })
  if (isStale()) return
  if (!verified.success) {
    const reason = verified.error || t("novel.backupExport.verifyPreflightFailed", { error: "" })
    setRestoreResult(emptyFailedRestore(reason, verified.warnings))
    return
  }

  const version = verified.formatVersion ?? 1
  const baseConfirm = version < 2
    ? t("novel.backupExport.restoreConfirmV1Warning")
    : t("novel.backupExport.restoreConfirmV2Summary", {
        fileCount: verified.fileCount,
        components: formatVerifyComponents(verified.componentCounts, t),
      })
  const confirmMessage = suffixLabel ? `${baseConfirm}\n${suffixLabel}` : baseConfirm
  const confirmed = await requestConfirm({
    title: t("novel.backupExport.restoreConfirmTitle"),
    message: confirmMessage,
    variant: "destructive",
  })
  if (isStale()) return
  if (!confirmed) {
    setRestoreResult(emptyFailedRestore(t("novel.backupExport.cancelled")))
    return
  }
  const result = await invokeCanonRestoreProject({
    projectPath,
    zipPath,
    passphrase: trimmedPassphrase,
  })
  if (isStale()) return
  setRestoreResult(result)
}

async function runBackupExport(
  ctx: BackupActionCtx & { setExportResult: Dispatch<SetStateAction<CanonExportResult | null>> },
) {
  const { projectPath, passphrase, t, mountedRef, projectGenRef, setIsBusy, setExportResult, refreshBackupHistory } = ctx
  const gen = projectGenRef.current
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  setIsBusy("export")
  setExportResult(null)
  try {
    const outputPath = await pickSave({
      defaultPath: defaultExportName(),
      filters: [{ name: t("novel.backupExport.zipFilterName"), extensions: ["zip"] }],
    })
    if (isStale()) return
    if (!outputPath) {
      setExportResult(emptyFailedExport(t("novel.backupExport.cancelled")))
      return
    }
    const result = await invokeCanonExportProject({
      projectPath,
      outputZipPath: outputPath,
      passphrase: passphrase.trim() || null,
    })
    if (isStale()) return
    setExportResult(result)
  } catch (err) {
    if (isStale()) return
    setExportResult(emptyFailedExport(String(err)))
  } finally {
    if (!isStale()) {
      setIsBusy(null)
      void refreshBackupHistory()
    }
  }
}

async function runBackupRestore(
  ctx: BackupActionCtx & { setRestoreResult: Dispatch<SetStateAction<CanonRestoreResult | null>> },
) {
  const { t, mountedRef, projectGenRef, setIsBusy, setRestoreResult, refreshBackupHistory, refreshScopeInventory } = ctx
  const gen = projectGenRef.current
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  setIsBusy("restore")
  setRestoreResult(null)
  try {
    const picked = await pickOpen({
      multiple: false,
      directory: false,
      filters: [{ name: t("novel.backupExport.packageFilterName"), extensions: ["zip"] }],
    })
    if (isStale()) return
    const zipPath = typeof picked === "string" ? picked : null
    if (!zipPath) {
      setRestoreResult(emptyFailedRestore(t("novel.backupExport.cancelled")))
      return
    }
    await runVerifiedBackupRestore(ctx, zipPath, gen, setRestoreResult)
  } catch (err) {
    if (isStale()) return
    setRestoreResult(emptyFailedRestore(String(err)))
  } finally {
    if (!isStale()) {
      setIsBusy(null)
      void refreshBackupHistory()
      void refreshScopeInventory()
    }
  }
}

async function runBackupRestoreFromHistory(
  entry: BackupHistoryEntry,
  ctx: BackupActionCtx & { setRestoreResult: Dispatch<SetStateAction<CanonRestoreResult | null>> },
) {
  const { mountedRef, projectGenRef, setIsBusy, setRestoreResult, refreshBackupHistory, refreshScopeInventory } = ctx
  const gen = projectGenRef.current
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  setIsBusy("restore")
  setRestoreResult(null)
  try {
    await runVerifiedBackupRestore(ctx, entry.path, gen, setRestoreResult, entry.name)
  } catch (err) {
    if (isStale()) return
    setRestoreResult(emptyFailedRestore(String(err)))
  } finally {
    if (!isStale()) {
      setIsBusy(null)
      void refreshBackupHistory()
      void refreshScopeInventory()
    }
  }
}

async function runBackupVerify(
  ctx: BackupActionCtx & { setVerifyResult: Dispatch<SetStateAction<CanonVerifyResult | null>> },
) {
  const { passphrase, t, mountedRef, projectGenRef, setIsBusy, setVerifyResult } = ctx
  const gen = projectGenRef.current
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  setIsBusy("verify")
  setVerifyResult(null)
  try {
    const picked = await pickOpen({
      multiple: false,
      directory: false,
      filters: [{ name: t("novel.backupExport.zipFilterName"), extensions: ["zip"] }],
    })
    if (isStale()) return
    const zipPath = typeof picked === "string" ? picked : null
    if (!zipPath) {
      setVerifyResult(emptyFailedVerify(t("novel.backupExport.cancelled")))
      return
    }
    const result = await invokeCanonVerifyExport({
      zipPath,
      passphrase: passphrase.trim() || null,
    })
    if (isStale()) return
    setVerifyResult(result)
  } catch (err) {
    if (isStale()) return
    setVerifyResult(emptyFailedVerify(String(err)))
  } finally {
    if (!isStale()) setIsBusy(null)
  }
}

async function runBackupCancel(params: {
  isCancelling: boolean
  setIsCancelling: Dispatch<SetStateAction<boolean>>
  setProgress: Dispatch<SetStateAction<CanonExportProgressPayload | BackupProgressPayload | null>>
  mountedRef: MutableRefObject<boolean>
  t: BackupTranslateFn
}) {
  const { setIsCancelling, setProgress, mountedRef, t } = params
  setIsCancelling(true)
  try {
    await cancelBackup()
  } catch (err) {
    const failedText = t("novel.backupExport.cancelFailed", { message: String(err) })
    setProgress((prev) =>
      prev
        ? { ...prev, message: failedText }
        : { stage: "", current: 0, total: 0, message: failedText },
    )
  } finally {
    if (mountedRef.current) setIsCancelling(false)
  }
}

async function runBackupAuto(
  ctx: BackupActionCtx & { setAutoResult: Dispatch<SetStateAction<CanonAutoBackupResult | null>> },
) {
  const { projectPath, mountedRef, projectGenRef, setIsBusy, setAutoResult, refreshBackupHistory } = ctx
  const gen = projectGenRef.current
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  setIsBusy("auto")
  setAutoResult(null)
  try {
    const result = await invokeCanonAutoBackup({
      projectPath,
      reason: "pre-supersede-manual",
    })
    if (isStale()) return
    setAutoResult(result)
  } catch (err) {
    if (isStale()) return
    setAutoResult({
      success: false,
      backupPath: null,
      checksumSha256: null,
      warnings: [],
      error: String(err),
    })
  } finally {
    if (!isStale()) {
      setIsBusy(null)
      void refreshBackupHistory()
    }
  }
}

function BackupPassphraseCard({
  passphrase,
  onChange,
  disabled,
  t,
}: {
  passphrase: string
  onChange: (value: string) => void
  disabled: boolean
  t: BackupTranslateFn
}) {
  const [showPassphrase, setShowPassphrase] = useState(false)
  const [capsLockOn, setCapsLockOn] = useState(false)

  const syncCapsLock = (e: React.KeyboardEvent<HTMLInputElement>) => {
    setCapsLockOn(Boolean(e.getModifierState?.("CapsLock")))
  }

  return (
    <div className="rounded-lg border p-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 shrink-0 text-primary" />
          <Label htmlFor="backup-passphrase" className="font-medium">
            {t("novel.backupExport.passphraseLabel")}
          </Label>
        </div>
        {capsLockOn ? (
          <span
            role="status"
            data-testid="backup-passphrase-capslock"
            className="rounded bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-foreground"
          >
            {t("novel.backupExport.capsLockOn")}
          </span>
        ) : null}
      </div>
      <div className="relative max-w-xl">
        <Input
          id="backup-passphrase"
          type={showPassphrase ? "text" : "password"}
          value={passphrase}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={syncCapsLock}
          onKeyUp={syncCapsLock}
          onBlur={() => setCapsLockOn(false)}
          placeholder={t("novel.backupExport.passphrasePlaceholder")}
          disabled={disabled}
          className="pr-9"
        />
        <button
          type="button"
          data-testid="backup-passphrase-toggle"
          onClick={() => setShowPassphrase((v) => !v)}
          disabled={disabled}
          aria-pressed={showPassphrase}
          aria-label={
            showPassphrase
              ? t("novel.backupExport.hidePassphrase")
              : t("novel.backupExport.showPassphrase")
          }
          className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          {showPassphrase ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("novel.backupExport.passphraseNote")}
      </p>
    </div>
  )
}

function BackupProgressArea({
  progress,
  isCancelling,
  onCancel,
  t,
}: {
  progress: CanonExportProgressPayload | BackupProgressPayload | null
  isCancelling: boolean
  onCancel: () => void
  t: BackupTranslateFn
}) {
  const percent = progress && progress.total > 0
    ? Math.min(100, Math.round(((progress.current || 0) / progress.total) * 100))
    : 0
  return (
    <div className="rounded-lg border p-4 space-y-2" data-testid="backup-progress-area">
      <div className="flex items-center justify-between gap-2 text-sm min-w-0">
        <span className="truncate text-muted-foreground min-w-0">
          {progress?.stage || progress?.message || t("novel.backupExport.progressWorking")}
        </span>
        {progress && progress.total > 0 ? (
          <span className="shrink-0 font-mono text-xs tabular-nums">
            {progress.current}/{progress.total} ({percent}%)
          </span>
        ) : null}
      </div>
      {progress && progress.total > 0 ? (
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label={t("novel.backupExport.progressWorking")}
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.current}
        >
          <div className="h-full bg-primary transition-[width] duration-200" style={{ width: `${percent}%` }} />
        </div>
      ) : null}
      <Button
        size="sm"
        variant="outline"
        data-testid="backup-cancel-button"
        onClick={onCancel}
        disabled={isCancelling}
      >
        {isCancelling
          ? t("novel.backupExport.cancelling")
          : t("novel.backupExport.cancelButton")}
      </Button>
    </div>
  )
}

function ExportBackupCard({
  projectPath,
  scopeInventory,
  isBusy,
  exportResult,
  onExport,
  t,
}: {
  projectPath: string
  scopeInventory: ProjectBackupScopeInventory | null
  isBusy: BackupBusyMode
  exportResult: CanonExportResult | null
  onExport: () => void
  t: BackupTranslateFn
}) {
  const scopeRows = [
    ["chapters", t("novel.backupExport.scopeChapters"), scopeInventory?.chapters ?? 0],
    ["outlines", t("novel.backupExport.scopeOutlines"), scopeInventory?.outlines ?? 0],
    ["settings", t("novel.backupExport.scopeSettings"), scopeInventory?.settings ?? 0],
    ["snapshots", t("novel.backupExport.scopeSnapshots"), scopeInventory?.snapshots ?? 0],
    ["qmDrafts", t("novel.backupExport.scopeQmDrafts"), scopeInventory?.qmDrafts ?? 0],
    ["status", t("novel.backupExport.scopeStatus"), scopeInventory?.status ?? 0],
    ["canonLancedb", t("novel.backupExport.scopeCanonLancedb"), scopeInventory?.canonLancedb ?? 0],
    ["rootDocs", t("novel.backupExport.scopeRootDocs"), scopeInventory?.rootDocs ?? 0],
  ] as const

  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Download className="h-5 w-5 shrink-0 text-primary" />
        <h3 className="font-medium">{t("novel.backupExport.exportTitle")}</h3>
      </div>
      {projectPath ? (
        <div className="@container rounded-md border bg-muted/20 p-3 space-y-2 text-xs" data-testid="backup-scope-inventory">
          <p className="font-medium text-foreground">
            {t("novel.backupExport.scopeTitle")}
          </p>
          <div className="grid grid-cols-1 gap-x-4 gap-y-1 @[340px]:grid-cols-2 @[620px]:grid-cols-4 text-muted-foreground">
            {scopeRows.map(([key, label, count]) => (
              <div key={key} className="flex min-w-0 items-center justify-between gap-2" data-testid={`backup-scope-${key}`}>
                <span className="truncate">{label}</span>
                <span className="shrink-0 font-mono tabular-nums text-foreground">{count}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      <Button onClick={onExport} disabled={!projectPath || isBusy !== null}>
        {isBusy === "export" ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
            {t("novel.backupExport.exporting")}
          </>
        ) : (
          <>
            <Download className="mr-2 h-4 w-4 shrink-0" />
            {t("novel.backupExport.exportButton")}
          </>
        )}
      </Button>
      {exportResult && (
        <div className="text-sm space-y-1">
          {exportResult.success ? (
            <div className="flex items-start gap-2 text-success-foreground">
              <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
              <div className="space-y-1">
                <p>
                  {t("novel.backupExport.exportSuccess")}:{" "}
                  {exportResult.fileCount} {t("novel.backupExport.filesUnit")},{" "}
                  {formatBackupSize(exportResult.totalSize)}
                </p>
                {exportResult.checksumSha256 && (
                  <p className="font-mono text-xs break-all text-muted-foreground select-all">
                    SHA-256: {exportResult.checksumSha256}
                  </p>
                )}
                {exportResult.sidecarPath && (
                  <p className="text-xs text-muted-foreground">
                    {t("novel.backupExport.sidecarWritten")}: {exportResult.sidecarPath}
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-2 text-destructive">
              <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
              <p>{exportResult.error}</p>
            </div>
          )}
          <BackupWarnings items={exportResult.warnings} />
        </div>
      )}
    </div>
  )
}

function VerifyBackupCard({
  projectPath,
  isBusy,
  verifyResult,
  onVerify,
  t,
}: {
  projectPath: string
  isBusy: BackupBusyMode
  verifyResult: CanonVerifyResult | null
  onVerify: () => void
  t: BackupTranslateFn
}) {
  return (
    <div className="flex h-full flex-col justify-between gap-3 rounded-lg border p-4">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <BadgeCheck className="h-5 w-5 shrink-0 text-primary" />
          <h3 className="font-medium">{t("novel.backupExport.verifyTitle")}</h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("novel.backupExport.verifyDescription")}
        </p>
      </div>
      <div className="space-y-3">
        <Button onClick={onVerify} disabled={!projectPath || isBusy !== null} variant="outline">
          {isBusy === "verify" ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
              {t("novel.backupExport.verifying")}
            </>
          ) : (
            <>
              <FileSearch className="mr-2 h-4 w-4 shrink-0" />
              {t("novel.backupExport.verifyButton")}
            </>
          )}
        </Button>
        {verifyResult && (
          <div className="text-sm space-y-1">
            {verifyResult.success ? (
              <div className="flex items-start gap-2 text-success-foreground">
                <CheckCircle2 className="h-4 w-4 mt-0.5 flex-shrink-0" />
                <div className="space-y-1">
                  <p>
                    {t("novel.backupExport.verifySuccess")}:{" "}
                    {verifyResult.fileCount} {t("novel.backupExport.filesUnit")},{" "}
                    {t("novel.backupExport.verifyContentDigest")}{" "}
                    {verifyResult.contentDigestVerified ? "✓" : "✗"}
                    {verifyResult.formatVersion !== undefined
                      ? ` · ${t("novel.backupExport.verifyFormatVersion", { version: verifyResult.formatVersion })}`
                      : ""}
                  </p>
                  {verifyResult.componentCounts ? (
                    <p className="text-xs text-muted-foreground" data-testid="verify-component-summary">
                      {formatVerifyComponents(verifyResult.componentCounts, t)}
                    </p>
                  ) : null}
                  {verifyResult.computedChecksum && (
                    <p className="font-mono text-xs break-all text-muted-foreground select-all">
                      SHA-256: {verifyResult.computedChecksum}
                    </p>
                  )}
                  {verifyResult.containerChecksumMatches === null && (
                    <p className="text-xs text-warning-foreground">
                      {t("novel.backupExport.verifyShaMissing")}
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
                <p>{verifyResult.error}</p>
              </div>
            )}
            <BackupWarnings items={verifyResult.warnings} />
          </div>
        )}
      </div>
    </div>
  )
}

function RestoreBackupCard({
  projectPath,
  isBusy,
  restoreResult,
  onRestore,
  t,
}: {
  projectPath: string
  isBusy: BackupBusyMode
  restoreResult: CanonRestoreResult | null
  onRestore: () => void
  t: BackupTranslateFn
}) {
  const showV2Flags = restoreResult
    ? (restoreResult.formatVersion && restoreResult.formatVersion >= 2) ||
      restoreResult.restoredWiki !== undefined ||
      restoreResult.restoredSnapshots !== undefined ||
      restoreResult.restoredQmDrafts !== undefined ||
      restoreResult.restoredRootDocs !== undefined
    : false

  return (
    <div className="flex h-full flex-col justify-between gap-3 rounded-lg border p-4">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <ArchiveRestore className="h-5 w-5 shrink-0 text-primary" />
          <h3 className="font-medium">{t("novel.backupExport.restoreTitle")}</h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("novel.backupExport.restoreDescription")}
        </p>
      </div>
      <div className="space-y-3">
        <Button onClick={onRestore} disabled={!projectPath || isBusy !== null} variant="outline">
          {isBusy === "restore" ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
              {t("novel.backupExport.restoring")}
            </>
          ) : (
            <>
              <ArchiveRestore className="mr-2 h-4 w-4 shrink-0" />
              {t("novel.backupExport.restoreButton")}
            </>
          )}
        </Button>
        {restoreResult && (
          <div className="text-sm space-y-1">
            {restoreResult.success ? (
              <div className="flex items-start gap-2 text-success-foreground">
                <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
                <div className="space-y-1">
                  <p>
                    {t("novel.backupExport.restoreSuccess")}:{" "}
                    {restoreResult.restoredFiles} {t("novel.backupExport.filesUnit")}
                    {restoreResult.formatVersion !== undefined
                      ? ` · ${t("novel.backupExport.restoreFormatVersion", { version: restoreResult.formatVersion })}`
                      : ""}
                  </p>
                  <p className="text-xs text-muted-foreground" data-testid="restore-components-detail">
                    {[
                      `${t("novel.backupExport.restoreComponentStatus")}: ${restoreResult.restoredStatus ? "✓" : "—"}`,
                      `${t("novel.backupExport.restoreComponentDrafts")}: ${restoreResult.restoredDrafts ? "✓" : "—"}`,
                      `${t("novel.backupExport.restoreComponentCanon")}: ${restoreResult.restoredCanonLancedb ? "✓" : "—"}`,
                      ...(showV2Flags
                        ? [
                            `${t("novel.backupExport.restoreComponentWiki")}: ${restoreResult.restoredWiki ? "✓" : "—"}`,
                            `${t("novel.backupExport.restoreComponentSnapshots")}: ${restoreResult.restoredSnapshots ? "✓" : "—"}`,
                            `${t("novel.backupExport.restoreComponentQmDrafts")}: ${restoreResult.restoredQmDrafts ? "✓" : "—"}`,
                            `${t("novel.backupExport.restoreComponentRootDocs")}: ${restoreResult.restoredRootDocs ? "✓" : "—"}`,
                          ]
                        : []),
                    ].join(" · ")}
                  </p>
                  {restoreResult.autoBackupPath && (
                    <p className="text-xs text-muted-foreground">
                      {t("novel.backupExport.autoBackupTaken")}:{" "}
                      {restoreResult.autoBackupPath}
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                <p>{restoreResult.error}</p>
              </div>
            )}
            <BackupWarnings items={restoreResult.warnings} />
          </div>
        )}
      </div>
    </div>
  )
}

function AutoBackupCard({
  projectPath,
  isBusy,
  autoResult,
  onAutoBackup,
  t,
}: {
  projectPath: string
  isBusy: BackupBusyMode
  autoResult: CanonAutoBackupResult | null
  onAutoBackup: () => void
  t: BackupTranslateFn
}) {
  return (
    <div className="flex h-full flex-col justify-between gap-3 rounded-lg border p-4">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 shrink-0 text-primary" />
          <h3 className="font-medium">{t("novel.backupExport.autoTitle")}</h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("novel.backupExport.autoDescription")}
        </p>
      </div>
      <div className="space-y-3">
        <Button onClick={onAutoBackup} disabled={!projectPath || isBusy !== null} variant="outline">
          {isBusy === "auto" ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
              {t("novel.backupExport.autoRunning")}
            </>
          ) : (
            <>
              <ShieldCheck className="mr-2 h-4 w-4 shrink-0" />
              {t("novel.backupExport.autoButton")}
            </>
          )}
        </Button>
        {autoResult && (
          <div className="text-sm space-y-1">
            {autoResult.success ? (
              <div className="flex items-start gap-2 text-success-foreground">
                <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
                <div className="space-y-1">
                  <p>{t("novel.backupExport.autoSuccess")}</p>
                  <p className="text-xs text-muted-foreground break-all">{autoResult.backupPath}</p>
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-2 text-destructive">
                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                <p>{autoResult.error}</p>
              </div>
            )}
            <BackupWarnings items={autoResult.warnings} />
          </div>
        )}
      </div>
    </div>
  )
}

function BackupHistoryCard({
  projectPath,
  backupHistory,
  backupHistoryPage,
  pageSize,
  isBusy,
  onPageChange,
  onRestoreFromHistory,
  t,
}: {
  projectPath: string
  backupHistory: BackupHistoryEntry[]
  backupHistoryPage: number
  pageSize: number
  isBusy: BackupBusyMode
  onPageChange: Dispatch<SetStateAction<number>>
  onRestoreFromHistory: (entry: BackupHistoryEntry) => void
  t: BackupTranslateFn
}) {
  const pageCount = Math.max(1, Math.ceil(backupHistory.length / pageSize))
  const visible = backupHistory.slice(backupHistoryPage * pageSize, (backupHistoryPage + 1) * pageSize)

  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div className="flex items-center gap-2">
        <History className="h-5 w-5 shrink-0 text-primary" />
        <h3 className="font-medium">{t("novel.backupExport.historyTitle")}</h3>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("novel.backupExport.historyDescription")}
      </p>
      {!projectPath ? null : backupHistory.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("novel.backupExport.historyEmpty")}
        </p>
      ) : (
        <>
          <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {visible.map((entry) => (
              <li key={entry.path} className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground min-w-0">
                <FileSearch className="h-3 w-3 shrink-0" />
                <span className="truncate select-all min-w-0">{entry.name}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isBusy !== null}
                  data-testid={`restore-history-${entry.name}`}
                  aria-label={`${t("novel.backupExport.restoreHistoryAria")}${entry.name}`}
                  onClick={() => onRestoreFromHistory(entry)}
                  className="ml-auto shrink-0"
                >
                  {t("novel.backupExport.restoreHistory")}
                </Button>
              </li>
            ))}
          </ul>
          <Pagination
            page={backupHistoryPage + 1}
            pageCount={pageCount}
            total={backupHistory.length}
            onPrev={() => onPageChange((p) => Math.max(0, p - 1))}
            onNext={() => onPageChange((p) => Math.min(pageCount - 1, p + 1))}
          />
        </>
      )}
    </div>
  )
}

function BackupCloudSection({
  projectPath,
  deviceId,
  disabled,
  onDeviceIdChange,
  t,
}: {
  projectPath: string
  deviceId: string
  disabled: boolean
  onDeviceIdChange: (value: string) => void
  t: BackupTranslateFn
}) {
  return (
    <div className="space-y-3 rounded-lg border p-4" data-testid="cloud-backup-section">
      <div className="space-y-1">
        <Label htmlFor="backup-device-id">
          {t("novel.backupExport.deviceIdLabel")}
        </Label>
        <Input
          id="backup-device-id"
          value={deviceId}
          onChange={(e) => onDeviceIdChange(setDeviceId(e.target.value))}
          placeholder="dev-..."
          disabled={disabled}
          className="max-w-xl"
        />
        <p className="text-xs text-muted-foreground">
          {t("novel.backupExport.deviceIdNote")}
        </p>
      </div>
      {projectPath ? (
        <CloudBackupPanel projectPath={projectPath} deviceId={deviceId} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {t("novel.backupExport.needsProject")}
        </p>
      )}
    </div>
  )
}

const ExportCenterView = lazy(() =>
  import("./export-center-view").then((m) => ({ default: m.ExportCenterView })),
)

function BackupExportHeaderBar({
  activeTab,
  onSelectTab,
  t,
}: {
  activeTab: "backup" | "manuscript"
  onSelectTab: (tab: "backup" | "manuscript") => void
  t: BackupTranslateFn
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold">{t("novel.backupExport.title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("novel.backupExport.description")}</p>
      </div>
      <div
        role="tablist"
        aria-label={t("novel.backupExport.title")}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg border bg-muted/40 p-1"
        data-testid="backup-export-tabs"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "backup"}
          data-testid="backup-export-tab-backup"
          onClick={() => onSelectTab("backup")}
          className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
            activeTab === "backup" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {t("novel.backupExport.tabBackup")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "manuscript"}
          data-testid="backup-export-tab-manuscript"
          onClick={() => onSelectTab("manuscript")}
          className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
            activeTab === "manuscript" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {t("novel.backupExport.tabManuscript")}
        </button>
      </div>
    </div>
  )
}

function BackupExportManuscriptTab({
  projectPath,
  projectName,
  t,
}: {
  projectPath: string
  projectName?: string
  t: BackupTranslateFn
}) {
  return (
    <div className="min-h-[560px] overflow-hidden rounded-lg border bg-card" data-testid="backup-export-manuscript-panel">
      <Suspense
        fallback={
          <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            {t("common.loading")}
          </div>
        }
      >
        <ExportCenterView projectPath={projectPath} projectName={projectName} />
      </Suspense>
    </div>
  )
}

/**
 * 项目级备份/恢复/导出面板。挂在项目工作区侧栏/工具页使用；
 * 未打开项目时整体禁用。
 */
export function BackupExportView() {
  const { t: rawT } = useTranslation()
  const currentProject = useWikiStore((s) => s.project)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const projectPath = currentProject?.path ?? ""
  const lifecycle = useBackupExportLifecycle(projectPath)
  const BACKUP_HISTORY_PAGE_SIZE = PAGINATION_PAGE_SIZE
  const storeTab = useWikiStore((s) => s.backupExportTab)
  const setStoreTab = useWikiStore((s) => s.setBackupExportTab)
  const [localTab, setLocalTab] = useState<"backup" | "manuscript">(storeTab ?? "backup")
  const hasStoreTab = typeof setStoreTab === "function"
  const activeTab = hasStoreTab ? (storeTab ?? "backup") : localTab
  const setActiveTab = hasStoreTab ? setStoreTab : setLocalTab

  const t = useCallback<BackupTranslateFn>(
    (key, params) => rawT(key, params) as string,
    [rawT],
  )

  const actionCtx: BackupActionCtx = {
    projectPath,
    passphrase: lifecycle.passphrase,
    t,
    mountedRef: lifecycle.mountedRef,
    projectGenRef: lifecycle.projectGenRef,
    setIsBusy: lifecycle.setIsBusy,
    refreshBackupHistory: lifecycle.refreshBackupHistory,
    refreshScopeInventory: lifecycle.refreshScopeInventory,
  }

  return (
    <div className="@container/backup subtle-scroll h-full overflow-y-auto p-6" data-testid="backup-export-view">
      <div className="mx-auto w-full max-w-[1520px] space-y-5">
      <BackupExportHeaderBar activeTab={activeTab} onSelectTab={setActiveTab} t={t} />

      {activeTab === "manuscript" ? (
        <BackupExportManuscriptTab projectPath={projectPath} projectName={currentProject?.name} t={t} />
      ) : (
        <>

      <div className="grid grid-cols-1 items-start gap-4 @[1040px]/backup:grid-cols-2">
        <BackupPassphraseCard
          passphrase={lifecycle.passphrase}
          onChange={lifecycle.setPassphrase}
          disabled={lifecycle.isBusy !== null}
          t={t}
        />

        <ExportBackupCard
          projectPath={projectPath}
          scopeInventory={lifecycle.scopeInventory}
          isBusy={lifecycle.isBusy}
          exportResult={lifecycle.exportResult}
          onExport={() => void runBackupExport({ ...actionCtx, setExportResult: lifecycle.setExportResult })}
          t={t}
        />
      </div>

      {lifecycle.isBusy !== null && (
        <BackupProgressArea
          progress={lifecycle.progress}
          isCancelling={lifecycle.isCancelling}
          onCancel={() => void runBackupCancel({
            isCancelling: lifecycle.isCancelling,
            setIsCancelling: lifecycle.setIsCancelling,
            setProgress: lifecycle.setProgress,
            mountedRef: lifecycle.mountedRef,
            t,
          })}
          t={t}
        />
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <VerifyBackupCard
          projectPath={projectPath}
          isBusy={lifecycle.isBusy}
          verifyResult={lifecycle.verifyResult}
          onVerify={() => void runBackupVerify({ ...actionCtx, setVerifyResult: lifecycle.setVerifyResult })}
          t={t}
        />

        <RestoreBackupCard
          projectPath={projectPath}
          isBusy={lifecycle.isBusy}
          restoreResult={lifecycle.restoreResult}
          onRestore={() => void runBackupRestore({ ...actionCtx, setRestoreResult: lifecycle.setRestoreResult })}
          t={t}
        />

        <AutoBackupCard
          projectPath={projectPath}
          isBusy={lifecycle.isBusy}
          autoResult={lifecycle.autoResult}
          onAutoBackup={() => void runBackupAuto({ ...actionCtx, setAutoResult: lifecycle.setAutoResult })}
          t={t}
        />
      </div>

      <div className="grid grid-cols-1 items-start gap-4 @[1120px]/backup:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <BackupHistoryCard
          projectPath={projectPath}
          backupHistory={lifecycle.backupHistory}
          backupHistoryPage={lifecycle.backupHistoryPage}
          pageSize={BACKUP_HISTORY_PAGE_SIZE}
          isBusy={lifecycle.isBusy}
          onPageChange={lifecycle.setBackupHistoryPage}
          onRestoreFromHistory={(entry) =>
            void runBackupRestoreFromHistory(entry, { ...actionCtx, setRestoreResult: lifecycle.setRestoreResult })
          }
          t={t}
        />

        <BackupCloudSection
          projectPath={projectPath}
          deviceId={lifecycle.deviceId}
          disabled={lifecycle.isBusy !== null}
          onDeviceIdChange={lifecycle.setDeviceIdState}
          t={t}
        />
      </div>

      {projectPath ? (
        <div className="rounded-lg border" data-testid="snapshot-timeline-section">
          <SnapshotTimeline
            projectPath={projectPath}
            onRestored={() => {
              bumpDataVersion?.()
              void lifecycle.refreshBackupHistory()
              void lifecycle.refreshScopeInventory()
            }}
          />
        </div>
      ) : null}
        </>
      )}
      </div>
    </div>
  )
}
