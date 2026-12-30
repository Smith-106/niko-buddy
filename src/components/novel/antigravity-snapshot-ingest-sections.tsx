// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Pure ASCII / i18n-only UI sections and summary collectors extracted from
 * antigravity-snapshot-ingest-dialog.tsx so every function stays <= 150 lines.
 */

import type { TFunction } from "i18next"
import { AlertTriangle, CheckCircle2, FileJson, Loader2, Sparkles } from "lucide-react"
import type { CommitInteractiveSnapshotResult, PreparedInteractiveChapterSnapshot } from "@/lib/novel/memory"

export interface FormalChapterCandidateSummary {
  chapterNumber: number
  path: string
  title: string
}

export function collectPartialCommitDetails(params: {
  committedIngest: CommitInteractiveSnapshotResult["ingestResult"] | null
  committedMemoryStatus: CommitInteractiveSnapshotResult["memoryStatus"] | null
  effectiveCanonOutcome: NonNullable<CommitInteractiveSnapshotResult["ingestResult"]>["canonOutcome"] | undefined
  t: TFunction
}): string[] {
  const { committedIngest, committedMemoryStatus, effectiveCanonOutcome, t } = params
  const partialDetails: string[] = []
  if (!committedIngest || !committedMemoryStatus) return partialDetails

  const factsStoreFailed = Boolean(committedIngest.factsStoreFailed || committedMemoryStatus.factsStoreFailed)
  const ledgerSaveFailed = Boolean(committedIngest.ledgerSaveFailed || committedMemoryStatus.ledgerSaveFailed)
  const failedProjections = Array.from(new Set([...(committedIngest.failedProjections ?? []), ...(committedMemoryStatus.failedProjections ?? [])]))
  const pendingProjections = Array.from(new Set([...(committedIngest.pendingProjections ?? []), ...(committedMemoryStatus.pendingProjections ?? [])]))
  const canonFailed = effectiveCanonOutcome?.status === "failed"
  const canonUnreconciled = Boolean(
    effectiveCanonOutcome?.status === "completed" &&
      ((effectiveCanonOutcome.report?.queued ?? 0) > 0 || effectiveCanonOutcome.report?.reconcile?.consistent === false),
  )

  if (factsStoreFailed) partialDetails.push(t("antigravityAcp.snapshotIngest.result.factsStoreFailed"))
  if (ledgerSaveFailed) partialDetails.push(t("mainControl.draftIngestLedgerFailed"))
  if (failedProjections.length > 0) {
    partialDetails.push(t("antigravityAcp.snapshotIngest.result.failedProjections", { list: failedProjections.join(", ") }))
  }
  if (pendingProjections.length > 0) {
    partialDetails.push(t("mainControl.draftIngestPending", { projections: pendingProjections.join(", ") }))
  }
  if (committedIngest.projectionError) {
    partialDetails.push(t("antigravityAcp.snapshotIngest.result.projectionError", {
      stage: committedIngest.projectionError.stage,
      message: committedIngest.projectionError.message,
    }))
  }
  if (canonFailed) {
    const reason = effectiveCanonOutcome.reason?.trim()
    partialDetails.push(reason ? `${t("mainControl.draftIngestCanonFailed")} (${reason})` : t("mainControl.draftIngestCanonFailed"))
  }
  if (canonUnreconciled && effectiveCanonOutcome?.status === "completed") {
    partialDetails.push(t("mainControl.draftIngestCanonUnreconciled", { queued: effectiveCanonOutcome.report?.queued ?? 0 }))
  }
  if (committedMemoryStatus.ingest !== "ok" && partialDetails.length === 0) {
    if (committedMemoryStatus.failReason === "ingest_error") {
      partialDetails.push(t("mainControl.draftIngestUnexpectedError"))
    } else if (committedMemoryStatus.ingest === "failed") {
      const reason = !committedMemoryStatus.failReason || committedMemoryStatus.failReason === "memory_incomplete"
        ? t("mainControl.draftIngestMissingEvidence")
        : committedMemoryStatus.failReason
      partialDetails.push(t("mainControl.draftIngestFailed", { reason }))
    } else {
      const reason = !committedMemoryStatus.failReason || committedMemoryStatus.failReason === "memory_incomplete"
        ? `${t("mainControl.draftIngestMissingEvidence")} (${committedMemoryStatus.ingest})`
        : `${committedMemoryStatus.failReason} (${committedMemoryStatus.ingest})`
      partialDetails.push(t("mainControl.draftIngestIncomplete", { reason }))
    }
  }
  return partialDetails
}

export function SnapshotIngestStep1Section(props: {
  t: TFunction
  chapterSelectId: string
  candidates: FormalChapterCandidateSummary[]
  selectedPath: string
  selectedCandidate: FormalChapterCandidateSummary | null
  validating: boolean
  committing: boolean
  onSelectPath: (path: string) => void
  onPrefillPrompt: () => void
}) {
  const { t, candidates, selectedPath, selectedCandidate, validating, committing } = props
  return (
    <section className="space-y-2 rounded-md border border-border/60 bg-muted/15 p-3">
      <div className="font-medium text-foreground">{t("antigravityAcp.snapshotIngest.step1Title")}</div>
      {candidates.length === 0 ? (
        <p role="status" data-testid="snapshot-ingest-no-chapters" className="rounded border border-dashed border-border/70 px-3 py-2 text-muted-foreground">
          {t("antigravityAcp.snapshotIngest.noChapters")}
        </p>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={props.chapterSelectId} className="font-medium text-muted-foreground">
              {t("antigravityAcp.snapshotIngest.chapterLabel")}
            </label>
            <select
              id={props.chapterSelectId} value={selectedPath} disabled={validating || committing}
              onChange={(e) => props.onSelectPath(e.target.value)} data-testid="snapshot-ingest-chapter-select"
              className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-xs"
            >
              {candidates.map((cand) => (
                <option key={cand.path} value={cand.path}>
                  {t("antigravityAcp.snapshotIngest.chapterOption", { chapter: cand.chapterNumber, title: cand.title })}
                </option>
              ))}
            </select>
            <button
              type="button" disabled={!selectedCandidate || committing} onClick={props.onPrefillPrompt}
              data-testid="snapshot-ingest-prefill-btn"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("antigravityAcp.snapshotIngest.prefillBtn")}</span>
            </button>
          </div>
          <p className="text-[0.6875rem] text-muted-foreground">{t("antigravityAcp.snapshotIngest.prefillHint")}</p>
        </div>
      )}
    </section>
  )
}

export function SnapshotIngestStep2Section(props: {
  t: TFunction
  jsonInputId: string
  projectPath: string
  selectedCandidate: FormalChapterCandidateSummary | null
  rawJsonText: string
  validating: boolean
  committing: boolean
  onJsonChange: (text: string) => void
  onValidate: () => void
}) {
  const { t, projectPath, selectedCandidate, rawJsonText, validating, committing } = props
  return (
    <section className="space-y-2 rounded-md border border-border/60 bg-muted/15 p-3">
      <div className="font-medium text-foreground">{t("antigravityAcp.snapshotIngest.step2Title")}</div>
      <label htmlFor={props.jsonInputId} className="block text-[0.6875rem] text-muted-foreground">
        {t("antigravityAcp.snapshotIngest.jsonLabel")}
      </label>
      <textarea
        id={props.jsonInputId} rows={6} value={rawJsonText} disabled={committing}
        onChange={(e) => props.onJsonChange(e.target.value)}
        placeholder={t("antigravityAcp.snapshotIngest.jsonPlaceholder")}
        data-testid="snapshot-ingest-json-input"
        className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-2 font-mono text-xs text-foreground"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={!projectPath.trim() || !selectedCandidate || !rawJsonText.trim() || validating || committing}
          aria-busy={validating} onClick={props.onValidate} data-testid="snapshot-ingest-validate-btn"
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-secondary px-3 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 disabled:pointer-events-none disabled:opacity-50"
        >
          {validating ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <FileJson className="h-3.5 w-3.5" aria-hidden="true" />}
          <span>{validating ? t("antigravityAcp.snapshotIngest.validating") : t("antigravityAcp.snapshotIngest.validateBtn")}</span>
        </button>
      </div>
    </section>
  )
}

function SnapshotPreviewListBlock(props: { label: string; items: readonly string[]; emptyText: string; keyPrefix: string }) {
  return (
    <div>
      <div className="font-medium text-muted-foreground">{props.label}</div>
      {props.items.length > 0 ? (
        <ul className="mt-0.5 list-inside list-disc space-y-0.5 text-foreground">
          {props.items.map((item, idx) => (
            <li key={`${props.keyPrefix}-${idx}`} className="break-words">{item}</li>
          ))}
        </ul>
      ) : (
        <p className="mt-0.5 text-muted-foreground">{props.emptyText}</p>
      )}
    </div>
  )
}

export function SnapshotIngestPreviewSection(props: {
  t: TFunction
  chapterNumber: number
  chapterPath: string
  prepared: PreparedInteractiveChapterSnapshot
}) {
  const { t, prepared } = props
  const snapshot = prepared.snapshot
  const emptyText = t("antigravityAcp.snapshotIngest.preview.emptyValue")
  const previewValidationWarnings = prepared.validationWarnings ?? []
  const previewDegradedNotices = prepared.warnings ?? []
  return (
    <section data-testid="snapshot-ingest-preview" className="space-y-2.5 rounded-md border border-border bg-card p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-2">
        <span className="font-semibold text-foreground">{t("antigravityAcp.snapshotIngest.preview.heading", { chapter: props.chapterNumber })}</span>
        <span className="font-mono text-[0.6875rem] text-muted-foreground">{props.chapterPath}</span>
      </div>
      <div>
        <div className="font-medium text-muted-foreground">{t("antigravityAcp.snapshotIngest.preview.summaryLabel")}</div>
        <p className="mt-0.5 whitespace-pre-wrap break-words text-foreground">{snapshot.summary.trim() || emptyText}</p>
      </div>
      <div>
        <div className="font-medium text-muted-foreground">{t("antigravityAcp.snapshotIngest.preview.charactersLabel", { count: snapshot.characters.length })}</div>
        {snapshot.characters.length > 0 ? (
          <div className="mt-1 flex flex-wrap gap-1">
            {snapshot.characters.map((name, idx) => (
              <span key={`${name}-${idx}`} className="rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] text-foreground">{name}</span>
            ))}
          </div>
        ) : (
          <p className="mt-0.5 text-muted-foreground">{emptyText}</p>
        )}
      </div>
      <SnapshotPreviewListBlock label={t("antigravityAcp.snapshotIngest.preview.canonFactsLabel", { count: snapshot.newCanonFacts.length })} items={snapshot.newCanonFacts} emptyText={emptyText} keyPrefix="canon" />
      <SnapshotPreviewListBlock label={t("antigravityAcp.snapshotIngest.preview.foreshadowingLabel", { count: snapshot.foreshadowingChanges.length })} items={snapshot.foreshadowingChanges} emptyText={emptyText} keyPrefix="foreshadow" />
      <SnapshotPreviewListBlock label={t("antigravityAcp.snapshotIngest.preview.timelineLabel", { count: snapshot.timelineEvents.length })} items={snapshot.timelineEvents} emptyText={emptyText} keyPrefix="timeline" />
      {previewValidationWarnings.length > 0 && (
        <div className="rounded border border-warning/40 bg-warning/10 p-2 text-warning-foreground">
          <div className="font-medium">{t("antigravityAcp.snapshotIngest.preview.warningsLabel", { count: previewValidationWarnings.length })}</div>
          <ul className="mt-1 list-inside list-disc space-y-0.5">
            {previewValidationWarnings.map((warn, idx) => (<li key={`warn-${idx}`} className="break-words">[{warn.type}] {warn.message}</li>))}
          </ul>
        </div>
      )}
      {previewDegradedNotices.length > 0 && (
        <div className="rounded border border-border/60 bg-muted/30 p-2 text-muted-foreground">
          <div className="font-medium">{t("antigravityAcp.snapshotIngest.preview.degradedNoticesLabel", { count: previewDegradedNotices.length })}</div>
          <ul className="mt-1 list-inside list-disc space-y-0.5">
            {previewDegradedNotices.map((msg, idx) => (<li key={`notice-${idx}`} className="break-words">{msg}</li>))}
          </ul>
        </div>
      )}
    </section>
  )
}

export function SnapshotIngestResultBanner(props: {
  t: TFunction
  chapterNumber: number
  ingestStatus: string
  hasPartialCommitWarnings: boolean
  canonOutcomeLabel: string
  canonOutcomeDetail: string | null
  partialDetails: string[]
}) {
  const { t, hasPartialCommitWarnings, canonOutcomeLabel, canonOutcomeDetail, partialDetails } = props
  return (
    <div
      role="status" aria-live="polite" data-testid="snapshot-ingest-result"
      data-ingest-status={props.ingestStatus} data-partial-warnings={hasPartialCommitWarnings ? "true" : "false"}
      className={
        hasPartialCommitWarnings
          ? "space-y-1.5 rounded-md border border-warning/50 bg-warning/10 px-3 py-2.5 text-xs text-warning-foreground"
          : "space-y-1.5 rounded-md border border-success/40 bg-success/10 px-3 py-2.5 text-xs text-success-foreground"
      }
    >
      <div className="flex items-center gap-1.5 font-semibold">
        {hasPartialCommitWarnings ? <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" /> : <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />}
        <span>{t("antigravityAcp.snapshotIngest.result.committedTitle", { chapter: props.chapterNumber })}</span>
      </div>
      <div>
        {t("antigravityAcp.snapshotIngest.result.canonOutcome", {
          outcome: canonOutcomeDetail ? `${canonOutcomeLabel} (${canonOutcomeDetail})` : canonOutcomeLabel,
        })}
      </div>
      {hasPartialCommitWarnings && (
        <div data-testid="snapshot-ingest-partial-warnings" className="mt-1 space-y-0.5 rounded border border-warning/40 bg-warning/15 px-2.5 py-1.5 text-warning-foreground">
          <div className="font-medium">{t("antigravityAcp.snapshotIngest.result.partialWarningsTitle")}</div>
          {partialDetails.map((detail, idx) => (<div key={`partial-${idx}`} className="break-words">{detail}</div>))}
        </div>
      )}
    </div>
  )
}
