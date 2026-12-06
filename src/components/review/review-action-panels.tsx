import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import type { ContinuityOverrideReasonCode } from "@/lib/novel/review"
import type { DashboardIssueState } from "@/lib/dashboard-issue-actions"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"
import { StatusChip } from "@/components/ui/status-visuals"
import { DISMISS_REASON_CODES, type ReviewSeverityFilter } from "./review-view-helpers"

function ReviewDismissInlinePanel(props: {
  item: NovelReviewActionItem
  dismissPanelId: string
  dismissReason: ContinuityOverrideReasonCode
  dismissNote: string
  onReasonChange: (reason: ContinuityOverrideReasonCode) => void
  onNoteChange: (note: string) => void
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()

  return (
    <div
      key={props.item.continuityMeta?.ref}
      id={props.dismissPanelId}
      role="region"
      aria-labelledby={`${props.dismissPanelId}-title`}
      className="mt-2 rounded border border-primary/30 bg-primary/5 p-3 text-xs"
      onClick={(event) => event.stopPropagation()}
    >
      <div id={`${props.dismissPanelId}-title`} className="font-medium text-foreground">
        {t("review.results.dismiss.titleLabel")}
      </div>
      <div className="mt-2 flex flex-col gap-2">
        <select
          aria-label={t("review.results.dismiss.reasonLabel")}
          value={props.dismissReason}
          onChange={(event) => props.onReasonChange(event.target.value as ContinuityOverrideReasonCode)}
          className="rounded border border-border bg-background px-2 py-1 text-foreground"
        >
          {DISMISS_REASON_CODES.map((code) => (
            <option key={code} value={code}>
              {t(`review.results.dismiss.reason.${code}`)}
            </option>
          ))}
        </select>
        <textarea
          value={props.dismissNote}
          onChange={(event) => props.onNoteChange(event.target.value)}
          maxLength={200}
          placeholder={t("review.results.dismiss.notePlaceholder")}
          className="rounded border border-border bg-background px-2 py-1 text-foreground"
          rows={2}
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={props.onConfirm}
            className="rounded border border-primary px-2 py-1 text-foreground hover:bg-primary/10"
          >
            {t("review.results.dismiss.confirmButton")}
          </button>
          <button
            type="button"
            onClick={props.onCancel}
            className="rounded border border-border px-2 py-1 text-foreground hover:bg-accent"
          >
            {t("review.results.dismiss.cancelButton")}
          </button>
        </div>
      </div>
    </div>
  )
}

function NovelReviewActionBar(props: {
  item: NovelReviewActionItem
  rewrites: DashboardIssueState["rewrites"]
  rewriteBusyId: string | null
  dismissTarget: NovelReviewActionItem | null
  dismissPanelId: string
  dismissReason: ContinuityOverrideReasonCode
  dismissNote: string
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
}) {
  const { t } = useTranslation()
  const { item, rewrites, rewriteBusyId, dismissTarget, dismissPanelId } = props
  const hasBackup = Object.keys(rewrites).some((key) => key === item.id || key.startsWith(`${item.id}:`))
  const isRewriting = Boolean(rewriteBusyId && (rewriteBusyId === item.id || rewriteBusyId.startsWith(`${item.id}:`)))
  const showDismiss = Boolean(item.continuityMeta && item.continuityMeta.subtype !== "data_gap")

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          props.onOpenHighlight(item)
        }}
        className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
      >
        {t("dashboard.actions.edit")}
      </button>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          props.onRunAiRewrite(item)
        }}
        disabled={isRewriting}
        aria-label={isRewriting ? t("dashboard.actions.rewriting") : t("dashboard.actions.aiRewrite")}
        className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
      >
        {isRewriting ? t("dashboard.actions.rewriting") : t("dashboard.actions.aiRewrite")}
      </button>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          props.onSetFindingCompareTarget(item)
        }}
        className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
      >
        对比改写
      </button>
      {hasBackup ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            props.onViewRewrite(item)
          }}
          className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
        >
          {t("dashboard.actions.viewRewrite")}
        </button>
      ) : null}
      {hasBackup ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            props.onRestoreRewrite(item)
          }}
          className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
        >
          {t("dashboard.actions.restore")}
        </button>
      ) : null}
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          props.onIgnoreItem(item)
        }}
        className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
      >
        {t("dashboard.actions.ignore")}
      </button>
      {showDismiss ? (
        <button
          type="button"
          aria-expanded={dismissTarget?.id === item.id}
          aria-controls={dismissPanelId}
          onClick={(event) => {
            event.stopPropagation()
            props.onToggleDismissTarget(item)
          }}
          className="rounded border border-primary/40 px-2 py-1 text-xs text-primary hover:bg-primary/10"
        >
          {t("review.results.dismiss.dismissButton")}
        </button>
      ) : null}
      {showDismiss && dismissTarget?.id === item.id ? (
        <ReviewDismissInlinePanel
          item={item}
          dismissPanelId={dismissPanelId}
          dismissReason={props.dismissReason}
          dismissNote={props.dismissNote}
          onReasonChange={props.onDismissReasonChange}
          onNoteChange={props.onDismissNoteChange}
          onConfirm={() => props.onConfirmDismiss(item)}
          onCancel={props.onCancelDismiss}
        />
      ) : null}
    </div>
  )
}

export function NovelReviewResultsSection(props: {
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
}) {
  const { t } = useTranslation()
  if (props.novelReviewActionItemsCount === 0) return null

  return (
    <div className={props.dimensionScoped ? "space-y-2" : "mt-4 space-y-2"}>
      {!props.dimensionScoped && (
        <h3 className="text-xs font-semibold text-muted-foreground">
          {t("novel.review.resultsTitle")}
        </h3>
      )}
      <div
        className="flex items-center gap-1"
        data-testid="review-severity-filter"
        role="group"
        aria-label={t("review.severityFilter", { defaultValue: "严重度筛选" })}
      >
        {(["all", "error", "warning", "info"] as const).map((sev) => (
          <button
            key={sev}
            type="button"
            data-testid={`review-severity-${sev}`}
            aria-pressed={props.severityFilter === sev}
            onClick={() => props.onSeverityFilterChange(sev)}
            className={
              props.severityFilter === sev
                ? "rounded border border-primary px-2 py-0.5 text-xs font-medium"
                : "rounded border px-2 py-0.5 text-xs text-muted-foreground"
            }
          >
            {t(`review.severity.${sev}`, {
              defaultValue: sev === "all" ? "全部" : sev === "error" ? "严重" : sev === "warning" ? "警告" : "提示",
            })}
          </button>
        ))}
      </div>
      {props.filteredActionItems.length === 0 && props.novelReviewActionItemsCount > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="review-severity-empty">
          {t("review.severityEmpty", { defaultValue: "该严重度下暂无条目" })}
        </p>
      )}
      {props.filteredActionItems.map((item) => {
        const severityKey = `review.results.severity.${item.reviewSeverity}`
        const dimKey = `review.results.dimension.${item.detail}`
        const severityLabel = i18n.exists(severityKey) ? i18n.t(severityKey) : item.reviewSeverity
        const typeLabel = i18n.exists(dimKey) ? i18n.t(dimKey) : item.detail

        return (
          <article
            key={item.id}
            className={`group rounded-lg border p-3 text-sm transition-all duration-150 hover:border-primary/60 hover:elevation-1 ${
              item.reviewSeverity === "error"
                ? "border-destructive/30 bg-destructive/5"
                : item.reviewSeverity === "warning"
                  ? "border-warning/30 bg-warning/5"
                  : "border-border bg-muted/20"
            }`}
          >
            <button
              type="button"
              onClick={() => props.onOpenItem(item)}
              aria-label={`${severityLabel} ${typeLabel}: ${item.message}`}
              className="block w-full cursor-pointer rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
            >
              <div className="flex items-center gap-2">
                <span
                  className={`inline-block h-1.5 w-1.5 rounded-full ${
                    item.reviewSeverity === "error"
                      ? "bg-destructive"
                      : item.reviewSeverity === "warning"
                        ? "bg-warning"
                        : "bg-muted-foreground"
                  }`}
                  aria-hidden="true"
                />
                <StatusChip
                  label={typeLabel}
                  tone={item.reviewSeverity === "error" ? "danger" : item.reviewSeverity === "warning" ? "warning" : "neutral"}
                />
                {item.continuityMeta && i18n.exists(`review.results.subtype.${item.continuityMeta.subtype}`) ? (
                  <span className="rounded border border-border/60 px-1.5 py-0.5 text-xs text-muted-foreground">
                    {i18n.t(`review.results.subtype.${item.continuityMeta.subtype}`)}
                  </span>
                ) : null}
                <span className="text-xs text-muted-foreground">{severityLabel}</span>
              </div>
              <p className="mt-1 line-clamp-2 text-left">{item.message}</p>
              {item.evidence && (
                <p className="mt-1 line-clamp-1 text-left text-xs text-muted-foreground italic">
                  「{item.evidence}」
                </p>
              )}
              {item.suggestion && (
                <p className="mt-1 line-clamp-1 text-left text-xs text-success-foreground">
                  💡 {item.suggestion}
                </p>
              )}
            </button>
            <NovelReviewActionBar
              item={item}
              rewrites={props.rewrites}
              rewriteBusyId={props.rewriteBusyId}
              dismissTarget={props.dismissTarget}
              dismissPanelId={props.dismissPanelId}
              dismissReason={props.dismissReason}
              dismissNote={props.dismissNote}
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
          </article>
        )
      })}
    </div>
  )
}
