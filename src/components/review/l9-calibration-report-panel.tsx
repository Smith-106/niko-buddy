// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { CheckCircle2, ShieldAlert } from "lucide-react"
import {
  evaluateTrackL9Readiness,
  type L9ReadinessInput,
  type L9ReadinessReport,
} from "@/lib/novel/review"
import { toErrorMessage } from "@/lib/utils"

function buildOfflineDemoInput(): L9ReadinessInput {
  const chapterBases: Array<[string, number]> = [
    ["ch-01", 9.1],
    ["ch-02", 9.2],
    ["ch-03", 9.3],
    ["ch-04", 9.4],
    ["ch-05", 9.5],
  ]
  const uniform = (v: number) => ({
    consistency: v,
    character: v,
    continuity: v,
    thrill: v,
    pacing: v,
    pull: v,
  })
  const samples = chapterBases.flatMap(([chapterId, base]) =>
    [0, 1, 2].flatMap((sampleIndex) => [
      { chapterId, judgeModel: "demo-judge-a", sampleIndex, scores: uniform(base) },
      {
        chapterId,
        judgeModel: "demo-judge-b",
        sampleIndex,
        scores: uniform(Number((base - 1.2).toFixed(2))),
      },
    ]),
  )
  return {
    samples,
    mechanicalGates: chapterBases.map(([chapterId]) => ({
      chapterId,
      consistencyPassed: true,
      antiAiPassed: true,
      fullContextWindow: true,
    })),
    anchors: Object.fromEntries(chapterBases.map(([chapterId, base]) => [chapterId, uniform(base)])),
    pairwiseComparisons: [
      { chapterA: "ch-05", chapterB: "ch-01", winner: "A", judgeModel: "demo-judge-a" },
      { chapterA: "ch-04", chapterB: "ch-02", winner: "A", judgeModel: "demo-judge-b" },
    ],
  }
}

function parseL9Payload(raw: string): { report: L9ReadinessReport | null; error: string | null } {
  const trimmed = raw.trim()
  if (!trimmed) return { report: null, error: null }
  try {
    const parsed = JSON.parse(trimmed) as Partial<L9ReadinessInput>
    if (!parsed || !Array.isArray(parsed.samples) || !Array.isArray(parsed.mechanicalGates)) {
      return { report: null, error: "JSON must include samples[] and mechanicalGates[]" }
    }
    return {
      report: evaluateTrackL9Readiness({
        samples: parsed.samples,
        mechanicalGates: parsed.mechanicalGates,
        anchors: parsed.anchors,
        pairwiseComparisons: parsed.pairwiseComparisons,
        thresholds: parsed.thresholds,
      }),
      error: null,
    }
  } catch (err) {
    return { report: null, error: toErrorMessage(err) }
  }
}

function L9ReportSummaryView({
  report,
  isDemoSample,
}: {
  report: L9ReadinessReport
  isDemoSample: boolean
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="l9-report-summary" className="flex flex-col gap-2.5">
      {isDemoSample ? (
        <div
          data-testid="l9-demo-banner"
          className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300"
        >
          {t("reviewCenter.l9Calibration.demoNotice")}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 p-2.5">
        <div className="flex items-center gap-1.5">
          {report.verdict === "PASS" ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" />
          ) : (
            <ShieldAlert className="h-4 w-4 text-destructive" aria-hidden="true" />
          )}
          <span data-testid="l9-verdict-badge" className="font-semibold text-foreground">
            {report.verdict}
          </span>
        </div>
        <div className="flex items-center gap-3 tabular-nums text-[11px] text-muted-foreground">
          <span data-testid="l9-book-median">
            {t("reviewCenter.l9Calibration.bookMedian")}:{" "}
            <strong className="text-foreground">{report.bookOverallMedian.toFixed(2)}</strong>
          </span>
          <span data-testid="l9-fingerprint" title={report.measurementFingerprint}>
            SHA-256: {report.measurementFingerprint.slice(0, 12)}
          </span>
        </div>
      </div>

      {report.blockReasons.length > 0 ? (
        <ul
          data-testid="l9-block-reasons"
          className="list-disc space-y-1 rounded-md border border-destructive/30 bg-destructive/5 py-2 pl-6 pr-2 text-[11px] text-destructive"
        >
          {report.blockReasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : null}

      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-md border border-border/80 p-2">
          <div className="font-medium text-muted-foreground">
            {t("reviewCenter.l9Calibration.rawAgreement")}
          </div>
          <div className="mt-1 space-y-0.5 tabular-nums text-[11px]">
            <div>ΔOverall: {report.rawAgreement.overallMedianDelta.toFixed(3)}</div>
            <div>MaxDimΔ: {report.rawAgreement.maxDimDelta.toFixed(3)}</div>
            <div>Kendall τ: {report.rawAgreement.minKendallTau.toFixed(3)}</div>
          </div>
        </div>
        <div className="rounded-md border border-border/80 p-2">
          <div className="font-medium text-muted-foreground">
            {t("reviewCenter.l9Calibration.calibratedAgreement")}
          </div>
          <div className="mt-1 space-y-0.5 tabular-nums text-[11px]">
            <div>ΔOverall: {report.calibratedAgreement.overallMedianDelta.toFixed(3)}</div>
            <div>MaxDimΔ: {report.calibratedAgreement.maxDimDelta.toFixed(3)}</div>
            <div>Kendall τ: {report.calibratedAgreement.minKendallTau.toFixed(3)}</div>
          </div>
        </div>
      </div>

      <div className="rounded-md border border-border/80 p-2">
        <div className="mb-1.5 font-medium text-muted-foreground">
          {t("reviewCenter.l9Calibration.chaptersTitle")} (
          {report.chapters.length})
        </div>
        <div className="space-y-1">
          {report.chapters.map((ch) => (
            <div
              key={ch.chapterId}
              data-testid={`l9-chapter-row-${ch.chapterId}`}
              className="flex items-center justify-between gap-2 rounded bg-muted/20 px-2 py-1 text-[11px] tabular-nums"
            >
              <span className="font-mono text-foreground">{ch.chapterId}</span>
              <span>
                P0:{ch.consistencyPassed ? "OK" : "FAIL"} · P1:{ch.antiAiPassed ? "OK" : "FAIL"} ·{" "}
                <strong>{ch.calibratedOverallMedian.toFixed(2)}</strong>
              </span>
            </div>
          ))}
        </div>
      </div>

      {report.pairwiseRanking.length > 0 ? (
        <div data-testid="l9-pairwise-ranking" className="rounded-md border border-border/80 p-2">
          <div className="mb-1.5 font-medium text-muted-foreground">
            {t("reviewCenter.l9Calibration.pairwiseTitle")}
          </div>
          <div className="space-y-1">
            {report.pairwiseRanking.map((entry, idx) => (
              <div
                key={entry.chapterId}
                className="flex items-center justify-between rounded bg-muted/20 px-2 py-1 text-[11px] tabular-nums"
              >
                <span>
                  #{idx + 1} {entry.chapterId}
                </span>
                <span>
                  W/L/T {entry.wins}/{entry.losses}/{entry.ties} · BT {entry.bradleyTerryScore.toFixed(2)}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

export interface L9CalibrationReportPanelProps {
  readonly initialJson?: string
}

/**
 * Track L9 跨模型判官校准只读审阅面板（纯本地零 LLM）。
 * 消费 `evaluateTrackL9Readiness`，展示门禁判定、跨评委一致性与 Bradley-Terry 排序。
 */
export function L9CalibrationReportPanel({ initialJson = "" }: L9CalibrationReportPanelProps) {
  const { t } = useTranslation()
  const [payloadText, setPayloadText] = useState(initialJson)
  const [isDemoSample, setIsDemoSample] = useState(false)

  const { report, error } = useMemo(() => parseL9Payload(payloadText), [payloadText])

  return (
    <div
      data-testid="l9-calibration-report-panel"
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            {t("reviewCenter.l9Calibration.title")}
          </h3>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {t("reviewCenter.l9Calibration.subtitle")}
          </p>
        </div>
        <button
          type="button"
          data-testid="l9-load-demo-btn"
          onClick={() => {
            setPayloadText(JSON.stringify(buildOfflineDemoInput(), null, 2))
            setIsDemoSample(true)
          }}
          className="shrink-0 rounded-md border border-border bg-background px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-accent"
        >
          {t("reviewCenter.l9Calibration.loadDemo")}
        </button>
      </div>

      <textarea
        data-testid="l9-json-input"
        aria-label={t("reviewCenter.l9Calibration.inputLabel")}
        value={payloadText}
        onChange={(e) => {
          setPayloadText(e.target.value)
          setIsDemoSample(false)
        }}
        rows={5}
        placeholder={t("reviewCenter.l9Calibration.inputPlaceholder", {
          defaultValue: '{"samples": [...], "mechanicalGates": [...]}',
        })}
        className="w-full rounded-md border border-border bg-background p-2 font-mono text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />

      {error ? (
        <div
          role="alert"
          data-testid="l9-parse-error"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
        >
          {error}
        </div>
      ) : null}

      {!report && !error ? (
        <div
          data-testid="l9-empty-state"
          className="rounded-md border border-dashed border-border/80 p-3 text-center text-[11px] text-muted-foreground"
        >
          {t("reviewCenter.l9Calibration.emptyHint")}
        </div>
      ) : null}

      {report ? <L9ReportSummaryView report={report} isDemoSample={isDemoSample} /> : null}
    </div>
  )
}
