// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, Check, Eye, Loader2, Scissors, ShieldCheck, Sparkles, Undo2 } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { useWikiStore } from "@/stores/wiki-store"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import {
  executeChapterSliceToDrafts,
  planChapterSliceDrafts,
  suggestCliffhangerCuts,
  undoChapterSliceDrafts,
  type ChapterSlicePlan,
  type CliffhangerCutPlanOption,
  type ExecuteChapterSliceResult,
} from "@/lib/novel/planning"

export interface CliffhangerSlicerDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialText?: string
  defaultStartChapter?: number
  sourceLabel?: string
  parentDraftId?: string
  onSliced?: (result: ExecuteChapterSliceResult) => void
}

const parsePositiveInt = (raw: string, fallback: number) => {
  const n = Number.parseInt(raw, 10)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function CorridorSettingsGrid(props: {
  startChapter: number; targetChars: number; minChars: number; maxChars: number
  onStartChapterChange: (v: number) => void; onTargetCharsChange: (v: number) => void
  onMinCharsChange: (v: number) => void; onMaxCharsChange: (v: number) => void
}) {
  const { t } = useTranslation()
  const fields = [
    { key: "startChapter", label: t("cliffhangerSlicer.startChapter"), min: 1, val: props.startChapter, fb: 1, onChange: props.onStartChapterChange },
    { key: "targetChars", label: t("cliffhangerSlicer.targetChars"), min: 200, val: props.targetChars, fb: 3000, onChange: props.onTargetCharsChange },
    { key: "minChars", label: t("cliffhangerSlicer.minChars"), min: 100, val: props.minChars, fb: 2200, onChange: props.onMinCharsChange },
    { key: "maxChars", label: t("cliffhangerSlicer.maxChars"), min: 200, val: props.maxChars, fb: 4200, onChange: props.onMaxCharsChange },
  ]
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
      {fields.map((f) => (
        <label key={f.key} className="flex flex-col gap-1">
          <span className="text-muted-foreground">{f.label}</span>
          <Input type="number" min={f.min} aria-label={f.label} value={f.val} onChange={(e) => f.onChange(parsePositiveInt(e.target.value, f.fb))} />
        </label>
      ))}
    </div>
  )
}

function CutPlanOptionList({ plans, selectedPlanId, onSelect }: {
  plans: readonly CliffhangerCutPlanOption[]; selectedPlanId: string | null; onSelect: (planId: string) => void
}) {
  const { t } = useTranslation()
  if (plans.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-4 text-xs text-muted-foreground">
        {t("cliffhangerSlicer.noPlanHint")}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2" data-testid="cliffhanger-plan-list">
      {plans.map((plan) => {
        const active = plan.planId === selectedPlanId
        const uniqueSignals = [...new Set(plan.cuts.flatMap((c) => c.signals.map((s) => s.label)))]
        const allFlags = plan.cuts.flatMap((c) => c.redFlags.map((f) => `${f.label}(${f.evidence})`))
        return (
          <button
            key={plan.planId}
            type="button"
            onClick={() => onSelect(plan.planId)}
            aria-pressed={active}
            className={`w-full rounded-lg border p-3 text-left text-xs transition-colors ${active ? "border-primary bg-primary/5" : "border-border bg-background hover:bg-muted/40"}`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-foreground">
                {t("cliffhangerSlicer.planLabel", { rank: plan.rank, chapters: plan.chapterCount })}
              </span>
              <div className="flex items-center gap-2 font-mono">
                <span className="rounded bg-primary/10 px-1.5 py-0.5 text-primary font-semibold">
                  {t("cliffhangerSlicer.scoreBadge", { score: plan.score })}
                </span>
                {plan.redFlagCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded bg-destructive/10 px-1.5 py-0.5 text-destructive">
                    <AlertTriangle className="h-3 w-3" />
                    {t("cliffhangerSlicer.redFlagCount", { count: plan.redFlagCount })}
                  </span>
                )}
              </div>
            </div>
            <div className="mt-1.5 text-muted-foreground">
              {t("cliffhangerSlicer.sliceSizes", { sizes: plan.sliceCharCounts.map((n) => t("cliffhangerSlicer.charUnit", { count: n })).join(" / ") })}
            </div>
            {uniqueSignals.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {uniqueSignals.map((sig) => (
                  <span key={sig} className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[0.6875rem] text-emerald-700 dark:text-emerald-300">
                    <Sparkles className="h-3 w-3" />
                    {sig}
                  </span>
                ))}
              </div>
            )}
            {allFlags.length > 0 && (
              <div className="mt-1.5 text-[0.6875rem] text-destructive">
                {t("cliffhangerSlicer.redFlagsLine", { flags: allFlags.slice(0, 3).join("；") })}
              </div>
            )}
          </button>
        )
      })}
    </div>
  )
}

function SliceDryRunPreview({ plan }: { plan: ChapterSlicePlan | null }) {
  const { t } = useTranslation()
  if (!plan || plan.slices.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-4 text-xs text-muted-foreground">
        {t("cliffhangerSlicer.emptyPreview")}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2" data-testid="cliffhanger-dryrun-preview">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          {t("cliffhangerSlicer.previewSummary", {
            count: plan.sliceCount, start: plan.startChapterNumber, end: plan.endChapterNumber,
          })}
        </span>
        {plan.warningCount > 0 && (
          <span className="text-destructive font-medium">
            {t("cliffhangerSlicer.warningCount", { count: plan.warningCount })}
          </span>
        )}
      </div>
      <div className="max-h-56 overflow-y-auto divide-y rounded-lg border bg-background/60">
        {plan.slices.map((slice) => (
          <div key={slice.chapterNumber} className="p-2.5 text-xs flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">{slice.chapterName}</span>
              <span className={`font-mono ${slice.withinCorridor ? "text-emerald-700 dark:text-emerald-300" : "text-destructive"}`}>
                {slice.cutAfter
                  ? t("cliffhangerSlicer.sliceScoreSuffix", { chars: slice.charCount, score: slice.cutAfter.score })
                  : t("cliffhangerSlicer.sliceLastChapterSuffix", { chars: slice.charCount })}
              </span>
            </div>
            <p className="text-muted-foreground line-clamp-1">
              {t("cliffhangerSlicer.tailLabel", { text: slice.tailExcerpt })}
            </p>
            {slice.cutAfter && slice.cutAfter.signals.length > 0 && (
              <div className="text-[0.6875rem] text-emerald-700 dark:text-emerald-300">
                {slice.cutAfter.signals.map((s) => `${s.label}(${s.evidence})`).join(" · ")}
              </div>
            )}
            {slice.cutAfter && slice.cutAfter.redFlags.length > 0 && (
              <div className="text-[0.6875rem] text-destructive">
                {slice.cutAfter.redFlags.map((f) => `${f.label}(${f.evidence})`).join(" · ")}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function SliceExecutionBanner({ execution, undoDone, isUndoing, onUndo }: {
  execution: ExecuteChapterSliceResult; undoDone: boolean; isUndoing: boolean; onUndo: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs" data-testid="cliffhanger-execution-banner">
      <div className="flex flex-col gap-0.5">
        <span className="font-medium text-emerald-800 dark:text-emerald-200">
          {undoDone
            ? t("cliffhangerSlicer.undoneBanner", { count: execution.createdDraftIds.length })
            : t("cliffhangerSlicer.writtenBanner", { count: execution.createdDraftIds.length, batchId: execution.sliceBatchId ?? "" })}
        </span>
        {execution.lineage && (
          <span className="font-mono text-[0.6875rem] text-muted-foreground">SHA-256: {execution.lineage.sourceSha256.slice(0, 16)}</span>
        )}
      </div>
      <Button type="button" variant="outline" size="sm" disabled={isUndoing || undoDone} onClick={onUndo} className="gap-1.5">
        {isUndoing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Undo2 className="h-3.5 w-3.5" />}
        {undoDone ? t("cliffhangerSlicer.undoDoneBtn") : t("cliffhangerSlicer.undoBtn")}
      </Button>
    </div>
  )
}

async function runSliceWriteAction(params: {
  projectPath: string; sourceText: string; cutParagraphIndices: readonly number[]; startChapterNumber: number
  targetChars: number; minChars: number; maxChars: number; sourceLabel?: string; parentDraftId?: string
  t: (key: string, opts: Record<string, unknown>) => string; onSuccess: (result: ExecuteChapterSliceResult) => void
}) {
  try {
    const result = await executeChapterSliceToDrafts({
      projectPath: params.projectPath, sourceText: params.sourceText, cutParagraphIndices: params.cutParagraphIndices,
      startChapterNumber: params.startChapterNumber, targetChars: params.targetChars, minChars: params.minChars,
      maxChars: params.maxChars, sourceLabel: params.sourceLabel, parentDraftId: params.parentDraftId, dryRun: false, confirmed: true,
    })
    toast.success(params.t("cliffhangerSlicer.toastWriteSuccess", { count: result.createdDraftIds.length }))
    params.onSuccess(result)
  } catch (err) {
    toast.error(params.t("cliffhangerSlicer.toastWriteError", { error: toErrorMessage(err) }))
  }
}

async function runSliceUndoAction(params: {
  projectPath: string; execution: ExecuteChapterSliceResult
  t: (key: string, opts: Record<string, unknown>) => string; onArchivedAll: () => void
}) {
  try {
    const res = await undoChapterSliceDrafts({
      projectPath: params.projectPath, draftIds: params.execution.createdDraftIds, sliceBatchId: params.execution.sliceBatchId ?? undefined,
    })
    if (res.allArchived) {
      params.onArchivedAll()
      toast.success(params.t("cliffhangerSlicer.toastUndoSuccess", { count: res.archivedDraftIds.length }))
    } else {
      toast.error(params.t("cliffhangerSlicer.toastUndoPartial", { archived: res.archivedDraftIds.length, failed: res.failedDrafts.length }))
    }
  } catch (err) {
    toast.error(params.t("cliffhangerSlicer.toastUndoError", { error: toErrorMessage(err) }))
  }
}

function useCliffhangerSlicerController(opts: {
  open: boolean; initialText: string; defaultStartChapter: number; sourceLabel?: string; parentDraftId?: string
  onSliced?: (result: ExecuteChapterSliceResult) => void
}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const [sourceText, setSourceText] = useState(opts.initialText)
  const [startChapter, setStartChapter] = useState(Math.max(1, opts.defaultStartChapter))
  const [targetChars, setTargetChars] = useState(3000)
  const [minChars, setMinChars] = useState(2200)
  const [maxChars, setMaxChars] = useState(4200)
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null)
  const [previewExpanded, setPreviewExpanded] = useState(true)
  const [confirmedWrite, setConfirmedWrite] = useState(false)
  const [isExecuting, setIsExecuting] = useState(false)
  const [isUndoing, setIsUndoing] = useState(false)
  const [lastExecution, setLastExecution] = useState<ExecuteChapterSliceResult | null>(null)
  const [undoDone, setUndoDone] = useState(false)

  useEffect(() => {
    if (!opts.open) return
    if (opts.initialText) setSourceText(opts.initialText)
    setStartChapter(Math.max(1, opts.defaultStartChapter))
  }, [opts.open, opts.initialText, opts.defaultStartChapter])

  const suggestion = useMemo(() => suggestCliffhangerCuts({ sourceText, targetChars, minChars, maxChars, topK: 3 }), [sourceText, targetChars, minChars, maxChars])
  const activePlan = useMemo(() => suggestion.plans.find((p) => p.planId === selectedPlanId) ?? suggestion.plans[0] ?? null, [suggestion.plans, selectedPlanId])
  const dryRunPlan = useMemo<ChapterSlicePlan | null>(
    () => (suggestion.totalChars === 0 ? null : planChapterSliceDrafts({ sourceText, cutParagraphIndices: activePlan?.cutParagraphIndices ?? [], startChapterNumber: startChapter, targetChars, minChars, maxChars })),
    [suggestion.totalChars, sourceText, activePlan, startChapter, targetChars, minChars, maxChars],
  )

  async function handleExecuteWrite() {
    if (!project || !dryRunPlan || !confirmedWrite) return
    setIsExecuting(true)
    try {
      await runSliceWriteAction({
        projectPath: project.path, sourceText, cutParagraphIndices: dryRunPlan.cutParagraphIndices,
        startChapterNumber: startChapter, targetChars, minChars, maxChars, sourceLabel: opts.sourceLabel,
        parentDraftId: opts.parentDraftId, t,
        onSuccess: (result) => { setLastExecution(result); setUndoDone(false); setConfirmedWrite(false); opts.onSliced?.(result) },
      })
    } finally { setIsExecuting(false) }
  }

  async function handleUndoLastSlice() {
    if (!project || !lastExecution || lastExecution.createdDraftIds.length === 0 || undoDone) return
    setIsUndoing(true)
    try {
      await runSliceUndoAction({ projectPath: project.path, execution: lastExecution, t, onArchivedAll: () => setUndoDone(true) })
    } finally { setIsUndoing(false) }
  }

  return {
    sourceText, setSourceText, startChapter, setStartChapter, targetChars, setTargetChars,
    minChars, setMinChars, maxChars, setMaxChars, setSelectedPlanId, previewExpanded, setPreviewExpanded,
    confirmedWrite, setConfirmedWrite, isExecuting, isUndoing, lastExecution, undoDone,
    suggestion, activePlan, dryRunPlan, handleExecuteWrite, handleUndoLastSlice,
    canWrite: Boolean(project && dryRunPlan && dryRunPlan.slices.length > 0 && confirmedWrite && !isExecuting),
  }
}

export function CliffhangerSlicerDialog({ open, onOpenChange, initialText = "", defaultStartChapter = 1, sourceLabel, parentDraftId, onSliced }: CliffhangerSlicerDialogProps) {
  const { t } = useTranslation()
  const ctrl = useCliffhangerSlicerController({ open, initialText, defaultStartChapter, sourceLabel, parentDraftId, onSliced })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[88vh] flex flex-col p-6">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <Scissors className="h-5 w-5 text-primary" />
            <DialogTitle>{t("cliffhangerSlicer.title")}</DialogTitle>
          </div>
          <DialogDescription>
            {t("cliffhangerSlicer.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-3 py-1 pr-1">
          <CorridorSettingsGrid
            startChapter={ctrl.startChapter} targetChars={ctrl.targetChars} minChars={ctrl.minChars} maxChars={ctrl.maxChars}
            onStartChapterChange={(v) => { ctrl.setStartChapter(v); ctrl.setConfirmedWrite(false) }}
            onTargetCharsChange={(v) => { ctrl.setTargetChars(v); ctrl.setConfirmedWrite(false) }}
            onMinCharsChange={(v) => { ctrl.setMinChars(v); ctrl.setConfirmedWrite(false) }}
            onMaxCharsChange={(v) => { ctrl.setMaxChars(v); ctrl.setConfirmedWrite(false) }}
          />
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{t("cliffhangerSlicer.inputLabel")}</span>
              <span>{t("cliffhangerSlicer.metricsLine", { chars: ctrl.suggestion.totalChars, paragraphs: ctrl.suggestion.paragraphCount, ms: ctrl.suggestion.elapsedMs })}</span>
            </div>
            <Textarea
              rows={5}
              value={ctrl.sourceText}
              onChange={(e) => { ctrl.setSourceText(e.target.value); ctrl.setSelectedPlanId(null); ctrl.setConfirmedWrite(false) }}
              placeholder={t("cliffhangerSlicer.inputPlaceholder")}
              className="max-h-40 overflow-y-auto text-xs leading-relaxed"
            />
          </div>
          {ctrl.suggestion.notes.length > 0 && (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">{ctrl.suggestion.notes.join(" ")}</div>
          )}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">{t("cliffhangerSlicer.topKTitle")}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => ctrl.setPreviewExpanded((v) => !v)} className="h-7 gap-1 text-xs">
                <Eye className="h-3.5 w-3.5" />
                {ctrl.previewExpanded ? t("cliffhangerSlicer.hideDryRunPreview") : t("cliffhangerSlicer.showDryRunPreview")}
              </Button>
            </div>
            <CutPlanOptionList plans={ctrl.suggestion.plans} selectedPlanId={ctrl.activePlan?.planId ?? null} onSelect={(planId) => { ctrl.setSelectedPlanId(planId); ctrl.setConfirmedWrite(false) }} />
          </div>
          {ctrl.previewExpanded && <SliceDryRunPreview plan={ctrl.dryRunPlan} />}
          <label className="flex items-start gap-2 rounded-lg border bg-muted/20 p-3 text-xs cursor-pointer">
            <input type="checkbox" checked={ctrl.confirmedWrite} onChange={(e) => ctrl.setConfirmedWrite(e.target.checked)} className="mt-0.5 rounded border-border text-primary focus:ring-primary" />
            <span className="flex items-center gap-1.5 text-foreground">
              <ShieldCheck className="h-4 w-4 text-primary shrink-0" />
              {t("cliffhangerSlicer.confirmCheckbox")}
            </span>
          </label>
          {ctrl.lastExecution?.written && (
            <SliceExecutionBanner execution={ctrl.lastExecution} undoDone={ctrl.undoDone} isUndoing={ctrl.isUndoing} onUndo={ctrl.handleUndoLastSlice} />
          )}
        </div>

        <DialogFooter className="mt-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={ctrl.isExecuting}>
            {t("common.close")}
          </Button>
          <Button type="button" onClick={ctrl.handleExecuteWrite} disabled={!ctrl.canWrite} className="gap-1.5">
            {ctrl.isExecuting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            {ctrl.isExecuting ? t("cliffhangerSlicer.writingBtn") : t("cliffhangerSlicer.writeDraftsBtn", { count: ctrl.dryRunPlan?.sliceCount ?? 0 })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
