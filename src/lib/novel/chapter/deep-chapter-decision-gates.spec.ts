/** C4 冒烟覆盖 + N-4 采纳门控真值矩阵：src/lib/novel/chapter/deep-chapter-decision-gates.ts */
import { describe, expect, it } from "vitest"
import {
  createEmptyDecisionGate,
  emptyDecisionGates,
  buildDecisionGates,
  collectGateBlockingIssues,
  collectBlockingIssues,
  collectRepairIssues,
  collectLiteraryPolishIssues,
  isNonBlockingQualityUpgrade,
  decideDraftAdoptionGate,
  type DeepChapterDecisionGate,
  type DeepChapterDecisionGates,
} from "./deep-chapter-decision-gates"
import { GATE_MAPPING } from "../review/audit-taxonomy"
import { detectTimelineDrift, toConsistencyReviewResult } from "../review/deterministic-continuity-engine"
import type { NovelReviewResult } from "../review/review-adapter"

function makeFinding(
  severity: "error" | "warning" | "info",
  type: string,
  message = `${type}:${severity}`,
): NovelReviewResult {
  return {
    severity,
    type,
    message,
    evidence: "正文片段",
    relatedMemory: "",
    suggestion: "建议调整",
  }
}

function makeGate(overrides: Partial<DeepChapterDecisionGate> = {}): DeepChapterDecisionGate {
  return {
    status: "passed",
    verdict: "pass",
    findings: [],
    repair_suggestions: [],
    retry_count: 0,
    ...overrides,
  }
}

describe("deep-chapter-decision-gates.ts smoke", () => {
  it("createEmptyDecisionGate() executes", async () => {
    await (createEmptyDecisionGate() as unknown as Promise<unknown>)
  })
  it("emptyDecisionGates() executes", async () => {
    await (emptyDecisionGates() as unknown as Promise<unknown>)
  })
  it("exports buildDecisionGates", () => {
    expect(buildDecisionGates).toBeDefined()
  })
  it("exports collectGateBlockingIssues", () => {
    expect(collectGateBlockingIssues).toBeDefined()
  })
  it("exports collectBlockingIssues", () => {
    expect(collectBlockingIssues).toBeDefined()
  })
  it("exports collectRepairIssues", () => {
    expect(collectRepairIssues).toBeDefined()
  })
  it("exports collectLiteraryPolishIssues", () => {
    expect(collectLiteraryPolishIssues).toBeDefined()
  })
})

describe("N-4 decideDraftAdoptionGate 真值矩阵与 Quality upgradedToFail 死锁回归", () => {
  const threeQualityWarnings = (): NovelReviewResult[] => [
    makeFinding("warning", "quality", "节奏偏慢-1"),
    makeFinding("warning", "plot", "爽点密度偏弱-2"),
    makeFinding("warning", "thrill", "钩子偏弱-3"),
  ]

  it("3 条 Quality warning 在题材下触发 upgradedToFail 时不阻断采纳（Consistency(P0) > Anti-AI(P1) > Quality(P2)）", () => {
    const gates = buildDecisionGates(threeQualityWarnings(), 0, false, "悬疑", true)
    // buildDecisionGates 原有返回值保持不变（零破坏既有单测）
    expect(gates.consistency.status).toBe("passed")
    expect(gates.anti_ai.status).toBe("passed")
    expect(gates.quality.status).toBe("failed")
    expect(gates.quality.verdict).toBe("fail")
    expect(gates.overall).toBe("fail")
    // collectBlockingIssues 仍为空（不会进入阶段5自动返修），isNonBlockingQualityUpgrade 为 true
    expect(collectBlockingIssues(gates)).toEqual([])
    expect(isNonBlockingQualityUpgrade(gates)).toBe(true)
    // reviewed=true 时解锁采纳死锁 → passed；reviewed=false 仍 fail-closed → unassessed
    expect(decideDraftAdoptionGate(gates, { reviewed: true })).toBe("passed")
    expect(decideDraftAdoptionGate(gates, { reviewed: false })).toBe("unassessed")
    // partial 与 manualReviewRequired 优先级仍高于非阻断升级
    expect(decideDraftAdoptionGate(gates, { reviewed: true, partial: true })).toBe("partial")
    expect(decideDraftAdoptionGate(gates, { reviewed: true, manualReviewRequired: true })).toBe("manual_review")
  })

  it("P0 consistency warning + P1 anti_ai passed + P2 upgradedToFail（0 error）时仍可采纳", () => {
    const gates = buildDecisionGates(
      [makeFinding("warning", "consistency", "轻微时间锚提示"), ...threeQualityWarnings()],
      0,
      false,
      "悬疑",
      true,
    )
    expect(gates.consistency.status).toBe("passed")
    expect(gates.consistency.verdict).toBe("warning")
    expect(gates.anti_ai.status).toBe("passed")
    expect(gates.quality.status).toBe("failed")
    expect(gates.overall).toBe("fail")
    expect(isNonBlockingQualityUpgrade(gates)).toBe(true)
    expect(decideDraftAdoptionGate(gates, { reviewed: true })).toBe("passed")
  })

  it("manualReviewRequired 或 overall=manual_review 时返回 manual_review", () => {
    const gates = buildDecisionGates(threeQualityWarnings(), 0, true, "悬疑", true)
    expect(gates.overall).toBe("manual_review")
    expect(gates.quality.verdict).toBe("manual_review")
    expect(gates.quality.manual_review_required).toBe(true)
    expect(decideDraftAdoptionGate(gates, { reviewed: true })).toBe("manual_review")
  })

  it("R2-W03：collectRepairIssues 对英文/中文/拼音题材统一命中 repair_scope 路由", () => {
    const consistencyWarn = makeFinding("warning", "consistency", "时间线提示")
    const antiAiWarn = makeFinding("warning", "anti_ai", "AI腔提示")
    const qualityWarn = makeFinding("warning", "quality", "节奏提示")
    const gates = buildDecisionGates([consistencyWarn, antiAiWarn, qualityWarn], 0, false, undefined, true)
    // mystery / 悬疑 / tuili：consistency=resettle_only、quality=warn_only，仅 anti_ai=rewrite_body 进入自动返修
    expect(collectRepairIssues(gates, "mystery").map((i) => i.type)).toEqual(["anti_ai"])
    expect(collectRepairIssues(gates, "悬疑").map((i) => i.type)).toEqual(["anti_ai"])
    expect(collectRepairIssues(gates, "tuili").map((i) => i.type)).toEqual(["anti_ai"])
    // 空白串视同未指定题材，保留全部 warning
    expect(collectRepairIssues(gates, "   ")).toHaveLength(3)
  })

  it("P0/P1 failed 必须返回 blocked；P2 quality error 默认不阻断采纳，仅显式 strictQualityBlocking=true 时拦截", () => {
    // P0 consistency error
    const p0Fail = buildDecisionGates([makeFinding("error", "consistency")], 0, false, "悬疑", true)
    expect(isNonBlockingQualityUpgrade(p0Fail)).toBe(false)
    expect(decideDraftAdoptionGate(p0Fail, { reviewed: true })).toBe("blocked")

    // P1 anti_ai error
    const p1Fail = buildDecisionGates([makeFinding("error", "anti_ai")], 0, false, "悬疑", true)
    expect(isNonBlockingQualityUpgrade(p1Fail)).toBe(false)
    expect(decideDraftAdoptionGate(p1Fail, { reviewed: true })).toBe("blocked")

    // P2 quality real error（即使混杂 warning）：默认策略仅提示不阻断采纳（对齐 rule-stack P2 永不挡）
    const p2RealError = buildDecisionGates(
      [makeFinding("warning", "quality", "告警"), makeFinding("error", "quality", "硬错误")],
      0,
      false,
      "悬疑",
      true,
    )
    expect(p2RealError.consistency.status).toBe("passed")
    expect(p2RealError.anti_ai.status).toBe("passed")
    expect(p2RealError.quality.status).toBe("failed")
    expect(isNonBlockingQualityUpgrade(p2RealError)).toBe(false)
    expect(decideDraftAdoptionGate(p2RealError, { reviewed: true })).toBe("passed")
    expect(decideDraftAdoptionGate(p2RealError, { reviewed: true, strictQualityBlocking: false })).toBe("passed")
    // 显式开启 strictQualityBlocking=true 策略时拦截
    expect(decideDraftAdoptionGate(p2RealError, { reviewed: true, strictQualityBlocking: true })).toBe("blocked")

    // 伪造 overall="warning" 但 quality 含真实 error → 默认放行，strictQualityBlocking=true 时兜底 blocked
    const forgedWarningWithQualityError: DeepChapterDecisionGates = {
      consistency: makeGate({ status: "passed", verdict: "pass" }),
      anti_ai: makeGate({ status: "passed", verdict: "pass" }),
      quality: makeGate({
        status: "failed",
        verdict: "fail",
        findings: [makeFinding("error", "quality", "伪造 overall 下的硬错")],
      }),
      overall: "warning",
    }
    expect(decideDraftAdoptionGate(forgedWarningWithQualityError, { reviewed: true })).toBe("passed")
    expect(
      decideDraftAdoptionGate(forgedWarningWithQualityError, { reviewed: true, strictQualityBlocking: true }),
    ).toBe("blocked")
  })

  it("P0/P1 pending + Quality upgradedToFail 或伪造 overall=fail → fail-closed 返回 blocked", () => {
    // P0 pending + P1 passed + Quality warning upgrade
    const p0PendingUpgrade: DeepChapterDecisionGates = {
      consistency: createEmptyDecisionGate(),
      anti_ai: makeGate({ status: "passed", verdict: "pass" }),
      quality: makeGate({ status: "failed", verdict: "fail", findings: threeQualityWarnings() }),
      overall: "fail",
    }
    expect(decideDraftAdoptionGate(p0PendingUpgrade, { reviewed: true })).toBe("blocked")

    // P0 passed + P1 pending + Quality warning upgrade
    const p1PendingUpgrade: DeepChapterDecisionGates = {
      consistency: makeGate({ status: "passed", verdict: "pass" }),
      anti_ai: createEmptyDecisionGate(),
      quality: makeGate({ status: "failed", verdict: "fail", findings: threeQualityWarnings() }),
      overall: "fail",
    }
    expect(decideDraftAdoptionGate(p1PendingUpgrade, { reviewed: true })).toBe("blocked")

    // 伪造 overall="fail" 但三门均为 passed（非 quality 升级）→ fail-closed blocked
    const forgedOverallFail: DeepChapterDecisionGates = {
      consistency: makeGate({ status: "passed", verdict: "pass" }),
      anti_ai: makeGate({ status: "passed", verdict: "pass" }),
      quality: makeGate({ status: "passed", verdict: "pass" }),
      overall: "fail",
    }
    expect(decideDraftAdoptionGate(forgedOverallFail, { reviewed: true })).toBe("blocked")
  })

  it("常规 pass / warning / unassessed 与伪造不一致门控边界覆盖", () => {
    // 常规全 pass
    const allPass = buildDecisionGates([], 0, false, undefined, true)
    expect(decideDraftAdoptionGate(allPass, { reviewed: true })).toBe("passed")
    expect(decideDraftAdoptionGate(allPass, { reviewed: false })).toBe("unassessed")

    // 常规 warning（无升级）
    const singleWarn = buildDecisionGates([makeFinding("warning", "plot")], 0, false, undefined, true)
    expect(singleWarn.overall).toBe("warning")
    expect(decideDraftAdoptionGate(singleWarn, { reviewed: true })).toBe("passed")
    expect(decideDraftAdoptionGate(singleWarn, { reviewed: false })).toBe("unassessed")

    // 空门（pending）→ unassessed
    expect(decideDraftAdoptionGate(emptyDecisionGates(), { reviewed: true })).toBe("unassessed")

    // 伪造 consistency.status=passed 但 verdict=pending → unassessed
    const forgedPendingVerdict: DeepChapterDecisionGates = {
      consistency: makeGate({ status: "passed", verdict: "pending" }),
      anti_ai: makeGate({ status: "passed", verdict: "pass" }),
      quality: makeGate({ status: "passed", verdict: "pass" }),
      overall: "pass",
    }
    expect(decideDraftAdoptionGate(forgedPendingVerdict, { reviewed: true })).toBe("unassessed")

    // 伪造 overall=pending 且非 quality 升级 → unassessed
    const forgedOverallPending: DeepChapterDecisionGates = {
      consistency: makeGate({ status: "passed", verdict: "pass" }),
      anti_ai: makeGate({ status: "passed", verdict: "pass" }),
      quality: createEmptyDecisionGate(),
      overall: "pending",
    }
    expect(decideDraftAdoptionGate(forgedOverallPending, { reviewed: true })).toBe("unassessed")

    // DEF-032: 6-dim 审查完全失败或核心维度 executionFailed 时禁止自动采纳放行（不得返回 passed）
    const sixDimFailedGates = buildDecisionGates(
      [{ severity: "info", type: "quality", message: "[6-dim review unavailable: timeout]", evidence: "", relatedMemory: "", suggestion: "" }],
      0,
    )
    expect(sixDimFailedGates.six_dim_status).toBe("failed")
    expect(decideDraftAdoptionGate(sixDimFailedGates, { reviewed: true })).toBe("unassessed")

    const coreDimFailedGates = buildDecisionGates(
      [{ severity: "warning", type: "continuity", message: "[6-dim 执行失败·非阻断] 连续性超时", evidence: "", relatedMemory: "dimension-execution-failed", suggestion: "" }],
      0,
    )
    expect(coreDimFailedGates.six_dim_status).toBe("partial_failed")
    expect(coreDimFailedGates.six_dim_core_failed).toBe(true)
    expect(decideDraftAdoptionGate(coreDimFailedGates, { reviewed: true })).toBe("unassessed")

    // 非核心维度单维 executionFailed（如 pacing）仍可由 buildDecisionGates 记 partial_failed 但不误锁核心 passed
    const nonCorePartialGates = buildDecisionGates(
      [{ severity: "warning", type: "pacing", message: "[6-dim 执行失败·非阻断] 节奏超时", evidence: "", relatedMemory: "dimension-execution-failed", suggestion: "" }],
      0,
    )
    expect(nonCorePartialGates.six_dim_status).toBe("partial_failed")
    expect(nonCorePartialGates.six_dim_core_failed).toBeUndefined()
    expect(decideDraftAdoptionGate(nonCorePartialGates, { reviewed: true })).toBe("passed")
  })
})

describe("S1-A collectLiteraryPolishIssues — 覆盖全部 12 个 Quality 规范维且隔离 P0/P1", () => {
  it("收集全部 12 个 GATE_MAPPING.quality.dimensionIds（含 consistency_of_voice）且排除 P0/P1 一致性告警", () => {
    const qualityWarnings = GATE_MAPPING.quality.dimensionIds.map((dimId) =>
      makeFinding("warning", dimId, `quality-warn:${dimId}`),
    )
    const qualityInfos = GATE_MAPPING.quality.dimensionIds.map((dimId) =>
      makeFinding("info", dimId, `quality-info:${dimId}`),
    )
    const p0Warnings = [
      makeFinding("warning", "consistency", "p0:consistency"),
      makeFinding("warning", "character_consistency", "p0:character_consistency"),
      makeFinding("warning", "timeline_consistency", "p0:timeline_consistency"),
      makeFinding("warning", "plot_continuity", "p0:plot_continuity"),
      makeFinding("warning", "consistency_mechanical", "p0:consistency_mechanical"),
    ]
    const p1Warnings = [
      makeFinding("warning", "anti_ai", "p1:anti_ai"),
      makeFinding("warning", "slop_explanation", "p1:slop_explanation"),
    ]
    const nonLiteraryQuality = [
      makeFinding("warning", "other_quality_note", "other:warning"),
      makeFinding("error", "consistency_of_voice", "quality-error:consistency_of_voice"),
    ]

    const gates = buildDecisionGates(
      [...qualityWarnings, ...qualityInfos, ...p0Warnings, ...p1Warnings, ...nonLiteraryQuality],
      0,
      false,
      undefined,
      true,
    )
    const collected = collectLiteraryPolishIssues(gates)
    const messages = collected.map((item) => item.message)

    for (const dimId of GATE_MAPPING.quality.dimensionIds) {
      expect(messages, `应收集 warning ${dimId}`).toContain(`quality-warn:${dimId}`)
      expect(messages, `应收集 info ${dimId}`).toContain(`quality-info:${dimId}`)
    }
    expect(collected).toHaveLength(GATE_MAPPING.quality.dimensionIds.length * 2)
    expect(messages).not.toContain("p0:consistency")
    expect(messages).not.toContain("p0:character_consistency")
    expect(messages).not.toContain("p0:timeline_consistency")
    expect(messages).not.toContain("p0:plot_continuity")
    expect(messages).not.toContain("p0:consistency_mechanical")
    expect(messages).not.toContain("p1:anti_ai")
    expect(messages).not.toContain("p1:slop_explanation")
    expect(messages).not.toContain("other:warning")
    expect(messages).not.toContain("quality-error:consistency_of_voice")
  })
})

describe("S1-B tuili 零容忍阈值激活与 P0/P1 升级阻断矩阵", () => {
  const makeMechanicalTimelineWarning = (): NovelReviewResult => {
    const driftFindings = detectTimelineDrift(
      [{ ref: "character:林默", chapter: 10, referencedChapter: 6 }],
      10,
    )
    const [reviewItem] = toConsistencyReviewResult(driftFindings)
    expect(reviewItem).toBeDefined()
    expect(reviewItem!.type).toBe("consistency_mechanical")
    expect(reviewItem!.severity).toBe("warning")
    expect(reviewItem!.dimensionId).toBe("timeline_consistency")
    return reviewItem!
  }

  it("tuili / mystery / 悬疑题材下，4 类时间线/因果链单条 warning 均触发 P0 升级并进入 collectBlockingIssues", () => {
    const cases: Array<{ label: string; create: () => NovelReviewResult; expectedDim: "timeline_consistency" | "causal_chain" }> = [
      { label: "mechanical timeline_drift (toConsistencyReviewResult)", create: makeMechanicalTimelineWarning, expectedDim: "timeline_consistency" },
      { label: "legacy type='timeline'", create: () => makeFinding("warning", "timeline", "旧别名时间线告警"), expectedDim: "timeline_consistency" },
      { label: "canonical type='timeline_consistency'", create: () => makeFinding("warning", "timeline_consistency", "规范时间线告警"), expectedDim: "timeline_consistency" },
      { label: "canonical type='causal_chain'", create: () => makeFinding("warning", "causal_chain", "因果链断裂告警"), expectedDim: "causal_chain" },
    ]

    for (const genre of ["tuili", "mystery", "悬疑"] as const) {
      for (const tc of cases) {
        const finding = tc.create()
        const gates = buildDecisionGates([finding], 0, false, genre, true)
        expect(gates.consistency.status, `${genre}/${tc.label}`).toBe("failed")
        expect(gates.consistency.verdict, `${genre}/${tc.label}`).toBe("fail")
        expect(gates.consistency.upgraded_warning_dimensions, `${genre}/${tc.label}`).toEqual([tc.expectedDim])
        expect(gates.overall, `${genre}/${tc.label}`).toBe("fail")
        expect(isNonBlockingQualityUpgrade(gates), `${genre}/${tc.label}`).toBe(false)
        expect(decideDraftAdoptionGate(gates, { reviewed: true }), `${genre}/${tc.label}`).toBe("blocked")

        const blocking = collectBlockingIssues(gates)
        expect(blocking, `${genre}/${tc.label}`).toHaveLength(1)
        expect(blocking[0]).toBe(finding)
      }
    }
  })

  it("tuili 混杂多类 P0 告警与硬错误时：只收集命显式阈值的 warning 与全部 error，不误收普通 warning", () => {
    const timelineWarn = makeFinding("warning", "timeline_consistency", "时间线漂移")
    const charWarn = makeFinding("warning", "character_consistency", "普通人设提示")
    const genericWarn = makeFinding("warning", "consistency", "宽口径一致性提示")
    const charError = makeFinding("error", "character_consistency", "人设硬冲突")

    const onlyWarnings = buildDecisionGates([timelineWarn, charWarn, genericWarn], 0, false, "tuili", true)
    expect(onlyWarnings.consistency.status).toBe("failed")
    expect(onlyWarnings.consistency.upgraded_warning_dimensions).toEqual(["timeline_consistency"])
    expect(collectBlockingIssues(onlyWarnings)).toEqual([timelineWarn])

    const mixedWithError = buildDecisionGates([charError, timelineWarn, charWarn], 0, false, "tuili", true)
    expect(mixedWithError.consistency.status).toBe("failed")
    expect(mixedWithError.consistency.upgraded_warning_dimensions).toEqual(["timeline_consistency"])
    expect(collectBlockingIssues(mixedWithError)).toEqual([charError, timelineWarn])

    const manualReview = buildDecisionGates([timelineWarn], 1, true, "tuili", true)
    expect(manualReview.consistency.verdict).toBe("manual_review")
    expect(manualReview.consistency.manual_review_required).toBe(true)
    expect(manualReview.overall).toBe("manual_review")
  })

  it("xuanhuan / 省略 genre 下，P0/P1 warning（即使 >= 3 条）不触发默认阈值 3 升级且不进入 blocking", () => {
    const p0Inputs: NovelReviewResult[][] = [
      [makeMechanicalTimelineWarning()],
      [makeFinding("warning", "timeline", "t-1")],
      [
        makeFinding("warning", "timeline_consistency", "tc-1"),
        makeFinding("warning", "timeline_consistency", "tc-2"),
        makeFinding("warning", "timeline_consistency", "tc-3"),
      ],
      [
        makeFinding("warning", "causal_chain", "cc-1"),
        makeFinding("warning", "causal_chain", "cc-2"),
        makeFinding("warning", "causal_chain", "cc-3"),
      ],
    ]
    const p1ThreeWarnings: NovelReviewResult[] = [
      makeFinding("warning", "slop_explanation", "ai-1"),
      makeFinding("warning", "slop_explanation", "ai-2"),
      makeFinding("warning", "slop_explanation", "ai-3"),
    ]

    for (const genre of ["xuanhuan", undefined] as const) {
      for (const findings of p0Inputs) {
        const gates = buildDecisionGates(findings, 0, false, genre, true)
        expect(gates.consistency.status).toBe("passed")
        expect(gates.consistency.verdict).toBe("warning")
        expect(gates.consistency.upgraded_warning_dimensions).toBeUndefined()
        expect(gates.overall).toBe("warning")
        expect(collectBlockingIssues(gates)).toEqual([])
      }

      const p1Gates = buildDecisionGates(p1ThreeWarnings, 0, false, genre, true)
      expect(p1Gates.anti_ai.status).toBe("passed")
      expect(p1Gates.anti_ai.verdict).toBe("warning")
      expect(p1Gates.anti_ai.upgraded_warning_dimensions).toBeUndefined()
      expect(collectBlockingIssues(p1Gates)).toEqual([])
    }
  })

  it("P2 quality 3 条 warning 升级在 tuili / xuanhuan 下仍严格保持非阻断（collectBlockingIssues === []）", () => {
    const threeQualityWarnings: NovelReviewResult[] = [
      makeFinding("warning", "thrill_density", "q-1"),
      makeFinding("warning", "pacing_tension", "q-2"),
      makeFinding("warning", "reading_power", "q-3"),
    ]
    for (const genre of ["tuili", "xuanhuan", "悬疑"] as const) {
      const gates = buildDecisionGates(threeQualityWarnings, 0, false, genre, true)
      expect(gates.quality.status).toBe("failed")
      expect(gates.quality.upgraded_warning_dimensions).toBeUndefined()
      expect(collectBlockingIssues(gates)).toEqual([])
      expect(isNonBlockingQualityUpgrade(gates)).toBe(true)
      expect(decideDraftAdoptionGate(gates, { reviewed: true })).toBe("passed")
    }

    // 防御守卫：即使手工构造带 upgraded_warning_dimensions 的 quality failed 门，collectBlockingIssues 仍严格忽略 P2 warning
    const forgedQualityGate: DeepChapterDecisionGates = {
      consistency: makeGate({ status: "passed", verdict: "pass" }),
      anti_ai: makeGate({ status: "passed", verdict: "pass" }),
      quality: makeGate({
        status: "failed",
        verdict: "fail",
        findings: threeQualityWarnings,
        upgraded_warning_dimensions: ["thrill_density"],
      }),
      overall: "fail",
    }
    expect(collectBlockingIssues(forgedQualityGate)).toEqual([])
  })
})

describe("STD-004 collectGateBlockingIssues — 单门阻断项收集单一真源", () => {
  it("非 failed 门（pending / passed）恒返回空数组，即使含 error 或 upgraded_warning_dimensions", () => {
    const errFinding = makeFinding("error", "consistency", "一致性硬错")
    const warnFinding = makeFinding("warning", "timeline_consistency", "时间线告警")

    for (const status of ["pending", "passed"] as const) {
      const gate = makeGate({
        status,
        verdict: status === "pending" ? "pending" : "warning",
        findings: [errFinding, warnFinding],
        upgraded_warning_dimensions: ["timeline_consistency"],
      })
      expect(collectGateBlockingIssues(gate, "consistency")).toEqual([])
      expect(collectGateBlockingIssues(gate, "anti_ai")).toEqual([])
      expect(collectGateBlockingIssues(gate, "quality")).toEqual([])
    }
  })

  it("failed 门收集全部 error finding，并过滤普通 warning 与 info", () => {
    const errA = makeFinding("error", "character_consistency", "人设冲突")
    const errB = makeFinding("error", "plot_continuity", "剧情断层")
    const warn = makeFinding("warning", "character_consistency", "轻微语气告警")
    const info = makeFinding("info", "consistency", "提示信息")

    const consistencyGate = makeGate({
      status: "failed",
      verdict: "fail",
      findings: [errA, warn, info, errB],
    })
    expect(collectGateBlockingIssues(consistencyGate, "consistency")).toEqual([errA, errB])

    const qualityErr = makeFinding("error", "quality", "严重结构断裂")
    const qualityWarn = makeFinding("warning", "pacing_tension", "节奏告警")
    const qualityGate = makeGate({
      status: "failed",
      verdict: "fail",
      findings: [qualityWarn, qualityErr],
    })
    expect(collectGateBlockingIssues(qualityGate, "quality")).toEqual([qualityErr])
  })

  it("failed P0/P1 门按 upgraded_warning_dimensions 收集升级 warning（兼容规范维与旧别名），不误收未升级 warning", () => {
    const p0Err = makeFinding("error", "character_consistency", "人设硬错")
    const p0UpgradedCanonical = makeFinding("warning", "timeline_consistency", "规范时间线告警")
    const p0UpgradedAlias = makeFinding("warning", "timeline", "旧别名时间线告警")
    const p0OrdinaryWarn = makeFinding("warning", "character_consistency", "普通人设告警")
    const p0Info = makeFinding("info", "timeline_consistency", "时间线说明")

    const p0Gate = makeGate({
      status: "failed",
      verdict: "fail",
      findings: [p0Err, p0UpgradedCanonical, p0UpgradedAlias, p0OrdinaryWarn, p0Info],
      upgraded_warning_dimensions: ["timeline_consistency"],
    })
    expect(collectGateBlockingIssues(p0Gate, "consistency")).toEqual([
      p0Err,
      p0UpgradedCanonical,
      p0UpgradedAlias,
    ])

    const p1Upgraded = makeFinding("warning", "slop_explanation", "解释腔升级告警")
    const p1Ordinary = makeFinding("warning", "translationese", "普通翻译腔告警")
    const p1Gate = makeGate({
      status: "failed",
      verdict: "fail",
      findings: [p1Upgraded, p1Ordinary],
      upgraded_warning_dimensions: ["slop_explanation"],
    })
    expect(collectGateBlockingIssues(p1Gate, "anti_ai")).toEqual([p1Upgraded])
  })

  it("failed P2 quality 门严格排除所有 warning，即使手工传入 upgraded_warning_dimensions 亦不将其计为阻断项", () => {
    const qualityWarn = makeFinding("warning", "thrill_density", "爽点密度告警")
    const qualityErr = makeFinding("error", "reading_power", "阅读引力硬错")

    const warnOnlyQuality = makeGate({
      status: "failed",
      verdict: "fail",
      findings: [qualityWarn],
      upgraded_warning_dimensions: ["thrill_density"],
    })
    expect(collectGateBlockingIssues(warnOnlyQuality, "quality")).toEqual([])

    const mixedQuality = makeGate({
      status: "failed",
      verdict: "fail",
      findings: [qualityWarn, qualityErr],
      upgraded_warning_dimensions: ["thrill_density"],
    })
    expect(collectGateBlockingIssues(mixedQuality, "quality")).toEqual([qualityErr])
  })
})
