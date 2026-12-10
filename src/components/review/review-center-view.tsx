// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { ReviewView } from "./review-view"
import { DashboardView } from "@/components/dashboard/dashboard-view"
import { Button } from "@/components/ui/button"
import type { WishDriveProfile } from "@/components/novel/wish-drive"
import { queryCanonBatch } from "@/components/canon-editor/canon-editor-client"
import { isArcStage } from "@/lib/novel/canon"
import { readFile } from "@/commands/fs"
import { startSixDimensionReviewRun, SIX_REVIEW_DIMENSION_ORDER } from "@/lib/novel/review"
import type { DimensionReviewResult, SixReviewDimensionKey } from "@/lib/novel/review"
import { toErrorMessage } from "@/lib/utils"
import { summarizeReviewRunDone } from "./review-center-helpers"
import { ReviewCenterHeader, type ReviewCenterActiveDrawer } from "./review-center-header"
import { ReviewCenterDrawers, type CraftTab, type StoryboardTab } from "./review-center-drawers"
import { BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT } from "@/components/layout/view-chrome-policy"

function isSixReviewDimensionKey(value: string | null): value is SixReviewDimensionKey {
  return SIX_REVIEW_DIMENSION_ORDER.includes(value as SixReviewDimensionKey)
}

function useIsNarrowBookOptimizationViewport(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.innerWidth < BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT,
  )
  useEffect(() => {
    if (typeof window === "undefined") return
    const handleResize = () => {
      setNarrow(window.innerWidth < BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT)
    }
    window.addEventListener("resize", handleResize)
    return () => window.removeEventListener("resize", handleResize)
  }, [])
  return narrow
}

export interface WishDriveEdgeProjection {
  edge_kind: string
  predicate: string
  target_id: string
}

export function deriveSixDimScores(
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | null | undefined,
): Partial<Record<SixReviewDimensionKey, number>> | undefined {
  if (!dimensionResults) return undefined
  const scores: Partial<Record<SixReviewDimensionKey, number>> = {}
  let valid = 0
  for (const key of SIX_REVIEW_DIMENSION_ORDER) {
    const raw = dimensionResults[key]?.score
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue
    scores[key] = raw
    valid += 1
  }
  return valid > 0 ? scores : undefined
}

const BookOptimizationPanel = lazy(() =>
  import("@/components/novel/book-optimization-panel").then((m) => ({ default: m.BookOptimizationPanel })),
)
const StoryboardStudioView = lazy(() =>
  import("@/components/novel/storyboard-studio-view").then((m) => ({ default: m.StoryboardStudioView })),
)
const DashboardSixDimRadar = lazy(() =>
  import("@/components/novel/craft/thrill-echarts").then((m) => ({ default: m.SixDimRadarChart })),
)

function resolveReviewSectionLabel(
  selectedReviewDimension: string | null,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (selectedReviewDimension === "ai-review") return t("reviewCenter.aiReview")
  if (selectedReviewDimension === "character-report") return t("reviewCenter.characterHitReport")
  if (selectedReviewDimension === "book-optimization") return t("reviewCenter.bookOptimizationTab")
  if (selectedReviewDimension === "storyboard-studio") {
    return t("novel.storyboardStudio.title")
  }
  if (selectedReviewDimension && isSixReviewDimensionKey(selectedReviewDimension)) {
    return t(`reviewCenter.dimension.${selectedReviewDimension}`)
  }
  return t("dashboard.title")
}

function ReviewDashboardRadarCard({
  scores,
}: {
  scores: Partial<Record<SixReviewDimensionKey, number>>
}) {
  const { t } = useTranslation()
  return (
    <div className="px-4 pt-4 sm:px-6">
      <section
        data-testid="review-center-dashboard-six-dim-radar"
        aria-label={t("reviewCenter.sixDimRadarTitle")}
        className="editorial-paper-sheet mx-auto max-w-5xl p-4"
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground">
            {t("reviewCenter.sixDimRadarTitle")}
          </h3>
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {Object.values(scores).filter((v) => typeof v === "number").length} / 6
          </span>
        </div>
        <Suspense
          fallback={
            <div className="flex h-48 items-center justify-center text-xs text-muted-foreground">
              {t("common.loading")}
            </div>
          }
        >
          <DashboardSixDimRadar scores={scores} />
        </Suspense>
      </section>
    </div>
  )
}

function renderReviewCenterContent(args: {
  selectedReviewDimension: string | null
  novelMode: boolean
  storyboardTab: StoryboardTab
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  onStoryboardTabChange: (tab: StoryboardTab) => void
  onChapterOpened: () => void
  t: (key: string) => string
}): ReactNode {
  const {
    selectedReviewDimension,
    novelMode,
    storyboardTab,
    sixDimScores,
    onStoryboardTabChange,
    onChapterOpened,
    t,
  } = args
  if (selectedReviewDimension === "storyboard-studio") {
    return (
      <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-muted-foreground">{t("common.loading")}</div>}>
        <StoryboardStudioView
          initialTab={storyboardTab}
          onTabChange={onStoryboardTabChange}
          onChapterOpened={onChapterOpened}
        />
      </Suspense>
    )
  }
  if (selectedReviewDimension === "book-optimization") {
    return (
      <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-muted-foreground">{t("common.loading")}</div>}>
        <BookOptimizationPanel />
      </Suspense>
    )
  }
  if (selectedReviewDimension === "ai-review") return <ReviewView />
  if (selectedReviewDimension === "character-report") {
    return <ReviewView title={t("reviewCenter.characterHitReport")} emptyMessage={t("reviewCenter.characterEmptyHint")} characterOnly />
  }
  if (!selectedReviewDimension || !novelMode || !isSixReviewDimensionKey(selectedReviewDimension)) {
    if (!sixDimScores) {
      return <DashboardView headerActions={<ReviewStartButton />} />
    }
    return (
      <div className="flex h-full flex-col overflow-y-auto subtle-scroll">
        <ReviewDashboardRadarCard scores={sixDimScores} />
        <div className="min-h-0 flex-1">
          <DashboardView headerActions={<ReviewStartButton />} />
        </div>
      </div>
    )
  }
  return (
    <ReviewView
      title={t(`reviewCenter.dimension.${selectedReviewDimension}`)}
      emptyMessage={t("reviewCenter.noResults")}
      dimensionKey={selectedReviewDimension}
    />
  )
}

export function projectWishDriveProfile(edges: WishDriveEdgeProjection[]): WishDriveProfile | null {
  const motivations = edges.filter((e) => e.edge_kind === "motivation")
  const arcs = edges.filter((e) => e.edge_kind === "arc")
  if (motivations.length === 0 && arcs.length === 0) return null
  const wish = motivations.map((e) => e.predicate.split("\u3002")[0]?.trim()).filter((s): s is string => Boolean(s))
  const motive = [...new Set(motivations.map((e) => e.target_id.trim()).filter(Boolean))]
  const rawStage = arcs[0]?.predicate.trim() ?? ""
  return {
    entityId: "canon:protagonist",
    wish: wish.length > 0 ? wish : undefined,
    motive: motive.length > 0 ? motive : undefined,
    wmaAction: [],
    arcStage: (isArcStage(rawStage) ? rawStage : null) as WishDriveProfile["arcStage"],
  }
}

export function ReviewCenterView() {
  const { t } = useTranslation()
  const selectedReviewDimension = useWikiStore((s) => s.selectedReviewDimension)
  const novelMode = useWikiStore((s) => s.novelMode)
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setSelectedReviewDimension = useWikiStore((s) => s.setSelectedReviewDimension)
  const reviewRun = useWikiStore((s) => s.reviewRun)

  const [activeDrawer, setActiveDrawer] = useState<ReviewCenterActiveDrawer>(null)
  const [storyboardTab, setStoryboardTab] = useState<StoryboardTab>("corkboard")
  const [craftTab, setCraftTab] = useState<CraftTab>("arc-workbench")
  const [wishEdges, setWishEdges] = useState<WishDriveEdgeProjection[] | null>(null)
  const storyboardTriggerRef = useRef<HTMLButtonElement | null>(null)
  const craftTriggerRef = useRef<HTMLButtonElement | null>(null)
  const lastDrawerRef = useRef<ReviewCenterActiveDrawer>(null)

  const sixDimScores = useMemo(
    () => deriveSixDimScores(reviewRun?.dimensionResults),
    [reviewRun?.dimensionResults],
  )

  useEffect(() => {
    if (activeDrawer !== "craft" || craftTab !== "wish-drive" || wishEdges !== null || !projectPath) return
    let cancelled = false
    void queryCanonBatch(projectPath, [{ edge_kinds: ["motivation", "arc"] }]).then(
      (res) => {
        if (cancelled) return
        setWishEdges(
          (res.results[0] ?? []).map((e) => ({
            edge_kind: String(e.edge_kind),
            predicate: String(e.predicate ?? ""),
            target_id: String(e.target_id ?? ""),
          })),
        )
      },
      () => {
        if (!cancelled) setWishEdges([])
      },
    )
    return () => {
      cancelled = true
    }
  }, [activeDrawer, craftTab, wishEdges, projectPath])

  const wishProfile = useMemo(
    () => (wishEdges === null ? null : projectWishDriveProfile(wishEdges)),
    [wishEdges],
  )

  const handleToggleDrawer = useCallback((drawer: Exclude<ReviewCenterActiveDrawer, null>) => {
    setActiveDrawer((prev) => {
      const next = prev === drawer ? null : drawer
      lastDrawerRef.current = drawer
      return next
    })
  }, [])

  const handleCloseDrawer = useCallback(() => {
    const closing = activeDrawer ?? lastDrawerRef.current
    setActiveDrawer(null)
    if (closing === "storyboard") storyboardTriggerRef.current?.focus()
    else if (closing === "craft") craftTriggerRef.current?.focus()
  }, [activeDrawer])

  const handleReturnToChapter = useCallback(() => {
    if (selectedReviewFilePath) {
      setSelectedFile?.(selectedReviewFilePath)
    }
    setActiveView?.("wiki")
  }, [selectedReviewFilePath, setActiveView, setSelectedFile])

  const handleExpandStoryboard = useCallback(() => {
    setActiveDrawer(null)
    setSelectedReviewDimension?.("storyboard-studio")
  }, [setSelectedReviewDimension])

  const isNarrowBookOptViewport = useIsNarrowBookOptimizationViewport()
  const sectionLabel = resolveReviewSectionLabel(selectedReviewDimension, t)
  const content = renderReviewCenterContent({
    selectedReviewDimension,
    novelMode,
    storyboardTab,
    sixDimScores,
    onStoryboardTabChange: setStoryboardTab,
    onChapterOpened: () => setActiveView?.("wiki"),
    t,
  })
  const showExpandSidebarButton =
    selectedReviewDimension === "book-optimization" && isNarrowBookOptViewport

  const handleExpandSidebar = useCallback(() => {
    window.dispatchEvent(new CustomEvent("niko-expand-sidebar"))
  }, [])

  return (
    <div className="editorial-studio-canvas relative flex h-full min-h-0 flex-col overflow-hidden">
      <ReviewCenterHeader
        sectionLabel={sectionLabel}
        activeDrawer={activeDrawer}
        isReviewing={Boolean(reviewRun?.running)}
        dimensionProgress={reviewRun?.dimensionProgress}
        canReturnToChapter={Boolean(selectedReviewFilePath)}
        showExpandSidebarButton={showExpandSidebarButton}
        storyboardTriggerRef={storyboardTriggerRef}
        craftTriggerRef={craftTriggerRef}
        onReturnToChapter={handleReturnToChapter}
        onExpandSidebar={handleExpandSidebar}
        onToggleDrawer={handleToggleDrawer}
      />
      <div className="min-h-0 flex-1 overflow-hidden">{content}</div>
      <ReviewCenterDrawers
        activeDrawer={activeDrawer}
        storyboardTab={storyboardTab}
        craftTab={craftTab}
        projectPath={projectPath}
        sixDimScores={sixDimScores}
        wishProfile={wishProfile}
        onStoryboardTabChange={setStoryboardTab}
        onCraftTabChange={setCraftTab}
        onExpandStoryboard={handleExpandStoryboard}
        onCloseDrawer={handleCloseDrawer}
      />
    </div>
  )
}

function ReviewStartButton() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const reviewRun = useWikiStore((s) => s.reviewRun)
  const cancelReviewRun = useWikiStore((s) => s.cancelReviewRun)
  const isReviewing = reviewRun?.running ?? false
  const canReview = Boolean(project?.path && selectedReviewFilePath) && !isReviewing
  const [reviewError, setReviewError] = useState("")
  const [starting, setStarting] = useState(false)

  const handleStartReview = useCallback(() => {
    setReviewError("")
    /* v8 ignore next */
    if (!project?.path || !selectedReviewFilePath || isReviewing) return
    setStarting(true)
    void readFile(selectedReviewFilePath)
      .finally(() => setStarting(false))
      .then((content) => startSixDimensionReviewRun({
        fileContent: content,
        projectPath: project.path,
        selectedFile: selectedReviewFilePath,
        t,
      }))
      .catch((error) => {
        console.error("[ReviewCenterView] Failed to read chapter for review:", error)
        setReviewError(`${t("reviewCenter.readFailed")}: ${toErrorMessage(error)}`)
      })
  }, [isReviewing, project?.path, selectedReviewFilePath, t])

  if (isReviewing) {
    return (
      <div className="flex flex-col items-start gap-1">
        <Button
          variant="outline"
          size="sm"
          onClick={cancelReviewRun}
          title={t("reviewCenter.cancelReview")}
        >
          {t("reviewCenter.cancelReview")}
        </Button>
        <p data-testid="review-run-status" role="status" aria-live="polite" className="text-xs text-muted-foreground">
          {reviewRun?.dimensionProgress
            ? `${t("reviewCenter.reviewingAction")} ${reviewRun.dimensionProgress}`
            : t("reviewCenter.reviewingAction")}
        </p>
      </div>
    )
  }

  const runError = reviewError || reviewRun?.error || ""
  const done = summarizeReviewRunDone(reviewRun, runError)

  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        variant="outline"
        size="sm"
        onClick={handleStartReview}
        disabled={!canReview || starting}
        aria-busy={starting || undefined}
        title={selectedReviewFilePath ? undefined : t("reviewCenter.selectChapterFirst")}
      >
        {t("reviewCenter.startReview")}
      </Button>
      {starting ? (
        <p data-testid="review-run-status" role="status" aria-live="polite" className="text-xs text-muted-foreground">
          {t("reviewCenter.preparingReview")}
        </p>
      ) : null}
      {!selectedReviewFilePath && project?.path ? (
        <p data-testid="review-start-hint" className="text-xs text-muted-foreground">
          {t("reviewCenter.selectChapterFirst")}
        </p>
      ) : null}
      {runError ? (
        <p data-testid="review-start-error" role="alert" className="text-xs text-destructive">
          {runError}
          {canReview ? (
            <span className="block">{t("reviewCenter.retryHint")}</span>
          ) : null}
        </p>
      ) : null}
      {done !== null ? (
        <p data-testid="review-run-done" role="status" className="text-xs text-success-foreground">
          {done.count > 0
            ? t("reviewCenter.reviewDone", { count: done.count })
            : t("reviewCenter.reviewDoneEmpty")}
        </p>
      ) : null}
    </div>
  )
}
