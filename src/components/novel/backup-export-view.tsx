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

import { useCallback, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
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
import { ask } from "@tauri-apps/plugin-dialog"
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
  tOr: BackupTranslateFn
  mountedRef: MutableRefObject<boolean>
  projectGenRef: MutableRefObject<number>
  setIsBusy: Dispatch<SetStateAction<BackupBusyMode>>
  refreshBackupHistory: () => Promise<void>
  refreshScopeInventory: () => Promise<void>
}

function formatVerifyComponents(
  counts: CanonBackupComponentCounts | undefined,
  tOr: BackupTranslateFn,
): string {
  if (!counts) {
    return [
      tOr("novel.backupExport.restoreComponentWiki", "正文与设定"),
      tOr("novel.backupExport.restoreComponentStatus", "写作状态"),
      tOr("novel.backupExport.restoreComponentCanon", "事实库"),
    ].join("、")
  }
  const items: Array<[number, string]> = [
    [counts.wiki, tOr("novel.backupExport.restoreComponentWiki", "正文与设定")],
    [counts.snapshots, tOr("novel.backupExport.restoreComponentSnapshots", "历史快照")],
    [counts.qmDrafts, tOr("novel.backupExport.restoreComponentQmDrafts", "草稿箱")],
    [counts.drafts, tOr("novel.backupExport.restoreComponentDrafts", "旧草稿工件")],
    [counts.status, tOr("novel.backupExport.restoreComponentStatus", "写作状态")],
    [counts.canonLancedb, tOr("novel.backupExport.restoreComponentCanon", "事实库")],
    [counts.rootDocs, tOr("novel.backupExport.restoreComponentRootDocs", "书魂文档")],
  ]
  const active = items.filter(([count]) => count > 0).map(([count, label]) => `${label}(${count})`)
  return active.length > 0 ? active.join("、") : tOr("novel.backupExport.scopeEmpty", "无")
}

async function runVerifiedBackupRestore(
  ctx: BackupActionCtx,
  zipPath: string,
  gen: number,
  setRestoreResult: Dispatch<SetStateAction<CanonRestoreResult | null>>,
  suffixLabel?: string,
) {
  const { projectPath, passphrase, tOr, mountedRef, projectGenRef } = ctx
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  const trimmedPassphrase = passphrase.trim() || null
  const verified = await invokeCanonVerifyExport({
    zipPath,
    passphrase: trimmedPassphrase,
  })
  if (isStale()) return
  if (!verified.success) {
    const reason = verified.error || tOr("novel.backupExport.verifyPreflightFailed", "恢复前预检未通过", { error: "" })
    setRestoreResult(emptyFailedRestore(reason, verified.warnings))
    return
  }

  const version = verified.formatVersion ?? 1
  const baseConfirm = version < 2
    ? tOr(
        "novel.backupExport.restoreConfirmV1Warning",
        "检测到旧版（v1）备份包：仅包含写作状态、旧草稿工件与事实库，不包含正文、快照与草稿箱；恢复时不会触碰当前正文与草稿箱，替换前会自动备份现状。确定继续？",
      )
    : tOr(
        "novel.backupExport.restoreConfirmV2Summary",
        "已通过 v2 备份包预检（共 {{fileCount}} 个文件；包含：{{components}}）。恢复将原子替换对应项目数据（替换前自动备份现状）。确定继续？",
        {
          fileCount: verified.fileCount,
          components: formatVerifyComponents(verified.componentCounts, tOr),
        },
      )
  const confirmMessage = suffixLabel ? `${baseConfirm}\n${suffixLabel}` : baseConfirm
  const confirmed = await ask(confirmMessage, {
    title: tOr("novel.backupExport.restoreConfirmTitle", "确认恢复"),
    kind: "warning",
  })
  if (isStale()) return
  if (!confirmed) {
    setRestoreResult(emptyFailedRestore(tOr("novel.backupExport.cancelled", "已取消")))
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
  const { projectPath, passphrase, tOr, mountedRef, projectGenRef, setIsBusy, setExportResult, refreshBackupHistory } = ctx
  const gen = projectGenRef.current
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  setIsBusy("export")
  setExportResult(null)
  try {
    const outputPath = await pickSave({
      defaultPath: defaultExportName(),
      filters: [{ name: "ZIP 备份文件", extensions: ["zip"] }],
    })
    if (isStale()) return
    if (!outputPath) {
      setExportResult(emptyFailedExport(tOr("novel.backupExport.cancelled", "已取消")))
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
  const { tOr, mountedRef, projectGenRef, setIsBusy, setRestoreResult, refreshBackupHistory, refreshScopeInventory } = ctx
  const gen = projectGenRef.current
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  setIsBusy("restore")
  setRestoreResult(null)
  try {
    const picked = await pickOpen({
      multiple: false,
      directory: false,
      filters: [{ name: "项目备份包", extensions: ["zip"] }],
    })
    if (isStale()) return
    const zipPath = typeof picked === "string" ? picked : null
    if (!zipPath) {
      setRestoreResult(emptyFailedRestore(tOr("novel.backupExport.cancelled", "已取消")))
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
  const { passphrase, tOr, mountedRef, projectGenRef, setIsBusy, setVerifyResult } = ctx
  const gen = projectGenRef.current
  const isStale = () => !mountedRef.current || gen !== projectGenRef.current
  setIsBusy("verify")
  setVerifyResult(null)
  try {
    const picked = await pickOpen({
      multiple: false,
      directory: false,
      filters: [{ name: "ZIP 备份文件", extensions: ["zip"] }],
    })
    if (isStale()) return
    const zipPath = typeof picked === "string" ? picked : null
    if (!zipPath) {
      setVerifyResult(emptyFailedVerify(tOr("novel.backupExport.cancelled", "已取消")))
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
}) {
  const { setIsCancelling, setProgress, mountedRef } = params
  setIsCancelling(true)
  try {
    await cancelBackup()
  } catch (err) {
    const failedText = `取消失败：${String(err)}`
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
  tOr,
}: {
  passphrase: string
  onChange: (value: string) => void
  disabled: boolean
  tOr: BackupTranslateFn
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
            {tOr("novel.backupExport.passphraseLabel", "本地口令（可选）")}
          </Label>
        </div>
        {capsLockOn ? (
          <span
            role="status"
            data-testid="backup-passphrase-capslock"
            className="rounded bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-foreground"
          >
            {tOr("novel.backupExport.capsLockOn", "大写锁定（Caps Lock）已开启")}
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
          placeholder={tOr("novel.backupExport.passphrasePlaceholder", "留空则不加密；仅用于本次操作")}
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
              ? tOr("novel.backupExport.hidePassphrase", "隐藏口令")
              : tOr("novel.backupExport.showPassphrase", "显示口令")
          }
          className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          {showPassphrase ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        {tOr(
          "novel.backupExport.passphraseNote",
          "AES-256 本地加密，不连接云端；口令不会保存，丢失后备份将无法恢复。",
        )}
      </p>
    </div>
  )
}

function BackupProgressArea({
  progress,
  isCancelling,
  onCancel,
  tOr,
}: {
  progress: CanonExportProgressPayload | BackupProgressPayload | null
  isCancelling: boolean
  onCancel: () => void
  tOr: BackupTranslateFn
}) {
  const percent = progress && progress.total > 0
    ? Math.min(100, Math.round(((progress.current || 0) / progress.total) * 100))
    : 0
  return (
    <div className="rounded-lg border p-4 space-y-2" data-testid="backup-progress-area">
      <div className="flex items-center justify-between gap-2 text-sm min-w-0">
        <span className="truncate text-muted-foreground min-w-0">
          {progress?.stage || progress?.message || tOr("novel.backupExport.progressWorking", "处理中...")}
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
          aria-label={tOr("novel.backupExport.progressWorking", "处理中...")}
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
          ? tOr("novel.backupExport.cancelling", "取消中...")
          : tOr("novel.backupExport.cancelButton", "取消")}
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
  tOr,
}: {
  projectPath: string
  scopeInventory: ProjectBackupScopeInventory | null
  isBusy: BackupBusyMode
  exportResult: CanonExportResult | null
  onExport: () => void
  tOr: BackupTranslateFn
}) {
  const scopeRows = [
    ["chapters", tOr("novel.backupExport.scopeChapters", "正文与章节"), scopeInventory?.chapters ?? 0],
    ["outlines", tOr("novel.backupExport.scopeOutlines", "大纲文件"), scopeInventory?.outlines ?? 0],
    ["settings", tOr("novel.backupExport.scopeSettings", "设定与词条"), scopeInventory?.settings ?? 0],
    ["snapshots", tOr("novel.backupExport.scopeSnapshots", "历史快照"), scopeInventory?.snapshots ?? 0],
    ["qmDrafts", tOr("novel.backupExport.scopeQmDrafts", "待采纳草稿箱"), scopeInventory?.qmDrafts ?? 0],
    ["status", tOr("novel.backupExport.scopeStatus", "会话状态"), scopeInventory?.status ?? 0],
    ["canonLancedb", tOr("novel.backupExport.scopeCanonLancedb", "事实库 (Canon)"), scopeInventory?.canonLancedb ?? 0],
    ["rootDocs", tOr("novel.backupExport.scopeRootDocs", "书魂与规范文档"), scopeInventory?.rootDocs ?? 0],
  ] as const

  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Download className="h-5 w-5 shrink-0 text-primary" />
        <h3 className="font-medium">{tOr("novel.backupExport.exportTitle", "导出项目备份包")}</h3>
      </div>
      {projectPath ? (
        <div className="@container rounded-md border bg-muted/20 p-3 space-y-2 text-xs" data-testid="backup-scope-inventory">
          <p className="font-medium text-foreground">
            {tOr("novel.backupExport.scopeTitle", "本次备份包含的项目内容")}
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
            {tOr("novel.backupExport.exporting", "导出中...")}
          </>
        ) : (
          <>
            <Download className="mr-2 h-4 w-4 shrink-0" />
            {tOr("novel.backupExport.exportButton", "导出备份包")}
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
                  {tOr("novel.backupExport.exportSuccess", "导出成功")}：
                  {exportResult.fileCount} {tOr("novel.backupExport.filesUnit", "个文件")}，
                  {formatBackupSize(exportResult.totalSize)}
                </p>
                {exportResult.checksumSha256 && (
                  <p className="font-mono text-xs break-all text-muted-foreground select-all">
                    SHA-256: {exportResult.checksumSha256}
                  </p>
                )}
                {exportResult.sidecarPath && (
                  <p className="text-xs text-muted-foreground">
                    {tOr("novel.backupExport.sidecarWritten", "校验和文件")}: {exportResult.sidecarPath}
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
  tOr,
}: {
  projectPath: string
  isBusy: BackupBusyMode
  verifyResult: CanonVerifyResult | null
  onVerify: () => void
  tOr: BackupTranslateFn
}) {
  return (
    <div className="flex h-full flex-col justify-between gap-3 rounded-lg border p-4">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <BadgeCheck className="h-5 w-5 shrink-0 text-primary" />
          <h3 className="font-medium">{tOr("novel.backupExport.verifyTitle", "验证备份包")}</h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {tOr(
            "novel.backupExport.verifyDescription",
            "恢复前预检备份包：容器 SHA-256（优先 .sha256 sidecar）+ 包内 manifest 内容摘要，只校验不落盘。",
          )}
        </p>
      </div>
      <div className="space-y-3">
        <Button onClick={onVerify} disabled={!projectPath || isBusy !== null} variant="outline">
          {isBusy === "verify" ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
              {tOr("novel.backupExport.verifying", "验证中...")}
            </>
          ) : (
            <>
              <FileSearch className="mr-2 h-4 w-4 shrink-0" />
              {tOr("novel.backupExport.verifyButton", "选择备份包并验证")}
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
                    {tOr("novel.backupExport.verifySuccess", "验证通过")}：
                    {verifyResult.fileCount} {tOr("novel.backupExport.filesUnit", "个文件")}，
                    {tOr("novel.backupExport.verifyContentDigest", "内容摘要校验")}{" "}
                    {verifyResult.contentDigestVerified ? "✓" : "✗"}
                    {verifyResult.formatVersion !== undefined
                      ? ` · ${tOr("novel.backupExport.verifyFormatVersion", `格式版本：v${verifyResult.formatVersion}`, { version: verifyResult.formatVersion })}`
                      : ""}
                  </p>
                  {verifyResult.componentCounts ? (
                    <p className="text-xs text-muted-foreground" data-testid="verify-component-summary">
                      {formatVerifyComponents(verifyResult.componentCounts, tOr)}
                    </p>
                  ) : null}
                  {verifyResult.computedChecksum && (
                    <p className="font-mono text-xs break-all text-muted-foreground select-all">
                      SHA-256: {verifyResult.computedChecksum}
                    </p>
                  )}
                  {verifyResult.containerChecksumMatches === null && (
                    <p className="text-xs text-warning-foreground">
                      {tOr(
                        "novel.backupExport.verifyShaMissing",
                        "没有找到旁边的校验文件：这次只检查包里的内容是否完整。建议重新导出，才能做完整校验。",
                      )}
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
  tOr,
}: {
  projectPath: string
  isBusy: BackupBusyMode
  restoreResult: CanonRestoreResult | null
  onRestore: () => void
  tOr: BackupTranslateFn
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
          <h3 className="font-medium">{tOr("novel.backupExport.restoreTitle", "从备份包恢复")}</h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {tOr(
            "novel.backupExport.restoreDescription",
            "校验（SHA-256 + 内容摘要）通过后原子替换当前项目数据；替换前自动备份现状到 backups/auto/。",
          )}
        </p>
      </div>
      <div className="space-y-3">
        <Button onClick={onRestore} disabled={!projectPath || isBusy !== null} variant="outline">
          {isBusy === "restore" ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
              {tOr("novel.backupExport.restoring", "恢复中...")}
            </>
          ) : (
            <>
              <ArchiveRestore className="mr-2 h-4 w-4 shrink-0" />
              {tOr("novel.backupExport.restoreButton", "选择备份包并恢复")}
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
                    {tOr("novel.backupExport.restoreSuccess", "恢复成功")}：
                    {restoreResult.restoredFiles} {tOr("novel.backupExport.filesUnit", "个文件")}
                    {restoreResult.formatVersion !== undefined
                      ? ` · ${tOr("novel.backupExport.restoreFormatVersion", `备份格式：v${restoreResult.formatVersion}`, { version: restoreResult.formatVersion })}`
                      : ""}
                  </p>
                  <p className="text-xs text-muted-foreground" data-testid="restore-components-detail">
                    {[
                      `${tOr("novel.backupExport.restoreComponentStatus", "写作状态")}：${restoreResult.restoredStatus ? "✓" : "—"}`,
                      `${tOr("novel.backupExport.restoreComponentDrafts", "旧草稿工件")}：${restoreResult.restoredDrafts ? "✓" : "—"}`,
                      `${tOr("novel.backupExport.restoreComponentCanon", "事实库")}：${restoreResult.restoredCanonLancedb ? "✓" : "—"}`,
                      ...(showV2Flags
                        ? [
                            `${tOr("novel.backupExport.restoreComponentWiki", "正文与设定")}：${restoreResult.restoredWiki ? "✓" : "—"}`,
                            `${tOr("novel.backupExport.restoreComponentSnapshots", "历史快照")}：${restoreResult.restoredSnapshots ? "✓" : "—"}`,
                            `${tOr("novel.backupExport.restoreComponentQmDrafts", "草稿箱")}：${restoreResult.restoredQmDrafts ? "✓" : "—"}`,
                            `${tOr("novel.backupExport.restoreComponentRootDocs", "书魂文档")}：${restoreResult.restoredRootDocs ? "✓" : "—"}`,
                          ]
                        : []),
                    ].join(" · ")}
                  </p>
                  {restoreResult.autoBackupPath && (
                    <p className="text-xs text-muted-foreground">
                      {tOr("novel.backupExport.autoBackupTaken", "替换前自动备份")}:{" "}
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
  tOr,
}: {
  projectPath: string
  isBusy: BackupBusyMode
  autoResult: CanonAutoBackupResult | null
  onAutoBackup: () => void
  tOr: BackupTranslateFn
}) {
  return (
    <div className="flex h-full flex-col justify-between gap-3 rounded-lg border p-4">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 shrink-0 text-primary" />
          <h3 className="font-medium">{tOr("novel.backupExport.autoTitle", "自动备份（替换设定或迁移之前）")}</h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {tOr(
            "novel.backupExport.autoDescription",
            "在替换正式设定或做数据结构迁移之前，先把当前项目存一份带校验的快照，放在项目内的自动备份目录。",
          )}
        </p>
      </div>
      <div className="space-y-3">
        <Button onClick={onAutoBackup} disabled={!projectPath || isBusy !== null} variant="outline">
          {isBusy === "auto" ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
              {tOr("novel.backupExport.autoRunning", "备份中...")}
            </>
          ) : (
            <>
              <ShieldCheck className="mr-2 h-4 w-4 shrink-0" />
              {tOr("novel.backupExport.autoButton", "立即自动备份")}
            </>
          )}
        </Button>
        {autoResult && (
          <div className="text-sm space-y-1">
            {autoResult.success ? (
              <div className="flex items-start gap-2 text-success-foreground">
                <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
                <div className="space-y-1">
                  <p>{tOr("novel.backupExport.autoSuccess", "自动备份完成")}</p>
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
  tOr,
}: {
  projectPath: string
  backupHistory: BackupHistoryEntry[]
  backupHistoryPage: number
  pageSize: number
  isBusy: BackupBusyMode
  onPageChange: Dispatch<SetStateAction<number>>
  onRestoreFromHistory: (entry: BackupHistoryEntry) => void
  tOr: BackupTranslateFn
}) {
  const pageCount = Math.max(1, Math.ceil(backupHistory.length / pageSize))
  const visible = backupHistory.slice(backupHistoryPage * pageSize, (backupHistoryPage + 1) * pageSize)

  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div className="flex items-center gap-2">
        <History className="h-5 w-5 shrink-0 text-primary" />
        <h3 className="font-medium">{tOr("novel.backupExport.historyTitle", "历史备份")}</h3>
      </div>
      <p className="text-sm text-muted-foreground">
        {tOr(
          "novel.backupExport.historyDescription",
          "这里列出项目内部的自动备份：恢复前自动留下的，以及你手动点的。导出到外部路径的备份不在这里。",
        )}
      </p>
      {!projectPath ? null : backupHistory.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {tOr("novel.backupExport.historyEmpty", "暂无历史备份；执行恢复或自动备份后此处会自动刷新。")}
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
                  aria-label={`${tOr("novel.backupExport.restoreHistoryAria", "恢复此版：")}${entry.name}`}
                  onClick={() => onRestoreFromHistory(entry)}
                  className="ml-auto shrink-0"
                >
                  {tOr("novel.backupExport.restoreHistory", "恢复此版")}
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
  tOr,
}: {
  projectPath: string
  deviceId: string
  disabled: boolean
  onDeviceIdChange: (value: string) => void
  tOr: BackupTranslateFn
}) {
  return (
    <div className="space-y-3 rounded-lg border p-4" data-testid="cloud-backup-section">
      <div className="space-y-1">
        <Label htmlFor="backup-device-id">
          {tOr("novel.backupExport.deviceIdLabel", "本机标识（冲突副本命名用）")}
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
          {tOr(
            "novel.backupExport.deviceIdNote",
            "仅用于区分同一份远端工件在不同机器上产生的冲突副本；本机生成、本地保存，不参与鉴权，也不写入云端身份。非法字符会被剔除；清空不会生效（保留上一次有效值）。",
          )}
        </p>
      </div>
      {projectPath ? (
        <CloudBackupPanel projectPath={projectPath} deviceId={deviceId} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {tOr("novel.backupExport.needsProject", "请先打开一个项目。")}
        </p>
      )}
    </div>
  )
}

/**
 * 项目级备份/恢复/导出面板。挂在项目工作区侧栏/工具页使用；
 * 未打开项目时整体禁用。
 */
export function BackupExportView() {
  const { t } = useTranslation()
  const currentProject = useWikiStore((s) => s.project)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const projectPath = currentProject?.path ?? ""
  const lifecycle = useBackupExportLifecycle(projectPath)
  const BACKUP_HISTORY_PAGE_SIZE = PAGINATION_PAGE_SIZE

  const tOr = useCallback<BackupTranslateFn>(
    (key, defaultValue, params) => t(key, { defaultValue, ...params }) as string,
    [t],
  )

  const actionCtx: BackupActionCtx = {
    projectPath,
    passphrase: lifecycle.passphrase,
    tOr,
    mountedRef: lifecycle.mountedRef,
    projectGenRef: lifecycle.projectGenRef,
    setIsBusy: lifecycle.setIsBusy,
    refreshBackupHistory: lifecycle.refreshBackupHistory,
    refreshScopeInventory: lifecycle.refreshScopeInventory,
  }

  return (
    // 本视图是 ContentArea 的直接子节点（外层只有 h-full，再外层是 overflow-hidden），
    // 自身必须持滚动：内容（口令卡 + 进度 + 5 张操作卡 + 云端备份 + 快照时间线）
    // 实测 1962px > 720px 视口，缺 overflow-y-auto 时整块被裁剪且鼠标滚轮会去滚
    // document（落到外壳泄露出来的 200px 上），用户观感『不能滚动』。
    <div className="@container/backup subtle-scroll h-full overflow-y-auto p-6" data-testid="backup-export-view">
      <div className="w-full space-y-5">
      <div>
        <h1 className="text-xl font-semibold">
          {tOr("novel.backupExport.title", "项目备份与恢复")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {tOr(
            "novel.backupExport.description",
            "当前项目的独立完整备份包：包含正文、大纲、设定、历史快照、草稿箱、写作状态、事实库与书魂文档，zip + SHA-256 校验和。全局配置备份请到 设置 → 数据管理。",
          )}
        </p>
      </div>

      <div className="grid grid-cols-1 items-start gap-4 @[1040px]/backup:grid-cols-2">
        <BackupPassphraseCard
          passphrase={lifecycle.passphrase}
          onChange={lifecycle.setPassphrase}
          disabled={lifecycle.isBusy !== null}
          tOr={tOr}
        />

        <ExportBackupCard
          projectPath={projectPath}
          scopeInventory={lifecycle.scopeInventory}
          isBusy={lifecycle.isBusy}
          exportResult={lifecycle.exportResult}
          onExport={() => void runBackupExport({ ...actionCtx, setExportResult: lifecycle.setExportResult })}
          tOr={tOr}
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
          })}
          tOr={tOr}
        />
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <VerifyBackupCard
          projectPath={projectPath}
          isBusy={lifecycle.isBusy}
          verifyResult={lifecycle.verifyResult}
          onVerify={() => void runBackupVerify({ ...actionCtx, setVerifyResult: lifecycle.setVerifyResult })}
          tOr={tOr}
        />

        <RestoreBackupCard
          projectPath={projectPath}
          isBusy={lifecycle.isBusy}
          restoreResult={lifecycle.restoreResult}
          onRestore={() => void runBackupRestore({ ...actionCtx, setRestoreResult: lifecycle.setRestoreResult })}
          tOr={tOr}
        />

        <AutoBackupCard
          projectPath={projectPath}
          isBusy={lifecycle.isBusy}
          autoResult={lifecycle.autoResult}
          onAutoBackup={() => void runBackupAuto({ ...actionCtx, setAutoResult: lifecycle.setAutoResult })}
          tOr={tOr}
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
          tOr={tOr}
        />

        <BackupCloudSection
          projectPath={projectPath}
          deviceId={lifecycle.deviceId}
          disabled={lifecycle.isBusy !== null}
          onDeviceIdChange={lifecycle.setDeviceIdState}
          tOr={tOr}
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
      </div>
    </div>
  )
}
