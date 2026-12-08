// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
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
import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { runAutonomousDraftCampaign, batchAcceptCampaignDrafts, filterAcceptableChapters, getNextChapterNumber, invalidateChapterCache, listChapterDrafts, acceptChapterDraft, getDraftGateStatus, resolveChapterDraftAdoptionTarget } from "@/lib/novel"
import type { DeepChapterGateVerdict } from "@/lib/novel/chapter"
import type { CampaignChapterResult, CampaignReport, BatchAcceptResult, ChapterDraft, DraftGateStatus } from "@/lib/novel/control-plane"
import { toErrorMessage } from "@/lib/utils"

interface CampaignDashboardDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const GATE_VERDICT_LABELS: Record<DeepChapterGateVerdict, string> = {
  pass: "通过",
  warning: "警告",
  fail: "未通过",
  manual_review: "需人工复核",
  pending: "未评估",
}

const PERSISTED_GATE_BADGE_KEYS: Record<DraftGateStatus, string> = {
  passed: "mainControl.draftGateBadgePassed",
  unassessed: "mainControl.draftGateBadgeUnassessed",
  blocked: "mainControl.draftGateBadgeBlocked",
  manual_review: "mainControl.draftGateBadgeManualReview",
  partial: "mainControl.draftGateBadgePartial",
}

const PERSISTED_GATE_BADGE_CLASSES: Record<DraftGateStatus, string> = {
  passed: "border-success/40 bg-success/10 text-success-foreground",
  unassessed: "border-border bg-muted/50 text-muted-foreground",
  blocked: "border-destructive/40 bg-destructive/10 text-destructive",
  manual_review: "border-warning/40 bg-warning/10 text-warning-foreground",
  partial: "border-warning/40 bg-warning/15 text-warning-foreground",
}

type WikiStoreSlice = ReturnType<typeof useWikiStore.getState>

function mergeChapterResultLists(
  existing: readonly CampaignChapterResult[],
  incoming: readonly CampaignChapterResult[],
): CampaignChapterResult[] {
  const byChapter = new Map<number, CampaignChapterResult>()
  for (const item of existing) byChapter.set(item.chapterNumber, item)
  for (const item of incoming) byChapter.set(item.chapterNumber, item)
  return Array.from(byChapter.values()).sort((a, b) => a.chapterNumber - b.chapterNumber)
}

function mergeCampaignReport(
  previous: CampaignReport | null,
  next: CampaignReport,
  preserveHistory: boolean,
): CampaignReport {
  if (!preserveHistory || !previous) return next
  const mergedResults = mergeChapterResultLists(previous.results, next.results)
  const readyCount = mergedResults.filter((item) => item.status === "ready").length
  const failedCount = mergedResults.filter((item) => item.status === "failed").length
  const totalWords = mergedResults.reduce((acc, item) => acc + item.wordCount, 0)
  const chapterNumbers = mergedResults.map((item) => item.chapterNumber)
  return {
    ...next,
    startChapter: chapterNumbers.length > 0 ? Math.min(...chapterNumbers) : next.startChapter,
    endChapter: chapterNumbers.length > 0 ? Math.max(...chapterNumbers) : next.endChapter,
    totalChapters: mergedResults.length,
    completedChapters: mergedResults.length,
    totalWords,
    results: mergedResults,
    summary: {
      allPassed: mergedResults.every((item) => item.status === "ready"),
      readyCount,
      failedCount,
    },
  }
}

async function fetchPersistedCampaignDrafts(projectPath: string): Promise<ChapterDraft[]> {
  const drafts = await listChapterDrafts(projectPath)
  return drafts.filter(
    (draft) =>
      draft.status === "draft" &&
      draft.sourceConversationId?.startsWith("autonomous-campaign:"),
  )
}

async function refreshWorkspaceTree(
  projectPath: string,
  setFileTree: WikiStoreSlice["setFileTree"],
  warnLabel: string,
) {
  try {
    const tree = await listDirectory(normalizePath(projectPath))
    setFileTree(tree)
  } catch (e) {
    console.warn(warnLabel, e)
  }
}

function notifyCampaignOutcome(
  report: CampaignReport,
  cruiseMode: boolean,
  effectiveCruiseAutoAccept: boolean,
  autoAccepted: readonly CampaignChapterResult[],
) {
  if (effectiveCruiseAutoAccept) {
    const verifiedMemoryCount = autoAccepted.filter((r) => r.autoIngested === true).length
    const message = `全自动巡航${report.summary.allPassed ? "完成" : "暂停"}！自动落盘 ${autoAccepted.length} 章，已验证事实库摄取 ${verifiedMemoryCount} 章`
    if (autoAccepted.length > 0) toast.success(message)
    else toast.info(message)
  } else if (cruiseMode) {
    toast.info(
      `巡航草稿模式完成！共生成 ${report.completedChapters} 章，准备就绪 ${report.summary.readyCount} 章（未勾选二次确认，已保留为待审草稿）`,
    )
  } else {
    toast.success(`批量战役完成！共生成 ${report.completedChapters} 章，准备就绪 ${report.summary.readyCount} 章`)
  }
}

function useCampaignState() {
  const [startChapter, setStartChapter] = useState(1)
  const [chapterCount, setChapterCount] = useState(3)
  const [autoIngest, setAutoIngest] = useState(true)
  const [cruiseMode, setCruiseMode] = useState(false)
  const [confirmCruiseAutoAccept, setConfirmCruiseAutoAccept] = useState(false)
  const [overlapGateWithWriter, setOverlapGateWithWriter] = useState(false)

  const [progressMessage, setProgressMessage] = useState("")
  const [chapterResults, setChapterResults] = useState<CampaignChapterResult[]>([])
  const [expandedChapter, setExpandedChapter] = useState<number | null>(null)
  const [campaignReport, setCampaignReport] = useState<CampaignReport | null>(null)

  const [isAccepting, setIsAccepting] = useState(false)
  const [acceptResult, setAcceptResult] = useState<BatchAcceptResult | null>(null)
  const [persistedDrafts, setPersistedDrafts] = useState<ChapterDraft[]>([])
  const [acceptingDraftId, setAcceptingDraftId] = useState<string | null>(null)

  return {
    startChapter, setStartChapter,
    chapterCount, setChapterCount,
    autoIngest, setAutoIngest,
    cruiseMode, setCruiseMode,
    confirmCruiseAutoAccept, setConfirmCruiseAutoAccept,
    overlapGateWithWriter, setOverlapGateWithWriter,
    progressMessage, setProgressMessage,
    chapterResults, setChapterResults,
    expandedChapter, setExpandedChapter,
    campaignReport, setCampaignReport,
    isAccepting, setIsAccepting,
    acceptResult, setAcceptResult,
    persistedDrafts, setPersistedDrafts,
    acceptingDraftId, setAcceptingDraftId,
  }
}

function useCampaignDialogSync(
  open: boolean,
  project: WikiStoreSlice["project"],
  isRunning: boolean,
  state: ReturnType<typeof useCampaignState>,
) {
  const projectPath = project?.path ?? ""
  const { setStartChapter, setPersistedDrafts, setConfirmCruiseAutoAccept } = state

  // 当弹窗打开时，自动探测下一章节号
  // DEBUG#3：getNextChapterNumber 是跨项目 IPC；project/open 变化时迟到的结果可能把上一项目的章节号写进当前弹窗。
  useEffect(() => {
    if (!open || !project) return
    let cancelled = false
    const path = project.path
    void getNextChapterNumber(path)
      .then((nextNum) => {
        if (cancelled || nextNum <= 0) return
        setStartChapter(nextNum)
      })
      .catch((err) => {
        if (cancelled) return
        console.error("[Campaign] detect next chapter failed:", toErrorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [open, project, setStartChapter])

  // S-5：弹窗打开且空闲时回读磁盘 .qm-drafts/ 中的未采纳 autonomous-campaign:* 草稿
  useEffect(() => {
    if (!projectPath) {
      setPersistedDrafts([])
      return
    }
    if (!open || isRunning) return
    let cancelled = false
    void fetchPersistedCampaignDrafts(projectPath)
      .then((drafts) => {
        if (!cancelled) setPersistedDrafts(drafts)
      })
      .catch((err) => {
        if (cancelled) return
        console.warn("[Campaign] load persisted drafts failed:", toErrorMessage(err))
        setPersistedDrafts([])
      })
    return () => {
      cancelled = true
    }
  }, [open, projectPath, isRunning, setPersistedDrafts])

  useEffect(() => {
    if (!open) setConfirmCruiseAutoAccept(false)
  }, [open, setConfirmCruiseAutoAccept])
}

async function executeCampaignRun({
  options,
  project,
  llmConfig,
  novelConfig,
  cruiseMode,
  confirmCruiseAutoAccept,
  overlapGateWithWriter,
  abortRef,
  setIsRunning,
  setIsCancelling,
  setActiveChapterIndex,
  setActiveRunTotal,
  setChapterResults,
  setCampaignReport,
  setAcceptResult,
  setProgressMessage,
  setFileTree,
  bumpDataVersion,
}: {
  options: { runStart: number; runCount: number; preserveHistory: boolean }
  project: NonNullable<WikiStoreSlice["project"]>
  llmConfig: WikiStoreSlice["llmConfig"]
  novelConfig: WikiStoreSlice["novelConfig"]
  cruiseMode: boolean
  confirmCruiseAutoAccept: boolean
  overlapGateWithWriter: boolean
  abortRef: RefObject<AbortController | null>
  setIsRunning: Dispatch<SetStateAction<boolean>>
  setIsCancelling: Dispatch<SetStateAction<boolean>>
  setActiveChapterIndex: Dispatch<SetStateAction<number>>
  setActiveRunTotal: Dispatch<SetStateAction<number>>
  setChapterResults: Dispatch<SetStateAction<CampaignChapterResult[]>>
  setCampaignReport: Dispatch<SetStateAction<CampaignReport | null>>
  setAcceptResult: Dispatch<SetStateAction<BatchAcceptResult | null>>
  setProgressMessage: Dispatch<SetStateAction<string>>
  setFileTree: WikiStoreSlice["setFileTree"]
  bumpDataVersion: WikiStoreSlice["bumpDataVersion"]
}) {
  const controller = new AbortController()
  abortRef.current = controller

  setIsRunning(true)
  setIsCancelling(false)
  setActiveChapterIndex(0)
  setActiveRunTotal(options.runCount)
  if (!options.preserveHistory) {
    setChapterResults([])
    setCampaignReport(null)
  }
  setAcceptResult(null)
  const endChapter = options.runStart + options.runCount - 1
  setProgressMessage(
    options.runCount === 1
      ? `正在准备重试第 ${options.runStart} 章...`
      : `正在准备调度第 ${options.runStart} 至 ${endChapter} 章...`,
  )

  const effectiveCruiseAutoAccept = cruiseMode && confirmCruiseAutoAccept

  try {
    const report = await runAutonomousDraftCampaign({
      projectPath: project.path,
      startChapter: options.runStart,
      chapterCount: options.runCount,
      llmConfig,
      novelConfig,
      cruiseMode,
      confirmAutoAccept: effectiveCruiseAutoAccept,
      overlapGateWithWriter,
      onChapterStart: (chapterNumber, current, total) => {
        setActiveChapterIndex(current)
        setProgressMessage(`正在生成第 ${chapterNumber} 章 (${current}/${total})...`)
      },
      onChapterComplete: (chapterNumber, result) => {
        setChapterResults((prev) => mergeChapterResultLists(prev, [{ ...result, chapterNumber }]))
      },
      onProgress: (info) => setProgressMessage(info.message),
      signal: controller.signal,
    })

    setCampaignReport((prev) => mergeCampaignReport(prev, report, options.preserveHistory))
    if (options.preserveHistory && report.results.length > 0) {
      setChapterResults((prev) => mergeChapterResultLists(prev, report.results))
    }

    const autoAccepted = report.results.filter((r) => r.autoAccepted === true)
    const persistedDrafts = report.results.filter((r) => Boolean(r.draftId))
    if (autoAccepted.length > 0 || persistedDrafts.length > 0) {
      if (autoAccepted.length > 0) invalidateChapterCache(project.path)
      bumpDataVersion?.()
      if (autoAccepted.length > 0) {
        await refreshWorkspaceTree(project.path, setFileTree, "巡航落盘后刷新文件树异常:")
      }
    }

    notifyCampaignOutcome(report, cruiseMode, effectiveCruiseAutoAccept, autoAccepted)
  } catch (err) {
    if (controller.signal.aborted) {
      toast.info("战役推进已被用户终止")
    } else {
      toast.error(`战役运行异常：${toErrorMessage(err)}`)
    }
  } finally {
    setIsRunning(false)
    setIsCancelling(false)
    abortRef.current = null
  }
}

function useCampaignRunner(
  project: WikiStoreSlice["project"],
  llmConfig: WikiStoreSlice["llmConfig"],
  novelConfig: WikiStoreSlice["novelConfig"],
  setFileTree: WikiStoreSlice["setFileTree"],
  bumpDataVersion: WikiStoreSlice["bumpDataVersion"],
  state: ReturnType<typeof useCampaignState>,
) {
  const [isRunning, setIsRunning] = useState(false)
  const [isCancelling, setIsCancelling] = useState(false)
  const [activeChapterIndex, setActiveChapterIndex] = useState(0)
  const [activeRunTotal, setActiveRunTotal] = useState(0)
  const abortRef = useRef<AbortController | null>(null)
  const isBusy = isRunning || isCancelling || state.isAccepting || state.acceptingDraftId !== null

  async function runCampaignRange(options: { runStart: number; runCount: number; preserveHistory: boolean }) {
    if (!project || isBusy) return
    await executeCampaignRun({
      options,
      project,
      llmConfig,
      novelConfig,
      cruiseMode: state.cruiseMode,
      confirmCruiseAutoAccept: state.confirmCruiseAutoAccept,
      overlapGateWithWriter: state.overlapGateWithWriter,
      abortRef,
      setIsRunning,
      setIsCancelling,
      setActiveChapterIndex,
      setActiveRunTotal,
      setChapterResults: state.setChapterResults,
      setCampaignReport: state.setCampaignReport,
      setAcceptResult: state.setAcceptResult,
      setProgressMessage: state.setProgressMessage,
      setFileTree,
      bumpDataVersion,
    })
  }

  function handleResumeFromChapter(chapterNumber: number) {
    const plannedEnd = Math.max(
      state.startChapter + state.chapterCount - 1,
      ...state.chapterResults.map((item) => item.chapterNumber),
      chapterNumber,
    )
    const remaining = Math.max(1, plannedEnd - chapterNumber + 1)
    return runCampaignRange({ runStart: chapterNumber, runCount: remaining, preserveHistory: true })
  }

  function handleCancelCampaign() {
    if (!isRunning || isCancelling) return
    setIsCancelling(true)
    state.setProgressMessage("正在终止战役，等待当前步骤安全收尾...")
    abortRef.current?.abort()
  }

  return {
    isRunning,
    isCancelling,
    activeChapterIndex,
    activeRunTotal,
    handleStartCampaign: () => runCampaignRange({ runStart: state.startChapter, runCount: state.chapterCount, preserveHistory: false }),
    handleRetrySingleChapter: (chapterNumber: number) => runCampaignRange({ runStart: chapterNumber, runCount: 1, preserveHistory: true }),
    handleResumeFromChapter,
    handleCancelCampaign,
  }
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
    toast.info("没有可验收落盘的就绪章节")
    return
  }
  state.setIsAccepting(true)
  try {
    const res = await batchAcceptCampaignDrafts(project.path, readyItems, {
      autoIngest: state.autoIngest,
      llmConfig,
      novelConfig,
      onProgress: (current, total, path) => {
        state.setProgressMessage(`正在落盘: 第 ${current}/${total} 篇 (${path.split("/").pop()})`)
      },
    })
    if (res.acceptedCount === 0) {
      state.setAcceptResult(null)
      toast.info("批量验收未落盘任何章节")
      return
    }
    state.setAcceptResult(res)
    invalidateChapterCache(project.path)
    bumpDataVersion?.()
    await refreshWorkspaceTree(project.path, setFileTree, "刷新文件树失败:")
    try {
      state.setPersistedDrafts(await fetchPersistedCampaignDrafts(project.path))
    } catch (e) {
      console.warn("[Campaign] refresh persisted drafts failed:", toErrorMessage(e))
    }
    toast.success(`批量验收完成！成功落盘 ${res.acceptedCount} 个章节，已验证事实库摄取 ${res.ingestedCount} 章`)
  } catch (err) {
    toast.error(`批量验收失败：${toErrorMessage(err)}`)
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
    toast.error("草稿尚未通过门控审校，禁止写入正式正文")
    return
  }
  const targetPath = project.path
  state.setAcceptingDraftId(draft.id)
  try {
    const formalChapterPath = await resolveChapterDraftAdoptionTarget(targetPath, draft, null)
    await acceptChapterDraft({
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
    await refreshWorkspaceTree(targetPath, setFileTree, "刷新文件树失败:")
    toast.success(`已采纳草稿「${draft.chapterName}」并写入正式正文`)
  } catch (err) {
    toast.error(`采纳草稿失败：${toErrorMessage(err)}`)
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
            {t("campaign.dialog.cruiseMode", {
              defaultValue: "开启全自动巡航推进（质检全通过时自动转入正式章节并同步设定记忆）",
            })}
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
          <span>{t("campaign.dialog.autoIngest", { defaultValue: "验收后自动同步设定记忆" })}</span>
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
          {t("campaign.dialog.overlapGateWithWriter", {
            defaultValue: "并行重叠调度：门控审查与下一章起草并发执行（不跳过门控）",
          })}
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
            {t("campaign.dialog.confirmCruiseAutoAccept", {
              defaultValue:
                "二次确认：允许巡航在门控全绿后自动写入正式章节与事实库（未勾选时仅生成待审草稿）",
            })}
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
          {t("campaign.dialog.startChapter", { defaultValue: "起始章节" })}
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
          {t("campaign.dialog.chapterCount", { defaultValue: "连写章数" })}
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
  return (
    <>
      {result.autoAccepted ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 text-primary px-2 py-0.5 text-xs font-medium border border-primary/20">
          <CheckCheck className="h-3 w-3" /> 巡航落盘
        </span>
      ) : result.status === "ready" ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-success/10 text-success-foreground px-2 py-0.5 text-xs font-medium border border-success/40">
          <Check className="h-3 w-3" /> 就绪
        </span>
      ) : null}
      {result.status === "blocked" && (
        <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 text-warning-foreground px-2 py-0.5 text-xs font-medium border border-warning/20">
          <AlertTriangle className="h-3 w-3" /> 阻断转人工
        </span>
      )}
      {result.status === "partial" && (
        <span
          data-testid={`campaign-chapter-badge-partial-${result.chapterNumber}`}
          className="inline-flex items-center gap-1 rounded-full bg-warning/15 text-warning-foreground px-2 py-0.5 text-xs font-medium border border-warning/30"
        >
          <AlertTriangle className="h-3 w-3" /> 截断草稿
        </span>
      )}
      {result.status === "failed" && (
        <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 text-destructive px-2 py-0.5 text-xs font-medium border border-destructive/20">
          <XCircle className="h-3 w-3" /> 失败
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
            重试本章
          </button>
          <button
            type="button"
            disabled={isBusy}
            data-testid={`campaign-resume-from-${result.chapterNumber}`}
            onClick={() => onResumeFromChapter(result.chapterNumber)}
            className="inline-flex items-center gap-1 rounded border border-primary/50 px-1.5 py-0.5 text-[11px] text-primary hover:bg-accent disabled:opacity-40"
          >
            <Play className="h-3 w-3" aria-hidden="true" />
            从此章续跑
          </button>
        </div>
      ) : null}
    </>
  )
}

function CampaignChapterDetailPanel({ result, panelId }: { result: CampaignChapterResult; panelId: string }) {
  const { t } = useTranslation()
  return (
    <div id={panelId} role="region" aria-label={`第 ${result.chapterNumber} 章详情`} className="mt-1 space-y-2 p-2.5 rounded bg-muted/40 border text-xs text-muted-foreground font-sans max-h-60 overflow-y-auto leading-relaxed">
      {result.error ? (
        <div
          role="alert"
          data-testid={`campaign-chapter-error-${result.chapterNumber}`}
          className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive"
        >
          失败原因：{result.error}
        </div>
      ) : null}
      {result.decisionGates ? (
        <div
          data-testid={`campaign-chapter-gates-${result.chapterNumber}`}
          className="flex flex-wrap items-center gap-2 rounded border border-border/60 bg-background/70 px-2 py-1"
        >
          <span className="font-medium text-foreground">
            {t("campaign.dialog.gateSummary", {
              verdict: GATE_VERDICT_LABELS[result.decisionGates.overall],
              defaultValue: `质检总评：${GATE_VERDICT_LABELS[result.decisionGates.overall]}`,
            })}
          </span>
          <span>
            {t("campaign.dialog.gateConsistency", {
              verdict: GATE_VERDICT_LABELS[result.decisionGates.consistency.verdict],
              count: result.decisionGates.consistency.findings.length,
              defaultValue: `设定一致性：${GATE_VERDICT_LABELS[result.decisionGates.consistency.verdict]}（${result.decisionGates.consistency.findings.length}）`,
            })}
          </span>
          <span>
            {t("campaign.dialog.gateAntiAi", {
              verdict: GATE_VERDICT_LABELS[result.decisionGates.anti_ai.verdict],
              count: result.decisionGates.anti_ai.findings.length,
              defaultValue: `自然文风：${GATE_VERDICT_LABELS[result.decisionGates.anti_ai.verdict]}（${result.decisionGates.anti_ai.findings.length}）`,
            })}
          </span>
          <span>
            {t("campaign.dialog.gateQuality", {
              verdict: GATE_VERDICT_LABELS[result.decisionGates.quality.verdict],
              count: result.decisionGates.quality.findings.length,
              defaultValue: `阅读质量：${GATE_VERDICT_LABELS[result.decisionGates.quality.verdict]}（${result.decisionGates.quality.findings.length}）`,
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
              {finding.suggestion ? <span className="ml-1 text-success-foreground">（建议：{finding.suggestion}）</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="whitespace-pre-wrap">
        {result.content ? result.content.slice(0, 500) + (result.content.length > 500 ? "..." : "") : "（空正文）"}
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
  const chapterDetailPanelId = `campaign-chapter-detail-${result.chapterNumber}`
  return (
    <div className="p-3 text-xs flex flex-col gap-2 hover:bg-muted/20">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="font-bold text-foreground">第 {result.chapterNumber} 章</span>
          <span className="text-muted-foreground">{result.title || "正文起草"}</span>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-muted-foreground font-mono">{result.wordCount.toLocaleString()} 字</span>

          <CampaignChapterStatusBadges
            result={result}
            isBusy={isBusy}
            onRetryChapter={onRetryChapter}
            onResumeFromChapter={onResumeFromChapter}
          />

          <button
            type="button"
            aria-label={isExpanded ? `收起第 ${result.chapterNumber} 章详情` : `展开第 ${result.chapterNumber} 章详情`}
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
  return (
    <div className="flex-1 min-h-0 overflow-y-auto border rounded-lg divide-y bg-background/50">
      {chapterResults.length === 0 ? (
        <div className="flex flex-col items-center justify-center p-10 text-center gap-2 text-muted-foreground">
          <Sparkles className="h-8 w-8 text-primary/40" />
          <p className="text-xs">
            点击下方“启动战役”开始自主连续创作第 {startChapter} 至 {startChapter + chapterCount - 1} 章。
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
        磁盘待审战役草稿 (.qm-drafts/)（{persistedDrafts.length}）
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
                {draftWords.toLocaleString()} 字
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
              {acceptingDraftId === draft.id ? "正在写入..." : "采纳写入正文"}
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
                  defaultValue: `已成功验收写入 ${acceptResult.acceptedCount} 章节，并同步更新设定记忆 ${acceptResult.ingestedCount} 章。`,
                })
              : t("campaign.dialog.acceptSuccess", {
                  accepted: acceptResult.acceptedCount,
                  defaultValue: `已成功验收写入 ${acceptResult.acceptedCount} 章节。`,
                })}
          </span>
        </div>
      )}

      {/* 统计状态条 */}
      {chapterCount > 0 && (
        <div className="flex items-center justify-between text-xs px-2 py-1 bg-muted/30 rounded border">
          <span className="text-muted-foreground">
            战役统计：共生成 {chapterCount} 章 · 合计 {totalWords.toLocaleString()} 字
          </span>
          <span className="font-medium text-foreground">
            可晋升草稿：<strong className="text-success-foreground">{readyCount}</strong> 章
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
            {isCancelling ? "正在终止..." : "终止战役"}
          </Button>
        ) : (
          <Button variant="default" size="sm" disabled={isBusy} onClick={onStart} className="gap-1.5 bg-kind-orange hover:opacity-90 text-white">
            <Flame className="h-4 w-4 shrink-0" />
            启动战役
          </Button>
        )}
      </div>

      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" onClick={onClose} disabled={isBusy}>
          {t("common.close", { defaultValue: "关闭" })}
        </Button>
        <Button variant="default" size="sm" onClick={onBatchAccept} disabled={readyCount === 0 || isBusy} className="gap-1.5">
          {isAccepting ? <Loader2 className="h-4 w-4 animate-spin shrink-0" /> : <CheckCheck className="h-4 w-4 shrink-0" />}
          {isAccepting
            ? t("campaign.dialog.accepting", { defaultValue: "正在写入正式章节..." })
            : t("campaign.dialog.batchAccept", {
                count: readyCount,
                defaultValue: `批量验收并写入正文 (${readyCount})`,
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
  const runner = useCampaignRunner(project, llmConfig, novelConfig, setFileTree, bumpDataVersion, state)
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
            <DialogTitle>{t("campaign.dialog.title", { defaultValue: "长程战役调度工作台" })}</DialogTitle>
          </div>
          <DialogDescription>
            {t("campaign.dialog.description", {
              defaultValue: "自动跨章连续推演与起草，新章节先进入草稿箱审阅，确认后才会写入正式正文。",
            })}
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
              <span className="font-mono">{runner.activeChapterIndex} / {runner.activeRunTotal || state.chapterCount} 章</span>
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
