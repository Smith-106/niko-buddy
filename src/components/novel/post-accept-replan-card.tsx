// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * post-accept-replan-card.tsx — 采纳后下游重规划草案（replanDraft）人工审阅确认卡片（#196.3）。
 *
 * 严守 Draft-first 边界：仅展示待确认变更，绝不在挂载时静默写回大纲；
 * 仅在人工显式点击确认按钮后调用 `applyReplanDraftToOutline({ ..., confirmed: true })` 原子落盘。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  applyReplanDraftToOutline,
  loadPendingReplanProposals,
  resolvePostAcceptProposals,
  type ApplyReplanDraftToOutlineInput,
  type ApplyReplanDraftToOutlineResult,
  type PendingReplanProposalView,
} from "@/lib/novel/chapter"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

export interface PostAcceptReplanCardProps {
  readonly projectPath: string
  readonly entries?: readonly PendingReplanProposalView[]
  readonly onApplyReplan?: (input: ApplyReplanDraftToOutlineInput) => Promise<ApplyReplanDraftToOutlineResult>
  readonly onResolveProposal?: (proposalId: string, action: "accept" | "reject") => Promise<void>
  readonly onDone?: (tone: "success" | "warning" | "error", message: string, shouldReload: boolean) => void
}

export function PostAcceptReplanCard({
  projectPath,
  entries: entriesProp,
  onApplyReplan,
  onResolveProposal,
  onDone,
}: PostAcceptReplanCardProps) {
  const { t } = useTranslation()
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const [loadedEntries, setLoadedEntries] = useState<PendingReplanProposalView[]>([])
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    setDismissedIds(new Set())
    if (entriesProp !== undefined) return
    const trimmed = projectPath.trim()
    if (!trimmed) {
      setLoadedEntries([])
      return
    }
    let cancelled = false
    void loadPendingReplanProposals(trimmed).then((rows) => {
      if (!cancelled) setLoadedEntries(rows)
    })
    return () => {
      cancelled = true
    }
  }, [projectPath, entriesProp, dataVersion])

  const sourceEntries = entriesProp ?? loadedEntries
  const visibleEntries = sourceEntries.filter((e) => !dismissedIds.has(e.id) && e.replanDraft.items.length > 0)
  if (visibleEntries.length === 0) return null

  async function handleConfirmApply(entry: PendingReplanProposalView): Promise<void> {
    if (busyId) return
    setBusyId(entry.id)
    try {
      const applyFn = onApplyReplan ?? applyReplanDraftToOutline
      const res = await applyFn({
        projectPath,
        replanDraft: entry.replanDraft,
        confirmed: true,
        ...(entry.chapterNumber !== undefined ? { sourceChapterNumber: entry.chapterNumber } : {}),
      })
      if (onResolveProposal) {
        await onResolveProposal(entry.id, "accept")
      } else if (!onApplyReplan) {
        await resolvePostAcceptProposals(projectPath, { action: "accept", ids: [entry.id] })
      }
      setDismissedIds((prev) => new Set([...prev, entry.id]))
      onDone?.(
        "success",
        t("workspace.draftDock.replanApplyDone", { count: res.appliedItemCount, path: res.outlinePath }),
        true,
      )
    } catch (err) {
      const message = toErrorMessage(err)
      logger.warn("PostAcceptReplanCard", "apply replan draft to outline failed", {
        proposalId: entry.id,
        error: message,
      })
      onDone?.("error", t("workspace.draftDock.replanApplyFailed", { message }), false)
    } finally {
      setBusyId(null)
    }
  }

  async function handleDismiss(entry: PendingReplanProposalView): Promise<void> {
    if (busyId) return
    setBusyId(entry.id)
    try {
      if (onResolveProposal) {
        await onResolveProposal(entry.id, "reject")
      } else if (!onApplyReplan) {
        await resolvePostAcceptProposals(projectPath, { action: "reject", ids: [entry.id] })
      }
      setDismissedIds((prev) => new Set([...prev, entry.id]))
      onDone?.("warning", t("workspace.draftDock.replanDismissDone"), false)
    } catch (err) {
      const message = toErrorMessage(err)
      logger.warn("PostAcceptReplanCard", "dismiss replan draft failed", {
        proposalId: entry.id,
        error: message,
      })
      onDone?.("error", t("workspace.draftDock.replanApplyFailed", { message }), false)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section
      data-testid="post-accept-replan-card"
      className="space-y-1.5 rounded border border-warning/50 bg-warning/10 p-2 text-xs"
    >
      <p className="font-medium text-warning-foreground">{t("workspace.draftDock.replanCardTitle")}</p>
      <p className="text-muted-foreground">{t("workspace.draftDock.replanCardHint")}</p>
      <ul className="space-y-1.5">
        {visibleEntries.map((entry) => (
          <li key={entry.id} className="space-y-1 rounded border border-border/60 bg-background/80 p-1.5" data-testid={`post-accept-replan-item-${entry.id}`}>
            <p className="font-medium">{entry.replanDraft.summary}</p>
            <ul className="space-y-0.5 text-muted-foreground">
              {entry.replanDraft.items.map((item) => (
                <li key={`${entry.id}-${item.chapterNumber}-${item.action}`}>
                  {t("workspace.draftDock.replanItemLine", { chapter: item.chapterNumber, reason: item.reason })}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <button
                type="button"
                disabled={busyId !== null}
                data-testid={`post-accept-replan-confirm-${entry.id}`}
                className="rounded border border-primary/60 bg-primary/10 px-2 py-0.5 font-medium text-primary hover:bg-primary/20 disabled:opacity-40"
                onClick={() => void handleConfirmApply(entry)}
              >
                {busyId === entry.id
                  ? t("workspace.draftDock.replanConfirmBusy")
                  : t("workspace.draftDock.replanConfirmBtn")}
              </button>
              <button
                type="button"
                disabled={busyId !== null}
                data-testid={`post-accept-replan-dismiss-${entry.id}`}
                className="rounded border border-border px-2 py-0.5 text-muted-foreground hover:bg-accent disabled:opacity-40"
                onClick={() => void handleDismiss(entry)}
              >
                {t("workspace.draftDock.replanDismissBtn")}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
