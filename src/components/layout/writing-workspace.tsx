// SPDX-License-Identifier: GPL-3.0-only

import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type MutableRefObject, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import i18n from "@/i18n"
import { PreviewPanel, type PreviewPanelAdoptionStart, type PreviewPanelWriteGate } from "./preview-panel"
import { ChapterAdoptionUnavailableError, getChapterWriteCoordinator } from "./preview-panel-helpers"
import { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { splitChapterHeading } from "@/lib/chapter-selection"
import { getFileName, getRelativePath, normalizePath } from "@/lib/path-utils"
import { clampChatHeight, clampChatWidth } from "@/lib/workspace-layout"
import { isTauri } from "@/lib/platform"
import { fileExists, getFileModifiedTime } from "@/commands/fs"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import type { ChapterDraft, DraftGateStatus, MainControlResult, MainControlStep } from "@/lib/novel/control-plane"
import { resolveAiWorkflowMode, type AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { formatOperationError } from "@/lib/format-operation-error"
import { isImeComposing } from "@/lib/keyboard-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore, type LlmConfig, type NovelConfig } from "@/stores/wiki-store"
import { shouldShowRightDockChat, shouldShowWritingChat } from "./chat-layout"
import { Link2 } from "lucide-react"
import { buildChapterDraftGoal, setMainControlGoalHandoff, setMainControlTabHandoff } from "@/components/novel/main-control-handoff"
import { DraftsToggleButton, GenerateDraftButton, WorkspaceMoreTools, usePendingDraftCount } from "./writing-workspace-widgets"
import type { ChapterDraftDockAdoptAndIngest } from "./chapter-draft-dock"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { ResizeSplitter } from "@/components/ui/resize-splitter"
import { FocusContextPeekDrawer } from "./focus-context-peek-drawer"
import { BacklinksPanel } from "@/components/editor/backlinks-panel"
import { collectProjectMarkdownFiles } from "@/components/tools/batch-replace-scope-helper"
import { useExemplarState } from "@/components/chat/use-exemplar-state"
import type { FileNode } from "@/types/wiki"
import { WorkspaceStageD1Dialogs, WorkspaceStageD1MenuItems, type WorkspaceStageD1DialogId } from "./workspace-stage-d1-dialogs"
import { WorkspaceStageD2Dialogs, WorkspaceStageD2MenuItems, type WorkspaceStageD2DialogId } from "./workspace-stage-d2-dialogs"

const ForeshadowingPanel = lazy(async () => {
  const mod = await import("@/components/novel/foreshadowing-panel")
  return { default: mod.ForeshadowingPanel }
})
const WorkspaceOutlineDock = lazy(async () => {
  const mod = await import("./workspace-outline-dock")
  return { default: mod.WorkspaceOutlineDock }
})
const SearchView = lazy(async () => {
  const mod = await import("@/components/search/search-view")
  return { default: mod.SearchView }
})
const ChapterDraftDock = lazy(async () => {
  const mod = await import("./chapter-draft-dock")
  return { default: mod.ChapterDraftDock }
})

const ChatPanel = lazy(async () => {
  const mod = await import("@/components/chat/chat-panel")
  return { default: mod.ChatPanel }
})
const PdfExportDialog = lazy(async () => ({ default: (await import("@/components/export/PdfExportDialog")).PdfExportDialog }))
const BatchReplacePanel = lazy(async () => ({ default: (await import("@/components/tools/BatchReplacePanel")).BatchReplacePanel }))
const AntigravitySnapshotIngestDialog = lazy(async () => ({ default: (await import("@/components/novel/antigravity-snapshot-ingest-dialog")).AntigravitySnapshotIngestDialog }))
const ExemplarMarkDialog = lazy(async () => ({ default: (await import("@/components/chat/chat-exemplar-dialog")).ExemplarMarkDialog }))
const EMPTY_FILE_TREE: FileNode[] = []

type WorkspaceDeskTab = "outline" | "search" | "foreshadow" | "drafts" | "links" | null
type WorkspaceToolsPanel = "pdf" | "batch" | null
interface PendingApprovalHandlers {
  projectPath: string
  approveToolCall?: MainControlResult["approveToolCall"]
  rejectToolCall?: MainControlResult["rejectToolCall"]
}

function useWorkspaceProjectTelemetry(projectPath: string, selectedFile: string | null, dataVersion: number) {
  // 伏笔逾期注入通道（foreshadowingAlert coreIssues）：读 tracker 真源 → 水位 → debt 分析；fail-open 无徽标。
  const [foreshadowOverdue, setForeshadowOverdue] = useState<{ critical: number; warning: number } | null>(null)
  useEffect(() => {
    if (!projectPath) {
      setForeshadowOverdue(null)
      return
    }
    let cancelled = false
    void import("@/lib/novel/memory")
      .then(({ analyzeForeshadowingDebt, getForeshadowingWatermark, loadForeshadowingTracker }) =>
        loadForeshadowingTracker(projectPath).then((storeData) => {
          if (cancelled) return
          const watermark = getForeshadowingWatermark(storeData.items)
          const report = analyzeForeshadowingDebt(storeData, watermark)
          setForeshadowOverdue({ critical: report.criticalCount, warning: report.warningCount })
        }),
      )
      .catch((err) => {
        logger.warn("writing-workspace", "loadForeshadowingTracker failed (fail-open)", {
          error: toErrorMessage(err),
        })
        if (!cancelled) setForeshadowOverdue(null)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, dataVersion])

  // 本地时间机器指示：所选文件的真实 mtime（fail-open：读不到就不显示，不伪造）。
  const [snapshotMtime, setSnapshotMtime] = useState<number | null>(null)
  useEffect(() => {
    if (!selectedFile) {
      setSnapshotMtime(null)
      return
    }
    let cancelled = false
    void getFileModifiedTime(selectedFile).then(
      (ms) => {
        if (!cancelled) setSnapshotMtime(Number.isFinite(ms) ? ms : null)
      },
      () => {
        if (!cancelled) setSnapshotMtime(null)
      },
    )
    return () => {
      cancelled = true
    }
  }, [selectedFile, dataVersion])

  return { foreshadowOverdue, snapshotMtime }
}

function useWorkspaceChatSizing(containerRef: RefObject<HTMLDivElement | null>) {
  const [chatHeight, setChatHeight] = useState(260)
  const [chatWidth, setChatWidth] = useState(360)
  const [containerBounds, setContainerBounds] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const saved = Number(localStorage.getItem("lk-chat-height") ?? "260")
    if (Number.isFinite(saved) && saved > 0) setChatHeight(clampChatHeight(saved))
    const savedWidth = Number(localStorage.getItem("lk-chat-right-width") ?? "360")
    if (Number.isFinite(savedWidth) && savedWidth > 0) setChatWidth(clampChatWidth(savedWidth))
  }, [])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      setContainerBounds((curr) =>
        curr.width === Math.round(rect.width) && curr.height === Math.round(rect.height)
          ? curr
          : { width: Math.round(rect.width), height: Math.round(rect.height) },
      )
    }
    update()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update)
      return () => window.removeEventListener("resize", update)
    }
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [containerRef])

  useEffect(() => {
    localStorage.setItem("lk-chat-height", String(chatHeight))
  }, [chatHeight])

  useEffect(() => {
    localStorage.setItem("lk-chat-right-width", String(chatWidth))
  }, [chatWidth])

  const effectiveChatHeight = containerBounds.height > 0
    ? clampChatHeight(chatHeight, containerBounds.height)
    : chatHeight
  const effectiveChatMaxHeight = containerBounds.height > 0
    ? Math.min(520, Math.max(180, Math.floor(containerBounds.height - 240)))
    : 520

  const resolveBottomChatHeight = useCallback(({ clientY }: { clientY: number }) => {
    if (!containerRef.current) return null
    const rect = containerRef.current.getBoundingClientRect()
    return clampChatHeight(rect.bottom - clientY, rect.height > 0 ? rect.height : undefined)
  }, [containerRef])

  const resolveRightChatWidth = useCallback(({ clientX }: { clientX: number }) => {
    if (!containerRef.current) return null
    return clampChatWidth(containerRef.current.getBoundingClientRect().right - clientX)
  }, [containerRef])

  return {
    chatHeight,
    effectiveChatHeight,
    effectiveChatMaxHeight,
    containerWidth: containerBounds.width,
    setChatHeight,
    chatWidth,
    setChatWidth,
    resolveBottomChatHeight,
    resolveRightChatWidth,
  }
}

async function runWorkspaceInlineGenerateDraft(params: {
  projectPath: string
  selectedFile: string | null
  getChapterTitle: () => string
  customGoal: string
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  novelMode: boolean
  offlineMode: boolean
  aiWorkflowMode: AiWorkflowMode
  t: TFunction
  activeProjectPathRef: MutableRefObject<string>
  inlineGenerateAbortRef: MutableRefObject<AbortController | null>
  inlineApproveAbortRef: MutableRefObject<AbortController | null>
  pendingApprovalHandlersRef: MutableRefObject<PendingApprovalHandlers | null>
  setPendingApprovals: (steps: MainControlStep[]) => void
  setBusyApprovalCallId: (callId: string | null) => void
  onReloadDrafts: () => void
}): Promise<{ ok: boolean; message: string }> {
  const { projectPath, t } = params
  if (!projectPath) {
    return { ok: false, message: t("workspace.draftDock.openBookFirst") }
  }
  const goal = params.customGoal.trim() || buildChapterDraftGoal(params.selectedFile ? params.getChapterTitle() : "")
  params.inlineGenerateAbortRef.current?.abort()
  params.inlineApproveAbortRef.current?.abort()
  params.inlineApproveAbortRef.current = null
  params.pendingApprovalHandlersRef.current = null
  params.setPendingApprovals([])
  params.setBusyApprovalCallId(null)
  const controller = new AbortController()
  params.inlineGenerateAbortRef.current = controller
  const isStale = () => controller.signal.aborted || params.activeProjectPathRef.current !== projectPath
  const blockedMsg = () => t("workspace.draftDock.inlineGenerateBlocked")

  try {
    const {
      createMainControlQualityDeps,
      resolveDeepChapterRunner,
      resolveWikiPath,
      runMainControlAgent,
    } = await import("@/lib/novel/control-plane")
    if (isStale()) return { ok: false, message: blockedMsg() }
    const wikiPath = await resolveWikiPath(projectPath, fileExists)
    if (isStale()) return { ok: false, message: blockedMsg() }
    const quality = createMainControlQualityDeps({ projectPath, llmConfig: params.llmConfig, signal: controller.signal })
    const runDeepChapterGeneration = params.novelMode ? await resolveDeepChapterRunner(params.novelConfig) : undefined
    if (isStale()) return { ok: false, message: blockedMsg() }
    const out = await runMainControlAgent({
      projectPath, wikiPath, goal, llmConfig: params.llmConfig, novelConfig: params.novelConfig,
      buildContextOptions: { offlineMode: params.offlineMode }, quality, runDeepChapterGeneration,
      aiWorkflowMode: resolveAiWorkflowMode(params.aiWorkflowMode), intentToolMask: true, enableStage2WriteTools: true,
      enableUserMcpTools: params.novelConfig.enableUserMcpTools === true, gateIntent: "write_chapter",
      novelMode: params.novelMode, planExecuteActive: false, signal: controller.signal,
    })
    if (isStale()) return { ok: false, message: blockedMsg() }
    const approvalSteps = out.steps.filter((step) => step.status === "approval_required")
    params.pendingApprovalHandlersRef.current = approvalSteps.length > 0
      ? { projectPath, approveToolCall: out.approveToolCall, rejectToolCall: out.rejectToolCall }
      : null
    params.setPendingApprovals(approvalSteps)
    params.onReloadDrafts()
    if (out.ok && out.drafts.length > 0 && approvalSteps.length === 0) {
      return { ok: true, message: t("workspace.draftDock.inlineGenerateSuccess") }
    }
    if (approvalSteps.length > 0) {
      return { ok: false, message: t("workspace.draftDock.pendingApprovalGeneratedHint", { count: approvalSteps.length }) }
    }
    return { ok: false, message: out.error?.trim() || out.finalText.trim() || blockedMsg() }
  } catch (err) {
    if (isStale()) return { ok: false, message: blockedMsg() }
    return { ok: false, message: formatOperationError(t, err, t("workspace.draftDock.inlineGenerateFailedPrefix")) }
  } finally {
    if (params.inlineGenerateAbortRef.current === controller) params.inlineGenerateAbortRef.current = null
  }
}

async function runWorkspaceInlineApproveWrite(params: {
  projectPath: string
  step: MainControlStep
  t: TFunction
  activeProjectPathRef: MutableRefObject<string>
  inlineApproveAbortRef: MutableRefObject<AbortController | null>
  pendingApprovalHandlersRef: MutableRefObject<PendingApprovalHandlers | null>
  setPendingApprovals: (fn: (prev: MainControlStep[]) => MainControlStep[]) => void
  setBusyApprovalCallId: (fn: string | null | ((curr: string | null) => string | null)) => void
  onReloadDrafts: () => void
}): Promise<{ ok: boolean; message: string }> {
  const { projectPath, step, t } = params
  const handlers = params.pendingApprovalHandlersRef.current
  const unavailable = () => t("workspace.draftDock.pendingApprovalUnavailable")
  if (!projectPath || !handlers || handlers.projectPath !== projectPath || !handlers.approveToolCall) {
    return { ok: false, message: unavailable() }
  }
  params.inlineApproveAbortRef.current?.abort()
  const controller = new AbortController()
  params.inlineApproveAbortRef.current = controller
  params.setBusyApprovalCallId(step.callId)
  const isInvalid = () => controller.signal.aborted || params.activeProjectPathRef.current !== handlers.projectPath || params.pendingApprovalHandlersRef.current !== handlers
  try {
    const outcome = await handlers.approveToolCall(step.callId, controller.signal)
    if (isInvalid()) return { ok: false, message: unavailable() }
    if (outcome.approved) {
      params.setPendingApprovals((prev) => prev.filter((item) => item.callId !== step.callId))
      params.onReloadDrafts()
      return { ok: true, message: t("workspace.draftDock.pendingApprovalApproved") }
    }
    if (outcome.step && outcome.step.status !== "approval_required") {
      params.setPendingApprovals((prev) => prev.filter((item) => item.callId !== step.callId))
    }
    return { ok: false, message: outcome.error?.trim() || t("workspace.draftDock.pendingApprovalFailed") }
  } catch (err) {
    if (isInvalid()) return { ok: false, message: unavailable() }
    return { ok: false, message: formatOperationError(t, err, t("workspace.draftDock.pendingApprovalFailedPrefix")) }
  } finally {
    if (params.inlineApproveAbortRef.current === controller) params.inlineApproveAbortRef.current = null
    if (params.activeProjectPathRef.current === handlers.projectPath) params.setBusyApprovalCallId((curr) => (curr === step.callId ? null : curr))
  }
}

function runWorkspaceInlineRejectWrite(params: {
  projectPath: string
  step: MainControlStep
  t: TFunction
  activeProjectPathRef: MutableRefObject<string>
  pendingApprovalHandlersRef: MutableRefObject<PendingApprovalHandlers | null>
  setPendingApprovals: (fn: (prev: MainControlStep[]) => MainControlStep[]) => void
  setBusyApprovalCallId: (fn: string | null | ((curr: string | null) => string | null)) => void
}): Promise<{ ok: boolean; message: string }> {
  const { projectPath, step, t } = params
  const handlers = params.pendingApprovalHandlersRef.current
  const unavailable = () => t("workspace.draftDock.pendingApprovalUnavailable")
  if (!projectPath || !handlers || handlers.projectPath !== projectPath || !handlers.rejectToolCall) {
    return Promise.resolve({ ok: false, message: unavailable() })
  }
  params.setBusyApprovalCallId(step.callId)
  try {
    const rejected = handlers.rejectToolCall(step.callId, "user rejected from writing workspace")
    if (params.activeProjectPathRef.current !== handlers.projectPath || params.pendingApprovalHandlersRef.current !== handlers) {
      return Promise.resolve({ ok: false, message: unavailable() })
    }
    params.setPendingApprovals((prev) => prev.filter((item) => item.callId !== step.callId))
    if (!rejected) return Promise.resolve({ ok: false, message: unavailable() })
    return Promise.resolve({ ok: true, message: t("workspace.draftDock.pendingApprovalRejected") })
  } catch (err) {
    return Promise.resolve({ ok: false, message: formatOperationError(t, err, t("workspace.draftDock.pendingApprovalRejectFailedPrefix")) })
  } finally {
    if (params.activeProjectPathRef.current === handlers.projectPath) params.setBusyApprovalCallId((curr) => (curr === step.callId ? null : curr))
  }
}

async function runWorkspaceInlineGateReview(params: {
  projectPath: string
  targetDraft: ChapterDraft
  novelConfig: NovelConfig
  llmConfig: LlmConfig
  t: TFunction
  activeProjectPathRef: MutableRefObject<string>
  inlineGateAbortRef: MutableRefObject<AbortController | null>
  onReloadDrafts: () => void
}): Promise<{ passed: boolean; status: DraftGateStatus; summary: string }> {
  const { projectPath, targetDraft, t } = params
  if (!projectPath) {
    return { passed: false, status: "manual_review", summary: t("workspace.draftDock.openBookFirst") }
  }
  params.inlineGateAbortRef.current?.abort()
  const controller = new AbortController()
  params.inlineGateAbortRef.current = controller
  const isStale = () => controller.signal.aborted || params.activeProjectPathRef.current !== projectPath
  const blocked = () => t("workspace.draftDock.inlineGateBlocked")
  try {
    const { rerunMainControlGates } = await import("@/lib/novel/control-plane")
    if (isStale()) return { passed: false, status: "manual_review", summary: blocked() }
    const outcome = await rerunMainControlGates({
      projectPath, draftId: targetDraft.id, goal: targetDraft.chapterName,
      novelConfig: params.novelConfig, llmConfig: params.llmConfig, signal: controller.signal,
    })
    if (isStale()) return { passed: false, status: "manual_review", summary: blocked() }
    const status: DraftGateStatus = outcome.adoptionGate ?? (outcome.overall === "pass" ? "passed" : outcome.overall === "fail" ? "blocked" : "manual_review")
    const passed = status === "passed"
    params.onReloadDrafts()
    return {
      passed,
      status,
      summary: passed ? t("workspace.draftDock.inlineGatePassed") : blocked(),
    }
  } catch (err) {
    if (isStale()) return { passed: false, status: "manual_review", summary: blocked() }
    return { passed: false, status: "manual_review", summary: formatOperationError(t, err, t("workspace.draftDock.inlineGateFailedPrefix")) }
  } finally {
    if (params.inlineGateAbortRef.current === controller) params.inlineGateAbortRef.current = null
  }
}

async function executeWorkspaceDraftAdoption(params: {
  input: Parameters<ChapterDraftDockAdoptAndIngest>[0]
  novelConfig: NovelConfig
  llmConfig: LlmConfig
  previewWriteGateRef: MutableRefObject<PreviewPanelWriteGate | null>
  adoptionOwnerRef: MutableRefObject<object>
  adoptionCoordinator: ReturnType<typeof getChapterWriteCoordinator>
  mountedRef: MutableRefObject<boolean>
  activeProjectPathRef: MutableRefObject<string>
  onChapterAdopted: (formalChapterPath: string) => void
}) {
  const { input, adoptionCoordinator, adoptionOwnerRef } = params
  const [{ readDraftChapterNumber }, { acceptDraftAndIngest }, { createMainControlAcceptSeam }] = await Promise.all([
    import("@/lib/novel/chapter"),
    import("@/lib/novel/pipeline"),
    import("@/lib/novel/control-plane"),
  ])
  const resolvedChapterNumber = input.chapterNumber ?? (input.chapterName ? readDraftChapterNumber(input.chapterName) : undefined)
  return acceptDraftAndIngest({
    projectPath: input.projectPath,
    draftId: input.draftId,
    ...(input.chapterName ? { chapterName: input.chapterName } : {}),
    ...(resolvedChapterNumber !== undefined ? { chapterNumber: resolvedChapterNumber } : {}),
    formalChapterPath: input.formalChapterPath,
    accept: async (formalChapterPath) => {
      // 正式采纳写入之前先静默同一文件上的编辑器写盘，否则旧写盘可能覆盖刚采纳正文。
      const gate = params.previewWriteGateRef.current
      const start: PreviewPanelAdoptionStart = gate ? await gate.begin(formalChapterPath, adoptionOwnerRef.current) : { status: "idle", lease: null }
      if (start.status === "blocked") {
        if (start.reason === "busy") throw new Error(i18n.t("components.layout.writingWorkspace.adoptionBusy"))
        throw new ChapterAdoptionUnavailableError(start.reason, start.relocation ?? null)
      }
      let lease = start.lease
      if (!lease) {
        const begin = adoptionCoordinator.beginAdoption(formalChapterPath, adoptionOwnerRef.current)
        if (!begin.ok) throw new Error(i18n.t("components.layout.writingWorkspace.adoptionBusy"))
        lease = begin.lease!
        await begin.admittedTail
      }
      try {
        const accepted = adoptionCoordinator.runAdoption(lease, () => createMainControlAcceptSeam({
          projectPath: input.projectPath, draftId: input.draftId, confirmed: true, expectedDraftContent: input.expectedDraftContent,
        })(formalChapterPath))
        adoptionCoordinator.releaseAdoption(lease)
        await accepted
      } catch (error) {
        gate?.abort(start)
        adoptionCoordinator.releaseAdoption(lease)
        throw error
      }
      if (params.mountedRef.current && params.activeProjectPathRef.current === input.projectPath) {
        params.onChapterAdopted(formalChapterPath)
      }
      input.onAcceptSettled?.()
    },
    novelConfig: params.novelConfig,
    llmConfig: params.llmConfig,
  })
}

function useWorkspaceInlineDraftOps(params: {
  projectPath: string
  selectedFile: string | null
  getChapterTitle: () => string
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  novelMode: boolean
  offlineMode: boolean
  aiWorkflowMode: AiWorkflowMode
  t: TFunction
  mountedRef: MutableRefObject<boolean>
  activeProjectPathRef: MutableRefObject<string>
  previewWriteGateRef: MutableRefObject<PreviewPanelWriteGate | null>
  adoptionOwnerRef: MutableRefObject<object>
  adoptionCoordinator: ReturnType<typeof getChapterWriteCoordinator>
  onReloadDrafts: () => void
  onChapterAdopted: (formalChapterPath: string) => void
  onResetProjectUi: () => void
}) {
  const inlineGenerateAbortRef = useRef<AbortController | null>(null)
  const inlineGateAbortRef = useRef<AbortController | null>(null)
  const inlineApproveAbortRef = useRef<AbortController | null>(null)
  const [pendingApprovals, setPendingApprovals] = useState<MainControlStep[]>([])
  const [busyApprovalCallId, setBusyApprovalCallId] = useState<string | null>(null)
  const onResetProjectUiRef = useRef(params.onResetProjectUi)
  onResetProjectUiRef.current = params.onResetProjectUi
  const pendingApprovalHandlersRef = useRef<PendingApprovalHandlers | null>(null)

  useEffect(() => {
    const abortAll = () => {
      inlineGenerateAbortRef.current?.abort()
      inlineGenerateAbortRef.current = null
      inlineGateAbortRef.current?.abort()
      inlineGateAbortRef.current = null
      inlineApproveAbortRef.current?.abort()
      inlineApproveAbortRef.current = null
      pendingApprovalHandlersRef.current = null
    }
    abortAll()
    setPendingApprovals([])
    setBusyApprovalCallId(null)
    onResetProjectUiRef.current()
    return abortAll
  }, [params.projectPath])

  const runInlineGenerateDraft = useCallback((customGoal: string) =>
    runWorkspaceInlineGenerateDraft({
      projectPath: params.projectPath, selectedFile: params.selectedFile, getChapterTitle: params.getChapterTitle,
      customGoal, llmConfig: params.llmConfig, novelConfig: params.novelConfig, novelMode: params.novelMode,
      offlineMode: params.offlineMode, aiWorkflowMode: params.aiWorkflowMode, t: params.t,
      activeProjectPathRef: params.activeProjectPathRef, inlineGenerateAbortRef, inlineApproveAbortRef,
      pendingApprovalHandlersRef, setPendingApprovals, setBusyApprovalCallId, onReloadDrafts: params.onReloadDrafts,
    }), [params.aiWorkflowMode, params.getChapterTitle, params.llmConfig, params.novelConfig, params.novelMode, params.offlineMode, params.onReloadDrafts, params.projectPath, params.selectedFile, params.t, params.activeProjectPathRef])

  const approveInlinePendingWrite = useCallback((step: MainControlStep) =>
    runWorkspaceInlineApproveWrite({
      projectPath: params.projectPath, step, t: params.t, activeProjectPathRef: params.activeProjectPathRef,
      inlineApproveAbortRef, pendingApprovalHandlersRef, setPendingApprovals, setBusyApprovalCallId, onReloadDrafts: params.onReloadDrafts,
    }), [params.activeProjectPathRef, params.onReloadDrafts, params.projectPath, params.t])

  const rejectInlinePendingWrite = useCallback((step: MainControlStep) =>
    runWorkspaceInlineRejectWrite({
      projectPath: params.projectPath, step, t: params.t, activeProjectPathRef: params.activeProjectPathRef,
      pendingApprovalHandlersRef, setPendingApprovals, setBusyApprovalCallId,
    }), [params.activeProjectPathRef, params.projectPath, params.t])

  const runInlineGateReview = useCallback((targetDraft: ChapterDraft) =>
    runWorkspaceInlineGateReview({
      projectPath: params.projectPath, targetDraft, novelConfig: params.novelConfig, llmConfig: params.llmConfig,
      t: params.t, activeProjectPathRef: params.activeProjectPathRef, inlineGateAbortRef, onReloadDrafts: params.onReloadDrafts,
    }), [params.activeProjectPathRef, params.llmConfig, params.novelConfig, params.onReloadDrafts, params.projectPath, params.t])

  const adoptDraftAndIngest = useCallback<ChapterDraftDockAdoptAndIngest>((input) =>
    executeWorkspaceDraftAdoption({
      input, novelConfig: params.novelConfig, llmConfig: params.llmConfig, previewWriteGateRef: params.previewWriteGateRef,
      adoptionOwnerRef: params.adoptionOwnerRef, adoptionCoordinator: params.adoptionCoordinator,
      mountedRef: params.mountedRef, activeProjectPathRef: params.activeProjectPathRef, onChapterAdopted: params.onChapterAdopted,
    }), [params.activeProjectPathRef, params.adoptionCoordinator, params.adoptionOwnerRef, params.llmConfig, params.mountedRef, params.novelConfig, params.onChapterAdopted, params.previewWriteGateRef])

  return { pendingApprovals, busyApprovalCallId, runInlineGenerateDraft, approveInlinePendingWrite, rejectInlinePendingWrite, runInlineGateReview, adoptDraftAndIngest }
}

function resolveWorkspaceChapterTitle(selectedFile: string | null, fileContent: string, untitledFallback: string): string {
  const heading = splitChapterHeading(fileContent).heading.trim()
  const fileName = selectedFile ? getFileName(selectedFile) : ""
  return heading || fileName.replace(/\.md$/i, "") || untitledFallback
}

function useWorkspaceChapterMeta(projectPath: string, selectedFile: string | null) {
  const { t } = useTranslation()
  // 将高频变动的 fileContent / finalChapterSave 订阅下沉至叶节点，避免打字击键穿透重渲染工作区壳层与对话面板
  const fileContent = useWikiStore((s) => s.fileContent)
  const finalChapterSave = useWikiStore((s) => s.finalChapterSave)
  const fileName = selectedFile ? getFileName(selectedFile) : ""
  const chapterTitle = useMemo(() => resolveWorkspaceChapterTitle(selectedFile, fileContent, t("workspace.tools.untitled")), [selectedFile, fileContent, t])
  const chapterHeader = useMemo(() => (selectedFile && fileContent ? buildChapterEditorHeader(fileContent) : null), [fileContent, selectedFile])
  const matchedSave = finalChapterSave && selectedFile !== null && normalizePath(finalChapterSave.filePath) === normalizePath(selectedFile) && normalizePath(finalChapterSave.projectPath) === normalizePath(projectPath) ? finalChapterSave : null
  const saveLabel = matchedSave?.saving ? t("novel.chapter.savingAsFinal") : (matchedSave?.phase === "saved" || matchedSave?.phase === "ingested") && chapterHeader?.status === "final" ? t("novel.chapter.savedAsFinal") : chapterHeader?.statusLabel
  return { fileName, chapterTitle, wordCountLabel: chapterHeader?.wordCountLabel, saveLabel, isSaving: Boolean(matchedSave?.saving) }
}

function WorkspaceToolsTargetStatus({ projectPath, selectedFile, snapshotMtime, onOpenSnapshotHistory }: { projectPath: string; selectedFile: string | null; snapshotMtime: number | null; onOpenSnapshotHistory?: () => void }) {
  const { t } = useTranslation()
  const { chapterTitle, fileName, wordCountLabel, saveLabel } = useWorkspaceChapterMeta(projectPath, selectedFile)
  const baseText = `${chapterTitle} · ${fileName}${wordCountLabel ? ` · ${wordCountLabel}` : ""}${saveLabel ? ` · ${saveLabel}` : ""}`
  return (
    <span className="hidden min-w-0 max-w-full truncate text-xs tabular-nums text-muted-foreground sm:inline" data-testid="workspace-tools-target">
      {selectedFile ? (
        <>{baseText}{snapshotMtime ? (<>{" · "}<button type="button" data-testid="workspace-snapshot-history-btn" onClick={onOpenSnapshotHistory} title={t("components.layout.writingWorkspace.openSnapshotHistoryTitle")} className="inline underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{t("components.layout.writingWorkspace.localSnapshot", { time: new Date(snapshotMtime).toLocaleString() })}</button></>) : null}</>
      ) : t("workspace.tools.noFile")}
    </span>
  )
}

function WorkspacePdfExportSection({ projectPath, selectedFile }: { projectPath: string; selectedFile: string | null }) {
  const { t } = useTranslation()
  const fileContent = useWikiStore((s) => s.fileContent)
  const { chapterTitle, paragraphs } = useMemo(() => {
    const parsed = splitChapterHeading(fileContent)
    const fileName = selectedFile ? getFileName(selectedFile) : ""
    return {
      chapterTitle: parsed.heading.trim() || fileName.replace(/\.md$/i, "") || t("workspace.tools.untitled"),
      paragraphs: parsed.body.split(/\n\s*\n/).map((part) => part.trim()).filter((part) => part.length > 0),
    }
  }, [fileContent, selectedFile, t])
  return (
    <div className="max-h-[40dvh] overflow-auto border-t" data-testid="pdf-export-section">
      <Suspense fallback={<div className="p-2 text-xs text-muted-foreground">{t("common.loading")}</div>}>
        <PdfExportDialog projectPath={projectPath} title={chapterTitle} paragraphs={paragraphs} chapterPath={selectedFile ? getRelativePath(selectedFile, projectPath) : undefined} />
      </Suspense>
    </div>
  )
}

function WorkspaceToolsBar(props: {
  t: TFunction; projectPath: string; selectedFile: string | null; batchTargets: string[]; projectFiles: string[]
  snapshotMtime: number | null; focusMode: boolean; setFocusMode?: (v: boolean) => void
  focusPeekOpen: boolean; focusPeekTriggerRef: RefObject<HTMLButtonElement | null>; onTogglePeek: () => void
  deskTab: WorkspaceDeskTab; setDeskTab: (fn: WorkspaceDeskTab | ((curr: WorkspaceDeskTab) => WorkspaceDeskTab)) => void
  toolsPanel: WorkspaceToolsPanel; setToolsPanel: (fn: (curr: WorkspaceToolsPanel) => WorkspaceToolsPanel) => void
  pendingDraftCount: number | null; foreshadowOverdue: { critical: number; warning: number } | null
  d1Dialog: WorkspaceStageD1DialogId | null; onOpenD1Dialog: (id: WorkspaceStageD1DialogId) => void
  d2Dialog: WorkspaceStageD2DialogId | null; onOpenD2Dialog: (id: WorkspaceStageD2DialogId) => void
  onGenerateDraft: () => void; onOpenExportCenter: () => void; onOpenSnapshotHistory: () => void
}) {
  const { t, projectPath, selectedFile, focusMode, deskTab, toolsPanel, foreshadowOverdue } = props
  if (!projectPath) return null
  return (
    <div className="relative shrink-0 border-t bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80" data-testid="workspace-tools-bar">
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-1.5 px-3 py-1.5">
        <button
          type="button" data-testid="workspace-zen-toggle" aria-pressed={focusMode}
          title={t("layout.focusMode.label")}
          className="rounded-full border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-accent/60 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => props.setFocusMode?.(!focusMode)}
        >
          {focusMode ? t("layout.focusMode.exit") : t("layout.focusMode.enter")}
        </button>
        {!focusMode && <><GenerateDraftButton hasSelectedFile={Boolean(selectedFile)} onClick={props.onGenerateDraft} />
        <DraftsToggleButton pressed={deskTab === "drafts"} pendingCount={props.pendingDraftCount} onClick={() => props.setDeskTab((current) => (current === "drafts" ? null : "drafts"))} />
        <button type="button" data-testid="workspace-desk-outline" aria-pressed={deskTab === "outline"} className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => props.setDeskTab((current) => (current === "outline" ? null : "outline"))}>
          {t("workspace.tools.outline")}
        </button>
        <button type="button" data-testid="workspace-desk-search" aria-pressed={deskTab === "search"} className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => props.setDeskTab((current) => (current === "search" ? null : "search"))}>
          {t("workspace.tools.search")}
        </button>
        <button type="button" data-testid="workspace-desk-foreshadow" aria-pressed={deskTab === "foreshadow"} className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => props.setDeskTab((current) => (current === "foreshadow" ? null : "foreshadow"))}>
          {t("workspace.tools.foreshadow")}
        </button>
        <button type="button" data-testid="workspace-desk-links" aria-pressed={deskTab === "links"} className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => props.setDeskTab((current) => (current === "links" ? null : "links"))}>
          <Link2 className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{t("workspace.tools.links")}</span>
        </button>
        <button ref={props.focusPeekTriggerRef} type="button" data-testid="focus-context-peek-toggle" title={t("layout.focusMode.contextPeekShortcutHint")} aria-pressed={props.focusPeekOpen} className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={props.onTogglePeek}>
          {t("layout.focusMode.contextPeek")}
        </button>
        <WorkspaceMoreTools active={toolsPanel !== null || props.d1Dialog !== null || props.d2Dialog !== null}>
        <button type="button" data-testid="workspace-tools-toggle-pdf" aria-pressed={toolsPanel === "pdf"} className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground" onClick={() => props.setToolsPanel((current) => (current === "pdf" ? null : "pdf"))}>
          {t("workspace.tools.exportPdf")}
        </button>
        <button type="button" data-testid="workspace-tools-toggle-batch" aria-pressed={toolsPanel === "batch"} className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground" onClick={() => props.setToolsPanel((current) => (current === "batch" ? null : "batch"))}>
          {t("workspace.tools.batchReplace")}
        </button>
        <button type="button" data-testid="workspace-tools-toggle-manuscript" className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50" onClick={props.onOpenExportCenter}>
          {t("workspace.tools.exportManuscript", { defaultValue: "Export Book" })}
        </button>
        <WorkspaceStageD1MenuItems activeDialog={props.d1Dialog} onOpenDialog={props.onOpenD1Dialog} />
        <WorkspaceStageD2MenuItems activeDialog={props.d2Dialog} onOpenDialog={props.onOpenD2Dialog} />
        </WorkspaceMoreTools></>}
        <WorkspaceToolsTargetStatus projectPath={projectPath} selectedFile={selectedFile} snapshotMtime={props.snapshotMtime} onOpenSnapshotHistory={props.onOpenSnapshotHistory} />
        {foreshadowOverdue && foreshadowOverdue.critical + foreshadowOverdue.warning > 0 ? (
          <button
            type="button" data-testid="workspace-foreshadow-alert" title={t("components.layout.writingWorkspace.foreshadowOverdueTooltip")}
            onClick={() => props.setDeskTab("foreshadow")}
            className="shrink-0 rounded border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs text-warning-foreground hover:bg-warning/20"
          >
            {t("components.layout.writingWorkspace.foreshadowOverdueBadge", { total: foreshadowOverdue.critical + foreshadowOverdue.warning, critical: foreshadowOverdue.critical })}
          </button>
        ) : null}
      </div>
      {!focusMode && toolsPanel === "pdf" ? (
        <WorkspacePdfExportSection projectPath={projectPath} selectedFile={selectedFile} />
      ) : null}
      {!focusMode && toolsPanel === "batch" ? (
        <div className="max-h-[40dvh] overflow-auto border-t" data-testid="batch-replace-section">
          <Suspense fallback={<div className="p-2 text-xs text-muted-foreground">{t("common.loading")}</div>}>
            <BatchReplacePanel projectPath={projectPath} targets={props.batchTargets} {...(props.projectFiles.length > 0 ? { projectFiles: props.projectFiles } : {})} />
          </Suspense>
        </div>
      ) : null}
    </div>
  )
}

function WorkspaceChapterDock(props: {
  deskTab: WorkspaceDeskTab
  setDeskTab: (tab: WorkspaceDeskTab) => void
  overlayMode?: boolean
  projectPath: string
  selectedFile: string | null
  foreshadowOverdue: { critical: number; warning: number } | null
  setSelectedFile: (path: string | null) => void
  setActiveView: (view: "wiki" | "sources" | "reviewCenter" | "settings" | "antigravityAcp") => void
  onAdoptedPath: (path: string) => void
  onGenerateDraft: () => void
  onOpenGateRerun: () => void
  onOpenExtractSettings: () => void
  onOpenSnapshotIngest: () => void
  onRunInlineGenerate: (customGoal: string) => Promise<{ ok: boolean; message: string }>
  onRunInlineGateReview: (targetDraft: ChapterDraft) => Promise<{ passed: boolean; status: DraftGateStatus; summary: string }>
  pendingApprovals: MainControlStep[]
  busyApprovalCallId: string | null
  onApprovePendingWrite: (step: MainControlStep) => Promise<{ ok: boolean; message: string }>
  onRejectPendingWrite: (step: MainControlStep) => Promise<{ ok: boolean; message: string }>
  adoptAndIngest: ChapterDraftDockAdoptAndIngest
}) {
  const { t } = useTranslation()
  const { deskTab, setDeskTab, foreshadowOverdue, overlayMode = false } = props
  useEffect(() => {
    if (!overlayMode || !deskTab) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key === "Escape") {
        event.preventDefault()
        setDeskTab(null)
      }
    }
    document.addEventListener("keydown", handleKeyDown)
    return () => document.removeEventListener("keydown", handleKeyDown)
  }, [overlayMode, deskTab, setDeskTab])
  if (!deskTab) return null
  return (
    <>
      {overlayMode ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 z-20 bg-black/25"
          onClick={() => setDeskTab(null)}
        />
      ) : null}
      <aside
        role={overlayMode ? "dialog" : undefined}
        aria-modal={overlayMode ? true : undefined}
        aria-label={overlayMode ? t("workspace.draftDock.drawerLabel") : undefined}
        className={
          overlayMode
            ? "absolute inset-y-0 right-0 z-30 h-full w-80 max-w-[85vw] overflow-auto border-l bg-background elevation-3"
            : "h-full w-80 shrink-0 overflow-auto border-l bg-background"
        }
        data-testid="workspace-chapter-dock"
      >
        {foreshadowOverdue && foreshadowOverdue.critical + foreshadowOverdue.warning > 0 ? (
          <div className="flex items-center gap-2 border-b px-2 py-1.5 text-xs" data-testid="workspace-dock-continuity-dot" data-severity={foreshadowOverdue.critical > 0 ? "critical" : "warning"}>
            <span aria-hidden="true" className={foreshadowOverdue.critical > 0 ? "h-2 w-2 shrink-0 animate-pulse rounded-full bg-destructive" : "h-2 w-2 shrink-0 rounded-full bg-warning"} />
            <span className="min-w-0 truncate text-muted-foreground">{t("workspace.draftDock.continuityAlert", { critical: foreshadowOverdue.critical, warning: foreshadowOverdue.warning })}</span>
          </div>
        ) : null}
        <Suspense fallback={<div className="p-2 text-xs text-muted-foreground">{t("common.loading")}</div>}>
          {deskTab === "outline" ? (
            <WorkspaceOutlineDock
              onOpenSourcesView={() => {
                props.setDeskTab(null)
                props.setActiveView("sources")
              }}
              onClose={() => props.setDeskTab(null)}
            />
          ) : null}
          {deskTab === "search" ? (
            <SearchView onClose={() => props.setDeskTab(null)} onOpenFile={(payload) => { props.setSelectedFile(payload.path); props.setActiveView("wiki") }} />
          ) : null}
          {deskTab === "foreshadow" ? <ForeshadowingPanel /> : null}
          {deskTab === "links" ? (
            <div className="p-3">
              <BacklinksPanel
                projectPath={props.projectPath}
                filePath={props.selectedFile}
                variant="drawer"
                onNavigate={(path) => {
                  props.setSelectedFile(path)
                  props.setActiveView("wiki")
                }}
              />
            </div>
          ) : null}
          {deskTab === "drafts" ? (
            <ChapterDraftDock
              projectPath={props.projectPath} selectedFile={props.selectedFile} alerts={foreshadowOverdue}
              onAdopted={props.onAdoptedPath} onGenerateDraft={props.onGenerateDraft} onOpenMemory={() => props.setActiveView("reviewCenter")}
              onOpenGateRerun={props.onOpenGateRerun} onOpenExtractSettings={props.onOpenExtractSettings} onOpenSnapshotIngest={props.onOpenSnapshotIngest}
              onRunInlineGenerate={props.onRunInlineGenerate} onRunInlineGateReview={props.onRunInlineGateReview}
              pendingApprovals={props.pendingApprovals} busyApprovalCallId={props.busyApprovalCallId}
              onApprovePendingWrite={props.onApprovePendingWrite} onRejectPendingWrite={props.onRejectPendingWrite} adoptAndIngest={props.adoptAndIngest}
            />
          ) : null}
        </Suspense>
      </aside>
    </>
  )
}

const WorkspaceChatPane = memo(function WorkspaceChatPane(props: {
  orientation: "vertical" | "horizontal"
  value: number
  min: number
  max: number
  ariaLabel: string
  resolveDragValue: (pos: { clientX: number; clientY: number }) => number | null
  onChange: (next: number) => void
  loadingText: string
}) {
  const isVertical = props.orientation === "vertical"
  return (
    <>
      <ResizeSplitter
        orientation={props.orientation} value={props.value} min={props.min} max={props.max}
        invertDrag ariaLabel={props.ariaLabel} resolveDragValue={props.resolveDragValue} onChange={props.onChange}
      />
      <div
        className={isVertical ? "h-full min-h-0 shrink-0 overflow-hidden border-l bg-background" : "shrink-0 overflow-hidden border-t bg-background"}
        style={isVertical ? { width: props.value } : { height: props.value }}
      >
        <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-muted-foreground" data-testid="chat-panel-loading">{props.loadingText}</div>}>
          <ChatPanel />
        </Suspense>
      </div>
    </>
  )
})

function WorkspaceFocusChapterMeta({ projectPath, selectedFile, statusText }: { projectPath: string; selectedFile: string | null; statusText: string }) {
  const { chapterTitle, wordCountLabel, saveLabel, isSaving } = useWorkspaceChapterMeta(projectPath, selectedFile)
  return (
    <>
      <span className="min-w-0 truncate tabular-nums">{selectedFile ? chapterTitle : statusText}{selectedFile && wordCountLabel ? ` · ${wordCountLabel}` : ""}</span>
      {selectedFile && saveLabel ? (
        <span className="hidden shrink-0 items-center gap-1 text-muted-foreground sm:inline-flex">
          <span aria-hidden="true" className={isSaving ? "h-1.5 w-1.5 animate-pulse rounded-full bg-warning" : "h-1.5 w-1.5 rounded-full bg-success"} />
          <span>{saveLabel}</span>
        </span>
      ) : null}
    </>
  )
}

function WorkspaceSnapshotIngestHost({ projectPath, selectedFile, onOpenChange, onPrefillPrompt, onCommitted }: { projectPath: string; selectedFile: string | null; onOpenChange: (open: boolean) => void; onPrefillPrompt: (prompt: string) => void; onCommitted: () => void }) {
  const fileTree = useWikiStore((s) => s.fileTree ?? [])
  return (
    <Suspense fallback={null}>
      <AntigravitySnapshotIngestDialog key={projectPath} open onOpenChange={onOpenChange} projectPath={projectPath} fileTree={fileTree} defaultChapterPath={selectedFile} onPrefillPrompt={onPrefillPrompt} onCommitted={onCommitted} />
    </Suspense>
  )
}

function WorkspaceFocusAiStrip({
  focusAiOpen,
  focusPeekOpen,
  focusPeekTriggerRef,
  projectPath,
  selectedFile,
  statusText,
  toggleText,
  peekText,
  peekTitle,
  exitFocusText,
  onExitFocus,
  onTogglePeek,
  onToggle,
}: {
  focusAiOpen: boolean
  focusPeekOpen: boolean
  focusPeekTriggerRef: RefObject<HTMLButtonElement | null>
  projectPath: string
  selectedFile: string | null
  statusText: string
  toggleText: string
  peekText: string
  peekTitle: string
  exitFocusText: string
  onExitFocus: () => void
  onTogglePeek: () => void
  onToggle: () => void
}) {
  return (
    <div data-testid="focus-ai-strip" className="flex h-8 shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-background/95 px-3 text-xs">
      <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <button
          type="button"
          data-testid="workspace-zen-toggle"
          aria-pressed={true}
          onClick={onExitFocus}
          className="shrink-0 rounded-full border border-primary/40 bg-accent/80 px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {exitFocusText}
        </button>
        <WorkspaceFocusChapterMeta projectPath={projectPath} selectedFile={selectedFile} statusText={statusText} />
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          ref={focusPeekTriggerRef}
          type="button"
          data-testid="focus-context-peek-toggle"
          title={peekTitle}
          className={`shrink-0 rounded px-2 py-0.5 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            focusPeekOpen ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
          aria-pressed={focusPeekOpen}
          onClick={onTogglePeek}
        >
          {peekText}
        </button>
        <button
          type="button"
          data-testid="focus-ai-toggle"
          className="shrink-0 rounded px-2 py-0.5 text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-pressed={focusAiOpen}
          onClick={onToggle}
        >
          {toggleText}
        </button>
      </div>
    </div>
  )
}

function useWorkspaceAdoptionRefs(projectPath: string) {
  const previewWriteGateRef = useRef<PreviewPanelWriteGate | null>(null)
  const adoptionOwnerRef = useRef<object>({})
  const adoptionCoordinator = getChapterWriteCoordinator()
  useEffect(() => {
    const owner = adoptionOwnerRef.current
    return () => { adoptionCoordinator.releaseOwnedAdoptions(owner) }
  }, [adoptionCoordinator])
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const activeProjectPathRef = useRef(projectPath)
  activeProjectPathRef.current = projectPath
  return { previewWriteGateRef, adoptionOwnerRef, adoptionCoordinator, mountedRef, activeProjectPathRef }
}

function useWorkspaceFocusAiState(focusMode: boolean) {
  const [focusAiOpen, setFocusAiOpen] = useState(false)
  useEffect(() => {
    if (!focusMode) setFocusAiOpen(false)
  }, [focusMode])
  useEffect(() => {
    const onToggleAiChat = () => {
      if (!useWikiStore.getState().focusMode) return
      setFocusAiOpen((open) => {
        const next = !open
        if (next) {
          requestAnimationFrame(() => {
            document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input-textarea"]')?.focus()
          })
        }
        return next
      })
    }
    window.addEventListener("niko-toggle-ai-chat", onToggleAiChat)
    return () => window.removeEventListener("niko-toggle-ai-chat", onToggleAiChat)
  }, [])
  return { focusAiOpen, setFocusAiOpen }
}

function useWorkspaceFocusPeekState(projectPath: string, isTrashView: boolean) {
  const [focusPeekOpen, setFocusPeekOpen] = useState(false)
  const focusPeekTriggerRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (isTrashView) setFocusPeekOpen(false)
  }, [isTrashView, projectPath])
  useEffect(() => {
    if (isTrashView) return
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault()
        setFocusPeekOpen((open) => !open)
      }
    }
    window.addEventListener("keydown", handleShortcut)
    return () => window.removeEventListener("keydown", handleShortcut)
  }, [isTrashView])
  const closeFocusPeek = useCallback(() => {
    setFocusPeekOpen(false)
    focusPeekTriggerRef.current?.focus()
  }, [])
  return { focusPeekOpen, setFocusPeekOpen, closeFocusPeek, focusPeekTriggerRef }
}

function useWorkspaceStoreState() {
  const activeView = useWikiStore((s) => s.activeView)
  const chatExpanded = useWikiStore((s) => s.chatExpanded)
  const chatDockPosition = useWikiStore((s) => s.chatDockPosition)
  const focusMode = useWikiStore((s) => s.focusMode)
  const setFocusMode = useWikiStore((s) => s.setFocusMode)
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const fileTree = useWikiStore((s) => s.fileTree ?? EMPTY_FILE_TREE)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setBackupExportTab = useWikiStore((s) => s.setBackupExportTab)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const novelMode = useWikiStore((s) => s.novelMode ?? true)
  const aiWorkflowMode = useWikiStore((s) => s.aiWorkflowMode ?? "standard")
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const offlineMode = useWikiStore((s) => s.offlineMode ?? false)
  return {
    activeView, isTrashView: activeView === "trash", chatExpanded, chatDockPosition, focusMode, setFocusMode,
    projectPath, fileTree, dataVersion, selectedFile, setFileTree, setSelectedFile, setActiveView, setBackupExportTab,
    setActiveSettingsCategory, bumpDataVersion, novelMode, aiWorkflowMode, llmConfig, novelConfig, offlineMode,
  }
}

function WorkspaceExemplarContextHost({ projectPath, selectedFile, contextMenu, onCloseMenu, t }: {
  projectPath: string; selectedFile: string | null; contextMenu: { x: number; y: number; text: string } | null; onCloseMenu: () => void; t: TFunction
}) {
  const projectObj = useMemo(() => (projectPath ? { path: projectPath } : null), [projectPath])
  const exemplar = useExemplarState({ project: projectObj, selectedFile })
  useEffect(() => {
    if (!contextMenu) return
    window.addEventListener("click", onCloseMenu)
    return () => window.removeEventListener("click", onCloseMenu)
  }, [contextMenu, onCloseMenu])
  const handleMarkSelected = useCallback(() => {
    const cachedText = contextMenu?.text ?? ""
    onCloseMenu()
    if (window.getSelection?.()?.toString().trim()) void exemplar.openExemplarDialogFromSelection()
    else if (cachedText && projectPath) exemplar.setExemplarDialog({ open: true, text: cachedText, chapterId: selectedFile ? getFileName(selectedFile) : "chapter-selection" })
  }, [contextMenu?.text, exemplar, onCloseMenu, projectPath, selectedFile])
  return (
    <>
      {contextMenu ? (
        <div role="menu" data-testid="workspace-editor-context-menu" style={{ left: contextMenu.x, top: contextMenu.y }} className="fixed z-50 min-w-[10rem] rounded-md border bg-popover p-1 text-xs text-popover-foreground elevation-3">
          <button type="button" role="menuitem" data-testid="workspace-context-mark-exemplar" onMouseDown={(e) => e.preventDefault()} onClick={handleMarkSelected} className="flex w-full items-center rounded px-2 py-1.5 text-left hover:bg-accent">{t("chat.markExemplar")}</button>
        </div>
      ) : null}
      {exemplar.exemplarDialog.open ? (
        <Suspense fallback={null}>
          <ExemplarMarkDialog dialog={exemplar.exemplarDialog} markType={exemplar.exemplarMarkType} note={exemplar.exemplarNote} count={exemplar.exemplarCount} feedback={exemplar.exemplarFeedback} list={exemplar.exemplarList} deleteConfirmId={exemplar.exemplarDeleteConfirmId} t={t} onClose={() => exemplar.setExemplarDialog({ open: false, text: "", chapterId: "" })} onMarkTypeChange={exemplar.setExemplarMarkType} onNoteChange={exemplar.setExemplarNote} onDeleteRequest={exemplar.setExemplarDeleteConfirmId} onDeleteCancel={() => exemplar.setExemplarDeleteConfirmId(null)} onDeleteConfirm={(id) => { void exemplar.deleteExemplar(id) }} onSubmit={() => { void exemplar.submitExemplarMark() }} />
        </Suspense>
      ) : null}
    </>
  )
}

function WorkspaceMainStage({ focusMode, isTrashView, focusPeekOpen, chapterAdoptionRefresh, previewWriteGateRef, onContextMenu }: {
  focusMode: boolean; isTrashView: boolean; focusPeekOpen: boolean
  chapterAdoptionRefresh: { token: number; path: string }; previewWriteGateRef: MutableRefObject<PreviewPanelWriteGate | null>
  onContextMenu?: (event: ReactMouseEvent<HTMLDivElement>) => void
}) {
  return (
    <div onContextMenu={onContextMenu} className={focusMode && !isTrashView ? `flex min-w-0 flex-1 justify-center overflow-hidden editorial-studio-canvas transition-[padding] duration-200 ${focusPeekOpen ? "lg:pr-[24rem]" : ""}` : "min-w-0 flex-1 overflow-hidden"}>
      <div className={focusMode && !isTrashView ? "h-full w-full max-w-4xl 2xl:max-w-5xl" : "h-full w-full"}>
        <PreviewPanel adoptionRefreshToken={chapterAdoptionRefresh.token} adoptionRefreshPath={chapterAdoptionRefresh.path} writeGateRef={previewWriteGateRef} />
      </div>
    </div>
  )
}

export function WritingWorkspace() {
  const containerRef = useRef<HTMLDivElement>(null)
  const { t } = useTranslation()
  const {
    isTrashView, chatExpanded, chatDockPosition, focusMode, setFocusMode, projectPath, fileTree, dataVersion, selectedFile,
    setFileTree, setSelectedFile, setActiveView, setBackupExportTab, setActiveSettingsCategory, bumpDataVersion,
    novelMode, aiWorkflowMode, llmConfig, novelConfig, offlineMode,
  } = useWorkspaceStoreState()
  const { focusAiOpen, setFocusAiOpen } = useWorkspaceFocusAiState(focusMode)
  const { focusPeekOpen, setFocusPeekOpen, closeFocusPeek, focusPeekTriggerRef } = useWorkspaceFocusPeekState(projectPath, isTrashView)
  const [toolsPanel, setToolsPanel] = useState<WorkspaceToolsPanel>(null)
  const [deskTab, setDeskTab] = useState<WorkspaceDeskTab>(null)
  const [snapshotIngestOpen, setSnapshotIngestOpen] = useState(false)
  const [d1Dialog, setD1Dialog] = useState<WorkspaceStageD1DialogId | null>(null)
  const [d2Dialog, setD2Dialog] = useState<WorkspaceStageD2DialogId | null>(null)
  const [editorContextMenu, setEditorContextMenu] = useState<{ x: number; y: number; text: string } | null>(null)
  const closeEditorContextMenu = useCallback(() => setEditorContextMenu(null), [])
  const handleCloseD1Dialog = useCallback(() => setD1Dialog(null), [])
  const handleCloseD2Dialog = useCallback(() => setD2Dialog(null), [])

  const { foreshadowOverdue, snapshotMtime } = useWorkspaceProjectTelemetry(projectPath, selectedFile, dataVersion)
  const { effectiveChatHeight, effectiveChatMaxHeight, containerWidth, setChatHeight, chatWidth, setChatWidth, resolveBottomChatHeight, resolveRightChatWidth } = useWorkspaceChatSizing(containerRef)

  const [draftReloadKey, setDraftReloadKey] = useState(0)
  const [chapterAdoptionRefresh, setChapterAdoptionRefresh] = useState({ token: 0, path: "" })
  const { previewWriteGateRef, adoptionOwnerRef, adoptionCoordinator, mountedRef, activeProjectPathRef } = useWorkspaceAdoptionRefs(projectPath)

  const getCurrentChapterTitle = useCallback(() => resolveWorkspaceChapterTitle(selectedFile, useWikiStore.getState?.()?.fileContent ?? "", t("workspace.tools.untitled")), [selectedFile, t])
  const handleReloadDrafts = useCallback(() => { setDraftReloadKey((key) => key + 1); bumpDataVersion?.() }, [bumpDataVersion])
  const handleChapterAdopted = useCallback((formalChapterPath: string) => { setChapterAdoptionRefresh((current) => ({ token: current.token + 1, path: formalChapterPath })) }, [])
  const handleResetProjectUi = useCallback(() => { setSnapshotIngestOpen(false); setD1Dialog(null); setD2Dialog(null) }, [])
  const inlineOps = useWorkspaceInlineDraftOps({
    projectPath, selectedFile, getChapterTitle: getCurrentChapterTitle, llmConfig, novelConfig, novelMode, offlineMode, aiWorkflowMode, t,
    mountedRef, activeProjectPathRef, previewWriteGateRef, adoptionOwnerRef, adoptionCoordinator,
    onReloadDrafts: handleReloadDrafts, onChapterAdopted: handleChapterAdopted, onResetProjectUi: handleResetProjectUi,
  })
  const pendingDraftCount = usePendingDraftCount(projectPath, `${dataVersion}:${draftReloadKey}`)
  const openMainControlForDraft = useCallback(() => { setMainControlGoalHandoff(buildChapterDraftGoal(selectedFile ? getCurrentChapterTitle() : ""), projectPath); setActiveView("antigravityAcp") }, [getCurrentChapterTitle, projectPath, selectedFile, setActiveView])
  const openMainControlGateRerun = useCallback(() => { setMainControlTabHandoff("live", projectPath); setActiveView("antigravityAcp") }, [projectPath, setActiveView])
  const openNovelExtractSettings = useCallback(() => { setActiveSettingsCategory?.("novel"); setActiveView("settings") }, [setActiveSettingsCategory, setActiveView])
  const openManualSnapshotIngest = useCallback(() => { setSnapshotIngestOpen(true) }, [])
  const handleOpenExportCenter = useCallback(() => { setBackupExportTab?.("manuscript"); setActiveView("backupExport") }, [setActiveView, setBackupExportTab])
  const handleOpenSnapshotHistory = useCallback(() => { setBackupExportTab?.("backup"); setActiveView("backupExport") }, [setActiveView, setBackupExportTab])
  const handleExitFocus = useCallback(() => { setFocusMode?.(false) }, [setFocusMode])
  const handleTogglePeek = useCallback(() => { setFocusPeekOpen((open) => !open) }, [setFocusPeekOpen])
  const handleToggleFocusAi = useCallback(() => { setFocusAiOpen((open) => !open) }, [setFocusAiOpen])
  const handlePrefillSnapshotPrompt = useCallback((prompt: string) => { useAntigravityAcpStore.getState().setComposerText?.(prompt); setActiveView("antigravityAcp") }, [setActiveView])
  const handleDockAdoptedPath = useCallback((path: string) => {
    if (!mountedRef.current) return
    setDraftReloadKey((key) => key + 1); setSelectedFile(path); setActiveView("wiki")
    if (projectPath) void refreshAdoptedProjectFileTree({ targetRoot: projectPath, getActiveProjectPath: () => activeProjectPathRef.current, isMounted: () => mountedRef.current, setFileTree, isDesktop: isTauri })
  }, [activeProjectPathRef, mountedRef, projectPath, setActiveView, setFileTree, setSelectedFile])

  const batchTargets = useMemo(() => (selectedFile ? [getRelativePath(selectedFile, projectPath)] : []), [selectedFile, projectPath])
  const projectFiles = useMemo(() => collectProjectMarkdownFiles(fileTree, projectPath), [fileTree, projectPath])
  const handleStageContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (isTrashView || !projectPath) return
    const text = window.getSelection?.()?.toString().trim() ?? ""
    if (!text) return
    event.preventDefault()
    setEditorContextMenu({ x: event.clientX, y: event.clientY, text })
  }, [isTrashView, projectPath])
  const isNarrowWorkspace = containerWidth > 0 && containerWidth < 1280
  const isOverlayDock = containerWidth > 0 && containerWidth < 1024
  const showBottomChat = !isTrashView && (focusMode ? focusAiOpen : shouldShowWritingChat(chatExpanded, chatDockPosition))
  const showRightChat = !isTrashView && !focusMode && shouldShowRightDockChat(chatExpanded, chatDockPosition) && !(isNarrowWorkspace && deskTab !== null)
  const chatLoadingText = t("common.loading")

  return (
    <div ref={containerRef} className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {!isTrashView && (
        <WorkspaceStageD1Dialogs
          projectPath={projectPath} selectedFile={selectedFile} previewWriteGateRef={previewWriteGateRef}
          activeDialog={d1Dialog} onCloseDialog={handleCloseD1Dialog} onReloadDrafts={handleReloadDrafts}
        />
      )}
      {!isTrashView && (
        <WorkspaceStageD2Dialogs
          projectPath={projectPath} selectedFile={selectedFile} activeDialog={d2Dialog}
          previewWriteGateRef={previewWriteGateRef} onChapterAdopted={handleChapterAdopted}
          onCloseDialog={handleCloseD2Dialog} onPromoted={handleReloadDrafts}
        />
      )}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <WorkspaceMainStage
          focusMode={focusMode} isTrashView={isTrashView} focusPeekOpen={focusPeekOpen}
          chapterAdoptionRefresh={chapterAdoptionRefresh} previewWriteGateRef={previewWriteGateRef} onContextMenu={handleStageContextMenu}
        />
        {!isTrashView && <FocusContextPeekDrawer open={focusPeekOpen} onClose={closeFocusPeek} projectPath={projectPath} />}
        {!focusMode && !isTrashView && (
          <WorkspaceChapterDock
            deskTab={deskTab} setDeskTab={setDeskTab} overlayMode={isOverlayDock} projectPath={projectPath} selectedFile={selectedFile}
            foreshadowOverdue={foreshadowOverdue} setSelectedFile={setSelectedFile} setActiveView={setActiveView}
            onAdoptedPath={handleDockAdoptedPath} onGenerateDraft={openMainControlForDraft} onOpenGateRerun={openMainControlGateRerun}
            onOpenExtractSettings={openNovelExtractSettings} onOpenSnapshotIngest={openManualSnapshotIngest}
            onRunInlineGenerate={inlineOps.runInlineGenerateDraft} onRunInlineGateReview={inlineOps.runInlineGateReview}
            pendingApprovals={inlineOps.pendingApprovals} busyApprovalCallId={inlineOps.busyApprovalCallId}
            onApprovePendingWrite={inlineOps.approveInlinePendingWrite} onRejectPendingWrite={inlineOps.rejectInlinePendingWrite}
            adoptAndIngest={inlineOps.adoptDraftAndIngest}
          />
        )}
        {showRightChat && (
          <WorkspaceChatPane
            orientation="vertical" value={chatWidth} min={280} max={520}
            ariaLabel={t("workspace.resizeRightChat")}
            resolveDragValue={resolveRightChatWidth} onChange={setChatWidth} loadingText={chatLoadingText}
          />
        )}
      </div>
      {!isTrashView && !focusMode && (
        <WorkspaceToolsBar
          t={t} projectPath={projectPath} selectedFile={selectedFile} batchTargets={batchTargets} projectFiles={projectFiles}
          snapshotMtime={snapshotMtime} focusMode={focusMode} setFocusMode={setFocusMode}
          focusPeekOpen={focusPeekOpen} focusPeekTriggerRef={focusPeekTriggerRef} onTogglePeek={handleTogglePeek}
          deskTab={deskTab} setDeskTab={setDeskTab}
          toolsPanel={toolsPanel} setToolsPanel={setToolsPanel} pendingDraftCount={pendingDraftCount}
          foreshadowOverdue={foreshadowOverdue} d1Dialog={d1Dialog} onOpenD1Dialog={setD1Dialog} d2Dialog={d2Dialog} onOpenD2Dialog={setD2Dialog}
          onGenerateDraft={openMainControlForDraft} onOpenExportCenter={handleOpenExportCenter} onOpenSnapshotHistory={handleOpenSnapshotHistory}
        />
      )}
      {focusMode && !isTrashView && (
        <WorkspaceFocusAiStrip
          focusAiOpen={focusAiOpen} focusPeekOpen={focusPeekOpen} focusPeekTriggerRef={focusPeekTriggerRef}
          projectPath={projectPath} selectedFile={selectedFile}
          statusText={t("layout.focusMode.status")}
          toggleText={t(focusAiOpen ? "layout.focusMode.hideAi" : "layout.focusMode.showAi")}
          peekText={t("layout.focusMode.contextPeek")} peekTitle={t("layout.focusMode.contextPeekShortcutHint")}
          exitFocusText={t("layout.focusMode.exit")}
          onExitFocus={handleExitFocus} onTogglePeek={handleTogglePeek} onToggle={handleToggleFocusAi}
        />
      )}
      {showBottomChat && (
        <WorkspaceChatPane
          orientation="horizontal" value={effectiveChatHeight} min={180} max={effectiveChatMaxHeight}
          ariaLabel={t("workspace.resizeBottomChat")}
          resolveDragValue={resolveBottomChatHeight} onChange={setChatHeight} loadingText={chatLoadingText}
        />
      )}
      {snapshotIngestOpen ? <WorkspaceSnapshotIngestHost projectPath={projectPath} selectedFile={selectedFile} onOpenChange={setSnapshotIngestOpen} onPrefillPrompt={handlePrefillSnapshotPrompt} onCommitted={handleReloadDrafts} /> : null}
      <WorkspaceExemplarContextHost projectPath={projectPath} selectedFile={selectedFile} contextMenu={editorContextMenu} onCloseMenu={closeEditorContextMenu} t={t} />
    </div>
  )
}
