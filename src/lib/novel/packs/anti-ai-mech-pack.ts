/**
 * anti-ai-mech-pack.ts — T24 反 AI 机械规则包 (Anti-AI P1, 零模型调用)
 *
 * 蓝图 §6 T24 (TASK-P3-24) 要求 1: packs/anti-ai-mech-pack.ts
 *   「接线 T19 anti-ai-candidate-pool 五统计因子（含自复读）+ mechanical-slop TIER3 与标定 block 阻断」。
 *
 * 接线内容:
 *   A) T19 五统计因子（nGramOverlap / sentenceEntropy / punctuationFingerprint /
 *      paragraphLengthDist / selfRepetition）→ 各自一条 warn 态规则，统一消费经防绕过
 *      归一化后的正文（剥离零宽/Bidi/同形字，防止插入零宽字符绕过 nGram 与自复读统计）；
 *      pool.analyze() 每 pack 实例**至多求值一次**（memo），共享同一 AntiAiAnalysisReport。
 *   B) mechanical-slop TIER3 机械句式 + 标定 block 阈值协同/极端单因子自复读阻断 →
 *      slop_mechanical 维；满足阻断条件时升格 P1 error，有命中未达阻断 → warning。
 *
 * ADR-19 边界: 本包零模型调用。T19 候选池经依赖注入（AntiAiPoolLike 结构化最小
 * 接口 + type-only 导入），**不做运行时 import**——anti-ai-candidate-pool.ts 含
 * 模块级 __dirname 语料路径解析（node 环境专用），renderer bundle 不安全；
 * 生产接线点由后续任务在持有语料访问权的层构造池实例传入。未注入 pool 时
 * 五统计因子规则恒空产出（惰性降级，不抛错不阻断）。
 *
 * 组合语义: 未冻结 RulePackDefinition，须经 T23 combinePacks() 冻结后运行。
 *
 * @license MIT © Niko Buddy
 */

import { ANTI_AI_BLOCK_THRESHOLDS } from "../anti-ai-thresholds.generated"
import { classifySlop, normalizeText, slopScore } from "../de-ai/mechanical-slop-detector"
import {
  ANTI_AI_FINE_DIMENSION_IDS,
  detectAntiAiDimensionSignals,
  hasCalibratedSlopBlockEvidence,
  type AntiAiDimensionSignal,
  type AntiAiMechDimensionId,
} from "../de-ai/mechanical-slop-dimensions"
import type { AntiAiAnalysisReport, AntiAiTextOrigin } from "../de-ai/anti-ai-candidate-pool"
import type { RawRuleFinding, RuleDefinition, RulePackDefinition, RuleSeverity } from "../governance/rule-stack"

// ============================================================================
// 类型
// ============================================================================

/** T19 候选池结构化最小接口（DI 注入；与 AntiAiCandidatePool.analyze 同构）。 */
export interface AntiAiPoolLike {
  analyze(text: string): AntiAiAnalysisReport
}

export interface AntiAiMechPackInput {
  /** 章节正文（undefined/空 → 全部规则空产出）。 */
  readonly text?: string
  /**
   * 共享特征预计算产物（composeCoreRulePacks 注入）。提供时 slop 扫描直接消费
   * features.normalizedText（跳过一次全文防绕过扫描；normalizeText 幂等，重入
   * 安全，tier 命中/penalty 与传原文完全一致），bypassCount 随阻断消息透传。
   */
  readonly features?: {
    readonly normalizedText: string
    readonly bypassCount?: number
  }
  /** T19 候选池（可注入 stub；缺省无池 → 五统计因子规则空产出）。 */
  readonly pool?: AntiAiPoolLike
  /**
   * 文本来源声明（20260823 #34 前置埋点，getPoolReport origin 标注）。
   * 调用方上下文数据：生成管线自审 → ai_draft；用户文本审查 → user_text；
   * 无法判定时缺省（消费侧归一化为 unknown）。纯元数据：绝不进 finding message、
   * 绝不影响门控结果。
   */
  readonly origin?: AntiAiTextOrigin
  /** #34 sink 暴露钩子：memo 首次计算后回调一次（含 origin 装饰后报告）；
   *  短路未求值（无 pool/无文本/consistency P0 硬短跳过 anti_ai）则不回调。*/
  readonly onPoolReport?: (report: AntiAiAnalysisReport | null) => void
  /**
   * 可选多因子协同阻断开关：设为 true 且 ≥3 项统计因子（含 nGramOverlap + punctuationFingerprint）
   * 同时命中时升格为 P1 error；默认 false 时仅在「核心统计双因子 + 机械 slop TIER3 跨模态协同命中」时升格。
   */
  readonly escalateCompositeToError?: boolean
  /** 可选书目角色名列表：供 behavioral_repetition 细粒度微动作重复检测归因。 */
  readonly characterNames?: readonly string[]
  /**
   * 可选反 AI 门控模式（缺省 "block" 保持向后兼容）：
   * - "off": 跳过全部机械反 AI 规则（空产出）；
   * - "warn": 阻断级 error 降级为 warning（保留告警但不短路）；
   * - "block": 保持既有 error 阻断语义。
   */
  readonly antiAiMode?: "block" | "warn" | "off"
}

/** anti-ai-mech-pack 唯一包 id。 */
export const ANTI_AI_MECH_PACK_ID = "pack.anti-ai-mech"

// ============================================================================
// 工厂
// ============================================================================

interface AntiAiStatBlockHit {
  factor: string
  value: number
  threshold: number
}

type AntiAiFactorEntry = AntiAiAnalysisReport["factors"][number]

function isFactorBlockHit(factor: AntiAiFactorEntry | undefined, minThreshold: number, allowDirectBlockFlag: boolean): boolean {
  if (!factor) return false
  if (allowDirectBlockFlag && factor.blockHit === true) return true
  return factor.warn === true && typeof factor.value === "number" && factor.value >= minThreshold
}

function collectStatBlockHits(
  nGramFactor: AntiAiFactorEntry | undefined,
  punctFactor: AntiAiFactorEntry | undefined,
  selfRepFactor: AntiAiFactorEntry | undefined,
): {
  calibratedSingleBlockHits: AntiAiStatBlockHit[]
  blockHits: AntiAiStatBlockHit[]
  selfRepBlockHit: boolean
} {
  const calibratedSingleBlockHits: AntiAiStatBlockHit[] = []
  const blockHits: AntiAiStatBlockHit[] = []
  const calibratedSpecs: Array<{ name: string; factor: AntiAiFactorEntry | undefined; min: number }> = [
    { name: "nGramOverlap", factor: nGramFactor, min: ANTI_AI_BLOCK_THRESHOLDS.nGramOverlap.min },
    { name: "punctuationFingerprint", factor: punctFactor, min: ANTI_AI_BLOCK_THRESHOLDS.punctuationFingerprint.min },
  ]
  for (const { name, factor, min } of calibratedSpecs) {
    if (factor?.blockHit === true && typeof factor.value === "number") {
      calibratedSingleBlockHits.push({ factor: name, value: factor.value, threshold: factor.blockThreshold ?? min })
    }
    if (isFactorBlockHit(factor, min, true)) {
      blockHits.push({ factor: name, value: factor!.value, threshold: factor!.blockThreshold ?? min })
    }
  }
  const selfRepBlockHit = isFactorBlockHit(selfRepFactor, ANTI_AI_BLOCK_THRESHOLDS.selfRepetition.min, false)
  if (selfRepBlockHit) {
    blockHits.push({
      factor: "selfRepetition",
      value: selfRepFactor!.value,
      threshold: ANTI_AI_BLOCK_THRESHOLDS.selfRepetition.min,
    })
  }
  return { calibratedSingleBlockHits, blockHits, selfRepBlockHit }
}

function computeAntiAiStatSignals(statReport: AntiAiAnalysisReport | null) {
  const warnedFactors = statReport?.factors.filter((f) => f.warn) ?? []
  const nGramFactor = statReport?.factors.find((f) => f.factor === "nGramOverlap")
  const punctFactor = statReport?.factors.find((f) => f.factor === "punctuationFingerprint")
  const selfRepFactor = statReport?.factors.find((f) => f.factor === "selfRepetition")
  const { calibratedSingleBlockHits, blockHits, selfRepBlockHit } = collectStatBlockHits(
    nGramFactor,
    punctFactor,
    selfRepFactor,
  )
  const hasCoreDual =
    warnedFactors.some((f) => f.factor === "nGramOverlap") &&
    warnedFactors.some((f) => f.factor === "punctuationFingerprint")
  const hasCalibratedStatWarn =
    nGramFactor?.warn === true && typeof nGramFactor.blockThreshold === "number"
  // 极端单因子自复读阻断阈值（>= 1.95x 标定 FPR=0 block 基线 0.28 → 0.55，阻断病理复读循环且零人类误杀）
  const selfRepExtremeThreshold = Math.min(0.95, Math.max(0.55, ANTI_AI_BLOCK_THRESHOLDS.selfRepetition.min * 1.95))
  const extremeSelfRepValue =
    selfRepBlockHit && selfRepFactor!.value >= selfRepExtremeThreshold ? selfRepFactor!.value : null
  return {
    warnedFactors,
    blockHits,
    calibratedSingleBlockHits,
    hasAnyBlockHit: blockHits.length >= 1,
    hasDualBlockHit: blockHits.length >= 2,
    hasCoreDual,
    hasCalibratedStatWarn,
    extremeSelfRepValue,
    selfRepExtremeThreshold,
  }
}

type AntiAiStatSignals = ReturnType<typeof computeAntiAiStatSignals>

function resolveBlockSeverity(mode: AntiAiMechPackInput["antiAiMode"]): RuleSeverity {
  return mode === "warn" ? "warning" : "error"
}

function makeSlopFinding(severity: RuleSeverity, message: string): readonly RawRuleFinding[] {
  return [{ dimensionId: "slop_mechanical", severity, message }]
}

function evaluateSlopBlockSeverityFinding(
  report: ReturnType<typeof slopScore>,
  fineSignalsCount: number,
  bypass: number,
  blockSeverity: RuleSeverity,
  getPoolReport: () => AntiAiAnalysisReport | null,
): readonly RawRuleFinding[] {
  const tier1Len = report.tier1Hits?.length ?? 0
  const tier2Len = report.tier2Hits?.length ?? 0
  const tier3Hits = report.tier3Hits ?? []
  if (hasCalibratedSlopBlockEvidence(report, fineSignalsCount, bypass)) {
    return makeSlopFinding(
      blockSeverity,
      `机械 slop 阻断: penalty ${report.slopPenalty.toFixed(1)}/10 (tier1:${tier1Len} tier2:${tier2Len} tier3:${tier3Hits.length} 命中${bypass > 0 ? `, bypass:${bypass}` : ""})`,
    )
  }
  const statCheck = computeAntiAiStatSignals(getPoolReport())
  if (
    statCheck.hasDualBlockHit ||
    statCheck.calibratedSingleBlockHits.length > 0 ||
    statCheck.extremeSelfRepValue !== null ||
    statCheck.hasCalibratedStatWarn
  ) {
    return makeSlopFinding(blockSeverity, `反AI 跨模态协同阻断: 机械 slop penalty ${report.slopPenalty.toFixed(1)}/10 + 统计因子命中`)
  }
  return makeSlopFinding("warning", `机械 slop 高密度提醒: penalty ${report.slopPenalty.toFixed(1)}/10 (tier1:${tier1Len} tier2:${tier2Len} tier3:0，无统计异常不硬挡)`)
}

function evaluateZeroTier3StatFinding(
  input: AntiAiMechPackInput,
  signals: AntiAiStatSignals,
  fineSignals: readonly AntiAiDimensionSignal[],
  blockSeverity: RuleSeverity,
): readonly RawRuleFinding[] {
  const fmtHits = (hits: readonly AntiAiStatBlockHit[]) =>
    hits.map((h) => `${h.factor}=${h.value.toFixed(2)}>=${h.threshold}`).join(", ")
  if (signals.hasDualBlockHit) {
    return makeSlopFinding(blockSeverity, `反AI 统计标定 block 阈值协同阻断 (${fmtHits(signals.blockHits)})`)
  }
  if (signals.calibratedSingleBlockHits.length > 0) {
    return makeSlopFinding(blockSeverity, `反AI 真实语料标定 block 阈值阻断 (${fmtHits(signals.calibratedSingleBlockHits)})`)
  }
  if (signals.extremeSelfRepValue !== null) {
    return makeSlopFinding(
      blockSeverity,
      `反AI 极端自复读单因子阻断 (selfRepetition=${signals.extremeSelfRepValue.toFixed(2)}>=${signals.selfRepExtremeThreshold.toFixed(2)})`,
    )
  }
  if (fineSignals.length >= 1 && (signals.hasCoreDual || signals.hasAnyBlockHit || signals.hasCalibratedStatWarn)) {
    return makeSlopFinding(
      blockSeverity,
      `反AI 跨模态协同阻断 (统计校准信号 + 细粒度 AI 维度 ${fineSignals.length} 项): ${fineSignals.slice(0, 3).map((s) => s.dimensionId).join(" / ")}`,
    )
  }
  if (input.escalateCompositeToError && signals.hasCoreDual && signals.warnedFactors.length >= 3) {
    return makeSlopFinding(
      blockSeverity,
      `反AI 统计多因子协同阻断: ${signals.warnedFactors.length} 项统计因子同时触发 (${signals.warnedFactors.map((f) => f.factor).join(" + ")})`,
    )
  }
  return []
}

function evaluateSlopTier3Rule(
  input: AntiAiMechPackInput,
  text: string,
  hasText: boolean,
  getPoolReport: () => AntiAiAnalysisReport | null,
  getFineSignals: () => readonly AntiAiDimensionSignal[],
): readonly RawRuleFinding[] {
  if (!hasText || input.antiAiMode === "off") return []
  const blockSeverity = resolveBlockSeverity(input.antiAiMode)
  const scanText = input.features?.normalizedText ?? text
  const report = slopScore(scanText)
  const tier3Hits = report.tier3Hits ?? []
  const fineSignals = getFineSignals()
  const bypass = input.features?.bypassCount ?? report.bypassCount ?? 0
  if (classifySlop(report) === "block") {
    return evaluateSlopBlockSeverityFinding(report, fineSignals.length, bypass, blockSeverity, getPoolReport)
  }
  const signals = computeAntiAiStatSignals(getPoolReport())
  if (tier3Hits.length === 0) {
    return evaluateZeroTier3StatFinding(input, signals, fineSignals, blockSeverity)
  }
  if (signals.hasCoreDual || signals.hasAnyBlockHit || signals.hasCalibratedStatWarn) {
    return makeSlopFinding(
      blockSeverity,
      `反AI 跨模态协同阻断 (统计${signals.hasCoreDual ? "双因子" : "block阈值"} + 机械句式 TIER3 ${tier3Hits.length} 类): ${tier3Hits.slice(0, 5).map((h) => h.kw).join(" / ")}`,
    )
  }
  return makeSlopFinding(
    "warning",
    `机械句式 TIER3 命中 ${tier3Hits.length} 类 (共 ${tier3Hits.reduce((s, h) => s + h.count, 0)} 次): ${tier3Hits.slice(0, 5).map((h) => h.kw).join(" / ")}`,
  )
}

const FINE_DIM_RULE_ID: Readonly<Record<AntiAiMechDimensionId, string>> = {
  slop_explanation: "anti-ai-mech.slop-explanation",
  slop_summary: "anti-ai-mech.slop-summary",
  slop_emotion_abstract: "anti-ai-mech.slop-emotion-abstract",
  de_ai_residual: "anti-ai-mech.de-ai-residual",
  behavioral_repetition: "anti-ai-mech.behavioral-repetition",
  formulaic_transition: "anti-ai-mech.formulaic-transition",
  generic_description: "anti-ai-mech.generic-description",
  translationese: "anti-ai-mech.translationese",
}

/**
 * 构建反 AI 机械规则包（6 条规则，全属 anti_ai 门）:
 *   - t19 五统计因子各一条（warn 态，dimensionId 见各规则注记）;
 *   - slop TIER3 + 标定 block 协同/极端自复读阻断一条（slop_mechanical，阻断→error / 命中→warning）。
 */
export function createAntiAiMechPack(input: AntiAiMechPackInput): RulePackDefinition {
  const text = input.text ?? ""
  const hasText = text.trim().length > 0

  // 共享预计算（anti-AI 域）: 池分析 memo —— 所有因子规则共享同一份报告，
  // 无论 runRuleStack 执行几条规则、短路与否，analyze 至多调用一次。
  // 统一使用防绕过归一化文本（复用 features.normalizedText 或回退 normalizeText），
  // 阻断零宽字符（\u200b/\u200c/\u200d）/Bidi/同形字稀释 nGram 与 selfRepetition。
  let poolReport: AntiAiAnalysisReport | null = null
  let poolReportComputed = false
  const getPoolReport = (): AntiAiAnalysisReport | null => {
    if (!input.pool || !hasText || input.antiAiMode === "off") return null
    if (!poolReportComputed) {
      const baseNormalized = input.features?.normalizedText ?? normalizeText(text).text
      // 剥离软连字符 U+00AD 及不可见格式控制符，阻断对 CJK n-gram 切分与句/段长统计的绕过（保留全角中文标点）
      const normalizedForPool = baseNormalized.replace(/[\u00AD\u034F\u2061-\u2064]/g, "")
      const raw = input.pool.analyze(normalizedForPool)
      // origin 装饰（#34 前置埋点）：有标注时浅拷贝打标，缺省保原引用
      // （memo 至多一次语义与对象共享不变；analyze 本体保持 text→report 纯函数）
      poolReport = input.origin ? { ...raw, origin: input.origin } : raw
      poolReportComputed = true
      // #34 sink 暴露钩子（T24-01 接线）：memo 首次计算后回调一次，
      // 把装饰后报告递给调用方（推式保 analyze 至多一次 memo 语义）。短路未求值不回调。
      input.onPoolReport?.(poolReport)
    }
    return poolReport
  }

  /** T19 因子 → warn 态 finding（非 warn 返回空）。 */
  const factorFinding = (
    report: AntiAiAnalysisReport | null,
    factor: string,
    dimensionId: "statistical_ai_signature" | "slop_mechanical",
  ): readonly RawRuleFinding[] => {
    if (!report) return []
    const hit = report.factors.find((f) => f.factor === factor)
    if (!hit || !hit.warn) return []
    return [{
      dimensionId,
      severity: "warning",
      message: `[T19 ${factor}] ${hit.description}`,
    }]
  }

  // 细粒度 8 维机械反 AI 扫描 memo（单次扫描，8 条规则复用同一结果）
  let fineSignals: readonly AntiAiDimensionSignal[] | null = null
  const getFineSignals = (): readonly AntiAiDimensionSignal[] => {
    if (!hasText || input.antiAiMode === "off") return []
    if (fineSignals === null) {
      const scanText = input.features?.normalizedText ?? text
      fineSignals = detectAntiAiDimensionSignals(scanText, {
        normalizedText: input.features?.normalizedText,
        characterNames: input.characterNames,
      })
    }
    return fineSignals
  }

  const fineRules: RuleDefinition[] = ANTI_AI_FINE_DIMENSION_IDS.map((dimId) => ({
    id: FINE_DIM_RULE_ID[dimId],
    gate: "anti_ai",
    dimensionId: dimId,
    run: (): readonly RawRuleFinding[] =>
      getFineSignals()
        .filter((s) => s.dimensionId === dimId)
        .map((s) => ({
          dimensionId: s.dimensionId,
          severity: s.severity,
          message: s.message,
        })),
  }))

  const rules: RuleDefinition[] = [
    {
      id: "anti-ai-mech.t19-ngram-overlap",
      gate: "anti_ai",
      // n-gram 重合度 → 统计 AI 签名维（37 维 checks: n-gram 重复率超阈值）
      dimensionId: "statistical_ai_signature",
      run: () => factorFinding(getPoolReport(), "nGramOverlap", "statistical_ai_signature"),
    },
    {
      id: "anti-ai-mech.t19-sentence-entropy",
      gate: "anti_ai",
      // 句长熵过低（句式机械）→ 机械句式维（37 维 checks: 句式长度分布过于均匀）
      dimensionId: "slop_mechanical",
      run: () => factorFinding(getPoolReport(), "sentenceEntropy", "slop_mechanical"),
    },
    {
      id: "anti-ai-mech.t19-punctuation-fingerprint",
      gate: "anti_ai",
      // 标点指纹趋近 AI 语料 → 统计 AI 签名维（checks: 标点使用模式过于规整）
      dimensionId: "statistical_ai_signature",
      run: () => factorFinding(getPoolReport(), "punctuationFingerprint", "statistical_ai_signature"),
    },
    {
      id: "anti-ai-mech.t19-paragraph-distribution",
      gate: "anti_ai",
      // 段落长度 CV 过低（模板段落）→ 统计 AI 签名维（checks: 段落长度方差过小）
      dimensionId: "statistical_ai_signature",
      run: () => factorFinding(getPoolReport(), "paragraphLengthDist", "statistical_ai_signature"),
    },
    {
      id: "anti-ai-mech.t19-self-repetition",
      gate: "anti_ai",
      // 章内自复读（rep2/相邻段落高重合）→ 统计 AI 签名维（与 3 因子校准一致）
      dimensionId: "statistical_ai_signature",
      run: () => factorFinding(getPoolReport(), "selfRepetition", "statistical_ai_signature"),
    },
    {
      id: "anti-ai-mech.slop-tier3",
      gate: "anti_ai",
      dimensionId: "slop_mechanical",
      run: (): readonly RawRuleFinding[] => evaluateSlopTier3Rule(input, text, hasText, getPoolReport, getFineSignals),
    },
    ...fineRules,
  ]

  return { id: ANTI_AI_MECH_PACK_ID, rules }
}

/**
 * 纯助手：为报告打来源标（origin 缺省返回同一引用，无复制）。
 * 供测试与未来 #34 sink 以稳定契约复用；与 getPoolReport memo 装饰同语义。
 */
export function withPoolReportOrigin(
  report: AntiAiAnalysisReport,
  origin?: AntiAiTextOrigin,
): AntiAiAnalysisReport {
  return origin ? { ...report, origin } : report
}
