// SPDX-License-Identifier: GPL-3.0-only

import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { Filter, SlidersHorizontal, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { GRAPH_MODE_LABELS, type GraphMode } from "@/lib/graph-mode"
import { PanelHeaderWithHelp } from "@/components/layout/panel-header-with-help"
import {
  DASHBOARD_DIM_TYPES,
  loadDashboardHiddenTypes,
  saveDashboardHiddenTypes,
  toggleDashboardHiddenType,
} from "@/components/novel/dashboard-filter-storage"

type ColorMode = "type" | "community"
type GraphDisplayMode = "graph" | "document" | "mindmap"
type GraphLabelDisplayMode = "all" | "auto" | "focused"
type GraphEdgeStyle = "curve" | "arrow" | "line"

function GraphEdgeControlsCard({
  edgeStyle,
  setEdgeStyle,
  edgeColorHex,
  setEdgeColorHex,
  edgeStrengthPercent,
  setEdgeStrengthPercent,
}: {
  edgeStyle: GraphEdgeStyle
  setEdgeStyle: (style: GraphEdgeStyle) => void
  edgeColorHex: string
  setEdgeColorHex: (hex: string) => void
  edgeStrengthPercent: number
  setEdgeStrengthPercent: (pct: number) => void
}) {
  const { t } = useTranslation()
  const baseId = useId()
  const lineStyleId = `${baseId}-line-style`
  const edgeColorId = `${baseId}-edge-color`
  const edgeStrengthId = `${baseId}-edge-strength`
  return (
    <div className="space-y-2 rounded-md border bg-card p-2 text-xs">
      <div className="flex items-center gap-2">
        <label htmlFor={lineStyleId} className="text-muted-foreground whitespace-nowrap">{t("graph.lineStyle")}</label>
        <select
          id={lineStyleId}
          value={edgeStyle}
          onChange={(e) => setEdgeStyle(e.target.value as GraphEdgeStyle)}
          className="flex-1 h-6 rounded border border-input bg-background px-1 text-xs outline-none"
        >
          <option value="curve">{t("graph.curveAvoid")}</option>
          <option value="arrow">{t("graph.arrow")}</option>
          <option value="line">{t("graph.lineAvoid")}</option>
        </select>
      </div>
      <div className="flex items-center gap-2">
        <label htmlFor={edgeColorId} className="text-muted-foreground whitespace-nowrap">{t("graph.edgeColor")}</label>
        <input
          id={edgeColorId}
          type="color"
          value={edgeColorHex}
          onChange={(e) => setEdgeColorHex(e.target.value)}
          className="h-6 w-8 cursor-pointer rounded border border-input bg-background p-0.5"
        />
      </div>
      <div className="flex items-center gap-2">
        <label htmlFor={edgeStrengthId} className="text-muted-foreground whitespace-nowrap">{t("graph.edgeStrength")}</label>
        <input
          id={edgeStrengthId}
          type="range"
          min={40}
          max={200}
          step={10}
          value={edgeStrengthPercent}
          onChange={(e) => setEdgeStrengthPercent(Number(e.target.value))}
          className="flex-1"
        />
        <span className="w-11 text-right tabular-nums text-muted-foreground">{edgeStrengthPercent}%</span>
      </div>
    </div>
  )
}

export function GraphSidebarPanel() {
  const { t } = useTranslation()
  const graphMode = useWikiStore((s) => s.graphMode) as GraphMode
  const setGraphMode = useWikiStore((s) => s.setGraphMode)
  const displayMode = useWikiStore((s) => s.graphDisplayMode) as GraphDisplayMode
  const setGraphDisplayMode = useWikiStore((s) => s.setGraphDisplayMode)
  const colorMode = useWikiStore((s) => s.graphColorMode) as ColorMode
  const setColorMode = useWikiStore((s) => s.setGraphColorMode)
  const labelDisplayMode = useWikiStore((s) => s.graphLabelDisplayMode) as GraphLabelDisplayMode
  const setLabelDisplayMode = useWikiStore((s) => s.setGraphLabelDisplayMode)
  const showFilters = useWikiStore((s) => s.graphShowFilters)
  const setShowFilters = useWikiStore((s) => s.setGraphShowFilters)
  const showEdgeControls = useWikiStore((s) => s.graphShowEdgeControls)
  const setShowEdgeControls = useWikiStore((s) => s.setGraphShowEdgeControls)
  const edgeStyle = useWikiStore((s) => s.graphEdgeStyle) as GraphEdgeStyle
  const setEdgeStyle = useWikiStore((s) => s.setGraphEdgeStyle)
  const edgeColorHex = useWikiStore((s) => s.graphEdgeColorHex)
  const setEdgeColorHex = useWikiStore((s) => s.setGraphEdgeColorHex)
  const edgeStrengthPercent = useWikiStore((s) => s.graphEdgeStrengthPercent)
  const setEdgeStrengthPercent = useWikiStore((s) => s.setGraphEdgeStrengthPercent)
  const graphStats = useWikiStore((s) => s.graphStats)
  const refreshGraph = useWikiStore((s) => s.refreshGraph)
  // 维度显隐（Q3 ruling：只写 dashboard 私有 hiddenTypes，additive；
  // 永不写 mode preset 侧的任何过滤字段）。
  const [dimHiddenTypes, setDimHiddenTypes] = useState<Set<string>>(() => loadDashboardHiddenTypes())

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
        <div className="flex items-center gap-1.5 text-sm font-semibold">
          <PanelHeaderWithHelp title={t("novel.graph.title")} helpKey="graph" />
        </div>
        <span
          className="hidden shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground lg:flex"
          title={t("novel.graph.titleWikiNote")}
        >
          {t("graph.wikiKnowledgeGraph")}
        </span>
        <Button
          type="button" size="icon" variant="ghost" className="h-8 w-8"
          aria-label={t("graph.refresh")}
          onClick={() => refreshGraph?.()}
          disabled={!refreshGraph}
        >
          <RefreshCw className="h-4 w-4" />
        </Button>
      </div>

      <div className="scroll-fade-bottom subtle-scroll flex-1 space-y-3 overflow-y-auto px-3 py-3 pb-5">
        <div>
          <label htmlFor="graph-mode-select" className="text-xs text-muted-foreground mb-1 block">{t("graph.graphMode")}</label>
          <select id="graph-mode-select" value={graphMode}
            onChange={(e) => setGraphMode(e.target.value as GraphMode)}
            className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-2 focus:ring-ring"
          >
            {(Object.keys(GRAPH_MODE_LABELS) as GraphMode[]).map((mode) => (
              <option key={mode} value={mode}>{t(`novel.graph.modeLabels.${mode}`, { defaultValue: GRAPH_MODE_LABELS[mode] })}</option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="graph-display-mode-select" className="text-xs text-muted-foreground mb-1 block">{t("graph.displayMode")}</label>
          <select id="graph-display-mode-select" value={displayMode}
            onChange={(e) => setGraphDisplayMode(e.target.value as GraphDisplayMode)}
            className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="graph">{t("novel.graph.displayModeGraph")}</option>
            <option value="document">{t("novel.graph.displayModeDocument")}</option>
            <option value="mindmap">{t("novel.graph.displayModeMindmap")}</option>
          </select>
        </div>

        <div>
          <label htmlFor="graph-color-mode-select" className="text-xs text-muted-foreground mb-1 block">{t("graph.colorMode")}</label>
          <select id="graph-color-mode-select" value={colorMode}
            onChange={(e) => setColorMode(e.target.value as ColorMode)}
            className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="type">{t("graph.type")}</option>
            <option value="community">{t("graph.community")}</option>
          </select>
        </div>

        <div>
          <label htmlFor="graph-label-display-select" className="text-xs text-muted-foreground mb-1 block">{t("graph.labelDisplayOpt")}</label>
          <select
            id="graph-label-display-select"
            value={labelDisplayMode}
            onChange={(e) => setLabelDisplayMode(e.target.value as GraphLabelDisplayMode)}
            className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="all">{t("graph.labelDisplayAll")}</option>
            <option value="auto">{t("graph.labelDisplayAuto")}</option>
            <option value="focused">{t("graph.labelDisplayFocused")}</option>
          </select>
        </div>

        <div className="flex gap-2">
          <Button
            variant={showFilters ? "secondary" : "outline"}
            size="sm"
            onClick={() => setShowFilters(!showFilters)}
            className="flex-1 text-xs gap-1"
          >
            <Filter className="h-3 w-3" />
            {t("graph.filter")}
          </Button>
          <Button
            variant={showEdgeControls ? "secondary" : "outline"}
            size="sm"
            onClick={() => setShowEdgeControls(!showEdgeControls)}
            className="flex-1 text-xs gap-1"
          >
            <SlidersHorizontal className="h-3 w-3" />
            {t("graph.edgeSettings")}
          </Button>
        </div>

        {showEdgeControls && (
          <GraphEdgeControlsCard
            edgeStyle={edgeStyle}
            setEdgeStyle={setEdgeStyle}
            edgeColorHex={edgeColorHex}
            setEdgeColorHex={setEdgeColorHex}
            edgeStrengthPercent={edgeStrengthPercent}
            setEdgeStrengthPercent={setEdgeStrengthPercent}
          />
        )}

        <div className="flex flex-wrap gap-1.5 text-xs tabular-nums text-muted-foreground">
          <span className="rounded bg-muted px-1.5 py-0.5">{graphStats.filteredNodeCount}/{graphStats.nodeCount} {t("graph.pages", { count: graphStats.nodeCount })}</span>
          <span className="rounded bg-muted px-1.5 py-0.5">{graphStats.filteredEdgeCount}/{graphStats.edgeCount} {t("graph.links", { count: graphStats.edgeCount })}</span>
          {graphStats.hiddenCount > 0 && (
            <span className="rounded bg-warning/10 px-1.5 py-0.5 text-warning-foreground">
              {graphStats.hiddenCount} {t("graph.hidden")}
            </span>
          )}
        </div>

        <fieldset data-testid="dashboard-dimension-toggles" className="rounded-md border bg-card p-2">
          <legend className="px-1 text-xs text-muted-foreground">
            {t("novel.statusDashboard.toggles.dimensions")}
          </legend>
          <div className="grid grid-cols-2 gap-1">
            {DASHBOARD_DIM_TYPES.map((type) => {
              const label = t(`novel.graph.nodeTypeLabels.${type}`, { defaultValue: type })
              const checkboxId = `dashboard-dim-${type}`
              return (
                <label key={type} htmlFor={checkboxId} className="flex min-h-6 cursor-pointer items-center gap-1.5 text-xs">
                  <input
                    id={checkboxId}
                    type="checkbox"
                    checked={!dimHiddenTypes.has(type)}
                    onChange={() => {
                      setDimHiddenTypes((prev) => {
                        const next = toggleDashboardHiddenType(prev, type)
                        saveDashboardHiddenTypes(next)
                        return next
                      })
                    }}
                    className="h-3.5 w-3.5 accent-primary"
                  />
                  <span>{label}</span>
                </label>
              )
            })}
          </div>
        </fieldset>
      </div>
    </div>
  )
}
