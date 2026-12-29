import { useState, useCallback, useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"
import { bindCharacterAura, listBindableNovelCharacters, listCharacterAuras } from "@/lib/novel/character"
import { analyzeWritingStyle, importBookAnalysisSkillsAsAuras, deleteOrphanAurasForBook, loadBookAnalysisLibraryState, loadDepthPreference } from "@/lib/novel/book-analysis"
import { setEnabledWritingStyle, upsertWritingStylePreset } from "@/lib/novel/skills"
import type { BookAnalysisLibraryState, BookAnalysisLibraryBook, BookAnalysisConfig } from "@/lib/novel/character"
import { refreshProjectState } from "@/lib/project-refresh"
import { readFile, listDirectory, deleteFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { joinPath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { requestConfirm } from "@/lib/confirm-dialog"
import type { ChapterSelectionData } from "./use-character-extraction"
import { logger, toErrorMessage } from "@/lib/utils"
import i18n from "@/i18n"

const STYLE_PROGRESS_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/读取章节列表…/, 10],
  [/读取/, 25],
  [/正在分析作品文风…/, 50],
  [/保存文风画像…/, 90],
]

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
    const { frontmatter, body } = parseFrontmatter(content)
    if (frontmatter) {
      const rawTitle = typeof frontmatter.title === "string" ? frontmatter.title.trim() : ""
      if (rawTitle) title = rawTitle
      const parsedOrder = typeof frontmatter.order === "string" ? Number.parseInt(frontmatter.order, 10) : Number.NaN
      if (Number.isFinite(parsedOrder)) order = parsedOrder
      const parsedWordCount = typeof frontmatter.wordCount === "string" ? Number.parseInt(frontmatter.wordCount, 10) : Number.NaN
      if (Number.isFinite(parsedWordCount)) wordCount = parsedWordCount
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
    stage: "extracting_style", stageLabel: i18n.t("components.novelHooks.libraryOperations.extractingStyle"), percentage: 0,
  })
  try {
    const profile = await analyzeWritingStyle(selectedLibraryBook.path, llmConfig, {
      signal: abortController.signal,
      onProgress: (msg) => {
        const pct = STYLE_PROGRESS_RULES.find(([pattern]) => pattern.test(msg))?.[1]
        if (pct !== undefined) {
          useBookAnalysisStore.getState().updateTaskProgress(taskId, {
            stage: "extracting_style", stageLabel: i18n.t("components.novelHooks.libraryOperations.extractingStyle"), percentage: pct, currentItem: msg,
          })
        }
      },
    })
    useBookAnalysisStore.getState().updateTaskStyleProfile(taskId, profile)
    useBookAnalysisStore.getState().updateTaskProgress(taskId, {
      stage: "extracting_style",
      stageLabel: i18n.t("components.novelHooks.libraryOperations.extractingStyle"),
      percentage: 100,
      currentItem: i18n.t("components.novelHooks.libraryOperations.done"),
    })
    useBookAnalysisStore.getState().completeTask(taskId)
    toast.success(i18n.t("components.novelHooks.libraryOperations.styleExtracted"))
    await reloadLibraryState()
    useBookAnalysisStore.getState().triggerSidebarRefresh()
  } catch (err) {
    const msg = toErrorMessage(err)
    console.error("[style-extraction-failed]", msg)
    useBookAnalysisStore.getState().errorTask(taskId, msg)
    toast.error(i18n.t("components.novelHooks.libraryOperations.extractStyleFailed", { error: msg }))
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
      toast.success(i18n.t("components.novelHooks.libraryOperations.styleDisabled"))
    } else {
      if (enabledStyle && enabledStyle.sourceBook !== selectedLibraryBook.metadata.title) {
        const confirmed = await requestConfirm(
          i18n.t("components.novelHooks.libraryOperations.switchStyleConfirm", {
            current: enabledStyle.sourceBook,
            next: selectedLibraryBook.metadata.title,
          }),
        )
        if (!confirmed) return
      }
      const preset = await upsertWritingStylePreset(currentProjectPath, {
        name: i18n.t("components.novelHooks.libraryOperations.stylePresetName", { title: selectedLibraryBook.metadata.title }),
        sourceBook: selectedLibraryBook.metadata.title,
        profile: selectedLibraryBook.styleProfile!,
      })
      await setEnabledWritingStyle(currentProjectPath, preset.id)
      toast.success(i18n.t("components.novelHooks.libraryOperations.styleEnabled"))
    }
    useWikiStore.getState().bumpDataVersion()
    await reloadLibraryState()
  } catch (err) {
    toast.error(i18n.t("components.novelHooks.libraryOperations.operationFailed", { error: toErrorMessage(err) }))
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
    toast.info(i18n.t("components.novelHooks.libraryOperations.skillNotFound"))
    return
  }
  if (selectedLibraryBook.addedAuraCharacterIds.includes(selectedCharacter.id)) {
    toast.info(i18n.t("components.novelHooks.libraryOperations.alreadyInSoulLibrary", { name: selectedCharacter.name }))
    return
  }
  /* v8 ignore next -- UI guard: toast when selected book has no extracted character skills */
  if (selectedLibraryBook.skills.length === 0) {
    toast.info(i18n.t("components.novelHooks.libraryOperations.noSkillsAvailable"))
    return
  }
  /* v8 ignore next -- UI guard: toast when selected book has no extracted characters */
  if (selectedLibraryBook.characters.length === 0) {
    toast.info(i18n.t("components.novelHooks.libraryOperations.noCharactersData"))
    return
  }
  setAddingToSoul(true)
  try {
    const imported = await importBookAnalysisSkillsAsAuras(
      currentProjectPath, selectedLibraryBook.metadata, selectedLibraryBook.characters, selectedLibraryBook.skills, [skillId],
    )
    if (imported.length === 0) {
      toast.info(i18n.t("components.novelHooks.libraryOperations.alreadyInSoulLibrary", { name: selectedCharacter.name }))
    } else {
      recordImportedAuraIds(imported, selectedLibraryBook.id, selectedCharacter, importedAuraIdByCharacter)
      await refreshProjectState(currentProjectPath)
      toast.success(i18n.t("components.novelHooks.libraryOperations.addedToSoulLibrary", { name: imported[0]?.characterName ?? selectedCharacter.name }))
    }
    await reloadLibraryState()
  } catch (err) {
    const msg = toErrorMessage(err)
    console.error("[add-to-soul-library-failed]", msg)
    toast.error(i18n.t("components.novelHooks.libraryOperations.addFailed", { error: msg }))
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
      toast.info(i18n.t("components.novelHooks.libraryOperations.addCharactersInOutlineFirst"))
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
      toast.info(i18n.t("components.novelHooks.libraryOperations.addToSoulFirst"))
      return
    }
    const targetName = targetCharacterName && nextBindableCharacters.includes(targetCharacterName)
      ? targetCharacterName
      : nextBindableCharacters[0]
    await bindCharacterAura(currentProjectPath, { characterName: targetName, auraId: resolvedAuraId })
    await refreshProjectState(currentProjectPath)
    toast.success(i18n.t("components.novelHooks.libraryOperations.characterBound", { source: character.name, target: targetName }))
    await reloadLibraryState()
  } catch (err) {
    toast.error(i18n.t("components.novelHooks.libraryOperations.bindFailed", { error: toErrorMessage(err) }))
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
    i18n.t("components.novelHooks.libraryOperations.deleteBookConfirm", { title: book.metadata.title }),
  )
  if (!confirmed) return
  try {
    await deleteFile(book.path)
    const cleaned = await deleteOrphanAurasForBook(currentProjectPath, book.metadata.title).catch((err) => { logger.warn("UseLibraryOperations", "deleteOrphanAurasForBook failed", { error: toErrorMessage(err) }); return 0 })
    if (selectedBookId === book.id) {
      setSelectedBookId(null)
      setSelectedCharacterId(null)
    }
    toast.success(
      cleaned > 0
        ? i18n.t("components.novelHooks.libraryOperations.bookDeletedWithOrphans", { title: book.metadata.title, count: cleaned })
        : i18n.t("components.novelHooks.libraryOperations.bookDeleted", { title: book.metadata.title }),
    )
    await reloadLibraryState()
  } catch (err) {
    console.error("Failed to delete book:", err)
    toast.error(i18n.t("components.novelHooks.libraryOperations.deleteBookFailed"))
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
    toast.error(i18n.t("components.novelHooks.libraryOperations.noChapterFilesForReextract"))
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
  const { t } = useTranslation()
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
    if (!llmConfig?.apiKey) { toast.error(t("components.novelHooks.libraryOperations.llmNotConfigured")); return }
    setStyleExtracting(true)
    try {
      await runExtractStyleOperation(currentProjectPath, selectedLibraryBook, llmConfig, reloadLibraryState)
    } finally {
      setStyleExtracting(false)
    }
  }, [currentProjectPath, selectedLibraryBook, styleExtracting, llmConfig, reloadLibraryState, t])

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
    if (!llmConfig) { toast.error(t("components.novelHooks.libraryOperations.llmNotConfigured")); return }
    await runReextractCharactersOperation(currentProjectPath, selectedLibraryBook, startTask, setChapterSelectionData)
  }, [currentProjectPath, selectedLibraryBook, llmConfig, startTask, setChapterSelectionData, t])

  return {
    styleExtracting, addingToSoul, bindingCharacter, bindableCharacters,
    reloadLibraryState, handleLibraryExtractStyle, handleLibraryToggleStyle,
    handleLibraryAddSkillsToSoul, handleLibraryBindCharacter, handleLibraryDeleteBook, handleLibraryReextractCharacters,
  }
}
