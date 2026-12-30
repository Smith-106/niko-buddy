// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * 共享暂存章节快照面板（服务 B1 / B2 / C1 三轨零 API Key 记忆闭环）。
 *
 * 自动订阅 `useWikiStore.dataVersion` 实时刷新 `.novel/staging/snapshots/ch-*.json`，
 * 提供手动刷新、一键只读预览与人工确认入库（绝不静默提交正式记忆）。
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Database, RefreshCw, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  listStagedSnapshots,
  removeStagedSnapshot,
  type StagedSnapshotSummary,
} from "@/lib/mcp/snapshot-staging-tool"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { AntigravitySnapshotIngestDialog } from "./antigravity-snapshot-ingest-dialog"

export interface StagedSnapshotsPanelProps {
  open: boolean
  projectPath: string
  /** 默认 `"acp"` 以兼容 ACP 草稿抽屉既有测试 ID；在 Dock / MemoryCenter 可传 `"dock"` / `"memory-center"`。 */
  testIdPrefix?: string
  className?: string
  onPreviewStagedSnapshot?: (rawJson: string, chapterNumber: number | null) => void
  onOpenSnapshotIngest?: () => void
}

function useStagedSnapshotsLoader(open: boolean, projectPath: string) {
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const [entries, setEntries] = useState<StagedSnapshotSummary[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)

  useEffect(() => {
    const trimmed = projectPath.trim()
    if (!open || !trimmed) {
      setEntries([])
      return
    }
    let cancelled = false
    setRefreshing(true)
    void listStagedSnapshots(trimmed)
      .then((items) => {
        if (!cancelled) setEntries(items)
      })
      .catch((error) => {
        logger.warn("StagedSnapshotsPanel", "failed to load staged snapshots", {
          error: toErrorMessage(error),
        })
        if (!cancelled) setEntries([])
      })
      .finally(() => {
        if (!cancelled) setRefreshing(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, projectPath, dataVersion, reloadNonce])

  const triggerReload = useCallback(() => {
    setReloadNonce((n) => n + 1)
  }, [])

  return { entries, setEntries, refreshing, triggerReload }
}

function StagedSnapshotListItem({
  entry,
  testIdPrefix,
  removing,
  onPreview,
  onDismiss,
}: {
  entry: StagedSnapshotSummary
  testIdPrefix: string
  removing: boolean
  onPreview: (entry: StagedSnapshotSummary) => void
  onDismiss: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  return (
    <li
      data-testid={`${testIdPrefix}-staged-snapshot-ch-${entry.chapterNumber}`}
      className="rounded border border-border/60 bg-background/85 px-2 py-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {t("antigravityAcp.draftDrawer.stagedSnapshotChapter", {
            chapter: entry.chapterNumber,
            defaultValue: "Chapter {{chapter}}",
          })}
        </span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-5 px-2 text-[0.625rem]"
            data-testid={`${testIdPrefix}-staged-snapshot-preview-${entry.chapterNumber}`}
            onClick={() => onPreview(entry)}
          >
            {t("antigravityAcp.draftDrawer.stagedSnapshotPreviewBtn", {
              defaultValue: "Preview & Ingest",
            })}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-5 w-5 p-0 text-muted-foreground"
            disabled={removing}
            aria-label={t("antigravityAcp.draftDrawer.stagedSnapshotDismissBtn", {
              defaultValue: "Dismiss staged snapshot",
            })}
            data-testid={`${testIdPrefix}-staged-snapshot-dismiss-${entry.chapterNumber}`}
            onClick={() => onDismiss(entry.chapterNumber)}
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </Button>
        </div>
      </div>
      {entry.summaryPreview ? (
        <p className="mt-1 line-clamp-2 text-[0.6875rem] text-muted-foreground">
          {entry.summaryPreview}
        </p>
      ) : null}
    </li>
  )
}

export function StagedSnapshotsPanel({
  open,
  projectPath,
  testIdPrefix = "acp",
  className,
  onPreviewStagedSnapshot,
  onOpenSnapshotIngest,
}: StagedSnapshotsPanelProps) {
  const { t } = useTranslation()
  const fileTree = useWikiStore((s) => s.fileTree)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const { entries, setEntries, refreshing, triggerReload } = useStagedSnapshotsLoader(
    open,
    projectPath,
  )
  const [removingChapter, setRemovingChapter] = useState<number | null>(null)
  const [inlineDialogTarget, setInlineDialogTarget] = useState<{
    rawJson: string
    chapterNumber: number
  } | null>(null)

  const handlePreview = useCallback(
    (entry: StagedSnapshotSummary) => {
      if (onPreviewStagedSnapshot) {
        onPreviewStagedSnapshot(entry.rawSnapshotJson, entry.chapterNumber)
        return
      }
      setInlineDialogTarget({
        rawJson: entry.rawSnapshotJson,
        chapterNumber: entry.chapterNumber,
      })
    },
    [onPreviewStagedSnapshot],
  )

  const handleDismiss = useCallback(
    async (chapterNumber: number) => {
      const trimmed = projectPath.trim()
      if (!trimmed || removingChapter !== null) return
      setRemovingChapter(chapterNumber)
      try {
        await removeStagedSnapshot(trimmed, chapterNumber)
        setEntries((prev) => prev.filter((item) => item.chapterNumber !== chapterNumber))
        bumpDataVersion?.()
      } finally {
        setRemovingChapter(null)
      }
    },
    [bumpDataVersion, projectPath, removingChapter, setEntries],
  )

  const containerTestId =
    testIdPrefix === "acp"
      ? "acp-draft-drawer-staged-snapshots"
      : `${testIdPrefix}-staged-snapshots`

  if (entries.length === 0 && !inlineDialogTarget) return null

  return (
    <>
      {entries.length > 0 ? (
        <div
          className={className ?? "border-b border-primary/30 bg-primary/5 px-3 py-2 text-xs"}
          data-testid={containerTestId}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 font-medium text-foreground">
              <Database className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              {t("antigravityAcp.draftDrawer.stagedSnapshotsTitle", {
                count: entries.length,
                defaultValue: "Staged Memory Snapshots ({{count}})",
              })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-5 w-5 p-0 text-muted-foreground"
              disabled={refreshing}
              aria-label={t("novel.memoryCenter.refresh", { defaultValue: "Refresh" })}
              data-testid={`${testIdPrefix}-staged-snapshots-refresh`}
              onClick={triggerReload}
            >
              <RefreshCw
                className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
            </Button>
          </div>
          <ul className="mt-1.5 space-y-1.5">
            {entries.map((entry) => (
              <StagedSnapshotListItem
                key={entry.chapterNumber}
                entry={entry}
                testIdPrefix={testIdPrefix}
                removing={removingChapter === entry.chapterNumber}
                onPreview={handlePreview}
                onDismiss={(ch) => void handleDismiss(ch)}
              />
            ))}
          </ul>
        </div>
      ) : null}
      {inlineDialogTarget ? (
        <AntigravitySnapshotIngestDialog
          open={true}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setInlineDialogTarget(null)
          }}
          projectPath={projectPath}
          fileTree={fileTree ?? []}
          defaultChapterPath={selectedFile}
          initialRawJson={inlineDialogTarget.rawJson}
          initialChapterNumber={inlineDialogTarget.chapterNumber}
          autoPreview={true}
          onPrefillPrompt={() => {
            setInlineDialogTarget(null)
            onOpenSnapshotIngest?.()
          }}
          onCommitted={() => {
            bumpDataVersion?.()
            triggerReload()
          }}
        />
      ) : null}
    </>
  )
}
