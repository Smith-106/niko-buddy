/**
 * thrill-dashboard.tsx — F-07 爽点仪表盘
 *
 * 使用 ECharts（React.lazy 懒加载）展示：
 *   - tension raw/smoothed 双列曲线
 *   - beat 强度柱状图
 *   - 六维雷达图
 *   - 张弛比（open/closed 比例）
 * 使用 @tanstack/react-table 展示量化 hit 表格。
 *
 * 数据源：只读消费 T27 thrill-quantifier 纯算术输出，不修改上游模块。
 * 分组：与 review-center-view 子面板 tab 集成，不新增 activeView。
 */
import { Component, useMemo, useState, Suspense, lazy, useId, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
// @tanstack/react-table v9 API 不兼容 v8 行/列模型，此处使用原生 HTML 表格
import { BarChart3, ChevronRight, RefreshCw } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { StyleRadarPanel, type StyleRadarPanelProps } from "@/components/novel/style-radar-panel"
import { useWikiStore } from "@/stores/wiki-store"
import type { ThrillQuantifierResult, TensionSample, QuantifiedHit, SixReviewDimensionKey } from "@/lib/novel/review"

const SIX_DIM_META: ReadonlyArray<{
  key: SixReviewDimensionKey
  i18nKey: string
}> = [
  { key: "thrill", i18nKey: "reviewCenter.dimension.thrill" },
  { key: "consistency", i18nKey: "reviewCenter.dimension.consistency" },
  { key: "pacing", i18nKey: "reviewCenter.dimension.pacing" },
  { key: "character", i18nKey: "reviewCenter.dimension.character" },
  { key: "continuity", i18nKey: "reviewCenter.dimension.continuity" },
  { key: "pull", i18nKey: "reviewCenter.dimension.pull" },
]

function SixDimScoreBreakdown({
  scores,
}: {
  scores: Partial<Record<SixReviewDimensionKey, number>>
}) {
  const { t } = useTranslation()
  return (
    <ul className="divide-y divide-border/65">
      {SIX_DIM_META.map(({ key, i18nKey }) => {
        const raw = scores[key]
        const value = typeof raw === "number" && Number.isFinite(raw) ? raw : null
        const pct = value !== null ? Math.max(0, Math.min(100, value * 10)) : 0
        return (
          <li key={key} className="flex items-center gap-3 py-2 text-xs">
            <span className="w-20 shrink-0 font-medium text-foreground">
              {t(i18nKey)}
            </span>
            <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="w-12 shrink-0 text-right font-semibold tabular-nums text-foreground">
              {value !== null ? value.toFixed(1) : "—"}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

// 懒加载 ECharts 图表组件——首次渲染 thrill-dashboard 时才加载 echarts bundle
const ThrillECharts = lazy(() =>
  import("./thrill-echarts").then((m) => ({
    default: function ThrillEChartsWrapper(props: {
      tensionCurve: readonly TensionSample[]
      hits: readonly QuantifiedHit[]
      sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
    }) {
      const { t } = useTranslation()
      return (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="rounded-lg border bg-card p-2">
            <div className="mb-1 px-1 text-sm font-semibold text-foreground" title={t("components.novelCraft.thrillDashboard.tensionCurveTooltip")}>
              {t("components.novelCraft.thrillDashboard.tensionCurveHeading")}
            </div>
            <m.TensionCurveChart tensionCurve={props.tensionCurve} />
          </div>
          <div className="rounded-lg border bg-card p-2">
            <div className="mb-1 px-1 text-sm font-semibold text-foreground" title={t("components.novelCraft.thrillDashboard.weightedIntensityTooltip")}>
              {t("components.novelCraft.thrillDashboard.beatIntensityHeading")}
            </div>
            <m.BeatIntensityChart hits={props.hits} />
          </div>
          {props.sixDimScores && (
            <div className="rounded-lg border bg-card p-3 md:col-span-2">
              <div className="mb-2 px-1 text-sm font-semibold text-foreground" title={t("components.novelCraft.thrillDashboard.sixDimRadarTooltip")}>
                {t("components.novelCraft.thrillDashboard.sixDimRadarHeading")}
              </div>
              <div className="grid grid-cols-1 items-center gap-4 xl:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
                <div className="min-w-0">
                  <m.SixDimRadarChart scores={props.sixDimScores} />
                </div>
                <SixDimScoreBreakdown scores={props.sixDimScores} />
              </div>
            </div>
          )}
        </div>
      )
    },
  })),
)

// ============================================================================
// 张弛比指标
// ============================================================================

interface TensionRelaxRatioProps {
  hits: readonly QuantifiedHit[]
}

function TensionRelaxRatio({ hits }: TensionRelaxRatioProps) {
  const { t } = useTranslation()
  const stats = useMemo(() => {
    if (!hits || hits.length === 0) return null
    const open = hits.filter((h) => h.closureState === "open").length
    const closed = hits.filter((h) => h.closureState === "closed").length
    const total = hits.length
    const ratio = closed > 0 ? (open / closed) : open > 0 ? Infinity : 0
    const avgWeighted =
      hits.reduce((sum, h) => sum + h.weightedIntensity, 0) / hits.length
    return { open, closed, total, ratio, avgWeighted }
  }, [hits])

  if (!stats) return null

  return (
    <div className="grid grid-cols-2 gap-2 rounded-lg border bg-card p-3 sm:grid-cols-4">
      <div className="text-center" title={t("components.novelCraft.thrillDashboard.totalPayoffsTooltip")}>
        <div className="text-xl font-extrabold tabular-nums text-foreground">{stats.total}</div>
        <div className="text-xs text-muted-foreground">{t("craft.thrillDashboard.totalPayoffs")}</div>
      </div>
      <div className="text-center" title={t("components.novelCraft.thrillDashboard.openTooltip")}>
        <div className="text-xl font-extrabold tabular-nums text-warning-foreground">{stats.open}</div>
        <div className="text-xs text-muted-foreground">{t("craft.thrillDashboard.open")}</div>
      </div>
      <div className="text-center" title={t("components.novelCraft.thrillDashboard.closedTooltip")}>
        <div className="text-xl font-extrabold tabular-nums text-success-foreground">{stats.closed}</div>
        <div className="text-xs text-muted-foreground">{t("craft.thrillDashboard.closed")}</div>
      </div>
      <div className="text-center" title={t("components.novelCraft.thrillDashboard.tensionRatioTooltip")}>
        <div className={`text-xl font-extrabold tabular-nums ${stats.ratio > 3 ? "text-destructive" : stats.ratio > 1.5 ? "text-warning-foreground" : "text-success-foreground"}`}>
          {stats.ratio === Infinity ? "∞" : stats.ratio.toFixed(2)}
        </div>
        <div className="text-xs text-muted-foreground">{t("craft.thrillDashboard.tensionRatio")}</div>
      </div>
    </div>
  )
}

// ============================================================================
// 数据表格（@tanstack/react-table）
// ============================================================================

interface HitsTableProps {
  hits: readonly QuantifiedHit[]
}

/** 简易 HTML 表格（@tanstack/react-table v9 API 不兼容 v8 行模型，改用原生表） */
function HitsTable({ hits }: HitsTableProps) {
  const { t } = useTranslation()
  if (!hits || hits.length === 0) {
    return (
      <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
        {t("components.novelCraft.thrillDashboard.noQuantifiedData")}
      </div>
    )
  }

  return (
    <div className="overflow-x-auto rounded-lg border bg-card">
      <table className="w-full border-collapse text-xs" role="grid">
        <thead>
          <tr className="border-b bg-muted/30">
            <th className="px-2.5 py-2 text-left text-xs font-medium text-muted-foreground">{t("craft.thrillDashboard.beatType")}</th>
            <th className="px-2.5 py-2 text-left text-xs font-medium text-muted-foreground" title={t("components.novelCraft.thrillDashboard.rawIntensityTooltip")}>{t("craft.thrillDashboard.rawIntensity")}</th>
            <th className="px-2.5 py-2 text-left text-xs font-medium text-muted-foreground" title={t("components.novelCraft.thrillDashboard.weightedIntensityTooltip")}>{t("craft.thrillDashboard.weightedIntensity")}</th>
            <th className="px-2.5 py-2 text-left text-xs font-medium text-muted-foreground" title={t("components.novelCraft.thrillDashboard.positionTooltip")}>{t("craft.thrillDashboard.position")}</th>
            <th className="px-2.5 py-2 text-left text-xs font-medium text-muted-foreground">{t("craft.thrillDashboard.closeLoop")}</th>
            <th className="px-2.5 py-2 text-left text-xs font-medium text-muted-foreground">{t("craft.thrillDashboard.arcId")}</th>
          </tr>
        </thead>
        <tbody>
          {[...hits].map((h, idx) => (
            <tr key={`${h.arcId ?? ""}-${h.positionRatio}-${idx}`} className="border-b border-border/50 last:border-0 hover:bg-muted/10">
              <td className="px-2.5 py-1.5">
                <span className="text-xs font-medium text-foreground">{h.beatType}</span>
              </td>
              <td className="px-2.5 py-1.5">
                <span className="text-xs text-muted-foreground">{h.rawIntensity.toFixed(3)}</span>
              </td>
              <td className="px-2.5 py-1.5">
                <span className={`text-xs font-medium ${h.weightedIntensity > 1 ? "text-warning-foreground" : "text-foreground"}`}>
                  {h.weightedIntensity.toFixed(3)}
                </span>
              </td>
              <td className="px-2.5 py-1.5">
                <span className="text-xs text-muted-foreground">{(h.positionRatio * 100).toFixed(1)}%</span>
              </td>
              <td className="px-2.5 py-1.5">
                <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${
                  h.closureState === "closed"
                    ? "bg-success/10 text-success-foreground"
                    : "bg-warning/10 text-warning-foreground"
                }`}>
                  {h.closureState === "closed"
                    ? t("components.novelCraft.thrillDashboard.statusClosed")
                    : t("components.novelCraft.thrillDashboard.statusOpen")}
                </span>
              </td>
              <td className="px-2.5 py-1.5">
                <span className="text-xs text-muted-foreground">{h.arcId || "—"}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ============================================================================
// Props
// ============================================================================

export interface ThrillDashboardProps {
  /** 爽点量化结果（T27 thrill-quantifier 输出）。缺省时显示空状态。 */
  result?: ThrillQuantifierResult | null
  /** 六维评分（可选，来自 review run 的六维评分）。 */
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  /** 章节标题（可选） */
  chapterTitle?: string
  /** 可选风格/节奏代理雷达输入，合并收敛至同一非门控折叠分析卡。 */
  styleRadar?: StyleRadarPanelProps
  /** 详细图表与量化明细的默认展开态（默认折叠）。 */
  defaultExpanded?: boolean
}

// ============================================================================
// 主组件
// ============================================================================

/**
 * 图表加载/渲染失败的错误边界。
 *
 * `React.lazy` 导入失败（例如 echarts 未安装）是 render 期抛错，`Suspense` 只能接住
 * pending、接不住错误；旧实现只声明了 `const [echartsError] = useState(false)`（无 setter），
 * 下方「图表加载失败」分支实际上是死代码，失败时用户只会看到一个空白区域。
 */
class ChartErrorBoundary extends Component<
  { onError: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override componentDidCatch(error: unknown): void {
    console.error("[ThrillDashboard] chart render failed:", error)
    this.props.onError()
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

function ThrillAnalyticsBody({
  result,
  sixDimScores,
  styleRadar,
  echartsError,
  onEchartsError,
}: {
  result: ThrillQuantifierResult
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  styleRadar?: StyleRadarPanelProps
  echartsError: boolean
  onEchartsError: () => void
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="thrill-analytics-body" className="space-y-3 border-t border-border/60 p-3">
      {/* ECharts 图表（懒加载，带 Suspense fallback 和错误兜底） */}
      {!echartsError ? (
        <ChartErrorBoundary onError={onEchartsError}>
          <Suspense
            fallback={
              <div className="flex h-48 items-center justify-center rounded-lg border bg-card">
                <RefreshCw className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden="true" />
              </div>
            }
          >
            <ThrillECharts
              tensionCurve={result.tensionCurve}
              hits={result.hits}
              sixDimScores={sixDimScores}
            />
          </Suspense>
        </ChartErrorBoundary>
      ) : (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
          {t("craft.thrillDashboard.chartFailed")}
        </div>
      )}

      {/* 量化表格 */}
      <div>
        <div className="mb-2 text-xs font-medium text-muted-foreground">
          {t("components.novelCraft.thrillDashboard.hitsTableTitle", { count: result.hits.length })}
        </div>
        <HitsTable hits={result.hits} />
      </div>

      {/* 可选收敛的风格/节奏代理雷达（非门控参考） */}
      {styleRadar ? (
        <div data-testid="thrill-converged-style-radar" className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">
            {t("components.novelCraft.thrillDashboard.styleRadarSubheading")}
          </div>
          <StyleRadarPanel {...styleRadar} />
        </div>
      ) : null}
    </div>
  )
}

export function ThrillDashboard({
  result,
  sixDimScores,
  chapterTitle,
  styleRadar,
  defaultExpanded = false,
}: ThrillDashboardProps) {
  const { t } = useTranslation()
  const headingId = useId()
  const [echartsError, setEchartsError] = useState(false)
  const [analyticsExpanded, setAnalyticsExpanded] = useState(defaultExpanded)

  if (!result) {
    const goWrite = () => useWikiStore.getState().setActiveView("wiki")
    const goImport = () => useWikiStore.getState().setActiveView("bookAnalysis")
    return (
      <EditorialEmptyState
        className="min-h-full flex-1"
        icon={<BarChart3 className="h-5 w-5" />}
        title={t("craft.thrillDashboard.noData")}
        description={t("components.novelCraft.thrillDashboard.emptyDescription")}
        primaryAction={{ label: t("components.novelCraft.thrillDashboard.goWrite"), onClick: goWrite }}
        secondaryAction={{ label: t("components.novelCraft.thrillDashboard.goImport"), onClick: goImport }}
      />
    )
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" role="region" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold text-foreground">
          {chapterTitle
            ? t("craft.thrillDashboard.titleWithChapter", { title: chapterTitle })
            : t("craft.thrillDashboard.title")}
        </h3>
        <span
          data-testid="thrill-non-gating-badge"
          className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
        >
          {t("components.novelCraft.thrillDashboard.nonGatingBadge")}
        </span>
      </div>

      {/* 张弛比指标卡片（精简摘要常驻） */}
      <TensionRelaxRatio hits={result.hits} />

      {/* 低频图表、量化明细与风格雷达收敛为单一非门控默认折叠卡 */}
      <details
        open={analyticsExpanded}
        data-testid="thrill-analytics-disclosure"
        className="group rounded-lg border bg-card"
      >
        <summary
          data-testid="thrill-analytics-toggle"
          aria-expanded={analyticsExpanded}
          onClick={(e) => {
            e.preventDefault()
            setAnalyticsExpanded((prev) => !prev)
          }}
          className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
        >
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            <ChevronRight
              className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${analyticsExpanded ? "rotate-90" : ""}`}
              aria-hidden="true"
            />
            {t("components.novelCraft.thrillDashboard.analyticsToggle", { count: result.hits.length })}
          </span>
          <span className="text-muted-foreground">
            {t("components.novelCraft.thrillDashboard.analyticsCollapseHint")}
          </span>
        </summary>
        <ThrillAnalyticsBody
          result={result}
          sixDimScores={sixDimScores}
          styleRadar={styleRadar}
          echartsError={echartsError}
          onEchartsError={() => setEchartsError(true)}
        />
      </details>
    </div>
  )
}