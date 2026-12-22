/**
 * 章节选择面板
 * 显示已识别的章节列表，支持用户勾选需要分析的章节
 *
 * 改造：
 *   - 移除"深度选择弹窗"（快速/标准），默认走 LLM 提取
 *   - 识别完成后自动打开"角色选择"弹窗（CharacterSelectionPanel）
 *   - 提取阶段在面板内显示进度，不再关闭面板
 *   - 支持"后台运行"（关闭面板，任务继续在后台）
 *   - 增加"已提取角色"按钮，加载以前提取过的角色
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { Root as DialogRoot, Content as DialogContent, Title as DialogTitle, Overlay as DialogOverlay } from "@radix-ui/react-dialog"
import { Button } from "@/components/ui/button"
import { CheckSquare, Square, Play, X, Loader2, Minimize2, Users, CheckCircle2, Workflow } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import { useKeyedDebouncedPersist } from "@/hooks/use-debounced-persist"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import { loadCharacterWorkstationStore, migrateLegacyWorkstationDrafts, saveCharacterWorkstationDraft, syncWorkstationDraftToCanonicalEntity, toCharacterWorkstationDraftMap, type RecognizedCharacter } from "@/lib/novel/character"
import { CharacterSelectionPanel } from "./character-selection-panel"
import { CharacterWorkstationView } from "./character-workstation-view"
import type { CharacterWorkstationItem } from "./character-workstation-view"

interface ChapterItem {
  id: string
  title: string
  order: number
  wordCount: number
  path: string
}

interface ChapterSelectionPanelProps {
  chapters: ChapterItem[]
  onConfirm: (selectedChapterIds: string[]) => void
  onCancel: () => void
  /** 后台运行：只关闭面板，不取消任务 */
  onBackground?: () => void
  // 角色识别
  recognitionStatus?: "idle" | "heuristic" | "llm_scoring" | "llm_recognizing" | "done" | "error"
  recognizedCharacters?: RecognizedCharacter[]
  selectedCharacterIds?: string[]
  recognitionError?: string
  onToggleCharacter?: (id: string) => void
  onSelectAllMain?: () => void
  onClearSelection?: () => void
  onDeepExtract?: () => void
  onSimpleExtract?: () => void
  /** 关闭"角色选择"弹窗：回到章节选择页，不取消任务 */
  onCharacterPickerClose?: () => void
  /** 同步"分析中"状态给父组件 */
  onAnalyzingChange?: (analyzing: boolean) => void
  // 提取进度
  extractionPhase?: "deep" | "simple" | null
  extractionProgress?: {
    stageLabel?: string
    percentage?: number
    currentItem?: string
    isCompleted?: boolean
    error?: string
  }
  // 已提取角色
  onLoadExtractedCharacters?: (selectedChapterIds: string[]) => void
  hasExtractedCharacters?: boolean
}

async function fetchWorkstationDraftMapForProject(targetPath: string): Promise<Record<string, string>> {
  const loaded = await loadCharacterWorkstationStore(targetPath)
  const resolved =
    Object.keys(loaded.entries).length === 0
      ? await migrateLegacyWorkstationDrafts(targetPath)
      : loaded
  return toCharacterWorkstationDraftMap(resolved)
}

function useWorkstationPersistence(projectPath: string | null, t: TFunction) {
  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef<string | null>(projectPath)
  activeProjectPathRef.current = projectPath
  const projectEpochRef = useRef(0)
  const committingRef = useRef(false)

  const [workstationDrafts, setWorkstationDrafts] = useState<Record<string, string>>({})
  const [committingCharacterId, setCommittingCharacterId] = useState<string | null>(null)
  const [commitNotice, setCommitNotice] = useState<string | null>(null)
  const [commitError, setCommitError] = useState<string | null>(null)

  const isCurrentEpoch = (startEpoch: number, targetPath: string) =>
    mountedRef.current &&
    projectEpochRef.current === startEpoch &&
    activeProjectPathRef.current === targetPath

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      projectEpochRef.current += 1
    }
  }, [])

  useEffect(() => {
    projectEpochRef.current += 1
    const startEpoch = projectEpochRef.current
    committingRef.current = false
    setWorkstationDrafts({})
    setCommittingCharacterId(null)
    setCommitNotice(null)
    setCommitError(null)
    if (!projectPath) return
    const targetPath = projectPath
    let cancelled = false

    void fetchWorkstationDraftMapForProject(targetPath)
      .then((loadedMap) => {
        if (!cancelled && isCurrentEpoch(startEpoch, targetPath)) {
          setWorkstationDrafts((prev) => ({ ...loadedMap, ...prev }))
        }
      })
      .catch((err: unknown) => {
        console.warn("[chapter-selection-panel] fetchWorkstationDraftMapForProject failed:", err)
        if (!cancelled && isCurrentEpoch(startEpoch, targetPath)) {
          setCommitError(toErrorMessage(err))
        }
      })

    return () => {
      cancelled = true
    }
  }, [projectPath])

  const draftPersistQueueRef = useRef<Promise<void>>(Promise.resolve())
  const debouncedWorkstationDraft = useKeyedDebouncedPersist<{
    targetPath: string
    startEpoch: number
    draft: string
  }>((id, payload) => {
    draftPersistQueueRef.current = draftPersistQueueRef.current
      .then(async () => {
        await saveCharacterWorkstationDraft(payload.targetPath, id, payload.draft)
      })
      .catch((err: unknown) => {
        console.warn("[chapter-selection-panel] saveCharacterWorkstationDraft failed:", err)
        if (isCurrentEpoch(payload.startEpoch, payload.targetPath)) setCommitError(toErrorMessage(err))
      })
  }, 150)

  /** 工作台草稿变更：受控态立即更新 + 防抖串行落盘项目私有存储（卸载时自动冲刷）。 */
  const handleWorkstationDraft = (id: string, draft: string) => {
    setWorkstationDrafts((prev) => ({ ...prev, [id]: draft }))
    setCommitNotice(null)
    setCommitError(null)
    const targetPath = activeProjectPathRef.current
    if (!targetPath) return
    debouncedWorkstationDraft.schedule(id, {
      targetPath,
      startEpoch: projectEpochRef.current,
      draft,
    })
  }

  /** Draft-first 显式写入：将角色草稿同步至正典角色设定实体并刷新项目数据版本与文件树。 */
  const handleCommitWorkstationToCharacter = async (
    character: CharacterWorkstationItem,
    draftText: string,
  ): Promise<void> => {
    const targetPath = activeProjectPathRef.current
    if (!targetPath || committingRef.current) return
    const startEpoch = projectEpochRef.current
    committingRef.current = true
    setCommittingCharacterId(character.id)
    setCommitNotice(null)
    setCommitError(null)
    try {
      const result = await syncWorkstationDraftToCanonicalEntity(targetPath, character, draftText)
      if (!isCurrentEpoch(startEpoch, targetPath)) return
      setCommitNotice(t("novel.workstation.commitSuccess", { name: character.name, path: result.entityPath }))
      useWikiStore.getState().bumpDataVersion?.()
      await refreshAdoptedProjectFileTree({
        targetRoot: targetPath,
        getActiveProjectPath: () => useWikiStore.getState().project?.path ?? "",
        isMounted: () => mountedRef.current && projectEpochRef.current === startEpoch,
        setFileTree: useWikiStore.getState().setFileTree,
      })
    } catch (err: unknown) {
      if (isCurrentEpoch(startEpoch, targetPath)) setCommitError(toErrorMessage(err))
    } finally {
      if (mountedRef.current && projectEpochRef.current === startEpoch) {
        committingRef.current = false
        setCommittingCharacterId(null)
      }
    }
  }

  const clearCommitFeedback = () => {
    setCommitNotice(null)
    setCommitError(null)
  }

  return {
    workstationDrafts, committingCharacterId, commitNotice, commitError,
    handleWorkstationDraft, handleCommitWorkstationToCharacter, clearCommitFeedback,
  }
}

function useChapterListSelection(chapters: ChapterItem[]) {
  const [selectedChapters, setSelectedChapters] = useState<Set<string>>(new Set())
  const [selectAll, setSelectAll] = useState(false)

  // 初始化：默认全选
  useEffect(() => {
    const allIds = new Set(chapters.map((ch) => ch.id))
    setSelectedChapters(allIds)
    setSelectAll(true)
  }, [chapters])

  const handleToggleChapter = useCallback((chapterId: string) => {
    setSelectedChapters((prev) => {
      const next = new Set(prev)
      if (next.has(chapterId)) {
        next.delete(chapterId)
      } else {
        next.add(chapterId)
      }
      return next
    })
    setSelectAll(false)
  }, [])

  const handleSelectAll = useCallback(() => {
    if (selectAll) {
      setSelectedChapters(new Set())
      setSelectAll(false)
    } else {
      const allIds = new Set(chapters.map((ch) => ch.id))
      setSelectedChapters(allIds)
      setSelectAll(true)
    }
  }, [chapters, selectAll])

  const handleSelectRange = useCallback((start: number, end: number) => {
    const rangeIds = chapters
      .filter((ch) => ch.order >= start && ch.order <= end)
      .map((ch) => ch.id)
    setSelectedChapters(new Set(rangeIds))
    setSelectAll(false)
  }, [chapters])

  const selectedCount = selectedChapters.size
  const totalWords = useMemo(
    () =>
      chapters.reduce(
        (sum, ch) => (selectedChapters.has(ch.id) ? sum + ch.wordCount : sum),
        0,
      ),
    [chapters, selectedChapters],
  )

  return {
    selectedChapters,
    selectAll,
    selectedCount,
    totalWords,
    canConfirm: selectedCount > 0,
    handleToggleChapter,
    handleSelectAll,
    handleSelectRange,
  }
}

function useChapterDialogSync(
  recognitionStatus: NonNullable<ChapterSelectionPanelProps["recognitionStatus"]>,
  onAnalyzingChange?: (analyzing: boolean) => void,
) {
  const [isAnalyzing, setIsAnalyzing] = useState(false)
  const [isBackgrounded, setIsBackgrounded] = useState(false)
  const [showWorkstation, setShowWorkstation] = useState(false)
  // UAT C7-1：用户关闭“角色选择”弹窗后本地隐藏（识别完成态保留，工作台入口不消失）。
  // 新一轮识别开始时复位，弹窗随识别完成再次自动弹出。
  const [pickerDismissed, setPickerDismissed] = useState(false)
  // UAT C7-2：工作台（Radix 栈）Esc 关闭时置位；同一次 keydown 中 Base UI 弹窗的独立
  // Esc 监听会后触发——ref 标志使弹窗本次不关闭（渲染外读写，不受同步重渲染影响）。
  const suppressPickerEscapeRef = useRef(false)
  // UAT C7-2 反向：Base UI 弹窗因 Esc 关闭时置位；同一次 keydown 派发中 Radix 外层面板
  // 不再级联取消（cancelTask 会清识别态致入口消失）。setTimeout(0) 在派发完成后自动清理。
  const panelEscSuppressRef = useRef(false)

  // 同步 isAnalyzing 到父组件
  useEffect(() => {
    onAnalyzingChange?.(isAnalyzing)
  }, [isAnalyzing, onAnalyzingChange])

  // 识别完成时同步恢复 isAnalyzing = false
  useEffect(() => {
    if (recognitionStatus === "done" || recognitionStatus === "error") {
      setIsAnalyzing(false)
    }
  }, [recognitionStatus])

  // UAT C7-U-1：新一轮识别开始（任务确认/重识别）时复位弹窗隐藏态，识别完成后弹窗照常出现
  useEffect(() => {
    if (
      recognitionStatus === "heuristic" ||
      recognitionStatus === "llm_scoring" ||
      recognitionStatus === "llm_recognizing"
    ) {
      setPickerDismissed(false)
    }
  }, [recognitionStatus])

  // TASK-LE-5 (ISS-20260715-001): 迁移到 @radix-ui/react-dialog。
  // Radix 内建：role=dialog/aria-modal、Escape 关闭、focus trap(Tab 循环)、
  // scroll lock(打开时锁定 body 滚动)、背景 aria-hidden(inert)。
  // 焦点恢复：本组件由父级条件挂载（无 DialogTrigger），Radix 的 trigger 恢复
  // 路径不可用，这里在渲染期记录打开前的焦点元素，卸载时归还（WCAG 2.4.3/3.2.1）。
  const previouslyFocusedRef = useRef<HTMLElement | null>(null)
  if (previouslyFocusedRef.current === null) {
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null
  }
  useEffect(() => {
    return () => {
      previouslyFocusedRef.current!.focus()
    }
  }, [])

  return {
    isAnalyzing, setIsAnalyzing,
    isBackgrounded, setIsBackgrounded,
    showWorkstation, setShowWorkstation,
    pickerDismissed, setPickerDismissed,
    suppressPickerEscapeRef,
    panelEscSuppressRef,
  }
}

export function ChapterSelectionPanel(props: ChapterSelectionPanelProps) {
  const {
    chapters, onConfirm, onCancel, onBackground,
    recognitionStatus = "idle", recognizedCharacters = [], selectedCharacterIds = [],
    recognitionError: _recognitionError,
    onToggleCharacter, onSelectAllMain, onClearSelection, onDeepExtract, onSimpleExtract,
    onCharacterPickerClose, onAnalyzingChange, extractionPhase, extractionProgress,
    onLoadExtractedCharacters, hasExtractedCharacters,
  } = props
  const { t } = useTranslation()
  // C7 角色工作台：按当前项目 `.novel/character-workstation.json` 隔离持久化；无项目时纯内存降级，绝不读写全局键。
  const project = useWikiStore((s) => s.project)
  const projectPath = project ? normalizePath(project.path).trim() || null : null

  const workstation = useWorkstationPersistence(projectPath, t)
  const selection = useChapterListSelection(chapters)
  const uiSync = useChapterDialogSync(recognitionStatus, onAnalyzingChange)

  // 识别完成时弹出"角色选择"弹窗
  const showCharacterPicker =
    recognitionStatus === "done" &&
    recognizedCharacters.length > 0 &&
    !extractionPhase &&
    !uiSync.pickerDismissed &&
    !!onToggleCharacter &&
    !!onSelectAllMain &&
    !!onClearSelection &&
    !!onDeepExtract &&
    !!onSimpleExtract

  const isExtracting = !!extractionPhase && !extractionProgress?.isCompleted
  // C7 工作台可见条件：识别完成且存在已识别角色，且非提取阶段。
  const canOpenWorkstation = recognitionStatus === "done" && recognizedCharacters.length > 0 && !extractionPhase
  const workstationItems: CharacterWorkstationItem[] = recognizedCharacters.map((c) => ({
    id: c.id,
    name: c.name,
    category: c.category,
    importanceScore: c.importanceScore,
    appearances: c.appearances,
  }))

  return (
    <DialogRoot
      open
      // 角色弹窗或角色工作台任一打开时外层切非模态：释放焦点陷阱与 scroll lock，
      // 避免与顶层模态层抢焦点（UAT C7-2：仅查 showCharacterPicker 会把焦点拽回被遮挡的后层）。
      modal={!showCharacterPicker && !uiSync.showWorkstation}
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      <DialogOverlay asChild>
        <div className="fixed inset-0 z-50 bg-black/50" />
      </DialogOverlay>
      <div className="fixed inset-0 z-50 flex items-center justify-center">
        <ChapterPanelMainContent
          chapters={chapters}
          isExtracting={isExtracting}
          extractionPhase={extractionPhase}
          extractionProgress={extractionProgress}
          recognitionStatus={recognitionStatus}
          canOpenWorkstation={canOpenWorkstation}
          hasExtractedCharacters={hasExtractedCharacters}
          showCharacterPicker={showCharacterPicker}
          selection={selection}
          uiSync={uiSync}
          onConfirm={onConfirm}
          onCancel={onCancel}
          onBackground={onBackground}
          onLoadExtractedCharacters={onLoadExtractedCharacters}
          t={t}
        />
        <ChapterPanelNestedOverlays
          showCharacterPicker={showCharacterPicker}
          showWorkstation={uiSync.showWorkstation}
          recognizedCharacters={recognizedCharacters}
          selectedCharacterIds={selectedCharacterIds}
          onToggleCharacter={onToggleCharacter}
          onSelectAllMain={onSelectAllMain}
          onClearSelection={onClearSelection}
          onDeepExtract={onDeepExtract}
          onSimpleExtract={onSimpleExtract}
          onCancel={onCancel}
          suppressPickerEscapeRef={uiSync.suppressPickerEscapeRef}
          panelEscSuppressRef={uiSync.panelEscSuppressRef}
          onDismissPicker={() => {
            uiSync.setPickerDismissed(true)
            onCharacterPickerClose?.()
          }}
          onCloseWorkstation={() => {
            // UAT C7-2：工作台 Esc 关闭（含 Radix 级联触发时）置位抑制标志，
            // 同一 keydown 中角色弹窗不再响应 Esc（消费后复位）。
            uiSync.suppressPickerEscapeRef.current = true
            uiSync.setShowWorkstation(false)
          }}
          workstationItems={workstationItems}
          workstation={workstation}
          projectPath={projectPath}
        />
      </div>
    </DialogRoot>
  )
}

function ChapterPanelMainContent(props: {
  chapters: ChapterItem[]
  isExtracting: boolean
  extractionPhase?: "deep" | "simple" | null
  extractionProgress?: ChapterSelectionPanelProps["extractionProgress"]
  recognitionStatus: NonNullable<ChapterSelectionPanelProps["recognitionStatus"]>
  canOpenWorkstation: boolean
  hasExtractedCharacters?: boolean
  showCharacterPicker: boolean
  selection: ReturnType<typeof useChapterListSelection>
  uiSync: ReturnType<typeof useChapterDialogSync>
  onConfirm: (selectedChapterIds: string[]) => void
  onCancel: () => void
  onBackground?: () => void
  onLoadExtractedCharacters?: (selectedChapterIds: string[]) => void
  t: TFunction
}) {
  const {
    chapters, isExtracting, extractionPhase, extractionProgress, recognitionStatus,
    canOpenWorkstation, hasExtractedCharacters, showCharacterPicker,
    selection, uiSync, onConfirm, onCancel, onBackground, onLoadExtractedCharacters, t,
  } = props
  return (
    /* 角色选择弹窗/工作台打开时外层切非模态（modal=false）：释放焦点陷阱与 scroll lock，
        避免与内层 Radix 弹窗抢焦点；Escape/遮罩交互仍由各自层处理。 */
    <DialogContent
      asChild
      aria-describedby={undefined}
      // Radix 1.1.x 不自动写入 aria-modal（依赖背景 aria-hidden）；保持原手写实现的 AT 语义。
      // 角色选择弹窗/工作台打开时外层切非模态，aria-modal 同步撤除。
      aria-modal={!showCharacterPicker && !uiSync.showWorkstation || undefined}
      onOpenAutoFocus={(event) => {
        // 保持原行为：初始焦点落在模态容器而非第一个可聚焦元素
        event.preventDefault()
        ;(event.currentTarget as HTMLElement).focus()
      }}
      onInteractOutside={(event) => {
        // 原实现不响应点击遮罩关闭；同时避免嵌套角色弹窗的交互误关本面板
        event.preventDefault()
      }}
      onEscapeKeyDown={(event) => {
        // UAT C7-2 反向：弹窗 Esc 关闭的同次派发中，面板不级联关闭（消费后复位）
        if (uiSync.panelEscSuppressRef.current) {
          uiSync.panelEscSuppressRef.current = false
          event.preventDefault()
          return
        }
        // 角色选择弹窗/工作台打开时，Escape 只作用于顶层模态层，不级联取消整个任务（UAT C7-2）
      }}
    >
      <div className="w-full max-w-4xl mx-4 bg-background rounded-lg elevation-3 flex flex-col max-h-[90vh] outline-none" tabIndex={-1}>
        <ChapterPanelHeader
          isExtracting={isExtracting}
          extractionPhase={extractionPhase}
          isCompleted={Boolean(extractionProgress?.isCompleted)}
          chapterCount={chapters.length}
          onCancel={onCancel}
          t={t}
        />
        <ChapterPanelStatusBanners
          isExtracting={isExtracting}
          isAnalyzing={uiSync.isAnalyzing}
          isBackgrounded={uiSync.isBackgrounded}
          extractionPhase={extractionPhase}
          extractionProgress={extractionProgress}
          recognitionStatus={recognitionStatus}
          onBackground={() => {
            uiSync.setIsBackgrounded(true)
            onBackground?.()
          }}
          onCancel={onCancel}
          t={t}
        />
        {!isExtracting && !extractionProgress?.isCompleted && (
          <>
            <ChapterPanelToolbar
              selectAll={selection.selectAll}
              selectedCount={selection.selectedCount}
              canConfirm={selection.canConfirm}
              isAnalyzing={uiSync.isAnalyzing}
              canOpenWorkstation={canOpenWorkstation}
              hasExtractedCharacters={hasExtractedCharacters}
              onSelectAll={selection.handleSelectAll}
              onSelectRange={selection.handleSelectRange}
              onOpenWorkstation={() => uiSync.setShowWorkstation(true)}
              onLoadExtractedCharacters={
                onLoadExtractedCharacters
                  ? () => onLoadExtractedCharacters(Array.from(selection.selectedChapters))
                  : undefined
              }
              onConfirmStart={() => {
                uiSync.setIsAnalyzing(true)
                try {
                  onConfirm(Array.from(selection.selectedChapters))
                } catch (err) {
                  console.error(t("components.novelB.chapterSelectionPanel.startAnalysisErrorLog"), err)
                  uiSync.setIsAnalyzing(false)
                }
              }}
              t={t}
            />
            <ChapterPanelListSection
              chapters={chapters}
              selectedChapters={selection.selectedChapters}
              selectedCount={selection.selectedCount}
              totalWords={selection.totalWords}
              onToggleChapter={selection.handleToggleChapter}
              t={t}
            />
          </>
        )}
        {/* 底部操作栏 */}
        <div className="shrink-0 border-t px-6 py-4 flex justify-end">
          <Button variant="outline" onClick={onCancel}>
            {extractionProgress?.isCompleted ? t("components.novelB.chapterSelectionPanel.close") : t("components.novelB.chapterSelectionPanel.cancel")}
          </Button>
        </div>
      </div>
    </DialogContent>
  )
}

function ChapterPanelHeader({
  isExtracting,
  extractionPhase,
  isCompleted,
  chapterCount,
  onCancel,
  t,
}: {
  isExtracting: boolean
  extractionPhase?: "deep" | "simple" | null
  isCompleted: boolean
  chapterCount: number
  onCancel: () => void
  t: TFunction
}) {
  return (
    <div className="flex shrink-0 items-center justify-between border-b px-6 py-4">
      <div>
        <DialogTitle asChild>
          <h2 className="text-xl font-semibold">
            {isExtracting
              ? extractionPhase === "deep"
                ? t("components.novelB.chapterSelectionPanel.headerDeepExtracting")
                : t("components.novelB.chapterSelectionPanel.headerSimpleExtracting")
              : isCompleted
                ? t("components.novelB.chapterSelectionPanel.headerExtractionComplete")
                : t("components.novelB.chapterSelectionPanel.headerSelectChapters")}
          </h2>
        </DialogTitle>
        <p className="text-sm text-muted-foreground mt-1">
          {isExtracting
            ? t("components.novelB.chapterSelectionPanel.subtitleExtracting")
            : isCompleted
              ? t("components.novelB.chapterSelectionPanel.subtitleCompleted")
              : t("components.novelB.chapterSelectionPanel.subtitleSelectChapters", { count: chapterCount })}
        </p>
      </div>
      <Button variant="ghost" size="icon" onClick={onCancel} aria-label={t("common.close")} title={t("common.close")}>
        <X className="h-5 w-5 shrink-0" />
      </Button>
    </div>
  )
}

function ChapterPanelStatusBanners({
  isExtracting,
  isAnalyzing,
  isBackgrounded,
  extractionPhase,
  extractionProgress,
  recognitionStatus,
  onBackground,
  onCancel,
  t,
}: {
  isExtracting: boolean
  isAnalyzing: boolean
  isBackgrounded: boolean
  extractionPhase?: "deep" | "simple" | null
  extractionProgress?: ChapterSelectionPanelProps["extractionProgress"]
  recognitionStatus: NonNullable<ChapterSelectionPanelProps["recognitionStatus"]>
  onBackground: () => void
  onCancel: () => void
  t: TFunction
}) {
  return (
    <>
      {/* 提取进度显示 */}
      {isExtracting && (
        <div className="shrink-0 mx-6 mt-4 rounded-md border border-primary/40 bg-primary/5 px-4 py-4 space-y-3">
          <div className="flex items-center gap-2 text-sm">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
            <span className="font-medium text-foreground">
              {extractionProgress?.stageLabel || t("components.novelB.chapterSelectionPanel.stagePreparing")}
            </span>
          </div>
          {/* 进度条 */}
          <div className="h-2 bg-secondary rounded-full overflow-hidden">
            <div
              className="h-full bg-primary transition-[width] duration-300"
              style={{ width: `${extractionProgress?.percentage ?? 0}%` }}
            />
          </div>
          {extractionProgress?.currentItem && (
            <div className="text-xs text-muted-foreground">
              {extractionProgress.currentItem}
            </div>
          )}
          {/* 后台运行按钮 */}
          <div className="flex justify-end">
            {!isBackgrounded && (
              <Button
                variant="outline"
                size="sm"
                onClick={(e) => {
                  e.stopPropagation()
                  onBackground()
                }}
              >
                <Minimize2 className="h-4 w-4 shrink-0 mr-1" />
                {t("components.novelB.chapterSelectionPanel.runInBackground")}
              </Button>
            )}
          </div>
        </div>
      )}
      {/* 提取完成提示 */}
      {extractionProgress?.isCompleted && (
        <div className="shrink-0 mx-6 mt-4 rounded-md border border-success/40 bg-success/5 px-4 py-4 space-y-2">
          <div className="flex items-center gap-2 text-sm">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
            <span className="font-medium text-foreground">{t("novel.extractDone")}</span>
          </div>
          {extractionProgress.error && (
            <div className="text-xs text-warning-foreground">{extractionProgress.error}</div>
          )}
          <div className="flex justify-end">
            <Button size="sm" onClick={onCancel}>
              {t("components.novelB.chapterSelectionPanel.close")}
            </Button>
          </div>
        </div>
      )}
      {/* 提取错误提示 */}
      {extractionPhase && extractionProgress?.error && !extractionProgress.isCompleted && (
        <div className="shrink-0 mx-6 mt-4 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3">
          <div className="text-sm text-destructive">{extractionProgress.error}</div>
        </div>
      )}
      {/* 分析中提示条（角色识别阶段） */}
      {isAnalyzing && !extractionPhase && (
        <div className="shrink-0 mx-6 mt-3 rounded-md border border-primary/40 bg-primary/5 px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm min-w-0">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
            <span className="font-medium text-foreground shrink-0">{t("novel.analyzing")}</span>
            <span className="text-muted-foreground shrink-0">·</span>
            <span className="text-muted-foreground truncate">
              {recognitionStatus === "heuristic" && t("components.novelB.chapterSelectionPanel.statusHeuristic")}
              {recognitionStatus === "llm_scoring" && t("components.novelB.chapterSelectionPanel.statusLlmScoring")}
              {recognitionStatus === "llm_recognizing" && t("components.novelB.chapterSelectionPanel.statusLlmRecognizing")}
              {recognitionStatus === "idle" && t("components.novelB.chapterSelectionPanel.statusIdle")}
              {recognitionStatus === "done" && t("components.novelB.chapterSelectionPanel.statusDone")}
              {recognitionStatus === "error" && t("components.novelB.chapterSelectionPanel.statusError")}
            </span>
          </div>
          {!isBackgrounded && (
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={(e) => {
                e.stopPropagation()
                onBackground()
              }}
            >
              <Minimize2 className="h-4 w-4 shrink-0 mr-1" />
              {t("components.novelB.chapterSelectionPanel.runInBackground")}
            </Button>
          )}
        </div>
      )}
    </>
  )
}

function ChapterPanelToolbar({
  selectAll,
  selectedCount,
  canConfirm,
  isAnalyzing,
  canOpenWorkstation,
  hasExtractedCharacters,
  onSelectAll,
  onSelectRange,
  onOpenWorkstation,
  onLoadExtractedCharacters,
  onConfirmStart,
  t,
}: {
  selectAll: boolean
  selectedCount: number
  canConfirm: boolean
  isAnalyzing: boolean
  canOpenWorkstation: boolean
  hasExtractedCharacters?: boolean
  onSelectAll: () => void
  onSelectRange: (start: number, end: number) => void
  onOpenWorkstation: () => void
  onLoadExtractedCharacters?: () => void
  onConfirmStart: () => void
  t: TFunction
}) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b px-6 py-3">
      <div className="flex items-center gap-3">
        <Button variant="outline" size="sm" onClick={onSelectAll}>
          {selectAll ? (
            <>
              <Square className="h-4 w-4 shrink-0 mr-2" />
              {t("components.novelB.chapterSelectionPanel.deselectAll")}
            </>
          ) : (
            <>
              <CheckSquare className="h-4 w-4 shrink-0 mr-2" />
              {t("components.novelB.chapterSelectionPanel.selectAll")}
            </>
          )}
        </Button>
        <div className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">{t("novel.quickSelect")}</span>
          <Button variant="ghost" size="sm" onClick={() => onSelectRange(1, 10)}>
            {t("components.novelB.chapterSelectionPanel.first10Chapters")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onSelectRange(1, 50)}>
            {t("components.novelB.chapterSelectionPanel.first50Chapters")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onSelectRange(1, 100)}>
            {t("components.novelB.chapterSelectionPanel.first100Chapters")}
          </Button>
        </div>
      </div>
      <div className="flex items-center gap-3">
        {/* C7 角色工作台：识别完成后提供独立工作台入口 */}
        {canOpenWorkstation && (
          <Button variant="outline" size="default" onClick={onOpenWorkstation}>
            <Workflow className="h-4 w-4 shrink-0 mr-2" />
            {t("components.novelB.chapterSelectionPanel.enterWorkstation")}
          </Button>
        )}
        {/* 已提取角色按钮 */}
        {hasExtractedCharacters && onLoadExtractedCharacters && (
          <Button variant="outline" size="default" onClick={onLoadExtractedCharacters}>
            <Users className="h-4 w-4 shrink-0 mr-2" />
            {t("components.novelB.chapterSelectionPanel.extractedCharacters")}
          </Button>
        )}
        {/* 开始分析按钮 */}
        <Button
          onClick={(e) => {
            e.stopPropagation()
            onConfirmStart()
          }}
          disabled={!canConfirm || isAnalyzing}
          size="default"
        >
          {isAnalyzing ? (
            <Loader2 className="h-4 w-4 shrink-0 mr-2 animate-spin" />
          ) : (
            <Play className="h-4 w-4 shrink-0 mr-2" />
          )}
          {isAnalyzing ? t("components.novelB.chapterSelectionPanel.analyzing") : t("components.novelB.chapterSelectionPanel.startAnalysisWithCount", { count: selectedCount })}
        </Button>
      </div>
    </div>
  )
}

const NOOP_CHECKBOX_CHANGE = () => {}

const ChapterSelectionListItem = memo(function ChapterSelectionListItem({
  chapter,
  isSelected,
  onToggleChapter,
}: {
  chapter: ChapterItem
  isSelected: boolean
  onToggleChapter: (chapterId: string) => void
}) {
  const { t } = useTranslation()
  const handleClick = useCallback(() => {
    onToggleChapter(chapter.id)
  }, [onToggleChapter, chapter.id])

  return (
    <label
      className={`flex items-center gap-3 p-3 rounded-md border cursor-pointer transition-colors ${
        isSelected
          ? "border-primary bg-primary/5"
          : "border-border hover:bg-muted"
      }`}
      onClick={handleClick}
    >
      <input
        type="checkbox"
        checked={isSelected}
        onChange={NOOP_CHECKBOX_CHANGE}
        className="h-4 w-4 shrink-0"
      />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-xs font-mono text-muted-foreground">#{chapter.order}</span>
          <span className="font-medium truncate">{chapter.title}</span>
        </div>
        <div className="text-xs text-muted-foreground mt-1">
          {t("components.novelB.chapterSelectionPanel.wordCount", { count: chapter.wordCount.toLocaleString() })}
        </div>
      </div>
    </label>
  )
})

function ChapterPanelListSection({
  chapters,
  selectedChapters,
  selectedCount,
  totalWords,
  onToggleChapter,
  t,
}: {
  chapters: ChapterItem[]
  selectedChapters: Set<string>
  selectedCount: number
  totalWords: number
  onToggleChapter: (chapterId: string) => void
  t: TFunction
}) {
  return (
    <>
      {/* 统计信息 */}
      <div className="shrink-0 px-6 py-3 bg-muted/50">
        <div className="flex items-center justify-between text-sm">
          <div>
            <span className="font-medium">{t("novel.selectedCount")}</span>
            <span className="ml-2 text-primary font-semibold">{selectedCount}</span>
            <span className="ml-1 text-muted-foreground">{t("components.novelB.chapterSelectionPanel.chapterUnit")}</span>
            <span className="mx-3 text-muted-foreground">|</span>
            <span className="font-medium">{t("novel.totalChars")}</span>
            <span className="ml-2 text-primary font-semibold">{totalWords.toLocaleString()}</span>
            <span className="ml-1 text-muted-foreground">{t("novel.charUnit")}</span>
          </div>
          <div className="text-muted-foreground">
            {t("components.novelB.chapterSelectionPanel.tokenTip")}
          </div>
        </div>
      </div>
      {/* 章节列表 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6">
        {chapters.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted-foreground">{t("novel.noChaptersToAnalyze")}</div>
        ) : (
          <div className="py-4 space-y-2">
            {chapters.map((chapter) => (
              <ChapterSelectionListItem
                key={chapter.id}
                chapter={chapter}
                isSelected={selectedChapters.has(chapter.id)}
                onToggleChapter={onToggleChapter}
              />
            ))}
          </div>
        )}
      </div>
    </>
  )
}

function ChapterPanelNestedOverlays({
  showCharacterPicker,
  showWorkstation,
  recognizedCharacters,
  selectedCharacterIds,
  onToggleCharacter,
  onSelectAllMain,
  onClearSelection,
  onDeepExtract,
  onSimpleExtract,
  onCancel,
  suppressPickerEscapeRef,
  panelEscSuppressRef,
  onDismissPicker,
  onCloseWorkstation,
  workstationItems,
  workstation,
  projectPath,
}: {
  showCharacterPicker: boolean
  showWorkstation: boolean
  recognizedCharacters: RecognizedCharacter[]
  selectedCharacterIds: string[]
  onToggleCharacter?: (id: string) => void
  onSelectAllMain?: () => void
  onClearSelection?: () => void
  onDeepExtract?: () => void
  onSimpleExtract?: () => void
  onCancel: () => void
  suppressPickerEscapeRef: MutableRefObject<boolean>
  panelEscSuppressRef: MutableRefObject<boolean>
  onDismissPicker: () => void
  onCloseWorkstation: () => void
  workstationItems: CharacterWorkstationItem[]
  workstation: ReturnType<typeof useWorkstationPersistence>
  projectPath: string | null
}) {
  return (
    <>
      {/* 角色选择弹窗 */}
      {showCharacterPicker && (
        <CharacterSelectionPanel
          characters={recognizedCharacters}
          selectedIds={selectedCharacterIds}
          onToggle={onToggleCharacter!}
          onSelectAllMain={onSelectAllMain!}
          onClear={onClearSelection!}
          onDeepExtract={onDeepExtract!}
          onSimpleExtract={onSimpleExtract!}
          onCancel={onCancel}
          nonModal={showWorkstation}
          escapeSuppressRef={suppressPickerEscapeRef}
          onEscapedDismiss={() => {
            panelEscSuppressRef.current = true
            setTimeout(() => {
              panelEscSuppressRef.current = false
            }, 0)
          }}
          onClose={onDismissPicker}
        />
      )}
      {/* C7 角色分离工作台：识别完成后独立叠加层，不改变既有弹窗选择流程 */}
      {showWorkstation && (
        <CharacterWorkstationOverlay
          items={workstationItems}
          drafts={workstation.workstationDrafts}
          onClose={onCloseWorkstation}
          onDraftChange={workstation.handleWorkstationDraft}
          onActiveCharacterChange={workstation.clearCommitFeedback}
          onCommitToCharacter={projectPath ? workstation.handleCommitWorkstationToCharacter : undefined}
          committingId={workstation.committingCharacterId}
          commitNotice={workstation.commitNotice}
          commitError={workstation.commitError}
        />
      )}
    </>
  )
}

/** C7 工作台叠加层：真 Radix 模态（focus trap + Escape + aria-modal），
 *  与外层章节面板、内层角色弹窗共用同一套模态契约（UAT C7-2/C7-3）。 */
function CharacterWorkstationOverlay({
  items,
  drafts,
  onClose,
  onDraftChange,
  onActiveCharacterChange,
  onCommitToCharacter,
  committingId,
  commitNotice,
  commitError,
}: {
  items: CharacterWorkstationItem[]
  drafts: Record<string, string>
  onClose: () => void
  onDraftChange: (id: string, draft: string) => void
  onActiveCharacterChange: () => void
  onCommitToCharacter?: (character: CharacterWorkstationItem, draft: string) => void | Promise<void>
  committingId: string | null
  commitNotice: string | null
  commitError: string | null
}) {
  const { t } = useTranslation()
  return (
    <DialogRoot
      open
      modal
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogOverlay asChild>
        <div className="fixed inset-0 z-50 bg-black/50" />
      </DialogOverlay>
      <DialogContent
        asChild
        aria-describedby={undefined}
        // Radix 1.1.x 不自动写 aria-modal，手写保持 AT 语义（与外层面板同约定）
        aria-modal={true}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement | null)?.focus()
        }}
        onInteractOutside={(event) => {
          // 与外层面板一致：不响应点击遮罩误关
          event.preventDefault()
        }}
        className="fixed inset-0 z-50 flex items-center justify-center outline-none"
      >
        <div className="w-full max-w-3xl mx-4 bg-background rounded-lg elevation-3 flex flex-col max-h-[90vh] outline-none" tabIndex={-1}>
          <div className="flex shrink-0 items-center justify-between border-b px-6 py-4">
            <div>
              <DialogTitle asChild>
                <h3 className="text-xl font-semibold">{t("novel.characterWorkstation")}</h3>
              </DialogTitle>
              <p className="text-sm text-muted-foreground mt-1">
                {t("components.novelB.chapterSelectionPanel.workstationSubtitle")}
              </p>
            </div>
            <Button variant="ghost" size="icon" onClick={onClose} aria-label={t("novel.closeCharacterWorkstation")}>
              <X className="h-5 w-5 shrink-0" />
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden p-4">
            <CharacterWorkstationView
              characters={items}
              drafts={drafts}
              onBasicDraftChange={onDraftChange}
              onActiveCharacterChange={onActiveCharacterChange}
              onCommitToCharacter={onCommitToCharacter}
              committingId={committingId}
              commitNotice={commitNotice}
              commitError={commitError}
              onOpenInStudio={() => {
                onClose()
                useWikiStore.getState().navigateWithReturn?.("soul", { soulTab: "workstation" })
              }}
            />
          </div>
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
