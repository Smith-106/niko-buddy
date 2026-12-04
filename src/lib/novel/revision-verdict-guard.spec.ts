import { describe, expect, it } from "vitest"
import {
  buildDecisionGates,
  isNonBlockingQualityUpgrade,
  type DeepChapterDecisionGates,
} from "./deep-chapter-decision-gates"
import type { NovelReviewResult } from "./review-adapter"
import {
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
  const blockingCount = findings.filter((item) => item.severity === "error").length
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
})
