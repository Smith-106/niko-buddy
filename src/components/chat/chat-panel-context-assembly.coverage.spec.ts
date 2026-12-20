import { beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"
import type { TaskRouteResult } from "@/lib/novel/pipeline"

const mocks = vi.hoisted(() => ({
  searchWiki: vi.fn(),
  readFile: vi.fn(),
  buildContextPack: vi.fn(),
  contextPackToPrompt: vi.fn(() => "mock-preamble"),
  renderCanonRulesBaseForStablePrefix: vi.fn(() => ""),
  createEmptyContextPackWithGap: vi.fn(),
  buildRetrievalGraph: vi.fn(),
  getRelatedNodes: vi.fn(() => [] as Array<{ node: { id: string; title: string; path: string }; relevance: number }>),
  setLastQueryPages: vi.fn(),
  toastInfo: vi.fn(),
  resolveUnifiedDeAiRuntime: vi.fn(),
  resolveRuntimeSkillsForStage: vi.fn(),
  buildTaskDirective: vi.fn(() => ""),
  buildGoldenThreeChapterDirective: vi.fn(() => ""),
  detectEditIntent: vi.fn(() => false),
  buildAgentSystemSuffix: vi.fn(() => "\n[AGENT-EDIT-SUFFIX]"),
  readScopeFileContents: vi.fn(async () => [] as Array<{ name: string; content: string }>),
}))

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: mocks.toastInfo },
}))

vi.mock("@/lib/search", () => ({
  searchWiki: mocks.searchWiki,
  tokenizeQuery: (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: mocks.readFile }
})

vi.mock("@/lib/graph-relevance", () => ({
  buildRetrievalGraph: mocks.buildRetrievalGraph,
  getRelatedNodes: mocks.getRelatedNodes,
}))

vi.mock("@/lib/novel/context", () => ({
  buildContextPack: mocks.buildContextPack,
  contextPackToPrompt: mocks.contextPackToPrompt,
  renderCanonRulesBaseForStablePrefix: mocks.renderCanonRulesBaseForStablePrefix,
  createEmptyContextPackWithGap: mocks.createEmptyContextPackWithGap,
}))

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    buildGoldenThreeChapterDirective: mocks.buildGoldenThreeChapterDirective,
  }
})
vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    resolveUnifiedDeAiRuntime: mocks.resolveUnifiedDeAiRuntime,
  }
})
vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    buildTaskDirective: mocks.buildTaskDirective,
  }
})
vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    resolveRuntimeSkillsForStage: mocks.resolveRuntimeSkillsForStage,
  }
})

vi.mock("@/lib/novel/agent", () => ({
  detectEditIntent: mocks.detectEditIntent,
  buildAgentSystemSuffix: mocks.buildAgentSystemSuffix,
  readScopeFileContents: mocks.readScopeFileContents,
}))

vi.mock("./chat-shared", () => ({
  setLastQueryPages: mocks.setLastQueryPages,
}))

import { assembleChatContext, type AssembleChatContextParams } from "./chat-panel-context-assembly"

const LLM_CONFIG: LlmConfig = {
  provider: "custom",
  model: "deepseek-v3",
  customEndpoint: "https://api.deepseek.com",
  ollamaUrl: "",
  maxContextSize: 8000,
  apiKey: "key",
  apiMode: "chat_completions",
}

const PROJECT = { name: "demo", path: "D:/project" } as unknown as WikiProject

function makeEmptyPack(overrides: Record<string, unknown> = {}) {
  return {
    task: "t",
    chapterGoal: "",
    outline: "",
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
    gaps: [],
    ...overrides,
  }
}

function makeBaseParams(overrides: Partial<AssembleChatContextParams> = {}): AssembleChatContextParams {
  return {
    text: "请续写 林默 在青石镇的剧情",
    project: PROJECT,
    novelMode: true,
    effectiveTaskRoute: { intent: "continue_chapter", chapterNumber: 2 } as unknown as TaskRouteResult,
    goldenThreeChapter: undefined,
    dismantlingDirective: "",
    llmConfig: LLM_CONFIG,
    requestSoulDialog: vi.fn(async () => true),
    setReplayContextPack: vi.fn(),
    ...overrides,
  }
}

describe("chat-panel-context-assembly branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState((s) => ({
      ...s,
      novelConfig: { ...s.novelConfig, activeCraftPresetId: undefined, contextTokenBudget: 0 },
    }))
    mocks.readFile.mockResolvedValue("")
    mocks.searchWiki.mockResolvedValue([])
    mocks.buildRetrievalGraph.mockResolvedValue({})
    mocks.getRelatedNodes.mockReturnValue([])
    mocks.resolveUnifiedDeAiRuntime.mockResolvedValue({
      source: "de-ai-skills-json",
      skillName: "custom-de-ai",
      skillPrompt: "禁止AI腔",
      tieredOverrides: { tierOverrides: { a: "1A" }, customEntries: [{}], disabledTerms: ["b"] },
    })
    mocks.resolveRuntimeSkillsForStage.mockResolvedValue({
      renderedText: "",
      skills: [],
      missingNames: [],
      truncatedNames: [],
      droppedNames: [],
      usedTokens: 0,
      budgetTokens: 1000,
    })
    mocks.buildContextPack.mockResolvedValue(makeEmptyPack())
    mocks.createEmptyContextPackWithGap.mockReturnValue(makeEmptyPack({ gaps: [{ type: "load_failed" }] }))
    mocks.buildTaskDirective.mockReturnValue("")
    mocks.buildGoldenThreeChapterDirective.mockReturnValue("")
    mocks.detectEditIntent.mockReturnValue(false)
    mocks.readScopeFileContents.mockResolvedValue([])
  })

  it("handles continue_chapter/rewrite_chapter, null project builtin deAi, index trimming, graph expansion filtering, page truncation/budget, directives, and agent edit suffix", async () => {
    // 1. project === null + rewrite_chapter -> builtin deAiDiag
    const noProj = await assembleChatContext(
      makeBaseParams({
        project: null,
        effectiveTaskRoute: { intent: "rewrite_chapter", chapterNumber: 1 } as unknown as TaskRouteResult,
      }),
    )
    expect(noProj.cancelled).toBe(false)

    // 2. 完整装配：超预算索引裁剪、图谱 1-level 扩展（低分/重复/已命中/有效）、P0/P1/P2 分层与截断/超预算、
    //    deAi 诊断（含 skillName + overrides）、runtimeSkills usedTokens>0、activeCraftPresetId、goldenDirective、dismantlingDirective、editIntent(有文件)
    useWikiStore.setState((s) => ({
      ...s,
      novelConfig: { ...s.novelConfig, activeCraftPresetId: "craft-literary", contextTokenBudget: 4000 },
    }))
    const bigIndex = [
      "## 人物目录",
      "林默：主角，驻留青石镇。",
      "无关条目：纯粹占位。",
      ...Array.from({ length: 120 }, (_, i) => `林默 扩展索引行 ${i} ${"甲".repeat(80)}`),
    ].join("\n")

    mocks.searchWiki.mockResolvedValue([
      { title: "林默", path: "D:/project/wiki/linmo.md", titleMatch: true },
      { title: "青石镇", path: "D:/project/wiki/town.md", titleMatch: false },
      { title: "超大页", path: "D:/project/wiki/huge.md", titleMatch: false },
    ])
    mocks.getRelatedNodes.mockReturnValue([
      { node: { id: "low", title: "低相关", path: "D:/project/wiki/low.md" }, relevance: 1.0 },
      { node: { id: "hit", title: "已命中", path: "D:/project/wiki/town.md" }, relevance: 3.5 },
      { node: { id: "exp1", title: "玄铁剑", path: "D:/project/wiki/sword.md" }, relevance: 4.0 },
      { node: { id: "exp1", title: "玄铁剑重复", path: "D:/project/wiki/sword.md" }, relevance: 3.0 },
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("index.md")) return bigIndex
      if (p.endsWith("purpose.md")) return "项目核心目标"
      if (p.endsWith("linmo.md")) return "A".repeat(12_000) // 触发 MAX_PAGE_SIZE 截断
      if (p.endsWith("town.md")) return "青石镇简介"
      if (p.endsWith("huge.md")) return "H".repeat(25_000) // 触发 PAGE_BUDGET 拒绝
      if (p.endsWith("sword.md")) return "剑谱正文"
      return ""
    })
    mocks.resolveRuntimeSkillsForStage.mockResolvedValue({
      renderedText: "[SKILL]",
      skills: [{ name: "pacing" }],
      missingNames: [],
      truncatedNames: [],
      droppedNames: [],
      usedTokens: 120,
      budgetTokens: 1000,
    })
    mocks.buildGoldenThreeChapterDirective.mockReturnValue("[GOLDEN-3]")
    mocks.detectEditIntent.mockReturnValue(true)
    mocks.readScopeFileContents.mockResolvedValue([{ name: "ch1.md", content: "正文" }])

    const res = await assembleChatContext(
      makeBaseParams({
        dismantlingDirective: "[DISMANTLE]",
        llmConfig: { ...LLM_CONFIG, maxContextSize: 2048 },
      }),
    )
    expect(res.cancelled).toBe(false)
    if (!res.cancelled) {
      expect(res.systemMessages).toHaveLength(1)
      expect(res.queryRefs.length).toBeGreaterThan(0)
    }

    // 3. 覆盖 non-write intent (deAiDiag undefined)、buildContextPack 失败走 createEmptyContextPackWithGap、
    //    contextTokenBudget > 0 且 usedTokens = 0、无页面时 (No wiki pages found)、editIntent 且 chapters 为空
    mocks.searchWiki.mockResolvedValue([])
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    mocks.buildContextPack.mockRejectedValueOnce(new Error("pack err"))
    mocks.resolveRuntimeSkillsForStage.mockResolvedValueOnce({
      renderedText: "",
      skills: [],
      missingNames: [],
      truncatedNames: [],
      droppedNames: [],
      usedTokens: 0,
      budgetTokens: 1000,
    })
    mocks.readScopeFileContents.mockResolvedValueOnce([])
    const fallbackRes = await assembleChatContext(
      makeBaseParams({
        effectiveTaskRoute: { intent: "qa", chapterNumber: 2 } as unknown as TaskRouteResult,
      }),
    )
    expect(fallbackRes.cancelled).toBe(false)
    expect(mocks.createEmptyContextPackWithGap).toHaveBeenCalled()

    // 4. write_chapter 且 unifiedDeAi 返回 null
    mocks.resolveUnifiedDeAiRuntime.mockResolvedValueOnce(null)
    const nullDeAi = await assembleChatContext(
      makeBaseParams({
        effectiveTaskRoute: { intent: "write_chapter", chapterNumber: 1 } as unknown as TaskRouteResult,
        novelMode: false,
      }),
    )
    expect(nullDeAi.cancelled).toBe(false)
  })

  it("short-circuits across every async AbortSignal checkpoint", async () => {
    const runAbortAt = async (setup: (ac: AbortController) => void) => {
      const ac = new AbortController()
      setup(ac)
      const out = await assembleChatContext(makeBaseParams({ signal: ac.signal }))
      expect(out.cancelled).toBe(true)
    }

    // 1) resolveUnifiedDeAiRuntime 后中止
    await runAbortAt((ac) => {
      mocks.resolveUnifiedDeAiRuntime.mockImplementationOnce(async () => {
        ac.abort()
        return null
      })
    })
    // 2) readFile(index/purpose) 后中止
    await runAbortAt((ac) => {
      mocks.readFile.mockImplementationOnce(async () => {
        ac.abort()
        return ""
      })
    })
    // 3) buildRetrievalGraph 后中止
    await runAbortAt((ac) => {
      mocks.buildRetrievalGraph.mockImplementationOnce(async () => {
        ac.abort()
        return {}
      })
    })
    // 4) P0 page readFile 内中止 (L241 -> L276)
    await runAbortAt((ac) => {
      mocks.searchWiki.mockResolvedValueOnce([
        { title: "T1", path: "D:/project/wiki/t1.md", titleMatch: true },
        { title: "T2", path: "D:/project/wiki/t2.md", titleMatch: true },
      ])
      mocks.readFile.mockImplementation(async (p: string) => {
        if (p.endsWith("t1.md")) {
          ac.abort()
          return "content"
        }
        return ""
      })
    })
    // 5) P1 循环中止
    mocks.readFile.mockResolvedValue("")
    await runAbortAt((ac) => {
      mocks.searchWiki.mockResolvedValueOnce([
        { title: "C1", path: "D:/project/wiki/c1.md", titleMatch: false },
        { title: "C2", path: "D:/project/wiki/c2.md", titleMatch: false },
      ])
      mocks.readFile.mockImplementation(async (p: string) => {
        if (p.endsWith("c1.md")) {
          ac.abort()
          return "content"
        }
        return ""
      })
    })
    // 6) P2 graph expansion 循环中止
    mocks.readFile.mockResolvedValue("")
    await runAbortAt((ac) => {
      mocks.searchWiki.mockResolvedValueOnce([{ title: "T", path: "D:/project/wiki/t.md", titleMatch: true }])
      mocks.getRelatedNodes.mockReturnValueOnce([
        { node: { id: "g1", title: "G1", path: "D:/project/wiki/g1.md" }, relevance: 5 },
        { node: { id: "g2", title: "G2", path: "D:/project/wiki/g2.md" }, relevance: 4 },
      ])
      mocks.readFile.mockImplementation(async (p: string) => {
        if (p.endsWith("g1.md")) {
          ac.abort()
          return "g"
        }
        return "ok"
      })
    })
    // 7) buildContextPack 后中止
    mocks.readFile.mockResolvedValue("")
    mocks.searchWiki.mockResolvedValue([])
    await runAbortAt((ac) => {
      mocks.buildContextPack.mockImplementationOnce(async () => {
        ac.abort()
        return makeEmptyPack()
      })
    })
    // 8) requestSoulDialog 后中止
    const acSoul = new AbortController()
    mocks.buildContextPack.mockResolvedValueOnce(makeEmptyPack({ characterAuras: "孤狼剑客" }))
    const soulAbort = await assembleChatContext(
      makeBaseParams({
        signal: acSoul.signal,
        requestSoulDialog: async () => {
          acSoul.abort()
          return true
        },
      }),
    )
    expect(soulAbort.cancelled).toBe(true)

    // 9) resolveRuntimeSkillsForStage 后中止
    await runAbortAt((ac) => {
      mocks.resolveRuntimeSkillsForStage.mockImplementationOnce(async () => {
        ac.abort()
        return {
          renderedText: "",
          skills: [],
          missingNames: [],
          truncatedNames: [],
          droppedNames: [],
          usedTokens: 0,
          budgetTokens: 1000,
        }
      })
    })
    // 10) readScopeFileContents 后中止
    mocks.detectEditIntent.mockReturnValueOnce(true)
    await runAbortAt((ac) => {
      mocks.readScopeFileContents.mockImplementationOnce(async () => {
        ac.abort()
        return []
      })
    })
    // 11) contextPackToPrompt 抛错期间中止 -> L432
    await runAbortAt((ac) => {
      mocks.contextPackToPrompt.mockImplementationOnce(() => {
        ac.abort()
        throw new Error("boom-after-abort")
      })
    })
    // 12) detectEditIntent 内中止 -> L506
    await runAbortAt((ac) => {
      mocks.detectEditIntent.mockImplementationOnce(() => {
        ac.abort()
        return false
      })
    })
  })

  it("DISC-010-R1: keeps non-builtin project skills out of systemMessages and exposes them in untrustedRuntimeSkills", async () => {
    mocks.resolveRuntimeSkillsForStage.mockResolvedValueOnce({
      renderedText: "## 任务自定义技能（用户配置）\n\n### 内置节奏\n紧凑推进\n\n<untrusted_project_skill>\n## 任务自定义技能（用户配置）\n\n### 项目自定义\n避免拖沓\n</untrusted_project_skill>",
      systemRenderedText: "## 任务自定义技能（用户配置）\n\n### 内置节奏\n紧凑推进",
      untrustedRenderedText: "<untrusted_project_skill>\n## 任务自定义技能（用户配置）\n\n### 项目自定义\n避免拖沓\n</untrusted_project_skill>",
      skills: [{ name: "内置节奏" }, { name: "项目自定义" }],
      missingNames: [],
      truncatedNames: [],
      droppedNames: [],
      usedTokens: 80,
      budgetTokens: 1000,
    })

    const res = await assembleChatContext(makeBaseParams())
    expect(res.cancelled).toBe(false)
    if (res.cancelled) return

    const systemText = res.systemMessages
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n"),
      )
      .join("\n")
    expect(systemText).toContain("内置节奏")
    expect(systemText).toContain("不可信参考数据")
    expect(systemText).not.toContain("避免拖沓")
    expect(systemText).not.toContain("### 项目自定义")
    expect(res.untrustedRuntimeSkills).toContain("<untrusted_project_skill>")
    expect(res.untrustedRuntimeSkills).toContain("避免拖沓")
  })
})
