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
import type { Foreshadowing } from "@/lib/novel/memory"
import { canRenderCanvasCharts, useVisualThemePalette, type VisualThemePalette } from "@/lib/visual-theme-palette"
import {
  buildForeshadowingChainModel,
  filterForeshadowingChainModel,
  type ForeshadowingChainModel,
  type ForeshadowingChainRow,
} from "./foreshadowing-visual-model"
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

export interface StatusDashboardVisualSeries {
  readonly entityBars: readonly DashboardBarItem[]
  readonly relationBars: readonly DashboardBarItem[]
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

const EMPTY_KNOWN_ENTITIES: readonly string[] = []
const SHARED_CHAIN_CACHE_LIMIT = 4

interface SharedChainCacheEntry {
  readonly anchor: number | null
  readonly stopWordsRaw: string
  readonly knownEntities: readonly string[]
  readonly model: ForeshadowingChainModel
}

const sharedChainModelCache = new WeakMap<readonly Foreshadowing[], SharedChainCacheEntry[]>()

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 在状态总览兄弟伏笔卡片间复用同一份 `buildForeshadowingChainModel` 基础模型：
 * 以 `items` 引用为 WeakMap 键，数据源替换后自动回收，消除重复计算与内存驻留。
 */
export function getSharedDashboardForeshadowingChainModel(params: {
  readonly items: readonly Foreshadowing[]
  readonly anchor: number | null
  readonly knownEntities?: readonly string[]
  readonly stopWordsRaw: string
}): ForeshadowingChainModel {
  const { items, anchor, stopWordsRaw } = params
  const knownEntities = params.knownEntities ?? EMPTY_KNOWN_ENTITIES
  const bucket = sharedChainModelCache.get(items)
  if (bucket) {
    const hit = bucket.find(
      (entry) =>
        entry.anchor === anchor &&
        entry.stopWordsRaw === stopWordsRaw &&
        sameStringList(entry.knownEntities, knownEntities),
    )
    if (hit) return hit.model
  }

  const themeStopWords = stopWordsRaw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

  const model = buildForeshadowingChainModel({
    items,
    anchor,
    knownEntities,
    themeStopWords,
    statusFilter: "all",
    windowId: "all",
    sortBy: "urgency",
  })

  const nextEntry: SharedChainCacheEntry = {
    anchor,
    stopWordsRaw,
    knownEntities,
    model,
  }
  if (bucket) {
    bucket.push(nextEntry)
    if (bucket.length > SHARED_CHAIN_CACHE_LIMIT) bucket.shift()
  } else {
    sharedChainModelCache.set(items, [nextEntry])
  }
  return model
}

/** 基于基础模型按状态与章节窗口派生轻量视图切片（委托 SSOT `filterForeshadowingChainModel`，零重复建索引）。 */
export function filterDashboardForeshadowingChainView(
  baseModel: ForeshadowingChainModel,
  statusFilter: "all" | "open" | "resolved" = "all",
  windowId = "all",
): {
  readonly rows: readonly ForeshadowingChainRow[]
  readonly viewStartChapter: number
  readonly viewEndChapter: number
} {
  const activePreset = baseModel.presets.find((p) => p.id === windowId) ?? baseModel.presets[0]
  const needsWindowFilter = Boolean(activePreset && activePreset.kind !== "all")
  if (statusFilter === "all" && !needsWindowFilter) {
    return {
      rows: baseModel.rows,
      viewStartChapter: activePreset?.start ?? baseModel.minChapter,
      viewEndChapter: activePreset?.end ?? baseModel.maxChapter,
    }
  }
  const projected = filterForeshadowingChainModel({
    index: baseModel,
    statusFilter,
    windowId,
    sortBy: "urgency",
  })
  return {
    rows: projected.rows,
    viewStartChapter: projected.viewStartChapter,
    viewEndChapter: projected.viewEndChapter,
  }
}

/** 纯函数：把状态总览的节点/边聚合为实体与关系可视化条图系列（零 IO、确定性排序）。 */
export function deriveStatusDashboardVisualSeries(params: {
  readonly fullCounts: Readonly<Record<string, number>>
  readonly edgeGroups: Readonly<Record<string, number>>
  readonly resolveEntityLabel?: (key: string) => string
}): StatusDashboardVisualSeries {
  const { fullCounts, edgeGroups, resolveEntityLabel } = params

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

  return { entityBars, relationBars }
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
            className={`min-h-6 rounded-full px-2.5 py-1 transition-colors ${leftMode === "entities" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
          >
            {t("novel.statusDashboard.visual.tabEntities")}
          </button>
          <button
            type="button"
            aria-pressed={leftMode === "relations"}
            data-testid="status-chart-tab-relations"
            onClick={() => onModeChange("relations")}
            className={`min-h-6 rounded-full px-2.5 py-1 transition-colors ${leftMode === "relations" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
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
  foreshadowingItems,
  anchor,
  knownEntities,
  chainModel: providedChainModel,
  onOpenForeshadowingStudio,
}: {
  readonly foreshadowingItems: readonly Foreshadowing[]
  readonly anchor: number | null
  readonly knownEntities: readonly string[]
  readonly chainModel?: ForeshadowingChainModel
  readonly onOpenForeshadowingStudio?: () => void
}) {
  const { t } = useTranslation()
  const [statusFilter, setStatusFilter] = useState<"all" | "open" | "resolved">("all")
  const [windowId, setWindowId] = useState("all")
  const stopWordsRaw = t("visualStudio.foreshadowingStudio.themeStopWords")
  const baseChainModel = useMemo(() => {
    if (providedChainModel) return providedChainModel
    if (foreshadowingItems.length === 0) return null
    return getSharedDashboardForeshadowingChainModel({
      items: foreshadowingItems,
      anchor,
      knownEntities,
      stopWordsRaw,
    })
  }, [anchor, foreshadowingItems, knownEntities, providedChainModel, stopWordsRaw])
  const filteredView = useMemo(
    () => (baseChainModel ? filterDashboardForeshadowingChainView(baseChainModel, statusFilter, windowId) : null),
    [baseChainModel, statusFilter, windowId],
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
                aria-pressed={statusFilter === id}
                data-testid={`status-swimlane-filter-${id}`}
                onClick={() => setStatusFilter(id)}
                className={`min-h-6 rounded-full px-2.5 py-1 transition-colors ${statusFilter === id ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {onOpenForeshadowingStudio ? (
            <button
              type="button"
              onClick={onOpenForeshadowingStudio}
              className="inline-flex min-h-6 items-center gap-1 rounded-full border border-primary/40 bg-primary/8 px-2.5 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15"
            >
              <span>{t("visualStudio.foreshadowingStudio.openStudioShort")}</span>
              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      {foreshadowingItems.length === 0 || !baseChainModel || !filteredView ? (
        <p className="py-8 text-center text-xs text-muted-foreground">
          {t("novel.statusDashboard.visual.swimlaneEmpty")}
        </p>
      ) : (
        <ForeshadowingTimelineChain
          rows={filteredView.rows}
          viewStartChapter={filteredView.viewStartChapter}
          viewEndChapter={filteredView.viewEndChapter}
          watermark={baseChainModel.watermark}
          presets={baseChainModel.presets}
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
  knownEntities = EMPTY_KNOWN_ENTITIES,
  chainModel,
  onOpenForeshadowingStudio,
}: {
  readonly fullCounts: Readonly<Record<string, number>>
  readonly edgeGroups: Readonly<Record<string, number>>
  readonly foreshadowingItems: readonly Foreshadowing[]
  readonly anchor: number | null
  readonly knownEntities?: readonly string[]
  readonly chainModel?: ForeshadowingChainModel
  readonly onOpenForeshadowingStudio?: () => void
}) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const [mounted, setMounted] = useState(false)
  const [leftMode, setLeftMode] = useState<"entities" | "relations">("entities")

  useEffect(() => {
    setMounted(true)
  }, [])

  const series = useMemo(
    () =>
      deriveStatusDashboardVisualSeries({
        fullCounts,
        edgeGroups,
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
    [edgeGroups, fullCounts, t],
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
        foreshadowingItems={foreshadowingItems}
        anchor={anchor}
        knownEntities={knownEntities}
        chainModel={chainModel}
        onOpenForeshadowingStudio={onOpenForeshadowingStudio}
      />
    </section>
  )
}
