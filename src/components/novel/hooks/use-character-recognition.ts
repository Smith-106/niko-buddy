import { useCallback } from "react"
import { useTranslation } from "react-i18next"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"
import { readFile } from "@/commands/fs"
import { joinPath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { saveRecognizedCharacters, type RecognizedCharacter } from "@/lib/novel/book-analysis"
import type { ChapterSelectionData } from "./use-character-extraction"
import { toErrorMessage } from "@/lib/utils"

const MAIN_CHARACTER_CATEGORY_RE = /^(?:主角|配角)$/

export interface UseCharacterRecognitionParams {
  chapterSelectionData: ChapterSelectionData | null
  setChapterSelectionData: React.Dispatch<React.SetStateAction<ChapterSelectionData | null>>
  recognizedCharacters: RecognizedCharacter[]
  selectedCharacterIds: string[]
  setRecognitionStatus: (status: "idle" | "heuristic" | "llm_scoring" | "llm_recognizing" | "done" | "error") => void
  setRecognizedCharacters: (characters: RecognizedCharacter[]) => void
  setSelectedCharacterIds: (ids: string[]) => void
  clearRecognition: () => void
  setRecognitionError: (error?: string) => void
  llmConfig: ReturnType<typeof useWikiStore.getState>["llmConfig"]
}

/**
 * 角色识别钩子
 *
 * 从 BookAnalysisView 中提取的角色识别逻辑。
 * 负责在用户选择章节后，使用 LLM 从正文中识别角色，
 * 以及加载已提取的角色、切换勾选等交互。
 */
export function useCharacterRecognition({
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
}: UseCharacterRecognitionParams) {
  const { t } = useTranslation()
  /**
   * 用户在章节选择面板中确认章节后，启动角色识别流程
   */
  const handleChapterSelectionConfirm = useCallback(async (selectedChapterIds: string[]) => {
    if (!chapterSelectionData) return

    const { taskId, bookPath, abortController } = chapterSelectionData

    setChapterSelectionData({
      ...chapterSelectionData,
      selectedChapterIds,
    })

    clearRecognition()
    setRecognitionStatus("heuristic")
    const updateTaskProgress = useBookAnalysisStore.getState().updateTaskProgress
    updateTaskProgress(taskId, {
      recognitionStatus: "heuristic",
      stageLabel: t("components.novelHooks.characterRecognition.readingChapters"),
    })

    try {
      const selectedChapters = chapterSelectionData.chapters
        .filter((c) => selectedChapterIds.includes(c.id))
        .sort((a, b) => a.order - b.order)

      const chapterContents: { index: number; content: string }[] = []
      for (let i = 0; i < selectedChapters.length; i++) {
        const ch = selectedChapters[i]
        const chapterPath = joinPath(bookPath, "chapters", `${ch.id}.md`)
        const raw = await readFile(chapterPath)
        const body = raw.replace(/^---[\s\S]*?---\n/, "")
        chapterContents.push({ index: i, content: body.slice(0, 4000) })
        if (abortController.signal.aborted) {
          throw new Error(t("components.novelHooks.characterRecognition.userCancelled"))
        }
      }

      if (!llmConfig) {
        throw new Error(t("components.novelHooks.characterRecognition.llmNotConfigured"))
      }
      setRecognitionStatus("llm_recognizing")
      updateTaskProgress(taskId, {
        recognitionStatus: "llm_recognizing",
        stageLabel: t("components.novelHooks.characterRecognition.recognizingWithAi"),
      })

      const { llmRecognizeCharacters } = await import(
        "@/lib/novel/book-analysis"
      )
      const recognized = await llmRecognizeCharacters({
        chapters: chapterContents,
        llmConfig,
        sourceBook: bookPath,
        signal: abortController.signal,
      })

      if (abortController.signal.aborted) throw new Error(t("components.novelHooks.characterRecognition.userCancelled"))
      if (recognized.length === 0) {
        throw new Error(t("components.novelHooks.characterRecognition.noCharactersRecognized"))
      }

      updateTaskProgress(taskId, {
        recognitionStatus: "done",
        recognizedCharactersCount: recognized.length,
        stageLabel: t("components.novelHooks.characterRecognition.recognizedSummary", { count: recognized.length }),
        percentage: 100,
        completed: recognized.length,
        total: recognized.length,
      })
      await saveRecognizedCharacters(bookPath, recognized)
      setRecognizedCharacters(recognized)
      setRecognitionStatus("done")
      toast.success(t("components.novelHooks.characterRecognition.recognitionDone", { count: recognized.length }), {
        label: t("components.novelHooks.characterRecognition.handleNow"),
        onClick: () => {
          useBookAnalysisStore.getState().requestReopenChapterSelection(taskId)
        },
      })
    } catch (err) {
      if (abortController.signal.aborted) return
      const rawMessage = err instanceof Error ? err.message : t("components.novelHooks.characterRecognition.recognitionFailed")
      const isTimeout = /524|timeout|timed out|超时/i.test(rawMessage)
      const errorMessage = isTimeout
        ? t("components.novelHooks.characterRecognition.timeoutErrorSuffix", { message: rawMessage })
        : rawMessage
      console.error("[character-recognition] failed:", toErrorMessage(err))
      setRecognitionStatus("error")
      setRecognitionError(errorMessage)
      updateTaskProgress(taskId, {
        recognitionStatus: "error",
        stageLabel: t("components.novelHooks.characterRecognition.recognitionFailedWithReason", { error: errorMessage }),
      })
      toast.error(t("components.novelHooks.characterRecognition.recognitionFailedWithReason", { error: errorMessage }))
    }
  }, [chapterSelectionData, setChapterSelectionData, clearRecognition, setRecognitionStatus, setRecognizedCharacters, setRecognitionError, llmConfig, t])

  const handleToggleCharacter = useCallback((id: string) => {
    setSelectedCharacterIds(
      selectedCharacterIds.includes(id)
        ? selectedCharacterIds.filter((x) => x !== id)
        : [...selectedCharacterIds, id],
    )
  }, [selectedCharacterIds, setSelectedCharacterIds])

  const handleSelectAllMain = useCallback(() => {
    const ids = recognizedCharacters
      .filter((c) => MAIN_CHARACTER_CATEGORY_RE.test(c.category))
      .map((c) => c.id)
    setSelectedCharacterIds(ids)
  }, [recognizedCharacters, setSelectedCharacterIds])

  const handleClearSelection = useCallback(() => {
    setSelectedCharacterIds([])
  }, [setSelectedCharacterIds])

  return {
    handleChapterSelectionConfirm,
    handleToggleCharacter,
    handleSelectAllMain,
    handleClearSelection,
  }
}
