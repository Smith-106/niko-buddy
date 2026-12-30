// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * recipe-deriver.ts — 零 LLM 确定性拆书配方反推器 (#169 BookAnalysis → PipelineRecipe)
 *
 * 从 BookStyleProfile / BookStructureProfile / ExtractedCharacter 确定性推导
 * PipelineRecipeDraft：
 * - 零 LLM、零随机数、零时钟依赖：同输入恒产出逐字段相同的草稿；
 * - 全部输出经 `validateAndNormalizePipelineRecipe` 强校验（P0 恒锁 true、postAccept 恒只读）。
 */

import {
  BUILTIN_RECIPE_BY_ID,
  clampPreviousChaptersLookback,
  validateAndNormalizePipelineRecipe,
  type PipelineRecipeV1,
  type RetrievalSourceWeights,
  type StyleSidecarTier,
  type ThrillPullPolicy,
} from "../control-plane/pipeline-recipe"
import { resolveGenreProfile, type GenreProfileId } from "../genre-profile"
import type { BookStructureProfile, BookStyleProfile, ExtractedCharacter } from "./types"

export interface DeriveRecipeFromBookAnalysisInput {
  readonly bookTitle?: string
  readonly genreHint?: string
  readonly styleProfile?: BookStyleProfile
  readonly structureProfile?: BookStructureProfile
  readonly characters?: readonly ExtractedCharacter[]
}

export interface PipelineRecipeDraft {
  readonly recipe: PipelineRecipeV1
  readonly baseBuiltinId: string
  readonly confidence: "high" | "medium" | "low"
  readonly signals: readonly string[]
  readonly rationale: readonly string[]
}

type ArchetypeKey = "commercial" | "mystery" | "hard_scifi" | "literary" | "light_novel" | "slice_of_life"

interface ArchetypeMatch {
  readonly archetype: ArchetypeKey
  readonly baseBuiltinId: string
  readonly genreProfileId: GenreProfileId
  readonly thrillPullPolicy: ThrillPullPolicy
  readonly score: number
  readonly signals: readonly string[]
}

const ARCHETYPE_KEYWORD_RULES: ReadonlyArray<{
  readonly archetype: ArchetypeKey
  readonly pattern: RegExp
  readonly weight: number
  readonly label: string
}> = [
  { archetype: "light_novel", pattern: /(?:轻小说|二次元|吐槽|颜艺|异世界|轻喜|沙雕|萌|日轻|校园日常)/, weight: 4, label: "轻小说/二次元语态" },
  { archetype: "light_novel", pattern: /(?:高对白|口语化强|节奏轻快|欢脱|对话密集|俏皮)/, weight: 2.5, label: "轻快高对白节奏" },
  { archetype: "mystery", pattern: /(?:推理|悬疑|密室|侦探|刑侦|不在场证明|物证|线索|凶手|破案|叙诡)/, weight: 4, label: "悬疑推理线索特征" },
  { archetype: "hard_scifi", pattern: /(?:硬科幻|科幻|星际|曲率|轨道|量子|物理|推演|赛博|宇宙学|人工智能)/, weight: 4, label: "硬科幻推演特征" },
  { archetype: "literary", pattern: /(?:严肃文学|纯文学|现实主义|慢热|抒情|克制|留白|内敛|意象|心理描写|长句|沉郁|苍凉|文学性)/, weight: 3.5, label: "慢热文学/克制语体" },
  { archetype: "slice_of_life", pattern: /(?:种田|日常|治愈|美食|经商|家长里短|温馨|田园|慢生活|世情)/, weight: 3.5, label: "日常治愈/种田特征" },
  { archetype: "commercial", pattern: /(?:爽文|打脸|快节奏|升级|系统|金手指|反杀|装逼|高密冲突|强钩子|玄幻|仙侠|修仙|热血)/, weight: 3.5, label: "快节奏商业爽文特征" },
]

function stableShortHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36).padStart(7, "0").slice(0, 7)
}

function collectStyleCorpus(input: DeriveRecipeFromBookAnalysisInput): string {
  const s = input.styleProfile
  const parts: string[] = [
    input.bookTitle ?? "",
    input.genreHint ?? "",
    s?.narrativeDensity ?? "",
    s?.descriptionWeight ?? "",
    s?.emotionRendering ?? "",
    s?.sentenceStyle ?? "",
    s?.rhetoricDensity ?? "",
    s?.transitionStyle ?? "",
    s?.narrativeVoice ?? "",
    s?.dialogueStyle ?? "",
    s?.thematicHabits ?? "",
    s?.constitution ?? "",
    input.structureProfile?.goldenThree?.openingRetentionSummary ?? "",
    input.structureProfile?.worldviewGoldfinger?.highConceptPitch ?? "",
  ]
  return parts.filter(Boolean).join("\n")
}

function averageBeatMetric(
  beats: readonly BookStructureProfile["chapterBeats"][number][],
  getter: (beat: BookStructureProfile["chapterBeats"][number]) => number,
): number | null {
  if (beats.length === 0) return null
  return beats.reduce((acc, b) => acc + (getter(b) || 0), 0) / beats.length
}

function sumPayoffCounts(
  payoffs: Readonly<Record<string, number>> | undefined,
  keys: readonly string[],
): number {
  if (!payoffs) return 0
  return keys.reduce((total, key) => total + (payoffs[key] ?? 0), 0)
}

function addArchetypeSignal(
  matched: boolean,
  key: ArchetypeKey,
  weight: number,
  label: string,
  scores: Record<ArchetypeKey, number>,
  signalsByArchetype: Record<ArchetypeKey, string[]>,
): void {
  if (!matched) return
  scores[key] += weight
  signalsByArchetype[key].push(label)
}

function scoreStructureSignals(
  structure: BookStructureProfile | undefined,
  scores: Record<ArchetypeKey, number>,
  signalsByArchetype: Record<ArchetypeKey, string[]>,
): { avgDialogueRatio: number | null; avgTension: number | null } {
  if (!structure) return { avgDialogueRatio: null, avgTension: null }
  const beats = structure.chapterBeats ?? []
  const avgDialogueRatio = averageBeatMetric(beats, (b) => b.dialogueRatio)
  const avgTension = averageBeatMetric(beats, (b) => b.tensionScore)
  const payoffs = structure.payoffCounts
  const commercialPayoffs = sumPayoffCounts(payoffs, ["face_slap", "upgrade", "harvest"])
  const mysteryPayoffs = sumPayoffCounts(payoffs, ["mystery_reveal", "reversal"])
  const comedyPayoffs = sumPayoffCounts(payoffs, ["comedy"])
  const angstPayoffs = sumPayoffCounts(payoffs, ["angst"])
  const dialoguePct = avgDialogueRatio !== null ? Math.round(avgDialogueRatio * 100) : 0

  addArchetypeSignal(commercialPayoffs >= 2 || (avgTension !== null && avgTension >= 7.2), "commercial", 3.5, "高频爽点/高张力曲线", scores, signalsByArchetype)
  addArchetypeSignal(mysteryPayoffs >= 2, "mystery", 3.5, "高频揭谜/反转结构", scores, signalsByArchetype)
  addArchetypeSignal(comedyPayoffs >= 2 && dialoguePct >= 38, "light_novel", 3.5, "高频喜剧吐槽与高对白占比", scores, signalsByArchetype)
  addArchetypeSignal(dialoguePct >= 45, "light_novel", 2.5, `高对白占比(${dialoguePct}%)`, scores, signalsByArchetype)
  addArchetypeSignal(commercialPayoffs === 0 && (angstPayoffs >= 2 || (avgTension !== null && avgTension <= 5.2)), "literary", 3, "低爽点密度/慢热情绪铺陈", scores, signalsByArchetype)
  return { avgDialogueRatio, avgTension }
}

function scoreDimensions24Signals(
  style: BookStyleProfile | undefined,
  scores: Record<ArchetypeKey, number>,
  signalsByArchetype: Record<ArchetypeKey, string[]>,
): void {
  const metrics = style?.dimensions24?.metrics
  if (!metrics) return
  if (metrics.dialogueRatio >= 0.45) {
    scores.light_novel += 3
    signalsByArchetype.light_novel.push(`24维高对白占比(${Math.round(metrics.dialogueRatio * 100)}%)`)
  }
  if (metrics.avgSentenceLength >= 26 && metrics.shortBeatRatio <= 0.3) {
    scores.literary += 3
    signalsByArchetype.literary.push(`长句文学节奏(均句长${Math.round(metrics.avgSentenceLength)}字)`)
  }
  if (metrics.shortBeatRatio >= 0.5 && metrics.avgSentenceLength <= 18) {
    scores.commercial += 2.5
    signalsByArchetype.commercial.push(`短句快节奏(短句比${Math.round(metrics.shortBeatRatio * 100)}%)`)
  }
}

function resolveArchetype(input: DeriveRecipeFromBookAnalysisInput): {
  match: ArchetypeMatch
  avgDialogueRatio: number | null
  avgTension: number | null
} {
  const scores: Record<ArchetypeKey, number> = {
    commercial: 0,
    mystery: 0,
    hard_scifi: 0,
    literary: 0,
    light_novel: 0,
    slice_of_life: 0,
  }
  const signalsByArchetype: Record<ArchetypeKey, string[]> = {
    commercial: [],
    mystery: [],
    hard_scifi: [],
    literary: [],
    light_novel: [],
    slice_of_life: [],
  }

  const corpus = collectStyleCorpus(input)
  for (const rule of ARCHETYPE_KEYWORD_RULES) {
    if (rule.pattern.test(corpus)) {
      scores[rule.archetype] += rule.weight
      signalsByArchetype[rule.archetype].push(rule.label)
    }
  }

  const hintedProfile = resolveGenreProfile(input.genreHint)
  if (hintedProfile) {
    if (hintedProfile.id === "mystery" || hintedProfile.id === "horror") scores.mystery += 5
    else if (hintedProfile.id === "scifi") scores.hard_scifi += 5
    else if (hintedProfile.id === "literary" || hintedProfile.id === "historical") scores.literary += 5
    else if (hintedProfile.id === "light_novel") scores.light_novel += 5
    else if (hintedProfile.id === "farming" || hintedProfile.id === "romance" || hintedProfile.id === "modern_romance") {
      scores.slice_of_life += 5
    } else if (hintedProfile.id === "xuanhuan" || hintedProfile.id === "xianxia" || hintedProfile.id === "urban") {
      scores.commercial += 5
    }
  }

  const { avgDialogueRatio, avgTension } = scoreStructureSignals(input.structureProfile, scores, signalsByArchetype)
  scoreDimensions24Signals(input.styleProfile, scores, signalsByArchetype)

  const priorityOrder: readonly ArchetypeKey[] = [
    "mystery",
    "hard_scifi",
    "light_novel",
    "literary",
    "slice_of_life",
    "commercial",
  ]
  let best: ArchetypeKey = "commercial"
  let bestScore = -1
  for (const key of priorityOrder) {
    if (scores[key] > bestScore) {
      bestScore = scores[key]
      best = key
    }
  }
  if (bestScore <= 0) {
    best = "commercial"
  }

  const archetypeMeta: Record<
    ArchetypeKey,
    { baseBuiltinId: string; genreProfileId: GenreProfileId; thrillPullPolicy: ThrillPullPolicy }
  > = {
    commercial: { baseBuiltinId: "commercial-web-serial", genreProfileId: "xuanhuan", thrillPullPolicy: "commercial" },
    mystery: { baseBuiltinId: "mystery-detective", genreProfileId: "mystery", thrillPullPolicy: "mystery" },
    hard_scifi: { baseBuiltinId: "hard-scifi-worldbuilding", genreProfileId: "scifi", thrillPullPolicy: "hard_scifi" },
    literary: { baseBuiltinId: "literary-character-study", genreProfileId: "literary", thrillPullPolicy: "literary" },
    light_novel: { baseBuiltinId: "slice-of-life-romance", genreProfileId: "light_novel", thrillPullPolicy: "slice_of_life" },
    slice_of_life: { baseBuiltinId: "slice-of-life-romance", genreProfileId: "farming", thrillPullPolicy: "slice_of_life" },
  }

  const meta = archetypeMeta[best]
  return {
    match: {
      archetype: best,
      baseBuiltinId: meta.baseBuiltinId,
      genreProfileId: hintedProfile?.id ?? meta.genreProfileId,
      thrillPullPolicy: meta.thrillPullPolicy,
      score: Math.max(0, bestScore),
      signals: signalsByArchetype[best],
    },
    avgDialogueRatio,
    avgTension,
  }
}

const ARCHETYPE_DEFAULTS: Readonly<Record<ArchetypeKey, {
  readonly lookback: number
  readonly styleSensitive: boolean
  readonly authorStyle: "plotter" | "hybrid" | "discovery"
  readonly noForcedStructure: boolean
  readonly literaryPolish: boolean
}>> = {
  commercial: { lookback: 3, styleSensitive: false, authorStyle: "plotter", noForcedStructure: false, literaryPolish: false },
  mystery: { lookback: 5, styleSensitive: false, authorStyle: "plotter", noForcedStructure: false, literaryPolish: false },
  hard_scifi: { lookback: 4, styleSensitive: false, authorStyle: "hybrid", noForcedStructure: false, literaryPolish: false },
  literary: { lookback: 6, styleSensitive: true, authorStyle: "discovery", noForcedStructure: true, literaryPolish: true },
  light_novel: { lookback: 4, styleSensitive: true, authorStyle: "hybrid", noForcedStructure: false, literaryPolish: true },
  slice_of_life: { lookback: 4, styleSensitive: true, authorStyle: "discovery", noForcedStructure: true, literaryPolish: true },
}

const DEFAULT_DERIVED_SOURCE_WEIGHTS: RetrievalSourceWeights = {
  keyword: 1,
  vector: 1,
  graph: 0.95,
  canon: 0.9,
  recent_chapter: 0.75,
}

function buildDerivedGenreContextHint(
  baseHint: string | undefined,
  archetype: ArchetypeKey,
  narrativeDensity: string | undefined,
): string {
  const parts: string[] = []
  if (baseHint) parts.push(baseHint)
  if (archetype === "light_novel") {
    parts.push("轻小说语境：强调对白吐槽节奏、角色互动化学反应与轻快推进感，不强求沉重苦大仇深或套路打脸。")
  }
  if (narrativeDensity?.trim()) {
    parts.push(`参考拆书叙事密度：${narrativeDensity.trim()}`)
  }
  return parts.join(" ")
}

function resolveDerivedConfidence(score: number): PipelineRecipeDraft["confidence"] {
  if (score >= 6) return "high"
  if (score >= 2.5) return "medium"
  return "low"
}

/**
 * 零 LLM 确定性从拆书画像反推 `PipelineRecipeDraft`。
 */
export function derivePipelineRecipeFromBookAnalysis(
  input: DeriveRecipeFromBookAnalysisInput,
): PipelineRecipeDraft {
  const { match, avgDialogueRatio } = resolveArchetype(input)
  const base = BUILTIN_RECIPE_BY_ID.get(match.baseBuiltinId) ?? BUILTIN_RECIPE_BY_ID.get("commercial-web-serial")!
  const defaults = ARCHETYPE_DEFAULTS[match.archetype]
  const bookTitle = input.bookTitle?.trim() || "未命名拆书"

  const characters = input.characters ?? []
  const explicitNoAntagonist = characters.length > 0 && !characters.some((c) => c.category === "antagonist")
  const hasLongConstitution = Boolean(input.styleProfile?.constitution && input.styleProfile.constitution.trim().length >= 80)
  const styleSidecarTier: StyleSidecarTier = defaults.styleSensitive || hasLongConstitution ? "protected" : "compressible"
  const previousChaptersLookback = clampPreviousChaptersLookback(defaults.lookback)

  const baseWeights = base.context?.sourceWeights ?? DEFAULT_DERIVED_SOURCE_WEIGHTS
  const sourceWeights: RetrievalSourceWeights =
    match.archetype === "light_novel" ? { ...baseWeights, vector: 1.15, recent_chapter: 1.2 } : baseWeights

  const requireAntagonistOnInit = defaults.noForcedStructure || explicitNoAntagonist
    ? false
    : (base.stages?.requireAntagonistOnInit ?? true)
  const requireVolumesOnInit = defaults.noForcedStructure ? false : (base.stages?.requireVolumesOnInit ?? true)
  const fingerprint = `${bookTitle}|${match.archetype}|${match.genreProfileId}|${previousChaptersLookback}|${styleSidecarTier}`

  const recipe = validateAndNormalizePipelineRecipe({
    schemaVersion: 1,
    id: `book-analysis-${match.archetype}-${stableShortHash(fingerprint)}`,
    name: `${bookTitle} · 衍生配方`,
    description: `基于《${bookTitle}》拆书画像自动推导（基底：${base.name}）。`,
    genreProfileId: match.genreProfileId,
    review: {
      ...base.review,
      thrillPullPolicy: match.thrillPullPolicy,
      genreContextHint: buildDerivedGenreContextHint(
        base.review?.genreContextHint,
        match.archetype,
        input.styleProfile?.narrativeDensity,
      ),
    },
    context: { sourceWeights, previousChaptersLookback, styleSidecarTier },
    stages: {
      ...base.stages,
      authorStyle: defaults.authorStyle,
      requireAntagonistOnInit,
      requireVolumesOnInit,
      outlineThrillSoftGateEnabled: match.archetype === "commercial",
      literaryPolishAfterGate: defaults.literaryPolish,
      sceneBreakdownEnabled: !defaults.noForcedStructure,
    },
    postAccept: { enabled: true, allowMutation: false },
    consistencyHardGateLocked: true,
    source: "book_analysis",
    sourceBookTitle: bookTitle,
  })

  const rationale: string[] = [
    `匹配基底配方：${base.name}（体裁：${match.genreProfileId}，评审策略：${match.thrillPullPolicy}）`,
    `前情回看窗口：${previousChaptersLookback} 章，文风侧车层级：${styleSidecarTier}`,
    `开书模式：${defaults.authorStyle}（强制反派=${requireAntagonistOnInit ? "是" : "否"}，强制分卷=${requireVolumesOnInit ? "是" : "否"}）`,
  ]
  if (avgDialogueRatio !== null) {
    rationale.push(`检测到样本平均对白占比约 ${Math.round(avgDialogueRatio * 100)}%`)
  }

  return {
    recipe,
    baseBuiltinId: match.baseBuiltinId,
    confidence: resolveDerivedConfidence(match.score),
    signals: match.signals.length > 0 ? match.signals : ["默认商业基线回落"],
    rationale,
  }
}
