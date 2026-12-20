// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-review.spec — 审改、改稿影响面、跟进队列、记忆扫库、
 * 整书质量门批处理（严格 Draft-first）与去 AI 味规则域总管确定性单测。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type {
  BookOptimizationDraftArtifact,
  BookOptimizationPreflightReport,
  BookOptimizationProgress,
  BookOptimizationState,
  BookOptimizationSummary,
} from "../book-optimization"
import type { CanonFact } from "../canon/canon-graph-client"
import type { DeAiSkillConfig } from "../de-ai/de-ai-skill-library"
import {
  registerNovelHostPorts,
  resetNovelHostPortsForTest,
  type NovelWikiStatePort,
} from "../host-port"
import {
  cancelStewardJob,
  getStewardJob,
  resetStewardJobs,
  startStewardJob,
} from "./main-control-job-hub"
import {
  REVIEW_IMPACT_STUDIO_ACTION_TIERS,
  createReviewImpactStudioTool,
} from "./main-control-steward-review"
import { CorruptBatchDraftArtifactError } from "../memory/snapshot-scanner"

const hoisted = vi.hoisted(() => ({
  readFile: vi.fn(),
  findChapterFileByNumber: vi.fn(),
  queryCanonEdges: vi.fn(),
  loadForeshadowingTracker: vi.fn(),
  loadSubplotBoard: vi.fn(),
  loadCharacterStates: vi.fn(),
  loadNovelSessionStatus: vi.fn(),
  listChapterDrafts: vi.fn(),
  loadBookOptimizationState: vi.fn(),
  listBookOptimizationDrafts: vi.fn(),
  runBookOptimizationPreflight: vi.fn(),
  runBookOptimization: vi.fn(),
  createFsRunEventLedgerStoreDeps: vi.fn(() => ({})),
  loadRunEventLedgerStore: vi.fn(),
  readLatestGateRunGroup: vi.fn(),
  scanSnapshotBackfill: vi.fn(),
  scanFinalChapterBackfill: vi.fn(),
  loadBatchDraftArtifact: vi.fn(),
  loadDeAiSkillConfig: vi.fn(),
  saveDeAiSkillConfig: vi.fn(),
  createBlankOverride: null as ((config: DeAiSkillConfig) => DeAiSkillConfig) | null,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: hoisted.readFile }
})

vi.mock("../chapter/chapter-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-utils")>()
  return { ...actual, findChapterFileByNumber: hoisted.findChapterFileByNumber }
})

vi.mock("../canon/canon-graph-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-graph-client")>()
  return { ...actual, queryCanonEdges: hoisted.queryCanonEdges }
})

vi.mock("../planning/foreshadowing-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/foreshadowing-tracker")>()
  return { ...actual, loadForeshadowingTracker: hoisted.loadForeshadowingTracker }
})

vi.mock("../planning/subplot-board", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/subplot-board")>()
  return { ...actual, loadSubplotBoard: hoisted.loadSubplotBoard }
})

vi.mock("../character/character-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-state")>()
  return { ...actual, loadCharacterStates: hoisted.loadCharacterStates }
})

vi.mock("../novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-session-status")>()
  return { ...actual, loadNovelSessionStatus: hoisted.loadNovelSessionStatus }
})

vi.mock("../chapter/draft-manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/draft-manager")>()
  return { ...actual, listChapterDrafts: hoisted.listChapterDrafts }
})

vi.mock("../book-optimization", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../book-optimization")>()
  return {
    ...actual,
    loadBookOptimizationState: hoisted.loadBookOptimizationState,
    listBookOptimizationDrafts: hoisted.listBookOptimizationDrafts,
    runBookOptimizationPreflight: hoisted.runBookOptimizationPreflight,
    runBookOptimization: hoisted.runBookOptimization,
  }
})

vi.mock("../pipeline/run-event-ledger-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/run-event-ledger-store")>()
  return {
    ...actual,
    createFsRunEventLedgerStoreDeps: hoisted.createFsRunEventLedgerStoreDeps,
    loadRunEventLedgerStore: hoisted.loadRunEventLedgerStore,
  }
})

vi.mock("../chapter/deep-chapter-gate-evidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/deep-chapter-gate-evidence")>()
  return { ...actual, readLatestGateRunGroup: hoisted.readLatestGateRunGroup }
})

vi.mock("../memory/snapshot-scanner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/snapshot-scanner")>()
  return {
    ...actual,
    scanSnapshotBackfill: hoisted.scanSnapshotBackfill,
    scanFinalChapterBackfill: hoisted.scanFinalChapterBackfill,
    loadBatchDraftArtifact: hoisted.loadBatchDraftArtifact,
  }
})

vi.mock("../de-ai/de-ai-skill-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/de-ai-skill-library")>()
  return {
    ...actual,
    loadDeAiSkillConfig: hoisted.loadDeAiSkillConfig,
    saveDeAiSkillConfig: hoisted.saveDeAiSkillConfig,
    createBlankProjectDeAiSkill: (config: DeAiSkillConfig, now?: number) =>
      hoisted.createBlankOverride
        ? hoisted.createBlankOverride(config)
        : actual.createBlankProjectDeAiSkill(config, now),
  }
})

const TEST_LLM: LlmConfig = {
  provider: "openai",
  model: "gpt-review-test",
  apiKey: "sk-review-test",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

const TEST_NOVEL_CONFIG: NovelConfig = {
  ...DEFAULT_NOVEL_CONFIG,
  chapterTargetChars: 3500,
}

function makeBaseDeAiConfig(): DeAiSkillConfig {
  return {
    defaultSkillId: "built-in:comprehensive",
    disabledSkillIds: ["built-in:dialogue-natural"],
    projectSkills: [
      {
        id: "project:custom-1",
        name: "仙侠去模板",
        description: "压缩套话",
        content: "禁止出现仿佛、宛如连续堆砌。",
        source: "project",
        createdAt: 1000,
        updatedAt: 1000,
      },
    ],
    builtInSkillOverrides: [],
  } as unknown as DeAiSkillConfig
}

function makeWikiState(overrides: Partial<NovelWikiStatePort> = {}): NovelWikiStatePort {
  return {
    project: { id: "p1", name: "测试书", path: "/proj" },
    activeView: "reviewCenter",
    fileTree: [],
    selectedFile: null,
    fileContent: "",
    dataVersion: 1,
    chatDockPosition: "right",
    focusMode: false,
    theme: "light",
    uiFontSizeScale: 1,
    aiChatModel: "",
    defaultLlmModel: "",
    offlineMode: false,
    novelMode: true,
    outputLanguage: "zh-CN",
    llmConfig: TEST_LLM,
    embeddingConfig: {
      provider: "none",
      model: "",
      apiKey: "",
      ollamaUrl: "",
      customEndpoint: "",
    },
    rerankConfig: {
      enabled: false,
      provider: "none",
      model: "",
      apiKey: "",
      endpoint: "",
      topK: 10,
    },
    searchApiConfig: {
      provider: "none",
      apiKey: "",
      endpoint: "",
    },
    multimodalConfig: {
      enabled: false,
      provider: "none",
      model: "",
      apiKey: "",
      endpoint: "",
    },
    proxyConfig: { enabled: false, url: "" },
    scheduledImportConfig: { enabled: false, intervalMinutes: 60 },
    sourceWatchConfig: { enabled: false },
    novelConfig: TEST_NOVEL_CONFIG,
    revisionFeedbackWindowConfig: { enabled: true, maxEntries: 10 },
    providerConfigs: {},
    mcpConfig: null,
    reviewRun: null,
    reviewRunAbortController: null,
    thrilSoftGateAcknowledgedByChapter: {},
    setFileTree: vi.fn(),
    setActiveView: vi.fn(),
    setSelectedFile: vi.fn(),
    setFileContent: vi.fn(),
    setChatDockPosition: vi.fn(),
    setFocusMode: vi.fn(),
    setTheme: vi.fn(),
    setUiFontSizeScale: vi.fn(),
    setOfflineMode: vi.fn(),
    setDefaultLlmModel: vi.fn(),
    setAiChatModel: vi.fn(),
    setScheduledImportConfig: vi.fn(),
    setNovelConfig: vi.fn(),
    setCommunitySummaryError: vi.fn(),
    setReviewRun: vi.fn(),
    finishReviewRun: vi.fn(),
    bumpDataVersion: vi.fn(),
    ...overrides,
  } as unknown as NovelWikiStatePort
}

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.createBlankOverride = null
  resetNovelHostPortsForTest()
  resetStewardJobs()
})

afterEach(() => {
  resetStewardJobs()
  resetNovelHostPortsForTest()
})

describe("main-control-steward-review 基础契约、权限与预览", () => {
  it("暴露 16 个动作风险分层、默认参数校验、预览优先级与顶层异常捕获", async () => {
    expect(Object.keys(REVIEW_IMPACT_STUDIO_ACTION_TIERS)).toHaveLength(16)

    const defaultTool = createReviewImpactStudioTool("/proj")
    expect(defaultTool.name).toBe("review_impact_studio")
    expect(defaultTool.permission).toBe("confirm")
    expect(defaultTool.resolvePermission?.({})).toBe("confirm")
    expect(defaultTool.resolvePermission?.({ action: "start_book_optimization_job" })).toBe("confirm")
    expect(defaultTool.resolvePermission?.({ action: "update_anti_ai_rule", operation: "update" })).toBe("confirm")

    const autoTool = createReviewImpactStudioTool("/proj", { autonomyMode: "high_autonomy" })
    expect(autoTool.resolvePermission?.({ action: "start_book_optimization_job", forceFresh: true })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "start_book_optimization_job", forceFresh: false })).toBe("auto")
    expect(autoTool.resolvePermission?.({ action: "update_anti_ai_rule", operation: "DELETE" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "update_anti_ai_rule", operation: "update" })).toBe("auto")

    // generatePreview 各目标槽位优先级与 confirm/auto 标识
    expect(
      await autoTool.generatePreview?.({
        action: "delete_anti_ai_rule",
        skillId: "project:custom-1",
        jobId: "job-1",
      }),
    ).toBe("【审改与批处理总管 · 需确认】review_impact_studio.delete_anti_ai_rule (project:custom-1)")
    expect(
      await autoTool.generatePreview?.({
        action: "get_job_status",
        jobId: "job-42",
        chapterNumber: 3,
      }),
    ).toBe("【审改与批处理总管 · 自动执行】review_impact_studio.get_job_status (job-42)")
    expect(
      await autoTool.generatePreview?.({
        action: "analyze_revision_impact",
        chapterNumber: 7,
        preset: "legacy_polish",
      }),
    ).toBe("【审改与批处理总管 · 自动执行】review_impact_studio.analyze_revision_impact (第7章)")
    expect(
      await autoTool.generatePreview?.({
        action: "book_optimization_preflight",
        preset: "legacy_polish",
      }),
    ).toBe("【审改与批处理总管 · 自动执行】review_impact_studio.book_optimization_preflight (legacy_polish)")
    expect(
      await autoTool.generatePreview?.({ action: "inspect_follow_up_queue" }),
    ).toBe("【审改与批处理总管 · 自动执行】review_impact_studio.inspect_follow_up_queue")
    expect(await autoTool.generatePreview?.({ action: 123 })).toBe(
      "【审改与批处理总管 · 需确认】review_impact_studio.unknown",
    )

    // 空项目路径与不支持的 action
    const emptyPathTool = createReviewImpactStudioTool("   ")
    expect(await emptyPathTool.execute({ action: "inspect_follow_up_queue" })).toBe(
      "错误：缺少项目路径（projectPath）。",
    )
    expect(await autoTool.execute({ action: "unknown_action" })).toBe(
      "错误：review_impact_studio 不支持的 action「unknown_action」。",
    )
    expect(await autoTool.execute({ action: "   " })).toBe(
      "错误：review_impact_studio 不支持的 action「(空)」。",
    )

    // 内部抛错兜底
    hoisted.scanSnapshotBackfill.mockRejectedValueOnce(new Error("disk broken"))
    const errOut = await autoTool.execute({ action: "inspect_memory_lint" })
    expect(errOut).toContain("错误：review_impact_studio(inspect_memory_lint) 执行失败 - disk broken")
  })
})

describe("analyze_revision_impact 改稿影响面分析", () => {
  it("校验缺失 after / before / 无效章号 / 找不到章节文件", async () => {
    const tool = createReviewImpactStudioTool("/proj")

    expect(await tool.execute({ action: "analyze_revision_impact" })).toContain("必须提供 after")
    expect(
      await tool.execute({ action: "analyze_revision_impact", after: "新文本", chapterNumber: 0 }),
    ).toContain("需提供 before 文本或有效 chapterNumber")
    expect(
      await tool.execute({ action: "analyze_revision_impact", after: "新文本", chapterNumber: Number.NaN }),
    ).toContain("需提供 before 文本或有效 chapterNumber")

    hoisted.findChapterFileByNumber.mockResolvedValueOnce(null)
    expect(
      await tool.execute({ action: "analyze_revision_impact", after: "新文本", chapterNumber: 9 }),
    ).toBe("错误：未找到第 9 章正文文件。")
  })

  it("支持按 chapterNumber 自动读旧正文并映射正典全字段与伏笔/支线/角色，同时支持降级回退", async () => {
    const tool = createReviewImpactStudioTool("/proj")
    hoisted.findChapterFileByNumber.mockResolvedValueOnce("/proj/wiki/chapters/第3章.md")
    hoisted.readFile.mockResolvedValueOnce("林渊在黑铁城拿到青锋剑，约定三年后赴约。")

    const fullFact: CanonFact = {
      id: "edge-1",
      sourceId: "林渊",
      targetId: "青锋剑",
      predicate: "持有",
      edgeKind: "fact" as never,
      validAt: 1,
      invalidAt: 10,
      referenceTime: 3,
      revealedAt: 3,
      confidence: 0.95,
      sourceChapter: 3,
      beatLabel: "获得神兵",
      beatHit: true,
      foreshadowPlantedAt: 2,
      hookType: "item",
      payoffChapter: 12,
      archived: false,
      modality: "asserted" as never,
      recordedRevision: 2,
    }
    const sparseFact: CanonFact = {
      id: "edge-2",
      sourceId: "林渊",
      targetId: "黑铁城",
      predicate: "位于",
      edgeKind: "fact" as never,
      archived: false,
    }
    hoisted.queryCanonEdges.mockResolvedValueOnce([fullFact, sparseFact])
    hoisted.loadForeshadowingTracker.mockResolvedValueOnce({
      items: [
        {
          id: "fs-1",
          title: "青锋剑秘辛",
          description: "林渊持剑引发宗门注意",
          status: "planted",
          plantedChapter: 3,
        },
      ],
    })
    hoisted.loadSubplotBoard.mockResolvedValueOnce({
      items: [{ id: "sp-1", title: "青锋剑支线" }],
    })
    hoisted.loadCharacterStates.mockResolvedValueOnce({
      characters: [{ characterName: "林渊" }],
    })

    const raw = await tool.execute({
      action: "analyze_revision_impact",
      chapterNumber: 3,
      after: "林渊在白玉京失去断刃，取消了约定。",
      changedTerms: ["青锋剑", "   ", 42],
    })
    const parsed = JSON.parse(raw) as {
      ok: boolean
      chapterNumber: number | null
      riskLevel: string
      affectedCount: number
      replanDraft: unknown
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.chapterNumber).toBe(3)
    expect(parsed.affectedCount).toBeGreaterThan(0)
    expect(parsed.replanDraft).toBeDefined()

    // 直接传 before 且无 chapterNumber + 四路依赖全部抛错降级
    hoisted.queryCanonEdges.mockRejectedValueOnce(new Error("canon offline"))
    hoisted.loadForeshadowingTracker.mockRejectedValueOnce(new Error("fs err"))
    hoisted.loadSubplotBoard.mockRejectedValueOnce(new Error("sp err"))
    hoisted.loadCharacterStates.mockRejectedValueOnce(new Error("cs err"))

    const fallbackRaw = await tool.execute({
      action: "analyze_revision_impact",
      before: "甲去了东山。",
      after: "甲留在西村。",
    })
    const fallbackJson = JSON.parse(fallbackRaw) as { ok: boolean; chapterNumber: number | null }
    expect(fallbackJson.ok).toBe(true)
    expect(fallbackJson.chapterNumber).toBeNull()
  })
})

describe("inspect_follow_up_queue 与 inspect_memory_lint", () => {
  it("inspect_follow_up_queue 完整聚合门控阻塞、草稿与整书优化摘要，并在全降级时返回空结构", async () => {
    const tool = createReviewImpactStudioTool("/proj")
    hoisted.loadNovelSessionStatus.mockResolvedValueOnce({
      status: "in_progress",
      current_task: { checkpoint_stage: "review" },
    })
    hoisted.listChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "第5章", status: "pending", createdAt: "2026-12-01" },
    ])
    const optState = {
      schemaVersion: "book-optimization/1.0",
      batchId: "batch-88",
      projectPath: "/proj",
      policy: {
        preset: "serial_threshold_repair",
        targetSixDimMedian: 8.5,
        minDimScore: 7.5,
        maxRetriesPerChapter: 2,
        chapterScope: "all",
        requireConsistencyPass: true,
        requireAntiAiPass: true,
      },
      phase: "running",
      queue: [1, 2, 3, 4],
      currentIndex: 2,
      startedAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T01:00:00Z",
      perChapter: {
        "1": { chapterNumber: 1, status: "passed", retriesUsed: 0 },
        "2": { chapterNumber: 2, status: "ready", retriesUsed: 1 },
        "3": { chapterNumber: 3, status: "manual_review", retriesUsed: 2 },
        "4": { chapterNumber: 4, status: "failed", retriesUsed: 2, error: "timeout" },
      },
    } as unknown as BookOptimizationState
    hoisted.loadBookOptimizationState.mockResolvedValueOnce(optState)
    hoisted.loadRunEventLedgerStore.mockResolvedValueOnce({ events: [] })
    hoisted.readLatestGateRunGroup.mockReturnValueOnce({
      runId: "run-1",
      rows: [
        { gate: "consistency", status: "fail" },
        { gate: "anti_ai", status: "pass" },
      ],
    })

    const raw = await tool.execute({ action: "inspect_follow_up_queue" })
    const json = JSON.parse(raw) as {
      ok: boolean
      lifecycleStatus: string | null
      checkpointStage: string | null
      blockingGateCount: number
      pendingDraftCount: number
      bookOptimization: {
        batchId: string
        manualReviewChapters: Array<{ chapterNumber: number; status: string }>
        readyDraftChapters: number[]
      } | null
    }
    expect(json.ok).toBe(true)
    expect(json.lifecycleStatus).toBe("in_progress")
    expect(json.checkpointStage).toBe("review")
    expect(json.blockingGateCount).toBe(1)
    expect(json.pendingDraftCount).toBe(1)
    expect(json.bookOptimization?.batchId).toBe("batch-88")
    expect(json.bookOptimization?.manualReviewChapters).toEqual([
      { chapterNumber: 3, status: "manual_review" },
      { chapterNumber: 4, status: "failed" },
    ])
    expect(json.bookOptimization?.readyDraftChapters).toEqual([2])

    // 全路降级分支
    hoisted.loadNovelSessionStatus.mockRejectedValueOnce(new Error("no status"))
    hoisted.listChapterDrafts.mockRejectedValueOnce(new Error("no drafts"))
    hoisted.loadBookOptimizationState.mockRejectedValueOnce(new Error("no opt"))
    hoisted.loadRunEventLedgerStore.mockRejectedValueOnce(new Error("no ledger"))

    const fallbackRaw = await tool.execute({ action: "inspect_follow_up_queue" })
    const fallbackJson = JSON.parse(fallbackRaw) as {
      lifecycleStatus: string | null
      blockingGateCount: number
      bookOptimization: unknown
    }
    expect(fallbackJson.lifecycleStatus).toBeNull()
    expect(fallbackJson.blockingGateCount).toBe(0)
    expect(fallbackJson.bookOptimization).toBeNull()
  })

  it("inspect_memory_lint 覆盖 chapters 过滤、正常工件、空工件、损坏工件与普通读取异常", async () => {
    const tool = createReviewImpactStudioTool("/proj")
    const makeScan = () => ({ total: 5, pending: [{ chapter: 2 }], errors: [] })

    // 1. chapters 过滤 + 正常 batchDraftArtifact
    hoisted.scanSnapshotBackfill.mockResolvedValueOnce(makeScan())
    hoisted.scanFinalChapterBackfill.mockResolvedValueOnce({ total: 5, pending: [3], errors: [] })
    hoisted.loadBatchDraftArtifact.mockResolvedValueOnce({
      raw: "{}",
      queue: {
        drafts: [
          { chapterNumber: 1, status: "ready" },
          { chapterNumber: 2, status: "failed" },
          { chapterNumber: 3, status: "pending" },
        ],
      },
    })
    const okRaw = await tool.execute({ action: "inspect_memory_lint", chapters: [1, 2, "bad", Number.NaN] })
    const okJson = JSON.parse(okRaw) as {
      batchDraftArtifact: { corrupt: boolean; totalQueued: number; readyCount: number; failedCount: number }
    }
    expect(hoisted.scanSnapshotBackfill).toHaveBeenCalledWith("/proj", { chapters: [1, 2] })
    expect(okJson.batchDraftArtifact).toEqual({
      corrupt: false,
      totalQueued: 3,
      readyCount: 1,
      failedCount: 1,
    })

    // 2. 无 chapters 过滤 + artifact 为 null
    hoisted.scanSnapshotBackfill.mockResolvedValueOnce(makeScan())
    hoisted.scanFinalChapterBackfill.mockResolvedValueOnce({ total: 5, pending: [], errors: [] })
    hoisted.loadBatchDraftArtifact.mockResolvedValueOnce(null)
    const nullRaw = await tool.execute({ action: "inspect_memory_lint" })
    expect(hoisted.scanSnapshotBackfill).toHaveBeenLastCalledWith("/proj", {})
    expect((JSON.parse(nullRaw) as { batchDraftArtifact: unknown }).batchDraftArtifact).toBeNull()

    // 3. CorruptBatchDraftArtifactError 分支
    hoisted.scanSnapshotBackfill.mockResolvedValueOnce(makeScan())
    hoisted.scanFinalChapterBackfill.mockResolvedValueOnce({ total: 5, pending: [], errors: [] })
    hoisted.loadBatchDraftArtifact.mockRejectedValueOnce(new CorruptBatchDraftArtifactError("sha256-deadbeef"))
    const corruptRaw = await tool.execute({ action: "inspect_memory_lint" })
    const corruptJson = JSON.parse(corruptRaw) as {
      batchDraftArtifact: { corrupt: boolean; fingerprint: string; message: string }
    }
    expect(corruptJson.batchDraftArtifact.corrupt).toBe(true)
    expect(corruptJson.batchDraftArtifact.fingerprint).toBe("sha256-deadbeef")

    // 4. 通用异常分支
    hoisted.scanSnapshotBackfill.mockResolvedValueOnce(makeScan())
    hoisted.scanFinalChapterBackfill.mockResolvedValueOnce({ total: 5, pending: [], errors: [] })
    hoisted.loadBatchDraftArtifact.mockRejectedValueOnce(new Error("permission denied"))
    const errRaw = await tool.execute({ action: "inspect_memory_lint" })
    expect((JSON.parse(errRaw) as { batchDraftArtifact: { error: string } }).batchDraftArtifact.error).toContain(
      "permission denied",
    )
  })
})

describe("整书质量门预检、草稿列表与后台作业（book_optimization / snapshot_scan / job 管理）", () => {
  it("book_optimization_preflight 默认走模块实现并归一化策略；list_book_optimization_drafts 覆盖有态与降级态", async () => {
    const preflightReport: BookOptimizationPreflightReport = {
      projectPath: "/proj",
      generatedAt: "2026-12-12T00:00:00Z",
      totalChapters: 10,
      flaggedChapters: 2,
      missingSnapshotChapters: [9],
      openKbErrorCount: 0,
      openKbWarnCount: 1,
      longformHealthWarnings: [],
      items: [],
    }
    hoisted.runBookOptimizationPreflight.mockResolvedValueOnce(preflightReport)

    const tool = createReviewImpactStudioTool("/proj")
    const preRaw = await tool.execute({
      action: "book_optimization_preflight",
      preset: "unknown_preset",
      policy: ["not-an-object"],
    })
    const preJson = JSON.parse(preRaw) as { ok: boolean; policy: { preset: string }; draftOnly: boolean }
    expect(preJson.ok).toBe(true)
    expect(preJson.policy.preset).toBe("serial_threshold_repair")
    expect(preJson.draftOnly).toBe(true)
    expect(hoisted.runBookOptimizationPreflight).toHaveBeenCalledTimes(1)

    // list_book_optimization_drafts（有 state + 草稿含与不含 sixDimMedian）
    const drafts = [
      {
        schemaVersion: "book-optimization-draft/1.0",
        batchId: "batch-1",
        chapterNumber: 1,
        title: "第一章",
        sourcePath: "/proj/wiki/chapters/第1章.md",
        originalContent: "旧",
        revisedContent: "新",
        originalSha256: "aaa",
        status: "ready",
        retriesUsed: 1,
        before: { sixDimMedian: 7.4, overallPassed: false, consistencyPassed: true, antiAiPassed: true },
        after: { sixDimMedian: 8.8, overallPassed: true, consistencyPassed: true, antiAiPassed: true },
        createdAt: "2026-12-12T00:00:00Z",
      },
      {
        schemaVersion: "book-optimization-draft/1.0",
        batchId: "batch-1",
        chapterNumber: 2,
        title: "第二章",
        sourcePath: "/proj/wiki/chapters/第2章.md",
        originalContent: "旧2",
        revisedContent: "新2",
        originalSha256: "bbb",
        status: "manual_review",
        retriesUsed: 2,
        before: { overallPassed: false, consistencyPassed: false, antiAiPassed: true },
        after: { overallPassed: false, consistencyPassed: false, antiAiPassed: true },
        createdAt: "2026-12-12T00:01:00Z",
      },
    ] as unknown as BookOptimizationDraftArtifact[]
    hoisted.loadBookOptimizationState.mockResolvedValueOnce({
      schemaVersion: "book-optimization/1.0",
      batchId: "batch-1",
      projectPath: "/proj",
      policy: { preset: "legacy_polish" },
      phase: "completed",
      queue: [1, 2],
      currentIndex: 2,
      startedAt: "2026-12-12T00:00:00Z",
      updatedAt: "2026-12-12T00:02:00Z",
      perChapter: {},
    })
    hoisted.listBookOptimizationDrafts.mockResolvedValueOnce(drafts)

    const listRaw = await tool.execute({ action: "list_book_optimization_drafts" })
    const listJson = JSON.parse(listRaw) as {
      state: { batchId: string; queueLength: number } | null
      draftCount: number
      drafts: Array<{ beforeMedian: number | null; afterMedian: number | null }>
    }
    expect(listJson.state?.batchId).toBe("batch-1")
    expect(listJson.draftCount).toBe(2)
    expect(listJson.drafts[0]?.beforeMedian).toBe(7.4)
    expect(listJson.drafts[1]?.beforeMedian).toBeNull()
    expect(listJson.drafts[1]?.afterMedian).toBeNull()

    // 降级分支
    hoisted.loadBookOptimizationState.mockRejectedValueOnce(new Error("io"))
    hoisted.listBookOptimizationDrafts.mockRejectedValueOnce(new Error("io"))
    const emptyListRaw = await tool.execute({ action: "list_book_optimization_drafts" })
    const emptyListJson = JSON.parse(emptyListRaw) as { state: unknown; draftCount: number }
    expect(emptyListJson.state).toBeNull()
    expect(emptyListJson.draftCount).toBe(0)
  })

  it("start_book_optimization_job 覆盖缺 llmConfig、从 wikiStore 读取配置、legacy_polish 标题、onProgress 全分支与 bumpDataVersion", async () => {
    // 1. 无 options.llmConfig 且未注册 wikiStore -> 报错
    const noLlmTool = createReviewImpactStudioTool("/proj")
    expect(await noLlmTool.execute({ action: "start_book_optimization_job" })).toContain(
      "未检测到可用模型配置（llmConfig）",
    )

    // 2. 从 host-port wikiStore 解析 llmConfig 与 novelConfig，并走默认 runBookOptimization mock
    const bumpDataVersion = vi.fn()
    registerNovelHostPorts({
      wikiStore: {
        getState: () => makeWikiState({ bumpDataVersion }),
        setState: vi.fn(),
      },
    })
    const summary: BookOptimizationSummary = {
      schemaVersion: "book-optimization/1.0",
      batchId: "batch-legacy",
      phase: "completed",
      total: 2,
      passed: 1,
      ready: 1,
      manualReview: 0,
      failed: [],
      skipped: 0,
      skippedByBudget: 0,
      durationMs: 50,
      startedAt: "2026-12-12T00:00:00Z",
      finishedAt: "2026-12-12T00:00:01Z",
    }
    hoisted.runBookOptimization.mockImplementationOnce(
      async (
        _pp: string,
        opts: { onProgress?: (p: BookOptimizationProgress) => void },
      ) => {
        opts.onProgress?.({
          batchId: "batch-legacy",
          phase: "running",
          total: 2,
          done: 1,
          current: { chapterNumber: 1, status: "revising", message: "正在润色" },
        } as never)
        opts.onProgress?.({
          batchId: "batch-legacy",
          phase: "running",
          total: 2,
          done: 1,
          current: { chapterNumber: 2, status: "evaluating" },
        } as never)
        opts.onProgress?.({
          batchId: "batch-legacy",
          phase: "running",
          total: 0,
          done: 2,
        } as never)
        return summary
      },
    )

    const storeTool = createReviewImpactStudioTool("/proj", { bumpDataVersion })
    const startRaw = await storeTool.execute({
      action: "start_book_optimization_job",
      preset: "legacy_polish",
      policy: { maxRetriesPerChapter: 1 },
      forceFresh: true,
    })
    const startJson = JSON.parse(startRaw) as { job: { id: string; title: string } }
    expect(startJson.job.title).toContain("旧书抛光")

    await vi.waitFor(() => {
      expect(getStewardJob(startJson.job.id)?.status).toBe("done")
    })
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
    const finished = getStewardJob(startJson.job.id)
    expect(finished?.summary).toContain("batch-legacy")

    // 3. 显式传 options.novelConfig 也覆盖 resolveRuntimeNovelConfig 真分支
    const explicitTool = createReviewImpactStudioTool("/proj", {
      llmConfig: TEST_LLM,
      novelConfig: TEST_NOVEL_CONFIG,
      runOptimization: vi.fn(async () => summary),
    })
    const explicitRaw = await explicitTool.execute({ action: "start_book_optimization_job" })
    const explicitJson = JSON.parse(explicitRaw) as { job: { id: string; title: string } }
    expect(explicitJson.job.title).toContain("阈值返修")
    await vi.waitFor(() => {
      expect(getStewardJob(explicitJson.job.id)?.status).toBe("done")
    })
  })

  it("start_snapshot_scan_job 覆盖正常执行（含与不含 chapters）以及启动前/中段取消分支", async () => {
    const tool = createReviewImpactStudioTool("/proj")

    // 1. 正常完成（含 chapters 过滤）
    hoisted.scanSnapshotBackfill.mockResolvedValueOnce({
      total: 4,
      pending: [{ chapter: 2 }],
      errors: ["warn-1"],
    })
    hoisted.scanFinalChapterBackfill.mockResolvedValueOnce({
      total: 4,
      pending: [4],
      errors: [],
    })
    const raw1 = await tool.execute({ action: "start_snapshot_scan_job", chapters: [1, 2] })
    const job1 = (JSON.parse(raw1) as { job: { id: string } }).job
    await vi.waitFor(() => expect(getStewardJob(job1.id)?.status).toBe("done"))
    expect(getStewardJob(job1.id)?.summary).toContain("快照待补全 1/4")

    // 2. 同步立即取消 -> 命中 run 首行 signal.aborted 检查
    const raw2 = await tool.execute({ action: "start_snapshot_scan_job" })
    const job2 = (JSON.parse(raw2) as { job: { id: string } }).job
    cancelStewardJob(job2.id)
    await Promise.resolve()
    await Promise.resolve()
    expect(getStewardJob(job2.id)?.status).toBe("cancelled")

    // 3. scanSnapshotBackfill 挂起期间取消，随后 resolve -> 命中中段 signal.aborted 检查
    let releaseScan!: () => void
    hoisted.scanSnapshotBackfill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseScan = () => resolve({ total: 2, pending: [], errors: [] })
        }),
    )
    const finalScanCallsBefore = hoisted.scanFinalChapterBackfill.mock.calls.length
    const raw3 = await tool.execute({ action: "start_snapshot_scan_job" })
    const job3 = (JSON.parse(raw3) as { job: { id: string } }).job
    await vi.waitFor(() => expect(typeof releaseScan).toBe("function"))
    cancelStewardJob(job3.id)
    releaseScan()
    await Promise.resolve()
    await Promise.resolve()
    expect(getStewardJob(job3.id)?.status).toBe("cancelled")
    expect(hoisted.scanFinalChapterBackfill.mock.calls.length).toBe(finalScanCallsBefore)
  })

  it("get_job_status 与 cancel_job 覆盖单查/列表/缺失/取消成功与失败", async () => {
    const tool = createReviewImpactStudioTool("/proj")
    let release!: () => void
    const job = startStewardJob({
      kind: "snapshot_scan",
      projectPath: "/proj",
      title: "长作业",
      run: async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { summary: "done" }
      },
    })

    // 按 jobId 查询成功与不存在
    const singleRaw = await tool.execute({ action: "get_job_status", jobId: job.id })
    expect((JSON.parse(singleRaw) as { job: { id: string } }).job.id).toBe(job.id)
    expect(await tool.execute({ action: "get_job_status", jobId: "missing-job" })).toContain("未找到后台作业")

    // 不传 jobId 列表查询
    const listRaw = await tool.execute({ action: "get_job_status" })
    expect((JSON.parse(listRaw) as { total: number }).total).toBe(1)

    // cancel_job 缺参 / 不存在 / 成功
    expect(await tool.execute({ action: "cancel_job" })).toBe("错误：cancel_job 必须提供 jobId。")
    expect(await tool.execute({ action: "cancel_job", jobId: "missing-job" })).toContain("未找到后台作业")
    const cancelRaw = await tool.execute({ action: "cancel_job", jobId: job.id })
    expect((JSON.parse(cancelRaw) as { job: { status: string } }).job.status).toBe("cancelled")
    release?.()
  })
})

describe("list_anti_ai_rules / update_anti_ai_rule / delete_anti_ai_rule", () => {
  it("list_anti_ai_rules 返回技能列表、启停态与内置流派基线", async () => {
    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const tool = createReviewImpactStudioTool("/proj")

    const raw = await tool.execute({ action: "list_anti_ai_rules" })
    const json = JSON.parse(raw) as {
      ok: boolean
      defaultSkillId: string
      skills: Array<{ id: string; enabled: boolean }>
      builtInGenreBaselines: string[]
    }
    expect(json.ok).toBe(true)
    expect(json.defaultSkillId).toBe("built-in:comprehensive")
    expect(json.skills.some((s) => s.id === "project:custom-1" && s.enabled)).toBe(true)
    expect(json.skills.some((s) => s.id === "built-in:dialogue-natural" && !s.enabled)).toBe(true)
    expect(json.builtInGenreBaselines.length).toBeGreaterThan(0)
  })

  it("update_anti_ai_rule 覆盖 create / update / toggle / set_default / reset_builtin / delete 及缺参校验", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createReviewImpactStudioTool("/proj", { bumpDataVersion })
    hoisted.saveDeAiSkillConfig.mockResolvedValue(undefined)

    // create（带 name/description/content）
    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const createOut = await tool.execute({
      action: "update_anti_ai_rule",
      operation: "create",
      name: "悬疑规则",
      description: "冷峻短句",
      content: "减少抒情副词",
    })
    expect((JSON.parse(createOut) as { ok: boolean; operation: string }).operation).toBe("create")

    // create（不带可选字段，且模拟空 id 回退 defaultSkillId）
    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    hoisted.createBlankOverride = (cfg) => ({
      ...cfg,
      projectSkills: [
        {
          id: "",
          name: "blank",
          description: "",
          content: "",
          source: "project",
          createdAt: 1,
          updatedAt: 1,
        } as never,
        ...cfg.projectSkills,
      ],
    })
    const createFallbackOut = await tool.execute({
      action: "update_anti_ai_rule",
      operation: "create",
    })
    expect((JSON.parse(createFallbackOut) as { targetId: string }).targetId).toBe("built-in:comprehensive")
    hoisted.createBlankOverride = null

    // toggle 成功与缺参
    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const toggleOut = await tool.execute({
      action: "update_anti_ai_rule",
      operation: "toggle",
      skillId: "built-in:dialogue-natural",
      enabled: true,
    })
    expect((JSON.parse(toggleOut) as { ok: boolean }).ok).toBe(true)

    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    expect(
      await tool.execute({ action: "update_anti_ai_rule", operation: "toggle", skillId: "project:custom-1" }),
    ).toContain("toggle 操作必须提供 skillId 和 boolean 类型的 enabled")

    // set_default 成功与缺参
    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const defaultOut = await tool.execute({
      action: "update_anti_ai_rule",
      operation: "set_default",
      skillId: "project:custom-1",
    })
    expect((JSON.parse(defaultOut) as { defaultSkillId: string }).defaultSkillId).toBe("project:custom-1")

    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    expect(await tool.execute({ action: "update_anti_ai_rule", operation: "set_default" })).toContain(
      "set_default 操作必须提供 skillId",
    )

    // reset_builtin 成功与缺参
    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const resetOut = await tool.execute({
      action: "update_anti_ai_rule",
      operation: "reset_builtin",
      skillId: "built-in:comprehensive",
    })
    expect((JSON.parse(resetOut) as { ok: boolean }).ok).toBe(true)

    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    expect(await tool.execute({ action: "update_anti_ai_rule", operation: "reset_builtin" })).toContain(
      "reset_builtin 操作必须提供 skillId",
    )

    // delete 子操作成功与缺参
    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const delOpOut = await tool.execute({
      action: "update_anti_ai_rule",
      operation: "delete",
      skillId: "project:custom-1",
    })
    expect((JSON.parse(delOpOut) as { ok: boolean }).ok).toBe(true)

    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    expect(await tool.execute({ action: "update_anti_ai_rule", operation: "delete" })).toContain(
      "delete 操作必须提供 skillId",
    )

    // 默认 update（含全字段、部分字段与缺 skillId）
    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const updAllOut = await tool.execute({
      action: "update_anti_ai_rule",
      skillId: "project:custom-1",
      name: "新名字",
      description: "新描述",
      content: "新正文",
    })
    expect((JSON.parse(updAllOut) as { ok: boolean }).ok).toBe(true)

    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const updMinimalOut = await tool.execute({
      action: "update_anti_ai_rule",
      operation: "update",
      skillId: "project:custom-1",
    })
    expect((JSON.parse(updMinimalOut) as { ok: boolean }).ok).toBe(true)

    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    expect(await tool.execute({ action: "update_anti_ai_rule" })).toContain("update 操作必须提供 skillId")
    expect(bumpDataVersion).toHaveBeenCalledTimes(8)
  })

  it("delete_anti_ai_rule 拦截空 skillId / 内置技能，成功删除项目技能并刷新 dataVersion", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createReviewImpactStudioTool("/proj", { bumpDataVersion })
    hoisted.saveDeAiSkillConfig.mockResolvedValue(undefined)

    expect(await tool.execute({ action: "delete_anti_ai_rule" })).toBe(
      "错误：delete_anti_ai_rule 必须提供 skillId。",
    )
    expect(
      await tool.execute({ action: "delete_anti_ai_rule", skillId: "built-in:comprehensive" }),
    ).toContain("仅支持删除项目自定义去 AI 味技能")

    hoisted.loadDeAiSkillConfig.mockResolvedValueOnce(makeBaseDeAiConfig())
    const raw = await tool.execute({
      action: "delete_anti_ai_rule",
      skillId: "project:custom-1",
    })
    const json = JSON.parse(raw) as {
      ok: boolean
      deletedSkillId: string
      remainingProjectSkills: number
    }
    expect(json.ok).toBe(true)
    expect(json.deletedSkillId).toBe("project:custom-1")
    expect(json.remainingProjectSkills).toBe(0)
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("list_drafts / read_draft / diff_draft / patch_draft 走微创草稿闭环且 patch_draft 刷新 dataVersion", async () => {
    const bumpDataVersion = vi.fn()
    const runDraftDiff = vi.fn().mockResolvedValue({
      draftId: "d-1",
      targetKind: "formal_chapter",
      hunks: [],
      addedLines: 1,
      removedLines: 0,
      truncated: false,
    })
    const runDraftPatch = vi.fn().mockResolvedValue({
      draftId: "d-2",
      parentDraftId: "d-1",
      chapterName: "第1章",
      chapterNumber: 1,
      path: "/proj/.qm-drafts/d-2.md",
      revisionRound: 1,
      hardFuseLimit: 5,
      remainingRounds: 4,
      bodySha256: "b".repeat(64),
      parentBodySha256: "a".repeat(64),
      chars: 20,
      deltaChars: 4,
      editsApplied: 1,
      note: null,
      workflowHint: "ok",
    })
    const tool = createReviewImpactStudioTool("/proj", {
      bumpDataVersion,
      surgicalDraftDeps: {
        listDrafts: vi.fn().mockResolvedValue([
          {
            id: "d-1",
            chapterName: "第1章",
            content: "第一行\n第二行",
            status: "draft",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ]),
        readDraft: vi.fn().mockResolvedValue({
          id: "d-1",
          chapterName: "第1章",
          content: "第一行\n第二行",
          status: "draft",
          createdAt: "2026-01-01T00:00:00Z",
        }),
        runDraftDiff,
        runDraftPatch,
      },
    })

    expect(await tool.generatePreview?.({ action: "patch_draft", draftId: "d-1" })).toContain("(d-1)")

    expect(tool.parameters.status.enum).toEqual(["all", "draft", "confirming", "saving", "saved", "failed"])
    expect(tool.parameters.status.description).toContain("confirming / saving / saved / failed")
    expect(tool.parameters.status.description).not.toContain("accepted")
    expect(tool.parameters.status.description).not.toContain("discarded")

    const listed = JSON.parse(await tool.execute({ action: "list_drafts" })) as { ok: boolean; total: number }
    expect(listed.ok).toBe(true)
    expect(listed.total).toBe(1)

    const read = JSON.parse(await tool.execute({ action: "read_draft", draftId: "d-1" })) as {
      ok: boolean
      bodySha256: string
    }
    expect(read.ok).toBe(true)
    expect(read.bodySha256).toHaveLength(64)

    const diffed = JSON.parse(await tool.execute({ action: "diff_draft", draftId: "d-1" })) as { ok: boolean }
    expect(diffed.ok).toBe(true)

    const patched = JSON.parse(
      await tool.execute({
        action: "patch_draft",
        draftId: "d-1",
        expectedSha256: "a".repeat(64),
        edits: [{ find: "第一行", replace: "新第一行" }],
      }),
    ) as { ok: boolean; draftId: string; draftOnly: boolean; manualAdoptRequired: boolean }
    expect(patched.ok).toBe(true)
    expect(patched.draftId).toBe("d-2")
    expect(patched.draftOnly).toBe(true)
    expect(patched.manualAdoptRequired).toBe(true)
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
  })
})
