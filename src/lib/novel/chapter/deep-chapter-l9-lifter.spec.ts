// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_NOVEL_CONFIG,
  clampL9MaxLiftRounds,
  clampL9TargetOverall,
} from "@/lib/novel-config-defaults"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type { L9JudgeScoreSample } from "../governance/l9-pairwise-calibrator"
import { estimateJudgeCalibrationOffsets } from "../governance/l9-pairwise-calibrator"
import { SlopHistoryTracker } from "../kernel/plateau-stop"
import { createDefaultTrackBMultiObjectivePolicy } from "../kernel/track-b-multi-objective"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import { ChapterBudgetTracker } from "./chapter-budget-guard"
import { buildDecisionGates } from "./deep-chapter-decision-gates"
import {
  buildL9DebtTargetedDirective,
  computeSixDimL9Snapshot,
  detectL9StructuralSignals,
  detectSameFamilySelfJudging,
  evaluateL9CandidateAcceptance,
} from "./deep-chapter-l9-lifter-helpers"
import { runTrackL9AutoLifter } from "./deep-chapter-l9-lifter"
import { createParetoRepairTracker, recordParetoCandidate } from "./deep-chapter-pareto-selector"
import type { ReviewRepairRuntimeState, ReviewRepairSharedContext } from "./deep-chapter-review-repair-helpers"
import { runFullReviewWithSixDim } from "./deep-chapter-review"

vi.mock("./deep-chapter-review", () => ({
  runFullReviewWithSixDim: vi.fn(),
}))

const mockRunFullReviewWithSixDim = vi.mocked(runFullReviewWithSixDim)

function makeDimResults(scores: Record<SixReviewDimensionKey, number>): Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> {
  const out: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {}
  for (const [key, score] of Object.entries(scores) as Array<[SixReviewDimensionKey, number]>) {
    out[key] = {
      dimensionKey: key,
      score,
      status: score >= 8 ? "pass" : "medium",
      summary: `${key}=${score}`,
      thinking: "",
      issues: score < 9 ? [{
        severity: "info",
        type: `dim_${key}`,
        message: `${key} 仍有提升空间`,
        evidence: "测试片段",
        relatedMemory: "",
        suggestion: `优化 ${key}`,
        dimensionKey: key,
      }] : [],
    }
  }
  return out
}

const BASE_LLM_CONFIG: LlmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "judge-harsh",
  ollamaUrl: "",
  customEndpoint: "https://api.example.com/v1",
  maxContextSize: 120000,
}

function makeHarness(overrides?: {
  novelConfig?: Partial<NovelConfig>
  initialContent?: string
  initialDims?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  streamOutputs?: string[]
  l9AutoLift?: boolean
  l9TargetOverall?: number
  l9MaxLiftRounds?: number
  l9JudgeCalibrationOffsets?: ReturnType<typeof estimateJudgeCalibrationOffsets>
  withParetoBaseline?: boolean
  literaryWarning?: boolean
  budgetTracker?: ChapterBudgetTracker
}) {
  const outputs = [...(overrides?.streamOutputs ?? [])]
  let callIndex = 0
  const promptsSent: string[] = []
  const thinkingEvents: string[] = []
  const checkpoints: unknown[] = []

  const streamChat = vi.fn(async (_cfg, messages, callbacks) => {
    promptsSent.push(messages.map((m: { content: string }) => m.content).join("\n"))
    const next = outputs[callIndex] ?? ""
    callIndex += 1
    if (next) callbacks.onToken(next)
    callbacks.onDone()
  })

  const novelConfig: NovelConfig = {
    ...DEFAULT_NOVEL_CONFIG,
    deepChapterReview: true,
    literaryPolishAfterGate: false,
    l9AutoLiftEnabled: true,
    l9TargetOverall: 9.0,
    l9MaxLiftRounds: 3,
    ...overrides?.novelConfig,
  }

  const initialContent =
    overrides?.initialContent
    ?? "林渊推开铁门，走廊尽头的灯光忽明忽暗。沈清将旧钥匙按在桌角，低声道：名单还在第三间档案室里。"

  const reviewResults = overrides?.literaryWarning
    ? [{
        severity: "warning" as const,
        type: "dim_thrill",
        message: "爽感反转节奏偏慢",
        evidence: "正文片段",
        relatedMemory: "",
        suggestion: "压缩铺垫并提前冲突",
      }]
    : []
  const decisionGates = buildDecisionGates(reviewResults, 0, undefined, undefined, true, {
    status: "complete",
    coreFailed: false,
  })

  const paretoTracker = createParetoRepairTracker()
  if (overrides?.withParetoBaseline) {
    recordParetoCandidate(paretoTracker, {
      id: "draft-0",
      label: "初稿",
      round: 0,
      content: initialContent,
      revised: false,
      reviewResults,
      decisionGates,
      dimensionResults: overrides?.initialDims,
      semanticallyReviewedContent: initialContent,
      blockingCount: 0,
      warningCount: 0,
      slopPenalty: 0,
    })
  }

  const state: ReviewRepairRuntimeState = {
    reviewResults,
    decisionGates,
    retryCount: 0,
    manualReviewRequired: false,
    reviewParseFailedFlag: false,
    semanticallyReviewedContent: initialContent,
    latestDimensionResults: overrides?.initialDims,
    currentContent: initialContent,
    revised: false,
    lastRepairScope: undefined,
    latestStyleDrift: undefined,
    blockingIssues: [],
    prevCandidate: null,
    slopHistory: new SlopHistoryTracker(),
    paretoTracker,
    l9LiftReport: undefined,
  }

  const ctx: ReviewRepairSharedContext = {
    params: {
      generation: {
        input: {
          projectPath: "/tmp/proj-l9",
          userRequest: "写第12章",
          chapterNumber: 12,
          llmConfig: BASE_LLM_CONFIG,
          novelConfig,
          ...(overrides?.l9AutoLift !== undefined ? { l9AutoLift: overrides.l9AutoLift } : {}),
          ...(overrides?.l9TargetOverall !== undefined ? { l9TargetOverall: overrides.l9TargetOverall } : {}),
          ...(overrides?.l9MaxLiftRounds !== undefined ? { l9MaxLiftRounds: overrides.l9MaxLiftRounds } : {}),
          ...(overrides?.l9JudgeCalibrationOffsets ? { l9JudgeCalibrationOffsets: overrides.l9JudgeCalibrationOffsets } : {}),
        },
        novelConfig,
        writingConfig: BASE_LLM_CONFIG,
        contextPack: {
          projectPath: "/tmp/proj-l9",
          chapterNumber: 12,
          activeEntities: [],
          recentSummaries: [],
          relevantKnowledge: [],
          canonRules: [],
          foreshadowing: [],
        } as never,
        draftContent: initialContent,
      },
      prompts: {
        outlinePrompt: "第12章大纲：潜入档案室夺回名单。",
        contextPrompt: "前文摘要：林渊与沈清约定夜探。",
        taskBrief: "写出紧迫感与反转钩子。",
        lengthSpec: { minChars: 100, targetChars: 3000, draftMaxChars: 6000, maxOutputTokens: 2048 },
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(),
          contextPackToPrompt: vi.fn(),
          reviewChapter: vi.fn(),
          streamChat,
        },
        notePartial: vi.fn(),
        ...(overrides?.budgetTracker ? { budgetTracker: overrides.budgetTracker } : {}),
      },
      callbacks: {
        onThinking: (msg) => thinkingEvents.push(msg),
        onCheckpoint: (cp) => { checkpoints.push(cp) },
      },
    },
    effectiveGenre: "suspense",
    polishConfig: BASE_LLM_CONFIG,
    writingTaskExtra: "",
    chapterLiteraryContract: undefined,
    initialStateDeltaResults: [],
    getRevisionOverride: async () => undefined,
    getVoiceprintBaseline: async () => ({
      samples: [],
      profile: null,
      source: "empty",
      warning: undefined,
    } as never),
  }

  return { ctx, state, streamChat, promptsSent, thinkingEvents, checkpoints }
}

describe("deep-chapter-l9-lifter", () => {
  beforeEach(() => {
    mockRunFullReviewWithSixDim.mockReset()
  })

  it("computeSixDimL9Snapshot 支持评委系统性标尺偏置校准与 P0 地板约束", () => {
    const samples: L9JudgeScoreSample[] = [
      {
        chapterId: "ch01",
        judgeModel: "judge-harsh",
        sampleIndex: 1,
        scores: { consistency: 8.6, continuity: 8.6, character: 8.4, pacing: 8.2, thrill: 8.1, pull: 8.3 },
      },
      {
        chapterId: "ch01",
        judgeModel: "judge-ref",
        sampleIndex: 1,
        scores: { consistency: 9.2, continuity: 9.2, character: 9.0, pacing: 8.8, thrill: 8.7, pull: 8.9 },
      },
    ]
    const offsets = estimateJudgeCalibrationOffsets(samples, {
      ch01: { consistency: 9.2, continuity: 9.2, character: 9.0, pacing: 8.8, thrill: 8.7, pull: 8.9 },
    })
    const rawDims = makeDimResults({
      consistency: 8.7,
      continuity: 8.7,
      character: 8.5,
      pacing: 8.5,
      thrill: 8.4,
      pull: 8.5,
    })

    const uncalibrated = computeSixDimL9Snapshot(rawDims, 9.0)
    expect(uncalibrated.rawOverall).toBe(8.55)
    expect(uncalibrated.targetMet).toBe(false)
    expect(uncalibrated.debts[0]?.dimension).toBe("thrill")

    const calibrated = computeSixDimL9Snapshot(rawDims, 9.0, {
      judgeModel: "judge-harsh",
      judgeOffsets: offsets,
    })
    expect(calibrated.judgeCalibrationApplied).toBe(true)
    expect(calibrated.calibratedOverall).toBeGreaterThanOrEqual(9.1)
    expect(calibrated.targetMet).toBe(true)

    const p0FloorBroken = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 7.4, continuity: 9.5, character: 9.5, pacing: 9.5, thrill: 9.5, pull: 9.5 }),
      9.0,
    )
    expect(p0FloorBroken.consistencyFloorMet).toBe(false)
    expect(p0FloorBroken.targetMet).toBe(false)
  })

  it("detectL9StructuralSignals + buildL9DebtTargetedDirective 产出结构手术与债务定向指令", () => {
    const noisyText = [
      "“上！”",
      "“冲啊！”",
      "“别放走他们！”",
      "林渊沿着石阶缓步下楼，火光映在墙面。",
      "林渊沿着石阶继续走，远处传来风声。",
      "林渊沿着石阶拐过弯，地面潮湿发滑。",
      "脚步声在石壁间回荡。",
      "门锁发出轻响。",
      "空气里弥漫着铁锈味。",
      "窗外雨点砸在瓦片上。",
      "桌上的油灯微微摇晃。",
      "墙角的蛛网沾满灰尘。",
      "地上散落着几张旧纸。",
      "远处钟楼敲响了三下。",
    ].join("\n")

    const signals = detectL9StructuralSignals(noisyText, ["沈清"])
    expect(signals.flags.some((f) => f.startsWith("chorus_sing:"))).toBe(true)
    expect(signals.flags.some((f) => f.startsWith("silent_stretch:"))).toBe(true)
    expect(signals.flags.some((f) => f.startsWith("repeated_opening:"))).toBe(true)

    const snap = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 8.8, continuity: 8.9, character: 8.2, pacing: 8.0, thrill: 7.8, pull: 8.1 }),
      9.0,
    )
    const directive = buildL9DebtTargetedDirective({
      snapshot: snap,
      targetOverall: 9.0,
      round: 2,
      maxRounds: 3,
      dimensionResults: makeDimResults({ consistency: 8.8, continuity: 8.9, character: 8.2, pacing: 8.0, thrill: 7.8, pull: 8.1 }),
      policy: createDefaultTrackBMultiObjectivePolicy(),
      structuralDiagnosis: signals,
      useStructureSurgery: true,
    })
    expect(directive).toContain("Track L9 自动抬分指令")
    expect(directive).toContain("平台期结构手术模式")
    expect(directive).toContain("追读力 pull")
    expect(directive).toContain("Track B 多目标护栏")
  })

  it("evaluateL9CandidateAcceptance 死守 P0/P1 不可覆盖、FIX-1 禁剧透、受保护维退化与专名守恒", () => {
    const policy = createDefaultTrackBMultiObjectivePolicy()
    const beforeSnap = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 8.8, continuity: 8.7, character: 8.8, pacing: 8.2, thrill: 8.0, pull: 8.5 }),
      9.0,
    )
    const highAfterSnap = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 9.5, continuity: 9.5, character: 9.5, pacing: 9.5, thrill: 9.6, pull: 9.5 }),
      9.0,
    )

    // 1. P0/P1 阻断绝不能被 9.5+ 高分覆盖
    const p0Blocked = evaluateL9CandidateAcceptance({
      beforeText: "林渊与沈清进入密室。",
      afterText: "林渊与沈清进入密室并反客为主。",
      beforeSnapshot: beforeSnap,
      afterSnapshot: highAfterSnap,
      beforeSlop: 0,
      afterSlop: 0,
      policy,
      knownProperNouns: ["林渊", "沈清"],
      blockingCount: 1,
      reviewParseFailed: false,
      prePolishSemanticallyReviewed: true,
      postPolishSemanticCompleted: true,
      requireMonotonicGain: true,
    })
    expect(p0Blocked.accept).toBe(false)
    expect(p0Blocked.reason).toContain("P0/P1")

    // 2. FIX-1 剧透词强制拦截
    const fix1 = evaluateL9CandidateAcceptance({
      beforeText: "林渊看向门牌。",
      afterText: "林渊终于明白这就是最终存活者的Offer。",
      beforeSnapshot: beforeSnap,
      afterSnapshot: highAfterSnap,
      beforeSlop: 0,
      afterSlop: 0,
      policy,
      knownProperNouns: ["林渊"],
      blockingCount: 0,
      reviewParseFailed: false,
      prePolishSemanticallyReviewed: true,
      postPolishSemanticCompleted: true,
      requireMonotonicGain: true,
    })
    expect(fix1.accept).toBe(false)
    expect(fix1.fix1Violation).toBe(true)

    // 3. 受保护维度 character 退化 -0.8 强制拒绝
    const protectRegressSnap = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 8.9, continuity: 8.8, character: 8.0, pacing: 9.3, thrill: 9.5, pull: 9.1 }),
      9.0,
    )
    const protectRegress = evaluateL9CandidateAcceptance({
      beforeText: "林渊与沈清进入密室。",
      afterText: "林渊与沈清进入密室，脚步飞快。",
      beforeSnapshot: beforeSnap,
      afterSnapshot: protectRegressSnap,
      beforeSlop: 0,
      afterSlop: 0,
      policy,
      knownProperNouns: ["林渊", "沈清"],
      blockingCount: 0,
      reviewParseFailed: false,
      prePolishSemanticallyReviewed: true,
      postPolishSemanticCompleted: true,
      requireMonotonicGain: true,
    })
    expect(protectRegress.accept).toBe(false)
    expect(protectRegress.reason).toContain("character")

    // 4. 单调增益且无违例 → 接受
    const accepted = evaluateL9CandidateAcceptance({
      beforeText: "林渊与沈清进入密室。",
      afterText: "林渊与沈清推开密室暗门，冷风里藏着另一串脚步声。",
      beforeSnapshot: beforeSnap,
      afterSnapshot: highAfterSnap,
      beforeSlop: 0,
      afterSlop: 0,
      policy,
      knownProperNouns: ["林渊", "沈清"],
      blockingCount: 0,
      reviewParseFailed: false,
      prePolishSemanticallyReviewed: true,
      postPolishSemanticCompleted: true,
      requireMonotonicGain: true,
    })
    expect(accepted.accept).toBe(true)
  })

  it("runTrackL9AutoLifter 多轮收敛达标后提前停止并产出完整报告与检查点", async () => {
    const { ctx, state, streamChat, checkpoints } = makeHarness({
      initialDims: makeDimResults({ consistency: 8.7, continuity: 8.6, character: 8.5, pacing: 8.0, thrill: 7.9, pull: 8.2 }),
      streamOutputs: [
        "林渊反手锁死铁门，沈清把钥匙卡进齿轮缝隙，脚步声正顺着楼梯逼近。",
        "林渊反手锁死铁门，沈清把旧钥匙卡死在齿轮缝隙里。档案室最深处的柜门自行弹开半寸，露出一张写着林渊名字的封条。",
      ],
      withParetoBaseline: true,
    })

    mockRunFullReviewWithSixDim
      .mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 8.9, continuity: 8.8, character: 8.7, pacing: 8.6, thrill: 8.6, pull: 8.7 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })
      .mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 9.2, continuity: 9.1, character: 9.1, pacing: 9.2, thrill: 9.3, pull: 9.2 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })

    const report = await runTrackL9AutoLifter(ctx, state, ["林渊", "沈清"], ["林渊", "沈清"])
    expect(report).toBeDefined()
    expect(report!.targetMet).toBe(true)
    expect(report!.stoppedReason).toBe("target_met")
    expect(report!.roundsExecuted).toBe(2)
    expect(report!.acceptedRounds).toBe(2)
    expect(report!.rolledBackRounds).toBe(0)
    expect(report!.bestRound).toBe(2)
    expect(report!.calibratedFinalOverall).toBeGreaterThanOrEqual(9.1)
    expect(report!.productHardGate).toBe(false)
    expect(streamChat).toHaveBeenCalledTimes(2)
    expect(checkpoints).toHaveLength(2)
    expect(state.revised).toBe(true)
    expect(state.currentContent).toContain("封条")
    expect(state.l9LiftReport).toEqual(report)
    expect(report!.rounds.map((r) => r.accepted)).toEqual([true, true])
  })

  it("runTrackL9AutoLifter 初始已达标时零 LLM 调用直接短路", async () => {
    const { ctx, state, streamChat } = makeHarness({
      initialDims: makeDimResults({ consistency: 9.2, continuity: 9.1, character: 9.0, pacing: 9.1, thrill: 9.0, pull: 9.2 }),
    })
    const report = await runTrackL9AutoLifter(ctx, state, ["林渊", "沈清"])
    expect(report?.targetMet).toBe(true)
    expect(report?.stoppedReason).toBe("target_met")
    expect(report?.roundsExecuted).toBe(0)
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("runTrackL9AutoLifter 某轮引入 P0/P1 阻断时原子回滚并保留最优绿稿", async () => {
    const { ctx, state } = makeHarness({
      initialDims: makeDimResults({ consistency: 8.6, continuity: 8.6, character: 8.5, pacing: 8.1, thrill: 8.0, pull: 8.2 }),
      l9MaxLiftRounds: 2,
      streamOutputs: [
        "林渊反手锁死铁门，沈清抽出铁签撬开锁芯，却意外写错时间线。",
        "林渊反手锁死铁门，沈清在门后听见警哨骤响，两人从通风井反抄档案室后门，夺出泛黄封条。",
      ],
    })

    mockRunFullReviewWithSixDim
      .mockResolvedValueOnce({
        reviewResults: [{
          severity: "error",
          type: "consistency_fact",
          message: "时间线矛盾：门锁已毁却再次上锁",
          evidence: "第2段门锁描写",
          relatedMemory: "",
          suggestion: "保持门锁状态前后一致",
        }],
        dimensionResults: makeDimResults({ consistency: 9.5, continuity: 9.5, character: 9.5, pacing: 9.6, thrill: 9.7, pull: 9.6 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })
      .mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 9.1, continuity: 9.0, character: 9.0, pacing: 9.1, thrill: 9.2, pull: 9.1 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })

    const report = await runTrackL9AutoLifter(ctx, state, ["林渊", "沈清"])
    expect(report?.roundsExecuted).toBe(2)
    expect(report?.rolledBackRounds).toBe(1)
    expect(report?.acceptedRounds).toBe(1)
    expect(report?.rounds[0]?.accepted).toBe(false)
    expect(report?.rounds[0]?.blockingCount).toBeGreaterThan(0)
    expect(report?.rounds[1]?.accepted).toBe(true)
    expect(report?.targetMet).toBe(true)
    expect(state.currentContent).toContain("通风井")
    expect(state.currentContent).not.toContain("写错时间线")
  })

  it("runTrackL9AutoLifter 触及平台期时：有结构信号切入结构手术，无结构信号早退 plateau", async () => {
    // 无结构信号 → 连续两轮 delta < 0.15 后早退 plateau，不耗完第 3 轮
    const { ctx, state, streamChat } = makeHarness({
      initialContent: "林渊推开铁门，沈清低声提醒档案柜在左手边，走廊尽头脚步声渐近。",
      initialDims: makeDimResults({ consistency: 8.6, continuity: 8.6, character: 8.6, pacing: 8.6, thrill: 8.6, pull: 8.6 }),
      l9MaxLiftRounds: 4,
      streamOutputs: [
        "林渊推开铁门，沈清压低声音指向左手边的档案柜，脚步声愈发清晰。",
        "林渊轻推铁门，沈清示意左手边档案柜，脚步声已到拐角。",
        "不该执行到第 3 轮",
      ],
    })
    mockRunFullReviewWithSixDim
      .mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 8.65, continuity: 8.65, character: 8.65, pacing: 8.65, thrill: 8.65, pull: 8.65 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })
      .mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 8.7, continuity: 8.7, character: 8.7, pacing: 8.7, thrill: 8.7, pull: 8.7 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })

    const report = await runTrackL9AutoLifter(ctx, state, ["林渊", "沈清"], ["林渊", "沈清"])
    expect(report?.stoppedReason).toBe("plateau")
    expect(report?.roundsExecuted).toBe(2)
    expect(streamChat).toHaveBeenCalledTimes(2)

    // 有结构信号（三连轮唱）→ 平台期触发 diagnose-structure 结构手术，突破至达标
    mockRunFullReviewWithSixDim.mockReset()
    const surgeryHarness = makeHarness({
      initialContent: [
        "“上！”",
        "“冲啊！”",
        "“拦住他们！”",
        "林渊与沈清背靠铁门，听见脚步声逼近。",
      ].join("\n"),
      initialDims: makeDimResults({ consistency: 8.6, continuity: 8.6, character: 8.6, pacing: 8.6, thrill: 8.6, pull: 8.6 }),
      l9MaxLiftRounds: 4,
      streamOutputs: [
        "“上！”\n“冲啊！”\n“拦住他们！”\n林渊握紧铁栓，沈清压低呼吸。",
        "“上！”\n“冲啊！”\n“拦住他们！”\n林渊握紧铁栓，沈清摸到门后铜铃。",
        "铁门外脚步骤停，林渊反手扣死插销，沈清却盯着门缝下渗进来的红漆信封：名单上第一个划掉的名字，正是她自己。",
      ],
    })
    mockRunFullReviewWithSixDim
      .mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 8.65, continuity: 8.65, character: 8.65, pacing: 8.65, thrill: 8.65, pull: 8.65 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })
      .mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 8.7, continuity: 8.7, character: 8.7, pacing: 8.7, thrill: 8.7, pull: 8.7 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })
      .mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 9.2, continuity: 9.1, character: 9.2, pacing: 9.2, thrill: 9.3, pull: 9.3 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })

    const surgeryReport = await runTrackL9AutoLifter(
      surgeryHarness.ctx,
      surgeryHarness.state,
      ["林渊", "沈清"],
      ["林渊", "沈清"],
    )
    expect(surgeryReport?.roundsExecuted).toBe(3)
    expect(surgeryReport?.rounds[2]?.structuralAction).toBe("diagnose-structure")
    expect(surgeryHarness.promptsSent[2]).toContain("平台期结构手术模式")
    expect(surgeryReport?.targetMet).toBe(true)
    expect(surgeryReport?.stoppedReason).toBe("target_met")
  })

  it("兼容模式：仅开启 literaryPolishAfterGate（未开 l9AutoLiftEnabled）时严格保持至多 1 轮", async () => {
    const { ctx, state, streamChat } = makeHarness({
      novelConfig: { literaryPolishAfterGate: true, l9AutoLiftEnabled: false },
      literaryWarning: true,
      initialDims: makeDimResults({ consistency: 8.5, continuity: 8.5, character: 8.4, pacing: 8.0, thrill: 7.9, pull: 8.1 }),
      streamOutputs: [
        "林渊推开铁门，沈清把钥匙塞进掌心，冷风卷着档案纸扑面而来。",
        "不该进入第 2 轮",
      ],
    })
    mockRunFullReviewWithSixDim.mockResolvedValueOnce({
      reviewResults: [],
      dimensionResults: makeDimResults({ consistency: 8.6, continuity: 8.6, character: 8.5, pacing: 8.4, thrill: 8.4, pull: 8.5 }),
      semanticReviewCompleted: true,
      reviewParseFailed: false,
      sixDimStatus: "complete",
      sixDimCoreFailed: false,
    })

    const report = await runTrackL9AutoLifter(ctx, state, ["林渊", "沈清"])
    expect(report?.mode).toBe("legacy_single_pass")
    expect(report?.maxRounds).toBe(1)
    expect(report?.roundsExecuted).toBe(1)
    expect(streamChat).toHaveBeenCalledTimes(1)
  })

  it("覆盖 L9 辅助边界：空评审、calibrationSamples 推断、未命中 judgeModel、失败维度、债务指令与验收全部拒绝/平局路径", () => {
    expect(clampL9TargetOverall(Number.NaN)).toBe(9.0)
    expect(clampL9TargetOverall(0)).toBe(9.0)
    expect(clampL9TargetOverall(5)).toBe(7.5)
    expect(clampL9TargetOverall(11)).toBe(9.8)
    expect(clampL9TargetOverall(9.26)).toBe(9.3)
    expect(clampL9MaxLiftRounds(Number.NaN)).toBe(3)
    expect(clampL9MaxLiftRounds(-1)).toBe(3)
    expect(clampL9MaxLiftRounds(9)).toBe(5)
    expect(clampL9MaxLiftRounds(2.9)).toBe(2)

    // 空评审结果返回 null 快照
    const emptySnap = computeSixDimL9Snapshot(undefined, 9.0)
    expect(emptySnap.assessedCount).toBe(0)
    expect(emptySnap.rawOverall).toBeNull()
    expect(emptySnap.calibratedOverall).toBeNull()
    expect(emptySnap.targetMet).toBe(false)

    // 含 executionFailed 与缺失维度的校准样本 + 未命中 judgeModel
    const partialDims = {
      ...makeDimResults({ consistency: 8.6, continuity: 8.5, character: 8.4, pacing: 8.2, thrill: 8.1, pull: 8.3 }),
      thrill: {
        dimensionKey: "thrill" as const,
        score: 7.0,
        status: "medium" as const,
        summary: "failed",
        thinking: "",
        issues: [],
        executionFailed: true,
      },
    }
    const samples: L9JudgeScoreSample[] = [
      {
        chapterId: "c1",
        judgeModel: "judge-a",
        sampleIndex: 1,
        scores: { consistency: 8.2, continuity: 8.2, character: 8.2, pacing: 8.2, thrill: 8.2, pull: 8.2 },
      },
      {
        chapterId: "c1",
        judgeModel: "judge-b",
        sampleIndex: 1,
        scores: { consistency: 8.8, continuity: 8.8, character: 8.8, pacing: 8.8, thrill: 8.8, pull: 8.8 },
      },
    ]
    const fromSamples = computeSixDimL9Snapshot(partialDims, 9.0, {
      judgeModel: "judge-a",
      calibrationSamples: samples,
    })
    expect(fromSamples.assessedCount).toBe(5)
    expect(fromSamples.judgeCalibrationApplied).toBe(true)

    const unmatchedJudge = computeSixDimL9Snapshot(partialDims, 9.0, {
      judgeModel: "judge-other",
      calibrationSamples: samples,
    })
    expect(unmatchedJudge.judgeCalibrationApplied).toBe(false)

    // buildL9DebtTargetedDirective 覆盖 consistency / continuity / character / null 均分
    const debtSnap = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 8.0, continuity: 8.1, character: 8.2, pacing: 9.2, thrill: 9.3, pull: 9.1 }),
      9.0,
    )
    const debtDirective = buildL9DebtTargetedDirective({
      snapshot: debtSnap,
      targetOverall: 9.0,
      round: 1,
      maxRounds: 2,
      policy: createDefaultTrackBMultiObjectivePolicy(),
      useStructureSurgery: false,
    })
    expect(debtDirective).toContain("设定与连续性 consistency")
    expect(debtDirective).toContain("设定与连续性 continuity")
    expect(debtDirective).toContain("人设立体度 character")

    const nullDirective = buildL9DebtTargetedDirective({
      snapshot: emptySnap,
      targetOverall: 9.0,
      round: 1,
      maxRounds: 2,
      policy: createDefaultTrackBMultiObjectivePolicy(),
      useStructureSurgery: false,
    })
    expect(nullDirective).toContain("当前校准均分：n/a")

    // evaluateL9CandidateAcceptance 剩余拒绝与等分择优分支
    const policy = createDefaultTrackBMultiObjectivePolicy()
    const baseSnap = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 8.6, continuity: 8.6, character: 8.6, pacing: 8.4, thrill: 8.4, pull: 8.4 }),
      9.0,
    )
    expect(
      evaluateL9CandidateAcceptance({
        beforeText: "林渊推门。",
        afterText: "林渊推门进入。",
        beforeSnapshot: baseSnap,
        afterSnapshot: baseSnap,
        beforeSlop: 0,
        afterSlop: 0,
        policy,
        knownProperNouns: ["林渊"],
        blockingCount: 0,
        reviewParseFailed: true,
        prePolishSemanticallyReviewed: true,
        postPolishSemanticCompleted: true,
        requireMonotonicGain: true,
      }).reason,
    ).toContain("reviewParseFailed")

    expect(
      evaluateL9CandidateAcceptance({
        beforeText: "林渊推门。",
        afterText: "林渊推门进入。",
        beforeSnapshot: baseSnap,
        afterSnapshot: baseSnap,
        beforeSlop: 0,
        afterSlop: 0,
        policy,
        knownProperNouns: ["林渊"],
        blockingCount: 0,
        reviewParseFailed: false,
        prePolishSemanticallyReviewed: true,
        postPolishSemanticCompleted: false,
        requireMonotonicGain: true,
      }).reason,
    ).toContain("语义复核未完成")

    const higherSnap = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 9.1, continuity: 9.1, character: 9.1, pacing: 9.1, thrill: 9.1, pull: 9.1 }),
      9.0,
    )
    expect(
      evaluateL9CandidateAcceptance({
        beforeText: "林渊与沈清进入青冥宗。",
        afterText: "主角独自进入山洞。",
        beforeSnapshot: baseSnap,
        afterSnapshot: higherSnap,
        beforeSlop: 0,
        afterSlop: 0,
        policy,
        knownProperNouns: ["林渊", "沈清", "青冥宗"],
        blockingCount: 0,
        reviewParseFailed: false,
        prePolishSemanticallyReviewed: true,
        postPolishSemanticCompleted: true,
        requireMonotonicGain: true,
      }).reason,
    ).toContain("专名守恒违例")

    const brokenFloorSnap = computeSixDimL9Snapshot(
      makeDimResults({ consistency: 7.5, continuity: 8.8, character: 8.8, pacing: 9.2, thrill: 9.2, pull: 9.2 }),
      9.0,
    )
    expect(
      evaluateL9CandidateAcceptance({
        beforeText: "林渊推门。",
        afterText: "林渊快步推门。",
        beforeSnapshot: baseSnap,
        afterSnapshot: brokenFloorSnap,
        beforeSlop: 0,
        afterSlop: 0,
        policy: createDefaultTrackBMultiObjectivePolicy({ regressionThreshold: 2.0 }),
        knownProperNouns: ["林渊"],
        blockingCount: 0,
        reviewParseFailed: false,
        prePolishSemanticallyReviewed: true,
        postPolishSemanticCompleted: true,
        requireMonotonicGain: true,
      }).reason,
    ).toContain("地板")

    // 无单调增益拒绝 vs 同分但 slop 更低（equalWithBetterProfile）接受
    expect(
      evaluateL9CandidateAcceptance({
        beforeText: "林渊推门。",
        afterText: "林渊轻推门。",
        beforeSnapshot: baseSnap,
        afterSnapshot: baseSnap,
        beforeSlop: 0.2,
        afterSlop: 0.2,
        policy,
        knownProperNouns: ["林渊"],
        blockingCount: 0,
        reviewParseFailed: false,
        prePolishSemanticallyReviewed: true,
        postPolishSemanticCompleted: true,
        requireMonotonicGain: true,
      }).reason,
    ).toContain("未实现单调抬分")

    expect(
      evaluateL9CandidateAcceptance({
        beforeText: "林渊推门。",
        afterText: "林渊反手推门。",
        beforeSnapshot: baseSnap,
        afterSnapshot: baseSnap,
        beforeSlop: 0.5,
        afterSlop: 0.1,
        policy,
        knownProperNouns: ["林渊"],
        blockingCount: 0,
        reviewParseFailed: false,
        prePolishSemanticallyReviewed: true,
        postPolishSemanticCompleted: true,
        requireMonotonicGain: true,
      }).accept,
    ).toBe(true)
  })

  it("覆盖 runTrackL9AutoLifter 短路、空输出、预检拦截、复审异常/取消、residual opt-in 与 gate_blocked/max_rounds 收口", async () => {
    // 1) deepChapterReview=false / 全开关关闭 / manualReviewRequired / 传统模式无文学问题 均直接跳过
    const skipDeep = makeHarness({ novelConfig: { deepChapterReview: false } })
    expect(await runTrackL9AutoLifter(skipDeep.ctx, skipDeep.state, ["林渊"])).toBeUndefined()

    const skipAllOff = makeHarness({ novelConfig: { l9AutoLiftEnabled: false, literaryPolishAfterGate: false } })
    expect(await runTrackL9AutoLifter(skipAllOff.ctx, skipAllOff.state, ["林渊"])).toBeUndefined()

    const skipManual = makeHarness()
    skipManual.state.manualReviewRequired = true
    expect(await runTrackL9AutoLifter(skipManual.ctx, skipManual.state, ["林渊"])).toBeUndefined()

    const skipLegacyNoIssues = makeHarness({
      novelConfig: { l9AutoLiftEnabled: false, literaryPolishAfterGate: true },
      literaryWarning: false,
    })
    expect(await runTrackL9AutoLifter(skipLegacyNoIssues.ctx, skipLegacyNoIssues.state, ["林渊"])).toBeUndefined()

    // 2) 空输出立即以 empty_output 终止
    const emptyOut = makeHarness({
      initialDims: makeDimResults({ consistency: 8.5, continuity: 8.5, character: 8.5, pacing: 8.2, thrill: 8.1, pull: 8.2 }),
      streamOutputs: ["   "],
    })
    const emptyReport = await runTrackL9AutoLifter(emptyOut.ctx, emptyOut.state, ["林渊"])
    expect(emptyReport?.stoppedReason).toBe("empty_output")
    expect(emptyReport?.roundsExecuted).toBe(1)

    // 3) 预检 FIX-1 剧透直接拒绝（不调复审）+ 第 2 轮复审抛普通异常回滚并走到 max_rounds
    const preAndErr = makeHarness({
      initialDims: makeDimResults({ consistency: 8.5, continuity: 8.5, character: 8.5, pacing: 8.2, thrill: 8.1, pull: 8.2 }),
      l9MaxLiftRounds: 2,
      streamOutputs: [
        "林渊终于明白这就是最终存活者的Offer。",
        "林渊推开铁门，沈清紧随其后。",
      ],
    })
    mockRunFullReviewWithSixDim.mockRejectedValueOnce(new Error("review network hiccup"))
    const preErrReport = await runTrackL9AutoLifter(preAndErr.ctx, preAndErr.state, ["林渊", "沈清"])
    expect(preErrReport?.stoppedReason).toBe("max_rounds")
    expect(preErrReport?.rolledBackRounds).toBe(2)
    expect(preErrReport?.rounds[0]?.rollbackReason).toContain("FIX-1")
    expect(preErrReport?.rounds[1]?.rollbackReason).toContain("review network hiccup")

    // 4) 复审抛出 AbortError 必须透传中止而非吞错回滚
    const abortCase = makeHarness({
      initialDims: makeDimResults({ consistency: 8.5, continuity: 8.5, character: 8.5, pacing: 8.2, thrill: 8.1, pull: 8.2 }),
      streamOutputs: ["林渊推开铁门，沈清紧随其后。"],
    })
    const abortErr = new Error("aborted")
    abortErr.name = "AbortError"
    mockRunFullReviewWithSixDim.mockRejectedValueOnce(abortErr)
    await expect(runTrackL9AutoLifter(abortCase.ctx, abortCase.state, ["林渊", "沈清"])).rejects.toThrow("aborted")

    // 5) 最后一轮被 P0/P1 阻断 → stoppedReason === "gate_blocked"；同时验证 stateDelta.recheck 与 traceRunId
    const blockedLast = makeHarness({
      initialDims: makeDimResults({ consistency: 8.5, continuity: 8.5, character: 8.5, pacing: 8.2, thrill: 8.1, pull: 8.2 }),
      l9MaxLiftRounds: 1,
      streamOutputs: ["林渊推开铁门，沈清低声提醒。"],
    })
    blockedLast.ctx.params.runtime.traceRunId = "trace-l9-1"
    blockedLast.ctx.params.stateDelta = {
      recheck: vi.fn(async () => [{
        severity: "error" as const,
        type: "state_delta_conflict",
        message: "状态冲突",
        evidence: "门锁",
        relatedMemory: "",
        suggestion: "修复状态",
      }]),
    }
    mockRunFullReviewWithSixDim.mockResolvedValueOnce({
      reviewResults: [],
      dimensionResults: makeDimResults({ consistency: 9.2, continuity: 9.2, character: 9.2, pacing: 9.2, thrill: 9.2, pull: 9.2 }),
      semanticReviewCompleted: true,
      reviewParseFailed: false,
      sixDimStatus: "complete",
      sixDimCoreFailed: false,
    })
    const blockedReport = await runTrackL9AutoLifter(blockedLast.ctx, blockedLast.state, ["林渊", "沈清"])
    expect(blockedReport?.stoppedReason).toBe("gate_blocked")
    expect(blockedLast.ctx.params.stateDelta.recheck).toHaveBeenCalledTimes(1)

    // 6) residual campaign opt-in（无文学 warning + 有文学 warning 两种开场与 structure-first 约束）
    for (const hasWarning of [false, true]) {
      const residual = makeHarness({
        novelConfig: {
          l9AutoLiftEnabled: false,
          literaryPolishAfterGate: false,
          residualCampaignEnabled: true,
        },
        literaryWarning: hasWarning,
        initialDims: undefined,
        streamOutputs: ["林渊推开铁门，沈清握紧铜钥匙，听见楼道传来急促脚步声。"],
      })
      residual.ctx.params.generation.input.residualOverallMedian = 8.4
      mockRunFullReviewWithSixDim.mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 8.8, continuity: 8.8, character: 8.7, pacing: 8.8, thrill: 8.8, pull: 8.8 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })
      const rpt = await runTrackL9AutoLifter(residual.ctx, residual.state, ["林渊", "沈清"])
      expect(rpt?.mode).toBe("legacy_single_pass")
      expect(rpt?.roundsExecuted).toBe(1)
    }

    // 7) 手术已用完后再次触及平台期 → 即使仍有结构信号也停止于 plateau（surgeryUsed=true -> keep-current）
    const postSurgeryPlateau = makeHarness({
      initialContent: "“上！”\n“冲啊！”\n“拦住他们！”\n林渊与沈清背靠铁门。",
      initialDims: makeDimResults({ consistency: 8.6, continuity: 8.6, character: 8.6, pacing: 8.6, thrill: 8.6, pull: 8.6 }),
      l9MaxLiftRounds: 5,
      streamOutputs: [
        "“上！”\n“冲啊！”\n“拦住他们！”\n林渊握紧铁栓，沈清压低呼吸。",
        "“上！”\n“冲啊！”\n“拦住他们！”\n林渊握紧铁栓，沈清摸到门后铜铃。",
        "“上！”\n“冲啊！”\n“拦住他们！”\n林渊扣死铁栓，沈清听见警笛。",
        "不该执行第4轮",
      ],
    })
    for (const sc of [8.62, 8.64, 8.66]) {
      mockRunFullReviewWithSixDim.mockResolvedValueOnce({
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: sc, continuity: sc, character: sc, pacing: sc, thrill: sc, pull: sc }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      })
    }
    const psReport = await runTrackL9AutoLifter(postSurgeryPlateau.ctx, postSurgeryPlateau.state, ["林渊", "沈清"], ["林渊", "沈清"])
    expect(psReport?.stoppedReason).toBe("plateau")
    expect(psReport?.roundsExecuted).toBe(3)
  })

  it("W1-4: 写审同家族模型时挂载 sameModelFamilyWarning 非阻断提醒，跨家族时不挂载", async () => {
    const sameFam = makeHarness({
      initialDims: makeDimResults({ consistency: 9.2, continuity: 9.1, character: 9.1, pacing: 9.1, thrill: 9.1, pull: 9.1 }),
      novelConfig: { reviewModel: "claude-opus-4-6" },
    })
    sameFam.ctx.params.generation.input.llmConfig = {
      ...sameFam.ctx.params.generation.input.llmConfig,
      model: "claude-sonnet-4-6",
    }
    const rptSame = await runTrackL9AutoLifter(sameFam.ctx, sameFam.state, ["林渊", "沈清"])
    expect(rptSame?.sameModelFamilyWarning?.writerFamily).toBe("claude")
    expect(rptSame?.sameModelFamilyWarning?.allSameFamily).toBe(true)
    expect(sameFam.thinkingEvents.join("\n")).toContain("同族评审提示")

    // 跨家族时 sameModelFamilyWarning 为 undefined
    const crossFam = makeHarness({
      initialDims: makeDimResults({ consistency: 9.2, continuity: 9.1, character: 9.1, pacing: 9.1, thrill: 9.1, pull: 9.1 }),
      novelConfig: { reviewModel: "deepseek-reasoner" },
    })
    crossFam.ctx.params.generation.input.llmConfig = {
      ...crossFam.ctx.params.generation.input.llmConfig,
      model: "claude-sonnet-4-6",
    }
    const rptCross = await runTrackL9AutoLifter(crossFam.ctx, crossFam.state, ["林渊", "沈清"])
    expect(rptCross?.sameModelFamilyWarning).toBeUndefined()

    // reviewModel 为空时回退写作模型，且经历完整精修轮次时仍挂 sameModelFamilyWarning
    const fallbackSame = makeHarness({
      initialDims: makeDimResults({ consistency: 8.6, continuity: 8.6, character: 8.6, pacing: 8.5, thrill: 8.5, pull: 8.5 }),
      novelConfig: { reviewModel: "" },
      l9MaxLiftRounds: 1,
      streamOutputs: ["林渊反手锁死铁门，沈清从通风井反抄档案室后门，夺出泛黄封条。"],
    })
    fallbackSame.ctx.params.generation.input.llmConfig = {
      ...fallbackSame.ctx.params.generation.input.llmConfig,
      model: "claude-sonnet-4-6",
    }
    mockRunFullReviewWithSixDim.mockResolvedValueOnce({
      reviewResults: [],
      dimensionResults: makeDimResults({ consistency: 9.2, continuity: 9.1, character: 9.1, pacing: 9.2, thrill: 9.2, pull: 9.2 }),
      semanticReviewCompleted: true,
      reviewParseFailed: false,
      sixDimStatus: "complete",
      sixDimCoreFailed: false,
    })
    const rptFallback = await runTrackL9AutoLifter(fallbackSame.ctx, fallbackSame.state, ["林渊", "沈清"])
    expect(rptFallback?.sameModelFamilyWarning?.writerFamily).toBe("claude")
    expect(rptFallback?.selfJudgingWarning).toContain("claude")
    expect(rptFallback?.calibrationApplied).toBe(true)
  })

  it("Wave 6: detectSameFamilySelfJudging normalizes model prefixes and applies conservative self-judge calibration without breaking cross-family scoring", async () => {
    // 1) 纯函数家族归一化覆盖所有主流模型前缀及 provider/model 写法
    expect(detectSameFamilySelfJudging("claude-sonnet-4-6", "anthropic/claude-opus-4-6")).toMatchObject({
      isSameFamily: true,
      writerFamily: "claude",
      judgeFamily: "claude",
    })
    expect(detectSameFamilySelfJudging("gpt-4.1", "openai/o3-mini")).toMatchObject({
      isSameFamily: true,
      writerFamily: "gpt",
      judgeFamily: "gpt",
    })
    expect(detectSameFamilySelfJudging("gemini-2.5-pro", "gemini-2.5-flash")).toMatchObject({
      isSameFamily: true,
      writerFamily: "gemini",
      judgeFamily: "gemini",
    })
    expect(detectSameFamilySelfJudging("kimi-k2", "moonshot-v1-128k")).toMatchObject({
      isSameFamily: true,
      writerFamily: "kimi",
      judgeFamily: "kimi",
    })
    expect(detectSameFamilySelfJudging("deepseek-chat", "deepseek-reasoner").isSameFamily).toBe(true)
    expect(detectSameFamilySelfJudging("qwen-max", "qwen3-235b").isSameFamily).toBe(true)
    expect(detectSameFamilySelfJudging("glm-4.5", "chatglm-pro").isSameFamily).toBe(true)
    expect(detectSameFamilySelfJudging("doubao-1.5-pro", "doubao-lite").isSameFamily).toBe(true)
    expect(detectSameFamilySelfJudging("meta-llama/llama-3.3-70b", "llama-4-scout").isSameFamily).toBe(true)
    expect(detectSameFamilySelfJudging("claude-sonnet-4-6", "gpt-4o")).toEqual({
      isSameFamily: false,
      writerFamily: "claude",
      judgeFamily: "gpt",
    })
    expect(detectSameFamilySelfJudging("custom-local-v1", "custom-local-v1")).toEqual({
      isSameFamily: false,
      writerFamily: "unknown",
      judgeFamily: "unknown",
    })

    // 2) 同族自评在临界 9.0 时触发保守偏置保护（主观四维 -0.10 -> 校准均分 8.93 < 9.0），不再虚高直过
    const borderlineSelf = makeHarness({
      initialDims: makeDimResults({ consistency: 9.0, continuity: 9.0, character: 9.0, pacing: 9.0, thrill: 9.0, pull: 9.0 }),
      novelConfig: { reviewModel: "claude-opus-4-6" },
      l9MaxLiftRounds: 1,
      streamOutputs: ["林渊反手扣死铜栓，门外铁靴踏碎积水，沈清从暗格摸出半截火折。"],
    })
    borderlineSelf.ctx.params.generation.input.llmConfig = {
      ...borderlineSelf.ctx.params.generation.input.llmConfig,
      model: "claude-sonnet-4-6",
    }
    mockRunFullReviewWithSixDim.mockResolvedValueOnce({
      reviewResults: [],
      dimensionResults: makeDimResults({ consistency: 9.2, continuity: 9.1, character: 9.1, pacing: 9.2, thrill: 9.2, pull: 9.2 }),
      semanticReviewCompleted: true,
      reviewParseFailed: false,
      sixDimStatus: "complete",
      sixDimCoreFailed: false,
    })
    const selfReport = await runTrackL9AutoLifter(borderlineSelf.ctx, borderlineSelf.state, ["林渊", "沈清"])
    expect(selfReport?.selfJudgingWarning).toContain("跨家族评审模型")
    expect(selfReport?.calibrationApplied).toBe(true)
    expect(selfReport?.initialOverall).toBe(8.93)
    expect(selfReport?.roundsExecuted).toBe(1)
    expect(selfReport?.targetMet).toBe(true)
    expect(borderlineSelf.thinkingEvents.join("\n")).toContain("跨家族评审模型")

    // 3) 跨家族评审在同等 9.0 时无自评告警且零扣减，直接达标不消耗额外轮次
    const borderlineCross = makeHarness({
      initialDims: makeDimResults({ consistency: 9.0, continuity: 9.0, character: 9.0, pacing: 9.0, thrill: 9.0, pull: 9.0 }),
      novelConfig: { reviewModel: "gpt-4o" },
      l9MaxLiftRounds: 2,
    })
    borderlineCross.ctx.params.generation.input.llmConfig = {
      ...borderlineCross.ctx.params.generation.input.llmConfig,
      model: "claude-sonnet-4-6",
    }
    const crossReport = await runTrackL9AutoLifter(borderlineCross.ctx, borderlineCross.state, ["林渊", "沈清"])
    expect(crossReport?.selfJudgingWarning).toBeUndefined()
    expect(crossReport?.calibrationApplied).toBe(false)
    expect(crossReport?.initialOverall).toBe(9.0)
    expect(crossReport?.roundsExecuted).toBe(0)
    expect(crossReport?.targetMet).toBe(true)
  })

  it("AI-P0-3: L9 抬分循环每轮开始校验 budgetTracker.isExceeded()，中途中止并保留当前最佳候选稿", async () => {
    const budgetTracker = new ChapterBudgetTracker({ maxLlmCalls: 1 })
    const { ctx, state, streamChat, thinkingEvents } = makeHarness({
      initialDims: makeDimResults({ consistency: 8.6, continuity: 8.6, character: 8.5, pacing: 8.2, thrill: 8.1, pull: 8.2 }),
      l9MaxLiftRounds: 3,
      streamOutputs: [
        "林渊反手锁死铁门，沈清把钥匙卡进齿轮缝隙，门外脚步声逼近。",
        "第2轮绝不应执行",
        "第3轮绝不应执行",
      ],
      budgetTracker,
    })

    // 第 1 轮调用后触发预算超限
    mockRunFullReviewWithSixDim.mockImplementationOnce(async () => {
      budgetTracker.recordCall({ inputTokens: 1000, outputTokens: 500 })
      return {
        reviewResults: [],
        dimensionResults: makeDimResults({ consistency: 8.8, continuity: 8.8, character: 8.7, pacing: 8.6, thrill: 8.6, pull: 8.7 }),
        semanticReviewCompleted: true,
        reviewParseFailed: false,
        sixDimStatus: "complete",
        sixDimCoreFailed: false,
      }
    })

    const report = await runTrackL9AutoLifter(ctx, state, ["林渊", "沈清"])
    expect(report).toBeDefined()
    expect(report!.stoppedReason).toBe("budget_exceeded")
    expect(report!.roundsExecuted).toBe(1)
    expect(report!.acceptedRounds).toBe(1)
    expect(report!.bestRound).toBe(1)
    expect(streamChat).toHaveBeenCalledTimes(1)
    expect(state.currentContent).toContain("齿轮缝隙")
    expect(thinkingEvents.join("\n")).toContain("预算上限熔断")
  })
})
