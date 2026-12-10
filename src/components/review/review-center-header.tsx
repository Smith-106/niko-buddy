// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { RefObject } from "react"
import { useTranslation } from "react-i18next"
import { ArrowLeft, Clapperboard, Loader2, PanelLeftOpen, Wrench } from "lucide-react"
import { cn } from "@/lib/utils"

export type ReviewCenterActiveDrawer = "storyboard" | "craft" | null

export interface ReviewCenterHeaderProps {
  sectionLabel: string
  activeDrawer: ReviewCenterActiveDrawer
  isReviewing: boolean
  dimensionProgress?: string | null
  canReturnToChapter: boolean
  showExpandSidebarButton?: boolean
  storyboardTriggerRef: RefObject<HTMLButtonElement | null>
  craftTriggerRef: RefObject<HTMLButtonElement | null>
  onReturnToChapter: () => void
  onExpandSidebar?: () => void
  onToggleDrawer: (drawer: Exclude<ReviewCenterActiveDrawer, null>) => void
}

export function ReviewCenterHeader({
  sectionLabel,
  activeDrawer,
  isReviewing,
  dimensionProgress,
  canReturnToChapter,
  showExpandSidebarButton = false,
  storyboardTriggerRef,
  craftTriggerRef,
  onReturnToChapter,
  onExpandSidebar,
  onToggleDrawer,
}: ReviewCenterHeaderProps) {
  const { t } = useTranslation()

  const toggleCls = (active: boolean) =>
    cn(
      "inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      active
        ? "border-border bg-accent font-semibold text-foreground"
        : "border-border/80 bg-card text-muted-foreground hover:bg-accent/60 hover:text-foreground",
    )

  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/75 bg-card/90 px-4 py-2 text-xs"
      data-testid="review-center-summary-strip"
      aria-label={t("reviewCenter.summaryStrip")}
    >
      {showExpandSidebarButton && onExpandSidebar && (
        <button
          type="button"
          data-testid="review-center-expand-sidebar"
          onClick={onExpandSidebar}
          aria-label={t("appLayout.sidebar")}
          title={t("appLayout.sidebar")}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border/75 bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <PanelLeftOpen className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}

      {canReturnToChapter && (
        <button
          type="button"
          data-testid="review-center-return-chapter"
          onClick={onReturnToChapter}
          className="inline-flex min-h-7 items-center gap-1 rounded-full border border-border/75 bg-card px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("reviewCenter.returnToChapter")}</span>
        </button>
      )}

      <h1 className="text-xs font-semibold text-foreground">{t("reviewCenter.title")}</h1>
      <span aria-hidden="true" className="text-muted-foreground">/</span>
      <span className="truncate text-muted-foreground">{sectionLabel}</span>

      {isReviewing && (
        <span
          role="status"
          aria-live="polite"
          data-testid="review-center-header-progress"
          className="inline-flex items-center gap-1 rounded-full border border-primary/35 bg-primary/10 px-2 py-0.5 text-xs tabular-nums text-primary"
        >
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span>
            {dimensionProgress
              ? `${t("reviewCenter.reviewingAction")} ${dimensionProgress}`
              : t("reviewCenter.reviewingAction")}
          </span>
        </span>
      )}

      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        <button
          ref={storyboardTriggerRef}
          type="button"
          data-storyboard-toggle="true"
          data-testid="review-center-summary-storyboard"
          aria-expanded={activeDrawer === "storyboard"}
          title={t("reviewCenter.storyboard.title")}
          onClick={() => onToggleDrawer("storyboard")}
          className={toggleCls(activeDrawer === "storyboard")}
        >
          <Clapperboard className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("reviewCenter.storyboard.toggle")}</span>
        </button>
        <button
          ref={craftTriggerRef}
          type="button"
          data-craft-toggle="true"
          data-testid="review-center-summary-craft"
          aria-expanded={activeDrawer === "craft"}
          title={t("reviewCenter.craftWorkbench")}
          onClick={() => onToggleDrawer("craft")}
          className={toggleCls(activeDrawer === "craft")}
        >
          <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("reviewCenter.craftToggle")}</span>
        </button>
      </span>
    </div>
  )
}
