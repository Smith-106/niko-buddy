// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * crash-recovery-banner.tsx — #175 崩溃热稿恢复（Myers Diff 显式确认）、
 * 非阻塞 OS 工作区锁提示与云盘冲突副本只读隔离告警横幅。
 *
 * 硬边界：
 * - 独立 React.lazy chunk，零静态导入 `src/lib/novel/canon/**`；
 * - Draft-first：绝不自动覆写正式文件或编辑器缓冲，恢复必须由用户显式点击确认；
 * - 非阻塞工作区锁降级：另一实例持有锁时仅展示温和提醒，绝不阻止编辑；
 * - 云盘冲突副本仅展示只读隔离路径告警，严禁自动删除。
 */

import { useCallback, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import {
  AlertTriangle,
  Check,
  CloudOff,
  FileDiff,
  Lock,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react"
import { computeMyersDiff } from "@/lib/myers-diff"
import {
  clearCrashRecovery,
  loadPendingCrashRecoveries,
  scanCloudConflictCopies,
  type CloudConflictCopy,
  type CrashRecoveryEntry,
  type WorkspaceLockNotice,
} from "@/lib/editor-crash-recovery"

interface DiffLine {
  readonly kind: "same" | "remove" | "add"
  readonly text: string
}

const DIFF_CONTEXT_LINES = 2

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  onedrive: "OneDrive",
  dropbox: "Dropbox",
  icloud: "iCloud Drive",
  syncthing: "Syncthing",
  generic: "云同步冲突",
}

function buildLineDiff(diskContent: string, recoveredContent: string): DiffLine[] {
  const diskNorm = diskContent.replace(/\r\n/g, "\n")
  const recoveredNorm = recoveredContent.replace(/\r\n/g, "\n")
  if (diskNorm === recoveredNorm) return []

  const changes = computeMyersDiff(diskNorm, recoveredNorm)
  const out: DiffLine[] = []
  for (let idx = 0; idx < changes.length; idx += 1) {
    const change = changes[idx]!
    const kind: DiffLine["kind"] =
      change.type === "delete" ? "remove" : change.type === "insert" ? "add" : "same"
    let lines = change.text.split("\n")
    if (kind === "same") {
      if (idx === 0) lines = lines.slice(-DIFF_CONTEXT_LINES)
      else if (idx === changes.length - 1) lines = lines.slice(0, DIFF_CONTEXT_LINES)
    }
    for (const text of lines) {
      out.push({ kind, text })
    }
  }
  return out
}

function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-"
  try {
    return new Date(ms).toLocaleString()
  } catch (err) {
    console.warn("[crash-recovery-banner] failed to format timestamp:", err)
    return String(ms)
  }
}

export interface CrashRecoveryBannerProps {
  readonly projectPath?: string
  readonly entries: readonly CrashRecoveryEntry[]
  readonly conflicts?: readonly CloudConflictCopy[]
  readonly workspaceLock?: WorkspaceLockNotice | null
  readonly busy?: boolean
  readonly onConfirmRestore: (entry: CrashRecoveryEntry) => void | Promise<void>
  readonly onDiscardEntry?: (entry: CrashRecoveryEntry) => void | Promise<void>
  readonly onEntriesReloaded?: (entries: readonly CrashRecoveryEntry[]) => void
  readonly onConflictsReloaded?: (conflicts: readonly CloudConflictCopy[]) => void
}

function WorkspaceLockAlert({
  notice,
  onDismiss,
  t,
}: {
  readonly notice: WorkspaceLockNotice
  readonly onDismiss: () => void
  readonly t: TFunction
}) {
  return (
    <div
      role="status"
      data-testid="workspace-lock-warning-banner"
      className="flex flex-wrap items-start justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
        <div className="min-w-0">
          <div className="font-semibold">
            {t("editor.crashRecovery.workspaceLockTitle", {
              defaultValue: "工作区多实例非阻塞提醒",
            })}
          </div>
          <p className="mt-0.5 text-[0.6875rem] text-muted-foreground">
            {notice.warning ??
              t("editor.crashRecovery.workspaceLockFallback", {
                defaultValue:
                  "另一实例可能正在编辑此工作区，当前以非阻塞模式继续编辑，请避免双端同时修改同一章节。",
              })}
          </p>
        </div>
      </div>
      <button
        type="button"
        data-testid="workspace-lock-dismiss"
        onClick={onDismiss}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[0.6875rem] text-foreground hover:bg-accent"
      >
        <X className="h-3 w-3" aria-hidden="true" />
        {t("editor.crashRecovery.dismissNotice", { defaultValue: "已知晓" })}
      </button>
    </div>
  )
}

function CrashRecoveryDiffPanel({
  entry,
  t,
}: {
  readonly entry: CrashRecoveryEntry
  readonly t: TFunction
}) {
  const diffLines = useMemo(
    () => buildLineDiff(entry.diskContent ?? "", entry.content),
    [entry.content, entry.diskContent],
  )
  const hasChanges = useMemo(
    () => diffLines.some((line) => line.kind !== "same"),
    [diffLines],
  )

  return (
    <div
      data-testid="crash-recovery-diff-panel"
      className="mt-2 overflow-hidden rounded-md border border-border bg-background text-foreground"
    >
      <div className="flex flex-wrap items-center gap-3 border-b border-border bg-muted/40 px-2.5 py-1 text-[0.6875rem] text-muted-foreground">
        <span className="text-destructive">
          {t("editor.crashRecovery.diffLegendDisk", { defaultValue: "- 当前磁盘内容" })}
        </span>
        <span className="text-emerald-700 dark:text-emerald-400">
          {t("editor.crashRecovery.diffLegendRecovered", { defaultValue: "+ 崩溃前热稿快照" })}
        </span>
        <span className="ml-auto font-mono">
          {entry.targetRelPath}
        </span>
      </div>
      {!hasChanges ? (
        <div className="px-3 py-2 text-[0.6875rem] text-muted-foreground">
          {t("editor.crashRecovery.diffIdentical", {
            defaultValue: "恢复日志与磁盘内容行级一致。",
          })}
        </div>
      ) : (
        <pre className="max-h-56 overflow-auto p-2 font-mono text-[0.6875rem] leading-5">
          {diffLines.map((line, index) => (
            <div
              key={`${line.kind}-${index}`}
              className={
                line.kind === "remove"
                  ? "bg-destructive/15 px-1.5 text-destructive"
                  : line.kind === "add"
                    ? "bg-emerald-500/15 px-1.5 text-emerald-700 dark:text-emerald-400"
                    : "px-1.5 text-muted-foreground"
              }
            >
              <span className="mr-2 select-none font-bold">
                {line.kind === "remove" ? "-" : line.kind === "add" ? "+" : " "}
              </span>
              <span>{line.text || "\u00A0"}</span>
            </div>
          ))}
        </pre>
      )}
    </div>
  )
}

function CloudConflictAlert({
  conflicts,
  rescanning,
  canRescan,
  onRescan,
  t,
}: {
  readonly conflicts: readonly CloudConflictCopy[]
  readonly rescanning: boolean
  readonly canRescan: boolean
  readonly onRescan: () => void
  readonly t: TFunction
}) {
  return (
    <div
      role="alert"
      data-testid="cloud-conflict-readonly-banner"
      className="border-b border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <CloudOff className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold">
              {t("editor.crashRecovery.cloudConflictTitle", {
                defaultValue: "检测到 {{count}} 个云盘同步冲突副本（只读告警，未自动删除）",
                count: conflicts.length,
              })}
            </div>
            <p className="mt-0.5 text-[0.6875rem] text-muted-foreground">
              {t("editor.crashRecovery.cloudConflictHint", {
                defaultValue:
                  "请先在本地文件夹中人工对比以下隔离副本与原文件，确认无误后再手动清理；应用绝不会自动删除任何冲突文件。",
              })}
            </p>
          </div>
        </div>
        {canRescan ? (
          <button
            type="button"
            data-testid="cloud-conflict-rescan"
            disabled={rescanning}
            onClick={onRescan}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[0.6875rem] text-foreground hover:bg-accent disabled:opacity-50"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            {t("editor.crashRecovery.rescanConflicts", { defaultValue: "重新只读扫描" })}
          </button>
        ) : null}
      </div>

      <ul
        data-testid="cloud-conflict-list"
        className="mt-2 max-h-36 space-y-1 overflow-auto rounded-md border border-border bg-background p-2 font-mono text-[0.6875rem]"
      >
        {conflicts.map((item) => (
          <li
            key={item.relPath}
            data-testid="cloud-conflict-item"
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <span className="min-w-0 truncate text-foreground">{item.relPath}</span>
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
              {PROVIDER_LABELS[item.provider] ?? item.provider}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function CrashRecoveryEntriesCard({
  entries,
  activeEntry,
  showDiff,
  actionDisabled,
  onSelectEntry,
  onToggleDiff,
  onConfirmRestore,
  onDiscard,
  t,
}: {
  readonly entries: readonly CrashRecoveryEntry[]
  readonly activeEntry: CrashRecoveryEntry
  readonly showDiff: boolean
  readonly actionDisabled: boolean
  readonly onSelectEntry: (entryId: string) => void
  readonly onToggleDiff: () => void
  readonly onConfirmRestore: () => void
  readonly onDiscard: () => void
  readonly t: TFunction
}) {
  return (
    <div
      role="alert"
      data-testid="crash-recovery-banner"
      className="border-b border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="font-semibold">
              {t("editor.crashRecovery.title", {
                defaultValue: "检测到 {{count}} 份未落盘热稿崩溃恢复日志",
                count: entries.length,
              })}
            </div>
            <p className="mt-0.5 text-[0.6875rem] text-muted-foreground">
              {t("editor.crashRecovery.description", {
                defaultValue:
                  "快照记录于 {{time}}。请先核对下方差异，仅在您点击确认后才会恢复到编辑器缓冲（不会静默覆盖正式章节）。",
                time: formatTimestamp(activeEntry.updatedAtMs),
              })}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="crash-recovery-confirm-restore"
            disabled={actionDisabled}
            onClick={onConfirmRestore}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Check className="h-3 w-3" aria-hidden="true" />
            {t("editor.crashRecovery.confirmRestore", {
              defaultValue: "确认恢复到编辑器缓冲",
            })}
          </button>
          <button
            type="button"
            data-testid="crash-recovery-discard"
            disabled={actionDisabled}
            onClick={onDiscard}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
            {t("editor.crashRecovery.discard", { defaultValue: "丢弃此日志" })}
          </button>
          <button
            type="button"
            data-testid="crash-recovery-toggle-diff"
            aria-expanded={showDiff}
            onClick={onToggleDiff}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent"
          >
            <FileDiff className="h-3 w-3" aria-hidden="true" />
            {showDiff
              ? t("editor.crashRecovery.hideDiff", { defaultValue: "收起差异" })
              : t("editor.crashRecovery.showDiff", { defaultValue: "查看差异" })}
          </button>
        </div>
      </div>

      {entries.length > 1 ? (
        <div className="mt-2 flex flex-wrap gap-1.5" data-testid="crash-recovery-entry-tabs">
          {entries.map((item) => {
            const isSelected = item.entryId === activeEntry.entryId
            return (
              <button
                key={item.entryId}
                type="button"
                onClick={() => onSelectEntry(item.entryId)}
                className={
                  isSelected
                    ? "rounded border border-primary bg-primary/10 px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-foreground"
                    : "rounded border border-border bg-background px-2 py-0.5 font-mono text-[0.6875rem] text-muted-foreground hover:bg-accent"
                }
              >
                {item.targetRelPath}
              </button>
            )
          })}
        </div>
      ) : null}

      {showDiff ? <CrashRecoveryDiffPanel entry={activeEntry} t={t} /> : null}
    </div>
  )
}

export function CrashRecoveryBanner({
  projectPath,
  entries,
  conflicts = [],
  workspaceLock = null,
  busy = false,
  onConfirmRestore,
  onDiscardEntry,
  onEntriesReloaded,
  onConflictsReloaded,
}: CrashRecoveryBannerProps) {
  const { t } = useTranslation()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [showDiff, setShowDiff] = useState(true)
  const [lockDismissed, setLockDismissed] = useState(false)
  const [internalBusy, setInternalBusy] = useState(false)
  const [rescanning, setRescanning] = useState(false)

  const activeEntry = useMemo(() => {
    if (entries.length === 0) return null
    return entries.find((item) => item.entryId === selectedId) ?? entries[0] ?? null
  }, [entries, selectedId])

  const showLockWarning = Boolean(workspaceLock && !workspaceLock.acquired && !lockDismissed)
  const actionDisabled = busy || internalBusy

  const handleConfirmRestore = useCallback(async () => {
    if (!activeEntry) return
    setInternalBusy(true)
    try {
      await onConfirmRestore(activeEntry)
    } catch (err) {
      console.warn("[crash-recovery-banner] confirm restore callback failed:", err)
    } finally {
      setInternalBusy(false)
    }
  }, [activeEntry, onConfirmRestore])

  const handleDiscard = useCallback(async () => {
    if (!activeEntry) return
    setInternalBusy(true)
    try {
      if (onDiscardEntry) {
        await onDiscardEntry(activeEntry)
      } else if (projectPath) {
        await clearCrashRecovery(projectPath, { entryId: activeEntry.entryId })
        if (onEntriesReloaded) {
          const refreshed = await loadPendingCrashRecoveries(projectPath)
          onEntriesReloaded(refreshed.entries)
        }
      }
    } catch (err) {
      console.warn("[crash-recovery-banner] discard crash recovery entry failed:", err)
    } finally {
      setInternalBusy(false)
    }
  }, [activeEntry, onDiscardEntry, onEntriesReloaded, projectPath])

  const handleRescanConflicts = useCallback(async () => {
    if (!projectPath) return
    setRescanning(true)
    try {
      const scan = await scanCloudConflictCopies(projectPath)
      onConflictsReloaded?.(scan.conflicts)
    } catch (err) {
      console.warn("[crash-recovery-banner] cloud conflict rescan failed:", err)
    } finally {
      setRescanning(false)
    }
  }, [onConflictsReloaded, projectPath])

  if (!showLockWarning && !activeEntry && conflicts.length === 0) {
    return null
  }

  return (
    <section
      data-testid="crash-recovery-banner-root"
      aria-label={t("editor.crashRecovery.sectionAria", {
        defaultValue: "工作区安全与热稿恢复提醒",
      })}
    >
      {showLockWarning && workspaceLock ? (
        <WorkspaceLockAlert
          notice={workspaceLock}
          onDismiss={() => setLockDismissed(true)}
          t={t}
        />
      ) : null}

      {activeEntry ? (
        <CrashRecoveryEntriesCard
          entries={entries}
          activeEntry={activeEntry}
          showDiff={showDiff}
          actionDisabled={actionDisabled}
          onSelectEntry={setSelectedId}
          onToggleDiff={() => setShowDiff((prev) => !prev)}
          onConfirmRestore={() => void handleConfirmRestore()}
          onDiscard={() => void handleDiscard()}
          t={t}
        />
      ) : null}

      {conflicts.length > 0 ? (
        <CloudConflictAlert
          conflicts={conflicts}
          rescanning={rescanning}
          canRescan={Boolean(projectPath && onConflictsReloaded)}
          onRescan={() => void handleRescanConflicts()}
          t={t}
        />
      ) : null}
    </section>
  )
}
