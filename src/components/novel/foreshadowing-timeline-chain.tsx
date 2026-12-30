// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ForeshadowingTimelineChain — 伏笔章节推进地铁图（时间链条）组件。
 *
 * 把每条伏笔渲染为可交互的「埋设 ○ → 历次推进 ● → 回收 ✓ / 废弃 × / 悬置预警 ⚠」节点连线，
 * 支持自适应分卷滑窗缩放、紧急度/埋设章/活跃度排序、分页渐进展开与点击节点跳章或查看详情。
 */

import { useMemo, useState } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { AlertTriangle, Check, ChevronDown, ChevronUp, ExternalLink, X } from "lucide-react"
import type {
  ChapterWindowPreset,
  ForeshadowingChainRow,
  ForeshadowingChainSort,
  ForeshadowingDebtLevel,
  ForeshadowingMilestone,
  MilestoneKind,
} from "./foreshadowing-visual-model"

export interface ForeshadowingTimelineChainProps {
  readonly rows: readonly ForeshadowingChainRow[]
  readonly viewStartChapter: number
  readonly viewEndChapter: number
  readonly watermark: number
  readonly presets: readonly ChapterWindowPreset[]
  readonly activeWindowId: string
  readonly onWindowChange: (windowId: string) => void
  readonly sortBy?: ForeshadowingChainSort
  readonly onSortChange?: (sortBy: ForeshadowingChainSort) => void
  readonly selectedItemId?: string | null
  readonly onSelectItem?: (itemId: string) => void
  readonly onJumpToChapter?: (chapter: number) => void
  readonly initialVisibleCount?: number
  readonly compact?: boolean
  readonly showInlineDetail?: boolean
}

function debtColorClass(level: ForeshadowingDebtLevel): string {
  switch (level) {
    case "critical": return "bg-destructive"
    case "warning": return "bg-warning"
    case "resolved": return "bg-success"
    case "abandoned": return "bg-muted-foreground/50"
    default: return "bg-primary"
  }
}

function debtTrackStrokeClass(level: ForeshadowingDebtLevel): string {
  switch (level) {
    case "critical": return "bg-destructive/75"
    case "warning": return "bg-warning/80"
    case "resolved": return "bg-success/80"
    case "abandoned": return "bg-muted-foreground/40"
    default: return "bg-primary/75"
  }
}

function formatPresetLabel(preset: ChapterWindowPreset, t: TFunction): string {
  if (preset.kind === "all") {
    return t("visualStudio.foreshadowingStudio.windowAll", { start: preset.start, end: preset.end })
  }
  if (preset.kind === "recent") {
    return t("visualStudio.foreshadowingStudio.windowRecent")
  }
  return t("visualStudio.foreshadowingStudio.windowVolume", {
    index: preset.volumeIndex ?? 1,
    start: preset.start,
    end: preset.end,
  })
}

function formatMilestoneLabel(m: ForeshadowingMilestone, t: TFunction): string {
  switch (m.kind) {
    case "planted":
      return t("visualStudio.foreshadowingStudio.milestonePlanted", { chapter: m.chapter })
    case "advanced":
      return t("visualStudio.foreshadowingStudio.milestoneAdvanced", { chapter: m.chapter })
    case "resolved":
      return t("visualStudio.foreshadowingStudio.milestoneResolved", { chapter: m.chapter })
    case "abandoned":
      return t("visualStudio.foreshadowingStudio.milestoneAbandoned", { chapter: m.chapter })
    case "overdue":
      return t("visualStudio.foreshadowingStudio.milestoneOverdue", {
        chapter: m.chapter,
        stale: m.staleSpan ?? 0,
      })
  }
}

function buildRulerTicks(start: number, end: number): number[] {
  const safeStart = Math.max(1, start)
  const safeEnd = Math.max(safeStart, end)
  const span = safeEnd - safeStart
  if (span <= 4) {
    return Array.from({ length: span + 1 }, (_, i) => safeStart + i)
  }
  const steps = 4
  const ticks = new Set<number>()
  for (let i = 0; i <= steps; i += 1) {
    ticks.add(Math.round(safeStart + (span * i) / steps))
  }
  return Array.from(ticks).sort((a, b) => a - b)
}

function percentOfChapter(chapter: number, start: number, end: number): number {
  if (end <= start) return 50
  const raw = ((chapter - start) / (end - start)) * 100
  return Math.max(2, Math.min(98, raw))
}

function MilestoneDot({
  milestone,
  leftPct,
  debtLevel,
  label,
  onClick,
}: {
  readonly milestone: ForeshadowingMilestone
  readonly leftPct: number
  readonly debtLevel: ForeshadowingDebtLevel
  readonly label: string
  readonly onClick: () => void
}) {
  const kind: MilestoneKind = milestone.kind
  let shapeClass = "h-3 w-3 rounded-full border-2 border-primary bg-card"
  let icon: React.ReactNode = null

  if (kind === "planted") {
    const borderTone =
      debtLevel === "critical"
        ? "border-destructive"
        : debtLevel === "warning"
          ? "border-warning"
          : debtLevel === "resolved"
            ? "border-success"
            : "border-primary"
    shapeClass = `h-3 w-3 rounded-full border-2 bg-card shadow-xs ${borderTone}`
  } else if (kind === "advanced") {
    shapeClass = "h-2.5 w-2.5 rounded-full bg-primary ring-2 ring-card"
  } else if (kind === "resolved") {
    shapeClass = "flex h-4 w-4 items-center justify-center rounded-full bg-success text-success-foreground shadow-xs"
    icon = <Check className="h-2.5 w-2.5" aria-hidden="true" />
  } else if (kind === "abandoned") {
    shapeClass = "flex h-3.5 w-3.5 items-center justify-center rounded-full bg-muted-foreground/70 text-background"
    icon = <X className="h-2.5 w-2.5" aria-hidden="true" />
  } else if (kind === "overdue") {
    const tone = debtLevel === "critical" ? "bg-destructive text-destructive-foreground" : "bg-warning text-warning-foreground"
    shapeClass = `flex h-4 w-4 items-center justify-center rounded-full shadow-xs ${tone}`
    icon = <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
  }

  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      style={{ left: `${leftPct}%` }}
      className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 cursor-pointer transition-transform hover:scale-125 focus-visible:outline-2 focus-visible:outline-primary ${shapeClass}`}
    >
      {icon}
    </button>
  )
}

function TimelineInlineDetail({
  row,
  onJumpToChapter,
  t,
}: {
  readonly row: ForeshadowingChainRow
  readonly onJumpToChapter?: (chapter: number) => void
  readonly t: TFunction
}) {
  return (
    <div
      data-testid={`timeline-inline-detail-${row.item.id}`}
      className="mt-1.5 rounded-lg border border-border/75 bg-muted/25 px-3 py-2 text-xs"
    >
      {row.item.description ? (
        <p className="leading-5 text-foreground">{row.item.description}</p>
      ) : null}
      {row.item.notes ? (
        <p className="mt-1 leading-5 text-muted-foreground">{row.item.notes}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {row.milestones.map((m, idx) => {
          const label = formatMilestoneLabel(m, t)
          const canJump = Boolean(onJumpToChapter) && m.kind !== "overdue"
          return canJump ? (
            <button
              key={`${m.kind}-${m.chapter}-${idx}`}
              type="button"
              onClick={() => onJumpToChapter?.(m.chapter)}
              className="inline-flex items-center gap-1 rounded-full border border-border/75 bg-card px-2 py-0.5 text-[0.6875rem] font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary"
            >
              <span>{label}</span>
              <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
            </button>
          ) : (
            <span
              key={`${m.kind}-${m.chapter}-${idx}`}
              className="inline-flex items-center rounded-full border border-border/60 bg-background/70 px-2 py-0.5 text-[0.6875rem] text-muted-foreground"
            >
              {label}
            </span>
          )
        })}
        {row.inferredCharacters.map((ch) => (
          <span
            key={ch}
            className="rounded-full bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary"
          >
            {ch}
          </span>
        ))}
      </div>
    </div>
  )
}

function TimelineChainRowItem({
  row,
  viewStart,
  viewEnd,
  selected,
  compact,
  showInlineDetail,
  onSelect,
  onJumpToChapter,
  t,
}: {
  readonly row: ForeshadowingChainRow
  readonly viewStart: number
  readonly viewEnd: number
  readonly selected: boolean
  readonly compact: boolean
  readonly showInlineDetail: boolean
  readonly onSelect: () => void
  readonly onJumpToChapter?: (chapter: number) => void
  readonly t: TFunction
}) {
  const clampedStart = Math.max(viewStart, Math.min(viewEnd, row.startChapter))
  const clampedActiveEnd = Math.max(clampedStart, Math.min(viewEnd, row.lastActiveChapter))
  const clampedEnd = Math.max(clampedActiveEnd, Math.min(viewEnd, row.endChapter))

  const startPct = percentOfChapter(clampedStart, viewStart, viewEnd)
  const activeEndPct = percentOfChapter(clampedActiveEnd, viewStart, viewEnd)
  const fullEndPct = percentOfChapter(clampedEnd, viewStart, viewEnd)
  const hasStaleTail =
    (row.debtLevel === "critical" || row.debtLevel === "warning") && fullEndPct > activeEndPct + 0.5
  const extendsBefore = row.startChapter < viewStart
  const extendsAfter = row.endChapter > viewEnd
  const visibleMilestones = row.milestones.filter((m) => m.chapter >= viewStart && m.chapter <= viewEnd)
  const advCount = row.milestones.filter((m) => m.kind === "advanced").length

  const summaryBadge =
    row.item.status === "resolved"
      ? t("visualStudio.foreshadowingStudio.spanResolved", { start: row.startChapter, end: row.endChapter })
      : row.staleChapters > 0 && (row.debtLevel === "critical" || row.debtLevel === "warning")
        ? t("visualStudio.foreshadowingStudio.spanStale", { start: row.startChapter, stale: row.staleChapters })
        : t("visualStudio.foreshadowingStudio.spanActive", { start: row.startChapter, advances: advCount })

  return (
    <div
      data-testid={`timeline-chain-row-${row.item.id}`}
      className={`rounded-lg border px-2.5 py-2 transition-colors ${
        selected
          ? "border-primary/60 bg-primary/5"
          : "border-border/55 bg-background/60 hover:border-border hover:bg-card/85"
      }`}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <button
          type="button"
          onClick={onSelect}
          className={`flex min-w-0 shrink-0 items-center gap-2 text-left ${compact ? "sm:w-44" : "sm:w-56"}`}
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${debtColorClass(row.debtLevel)}`} aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-medium text-foreground" title={row.item.name}>
              {row.item.name}
            </p>
            <div className="mt-0.5 flex items-center gap-1.5 text-[0.625rem] text-muted-foreground">
              <span className="tabular-nums">{summaryBadge}</span>
              {row.inferredCharacters[0] ? (
                <span className="truncate rounded bg-muted px-1 py-0.2 text-[0.625rem] text-foreground/80">
                  {row.inferredCharacters[0]}
                </span>
              ) : null}
            </div>
          </div>
        </button>

        <div
          aria-hidden="true"
          onClick={onSelect}
          className="relative h-7 min-w-0 flex-1 cursor-pointer rounded-md bg-muted/25 px-1"
        >
          {extendsBefore ? (
            <span
              className="pointer-events-none absolute top-1/2 left-0.5 -translate-y-1/2 text-[0.5625rem] text-muted-foreground"
              aria-hidden="true"
            >
              ‹
            </span>
          ) : null}
          {extendsAfter ? (
            <span
              className="pointer-events-none absolute top-1/2 right-0.5 -translate-y-1/2 text-[0.5625rem] text-muted-foreground"
              aria-hidden="true"
            >
              ›
            </span>
          ) : null}

          <div
            className={`absolute top-1/2 h-1 -translate-y-1/2 rounded-full ${debtTrackStrokeClass(row.debtLevel)}`}
            style={{
              left: `${startPct}%`,
              width: `${Math.max(1.2, activeEndPct - startPct)}%`,
            }}
          />

          {hasStaleTail ? (
            <div
              className={`absolute top-1/2 h-0 -translate-y-1/2 border-t-2 border-dashed ${
                row.debtLevel === "critical" ? "border-destructive/65" : "border-warning/70"
              }`}
              style={{
                left: `${activeEndPct}%`,
                width: `${Math.max(1, fullEndPct - activeEndPct)}%`,
              }}
            />
          ) : null}

          {visibleMilestones.map((m, idx) => (
            <MilestoneDot
              key={`${m.kind}-${m.chapter}-${idx}`}
              milestone={m}
              leftPct={percentOfChapter(m.chapter, viewStart, viewEnd)}
              debtLevel={row.debtLevel}
              label={formatMilestoneLabel(m, t)}
              onClick={() => {
                onSelect()
                if (onJumpToChapter && m.kind !== "overdue") {
                  onJumpToChapter(m.chapter)
                }
              }}
            />
          ))}
        </div>
      </div>

      {selected && showInlineDetail ? (
        <TimelineInlineDetail row={row} onJumpToChapter={onJumpToChapter} t={t} />
      ) : null}
    </div>
  )
}

function TimelineChainToolbar({
  presets,
  activeWindowId,
  viewStartChapter,
  viewEndChapter,
  sortBy,
  onWindowChange,
  onSortChange,
  t,
}: {
  readonly presets: readonly ChapterWindowPreset[]
  readonly activeWindowId: string
  readonly viewStartChapter: number
  readonly viewEndChapter: number
  readonly sortBy: ForeshadowingChainSort
  readonly onWindowChange: (id: string) => void
  readonly onSortChange?: (sortBy: ForeshadowingChainSort) => void
  readonly t: TFunction
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {presets.length > 1 ? (
          <div
            role="group"
            aria-label={t("visualStudio.foreshadowingStudio.windowBarAria")}
            className="flex flex-wrap items-center gap-1"
          >
            {presets.map((preset) => {
              const active = preset.id === activeWindowId
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  data-testid={`timeline-window-${preset.id}`}
                  onClick={() => onWindowChange(preset.id)}
                  className={`rounded-full border px-2.5 py-0.5 text-[0.6875rem] transition-colors ${
                    active
                      ? "border-primary/50 bg-primary/12 font-semibold text-primary"
                      : "border-border/75 bg-background/70 text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {formatPresetLabel(preset, t)}
                </button>
              )
            })}
          </div>
        ) : (
          <div className="text-[0.6875rem] text-muted-foreground">
            {t("visualStudio.foreshadowingStudio.windowAll", {
              start: viewStartChapter,
              end: viewEndChapter,
            })}
          </div>
        )}

        {onSortChange ? (
          <div className="flex items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[0.6875rem]">
            {(["urgency", "planted", "recent"] as const).map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={sortBy === key}
                data-testid={`timeline-sort-${key}`}
                onClick={() => onSortChange(key)}
                className={`min-h-6 rounded-full px-2.5 py-1 text-[0.6875rem] transition-colors ${
                  sortBy === key
                    ? "bg-card font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t(`visualStudio.foreshadowingStudio.sort.${key}`)}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-3 text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-full border-2 border-primary bg-card" aria-hidden="true" />
          {t("visualStudio.foreshadowingStudio.legendPlanted")}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-primary" aria-hidden="true" />
          {t("visualStudio.foreshadowingStudio.legendAdvanced")}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-full bg-success" aria-hidden="true" />
          {t("visualStudio.foreshadowingStudio.legendResolved")}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-full bg-destructive" aria-hidden="true" />
          {t("visualStudio.foreshadowingStudio.legendOverdue")}
        </span>
      </div>
    </>
  )
}

function TimelinePaginationBar({
  shown,
  total,
  remaining,
  canCollapse,
  onLoadMore,
  onCollapse,
  t,
}: {
  readonly shown: number
  readonly total: number
  readonly remaining: number
  readonly canCollapse: boolean
  readonly onLoadMore: () => void
  readonly onCollapse: () => void
  readonly t: TFunction
}) {
  if (remaining <= 0 && !canCollapse) return null
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
      <span className="text-muted-foreground tabular-nums">
        {t("visualStudio.foreshadowingStudio.showingCount", { shown, total })}
      </span>
      <div className="flex items-center gap-2">
        {remaining > 0 ? (
          <button
            type="button"
            data-testid="timeline-load-more"
            onClick={onLoadMore}
            className="inline-flex items-center gap-1 rounded-md border border-border/75 bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/40"
          >
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.loadMore", { count: Math.min(24, remaining) })}</span>
          </button>
        ) : null}
        {canCollapse ? (
          <button
            type="button"
            data-testid="timeline-collapse-list"
            onClick={onCollapse}
            className="inline-flex items-center gap-1 rounded-md border border-border/75 bg-background px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.collapseList")}</span>
          </button>
        ) : null}
      </div>
    </div>
  )
}

export function ForeshadowingTimelineChain({
  rows,
  viewStartChapter,
  viewEndChapter,
  watermark,
  presets,
  activeWindowId,
  onWindowChange,
  sortBy = "urgency",
  onSortChange,
  selectedItemId = null,
  onSelectItem,
  onJumpToChapter,
  initialVisibleCount = 16,
  compact = false,
  showInlineDetail = false,
}: ForeshadowingTimelineChainProps) {
  const { t } = useTranslation()
  const rowsScopeKey = useMemo(() => rows.map((row) => row.item.id).join("\0"), [rows])
  const paginationScopeKey = `${activeWindowId}\0${viewStartChapter}\0${viewEndChapter}\0${sortBy}\0${initialVisibleCount}\0${rowsScopeKey}`
  const [prevScopeKey, setPrevScopeKey] = useState(paginationScopeKey)
  const [visibleLimit, setVisibleLimit] = useState(initialVisibleCount)
  if (prevScopeKey !== paginationScopeKey) {
    setPrevScopeKey(paginationScopeKey)
    setVisibleLimit(initialVisibleCount)
  }
  const effectiveVisibleLimit =
    prevScopeKey === paginationScopeKey ? visibleLimit : initialVisibleCount
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null)

  const effectiveSelectedId = selectedItemId ?? localSelectedId
  const ticks = useMemo(() => buildRulerTicks(viewStartChapter, viewEndChapter), [viewStartChapter, viewEndChapter])
  const visibleRows = useMemo(() => rows.slice(0, effectiveVisibleLimit), [rows, effectiveVisibleLimit])
  const remaining = Math.max(0, rows.length - visibleRows.length)
  const watermarkPct =
    watermark >= viewStartChapter && watermark <= viewEndChapter
      ? percentOfChapter(watermark, viewStartChapter, viewEndChapter)
      : null

  const handleSelect = (itemId: string) => {
    if (onSelectItem) onSelectItem(itemId)
    else setLocalSelectedId((prev) => (prev === itemId ? null : itemId))
  }

  return (
    <div data-testid="foreshadowing-timeline-chain" className="flex flex-col gap-2.5">
      <TimelineChainToolbar
        presets={presets}
        activeWindowId={activeWindowId}
        viewStartChapter={viewStartChapter}
        viewEndChapter={viewEndChapter}
        sortBy={sortBy}
        onWindowChange={onWindowChange}
        onSortChange={onSortChange}
        t={t}
      />

      {visibleRows.length === 0 ? (
        <div
          data-testid="foreshadowing-timeline-empty"
          className="rounded-lg border border-dashed border-border/75 px-4 py-8 text-center text-xs text-muted-foreground"
        >
          {t("visualStudio.foreshadowingStudio.emptyFiltered")}
        </div>
      ) : (
        <>
          <div className="hidden items-center gap-3 px-2.5 text-[0.625rem] text-muted-foreground sm:flex">
            <span className={`shrink-0 ${compact ? "w-44" : "w-56"}`}>
              {t("visualStudio.foreshadowingStudio.columnForeshadowing")}
            </span>
            <div className="relative h-4 flex-1">
              {ticks.map((ch) => (
                <span
                  key={ch}
                  style={{ left: `${percentOfChapter(ch, viewStartChapter, viewEndChapter)}%` }}
                  className="absolute top-0 -translate-x-1/2 tabular-nums"
                >
                  {t("visualStudio.foreshadowingStudio.chapterShort", { chapter: ch })}
                </span>
              ))}
              {watermarkPct !== null ? (
                <span
                  style={{ left: `${watermarkPct}%` }}
                  className="absolute bottom-0 h-1.5 w-0.5 -translate-x-1/2 bg-primary/70"
                  aria-hidden="true"
                />
              ) : null}
            </div>
          </div>

          <div className="space-y-1.5">
            {visibleRows.map((row) => (
              <TimelineChainRowItem
                key={row.item.id}
                row={row}
                viewStart={viewStartChapter}
                viewEnd={viewEndChapter}
                selected={effectiveSelectedId === row.item.id}
                compact={compact}
                showInlineDetail={showInlineDetail}
                onSelect={() => handleSelect(row.item.id)}
                onJumpToChapter={onJumpToChapter}
                t={t}
              />
            ))}
          </div>

          <TimelinePaginationBar
            shown={visibleRows.length}
            total={rows.length}
            remaining={remaining}
            canCollapse={rows.length > initialVisibleCount && effectiveVisibleLimit > initialVisibleCount}
            onLoadMore={() => setVisibleLimit((prev) => prev + 24)}
            onCollapse={() => setVisibleLimit(initialVisibleCount)}
            t={t}
          />
        </>
      )}
    </div>
  )
}
