import { describe, expect, it } from "vitest"
import {
  buildDecisionGates,
  collectBlockingIssues,
  isNonBlockingQualityUpgrade,
  type DeepChapterDecisionGates,
} from "../chapter/deep-chapter-decision-gates"
import type { NovelReviewResult } from "./review-adapter"
import {
  countGateBlockingIssues,
  evaluateRevisionVerdictGuard,
  type RevisionVerdictSnapshot,
} from "./revision-verdict-guard"

function finding(
  type: string,
  severity: "error" | "warning" | "info",
  message = `${type}-${severity}`,
): NovelReviewResult {
  return {
    type,
    severity,
    message,
    evidence: "",
    relatedMemory: "",
    suggestion: "",
  }
}

function makeSnapshot(
  findings: NovelReviewResult[],
  options: {
    genre?: string
    properNounInvariant?: boolean
    metaLeakDetected?: boolean
  } = {},
): RevisionVerdictSnapshot {
  const gates: DeepChapterDecisionGates = buildDecisionGates(
    findings,
    0,
    false,
    options.genre,
    true,
  )
  const blockingCount = collectBlockingIssues(gates).length
  return {
    gates,
    blockingCount,
    ...(options.properNounInvariant !== undefined ? { properNounInvariant: options.properNounInvariant } : {}),
    ...(options.metaLeakDetected !== undefined ? { metaLeakDetected: options.metaLeakDetected } : {}),
  }
}

describe("evaluateRevisionVerdictGuard (P0 > P1 > P2)", () => {
  it("P0 守卫：afterParseFailed / properNounInvariant=false / metaLeakDetected=true 立即否决", () => {
    const clean = makeSnapshot([])

    const parseFail = evaluateRevisionVerdictGuard(clean, clean, { afterParseFailed: true })
    expect(parseFail.worsened).toBe(true)
    expect(parseFail.code).toBe("revision_worsened_verdict")
    expect(parseFail.violatedTier).toBe("P0_consistency")

    const nounBroken = evaluateRevisionVerdictGuard(
      clean,
      makeSnapshot([], { properNounInvariant: false }),
    )
    expect(nounBroken.worsened).toBe(true)
    expect(nounBroken.violatedTier).toBe("P0_consistency")

    const metaLeak = evaluateRevisionVerdictGuard(
      clean,
      makeSnapshot([], { metaLeakDetected: true }),
    )
    expect(metaLeak.worsened).toBe(true)
    expect(metaLeak.violatedTier).toBe("P0_consistency")
  })

  it("P0 守卫：一致性由 passed 退化为 failed 或 error 计数增加，即使 P2 质量改善也不放行", () => {
    const before = makeSnapshot([
      finding("quality", "error", "原有质量错误1"),
      finding("quality", "error", "原有质量错误2"),
    ])
    const afterStatusRegressed = makeSnapshot([
      finding("consistency", "error", "新增时间线冲突"),
    ])

    const res1 = evaluateRevisionVerdictGuard(before, afterStatusRegressed)
    expect(res1.worsened).toBe(true)
    expect(res1.code).toBe("revision_worsened_verdict")
    expect(res1.violatedTier).toBe("P0_consistency")

    const beforeWith1P0 = makeSnapshot([finding("consistency", "error", "矛盾1")])
    const afterWith2P0 = makeSnapshot([
      finding("consistency", "error", "矛盾1"),
      finding("consistency", "error", "矛盾2"),
    ])
    const res2 = evaluateRevisionVerdictGuard(beforeWith1P0, afterWith2P0)
    expect(res2.worsened).toBe(true)
    expect(res2.violatedTier).toBe("P0_consistency")
  })

  it("P1 守卫：P0 未净改善时 Anti-AI passed->failed 或 error 增加触发退化；P2 改善不可掩盖 P1 退化", () => {
    const before = makeSnapshot([finding("quality", "error", "修前质量问题")])
    const after = makeSnapshot([finding("anti_ai", "error", "新增 AI 套话阻断")])

    const res = evaluateRevisionVerdictGuard(before, after)
    expect(res.worsened).toBe(true)
    expect(res.code).toBe("revision_worsened_verdict")
    expect(res.violatedTier).toBe("P1_anti_ai")
  })

  it("P0 > P1 优先级：当返修净降低 P0 error 时，允许保留 P0 修复而不被 P1 新增回退", () => {
    const before = makeSnapshot([finding("consistency", "error", "原 P0 阻断")])
    const after = makeSnapshot([finding("anti_ai", "error", "残余 P1 表达瑕疵")])

    const res = evaluateRevisionVerdictGuard(before, after)
    expect(res.worsened).toBe(false)
    expect(res.code).toBeNull()
    expect(res.violatedTier).toBeNull()
  })

  it("P2 豁免：纯题材 quality warning 升级（isNonBlockingQualityUpgrade=true）不判退化", () => {
    const before = makeSnapshot([])
    // DEFAULT_UPGRADE_THRESHOLD = 3：当传 genre 且 quality 门累计 3 个 warning（无 error）时触发题材升级
    const after = makeSnapshot(
      [
        finding("quality", "warning", "节奏可再紧凑"),
        finding("thrill", "warning", "爽点兑现偏缓"),
        finding("pacing", "warning", "中段张力略平"),
      ],
      { genre: "玄幻" },
    )
    expect(isNonBlockingQualityUpgrade(after.gates)).toBe(true)

    const res = evaluateRevisionVerdictGuard(before, after)
    expect(res.worsened).toBe(false)
    expect(res.code).toBeNull()
    expect(res.violatedTier).toBeNull()
  })

  it("P2 守卫：P0/P1 未改善时新增纯 quality error 触发 P2_quality 退化拦截", () => {
    const before = makeSnapshot([])
    const after = makeSnapshot([finding("quality", "error", "新增严重叙事断层")])

    const res = evaluateRevisionVerdictGuard(before, after)
    expect(res.worsened).toBe(true)
    expect(res.code).toBe("revision_worsened_verdict")
    expect(res.violatedTier).toBe("P2_quality")
  })

  it("S1-C P0 阻断计数守卫：tuili 零误差但 timeline_consistency 升级告警由 1 增至 2 时触发 P0_consistency 回滚", () => {
    const before = makeSnapshot(
      [finding("timeline_consistency", "warning", "时间线偏移-1")],
      { genre: "tuili" },
    )
    const after = makeSnapshot(
      [
        finding("timeline_consistency", "warning", "时间线偏移-1"),
        finding("timeline_consistency", "warning", "时间线偏移-2"),
      ],
      { genre: "tuili" },
    )

    expect(before.gates.consistency.findings.filter((f) => f.severity === "error")).toHaveLength(0)
    expect(after.gates.consistency.findings.filter((f) => f.severity === "error")).toHaveLength(0)
    expect(countGateBlockingIssues(before.gates.consistency, "consistency")).toBe(1)
    expect(countGateBlockingIssues(after.gates.consistency, "consistency")).toBe(2)

    const res = evaluateRevisionVerdictGuard(before, after)
    expect(res.worsened).toBe(true)
    expect(res.code).toBe("revision_worsened_verdict")
    expect(res.violatedTier).toBe("P0_consistency")

    // 对照 1：tuili 升级告警从 2 降至 1（P0 阻断净改善）时，允许优先保留 P0 改善而不被 P1 新增回退
    const improvedP0WithP1 = makeSnapshot(
      [
        finding("timeline_consistency", "warning", "时间线偏移-1"),
        finding("anti_ai", "error", "残留 AI 表达"),
      ],
      { genre: "tuili" },
    )
    const improvedRes = evaluateRevisionVerdictGuard(after, improvedP0WithP1)
    expect(improvedRes.worsened).toBe(false)
    expect(improvedRes.violatedTier).toBeNull()

    // 对照 2：仅新增未注册升级阈值的普通 P0 warning（character_consistency）不误计为阻断增量
    const withNonUpgradedWarn = makeSnapshot(
      [
        finding("timeline_consistency", "warning", "时间线偏移-1"),
        finding("character_consistency", "warning", "普通角色语气提示"),
      ],
      { genre: "tuili" },
    )
    expect(countGateBlockingIssues(withNonUpgradedWarn.gates.consistency, "consistency")).toBe(1)
    expect(evaluateRevisionVerdictGuard(before, withNonUpgradedWarn).worsened).toBe(false)

    // 对照 3：P2 quality 3 条 warning 升级不计入阻断计数
    const qualityUpgraded = makeSnapshot(
      [
        finding("quality", "warning", "节奏-1"),
        finding("thrill", "warning", "爽点-2"),
        finding("pacing", "warning", "张力-3"),
      ],
      { genre: "tuili" },
    )
    expect(countGateBlockingIssues(qualityUpgraded.gates.quality, "quality")).toBe(0)
  })

  it("P1 守卫细化：failed->failed 误差增加、升级告警阻断增加与 failed->passed 净改善豁免 P2 新增", () => {
    // 1. P1 failed -> failed 且 error 计数 1 -> 2
    const before1 = makeSnapshot([finding("anti_ai", "error", "套话-1")])
    const after2 = makeSnapshot([
      finding("anti_ai", "error", "套话-1"),
      finding("anti_ai", "error", "套话-2"),
    ])
    const errIncRes = evaluateRevisionVerdictGuard(before1, after2)
    expect(errIncRes.worsened).toBe(true)
    expect(errIncRes.violatedTier).toBe("P1_anti_ai")
    expect(errIncRes.reason).toContain("error 计数增加")

    // 2. P1 failed -> failed 且 0 error 但升级告警阻断计数 1 -> 2
    const baseClean = makeSnapshot([])
    const beforeWarnBlocking: RevisionVerdictSnapshot = {
      gates: {
        ...baseClean.gates,
        anti_ai: {
          status: "failed",
          verdict: "fail",
          findings: [finding("de_ai_residual", "warning", "AI 残留-1")],
          repair_suggestions: [],
          retry_count: 0,
          upgraded_warning_dimensions: ["de_ai_residual"],
        },
        overall: "fail",
      },
      blockingCount: 1,
    }
    const afterWarnBlocking: RevisionVerdictSnapshot = {
      gates: {
        ...baseClean.gates,
        anti_ai: {
          status: "failed",
          verdict: "fail",
          findings: [
            finding("de_ai_residual", "warning", "AI 残留-1"),
            finding("de_ai_residual", "warning", "AI 残留-2"),
          ],
          repair_suggestions: [],
          retry_count: 0,
          upgraded_warning_dimensions: ["de_ai_residual"],
        },
        overall: "fail",
      },
      blockingCount: 2,
    }
    const blockIncRes = evaluateRevisionVerdictGuard(beforeWarnBlocking, afterWarnBlocking)
    expect(blockIncRes.worsened).toBe(true)
    expect(blockIncRes.violatedTier).toBe("P1_anti_ai")
    expect(blockIncRes.reason).toContain("阻断项计数增加")

    // 3. P1 零 error/零阻断但状态 failed -> passed（净改善），允许保留而不被 P2 quality error 回退
    const beforeP1FailedStatus: RevisionVerdictSnapshot = {
      gates: {
        ...baseClean.gates,
        anti_ai: {
          status: "failed",
          verdict: "fail",
          findings: [],
          repair_suggestions: [],
          retry_count: 0,
        },
        overall: "fail",
      },
      blockingCount: 0,
    }
    const afterP1PassedWithP2Error = makeSnapshot([finding("quality", "error", "P2 节奏问题")])
    const p1ImprovedRes = evaluateRevisionVerdictGuard(beforeP1FailedStatus, afterP1PassedWithP2Error)
    expect(p1ImprovedRes.worsened).toBe(false)
    expect(p1ImprovedRes.violatedTier).toBeNull()
  })
})
