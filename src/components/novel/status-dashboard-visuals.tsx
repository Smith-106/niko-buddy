// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * StatusDashboardVisuals — 状态总览宣纸驾驶舱 KPI 摘要条与五维明细卡片网格。
 *
 * 100% 保持既有 `data-testid` 与统计口径契约，零写回。
 */

import type { TFunction } from "i18next"
import { BookOpenCheck, Compass, GitBranch, Lightbulb, Users } from "lucide-react"
import { NOVEL_RELATION_LABELS } from "@/lib/novel"
import type { CanonFact } from "@/lib/novel/canon"
import type { CharacterState } from "@/lib/novel/character"
import type { Foreshadowing } from "@/lib/novel/memory"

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
  readonly t: TFunction
}

function StatusDashboardForeshadowingCard({
  foreshadowingView,
  emptyText,
  t,
}: Pick<StatusDashboardDetailCardsProps, "foreshadowingView" | "emptyText" | "t">) {
  return (
    <section aria-labelledby="dashboard-foreshadowing" className="editorial-paper-sheet p-4">
      <h2 id="dashboard-foreshadowing" className="mb-2.5 text-sm font-semibold text-foreground">
        {t("novel.statusDashboard.dims.foreshadowing")}
      </h2>
      {foreshadowingView && foreshadowingView.total > 0 ? (
        <div data-testid="dashboard-card-foreshadowing" className="space-y-2 text-sm">
          <p className="text-xs font-medium text-foreground">
            {t("visualStudio.statusDashboard.foreshadowingCounts", {
              planted: foreshadowingView.statusCounts["planted"] ?? 0,
              advanced: foreshadowingView.statusCounts["advanced"] ?? 0,
              resolved: foreshadowingView.statusCounts["resolved"] ?? 0,
            })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("visualStudio.statusDashboard.debtSummary", {
              score: foreshadowingView.debt.debtScore,
              critical: foreshadowingView.debt.criticalCount,
              warning: foreshadowingView.debt.warningCount,
              unresolved: foreshadowingView.debt.totalUnresolved,
            })}
          </p>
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
          {foreshadowingView.hiddenCount > 0 && (
            <p data-testid="foreshadowing-truncated" className="text-xs text-muted-foreground">
              {t("novel.statusDashboard.foreshadowingMore", {
                count: foreshadowingView.hiddenCount,
              })}
            </p>
          )}
        </div>
      ) : (
        <p data-testid="dashboard-card-foreshadowing" className="text-sm text-muted-foreground">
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

      <div className="grid gap-4 lg:grid-cols-2">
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
        emptyText={emptyText}
        t={t}
      />
      </div>
    </div>
  )
}
