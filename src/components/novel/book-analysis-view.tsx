import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { BookAnalysisInputDialog } from "./book-analysis-input-dialog"
import { BookAnalysisLibraryLayout } from "./book-analysis-library-layout"
import { BookAnalysisResultViewer } from "./book-analysis-result-viewer"
import { BookAnalysisVersionHistory } from "./book-analysis-version-history"
import { ChapterSelectionPanel } from "./chapter-selection-panel"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"
import { loadDepthPreference, loadDismantlingLibrary, normalizeDismantlingLibrary, saveDepthPreference, saveDismantlingLibrary, toBookAnalysisResult } from "@/lib/novel/character"
import { resolveModelConfig } from "@/lib/novel/tools"
import type { BookAnalysisLibraryState, AnalysisDepth, BookAnalysisStage, DismantlingLibrary, SixDimensionProgressItem, SixDimensionStatus, RecognizedCharacter } from "@/lib/novel/character"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import { BookOpen, Check, Loader2, Plus, X } from "lucide-react"
import { useCharacterExtraction, type ChapterSelectionData } from "./hooks/use-character-extraction"
import { useCharacterRecognition } from "./hooks/use-character-recognition"
import { useLibraryOperations } from "./hooks/use-library-operations"

/** 6 维度状态图标的视觉映射 */
{/* v8 ignore start */}
function DimensionStatusIcon({ status }: { status: SixDimensionStatus }) {
  /* v8 ignore next */
  if (status === "done") {
    return <Check className="h-3.5 w-3.5 text-success" />
  }
  /* v8 ignore next */
  if (status === "failed") {
    return <X className="h-3.5 w-3.5 text-destructive" />
  }
  /* v8 ignore next */
  if (status === "running") {
    return <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
  }
  return <span className="h-3.5 w-3.5 inline-block rounded-full border border-muted-foreground/40" />
}
{/* v8 ignore stop */}

/** 6 维度状态文字颜色 */
{/* v8 ignore start */}
function dimensionTextClass(
  status: SixDimensionStatus,
  isCurrent: boolean
): string {
  if (status === "running" || isCurrent) return "text-foreground font-medium"
  /* v8 ignore next */
  if (status === "done") return "text-muted-foreground"
  /* v8 ignore next */
  if (status === "failed") return "text-destructive"
  return "text-muted-foreground"
{/* v8 ignore stop */}
}

export function BookAnalysisView() {
  const { t } = useTranslation()
  const [inputDialogOpen, setInputDialogOpen] = useState(false)
  const [viewingResultPath, setViewingResultPath] = useState<string | null>(null)
  const [chapterSelectionData, setChapterSelectionData] = useState<ChapterSelectionData | null>(null)
  const [libraryState, setLibraryState] = useState<BookAnalysisLibraryState>({
    books: [],
    enabledStyle: null,
    bindings: [],
  })
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null)
  const [selectedCharacterId, setSelectedCharacterId] = useState<string | null>(null)
  const [dismantlingLibrary, setDismantlingLibrary] = useState<DismantlingLibrary>({
    version: 1,
    projects: [],
    selectedProjectId: null,
  })

  const currentProject = useWikiStore((s) => s.project)
  const storeSelectedBookId = useBookAnalysisStore((s) => s.selectedLibraryBookId)
  const sidebarRefreshCounter = useBookAnalysisStore((s) => s.sidebarRefreshCounter)
  const pendingRecognitionTaskId = useBookAnalysisStore((s) => s.pendingRecognitionTaskId)
  const startTask = useBookAnalysisStore((s) => s.startTask)
  const cancelTask = useBookAnalysisStore((s) => s.cancelTask)
  const tasks = useBookAnalysisStore((s) => s.tasks)
  const currentResult = useBookAnalysisStore((s) => s.currentResult)
  const showResultViewer = useBookAnalysisStore((s) => s.showResultViewer)
  const setShowResultViewer = useBookAnalysisStore((s) => s.setShowResultViewer)

  // 角色识别 LLM 配置（feature/llm-character-recognizer）
  const baseLlmConfig = useWikiStore((s) => s.llmConfig)
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const llmConfig = aiChatModel
    ? resolveModelConfig(aiChatModel, baseLlmConfig, providerConfigs)
    : baseLlmConfig

  // 角色识别 store 状态与 actions（feature/character-recognition-and-simple-mode）
  const recognitionStatus = useBookAnalysisStore((s) => s.recognitionStatus)
  const recognizedCharacters = useBookAnalysisStore((s) => s.recognizedCharacters)
  const selectedCharacterIds = useBookAnalysisStore((s) => s.selectedCharacterIds)
  const setRecognitionStatus = useBookAnalysisStore((s) => s.setRecognitionStatus)
  const setRecognizedCharacters = useBookAnalysisStore((s) => s.setRecognizedCharacters)
  const setSelectedCharacterIds = useBookAnalysisStore((s) => s.setSelectedCharacterIds)
  const clearRecognition = useBookAnalysisStore((s) => s.clearRecognition)
  const recognitionError = useBookAnalysisStore((s) => s.recognitionError)

  const selectedLibraryBook = useMemo(
    () => libraryState.books.find((book) => book.id === selectedBookId) ?? libraryState.books[0] ?? null,
    [libraryState.books, selectedBookId],
  )

  // 作品库操作钩子
  const {
    styleExtracting,
    addingToSoul,
    bindingCharacter,
    bindableCharacters,
    reloadLibraryState,
    handleLibraryExtractStyle,
    handleLibraryToggleStyle,
    handleLibraryAddSkillsToSoul,
    handleLibraryBindCharacter,
    handleLibraryDeleteBook,
    handleLibraryReextractCharacters,
  } = useLibraryOperations({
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

  // 角色识别钩子
  const {
    handleChapterSelectionConfirm,
    handleToggleCharacter,
    handleSelectAllMain,
    handleClearSelection,
  } = useCharacterRecognition({
    chapterSelectionData,
    setChapterSelectionData,
    recognizedCharacters,
    selectedCharacterIds,
    setRecognitionStatus,
    setRecognizedCharacters,
    setSelectedCharacterIds,
    clearRecognition,
    setRecognitionError: useBookAnalysisStore((s) => s.setRecognitionError),
    llmConfig,
  })

  // 角色特征提取钩子
  const {
    handleDeepExtract,
    handleSimpleExtract,
    handleResumeFailedExtraction,
  } = useCharacterExtraction({
    chapterSelectionData,
    setChapterSelectionData,
    recognizedCharacters,
    selectedCharacterIds,
    reloadLibraryState,
  })

  useEffect(() => {
    void reloadLibraryState()
  }, [currentProject?.path, tasks.length, sidebarRefreshCounter, reloadLibraryState])

  useEffect(() => {
    let active = true
    if (!currentProject?.path) {
      setDismantlingLibrary({ version: 1, projects: [], selectedProjectId: null })
      return
    }
    void loadDismantlingLibrary(currentProject.path)
      .then((loaded) => {
        if (active) setDismantlingLibrary(loaded)
      })
      .catch((err) => {
        console.error("[BookAnalysisView] loadDismantlingLibrary failed:", err)
      })
    return () => {
      active = false
    }
  }, [currentProject?.path])

  // 同步侧栏选中的 bookId（包括清空的情况）
  useEffect(() => {
    if (storeSelectedBookId !== selectedBookId) {
      if (storeSelectedBookId) {
        setSelectedBookId(storeSelectedBookId)
        setSelectedCharacterId(null)
      } else {
        // 侧栏清空了选中（如删除作品），重新从 libraryState 选择
        setSelectedBookId(libraryState.books[0]?.id ?? null)
        setSelectedCharacterId(null)
      }
    }
  }, [storeSelectedBookId, selectedBookId, libraryState.books])

  // 监听"现在处理"请求：从 task 重建章节选择面板（feature/fix-recognition-reopen）
  // 触发点：toast「现在处理」按钮 / 侧边栏「现在处理」按钮，均调用 requestReopenChapterSelection
  useEffect(() => {
    if (!pendingRecognitionTaskId) return
    // 面板已打开则不重复打开
    if (chapterSelectionData) {
      useBookAnalysisStore.getState().consumeReopenRequest()
      return
    }
    const task = tasks.find((t) => t.id === pendingRecognitionTaskId)
    useBookAnalysisStore.getState().consumeReopenRequest()
    if (!task || !task.bookPath || !task.metadata || !task.chapters || task.chapters.length === 0) {
      console.warn("[现在处理] 任务数据不完整，无法恢复面板", task?.id)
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

  const handleStartAnalysis = async (config: {
    sourceType: "file"
    sourcePath: string
    depth?: AnalysisDepth
  }) => {
    if (!currentProject?.path) {
      console.error("没有打开的项目")
      return
    }
    const resolvedDepth = config.depth ?? loadDepthPreference() ?? "standard"
    if (config.depth) {
      saveDepthPreference(config.depth)
    }

    // 新导入：先清空上一本书残留的识别结果（fix：导入 B 仍弹出 A 的角色弹窗）。
    clearRecognition()

    const abortController = new AbortController()

    const taskId = startTask(currentProject.path, {
      sourceType: config.sourceType,
      sourcePath: config.sourcePath,
      selectedChapters: [],
    }, abortController)

    setInputDialogOpen(false)

    try {
      const { splitNovelIntoChapters } = await import("@/lib/novel/book-analysis/analysis-engine")
      const storeState = useWikiStore.getState()
      const analysisLlmConfig = storeState.aiChatModel
        ? resolveModelConfig(storeState.aiChatModel, storeState.llmConfig, storeState.providerConfigs)
        : storeState.llmConfig
      const updateTaskProgress = useBookAnalysisStore.getState().updateTaskProgress
      const updateTaskMetadata = useBookAnalysisStore.getState().updateTaskMetadata

      const splitResult = await splitNovelIntoChapters(
        config.sourcePath,
        currentProject.path,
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
        abortController.signal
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
          depth: resolvedDepth,
        })
      }
    } catch (error) {
      const errorTaskFn = useBookAnalysisStore.getState().errorTask
      const errorMessage = error instanceof Error ? error.message : "分析失败"
      if (!errorMessage.includes("取消") && !errorMessage.includes("已停止")) {
        errorTaskFn(taskId, errorMessage)
      }
    }
  }

  const handleChapterSelectionCancel = () => {
    /* v8 ignore next */
    if (chapterSelectionData) {
      cancelTask(chapterSelectionData.taskId)
      setChapterSelectionData(null)
    }
  }

  // 后台运行：只关闭面板、不取消任务，让识别/提取继续在后台跑
  const handleChapterSelectionBackground = () => {
    /* v8 ignore next */
    if (!chapterSelectionData) return
    toast.info("任务已在后台运行，完成后会自动刷新")
    setChapterSelectionData(null)
  }

  // 是否有已提取的角色（从磁盘加载）
  const hasExtractedCharacters = useMemo(() => {
    if (!chapterSelectionData?.bookPath) return false
    const bookId = chapterSelectionData.bookPath.split(/[/\\]/).pop() ?? ""
    const book = libraryState.books.find((b) => b.id === bookId || b.path === chapterSelectionData.bookPath)
    return !!book && (book.recognizedCharacters.length > 0 || book.characters.length > 0)
  }, [chapterSelectionData?.bookPath, libraryState.books])

  // 加载已提取的角色（从磁盘读取，避免重复消耗 token）
  const handleLoadExtractedCharacters = async (selectedChapterIds: string[]) => {
    if (!chapterSelectionData?.bookPath) return
    const bookId = chapterSelectionData.bookPath.split(/[/\\]/).pop() ?? ""
    const book = libraryState.books.find((b) => b.id === bookId || b.path === chapterSelectionData.bookPath)
    if (!book || (book.recognizedCharacters.length === 0 && book.characters.length === 0)) {
      toast.info("没有已提取的角色")
      return
    }

    const fallbackCharacters: RecognizedCharacter[] = book.characters.map((c) => ({
      id: c.id,
      name: c.name,
      aliases: c.aliases ?? [],
      appearances: c.appearanceCount,
      chapterIndices: [c.firstAppearance - 1],
      importanceScore: c.importance,
      category:
        c.category === "protagonist"
          ? "主角"
          : c.category === "supporting"
          ? "配角"
          : "次要",
      sourceBook: chapterSelectionData.bookPath,
    }))

    const existingCharacters = book.recognizedCharacters.length > 0
      ? book.recognizedCharacters
      : fallbackCharacters

    setChapterSelectionData({
      ...chapterSelectionData,
      selectedChapterIds,
    })
    setRecognizedCharacters(existingCharacters)
    setSelectedCharacterIds(
      existingCharacters
        .filter((c) => c.category === "主角" || c.category === "配角")
        .map((c) => c.id)
    )
    setRecognitionStatus("done")
    toast.info(`已加载 ${existingCharacters.length} 个已提取的角色，可直接选择进行提取`)
  }

  const handleSaveDismantlingLibrary = async (next: DismantlingLibrary) => {
    if (!currentProject?.path) return
    const normalized = normalizeDismantlingLibrary(next)
    setDismantlingLibrary(normalized)
    try {
      await saveDismantlingLibrary(currentProject.path, normalized)
    } catch (err) {
      const message = toErrorMessage(err)
      toast.error(`保存拆文结构记忆失败: ${message}`)
    }
  }

  const libraryLayout = (
    <BookAnalysisLibraryLayout
      state={libraryState}
      selectedBookId={selectedLibraryBook?.id ?? selectedBookId}
      selectedCharacterId={selectedCharacterId}
      extractingStyle={styleExtracting}
      extractingCharacters={chapterSelectionData !== null}
      addingToSoul={addingToSoul}
      bindingCharacter={bindingCharacter}
      bindableCharacters={bindableCharacters}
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
      onExtractStyle={handleLibraryExtractStyle}
      onToggleStyle={handleLibraryToggleStyle}
      onAddSelectedSkillsToSoul={handleLibraryAddSkillsToSoul}
      onBindCharacter={handleLibraryBindCharacter}
      onReextractCharacters={handleLibraryReextractCharacters}
      onDeleteBook={(bookId) => handleLibraryDeleteBook(bookId, selectedBookId)}
      onSaveDismantlingLibrary={handleSaveDismantlingLibrary}
    />
  )

  if (tasks.length === 0) {
    return (
      <>
        {libraryLayout}
        <BookAnalysisVersionHistory projectPath={currentProject?.path ?? ""} />
        {/* v8 ignore start */}
        {false && (
        <div className="flex h-full items-center justify-center p-8">
        <div className="max-w-md text-center space-y-6">
          <div className="flex justify-center">
            <div className="rounded-full bg-primary/10 p-6">
              <BookOpen className="h-12 w-12 text-primary" />
            </div>
          </div>

          <div className="space-y-2">
            <h2 className="text-2xl font-bold">{t("bookAnalysis.title")}</h2>
            <p className="text-muted-foreground">
              从小说中提取角色信息，生成可复用的角色技能，添加到自定义灵魂库
            </p>
          </div>

          <div className="space-y-3">
            <div className="text-sm text-muted-foreground space-y-2">
              <div className="flex items-start gap-2">
                <div className="rounded-full bg-primary/20 w-6 h-6 flex items-center justify-center flex-shrink-0 mt-0.5">
                  <span className="text-xs font-medium">1</span>
                </div>
                <div className="text-left">
                  <div className="font-medium text-foreground">{t("bookAnalysis.uploadNovel")}</div>
                  <div>{t("bookAnalysis.uploadHint")}</div>
                </div>
              </div>

              <div className="flex items-start gap-2">
                <div className="rounded-full bg-primary/20 w-6 h-6 flex items-center justify-center flex-shrink-0 mt-0.5">
                  <span className="text-xs font-medium">2</span>
                </div>
                <div className="text-left">
                  <div className="font-medium text-foreground">{t("bookAnalysis.selectScope")}</div>
                  <div>{t("bookAnalysis.scopeHint")}</div>
                </div>
              </div>

              <div className="flex items-start gap-2">
                <div className="rounded-full bg-primary/20 w-6 h-6 flex items-center justify-center flex-shrink-0 mt-0.5">
                  <span className="text-xs font-medium">3</span>
                </div>
                <div className="text-left">
                  <div className="font-medium text-foreground">{t("bookAnalysis.extractSkills")}</div>
                  <div>{t("bookAnalysis.extractSkillsHint")}</div>
                </div>
              </div>
            </div>
          </div>

          <Button onClick={() => setInputDialogOpen(true)} size="lg" className="w-full">
            <Plus className="mr-2 h-4 w-4" />
            选择小说并拆书
          </Button>

          <div className="text-xs text-muted-foreground">
            支持本地TXT文件，自动识别章节结构
          </div>
        </div>
        </div>
        )}
        {/* v8 ignore stop */}

        <BookAnalysisInputDialog
          open={inputDialogOpen}
          onOpenChange={setInputDialogOpen}
          onSubmit={handleStartAnalysis}
        />

        {/* feature/fix-viewer-from-sidebar：欢迎页下也允许从侧边栏打开历史结果 viewer */}
        {(viewingResultPath || showResultViewer) && (
          <BookAnalysisResultViewer
            projectPath={viewingResultPath ?? currentProject?.path ?? ""}
            result={currentResult}
            onClose={() => {
              setViewingResultPath(null)
              setShowResultViewer(false)
            }}
          />
        )}
      </>
    )
  }

  // 如果有任务，显示任务列表和进度
  return (
    <div className="flex h-full flex-col">
      {libraryLayout}
      <BookAnalysisVersionHistory projectPath={currentProject?.path ?? ""} />
      {/* v8 ignore start */}
      {false && (
      <div className="hidden">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-2xl font-bold">{t("bookAnalysis.title")}</h2>
        <Button onClick={() => setInputDialogOpen(true)}>
          <Plus className="mr-2 h-4 w-4" />
          拆书作品
        </Button>
      </div>

      <div className="space-y-4">
        {tasks.map((task) => (
          <div
            key={task.id}
            className="border rounded-lg p-4 space-y-3 transition-colors hover:bg-muted/40"
          >
            <div
              role="button"
              tabIndex={0}
              className="flex items-start justify-between cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary/30 rounded"
              onClick={() => setViewingResultPath(task.projectPath)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  setViewingResultPath(task.projectPath)
                }
              }}
            >
              <div>
                <div className="font-medium">
                  {task.metadata?.title || t("bookAnalysis.untitledWork", { defaultValue: "未命名作品" })}
                </div>
                <div className="text-sm text-muted-foreground">
                  {t("bookAnalysis.roleExtractAndSkill", { defaultValue: "角色提取与Skill生成" })}
                </div>
              </div>
              <div className="text-sm text-muted-foreground">
                {task.status === "running" && t("bookAnalysis.statusRunning", { defaultValue: "进行中" })}
                {task.status === "paused" && t("bookAnalysis.statusPaused", { defaultValue: "已暂停" })}
                {task.status === "completed" && t("bookAnalysis.statusCompleted", { defaultValue: "已完成" })}
                {task.status === "error" && t("bookAnalysis.statusError", { defaultValue: "出错" })}
              </div>
            </div>

            {task.status === "running" && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">{task.progress.stageLabel}</span>
                  <span className="font-medium">{task.progress.percentage}%</span>
                </div>
                <div className="h-2 bg-secondary rounded-full overflow-hidden">
                  <div
                    className="h-full bg-primary transition-all duration-300"
                    style={{ width: `${task.progress.percentage}%` }}
                  />
                </div>
                {task.progress.currentItem && (
                  <div className="text-xs text-muted-foreground">
                    {task.progress.currentItem}
                  </div>
                )}
                {/* 6 维度细粒度进度清单（feature/book-analysis-6d-skill） */}
                {task.progress.dimensions && task.progress.dimensions.length > 0 && (
                  <div className="mt-2 rounded-md border bg-muted/30 p-2 space-y-1">
                    <div className="text-xs text-muted-foreground">
                      {task.progress.currentCharacter
                        ? `角色「${task.progress.currentCharacter}」的 6 维度`
                        : "6 维度进度"}
                    </div>
                    <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1">
                      {task.progress.dimensions.map((d: SixDimensionProgressItem) => (
                        <li
                          key={d.key}
                          className={`flex items-center gap-1.5 text-xs ${dimensionTextClass(
                            d.status,
                            d.key === task.progress.currentDimension
                          )}`}
                        >
                          <DimensionStatusIcon status={d.status} />
                          <span className="truncate">{d.label}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {/* 角色识别阶段状态（feature/character-recognition-and-simple-mode） */}
                {task.progress.recognitionStatus === "heuristic" && (
                  <p className="text-sm text-muted-foreground">{t("bookAnalysis.heuristicDetecting")}</p>
                )}
                {task.progress.recognitionStatus === "llm_scoring" && (
                  <p className="text-sm text-muted-foreground">{t("bookAnalysis.llmScoring")}</p>
                )}
                {task.progress.recognitionStatus === "done" && (
                  <p className="text-sm text-muted-foreground">
                    识别出 {task.progress.recognizedCharactersCount ?? 0} 个角色
                  </p>
                )}
                {/* 停止按钮 */}
                <div className="flex gap-2 mt-3">
                  <button
                    onClick={() => cancelTask(task.id)}
                    className="flex-1 px-3 py-1.5 bg-destructive/10 text-destructive rounded-md hover:bg-destructive/20 transition-colors text-sm font-medium"
                  >
                    停止分析
                  </button>
                </div>
              </div>
            )}

            {task.status === "error" && task.error && (
              <div className="text-sm text-destructive">
                {task.error}
              </div>
            )}

            {task.status === "completed" && (
              <div className="flex gap-2 mt-3">
                <button
                  type="button"
                  className="flex-1 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors text-sm font-medium"
                  onClick={() => setViewingResultPath(task.projectPath)}
                >
                  {t("bookAnalysis.viewResult", { defaultValue: "查看分析结果" })}
                </button>
                {/* feature/network-error-resume：失败角色时显示"继续生成"按钮 */}
                {(() => {
                  const failedNames = task.metadata?.failedCharacterNames as string[] | undefined
                  if (!failedNames || failedNames.length === 0) return null
                  return (
                    <button
                      type="button"
                      onClick={() => handleResumeFailedExtraction(task.id)}
                      className="px-4 py-2 bg-warning text-white rounded-md hover:bg-warning/80 transition-colors text-sm font-medium"
                    >
                      {t("bookAnalysis.continueGen", { defaultValue: "继续生成" })}（{failedNames.length}）
                    </button>
                  )
                })()}
              </div>
            )}
          </div>
        ))}
      </div>

      </div>
      )}
      {/* v8 ignore stop */}

      <BookAnalysisInputDialog
        open={inputDialogOpen}
        onOpenChange={setInputDialogOpen}
        onSubmit={handleStartAnalysis}
      />

      {(viewingResultPath || showResultViewer) && (
        <BookAnalysisResultViewer
          projectPath={viewingResultPath ?? currentProject?.path ?? ""}
          result={currentResult}
          onClose={() => {
            setViewingResultPath(null)
            setShowResultViewer(false)
          }}
        />
      )}

      {chapterSelectionData && (
        <ChapterSelectionPanel
          key={chapterSelectionData.taskId}
          chapters={chapterSelectionData.chapters}
          onConfirm={handleChapterSelectionConfirm}
          onCancel={handleChapterSelectionCancel}
          onBackground={handleChapterSelectionBackground}
          onAnalyzingChange={(analyzing) => {
            if (analyzing) {
            } else {
            }
          }}
          // 角色识别 + 角色选择
          recognitionStatus={recognitionStatus}
          recognizedCharacters={recognizedCharacters}
          selectedCharacterIds={selectedCharacterIds}
          recognitionError={recognitionError}
          onToggleCharacter={handleToggleCharacter}
          onSelectAllMain={handleSelectAllMain}
          onClearSelection={handleClearSelection}
          onDeepExtract={handleDeepExtract}
          onSimpleExtract={handleSimpleExtract}
          // UAT C7-1：关闭“角色选择”弹窗不再 clearRecognition（识别完成态保留，工作台入口不消失）；
          // 强重置仅保留在导入新书/切书/重新识别三处调用点。
          // 提取进度
          extractionPhase={chapterSelectionData.extractionPhase ?? null}
          extractionProgress={(() => {
            const task = tasks.find((t) => t.id === chapterSelectionData.taskId)
            if (!task) return undefined
            return {
              stageLabel: task.progress.stageLabel,
              percentage: task.progress.percentage,
              currentItem: task.progress.currentItem,
              isCompleted: task.status === "completed",
              error: task.status === "error" ? task.error : undefined,
            }
          })()}
          // 已提取角色
          onLoadExtractedCharacters={handleLoadExtractedCharacters}
          hasExtractedCharacters={hasExtractedCharacters}
        />
      )}
    </div>
  )
}
