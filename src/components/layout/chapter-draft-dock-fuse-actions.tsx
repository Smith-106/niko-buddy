// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-draft-dock-fuse-actions.tsx — 草稿停靠栏「归档旧草稿」与「放行 +5 轮精磨」操作按钮。
 */

import { useState } from "react"
import type { useTranslation } from "react-i18next"
import {
  archiveStaleChapterDrafts,
  classifyStaleChapterDrafts,
  externalDraftTargetKey,
  getDraftGateStatus,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import {
  FUSE_EXTENSION_STEP,
  HARD_FUSE_LIMIT,
  grantExternalDraftFuseExtension,
  loadNovelSessionStatus,
  type ChapterDraft,
} from "@/lib/novel/control-plane"
import { logger, toErrorMessage } from "@/lib/utils"

type TranslateFn = ReturnType<typeof useTranslation>["t"]

/** 复用安全分类核计算可归档陈旧草稿数量（覆盖早期未审与被替代旧稿，排除受保护最新 ready 终稿）。 */
function countStaleChapterDrafts(
  projectPath: string,
  drafts: readonly ChapterDraft[],
  readyDraftIds?: ReadonlySet<string>,
  formalChapterNumbers?: ReadonlySet<number>,
): number {
  if (!projectPath || drafts.length === 0) return 0
  return classifyStaleChapterDrafts(
    projectPath,
    drafts,
    {
      keepLatestPerChapter: 1,
      readyDraftIds,
      formalChapterNumbers,
      archiveUnreviewedForFormalChapters: Boolean(formalChapterNumbers?.size),
    },
    {
      getTargetKey: externalDraftTargetKey,
      getGateStatus: getDraftGateStatus,
      readChapterNumber: readDraftChapterNumber,
    },
  ).toArchive.length
}

export function DraftDockHeaderArchiveButton({
  projectPath,
  drafts,
  readyDraftIds,
  formalChapterNumbers,
  t,
  onDone,
}: {
  projectPath: string
  drafts: readonly ChapterDraft[]
  readyDraftIds?: ReadonlySet<string>
  formalChapterNumbers?: ReadonlySet<number>
  t: TranslateFn
  onDone: (tone: "success" | "warning" | "error", message: string, shouldReload: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  const staleCount = countStaleChapterDrafts(projectPath, drafts, readyDraftIds, formalChapterNumbers)
  if (staleCount === 0) return null

  async function handleArchive(): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      const effectiveReadyDraftIds = new Set<string>(readyDraftIds)
      try {
        const status = await loadNovelSessionStatus(projectPath)
        if (status?.draft?.draft_status === "ready" && status.draft.draft_id) {
          effectiveReadyDraftIds.add(status.draft.draft_id)
        }
        for (const [id, entry] of Object.entries(status?.external_draft_states ?? {})) {
          if (entry?.draft_status === "ready") effectiveReadyDraftIds.add(id)
        }
      } catch (err) {
        logger.warn("chapter-draft-dock-fuse-actions", "loadNovelSessionStatus before archive fallback", {
          error: toErrorMessage(err),
        })
      }
      const report = await archiveStaleChapterDrafts(projectPath, {
        keepLatestPerChapter: 1,
        ...(effectiveReadyDraftIds.size > 0 ? { readyDraftIds: effectiveReadyDraftIds } : {}),
        ...(formalChapterNumbers ? { formalChapterNumbers } : {}),
        archiveUnreviewedForFormalChapters: Boolean(formalChapterNumbers?.size),
        actor: "ui:draft-dock",
      })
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
      title={t("workspace.draftDock.archiveStaleTitle")}
      className="rounded border border-border px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground hover:bg-accent disabled:opacity-40"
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
