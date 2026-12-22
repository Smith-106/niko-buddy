/**
 * audit-37dim-wiring.spec.ts — 37 维审核引擎全维代码级真接线覆盖率守护单测
 *
 * 实证验证 `audit-taxonomy.ts` 注册的全部 37 维（15 Consistency + 10 Anti-AI + 12 Quality）
 * 均已接入真实确定性检测器或 T24 核心规则包，并能经 `composeCoreRulePacks` + `combinePacks` +
 * `runRuleStack` 真实产出带规范 `AuditDimensionId` 与对应 `GateKey` 的 `RuleFinding`：
 *   - Consistency: 15/15 维全代码级覆盖
 *   - Anti-AI:     10/10 维机械层 + LLM 投影层双覆盖
 *   - Quality:     12/12 维六维投影 + 共享特征零 LLM 诊断全覆盖（特征诊断恒 info 非阻断）
 */
import { describe, expect, it } from "vitest"
import {
  ALL_AUDIT_DIMENSION_IDS,
  GATE_MAPPING,
  getGateForDimension,
  type AuditDimensionId,
} from "./audit-taxonomy"
import {
  detectForeshadowingConfiscation,
  detectKnowledgeLeak,
  detectLostItem,
} from "./deterministic-continuity-engine"
import { combinePacks, runRuleStack } from "../governance/rule-stack"
import { ANTI_AI_LLM_TYPE_TO_DIM, createAntiAiLlmPack } from "../packs/anti-ai-llm-pack"
import { createAntiAiMechPack, type AntiAiPoolLike } from "../packs/anti-ai-mech-pack"
import { createContinuityPack } from "../packs/continuity-pack"
import {
  evaluatePostReviewWithCorePacks,
  evaluatePreflightWithCorePacks,
  summarizeRuleStackEvaluation,
} from "./review-pack-bridge"
import { composeCoreRulePacks, precomputeTextFeatures } from "../packs/shared-text-features"
import type { DimensionReviewResult, SixReviewDimensionKey } from "./dimension-review-adapter"
import type { AntiAiAnalysisReport } from "../de-ai/anti-ai-candidate-pool"

function makeDimResult(key: SixReviewDimensionKey): DimensionReviewResult {
  return {
    dimensionKey: key,
    score: 8.2,
    status: "pass",
    summary: `${key} 通过`,
    thinking: "",
    issues: [],
  }
}

describe("37 维审核引擎全维代码级真接线覆盖守护 (15 Consistency + 10 Anti-AI + 12 Quality)", () => {
  it("Consistency 15/15 维全部有真实确定性检测器或规则包产出规范 dimensionId", () => {
    const chapterText = [
      "林墨施展碎星剑法斩断铁链，顾青在密室中安然无恙地站起身。",
      "苏白脱口而出揭穿了家族血案真相，随后翻出原件并回忆起当年细节。",
    ].join("\n")

    const continuityPack = createContinuityPack({
      currentChapter: 20,
      chapterText,
      foreshadowing: [
        {
          id: "F-1",
          name: "血玉印",
          description: "早期伏笔",
          status: "planted",
          plantedChapter: 1,
          advancedChapters: [],
          resolvedChapter: undefined,
          relatedCharacters: ["林墨"],
          relatedEvents: [],
          notes: "",
        },
      ],
      subplots: [
        {
          id: "S-1",
          title: "北境暗线",
          status: "active",
          startChapter: 1,
          lastSeenChapter: 1,
          resolvedChapter: undefined,
          relatedCharacters: ["林墨"],
          summary: "",
          progress: [{ chapter: 1, note: "起线" } as never],
          notes: "",
        },
        {
          id: "S-2",
          title: "倒置支线",
          status: "resolved",
          startChapter: 10,
          resolvedChapter: 5,
          relatedCharacters: [],
          summary: "",
          progress: [],
          notes: "",
        },
        {
          id: "S-3",
          title: "已结案仍推进支线",
          status: "resolved",
          startChapter: 2,
          resolvedChapter: 5,
          lastSeenChapter: 9,
          relatedCharacters: [],
          summary: "",
          progress: [{ chapter: 9, note: "结案后异常续写" } as never],
          notes: "",
        },
      ],
      characters: [
        {
          characterName: "林墨",
          currentLocation: "青城",
          status: "存活",
          equipment: [],
          abilities: ["碎星剑法（已废）"],
          relationships: {},
          lastUpdatedChapter: 2,
          lastUpdatedAt: "",
        },
        {
          characterName: "顾青",
          currentLocation: "密室",
          status: "已死亡",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 19,
          lastUpdatedAt: "",
        },
        {
          characterName: "苏白",
          currentLocation: "长街",
          status: "存活",
          equipment: [],
          abilities: [],
          relationships: { "秘密:家族血案真相": "严禁泄露" },
          lastUpdatedChapter: 20,
          lastUpdatedAt: "",
        },
      ],
      snapshots: [
        {
          chapterNumber: 10,
          summary: "林墨陷入绝望，彻底忘却当年旧账。",
          events: ["命悬一线"],
          characterStateChanges: ["林墨悲痛欲绝"],
          timelineEvents: [],
          foreshadowingChanges: [],
          openLoops: [],
        } as never,
        {
          chapterNumber: 11,
          summary: "林墨欣喜若狂并清晰记得旧账，翻出原件。",
          events: ["次日出门"],
          characterStateChanges: ["林墨欣喜若狂"],
          timelineEvents: [],
          foreshadowingChanges: [],
          openLoops: [],
        } as never,
      ],
      timelineEvents: [
        { ref: "character:林墨", chapter: 10, referencedChapter: 12 },
        { ref: "character:林墨", chapter: 11, referencedChapter: 3 },
      ],
      barrierEvents: [{ ref: "barrier:石门", chapter: 18, isOpen: false, crossedChapter: 20 }],
      presenceEvents: [
        { ref: "character:苏白", chapter: 20, location: "城外" },
        { ref: "character:苏白", chapter: 20, location: "酒楼" },
      ],
      containerEvents: [{ ref: "container:铁匣", chapter: 20, isOpen: false, takenOutItem: "密信" }],
      setCountSnapshots: [
        { ref: "team:暗卫", chapter: 18, count: 5 },
        { ref: "team:暗卫", chapter: 20, count: 8 },
      ],
      characterClaims: [
        {
          ref: "character:林墨",
          character: "林墨",
          category: "knowledge",
          key: "禁地入口",
          value: "未知",
          sourceChapter: 5,
          confidence: 0.9,
          grade: "canon",
        },
        {
          ref: "character:林墨",
          character: "林墨",
          category: "knowledge",
          key: "禁地入口",
          value: "已知",
          sourceChapter: 20,
          confidence: 0.9,
          grade: "observed",
        },
      ],
    })

    // 独立三口诀检测器同样补齐 taxonomyDimId（knowledge_boundary / setting_consistency / foreshadowing_integrity）
    const leakFindings = detectKnowledgeLeak({
      presentCharacters: ["苏白"],
      doesNotKnow: { 苏白: ["密室密码"] },
      chapter: 20,
      chapterBody: "苏白随口念出密室密码。",
    })
    const lostFindings = detectLostItem({
      previousHolders: { 玄铁令: "" },
      presentItems: ["玄铁令"],
      explicitTransfers: {},
      chapter: 20,
    })
    const confiscateFindings = detectForeshadowingConfiscation({
      items: [
        {
          id: "F-2",
          name: "旧令牌",
          description: "",
          status: "planted",
          plantedChapter: 1,
          advancedChapters: [],
          resolvedChapter: undefined,
          relatedCharacters: ["顾青"],
          relatedEvents: [],
          notes: "",
        },
      ],
      currentChapter: 20,
      deadCharacters: ["顾青"],
    })

    const stack = combinePacks([continuityPack])
    const run = runRuleStack(stack, { isFinale: false })

    const consistencyDims = new Set<AuditDimensionId>()
    for (const f of run.allFindings) {
      if (f.dimensionId && f.gate === "consistency") consistencyDims.add(f.dimensionId)
    }
    for (const f of [...leakFindings, ...lostFindings, ...confiscateFindings]) {
      if (f.taxonomyDimId) consistencyDims.add(f.taxonomyDimId)
    }

    const expectedConsistency = GATE_MAPPING.consistency.dimensionIds
    const missing = expectedConsistency.filter((d) => !consistencyDims.has(d))
    expect(missing).toEqual([])
    expect(consistencyDims.size).toBe(15)
  })

  it("Anti-AI 10/10 维在机械规则包与 LLM 投影规则包均实现 10/10 真实代码接线", () => {
    const aiHeavyText = [
      "说白了，这一切原因在于他低估了对手，换句话说，这意味着局势彻底逆转。",
      "综上所述，毫无疑问，不难发现总而言之这已是必然结局。",
      "他深吸一口气，目光交汇的瞬间，空气仿佛凝固，空气中弥漫着复杂而微妙的氛围。",
      "他心中五味杂陈，内心无比煎熬，百感交集地感到一阵不安。",
      "与此同时，就在这时，紧接着话音刚落，他转眼间又做出反应。",
      "作为一名冷静的观察者，在某种程度上他做出了一个令人印象深刻的决定。",
      "陈玄握紧拳头。陈玄又握紧拳头。陈玄第三次握紧拳头。陈玄第四次握紧拳头。",
      "综上所述，值得一提的是，不可否认，显而易见，不言而喻，毋庸置疑，众所周知。",
    ].join("\n")

    const poolStub: AntiAiPoolLike = {
      analyze: (): AntiAiAnalysisReport => ({
        factors: [
          { factor: "nGramOverlap", value: 0.72, threshold: 0.3, warn: true, description: "n-gram 过高" },
          { factor: "sentenceEntropy", value: 0.1, threshold: 0.3, warn: true, description: "句长熵过低" },
        ],
        hasWarnings: true,
        warningCount: 2,
        summary: "warn",
        calibrationSource: "synthetic-degraded",
      }),
    }

    const mechPack = createAntiAiMechPack({
      text: aiHeavyText,
      features: precomputeTextFeatures(aiHeavyText),
      pool: poolStub,
      characterNames: ["陈玄"],
    })
    const mechRun = runRuleStack(combinePacks([mechPack]), { isFinale: false })
    const mechDims = new Set<AuditDimensionId>(
      mechRun.allFindings
        .filter((f) => f.gate === "anti_ai" && f.dimensionId !== undefined)
        .map((f) => f.dimensionId!),
    )

    const expectedAntiAi = GATE_MAPPING.anti_ai.dimensionIds
    expect(expectedAntiAi.filter((d) => !mechDims.has(d))).toEqual([])
    expect(mechDims.size).toBe(10)

    // LLM 投影规则包同样覆盖全部 10 个 Anti-AI 规范维
    const llmPack = createAntiAiLlmPack({
      findings: expectedAntiAi.map((dimId) => ({
        severity: "warning" as const,
        type: dimId,
        message: `llm check ${dimId}`,
      })),
    })
    const llmRun = runRuleStack(combinePacks([llmPack]), { isFinale: false })
    const llmDims = new Set<AuditDimensionId>(
      llmRun.allFindings
        .filter((f) => f.gate === "anti_ai" && f.dimensionId !== undefined)
        .map((f) => f.dimensionId!),
    )
    expect(expectedAntiAi.filter((d) => !llmDims.has(d))).toEqual([])
    for (const dimId of expectedAntiAi) {
      expect(ANTI_AI_LLM_TYPE_TO_DIM[dimId]).toBe(dimId)
    }
  })

  it("Quality 12/12 维通过 composeCoreRulePacks 真实产出规范 dimensionId，且共享特征诊断恒 info 非阻断", () => {
    const richChapter = [
      "主角推开门，祠堂檐下滴着冷雨，青石阶上泛着铁锈腥气与微光。",
      "「令牌还在暗桩手里？」他攥紧铁剑，指节发冷，声音嘶哑。",
      "窗外夜色沉沉，炉火只剩一点余温，案前账册与官印静静摆在阴影里。",
      "片刻沉默后，他屏息转身，长街尽头忽然传来闷响！",
    ].join("\n\n")

    const packs = composeCoreRulePacks({
      chapterContent: richChapter,
      antiAiMode: "off",
      sixDimResults: {
        thrill: makeDimResult("thrill"),
        pacing: makeDimResult("pacing"),
        pull: makeDimResult("pull"),
      },
    })
    const run = runRuleStack(combinePacks(packs), { isFinale: false })
    const qualityFindings = run.allFindings.filter((f) => f.gate === "quality")
    const qualityDims = new Set<AuditDimensionId>(
      qualityFindings.filter((f) => f.dimensionId !== undefined).map((f) => f.dimensionId!),
    )

    const expectedQuality = GATE_MAPPING.quality.dimensionIds
    expect(expectedQuality.filter((d) => !qualityDims.has(d))).toEqual([])
    expect(qualityDims.size).toBe(12)
    expect(run.shortCircuited).toBe(false)
    expect(run.verdicts.quality).toBe("pass")
    // 全部质量特征诊断严格为 info 级非阻断
    const featureFindings = qualityFindings.filter(
      (f) => f.ruleId === "six-dim.structure-stats" || f.ruleId.startsWith("quality-feature."),
    )
    expect(featureFindings).toHaveLength(9)
    expect(featureFindings.every((f) => f.severity === "info")).toBe(true)
  })

  it("全量汇总：37/37 维度门控归属与 ALL_AUDIT_DIMENSION_IDS 100% 闭环", () => {
    const total =
      GATE_MAPPING.consistency.dimensionIds.length +
      GATE_MAPPING.anti_ai.dimensionIds.length +
      GATE_MAPPING.quality.dimensionIds.length
    expect(total).toBe(37)
    expect(ALL_AUDIT_DIMENSION_IDS).toHaveLength(37)
    for (const dimId of ALL_AUDIT_DIMENSION_IDS) {
      expect(["consistency", "anti_ai", "quality"]).toContain(getGateForDimension(dimId))
    }
  })

  it("生产消费桥闭环：review-pack-bridge 真实投影 Anti-AI 细粒度维 + T19 诊断 + 9 条 Quality 特征诊断", () => {
    const aiHeavyText = [
      "说白了，这一切原因在于他低估了对手，换句话说，这意味着局势彻底逆转。",
      "综上所述，毫无疑问，不难发现总而言之这已是必然结局。",
      "他心中五味杂陈，内心无比煎熬，百感交集地感到一阵不安。",
      "与此同时，就在这时，紧接着话音刚落，他转眼间又做出反应。",
      "作为一名冷静的观察者，在某种程度上他做出了一个令人印象深刻的决定。",
      "他深吸一口气，目光交汇的瞬间，空气仿佛凝固，空气中弥漫着复杂而微妙的氛围。",
      "陈玄握紧拳头。陈玄又握紧拳头。陈玄第三次握紧拳头。陈玄第四次握紧拳头。",
    ].join("\n")

    const pre = evaluatePreflightWithCorePacks({
      chapterContent: aiHeavyText,
      p0Results: [],
      slopBlocking: [],
      behaviorReview: [],
      antiAiMode: "warn",
      characterNames: ["陈玄"],
      antiAiPool: {
        analyze: (): AntiAiAnalysisReport => ({
          factors: [
            { factor: "nGramOverlap", value: 0.42, threshold: 0.3, warn: true, description: "n-gram 偏高" },
          ],
          hasWarnings: true,
          warningCount: 1,
          summary: "warn",
          calibrationSource: "synthetic-degraded",
        }),
      },
    })

    const projectedAntiAiDims = new Set(
      [...pre.evaluation.orderedFindings, ...(pre.evaluation.diagnosticFindings ?? [])]
        .map((f) => f.dimensionId)
        .filter((d): d is AuditDimensionId => d !== undefined),
    )
    expect(projectedAntiAiDims.has("slop_explanation")).toBe(true)
    expect(projectedAntiAiDims.has("slop_summary")).toBe(true)
    expect(projectedAntiAiDims.has("slop_emotion_abstract")).toBe(true)
    expect(projectedAntiAiDims.has("formulaic_transition")).toBe(true)
    expect(projectedAntiAiDims.has("generic_description")).toBe(true)
    expect(projectedAntiAiDims.has("translationese")).toBe(true)
    expect(projectedAntiAiDims.has("behavioral_repetition")).toBe(true)
    expect(projectedAntiAiDims.has("statistical_ai_signature")).toBe(true)

    const post = evaluatePostReviewWithCorePacks({
      chapterContent: aiHeavyText,
      sharedFeatures: pre.sharedFeatures,
      combinedFindings: pre.evaluation.orderedFindings,
      gateOverrides: pre.evaluation.orderedFindings.map(() => "anti_ai" as const),
      llmFindings: [],
      sixDimResults: {
        thrill: makeDimResult("thrill"),
        pacing: makeDimResult("pacing"),
        pull: makeDimResult("pull"),
      },
    })
    const { summary, qualityDiagnostics } = summarizeRuleStackEvaluation(post.stackResult, post.diagnosticFindings)
    expect(summary.qualityDiagnosticCount).toBe(9)
    expect(qualityDiagnostics).toHaveLength(9)
    expect(qualityDiagnostics.every((d) => d.severity === "info")).toBe(true)
  })
})
