// @vitest-environment node
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AgentRunCallbacks, AgentRunRecord, Tool } from "@/lib/agent/types"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type { LlmConfig } from "@/types/app-config"
import type { ContextPack } from "../context/context-engine"
import type { DeepChapterGenerationDeps } from "../chapter/deep-chapter-generation"
import type { DirectorPersistedFile } from "../planning/director-pipeline-store"
import type { WorldBlueprint } from "../planning/world-blueprint"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import type { NovelReviewResult } from "../review/review-adapter"

const mocks = vi.hoisted(() => ({
  // fs
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
  fileExists: vi.fn<(path: string) => Promise<boolean>>(),
  listDirectory: vi.fn<(path: string) => Promise<unknown[]>>(),
  // main-control MCP
  loadMcpConfig: vi.fn<() => Promise<unknown>>(),
  loadEffectiveMcpConfig: vi.fn<(raw: unknown, projectPath: string) => Promise<unknown>>(),
  buildMcpAgentTools: vi.fn<(cfg: unknown, opts: unknown) => { dispose: () => Promise<void> }>(),
  resolveDiscoveredMcpTools: vi.fn<(runtime: unknown) => Promise<Array<Partial<Tool> & { name: string; description: string }>>>(),
  // deep-chapter-review
  loadAssetLibraryArtifact: vi.fn(),
  loadWorldBlueprint: vi.fn(),
  saveWorldBlueprint: vi.fn(),
  validateWorldBlueprint: vi.fn(),
  buildWorldBlueprintAxiomPack: vi.fn(),
  buildWorldConstraintPack: vi.fn(),
  loadAcceptedTrainingRulePackFromProposals: vi.fn(),
  runBookRulesMechanicalPreflight: vi.fn(),
  runContinuityMechanicalPreflight: vi.fn(),
  runFactCheckMechanicalPreflight: vi.fn(),
  recordAntiAiShadowTelemetry: vi.fn(),
  // closure-projection
  loadNarrativeState: vi.fn(),
  loadTimeline: vi.fn(),
  // novel-skill-hooks
  loadEffectiveTieredDeAiTable: vi.fn(),
  // story-compass
  listSnapshots: vi.fn<(projectPath: string) => Promise<number[]>>(),
  loadForeshadowingTracker: vi.fn(),
  loadSubplotBoard: vi.fn(),
  // director-auto-advance & autonomous-incubator
  loadDirectorPersisted: vi.fn<() => Promise<DirectorPersistedFile | null>>(),
  saveDirectorPersisted: vi.fn<(projectPath: string, data: DirectorPersistedFile) => Promise<void>>(),
  upsertCanonEntities: vi.fn(),
  advanceDirectorPhase: vi.fn(),
  writeSoulDoc: vi.fn(),
  saveBinding: vi.fn(),
  unpackOutlineToChapterFiles: vi.fn(),
  runAutonomousDraftCampaign: vi.fn(),
  generateOutlineFileMultiAgent: vi.fn(),
  streamChat: vi.fn(),
  streamChatWithFailover: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (...args: [string]) => mocks.readFile(...args),
    writeFileAtomic: (...args: [string, string]) => mocks.writeFileAtomic(...args),
    createDirectory: (...args: [string]) => mocks.createDirectory(...args),
    fileExists: (...args: [string]) => mocks.fileExists(...args),
    listDirectory: (...args: [string]) => mocks.listDirectory(...args),
  }
})

vi.mock("@/lib/project-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-store")>()),
  loadMcpConfig: () => mocks.loadMcpConfig(),
}))

vi.mock("@/lib/mcp/agent-consumer", () => ({
  loadEffectiveMcpConfig: (raw: unknown, projectPath: string) => mocks.loadEffectiveMcpConfig(raw, projectPath),
  buildMcpAgentTools: (cfg: unknown, opts: unknown) => mocks.buildMcpAgentTools(cfg, opts),
  resolveDiscoveredMcpTools: (runtime: unknown) => mocks.resolveDiscoveredMcpTools(runtime),
}))

vi.mock("../memory/asset-library-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/asset-library-store")>()
  return {
    ...actual,
    loadAssetLibraryArtifact: (...args: unknown[]) => mocks.loadAssetLibraryArtifact(...args),
  }
})

const actualFns = vi.hoisted(() => ({
  validateWorldBlueprint: undefined as ((...args: never[]) => unknown) | undefined,
  buildWorldBlueprintAxiomPack: undefined as ((...args: never[]) => unknown) | undefined,
  buildWorldConstraintPack: undefined as ((...args: never[]) => unknown) | undefined,
  advanceDirectorPhase: undefined as ((...args: never[]) => unknown) | undefined,
}))

vi.mock("../planning/world-blueprint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/world-blueprint")>()
  actualFns.validateWorldBlueprint = actual.validateWorldBlueprint as (...args: never[]) => unknown
  mocks.validateWorldBlueprint.mockImplementation(actual.validateWorldBlueprint)
  return {
    ...actual,
    loadWorldBlueprint: (...args: unknown[]) => mocks.loadWorldBlueprint(...args),
    saveWorldBlueprint: (...args: unknown[]) => mocks.saveWorldBlueprint(...args),
    validateWorldBlueprint: (...args: Parameters<typeof actual.validateWorldBlueprint>) =>
      mocks.validateWorldBlueprint(...args),
  }
})

vi.mock("../canon/world-constraint-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/world-constraint-gate")>()
  actualFns.buildWorldBlueprintAxiomPack = actual.buildWorldBlueprintAxiomPack as (...args: never[]) => unknown
  actualFns.buildWorldConstraintPack = actual.buildWorldConstraintPack as (...args: never[]) => unknown
  mocks.buildWorldBlueprintAxiomPack.mockImplementation(actual.buildWorldBlueprintAxiomPack)
  mocks.buildWorldConstraintPack.mockImplementation(actual.buildWorldConstraintPack)
  return {
    ...actual,
    buildWorldBlueprintAxiomPack: (...args: Parameters<typeof actual.buildWorldBlueprintAxiomPack>) =>
      mocks.buildWorldBlueprintAxiomPack(...args),
    buildWorldConstraintPack: (...args: Parameters<typeof actual.buildWorldConstraintPack>) =>
      mocks.buildWorldConstraintPack(...args),
  }
})

vi.mock("../chapter/accept-draft-with-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/accept-draft-with-ingest")>()
  return {
    ...actual,
    loadAcceptedTrainingRulePackFromProposals: (...args: unknown[]) =>
      mocks.loadAcceptedTrainingRulePackFromProposals(...args),
  }
})

vi.mock("../planning/book-rules", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/book-rules")>()
  return {
    ...actual,
    runBookRulesMechanicalPreflight: (...args: unknown[]) => mocks.runBookRulesMechanicalPreflight(...args),
  }
})

vi.mock("../review/review-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../review/review-adapter")>()
  return {
    ...actual,
    runContinuityMechanicalPreflight: (...args: unknown[]) => mocks.runContinuityMechanicalPreflight(...args),
  }
})

vi.mock("../review/fact-check-preflight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../review/fact-check-preflight")>()
  return {
    ...actual,
    runFactCheckMechanicalPreflight: (...args: unknown[]) => mocks.runFactCheckMechanicalPreflight(...args),
  }
})

vi.mock("../de-ai/anti-ai-shadow-telemetry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/anti-ai-shadow-telemetry")>()
  return {
    ...actual,
    recordAntiAiShadowTelemetry: (...args: unknown[]) => mocks.recordAntiAiShadowTelemetry(...args),
  }
})

vi.mock("../planning/narrative-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/narrative-state")>()
  return {
    ...actual,
    loadNarrativeState: (...args: unknown[]) => mocks.loadNarrativeState(...args),
  }
})

vi.mock("../planning/timeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/timeline")>()
  return {
    ...actual,
    loadTimeline: (...args: unknown[]) => mocks.loadTimeline(...args),
  }
})

vi.mock("../de-ai/de-ai-tiered-table", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/de-ai-tiered-table")>()
  return {
    ...actual,
    loadEffectiveTieredDeAiTable: (...args: unknown[]) => mocks.loadEffectiveTieredDeAiTable(...args),
  }
})

vi.mock("../chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest")>()
  return {
    ...actual,
    listSnapshots: (...args: [string]) => mocks.listSnapshots(...args),
  }
})

vi.mock("../planning/foreshadowing-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/foreshadowing-tracker")>()
  return {
    ...actual,
    loadForeshadowingTracker: (...args: unknown[]) => mocks.loadForeshadowingTracker(...args),
  }
})

vi.mock("../planning/subplot-board", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/subplot-board")>()
  return {
    ...actual,
    loadSubplotBoard: (...args: unknown[]) => mocks.loadSubplotBoard(...args),
  }
})

vi.mock("../planning/director-pipeline-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/director-pipeline-store")>()
  return {
    ...actual,
    loadDirectorPersisted: () => mocks.loadDirectorPersisted(),
    saveDirectorPersisted: (...args: [string, DirectorPersistedFile]) => mocks.saveDirectorPersisted(...args),
  }
})

vi.mock("../canon/canon-dual-write", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-dual-write")>()
  return {
    ...actual,
    upsertCanonEntities: (...args: unknown[]) => mocks.upsertCanonEntities(...args),
  }
})

vi.mock("../planning/director-pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/director-pipeline")>()
  actualFns.advanceDirectorPhase = actual.advanceDirectorPhase as (...args: never[]) => unknown
  mocks.advanceDirectorPhase.mockImplementation(actual.advanceDirectorPhase)
  return {
    ...actual,
    advanceDirectorPhase: (...args: Parameters<typeof actual.advanceDirectorPhase>) =>
      mocks.advanceDirectorPhase(...args),
  }
})

vi.mock("../tools/soul-doc", () => ({
  writeSoulDoc: (...args: unknown[]) => mocks.writeSoulDoc(...args),
}))

vi.mock("../story-simulation/framework-binding", () => ({
  saveBinding: (...args: unknown[]) => mocks.saveBinding(...args),
}))

vi.mock("../planning/outline-chapter-unpack", () => ({
  unpackOutlineToChapterFiles: (...args: unknown[]) => mocks.unpackOutlineToChapterFiles(...args),
}))

vi.mock("../control-plane/campaign-runner", () => ({
  runAutonomousDraftCampaign: (...args: unknown[]) => mocks.runAutonomousDraftCampaign(...args),
}))

vi.mock("../planning/outline-generation", () => ({
  generateOutlineFileMultiAgent: (...args: unknown[]) => mocks.generateOutlineFileMultiAgent(...args),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: (...args: unknown[]) => mocks.streamChat(...args),
    streamChatWithFailover: (...args: unknown[]) => mocks.streamChatWithFailover(...args),
  }
})

import {
  resolveMainControlToolMask,
  runMainControlAgent,
  type MainControlToolMaskProfile,
} from "../control-plane/main-control"
import {
  assertNeverSixDimOutcome,
  runFullReviewWithSixDim,
} from "../chapter/deep-chapter-review"
import {
  CLOSURE_SOURCE_NARRATIVE,
  loadClosureProjection,
  projectClosureState,
} from "../control-plane/closure-projection"
import {
  createDeAiDualPassHook,
  runNovelSkillHooks,
  type NovelSkillHook,
} from "../skills/novel-skill-hooks"
import {
  collectCompletionChecklistInput,
  evaluateCompletionChecklist,
  loadStoryCompass,
  retainStoryCompassOpenThreads,
} from "../planning/story-compass"
import {
  advanceDirectorAutomatically,
  loadStageArtifacts,
  persistStageArtifacts,
} from "../planning/director-auto-advance"
import { runAutonomousNovelIncubator } from "../control-plane/autonomous-incubator"
import { createDirectorPipeline } from "../planning/director-pipeline"

const LLM: LlmConfig = {
  provider: "openai",
  apiKey: "k-test",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128_000,
}

const EMPTY_CONTEXT_PACK = {
  projectPath: "/proj",
  targetChapter: 1,
  assembledAt: "2026-01-01T00:00:00Z",
  sections: [],
  tokenBudget: 8000,
  estimatedTokens: 0,
} as unknown as ContextPack

function mockStreamResponses(responses: string[]) {
  let idx = 0
  const impl = async (
    _cfg: LlmConfig,
    _msgs: ChatMessage[],
    callbacks: StreamCallbacks,
  ) => {
    const text = responses[idx] ?? ""
    idx += 1
    callbacks.onToken?.(text)
    callbacks.onDone?.()
  }
  mocks.streamChat.mockImplementation(impl)
  mocks.streamChatWithFailover.mockImplementation(impl)
}

function validWorldPayload(): Record<string, unknown> {
  return {
    worldType: "玄幻修真",
    layers: {
      axioms: ["灵气守恒法则"],
      background: ["末法百年后的宗门格局"],
      geography: ["东海沉渊"],
      cultures: ["宗门以律法立世"],
      conflicts: ["新法派与古宗派争夺灵脉"],
    },
    crossRefs: [],
  }
}

function validCharactersPayload() {
  return [
    { name: "林澈", role: "主角", profile: "外门弟子，冷静克制，追查灭门真相。" },
    { name: "玄冥", role: "主要对抗者", profile: "宗门长老，果决铁腕，誓要重建古法。" },
    { name: "苏璃", role: "重要盟友", profile: "阵法师，机敏善断，致力于守护同门。" },
  ]
}

function validFrameworkPayload() {
  return {
    nodes: [
      { phase: "起", title: "入门试炼", coreConflict: "灵脉异动", involvedCharacters: ["林澈"], goal: "立足宗门", causeFromPrev: "开端", expectedOutcome: "发现线索" },
      { phase: "承", title: "暗流涌动", coreConflict: "派系倾轧", involvedCharacters: ["林澈", "苏璃"], goal: "结盟调查", causeFromPrev: "线索浮现", expectedOutcome: "锁定幕后" },
      { phase: "转", title: "东海决裂", coreConflict: "正面交锋", involvedCharacters: ["林澈", "玄冥"], goal: "阻止献祭", causeFromPrev: "阴谋暴露", expectedOutcome: "代价惨重" },
      { phase: "合", title: "新律重铸", coreConflict: "终局清算", involvedCharacters: ["林澈", "苏璃", "玄冥"], goal: "定立新序", causeFromPrev: "决战落幕", expectedOutcome: "尘埃落定" },
    ],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.readFile.mockResolvedValue("")
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.createDirectory.mockResolvedValue(undefined)
  mocks.fileExists.mockResolvedValue(false)
  mocks.listDirectory.mockResolvedValue([])
  mocks.loadMcpConfig.mockResolvedValue(null)
  mocks.loadEffectiveMcpConfig.mockImplementation(async (raw: unknown) => raw)
  mocks.buildMcpAgentTools.mockReturnValue({ dispose: async () => undefined })
  mocks.resolveDiscoveredMcpTools.mockResolvedValue([])
  mocks.loadAssetLibraryArtifact.mockResolvedValue(null)
  mocks.loadWorldBlueprint.mockResolvedValue(null)
  mocks.saveWorldBlueprint.mockResolvedValue(undefined)
  if (actualFns.validateWorldBlueprint) mocks.validateWorldBlueprint.mockImplementation(actualFns.validateWorldBlueprint)
  if (actualFns.buildWorldBlueprintAxiomPack) mocks.buildWorldBlueprintAxiomPack.mockImplementation(actualFns.buildWorldBlueprintAxiomPack)
  if (actualFns.buildWorldConstraintPack) mocks.buildWorldConstraintPack.mockImplementation(actualFns.buildWorldConstraintPack)
  mocks.loadAcceptedTrainingRulePackFromProposals.mockResolvedValue(null)
  mocks.runBookRulesMechanicalPreflight.mockResolvedValue({ reviewResults: [] })
  mocks.runContinuityMechanicalPreflight.mockResolvedValue([])
  mocks.runFactCheckMechanicalPreflight.mockResolvedValue({ reviewResults: [], blockingCount: 0 })
  mocks.recordAntiAiShadowTelemetry.mockResolvedValue(undefined)
  mocks.loadNarrativeState.mockResolvedValue(null)
  mocks.loadTimeline.mockResolvedValue(null)
  mocks.loadEffectiveTieredDeAiTable.mockResolvedValue({
    table: [],
    overrides: { version: 1, customEntries: [], disabledTerms: [], tierOverrides: {} },
  })
  mocks.listSnapshots.mockResolvedValue([])
  mocks.loadForeshadowingTracker.mockResolvedValue(null)
  mocks.loadSubplotBoard.mockResolvedValue(null)
  mocks.loadDirectorPersisted.mockResolvedValue(null)
  mocks.saveDirectorPersisted.mockResolvedValue(undefined)
  mocks.upsertCanonEntities.mockResolvedValue(undefined)
  if (actualFns.advanceDirectorPhase) mocks.advanceDirectorPhase.mockImplementation(actualFns.advanceDirectorPhase)
  mocks.writeSoulDoc.mockResolvedValue(undefined)
  mocks.saveBinding.mockResolvedValue({ frameworkId: "fw-1", chapters: [] })
  mocks.unpackOutlineToChapterFiles.mockResolvedValue({ created: [], skipped: [] })
  mocks.runAutonomousDraftCampaign.mockResolvedValue({ completedChapters: 0, drafts: [] })
  mocks.generateOutlineFileMultiAgent.mockResolvedValue({ content: "### 第1章 开端\n大纲" })
})

describe("main-control.ts Wave 2 ratchet", () => {
  it("resolveMainControlToolMask covers pureRead + opt-in, s2 + steward, cache hit, and unknown profile fallback", () => {
    const pureLifecycle = resolveMainControlToolMask("read_plan", {
      pureRead: true,
      enableProjectLifecycleTools: true,
    })
    expect(pureLifecycle.length).toBeGreaterThan(0)

    const s2StewardFirst = resolveMainControlToolMask("read_plan", {
      enableStage2WriteTools: true,
      enableStewardTools: true,
    })
    const s2StewardSecond = resolveMainControlToolMask("read_plan", {
      enableStage2WriteTools: true,
      enableStewardTools: true,
    })
    expect(s2StewardSecond).toBe(s2StewardFirst)

    const unknownSteward = resolveMainControlToolMask("unknown_profile" as MainControlToolMaskProfile, {
      enableStewardTools: true,
    })
    expect(unknownSteward.length).toBeGreaterThan(0)
  })

  it("runMainControlAgent covers maxRounds, enableStewardTools, high_autonomy wrapping, hitMaxRounds, userMcp dispose failure, and confirm abort/cleanup", async () => {
    // 1. maxRounds + enableStewardTools + high_autonomy + hitMaxRounds
    const hitMaxRunner = {
      run: vi.fn(async (): Promise<AgentRunRecord> => ({
        toolCalls: [],
        finalText: "达到上限",
        roundsUsed: 3,
        hitMaxRounds: true,
      })),
    }
    const rMax = await runMainControlAgent({
      projectPath: "/proj/mc-1",
      wikiPath: "/proj/mc-1/wiki",
      goal: "规划下一章并更新设定",
      llmConfig: LLM,
      maxRounds: 3,
      enableStewardTools: true,
      stewardAutonomyMode: "high_autonomy",
      deps: { runner: hitMaxRunner as never },
    })
    expect(rMax.hitMaxRounds).toBe(true)

    // 2. maxRounds invalid (0) fallback + userMcp discovery throws + dispose rejects
    mocks.buildMcpAgentTools.mockReturnValueOnce({
      dispose: async () => {
        throw new Error("dispose exploded")
      },
    })
    mocks.resolveDiscoveredMcpTools.mockRejectedValueOnce(new Error("discovery failed"))
    await expect(
      runMainControlAgent({
        projectPath: "/proj/mc-2",
        wikiPath: "/proj/mc-2/wiki",
        goal: "查询设定",
        llmConfig: LLM,
        maxRounds: 0,
        enableUserMcpTools: true,
        userMcpConfig: { servers: {} } as never,
      }),
    ).rejects.toThrow("discovery failed")

    // 3. hasPendingApproval + AbortSignal -> handoffToConfirm -> abort triggers cancelPendingSteps
    const ac1 = new AbortController()
    const approvalRunner = {
      run: vi.fn(async (
        _cfg: unknown,
        _reg: unknown,
        _msgs: unknown,
        callbacks: AgentRunCallbacks,
      ): Promise<AgentRunRecord> => {
        callbacks.onToolEvent?.({
          type: "approval_required",
          callId: "call-approve-1",
          name: "write_chapter",
          params: { chapter: 1 },
          timestamp: 100,
        })
        return { toolCalls: [], finalText: "", roundsUsed: 1 }
      }),
    }
    const rPending1 = await runMainControlAgent({
      projectPath: "/proj/mc-3",
      wikiPath: "/proj/mc-3/wiki",
      goal: "写第1章",
      llmConfig: LLM,
      signal: ac1.signal,
      deps: { runner: approvalRunner as never },
    })
    expect(rPending1.steps.filter((s) => s.status === "approval_required")).toHaveLength(1)
    ac1.abort()
    // 再次拒绝走 cleanup 已释放守卫（resourcesReleased=true）
    rPending1.rejectToolCall?.("call-approve-1")

    // 4. hasPendingApproval + AbortSignal -> rejectToolCall triggers cleanup removing abortListener
    const ac2 = new AbortController()
    const rPending2 = await runMainControlAgent({
      projectPath: "/proj/mc-4",
      wikiPath: "/proj/mc-4/wiki",
      goal: "写第2章",
      llmConfig: LLM,
      signal: ac2.signal,
      deps: { runner: approvalRunner as never },
    })
    rPending2.rejectToolCall?.("call-approve-1")
    expect(rPending2.steps[0]?.status).toBe("cancelled")
  })
})

describe("deep-chapter-review.ts Wave 2 ratchet", () => {
  it("assertNeverSixDimOutcome throws descriptive error", () => {
    expect(() => assertNeverSixDimOutcome("invalid" as never)).toThrow("Unhandled SixDimOutcome kind")
  })

  it("covers learned_training error downgrade, soft world-axiom finding, axiom pack throw, 6-dim failure/partial/all-failed, reviewChapter throw aborting 6-dim, continuity shortcut log, and telemetry catch", async () => {
    // 1. learned_training (severity=error, dimensionId=undefined) + world-axiom soft warning + factCheck warning + continuity shortcut + telemetry reject
    mocks.buildWorldBlueprintAxiomPack.mockReturnValueOnce({
      id: "axiom-test",
      rules: [
        {
          id: "world-axiom:soft-1",
          gate: "consistency",
          layer: "consistency",
          run: () => [{ severity: "warning", message: "软约束提示" }],
        },
      ],
    })
    mocks.loadAcceptedTrainingRulePackFromProposals.mockResolvedValueOnce({
      id: "learned-test",
      rules: [
        {
          id: "learned:err-1",
          gate: "quality",
          layer: "learned_training",
          run: () => [{ severity: "error", message: "学习规则提示" }],
        },
      ],
    })
    mocks.runFactCheckMechanicalPreflight.mockResolvedValueOnce({
      blockingCount: 0,
      reviewResults: [{ severity: "warning", type: "fact_check", message: "时间提示", evidence: "", relatedMemory: "", suggestion: "" }],
    })
    mocks.recordAntiAiShadowTelemetry.mockRejectedValueOnce(new Error("telemetry sink down"))

    const reviewChapterMock = vi.fn(async (..._args: unknown[]) => undefined as unknown as NovelReviewResult[])
    const runSixDimPartial = vi.fn(async (): Promise<Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>> => ({
      continuity: { dimension: "continuity", status: "fail", score: 0, summary: "continuity failed", issues: [], executionFailed: true } as unknown as DimensionReviewResult,
      pacing: { dimension: "pacing", status: "pass", score: 9, summary: "pacing ok", issues: [], executionFailed: false } as unknown as DimensionReviewResult,
    }))

    const r1 = await runFullReviewWithSixDim(
      "正文内容",
      1,
      "/proj",
      {
        reviewChapter: reviewChapterMock,
        runSixDimensionReview: runSixDimPartial,
      } as unknown as DeepChapterGenerationDeps,
      undefined,
      EMPTY_CONTEXT_PACK,
      {},
    )
    expect(r1.sixDimStatus).toBe("partial_failed")
    expect(r1.sixDimCoreFailed).toBe(true)
    const injectedWorld = (reviewChapterMock.mock.calls[0]?.[3] as { injectedWorldConstraintResults?: NovelReviewResult[] } | undefined)?.injectedWorldConstraintResults ?? []
    expect(injectedWorld.some((item) => item.evidence === "learned:err-1" && item.severity === "warning" && item.type === "quality")).toBe(true)
    expect(injectedWorld.some((item) => item.evidence === "world-axiom:soft-1" && item.suggestion.includes("软约束"))).toBe(true)

    // 2. all 6-dim entries failed (consistency core failed) + buildWorldBlueprintAxiomPack throws (fail-closed) + continuity shortcut log (L374)
    mocks.buildWorldBlueprintAxiomPack.mockImplementationOnce(() => {
      throw new Error("blueprint axiom boom")
    })
    const runSixDimAllFail = vi.fn(async (): Promise<Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>> => ({
      consistency: { dimension: "consistency", status: "fail", score: 0, summary: "consistency failed", issues: [], executionFailed: true } as unknown as DimensionReviewResult,
      continuity: { dimension: "continuity", status: "pass", score: 9, summary: "short-circuited", issues: [], executionFailed: true } as unknown as DimensionReviewResult,
    }))
    const r2 = await runFullReviewWithSixDim(
      "正文内容",
      2,
      "/proj",
      {
        reviewChapter: vi.fn(async (_pp: string, _c: string, _ch: number | undefined, opts: { injectedWorldConstraintResults?: NovelReviewResult[] }) => opts.injectedWorldConstraintResults ?? []),
        runSixDimensionReview: runSixDimAllFail,
      } as unknown as DeepChapterGenerationDeps,
      undefined,
      EMPTY_CONTEXT_PACK,
      {},
    )
    expect(r2.sixDimStatus).toBe("failed")
    expect(r2.sixDimCoreFailed).toBe(true)
    expect(r2.reviewResults.some((item) => item.relatedMemory === ".novel/world-blueprint.json")).toBe(true)

    // 3. runSixDim rejects (non-blocking failure outcome)
    const r3 = await runFullReviewWithSixDim(
      "正文内容",
      3,
      "/proj",
      {
        reviewChapter: vi.fn(async () => []),
        runSixDimensionReview: vi.fn(async () => {
          throw new Error("six-dim timeout")
        }),
      } as unknown as DeepChapterGenerationDeps,
      undefined,
      EMPTY_CONTEXT_PACK,
      {},
    )
    expect(r3.sixDimStatus).toBe("failed")
    expect(r3.reviewResults.some((item) => item.message.includes("six-dim timeout"))).toBe(true)

    // 4. reviewChapter throws while runSixDim is active -> cascade-cancel
    let receivedSignal: AbortSignal | undefined
    await expect(
      runFullReviewWithSixDim(
        "正文内容",
        4,
        "/proj",
        {
          reviewChapter: vi.fn(async () => {
            throw new Error("review boom")
          }),
          runSixDimensionReview: vi.fn(async (input: { signal?: AbortSignal }) => {
            receivedSignal = input.signal
            return {}
          }),
        } as unknown as DeepChapterGenerationDeps,
        undefined,
        EMPTY_CONTEXT_PACK,
        {},
      ),
    ).rejects.toThrow("review boom")
    expect(receivedSignal?.aborted).toBe(true)
  })
})

describe("closure-projection.ts Wave 2 ratchet", () => {
  it("handles unknown visibility state, narrativeUnreadable suppression, and ENOENT vs corrupt load errors", async () => {
    const proj1 = projectClosureState({
      narrativeState: {
        version: "1.0",
        declarations: [
          {
            declarationId: "d1",
            entityId: "lin",
            property: "secret",
            description: "秘密",
            modality: "fact",
            validFrom: "",
          },
        ],
        visibilities: [
          {
            declarationId: "d1",
            characterId: "c1",
            state: "rumored" as unknown as "known",
            validFrom: "T1",
          },
        ],
        events: [],
      } as never,
      timelineEntries: [],
      unreadableSourceFiles: new Set([CLOSURE_SOURCE_NARRATIVE]),
    })
    expect(proj1.infoGaps[0]?.knownCount).toBe(0)
    expect(proj1.infoGaps[0]?.unknownCount).toBe(0)

    const proj2 = projectClosureState({
      narrativeState: null,
      timelineEntries: null,
      unreadableSourceFiles: new Set([CLOSURE_SOURCE_NARRATIVE]),
      unreadableSources: ["narrative unreadable"],
    })
    expect(proj2.missingSources.every((s) => !s.includes(CLOSURE_SOURCE_NARRATIVE))).toBe(true)

    // ENOENT on both narrative-state and timeline
    mocks.loadNarrativeState.mockRejectedValueOnce(new Error("ENOENT: no such file"))
    mocks.loadTimeline.mockRejectedValueOnce(new Error("ENOENT: no such file"))
    const resMissing = await loadClosureProjection("/proj")
    expect(resMissing.unreadableSources).toEqual([])

    // Corrupt narrative-state (non-ENOENT)
    mocks.loadNarrativeState.mockRejectedValueOnce(new Error("Unexpected token in JSON"))
    mocks.loadTimeline.mockResolvedValueOnce({ entries: [] })
    const resCorrupt = await loadClosureProjection("/proj")
    expect(resCorrupt.unreadableSources).toHaveLength(1)
    expect(resCorrupt.unreadableSources?.[0]).toContain("Unexpected token in JSON")
  })
})

describe("novel-skill-hooks.ts Wave 2 ratchet", () => {
  it("deduplicates duplicate extraHooks by id and covers createDeAiDualPassHook empty projectPath + override branches", async () => {
    const runs: string[] = []
    const dup1: NovelSkillHook = {
      id: "custom.dup",
      title: "First",
      stages: ["pre_six_dim_review"],
      track: "B",
      enabled: true,
      run: () => {
        runs.push("first")
      },
    }
    const dup2: NovelSkillHook = {
      id: "custom.dup",
      title: "Second",
      stages: ["pre_six_dim_review"],
      track: "B",
      enabled: true,
      run: () => {
        runs.push("second")
      },
    }
    await runNovelSkillHooks("pre_six_dim_review", {
      projectPath: "",
      extraHooks: [dup1, dup2],
    })
    expect(runs).toEqual(["second"])

    const hook = createDeAiDualPassHook({ text: "夜色渐浓，他推开木门走了进去。" })
    // 1. projectPath 为空跳过 loadEffectiveTieredDeAiTable
    await runNovelSkillHooks("pre_six_dim_review", { projectPath: "", extraHooks: [hook] })
    expect(mocks.loadEffectiveTieredDeAiTable).not.toHaveBeenCalled()

    // 2. customEntries 非空
    mocks.loadEffectiveTieredDeAiTable.mockResolvedValueOnce({
      table: [],
      overrides: {
        version: 1,
        customEntries: [{ term: "自定义词", tier: "tier1", category: "custom" }],
        disabledTerms: [],
        tierOverrides: {},
      },
    })
    await runNovelSkillHooks("pre_six_dim_review", { projectPath: "/proj", extraHooks: [hook] })

    // 3. disabledTerms 非空
    mocks.loadEffectiveTieredDeAiTable.mockResolvedValueOnce({
      table: [],
      overrides: {
        version: 1,
        customEntries: [],
        disabledTerms: ["某个词"],
        tierOverrides: {},
      },
    })
    await runNovelSkillHooks("pre_six_dim_review", { projectPath: "/proj", extraHooks: [hook] })

    // 4. tierOverrides 非空
    mocks.loadEffectiveTieredDeAiTable.mockResolvedValueOnce({
      table: [],
      overrides: {
        version: 1,
        customEntries: [],
        disabledTerms: [],
        tierOverrides: { "另一个词": "tier2" },
      },
    })
    await runNovelSkillHooks("pre_six_dim_review", { projectPath: "/proj", extraHooks: [hook] })

    // 5. 全空（hasOverride = false）
    mocks.loadEffectiveTieredDeAiTable.mockResolvedValueOnce({
      table: [],
      overrides: {
        version: 1,
        customEntries: [],
        disabledTerms: [],
        tierOverrides: {},
      },
    })
    await runNovelSkillHooks("pre_six_dim_review", { projectPath: "/proj", extraHooks: [hook] })
    expect(mocks.loadEffectiveTieredDeAiTable).toHaveBeenCalledTimes(4)
  })
})

describe("story-compass.ts Wave 2 ratchet", () => {
  it("retainStoryCompassOpenThreads handles cap<=0 and deduped<=cap; evaluateCompletionChecklist covers >5 threads and userExpectationMet=false", () => {
    expect(retainStoryCompassOpenThreads(["a", "b"], 0)).toEqual([])
    expect(retainStoryCompassOpenThreads(["a", " ", "a", "b"], 5)).toEqual(["a", "b"])

    const checklist = evaluateCompletionChecklist({
      completedChapters: 10,
      scaleRange: { min: 10, max: 20 },
      endingAnswered: true,
      openThreads: ["t1", "t2", "t3", "t4", "t5", "t6"],
      activeForeshadowCount: 0,
      characterFatesClear: true,
      userExpectationMet: false,
    })
    expect(checklist.items.find((i) => i.id === "threads_closed")?.detail).toContain("…")
    expect(checklist.items.find((i) => i.id === "user_expectation")?.passed).toBe(false)
  })

  it("collectCompletionChecklistInput covers default listSnapshots dynamic import, null stores, and ENOENT catches", async () => {
    mocks.listSnapshots.mockResolvedValueOnce([1, 2, -1])
    mocks.loadForeshadowingTracker.mockResolvedValueOnce(null)
    mocks.loadSubplotBoard.mockResolvedValueOnce(null)

    const r1 = await collectCompletionChecklistInput("/proj", 2)
    expect(r1.completedChapters).toBe(2)
    expect(r1.activeForeshadowCount).toBe(0)
    expect(r1.openThreads).toEqual([])
    expect(r1.loadErrors).toBeUndefined()

    mocks.listSnapshots.mockResolvedValueOnce([])
    mocks.loadForeshadowingTracker.mockRejectedValueOnce(new Error("ENOENT: missing foreshadow"))
    mocks.loadSubplotBoard.mockRejectedValueOnce(new Error("ENOENT: missing subplot"))
    const r2 = await collectCompletionChecklistInput("/proj", 2)
    expect(r2.loadErrors).toBeUndefined()

    // 触发 compassStore.isMissingError 判定回调
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: missing story-compass.json"))
    const emptyCompass = await loadStoryCompass("/proj")
    expect(emptyCompass.openThreads).toEqual([])
  })
})

describe("director-auto-advance.ts Wave 2 ratchet", () => {
  it("loadStageArtifacts covers non-missing error, blank file, non-object root, and non-object stages; persistStageArtifacts covers undefined role and upsert failure", async () => {
    mocks.readFile.mockRejectedValueOnce(new Error("EACCES: denied"))
    await expect(loadStageArtifacts("/proj")).rejects.toThrow("EACCES")

    mocks.readFile.mockResolvedValueOnce("   \n ")
    await expect(loadStageArtifacts("/proj")).resolves.toEqual({})

    mocks.readFile.mockResolvedValueOnce("[1,2,3]")
    await expect(loadStageArtifacts("/proj")).rejects.toThrow("根节点必须为对象")

    mocks.readFile.mockResolvedValueOnce('{"stages": []}')
    await expect(loadStageArtifacts("/proj")).rejects.toThrow("stages 字段必须为对象")

    mocks.upsertCanonEntities.mockRejectedValueOnce(new Error("canon db locked"))
    await expect(
      persistStageArtifacts("/proj", "character", {
        characters: [{ name: "林澈", role: "", desire: "真相", flaw: "偏执" }],
      }),
    ).resolves.toBeUndefined()
  })

  it("advanceDirectorAutomatically covers chapters prose >= MIN_FIRST_CHAPTER_CHARS, loadBlueprintForGate catch, and error recovery persist failure", async () => {
    const chaptersState = {
      ...createDirectorPipeline(),
      currentPhase: "chapters" as const,
      phases: {
        idea: "done" as const,
        world: "done" as const,
        character: "done" as const,
        outline: "done" as const,
        chapters: "running" as const,
      },
    }
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: no artifacts"))
    mocks.loadWorldBlueprint.mockRejectedValueOnce(new Error("blueprint load fail"))

    const longProse = "星港的警报在零点准时响起，林澈扣紧头盔面罩走向气闸室。".repeat(30)
    mockStreamResponses([longProse])
    const okRes = await advanceDirectorAutomatically(
      "/proj",
      chaptersState,
      { title: "星海", genre: "科幻", coreConflict: "生存" },
      {
        llmConfig: LLM,
        complete: async () =>
          JSON.stringify({
            firstChapter: {
              title: "第一章 零点警报",
              pov: "林澈",
              goal: "逃离星港",
              hook: "神秘信号",
              beats: ["警报响起", "强行起飞"],
            },
          }),
        writeFirstChapterDraft: async (_pp, title, body) => ({ id: "draft-1", chapterName: title, chars: body.length }),
        collectSnapshot: async (_pp, idea) => ({
          idea,
          worldComplete: true,
          protagonistNamed: true,
          antagonistNamed: true,
          frameworkChosen: true,
          volumesPlanned: true,
          firstChapterReady: true,
        }),
      },
    )
    expect(okRes.drafts).toHaveLength(1)

    // 失败恢复路径下 persistDirectorState 亦失败（覆盖 L528 .catch）
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    mocks.saveDirectorPersisted.mockRejectedValueOnce(new Error("disk full on persist"))
    const failRes = await advanceDirectorAutomatically(
      "/proj",
      createDirectorPipeline(),
      { title: "星海", genre: "科幻", coreConflict: "生存" },
      {
        llmConfig: LLM,
        complete: async () => {
          throw new Error("llm stage failed")
        },
      },
    )
    expect(failRes.advanced).toBe(false)
    expect(failRes.error).toContain("llm stage failed")
  })
})

describe("autonomous-incubator.ts Wave 2 ratchet", () => {
  it("covers fenced JSON extraction, validation error without layer and empty findings, missing layers fallback, signal abort in multi-agent outline, and director phase mismatch break", async () => {
    // 1. validation error without layer (f.layer ?? f.message)
    mockStreamResponses([
      "# 灵魂文档\n核心主旨",
      `\`\`\`json\n${JSON.stringify(validWorldPayload())}\n\`\`\``,
    ])
    mocks.validateWorldBlueprint.mockReturnValueOnce({
      verdict: "incomplete",
      findings: [{ severity: "error", message: "自定义无层错误" }],
    })
    await expect(
      runAutonomousNovelIncubator({
        projectPath: "/proj/inc-1",
        idea: "修仙宗门风云",
        llmConfig: LLM,
      }),
    ).rejects.toThrow("自定义无层错误")

    // 2. validation incomplete with empty findings (missing || "缺少必填层")
    mockStreamResponses([
      "# 灵魂文档\n核心主旨",
      JSON.stringify(validWorldPayload()),
    ])
    mocks.validateWorldBlueprint.mockReturnValueOnce({
      verdict: "incomplete",
      findings: [],
    })
    await expect(
      runAutonomousNovelIncubator({
        projectPath: "/proj/inc-2",
        idea: "修仙宗门风云",
        llmConfig: LLM,
      }),
    ).rejects.toThrow("缺少必填层")

    // 3. multi-agent outline fails while signal is already aborted -> isAbortOrCancelError(signal.aborted)
    const ac = new AbortController()
    mockStreamResponses([
      "# 灵魂文档",
      JSON.stringify({ worldType: "玄幻", layers: {} }),
      JSON.stringify(validCharactersPayload()),
    ])
    mocks.validateWorldBlueprint.mockReturnValueOnce({ verdict: "complete", findings: [] })
    mocks.generateOutlineFileMultiAgent.mockImplementationOnce(async () => {
      ac.abort()
      throw new Error("generic error after abort")
    })
    await expect(
      runAutonomousNovelIncubator({
        projectPath: "/proj/inc-3",
        idea: "修仙宗门风云",
        llmConfig: LLM,
        signal: ac.signal,
        novelConfig: { enableMultiAgentOutline: true } as never,
      }),
    ).rejects.toThrow("generic error after abort")

    // 4. full success with missing axioms/background (layers ?? []) + advanceDirectorPhase jumping past expectedPhase (L801 break)
    mockStreamResponses([
      "# 灵魂文档",
      `\`\`\`json\n${JSON.stringify({ worldType: "玄幻", layers: { conflicts: ["大冲突"] } })}\n\`\`\``,
      JSON.stringify(validCharactersPayload()),
      "### 第1章 初入宗门\n主角入门。",
      JSON.stringify(validFrameworkPayload()),
    ])
    mocks.validateWorldBlueprint.mockReturnValue({ verdict: "complete", findings: [] } as { verdict: "complete"; findings: never[] })
    mocks.advanceDirectorPhase.mockImplementationOnce((state: ReturnType<typeof createDirectorPipeline>) => ({
      advanced: true,
      completed: false,
      state: { ...state, currentPhase: "character" as const },
    }))

    const fullRes = await runAutonomousNovelIncubator({
      projectPath: "/proj/inc-4",
      idea: "修仙宗门风云",
      targetChapters: 0,
      llmConfig: LLM,
    })
    expect(fullRes.worldBlueprint).toBeDefined()
    expect((fullRes.worldBlueprint as WorldBlueprint).worldType).toBe("玄幻")
  })
})
