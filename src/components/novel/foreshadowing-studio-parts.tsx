// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ForeshadowingStudioView 拆分出的纯展示与交互子视图：
 * - StudioHeader：标题、智能整理与新增按钮
 * - StudioKpiBar：五联健康度与债务 KPI 指标条
 * - StudioFilterBar：符合 WAI-ARIA 规范的视图模式 Tabs、搜索、人物筛选与状态胶囊
 * - StudioListPanel：卡片网格清单视图
 * - StudioInspectorDrawer：右侧详情检查器与快捷操作条
 */

import { useRef, type KeyboardEvent } from "react"
import type { TFunction } from "i18next"
import {
  Ban,
  CheckCircle2,
  ExternalLink,
  GitFork,
  LayoutList,
  Lightbulb,
  Pencil,
  Plus,
  Route,
  Search,
  Sparkles,
  Trash2,
  TrendingUp,
  X,
  type LucideIcon,
} from "lucide-react"
import { ABANDONABLE_STATUSES, type Foreshadowing } from "@/lib/novel/memory"
import type {
  ForeshadowingChainRow,
  ForeshadowingVisualStatusFilter,
} from "./foreshadowing-visual-model"

export type ForeshadowingStudioTab = "timeline" | "tree" | "list"

const STUDIO_TAB_OPTIONS: ReadonlyArray<{
  readonly id: ForeshadowingStudioTab
  readonly labelKey: string
  readonly icon: LucideIcon
}> = [
  { id: "timeline", labelKey: "visualStudio.foreshadowingStudio.tabTimeline", icon: Route },
  { id: "tree", labelKey: "visualStudio.foreshadowingStudio.tabTree", icon: GitFork },
  { id: "list", labelKey: "visualStudio.foreshadowingStudio.tabList", icon: LayoutList },
]

export function StudioKpiBar({
  total,
  healthScore,
  critical,
  warning,
  resolved,
  t,
}: {
  readonly total: number
  readonly healthScore: number
  readonly critical: number
  readonly warning: number
  readonly resolved: number
  readonly t: TFunction
}) {
  const healthTone =
    healthScore >= 80
      ? "text-success-foreground"
      : healthScore >= 50
        ? "text-warning-foreground"
        : "text-destructive"
  return (
    <div data-testid="foreshadowing-studio-kpis" className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[0.6875rem] text-muted-foreground">
          {t("visualStudio.foreshadowingStudio.kpiTotal")}
        </span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{total}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[0.6875rem] text-muted-foreground">
          {t("novel.statusDashboard.visual.kpiDebt")}
        </span>
        <p className={`mt-0.5 text-lg font-semibold tabular-nums ${healthTone}`}>{healthScore}/100</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[0.6875rem] text-muted-foreground">
          {t("visualStudio.foreshadowingStudio.kpiCritical")}
        </span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-destructive">{critical}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[0.6875rem] text-muted-foreground">
          {t("visualStudio.foreshadowingStudio.kpiWarning")}
        </span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-warning-foreground">{warning}</p>
      </div>
      <div className="editorial-paper-sheet col-span-2 px-3 py-2.5 sm:col-span-1">
        <span className="text-[0.6875rem] text-muted-foreground">
          {t("visualStudio.foreshadowingStudio.kpiResolved")}
        </span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-success-foreground">{resolved}</p>
      </div>
    </div>
  )
}

function StudioViewModeTabs({
  idPrefix,
  activeTab,
  onTabChange,
  t,
}: {
  readonly idPrefix: string
  readonly activeTab: ForeshadowingStudioTab
  readonly onTabChange: (tab: ForeshadowingStudioTab) => void
  readonly t: TFunction
}) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % STUDIO_TAB_OPTIONS.length
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + STUDIO_TAB_OPTIONS.length) % STUDIO_TAB_OPTIONS.length
    } else if (event.key === "Home") {
      nextIndex = 0
    } else if (event.key === "End") {
      nextIndex = STUDIO_TAB_OPTIONS.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const target = STUDIO_TAB_OPTIONS[nextIndex]
    if (!target) return
    onTabChange(target.id)
    tabRefs.current[nextIndex]?.focus()
  }

  return (
    <div
      role="tablist"
      aria-label={t("visualStudio.foreshadowingStudio.viewSwitchAria")}
      className="flex flex-wrap items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-xs"
    >
      {STUDIO_TAB_OPTIONS.map((option, index) => {
        const Icon = option.icon
        const active = activeTab === option.id
        return (
          <button
            key={option.id}
            id={`${idPrefix}-tab-${option.id}`}
            ref={(el) => {
              tabRefs.current[index] = el
            }}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`${idPrefix}-panel-${option.id}`}
            tabIndex={active ? 0 : -1}
            data-testid={`studio-tab-${option.id}`}
            onClick={() => onTabChange(option.id)}
            onKeyDown={(event) => handleTabKeyDown(event, index)}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              active
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t(option.labelKey)}</span>
          </button>
        )
      })}
    </div>
  )
}

export function StudioFilterBar({
  idPrefix,
  activeTab,
  onTabChange,
  statusFilter,
  onStatusFilterChange,
  searchQuery,
  onSearchChange,
  characterFilter,
  onCharacterChange,
  availableCharacters,
  counts,
  t,
}: {
  readonly idPrefix: string
  readonly activeTab: ForeshadowingStudioTab
  readonly onTabChange: (tab: ForeshadowingStudioTab) => void
  readonly statusFilter: ForeshadowingVisualStatusFilter
  readonly onStatusFilterChange: (next: ForeshadowingVisualStatusFilter) => void
  readonly searchQuery: string
  readonly onSearchChange: (q: string) => void
  readonly characterFilter: string | null
  readonly onCharacterChange: (ch: string | null) => void
  readonly availableCharacters: readonly string[]
  readonly counts: {
    readonly total: number
    readonly open: number
    readonly critical: number
    readonly warning: number
    readonly resolved: number
    readonly abandoned: number
  }
  readonly t: TFunction
}) {
  const statusTabs: ReadonlyArray<{ id: ForeshadowingVisualStatusFilter; count: number }> = [
    { id: "all", count: counts.total },
    { id: "open", count: counts.open },
    { id: "critical", count: counts.critical },
    { id: "warning", count: counts.warning },
    { id: "resolved", count: counts.resolved },
    { id: "abandoned", count: counts.abandoned },
  ]

  return (
    <div className="editorial-paper-sheet flex flex-col gap-2.5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <StudioViewModeTabs
          idPrefix={idPrefix}
          activeTab={activeTab}
          onTabChange={onTabChange}
          t={t}
        />

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={t("visualStudio.foreshadowingStudio.searchPlaceholder")}
              aria-label={t("visualStudio.foreshadowingStudio.searchPlaceholder")}
              data-testid="studio-search-input"
              className="w-48 rounded-md border border-border/80 bg-background py-1 pr-2.5 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none sm:w-56"
            />
          </div>

          {availableCharacters.length > 0 ? (
            <select
              value={characterFilter ?? ""}
              onChange={(e) => onCharacterChange(e.target.value || null)}
              aria-label={t("visualStudio.foreshadowingStudio.characterFilterAria")}
              data-testid="studio-character-select"
              className="rounded-md border border-border/80 bg-background px-2 py-1 text-xs text-foreground focus:border-primary focus:outline-none"
            >
              <option value="">{t("visualStudio.foreshadowingStudio.allCharacters")}</option>
              {availableCharacters.slice(0, 40).map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {statusTabs.map((tab) => {
          const active = statusFilter === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              aria-pressed={active}
              data-testid={`studio-status-${tab.id}`}
              onClick={() => onStatusFilterChange(tab.id)}
              className={`inline-flex min-h-6 items-center gap-1 rounded-full border px-2.5 py-1 text-[0.6875rem] transition-colors ${
                active
                  ? "border-primary/55 bg-primary/12 font-semibold text-foreground"
                  : "border-border/75 bg-background/70 text-muted-foreground hover:text-foreground"
              }`}
            >
              <span>{t(`visualStudio.foreshadowingStudio.statusFilter.${tab.id}`)}</span>
              <span className="tabular-nums">({tab.count})</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function StudioListPanel({
  rows,
  selectedItemId,
  onSelect,
  t,
}: {
  readonly rows: readonly ForeshadowingChainRow[]
  readonly selectedItemId: string | null
  readonly onSelect: (id: string) => void
  readonly t: TFunction
}) {
  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border/75 px-4 py-10 text-center text-xs text-muted-foreground">
        {t("visualStudio.foreshadowingStudio.emptyFiltered")}
      </div>
    )
  }
  return (
    <div data-testid="foreshadowing-studio-list" className="grid gap-2.5 sm:grid-cols-2">
      {rows.map((row) => {
        const selected = row.item.id === selectedItemId
        const advances = row.milestones.filter((m) => m.kind === "advanced").length
        return (
          <button
            key={row.item.id}
            type="button"
            onClick={() => onSelect(row.item.id)}
            className={`flex flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors ${
              selected
                ? "border-primary bg-primary/8"
                : "border-border/70 bg-background/75 hover:border-border"
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <span className="line-clamp-2 text-xs font-semibold text-foreground">
                {row.item.name}
              </span>
              <span className="shrink-0 rounded-full border border-border/75 bg-muted/50 px-2 py-0.5 text-[0.625rem] text-muted-foreground">
                {t(`visualStudio.foreshadowingStudio.level.${row.debtLevel}`)}
              </span>
            </div>
            {row.item.description ? (
              <p className="line-clamp-2 text-[0.6875rem] leading-5 text-muted-foreground">
                {row.item.description}
              </p>
            ) : null}
            <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1 text-[0.625rem] tabular-nums text-muted-foreground">
              <span>
                {t("visualStudio.foreshadowingStudio.milestoneKind.planted", {
                  chapter: row.startChapter,
                })}
              </span>
              {advances > 0 ? (
                <span>
                  · {t("visualStudio.foreshadowingStudio.advanceCountShort", { count: advances })}
                </span>
              ) : null}
              {row.item.status === "resolved" ? (
                <span className="text-success-foreground">
                  ·{" "}
                  {t("visualStudio.foreshadowingStudio.milestoneKind.resolved", {
                    chapter: row.endChapter,
                  })}
                </span>
              ) : null}
              {row.inferredCharacters[0] ? (
                <span className="rounded bg-primary/10 px-1.5 py-0.2 text-primary">
                  {row.inferredCharacters[0]}
                </span>
              ) : null}
            </div>
          </button>
        )
      })}
    </div>
  )
}

function InspectorActionBar({
  item,
  isOpen,
  canAbandon,
  watermark,
  saving,
  onAdvanceAtWatermark,
  onResolve,
  onAbandon,
  onEdit,
  onDelete,
  t,
}: {
  readonly item: Foreshadowing
  readonly isOpen: boolean
  readonly canAbandon: boolean
  readonly watermark: number
  readonly saving: boolean
  readonly onAdvanceAtWatermark: (id: string) => void
  readonly onResolve: (id: string) => void
  readonly onAbandon: (id: string) => void
  readonly onEdit: (item: Foreshadowing) => void
  readonly onDelete: (id: string) => void
  readonly t: TFunction
}) {
  return (
    <div className="flex flex-wrap gap-1.5 border-t border-border/65 pt-3">
      {isOpen ? (
        <button
          type="button"
          disabled={saving}
          data-testid="inspector-advance-btn"
          onClick={() => onAdvanceAtWatermark(item.id)}
          className="inline-flex items-center gap-1 rounded-md border border-primary/50 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary hover:bg-primary/15 disabled:opacity-50"
        >
          <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("visualStudio.foreshadowingStudio.actionAdvanceAt", { chapter: watermark })}</span>
        </button>
      ) : null}
      {isOpen ? (
        <button
          type="button"
          disabled={saving}
          data-testid="inspector-resolve-btn"
          onClick={() => onResolve(item.id)}
          className="inline-flex items-center gap-1 rounded-md border border-success/50 bg-success/15 px-2.5 py-1 text-xs font-medium text-success-foreground hover:bg-success/20 disabled:opacity-50"
        >
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("novel.foreshadowing.markResolved")}</span>
        </button>
      ) : null}
      <button
        type="button"
        disabled={saving}
        data-testid="inspector-edit-btn"
        onClick={() => onEdit(item)}
        className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/40 disabled:opacity-50"
      >
        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{t("novel.foreshadowing.edit")}</span>
      </button>
      {canAbandon ? (
        <button
          type="button"
          disabled={saving}
          data-testid="inspector-abandon-btn"
          onClick={() => onAbandon(item.id)}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground disabled:opacity-50"
        >
          <Ban className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("novel.foreshadowing.markAbandoned")}</span>
        </button>
      ) : null}
      <button
        type="button"
        disabled={saving}
        data-testid="inspector-delete-btn"
        onClick={() => onDelete(item.id)}
        className="inline-flex items-center gap-1 rounded-md border border-destructive/40 bg-background px-2.5 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
      >
        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{t("novel.foreshadowing.delete")}</span>
      </button>
    </div>
  )
}

export function StudioHeader({
  disabled,
  onCleanup,
  onAdd,
  t,
}: {
  readonly disabled: boolean
  readonly onCleanup: () => void
  readonly onAdd: () => void
  readonly t: TFunction
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border/65 pb-3">
      <div className="min-w-0">
        <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-foreground">
          <Lightbulb className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
          <span>{t("visualStudio.foreshadowingStudio.title")}</span>
        </h1>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t("visualStudio.foreshadowingStudio.subtitle")}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled}
          data-testid="studio-cleanup-btn"
          onClick={onCleanup}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted/40 disabled:opacity-50"
        >
          <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{t("novel.foreshadowing.cleanup.scan")}</span>
        </button>
        <button
          type="button"
          disabled={disabled}
          data-testid="studio-add-btn"
          onClick={onAdd}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("novel.foreshadowing.add")}</span>
        </button>
      </div>
    </header>
  )
}

export function StudioInspectorDrawer({
  selectedRow,
  watermark,
  saving,
  onClose,
  onJumpToChapter,
  onAdvanceAtWatermark,
  onResolve,
  onAbandon,
  onEdit,
  onDelete,
  t,
}: {
  readonly selectedRow: ForeshadowingChainRow
  readonly watermark: number
  readonly saving: boolean
  readonly onClose: () => void
  readonly onJumpToChapter: (chapter: number) => void
  readonly onAdvanceAtWatermark: (id: string) => void
  readonly onResolve: (id: string) => void
  readonly onAbandon: (id: string) => void
  readonly onEdit: (item: Foreshadowing) => void
  readonly onDelete: (id: string) => void
  readonly t: TFunction
}) {
  const { item } = selectedRow
  const isOpen = item.status === "planted" || item.status === "advanced"
  const canAbandon = (ABANDONABLE_STATUSES as readonly string[]).includes(item.status)
  return (
    <aside
      data-testid="foreshadowing-studio-inspector"
      aria-label={t("visualStudio.foreshadowingStudio.inspectorAria")}
      className="editorial-paper-sheet flex flex-col gap-3 p-4"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border/65 pb-2.5">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold leading-5 text-foreground">{item.name}</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {t(`visualStudio.foreshadowingStudio.level.${selectedRow.debtLevel}`)}
            {selectedRow.staleChapters > 0 && isOpen
              ? ` · ${t("visualStudio.foreshadowingStudio.staleDetail", { stale: selectedRow.staleChapters })}`
              : ""}
          </p>
        </div>
        <button
          type="button"
          aria-label={t("common.close")}
          onClick={onClose}
          className="rounded p-1 text-muted-foreground hover:bg-muted/50 hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="space-y-1.5">
        <p className="text-[0.6875rem] font-medium text-muted-foreground">
          {t("visualStudio.foreshadowingStudio.milestoneTrailTitle")}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {selectedRow.milestones.map((m, idx) =>
            m.kind === "overdue" ? (
              <span
                key={`overdue-${idx}`}
                className="rounded-full border border-destructive/50 bg-destructive/10 px-2.5 py-0.5 text-[0.6875rem] font-medium text-destructive"
              >
                {t("visualStudio.foreshadowingStudio.milestoneOverdueShort", {
                  stale: m.staleSpan ?? 0,
                })}
              </span>
            ) : (
              <button
                key={`${m.kind}-${m.chapter}-${idx}`}
                type="button"
                data-testid={`inspector-jump-ch-${m.chapter}`}
                onClick={() => onJumpToChapter(m.chapter)}
                className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-background px-2.5 py-0.5 text-[0.6875rem] font-medium text-foreground transition-colors hover:border-primary hover:text-primary"
              >
                <span>
                  {t(`visualStudio.foreshadowingStudio.milestoneKind.${m.kind}`, {
                    chapter: m.chapter,
                  })}
                </span>
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </button>
            ),
          )}
        </div>
      </div>

      {item.description ? (
        <div className="space-y-1">
          <p className="text-[0.6875rem] font-medium text-muted-foreground">
            {t("novel.foreshadowing.fieldDescription")}
          </p>
          <p className="text-xs leading-5 text-foreground">{item.description}</p>
        </div>
      ) : null}

      {item.notes ? (
        <div className="space-y-1">
          <p className="text-[0.6875rem] font-medium text-muted-foreground">
            {t("novel.foreshadowing.fieldNotes")}
          </p>
          <p className="text-xs leading-5 text-muted-foreground">{item.notes}</p>
        </div>
      ) : null}

      {selectedRow.inferredCharacters.length > 0 ? (
        <div className="space-y-1">
          <p className="text-[0.6875rem] font-medium text-muted-foreground">
            {t("novel.foreshadowing.fieldCharacters")}
          </p>
          <div className="flex flex-wrap gap-1">
            {selectedRow.inferredCharacters.map((ch) => (
              <span
                key={ch}
                className="rounded-full bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary"
              >
                {ch}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <InspectorActionBar
        item={item}
        isOpen={isOpen}
        canAbandon={canAbandon}
        watermark={watermark}
        saving={saving}
        onAdvanceAtWatermark={onAdvanceAtWatermark}
        onResolve={onResolve}
        onAbandon={onAbandon}
        onEdit={onEdit}
        onDelete={onDelete}
        t={t}
      />
    </aside>
  )
}
