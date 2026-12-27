// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 多书横向对比学习矩阵（Benchmark Matrix）与写后 24 维偏差自校准闭环（Issue #58）。
 *
 * 100% 零 LLM、零磁盘写副作用的纯函数引擎，同时供前端 UI 与 MCP 工具
 * （`creative.compare_book_analyses`）复用：
 * 1. `buildBookBenchmarkMatrix`: 计算 2–10 本拆书在 24 维文风指纹与商业结构指标上的 P25 / Median / P75 包络线；
 * 2. `fuseBenchmarkToStylePreset`: 将多书包络线融合为一份脱敏原创的「赛道级文风宪法」`BookStyleProfile`；
 * 3. `evaluateProjectStyleSelfCalibration`: 对比最近 N 章正文与目标风格基线（单书预设或融合矩阵），
 *    定位 Top 3 漂移维度并生成精准简短的下一章微修正约束块。
 */
import {
  evaluateStyleDimensions24,
  type StyleDimension24Entry,
  type StyleDimension24Key,
  type StyleDimensions24Report,
} from "../de-ai/style-dual-mode"
import { PAYOFF_TYPE_LABELS, STORY_HOOK_LABELS } from "./story-structure-prompts"
import type { BookStructureProfile, BookStyleProfile, PayoffType, StoryHookType } from "./types"

export interface BenchmarkBookInput {
  bookId: string
  title: string
  styleProfile?: BookStyleProfile | null
  structureProfile?: BookStructureProfile | null
  sampleText?: string
}

export interface BenchmarkDimensionEnvelope {
  key: StyleDimension24Key
  label: string
  unit: StyleDimension24Entry["unit"]
  min: number
  p25: number
  median: number
  p75: number
  max: number
  values: Record<string, number>
}

export interface BenchmarkBookStructureRow {
  bookId: string
  title: string
  hasStyle24: boolean
  hasStructure: boolean
  avgSentenceLength?: number
  dialogueRatio?: number
  colloquialDensity?: number
  firstConflictCharOffset?: number
  avgTensionScore?: number
  topHook?: StoryHookType
  topPayoff?: PayoffType
}

export interface BenchmarkStructureSummary {
  booksWithStructure: number
  firstConflictMedian: number | null
  avgTensionMedian: number | null
  topCommonHooks: Array<{ hook: StoryHookType; label: string; totalCount: number }>
  topCommonPayoffs: Array<{ payoff: PayoffType; label: string; totalCount: number }>
}

export interface BookBenchmarkMatrix {
  schemaVersion: 1
  generatedAt: number
  bookCount: number
  books: BenchmarkBookStructureRow[]
  styleDimensions: BenchmarkDimensionEnvelope[]
  structureSummary: BenchmarkStructureSummary
  summaryMarkdown: string
}

export interface StyleCalibrationDriftItem {
  key: StyleDimension24Key
  label: string
  unit: StyleDimension24Entry["unit"]
  actual: number
  targetMedian: number
  targetMin?: number
  targetMax?: number
  direction: "too_high" | "too_low"
  severityScore: number
  correctionHint: string
}

export interface ProjectStyleCalibrationReport {
  schemaVersion: 1
  generatedAt: number
  chapterCount: number
  alignmentScore: number
  drifted: boolean
  topDrifts: StyleCalibrationDriftItem[]
  nextChapterMicroConstraints: string
  summary: string
}

const MAX_BENCHMARK_BOOKS = 10

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  if (sorted.length === 1) return sorted[0]!
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  const weight = idx - lo
  return round3(sorted[lo]! * (1 - weight) + sorted[hi]! * weight)
}

function resolveBookDimensions24(book: BenchmarkBookInput): StyleDimensions24Report | null {
  if (book.styleProfile?.dimensions24?.metrics) {
    return book.styleProfile.dimensions24
  }
  const sampleFromProfile = (book.styleProfile?.samples ?? []).join("\n\n").trim()
  const text = (book.sampleText?.trim() || sampleFromProfile).trim()
  if (!text) return null
  return evaluateStyleDimensions24(text)
}

function pickTopKey<T extends string>(counts: Partial<Record<T, number>>, ignoreKey: T): T | undefined {
  let bestKey: T | undefined
  let bestVal = 0
  for (const [k, v] of Object.entries(counts) as Array<[T, number | undefined]>) {
    if (k === ignoreKey || !v || v <= bestVal) continue
    bestKey = k
    bestVal = v
  }
  return bestKey
}

const REFERENCE_META = evaluateStyleDimensions24("他推开门。\"走吧。\"风吹过长街。").dimensions.map((d) => ({
  id: d.id,
  group: d.group,
  label: d.label,
  unit: d.unit,
}))

/**
 * 构建 2–10 本拆书作品的多书横向对比矩阵（零 LLM）。
 */
export function buildBookBenchmarkMatrix(booksInput: readonly BenchmarkBookInput[]): BookBenchmarkMatrix {
  const capped = booksInput.slice(0, MAX_BENCHMARK_BOOKS)
  const resolved = capped.map((book) => ({
    book,
    dim24: resolveBookDimensions24(book),
  }))

  const rows: BenchmarkBookStructureRow[] = []
  const hookTotals: Partial<Record<StoryHookType, number>> = {}
  const payoffTotals: Partial<Record<PayoffType, number>> = {}
  const conflictOffsets: number[] = []
  const tensionMeans: number[] = []

  for (const { book, dim24 } of resolved) {
    const struct = book.structureProfile ?? null
    let avgTension: number | undefined
    let topHook: StoryHookType | undefined
    let topPayoff: PayoffType | undefined

    if (struct) {
      conflictOffsets.push(struct.goldenThree.firstConflictCharOffset)
      if (struct.chapterBeats.length > 0) {
        avgTension = round3(
          struct.chapterBeats.reduce((sum, b) => sum + b.tensionScore, 0) / struct.chapterBeats.length,
        )
        tensionMeans.push(avgTension)
      }
      topHook = pickTopKey(struct.hookCounts, "other")
      topPayoff = pickTopKey(struct.payoffCounts, "none")
      for (const [k, v] of Object.entries(struct.hookCounts) as Array<[StoryHookType, number]>) {
        if (k !== "other" && v > 0) hookTotals[k] = (hookTotals[k] ?? 0) + v
      }
      for (const [k, v] of Object.entries(struct.payoffCounts) as Array<[PayoffType, number]>) {
        if (k !== "none" && v > 0) payoffTotals[k] = (payoffTotals[k] ?? 0) + v
      }
    }

    rows.push({
      bookId: book.bookId,
      title: book.title,
      hasStyle24: dim24 !== null,
      hasStructure: struct !== null,
      avgSentenceLength: dim24?.metrics.avgSentenceLength,
      dialogueRatio: dim24?.metrics.dialogueRatio,
      colloquialDensity: dim24?.metrics.colloquialDensity,
      firstConflictCharOffset: struct?.goldenThree.firstConflictCharOffset,
      avgTensionScore: avgTension,
      topHook,
      topPayoff,
    })
  }

  const styleDimensions: BenchmarkDimensionEnvelope[] = REFERENCE_META.map((meta) => {
    const values: Record<string, number> = {}
    const nums: number[] = []
    for (const { book, dim24 } of resolved) {
      if (!dim24) continue
      const val = dim24.metrics[meta.id]
      if (typeof val === "number" && Number.isFinite(val)) {
        values[book.bookId] = val
        nums.push(val)
      }
    }
    const sorted = nums.slice().sort((a, b) => a - b)
    return {
      key: meta.id,
      label: meta.label,
      unit: meta.unit,
      min: sorted[0] ?? 0,
      p25: percentile(sorted, 0.25),
      median: percentile(sorted, 0.5),
      p75: percentile(sorted, 0.75),
      max: sorted[sorted.length - 1] ?? 0,
      values,
    }
  })

  const sortedOffsets = conflictOffsets.slice().sort((a, b) => a - b)
  const sortedTensions = tensionMeans.slice().sort((a, b) => a - b)
  const topCommonHooks = (Object.entries(hookTotals) as Array<[StoryHookType, number]>)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([hook, totalCount]) => ({ hook, label: STORY_HOOK_LABELS[hook], totalCount }))
  const topCommonPayoffs = (Object.entries(payoffTotals) as Array<[PayoffType, number]>)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([payoff, totalCount]) => ({ payoff, label: PAYOFF_TYPE_LABELS[payoff], totalCount }))

  const structureSummary: BenchmarkStructureSummary = {
    booksWithStructure: conflictOffsets.length,
    firstConflictMedian: sortedOffsets.length > 0 ? Math.round(percentile(sortedOffsets, 0.5)) : null,
    avgTensionMedian: sortedTensions.length > 0 ? round3(percentile(sortedTensions, 0.5)) : null,
    topCommonHooks,
    topCommonPayoffs,
  }

  const summaryMarkdown = formatBenchmarkMarkdown(rows, styleDimensions, structureSummary)
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    bookCount: rows.length,
    books: rows,
    styleDimensions,
    structureSummary,
    summaryMarkdown,
  }
}

function formatBenchmarkMarkdown(
  rows: readonly BenchmarkBookStructureRow[],
  dims: readonly BenchmarkDimensionEnvelope[],
  structureSummary: BenchmarkStructureSummary,
): string {
  const keyDims = new Set<StyleDimension24Key>([
    "avgSentenceLength",
    "shortBeatRatio",
    "dialogueRatio",
    "colloquialDensity",
    "actionVerbRatio",
    "concreteSensoryDensity",
    "aiSlopDensity",
  ])
  const lines: string[] = [
    `# 多书横向对比矩阵（共 ${rows.length} 本）`,
    "",
    "## 核心 24 维文风包络线（P25 – 中位数 – P75）",
    "",
    "| 维度 | P25 | 中位数 | P75 | 范围 |",
    "| --- | ---: | ---: | ---: | --- |",
  ]
  for (const d of dims) {
    if (!keyDims.has(d.key)) continue
    lines.push(`| ${d.label} | ${d.p25} | **${d.median}** | ${d.p75} | ${d.min} ~ ${d.max} |`)
  }
  if (structureSummary.booksWithStructure > 0) {
    lines.push(
      "",
      "## 商业网文结构共性",
      "",
      `- 首冲突出现中位偏移：约 **${structureSummary.firstConflictMedian ?? "-"}** 字`,
      `- 单章张力中位值：**${structureSummary.avgTensionMedian ?? "-"} / 10**`,
      `- 高频章末钩子：${structureSummary.topCommonHooks.map((h) => `${h.label}(${h.totalCount})`).join("、") || "暂无"}`,
      `- 高频爽点形态：${structureSummary.topCommonPayoffs.map((p) => `${p.label}(${p.totalCount})`).join("、") || "暂无"}`,
    )
  }
  return lines.join("\n")
}

/**
 * 将多书对比矩阵融合为一份原创脱敏的「赛道级文风宪法」`BookStyleProfile`（Issue #58）。
 * 不携带任何单本原作的文本片段或角色名，只输出统计包络与可执行文风规则。
 */
export function fuseBenchmarkToStylePreset(
  matrix: BookBenchmarkMatrix,
  options: { trackLabel?: string } = {},
): BookStyleProfile {
  const trackLabel = options.trackLabel?.trim() || `${matrix.bookCount}本对标赛道融合`
  const byKey = new Map(matrix.styleDimensions.map((d) => [d.key, d]))
  const getMed = (k: StyleDimension24Key) => byKey.get(k)?.median ?? 0
  const getP25 = (k: StyleDimension24Key) => byKey.get(k)?.p25 ?? 0
  const getP75 = (k: StyleDimension24Key) => byKey.get(k)?.p75 ?? 0

  const metrics = {} as Record<StyleDimension24Key, number>
  const dimensions: StyleDimension24Entry[] = REFERENCE_META.map((meta) => {
    const val = getMed(meta.id)
    metrics[meta.id] = val
    return { ...meta, value: val }
  })
  const dimensions24: StyleDimensions24Report = {
    schemaVersion: 1,
    dimensionCount: 24,
    metrics,
    dimensions,
    overallAlignmentScore: 100,
    driftedDimensions: [],
    warnings: [],
    summary: `赛道融合 24 维中位基线（来源 ${matrix.bookCount} 本对标书）`,
  }

  const avgLen = getMed("avgSentenceLength")
  const dlgPct = Math.round(getMed("dialogueRatio") * 100)
  const dlgRange = `${Math.round(getP25("dialogueRatio") * 100)}%–${Math.round(getP75("dialogueRatio") * 100)}%`
  const shortPct = Math.round(getMed("shortBeatRatio") * 100)
  const col = getMed("colloquialDensity")
  const sensory = getMed("concreteSensoryDensity")
  const para = getMed("paragraphPacing")

  const voiceStyleGuide: NonNullable<BookStyleProfile["voiceStyleGuide"]> = {
    punctuationStyle: `${trackLabel}：句长维持在 ${avgLen.toFixed(1)} 字（P25–P75：${getP25("avgSentenceLength").toFixed(1)}–${getP75("avgSentenceLength").toFixed(1)} 字），短句占比约 ${shortPct}%，中文双引号配精准停顿`,
    paragraphStyle: `段均约 ${para.toFixed(1)} 句，动作与对白分行增强手机端呼吸感，具象感官词目标 ≥ ${sensory.toFixed(1)}/千字`,
    dialogueTagStyle: `对白占比 ${dlgRange}（中位 ${dlgPct}%），口语密度约 ${col.toFixed(1)}/千字，用动作/微表情替代机械「说道」`,
  }

  const constitution = [
    `本风格（${trackLabel}）由 ${matrix.bookCount} 部同赛道作品的 24 维指纹中位数融合生成，已彻底脱敏，不含任何单本原作人名或桥段。`,
    `写作须严格贴合：句长 ${getP25("avgSentenceLength").toFixed(1)}–${getP75("avgSentenceLength").toFixed(1)} 字、对白占比 ${dlgRange}、高动作动词推进、低 AI 套话密度。`,
  ].join(" ")

  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    sampledChapterIds: [],
    narrativeVoice: getMed("firstPersonRate") > getMed("thirdPersonRate")
      ? "以第一人称贴身视角推进，强化临场反差与内心吐槽"
      : "第三人称限知紧贴主角视角，动作先行、克制全知说教",
    sentenceStyle: `平均句长 ${avgLen.toFixed(1)} 字（包络 ${getP25("avgSentenceLength").toFixed(1)}–${getP75("avgSentenceLength").toFixed(1)} 字），短句占比约 ${shortPct}%`,
    dialogueStyle: `对白占比 ${dlgRange}（中位 ${dlgPct}%），口语密度 ${col.toFixed(1)}/千字`,
    narrativeDensity: `段均 ${para.toFixed(1)} 句，压缩比 ${getMed("narrativeCompression").toFixed(2)}`,
    descriptionWeight: `具象感官词 ${sensory.toFixed(1)}/千字，动作动词密度 ${getMed("actionVerbRatio").toFixed(1)}/百字`,
    emotionRendering: "以动作、微表情与对话潜台词外化情绪，减少抽象情绪直述",
    rhetoricDensity: `克制修辞（比喻密度中位 ${getMed("simileMetaphorDensity").toFixed(1)}/千字），杜绝 AI 解释腔`,
    transitionStyle: matrix.structureSummary.topCommonHooks.length > 0
      ? `章末优先采用：${matrix.structureSummary.topCommonHooks.map((h) => h.label).join(" / ")}`
      : "快速切场不拖沓，章末留冲突或信息差钩子",
    thematicHabits: `融合自 ${matrix.bookCount} 本赛道样本的通用节奏标尺（原创脱敏，禁抄任何原作设定）`,
    samples: [],
    constitution,
    voiceStyleGuide,
    dimensions24,
  }
}

function buildCorrectionHint(
  meta: { id: StyleDimension24Key; label: string; unit: StyleDimension24Entry["unit"] },
  actual: number,
  target: number,
  direction: "too_high" | "too_low",
): string {
  const high = direction === "too_high"
  switch (meta.id) {
    case "avgSentenceLength":
      return high
        ? `句长偏长（当前 ${actual.toFixed(1)} vs 目标 ${target.toFixed(1)} 字）：下章主动拆分长叙述句，控制在 12–22 字短中句为主`
        : `句长偏碎（当前 ${actual.toFixed(1)} vs 目标 ${target.toFixed(1)} 字）：下章在景物/铺垫处适当合并连贯中长句`
    case "dialogueRatio":
      return high
        ? `对白占比偏高（当前 ${Math.round(actual * 100)}% vs 目标 ${Math.round(target * 100)}%）：下章增加动作推进与环境锚点，减少空转嘴炮`
        : `对白占比偏低（当前 ${Math.round(actual * 100)}% vs 目标 ${Math.round(target * 100)}%）：下章用人物交锋与潜台词对白推动冲突`
    case "colloquialDensity":
      return high
        ? `口语词偏密（${actual.toFixed(1)} vs ${target.toFixed(1)}/千字）：收束语气助词，保留关键台词的口语辨识度即可`
        : `书面腔偏重（口语 ${actual.toFixed(1)} vs ${target.toFixed(1)}/千字）：对话中补足接地气口语短词与自然停顿`
    case "aiSlopDensity":
      return `AI 套话偏高（${actual.toFixed(1)}/千字）：严禁使用「不禁/嘴角勾起一抹/值得一提的是/仿佛在诉说」等模板表达`
    case "abstractEmotionRatio":
      return `抽象情绪直述偏高（${actual.toFixed(1)}/千字）：改为通过手部动作、呼吸节奏与视线停顿表现情绪`
    case "paragraphPacing":
      return high
        ? `单段句数偏密（段均 ${actual.toFixed(1)} vs ${target.toFixed(1)} 句）：下章勤分段，动作与对话独立成段增强手机端阅读呼吸感`
        : `分段过碎（段均 ${actual.toFixed(1)} vs ${target.toFixed(1)} 句）：相关动作与细节合并成完整节拍段`
    case "concreteSensoryDensity":
      return high
        ? `感官描写过密（${actual.toFixed(1)} vs ${target.toFixed(1)}/千字）：精简静态景物堆砌，把字数让渡给动作与冲突`
        : `画面感偏薄（感官词 ${actual.toFixed(1)} vs ${target.toFixed(1)}/千字）：每场戏补足 2–3 处温度/声音/触感细节`
    default:
      return `${meta.label}${high ? "偏高" : "偏低"}（当前 ${actual} vs 目标 ${target}）：下章向目标区间回调`
  }
}

function isBenchmarkMatrix(target: BookStyleProfile | BookBenchmarkMatrix): target is BookBenchmarkMatrix {
  return "styleDimensions" in target && Array.isArray(target.styleDimensions)
}

function resolveUnitFloor(unit: StyleDimension24Entry["unit"], mode: "matrix" | "profile"): number {
  if (unit === "ratio") return mode === "matrix" ? 0.12 : 0.15
  if (unit === "chars") return mode === "matrix" ? 3.5 : 4
  if (unit === "per_100") return 1.5
  return mode === "matrix" ? 6 : 8
}

function collectMatrixDrifts(
  actualMetrics: Record<StyleDimension24Key, number>,
  target: BookBenchmarkMatrix,
): { drifts: StyleCalibrationDriftItem[]; penaltyTotal: number } {
  const drifts: StyleCalibrationDriftItem[] = []
  let penaltyTotal = 0
  for (const env of target.styleDimensions) {
    const actual = actualMetrics[env.key]
    const floor = resolveUnitFloor(env.unit, "matrix")
    const direction: "too_high" | "too_low" = actual > env.p75 ? "too_high" : "too_low"
    const overshoot = actual > env.p75 ? actual - env.p75 : actual < env.p25 ? env.p25 - actual : 0
    const normDrift = overshoot / Math.max(Math.abs(env.median), floor)
    if (normDrift <= 0.25) continue
    penaltyTotal += Math.min(12, normDrift * 8)
    drifts.push({
      key: env.key,
      label: env.label,
      unit: env.unit,
      actual,
      targetMedian: env.median,
      targetMin: env.p25,
      targetMax: env.p75,
      direction,
      severityScore: round3(normDrift),
      correctionHint: buildCorrectionHint({ id: env.key, label: env.label, unit: env.unit }, actual, env.median, direction),
    })
  }
  return { drifts, penaltyTotal }
}

function collectProfileDrifts(
  combinedText: string,
  target: BookStyleProfile,
): { drifts: StyleCalibrationDriftItem[]; penaltyTotal: number } {
  const drifts: StyleCalibrationDriftItem[] = []
  let penaltyTotal = 0
  const compared = evaluateStyleDimensions24(combinedText, target)
  for (const entry of compared.dimensions) {
    if (entry.baselineValue === undefined || entry.delta === undefined) continue
    const floor = resolveUnitFloor(entry.unit, "profile")
    const normDrift = Math.abs(entry.delta) / Math.max(Math.abs(entry.baselineValue), floor)
    if (!entry.drifted && normDrift <= 0.45) continue
    const direction: "too_high" | "too_low" = entry.delta >= 0 ? "too_high" : "too_low"
    penaltyTotal += Math.min(12, normDrift * 7)
    drifts.push({
      key: entry.id,
      label: entry.label,
      unit: entry.unit,
      actual: entry.value,
      targetMedian: entry.baselineValue,
      direction,
      severityScore: round3(normDrift),
      correctionHint: buildCorrectionHint(entry, entry.value, entry.baselineValue, direction),
    })
  }
  return { drifts, penaltyTotal }
}

/**
 * 写后 24 维偏差自校准闭环（Issue #58）：
 * 对比项目最近 N 章正文与当前激活的风格预设（单书或融合矩阵），
 * 标出漂移最明显的 Top 3 维度，并生成简短、低噪音的下一章微修正约束。
 */
export function evaluateProjectStyleSelfCalibration(
  recentChapterTexts: readonly string[],
  target: BookStyleProfile | BookBenchmarkMatrix,
  options: { topK?: number } = {},
): ProjectStyleCalibrationReport {
  const validTexts = recentChapterTexts.map((t) => t.trim()).filter(Boolean)
  const topK = Math.max(1, Math.min(6, options.topK ?? 3))

  if (validTexts.length === 0) {
    return {
      schemaVersion: 1,
      generatedAt: Date.now(),
      chapterCount: 0,
      alignmentScore: 100,
      drifted: false,
      topDrifts: [],
      nextChapterMicroConstraints: "",
      summary: "暂无可校准的近期章节正文。",
    }
  }

  const combinedText = validTexts.join("\n\n")
  const { drifts, penaltyTotal } = isBenchmarkMatrix(target)
    ? collectMatrixDrifts(evaluateStyleDimensions24(combinedText).metrics, target)
    : collectProfileDrifts(combinedText, target)

  const topDrifts = drifts.sort((a, b) => b.severityScore - a.severityScore).slice(0, topK)
  const alignmentScore = Math.max(0, Math.min(100, Math.round(100 - penaltyTotal)))
  const drifted = topDrifts.length > 0
  const nextChapterMicroConstraints = drifted
    ? [
        "【写后 24 维风格自校准 · 下章定向微调（仅修正以下偏移维度，其余保持）】",
        ...topDrifts.map((item, idx) => `${idx + 1}. ${item.correctionHint}`),
      ].join("\n")
    : ""
  const summary = drifted
    ? `近 ${validTexts.length} 章风格贴合度 ${alignmentScore}/100，Top ${topDrifts.length} 偏移：${topDrifts.map((d) => d.label).join("、")}`
    : `近 ${validTexts.length} 章风格贴合度 ${alignmentScore}/100，各项 24 维指标均落于目标包络内。`

  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    chapterCount: validTexts.length,
    alignmentScore,
    drifted,
    topDrifts,
    nextChapterMicroConstraints,
    summary,
  }
}
