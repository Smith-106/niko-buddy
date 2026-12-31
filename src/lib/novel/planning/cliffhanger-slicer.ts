// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * cliffhanger-slicer.ts — 零 LLM「期待感刀口」智能断章评分引擎与 Draft-first 安全切片器（Issue #129.2 / #129.3）。
 *
 * - 100% 确定性、零 LLM、零外联、零静态触碰 `src/lib/novel/canon/**`；
 * - 宽字数走廊 + 4 类上升沿信号 + 平坡红牌避坑 + 确定性 Top-K 全局方案搜索（<120ms）；
 * - Draft-first：`dryRun` 默认 `true` 零落盘；执行切片须 `dryRun: false` 且 `confirmed: true`，
 *   仅经既有 `writeDraft` 写入 `.qm-drafts/` 待审区，绝不直写正式章节或 `.novel/status.json`；
 * - 支持来源血缘与单步撤销归档（仅经既有 `discardChapterDraft` 原位标废，禁删文件）。
 */

import { discardChapterDraft, writeDraft } from "../chapter/draft-manager"
import type { ChapterDraft, DraftGateStatus } from "../lifecycle-types"
import { DRAFTS_DIR } from "../lifecycle-types"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"

const DEFAULT_TARGET_CHARS = 3000
const DEFAULT_TOP_K = 3
const MAX_TOP_K = 10
const BEAM_WIDTH = 12
const BASE_CUT_SCORE = 50
const MULTI_SIGNAL_SYNERGY_BONUS = 6
const EXCERPT_LIMIT = 72
const MAX_CHAPTER_COUNT_SEARCH = 24
const SCENE_DIVIDER_RE = /^\s*(?:---+|\*\*\*+|===+|＊{3,}|#{2,4}\s+)/

export type CliffhangerSignalKind = "crisis_escalation" | "revelation_twist" | "urgent_question_or_cut" | "countdown_and_stakes"
export type CliffhangerRedFlagCode = "flat_resolution" | "mid_dialogue_split" | "exposition_summary_slope" | "corridor_out_of_bounds"

export interface CliffhangerSignalHit { kind: CliffhangerSignalKind; label: string; delta: number; evidence: string }
export interface CliffhangerRedFlagHit { code: CliffhangerRedFlagCode; label: string; penalty: number; evidence: string }
export interface CliffhangerCutCandidate {
  paragraphIndex: number; charOffset: number; score: number
  signals: CliffhangerSignalHit[]; redFlags: CliffhangerRedFlagHit[]
  tailExcerpt: string; nextHeadExcerpt: string; hasSceneDividerAfter: boolean
}
export interface CliffhangerCutPlanOption {
  rank: number; planId: string; chapterCount: number; cutParagraphIndices: number[]
  cuts: CliffhangerCutCandidate[]; sliceCharCounts: number[]
  score: number; averageCutScore: number; corridorFitScore: number; redFlagCount: number; allWithinCorridor: boolean
}
export interface SuggestCliffhangerCutsInput {
  sourceText: string; targetChars?: number; minChars?: number; maxChars?: number; topK?: number; expectedChapterCount?: number
}
export interface CliffhangerCutSuggestionReport {
  totalChars: number; paragraphCount: number; corridor: { minChars: number; targetChars: number; maxChars: number }
  plans: CliffhangerCutPlanOption[]; candidates: CliffhangerCutCandidate[]; notes: string[]; elapsedMs: number
}
export interface PlannedChapterSlice {
  sliceIndex: number; chapterNumber: number; chapterName: string; content: string; charCount: number
  paragraphStart: number; paragraphEnd: number; headExcerpt: string; tailExcerpt: string
  withinCorridor: boolean; cutAfter: CliffhangerCutCandidate | null
}
export interface PlanChapterSliceDraftsInput {
  sourceText: string; cutParagraphIndices: readonly number[]; startChapterNumber?: number
  chapterTitles?: readonly string[]; targetChars?: number; minChars?: number; maxChars?: number
}
export interface ChapterSlicePlan {
  dryRun: true; totalChars: number; sliceCount: number; startChapterNumber: number; endChapterNumber: number
  corridor: { minChars: number; targetChars: number; maxChars: number }
  cutParagraphIndices: number[]; slices: PlannedChapterSlice[]; warningCount: number; warnings: string[]
}
export interface SliceSourceLineage {
  sliceBatchId: string; sourceSha256: string; sourceLabel: string; parentDraftId?: string
  cutParagraphIndices: number[]; createdAt: number; draftIds: string[]
}
export interface ExecutedSliceDraftRecord {
  draftId: string; chapterNumber: number; chapterName: string; charCount: number; draftPath: string
  status: ChapterDraft["status"]; adoptionGateStatus: DraftGateStatus
}
export interface ChapterSliceDraftDeps {
  writeDraft?: typeof writeDraft; discardChapterDraft?: typeof discardChapterDraft; nowMs?: () => number
}
export interface ExecuteChapterSliceInput extends PlanChapterSliceDraftsInput {
  projectPath: string; sourceLabel?: string; parentDraftId?: string; dryRun?: boolean; confirmed?: boolean
}
export interface ExecuteChapterSliceResult {
  dryRun: boolean; written: boolean; sliceBatchId: string | null; lineage: SliceSourceLineage | null
  plan: ChapterSlicePlan; createdDrafts: ExecutedSliceDraftRecord[]; createdDraftIds: string[]
}
export interface ChapterSliceUndoDeps { discardChapterDraft?: typeof discardChapterDraft }
export interface UndoChapterSliceInput { projectPath: string; draftIds: readonly string[]; sliceBatchId?: string }
export interface UndoChapterSliceResult {
  sliceBatchId: string | null; archivedDraftIds: string[]; failedDrafts: Array<{ draftId: string; error: string }>; allArchived: boolean
}

interface ParagraphBlock {
  index: number; text: string; rawStart: number; rawEnd: number; charCount: number; cumCharsAfter: number; isSceneDivider: boolean
}
interface CorridorConfig { minChars: number; targetChars: number; maxChars: number }
interface SignalRule { kind: CliffhangerSignalKind; label: string; baseDelta: number; extraDelta: number; maxDelta: number; re: RegExp }
interface BeamState { cutIndices: number[]; lastOffset: number; scoreSum: number; fitSum: number; outOfBoundsCount: number }

const SIGNAL_RULES: readonly SignalRule[] = [
  {
    kind: "crisis_escalation", label: "危机上升沿", baseDelta: 18, extraDelta: 8, maxDelta: 26,
    re: /(?:剑锋已至|刀光劈下|一剑刺向|一刀斩来|箭矢破空|暗器袭来|杀意骤起|迎面砸来|扑面而来|轰然炸裂|破门而入|黑影闪出|寒光一闪|脖颈一凉|抵在喉间|枪口对准|一声惨叫|轰隆|骤然剧变|警报骤响|血光迸现|踹开|杀机|杀气|围杀|追杀|偷袭|拔剑|拔刀|剑光一闪)/g,
  },
  {
    kind: "revelation_twist", label: "真相反转", baseDelta: 17, extraDelta: 7, maxDelta: 24,
    re: /(?:竟然是|居然是|原来是你|原来他|原来她|真相|真面目|底牌|遗书|密信|令牌|印记|血脉|绝非|根本不是|早已死去|失踪多年|幕后主谋|赫然写着|抬头看清|瞳孔骤缩|倒吸一口凉气|脸色骤变|浑身一震|竟是)/g,
  },
  {
    kind: "urgent_question_or_cut", label: "追问/截断悬停", baseDelta: 14, extraDelta: 6, maxDelta: 20,
    re: /(?:是谁|怎么可能|你究竟|到底|难道|凭什么|为什么|话音未落|话还未说完|正要开口|刚欲开口|戛然而止|欲言又止)/g,
  },
  {
    kind: "countdown_and_stakes", label: "倒计时/新筹码", baseDelta: 14, extraDelta: 6, maxDelta: 20,
    re: /(?:只剩|最后[一二三两四五六七八九十\d]+(?:息|刻|天|日|小时|分钟|秒|步)|倒计时|三日之内|今夜子时|明日午时|生死状|立下赌约|推开(?:那扇)?门|脚步声|敲门声|推门而入|阴影中走出|战书|请帖|悬赏|赌上)/g,
  },
]

const URGENT_ENDING_PUNCT_RE = /(?:[？?]|……|——|\.\.\.)[”」"』]?$/
const FLAT_RESOLUTION_RE = /(?:一夜无话|相安无事|各自散去|各自回房|松了一口气|长舒一口气|终于结束了|尘埃落定|归于平静|风平浪静|倒头便睡|沉沉睡去|合眼睡去|吃过晚饭|洗漱完毕|心满意足|一切如常|再无波澜|事情告一段落|安稳睡去)/
const EXPOSITION_SLOPE_RE = /(?:总而言之|综上所述|由此可见|时间一天天过去|转眼过了几天|接下来的日子|话说回来|简而言之|正如前文|这便是|原来如此|平淡地度过)/
const DIALOGUE_LEAD_COLON_RE = /(?:道|说道|问道|喝道|冷声道|低声道|沉声道|笑道|叹道|喊道|答道|回道|开口)[：:]\s*$/

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const normalizeSourceText = (raw: string) => {
  const normalized = String(raw ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const parsed = parseFrontmatter(normalized)
  return parsed.rawBlock.length > 0 ? parsed.body : normalized
}
const countEffectiveChars = (text: string) => text.replace(/\s+/g, "").length
const nowTimer = () => (typeof performance !== "undefined" ? performance.now() : Date.now())

function buildExcerpt(text: string, fromEnd: boolean, maxLen = EXCERPT_LIMIT): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= maxLen) return flat
  return fromEnd ? `…${flat.slice(-maxLen)}` : `${flat.slice(0, maxLen)}…`
}

function resolveCorridor(input: { targetChars?: number; minChars?: number; maxChars?: number }): CorridorConfig {
  const rawTarget = typeof input.targetChars === "number" && Number.isFinite(input.targetChars) && input.targetChars >= 200
    ? Math.round(clamp(input.targetChars, 200, 20_000))
    : DEFAULT_TARGET_CHARS
  const derivedMin = Math.max(100, Math.round(rawTarget * 0.72))
  const derivedMax = Math.max(derivedMin + 100, Math.round(rawTarget * 1.35))
  const minChars = typeof input.minChars === "number" && Number.isFinite(input.minChars) && input.minChars >= 50
    ? Math.round(input.minChars)
    : derivedMin
  const maxChars = typeof input.maxChars === "number" && Number.isFinite(input.maxChars) && input.maxChars >= minChars
    ? Math.round(input.maxChars)
    : Math.max(minChars, derivedMax)
  return { minChars, targetChars: clamp(rawTarget, minChars, maxChars), maxChars }
}

function parseParagraphs(normalized: string): ParagraphBlock[] {
  const blocks: ParagraphBlock[] = []
  let cursor = 0
  let cumChars = 0
  for (const line of normalized.split("\n")) {
    const rawStart = cursor
    const rawEnd = cursor + line.length
    cursor = rawEnd + 1
    const trimmed = line.trim()
    if (!trimmed) continue
    const isSceneDivider = SCENE_DIVIDER_RE.test(trimmed)
    const charCount = isSceneDivider ? 0 : countEffectiveChars(trimmed)
    cumChars += charCount
    blocks.push({ index: blocks.length, text: trimmed, rawStart, rawEnd, charCount, cumCharsAfter: cumChars, isSceneDivider })
  }
  return blocks
}

function hasUnclosedQuotes(text: string): boolean {
  const count = (re: RegExp) => (text.match(re) ?? []).length
  return count(/“/g) !== count(/”/g) || count(/「/g) !== count(/」/g) || count(/"/g) % 2 === 1
}

function detectRisingSignals(tailParagraph: ParagraphBlock, prevParagraph: ParagraphBlock | undefined): CliffhangerSignalHit[] {
  const primaryTail = tailParagraph.text.slice(-160)
  const windowText = primaryTail.length < 70 && prevParagraph && !prevParagraph.isSceneDivider
    ? `${prevParagraph.text.slice(-90)}\n${primaryTail}`
    : primaryTail
  const hits: CliffhangerSignalHit[] = []
  for (const rule of SIGNAL_RULES) {
    rule.re.lastIndex = 0
    const matches: string[] = []
    let m: RegExpExecArray | null
    while ((m = rule.re.exec(windowText)) !== null) {
      if (!matches.includes(m[0])) matches.push(m[0])
    }
    let delta = matches.length > 0 ? Math.min(rule.maxDelta, rule.baseDelta + (matches.length - 1) * rule.extraDelta) : 0
    if (rule.kind === "urgent_question_or_cut" && URGENT_ENDING_PUNCT_RE.test(tailParagraph.text)) {
      const punct = tailParagraph.text.match(URGENT_ENDING_PUNCT_RE)?.[0] ?? "？"
      if (!matches.includes(punct)) matches.push(punct)
      delta = Math.min(rule.maxDelta, Math.max(delta + 6, rule.baseDelta))
    }
    if (delta > 0) hits.push({ kind: rule.kind, label: rule.label, delta, evidence: matches.slice(0, 3).join("、") })
  }
  return hits
}

function detectRedFlags(tailParagraph: ParagraphBlock, nextParagraph: ParagraphBlock | undefined): CliffhangerRedFlagHit[] {
  const flags: CliffhangerRedFlagHit[] = []
  const tailText = tailParagraph.text
  const flatMatch = tailText.match(FLAT_RESOLUTION_RE)
  if (flatMatch) flags.push({ code: "flat_resolution", label: "平坡泄气收尾", penalty: 30, evidence: flatMatch[0] })
  const colonLead = DIALOGUE_LEAD_COLON_RE.exec(tailText)
  if (hasUnclosedQuotes(tailText) || colonLead) {
    flags.push({ code: "mid_dialogue_split", label: "对话/引语硬劈", penalty: 22, evidence: colonLead ? colonLead[0] : "引号未闭合" })
  }
  const expMatch = tailText.match(EXPOSITION_SLOPE_RE)
  if (!/[“”「」"]/.test(tailText) && expMatch) {
    flags.push({ code: "exposition_summary_slope", label: "旁白总结平坡", penalty: 18, evidence: expMatch[0] })
  }
  if (nextParagraph && /^[，,、；;》）】”」]/.test(nextParagraph.text) && !flags.some((f) => f.code === "mid_dialogue_split")) {
    flags.push({ code: "mid_dialogue_split", label: "句群硬劈", penalty: 22, evidence: nextParagraph.text.slice(0, 12) })
  }
  return flags
}

function scoreAllCutBoundaries(paragraphs: readonly ParagraphBlock[]): Map<number, CliffhangerCutCandidate> {
  const map = new Map<number, CliffhangerCutCandidate>()
  for (let i = 0; i < paragraphs.length - 1; i += 1) {
    const curr = paragraphs[i]!
    if (curr.isSceneDivider) continue
    const nextContent = paragraphs.slice(i + 1).find((p) => !p.isSceneDivider)
    if (!nextContent) continue
    const signals = detectRisingSignals(curr, i > 0 ? paragraphs[i - 1] : undefined)
    const redFlags = detectRedFlags(curr, nextContent)
    const signalSum = signals.reduce((acc, s) => acc + s.delta, 0)
    const penaltySum = redFlags.reduce((acc, f) => acc + f.penalty, 0)
    const score = Math.round(clamp(BASE_CUT_SCORE + signalSum + (signals.length >= 2 ? MULTI_SIGNAL_SYNERGY_BONUS : 0) - penaltySum, 0, 100))
    map.set(curr.index, {
      paragraphIndex: curr.index, charOffset: curr.cumCharsAfter, score, signals, redFlags,
      tailExcerpt: buildExcerpt(curr.text, true), nextHeadExcerpt: buildExcerpt(nextContent.text, false),
      hasSceneDividerAfter: i + 1 < paragraphs.length && paragraphs[i + 1]!.isSceneDivider,
    })
  }
  return map
}

function computeSliceCorridorFit(sliceChars: number, corridor: CorridorConfig): { fitScore: number; withinCorridor: boolean } {
  const within = sliceChars >= corridor.minChars && sliceChars <= corridor.maxChars
  if (within) {
    const halfSpan = Math.max(1, corridor.targetChars - corridor.minChars, corridor.maxChars - corridor.targetChars)
    return { fitScore: Math.round(100 - Math.min(1, Math.abs(sliceChars - corridor.targetChars) / halfSpan) * 25), withinCorridor: true }
  }
  const distance = sliceChars < corridor.minChars ? corridor.minChars - sliceChars : sliceChars - corridor.maxChars
  return { fitScore: Math.round(Math.max(0, 45 - Math.min(1, distance / Math.max(1, corridor.targetChars)) * 45)), withinCorridor: false }
}

function compareCutIndicesLex(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) return a[i]! - b[i]!
  }
  return a.length - b.length
}

function comparePlansDeterministic(a: CliffhangerCutPlanOption, b: CliffhangerCutPlanOption): number {
  if (b.score !== a.score) return b.score - a.score
  if (a.redFlagCount !== b.redFlagCount) return a.redFlagCount - b.redFlagCount
  if (a.allWithinCorridor !== b.allWithinCorridor) return a.allWithinCorridor ? -1 : 1
  if (b.averageCutScore !== a.averageCutScore) return b.averageCutScore - a.averageCutScore
  return compareCutIndicesLex(a.cutParagraphIndices, b.cutParagraphIndices)
}

function buildPlanOption(
  cutIndices: number[],
  candidateMap: Map<number, CliffhangerCutCandidate>,
  totalChars: number,
  corridor: CorridorConfig,
): CliffhangerCutPlanOption | null {
  const cuts: CliffhangerCutCandidate[] = []
  const sliceCharCounts: number[] = []
  let prevOffset = 0
  for (const idx of cutIndices) {
    const base = candidateMap.get(idx)
    if (!base) return null
    const sliceChars = base.charOffset - prevOffset
    if (sliceChars <= 0) return null
    const { withinCorridor } = computeSliceCorridorFit(sliceChars, corridor)
    const redFlags = withinCorridor
      ? [...base.redFlags]
      : [...base.redFlags, { code: "corridor_out_of_bounds" as const, label: "超出字数走廊", penalty: 35, evidence: `${sliceChars}字（走廊 ${corridor.minChars}~${corridor.maxChars}）` }]
    cuts.push({ ...base, score: withinCorridor ? base.score : Math.max(0, base.score - 35), redFlags })
    sliceCharCounts.push(sliceChars)
    prevOffset = base.charOffset
  }
  const lastSliceChars = totalChars - prevOffset
  if (lastSliceChars <= 0) return null
  sliceCharCounts.push(lastSliceChars)

  let fitSum = 0
  let outOfBoundsCount = 0
  for (const count of sliceCharCounts) {
    const { fitScore, withinCorridor } = computeSliceCorridorFit(count, corridor)
    fitSum += fitScore
    if (!withinCorridor) outOfBoundsCount += 1
  }
  const averageCutScore = cuts.length > 0 ? Math.round(cuts.reduce((s, c) => s + c.score, 0) / cuts.length) : 0
  const corridorFitScore = Math.round(fitSum / sliceCharCounts.length)
  const lastOutFlag = lastSliceChars < corridor.minChars || lastSliceChars > corridor.maxChars ? 1 : 0
  const redFlagCount = cuts.reduce((s, c) => s + c.redFlags.length, 0) + lastOutFlag
  const score = Math.round(clamp(averageCutScore * 0.68 + corridorFitScore * 0.32 - outOfBoundsCount * 15, 0, 100))
  return {
    rank: 0, planId: `plan-${cutIndices.join("-")}`, chapterCount: sliceCharCounts.length,
    cutParagraphIndices: [...cutIndices], cuts, sliceCharCounts, score, averageCutScore,
    corridorFitScore, redFlagCount, allWithinCorridor: outOfBoundsCount === 0,
  }
}

function compareBeamStates(a: BeamState, b: BeamState): number {
  const sa = a.scoreSum * 0.68 + a.fitSum * 0.32 - a.outOfBoundsCount * 40
  const sb = b.scoreSum * 0.68 + b.fitSum * 0.32 - b.outOfBoundsCount * 40
  return sb !== sa ? sb - sa : compareCutIndicesLex(a.cutIndices, b.cutIndices)
}

function classifyBeamCandidate(
  sliceChars: number,
  remChars: number,
  remSlices: number,
  corridor: CorridorConfig,
  softMin: number,
  softMax: number,
): "strict" | "soft" | null {
  if (sliceChars <= 0 || remChars <= 0) return null
  const remMinStrict = remSlices === 1 ? corridor.minChars : remSlices * corridor.minChars * 0.85
  const remMaxStrict = remSlices === 1 ? corridor.maxChars : remSlices * corridor.maxChars * 1.15
  const inStrict =
    sliceChars >= corridor.minChars
    && sliceChars <= corridor.maxChars
    && remChars >= remMinStrict
    && remChars <= remMaxStrict
  if (inStrict) return "strict"
  const inSoft = sliceChars >= softMin && sliceChars <= softMax && remChars >= remSlices * softMin * 0.5
  return inSoft ? "soft" : null
}

function expandBeamStep(
  beam: readonly BeamState[],
  candidates: readonly CliffhangerCutCandidate[],
  remSlices: number,
  totalChars: number,
  corridor: CorridorConfig,
): BeamState[] {
  const softMin = Math.max(80, Math.round(corridor.minChars * 0.45))
  const softMax = Math.round(corridor.maxChars * 1.55)
  const strictNext: BeamState[] = []
  const relaxedNext: BeamState[] = []

  for (const state of beam) {
    const lastCutIdx = state.cutIndices.length > 0 ? state.cutIndices[state.cutIndices.length - 1]! : -1
    for (const cand of candidates) {
      if (cand.paragraphIndex <= lastCutIdx) continue
      const sliceChars = cand.charOffset - state.lastOffset
      const remChars = totalChars - cand.charOffset
      const tier = classifyBeamCandidate(sliceChars, remChars, remSlices, corridor, softMin, softMax)
      if (!tier) continue
      const { fitScore, withinCorridor } = computeSliceCorridorFit(sliceChars, corridor)
      let stepFitSum = state.fitSum + fitScore
      let stepOutOfBounds = state.outOfBoundsCount + (withinCorridor ? 0 : 1)
      // 末步必须将最后一章的走廊契合度与越界惩罚纳入 Beam 排序，避免末章越界方案挤掉全走廊最优解
      if (remSlices === 1) {
        const lastFit = computeSliceCorridorFit(remChars, corridor)
        stepFitSum += lastFit.fitScore
        if (!lastFit.withinCorridor) stepOutOfBounds += 1
      }
      const next: BeamState = {
        cutIndices: [...state.cutIndices, cand.paragraphIndex], lastOffset: cand.charOffset,
        scoreSum: state.scoreSum + cand.score, fitSum: stepFitSum,
        outOfBoundsCount: stepOutOfBounds,
      }
      ;(tier === "strict" ? strictNext : relaxedNext).push(next)
    }
  }
  const pool = strictNext.length > 0 ? strictNext : relaxedNext
  return pool.sort(compareBeamStates).slice(0, BEAM_WIDTH)
}

function searchPlansForChapterCount(
  chapterCount: number,
  candidates: readonly CliffhangerCutCandidate[],
  candidateMap: Map<number, CliffhangerCutCandidate>,
  totalChars: number,
  corridor: CorridorConfig,
): CliffhangerCutPlanOption[] {
  const cutsNeeded = chapterCount - 1
  if (cutsNeeded <= 0 || candidates.length < cutsNeeded) return []
  let beam: BeamState[] = [{ cutIndices: [], lastOffset: 0, scoreSum: 0, fitSum: 0, outOfBoundsCount: 0 }]

  for (let step = 0; step < cutsNeeded; step += 1) {
    beam = expandBeamStep(beam, candidates, cutsNeeded - step, totalChars, corridor)
    if (beam.length === 0) return []
  }
  return beam
    .map((st) => buildPlanOption(st.cutIndices, candidateMap, totalChars, corridor))
    .filter((p): p is CliffhangerCutPlanOption => p !== null)
}

function resolveCandidateChapterCounts(totalChars: number, corridor: CorridorConfig, expectedChapterCount?: number): number[] {
  if (typeof expectedChapterCount === "number" && Number.isInteger(expectedChapterCount) && expectedChapterCount >= 2) {
    return [Math.min(expectedChapterCount, MAX_CHAPTER_COUNT_SEARCH)]
  }
  if (totalChars < Math.round(corridor.minChars * 1.35)) return []
  const minK = Math.max(2, Math.ceil(totalChars / corridor.maxChars))
  const maxK = Math.min(MAX_CHAPTER_COUNT_SEARCH, Math.max(minK, Math.floor(totalChars / corridor.minChars)))
  const counts: number[] = []
  for (let k = minK; k <= maxK; k += 1) counts.push(k)
  if (counts.length === 0) counts.push(Math.max(2, Math.min(MAX_CHAPTER_COUNT_SEARCH, Math.round(totalChars / corridor.targetChars))))
  return counts
}

/** 零 LLM 确定性「期待感刀口」评分与 Top-K 断章方案推荐引擎（Issue #129.2）。 */
export function suggestCliffhangerCuts(input: SuggestCliffhangerCutsInput): CliffhangerCutSuggestionReport {
  const startMs = nowTimer()
  const normalized = normalizeSourceText(input.sourceText)
  const corridor = resolveCorridor(input)
  const topK = typeof input.topK === "number" && Number.isInteger(input.topK) ? clamp(input.topK, 1, MAX_TOP_K) : DEFAULT_TOP_K
  const paragraphs = parseParagraphs(normalized)
  const totalChars = paragraphs.length > 0 ? paragraphs[paragraphs.length - 1]!.cumCharsAfter : 0
  const notes: string[] = []

  if (paragraphs.length < 2 || totalChars === 0) {
    notes.push("文本不足两段或有效字数为 0，无法推荐断章刀口。")
    return { totalChars, paragraphCount: paragraphs.length, corridor, plans: [], candidates: [], notes, elapsedMs: Math.max(0, Math.round((nowTimer() - startMs) * 100) / 100) }
  }

  const candidateMap = scoreAllCutBoundaries(paragraphs)
  const orderedCandidates = [...candidateMap.values()].sort((a, b) => a.paragraphIndex - b.paragraphIndex)
  const chapterCounts = resolveCandidateChapterCounts(totalChars, corridor, input.expectedChapterCount)
  if (chapterCounts.length === 0) {
    notes.push(`总有效字数 ${totalChars} 字低于双章切分建议下限（约 ${Math.round(corridor.minChars * 1.35)} 字），建议保持单章或调低目标字数走廊。`)
  }

  const dedupMap = new Map<string, CliffhangerCutPlanOption>()
  for (const chapterCount of chapterCounts) {
    for (const plan of searchPlansForChapterCount(chapterCount, orderedCandidates, candidateMap, totalChars, corridor)) {
      const existing = dedupMap.get(plan.planId)
      if (!existing || comparePlansDeterministic(plan, existing) < 0) dedupMap.set(plan.planId, plan)
    }
  }
  const plans = [...dedupMap.values()].sort(comparePlansDeterministic).slice(0, topK).map((p, i) => ({ ...p, rank: i + 1 }))
  if (plans.length === 0 && chapterCounts.length > 0) notes.push("未能在当前字数走廊内找到可行刀口组合，请放宽 minChars/maxChars 或检查段落拆分。")
  else if (plans.length > 0 && !plans[0]!.allWithinCorridor) notes.push("最优方案存在部分章节越出目标字数走廊，已标出红牌供人工复核。")

  return {
    totalChars, paragraphCount: paragraphs.length, corridor, plans, candidates: orderedCandidates, notes,
    elapsedMs: Math.max(0, Math.round((nowTimer() - startMs) * 100) / 100),
  }
}

function buildSliceBoundaries(paragraphCount: number, rawCuts: readonly number[]) {
  const cleanCuts = [...new Set(rawCuts)]
    .filter((i) => Number.isInteger(i) && i >= 0 && i < paragraphCount - 1)
    .sort((a, b) => a - b)
  const boundaries: Array<{ startIdx: number; endIdx: number; cutIdx: number | null }> = []
  let startIdx = 0
  for (const cutIdx of cleanCuts) {
    if (cutIdx < startIdx) continue
    boundaries.push({ startIdx, endIdx: cutIdx, cutIdx })
    startIdx = cutIdx + 1
  }
  if (startIdx < paragraphCount) boundaries.push({ startIdx, endIdx: paragraphCount - 1, cutIdx: null })
  return { cleanCuts, boundaries }
}

function formatSliceChapterName(chapterNumber: number, customTitle: string | undefined): string {
  const cleanTitle = typeof customTitle === "string" ? customTitle.replace(/[\\/]/g, "").trim() : ""
  return cleanTitle ? `第${chapterNumber}章 ${cleanTitle}` : `第${chapterNumber}章`
}

function attachCorridorPenalty(
  baseCut: CliffhangerCutCandidate | null,
  withinCorridor: boolean,
  charCount: number,
  corridor: CorridorConfig,
): CliffhangerCutCandidate | null {
  if (baseCut === null || withinCorridor) return baseCut
  return {
    ...baseCut,
    score: Math.max(0, baseCut.score - 35),
    redFlags: [
      ...baseCut.redFlags,
      {
        code: "corridor_out_of_bounds",
        label: "超出字数走廊",
        penalty: 35,
        evidence: `${charCount}字（走廊 ${corridor.minChars}~${corridor.maxChars}）`,
      },
    ],
  }
}

function collectSliceWarnings(
  chapterName: string,
  charCount: number,
  withinCorridor: boolean,
  corridor: CorridorConfig,
  cutAfter: CliffhangerCutCandidate | null,
  warnings: string[],
): void {
  if (!withinCorridor) {
    warnings.push(`${chapterName} 有效字数 ${charCount} 超出走廊 [${corridor.minChars}, ${corridor.maxChars}]`)
  }
  const nonCorridorFlags = cutAfter?.redFlags.filter((f) => f.code !== "corridor_out_of_bounds") ?? []
  if (nonCorridorFlags.length > 0) {
    warnings.push(`${chapterName} 刀口存在红牌提醒：${nonCorridorFlags.map((f) => f.label).join("、")}`)
  }
}

/** 纯函数 `dryRun` 切片规划器（绝对零落盘）：按确认的刀口索引切分文本并生成逐章预览。 */
export function planChapterSliceDrafts(input: PlanChapterSliceDraftsInput): ChapterSlicePlan {
  const normalized = normalizeSourceText(input.sourceText)
  const corridor = resolveCorridor(input)
  const startChapterNumber =
    typeof input.startChapterNumber === "number" && Number.isInteger(input.startChapterNumber) && input.startChapterNumber >= 1
      ? input.startChapterNumber
      : 1
  const paragraphs = parseParagraphs(normalized)
  const totalChars = paragraphs.length > 0 ? paragraphs[paragraphs.length - 1]!.cumCharsAfter : 0
  if (paragraphs.length === 0 || totalChars === 0) throw new Error("无法切片：源文本不能为空")

  const candidateMap = scoreAllCutBoundaries(paragraphs)
  const { cleanCuts, boundaries } = buildSliceBoundaries(paragraphs.length, input.cutParagraphIndices)
  const slices: PlannedChapterSlice[] = []
  const warnings: string[] = []

  for (const seg of boundaries) {
    const content = normalized.slice(paragraphs[seg.startIdx]!.rawStart, paragraphs[seg.endIdx]!.rawEnd).trim()
    if (!content) continue
    // 与 suggestCliffhangerCuts 保持完全一致的有效字数口径（排除场景分隔线与二级标题等 divider 行）
    const prevCumChars = seg.startIdx > 0 ? paragraphs[seg.startIdx - 1]!.cumCharsAfter : 0
    const charCount = paragraphs[seg.endIdx]!.cumCharsAfter - prevCumChars
    const chapterNumber = startChapterNumber + slices.length
    const chapterName = formatSliceChapterName(chapterNumber, input.chapterTitles?.[slices.length])
    const withinCorridor = charCount >= corridor.minChars && charCount <= corridor.maxChars
    const baseCut = seg.cutIdx !== null ? candidateMap.get(seg.cutIdx) ?? null : null
    const cutAfter = attachCorridorPenalty(baseCut, withinCorridor, charCount, corridor)
    collectSliceWarnings(chapterName, charCount, withinCorridor, corridor, cutAfter, warnings)
    slices.push({
      sliceIndex: slices.length, chapterNumber, chapterName, content, charCount,
      paragraphStart: seg.startIdx, paragraphEnd: seg.endIdx,
      headExcerpt: buildExcerpt(content, false), tailExcerpt: buildExcerpt(content, true), withinCorridor, cutAfter,
    })
  }
  return {
    dryRun: true, totalChars, sliceCount: slices.length, startChapterNumber,
    endChapterNumber: slices.length > 0 ? startChapterNumber + slices.length - 1 : startChapterNumber,
    corridor, cutParagraphIndices: cleanCuts, slices, warningCount: warnings.length, warnings,
  }
}

/**
 * Draft-first 安全切片执行器（Issue #129.3）：默认 `dryRun: true` 零落盘；
 * 仅显式 `dryRun: false` + `confirmed: true` 时经既有 `writeDraft` 写入待审草稿区，中途失败自动回滚标废。
 */
export async function executeChapterSliceToDrafts(
  input: ExecuteChapterSliceInput,
  deps?: ChapterSliceDraftDeps,
): Promise<ExecuteChapterSliceResult> {
  const plan = planChapterSliceDrafts(input)
  if (input.dryRun !== false) {
    return { dryRun: true, written: false, sliceBatchId: null, lineage: null, plan, createdDrafts: [], createdDraftIds: [] }
  }
  if (input.confirmed !== true) {
    throw new Error("SLICE_CONFIRMATION_REQUIRED: 执行断章切片写入待审草稿必须先经人工确认（confirmed: true）")
  }
  const normalizedRoot = normalizePath(String(input.projectPath ?? "").trim()).replace(/\/+$/, "")
  if (!normalizedRoot) throw new Error("INVALID_PROJECT_PATH: 写入待审草稿需要有效的项目路径")
  if (plan.slices.length === 0) throw new Error("EMPTY_SLICE_PLAN: 切片计划为空，取消写入待审草稿")

  const writeDraftFn = deps?.writeDraft ?? writeDraft
  const discardDraftFn = deps?.discardChapterDraft ?? discardChapterDraft
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now()
  const sourceSha256 = await computeCheckpointDigest(normalizeSourceText(input.sourceText))
  const sliceBatchId = `slice_${nowMs.toString(36)}_${sourceSha256.slice(0, 8)}`
  const createdDrafts: ExecutedSliceDraftRecord[] = []
  const createdDraftIds: string[] = []

  try {
    for (const slice of plan.slices) {
      const draft = await writeDraftFn(normalizedRoot, slice.chapterName, slice.content, {
        sourceConversationId: `cliffhanger-slicer:${sliceBatchId}`,
        sourceMessageId: `slice:${slice.sliceIndex + 1}/${plan.sliceCount}:sha256:${sourceSha256.slice(0, 16)}`,
        adoptionGate: "unassessed",
        ...(input.parentDraftId ? { parentDraftId: input.parentDraftId } : {}),
      })
      createdDraftIds.push(draft.id)
      createdDrafts.push({
        draftId: draft.id, chapterNumber: slice.chapterNumber, chapterName: draft.chapterName,
        charCount: slice.charCount, draftPath: `${normalizedRoot}/${DRAFTS_DIR}/${draft.id}.md`,
        status: draft.status, adoptionGateStatus: draft.adoptionGate?.status ?? "unassessed",
      })
    }
  } catch (err) {
    for (const createdId of [...createdDraftIds].reverse()) {
      try {
        await discardDraftFn(normalizedRoot, createdId)
      } catch (rollbackErr) {
        logger.warn("cliffhanger-slicer", "rollback discardChapterDraft failed", { draftId: createdId, error: toErrorMessage(rollbackErr) })
      }
    }
    throw new Error(`SLICE_WRITE_FAILED: 写入待审草稿失败并已尝试回滚已生成草稿：${toErrorMessage(err)}`)
  }

  return {
    dryRun: false, written: true, sliceBatchId, plan, createdDrafts, createdDraftIds,
    lineage: {
      sliceBatchId, sourceSha256, sourceLabel: input.sourceLabel?.trim() || "cliffhanger-slicer",
      ...(input.parentDraftId ? { parentDraftId: input.parentDraftId } : {}),
      cutParagraphIndices: [...plan.cutParagraphIndices], createdAt: nowMs, draftIds: [...createdDraftIds],
    },
  }
}

/** 单步撤销：将刚切片生成的整批待审草稿经既有 `discardChapterDraft` 原位标废归档（严禁 `deleteFile`）。 */
export async function undoChapterSliceDrafts(
  input: UndoChapterSliceInput,
  deps?: ChapterSliceUndoDeps,
): Promise<UndoChapterSliceResult> {
  const normalizedRoot = normalizePath(String(input.projectPath ?? "").trim()).replace(/\/+$/, "")
  if (!normalizedRoot) throw new Error("INVALID_PROJECT_PATH: 撤销切片草稿需要有效的项目路径")
  const discardDraftFn = deps?.discardChapterDraft ?? discardChapterDraft
  const archivedDraftIds: string[] = []
  const failedDrafts: Array<{ draftId: string; error: string }> = []

  for (const draftId of [...new Set(input.draftIds.map((id) => id.trim()).filter(Boolean))]) {
    try {
      await discardDraftFn(normalizedRoot, draftId)
      archivedDraftIds.push(draftId)
    } catch (err) {
      const error = toErrorMessage(err)
      logger.warn("cliffhanger-slicer", "undo discardChapterDraft failed", { draftId, error })
      failedDrafts.push({ draftId, error })
    }
  }
  return { sliceBatchId: input.sliceBatchId ?? null, archivedDraftIds, failedDrafts, allArchived: failedDrafts.length === 0 }
}
