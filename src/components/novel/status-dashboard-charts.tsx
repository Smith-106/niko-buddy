// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * StatusDashboardCharts — 状态总览只读可视化双图组件（实体/关系分布 + 伏笔生命周期泳道）。
 *
 * 零新数据真源：纯派生自 `StatusDashboardView` 既有加载的图谱节点、关系边与伏笔台账；
 * 在真实浏览器/Tauri WebView 懒加载 `status-dashboard-echarts.tsx`，在 SSR/jsdom 下降级为语义条图。
 */

import { lazy, Suspense, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUpRight, BarChart3, GitCommitHorizontal } from "lucide-react"
import { NOVEL_RELATION_LABELS } from "@/lib/novel/kernel"
import {
  analyzeForeshadowingDebt,
  resolveForeshadowingWatermark,
  type Foreshadowing,
  type ForeshadowingStatus,
} from "@/lib/novel/memory"
import { canRenderCanvasCharts, useVisualThemePalette, type VisualThemePalette } from "@/lib/visual-theme-palette"
import { buildForeshadowingChainModel } from "./foreshadowing-visual-model"
import { ForeshadowingTimelineChain } from "./foreshadowing-timeline-chain"

const LazyStatusEntityRelationBarCanvas = lazy(() =>
  import("./status-dashboard-echarts").then((m) => ({ default: m.StatusEntityRelationBarCanvas })),
)

export interface DashboardBarItem {
  readonly key: string
  readonly label: string
  readonly count: number
  readonly tone: "primary" | "success" | "warning" | "destructive" | "muted"
}

export interface ForeshadowingSwimlaneItem {
  readonly id: string
  readonly name: string
  readonly status: ForeshadowingStatus
  readonly plantedChapter: number
  readonly endChapter: number
  readonly span: number
  readonly resolved: boolean
  readonly overdue: boolean
}

export interface StatusDashboardVisualSeries {
  readonly entityBars: readonly DashboardBarItem[]
  readonly relationBars: readonly DashboardBarItem[]
  readonly swimlaneItems: readonly ForeshadowingSwimlaneItem[]
  readonly minChapter: number
  readonly maxChapter: number
}

const ENTITY_META: ReadonlyArray<{
  key: string
  tone: DashboardBarItem["tone"]
}> = [
  { key: "character", tone: "primary" },
  { key: "location", tone: "success" },
  { key: "organization", tone: "warning" },
  { key: "event", tone: "destructive" },
  { key: "chapter", tone: "primary" },
  { key: "canon-rule", tone: "muted" },
  { key: "timeline-point", tone: "muted" },
]

export const SWIMLANE_MAX_VISIBLE = 12

export type ForeshadowingSwimlaneFilter = "all" | "open" | "resolved"

/** 纯函数：把状态总览的节点/边/伏笔聚合为可视化图表系列（零 IO、确定性排序，先筛选再截断）。 */
export function deriveStatusDashboardVisualSeries(params: {
  readonly fullCounts: Readonly<Record<string, number>>
  readonly edgeGroups: Readonly<Record<string, number>>
  readonly foreshadowingItems: readonly Foreshadowing[]
  readonly anchor: number | null
  readonly swimlaneFilter?: ForeshadowingSwimlaneFilter
  readonly resolveEntityLabel?: (key: string) => string
}): StatusDashboardVisualSeries {
  const { fullCounts, edgeGroups, foreshadowingItems, anchor, swimlaneFilter = "all", resolveEntityLabel } = params

  const entityBars: DashboardBarItem[] = ENTITY_META
    .map((meta) => ({
      ...meta,
      label: resolveEntityLabel ? resolveEntityLabel(meta.key) : meta.key,
      count: fullCounts[meta.key] ?? 0,
    }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count)

  const relationBars: DashboardBarItem[] = Object.entries(edgeGroups)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([relation, count], idx) => ({
      key: relation,
      label: NOVEL_RELATION_LABELS[relation] ?? relation,
      count,
      tone: idx === 0 ? "primary" : idx === 1 ? "success" : idx === 2 ? "warning" : "muted",
    }))

  const watermark = resolveForeshadowingWatermark(foreshadowingItems, anchor)
  const debtReport = analyzeForeshadowingDebt({ items: [...foreshadowingItems], lastUpdated: "" }, watermark)
  const debtById = new Map(debtReport.items.map((item) => [item.id, item]))

  let debtCursor = 0
  const mapped: ForeshadowingSwimlaneItem[] = foreshadowingItems.map((item) => {
    const isActive = item.status === "planted" || item.status === "advanced"
    const indexedDebt = isActive ? debtReport.items[debtCursor++] : undefined
    const debtItem =
      indexedDebt && indexedDebt.id === item.id
        ? indexedDebt
        : isActive
          ? debtById.get(item.id)
          : undefined
    const resolved = item.status === "resolved"
    const rawEnd = resolved
      ? (item.resolvedChapter ?? item.plantedChapter)
      : Math.max(watermark, item.plantedChapter)
    const endChapter = Math.max(item.plantedChapter, rawEnd)
    const span = Math.max(0, endChapter - item.plantedChapter)
    const overdue = debtItem?.debtLevel === "critical" || debtItem?.debtLevel === "warning"
    return {
      id: item.id,
      name: item.name,
      status: item.status,
      plantedChapter: item.plantedChapter,
      endChapter,
      span,
      resolved,
      overdue,
    }
  })

  const priorityRank = (item: ForeshadowingSwimlaneItem): number => {
    if (item.overdue) return 0
    if (item.status === "planted" || item.status === "advanced") return 1
    if (item.status === "resolved") return 2
    return 3
  }

  const filteredMapped =
    swimlaneFilter === "open"
      ? mapped.filter((item) => !item.resolved && item.status !== "abandoned")
      : swimlaneFilter === "resolved"
        ? mapped.filter((item) => item.resolved)
        : mapped

  const swimlaneItems = [...filteredMapped]
    .sort((a, b) => priorityRank(a) - priorityRank(b) || a.plantedChapter - b.plantedChapter)
    .slice(0, SWIMLANE_MAX_VISIBLE)

  const minChapter =
    swimlaneItems.length > 0
      ? Math.min(...swimlaneItems.map((item) => item.plantedChapter))
      : 1
  const maxChapter =
    swimlaneItems.length > 0
      ? Math.max(watermark, ...swimlaneItems.map((item) => item.endChapter))
      : Math.max(1, watermark)

  return { entityBars, relationBars, swimlaneItems, minChapter, maxChapter }
}

function FallbackBars({ items }: { readonly items: readonly DashboardBarItem[] }) {
  const max = Math.max(1, ...items.map((item) => item.count))
  return (
    <div data-testid="status-dashboard-bars-fallback" className="space-y-2 py-1">
      {items.map((item) => (
        <div key={item.key} className="flex items-center gap-2.5 text-xs">
          <span className="w-16 shrink-0 truncate text-muted-foreground">{item.label}</span>
          <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-muted/60">
            <div
              className="h-full rounded-full bg-primary/80"
              style={{ width: `${Math.max(6, Math.round((item.count / max) * 100))}%` }}
            />
          </div>
          <span className="w-8 shrink-0 text-right tabular-nums font-medium text-foreground">{item.count}</span>
        </div>
      ))}
    </div>
  )
}

function EntityRelationChartCard({
  leftMode,
  onModeChange,
  activeBars,
  canUseECharts,
  palette,
}: {
  readonly leftMode: "entities" | "relations"
  readonly onModeChange: (mode: "entities" | "relations") => void
  readonly activeBars: readonly DashboardBarItem[]
  readonly canUseECharts: boolean
  readonly palette: VisualThemePalette
}) {
  const { t } = useTranslation()
  return (
    <div className="editorial-paper-sheet flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2.5">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">
            {leftMode === "entities"
              ? t("novel.statusDashboard.visual.entityChart")
              : t("novel.statusDashboard.visual.relationChart")}
          </h2>
        </div>
        <div role="group" aria-label={t("visualStudio.statusDashboard.dimSwitchAria")} className="flex items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[11px]">
          <button
            type="button"
            aria-pressed={leftMode === "entities"}
            data-testid="status-chart-tab-entities"
            onClick={() => onModeChange("entities")}
            className={`rounded-full px-2.5 py-0.5 transition-colors ${leftMode === "entities" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
          >
            {t("novel.statusDashboard.visual.tabEntities")}
          </button>
          <button
            type="button"
            aria-pressed={leftMode === "relations"}
            data-testid="status-chart-tab-relations"
            onClick={() => onModeChange("relations")}
            className={`rounded-full px-2.5 py-0.5 transition-colors ${leftMode === "relations" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
          >
            {t("novel.statusDashboard.visual.tabRelations")}
          </button>
        </div>
      </div>
      {activeBars.length === 0 ? (
        <p className="py-8 text-center text-xs text-muted-foreground">
          {t("novel.statusDashboard.empty")}
        </p>
      ) : canUseECharts ? (
        <Suspense fallback={<FallbackBars items={activeBars} />}>
          <LazyStatusEntityRelationBarCanvas
            items={activeBars}
            palette={palette}
            unitLabel={leftMode === "entities" ? t("visualStudio.statusDashboard.unitItems") : t("visualStudio.statusDashboard.unitEdges")}
          />
        </Suspense>
      ) : (
        <FallbackBars items={activeBars} />
      )}
    </div>
  )
}

function ForeshadowingSwimlaneCard({
  swimlaneFilter,
  onFilterChange,
  foreshadowingItems,
  anchor,
  knownEntities,
  onOpenForeshadowingStudio,
}: {
  readonly swimlaneFilter: "all" | "open" | "resolved"
  readonly onFilterChange: (filter: "all" | "open" | "resolved") => void
  readonly foreshadowingItems: readonly Foreshadowing[]
  readonly anchor: number | null
  readonly knownEntities: readonly string[]
  readonly onOpenForeshadowingStudio?: () => void
}) {
  const { t } = useTranslation()
  const [windowId, setWindowId] = useState("all")
  const stopWordsRaw = t("visualStudio.foreshadowingStudio.themeStopWords")
  const themeStopWords = useMemo(
    () => stopWordsRaw.split(/[,\s]+/).map((s) => s.trim()).filter((s) => s.length > 0),
    [stopWordsRaw],
  )
  const chainModel = useMemo(
    () =>
      buildForeshadowingChainModel({
        items: foreshadowingItems,
        anchor,
        knownEntities,
        themeStopWords,
        statusFilter: swimlaneFilter,
        windowId,
        sortBy: "urgency",
      }),
    [anchor, foreshadowingItems, knownEntities, swimlaneFilter, themeStopWords, windowId],
  )
  return (
    <div className="editorial-paper-sheet flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2.5">
        <div className="flex items-center gap-2">
          <GitCommitHorizontal className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">
            {t("novel.statusDashboard.visual.swimlaneTitle")}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label={t("visualStudio.statusDashboard.foreshadowFilterAria")} className="flex items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[11px]">
            {(
              [
                ["all", t("novel.statusDashboard.visual.filterAll")],
                ["open", t("novel.statusDashboard.visual.filterOpen")],
                ["resolved", t("novel.statusDashboard.visual.filterResolved")],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={swimlaneFilter === id}
                data-testid={`status-swimlane-filter-${id}`}
                onClick={() => onFilterChange(id)}
                className={`rounded-full px-2.5 py-0.5 transition-colors ${swimlaneFilter === id ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {onOpenForeshadowingStudio ? (
            <button
              type="button"
              onClick={onOpenForeshadowingStudio}
              className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/8 px-2.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15"
            >
              <span>{t("visualStudio.foreshadowingStudio.openStudioShort")}</span>
              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      {foreshadowingItems.length === 0 ? (
        <p className="py-8 text-center text-xs text-muted-foreground">
          {t("novel.statusDashboard.visual.swimlaneEmpty")}
        </p>
      ) : (
        <ForeshadowingTimelineChain
          rows={chainModel.rows}
          viewStartChapter={chainModel.viewStartChapter}
          viewEndChapter={chainModel.viewEndChapter}
          watermark={chainModel.watermark}
          presets={chainModel.presets}
          activeWindowId={windowId}
          onWindowChange={setWindowId}
          initialVisibleCount={8}
          compact
          showInlineDetail
        />
      )}
    </div>
  )
}

export function StatusDashboardVisualCharts({
  fullCounts,
  edgeGroups,
  foreshadowingItems,
  anchor,
  knownEntities = [],
  onOpenForeshadowingStudio,
}: {
  readonly fullCounts: Readonly<Record<string, number>>
  readonly edgeGroups: Readonly<Record<string, number>>
  readonly foreshadowingItems: readonly Foreshadowing[]
  readonly anchor: number | null
  readonly knownEntities?: readonly string[]
  readonly onOpenForeshadowingStudio?: () => void
}) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const [mounted, setMounted] = useState(false)
  const [leftMode, setLeftMode] = useState<"entities" | "relations">("entities")
  const [swimlaneFilter, setSwimlaneFilter] = useState<"all" | "open" | "resolved">("all")

  useEffect(() => {
    setMounted(true)
  }, [])

  const series = useMemo(
    () =>
      deriveStatusDashboardVisualSeries({
        fullCounts,
        edgeGroups,
        foreshadowingItems,
        anchor,
        swimlaneFilter,
        resolveEntityLabel: (key) => {
          switch (key) {
            case "character":
              return t("visualStudio.statusDashboard.entityCharacter")
            case "location":
              return t("visualStudio.statusDashboard.entityLocation")
            case "organization":
              return t("visualStudio.statusDashboard.entityOrganization")
            case "event":
              return t("visualStudio.statusDashboard.entityEvent")
            case "chapter":
              return t("visualStudio.statusDashboard.entityChapter")
            case "canon-rule":
              return t("visualStudio.statusDashboard.entityCanonRule")
            case "timeline-point":
              return t("visualStudio.statusDashboard.entityTimelinePoint")
            default:
              return key
          }
        },
      }),
    [anchor, edgeGroups, foreshadowingItems, fullCounts, swimlaneFilter, t],
  )

  const activeBars = leftMode === "entities" ? series.entityBars : series.relationBars
  const canUseECharts = mounted && canRenderCanvasCharts()

  if (series.entityBars.length === 0 && series.relationBars.length === 0 && foreshadowingItems.length === 0) {
    return null
  }

  return (
    <section
      data-testid="status-dashboard-visual-charts"
      aria-label={t("novel.statusDashboard.visual.title")}
      className="grid gap-4 lg:grid-cols-2"
    >
      <EntityRelationChartCard
        leftMode={leftMode}
        onModeChange={setLeftMode}
        activeBars={activeBars}
        canUseECharts={canUseECharts}
        palette={palette}
      />
      <ForeshadowingSwimlaneCard
        swimlaneFilter={swimlaneFilter}
        onFilterChange={setSwimlaneFilter}
        foreshadowingItems={foreshadowingItems}
        anchor={anchor}
        knownEntities={knownEntities}
        onOpenForeshadowingStudio={onOpenForeshadowingStudio}
      />
    </section>
  )
}
