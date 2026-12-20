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
import { runEndToEndAutonomousNovelProduction } from "@/lib/novel/control-plane"
import type { NovelIncubatorResult, CampaignReport } from "@/lib/novel/control-plane"
import { assessLlmHealth } from "@/lib/llm-health"
import { formatOperationError } from "@/lib/format-operation-error"

interface AutonomousIncubatorDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSuccess?: (result: { incubation: NovelIncubatorResult; campaign?: CampaignReport }) => void
}

const STAGES = [
  { key: "soul-doc", labelKey: "novel.incubator.stageSoulDoc", fallback: "故事灵魂设定（核心创意+基调）", icon: BookOpen },
  { key: "world-blueprint", labelKey: "novel.incubator.stageWorldBlueprint", fallback: "世界观设定（五层蓝图）", icon: Compass },
  { key: "characters", labelKey: "novel.incubator.stageCharacters", fallback: "核心角色档案", icon: Users },
  { key: "outline", labelKey: "novel.incubator.stageOutline", fallback: "大纲多智能体推演", icon: Sparkles },
  { key: "unpack-chapters", labelKey: "novel.incubator.stageUnpackChapters", fallback: "章节骨架自动铺排", icon: Layers },
  { key: "framework-binding", labelKey: "novel.incubator.stageFrameworkBinding", fallback: "起承转合框架绑定", icon: Compass },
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
            {t("novel.incubator.configureLlm", "前往配置模型服务")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="incubator-use-acp"
            onClick={onUseAcp}
          >
            {t("novel.incubator.useAntigravityAcp", "使用 Antigravity (ACP)")}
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
              <span className="truncate">{t(st.labelKey, st.fallback)}</span>
            </div>
          )
        })}
      </div>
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
          {props.t("novel.incubator.ideaLabel", "核心创意 / 灵感点子")} <span className="text-destructive">*</span>
        </Label>
        <Textarea
          id="incubator-idea"
          rows={3}
          disabled={props.isBusy}
          value={props.idea}
          onChange={(e) => props.setIdea(e.target.value)}
          placeholder={props.t("novel.incubator.ideaPlaceholder", "例如：赛博朋克都市中一名被遗忘的机械记忆修复师，在一次日常维修中意外唤醒了来自旧纪元的神明源代码，从此被巨企神权追杀...")}
          className="text-xs resize-none"
        />
      </div>
      <div className="grid grid-cols-3 gap-3 p-3 rounded-lg border bg-muted/20 text-xs">
        <div className="flex flex-col gap-1">
          <Label htmlFor="incubator-title" className="text-xs text-muted-foreground">{props.t("novel.incubator.bookTitleLabel", "作品书名 (可选)")}</Label>
          <Input
            id="incubator-title"
            disabled={props.isBusy}
            value={props.title}
            onChange={(e) => props.setTitle(e.target.value)}
            placeholder={props.t("novel.incubator.bookTitlePlaceholder", "未填写则自动推导")}
            className="h-8 text-xs"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="incubator-genre" className="text-xs text-muted-foreground">{props.t("novel.incubator.genreLabel", "题材流派 (可选)")}</Label>
          <Input
            id="incubator-genre"
            disabled={props.isBusy}
            value={props.genre}
            onChange={(e) => props.setGenre(e.target.value)}
            placeholder={props.t("novel.incubator.genrePlaceholder", "科幻 / 玄幻 / 悬疑等")}
            className="h-8 text-xs"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="incubator-target-chapters" className="text-xs text-muted-foreground">{props.t("novel.incubator.targetChaptersLabel", "目标篇幅 (章)")}</Label>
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
            checked={props.autoCruise}
            disabled={props.isBusy}
            onChange={(e) => props.setAutoCruise(e.target.checked)}
            className="rounded border-border text-primary focus:ring-primary"
          />
          <span className="font-medium text-foreground">{props.t("novel.incubator.autoCruiseLabel", "孵化后直接启动全自动巡航推进（连写正文）")}</span>
        </label>
        {props.autoCruise && (
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">{props.t("novel.incubator.cruisePrefix", "连写")}</span>
            <Input
              type="number"
              min={1}
              max={10}
              aria-label={props.t("novel.incubator.cruiseAriaLabel", "巡航连写章数")}
              disabled={props.isBusy}
              value={props.cruiseCount}
              onChange={(e) => props.setCruiseCount(Math.max(1, Number.parseInt(e.target.value, 10) || 3))}
              className="w-16 h-7 text-xs"
            />
            <span className="text-muted-foreground">{props.t("novel.incubator.cruiseUnit", "章")}</span>
          </div>
        )}
      </div>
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
          <p className="font-semibold text-sm">{t("novel.incubator.resultTitle", { title: result.incubation.title, defaultValue: `《${result.incubation.title}》全自动孵化大获成功！` })}</p>
          <p className="text-xs text-muted-foreground mt-0.5">{t("novel.incubator.resultSubtitle", "全书基底已完全构建，章节骨架与故事模拟推演已实时注入系统。")}</p>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="p-3 rounded border bg-card flex flex-col gap-1.5">
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <Compass className="h-4 w-4 text-primary" /> {t("novel.incubator.resultWorldTitle", "世界观与题材")}
          </span>
          <p className="text-muted-foreground">{t("novel.incubator.resultGenre", { genre: result.incubation.genre, defaultValue: `题材：${result.incubation.genre}` })}</p>
          <p className="text-muted-foreground">{t("novel.incubator.resultAxioms", "公理法则与分层：5 大必填层 100% 完备通过")}</p>
        </div>
        <div className="p-3 rounded border bg-card flex flex-col gap-1.5">
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <Users className="h-4 w-4 text-primary" /> {t("novel.incubator.resultCharactersTitle", "核心角色卡片")}
          </span>
          <p className="text-muted-foreground">
            {t("novel.incubator.resultCharactersCount", { count: result.incubation.characters.length, defaultValue: `已塑造 ${result.incubation.characters.length} 位角色：` })}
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
          <p className="text-muted-foreground">{t("novel.incubator.resultCharactersArchived", "人设卡片已归档至 wiki/entities/characters/")}</p>
        </div>
        <div className="p-3 rounded border bg-card flex flex-col gap-1.5">
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <Layers className="h-4 w-4 text-primary" /> {t("novel.incubator.resultSkeletonTitle", "章节骨架铺排")}
          </span>
          <p className="text-muted-foreground">{t("novel.incubator.resultSkeletonCount", { count: result.incubation.unpackedSkeletons.createdCount, defaultValue: `已自动铺排 ${result.incubation.unpackedSkeletons.createdCount} 个章节预定文件` })}</p>
          <p className="text-muted-foreground">{t("novel.incubator.resultSkeletonStatus", "状态：待写大纲，后续起草自动提取细纲")}</p>
        </div>
        <div className="p-3 rounded border bg-card flex flex-col gap-1.5">
          <span className="font-semibold text-foreground flex items-center gap-1.5">
            <Sparkles className="h-4 w-4 text-primary" /> {t("novel.incubator.resultSimulationTitle", "故事模拟起承转合")}
          </span>
          <p className="text-muted-foreground">{t("novel.incubator.resultSimulationBeats", "已提取 4 阶段节拍并全局激活绑定")}</p>
          <p className="text-muted-foreground">{t("novel.incubator.resultSimulationContext", "正文生成上下文已自动挂接推演指引")}</p>
        </div>
      </div>
      {result.campaign && (
        <div className="p-3 rounded border bg-kind-orange/10 border-kind-orange/20 text-kind-orange flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Flame className="h-4 w-4 text-kind-orange" />
            <span>{t("novel.incubator.resultCampaignDone", { count: result.campaign.completedChapters, defaultValue: `战役全自动巡航已完成第 1 至 ${result.campaign.completedChapters} 章正文起草并写入设定记忆库` })}</span>
          </div>
          <span className="font-mono font-semibold">{t("novel.incubator.resultCampaignWords", { words: result.campaign.totalWords.toLocaleString(), defaultValue: `${result.campaign.totalWords.toLocaleString()} 字` })}</span>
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
    const stageName = t(st.labelKey, st.fallback)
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
    setProgressMessage(t("novel.incubator.progressStarting", "正在启动全自动孵化引擎..."))
    try {
      const res = await runEndToEndAutonomousNovelProduction({
        projectPath: project.path,
        idea: idea.trim(),
        title: title.trim() || undefined,
        genre: genre.trim() || undefined,
        targetChapters,
        llmConfig,
        novelConfig,
        autoStartCruise: autoCruise,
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
        console.warn("孵化后刷新文件树失败:", e)
      }
      useWikiStore.getState?.()?.bumpDataVersion?.()
      toast.success(
        autoCruise && res.campaign
          ? t("novel.incubator.toastCruiseSuccess", { title: res.incubation.title, count: res.campaign.completedChapters, defaultValue: `全自动孵化与巡航完成！《${res.incubation.title}》已生成骨架并巡航完成 ${res.campaign.completedChapters} 章！` })
          : t("novel.incubator.toastSuccess", { title: res.incubation.title, count: res.incubation.unpackedSkeletons.createdCount, defaultValue: `《${res.incubation.title}》全自动孵化完成！设定、角色与 ${res.incubation.unpackedSkeletons.createdCount} 个章节骨架已全部就绪。` }),
      )
    } catch (err) {
      if (controller.signal.aborted) {
        toast.info(t("novel.incubator.toastAborted", "全自动孵化已被中止"))
      } else {
        const msg = formatOperationError(t, err, t("novel.incubator.failedPrefix", "全自动孵化失败"))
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
            <DialogTitle>{t("novel.incubator.title", "全自动小说冷启动孵化器")}</DialogTitle>
          </div>
          <DialogDescription>
            {t("novel.incubator.description", "只需一句构思灵感，全自动链式推演灵魂文档、世界观蓝图、角色档案、大纲细纲骨架与起承转合框架。")}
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

        <DialogFooter className="flex items-center justify-between gap-2 pt-2 border-t">
          {!result ? (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={isCancelling}
                onClick={() => (isRunning ? handleCancel() : handleDialogOpenChange(false))}
              >
                {isCancelling ? t("novel.incubator.cancelling", "正在中止...") : isRunning ? t("novel.incubator.abortBtn", "中止孵化") : t("novel.incubator.cancelBtn", "取消")}
              </Button>
              <Button size="sm" disabled={isBusy || !idea.trim()} onClick={handleStart} className="gap-1.5">
                {isRunning ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {t("novel.incubator.runningBtn", "正在链式自主孵化...")}
                  </>
                ) : (
                  <>
                    <Wand2 className="h-3.5 w-3.5" />
                    {t("novel.incubator.startBtn", "一键启动全自动孵化")}
                  </>
                )}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              onClick={() => {
                handleDialogOpenChange(false)
                setResult(null)
              }}
              className="ml-auto"
            >
              {t("novel.incubator.finishBtn", "完成并开启创作")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
