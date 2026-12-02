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

import { useCallback, useEffect, useRef, useState } from "react"
import { Pagination, PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  ArchiveRestore,
  BadgeCheck,
  CheckCircle2,
  Download,
  FileSearch,
  History,
  KeyRound,
  Loader2,
  ShieldCheck,
} from "lucide-react"
import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { ask } from "@tauri-apps/plugin-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { listDirectory, pickOpen, pickSave } from "@/commands/fs"
import { cancelBackup, inventoryProjectBackupScope } from "@/lib/backup/export"
import { CloudBackupPanel } from "@/components/backup/CloudBackupPanel"
import { SnapshotTimeline } from "@/components/timemachine/SnapshotTimeline"
import { getDeviceId, setDeviceId } from "@/lib/device-id"
import type { BackupProgressPayload, ProjectBackupScopeInventory } from "@/lib/backup/types"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { pad, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

// ── IPC 契约（与 src-tauri/src/canon/export.rs camelCase 一一对应）──

export interface CanonBackupComponentCounts {
  status: number
  drafts: number
  qmDrafts: number
  canonLancedb: number
  wiki: number
  snapshots: number
  rootDocs: number
}

export interface CanonExportRequest {
  projectPath: string
  outputZipPath: string
  passphrase?: string | null
}

export interface CanonExportResult {
  success: boolean
  warnings: string[]
  fileCount: number
  totalSize: number
  checksumSha256: string | null
  sidecarPath: string | null
  error: string | null
}

export interface CanonRestoreRequest {
  projectPath: string
  zipPath: string
  expectedChecksum?: string | null
  passphrase?: string | null
}

export interface CanonRestoreResult {
  success: boolean
  restoredStatus: boolean
  restoredDrafts: boolean
  restoredCanonLancedb: boolean
  restoredFiles: number
  checksumVerified: boolean | null
  autoBackupPath: string | null
  warnings: string[]
  error: string | null
  formatVersion?: number
  restoredWiki?: boolean
  restoredSnapshots?: boolean
  restoredQmDrafts?: boolean
  restoredRootDocs?: boolean
}

export interface CanonVerifyRequest {
  zipPath: string
  expectedChecksum?: string | null
  passphrase?: string | null
}

export interface CanonVerifyResult {
  success: boolean
  containerChecksumMatches: boolean | null
  computedChecksum: string | null
  manifestFound: boolean
  fileCount: number
  contentDigestVerified: boolean
  warnings: string[]
  error: string | null
  formatVersion?: number
  componentCounts?: CanonBackupComponentCounts
  createdAt?: string | null
  projectName?: string | null
}

export interface CanonAutoBackupRequest {
  projectPath: string
  reason: string
}

export interface CanonAutoBackupResult {
  success: boolean
  backupPath: string | null
  checksumSha256: string | null
  warnings: string[]
  error: string | null
}

/**
 * canon_export.rs 项目导出的进度事件载荷（经 `backup-progress` 通道，operation 字段区分）。
 * Rust 域同步 emit；后端尚未 emit 时前端静默不展示，不影响既有流程。
 */
export interface CanonExportProgressPayload {
  stage: string
  current: number
  total: number
  message?: string
}

/** 历史备份列表条目（`{project}/backups/auto/` 下 zip 包）。 */
export interface BackupHistoryEntry {
  name: string
  path: string
}

// ── invoke 薄封装（导出供测试替身断言）──

export function invokeCanonExportProject(request: CanonExportRequest): Promise<CanonExportResult> {
  return invoke<CanonExportResult>("canon_export_project", { request })
}

export function invokeCanonRestoreProject(request: CanonRestoreRequest): Promise<CanonRestoreResult> {
  return invoke<CanonRestoreResult>("canon_restore_project", { request })
}

export function invokeCanonVerifyExport(request: CanonVerifyRequest): Promise<CanonVerifyResult> {
  return invoke<CanonVerifyResult>("canon_verify_export", { request })
}

export function invokeCanonAutoBackup(request: CanonAutoBackupRequest): Promise<CanonAutoBackupResult> {
  return invoke<CanonAutoBackupResult>("canon_auto_backup", { request })
}

/** 导出包默认文件名：niko-buddy-project-backup-YYYYMMDD-HHMMSS.zip */
export function defaultExportName(now: Date = new Date()): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `niko-buddy-project-backup-${stamp}.zip`
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function Warnings({ items }: { items: string[] }) {
  if (items.length === 0) return null
  return (
    <div className="text-warning-foreground text-xs space-y-1">
      {items.map((w, i) => (
        <p key={`warning-${w.slice(0, 32)}-${i}`}>⚠ {w}</p>
      ))}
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
  const projectPath = currentProject?.path ?? ""

  const [passphrase, setPassphrase] = useState("")
  /**
   * 本机标识：`CloudBackupPanel` 的 `deviceId` 入参（Rust 侧仅作冲突副本命名）。
   * 移植前前端无任何来源 ⇒ 由 `@/lib/device-id` 生成并持久化（**不是** `crypto.ts`
   * 的 device fingerprint：那个是 AES-256 密钥材料，拿它当设备标识会把密钥写进
   * 远端工件的冲突文件名）。
   */
  const [deviceId, setDeviceIdState] = useState(() => getDeviceId())
  const [isBusy, setIsBusy] = useState<"export" | "restore" | "verify" | "auto" | null>(null)
  const [exportResult, setExportResult] = useState<CanonExportResult | null>(null)
  const [restoreResult, setRestoreResult] = useState<CanonRestoreResult | null>(null)
  const [verifyResult, setVerifyResult] = useState<CanonVerifyResult | null>(null)
  const [autoResult, setAutoResult] = useState<CanonAutoBackupResult | null>(null)
  /** backup-progress 事件最新载荷（操作进行中展示）。 */
  const [progress, setProgress] = useState<CanonExportProgressPayload | BackupProgressPayload | null>(null)
  const [isCancelling, setIsCancelling] = useState(false)
  const [backupHistory, setBackupHistory] = useState<BackupHistoryEntry[]>([])
  const [backupHistoryPage, setBackupHistoryPage] = useState(0)
  const [scopeInventory, setScopeInventory] = useState<ProjectBackupScopeInventory | null>(null)
  const BACKUP_HISTORY_PAGE_SIZE = PAGINATION_PAGE_SIZE
  const mountedRef = useRef(true)
  const projectGenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 切换或关闭项目时递增代际并清空旧项目状态，阻断在途异步结果跨项目回写。
  useEffect(() => {
    projectGenRef.current += 1
    setExportResult(null)
    setVerifyResult(null)
    setRestoreResult(null)
    setAutoResult(null)
    setPassphrase("")
    setProgress(null)
    setBackupHistory([])
    setBackupHistoryPage(0)
    setScopeInventory(null)
    setIsBusy(null)
  }, [projectPath])

  const tOr = useCallback(
    (key: string, defaultValue: string, params?: Record<string, string | number>) =>
      t(key, { defaultValue, ...params }) as string,
    [t],
  )

  const refreshScopeInventory = useCallback(async () => {
    if (!isTauri() || !projectPath) {
      setScopeInventory(null)
      return
    }
    const gen = projectGenRef.current
    try {
      const next = await inventoryProjectBackupScope(projectPath)
      if (!mountedRef.current || gen !== projectGenRef.current) return
      setScopeInventory(next)
    } catch (err) {
      if (!mountedRef.current || gen !== projectGenRef.current) return
      console.warn("[BackupExportView] inventory project backup scope failed:", toErrorMessage(err))
      setScopeInventory(null)
    }
  }, [projectPath])

  const backupHistoryPageCount = Math.max(1, Math.ceil(backupHistory.length / BACKUP_HISTORY_PAGE_SIZE))
  const visibleBackupHistory = backupHistory.slice(
    backupHistoryPage * BACKUP_HISTORY_PAGE_SIZE,
    (backupHistoryPage + 1) * BACKUP_HISTORY_PAGE_SIZE,
  )

  /**
   * 历史备份列表：读取 `{project}/backups/auto/` 下 zip 包（自动备份与
   * 恢复前自动备份落点），按名称倒序。仅 Tauri 运行时执行；浏览器预览与
   * 单测环境（无 __TAURI_INTERNALS__）安全降级为空列表，不触发额外 IPC。
   */
  const refreshBackupHistory = useCallback(async () => {
    if (!isTauri() || !projectPath) {
      setBackupHistory([])
      setBackupHistoryPage(0)
      return
    }
    const gen = projectGenRef.current
    try {
      const autoDir = `${normalizePath(projectPath)}/backups/auto`
      const entries = (await listDirectory(autoDir)) ?? []
      if (!mountedRef.current || gen !== projectGenRef.current) return
      setBackupHistory(
        entries
          .filter((entry) => entry.name.endsWith(".zip"))
          .sort((a, b) => b.name.localeCompare(a.name))
          .map((entry) => ({ name: entry.name, path: entry.path })),
      )
      setBackupHistoryPage(0)
    } catch (err) {
      // backups/auto 尚不存在或无权限（首次使用）→ 空列表，不打扰用户
      void err
      if (!mountedRef.current || gen !== projectGenRef.current) return
      setBackupHistory([])
    }
  }, [projectPath])

  // 进度事件订阅（backup-progress 契约；canon_export.rs 复用该通道，operation 字段区分）。
  // 仅 Tauri 运行时注册——浏览器预览与单测环境安全降级为不订阅。
  useEffect(() => {
    if (!isTauri()) return
    let disposed = false
    let unlistenBackup: UnlistenFn | undefined
    void listen<BackupProgressPayload>("backup-progress", (event) => {
      if (!disposed) setProgress(event.payload)
    }).then((un) => {
      if (disposed) {
        un()
        return
      }
      unlistenBackup = un
    }).catch((err) => {
      console.warn("[BackupExportView] listen backup-progress failed:", toErrorMessage(err))
    })
    return () => {
      disposed = true
      unlistenBackup?.()
    }
  }, [])

  // 进入空闲后清空进度，避免残留上一次操作的进度条。
  useEffect(() => {
    if (isBusy === null) setProgress(null)
  }, [isBusy])

  // 项目打开/切换时刷新历史备份列表与备份范围盘点（操作完成后由各 handler 再显式刷新一次）。
  useEffect(() => {
    void refreshBackupHistory()
    void refreshScopeInventory()
  }, [refreshBackupHistory, refreshScopeInventory])

  async function handleExport() {
    /* v8 ignore next -- 无项目时按钮 disabled，守卫不可达 */
    if (!projectPath) return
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
        setExportResult({
          success: false,
          warnings: [],
          fileCount: 0,
          totalSize: 0,
          checksumSha256: null,
          sidecarPath: null,
          error: tOr("novel.backupExport.cancelled", "已取消"),
        })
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
      setExportResult({
        success: false,
        warnings: [],
        fileCount: 0,
        totalSize: 0,
        checksumSha256: null,
        sidecarPath: null,
        error: String(err),
      })
    } finally {
      if (!isStale()) {
        setIsBusy(null)
        void refreshBackupHistory()
      }
    }
  }

  function emptyFailedRestore(error: string, warnings: string[] = []): CanonRestoreResult {
    return {
      success: false,
      restoredStatus: false,
      restoredDrafts: false,
      restoredCanonLancedb: false,
      restoredFiles: 0,
      checksumVerified: null,
      autoBackupPath: null,
      warnings,
      error,
    }
  }

  function formatVerifyComponents(counts?: CanonBackupComponentCounts): string {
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

  async function runVerifiedRestore(zipPath: string, gen: number, suffixLabel?: string) {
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
            components: formatVerifyComponents(verified.componentCounts),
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

  async function handleRestore() {
    /* v8 ignore next -- 无项目时按钮 disabled，守卫不可达 */
    if (!projectPath) return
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
      await runVerifiedRestore(zipPath, gen)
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

  /**
   * 历史版本一键恢复：跳过 open 对话框，经 canon_verify_export 预检并确认后用历史列表条目路径恢复。
   */
  async function handleRestoreFromHistory(entry: BackupHistoryEntry) {
    /* v8 ignore next -- 无项目时按钮 disabled，守卫不可达 */
    if (!projectPath) return
    const gen = projectGenRef.current
    const isStale = () => !mountedRef.current || gen !== projectGenRef.current
    setIsBusy("restore")
    setRestoreResult(null)
    try {
      await runVerifiedRestore(entry.path, gen, entry.name)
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

  /** ①-1：恢复前预检备份包完整性（canon_verify_export，只校验不落盘）。 */
  async function handleVerify() {
    /* v8 ignore next -- 无项目时按钮 disabled，守卫不可达 */
    if (!projectPath) return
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
        setVerifyResult({
          success: false,
          containerChecksumMatches: null,
          computedChecksum: null,
          manifestFound: false,
          fileCount: 0,
          contentDigestVerified: false,
          warnings: [],
          error: tOr("novel.backupExport.cancelled", "已取消"),
        })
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
      setVerifyResult({
        success: false,
        containerChecksumMatches: null,
        computedChecksum: null,
        manifestFound: false,
        fileCount: 0,
        contentDigestVerified: false,
        warnings: [],
        error: String(err),
      })
    } finally {
      if (!isStale()) setIsBusy(null)
    }
  }

  /** ③-3：取消进行中的导出（绑定 lib/backup/export.ts 既有 cancelBackup 传输）。 */
  async function handleCancel() {
    /* v8 ignore next -- 台账 backup-export-view.tsx L491：handleCancel 的唯一调用点是取消按钮，该按钮 disabled={isCancelling}（L595），isCancelling 为真时点击不触发，守卫是第二道防线 */
    if (isCancelling) return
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

  async function handleAutoBackup() {
    /* v8 ignore next -- 无项目时按钮 disabled，守卫不可达 */
    if (!projectPath) return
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

  return (
    // 本视图是 ContentArea 的直接子节点（外层只有 h-full，再外层是 overflow-hidden），
    // 自身必须持滚动：内容（口令卡 + 进度 + 5 张操作卡 + 云端备份 + 快照时间线）
    // 实测 1962px > 720px 视口，缺 overflow-y-auto 时整块被裁剪且鼠标滚轮会去滚
    // document（落到外壳泄露出来的 200px 上），用户观感『不能滚动』。
    <div className="h-full space-y-6 overflow-y-auto p-6" data-testid="backup-export-view">
      {/* Header：明确与全局导出区分 */}
      <div>
        <h2 className="text-xl font-semibold">
          {tOr("novel.backupExport.title", "项目备份与恢复")}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {tOr(
            "novel.backupExport.description",
            "当前项目的独立完整备份包：包含正文、大纲、设定、历史快照、草稿箱、写作状态、事实库与书魂文档，zip + SHA-256 校验和。全局配置备份请到 设置 → 数据管理。",
          )}
        </p>
      </div>

      {/* 可选本地口令 */}
      <div className="rounded-lg border p-4 space-y-2">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 shrink-0 text-primary" />
          <Label htmlFor="backup-passphrase" className="font-medium">
            {tOr("novel.backupExport.passphraseLabel", "本地口令（可选）")}
          </Label>
        </div>
        <Input
          id="backup-passphrase"
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder={tOr("novel.backupExport.passphrasePlaceholder", "留空则不加密；仅用于本次操作")}
          disabled={isBusy !== null}
        />
        <p className="text-xs text-muted-foreground">
          {tOr(
            "novel.backupExport.passphraseNote",
            "AES-256 本地加密，不连接云端；口令不会保存，丢失后备份将无法恢复。",
          )}
        </p>
      </div>

      {/* 操作进度（backup-progress 通道）+ busy 期间常驻取消按钮 */}
      {isBusy !== null && (
        <div className="rounded-lg border p-4 space-y-2" data-testid="backup-progress-area">
          <div className="flex items-center justify-between gap-2 text-sm min-w-0">
            <span className="truncate text-muted-foreground min-w-0">
              {progress?.stage || progress?.message || tOr("novel.backupExport.progressWorking", "处理中...")}
            </span>
            {progress && progress.total > 0 ? (
              <span className="shrink-0 font-mono text-xs">
                {progress.current}/{progress.total} (
                {Math.min(100, Math.round(((progress.current || 0) / progress.total) * 100))}%)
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
              <div
                className="h-full bg-primary transition-all"
                style={{ width: `${Math.min(100, Math.round(((progress.current || 0) / progress.total) * 100))}%` }}
              />
            </div>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            data-testid="backup-cancel-button"
            onClick={() => void handleCancel()}
            disabled={isCancelling}
          >
            {isCancelling
              ? tOr("novel.backupExport.cancelling", "取消中...")
              : tOr("novel.backupExport.cancelButton", "取消")}
          </Button>
        </div>
      )}

      {/* 导出卡片 */}
      <div className="rounded-lg border p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Download className="h-5 w-5 shrink-0 text-primary" />
          <h3 className="font-medium">{tOr("novel.backupExport.exportTitle", "导出项目备份包")}</h3>
        </div>
        {projectPath ? (
          <div
            className="rounded-md border bg-muted/20 p-3 space-y-2 text-xs"
            data-testid="backup-scope-inventory"
          >
            <p className="font-medium text-foreground">
              {tOr("novel.backupExport.scopeTitle", "本次备份包含的项目内容")}
            </p>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4 text-muted-foreground">
              {(
                [
                  ["chapters", tOr("novel.backupExport.scopeChapters", "正文与章节"), scopeInventory?.chapters ?? 0],
                  ["outlines", tOr("novel.backupExport.scopeOutlines", "大纲文件"), scopeInventory?.outlines ?? 0],
                  ["settings", tOr("novel.backupExport.scopeSettings", "设定与词条"), scopeInventory?.settings ?? 0],
                  ["snapshots", tOr("novel.backupExport.scopeSnapshots", "历史快照"), scopeInventory?.snapshots ?? 0],
                  ["qmDrafts", tOr("novel.backupExport.scopeQmDrafts", "待采纳草稿箱"), scopeInventory?.qmDrafts ?? 0],
                  ["status", tOr("novel.backupExport.scopeStatus", "会话状态"), scopeInventory?.status ?? 0],
                  ["canonLancedb", tOr("novel.backupExport.scopeCanonLancedb", "事实库 (Canon)"), scopeInventory?.canonLancedb ?? 0],
                  ["rootDocs", tOr("novel.backupExport.scopeRootDocs", "书魂与规范文档"), scopeInventory?.rootDocs ?? 0],
                ] as const
              ).map(([key, label, count]) => (
                <div key={key} className="flex items-center justify-between gap-2" data-testid={`backup-scope-${key}`}>
                  <span className="truncate">{label}</span>
                  <span className="shrink-0 font-mono text-foreground">{count}</span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        <Button onClick={() => void handleExport()} disabled={!projectPath || isBusy !== null}>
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
                    {formatSize(exportResult.totalSize)}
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
            <Warnings items={exportResult.warnings} />
          </div>
        )}
      </div>

      {/* 校验卡片（①-1：canon_verify_export 预检备份包完整性） */}
      <div className="rounded-lg border p-4 space-y-3">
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
        <Button
          onClick={() => void handleVerify()}
          disabled={!projectPath || isBusy !== null}
          variant="outline"
        >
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
                      {formatVerifyComponents(verifyResult.componentCounts)}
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
            <Warnings items={verifyResult.warnings} />
          </div>
        )}
      </div>

      {/* 恢复卡片 */}
      <div className="rounded-lg border p-4 space-y-3">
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
        <Button
          onClick={() => void handleRestore()}
          disabled={!projectPath || isBusy !== null}
          variant="outline"
        >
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
                      ...((restoreResult.formatVersion && restoreResult.formatVersion >= 2) ||
                      restoreResult.restoredWiki !== undefined ||
                      restoreResult.restoredSnapshots !== undefined ||
                      restoreResult.restoredQmDrafts !== undefined ||
                      restoreResult.restoredRootDocs !== undefined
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
            <Warnings items={restoreResult.warnings} />
          </div>
        )}
      </div>

      {/* 自动备份卡片（supersede / 迁移前保护） */}
      <div className="rounded-lg border p-4 space-y-3">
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
        <Button onClick={() => void handleAutoBackup()} disabled={!projectPath || isBusy !== null} variant="outline">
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
            <Warnings items={autoResult.warnings} />
          </div>
        )}
      </div>

      {/* 历史备份列表（backups/auto/ 下 zip；操作完成后自动刷新） */}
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
            {tOr(
              "novel.backupExport.historyEmpty",
              "暂无历史备份；执行恢复或自动备份后此处会自动刷新。",
            )}
          </p>
        ) : (
          <>
            <ul className="space-y-1">
            {visibleBackupHistory.map((entry) => (
              <li key={entry.path} className="flex items-center gap-2 text-xs text-muted-foreground min-w-0">
                <FileSearch className="h-3 w-3 shrink-0" />
                <span className="truncate select-all min-w-0">{entry.name}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isBusy !== null}
                  data-testid={`restore-history-${entry.name}`}
                  aria-label={`${tOr("novel.backupExport.restoreHistoryAria", "恢复此版：")}${entry.name}`}
                  onClick={() => void handleRestoreFromHistory(entry)}
                  className="ml-auto shrink-0"
                >
                  {tOr("novel.backupExport.restoreHistory", "恢复此版")}
                </Button>
              </li>
            ))}
          </ul>
          <Pagination
            page={backupHistoryPage + 1}
            pageCount={backupHistoryPageCount}
            total={backupHistory.length}
            onPrev={() => setBackupHistoryPage((p) => Math.max(0, p - 1))}
            onNext={() => setBackupHistoryPage((p) => Math.min(backupHistoryPageCount - 1, p + 1))}
          />
          </>
        )}
      </div>

      {/* 云端备份（F-004）：本机标识 + CloudBackupPanel */}
      <div className="space-y-3 rounded-lg border p-4" data-testid="cloud-backup-section">
        <div className="space-y-1">
          <Label htmlFor="backup-device-id">
            {tOr("novel.backupExport.deviceIdLabel", "本机标识（冲突副本命名用）")}
          </Label>
          <Input
            id="backup-device-id"
            value={deviceId}
            onChange={(e) => setDeviceIdState(setDeviceId(e.target.value))}
            placeholder="dev-..."
            disabled={isBusy !== null}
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

      {/* 快照时间机器（F-002/F-003）：只读回看与前后对照，恢复是原子写且要确认令牌 */}
      {projectPath ? (
        <div className="rounded-lg border" data-testid="snapshot-timeline-section">
          <SnapshotTimeline projectPath={projectPath} />
        </div>
      ) : null}
    </div>
  )
}
