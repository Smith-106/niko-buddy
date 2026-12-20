import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type { ToolRegistry } from "@/lib/agent/registry"
import type { AgentRunCallbacks, AgentRunRecord, ToolCall } from "@/lib/agent/types"
import type { MainControlStep } from "../control-plane/main-control"
import type { ContextPack } from "../context/context-engine-types"
import type { NovelSessionStatus } from "../novel-session-status"
import type { DeAiBatchState, DeAiChapterState } from "../de-ai-batch/types"
import type { StructuralSignature } from "../planning/narrative-echo-detector"
import type { CharacterAura, CharacterAuraResearchFileName } from "../character/character-aura-types"
import type { ResolveRuntimeSkillsResult } from "../skills/runtime-skill-resolver"
import type { DimensionReviewResult } from "../review/dimension-review-adapter"
import type { DeepChapterGenerationDeps, DeepChapterGenerationInput } from "../chapter/deep-chapter-types"
import type { UserMemoryStore } from "@/lib/user-memory/types"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"

type ToolCallRecord = AgentRunRecord["toolCalls"][number]

const mocks = vi.hoisted(() => ({
  // de-ai-batch/resume
  loadNovelSessionStatus: vi.fn<(projectPath: string) => Promise<NovelSessionStatus | null>>(),
  updateNovelSessionStatus: vi.fn<
    (
      projectPath: string,
      mutator: (current: NovelSessionStatus | null) => NovelSessionStatus | null | Promise<NovelSessionStatus | null>,
    ) => Promise<NovelSessionStatus | null>
  >(),
  // main-control-confirm
  approveConfirmedToolCall: vi.fn<
    (
      call: ToolCall,
      registry: ToolRegistry,
      callbacks: AgentRunCallbacks,
      signal?: AbortSignal,
    ) => Promise<{ record: ToolCallRecord } | null>
  >(),
  // character-aura-generation
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  loadCharacterAuraStore: vi.fn<(projectPath: string) => Promise<{ version: 1; customAuras: CharacterAura[] }>>(),
  saveCharacterAuraStore: vi.fn<(projectPath: string, store: unknown) => Promise<void>>(),
  loadCharacterAuraSkillDocument: vi.fn<(aura: CharacterAura, projectPath?: string) => Promise<string>>(),
  loadCharacterAuraResearchDocument: vi.fn<
    (aura: CharacterAura, fileName: CharacterAuraResearchFileName, projectPath?: string) => Promise<string>
  >(),
  readCustomAuraLocalDocuments: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
  readCustomAuraUrls: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
  collectCustomAuraWebSearch: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
  buildAuraResearchStage: vi.fn<(...args: unknown[]) => Promise<string>>(),
  synthesizeCustomAuraFields: vi.fn<(...args: unknown[]) => Promise<Record<string, string>>>(),
  // dimension-review-adapter
  resolveRuntimeSkillsForStage: vi.fn<(...args: unknown[]) => Promise<ResolveRuntimeSkillsResult>>(),
  runDimensionConsensus: vi.fn<(...args: unknown[]) => Promise<{ result: DimensionReviewResult }>>(),
  loadGoldScaleMaterials: vi.fn<(...args: unknown[]) => Promise<{ anchors: []; readinessHint: undefined }>>(),
  runNovelSkillHooks: vi.fn<(...args: unknown[]) => Promise<{ promptFragments: string[]; findings: [] }>>(),
  // llm-client (shared by dimension-review-adapter & deep-chapter-generation)
  streamChat: vi.fn<(...args: unknown[]) => Promise<void>>(),
  streamChatWithFailover: vi.fn<(...args: unknown[]) => Promise<void>>(),
  getLlmRequestTraceSnapshot: vi.fn<() => { requests: unknown[]; omittedRequestCount: number }>(),
  subscribeLlmRequestTrace: vi.fn<(listener: unknown) => () => void>(),
  // deep-chapter-generation helpers
  assembleContext: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
  generateTaskBrief: vi.fn<(...args: unknown[]) => Promise<string>>(),
  generateDraft: vi.fn<(...args: unknown[]) => Promise<string>>(),
  runSceneBreakdownStage: vi.fn<(...args: unknown[]) => Promise<null>>(),
  runReviewAndRepair: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
  executeStage6SpanPolish: vi.fn<(...args: unknown[]) => Promise<{ content: string }>>(),
  ensureChapterTitle: vi.fn<(...args: unknown[]) => Promise<{ source: string; title: string; content: string; error?: string }>>(),
  analyzePreviousChapters: vi.fn<(...args: unknown[]) => Promise<string>>(),
  createStatusWriteMerger: vi.fn<(...args: unknown[]) => {
    enqueue: () => void
    drain: () => Promise<void>
    flush: () => Promise<void>
  }>(),
  createTrackedGenerationSessionOverride: null as null | (() => {
    llmTraceRunId: string
    trackedDeps: DeepChapterGenerationDeps
    collectRunLlmCacheTelemetry: () => { calls: number; cacheReadTokens: number; cacheWriteTokens: number }
    unsubscribeLlmTrace: () => void
  }),
}))

vi.mock("../novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-session-status")>()
  return {
    ...actual,
    loadNovelSessionStatus: (projectPath: string) => mocks.loadNovelSessionStatus(projectPath),
    updateNovelSessionStatus: (
      projectPath: string,
      mutator: (current: NovelSessionStatus | null) => NovelSessionStatus | null | Promise<NovelSessionStatus | null>,
    ) => mocks.updateNovelSessionStatus(projectPath, mutator),
  }
})

vi.mock("@/lib/agent/tool-executor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/tool-executor")>()
  return {
    ...actual,
    approveConfirmedToolCall: (
      call: ToolCall,
      registry: ToolRegistry,
      callbacks: AgentRunCallbacks,
      signal?: AbortSignal,
    ) => mocks.approveConfirmedToolCall(call, registry, callbacks, signal),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: (path: string) => mocks.createDirectory(path),
    writeFileAtomic: (path: string, content: string) => mocks.writeFileAtomic(path, content),
    readFile: vi.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    listDirectory: vi.fn().mockResolvedValue([]),
    fileExists: vi.fn().mockResolvedValue(false),
  }
})

vi.mock("../character/character-aura-store", () => ({
  loadCharacterAuraStore: (projectPath: string) => mocks.loadCharacterAuraStore(projectPath),
  saveCharacterAuraStore: (projectPath: string, store: unknown) => mocks.saveCharacterAuraStore(projectPath, store),
}))

vi.mock("../character/character-aura-context", () => ({
  loadCharacterAuraSkillDocument: (aura: CharacterAura, projectPath?: string) =>
    mocks.loadCharacterAuraSkillDocument(aura, projectPath),
  loadCharacterAuraResearchDocument: (
    aura: CharacterAura,
    fileName: CharacterAuraResearchFileName,
    projectPath?: string,
  ) => mocks.loadCharacterAuraResearchDocument(aura, fileName, projectPath),
}))

vi.mock("../character/character-aura-document", () => ({
  readCustomAuraLocalDocuments: (...args: unknown[]) => mocks.readCustomAuraLocalDocuments(...args),
  readCustomAuraUrls: (...args: unknown[]) => mocks.readCustomAuraUrls(...args),
  collectCustomAuraWebSearch: (...args: unknown[]) => mocks.collectCustomAuraWebSearch(...args),
}))

vi.mock("../character/character-aura-research", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-aura-research")>()
  return {
    ...actual,
    buildAuraResearchStage: (...args: unknown[]) => mocks.buildAuraResearchStage(...args),
    synthesizeCustomAuraFields: (...args: unknown[]) => mocks.synthesizeCustomAuraFields(...args),
  }
})

vi.mock("../skills/runtime-skill-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../skills/runtime-skill-resolver")>()
  return {
    ...actual,
    resolveRuntimeSkillsForStage: (...args: unknown[]) => mocks.resolveRuntimeSkillsForStage(...args),
  }
})

vi.mock("../review/consensus-review", () => ({
  runDimensionConsensus: (...args: unknown[]) => mocks.runDimensionConsensus(...args),
}))

vi.mock("../de-ai/literary-gold-scale", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/literary-gold-scale")>()
  return {
    ...actual,
    loadGoldScaleMaterials: (...args: unknown[]) => mocks.loadGoldScaleMaterials(...args),
  }
})

vi.mock("../skills/novel-skill-hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../skills/novel-skill-hooks")>()
  return {
    ...actual,
    runNovelSkillHooks: (...args: unknown[]) => mocks.runNovelSkillHooks(...args),
  }
})

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: (...args: unknown[]) => mocks.streamChat(...args),
    streamChatWithFailover: (...args: unknown[]) => mocks.streamChatWithFailover(...args),
    getLlmRequestTraceSnapshot: () => mocks.getLlmRequestTraceSnapshot(),
    subscribeLlmRequestTrace: (listener: unknown) => mocks.subscribeLlmRequestTrace(listener),
    setMetricsFilePath: vi.fn(),
    getMetricsTraceId: vi.fn().mockReturnValue(undefined),
    setMetricsTraceId: vi.fn(),
    flushMetrics: vi.fn().mockResolvedValue(undefined),
    setContinuityMetricsFilePath: vi.fn(),
    flushContinuityMetrics: vi.fn().mockResolvedValue(undefined),
  }
})

vi.mock("../chapter/deep-chapter-context-assembly", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/deep-chapter-context-assembly")>()
  return {
    ...actual,
    assembleContext: (...args: unknown[]) => mocks.assembleContext(...args),
    generateTaskBrief: (...args: unknown[]) => mocks.generateTaskBrief(...args),
    generateDraft: (...args: unknown[]) => mocks.generateDraft(...args),
    runSceneBreakdownStage: (...args: unknown[]) => mocks.runSceneBreakdownStage(...args),
  }
})

vi.mock("../chapter/deep-chapter-review-repair", () => ({
  runReviewAndRepair: (...args: unknown[]) => mocks.runReviewAndRepair(...args),
}))

vi.mock("../chapter/deep-chapter-stage6-polish", () => ({
  executeStage6SpanPolish: (...args: unknown[]) => mocks.executeStage6SpanPolish(...args),
}))

vi.mock("../chapter/chapter-title-generator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-title-generator")>()
  return {
    ...actual,
    ensureChapterTitle: (...args: unknown[]) => mocks.ensureChapterTitle(...args),
  }
})

vi.mock("../chapter/previous-chapters-analysis", () => ({
  analyzePreviousChapters: (...args: unknown[]) => mocks.analyzePreviousChapters(...args),
}))

vi.mock("../chapter/status-write-merge", () => ({
  createStatusWriteMerger: (...args: unknown[]) => mocks.createStatusWriteMerger(...args),
}))

vi.mock("../pipeline/pipeline-event-recorder", () => ({
  emitPipelineStageEvent: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../chapter/deep-chapter-gate-evidence", () => ({
  recordChapterGateEvidence: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../chapter/deep-chapter-continuity", () => ({
  runContinuityPreCheck: vi.fn().mockResolvedValue(""),
}))

vi.mock("../de-ai/de-ai-adapter", () => ({
  loadUnifiedDeAiSkillPrompt: vi.fn().mockResolvedValue(null),
}))

vi.mock("../chapter/deep-chapter-finalization", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/deep-chapter-finalization")>()
  return {
    ...actual,
    createTrackedGenerationSession: (deps: DeepChapterGenerationDeps, chapterNumber?: number) => {
      if (mocks.createTrackedGenerationSessionOverride) {
        return mocks.createTrackedGenerationSessionOverride()
      }
      return actual.createTrackedGenerationSession(deps, chapterNumber)
    },
    runPostDraftStateDeltaLightCheck: vi.fn().mockResolvedValue([]),
    runPostDeliveryAudits: vi.fn().mockResolvedValue(undefined),
    runStage76FinalConsistencyReview: vi.fn().mockImplementation(async (args: {
      deliveredContent: string
      stage45: { decisionGates: unknown; dimensionResults?: unknown }
      mergedReviewResults: unknown[]
    }) => ({
      deliveredContent: args.deliveredContent,
      finalDecisionGates: args.stage45.decisionGates,
      finalReviewResults: args.mergedReviewResults,
      finalDimensionResults: args.stage45.dimensionResults,
      finalSemanticallyReviewedContent: args.deliveredContent,
    })),
  }
})

import {
  createDeAiChapterStatePersister,
  persistInitialDeAiBatchState,
} from "../de-ai-batch/resume"
import { DE_AI_BATCH_SCHEMA } from "../de-ai-batch/types"
import {
  createMainControlConfirmController,
  isPostApprovalContinuationEligible,
} from "../control-plane/main-control-confirm"
import { BUILT_IN_CHARACTER_AURAS } from "../character/character-aura-builtin"
import {
  createCustomCharacterAuraSkill,
  forkBuiltInCharacterAura,
} from "../character/character-aura-generation"
import {
  dimensionResultsToReviewResults,
  runSixDimensionReview,
} from "../review/dimension-review-adapter"
import {
  DEFAULT_DEEP_CHAPTER_DEPS,
  emptyDecisionGates,
  runDeepChapterGeneration,
} from "../chapter/deep-chapter-generation"

function makeBatchState(overrides: Partial<DeAiBatchState> = {}): DeAiBatchState {
  return {
    schemaVersion: DE_AI_BATCH_SCHEMA,
    batchId: overrides.batchId ?? "batch-1",
    phase: overrides.phase ?? "running",
    concurrency: overrides.concurrency ?? 2,
    startedAt: overrides.startedAt ?? "2026-08-20T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-08-20T00:00:00.000Z",
    queue: overrides.queue ?? [1, 2],
    perChapter: overrides.perChapter ?? {},
    ...(overrides.echoSignatures !== undefined ? { echoSignatures: overrides.echoSignatures } : {}),
  }
}

function makeStatusWithBatch(batch: DeAiBatchState | undefined): NovelSessionStatus {
  return {
    schema_version: "1.0",
    session_id: "sess-1",
    status: "writing",
    updated_at: "2026-08-20T00:00:00.000Z",
    ...(batch ? { de_ai_batch: batch } : {}),
  } as unknown as NovelSessionStatus
}

function makeEchoSig(chapterNumber: number): StructuralSignature {
  return {
    chapterNumber,
    paragraphLengths: [120, 180],
    sentenceEndings: ["。", "！"],
    openingPattern: "dialogue",
    closingPattern: "hook",
  } as unknown as StructuralSignature
}

function makeLlmConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "openai",
    apiKey: "sk-test-key",
    baseUrl: "https://api.example.com/v1",
    model: "gpt-4o",
    maxContextSize: 64000,
    ...overrides,
  } as LlmConfig
}

function makeNovelConfig(overrides: Partial<NovelConfig> = {}): NovelConfig {
  return {
    ...DEFAULT_NOVEL_CONFIG,
    ...overrides,
  }
}

function makeContextPack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "写第2章",
    outline: "主角探索迷雾古城并发现失踪线索。",
    recentSummaries: ["第1章摘要：主角接到密信启程。"],
    recentChapterContents: ["第一章正文内容。"],
    previousChapterEnding: "门外传来脚步声。",
    characterStates: "主角：谨慎观察。",
    soulDoc: "",
    characterAuras: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    cognitionStates: "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    chapterGoal: "推进古城调查。",
    nextChapterAdvice: "",
    revisionDirectives: "",
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.createTrackedGenerationSessionOverride = null
  mocks.createDirectory.mockResolvedValue(undefined)
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.loadGoldScaleMaterials.mockResolvedValue({ anchors: [], readinessHint: undefined })
  mocks.runNovelSkillHooks.mockResolvedValue({ promptFragments: [], findings: [] })
  mocks.createStatusWriteMerger.mockReturnValue({
    enqueue: () => {},
    drain: async () => {},
    flush: async () => {},
  })
})

// ---------------------------------------------------------------------------
// 1. de-ai-batch/resume.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-orchestration: de-ai-batch/resume", () => {
  it("persistInitialDeAiBatchState 覆盖异批次 completed 无未采纳草稿与 status 写盘返回 null 分支", async () => {
    // 1) canResume=true 且锁内为异批次 completed、无 ready 草稿（命中 L393 假分支 -> 报被替换）
    mocks.updateNovelSessionStatus.mockImplementationOnce(async (_p, mutator) => {
      const otherCompleted = makeBatchState({
        batchId: "batch-other",
        phase: "completed",
        perChapter: { 1: { status: "accepted", attempts: 1, updatedAt: "2026-08-20T00:01:00.000Z" } },
      })
      return mutator(makeStatusWithBatch(otherCompleted))
    })
    await expect(
      persistInitialDeAiBatchState({
        projectPath: "/proj",
        state: makeBatchState({ batchId: "batch-old" }),
        canResume: true,
        initialPhase: "paused",
        initialBatchId: "batch-old",
        forceFresh: false,
        concurrency: 2,
        now: () => "2026-08-20T01:00:00.000Z",
      }),
    ).rejects.toThrow("已被并发替换或清理")

    // 2) canResume=true 且 mutator 返回新状态但外层 updateNovelSessionStatus 返回 null（命中 L438 merged ?? state）
    const resumeTarget = makeBatchState({ batchId: "batch-resume", phase: "paused", queue: [1] })
    mocks.updateNovelSessionStatus.mockImplementationOnce(async (_p, mutator) => {
      await mutator(makeStatusWithBatch(resumeTarget))
      return null
    })
    const resumedFallback = await persistInitialDeAiBatchState({
      projectPath: "/proj",
      state: resumeTarget,
      canResume: true,
      initialPhase: "paused",
      initialBatchId: "batch-resume",
      forceFresh: false,
      concurrency: 2,
      now: () => "2026-08-20T01:00:00.000Z",
    })
    expect(resumedFallback).toBe(resumeTarget)

    // 3) canResume=false, forceFresh=false：锁内为异批次 completed 无 ready 草稿（命中 L469 假分支）且外层返回 null（L483）
    const freshState = makeBatchState({ batchId: "batch-new", queue: [1] })
    mocks.updateNovelSessionStatus.mockImplementationOnce(async (_p, mutator) => {
      const otherCompleted = makeBatchState({
        batchId: "batch-other-2",
        phase: "completed",
        perChapter: { 1: { status: "accepted", attempts: 1, updatedAt: "2026-08-20T00:01:00.000Z" } },
      })
      await mutator(makeStatusWithBatch(otherCompleted))
      return null
    })
    const freshRes = await persistInitialDeAiBatchState({
      projectPath: "/proj",
      state: freshState,
      canResume: false,
      initialPhase: null,
      initialBatchId: "batch-prev",
      forceFresh: false,
      concurrency: 2,
      now: () => "2026-08-20T01:00:00.000Z",
    })
    expect(freshRes).toBe(freshState)

    // 4) canResume=false, forceFresh=true 且 updateNovelSessionStatus 返回 null（命中 L486）
    mocks.updateNovelSessionStatus.mockResolvedValueOnce(null)
    const forcedRes = await persistInitialDeAiBatchState({
      projectPath: "/proj",
      state: freshState,
      canResume: false,
      initialPhase: null,
      initialBatchId: null,
      forceFresh: true,
      concurrency: 2,
      now: () => "2026-08-20T01:00:00.000Z",
    })
    expect(forcedRes).toBe(freshState)
  })

  it("createDeAiChapterStatePersister 覆盖空 updatedAt 兜底、失败并发新补丁覆盖、非法章号对账与无 echoSignatures 终态", async () => {
    // 场景 A: applyDeAiBatchPatchBatch 中 current.updatedAt==="" 且 chapterState.updatedAt===""（命中 L304 || now()）
    // 以及 flushAndFinalize 中 failedEchoPatches 为空且 fallbackState.echoSignatures 为 undefined（命中 L342/L363）
    let currentBatch = makeBatchState({ batchId: "b-empty-ts", updatedAt: "", perChapter: {} })
    mocks.updateNovelSessionStatus.mockImplementation(async (_p, mutator) => {
      const next = await mutator(makeStatusWithBatch(currentBatch))
      if (next?.de_ai_batch) {
        currentBatch = next.de_ai_batch
      }
      return next
    })
    const p1 = createDeAiChapterStatePersister("/proj", "b-empty-ts", () => "2026-08-20T02:00:00.000Z")
    p1.persistChapter(1, { status: "ready", updatedAt: "" } as DeAiChapterState)
    await p1.flush()
    expect(currentBatch.updatedAt).toBe("2026-08-20T02:00:00.000Z")

    const finalNoEcho = await p1.flushAndFinalize(
      "completed",
      makeBatchState({ batchId: "b-empty-ts", phase: "completed", perChapter: {} }),
    )
    expect(finalNoEcho.echoSignatures).toBeUndefined()

    // 场景 B: 首次写入在途期间压入更新的同章/同回纹补丁，随后首次写入 reject -> 命中 catch 的 pendingChapters.has / pendingEchos.has 假分支
    let releaseFirstReject!: (err: Error) => void
    let callCount = 0
    let batchB = makeBatchState({ batchId: "b-race", perChapter: {} })
    mocks.updateNovelSessionStatus.mockImplementation(async (_p, mutator) => {
      callCount += 1
      if (callCount === 1) {
        await new Promise<never>((_resolve, reject) => {
          releaseFirstReject = reject
        })
      }
      if (callCount === 2 || callCount === 3) {
        throw new Error("transient io failure")
      }
      const next = await mutator(makeStatusWithBatch(batchB))
      if (next?.de_ai_batch) batchB = next.de_ai_batch
      return next
    })

    const p2 = createDeAiChapterStatePersister("/proj", "b-race", () => "2026-08-20T03:00:00.000Z")
    p2.persistChapter(1, { status: "running", attempts: 1, updatedAt: "2026-08-20T02:59:00.000Z" })
    p2.persistEchoSignature(1, makeEchoSig(1))
    // 趁第一次写入挂起时，注入同章号更新补丁 + 非法章号 0 补丁
    p2.persistChapter(1, { status: "ready", attempts: 1, updatedAt: "2026-08-20T03:00:00.000Z" })
    p2.persistEchoSignature(1, makeEchoSig(1))
    p2.persistChapter(0, { status: "ready", attempts: 1, updatedAt: "2026-08-20T03:00:00.000Z" })

    releaseFirstReject(new Error("first write failed"))
    // flushAndFinalize：期间 flush 重试失败保留 failedChapters(含 0) & failedEchos(含 1)，
    // 最终 reconcileFinalDeAiBatchState 命中 L319 非法章号早退、L342/L344 failedEchoPatches 非空且 fallbackState.echoSignatures undefined
    const finalB = await p2.flushAndFinalize(
      "completed",
      makeBatchState({ batchId: "b-race", phase: "completed", perChapter: {} }),
    )
    expect(finalB.perChapter[1]?.status).toBe("ready")
    expect(finalB.perChapter[0]).toBeUndefined()
    expect(finalB.echoSignatures?.[1]).toBeDefined()

    // 场景 C: 仅回纹签名写入在途期间压入同章更新回纹签名，首次 reject 时命中 L538 pendingEchos.has(ch) 假分支
    let releaseEchoReject!: (err: Error) => void
    let echoCalls = 0
    let batchC = makeBatchState({ batchId: "b-echo-race", perChapter: {} })
    mocks.updateNovelSessionStatus.mockImplementation(async (_p, mutator) => {
      echoCalls += 1
      if (echoCalls === 1) {
        await new Promise<never>((_resolve, reject) => {
          releaseEchoReject = reject
        })
      }
      const next = await mutator(makeStatusWithBatch(batchC))
      if (next?.de_ai_batch) batchC = next.de_ai_batch
      return next
    })
    const p3 = createDeAiChapterStatePersister("/proj", "b-echo-race", () => "2026-08-20T04:00:00.000Z")
    p3.persistEchoSignature(2, makeEchoSig(2))
    p3.persistEchoSignature(2, makeEchoSig(2))
    releaseEchoReject(new Error("echo write failed"))
    await p3.flush()
    expect(batchC.echoSignatures?.[2]).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// 2. main-control-confirm.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-orchestration: main-control-confirm", () => {
  it("isPostApprovalContinuationEligible 覆盖 maintenance_ops_studio 合法字符串与非字符串 action 分支", () => {
    expect(
      isPostApprovalContinuationEligible({
        name: "maintenance_ops_studio",
        arguments: { action: "  delegate_antigravity_subagent  " },
      }),
    ).toBe(true)
    expect(
      isPostApprovalContinuationEligible({
        name: "maintenance_ops_studio",
        arguments: { action: 123 },
      }),
    ).toBe(false)
  })

  it("createMainControlConfirmController 覆盖回调全触发、续推重复 callId/缺省字段、空 params、空 result 取消与 cancelPendingSteps 保留既有 error", async () => {
    const fakeRegistry = {} as ToolRegistry
    const steps = [
      {
        callId: "c-1",
        name: "delegate_antigravity_subagent",
        status: "approval_required",
        // 故意省略 params 以覆盖 L276 step.params ?? {}
      },
      {
        callId: "c-2",
        name: "write_tool",
        status: "approval_required",
      },
      {
        callId: "c-3",
        name: "bg_tool",
        status: "running",
        error: "已有预设错误",
      },
      {
        callId: "c-4",
        name: "bg_tool_2",
        status: "running",
      },
    ] as unknown as MainControlStep[]

    const controller = createMainControlConfirmController({
      registry: fakeRegistry,
      steps,
      drafts: [],
      now: () => 9999,
      extractDrafts: () => [],
      continueAfterApproval: true,
      onContinueAfterApproval: async () => ({
        ok: true,
        // 两个同 callId 的续推步骤，命中 L165 mappedId 缓存分支 + L174 existingIndex >= 0 替换分支
        // 且包含 approval_required 无 params (L184) 与 done 无 result (L220) 且 roundsUsed 为 undefined (L233)
        steps: [
          {
            callId: "dup-cont",
            name: "delegate_antigravity_subagent",
            status: "approval_required",
          },
          {
            callId: "dup-cont",
            name: "delegate_antigravity_subagent",
            status: "done",
          },
        ] as unknown as MainControlStep[],
      }),
    })

    // 1) 未 registerPendingCall 直接 approve c-1，且 mock 依次调用 onText/onToolCall/onDone/onError，返回 finishedAt: undefined
    mocks.approveConfirmedToolCall.mockImplementationOnce(async (_call, _reg, callbacks) => {
      callbacks.onText("chunk")
      callbacks.onToolCall({ id: "t", name: "x", arguments: {} })
      callbacks.onError(new Error("transient warn"))
      callbacks.onDone()
      return {
        record: {
          id: "c-1",
          name: "delegate_antigravity_subagent",
          arguments: {},
          status: "done",
          result: "ok",
          startedAt: 1000,
          finishedAt: undefined,
        } as unknown as ToolCallRecord,
      }
    })

    const out1 = await controller.approveToolCall("c-1")
    expect(out1.ok).toBe(true)
    expect(out1.step?.finishedAt).toBe(9999)
    expect(out1.continuationSteps).toHaveLength(2)
    expect(out1.continuationRoundsUsed).toBeUndefined()

    // 2) syncStepsAndDrafts 同步无 params 的 approval_required 步骤（命中 L389）
    controller.syncStepsAndDrafts(steps, [])

    // 3) approve c-2 返回 status: "cancelled" 且 result: ""（命中 L334 || "操作已取消"）
    mocks.approveConfirmedToolCall.mockResolvedValueOnce({
      record: {
        id: "c-2",
        name: "write_tool",
        arguments: {},
        status: "cancelled",
        result: "",
        startedAt: 1000,
        finishedAt: 2000,
      } as unknown as ToolCallRecord,
    })
    const out2 = await controller.approveToolCall("c-2")
    expect(out2.ok).toBe(false)
    expect(out2.error).toBe("操作已取消")

    // 4) cancelPendingSteps 保留 c-3 既有 error，为 c-4 填充默认 reason（命中 L474 真/假两分支）
    const cancelled = controller.cancelPendingSteps("手动中止")
    expect(cancelled.find((s) => s.callId === "c-3")?.error).toBe("已有预设错误")
    expect(cancelled.find((s) => s.callId === "c-4")?.error).toBe("手动中止")
  })
})

// ---------------------------------------------------------------------------
// 3. character-aura-generation.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-orchestration: character-aura-generation", () => {
  it("createCustomCharacterAuraSkill 覆盖缺失某阶段研究内容时回退 customResearchMarkdown", async () => {
    mocks.loadCharacterAuraStore.mockResolvedValueOnce({ version: 1, customAuras: [] })
    mocks.saveCharacterAuraStore.mockResolvedValueOnce(undefined)
    mocks.readCustomAuraLocalDocuments.mockResolvedValueOnce({
      importedDocuments: [],
      failedDocuments: [],
    })
    mocks.readCustomAuraUrls.mockResolvedValueOnce({
      importedUrls: [],
      failedUrls: [],
    })
    let stageCall = 0
    mocks.buildAuraResearchStage.mockImplementation(async () => {
      stageCall += 1
      return stageCall === 1 ? (undefined as unknown as string) : "# 阶段研究正文"
    })
    mocks.synthesizeCustomAuraFields.mockResolvedValueOnce({
      sourceNote: "来源说明",
      styleDescription: "风格描述",
      behaviorRules: "行为准则",
      boundaries: "边界说明",
      notes: "备注",
      expressionDna: "表达DNA",
      mentalModel: "心智模型",
      decisionHeuristics: "决策启发",
      valueAntiPatterns: "价值反模式",
      honestyBoundaries: "诚实边界",
    })

    const aura = await createCustomCharacterAuraSkill("/proj", {
      name: "冷峻侦探",
      corpus: "样本语料",
    })
    expect(aura.name).toBe("冷峻侦探")
    expect(mocks.writeFileAtomic).toHaveBeenCalled()
  })

  it("forkBuiltInCharacterAura 覆盖 ID 查找、不存在抛错、有文档复用与缺省结构字段/空分类兜底", async () => {
    // 1) 不存在的内置 ID 抛错
    await expect(forkBuiltInCharacterAura("/proj", "non-existent-aura-id")).rejects.toThrow("未找到可克隆的内置角色灵魂")

    // 2) 通过内置 ID 克隆，且省略 options.name + loadSkill/loadResearch 返回非空文档（命中 L211/L219/L229/L264）
    mocks.loadCharacterAuraStore.mockResolvedValueOnce({ version: 1, customAuras: [] })
    mocks.saveCharacterAuraStore.mockResolvedValueOnce(undefined)
    mocks.loadCharacterAuraSkillDocument.mockResolvedValueOnce("# 已有 SKILL 文档")
    mocks.loadCharacterAuraResearchDocument.mockResolvedValue("# 已有研究文档")

    const builtInId = BUILT_IN_CHARACTER_AURAS[0]!.id
    const forkedBuiltIn = await forkBuiltInCharacterAura("/proj", builtInId)
    expect(forkedBuiltIn.name).toContain("（微调版）")
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(expect.stringContaining("SKILL.md"), "# 已有 SKILL 文档")

    // 3) 传入精简源对象：可选结构字段全 undefined + category==="" + 文档均为空（命中 L234-L246/L272）
    mocks.loadCharacterAuraStore.mockResolvedValueOnce({ version: 1, customAuras: [] })
    mocks.saveCharacterAuraStore.mockResolvedValueOnce(undefined)
    mocks.loadCharacterAuraSkillDocument.mockRejectedValueOnce(new Error("missing skill"))
    mocks.loadCharacterAuraResearchDocument.mockRejectedValue(new Error("missing research"))

    const minimalSource: CharacterAura = {
      id: "src-minimal",
      builtIn: true,
      name: "极简原型",
      category: "",
      sourceNote: "note",
      corpus: "基础语料",
      styleDescription: "基础风格",
      behaviorRules: "基础规则",
      boundaries: "基础边界",
      notes: "基础备注",
      createdAt: 1000,
      updatedAt: 1000,
    }
    const forkedFallback = await forkBuiltInCharacterAura("/proj", minimalSource, { name: "定制名称" })
    expect(forkedFallback.category).toBe("自定义灵魂")
    expect(forkedFallback.name).toBe("定制名称")
  })
})

// ---------------------------------------------------------------------------
// 4. dimension-review-adapter.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-orchestration: dimension-review-adapter", () => {
  it("dimensionResultsToReviewResults 覆盖 executionFailed 且 summary/issues 为空时的默认兜底文案", () => {
    const out = dimensionResultsToReviewResults({
      thrill: {
        dimensionKey: "thrill",
        score: 0,
        status: "error",
        summary: "   ",
        thinking: "",
        issues: [],
        executionFailed: true,
      },
    })
    expect(out).toHaveLength(1)
    expect(out[0]?.message).toContain("审查执行失败")
    expect(out[0]?.suggestion).toContain("请检查模型设置")
  })

  it("runSixDimensionReview 覆盖共识透传（含双槽技能+预算+traceRunId）、usedTokens=0 预算配置与技能解析异常降级", async () => {
    const basePack = makeContextPack()

    // 场景 A: 共识审查开启 + 双槽运行时技能 + contextTokenBudget + traceRunId（命中 L671-675）
    mocks.resolveRuntimeSkillsForStage.mockResolvedValueOnce({
      skills: [],
      missingNames: [],
      renderedText: "内置审查规范\n\n<untrusted_project_skill>\n项目审查规范\n</untrusted_project_skill>",
      systemRenderedText: "内置审查规范",
      untrustedRenderedText: "<untrusted_project_skill>\n项目审查规范\n</untrusted_project_skill>",
      usedTokens: 120,
      budgetTokens: 3000,
      truncatedNames: [],
      droppedNames: [],
      gaps: [],
    })
    mocks.runDimensionConsensus.mockResolvedValueOnce({
      result: {
        dimensionKey: "thrill",
        score: 8.8,
        status: "pass",
        summary: "共识通过",
        thinking: "共识思考",
        issues: [],
      },
    })

    const consensusRes = await runSixDimensionReview({
      projectPath: "/proj",
      chapterContent: "第2章正文内容。",
      chapterNumber: 2,
      dimensionKeys: ["thrill"],
      llmConfig: makeLlmConfig({ model: "gpt-4o" }),
      novelConfig: makeNovelConfig({
        consensusEnabled: true,
        consensusReviewModels: {
          ...DEFAULT_NOVEL_CONFIG.consensusReviewModels,
          thrill: ["gpt-4o", "claude-3-7-sonnet"],
        },
        contextTokenBudget: 16000,
      }),
      novelMode: true,
      contextPack: basePack,
      traceRunId: "trace-consensus-1",
    })
    expect(consensusRes.thrill?.score).toBe(8.8)
    expect(mocks.runDimensionConsensus).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewSkillsPrompt: "内置审查规范",
        reviewUntrustedSkillsPrompt: expect.stringContaining("项目审查规范"),
        contextTokenBudget: expect.any(Number),
        traceRunId: "trace-consensus-1",
      }),
    )

    // 场景 B: usedTokens === 0 但 novelConfig.contextTokenBudget > 0（命中 L543 右分支）
    mocks.resolveRuntimeSkillsForStage.mockResolvedValueOnce({
      skills: [],
      missingNames: [],
      renderedText: "",
      systemRenderedText: "",
      untrustedRenderedText: "",
      usedTokens: 0,
      budgetTokens: 3000,
      truncatedNames: [],
      droppedNames: [],
      gaps: [],
    })
    mocks.streamChat.mockImplementationOnce(async (_cfg, _msgs, rawCb) => {
      const cb = rawCb as { onToken?: (t: string) => void; onDone?: () => void }
      const payload = JSON.stringify({
        score: 9,
        summary: "节奏良好",
        issues: [],
      })
      cb.onToken?.(payload)
      cb.onDone?.()
    })

    const budgetOnlyRes = await runSixDimensionReview({
      projectPath: "/proj",
      chapterContent: "第2章正文内容。",
      chapterNumber: 2,
      dimensionKeys: ["pacing"],
      llmConfig: makeLlmConfig(),
      novelConfig: makeNovelConfig({
        consensusEnabled: false,
        contextTokenBudget: 20000,
      }),
      novelMode: true,
      contextPack: basePack,
    })
    expect(budgetOnlyRes.pacing?.score).toBe(9)

    // 场景 C: resolveRuntimeSkillsForStage 抛错被 catch 降级（命中 L553）
    mocks.resolveRuntimeSkillsForStage.mockRejectedValueOnce(new Error("skill store io error"))
    mocks.streamChat.mockImplementationOnce(async (_cfg, _msgs, rawCb) => {
      const cb = rawCb as { onToken?: (t: string) => void; onDone?: () => void }
      const payload = JSON.stringify({
        score: 8.5,
        summary: "降级继续审查",
        issues: [],
      })
      cb.onToken?.(payload)
      cb.onDone?.()
    })

    const degradedSkillRes = await runSixDimensionReview({
      projectPath: "/proj",
      chapterContent: "第2章正文内容。",
      chapterNumber: 2,
      dimensionKeys: ["pull"],
      llmConfig: makeLlmConfig(),
      novelConfig: makeNovelConfig({ consensusEnabled: false }),
      novelMode: true,
      contextPack: basePack,
    })
    expect(degradedSkillRes.pull?.score).toBe(8.5)
  })
})

// ---------------------------------------------------------------------------
// 5. deep-chapter-generation.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-orchestration: deep-chapter-generation", () => {
  function makeBaseInput(overrides: Partial<DeepChapterGenerationInput> = {}): DeepChapterGenerationInput {
    return {
      projectPath: "/proj",
      userRequest: "写一章悬疑探案正文",
      chapterNumber: 2,
      llmConfig: makeLlmConfig(),
      novelConfig: makeNovelConfig({
        deepPreviousChaptersAnalysis: false,
        sceneBreakdownEnabled: false,
        outlineThrillSoftGateEnabled: false,
      }),
      ...overrides,
    }
  }

  it("runDeepChapterGeneration 覆盖等长规范化、userMemoryStore 非空、标题降级(含/无章号与 error)、空 traceRunId 前情分析与 flush reject 路径", async () => {
    const basePack = makeContextPack()
    const fakeMemoryStore = { version: 1, entries: [] } as unknown as UserMemoryStore
    const noopDeps: DeepChapterGenerationDeps = {
      buildContextPack: async () => basePack,
      contextPackToPrompt: () => "context prompt",
      reviewChapter: async () => [],
      runSixDimensionReview: async () => ({}),
      streamChat: async (_cfg, _msgs, cb) => {
        cb.onToken?.("润色正文")
        cb.onDone?.()
      },
      getLlmRequestTraceSnapshot: () => ({ requests: [], omittedRequestCount: 0 }),
      subscribeLlmRequestTrace: () => () => {},
    }

    // 1) 正常交付路径：
    // - deepPreviousChaptersAnalysis=true + chapterNumber=2 + llmTraceRunId=""（命中 L769/L774）
    // - rawDraftContent 等长规范化（"!" -> "！"，命中 L402）
    // - userMemoryStore 非空（命中 L456）
    // - ensureChapterTitle 返回 fallback 且 error=undefined、chapterNumber=undefined（待下一次测）
    // - statusMerger.flush() reject（命中 L698 finally catch 回调）
    mocks.createTrackedGenerationSessionOverride = () => ({
      llmTraceRunId: "",
      trackedDeps: noopDeps,
      collectRunLlmCacheTelemetry: () => ({ calls: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      unsubscribeLlmTrace: () => {},
    })
    mocks.analyzePreviousChapters.mockResolvedValueOnce("前情分析摘要")
    mocks.assembleContext.mockResolvedValueOnce({
      contextPack: basePack,
      customDeAiSkill: null,
      userMemoryStore: fakeMemoryStore,
      outlinePrompt: "大纲",
      contextPrompt: "上下文",
      cachePrefix: undefined,
    })
    mocks.runSceneBreakdownStage.mockResolvedValueOnce(null)
    mocks.generateTaskBrief.mockResolvedValueOnce("任务书")
    mocks.generateDraft.mockResolvedValueOnce("主角推开木门!风雪扑面而来。")
    mocks.runReviewAndRepair.mockResolvedValueOnce({
      currentContent: "主角推开木门！风雪扑面而来。",
      reviewResults: [],
      retryCount: 0,
      revised: false,
      resettled: false,
      manualHandoff: false,
      manualReviewRequired: false,
      decisionGates: emptyDecisionGates(),
      dimensionResults: {},
    })
    mocks.executeStage6SpanPolish.mockResolvedValueOnce({
      content: "主角推开木门！风雪扑面而来。",
    })
    mocks.ensureChapterTitle.mockResolvedValueOnce({
      source: "fallback",
      title: "第2章",
      content: "第2章\n\n主角推开木门！风雪扑面而来。",
      error: "模型超时",
    })
    mocks.createStatusWriteMerger.mockReturnValueOnce({
      enqueue: () => {},
      drain: async () => {},
      flush: () => Promise.reject(new Error("run-end flush error")),
    })

    const thinkings: string[] = []
    const res1 = await runDeepChapterGeneration(
      makeBaseInput({
        chapterNumber: 2,
        novelConfig: makeNovelConfig({
          deepPreviousChaptersAnalysis: true,
          sceneBreakdownEnabled: false,
          outlineThrillSoftGateEnabled: false,
        }),
        snapshotWriter: async () => {},
      }),
      { onThinking: (t) => thinkings.push(t) },
      noopDeps,
    )
    expect(res1.finalContent).toContain("第2章")
    expect(thinkings.some((t) => t.includes("文本长度不变"))).toBe(true)
    expect(mocks.analyzePreviousChapters).toHaveBeenCalledWith(
      "/proj",
      2,
      expect.any(Object),
      3,
      undefined,
    )

    // 2) 无 chapterNumber + ensureChapterTitle fallback 且 error=undefined（命中 L504-L505 缺省分支）
    //    同时 manualHandoff=true + statusMerger.flush() reject（命中 L667 manualHandoff catch 回调）
    mocks.createTrackedGenerationSessionOverride = null
    mocks.assembleContext.mockResolvedValueOnce({
      contextPack: basePack,
      customDeAiSkill: null,
      userMemoryStore: null,
      outlinePrompt: "大纲",
      contextPrompt: "上下文",
      cachePrefix: undefined,
    })
    mocks.runSceneBreakdownStage.mockResolvedValueOnce(null)
    mocks.generateTaskBrief.mockResolvedValueOnce("任务书")
    mocks.generateDraft.mockResolvedValueOnce("纯正文草稿。")
    mocks.runReviewAndRepair.mockResolvedValueOnce({
      currentContent: "纯正文草稿。",
      reviewResults: [],
      retryCount: 0,
      revised: false,
      resettled: false,
      manualHandoff: false,
      manualReviewRequired: false,
      decisionGates: emptyDecisionGates(),
      dimensionResults: {},
    })
    mocks.executeStage6SpanPolish.mockResolvedValueOnce({
      content: "纯正文草稿。",
    })
    mocks.ensureChapterTitle.mockResolvedValueOnce({
      source: "fallback",
      title: "未命名章",
      content: "纯正文草稿。",
      error: undefined,
    })

    const res2 = await runDeepChapterGeneration(
      makeBaseInput({ chapterNumber: undefined }),
      { onThinking: (t) => thinkings.push(t) },
      noopDeps,
    )
    expect(res2.finalContent).toBe("纯正文草稿。")

    // 3) manualHandoff=true + statusMerger.flush() reject（命中 L667）
    mocks.assembleContext.mockResolvedValueOnce({
      contextPack: basePack,
      customDeAiSkill: null,
      userMemoryStore: null,
      outlinePrompt: "大纲",
      contextPrompt: "上下文",
      cachePrefix: undefined,
    })
    mocks.runSceneBreakdownStage.mockResolvedValueOnce(null)
    mocks.generateTaskBrief.mockResolvedValueOnce("任务书")
    mocks.generateDraft.mockResolvedValueOnce("需人工复核草稿。")
    mocks.runReviewAndRepair.mockResolvedValueOnce({
      currentContent: "需人工复核草稿。",
      reviewResults: [],
      retryCount: 1,
      revised: false,
      resettled: false,
      manualHandoff: true,
      manualReviewRequired: true,
      decisionGates: emptyDecisionGates(),
      dimensionResults: {},
    })
    mocks.createStatusWriteMerger.mockReturnValueOnce({
      enqueue: () => {},
      drain: async () => {},
      flush: () => Promise.reject(new Error("handoff flush error")),
    })

    const res3 = await runDeepChapterGeneration(
      makeBaseInput({ snapshotWriter: async () => {} }),
      {},
      noopDeps,
    )
    expect(res3.manualReviewRequired).toBe(true)
  })

  it("DEFAULT_DEEP_CHAPTER_DEPS 覆盖 getLlmRequestTraceSnapshot / subscribeLlmRequestTrace 抛错与导出缺失降级分支", async () => {
    mocks.getLlmRequestTraceSnapshot.mockImplementationOnce(() => {
      throw new Error("snapshot boom")
    })
    const emptySnap = DEFAULT_DEEP_CHAPTER_DEPS.getLlmRequestTraceSnapshot?.()
    expect(emptySnap).toEqual({ requests: [], omittedRequestCount: 0 })

    mocks.subscribeLlmRequestTrace.mockImplementationOnce(() => {
      throw new Error("subscribe boom")
    })
    const noopUnsub1 = DEFAULT_DEEP_CHAPTER_DEPS.subscribeLlmRequestTrace?.(() => {})
    expect(() => noopUnsub1?.()).not.toThrow()

    // 模拟部分 mock `@/lib/llm-client` 缺失 trace 导出时的防御性 typeof 分支
    vi.resetModules()
    vi.doMock("@/lib/llm-client", () => ({
      streamChat: vi.fn(),
      streamChatWithFailover: vi.fn(),
      getLlmRequestTraceSnapshot: undefined,
      subscribeLlmRequestTrace: undefined,
      setMetricsFilePath: vi.fn(),
      getMetricsTraceId: vi.fn(),
      setMetricsTraceId: vi.fn(),
      flushMetrics: vi.fn().mockResolvedValue(undefined),
      setContinuityMetricsFilePath: vi.fn(),
      flushContinuityMetrics: vi.fn().mockResolvedValue(undefined),
    }))
    try {
      const freshMod = await import("../chapter/deep-chapter-generation")
      expect(freshMod.DEFAULT_DEEP_CHAPTER_DEPS.getLlmRequestTraceSnapshot?.()).toEqual({
        requests: [],
        omittedRequestCount: 0,
      })
      const noopUnsub2 = freshMod.DEFAULT_DEEP_CHAPTER_DEPS.subscribeLlmRequestTrace?.(() => {})
      expect(() => noopUnsub2?.()).not.toThrow()
    } finally {
      vi.doUnmock("@/lib/llm-client")
      vi.resetModules()
    }
  })
})
