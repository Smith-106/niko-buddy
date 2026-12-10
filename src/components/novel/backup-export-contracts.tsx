// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { safeUnlisten } from "@/lib/safe-unlisten"
import { listDirectory } from "@/commands/fs"
import { inventoryProjectBackupScope } from "@/lib/backup/export"
import type { BackupProgressPayload, ProjectBackupScopeInventory } from "@/lib/backup/types"
import { getDeviceId } from "@/lib/device-id"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"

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

export interface CanonExportProgressPayload {
  stage: string
  current: number
  total: number
  message?: string
}

export interface BackupHistoryEntry {
  name: string
  path: string
}

export type BackupBusyMode = "export" | "restore" | "verify" | "auto" | null
export type BackupTranslateFn = (
  key: string,
  defaultValue: string,
  params?: Record<string, string | number>,
) => string

export function formatBackupSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export function BackupWarnings({ items }: { items: string[] }) {
  if (items.length === 0) return null
  return (
    <div className="text-warning-foreground text-xs space-y-1">
      {items.map((w, i) => (
        <p key={`warning-${w.slice(0, 32)}-${i}`}>⚠ {w}</p>
      ))}
    </div>
  )
}

export function emptyFailedExport(error: string): CanonExportResult {
  return {
    success: false,
    warnings: [],
    fileCount: 0,
    totalSize: 0,
    checksumSha256: null,
    sidecarPath: null,
    error,
  }
}

export function emptyFailedRestore(error: string, warnings: string[] = []): CanonRestoreResult {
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

export function emptyFailedVerify(error: string): CanonVerifyResult {
  return {
    success: false,
    containerChecksumMatches: null,
    computedChecksum: null,
    manifestFound: false,
    fileCount: 0,
    contentDigestVerified: false,
    warnings: [],
    error,
  }
}

function useBackupProgressSubscription(
  isBusy: BackupBusyMode,
  setProgress: Dispatch<SetStateAction<CanonExportProgressPayload | BackupProgressPayload | null>>,
) {
  useEffect(() => {
    if (!isTauri()) return
    let disposed = false
    let unlistenBackup: UnlistenFn | undefined
    void listen<BackupProgressPayload>("backup-progress", (event) => {
      if (!disposed) setProgress(event.payload)
    }).then((un) => {
      if (disposed) {
        safeUnlisten(un)
        return
      }
      unlistenBackup = un
    }).catch((err) => {
      console.warn("[BackupExportView] listen backup-progress failed:", toErrorMessage(err))
    })
    return () => {
      disposed = true
      safeUnlisten(unlistenBackup)
    }
  }, [setProgress])

  useEffect(() => {
    if (isBusy === null) setProgress(null)
  }, [isBusy, setProgress])
}

export function useBackupExportLifecycle(projectPath: string) {
  const [passphrase, setPassphrase] = useState("")
  const [deviceId, setDeviceIdState] = useState(() => getDeviceId())
  const [isBusy, setIsBusy] = useState<BackupBusyMode>(null)
  const [exportResult, setExportResult] = useState<CanonExportResult | null>(null)
  const [restoreResult, setRestoreResult] = useState<CanonRestoreResult | null>(null)
  const [verifyResult, setVerifyResult] = useState<CanonVerifyResult | null>(null)
  const [autoResult, setAutoResult] = useState<CanonAutoBackupResult | null>(null)
  const [progress, setProgress] = useState<CanonExportProgressPayload | BackupProgressPayload | null>(null)
  const [isCancelling, setIsCancelling] = useState(false)
  const [backupHistory, setBackupHistory] = useState<BackupHistoryEntry[]>([])
  const [backupHistoryPage, setBackupHistoryPage] = useState(0)
  const [scopeInventory, setScopeInventory] = useState<ProjectBackupScopeInventory | null>(null)
  const mountedRef = useRef(true)
  const projectGenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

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
      logger.warn("BackupExport", "Failed to read auto-backup history; falling back to empty list", { error: toErrorMessage(err) })
      if (!mountedRef.current || gen !== projectGenRef.current) return
      setBackupHistory([])
    }
  }, [projectPath])

  useBackupProgressSubscription(isBusy, setProgress)

  useEffect(() => {
    void refreshBackupHistory()
    void refreshScopeInventory()
  }, [refreshBackupHistory, refreshScopeInventory])

  return {
    passphrase,
    setPassphrase,
    deviceId,
    setDeviceIdState,
    isBusy,
    setIsBusy,
    exportResult,
    setExportResult,
    restoreResult,
    setRestoreResult,
    verifyResult,
    setVerifyResult,
    autoResult,
    setAutoResult,
    progress,
    setProgress,
    isCancelling,
    setIsCancelling,
    backupHistory,
    backupHistoryPage,
    setBackupHistoryPage,
    scopeInventory,
    mountedRef,
    projectGenRef,
    refreshScopeInventory,
    refreshBackupHistory,
  }
}
