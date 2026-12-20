import { useState, useCallback } from "react"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"
import { resolveModelConfig } from "@/lib/novel/tools"
import type { AnalysisDepth, ExtractedCharacter, RecognizedCharacter, BookAnalysisMetadata, BookAnalysisStage } from "@/lib/novel/character"
import { readFile } from "@/commands/fs"
import { joinPath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"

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
      errorTask(taskId, "6 维度提取失败")
      return
    }
    const pickedNames = new Set(userPicked.map((c) => c.name))
    const filteredCharacters: ExtractedCharacter[] = extractionResult.characters.filter((c) => pickedNames.has(c.name))
    updateTaskCharacters(taskId, filteredCharacters)
    for (const character of filteredCharacters) {
      try {
        await persistCharacterToDisk(bookPath, character)
      } catch (err) {
        console.warn(`[深度提取] 持久化角色 ${character.name} 失败:`, err)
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
    toast.success("深度提取完成")
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "分析失败"
    if (!errorMessage.includes("取消") && !errorMessage.includes("已停止")) {
      errorTask(taskId, errorMessage)
      toast.error(`深度提取失败：${errorMessage}`)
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
      category: picked.category === "主角" ? "protagonist" : picked.category === "配角" ? "supporting" : "minor",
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
      samples.push(`【第 ${i + 1} 章】\n${raw.replace(/^---[\s\S]*?---\n/, "").slice(0, 1500)}`)
      if (abortController.signal.aborted) throw new Error("用户取消")
    }
    const chapterSamples = samples.join("\n\n")
    updateTaskProgress(taskId, {
      stage: "extracting_characters", stageLabel: "简单提取角色特征中",
      simpleExtractionStatus: "running", simpleExtractionCompleted: 0, simpleExtractionTotal: userPicked.length,
    })
    if (!llmConfig) throw new Error("未配置 LLM，请先在设置中配置 LLM 后再提取")
    const realLlmCall = async (prompt: string): Promise<string> =>
      streamCharacterExtractionPrompt(llmConfig, prompt, abortController.signal, "simple-extract")
    const { extractSingleProfile, persistCharacterToDisk, generateSkillsForCharacters } = await import("@/lib/novel/book-analysis")
    const completedProfiles: Array<{ name: string; profile: { personality: string; motivation: string; speechStyle: string; behaviorPatterns: string; quotes: string[] }; error?: string; errorKind?: string }> = []
    const failedNames: string[] = []
    let networkFailure = false
    for (let i = 0; i < userPicked.length; i++) {
      if (abortController.signal.aborted) throw new Error("用户取消")
      const character = userPicked[i]
      updateTaskProgress(taskId, {
        stage: "extracting_characters", stageLabel: `简单提取 ${i + 1}/${userPicked.length}：${character.name}`,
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
    const errorSummary = failedNames.length > 0 ? `（失败 ${failedNames.length} 个：${failedNames.slice(0, 3).join("、")}${failedNames.length > 3 ? "..." : ""}）` : ""
    const errorKindLabel = networkFailure ? "网络中断" : (failedNames.length > 0 ? "提取出错" : "")
    const resumeHint = failedNames.length > 0 ? "，点击任务卡上的『继续生成』按钮可重试失败的角色" : ""
    updateTaskProgress(taskId, {
      stageLabel: `${errorKindLabel ? errorKindLabel + "：" : ""}成功 ${succeeded}/${userPicked.length}${errorSummary}${resumeHint}`,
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
        console.warn(`[简单提取] 持久化角色 ${character.name} 失败:`, err)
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
    toast.success("简单提取完成")
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "分析失败"
    if (!errorMessage.includes("取消") && !errorMessage.includes("已停止")) {
      errorTask(taskId, errorMessage)
      toast.error(`简单提取失败：${errorMessage}`)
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
  if (!llmConfig) { toast.error("未配置 LLM，请先在设置中配置"); return }
  const realLlmCall = async (prompt: string): Promise<string> =>
    streamCharacterExtractionPrompt(llmConfig, prompt, abortController.signal, "resume")

  const taskMetadata = task.metadata
  const sourceBook = taskMetadata?.sourceBook
  if (!taskMetadata || !sourceBook) { toast.error("找不到原始作品路径，无法继续生成"); return }
  let chapterSamples: string
  try {
    const raw = await readFile(joinPath(sourceBook, "chapters", "1.md"))
    chapterSamples = `【第 1 章】\n${raw.replace(/^---[\s\S]*?---\n/, "").slice(0, 1500)}`
  } catch {
    toast.error("无法读取原始章节内容，请重新发起提取")
    return
  }

  const { extractSingleProfile, generateSkillsForCharacters } = await import("@/lib/novel/book-analysis")
  updateTaskProgress(taskId, {
    stageLabel: `继续生成 ${failedCharacters.length} 个失败角色中...`,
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
        category: ch.category === "protagonist" ? "主角" : ch.category === "supporting" ? "配角" : "次要",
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
    /* v8 ignore start */
    tasks: state.tasks.map((t) =>
      t.id === taskId ? { ...t, metadata: { ...(t.metadata ?? {} as BookAnalysisMetadata), failedCharacterNames: stillFailed } } : t,
    ),
    /* v8 ignore stop */
  }))
  updateTaskProgress(taskId, {
    stageLabel: stillFailed.length > 0
      ? `继续生成完成：成功 ${succeeded}，仍失败 ${stillFailed.length}（${stillFailed.slice(0, 3).join("、")}${stillFailed.length > 3 ? "..." : ""}）`
      : `继续生成完成：成功 ${succeeded}，全部完成`,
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
