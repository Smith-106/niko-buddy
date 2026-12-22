// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import {
  Flame,
  Square,
  Check,
  CheckCheck,
  Loader2,
  AlertTriangle,
  XCircle,
  Sparkles,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  Play,
} from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { useWikiStore } from "@/stores/wiki-store"
import { toast } from "@/lib/toast"
import { invalidateChapterCache, acceptChapterDraftWithLifecycle, getDraftGateStatus, resolveChapterDraftAdoptionTarget } from "@/lib/novel/chapter"
import { batchAcceptCampaignDrafts, filterAcceptableChapters } from "@/lib/novel/control-plane"
import type { DeepChapterGateVerdict } from "@/lib/novel/chapter"
import type { CampaignChapterResult, CampaignReport, BatchAcceptResult, ChapterDraft } from "@/lib/novel/control-plane"
import { toErrorMessage } from "@/lib/utils"
import {
  PERSISTED_GATE_BADGE_CLASSES,
  PERSISTED_GATE_BADGE_KEYS,
  fetchPersistedCampaignDrafts,
  refreshWorkspaceTree,
  useCampaignDialogSync,
  useCampaignRunner,
  useCampaignState,
  type CampaignRunMessages,
  type WikiStoreSlice,
} from "./campaign-dashboard-state"

interface CampaignDashboardDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const GATE_VERDICT_LABEL_KEYS: Record<DeepChapterGateVerdict, string> = {
  pass: "components.novelB.campaignDashboardDialog.verdictPass",
  warning: "components.novelB.campaignDashboardDialog.verdictWarning",
  fail: "components.novelB.campaignDashboardDialog.verdictFail",
  manual_review: "components.novelB.campaignDashboardDialog.verdictManualReview",
  pending: "components.novelB.campaignDashboardDialog.verdictPending",
}

function notifyCampaignOutcome(
  report: CampaignReport,
  cruiseMode: boolean,
  effectiveCruiseAutoAccept: boolean,
  autoAccepted: readonly CampaignChapterResult[],
) {
  if (effectiveCruiseAutoAccept) {
    const verifiedMemoryCount = autoAccepted.filter((r) => r.autoIngested === true).length
    const status = report.summary.allPassed
      ? i18n.t("components.novelB.campaignDashboardDialog.cruiseStatusCompleted")
      : i18n.t("components.novelB.campaignDashboardDialog.cruiseStatusPaused")
    const message = i18n.t("components.novelB.campaignDashboardDialog.cruiseAutoAcceptToast", {
      status,
      accepted: autoAccepted.length,
      verified: verifiedMemoryCount,
    })
    if (autoAccepted.length > 0) toast.success(message)
    else toast.info(message)
  } else if (cruiseMode) {
    toast.info(
      i18n.t("components.novelB.campaignDashboardDialog.cruiseDraftModeToast", {
        completed: report.completedChapters,
        ready: report.summary.readyCount,
      }),
    )
  } else {
    toast.success(
      i18n.t("components.novelB.campaignDashboardDialog.batchCampaignDoneToast", {
        completed: report.completedChapters,
        ready: report.summary.readyCount,
      }),
    )
  }
}

const CAMPAIGN_RUN_MESSAGES: CampaignRunMessages = {
  preparingRetry: (chapter) => i18n.t("components.novelB.campaignDashboardDialog.preparingRetry", { chapter }),
  preparingRange: (start, end) => i18n.t("components.novelB.campaignDashboardDialog.preparingRange", { start, end }),
  generatingChapter: (chapter, current, total) =>
    i18n.t("components.novelB.campaignDashboardDialog.generatingChapter", { chapter, current, total }),
  get refreshTreeWarn() {
    return i18n.t("components.novelB.campaignDashboardDialog.refreshTreeWarn")
  },
  get abortedToast() {
    return i18n.t("components.novelB.campaignDashboardDialog.abortedToast")
  },
  errorToast: (error) => i18n.t("components.novelB.campaignDashboardDialog.errorToast", { error }),
  get cancellingProgress() {
    return i18n.t("components.novelB.campaignDashboardDialog.cancellingProgress")
  },
  onOutcome: notifyCampaignOutcome,
}

async function executeBatchAccept({
  project,
  llmConfig,
  novelConfig,
  readyItems,
  state,
  setFileTree,
  bumpDataVersion,
}: {
  project: NonNullable<WikiStoreSlice["project"]>
  llmConfig: WikiStoreSlice["llmConfig"]
  novelConfig: WikiStoreSlice["novelConfig"]
  readyItems: CampaignChapterResult[]
  state: ReturnType<typeof useCampaignState>
  setFileTree: WikiStoreSlice["setFileTree"]
  bumpDataVersion: WikiStoreSlice["bumpDataVersion"]
}) {
  if (readyItems.length === 0) {
    toast.info(i18n.t("components.novelB.campaignDashboardDialog.noReadyChaptersToAccept"))
    return
  }
  state.setIsAccepting(true)
  try {
    const res = await batchAcceptCampaignDrafts(project.path, readyItems, {
      autoIngest: state.autoIngest,
      llmConfig,
      novelConfig,
      onProgress: (current, total, path) => {
        state.setProgressMessage(
          i18n.t("components.novelB.campaignDashboardDialog.acceptingProgress", {
            current,
            total,
            fileName: path.split("/").pop(),
          }),
        )
      },
    })
    if (res.acceptedCount === 0) {
      state.setAcceptResult(null)
      toast.info(i18n.t("components.novelB.campaignDashboardDialog.batchAcceptEmpty"))
      return
    }
    state.setAcceptResult(res)
    invalidateChapterCache(project.path)
    bumpDataVersion?.()
    await refreshWorkspaceTree(project.path, setFileTree, i18n.t("components.novelB.campaignDashboardDialog.refreshTreeFailed"))
    try {
      state.setPersistedDrafts(await fetchPersistedCampaignDrafts(project.path))
    } catch (e) {
      console.warn("[Campaign] refresh persisted drafts failed:", toErrorMessage(e))
    }
    toast.success(
      i18n.t("components.novelB.campaignDashboardDialog.batchAcceptDone", {
        accepted: res.acceptedCount,
        ingested: res.ingestedCount,
      }),
    )
  } catch (err) {
    toast.error(i18n.t("components.novelB.campaignDashboardDialog.batchAcceptFailed", { error: toErrorMessage(err) }))
  } finally {
    state.setIsAccepting(false)
  }
}

async function executeAcceptPersistedDraft({
  project,
  draft,
  state,
  setFileTree,
  bumpDataVersion,
}: {
  project: NonNullable<WikiStoreSlice["project"]>
  draft: ChapterDraft
  state: ReturnType<typeof useCampaignState>
  setFileTree: WikiStoreSlice["setFileTree"]
  bumpDataVersion: WikiStoreSlice["bumpDataVersion"]
}) {
  if (getDraftGateStatus(draft) !== "passed") {
    toast.error(i18n.t("components.novelB.campaignDashboardDialog.draftNotPassedGate"))
    return
  }
  const targetPath = project.path
  state.setAcceptingDraftId(draft.id)
  try {
    const formalChapterPath = await resolveChapterDraftAdoptionTarget(targetPath, draft, null)
    await acceptChapterDraftWithLifecycle({
      projectPath: targetPath,
      draftId: draft.id,
      formalChapterPath,
      confirmed: true,
      expectedDraftContent: draft.content,
    })
    state.setPersistedDrafts((prev) => prev.filter((item) => item.id !== draft.id))
    state.setChapterResults((prev) => prev.map((item) => (item.draftId === draft.id ? { ...item, autoAccepted: true } : item)))
    state.setCampaignReport((prev) =>
      prev
        ? { ...prev, results: prev.results.map((item) => (item.draftId === draft.id ? { ...item, autoAccepted: true } : item)) }
        : prev,
    )
    invalidateChapterCache(targetPath)
    bumpDataVersion?.()
    await refreshWorkspaceTree(targetPath, setFileTree, i18n.t("components.novelB.campaignDashboardDialog.refreshTreeFailed"))
    toast.success(i18n.t("components.novelB.campaignDashboardDialog.draftAdoptedToast", { name: draft.chapterName }))
  } catch (err) {
    toast.error(i18n.t("components.novelB.campaignDashboardDialog.draftAdoptFailed", { error: toErrorMessage(err) }))
  } finally {
    state.setAcceptingDraftId(null)
  }
}

interface CampaignModeOptionsProps {
  readonly cruiseMode: boolean
  readonly autoIngest: boolean
  readonly confirmCruiseAutoAccept: boolean
  readonly overlapGateWithWriter: boolean
  readonly disabled: boolean
  readonly onCruiseModeChange: (checked: boolean) => void
  readonly onAutoIngestChange: (checked: boolean) => void
  readonly onConfirmCruiseAutoAcceptChange: (checked: boolean) => void
  readonly onOverlapGateWithWriterChange: (checked: boolean) => void
}

function CampaignModeOptions({
  cruiseMode,
  autoIngest,
  confirmCruiseAutoAccept,
  overlapGateWithWriter,
  disabled,
  onCruiseModeChange,
  onAutoIngestChange,
  onConfirmCruiseAutoAcceptChange,
  onOverlapGateWithWriterChange,
}: CampaignModeOptionsProps) {
  const { t } = useTranslation()
  return (
    <div className="col-span-2 flex flex-col gap-2 pt-1 border-t border-border/40">
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-1.5 cursor-pointer text-xs">
          <input
            type="checkbox"
            checked={cruiseMode}
            disabled={disabled}
            onChange={(e) => onCruiseModeChange(e.target.checked)}
            className="rounded border-border text-primary focus:ring-primary"
          />
          <span className="font-semibold text-primary">
            {t("campaign.dialog.cruiseMode")}
          </span>
        </label>
        <label className="flex items-center gap-1.5 cursor-pointer text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={autoIngest}
            disabled={disabled}
            onChange={(e) => onAutoIngestChange(e.target.checked)}
            className="rounded border-border text-primary focus:ring-primary"
          />
          <span>{t("campaign.dialog.autoIngest")}</span>
        </label>
      </div>
      <label className="flex items-center gap-1.5 cursor-pointer text-xs text-muted-foreground">
        <input
          type="checkbox"
          data-testid="campaign-overlap-gate-toggle"
          checked={overlapGateWithWriter}
          disabled={disabled}
          onChange={(e) => onOverlapGateWithWriterChange(e.target.checked)}
          className="rounded border-border text-primary focus:ring-primary"
        />
        <span>
          {t("campaign.dialog.overlapGateWithWriter")}
        </span>
      </label>
      {cruiseMode && (
        <label
          data-testid="campaign-cruise-confirm-auto-accept-label"
          className="flex items-start gap-1.5 cursor-pointer rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          <input
            type="checkbox"
            data-testid="campaign-cruise-confirm-auto-accept"
            checked={confirmCruiseAutoAccept}
            disabled={disabled}
            onChange={(e) => onConfirmCruiseAutoAcceptChange(e.target.checked)}
            className="mt-0.5 rounded border-border text-primary focus:ring-primary"
          />
          <span>
            {t("campaign.dialog.confirmCruiseAutoAccept")}
          </span>
        </label>
      )}
    </div>
  )
}

function CampaignConfigPanel({
  state,
  disabled,
}: {
  state: ReturnType<typeof useCampaignState>
  disabled: boolean
}) {
  const { t } = useTranslation()
  return (
    <div className="grid grid-cols-2 gap-3 p-3 rounded-lg border bg-muted/20 text-xs">
      <div className="flex flex-col gap-1">
        <Label htmlFor="campaign-start-chapter" className="text-xs text-muted-foreground">
          {t("campaign.dialog.startChapter")}
        </Label>
        <Input
          id="campaign-start-chapter"
          type="number"
          min={1}
          value={state.startChapter}
          disabled={disabled}
          onChange={(e) => state.setStartChapter(Math.max(1, Number.parseInt(e.target.value, 10) || 1))}
          className="h-8 text-xs"
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="campaign-chapter-count" className="text-xs text-muted-foreground">
          {t("campaign.dialog.chapterCount")}
        </Label>
        <Input
          id="campaign-chapter-count"
          type="number"
          min={1}
          max={20}
          value={state.chapterCount}
          disabled={disabled}
          onChange={(e) => state.setChapterCount(Math.max(1, Math.min(20, Number.parseInt(e.target.value, 10) || 1)))}
          className="h-8 text-xs"
        />
      </div>
      <CampaignModeOptions
        cruiseMode={state.cruiseMode}
        autoIngest={state.autoIngest}
        confirmCruiseAutoAccept={state.confirmCruiseAutoAccept}
        overlapGateWithWriter={state.overlapGateWithWriter}
        disabled={disabled}
        onCruiseModeChange={(checked) => {
          state.setCruiseMode(checked)
          if (!checked) state.setConfirmCruiseAutoAccept(false)
        }}
        onAutoIngestChange={state.setAutoIngest}
        onConfirmCruiseAutoAcceptChange={state.setConfirmCruiseAutoAccept}
        onOverlapGateWithWriterChange={state.setOverlapGateWithWriter}
      />
    </div>
  )
}

function CampaignChapterStatusBadges({
  result,
  isBusy,
  onRetryChapter,
  onResumeFromChapter,
}: {
  result: CampaignChapterResult
  isBusy: boolean
  onRetryChapter: (chapterNumber: number) => void
  onResumeFromChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      {result.autoAccepted ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 text-primary px-2 py-0.5 text-xs font-medium border border-primary/20">
          <CheckCheck className="h-3 w-3" /> {t("components.novelB.campaignDashboardDialog.badgeAutoAccepted")}
        </span>
      ) : result.status === "ready" ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-success/10 text-success-foreground px-2 py-0.5 text-xs font-medium border border-success/40">
          <Check className="h-3 w-3" /> {t("components.novelB.campaignDashboardDialog.badgeReady")}
        </span>
      ) : null}
      {result.status === "blocked" && (
        <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 text-warning-foreground px-2 py-0.5 text-xs font-medium border border-warning/20">
          <AlertTriangle className="h-3 w-3" /> {t("components.novelB.campaignDashboardDialog.badgeBlocked")}
        </span>
      )}
      {result.status === "partial" && (
        <span
          data-testid={`campaign-chapter-badge-partial-${result.chapterNumber}`}
          className="inline-flex items-center gap-1 rounded-full bg-warning/15 text-warning-foreground px-2 py-0.5 text-xs font-medium border border-warning/30"
        >
          <AlertTriangle className="h-3 w-3" /> {t("components.novelB.campaignDashboardDialog.badgePartial")}
        </span>
      )}
      {result.status === "failed" && (
        <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 text-destructive px-2 py-0.5 text-xs font-medium border border-destructive/20">
          <XCircle className="h-3 w-3" /> {t("components.novelB.campaignDashboardDialog.badgeFailed")}
        </span>
      )}

      {!result.autoAccepted &&
      (result.status === "failed" || result.status === "blocked" || result.status === "partial") ? (
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={isBusy}
            data-testid={`campaign-retry-chapter-${result.chapterNumber}`}
            onClick={() => onRetryChapter(result.chapterNumber)}
            className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-foreground hover:bg-accent disabled:opacity-40"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            {t("components.novelB.campaignDashboardDialog.retryChapter")}
          </button>
          <button
            type="button"
            disabled={isBusy}
            data-testid={`campaign-resume-from-${result.chapterNumber}`}
            onClick={() => onResumeFromChapter(result.chapterNumber)}
            className="inline-flex items-center gap-1 rounded border border-primary/50 px-1.5 py-0.5 text-[11px] text-primary hover:bg-accent disabled:opacity-40"
          >
            <Play className="h-3 w-3" aria-hidden="true" />
            {t("components.novelB.campaignDashboardDialog.resumeFromChapter")}
          </button>
        </div>
      ) : null}
    </>
  )
}

function CampaignChapterDetailPanel({ result, panelId }: { result: CampaignChapterResult; panelId: string }) {
  const { t } = useTranslation()
  return (
    <div id={panelId} role="region" aria-label={t("components.novelB.campaignDashboardDialog.chapterDetailAria", { chapter: result.chapterNumber })} className="mt-1 space-y-2 p-2.5 rounded bg-muted/40 border text-xs text-muted-foreground font-sans max-h-60 overflow-y-auto leading-relaxed">
      {result.error ? (
        <div
          role="alert"
          data-testid={`campaign-chapter-error-${result.chapterNumber}`}
          className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive"
        >
          {t("components.novelB.campaignDashboardDialog.failureReason", { error: result.error })}
        </div>
      ) : null}
      {result.decisionGates ? (
        <div
          data-testid={`campaign-chapter-gates-${result.chapterNumber}`}
          className="flex flex-wrap items-center gap-2 rounded border border-border/60 bg-background/70 px-2 py-1"
        >
          <span className="font-medium text-foreground">
            {t("campaign.dialog.gateSummary", {
              verdict: t(GATE_VERDICT_LABEL_KEYS[result.decisionGates.overall]),
            })}
          </span>
          <span>
            {t("campaign.dialog.gateConsistency", {
              verdict: t(GATE_VERDICT_LABEL_KEYS[result.decisionGates.consistency.verdict]),
              count: result.decisionGates.consistency.findings.length,
            })}
          </span>
          <span>
            {t("campaign.dialog.gateAntiAi", {
              verdict: t(GATE_VERDICT_LABEL_KEYS[result.decisionGates.anti_ai.verdict]),
              count: result.decisionGates.anti_ai.findings.length,
            })}
          </span>
          <span>
            {t("campaign.dialog.gateQuality", {
              verdict: t(GATE_VERDICT_LABEL_KEYS[result.decisionGates.quality.verdict]),
              count: result.decisionGates.quality.findings.length,
            })}
          </span>
        </div>
      ) : null}
      {result.reviewResults.length > 0 ? (
        <ul data-testid={`campaign-chapter-findings-${result.chapterNumber}`} className="space-y-1 rounded border border-border/60 bg-background/70 p-2">
          {result.reviewResults.map((finding, idx) => (
            <li key={`${result.chapterNumber}-finding-${idx}`}>
              <span className="mr-1 font-medium uppercase text-foreground">[{finding.severity}]</span>
              <span className="text-foreground">{finding.message}</span>
              {finding.suggestion ? <span className="ml-1 text-success-foreground">{t("components.novelB.campaignDashboardDialog.suggestion", { suggestion: finding.suggestion })}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="whitespace-pre-wrap">
        {result.content ? result.content.slice(0, 500) + (result.content.length > 500 ? "..." : "") : t("components.novelB.campaignDashboardDialog.emptyContent")}
      </div>
    </div>
  )
}

function CampaignChapterRow({
  result,
  isExpanded,
  isBusy,
  onToggleExpand,
  onRetryChapter,
  onResumeFromChapter,
}: {
  result: CampaignChapterResult
  isExpanded: boolean
  isBusy: boolean
  onToggleExpand: () => void
  onRetryChapter: (chapterNumber: number) => void
  onResumeFromChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  const chapterDetailPanelId = `campaign-chapter-detail-${result.chapterNumber}`
  return (
    <div className="p-3 text-xs flex flex-col gap-2 hover:bg-muted/20">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="font-bold text-foreground">{t("components.novelB.campaignDashboardDialog.chapterLabel", { chapter: result.chapterNumber })}</span>
          <span className="text-muted-foreground">{result.title || t("components.novelB.campaignDashboardDialog.defaultDraftTitle")}</span>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-muted-foreground font-mono">{t("components.novelB.campaignDashboardDialog.wordCount", { count: result.wordCount.toLocaleString() })}</span>

          <CampaignChapterStatusBadges
            result={result}
            isBusy={isBusy}
            onRetryChapter={onRetryChapter}
            onResumeFromChapter={onResumeFromChapter}
          />

          <button
            type="button"
            aria-label={isExpanded ? t("components.novelB.campaignDashboardDialog.collapseChapterDetailAria", { chapter: result.chapterNumber }) : t("components.novelB.campaignDashboardDialog.expandChapterDetailAria", { chapter: result.chapterNumber })}
            aria-expanded={isExpanded}
            aria-controls={chapterDetailPanelId}
            onClick={onToggleExpand}
            className="p-1 text-muted-foreground hover:text-foreground"
          >
            {isExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {/* 展开查看错误原因、门控结论、审稿明细与正文选段 */}
      {isExpanded && <CampaignChapterDetailPanel result={result} panelId={chapterDetailPanelId} />}
    </div>
  )
}

function CampaignResultsSection({
  startChapter,
  chapterCount,
  chapterResults,
  expandedChapter,
  isBusy,
  onToggleExpandedChapter,
  onRetryChapter,
  onResumeFromChapter,
}: {
  startChapter: number
  chapterCount: number
  chapterResults: CampaignChapterResult[]
  expandedChapter: number | null
  isBusy: boolean
  onToggleExpandedChapter: (chapterNumber: number) => void
  onRetryChapter: (chapterNumber: number) => void
  onResumeFromChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex-1 min-h-0 overflow-y-auto border rounded-lg divide-y bg-background/50">
      {chapterResults.length === 0 ? (
        <div className="flex flex-col items-center justify-center p-10 text-center gap-2 text-muted-foreground">
          <Sparkles className="h-8 w-8 text-primary/40" />
          <p className="text-xs">
            {t("components.novelB.campaignDashboardDialog.emptyPrompt", { start: startChapter, end: startChapter + chapterCount - 1 })}
          </p>
        </div>
      ) : (
        chapterResults.map((result) => (
          <CampaignChapterRow
            key={result.chapterNumber}
            result={result}
            isExpanded={expandedChapter === result.chapterNumber}
            isBusy={isBusy}
            onToggleExpand={() => onToggleExpandedChapter(result.chapterNumber)}
            onRetryChapter={onRetryChapter}
            onResumeFromChapter={onResumeFromChapter}
          />
        ))
      )}
    </div>
  )
}

function CampaignPersistedDraftsSection({
  persistedDrafts,
  isBusy,
  acceptingDraftId,
  onAcceptDraft,
}: {
  persistedDrafts: ChapterDraft[]
  isBusy: boolean
  acceptingDraftId: string | null
  onAcceptDraft: (draft: ChapterDraft) => void
}) {
  const { t } = useTranslation()
  if (persistedDrafts.length === 0) return null

  return (
    <div data-testid="campaign-persisted-drafts-section" className="border rounded-lg bg-background/50 divide-y max-h-48 overflow-y-auto">
      <div className="px-3 py-1.5 text-xs font-medium text-muted-foreground bg-muted/30">
        {t("components.novelB.campaignDashboardDialog.persistedDraftsHeader", { count: persistedDrafts.length })}
      </div>
      {persistedDrafts.map((draft) => {
        const gateStatus = getDraftGateStatus(draft)
        const draftWords = draft.content.replace(/\s/g, "").length
        const canAdopt = gateStatus === "passed" && !isBusy
        return (
          <div
            key={draft.id}
            data-testid={`campaign-persisted-draft-${draft.id}`}
            className="p-2.5 text-xs flex items-center justify-between gap-2 hover:bg-muted/20"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-medium text-foreground truncate">{draft.chapterName}</span>
              <span
                data-testid={`campaign-persisted-draft-gate-${draft.id}`}
                data-gate-status={gateStatus}
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${PERSISTED_GATE_BADGE_CLASSES[gateStatus]}`}
              >
                {t(PERSISTED_GATE_BADGE_KEYS[gateStatus])}
              </span>
              <span data-testid={`campaign-persisted-draft-words-${draft.id}`} className="text-muted-foreground font-mono">
                {t("components.novelB.campaignDashboardDialog.wordCount", { count: draftWords.toLocaleString() })}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canAdopt}
              data-testid={`campaign-persisted-draft-accept-${draft.id}`}
              onClick={() => onAcceptDraft(draft)}
              className="h-7 px-2 text-xs shrink-0"
            >
              {acceptingDraftId === draft.id ? t("components.novelB.campaignDashboardDialog.adoptingDraft") : t("components.novelB.campaignDashboardDialog.adoptDraft")}
            </Button>
          </div>
        )
      })}
    </div>
  )
}

function CampaignSummaryBanners({
  acceptResult,
  chapterCount,
  totalWords,
  readyCount,
}: {
  acceptResult: BatchAcceptResult | null
  chapterCount: number
  totalWords: number
  readyCount: number
}) {
  const { t } = useTranslation()
  return (
    <>
      {/* 批量验收结果横幅 */}
      {acceptResult && (
        <div className="flex items-center gap-2 text-xs px-3 py-2 bg-success/10 text-success-foreground rounded border border-success/40">
          <CheckCheck className="h-4 w-4 shrink-0 text-success" />
          <span>
            {acceptResult.ingestedCount > 0
              ? t("campaign.dialog.acceptSuccessWithMemory", {
                  accepted: acceptResult.acceptedCount,
                  ingested: acceptResult.ingestedCount,
                })
              : t("campaign.dialog.acceptSuccess", {
                  accepted: acceptResult.acceptedCount,
                })}
          </span>
        </div>
      )}

      {/* 统计状态条 */}
      {chapterCount > 0 && (
        <div className="flex items-center justify-between text-xs px-2 py-1 bg-muted/30 rounded border">
          <span className="text-muted-foreground">
            {t("components.novelB.campaignDashboardDialog.campaignStats", { chapters: chapterCount, words: totalWords.toLocaleString() })}
          </span>
          <span className="font-medium text-foreground">
            {t("components.novelB.campaignDashboardDialog.promotableDraftsLabel")}<strong className="text-success-foreground">{readyCount}</strong> {t("components.novelB.campaignDashboardDialog.chaptersUnit")}
          </span>
        </div>
      )}
    </>
  )
}

function CampaignDialogFooter({
  isRunning,
  isCancelling,
  isBusy,
  isAccepting,
  readyCount,
  onCancel,
  onStart,
  onClose,
  onBatchAccept,
}: {
  isRunning: boolean
  isCancelling: boolean
  isBusy: boolean
  isAccepting: boolean
  readyCount: number
  onCancel: () => void
  onStart: () => void
  onClose: () => void
  onBatchAccept: () => void
}) {
  const { t } = useTranslation()
  return (
    <DialogFooter className="mt-2 flex items-center justify-between sm:justify-between w-full">
      <div>
        {isRunning ? (
          <Button variant="destructive" size="sm" disabled={isCancelling} onClick={onCancel} className="gap-1.5">
            {isCancelling ? <Loader2 className="h-4 w-4 animate-spin shrink-0" /> : <Square className="h-4 w-4 shrink-0" />}
            {isCancelling ? t("components.novelB.campaignDashboardDialog.cancellingCampaign") : t("components.novelB.campaignDashboardDialog.stopCampaign")}
          </Button>
        ) : (
          <Button variant="default" size="sm" disabled={isBusy} onClick={onStart} className="gap-1.5">
            <Flame className="h-4 w-4 shrink-0" />
            {t("components.novelB.campaignDashboardDialog.startCampaign")}
          </Button>
        )}
      </div>

      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" onClick={onClose} disabled={isBusy}>
          {t("common.close")}
        </Button>
        <Button variant="default" size="sm" onClick={onBatchAccept} disabled={readyCount === 0 || isBusy} className="gap-1.5">
          {isAccepting ? <Loader2 className="h-4 w-4 animate-spin shrink-0" /> : <CheckCheck className="h-4 w-4 shrink-0" />}
          {isAccepting
            ? t("campaign.dialog.accepting")
            : t("campaign.dialog.batchAccept", {
                count: readyCount,
              })}
        </Button>
      </div>
    </DialogFooter>
  )
}

export function CampaignDashboardDialog({ open, onOpenChange }: CampaignDashboardDialogProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)

  const state = useCampaignState()
  const runner = useCampaignRunner(
    project,
    llmConfig,
    novelConfig,
    setFileTree,
    bumpDataVersion,
    state,
    CAMPAIGN_RUN_MESSAGES,
  )
  const readyItems = filterAcceptableChapters(state.campaignReport?.results ?? state.chapterResults)
  const isBusy = runner.isRunning || runner.isCancelling || state.isAccepting || state.acceptingDraftId !== null

  useCampaignDialogSync(open, project, runner.isRunning, state)

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen && isBusy) return
    if (!nextOpen) state.setConfirmCruiseAutoAccept(false)
    onOpenChange(nextOpen)
  }

  function handleBatchAccept() {
    if (!project || state.isAccepting || runner.isRunning || runner.isCancelling) return
    return executeBatchAccept({ project, llmConfig, novelConfig, readyItems, state, setFileTree, bumpDataVersion })
  }

  function handleAcceptPersistedDraft(draft: ChapterDraft) {
    if (!project || isBusy) return
    return executeAcceptPersistedDraft({ project, draft, state, setFileTree, bumpDataVersion })
  }

  const readyCount = readyItems.length
  const totalWords = state.chapterResults.reduce((acc, r) => acc + r.wordCount, 0)

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent showCloseButton={!isBusy} className="max-w-2xl max-h-[90vh] flex flex-col p-6">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <Flame className="h-5 w-5 text-kind-orange" />
            <DialogTitle>{t("campaign.dialog.title")}</DialogTitle>
          </div>
          <DialogDescription>
            {t("campaign.dialog.description")}
          </DialogDescription>
        </DialogHeader>

        {/* 顶部参数配置区 */}
        <CampaignConfigPanel state={state} disabled={isBusy} />

        {/* 推进状态条 */}
        {(runner.isRunning || state.progressMessage) && (
          <div className="flex items-center justify-between text-xs px-1 text-muted-foreground">
            <div className="flex items-center gap-2">
              {runner.isRunning && <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />}
              <span>{state.progressMessage}</span>
            </div>
            {runner.isRunning && (
              <span className="font-mono">{t("components.novelB.campaignDashboardDialog.progressChapters", { current: runner.activeChapterIndex, total: runner.activeRunTotal || state.chapterCount })}</span>
            )}
          </div>
        )}

        {/* 章节生成卡片列表 */}
        <CampaignResultsSection
          startChapter={state.startChapter}
          chapterCount={state.chapterCount}
          chapterResults={state.chapterResults}
          expandedChapter={state.expandedChapter}
          isBusy={isBusy}
          onToggleExpandedChapter={(n) => state.setExpandedChapter(state.expandedChapter === n ? null : n)}
          onRetryChapter={(n) => void runner.handleRetrySingleChapter(n)}
          onResumeFromChapter={(n) => void runner.handleResumeFromChapter(n)}
        />

        {/* 磁盘待审战役草稿列表（.qm-drafts/ 持久化回读，严格 Draft-first 采纳） */}
        <CampaignPersistedDraftsSection
          persistedDrafts={state.persistedDrafts}
          isBusy={isBusy}
          acceptingDraftId={state.acceptingDraftId}
          onAcceptDraft={(draft) => void handleAcceptPersistedDraft(draft)}
        />

        <CampaignSummaryBanners
          acceptResult={state.acceptResult}
          chapterCount={state.chapterResults.length}
          totalWords={totalWords}
          readyCount={readyCount}
        />

        {/* 底部操作栏 */}
        <CampaignDialogFooter
          isRunning={runner.isRunning}
          isCancelling={runner.isCancelling}
          isBusy={isBusy}
          isAccepting={state.isAccepting}
          readyCount={readyCount}
          onCancel={runner.handleCancelCampaign}
          onStart={() => void runner.handleStartCampaign()}
          onClose={() => handleDialogOpenChange(false)}
          onBatchAccept={() => void handleBatchAccept()}
        />
      </DialogContent>
    </Dialog>
  )
}
