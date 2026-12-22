import { useState, useCallback } from "react"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"
import { resolveModelConfig } from "@/lib/novel/tools"
import type { AnalysisDepth, ExtractedCharacter, RecognizedCharacter, BookAnalysisMetadata, BookAnalysisStage } from "@/lib/novel/character"
import { readFile } from "@/commands/fs"
import { joinPath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import i18n from "@/i18n"

const CANCELLED_ERROR_RE = /取消|已停止|cancel|aborted|stopped/i
const CATEGORY_PROTAGONIST_RE = /^主角$/
const CATEGORY_SUPPORTING_RE = /^配角$/
const RECOGNIZED_CATEGORY_MAP: Record<"protagonist" | "supporting" | "minor", RecognizedCharacter["category"]> = {
  protagonist: Object.keys({ 主角: 1 })[0] as RecognizedCharacter["category"],
  supporting: Object.keys({ 配角: 1 })[0] as RecognizedCharacter["category"],
  minor: Object.keys({ 次要: 1 })[0] as RecognizedCharacter["category"],
}

type ExtractionLlmConfig = NonNullable<ReturnType<typeof resolveModelConfig>>

async function streamCharacterExtractionPrompt(
  llmConfig: ExtractionLlmConfig,
  prompt: string,
  signal: AbortSignal,
  logTag: string,
): Promise<string> {
  const { streamChat, streamChatWithFailover } = await import("@/lib/llm-client")
  const invokeStream =
    llmConfig.claudeCliFailoverEnabled === true && typeof streamChatWithFailover === "function"
      ? streamChatWithFailover
      : streamChat
  let response = ""
  await invokeStream(
    llmConfig,
    [{ role: "user", content: prompt }],
    {
      onToken: (text) => { response += text },
      onDone: () => {},
      onError: (err) => { console.error(`[${logTag}] LLM error:`, toErrorMessage(err)) },
      onStatus: (msg) => { toast.info(msg) },
    },
    signal,
  )
  return response.trim()
}

export interface ChapterSelectionData {
  taskId: string
  bookPath: string
  chapters: Array<{
    id: string
    title: string
    order: number
    wordCount: number
    path: string
  }>
  metadata: BookAnalysisMetadata
  abortController: AbortController
  selectedChapterIds: string[]
  depth: AnalysisDepth
  extractionPhase?: "deep" | "simple" | null
}

export interface UseCharacterExtractionParams {
  chapterSelectionData: ChapterSelectionData | null
  setChapterSelectionData: React.Dispatch<React.SetStateAction<ChapterSelectionData | null>>
  recognizedCharacters: RecognizedCharacter[]
  selectedCharacterIds: string[]
  reloadLibraryState: () => Promise<void>
}

/**
 * 角色特征提取钩子
 *
 * 从 BookAnalysisView 中提取的角色深度提取、简单提取和失败重试逻辑。
 * 这三类操作共享相同的 LLM 配置解析和任务进度更新模式。
 */
async function executeDeepCharacterExtraction(params: {
  chapterSelectionData: ChapterSelectionData
  userPicked: RecognizedCharacter[]
  llmConfig: ExtractionLlmConfig
  reloadLibraryState: () => Promise<void>
}): Promise<void> {
  const { chapterSelectionData, userPicked, llmConfig, reloadLibraryState } = params
  const { taskId, bookPath, metadata, abortController, selectedChapterIds, depth } = chapterSelectionData
  const { updateTaskProgress, updateTaskCharacters, updateTaskSkills, completeTask, errorTask } = useBookAnalysisStore.getState()
  try {
    const { extractCharactersFromChapters, persistCharacterToDisk, generateSkillsForCharacters } = await import("@/lib/novel/book-analysis")
    const extractionResult = await extractCharactersFromChapters({
      bookPath, selectedChapterIds, llmConfig, depth, bookTitle: metadata.title, bookAuthor: metadata.author,
      onProgress: (progress) => {
        updateTaskProgress(taskId, {
          stage: progress.stage as BookAnalysisStage, stageLabel: progress.stageLabel,
          completed: progress.completed, total: progress.total, percentage: progress.percentage,
          currentItem: progress.currentItem, currentCharacter: progress.currentCharacter,
          currentDimension: progress.currentDimension, dimensions: progress.dimensions,
        })
      },
      signal: abortController.signal,
    })
    if (!extractionResult.success) {
      errorTask(taskId, i18n.t("components.novelHooks.characterExtraction.sixDimFailed"))
      return
    }
    const pickedNames = new Set(userPicked.map((c) => c.name))
    const filteredCharacters: ExtractedCharacter[] = extractionResult.characters.filter((c) => pickedNames.has(c.name))
    updateTaskCharacters(taskId, filteredCharacters)
    for (const character of filteredCharacters) {
      try {
        await persistCharacterToDisk(bookPath, character)
      } catch (err) {
        console.warn(`[deep-extract] failed to persist character ${character.name}:`, err)
      }
    }
    const skills = await generateSkillsForCharacters(
      filteredCharacters, metadata, bookPath, llmConfig,
      (progress) => {
        updateTaskProgress(taskId, {
          stage: progress.stage as BookAnalysisStage, stageLabel: progress.stageLabel,
          completed: progress.completed, total: progress.total, percentage: progress.percentage, currentItem: progress.currentItem,
        })
      },
      abortController.signal,
    )
    updateTaskSkills(taskId, skills)
    completeTask(taskId)
    await reloadLibraryState()
    useBookAnalysisStore.getState().triggerSidebarRefresh()
    toast.success(i18n.t("components.novelHooks.characterExtraction.deepDone"))
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : i18n.t("components.novelHooks.characterExtraction.analysisFailed")
    if (!CANCELLED_ERROR_RE.test(errorMessage)) {
      errorTask(taskId, errorMessage)
      toast.error(i18n.t("components.novelHooks.characterExtraction.deepFailed", { error: errorMessage }))
    }
  }
}

function buildSimpleExtractedCharacters(
  userPicked: RecognizedCharacter[],
  completedProfiles: Array<{ name: string; profile: { personality: string; motivation: string; speechStyle: string; behaviorPatterns: string; quotes: string[] } }>,
): ExtractedCharacter[] {
  return userPicked.map((picked) => {
    const profile = completedProfiles.find((p) => p.name === picked.name)?.profile
    return {
      id: picked.id, name: picked.name, aliases: picked.aliases, importance: picked.importanceScore,
      category: CATEGORY_PROTAGONIST_RE.test(picked.category) ? "protagonist" : CATEGORY_SUPPORTING_RE.test(picked.category) ? "supporting" : "minor",
      firstAppearance: (picked.chapterIndices[0] ?? 0) + 1,
      lastAppearance: (picked.chapterIndices[picked.chapterIndices.length - 1] ?? 0) + 1,
      appearanceCount: picked.appearances, description: "",
      personality: profile?.personality ?? "", speechStyle: profile?.speechStyle ?? "",
      relationships: [], keyEvents: [], personalityProfile: profile,
      simpleExtractionMeta: { generatedAt: Date.now(), schemaVersion: 1 },
    }
  })
}

async function executeSimpleCharacterExtraction(params: {
  chapterSelectionData: ChapterSelectionData
  userPicked: RecognizedCharacter[]
  llmConfig: ExtractionLlmConfig | undefined
  reloadLibraryState: () => Promise<void>
}): Promise<void> {
  const { chapterSelectionData, userPicked, llmConfig, reloadLibraryState } = params
  const { taskId, bookPath, metadata, abortController, selectedChapterIds } = chapterSelectionData
  const { updateTaskProgress, updateTaskCharacters, updateTaskSkills, completeTask, errorTask } = useBookAnalysisStore.getState()
  try {
    const selectedChapters = chapterSelectionData.chapters
      .filter((c) => selectedChapterIds.includes(c.id))
      .sort((a, b) => a.order - b.order)
    const samples: string[] = []
    for (let i = 0; i < selectedChapters.length; i++) {
      const ch = selectedChapters[i]
      const raw = await readFile(joinPath(bookPath, "chapters", `${ch.id}.md`))
      samples.push(`${i18n.t("components.novelHooks.characterExtraction.chapterTag", { index: i + 1 })}\n${raw.replace(/^---[\s\S]*?---\n/, "").slice(0, 1500)}`)
      if (abortController.signal.aborted) throw new Error(i18n.t("components.novelHooks.characterExtraction.userCancelled"))
    }
    const chapterSamples = samples.join("\n\n")
    updateTaskProgress(taskId, {
      stage: "extracting_characters", stageLabel: i18n.t("components.novelHooks.characterExtraction.simpleRunning"),
      simpleExtractionStatus: "running", simpleExtractionCompleted: 0, simpleExtractionTotal: userPicked.length,
    })
    if (!llmConfig) throw new Error(i18n.t("components.novelHooks.characterExtraction.llmNotConfiguredExtract"))
    const realLlmCall = async (prompt: string): Promise<string> =>
      streamCharacterExtractionPrompt(llmConfig, prompt, abortController.signal, "simple-extract")
    const { extractSingleProfile, persistCharacterToDisk, generateSkillsForCharacters } = await import("@/lib/novel/book-analysis")
    const completedProfiles: Array<{ name: string; profile: { personality: string; motivation: string; speechStyle: string; behaviorPatterns: string; quotes: string[] }; error?: string; errorKind?: string }> = []
    const failedNames: string[] = []
    let networkFailure = false
    for (let i = 0; i < userPicked.length; i++) {
      if (abortController.signal.aborted) throw new Error(i18n.t("components.novelHooks.characterExtraction.userCancelled"))
      const character = userPicked[i]
      updateTaskProgress(taskId, {
        stage: "extracting_characters",
        stageLabel: i18n.t("components.novelHooks.characterExtraction.simpleProgress", { current: i + 1, total: userPicked.length, name: character.name }),
        simpleExtractionStatus: "running", simpleExtractionCompleted: i, simpleExtractionTotal: userPicked.length,
      })
      const singleResult = await extractSingleProfile({ character, chapterSamples, llmConfig, signal: abortController.signal, _llmCall: realLlmCall })
      completedProfiles.push({ name: singleResult.name, profile: singleResult.profile, error: singleResult.error, errorKind: singleResult.errorKind })
      if (singleResult.error) {
        failedNames.push(character.name)
        if (singleResult.errorKind === "network") networkFailure = true
      }
      updateTaskProgress(taskId, { simpleExtractionCompleted: i + 1, simpleExtractionTotal: userPicked.length })
    }
    const succeeded = completedProfiles.length - failedNames.length
    const listSep = i18n.t("components.novelHooks.characterExtraction.listSeparator")
    const summaryLabel = failedNames.length > 0
      ? i18n.t("components.novelHooks.characterExtraction.simpleSummaryPartial", {
          kind: networkFailure
            ? i18n.t("components.novelHooks.characterExtraction.networkInterrupted")
            : i18n.t("components.novelHooks.characterExtraction.extractionError"),
          succeeded,
          total: userPicked.length,
          failed: failedNames.length,
          names: `${failedNames.slice(0, 3).join(listSep)}${failedNames.length > 3 ? "..." : ""}`,
        })
      : i18n.t("components.novelHooks.characterExtraction.simpleSummaryDone", { succeeded, total: userPicked.length })
    updateTaskProgress(taskId, {
      stageLabel: summaryLabel,
      simpleExtractionStatus: failedNames.length > 0 ? "partial" : "done",
    })
    if (useBookAnalysisStore.getState().tasks.find((t) => t.id === taskId)) {
      updateTaskProgress(taskId, {})
      useBookAnalysisStore.setState((state) => ({
        tasks: state.tasks.map((t) =>
          t.id === taskId ? { ...t, metadata: { ...(t.metadata ?? {} as BookAnalysisMetadata), failedCharacterNames: failedNames, networkFailure } } : t,
        ),
      }))
    }
    const characters = buildSimpleExtractedCharacters(userPicked, completedProfiles)
    updateTaskCharacters(taskId, characters)
    for (const character of characters) {
      try {
        await persistCharacterToDisk(bookPath, character)
      } catch (err) {
        console.warn(`[simple-extract] failed to persist character ${character.name}:`, err)
      }
    }
    const skills = await generateSkillsForCharacters(
      characters, metadata, bookPath, llmConfig,
      (progress) => {
        updateTaskProgress(taskId, {
          stage: progress.stage as BookAnalysisStage, stageLabel: progress.stageLabel,
          completed: progress.completed, total: progress.total, percentage: progress.percentage, currentItem: progress.currentItem,
        })
      },
      abortController.signal,
    )
    updateTaskSkills(taskId, skills)
    updateTaskProgress(taskId, { simpleExtractionStatus: "done" })
    completeTask(taskId)
    await reloadLibraryState()
    useBookAnalysisStore.getState().triggerSidebarRefresh()
    toast.success(i18n.t("components.novelHooks.characterExtraction.simpleDone"))
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : i18n.t("components.novelHooks.characterExtraction.analysisFailed")
    if (!CANCELLED_ERROR_RE.test(errorMessage)) {
      errorTask(taskId, errorMessage)
      toast.error(i18n.t("components.novelHooks.characterExtraction.simpleFailed", { error: errorMessage }))
    }
  }
}

async function executeResumeFailedExtraction(taskId: string): Promise<void> {
  const task = useBookAnalysisStore.getState().tasks.find((t) => t.id === taskId)
  if (!task) return
  const failedNames = task.metadata?.failedCharacterNames as string[] | undefined
  if (!failedNames || failedNames.length === 0) return
  const taskCharacters = task.characters ?? []
  const failedCharacters = taskCharacters.filter((c) => failedNames.includes(c.name))
  if (failedCharacters.length === 0) return

  const abortController = new AbortController()
  const { updateTaskProgress, updateTaskCharacters } = useBookAnalysisStore.getState()
  const resumeStoreState = useWikiStore.getState()
  const llmConfig = resumeStoreState.aiChatModel
    ? resolveModelConfig(resumeStoreState.aiChatModel, resumeStoreState.llmConfig, resumeStoreState.providerConfigs)
    : resumeStoreState.llmConfig
  if (!llmConfig) { toast.error(i18n.t("components.novelHooks.characterExtraction.llmNotConfigured")); return }
  const realLlmCall = async (prompt: string): Promise<string> =>
    streamCharacterExtractionPrompt(llmConfig, prompt, abortController.signal, "resume")

  const taskMetadata = task.metadata
  const sourceBook = taskMetadata?.sourceBook
  if (!taskMetadata || !sourceBook) { toast.error(i18n.t("components.novelHooks.characterExtraction.missingSourceBook")); return }
  let chapterSamples: string
  try {
    const raw = await readFile(joinPath(sourceBook, "chapters", "1.md"))
    chapterSamples = `${i18n.t("components.novelHooks.characterExtraction.chapterTag", { index: 1 })}\n${raw.replace(/^---[\s\S]*?---\n/, "").slice(0, 1500)}`
  } catch {
    toast.error(i18n.t("components.novelHooks.characterExtraction.cannotReadSourceChapter"))
    return
  }

  const { extractSingleProfile, generateSkillsForCharacters } = await import("@/lib/novel/book-analysis")
  updateTaskProgress(taskId, {
    stageLabel: i18n.t("components.novelHooks.characterExtraction.resumingFailed", { count: failedCharacters.length }),
    simpleExtractionStatus: "running", simpleExtractionCompleted: 0, simpleExtractionTotal: failedCharacters.length,
  })
  const updated = [...taskCharacters]
  let succeeded = 0
  const stillFailed: string[] = []
  for (const ch of failedCharacters) {
    const singleResult = await extractSingleProfile({
      character: {
        id: ch.id, name: ch.name, aliases: ch.aliases ?? [], appearances: ch.appearanceCount,
        chapterIndices: [ch.firstAppearance - 1], importanceScore: ch.importance,
        category: ch.category === "protagonist"
          ? RECOGNIZED_CATEGORY_MAP.protagonist
          : ch.category === "supporting"
            ? RECOGNIZED_CATEGORY_MAP.supporting
            : RECOGNIZED_CATEGORY_MAP.minor,
        sourceBook,
      },
      chapterSamples, llmConfig, signal: abortController.signal, _llmCall: realLlmCall,
    })
    const targetIdx = updated.findIndex((u) => u.id === ch.id)
    if (!singleResult.error) {
      updated[targetIdx] = {
        ...updated[targetIdx],
        personality: singleResult.profile.personality,
        speechStyle: singleResult.profile.speechStyle,
        personalityProfile: singleResult.profile,
      }
      succeeded++
    } else {
      stillFailed.push(ch.name)
    }
  }
  updateTaskCharacters(taskId, updated)
  useBookAnalysisStore.setState((state) => ({
    /* v8 ignore start -- immutable store map updating matching task failedCharacterNames */
    tasks: state.tasks.map((t) =>
      t.id === taskId ? { ...t, metadata: { ...(t.metadata ?? {} as BookAnalysisMetadata), failedCharacterNames: stillFailed } } : t,
    ),
    /* v8 ignore stop */
  }))
  const listSep = i18n.t("components.novelHooks.characterExtraction.listSeparator")
  updateTaskProgress(taskId, {
    stageLabel: stillFailed.length > 0
      ? i18n.t("components.novelHooks.characterExtraction.resumePartial", {
          succeeded,
          failed: stillFailed.length,
          names: `${stillFailed.slice(0, 3).join(listSep)}${stillFailed.length > 3 ? "..." : ""}`,
        })
      : i18n.t("components.novelHooks.characterExtraction.resumeAllDone", { succeeded }),
    simpleExtractionStatus: stillFailed.length > 0 ? "partial" : "done",
  })
  if (succeeded > 0) {
    try {
      const skills = await generateSkillsForCharacters(updated, taskMetadata, sourceBook, llmConfig)
      useBookAnalysisStore.getState().updateTaskSkills(taskId, skills)
    } catch (e) {
      console.error("[resume] regenerate skills failed:", toErrorMessage(e))
    }
  }
}

export function useCharacterExtraction({
  chapterSelectionData,
  setChapterSelectionData,
  recognizedCharacters,
  selectedCharacterIds,
  reloadLibraryState,
}: UseCharacterExtractionParams) {
  const [extracting, setExtracting] = useState(false)

  const resolveLlmConfig = useCallback(() => {
    const storeState = useWikiStore.getState()
    return storeState.aiChatModel
      ? resolveModelConfig(storeState.aiChatModel, storeState.llmConfig, storeState.providerConfigs)
      : storeState.llmConfig
  }, [])

  const handleDeepExtract = useCallback(async () => {
    if (!chapterSelectionData) return
    const userPicked = recognizedCharacters.filter((c) => selectedCharacterIds.includes(c.id))
    if (userPicked.length === 0) return
    setExtracting(true)
    setChapterSelectionData({ ...chapterSelectionData, extractionPhase: "deep" })
    try {
      await executeDeepCharacterExtraction({ chapterSelectionData, userPicked, llmConfig: resolveLlmConfig(), reloadLibraryState })
    } finally {
      setExtracting(false)
    }
  }, [chapterSelectionData, recognizedCharacters, selectedCharacterIds, setChapterSelectionData, resolveLlmConfig, reloadLibraryState])

  const handleSimpleExtract = useCallback(async () => {
    if (!chapterSelectionData) return
    const userPicked = recognizedCharacters.filter((c) => selectedCharacterIds.includes(c.id))
    if (userPicked.length === 0) return
    setExtracting(true)
    setChapterSelectionData({ ...chapterSelectionData, extractionPhase: "simple" })
    try {
      await executeSimpleCharacterExtraction({ chapterSelectionData, userPicked, llmConfig: resolveLlmConfig(), reloadLibraryState })
    } finally {
      setExtracting(false)
    }
  }, [chapterSelectionData, recognizedCharacters, selectedCharacterIds, setChapterSelectionData, resolveLlmConfig, reloadLibraryState])

  const handleResumeFailedExtraction = useCallback(async (taskId: string) => {
    await executeResumeFailedExtraction(taskId)
  }, [])

  return {
    extracting,
    handleDeepExtract,
    handleSimpleExtract,
    handleResumeFailedExtraction,
  }
}
