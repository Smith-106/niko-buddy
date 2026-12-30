// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Draft-first 逐块审阅（Inline Hunk Diff）面板。
 *
 * 允许作者逐块选择「接受草稿改动 / 保留原正式章」，并将合并结果安全保存为
 * 新的待审阅草稿（经 `onSaveMergedDraft` → `.novel/drafts/`），绝不绕过
 * 两步确认直接覆写正式章。
 */

import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, CheckCheck, Copy, RotateCcw, Save } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  applyHunkDecisions,
  buildDiffHunks,
  summarizeHunkDecisions,
  type ChangeDiffHunk,
  type HunkDecision,
} from "@/lib/novel/review"
import { toErrorMessage } from "@/lib/utils"

export interface DraftHunkDiffPanelProps {
  readonly original: string
  readonly modified: string
  readonly onSaveMergedDraft?: (mergedContent: string) => void | Promise<void>
}

function HunkChangeCard({
  hunk,
  index,
  decision,
  onChangeDecision,
}: {
  readonly hunk: ChangeDiffHunk
  readonly index: number
  readonly decision: HunkDecision
  readonly onChangeDecision: (hunkId: string, next: HunkDecision) => void
}) {
  const { t } = useTranslation()
  const accepted = decision === "accept"
  return (
    <section
      data-testid={`draft-hunk-card-${hunk.id}`}
      data-hunk-decision={decision}
      className={`overflow-hidden rounded-lg border text-xs transition-colors ${
        accepted ? "border-success/50 bg-card" : "border-border bg-muted/30"
      }`}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-3 py-1.5">
        <span className="font-medium text-foreground">
          {t("mainControl.draftHunkLabel", {
            index: index + 1,
            line: hunk.modifiedStartLine,
          })}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid={`draft-hunk-accept-${hunk.id}`}
            aria-pressed={accepted}
            onClick={() => onChangeDecision(hunk.id, "accept")}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[0.6875rem] font-medium transition-colors ${
              accepted
                ? "border-success/60 bg-success/15 text-success-foreground"
                : "border-border bg-background text-muted-foreground hover:text-foreground"
            }`}
          >
            <Check className="h-3 w-3" aria-hidden="true" />
            {t("mainControl.draftHunkAccept")}
          </button>
          <button
            type="button"
            data-testid={`draft-hunk-reject-${hunk.id}`}
            aria-pressed={!accepted}
            onClick={() => onChangeDecision(hunk.id, "reject")}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[0.6875rem] font-medium transition-colors ${
              !accepted
                ? "border-warning/60 bg-warning/15 text-warning-foreground"
                : "border-border bg-background text-muted-foreground hover:text-foreground"
            }`}
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            {t("mainControl.draftHunkReject")}
          </button>
        </div>
      </header>
      <div className="divide-y divide-border/40 font-sans text-sm leading-[1.75]">
        {hunk.originalLines.length > 0 ? (
          <div className={`px-3 py-1.5 ${!accepted ? "bg-background font-medium text-foreground" : "bg-destructive/10 text-destructive/90 line-through"}`}>
            {hunk.originalLines.map((line, idx) => (
              <div key={idx} className="whitespace-pre-wrap break-words">- {line}</div>
            ))}
          </div>
        ) : null}
        {hunk.modifiedLines.length > 0 ? (
          <div className={`px-3 py-1.5 ${accepted ? "bg-success/10 text-success-foreground" : "bg-muted/20 text-muted-foreground line-through opacity-60"}`}>
            {hunk.modifiedLines.map((line, idx) => (
              <div key={idx} className="whitespace-pre-wrap break-words">+ {line}</div>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  )
}

export function DraftHunkDiffPanel({
  original,
  modified,
  onSaveMergedDraft,
}: DraftHunkDiffPanelProps) {
  const { t } = useTranslation()
  const hunks = useMemo(() => buildDiffHunks(original, modified), [original, modified])
  const changeHunks = useMemo(
    () => hunks.filter((h): h is ChangeDiffHunk => h.kind === "change"),
    [hunks],
  )
  const [decisions, setDecisions] = useState<Record<string, HunkDecision>>({})
  const [saving, setSaving] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [statusIsError, setStatusIsError] = useState(false)

  const summary = useMemo(() => summarizeHunkDecisions(hunks, decisions, "accept"), [hunks, decisions])
  const mergedContent = useMemo(() => applyHunkDecisions(hunks, decisions, "accept"), [hunks, decisions])

  const setAllDecisions = (next: HunkDecision) => {
    const map: Record<string, HunkDecision> = {}
    for (const hunk of changeHunks) {
      map[hunk.id] = next
    }
    setDecisions(map)
    setStatusMessage(null)
    setStatusIsError(false)
  }

  const handleSaveMerged = async () => {
    if (!onSaveMergedDraft || saving) return
    setSaving(true)
    setStatusMessage(null)
    setStatusIsError(false)
    try {
      await onSaveMergedDraft(mergedContent)
      setStatusMessage(t("mainControl.draftHunkSavedAsDraft"))
    } catch (err) {
      setStatusIsError(true)
      setStatusMessage(t("mainControl.draftHunkSaveFailed", { message: toErrorMessage(err) }))
    } finally {
      setSaving(false)
    }
  }

  const handleCopyMerged = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return
    try {
      await navigator.clipboard.writeText(mergedContent)
      setStatusIsError(false)
      setStatusMessage(t("mainControl.draftHunkCopied"))
    } catch (err) {
      setStatusIsError(true)
      setStatusMessage(toErrorMessage(err))
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5" data-testid="draft-hunk-diff-panel">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-3 py-2 text-xs">
        <span data-testid="draft-hunk-summary" className="font-medium text-foreground">
          {t("mainControl.draftHunkSummary", {
            total: summary.total,
            accepted: summary.accepted,
            rejected: summary.rejected,
          })}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="outline" size="sm" data-testid="draft-hunk-accept-all" onClick={() => setAllDecisions("accept")}>
            <CheckCheck className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("mainControl.draftHunkAcceptAll")}
          </Button>
          <Button type="button" variant="outline" size="sm" data-testid="draft-hunk-reject-all" onClick={() => setAllDecisions("reject")}>
            <RotateCcw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("mainControl.draftHunkRejectAll")}
          </Button>
          <Button type="button" variant="outline" size="sm" data-testid="draft-hunk-copy-merged" onClick={() => void handleCopyMerged()}>
            <Copy className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("mainControl.draftHunkCopyMerged")}
          </Button>
          {onSaveMergedDraft ? (
            <Button
              type="button"
              size="sm"
              disabled={saving}
              data-testid="draft-hunk-save-merged"
              onClick={() => void handleSaveMerged()}
            >
              <Save className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("mainControl.draftHunkSaveMerged")}
            </Button>
          ) : null}
        </div>
      </div>

      {statusMessage ? (
        <p
          role={statusIsError ? "alert" : "status"}
          data-testid="draft-hunk-status"
          className={`rounded border px-2.5 py-1.5 text-xs ${
            statusIsError
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-success/40 bg-success/10 text-success-foreground"
          }`}
        >
          {statusMessage}
        </p>
      ) : null}

      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-0.5">
        {changeHunks.map((hunk, idx) => (
          <HunkChangeCard
            key={hunk.id}
            hunk={hunk}
            index={idx}
            decision={decisions[hunk.id] ?? "accept"}
            onChangeDecision={(hunkId, next) => {
              setDecisions((prev) => ({ ...prev, [hunkId]: next }))
              setStatusMessage(null)
              setStatusIsError(false)
            }}
          />
        ))}
      </div>
    </div>
  )
}
