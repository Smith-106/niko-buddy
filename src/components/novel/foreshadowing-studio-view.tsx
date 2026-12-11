// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ForeshadowingStudioView — 独立全屏「伏笔脉络」交互工作台。
 *
 * 复用 `useForeshadowingStoreSync` / `createForeshadowingCrudActions` / `createForeshadowingCleanupActions`
 * 单写手持久化链路（零新真源），提供：
 * - 时间链条（章节推进地铁图，含历次推进节点与分卷滑窗）
 * - 剧情伏笔树（支持自由缩放节点画布与紧凑宣纸目录树双形态 + 按人物/卷段/主题聚类）
 * - 分组卡片清单（高密度排查与快速处理）
 * - 右侧详情检查器：一键记录本章推进、标记已回收、原位编辑、标记废弃、删除与点击章节跳正文
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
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
} from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { findChapterFileByNumber } from "@/lib/novel/chapter"
import { loadCharacterStates } from "@/lib/novel/character"
import { listEntityFiles } from "@/lib/novel/kernel"
import {
  ABANDONABLE_STATUSES,
  loadForeshadowingTracker,
  resolveForeshadowingWatermark,
  saveForeshadowingTracker,
  type CleanupIssue,
  type Foreshadowing,
  type ForeshadowingStore,
} from "@/lib/novel/memory"
import type { FileNode } from "@/types/wiki"
import {
  createEmptyFormDraft,
  foreshadowingToFormDraft,
  isForeshadowingAtCapacity,
  safeArray,
  type ForeshadowingFormDraft,
} from "./foreshadowing-helpers"
import { ForeshadowingEditorForm } from "./foreshadowing-widgets"
import {
  ForeshadowingAlerts,
  ForeshadowingCleanupSection,
  ForeshadowingLoadErrorState,
} from "./foreshadowing-panel-sections"
import {
  createForeshadowingCleanupActions,
  createForeshadowingCrudActions,
  useForeshadowingStoreSync,
  type ForeshadowingFormMode,
} from "./use-foreshadowing-panel-state"
import {
  buildForeshadowingChainModel,
  type ForeshadowingChainRow,
  type ForeshadowingChainSort,
  type ForeshadowingVisualStatusFilter,
} from "./foreshadowing-visual-model"
import { ForeshadowingTimelineChain } from "./foreshadowing-timeline-chain"
import { ForeshadowingPlotTree } from "./foreshadowing-plot-tree"

export type ForeshadowingStudioTab = "timeline" | "tree" | "list"

export interface ForeshadowingStudioViewProps {
  readonly loader?: (projectPath: string) => Promise<ForeshadowingStore>
  readonly saver?: (projectPath: string, store: ForeshadowingStore) => Promise<void>
  readonly graphLoader?: (projectPath: string) => Promise<{
    nodes: ReadonlyArray<{ label: string; type: string }>
  }>
}

function advanceForeshadowingAtChapter(
  items: readonly Foreshadowing[],
  targetId: string,
  chapter: number,
): Foreshadowing[] {
  return items.map((item) => {
    if (item.id !== targetId) return item
    const nextAdvanced = Array.from(
      new Set([...safeArray(item.advancedChapters), Math.max(item.plantedChapter, chapter)]),
    ).sort((a, b) => a - b)
    return {
      ...item,
      status: item.status === "planted" ? "advanced" : item.status,
      advancedChapters: nextAdvanced,
    }
  })
}

function StudioKpiBar({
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
    healthScore >= 80 ? "text-success-foreground" : healthScore >= 50 ? "text-warning-foreground" : "text-destructive"
  return (
    <div data-testid="foreshadowing-studio-kpis" className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.foreshadowingStudio.kpiTotal")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{total}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("novel.statusDashboard.visual.kpiDebt")}</span>
        <p className={`mt-0.5 text-lg font-semibold tabular-nums ${healthTone}`}>{healthScore}/100</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.foreshadowingStudio.kpiCritical")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-destructive">{critical}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.foreshadowingStudio.kpiWarning")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-warning-foreground">{warning}</p>
      </div>
      <div className="editorial-paper-sheet col-span-2 px-3 py-2.5 sm:col-span-1">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.foreshadowingStudio.kpiResolved")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-success-foreground">{resolved}</p>
      </div>
    </div>
  )
}

function StudioFilterBar({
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
        <div
          role="tablist"
          aria-label={t("visualStudio.foreshadowingStudio.viewSwitchAria")}
          className="flex flex-wrap items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-xs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "timeline"}
            data-testid="studio-tab-timeline"
            onClick={() => onTabChange("timeline")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors ${
              activeTab === "timeline" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Route className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.tabTimeline")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "tree"}
            data-testid="studio-tab-tree"
            onClick={() => onTabChange("tree")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors ${
              activeTab === "tree" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <GitFork className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.tabTree")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "list"}
            data-testid="studio-tab-list"
            onClick={() => onTabChange("list")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors ${
              activeTab === "list" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <LayoutList className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.tabList")}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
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
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                active
                  ? "border-primary/55 bg-primary/12 font-semibold text-primary"
                  : "border-border/75 bg-background/70 text-muted-foreground hover:text-foreground"
              }`}
            >
              <span>{t(`visualStudio.foreshadowingStudio.statusFilter.${tab.id}`)}</span>
              <span className="tabular-nums opacity-80">({tab.count})</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function StudioListPanel({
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
              selected ? "border-primary bg-primary/8" : "border-border/70 bg-background/75 hover:border-border"
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <span className="line-clamp-2 text-xs font-semibold text-foreground">{row.item.name}</span>
              <span className="shrink-0 rounded-full border border-border/75 bg-muted/50 px-2 py-0.5 text-[10px] text-muted-foreground">
                {t(`visualStudio.foreshadowingStudio.level.${row.debtLevel}`)}
              </span>
            </div>
            {row.item.description ? (
              <p className="line-clamp-2 text-[11px] leading-5 text-muted-foreground">{row.item.description}</p>
            ) : null}
            <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1 text-[10px] tabular-nums text-muted-foreground">
              <span>{t("visualStudio.foreshadowingStudio.milestoneKind.planted", { chapter: row.startChapter })}</span>
              {advances > 0 ? <span>· {t("visualStudio.foreshadowingStudio.advanceCountShort", { count: advances })}</span> : null}
              {row.item.status === "resolved" ? (
                <span className="text-success-foreground">
                  · {t("visualStudio.foreshadowingStudio.milestoneKind.resolved", { chapter: row.endChapter })}
                </span>
              ) : null}
              {row.inferredCharacters[0] ? (
                <span className="rounded bg-primary/10 px-1.5 py-0.2 text-primary">{row.inferredCharacters[0]}</span>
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

function StudioHeader({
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
        <p className="mt-0.5 text-xs text-muted-foreground">{t("visualStudio.foreshadowingStudio.subtitle")}</p>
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

function StudioInspectorDrawer({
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
        <p className="text-[11px] font-medium text-muted-foreground">
          {t("visualStudio.foreshadowingStudio.milestoneTrailTitle")}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {selectedRow.milestones.map((m, idx) =>
            m.kind === "overdue" ? (
              <span
                key={`overdue-${idx}`}
                className="rounded-full border border-destructive/50 bg-destructive/10 px-2.5 py-0.5 text-[11px] font-medium text-destructive"
              >
                {t("visualStudio.foreshadowingStudio.milestoneOverdueShort", { stale: m.staleSpan ?? 0 })}
              </span>
            ) : (
              <button
                key={`${m.kind}-${m.chapter}-${idx}`}
                type="button"
                data-testid={`inspector-jump-ch-${m.chapter}`}
                onClick={() => onJumpToChapter(m.chapter)}
                className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-background px-2.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary hover:text-primary"
              >
                <span>{t(`visualStudio.foreshadowingStudio.milestoneKind.${m.kind}`, { chapter: m.chapter })}</span>
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </button>
            ),
          )}
        </div>
      </div>

      {item.description ? (
        <div className="space-y-1">
          <p className="text-[11px] font-medium text-muted-foreground">{t("novel.foreshadowing.fieldDescription")}</p>
          <p className="text-xs leading-5 text-foreground">{item.description}</p>
        </div>
      ) : null}

      {item.notes ? (
        <div className="space-y-1">
          <p className="text-[11px] font-medium text-muted-foreground">{t("novel.foreshadowing.fieldNotes")}</p>
          <p className="text-xs leading-5 text-muted-foreground">{item.notes}</p>
        </div>
      ) : null}

      {selectedRow.inferredCharacters.length > 0 ? (
        <div className="space-y-1">
          <p className="text-[11px] font-medium text-muted-foreground">{t("novel.foreshadowing.fieldCharacters")}</p>
          <div className="flex flex-wrap gap-1">
            {selectedRow.inferredCharacters.map((ch) => (
              <span key={ch} className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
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

const ENTITY_INDEX_NAMES = new Set(["index", "_index", "overview", "schema", "log"])
const MAX_FLAT_ENTITY_READS = 64
const FLAT_ENTITY_CONCURRENCY = 8

function normalizeEntityStem(rawName: string): string | null {
  const trimmed = rawName.replace(/\.md$/i, "").trim()
  if (trimmed.length < 2) return null
  if (ENTITY_INDEX_NAMES.has(trimmed.toLowerCase())) return null
  return trimmed
}

function classifyEntityMarkdownPath(rawPath: string): { kind: "direct"; name: string } | { kind: "flat"; path: string } | null {
  const norm = normalizePath(rawPath)
  const subdirMatch = norm.match(/(?:^|\/)(?:wiki|qm)\/(?:entities\/)?(characters|organizations)\/([^/]+)\.md$/i)
  if (subdirMatch) {
    const name = normalizeEntityStem(subdirMatch[2] ?? "")
    return name ? { kind: "direct", name } : null
  }
  const flatMatch = norm.match(/(?:^|\/)(?:wiki|qm)\/entities\/([^/]+)\.md$/i)
  if (flatMatch) {
    const name = normalizeEntityStem(flatMatch[1] ?? "")
    return name ? { kind: "flat", path: rawPath } : null
  }
  return null
}

function collectEntityKeysFromTree(fileTree: readonly FileNode[] | undefined): {
  readonly directKey: string
  readonly flatKey: string
} {
  if (!Array.isArray(fileTree) || fileTree.length === 0) {
    return { directKey: "", flatKey: "" }
  }
  const directNames = new Set<string>()
  const flatPaths = new Set<string>()
  const walk = (nodes: readonly FileNode[]) => {
    for (const node of nodes) {
      if (node.is_dir) {
        if (Array.isArray(node.children)) walk(node.children)
        continue
      }
      if (!/\.md$/i.test(node.path)) continue
      const classified = classifyEntityMarkdownPath(node.path)
      if (!classified) continue
      if (classified.kind === "direct") directNames.add(classified.name)
      else flatPaths.add(classified.path)
    }
  }
  walk(fileTree)
  return {
    directKey: Array.from(directNames).sort().join("\0"),
    flatKey: Array.from(flatPaths).sort().join("\0"),
  }
}

function isCharacterOrOrgFrontmatter(frontmatter: Record<string, string | string[]> | null): boolean {
  if (!frontmatter) return false
  const matchesType = (val: string | string[] | undefined): boolean => {
    if (typeof val === "string") {
      const lower = val.trim().toLowerCase()
      return lower === "character" || lower === "organization"
    }
    if (Array.isArray(val)) {
      return val.some((item) => {
        const lower = item.trim().toLowerCase()
        return lower === "character" || lower === "organization"
      })
    }
    return false
  }
  return matchesType(frontmatter["type"]) || matchesType(frontmatter["entity_subtype"]) || matchesType(frontmatter["tags"])
}

async function readFlatEntityName(path: string, projectPath: string): Promise<string | null> {
  try {
    const content = await readFile(path)
    const { frontmatter } = parseFrontmatter(content)
    if (!isCharacterOrOrgFrontmatter(frontmatter)) return null
    const rawTitle = frontmatter?.["title"]
    if (typeof rawTitle === "string" && rawTitle.trim().length >= 2) {
      return rawTitle.trim()
    }
    const stem = normalizePath(path).split("/").pop() ?? ""
    return normalizeEntityStem(stem)
  } catch (err: unknown) {
    logger.warn("ForeshadowingStudio", "Failed to read flat entity frontmatter", {
      projectPath,
      path,
      error: toErrorMessage(err),
    })
    return null
  }
}

async function loadLightweightBookEntities(
  projectPath: string,
  directNames: readonly string[],
  initialFlatPaths: readonly string[],
): Promise<string[]> {
  const names = new Set<string>(directNames)
  const flatPaths = [...initialFlatPaths]

  try {
    const stateStore = await loadCharacterStates(projectPath)
    for (const c of stateStore.characters) {
      const trimmed = c.characterName.trim()
      if (trimmed.length >= 2) names.add(trimmed)
    }
  } catch (err: unknown) {
    logger.warn("ForeshadowingStudio", "Failed to load character states for book entities", {
      projectPath,
      error: toErrorMessage(err),
    })
  }

  if (directNames.length === 0 && flatPaths.length === 0) {
    try {
      const listed = await listEntityFiles(projectPath)
      for (const entry of listed) {
        const classified = classifyEntityMarkdownPath(entry.path)
        if (!classified) continue
        if (classified.kind === "direct") names.add(classified.name)
        else flatPaths.push(classified.path)
      }
    } catch (err: unknown) {
      logger.warn("ForeshadowingStudio", "Failed to list wiki entity files", {
        projectPath,
        error: toErrorMessage(err),
      })
    }
  }

  const boundedFlat = flatPaths.slice(0, MAX_FLAT_ENTITY_READS)
  for (let i = 0; i < boundedFlat.length; i += FLAT_ENTITY_CONCURRENCY) {
    const batch = boundedFlat.slice(i, i + FLAT_ENTITY_CONCURRENCY)
    const resolved = await Promise.all(batch.map((p) => readFlatEntityName(p, projectPath)))
    for (const name of resolved) {
      if (name) names.add(name)
    }
  }
  return Array.from(names)
}

function useKnownBookEntities(
  projectPath: string | null,
  fileTree: readonly FileNode[] | undefined,
  graphLoader?: (projectPath: string) => Promise<{ nodes: ReadonlyArray<{ label: string; type: string }> }>,
): string[] {
  const [knownEntities, setKnownEntities] = useState<string[]>([])
  const { directKey, flatKey } = useMemo(() => collectEntityKeysFromTree(fileTree), [fileTree])

  useEffect(() => {
    if (!projectPath) {
      setKnownEntities([])
      return
    }
    let cancelled = false
    const directNames = directKey ? directKey.split("\0") : []
    const flatPaths = flatKey ? flatKey.split("\0") : []
    const loadNames = graphLoader
      ? graphLoader(projectPath).then((g) =>
          Array.from(
            new Set(
              g.nodes
                .filter((n) => n.type === "character" || n.type === "organization")
                .map((n) => n.label.trim())
                .filter((n) => n.length >= 2),
            ),
          ),
        )
      : loadLightweightBookEntities(projectPath, directNames, flatPaths)

    void loadNames
      .then((names) => {
        if (!cancelled) setKnownEntities(names)
      })
      .catch((err: unknown) => {
        logger.warn("ForeshadowingStudio", "Failed to load book entities", {
          projectPath,
          error: toErrorMessage(err),
        })
        if (!cancelled) setKnownEntities([])
      })
    return () => {
      cancelled = true
    }
  }, [graphLoader, projectPath, directKey, flatKey])
  return knownEntities
}

function StudioWorkspaceMain({
  activeTab,
  chainModel,
  windowId,
  sortBy,
  selectedItemId,
  selectedRow,
  formMode,
  editingItem,
  formInitialDraft,
  allItems,
  watermark,
  saving,
  onWindowChange,
  onSortChange,
  onSelectItem,
  onJumpToChapter,
  onAdvanceAtWatermark,
  onResolve,
  onAbandon,
  onStartEdit,
  onDelete,
  onSubmitForm,
  onCancelForm,
  t,
}: {
  readonly activeTab: ForeshadowingStudioTab
  readonly chainModel: ReturnType<typeof buildForeshadowingChainModel>
  readonly windowId: string
  readonly sortBy: ForeshadowingChainSort
  readonly selectedItemId: string | null
  readonly selectedRow: ForeshadowingChainRow | null
  readonly formMode: ForeshadowingFormMode
  readonly editingItem: Foreshadowing | null
  readonly formInitialDraft: ForeshadowingFormDraft
  readonly allItems: readonly Foreshadowing[]
  readonly watermark: number
  readonly saving: boolean
  readonly onWindowChange: (id: string) => void
  readonly onSortChange: (sort: ForeshadowingChainSort) => void
  readonly onSelectItem: (id: string | null) => void
  readonly onJumpToChapter: (chapter: number) => void
  readonly onAdvanceAtWatermark: (id: string) => void
  readonly onResolve: (id: string) => void
  readonly onAbandon: (id: string) => void
  readonly onStartEdit: (item: Foreshadowing) => void
  readonly onDelete: (id: string) => void
  readonly onSubmitForm: (draft: ForeshadowingFormDraft) => Promise<boolean>
  readonly onCancelForm: () => void
  readonly t: TFunction
}) {
  return (
    <div className={`grid gap-4 ${selectedRow || formMode ? "xl:grid-cols-[minmax(0,1fr)_340px]" : "grid-cols-1"}`}>
      <section className="editorial-paper-sheet min-w-0 p-4">
        {activeTab === "timeline" ? (
          <ForeshadowingTimelineChain
            rows={chainModel.rows}
            viewStartChapter={chainModel.viewStartChapter}
            viewEndChapter={chainModel.viewEndChapter}
            watermark={chainModel.watermark}
            presets={chainModel.presets}
            activeWindowId={windowId}
            onWindowChange={onWindowChange}
            sortBy={sortBy}
            onSortChange={onSortChange}
            selectedItemId={selectedItemId}
            onSelectItem={onSelectItem}
            onJumpToChapter={onJumpToChapter}
            initialVisibleCount={24}
          />
        ) : activeTab === "tree" ? (
          <ForeshadowingPlotTree
            rows={chainModel.rows}
            maxChapter={chainModel.maxChapter}
            totalOpen={chainModel.counts.open}
            totalResolved={chainModel.counts.resolved}
            totalCritical={chainModel.counts.critical}
            defaultDisplayMode="canvas"
            selectedItemId={selectedItemId}
            onSelectItem={onSelectItem}
            onJumpToChapter={onJumpToChapter}
            tall
          />
        ) : (
          <StudioListPanel rows={chainModel.rows} selectedItemId={selectedItemId} onSelect={onSelectItem} t={t} />
        )}
      </section>

      {formMode ? (
        <div className="editorial-paper-sheet p-4">
          <ForeshadowingEditorForm
            mode={formMode.kind}
            initialDraft={formInitialDraft}
            resetKey={formMode.kind === "edit" ? `edit:${formMode.itemId}` : "create"}
            existingItems={allItems}
            editingId={formMode.kind === "edit" ? formMode.itemId : undefined}
            currentStatus={editingItem?.status}
            saving={saving}
            onSubmit={onSubmitForm}
            onCancel={onCancelForm}
          />
        </div>
      ) : selectedRow ? (
        <StudioInspectorDrawer
          selectedRow={selectedRow}
          watermark={watermark}
          saving={saving}
          onClose={() => onSelectItem(null)}
          onJumpToChapter={onJumpToChapter}
          onAdvanceAtWatermark={onAdvanceAtWatermark}
          onResolve={onResolve}
          onAbandon={onAbandon}
          onEdit={onStartEdit}
          onDelete={onDelete}
          t={t}
        />
      ) : null}
    </div>
  )
}

function useForeshadowingStudioModel(params: {
  readonly items: readonly Foreshadowing[]
  readonly knownEntities: readonly string[]
  readonly statusFilter: ForeshadowingVisualStatusFilter
  readonly windowId: string
  readonly characterFilter: string | null
  readonly searchQuery: string
  readonly sortBy: ForeshadowingChainSort
  readonly selectedItemId: string | null
  readonly t: TFunction
}) {
  const { items, knownEntities, statusFilter, windowId, characterFilter, searchQuery, sortBy, selectedItemId, t } = params
  const watermark = useMemo(() => resolveForeshadowingWatermark(items), [items])
  const stopWordsRaw = t("visualStudio.foreshadowingStudio.themeStopWords")
  const themeStopWords = useMemo(
    () => stopWordsRaw.split(/[,\s]+/).map((s) => s.trim()).filter((s) => s.length > 0),
    [stopWordsRaw],
  )
  const chainModel = useMemo(
    () =>
      buildForeshadowingChainModel({
        items, anchor: watermark, knownEntities, themeStopWords, statusFilter, windowId, characterFilter, searchQuery, sortBy,
      }),
    [characterFilter, items, knownEntities, searchQuery, sortBy, statusFilter, themeStopWords, watermark, windowId],
  )
  const debtReport = chainModel.debtReport
  const selectedRow = useMemo(
    () => chainModel.allRows.find((r) => r.item.id === selectedItemId) ?? null,
    [chainModel.allRows, selectedItemId],
  )
  const cleanupItemNames = useMemo(() => new Map(items.map((item) => [item.id, item.name])), [items])
  return { watermark, debtReport, chainModel, selectedRow, cleanupItemNames }
}

async function submitStudioForm(params: {
  readonly formMode: ForeshadowingFormMode
  readonly editingItem: Foreshadowing | null
  readonly draft: ForeshadowingFormDraft
  readonly crud: ReturnType<typeof createForeshadowingCrudActions>
  readonly setSaveError: (err: string | null) => void
  readonly setFormMode: (mode: ForeshadowingFormMode) => void
  readonly t: TFunction
}): Promise<boolean> {
  const { formMode, editingItem, draft, crud, setSaveError, setFormMode, t } = params
  if (formMode?.kind === "edit") {
    if (!editingItem) {
      setSaveError(t("novel.foreshadowing.validation.notFound"))
      setFormMode(null)
      return false
    }
    return crud.handleEditSubmit(formMode.itemId, draft)
  }
  if (formMode?.kind === "create") {
    return crud.handleCreateSubmit(draft)
  }
  return false
}

export function ForeshadowingStudioView({
  loader = loadForeshadowingTracker,
  saver = saveForeshadowingTracker,
  graphLoader,
}: ForeshadowingStudioViewProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const fileTree = useWikiStore((s) => s.fileTree)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const projectPath = project ? normalizePath(project.path) : null

  const [activeTab, setActiveTab] = useState<ForeshadowingStudioTab>("timeline")
  const [statusFilter, setStatusFilter] = useState<ForeshadowingVisualStatusFilter>("all")
  const [windowId, setWindowId] = useState("all")
  const [sortBy, setSortBy] = useState<ForeshadowingChainSort>("urgency")
  const [characterFilter, setCharacterFilter] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [formMode, setFormMode] = useState<ForeshadowingFormMode>(null)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [cleanupIssues, setCleanupIssues] = useState<CleanupIssue[]>([])
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null)

  const resetUi = useCallback(() => {
    setSelectedItemId(null); setFormMode(null); setCleanupOpen(false)
    setCleanupIssues([]); setCleanupNotice(null); setWindowId("all")
    setCharacterFilter(null); setSearchQuery("")
  }, [])

  const sync = useForeshadowingStoreSync({
    projectPath, dataVersion, loader, saver, bumpDataVersion, onResetUi: resetUi,
  })
  const knownEntities = useKnownBookEntities(projectPath, fileTree, graphLoader)
  const allItems = useMemo(() => [...safeArray(sync.store?.items)], [sync.store?.items])
  const { watermark, debtReport, chainModel, selectedRow, cleanupItemNames } = useForeshadowingStudioModel({
    items: allItems, knownEntities, statusFilter, windowId, characterFilter, searchQuery, sortBy, selectedItemId, t,
  })

  const cleanup = createForeshadowingCleanupActions({
    allItems, cleanupIssues, t, persistItems: sync.persistItems, setCleanupOpen, setCleanupIssues, setCleanupNotice,
  })
  const crud = createForeshadowingCrudActions({
    allItems, atCapacity: isForeshadowingAtCapacity(allItems), saving: sync.saving, loadError: sync.loadError,
    hasStore: Boolean(sync.store), formMode, t, persistItems: sync.persistItems, setSaveError: sync.setSaveError,
    setCapacityBlocked: sync.setCapacityBlocked, setFormMode,
  })

  const handleJumpToChapter = useCallback(async (chapterNumber: number) => {
    if (!projectPath) return
    const path = await findChapterFileByNumber(projectPath, chapterNumber)
    if (path && sync.mountedRef.current && sync.activeProjectPathRef.current === projectPath) {
      setSelectedFile(path)
      setActiveView("wiki")
    }
  }, [projectPath, setActiveView, setSelectedFile, sync.activeProjectPathRef, sync.mountedRef])

  const handleAdvanceAtWatermark = useCallback(async (id: string) => {
    await sync.persistItems(advanceForeshadowingAtChapter(allItems, id, watermark))
  }, [allItems, sync, watermark])

  const editingItem = formMode?.kind === "edit" ? allItems.find((item) => item.id === formMode.itemId) ?? null : null
  const formInitialDraft = editingItem ? foreshadowingToFormDraft(editingItem) : createEmptyFormDraft(watermark)
  const atCapacity = isForeshadowingAtCapacity(allItems)
  const cleanupNoiseCount = cleanupIssues.filter((i) => i.kind === "noise").length
  const cleanupStaleCount = cleanupIssues.filter((i) => i.kind === "stale").length

  if (!projectPath) {
    return (
      <div data-testid="foreshadowing-studio-no-project" className="flex h-full flex-col gap-3 p-6">
        <h1 className="text-lg font-semibold text-foreground">{t("visualStudio.foreshadowingStudio.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("novel.statusDashboard.noProject")}</p>
      </div>
    )
  }

  return (
    <div data-testid="foreshadowing-studio-view" className="subtle-scroll flex h-full flex-col gap-4 overflow-y-auto p-4 sm:p-6">
      <StudioHeader
        disabled={sync.loading || sync.saving || Boolean(sync.loadError) || !sync.store}
        onCleanup={cleanup.handleRunCleanupScan}
        onAdd={crud.handleClickAdd}
        t={t}
      />
      <ForeshadowingAlerts
        atCapacity={atCapacity}
        itemCount={allItems.length}
        capacityBlocked={sync.capacityBlocked}
        saveError={sync.saveError}
        t={t}
      />
      {sync.loading ? (
        <div role="status" className="text-sm text-muted-foreground">{t("novel.statusDashboard.loading")}</div>
      ) : sync.loadError || !sync.store ? (
        <ForeshadowingLoadErrorState loadError={sync.loadError} t={t} onRetry={sync.retryLoad} />
      ) : (
        <>
          <StudioKpiBar
            total={chainModel.counts.total} healthScore={debtReport.debtScore}
            critical={debtReport.criticalCount} warning={debtReport.warningCount}
            resolved={chainModel.counts.resolved} t={t}
          />
          {cleanupOpen ? (
            <ForeshadowingCleanupSection
              cleanupIssues={cleanupIssues}
              cleanupNoiseCount={cleanupNoiseCount}
              cleanupStaleCount={cleanupStaleCount}
              cleanupNotice={cleanupNotice}
              cleanupItemNames={cleanupItemNames}
              saving={sync.saving}
              t={t}
              onClose={() => setCleanupOpen(false)}
              onApplyIssue={cleanup.handleApplyCleanupIssue}
              onBulkCleanup={cleanup.handleBulkCleanup}
            />
          ) : null}
          <StudioFilterBar
            activeTab={activeTab} onTabChange={setActiveTab} statusFilter={statusFilter}
            onStatusFilterChange={setStatusFilter} searchQuery={searchQuery} onSearchChange={setSearchQuery}
            characterFilter={characterFilter} onCharacterChange={setCharacterFilter}
            availableCharacters={chainModel.availableCharacters} counts={chainModel.counts} t={t}
          />
          <StudioWorkspaceMain
            activeTab={activeTab} chainModel={chainModel} windowId={windowId} sortBy={sortBy}
            selectedItemId={selectedItemId} selectedRow={selectedRow} formMode={formMode}
            editingItem={editingItem} formInitialDraft={formInitialDraft} allItems={allItems}
            watermark={watermark} saving={sync.saving} onWindowChange={setWindowId} onSortChange={setSortBy}
            onSelectItem={setSelectedItemId} onJumpToChapter={(ch) => void handleJumpToChapter(ch)}
            onAdvanceAtWatermark={(id) => void handleAdvanceAtWatermark(id)}
            onResolve={(id) => void crud.handleResolveItem(id)}
            onAbandon={(id) => void crud.handleAbandonItem(id)}
            onStartEdit={(item) => setFormMode({ kind: "edit", itemId: item.id })}
            onDelete={(id) => { void crud.handleDeleteItem(id); setSelectedItemId(null) }}
            onSubmitForm={(draft) =>
              submitStudioForm({
                formMode, editingItem, draft, crud, setSaveError: sync.setSaveError, setFormMode, t,
              })
            }
            onCancelForm={crud.handleCancelForm} t={t}
          />
        </>
      )}
    </div>
  )
}
