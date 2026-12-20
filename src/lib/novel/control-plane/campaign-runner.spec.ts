// @vitest-environment node
import { Buffer } from "node:buffer"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import {
  runAutonomousDraftCampaign,
  batchAcceptCampaignDrafts,
  filterAcceptableChapters,
  resolveCampaignDraftAdoptionGate,
  normalizeCampaignChapterRange,
  MAX_CAMPAIGN_CHAPTERS,
  MAX_CAMPAIGN_START_CHAPTER,
  CRUISE_FULL_CONFIG,
  type CampaignChapterResult,
} from "./campaign-runner"
import type { ArbitrationDirective, ArbitrationRequest } from "../kernel/cruise-arbitration"
import type { IngestResult } from "../chapter/chapter-ingest"
import { readFrontmatterTitle } from "../chapter/chapter-typography"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { buildDecisionGates } from "../chapter/deep-chapter-decision-gates"
import type { DeepChapterGenerationResult } from "../chapter/deep-chapter-generation"
import type { LlmSessionCacheTelemetry } from "@/lib/llm-request-trace"
import type { NovelReviewResult } from "../review/review-adapter"

const mockLlmConfig: LlmConfig = {
  provider: "openai",
  apiKey: "key",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

const mocks = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  runDeepChapterGeneration: vi.fn(),
  createDirectory: vi.fn(),
  writeFileAtomic: vi.fn(async (path: string, content: string) => {
    mocks.files.set(path, Buffer.from(content, "utf8"))
  }),
  findChapterFileByNumber: vi.fn(async (): Promise<string | null> => null),
  commitAcceptedDeepChapterDraft: vi.fn<typeof import("../chapter/formal-writeback").commitAcceptedDeepChapterDraft>(),
  registerManagedCampaignDraft: vi.fn<typeof import("../novel-session-status").registerManagedCampaignDraft>(),
  ingestChapter: vi.fn<typeof import("../chapter/chapter-ingest").ingestChapter>(),
  defaultCanonDualWriteDeps: vi.fn(() => ({})),
  // 覆盖率战役增补（本轮）：补齐未覆盖分支的可观测 mock，默认值与真实
  // 防御语义一致（缺失→空/吞错→null），既有用例行为不变。
  appendStageMetric: vi.fn(),
  updateNovelSessionStatus: vi.fn(),
  buildNextStatus: vi.fn(),
  syncExternalDraftToSessionStatus: vi.fn(),
  markExternalDraftAcceptedInStatus: vi.fn(),
  listBindableNovelCharacters: vi.fn(),
  loadBinding: vi.fn(),
  loadSegmentSummaries: vi.fn(),
  getLatestSegmentSummaryText: vi.fn(),
  enrichWithEventPool: vi.fn(),
  loadOutlineModel: vi.fn(),
  getChapterVolumes: vi.fn(),
}))

const dismantlingMocks = vi.hoisted(() => ({
  loadDismantlingLibraryOverride: null as null | ((projectPath: string) => Promise<never>),
}))

vi.mock("../chapter/deep-chapter-generation", () => ({
  runDeepChapterGeneration: mocks.runDeepChapterGeneration,
}))

vi.mock("../character/dismantling", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/dismantling")>()
  return {
    ...actual,
    loadDismantlingLibrary: async (projectPath: string) => {
      if (dismantlingMocks.loadDismantlingLibraryOverride) {
        return dismantlingMocks.loadDismantlingLibraryOverride(projectPath)
      }
      return actual.loadDismantlingLibrary(projectPath)
    },
  }
})

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/commands/fs")>(),
  createDirectory: mocks.createDirectory,
  writeFileAtomic: mocks.writeFileAtomic,
  fileExists: async (path: string) => mocks.files.has(path),
  readFile: async (path: string) => {
    const bytes = mocks.files.get(path)
    if (!bytes) throw new Error(`ENOENT: ${path}`)
    return bytes.toString("utf8")
  },
  readFileAsBase64: async (path: string) => {
    const bytes = mocks.files.get(path)
    if (!bytes) throw new Error(`ENOENT: ${path}`)
    return { base64: bytes.toString("base64"), mimeType: "text/markdown" }
  },
  writeFilesAtomic: async (files: Array<[string, string]>) => {
    for (const [path, content] of files) mocks.files.set(path, Buffer.from(content, "utf8"))
  },
  deleteFile: async (path: string) => { mocks.files.delete(path) },
}))

vi.mock("../chapter/chapter-utils", async (importOriginal) => ({
  ...await importOriginal<typeof import("../chapter/chapter-utils")>(),
  findChapterFileByNumber: mocks.findChapterFileByNumber,
}))

vi.mock("../chapter/formal-writeback", async (importOriginal) => ({
  ...await importOriginal<typeof import("../chapter/formal-writeback")>(),
  commitAcceptedDeepChapterDraft: mocks.commitAcceptedDeepChapterDraft,
}))

vi.mock("../novel-session-status", async (importOriginal) => ({
  ...await importOriginal<typeof import("../novel-session-status")>(),
  registerManagedCampaignDraft: mocks.registerManagedCampaignDraft,
  appendStageMetric: mocks.appendStageMetric,
  updateNovelSessionStatus: mocks.updateNovelSessionStatus,
  buildNextStatus: mocks.buildNextStatus,
  syncExternalDraftToSessionStatus: mocks.syncExternalDraftToSessionStatus,
  markExternalDraftAcceptedInStatus: mocks.markExternalDraftAcceptedInStatus,
}))

vi.mock("../planning/emotion-ledger", async (importOriginal) => ({
  ...await importOriginal<typeof import("../planning/emotion-ledger")>(),
  updateEmotionLedgerFromChapter: vi.fn(),
}))

vi.mock("../memory/promotion-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("../memory/promotion-bridge")>(),
  promote: vi.fn(),
}))

// 覆盖率战役增补（本轮）：F2 零成本约束读取与事件池注入 milieu mock。
// 默认值复刻真实防御语义：人物/绑定/段摘要缺失时分别得 [] / null / ""。
vi.mock("../character/bindable-characters", () => ({
  listBindableNovelCharacters: mocks.listBindableNovelCharacters,
}))

vi.mock("../story-simulation/framework-binding", () => ({
  loadBinding: mocks.loadBinding,
}))

vi.mock("../context/segment-summary", () => ({
  loadSegmentSummaries: mocks.loadSegmentSummaries,
  getLatestSegmentSummaryText: mocks.getLatestSegmentSummaryText,
}))

vi.mock("../chapter/chapter-request-builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-request-builder")>()
  return {
    ...actual,
    enrichWithEventPool: mocks.enrichWithEventPool,
  }
})

vi.mock("../chapter/rebuild", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chapter/rebuild")>()),
  verifyRebuildOutcome: vi.fn(async () => {}),
}))
vi.mock("../chapter/chapter-ingest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chapter/chapter-ingest")>()),
  ingestChapter: mocks.ingestChapter,
  listSnapshots: vi.fn(async () => []),
  loadSnapshot: vi.fn(async () => null),
}))

vi.mock("../canon/canon-dual-write", () => ({
  defaultCanonDualWriteDeps: mocks.defaultCanonDualWriteDeps,
}))

vi.mock("../planning/outline-model-store", () => ({
  loadOutlineModel: mocks.loadOutlineModel,
}))

vi.mock("../planning/volume", () => ({
  getChapterVolumes: mocks.getChapterVolumes,
}))

const p0Findings: NovelReviewResult[] = [{
  type: "consistency",
  severity: "error",
  message: "角色获知尚未揭露的事实",
  evidence: "冲突段落",
  suggestion: "保留角色认知边界",
  relatedMemory: "",
}]
const previewGates = () => buildDecisionGates([], 0, false, undefined, false)

function generatedBody(finalContent: string, changes: Partial<DeepChapterGenerationResult> = {}): DeepChapterGenerationResult {
  return {
    finalContent,
    taskBrief: "任务书",
    draftContent: finalContent,
    reviewResults: [],
    revised: false,
    decisionGates: previewGates(),
    manualReviewRequired: false,
    retryCount: 0,
    partial: false,
    partialReason: null,
    ...changes,
  }
}

async function reviewedChapter(
  chapterNumber: number,
  content: string,
  changes: Partial<CampaignChapterResult> = {},
): Promise<CampaignChapterResult> {
  return {
    title: `第${chapterNumber}章`,
    taskBrief: "b",
    draftContent: "d",
    reviewResults: [],
    revised: false,
    wordCount: content.length,
    status: "ready",
    decisionGates: buildDecisionGates([], 0),
    ...changes,
    chapterNumber,
    content,
    reviewedBodySha256: await computeCheckpointDigest(JSON.stringify([chapterNumber, content])),
  }
}

function verifiedIngest(chapterNumber: number): IngestResult {
  const chapterId = `chapter-${chapterNumber}`
  const canonOutcome = { status: "skipped", reason: "no_facts" } as const
  return {
    snapshot: {
      chapterId, chapterNumber, summary: "提取摘要",
      characters: [], locations: [], organizations: [], items: [], events: [],
      characterStateChanges: [], relationshipChanges: [], knowledgeChanges: [],
      foreshadowingChanges: [], newCanonFacts: [], timelineEvents: [], conflicts: [],
      endingHook: "", graphNodes: [], graphEdges: [],
    },
    ledgerSaveFailed: false,
    factsStoreFailed: false,
    failedProjections: [],
    pendingProjections: [],
    committedProjections: ["sync_snapshot_to_memory"],
    canonOutcome,
    receipt: {
      readPath: `/mock/project/wiki/chapters/chapter-${String(chapterNumber).padStart(3, "0")}.md`,
      chapterNumber,
      bodySha256: "body-sha",
      contentSha256: "document-sha",
      snapshotIdAtExtractionCommit: `${chapterId}-r7`,
      snapshotRevisionAtExtractionCommit: 7,
      snapshotJsonSha256AtExtractionCommit: "json-sha-7",
      canonOutcome,
    },
    projectionReceipt: {
      extractionHistoryPath: `/mock/project/.novel/history/${chapterId}-r7.json`,
      snapshotId: `${chapterId}-r8`,
      revision: 8,
      snapshotJsonSha256: "json-sha-8",
    },
  }
}

beforeEach(() => {
  mocks.files.clear()
  mocks.findChapterFileByNumber.mockReset()
})

describe("Autonomous Draft Campaign Runner (预演式批量战役调度器)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.runDeepChapterGeneration.mockReset()
    mocks.createDirectory.mockReset()
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockReset()
    mocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      mocks.files.set(path, Buffer.from(content, "utf8"))
    })
    mocks.commitAcceptedDeepChapterDraft.mockReset()
    mocks.commitAcceptedDeepChapterDraft.mockResolvedValue(undefined)
    mocks.registerManagedCampaignDraft.mockReset()
    mocks.registerManagedCampaignDraft.mockResolvedValue("draft://autonomous-campaign")
    // 增补 mock 默认值（与真实防御语义一致，既有用例不受影响）
    mocks.appendStageMetric.mockReset()
    mocks.appendStageMetric.mockResolvedValue(undefined)
    mocks.updateNovelSessionStatus.mockReset()
    mocks.updateNovelSessionStatus.mockResolvedValue(undefined)
    mocks.buildNextStatus.mockReset()
    mocks.buildNextStatus.mockImplementation((base: unknown, overrides: unknown) => ({
      ...((base ?? {}) as Record<string, unknown>),
      ...((overrides ?? {}) as Record<string, unknown>),
    }))
    mocks.syncExternalDraftToSessionStatus.mockReset()
    mocks.syncExternalDraftToSessionStatus.mockResolvedValue(null)
    mocks.markExternalDraftAcceptedInStatus.mockReset()
    mocks.markExternalDraftAcceptedInStatus.mockResolvedValue(null)
    mocks.listBindableNovelCharacters.mockReset()
    mocks.listBindableNovelCharacters.mockResolvedValue([])
    mocks.loadBinding.mockReset()
    mocks.loadBinding.mockResolvedValue(null)
    mocks.loadSegmentSummaries.mockReset()
    mocks.loadSegmentSummaries.mockResolvedValue({})
    mocks.getLatestSegmentSummaryText.mockReset()
    mocks.getLatestSegmentSummaryText.mockReturnValue("")
    mocks.enrichWithEventPool.mockReset()
    mocks.enrichWithEventPool.mockImplementation(async (input: { request: string }) => `${input.request}\n\n【mock事件池】`)
    mocks.ingestChapter.mockReset()
    mocks.ingestChapter.mockResolvedValue({ snapshot: null, failReason: "no_llm" })
    mocks.loadOutlineModel.mockReset()
    mocks.loadOutlineModel.mockResolvedValue({ model: null, migratedFrom: null })
    mocks.getChapterVolumes.mockReset()
    mocks.getChapterVolumes.mockResolvedValue([])
  })

  it("连续调度多章批量生成，正确收集战役报告与前情传递", async () => {
    let callCount = 0
    mocks.runDeepChapterGeneration.mockImplementation(async (input) => {
      callCount++
      return {
        finalContent: `第 ${input.chapterNumber} 章正文内容，故事展开。`,
        taskBrief: `任务书 ${input.chapterNumber}`,
        draftContent: `初稿 ${input.chapterNumber}`,
        reviewResults: [],
        revised: false,
        decisionGates: previewGates(),
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      }
    })

    const onChapterStart = vi.fn()
    const onChapterComplete = vi.fn()
    const onProgress = vi.fn()

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 3,
      llmConfig: mockLlmConfig,
      onChapterStart,
      onChapterComplete,
      onProgress,
    })

    expect(report.completedChapters).toBe(3)
    expect(report.startChapter).toBe(1)
    expect(report.endChapter).toBe(3)
    expect(report.results).toHaveLength(3)
    expect(report.summary.allPassed).toBe(true)
    expect(report.summary.readyCount).toBe(3)
    expect(report.summary.failedCount).toBe(0)
    expect(onChapterStart).toHaveBeenCalledTimes(3)
    expect(onChapterComplete).toHaveBeenCalledTimes(3)
    expect(callCount).toBe(3)

    // 验证第二章调用时传入了第一章的前情承接指令
    const secondCallInput = mocks.runDeepChapterGeneration.mock.calls[1][0]
    expect(secondCallInput.chapterNumber).toBe(2)
    expect(secondCallInput.dismantlingReferenceDirective).toContain("【前序连贯性前情承接】")
  })

  it("单章生成发生阻断时，正确记录 blocked 状态而不崩溃整体流水线", async () => {
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "第一章正文",
      taskBrief: "任务书1",
      draftContent: "初稿1",
      reviewResults: p0Findings,
      revised: false,
      decisionGates: buildDecisionGates(p0Findings, 3, true),
      manualReviewRequired: true, // 阻断转人工
      retryCount: 3,
      partial: false,
      partialReason: null,
    })

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 5,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
    })

    expect(report.results[0].status).toBe("blocked")
    expect(report.summary.allPassed).toBe(false)
    expect(report.summary.failedCount).toBe(1)
  })

  it("支持 AbortSignal 取消战役推进", async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 1,
        chapterCount: 2,
        llmConfig: mockLlmConfig,
        signal: controller.signal,
      }),
    ).rejects.toThrow("批量战役已被用户取消")
  })

  it("batchAcceptCampaignDrafts 批量验收晋升：将 Ready 草稿写入正式目录并触发事实摄取", async () => {
    mocks.ingestChapter.mockResolvedValueOnce(verifiedIngest(1)).mockResolvedValueOnce(verifiedIngest(2))
    const mockResults: CampaignChapterResult[] = [
      await reviewedChapter(1, "这是第一章正式内容", { title: "第一章 风起", taskBrief: "brief-1" }),
      await reviewedChapter(2, "这是第二章正式内容", { title: "第二章 云涌", taskBrief: "brief-2" }),
      {
        chapterNumber: 3,
        content: "",
        taskBrief: "",
        draftContent: "",
        reviewResults: [],
        revised: false,
        wordCount: 0,
        status: "failed", // 失败章跳过
      },
    ]

    const onProgress = vi.fn()
    const acceptResult = await batchAcceptCampaignDrafts(
      "/mock/project",
      mockResults,
      {
        autoIngest: true,
        llmConfig: mockLlmConfig,
        onProgress,
      },
    )

    expect(acceptResult.acceptedCount).toBe(2)
    expect(acceptResult.chapterPaths).toHaveLength(2)
    expect(mocks.registerManagedCampaignDraft).toHaveBeenCalledTimes(2)
    expect(mocks.commitAcceptedDeepChapterDraft).toHaveBeenCalledTimes(2)
    const registerOrders = mocks.registerManagedCampaignDraft.mock.invocationCallOrder
    const commitOrders = mocks.commitAcceptedDeepChapterDraft.mock.invocationCallOrder
    expect(registerOrders[0]).toBeLessThan(commitOrders[0])
    expect(commitOrders[0]).toBeLessThan(registerOrders[1])
    expect(registerOrders[1]).toBeLessThan(commitOrders[1])
    for (const index of [0, 1]) {
      const registered = mocks.registerManagedCampaignDraft.mock.calls[index][0]
      const committed = mocks.commitAcceptedDeepChapterDraft.mock.calls[index][0]
      expect(registered.conversationId).toBe(committed.conversationId)
      expect(registered.chapterNumber).toBe(committed.chapterNumber)
      expect(registered.userRequest).toBe(committed.userRequest)
      expect(registered.finalContent).toBe(mockResults[index].content)
      expect(registered.decisionGates).toEqual(mockResults[index].decisionGates)
      expect(registered.finalConsistencyReviewed).toBe(true)
      expect(committed.finalChapterContent.split("\n---\n")[1]).toBe(registered.finalContent)
    }

    const firstCommitInput = mocks.commitAcceptedDeepChapterDraft.mock.calls[0][0]
    expect(firstCommitInput.projectPath).toBe("/mock/project")
    expect(firstCommitInput.conversationId).toMatch(/^autonomous-campaign-1-[\da-f-]{36}$/)
    expect(firstCommitInput.userRequest).toBe("brief-1")
    expect(firstCommitInput.chapterNumber).toBe(1)
    expect(firstCommitInput.chapterPath).toBe("/mock/project/wiki/chapters/chapter-001.md")
    expect(firstCommitInput.overwriteExisting).toBeUndefined()
    expect(firstCommitInput.expectedExistingContent).toBeNull()

    // 验证写入的内容被标记为 final 态
    const firstWriteContent: string = firstCommitInput.finalChapterContent
    expect(firstWriteContent).toContain("chapter_status: final")
    expect(readFrontmatterTitle(firstWriteContent)).toBe("第一章 风起")

    // 验证自动执行了 2 次 ingestChapter
    expect(mocks.ingestChapter).toHaveBeenCalledTimes(2)
    expect(acceptResult.ingestedCount).toBe(2)
  })

  it("batchAcceptCampaignDrafts 显式透传 awaitCommunitySummary: true，确保异步社区摘要模式下回读不误判 pending", async () => {
    mocks.ingestChapter.mockResolvedValueOnce(verifiedIngest(1))
    const asyncNovelConfig = { ...CRUISE_FULL_CONFIG, communitySummaryAsync: true }
    const acceptResult = await batchAcceptCampaignDrafts(
      "/mock/project",
      [await reviewedChapter(1, "这是第一章正式内容", { title: "第一章 风起", taskBrief: "brief-1" })],
      {
        autoIngest: true,
        llmConfig: mockLlmConfig,
        novelConfig: asyncNovelConfig,
      },
    )

    expect(acceptResult.acceptedCount).toBe(1)
    expect(acceptResult.ingestedCount).toBe(1)
    expect(mocks.ingestChapter).toHaveBeenCalledTimes(1)
    expect(mocks.ingestChapter.mock.calls[0]?.[4]).toMatchObject({
      llmConfig: mockLlmConfig,
      novelConfig: asyncNovelConfig,
      awaitCommunitySummary: true,
    })
  })

  it("DF-1: 晋升通道失败不直写、不计入成功，后续章仍提交", async () => {
    mocks.commitAcceptedDeepChapterDraft
      .mockRejectedValueOnce(new Error("status.json 不可用"))
      .mockResolvedValue(undefined)

    const res = await batchAcceptCampaignDrafts("/mock/project", [
      await reviewedChapter(1, "第一章失败内容", { taskBrief: "b1" }),
      await reviewedChapter(2, "第二章成功内容", { taskBrief: "b2" }),
    ],
    {
      autoIngest: false,
    })

    expect(res.acceptedCount).toBe(1)
    expect(res.acceptedCount).toBe(res.chapterPaths.length)
    expect(res.chapterPaths).toEqual([
      "/mock/project/wiki/chapters/chapter-002.md",
    ])
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.registerManagedCampaignDraft).toHaveBeenCalledTimes(2)
    expect(mocks.commitAcceptedDeepChapterDraft).toHaveBeenCalledTimes(2)
  })

  it("全自动巡航模式 (cruiseMode: true)：门控全绿时自动提交晋升与事实库双写", async () => {
    const decisionGates = buildDecisionGates([], 0)
    mocks.ingestChapter.mockResolvedValueOnce(verifiedIngest(1)).mockResolvedValueOnce(verifiedIngest(2))
    mocks.runDeepChapterGeneration.mockResolvedValue({
      finalContent: "巡航生成的正文内容",
      taskBrief: "brief",
      draftContent: "draft",
      reviewResults: [],
      revised: false,
      decisionGates,
      finalConsistencyReviewed: true,
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })

    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      onProgress,
    })

    expect(report.completedChapters).toBe(2)
    expect(report.results[0].autoAccepted).toBe(true)
    expect(report.results[1].autoAccepted).toBe(true)
    expect(report.results.every((chapter) => chapter.autoIngested === true)).toBe(true)
    expect(report.summary.allPassed).toBe(true)
    // 验证触发了两次正式晋升通道落盘和两次事实摄取（收拢后不再直写）
    expect(mocks.commitAcceptedDeepChapterDraft).toHaveBeenCalledTimes(2)
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.ingestChapter).toHaveBeenCalledTimes(2)
    expect(mocks.registerManagedCampaignDraft).toHaveBeenCalledTimes(2)
    for (const call of mocks.registerManagedCampaignDraft.mock.calls) {
      expect(call[0].decisionGates).toEqual(decisionGates)
      expect(call[0].finalConsistencyReviewed).toBe(true)
    }
  })

  it("counts only verified memory while separately reporting formally accepted cruise chapters", async () => {
    const pending = { ...verifiedIngest(1), pendingProjections: ["rebuild_graph"] }
    const receiptless = { ...verifiedIngest(2), projectionReceipt: undefined }
    mocks.ingestChapter
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(receiptless)
      .mockResolvedValueOnce(verifiedIngest(3))
    mocks.runDeepChapterGeneration.mockResolvedValue(generatedBody("已复核的正文。", {
      decisionGates: buildDecisionGates([], 0), finalConsistencyReviewed: true,
    }))

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project", startChapter: 1, chapterCount: 3, llmConfig: mockLlmConfig, cruiseMode: true, confirmAutoAccept: true,
    })

    expect(report.results.map((chapter) => [chapter.autoAccepted, chapter.autoIngested])).toEqual([
      [true, false], [true, false], [true, true],
    ])
    expect(report.summary.allPassed).toBe(true)
  })

  it.each([
    { decisionGates: buildDecisionGates([], 0) },
    { decisionGates: buildDecisionGates(p0Findings, 1), finalConsistencyReviewed: true, reviewResults: p0Findings },
  ])("pauses ready cruise output with no valid adoption receipt: %o", async (gates) => {
    mocks.runDeepChapterGeneration.mockResolvedValueOnce(generatedBody("预演正文。", gates))
    const onProgress = vi.fn()
    const arbitrationProvider = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project", startChapter: 1, chapterCount: 2, llmConfig: mockLlmConfig,
      cruiseMode: true, confirmAutoAccept: true, onProgress, arbitrationProvider,
    })

    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledOnce()
    expect(report.results).toMatchObject([{ status: "ready", autoAccepted: false, autoIngested: false }])
    expect(report.results[0].reviewedBodySha256).toBeUndefined()
    expect(report.summary).toMatchObject({ readyCount: 1, allPassed: false })
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      stage: "cruise-paused", message: expect.stringContaining("缺少与正文绑定的复核凭证"),
    }))
    expect(arbitrationProvider).not.toHaveBeenCalled()
    expect(mocks.registerManagedCampaignDraft).not.toHaveBeenCalled()
    expect(mocks.commitAcceptedDeepChapterDraft).not.toHaveBeenCalled()
    expect(mocks.ingestChapter).not.toHaveBeenCalled()
  })

  it("全自动巡航模式安全挂起：某章出现 blocked 时停止后续连写并保留现场", async () => {
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce({
        finalContent: "第一章全绿",
        taskBrief: "brief1",
        draftContent: "draft1",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第二章出现严重冲突",
        taskBrief: "brief2",
        draftContent: "draft2",
        reviewResults: p0Findings,
        revised: false,
        decisionGates: buildDecisionGates(p0Findings, 3, true),
        manualReviewRequired: true,
        retryCount: 3,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第三章（不应被执行）",
        taskBrief: "brief3",
        draftContent: "draft3",
        reviewResults: [],
        revised: false,
        decisionGates: previewGates(),
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })

    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 3,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      onProgress,
    })

    // 第一章成功自动晋升，第二章 blocked 后中断，第三章未被调度
    expect(report.results).toHaveLength(2)
    expect(report.results[0].autoAccepted).toBe(true)
    expect(report.results[1].status).toBe("blocked")
    expect(report.results[1].autoAccepted).toBe(false)
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(2)
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "cruise-paused",
      }),
    )
  })

  it("触发 onThinking 回调并支持 buildChapterRequest 与 partial 状态", async () => {
    mocks.runDeepChapterGeneration.mockImplementationOnce(async (_input, callbacks) => {
      callbacks?.onThinking?.("正在思考剧情走向并构建人物心理变化...")
      return {
        finalContent: "部分内容",
        taskBrief: "brief",
        draftContent: "draft",
        reviewResults: [],
        revised: false,
        decisionGates: previewGates(),
        manualReviewRequired: false,
        retryCount: 0,
        partial: true,
        partialReason: "hit token limit",
      }
    })

    const onProgress = vi.fn()
    const buildChapterRequest = vi.fn(async (num: number) => `特别定制的第 ${num} 章任务需求`)

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      buildChapterRequest,
      onProgress,
    })

    expect(buildChapterRequest).toHaveBeenCalledWith(1)
    expect(report.results[0].status).toBe("partial")
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "thinking",
        message: expect.stringContaining("正在思考剧情走向"),
      }),
    )
  })

  it("单章遭遇异常时记录 failed 状态并在非巡航模式下继续后续推进", async () => {
    mocks.runDeepChapterGeneration
      .mockRejectedValueOnce(new Error("网络异常中断"))
      .mockRejectedValueOnce("字符串异常")
      .mockResolvedValueOnce({
        finalContent: "第三章成功",
        taskBrief: "brief",
        draftContent: "draft",
        reviewResults: [],
        revised: false,
        decisionGates: previewGates(),
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })

    const onChapterComplete = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 3,
      llmConfig: mockLlmConfig,
      onChapterComplete,
    })

    expect(report.results).toHaveLength(3)
    expect(report.results[0].status).toBe("failed")
    expect(report.results[0].error).toBe("网络异常中断")
    expect(report.results[1].status).toBe("failed")
    expect(report.results[1].error).toBe("字符串异常")
    expect(report.results[2].status).toBe("ready")
    expect(report.summary.allPassed).toBe(false)
    expect(report.summary.failedCount).toBe(2)
  })

  it("巡航模式下遇到不可恢复异常立即中断战役", async () => {
    mocks.runDeepChapterGeneration.mockRejectedValueOnce(new Error("巡航严重错误"))

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
    })

    expect(report.results).toHaveLength(1)
    expect(report.results[0].status).toBe("failed")
  })

  it("巡航模式下自动晋升异常被捕获且不崩溃整个流程", async () => {
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "成功内容",
      taskBrief: "brief",
      draftContent: "draft",
      reviewResults: [],
      revised: false,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })
    mocks.commitAcceptedDeepChapterDraft.mockRejectedValueOnce(new Error("status.json 不可用"))

    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      onProgress,
    })

    expect(report.results[0]).toMatchObject({ status: "ready", autoAccepted: false, autoIngested: false })
    expect(report.summary.allPassed).toBe(false)
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      stage: "cruise-paused", message: expect.stringContaining("正式正文未验收落盘"),
    }))
    // W2-3：自动晋升失败时，未接受正文落盘至 .qm-drafts/ 并写明 adoption_gate: passed（严禁写入 wiki/chapters/）
    expect(report.results[0].draftId).toBeTruthy()
    expect(report.results[0].draftPath).toBe(`/mock/project/.qm-drafts/${report.results[0].draftId}.md`)
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(mocks.writeFileAtomic.mock.calls[0]?.[0]).toBe(report.results[0].draftPath)
    expect(mocks.writeFileAtomic.mock.calls.some(([p]) => String(p).includes("/wiki/chapters/"))).toBe(false)
    const persistedDraft = mocks.files.get(report.results[0].draftPath!)?.toString("utf8") ?? ""
    expect(persistedDraft).toContain("adoption_gate: passed")
    expect(persistedDraft).toContain("成功内容")
  })

  it("batchAcceptCampaignDrafts 默认标题回退与过滤空白内容", async () => {
    const res = await batchAcceptCampaignDrafts("/mock/project", [
      await reviewedChapter(7, "第七章内容", { title: undefined }),
      await reviewedChapter(8, "   "),
    ])
    expect(res.acceptedCount).toBe(1)
    const written = mocks.commitAcceptedDeepChapterDraft.mock.calls[0][0].finalChapterContent
    expect(readFrontmatterTitle(written)).toBe("第7章")
    expect(written.split("\n---\n")[1]).toBe("第七章内容")
  })

  it("batchAcceptCampaignDrafts 裸标题 + 正文富 H1 → 落盘为单一 canonical 富标题（不产生双 H1）", async () => {
    const res = await batchAcceptCampaignDrafts("/mock/project", [
      await reviewedChapter(1, "# 第1章 身体赎回倒计时\n\n白曦在门口站了两秒。"),
    ])
    expect(res.acceptedCount).toBe(1)
    const written = mocks.commitAcceptedDeepChapterDraft.mock.calls[0][0].finalChapterContent
    // frontmatter 标题已升级为富标题（引号形式由 yaml 序列化决定，只校验解析值）
    expect(readFrontmatterTitle(written)).toBe("第1章 身体赎回倒计时")
    // 单一 canonical H1：不再同时出现「# 第1章」与「# 第1章 身体赎回倒计时」两条标题行
    const h1Lines = written.split("\n").filter((line) => /^#\s+/.test(line))
    expect(h1Lines).toEqual(["# 第1章 身体赎回倒计时"])
  })

  it("writes the exact reviewed body including fences and gives a later attempt its own draft", async () => {
    const { registerManagedCampaignDraft, novelDraftArtifactPath, loadNovelDraftArtifact } = await vi.importActual<typeof import("../novel-session-status")>("../novel-session-status")
    const { commitAcceptedDeepChapterDraft } = await vi.importActual<typeof import("../chapter/formal-writeback")>("../chapter/formal-writeback")
    mocks.registerManagedCampaignDraft.mockImplementation(registerManagedCampaignDraft)
    mocks.commitAcceptedDeepChapterDraft.mockImplementation(commitAcceptedDeepChapterDraft)
    const body = "```markdown\n# 第1章 雨夜\n\n白曦推门而入。\n```\n"
    const reviewed = await reviewedChapter(1, body)
    const res = await batchAcceptCampaignDrafts("/mock/project", [
      reviewed,
    ])

    expect(res.acceptedCount).toBe(1)
    const [path] = res.chapterPaths
    const written = mocks.files.get(path)?.toString("utf8") ?? ""
    expect(written).toContain("chapter_status: final")
    expect(written.split("\n---\n")[1]).toBe(body)
    const firstId = mocks.registerManagedCampaignDraft.mock.calls[0][0].conversationId
    const firstPath = novelDraftArtifactPath("/mock/project", firstId)
    const firstDraftBytes = mocks.files.get(firstPath)
    expect(await loadNovelDraftArtifact("/mock/project", firstId)).toMatchObject({
      draft_status: "accepted",
      chapter_number: 1,
      content: body,
      adoption_gate: { status: "passed", bodySha256: reviewed.reviewedBodySha256 },
    })

    // 删除正式文件后重试，新的受管草稿不能覆盖已采纳草稿。
    mocks.files.delete(path)
    const retry = await batchAcceptCampaignDrafts("/mock/project", [await reviewedChapter(1, "重新审查后的正文。")])
    const retryId = mocks.registerManagedCampaignDraft.mock.calls[1][0].conversationId
    expect(retry.acceptedCount).toBe(1)
    expect(retryId).not.toBe(firstId)
    expect(mocks.files.get(firstPath)).toEqual(firstDraftBytes)
  })

  it("does not register, write or ingest a mutated body, a receiptless draft, or P0-blocked content", async () => {
    const changed = { ...await reviewedChapter(1, "original body"), content: "original body " }
    const receiptless = { ...await reviewedChapter(2, "receiptless body"), reviewedBodySha256: undefined }
    const blocked = await reviewedChapter(3, "blocked body", { decisionGates: buildDecisionGates(p0Findings, 1) })

    await expect(batchAcceptCampaignDrafts("/mock/project", [changed, receiptless, blocked], {
      autoIngest: true, llmConfig: mockLlmConfig,
    })).resolves.toEqual({ acceptedCount: 0, ingestedCount: 0, chapterPaths: [] })

    expect(mocks.registerManagedCampaignDraft).not.toHaveBeenCalled()
    expect(mocks.commitAcceptedDeepChapterDraft).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.ingestChapter).not.toHaveBeenCalled()
  })

  it("leaves a conflicting substantive target untouched instead of registering or accepting it", async () => {
    const chapterPath = "/mock/project/wiki/chapters/chapter-004.md"
    const existing = Buffer.from("---\ntype: chapter\nchapter_number: 4\nchapter_status: final\n---\n旧正文。", "utf8")
    mocks.files.set(chapterPath, existing)
    const chapter = await reviewedChapter(4, "新正文。")

    await expect(batchAcceptCampaignDrafts("/mock/project", [chapter])).resolves.toEqual({
      acceptedCount: 0, chapterPaths: [], ingestedCount: 0,
    })
    expect(mocks.registerManagedCampaignDraft).not.toHaveBeenCalled()
    expect(mocks.commitAcceptedDeepChapterDraft).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.files.get(chapterPath)).toEqual(existing)
  })

  it("adopts only the unchanged skeleton handed off by the incubator", async () => {
    const { unpackOutlineToChapterFiles } = await import("../planning/outline-chapter-unpack")
    const { registerManagedCampaignDraft } = await vi.importActual<typeof import("../novel-session-status")>("../novel-session-status")
    const { commitAcceptedDeepChapterDraft } = await vi.importActual<typeof import("../chapter/formal-writeback")>("../chapter/formal-writeback")
    mocks.registerManagedCampaignDraft.mockImplementation(registerManagedCampaignDraft)
    mocks.commitAcceptedDeepChapterDraft.mockImplementation(commitAcceptedDeepChapterDraft)
    const projectPath = "/mock/project"
    const skeletons = await unpackOutlineToChapterFiles({
      projectPath,
      outlineContent: "## 第1章 风起\n第一章提纲。\n\n## 第2章 云涌\n第二章提纲。",
    })
    const [unchangedPath, changedPath] = skeletons.createdFiles
    const changed = Buffer.from(`${mocks.files.get(changedPath)?.toString("utf8")}作者修改。`, "utf8")
    mocks.files.set(changedPath, changed)
    const body = "完整复核正文。"

    const accepted = await batchAcceptCampaignDrafts(projectPath, [await reviewedChapter(1, body), await reviewedChapter(2, body)], {
      incubationSkeletons: skeletons.createdSkeletons,
    })

    expect(accepted).toEqual({ acceptedCount: 1, chapterPaths: [unchangedPath], ingestedCount: 0 })
    expect(mocks.files.get(unchangedPath)?.toString("utf8")).toContain("chapter_status: final")
    expect(mocks.files.get(unchangedPath)?.toString("utf8").split("\n---\n")[1]).toBe(body)
    expect(mocks.files.get(changedPath)).toEqual(changed)
  })

  it("batchAcceptCampaignDrafts 单章事实摄取失败时记录日志且不中断后续章节", async () => {
    mocks.ingestChapter.mockRejectedValueOnce(new Error("事实摄取超时"))

    const res = await batchAcceptCampaignDrafts(
      "/mock/project",
      [
        await reviewedChapter(10, "第十章内容"),
      ],
      {
        autoIngest: true,
        llmConfig: mockLlmConfig,
      },
    )

    expect(res.acceptedCount).toBe(1)
    expect(res.ingestedCount).toBe(0)
  })

  it("在已取消信号下发生异常时退出循环", async () => {
    const controller = new AbortController()
    mocks.runDeepChapterGeneration.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error("异常中断")
    })

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      signal: controller.signal,
    })

    expect(report.results).toHaveLength(1)
    expect(report.results[0].status).toBe("failed")
  })

  it("batchAcceptCampaignDrafts 在 llmConfig.model 为空时回退 default 模型，或 autoIngest 为 false 时跳过摄取", async () => {
    const res = await batchAcceptCampaignDrafts(
      "/mock/project",
      [
        await reviewedChapter(11, "第十一章内容"),
      ],
      {
        autoIngest: true,
        llmConfig: { ...mockLlmConfig, model: undefined as unknown as string },
      },
    )

    expect(res.acceptedCount).toBe(1)
    expect(mocks.ingestChapter).toHaveBeenCalledWith(
      "/mock/project",
      "/mock/project/wiki/chapters/chapter-011.md",
      "default",
      undefined,
      expect.anything(),
    )

    // autoIngest 为 false 时直接跳过
    const resNoIngest = await batchAcceptCampaignDrafts(
      "/mock/project",
      [
        await reviewedChapter(12, "第十二章内容"),
      ],
      {
        autoIngest: false,
      },
    )
    expect(resNoIngest.acceptedCount).toBe(1)
    expect(resNoIngest.ingestedCount).toBe(0)
  })

  it("batchAcceptCampaignDrafts 动态模块导入失败时捕获异常并记录日志", async () => {
    const chapter = await reviewedChapter(13, "第十三章内容")
    const spy = vi.spyOn(Promise, "all").mockRejectedValueOnce(new Error("模块加载器崩溃"))

    const res = await batchAcceptCampaignDrafts(
      "/mock/project",
      [chapter],
      {
        autoIngest: true,
        llmConfig: mockLlmConfig,
      },
    )

    expect(res.acceptedCount).toBe(1)
    expect(res.ingestedCount).toBe(0)
    spy.mockRestore()
  })

  it("filterAcceptableChapters 仅保留带复核凭证、未自动落盘且正文非空的就绪章节", async () => {
    const out = filterAcceptableChapters([
      await reviewedChapter(1, "正文"),
      await reviewedChapter(2, "正文", { status: "blocked" }),
      await reviewedChapter(3, "   "),
      await reviewedChapter(4, "正文", { status: "partial" }),
      await reviewedChapter(5, "正文", { autoAccepted: true }),
      { ...await reviewedChapter(6, "正文"), reviewedBodySha256: undefined },
    ])
    expect(out.map((c) => c.chapterNumber)).toEqual([1])
  })

  it("F3: arbitrationProvider 缺省时保持现有 paused 行为", async () => {
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce({
        finalContent: "第一章全绿",
        taskBrief: "brief1",
        draftContent: "draft1",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第二章出现严重冲突",
        taskBrief: "brief2",
        draftContent: "draft2",
        reviewResults: p0Findings,
        revised: false,
        decisionGates: buildDecisionGates(p0Findings, 3, true),
        manualReviewRequired: true,
        retryCount: 3,
        partial: false,
        partialReason: null,
      })

    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 3,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      onProgress,
    })

    // 未传 arbitrationProvider：第二章 blocked 后安全挂起，第三章未被调度
    expect(report.results).toHaveLength(2)
    expect(report.results[1].status).toBe("blocked")
    expect(report.results[1].skipped).toBeFalsy()
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(2)
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "arbitration-pending" }),
    )
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "cruise-paused" }),
    )
  })

  it("F3: retry 指令用 revisedBrief 重跑成功后继续下一章", async () => {
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce({
        finalContent: "第一章首跑被门控阻断",
        taskBrief: "brief1",
        draftContent: "draft1",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates(p0Findings, 3, true),
        manualReviewRequired: true,
        retryCount: 3,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第一章重跑后全绿",
        taskBrief: "revised-brief-1",
        draftContent: "draft1-retry",
        reviewResults: [],
        revised: true,
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第二章全绿",
        taskBrief: "brief2",
        draftContent: "draft2",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })

    const provider = vi.fn(
      async (_req: ArbitrationRequest): Promise<ArbitrationDirective | null> => ({
        action: "retry-rebrief",
        revisedBrief: "revised-brief-1",
        reason: "放宽门限后重跑",
      }),
    )
    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      buildChapterRequest: async (num: number) => `brief-${num}`,
      arbitrationProvider: provider,
      onProgress,
    })

    expect(provider).toHaveBeenCalledTimes(1)
    const arbReq = provider.mock.calls[0][0] as ArbitrationRequest
    expect(arbReq.chapterNumber).toBe(1)
    expect(arbReq.status).toBe("blocked")
    // 重跑确实用 revisedBrief 作为本章请求
    const retryInput = mocks.runDeepChapterGeneration.mock.calls[1][0] as { userRequest: string }
    expect(retryInput.userRequest).toBe("revised-brief-1")
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(3)
    expect(report.results).toHaveLength(2)
    expect(report.results[0].status).toBe("ready")
    expect(report.results[1].status).toBe("ready")
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "arbitration-retry" }),
    )
    expect(onProgress).not.toHaveBeenCalledWith(
      expect.objectContaining({ stage: "cruise-paused" }),
    )
  })

  it("F3: retry 重跑仍失败则 paused（单章只重跑一次）", async () => {
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce({
        finalContent: "第一章首跑被阻断",
        taskBrief: "brief1",
        draftContent: "draft1",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates(p0Findings, 3, true),
        manualReviewRequired: true,
        retryCount: 3,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第一章重跑仍被阻断",
        taskBrief: "revised-brief-1",
        draftContent: "draft1-retry",
        reviewResults: [],
        revised: true,
        decisionGates: buildDecisionGates(p0Findings, 3, true),
        manualReviewRequired: true,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })

    const provider = vi.fn(
      async (_req: ArbitrationRequest): Promise<ArbitrationDirective | null> => ({
        action: "retry-rebrief",
        revisedBrief: "revised-brief-1",
        reason: "再次尝试",
      }),
    )
    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      arbitrationProvider: provider,
      onProgress,
    })

    // 首跑 + 重跑各一次，重跑仍失败则挂起，不再二次仲裁
    expect(provider).toHaveBeenCalledTimes(1)
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(2)
    expect(report.results).toHaveLength(1)
    expect(report.results[0].status).toBe("blocked")
    expect(report.results[0].skipped).toBeFalsy()
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "arbitration-retry" }),
    )
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "cruise-paused" }),
    )
  })

  it("F3: a retry that is only ready without formal acceptance still pauses", async () => {
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce(generatedBody("首跑未通过。", {
        decisionGates: buildDecisionGates(p0Findings, 1, true),
        reviewResults: p0Findings,
        manualReviewRequired: true,
      }))
      .mockResolvedValueOnce(generatedBody("重跑正文未获复核凭证。", { decisionGates: buildDecisionGates([], 0) }))
    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project", startChapter: 1, chapterCount: 2, llmConfig: mockLlmConfig, cruiseMode: true, confirmAutoAccept: true,
      arbitrationProvider: async () => ({ action: "retry-rebrief", reason: "测试修订", revisedBrief: "重写本章" }),
      onProgress,
    })

    expect(report.results).toMatchObject([{ status: "ready", autoAccepted: false }])
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(2)
    expect(mocks.commitAcceptedDeepChapterDraft).not.toHaveBeenCalled()
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      stage: "cruise-paused", message: expect.stringContaining("缺少与正文绑定的复核凭证"),
    }))
  })

  it("F3: skip 指令标记跳过并继续下一章", async () => {
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce({
        finalContent: "第一章出现严重冲突",
        taskBrief: "brief1",
        draftContent: "draft1",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates(p0Findings, 3, true),
        manualReviewRequired: true,
        retryCount: 3,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第二章全绿",
        taskBrief: "brief2",
        draftContent: "draft2",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })

    const provider = vi.fn(
      async (_req: ArbitrationRequest): Promise<ArbitrationDirective | null> => ({
        action: "skip-chapter",
        reason: "本章冲突跳过",
      }),
    )
    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      arbitrationProvider: provider,
      onProgress,
    })

    expect(provider).toHaveBeenCalledTimes(1)
    // 跳过章不重跑，下一章照常推进
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(2)
    expect(report.results).toHaveLength(2)
    expect(report.results[0].status).toBe("blocked")
    expect(report.results[0].skipped).toBe(true)
    expect(report.results[1].status).toBe("ready")
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "arbitration-skip" }),
    )
    expect(onProgress).not.toHaveBeenCalledWith(
      expect.objectContaining({ stage: "cruise-paused" }),
    )
  })

  it("F3: provider 返回 null 指令时保持 paused", async () => {
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "第一章出现严重冲突",
      taskBrief: "brief1",
      draftContent: "draft1",
      reviewResults: [],
      revised: false,
      decisionGates: buildDecisionGates(p0Findings, 3, true),
      manualReviewRequired: true,
      retryCount: 3,
      partial: false,
      partialReason: null,
    })

    const provider = vi.fn(
      async (_req: ArbitrationRequest): Promise<ArbitrationDirective | null> => null,
    )
    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      arbitrationProvider: provider,
      onProgress,
    })

    expect(provider).toHaveBeenCalledTimes(1)
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(1)
    expect(report.results).toHaveLength(1)
    expect(report.results[0].status).toBe("blocked")
    expect(report.results[0].skipped).toBeFalsy()
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "cruise-paused" }),
    )
  })

  it("M2: 缺省novelConfig走满血预设（sceneBreakdown默认开）；显式传入优先", async () => {
    expect(CRUISE_FULL_CONFIG.sceneBreakdownEnabled).toBe(true)
    mocks.runDeepChapterGeneration.mockResolvedValue({
      finalContent: "满血巡航正文",
      taskBrief: "brief",
      draftContent: "draft",
      reviewResults: [],
      revised: false,
      decisionGates: previewGates(),
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })
    // 缺省：不断言内部novelConfig值，只验满血链路不断且门控全绿可晋升
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
    })
    expect(report.results[0].status).toBe("ready")
    const calls = mocks.runDeepChapterGeneration.mock.calls
    const lastCall = calls[calls.length - 1]?.[0] as { novelConfig?: { sceneBreakdownEnabled?: boolean } }
    expect(lastCall.novelConfig?.sceneBreakdownEnabled).toBe(true)
  })
})


describe("campaign-runner 覆盖率增补：F2 零成本约束/R3 遥测/仲裁异常路径", () => {
  // 自包含隔离：本块不依赖外层 describe 的 beforeEach，逐用例重置全部 mock
  // （调用记录 + 实现），避免 Once 队列与调用下标串味。
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.runDeepChapterGeneration.mockReset()
    mocks.createDirectory.mockReset()
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockReset()
    mocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      mocks.files.set(path, Buffer.from(content, "utf8"))
    })
    mocks.commitAcceptedDeepChapterDraft.mockReset()
    mocks.commitAcceptedDeepChapterDraft.mockResolvedValue(undefined)
    mocks.registerManagedCampaignDraft.mockReset()
    mocks.registerManagedCampaignDraft.mockResolvedValue("draft://autonomous-campaign")
    mocks.ingestChapter.mockReset()
    mocks.ingestChapter.mockResolvedValue({ snapshot: null, failReason: "no_llm" })
    mocks.appendStageMetric.mockReset()
    mocks.appendStageMetric.mockResolvedValue(undefined)
    mocks.updateNovelSessionStatus.mockReset()
    mocks.updateNovelSessionStatus.mockResolvedValue(undefined)
    mocks.buildNextStatus.mockReset()
    mocks.buildNextStatus.mockImplementation((base: unknown, overrides: unknown) => ({
      ...((base ?? {}) as Record<string, unknown>),
      ...((overrides ?? {}) as Record<string, unknown>),
    }))
    mocks.listBindableNovelCharacters.mockReset()
    mocks.listBindableNovelCharacters.mockResolvedValue([])
    mocks.loadBinding.mockReset()
    mocks.loadBinding.mockResolvedValue(null)
    mocks.loadSegmentSummaries.mockReset()
    mocks.loadSegmentSummaries.mockResolvedValue({})
    mocks.getLatestSegmentSummaryText.mockReset()
    mocks.getLatestSegmentSummaryText.mockReturnValue("")
    mocks.enrichWithEventPool.mockReset()
    mocks.enrichWithEventPool.mockImplementation(async (input: { request: string }) => `${input.request}\n\n【mock事件池】`)
    mocks.loadOutlineModel.mockReset()
    mocks.loadOutlineModel.mockResolvedValue({ model: null, migratedFrom: null })
    mocks.getChapterVolumes.mockReset()
    mocks.getChapterVolumes.mockResolvedValue([])
  })

  function readyOnce(reviewed = false) {
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "正文内容，故事自然展开，情节完整。",
      taskBrief: "brief-x",
      draftContent: "draft-x",
      reviewResults: [],
      revised: false,
      decisionGates: reviewed ? buildDecisionGates([], 0) : previewGates(),
      finalConsistencyReviewed: reviewed,
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })
  }

  function blockedOnce() {
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "门控失败章节正文",
      taskBrief: "brief-bad",
      draftContent: "draft-bad",
      reviewResults: p0Findings,
      revised: false,
      decisionGates: buildDecisionGates(p0Findings, 3, true),
      manualReviewRequired: true,
      retryCount: 3,
      partial: false,
      partialReason: null,
    })
  }

  it("绑定含视点 + 可绑定人物 → 零成本注入 pov 约束（182-193/289 真分支）", async () => {
    mocks.loadBinding.mockResolvedValue({ frameworkId: "fw", pov: "寨主" })
    mocks.listBindableNovelCharacters.mockResolvedValue(["寨主", "军师"])
    readyOnce()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
    })
    expect(report.results).toHaveLength(1)
    const input = mocks.runDeepChapterGeneration.mock.calls[0][0]
    // pov 约束与人物约束都进入装配后的 userRequest；军师为非视点人物一并传入
    expect(String(input.userRequest)).toContain("寨主")
    expect(mocks.enrichWithEventPool).not.toHaveBeenCalled()
  })

  it("人物/绑定读取失败 → 降级空约束不断巡航（277/284 catch）", async () => {
    mocks.listBindableNovelCharacters.mockRejectedValueOnce(new Error("entities down"))
    mocks.loadBinding.mockRejectedValueOnce(new Error("binding down"))
    readyOnce()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
    })
    expect(report.results).toHaveLength(1)
    expect(report.results[0].status).toBe("ready")
  })

  it("enableEventPool 開启 → 事件池注入装配 userRequest（299-307）", async () => {
    readyOnce()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      enableEventPool: true,
    })
    expect(report.results[0].status).toBe("ready")
    expect(mocks.enrichWithEventPool).toHaveBeenCalledTimes(1)
    expect(mocks.enrichWithEventPool.mock.calls[0][0]).toEqual(
      expect.objectContaining({ chapterNumber: 1, totalChapters: 1, characters: [] }),
    )
    const input = mocks.runDeepChapterGeneration.mock.calls[0][0]
    expect(String(input.userRequest)).toContain("【mock事件池】")
  })

  it("墙钟回拨 → stageLatencyMs 钳 0（201 cond-expr 真分支）", async () => {
    readyOnce()
    const nowSpy = vi.spyOn(Date, "now")
    // 严格递减时钟：任一 chapterT0 都大于其后所有读数 → d 恒负 → 必走钳制分支。
    // 若实现去掉钳制，latencyMs 将为负数，断言即变红。
    let t = 10 ** 12
    nowSpy.mockImplementation(() => (t -= 1))
    try {
      const report = await runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 1,
        chapterCount: 1,
        llmConfig: mockLlmConfig,
      })
      expect(report.results[0].status).toBe("ready")
      expect(mocks.appendStageMetric).toHaveBeenCalledWith(
        "/mock/project",
        expect.objectContaining({ latencyMs: 0 }),
      )
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("会话指针 mutator 见空会话 → 两处三元走 null 分支（246/646）", async () => {
    readyOnce()
    mocks.updateNovelSessionStatus.mockImplementation(
      async (_pp: unknown, mutator: (s: unknown) => unknown) => {
        mutator(null)
        return undefined
      },
    )
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
    })
    expect(report.results[0].status).toBe("ready")
    expect(mocks.updateNovelSessionStatus).toHaveBeenCalledTimes(2)
  })

  it("仲裁 provider 抛错 → 警告后保持安全挂起（430-433 + 暂停尾）", async () => {
    blockedOnce()
    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      arbitrationProvider: async () => {
        throw new Error("arb down")
      },
      onProgress,
    })
    expect(report.results).toHaveLength(1)
    expect(report.results[0].status).toBe("blocked")
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "cruise-paused" }),
    )
    // 暂停尾 R3 终局指标照写（appendStageMetric 已 mock 为函数）
    expect(mocks.appendStageMetric).toHaveBeenCalledWith(
      "/mock/project",
      expect.objectContaining({ stage: "campaign:chapter" }),
    )
  })

  it("仲裁指令非法（缺 revisedBrief）→ 警告后保持安全挂起（439-442）", async () => {
    blockedOnce()
    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      arbitrationProvider: async () => ({ action: "retry-rebrief", reason: "放宽门限" }),
      onProgress,
    })
    expect(report.results).toHaveLength(1)
    expect(report.results[0].status).toBe("blocked")
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "cruise-paused" }),
    )
  })

  it("自动晋升通道抛错 → 警告且本章 autoAccepted 为 false（388）", async () => {
    readyOnce(true)
    mocks.createDirectory.mockRejectedValueOnce(new Error("mkdir down"))
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
    })
    expect(report.results).toHaveLength(1)
    expect(report.results[0].status).toBe("ready")
    expect(report.results[0].autoAccepted).toBe(false)
  })

  it("段摘要加载失败 → 前情承接降级空串不断巡航（585）", async () => {
    mocks.loadSegmentSummaries.mockRejectedValueOnce(new Error("seg down"))
    readyOnce()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
    })
    expect(report.results[0].status).toBe("ready")
    expect(mocks.getLatestSegmentSummaryText).not.toHaveBeenCalled()
  })

  it("taskBrief 缺失 → 晋升请求回退默认文案（736-737）", async () => {
    const res = await batchAcceptCampaignDrafts(
      "/mock/project",
      [
        await reviewedChapter(7, "正文内容足够长", { taskBrief: "", title: "" }),
      ],
      { autoIngest: false },
    )
    expect(res.acceptedCount).toBe(1)
    expect(mocks.registerManagedCampaignDraft).toHaveBeenCalledWith(
      expect.objectContaining({ userRequest: "请撰写第 7 章正文。" }),
    )
  })
})

describe("campaign-runner 覆盖率增补第二轮：绑定无视点回退", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.runDeepChapterGeneration.mockReset()
    mocks.createDirectory.mockReset()
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockReset()
    mocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      mocks.files.set(path, Buffer.from(content, "utf8"))
    })
    mocks.commitAcceptedDeepChapterDraft.mockReset()
    mocks.commitAcceptedDeepChapterDraft.mockResolvedValue(undefined)
    mocks.registerManagedCampaignDraft.mockReset()
    mocks.registerManagedCampaignDraft.mockResolvedValue("draft://autonomous-campaign")
    mocks.ingestChapter.mockReset()
    mocks.ingestChapter.mockResolvedValue({ snapshot: null, failReason: "no_llm" })
    mocks.appendStageMetric.mockReset()
    mocks.appendStageMetric.mockResolvedValue(undefined)
    mocks.updateNovelSessionStatus.mockReset()
    mocks.updateNovelSessionStatus.mockResolvedValue(undefined)
    mocks.buildNextStatus.mockReset()
    mocks.listBindableNovelCharacters.mockReset()
    mocks.listBindableNovelCharacters.mockResolvedValue([])
    mocks.loadBinding.mockReset()
    mocks.loadSegmentSummaries.mockReset()
    mocks.loadSegmentSummaries.mockResolvedValue({})
    mocks.getLatestSegmentSummaryText.mockReset()
    mocks.getLatestSegmentSummaryText.mockReturnValue("")
    mocks.enrichWithEventPool.mockReset()
    mocks.loadOutlineModel.mockReset()
    mocks.loadOutlineModel.mockResolvedValue({ model: null, migratedFrom: null })
    mocks.getChapterVolumes.mockReset()
    mocks.getChapterVolumes.mockResolvedValue([])
  })

  it("绑定对象无有效视点字段 → extractBindingPovName 回退 null（193）", async () => {
    mocks.loadBinding.mockResolvedValue({ frameworkId: "fw", pov: "   ", viewpoint: 123 })
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "全绿正文内容，故事自然展开，情节完整。",
      taskBrief: "brief-x",
      draftContent: "draft-x",
      reviewResults: [],
      revised: false,
      decisionGates: previewGates(),
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
    })
    expect(report.results[0].status).toBe("ready")
    const input = mocks.runDeepChapterGeneration.mock.calls[0][0]
    expect(String(input.userRequest)).not.toContain("寨主")
  })

  it("W1-02 联动：阶段7润色改文经阶段7.6完成语义复核后，巡航模式可基于最终交付正文自动验收落盘", async () => {
    const actualDeepGen = await vi.importActual<typeof import("../chapter/deep-chapter-generation")>("../chapter/deep-chapter-generation")
    const { DEFAULT_NOVEL_CONFIG } = await import("@/stores/wiki-store")
    const makeUniqueProse = (seed: string) =>
      Array.from(
        { length: 40 },
        (_, i) => `第${i + 1}段：${seed}，门缝漏出的微光映在潮湿石阶上，脚步停在走廊拐角处等待回应。`,
      ).join("\n")
    const draftBody = makeUniqueProse("初稿里苏砚沿着廊檐试探推门")
    const polishedBody = makeUniqueProse("润色后暴雨砸在祠堂青瓦上苏砚收紧掌心锈钥匙")
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const deps = {
      buildContextPack: vi.fn(async () => ({
        task: "写第1章",
        chapterGoal: "推门查案",
        outline: "第1章：雨夜推门",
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
        mustDo: "推门查案",
        mustAvoid: "不越界剧透",
        nextChapterAdvice: "留下门后黑影",
        revisionDirectives: "",
      })),
      contextPackToPrompt: vi.fn(() => "上下文"),
      reviewChapter,
      streamChat: vi.fn(async (_cfg, messages, callbacks) => {
        const prompt = messages
          .map((m: { content: string | Array<{ type: string; text?: string }> }) =>
            typeof m.content === "string"
              ? m.content
              : m.content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join(""),
          )
          .join("\n")
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polishedBody)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draftBody)
        } else {
          callbacks.onToken("写作任务书：推门查案")
        }
        callbacks.onDone()
      }),
      gateEvidence: { appendEvents: vi.fn(async () => {}) },
    }
    mocks.ingestChapter.mockResolvedValueOnce(verifiedIngest(1))
    mocks.runDeepChapterGeneration.mockImplementationOnce(async (input, callbacks, _deps, signal) =>
      actualDeepGen.runDeepChapterGeneration(
        {
          ...input,
          novelConfig: {
            ...DEFAULT_NOVEL_CONFIG,
            deepChapterReview: true,
            autoGenerateChapterTitle: false,
            sceneBreakdownEnabled: false,
            outlineThrillSoftGateEnabled: false,
            stateDeltaLightCheckEnabled: false,
          },
        },
        callbacks,
        deps as never,
        signal,
      ),
    )

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
    })

    // 阶段4审初稿 + 阶段7.6复核润色终稿
    expect(reviewChapter).toHaveBeenCalledTimes(2)
    expect(reviewChapter.mock.calls[1][1]).toBe(polishedBody)
    expect(report.results[0].status).toBe("ready")
    expect(report.results[0].content).toBe(polishedBody)
    expect(report.results[0].autoAccepted).toBe(true)
    expect(report.results[0].autoIngested).toBe(true)
    expect(report.results[0].reviewedBodySha256).toBeTruthy()
    expect(mocks.registerManagedCampaignDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        finalContent: polishedBody,
        finalConsistencyReviewed: true,
      }),
    )
  })

  it("Draft-first 硬守卫：cruiseMode: true 但未传 confirmAutoAccept 时发出 cruise-draft-only 并保持 ready，不自动落盘", async () => {
    mocks.runDeepChapterGeneration.mockResolvedValue(
      generatedBody("门控全绿但未二次确认的正文。", {
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
      }),
    )
    const onProgress = vi.fn()

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      onProgress,
    })

    expect(report.completedChapters).toBe(2)
    expect(report.summary.allPassed).toBe(true)
    expect(report.results.every((r) => r.status === "ready" && r.autoAccepted === false && r.autoIngested === false)).toBe(true)
    expect(report.results.every((r) => Boolean(r.reviewedBodySha256))).toBe(true)
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "cruise-draft-only" }),
    )
    expect(mocks.registerManagedCampaignDraft).not.toHaveBeenCalled()
    expect(mocks.commitAcceptedDeepChapterDraft).not.toHaveBeenCalled()
    expect(mocks.ingestChapter).not.toHaveBeenCalled()
  })

  it("弧末结算真实接线：outlineModel 命中弧尾时发出 stage: arc-settlement 并记录 arcSettlementTriggered", async () => {
    mocks.loadOutlineModel.mockResolvedValueOnce({
      migratedFrom: null,
      model: {
        schemaVersion: 2,
        updatedAt: "2026-01-01",
        volumes: [
          {
            number: 1,
            title: "第一卷",
            arc: "初出茅庐",
            chapters: [
              {
                id: "v01c001", volume: 1, chapter: 1, title: "第一章", pov: "", arc: "入门篇",
                entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [],
                prose: { goal: "", scenes: [], emotion: "" }, updatedAt: "2026-01-01",
              },
              {
                id: "v01c002", volume: 1, chapter: 2, title: "第二章", pov: "", arc: "入门篇",
                entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [],
                prose: { goal: "", scenes: [], emotion: "" }, updatedAt: "2026-01-01",
              },
              {
                id: "v01c003", volume: 1, chapter: 3, title: "第三章", pov: "", arc: "宗门大比",
                entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [],
                prose: { goal: "", scenes: [], emotion: "" }, updatedAt: "2026-01-01",
              },
            ],
          },
        ],
      },
    })
    mocks.runDeepChapterGeneration.mockResolvedValue(generatedBody("正文", { decisionGates: previewGates() }))
    const onProgress = vi.fn()

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      onProgress,
    })

    expect(report.results[0].arcSettlementTriggered).toBeUndefined()
    expect(report.results[1].arcSettlementTriggered).toBe(true)
    expect(report.results[1].arcEndChapter).toBe(2)
    expect(report.arcSettlementTriggered).toBe(true)
    expect(report.arcSettlementChapters).toEqual([2])
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "arc-settlement",
        current: 2,
        total: 2,
      }),
    )
  })

  it("弧末结算真实接线：outlineModel 缺失时回退 getChapterVolumes；显式 arcEndChapters 可覆盖；读错非致命降级", async () => {
    mocks.loadOutlineModel.mockResolvedValueOnce({ model: null, migratedFrom: null })
    mocks.getChapterVolumes.mockResolvedValueOnce([
      { volumeNumber: 1, title: "第一卷", summary: "", chapterRangeStart: 1, chapterRangeEnd: 5 },
    ])
    mocks.runDeepChapterGeneration.mockResolvedValue(generatedBody("正文", { decisionGates: previewGates() }))
    const onProgressVol = vi.fn()

    const volReport = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 5,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      onProgress: onProgressVol,
    })
    expect(volReport.results[0].arcSettlementTriggered).toBe(true)
    expect(volReport.arcSettlementTriggered).toBe(true)
    expect(onProgressVol).toHaveBeenCalledWith(expect.objectContaining({ stage: "arc-settlement" }))

    // 显式 arcEndChapters + 读盘失败非致命降级
    mocks.loadOutlineModel.mockRejectedValueOnce(new Error("corrupt outline"))
    mocks.getChapterVolumes.mockRejectedValueOnce(new Error("search down"))
    const onProgressExplicit = vi.fn()
    const explicitReport = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 3,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      arcEndChapters: [3],
      onProgress: onProgressExplicit,
    })
    expect(explicitReport.results[0].arcSettlementTriggered).toBe(true)
    expect(explicitReport.arcSettlementChapters).toEqual([3])
    expect(onProgressExplicit).toHaveBeenCalledWith(expect.objectContaining({ stage: "arc-settlement" }))
  })

  it("REV1-003：弧末章首跑失败经仲裁 retry 成功后，仍触发 arcSettlementTriggered、发出 stage: arc-settlement、携带段摘要且指标不重复写入", async () => {
    mocks.loadSegmentSummaries.mockResolvedValue({ "1-1": "第一卷弧末段摘要" } as never)
    mocks.getLatestSegmentSummaryText.mockReturnValue("第一卷弧末段摘要")
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce({
        finalContent: "第一章首跑被 P0 阻断",
        taskBrief: "brief1",
        draftContent: "draft1",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates(p0Findings, 3, true),
        manualReviewRequired: true,
        retryCount: 3,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第一章重跑后门控全绿正文",
        taskBrief: "revised-brief-1",
        draftContent: "draft1-retry",
        reviewResults: [],
        revised: true,
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第二章承接正文",
        taskBrief: "brief2",
        draftContent: "draft2",
        reviewResults: [],
        revised: false,
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })

    const provider = vi.fn(
      async (_req: ArbitrationRequest): Promise<ArbitrationDirective | null> => ({
        action: "retry-rebrief",
        revisedBrief: "revised-brief-1",
        reason: "修订任务书重跑弧末章",
      }),
    )
    const onProgress = vi.fn()
    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      arcEndChapters: [1],
      buildChapterRequest: async (num: number) => `brief-${num}`,
      arbitrationProvider: provider,
      onProgress,
    })

    expect(report.results).toHaveLength(2)
    expect(report.results[0].status).toBe("ready")
    expect(report.results[0].arcSettlementTriggered).toBe(true)
    expect(report.results[0].arcEndChapter).toBe(1)
    expect(report.arcSettlementTriggered).toBe(true)
    expect(report.arcSettlementChapters).toEqual([1])
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "arbitration-retry", current: 1, total: 2 }),
    )
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "arc-settlement", current: 1, total: 2 }),
    )
    // 段摘要经公共后置路径注入第二章承接指令（dismantlingReferenceDirective）
    const ch2Call = mocks.runDeepChapterGeneration.mock.calls[2][0] as {
      dismantlingReferenceDirective?: string
    }
    expect(ch2Call.dismantlingReferenceDirective).toContain("第一卷弧末段摘要")
    expect(ch2Call.dismantlingReferenceDirective).toContain("第一章重跑后门控全绿正文")
    // R3 指标不因 retry 走公共后置路径而双写：2 章严格 2 条
    expect(mocks.appendStageMetric).toHaveBeenCalledTimes(2)
  })

  it("W2-2: 转发 genResult.llmCacheTelemetry 到 CampaignChapterResult.tokenCost 与 appendStageMetric", async () => {
    const telemetry: LlmSessionCacheTelemetry = {
      requests: 3,
      hits: 2,
      misses: 1,
      hitRatePct: (2 / 3) * 100,
      inputTokens: 900,
      cachedInputTokens: 600,
      savedTokens: 600,
      savedInputPct: (600 / 900) * 100,
      totalRequests: 3,
      outputTokens: 300,
      cacheWriteTokens: 50,
      totalTokens: 1_200,
      byProvider: {},
      recordedAt: "2026-11-30T00:00:00.000Z",
    }
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "第一章带缓存遥测正文",
      taskBrief: "brief1",
      draftContent: "draft1",
      reviewResults: [],
      revised: false,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
      llmCacheTelemetry: telemetry,
    })

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      buildChapterRequest: async () => "写第1章",
    })

    expect(report.results[0].tokenCost).toBe(1_200)
    expect(report.results[0].llmCacheTelemetry).toEqual(telemetry)
    expect(mocks.appendStageMetric).toHaveBeenCalledWith(
      "/mock/project",
      expect.objectContaining({
        stage: "campaign:chapter",
        chapterId: "chapter-001",
        tokenCost: 1_200,
        inputTokens: 900,
        outputTokens: 300,
        cachedInputTokens: 600,
        savedTokens: 600,
      }),
    )
  })

  it("W2-3: 未自动晋升章（!canAutoAccept / blocked / partial / 未审 ready）落盘至 .qm-drafts/ 并同步真实 adoption_gate，batchAccept 后标记 saved", async () => {
    const w23P0Findings: NovelReviewResult[] = [
      {
        type: "consistency",
        severity: "error",
        message: "人物位置冲突",
        evidence: "人物位置前后矛盾",
        suggestion: "修正",
        relatedMemory: "",
      },
    ]
    const cleanGates = buildDecisionGates([], 0)
    const p0Gates = buildDecisionGates(w23P0Findings, 1)

    // 1. ready + finalConsistencyReviewed=true（无自动晋升）-> passed + batchAccept 同步 saved
    // 2. ready + finalConsistencyReviewed=false（无 reviewedBodySha256）-> unassessed（严禁写 passed）
    // 3. blocked (manualReviewRequired + P0 冲突，finalContent 空回退 draftContent) -> blocked/manual_review
    // 4. partial 截断稿 -> partial
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce({
        finalContent: "第一章过审正文",
        taskBrief: "b1",
        draftContent: "d1",
        reviewResults: [],
        revised: false,
        decisionGates: cleanGates,
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第二章未核验正文",
        taskBrief: "b2",
        draftContent: "d2",
        reviewResults: [],
        revised: false,
        decisionGates: cleanGates,
        finalConsistencyReviewed: false,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "",
        taskBrief: "b3",
        draftContent: "第三章被拦截初稿",
        reviewResults: w23P0Findings,
        revised: false,
        decisionGates: p0Gates,
        finalConsistencyReviewed: true,
        manualReviewRequired: true,
        retryCount: 1,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第四章截断稿",
        taskBrief: "b4",
        draftContent: "d4",
        reviewResults: [],
        revised: false,
        decisionGates: cleanGates,
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: true,
        partialReason: "timeout",
      })

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 4,
      llmConfig: mockLlmConfig,
      cruiseMode: false,
      buildChapterRequest: async (n) => `写第${n}章`,
    })

    expect(report.results).toHaveLength(4)
    expect(report.results.every((r) => Boolean(r.draftId && r.draftPath))).toBe(true)

    const ch1Raw = mocks.files.get(report.results[0].draftPath!)?.toString("utf8") ?? ""
    const ch2Raw = mocks.files.get(report.results[1].draftPath!)?.toString("utf8") ?? ""
    const ch3Raw = mocks.files.get(report.results[2].draftPath!)?.toString("utf8") ?? ""
    const ch4Raw = mocks.files.get(report.results[3].draftPath!)?.toString("utf8") ?? ""

    expect(ch1Raw).toContain("adoption_gate: passed")
    expect(ch1Raw).toContain("status: draft")
    expect(ch2Raw).toContain("adoption_gate: unassessed")
    expect(ch3Raw).toContain("adoption_gate: manual_review")
    expect(ch3Raw).toContain("第三章被拦截初稿")
    expect(ch4Raw).toContain("adoption_gate: partial")
    expect(ch4Raw).toContain("partial: true")

    // 直接断言 resolveCampaignDraftAdoptionGate：无 reviewedBodySha256 绝不返回 passed
    expect(
      resolveCampaignDraftAdoptionGate({
        status: "ready",
        reviewedBodySha256: undefined,
        finalConsistencyReviewed: true,
        decisionGates: cleanGates,
      }),
    ).toBe("unassessed")
    expect(
      resolveCampaignDraftAdoptionGate({
        status: "blocked",
        decisionGates: buildDecisionGates(p0Findings, 1, false),
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
      }),
    ).toBe("blocked")

    expect(mocks.syncExternalDraftToSessionStatus).toHaveBeenCalledTimes(4)
    expect(mocks.syncExternalDraftToSessionStatus).toHaveBeenNthCalledWith(1, {
      projectPath: "/mock/project",
      draftId: report.results[0].draftId,
      draftPath: report.results[0].draftPath,
      chapterName: "第1章",
      chapterNumber: 1,
      targetKey: "chapter:1",
      sourceConversationId: "autonomous-campaign:chapter-1",
    })

    // batchAcceptCampaignDrafts 采纳第 1 章后同步将其 .qm-drafts 文件标记为 saved 并同步 session status；
    // 若传入不存在的 draftId 亦非致命不影响正式章晋升
    const acceptRes = await batchAcceptCampaignDrafts("/mock/project", [report.results[0]])
    expect(acceptRes.acceptedCount).toBe(1)
    const ch1AfterAccept = mocks.files.get(report.results[0].draftPath!)?.toString("utf8") ?? ""
    expect(ch1AfterAccept).toContain("status: saved")
    expect(mocks.markExternalDraftAcceptedInStatus).toHaveBeenCalledTimes(1)
    expect(mocks.markExternalDraftAcceptedInStatus).toHaveBeenCalledWith({
      projectPath: "/mock/project",
      draftId: report.results[0].draftId,
      formalChapterPath: "/mock/project/wiki/chapters/chapter-001.md",
      chapterNumber: 1,
      chapterName: "第1章",
      finalChapterContent: expect.stringContaining("第一章过审正文"),
    })
  })

  it("SPEC-W2-02: 外部草稿同步与采纳态同步失败均非致命，不阻断草稿落盘或正式章晋升", async () => {
    const cleanGates = buildDecisionGates([], 0)
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "非致命同步测试正文",
      taskBrief: "b1",
      draftContent: "d1",
      reviewResults: [],
      revised: false,
      decisionGates: cleanGates,
      finalConsistencyReviewed: true,
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })
    mocks.syncExternalDraftToSessionStatus.mockRejectedValueOnce(new Error("status lock busy"))

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      cruiseMode: false,
      buildChapterRequest: async () => "写第1章",
    })

    expect(report.results[0].draftId).toBeTruthy()
    expect(report.results[0].draftPath).toBe(`/mock/project/.qm-drafts/${report.results[0].draftId}.md`)
    expect(mocks.files.has(report.results[0].draftPath!)).toBe(true)
    expect(mocks.syncExternalDraftToSessionStatus).toHaveBeenCalledTimes(1)

    mocks.markExternalDraftAcceptedInStatus.mockRejectedValueOnce(new Error("accept status sync failed"))
    const acceptRes = await batchAcceptCampaignDrafts("/mock/project", [report.results[0]])
    expect(acceptRes.acceptedCount).toBe(1)
    expect(acceptRes.chapterPaths).toEqual(["/mock/project/wiki/chapters/chapter-001.md"])
    expect(mocks.commitAcceptedDeepChapterDraft).toHaveBeenCalledTimes(1)
    expect(mocks.markExternalDraftAcceptedInStatus).toHaveBeenCalledTimes(1)
    expect(mocks.files.get(report.results[0].draftPath!)?.toString("utf8")).toContain("status: saved")
  })

  it("拆文结构记忆独立通过 dismantlingStructureDirective 注入，不与前序连贯性承接互相覆盖，加载异常时非致命降级", async () => {
    mocks.files.set(
      "/mock/project/.niko-buddy/dismantling/library.json",
      Buffer.from(
        JSON.stringify({
          version: 1,
          selectedProjectId: "d1",
          projects: [
            {
              id: "d1",
              title: "拆文范本A",
              createdAt: 1,
              updatedAt: 1,
              chapters: [],
              analyses: [],
              structureMemory: ["开篇三章抛悬念并完成首次反压"],
              useInChat: true,
            },
          ],
        }),
        "utf8",
      ),
    )

    const cleanGates = buildDecisionGates([], 0)
    mocks.runDeepChapterGeneration
      .mockResolvedValueOnce({
        finalContent: "第一章承接源正文",
        taskBrief: "b1",
        draftContent: "d1",
        reviewResults: [],
        revised: false,
        decisionGates: cleanGates,
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })
      .mockResolvedValueOnce({
        finalContent: "第二章正文",
        taskBrief: "b2",
        draftContent: "d2",
        reviewResults: [],
        revised: false,
        decisionGates: cleanGates,
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })

    await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: false,
      buildChapterRequest: async (ch) => `写第${ch}章`,
    })

    const ch1Input = mocks.runDeepChapterGeneration.mock.calls[0]?.[0] as {
      dismantlingStructureDirective?: string
      dismantlingReferenceDirective?: string
    }
    expect(ch1Input.dismantlingStructureDirective).toContain("当前用户选择参考拆文作品：拆文范本A")
    expect(ch1Input.dismantlingStructureDirective).toContain("开篇三章抛悬念并完成首次反压")
    expect(ch1Input.dismantlingReferenceDirective).toBeUndefined()

    const ch2Input = mocks.runDeepChapterGeneration.mock.calls[1]?.[0] as {
      dismantlingStructureDirective?: string
      dismantlingReferenceDirective?: string
    }
    expect(ch2Input.dismantlingStructureDirective).toContain("开篇三章抛悬念并完成首次反压")
    expect(ch2Input.dismantlingReferenceDirective).toContain("【前序连贯性前情承接】")
    expect(ch2Input.dismantlingReferenceDirective).toContain("第一章承接源正文")

    dismantlingMocks.loadDismantlingLibraryOverride = async () => {
      throw new Error("dismantling read boom")
    }
    try {
      mocks.runDeepChapterGeneration.mockResolvedValueOnce({
        finalContent: "第三章正文",
        taskBrief: "b3",
        draftContent: "d3",
        reviewResults: [],
        revised: false,
        decisionGates: cleanGates,
        finalConsistencyReviewed: true,
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })
      const fallbackReport = await runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 3,
        chapterCount: 1,
        llmConfig: mockLlmConfig,
        cruiseMode: false,
        buildChapterRequest: async () => "写第3章",
      })
      expect(fallbackReport.results[0].status).toBe("ready")
      const ch3Input = mocks.runDeepChapterGeneration.mock.calls[2]?.[0] as {
        dismantlingStructureDirective?: string
      }
      expect(ch3Input.dismantlingStructureDirective).toBeUndefined()
    } finally {
      dismantlingMocks.loadDismantlingLibraryOverride = null
    }
  })
})

describe("P1-2 campaign-runner overlapped gate(n-1) || writer(n) wiring", () => {
  beforeEach(() => {
    mocks.runDeepChapterGeneration.mockReset()
    mocks.commitAcceptedDeepChapterDraft.mockReset()
    mocks.updateNovelSessionStatus.mockReset()
    mocks.updateNovelSessionStatus.mockResolvedValue(undefined)
    mocks.buildNextStatus.mockReset()
    mocks.buildNextStatus.mockImplementation((base: unknown, overrides: unknown) => ({
      ...((base ?? {}) as Record<string, unknown>),
      ...((overrides ?? {}) as Record<string, unknown>),
    }))
    mocks.loadSegmentSummaries.mockReset()
    mocks.loadSegmentSummaries.mockResolvedValue({})
    mocks.getLatestSegmentSummaryText.mockReset()
    mocks.getLatestSegmentSummaryText.mockReturnValue("")
  })

  it("overlapGateWithWriter 开启时真实重叠执行 gate(1) 与 writer(2)，并在 gate(1) 一致性失败时保留第2章隔离 pending 草稿不晋升", async () => {
    const events: string[] = []
    let releaseGate1!: () => void
    let releaseWriter2!: () => void
    const gate1Wait = new Promise<void>((r) => { releaseGate1 = r })
    const writer2Wait = new Promise<void>((r) => { releaseWriter2 = r })

    mocks.runDeepChapterGeneration.mockImplementation(async (input: { chapterNumber: number }) => {
      events.push(`writer:${input.chapterNumber}:start`)
      if (input.chapterNumber === 2) await writer2Wait
      events.push(`writer:${input.chapterNumber}:end`)
      return generatedBody(`第${input.chapterNumber}章正文`, { finalConsistencyReviewed: true })
    })

    const runPromise = runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 3,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      overlapGateWithWriter: true,
      enableTimingTrace: true,
      buildChapterRequest: async (ch) => `写第${ch}章`,
      overlapGateEvaluator: async (draft) => {
        events.push(`gate:${draft.chapterNumber}:start`)
        await gate1Wait
        events.push(`gate:${draft.chapterNumber}:end`)
        return { chapterNumber: draft.chapterNumber, passed: false, consistencyBlocked: true, reason: "P0 设定矛盾" }
      },
    })

    await vi.waitFor(() => {
      expect(events).toContain("gate:1:start")
      expect(events).toContain("writer:2:start")
    })
    expect(events).not.toContain("gate:1:end")

    releaseGate1()
    releaseWriter2()
    const report = await runPromise

    expect(report.overlappedPairs).toEqual([{ gateChapter: 1, writerChapter: 2 }])
    expect(report.results).toHaveLength(2)
    expect(report.results[0]).toMatchObject({ chapterNumber: 1, status: "blocked", autoAccepted: false })
    expect(report.results[1]).toMatchObject({ chapterNumber: 2, autoAccepted: false })
    expect(report.results[1]?.reviewedBodySha256).toBeUndefined()
    expect(mocks.commitAcceptedDeepChapterDraft).not.toHaveBeenCalled()
    expect(report.summary.allPassed).toBe(false)
    expect(report.pipelineTimings?.enabled).toBe(true)
  })

  it("架构红线：任何 salvage_failed_gate 绕过参数均被 campaign-runner 入口即时拦截", async () => {
    await expect(
      runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 1,
        chapterCount: 1,
        llmConfig: mockLlmConfig,
        salvage_failed_gate: true,
      } as never),
    ).rejects.toThrow("salvage_failed_gate")

    expect(() =>
      resolveCampaignDraftAdoptionGate({
        status: "blocked",
        salvage_failed_gate: true,
      } as never),
    ).toThrow("salvage_failed_gate")

    await expect(
      batchAcceptCampaignDrafts("/mock/project", [], { bypass_consistency_gate: true } as never),
    ).rejects.toThrow("bypass_consistency_gate")
  })

  it("overlapGateWithWriter 下即使自定义 overlapGateEvaluator 返回 passed=true，genResult.manualReviewRequired=true 仍必须折叠阻断并停机", async () => {
    mocks.runDeepChapterGeneration.mockImplementation(async (input: { chapterNumber: number }) =>
      generatedBody(`第${input.chapterNumber}章正文`, {
        finalConsistencyReviewed: true,
        manualReviewRequired: input.chapterNumber === 1,
      }),
    )

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 3,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      overlapGateWithWriter: true,
      overlapGateEvaluator: async (draft) => ({
        chapterNumber: draft.chapterNumber,
        passed: true,
        consistencyBlocked: false,
      }),
    })

    expect(report.results).toHaveLength(2)
    expect(report.results[0]).toMatchObject({ chapterNumber: 1, status: "blocked", autoAccepted: false })
    expect(report.results[1]).toMatchObject({ chapterNumber: 2, autoAccepted: false })
    expect(report.results[1]?.reviewedBodySha256).toBeUndefined()
    expect(mocks.commitAcceptedDeepChapterDraft).not.toHaveBeenCalled()
    expect(report.summary.allPassed).toBe(false)
    expect(mocks.updateNovelSessionStatus).toHaveBeenCalledTimes(2)
    const endMutator = mocks.updateNovelSessionStatus.mock.calls[1]?.[1] as (s: Record<string, unknown>) => Record<string, unknown>
    expect(endMutator({ status: "running" })).toMatchObject({ status: "blocked", active_step_index: 3 })
  })

  it("runOverlappedCampaignMode 消费真实段摘要并保持起止 session status 指针与串行一致", async () => {
    mocks.loadSegmentSummaries.mockResolvedValue({ "1-2": "远期段摘要：主角潜入黑石镇" } as never)
    mocks.getLatestSegmentSummaryText.mockReturnValue("远期段摘要：主角潜入黑石镇")
    const seenDirectives: Array<string | undefined> = []

    mocks.runDeepChapterGeneration.mockImplementation(async (input: { chapterNumber: number; dismantlingReferenceDirective?: string }) => {
      seenDirectives.push(input.dismantlingReferenceDirective)
      return generatedBody(`第${input.chapterNumber}章完整正文内容。`, {
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
      })
    })

    const report = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      overlapGateWithWriter: true,
    })

    expect(report.summary.allPassed).toBe(true)
    expect(report.results).toHaveLength(2)
    expect(mocks.loadSegmentSummaries).toHaveBeenCalled()
    expect(seenDirectives[1]).toContain("远期段摘要：主角潜入黑石镇")
    expect(mocks.updateNovelSessionStatus).toHaveBeenCalledTimes(2)
    const startMutator = mocks.updateNovelSessionStatus.mock.calls[0]?.[1] as (s: Record<string, unknown>) => Record<string, unknown>
    const endMutator = mocks.updateNovelSessionStatus.mock.calls[1]?.[1] as (s: Record<string, unknown>) => Record<string, unknown>
    expect(startMutator({ status: "idle" })).toMatchObject({ status: "running", active_step_index: 1 })
    expect(endMutator({ status: "running" })).toMatchObject({ status: "completed", active_step_index: 2 })
  })

  it("W7-3: overlapGateWithWriter 开启时支持 retry/skip 仲裁与弧末结算信号汇总", async () => {
    mocks.runDeepChapterGeneration.mockImplementation(async (input: { chapterNumber: number; userRequest: string }) => {
      if (input.chapterNumber === 1 && !input.userRequest.includes("revised-1")) {
        return generatedBody("第1章首跑阻断", {
          decisionGates: buildDecisionGates(p0Findings, 3, true),
          manualReviewRequired: true,
          retryCount: 3,
        })
      }
      return generatedBody(`第${input.chapterNumber}章过审正文`, {
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
      })
    })
    const retryProvider = vi.fn(async (): Promise<ArbitrationDirective | null> => ({
      action: "retry-rebrief",
      revisedBrief: "revised-1",
      reason: "放宽重跑",
    }))
    const retryReport = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      overlapGateWithWriter: true,
      arbitrationProvider: retryProvider,
      arcEndChapters: [2],
    })
    expect(retryProvider).toHaveBeenCalledTimes(1)
    expect(retryReport.summary.allPassed).toBe(true)
    expect(retryReport.arcSettlementTriggered).toBe(true)
    expect(retryReport.arcSettlementChapters).toEqual([2])
    expect(retryReport.results.find((r) => r.chapterNumber === 2)).toMatchObject({
      arcSettlementTriggered: true,
      arcEndChapter: 2,
    })

    // skip：第1章被跳过不阻断第2章执行
    mocks.runDeepChapterGeneration.mockImplementation(async (input: { chapterNumber: number }) => {
      if (input.chapterNumber === 1) {
        return generatedBody("第1章始终阻断", {
          decisionGates: buildDecisionGates(p0Findings, 3, true),
          manualReviewRequired: true,
        })
      }
      return generatedBody("第2章正常完成", {
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
      })
    })
    const skipReport = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 2,
      llmConfig: mockLlmConfig,
      cruiseMode: true,
      confirmAutoAccept: true,
      overlapGateWithWriter: true,
      arbitrationProvider: async () => ({ action: "skip-chapter", reason: "跳章推进" }),
    })
    expect(skipReport.results[0]).toMatchObject({ chapterNumber: 1, skipped: true, autoAccepted: false })
    expect(skipReport.results[1]).toMatchObject({ chapterNumber: 2, status: "ready" })

    // 非 cruise 且无 arbitrationProvider 时不产生无提供者告警
    const events: string[] = []
    mocks.runDeepChapterGeneration.mockResolvedValueOnce(
      generatedBody("阻断草稿", { decisionGates: buildDecisionGates(p0Findings, 3, true), manualReviewRequired: true }),
    )
    await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 1,
      chapterCount: 1,
      llmConfig: mockLlmConfig,
      cruiseMode: false,
      overlapGateWithWriter: true,
      onProgress: (e) => events.push(e.stage),
    })
    expect(events).not.toContain("arbitration-no-provider")
  })

  it("W7-test: resolveCampaignDraftAdoptionGate 在无 decisionGates 时按 manualReviewRequired 与 status 兜底", () => {
    expect(
      resolveCampaignDraftAdoptionGate({
        status: "ready",
        manualReviewRequired: true,
      }),
    ).toBe("manual_review")
    expect(
      resolveCampaignDraftAdoptionGate({
        status: "blocked",
      }),
    ).toBe("blocked")
    expect(
      resolveCampaignDraftAdoptionGate({
        status: "ready",
      }),
    ).toBe("unassessed")
  })

  it("W7-test: overlap 模式下支持 thinking 进度回调、writer 异常折返与 status/writeDraft 容错", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const progressStages: string[] = []
    mocks.updateNovelSessionStatus.mockRejectedValue(new Error("status lock failed"))
    mocks.runDeepChapterGeneration.mockImplementationOnce(
      async (_input: unknown, callbacks?: { onThinking?: (t: string) => void }) => {
        callbacks?.onThinking?.("构思章节伏笔")
        return generatedBody("   ")
      },
    )
    try {
      const blankRes = await runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 1,
        chapterCount: 1,
        llmConfig: mockLlmConfig,
        cruiseMode: false,
        overlapGateWithWriter: true,
        onProgress: (e) => progressStages.push(e.stage),
      })
      expect(progressStages).toContain("thinking")
      expect(blankRes.results[0].draftId).toBeUndefined()

      mocks.runDeepChapterGeneration.mockResolvedValueOnce(generatedBody("有效章节正文"))
      mocks.writeFileAtomic.mockRejectedValueOnce(new Error("draft io fail"))
      const draftFailRes = await runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 1,
        chapterCount: 1,
        llmConfig: mockLlmConfig,
        cruiseMode: false,
        overlapGateWithWriter: false,
      })
      expect(draftFailRes.results[0].draftId).toBeUndefined()

      mocks.runDeepChapterGeneration
        .mockResolvedValueOnce(generatedBody("第一章正文"))
        .mockRejectedValueOnce(new Error("writer crashed"))
      const writerErrRes = await runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 1,
        chapterCount: 2,
        llmConfig: mockLlmConfig,
        cruiseMode: false,
        overlapGateWithWriter: true,
      })
      const ch2Failed = writerErrRes.results.find((r) => r.chapterNumber === 2)
      expect(ch2Failed).toMatchObject({
        chapterNumber: 2,
        status: "failed",
      })
      expect(ch2Failed?.error).toContain("writer crashed")
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("W7-test: batchAcceptCampaignDrafts 在 markChapterDraftSaved 失败时告警降级并完成晋升", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const ch = await reviewedChapter(1, "已审正文。")
      ch.draftId = "draft-missing-id"
      const res = await batchAcceptCampaignDrafts("/mock/project", [ch], { autoIngest: false })
      expect(res.acceptedCount).toBe(1)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("[campaign-batch-accept]"),
        expect.anything(),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("AUD-R10: 串行战役被取消时 finally 仍收敛 status.json 离开 running", async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(
      runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 3,
        chapterCount: 2,
        llmConfig: mockLlmConfig,
        signal: ac.signal,
      }),
    ).rejects.toThrow("批量战役已被用户取消")
    expect(mocks.updateNovelSessionStatus).toHaveBeenCalledTimes(2)
    const startMutator = mocks.updateNovelSessionStatus.mock.calls[0]?.[1] as (s: Record<string, unknown>) => Record<string, unknown>
    const endMutator = mocks.updateNovelSessionStatus.mock.calls[1]?.[1] as (s: Record<string, unknown>) => Record<string, unknown>
    expect(startMutator({ status: "idle" })).toMatchObject({ status: "running", active_step_index: 3 })
    expect(endMutator({ status: "running" })).toMatchObject({ status: "blocked", active_step_index: 3 })
  })

  it("AUD-R10: 重叠模式战役异常抛出时 finally 仍收敛 status.json 离开 running", async () => {
    mocks.runDeepChapterGeneration.mockResolvedValueOnce(generatedBody("第一章正文"))
    await expect(
      runAutonomousDraftCampaign({
        projectPath: "/mock/project",
        startChapter: 5,
        chapterCount: 1,
        llmConfig: mockLlmConfig,
        overlapGateWithWriter: true,
        overlapGateEvaluator: async () => {
          throw new Error("gate exploded")
        },
      }),
    ).rejects.toThrow("gate exploded")
    expect(mocks.updateNovelSessionStatus).toHaveBeenCalledTimes(2)
    const endMutator = mocks.updateNovelSessionStatus.mock.calls[1]?.[1] as (s: Record<string, unknown>) => Record<string, unknown>
    expect(endMutator({ status: "running" })).toMatchObject({ status: "blocked", active_step_index: 5 })
  })

  it("DISC-007: normalizeCampaignChapterRange 钳制 Infinity / NaN / 越界值至安全有限整数区间", () => {
    expect(MAX_CAMPAIGN_CHAPTERS).toBe(100)
    expect(MAX_CAMPAIGN_START_CHAPTER).toBe(100_000)
    expect(normalizeCampaignChapterRange(1, Number.POSITIVE_INFINITY)).toEqual({
      startChapter: 1,
      total: 1,
      endChapter: 1,
    })
    expect(normalizeCampaignChapterRange(Number.NaN, Number.NaN)).toEqual({
      startChapter: 1,
      total: 1,
      endChapter: 1,
    })
    expect(normalizeCampaignChapterRange(-5, 0)).toEqual({
      startChapter: 1,
      total: 1,
      endChapter: 1,
    })
    expect(normalizeCampaignChapterRange(3.9, 2.7)).toEqual({
      startChapter: 3,
      total: 2,
      endChapter: 4,
    })
    expect(normalizeCampaignChapterRange(999_999, 999_999)).toEqual({
      startChapter: MAX_CAMPAIGN_START_CHAPTER,
      total: MAX_CAMPAIGN_CHAPTERS,
      endChapter: MAX_CAMPAIGN_START_CHAPTER + MAX_CAMPAIGN_CHAPTERS - 1,
    })
  })

  it("DISC-007: 串行模式对 Infinity / NaN / 999999 chapterCount 与非法 startChapter 强制钳制", async () => {
    mocks.runDeepChapterGeneration.mockImplementation(async (input: { chapterNumber: number }) =>
      generatedBody(`第${input.chapterNumber}章正文`),
    )

    const infReport = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: Number.NaN,
      chapterCount: Number.POSITIVE_INFINITY,
      llmConfig: mockLlmConfig,
    })
    expect(infReport.startChapter).toBe(1)
    expect(infReport.totalChapters).toBe(1)
    expect(infReport.endChapter).toBe(1)
    expect(infReport.completedChapters).toBe(1)

    const nanReport = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: Number.POSITIVE_INFINITY,
      chapterCount: Number.NaN,
      llmConfig: mockLlmConfig,
    })
    expect(nanReport.startChapter).toBe(1)
    expect(nanReport.totalChapters).toBe(1)

    mocks.runDeepChapterGeneration.mockClear()
    const cappedReport = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: 999_999,
      chapterCount: 999_999,
      llmConfig: mockLlmConfig,
    })
    expect(cappedReport.startChapter).toBe(MAX_CAMPAIGN_START_CHAPTER)
    expect(cappedReport.totalChapters).toBe(MAX_CAMPAIGN_CHAPTERS)
    expect(cappedReport.endChapter).toBe(MAX_CAMPAIGN_START_CHAPTER + MAX_CAMPAIGN_CHAPTERS - 1)
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(MAX_CAMPAIGN_CHAPTERS)
  })

  it("DISC-007: 重叠模式对 Infinity / NaN / 999999 chapterCount 与非法 startChapter 同样强制钳制", async () => {
    mocks.runDeepChapterGeneration.mockImplementation(async (input: { chapterNumber: number }) =>
      generatedBody(`重叠第${input.chapterNumber}章`),
    )
    const fastGate = async (draft: { chapterNumber: number }) => ({
      chapterNumber: draft.chapterNumber,
      passed: true,
      consistencyBlocked: false,
    })

    const infOverlap = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: Number.NaN,
      chapterCount: Number.POSITIVE_INFINITY,
      llmConfig: mockLlmConfig,
      overlapGateWithWriter: true,
      overlapGateEvaluator: fastGate,
    })
    expect(infOverlap.startChapter).toBe(1)
    expect(infOverlap.totalChapters).toBe(1)
    expect(infOverlap.endChapter).toBe(1)

    mocks.runDeepChapterGeneration.mockClear()
    const cappedOverlap = await runAutonomousDraftCampaign({
      projectPath: "/mock/project",
      startChapter: -10,
      chapterCount: 999_999,
      llmConfig: mockLlmConfig,
      overlapGateWithWriter: true,
      overlapGateEvaluator: fastGate,
    })
    expect(cappedOverlap.startChapter).toBe(1)
    expect(cappedOverlap.totalChapters).toBe(MAX_CAMPAIGN_CHAPTERS)
    expect(cappedOverlap.endChapter).toBe(MAX_CAMPAIGN_CHAPTERS)
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(MAX_CAMPAIGN_CHAPTERS)
  })
})
