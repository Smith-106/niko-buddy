// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { listDirectory } from "@/commands/fs"
import { getNextChapterNumber, invalidateChapterCache, listChapterDrafts } from "@/lib/novel/chapter"
import { runAutonomousDraftCampaign } from "@/lib/novel/control-plane"
import type {
  BatchAcceptResult,
  CampaignChapterResult,
  CampaignReport,
  ChapterDraft,
  DraftGateStatus,
} from "@/lib/novel/control-plane"
import { normalizePath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import type { useWikiStore } from "@/stores/wiki-store"

export const PERSISTED_GATE_BADGE_KEYS: Record<DraftGateStatus, string> = {
  passed: "mainControl.draftGateBadgePassed",
  unassessed: "mainControl.draftGateBadgeUnassessed",
  blocked: "mainControl.draftGateBadgeBlocked",
  manual_review: "mainControl.draftGateBadgeManualReview",
  partial: "mainControl.draftGateBadgePartial",
}

export const PERSISTED_GATE_BADGE_CLASSES: Record<DraftGateStatus, string> = {
  passed: "border-success/40 bg-success/10 text-success-foreground",
  unassessed: "border-border bg-muted/50 text-muted-foreground",
  blocked: "border-destructive/40 bg-destructive/10 text-destructive",
  manual_review: "border-warning/40 bg-warning/10 text-warning-foreground",
  partial: "border-warning/40 bg-warning/15 text-warning-foreground",
}

export type WikiStoreSlice = ReturnType<typeof useWikiStore.getState>

export interface CampaignRunMessages {
  preparingRetry: (chapter: number) => string
  preparingRange: (start: number, end: number) => string
  generatingChapter: (chapter: number, current: number, total: number) => string
  refreshTreeWarn: string
  abortedToast: string
  errorToast: (error: string) => string
  cancellingProgress: string
  onOutcome: (
    report: CampaignReport,
    cruiseMode: boolean,
    effectiveCruiseAutoAccept: boolean,
    autoAccepted: readonly CampaignChapterResult[],
  ) => void
}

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

export async function fetchPersistedCampaignDrafts(projectPath: string): Promise<ChapterDraft[]> {
  const drafts = await listChapterDrafts(projectPath)
  return drafts.filter(
    (draft) =>
      draft.status === "draft" &&
      draft.sourceConversationId?.startsWith("autonomous-campaign:"),
  )
}

export async function refreshWorkspaceTree(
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

export function useCampaignState() {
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

export type CampaignState = ReturnType<typeof useCampaignState>

export function useCampaignDialogSync(
  open: boolean,
  project: WikiStoreSlice["project"],
  isRunning: boolean,
  state: CampaignState,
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
  messages,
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
  messages: CampaignRunMessages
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
      ? messages.preparingRetry(options.runStart)
      : messages.preparingRange(options.runStart, endChapter),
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
        setProgressMessage(messages.generatingChapter(chapterNumber, current, total))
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
        await refreshWorkspaceTree(project.path, setFileTree, messages.refreshTreeWarn)
      }
    }

    messages.onOutcome(report, cruiseMode, effectiveCruiseAutoAccept, autoAccepted)
  } catch (err) {
    if (controller.signal.aborted) {
      toast.info(messages.abortedToast)
    } else {
      toast.error(messages.errorToast(toErrorMessage(err)))
    }
  } finally {
    setIsRunning(false)
    setIsCancelling(false)
    abortRef.current = null
  }
}

export function useCampaignRunner(
  project: WikiStoreSlice["project"],
  llmConfig: WikiStoreSlice["llmConfig"],
  novelConfig: WikiStoreSlice["novelConfig"],
  setFileTree: WikiStoreSlice["setFileTree"],
  bumpDataVersion: WikiStoreSlice["bumpDataVersion"],
  state: CampaignState,
  messages: CampaignRunMessages,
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
      messages,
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
    state.setProgressMessage(messages.cancellingProgress)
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
