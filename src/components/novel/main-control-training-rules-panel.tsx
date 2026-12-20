import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { listPendingTrainingProposalRules, reviewPendingTrainingProposalRules } from "@/lib/novel/control-plane"
import type { PendingTrainingRuleCandidate } from "@/lib/novel/pipeline"
import { toErrorMessage } from "@/lib/utils"

interface TrainingRuleItem extends PendingTrainingRuleCandidate {
  readonly ruleText?: string
  readonly rationale?: string
  readonly diffScore?: number
}

interface TrainingRulesSnapshot {
  readonly proposalPath: string
  readonly status: string
  readonly pendingRules: TrainingRuleItem[]
  readonly totalRules: number
}

export interface DraftContinuationTrainingToggleProps {
  readonly checked: boolean
  readonly disabled?: boolean
  readonly onChange: (checked: boolean) => void
}

/**
 * 采纳确认面板中的盲续写训练可选开关（严格 Draft-first：仅产出 pending 规则草案）。
 */
export function DraftContinuationTrainingToggle({
  checked,
  disabled = false,
  onChange,
}: DraftContinuationTrainingToggleProps) {
  const { t } = useTranslation()
  return (
    <label className="mt-1.5 flex cursor-pointer items-start gap-1.5 text-xs text-muted-foreground">
      <input
        type="checkbox"
        data-testid="main-control-draft-continuation-training-toggle"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 rounded border-border text-primary focus:ring-primary"
      />
      <span>{t("mainControl.continuationTrainingToggle")}</span>
    </label>
  )
}

function formatRuleSource(t: TFunction, rule: TrainingRuleItem): string {
  if (Array.isArray(rule.sourceChapters) && rule.sourceChapters.length > 1) {
    return t("mainControl.trainingRulesSourceChapters", { chapters: rule.sourceChapters.join(", ") })
  }
  return t("mainControl.trainingRulesSourceChapter", { chapter: rule.sourceChapter })
}

function formatRuleScore(t: TFunction, rule: TrainingRuleItem): string | null {
  if (typeof rule.diffScore === "number" && Number.isFinite(rule.diffScore)) {
    return t("mainControl.trainingRulesDiffScore", { score: rule.diffScore })
  }
  if (typeof rule.confidence === "number" && Number.isFinite(rule.confidence)) {
    return t("mainControl.trainingRulesConfidence", { percent: Math.round(rule.confidence * 100) })
  }
  return null
}

interface TrainingRulesHeaderProps {
  readonly pendingCount: number
  readonly totalRules: number
  readonly busy: boolean
  readonly onAcceptAll: () => void
  readonly onRejectAll: () => void
}

function TrainingRulesHeader({
  pendingCount,
  totalRules,
  busy,
  onAcceptAll,
  onRejectAll,
}: TrainingRulesHeaderProps) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <span className="font-medium text-foreground">
          {t("mainControl.trainingRulesTitle", { count: pendingCount })}
        </span>
        {pendingCount === 0 && totalRules > 0 ? (
          <span className="text-[11px] text-muted-foreground" data-testid="main-control-training-rules-total">
            {t("mainControl.trainingRulesReviewedSummary", { total: totalRules })}
          </span>
        ) : null}
      </div>
      {pendingCount > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            data-testid="main-control-training-rules-accept-all"
            onClick={onAcceptAll}
            className="h-6 rounded border border-primary/60 px-2 text-[11px] font-medium text-primary hover:bg-accent disabled:opacity-40"
          >
            {t("mainControl.trainingRulesAcceptAll")}
          </button>
          <button
            type="button"
            disabled={busy}
            data-testid="main-control-training-rules-reject-all"
            onClick={onRejectAll}
            className="h-6 rounded border border-destructive/50 px-2 text-[11px] text-destructive hover:bg-destructive/10 disabled:opacity-40"
          >
            {t("mainControl.trainingRulesRejectAll")}
          </button>
        </div>
      ) : null}
    </div>
  )
}

interface TrainingRuleRowProps {
  readonly rule: TrainingRuleItem
  readonly busy: boolean
  readonly onAccept: (id: string) => void
  readonly onReject: (id: string) => void
}

function TrainingRuleRow({ rule, busy, onAccept, onReject }: TrainingRuleRowProps) {
  const { t } = useTranslation()
  const ruleText = rule.ruleText ?? rule.directive
  const sourceText = formatRuleSource(t, rule)
  const scoreText = formatRuleScore(t, rule)
  return (
    <li
      className="flex flex-col gap-1 rounded border border-border/60 bg-background/70 p-1.5"
      data-testid={`main-control-training-rule-${rule.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 font-medium text-foreground">{ruleText}</p>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={busy}
            data-testid={`main-control-training-rule-accept-${rule.id}`}
            onClick={() => onAccept(rule.id)}
            className="h-6 rounded border border-primary/60 px-2 text-[11px] font-medium text-primary hover:bg-accent disabled:opacity-40"
          >
            {t("mainControl.trainingRulesAccept")}
          </button>
          <button
            type="button"
            disabled={busy}
            data-testid={`main-control-training-rule-reject-${rule.id}`}
            onClick={() => onReject(rule.id)}
            className="h-6 rounded border border-destructive/50 px-2 text-[11px] text-destructive hover:bg-destructive/10 disabled:opacity-40"
          >
            {t("mainControl.trainingRulesReject")}
          </button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        {rule.dimension ? (
          <span className="rounded border border-border px-1 py-0.5">{rule.dimension}</span>
        ) : null}
        <span>{sourceText}</span>
        {scoreText ? <span>{scoreText}</span> : null}
        {rule.rationale ? (
          <span>{t("mainControl.trainingRulesRationale", { text: rule.rationale })}</span>
        ) : null}
      </div>
    </li>
  )
}

export interface MainControlTrainingRulesPanelProps {
  readonly projectPath: string
  readonly reloadKey?: number
  readonly onReviewed?: (resultSummary: string) => void
}

/**
 * `.novel/post-accept-proposals.json` 中待审盲续写训练规则的显式人工审阅面板（采纳/拒绝）。
 */
export function MainControlTrainingRulesPanel({
  projectPath,
  reloadKey = 0,
  onReviewed,
}: MainControlTrainingRulesPanelProps) {
  const { t } = useTranslation()
  const [pendingRules, setPendingRules] = useState<TrainingRuleItem[]>([])
  const [totalRules, setTotalRules] = useState(0)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [feedbackIsError, setFeedbackIsError] = useState(false)
  const [internalReload, setInternalReload] = useState(0)

  const mountedRef = useRef(true)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setPendingRules([])
    setTotalRules(0)
    setFeedback(null)
    setFeedbackIsError(false)
    setBusy(false)
  }, [projectPath])

  useEffect(() => {
    const activePath = projectPath.trim()
    if (!activePath || typeof listPendingTrainingProposalRules !== "function") {
      setPendingRules([])
      setTotalRules(0)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void (listPendingTrainingProposalRules(activePath) as Promise<TrainingRulesSnapshot>)
      .then((snapshot) => {
        if (cancelled || !mountedRef.current || projectPathRef.current.trim() !== activePath) return
        setPendingRules(snapshot.pendingRules)
        setTotalRules(snapshot.totalRules)
      })
      .catch((error: unknown) => {
        if (cancelled || !mountedRef.current || projectPathRef.current.trim() !== activePath) return
        setFeedbackIsError(true)
        setFeedback(t("mainControl.trainingRulesLoadFailed", { message: toErrorMessage(error) }))
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, reloadKey, internalReload, t])

  if (!projectPath.trim()) return null

  async function handleReview(acceptIds: string[], rejectIds: string[]): Promise<void> {
    const activePath = projectPathRef.current.trim()
    if (!activePath || busy || (acceptIds.length === 0 && rejectIds.length === 0)) return
    setBusy(true)
    setFeedback(null)
    setFeedbackIsError(false)
    try {
      const result = await reviewPendingTrainingProposalRules({
        projectPath: activePath,
        confirmed: true,
        acceptIds,
        rejectIds,
      })
      if (!mountedRef.current || projectPathRef.current.trim() !== activePath) return
      const decidedIds = new Set([...acceptIds, ...rejectIds])
      setPendingRules((prev) => prev.filter((item) => !decidedIds.has(item.id)))
      const summary = t("mainControl.trainingRulesReviewDone", {
        accepted: result.acceptedRules.length,
        rejected: result.rejectedIds.length,
        pending: result.pendingCount,
      })
      setFeedbackIsError(false)
      setFeedback(summary)
      setInternalReload((prev) => prev + 1)
      onReviewed?.(summary)
    } catch (error) {
      if (!mountedRef.current || projectPathRef.current.trim() !== activePath) return
      setFeedbackIsError(true)
      setFeedback(t("mainControl.trainingRulesReviewFailed", { message: toErrorMessage(error) }))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  return (
    <div
      className="mt-2 rounded-md border border-border/60 bg-muted/20 p-2 text-xs"
      data-testid="main-control-training-rules-panel"
    >
      <TrainingRulesHeader
        pendingCount={pendingRules.length}
        totalRules={totalRules}
        busy={busy}
        onAcceptAll={() => void handleReview(pendingRules.map((r) => r.id), [])}
        onRejectAll={() => void handleReview([], pendingRules.map((r) => r.id))}
      />
      {pendingRules.length === 0 ? (
        <p className="mt-1 text-[11px] text-muted-foreground" data-testid="main-control-training-rules-empty">
          {loading ? t("mainControl.trainingRulesLoading") : t("mainControl.trainingRulesEmpty")}
        </p>
      ) : (
        <ul className="mt-1.5 flex flex-col gap-1.5">
          {pendingRules.map((rule, idx) => (
            <TrainingRuleRow
              key={`${rule.id}:${idx}`}
              rule={rule}
              busy={busy}
              onAccept={(id) => void handleReview([id], [])}
              onReject={(id) => void handleReview([], [id])}
            />
          ))}
        </ul>
      )}
      {feedback ? (
        <p
          className={`mt-1 text-[11px] ${feedbackIsError ? "text-destructive" : "text-success-foreground"}`}
          data-testid="main-control-training-rules-feedback"
          role={feedbackIsError ? "alert" : "status"}
          aria-live={feedbackIsError ? "assertive" : "polite"}
        >
          {feedback}
        </p>
      ) : null}
    </div>
  )
}
