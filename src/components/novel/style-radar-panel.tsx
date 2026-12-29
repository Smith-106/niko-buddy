/**
 * style-radar-panel.tsx — 风格 / 节奏雷达面板（**只读**）。
 *
 * 用户诉求：「把风格化做成雷达图，可视化管理和控制要写什么风格、怎么控节奏」。
 *
 * 诚实边界（与投影一致，不在这里放宽）：
 *   - 半径只放 6 个**机械代理指标**（0–100，由正文统计得出），面板标题与图例都写明
 *     「机械代理指标，不是文学评分」；
 *   - 目标风格（`BookStyleProfile`）是自由文本，**不进半径**，只在旁边列成文本；
 *   - 目标节奏（压力级 1–5 / 情绪 1–10）**不同量纲**，单独用数字卡片呈现，不叠图；
 *   - 无正文 → 不画雷达（显式空态），不画 0 分雷达。
 *
 * 零新依赖：手写 SVG（与既有 `context-ring.tsx` / `SixDimRadarChart` 的做法一致）。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { ChevronRight, Radar } from "lucide-react"

import { toErrorMessage } from "@/lib/utils"
import { projectStyleRadar, radarPoints, toPointsAttr, type StyleRadarInput, type StyleRadarProjection } from "@/lib/novel/de-ai"

const SIZE = 240
const CENTER = SIZE / 2
const RADIUS = SIZE / 2 - 34

export interface StyleRadarPanelProps {
  /** 注入投影（测试可替换）。 */
  readonly projection?: StyleRadarProjection
  /** 注入输入（测试可替换；优先级低于 projection）。 */
  readonly input?: StyleRadarInput
  /** 注入装载器；缺省不读盘（面板为纯展示，读盘由外层注入）。 */
  readonly loader?: () => Promise<StyleRadarInput | null>
  /** 默认折叠状态（低频非门控诊断卡默认收起，点击展开）。 */
  readonly defaultExpanded?: boolean
}

/**
 * 背景环顶点必须落在**真实轴角**上（原始轴位 / 轴总数），否则缺值轴一出现，
 * 环会按剩下轴数等分重排，与辐线、数据点错位（对抗式审查 P2）。
 */
function ringPoints(
  ratio: number,
  axisIndexes: readonly number[],
  totalAxes: number,
): { x: number; y: number }[] {
  return axisIndexes.map((index) => {
    const angle = (Math.PI * 2 * index) / totalAxes - Math.PI / 2
    return { x: CENTER + Math.cos(angle) * RADIUS * ratio, y: CENTER + Math.sin(angle) * RADIUS * ratio }
  })
}

function StyleRadarChart({
  axes,
  plottedAxes,
  plottedIndexes,
  polygon,
}: {
  axes: StyleRadarProjection["axes"]
  plottedAxes: StyleRadarProjection["axes"]
  plottedIndexes: readonly number[]
  polygon: string
}) {
  const { t } = useTranslation()
  return (
    <svg
      data-testid="style-radar-svg"
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      width={SIZE}
      height={SIZE}
      role="img"
      aria-label={t("components.novelE.styleRadarPanel.chartAriaLabel")}
    >
      {[0.25, 0.5, 0.75, 1].map((ratio) => (
        <polygon
          key={ratio}
          points={toPointsAttr(ringPoints(ratio, plottedIndexes, axes.length))}
          className="fill-none stroke-border"
          strokeWidth={1}
        />
      ))}
      {plottedAxes.map((axis, i) => {
        // stable key: 辐线按原始轴位，plottedAxes[i].key 唯一
        // 辐线按**原始轴位**取角度，与 radarPoints 的顶点角度一致。
        const originalIndex = plottedIndexes[i]!
        const angle = (Math.PI * 2 * originalIndex) / axes.length - Math.PI / 2
        const x = CENTER + Math.cos(angle) * RADIUS
        const y = CENTER + Math.sin(angle) * RADIUS
        return (
          <line
            key={`axis-line-${axis.key}`}
            x1={CENTER}
            y1={CENTER}
            x2={x}
            y2={y}
            className="stroke-border"
            strokeWidth={1}
          />
        )
      })}
      <polygon
        data-testid="style-radar-polygon"
        points={polygon}
        className="fill-success/25 stroke-success"
        strokeWidth={2}
      />
      {plottedAxes.map((axis, i) => {
        const originalIndex = plottedIndexes[i]!
        const angle = (Math.PI * 2 * originalIndex) / axes.length - Math.PI / 2
        const lx = CENTER + Math.cos(angle) * (RADIUS + 20)
        const ly = CENTER + Math.sin(angle) * (RADIUS + 20)
        return (
          <text
            key={axis.key}
            x={lx}
            y={ly}
            textAnchor="middle"
            dominantBaseline="middle"
            className="fill-muted-foreground text-xs"
          >
            {t(`components.novelFinal.runtimeLabels.styleRadar.axes.${axis.key}`, {
              defaultValue: axis.label,
            })}
          </text>
        )
      })}
    </svg>
  )
}

function StyleRadarTargetCards({
  target,
  targetStyleText,
}: {
  target: StyleRadarProjection["target"]
  targetStyleText: StyleRadarProjection["targetStyleText"]
}) {
  const { t } = useTranslation()
  const unavailable = t("components.novelE.styleRadarPanel.unavailable")
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <div className="rounded border border-border p-2" data-testid="style-radar-target">
        <p className="text-xs font-medium text-foreground">
          {t("components.novelE.styleRadarPanel.targetPacingTitle")}
        </p>
        <p className="text-xs text-muted-foreground">
          {t("components.novelE.styleRadarPanel.chapterLabel")}
          <b className="text-foreground">{target.chapterLabel ?? unavailable}</b>
          {t("components.novelE.styleRadarPanel.pressureLevelLabel")}
          <b className="text-foreground">{target.pressureLevel ?? unavailable}</b>
          {t("components.novelE.styleRadarPanel.emotionIntensityLabel")}
          <b className="text-foreground">{target.emotionIntensity ?? unavailable}</b>
        </p>
      </div>
      <div className="rounded border border-border p-2" data-testid="style-radar-target-style">
        <p className="text-xs font-medium text-foreground">
          {t("components.novelE.styleRadarPanel.targetStyleTitle")}
        </p>
        {targetStyleText.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t("components.novelE.styleRadarPanel.targetStyleEmpty")}
          </p>
        ) : (
          <ul className="text-xs text-muted-foreground">
            {targetStyleText.map((item) => (
              <li key={item.label}>
                {t("components.novelE.styleRadarPanel.labelValuePair", {
                  label: item.key
                    ? t(`components.novelFinal.runtimeLabels.styleRadar.targetStyle.${item.key}`, {
                        defaultValue: item.label,
                      })
                    : item.label,
                  value: item.value,
                })}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function StyleRadarSecondaryMeta({
  resolved,
}: {
  resolved: StyleRadarProjection
}) {
  const { t } = useTranslation()
  const [metaExpanded, setMetaExpanded] = useState(false)
  return (
    <details
      open={metaExpanded}
      data-testid="style-radar-meta-disclosure"
      className="rounded-lg border border-border/60 bg-background/50"
    >
      <summary
        data-testid="style-radar-meta-toggle"
        aria-expanded={metaExpanded}
        onClick={(e) => {
          e.preventDefault()
          setMetaExpanded((prev) => !prev)
        }}
        className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
      >
        <ChevronRight
          className={`h-3.5 w-3.5 shrink-0 transition-transform motion-reduce:transition-none ${metaExpanded ? "rotate-90" : ""}`}
          aria-hidden="true"
        />
        <span>{t("components.novelE.styleRadarPanel.detailsToggle")}</span>
      </summary>
      <div className="space-y-2.5 border-t border-border/50 p-3">
        <StyleRadarTargetCards target={resolved.target} targetStyleText={resolved.targetStyleText} />

        <ul className="space-y-0.5 text-xs text-muted-foreground" data-testid="style-radar-na">
          <li className="font-medium text-foreground">
            {t("components.novelE.styleRadarPanel.notApplicableHeading")}
          </li>
          {resolved.notApplicable.map((item) => (
            <li key={item.id} data-testid={`style-radar-na-${item.id}`}>
              {t("components.novelE.styleRadarPanel.labelValuePair", {
                label: t(`components.novelFinal.runtimeLabels.styleRadar.notApplicable.${item.id}.label`, {
                  defaultValue: item.label,
                }),
                value: t(`components.novelFinal.runtimeLabels.styleRadar.notApplicable.${item.id}.reason`, {
                  defaultValue: item.reason,
                }),
              })}
            </li>
          ))}
        </ul>

        {resolved.missingSources.length > 0 ? (
          <ul className="space-y-0.5 text-xs text-warning-foreground" data-testid="style-radar-missing">
            {resolved.missingSources.map((line, index) => {
              const key = resolved.missingSourceKeys?.[index]
              return <li key={line}>{key ? t(key, { defaultValue: line }) : line}</li>
            })}
          </ul>
        ) : null}
      </div>
    </details>
  )
}

export function StyleRadarPanel({
  projection,
  input,
  loader,
  defaultExpanded = false,
}: StyleRadarPanelProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [loaded, setLoaded] = useState<StyleRadarInput | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)

  useEffect(() => {
    if (projection !== undefined || input !== undefined || !loader) return
    let cancelled = false
    void loader()
      .then((next) => {
        if (!cancelled) setLoaded(next)
      })
      .catch((e: unknown) => {
        if (!cancelled) setErrorDetail(toErrorMessage(e))
      })
    return () => {
      cancelled = true
    }
  }, [input, loader, projection])

  const resolved: StyleRadarProjection = projection ?? projectStyleRadar(input ?? loaded ?? {})
  // 只画**有值**的轴：缺值轴既不落圆心、也不画辐线/标签（否则弦会跨过空轴切出假半径）。
  const plotted = radarPoints(resolved.axes, RADIUS, { x: CENTER, y: CENTER })
  const drawable = plotted.length >= 3
  const polygon = drawable ? toPointsAttr(plotted) : ""
  const plottedAxes = resolved.axes.filter((axis) => axis.value !== null)
  // 有值轴的**原始轴位**：环、辐线、顶点统一用这一组角度。
  const plottedIndexes = resolved.axes
    .map((axis, index) => (axis.value === null ? -1 : index))
    .filter((index) => index >= 0)
  const unavailable = t("components.novelE.styleRadarPanel.unavailable")

  return (
    <section data-testid="style-radar-panel" className="editorial-paper-sheet">
      <details
        open={expanded}
        data-testid="style-radar-disclosure"
        className="group"
      >
        <summary
          data-testid="style-radar-toggle"
          aria-expanded={expanded}
          onClick={(e) => {
            e.preventDefault()
            setExpanded((prev) => !prev)
          }}
          className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
        >
          <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <ChevronRight
              className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
              aria-hidden="true"
            />
            <Radar className="h-4 w-4 text-primary" aria-hidden="true" />
            {t("components.novelE.styleRadarPanel.panelTitle")}
          </span>
          <span className="flex flex-wrap items-center gap-1.5 text-xs">
            <span
              data-testid="style-radar-non-gating-badge"
              className="rounded-full bg-muted px-2 py-0.5 font-medium text-muted-foreground"
            >
              {t("components.novelE.styleRadarPanel.nonGatingBadge")}
            </span>
            <span className="rounded-full bg-primary/10 px-2 py-0.5 tabular-nums font-medium text-primary">
              {resolved.overall !== null
                ? t("components.novelE.styleRadarPanel.collapsedSummary", { score: resolved.overall.toFixed(1) })
                : t("components.novelE.styleRadarPanel.collapsedEmptyBadge")}
            </span>
          </span>
        </summary>

        <div data-testid="style-radar-body" className="space-y-3 border-t border-border/60 p-4 pt-3">
          <p className="text-xs text-muted-foreground" data-testid="style-radar-scope">
            {t("components.novelE.styleRadarPanel.scopePrefix")}
            <strong className="font-medium text-foreground">
              {t("components.novelE.styleRadarPanel.scopeProxyBold")}
            </strong>
            {t("components.novelE.styleRadarPanel.scopeMiddle")}
            <strong className="font-medium text-foreground">
              {t("components.novelE.styleRadarPanel.scopeScaleBold")}
            </strong>
            {t("components.novelE.styleRadarPanel.scopeSuffix")}
          </p>

          {errorDetail ? (
            <p className="text-xs text-warning-foreground" data-testid="style-radar-error">
              {t("components.novelE.styleRadarPanel.loadFailed", { error: errorDetail })}
            </p>
          ) : null}

          {drawable ? (
            <div className="flex flex-wrap items-center gap-5">
              <div className="rounded-xl border border-border/60 bg-background/60 p-2">
                <StyleRadarChart
                  axes={resolved.axes}
                  plottedAxes={plottedAxes}
                  plottedIndexes={plottedIndexes}
                  polygon={polygon}
                />
              </div>

              <ul className="grid min-w-[240px] flex-1 grid-cols-1 gap-x-4 gap-y-2 text-xs text-muted-foreground sm:grid-cols-2" data-testid="style-radar-axes">
                {resolved.axes.map((axis) => (
                  <li key={axis.key} data-testid={`style-radar-axis-${axis.key}`} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span>
                        {t("components.novelE.styleRadarPanel.axisLabelPrefix", {
                          label: t(`components.novelFinal.runtimeLabels.styleRadar.axes.${axis.key}`, {
                            defaultValue: axis.label,
                          }),
                        })}
                        <b className="tabular-nums text-foreground">{axis.value === null ? unavailable : axis.value.toFixed(1)}</b>
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/65">
                      <div
                        className="h-full rounded-full bg-success/80"
                        style={{ width: `${axis.value === null ? 0 : Math.max(4, Math.min(100, Math.round(axis.value)))}%` }}
                      />
                    </div>
                  </li>
                ))}
                <li className="border-t border-border/60 pt-2 sm:col-span-2">
                  {t("components.novelE.styleRadarPanel.mechanicalAverageLabel")}
                  <b className="tabular-nums text-foreground">{resolved.overall === null ? unavailable : resolved.overall.toFixed(1)}</b>
                </li>
              </ul>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="style-radar-empty">
              {t("components.novelE.styleRadarPanel.emptyChart")}
            </p>
          )}

          <StyleRadarSecondaryMeta resolved={resolved} />
        </div>
      </details>
    </section>
  )
}
