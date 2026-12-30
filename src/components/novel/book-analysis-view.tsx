import { useEffect, useMemo, useRef, useState } from "react"
import i18n from "@/i18n"
import { Button } from "@/components/ui/button"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { buildBookAnalysisAcpPrefillPrompt } from "./antigravity-acp-handoff-helpers"
import { BookAnalysisInputDialog } from "./book-analysis-input-dialog"
import { BookAnalysisLibraryLayout } from "./book-analysis-library-layout"
import { BookAnalysisResultViewer } from "./book-analysis-result-viewer"
import { BookAnalysisVersionHistory } from "./book-analysis-version-history"
import { ChapterSelectionPanel } from "./chapter-selection-panel"
import { registerBookAnalysisRetryExecutor, useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"
import { loadDismantlingLibrary, normalizeDismantlingLibrary, saveDismantlingLibrary } from "@/lib/novel/character"
import { loadDepthPreference, saveDepthPreference, toBookAnalysisResult } from "@/lib/novel/book-analysis"
import { resolveModelConfig } from "@/lib/novel/tools"
import type { BookAnalysisLibraryState, AnalysisDepth, BookAnalysisStage, DismantlingLibrary, RecognizedCharacter } from "@/lib/novel/character"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import { useCharacterExtraction, type ChapterSelectionData } from "./hooks/use-character-extraction"
import { useCharacterRecognition } from "./hooks/use-character-recognition"
import { useLibraryOperations } from "./hooks/use-library-operations"

interface BookAnalysisSplitParams {
  projectPath: string
  config: { sourceType: "file"; sourcePath: string; depth?: AnalysisDepth }
  clearRecognition: () => void
  startTask: ReturnType<typeof useBookAnalysisStore.getState>["startTask"]
  setInputDialogOpen: (open: boolean) => void
  reloadLibraryState: () => Promise<void>
  setChapterSelectionData: (data: ChapterSelectionData | null) => void
}

interface ExecuteBookAnalysisSplitParams {
  taskId: string
  projectPath: string
  sourcePath: string
  abortController: AbortController
  depth: AnalysisDepth
  reloadLibraryState: () => Promise<void>
  setChapterSelectionData: (data: ChapterSelectionData | null) => void
}

async function executeBookAnalysisSplitForTask(params: ExecuteBookAnalysisSplitParams) {
  const {
    taskId,
    projectPath,
    sourcePath,
    abortController,
    depth,
    reloadLibraryState,
    setChapterSelectionData,
  } = params
  try {
    const { splitNovelIntoChapters } = await import("@/lib/novel/book-analysis")
    const storeState = useWikiStore.getState()
    const analysisLlmConfig = storeState.aiChatModel
      ? resolveModelConfig(storeState.aiChatModel, storeState.llmConfig, storeState.providerConfigs)
      : storeState.llmConfig
    const updateTaskProgress = useBookAnalysisStore.getState().updateTaskProgress
    const updateTaskMetadata = useBookAnalysisStore.getState().updateTaskMetadata

    const splitResult = await splitNovelIntoChapters(
      sourcePath,
      projectPath,
      analysisLlmConfig,
      (progress) => {
        updateTaskProgress(taskId, {
          stage: progress.stage as BookAnalysisStage,
          stageLabel: progress.stageLabel,
          completed: progress.completed,
          total: progress.total,
          percentage: progress.percentage,
          currentItem: progress.currentItem,
        })
      },
      abortController.signal,
    )

    if (splitResult.success) {
      updateTaskMetadata(taskId, splitResult.metadata)
      useBookAnalysisStore.getState().updateTaskBookData(taskId, splitResult.bookId, splitResult.chapters, splitResult.bookPath)
      useBookAnalysisStore.getState().triggerSidebarRefresh()
      await reloadLibraryState()
      setChapterSelectionData({
        taskId,
        bookPath: splitResult.bookPath,
        chapters: splitResult.chapters,
        metadata: splitResult.metadata,
        abortController,
        selectedChapterIds: [],
        depth,
      })
    } else if (!abortController.signal.aborted) {
      useBookAnalysisStore
        .getState()
        .errorTask(taskId, i18n.t("components.novelB.bookAnalysisView.analysisFailed"))
    }
  } catch (error) {
    const errorTaskFn = useBookAnalysisStore.getState().errorTask
    const errorMessage = error instanceof Error ? error.message : i18n.t("components.novelB.bookAnalysisView.analysisFailed")
    if (!abortController.signal.aborted && !/取消|已停止/.test(errorMessage)) {
      errorTaskFn(taskId, errorMessage)
    }
  }
}

async function runBookAnalysisSplitTask(params: BookAnalysisSplitParams) {
  const {
    projectPath,
    config,
    clearRecognition,
    startTask,
    setInputDialogOpen,
    reloadLibraryState,
    setChapterSelectionData,
  } = params
  const resolvedDepth = config.depth ?? loadDepthPreference() ?? "standard"
  if (config.depth) {
    saveDepthPreference(config.depth)
  }

  // 新导入：先清空上一本书残留的识别结果（fix：导入 B 仍弹出 A 的角色弹窗）。
  clearRecognition()

  const abortController = new AbortController()
  const taskId = startTask(
    projectPath,
    {
      sourceType: config.sourceType,
      sourcePath: config.sourcePath,
      selectedChapters: [],
    },
    abortController,
  )
  setInputDialogOpen(false)

  await executeBookAnalysisSplitForTask({
    taskId,
    projectPath,
    sourcePath: config.sourcePath,
    abortController,
    depth: resolvedDepth,
    reloadLibraryState,
    setChapterSelectionData,
  })
}

function buildFallbackRecognizedCharacters(
  book: BookAnalysisLibraryState["books"][number],
  sourceBook: string,
): RecognizedCharacter[] {
  return book.characters.map((c) => ({
    id: c.id,
    name: c.name,
    aliases: c.aliases ?? [],
    appearances: c.appearanceCount,
    chapterIndices: [c.firstAppearance - 1],
    importanceScore: c.importance,
    category: (
      c.category === "protagonist"
        ? i18n.t("components.novelB.bookAnalysisView.categoryProtagonist", { lng: "zh" })
        : c.category === "supporting"
        ? i18n.t("components.novelB.bookAnalysisView.categorySupporting", { lng: "zh" })
        : i18n.t("components.novelB.bookAnalysisView.categoryMinor", { lng: "zh" })
    ) as RecognizedCharacter["category"],
    sourceBook,
  }))
}

function findExtractionProgress(
  tasks: ReturnType<typeof useBookAnalysisStore.getState>["tasks"],
  taskId: string,
) {
  const task = tasks.find((t) => t.id === taskId)
  if (!task) return undefined
  return {
    stageLabel: task.progress.stageLabel,
    percentage: task.progress.percentage,
    currentItem: task.progress.currentItem,
    isCompleted: task.status === "completed",
    error: task.status === "error" ? task.error : undefined,
  }
}

interface BookAnalysisTaskOverlaysProps {
  projectPath: string
  inputDialogOpen: boolean
  setInputDialogOpen: (open: boolean) => void
  onStartAnalysis: (config: { sourceType: "file"; sourcePath: string; depth?: AnalysisDepth }) => Promise<void>
  viewingResultPath: string | null
  showResultViewer: boolean
  currentResult: ReturnType<typeof useBookAnalysisStore.getState>["currentResult"]
  onCloseViewer: () => void
  showChapterSelection: boolean
  chapterSelectionData: ChapterSelectionData | null
  tasks: ReturnType<typeof useBookAnalysisStore.getState>["tasks"]
  recognitionStatus: ReturnType<typeof useBookAnalysisStore.getState>["recognitionStatus"]
  recognizedCharacters: RecognizedCharacter[]
  selectedCharacterIds: string[]
  recognitionError?: string | null
  hasExtractedCharacters: boolean
  onChapterSelectionConfirm: (selectedChapterIds: string[]) => Promise<void>
  onChapterSelectionCancel: () => void
  onChapterSelectionBackground: () => void
  onToggleCharacter: (characterId: string) => void
  onSelectAllMain: () => void
  onClearSelection: () => void
  onDeepExtract: (chapterIds?: string[]) => Promise<void>
  onSimpleExtract: (chapterIds?: string[]) => Promise<void>
  onLoadExtractedCharacters: (selectedChapterIds: string[]) => Promise<void>
}

function BookAnalysisTaskOverlays(props: BookAnalysisTaskOverlaysProps) {
  const { chapterSelectionData } = props
  return (
    <>
      <BookAnalysisVersionHistory projectPath={props.projectPath} />
      <BookAnalysisInputDialog
        open={props.inputDialogOpen}
        onOpenChange={props.setInputDialogOpen}
        onSubmit={props.onStartAnalysis}
      />
      {(props.viewingResultPath || props.showResultViewer) && (
        <BookAnalysisResultViewer
          projectPath={props.viewingResultPath ?? props.projectPath}
          result={props.currentResult}
          onClose={props.onCloseViewer}
        />
      )}
      {props.showChapterSelection && chapterSelectionData && (
        <ChapterSelectionPanel
          key={chapterSelectionData.taskId}
          chapters={chapterSelectionData.chapters}
          onConfirm={props.onChapterSelectionConfirm}
          onCancel={props.onChapterSelectionCancel}
          onBackground={props.onChapterSelectionBackground}
          onAnalyzingChange={() => undefined}
          recognitionStatus={props.recognitionStatus}
          recognizedCharacters={props.recognizedCharacters}
          selectedCharacterIds={props.selectedCharacterIds}
          recognitionError={props.recognitionError ?? undefined}
          onToggleCharacter={props.onToggleCharacter}
          onSelectAllMain={props.onSelectAllMain}
          onClearSelection={props.onClearSelection}
          onDeepExtract={props.onDeepExtract}
          onSimpleExtract={props.onSimpleExtract}
          extractionPhase={chapterSelectionData.extractionPhase ?? null}
          extractionProgress={findExtractionProgress(props.tasks, chapterSelectionData.taskId)}
          onLoadExtractedCharacters={props.onLoadExtractedCharacters}
          hasExtractedCharacters={props.hasExtractedCharacters}
        />
      )}
    </>
  )
}

function useBookAnalysisSyncEffects(params: {
  projectPath: string | null
  tasks: ReturnType<typeof useBookAnalysisStore.getState>["tasks"]
  sidebarRefreshCounter: number
  reloadLibraryState: () => Promise<void>
  setDismantlingLibrary: (lib: DismantlingLibrary) => void
  storeSelectedBookId: string | null
  selectedBookId: string | null
  libraryBooks: BookAnalysisLibraryState["books"]
  setSelectedBookId: (id: string | null) => void
  setSelectedCharacterId: (id: string | null) => void
  pendingRecognitionTaskId: string | null
  chapterSelectionData: ChapterSelectionData | null
  setChapterSelectionData: (data: ChapterSelectionData | null) => void
  clearRecognition: () => void
}) {
  const {
    projectPath,
    tasks,
    sidebarRefreshCounter,
    reloadLibraryState,
    setDismantlingLibrary,
    storeSelectedBookId,
    selectedBookId,
    libraryBooks,
    setSelectedBookId,
    setSelectedCharacterId,
    pendingRecognitionTaskId,
    chapterSelectionData,
    setChapterSelectionData,
    clearRecognition,
  } = params

  const clearRecognitionRef = useRef(clearRecognition)
  clearRecognitionRef.current = clearRecognition
  const reloadLibraryStateRef = useRef(reloadLibraryState)
  reloadLibraryStateRef.current = reloadLibraryState
  const setChapterSelectionDataRef = useRef(setChapterSelectionData)
  setChapterSelectionDataRef.current = setChapterSelectionData

  useEffect(() => {
    return registerBookAnalysisRetryExecutor(async (task) => {
      clearRecognitionRef.current()
      await executeBookAnalysisSplitForTask({
        taskId: task.id,
        projectPath: task.projectPath,
        sourcePath: task.config.sourcePath,
        abortController: task.abortController ?? new AbortController(),
        depth: loadDepthPreference() ?? "standard",
        reloadLibraryState: reloadLibraryStateRef.current,
        setChapterSelectionData: setChapterSelectionDataRef.current,
      })
    })
  }, [])

  useEffect(() => {
    void reloadLibraryState()
  }, [projectPath, tasks.length, sidebarRefreshCounter, reloadLibraryState])

  useEffect(() => {
    let active = true
    if (!projectPath) {
      setDismantlingLibrary({ version: 1, projects: [], selectedProjectId: null })
      return
    }
    void loadDismantlingLibrary(projectPath)
      .then((loaded) => {
        if (active) setDismantlingLibrary(loaded)
      })
      .catch((err) => {
        console.error("[BookAnalysisView] loadDismantlingLibrary failed:", err)
      })
    return () => {
      active = false
    }
  }, [projectPath, setDismantlingLibrary])

  useEffect(() => {
    if (storeSelectedBookId !== selectedBookId) {
      if (storeSelectedBookId) {
        setSelectedBookId(storeSelectedBookId)
        setSelectedCharacterId(null)
      } else {
        setSelectedBookId(libraryBooks[0]?.id ?? null)
        setSelectedCharacterId(null)
      }
    }
  }, [storeSelectedBookId, selectedBookId, libraryBooks, setSelectedBookId, setSelectedCharacterId])

  useEffect(() => {
    if (!pendingRecognitionTaskId) return
    if (chapterSelectionData) {
      useBookAnalysisStore.getState().consumeReopenRequest()
      return
    }
    const task = tasks.find((t) => t.id === pendingRecognitionTaskId)
    useBookAnalysisStore.getState().consumeReopenRequest()
    if (!task || !task.bookPath || !task.metadata || !task.chapters || task.chapters.length === 0) {
      console.warn(i18n.t("components.novelB.bookAnalysisView.incompleteTaskDataWarn"), task?.id)
      return
    }
    setChapterSelectionData({
      taskId: task.id,
      bookPath: task.bookPath,
      chapters: task.chapters,
      metadata: task.metadata,
      abortController: task.abortController ?? new AbortController(),
      selectedChapterIds: [],
      depth: loadDepthPreference() ?? "standard",
    })
  }, [pendingRecognitionTaskId, tasks, chapterSelectionData, setChapterSelectionData])
}

interface BookAnalysisZeroKeyAcpBannerProps {
  visible: boolean
  projectName?: string
  bookTitle?: string
  chapterCount?: number
  setActiveView?: (view: "antigravityAcp") => void
}

function BookAnalysisZeroKeyAcpBanner({
  visible,
  projectName,
  bookTitle,
  chapterCount,
  setActiveView,
}: BookAnalysisZeroKeyAcpBannerProps) {
  if (!visible) return null
  const handlePrefill = () => {
    const prompt = buildBookAnalysisAcpPrefillPrompt({
      projectName,
      bookTitle,
      chapterCount,
      lang: i18n.language,
    })
    const acpStore = useAntigravityAcpStore.getState()
    acpStore.requestSlotHandoff("architect")
    acpStore.setComposerText(prompt)
    setActiveView?.("antigravityAcp")
  }
  return (
    <div
      data-testid="book-analysis-zero-key-acp-banner"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-5 py-2.5 text-xs"
    >
      <span className="text-muted-foreground">{i18n.t("bookAnalysis.zeroKeyAcpNotice")}</span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="book-analysis-prefill-acp-btn"
        onClick={handlePrefill}
      >
        {i18n.t("bookAnalysis.prefillAcpArchitectBtn")}
      </Button>
    </div>
  )
}

export function BookAnalysisView() {
  const [inputDialogOpen, setInputDialogOpen] = useState(false)
  const [viewingResultPath, setViewingResultPath] = useState<string | null>(null)
  const [chapterSelectionData, setChapterSelectionData] = useState<ChapterSelectionData | null>(null)
  const [libraryState, setLibraryState] = useState<BookAnalysisLibraryState>({ books: [], enabledStyle: null, bindings: [] })
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null)
  const [selectedCharacterId, setSelectedCharacterId] = useState<string | null>(null)
  const [dismantlingLibrary, setDismantlingLibrary] = useState<DismantlingLibrary>({ version: 1, projects: [], selectedProjectId: null })

  const currentProject = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const baseLlmConfig = useWikiStore((s) => s.llmConfig)
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const llmConfig = aiChatModel ? resolveModelConfig(aiChatModel, baseLlmConfig, providerConfigs) : baseLlmConfig

  const storeSelectedBookId = useBookAnalysisStore((s) => s.selectedLibraryBookId)
  const sidebarRefreshCounter = useBookAnalysisStore((s) => s.sidebarRefreshCounter)
  const pendingRecognitionTaskId = useBookAnalysisStore((s) => s.pendingRecognitionTaskId)
  const startTask = useBookAnalysisStore((s) => s.startTask)
  const cancelTask = useBookAnalysisStore((s) => s.cancelTask)
  const tasks = useBookAnalysisStore((s) => s.tasks)
  const currentResult = useBookAnalysisStore((s) => s.currentResult)
  const showResultViewer = useBookAnalysisStore((s) => s.showResultViewer)
  const setShowResultViewer = useBookAnalysisStore((s) => s.setShowResultViewer)
  const recognitionStatus = useBookAnalysisStore((s) => s.recognitionStatus)
  const recognizedCharacters = useBookAnalysisStore((s) => s.recognizedCharacters)
  const selectedCharacterIds = useBookAnalysisStore((s) => s.selectedCharacterIds)
  const setRecognitionStatus = useBookAnalysisStore((s) => s.setRecognitionStatus)
  const setRecognizedCharacters = useBookAnalysisStore((s) => s.setRecognizedCharacters)
  const setSelectedCharacterIds = useBookAnalysisStore((s) => s.setSelectedCharacterIds)
  const clearRecognition = useBookAnalysisStore((s) => s.clearRecognition)
  const recognitionError = useBookAnalysisStore((s) => s.recognitionError)
  const setRecognitionError = useBookAnalysisStore((s) => s.setRecognitionError)

  const selectedLibraryBook = useMemo(
    () => libraryState.books.find((book) => book.id === selectedBookId) ?? libraryState.books[0] ?? null,
    [libraryState.books, selectedBookId],
  )

  const libraryOps = useLibraryOperations({
    currentProjectPath: currentProject?.path ?? null,
    selectedLibraryBook,
    libraryState,
    setLibraryState,
    setSelectedBookId,
    setSelectedCharacterId,
    setChapterSelectionData,
    llmConfig,
    startTask,
  })
  const recognitionOps = useCharacterRecognition({
    chapterSelectionData,
    setChapterSelectionData,
    recognizedCharacters,
    selectedCharacterIds,
    setRecognitionStatus,
    setRecognizedCharacters,
    setSelectedCharacterIds,
    clearRecognition,
    setRecognitionError,
    llmConfig,
  })
  const extractionOps = useCharacterExtraction({
    chapterSelectionData,
    setChapterSelectionData,
    recognizedCharacters,
    selectedCharacterIds,
    reloadLibraryState: libraryOps.reloadLibraryState,
  })

  useBookAnalysisSyncEffects({
    projectPath: currentProject?.path ?? null,
    tasks,
    sidebarRefreshCounter,
    reloadLibraryState: libraryOps.reloadLibraryState,
    setDismantlingLibrary,
    storeSelectedBookId,
    selectedBookId,
    libraryBooks: libraryState.books,
    setSelectedBookId,
    setSelectedCharacterId,
    pendingRecognitionTaskId,
    chapterSelectionData,
    setChapterSelectionData,
    clearRecognition,
  })

  const handleStartAnalysis = async (config: { sourceType: "file"; sourcePath: string; depth?: AnalysisDepth }) => {
    if (!currentProject?.path) {
      console.error(i18n.t("components.novelB.bookAnalysisView.noOpenProject"))
      return
    }
    await runBookAnalysisSplitTask({
      projectPath: currentProject.path,
      config,
      clearRecognition,
      startTask,
      setInputDialogOpen,
      reloadLibraryState: libraryOps.reloadLibraryState,
      setChapterSelectionData,
    })
  }

  const handleChapterSelectionCancel = () => {
    /* v8 ignore next -- UI guard: cancel chapter selection task only if dialog data is active */
    if (!chapterSelectionData) return
    cancelTask(chapterSelectionData.taskId)
    setChapterSelectionData(null)
  }

  const handleChapterSelectionBackground = () => {
    /* v8 ignore next -- UI guard: background toast requires active chapterSelectionData */
    if (!chapterSelectionData) return
    toast.info(i18n.t("components.novelB.bookAnalysisView.runningInBackground"))
    setChapterSelectionData(null)
  }

  const currentChapterBook = useMemo(() => {
    if (!chapterSelectionData?.bookPath) return null
    const bookId = chapterSelectionData.bookPath.split(/[/\\]/).pop() ?? ""
    return libraryState.books.find((b) => b.id === bookId || b.path === chapterSelectionData.bookPath) ?? null
  }, [chapterSelectionData?.bookPath, libraryState.books])
  const hasExtractedCharacters = Boolean(
    currentChapterBook && (currentChapterBook.recognizedCharacters.length > 0 || currentChapterBook.characters.length > 0),
  )

  const handleLoadExtractedCharacters = async (selectedChapterIds: string[]) => {
    if (!chapterSelectionData?.bookPath) return
    const book = currentChapterBook
    if (!book || (book.recognizedCharacters.length === 0 && book.characters.length === 0)) {
      toast.info(i18n.t("components.novelB.bookAnalysisView.noExtractedCharacters"))
      return
    }
    const existingCharacters =
      book.recognizedCharacters.length > 0
        ? book.recognizedCharacters
        : buildFallbackRecognizedCharacters(book, chapterSelectionData.bookPath)
    setChapterSelectionData({ ...chapterSelectionData, selectedChapterIds })
    setRecognizedCharacters(existingCharacters)
    setSelectedCharacterIds(
      existingCharacters.filter((c) => /^主角$|^配角$/.test(c.category)).map((c) => c.id),
    )
    setRecognitionStatus("done")
    toast.info(i18n.t("components.novelB.bookAnalysisView.loadedExtractedCharacters", { count: existingCharacters.length }))
  }

  const handleSaveDismantlingLibrary = async (next: DismantlingLibrary) => {
    if (!currentProject?.path) return
    const normalized = normalizeDismantlingLibrary(next)
    setDismantlingLibrary(normalized)
    try {
      await saveDismantlingLibrary(currentProject.path, normalized)
    } catch (err) {
      toast.error(i18n.t("components.novelB.bookAnalysisView.saveDismantlingFailed", { error: toErrorMessage(err) }))
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <BookAnalysisZeroKeyAcpBanner visible={!hasUsableLlm(llmConfig)} projectName={currentProject?.name} bookTitle={selectedLibraryBook?.metadata.title} chapterCount={selectedLibraryBook?.metadata.totalChapters} setActiveView={setActiveView} />
      <BookAnalysisLibraryLayout
        state={libraryState}
        selectedBookId={selectedLibraryBook?.id ?? selectedBookId}
        selectedCharacterId={selectedCharacterId}
        extractingStyle={libraryOps.styleExtracting}
        extractingCharacters={chapterSelectionData !== null}
        addingToSoul={libraryOps.addingToSoul}
        bindingCharacter={libraryOps.bindingCharacter}
        bindableCharacters={libraryOps.bindableCharacters}
        dismantlingLibrary={dismantlingLibrary}
        dismantlingProjectOpen={Boolean(currentProject?.path)}
        onSelectBook={(bookId) => {
          const book = libraryState.books.find((item) => item.id === bookId)
          setSelectedBookId(bookId)
          setSelectedCharacterId(null)
          clearRecognition()
          if (book) {
            useBookAnalysisStore.getState().setSelectedLibraryBookId?.(book.id)
            useBookAnalysisStore.getState().setCurrentResult(toBookAnalysisResult(book))
          }
        }}
        onSelectCharacter={setSelectedCharacterId}
        onImportNovel={() => setInputDialogOpen(true)}
        onExtractStyle={libraryOps.handleLibraryExtractStyle}
        onToggleStyle={libraryOps.handleLibraryToggleStyle}
        onAddSelectedSkillsToSoul={libraryOps.handleLibraryAddSkillsToSoul}
        onBindCharacter={libraryOps.handleLibraryBindCharacter}
        onReextractCharacters={libraryOps.handleLibraryReextractCharacters}
        onDeleteBook={(bookId) => libraryOps.handleLibraryDeleteBook(bookId, selectedBookId)}
        onSaveDismantlingLibrary={handleSaveDismantlingLibrary}
      />
      <BookAnalysisTaskOverlays
        projectPath={currentProject?.path ?? ""}
        inputDialogOpen={inputDialogOpen}
        setInputDialogOpen={setInputDialogOpen}
        onStartAnalysis={handleStartAnalysis}
        viewingResultPath={viewingResultPath}
        showResultViewer={showResultViewer}
        currentResult={currentResult}
        onCloseViewer={() => {
          setViewingResultPath(null)
          setShowResultViewer(false)
        }}
        showChapterSelection={tasks.length > 0}
        chapterSelectionData={chapterSelectionData}
        tasks={tasks}
        recognitionStatus={recognitionStatus}
        recognizedCharacters={recognizedCharacters}
        selectedCharacterIds={selectedCharacterIds}
        recognitionError={recognitionError}
        hasExtractedCharacters={hasExtractedCharacters}
        onChapterSelectionConfirm={recognitionOps.handleChapterSelectionConfirm}
        onChapterSelectionCancel={handleChapterSelectionCancel}
        onChapterSelectionBackground={handleChapterSelectionBackground}
        onToggleCharacter={recognitionOps.handleToggleCharacter}
        onSelectAllMain={recognitionOps.handleSelectAllMain}
        onClearSelection={recognitionOps.handleClearSelection}
        onDeepExtract={extractionOps.handleDeepExtract}
        onSimpleExtract={extractionOps.handleSimpleExtract}
        onLoadExtractedCharacters={handleLoadExtractedCharacters}
      />
    </div>
  )
}
