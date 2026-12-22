import { RefreshCw } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { PipelineMotionProjection } from "@/lib/novel/control-plane"
import { cn } from "@/lib/utils"
import {
  MORPH_BRANCHES,
  PIPELINE_ROUTE_IDS,
  type MorphBranchId,
  type PipelineMotionMode,
  type PipelineRouteId,
} from "./use-pipeline-replay"

function KpiCard({
  label,
  value,
  tone,
  max,
}: {
  label: string
  value: number
  tone: string
  max: number
}) {
  const ratio = max > 0 ? Math.min(1, value / max) : 0
  return (
    <div className="rounded border border-border bg-card px-2 py-1.5">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="text-lg font-bold tabular-nums text-foreground">{value}</div>
      <div className="mt-1 h-0.5 w-full bg-muted">
        <div className="h-0.5" style={{ width: `${Math.round(ratio * 100)}%`, background: tone }} />
      </div>
    </div>
  )
}

function ModeBadge({ mode }: { mode: PipelineMotionMode }) {
  const badgeClass =
    mode === "LIVE"
      ? "border-info/50 bg-info/12 text-info-foreground"
      : mode === "DEMO"
        ? "border-warning/50 bg-warning/10 text-warning-foreground"
        : mode === "REPLAY"
          ? "border-primary/40 bg-primary/10 text-foreground"
          : "border-border bg-muted/60 text-muted-foreground"
  return (
    <span
      data-testid="motion-mode-badge"
      className={cn("rounded border px-1.5 py-0.5 text-[10px] font-semibold tracking-wider", badgeClass)}
    >
      {mode}
    </span>
  )
}

export interface PipelineMotionControlsProps {
  readonly counts: PipelineMotionProjection["counts"]
  readonly mode: PipelineMotionMode
  readonly replaying: boolean
  readonly showingDemo: boolean
  readonly finished: boolean
  readonly onToggleReplay: () => void
  readonly onRefresh?: () => void
  readonly chapterIds: readonly number[]
  readonly chapterId: number | null
  readonly onChapterChange: (chapterId: number | null) => void
  readonly authoritativeOnly: boolean
  readonly onAuthoritativeChange: (next: boolean) => void
  readonly route: PipelineRouteId
  readonly onRouteChange: (next: PipelineRouteId) => void
  readonly morph: MorphBranchId
  readonly onMorphChange: (next: MorphBranchId) => void
}

export function PipelineMotionControls({
  counts,
  mode,
  replaying,
  showingDemo,
  finished,
  onToggleReplay,
  onRefresh,
  chapterIds,
  chapterId,
  onChapterChange,
  authoritativeOnly,
  onAuthoritativeChange,
  route,
  onRouteChange,
  morph,
  onMorphChange,
}: PipelineMotionControlsProps) {
  const { t } = useTranslation()
  const maxCount = Math.max(
    1,
    counts.events,
    counts.evidence,
    counts.generated,
    counts.gates,
    counts.passed,
    counts.reworks,
    counts.accepts,
    counts.chapters,
  )

  return (
    <>
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold tracking-widest text-foreground">
            {t("components.novelD.pipelineMotionControls.headerTitle")}
          </h3>
          <ModeBadge mode={mode} />

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <select
              aria-label={t("pipelineMotion.chapterFilterLabel")}
              data-testid="motion-chapter-select"
              value={chapterId === null ? "" : String(chapterId)}
              onChange={(e) => onChapterChange(e.target.value ? Number(e.target.value) : null)}
              className="h-7 rounded border border-border bg-background px-1.5 text-xs text-foreground"
            >
              <option value="">{t("pipelineMotion.allChapters")}</option>
              {chapterIds.map((ch) => (
                <option key={ch} value={String(ch)}>
                  {t("pipelineMotion.chapterOption", { chapter: ch })}
                </option>
              ))}
            </select>

            <button
              type="button"
              data-testid="motion-authoritative-toggle"
              aria-pressed={authoritativeOnly ? "true" : "false"}
              onClick={() => onAuthoritativeChange(!authoritativeOnly)}
              className={cn(
                "h-7 rounded border px-2 text-xs transition-colors",
                authoritativeOnly
                  ? "border-info/60 bg-info/12 text-info-foreground"
                  : "border-border text-muted-foreground hover:bg-muted",
              )}
            >
              {t("pipelineMotion.authoritativeOnly")}
            </button>

            {onRefresh ? (
              <button
                type="button"
                data-testid="motion-refresh"
                onClick={onRefresh}
                aria-label={t("pipelineMotion.refresh")}
                className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{t("pipelineMotion.refreshShort")}</span>
              </button>
            ) : null}

            <button
              type="button"
              data-testid="motion-replay-toggle"
              onClick={onToggleReplay}
              className="h-7 rounded border border-border px-2 text-xs text-foreground hover:bg-muted"
            >
              {finished
                ? t("components.novelD.pipelineMotionControls.replayFinished")
                : replaying
                  ? t("components.novelD.pipelineMotionControls.replayStop")
                  : t("components.novelD.pipelineMotionControls.replayStart")}
            </button>
          </div>
        </div>

        {showingDemo ? (
          <p data-testid="motion-demo-note" className="text-center text-xs text-warning-foreground">
            {t("components.novelD.pipelineMotionControls.demoNote")}
          </p>
        ) : null}

        <div
          data-testid="motion-legend"
          className="flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground"
        >
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-info" />{t("components.novelD.pipelineMotionControls.legendActivePath")}</span>
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-warning" />{t("components.novelD.pipelineMotionControls.legendExternalDep")}</span>
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-destructive" />{t("components.novelD.pipelineMotionControls.legendReworkLoop")}</span>
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-success" />{t("components.novelD.pipelineMotionControls.legendMemoryReflow")}</span>
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-muted-foreground" />{t("components.novelD.pipelineMotionControls.legendOtherStages")}</span>
        </div>

        <div data-testid="motion-kpis" className="grid grid-cols-4 gap-1.5 sm:grid-cols-7">
          <KpiCard label={t("components.novelD.pipelineMotionControls.kpiEvents")} value={counts.events} tone="var(--info, #38bdf8)" max={maxCount} />
          <KpiCard label={t("components.novelD.pipelineMotionControls.kpiEvidence")} value={counts.evidence} tone="var(--info, #38bdf8)" max={maxCount} />
          <KpiCard label={t("components.novelD.pipelineMotionControls.kpiGenerated")} value={counts.generated} tone="var(--info, #38bdf8)" max={maxCount} />
          <KpiCard label={t("components.novelD.pipelineMotionControls.kpiGates")} value={counts.gates} tone="var(--kind-violet, #a78bfa)" max={maxCount} />
          <KpiCard label={t("components.novelD.pipelineMotionControls.kpiPassed")} value={counts.passed} tone="var(--success, #34d399)" max={maxCount} />
          <KpiCard label={t("components.novelD.pipelineMotionControls.kpiReworks")} value={counts.reworks} tone="var(--destructive, #f87171)" max={maxCount} />
          <KpiCard label={t("components.novelD.pipelineMotionControls.kpiChapters")} value={counts.chapters} tone="var(--success, #34d399)" max={maxCount} />
        </div>

        <p data-testid="motion-stats" className="text-center text-xs text-muted-foreground">
          {t("components.novelD.pipelineMotionControls.kpiEvents")} <b className="text-foreground">{counts.events}</b>
          {" · "}{t("components.novelD.pipelineMotionControls.kpiEvidence")} <b className="text-foreground">{counts.evidence}</b>
          {" · "}{t("components.novelD.pipelineMotionControls.kpiGenerated")} <b className="text-foreground">{counts.generated}</b>
          {" · "}{t("components.novelD.pipelineMotionControls.statGatesRun")} <b className="text-foreground">{counts.gates}</b>
          {" · "}{t("components.novelD.pipelineMotionControls.kpiPassed")} <b className="text-foreground">{counts.passed}</b>
          {" · "}{t("components.novelD.pipelineMotionControls.kpiReworks")} <b className="text-destructive">{counts.reworks}</b>
          {" · "}{t("components.novelD.pipelineMotionControls.statAccepts")} <b className="text-foreground">{counts.accepts}</b>
          {" · "}{t("components.novelD.pipelineMotionControls.statErrors")} <b className="text-destructive">{counts.errors}</b>
          {" · "}{t("components.novelD.pipelineMotionControls.statChapters")} <b className="text-foreground">{counts.chapters}</b>
        </p>
      </header>

      <RouteAndMorphSelectors
        route={route}
        onRouteChange={onRouteChange}
        morph={morph}
        onMorphChange={onMorphChange}
      />
    </>
  )
}

function RouteAndMorphSelectors({
  route,
  onRouteChange,
  morph,
  onMorphChange,
}: {
  route: PipelineRouteId
  onRouteChange: (next: PipelineRouteId) => void
  morph: MorphBranchId
  onMorphChange: (next: MorphBranchId) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap gap-3">
      <fieldset data-testid="motion-route-fieldset" className="rounded border border-border px-2 py-1.5">
        <legend className="px-1 text-xs text-muted-foreground">{t("pipelineMotion.routeLegend")}</legend>
        <div className="flex flex-wrap gap-1.5">
          {PIPELINE_ROUTE_IDS.map((id) => (
            <button
              key={id}
              type="button"
              data-testid={`motion-route-${id.toLowerCase()}`}
              aria-pressed={route === id ? "true" : "false"}
              onClick={() => onRouteChange(id)}
              className={
                route === id
                  ? "min-h-6 rounded border border-info/60 bg-info/12 px-2 py-1 text-xs text-info-foreground"
                  : "min-h-6 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
              }
            >
              {t(`pipelineMotion.route${id}`)}
            </button>
          ))}
        </div>
        <p data-testid="motion-route-hint" className="mt-1 text-xs text-muted-foreground">
          {route === "A" ? t("pipelineMotion.routeADefault") : t("pipelineMotion.branchStubHint")}
        </p>
        {route === "B" ? (
          <p data-testid="motion-route-b-note" className="mt-0.5 text-xs text-warning-foreground">
            {t("pipelineMotion.exemplarLinkHint")}
          </p>
        ) : null}
      </fieldset>

      <fieldset data-testid="motion-morph-fieldset" className="rounded border border-border px-2 py-1.5">
        <legend className="px-1 text-xs text-muted-foreground">{t("pipelineMotion.morphLegend")}</legend>
        <div className="flex flex-wrap gap-1.5">
          {MORPH_BRANCHES.map((branch) => (
            <button
              key={branch.id}
              type="button"
              data-testid={`motion-${branch.id}`}
              aria-pressed={morph === branch.id ? "true" : "false"}
              onClick={() => onMorphChange(branch.id)}
              className={
                morph === branch.id
                  ? "min-h-6 rounded border border-info/60 bg-info/12 px-2 py-1 text-xs text-info-foreground"
                  : "min-h-6 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
              }
            >
              {t(branch.i18nKey)}
            </button>
          ))}
        </div>
        <p data-testid="motion-capability-note" className="mt-1 text-xs text-muted-foreground">
          {t("pipelineMotion.capabilityPoolTitle")}
        </p>
      </fieldset>
    </div>
  )
}
