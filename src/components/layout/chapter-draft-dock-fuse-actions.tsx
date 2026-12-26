// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-draft-dock-fuse-actions.tsx — 草稿停靠栏「归档旧草稿」与「放行 +5 轮精磨」操作按钮。
 */

import { useState } from "react"
import type { useTranslation } from "react-i18next"
import { archiveStaleChapterDrafts, externalDraftTargetKey } from "@/lib/novel/chapter"
import {
  FUSE_EXTENSION_STEP,
  HARD_FUSE_LIMIT,
  grantExternalDraftFuseExtension,
  type ChapterDraft,
} from "@/lib/novel/control-plane"
import { toErrorMessage } from "@/lib/utils"

type TranslateFn = ReturnType<typeof useTranslation>["t"]

/** 计算同章超出最新 1 份的可归档旧草稿总数。 */
function countStaleChapterDrafts(projectPath: string, drafts: readonly ChapterDraft[]): number {
  if (!projectPath || drafts.length < 2) return 0
  const counts = new Map<string, number>()
  for (const draft of drafts) {
    if (draft.status !== "draft") continue
    const key = externalDraftTargetKey(projectPath, draft.chapterName)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  let stale = 0
  for (const c of counts.values()) {
    if (c > 1) stale += c - 1
  }
  return stale
}

export function DraftDockHeaderArchiveButton({
  projectPath,
  drafts,
  t,
  onDone,
}: {
  projectPath: string
  drafts: readonly ChapterDraft[]
  t: TranslateFn
  onDone: (tone: "success" | "warning" | "error", message: string, shouldReload: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  const staleCount = countStaleChapterDrafts(projectPath, drafts)
  if (staleCount === 0) return null

  async function handleArchive(): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      const report = await archiveStaleChapterDrafts(projectPath, { keepLatestPerChapter: 1 })
      if (report.archivedIds.length === 0) {
        onDone("warning", t("workspace.draftDock.archiveStaleEmpty"), false)
      } else {
        onDone("warning", t("workspace.draftDock.archiveStaleDone", { count: report.archivedIds.length }), true)
      }
    } catch (err) {
      onDone("error", t("workspace.draftDock.archiveStaleFailed", { message: toErrorMessage(err) }), false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      disabled={busy}
      data-testid="chapter-draft-archive-stale"
      className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent disabled:opacity-40"
      onClick={() => void handleArchive()}
    >
      {busy
        ? t("workspace.draftDock.archiveStaleBusy")
        : t("workspace.draftDock.archiveStaleBtn", { count: staleCount })}
    </button>
  )
}

export function DraftDockFuseExtendButton({
  projectPath,
  draft,
  t,
  onDone,
}: {
  projectPath: string
  draft: ChapterDraft
  t: TranslateFn
  onDone: (tone: "success" | "warning" | "error", message: string, shouldReload: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  if (draft.status === "saved" || (draft.revisionRound ?? 0) < HARD_FUSE_LIMIT) {
    return null
  }

  async function handleExtend(): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      const targetKey = externalDraftTargetKey(projectPath, draft.chapterName)
      await grantExternalDraftFuseExtension(projectPath, targetKey, FUSE_EXTENSION_STEP)
      onDone("success", t("workspace.draftDock.extendFuseDone", { name: draft.chapterName, count: FUSE_EXTENSION_STEP }), true)
    } catch (err) {
      onDone("error", t("workspace.draftDock.extendFuseFailed", { message: toErrorMessage(err) }), false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      disabled={busy}
      data-testid={`chapter-draft-extend-fuse-${draft.id}`}
      className="rounded border border-warning/60 bg-warning/10 px-2 py-1 text-xs font-medium text-warning-foreground hover:bg-warning/20 disabled:opacity-40"
      onClick={() => void handleExtend()}
    >
      {busy ? t("workspace.draftDock.extendFuseBusy") : t("workspace.draftDock.extendFuseBtn")}
    </button>
  )
}
