import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDefaultStore } from "@/lib/user-memory"
import type { DeAiDetectResult, SlopReport } from "@/lib/novel/de-ai"

const mocks = vi.hoisted(() => ({
  loadCharacterStates: vi.fn(),
  loadCorpusLoaded: false,
  loadCorpusThrowOnce: false,
  loadCorpusCallCount: 0,
  analyzeReportOverride: null as null | Record<string, unknown>,
  runDeAiDetectionOverride: null as null | (() => DeAiDetectResult),
  slopScoreOverride: null as null | (() => SlopReport),
  classifySlopOverride: null as null | (() => "clean" | "warn" | "block"),
  slopReportToTextOverride: null as null | (() => string),
  getAvoidWordsOverride: null as null | (() => Array<{ term: string; reason: string; preferred?: string }>),
}))

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCharacterStates: mocks.loadCharacterStates,
  }
})

vi.mock("@/lib/user-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/user-memory")>()
  return {
    ...actual,
    getAvoidWords: (store: Parameters<typeof actual.getAvoidWords>[0]) =>
      mocks.getAvoidWordsOverride ? mocks.getAvoidWordsOverride() : actual.getAvoidWords(store),
  }
})

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  class MockAntiAiCandidatePool {
    loaded = false
    async loadCorpus() {
      mocks.loadCorpusCallCount += 1
      if (mocks.loadCorpusThrowOnce) {
        mocks.loadCorpusThrowOnce = false
        throw new Error("transient corpus fetch failed")
      }
      this.loaded = mocks.loadCorpusLoaded
    }
    analyze() {
      return mocks.analyzeReportOverride
    }
  }
  return {
    ...actual,
    AntiAiCandidatePool: MockAntiAiCandidatePool,
    runDeAiDetection: (...args: Parameters<typeof actual.runDeAiDetection>) =>
      mocks.runDeAiDetectionOverride ? mocks.runDeAiDetectionOverride() : actual.runDeAiDetection(...args),
    slopScore: (...args: Parameters<typeof actual.slopScore>) =>
      mocks.slopScoreOverride ? mocks.slopScoreOverride() : actual.slopScore(...args),
    classifySlop: (...args: Parameters<typeof actual.classifySlop>) =>
      mocks.classifySlopOverride ? mocks.classifySlopOverride() : actual.classifySlop(...args),
    slopReportToText: (...args: Parameters<typeof actual.slopReportToText>) =>
      mocks.slopReportToTextOverride ? mocks.slopReportToTextOverride() : actual.slopReportToText(...args),
  }
})

import {
  buildMechanicalGateWorkflowHint,
  runMechanicalGateForMcp,
  type MechanicalGateDeps,
  type MechanicalGateReport,
} from "./mechanical-gate"

function makeMinimalDeps(overrides: Partial<MechanicalGateDeps> = {}): Partial<MechanicalGateDeps> {
  return {
    readFileText: vi.fn(async () => {
      throw new Error("ENOENT")
    }),
    runContinuityPreflight: vi.fn(async () => []),
    loadUserMemory: vi.fn(async () => createDefaultStore()),
    readDefaultTargetChars: () => 200,
    readDefaultGenre: () => undefined,
    ...overrides,
  }
}

function makeFakeSlopReport(overrides: Partial<SlopReport> = {}): SlopReport {
  return {
    slopPenalty: 4.5,
    tier1Hits: [],
    tier2Hits: [],
    tier3Hits: [],
    sentenceLengthCV: 0.4,
    transitionOpenerRatio: 0.05,
    bypassCount: undefined,
    ...overrides,
  } as unknown as SlopReport
}

describe("mechanical-gate branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadCorpusLoaded = false
    mocks.loadCorpusThrowOnce = false
    mocks.loadCorpusCallCount = 0
    mocks.analyzeReportOverride = null
    mocks.runDeAiDetectionOverride = null
    mocks.slopScoreOverride = null
    mocks.classifySlopOverride = null
    mocks.slopReportToTextOverride = null
    mocks.getAvoidWordsOverride = null
  })

  it("buildMechanicalGateWorkflowHint defaults missing pinpointTotalCount to 0 when truncated", () => {
    const hint = buildMechanicalGateWorkflowHint(
      {
        verdict: "fail",
        blockingGate: "anti_ai",
        p0ErrorCount: 0,
        p0WarningCount: 0,
        p1ErrorCount: 2,
        p1WarningCount: 0,
        p2Status: "pending",
        nextAction: "fix_p1_anti_ai_then_recheck",
      },
      { pinpointTruncated: true },
    )
    expect(hint).toContain("pinpoint 共 0 处已截断")
  })

  it("covers defaultDeps unloaded candidate pool, undefined stateStore.characters, empty avoidWord, and compact tier sorting", async () => {
    mocks.loadCharacterStates.mockResolvedValueOnce({ characters: undefined, lastUpdated: "" })
    mocks.getAvoidWordsOverride = () => [{ term: "", reason: "empty-guard" }]
    mocks.runDeAiDetectionOverride = () =>
      ({
        hits: [
          { id: "h1", term: "t1", category: "c", tier: "2", startIndex: 0, endIndex: 2, suggestion: "s" },
          { id: "h2", term: "t2", category: "c", tier: "slop", startIndex: 3, endIndex: 5, suggestion: "s" },
          { id: "h3", term: "t3", category: "c", tier: "1B", startIndex: 6, endIndex: 8, suggestion: "s" },
          { id: "h4", term: "t4", category: "c", tier: "1A", startIndex: 9, endIndex: 11, suggestion: "s" },
        ],
        tierAudit: undefined,
        repeatedOpenings: undefined,
        distanceRepetitions: undefined,
      }) as unknown as DeAiDetectResult
    mocks.slopScoreOverride = () => makeFakeSlopReport({ slopPenalty: 8.2, bypassCount: undefined })
    mocks.classifySlopOverride = () => "block"
    mocks.slopReportToTextOverride = () => ""

    // compact 模式：触发 defaultDeps.loadCharacterNames、defaultDeps.analyzeStatisticalFactors(loaded=false -> null)、
    // pinpointTierRank(slop/1B/other)、buildDeAiSummaryFields 全部 ?? 0、slop block 空 summary 回退
    const compact = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: "测试正文内容用于验证机械门控分支。".repeat(12),
        detailLevel: "compact",
      },
      makeMinimalDeps(),
    )
    expect(compact.detailLevel).toBe("compact")
    expect(compact.pinpointHits.map((h) => h.tier)).toEqual(["1A", "slop", "1B", "2"])
    expect(compact.issues.some((i) => i.message.includes("penalty 8.2/10"))).toBe(true)

    // full 模式：触发 buildDeAiSignalsMetric 省略 tierAudit 与 ?? []，以及 slopReport.bypassCount ?? 0
    mocks.loadCharacterStates.mockResolvedValueOnce({
      characters: [{ characterName: " 林默 " }],
      lastUpdated: "",
    })
    const full = (await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: "测试正文内容用于验证机械门控分支。".repeat(12),
        detailLevel: "full",
      },
      makeMinimalDeps(),
    )) as MechanicalGateReport
    expect(full.metrics.slop.bypassCount).toBe(0)
    expect(full.metrics.deAiSignals?.repeatedOpenings).toEqual([])
    expect(full.metrics.deAiSignals?.distanceRepetitions).toEqual([])
    expect(full.metrics.deAiSignals?.tierAudit).toBeUndefined()
  })

  it("covers slop warn classification with both explicit summary and empty summary fallback", async () => {
    mocks.slopScoreOverride = () => makeFakeSlopReport({ slopPenalty: 5.4, bypassCount: 1 })
    mocks.classifySlopOverride = () => "warn"

    mocks.slopReportToTextOverride = () => "高频总结词偏多"
    const warnWithText = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: "普通正文。".repeat(40), detailLevel: "compact" },
      makeMinimalDeps({
        loadCharacterNames: vi.fn(async () => []),
        analyzeStatisticalFactors: vi.fn(async () => null),
      }),
    )
    expect(warnWithText.issues.some((i) => i.message.includes("高频总结词偏多"))).toBe(true)

    mocks.slopReportToTextOverride = () => ""
    const warnFallback = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: "普通正文。".repeat(40), detailLevel: "compact" },
      makeMinimalDeps({
        loadCharacterNames: vi.fn(async () => []),
        analyzeStatisticalFactors: vi.fn(async () => null),
      }),
    )
    expect(warnFallback.issues.some((i) => i.message.includes("penalty 5.4/10"))).toBe(true)
  })

  it("DEF-W2-012: 统计候选池首次加载抛错或未就绪时不永久负缓存 null，后续调用可重试恢复", async () => {
    mocks.loadCharacterStates.mockResolvedValue({ characters: [], lastUpdated: "" })

    // 第 1 次：loadCorpus 抛瞬态错误 → 优雅降级但清空缓存以允许重试
    mocks.loadCorpusThrowOnce = true
    const first = (await runMechanicalGateForMcp(
      { projectPath: "/proj", text: "测试正文内容用于验证统计池重试。".repeat(12), detailLevel: "full" },
      makeMinimalDeps(),
    )) as MechanicalGateReport
    expect(first.metrics.statisticalFactors.available).toBe(false)
    expect(mocks.loadCorpusCallCount).toBe(1)

    // 第 2 次：loadCorpus 未加载成功（loaded = false）→ 同样不永久锁死缓存
    mocks.loadCorpusLoaded = false
    const second = (await runMechanicalGateForMcp(
      { projectPath: "/proj", text: "测试正文内容用于验证统计池重试。".repeat(12), detailLevel: "full" },
      makeMinimalDeps(),
    )) as MechanicalGateReport
    expect(second.metrics.statisticalFactors.available).toBe(false)
    expect(mocks.loadCorpusCallCount).toBe(2)

    // 第 3 次：语料恢复就绪 → 成功返回统计报告并命中缓存
    mocks.loadCorpusLoaded = true
    mocks.analyzeReportOverride = {
      hasWarnings: false,
      warningCount: 0,
      summary: "统计校准正常",
      calibrationSource: "corpus",
      factors: [],
    }
    const third = (await runMechanicalGateForMcp(
      { projectPath: "/proj", text: "测试正文内容用于验证统计池重试。".repeat(12), detailLevel: "full" },
      makeMinimalDeps(),
    )) as MechanicalGateReport
    expect(third.metrics.statisticalFactors.available).toBe(true)
    expect(third.metrics.statisticalFactors.calibrationSource).toBe("corpus")
    expect(mocks.loadCorpusCallCount).toBe(3)
  })
})
