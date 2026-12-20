import { useState, useCallback, useEffect, useRef } from "react"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"
import { bindCharacterAura, listBindableNovelCharacters, listCharacterAuras } from "@/lib/novel/character"
import { analyzeWritingStyle, importBookAnalysisSkillsAsAuras, deleteOrphanAurasForBook, loadBookAnalysisLibraryState, loadDepthPreference } from "@/lib/novel/book-analysis"
import { setEnabledWritingStyle, upsertWritingStylePreset } from "@/lib/novel/skills"
import type { BookAnalysisLibraryState, BookAnalysisLibraryBook, BookAnalysisConfig } from "@/lib/novel/character"
import { refreshProjectState } from "@/lib/project-refresh"
import { readFile, listDirectory, deleteFile } from "@/commands/fs"
import { joinPath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { requestConfirm } from "@/lib/confirm-dialog"
import type { ChapterSelectionData } from "./use-character-extraction"
import { logger, toErrorMessage } from "@/lib/utils"

export interface UseLibraryOperationsParams {
  currentProjectPath: string | null
  selectedLibraryBook: BookAnalysisLibraryBook | null
  libraryState: BookAnalysisLibraryState
  setLibraryState: React.Dispatch<React.SetStateAction<BookAnalysisLibraryState>>
  setSelectedBookId: React.Dispatch<React.SetStateAction<string | null>>
  setSelectedCharacterId: React.Dispatch<React.SetStateAction<string | null>>
  setChapterSelectionData: React.Dispatch<React.SetStateAction<ChapterSelectionData | null>>
  llmConfig: ReturnType<typeof useWikiStore.getState>["llmConfig"]
  startTask: (projectPath: string, config: BookAnalysisConfig, abortController?: AbortController) => string
}

async function loadReextractChapterEntry(file: { name: string; path: string }, index: number) {
  const id = file.name.replace(/\.md$/, "")
  let title = id
  let order = index
  let wordCount = 0
  try {
    const content = await readFile(file.path)
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
    if (fmMatch) {
      const fm = fmMatch[1]
      const body = fmMatch[2]
      const titleMatch = fm.match(/title:\s*(.+)/)
      const orderMatch = fm.match(/order:\s*(\d+)/)
      const wordCountMatch = fm.match(/wordCount:\s*(\d+)/)
      if (titleMatch) title = titleMatch[1].trim()
      if (orderMatch) order = parseInt(orderMatch[1], 10)
      if (wordCountMatch) wordCount = parseInt(wordCountMatch[1], 10)
      else wordCount = body.length
    }
  } catch (err) {
    logger.warn("UseLibraryOperations", "parse chapter frontmatter failed", { path: file.path, error: toErrorMessage(err) })
  }
  return { id, title, order, wordCount, path: file.path }
}

async function runExtractStyleOperation(
  currentProjectPath: string,
  selectedLibraryBook: BookAnalysisLibraryBook,
  llmConfig: NonNullable<UseLibraryOperationsParams["llmConfig"]>,
  reloadLibraryState: () => Promise<void>,
): Promise<void> {
  const abortController = new AbortController()
  const taskId = useBookAnalysisStore.getState().startTask(currentProjectPath, {
    sourceType: "file", sourcePath: selectedLibraryBook.path, selectedChapters: [],
  }, abortController)
  useBookAnalysisStore.getState().updateTaskBookData(taskId, selectedLibraryBook.id, [])
  useBookAnalysisStore.getState().updateTaskProgress(taskId, {
    stage: "extracting_style", stageLabel: "提取文风", percentage: 0,
  })
  try {
    const progressMap: Record<string, number> = {
      "读取章节列表…": 10, "读取": 25, "正在分析作品文风…": 50, "保存文风画像…": 90,
    }
    const profile = await analyzeWritingStyle(selectedLibraryBook.path, llmConfig, {
      signal: abortController.signal,
      onProgress: (msg) => {
        const pct = Object.entries(progressMap).find(([k]) => msg.includes(k))?.[1]
        if (pct !== undefined) {
          useBookAnalysisStore.getState().updateTaskProgress(taskId, {
            stage: "extracting_style", stageLabel: "提取文风", percentage: pct, currentItem: msg,
          })
        }
      },
    })
    useBookAnalysisStore.getState().updateTaskStyleProfile(taskId, profile)
    useBookAnalysisStore.getState().updateTaskProgress(taskId, {
      stage: "extracting_style", stageLabel: "提取文风", percentage: 100, currentItem: "完成",
    })
    useBookAnalysisStore.getState().completeTask(taskId)
    toast.success("已提取作品文风。")
    await reloadLibraryState()
    useBookAnalysisStore.getState().triggerSidebarRefresh()
  } catch (err) {
    const msg = toErrorMessage(err)
    console.error("[文风提取失败]", msg)
    useBookAnalysisStore.getState().errorTask(taskId, msg)
    toast.error(`提取文风失败：${msg}`)
  }
}

async function runToggleStyleOperation(
  currentProjectPath: string,
  selectedLibraryBook: BookAnalysisLibraryBook,
  enabledStyle: BookAnalysisLibraryState["enabledStyle"],
  reloadLibraryState: () => Promise<void>,
): Promise<void> {
  const enabled = enabledStyle?.sourceBook === selectedLibraryBook.metadata.title
  try {
    if (enabled) {
      await setEnabledWritingStyle(currentProjectPath, null)
      toast.success("已取消启用该文风。")
    } else {
      if (enabledStyle && enabledStyle.sourceBook !== selectedLibraryBook.metadata.title) {
        const confirmed = await requestConfirm(
          `当前已启用《${enabledStyle.sourceBook}》的文风。启用《${selectedLibraryBook.metadata.title}》的文风后，AI 会话将改用新的文风约束。是否继续？`,
        )
        if (!confirmed) return
      }
      const preset = await upsertWritingStylePreset(currentProjectPath, {
        name: `${selectedLibraryBook.metadata.title} · 文风`,
        sourceBook: selectedLibraryBook.metadata.title,
        profile: selectedLibraryBook.styleProfile!,
      })
      await setEnabledWritingStyle(currentProjectPath, preset.id)
      toast.success("已启用该文风，生成时会按此文风写作。")
    }
    useWikiStore.getState().bumpDataVersion()
    await reloadLibraryState()
  } catch (err) {
    toast.error(`操作失败：${toErrorMessage(err)}`)
  }
}

function recordImportedAuraIds(
  imported: ReadonlyArray<{ auraId?: string; characterId?: string; characterName?: string }>,
  bookId: string,
  selectedCharacter: { id: string; name: string },
  importedAuraIdByCharacter: Record<string, string>,
): void {
  for (const item of imported) {
    if (!item.auraId) continue
    const charKey = item.characterId || selectedCharacter.id
    importedAuraIdByCharacter[`${bookId}:${charKey}`] = item.auraId
    if (item.characterId && item.characterId !== selectedCharacter.id && item.characterName === selectedCharacter.name) {
      importedAuraIdByCharacter[`${bookId}:${selectedCharacter.id}`] = item.auraId
    }
  }
}

async function runAddSkillsToSoulOperation(
  currentProjectPath: string,
  selectedLibraryBook: BookAnalysisLibraryBook,
  skillId: string,
  importedAuraIdByCharacter: Record<string, string>,
  setAddingToSoul: (v: boolean) => void,
  reloadLibraryState: () => Promise<void>,
): Promise<void> {
  const selectedSkill = selectedLibraryBook.skills.find((skill) => skill.id === skillId)
  const selectedCharacter = selectedSkill
    ? selectedLibraryBook.characters.find((item) => item.id === selectedSkill.characterId || item.name === selectedSkill.characterName)
    : null
  if (!selectedSkill || !selectedCharacter) {
    toast.info("未找到当前角色的 Skill，请重新提取角色。")
    return
  }
  if (selectedLibraryBook.addedAuraCharacterIds.includes(selectedCharacter.id)) {
    toast.info(`「${selectedCharacter.name}」已加入自定义灵魂库，无需重复加入。`)
    return
  }
  /* v8 ignore next */
  if (selectedLibraryBook.skills.length === 0) {
    toast.info("当前作品还没有可加入的角色 Skill，请先提取角色。")
    return
  }
  /* v8 ignore next */
  if (selectedLibraryBook.characters.length === 0) {
    toast.info("当前作品没有角色数据，请先提取角色。")
    return
  }
  setAddingToSoul(true)
  try {
    const imported = await importBookAnalysisSkillsAsAuras(
      currentProjectPath, selectedLibraryBook.metadata, selectedLibraryBook.characters, selectedLibraryBook.skills, [skillId],
    )
    if (imported.length === 0) {
      toast.info(`「${selectedCharacter.name}」已加入自定义灵魂库，无需重复加入。`)
    } else {
      recordImportedAuraIds(imported, selectedLibraryBook.id, selectedCharacter, importedAuraIdByCharacter)
      await refreshProjectState(currentProjectPath)
      toast.success(`已将「${imported[0]?.characterName ?? selectedCharacter.name}」加入自定义灵魂库。`)
    }
    await reloadLibraryState()
  } catch (err) {
    const msg = toErrorMessage(err)
    console.error("[加入灵魂库失败]", msg)
    toast.error(`添加失败：${msg}`)
  } finally {
    setAddingToSoul(false)
  }
}

async function runBindCharacterOperation(
  currentProjectPath: string,
  selectedLibraryBook: BookAnalysisLibraryBook,
  characterId: string,
  targetCharacterName: string | undefined,
  bindings: BookAnalysisLibraryState["bindings"],
  importedAuraIdByCharacter: Record<string, string>,
  setBindableCharacters: (names: string[]) => void,
  reloadLibraryState: () => Promise<void>,
): Promise<void> {
  const character = selectedLibraryBook.characters.find((item) => item.id === characterId)
  if (!character) return
  try {
    const nextBindableCharacters = await listBindableNovelCharacters(currentProjectPath)
    setBindableCharacters(nextBindableCharacters)
    if (nextBindableCharacters.length === 0) {
      toast.info("请先在大纲中添加人物小传或人物设定，再绑定角色技能。")
      return
    }
    const cacheKey = `${selectedLibraryBook.id}:${character.id}`
    let resolvedAuraId: string | undefined = importedAuraIdByCharacter[cacheKey]
    if (!resolvedAuraId) {
      const allAuras = await listCharacterAuras(currentProjectPath).catch((err) => { logger.warn("UseLibraryOperations", "listCharacterAuras failed", { error: toErrorMessage(err) }); return [] })
      const customMatches = allAuras.filter((item) => !item.builtIn && item.name === character.name)
      const bookScopedAura = customMatches.find((item) => item.sourceNote?.includes(`《${selectedLibraryBook.metadata.title}》`))
      resolvedAuraId =
        bookScopedAura?.id
        ?? bindings.find((binding) => binding.auraName === character.name)?.auraId
        ?? customMatches[0]?.id
    }
    if (!resolvedAuraId) {
      toast.info("请先将该角色技能加入自定义灵魂库，再绑定到小说人物。")
      return
    }
    const targetName = targetCharacterName && nextBindableCharacters.includes(targetCharacterName)
      ? targetCharacterName
      : nextBindableCharacters[0]
    await bindCharacterAura(currentProjectPath, { characterName: targetName, auraId: resolvedAuraId })
    await refreshProjectState(currentProjectPath)
    toast.success(`已将「${character.name}」绑定到小说人物「${targetName}」。`)
    await reloadLibraryState()
  } catch (err) {
    toast.error(`绑定失败：${toErrorMessage(err)}`)
  }
}

async function runDeleteBookOperation(
  currentProjectPath: string,
  book: BookAnalysisLibraryBook,
  selectedBookId: string | null,
  setSelectedBookId: React.Dispatch<React.SetStateAction<string | null>>,
  setSelectedCharacterId: React.Dispatch<React.SetStateAction<string | null>>,
  reloadLibraryState: () => Promise<void>,
): Promise<void> {
  const confirmed = await requestConfirm(
    `确认删除作品"${book.metadata.title}"吗？\n\n这将删除：\n- 所有角色信息\n- 所有生成的 Skills\n- 分析元数据\n\n此操作无法撤销。`,
  )
  if (!confirmed) return
  try {
    await deleteFile(book.path)
    const cleaned = await deleteOrphanAurasForBook(currentProjectPath, book.metadata.title).catch((err) => { logger.warn("UseLibraryOperations", "deleteOrphanAurasForBook failed", { error: toErrorMessage(err) }); return 0 })
    if (selectedBookId === book.id) {
      setSelectedBookId(null)
      setSelectedCharacterId(null)
    }
    toast.success(cleaned > 0 ? `已删除作品「${book.metadata.title}」，并清理了 ${cleaned} 个孤儿灵魂` : `已删除作品「${book.metadata.title}」`)
    await reloadLibraryState()
  } catch (err) {
    console.error("Failed to delete book:", err)
    toast.error("删除作品失败，请稍后重试")
  }
}

async function runReextractCharactersOperation(
  currentProjectPath: string,
  selectedLibraryBook: BookAnalysisLibraryBook,
  startTask: UseLibraryOperationsParams["startTask"],
  setChapterSelectionData: UseLibraryOperationsParams["setChapterSelectionData"],
): Promise<void> {
  const chaptersDir = joinPath(selectedLibraryBook.path, "chapters")
  const chapterFiles = await listDirectory(chaptersDir)
  const chapters = (
    await Promise.all(
      chapterFiles.filter((f) => !f.is_dir && f.name.endsWith(".md")).map((f, i) => loadReextractChapterEntry(f, i)),
    )
  ).sort((a, b) => a.id.localeCompare(b.id))
  if (chapters.length === 0) {
    toast.error("未找到章节文件，无法重新提取。")
    return
  }
  const abortController = new AbortController()
  const taskId = startTask(currentProjectPath, {
    sourceType: "file", sourcePath: selectedLibraryBook.path, selectedChapters: [],
  }, abortController)
  useBookAnalysisStore.getState().updateTaskMetadata(taskId, selectedLibraryBook.metadata)
  useBookAnalysisStore.getState().updateTaskBookData(taskId, selectedLibraryBook.id, chapters)
  setChapterSelectionData({
    taskId, bookPath: selectedLibraryBook.path, chapters, metadata: selectedLibraryBook.metadata,
    abortController, selectedChapterIds: [], depth: loadDepthPreference() ?? "standard",
  })
}

/**
 * 作品库操作钩子
 *
 * 从 BookAnalysisView 中提取的作品库管理逻辑。
 * 负责文风提取/切换、角色 Skill 加入灵魂库、角色绑定、
 * 作品删除、重新提取角色等操作。
 */
export function useLibraryOperations({
  currentProjectPath, selectedLibraryBook, libraryState, setLibraryState,
  setSelectedBookId, setSelectedCharacterId, setChapterSelectionData, llmConfig, startTask,
}: UseLibraryOperationsParams) {
  const [styleExtracting, setStyleExtracting] = useState(false)
  const [addingToSoul, setAddingToSoul] = useState(false)
  const [bindingCharacter, setBindingCharacter] = useState(false)
  const [bindableCharacters, setBindableCharacters] = useState<string[]>([])
  const importedAuraIdByCharacterRef = useRef<Record<string, string>>({})

  useEffect(() => { importedAuraIdByCharacterRef.current = {} }, [currentProjectPath])

  const refreshBindableCharacters = useCallback(async () => {
    if (!currentProjectPath) { setBindableCharacters([]); return [] as string[] }
    try {
      const names = await listBindableNovelCharacters(currentProjectPath)
      setBindableCharacters(names)
      return names
    } catch (err) {
      logger.warn("UseLibraryOperations", "listBindableNovelCharacters failed", { error: toErrorMessage(err) }); setBindableCharacters([])
      return [] as string[]
    }
  }, [currentProjectPath])

  const reloadLibraryState = useCallback(async () => {
    if (!currentProjectPath) {
      setLibraryState({ books: [], enabledStyle: null, bindings: [] })
      setSelectedBookId(null)
      setBindableCharacters([])
      importedAuraIdByCharacterRef.current = {}
      return
    }
    const next = await loadBookAnalysisLibraryState(currentProjectPath)
    setLibraryState(next)
    setSelectedBookId((current) =>
      current && next.books.some((book) => book.id === current) ? current : next.books[0]?.id ?? null,
    )
    await refreshBindableCharacters()
  }, [currentProjectPath, setLibraryState, setSelectedBookId, refreshBindableCharacters])

  const handleLibraryExtractStyle = useCallback(async () => {
    if (!currentProjectPath || !selectedLibraryBook || styleExtracting) return
    if (!llmConfig?.apiKey) { toast.error("未配置可用模型，请先在设置中配置 LLM。"); return }
    setStyleExtracting(true)
    try {
      await runExtractStyleOperation(currentProjectPath, selectedLibraryBook, llmConfig, reloadLibraryState)
    } finally {
      setStyleExtracting(false)
    }
  }, [currentProjectPath, selectedLibraryBook, styleExtracting, llmConfig, reloadLibraryState])

  const handleLibraryToggleStyle = useCallback(async () => {
    if (!currentProjectPath || !selectedLibraryBook?.styleProfile) return
    await runToggleStyleOperation(currentProjectPath, selectedLibraryBook, libraryState.enabledStyle, reloadLibraryState)
  }, [currentProjectPath, selectedLibraryBook, libraryState.enabledStyle, reloadLibraryState])

  const handleLibraryAddSkillsToSoul = useCallback(async (skillId: string) => {
    if (!currentProjectPath || !selectedLibraryBook || addingToSoul) return
    await runAddSkillsToSoulOperation(
      currentProjectPath, selectedLibraryBook, skillId, importedAuraIdByCharacterRef.current, setAddingToSoul, reloadLibraryState,
    )
  }, [currentProjectPath, selectedLibraryBook, addingToSoul, reloadLibraryState])

  const handleLibraryBindCharacter = useCallback(async (characterId: string, targetCharacterName?: string) => {
    if (!currentProjectPath || !selectedLibraryBook || bindingCharacter) return
    if (!selectedLibraryBook.characters.some((item) => item.id === characterId)) return
    setBindingCharacter(true)
    try {
      await runBindCharacterOperation(
        currentProjectPath, selectedLibraryBook, characterId, targetCharacterName,
        libraryState.bindings, importedAuraIdByCharacterRef.current, setBindableCharacters, reloadLibraryState,
      )
    } finally {
      setBindingCharacter(false)
    }
  }, [currentProjectPath, selectedLibraryBook, bindingCharacter, libraryState.bindings, reloadLibraryState])

  const handleLibraryDeleteBook = useCallback(async (bookId: string, selectedBookId: string | null) => {
    if (!currentProjectPath) return
    const book = libraryState.books.find((item) => item.id === bookId)
    if (!book) return
    await runDeleteBookOperation(currentProjectPath, book, selectedBookId, setSelectedBookId, setSelectedCharacterId, reloadLibraryState)
  }, [currentProjectPath, libraryState.books, setSelectedBookId, setSelectedCharacterId, reloadLibraryState])

  const handleLibraryReextractCharacters = useCallback(async () => {
    if (!currentProjectPath || !selectedLibraryBook) return
    if (!llmConfig) { toast.error("未配置可用模型，请先在设置中配置 LLM。"); return }
    await runReextractCharactersOperation(currentProjectPath, selectedLibraryBook, startTask, setChapterSelectionData)
  }, [currentProjectPath, selectedLibraryBook, llmConfig, startTask, setChapterSelectionData])

  return {
    styleExtracting, addingToSoul, bindingCharacter, bindableCharacters,
    reloadLibraryState, handleLibraryExtractStyle, handleLibraryToggleStyle,
    handleLibraryAddSkillsToSoul, handleLibraryBindCharacter, handleLibraryDeleteBook, handleLibraryReextractCharacters,
  }
}
