import { Suspense, lazy, useEffect, useCallback, useMemo, useRef, useState, useLayoutEffect } from "react"
import type { MutableRefObject } from "react"
import { useTranslation } from "react-i18next"
import { Check } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { fileExists, listDirectory } from "@/commands/fs"
import { isChapterPage, isFinalChapter, parseChapterMeta, DEFAULT_DE_AI_MODE } from "@/lib/novel"
import type { DeAiBatchProgress, DeAiBatchSummary, DeAiMode, DeAiDetectResult, DeAiSpanApplyResult, DeAiEditError } from "@/lib/novel/de-ai"
import type { FinalChapterSavePhase } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { restoreTrashItem } from "@/lib/trash"
import { getFileCategory } from "@/lib/file-types"
import { WikiEditor } from "@/components/editor/wiki-editor"
import { FilePreview } from "@/components/editor/file-preview"
import { TrashPreview } from "@/components/layout/trash-preview"
import { parseFrontmatter } from "@/lib/frontmatter"
import { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { PreviewCognitionOverlays } from "./preview-cognition-overlays"
import {
  inferEditorMode, isChapterPath, isOutlinePath,
  getChapterTitleFromPath,
  collectRecentChapterFiles, CHAPTER_TITLE_MIN_WIDTH_PX,
  CHAPTER_TITLE_RESTING_EXTRA_WIDTH_PX, CHAPTER_TITLE_EDITING_EXTRA_WIDTH_PX,
  getChapterWriteCoordinator,
  type ChapterAdoptionLease,
  type ChapterWriteRecovery,
} from "./preview-panel-helpers"
import { getNextChatExpanded } from "./chat-layout"
import { DeAiPreviewDialog } from "@/components/novel/de-ai-preview-dialog"
import { DeAiBatchDialog } from "@/components/novel/de-ai-batch-dialog"
import { PreviewOutlineOverlays } from "./preview-outline-overlays"
import { TextTransformPreviewDialog } from "@/components/novel/text-transform-preview-dialog"
import { getPreviewContentContainerClass, shouldUseCompactChapterToolbar } from "@/lib/workspace-layout"
import { useOutlineGenerationStore, type OutlineGenerationTask } from "@/stores/outline-generation-store"
import type { ChapterBodySelection, ChapterSelectionAction } from "@/lib/chapter-selection"
import { ChapterEmptyState } from "./chapter-empty-state"
import { ChapterToolbarHeader } from "./preview-chapter-toolbar"
import {
  usePreviewChapterLifecycle,
  type PreviewPanelAdoptionStart,
  type PreviewPanelWriteGate,
  type PreviewPanelWriteGateSnapshot,
} from "./use-preview-chapter-lifecycle"
import { usePreviewChapterActions } from "./use-preview-chapter-actions"
import { usePreviewDeAi } from "./use-preview-de-ai"
import { usePreviewSelectionTransform } from "./use-preview-selection-transform"

export type { PreviewPanelWriteGateSnapshot, PreviewPanelAdoptionStart, PreviewPanelWriteGate }

const SnapshotViewer = lazy(async () => {
  const mod = await import("@/components/novel/snapshot-viewer")
  return { default: mod.SnapshotViewer }
})


export interface PreviewPanelProps {
  /**
   * 采纳专用刷新令牌（G2-NATIVE-F1）。
   *
   * 草稿采纳成功时正式正文会写回**当前选中同一个文件**，此时 `selectedFile` 的
   * identity 不变，光靠「选中路径变化」触发的磁盘装载 effect 不会重跑，编辑区就停在
   * 采纳前的旧正文。令牌只是把这个「同路径、盘上正文已变」的事实显式表达一次：
   * 令牌 +1 且选中路径未变 ⇒ 重新读盘。它不参与任何别的刷新语义（不订阅 dataVersion、
   * 不作废未保存文本、不改变切文件与保存的既有路径）。
   */
  adoptionRefreshToken?: number
  /** 本次令牌指向的正式章路径，与 token 同批更新；不等于当前选中文件的令牌不重载。 */
  adoptionRefreshPath?: string
  /** 写作台注入的采纳写入门（挂载时登记）；缺省不注入，编辑区行为与原来一致。 */
  writeGateRef?: MutableRefObject<PreviewPanelWriteGate | null>
}

export function PreviewPanel({ adoptionRefreshToken = 0, adoptionRefreshPath = "", writeGateRef }: PreviewPanelProps) {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const selectedTrashItem = useWikiStore((s) => s.selectedTrashItem)
  const setSelectedTrashItem = useWikiStore((s) => s.setSelectedTrashItem)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const fileContent = useWikiStore((s) => s.fileContent)
  const novelMode = useWikiStore((s) => s.novelMode)
  const chatExpanded = useWikiStore((s) => s.chatExpanded)
  const setChatExpanded = useWikiStore((s) => s.setChatExpanded)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const fileTree = useWikiStore((s) => s.fileTree)
  const pendingEditorHighlight = useWikiStore((s) => s.pendingEditorHighlight)
  const setPendingEditorHighlight = useWikiStore((s) => s.setPendingEditorHighlight)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const finalChapterSave = useWikiStore((s) => s.finalChapterSave)
  const setFinalChapterSave = useWikiStore((s) => s.setFinalChapterSave)
  const clearFinalChapterSaveForPath = useWikiStore((s) => s.clearFinalChapterSaveForPath)
  const outlineTasks = useOutlineGenerationStore((s) => s.tasks)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 统一写入协调器（同进程共享）：意图 / 实际 I/O 尾链 / 采纳栅栏 / lease 都在这里，
  // 不持有正文或状态权威。每个挂载实例用 owner 标识自己的采纳 lease。
  const writeCoordinator = getChapterWriteCoordinator()
  const writeOwnerRef = useRef<object>({})
  // 输入观察与已准入 I/O 的寿命分开；A/B 交错时每个 lease 都保留自己的快照归属。
  const mountedRef = useRef(true)
  const adoptionLeaseRef = useRef<ChapterAdoptionLease | null>(null)
  const adoptionStartsRef = useRef(new Map<ChapterAdoptionLease, {
    snapshot: PreviewPanelWriteGateSnapshot | null
    admittedTail: Promise<void>
    handedOff: boolean
  }>())
  const loadGenerationRef = useRef(0)
  const recoveredInputRef = useRef<ChapterWriteRecovery | null>(null)
  // 装载守卫是否已真正提交到 DOM（setter 返回不是证明）。
  const committedInputPathRef = useRef<string | null>(null)
  const loadingGuardWaitersRef = useRef<Array<{ path: string; resolve: () => void }>>([])
  // 采纳刷新令牌的上一次取值：只有令牌真的变化才判为采纳刷新（初始装载不算）。
  const adoptionRefreshTokenRef = useRef(adoptionRefreshToken)
  const [isSavingFinal, setIsSavingFinal] = useState(false)
  const [saveStatus, setSaveStatus] = useState<string>("")
  const [restoringTrash, setRestoringTrash] = useState(false)
  const [showSnapshot, setShowSnapshot] = useState(false)
  const [showOutlineSnapshot, setShowOutlineSnapshot] = useState(false)
  const [outlineSnapshotNumber, setOutlineSnapshotNumber] = useState<number | null>(null)
  const [outlineIngested, setOutlineIngested] = useState(false)
  const [showCognition, setShowCognition] = useState(false)
  const [showPersona, setShowPersona] = useState(false)
  const [deAiProcessing, setDeAiProcessing] = useState(false)
  const [deAiPreviewOpen, setDeAiPreviewOpen] = useState(false)
  const [deAiMode, setDeAiMode] = useState<DeAiMode>(DEFAULT_DE_AI_MODE)
  const [deAiDetectResult, setDeAiDetectResult] = useState<DeAiDetectResult | null>(null)
  const [deAiEditResult, setDeAiEditResult] = useState<DeAiSpanApplyResult | null>(null)
  // RV-002: edit 模式的「输出不可解析」失败态（区别于锚点冲突 / 0 处修改）
  const [deAiEditError, setDeAiEditError] = useState<DeAiEditError | null>(null)
  // RV-001/RV-004: 单章去AI味流的请求代际 + 取消控制器（对齐 batchAbortRef 模式）。
  // 切模式 / 关对话框 / 切章都会 +1 并 abort，过期的 onDone/onError 一律丢弃。
  const deAiGenerationRef = useRef(0)
  const deAiAbortRef = useRef<AbortController | null>(null)
  // 选中文本去AI味/AI润色入口：防重入护栏 + deadline 控制器 + 取消（perf-fix-ds 前端侧）
  const [selectionActionPending, setSelectionActionPending] = useState(false)
  const selectionActionInFlightRef = useRef(false)
  const selectionActionAbortRef = useRef<AbortController | null>(null)
  const selectionActionTimedOutRef = useRef(false)
  const selectionActionFirstTokenRef = useRef(false)
  // Wave 4 (v2.5.0): 批量去AI味状态（进度 + 结果 + 中止引用）
  const [batchRunning, setBatchRunning] = useState(false)
  const [deAiBatchActionBusy, setDeAiBatchActionBusy] = useState(false)
  const deAiBatchActionBusyRef = useRef(false)
  const [batchProgress, setBatchProgress] = useState<DeAiBatchProgress | null>(null)
  const [batchSummary, setBatchSummary] = useState<DeAiBatchSummary | null>(null)
  const [batchDialogOpen, setBatchDialogOpen] = useState(false)
  const [showUnpackOutlineDialog, setShowUnpackOutlineDialog] = useState(false)
  const [batchChapters, setBatchChapters] = useState<Array<{ chapterNumber: number; status: string; lastError?: string; selfCheckSummary?: string }>>([])
  const batchAbortRef = useRef<AbortController | null>(null)
  const [deAiSourceContent, setDeAiSourceContent] = useState("")
  const [deAiCandidateContent, setDeAiCandidateContent] = useState("")
  const [selectionTransformOpen, setSelectionTransformOpen] = useState(false)
  const [selectionTransformAction, setSelectionTransformAction] = useState<ChapterSelectionAction | null>(null)
  const [selectionTransformSelection, setSelectionTransformSelection] = useState<ChapterBodySelection | null>(null)
  const [selectionTransformSourceContent, setSelectionTransformSourceContent] = useState("")
  const [selectionTransformCandidateContent, setSelectionTransformCandidateContent] = useState("")
  const [chapterTitleDraft, setChapterTitleDraft] = useState("")
  const [chapterTitleEditing, setChapterTitleEditing] = useState(false)
  const chapterTitleInputRef = useRef({ path: selectedFile, draft: "", editing: false, dirty: false, revision: 0 })
  const [chapterTitleWidthPx, setChapterTitleWidthPx] = useState(CHAPTER_TITLE_MIN_WIDTH_PX)
  const [chapterToolbarCompact, setChapterToolbarCompact] = useState(true)
  const [chapterToolbarMoreOpen, setChapterToolbarMoreOpen] = useState(false)
  const [loadedFilePath, setLoadedFilePathState] = useState<string | null>(null)
  const loadedFilePathRef = useRef<string | null>(null)
  const loadedPathSeqRef = useRef<{ path: string; seq: number } | null>(null)
  const [recoveryReloadToken, setRecoveryReloadToken] = useState(0)
  const setLoadedFilePath = useCallback((path: string | null) => {
    loadedFilePathRef.current = path
    setLoadedFilePathState(path)
  }, [])
  const observedSeqFor = useCallback((path: string): number | undefined => {
    const snap = loadedPathSeqRef.current
    if (!snap) return undefined
    return normalizePath(snap.path) === normalizePath(path) ? snap.seq : undefined
  }, [])
  useLayoutEffect(() => {
    // 此值描述本次真正提交的渲染分支，而不是刚调用过哪个 state setter。
    const inputPath = !selectedTrashItem && selectedFile !== null && loadedFilePath === selectedFile
      && !writeCoordinator.isFenced(selectedFile) ? selectedFile : null
    committedInputPathRef.current = inputPath
    const pending = loadingGuardWaitersRef.current
    loadingGuardWaitersRef.current = pending.filter((waiter) => waiter.path === inputPath)
    for (const waiter of pending) if (waiter.path !== inputPath) waiter.resolve()
  })
  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      committedInputPathRef.current = null
      const waiters = loadingGuardWaitersRef.current
      loadingGuardWaitersRef.current = []
      // 真正卸载结束输入观察；begin 恢复时还必须检查 cancelled，不能再发出 accept。
      for (const waiter of waiters) waiter.resolve()
    }
  }, [])

  const chapterFrontmatter = useMemo(() => {
    if (!selectedFile || getFileCategory(selectedFile) !== "markdown") return null
    const parsed = parseFrontmatter(fileContent)
    const fm = parsed.frontmatter as Record<string, unknown> | null
    if (!fm || !isChapterPage(fm)) return null
    return fm
  }, [fileContent, selectedFile])
  const chapterNumber = useMemo(() => {
    if (!chapterFrontmatter) return null
    const meta = parseChapterMeta(chapterFrontmatter)
    return meta?.chapterNumber ?? null
  }, [chapterFrontmatter])

  const {
    lastLoadedRef,
    fileContentRef,
    selectedFileRef,
    chapterToolbarRef,
    titleMeasureRef,
    setTitleInput,
    restoreRecovery,
    commitChapter,
    handleSave,
    writeGate,
  } = usePreviewChapterLifecycle({
    adoptionLeaseRef,
    adoptionRefreshPath,
    adoptionRefreshToken,
    adoptionRefreshTokenRef,
    adoptionStartsRef,
    bumpDataVersion,
    chapterTitleInputRef,
    clearFinalChapterSaveForPath,
    committedInputPathRef,
    deAiAbortRef,
    deAiGenerationRef,
    fileContent,
    finalChapterSave,
    loadGenerationRef,
    loadedFilePathRef,
    loadedPathSeqRef,
    loadingGuardWaitersRef,
    mountedRef,
    observedSeqFor,
    project,
    recoveredInputRef,
    recoveryReloadToken,
    saveTimerRef,
    selectedFile,
    setChapterTitleDraft,
    setChapterTitleEditing,
    setDeAiPreviewOpen,
    setDeAiProcessing,
    setFileContent,
    setFileTree,
    setLoadedFilePath,
    setRecoveryReloadToken,
    setSaveStatus,
    setSelectionTransformOpen,
    setShowCognition,
    setShowPersona,
    showCognition,
    showPersona,
    t,
    tRef,
    writeCoordinator,
    writeOwnerRef,
  })

  useEffect(() => {
    if (!writeGateRef) return
    writeGateRef.current = writeGate
    return () => {
      if (writeGateRef.current === writeGate) writeGateRef.current = null
    }
  }, [writeGate, writeGateRef])
  const canSaveAsFinal = Boolean(novelMode && project && selectedFile && chapterFrontmatter)
  const alreadyFinal = chapterFrontmatter ? isFinalChapter(chapterFrontmatter) : false
  const canFormatWriting = Boolean(selectedFile && getFileCategory(selectedFile) === "markdown" && isChapterPath(selectedFile))
  const canIngestOutline = Boolean(novelMode && project && selectedFile && getFileCategory(selectedFile) === "markdown" && isOutlinePath(selectedFile))
  const currentOutlineTask = useMemo(() => {
    if (!project || !selectedFile || !canIngestOutline) return null
    const normalizedSelectedFile = normalizePath(selectedFile)
    return outlineTasks
      .filter((task: OutlineGenerationTask) => (
        task.projectPath === project.path &&
        normalizePath(task.outlinePath ?? "") === normalizedSelectedFile &&
        (task.status === "ingesting" || task.status === "done" || task.status === "error")
      ))
      .sort((a: OutlineGenerationTask, b: OutlineGenerationTask) => b.updatedAt - a.updatedAt)[0] ?? null
  }, [canIngestOutline, outlineTasks, project, selectedFile])

  // 检测大纲是否已经提取过初始记忆（持久化状态）
  useEffect(() => {
    if (!canIngestOutline || !project || !selectedFile) {
      setOutlineIngested(false)
      setOutlineSnapshotNumber(null)
      return
    }
    const normalizedOutlinePath = normalizePath(selectedFile)
    /* v8 ignore next */
    const fileName = normalizedOutlinePath.split("/").pop() ?? "outline"
    const outlineName = fileName.replace(/\.\w+$/, "")
    let hash = 0
    for (let i = 0; i < outlineName.length; i++) {
      hash = ((hash << 5) - hash + outlineName.charCodeAt(i)) | 0
    }
    const outlineNum = -(Math.abs(hash % 999) + 1)
    setOutlineSnapshotNumber(outlineNum)
    let cancelled = false
    const prefix = `outline-${String(Math.abs(outlineNum)).padStart(3, "0")}`
    const jsonPath = `${normalizePath(project.path)}/.novel/snapshots/${prefix}.snapshot.json`
    void fileExists(jsonPath)
      .then((exists) => {
        if (!cancelled) setOutlineIngested(exists)
      })
      .catch((err) => {
        void err
        if (!cancelled) setOutlineIngested(false)
      })
    return () => {
      cancelled = true
    }
  }, [canIngestOutline, project, selectedFile])
  useEffect(() => {
    if (!canIngestOutline) return
    if (!currentOutlineTask?.message) return
    setSaveStatus(currentOutlineTask.message)
  }, [canIngestOutline, currentOutlineTask])
  const canViewSnapshot = Boolean(novelMode && project && chapterNumber !== null)
  const currentFinalChapterSave = finalChapterSave != null
    && project?.path != null
    && selectedFile != null
    && normalizePath(finalChapterSave.projectPath) === normalizePath(project.path)
    && normalizePath(finalChapterSave.filePath) === normalizePath(selectedFile)
    ? finalChapterSave
    : null
  const isFinalChapterSaving = currentFinalChapterSave?.saving ?? isSavingFinal
  const isOutlineIngesting = currentOutlineTask?.status === "ingesting"
  const reingestReceipt = saveStatus ? undefined : currentFinalChapterSave?.reingestReceipt
  const handleCopyReingestReceipt = useCallback(async () => {
    if (!reingestReceipt) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(reingestReceipt, null, 2))
      toast.success(t("novel.chapter.reingestReceiptCopied"))
    } catch {
      toast.error(t("novel.chapter.reingestReceiptCopyFailed"))
    }
  }, [reingestReceipt, t])

  // R4 共识（deepseek+glm）: 原 map 存的是**译文**，visibleSaveStatus 又对译文调 t(label, params)
  // ⇒ 二次翻译且 params 永远无法插值。改为存**键**，统一在 visibleSaveStatus 解析一次。
  const phaseLabelMap: Record<FinalChapterSavePhase, string> = {
    saving: "novel.chapter.savingAsFinal",
    reviewing: "novel.chapter.reviewInProgress",
    saved: "novel.chapter.savedAsFinal",
    reingesting: "novel.chapter.savingAsFinal",
    reingest_verified: "novel.chapter.reingestVerified",
    reingest_unverified: "novel.chapter.reingestUnverified",
    ingested: "novel.chapter.ingestSuccess",
    ingest_incomplete: "novel.chapter.savedWithMemoryStatus",
    blocked_by_review: "novel.chapter.reviewBlockedWithErrors",
    ingest_failed: "novel.chapter.ingestFailedRetry",
    ingest_no_llm: "novel.chapter.ingestNoLlmKey",
    ingest_no_chapter_number: "novel.chapter.ingestNoChapterNumber",
    ingest_not_final: "mainControl.draftIngestSkippedNotFinal",
    ingest_extract_failed: "novel.chapter.ingestExtractFailed",
    review_warnings: "novel.chapter.reviewWarningsButProceeding",
    review_failed_proceed: "novel.chapter.reviewFailedProceeding",
  }

  const visibleSaveStatus = (() => {
    if (saveStatus || !currentFinalChapterSave?.phase) return saveStatus
    const phase = currentFinalChapterSave.phase
    const label = phaseLabelMap[phase]
    const rawParams = currentFinalChapterSave.params
    const params = (phase === "ingest_failed" || phase === "ingest_extract_failed") && !rawParams?.message
      ? { ...rawParams, message: "unknown" }
      : rawParams
    const result = t(label, (params ?? {}) as never)
    return typeof result === "string" ? result : saveStatus
  })()
  const chapterHeader = useMemo(() => {
    if (!selectedFile || !isChapterPath(selectedFile) || getFileCategory(selectedFile) !== "markdown") return null
    return buildChapterEditorHeader(fileContent)
  }, [fileContent, selectedFile])
  // 空态快捷入口：文件树投影，不触发新 IO
  const recentChapterFiles = useMemo(() => collectRecentChapterFiles(fileTree ?? []), [fileTree])
  const chapterDisplayTitle = chapterHeader
    ? chapterHeader.heading || (selectedFile ? getChapterTitleFromPath(selectedFile) : "") /* v8 ignore start */ /* v8 ignore stop */
    : ""
  const chapterTitleMeasureText = (() => {
    const text = chapterTitleEditing ? chapterTitleDraft : chapterDisplayTitle
    return text || chapterDisplayTitle || chapterTitleDraft || "\u00A0"
  })()
  const chapterStatusTitle = chapterHeader
    ? chapterHeader.status === "final"
      ? t("preview.canonStatusTitle")
      : chapterHeader.status === "revised"
        ? t("preview.revisedStatusTitle")
        : chapterHeader.status === "archived"
          ? t("preview.archivedStatusTitle")
          : t("preview.draftStatusTitle")
    : undefined
  const chapterStatusMeta = chapterHeader ? (
    chapterHeader.status === "final" ? (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-success/35 bg-success/10 px-2 py-0.5 text-xs font-medium leading-5 text-success-foreground"
        title={chapterStatusTitle}
      >
        <Check className="h-3 w-3 shrink-0" />
        <span>{chapterHeader.statusLabel}</span>
      </span>
    ) : chapterHeader.status === "draft" ? (
      <span
        className="inline-flex shrink-0 items-center rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 text-xs font-medium leading-5 text-muted-foreground"
        title={chapterStatusTitle}
      >
        {chapterHeader.statusLabel}
      </span>
    ) : (
      <span className="shrink-0 text-sm leading-5 text-muted-foreground" title={chapterStatusTitle}>
        {chapterHeader.statusLabel}
      </span>
    )
  ) : null
  const chapterWordCountMeta = chapterHeader ? (
    <span className="shrink-0 text-sm leading-5 text-muted-foreground">
      {chapterHeader.wordCountLabel}
    </span>
  ) : null
  const chapterMeta = chapterHeader ? (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
      {chapterStatusMeta}
      {chapterWordCountMeta}
    </div>
  ) : null

  useEffect(() => {
    if (!chapterHeader) {
      setTitleInput("", false)
      setChapterTitleWidthPx(CHAPTER_TITLE_MIN_WIDTH_PX)
      return
    }
    if (!chapterTitleEditing) setTitleInput(chapterDisplayTitle, false)
  }, [chapterDisplayTitle, chapterHeader, chapterTitleEditing, setTitleInput])

  useLayoutEffect(() => {
    if (!chapterHeader) return
    const measure = titleMeasureRef.current
    if (!measure) return
    const measuredWidth = Math.ceil(measure.getBoundingClientRect().width)
    const extraWidth = chapterTitleEditing ? CHAPTER_TITLE_EDITING_EXTRA_WIDTH_PX : CHAPTER_TITLE_RESTING_EXTRA_WIDTH_PX
    const nextWidth = Math.max(measuredWidth + extraWidth, CHAPTER_TITLE_MIN_WIDTH_PX)
    setChapterTitleWidthPx((currentWidth) => currentWidth === nextWidth ? currentWidth : nextWidth)
  }, [chapterHeader, chapterTitleEditing, chapterTitleMeasureText, titleMeasureRef])

  useLayoutEffect(() => {
    const element = chapterToolbarRef.current
    if (!element) return

    const update = () => {
      setChapterToolbarCompact(shouldUseCompactChapterToolbar(element.getBoundingClientRect().width))
    }

    update()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update)
      return () => window.removeEventListener("resize", update)
    }

    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [chapterHeader, chapterToolbarRef, loadedFilePath, selectedFile])

  useEffect(() => {
    if (!chapterToolbarCompact) {
      setChapterToolbarMoreOpen(false)
    }
  }, [chapterToolbarCompact])

  const {
    commitChapterTitleDraft,
    cancelChapterTitleEditing,
    handleSaveAsFinal,
    handleReingest,
    handleFormatWriting,
    handleIngestOutline,
  } = usePreviewChapterActions({
    bumpDataVersion,
    canFormatWriting,
    canIngestOutline,
    chapterDisplayTitle,
    chapterFrontmatter,
    chapterHeader,
    chapterNumber,
    chapterTitleInputRef,
    clearFinalChapterSaveForPath,
    commitChapter,
    fileContentRef,
    isOutlineIngesting,
    lastLoadedRef,
    mountedRef,
    observedSeqFor,
    project,
    restoreRecovery,
    saveTimerRef,
    selectedFile,
    selectedFileRef,
    setFileContent,
    setFinalChapterSave,
    setIsSavingFinal,
    setSaveStatus,
    setTitleInput,
    t,
    writeCoordinator,
  })

  const {
    handleDeAiProcess,
    handleDeAiModeChange,
    handleDeAiBatchStart,
    handleDeAiBatchCancel,
    handleDeAiBatchAcceptAll,
    handleDeAiBatchAcceptChapter,
    handleDeAiBatchRejectChapter,
    handleDeAiBatchClose,
    handleDeAiApply,
    handleDeAiSaveDraft,
    handleDeAiClose,
  } = usePreviewDeAi({
    batchAbortRef,
    batchRunning,
    bumpDataVersion,
    deAiAbortRef,
    deAiBatchActionBusyRef,
    deAiCandidateContent,
    deAiEditError,
    deAiEditResult,
    deAiGenerationRef,
    deAiMode,
    deAiProcessing,
    deAiSourceContent,
    fileContent,
    handleSave,
    mountedRef,
    project,
    selectedFile,
    selectedFileRef,
    setBatchChapters,
    setBatchDialogOpen,
    setBatchProgress,
    setBatchRunning,
    setBatchSummary,
    setDeAiBatchActionBusy,
    setDeAiCandidateContent,
    setDeAiDetectResult,
    setDeAiEditError,
    setDeAiEditResult,
    setDeAiMode,
    setDeAiPreviewOpen,
    setDeAiProcessing,
    setDeAiSourceContent,
    setFileTree,
    setSaveStatus,
    t,
    writeCoordinator,
  })

  const {
    handleSelectionActionCancel,
    handleSelectionAction,
    handleApplySelectionTransform,
    handleCloseSelectionTransform,
  } = usePreviewSelectionTransform({
    fileContent,
    handleSave,
    mountedRef,
    project,
    selectedFileRef,
    selectionActionAbortRef,
    selectionActionFirstTokenRef,
    selectionActionInFlightRef,
    selectionActionTimedOutRef,
    selectionTransformCandidateContent,
    selectionTransformSelection,
    setSaveStatus,
    setSelectionActionPending,
    setSelectionTransformAction,
    setSelectionTransformCandidateContent,
    setSelectionTransformOpen,
    setSelectionTransformSelection,
    setSelectionTransformSourceContent,
    t,
  })

  async function handleRestoreTrash() {
    if (!project || !selectedTrashItem || restoringTrash) return
    setRestoringTrash(true)
    try {
      const pp = normalizePath(project.path)
      const result = await restoreTrashItem(pp, selectedTrashItem.id)
      try {
        setFileTree(await listDirectory(pp))
      } catch {
        // 目录刷新失败不阻断已完成的恢复
      }
      bumpDataVersion()
      setSelectedTrashItem(null)
      if (result.item.kind !== "history") {
        setActiveView("wiki")
        setSelectedFile(result.restoredPath)
      }
    } catch (err) {
      console.error("[PreviewPanel] restore failed:", err)
    } finally {
      setRestoringTrash(false)
    }
  }

  // Check if we're showing a trash item
  if (selectedTrashItem) {
    const category = getFileCategory(selectedTrashItem.originalPath)
    const trashPreviewBody = category === "markdown"
      ? parseFrontmatter(fileContent).body
      : fileContent
    return (
      <TrashPreview
        item={selectedTrashItem}
        body={trashPreviewBody}
        fileContent={fileContent}
        category={category}
        restoring={restoringTrash}
        canRestore={Boolean(project)}
        onRestore={() => void handleRestoreTrash()}
        onClose={() => setSelectedTrashItem(null)}
        t={t}
      />
    )
  }

  if (!selectedFile) {
    return (
      <ChapterEmptyState
        recentChapters={recentChapterFiles}
        onSelectChapter={(path) => setSelectedFile(path)}
      />
    )
  }

  const category = getFileCategory(selectedFile)
  const isSelectedChapter = isChapterPath(selectedFile)
  const activeHighlightRequest = pendingEditorHighlight?.path === selectedFile ? pendingEditorHighlight : null
  const hasChapterToolbarActions = Boolean(
    chapterHeader ||
    canIngestOutline ||
    canSaveAsFinal ||
    canFormatWriting ||
    canViewSnapshot ||
    (novelMode && project)
  )

  if (loadedFilePath !== selectedFile || (selectedFile !== null && writeCoordinator.isFenced(selectedFile))) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        {t("preview.loading", { defaultValue: "正在加载..." })}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <ChapterToolbarHeader
        toolbarRef={chapterToolbarRef}
        titleMeasureRef={titleMeasureRef}
        chapterHeader={chapterHeader}
        chapterTitleDraft={chapterTitleDraft}
        chapterDisplayTitle={chapterDisplayTitle}
        chapterTitleMeasureText={chapterTitleMeasureText}
        chapterTitleWidthPx={chapterTitleWidthPx}
        chapterToolbarCompact={chapterToolbarCompact}
        chapterMeta={chapterMeta}
        hasChapterToolbarActions={hasChapterToolbarActions}
        chapterToolbarMoreOpen={chapterToolbarMoreOpen}
        onToggleMoreOpen={() => setChapterToolbarMoreOpen((open) => !open)}
        onCloseMoreMenu={() => setChapterToolbarMoreOpen(false)}
        chatExpanded={chatExpanded}
        onToggleChat={() => setChatExpanded(getNextChatExpanded(chatExpanded))}
        deAiProcessing={deAiProcessing}
        onDeAiProcess={() => void handleDeAiProcess()}
        hasProject={Boolean(project)}
        batchRunning={batchRunning}
        onDeAiBatchStart={() => void handleDeAiBatchStart()}
        canIngestOutline={canIngestOutline}
        onIngestOutline={() => handleIngestOutline()}
        isOutlineIngesting={isOutlineIngesting}
        outlineIngested={outlineIngested}
        onOpenUnpackOutline={() => setShowUnpackOutlineDialog(true)}
        outlineSnapshotNumber={outlineSnapshotNumber}
        onShowOutlineSnapshot={() => setShowOutlineSnapshot(true)}
        canSaveAsFinal={canSaveAsFinal}
        alreadyFinal={alreadyFinal}
        onSaveAsFinal={() => void handleSaveAsFinal()}
        onReingest={() => void handleReingest()}
        isFinalChapterSaving={isFinalChapterSaving}
        canFormatWriting={canFormatWriting}
        onFormatWriting={() => void handleFormatWriting()}
        canViewSnapshot={canViewSnapshot}
        onShowSnapshot={() => setShowSnapshot(true)}
        novelMode={novelMode}
        onShowCognition={() => setShowCognition(true)}
        onShowPersona={() => setShowPersona(true)}
        onClosePreview={() => setSelectedFile(null)}
        onTitleFocus={() => {
          const current = chapterTitleInputRef.current
          if (current.editing) {
            setTitleInput(current.draft, true, false, current.dirty)
          } else {
            setTitleInput(chapterDisplayTitle, true, false, false)
          }
        }}
        onTitleChange={(value) => setTitleInput(value, true, true, value !== chapterDisplayTitle)}
        onTitleCommit={() => void commitChapterTitleDraft()}
        onTitleCancel={() => cancelChapterTitleEditing()}
        visibleSaveStatus={visibleSaveStatus}
        onCopyReingestReceipt={reingestReceipt ? () => void handleCopyReingestReceipt() : undefined}
        selectionActionPending={selectionActionPending}
        onCancelSelectionAction={handleSelectionActionCancel}
        showInspector={Boolean(isSelectedChapter && project)}
        inspectorProjectPath={project?.path ?? ""}
        inspectorChapterId={selectedFile ?? ""}
        inspectorRefreshKey={fileContent}
      />
      <div className={getPreviewContentContainerClass(isSelectedChapter)} onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s"
          && selectedFile && recoveredInputRef.current?.path === normalizePath(selectedFile)) {
          event.preventDefault()
          event.stopPropagation()
          handleSave(fileContentRef.current, true)
        }
      }}>
        {category === "markdown" ? (
          <WikiEditor
            key={selectedFile}
            content={fileContent}
            onSave={handleSave}
            defaultMode={inferEditorMode(selectedFile)}
            immersiveWriting={isChapterPath(selectedFile)}
            onSelectionAction={isChapterPath(selectedFile) ? handleSelectionAction : undefined}
            selectionActionDisabled={selectionActionPending}
            highlightRequest={activeHighlightRequest}
            onHighlightHandled={() => {
              if (activeHighlightRequest) setPendingEditorHighlight(null)
            }}
          />
        ) : (
          <FilePreview
            key={selectedFile}
            filePath={selectedFile}
            textContent={fileContent}
          />
        )}
      </div>
      {showSnapshot && project && chapterNumber !== null ? (
        <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("common.loading")}</div>}>
          <SnapshotViewer
            projectPath={project.path}
            chapterNumber={chapterNumber}
            onClose={() => setShowSnapshot(false)}
          />
        </Suspense>
      ) : null}
      <PreviewOutlineOverlays
        showOutlineSnapshot={showOutlineSnapshot}
        projectPath={project?.path ?? null}
        outlineSnapshotNumber={outlineSnapshotNumber}
        unpackOpen={showUnpackOutlineDialog}
        onUnpackOpenChange={setShowUnpackOutlineDialog}
        outlineContent={fileContent}
        onCloseOutlineSnapshot={() => setShowOutlineSnapshot(false)}
        t={t}
      />
      <PreviewCognitionOverlays
        showCognition={showCognition}
        showPersona={showPersona}
        projectPath={project?.path ?? null}
        onCloseCognition={() => setShowCognition(false)}
        onClosePersona={() => setShowPersona(false)}
        t={t}
      />
      <DeAiPreviewDialog
        open={deAiPreviewOpen}
        sourceContent={deAiSourceContent}
        candidateContent={deAiCandidateContent}
        mode={deAiMode}
        detectResult={deAiDetectResult}
        editResult={deAiEditResult}
        editError={deAiEditError}
        processing={deAiProcessing}
        onModeChange={(mode) => void handleDeAiModeChange(mode)}
        onApply={handleDeAiApply}
        onSaveDraft={() => void handleDeAiSaveDraft()}
        onClose={handleDeAiClose}
      />
      <DeAiBatchDialog
        open={batchDialogOpen}
        running={batchRunning}
        busy={deAiBatchActionBusy}
        progress={batchProgress}
        summary={batchSummary}
        chapters={batchChapters}
        onCancel={handleDeAiBatchCancel}
        onAcceptAll={() => void handleDeAiBatchAcceptAll()}
        onAcceptChapter={(n) => void handleDeAiBatchAcceptChapter(n)}
        onRejectChapter={(n) => void handleDeAiBatchRejectChapter(n)}
        onClose={handleDeAiBatchClose}
      />
      <TextTransformPreviewDialog
        open={selectionTransformOpen}
        title={selectionTransformAction === "polish" ? t("preview.aiPolishPreview") : t("preview.deAiPreview")}
        description={t("preview.transformDesc")}
        sourceLabel={t("preview.sourceFragment")}
        candidateLabel={selectionTransformAction === "polish" ? t("preview.polishResult") : t("preview.deAiResult")}
        sourceContent={selectionTransformSourceContent}
        candidateContent={selectionTransformCandidateContent}
        applyLabel={t("preview.replaceSelection")}
        onApply={handleApplySelectionTransform}
        onClose={handleCloseSelectionTransform}
      />
    </div>
  )
}
