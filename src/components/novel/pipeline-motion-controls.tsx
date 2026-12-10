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
            NIKO-BUDDY · 完整写作管线 · 目标 → 定稿 → 回流
          </h3>
          <ModeBadge mode={mode} />

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <select
              aria-label={t("pipelineMotion.chapterFilterLabel", { defaultValue: "按章节筛选" })}
              data-testid="motion-chapter-select"
              value={chapterId === null ? "" : String(chapterId)}
              onChange={(e) => onChapterChange(e.target.value ? Number(e.target.value) : null)}
              className="h-7 rounded border border-border bg-background px-1.5 text-xs text-foreground"
            >
              <option value="">{t("pipelineMotion.allChapters", { defaultValue: "全部章节" })}</option>
              {chapterIds.map((ch) => (
                <option key={ch} value={String(ch)}>
                  {t("pipelineMotion.chapterOption", { chapter: ch, defaultValue: `第 ${ch} 章` })}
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
              {t("pipelineMotion.authoritativeOnly", { defaultValue: "仅看权威门" })}
            </button>

            {onRefresh ? (
              <button
                type="button"
                data-testid="motion-refresh"
                onClick={onRefresh}
                aria-label={t("pipelineMotion.refresh", { defaultValue: "刷新事件" })}
                className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{t("pipelineMotion.refreshShort", { defaultValue: "刷新" })}</span>
              </button>
            ) : null}

            <button
              type="button"
              data-testid="motion-replay-toggle"
              onClick={onToggleReplay}
              className="h-7 rounded border border-border px-2 text-xs text-foreground hover:bg-muted"
            >
              {finished ? "↻ 重新回放 / 退出" : replaying ? "■ 停止回放" : "▶ 流程回放 / 步进演示"}
            </button>
          </div>
        </div>

        {showingDemo ? (
          <p data-testid="motion-demo-note" className="text-center text-xs text-warning-foreground">
            演示模式：内置示例事件流（取证→生成→审稿门返修→v2通过→入库→回流），退出恢复原状
          </p>
        ) : null}

        <div
          data-testid="motion-legend"
          className="flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground"
        >
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-info" />当前路径</span>
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-warning" />外部依赖</span>
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-destructive" />↩ 返工循环</span>
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-success" />记忆回流</span>
          <span><i className="mr-1 inline-block h-2 w-2 rounded-sm bg-muted-foreground" />○ 其余环节（● 已走过）</span>
        </div>

        <div data-testid="motion-kpis" className="grid grid-cols-4 gap-1.5 sm:grid-cols-7">
          <KpiCard label="事件" value={counts.events} tone="var(--info, #38bdf8)" max={maxCount} />
          <KpiCard label="取证" value={counts.evidence} tone="var(--info, #38bdf8)" max={maxCount} />
          <KpiCard label="生成" value={counts.generated} tone="var(--info, #38bdf8)" max={maxCount} />
          <KpiCard label="门禁" value={counts.gates} tone="var(--kind-violet, #a78bfa)" max={maxCount} />
          <KpiCard label="通过" value={counts.passed} tone="var(--success, #34d399)" max={maxCount} />
          <KpiCard label="返工" value={counts.reworks} tone="var(--destructive, #f87171)" max={maxCount} />
          <KpiCard label="入库章节" value={counts.chapters} tone="var(--success, #34d399)" max={maxCount} />
        </div>

        <p data-testid="motion-stats" className="text-center text-xs text-muted-foreground">
          事件 <b className="text-foreground">{counts.events}</b>
          {" · "}取证 <b className="text-foreground">{counts.evidence}</b>
          {" · "}生成 <b className="text-foreground">{counts.generated}</b>
          {" · "}门运行 <b className="text-foreground">{counts.gates}</b>
          {" · "}通过 <b className="text-foreground">{counts.passed}</b>
          {" · "}返工 <b className="text-destructive">{counts.reworks}</b>
          {" · "}接收 <b className="text-foreground">{counts.accepts}</b>
          {" · "}错误 <b className="text-destructive">{counts.errors}</b>
          {" · "}章节 <b className="text-foreground">{counts.chapters}</b>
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
                  ? "rounded border border-info/60 bg-info/12 px-2 py-0.5 text-xs text-info-foreground"
                  : "rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted"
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
                  ? "rounded border border-info/60 bg-info/12 px-2 py-0.5 text-xs text-info-foreground"
                  : "rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted"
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
