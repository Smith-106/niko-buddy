// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * StoryboardStudioView — 全屏故事板工作室（Paper Ink Studio 宽画布）。
 *
 * 将原本受限于审查中心 420px 窄抽屉的三大剧情可视化视图解放为全宽一等画布：
 * - 场景卡片墙（Corkboard，支持 @dnd-kit 排序与 2D 自由画布）
 * - 情节线地铁图（Plotgrid，默认启用 SVG 地铁图并支持矩阵切换）
 * - 故事时间线（Timeline，支持章节区间筛选与时间轴看板）
 * 点击任意卡片/站点/事件均直跳对应章节编辑。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowLeft, Clapperboard, Clock, GitFork, LayoutGrid } from "lucide-react"
import { useStudioTabs } from "@/components/ui/studio-tabs"
import { CorkboardView } from "./corkboard-view"
import { PlotgridView } from "./plotgrid-view"
import { TimelineView } from "./timeline-view"

export type StoryboardStudioTab = "corkboard" | "plotgrid" | "timeline"

export interface StoryboardStudioViewProps {
  readonly initialTab?: StoryboardStudioTab
  readonly onTabChange?: (tab: StoryboardStudioTab) => void
  readonly onClose?: () => void
  readonly onChapterOpened?: (path: string) => void
}

const STUDIO_TABS: ReadonlyArray<{
  readonly id: StoryboardStudioTab
  readonly labelKey: string
  readonly icon: typeof LayoutGrid
}> = [
  { id: "corkboard", labelKey: "reviewCenter.storyboard.corkboard", icon: LayoutGrid },
  { id: "plotgrid", labelKey: "reviewCenter.storyboard.plotgrid", icon: GitFork },
  { id: "timeline", labelKey: "reviewCenter.storyboard.timeline", icon: Clock },
]

const STUDIO_TAB_IDS: readonly StoryboardStudioTab[] = STUDIO_TABS.map((tab) => tab.id)

export function StoryboardStudioView({
  initialTab = "corkboard",
  onTabChange,
  onClose,
  onChapterOpened,
}: StoryboardStudioViewProps) {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<StoryboardStudioTab>(initialTab)
  useEffect(() => {
    setActiveTab(initialTab)
  }, [initialTab])

  const handleSelectTab = (next: StoryboardStudioTab) => {
    setActiveTab(next)
    onTabChange?.(next)
  }

  const tabs = useStudioTabs({
    ids: STUDIO_TAB_IDS,
    activeId: activeTab,
    onSelect: handleSelectTab,
  })

  return (
    <section
      aria-label={t("novel.storyboardStudio.title")}
      data-testid="storyboard-studio-view"
      className="editorial-studio-canvas flex h-full min-h-0 w-full flex-col overflow-hidden"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/75 bg-card/90 px-4 py-2.5 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          {onClose ? (
            <button
              type="button"
              data-testid="storyboard-studio-close-btn"
              onClick={onClose}
              className="inline-flex min-h-7 items-center gap-1 rounded-full border border-border/80 bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("novel.storyboardStudio.backToEditor")}</span>
            </button>
          ) : null}
          <div className="flex min-w-0 items-center gap-2">
            <Clapperboard className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="truncate text-sm font-semibold tracking-tight text-foreground">
              {t("novel.storyboardStudio.title")}
            </h2>
          </div>
          <span className="hidden text-xs text-muted-foreground lg:inline">
            {t("novel.storyboardStudio.subtitle")}
          </span>
        </div>

        <div
          {...tabs.getTabListProps(t("novel.storyboardStudio.modeTabs"))}
          className="flex flex-wrap items-center gap-1 rounded-full border border-border/75 bg-muted/40 p-0.5 text-xs"
        >
          {STUDIO_TABS.map((tab) => {
            const Icon = tab.icon
            const active = activeTab === tab.id
            return (
              <button
                key={tab.id}
                {...tabs.getTabProps(tab.id)}
                data-testid={`storyboard-studio-tab-${tab.id}`}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  active
                    ? "bg-card font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t(tab.labelKey)}</span>
              </button>
            )
          })}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-hidden p-3 sm:p-4">
        <div
          {...tabs.getTabPanelProps(activeTab)}
          className="editorial-paper-sheet flex h-full min-h-0 flex-col overflow-hidden"
        >
          {activeTab === "corkboard" ? (
            <CorkboardView onChapterOpened={onChapterOpened} />
          ) : activeTab === "plotgrid" ? (
            <PlotgridView defaultViewMode="subway" onChapterOpened={onChapterOpened} />
          ) : (
            <TimelineView onChapterOpened={onChapterOpened} />
          )}
        </div>
      </div>
    </section>
  )
}
