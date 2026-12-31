import { beforeEach, describe, expect, it, vi } from "vitest"

import { DEFAULT_NOVEL_CONFIG, type EmbeddingConfig, type LlmConfig, type NovelConfig } from "@/stores/wiki-store"
import type { ChapterSnapshot } from "./chapter-ingest"
import { PROJECTION_REGISTRY, type ProjectionStatusLedger } from "../projection-status-ledger"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<() => Promise<string>>(),
  writeSnapshotToWiki: vi.fn<() => Promise<void>>(),
  writePatchFieldsToWiki: vi.fn<() => Promise<void>>(),
  generateCommunitySummaries: vi.fn<(...args: unknown[]) => Promise<void>>(),
  appendProjectionAuditEntry: vi.fn<() => Promise<void>>(),
  setCommunitySummaryError: vi.fn<(msg: string | null) => void>(),
  resolveNovelModel: vi.fn<(llm: LlmConfig, novel: NovelConfig, task: string) => LlmConfig>(),
  hasUsableLlm: vi.fn<(cfg: LlmConfig) => boolean>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...orig,
    readFile: (...args: unknown[]) => mocks.readFile(...(args as [])),
  }
})

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: (cfg: LlmConfig) => mocks.hasUsableLlm(cfg),
}))

vi.mock("../tools/model-resolver", () => ({
  resolveNovelModel: (llm: LlmConfig, novel: NovelConfig, task: string) =>
    mocks.resolveNovelModel(llm, novel, task),
}))

vi.mock("../graph-adapter", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../graph-adapter")>()
  return {
    ...orig,
    writeSnapshotToWiki: (...args: unknown[]) => mocks.writeSnapshotToWiki(...(args as [])),
    writePatchFieldsToWiki: (...args: unknown[]) => mocks.writePatchFieldsToWiki(...(args as [])),
  }
})

vi.mock("../memory/community-summary", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../memory/community-summary")>()
  return {
    ...orig,
    generateCommunitySummaries: (...args: unknown[]) => mocks.generateCommunitySummaries(...args),
  }
})

vi.mock("../projection-status-ledger", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../projection-status-ledger")>()
  return {
    ...orig,
    PROJECTION_REGISTRY: {},
    appendProjectionAuditEntry: (...args: unknown[]) => mocks.appendProjectionAuditEntry(...(args as [])),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...orig,
    useWikiStore: {
      getState: () => ({
        setCommunitySummaryError: mocks.setCommunitySummaryError,
        providerConfigs: {},
        defaultLlmModel: "",
        aiChatModel: "",
      }),
    },
  }
})

import { runIngestProjections, type RunIngestProjectionsParams } from "./chapter-ingest-projections"

const DISABLED_EMB: EmbeddingConfig = {
  enabled: false,
  endpoint: "",
  apiKey: "",
  model: "",
}

function makeSnapshot(chapterNumber = 5): ChapterSnapshot {
  return {
    chapterId: `chapter-${String(chapterNumber).padStart(3, "0")}`,
    chapterNumber,
    chapterTitle: `第${chapterNumber}章`,
    summary: "测试章节摘要",
    characters: [],
    locations: [],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: [],
    timelineEvents: [],
    conflicts: [],
    endingHook: "",
    graphNodes: [],
    graphEdges: [],
    entityIsNew: {},
    validationWarnings: [],
  } as unknown as ChapterSnapshot
}

function makeParams(overrides: Partial<RunIngestProjectionsParams> = {}): {
  params: RunIngestProjectionsParams
  savedLedgers: ProjectionStatusLedger[]
} {
  const savedLedgers: ProjectionStatusLedger[] = []
  const novelConfig: NovelConfig = {
    ...DEFAULT_NOVEL_CONFIG,
    communitySummaryEnabled: true,
    communitySummaryInterval: 5,
    communitySummaryAsync: false,
  }
  const llmConfig: LlmConfig = {
    provider: "openai",
    apiKey: "",
    model: "",
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 128_000,
  }
  const params: RunIngestProjectionsParams = {
    pp: "/proj",
    chapterPath: "/proj/wiki/chapters/chapter-005.md",
    chapterNo: 5,
    content: "测试正文",
    fm: { title: "第5章" },
    snapshot: makeSnapshot(5),
    embCfg: DISABLED_EMB,
    llmConfig,
    novelConfig,
    options: {},
    exportStructuredMemoryToWiki: vi.fn(async () => []),
    syncSnapshotToMemory: vi.fn(async () => ({
      writtenEntityPaths: [],
      memoryPagePaths: [],
      memorySyncedAt: "2026-11-26T00:00:00.000Z",
      failedProjections: [],
      driftSuspected: [],
    })),
    saveProjectionLedgerWithSingleRetry: vi.fn(async (_pp, ledger) => {
      savedLedgers.push(ledger)
      return true
    }),
    ...overrides,
  }
  return { params, savedLedgers }
}

describe("chapter-ingest-projections — zero-LLM community_summary guard", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.readFile.mockResolvedValue("{}")
    mocks.writeSnapshotToWiki.mockResolvedValue(undefined)
    mocks.writePatchFieldsToWiki.mockResolvedValue(undefined)
    mocks.generateCommunitySummaries.mockResolvedValue(undefined)
    mocks.appendProjectionAuditEntry.mockResolvedValue(undefined)
    mocks.resolveNovelModel.mockImplementation((llm) => llm)
    mocks.hasUsableLlm.mockReturnValue(false)
  })

  it("未配置可用摘要模型（hasUsableLlm=false）时静默跳过 community_summary：不调 LLM、不抛错、不污染 ledger", async () => {
    const onCommunitySummaryError = vi.fn()
    const { params, savedLedgers } = makeParams({
      options: { onCommunitySummaryError },
    })

    const result = await runIngestProjections(params)

    expect(mocks.resolveNovelModel).toHaveBeenCalledWith(params.llmConfig, params.novelConfig, "summary")
    expect(mocks.resolveNovelModel).toHaveBeenCalledWith(params.llmConfig, params.novelConfig, "extract")
    expect(mocks.hasUsableLlm).toHaveBeenCalledTimes(2)
    expect(mocks.generateCommunitySummaries).not.toHaveBeenCalled()
    expect(onCommunitySummaryError).not.toHaveBeenCalled()
    expect(mocks.setCommunitySummaryError).not.toHaveBeenCalled()
    expect(result.failedProjections).not.toContain("community_summary")
    expect(result.pendingProjections).not.toContain("community_summary")
    expect(result.committedProjections).not.toContain("community_summary")
    expect(result.finalizeAwaitedCommunitySummary).toBeUndefined()
    // 账本中不得残留 failed 或 pending 的 community_summary 记录
    expect(savedLedgers).toHaveLength(1)
    expect(savedLedgers[0]?.chapters["5"]?.community_summary).toBeUndefined()
  })

  it("async/awaitCommunitySummary 模式下未配置可用模型同样干净跳过（不写入 pending 也不返回 finalize 回调）", async () => {
    const { params, savedLedgers } = makeParams({
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        communitySummaryEnabled: true,
        communitySummaryInterval: 5,
        communitySummaryAsync: true,
      },
      options: { awaitCommunitySummary: true },
    })

    const result = await runIngestProjections(params)

    expect(mocks.generateCommunitySummaries).not.toHaveBeenCalled()
    expect(result.pendingProjections).toEqual([])
    expect(result.failedProjections).toEqual([])
    expect(result.finalizeAwaitedCommunitySummary).toBeUndefined()
    expect(savedLedgers[0]?.chapters["5"]?.community_summary).toBeUndefined()
  })

  it("配置了可用摘要模型（hasUsableLlm=true）时正常执行 community_summary 并记账 committed", async () => {
    const resolvedSummaryCfg: LlmConfig = {
      provider: "openai",
      apiKey: "sk-summary-ok",
      model: "gpt-4o-mini",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
    }
    mocks.resolveNovelModel.mockReturnValue(resolvedSummaryCfg)
    mocks.hasUsableLlm.mockReturnValue(true)

    const { params, savedLedgers } = makeParams({
      llmConfig: resolvedSummaryCfg,
    })

    const result = await runIngestProjections(params)

    expect(mocks.resolveNovelModel).toHaveBeenCalledWith(params.llmConfig, params.novelConfig, "summary")
    expect(mocks.resolveNovelModel).not.toHaveBeenCalledWith(params.llmConfig, params.novelConfig, "extract")
    expect(mocks.hasUsableLlm).toHaveBeenCalledWith(resolvedSummaryCfg)
    expect(mocks.generateCommunitySummaries).toHaveBeenCalledTimes(1)
    // 摘要模型本身可用时，保持原 novelConfig 对象引用不变
    expect(mocks.generateCommunitySummaries.mock.calls[0]?.[2]).toBe(params.novelConfig)
    expect(result.committedProjections).toContain("community_summary")
    expect(result.failedProjections).not.toContain("community_summary")
    expect(savedLedgers[0]?.chapters["5"]?.community_summary?.status).toBe("committed")
  })

  it("Golden Hybrid 回退：summary 模型不可用但 extract 模型可用时透传 effectiveNovelConfig.summaryModel 执行社区摘要", async () => {
    const unusableSummaryCfg: LlmConfig = {
      provider: "openai",
      apiKey: "",
      model: "",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
    }
    const usableExtractCfg: LlmConfig = {
      provider: "openai",
      apiKey: "sk-extract-ok",
      model: "deepseek-chat",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
    }
    mocks.resolveNovelModel.mockImplementation((_llm, _novel, task) =>
      task === "extract" ? usableExtractCfg : unusableSummaryCfg,
    )
    mocks.hasUsableLlm.mockImplementation((cfg) => cfg.apiKey === "sk-extract-ok")

    const { params, savedLedgers } = makeParams({
      llmConfig: unusableSummaryCfg,
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        communitySummaryEnabled: true,
        communitySummaryInterval: 5,
        communitySummaryAsync: false,
        summaryModel: "",
        extractModel: "  deepseek/deepseek-chat  ",
      },
    })

    const result = await runIngestProjections(params)

    expect(mocks.resolveNovelModel).toHaveBeenCalledWith(params.llmConfig, params.novelConfig, "summary")
    expect(mocks.resolveNovelModel).toHaveBeenCalledWith(params.llmConfig, params.novelConfig, "extract")
    expect(mocks.generateCommunitySummaries).toHaveBeenCalledTimes(1)
    const passedNovelConfig = mocks.generateCommunitySummaries.mock.calls[0]?.[2] as NovelConfig
    expect(passedNovelConfig).not.toBe(params.novelConfig)
    expect(passedNovelConfig.summaryModel).toBe("deepseek/deepseek-chat")
    // 不原地修改入参 novelConfig
    expect(params.novelConfig.summaryModel).toBe("")
    expect(result.committedProjections).toContain("community_summary")
    expect(result.failedProjections).not.toContain("community_summary")
    expect(savedLedgers[0]?.chapters["5"]?.community_summary?.status).toBe("committed")
  })

  it("配置了可用摘要模型且 awaitCommunitySummary=true 时正确走 pending -> finalize committed", async () => {
    const usableCfg: LlmConfig = {
      provider: "openai",
      apiKey: "sk-summary-ok",
      model: "gpt-4o-mini",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
    }
    mocks.resolveNovelModel.mockReturnValue(usableCfg)
    mocks.hasUsableLlm.mockReturnValue(true)

    const { params } = makeParams({
      llmConfig: usableCfg,
      options: { awaitCommunitySummary: true },
    })

    const result = await runIngestProjections(params)

    expect(result.pendingProjections).toEqual(["community_summary"])
    expect(typeof result.finalizeAwaitedCommunitySummary).toBe("function")
    const finalResult = await result.finalizeAwaitedCommunitySummary!()
    expect(mocks.generateCommunitySummaries).toHaveBeenCalledTimes(1)
    expect(finalResult.committedProjections).toContain("community_summary")
    expect(finalResult.failedProjections).not.toContain("community_summary")
    expect(finalResult.pendingProjections).toEqual([])
  })

  it("Issue #183.3: 仅 driftSuspected 非空时记结构化告警并透出漂移文件名，不误判 sync_snapshot_to_memory 失败", async () => {
    const { logger } = await import("@/lib/utils")
    const warnSpy = vi.spyOn(logger, "warn")
    const { params, savedLedgers } = makeParams({
      syncSnapshotToMemory: vi.fn(async () => ({
        writtenEntityPaths: [],
        memoryPagePaths: [],
        memorySyncedAt: "2026-12-29T00:00:00.000Z",
        failedProjections: [],
        driftSuspected: ["character-states.json", "foreshadowing-tracker.json"],
      })),
    })

    const result = await runIngestProjections(params)

    expect(result.failedProjections).toEqual([])
    expect(result.committedProjections).toContain("sync_snapshot_to_memory")
    expect(result.driftSuspected).toEqual(["character-states.json", "foreshadowing-tracker.json"])
    expect(savedLedgers[0]?.chapters["5"]?.sync_snapshot_to_memory?.status).toBe("committed")
    expect(warnSpy).toHaveBeenCalledWith(
      "Chapter Ingest",
      expect.stringContaining("character-states.json, foreshadowing-tracker.json"),
      expect.objectContaining({
        chapter: 5,
        driftSuspected: ["character-states.json", "foreshadowing-tracker.json"],
      }),
    )
    warnSpy.mockRestore()
  })

  it("Issue #183.3: failedProjections 非空时硬失败并在账本错误中列出具体失败投影名", async () => {
    const { params, savedLedgers } = makeParams({
      syncSnapshotToMemory: vi.fn(async () => ({
        writtenEntityPaths: [],
        memoryPagePaths: [],
        memorySyncedAt: "2026-12-29T00:00:00.000Z",
        failedProjections: ["graph_entity_pages", "cognition"],
        driftSuspected: ["character-states.json"],
      })),
    })

    const result = await runIngestProjections(params)

    expect(result.failedProjections).toEqual(
      expect.arrayContaining(["graph_entity_pages", "cognition", "sync_snapshot_to_memory"]),
    )
    expect(result.driftSuspected).toEqual(["character-states.json"])
    const syncCell = savedLedgers[0]?.chapters["5"]?.sync_snapshot_to_memory
    expect(syncCell?.status).toBe("failed")
    expect(syncCell?.last_error).toContain("graph_entity_pages, cognition")
  })

  it("Issue #207-2 & #208-2: 历史旧章重摄取触发升序重放；回忆/番外模式跳过全部头态写口并透传 timelineMode", async () => {
    // 1) 历史重摄取走 foldFromSnapshot + preserveManualOverlay
    const foldFromSnapshot = vi.fn((snaps: ChapterSnapshot[]) => ({ count: snaps.length }))
    const preserveManualOverlay = vi.fn((_live: unknown, replayed: unknown) => ({ ...(replayed as object), keptManual: true }))
    const saveStore = vi.fn(async () => {})
    const applyToStore = vi.fn()
    PROJECTION_REGISTRY.foreshadow = {
      category: "fold_rebuildable",
      rebuildable: true,
      file: "foreshadowing-tracker.json",
      load: vi.fn(async () => ({ items: [] })),
      createEmpty: () => ({ items: [] }),
      applyToStore,
      foldFromSnapshot,
      preserveManualOverlay,
      save: saveStore,
    }
    const syncSpy = vi.fn(async () => ({
      writtenEntityPaths: [],
      memoryPagePaths: [],
      memorySyncedAt: "2026-07-01T00:00:00.000Z",
      driftSuspected: [],
      failedProjections: [],
    }))
    const histSnaps = [makeSnapshot(5), makeSnapshot(10)]
    try {
      await runIngestProjections(
        makeParams({
          syncSnapshotToMemory: syncSpy,
          loadHistoricalReplaySnapshots: async () => histSnaps,
        }).params,
      )
      expect(foldFromSnapshot).toHaveBeenCalledWith(histSnaps, expect.any(Object))
      expect(preserveManualOverlay).toHaveBeenCalledTimes(1)
      expect(saveStore).toHaveBeenCalledWith("/proj", { count: 2, keptManual: true })
      expect(applyToStore).not.toHaveBeenCalled()

      // 2) 回忆模式（frontmatter timelineMode: flashback）：跳过 graph_entity_pages / graph_entity_patch_fields 与主线头态投影，透传 { timelineMode: "flashback" }
      mocks.writeSnapshotToWiki.mockClear()
      mocks.writePatchFieldsToWiki.mockClear()
      saveStore.mockClear()
      syncSpy.mockClear()
      await runIngestProjections(
        makeParams({
          fm: { timelineMode: "flashback" },
          syncSnapshotToMemory: syncSpy,
        }).params,
      )
      expect(mocks.writeSnapshotToWiki).not.toHaveBeenCalled()
      expect(mocks.writePatchFieldsToWiki).not.toHaveBeenCalled()
      expect(saveStore).not.toHaveBeenCalled()
      expect(syncSpy).toHaveBeenCalledWith(
        "/proj",
        expect.objectContaining({ timelineMode: "flashback" }),
        { timelineMode: "flashback" },
      )
    } finally {
      delete PROJECTION_REGISTRY.foreshadow
    }
  })

  it("Issue #215-1: 走 resolveNovelCommunitySummary 嵌套 communitySummary.async=true 时不等待社区摘要即返回", async () => {
    const usableCfg: LlmConfig = {
      provider: "openai",
      apiKey: "sk-summary-ok",
      model: "gpt-4o-mini",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
    }
    mocks.resolveNovelModel.mockReturnValue(usableCfg)
    mocks.hasUsableLlm.mockReturnValue(true)
    let releaseSummary!: () => void
    mocks.generateCommunitySummaries.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        releaseSummary = resolve
      }),
    )

    const nestedOnlyConfig: NovelConfig = {
      ...DEFAULT_NOVEL_CONFIG,
      communitySummary: { enabled: true, interval: 5, async: true },
    }
    delete (nestedOnlyConfig as unknown as Record<string, unknown>).communitySummaryAsync

    const { params } = makeParams({
      llmConfig: usableCfg,
      novelConfig: nestedOnlyConfig,
      options: {},
    })

    const result = await runIngestProjections(params)
    expect(result.pendingProjections).toEqual(["community_summary"])
    expect(result.finalizeAwaitedCommunitySummary).toBeUndefined()
    expect(result.failedProjections).toEqual([])
    await vi.waitFor(() => expect(mocks.generateCommunitySummaries).toHaveBeenCalledTimes(1))
    releaseSummary()
  })
})
