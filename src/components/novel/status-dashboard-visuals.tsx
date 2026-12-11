// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * StatusDashboardVisuals — 状态总览宣纸驾驶舱 KPI 摘要条与五维明细卡片网格。
 *
 * 100% 保持既有 `data-testid` 与统计口径契约，零写回。
 */

import { useMemo, useState } from "react"
import type { TFunction } from "i18next"
import { ArrowUpRight, BookOpenCheck, Compass, GitBranch, GitFork, LayoutList, Lightbulb, Route, Users } from "lucide-react"
import { NOVEL_RELATION_LABELS } from "@/lib/novel/kernel"
import type { CanonFact } from "@/lib/novel/canon"
import type { CharacterState } from "@/lib/novel/character"
import type { Foreshadowing } from "@/lib/novel/memory"
import type { ForeshadowingChainModel } from "./foreshadowing-visual-model"
import { ForeshadowingTimelineChain } from "./foreshadowing-timeline-chain"
import { ForeshadowingPlotTree } from "./foreshadowing-plot-tree"
import {
  filterDashboardForeshadowingChainView,
  getSharedDashboardForeshadowingChainModel,
} from "./status-dashboard-charts"

const EMPTY_FORESHADOWING_ITEMS: readonly Foreshadowing[] = []
const EMPTY_KNOWN_ENTITIES: readonly string[] = []

/**
 * 人物状态展示行（与 character-state.ts characterStatesToContextText 同行格式）。
 * 置于 visuals 模块以消除 status-dashboard-view <-> status-dashboard-visuals 双向循环导入。
 */
export function formatCharacterStateLine(c: CharacterState, t?: TFunction): string {
  const location = c.currentLocation && c.currentLocation.length > 0 ? c.currentLocation : "—"
  const status = c.status && c.status.length > 0 ? c.status : "—"
  if (t) {
    return t("visualStudio.statusDashboard.characterStateLine", {
      name: c.characterName,
      location,
      status,
    })
  }
  return `${c.characterName}: ${location} (${status})`
}

export interface StatusDashboardKpiStripProps {
  readonly nodeCount: number
  readonly edgeCount: number
  readonly modeledCharacters: number
  readonly unmodeledCharacters: number
  readonly debtScore: number | null
  readonly unresolvedForeshadowing: number
  readonly canonFactCount: number | null
  readonly t: TFunction
}

export function StatusDashboardKpiStrip({
  nodeCount,
  edgeCount,
  modeledCharacters,
  unmodeledCharacters,
  debtScore,
  unresolvedForeshadowing,
  canonFactCount,
  t,
}: StatusDashboardKpiStripProps) {
  const healthTone =
    debtScore === null
      ? "bg-muted-foreground/40"
      : debtScore >= 80
        ? "bg-success"
        : debtScore >= 50
          ? "bg-warning"
          : "bg-destructive"
  return (
    <section
      data-testid="status-dashboard-kpi-strip"
      aria-label={t("novel.statusDashboard.visual.kpiAria")}
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5"
    >
      <div className="editorial-paper-sheet flex flex-col gap-1 p-3.5">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Compass className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("novel.statusDashboard.visual.kpiNodes")}
        </span>
        <span className="text-xl font-semibold tabular-nums text-foreground">{nodeCount}</span>
      </div>
      <div className="editorial-paper-sheet flex flex-col gap-1 p-3.5">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <GitBranch className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("novel.statusDashboard.visual.kpiEdges")}
        </span>
        <span className="text-xl font-semibold tabular-nums text-foreground">{edgeCount}</span>
      </div>
      <div className="editorial-paper-sheet flex flex-col gap-1 p-3.5">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Users className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("novel.statusDashboard.visual.kpiCharacters")}
        </span>
        <div className="flex items-baseline gap-1.5">
          <span className="text-xl font-semibold tabular-nums text-foreground">{modeledCharacters}</span>
          {unmodeledCharacters > 0 ? (
            <span className="text-[11px] text-muted-foreground">
              {t("visualStudio.statusDashboard.plusUnmodeled", { count: unmodeledCharacters })}
            </span>
          ) : null}
        </div>
      </div>
      <div className="editorial-paper-sheet flex flex-col gap-1.5 p-3.5">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Lightbulb className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("novel.statusDashboard.visual.kpiDebt")}
        </span>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-xl font-semibold tabular-nums text-foreground">
            {debtScore === null ? "—" : debtScore}
          </span>
          <span className="text-[11px] text-muted-foreground">
            {t("visualStudio.statusDashboard.unresolvedShort", { count: unresolvedForeshadowing })}
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/70">
          <div
            className={`h-full rounded-full ${healthTone}`}
            style={{ width: `${debtScore === null ? 0 : Math.max(6, Math.min(100, debtScore))}%` }}
          />
        </div>
      </div>
      <div className="editorial-paper-sheet flex flex-col gap-1 p-3.5">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <BookOpenCheck className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("novel.statusDashboard.visual.kpiCanon")}
        </span>
        <span className="text-xl font-semibold tabular-nums text-foreground">
          {canonFactCount === null ? "—" : canonFactCount}
        </span>
      </div>
    </section>
  )
}

export interface StatusDashboardDetailCardsProps {
  readonly fullCounts: Readonly<Record<string, number>>
  readonly edgeGroups: Readonly<Record<string, number>>
  readonly edgeCount: number
  readonly characterRows: { readonly matched: readonly CharacterState[]; readonly unmodeledCount: number }
  readonly foreshadowingView: {
    readonly statusCounts: Readonly<Record<string, number>>
    readonly debt: {
      readonly debtScore: number
      readonly criticalCount: number
      readonly warningCount: number
      readonly totalUnresolved: number
    }
    readonly visible: readonly Foreshadowing[]
    readonly hiddenCount: number
    readonly total: number
  } | null
  readonly canonFacts: readonly CanonFact[]
  readonly canonCapped: boolean
  readonly canonCap: number
  readonly canonJoin: { readonly ruleCount: number; readonly timelineCount: number }
  readonly tauriHost: boolean
  readonly emptyText: string
  readonly foreshadowingItems?: readonly Foreshadowing[]
  readonly anchor?: number | null
  readonly knownEntities?: readonly string[]
  readonly chainModel?: ForeshadowingChainModel
  readonly onOpenForeshadowingStudio?: () => void
  readonly t: TFunction
}

type DashboardForeshadowingMode = "tree" | "timeline" | "list"

function DashboardForeshadowingHeader({
  foreshadowingView,
  mode,
  onModeChange,
  onOpenForeshadowingStudio,
  t,
}: {
  readonly foreshadowingView: StatusDashboardDetailCardsProps["foreshadowingView"]
  readonly mode: DashboardForeshadowingMode
  readonly onModeChange: (next: DashboardForeshadowingMode) => void
  readonly onOpenForeshadowingStudio?: () => void
  readonly t: TFunction
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2.5">
      <div className="min-w-0">
        <h2 id="dashboard-foreshadowing" className="text-sm font-semibold text-foreground">
          {t("novel.statusDashboard.dims.foreshadowing")}
        </h2>
        {foreshadowingView && foreshadowingView.total > 0 ? (
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
            <span className="font-medium text-foreground">
              {t("visualStudio.statusDashboard.foreshadowingCounts", {
                planted: foreshadowingView.statusCounts["planted"] ?? 0,
                advanced: foreshadowingView.statusCounts["advanced"] ?? 0,
                resolved: foreshadowingView.statusCounts["resolved"] ?? 0,
              })}
            </span>
            <span className="text-muted-foreground">
              {t("visualStudio.statusDashboard.debtSummary", {
                score: foreshadowingView.debt.debtScore,
                critical: foreshadowingView.debt.criticalCount,
                warning: foreshadowingView.debt.warningCount,
                unresolved: foreshadowingView.debt.totalUnresolved,
              })}
            </span>
          </div>
        ) : null}
      </div>

      {foreshadowingView && foreshadowingView.total > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t("visualStudio.foreshadowingStudio.viewSwitchAria")}
            className="flex items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[11px]"
          >
            <button
              type="button"
              aria-pressed={mode === "tree"}
              data-testid="dashboard-foreshadowing-tab-tree"
              onClick={() => onModeChange("tree")}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 transition-colors ${
                mode === "tree" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <GitFork className="h-3 w-3" aria-hidden="true" />
              <span>{t("visualStudio.foreshadowingStudio.tabTree")}</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === "timeline"}
              data-testid="dashboard-foreshadowing-tab-timeline"
              onClick={() => onModeChange("timeline")}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 transition-colors ${
                mode === "timeline" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Route className="h-3 w-3" aria-hidden="true" />
              <span>{t("visualStudio.foreshadowingStudio.tabTimeline")}</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === "list"}
              data-testid="dashboard-foreshadowing-tab-list"
              onClick={() => onModeChange("list")}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 transition-colors ${
                mode === "list" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <LayoutList className="h-3 w-3" aria-hidden="true" />
              <span>{t("visualStudio.foreshadowingStudio.tabList")}</span>
            </button>
          </div>

          {onOpenForeshadowingStudio ? (
            <button
              type="button"
              data-testid="dashboard-open-foreshadowing-studio"
              onClick={onOpenForeshadowingStudio}
              className="inline-flex items-center gap-1 rounded-full border border-primary/45 bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15"
            >
              <span>{t("visualStudio.foreshadowingStudio.openStudioBtn")}</span>
              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function StatusDashboardForeshadowingCard({
  foreshadowingView,
  foreshadowingItems,
  anchor = null,
  knownEntities = EMPTY_KNOWN_ENTITIES,
  chainModel: providedChainModel,
  onOpenForeshadowingStudio,
  emptyText,
  t,
}: Pick<
  StatusDashboardDetailCardsProps,
  | "foreshadowingView"
  | "foreshadowingItems"
  | "anchor"
  | "knownEntities"
  | "chainModel"
  | "onOpenForeshadowingStudio"
  | "emptyText"
  | "t"
>) {
  const [mode, setMode] = useState<DashboardForeshadowingMode>("tree")
  const [windowId, setWindowId] = useState("all")
  const itemsForModel = useMemo(
    () => foreshadowingItems ?? foreshadowingView?.visible ?? EMPTY_FORESHADOWING_ITEMS,
    [foreshadowingItems, foreshadowingView?.visible],
  )
  const stopWordsRaw = t("visualStudio.foreshadowingStudio.themeStopWords")
  const hasForeshadowing = Boolean(foreshadowingView && foreshadowingView.total > 0)
  const baseChainModel = useMemo(() => {
    if (providedChainModel) return providedChainModel
    if (!hasForeshadowing) return null
    return getSharedDashboardForeshadowingChainModel({
      items: itemsForModel,
      anchor,
      knownEntities,
      stopWordsRaw,
    })
  }, [anchor, hasForeshadowing, itemsForModel, knownEntities, providedChainModel, stopWordsRaw])
  const timelineView = useMemo(
    () => (baseChainModel ? filterDashboardForeshadowingChainView(baseChainModel, "all", windowId) : null),
    [baseChainModel, windowId],
  )

  return (
    <section
      aria-labelledby="dashboard-foreshadowing"
      data-testid="dashboard-card-foreshadowing"
      className="editorial-paper-sheet p-4"
    >
      <DashboardForeshadowingHeader
        foreshadowingView={foreshadowingView}
        mode={mode}
        onModeChange={setMode}
        onOpenForeshadowingStudio={onOpenForeshadowingStudio}
        t={t}
      />

      {foreshadowingView && foreshadowingView.total > 0 && baseChainModel && timelineView ? (
        <div className="space-y-3 text-sm">
          {mode === "tree" ? (
            <ForeshadowingPlotTree
              rows={baseChainModel.rows}
              maxChapter={baseChainModel.maxChapter}
              totalOpen={baseChainModel.counts.open}
              totalResolved={baseChainModel.counts.resolved}
              totalCritical={baseChainModel.counts.critical}
              defaultDisplayMode="outline"
              showInlineDetail
            />
          ) : mode === "timeline" ? (
            <ForeshadowingTimelineChain
              rows={timelineView.rows}
              viewStartChapter={timelineView.viewStartChapter}
              viewEndChapter={timelineView.viewEndChapter}
              watermark={baseChainModel.watermark}
              presets={baseChainModel.presets}
              activeWindowId={windowId}
              onWindowChange={setWindowId}
              initialVisibleCount={14}
              showInlineDetail
            />
          ) : (
            <ul className="flex flex-wrap gap-1.5 text-xs">
              {foreshadowingView.visible.map((item) => (
                <li
                  key={item.id}
                  className="rounded-md border border-border/70 bg-background/70 px-2 py-1 text-foreground"
                >
                  {t("visualStudio.statusDashboard.foreshadowingItem", {
                    name: item.name,
                    chapter: item.plantedChapter,
                  })}
                </li>
              ))}
            </ul>
          )}
          {foreshadowingView.hiddenCount > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2">
              <p data-testid="foreshadowing-truncated" className="text-xs text-muted-foreground">
                {t("novel.statusDashboard.foreshadowingMore", {
                  count: foreshadowingView.hiddenCount,
                })}
              </p>
              {onOpenForeshadowingStudio ? (
                <button
                  type="button"
                  onClick={onOpenForeshadowingStudio}
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                >
                  <span>{t("visualStudio.foreshadowingStudio.openStudioBtn")}</span>
                  <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {emptyText}
        </p>
      )}
    </section>
  )
}

function StatusDashboardCanonCard({
  canonFacts,
  canonCapped,
  canonCap,
  canonJoin,
  tauriHost,
  t,
}: Pick<StatusDashboardDetailCardsProps, "canonFacts" | "canonCapped" | "canonCap" | "canonJoin" | "tauriHost" | "t">) {
  return (
    <section aria-labelledby="dashboard-canon" className="editorial-paper-sheet p-4">
      <h2 id="dashboard-canon" className="mb-2 text-sm font-semibold text-foreground">
        {t("novel.statusDashboard.dims.canon")}
      </h2>
      {!tauriHost ? (
        <p data-testid="canon-degraded" className="text-sm text-muted-foreground">
          {t("novel.statusDashboard.degraded.canonNonTauri")}
        </p>
      ) : canonFacts.length > 0 ? (
        <div data-testid="dashboard-card-canon" className="space-y-1 text-sm">
          <p className="font-medium text-foreground">
            {t("visualStudio.statusDashboard.canonFactsCount", { count: canonFacts.length })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("visualStudio.statusDashboard.canonJoinCounts", {
              rules: canonJoin.ruleCount,
              timelines: canonJoin.timelineCount,
            })}
          </p>
          {canonCapped && (
            <p className="text-xs text-muted-foreground">
              {t("novel.statusDashboard.canonTruncated", {
                shown: canonFacts.length,
                cap: canonCap,
              })}
            </p>
          )}
        </div>
      ) : (
        <p data-testid="dashboard-card-canon" className="text-sm text-muted-foreground">
          {t("visualStudio.statusDashboard.noCanonFacts")}
        </p>
      )}
    </section>
  )
}

export function StatusDashboardDetailCards({
  fullCounts,
  edgeGroups,
  edgeCount,
  characterRows,
  foreshadowingView,
  canonFacts,
  canonCapped,
  canonCap,
  canonJoin,
  tauriHost,
  emptyText,
  foreshadowingItems,
  anchor,
  knownEntities,
  chainModel,
  onOpenForeshadowingStudio,
  t,
}: StatusDashboardDetailCardsProps) {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-3">
        <section aria-labelledby="dashboard-relations" className="editorial-paper-sheet p-4">
        <h2 id="dashboard-relations" className="mb-2.5 text-sm font-semibold text-foreground">
          {t("novel.statusDashboard.dims.relations")}
        </h2>
        {edgeCount > 0 ? (
          <div data-testid="dashboard-card-relations" className="space-y-2 text-sm">
            <p className="font-medium text-foreground">
              {t("visualStudio.statusDashboard.edgesTotal", { count: edgeCount })}
            </p>
            <ul className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
              {Object.entries(edgeGroups).map(([relation, count]) => (
                <li key={relation} className="rounded-full border border-border/75 bg-muted/35 px-2.5 py-0.5">
                  {t("visualStudio.statusDashboard.relationItem", {
                    label: NOVEL_RELATION_LABELS[relation] ?? relation,
                    count,
                  })}
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              {t("visualStudio.statusDashboard.entityBreakdown", {
                characters: fullCounts["character"] ?? 0,
                organizations: fullCounts["organization"] ?? 0,
                events: fullCounts["event"] ?? 0,
              })}
            </p>
          </div>
        ) : (
          <p data-testid="dashboard-card-relations" className="text-sm text-muted-foreground">
            {emptyText}
          </p>
        )}
      </section>

      <section aria-labelledby="dashboard-scenes" className="editorial-paper-sheet p-4">
        <h2 id="dashboard-scenes" className="mb-2.5 text-sm font-semibold text-foreground">
          {t("novel.statusDashboard.dims.scenes")}
        </h2>
        <div data-testid="dashboard-card-scenes" className="space-y-2 text-sm">
          <div className="flex flex-wrap gap-2">
            <span className="rounded-lg border border-border/75 bg-background/70 px-3 py-1.5 text-xs font-medium text-foreground">
              {t("visualStudio.statusDashboard.sceneBreakdown", {
                locations: fullCounts["location"] ?? 0,
                chapters: fullCounts["chapter"] ?? 0,
              })}
            </span>
          </div>
          {(fullCounts["location"] ?? 0) === 0 && (fullCounts["chapter"] ?? 0) === 0 && (
            <p className="text-muted-foreground">{emptyText}</p>
          )}
        </div>
      </section>

      <StatusDashboardCanonCard
        canonFacts={canonFacts}
        canonCapped={canonCapped}
        canonCap={canonCap}
        canonJoin={canonJoin}
        tauriHost={tauriHost}
        t={t}
      />
      </div>

      <section aria-labelledby="dashboard-characters" className="editorial-paper-sheet p-4">
        <h2 id="dashboard-characters" className="mb-2.5 text-sm font-semibold text-foreground">
          {t("novel.statusDashboard.dims.characters")}
        </h2>
        {characterRows.matched.length > 0 ? (
          <div data-testid="dashboard-card-characters" className="space-y-2 text-sm">
            <ul className="grid gap-2 sm:grid-cols-2">
              {characterRows.matched.map((c) => (
                <li
                  key={c.characterName}
                  data-testid="dashboard-character-row"
                  className="flex items-start gap-2 rounded-lg border border-border/70 bg-background/70 px-2.5 py-2 text-xs"
                >
                  <span
                    aria-hidden="true"
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary"
                  >
                    {c.characterName.slice(0, 1)}
                  </span>
                  <span className="min-w-0 flex-1 leading-5 text-foreground">{formatCharacterStateLine(c, t)}</span>
                </li>
              ))}
            </ul>
            {characterRows.unmodeledCount > 0 && (
              <p className="text-xs text-muted-foreground">
                {t("novel.statusDashboard.charactersUnmodeled", {
                  count: characterRows.unmodeledCount,
                })}
              </p>
            )}
          </div>
        ) : (
          <p data-testid="dashboard-card-characters" className="text-sm text-muted-foreground">
            {emptyText}
          </p>
        )}
      </section>

      <StatusDashboardForeshadowingCard
        foreshadowingView={foreshadowingView}
        foreshadowingItems={foreshadowingItems}
        anchor={anchor}
        knownEntities={knownEntities}
        chainModel={chainModel}
        onOpenForeshadowingStudio={onOpenForeshadowingStudio}
        emptyText={emptyText}
        t={t}
      />
    </div>
  )
}
