/**
 * kb-health-view.tsx — KB 健康面板（P2-IMP-13 / P2-M4，只读展示）。
 *
 * ## 职责
 *   - 只读展示 KbMetrics 6 项核心指标（GOV-OBS-01）：值 / N/A（含 unavailableReason）。
 *   - truth_fold_drift > 0 → 行级高亮 + 告警横幅（不静默降级）+「建议重建」按钮。
 *   - N/A 与真实值分色：N/A 用 muted 徽章 + 原因小字（agentmemory 诚实降级模式，
 *     绝不伪造数值）；真实值用前景色常规渲染。
 *
 * ## 边界与纪律
 *   - 纯展示组件（props 驱动）：metrics 由调用方注入（生产源 =
 *     buildContextPackUnlocked 尾部装配的 pack.kbMetrics，或独立 collectKbMetrics
 *     采样；promotion_replay_success 真实源 = kb-observability.collectKbMetricsLive
 *     接 promotion-bridge 凭证层，P2-IMP-15）；本组件不做任何 IO、零新真源。
 *   - onRebuild 可选：缺省时按钮禁用（重建动作属调用方接线）。P2-IMP-15 自愈段：
 *     drift 自动修复（autoRepairTruthFoldDrift）成功时告警不升级，宿主传入
 *     selfHealedFiles → 展示「漂移已自动修复」信息横幅（与告警横幅互斥）。
 *
 * 遵循 Niko Buddy CLAUDE.md 锚点：新增组件落 `src/components/novel/`（与 snapshot-viewer
 * 同目录约定），中文标签直书（与 snapshot-viewer 历史版本/POV 区块同款约定）。
 */
import { ChevronRight } from "lucide-react"
import type { KbMetrics, MetricSample } from "@/lib/novel/governance"
import { useTranslation } from "react-i18next"

export interface KbHealthViewProps {
  /** 6 指标快照（生产源 = pack.kbMetrics；缺源项 value=null + unavailableReason）。 */
  metrics: KbMetrics
  /** 建议重建回调（drift>0 告警横幅内展示按钮）；缺省 → 按钮禁用（只读降级）。 */
  onRebuild?: () => void
  /** 重建进行中标记（按钮转 spinner 文案并禁用，防重复触发）。 */
  rebuilding?: boolean
  /**
   * P2-IMP-15：drift 自愈成功的文件列表（宿主从 autoRepairTruthFoldDrift 结果
   * 注入）。非空且当前无漂移告警 → 展示「漂移已自动修复」信息横幅；
   * 缺省/空 → 零渲染变化（向后兼容）。
   */
  selfHealedFiles?: string[]
}

/** 6 行指标渲染配置（kind：rate=0~1 比例按百分比渲染；count=计数直读）。 */
const METRIC_ROWS: ReadonlyArray<{
  key: keyof KbMetrics
  labelKey: string
  targetKey?: string
  kind: "rate" | "count"
}> = [
  {
    key: "canon_violation_rate",
    labelKey: "components.novelC.kbHealthView.metricCanonViolationRate",
    targetKey: "components.novelC.kbHealthView.targetLt1Pct",
    kind: "rate",
  },
  {
    key: "obligation_coverage",
    labelKey: "components.novelC.kbHealthView.metricObligationCoverage",
    targetKey: "components.novelC.kbHealthView.targetGt95Pct",
    kind: "rate",
  },
  {
    key: "hard_injection_budget_usage",
    labelKey: "components.novelC.kbHealthView.metricHardInjectionBudget",
    kind: "rate",
  },
  {
    key: "promotion_replay_success",
    labelKey: "components.novelC.kbHealthView.metricPromotionReplaySuccess",
    kind: "rate",
  },
  {
    key: "truth_fold_drift",
    labelKey: "components.novelC.kbHealthView.metricTruthFoldDrift",
    targetKey: "components.novelC.kbHealthView.targetEq0",
    kind: "count",
  },
  {
    key: "gap_report_rate",
    labelKey: "components.novelC.kbHealthView.metricGapReportRate",
    kind: "count",
  },
]

function formatMetricValue(kind: "rate" | "count", value: number): string {
  return kind === "rate" ? `${(value * 100).toFixed(1)}%` : String(value)
}

function isDriftAlarm(sample: MetricSample): boolean {
  return sample.value !== null && sample.value > 0
}

export function KbHealthView({ metrics, onRebuild, rebuilding = false, selfHealedFiles }: KbHealthViewProps) {
  const { t } = useTranslation()
  const drift = metrics.truth_fold_drift
  const driftAlarmed = isDriftAlarm(drift)
  const selfHealed = !driftAlarmed && Array.isArray(selfHealedFiles) && selfHealedFiles.length > 0
  const hasMeasuredMetric = METRIC_ROWS.some((row) => metrics[row.key].value !== null)
  const defaultOpen = hasMeasuredMetric || driftAlarmed || selfHealed
  return (
    <details
      open={defaultOpen}
      data-testid="kb-health-view"
      className="group/kb rounded-xl border border-border/70 bg-card px-3.5 py-2.5 elevation-1"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-md py-0.5 transition-colors duration-150 hover:text-foreground [&::-webkit-details-marker]:hidden">
        <div className="flex min-w-0 items-center gap-1.5">
          <ChevronRight
            className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open/kb:rotate-90 motion-reduce:transition-none"
            aria-hidden="true"
          />
          <h3 className="text-sm font-semibold text-foreground">{t("novel.kbHealth")}</h3>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          {hasMeasuredMetric || driftAlarmed || selfHealed
            ? t("novel.kbHealthMetrics")
            : t("components.novelC.kbHealthView.metricsNoSamples", { metrics: t("novel.kbHealthMetrics") })}
        </span>
      </summary>
      <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {METRIC_ROWS.map((row) => {
          const sample: MetricSample = metrics[row.key]
          const isNa = sample.value === null
          const rowAlarmed = row.key === "truth_fold_drift" && !isNa && isDriftAlarm(sample)
          return (
            <div
              key={row.key}
              data-testid={`kb-metric-${row.key}`}
              className={
                "flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 " +
                (rowAlarmed
                  ? "border-warning/45 bg-warning/15"
                  : "border-border/50 bg-background/60")
              }
            >
              <div className="min-w-0">
                <div className="text-sm text-foreground">
                  {t(row.labelKey)}
                  {row.targetKey ? <span className="ml-1 text-xs text-muted-foreground">（{t(row.targetKey)}）</span> : null}
                </div>
                {/* 缺源原因是开发口径（seed-missing 等），作者只需知道「暂无数据」；原文收进技术详情（批次三·13） */}
                {isNa && sample.unavailableReason ? (
                  <details className="group mt-1 text-xs text-muted-foreground">
                    <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded px-1 py-0.5 transition-colors duration-150 hover:bg-accent/60 hover:text-foreground [&::-webkit-details-marker]:hidden">
                      <ChevronRight
                        className="h-3 w-3 shrink-0 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                        aria-hidden="true"
                      />
                      <span>{t("novel.kbMetricNoData")}</span>
                    </summary>
                    <span className="mt-1 block rounded bg-muted/50 px-2 py-1 font-mono text-foreground/90">
                      {sample.unavailableReasonKey ? t(sample.unavailableReasonKey) : sample.unavailableReason}
                    </span>
                  </details>
                ) : null}
              </div>
              {isNa ? (
                <span
                  data-testid={`kb-metric-${row.key}-na`}
                  className="shrink-0 rounded border border-border bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground tabular-nums"
                >
                  N/A
                </span>
              ) : (
                <span className="shrink-0 text-sm font-medium text-foreground tabular-nums">
                  {formatMetricValue(row.kind, sample.value ?? 0)}
                </span>
              )}
            </div>
          )
        })}
      </div>
      {driftAlarmed ? (
        <div
          data-testid="kb-health-drift-alarm"
          className="mt-2 flex items-center justify-between gap-2 rounded-md border border-warning/45 bg-warning/15 px-3 py-2"
        >
          <p className="text-sm text-warning-foreground">
            {t("novel.kbDriftAlarm", { count: drift.value ?? 0 })}
            <span className="sr-only">truth_fold_drift={drift.value}</span>
          </p>
          <button
            type="button"
            onClick={onRebuild}
            disabled={!onRebuild || rebuilding}
            title={t("novel.kbRebuild")}
            className="shrink-0 rounded border border-border bg-background px-2 py-1 text-xs text-foreground transition-colors duration-150 hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {rebuilding
              ? t("components.novelC.kbHealthView.rebuilding")
              : t("components.novelC.kbHealthView.suggestRebuild")}
          </button>
        </div>
      ) : null}
      {selfHealed ? (
        <div
          data-testid="kb-health-drift-selfhealed"
          className="mt-2 rounded-md border border-success/45 bg-success/15 px-3 py-2"
        >
          <p className="text-sm text-success-foreground">
            {t("components.novelC.kbHealthView.driftSelfHealed", { count: selfHealedFiles!.length })}
          </p>
        </div>
      ) : null}
    </details>
  )
}
