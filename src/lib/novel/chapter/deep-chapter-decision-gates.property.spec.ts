/**
 * deep-chapter-decision-gates.property.spec.ts — D1.2 门控优先级属性测试与全组合验证
 *
 * 严格证明系统硬不变量：
 *   1. Consistency(P0) > Anti-AI(P1) > Quality(P2)：任何 Quality 满绿/升级都绝不覆盖 Consistency/Anti-AI 失败；
 *   2. 一致性（P0）或反 AI（P1）任一出现 error 时，`decideDraftAdoptionGate` 永远不得返回 `"passed"`；
 *   3. `isNonBlockingQualityUpgrade` 仅在 P0 passed ∧ P1 passed ∧ P2 仅因 warning 升级（无 error）时成立；
 *   4. 6-dim 审查失败或核心维失败时，绝不返回 `"passed"`；
 *   5. 500 组确定性随机种子全组合（跨题材、跨严重度、跨 partial/manualReview/sixDim 状态）零反例。
 */
import { describe, expect, it } from "vitest"
import {
  buildDecisionGates,
  collectBlockingIssues,
  decideDraftAdoptionGate,
  isNonBlockingQualityUpgrade,
  resolveOverallVerdict,
  type SixDimStatus,
} from "./deep-chapter-decision-gates"
import type { NovelReviewResult } from "../review/review-adapter"

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const CONSISTENCY_TYPES = ["consistency", "continuity", "timeline", "character", "world_rule"] as const
const ANTI_AI_TYPES = ["anti_ai", "ai_trace", "mechanical_slop", "t19_ngram_overlap"] as const
const QUALITY_TYPES = ["quality", "pacing", "thrill", "pull", "plot", "dialogue"] as const
const GENRES = [undefined, "xuanhuan", "xianxia", "urban", "mystery", "scifi", "history"] as const
const SEVERITIES: Array<NovelReviewResult["severity"]> = ["info", "warning", "error"]
const SIX_DIM_STATUSES: Array<SixDimStatus | undefined> = [undefined, "complete", "partial_failed", "failed", "skipped"]

function makeFinding(
  type: string,
  severity: NovelReviewResult["severity"],
  idx: number,
): NovelReviewResult {
  return {
    type,
    severity,
    message: `finding-${type}-${severity}-${idx}`,
    evidence: `excerpt-${idx}`,
    relatedMemory: "",
    suggestion: `fix-${idx}`,
  }
}

describe("Decision Gates Priority Property Tests: Consistency(P0) > Anti-AI(P1) > Quality(P2)", () => {
  it("exhaustive Cartesian matrix across P0/P1/P2 error/warning/clean combinations", () => {
    const states = ["clean", "warning", "error"] as const
    const bools = [false, true] as const

    for (const p0 of states) {
      for (const p1 of states) {
        for (const p2 of states) {
          for (const manualReview of bools) {
            for (const partial of bools) {
              const findings: NovelReviewResult[] = []
              if (p0 !== "clean") findings.push(makeFinding("consistency", p0, 1))
              if (p1 !== "clean") findings.push(makeFinding("anti_ai", p1, 2))
              if (p2 !== "clean") findings.push(makeFinding("quality", p2, 3))

              const gates = buildDecisionGates(findings, 0, manualReview, "xuanhuan", true)
              const adoption = decideDraftAdoptionGate(gates, {
                reviewed: true,
                manualReviewRequired: manualReview,
                partial,
              })

              // Invariant 1: partial ALWAYS wins -> "partial"
              if (partial) {
                expect(adoption).toBe("partial")
                continue
              }

              // Invariant 2: manualReview ALWAYS blocks auto-pass -> "manual_review"
              if (manualReview) {
                expect(adoption).toBe("manual_review")
                continue
              }

              // Invariant 3: P0 Consistency error is NEVER overridden by P1/P2 clean
              if (p0 === "error") {
                expect(gates.consistency.status).toBe("failed")
                expect(gates.overall).toBe("fail")
                expect(adoption).toBe("blocked")
                expect(isNonBlockingQualityUpgrade(gates)).toBe(false)
                continue
              }

              // Invariant 4: P1 Anti-AI error is NEVER overridden by P2 Quality clean
              if (p1 === "error") {
                expect(gates.anti_ai.status).toBe("failed")
                expect(gates.overall).toBe("fail")
                expect(adoption).toBe("blocked")
                expect(isNonBlockingQualityUpgrade(gates)).toBe(false)
                continue
              }

              // Invariant 5: P2 Quality error does NOT block adoption by default (P0 > P1 > P2);
              // only explicit strictQualityBlocking=true blocks adoption.
              if (p2 === "error") {
                expect(gates.quality.status).toBe("failed")
                expect(adoption).toBe("passed")
                expect(
                  decideDraftAdoptionGate(gates, {
                    reviewed: true,
                    manualReviewRequired: manualReview,
                    partial,
                    strictQualityBlocking: true,
                  }),
                ).toBe("blocked")
                expect(isNonBlockingQualityUpgrade(gates)).toBe(false)
                continue
              }

              // Otherwise all 3 gates passed (possibly with warnings)
              expect(adoption).toBe("passed")
            }
          }
        }
      }
    }
  })

  it("500 deterministic randomized fuzz seeds preserve all P0 > P1 > P2 & fail-closed invariants", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const rand = mulberry32(seed)
      const count = Math.floor(rand() * 14)
      const findings: NovelReviewResult[] = []

      for (let i = 0; i < count; i++) {
        const bucket = rand()
        const type =
          bucket < 0.34
            ? CONSISTENCY_TYPES[Math.floor(rand() * CONSISTENCY_TYPES.length)]
            : bucket < 0.67
              ? ANTI_AI_TYPES[Math.floor(rand() * ANTI_AI_TYPES.length)]
              : QUALITY_TYPES[Math.floor(rand() * QUALITY_TYPES.length)]
        const severity = SEVERITIES[Math.floor(rand() * SEVERITIES.length)]
        findings.push(makeFinding(type, severity, i))
      }

      const genre = GENRES[Math.floor(rand() * GENRES.length)]
      const manualReviewRequired = rand() < 0.15
      const semanticReviewCompleted = rand() > 0.1
      const partial = rand() < 0.1
      const reviewed = rand() > 0.1
      const sixDimStatus = SIX_DIM_STATUSES[Math.floor(rand() * SIX_DIM_STATUSES.length)]
      const sixDimCoreFailed = rand() < 0.12

      const gates = buildDecisionGates(
        findings,
        Math.floor(rand() * 3),
        manualReviewRequired,
        genre,
        semanticReviewCompleted,
        sixDimStatus !== undefined || sixDimCoreFailed
          ? { status: sixDimStatus, coreFailed: sixDimCoreFailed }
          : undefined,
      )

      const adoption = decideDraftAdoptionGate(gates, {
        reviewed,
        manualReviewRequired,
        partial,
        sixDimStatus,
        sixDimCoreFailed,
      })

      // Invariant A: Consistency failure ALWAYS prevents adoption === "passed"
      if (gates.consistency.status === "failed") {
        expect(adoption).not.toBe("passed")
        expect(isNonBlockingQualityUpgrade(gates)).toBe(false)
        expect(collectBlockingIssues(gates).length).toBeGreaterThan(0)
      }

      // Invariant B: Anti-AI failure ALWAYS prevents adoption === "passed"
      if (gates.anti_ai.status === "failed") {
        expect(adoption).not.toBe("passed")
        expect(isNonBlockingQualityUpgrade(gates)).toBe(false)
        expect(collectBlockingIssues(gates).length).toBeGreaterThan(0)
      }

      // Invariant C: Quality error only blocks adoption when explicit strictQualityBlocking=true;
      // default policy keeps P2 advisory so it never blocks adoption when P0 & P1 passed.
      if (gates.quality.findings.some((f) => f.severity === "error")) {
        expect(gates.quality.status).toBe("failed")
        expect(isNonBlockingQualityUpgrade(gates)).toBe(false)
        const strictAdoption = decideDraftAdoptionGate(gates, {
          reviewed,
          manualReviewRequired,
          partial,
          sixDimStatus,
          sixDimCoreFailed,
          strictQualityBlocking: true,
        })
        expect(strictAdoption).not.toBe("passed")
      }

      // Invariant D: Quality warning-only upgrade NEVER marks P0 or P1 as passed when they failed,
      // and when P0 & P1 are passed + reviewed + healthy 6-dim, it stays non-blocking.
      if (isNonBlockingQualityUpgrade(gates)) {
        expect(gates.consistency.status).toBe("passed")
        expect(gates.anti_ai.status).toBe("passed")
        expect(gates.quality.findings.some((f) => f.severity === "error")).toBe(false)
      }

      // Invariant E: Unreviewed, partial, manualReview, 6-dim failed, or core-dim failed NEVER passes
      if (!reviewed || partial || manualReviewRequired || sixDimStatus === "failed" || sixDimCoreFailed) {
        expect(adoption).not.toBe("passed")
      }

      // Invariant F: Overall verdict consistency with resolveOverallVerdict when semantic review completed
      if (semanticReviewCompleted) {
        expect(gates.overall).toBe(resolveOverallVerdict(gates, manualReviewRequired))
      }
    }
  })

  it("Quality warning upgrade never overrides Consistency failure even under high warning counts", () => {
    const findings: NovelReviewResult[] = [
      makeFinding("consistency", "error", 0),
      makeFinding("quality", "warning", 1),
      makeFinding("quality", "warning", 2),
      makeFinding("quality", "warning", 3),
      makeFinding("quality", "warning", 4),
    ]
    const gates = buildDecisionGates(findings, 0, false, "xuanhuan", true)
    expect(gates.consistency.status).toBe("failed")
    expect(gates.quality.status).toBe("failed")
    expect(isNonBlockingQualityUpgrade(gates)).toBe(false)
    expect(decideDraftAdoptionGate(gates, { reviewed: true })).toBe("blocked")
  })
})
