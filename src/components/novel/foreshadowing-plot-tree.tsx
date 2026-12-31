// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ForeshadowingPlotTree — 双形态剧情伏笔树组件。
 *
 * 支持 3 种聚类口径（按核心人物 / 按起埋卷段 / 按事件与主题脉络）
 * 与 2 种展示形态一键切换：
 * - `canvas`: 懒加载 `@xyflow/react` 自由缩放/拖拽思维导图画布（点击枝干可折叠/展开，选中叶节点展开里程碑链）
 * - `outline`: 紧凑可折叠宣纸目录树（零 `@xyflow/react` 依赖，适合 200+ 条大书高频滚动检索）
 */

import { lazy, Suspense, useCallback, useMemo, useState } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  ListTree,
  Network,
} from "lucide-react"
import {
  buildForeshadowingTreeModel,
  type ForeshadowingChainRow,
  type ForeshadowingDebtLevel,
  type ForeshadowingTreeBranch,
  type ForeshadowingTreeGroupBy,
} from "./foreshadowing-visual-model"

const LazyPlotTreeCanvas = lazy(() => import("./foreshadowing-plot-tree-canvas"))

export type ForeshadowingTreeDisplayMode = "canvas" | "outline"

export interface ForeshadowingPlotTreeProps {
  readonly rows: readonly ForeshadowingChainRow[]
  readonly maxChapter: number
  readonly totalOpen: number
  readonly totalResolved: number
  readonly totalCritical: number
  readonly defaultDisplayMode?: ForeshadowingTreeDisplayMode
  readonly defaultGroupBy?: ForeshadowingTreeGroupBy
  readonly selectedItemId?: string | null
  readonly onSelectItem?: (itemId: string) => void
  readonly onJumpToChapter?: (chapter: number) => void
  readonly tall?: boolean
  readonly showInlineDetail?: boolean
}

function debtBadgeTone(level: ForeshadowingDebtLevel): string {
  switch (level) {
    case "critical": return "border-destructive/50 bg-destructive/10 text-destructive"
    case "warning": return "border-warning/50 bg-warning/15 text-warning-foreground"
    case "resolved": return "border-success/50 bg-success/15 text-success-foreground"
    case "abandoned": return "border-border bg-muted text-muted-foreground"
    default: return "border-primary/40 bg-primary/10 text-primary"
  }
}

function debtDotClass(level: ForeshadowingDebtLevel): string {
  switch (level) {
    case "critical": return "bg-destructive"
    case "warning": return "bg-warning"
    case "resolved": return "bg-success"
    case "abandoned": return "bg-muted-foreground/50"
    default: return "bg-primary"
  }
}

function OutlineBranchSection({
  branch,
  expanded,
  selectedItemId,
  showInlineDetail,
  onToggle,
  onSelectItem,
  onJumpToChapter,
  t,
}: {
  readonly branch: ForeshadowingTreeBranch
  readonly expanded: boolean
  readonly selectedItemId: string | null
  readonly showInlineDetail: boolean
  readonly onToggle: () => void
  readonly onSelectItem: (id: string) => void
  readonly onJumpToChapter?: (chapter: number) => void
  readonly t: TFunction
}) {
  return (
    <div
      data-testid={`plot-tree-branch-${branch.id}`}
      className="rounded-lg border border-border/70 bg-background/60"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/35"
      >
        <div className="flex min-w-0 items-center gap-2">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="truncate text-xs font-semibold text-foreground">{branch.label}</span>
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[0.625rem] font-medium tabular-nums text-foreground">
            {branch.rows.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-[0.6875rem] tabular-nums text-muted-foreground">
          <span className="hidden sm:inline">Ch.{branch.minChapter}–{branch.maxChapter}</span>
          {branch.criticalCount > 0 ? (
            <span className="rounded-full bg-destructive/12 px-1.5 py-0.5 text-[0.625rem] font-medium text-destructive">
              {t("visualStudio.foreshadowingStudio.branchCriticalShort", { count: branch.criticalCount })}
            </span>
          ) : null}
          {branch.resolvedCount > 0 ? (
            <span className="rounded-full bg-success/15 px-1.5 py-0.5 text-[0.625rem] font-medium text-success-foreground">
              {t("visualStudio.foreshadowingStudio.branchResolvedShort", { count: branch.resolvedCount })}
            </span>
          ) : null}
        </div>
      </button>

      {expanded ? (
        <ul className="space-y-1 border-t border-border/50 px-3 py-2">
          {branch.rows.map((row) => {
            const isSelected = selectedItemId === row.item.id
            const advanceChapters = row.milestones.filter((m) => m.kind === "advanced").map((m) => m.chapter)
            return (
              <li
                key={row.item.id}
                className="relative pl-4 before:absolute before:top-0 before:bottom-0 before:left-1.5 before:w-px before:bg-border/75"
              >
                <div
                  className={`rounded-md border px-2.5 py-1.5 transition-colors ${
                    isSelected
                      ? "border-primary/60 bg-primary/8"
                      : "border-border/50 bg-card/75 hover:border-border"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectItem(row.item.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${debtDotClass(row.debtLevel)}`} aria-hidden="true" />
                      <span className="truncate text-xs font-medium text-foreground">{row.item.name}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1.5 text-[0.625rem] tabular-nums">
                      <span className="text-muted-foreground">
                        Ch.{row.startChapter}
                        {advanceChapters.length > 0 ? ` → ●×${advanceChapters.length}` : ""}
                        {row.item.status === "resolved" ? ` → ✓Ch.${row.endChapter}` : ""}
                      </span>
                      <span className={`rounded-full border px-1.5 py-0.2 text-[0.625rem] font-medium ${debtBadgeTone(row.debtLevel)}`}>
                        {t(`visualStudio.foreshadowingStudio.level.${row.debtLevel}`)}
                      </span>
                    </div>
                  </div>
                  {isSelected && showInlineDetail ? (
                    <div className="mt-1.5 border-t border-border/50 pt-1.5 text-xs">
                      {row.item.description ? <p className="leading-5 text-foreground">{row.item.description}</p> : null}
                      {row.item.notes ? <p className="mt-0.5 text-muted-foreground">{row.item.notes}</p> : null}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {row.milestones
                          .filter((m) => m.kind !== "overdue")
                          .map((m, idx) =>
                            onJumpToChapter ? (
                              <button
                                key={`${m.kind}-${m.chapter}-${idx}`}
                                type="button"
                                onClick={() => onJumpToChapter(m.chapter)}
                                className="inline-flex items-center gap-1 rounded-full border border-border/75 bg-background px-2 py-0.5 text-[0.6875rem] hover:border-primary/50 hover:text-primary"
                              >
                                <span>{t(`visualStudio.foreshadowingStudio.milestoneKind.${m.kind}`, { chapter: m.chapter })}</span>
                                <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
                              </button>
                            ) : (
                              <span
                                key={`${m.kind}-${m.chapter}-${idx}`}
                                className="rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[0.6875rem] text-muted-foreground"
                              >
                                {t(`visualStudio.foreshadowingStudio.milestoneKind.${m.kind}`, { chapter: m.chapter })}
                              </span>
                            ),
                          )}
                      </div>
                    </div>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

function PlotTreeToolbar({
  groupBy,
  displayMode,
  onGroupChange,
  onDisplayModeChange,
  onExpandAll,
  onCollapseAll,
  t,
}: {
  readonly groupBy: ForeshadowingTreeGroupBy
  readonly displayMode: ForeshadowingTreeDisplayMode
  readonly onGroupChange: (mode: ForeshadowingTreeGroupBy) => void
  readonly onDisplayModeChange: (mode: ForeshadowingTreeDisplayMode) => void
  readonly onExpandAll: () => void
  readonly onCollapseAll: () => void
  readonly t: TFunction
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div
        role="group"
        aria-label={t("visualStudio.foreshadowingStudio.groupByAria")}
        className="flex flex-wrap items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[0.6875rem]"
      >
        {(["character", "volume", "theme"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={groupBy === mode}
            data-testid={`plot-tree-group-${mode}`}
            onClick={() => onGroupChange(mode)}
            className={`rounded-full px-2.5 py-0.5 transition-colors ${
              groupBy === mode
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t(`visualStudio.foreshadowingStudio.groupBy.${mode}`)}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 text-[0.6875rem]">
          <button
            type="button"
            data-testid="plot-tree-expand-all"
            onClick={onExpandAll}
            className="rounded border border-border/70 bg-background px-2 py-0.5 text-muted-foreground hover:text-foreground"
          >
            {t("visualStudio.foreshadowingStudio.expandAll")}
          </button>
          <button
            type="button"
            data-testid="plot-tree-collapse-all"
            onClick={onCollapseAll}
            className="rounded border border-border/70 bg-background px-2 py-0.5 text-muted-foreground hover:text-foreground"
          >
            {t("visualStudio.foreshadowingStudio.collapseAll")}
          </button>
        </div>

        <div
          role="group"
          aria-label={t("visualStudio.foreshadowingStudio.displayModeAria")}
          className="flex items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[0.6875rem]"
        >
          <button
            type="button"
            aria-pressed={displayMode === "canvas"}
            data-testid="plot-tree-mode-canvas"
            onClick={() => onDisplayModeChange("canvas")}
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 transition-colors ${
              displayMode === "canvas"
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Network className="h-3 w-3" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.modeCanvas")}</span>
          </button>
          <button
            type="button"
            aria-pressed={displayMode === "outline"}
            data-testid="plot-tree-mode-outline"
            onClick={() => onDisplayModeChange("outline")}
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 transition-colors ${
              displayMode === "outline"
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <ListTree className="h-3 w-3" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.modeOutline")}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

export function ForeshadowingPlotTree({
  rows,
  maxChapter,
  totalOpen,
  totalResolved,
  totalCritical,
  defaultDisplayMode = "canvas",
  defaultGroupBy = "character",
  selectedItemId = null,
  onSelectItem,
  onJumpToChapter,
  tall = false,
  showInlineDetail = false,
}: ForeshadowingPlotTreeProps) {
  const { t } = useTranslation()
  const [groupBy, setGroupBy] = useState<ForeshadowingTreeGroupBy>(defaultGroupBy)
  const [displayMode, setDisplayMode] = useState<ForeshadowingTreeDisplayMode>(defaultDisplayMode)
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null)
  const [manualExpanded, setManualExpanded] = useState<Record<string, boolean>>({})

  const effectiveSelectedId = selectedItemId ?? localSelectedId
  const fallbackLabel =
    groupBy === "character"
      ? t("visualStudio.foreshadowingStudio.fallbackCharacter")
      : t("visualStudio.foreshadowingStudio.fallbackTheme")

  const tree = useMemo(
    () =>
      buildForeshadowingTreeModel({
        rows,
        groupBy,
        maxChapter,
        fallbackLabel,
        formatVolumeLabel: (index, start, end) =>
          t("visualStudio.foreshadowingStudio.volumeBranchLabel", { index, start, end }),
      }),
    [fallbackLabel, groupBy, maxChapter, rows, t],
  )

  const defaultExpandedSet = useMemo(
    () => new Set<string>(tree.defaultExpandedIds),
    [tree.defaultExpandedIds],
  )

  const expandedSet = useMemo(() => {
    const next = new Set<string>(defaultExpandedSet)
    for (const [id, open] of Object.entries(manualExpanded)) {
      if (open) next.add(id)
      else next.delete(id)
    }
    return next
  }, [defaultExpandedSet, manualExpanded])

  const handleToggleBranch = useCallback(
    (branchId: string) => {
      setManualExpanded((prev) => {
        const currentlyExpanded = Object.prototype.hasOwnProperty.call(prev, branchId)
          ? prev[branchId]
          : defaultExpandedSet.has(branchId)
        return { ...prev, [branchId]: !currentlyExpanded }
      })
    },
    [defaultExpandedSet],
  )
  const handleExpandAll = useCallback(() => {
    const next: Record<string, boolean> = {}
    for (const b of tree.branches) next[b.id] = true
    setManualExpanded(next)
  }, [tree.branches])
  const handleCollapseAll = useCallback(() => {
    const next: Record<string, boolean> = {}
    for (const b of tree.branches) next[b.id] = false
    setManualExpanded(next)
  }, [tree.branches])
  const handleSelectItem = useCallback(
    (itemId: string) => {
      if (onSelectItem) onSelectItem(itemId)
      else setLocalSelectedId((prev) => (prev === itemId ? null : itemId))
    },
    [onSelectItem],
  )
  const flowEnabled = typeof window !== "undefined" && typeof ResizeObserver !== "undefined"

  return (
    <div data-testid="foreshadowing-plot-tree" className="flex flex-col gap-3">
      <PlotTreeToolbar
        groupBy={groupBy}
        displayMode={displayMode}
        onGroupChange={(mode) => { setGroupBy(mode); setManualExpanded({}) }}
        onDisplayModeChange={setDisplayMode}
        onExpandAll={handleExpandAll}
        onCollapseAll={handleCollapseAll}
        t={t}
      />

      {tree.branches.length === 0 ? (
        <div
          data-testid="foreshadowing-tree-empty"
          className="rounded-lg border border-dashed border-border/75 px-4 py-8 text-center text-xs text-muted-foreground"
        >
          {t("visualStudio.foreshadowingStudio.emptyFiltered")}
        </div>
      ) : displayMode === "canvas" && flowEnabled ? (
        <Suspense
          fallback={
            <div
              role="status"
              data-testid="foreshadowing-tree-canvas-loading"
              className={`flex w-full items-center justify-center rounded-xl border border-border/75 bg-background/80 text-xs text-muted-foreground ${
                tall ? "min-h-[540px] h-[clamp(540px,calc(100dvh_-_21rem),1040px)]" : "h-[380px]"
              }`}
            >
              {t("novel.statusDashboard.loading")}
            </div>
          }
        >
          <LazyPlotTreeCanvas
            tree={tree}
            expandedBranchIds={expandedSet}
            selectedItemId={effectiveSelectedId}
            totalOpen={totalOpen}
            totalResolved={totalResolved}
            totalCritical={totalCritical}
            tall={tall}
            onToggleBranch={handleToggleBranch}
            onSelectItem={handleSelectItem}
            onJumpToChapter={onJumpToChapter}
          />
        </Suspense>
      ) : (
        <div data-testid="foreshadowing-tree-outline" className="space-y-2">
          {tree.branches.map((branch) => (
            <OutlineBranchSection
              key={branch.id}
              branch={branch}
              expanded={expandedSet.has(branch.id)}
              selectedItemId={effectiveSelectedId}
              showInlineDetail={showInlineDetail}
              onToggle={() => handleToggleBranch(branch.id)}
              onSelectItem={handleSelectItem}
              onJumpToChapter={onJumpToChapter}
              t={t}
            />
          ))}
        </div>
      )}
    </div>
  )
}
