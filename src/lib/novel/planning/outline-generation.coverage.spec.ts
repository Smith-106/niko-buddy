// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/types/app-config"

const state = vi.hoisted(() => ({
  outputLang: "中文" as "中文" | "English",
  cacheKey: "cache-k",
  tasks: [] as Array<Record<string, unknown>>,
  lastAbortController: null as AbortController | null,
  streamImpl: null as
    | ((opts: { onToken: (t: string) => void; onError: (e: Error) => void }) => Promise<void>)
    | null,
  ingestImpl: null as (() => Promise<unknown>) | null,
  readFileImpl: null as ((p: string) => Promise<unknown>) | null,
  promptOverrides: { overrides: {} as Record<string, { template: string }> },
  contextPackOutline: "已有大纲",
  updateTask: vi.fn(),
  finishTask: vi.fn(),
  multiAgentResult: "Multi-agent generated outline body",
  enabledSkills: [
    { id: "sk-1", name: "技能一", content: "正文", enabled: true },
  ] as Array<{ id: string; name: string; content: string; enabled: boolean }>,
  configuredSkillNames: [] as string[],
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: vi.fn(async () => {}),
    fileExists: vi.fn(async () => true),
    listDirectory: vi.fn(async () => [
      { name: "总大纲.md", path: "/proj/wiki/outlines/总大纲.md", is_dir: false },
    ]),
    readFile: vi.fn(async (p: string) =>
      state.readFileImpl ? state.readFileImpl(p) : "# 现有大纲",
    ),
    writeFileAtomic: vi.fn(async () => {}),
  }
})

vi.mock("@/lib/output-language", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/output-language")>()
  return {
    ...actual,
    getOutputLanguage: vi.fn(() => state.outputLang),
  }
})

vi.mock("@/lib/prompt-cache-key", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/prompt-cache-key")>()
  return {
    ...actual,
    buildPromptCacheKey: vi.fn(() => state.cacheKey),
  }
})

vi.mock("@/lib/project-refresh", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-refresh")>()
  return {
    ...actual,
    refreshProjectState: vi.fn(async () => {}),
  }
})

vi.mock("@/lib/llm-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-stream")>()
  return {
    ...actual,
    streamChatManaged: vi.fn(
      async (
        _cfg: unknown,
        _msgs: unknown,
        handlers: { onToken: (t: string) => void; onDone: () => void; onError: (e: Error) => void },
      ) => {
        if (state.streamImpl) {
          await state.streamImpl(handlers)
          return
        }
        handlers.onToken("# 第1章\n细化正文内容")
        handlers.onDone()
      },
    ),
  }
})

vi.mock("../context/context-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../context/context-engine")>()
  return {
    ...actual,
    buildContextPack: vi.fn(async () => ({
      task: "t",
      chapterGoal: "",
      outline: state.contextPackOutline,
      recentSummaries: [],
      previousChapterEnding: "",
      characterStates: "",
      soulDoc: "",
      characterAuras: "",
      cognitionStates: "",
      foreshadowingStates: "",
      timeline: "",
      relatedSettings: "",
      canonRules: "",
      writingStyle: "",
      searchResults: "",
      graphSearchResults: "",
      mustDo: "",
      mustAvoid: "",
      nextChapterAdvice: "",
      revisionDirectives: "",
    })),
  }
})

vi.mock("../skills/prompt-overrides-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../skills/prompt-overrides-store")>()
  return {
    ...actual,
    loadPromptOverridesStore: vi.fn(async () => state.promptOverrides),
  }
})

vi.mock("../chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest")>()
  return {
    ...actual,
    ingestOutline: vi.fn(async () => (state.ingestImpl ? state.ingestImpl() : { chapterNumber: 1 })),
  }
})

vi.mock("../host-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../host-port")>()
  return {
    ...actual,
    getOutlineGenerationStorePort: () => ({
      getState: () => ({
        tasks: state.tasks,
        updateTask: state.updateTask,
      }),
    }),
    getImportProgressStorePort: () => ({
      getState: () => ({
        startTask: (payload: { abortController: AbortController }) => {
          state.lastAbortController = payload.abortController
          return "prog-1"
        },
        finishTask: state.finishTask,
      }),
    }),
    getWikiStorePort: () => ({
      getState: () => ({
        novelConfig: undefined,
        mcpConfig: undefined,
      }),
    }),
  }
})

vi.mock("./outline-multi-agent-orchestrator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./outline-multi-agent-orchestrator")>()
  return {
    ...actual,
    planOutlineSubAgents: vi.fn(() => ({ tasks: [] })),
  }
})

vi.mock("./outline-multi-agent-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./outline-multi-agent-adapter")>()
  return {
    ...actual,
    runOutlineMultiAgentGeneration: vi.fn(async () => ({
      finalText: state.multiAgentResult,
    })),
  }
})

vi.mock("../skills/user-skill-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../skills/user-skill-store")>()
  return {
    ...actual,
    loadUserSkillConfig: vi.fn(async () => ({ disabledSkillIds: [], skills: [] })),
    resolveEnabledWritingSkills: vi.fn(() => state.enabledSkills),
  }
})

vi.mock("../pipeline/task-customization", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/task-customization")>()
  return {
    ...actual,
    resolveTaskSkillNames: vi.fn(() => state.configuredSkillNames),
  }
})

vi.mock("../skills/skill-route-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../skills/skill-route-registry")>()
  return {
    ...actual,
    resolveSkillReference: vi.fn(() => undefined),
  }
})

import { writeFileAtomic } from "@/commands/fs"
import { streamChatManaged } from "@/lib/llm-stream"
import {
  generateOutlineFileMultiAgent,
  generateOutlineRefinementSectionFile,
  runOutlineGenerationTask,
  runOutlineIngestTask,
  runOutlineRefinementTask,
} from "./outline-generation"

const LLM_CFG = {
  provider: "openai",
  model: "gpt-test",
  apiKey: "k",
  baseUrl: "http://localhost",
} as unknown as LlmConfig

beforeEach(() => {
  vi.clearAllMocks()
  state.outputLang = "中文"
  state.cacheKey = "cache-k"
  state.tasks = []
  state.lastAbortController = null
  state.streamImpl = null
  state.ingestImpl = null
  state.readFileImpl = null
  state.promptOverrides = { overrides: {} }
  state.contextPackOutline = "已有大纲"
  state.multiAgentResult = "Multi-agent generated outline body"
  state.enabledSkills = [{ id: "sk-1", name: "技能一", content: "正文", enabled: true }]
  state.configuredSkillNames = []
})

describe("outline-generation (Wave 30 branch coverage)", () => {
  it("runOutlineGenerationTask 覆盖 multiAgent=true 分支与 abort 取消分支", async () => {
    state.tasks = [
      { id: "t-ma", projectPath: "/proj", prompt: "生成奇幻总大纲" },
      { id: "t-cancel", projectPath: "/proj", prompt: "取消生成" },
    ]
    state.outputLang = "English"
    state.configuredSkillNames = ["non-existent-skill-ref"]

    await runOutlineGenerationTask("t-ma", LLM_CFG, { multiAgent: true })
    expect(state.updateTask).toHaveBeenCalledWith(
      "t-ma",
      expect.objectContaining({ status: "generated" }),
    )
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledWith(
      "/proj/wiki/outlines/story-outline.md",
      expect.stringContaining("# Story Outline"),
    )

    // 触发取消分支 (L621/624/627/631)
    state.streamImpl = async () => {
      state.lastAbortController?.abort()
      throw new Error("aborted by user")
    }
    await runOutlineGenerationTask("t-cancel", LLM_CFG)
    expect(state.updateTask).toHaveBeenCalledWith(
      "t-cancel",
      expect.objectContaining({ status: "error", error: null, message: "已取消大纲生成" }),
    )
    expect(state.finishTask).toHaveBeenCalledWith(
      "prog-1",
      "cancelled",
      expect.objectContaining({ message: "已取消大纲生成" }),
    )
  })

  it("runOutlineRefinementTask 覆盖 readWrittenOutline 非字符串回退、空 promptCacheKey、refinementOverride 空 userRequest 与 abort 取消", async () => {
    state.tasks = [
      {
        id: "t-ref-ok",
        projectPath: "/proj",
        userRequest: "",
        selectedSectionKey: "chapterOutlines",
        displayTitle: "章节细纲",
        writeMode: "replaceDefault",
        targetPath: null,
      },
      {
        id: "t-ref-cancel",
        projectPath: "/proj",
        userRequest: "细化",
        selectedSectionKey: "chapterOutlines",
        displayTitle: "章节细纲",
        writeMode: "replaceDefault",
        targetPath: null,
      },
    ]
    state.cacheKey = ""
    state.contextPackOutline = "   "
    state.promptOverrides = {
      overrides: {
        outlineRefinementGeneration: {
          template: "{{outlineContext}}|{{userRequest}}|{{languageDirective}}",
        },
      },
    }
    // hasOutline 需要为 true 才能进入 stream：用单次调用直接测 generateOutlineRefinementSectionFile 空 context 路径 + runOutlineRefinementTask
    state.contextPackOutline = "主线大纲"
    state.readFileImpl = async () => null
    await runOutlineRefinementTask("t-ref-ok", LLM_CFG)
    expect(state.updateTask).toHaveBeenCalledWith(
      "t-ref-ok",
      expect.objectContaining({ status: "generated" }),
    )
    // promptCacheKey 为空串时传 undefined (L366)
    expect(vi.mocked(streamChatManaged).mock.calls[0]?.[4]).toBeUndefined()

    // 取消分支 (L703/706/709/713)
    state.streamImpl = async () => {
      state.lastAbortController?.abort()
      throw new Error("refine aborted")
    }
    await runOutlineRefinementTask("t-ref-cancel", LLM_CFG)
    expect(state.updateTask).toHaveBeenCalledWith(
      "t-ref-cancel",
      expect.objectContaining({ status: "error", error: null, message: "已取消细化生成" }),
    )
    expect(state.finishTask).toHaveBeenCalledWith(
      "prog-1",
      "cancelled",
      expect.objectContaining({ message: "已取消细化生成" }),
    )

    // generateOutlineRefinementSectionFile 在 context 非空/空 userRequest 下走 buildLanguageDirective(context)
    state.streamImpl = null
    state.contextPackOutline = "   "
    await expect(
      generateOutlineRefinementSectionFile("/proj", LLM_CFG, "", "chapterOutlines"),
    ).rejects.toThrow()
  })

  it("runOutlineIngestTask 覆盖 ingestOutline 返回后检测到 abort (L919) 及中文 multi-agent 标题", async () => {
    state.tasks = [
      { id: "t-ing", projectPath: "/proj", outlinePath: "/proj/wiki/outlines/总大纲.md" },
    ]
    state.ingestImpl = async () => {
      state.lastAbortController?.abort()
      return { chapterNumber: 1 }
    }
    const ingRes = await runOutlineIngestTask("t-ing")
    expect(ingRes).toEqual({ ok: false, cancelled: true })
    expect(state.finishTask).toHaveBeenCalledWith(
      "prog-1",
      "cancelled",
      expect.objectContaining({ message: "总大纲 已取消" }),
    )

    // 中文输出语言下 generateOutlineFileMultiAgent 走 "总大纲" (L1094 false) 与 configuredSkillNames 回退 enabledSkills (L1040)
    state.outputLang = "中文"
    state.configuredSkillNames = ["missing-skill"]
    const maZh = await generateOutlineFileMultiAgent("/proj", LLM_CFG, "写大纲")
    expect(maZh.outlinePath).toBe("/proj/wiki/outlines/总大纲.md")

    // reuseParentTask=true（progressTaskId=null）时覆盖取消与抛错分支 (L898/L951 false)
    const preAborted = new AbortController()
    preAborted.abort()
    const reuseCancel = await runOutlineIngestTask("t-ing", {
      reuseParentTask: true,
      signal: preAborted.signal,
    })
    expect(reuseCancel).toEqual({ ok: false, cancelled: true })

    state.ingestImpl = async () => {
      throw new Error("ingest boom")
    }
    const reuseErr = await runOutlineIngestTask("t-ing", { reuseParentTask: true })
    expect(reuseErr).toEqual({ ok: false, cancelled: false })

    // readWrittenOutline 返回 string 分支 (L576 true)
    state.tasks = [
      {
        id: "t-ref-str",
        projectPath: "/proj",
        userRequest: "补充细节",
        selectedSectionKey: "chapterOutlines",
        displayTitle: "章节细纲",
        writeMode: "replaceDefault",
        targetPath: null,
      },
    ]
    state.contextPackOutline = "主线大纲"
    state.readFileImpl = async () => "# 第1章\n已落盘字符串大纲"
    await runOutlineRefinementTask("t-ref-str", LLM_CFG)
    expect(state.updateTask).toHaveBeenCalledWith(
      "t-ref-str",
      expect.objectContaining({ status: "generated" }),
    )
  })
})
