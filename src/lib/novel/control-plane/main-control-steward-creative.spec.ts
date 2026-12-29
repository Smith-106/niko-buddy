// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-creative.spec — 创作工具、调研、推演与拆文域总管（research_creative_studio）全分支单元测试。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type { BookAnalysisLibraryBook, BookAnalysisLibraryState } from "../book-analysis/library-state"
import type { BookStyleProfile } from "../book-analysis/types"
import type { DismantlingChapter, DismantlingLibrary } from "../character/dismantling"
import type { ChapterDraft } from "../lifecycle-types"
import type { ExportableChaptersInspection } from "../export-kit/export"
import type { NovelWikiStatePort } from "../host-port"
import { getStewardJob, resetStewardJobs } from "./main-control-job-hub"
import {
  RESEARCH_CREATIVE_STUDIO_ACTION_TIERS,
  createResearchCreativeStudioTool,
} from "./main-control-steward-creative"
import type { PersistNovelConfigPatchInput } from "../novel-config-persist"
import type { UserSkill } from "../skills/skill-library"
import type { UserSkillConfig } from "../skills/user-skill-store"
import type { WritingStylePreset, WritingStyleStore } from "../skills/writing-style-store"

interface MockAssetLibraryArtifact {
  entries: Array<Record<string, unknown>>
}

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  loadAssetLibraryArtifact: vi.fn<
    (projectPath: string, libraryId: string) => Promise<MockAssetLibraryArtifact | null>
  >(),
  loadBookAnalysisLibraryState: vi.fn<
    (projectPath: string) => Promise<BookAnalysisLibraryState>
  >(),
  analyzeWritingStyle: vi.fn<
    (
      bookPath: string,
      llmConfig: LlmConfig,
      options?: { signal?: AbortSignal; onProgress?: (msg: string) => void },
    ) => Promise<BookStyleProfile>
  >(),
  generateChapterTitle: vi.fn<
    (content: string, chapterNumber: number, llmConfig: LlmConfig) => Promise<string>
  >(),
  findChapterFileByNumber: vi.fn<
    (projectPath: string, chapterNumber: number) => Promise<string | null>
  >(),
  loadDismantlingLibrary: vi.fn<(projectPath: string) => Promise<DismantlingLibrary>>(),
  saveDismantlingLibrary: vi.fn<
    (projectPath: string, library: DismantlingLibrary) => Promise<void>
  >(),
  splitDismantlingTextIntoChapters: vi.fn<(rawText: string) => DismantlingChapter[]>(),
  listChapterDrafts: vi.fn<(projectPath: string) => Promise<ChapterDraft[]>>(),
  inspectExportableChapters: vi.fn<
    (projectPath: string) => Promise<ExportableChaptersInspection>
  >(),
  getOptionalWikiState: vi.fn<() => Partial<NovelWikiStatePort> | null>(),
  getWikiStorePort: vi.fn<() => { getState: () => { bumpDataVersion: () => void } }>(),
  persistNovelConfigPatch: vi.fn<
    (input: PersistNovelConfigPatchInput) => Promise<{ next: NovelConfig }>
  >(),
  createBlankWritingSkill: vi.fn<(config: UserSkillConfig) => UserSkillConfig>(),
  deleteWritingSkill: vi.fn<(config: UserSkillConfig, skillId: string) => UserSkillConfig>(),
  loadUserSkillConfig: vi.fn<(projectPath: string) => Promise<UserSkillConfig>>(),
  resolveEnabledWritingSkills: vi.fn<(config: UserSkillConfig) => UserSkill[]>(),
  saveUserSkillConfig: vi.fn<(projectPath: string, config: UserSkillConfig) => Promise<void>>(),
  setWritingSkillEnabled: vi.fn<
    (config: UserSkillConfig, skillId: string, enabled: boolean) => UserSkillConfig
  >(),
  updateWritingSkill: vi.fn<
    (
      config: UserSkillConfig,
      skillId: string,
      patch: Partial<Pick<UserSkill, "name" | "description" | "content">>,
    ) => UserSkillConfig
  >(),
  createWritingStylePreset: vi.fn<
    (projectPath: string, input: Record<string, unknown>) => Promise<WritingStylePreset>
  >(),
  deleteWritingStylePreset: vi.fn<
    (projectPath: string, styleId: string) => Promise<WritingStyleStore>
  >(),
  loadWritingStyleStore: vi.fn<(projectPath: string) => Promise<WritingStyleStore>>(),
  setEnabledWritingStyle: vi.fn<
    (projectPath: string, styleId: string | null) => Promise<WritingStyleStore>
  >(),
  updateWritingStylePreset: vi.fn<
    (
      projectPath: string,
      styleId: string,
      patch: Record<string, unknown>,
    ) => Promise<WritingStylePreset>
  >(),
  upsertWritingStylePreset: vi.fn<
    (projectPath: string, input: Record<string, unknown>) => Promise<WritingStylePreset>
  >(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: mocks.readFile,
}))

vi.mock("../memory/asset-library-store", () => ({
  loadAssetLibraryArtifact: mocks.loadAssetLibraryArtifact,
}))

vi.mock("../book-analysis/library-state", () => ({
  loadBookAnalysisLibraryState: mocks.loadBookAnalysisLibraryState,
}))

vi.mock("../book-analysis/style-extraction-engine", () => ({
  analyzeWritingStyle: mocks.analyzeWritingStyle,
}))

vi.mock("../chapter/chapter-title-generator", () => ({
  generateChapterTitle: mocks.generateChapterTitle,
}))

vi.mock("../chapter/chapter-utils", () => ({
  findChapterFileByNumber: mocks.findChapterFileByNumber,
}))

vi.mock("../character/dismantling", () => ({
  loadDismantlingLibrary: mocks.loadDismantlingLibrary,
  saveDismantlingLibrary: mocks.saveDismantlingLibrary,
  splitDismantlingTextIntoChapters: mocks.splitDismantlingTextIntoChapters,
}))

vi.mock("../chapter/draft-manager", () => ({
  listChapterDrafts: mocks.listChapterDrafts,
}))

vi.mock("../export-kit/export", () => ({
  inspectExportableChapters: mocks.inspectExportableChapters,
}))

vi.mock("../host-port", () => ({
  getOptionalWikiState: mocks.getOptionalWikiState,
  getWikiStorePort: mocks.getWikiStorePort,
}))

vi.mock("../novel-config-persist", () => ({
  persistNovelConfigPatch: mocks.persistNovelConfigPatch,
}))

vi.mock("../skills/user-skill-store", () => ({
  createBlankWritingSkill: mocks.createBlankWritingSkill,
  deleteWritingSkill: mocks.deleteWritingSkill,
  loadUserSkillConfig: mocks.loadUserSkillConfig,
  resolveEnabledWritingSkills: mocks.resolveEnabledWritingSkills,
  saveUserSkillConfig: mocks.saveUserSkillConfig,
  setWritingSkillEnabled: mocks.setWritingSkillEnabled,
  updateWritingSkill: mocks.updateWritingSkill,
}))

vi.mock("../skills/writing-style-store", () => ({
  createWritingStylePreset: mocks.createWritingStylePreset,
  deleteWritingStylePreset: mocks.deleteWritingStylePreset,
  inspectWritingStyleCorruption: vi.fn(async () => ({
    exists: false,
    corrupted: false,
    parseError: null,
    corruptedSampleCount: 0,
    affectedPresets: [],
  })),
  loadWritingStyleStore: mocks.loadWritingStyleStore,
  setEnabledWritingStyle: mocks.setEnabledWritingStyle,
  updateWritingStylePreset: mocks.updateWritingStylePreset,
  upsertWritingStylePreset: mocks.upsertWritingStylePreset,
}))

const PROJECT_PATH = "/books/creative-demo"

const TEST_LLM: LlmConfig = {
  provider: "openai",
  model: "gpt-test",
  apiKey: "sk-test-key",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

function makeStyleProfile(overrides: Partial<BookStyleProfile> = {}): BookStyleProfile {
  return {
    constitution: "冷硬短句，善用动作与细节推进节奏。",
    ...({ sentenceRhythm: "短句为主" } as object),
    dialogueStyle: "直截了当",
    narrativeVoice: "第三人称有限视角",
    ...({ imageryPalette: "冷色调" } as object),
    ...({ pacingTraits: "紧凑" } as object),
    lexiconTendencies: "克制",
    forbiddenPatterns: "禁用感叹号堆叠",
    sampledChapterIds: ["ch-1"],
    samples: ["雨点打在铁窗上。"],
    generatedAt: 1700000000000,
    ...overrides,
  } as unknown as BookStyleProfile
}

function makeStylePreset(overrides: Partial<WritingStylePreset> = {}): WritingStylePreset {
  return {
    id: "style-1",
    name: "冷硬推理风",
    sourceBook: "demo-book",
    profile: makeStyleProfile(),
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    ...overrides,
  }
}

function makeSkill(overrides: Partial<UserSkill> = {}): UserSkill {
  return {
    id: "skill-1",
    name: "悬疑开篇钩子",
    description: "前三百字抛出核心异常",
    content: "开篇即给出反常细节。",
    source: "uploaded",
    stages: ["writing" as never],
    priority: 10,
    ...({ mode: "prompt" } as object),
    kind: "writing" as never,
    ...overrides,
  } as unknown as UserSkill
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getOptionalWikiState.mockReturnValue(null)
  mocks.getWikiStorePort.mockImplementation(() => {
    throw new Error("host-port not initialized")
  })
  mocks.loadBookAnalysisLibraryState.mockResolvedValue({
    books: [],
    enabledStyle: null,
    bindings: [],
  })
  mocks.loadDismantlingLibrary.mockResolvedValue({ version: 1, projects: [] })
  mocks.saveDismantlingLibrary.mockResolvedValue(undefined)
  mocks.loadAssetLibraryArtifact.mockResolvedValue(null)
  mocks.listChapterDrafts.mockResolvedValue([])
  mocks.inspectExportableChapters.mockResolvedValue({
    finalCount: 0,
    draftCount: 0,
    totalWords: 0,
    finalChapters: [],
  } as unknown as ExportableChaptersInspection)
  mocks.loadWritingStyleStore.mockResolvedValue({
    version: 1,
    enabledStyleId: null,
    styles: [],
  })
  mocks.loadUserSkillConfig.mockResolvedValue({
    version: 1,
    selectedSkillId: null,
    disabledSkillIds: [],
    skills: [],
    categories: [],
  })
  mocks.resolveEnabledWritingSkills.mockImplementation((cfg) => {
    const disabled = new Set(cfg.disabledSkillIds)
    return cfg.skills.filter((s) => !disabled.has(s.id))
  })
  mocks.saveUserSkillConfig.mockResolvedValue(undefined)
})

afterEach(() => {
  resetStewardJobs()
})

describe("main-control-steward-creative 权限矩阵、预览与入口校验", () => {
  it("standard 与 high_autonomy 权限矩阵覆盖全部 19 个 action 与市场雷达红线", () => {
    // 缺省 options 时自动回退 standard 模式
    const stdTool = createResearchCreativeStudioTool(PROJECT_PATH)
    const autoTool = createResearchCreativeStudioTool(PROJECT_PATH, {
      autonomyMode: "high_autonomy",
    })

    expect(stdTool.name).toBe("research_creative_studio")
    expect(stdTool.category).toBe("action")
    expect(stdTool.permission).toBe("confirm")
    expect(stdTool.parameters.action?.enum).toEqual(
      Object.keys(RESEARCH_CREATIVE_STUDIO_ACTION_TIERS),
    )

    for (const [action, tier] of Object.entries(RESEARCH_CREATIVE_STUDIO_ACTION_TIERS)) {
      const expectedStd = tier === "read" ? "auto" : "confirm"
      const expectedAuto = tier === "hard_confirm" ? "confirm" : "auto"
      expect(stdTool.resolvePermission?.({ action }), `standard:${action}`).toBe(expectedStd)
      expect(autoTool.resolvePermission?.({ action }), `high_autonomy:${action}`).toBe(expectedAuto)
    }

    // 未知/空 action fail-closed
    expect(stdTool.resolvePermission?.({})).toBe("confirm")
    expect(autoTool.resolvePermission?.({})).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "unknown_action" })).toBe("confirm")
  })

  it("generatePreview 覆盖全部 target 回退链、非字符串 action 与 auto/confirm 文案", async () => {
    const autoTool = createResearchCreativeStudioTool(PROJECT_PATH, {
      autonomyMode: "high_autonomy",
    })

    expect(
      await autoTool.generatePreview?.({ action: "inspect_book_analysis", bookId: "b-1" }),
    ).toBe("【创意调研总管 · 自动执行】research_creative_studio.inspect_book_analysis (b-1)")

    expect(
      await autoTool.generatePreview?.({ action: "delete_user_skill", skillId: "sk-1" }),
    ).toBe("【创意调研总管 · 需确认】research_creative_studio.delete_user_skill (sk-1)")

    expect(
      await autoTool.generatePreview?.({ action: "delete_style_preset", stylePresetId: "st-1" }),
    ).toContain("(st-1)")

    expect(
      await autoTool.generatePreview?.({ action: "upsert_user_skill", title: "新技能" }),
    ).toContain("(新技能)")

    expect(await autoTool.generatePreview?.({ action: "list_book_analyses" })).toBe(
      "【创意调研总管 · 自动执行】research_creative_studio.list_book_analyses",
    )

    expect(await autoTool.generatePreview?.({ action: 404 })).toBe(
      "【创意调研总管 · 需确认】research_creative_studio.unknown",
    )
  })

  it("缺失 projectPath、不支持的 action 与底层异常捕获", async () => {
    const emptyPathTool = createResearchCreativeStudioTool("   ")
    expect(await emptyPathTool.execute({ action: "list_book_analyses" })).toBe(
      "错误：缺少项目路径（projectPath）。",
    )

    const tool = createResearchCreativeStudioTool(PROJECT_PATH)
    expect(await tool.execute({ action: "unsupported_op" })).toBe(
      "错误：research_creative_studio 不支持的 action「unsupported_op」。",
    )
    expect(await tool.execute({})).toBe("错误：research_creative_studio 不支持的 action「(空)」。")

    mocks.loadUserSkillConfig.mockRejectedValueOnce(new Error("disk offline"))
    expect(await tool.execute({ action: "list_user_skills" })).toBe(
      "错误：research_creative_studio(list_user_skills) 执行失败 - disk offline",
    )
  })
})

describe("main-control-steward-creative 拆文库（bookAnalysis）", () => {
  it("list_book_analyses 正常聚合与双库失败兜底", async () => {
    const book1 = {
      id: "book-1",
      path: `${PROJECT_PATH}/book-analysis/book-1`,
      metadata: { title: "长安诡事", author: "作者甲", totalChapters: 20, updatedAt: 100 },
      recognizedCharacters: [],
      characters: [{ id: "c1", name: "林远" }],
      skills: [],
      styleProfile: makeStyleProfile(),
      styleStatus: "available",
      boundAurasCount: 1,
      addedAuraCharacterIds: [],
    } as unknown as BookAnalysisLibraryBook
    const book2 = {
      id: "book-2",
      path: `${PROJECT_PATH}/book-analysis/book-2`,
      metadata: { title: "匿名卷", totalChapters: 5, updatedAt: 200 },
      recognizedCharacters: [],
      characters: [],
      skills: [],
      styleStatus: "missing",
      boundAurasCount: 0,
      addedAuraCharacterIds: [],
    } as unknown as BookAnalysisLibraryBook

    mocks.loadBookAnalysisLibraryState.mockResolvedValueOnce({
      books: [book1, book2],
      enabledStyle: null,
      bindings: [],
    })
    mocks.loadDismantlingLibrary.mockResolvedValueOnce({
      version: 1,
      projects: [
        {
          id: "dis-1",
          title: "切章作品",
          createdAt: 1,
          updatedAt: 2,
          chapters: [
            { id: "ch1", chapterNumber: 1, title: "第一章", content: "正文", status: "done" },
          ],
          analyses: [],
          structureMemory: [],
          useInChat: true,
        },
      ],
    })

    const tool = createResearchCreativeStudioTool(PROJECT_PATH)
    const okOut = JSON.parse(await tool.execute({ action: "list_book_analyses" })) as {
      ok: boolean
      analyzedBooks: Array<{ id: string; author: string | null; hasStyleProfile: boolean }>
      dismantlingProjects: Array<{ id: string; chapterCount: number }>
    }
    expect(okOut.ok).toBe(true)
    expect(okOut.analyzedBooks).toEqual([
      expect.objectContaining({ id: "book-1", author: "作者甲", hasStyleProfile: true }),
      expect.objectContaining({ id: "book-2", author: null, hasStyleProfile: false }),
    ])
    expect(okOut.dismantlingProjects[0]).toMatchObject({ id: "dis-1", chapterCount: 1 })

    // 双库均失败时经 stewardCatchFallback 降级为空列表
    mocks.loadBookAnalysisLibraryState.mockRejectedValueOnce(new Error("fail-a"))
    mocks.loadDismantlingLibrary.mockRejectedValueOnce(new Error("fail-b"))
    const degradedOut = JSON.parse(await tool.execute({ action: "list_book_analyses" })) as {
      ok: boolean
      analyzedBooks: unknown[]
      dismantlingProjects: unknown[]
    }
    expect(degradedOut).toEqual({
      ok: true,
      action: "list_book_analyses",
      analyzedBooks: [],
      dismantlingProjects: [],
    })
  })

  it("inspect_book_analysis 覆盖缺参、参考书命中、拆文切章命中与未命中", async () => {
    const tool = createResearchCreativeStudioTool(PROJECT_PATH)
    expect(await tool.execute({ action: "inspect_book_analysis" })).toBe(
      "错误：inspect_book_analysis 必须提供 bookId。",
    )

    const bookWithProfile = {
      id: "book-1",
      path: `${PROJECT_PATH}/book-analysis/book-1`,
      metadata: { title: "长安诡事", author: "作者甲", totalChapters: 12, updatedAt: 100 },
      recognizedCharacters: [],
      characters: [{ id: "c1", name: "林远" }],
      skills: [],
      styleProfile: makeStyleProfile(),
      styleStatus: "available",
      boundAurasCount: 2,
      addedAuraCharacterIds: [],
    } as unknown as BookAnalysisLibraryBook
    const bookMinimal = {
      id: "book-2",
      path: `${PROJECT_PATH}/book-analysis/book-2`,
      metadata: { title: "无名卷", totalChapters: 3, updatedAt: 200 },
      recognizedCharacters: [],
      characters: [],
      skills: [],
      styleStatus: "missing",
      boundAurasCount: 0,
      addedAuraCharacterIds: [],
    } as unknown as BookAnalysisLibraryBook

    mocks.loadBookAnalysisLibraryState.mockResolvedValue({
      books: [bookWithProfile, bookMinimal],
      enabledStyle: null,
      bindings: [{ characterName: "林远", auraId: "a1", auraName: "冷面谋士" }],
    })
    mocks.loadDismantlingLibrary.mockResolvedValue({
      version: 1,
      projects: [
        {
          id: "dis-1",
          title: "拆文切章A",
          createdAt: 1,
          updatedAt: 2,
          chapters: [
            { id: "c1", chapterNumber: 1, title: "序章", content: "12345", status: "pending" },
          ],
          analyses: [],
          structureMemory: ["线索一"],
          useInChat: false,
        },
      ],
    })

    const hitBook1 = JSON.parse(
      await tool.execute({ action: "inspect_book_analysis", bookId: "book-1" }),
    ) as { kind: string; book: { author: string | null; styleProfile: unknown; bindings: unknown[] } }
    expect(hitBook1.kind).toBe("book_analysis")
    expect(hitBook1.book.author).toBe("作者甲")
    expect(hitBook1.book.styleProfile).not.toBeNull()
    expect(hitBook1.book.bindings).toHaveLength(1)

    const hitBook2 = JSON.parse(
      await tool.execute({ action: "inspect_book_analysis", bookId: "book-2" }),
    ) as { kind: string; book: { author: string | null; styleProfile: unknown } }
    expect(hitBook2.book.author).toBeNull()
    expect(hitBook2.book.styleProfile).toBeNull()

    const hitDismantling = JSON.parse(
      await tool.execute({ action: "inspect_book_analysis", bookId: "dis-1" }),
    ) as { kind: string; project: { id: string; chapters: Array<{ length: number }> } }
    expect(hitDismantling.kind).toBe("dismantling")
    expect(hitDismantling.project.chapters[0]?.length).toBe(5)

    // 读取参考书库异常降级为 null 且切章库亦未命中
    mocks.loadBookAnalysisLibraryState.mockRejectedValueOnce(new Error("read failed"))
    expect(await tool.execute({ action: "inspect_book_analysis", bookId: "missing-book" })).toBe(
      "错误：未找到拆文作品 missing-book。",
    )
  })

  it("start_book_analysis_job：rawText 导入模式（空章节拦截、替换同 ID 与自动命名）", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createResearchCreativeStudioTool(PROJECT_PATH, { bumpDataVersion })

    mocks.splitDismantlingTextIntoChapters.mockReturnValueOnce([])
    expect(
      await tool.execute({ action: "start_book_analysis_job", rawText: "无有效章节文本" }),
    ).toBe("错误：未能从 rawText 解析出有效章节内容。")

    const chapters: DismantlingChapter[] = [
      { id: "ch-1", chapterNumber: 1, title: "第一章", content: "内容", status: "pending" },
    ]
    mocks.splitDismantlingTextIntoChapters.mockReturnValue(chapters)
    mocks.loadDismantlingLibrary.mockResolvedValueOnce({
      version: 1,
      projects: [
        {
          id: "dis-existing",
          title: "旧版本",
          createdAt: 1,
          updatedAt: 1,
          chapters: [],
          analyses: [],
          structureMemory: [],
          useInChat: false,
        },
        {
          id: "dis-other",
          title: "保留作品",
          createdAt: 1,
          updatedAt: 1,
          chapters: [],
          analyses: [],
          structureMemory: [],
          useInChat: false,
        },
      ],
    })

    const explicitImport = JSON.parse(
      await tool.execute({
        action: "start_book_analysis_job",
        bookId: "dis-existing",
        title: "重导拆文",
        rawText: "第一章 开始\n正文内容",
      }),
    ) as { ok: boolean; mode: string; projectId: string; title: string; chapterCount: number }
    expect(explicitImport).toEqual({
      ok: true,
      action: "start_book_analysis_job",
      mode: "dismantling_import",
      projectId: "dis-existing",
      title: "重导拆文",
      chapterCount: 1,
    })
    expect(mocks.saveDismantlingLibrary).toHaveBeenCalledWith(
      PROJECT_PATH,
      expect.objectContaining({
        version: 1,
        projects: [
          expect.objectContaining({ id: "dis-existing", title: "重导拆文" }),
          expect.objectContaining({ id: "dis-other" }),
        ],
      }),
    )

    // 省略 bookId 与 title 时生成默认 ID 与默认标题
    mocks.loadDismantlingLibrary.mockResolvedValueOnce({ version: 1, projects: [] })
    const autoImport = JSON.parse(
      await tool.execute({ action: "start_book_analysis_job", rawText: "第一章 自动" }),
    ) as { projectId: string; title: string }
    expect(autoImport.projectId).toMatch(/^dismantling-\d+$/)
    expect(autoImport.title).toBe("未命名拆文作品")
    expect(bumpDataVersion).toHaveBeenCalledTimes(2)
  })

  it("start_book_analysis_job：文风提取作业参数校验、路径穿越拦截、缺 llmConfig 与后台完成", async () => {
    const bumpDataVersion = vi.fn()
    const toolNoLlm = createResearchCreativeStudioTool(PROJECT_PATH, { bumpDataVersion })

    // 缺参
    expect(await toolNoLlm.execute({ action: "start_book_analysis_job" })).toBe(
      "错误：start_book_analysis_job 需提供 rawText（导入拆文）或已有 bookId（启动文风提取任务）。",
    )

    // 单层安全标识拦截（覆盖正则不匹配、"."、".."、含 ".."、超长）
    for (const unsafeId of ["../etc", "a/b", ".", "..", "a..b", "a".repeat(121)]) {
      expect(
        await toolNoLlm.execute({ action: "start_book_analysis_job", bookId: unsafeId }),
      ).toContain("安全拦截")
    }

    // 缺失 llmConfig
    expect(await toolNoLlm.execute({ action: "start_book_analysis_job", bookId: "book-1" })).toBe(
      "错误：未检测到可用模型配置（llmConfig），无法启动拆书文风分析任务。",
    )

    // 非法 projectPath 导致 analysisRoot 词法归一化为 null 时安全拦截
    const badPathTool = createResearchCreativeStudioTool("C:relative-drive", {
      llmConfig: TEST_LLM,
    })
    expect(
      await badPathTool.execute({ action: "start_book_analysis_job", bookId: "book-1" }),
    ).toBe("错误：安全拦截——拆书目标路径超出 book-analysis 目录边界。")

    // 经 wikiState 回退获取 llmConfig 并跑通后台任务（含 onProgress 与入库）
    mocks.getOptionalWikiState.mockReturnValue({ llmConfig: TEST_LLM })
    const extractedProfile = makeStyleProfile()
    mocks.analyzeWritingStyle.mockImplementation(async (_bookPath, _cfg, opts) => {
      opts?.onProgress?.("正在抽取样章句式")
      return extractedProfile
    })
    mocks.upsertWritingStylePreset.mockResolvedValue(
      makeStylePreset({ id: "preset-99", name: "长安文风 文风" }),
    )

    const started = JSON.parse(
      await toolNoLlm.execute({
        action: "start_book_analysis_job",
        bookId: "book-1",
        title: "长安文风",
      }),
    ) as { ok: boolean; started: boolean; job: { id: string } }
    expect(started.ok).toBe(true)
    expect(started.started).toBe(true)

    await vi.waitFor(() => {
      expect(getStewardJob(started.job.id)?.status).toBe("done")
    })
    const doneJob = getStewardJob(started.job.id)
    expect(mocks.analyzeWritingStyle).toHaveBeenCalledWith(
      `${PROJECT_PATH}/book-analysis/book-1`,
      TEST_LLM,
      expect.objectContaining({ onProgress: expect.any(Function) }),
    )
    expect(mocks.upsertWritingStylePreset).toHaveBeenCalledWith(PROJECT_PATH, {
      name: "长安文风 文风",
      sourceBook: "book-1",
      profile: extractedProfile,
    })
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(doneJob?.summary).toContain("长安文风 文风")
    expect(doneJob?.result).toEqual({
      bookId: "book-1",
      stylePresetId: "preset-99",
      stylePresetName: "长安文风 文风",
    })
  })
})

describe("main-control-steward-creative 标题工坊与创作中枢（titleStudio / creativeHub）", () => {
  it("generate_titles 覆盖章节回读、LLM 去重与钳制、种子资产提取及双空拦截", async () => {
    const toolNoLlm = createResearchCreativeStudioTool(PROJECT_PATH)

    // 无内容、无 llmConfig 且无标题种子 -> 返回错误
    expect(await toolNoLlm.execute({ action: "generate_titles" })).toBe(
      "错误：未提供可用于拟题的章节内容（或缺少 llmConfig），且资产库暂无标题种子。",
    )

    // 有 chapterNumber 但未找到章节文件，靠资产库种子成功返回
    mocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    mocks.loadAssetLibraryArtifact.mockResolvedValueOnce({
      entries: [
        { pattern: "  风暴前的寂静  ", examples: ["夜雨孤灯", "  ", 42, "第三条应截断"] },
        { pattern: "   ", examples: "not-array" },
      ],
    })
    const seedOnly = JSON.parse(
      await toolNoLlm.execute({ action: "generate_titles", chapterNumber: 3 }),
    ) as {
      ok: boolean
      chapterNumber: number
      generatedTitles: string[]
      assetSeedTitles: string[]
    }
    expect(seedOnly).toEqual({
      ok: true,
      action: "generate_titles",
      chapterNumber: 3,
      generatedTitles: [],
      assetSeedTitles: ["风暴前的寂静", "夜雨孤灯"],
    })

    // 通过 chapterNumber 读章节正文 + LLM 生成（count 钳制到 5、忽略重复与空字符串）+ 资产库失败兜底
    const tool = createResearchCreativeStudioTool(PROJECT_PATH, { llmConfig: TEST_LLM })
    mocks.findChapterFileByNumber.mockResolvedValueOnce(`${PROJECT_PATH}/wiki/chapters/ch2.md`)
    mocks.readFile.mockResolvedValueOnce("  雪夜钟声响起，真相浮出水面。  ")
    mocks.loadAssetLibraryArtifact.mockRejectedValueOnce(new Error("asset missing"))
    mocks.generateChapterTitle
      .mockResolvedValueOnce("雪夜钟声")
      .mockResolvedValueOnce("雪夜钟声")
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce("孤城真相")
      .mockResolvedValueOnce("暗潮将至")

    const generated = JSON.parse(
      await tool.execute({ action: "generate_titles", chapterNumber: 2, count: 99 }),
    ) as {
      ok: boolean
      chapterNumber: number
      generatedTitles: string[]
      assetSeedTitles: string[]
    }
    expect(mocks.generateChapterTitle).toHaveBeenCalledTimes(5)
    expect(generated).toEqual({
      ok: true,
      action: "generate_titles",
      chapterNumber: 2,
      generatedTitles: ["雪夜钟声", "孤城真相", "暗潮将至"],
      assetSeedTitles: [],
    })

    // 直接传入 content（不触发 findChapterFileByNumber），且 count=0 钳制为 1
    mocks.findChapterFileByNumber.mockClear()
    mocks.generateChapterTitle.mockClear()
    mocks.generateChapterTitle.mockResolvedValueOnce("直传正文标题")
    const directOut = JSON.parse(
      await tool.execute({
        action: "generate_titles",
        content: "  直接传入的一段精彩正文。  ",
        count: 0,
      }),
    ) as {
      ok: boolean
      chapterNumber: number
      generatedTitles: string[]
    }
    expect(mocks.findChapterFileByNumber).not.toHaveBeenCalled()
    expect(mocks.generateChapterTitle).toHaveBeenCalledTimes(1)
    expect(directOut).toMatchObject({
      ok: true,
      chapterNumber: 1,
      generatedTitles: ["直传正文标题"],
    })
  })

  it("inspect_creative_hub 覆盖完整聚合态、各项建议与全部子库故障兜底", async () => {
    const tool = createResearchCreativeStudioTool(PROJECT_PATH)

    // 1. 健康聚合态（有草稿、已启用文风、有正式章、有雷达/框架/拆书/技能）
    const activeStyle = makeStylePreset({ id: "s1", name: "冷硬派" })
    mocks.inspectExportableChapters.mockResolvedValueOnce({
      finalCount: 12,
      draftCount: 1,
      totalWords: 36000,
      finalChapters: [],
    } as unknown as ExportableChaptersInspection)
    mocks.listChapterDrafts.mockResolvedValueOnce([
      { id: "draft-1" } as unknown as ChapterDraft,
    ])
    mocks.loadWritingStyleStore.mockResolvedValueOnce({
      version: 1,
      enabledStyleId: "s1",
      styles: [activeStyle],
    })
    mocks.loadBookAnalysisLibraryState.mockResolvedValueOnce({
      books: [{ id: "b1" } as unknown as BookAnalysisLibraryBook],
      enabledStyle: null,
      bindings: [],
    })
    mocks.loadUserSkillConfig.mockResolvedValueOnce({
      version: 1,
      selectedSkillId: null,
      disabledSkillIds: [],
      skills: [makeSkill()],
      categories: [],
    })

    const healthy = JSON.parse(await tool.execute({ action: "inspect_creative_hub" })) as {
      ok: boolean
      chapterCount: number
      pendingDraftCount: number
      enabledStyleName: string | null
      simulationFrameworkCount: number
      analyzedBookCount: number
      enabledSkillCount: number
      recommendations: string[]
    }
    expect(healthy.ok).toBe(true)
    expect(healthy.chapterCount).toBe(12)
    expect(healthy.pendingDraftCount).toBe(1)
    expect(healthy.enabledStyleName).toBe("冷硬派")
    expect(healthy.simulationFrameworkCount).toBe(0)
    expect(healthy.analyzedBookCount).toBe(1)
    expect(healthy.enabledSkillCount).toBe(1)
    expect(healthy.recommendations).toHaveLength(1)
    expect(healthy.recommendations[0]).toContain("待核对草稿")

    // 2. 0 正式章 + 有文风预设未启用 + 其余子库异常降级
    mocks.inspectExportableChapters.mockRejectedValueOnce(new Error("err1"))
    mocks.listChapterDrafts.mockRejectedValueOnce(new Error("err2"))
    mocks.loadWritingStyleStore.mockResolvedValueOnce({
      version: 1,
      enabledStyleId: null,
      styles: [activeStyle],
    })
    mocks.loadBookAnalysisLibraryState.mockRejectedValueOnce(new Error("err6"))
    mocks.loadUserSkillConfig.mockRejectedValueOnce(new Error("err7"))

    const degraded = JSON.parse(await tool.execute({ action: "inspect_creative_hub" })) as {
      chapterCount: number
      enabledStyleName: string | null
      enabledSkillCount: number
      recommendations: string[]
    }
    expect(degraded.chapterCount).toBe(0)
    expect(degraded.enabledStyleName).toBeNull()
    expect(degraded.enabledSkillCount).toBe(0)
    expect(degraded.recommendations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("尚未启用"),
        expect.stringContaining("尚未生成正式章节"),
      ]),
    )

    // 3. loadWritingStyleStore 也失败时兜底空 styleStore
    mocks.loadWritingStyleStore.mockRejectedValueOnce(new Error("style err"))
    const styleFallback = JSON.parse(await tool.execute({ action: "inspect_creative_hub" })) as {
      stylePresetCount: number
    }
    expect(styleFallback.stylePresetCount).toBe(0)
  })
})

describe("main-control-steward-creative 文风学习与排版（styleEngine）", () => {
  it("inspect_style_engine 覆盖 options.novelConfig、wikiState 回退与空配置", async () => {
    const longConstitution = "宪".repeat(220)
    mocks.loadWritingStyleStore.mockResolvedValue({
      version: 1,
      enabledStyleId: "style-1",
      styles: [makeStylePreset({ profile: makeStyleProfile({ constitution: longConstitution }) })],
    })

    // 1. 使用 options.novelConfig
    const toolWithConfig = createResearchCreativeStudioTool(PROJECT_PATH, {
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        dialoguePunctuationStyle: "cn-curly",
        paragraphIndent: "fullwidth",
        quoteConvention: "corner",
      },
    })
    const res1 = JSON.parse(await toolWithConfig.execute({ action: "inspect_style_engine" })) as {
      enabledStyleId: string | null
      styles: Array<{ constitutionPreview: string; sampleCount: number }>
      typography: Record<string, string | null>
    }
    expect(res1.enabledStyleId).toBe("style-1")
    expect(res1.styles[0]?.constitutionPreview).toHaveLength(180)
    expect(res1.styles[0]?.sampleCount).toBe(1)
    expect(res1.typography).toEqual({
      dialoguePunctuationStyle: "cn-curly",
      paragraphIndent: "fullwidth",
      quoteConvention: "corner",
    })

    // 2. 无 options.novelConfig，回退 wikiState
    mocks.getOptionalWikiState.mockReturnValueOnce({
      novelConfig: { ...DEFAULT_NOVEL_CONFIG, paragraphIndent: "none" },
    })
    const toolDefault = createResearchCreativeStudioTool(PROJECT_PATH)
    const res2 = JSON.parse(await toolDefault.execute({ action: "inspect_style_engine" })) as {
      typography: { paragraphIndent: string | null }
    }
    expect(res2.typography.paragraphIndent).toBe("none")

    // 3. wikiState 为 null 时 typography 字段全为 null
    mocks.getOptionalWikiState.mockReturnValueOnce(null)
    const res3 = JSON.parse(await toolDefault.execute({ action: "inspect_style_engine" })) as {
      typography: Record<string, string | null>
    }
    expect(res3.typography).toEqual({
      dialoguePunctuationStyle: null,
      paragraphIndent: null,
      quoteConvention: null,
    })

    // 4. Issue #184 F-04: loadWritingStyleStore 异常时经 stewardCatchFallback 优雅降级，不阻断诊断输出
    mocks.loadWritingStyleStore.mockRejectedValueOnce(new Error("文风预设存储 JSON 损坏"))
    const degraded = JSON.parse(await toolDefault.execute({ action: "inspect_style_engine" })) as {
      ok: boolean
      enabledStyleId: string | null
      styles: unknown[]
      styleCorruption?: { corrupted: boolean }
      typography: Record<string, string | null>
    }
    expect(degraded.ok).toBe(true)
    expect(degraded.enabledStyleId).toBeNull()
    expect(degraded.styles).toEqual([])
    expect(degraded.styleCorruption).toBeDefined()
    expect(degraded.typography).toEqual({
      dialoguePunctuationStyle: null,
      paragraphIndent: null,
      quoteConvention: null,
    })
  })

  it("update_style_config 覆盖空参数错误、排版（字符串/布尔）、预设增改与启停", async () => {
    const bumpDataVersion = vi.fn()
    const customPersist = vi.fn(async (input: PersistNovelConfigPatchInput) => {
      input.apply(input.patch)
      return { next: { ...input.prev, ...input.patch } }
    })
    mocks.persistNovelConfigPatch.mockImplementation(async (input) => {
      input.apply(input.patch)
      return { next: { ...input.prev, ...input.patch } }
    })

    const toolCustom = createResearchCreativeStudioTool(PROJECT_PATH, {
      bumpDataVersion,
      novelConfig: DEFAULT_NOVEL_CONFIG,
      persistConfigPatch: customPersist,
    })

    // 空更新参数拦截
    expect(await toolCustom.execute({ action: "update_style_config" })).toBe(
      "错误：update_style_config 未收到任何可更新的排版参数或文风预设字段。",
    )

    // 1. 排版字符串 + 更新已有预设（全字段）+ 启用预设
    mocks.updateWritingStylePreset.mockResolvedValueOnce(makeStylePreset({ id: "style-1" }))
    mocks.setEnabledWritingStyle.mockResolvedValueOnce({
      version: 1,
      enabledStyleId: "style-1",
      styles: [],
    })
    const updatedAll = JSON.parse(
      await toolCustom.execute({
        action: "update_style_config",
        dialoguePunctuationStyle: "cn-curly",
        paragraphIndent: "2em",
        quoteConvention: "double",
        stylePresetId: "style-1",
        styleName: "新名",
        sourceBook: "原著",
        profilePatch: { constitution: "紧凑" },
        enableStyleId: "style-1",
      }),
    ) as { ok: boolean; changes: Record<string, unknown> }
    expect(updatedAll.ok).toBe(true)
    expect(customPersist).toHaveBeenCalledTimes(1)
    expect(mocks.updateWritingStylePreset).toHaveBeenCalledWith(PROJECT_PATH, "style-1", {
      name: "新名",
      sourceBook: "原著",
      profile: { constitution: "紧凑" },
    })
    expect(mocks.setEnabledWritingStyle).toHaveBeenCalledWith(PROJECT_PATH, "style-1")

    // 2. 更新已有预设（仅传 stylePresetId）+ 停用预设（空白 enableStyleId -> null）
    mocks.updateWritingStylePreset.mockResolvedValueOnce(makeStylePreset({ id: "style-1" }))
    mocks.setEnabledWritingStyle.mockResolvedValueOnce({
      version: 1,
      enabledStyleId: null,
      styles: [],
    })
    await toolCustom.execute({
      action: "update_style_config",
      stylePresetId: "style-1",
      enableStyleId: "   ",
    })
    expect(mocks.updateWritingStylePreset).toHaveBeenLastCalledWith(PROJECT_PATH, "style-1", {})
    expect(mocks.setEnabledWritingStyle).toHaveBeenLastCalledWith(PROJECT_PATH, null)

    // 3. 新建预设（全字段 + 最小字段）
    mocks.createWritingStylePreset.mockResolvedValue(makeStylePreset({ id: "style-new" }))
    await toolCustom.execute({
      action: "update_style_config",
      styleName: "古风雅致",
      sourceBook: "红楼",
      profilePatch: { dialogueStyle: "典雅" },
    })
    expect(mocks.createWritingStylePreset).toHaveBeenCalledWith(PROJECT_PATH, {
      name: "古风雅致",
      sourceBook: "红楼",
      profile: { dialogueStyle: "典雅" },
    })
    await toolCustom.execute({
      action: "update_style_config",
      styleName: "极简风",
    })
    expect(mocks.createWritingStylePreset).toHaveBeenLastCalledWith(PROJECT_PATH, {
      name: "极简风",
    })

    // 4. 布尔 paragraphIndent (true/false) + 默认 persistNovelConfigPatch（有/无 wikiState）
    const toolDefaultPersist = createResearchCreativeStudioTool(PROJECT_PATH, { bumpDataVersion })
    const setNovelConfig = vi.fn()
    mocks.getOptionalWikiState.mockReturnValueOnce({
      project: { id: "proj-1", name: "Demo", path: "/wiki/override-path", ...({ createdAt: "2026-01-01" } as object) },
      novelConfig: DEFAULT_NOVEL_CONFIG,
      setNovelConfig,
    })
    await toolDefaultPersist.execute({
      action: "update_style_config",
      paragraphIndent: true,
    })
    expect(mocks.persistNovelConfigPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: { paragraphIndent: "fullwidth" },
        projectId: "proj-1",
        projectPath: "/wiki/override-path",
      }),
    )
    expect(setNovelConfig).toHaveBeenCalledWith({ paragraphIndent: "fullwidth" })

    // wikiState=null 时使用 DEFAULT_NOVEL_CONFIG、projectPath 与默认空 apply
    mocks.getOptionalWikiState.mockReturnValueOnce(null)
    await toolDefaultPersist.execute({
      action: "update_style_config",
      paragraphIndent: false,
    })
    expect(mocks.persistNovelConfigPatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        patch: { paragraphIndent: "none" },
        prev: DEFAULT_NOVEL_CONFIG,
        projectId: undefined,
        projectPath: PROJECT_PATH,
      }),
    )
  })

  it("delete_style_preset 缺参拦截与正常删除", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createResearchCreativeStudioTool(PROJECT_PATH, { bumpDataVersion })

    expect(await tool.execute({ action: "delete_style_preset" })).toBe(
      "错误：delete_style_preset 必须提供 stylePresetId。",
    )

    mocks.deleteWritingStylePreset.mockResolvedValueOnce({
      version: 1,
      enabledStyleId: null,
      styles: [],
    })
    const parsed = JSON.parse(
      await tool.execute({ action: "delete_style_preset", stylePresetId: "style-1" }),
    ) as { ok: boolean; deletedStylePresetId: string; remainingCount: number }
    expect(mocks.deleteWritingStylePreset).toHaveBeenCalledWith(PROJECT_PATH, "style-1")
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(parsed).toMatchObject({
      ok: true,
      deletedStylePresetId: "style-1",
      remainingCount: 0,
    })
  })
})

describe("main-control-steward-creative 自定义写作技能库（userSkills）", () => {
  it("list_user_skills 返回启停状态与统计数", async () => {
    const sk1 = makeSkill({ id: "sk-1", name: "技能A" })
    const sk2 = makeSkill({ id: "sk-2", name: "技能B" })
    mocks.loadUserSkillConfig.mockResolvedValueOnce({
      version: 1,
      selectedSkillId: "sk-1",
      disabledSkillIds: ["sk-2"],
      skills: [sk1, sk2],
      categories: [],
    })

    const tool = createResearchCreativeStudioTool(PROJECT_PATH)
    const parsed = JSON.parse(await tool.execute({ action: "list_user_skills" })) as {
      ok: boolean
      total: number
      enabledCount: number
      skills: Array<{ id: string; enabled: boolean }>
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.total).toBe(2)
    expect(parsed.enabledCount).toBe(1)
    expect(parsed.skills).toEqual([
      expect.objectContaining({ id: "sk-1", enabled: true }),
      expect.objectContaining({ id: "sk-2", enabled: false }),
    ])
  })

  it("upsert_user_skill 覆盖新建（全参/极简/名称回退）与更新（改字段/仅改开关/无改动）", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createResearchCreativeStudioTool(PROJECT_PATH, { bumpDataVersion })

    const baseConfig: UserSkillConfig = {
      version: 1,
      selectedSkillId: null,
      disabledSkillIds: [],
      skills: [makeSkill({ id: "sk-existing" })],
      categories: [],
    }
    mocks.loadUserSkillConfig.mockResolvedValue(baseConfig)
    mocks.createBlankWritingSkill.mockImplementation((cfg) => {
      const created = makeSkill({ id: "sk-blank", name: "未命名技能" })
      return {
        ...cfg,
        selectedSkillId: created.id,
        skills: [created, ...cfg.skills],
      }
    })
    mocks.updateWritingSkill.mockImplementation((cfg, id, patch) => ({
      ...cfg,
      skills: cfg.skills.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    }))
    mocks.setWritingSkillEnabled.mockImplementation((cfg, id, enabled) => ({
      ...cfg,
      disabledSkillIds: enabled
        ? cfg.disabledSkillIds.filter((d) => d !== id)
        : [...cfg.disabledSkillIds, id],
    }))

    // 1. 新建（使用 title + description + content + enabled）
    const createdFull = JSON.parse(
      await tool.execute({
        action: "upsert_user_skill",
        title: "反转技法",
        description: "结尾反转",
        content: "铺垫误导信息",
        enabled: true,
      }),
    ) as { ok: boolean; skillId: string; total: number }
    expect(createdFull).toEqual({
      ok: true,
      action: "upsert_user_skill",
      skillId: "sk-blank",
      total: 2,
    })
    expect(mocks.updateWritingSkill).toHaveBeenCalledWith(expect.any(Object), "sk-blank", {
      name: "反转技法",
      description: "结尾反转",
      content: "铺垫误导信息",
    })
    expect(mocks.setWritingSkillEnabled).toHaveBeenCalledWith(expect.any(Object), "sk-blank", true)

    // 2. 新建极简（不传名称/描述/正文/enabled）
    mocks.setWritingSkillEnabled.mockClear()
    await tool.execute({ action: "upsert_user_skill" })
    expect(mocks.updateWritingSkill).toHaveBeenLastCalledWith(expect.any(Object), "sk-blank", {})
    expect(mocks.setWritingSkillEnabled).not.toHaveBeenCalled()

    // 3. 更新已有技能（styleName 回退 + description + content + enabled=false）
    await tool.execute({
      action: "upsert_user_skill",
      skillId: "sk-existing",
      styleName: "改名自styleName",
      description: "新描述",
      content: "新正文",
      enabled: false,
    })
    expect(mocks.updateWritingSkill).toHaveBeenLastCalledWith(baseConfig, "sk-existing", {
      name: "改名自styleName",
      description: "新描述",
      content: "新正文",
    })
    expect(mocks.setWritingSkillEnabled).toHaveBeenCalledWith(
      expect.any(Object),
      "sk-existing",
      false,
    )

    // 4. 更新已有技能（name 回退，仅传 name）
    await tool.execute({
      action: "upsert_user_skill",
      skillId: "sk-existing",
      name: "改名自name",
    })
    expect(mocks.updateWritingSkill).toHaveBeenLastCalledWith(baseConfig, "sk-existing", {
      name: "改名自name",
    })

    // 5. 更新已有技能（仅传 description，不传 name/content）
    await tool.execute({
      action: "upsert_user_skill",
      skillId: "sk-existing",
      description: "仅改描述",
    })
    expect(mocks.updateWritingSkill).toHaveBeenLastCalledWith(baseConfig, "sk-existing", {
      description: "仅改描述",
    })

    // 6. 仅切换 enabled（跳过 updateWritingSkill）
    mocks.updateWritingSkill.mockClear()
    await tool.execute({
      action: "upsert_user_skill",
      skillId: "sk-existing",
      enabled: true,
    })
    expect(mocks.updateWritingSkill).not.toHaveBeenCalled()
    expect(mocks.setWritingSkillEnabled).toHaveBeenLastCalledWith(baseConfig, "sk-existing", true)

    expect(bumpDataVersion).toHaveBeenCalledTimes(6)
  })

  it("#186 P1-5: upsert_user_skill 新建空白技能按 selectedSkillId/首项定位，绝不覆写末尾已有技能", async () => {
    const tool = createResearchCreativeStudioTool(PROJECT_PATH)
    const firstExisting = makeSkill({
      id: "sk-first",
      name: "既有技能一",
      description: "原始描述一",
      content: "原始内容一",
    })
    const lastExisting = makeSkill({
      id: "sk-last",
      name: "作者核心文风技能",
      description: "珍贵原始描述",
      content: "珍贵原始内容，绝不可被覆盖",
    })
    const currentConfig: UserSkillConfig = {
      version: 1,
      selectedSkillId: "sk-first",
      disabledSkillIds: [],
      skills: [firstExisting, lastExisting],
      categories: [],
    }
    mocks.loadUserSkillConfig.mockResolvedValueOnce(currentConfig)
    mocks.createBlankWritingSkill.mockImplementationOnce((cfg) => {
      const created = makeSkill({ id: "skill:1700000099999", name: "新建写作技能", description: "", content: "" })
      return {
        ...cfg,
        selectedSkillId: created.id,
        skills: [created, ...cfg.skills],
      }
    })
    mocks.updateWritingSkill.mockImplementationOnce((cfg, id, patch) => ({
      ...cfg,
      skills: cfg.skills.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    }))

    const parsed = JSON.parse(
      await tool.execute({
        action: "upsert_user_skill",
        title: "全新悬疑钩子技能",
        description: "章节结尾留悬念",
        content: "每章末段保留未解线索",
      }),
    ) as { ok: boolean; skillId: string; total: number }

    expect(parsed).toEqual({
      ok: true,
      action: "upsert_user_skill",
      skillId: "skill:1700000099999",
      total: 3,
    })
    const saveCalls = mocks.saveUserSkillConfig.mock.calls
    const savedConfig = saveCalls[saveCalls.length - 1]?.[1] as UserSkillConfig
    expect(savedConfig.skills.find((s) => s.id === "skill:1700000099999")).toMatchObject({
      name: "全新悬疑钩子技能",
      description: "章节结尾留悬念",
      content: "每章末段保留未解线索",
    })
    expect(savedConfig.skills.find((s) => s.id === "sk-first")).toEqual(firstExisting)
    expect(savedConfig.skills.find((s) => s.id === "sk-last")).toEqual(lastExisting)
  })

  it("delete_user_skill 缺参拦截与正常删除", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createResearchCreativeStudioTool(PROJECT_PATH, { bumpDataVersion })

    expect(await tool.execute({ action: "delete_user_skill" })).toBe(
      "错误：delete_user_skill 必须提供 skillId。",
    )

    const currentConfig: UserSkillConfig = {
      version: 1,
      selectedSkillId: null,
      disabledSkillIds: [],
      skills: [makeSkill({ id: "sk-1" }), makeSkill({ id: "sk-2" })],
      categories: [],
    }
    mocks.loadUserSkillConfig.mockResolvedValueOnce(currentConfig)
    mocks.deleteWritingSkill.mockReturnValueOnce({
      ...currentConfig,
      skills: [makeSkill({ id: "sk-2" })],
    })

    const parsed = JSON.parse(
      await tool.execute({ action: "delete_user_skill", skillId: "sk-1" }),
    ) as { ok: boolean; deletedSkillId: string; remainingCount: number }
    expect(mocks.saveUserSkillConfig).toHaveBeenCalledTimes(1)
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(parsed).toEqual({
      ok: true,
      action: "delete_user_skill",
      deletedSkillId: "sk-1",
      remainingCount: 1,
    })
  })
})
