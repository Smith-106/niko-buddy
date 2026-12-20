import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ContextPack } from "@/lib/novel/context"
import type { DirectorSnapshot } from "@/lib/novel/planning/director-orchestrator"
import { BUILT_IN_DE_AI_SKILLS } from "@/lib/novel/de-ai"
import {
  getWikiStorePort,
  registerNovelHostPorts,
  resetNovelHostPortsForTest,
  type NovelWikiStatePort,
} from "@/lib/novel/host-port"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string, options?: { exactUtf8?: boolean }) => Promise<string>>(),
}))

const searchMocks = vi.hoisted(() => ({
  searchWiki: vi.fn(),
}))

const contextMocks = vi.hoisted(() => ({
  buildContextPack: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => fsMocks.readFile(...args),
  }
})

vi.mock("@/lib/search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/search")>()
  return {
    ...actual,
    searchWiki: (...args: Parameters<typeof actual.searchWiki>) => searchMocks.searchWiki(...args),
  }
})

vi.mock("@/lib/novel/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/context")>()
  return {
    ...actual,
    buildContextPack: (...args: Parameters<typeof actual.buildContextPack>) =>
      contextMocks.buildContextPack(...args),
  }
})

import {
  assertObjectParams as assertAtomicObjectParams,
  assertProjectPath as assertAtomicProjectPath,
  readOptionalBoolean,
  readOptionalIntInRange,
  readOptionalNonEmptyString,
  validateSafeOutlineFilename,
} from "./atomic-read-tools-shared"
import { runChapterSearch } from "./atomic-read-tools-search"
import {
  buildPackMetadata,
  cloneSnapshotValue,
  defaultInspectionRuntimeDeps,
  projectEffectiveConfig,
  type ContextRuntimeConfig,
} from "./context-inspection-projection"
import { collectRulesSnapshotReadOnly, parseRulesSections } from "./state-bridge-rules"
import {
  assertObjectParams as assertWorkflowObjectParams,
  assertProjectPath as assertWorkflowProjectPath,
  readOptionalBoolParam,
  readOptionalIntParam,
  readOptionalNonEmptyTextParam,
  resolveChapterFileNumber,
} from "./workflow-draft-shared"
import { runWorkflowNext } from "./workflow-next-tool"

function makeRuntimeConfig(overrides?: Partial<ContextRuntimeConfig>): ContextRuntimeConfig {
  const baseState = getWikiStorePort().getState()
  return {
    novelMode: true,
    novelConfig: {
      ...DEFAULT_NOVEL_CONFIG,
      ...baseState.novelConfig,
    },
    llmConfig: {
      ...baseState.llmConfig,
      provider: "openai",
      model: "gpt-test",
      maxContextSize: 128000,
    },
    embeddingConfig: {
      ...baseState.embeddingConfig,
      enabled: true,
      model: "embed-test",
    },
    rerankConfig: {
      ...baseState.rerankConfig,
      enabled: false,
      useMainLlm: false,
      provider: "openai",
      model: "rerank-test",
      maxCandidates: 10,
    },
    revisionFeedbackWindowConfig: {
      ...baseState.revisionFeedbackWindowConfig,
    },
    ...overrides,
  }
}

describe("coverage-ratchet: mcp/state-bridge-rules", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
  })

  it("parseRulesSections 去重重复 section", () => {
    expect(parseRulesSections(["antiAi", "antiAi", "planning"])).toEqual(["antiAi", "planning"])
  })

  it("覆盖未注册宿主端口、空 wikiStore、未知体裁、空 typography、缺失预设、全禁用 deAi 与畸形规划 JSON", async () => {
    // 1. 宿主端口未注册：触发 isNovelHostPortsRegistered() === false 与默认 fallback 分支
    resetNovelHostPortsForTest()
    const missingFile = async () => {
      throw new Error("ENOENT")
    }
    const unregisteredSnap = await collectRulesSnapshotReadOnly("/proj", ["planning"], missingFile)
    expect((unregisteredSnap.planning as { novelMode: boolean }).novelMode).toBe(false)

    // 2. 已注册但无 wikiStore：触发 wikiStore?.getState() 为 undefined
    registerNovelHostPorts({})
    const emptyPortSnap = await collectRulesSnapshotReadOnly("/proj", ["planning"], missingFile)
    expect((emptyPortSnap.planning as { novelMode: boolean }).novelMode).toBe(false)

    // 3. 自定义 wikiStore：非标量 novelConfig 字段、未知 genre、缺失 typography、缺失 chapterTargetChars
    const partialNovelConfig = {
      ...DEFAULT_NOVEL_CONFIG,
      genre: "experimental-unknown-genre",
      chapterTargetChars: undefined as unknown as number,
      dialoguePunctuationStyle: undefined as unknown as "cn" | "en",
      paragraphIndent: undefined as unknown as boolean,
      quoteConvention: undefined as unknown as "double" | "corner",
      // 非标量项（对象），触发 projectPublicNovelConfig 类型过滤分支
      reviewModel: { nested: true } as unknown as string,
    }
    const fakeState = {
      novelMode: true,
      novelConfig: partialNovelConfig,
    } as unknown as NovelWikiStatePort

    registerNovelHostPorts({
      wikiStore: {
        getState: () => fakeState,
        setState: vi.fn(),
      },
    })

    const allDisabledDeAi = JSON.stringify({
      version: 1,
      disabledSkillIds: BUILT_IN_DE_AI_SKILLS.map((s) => s.id),
      customSkills: [],
    })

    const files: Record<string, string> = {
      "/proj/.niko-buddy/writing-style.json": JSON.stringify({
        enabledStyleId: "non-existent-style",
        styles: [{ id: "other-style", name: "其他", prompt: "x" }],
      }),
      "/proj/.niko-buddy/de-ai-skills.json": allDisabledDeAi,
      "/proj/.novel/story-compass.json": "null",
      "/proj/.novel/foreshadowing-tracker.json": JSON.stringify({ notItems: true }),
    }

    const snap1 = await collectRulesSnapshotReadOnly(
      "/proj",
      ["writingStyle", "antiAi", "planning"],
      async (p) => {
        if (p in files) return files[p]!
        throw new Error(`ENOENT: ${p}`)
      },
      { compact: false },
    )

    const ws = snap1.writingStyle as {
      genreBaseline: unknown
      enabledPreset: unknown
      typography: Record<string, unknown>
    }
    expect(ws.genreBaseline).toBeNull()
    expect(ws.enabledPreset).toBeNull()
    expect(ws.typography).toEqual({
      dialoguePunctuationStyle: null,
      paragraphIndent: null,
      quoteConvention: null,
    })
    expect((snap1.antiAi as { effectiveSkill: unknown }).effectiveSkill).toBeNull()
    expect((snap1.planning as { activeForeshadowings: unknown[] }).activeForeshadowings).toEqual([])

    // 4. foreshadowing-tracker.json 有 items 但 lastUpdated 非字符串
    files["/proj/.novel/foreshadowing-tracker.json"] = JSON.stringify({
      items: [],
      lastUpdated: 12345,
    })
    const snap2 = await collectRulesSnapshotReadOnly("/proj", ["planning"], async (p) => {
      if (p in files) return files[p]!
      throw new Error(`ENOENT: ${p}`)
    })
    expect((snap2.planning as { activeForeshadowings: unknown[] }).activeForeshadowings).toEqual([])
  })
})

describe("coverage-ratchet: mcp/context-inspection-projection", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
    contextMocks.buildContextPack.mockReset()
  })

  it("覆盖 defaultInspectionRuntimeDeps 三个默认桥接函数与 cloneSnapshotValue JSON 回退", async () => {
    fsMocks.readFile.mockResolvedValueOnce("hello-file")
    await expect(defaultInspectionRuntimeDeps.readFileText("/p/file.md")).resolves.toBe("hello-file")

    const fakePack = { outline: "o" } as unknown as ContextPack
    contextMocks.buildContextPack.mockResolvedValueOnce(fakePack)
    await expect(
      defaultInspectionRuntimeDeps.buildContextPack("/p", "write", 1, {}),
    ).resolves.toBe(fakePack)

    fsMocks.readFile.mockRejectedValue(new Error("ENOENT"))
    const gold = await defaultInspectionRuntimeDeps.loadGoldMaterials("/p")
    expect(gold.anchors).toEqual([])

    // structuredClone 遇到函数抛出 DataCloneError，回退到 JSON.parse(JSON.stringify(...))
    const uncloneable = { a: 1, dropMe: () => "x" } as unknown as { a: number }
    expect(cloneSnapshotValue(uncloneable)).toEqual({ a: 1 })
  })

  it("覆盖 projectEffectiveConfig 与 buildPackMetadata 的边界可选分支", async () => {
    const base = makeRuntimeConfig()
    const projected = await projectEffectiveConfig({
      ...base,
      embeddingConfig: {
        ...base.embeddingConfig,
        outputDimensionality: 1024,
        maxChunkChars: 1200,
        overlapChunkChars: 200,
      },
      rerankConfig: {
        ...base.rerankConfig,
        recipe: undefined,
        apiMode: undefined,
      },
      novelConfig: {
        ...base.novelConfig,
        consensusReviewModels: undefined as unknown as ContextRuntimeConfig["novelConfig"]["consensusReviewModels"],
        taskSkillNames: undefined as unknown as ContextRuntimeConfig["novelConfig"]["taskSkillNames"],
        consensusWritingModels: undefined as unknown as ContextRuntimeConfig["novelConfig"]["consensusWritingModels"],
      },
    })
    const emb = projected.embedding as Record<string, unknown>
    expect(emb.outputDimensionality).toBe(1024)
    expect(emb.maxChunkChars).toBe(1200)
    expect(emb.overlapChunkChars).toBe(200)
    expect((projected.consensus as { writingGroupSize: number }).writingGroupSize).toBe(0)

    // 非数组 consensusReviewModels 条目分支
    const projected2 = await projectEffectiveConfig({
      ...base,
      novelConfig: {
        ...base.novelConfig,
        consensusReviewModels: {
          pacing: "not-array" as unknown as string[],
        } as ContextRuntimeConfig["novelConfig"]["consensusReviewModels"],
      },
    })
    expect(
      (projected2.consensus as { reviewModelGroupSizes: Record<string, number> })
        .reviewModelGroupSizes.pacing,
    ).toBe(0)

    const emptyPack = {
      outline: undefined,
      previousChapterEnding: undefined,
      characterStates: undefined,
    } as unknown as ContextPack
    const meta = await buildPackMetadata(emptyPack, {
      maxContextSize: 0,
      contextTokenBudget: 0,
      chapterNumber: 0,
    })
    expect(meta.shape.outlineChars).toBe(0)
    expect(meta.shape.previousEndingChars).toBe(0)
    expect(meta.shape.characterStateChars).toBe(0)
    expect(meta.contextBudget.maxContextSize).toBeUndefined()
    expect(meta.contextBudget.contextTokenBudget).toBeUndefined()
    expect(meta.contextBudget.chapterNumber).toBeUndefined()
  })
})

describe("coverage-ratchet: mcp/atomic-read-tools-shared & workflow-draft-shared", () => {
  it("覆盖 atomic-read-tools-shared 所有异常参数守卫", () => {
    expect(() => assertAtomicProjectPath("", "t")).toThrow("需要已打开的项目")
    expect(() => assertAtomicProjectPath("///", "t")).toThrow("需要已打开的项目")
    expect(() =>
      assertAtomicObjectParams(null as unknown as Record<string, unknown>, new Set(), "t"),
    ).toThrow("params 必须是对象")
    expect(() =>
      assertAtomicObjectParams([] as unknown as Record<string, unknown>, new Set(), "t"),
    ).toThrow("params 必须是对象")
    expect(() => readOptionalBoolean({ flag: "true" }, "flag", "t")).toThrow("必须是 boolean")
    expect(() => readOptionalIntInRange({ n: 0 }, "n", 1, 10, "t")).toThrow("必须是 1..10 的整数")
    expect(() => readOptionalIntInRange({ n: 1.5 }, "n", 1, 10, "t")).toThrow("必须是 1..10 的整数")
    expect(() => readOptionalIntInRange({ n: 11 }, "n", 1, 10, "t")).toThrow("必须是 1..10 的整数")
    expect(() => readOptionalNonEmptyString({ s: "abcdef" }, "s", "t", 3)).toThrow("超过 3 字符上限")
    expect(() => validateSafeOutlineFilename("", "t")).toThrow("必须是非空字符串")
    expect(() => validateSafeOutlineFilename(123, "t")).toThrow("必须是非空字符串")
    expect(() => validateSafeOutlineFilename(" outline.md ", "t")).toThrow("不允许包含首尾空白字符")
  })

  it("覆盖 workflow-draft-shared 所有参数校验与章号兜底解析分支", () => {
    expect(() => assertWorkflowProjectPath("", "t")).toThrow("需要已打开的项目")
    expect(() =>
      assertWorkflowObjectParams(null as unknown as Record<string, unknown>, new Set(), "t"),
    ).toThrow("params 必须是对象")
    expect(() =>
      assertWorkflowObjectParams([] as unknown as Record<string, unknown>, new Set(), "t"),
    ).toThrow("params 必须是对象")

    // resolveChapterFileNumber 数字正则兜底分支
    expect(resolveChapterFileNumber("custom_007_note.md")).toBe(7)
    expect(resolveChapterFileNumber("custom_0_note.md")).toBeUndefined()
    expect(resolveChapterFileNumber("custom_99999999999999999999_note.md")).toBeUndefined()
    expect(resolveChapterFileNumber("plain-note.md")).toBeUndefined()

    expect(() => readOptionalIntParam({ n: 0 }, "n", 1, 5, "t")).toThrow("1..=5")
    expect(() => readOptionalIntParam({ n: 2.5 }, "n", 1, 5, "t")).toThrow("1..=5")
    expect(() => readOptionalIntParam({ n: "2" }, "n", 1, 5, "t")).toThrow("1..=5")
    expect(() => readOptionalBoolParam({ b: "yes" }, "b", "t")).toThrow("必须是 boolean")
    expect(() => readOptionalNonEmptyTextParam({ s: 123 }, "s", 10, true, "t")).toThrow("必须是字符串")
    expect(() => readOptionalNonEmptyTextParam({ s: "12345678901" }, "s", 10, false, "t")).toThrow(
      "不能包含 NUL 字节",
    )
    expect(() => readOptionalNonEmptyTextParam({ s: "a\0b" }, "s", 10, false, "t")).toThrow(
      "不能包含 NUL 字节",
    )
    expect(() => readOptionalNonEmptyTextParam({ s: "line1\nline2" }, "s", 20, true, "t")).toThrow(
      "不能包含控制字符",
    )
    expect(() => readOptionalNonEmptyTextParam({ s: "   " }, "s", 20, false, "t")).toThrow(
      "不能为空白字符串",
    )
  })
})

describe("coverage-ratchet: mcp/workflow-next-tool", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
  })

  it("覆盖 loadDirectorPresenceAndIdeaSingleRead 的全部读盘与解析分支及自定义 loader 回退", async () => {
    const baseDeps = {
      loadStatus: async () => null,
      listChapters: async () => [],
      listDrafts: async () => [],
      loadWorldBlueprint: async () => null,
      loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
      collectProjectSnapshot: vi.fn(
        async (_pp: string, _ideaInput: { title: string; genre: string; coreConflict: string }) =>
          null as unknown as DirectorSnapshot,
      ),
    }

    // 1. ENOENT（isFileNotFoundError 命中 code: ENOENT）
    const enoentErr = Object.assign(new Error("missing file"), { code: "ENOENT" })
    fsMocks.readFile.mockRejectedValueOnce(enoentErr)
    await runWorkflowNext("/proj", {}, baseDeps)

    // 2. 消息匹配 ENOENT 但无 code 字段（走正则兜底）
    fsMocks.readFile.mockRejectedValueOnce(new Error("os error 2: not found"))
    await runWorkflowNext("/proj", {}, baseDeps)

    // 3. 非缺失文件错误（EACCES -> 打 warn）
    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await runWorkflowNext("/proj", {}, baseDeps)

    // 4. 完整合法 ideaInput（title/genre/coreConflict 均为字符串）
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        ideaInput: { title: "剑来", genre: "仙侠", coreConflict: "逆天改命" },
      }),
    )
    await runWorkflowNext("/proj", {}, baseDeps)
    expect(baseDeps.collectProjectSnapshot).toHaveBeenLastCalledWith("/proj", {
      title: "剑来",
      genre: "仙侠",
      coreConflict: "逆天改命",
    })

    // 5. ideaInput 字段非字符串（回退空串）
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        ideaInput: { title: 1, genre: null, coreConflict: [] },
      }),
    )
    await runWorkflowNext("/proj", {}, baseDeps)
    expect(baseDeps.collectProjectSnapshot).toHaveBeenLastCalledWith("/proj", {
      title: "",
      genre: "",
      coreConflict: "",
    })

    // 6. 顶层对象无 ideaInput / ideaInput 为数组
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify({ state: {} }))
    await runWorkflowNext("/proj", {}, baseDeps)
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify({ ideaInput: ["bad"] }))
    await runWorkflowNext("/proj", {}, baseDeps)

    // 7. 顶层非对象（null / array）
    fsMocks.readFile.mockResolvedValueOnce("null")
    await runWorkflowNext("/proj", {}, baseDeps)
    fsMocks.readFile.mockResolvedValueOnce("[]")
    await runWorkflowNext("/proj", {}, baseDeps)

    // 8. 非法 JSON（catch 分支）
    fsMocks.readFile.mockResolvedValueOnce("{broken-json")
    await runWorkflowNext("/proj", {}, baseDeps)

    // 9. 自定义 loadDirectorPersisted 拒绝 -> persisted 为 null -> 回退 EMPTY_DIRECTOR_IDEA
    await runWorkflowNext("/proj", {}, {
      ...baseDeps,
      hasPersistedDirectorState: async () => true,
      loadDirectorPersisted: async () => {
        throw new Error("read failed")
      },
    })
    expect(baseDeps.collectProjectSnapshot).toHaveBeenLastCalledWith("/proj", {
      title: "",
      genre: "",
      coreConflict: "",
    })

    // 10. 存在无章号正式章（completedChapters=1 但 lastCompletedChapter=0）-> 命中 L393-394 与 L584
    const noOrdinalRes = await runWorkflowNext("/proj", {}, {
      loadStatus: async () => null,
      listChapters: async () => [{ name: "prologue.md", path: "/proj/wiki/chapters/prologue.md" }],
      listDrafts: async () => [],
      loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
      loadSegmentSummaries: async () => ({}),
      loadStoryCompass: async () => null,
      getChapterVolumes: async () => [],
    })
    expect(noOrdinalRes.summary.formalChapterCount).toBe(1)
  })
})

describe("coverage-ratchet: mcp/atomic-read-tools-search", () => {
  beforeEach(() => {
    searchMocks.searchWiki.mockReset()
  })

  it("不传 searchWiki override 时触发默认 searchWiki 与 skipUnmatchedWikiChapters 过滤分支", async () => {
    searchMocks.searchWiki.mockResolvedValueOnce([
      {
        path: "/proj/wiki/chapters/ch01.md",
        title: "第1章 灵气复苏",
        score: 0.9,
        titleMatch: true,
        snippet: "灵气涌动",
      },
    ])

    const readSpy = vi.fn(async (p: string) => {
      if (p.endsWith("ch01.md")) return "# 第1章\n灵气涌动天地。"
      if (p.endsWith("ch03.md")) return "# 第3章\n灵气充沛山谷。"
      return "# 第2章\n不应被读到。"
    })

    const res = await runChapterSearch(
      "/proj",
      { query: "灵气", scope: "chapters" },
      {
        listChapters: async () => [
          { name: "ch01.md", path: "/proj/wiki/chapters/ch01.md" },
          { name: "ch02.md", path: "/proj/wiki/chapters/ch02.md" },
          { name: "ch03.md", path: "/proj/QM/chapters/ch03.md" },
        ],
        readFileText: readSpy,
      },
    )

    expect(res.results.map((r) => r.path)).toContain("/proj/wiki/chapters/ch01.md")
    expect(res.results.map((r) => r.path)).toContain("/proj/QM/chapters/ch03.md")
    // 未命中索引的 /wiki/chapters/ch02.md 应被 skipUnmatchedWikiChapters 跳过
    expect(readSpy).not.toHaveBeenCalledWith("/proj/wiki/chapters/ch02.md")

    // scope: "all" / "entities" / "outlines" / "memory" 走默认 searchWiki 透传分支（含 wikiScopeOpt === undefined）
    searchMocks.searchWiki.mockResolvedValue([])
    for (const scope of ["all", "entities", "outlines", "memory"] as const) {
      const r = await runChapterSearch("/proj", { query: "灵气", scope })
      expect(r.scope).toBe(scope)
    }
  })
})

describe("coverage-ratchet: mcp/pipeline-tasks", () => {
  afterEach(() => {
    vi.doUnmock("./draft-actions")
    vi.doUnmock("@/lib/novel/pipeline")
    vi.doUnmock("@/lib/novel/chapter")
    vi.doUnmock("@/lib/novel/director")
    vi.doUnmock("@/lib/project-refresh")
    vi.resetModules()
  })

  async function waitForTaskStatus(
    getPipelineTask: (id: string) => { status: string } | null,
    taskId: string,
  ) {
    for (let i = 0; i < 40; i += 1) {
      const snap = getPipelineTask(taskId)
      if (snap && snap.status !== "running") return snap
      await new Promise((r) => setTimeout(r, 10))
    }
    return getPipelineTask(taskId)
  }

  it("覆盖空白 projectPath 解析为 undefined 与 4 个懒加载模块 import .catch 失败分支", async () => {
    vi.resetModules()
    const baseState = getWikiStorePort().getState()
    // 1. project.path 为纯空白字符串（truthy 但 trim 后为空）-> 命中 resolvedProjectPath === undefined
    const whitespaceState = {
      ...baseState,
      project: { path: "   ", name: "blank", id: "id-blank" },
      llmConfig: { ...baseState.llmConfig, apiKey: "sk-test" },
    } as unknown as NovelWikiStatePort

    registerNovelHostPorts({
      wikiStore: {
        getState: () => whitespaceState,
        setState: vi.fn(),
      },
    })

    vi.doMock("./draft-actions", () => ({
      writeChapterDraft: vi.fn(),
    }))
    vi.doMock("@/lib/novel/pipeline", () => {
      throw new Error("pipeline load boom")
    })
    vi.doMock("@/lib/novel/chapter", () => {
      throw new Error("chapter load boom")
    })
    vi.doMock("@/lib/novel/director", () => {
      throw new Error("director load boom")
    })
    vi.doMock("@/lib/project-refresh", () => {
      throw new Error("refresh load boom")
    })

    const mod = await import("./pipeline-tasks")
    mod.resetPipelineTasks()

    const chTask = mod.startPipelineTask({ userRequest: "写第一章" })
    expect(chTask.ok).toBe(true)
    if (chTask.ok) {
      const snap = await waitForTaskStatus(mod.getPipelineTask, chTask.taskId)
      expect(snap?.status).toBe("failed")
      expect(mod.getPipelineTask(chTask.taskId)?.projectPath).toBeUndefined()
    }

    const dirTask = mod.startDirectorAdvanceTask({ maxPhases: 1 })
    expect(dirTask.ok).toBe(true)
    if (dirTask.ok) {
      const snap = await waitForTaskStatus(mod.getPipelineTask, dirTask.taskId)
      expect(snap?.status).toBe("failed")
    }

    const outTask = mod.startOutlineGenerationTask({ prompt: "生成大纲" })
    expect(outTask.ok).toBe(true)
    if (outTask.ok) {
      const snap = await waitForTaskStatus(mod.getPipelineTask, outTask.taskId)
      expect(snap?.status).toBe("failed")
    }

    mod.resetPipelineTasks()
  })
})
