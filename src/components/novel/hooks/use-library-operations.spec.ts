// @vitest-environment jsdom
/**
 * useLibraryOperations — 文风提取/切换、Skill 入灵魂库、角色绑定、作品删除、重提角色全分支覆盖。
 */
import { renderHook, act } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Dispatch, SetStateAction } from "react"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"
import { saveDepthPreference } from "@/lib/novel/book-analysis"
import type { BookAnalysisLibraryBook, BookAnalysisLibraryState, BookStyleProfile, ImportedBookAnalysisAura, AnalyzeWritingStyleOptions } from "@/lib/novel/character"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChapterSelectionData } from "./use-character-extraction"
import { useLibraryOperations } from "./use-library-operations"

const mocks = vi.hoisted(() => {
  type LoadBookAnalysisLibraryStateFn = typeof import("@/lib/novel/book-analysis/library-state").loadBookAnalysisLibraryState
  type AnalyzeWritingStyleFn = typeof import("@/lib/novel/book-analysis/style-extraction-engine").analyzeWritingStyle
  type ImportBookAnalysisSkillsAsAurasFn = typeof import("@/lib/novel/book-analysis/aura-adapter").importBookAnalysisSkillsAsAuras
  type DeleteOrphanAurasForBookFn = typeof import("@/lib/novel/book-analysis/aura-cleanup").deleteOrphanAurasForBook
  type BindCharacterAuraFn = typeof import("@/lib/novel/character/character-aura").bindCharacterAura
  type ListBindableNovelCharactersFn = typeof import("@/lib/novel/character/character-aura").listBindableNovelCharacters
  type ListCharacterAurasFn = typeof import("@/lib/novel/character/character-aura").listCharacterAuras
  type SetEnabledWritingStyleFn = typeof import("@/lib/novel/skills/writing-style-store").setEnabledWritingStyle
  type UpsertWritingStylePresetFn = typeof import("@/lib/novel/skills/writing-style-store").upsertWritingStylePreset
  type RefreshProjectStateFn = typeof import("@/lib/project-refresh").refreshProjectState
  type ReadFileFn = typeof import("@/commands/fs").readFile
  type ListDirectoryFn = typeof import("@/commands/fs").listDirectory
  type DeleteFileFn = typeof import("@/commands/fs").deleteFile
  type BookAnalysisStoreState = ReturnType<typeof import("@/stores/book-analysis-store").useBookAnalysisStore.getState>
  const bookAnalysis = {
    startTask: vi.fn<BookAnalysisStoreState["startTask"]>(),
    updateTaskBookData: vi.fn<BookAnalysisStoreState["updateTaskBookData"]>(),
    updateTaskProgress: vi.fn<BookAnalysisStoreState["updateTaskProgress"]>(),
    updateTaskMetadata: vi.fn<BookAnalysisStoreState["updateTaskMetadata"]>(),
    updateTaskStyleProfile: vi.fn<BookAnalysisStoreState["updateTaskStyleProfile"]>(),
    completeTask: vi.fn<BookAnalysisStoreState["completeTask"]>(),
    errorTask: vi.fn<BookAnalysisStoreState["errorTask"]>(),
    triggerSidebarRefresh: vi.fn<BookAnalysisStoreState["triggerSidebarRefresh"]>(),
  }
  const llmConfig: import("@/stores/wiki-store").LlmConfig = {
    provider: "openai",
    apiKey: "key-1",
    model: "gpt-4o",
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 8000,
  }
  return {
    bookAnalysis,
    llmConfig,
    bumpDataVersion: vi.fn(),
    loadBookAnalysisLibraryState: vi.fn<LoadBookAnalysisLibraryStateFn>(),
    analyzeWritingStyle: vi.fn<AnalyzeWritingStyleFn>(),
    importBookAnalysisSkillsAsAuras: vi.fn<ImportBookAnalysisSkillsAsAurasFn>(),
    deleteOrphanAurasForBook: vi.fn<DeleteOrphanAurasForBookFn>(),
    bindCharacterAura: vi.fn<BindCharacterAuraFn>(),
    listBindableNovelCharacters: vi.fn<ListBindableNovelCharactersFn>(),
    listCharacterAuras: vi.fn<ListCharacterAurasFn>(),
    setEnabledWritingStyle: vi.fn<SetEnabledWritingStyleFn>(),
    upsertWritingStylePreset: vi.fn<UpsertWritingStylePresetFn>(),
    refreshProjectState: vi.fn<RefreshProjectStateFn>(),
    readFile: vi.fn<ReadFileFn>(),
    listDirectory: vi.fn<ListDirectoryFn>(),
    deleteFile: vi.fn<DeleteFileFn>(),
    joinPath: vi.fn((...parts: string[]) => parts.join("/")),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  }
})

vi.mock("@/stores/book-analysis-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/book-analysis-store")>()
  return {
    ...actual,
      useBookAnalysisStore: { getState: () => mocks.bookAnalysis },
    
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (s: (x: unknown) => unknown) => s({}),
        { getState: () => ({ llmConfig: mocks.llmConfig, bumpDataVersion: mocks.bumpDataVersion }) },
      ),
    
  }
})

vi.mock("@/lib/novel/book-analysis/library-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/book-analysis/library-state")>()
  return {
    ...actual,
      loadBookAnalysisLibraryState: mocks.loadBookAnalysisLibraryState,
    
  }
})

vi.mock("@/lib/novel/book-analysis/style-extraction-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/book-analysis/style-extraction-engine")>()
  return {
    ...actual,
      analyzeWritingStyle: mocks.analyzeWritingStyle,
    
  }
})

vi.mock("@/lib/novel/book-analysis/aura-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/book-analysis/aura-adapter")>()
  return {
    ...actual,
      importBookAnalysisSkillsAsAuras: mocks.importBookAnalysisSkillsAsAuras,
    
  }
})

vi.mock("@/lib/novel/book-analysis/aura-cleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/book-analysis/aura-cleanup")>()
  return {
    ...actual,
      deleteOrphanAurasForBook: mocks.deleteOrphanAurasForBook,
    
  }
})

vi.mock("@/lib/novel/character/character-aura", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character/character-aura")>()
  return {
    ...actual,
      bindCharacterAura: mocks.bindCharacterAura,
      listBindableNovelCharacters: mocks.listBindableNovelCharacters,
      listCharacterAuras: mocks.listCharacterAuras,
  }
})

vi.mock("@/lib/novel/skills/writing-style-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills/writing-style-store")>()
  return {
    ...actual,
      setEnabledWritingStyle: mocks.setEnabledWritingStyle,
      upsertWritingStylePreset: mocks.upsertWritingStylePreset,
    
  }
})

vi.mock("@/lib/project-refresh", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-refresh")>()
  return {
    ...actual,
      refreshProjectState: mocks.refreshProjectState,
    
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: mocks.readFile,
      listDirectory: mocks.listDirectory,
      deleteFile: mocks.deleteFile,
    
  }
})

vi.mock("@/lib/path-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/path-utils")>()
  return {
    ...actual,
      joinPath: mocks.joinPath,
    
  }
})

vi.mock("@/lib/toast", () => ({
  toast: mocks.toast,
}))

afterEach(() => {
  resetConfirmDialogForTests()
})

// ── fixtures ────────────────────────────────────────────────────────────────────

const styleProfile: BookStyleProfile = {
  schemaVersion: 1,
  generatedAt: 1,
  sampledChapterIds: ["c1"],
  narrativeDensity: "高",
  descriptionWeight: "中",
  emotionRendering: "克制",
  sentenceStyle: "短句",
  rhetoricDensity: "低",
  transitionStyle: "平铺",
  narrativeVoice: "第三人称",
  dialogueStyle: "简洁",
  thematicHabits: "复仇",
  constitution: "硬约束",
  samples: ["样本"],
}

const libraryBook: BookAnalysisLibraryBook = {
  id: "book-1",
  path: "/books/b1",
  metadata: { title: "长夜书", totalChapters: 2, totalWords: 1800, sourceType: "file", createdAt: 1, updatedAt: 2 },
  recognizedCharacters: [],
  characters: [
    {
      id: "char-1", name: "林烬", aliases: [], importance: 9, category: "protagonist",
      firstAppearance: 1, lastAppearance: 2, appearanceCount: 3, description: "",
      personality: "克制", speechStyle: "短句", relationships: [], keyEvents: [],
    },
  ],
  skills: [
    { id: "skill-1", characterId: "char-1", characterName: "林烬", skillContent: "# 林烬", sourceBook: "长夜书", chapterRange: ["1"], createdAt: 3 },
  ],
  styleProfile,
  styleStatus: "available",
  boundAurasCount: 0,
  addedAuraCharacterIds: [],
}

const llmConfig: LlmConfig = {
  provider: "openai",
  apiKey: "key-1",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 8000,
}

type MakeParamsOverrides = Partial<Pick<Parameters<typeof useLibraryOperations>[0], "currentProjectPath" | "selectedLibraryBook" | "libraryState" | "llmConfig">>

function makeParams(overrides: MakeParamsOverrides = {}) {
  const props = {
    currentProjectPath: "/proj",
    selectedLibraryBook: libraryBook,
    libraryState: { books: [libraryBook], enabledStyle: null, bindings: [] } as BookAnalysisLibraryState,
    setLibraryState: vi.fn<Dispatch<SetStateAction<BookAnalysisLibraryState>>>(),
    setSelectedBookId: vi.fn<Dispatch<SetStateAction<string | null>>>(),
    setSelectedCharacterId: vi.fn<Dispatch<SetStateAction<string | null>>>(),
    setChapterSelectionData: vi.fn<Dispatch<SetStateAction<ChapterSelectionData | null>>>(),
    llmConfig,
    startTask: vi.fn(() => "task-1"),
    ...overrides,
  }
  const rendered = renderHook(() => useLibraryOperations(props))
  return { ...rendered, props }
}

describe("useLibraryOperations", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadBookAnalysisLibraryState.mockResolvedValue({ books: [libraryBook], enabledStyle: null, bindings: [] })
    mocks.analyzeWritingStyle.mockImplementation(async (_p: string, _c: LlmConfig, opts: AnalyzeWritingStyleOptions = {}) => {
      opts.onProgress?.("正在分析作品文风…")
      return styleProfile
    })
    mocks.importBookAnalysisSkillsAsAuras.mockResolvedValue([])
    mocks.listDirectory.mockResolvedValue([])
    mocks.listBindableNovelCharacters.mockResolvedValue(["林烬"])
    mocks.listCharacterAuras.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("---\ntitle: 第一章\norder: 1\nwordCount: 100\n---\n正文内容正文内容")
    mocks.deleteOrphanAurasForBook.mockResolvedValue(0)
    mocks.deleteFile.mockResolvedValue(undefined)
    mocks.setEnabledWritingStyle.mockResolvedValue({ version: 1, enabledStyleId: null, styles: [] })
    mocks.upsertWritingStylePreset.mockImplementation(async (_projectPath: string, input: { name: string; sourceBook: string; profile: BookStyleProfile }) => ({
      id: "preset-1",
      ...input,
      createdAt: 1,
      updatedAt: 2,
    }))
    mocks.bindCharacterAura.mockResolvedValue({ customAuras: [], bindings: [] })
    mocks.refreshProjectState.mockResolvedValue(undefined)
    mocks.bookAnalysis.startTask.mockReturnValue("task-1")
  })

  // ── reloadLibraryState ─────────────────────────────────────────────────────────

  it("reload: 无项目路径时清空 libraryState 并清空选中", async () => {
    const { result, props } = makeParams({ currentProjectPath: null })
    await act(async () => {
      await result.current.reloadLibraryState()
    })
    expect(props.setLibraryState).toHaveBeenCalledWith({ books: [], enabledStyle: null, bindings: [] })
    expect(props.setSelectedBookId).toHaveBeenCalledWith(null)
  })

  it("reload: 保留仍在库中的选中书目", async () => {
    const { result, props } = makeParams({ selectedLibraryBook: null })
    await act(async () => {
      await result.current.reloadLibraryState()
    })
    expect(props.setLibraryState).toHaveBeenCalledWith({ books: [libraryBook], enabledStyle: null, bindings: [] })
    expect(props.setSelectedBookId).toHaveBeenCalledWith(expect.any(Function))
    const updater = props.setSelectedBookId.mock.calls[0][0] as (current: string | null) => string | null
    expect(updater("book-1")).toBe("book-1")
  })

  it("reload: 选中书已不存在时回退到第一本，库为空时回退 null", async () => {
    const { result, props } = makeParams({ selectedLibraryBook: null })
    await act(async () => {
      await result.current.reloadLibraryState()
    })
    const updater = props.setSelectedBookId.mock.calls[0][0] as (current: string | null) => string | null
    expect(updater("gone")).toBe("book-1")
    mocks.loadBookAnalysisLibraryState.mockResolvedValue({ books: [], enabledStyle: null, bindings: [] })
    await act(async () => {
      await result.current.reloadLibraryState()
    })
    const updater2 = props.setSelectedBookId.mock.calls[1][0] as (current: string | null) => string | null
    expect(updater2("book-1")).toBeNull()
  })

  // ── handleLibraryExtractStyle ──────────────────────────────────────────────────

  it("style: 前置条件不满足/正在提取时直接返回", async () => {
    const { result } = makeParams({ currentProjectPath: null })
    await act(async () => { await result.current.handleLibraryExtractStyle() })
    const { result: r2 } = makeParams({ selectedLibraryBook: null })
    await act(async () => { await r2.current.handleLibraryExtractStyle() })
    expect(mocks.analyzeWritingStyle).not.toHaveBeenCalled()
  })

  it("style: 未配置 apiKey → toast.error", async () => {
    const { result } = makeParams({ llmConfig: { ...llmConfig, apiKey: "" } })
    await act(async () => { await result.current.handleLibraryExtractStyle() })
    expect(mocks.toast.error).toHaveBeenCalledWith("未配置可用模型，请先在设置中配置 LLM。")
    expect(mocks.analyzeWritingStyle).not.toHaveBeenCalled()
  })

  it("style: 成功路径（进度映射 + 画像保存 + 完成 + 刷新）", async () => {
    const { result } = makeParams()
    await act(async () => {
      await result.current.handleLibraryExtractStyle()
    })
    expect(mocks.bookAnalysis.startTask).toHaveBeenCalledWith("/proj", { sourceType: "file", sourcePath: "/books/b1", selectedChapters: [] }, expect.any(AbortController))
    expect(mocks.bookAnalysis.updateTaskBookData).toHaveBeenCalledWith("task-1", "book-1", [])
    expect(mocks.bookAnalysis.updateTaskProgress).toHaveBeenCalledWith("task-1", { stage: "extracting_style", stageLabel: "提取文风", percentage: 0 })
    // 进度回调：命中的 key（50）→ 更新 percentage
    expect(mocks.bookAnalysis.updateTaskProgress).toHaveBeenCalledWith("task-1", expect.objectContaining({ percentage: 50, currentItem: "正在分析作品文风…" }))
    expect(mocks.bookAnalysis.updateTaskStyleProfile).toHaveBeenCalledWith("task-1", styleProfile)
    expect(mocks.bookAnalysis.updateTaskProgress).toHaveBeenCalledWith("task-1", { stage: "extracting_style", stageLabel: "提取文风", percentage: 100, currentItem: "完成" })
    expect(mocks.bookAnalysis.completeTask).toHaveBeenCalledWith("task-1")
    expect(mocks.toast.success).toHaveBeenCalledWith("已提取作品文风。")
    expect(mocks.bookAnalysis.triggerSidebarRefresh).toHaveBeenCalledTimes(1)
    expect(result.current.styleExtracting).toBe(false)
  })

  it("style: 进度消息不匹配任何 key 时跳过进度更新", async () => {
    mocks.analyzeWritingStyle.mockImplementation(async (_p: string, _c: LlmConfig, opts: AnalyzeWritingStyleOptions = {}) => {
      opts.onProgress?.("某条未知消息")
      return styleProfile
    })
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryExtractStyle() })
    // 未知消息不产生 percentage 更新（仍完成流程）
    expect(mocks.bookAnalysis.completeTask).toHaveBeenCalledWith("task-1")
    expect(result.current.styleExtracting).toBe(false)
  })

  it("style: 提取失败（含非 Error）→ errorTask + toast.error", async () => {
    mocks.analyzeWritingStyle.mockRejectedValue(new Error("provider down"))
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryExtractStyle() })
    expect(mocks.bookAnalysis.errorTask).toHaveBeenCalledWith("task-1", "provider down")
    expect(mocks.toast.error).toHaveBeenCalledWith("提取文风失败：provider down")
    mocks.analyzeWritingStyle.mockRejectedValue("raw-boom")
    await act(async () => { await result.current.handleLibraryExtractStyle() })
    expect(mocks.bookAnalysis.errorTask).toHaveBeenCalledWith("task-1", "raw-boom")
    expect(mocks.toast.error).toHaveBeenCalledWith("提取文风失败：raw-boom")
    expect(result.current.styleExtracting).toBe(false)
  })

  // ── handleLibraryToggleStyle ───────────────────────────────────────────────────

  it("toggle: 无项目/无 styleProfile 时直接返回", async () => {
    const { result } = makeParams({ currentProjectPath: null })
    await act(async () => { await result.current.handleLibraryToggleStyle() })
    const { result: r2 } = makeParams({ selectedLibraryBook: { ...libraryBook, styleProfile: undefined } })
    await act(async () => { await r2.current.handleLibraryToggleStyle() })
    expect(mocks.setEnabledWritingStyle).not.toHaveBeenCalled()
    expect(mocks.bumpDataVersion).not.toHaveBeenCalled()
  })

  it("toggle: 当前已启用该书文风 → 取消启用", async () => {
    const { result } = makeParams({
      libraryState: {
        books: [libraryBook], bindings: [],
        enabledStyle: { id: "p1", name: "长夜书 · 文风", sourceBook: "长夜书", profile: styleProfile, createdAt: 1, updatedAt: 2 },
      },
    })
    await act(async () => { await result.current.handleLibraryToggleStyle() })
    expect(mocks.setEnabledWritingStyle).toHaveBeenCalledWith("/proj", null)
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(mocks.toast.success).toHaveBeenCalledWith("已取消启用该文风。")
  })

  it("toggle: 启用新文风（无既有文风 → 直接启用）", async () => {
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryToggleStyle() })
    expect(mocks.upsertWritingStylePreset).toHaveBeenCalledWith("/proj", {
      name: "长夜书 · 文风",
      sourceBook: "长夜书",
      profile: styleProfile,
    })
    expect(mocks.setEnabledWritingStyle).toHaveBeenCalledWith("/proj", "preset-1")
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(mocks.toast.success).toHaveBeenCalledWith("已启用该文风，生成时会按此文风写作。")
  })

  it("toggle: 切换已有其他文风 → confirm 通过后启用", async () => {
    const confirmSpy = vi.fn(() => true)
    setConfirmDialogHandler(confirmSpy)
    const { result } = makeParams({
      libraryState: {
        books: [libraryBook], bindings: [],
        enabledStyle: { id: "p0", name: "另一本 · 文风", sourceBook: "另一本", profile: styleProfile, createdAt: 1, updatedAt: 2 },
      },
    })
    await act(async () => { await result.current.handleLibraryToggleStyle() })
    expect(confirmSpy).toHaveBeenCalled()
    expect(mocks.setEnabledWritingStyle).toHaveBeenCalledWith("/proj", "preset-1")
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("toggle: 切换时 confirm 取消 → 不执行", async () => {
    const confirmSpy = vi.fn(() => false)
    setConfirmDialogHandler(confirmSpy)
    const { result } = makeParams({
      libraryState: {
        books: [libraryBook], bindings: [],
        enabledStyle: { id: "p0", name: "另一本 · 文风", sourceBook: "另一本", profile: styleProfile, createdAt: 1, updatedAt: 2 },
      },
    })
    await act(async () => { await result.current.handleLibraryToggleStyle() })
    expect(confirmSpy).toHaveBeenCalled()
    expect(mocks.setEnabledWritingStyle).not.toHaveBeenCalled()
    expect(mocks.bumpDataVersion).not.toHaveBeenCalled()
  })

  it("toggle: 操作抛错（含非 Error）→ toast.error", async () => {
    mocks.setEnabledWritingStyle.mockRejectedValue(new Error("io"))
    const { result } = makeParams({
      libraryState: {
        books: [libraryBook], bindings: [],
        enabledStyle: { id: "p1", name: "长夜书 · 文风", sourceBook: "长夜书", profile: styleProfile, createdAt: 1, updatedAt: 2 },
      },
    })
    await act(async () => { await result.current.handleLibraryToggleStyle() })
    expect(mocks.toast.error).toHaveBeenCalledWith("操作失败：io")
    expect(mocks.bumpDataVersion).not.toHaveBeenCalled()
    mocks.setEnabledWritingStyle.mockRejectedValue("raw-io")
    await act(async () => { await result.current.handleLibraryToggleStyle() })
    expect(mocks.toast.error).toHaveBeenCalledWith("操作失败：raw-io")
    expect(mocks.bumpDataVersion).not.toHaveBeenCalled()
  })

  // ── handleLibraryAddSkillsToSoul ──────────────────────────────────────────────

  it("soul: 前置条件不满足时直接返回", async () => {
    const { result } = makeParams({ currentProjectPath: null })
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(mocks.importBookAnalysisSkillsAsAuras).not.toHaveBeenCalled()
  })

  it("soul: 找不到 skill/角色 → toast.info 提示重新提取", async () => {
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("missing") })
    expect(mocks.toast.info).toHaveBeenCalledWith("未找到当前角色的 Skill，请重新提取角色。")
  })

  it("soul: 角色已加入灵魂库 → toast.info 无需重复", async () => {
    const { result } = makeParams({
      selectedLibraryBook: { ...libraryBook, addedAuraCharacterIds: ["char-1"] },
    })
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(mocks.toast.info).toHaveBeenCalledWith("「林烬」已加入自定义灵魂库，无需重复加入。")
    expect(mocks.importBookAnalysisSkillsAsAuras).not.toHaveBeenCalled()
  })

  it("soul: 作品无 skills / 无角色数据（skill 存在但字符缺失）→ 先触发未找到分支", async () => {
    // 注：skills.length===0 与 characters.length===0 两分支为防御性代码，
    // 因 selectedSkill/selectedCharacter 先查后判，真实输入不可达（见不可达清单）。
    const noChars = makeParams({ selectedLibraryBook: { ...libraryBook, characters: [] } })
    await act(async () => { await noChars.result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(mocks.toast.info).toHaveBeenCalledWith("未找到当前角色的 Skill，请重新提取角色。")
  })

  it("soul: 导入为空（已存在）→ toast.info；非空 → refresh + success", async () => {
    const { result, props } = makeParams()
    mocks.importBookAnalysisSkillsAsAuras.mockResolvedValue([])
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(mocks.toast.info).toHaveBeenCalledWith("「林烬」已加入自定义灵魂库，无需重复加入。")

    mocks.importBookAnalysisSkillsAsAuras.mockResolvedValue([
      { skillId: "skill-1", characterId: "char-1", characterName: "林烬", auraId: "aura-1", auraName: "林烬" },
    ])
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(mocks.refreshProjectState).toHaveBeenCalledWith("/proj")
    expect(mocks.toast.success).toHaveBeenCalledWith("已将「林烬」加入自定义灵魂库。")
    // imported[0] 无 characterName → ?? selectedCharacter.name 兜底
    const auraWithoutName: { skillId: string; characterId: string; characterName: string | undefined; auraId: string; auraName: string } = {
      skillId: "skill-2",
      characterId: "char-1",
      characterName: undefined,
      auraId: "aura-2",
      auraName: "",
    }
    mocks.importBookAnalysisSkillsAsAuras.mockResolvedValue([auraWithoutName as ImportedBookAnalysisAura])
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(mocks.toast.success).toHaveBeenCalledWith("已将「林烬」加入自定义灵魂库。")
    // 两次都触发 reloadLibraryState
    expect(props.setLibraryState).toHaveBeenCalled()
  })

  it("soul: 导入抛错（含非 Error）→ console.error + toast.error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.importBookAnalysisSkillsAsAuras.mockRejectedValue(new Error("adapter-fail"))
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(errorSpy).toHaveBeenCalledWith("[add-to-soul-library-failed]", "adapter-fail")
    expect(mocks.toast.error).toHaveBeenCalledWith("添加失败：adapter-fail")
    mocks.importBookAnalysisSkillsAsAuras.mockRejectedValue("raw-fail")
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(errorSpy).toHaveBeenCalledWith("[add-to-soul-library-failed]", "raw-fail")
    expect(mocks.toast.error).toHaveBeenCalledWith("添加失败：raw-fail")
    errorSpy.mockRestore()
  })

  // ── handleLibraryBindCharacter ────────────────────────────────────────────────

  it("bind: skill 的 characterId 不匹配但 characterName 匹配 → 按名称找到角色", async () => {
    const { result } = makeParams({
      selectedLibraryBook: {
        ...libraryBook,
        skills: [{ id: "skill-1", characterId: "stale-id", characterName: "林烬", skillContent: "# 林烬", sourceBook: "长夜书", chapterRange: ["1"], createdAt: 3 }],
      },
      libraryState: {
        books: [libraryBook], enabledStyle: null,
        bindings: [{ characterName: "林烬", auraId: "aura-1", auraName: "林烬" }],
      },
    })
    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(mocks.importBookAnalysisSkillsAsAuras).toHaveBeenCalled()
    expect(mocks.toast.info).not.toHaveBeenCalledWith("未找到当前角色的 Skill，请重新提取角色。")
  })

  it("bind: 无项目/无书/无角色时直接返回", async () => {
    const { result } = makeParams({ currentProjectPath: null })
    await act(async () => { await result.current.handleLibraryBindCharacter("char-1") })
    const { result: r2 } = makeParams({ selectedLibraryBook: null })
    await act(async () => { await r2.current.handleLibraryBindCharacter("char-1") })
    const { result: r3 } = makeParams()
    await act(async () => { await r3.current.handleLibraryBindCharacter("missing-char") })
    expect(mocks.bindCharacterAura).not.toHaveBeenCalled()
    expect(mocks.toast.info).not.toHaveBeenCalled()
  })

  it("bind: 无可绑定人物 → toast.info", async () => {
    mocks.listBindableNovelCharacters.mockResolvedValue([])
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryBindCharacter("char-1") })
    expect(mocks.toast.info).toHaveBeenCalledWith("请先在大纲中添加人物小传或人物设定，再绑定角色技能。")
  })

  it("bind: 无对应 aura → toast.info 先加入灵魂库", async () => {
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryBindCharacter("char-1") })
    expect(mocks.toast.info).toHaveBeenCalledWith("请先将该角色技能加入自定义灵魂库，再绑定到小说人物。")
  })

  it("bind: 成功 → 绑定 + 刷新 + toast.success + reload", async () => {
    const { result, props } = makeParams({
      libraryState: {
        books: [libraryBook], enabledStyle: null,
        bindings: [{ characterName: "林烬", auraId: "aura-1", auraName: "林烬" }],
      },
    })
    await act(async () => { await result.current.handleLibraryBindCharacter("char-1") })
    expect(mocks.bindCharacterAura).toHaveBeenCalledWith("/proj", { characterName: "林烬", auraId: "aura-1" })
    expect(mocks.refreshProjectState).toHaveBeenCalledWith("/proj")
    expect(mocks.toast.success).toHaveBeenCalledWith("已将「林烬」绑定到小说人物「林烬」。")
    expect(props.setLibraryState).toHaveBeenCalled()
  })

  it("bind: TASK-008 解除死锁 — 加入灵魂库后即使 bindings 为空也能命中缓存即时绑定", async () => {
    mocks.importBookAnalysisSkillsAsAuras.mockResolvedValue([
      { skillId: "skill-1", characterId: "char-1", characterName: "林烬", auraId: "aura-fresh-1", auraName: "林烬" },
    ])
    mocks.listBindableNovelCharacters.mockResolvedValue(["主角甲", "主角乙"])
    const { result } = makeParams({
      libraryState: { books: [libraryBook], enabledStyle: null, bindings: [] },
    })

    await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
    expect(result.current.bindableCharacters).toEqual(["主角甲", "主角乙"])

    await act(async () => { await result.current.handleLibraryBindCharacter("char-1", "主角乙") })
    expect(mocks.bindCharacterAura).toHaveBeenCalledWith("/proj", { characterName: "主角乙", auraId: "aura-fresh-1" })
    expect(mocks.toast.success).toHaveBeenCalledWith("已将「林烬」绑定到小说人物「主角乙」。")
  })

  it("bind: TASK-008 解除死锁 — 缓存为空时回退 listCharacterAuras 自定义灵魂（忽略内置灵魂）", async () => {
    mocks.listBindableNovelCharacters.mockResolvedValue(["主角甲"])
    mocks.listCharacterAuras.mockResolvedValue([
      { id: "builtin-1", builtIn: true, name: "林烬", sourceNote: "" } as never,
      { id: "custom-other", builtIn: false, name: "林烬", sourceNote: "来自拆书《他书》" } as never,
      { id: "custom-exact", builtIn: false, name: "林烬", sourceNote: "来自拆书《长夜书》" } as never,
    ])
    const { result } = makeParams({
      libraryState: { books: [libraryBook], enabledStyle: null, bindings: [] },
    })

    await act(async () => { await result.current.handleLibraryBindCharacter("char-1") })
    expect(mocks.listCharacterAuras).toHaveBeenCalledWith("/proj")
    expect(mocks.bindCharacterAura).toHaveBeenCalledWith("/proj", { characterName: "主角甲", auraId: "custom-exact" })
  })

  it("bind: TASK-008 仅存在同名内置灵魂时不得误绑；绑定抛错走 toast.error", async () => {
    mocks.listCharacterAuras.mockResolvedValue([
      { id: "builtin-1", builtIn: true, name: "林烬", sourceNote: "" } as never,
    ])
    const { result } = makeParams({
      libraryState: { books: [libraryBook], enabledStyle: null, bindings: [] },
    })
    await act(async () => { await result.current.handleLibraryBindCharacter("char-1") })
    expect(mocks.bindCharacterAura).not.toHaveBeenCalled()
    expect(mocks.toast.info).toHaveBeenCalledWith("请先将该角色技能加入自定义灵魂库，再绑定到小说人物。")

    mocks.listCharacterAuras.mockResolvedValue([
      { id: "custom-1", builtIn: false, name: "林烬", sourceNote: "" } as never,
    ])
    mocks.bindCharacterAura.mockRejectedValueOnce(new Error("write failed"))
    await act(async () => { await result.current.handleLibraryBindCharacter("char-1") })
    expect(mocks.toast.error).toHaveBeenCalledWith("绑定失败：write failed")
    expect(result.current.bindingCharacter).toBe(false)
  })

  it("bind: REV2-MED-01 多书同位置 ID（c1）缓存按 bookId:characterId 隔离，不跨书串绑", async () => {
    const bookA: BookAnalysisLibraryBook = {
      ...libraryBook,
      id: "book-a",
      metadata: { ...libraryBook.metadata, title: "长夜书" },
      characters: [{ ...libraryBook.characters[0], id: "c1", name: "林烬" }],
      skills: [{ ...libraryBook.skills[0], id: "skill-a", characterId: "c1", characterName: "林烬", sourceBook: "长夜书" }],
    }
    const bookB: BookAnalysisLibraryBook = {
      ...libraryBook,
      id: "book-b",
      path: "/books/b2",
      metadata: { ...libraryBook.metadata, title: "白塔书" },
      characters: [{ ...libraryBook.characters[0], id: "c1", name: "沈知微" }],
      skills: [{ ...libraryBook.skills[0], id: "skill-b", characterId: "c1", characterName: "沈知微", sourceBook: "白塔书" }],
    }

    mocks.importBookAnalysisSkillsAsAuras.mockResolvedValue([
      { skillId: "skill-a", characterId: "c1", characterName: "林烬", auraId: "aura-book-a-c1", auraName: "林烬" },
    ])
    mocks.listBindableNovelCharacters.mockResolvedValue(["主角甲"])
    mocks.listCharacterAuras.mockResolvedValue([
      { id: "aura-book-a-c1", builtIn: false, name: "林烬", sourceNote: "来自拆书《长夜书》" } as never,
    ])

    let activeBook: BookAnalysisLibraryBook = bookA
    const baseProps = {
      currentProjectPath: "/proj",
      libraryState: { books: [bookA, bookB], enabledStyle: null, bindings: [] } as BookAnalysisLibraryState,
      setLibraryState: vi.fn<Dispatch<SetStateAction<BookAnalysisLibraryState>>>(),
      setSelectedBookId: vi.fn<Dispatch<SetStateAction<string | null>>>(),
      setSelectedCharacterId: vi.fn<Dispatch<SetStateAction<string | null>>>(),
      setChapterSelectionData: vi.fn<Dispatch<SetStateAction<ChapterSelectionData | null>>>(),
      llmConfig,
      startTask: vi.fn(() => "task-1"),
    }
    const { result, rerender } = renderHook(() =>
      useLibraryOperations({ ...baseProps, selectedLibraryBook: activeBook }),
    )

    // 先把 bookA 的 c1 加入灵魂库，写入缓存 book-a:c1
    await act(async () => {
      await result.current.handleLibraryAddSkillsToSoul("skill-a")
    })

    // 切到同位置 ID c1 但未入灵魂库的 bookB -> 不得串用 book-a:c1 缓存
    activeBook = bookB
    rerender()
    await act(async () => {
      await result.current.handleLibraryBindCharacter("c1", "主角甲")
    })

    expect(mocks.bindCharacterAura).not.toHaveBeenCalled()
    expect(mocks.toast.info).toHaveBeenCalledWith("请先将该角色技能加入自定义灵魂库，再绑定到小说人物。")
  })

  it("bind: REV2-MED-01 多书同名角色优先按当前书名《title》匹配 custom aura，优于未分书 bindings 回退", async () => {
    const bookB: BookAnalysisLibraryBook = {
      ...libraryBook,
      id: "book-b",
      path: "/books/b2",
      metadata: { ...libraryBook.metadata, title: "白塔书" },
      characters: [{ ...libraryBook.characters[0], id: "c1", name: "林烬" }],
      skills: [{ ...libraryBook.skills[0], id: "skill-b", characterId: "c1", characterName: "林烬", sourceBook: "白塔书" }],
    }

    mocks.listBindableNovelCharacters.mockResolvedValue(["主角乙"])
    mocks.listCharacterAuras.mockResolvedValue([
      { id: "aura-book-a", builtIn: false, name: "林烬", sourceNote: "来自拆书《长夜书》" } as never,
      { id: "aura-book-b", builtIn: false, name: "林烬", sourceNote: "来自拆书《白塔书》" } as never,
    ])

    const { result } = makeParams({
      selectedLibraryBook: bookB,
      libraryState: {
        books: [libraryBook, bookB],
        enabledStyle: null,
        // 已有未分书 binding 指向《长夜书》同名角色，不得抢占《白塔书》精确匹配
        bindings: [{ characterName: "主角甲", auraId: "aura-book-a", auraName: "林烬" }],
      },
    })

    await act(async () => {
      await result.current.handleLibraryBindCharacter("c1", "主角乙")
    })

    expect(mocks.listCharacterAuras).toHaveBeenCalledWith("/proj")
    expect(mocks.bindCharacterAura).toHaveBeenCalledWith("/proj", {
      characterName: "主角乙",
      auraId: "aura-book-b",
    })
  })

  // ── handleLibraryDeleteBook ────────────────────────────────────────────────────

  it("delete: 无项目/书不存在时直接返回", async () => {
    const { result } = makeParams({ currentProjectPath: null })
    await act(async () => { await result.current.handleLibraryDeleteBook("book-1", "book-1") })
    const { result: r2 } = makeParams({ libraryState: { books: [], enabledStyle: null, bindings: [] } })
    await act(async () => { await r2.current.handleLibraryDeleteBook("book-1", "book-1") })
    expect(mocks.deleteFile).not.toHaveBeenCalled()
  })

  it("delete: 用户取消确认 → 不删除", async () => {
    const confirmSpy = vi.fn(() => false)
    setConfirmDialogHandler(confirmSpy)
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryDeleteBook("book-1", "book-1") })
    expect(confirmSpy).toHaveBeenCalled()
    expect(mocks.deleteFile).not.toHaveBeenCalled()
  })

  it("delete: 成功且清理孤儿 > 0 → 提示清理数量；选中即清空选中", async () => {
    setConfirmDialogHandler(() => true)
    mocks.deleteOrphanAurasForBook.mockResolvedValue(3)
    const { result, props } = makeParams()
    await act(async () => { await result.current.handleLibraryDeleteBook("book-1", "book-1") })
    expect(mocks.deleteFile).toHaveBeenCalledWith("/books/b1")
    expect(mocks.deleteOrphanAurasForBook).toHaveBeenCalledWith("/proj", "长夜书")
    expect(props.setSelectedBookId).toHaveBeenCalledWith(null)
    expect(props.setSelectedCharacterId).toHaveBeenCalledWith(null)
    expect(mocks.toast.success).toHaveBeenCalledWith("已删除作品「长夜书」，并清理了 3 个孤儿灵魂")
    expect(props.setLibraryState).toHaveBeenCalled()
  })

  it("delete: 清理为 0 且删除的不是选中书 → 简化提示、不清空选中", async () => {
    setConfirmDialogHandler(() => true)
    const { result, props } = makeParams()
    await act(async () => { await result.current.handleLibraryDeleteBook("book-1", "other-book") })
    expect(mocks.toast.success).toHaveBeenCalledWith("已删除作品「长夜书」")
    // 未直接清空选中（reload 的 updater 仍会调用，但不会传 null）
    expect(props.setSelectedBookId).not.toHaveBeenCalledWith(null)
    expect(props.setSelectedCharacterId).not.toHaveBeenCalled()
  })

  it("delete: deleteOrphanAurasForBook 抛错被吞（.catch(() => 0)）", async () => {
    setConfirmDialogHandler(() => true)
    mocks.deleteOrphanAurasForBook.mockRejectedValue(new Error("cleanup-fail"))
    const { result, props } = makeParams()
    await act(async () => { await result.current.handleLibraryDeleteBook("book-1", "book-1") })
    expect(mocks.toast.success).toHaveBeenCalledWith("已删除作品「长夜书」")
    expect(props.setSelectedBookId).toHaveBeenCalledWith(null)
  })

  it("delete: 删除抛错 → console.error + toast.error", async () => {
    setConfirmDialogHandler(() => true)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.deleteFile.mockRejectedValue(new Error("perm"))
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryDeleteBook("book-1", "book-1") })
    expect(errorSpy).toHaveBeenCalledWith("Failed to delete book:", expect.any(Error))
    expect(mocks.toast.error).toHaveBeenCalledWith("删除作品失败，请稍后重试")
    errorSpy.mockRestore()
  })

  // ── handleLibraryReextractCharacters ──────────────────────────────────────────

  it("reextract: 无项目/无书时直接返回；无 llmConfig → toast.error", async () => {
    const { result } = makeParams({ currentProjectPath: null })
    await act(async () => { await result.current.handleLibraryReextractCharacters() })
    const { result: r2 } = makeParams({ llmConfig: undefined })
    await act(async () => { await r2.current.handleLibraryReextractCharacters() })
    expect(mocks.toast.error).toHaveBeenCalledWith("未配置可用模型，请先在设置中配置 LLM。")
    expect(mocks.listDirectory).not.toHaveBeenCalled()
  })

  it("reextract: 无章节文件 → toast.error", async () => {
    mocks.listDirectory.mockResolvedValue([])
    const { result } = makeParams()
    await act(async () => { await result.current.handleLibraryReextractCharacters() })
    expect(mocks.toast.error).toHaveBeenCalledWith("未找到章节文件，无法重新提取。")
  })

  it("reextract: 成功 → 解析 frontmatter（含 wordCount 缺失/无 fm/读取失败分支）+ 打开章节选择", async () => {
    const chaptersDir = "/books/b1/chapters"
    mocks.listDirectory.mockResolvedValue([
      { name: "c1.md", path: `${chaptersDir}/c1.md`, is_dir: false },
      { name: "c2.md", path: `${chaptersDir}/c2.md`, is_dir: false },
      { name: "notes.txt", path: `${chaptersDir}/notes.txt`, is_dir: false },
      { name: "sub", path: `${chaptersDir}/sub`, is_dir: true },
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("c1.md")) return "---\ntitle: 第一章\norder: 2\nwordCount: 100\n---\n正文A"
      if (p.endsWith("c2.md")) return "---\ntitle: 第二章\norder: 1\n---\n正文B正文B" // 无 wordCount → body.length
      if (p.endsWith("notes.txt")) return "no frontmatter"
      throw new Error("no file") // 读取失败 → 默认值
    })
    const { result, props } = makeParams()
    await act(async () => {
      await result.current.handleLibraryReextractCharacters()
    })

    const selection = props.setChapterSelectionData.mock.calls[0][0] as ChapterSelectionData
    expect(selection.taskId).toBe("task-1")
    expect(selection.bookPath).toBe("/books/b1")
    expect(selection.depth).toBe("standard")
    expect(selection.selectedChapterIds).toEqual([])
    // 按 id 排序：c1, c2
    expect(selection.chapters.map((c) => c.id)).toEqual(["c1", "c2"])
    const [c1, c2] = selection.chapters
    expect(c1.title).toBe("第一章")
    expect(c1.order).toBe(2)
    expect(c1.wordCount).toBe(100)
    expect(c2.title).toBe("第二章")
    expect(c2.order).toBe(1)
    expect(c2.wordCount).toBe("正文B正文B".length)
    expect(mocks.bookAnalysis.updateTaskMetadata).toHaveBeenCalledWith("task-1", libraryBook.metadata)
    expect(mocks.bookAnalysis.updateTaskBookData).toHaveBeenCalledWith("task-1", "book-1", selection.chapters)
  })

  it("reextract: 无 frontmatter 章节 → 默认 title/order/wordCount；部分 fm 缺失 title/order → 保持默认", async () => {
    mocks.listDirectory.mockResolvedValue([
      { name: "c1.md", path: "/books/b1/chapters/c1.md", is_dir: false },
      { name: "c2.md", path: "/books/b1/chapters/c2.md", is_dir: false },
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("c2.md")) return "---\nwordCount: 66\n---\n正文" // 有 fm 但无 title/order
      return "没有 frontmatter 的正文"
    })
    const { result, props } = makeParams()
    await act(async () => {
      await result.current.handleLibraryReextractCharacters()
    })
    const selection = props.setChapterSelectionData.mock.calls[0][0] as ChapterSelectionData
    const [c1, c2] = selection.chapters
    expect(c1).toMatchObject({ id: "c1", title: "c1", order: 0, wordCount: 0 })
    expect(c1.path).toBe("/books/b1/chapters/c1.md")
    expect(c2).toMatchObject({ id: "c2", title: "c2", order: 1, wordCount: 66 })
  })

  it("reextract: 从 depth-preference 读取已保存的分析深度偏好", async () => {
    saveDepthPreference("deep")
    try {
      mocks.listDirectory.mockResolvedValue([
        { name: "c1.md", path: "/books/b1/chapters/c1.md", is_dir: false },
      ])
      mocks.readFile.mockResolvedValue("---\ntitle: 第一章\norder: 1\nwordCount: 50\n---\n正文")
      const { result, props } = makeParams()
      await act(async () => {
        await result.current.handleLibraryReextractCharacters()
      })
      const selection = props.setChapterSelectionData.mock.calls[0][0] as ChapterSelectionData
      expect(selection.depth).toBe("deep")
    } finally {
      localStorage.clear()
    }
  })

  it("覆盖 recordImportedAuraIds 缺省 auraId/别名映射、listCharacterAuras 异常回退与 refreshBindableCharacters 边界", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      // 1) recordImportedAuraIds: 忽略无 auraId 项，且不同 characterId 同名角色同时写入 selectedCharacter.id
      mocks.importBookAnalysisSkillsAsAuras.mockResolvedValueOnce([
        { skillId: "skill-1", characterId: "char-1", characterName: "林烬", auraId: "", auraName: "" },
        { skillId: "skill-1", characterId: "alias-id", characterName: "林烬", auraId: "aura-alias", auraName: "林烬" },
      ])
      const { result } = makeParams({
        libraryState: { books: [libraryBook], enabledStyle: null, bindings: [] },
      })
      await act(async () => { await result.current.handleLibraryAddSkillsToSoul("skill-1") })
      // 缓存命中 char-1 -> aura-alias
      mocks.listBindableNovelCharacters.mockResolvedValueOnce(["林烬"])
      await act(async () => { await result.current.handleLibraryBindCharacter("char-1", "林烬") })
      expect(mocks.bindCharacterAura).toHaveBeenCalledWith("/proj", { characterName: "林烬", auraId: "aura-alias" })

      // 2) listCharacterAuras 抛错 → catch 降级为空列表并 toast.info
      const { result: r2 } = makeParams({
        libraryState: { books: [libraryBook], enabledStyle: null, bindings: [] },
      })
      mocks.listBindableNovelCharacters.mockResolvedValueOnce(["林烬"])
      mocks.listCharacterAuras.mockRejectedValueOnce(new Error("aura-list-fail"))
      await act(async () => { await r2.current.handleLibraryBindCharacter("char-1") })
      expect(mocks.toast.info).toHaveBeenCalledWith("请先将该角色技能加入自定义灵魂库，再绑定到小说人物。")

      // 3) reloadLibraryState: 无项目早退 + 拉取可绑定人物失败捕获
      const { result: rNull } = makeParams({ currentProjectPath: null })
      await act(async () => { await rNull.current.reloadLibraryState() })
      expect(rNull.current.bindableCharacters).toEqual([])

      mocks.listBindableNovelCharacters.mockRejectedValueOnce(new Error("bindable-fail"))
      await act(async () => { await r2.current.reloadLibraryState() })
      expect(r2.current.bindableCharacters).toEqual([])
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})
