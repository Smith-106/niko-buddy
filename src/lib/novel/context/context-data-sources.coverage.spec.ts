import { beforeEach, describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig, LlmConfig, RerankConfig } from "@/types/app-config"
import type { FileNode } from "@/types/wiki"
import type { CharacterState, CharacterStateStore } from "../character/character-state"
import type { ContextLoadContext } from "./context-data-source"
import { DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG } from "../review/revision-feedback"
import type { SegmentSummaries } from "./segment-summary"
import type { FrameworkBinding, StoryFramework } from "../story-simulation/types"
import type { OutlineModel } from "../planning/outline-model"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
  searchWiki: vi.fn(),
  listSnapshots: vi.fn<() => Promise<number[]>>(),
  loadSnapshot: vi.fn(),
  loadChapterSummaries: vi.fn(),
  getChapterVolumes: vi.fn(),
  buildWritingStyleContext: vi.fn<() => Promise<string>>(),
  buildWritingStyleVoiceGuide: vi.fn<() => Promise<string>>(),
  loadCharacterStates: vi.fn<() => Promise<CharacterStateStore>>(),
  characterStatesToContextText: vi.fn<(store: CharacterStateStore) => string>(),
  searchRelevantContentUnified: vi.fn<() => Promise<string>>(),
  searchGraphRelevantContent: vi.fn<() => Promise<string>>(),
  loadBinding: vi.fn<() => Promise<FrameworkBinding | null>>(),
  loadBranchCanonBindings: vi.fn<() => Promise<unknown[]>>(),
  loadFrameworks: vi.fn<() => Promise<StoryFramework[]>>(),
  loadSegmentSummaries: vi.fn<() => Promise<SegmentSummaries>>(),
  hasVolumeOrArcSummaryKeys: vi.fn<(store: SegmentSummaries) => boolean>(),
  formatSegmentSummariesForContext: vi.fn<(...args: unknown[]) => string>(),
  loadOutlineModel: vi.fn<() => Promise<{ model: OutlineModel | null }>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    listDirectory: mocks.listDirectory,
  }
})
vi.mock("@/lib/search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/search")>()
  return { ...actual, searchWiki: mocks.searchWiki }
})
vi.mock("../chapter/chapter-ingest", () => ({
  listSnapshots: mocks.listSnapshots,
  loadSnapshot: mocks.loadSnapshot,
}))
vi.mock("../chapter/chapter-summaries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-summaries")>()
  return { ...actual, loadChapterSummaries: mocks.loadChapterSummaries }
})
vi.mock("../planning/volume", () => ({
  getChapterVolumes: mocks.getChapterVolumes,
}))
vi.mock("../skills/writing-style-store", () => ({
  buildWritingStyleContext: mocks.buildWritingStyleContext,
  buildWritingStyleVoiceGuide: mocks.buildWritingStyleVoiceGuide,
}))
vi.mock("../character/character-state", () => ({
  loadCharacterStates: mocks.loadCharacterStates,
  characterStatesToContextText: mocks.characterStatesToContextText,
}))
vi.mock("./context-retrieval", () => ({
  searchRelevantContentUnified: mocks.searchRelevantContentUnified,
  searchGraphRelevantContent: mocks.searchGraphRelevantContent,
}))
vi.mock("../story-simulation/framework-binding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../story-simulation/framework-binding")>()
  return {
    ...actual,
    loadBinding: mocks.loadBinding,
    loadBranchCanonBindings: mocks.loadBranchCanonBindings,
  }
})
vi.mock("../story-simulation/framework-store", () => ({
  loadFrameworks: mocks.loadFrameworks,
}))
vi.mock("./segment-summary", () => ({
  loadSegmentSummaries: mocks.loadSegmentSummaries,
  hasVolumeOrArcSummaryKeys: mocks.hasVolumeOrArcSummaryKeys,
  formatSegmentSummariesForContext: mocks.formatSegmentSummariesForContext,
}))
vi.mock("../planning/outline-model-store", () => ({
  loadOutlineModel: mocks.loadOutlineModel,
}))

import {
  canonRulesDataSource,
  fallbackCharacterStatesDataSource,
  fallbackForeshadowingStatesDataSource,
  fallbackRecentSummariesDataSource,
  fallbackTimelineDataSource,
  graphSearchResultsDataSource,
  recentChapterContentsDataSource,
  relatedSettingsDataSource,
  searchResultsDataSource,
  segmentSummariesDataSource,
  snapshotDataSource,
  storySimulationBindingDataSource,
  writingStyleDataSource,
} from "./context-data-sources"
import { attachBuildReadCache, createBuildReadCache } from "./context-engine-temporal"

const embCfg: EmbeddingConfig = { enabled: true, endpoint: "http://e", apiKey: "k", model: "m" }
const rerankCfg: RerankConfig = {
  enabled: true,
  useMainLlm: false,
  provider: "openai",
  apiKey: "k",
  model: "r",
  ollamaUrl: "",
  customEndpoint: "",
  maxCandidates: 10,
}
const llmCfg: LlmConfig = {
  provider: "openai",
  apiKey: "k",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 32768,
}

function makeCtx(overrides: Partial<ContextLoadContext> = {}): ContextLoadContext {
  return {
    projectPath: "E:/Novel",
    task: "林渊推进剧情",
    chapterNumber: 3,
    config: {
      recentSummaryWindow: 4,
      searchTopK: 5,
      snapshotLookback: 2,
      revisionFeedbackWindowConfig: { ...DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG },
    },
    ...overrides,
  }
}

function makeCharState(name: string, overrides: Partial<CharacterState> = {}): CharacterState {
  return {
    characterName: name,
    lastUpdatedChapter: 1,
    currentLocation: "青云城",
    status: "正常",
    equipment: [],
    abilities: [],
    relationships: {},
    ...overrides,
  } as CharacterState
}

describe("context-data-sources (Wave 28 branch coverage)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    mocks.searchWiki.mockResolvedValue([])
    mocks.listSnapshots.mockResolvedValue([])
    mocks.loadSnapshot.mockResolvedValue(null)
    mocks.loadChapterSummaries.mockResolvedValue({ lastUpdated: "", entries: [] })
    mocks.getChapterVolumes.mockResolvedValue([])
    mocks.buildWritingStyleContext.mockResolvedValue("")
    mocks.loadCharacterStates.mockResolvedValue({ lastUpdated: "", characters: [] })
    mocks.characterStatesToContextText.mockReturnValue("")
    mocks.searchRelevantContentUnified.mockResolvedValue("unified")
    mocks.searchGraphRelevantContent.mockResolvedValue("graph")
    mocks.loadBinding.mockResolvedValue(null)
    mocks.loadBranchCanonBindings.mockResolvedValue([])
    mocks.loadFrameworks.mockResolvedValue([])
    mocks.loadSegmentSummaries.mockResolvedValue({ version: 1, updatedAt: "", summaries: {} } as unknown as SegmentSummaries)
    mocks.hasVolumeOrArcSummaryKeys.mockReturnValue(true)
    mocks.formatSegmentSummariesForContext.mockReturnValue("formatted-seg")
    mocks.loadOutlineModel.mockResolvedValue({ model: null })
  })

  it("covers readFormalChapterContents invalid path, unnumbered notes, out-of-target chapter, and readNovelDraftBody error fallback", async () => {
    mocks.listDirectory.mockResolvedValueOnce([
      // 非法路径（不在 chapterRoot 下）-> L108-110
      { name: "chapter-001.md", path: "E:/Other/chapter-001.md", is_dir: false },
      // 无数字名且无 chapter_number frontmatter -> L131 null -> L145 continue
      { name: "notes.md", path: "E:/Novel/wiki/chapters/notes.md", is_dir: false },
      // 无数字名但 frontmatter 章号 99 不在 targets -> L145 !targets.has
      { name: "appendix.md", path: "E:/Novel/wiki/chapters/appendix.md", is_dir: false },
      // 合法第 2 章
      { name: "chapter-002.md", path: "E:/Novel/wiki/chapters/chapter-002.md", is_dir: false },
    ])
    mocks.readFile.mockImplementation(async (p) => {
      if (p.endsWith("notes.md")) return "# 随笔\n无章号说明"
      if (p.endsWith("appendix.md")) return "---\nchapter_number: 99\n---\n番外内容"
      if (p.endsWith("chapter-002.md")) return "---\nchapter_number: 2\n---\n第二章正式正文"
      throw new Error("missing draft")
    })
    const gaps: string[] = []
    const contents = await recentChapterContentsDataSource.load(
      makeCtx({ chapterNumber: 3, recordGap: (ref) => gaps.push(ref) }),
    )
    expect(contents).toHaveLength(1)
    expect(contents[0]).toContain("第二章正式正文")
    expect(gaps).toContain("recentChapterContents")

    // readNovelDraftBody 读 draft.md 失败 -> 警告并返回空 (L183/L187)
    mocks.searchWiki.mockResolvedValueOnce([])
    mocks.readFile.mockRejectedValue(new Error("draft missing"))
    const fallbackSum = await fallbackRecentSummariesDataSource.load(makeCtx({ chapterNumber: 3 }))
    expect(fallbackSum).toEqual([])
  })

  it("covers snapshotDataSource recentSummaryWindow<=0 fallback and DI option forwarding across all searchWiki/retrieval sources", async () => {
    mocks.listSnapshots.mockResolvedValueOnce([1])
    mocks.loadSnapshot.mockResolvedValueOnce({
      chapterId: "chapter-1",
      chapterNumber: 1,
      summary: "开篇",
      characterStateChanges: [],
      foreshadowingChanges: [],
      timelineEvents: [],
      endingHook: "钩子",
    })
    mocks.loadChapterSummaries.mockResolvedValueOnce({ lastUpdated: "t", entries: [] })
    const snapRes = await snapshotDataSource.load(
      makeCtx({
        chapterNumber: 2,
        config: {
          recentSummaryWindow: 0,
          searchTopK: 5,
          snapshotLookback: 1,
          revisionFeedbackWindowConfig: { ...DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG },
        },
      }),
    )
    expect(snapRes.previousChapterEnding).toBe("钩子")

    // 仅传 offlineMode（命中 buildSearchWikiDiOptions L411 true + L412-414 false）
    const partialDi = makeCtx({ chapterNumber: undefined, offlineMode: true })
    await fallbackRecentSummariesDataSource.load(partialDi)
    expect(mocks.searchWiki).toHaveBeenLastCalledWith("E:/Novel", "type:chapter", { offlineMode: true })

    // 全量 DI（命中 L411-414 全 true，并覆盖 7 处 searchWiki wikiOpts 三元真分支 + search/graph DI 字段）
    const fullDi = makeCtx({
      chapterNumber: undefined,
      offlineMode: false,
      embeddingConfig: embCfg,
      rerankConfig: rerankCfg,
      llmConfig: llmCfg,
      referencePackPath: "E:/Novel/ref",
    })
    await fallbackCharacterStatesDataSource.load(fullDi)
    await fallbackForeshadowingStatesDataSource.load(fullDi)
    await fallbackTimelineDataSource.load(fullDi)
    await relatedSettingsDataSource.load(fullDi)
    await canonRulesDataSource.load(fullDi)
    await writingStyleDataSource.load(fullDi)
    expect(mocks.searchWiki).toHaveBeenCalledWith(
      "E:/Novel",
      "style 风格 writing 写作",
      { offlineMode: false, embeddingConfig: embCfg, rerankConfig: rerankCfg, llmConfig: llmCfg },
    )
    // 仅传 embeddingConfig 而省略 offlineMode（命中 L411 false）
    await canonRulesDataSource.load(makeCtx({ chapterNumber: undefined, embeddingConfig: embCfg }))

    expect(await searchResultsDataSource.load(fullDi)).toBe("unified")
    expect(mocks.searchRelevantContentUnified).toHaveBeenCalledWith(
      "E:/Novel",
      fullDi.task,
      undefined,
      5,
      expect.objectContaining({ offlineMode: false, referencePackPath: "E:/Novel/ref" }),
    )
    expect(await graphSearchResultsDataSource.load(fullDi)).toBe("graph")
    expect(mocks.searchGraphRelevantContent).toHaveBeenCalledWith(
      "E:/Novel",
      fullDi.task,
      undefined,
      expect.objectContaining({
        offlineMode: false,
        llmConfig: llmCfg,
        rerankConfig: rerankCfg,
        embeddingConfig: embCfg,
      }),
    )
  })

  it("covers slicePrioritizedCharacterStates blank render, sorting tiebreakers, blank single line, head truncation, tieredSlice without buildSession, and no-gap all-retained temporal read", async () => {
    // 1. chapterNumber 指定且所有角色均满足 lastUpdatedChapter < beforeChapter -> 无 gap (L634 false) + 渲染全空白返回 "" (L548)
    const c1 = makeCharState("林渊", { lastUpdatedChapter: 1 })
    mocks.loadCharacterStates.mockResolvedValueOnce({ lastUpdated: "t", characters: [c1] })
    mocks.characterStatesToContextText.mockReturnValueOnce("   ")
    const gaps1: string[] = []
    expect(
      await fallbackCharacterStatesDataSource.load(
        makeCtx({ chapterNumber: 5, recordGap: (r) => gaps1.push(r) }),
      ),
    ).toBe("")
    expect(gaps1).toEqual([])

    // 2. fullText > 3000，触发 protagonist / taskMentioned / non-finite recency / alive tiebreaker / blank line skip / tieredSlice (无 buildSession)
    const protagonist = makeCharState("主角", { lastSeenChapter: Number.NaN, lastUpdatedChapter: Number.NaN })
    const deadPeer = makeCharState("甲死", { lastUpdatedChapter: 2, isAlive: false })
    const alivePeer = makeCharState("乙活", { lastUpdatedChapter: 2, isAlive: true })
    const blankPeer = makeCharState("丙空", { lastUpdatedChapter: 1 })
    const store: CharacterStateStore = {
      lastUpdated: "t",
      characters: [protagonist, deadPeer, alivePeer, blankPeer],
    }
    mocks.loadCharacterStates.mockResolvedValueOnce(store)
    mocks.characterStatesToContextText.mockImplementation((input) => {
      if (input.characters.length > 1) return "X".repeat(3200)
      const name = input.characters[0]?.characterName ?? ""
      if (name === "丙空") return "   "
      return `${name}:${"A".repeat(1200)}`
    })
    const sliced = await fallbackCharacterStatesDataSource.load(
      makeCtx({ chapterNumber: undefined, task: undefined as unknown as string }),
    )
    expect(sliced).toContain("主角:")
    expect(sliced).toContain("乙活:")
    expect(sliced).not.toContain("甲死:")

    // 3. 首位优先角色单行超过 3000 字符 -> 保底头截断 (L586-591)；重名主角条目触发 a.isProtagonist ? -1 : 1 真分支 (L570)
    mocks.loadCharacterStates.mockResolvedValueOnce({
      lastUpdated: "t",
      characters: [protagonist, deadPeer, makeCharState("主角", { lastUpdatedChapter: 1 })],
    })
    mocks.characterStatesToContextText.mockReturnValue("P".repeat(3500))
    const headTrunc = await fallbackCharacterStatesDataSource.load(makeCtx({ chapterNumber: undefined }))
    expect(headTrunc).toHaveLength(3000)
  })

  it("covers storySimulationBindingDataSource invalid chapter, unmatched allocation, missing node, minimal node fields, and loadFrameworks catch", async () => {
    const binding = {
      frameworkId: "fw-1",
      frameworkTitle: "起承转合框架",
      chapterAllocation: [{ startChapter: 1, endChapter: 5, nodeIndex: 0, nodeTitle: "开端" }],
    } as unknown as FrameworkBinding

    // chapterNumber <= 0 -> L954-955
    mocks.loadBinding.mockResolvedValueOnce(binding)
    expect(await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 0 }))).toBe("")

    // 未命中任何分配区间 -> L960
    mocks.loadBinding.mockResolvedValueOnce(binding)
    expect(await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 99 }))).toBe("")

    // fw 存在但 node 未找到 -> L968 false
    mocks.loadBinding.mockResolvedValueOnce(binding)
    mocks.loadFrameworks.mockResolvedValueOnce([{ id: "fw-1", nodes: [] } as unknown as StoryFramework])
    const noNode = await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 2 }))
    expect(noNode).toContain("起承转合框架")
    expect(noNode).not.toContain("故事阶段")

    // node 存在但所有可选字段为空 -> L975-978 false 分支
    mocks.loadBinding.mockResolvedValueOnce(binding)
    mocks.loadFrameworks.mockResolvedValueOnce([
      {
        id: "fw-1",
        nodes: [{ index: 0, phase: "起", title: "初遇", coreConflict: "误会", involvedCharacters: [], goal: "", causeFromPrev: "", expectedOutcome: "" }],
      } as unknown as StoryFramework,
    ])
    const minNode = await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 2 }))
    expect(minNode).toContain("核心冲突：误会")
    expect(minNode).not.toContain("涉及角色")

    // loadFrameworks 抛错 -> 降级保留基础指引 (L984)
    mocks.loadBinding.mockResolvedValueOnce(binding)
    mocks.loadFrameworks.mockRejectedValueOnce(new Error("fw disk err"))
    const errFw = await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 2 }))
    expect(errFw).toContain("章节分配：第1-5章")

    // loadBranchCanonBindings 抛错 -> warn + fallback [] (L1050-1051)
    mocks.loadBinding.mockResolvedValueOnce(binding)
    mocks.loadBranchCanonBindings.mockRejectedValueOnce(new Error("branch read err"))
    mocks.loadFrameworks.mockResolvedValueOnce([{ id: "fw-1", nodes: [] } as unknown as StoryFramework])
    expect(await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 2 }))).toContain("起承转合框架")

    // branchBindingStale -> warn + still returns guidance (L1059)
    mocks.loadBinding.mockResolvedValueOnce(binding)
    mocks.loadBranchCanonBindings.mockResolvedValueOnce([
      {
        frameworkId: "fw-1",
        frameworkUpdatedAt: "2020-01-01T00:00:00.000Z",
        nodeIndex: 0,
        branchId: "b1",
        boundAt: "2020-01-01T00:00:00.000Z",
      },
    ])
    mocks.loadFrameworks.mockResolvedValueOnce([
      { id: "fw-1", updatedAt: "2026-01-01T00:00:00.000Z", nodes: [] } as unknown as StoryFramework,
    ])
    expect(await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 2 }))).toContain("起承转合框架")

    // frameworkBindingStale -> blocked returns "" (L1055)
    mocks.loadBinding.mockResolvedValueOnce({
      ...binding,
      frameworkSignature: "stale-sig-00000000",
    } as unknown as FrameworkBinding)
    mocks.loadFrameworks.mockResolvedValueOnce([
      { id: "fw-1", updatedAt: "2026-01-01T00:00:00.000Z", nodes: [] } as unknown as StoryFramework,
    ])
    expect(await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 2 }))).toBe("")

    // bound framework missing when frameworks.length > 0 -> blocked returns "" (L1074)
    mocks.loadBinding.mockResolvedValueOnce(binding)
    mocks.loadFrameworks.mockResolvedValueOnce([{ id: "fw-other", nodes: [] } as unknown as StoryFramework])
    expect(await storySimulationBindingDataSource.load(makeCtx({ chapterNumber: 2 }))).toBe("")
  })

  it("covers segmentSummariesDataSource beforeChapter undefined, loadOutlineModel catch (L1031), multi-volume model aggregation, overlapping getChapterVolumes, and outer catch", async () => {
    // 1. chapterNumber < 1 -> beforeChapter undefined (L1022)
    expect(await segmentSummariesDataSource.load(makeCtx({ chapterNumber: 0 }))).toBe("formatted-seg")
    expect(mocks.formatSegmentSummariesForContext).toHaveBeenLastCalledWith(
      expect.anything(),
      { beforeChapter: undefined },
    )

    // 2. loadOutlineModel 抛错 -> 命中 L1031 catch -> 回退 getChapterVolumes 多卷重叠 + 缺 chapterRangeEnd (L1069/L1070)
    mocks.loadOutlineModel.mockRejectedValueOnce(new Error("outline corrupt"))
    mocks.getChapterVolumes.mockResolvedValueOnce([
      { volumeNumber: 3, chapterRangeEnd: 12 },
      { volumeNumber: 2, chapterRangeEnd: undefined },
    ])
    await segmentSummariesDataSource.load(makeCtx({ chapterNumber: 4 }))
    expect(mocks.formatSegmentSummariesForContext).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        beforeChapter: 4,
        beforeVolume: 2,
        volumeEndChapters: { 3: 12 },
        arcEndChapters: {},
      },
    )

    // 3. loadOutlineModel 返回含空卷、非递增章号、重复卷号、chapter arc 与 volume arc 的完整模型 (L1037-1060)
    const model = {
      volumes: [
        { number: 1, chapters: [] },
        {
          number: 3,
          arc: " 东海篇 ",
          chapters: [
            { chapter: 5, arc: " 东海篇 " },
            { chapter: 3 },
            { chapter: 4, arc: "东海篇" },
          ],
        },
        {
          number: 2,
          arc: "",
          chapters: [{ chapter: 4, arc: "南荒篇" }],
        },
        {
          number: 3,
          arc: "东海篇",
          chapters: [{ chapter: 6 }],
        },
        {
          number: 4,
          arc: "北海篇",
          chapters: [{ chapter: 7 }],
        },
      ],
    } as unknown as OutlineModel
    mocks.loadOutlineModel.mockResolvedValueOnce({ model })
    await segmentSummariesDataSource.load(makeCtx({ chapterNumber: 4 }))
    expect(mocks.getChapterVolumes).toHaveBeenCalledTimes(1)
    expect(mocks.formatSegmentSummariesForContext).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        beforeChapter: 4,
        beforeVolume: 2,
        volumeEndChapters: { 2: 4, 3: 6, 4: 7 },
        arcEndChapters: { 东海篇: 6, 南荒篇: 4, 北海篇: 7 },
      },
    )

    // 4. loadSegmentSummaries 抛错 -> 记录 gap 返回 "" (L1085-1087)
    mocks.loadSegmentSummaries.mockRejectedValueOnce(new Error("seg read err"))
    const gaps: string[] = []
    expect(
      await segmentSummariesDataSource.load(makeCtx({ chapterNumber: 4, recordGap: (r) => gaps.push(r) })),
    ).toBe("")
    expect(gaps).toEqual(["segmentSummaries"])
  })

  it("Round 3: covers BuildReadCache branches across fallback sources, unnumbered summary candidates, and empty draftSummaryLine", async () => {
    const cache = createBuildReadCache()
    const cachedCtx = makeCtx({ chapterNumber: 3 })
    attachBuildReadCache(cachedCtx, cache)

    mocks.searchWiki.mockImplementation(async (_pp, query: string) => {
      if (query === "type:chapter") {
        return [
          { path: "E:/Novel/wiki/chapters/notes.md", title: "notes" },
          { path: "E:/Novel/wiki/chapters/chapter-009.md", title: "future" },
          { path: "E:/Novel/wiki/chapters/chapter-002.md", title: "ch2" },
        ]
      }
      return [{ path: `E:/Novel/wiki/${encodeURIComponent(query)}.md`, title: query }]
    })
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.includes("draft.md")) return "---\nchapter_number: 2\n---\n   \n"
      if (p.endsWith("notes.md")) return "随笔无 frontmatter"
      if (p.endsWith("chapter-009.md")) return "---\nchapter_number: 9\nstatus: draft\n---\n未来章节"
      return "cached-content"
    })
    const sums = await fallbackRecentSummariesDataSource.load(cachedCtx)
    expect(sums).toEqual([])
    expect(await fallbackForeshadowingStatesDataSource.load(cachedCtx)).toContain("cached-content")
    expect(await fallbackTimelineDataSource.load(cachedCtx)).toContain("cached-content")
    expect(await relatedSettingsDataSource.load(cachedCtx)).toContain("cached-content")
    expect(await canonRulesDataSource.load(cachedCtx)).toContain("cached-content")
    mocks.buildWritingStyleContext.mockResolvedValueOnce("")
    expect(await writingStyleDataSource.load(cachedCtx)).toContain("cached-content")
  })
})
