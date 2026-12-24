import { Suspense, lazy, memo, useEffect, useCallback, useMemo, useRef, useState, useLayoutEffect } from "react"
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { Check } from "lucide-react"
import { useWikiStore, type FinalChapterSavePhase, type WikiState } from "@/stores/wiki-store"
import { fileExists, listDirectory } from "@/commands/fs"
import { isChapterPage, isFinalChapter, parseChapterMeta } from "@/lib/novel/chapter"
import { DEFAULT_DE_AI_MODE, type DeAiBatchProgress, type DeAiBatchSummary, type DeAiMode, type DeAiDetectResult, type DeAiSpanApplyResult, type DeAiEditError } from "@/lib/novel/de-ai"
import { normalizePath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { restoreTrashItem } from "@/lib/trash"
import { getFileCategory } from "@/lib/file-types"
import { WikiEditor } from "@/components/editor/wiki-editor"
import { FilePreview } from "@/components/editor/file-preview"
import { EditorDiskConflictBanner } from "@/components/editor/editor-disk-conflict-banner"
import { EditorShortcutsDialog, useEditorShortcutsHotkey } from "@/components/editor/editor-shortcuts-dialog"
import { EditorSplitReferencePane } from "@/components/editor/editor-split-reference-pane"
import type { SelectionTransformOptions } from "@/components/editor/editor-inline-ai-bar"
import { TrashPreview } from "@/components/layout/trash-preview"
import type { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { getCachedChapterEditorHeader, getCachedFrontmatter } from "./preview-chapter-lifecycle-helpers"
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
import { DeAiBatchDialog } from "@/components/novel/de-ai-batch-dialog"
import { PreviewOutlineOverlays } from "./preview-outline-overlays"
import { TextTransformPreviewDialog } from "@/components/novel/text-transform-preview-dialog"
import { getPreviewContentContainerClass, shouldUseCompactChapterToolbar } from "@/lib/workspace-layout"
import { useOutlineGenerationStore, type OutlineGenerationTask } from "@/stores/outline-generation-store"
import type { ChapterBodySelection, ChapterSelectionAction } from "@/lib/chapter-selection"
import { ChapterEmptyState } from "./chapter-empty-state"
import { ChapterToolbarHeader, type ChapterToolbarHeaderProps } from "./preview-chapter-toolbar"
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

const LazyDeAiPreviewDialog = lazy(() =>
  import("@/components/novel/de-ai-preview-dialog").then((m) => ({
    default: m.DeAiPreviewDialog,
  })),
)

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

// R4 共识（deepseek+glm）: 原 map 存的是**译文**，visibleSaveStatus 又对译文调 t(label, params)
// ⇒ 二次翻译且 params 永远无法插值。改为存**键**，统一在 visibleSaveStatus 解析一次。
const PHASE_LABEL_MAP: Record<FinalChapterSavePhase, string> = {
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

function resolveVisibleSaveStatus(
  saveStatus: string,
  currentFinalChapterSave: WikiState["finalChapterSave"],
  t: TFunction,
): string {
  if (saveStatus || !currentFinalChapterSave?.phase) return saveStatus
  const phase = currentFinalChapterSave.phase
  const label = PHASE_LABEL_MAP[phase]
  const rawParams = currentFinalChapterSave.params
  const params = (phase === "ingest_failed" || phase === "ingest_extract_failed") && !rawParams?.message
    ? { ...rawParams, message: "unknown" }
    : rawParams
  const result = t(label, (params ?? {}) as never)
  return typeof result === "string" ? result : saveStatus
}

function computeOutlineSnapshotNumber(selectedFile: string): number {
  const normalizedOutlinePath = normalizePath(selectedFile)
  const fileName = normalizedOutlinePath.split("/").pop()!
  const outlineName = fileName.replace(/\.\w+$/, "")
  let hash = 0
  for (let i = 0; i < outlineName.length; i++) {
    hash = ((hash << 5) - hash + outlineName.charCodeAt(i)) | 0
  }
  return -(Math.abs(hash % 999) + 1)
}

function usePreviewStoreBindings() {
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const selectedTrashItem = useWikiStore((s) => s.selectedTrashItem)
  const setSelectedTrashItem = useWikiStore((s) => s.setSelectedTrashItem)
  const activeView = useWikiStore((s) => s.activeView)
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

  return {
    project, selectedFile, selectedTrashItem, setSelectedTrashItem, activeView, setActiveView,
    fileContent, novelMode, chatExpanded, setChatExpanded, setFileContent,
    setFileTree, setSelectedFile, fileTree, pendingEditorHighlight, setPendingEditorHighlight,
    bumpDataVersion, finalChapterSave, setFinalChapterSave, clearFinalChapterSaveForPath, outlineTasks,
  }
}

function usePreviewCoreState(
  adoptionRefreshToken: number,
  selectedFile: string | null,
  selectedTrashItem: WikiState["selectedTrashItem"],
  writeCoordinator: ReturnType<typeof getChapterWriteCoordinator>,
) {
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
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

  return {
    saveTimerRef, writeOwnerRef, mountedRef, adoptionLeaseRef, adoptionStartsRef,
    loadGenerationRef, recoveredInputRef, committedInputPathRef, loadingGuardWaitersRef,
    adoptionRefreshTokenRef, loadedFilePath, loadedFilePathRef, loadedPathSeqRef,
    recoveryReloadToken, setRecoveryReloadToken, setLoadedFilePath, observedSeqFor,
  }
}

function usePreviewDeAiAndSelectionState() {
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
  const [batchChapters, setBatchChapters] = useState<Array<{ chapterNumber: number; status: string; lastError?: string; selfCheckSummary?: string }>>([])
  const batchAbortRef = useRef<AbortController | null>(null)
  const [deAiSourceContent, setDeAiSourceContent] = useState("")
  const [deAiCandidateContent, setDeAiCandidateContent] = useState("")
  const [selectionTransformOpen, setSelectionTransformOpen] = useState(false)
  const [selectionTransformAction, setSelectionTransformAction] = useState<ChapterSelectionAction | null>(null)
  const [selectionTransformInstruction, setSelectionTransformInstruction] = useState<string | null>(null)
  const [selectionTransformSelection, setSelectionTransformSelection] = useState<ChapterBodySelection | null>(null)
  const [selectionTransformSourceContent, setSelectionTransformSourceContent] = useState("")
  const [selectionTransformCandidateContent, setSelectionTransformCandidateContent] = useState("")
  const [selectionTransformConflict, setSelectionTransformConflict] = useState<string | null>(null)

  return {
    deAiProcessing, setDeAiProcessing, deAiPreviewOpen, setDeAiPreviewOpen,
    deAiMode, setDeAiMode, deAiDetectResult, setDeAiDetectResult,
    deAiEditResult, setDeAiEditResult, deAiEditError, setDeAiEditError,
    deAiGenerationRef, deAiAbortRef,
    selectionActionPending, setSelectionActionPending,
    selectionActionInFlightRef, selectionActionAbortRef,
    selectionActionTimedOutRef, selectionActionFirstTokenRef,
    batchRunning, setBatchRunning, deAiBatchActionBusy, setDeAiBatchActionBusy,
    deAiBatchActionBusyRef, batchProgress, setBatchProgress,
    batchSummary, setBatchSummary, batchDialogOpen, setBatchDialogOpen,
    batchChapters, setBatchChapters, batchAbortRef,
    deAiSourceContent, setDeAiSourceContent, deAiCandidateContent, setDeAiCandidateContent,
    selectionTransformOpen, setSelectionTransformOpen, selectionTransformAction, setSelectionTransformAction,
    selectionTransformInstruction, setSelectionTransformInstruction,
    selectionTransformSelection, setSelectionTransformSelection,
    selectionTransformSourceContent, setSelectionTransformSourceContent,
    selectionTransformCandidateContent, setSelectionTransformCandidateContent,
    selectionTransformConflict, setSelectionTransformConflict,
  }
}

function usePreviewUiState(selectedFile: string | null) {
  const [isSavingFinal, setIsSavingFinal] = useState(false)
  const [saveStatus, setSaveStatus] = useState<string>("")
  const [restoringTrash, setRestoringTrash] = useState(false)
  const [showSnapshot, setShowSnapshot] = useState(false)
  const [showOutlineSnapshot, setShowOutlineSnapshot] = useState(false)
  const [outlineSnapshotNumber, setOutlineSnapshotNumber] = useState<number | null>(null)
  const [outlineIngested, setOutlineIngested] = useState(false)
  const [showCognition, setShowCognition] = useState(false)
  const [showPersona, setShowPersona] = useState(false)
  const [showUnpackOutlineDialog, setShowUnpackOutlineDialog] = useState(false)
  const [chapterTitleDraft, setChapterTitleDraft] = useState("")
  const [chapterTitleEditing, setChapterTitleEditing] = useState(false)
  const chapterTitleInputRef = useRef({ path: selectedFile, draft: "", editing: false, dirty: false, revision: 0 })
  const [chapterTitleWidthPx, setChapterTitleWidthPx] = useState(CHAPTER_TITLE_MIN_WIDTH_PX)
  const [chapterToolbarCompact, setChapterToolbarCompact] = useState(true)
  const [chapterToolbarMoreOpen, setChapterToolbarMoreOpen] = useState(false)
  const [splitReferenceOpen, setSplitReferenceOpen] = useState(false)
  const [shortcutsDialogOpen, setShortcutsDialogOpen] = useState(false)

  return {
    isSavingFinal, setIsSavingFinal, saveStatus, setSaveStatus,
    restoringTrash, setRestoringTrash, showSnapshot, setShowSnapshot,
    showOutlineSnapshot, setShowOutlineSnapshot, outlineSnapshotNumber, setOutlineSnapshotNumber,
    outlineIngested, setOutlineIngested, showCognition, setShowCognition,
    showPersona, setShowPersona, showUnpackOutlineDialog, setShowUnpackOutlineDialog,
    chapterTitleDraft, setChapterTitleDraft, chapterTitleEditing, setChapterTitleEditing,
    chapterTitleInputRef, chapterTitleWidthPx, setChapterTitleWidthPx,
    chapterToolbarCompact, setChapterToolbarCompact, chapterToolbarMoreOpen, setChapterToolbarMoreOpen,
    splitReferenceOpen, setSplitReferenceOpen, shortcutsDialogOpen, setShortcutsDialogOpen,
  }
}

interface PreviewWiringContext {
  core: ReturnType<typeof usePreviewCoreState>
  ui: ReturnType<typeof usePreviewUiState>
  deAi: ReturnType<typeof usePreviewDeAiAndSelectionState>
  store: ReturnType<typeof usePreviewStoreBindings>
  writeCoordinator: ReturnType<typeof getChapterWriteCoordinator>
  t: TFunction
}

function useChapterFrontmatter(selectedFile: string | null, fileContent: string) {
  const chapterFrontmatter = useMemo(() => {
    if (!selectedFile || getFileCategory(selectedFile) !== "markdown") return null
    const parsed = getCachedFrontmatter(fileContent)
    const fm = parsed.frontmatter as Record<string, unknown> | null
    if (!fm || !isChapterPage(fm)) return null
    return fm
  }, [fileContent, selectedFile])

  const chapterNumber = useMemo(() => {
    if (!chapterFrontmatter) return null
    const meta = parseChapterMeta(chapterFrontmatter)
    return meta?.chapterNumber ?? null
  }, [chapterFrontmatter])

  return { chapterFrontmatter, chapterNumber }
}

function useOutlineIngestionState(
  canIngestOutline: boolean,
  store: ReturnType<typeof usePreviewStoreBindings>,
  ui: ReturnType<typeof usePreviewUiState>,
) {
  const { project, selectedFile, outlineTasks } = store
  const { setOutlineIngested, setOutlineSnapshotNumber, setSaveStatus } = ui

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
    const outlineNum = computeOutlineSnapshotNumber(selectedFile)
    setOutlineSnapshotNumber(outlineNum)
    let cancelled = false
    const prefix = `outline-${String(Math.abs(outlineNum)).padStart(3, "0")}`
    const jsonPath = `${normalizePath(project.path)}/.novel/snapshots/${prefix}.snapshot.json`
    void fileExists(jsonPath)
      .then((exists) => { if (!cancelled) setOutlineIngested(exists) })
      .catch((err) => {
        void err
        if (!cancelled) setOutlineIngested(false)
      })
    return () => { cancelled = true }
  }, [canIngestOutline, project, selectedFile, setOutlineIngested, setOutlineSnapshotNumber])

  useEffect(() => {
    if (!canIngestOutline || !currentOutlineTask?.message) return
    setSaveStatus(currentOutlineTask.message)
  }, [canIngestOutline, currentOutlineTask, setSaveStatus])

  return currentOutlineTask
}

function useChapterHeaderLayout({
  selectedFile,
  fileContent,
  language,
  loadedFilePath,
  chapterTitleDraft,
  chapterTitleEditing,
  chapterToolbarCompact,
  chapterToolbarRef,
  titleMeasureRef,
  setTitleInput,
  setChapterTitleWidthPx,
  setChapterToolbarCompact,
  setChapterToolbarMoreOpen,
}: {
  selectedFile: string | null
  fileContent: string
  language: string
  loadedFilePath: string | null
  chapterTitleDraft: string
  chapterTitleEditing: boolean
  chapterToolbarCompact: boolean
  chapterToolbarRef: RefObject<HTMLDivElement | null>
  titleMeasureRef: RefObject<HTMLSpanElement | null>
  setTitleInput: (draft: string, editing: boolean, userIntent?: boolean, nextDirty?: boolean) => void
  setChapterTitleWidthPx: Dispatch<SetStateAction<number>>
  setChapterToolbarCompact: Dispatch<SetStateAction<boolean>>
  setChapterToolbarMoreOpen: Dispatch<SetStateAction<boolean>>
}) {
  const chapterHeader = useMemo(() => {
    if (!selectedFile || !isChapterPath(selectedFile) || getFileCategory(selectedFile) !== "markdown") return null
    return getCachedChapterEditorHeader(fileContent, language)
  }, [fileContent, language, selectedFile])

  const chapterDisplayTitle = chapterHeader
    ? chapterHeader.heading || (selectedFile ? getChapterTitleFromPath(selectedFile) : "")
    : ""
  const chapterTitleMeasureText = (() => {
    const text = chapterTitleEditing ? chapterTitleDraft : chapterDisplayTitle
    return text || chapterDisplayTitle || chapterTitleDraft || "\u00A0"
  })()

  useEffect(() => {
    if (!chapterHeader) {
      setTitleInput("", false)
      setChapterTitleWidthPx(CHAPTER_TITLE_MIN_WIDTH_PX)
      return
    }
    if (!chapterTitleEditing) setTitleInput(chapterDisplayTitle, false)
  }, [chapterDisplayTitle, chapterHeader, chapterTitleEditing, setChapterTitleWidthPx, setTitleInput])

  useLayoutEffect(() => {
    if (!chapterHeader) return
    const measure = titleMeasureRef.current
    if (!measure) return
    const measuredWidth = Math.ceil(measure.getBoundingClientRect().width)
    const extraWidth = chapterTitleEditing ? CHAPTER_TITLE_EDITING_EXTRA_WIDTH_PX : CHAPTER_TITLE_RESTING_EXTRA_WIDTH_PX
    const nextWidth = Math.max(measuredWidth + extraWidth, CHAPTER_TITLE_MIN_WIDTH_PX)
    setChapterTitleWidthPx((currentWidth) => currentWidth === nextWidth ? currentWidth : nextWidth)
  }, [chapterHeader, chapterTitleEditing, chapterTitleMeasureText, setChapterTitleWidthPx, titleMeasureRef])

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
  }, [chapterHeader, chapterToolbarRef, loadedFilePath, selectedFile, setChapterToolbarCompact])

  useEffect(() => {
    if (!chapterToolbarCompact) setChapterToolbarMoreOpen(false)
  }, [chapterToolbarCompact, setChapterToolbarMoreOpen])

  return { chapterHeader, chapterDisplayTitle, chapterTitleMeasureText }
}

function usePreviewLifecycleWiring(
  ctx: PreviewWiringContext,
  adoptionRefreshPath: string,
  adoptionRefreshToken: number,
  tRef: RefObject<TFunction>,
  writeGateRef?: MutableRefObject<PreviewPanelWriteGate | null>,
) {
  const { core, ui, deAi, store, writeCoordinator, t } = ctx
  const lifecycle = usePreviewChapterLifecycle({
    adoptionLeaseRef: core.adoptionLeaseRef,
    adoptionRefreshPath,
    adoptionRefreshToken,
    adoptionRefreshTokenRef: core.adoptionRefreshTokenRef,
    adoptionStartsRef: core.adoptionStartsRef,
    bumpDataVersion: store.bumpDataVersion,
    chapterTitleInputRef: ui.chapterTitleInputRef,
    clearFinalChapterSaveForPath: store.clearFinalChapterSaveForPath,
    committedInputPathRef: core.committedInputPathRef,
    deAiAbortRef: deAi.deAiAbortRef,
    deAiGenerationRef: deAi.deAiGenerationRef,
    fileContent: store.fileContent,
    finalChapterSave: store.finalChapterSave,
    loadGenerationRef: core.loadGenerationRef,
    loadedFilePathRef: core.loadedFilePathRef,
    loadedPathSeqRef: core.loadedPathSeqRef,
    loadingGuardWaitersRef: core.loadingGuardWaitersRef,
    mountedRef: core.mountedRef,
    observedSeqFor: core.observedSeqFor,
    project: store.project,
    recoveredInputRef: core.recoveredInputRef,
    recoveryReloadToken: core.recoveryReloadToken,
    saveTimerRef: core.saveTimerRef,
    selectedFile: store.selectedFile,
    setChapterTitleDraft: ui.setChapterTitleDraft,
    setChapterTitleEditing: ui.setChapterTitleEditing,
    setDeAiPreviewOpen: deAi.setDeAiPreviewOpen,
    setDeAiProcessing: deAi.setDeAiProcessing,
    setFileContent: store.setFileContent,
    setFileTree: store.setFileTree,
    setLoadedFilePath: core.setLoadedFilePath,
    setRecoveryReloadToken: core.setRecoveryReloadToken,
    setSaveStatus: ui.setSaveStatus,
    setSelectionTransformOpen: deAi.setSelectionTransformOpen,
    setShowCognition: ui.setShowCognition,
    setShowPersona: ui.setShowPersona,
    showCognition: ui.showCognition,
    showPersona: ui.showPersona,
    t,
    tRef,
    writeCoordinator,
    writeOwnerRef: core.writeOwnerRef,
  })

  useEffect(() => {
    if (!writeGateRef) return
    writeGateRef.current = lifecycle.writeGate
    return () => {
      if (writeGateRef.current === lifecycle.writeGate) writeGateRef.current = null
    }
  }, [lifecycle.writeGate, writeGateRef])

  return lifecycle
}

function usePreviewChapterActionsWiring(
  ctx: PreviewWiringContext,
  lifecycle: ReturnType<typeof usePreviewChapterLifecycle>,
  flags: {
    canFormatWriting: boolean
    canIngestOutline: boolean
    chapterDisplayTitle: string
    chapterFrontmatter: Record<string, unknown> | null
    chapterHeader: ReturnType<typeof buildChapterEditorHeader> | null
    chapterNumber: number | null
    isOutlineIngesting: boolean
  },
) {
  const { core, ui, store, writeCoordinator, t } = ctx
  return usePreviewChapterActions({
    bumpDataVersion: store.bumpDataVersion,
    canFormatWriting: flags.canFormatWriting,
    canIngestOutline: flags.canIngestOutline,
    chapterDisplayTitle: flags.chapterDisplayTitle,
    chapterFrontmatter: flags.chapterFrontmatter,
    chapterHeader: flags.chapterHeader,
    chapterNumber: flags.chapterNumber,
    chapterTitleInputRef: ui.chapterTitleInputRef,
    clearFinalChapterSaveForPath: store.clearFinalChapterSaveForPath,
    commitChapter: lifecycle.commitChapter,
    fileContentRef: lifecycle.fileContentRef,
    isOutlineIngesting: flags.isOutlineIngesting,
    lastLoadedRef: lifecycle.lastLoadedRef,
    mountedRef: core.mountedRef,
    observedSeqFor: core.observedSeqFor,
    project: store.project,
    restoreRecovery: lifecycle.restoreRecovery,
    saveTimerRef: core.saveTimerRef,
    selectedFile: store.selectedFile,
    selectedFileRef: lifecycle.selectedFileRef,
    setFileContent: store.setFileContent,
    setFinalChapterSave: store.setFinalChapterSave,
    setIsSavingFinal: ui.setIsSavingFinal,
    setSaveStatus: ui.setSaveStatus,
    setTitleInput: lifecycle.setTitleInput,
    t,
    writeCoordinator,
  })
}

function usePreviewDeAiWiring(
  ctx: PreviewWiringContext,
  lifecycle: ReturnType<typeof usePreviewChapterLifecycle>,
) {
  const { core, ui, deAi, store, writeCoordinator, t } = ctx
  return usePreviewDeAi({
    batchAbortRef: deAi.batchAbortRef,
    batchRunning: deAi.batchRunning,
    bumpDataVersion: store.bumpDataVersion,
    deAiAbortRef: deAi.deAiAbortRef,
    deAiBatchActionBusyRef: deAi.deAiBatchActionBusyRef,
    deAiCandidateContent: deAi.deAiCandidateContent,
    deAiEditError: deAi.deAiEditError,
    deAiEditResult: deAi.deAiEditResult,
    deAiGenerationRef: deAi.deAiGenerationRef,
    deAiMode: deAi.deAiMode,
    deAiProcessing: deAi.deAiProcessing,
    deAiSourceContent: deAi.deAiSourceContent,
    fileContent: store.fileContent,
    handleSave: lifecycle.handleSave,
    mountedRef: core.mountedRef,
    project: store.project,
    selectedFile: store.selectedFile,
    selectedFileRef: lifecycle.selectedFileRef,
    setBatchChapters: deAi.setBatchChapters,
    setBatchDialogOpen: deAi.setBatchDialogOpen,
    setBatchProgress: deAi.setBatchProgress,
    setBatchRunning: deAi.setBatchRunning,
    setBatchSummary: deAi.setBatchSummary,
    setDeAiBatchActionBusy: deAi.setDeAiBatchActionBusy,
    setDeAiCandidateContent: deAi.setDeAiCandidateContent,
    setDeAiDetectResult: deAi.setDeAiDetectResult,
    setDeAiEditError: deAi.setDeAiEditError,
    setDeAiEditResult: deAi.setDeAiEditResult,
    setDeAiMode: deAi.setDeAiMode,
    setDeAiPreviewOpen: deAi.setDeAiPreviewOpen,
    setDeAiProcessing: deAi.setDeAiProcessing,
    setDeAiSourceContent: deAi.setDeAiSourceContent,
    setFileTree: store.setFileTree,
    setSaveStatus: ui.setSaveStatus,
    t,
    writeCoordinator,
  })
}

function usePreviewSelectionWiring(
  ctx: PreviewWiringContext,
  lifecycle: ReturnType<typeof usePreviewChapterLifecycle>,
) {
  const { core, ui, deAi, store, t } = ctx
  return usePreviewSelectionTransform({
    fileContent: store.fileContent,
    handleSave: lifecycle.handleSave,
    mountedRef: core.mountedRef,
    project: store.project,
    selectedFileRef: lifecycle.selectedFileRef,
    selectionActionAbortRef: deAi.selectionActionAbortRef,
    selectionActionFirstTokenRef: deAi.selectionActionFirstTokenRef,
    selectionActionInFlightRef: deAi.selectionActionInFlightRef,
    selectionActionTimedOutRef: deAi.selectionActionTimedOutRef,
    selectionTransformCandidateContent: deAi.selectionTransformCandidateContent,
    selectionTransformSelection: deAi.selectionTransformSelection,
    setSaveStatus: ui.setSaveStatus,
    setSelectionActionPending: deAi.setSelectionActionPending,
    setSelectionTransformAction: deAi.setSelectionTransformAction,
    setSelectionTransformInstruction: deAi.setSelectionTransformInstruction,
    setSelectionTransformCandidateContent: deAi.setSelectionTransformCandidateContent,
    setSelectionTransformConflict: deAi.setSelectionTransformConflict,
    setSelectionTransformOpen: deAi.setSelectionTransformOpen,
    setSelectionTransformSelection: deAi.setSelectionTransformSelection,
    setSelectionTransformSourceContent: deAi.setSelectionTransformSourceContent,
    t,
  })
}

function useTrashRestoreHandler(
  store: ReturnType<typeof usePreviewStoreBindings>,
  ui: ReturnType<typeof usePreviewUiState>,
) {
  return async () => {
    if (!store.project || !store.selectedTrashItem || ui.restoringTrash) return
    ui.setRestoringTrash(true)
    try {
      const pp = normalizePath(store.project.path)
      const result = await restoreTrashItem(pp, store.selectedTrashItem.id)
      try {
        store.setFileTree(await listDirectory(pp))
      } catch {
        // 目录刷新失败不阻断已完成的恢复
      }
      store.bumpDataVersion()
      store.setSelectedTrashItem(null)
      if (result.item.kind !== "history") {
        store.setActiveView("wiki")
        store.setSelectedFile(result.restoredPath)
      }
    } catch (err) {
      console.error("[PreviewPanel] restore failed:", err)
    } finally {
      ui.setRestoringTrash(false)
    }
  }
}

function useFinalSaveReceipt(
  store: ReturnType<typeof usePreviewStoreBindings>,
  saveStatus: string,
  t: TFunction,
) {
  const currentFinalChapterSave = store.finalChapterSave != null
    && store.project?.path != null
    && store.selectedFile != null
    && normalizePath(store.finalChapterSave.projectPath) === normalizePath(store.project.path)
    && normalizePath(store.finalChapterSave.filePath) === normalizePath(store.selectedFile)
    ? store.finalChapterSave
    : null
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

  return { currentFinalChapterSave, reingestReceipt, handleCopyReingestReceipt }
}

const ChapterStatusMeta = memo(function ChapterStatusMeta({ chapterHeader }: { chapterHeader: ReturnType<typeof buildChapterEditorHeader> | null }) {
  const { t } = useTranslation()
  if (!chapterHeader) return null

  const chapterStatusTitle =
    chapterHeader.status === "final"
      ? t("preview.canonStatusTitle")
      : chapterHeader.status === "revised"
        ? t("preview.revisedStatusTitle")
        : chapterHeader.status === "archived"
          ? t("preview.archivedStatusTitle")
          : t("preview.draftStatusTitle")

  const chapterStatusMeta =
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

  return (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
      {chapterStatusMeta}
      <span className="shrink-0 text-sm leading-5 text-muted-foreground">{chapterHeader.wordCountLabel}</span>
    </div>
  )
})

const PreviewEditorBody = memo(function PreviewEditorBody({
  selectedFile,
  fileContent,
  isSelectedChapter,
  splitReferenceOpen,
  onCloseSplitReference,
  recoveredInputRef,
  fileContentRef,
  handleSave,
  handleSelectionAction,
  selectionActionPending,
  activeHighlightRequest,
  onHighlightHandled,
}: {
  selectedFile: string
  fileContent: string
  isSelectedChapter: boolean
  splitReferenceOpen: boolean
  onCloseSplitReference: () => void
  recoveredInputRef: RefObject<ChapterWriteRecovery | null>
  fileContentRef: RefObject<string>
  handleSave: (markdown: string, explicitSave?: boolean) => void
  handleSelectionAction: (
    action: ChapterSelectionAction,
    selection: ChapterBodySelection,
    options?: SelectionTransformOptions,
  ) => void
  selectionActionPending: boolean
  activeHighlightRequest: WikiState["pendingEditorHighlight"]
  onHighlightHandled: () => void
}) {
  const category = getFileCategory(selectedFile)
  const editorNode = (
    <div
      className={getPreviewContentContainerClass(isSelectedChapter)}
      onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s"
          && selectedFile && recoveredInputRef.current?.path === normalizePath(selectedFile)) {
          event.preventDefault()
          event.stopPropagation()
          handleSave(fileContentRef.current, true)
        }
      }}
    >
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
          onHighlightHandled={onHighlightHandled}
        />
      ) : (
        <FilePreview key={selectedFile} filePath={selectedFile} textContent={fileContent} />
      )}
    </div>
  )
  if (!splitReferenceOpen) return editorNode
  return (
    <div
      data-testid="preview-split-reference-container"
      className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0"
    >
      <div className="flex min-h-0 min-w-0 flex-col">{editorNode}</div>
      <EditorSplitReferencePane currentFilePath={selectedFile} onClose={onCloseSplitReference} />
    </div>
  )
})

const PreviewDialogs = memo(function PreviewDialogs({
  ctx,
  chapterNumber,
  deAiHandlers,
  selectionHandlers,
}: {
  ctx: PreviewWiringContext
  chapterNumber: number | null
  deAiHandlers: ReturnType<typeof usePreviewDeAi>
  selectionHandlers: ReturnType<typeof usePreviewSelectionTransform>
}) {
  const { store, ui, deAi, t } = ctx
  return (
    <>
      {ui.showSnapshot && store.project && chapterNumber !== null ? (
        <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("common.loading")}</div>}>
          <SnapshotViewer
            projectPath={store.project.path}
            chapterNumber={chapterNumber}
            onClose={() => ui.setShowSnapshot(false)}
          />
        </Suspense>
      ) : null}
      <PreviewOutlineOverlays
        showOutlineSnapshot={ui.showOutlineSnapshot}
        projectPath={store.project?.path ?? null}
        outlineSnapshotNumber={ui.outlineSnapshotNumber}
        unpackOpen={ui.showUnpackOutlineDialog}
        onUnpackOpenChange={ui.setShowUnpackOutlineDialog}
        outlineContent={store.fileContent}
        onCloseOutlineSnapshot={() => ui.setShowOutlineSnapshot(false)}
        t={t}
      />
      <PreviewCognitionOverlays
        showCognition={ui.showCognition}
        showPersona={ui.showPersona}
        projectPath={store.project?.path ?? null}
        onCloseCognition={() => ui.setShowCognition(false)}
        onClosePersona={() => ui.setShowPersona(false)}
        t={t}
      />
      {deAi.deAiPreviewOpen ? (
        <Suspense fallback={null}>
          <LazyDeAiPreviewDialog
            open={deAi.deAiPreviewOpen}
            sourceContent={deAi.deAiSourceContent}
            candidateContent={deAi.deAiCandidateContent}
            mode={deAi.deAiMode}
            detectResult={deAi.deAiDetectResult}
            editResult={deAi.deAiEditResult}
            editError={deAi.deAiEditError}
            processing={deAi.deAiProcessing}
            onModeChange={(mode) => void deAiHandlers.handleDeAiModeChange(mode)}
            onApply={deAiHandlers.handleDeAiApply}
            onSaveDraft={() => void deAiHandlers.handleDeAiSaveDraft()}
            onClose={deAiHandlers.handleDeAiClose}
          />
        </Suspense>
      ) : null}
      <DeAiBatchDialog
        open={deAi.batchDialogOpen}
        running={deAi.batchRunning}
        busy={deAi.deAiBatchActionBusy}
        progress={deAi.batchProgress}
        summary={deAi.batchSummary}
        chapters={deAi.batchChapters}
        onCancel={deAiHandlers.handleDeAiBatchCancel}
        onAcceptAll={() => void deAiHandlers.handleDeAiBatchAcceptAll()}
        onAcceptChapter={(n) => void deAiHandlers.handleDeAiBatchAcceptChapter(n)}
        onRejectChapter={(n) => void deAiHandlers.handleDeAiBatchRejectChapter(n)}
        onClose={deAiHandlers.handleDeAiBatchClose}
      />
      <TextTransformPreviewDialog
        open={deAi.selectionTransformOpen}
        title={
          deAi.selectionTransformInstruction
            ? t("editor.inlineAi.previewTitle", { defaultValue: "AI 自由改写预览" })
            : deAi.selectionTransformAction === "polish"
              ? t("preview.aiPolishPreview")
              : t("preview.deAiPreview")
        }
        description={
          deAi.selectionTransformInstruction
            ? t("editor.inlineAi.previewDescription", {
                defaultValue: "改写指令：{{instruction}}",
                instruction: deAi.selectionTransformInstruction,
              })
            : t("preview.transformDesc")
        }
        warningMessage={deAi.selectionTransformConflict}
        sourceLabel={t("preview.sourceFragment")}
        candidateLabel={
          deAi.selectionTransformInstruction
            ? t("editor.inlineAi.candidateLabel", { defaultValue: "改写结果" })
            : deAi.selectionTransformAction === "polish"
              ? t("preview.polishResult")
              : t("preview.deAiResult")
        }
        sourceContent={deAi.selectionTransformSourceContent}
        candidateContent={deAi.selectionTransformCandidateContent}
        onCandidateContentChange={deAi.setSelectionTransformCandidateContent}
        applyLabel={
          deAi.selectionTransformInstruction
            ? t("editor.inlineAi.acceptReplace", { defaultValue: "采纳替换" })
            : t("preview.replaceSelection")
        }
        secondaryActionLabel={t("preview.copyTransformResult")}
        onSecondaryAction={() => void selectionHandlers.handleCopySelectionTransform?.()}
        onApply={selectionHandlers.handleApplySelectionTransform}
        onClose={selectionHandlers.handleCloseSelectionTransform}
      />
      <EditorShortcutsDialog
        open={ui.shortcutsDialogOpen}
        onOpenChange={ui.setShortcutsDialogOpen}
      />
    </>
  )
})

function buildToolbarHeaderProps({
  ctx,
  lifecycle,
  actions,
  deAiHandlers,
  selectionHandlers,
  chapterHeader,
  chapterDisplayTitle,
  chapterTitleMeasureText,
  canIngestOutline,
  isOutlineIngesting,
  canSaveAsFinal,
  alreadyFinal,
  isFinalChapterSaving,
  canFormatWriting,
  canViewSnapshot,
  visibleSaveStatus,
  onCopyReingestReceipt,
}: {
  ctx: PreviewWiringContext
  lifecycle: ReturnType<typeof usePreviewChapterLifecycle>
  actions: ReturnType<typeof usePreviewChapterActions>
  deAiHandlers: ReturnType<typeof usePreviewDeAi>
  selectionHandlers: ReturnType<typeof usePreviewSelectionTransform>
  chapterHeader: ReturnType<typeof buildChapterEditorHeader> | null
  chapterDisplayTitle: string
  chapterTitleMeasureText: string
  canIngestOutline: boolean
  isOutlineIngesting: boolean
  canSaveAsFinal: boolean
  alreadyFinal: boolean
  isFinalChapterSaving: boolean
  canFormatWriting: boolean
  canViewSnapshot: boolean
  visibleSaveStatus: string
  onCopyReingestReceipt?: () => void
}): ChapterToolbarHeaderProps {
  const { store, ui, deAi } = ctx
  const selectedFile = store.selectedFile ?? ""
  const isSelectedChapter = isChapterPath(selectedFile)
  const hasChapterToolbarActions = Boolean(
    chapterHeader || canIngestOutline || canSaveAsFinal || canFormatWriting
    || canViewSnapshot || (store.novelMode && store.project),
  )

  return {
    toolbarRef: lifecycle.chapterToolbarRef,
    titleMeasureRef: lifecycle.titleMeasureRef,
    chapterHeader,
    chapterTitleDraft: ui.chapterTitleDraft,
    chapterDisplayTitle,
    chapterTitleMeasureText,
    chapterTitleWidthPx: ui.chapterTitleWidthPx,
    chapterToolbarCompact: ui.chapterToolbarCompact,
    chapterMeta: <ChapterStatusMeta chapterHeader={chapterHeader} />,
    hasChapterToolbarActions,
    chapterToolbarMoreOpen: ui.chapterToolbarMoreOpen,
    onToggleMoreOpen: () => ui.setChapterToolbarMoreOpen((open) => !open),
    onCloseMoreMenu: () => ui.setChapterToolbarMoreOpen(false),
    chatExpanded: store.chatExpanded,
    onToggleChat: () => store.setChatExpanded(getNextChatExpanded(store.chatExpanded)),
    deAiProcessing: deAi.deAiProcessing,
    onDeAiProcess: () => void deAiHandlers.handleDeAiProcess(),
    hasProject: Boolean(store.project),
    batchRunning: deAi.batchRunning,
    onDeAiBatchStart: () => void deAiHandlers.handleDeAiBatchStart(),
    canIngestOutline,
    onIngestOutline: () => actions.handleIngestOutline(),
    isOutlineIngesting,
    outlineIngested: ui.outlineIngested,
    onOpenUnpackOutline: () => ui.setShowUnpackOutlineDialog(true),
    outlineSnapshotNumber: ui.outlineSnapshotNumber,
    onShowOutlineSnapshot: () => ui.setShowOutlineSnapshot(true),
    canSaveAsFinal,
    alreadyFinal,
    onSaveAsFinal: () => void actions.handleSaveAsFinal(),
    onReingest: () => void actions.handleReingest(),
    isFinalChapterSaving,
    canFormatWriting,
    onFormatWriting: () => void actions.handleFormatWriting(),
    canViewSnapshot,
    onShowSnapshot: () => ui.setShowSnapshot(true),
    novelMode: store.novelMode,
    onShowCognition: () => ui.setShowCognition(true),
    onShowPersona: () => ui.setShowPersona(true),
    onClosePreview: () => store.setSelectedFile(null),
    onTitleFocus: () => {
      const current = ui.chapterTitleInputRef.current
      lifecycle.setTitleInput(current.editing ? current.draft : chapterDisplayTitle, true, false, current.editing ? current.dirty : false)
    },
    onTitleChange: (value) => lifecycle.setTitleInput(value, true, true, value !== chapterDisplayTitle),
    onTitleCommit: () => void actions.commitChapterTitleDraft(),
    onTitleCancel: () => actions.cancelChapterTitleEditing(),
    visibleSaveStatus,
    onCopyReingestReceipt,
    selectionActionPending: deAi.selectionActionPending,
    onCancelSelectionAction: selectionHandlers.handleSelectionActionCancel,
    showInspector: Boolean(isSelectedChapter && store.project),
    inspectorProjectPath: store.project?.path ?? "",
    inspectorChapterId: selectedFile,
    inspectorRefreshKey: store.fileContent,
    splitReferenceOpen: ui.splitReferenceOpen,
    onToggleSplitReference: () => ui.setSplitReferenceOpen((open) => !open),
    onOpenShortcuts: () => ui.setShortcutsDialogOpen(true),
  }
}

export function PreviewPanel({ adoptionRefreshToken = 0, adoptionRefreshPath = "", writeGateRef }: PreviewPanelProps) {
  const { t, i18n } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const store = usePreviewStoreBindings()
  // 统一写入协调器（同进程共享）：意图 / 实际 I/O 尾链 / 采纳栅栏 / lease 都在这里，
  // 不持有正文或状态权威。每个挂载实例用 owner 标识自己的采纳 lease。
  const writeCoordinator = getChapterWriteCoordinator()
  const core = usePreviewCoreState(adoptionRefreshToken, store.selectedFile, store.selectedTrashItem, writeCoordinator)
  const ui = usePreviewUiState(store.selectedFile)
  const deAi = usePreviewDeAiAndSelectionState()
  const ctx: PreviewWiringContext = { core, ui, deAi, store, writeCoordinator, t }

  const { chapterFrontmatter, chapterNumber } = useChapterFrontmatter(store.selectedFile, store.fileContent)
  const lifecycle = usePreviewLifecycleWiring(ctx, adoptionRefreshPath, adoptionRefreshToken, tRef, writeGateRef)

  const canSaveAsFinal = Boolean(store.novelMode && store.project && store.selectedFile && chapterFrontmatter)
  const alreadyFinal = chapterFrontmatter ? isFinalChapter(chapterFrontmatter) : false
  const canFormatWriting = Boolean(store.selectedFile && getFileCategory(store.selectedFile) === "markdown" && isChapterPath(store.selectedFile))
  const canIngestOutline = Boolean(store.novelMode && store.project && store.selectedFile && getFileCategory(store.selectedFile) === "markdown" && isOutlinePath(store.selectedFile))
  const currentOutlineTask = useOutlineIngestionState(canIngestOutline, store, ui)

  const { chapterHeader, chapterDisplayTitle, chapterTitleMeasureText } = useChapterHeaderLayout({
    selectedFile: store.selectedFile,
    fileContent: store.fileContent,
    language: i18n?.language ?? "zh-CN",
    loadedFilePath: core.loadedFilePath,
    chapterTitleDraft: ui.chapterTitleDraft,
    chapterTitleEditing: ui.chapterTitleEditing,
    chapterToolbarCompact: ui.chapterToolbarCompact,
    chapterToolbarRef: lifecycle.chapterToolbarRef,
    titleMeasureRef: lifecycle.titleMeasureRef,
    setTitleInput: lifecycle.setTitleInput,
    setChapterTitleWidthPx: ui.setChapterTitleWidthPx,
    setChapterToolbarCompact: ui.setChapterToolbarCompact,
    setChapterToolbarMoreOpen: ui.setChapterToolbarMoreOpen,
  })

  const isOutlineIngesting = currentOutlineTask?.status === "ingesting"
  const actions = usePreviewChapterActionsWiring(ctx, lifecycle, {
    canFormatWriting, canIngestOutline, chapterDisplayTitle, chapterFrontmatter,
    chapterHeader, chapterNumber, isOutlineIngesting,
  })
  const deAiHandlers = usePreviewDeAiWiring(ctx, lifecycle)
  const selectionHandlers = usePreviewSelectionWiring(ctx, lifecycle)

  // 空态快捷入口：文件树投影，不触发新 IO
  const recentChapterFiles = useMemo(() => collectRecentChapterFiles(store.fileTree ?? []), [store.fileTree])
  const { currentFinalChapterSave, reingestReceipt, handleCopyReingestReceipt } = useFinalSaveReceipt(store, ui.saveStatus, t)
  const handleRestoreTrash = useTrashRestoreHandler(store, ui)
  const trashPreviewCategory = store.selectedTrashItem ? getFileCategory(store.selectedTrashItem.originalPath) : null
  const trashPreviewBody = useMemo(() => {
    if (!store.selectedTrashItem) return ""
    return trashPreviewCategory === "markdown" ? getCachedFrontmatter(store.fileContent).body : store.fileContent
  }, [store.fileContent, store.selectedTrashItem, trashPreviewCategory])
  const activeHighlightRequest = store.pendingEditorHighlight?.path === store.selectedFile ? store.pendingEditorHighlight : null
  const { setPendingEditorHighlight, setSelectedFile } = store
  const { setShortcutsDialogOpen, setSplitReferenceOpen } = ui
  const handleToggleShortcuts = useCallback(() => setShortcutsDialogOpen((open) => !open), [setShortcutsDialogOpen])
  const handleCloseSplitReference = useCallback(() => setSplitReferenceOpen(false), [setSplitReferenceOpen])
  useEditorShortcutsHotkey({ onToggle: handleToggleShortcuts })
  const handleHighlightHandled = useCallback(() => {
    if (activeHighlightRequest) setPendingEditorHighlight(null)
  }, [activeHighlightRequest, setPendingEditorHighlight])
  const handleSelectChapter = useCallback((path: string) => setSelectedFile(path), [setSelectedFile])

  // Check if we're showing a trash item
  if (store.selectedTrashItem && trashPreviewCategory) {
    return (
      <TrashPreview
        item={store.selectedTrashItem}
        body={trashPreviewBody}
        fileContent={store.fileContent}
        category={trashPreviewCategory}
        restoring={ui.restoringTrash}
        canRestore={Boolean(store.project)}
        onRestore={() => void handleRestoreTrash()}
        onClose={() => store.setSelectedTrashItem(null)}
        t={t}
      />
    )
  }

  if (!store.selectedFile || store.activeView === "trash") {
    return <ChapterEmptyState recentChapters={recentChapterFiles} onSelectChapter={handleSelectChapter} />
  }

  if (core.loadedFilePath !== store.selectedFile || (store.selectedFile !== null && writeCoordinator.isFenced(store.selectedFile))) {
    return <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("preview.loading")}</div>
  }

  const isSelectedChapter = isChapterPath(store.selectedFile)
  const toolbarProps = buildToolbarHeaderProps({
    ctx, lifecycle, actions, deAiHandlers, selectionHandlers,
    chapterHeader, chapterDisplayTitle, chapterTitleMeasureText,
    canIngestOutline, isOutlineIngesting, canSaveAsFinal, alreadyFinal,
    isFinalChapterSaving: currentFinalChapterSave?.saving ?? ui.isSavingFinal,
    canFormatWriting,
    canViewSnapshot: Boolean(store.novelMode && store.project && chapterNumber !== null),
    visibleSaveStatus: resolveVisibleSaveStatus(ui.saveStatus, currentFinalChapterSave, t),
    onCopyReingestReceipt: reingestReceipt ? () => void handleCopyReingestReceipt() : undefined,
  })

  return (
    <div className="flex h-full flex-col">
      <ChapterToolbarHeader {...toolbarProps} />
      {lifecycle.diskConflict ? (
        <EditorDiskConflictBanner
          conflict={lifecycle.diskConflict}
          busy={Boolean(lifecycle.diskConflictResolving)}
          onKeepLocalOverwrite={() => void lifecycle.resolveDiskConflictKeepLocal?.()}
          onReloadDisk={() => void lifecycle.resolveDiskConflictReloadDisk?.()}
        />
      ) : null}
      <PreviewEditorBody
        selectedFile={store.selectedFile}
        fileContent={store.fileContent}
        isSelectedChapter={isSelectedChapter}
        splitReferenceOpen={ui.splitReferenceOpen}
        onCloseSplitReference={handleCloseSplitReference}
        recoveredInputRef={core.recoveredInputRef}
        fileContentRef={lifecycle.fileContentRef}
        handleSave={lifecycle.handleSave}
        handleSelectionAction={selectionHandlers.handleSelectionAction}
        selectionActionPending={deAi.selectionActionPending}
        activeHighlightRequest={activeHighlightRequest}
        onHighlightHandled={handleHighlightHandled}
      />
      <PreviewDialogs ctx={ctx} chapterNumber={chapterNumber} deAiHandlers={deAiHandlers} selectionHandlers={selectionHandlers} />
    </div>
  )
}
