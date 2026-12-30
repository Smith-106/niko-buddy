// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-draft-dock-memory-gap.tsx — Wave D 正式记忆断层高优预警条与按需探测 hook。
 *
 * 严格按需探测：仅当 `enabled === true` 且当前 `readyDraftCount >= 2` 时才异步读取
 * 正式章节数、ChapterSnapshot 数与情绪曲线 arcBeatCount，避免抽屉关闭或单草稿时产生额外 I/O。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle } from "lucide-react"
import { listSnapshots, readDraftChapterNumber } from "@/lib/novel/chapter"
import { loadEmotionalArcs } from "@/lib/novel/character"
import {
  MEMORY_GAP_READY_DRAFT_THRESHOLD,
  collectReadyDraftGapStats,
  evaluateFormalMemoryGapWarning,
  loadNovelSessionStatus,
  type ChapterDraft,
  type FormalMemoryGapWarning,
} from "@/lib/novel/control-plane"
import { listScopeFiles } from "@/lib/novel/tools"
import { logger, toErrorMessage } from "@/lib/utils"

export interface DraftDockMemoryGapProbeState {
  warning: FormalMemoryGapWarning | null
  readyDraftIds: ReadonlySet<string>
  formalChapterNumbers: ReadonlySet<number>
}

async function safeProbeRead<T>(
  label: string,
  promise: Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await promise
  } catch (err) {
    logger.warn("chapter-draft-dock-memory-gap", label, { error: toErrorMessage(err) })
    return fallback
  }
}

export function useDraftDockMemoryGapProbe(
  projectPath: string,
  drafts: readonly ChapterDraft[],
  dataVersion: number,
  enabled: boolean,
): DraftDockMemoryGapProbeState {
  const [state, setState] = useState<DraftDockMemoryGapProbeState>({
    warning: null,
    readyDraftIds: new Set<string>(),
    formalChapterNumbers: new Set<number>(),
  })

  useEffect(() => {
    if (!enabled || !projectPath) {
      setState({
        warning: null,
        readyDraftIds: new Set<string>(),
        formalChapterNumbers: new Set<number>(),
      })
      return
    }
    const localStats = collectReadyDraftGapStats(drafts, null)
    if (localStats.readyDraftCount < MEMORY_GAP_READY_DRAFT_THRESHOLD) {
      setState({
        warning: null,
        readyDraftIds: new Set(localStats.readyDraftIds),
        formalChapterNumbers: new Set<number>(),
      })
      return
    }

    let cancelled = false
    void (async () => {
      try {
        const [chapters, snapshots, arcs, status] = await Promise.all([
          safeProbeRead("listScopeFiles(chapters) failed", listScopeFiles(projectPath, "chapters"), []),
          safeProbeRead("listSnapshots failed", listSnapshots(projectPath), []),
          safeProbeRead("loadEmotionalArcs failed", loadEmotionalArcs(projectPath), { beats: [], lastUpdated: "" }),
          safeProbeRead("loadNovelSessionStatus failed", loadNovelSessionStatus(projectPath), null),
        ])
        if (cancelled) return
        const fullStats = collectReadyDraftGapStats(drafts, status)
        const formalChapterNumbers = new Set<number>()
        for (const ch of chapters) {
          const n = readDraftChapterNumber(ch.name)
          if (n !== undefined) formalChapterNumbers.add(n)
        }
        const warning = evaluateFormalMemoryGapWarning({
          readyDraftCount: fullStats.readyDraftCount,
          finalChapterCount: chapters.length,
          snapshotCount: snapshots.length,
          arcBeatCount: arcs.beats.length,
          maxReadyChapterNumber: fullStats.maxReadyChapterNumber,
        })
        setState({
          warning,
          readyDraftIds: new Set(fullStats.readyDraftIds),
          formalChapterNumbers,
        })
      } catch (err) {
        logger.warn("chapter-draft-dock-memory-gap", "memory gap probe failed (non-fatal)", {
          error: toErrorMessage(err),
        })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [dataVersion, drafts, enabled, projectPath])

  return state
}

export function ChapterDraftDockMemoryGapWarning({
  warning,
  onOpenMemory,
  onOpenSnapshotIngest,
}: {
  warning: FormalMemoryGapWarning | null | undefined
  onOpenMemory?: () => void
  onOpenSnapshotIngest?: () => void
}) {
  const { t } = useTranslation()
  if (!warning) return null

  return (
    <div
      role="alert"
      data-testid="chapter-draft-memory-gap-warning"
      className="space-y-1.5 rounded border border-warning/60 bg-warning/15 p-2 text-xs text-warning-foreground"
    >
      <div className="flex items-start gap-1.5">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <div className="space-y-0.5">
          <p className="font-semibold">{t("workspace.draftDock.memoryGapTitle")}</p>
          <p className="leading-snug">
            {t("workspace.draftDock.memoryGapDesc", {
              ready: warning.readyDraftCount,
              final: warning.finalChapterCount,
              snapshots: warning.snapshotCount ?? "?",
              beats: warning.arcBeatCount ?? "?",
            })}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 pl-5">
        <span className="text-[0.6875rem] font-medium">
          {t("workspace.draftDock.memoryGapBatchAcceptHint")}
        </span>
        {onOpenSnapshotIngest ? (
          <button
            type="button"
            data-testid="chapter-draft-memory-gap-snapshot"
            className="rounded border border-warning/60 bg-background/80 px-1.5 py-0.5 text-[0.6875rem] font-medium hover:bg-accent"
            onClick={onOpenSnapshotIngest}
          >
            {t("workspace.draftDock.memoryGapOpenSnapshot")}
          </button>
        ) : null}
        {onOpenMemory ? (
          <button
            type="button"
            data-testid="chapter-draft-memory-gap-memory"
            className="rounded border border-warning/60 bg-background/80 px-1.5 py-0.5 text-[0.6875rem] font-medium hover:bg-accent"
            onClick={onOpenMemory}
          >
            {t("workspace.draftDock.memoryGapOpenMemory")}
          </button>
        ) : null}
      </div>
    </div>
  )
}
