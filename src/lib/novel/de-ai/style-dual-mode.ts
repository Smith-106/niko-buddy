/**
 * style-dual-mode.ts — MOD-03-core 双态文风样本模型与 24 维确定性风格自审（零 IO 零 LLM）。
 *
 * 1. 双态高分原文样本模型：
 *    - colloquialShortBeat（口语短节拍：强对话/短句推进/口语化密度高）
 *    - narrativeLongSentence（叙述长句：多子句长句节奏/环境动作质感强/低 AI 套话）
 *    - selectDualModeExemplars(exemplars, options?) 固定配对输出双态样本
 *    - extractDualModeSamples(text, options?) 从作品原文抽取双态高分代表样本
 * 2. 受 ghost-writer 启发的 24 维确定性风格档案与自审报告：
 *    - evaluateStyleDimensions24(text, baselineProfile?)
 */

import type { BookStyleProfile } from "../book-analysis/types"
import type { StyleExemplar } from "./style-exemplars-loader"

export type StyleBeatMode = "colloquialShortBeat" | "narrativeLongSentence"

export interface DualModeSampleMetrics {
  avgSentenceLen: number
  colloquialDensity: number
  dialogueRatio: number
  shortSentenceRatio: number
  longSentenceRatio: number
  qualityScore: number
}

export interface DualModeStyleExemplar extends StyleExemplar {
  beatMode: StyleBeatMode
  qualityScore: number
  metrics: DualModeSampleMetrics
}

export interface DualModeExemplarPair {
  colloquialShortBeat: DualModeStyleExemplar[]
  narrativeLongSentence: DualModeStyleExemplar[]
  paired: DualModeStyleExemplar[]
  hasCompletePair: boolean
}

export interface SelectDualModeExemplarsOptions {
  pairCount?: number
  minQualityScore?: number
  maxCharsPerExemplar?: number
}

export type StyleDimension24Group =
  | "syntax_pacing"
  | "voice_colloquial"
  | "lexical_description"
  | "craft_restraint"

export type StyleDimension24Key =
  | "avgSentenceLength"
  | "sentenceLengthVariance"
  | "shortBeatRatio"
  | "longSentenceRatio"
  | "clauseDensity"
  | "paragraphPacing"
  | "dialogueRatio"
  | "colloquialDensity"
  | "sentenceFinalParticleRate"
  | "firstPersonRate"
  | "thirdPersonRate"
  | "interrogativeExclamativeRatio"
  | "actionVerbRatio"
  | "adjectiveRatio"
  | "adverbRatio"
  | "concreteSensoryDensity"
  | "abstractEmotionRatio"
  | "lexicalDiversity"
  | "simileMetaphorDensity"
  | "transitionMarkerDensity"
  | "aiSlopDensity"
  | "punctuationDiversity"
  | "repetitionRate"
  | "narrativeCompression"

export interface StyleDimension24Meta {
  id: StyleDimension24Key
  group: StyleDimension24Group
  label: string
  unit: "chars" | "ratio" | "per_1k" | "per_100" | "score"
}

export interface StyleDimension24Entry extends StyleDimension24Meta {
  value: number
  baselineValue?: number
  delta?: number
  drifted?: boolean
}

export interface StyleDimensions24Report {
  schemaVersion: 1
  dimensionCount: 24
  metrics: Record<StyleDimension24Key, number>
  dimensions: StyleDimension24Entry[]
  overallAlignmentScore: number
  driftedDimensions: StyleDimension24Key[]
  warnings: string[]
  summary: string
}

const STYLE_DIMENSIONS_24_META: readonly StyleDimension24Meta[] = [
  { id: "avgSentenceLength", group: "syntax_pacing", label: "平均句长", unit: "chars" },
  { id: "sentenceLengthVariance", group: "syntax_pacing", label: "句长标准差", unit: "chars" },
  { id: "shortBeatRatio", group: "syntax_pacing", label: "短句节拍占比", unit: "ratio" },
  { id: "longSentenceRatio", group: "syntax_pacing", label: "长句叙述占比", unit: "ratio" },
  { id: "clauseDensity", group: "syntax_pacing", label: "分句停顿密度", unit: "per_100" },
  { id: "paragraphPacing", group: "syntax_pacing", label: "段落平均句数", unit: "chars" },
  { id: "dialogueRatio", group: "voice_colloquial", label: "对话字符占比", unit: "ratio" },
  { id: "colloquialDensity", group: "voice_colloquial", label: "口语词密度", unit: "per_1k" },
  { id: "sentenceFinalParticleRate", group: "voice_colloquial", label: "句末语气词密度", unit: "per_1k" },
  { id: "firstPersonRate", group: "voice_colloquial", label: "第一人称密度", unit: "per_1k" },
  { id: "thirdPersonRate", group: "voice_colloquial", label: "第三人称密度", unit: "per_1k" },
  { id: "interrogativeExclamativeRatio", group: "voice_colloquial", label: "问叹句占比", unit: "ratio" },
  { id: "actionVerbRatio", group: "lexical_description", label: "动作动词密度", unit: "per_100" },
  { id: "adjectiveRatio", group: "lexical_description", label: "形容修饰占比", unit: "per_100" },
  { id: "adverbRatio", group: "lexical_description", label: "副词密度", unit: "per_100" },
  { id: "concreteSensoryDensity", group: "lexical_description", label: "具象感官词密度", unit: "per_1k" },
  { id: "abstractEmotionRatio", group: "lexical_description", label: "抽象情绪直述密度", unit: "per_1k" },
  { id: "lexicalDiversity", group: "lexical_description", label: "词汇双字丰富度", unit: "ratio" },
  { id: "simileMetaphorDensity", group: "craft_restraint", label: "比喻修辞密度", unit: "per_1k" },
  { id: "transitionMarkerDensity", group: "craft_restraint", label: "过渡词密度", unit: "per_1k" },
  { id: "aiSlopDensity", group: "craft_restraint", label: "AI套话密度", unit: "per_1k" },
  { id: "punctuationDiversity", group: "craft_restraint", label: "标点丰富度", unit: "ratio" },
  { id: "repetitionRate", group: "craft_restraint", label: "邻句重复率", unit: "ratio" },
  { id: "narrativeCompression", group: "craft_restraint", label: "叙事推进压缩比", unit: "score" },
]

const DIALOGUE_SEGMENT_RE = /(?:“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』)/g
const COLLOQUIAL_TOKEN_RE = /(?:嘛|呢|吧|呀|呗|嘿|呵|哼|呸|喂|哎|唉|咋|啥|俺|咱|甭|干嘛|咋回事|行不行|成不成|得了吧|怎么着|没准|少来|行了|得了|滚蛋|扯淡|屁话)/g
const PARTICLE_END_RE = /(?:嘛|呢|啊|吧|呀|呗|哦|嗯)[。！？…\s"”」』]*$/
const FIRST_PERSON_RE = /(?:我们|咱们|俺们|我|咱|俺)/g
const THIRD_PERSON_RE = /(?:他们|她们|它们|他|她|它)/g
const ACTION_VERB_RE = /(?:走|跑|冲|抓|握|举|推|拉|砍|刺|拔|跳|转身|抬手|迈步|扣动|甩|砸|躲|闪|扑|撞|翻|踏|掠|抽|挥|踢|盯|瞥|递|抢|挡|落|跨)/g
const ADJECTIVE_RE = /(?:漆黑|冰冷|苍白|巨大|微弱|刺眼|沉重|急促|锋利|破旧|阴沉|炙热|幽深|陡峭|斑驳|泛黄|浑浊|炽烈|荒凉|潮湿|粗糙|冰凉|惨白|暗红|的)/g
const ADVERB_RE = /(?:忽然|猛地|骤然|缓缓|渐渐|悄悄|狠狠|死死|微微|顿时|立刻|连忙|终于|竟然|居然|生硬地|轻轻地|重重地|地)/g
const SENSORY_RE = /(?:冷风|寒意|血腥|铁锈|焦糊|潮气|雨点|月光|火光|灯影|脚步声|喘息|心跳|嘶鸣|刺痛|发麻|粗糙|冰凉|滚烫|余温|尘土|阴影)/g
const ABSTRACT_EMOTION_RE = /(?:五味杂陈|心中一痛|悲愤交加|百感交集|心里很不是滋味|感到非常|情绪复杂|愤怒无比|喜悦之情|内心深处|陷入沉思)/g
const SIMILE_RE = /(?:仿佛|宛如|犹如|好似|像是|如同|宛若)/g
const TRANSITION_RE = /(?:次日|翌日|三天后|第二天|随后|转眼|与此同时|片刻后|当夜)/g
const AI_SLOP_RE = /(?:值得一提的是|总而言之|综上所述|不可否认|令人震惊的是|某种意义上|不禁|嘴角勾起一抹|眼神中闪过一丝|仿佛在诉说着)/g

function splitSentencesSafe(text: string): string[] {
  return text
    .split(/[。！？；…]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function countMatchesRe(text: string, re: RegExp): number {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`
  return (text.match(new RegExp(re.source, flags)) ?? []).length
}

function computeLexicalDiversity(text: string): number {
  const cjk = text.replace(/[^\u4e00-\u9fa5]/g, "")
  if (cjk.length < 4) return cjk.length > 0 ? 1 : 0
  const bigrams = new Set<string>()
  const total = cjk.length - 1
  for (let i = 0; i < total; i += 1) {
    bigrams.add(cjk.slice(i, i + 2))
  }
  return bigrams.size / total
}

function roundMetric(n: number): number {
  return Math.round(n * 1000) / 1000
}

/**
 * 确定性评估单段样本的双态指标与质量分。
 */
export function evaluateStyleCandidateMetrics(text: string): DualModeSampleMetrics & {
  colloquialScore: number
  narrativeScore: number
  beatMode: StyleBeatMode
  qualityScore: number
} {
  const trimmed = text.trim()
  const len = Math.max(trimmed.length, 1)
  const sentences = splitSentencesSafe(trimmed)
  const n = sentences.length
  const lengths = sentences.map((s) => s.length)
  const avgSentenceLen = n > 0 ? lengths.reduce((a, b) => a + b, 0) / n : 0
  const shortCount = lengths.filter((l) => l <= 15).length
  const longCount = lengths.filter((l) => l >= 26).length
  const shortSentenceRatio = n > 0 ? shortCount / n : 0
  const longSentenceRatio = n > 0 ? longCount / n : 0

  const dialogueChars = (trimmed.match(DIALOGUE_SEGMENT_RE) ?? []).reduce((a, m) => a + m.length, 0)
  const dialogueRatio = dialogueChars / len
  const colloquialHits = countMatchesRe(trimmed, COLLOQUIAL_TOKEN_RE) + sentences.filter((s) => PARTICLE_END_RE.test(s)).length
  const colloquialDensity = (colloquialHits / len) * 1000

  const commaDensity = (countMatchesRe(trimmed, /[，、：]/g) / len) * 100
  const sensoryHits = countMatchesRe(trimmed, SENSORY_RE)
  const actionHits = countMatchesRe(trimmed, ACTION_VERB_RE)
  const slopHits = countMatchesRe(trimmed, AI_SLOP_RE)

  const colloquialSignal =
    dialogueRatio * 45 +
    Math.min(colloquialDensity, 60) * 0.5 +
    shortSentenceRatio * 35 +
    (avgSentenceLen > 0 && avgSentenceLen <= 18 ? 15 : 0)
  const narrativeSignal =
    longSentenceRatio * 45 +
    Math.min(avgSentenceLen, 45) * 0.9 +
    Math.min(commaDensity, 12) * 2.2 +
    (dialogueRatio < 0.25 ? 12 : 0)

  const beatMode: StyleBeatMode =
    colloquialSignal >= narrativeSignal ? "colloquialShortBeat" : "narrativeLongSentence"

  const baseSignal = Math.max(colloquialSignal, narrativeSignal)
  const craftBonus = Math.min(20, sensoryHits * 4 + actionHits * 2.5)
  const lengthBonus = trimmed.length >= 30 && trimmed.length <= 600 ? 15 : trimmed.length >= 16 ? 8 : 0
  const slopPenalty = slopHits * 15
  const qualityScore = Math.max(0, Math.min(100, Math.round(baseSignal * 0.7 + craftBonus + lengthBonus - slopPenalty)))

  return {
    avgSentenceLen: roundMetric(avgSentenceLen),
    colloquialDensity: roundMetric(colloquialDensity),
    dialogueRatio: roundMetric(dialogueRatio),
    shortSentenceRatio: roundMetric(shortSentenceRatio),
    longSentenceRatio: roundMetric(longSentenceRatio),
    qualityScore,
    colloquialScore: roundMetric(colloquialSignal),
    narrativeScore: roundMetric(narrativeSignal),
    beatMode,
  }
}

function toDualModeExemplar(
  exemplar: StyleExemplar,
  maxChars: number,
  forcedMode?: StyleBeatMode,
): DualModeStyleExemplar {
  const evaluated = evaluateStyleCandidateMetrics(exemplar.text)
  const clipped = exemplar.text.length > maxChars ? exemplar.text.slice(0, maxChars) : exemplar.text
  return {
    ...exemplar,
    text: clipped,
    beatMode: forcedMode ?? evaluated.beatMode,
    qualityScore: evaluated.qualityScore,
    metrics: {
      avgSentenceLen: evaluated.avgSentenceLen,
      colloquialDensity: evaluated.colloquialDensity,
      dialogueRatio: evaluated.dialogueRatio,
      shortSentenceRatio: evaluated.shortSentenceRatio,
      longSentenceRatio: evaluated.longSentenceRatio,
      qualityScore: evaluated.qualityScore,
    },
  }
}

/**
 * 在兼容 pickTopKExemplars 的前提下固定配对输出双态高分样本：
 *   colloquialShortBeat（口语短节拍） + narrativeLongSentence（叙述长句）。
 */
export function selectDualModeExemplars(
  exemplars: readonly StyleExemplar[],
  options: SelectDualModeExemplarsOptions = {},
): DualModeExemplarPair {
  const pairCount = Math.max(1, options.pairCount ?? 2)
  const minQuality = options.minQualityScore ?? 0
  const maxChars = options.maxCharsPerExemplar ?? 2000

  const scored = exemplars
    .filter((ex) => ex.text.trim().length > 0)
    .map((ex) => {
      const explicitMode = (ex as { beatMode?: StyleBeatMode }).beatMode
      return toDualModeExemplar(ex, maxChars, explicitMode)
    })
    .filter((ex) => ex.qualityScore >= minQuality)

  const colloquialShortBeat = scored
    .filter((ex) => ex.beatMode === "colloquialShortBeat")
    .sort((a, b) => b.qualityScore - a.qualityScore || Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, pairCount)

  const narrativeLongSentence = scored
    .filter((ex) => ex.beatMode === "narrativeLongSentence")
    .sort((a, b) => b.qualityScore - a.qualityScore || Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, pairCount)

  const matchedPairs = Math.min(colloquialShortBeat.length, narrativeLongSentence.length, pairCount)
  const paired: DualModeStyleExemplar[] = []
  for (let i = 0; i < matchedPairs; i += 1) {
    paired.push(colloquialShortBeat[i]!, narrativeLongSentence[i]!)
  }

  return {
    colloquialShortBeat,
    narrativeLongSentence,
    paired,
    hasCompletePair: matchedPairs > 0,
  }
}

/**
 * 从原文段落确定性抽取双态高分原文样本（用于 style-extraction-engine 无额外 LLM 补全）。
 */
export function extractDualModeSamples(
  text: string,
  options: { chapterId?: string; perModeCount?: number } = {},
): DualModeExemplarPair {
  const perModeCount = Math.max(1, options.perModeCount ?? 2)
  const chapterId = options.chapterId ?? "sample"
  const paragraphs = text
    .split(/\n{2,}|\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 16)

  const candidates: StyleExemplar[] = paragraphs.map((p, idx) => ({
    exemplarId: `dual-${chapterId}-${idx}`,
    chapterId,
    text: p,
    markType: /[“"「『]/.test(p) ? "voice" : "style",
    createdAt: new Date(0).toISOString(),
  }))

  return selectDualModeExemplars(candidates, { pairCount: perModeCount })
}

function compute24RawMetrics(text: string): Record<StyleDimension24Key, number> {
  const trimmed = text.trim()
  if (!trimmed) {
    return Object.fromEntries(STYLE_DIMENSIONS_24_META.map((m) => [m.id, 0])) as Record<StyleDimension24Key, number>
  }
  const len = Math.max(trimmed.length, 1)
  const sentences = splitSentencesSafe(trimmed)
  const n = sentences.length
  const lengths = sentences.map((s) => s.length)
  const avgSentenceLength = n > 0 ? lengths.reduce((a, b) => a + b, 0) / n : 0
  const variance = n > 0 ? lengths.reduce((a, l) => a + (l - avgSentenceLength) ** 2, 0) / n : 0
  const sentenceLengthVariance = Math.sqrt(variance)
  const shortBeatRatio = n > 0 ? lengths.filter((l) => l <= 14).length / n : 0
  const longSentenceRatio = n > 0 ? lengths.filter((l) => l >= 28).length / n : 0
  const clauseDensity = (countMatchesRe(trimmed, /[，、：]/g) / len) * 100
  const paragraphs = trimmed.split(/\r?\n+/).filter((p) => p.trim().length > 0)
  const paragraphPacing = paragraphs.length > 0 ? n / paragraphs.length : n

  const dialogueChars = (trimmed.match(DIALOGUE_SEGMENT_RE) ?? []).reduce((a, m) => a + m.length, 0)
  const dialogueRatio = dialogueChars / len
  const colloquialHits = countMatchesRe(trimmed, COLLOQUIAL_TOKEN_RE)
  const colloquialDensity = (colloquialHits / len) * 1000
  const particleEndHits = sentences.filter((s) => PARTICLE_END_RE.test(s)).length
  const sentenceFinalParticleRate = (particleEndHits / len) * 1000
  const firstPersonRate = (countMatchesRe(trimmed, FIRST_PERSON_RE) / len) * 1000
  const thirdPersonRate = (countMatchesRe(trimmed, THIRD_PERSON_RE) / len) * 1000
  const qExCount = countMatchesRe(trimmed, /[？！?!]/g)
  const interrogativeExclamativeRatio = n > 0 ? Math.min(1, qExCount / n) : 0

  const actionCount = countMatchesRe(trimmed, ACTION_VERB_RE)
  const actionVerbRatio = (actionCount / len) * 100
  const adjCount = countMatchesRe(trimmed, ADJECTIVE_RE)
  const adjectiveRatio = (adjCount / len) * 100
  const adverbRatio = (countMatchesRe(trimmed, ADVERB_RE) / len) * 100
  const concreteSensoryDensity = (countMatchesRe(trimmed, SENSORY_RE) / len) * 1000
  const abstractEmotionRatio = (countMatchesRe(trimmed, ABSTRACT_EMOTION_RE) / len) * 1000
  const lexicalDiversity = computeLexicalDiversity(trimmed)

  const simileMetaphorDensity = (countMatchesRe(trimmed, SIMILE_RE) / len) * 1000
  const transitionMarkerDensity = (countMatchesRe(trimmed, TRANSITION_RE) / len) * 1000
  const aiSlopDensity = (countMatchesRe(trimmed, AI_SLOP_RE) / len) * 1000
  const punctCategories = [/[，,]/, /[。.]/, /[？?]/, /[！!]/, /[；;]/, /[—…]/, /[“"「『]/]
  const punctuationDiversity = punctCategories.filter((r) => r.test(trimmed)).length / punctCategories.length

  let repeatedOpeners = 0
  for (let i = 1; i < sentences.length; i += 1) {
    if (sentences[i]!.slice(0, 2) === sentences[i - 1]!.slice(0, 2)) repeatedOpeners += 1
  }
  const repetitionRate = n > 1 ? repeatedOpeners / (n - 1) : 0
  const dialogueSentences = sentences.filter((s) => /[“"「『]/.test(s)).length
  const narrativeCompression = Math.min(10, (actionCount + dialogueSentences) / Math.max(adjCount * 0.5 + 1, 1))

  return {
    avgSentenceLength: roundMetric(avgSentenceLength),
    sentenceLengthVariance: roundMetric(sentenceLengthVariance),
    shortBeatRatio: roundMetric(shortBeatRatio),
    longSentenceRatio: roundMetric(longSentenceRatio),
    clauseDensity: roundMetric(clauseDensity),
    paragraphPacing: roundMetric(paragraphPacing),
    dialogueRatio: roundMetric(dialogueRatio),
    colloquialDensity: roundMetric(colloquialDensity),
    sentenceFinalParticleRate: roundMetric(sentenceFinalParticleRate),
    firstPersonRate: roundMetric(firstPersonRate),
    thirdPersonRate: roundMetric(thirdPersonRate),
    interrogativeExclamativeRatio: roundMetric(interrogativeExclamativeRatio),
    actionVerbRatio: roundMetric(actionVerbRatio),
    adjectiveRatio: roundMetric(adjectiveRatio),
    adverbRatio: roundMetric(adverbRatio),
    concreteSensoryDensity: roundMetric(concreteSensoryDensity),
    abstractEmotionRatio: roundMetric(abstractEmotionRatio),
    lexicalDiversity: roundMetric(lexicalDiversity),
    simileMetaphorDensity: roundMetric(simileMetaphorDensity),
    transitionMarkerDensity: roundMetric(transitionMarkerDensity),
    aiSlopDensity: roundMetric(aiSlopDensity),
    punctuationDiversity: roundMetric(punctuationDiversity),
    repetitionRate: roundMetric(repetitionRate),
    narrativeCompression: roundMetric(narrativeCompression),
  }
}

function isStyle24Report(value: unknown): value is StyleDimensions24Report {
  return Boolean(value && typeof value === "object" && "dimensionCount" in value && "metrics" in value)
}

function resolveBaselineMetrics(
  baselineProfile?: StyleDimensions24Report | BookStyleProfile,
): { metrics?: Record<StyleDimension24Key, number>; constraints: string[] } {
  if (!baselineProfile) return { constraints: [] }
  if (isStyle24Report(baselineProfile)) return { metrics: baselineProfile.metrics, constraints: [] }
  const constraints: string[] = []
  if (/短句/.test(baselineProfile.sentenceStyle)) constraints.push("prefer_short_sentence")
  if (/克制/.test(baselineProfile.rhetoricDensity)) constraints.push("restrain_rhetoric")
  if (/动作/.test(baselineProfile.emotionRendering)) constraints.push("prefer_action_emotion")
  if (baselineProfile.dimensions24?.metrics) {
    return { metrics: baselineProfile.dimensions24.metrics, constraints }
  }
  const sampleText = (baselineProfile.samples ?? []).join("\n\n").trim()
  if (sampleText) {
    return { metrics: compute24RawMetrics(sampleText), constraints }
  }
  return { constraints }
}

/**
 * 确定性 24 维风格档案自审报告（涵盖节奏/句长方差/口语密度/动作占比/形容词比等 24 维）。
 */
export function evaluateStyleDimensions24(
  text: string,
  baselineProfile?: StyleDimensions24Report | BookStyleProfile,
): StyleDimensions24Report {
  const metrics = compute24RawMetrics(text)
  const baseline = resolveBaselineMetrics(baselineProfile)
  const driftedDimensions: StyleDimension24Key[] = []
  const warnings: string[] = []
  let penaltyTotal = 0

  const dimensions: StyleDimension24Entry[] = STYLE_DIMENSIONS_24_META.map((meta) => {
    const val = metrics[meta.id]
    if (!baseline.metrics) return { ...meta, value: val }
    const baseVal = baseline.metrics[meta.id]
    const delta = roundMetric(val - baseVal)
    const floor = meta.unit === "ratio" ? 0.15 : meta.unit === "chars" ? 4 : meta.unit === "per_100" ? 1.5 : 8
    const relDrift = Math.abs(delta) / Math.max(Math.abs(baseVal), floor)
    const drifted = relDrift > 0.45
    if (drifted) {
      driftedDimensions.push(meta.id)
      penaltyTotal += Math.min(10, relDrift * 6)
      warnings.push(`${meta.label}(${meta.id}) 偏移基线：当前 ${val} vs 基线 ${baseVal}`)
    }
    return { ...meta, value: val, baselineValue: baseVal, delta, drifted }
  })

  if (metrics.aiSlopDensity > 3) {
    warnings.push(`AI套话密度偏高 (${metrics.aiSlopDensity}/千字)`)
    penaltyTotal += Math.min(20, metrics.aiSlopDensity * 2.5)
  }
  if (metrics.abstractEmotionRatio > 4) {
    warnings.push(`抽象情绪直述密度偏高 (${metrics.abstractEmotionRatio}/千字)`)
    penaltyTotal += Math.min(12, metrics.abstractEmotionRatio * 2)
  }
  if (baseline.constraints.includes("prefer_short_sentence") && metrics.avgSentenceLength > 26) {
    warnings.push(`违反基线短句约束：平均句长 ${metrics.avgSentenceLength} > 26`)
    penaltyTotal += 10
  }
  if (baseline.constraints.includes("restrain_rhetoric") && metrics.simileMetaphorDensity > 5) {
    warnings.push(`违反基线克制修辞约束：比喻密度 ${metrics.simileMetaphorDensity}/千字`)
    penaltyTotal += 8
  }

  const overallAlignmentScore = Math.max(0, Math.min(100, Math.round(100 - penaltyTotal)))
  const summary =
    `24维风格自审得分 ${overallAlignmentScore}/100` +
    (driftedDimensions.length > 0 ? `；偏移维度 ${driftedDimensions.length} 项` : "；维度均衡")

  return {
    schemaVersion: 1,
    dimensionCount: 24,
    metrics,
    dimensions,
    overallAlignmentScore,
    driftedDimensions,
    warnings,
    summary,
  }
}
