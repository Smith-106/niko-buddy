import { memo, useCallback, useMemo } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { WikiReader } from "@/components/editor/wiki-reader"
import { useWikiStore } from "@/stores/wiki-store"
import type { CognitionState } from "@/lib/novel/character"
import { formatMeasurementFingerprintSummary } from "@/lib/novel/pipeline"
import type { ContinuityOverrideReasonCode, GenerationHistoryEntry, NovelReviewResult, SixReviewDimensionKey } from "@/lib/novel/review"
import type { DashboardIssueState } from "@/lib/dashboard-issue-actions"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"
import { NovelReviewResultsSection } from "./review-action-panels"
import type { ReviewStoreState, ReviewWikiState, DimensionMeterRow, ReviewSeverityFilter } from "./review-view-helpers"

import { AlertTriangle, CheckCircle2, ChevronDown, Copy, Trash2 } from "lucide-react"
import { BreakerStatusBadge, NovelReviewEntryCard, ReviewCard } from "./review-cards"
import { Button } from "@/components/ui/button"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { MeterBar } from "@/components/ui/status-visuals"
import { Pagination } from "@/components/ui/pagination"
import { ReviewJobStatusStrip } from "@/components/novel/review-job-status-strip"

export const ReviewViewHeader = memo(function ReviewViewHeader(props: {
  novelMode: boolean
  isReviewing: boolean
  breakerStatus: { status: "tripped" | "armed" | "open"; reason: string } | null
  title?: string
  headerCount: number
  allReviewResults: NovelReviewResult[]
  hasTargetFile: boolean
  reviewButtonLabel: string
  resolvedCount: number
  alertMessage: string | null
  onExportEvidence: () => void
  onNovelReview: () => void
  onClearResolved: () => void
  onDismissAlert: () => void
}) {
  const { t } = useTranslation()

  return (
    <>
      {props.novelMode && (
        <div className="border-b px-4 py-2">
          <div className="flex items-center gap-2">
            <ReviewJobStatusStrip refreshKey={props.isReviewing ? "running" : "idle"} />
            <BreakerStatusBadge status={props.breakerStatus} />
          </div>
        </div>
      )}
      <div className="flex items-center justify-between border-b px-4 py-3">
        <h2 className="text-sm font-semibold">
          {props.title || t(props.novelMode ? "novel.review.title" : "review.title")}
          {props.headerCount > 0 && (
            <span className="ml-2 rounded-full bg-primary px-2 py-0.5 text-xs text-primary-foreground">
              {props.headerCount}
            </span>
          )}
        </h2>
        {props.novelMode && (
          <div className="ml-auto flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              data-testid="export-evidence-chain"
              title={t("review.copyEvidenceTitle")}
              disabled={props.allReviewResults.length === 0}
              onClick={props.onExportEvidence}
            >
              <Copy className="mr-1 h-3 w-3" />
              {t("review.copyEvidence")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={props.onNovelReview}
              disabled={props.isReviewing || !props.hasTargetFile}
            >
              {props.reviewButtonLabel}
            </Button>
          </div>
        )}
        {props.resolvedCount > 0 && (
          <Button variant="ghost" size="sm" onClick={props.onClearResolved} className="text-xs">
            <Trash2 className="mr-1 h-3 w-3" />
            {t(props.novelMode ? "novel.review.clearResolved" : "review.clearResolved")}
          </Button>
        )}
      </div>

      {props.alertMessage && (
        <div role="alert" className="border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-xs text-destructive">
          {t("review.rewriteAlertPrefix")}: {props.alertMessage}
          <button
            type="button"
            className="ml-2 underline-offset-2 hover:underline"
            onClick={props.onDismissAlert}
          >
            {t("common.dismiss")}
          </button>
        </div>
      )}
    </>
  )
})

const ReviewThinkingStreamBox = memo(function ReviewThinkingStreamBox({
  dimensionKey,
  explicitContent,
  title,
}: {
  dimensionKey?: SixReviewDimensionKey
  explicitContent?: string
  title: string
}) {
  // 仅订阅当前维度（或单维）的流式思考字符串，彻底隔离其他维度推流与父组件重渲染
  const subscribedContent = useWikiStore((s) =>
    explicitContent !== undefined
      ? undefined
      : (dimensionKey ? s.reviewRun?.dimensionThinking?.[dimensionKey] : s.reviewRun?.thinking),
  )
  const content = explicitContent ?? subscribedContent
  if (!content) return null
  return (
    <div className="m-3 rounded-md border bg-muted/40 p-3 text-xs">
      <div className="mb-2 font-medium text-foreground">{title}</div>
      <div className="max-h-52 overflow-auto">
        <WikiReader body={content} />
      </div>
    </div>
  )
})

export const ReviewTopStatusBlocks = memo(function ReviewTopStatusBlocks(props: {
  reviewActionError: string | null
  reviewError?: string
  dimensionKey?: SixReviewDimensionKey
  selectedDimensionResult?: NonNullable<NonNullable<ReviewWikiState["reviewRun"]>["dimensionResults"]>[SixReviewDimensionKey]
  measurementFingerprint?: NonNullable<ReviewWikiState["reviewRun"]>["measurementFingerprint"]
  dimensionMeters: DimensionMeterRow[]
  isReviewing: boolean
  reviewThinkingContent?: string
  reviewThinkingTitle: string
}) {
  const { t } = useTranslation()
  const isTrackB = props.dimensionKey === "thrill" || props.dimensionKey === "pacing" || props.dimensionKey === "pull"

  return (
    <>
      {props.reviewActionError && (
        <div
          role="alert"
          data-testid="review-action-error"
          className="m-3 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{props.reviewActionError}</span>
        </div>
      )}
      {props.reviewError && (
        <div
          role="alert"
          className="m-3 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{props.reviewError}</span>
        </div>
      )}
      {props.dimensionKey && props.selectedDimensionResult && (
        <div className="m-3 rounded-md border bg-muted/30 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {t("review.dimensionScore", {
                label: t(`reviewCenter.dimension.${props.dimensionKey}`),
                score: props.selectedDimensionResult.score,
              })}
            </span>
            <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              {props.selectedDimensionResult.status}
            </span>
            <span
              className={`rounded px-2 py-0.5 text-xs ${
                isTrackB
                  ? "border border-kind-violet/40 text-kind-violet dark:text-kind-violet"
                  : "border border-success/40 text-success-foreground"
              }`}
            >
              {isTrackB ? t("reviewCenter.trackBDimBadge") : t("reviewCenter.trackADimBadge")}
            </span>
            {isTrackB && (
              <span className="text-xs text-muted-foreground">{t("reviewCenter.notProductGate")}</span>
            )}
          </div>
          {props.measurementFingerprint && (
            <p
              className="mt-1 font-mono text-xs leading-4 text-muted-foreground break-all"
              title={t("reviewCenter.measurementFingerprintHint")}
              data-testid="measurement-fingerprint-summary"
            >
              {formatMeasurementFingerprintSummary(props.measurementFingerprint)}
            </p>
          )}
          <p className="mt-1 text-xs text-muted-foreground">{t("reviewCenter.perDimOnly")}</p>
          {props.selectedDimensionResult.summary && (
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{props.selectedDimensionResult.summary}</p>
          )}
        </div>
      )}
      {props.dimensionMeters.length > 0 && (
        <div className="mx-3 mt-3 flex flex-col gap-1" data-testid="review-dimension-strip">
          {props.dimensionMeters.map((row) => (
            <MeterBar key={row.key} label={t(`reviewCenter.dimension.${row.key}`)} value={row.score} max={10} />
          ))}
        </div>
      )}
      {props.isReviewing && (
        <ReviewThinkingStreamBox
          dimensionKey={props.dimensionKey}
          explicitContent={props.reviewThinkingContent}
          title={props.reviewThinkingTitle}
        />
      )}
    </>
  )
})

export const ReviewEmptyState = memo(function ReviewEmptyState(props: {
  novelMode: boolean
  emptyMessage?: string
  onContinueWriting: () => void
}) {
  const { t } = useTranslation()

  return (
    <EditorialEmptyState
      className="flex-1"
      surface="plain"
      icon={<CheckCircle2 className="h-5 w-5 text-success-foreground" />}
      title={props.emptyMessage || t(props.novelMode ? "novel.review.allClear" : "review.allClear")}
      description={t(props.novelMode ? "novel.review.allClearHint" : "review.allClearHint")}
      primaryAction={{
        label: t("review.continueWriting"),
        onClick: props.onContinueWriting,
        testId: "review-empty-continue",
      }}
    />
  )
})

export const ReviewItemsQueueSection = memo(function ReviewItemsQueueSection(props: {
  novelMode: boolean
  pending: ReviewStoreState["items"]
  resolved: ReviewStoreState["items"]
  pendingNovelEntries: ReviewStoreState["novelReviewEntries"]
  lastBatchIds: string[] | null
  onOpenChapter: (chapterNumber: number) => void
  onDismissNovelEntry: (entryId: string) => void
  onBatchAccept: () => void
  onBatchUndo: () => void
  onResolve: (id: string, action: string) => void
  onDismissItem: (id: string) => void
}) {
  const { t } = useTranslation()

  return (
    <>
      {props.pendingNovelEntries.length > 0 && (
        <div className="space-y-2" data-testid="novel-review-entries-section">
          <h3 className="text-xs font-semibold text-muted-foreground">
            {t("novel.review.preSaveEntriesTitle")}
          </h3>
          {props.pendingNovelEntries.map((entry) => (
            <NovelReviewEntryCard
              key={entry.id}
              entry={entry}
              onOpenChapter={props.onOpenChapter}
              onDismiss={props.onDismissNovelEntry}
            />
          ))}
        </div>
      )}
      {(props.pending.length > 0 || props.lastBatchIds) && (
        <div className="flex items-center gap-2" data-testid="review-batch-bar">
          {props.pending.length > 0 && (
            <Button size="sm" variant="outline" data-testid="review-batch-accept" onClick={props.onBatchAccept}>
              {t("review.batchAccept", { count: props.pending.length })}
            </Button>
          )}
          {props.lastBatchIds && (
            <Button size="sm" variant="ghost" data-testid="review-batch-undo" onClick={props.onBatchUndo}>
              {t("review.batchUndo")}
            </Button>
          )}
        </div>
      )}
      {props.pending.length > 0 && (
        <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
          {props.pending.map((item) => (
            <ReviewCard
              key={item.id}
              item={item}
              onResolve={props.onResolve}
              onDismiss={props.onDismissItem}
            />
          ))}
        </div>
      )}
      {props.resolved.length > 0 && props.pending.length > 0 && (
        <div className="my-2 text-center text-xs text-muted-foreground">
          — {t(props.novelMode ? "novel.review.resolvedSeparator" : "review.resolvedSeparator")} —
        </div>
      )}
      {props.resolved.length > 0 && (
        <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
          {props.resolved.map((item) => (
            <ReviewCard
              key={item.id}
              item={item}
              onResolve={props.onResolve}
              onDismiss={props.onDismissItem}
            />
          ))}
        </div>
      )}
    </>
  )
})

const ReviewHistoryEntryCard = memo(function ReviewHistoryEntryCard(props: {
  entry: GenerationHistoryEntry
  expanded: boolean
  entryResultsPage: number
  pageSize: number
  onToggleExpand: (entryId: string, expanded: boolean) => void
  onDelete: (entry: GenerationHistoryEntry) => void
  onPrevResultsPage: () => void
  onNextResultsPage: (pageCount: number) => void
}) {
  const { t } = useTranslation()
  const { entry, expanded, entryResultsPage, pageSize, onToggleExpand, onDelete, onPrevResultsPage, onNextResultsPage } = props
  const entryResults = entry.results as NovelReviewResult[]
  const { errors, warnings, entryPageCount } = useMemo(() => {
    let errCount = 0
    let warnCount = 0
    for (const result of entryResults) {
      if (result.severity === "error") errCount += 1
      else if (result.severity === "warning") warnCount += 1
    }
    return {
      errors: errCount,
      warnings: warnCount,
      entryPageCount: Math.max(1, Math.ceil(entryResults.length / pageSize)),
    }
  }, [entryResults, pageSize])

  return (
    <div className="rounded-md border p-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="min-w-0 flex-1 text-left font-medium hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onToggleExpand(entry.id, expanded)}
          aria-expanded={expanded}
          aria-controls={`review-history-${entry.id}`}
        >
          <span className="block truncate">{entry.title}</span>
          <span className="text-muted-foreground">
            {entry.createdAt.slice(0, 10)} · {t("novel.review.historySummary", { errors, warnings })}
          </span>
        </button>
        <button
          type="button"
          onClick={() => onDelete(entry)}
          className="shrink-0 text-xs text-muted-foreground hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t("novel.history.delete")}
        >
          {t("novel.history.delete")}
        </button>
      </div>
      <div id={`review-history-${entry.id}`} className="collapsible-panel" data-open={expanded}>
        <div>
          <div className="mt-2 space-y-1 border-t pt-2">
            {entryResults.length === 0 ? (
              <p className="text-muted-foreground">{t("novel.history.emptyResult")}</p>
            ) : (
              entryResults
                .slice(entryResultsPage * pageSize, (entryResultsPage + 1) * pageSize)
                .map((result, index) => (
                  <div key={`${entry.id}-${result.type}-${index}`} className="rounded bg-muted/50 p-2">
                    <div className="font-medium">
                      {i18n.exists(`review.results.dimension.${result.type}`)
                        ? i18n.t(`review.results.dimension.${result.type}`)
                        : result.type}
                    </div>
                    <div className="text-muted-foreground">{result.message}</div>
                    {result.suggestion && <div className="mt-1 text-success-foreground">{result.suggestion}</div>}
                  </div>
                ))
            )}
            <Pagination
              page={entryResultsPage + 1}
              pageCount={entryPageCount}
              total={entryResults.length}
              onPrev={onPrevResultsPage}
              onNext={() => onNextResultsPage(entryPageCount)}
            />
          </div>
        </div>
      </div>
    </div>
  )
})

export const ReviewHistorySection = memo(function ReviewHistorySection(props: {
  reviewHistory: GenerationHistoryEntry[]
  expandedHistoryId: string | null
  reviewHistoryPage: number
  reviewEntryResultsPage: number
  pageSize: number
  onToggleExpand: (entryId: string, expanded: boolean) => void
  onDeleteEntry: (entry: GenerationHistoryEntry) => void
  onHistoryPageChange: (updater: (prev: number) => number) => void
  onEntryResultsPageChange: (updater: (prev: number) => number) => void
}) {
  const { t } = useTranslation()
  const {
    reviewHistory,
    reviewHistoryPage,
    pageSize,
    onToggleExpand,
    onDeleteEntry,
    onHistoryPageChange,
    onEntryResultsPageChange,
  } = props
  const totalPages = Math.max(1, Math.ceil(reviewHistory.length / pageSize))
  const handlePrevResultsPage = useCallback(
    () => onEntryResultsPageChange((p) => Math.max(0, p - 1)),
    [onEntryResultsPageChange],
  )
  const handleNextResultsPage = useCallback(
    (pc: number) => onEntryResultsPageChange((p) => Math.min(pc - 1, p + 1)),
    [onEntryResultsPageChange],
  )
  const handlePrevHistoryPage = useCallback(
    () => onHistoryPageChange((p) => Math.max(0, p - 1)),
    [onHistoryPageChange],
  )
  const handleNextHistoryPage = useCallback(
    () => onHistoryPageChange((p) => Math.min(totalPages - 1, p + 1)),
    [onHistoryPageChange, totalPages],
  )

  return (
    <div className="mt-4 space-y-2">
      <h3 className="text-xs font-semibold text-muted-foreground">
        {t("novel.review.historyTitle")}
      </h3>
      {reviewHistory
        .slice(reviewHistoryPage * pageSize, (reviewHistoryPage + 1) * pageSize)
        .map((entry) => {
          const expanded = props.expandedHistoryId === entry.id
          return (
            <ReviewHistoryEntryCard
              key={entry.id}
              entry={entry}
              expanded={expanded}
              entryResultsPage={expanded ? props.reviewEntryResultsPage : 0}
              pageSize={pageSize}
              onToggleExpand={onToggleExpand}
              onDelete={onDeleteEntry}
              onPrevResultsPage={handlePrevResultsPage}
              onNextResultsPage={handleNextResultsPage}
            />
          )
        })}
      <Pagination
        page={reviewHistoryPage + 1}
        pageCount={totalPages}
        total={reviewHistory.length}
        onPrev={handlePrevHistoryPage}
        onNext={handleNextHistoryPage}
      />
    </div>
  )
})

function FactPillList({ facts }: { facts: string[] }) {
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {facts.map((fact, index) => (
        <span
          key={`${fact}-${index}`}
          className="inline-flex items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
        >
          {fact}
        </span>
      ))}
    </span>
  )
}

export const ReviewCognitionPanel = memo(function ReviewCognitionPanel(props: {
  cognitionState: CognitionState
  cognitionExpanded: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation()
  const { cognitionState, cognitionExpanded } = props
  const characters = cognitionState?.characters ?? []
  const readerKnows = cognitionState?.readerKnows ?? []

  return (
    <div className="mt-4 rounded-md border">
      <button
        type="button"
        className="flex w-full items-center justify-between px-3 py-2 text-xs font-semibold text-muted-foreground hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={props.onToggle}
        aria-expanded={cognitionExpanded}
        aria-controls="review-cognition-panel"
      >
        <span>{t("novel.cognition.title")}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 transition-transform duration-150 ${cognitionExpanded ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </button>
      <div id="review-cognition-panel" className="collapsible-panel" data-open={cognitionExpanded}>
        <div>
          <div className="space-y-2 border-t px-3 py-2 text-xs">
            {cognitionState.lastUpdatedChapter > 0 && (
              <p className="text-muted-foreground">
                {t("novel.cognition.lastUpdated", { chapter: cognitionState.lastUpdatedChapter })}
              </p>
            )}
            {characters.length === 0 && readerKnows.length === 0 ? (
              <p className="text-muted-foreground">{t("novel.cognition.noData")}</p>
            ) : (
              <>
                {characters.map((char) => (
                  <div key={char.character}>
                    <p className="font-medium">{char.character}</p>
                    {(char.knows ?? []).length > 0 && (
                      <p className="ml-3 text-muted-foreground">
                        <span className="mr-1">{t("novel.cognition.knowsLabel")}</span>
                        <FactPillList facts={char.knows ?? []} />
                      </p>
                    )}
                    {(char.doesNotKnow ?? []).length > 0 && (
                      <p className="ml-3 text-muted-foreground">
                        <span className="mr-1">{t("novel.cognition.doesNotKnowLabel")}</span>
                        <FactPillList facts={char.doesNotKnow ?? []} />
                      </p>
                    )}
                  </div>
                ))}
                {readerKnows.length > 0 && (
                  <div>
                    <p className="font-medium">{t("novel.cognition.readerKnows")}</p>
                    <p className="ml-3 text-muted-foreground">
                      <FactPillList facts={readerKnows} />
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
})

export interface ReviewScrollContentProps {
  reviewActionError: string | null
  reviewError?: string
  dimensionKey?: SixReviewDimensionKey
  selectedDimensionResult?: NonNullable<NonNullable<ReviewWikiState["reviewRun"]>["dimensionResults"]>[SixReviewDimensionKey]
  measurementFingerprint?: NonNullable<ReviewWikiState["reviewRun"]>["measurementFingerprint"]
  dimensionMeters: DimensionMeterRow[]
  isReviewing: boolean
  reviewThinkingContent?: string
  reviewThinkingTitle: string
  isEmpty: boolean
  novelMode: boolean
  emptyMessage?: string
  onContinueWriting: () => void
  pending: ReviewStoreState["items"]
  resolved: ReviewStoreState["items"]
  pendingNovelEntries: ReviewStoreState["novelReviewEntries"]
  lastBatchIds: string[] | null
  onOpenChapter: (chapterNumber: number) => void
  onDismissNovelEntry: (entryId: string) => void
  onBatchAccept: () => void
  onBatchUndo: () => void
  onResolve: (id: string, action: string) => void
  onDismissItem: (id: string) => void
  dimensionScoped: boolean
  novelReviewActionItemsCount: number
  filteredActionItems: NovelReviewActionItem[]
  severityFilter: ReviewSeverityFilter
  rewrites: DashboardIssueState["rewrites"]
  rewriteBusyId: string | null
  dismissTarget: NovelReviewActionItem | null
  dismissPanelId: string
  dismissReason: ContinuityOverrideReasonCode
  dismissNote: string
  onSeverityFilterChange: (sev: ReviewSeverityFilter) => void
  onOpenItem: (item: NovelReviewActionItem) => void
  onOpenHighlight: (item: NovelReviewActionItem) => void
  onRunAiRewrite: (item: NovelReviewActionItem) => void
  onSetFindingCompareTarget: (item: NovelReviewActionItem) => void
  onViewRewrite: (item: NovelReviewActionItem) => void
  onRestoreRewrite: (item: NovelReviewActionItem) => void
  onIgnoreItem: (item: NovelReviewActionItem) => void
  onToggleDismissTarget: (item: NovelReviewActionItem) => void
  onDismissReasonChange: (reason: ContinuityOverrideReasonCode) => void
  onDismissNoteChange: (note: string) => void
  onConfirmDismiss: (item: NovelReviewActionItem) => void
  onCancelDismiss: () => void
  showReviewHistory: boolean
  reviewHistory: GenerationHistoryEntry[]
  expandedHistoryId: string | null
  reviewHistoryPage: number
  reviewEntryResultsPage: number
  pageSize: number
  onToggleExpand: (entryId: string, expanded: boolean) => void
  onDeleteEntry: (entry: GenerationHistoryEntry) => void
  onHistoryPageChange: (updater: (prev: number) => number) => void
  onEntryResultsPageChange: (updater: (prev: number) => number) => void
  cognitionState: CognitionState | null
  cognitionExpanded: boolean
  onToggleCognition: () => void
}

export const ReviewScrollContent = memo(function ReviewScrollContent(props: ReviewScrollContentProps) {
  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <ReviewTopStatusBlocks
        reviewActionError={props.reviewActionError}
        reviewError={props.reviewError}
        dimensionKey={props.dimensionKey}
        selectedDimensionResult={props.selectedDimensionResult}
        measurementFingerprint={props.measurementFingerprint}
        dimensionMeters={props.dimensionMeters}
        isReviewing={props.isReviewing}
        reviewThinkingContent={props.reviewThinkingContent}
        reviewThinkingTitle={props.reviewThinkingTitle}
      />
      {props.isEmpty ? (
        <ReviewEmptyState
          novelMode={props.novelMode}
          emptyMessage={props.emptyMessage}
          onContinueWriting={props.onContinueWriting}
        />
      ) : (
        <div className="flex flex-col gap-2 p-3">
          <ReviewItemsQueueSection
            novelMode={props.novelMode}
            pending={props.pending}
            resolved={props.resolved}
            pendingNovelEntries={props.pendingNovelEntries}
            lastBatchIds={props.lastBatchIds}
            onOpenChapter={props.onOpenChapter}
            onDismissNovelEntry={props.onDismissNovelEntry}
            onBatchAccept={props.onBatchAccept}
            onBatchUndo={props.onBatchUndo}
            onResolve={props.onResolve}
            onDismissItem={props.onDismissItem}
          />
          <NovelReviewResultsSection
            dimensionScoped={props.dimensionScoped}
            novelReviewActionItemsCount={props.novelReviewActionItemsCount}
            filteredActionItems={props.filteredActionItems}
            severityFilter={props.severityFilter}
            rewrites={props.rewrites}
            rewriteBusyId={props.rewriteBusyId}
            dismissTarget={props.dismissTarget}
            dismissPanelId={props.dismissPanelId}
            dismissReason={props.dismissReason}
            dismissNote={props.dismissNote}
            onSeverityFilterChange={props.onSeverityFilterChange}
            onOpenItem={props.onOpenItem}
            onOpenHighlight={props.onOpenHighlight}
            onRunAiRewrite={props.onRunAiRewrite}
            onSetFindingCompareTarget={props.onSetFindingCompareTarget}
            onViewRewrite={props.onViewRewrite}
            onRestoreRewrite={props.onRestoreRewrite}
            onIgnoreItem={props.onIgnoreItem}
            onToggleDismissTarget={props.onToggleDismissTarget}
            onDismissReasonChange={props.onDismissReasonChange}
            onDismissNoteChange={props.onDismissNoteChange}
            onConfirmDismiss={props.onConfirmDismiss}
            onCancelDismiss={props.onCancelDismiss}
          />
          {props.showReviewHistory && (
            <ReviewHistorySection
              reviewHistory={props.reviewHistory}
              expandedHistoryId={props.expandedHistoryId}
              reviewHistoryPage={props.reviewHistoryPage}
              reviewEntryResultsPage={props.reviewEntryResultsPage}
              pageSize={props.pageSize}
              onToggleExpand={props.onToggleExpand}
              onDeleteEntry={props.onDeleteEntry}
              onHistoryPageChange={props.onHistoryPageChange}
              onEntryResultsPageChange={props.onEntryResultsPageChange}
            />
          )}
          {props.cognitionState && (
            <ReviewCognitionPanel
              cognitionState={props.cognitionState}
              cognitionExpanded={props.cognitionExpanded}
              onToggle={props.onToggleCognition}
            />
          )}
        </div>
      )}
    </div>
  )
})
