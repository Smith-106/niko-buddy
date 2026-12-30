// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 草稿停靠栏「一键按章号顺序批量采纳全部 ready 达标草稿」组件。
 *
 * - 严格按章号升序串行执行；
 * - 每章采纳前强制调 `recordFormalCommitGuard` 落时光机快照与不可关闭审计行（fail-closed）；
 * - 采用 2 步 `role="alertdialog"` 内联确认面板（支持 Escape 取消）；
 * - 若存在同章暂存快照，正文落盘后联动 `prepareInteractiveChapterSnapshot` +
 *   `commitInteractiveChapterSnapshot` + `removeStagedSnapshot` 巩固记忆。
 */

import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { recordFormalCommitGuard } from "@/commands/mcp-server"
import { listStagedSnapshots, removeStagedSnapshot } from "@/lib/mcp/snapshot-staging-tool"
import {
  acceptAllReadyDraftsSequentially,
  acceptChapterDraftWithLifecycle,
  resolveChapterDraftAdoptionTarget,
  selectOrderedReadyDrafts,
  type BatchAcceptProgressEvent,
  type BatchAcceptSummary,
} from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import {
  commitInteractiveChapterSnapshot,
  prepareInteractiveChapterSnapshot,
} from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import type { ChapterDraftDockAdoptAndIngest } from "./chapter-draft-dock"

export interface ChapterDraftDockBatchAcceptProps {
  projectPath: string
  drafts: readonly ChapterDraft[]
  adoptAndIngest?: ChapterDraftDockAdoptAndIngest
  onDone: (tone: "success" | "warning" | "error", message: string, shouldReload: boolean) => void
  onAdopted?: (formalChapterPath: string) => void
}

function toRelativeTargetPath(projectPath: string, fullPath: string): string {
  const normRoot = projectPath.replace(/\\/g, "/").replace(/\/+$/, "")
  const normFull = fullPath.replace(/\\/g, "/")
  if (normFull.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
    return normFull.slice(normRoot.length + 1)
  }
  return normFull
}

function BatchAcceptConfirmDialog({
  count,
  busy,
  onConfirm,
  onCancel,
}: {
  count: number
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const titleId = useId()
  const descId = useId()
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onCancelRef.current()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      prev?.focus?.()
    }
  }, [])

  return (
    <div
      role="alertdialog"
      data-inline-alert="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-testid="chapter-draft-batch-accept-confirm"
      className="space-y-1.5 rounded border border-warning/40 bg-warning/10 p-2 text-xs"
    >
      <p id={titleId} className="sr-only">
        {t("workspace.draftDock.batchAcceptConfirmTitle", {
          defaultValue: "Confirm batch accept",
        })}
      </p>
      <p id={descId}>
        {t("workspace.draftDock.batchAcceptConfirmBody", {
          defaultValue:
            "Accept {{count}} ready draft(s) sequentially by chapter number? Each chapter records a mandatory timeline snapshot and audit log before committing.",
          count,
        })}
      </p>
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          disabled={busy}
          data-testid="chapter-draft-batch-accept-confirm-yes"
          className="rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
          onClick={onConfirm}
        >
          {t("workspace.draftDock.batchAcceptConfirmBtn", { defaultValue: "Confirm Batch Accept" })}
        </button>
        <button
          ref={cancelRef}
          type="button"
          disabled={busy}
          data-testid="chapter-draft-batch-accept-confirm-cancel"
          className="rounded border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-40"
          onClick={onCancel}
        >
          {t("common.cancel", { defaultValue: "Cancel" })}
        </button>
      </div>
    </div>
  )
}

async function runSingleBatchAccept(params: {
  projectPath: string
  draft: ChapterDraft
  chapterNumber: number | null
  novelMode: boolean
  adoptAndIngest?: ChapterDraftDockAdoptAndIngest
  bumpDataVersion?: () => void
  onAdopted?: (formalChapterPath: string) => void
}): Promise<{ formalChapterPath: string; stagedSnapshotCommitted: boolean }> {
  const { projectPath, draft, chapterNumber, novelMode, adoptAndIngest, bumpDataVersion, onAdopted } =
    params
  const formalChapterPath = await resolveChapterDraftAdoptionTarget(projectPath, draft, null)
  const expectedSha256 = await computeCheckpointDigest(draft.content)
  await recordFormalCommitGuard({
    projectPath,
    chapterNumber: chapterNumber ?? 0,
    targetRelPath: toRelativeTargetPath(projectPath, formalChapterPath),
    tool: "batch_accept_ready",
    reason: "sequential batch accept of ready drafts",
    expectedSha256,
  })

  // 先检查是否存在同章暂存快照：存在时跳过 adoptAndIngest（防启用 autoIngestOnSave 导致双写），
  // 改为落正文后统一走 prepareInteractiveChapterSnapshot + commitInteractiveChapterSnapshot 巩固记忆。
  const stagedList =
    chapterNumber !== null && chapterNumber > 0 ? await listStagedSnapshots(projectPath) : []
  const matched =
    chapterNumber !== null && chapterNumber > 0
      ? stagedList.find((item) => item.chapterNumber === chapterNumber)
      : undefined

  if (matched || !adoptAndIngest) {
    await acceptChapterDraftWithLifecycle({
      projectPath,
      draftId: draft.id,
      formalChapterPath,
      confirmed: true,
      expectedDraftContent: draft.content,
      force: true,
    })
  } else {
    await adoptAndIngest({
      projectPath,
      draftId: draft.id,
      formalChapterPath,
      chapterName: draft.chapterName,
      ...(chapterNumber !== null ? { chapterNumber } : {}),
      expectedDraftContent: draft.content,
    })
  }

  let stagedSnapshotCommitted = false
  if (chapterNumber !== null && chapterNumber > 0 && matched) {
    try {
      const prepared = await prepareInteractiveChapterSnapshot(
        projectPath,
        formalChapterPath,
        chapterNumber,
        matched.rawSnapshotJson,
        { novelMode },
      )
      if (prepared.ok) {
        await commitInteractiveChapterSnapshot(projectPath, prepared.prepared, {
          confirmed: true,
          verifyReadback: true,
          onDataVersionBump: bumpDataVersion,
        })
        await removeStagedSnapshot(projectPath, chapterNumber)
        stagedSnapshotCommitted = true
      }
    } catch (err) {
      logger.warn("chapter-draft-dock-batch-accept", "staged snapshot commit failed", {
        chapterNumber,
        error: toErrorMessage(err),
      })
    }
  }

  onAdopted?.(formalChapterPath)
  return { formalChapterPath, stagedSnapshotCommitted }
}

export function ChapterDraftDockBatchAccept({
  projectPath,
  drafts,
  adoptAndIngest,
  onDone,
  onAdopted,
}: ChapterDraftDockBatchAcceptProps) {
  const { t } = useTranslation()
  const novelMode = useWikiStore((s) => s.novelMode)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<BatchAcceptProgressEvent | null>(null)
  const readyDrafts = selectOrderedReadyDrafts(drafts)

  if (readyDrafts.length === 0 && !busy) return null

  const handleConfirm = async (): Promise<void> => {
    if (busy || readyDrafts.length === 0) return
    setConfirmOpen(false)
    setBusy(true)
    setProgress(null)
    try {
      const summary: BatchAcceptSummary = await acceptAllReadyDraftsSequentially({
        drafts,
        stopOnError: true,
        onProgress: (ev) => setProgress(ev),
        acceptOne: (draft, chapterNumber) =>
          runSingleBatchAccept({
            projectPath,
            draft,
            chapterNumber,
            novelMode: novelMode ?? true,
            adoptAndIngest,
            bumpDataVersion,
            onAdopted,
          }),
      })
      const tone =
        summary.failed === 0 ? "success" : summary.succeeded > 0 ? "warning" : "error"
      const message = summary.failed === 0
        ? t("workspace.draftDock.batchAcceptDone", {
            defaultValue: "Batch accepted {{succeeded}}/{{total}} ready draft(s) in chapter order.",
            succeeded: summary.succeeded,
            total: summary.total,
          })
        : t("workspace.draftDock.batchAcceptPartial", {
            defaultValue:
              "Batch accept stopped: {{succeeded}}/{{total}} succeeded, {{failed}} failed.",
            succeeded: summary.succeeded,
            total: summary.total,
            failed: summary.failed,
          })
      onDone(tone, message, summary.succeeded > 0)
    } catch (err: unknown) {
      onDone(
        "error",
        t("workspace.draftDock.batchAcceptFailed", {
          defaultValue: "Batch accept failed: {{message}}",
          message: toErrorMessage(err),
        }),
        false,
      )
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  return (
    <div className="space-y-1.5" data-testid="chapter-draft-batch-accept">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={busy || readyDrafts.length === 0}
          data-testid="chapter-draft-batch-accept-btn"
          className="rounded border border-primary/50 bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary hover:bg-primary/20 disabled:opacity-40"
          onClick={() => setConfirmOpen(true)}
        >
          {busy
            ? t("workspace.draftDock.batchAcceptBusy", {
                defaultValue: "Batch accepting {{index}}/{{total}}...",
                index: progress?.index ?? 0,
                total: progress?.total ?? readyDrafts.length,
              })
            : t("workspace.draftDock.batchAcceptBtn", {
                defaultValue: "Batch Accept Ready ({{count}})",
                count: readyDrafts.length,
              })}
        </button>
      </div>
      {confirmOpen ? (
        <BatchAcceptConfirmDialog
          count={readyDrafts.length}
          busy={busy}
          onConfirm={() => void handleConfirm()}
          onCancel={() => setConfirmOpen(false)}
        />
      ) : null}
    </div>
  )
}
