// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 编辑器 5s 热稿崩溃恢复客户端与云盘冲突副本只读嗅探封装（#175）。
 *
 * 硬边界：
 * - 零静态导入 `src/lib/novel/canon/**`（守住 canon bundle 预算）；
 * - 所有 IPC 走强类型 `invokeTyped`；
 * - 仅操作 `.novel/.crash-recovery/*.tmp`，绝不静默覆盖正式章节或 `.novel/*.json`；
 * - 云盘冲突副本仅只读扫描告警，严禁自动删除。
 */

import {
  invokeTyped,
  type CloudConflictCopy,
  type CloudConflictScanResult,
  type CrashRecoveryClearResult,
  type CrashRecoveryEntry,
  type CrashRecoveryListResult,
  type CrashRecoveryWriteResult,
  type WorkspaceLockNotice,
} from "@/lib/tauri-ipc-contracts.generated"

export type {
  CloudConflictCopy,
  CloudConflictScanResult,
  CrashRecoveryClearResult,
  CrashRecoveryEntry,
  CrashRecoveryListResult,
  CrashRecoveryWriteResult,
  WorkspaceLockNotice,
}

const DEFAULT_CRASH_RECOVERY_DEBOUNCE_MS = 5_000
const DEFAULT_CRASH_RECOVERY_MAX_WAIT_MS = 5_000

export interface CrashRecoveryWriteInput {
  readonly projectPath: string
  readonly targetRelPath: string
  readonly content: string
  readonly baseMtimeMs?: number | null
}

export interface CrashRecoveryScheduleOptions {
  readonly debounceMs?: number
  readonly maxWaitMs?: number
  readonly onWritten?: (result: CrashRecoveryWriteResult) => void
  readonly onError?: (error: unknown) => void
}

export interface CrashRecoverySchedulerHandle {
  readonly cancel: () => void
  readonly flush: () => Promise<CrashRecoveryWriteResult | null>
}

export interface PendingCrashRecoveryReport {
  readonly entries: readonly CrashRecoveryEntry[]
  readonly workspaceLock: WorkspaceLockNotice
}

export interface ClearCrashRecoveryTarget {
  readonly targetRelPath?: string
  readonly entryId?: string
}

interface PendingTimerEntry {
  timer: ReturnType<typeof setTimeout>
  firstScheduledAt: number
  input: CrashRecoveryWriteInput
  onWritten?: (result: CrashRecoveryWriteResult) => void
  onError?: (error: unknown) => void
}

const pendingRecoveryTimers = new Map<string, PendingTimerEntry>()

function normalizeRelKey(relPath: string): string {
  return relPath.trim().replace(/\\/g, "/")
}

function buildThrottleKey(projectPath: string, targetRelPath: string): string {
  return `${projectPath.trim().replace(/\\/g, "/")}::${normalizeRelKey(targetRelPath)}`
}

function clearPendingTimerByKey(key: string): void {
  const existing = pendingRecoveryTimers.get(key)
  if (!existing) return
  clearTimeout(existing.timer)
  pendingRecoveryTimers.delete(key)
}

function clearPendingTimersForProject(projectPath: string, targetRelPath?: string): void {
  if (targetRelPath) {
    clearPendingTimerByKey(buildThrottleKey(projectPath, targetRelPath))
    return
  }
  const prefix = `${projectPath.trim().replace(/\\/g, "/")}::`
  for (const key of [...pendingRecoveryTimers.keys()]) {
    if (key.startsWith(prefix)) {
      clearPendingTimerByKey(key)
    }
  }
}

async function executeCrashRecoveryWrite(
  input: CrashRecoveryWriteInput,
): Promise<CrashRecoveryWriteResult> {
  return invokeTyped("crash_recovery_write", {
    projectPath: input.projectPath,
    targetRelPath: normalizeRelKey(input.targetRelPath),
    content: input.content,
    baseMtimeMs: input.baseMtimeMs ?? null,
  })
}

/**
 * 5s 节流/防抖写入热稿临时快照至 `.novel/.crash-recovery/<hash>.tmp`。
 * 同一项目同一章节在防抖窗口内多次输入只触发最后一次原子写盘，同时通过 `maxWaitMs`（默认 5000ms）
 * 节流保底，确保连续输入不停顿时每 5s 至少原子落盘一次。
 */
export function scheduleCrashRecoveryWrite(
  input: CrashRecoveryWriteInput,
  options?: CrashRecoveryScheduleOptions,
): CrashRecoverySchedulerHandle {
  const key = buildThrottleKey(input.projectPath, input.targetRelPath)
  const delayMs = Math.max(0, options?.debounceMs ?? DEFAULT_CRASH_RECOVERY_DEBOUNCE_MS)
  const maxWaitMs = Math.max(0, options?.maxWaitMs ?? DEFAULT_CRASH_RECOVERY_MAX_WAIT_MS)
  const now = Date.now()
  const existing = pendingRecoveryTimers.get(key)
  const firstScheduledAt = existing ? existing.firstScheduledAt : now
  if (existing) {
    clearTimeout(existing.timer)
  }

  const remainingMaxWait = Math.max(0, maxWaitMs - Math.max(0, now - firstScheduledAt))
  const effectiveDelay = Math.min(delayMs, remainingMaxWait)

  const runWrite = async (): Promise<CrashRecoveryWriteResult | null> => {
    const active = pendingRecoveryTimers.get(key)
    if (!active) return null
    clearTimeout(active.timer)
    pendingRecoveryTimers.delete(key)
    try {
      const result = await executeCrashRecoveryWrite(active.input)
      active.onWritten?.(result)
      return result
    } catch (err) {
      console.warn("[editor-crash-recovery] failed to persist crash recovery snapshot:", err)
      active.onError?.(err)
      return null
    }
  }

  const timer = setTimeout(() => {
    void runWrite()
  }, effectiveDelay)

  pendingRecoveryTimers.set(key, {
    timer,
    firstScheduledAt,
    input,
    onWritten: options?.onWritten,
    onError: options?.onError,
  })

  return {
    cancel: () => clearPendingTimerByKey(key),
    flush: () => runWrite(),
  }
}

/**
 * 启动/切项目时扫描待恢复热稿日志与非阻塞 OS 工作区锁状态。
 * 仅返回确实比磁盘更新且正文内容存在差异的条目；非阻塞锁告警始终原样透出。
 */
export async function loadPendingCrashRecoveries(
  projectPath: string,
): Promise<PendingCrashRecoveryReport> {
  const raw = await invokeTyped("crash_recovery_list", { projectPath })
  const pendingEntries = raw.entries.filter(
    (entry) => entry.isNewerThanDisk && entry.diskContent !== entry.content,
  )
  return {
    entries: pendingEntries,
    workspaceLock: raw.workspaceLock,
  }
}

/**
 * 清理指定章节、指定 `entryId` 或整项目的 `.novel/.crash-recovery/*.tmp` 恢复日志，
 * 并同步取消未触发的 5s 节流定时器，防止清理后被延迟回调重写。
 */
export async function clearCrashRecovery(
  projectPath: string,
  target?: ClearCrashRecoveryTarget,
): Promise<CrashRecoveryClearResult> {
  clearPendingTimersForProject(projectPath, target?.targetRelPath)
  return invokeTyped("crash_recovery_clear", {
    projectPath,
    targetRelPath: target?.targetRelPath ? normalizeRelKey(target.targetRelPath) : null,
    entryId: target?.entryId ?? null,
  })
}

/**
 * 纯只读嗅探项目目录下的云盘冲突副本（OneDrive / Dropbox / iCloud / Syncthing / 中文云盘）。
 * 严禁删除或修改任何文件。
 */
export async function scanCloudConflictCopies(
  projectPath: string,
): Promise<CloudConflictScanResult> {
  return invokeTyped("scan_cloud_conflict_copies", { projectPath })
}
