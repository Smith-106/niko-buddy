// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Three-Track Gate & Six-Dimension Review Scorecard embedded inside
 * `AntigravityAcpDraftDrawer`.
 *
 * Strictly read-only & pre-fill only:
 * - Reads `.novel/status.json` (`loadNovelSessionStatus`) and latest pending
 *   draft metadata to surface P0 Consistency / P1 Anti-AI / P2 Quality gate
 *   verdicts, independent `[RO]` Reviewer provenance, and 6-dim scores.
 * - Clicking "Pre-fill Revision Prompt" strictly pre-fills the composer
 *   (`autoSend: false`).
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Award, CheckCircle2, RefreshCw, ShieldAlert, ShieldCheck, Wrench } from "lucide-react"
import { Button } from "@/components/ui/button"
import { listChapterDrafts, type DeepChapterDecisionGates } from "@/lib/novel/chapter"
import { loadNovelSessionStatus, type ExternalDraftStatusEntry, type NovelSessionStatus } from "@/lib/novel/control-plane"
import {
  SIX_REVIEW_DIMENSION_ORDER,
  type DimensionReviewResult,
  type SixReviewDimensionKey,
} from "@/lib/novel/review"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { buildScorecardRevisionPrompt } from "./antigravity-acp-handoff-helpers"

export { buildScorecardRevisionPrompt }

export interface ReviewScorecardSnapshot {
  draftId: string
  chapterName: string
  draftStatus: string
  decisionGates: DeepChapterDecisionGates
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  reviewerProfile?: string
  reviewerRole?: string
  updatedAt?: string
}

export function resolveReviewScorecardSnapshot(
  status: NovelSessionStatus | null,
  draftId: string,
  chapterName: string,
): ReviewScorecardSnapshot | null {
  if (!status) return null
  const ext: ExternalDraftStatusEntry | undefined = status.external_draft_states?.[draftId]
  if (ext) {
    return {
      draftId,
      chapterName: ext.chapter_name || chapterName,
      draftStatus: ext.draft_status,
      decisionGates: ext.decision_gates,
      dimensionResults: ext.dimension_results,
      reviewerProfile: ext.reviewer_profile,
      reviewerRole: ext.reviewer_role,
      updatedAt: ext.updated_at,
    }
  }
  if (status.draft?.draft_id === draftId && status.decision_gates) {
    return {
      draftId,
      chapterName,
      draftStatus: status.draft.draft_status,
      decisionGates: status.decision_gates,
      dimensionResults: status.dimension_results,
      updatedAt: status.updated_at,
    }
  }
  return null
}

export function computeMedianSixDimScore(
  dims: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined,
): number | null {
  if (!dims) return null
  const scores = SIX_REVIEW_DIMENSION_ORDER
    .map((key) => dims[key]?.score)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b)
  if (scores.length === 0) return null
  const mid = Math.floor(scores.length / 2)
  const median =
    scores.length % 2 === 1 ? scores[mid]! : (scores[mid - 1]! + scores[mid]!) / 2
  return Math.round(median * 10) / 10
}

function gatePillClass(verdict: string): string {
  if (verdict === "pass") return "bg-success/15 text-success-foreground"
  if (verdict === "fail") return "bg-destructive/15 text-destructive"
  if (verdict === "warning") return "bg-warning/20 text-warning-foreground"
  return "bg-muted text-muted-foreground"
}

function ReviewScorecardProvenanceBadge({ reviewerProfile }: { reviewerProfile?: string }) {
  const { t } = useTranslation()
  if (reviewerProfile === "reviewer") {
    return (
      <span
        data-testid="acp-review-provenance-badge"
        data-provenance="independent-ro"
        className="inline-flex items-center gap-0.5 rounded bg-success/15 px-1.5 py-0.5 text-[0.625rem] font-medium text-success-foreground"
      >
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
        {t("antigravityAcp.reviewScorecard.provenanceIndependent")}
      </span>
    )
  }
  if (reviewerProfile) {
    return (
      <span
        data-testid="acp-review-provenance-badge"
        data-provenance="non-independent"
        className="inline-flex items-center gap-0.5 rounded bg-warning/20 px-1.5 py-0.5 text-[0.625rem] font-medium text-warning-foreground"
      >
        <ShieldAlert className="h-3 w-3" aria-hidden="true" />
        {t("antigravityAcp.reviewScorecard.provenanceNonIndependent")}
      </span>
    )
  }
  return (
    <span
      data-testid="acp-review-provenance-badge"
      data-provenance="unverified"
      className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground"
    >
      <ShieldCheck className="h-3 w-3" aria-hidden="true" />
      {t("antigravityAcp.reviewScorecard.provenancePending")}
    </span>
  )
}

function ReviewScorecardDimensionsGrid({
  dimensionResults,
}: {
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
}) {
  if (!dimensionResults || Object.keys(dimensionResults).length === 0) return null
  return (
    <div
      className="mt-1.5 grid grid-cols-3 gap-1 text-[0.625rem]"
      data-testid="acp-review-scorecard-dims"
    >
      {SIX_REVIEW_DIMENSION_ORDER.map((dim) => {
        const entry = dimensionResults[dim]
        if (!entry) return null
        return (
          <div
            key={dim}
            className="flex items-center justify-between rounded border border-border/50 bg-background/70 px-1.5 py-0.5"
          >
            <span className="truncate text-muted-foreground">{dim}</span>
            <span className="font-mono font-semibold text-foreground">
              {entry.score.toFixed(1)}
            </span>
          </div>
        )
      })}
    </div>
  )
}

export function AcpDraftDrawerReviewScorecard({
  projectPath,
  onPrefillFixPrompt,
}: {
  projectPath: string
  onPrefillFixPrompt?: (prompt: string) => void
}) {
  const { t, i18n } = useTranslation()
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const [loading, setLoading] = useState(false)
  const [snapshot, setSnapshot] = useState<ReviewScorecardSnapshot | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)

  useEffect(() => {
    const trimmed = projectPath.trim()
    if (!trimmed) {
      setSnapshot(null)
      return
    }
    let cancelled = false
    setLoading(true)
    void Promise.all([
      listChapterDrafts(trimmed).catch((err: unknown) => {
        logger.warn("AcpDraftDrawerReviewScorecard", "listChapterDrafts failed", {
          error: toErrorMessage(err),
        })
        return []
      }),
      loadNovelSessionStatus(trimmed).catch((err: unknown) => {
        logger.warn("AcpDraftDrawerReviewScorecard", "loadNovelSessionStatus failed", {
          error: toErrorMessage(err),
        })
        return null
      }),
    ])
      .then(([drafts, status]) => {
        if (cancelled) return
        const latestPending = drafts
          .filter((d) => d.status !== "saved" && d.status !== "failed")
          .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
        if (!latestPending) {
          setSnapshot(null)
          return
        }
        setSnapshot(resolveReviewScorecardSnapshot(status, latestPending.id, latestPending.chapterName))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [dataVersion, projectPath, refreshTick])

  const medianScore = useMemo(
    () => computeMedianSixDimScore(snapshot?.dimensionResults),
    [snapshot?.dimensionResults],
  )

  const handlePrefillFix = useCallback(() => {
    if (!snapshot || !onPrefillFixPrompt) return
    onPrefillFixPrompt(buildScorecardRevisionPrompt(snapshot, i18n.language || "zh"))
  }, [i18n.language, onPrefillFixPrompt, snapshot])

  if (!snapshot) return null

  const hasAnyBlocker =
    snapshot.decisionGates.overall === "fail" ||
    snapshot.decisionGates.consistency.verdict === "fail" ||
    snapshot.decisionGates.anti_ai.verdict === "fail" ||
    snapshot.decisionGates.quality.verdict === "fail" ||
    snapshot.decisionGates.quality.verdict === "warning"

  return (
    <div
      className="border-b border-border/50 bg-muted/15 px-3 py-2 text-xs"
      data-testid="acp-review-scorecard"
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <Award className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("antigravityAcp.reviewScorecard.title")}
        </span>
        <div className="flex items-center gap-1">
          <ReviewScorecardProvenanceBadge reviewerProfile={snapshot.reviewerProfile} />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-5 w-5 p-0 text-muted-foreground"
            disabled={loading}
            onClick={() => setRefreshTick((n) => n + 1)}
            aria-label={t("antigravityAcp.recheck")}
            data-testid="acp-review-scorecard-refresh"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-1 font-mono text-[0.625rem]">
        <span className={`rounded px-1.5 py-0.5 font-semibold ${gatePillClass(snapshot.decisionGates.consistency.verdict)}`}>
          P0:{snapshot.decisionGates.consistency.verdict}
        </span>
        <span className={`rounded px-1.5 py-0.5 font-semibold ${gatePillClass(snapshot.decisionGates.anti_ai.verdict)}`}>
          P1:{snapshot.decisionGates.anti_ai.verdict}
        </span>
        <span className={`rounded px-1.5 py-0.5 font-semibold ${gatePillClass(snapshot.decisionGates.quality.verdict)}`}>
          P2:{snapshot.decisionGates.quality.verdict}
        </span>
        <span className="ml-auto rounded bg-background/80 px-1.5 py-0.5 text-muted-foreground">
          {snapshot.draftStatus}
          {medianScore !== null ? ` · L9:${medianScore.toFixed(1)}` : ""}
        </span>
      </div>

      <ReviewScorecardDimensionsGrid dimensionResults={snapshot.dimensionResults} />

      {hasAnyBlocker && onPrefillFixPrompt && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="mt-1.5 h-6 w-full text-[0.6875rem]"
          onClick={handlePrefillFix}
          data-testid="acp-review-scorecard-prefill-fix-btn"
        >
          <Wrench className="mr-1 h-3 w-3" aria-hidden="true" />
          {t("antigravityAcp.reviewScorecard.prefillFixBtn")}
        </Button>
      )}
    </div>
  )
}
