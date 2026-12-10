// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — Stage 1 初筛诊断表、Stage 2 草稿审阅列表与逐章 Diff 对照弹窗。
 */

import { memo, useEffect, useId, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, Check, CheckCircle2, Eye, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { ProseDiffViewer } from "@/components/ui/prose-diff-viewer"
import type { ProseDiffMetaBadge } from "@/components/ui/prose-diff-stats"
import { splitChapterHeading } from "@/lib/chapter-selection"
import { parseFrontmatter } from "@/lib/frontmatter"
import type {
  BookOptimizationAcceptResult,
  BookOptimizationChapterStatus,
  BookOptimizationDraftArtifact,
  BookOptimizationPreflightReport,
  BookOptimizationState,
} from "@/lib/novel/book-optimization"
import type { BookOptimizationConfirmKind } from "./use-book-optimization"

export type BookOptimizationStageFilter = "all" | "policy" | "ready" | "manual" | "conflicts"

interface BookOptimizationDraftListProps {
  preflight: BookOptimizationPreflightReport | null
  state: BookOptimizationState | null
  drafts: BookOptimizationDraftArtifact[]
  lastAcceptResult: BookOptimizationAcceptResult | null
  busy: boolean
  readyCount: number
  manualReviewCount: number
  previewDraft: BookOptimizationDraftArtifact | null
  pendingConfirm: BookOptimizationConfirmKind
  stageFilter?: BookOptimizationStageFilter
  onPreviewDraft: (draft: BookOptimizationDraftArtifact | null) => void
  onRequestConfirm: (kind: BookOptimizationConfirmKind) => void
  onAcceptChapters: (chapterNumbers?: number[], allowManualReview?: boolean) => void
  onRejectChapter: (chapterNumber: number) => void
  onDiscardBatch: () => void
}

function statusBadgeClass(status: BookOptimizationChapterStatus): string {
  switch (status) {
    case "passed":
    case "accepted":
      return "border-success/40 bg-success/10 text-success-foreground"
    case "ready":
      return "border-primary/40 bg-primary/10 text-primary"
    case "manual_review":
      return "border-warning/40 bg-warning/10 text-warning-foreground"
    case "failed":
      return "border-destructive/40 bg-destructive/10 text-destructive"
    default:
      return "border-border bg-muted/50 text-muted-foreground"
  }
}

function PreflightDiagnosticSection({ preflight }: { preflight: BookOptimizationPreflightReport }) {
  const { t } = useTranslation()
  return (
    <section className="editorial-paper-sheet space-y-3 p-5 sm:p-6" data-testid="book-opt-preflight-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">
          {t("reviewCenter.bookOptimization.preflightTitle")}
        </h3>
        <div className="flex flex-wrap gap-2 text-xs tabular-nums text-muted-foreground">
          <span>{t("reviewCenter.bookOptimization.preflightTotal", { count: preflight.totalChapters })}</span>
          <span>{t("reviewCenter.bookOptimization.preflightFlagged", { count: preflight.flaggedChapters })}</span>
          <span>{t("reviewCenter.bookOptimization.preflightOpenKb", { errors: preflight.openKbErrorCount, warns: preflight.openKbWarnCount })}</span>
        </div>
      </div>

      {preflight.missingSnapshotChapters.length > 0 && (
        <div role="status" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {t("reviewCenter.bookOptimization.missingSnapshotWarning", {
              count: preflight.missingSnapshotChapters.length,
              sample: preflight.missingSnapshotChapters.slice(0, 8).join(", "),
            })}
          </span>
        </div>
      )}

      {preflight.longformHealthWarnings.length > 0 && (
        <ul className="space-y-1 rounded-lg bg-secondary/55 px-3 py-2 text-xs text-muted-foreground">
          {preflight.longformHealthWarnings.map((warning) => (
            <li key={warning}>• {warning}</li>
          ))}
        </ul>
      )}

      {preflight.items.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            {t("reviewCenter.bookOptimization.preflightTableToggle", { count: preflight.items.length })}
          </summary>
          <div className="mt-2 max-h-56 overflow-y-auto rounded-md border">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-muted/70 text-muted-foreground">
                <tr>
                  <th className="px-2 py-1.5">{t("reviewCenter.bookOptimization.colChapter")}</th>
                  <th className="px-2 py-1.5">{t("reviewCenter.bookOptimization.colSnapshot")}</th>
                  <th className="px-2 py-1.5">{t("reviewCenter.bookOptimization.colSlop")}</th>
                  <th className="px-2 py-1.5">{t("reviewCenter.bookOptimization.colIssues")}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {preflight.items.map((item) => (
                  <tr key={item.chapterNumber} className={item.flagged ? "bg-warning/5" : ""}>
                    <td className="px-2 py-1.5 font-medium">#{item.chapterNumber} {item.title}</td>
                    <td className="px-2 py-1.5">{item.hasSnapshot ? "OK" : t("reviewCenter.bookOptimization.snapshotMissing")}</td>
                    <td className="px-2 py-1.5 tabular-nums">{item.slopPenalty.toFixed(1)}</td>
                    <td className="px-2 py-1.5 text-muted-foreground">
                      {item.reasons.length > 0
                        ? item.reasons.join(t("reviewCenter.bookOptimization.listSeparator"))
                        : t("reviewCenter.bookOptimization.noMechanicalIssue")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  )
}

function DraftDiffDialog({
  draft,
  entryStatus,
  busy,
  onClose,
  onRequestAccept,
  onRequestReject,
}: {
  draft: BookOptimizationDraftArtifact | null
  entryStatus?: BookOptimizationChapterStatus
  busy: boolean
  onClose: () => void
  onRequestAccept: (chapterNumber: number, allowManualReview: boolean) => void
  onRequestReject: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  const originalBody = useMemo(() => {
    if (!draft) return ""
    const parsed = parseFrontmatter(draft.originalContent)
    const { body } = splitChapterHeading(parsed.body)
    return body.trim() ? body : parsed.body
  }, [draft])

  const metaBadges = useMemo<ProseDiffMetaBadge[]>(() => {
    if (!draft) return []
    const badges: ProseDiffMetaBadge[] = [
      {
        label: `P0 ${draft.after.p0ErrorCount}`,
        tone: draft.after.p0ErrorCount > 0 ? "destructive" : "success",
      },
      {
        label: `AI ${draft.before.slopPenalty.toFixed(1)} → ${draft.after.slopPenalty.toFixed(1)}`,
        tone: draft.after.slopPenalty <= draft.before.slopPenalty ? "success" : "warning",
      },
    ]
    if (draft.before.sixDimMedian !== undefined || draft.after.sixDimMedian !== undefined) {
      badges.push({
        label: `P2 ${draft.before.sixDimMedian?.toFixed(2) ?? "-"} → ${draft.after.sixDimMedian?.toFixed(2) ?? "-"}`,
        tone: "neutral",
      })
    }
    return badges
  }, [draft])

  return (
    <Dialog open={Boolean(draft)} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent className="flex max-h-[85vh] sm:max-w-4xl flex-col overflow-hidden p-4" closeLabel={t("common.close")}>
        <DialogTitle className="text-sm font-semibold">
          {draft ? t("reviewCenter.bookOptimization.diffTitle", { chapter: draft.chapterNumber, title: draft.title }) : ""}
        </DialogTitle>
        <DialogDescription className="text-xs">
          {draft ? t("reviewCenter.bookOptimization.diffMeta", {
            retries: draft.retriesUsed,
            rollbacks: draft.degradedRollbackCount,
            beforeMedian: draft.before.sixDimMedian?.toFixed(2) ?? "-",
            afterMedian: draft.after.sixDimMedian?.toFixed(2) ?? "-",
          }) : ""}
        </DialogDescription>

        {draft && draft.repairNotes.length > 0 && (
          <ul className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            {draft.repairNotes.map((note, idx) => (
              <li key={`${idx}-${note}`}>• {note}</li>
            ))}
          </ul>
        )}

        {draft && (
          <ProseDiffViewer
            original={originalBody}
            modified={draft.candidateContent}
            metaBadges={metaBadges}
            className="min-h-0 flex-1"
          />
        )}

        {draft && entryStatus !== "accepted" && entryStatus !== "rejected" && (
          <div className="mt-3 flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid="book-opt-diff-reject"
              onClick={() => {
                onClose()
                onRequestReject(draft.chapterNumber)
              }}
            >
              <X className="mr-1 h-3.5 w-3.5" />
              {t("reviewCenter.bookOptimization.rejectAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid="book-opt-diff-accept"
              onClick={() => {
                onClose()
                onRequestAccept(draft.chapterNumber, draft.status === "manual_review")
              }}
            >
              <Check className="mr-1 h-3.5 w-3.5" />
              {draft.status === "manual_review"
                ? t("reviewCenter.bookOptimization.acceptManualSingle")
                : t("reviewCenter.bookOptimization.acceptSingle")}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function BookOptimizationConfirmBar({
  pendingConfirm,
  readyCount,
  manualReviewCount,
  onCancel,
  onExecute,
}: {
  pendingConfirm: NonNullable<BookOptimizationConfirmKind>
  readyCount: number
  manualReviewCount: number
  onCancel: () => void
  onExecute: () => void
}) {
  const { t } = useTranslation()
  const titleId = useId()
  const descId = useId()
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  useEffect(() => {
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelBtnRef.current?.focus()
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
      prevFocused?.focus?.()
    }
  }, [])

  const isDestructive =
    pendingConfirm === "discard" ||
    (typeof pendingConfirm === "object" && pendingConfirm.kind === "reject_single")

  const message =
    pendingConfirm === "accept_ready"
      ? t("reviewCenter.bookOptimization.confirmAcceptReady", { count: readyCount })
      : pendingConfirm === "accept_with_manual"
        ? t("reviewCenter.bookOptimization.confirmAcceptWithManual", { count: readyCount + manualReviewCount })
        : pendingConfirm === "discard"
          ? t("reviewCenter.bookOptimization.confirmDiscard")
          : pendingConfirm.kind === "accept_single"
            ? pendingConfirm.allowManualReview
              ? t("reviewCenter.bookOptimization.confirmAcceptSingleManual", { chapter: pendingConfirm.chapterNumber })
              : t("reviewCenter.bookOptimization.confirmAcceptSingle", { chapter: pendingConfirm.chapterNumber })
            : t("reviewCenter.bookOptimization.confirmRejectSingle", { chapter: pendingConfirm.chapterNumber })

  return (
    <div
      role="alertdialog"
      data-inline-alert="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-testid="book-opt-confirm-bar"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div id={titleId} className="font-semibold text-warning-foreground">
          {t("reviewCenter.bookOptimization.confirmTitle")}
        </div>
        <p id={descId} className="text-warning-foreground">
          {message}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button
          ref={cancelBtnRef}
          type="button"
          size="sm"
          variant="ghost"
          data-testid="book-opt-confirm-cancel"
          onClick={onCancel}
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={isDestructive ? "destructive" : "default"}
          data-testid="book-opt-confirm-execute"
          onClick={onExecute}
        >
          {t("common.confirm")}
        </Button>
      </div>
    </div>
  )
}

const DraftChapterRow = memo(function DraftChapterRow({
  chapterNumber,
  entry,
  draft,
  busy,
  onPreviewDraft,
  onRequestConfirm,
}: {
  chapterNumber: number
  entry: BookOptimizationState["perChapter"][number] | undefined
  draft: BookOptimizationDraftArtifact | undefined
  busy: boolean
  onPreviewDraft: (draft: BookOptimizationDraftArtifact) => void
  onRequestConfirm: (kind: BookOptimizationConfirmKind) => void
}) {
  const { t } = useTranslation()
  const status = entry?.status ?? "pending"
  const canReviewDraft = Boolean(draft && (status === "ready" || status === "manual_review"))

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">#{chapterNumber} {draft?.title ?? ""}</span>
          <span className={`rounded border px-1.5 py-0.5 text-xs ${statusBadgeClass(status)}`}>
            {t(`reviewCenter.bookOptimization.status.${status}`)}
          </span>
          {entry?.before?.sixDimMedian !== undefined && (
            <span className="tabular-nums text-muted-foreground">
              P2: {entry.before.sixDimMedian.toFixed(2)} → {(entry.after?.sixDimMedian ?? entry.before.sixDimMedian).toFixed(2)}
            </span>
          )}
          {entry?.before && (
            <span className="tabular-nums text-muted-foreground">
              AI: {entry.before.slopPenalty.toFixed(1)} → {(entry.after?.slopPenalty ?? entry.before.slopPenalty).toFixed(1)}
            </span>
          )}
          {entry?.ingestStatus && (
            <span className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
              {t(`reviewCenter.bookOptimization.ingest.${entry.ingestStatus}`)}
            </span>
          )}
        </div>
        {entry?.lastError && <p className="text-destructive">{entry.lastError}</p>}
        {entry?.after?.failedReasons && entry.after.failedReasons.length > 0 && (
          <p className="truncate text-muted-foreground">
            {entry.after.failedReasons.join(t("reviewCenter.bookOptimization.listSeparator"))}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {draft && (
          <Button type="button" size="sm" variant="outline" onClick={() => onPreviewDraft(draft)}>
            <Eye className="mr-1 h-3.5 w-3.5" />
            {t("reviewCenter.bookOptimization.viewDiff")}
          </Button>
        )}
        {canReviewDraft && (
          <>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid={`book-opt-accept-single-${chapterNumber}`}
              onClick={() =>
                onRequestConfirm({
                  kind: "accept_single",
                  chapterNumber,
                  allowManualReview: status === "manual_review",
                })
              }
            >
              {t("reviewCenter.bookOptimization.acceptSingle")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              data-testid={`book-opt-reject-single-${chapterNumber}`}
              onClick={() => onRequestConfirm({ kind: "reject_single", chapterNumber })}
            >
              {t("reviewCenter.bookOptimization.rejectAction")}
            </Button>
          </>
        )}
      </div>
    </div>
  )
})

function filterOptimizationChapterNumbers(
  state: BookOptimizationState | null,
  stageFilter: BookOptimizationStageFilter,
  conflictSet: ReadonlySet<number>,
): number[] {
  if (!state) return []
  const nums = new Set<number>([...state.queue, ...Object.keys(state.perChapter).map(Number)])
  const sorted = [...nums].filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
  if (stageFilter === "ready") return sorted.filter((n) => state.perChapter[n]?.status === "ready")
  if (stageFilter === "manual") return sorted.filter((n) => state.perChapter[n]?.status === "manual_review")
  if (stageFilter === "conflicts") {
    return sorted.filter((n) => conflictSet.has(n) || state.perChapter[n]?.status === "failed")
  }
  return sorted
}

export function BookOptimizationDraftList({
  preflight,
  state,
  drafts,
  lastAcceptResult,
  busy,
  readyCount,
  manualReviewCount,
  previewDraft,
  pendingConfirm,
  stageFilter = "all",
  onPreviewDraft,
  onRequestConfirm,
  onAcceptChapters,
  onRejectChapter,
  onDiscardBatch,
}: BookOptimizationDraftListProps) {
  const { t } = useTranslation()
  const draftByChapter = useMemo(() => {
    const map = new Map<number, BookOptimizationDraftArtifact>()
    for (const draft of drafts) map.set(draft.chapterNumber, draft)
    return map
  }, [drafts])

  const conflictSet = useMemo(
    () => new Set((lastAcceptResult?.conflicts ?? []).map((c) => c.chapterNumber)),
    [lastAcceptResult?.conflicts],
  )

  const chapterNumbers = useMemo(
    () => filterOptimizationChapterNumbers(state, stageFilter, conflictSet),
    [conflictSet, stageFilter, state],
  )

  return (
    <div className="space-y-4">
      {preflight && stageFilter === "all" && <PreflightDiagnosticSection preflight={preflight} />}

      {lastAcceptResult && lastAcceptResult.conflicts.length > 0 && (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {t("reviewCenter.bookOptimization.acceptConflictAlert", {
            chapters: lastAcceptResult.conflicts.map((c) => `#${c.chapterNumber}`).join(", "),
          })}
        </div>
      )}

      {state && chapterNumbers.length > 0 && (
        <section className="editorial-paper-sheet space-y-3 p-5 sm:p-6" data-testid="book-opt-draft-list">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {t("reviewCenter.bookOptimization.resultsTitle", { count: chapterNumbers.length })}
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              {readyCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  className="rounded-full"
                  data-testid="book-opt-accept-ready-btn"
                  onClick={() => onRequestConfirm("accept_ready")}
                >
                  <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                  {t("reviewCenter.bookOptimization.acceptAllReady", { count: readyCount })}
                </Button>
              )}
              {manualReviewCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  className="rounded-full"
                  onClick={() => onRequestConfirm("accept_with_manual")}
                >
                  {t("reviewCenter.bookOptimization.acceptWithManual", { count: readyCount + manualReviewCount })}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                className="rounded-full"
                onClick={() => onRequestConfirm("discard")}
              >
                <Trash2 className="mr-1 h-3.5 w-3.5" />
                {t("reviewCenter.bookOptimization.discardBatch")}
              </Button>
            </div>
          </div>

          {pendingConfirm && (
            <BookOptimizationConfirmBar
              pendingConfirm={pendingConfirm}
              readyCount={readyCount}
              manualReviewCount={manualReviewCount}
              onCancel={() => onRequestConfirm(null)}
              onExecute={() => {
                if (pendingConfirm === "accept_ready") onAcceptChapters(undefined, false)
                else if (pendingConfirm === "accept_with_manual") onAcceptChapters(undefined, true)
                else if (pendingConfirm === "discard") onDiscardBatch()
                else if (pendingConfirm.kind === "accept_single") {
                  onAcceptChapters([pendingConfirm.chapterNumber], pendingConfirm.allowManualReview)
                } else {
                  onRequestConfirm(null)
                  onRejectChapter(pendingConfirm.chapterNumber)
                }
              }}
            />
          )}

          <div className="divide-y divide-border/60 border-t border-border/65">
            {chapterNumbers.map((chapterNumber) => (
              <DraftChapterRow
                key={chapterNumber}
                chapterNumber={chapterNumber}
                entry={state.perChapter[chapterNumber]}
                draft={draftByChapter.get(chapterNumber)}
                busy={busy}
                onPreviewDraft={onPreviewDraft}
                onRequestConfirm={onRequestConfirm}
              />
            ))}
          </div>
        </section>
      )}

      <DraftDiffDialog
        draft={previewDraft}
        entryStatus={previewDraft ? state?.perChapter[previewDraft.chapterNumber]?.status : undefined}
        busy={busy}
        onClose={() => onPreviewDraft(null)}
        onRequestAccept={(chapterNumber, allowManualReview) =>
          onRequestConfirm({ kind: "accept_single", chapterNumber, allowManualReview })
        }
        onRequestReject={(chapterNumber) => onRequestConfirm({ kind: "reject_single", chapterNumber })}
      />
    </div>
  )
}
