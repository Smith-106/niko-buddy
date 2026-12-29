// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { Suspense, lazy, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { X } from "lucide-react"
import { readFile } from "@/commands/fs"
import { useStudioTabs } from "@/components/ui/studio-tabs"
import { ArcWorkbench } from "@/components/novel/craft/arc-workbench"
import { ThrillDashboard } from "@/components/novel/craft/thrill-dashboard"
import { StyleRadarPanel } from "@/components/novel/style-radar-panel"
import { TechniquePanel } from "@/components/novel/craft/technique-panel"
import { WishDrive, type WishDriveProfile } from "@/components/novel/wish-drive"
import { EditorialReviewPanel } from "./editorial-review-panel"
import { L9CalibrationReportPanel } from "./l9-calibration-report-panel"
import { extractChapterNumber } from "@/lib/novel/chapter"
import { loadStyleRadarInput } from "@/lib/novel/de-ai"
import type { SixReviewDimensionKey } from "@/lib/novel/review"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"
import type { ReviewCenterActiveDrawer } from "./review-center-header"

export type CraftTab =
  | "arc-workbench"
  | "thrill-dashboard"
  | "technique-panel"
  | "wish-drive"
  | "style-radar"
  | "l9-calibration"
  | "editorial-review"

const CRAFT_TABS: Array<{ key: CraftTab; labelKey: string }> = [
  { key: "arc-workbench", labelKey: "reviewCenter.craftTabs.arcWorkbench" },
  { key: "thrill-dashboard", labelKey: "reviewCenter.craftTabs.thrillDashboard" },
  { key: "technique-panel", labelKey: "reviewCenter.craftTabs.techniquePanel" },
  { key: "wish-drive", labelKey: "reviewCenter.craftTabs.wishDrive" },
  { key: "style-radar", labelKey: "reviewCenter.craftTabs.styleRadar" },
  { key: "l9-calibration", labelKey: "reviewCenter.craftTabs.l9Calibration" },
  { key: "editorial-review", labelKey: "reviewCenter.craftTabs.editorialReview" },
]

const CRAFT_TAB_IDS: readonly CraftTab[] = CRAFT_TABS.map((tab) => tab.key)

const SixDimRadar = lazy(() =>
  import("@/components/novel/craft/thrill-echarts").then((m) => ({ default: m.SixDimRadarChart })),
)

export interface LazySixDimRadarChartProps {
  readonly scores: Partial<Record<SixReviewDimensionKey, number>>
  readonly fallbackLabel?: string
  readonly fallbackClassName?: string
}

/** 共享懒加载六维雷达图包装器（审校总览卡片与技法抽屉共用同一 `React.lazy` 实例与 Suspense 占位）。 */
export function LazySixDimRadarChart({
  scores,
  fallbackLabel,
  fallbackClassName = "h-52",
}: LazySixDimRadarChartProps) {
  const { t } = useTranslation()
  return (
    <Suspense
      fallback={
        <div
          className={`flex ${fallbackClassName} items-center justify-center text-xs text-muted-foreground`}
        >
          {fallbackLabel ?? t("reviewCenter.chartLoading")}
        </div>
      }
    >
      <SixDimRadar scores={scores} />
    </Suspense>
  )
}

function SixDimRadarBlock({ scores }: { scores: Partial<Record<SixReviewDimensionKey, number>> }) {
  const { t } = useTranslation()
  return (
    <div
      className="rounded-lg border bg-card p-2"
      data-testid="review-center-six-dim-radar"
      data-six-dim-scores={JSON.stringify(scores)}
    >
      <div className="mb-1 px-1 text-sm font-semibold text-foreground" title={t("reviewCenter.sixDimRadarTooltip")}>
        {t("reviewCenter.sixDimRadarTitle")}
      </div>
      <div className="mx-auto max-w-sm">
        <LazySixDimRadarChart scores={scores} />
      </div>
    </div>
  )
}

export interface ReviewCenterDrawersProps {
  activeDrawer: ReviewCenterActiveDrawer
  craftTab: CraftTab
  projectPath: string
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  wishProfile: WishDriveProfile | null
  onCraftTabChange: (tab: CraftTab) => void
  onCloseDrawer: () => void
}

function CraftDrawer({
  craftTab,
  projectPath,
  sixDimScores,
  wishProfile,
  onCraftTabChange,
  onCloseDrawer,
}: {
  craftTab: CraftTab
  projectPath: string
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  wishProfile: WishDriveProfile | null
  onCraftTabChange: (tab: CraftTab) => void
  onCloseDrawer: () => void
}) {
  const { t } = useTranslation()
  const tabs = useStudioTabs({
    ids: CRAFT_TAB_IDS,
    activeId: craftTab,
    onSelect: onCraftTabChange,
  })

  return (
    <aside
      data-craft-panel="true"
      aria-label={t("reviewCenter.craftWorkbench")}
      className="absolute inset-y-0 right-0 z-30 flex w-[420px] max-w-[90%] flex-col border-l border-border bg-card elevation-3"
    >
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <div
          {...tabs.getTabListProps(t("reviewCenter.craftWorkbench"))}
          className="flex flex-wrap items-center gap-1"
        >
          {CRAFT_TABS.map(({ key, labelKey }) => (
            <button
              key={key}
              {...tabs.getTabProps(key)}
              data-craft-tab={key}
              className={`rounded-md px-2.5 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                craftTab === key ? "qm-selected" : "text-muted-foreground qm-hover"
              }`}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onCloseDrawer}
          data-craft-close="true"
          aria-label={t("reviewCenter.closeCraft")}
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div {...tabs.getTabPanelProps(craftTab)} className="min-h-0 flex-1">
        {craftTab === "arc-workbench" && <ArcWorkbench />}
        {craftTab === "thrill-dashboard" && (
          <div className="flex h-full min-h-0 flex-col overflow-y-auto">
            {sixDimScores ? (
              <div className="shrink-0 p-4 pb-0">
                <SixDimRadarBlock scores={sixDimScores} />
              </div>
            ) : null}
            <div className="min-h-0 flex-1">
              <ThrillDashboard sixDimScores={sixDimScores} />
            </div>
          </div>
        )}
        {craftTab === "technique-panel" && <TechniquePanel />}
        {craftTab === "wish-drive" && <WishDrive profile={wishProfile} />}
        {craftTab === "style-radar" && (
          <StyleRadarPanel
            loader={() => (projectPath ? loadStyleRadarInput(projectPath) : Promise.resolve(null))}
          />
        )}
        {craftTab === "l9-calibration" && <L9CalibrationReportPanel />}
        {craftTab === "editorial-review" && <EditorialReviewDrawerTab projectPath={projectPath} />}
      </div>
    </aside>
  )
}

function EditorialReviewDrawerTab({ projectPath }: { projectPath: string }) {
  const { t } = useTranslation()
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const [content, setContent] = useState("")

  useEffect(() => {
    if (!selectedReviewFilePath) {
      setContent("")
      return
    }
    let cancelled = false
    void readFile(selectedReviewFilePath).then(
      (text) => {
        if (!cancelled) setContent(text)
      },
      (err) => {
        logger.warn("review-center-drawers", "Failed to load selected review chapter for editorial panel", {
          path: selectedReviewFilePath,
          error: toErrorMessage(err),
        })
        if (!cancelled) setContent("")
      },
    )
    return () => {
      cancelled = true
    }
  }, [selectedReviewFilePath])

  if (!projectPath || !selectedReviewFilePath) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
        {t("reviewCenter.selectChapterFirst")}
      </div>
    )
  }

  const fileName = selectedReviewFilePath.split(/[\\/]/).pop() ?? ""
  const chapterNumber = extractChapterNumber(fileName) ?? 1

  return (
    <div className="h-full overflow-y-auto p-3">
      <EditorialReviewPanel
        projectPath={projectPath}
        chapterNumber={chapterNumber}
        chapterTitle={fileName.replace(/\.md$/i, "")}
        content={content}
      />
    </div>
  )
}

export function ReviewCenterDrawers({
  activeDrawer,
  craftTab,
  projectPath,
  sixDimScores,
  wishProfile,
  onCraftTabChange,
  onCloseDrawer,
}: ReviewCenterDrawersProps) {
  useEffect(() => {
    if (!activeDrawer) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onCloseDrawer()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [activeDrawer, onCloseDrawer])

  if (activeDrawer === "craft") {
    return (
      <CraftDrawer
        craftTab={craftTab}
        projectPath={projectPath}
        sixDimScores={sixDimScores}
        wishProfile={wishProfile}
        onCraftTabChange={onCraftTabChange}
        onCloseDrawer={onCloseDrawer}
      />
    )
  }

  return null
}
