import type { TFunction } from "i18next"
import { CircleAlert, Lightbulb, Plus, RotateCcw, Sparkles, X } from "lucide-react"
import { cleanupIssueKey } from "@/lib/novel/memory"
import type { CleanupIssue, Foreshadowing } from "@/lib/novel/memory"
import {
  FORESHADOWING_MAX_ITEMS,
  groupForeshadowingsByChapter,
  type ForeshadowingBuckets,
  type ForeshadowingFilterBucket,
  type ForeshadowingFormDraft,
} from "./foreshadowing-helpers"
import {
  ForeshadowingFilterBar,
  ForeshadowingGanttChart,
  ForeshadowingStatusSection,
} from "./foreshadowing-widgets"

export interface ForeshadowingSectionMeta {
  bucket: Exclude<ForeshadowingFilterBucket, "all">
  titleKey: string
  headingClassName: string
  chapterLabelKey: string
  openChapterKey: string
  getChapter: (item: Foreshadowing) => number | undefined
  sectionTestId?: string
}

interface ForeshadowingPanelHeaderProps {
  hasUnresolved: boolean
  disabled: boolean
  atCapacity: boolean
  rangeFrom: string
  rangeTo: string
  rangeFromLabel: string
  rangeToLabel: string
  t: TFunction
  onRunCleanupScan: () => void
  onClickAdd: () => void
  onChangeRangeFrom: (value: string) => void
  onChangeRangeTo: (value: string) => void
}

/** 渲染伏笔面板顶栏（标题、清理/新增按钮与章节区间筛选）。 */
export function ForeshadowingPanelHeader({
  hasUnresolved,
  disabled,
  atCapacity,
  rangeFrom,
  rangeTo,
  rangeFromLabel,
  rangeToLabel,
  t,
  onRunCleanupScan,
  onClickAdd,
  onChangeRangeFrom,
  onChangeRangeTo,
}: ForeshadowingPanelHeaderProps) {
  return (
    <div className="border-b px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Lightbulb
            className={`h-4 w-4 shrink-0 ${
              hasUnresolved ? "text-warning fill-warning/30" : "text-muted-foreground"
            }`}
            aria-hidden="true"
          />
          <h2 className="truncate text-sm font-semibold">{t("novel.foreshadowing.title")}</h2>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={disabled}
            aria-label={t("novel.foreshadowing.cleanup.scan")}
            data-testid="foreshadowing-cleanup-btn"
            onClick={onRunCleanupScan}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted/40 disabled:opacity-50"
          >
            <Sparkles className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.foreshadowing.cleanup.scan")}</span>
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-disabled={atCapacity}
            aria-label={t("novel.foreshadowing.add")}
            data-testid="foreshadowing-add-btn"
            onClick={onClickAdd}
            className={`inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted/40 disabled:opacity-50 ${
              atCapacity ? "cursor-not-allowed opacity-50" : ""
            }`}
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.foreshadowing.add")}</span>
          </button>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        <span>{rangeFromLabel}</span>
        <input
          type="number"
          value={rangeFrom}
          onChange={(e) => onChangeRangeFrom(e.target.value)}
          placeholder="1"
          aria-label={rangeFromLabel}
          className="w-14 rounded border bg-background px-1 py-0.5"
        />
        <span>{rangeToLabel}</span>
        <input
          type="number"
          value={rangeTo}
          onChange={(e) => onChangeRangeTo(e.target.value)}
          placeholder="∞"
          aria-label={rangeToLabel}
          className="w-14 rounded border bg-background px-1 py-0.5"
        />
      </div>
    </div>
  )
}

/** 渲染加载失败或数据缺失空态与重试按钮。 */
export function ForeshadowingLoadErrorState({
  loadError,
  t,
  onRetry,
}: {
  loadError: string | null
  t: TFunction
  onRetry: () => void
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-8 text-center text-sm text-muted-foreground">
      <Lightbulb className="h-8 w-8 shrink-0 text-warning/40" aria-hidden="true" />
      <p>{t("novel.foreshadowing.noData")}</p>
      {loadError ? (
        <p className="flex items-center gap-1 text-xs text-destructive" data-testid="foreshadowing-load-error">
          <CircleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("novel.foreshadowing.loadFailed", { error: loadError })}</span>
        </p>
      ) : null}
      {loadError ? (
        <button
          type="button"
          aria-label={t("novel.foreshadowing.retry")}
          data-testid="foreshadowing-retry-btn"
          onClick={onRetry}
          className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs hover:bg-muted/40"
        >
          <RotateCcw className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.foreshadowing.retry")}</span>
        </button>
      ) : null}
    </div>
  )
}

/** 渲染容量上限与保存错误告警条。 */
export function ForeshadowingAlerts({
  atCapacity,
  itemCount,
  capacityBlocked,
  saveError,
  t,
}: {
  atCapacity: boolean
  itemCount: number
  capacityBlocked: boolean
  saveError: string | null
  t: TFunction
}) {
  return (
    <>
      {atCapacity ? (
        <div
          role="alert"
          data-testid="foreshadowing-capacity-limit"
          className="rounded-md border border-warning/50 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          {t("novel.foreshadowing.capacityLimitReached", {
            count: itemCount,
            max: FORESHADOWING_MAX_ITEMS,
          })}
        </div>
      ) : null}
      {capacityBlocked ? (
        <p
          role="alert"
          data-testid="foreshadowing-capacity-error"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          {t("novel.foreshadowing.validation.capacityExceeded")}
        </p>
      ) : null}
      {saveError ? (
        <p
          role="alert"
          data-testid="foreshadowing-save-error"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          {t("novel.foreshadowing.saveFailed", { error: saveError })}
        </p>
      ) : null}
    </>
  )
}

interface ForeshadowingCleanupSectionProps {
  cleanupIssues: CleanupIssue[]
  cleanupNoiseCount: number
  cleanupStaleCount: number
  cleanupNotice: string | null
  cleanupItemNames: Map<string, string>
  saving: boolean
  t: TFunction
  onBulkCleanup: () => void
  onClose: () => void
  onApplyIssue: (issue: CleanupIssue) => void
}

/** 渲染伏笔规则清理扫描结果面板。 */
export function ForeshadowingCleanupSection({
  cleanupIssues,
  cleanupNoiseCount,
  cleanupStaleCount,
  cleanupNotice,
  cleanupItemNames,
  saving,
  t,
  onBulkCleanup,
  onClose,
  onApplyIssue,
}: ForeshadowingCleanupSectionProps) {
  return (
    <section
      aria-label={t("novel.foreshadowing.cleanup.title")}
      data-testid="foreshadowing-cleanup-panel"
      className="space-y-2 rounded-md border border-border bg-card/60 p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium text-foreground">{t("novel.foreshadowing.cleanup.title")}</div>
          <div className="text-[0.6875rem] text-muted-foreground">
            {t("novel.foreshadowing.cleanup.summary", {
              total: cleanupIssues.length,
              noise: cleanupNoiseCount,
              stale: cleanupStaleCount,
            })}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {cleanupIssues.length > 0 ? (
            <button
              type="button"
              disabled={saving}
              aria-label={t("novel.foreshadowing.cleanup.bulkAction")}
              data-testid="foreshadowing-cleanup-bulk-btn"
              onClick={onBulkCleanup}
              className="rounded border border-primary/40 bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary hover:bg-primary/20 disabled:opacity-50"
            >
              {t("novel.foreshadowing.cleanup.bulkAction")}
            </button>
          ) : null}
          <button
            type="button"
            aria-label={t("novel.foreshadowing.cleanup.close")}
            data-testid="foreshadowing-cleanup-close"
            onClick={onClose}
            className="rounded p-0.5 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {cleanupNotice ? (
        <p
          role="status"
          data-testid="foreshadowing-cleanup-notice"
          className="rounded border border-primary/30 bg-primary/5 px-2 py-1 text-[0.6875rem] text-foreground"
        >
          {cleanupNotice}
        </p>
      ) : null}

      {cleanupIssues.length === 0 ? (
        cleanupNotice ? null : (
          <p data-testid="foreshadowing-cleanup-empty" className="text-[0.6875rem] text-muted-foreground">
            {t("novel.foreshadowing.cleanup.empty")}
          </p>
        )
      ) : (
        <ul className="space-y-1.5">
          {cleanupIssues.map((issue) => {
            const key = cleanupIssueKey(issue)
            const isNoise = issue.kind === "noise"
            const targetName = issue.ids.map((id) => cleanupItemNames.get(id) ?? id).join(", ")
            const actionLabel = isNoise
              ? t("novel.foreshadowing.cleanup.applyDelete")
              : t("novel.foreshadowing.cleanup.applyAbandon")
            return (
              <li
                key={key}
                data-testid={`foreshadowing-cleanup-issue-${key}`}
                className="flex items-start justify-between gap-2 rounded border border-border/70 bg-background/80 p-2"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[0.625rem] font-medium text-foreground">
                      {isNoise
                        ? t("novel.foreshadowing.cleanup.kindNoise")
                        : t("novel.foreshadowing.cleanup.kindStale")}
                    </span>
                    <span className="truncate font-medium text-foreground">{targetName}</span>
                  </div>
                  <p className="text-[0.6875rem] text-muted-foreground">{issue.reason}</p>
                </div>
                <button
                  type="button"
                  disabled={saving}
                  aria-label={actionLabel}
                  data-testid={`foreshadowing-cleanup-apply-${key}`}
                  onClick={() => onApplyIssue(issue)}
                  className="shrink-0 rounded border border-border bg-background px-2 py-0.5 text-[0.6875rem] hover:bg-muted/40 disabled:opacity-50"
                >
                  {actionLabel}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

interface ForeshadowingContentBodyProps {
  allItems: Foreshadowing[]
  visibleBuckets: ForeshadowingBuckets
  filteredItems: Foreshadowing[]
  filterBucket: ForeshadowingFilterBucket
  sectionMeta: readonly ForeshadowingSectionMeta[]
  saving: boolean
  editingItemId: string | null
  t: TFunction
  onSelectFilter: (bucket: ForeshadowingFilterBucket) => void
  onOpenChapter: (chapter: number) => void
  onStartEdit: (item: Foreshadowing) => void
  onCancelEdit: () => void
  onSubmitEdit: (id: string, draft: ForeshadowingFormDraft) => Promise<boolean>
  onResolve: (id: string) => Promise<void>
  onAbandon: (id: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
}

/** 渲染伏笔统计摘要、状态筛选栏、甘特图与按状态分组的伏笔列表。 */
export function ForeshadowingContentBody({
  allItems,
  visibleBuckets,
  filteredItems,
  filterBucket,
  sectionMeta,
  saving,
  editingItemId,
  t,
  onSelectFilter,
  onOpenChapter,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onResolve,
  onAbandon,
  onDelete,
}: ForeshadowingContentBodyProps) {
  if (allItems.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-6 text-center text-sm text-muted-foreground">
        <Lightbulb className="h-8 w-8 shrink-0 text-warning/40" aria-hidden="true" />
        <p>{t("novel.foreshadowing.noData")}</p>
        <p className="text-xs italic">{t("novel.foreshadowing.noDataHint")}</p>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="text-xs text-muted-foreground">
        {t("novel.foreshadowing.summary", {
          total: allItems.length,
          unresolved: visibleBuckets.unresolved.length,
          resolved: visibleBuckets.resolved.length,
        })}
      </div>

      <ForeshadowingFilterBar
        activeFilter={filterBucket}
        buckets={visibleBuckets}
        onSelectFilter={onSelectFilter}
      />

      {filteredItems.length === 0 ? (
        <p
          className="rounded-md border border-dashed px-2.5 py-3 text-center text-xs text-muted-foreground"
          data-testid="foreshadowing-filtered-empty"
        >
          {t("novel.foreshadowing.filteredEmpty")}
        </p>
      ) : (
        <>
          <ForeshadowingGanttChart items={filteredItems} />
          {sectionMeta.map((section) => {
            const items = visibleBuckets[section.bucket]
            const visible = filterBucket === "all" || filterBucket === section.bucket
            if (!visible || items.length === 0) return null
            const groups = groupForeshadowingsByChapter(items, section.getChapter)
            return (
              <ForeshadowingStatusSection
                key={section.bucket}
                title={t(section.titleKey)}
                headingClassName={section.headingClassName}
                count={items.length}
                groups={Array.isArray(groups) ? groups : undefined}
                chapterLabelKey={section.chapterLabelKey}
                openChapterKey={section.openChapterKey}
                sectionTestId={section.sectionTestId}
                saving={saving}
                editingItemId={editingItemId}
                existingItems={allItems}
                onOpenChapter={onOpenChapter}
                onStartEdit={onStartEdit}
                onCancelEdit={onCancelEdit}
                onSubmitEdit={onSubmitEdit}
                onResolve={onResolve}
                onAbandon={onAbandon}
                onDelete={onDelete}
              />
            )
          })}
        </>
      )}
    </div>
  )
}
