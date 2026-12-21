// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { AlertOctagon, Loader2 } from "lucide-react"
import type { SixReviewDimensionKey } from "@/lib/novel/review"

export interface DimensionNavItem {
  key: SixReviewDimensionKey
  labelKey: string
}

export interface ReviewDimensionNavProps {
  trackADimensions: readonly DimensionNavItem[]
  trackBDimensions: readonly DimensionNavItem[]
  selectedReviewDimension: string | null
  dimensionCounts: Record<string, number>
  blockingCount: number
  sixDimMedian: number | null
  running: boolean
  activeDimension?: string | null
  scoringModels: { models: string[]; hasUnknown: boolean; mixed: boolean }
  onSelect: (dimension: string) => void
}

function DimensionRowButton({
  dim,
  selected,
  count,
  isRunningDim,
  muted,
  onSelect,
}: {
  dim: DimensionNavItem
  selected: boolean
  count: number
  isRunningDim: boolean
  muted?: boolean
  onSelect: (dimension: string) => void
}) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={() => onSelect(dim.key)}
      className={`w-full rounded-lg px-3 py-1.5 text-left text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        selected
          ? "qm-selected"
          : muted
            ? "font-normal text-muted-foreground qm-hover"
            : "text-muted-foreground qm-hover"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <span className="truncate">{t(dim.labelKey)}</span>
        </div>
        {count > 0 && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums">{count}</span>
        )}
        {isRunningDim && (
          <span
            data-testid={`review-dim-running-${dim.key}`}
            className="inline-flex shrink-0 items-center gap-1 text-xs text-primary"
          >
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            <span>{t("reviewCenter.reviewingAction")}</span>
          </span>
        )}
      </div>
    </button>
  )
}

export function ReviewDimensionNav({
  trackADimensions,
  trackBDimensions,
  selectedReviewDimension,
  dimensionCounts,
  blockingCount,
  sixDimMedian,
  running,
  activeDimension,
  scoringModels,
  onSelect,
}: ReviewDimensionNavProps) {
  const { t } = useTranslation()

  return (
    <div className="mb-3 space-y-2.5">
      <div>
        <div className="mb-1 px-1 text-xs font-semibold text-muted-foreground">
          {t("reviewCenter.sixDimensions")}
        </div>
        <p className="mb-1.5 px-1 text-xs leading-4 text-muted-foreground">
          {t("reviewCenter.splitAcceptanceHint")}
        </p>
        {scoringModels.models.length > 0 || scoringModels.hasUnknown ? (
          <div className="mb-2 space-y-1 px-1" data-testid="review-scoring-models">
            <p className="text-xs leading-4 text-muted-foreground">
              {t("reviewCenter.scoringModel", {
                models: scoringModels.models.length > 0
                  ? scoringModels.models.join(" / ")
                  : t("reviewCenter.scoringModelUnknown"),
              })}
            </p>
            {scoringModels.mixed ? (
              <p className="text-xs leading-4 text-warning-foreground" role="status" data-testid="review-scoring-models-mixed">
                {t("reviewCenter.scoringModelMixed")}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Track A: Hard product gate (Consistency P0 > Anti-AI P1 > Quality P2) */}
      <div>
        <div className="mb-1 flex items-center gap-1.5 px-1 text-xs font-semibold text-success-foreground">
          <span className="shrink-0 whitespace-nowrap rounded border border-success/40 bg-success/10 px-1 py-0.5">
            {t("reviewCenter.trackABadge")}
          </span>
          <span className="font-normal text-muted-foreground">{t("reviewCenter.trackAHint")}</span>
        </div>
        {blockingCount > 0 && (
          <div
            role="alert"
            data-testid="review-track-a-p0-blocking"
            className="mx-1 mb-1.5 flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs tabular-nums text-destructive"
          >
            <AlertOctagon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t("reviewCenter.trackAP0Blocking", { count: blockingCount })}</span>
          </div>
        )}
        <div className="space-y-0.5">
          {trackADimensions.map((dim) => (
            <DimensionRowButton
              key={dim.key}
              dim={dim}
              selected={selectedReviewDimension === dim.key}
              count={dimensionCounts[dim.key] ?? 0}
              isRunningDim={running && activeDimension === dim.key}
              onSelect={onSelect}
            />
          ))}
        </div>
      </div>

      {/* Track L9: Manuscript milestone summary (productHardGate: false) */}
      <div
        data-testid="review-track-l9-summary"
        data-product-hard-gate="false"
        className="mx-1 rounded-lg border border-border/70 bg-muted/35 px-2.5 py-2 text-xs"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <span className="shrink-0 whitespace-nowrap font-semibold text-foreground">{t("reviewCenter.trackL9Badge")}</span>
          <span className="min-w-0 text-right tabular-nums text-muted-foreground">
            {sixDimMedian !== null
              ? t("reviewCenter.trackL9Median", { score: sixDimMedian.toFixed(2) })
              : t("reviewCenter.trackL9Hint")}
          </span>
        </div>
        <p className="mt-1 text-xs leading-4 text-muted-foreground">
          {t("reviewCenter.trackL9Note")}
        </p>
      </div>

      {/* Track B: Literary diagnostics (visually de-emphasized) */}
      <div>
        <div className="mb-1 flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <span className="shrink-0 whitespace-nowrap rounded border border-border/80 bg-muted/50 px-1 py-0.5 font-semibold text-foreground/80">
            {t("reviewCenter.trackBBadge")}
          </span>
          <span>{t("reviewCenter.trackBHint")}</span>
        </div>
        <div className="space-y-0.5">
          {trackBDimensions.map((dim) => (
            <DimensionRowButton
              key={dim.key}
              dim={dim}
              selected={selectedReviewDimension === dim.key}
              count={dimensionCounts[dim.key] ?? 0}
              isRunningDim={running && activeDimension === dim.key}
              muted
              onSelect={onSelect}
            />
          ))}
        </div>
      </div>
    </div>
  )
}
