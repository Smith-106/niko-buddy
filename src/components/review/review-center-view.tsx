// SPDX-License-Identifier: GPL-3.0-only

import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { Suspense, lazy, useCallback, useMemo, useRef, useState, type ReactNode } from "react"
import { ReviewView } from "./review-view"
import { DashboardView } from "@/components/dashboard/dashboard-view"
import { Button } from "@/components/ui/button"
import { readFile } from "@/commands/fs"
import { ThrillDashboard } from "@/components/novel/craft/thrill-dashboard"
import { StyleRadarPanel } from "@/components/novel/style-radar-panel"
import { loadStyleRadarInput } from "@/lib/novel/de-ai"
import { quantifyThrill, startSixDimensionReviewRun, SIX_REVIEW_DIMENSION_ORDER } from "@/lib/novel/review"
import type { BeatHit, BeatModel, DimensionReviewResult, SixReviewDimensionKey, SnyderBeatId, ThrillQuantifierResult } from "@/lib/novel/review"
import { toErrorMessage } from "@/lib/utils"
import { summarizeReviewRunDone } from "./review-center-helpers"
import { ReviewCenterHeader, type ReviewCenterActiveDrawer } from "./review-center-header"
import {
  EditorialReviewDrawerTab,
  LazySixDimRadarChart,
  ReviewCenterDrawers,
  type CraftTab,
} from "./review-center-drawers"
import {
  requestSidebarExpand,
  useIsBelowBookOptSidebarBreakpoint,
} from "@/components/layout/sidebar-breakpoint"

function isSixReviewDimensionKey(value: string | null): value is SixReviewDimensionKey {
  return SIX_REVIEW_DIMENSION_ORDER.includes(value as SixReviewDimensionKey)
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
const CastPovBalancePanel = lazy(() =>
  import("@/components/novel/cast-pov-balance-panel").then((m) => ({ default: m.CastPovBalancePanel })),
)
const ReaderPatiencePanel = lazy(() =>
  import("./reader-patience-panel").then((m) => ({ default: m.ReaderPatiencePanel })),
)

type FullWidthReviewTab = CraftTab | "cast-pov-balance" | "reader-patience"

const FULL_WIDTH_CRAFT_TABS: ReadonlyArray<{ key: FullWidthReviewTab; labelKey: string }> = [
  { key: "editorial-review", labelKey: "reviewCenter.craftTabs.editorialReview" },
  { key: "style-radar", labelKey: "reviewCenter.craftTabs.styleRadar" },
  { key: "thrill-dashboard", labelKey: "reviewCenter.craftTabs.thrillDashboard" },
  { key: "cast-pov-balance", labelKey: "reviewCenter.craftTabs.castPovBalance" },
  { key: "reader-patience", labelKey: "reviewCenter.craftTabs.readerPatience" },
]

const DIM_BEAT_SPEC: Record<SixReviewDimensionKey, { beatId: SnyderBeatId; positionRatio: number }> = {
  consistency: { beatId: "set_up", positionRatio: 0.12 },
  continuity: { beatId: "catalyst", positionRatio: 0.25 },
  character: { beatId: "b_story", positionRatio: 0.4 },
  pacing: { beatId: "fun_and_games", positionRatio: 0.56 },
  thrill: { beatId: "midpoint", positionRatio: 0.72 },
  pull: { beatId: "finale", positionRatio: 0.88 },
}

export function deriveThrillQuantifierResult(
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | null | undefined,
  hasChapterContext: boolean,
): ThrillQuantifierResult | null {
  const beats: BeatModel["beats"] = []
  const hits: BeatHit[] = []
  if (dimensionResults) {
    for (const key of SIX_REVIEW_DIMENSION_ORDER) {
      const dim = dimensionResults[key]
      const rawScore = dim?.score
      if (typeof rawScore !== "number" || !Number.isFinite(rawScore)) continue
      const spec = DIM_BEAT_SPEC[key]
      const hasBlocking = (dim?.issues ?? []).some((issue) => issue.severity === "error")
      beats.push({ beatId: spec.beatId, positionRatio: spec.positionRatio })
      hits.push({
        beat_type: spec.beatId,
        intensity: Math.max(0, Math.min(1, rawScore / 10)),
        position_ratio: spec.positionRatio,
        closure_state: !hasBlocking && rawScore >= 7 ? "closed" : "open",
        arc_id: key,
      })
    }
  }
  if (hits.length === 0 && !hasChapterContext) return null
  return quantifyThrill({ narrativeMode: null, beats, hits })
}

function resolveReviewSectionLabel(
  selectedReviewDimension: string | null,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (selectedReviewDimension === "ai-review") return t("reviewCenter.aiReview")
  if (selectedReviewDimension === "character-report") return t("reviewCenter.characterHitReport")
  if (selectedReviewDimension === "book-optimization") return t("reviewCenter.bookOptimizationTab")
  if (selectedReviewDimension === "editorial-review") return t("reviewCenter.craftTabs.editorialReview")
  if (selectedReviewDimension === "style-radar") return t("reviewCenter.craftTabs.styleRadar")
  if (selectedReviewDimension === "thrill-dashboard") return t("reviewCenter.craftTabs.thrillDashboard")
  if (selectedReviewDimension === "cast-pov-balance") return t("reviewCenter.craftTabs.castPovBalance")
  if (selectedReviewDimension === "reader-patience") return t("reviewCenter.craftTabs.readerPatience")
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
        className="editorial-paper-sheet w-full p-4"
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground">
            {t("reviewCenter.sixDimRadarTitle")}
          </h3>
          <span className="text-[0.6875rem] tabular-nums text-muted-foreground">
            {Object.values(scores).filter((v) => typeof v === "number").length} / 6
          </span>
        </div>
        <LazySixDimRadarChart
          scores={scores}
          fallbackLabel={t("common.loading")}
          fallbackClassName="h-48"
        />
      </section>
    </div>
  )
}

function renderReviewCenterContent(args: {
  selectedReviewDimension: string | null
  novelMode: boolean
  projectPath: string
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  thrillResult?: ThrillQuantifierResult | null
  t: (key: string) => string
}): ReactNode {
  const {
    selectedReviewDimension,
    novelMode,
    projectPath,
    sixDimScores,
    thrillResult,
    t,
  } = args
  if (selectedReviewDimension === "book-optimization") {
    return (
      <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-muted-foreground">{t("common.loading")}</div>}>
        <BookOptimizationPanel />
      </Suspense>
    )
  }
  if (selectedReviewDimension === "editorial-review") {
    return (
      <div className="h-full overflow-hidden" data-testid="review-center-fulltab-editorial-review">
        <EditorialReviewDrawerTab projectPath={projectPath} />
      </div>
    )
  }
  if (selectedReviewDimension === "style-radar") {
    return (
      <div className="h-full overflow-y-auto p-4" data-testid="review-center-fulltab-style-radar">
        <StyleRadarPanel
          loader={() => (projectPath ? loadStyleRadarInput(projectPath) : Promise.resolve(null))}
        />
      </div>
    )
  }
  if (selectedReviewDimension === "thrill-dashboard") {
    return (
      <div className="h-full overflow-y-auto" data-testid="review-center-fulltab-thrill-dashboard">
        <ThrillDashboard result={thrillResult} sixDimScores={sixDimScores} defaultExpanded />
      </div>
    )
  }
  if (selectedReviewDimension === "cast-pov-balance") {
    return (
      <div className="h-full overflow-y-auto p-4" data-testid="review-center-fulltab-cast-pov-balance">
        <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-muted-foreground">{t("common.loading")}</div>}>
          <CastPovBalancePanel projectPath={projectPath} />
        </Suspense>
      </div>
    )
  }
  if (selectedReviewDimension === "reader-patience") {
    return (
      <div className="h-full overflow-y-auto p-4" data-testid="review-center-fulltab-reader-patience">
        <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-muted-foreground">{t("common.loading")}</div>}>
          <ReaderPatiencePanel projectPath={projectPath} thrillResult={thrillResult ?? undefined} />
        </Suspense>
      </div>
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
        <div className="flex min-h-0 flex-1 flex-col">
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

export function ReviewCenterView() {
  const { t } = useTranslation()
  const selectedReviewDimension = useWikiStore((s) => s.selectedReviewDimension)
  const setSelectedReviewDimension = useWikiStore((s) => s.setSelectedReviewDimension)
  const novelMode = useWikiStore((s) => s.novelMode)
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const reviewRun = useWikiStore((s) => s.reviewRun)

  const [activeDrawer, setActiveDrawer] = useState<ReviewCenterActiveDrawer>(null)
  const [craftTab, setCraftTab] = useState<CraftTab>("thrill-dashboard")
  const craftTriggerRef = useRef<HTMLButtonElement | null>(null)
  const lastDrawerRef = useRef<ReviewCenterActiveDrawer>(null)

  const sixDimScores = useMemo(
    () => deriveSixDimScores(reviewRun?.dimensionResults),
    [reviewRun?.dimensionResults],
  )
  const thrillResult = useMemo(
    () => deriveThrillQuantifierResult(reviewRun?.dimensionResults, Boolean(projectPath || selectedReviewFilePath)),
    [projectPath, reviewRun?.dimensionResults, selectedReviewFilePath],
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
    if (closing === "craft") craftTriggerRef.current?.focus()
  }, [activeDrawer])

  const handleReturnToChapter = useCallback(() => {
    if (selectedReviewFilePath) {
      setSelectedFile?.(selectedReviewFilePath)
    }
    setActiveView?.("wiki")
  }, [selectedReviewFilePath, setActiveView, setSelectedFile])

  const isNarrowBookOptViewport = useIsBelowBookOptSidebarBreakpoint()
  const sectionLabel = resolveReviewSectionLabel(selectedReviewDimension, t)
  const content = renderReviewCenterContent({
    selectedReviewDimension,
    novelMode,
    projectPath,
    sixDimScores,
    thrillResult,
    t,
  })
  const showExpandSidebarButton =
    selectedReviewDimension === "book-optimization" && isNarrowBookOptViewport

  const handleExpandSidebar = useCallback(() => {
    requestSidebarExpand()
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
        craftTriggerRef={craftTriggerRef}
        onReturnToChapter={handleReturnToChapter}
        onExpandSidebar={handleExpandSidebar}
        onToggleDrawer={handleToggleDrawer}
      />
      <div
        role="tablist"
        aria-label={t("reviewCenter.fullTabsNavLabel")}
        data-testid="review-center-full-subtabs"
        className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 bg-background/80 px-4 py-1.5 text-xs"
      >
        {FULL_WIDTH_CRAFT_TABS.map(({ key, labelKey }) => {
          const active = selectedReviewDimension === key
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`review-center-subtab-${key}`}
              onClick={() => setSelectedReviewDimension?.(key)}
              className={`rounded-md px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                active ? "qm-selected font-medium" : "text-muted-foreground qm-hover"
              }`}
            >
              {t(labelKey)}
            </button>
          )
        })}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">{content}</div>
      <ReviewCenterDrawers
        activeDrawer={activeDrawer}
        craftTab={craftTab}
        projectPath={projectPath}
        sixDimScores={sixDimScores}
        thrillResult={thrillResult}
        onCraftTabChange={setCraftTab}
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
    const activeProjectPath = project!.path
    setStarting(true)
    void readFile(selectedReviewFilePath)
      .finally(() => setStarting(false))
      .then((content) => startSixDimensionReviewRun({
        fileContent: content,
        projectPath: activeProjectPath,
        selectedFile: selectedReviewFilePath,
        t,
      }))
      .catch((error) => {
        console.error("[ReviewCenterView] Failed to read chapter for review:", error)
        setReviewError(`${t("reviewCenter.readFailed")}: ${toErrorMessage(error)}`)
      })
  }, [project, selectedReviewFilePath, t])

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
