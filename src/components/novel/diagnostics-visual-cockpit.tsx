// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 诊断中心可视化概览驾驶舱（健康评分环 + 状态分段条 + 门控漏斗与预算归因成本图）：
 * - 严格只读消费 `HealthReport` 与 `.novel/run-events.jsonl`（经 `@/lib/novel/pipeline` 公开入口）；
 * - 遵循 R-04 三态铁律与零造数原则：无事件或无 budgetCost 时显式展示空态说明。
 */

import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { Activity, Coins, Gauge, Layers } from "lucide-react"
import { useStudioTabs } from "@/components/ui/studio-tabs"
import type { HealthReport } from "@/lib/diagnostics/health-check"
import {
  aggregateBudgetCost,
  createFsRunEventLedgerStoreDeps,
  loadRunEventLedgerStore,
  readGateRunPayload,
  type RunEvent,
  type RunEventLedger,
} from "@/lib/novel/pipeline"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import { canRenderCanvasCharts, useVisualThemePalette } from "@/lib/visual-theme-palette"
import type {
  AttributionChartRowInput,
  AttributionMetricMode,
  FunnelChartStageInput,
} from "./diagnostics-budget-echarts"

const LazyDiagnosticsBudgetECharts = lazy(() => import("./diagnostics-budget-echarts"))

export type AttributionDimension = "kind" | "actor" | "model"

const ATTRIBUTION_TABS: readonly { id: AttributionDimension; labelKey: string }[] = [
  { id: "kind", labelKey: "visualStudio.diagnostics.tabKind" },
  { id: "actor", labelKey: "visualStudio.diagnostics.tabActor" },
  { id: "model", labelKey: "visualStudio.diagnostics.tabModel" },
]

const ATTRIBUTION_TAB_IDS: readonly AttributionDimension[] = ATTRIBUTION_TABS.map((tab) => tab.id)

export interface DiagnosticsHealthSummary {
  readonly total: number
  readonly healthy: number
  readonly degraded: number
  readonly attention: number
  readonly unavailable: number
  readonly unknown: number
  readonly healthyRatio: number
}

export interface DiagnosticsVisualData {
  readonly health: DiagnosticsHealthSummary
  readonly funnelStages: readonly FunnelChartStageInput[]
  readonly totalLedgerEvents: number
  readonly hasLedgerEvents: boolean
  readonly hasBudgetData: boolean
  readonly totalTokens: number
  readonly totalCalls: number
  readonly totalWallclockMs: number
  readonly gateRunCount: number
  readonly gatePassCount: number
  readonly gateFailCount: number
  readonly retryCount: number
  readonly byKind: readonly AttributionChartRowInput[]
  readonly byActor: readonly AttributionChartRowInput[]
  readonly byModel: readonly AttributionChartRowInput[]
}

function resolveEventKindLabel(kind: string, t?: TFunction): string {
  if (!t) return kind
  switch (kind) {
    case "generate":
      return t("visualStudio.diagnostics.kindGenerate")
    case "gate-run":
      return t("visualStudio.diagnostics.kindGateRun")
    case "retrieval":
      return t("visualStudio.diagnostics.kindRetrieval")
    case "retry":
      return t("visualStudio.diagnostics.kindRetry")
    case "accept":
      return t("visualStudio.diagnostics.kindAccept")
    case "kb-rebuild":
      return t("visualStudio.diagnostics.kindKbRebuild")
    case "quota":
      return t("visualStudio.diagnostics.kindQuota")
    case "stage":
      return t("visualStudio.diagnostics.kindStage")
    case "error":
      return t("visualStudio.diagnostics.kindError")
    default:
      return kind
  }
}

function resolveActorLabel(actor: string, t?: TFunction): string {
  if (!t) return actor
  switch (actor) {
    case "writer":
      return t("visualStudio.diagnostics.actorWriter")
    case "critic":
      return t("visualStudio.diagnostics.actorCritic")
    case "reviser":
      return t("visualStudio.diagnostics.actorReviser")
    case "arbiter":
      return t("visualStudio.diagnostics.actorArbiter")
    case "judge":
      return t("visualStudio.diagnostics.actorJudge")
    case "system":
      return t("visualStudio.diagnostics.actorSystem")
    case "user":
      return t("visualStudio.diagnostics.actorUser")
    default:
      return actor
  }
}

function groupBudgetAttribution(
  events: readonly RunEvent[],
  keyExtractor: (event: RunEvent) => string,
  labelResolver: (key: string) => string,
): AttributionChartRowInput[] {
  const buckets = new Map<string, RunEvent[]>()
  for (const event of events) {
    if (!event.budgetCost) continue
    const key = keyExtractor(event)
    const list = buckets.get(key)
    if (list) list.push(event)
    else buckets.set(key, [event])
  }

  const rawRows = [...buckets.entries()]
    .map(([key, list]) => {
      const agg = aggregateBudgetCost(list)
      return {
        key,
        label: labelResolver(key),
        tokens: agg.tokens,
        calls: agg.calls,
        wallclockMs: agg.wallclockMs,
        eventsCounted: agg.eventsCounted,
      }
    })
    .filter((row) => row.tokens > 0 || row.calls > 0 || row.wallclockMs > 0)

  const totalTokens = rawRows.reduce((sum, r) => sum + r.tokens, 0)
  const totalCalls = rawRows.reduce((sum, r) => sum + r.calls, 0)
  const totalWallclockMs = rawRows.reduce((sum, r) => sum + r.wallclockMs, 0)

  return rawRows
    .map((row) => {
      const shareBase = totalTokens > 0 ? totalTokens : totalCalls > 0 ? totalCalls : totalWallclockMs
      const numerator = totalTokens > 0 ? row.tokens : totalCalls > 0 ? row.calls : row.wallclockMs
      return {
        ...row,
        sharePct: shareBase > 0 ? Math.round((numerator / shareBase) * 100) : 0,
      }
    })
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls || b.wallclockMs - a.wallclockMs || a.label.localeCompare(b.label))
}

/** 纯函数：从 HealthReport 与 RunEventLedger 派生健康概览、门控流水线漏斗与预算归因数据。 */
export function deriveDiagnosticsVisualData(
  report: HealthReport,
  ledger: RunEventLedger | null,
  t?: TFunction,
): DiagnosticsVisualData {
  let healthy = 0
  let degraded = 0
  let attention = 0
  let unavailable = 0
  let unknown = 0

  for (const item of report.items) {
    if (item.status === "healthy") healthy += 1
    else if (item.status === "degraded") degraded += 1
    else if (item.status === "attention_required") attention += 1
    else if (item.status === "unavailable") unavailable += 1
    else unknown += 1
  }

  const total = report.items.length
  const healthyRatio = total > 0 ? Math.round((healthy / total) * 100) : 0

  const events = ledger?.events ?? []
  let retrievalCount = 0
  let generateCount = 0
  let gateRunCount = 0
  let gatePassCount = 0
  let gateFailCount = 0
  let retryCount = 0
  let acceptCount = 0

  for (const event of events) {
    if (event.kind === "retrieval") retrievalCount += 1
    else if (event.kind === "generate") generateCount += 1
    else if (event.kind === "retry") retryCount += 1
    else if (event.kind === "accept") acceptCount += 1
    else if (event.kind === "gate-run") {
      gateRunCount += 1
      const payload = readGateRunPayload(event)
      if (payload?.status === "pass") gatePassCount += 1
      else if (payload?.status === "fail") gateFailCount += 1
    }
  }

  const rawStages: Array<{
    key: string
    label: string
    count: number
    tone: FunnelChartStageInput["tone"]
  }> = [
    { key: "retrieval", label: t ? t("visualStudio.diagnostics.stageRetrieval") : "retrieval", count: retrievalCount, tone: "info" },
    { key: "generate", label: t ? t("visualStudio.diagnostics.stageGenerate") : "generate", count: generateCount, tone: "primary" },
    { key: "gate-run", label: t ? t("visualStudio.diagnostics.stageGateRun") : "gate-run", count: gateRunCount, tone: "info" },
    { key: "gate-pass", label: t ? t("visualStudio.diagnostics.stageGatePass") : "gate-pass", count: gatePassCount, tone: "success" },
    { key: "retry", label: t ? t("visualStudio.diagnostics.stageRetry") : "retry", count: retryCount, tone: "warning" },
    { key: "accept", label: t ? t("visualStudio.diagnostics.stageAccept") : "accept", count: acceptCount, tone: "success" },
  ]
  const funnelMax = rawStages.reduce((mx, s) => Math.max(mx, s.count), 0)
  const funnelStages: FunnelChartStageInput[] = rawStages.map((s) => ({
    ...s,
    sharePct: funnelMax > 0 ? Math.round((s.count / funnelMax) * 100) : 0,
  }))

  const agg = aggregateBudgetCost(events)
  const byKind = groupBudgetAttribution(events, (e) => e.kind, (k) => resolveEventKindLabel(k, t))
  const byActor = groupBudgetAttribution(events, (e) => e.actor, (k) => resolveActorLabel(k, t))
  const unsetModelLabel = t ? t("visualStudio.diagnostics.unsetModel") : "unset"
  const byModel = groupBudgetAttribution(
    events,
    (e) => (e.modelId && e.modelId.trim() ? e.modelId.trim() : "__unset__"),
    (k) => (k === "__unset__" ? unsetModelLabel : k),
  )

  return {
    health: { total, healthy, degraded, attention, unavailable, unknown, healthyRatio },
    funnelStages,
    totalLedgerEvents: events.length,
    hasLedgerEvents: events.length > 0,
    hasBudgetData: agg.eventsCounted > 0 && (agg.tokens > 0 || agg.calls > 0 || agg.wallclockMs > 0),
    totalTokens: agg.tokens,
    totalCalls: agg.calls,
    totalWallclockMs: agg.wallclockMs,
    gateRunCount,
    gatePassCount,
    gateFailCount,
    retryCount,
    byKind,
    byActor,
    byModel,
  }
}

function HealthRadialRing({ ratio, healthy, total }: { ratio: number; healthy: number; total: number }) {
  const { t } = useTranslation()
  const radius = 26
  const circumference = 2 * Math.PI * radius
  const dashOffset = total > 0 ? circumference * (1 - Math.min(100, Math.max(0, ratio)) / 100) : circumference
  const ringTone =
    total === 0
      ? "text-muted-foreground/45"
      : ratio >= 80
        ? "text-success"
        : ratio >= 50
          ? "text-warning"
          : "text-destructive"

  return (
    <div className="flex items-center gap-3">
      <div className="relative h-16 w-16 shrink-0">
        <svg viewBox="0 0 64 64" className="h-full w-full -rotate-90" aria-hidden="true">
          <circle cx="32" cy="32" r={radius} fill="none" stroke="currentColor" strokeWidth="6" className="text-muted/60" />
          <circle
            cx="32"
            cy="32"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="6"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            className={ringTone}
          />
        </svg>
        <span className="absolute inset-0 flex items-center justify-center text-xs font-semibold tabular-nums text-foreground">
          {total > 0 ? `${ratio}%` : "—"}
        </span>
      </div>
      <div className="min-w-0">
        <div className="text-xs font-semibold text-foreground">{t("visualStudio.diagnostics.healthPassRateTitle")}</div>
        <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">
          {total > 0
            ? t("visualStudio.diagnostics.healthCountRatio", { healthy, total })
            : t("visualStudio.diagnostics.noChecksYet")}
        </div>
      </div>
    </div>
  )
}

function FallbackFunnelAndAttribution({
  funnelStages,
  rows,
  metricMode,
}: {
  funnelStages: readonly FunnelChartStageInput[]
  rows: readonly AttributionChartRowInput[]
  metricMode: AttributionMetricMode
}) {
  const { t } = useTranslation()
  const activeFunnel = funnelStages.filter((s) => s.count > 0)
  const metricText =
    metricMode === "calls"
      ? t("visualStudio.diagnostics.byCalls")
      : metricMode === "wallclockMs"
        ? t("visualStudio.diagnostics.byDurationSec")
        : t("visualStudio.diagnostics.byTokensShort")
  return (
    <div data-testid="diagnostics-budget-fallback" className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <div className="rounded-lg border border-border/80 bg-card/60 p-3">
        <div className="mb-2 text-xs font-medium text-foreground">{t("visualStudio.diagnostics.funnelTitle")}</div>
        {activeFunnel.length > 0 ? (
          <div className="space-y-1.5">
            {activeFunnel.map((stage) => (
              <div key={stage.key} className="space-y-0.5 text-xs">
                <div className="flex items-center justify-between tabular-nums">
                  <span className="text-foreground">{stage.label}</span>
                  <span className="text-muted-foreground">
                    {stage.count} ({stage.sharePct}%)
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full bg-primary/70" style={{ width: `${Math.max(8, stage.sharePct)}%` }} />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="py-6 text-center text-xs text-muted-foreground">{t("visualStudio.diagnostics.funnelEmpty")}</p>
        )}
      </div>

      <div className="rounded-lg border border-border/80 bg-card/60 p-3">
        <div className="mb-2 text-xs font-medium text-foreground">
          {t("visualStudio.diagnostics.attributionTitleWithMetric", { metric: metricText })}
        </div>
        {rows.length > 0 ? (
          <div className="space-y-1.5">
            {rows.slice(0, 7).map((row) => (
              <div key={row.key} className="space-y-0.5 text-xs">
                <div className="flex items-center justify-between gap-2 tabular-nums">
                  <span className="truncate text-foreground">{row.label}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {metricMode === "calls"
                      ? t("visualStudio.diagnostics.callsShort", { count: row.calls })
                      : metricMode === "wallclockMs"
                        ? `${(row.wallclockMs / 1000).toFixed(1)}s`
                        : `${row.tokens.toLocaleString()} tok`}{" "}
                    · {row.sharePct}%
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full bg-primary/70" style={{ width: `${Math.max(6, row.sharePct)}%` }} />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="py-6 text-center text-xs text-muted-foreground">
            {t("visualStudio.diagnostics.attributionEmpty")}
          </p>
        )}
      </div>
    </div>
  )
}

function HealthStatusDistributionBar({ health }: { health: DiagnosticsHealthSummary }) {
  const { t } = useTranslation()
  const segments: Array<{ key: string; label: string; count: number; barClass: string }> = [
    { key: "healthy", label: t("visualStudio.diagnostics.statusHealthy"), count: health.healthy, barClass: "bg-success" },
    { key: "degraded", label: t("visualStudio.diagnostics.statusDegraded"), count: health.degraded, barClass: "bg-warning" },
    { key: "attention", label: t("visualStudio.diagnostics.statusAttention"), count: health.attention, barClass: "bg-destructive" },
    { key: "unavailable", label: t("visualStudio.diagnostics.statusUnavailable"), count: health.unavailable, barClass: "bg-destructive/60" },
    { key: "unknown", label: t("visualStudio.diagnostics.statusUnknown"), count: health.unknown, barClass: "bg-muted-foreground/45" },
  ]

  return (
    <div className="min-w-[220px] flex-1">
      <div className="mb-1.5 flex items-center justify-between text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <Gauge className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("visualStudio.diagnostics.healthDistTitle")}
        </span>
        <span className="tabular-nums">{t("visualStudio.diagnostics.totalChecks", { total: health.total })}</span>
      </div>
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
        {segments.map((seg) =>
          seg.count > 0 && health.total > 0 ? (
            <div
              key={seg.key}
              title={t("visualStudio.diagnostics.statusSegmentTitle", { label: seg.label, count: seg.count })}
              className={`h-full ${seg.barClass}`}
              style={{ width: `${(seg.count / health.total) * 100}%` }}
            />
          ) : null,
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] tabular-nums text-muted-foreground">
        {segments
          .filter((seg) => seg.count > 0)
          .map((seg) => (
            <span key={seg.key} className="inline-flex items-center gap-1">
              <span className={`h-2 w-2 rounded-full ${seg.barClass}`} />
              {seg.label} {seg.count}
            </span>
          ))}
      </div>
    </div>
  )
}

function BudgetKpiStrip({ data }: { data: DiagnosticsVisualData }) {
  const { t } = useTranslation()
  const gatePassRate =
    data.gateRunCount > 0 ? `${Math.round((data.gatePassCount / data.gateRunCount) * 100)}%` : "—"
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
      <div className="rounded-lg border border-border/75 bg-card/70 px-3 py-2">
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <Layers className="h-3 w-3" aria-hidden="true" />
          {t("visualStudio.diagnostics.kpiLedgerEvents")}
        </div>
        <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
          {data.totalLedgerEvents.toLocaleString()}
        </div>
      </div>
      <div className="rounded-lg border border-border/75 bg-card/70 px-3 py-2">
        <div className="text-[11px] text-muted-foreground">{t("visualStudio.diagnostics.kpiTokens")}</div>
        <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
          {data.hasBudgetData ? data.totalTokens.toLocaleString() : "—"}
        </div>
      </div>
      <div className="rounded-lg border border-border/75 bg-card/70 px-3 py-2">
        <div className="text-[11px] text-muted-foreground">{t("visualStudio.diagnostics.kpiCallsDuration")}</div>
        <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
          {data.hasBudgetData
            ? t("visualStudio.diagnostics.callsDurationValue", {
                calls: data.totalCalls.toLocaleString(),
                sec: (data.totalWallclockMs / 1000).toFixed(1),
              })
            : "—"}
        </div>
      </div>
      <div className="rounded-lg border border-border/75 bg-card/70 px-3 py-2">
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <Activity className="h-3 w-3" aria-hidden="true" />
          {t("visualStudio.diagnostics.kpiGatePassRetry")}
        </div>
        <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
          {gatePassRate} · {t("visualStudio.diagnostics.retriesShort", { count: data.retryCount })}
        </div>
      </div>
    </div>
  )
}

export interface DiagnosticsVisualCockpitProps {
  readonly report: HealthReport
  readonly ledger?: RunEventLedger | null
}

export function DiagnosticsVisualCockpit(props: DiagnosticsVisualCockpitProps) {
  const { report, ledger: providedLedger } = props
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const [mounted, setMounted] = useState(false)
  const [dimension, setDimension] = useState<AttributionDimension>("kind")
  const [loadedLedger, setLoadedLedger] = useState<RunEventLedger | null>(providedLedger ?? null)
  const lastProjectPathRef = useRef<string>(report.projectPath)

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    if (providedLedger !== undefined) {
      setLoadedLedger(providedLedger)
      lastProjectPathRef.current = report.projectPath
      return
    }
    const projectChanged = lastProjectPathRef.current !== report.projectPath
    lastProjectPathRef.current = report.projectPath
    if (!report.projectPath || !isTauri()) {
      setLoadedLedger(null)
      return
    }
    if (projectChanged) {
      setLoadedLedger(null)
    }
    let cancelled = false
    void loadRunEventLedgerStore(createFsRunEventLedgerStoreDeps(), report.projectPath)
      .then((next) => {
        if (!cancelled) setLoadedLedger(next)
      })
      .catch((error: unknown) => {
        logger.warn("[diagnostics-visual]", "loadRunEventLedgerStore failed", { error: toErrorMessage(error) })
        if (!cancelled) setLoadedLedger(null)
      })
    return () => {
      cancelled = true
    }
  }, [providedLedger, report.projectPath, report.checkedAt])

  const data = useMemo(() => deriveDiagnosticsVisualData(report, loadedLedger, t), [report, loadedLedger, t])

  const activeRows = data.hasBudgetData
    ? dimension === "kind"
      ? data.byKind
      : dimension === "actor"
        ? data.byActor
        : data.byModel
    : []
  const metricMode: AttributionMetricMode =
    data.totalTokens > 0 ? "tokens" : data.totalCalls > 0 ? "calls" : "wallclockMs"
  const canRenderChart = mounted && canRenderCanvasCharts()
  const dimensionTabs = useStudioTabs({
    ids: ATTRIBUTION_TAB_IDS,
    activeId: dimension,
    onSelect: setDimension,
  })

  return (
    <section
      data-testid="diagnostics-visual-cockpit"
      className="editorial-paper-sheet flex flex-col gap-4 p-4"
      aria-label={t("visualStudio.diagnostics.cockpitAria")}
    >
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border/70 pb-3">
        <HealthRadialRing
          ratio={data.health.healthyRatio}
          healthy={data.health.healthy}
          total={data.health.total}
        />
        <HealthStatusDistributionBar health={data.health} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Coins className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{t("visualStudio.diagnostics.budgetFunnelHeader")}</span>
        </div>
        <div
          {...dimensionTabs.getTabListProps(t("visualStudio.diagnostics.dimensionAria"))}
          className="flex items-center gap-1 rounded-lg bg-muted p-0.5 text-xs"
        >
          {ATTRIBUTION_TABS.map((tab) => (
            <button
              key={tab.id}
              {...dimensionTabs.getTabProps(tab.id)}
              data-testid={`diagnostics-attribution-tab-${tab.id}`}
              className={`rounded-md px-2.5 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                dimension === tab.id
                  ? "bg-background font-medium text-foreground elevation-1"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t(tab.labelKey)}
            </button>
          ))}
        </div>
      </div>

      <BudgetKpiStrip data={data} />

      <div {...dimensionTabs.getTabPanelProps(dimension)}>
        {data.hasLedgerEvents ? (
          canRenderChart ? (
            <Suspense
              fallback={
                <FallbackFunnelAndAttribution
                  funnelStages={data.funnelStages}
                  rows={activeRows}
                  metricMode={metricMode}
                />
              }
            >
              <LazyDiagnosticsBudgetECharts
                funnelStages={data.funnelStages}
                attributionRows={activeRows}
                metricMode={metricMode}
                palette={palette}
              />
            </Suspense>
          ) : (
            <FallbackFunnelAndAttribution
              funnelStages={data.funnelStages}
              rows={activeRows}
              metricMode={metricMode}
            />
          )
        ) : (
          <div
            data-testid="diagnostics-budget-empty"
            className="rounded-lg border border-dashed border-border bg-muted/25 px-4 py-5 text-center text-xs text-muted-foreground"
          >
            {t("visualStudio.diagnostics.ledgerEmptyPrefix")}
            <code>.novel/run-events.jsonl</code>
            {t("visualStudio.diagnostics.ledgerEmptySuffix")}
          </div>
        )}
      </div>
    </section>
  )
}
