// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * GovernanceVisualWidgets — 创作中枢与跟进中心只读可视化组件（零新依赖 SVG + 宣纸卡片）。
 *
 * - `GatePipelineTrack`：三轨优先级门控管线（P0 一致性 > P1 反 AI > P2 质量，严守 R-04 未评估绝不判通过）
 * - `CreativeHubVisualCockpit`：项目体检健康仪表环 + 体检信号灯瓦片矩阵 + 三轨门控管线
 * - `FollowupVisualSummary`：返修进度环 + 任务类型分布条 + 三轨门控管线（空态自动隐藏，不伪造数据）
 */

import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { ArrowRight, CheckCircle2, CircleDashed, ShieldAlert, XCircle } from "lucide-react"
import type { DoctorReport } from "@/lib/novel/governance"
import type { EvidenceSnapshot } from "@/lib/novel/memory"
import type { NovelReviewEntry, ReviewItem } from "@/stores/review-store"
import type { NavView } from "@/components/layout/nav-items"

type EvidenceGateCard = EvidenceSnapshot["cards"][number]

function resolveGateTitle(gate: string, t: TFunction): string {
  switch (gate) {
    case "consistency":
      return t("visualStudio.governance.gateConsistency")
    case "anti_ai":
      return t("visualStudio.governance.gateAntiAi")
    case "quality":
      return t("visualStudio.governance.gateQuality")
    default:
      return gate
  }
}

export interface RadialRingSpec {
  readonly radius: number
  readonly circumference: number
  readonly dashOffset: number
  readonly pct: number
}

/** 纯函数：计算 SVG 仪表环周长与偏移量（0–100 钳制）。 */
export function computeRadialRingSpec(done: number, total: number, radius = 34): RadialRingSpec {
  const safeTotal = Math.max(0, total)
  const pct = safeTotal === 0 ? 0 : Math.max(0, Math.min(100, Math.round((done / safeTotal) * 100)))
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - pct / 100)
  return { radius, circumference, dashOffset, pct }
}

const GATE_PRIORITY_ORDER: readonly string[] = ["consistency", "anti_ai", "quality"]

function gatePriorityIndex(gate: string): number {
  const idx = GATE_PRIORITY_ORDER.indexOf(gate)
  return idx === -1 ? GATE_PRIORITY_ORDER.length : idx
}

function gateVisualStyle(card: EvidenceGateCard): {
  border: string
  badge: string
  icon: "pass" | "fail" | "pending"
} {
  if (card.hasEvent && card.display === "pass") {
    return { border: "border-success/45 bg-success/8", badge: "bg-success/15 text-success-foreground", icon: "pass" }
  }
  if (card.hasEvent && card.display === "fail") {
    return { border: "border-destructive/50 bg-destructive/8", badge: "bg-destructive/15 text-destructive", icon: "fail" }
  }
  return { border: "border-border/75 bg-background/65", badge: "bg-muted text-muted-foreground", icon: "pending" }
}

export function GatePipelineTrack({
  snapshot,
  onSelectGate,
}: {
  readonly snapshot: EvidenceSnapshot
  readonly onSelectGate?: (gate: string) => void
}) {
  const { t } = useTranslation()
  const cards = [...snapshot.cards].sort((a, b) => gatePriorityIndex(a.gate) - gatePriorityIndex(b.gate))
  if (cards.length === 0) return null

  return (
    <div data-testid="governance-gate-pipeline" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-foreground">{t("visualStudio.governance.pipelineTitle")}</span>
        <span className="text-[11px] text-muted-foreground">
          {snapshot.blocked && snapshot.blockingGate
            ? t("visualStudio.governance.blockedAt", {
                title: resolveGateTitle(snapshot.blockingGate, t),
              })
            : snapshot.cards.some((c) => c.hasEvent)
              ? t("visualStudio.governance.recordedNoBlock")
              : t("visualStudio.governance.noEventsUnevaluated")}
        </span>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {cards.map((card, index) => {
          const title = resolveGateTitle(card.gate, t)
          const style = gateVisualStyle(card)
          const isPrimaryBlocker = snapshot.blocked && snapshot.blockingGate === card.gate
          const interactive = Boolean(onSelectGate)
          const content = (
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-foreground/10 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-foreground">
                    {t("visualStudio.governance.stageStep", { step: index + 1 })}
                  </span>
                  <span className="truncate text-xs font-semibold text-foreground">{title}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className={`rounded-full px-2 py-0.5 font-medium ${style.badge}`}>
                    {t(`components.novelFinal.runtimeLabels.governanceDisplay.${card.display}`, {
                      defaultValue: card.label,
                    })}
                  </span>
                  {card.score !== null ? (
                    <span className="tabular-nums text-muted-foreground">
                      {t("visualStudio.governance.scoreShort", { score: card.score })}
                    </span>
                  ) : null}
                  {card.evidenceCount > 0 ? (
                    <span className="tabular-nums text-muted-foreground">
                      {t("visualStudio.governance.evidenceShort", { count: card.evidenceCount })}
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                {interactive && isPrimaryBlocker ? (
                  <span className="inline-flex items-center gap-0.5 rounded-md bg-destructive/15 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
                    {t("visualStudio.governance.actionInspect")}
                    <ArrowRight className="h-3 w-3" aria-hidden="true" />
                  </span>
                ) : null}
                {style.icon === "pass" ? (
                  <CheckCircle2 className="h-4 w-4 text-success" aria-hidden="true" />
                ) : style.icon === "fail" ? (
                  <XCircle className="h-4 w-4 text-destructive" aria-hidden="true" />
                ) : (
                  <CircleDashed className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                )}
              </div>
            </div>
          )

          const cardClass = `w-full rounded-xl border p-3 text-left transition-colors ${style.border} ${
            isPrimaryBlocker ? "ring-2 ring-destructive/30" : ""
          } ${interactive ? "cursor-pointer hover:bg-accent/50" : ""}`

          return interactive ? (
            <button
              key={card.gate}
              type="button"
              data-testid={`gate-pipeline-node-${card.gate}`}
              onClick={() => onSelectGate?.(card.gate)}
              className={cardClass}
            >
              {content}
            </button>
          ) : (
            <div key={card.gate} data-testid={`gate-pipeline-node-${card.gate}`} className={cardClass}>
              {content}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function CreativeHubVisualCockpit({
  report,
  snapshot,
  findingPlainLabels,
  onOpenView,
  resolveFindingView,
  resolveGateView,
}: {
  readonly report: DoctorReport
  readonly snapshot: EvidenceSnapshot
  readonly findingPlainLabels: Readonly<Record<string, { readonly title: string; readonly body: string }>>
  readonly onOpenView: (view: NavView) => void
  readonly resolveFindingView: (findingId: string) => { readonly view: NavView; readonly label: string }
  readonly resolveGateView: (gate: string | null) => { readonly view: NavView; readonly label: string }
}) {
  const { t } = useTranslation()
  const total = report.findings.length
  const okCount = report.findings.filter((f) => f.severity === "ok").length
  const warnCount = report.findings.filter((f) => f.severity === "warn").length
  const errorCount = report.findings.filter((f) => f.severity === "error").length
  const ring = computeRadialRingSpec(okCount, total, 34)
  const strokeClass =
    report.verdict === "critical"
      ? "stroke-destructive"
      : report.verdict === "degraded"
        ? "stroke-warning"
        : "stroke-success"

  return (
    <section
      data-testid="creative-visual-cockpit"
      aria-label={t("visualStudio.governance.cockpitAria")}
      className="editorial-paper-sheet space-y-4 p-4"
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center">
        <div className="flex shrink-0 items-center gap-3.5 rounded-xl border border-border/70 bg-background/70 px-4 py-3">
          <svg
            viewBox="0 0 84 84"
            className="h-[76px] w-[76px] shrink-0"
            role="img"
            aria-label={t("visualStudio.governance.healthRateAria", { pct: ring.pct })}
          >
            <circle cx="42" cy="42" r={ring.radius} fill="none" strokeWidth="7" className="stroke-muted/70" />
            <circle
              cx="42"
              cy="42"
              r={ring.radius}
              fill="none"
              strokeWidth="7"
              strokeLinecap="round"
              strokeDasharray={ring.circumference}
              strokeDashoffset={ring.dashOffset}
              transform="rotate(-90 42 42)"
              className={strokeClass}
            />
            <text x="42" y="40" textAnchor="middle" className="fill-foreground text-[15px] font-bold">
              {total > 0 ? `${ring.pct}%` : "—"}
            </text>
            <text x="42" y="54" textAnchor="middle" className="fill-muted-foreground text-[9px]">
              {t("visualStudio.governance.healthRingSub")}
            </text>
          </svg>
          <div className="space-y-1 text-xs">
            <div className="font-semibold text-foreground">
              {t("visualStudio.governance.okTotalCount", { ok: okCount, total })}
            </div>
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              <span className="rounded-full bg-success/15 px-2 py-0.5 text-success-foreground">
                {t("visualStudio.governance.badgeOk", { count: okCount })}
              </span>
              <span className="rounded-full bg-warning/15 px-2 py-0.5 text-warning-foreground">
                {t("visualStudio.governance.badgeWarn", { count: warnCount })}
              </span>
              <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-destructive">
                {t("visualStudio.governance.badgeError", { count: errorCount })}
              </span>
            </div>
          </div>
        </div>

        <div className="min-w-0 flex-1">
          <GatePipelineTrack
            snapshot={snapshot}
            onSelectGate={(gate) => onOpenView(resolveGateView(gate).view)}
          />
        </div>
      </div>

      {report.findings.length > 0 ? (
        <div className="space-y-2 border-t border-border/60 pt-3">
          <div className="text-xs font-semibold text-foreground">{t("visualStudio.governance.signalMatrixTitle")}</div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {report.findings.map((finding) => {
              const isOk = finding.severity === "ok"
              const isError = finding.severity === "error"
              const label =
                findingPlainLabels[finding.id]?.title ??
                (finding.nameKey ? t(finding.nameKey) : finding.name)
              const dotClass = isOk ? "bg-success" : isError ? "bg-destructive" : "bg-warning"
              const tileClass = isOk
                ? "border-border/65 bg-background/55 text-muted-foreground"
                : isError
                  ? "border-destructive/45 bg-destructive/8 text-foreground hover:bg-destructive/15"
                  : "border-warning/45 bg-warning/8 text-foreground hover:bg-warning/15"
              if (isOk) {
                return (
                  <div
                    key={finding.id}
                    data-testid={`creative-signal-tile-${finding.id}`}
                    className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-xs ${tileClass}`}
                  >
                    <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                    <span className="truncate">{label}</span>
                  </div>
                )
              }
              return (
                <button
                  key={finding.id}
                  type="button"
                  data-testid={`creative-signal-tile-${finding.id}`}
                  onClick={() => onOpenView(resolveFindingView(finding.id).view)}
                  className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs font-medium transition-colors ${tileClass}`}
                >
                  <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                  <span className="truncate">{label}</span>
                </button>
              )
            })}
          </div>
        </div>
      ) : null}
    </section>
  )
}

export interface FollowupBreakdownRow {
  readonly key: string
  readonly label: string
  readonly pending: number
  readonly resolved: number
}

/** 纯函数：聚合跟进中心返修任务与章节审查记录的类型分布。 */
export function deriveFollowupBreakdown(
  items: readonly ReviewItem[],
  entries: readonly NovelReviewEntry[],
  typeLabels: Readonly<Record<ReviewItem["type"], string>>,
  chapterReviewLabel = "chapter-review",
): FollowupBreakdownRow[] {
  const buckets = new Map<string, { label: string; pending: number; resolved: number }>()
  for (const item of items) {
    const entry = buckets.get(item.type) ?? {
      label: typeLabels[item.type] ?? item.type,
      pending: 0,
      resolved: 0,
    }
    if (item.resolved) entry.resolved += 1
    else entry.pending += 1
    buckets.set(item.type, entry)
  }
  if (entries.length > 0) {
    const pendingEntries = entries.filter((e) => !e.resolved).length
    const resolvedEntries = entries.length - pendingEntries
    buckets.set("chapter-review", {
      label: chapterReviewLabel,
      pending: pendingEntries,
      resolved: resolvedEntries,
    })
  }
  return Array.from(buckets.entries())
    .map(([key, value]) => ({ key, ...value }))
    .sort((a, b) => (b.pending + b.resolved) - (a.pending + a.resolved))
}

/**
 * 归一化堆叠条各分段的百分比宽度：
 * - 非零段按 `minNonZeroPct`（默认 5%）保底可见；
 * - 若保底后总和超过 100%，按比例缩放到 100% 且修正舍入溢出，确保总宽恒 `<= 100%`。
 */
export function normalizeStackedSegmentWidths(
  segments: readonly number[],
  maxTotal: number,
  minNonZeroPct = 5,
): number[] {
  const safeMax = Number.isFinite(maxTotal) && maxTotal > 0 ? maxTotal : 1
  const minPct = Number.isFinite(minNonZeroPct) && minNonZeroPct > 0 ? minNonZeroPct : 0
  const clamped = segments.map((raw) => {
    const value = Number.isFinite(raw) && raw > 0 ? raw : 0
    if (value === 0) return 0
    return Math.max(minPct, (value / safeMax) * 100)
  })
  const clampedSum = clamped.reduce((acc, value) => acc + value, 0)
  if (clampedSum <= 0) return clamped.map(() => 0)
  const scale = clampedSum > 100 ? 100 / clampedSum : 1
  const scaled = clamped.map((value) => Math.round(value * scale * 100) / 100)
  const totalPct = scaled.reduce((acc, value) => acc + value, 0)
  if (totalPct > 100) {
    let largestIdx = 0
    for (let i = 1; i < scaled.length; i += 1) {
      if (scaled[i] > scaled[largestIdx]) largestIdx = i
    }
    const overflow = Math.round((totalPct - 100) * 100) / 100
    scaled[largestIdx] = Math.max(0, Math.round((scaled[largestIdx] - overflow) * 100) / 100)
  }
  return scaled
}

/** 计算跟进分类堆叠条（待处理 / 已解决）的归一化宽度百分比，保证总和恒 `<= 100%`。 */
export function computeFollowupBarWidths(
  pending: number,
  resolved: number,
  maxRow: number,
  minNonZeroPct = 5,
): { readonly pendingWidthPct: number; readonly resolvedWidthPct: number } {
  const [pendingWidthPct = 0, resolvedWidthPct = 0] = normalizeStackedSegmentWidths(
    [pending, resolved],
    maxRow,
    minNonZeroPct,
  )
  return { pendingWidthPct, resolvedWidthPct }
}

export function FollowupVisualSummary({
  snapshot,
  pendingCount,
  resolvedCount,
  items,
  novelReviewEntries,
  loopClosureRate,
  typeLabels,
  onSelectGate,
}: {
  readonly snapshot: EvidenceSnapshot | null
  readonly pendingCount: number
  readonly resolvedCount: number
  readonly items: readonly ReviewItem[]
  readonly novelReviewEntries: readonly NovelReviewEntry[]
  readonly loopClosureRate: number | null
  readonly typeLabels: Readonly<Record<ReviewItem["type"], string>>
  readonly onSelectGate?: (gate: string) => void
}) {
  const { t } = useTranslation()
  const totalTasks = pendingCount + resolvedCount
  const hasGateActivity = Boolean(snapshot && (snapshot.blocked || snapshot.cards.some((c) => c.hasEvent)))
  if (totalTasks === 0 && !hasGateActivity) return null

  const ring = computeRadialRingSpec(resolvedCount, totalTasks, 32)
  const rows = deriveFollowupBreakdown(items, novelReviewEntries, typeLabels, t("visualStudio.governance.chapterReviewType"))
  const maxRow = Math.max(1, ...rows.map((r) => r.pending + r.resolved))

  return (
    <section
      data-testid="followup-visual-summary"
      aria-label={t("visualStudio.governance.followupAria")}
      className="editorial-paper-sheet mb-4 space-y-4 p-4"
    >
      {snapshot && hasGateActivity ? <GatePipelineTrack snapshot={snapshot} onSelectGate={onSelectGate} /> : null}

      {totalTasks > 0 ? (
        <div className="grid gap-4 md:grid-cols-[220px_1fr]">
          <div className="flex items-center gap-3 rounded-xl border border-border/70 bg-background/70 px-3.5 py-3">
            <svg
              viewBox="0 0 80 80"
              className="h-[72px] w-[72px] shrink-0"
              role="img"
              aria-label={t("visualStudio.governance.repairCompletionAria", { pct: ring.pct })}
            >
              <circle cx="40" cy="40" r={ring.radius} fill="none" strokeWidth="7" className="stroke-muted/70" />
              <circle
                cx="40"
                cy="40"
                r={ring.radius}
                fill="none"
                strokeWidth="7"
                strokeLinecap="round"
                strokeDasharray={ring.circumference}
                strokeDashoffset={ring.dashOffset}
                transform="rotate(-90 40 40)"
                className={pendingCount === 0 ? "stroke-success" : "stroke-primary"}
              />
              <text x="40" y="38" textAnchor="middle" className="fill-foreground text-[14px] font-bold">
                {ring.pct}%
              </text>
              <text x="40" y="51" textAnchor="middle" className="fill-muted-foreground text-[9px]">
                {t("visualStudio.governance.closedSub")}
              </text>
            </svg>
            <div className="space-y-1 text-xs">
              <div className="flex items-center gap-1 font-semibold text-foreground">
                <ShieldAlert className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                <span>{t("visualStudio.governance.totalTasks", { count: totalTasks })}</span>
              </div>
              <div className="text-[11px] text-muted-foreground">
                {t("visualStudio.governance.pendingLabel")} <b className="tabular-nums text-foreground">{pendingCount}</b> ·{" "}
                {t("visualStudio.governance.resolvedLabel")} <b className="tabular-nums text-foreground">{resolvedCount}</b>
              </div>
              {loopClosureRate !== null ? (
                <div className="text-[11px] text-muted-foreground">
                  {t("visualStudio.governance.loopClosureLabel")}{" "}
                  <b className="tabular-nums text-foreground">{Math.round(loopClosureRate * 100)}%</b>
                </div>
              ) : null}
            </div>
          </div>

          <div className="space-y-2 rounded-xl border border-border/70 bg-background/60 p-3">
            <div className="text-xs font-semibold text-foreground">{t("visualStudio.governance.breakdownTitle")}</div>
            <div className="space-y-2">
              {rows.map((row) => {
                const rowTotal = row.pending + row.resolved
                const { pendingWidthPct, resolvedWidthPct } = computeFollowupBarWidths(
                  row.pending,
                  row.resolved,
                  maxRow,
                )
                return (
                  <div key={row.key} className="flex items-center gap-2 text-xs">
                    <span className="w-16 shrink-0 truncate text-muted-foreground">{row.label}</span>
                    <div
                      data-testid={`followup-bar-${row.key}`}
                      className="flex h-2.5 flex-1 overflow-hidden rounded-full bg-muted/60"
                    >
                      {pendingWidthPct > 0 ? (
                        <div
                          data-testid={`followup-bar-${row.key}-pending`}
                          className="h-full bg-warning/85"
                          style={{ width: `${pendingWidthPct}%` }}
                        />
                      ) : null}
                      {resolvedWidthPct > 0 ? (
                        <div
                          data-testid={`followup-bar-${row.key}-resolved`}
                          className="h-full bg-success/80"
                          style={{ width: `${resolvedWidthPct}%` }}
                        />
                      ) : null}
                    </div>
                    <span className="w-16 shrink-0 text-right tabular-nums text-[11px] text-muted-foreground">
                      {t("visualStudio.governance.pendingRatio", { pending: row.pending, total: rowTotal })}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  )
}
