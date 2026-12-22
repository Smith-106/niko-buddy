// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Wand2,
  Sparkles,
  Loader2,
  CheckCircle2,
  BookOpen,
  Users,
  Compass,
  Layers,
  Flame,
  ShieldCheck,
  Settings as SettingsIcon,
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
import { Textarea } from "@/components/ui/textarea"
import { useWikiStore } from "@/stores/wiki-store"
import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { planIncubatorFormalFiles, runEndToEndAutonomousNovelProduction } from "@/lib/novel/control-plane"
import type { NovelIncubatorResult, CampaignReport } from "@/lib/novel/control-plane"
import { assessLlmHealth } from "@/lib/llm-health"
import { formatOperationError } from "@/lib/format-operation-error"

interface AutonomousIncubatorDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSuccess?: (result: { incubation: NovelIncubatorResult; campaign?: CampaignReport }) => void
}

const STAGES = [
  { key: "soul-doc", labelKey: "novel.incubator.stageSoulDoc", icon: BookOpen },
  { key: "world-blueprint", labelKey: "novel.incubator.stageWorldBlueprint", icon: Compass },
  { key: "characters", labelKey: "novel.incubator.stageCharacters", icon: Users },
  { key: "outline", labelKey: "novel.incubator.stageOutline", icon: Sparkles },
  { key: "unpack-chapters", labelKey: "novel.incubator.stageUnpackChapters", icon: Layers },
  { key: "framework-binding", labelKey: "novel.incubator.stageFrameworkBinding", icon: Compass },
]

function IncubatorLlmGuardAlert({
  error,
  llmBlocked,
  llmHealth,
  onConfigureLlm,
  onUseAcp,
  t,
}: {
  error: string | null
  llmBlocked: boolean
  llmHealth: ReturnType<typeof assessLlmHealth>
  onConfigureLlm: () => void
  onUseAcp: () => void
  t: ReturnType<typeof useTranslation>["t"]
}) {
  return (
    <div
      role="alert"
      data-testid="incubator-llm-guard-alert"
      className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs"
    >
      <p className="font-medium text-warning-foreground">
        {error ?? t(llmHealth.labelKey, { defaultValue: llmHealth.label })}
      </p>
      {llmBlocked && llmHealth.nextStep && !error && (
        <p className="text-muted-foreground">
          {llmHealth.nextStepKey ? t(llmHealth.nextStepKey, { defaultValue: llmHealth.nextStep }) : llmHealth.nextStep}
        </p>
      )}
      {llmBlocked && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="incubator-configure-llm"
            onClick={onConfigureLlm}
          >
            <SettingsIcon className="mr-1 h-3.5 w-3.5" />
            {t("novel.incubator.configureLlm")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="incubator-use-acp"
            onClick={onUseAcp}
          >
            {t("novel.incubator.useAntigravityAcp")}
          </Button>
        </div>
      )}
    </div>
  )
}

function IncubatorProgressPanel({
  currentStage,
  progressMessage,
  t,
}: {
  currentStage: string
  progressMessage: string
  t: ReturnType<typeof useTranslation>["t"]
}) {
  return (
    <div className="flex flex-col gap-2 p-3 rounded-lg border bg-kind-purple/5 border-kind-purple/20">
      <div className="flex items-center justify-between text-xs text-kind-purple dark:text-kind-purple font-medium">
        <div className="flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{progressMessage}</span>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 mt-1">
        {STAGES.map((st, i) => {
          const isDone = STAGES.findIndex((s) => s.key === currentStage) > i || currentStage === "complete"
          const isCurrent = currentStage === st.key
          const Icon = st.icon
          return (
            <div
              key={st.key}
              className={`flex items-center gap-2 p-1.5 rounded text-xs border ${
                isDone
                  ? "bg-success/10 text-success-foreground border-success/40"
                  : isCurrent
                    ? "bg-kind-purple/10 text-kind-purple dark:text-kind-purple border-kind-purple/30 animate-pulse"
                    : "bg-muted/30 text-muted-foreground border-border/40"
              }`}
            >
              {isDone ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0" />
              ) : (
                <Icon className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="truncate">{t(st.labelKey)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function IncubatorFormalWriteNotice(props: {
  confirmFormalWrite: boolean
  setConfirmFormalWrite: (val: boolean) => void
  targetChapters: number
  isBusy: boolean
  t: ReturnType<typeof useTranslation>["t"]
}) {
  const plannedFiles = planIncubatorFormalFiles("", props.targetChapters)
  return (
    <div
      data-testid="incubator-draft-first-notice"
      data-planned-count={plannedFiles.length}
      className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs"
    >
      <label className="flex items-start gap-2 cursor-pointer">
        <input
          type="checkbox"
          data-testid="incubator-confirm-formal-write"
          checked={props.confirmFormalWrite}
          disabled={props.isBusy}
          onChange={(e) => props.setConfirmFormalWrite(e.target.checked)}
          className="mt-0.5 rounded border-border text-primary focus:ring-primary"
        />
        <span className="font-medium text-foreground flex items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 text-primary shrink-0" />
          {props.t("novel.incubator.confirmFormalWriteLabel")}
        </span>
      </label>
      <p className="text-muted-foreground pl-5">
        {props.confirmFormalWrite
          ? props.t("novel.incubator.confirmFormalWriteHint", {
              chapters: props.targetChapters,
            })
          : props.t(
              "novel.incubator.previewModeHint",
            )}
      </p>
    </div>
  )
}

function IncubatorFormBody(props: {
  idea: string
  setIdea: (val: string) => void
  title: string
  setTitle: (val: string) => void
  genre: string
  setGenre: (val: string) => void
  targetChapters: number
  setTargetChapters: (val: number) => void
  autoCruise: boolean
  setAutoCruise: (val: boolean) => void
  cruiseCount: number
  setCruiseCount: (val: number) => void
  confirmFormalWrite: boolean
  setConfirmFormalWrite: (val: boolean) => void
  isBusy: boolean
  isRunning: boolean
  currentStage: string
  progressMessage: string
  llmBlocked: boolean
  llmHealth: ReturnType<typeof assessLlmHealth>
  error: string | null
  onConfigureLlm: () => void
  onUseAcp: () => void
  t: ReturnType<typeof useTranslation>["t"]
}) {
  return (
    <div className="flex flex-col gap-4 py-2 overflow-y-auto">
      {(props.llmBlocked || props.error) && (
        <IncubatorLlmGuardAlert
          error={props.error}
          llmBlocked={props.llmBlocked}
          llmHealth={props.llmHealth}
          onConfigureLlm={props.onConfigureLlm}
          onUseAcp={props.onUseAcp}
          t={props.t}
        />
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="incubator-idea" className="text-xs font-semibold">
          {props.t("novel.incubator.ideaLabel")} <span className="text-destructive">*</span>
        </Label>
        <Textarea
          id="incubator-idea"
          rows={3}
          disabled={props.isBusy}
          value={props.idea}
          onChange={(e) => props.setIdea(e.target.value)}
          placeholder={props.t("novel.incubator.ideaPlaceholder")}
          className="text-xs resize-none"
        />
      </div>
      <div className="grid grid-cols-3 gap-3 p-3 rounded-lg border bg-muted/20 text-xs">
        <div className="flex flex-col gap-1">
          <Label htmlFor="incubator-title" className="text-xs text-muted-foreground">{props.t("novel.incubator.bookTitleLabel")}</Label>
          <Input
            id="incubator-title"
            disabled={props.isBusy}
            value={props.title}
            onChange={(e) => props.setTitle(e.target.value)}
            placeholder={props.t("novel.incubator.bookTitlePlaceholder")}
            className="h-8 text-xs"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="incubator-genre" className="text-xs text-muted-foreground">{props.t("novel.incubator.genreLabel")}</Label>
          <Input
            id="incubator-genre"
            disabled={props.isBusy}
            value={props.genre}
            onChange={(e) => props.setGenre(e.target.value)}
            placeholder={props.t("novel.incubator.genrePlaceholder")}
            className="h-8 text-xs"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="incubator-target-chapters" className="text-xs text-muted-foreground">{props.t("novel.incubator.targetChaptersLabel")}</Label>
          <Input
            id="incubator-target-chapters"
            type="number"
            min={1}
            max={50}
            disabled={props.isBusy}
            value={props.targetChapters}
            onChange={(e) => props.setTargetChapters(Math.max(1, Number.parseInt(e.target.value, 10) || 10))}
            className="h-8 text-xs"
          />
        </div>
      </div>
      <div className="flex items-center justify-between p-3 rounded-lg border bg-muted/10 text-xs">
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={props.autoCruise && props.confirmFormalWrite}
            disabled={props.isBusy || !props.confirmFormalWrite}
            onChange={(e) => props.setAutoCruise(e.target.checked)}
            className="rounded border-border text-primary focus:ring-primary"
          />
          <span className="font-medium text-foreground">{props.t("novel.incubator.autoCruiseLabel")}</span>
        </label>
        {props.autoCruise && props.confirmFormalWrite && (
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">{props.t("novel.incubator.cruisePrefix")}</span>
            <Input
              type="number"
              min={1}
              max={10}
              aria-label={props.t("novel.incubator.cruiseAriaLabel")}
              disabled={props.isBusy}
              value={props.cruiseCount}
              onChange={(e) => props.setCruiseCount(Math.max(1, Number.parseInt(e.target.value, 10) || 3))}
              className="w-16 h-7 text-xs"
            />
            <span className="text-muted-foreground">{props.t("novel.incubator.cruiseUnit")}</span>
          </div>
        )}
      </div>
      <IncubatorFormalWriteNotice
        confirmFormalWrite={props.confirmFormalWrite}
        setConfirmFormalWrite={props.setConfirmFormalWrite}
        targetChapters={props.targetChapters}
        isBusy={props.isBusy}
        t={props.t}
      />
      {props.isRunning && (
        <IncubatorProgressPanel currentStage={props.currentStage} progressMessage={props.progressMessage} t={props.t} />
      )}
    </div>
  )
}

function IncubatorResultReport({
  result,
  t,
}: {
  result: { incubation: NovelIncubatorResult; campaign?: CampaignReport }
  t: ReturnType<typeof useTranslation>["t"]
}) {
  return (
    <div className="flex flex-col gap-3 py-2 overflow-y-auto text-xs">
      <div className="flex items-center gap-2 p-3 bg-success/10 text-success-foreground rounded border border-success/40">
        <CheckCircle2 className="h-5 w-5 text-success shrink-0" />
        <div>
          <p className="font-semibold text-sm">{t("novel.incubator.resultTitle", { title: result.incubation.title })}</p>
          <p className="text-xs text-muted-foreground mt-0.5">{t("novel.incubator.resultSubtitle")}</p>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="p-3 rounded border bg-card flex flex-col gap-1.5">
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <Compass className="h-4 w-4 text-primary" /> {t("novel.incubator.resultWorldTitle")}
          </span>
          <p className="text-muted-foreground">{t("novel.incubator.resultGenre", { genre: result.incubation.genre })}</p>
          <p className="text-muted-foreground">{t("novel.incubator.resultAxioms")}</p>
        </div>
        <div className="p-3 rounded border bg-card flex flex-col gap-1.5">
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <Users className="h-4 w-4 text-primary" /> {t("novel.incubator.resultCharactersTitle")}
          </span>
          <p className="text-muted-foreground">
            {t("novel.incubator.resultCharactersCount", { count: result.incubation.characters.length })}
            <span className="inline-flex flex-wrap items-center gap-1">
              {result.incubation.characters?.map((c, i) => (
                <span
                  key={`${c.name}-${i}`}
                  className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                >
                  {c.name}
                </span>
              ))}
            </span>
          </p>
          <p className="text-muted-foreground">{t("novel.incubator.resultCharactersArchived")}</p>
        </div>
        <div className="p-3 rounded border bg-card flex flex-col gap-1.5">
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <Layers className="h-4 w-4 text-primary" /> {t("novel.incubator.resultSkeletonTitle")}
          </span>
          <p className="text-muted-foreground">{t("novel.incubator.resultSkeletonCount", { count: result.incubation.unpackedSkeletons.createdCount })}</p>
          <p className="text-muted-foreground">{t("novel.incubator.resultSkeletonStatus")}</p>
        </div>
        <div className="p-3 rounded border bg-card flex flex-col gap-1.5">
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <Sparkles className="h-4 w-4 text-primary" /> {t("novel.incubator.resultSimulationTitle")}
          </span>
          <p className="text-muted-foreground">{t("novel.incubator.resultSimulationBeats")}</p>
          <p className="text-muted-foreground">{t("novel.incubator.resultSimulationContext")}</p>
        </div>
      </div>
      {result.incubation.auditSummary && (
        <div
          data-testid="incubator-audit-summary"
          className="p-3 rounded border bg-muted/20 text-muted-foreground flex flex-col gap-1"
        >
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-primary" />
            {result.incubation.auditSummary.mode === "draft-preview"
              ? t("novel.incubator.auditModePreview")
              : t("novel.incubator.auditModeFormal")}
          </span>
          <span>
            {result.incubation.auditSummary.mode === "draft-preview"
              ? t("novel.incubator.auditPreviewSummary", {
                  count: result.incubation.auditSummary.plannedCount,
                  path: result.incubation.auditSummary.previewDraftPath ?? ".novel/drafts/incubation-preview.json",
                })
              : t("novel.incubator.auditFormalSummary", {
                  count: result.incubation.auditSummary.writtenFiles.length,
                  path: result.incubation.auditSummary.auditRecordPath,
                })}
          </span>
        </div>
      )}
      {result.campaign && (
        <div className="p-3 rounded border bg-kind-orange/10 border-kind-orange/20 text-kind-orange flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Flame className="h-4 w-4 text-kind-orange" />
            <span>{t("novel.incubator.resultCampaignDone", { count: result.campaign.completedChapters })}</span>
          </div>
          <span className="font-mono font-semibold">{t("novel.incubator.resultCampaignWords", { words: result.campaign.totalWords.toLocaleString() })}</span>
        </div>
      )}
    </div>
  )
}

function formatLocalizedLlmHealthError(
  t: ReturnType<typeof useTranslation>["t"],
  health: ReturnType<typeof assessLlmHealth>,
): string {
  const localizedLabel = t(health.labelKey, { defaultValue: health.label })
  const localizedNextStep = health.nextStepKey
    ? t(health.nextStepKey, { defaultValue: health.nextStep })
    : health.nextStep
  const detail = localizedNextStep ? `${localizedLabel} — ${localizedNextStep}` : localizedLabel
  return formatOperationError(t, new Error(detail))
}

function formatLocalizedStageProgress(
  t: ReturnType<typeof useTranslation>["t"],
  language: string | undefined,
  stage: string,
  rawMessage: string,
): string {
  if (!language || language.toLowerCase().startsWith("zh")) return rawMessage
  const idx = STAGES.findIndex((s) => s.key === stage)
  if (idx >= 0) {
    const st = STAGES[idx]!
    const stageName = t(st.labelKey)
    return t("novel.incubator.progressStageRunning", {
      step: idx + 1,
      total: STAGES.length,
      stage: stageName,
      defaultValue: `[${idx + 1}/${STAGES.length}] Generating ${stageName}...`,
    })
  }
  if (stage === "complete") {
    return t("novel.incubator.progressComplete", "Autonomous incubation completed")
  }
  return t("novel.incubator.progressCampaignRunning", "Running autonomous chapter cruise...")
}

function buildIncubatorSuccessToast(
  t: ReturnType<typeof useTranslation>["t"],
  res: { incubation: NovelIncubatorResult; campaign?: CampaignReport },
  autoCruise: boolean,
): string {
  if (res.incubation.writeMode === "draft-preview") {
    return t("novel.incubator.toastPreviewSuccess", {
      title: res.incubation.title,
    })
  }
  if (autoCruise && res.campaign) {
    return t("novel.incubator.toastCruiseSuccess", {
      title: res.incubation.title,
      count: res.campaign.completedChapters,
    })
  }
  return t("novel.incubator.toastSuccess", {
    title: res.incubation.title,
    count: res.incubation.unpackedSkeletons.createdCount,
  })
}

function IncubatorDialogFooter({
  hasResult,
  isBusy,
  isRunning,
  isCancelling,
  canStart,
  confirmFormalWrite,
  onCancel,
  onClose,
  onStart,
  onFinish,
  t,
}: {
  hasResult: boolean
  isBusy: boolean
  isRunning: boolean
  isCancelling: boolean
  canStart: boolean
  confirmFormalWrite: boolean
  onCancel: () => void
  onClose: () => void
  onStart: () => void
  onFinish: () => void
  t: ReturnType<typeof useTranslation>["t"]
}) {
  return (
    <DialogFooter className="flex items-center justify-between gap-2 pt-2 border-t">
      {!hasResult ? (
        <>
          <Button variant="outline" size="sm" disabled={isCancelling} onClick={() => (isRunning ? onCancel() : onClose())}>
            {isCancelling ? t("novel.incubator.cancelling") : isRunning ? t("novel.incubator.abortBtn") : t("novel.incubator.cancelBtn")}
          </Button>
          <Button size="sm" disabled={isBusy || !canStart} onClick={onStart} className="gap-1.5">
            {isRunning ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("novel.incubator.runningBtn")}
              </>
            ) : (
              <>
                <Wand2 className="h-3.5 w-3.5" />
                {confirmFormalWrite
                  ? t("novel.incubator.startBtn")
                  : t("novel.incubator.previewBtn")}
              </>
            )}
          </Button>
        </>
      ) : (
        <Button size="sm" onClick={onFinish} className="ml-auto">
          {t("novel.incubator.finishBtn")}
        </Button>
      )}
    </DialogFooter>
  )
}

export function AutonomousIncubatorDialog({
  open,
  onOpenChange,
  onSuccess,
}: AutonomousIncubatorDialogProps) {
  const { t, i18n } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const llmHealth = assessLlmHealth(llmConfig)
  const llmBlocked = !llmHealth.canWrite

  const [idea, setIdea] = useState("")
  const [title, setTitle] = useState("")
  const [genre, setGenre] = useState("")
  const [targetChapters, setTargetChapters] = useState(10)
  const [autoCruise, setAutoCruise] = useState(false)
  const [cruiseCount, setCruiseCount] = useState(3)
  const [confirmFormalWrite, setConfirmFormalWrite] = useState(true)
  const [isRunning, setIsRunning] = useState(false)
  const [isCancelling, setIsCancelling] = useState(false)
  const [currentStage, setCurrentStage] = useState<string>("")
  const [progressMessage, setProgressMessage] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ incubation: NovelIncubatorResult; campaign?: CampaignReport } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const runInFlightRef = useRef(false)
  const isBusy = isRunning || isCancelling

  function handleDialogOpenChange(next: boolean) {
    if (!next && (isRunning || isCancelling)) return
    if (!next) setError(null)
    onOpenChange(next)
  }

  async function handleStart() {
    if (!project || !idea.trim() || isRunning || isCancelling || runInFlightRef.current) return
    const health = assessLlmHealth(llmConfig)
    if (!health.canWrite) {
      const msg = formatLocalizedLlmHealthError(t, health)
      setError(msg)
      toast.error(msg)
      return
    }
    const controller = new AbortController()
    abortRef.current = controller
    runInFlightRef.current = true
    setIsRunning(true)
    setIsCancelling(false)
    setError(null)
    setResult(null)
    setCurrentStage("soul-doc")
    setProgressMessage(t("novel.incubator.progressStarting"))
    try {
      const res = await runEndToEndAutonomousNovelProduction({
        projectPath: project.path,
        idea: idea.trim(),
        title: title.trim() || undefined,
        genre: genre.trim() || undefined,
        targetChapters,
        llmConfig,
        novelConfig,
        confirmFormalWrite,
        autoStartCruise: confirmFormalWrite && autoCruise,
        cruiseChapterCount: cruiseCount,
        onProgress: (info) => {
          setCurrentStage(info.stage)
          setProgressMessage(formatLocalizedStageProgress(t, i18n?.language, info.stage, info.message))
        },
        signal: controller.signal,
      })
      setResult(res)
      onSuccess?.(res)
      try {
        setFileTree(await listDirectory(normalizePath(project.path)))
      } catch (e) {
        console.warn(t("components.novelA.autonomousIncubatorDialog.refreshTreeFailedLog"), e)
      }
      useWikiStore.getState?.()?.bumpDataVersion?.()
      toast.success(buildIncubatorSuccessToast(t, res, autoCruise))
    } catch (err) {
      if (controller.signal.aborted) {
        toast.info(t("novel.incubator.toastAborted"))
      } else {
        const msg = formatOperationError(t, err, t("novel.incubator.failedPrefix"))
        setError(msg)
        toast.error(msg)
      }
    } finally {
      runInFlightRef.current = false
      setIsRunning(false)
      setIsCancelling(false)
      abortRef.current = null
    }
  }

  function handleCancel() {
    if (!isRunning || isCancelling) return
    setIsCancelling(true)
    abortRef.current?.abort()
  }

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent showCloseButton={!isBusy} className="max-w-2xl max-h-[90vh] flex flex-col p-6">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <Wand2 className="h-5 w-5 text-kind-purple" />
            <DialogTitle>{t("novel.incubator.title")}</DialogTitle>
          </div>
          <DialogDescription>
            {t("novel.incubator.description")}
          </DialogDescription>
        </DialogHeader>

        {!result ? (
          <IncubatorFormBody
            idea={idea}
            setIdea={setIdea}
            title={title}
            setTitle={setTitle}
            genre={genre}
            setGenre={setGenre}
            targetChapters={targetChapters}
            setTargetChapters={setTargetChapters}
            autoCruise={autoCruise}
            setAutoCruise={setAutoCruise}
            cruiseCount={cruiseCount}
            setCruiseCount={setCruiseCount}
            confirmFormalWrite={confirmFormalWrite}
            setConfirmFormalWrite={setConfirmFormalWrite}
            isBusy={isBusy}
            isRunning={isRunning}
            currentStage={currentStage}
            progressMessage={progressMessage}
            llmBlocked={llmBlocked}
            llmHealth={llmHealth}
            error={error}
            onConfigureLlm={() => {
              handleDialogOpenChange(false)
              setActiveView?.("settings")
            }}
            onUseAcp={() => {
              handleDialogOpenChange(false)
              setActiveView?.("antigravityAcp")
            }}
            t={t}
          />
        ) : (
          <IncubatorResultReport result={result} t={t} />
        )}

        <IncubatorDialogFooter
          hasResult={Boolean(result)}
          isBusy={isBusy}
          isRunning={isRunning}
          isCancelling={isCancelling}
          canStart={Boolean(idea.trim())}
          confirmFormalWrite={confirmFormalWrite}
          onCancel={handleCancel}
          onClose={() => handleDialogOpenChange(false)}
          onStart={handleStart}
          onFinish={() => {
            handleDialogOpenChange(false)
            setResult(null)
          }}
          t={t}
        />
      </DialogContent>
    </Dialog>
  )
}
