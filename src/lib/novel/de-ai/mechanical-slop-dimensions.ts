/**
 * mechanical-slop-dimensions.ts — 37 维 Anti-AI 细粒度确定性机械检测器（纯函数零 IO 零 LLM）
 *
 * 将机械去 AI 味规则按 T22 audit-taxonomy Anti-AI 10 维精确拆分，供 anti-ai-mech-pack
 * 复用，避免全部归堆到 slop_mechanical 单槽位：
 *   - slop_explanation（解释腔）
 *   - slop_summary（总结腔）
 *   - slop_emotion_abstract（情绪概述）
 *   - de_ai_residual（1A 高权重 AI 残留 / 过度去 AI 空洞）
 *   - behavioral_repetition（角色微动作高频重复）
 *   - formulaic_transition（公式化段落过渡）
 *   - generic_description（万金油泛化描写）
 *   - translationese（欧化翻译腔）
 * （其余 2 维 slop_mechanical 与 statistical_ai_signature 由 anti-ai-mech-pack 既有规则覆盖。）
 *
 * ADR-19 边界：本模块纯正则与计数，无 IO / 无模型调用 / 无 UI 依赖。
 *
 * @license MIT © Niko Buddy
 */

import type { AuditDimensionId } from "../review/audit-taxonomy"
import {
  auditTier1A1BSubscores,
  cavityPatternPenalty,
  detectCharacterActions,
  normalizeText,
  SLOP_CLASSIFY_BLOCK_THRESHOLD,
  type SlopReport,
} from "./mechanical-slop-detector"

// ============================================================================
// 类型与常量
// ============================================================================

export type AntiAiMechDimensionId = Extract<
  AuditDimensionId,
  | "slop_explanation"
  | "slop_summary"
  | "slop_emotion_abstract"
  | "de_ai_residual"
  | "behavioral_repetition"
  | "formulaic_transition"
  | "generic_description"
  | "translationese"
>

export interface AntiAiDimensionSignal {
  readonly dimensionId: AntiAiMechDimensionId
  readonly severity: "warning" | "info"
  readonly hitCount: number
  readonly matchedTerms: readonly string[]
  readonly message: string
}

export interface AntiAiDimensionScanOptions {
  /** 可选：上游已预计算的防绕过归一化文本（跳过二次 normalizeText）。 */
  readonly normalizedText?: string
  /** 可选：书目角色名列表，用于 behavioral_repetition 归因。 */
  readonly characterNames?: readonly string[]
}

interface PatternSpec {
  readonly label: string
  readonly regex: RegExp
}

interface DimensionPatternConfig {
  readonly dimensionId: AntiAiMechDimensionId
  readonly title: string
  readonly minHits: number
  readonly patterns: readonly PatternSpec[]
}

const DIMENSION_PATTERN_CONFIGS: readonly DimensionPatternConfig[] = [
  {
    dimensionId: "slop_explanation",
    title: "解释腔",
    minHits: 2,
    patterns: [
      { label: "说白了", regex: /说白了/g },
      { label: "换句话说", regex: /换句话说/g },
      { label: "简单来说", regex: /简单来说/g },
      { label: "通俗点讲", regex: /通俗点讲/g },
      { label: "换言之", regex: /换言之/g },
      { label: "也就是说", regex: /也就是说/g },
      { label: "这意味着", regex: /这意味着/g },
      { label: "原因在于", regex: /原因在于/g },
      { label: "其实.+是因为", regex: /其实[^。！？\n]{1,16}是因为/g },
    ],
  },
  {
    dimensionId: "slop_summary",
    title: "总结腔",
    minHits: 2,
    patterns: [
      { label: "综上所述", regex: /综上所述/g },
      { label: "总而言之", regex: /总而言之/g },
      { label: "归根结底", regex: /归根结底/g },
      { label: "不难发现", regex: /不难发现/g },
      { label: "值得一提的是", regex: /值得一提的是/g },
      { label: "不可否认", regex: /不可否认/g },
      { label: "显而易见", regex: /显而易见/g },
      { label: "不言而喻", regex: /不言而喻/g },
      { label: "毋庸置疑", regex: /毋庸置疑/g },
      { label: "毫无疑问", regex: /毫无疑问/g },
      { label: "这一切.+注定", regex: /这一切[^。！？\n]{0,10}注定/g },
    ],
  },
  {
    dimensionId: "slop_emotion_abstract",
    title: "情绪概述",
    minHits: 2,
    patterns: [
      { label: "心中五味杂陈", regex: /心中五味杂陈/g },
      { label: "心中充满了", regex: /心中充满了/g },
      { label: "心潮澎湃", regex: /心潮澎湃/g },
      { label: "思绪万千", regex: /思绪万千/g },
      { label: "百感交集", regex: /百感交集/g },
      { label: "涌上心头", regex: /涌上心头/g },
      { label: "内心无比", regex: /内心无比/g },
      { label: "感到一阵", regex: /感到一阵(?:不安|恐惧|悲伤|失落|愤怒|绝望|无力)/g },
      { label: "难以言喻的", regex: /难以言喻的(?:情绪|感觉|悲伤|痛楚|悸动)/g },
      { label: "充满了疑惑", regex: /充满了(?:疑惑|不安|震惊|愤怒|绝望)/g },
    ],
  },
  {
    dimensionId: "formulaic_transition",
    title: "公式化过渡",
    minHits: 2,
    patterns: [
      { label: "与此同时", regex: /与此同时/g },
      { label: "就在这时", regex: /就在这时/g },
      { label: "恰在此时", regex: /恰在此时/g },
      { label: "正当此刻", regex: /正当此刻/g },
      { label: "紧接着", regex: /紧接着/g },
      { label: "话音刚落", regex: /话音刚落/g },
      { label: "不知过了多久", regex: /不知过了多久/g },
      { label: "时间一分一秒", regex: /时间一分一秒地?过去/g },
      { label: "转眼间", regex: /转眼间/g },
      { label: "然而就在此时", regex: /然而就在此时/g },
    ],
  },
  {
    dimensionId: "generic_description",
    title: "泛化描写",
    minHits: 2,
    patterns: [
      { label: "空气仿佛凝固", regex: /空气仿佛凝固/g },
      { label: "空气中弥漫着", regex: /空气中弥漫着/g },
      { label: "一抹.*闪过", regex: /一抹[^。！？\n]{1,6}闪过/g },
      { label: "复杂而微妙", regex: /复杂而微妙/g },
      { label: "阳光明媚", regex: /阳光明媚/g },
      { label: "乌云密布", regex: /乌云密布/g },
      { label: "令人窒息的气氛", regex: /令人窒息的气氛/g },
      { label: "说不出的感觉", regex: /说不出的感觉/g },
      { label: "别样的魅力", regex: /别样的魅力/g },
      { label: "深邃的眼眸", regex: /深邃的眼眸/g },
    ],
  },
  {
    dimensionId: "translationese",
    title: "翻译腔",
    minHits: 2,
    patterns: [
      { label: "作为一名", regex: /作为一名/g },
      { label: "作为一个", regex: /作为一个/g },
      { label: "在某种程度上", regex: /在某种程度上/g },
      { label: "令人印象深刻", regex: /令人印象深刻/g },
      { label: "提供了一个", regex: /提供了一个/g },
      { label: "做出了.*决定", regex: /做出了[^。！？\n]{1,10}决定/g },
      { label: "以一种.*的方式", regex: /以一种[^。！？\n]{1,10}的方式/g },
      { label: "进行了一次", regex: /进行了一次/g },
      { label: "不得不说", regex: /不得不说/g },
      { label: "被.+所", regex: /被[^。！？，\n]{1,8}所(?:笼罩|吸引|震撼|影响|支配|吞噬)/g },
    ],
  },
]

// ============================================================================
// 内部扫描助手（保持低圈复杂度与浅嵌套）
// ============================================================================

function countPatternMatches(text: string, regex: RegExp): number {
  const fresh = new RegExp(regex.source, regex.flags)
  const matches = text.match(fresh)
  return matches ? matches.length : 0
}

function scanPatternDimension(
  text: string,
  config: DimensionPatternConfig,
): AntiAiDimensionSignal | null {
  let hitCount = 0
  const matchedTerms: string[] = []
  for (const spec of config.patterns) {
    const count = countPatternMatches(text, spec.regex)
    if (count > 0) {
      hitCount += count
      matchedTerms.push(`${spec.label}×${count}`)
    }
  }
  if (hitCount < config.minHits) return null
  return {
    dimensionId: config.dimensionId,
    severity: "warning",
    hitCount,
    matchedTerms,
    message: `${config.title}命中 ${hitCount} 次: ${matchedTerms.slice(0, 5).join(" / ")}`,
  }
}

function scanDeAiResidual(text: string): AntiAiDimensionSignal | null {
  const tiered = auditTier1A1BSubscores(text)
  const cavity = cavityPatternPenalty(text)
  const tier1aCount = tiered.tier1a.hitCount
  const cavityCount = cavity.hits.reduce((sum, h) => sum + h.count, 0)
  if (tier1aCount < 2 && cavityCount < 2) return null

  const terms: string[] = [
    ...tiered.tier1a.hits.slice(0, 3).map((h) => `1A:${h.term}×${h.count}`),
    ...cavity.hits.slice(0, 2).map((h) => `空洞:${h.kw}×${h.count}`),
  ]
  return {
    dimensionId: "de_ai_residual",
    severity: "warning",
    hitCount: tier1aCount + cavityCount,
    matchedTerms: terms,
    message: `去AI残留检测命中 (1A指纹 ${tier1aCount} 次 / 修补空洞 ${cavityCount} 次): ${terms.join(" / ")}`,
  }
}

function scanBehavioralRepetition(
  text: string,
  characterNames?: readonly string[],
): AntiAiDimensionSignal | null {
  const hits = detectCharacterActions(text, characterNames ?? [])
  const repeated = hits.filter((h) => h.totalCount >= 3)
  if (repeated.length === 0) return null
  const totalCount = repeated.reduce((sum, h) => sum + h.totalCount, 0)
  const terms = repeated.slice(0, 5).map((h) => `${h.action}×${h.totalCount}`)
  return {
    dimensionId: "behavioral_repetition",
    severity: "warning",
    hitCount: totalCount,
    matchedTerms: terms,
    message: `角色行为微动作高频重复 (${repeated.length} 类): ${terms.join(" / ")}`,
  }
}

// ============================================================================
// 公共 API
// ============================================================================

/**
 * 一次扫描产出 8 个细粒度 Anti-AI 维度的确定性信号（纯函数零 IO 零 LLM）。
 * 正常/干净中文叙事零误报返回 []。
 */
export function detectAntiAiDimensionSignals(
  rawText: string,
  options?: AntiAiDimensionScanOptions,
): AntiAiDimensionSignal[] {
  const scanText = options?.normalizedText ?? normalizeText(rawText).text
  if (!scanText || scanText.trim().length === 0) return []

  const signals: AntiAiDimensionSignal[] = []
  for (const config of DIMENSION_PATTERN_CONFIGS) {
    const hit = scanPatternDimension(scanText, config)
    if (hit) signals.push(hit)
  }
  const residual = scanDeAiResidual(scanText)
  if (residual) signals.push(residual)
  const behavior = scanBehavioralRepetition(scanText, options?.characterNames)
  if (behavior) signals.push(behavior)
  return signals
}

/** 本模块覆盖的 8 个细粒度 Anti-AI 规范维度清单（供 37 维接线守护单测审计）。 */
export const ANTI_AI_FINE_DIMENSION_IDS: readonly AntiAiMechDimensionId[] = [
  "slop_explanation",
  "slop_summary",
  "slop_emotion_abstract",
  "de_ai_residual",
  "behavioral_repetition",
  "formulaic_transition",
  "generic_description",
  "translationese",
] as const

/**
 * 真实语料（1035 human + 400 ai）标定后的机械 slop 硬阻断佐证判据：
 * 仅靠普通中文常见连词/比喻词（如「似乎/仿佛/不过/其实」）凑出的高 slopPenalty 在真实人写章上
 * 会带来 15.17% FPR；引入 AI 专属佐证（TIER3 机械句式 / >=2 细粒度 AI 腔维度 / 不可见旁路字符）后，
 * 真实人写 FPR 降至 1.35%（95%CI 上界 2.25% <= 5%），同时完整保留对真实 AI 模板句式与旁路的硬挡。
 */
export function hasCalibratedSlopBlockEvidence(
  report: Pick<SlopReport, "slopPenalty" | "tier1Hits" | "tier2Hits" | "tier3Hits" | "bypassCount">,
  fineDimensionCount: number,
  bypassCountOverride?: number,
): boolean {
  if (report.slopPenalty < SLOP_CLASSIFY_BLOCK_THRESHOLD) return false
  if (
    report.tier1Hits === undefined &&
    report.tier2Hits === undefined &&
    report.tier3Hits === undefined
  ) {
    return true
  }
  const tier3Len = report.tier3Hits?.length ?? 0
  const bypass = bypassCountOverride ?? report.bypassCount ?? 0
  return tier3Len >= 1 || fineDimensionCount >= 2 || bypass >= 1
}
