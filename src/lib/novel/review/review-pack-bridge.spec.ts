/**
 * review-pack-bridge.spec.ts — T24 核心四包生产消费桥单元测试
 *
 * 覆盖：
 *   1. `evaluatePreflightWithCorePacks` 将 `anti-ai-mech` 细粒度维度投影至 `orderedFindings` / `extraAntiAiFindings`；
 *   2. 对旧路径已覆盖的 `behavioral_repetition` / `slop_mechanical` 按 `dimensionId` 去重，零重复告警；
 *   3. `t19-*` 单因子统计告警以结构化 `NovelReviewResult` 暴露在 `diagnosticFindings`（跨模态协同由 `slop-tier3` 进主结果）；
 *   4. P0 Consistency 阻断严格短路 P1 Anti-AI；
 *   5. `evaluatePostReviewWithCorePacks` 消费 `sixDimResults` 并暴露 9 条 `quality-feature-diagnostics` info 诊断，不污染主结果；
 *   6. `summarizeRuleStackEvaluation` 正确汇总规则栈摘要与质量诊断。
 *
 * @license MIT © Niko Buddy
 */

import { describe, expect, it } from "vitest"
import {
  evaluatePostReviewWithCorePacks,
  evaluatePreflightWithCorePacks,
  summarizeRuleStackEvaluation,
} from "./review-pack-bridge"
import type { AntiAiPoolLike } from "../packs/anti-ai-mech-pack"
import type { AntiAiAnalysisReport } from "../de-ai/anti-ai-candidate-pool"
import type { DimensionReviewResult } from "./dimension-review-adapter"
import type { NovelReviewResult } from "./review-adapter"

function makeDimResult(
  key: "thrill" | "pacing" | "pull",
  score = 8.8,
): DimensionReviewResult {
  return {
    dimensionKey: key,
    score,
    status: "pass",
    summary: `${key} 表现稳定`,
    thinking: "",
    issues: [],
  }
}

describe("review-pack-bridge (T24 核心规则包生产消费桥)", () => {
  it("将 anti-ai-mech 细粒度维度携带精确 dimensionId 投影进 orderedFindings，并对旧路径维度去重", () => {
    const aiHeavyText = [
      "说白了，这一切原因在于他低估了对手，换句话说，这意味着局势彻底逆转。",
      "综上所述，毫无疑问，不难发现总而言之这已是必然结局。",
      "他心中五味杂陈，内心无比煎熬，百感交集地感到一阵不安。",
      "与此同时，就在这时，紧接着话音刚落，他转眼间又做出反应。",
      "作为一名冷静的观察者，在某种程度上他做出了一个令人印象深刻的决定。",
      "陈玄握紧拳头。陈玄又握紧拳头。陈玄第三次握紧拳头。陈玄第四次握紧拳头。",
    ].join("\n")

    const legacyBehavior: NovelReviewResult = {
      severity: "warning",
      type: "behavioral_repetition",
      dimensionId: "behavioral_repetition",
      message: "角色「陈玄」动作「握紧拳头」连续重复 4 次",
      evidence: "陈玄握紧拳头",
      relatedMemory: "",
      suggestion: "替换为不同动作描写",
    }

    const res = evaluatePreflightWithCorePacks({
      chapterContent: aiHeavyText,
      p0Results: [],
      slopBlocking: [],
      behaviorReview: [legacyBehavior],
      antiAiMode: "warn",
      characterNames: ["陈玄"],
    })

    const dims = res.evaluation.orderedFindings.map((f) => f.dimensionId)
    expect(dims).toContain("slop_explanation")
    expect(dims).toContain("slop_summary")
    expect(dims).toContain("slop_emotion_abstract")
    expect(dims).toContain("formulaic_transition")
    expect(dims).toContain("translationese")
    // behavioral_repetition 已由 legacyBehavior 覆盖，不得重复投影
    expect(dims.filter((d) => d === "behavioral_repetition")).toHaveLength(1)
    expect(res.extraAntiAiFindings.some((f) => f.dimensionId === "behavioral_repetition")).toBe(false)
    expect(res.extraAntiAiFindings.some((f) => f.dimensionId === "slop_explanation")).toBe(true)
  })

  it("t19-* 单因子统计告警结构化投影至 diagnosticFindings，跨模态协同阻断经 slop-tier3 进主 findings", () => {
    const poolWarnOnly: AntiAiPoolLike = {
      analyze: (): AntiAiAnalysisReport => ({
        factors: [
          { factor: "nGramOverlap", value: 0.35, threshold: 0.3, warn: true, description: "n-gram 偏高" },
          { factor: "paragraphLengthDist", value: 0.12, threshold: 0.25, warn: true, description: "段长 CV 偏低" },
        ],
        hasWarnings: true,
        warningCount: 2,
        summary: "warn",
        calibrationSource: "synthetic-degraded",
      }),
    }

    const warnOnly = evaluatePreflightWithCorePacks({
      chapterContent: "主角推开青石院门，雨水顺着檐角滴落。\n\n院中灯火未灭，旧账册仍摊在案前。",
      p0Results: [],
      slopBlocking: [],
      behaviorReview: [],
      antiAiMode: "block",
      antiAiPool: poolWarnOnly,
    })

    expect(warnOnly.evaluation.orderedFindings).toEqual([])
    expect(warnOnly.evaluation.diagnosticFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          dimensionId: "statistical_ai_signature",
          evidence: "anti-ai-mech-pack:anti-ai-mech.t19-ngram-overlap（零 LLM）",
        }),
        expect.objectContaining({
          severity: "warning",
          dimensionId: "statistical_ai_signature",
          evidence: "anti-ai-mech-pack:anti-ai-mech.t19-paragraph-distribution（零 LLM）",
        }),
      ]),
    )

    // 极端自复读单因子 → slop-tier3 升级为阻断，直接进入 orderedFindings + extraCompositeAntiAiFindings
    const poolExtreme: AntiAiPoolLike = {
      analyze: (): AntiAiAnalysisReport => ({
        factors: [
          { factor: "selfRepetition", value: 0.82, threshold: 0.28, warn: true, description: "极端章内复读" },
        ],
        hasWarnings: true,
        warningCount: 1,
        summary: "extreme",
        calibrationSource: "synthetic-degraded",
      }),
    }
    const blocked = evaluatePreflightWithCorePacks({
      chapterContent: "他转身看向长街尽头，雾气弥漫在青石路面上。",
      p0Results: [],
      slopBlocking: [],
      behaviorReview: [],
      antiAiMode: "block",
      antiAiPool: poolExtreme,
    })
    expect(blocked.extraCompositeAntiAiFindings).toHaveLength(1)
    expect(blocked.extraCompositeAntiAiFindings[0]).toMatchObject({
      severity: "error",
      dimensionId: "slop_mechanical",
    })
    expect(blocked.evaluation.orderedFindings).toContainEqual(blocked.extraCompositeAntiAiFindings[0])
  })

  it("P0 Consistency 失败严格短路 P1 Anti-AI，不泄露细粒度反 AI 告警", () => {
    const p0Error: NovelReviewResult = {
      severity: "error",
      type: "character_consistency",
      dimensionId: "character_consistency",
      message: "已故角色再次无说明登场",
      evidence: "林墨推门而入",
      relatedMemory: "chapter-1",
      suggestion: "删除或解释复活机制",
    }

    const res = evaluatePreflightWithCorePacks({
      chapterContent: "说白了，这意味着他早已预料到一切；综上所述，毫无疑问这是必然结果。",
      p0Results: [p0Error],
      slopBlocking: [],
      behaviorReview: [],
      antiAiMode: "block",
    })

    expect(res.evaluation.stackResult.shortCircuited).toBe(true)
    expect(res.evaluation.stackResult.shortCircuitGate).toBe("consistency")
    expect(res.extraAntiAiFindings).toEqual([])
    expect(res.evaluation.orderedFindings).toEqual([p0Error])
  })

  it("evaluatePostReviewWithCorePacks 消费 sixDimResults 并经 diagnosticFindings + summarizeRuleStackEvaluation 暴露 9 条 Quality 特征诊断", () => {
    const richChapter = [
      "主角推开门，祠堂檐下滴着冷雨，青石阶上泛着铁锈腥气与微光。",
      "「令牌还在暗桩手里？」他攥紧铁剑，指节发冷，声音嘶哑。",
      "窗外夜色沉沉，炉火只剩一点余温，案前账册与官印静静摆在阴影里。",
    ].join("\n\n")

    const llmFinding: NovelReviewResult = {
      severity: "warning",
      type: "translationese",
      message: "轻微译制腔",
      evidence: "作为一名剑客",
      relatedMemory: "",
      suggestion: "改为自然中文表达",
    }

    const postEval = evaluatePostReviewWithCorePacks({
      chapterContent: richChapter,
      combinedFindings: [llmFinding],
      gateOverrides: [undefined],
      llmFindings: [llmFinding],
      sixDimResults: {
        thrill: makeDimResult("thrill"),
        pacing: makeDimResult("pacing"),
        pull: makeDimResult("pull"),
      },
    })

    // 主结果不被 info 特征诊断污染
    expect(postEval.orderedFindings).toEqual([llmFinding])
    expect(postEval.diagnosticFindings).toHaveLength(9)
    expect(postEval.diagnosticFindings!.every((d) => d.severity === "info")).toBe(true)
    expect(
      postEval.stackResult.allFindings.some((f) => f.ruleId === "six-dim.thrill" && f.dimensionId === "thrill_density"),
    ).toBe(true)
    expect(
      postEval.stackResult.allFindings.some((f) => f.ruleId === "six-dim.pacing" && f.dimensionId === "pacing_tension"),
    ).toBe(true)
    expect(
      postEval.stackResult.allFindings.some((f) => f.ruleId === "six-dim.pull" && f.dimensionId === "reading_power"),
    ).toBe(true)

    const { summary, qualityDiagnostics } = summarizeRuleStackEvaluation(
      postEval.stackResult,
      postEval.diagnosticFindings,
    )
    expect(summary.shortCircuited).toBe(false)
    expect(summary.verdicts.quality).toBe("pass")
    expect(summary.qualityDiagnosticCount).toBe(9)
    expect(qualityDiagnostics).toHaveLength(9)

    // 不传 preProjectedDiagnostics 时直接从 stackResult.allFindings 兜底提取质量诊断
    const fallbackSummary = summarizeRuleStackEvaluation(postEval.stackResult)
    expect(fallbackSummary.qualityDiagnostics).toHaveLength(9)
    expect(fallbackSummary.summary.qualityDiagnosticCount).toBe(9)
  })

  it("覆盖 slop_mechanical 去重、t19-sentence-entropy 去重、antiAiMode=off 与 P0 阻断映射分支", () => {
    const slopLegacy: NovelReviewResult = {
      severity: "error",
      type: "slop_mechanical",
      dimensionId: "slop_mechanical",
      message: "已有 slop 机械告警",
      evidence: "片段",
      relatedMemory: "",
      suggestion: "改写",
    }
    const poolWithEntropy: AntiAiPoolLike = {
      analyze: (): AntiAiAnalysisReport => ({
        factors: [
          { factor: "sentenceEntropy", value: 0.1, threshold: 0.4, warn: true, description: "句熵偏低" },
          { factor: "nGramOverlap", value: 0.45, threshold: 0.3, warn: true, description: "重复偏高" },
        ],
        hasWarnings: true,
        warningCount: 2,
        summary: "warn",
        calibrationSource: "calibrated",
      }),
    }
    const dedupRes = evaluatePreflightWithCorePacks({
      chapterContent: "说白了，综上所述，他心中五味杂陈。与此同时，作为一名冷静的观察者，他微微一笑。",
      p0Results: [],
      slopBlocking: [slopLegacy],
      behaviorReview: [],
      antiAiMode: "block",
      antiAiPool: poolWithEntropy,
    })
    expect(dedupRes.evaluation.orderedFindings.some((f) => f.dimensionId === "slop_mechanical")).toBe(true)

    const offRes = evaluatePreflightWithCorePacks({
      chapterContent: "说白了，综上所述，他心中五味杂陈。",
      p0Results: [{
        severity: "error",
        type: "timeline_drift",
        message: "时间线矛盾",
        evidence: "第1段",
        relatedMemory: "",
        suggestion: "修正时间线",
      }],
      slopBlocking: [],
      behaviorReview: [],
      antiAiMode: "off",
    })
    expect(offRes.evaluation.stackResult.shortCircuited).toBe(true)
    expect(offRes.extraAntiAiFindings).toEqual([])
  })

  it("AI-P2: evaluatePostReviewWithCorePacks 将可选 genre 透传至 composeCoreRulePacks 与质量六维诊断", () => {
    const scifiText = "穿梭机驶离停机坪，工程师校准曲率星门与量子密钥，生态穹顶下闪过冷白光。"
    const withGenre = evaluatePostReviewWithCorePacks({
      chapterContent: scifiText,
      combinedFindings: [],
      gateOverrides: [],
      llmFindings: [],
      genre: "科幻",
    })
    const withoutGenre = evaluatePostReviewWithCorePacks({
      chapterContent: scifiText,
      combinedFindings: [],
      gateOverrides: [],
      llmFindings: [],
    })

    const extractAnchorCount = (findings: ReadonlyArray<{ ruleId: string; message: string }>): number => {
      const hit = findings.find((f) => f.ruleId === "quality-feature.worldbuilding-immersion")
      expect(hit).toBeDefined()
      const m = hit!.message.match(/(\d+)\s*处/)
      expect(m).not.toBeNull()
      return Number(m![1])
    }

    const countWithGenre = extractAnchorCount(withGenre.stackResult.allFindings)
    const countWithoutGenre = extractAnchorCount(withoutGenre.stackResult.allFindings)
    expect(countWithGenre).toBeGreaterThanOrEqual(3)
    expect(countWithGenre).toBeGreaterThan(countWithoutGenre)
  })
})
