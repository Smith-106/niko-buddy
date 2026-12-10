// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import {
  THRILL_CHECKPOINT_LABELS,
  THRILL_CHECKPOINT_ORDER,
  thrilAckChapterKey,
  type ThrillCheckStatus,
} from "@/lib/novel/director"
import { formatMeasurementFingerprintSummary } from "@/lib/novel/pipeline"
import type { MeasurementFingerprint } from "@/lib/novel/pipeline"

function statusGlyph(status: ThrillCheckStatus): string {
  if (status === "pass") return "✓"
  if (status === "fail") return "!"
  return "?"
}

export interface ReviewDiagnosticsDisclosureProps {
  outlineThrillSoftGateEnabled: boolean
  selectedChapterNumber: number | null
  thrilAcknowledged: boolean
  thrilLiveStatus: {
    fix1Blocked: boolean
    allStructuralOk: boolean
    unknownCount: number
    results: Array<{ id: string; status: ThrillCheckStatus; label: string; evidence?: string }>
  }
  measurementFingerprint?: MeasurementFingerprint | null
  onToggleAck: () => void
}

function OutlineThrillLiveSection({
  outlineThrillSoftGateEnabled,
  selectedChapterNumber,
  thrilAcknowledged,
  thrilLiveStatus,
  onToggleAck,
}: Omit<ReviewDiagnosticsDisclosureProps, "measurementFingerprint">) {
  const { t } = useTranslation()
  const checkpointRows =
    thrilLiveStatus.results.length > 0
      ? thrilLiveStatus.results
      : THRILL_CHECKPOINT_ORDER.map((id) => ({
          id,
          status: "unknown" as ThrillCheckStatus,
          label: THRILL_CHECKPOINT_LABELS[id],
        }))

  return (
    <div data-testid="outline-thril-soft-gate-live">
      <div className="mb-1 px-1 text-xs font-semibold text-muted-foreground">
        {t("novel.settings.outlineThrillLiveStatusTitle")}
      </div>
      <p className="mb-2 px-1 text-xs leading-4 text-muted-foreground">
        {t("novel.settings.outlineThrillLiveStatusHint")}
      </p>
      {!outlineThrillSoftGateEnabled ? (
        <p className="px-1 text-xs text-muted-foreground">
          {`${t("novel.settings.outlineThrillSoftGateEnabled")}: ${t("common.off")}`}
        </p>
      ) : (
        <>
          <div className="mb-1 flex flex-wrap gap-1 px-1 text-xs">
            {thrilLiveStatus.fix1Blocked ? (
              <span className="rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-destructive">
                {t("novel.settings.outlineThrillFix1Blocked")}
              </span>
            ) : thrilLiveStatus.allStructuralOk ? (
              <span className="rounded border border-success/30 bg-success/10 px-1.5 py-0.5 text-success-foreground">
                {t("novel.settings.outlineThrillAllOk")}
              </span>
            ) : thrilLiveStatus.unknownCount > 0 ? (
              <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-muted-foreground">
                {t("novel.settings.outlineThrillPending")}
              </span>
            ) : null}
          </div>
          <ul className="space-y-1 px-1 text-xs leading-4 text-muted-foreground">
            {checkpointRows.map((row) => (
              <li key={row.id} className="flex gap-1.5" data-status={row.status}>
                <span
                  className={`shrink-0 font-mono ${
                    row.status === "pass"
                      ? "text-success-foreground"
                      : row.status === "fail"
                        ? "text-destructive"
                        : "text-muted-foreground"
                  }`}
                  aria-hidden
                >
                  {statusGlyph(row.status)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-foreground/90">{row.label}</span>
                  {"evidence" in row && row.evidence ? (
                    <details className="mt-0.5 text-xs text-muted-foreground">
                      <summary className="cursor-pointer">{t("common.techDetails")}</summary>
                      <span className="block font-mono">{row.evidence}</span>
                    </details>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="mt-2 px-1">
        <button
          type="button"
          onClick={onToggleAck}
          className={`w-full rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            thrilAcknowledged
              ? "border-success/40 bg-success/10 text-success-foreground"
              : "border-input bg-background text-muted-foreground qm-hover"
          }`}
          aria-pressed={thrilAcknowledged}
          aria-label={
            thrilAcknowledged
              ? t("novel.settings.outlineThrillAckDone", {
                  chapter: thrilAckChapterKey(selectedChapterNumber),
                })
              : t("novel.settings.outlineThrillAckButton")
          }
        >
          {thrilAcknowledged
            ? t("novel.settings.outlineThrillAckDone", {
                chapter: thrilAckChapterKey(selectedChapterNumber),
              })
            : t("novel.settings.outlineThrillAckButton")}
        </button>
        <p className="mt-1 text-xs leading-4 text-muted-foreground">
          {t("novel.settings.outlineThrillAckHint")}
        </p>
      </div>
    </div>
  )
}

function MeasurementFingerprintSection({
  measurementFingerprint,
}: {
  measurementFingerprint?: MeasurementFingerprint | null
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="measurement-fingerprint-sidebar">
      <div className="mb-1 px-1 text-xs font-semibold text-muted-foreground">
        {t("reviewCenter.measurementFingerprintTitle")}
      </div>
      <p className="mb-2 px-1 text-xs leading-4 text-muted-foreground">
        {t("reviewCenter.measurementFingerprintHint")}
      </p>
      {measurementFingerprint ? (
        <div className="mx-1 rounded-md border border-border/60 bg-muted/30 px-2 py-2">
          <p className="break-all font-mono text-xs leading-4 text-muted-foreground">
            {formatMeasurementFingerprintSummary(measurementFingerprint)}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1 text-xs tabular-nums text-muted-foreground">
            <span className="rounded border px-1 py-0.5">
              outline {measurementFingerprint.shape?.outlineChars ?? 0}
            </span>
            <span className="rounded border px-1 py-0.5">
              ex {measurementFingerprint.shape?.styleExemplarCount ?? 0}
            </span>
            <span className="rounded border px-1 py-0.5">
              recent {measurementFingerprint.shape?.recentChapterCount ?? 0}
            </span>
            {measurementFingerprint.packKind ? (
              <span
                className="max-w-[140px] truncate rounded border px-1 py-0.5"
                title={measurementFingerprint.packKind}
              >
                {measurementFingerprint.packKind}
              </span>
            ) : null}
          </div>
        </div>
      ) : (
        <p className="px-1 text-xs text-muted-foreground">
          {t("reviewCenter.measurementFingerprintEmpty")}
        </p>
      )}
    </div>
  )
}

export function ReviewDiagnosticsDisclosure(props: ReviewDiagnosticsDisclosureProps) {
  const { t } = useTranslation()
  return (
    <details
      data-testid="review-diagnostics-disclosure"
      className="mb-3 rounded-lg border border-border/65 bg-muted/20 px-2 py-1.5 text-xs"
    >
      <summary className="cursor-pointer select-none px-1 py-1 font-semibold text-muted-foreground hover:text-foreground">
        {t("reviewCenter.diagnosticsDisclosureTitle")}
      </summary>
      <div className="mt-2 space-y-3 border-t border-border/55 pt-2">
        <OutlineThrillLiveSection
          outlineThrillSoftGateEnabled={props.outlineThrillSoftGateEnabled}
          selectedChapterNumber={props.selectedChapterNumber}
          thrilAcknowledged={props.thrilAcknowledged}
          thrilLiveStatus={props.thrilLiveStatus}
          onToggleAck={props.onToggleAck}
        />
        <MeasurementFingerprintSection measurementFingerprint={props.measurementFingerprint} />
      </div>
    </details>
  )
}
