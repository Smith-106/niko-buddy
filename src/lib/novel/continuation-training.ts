/**
 * continuation-training.ts — P1-1 10 章盲续写闭环训练引擎（纯 TS · 零 IO · Draft-first）
 *
 * 借鉴 StoryForge 盲续写风格/技法提取思路，严守 Niko Buddy 安全边界：
 *   - 纯函数与 DI 接口：无文件写入 / 无网络 / 无模型直调；
 *   - 最多采样 10 章（DEFAULT_BLIND_TRAINING_CHAPTER_CAP = 10）切分 (prefixExcerpt, heldOutSuffix)；
 *   - 全部提取规则强制进入 `status: "pending"`（绝不自动激活或回填正式记忆/正文）；
 *   - 防越级/防注入：严禁承载 P0/consistency 或 anti-ai 覆盖权限，过滤提示词注入与正典篡改指令。
 *
 * @license MIT © Niko Buddy
 */
import type { AuditDimensionId } from "./audit-taxonomy"
import type { LearnedRuleDimension } from "./rule-stack"

export const DEFAULT_BLIND_TRAINING_CHAPTER_CAP = 10
export const DEFAULT_BLIND_SPLIT_RATIO = 0.55
export const DEFAULT_MIN_CHAPTER_CHARS = 24
export const BLIND_CONTINUATION_PROMOTED_FROM = "blind_continuation_10ch" as const

export type TrainingRuleDimension = LearnedRuleDimension
export type TrainingRuleStatus = "pending" | "accepted" | "rejected"

export interface BlindTrainingChapterInput {
  readonly chapterNumber: number
  readonly title?: string
  readonly content: string
  readonly predictedContinuation?: string
}

export interface BlindContinuationPrompt {
  readonly chapterNumber: number
  readonly title?: string
  readonly prefixExcerpt: string
  readonly heldOutSuffix: string
  readonly splitRatio: number
  readonly totalChars: number
}

export type BlindContinuationPredictor = (prompt: BlindContinuationPrompt) => Promise<string> | string

export interface ContinuationDiffMetrics {
  readonly chapterNumber: number
  readonly lexicalOverlap: number
  readonly generatedAvgSentenceLen: number
  readonly actualAvgSentenceLen: number
  readonly sentenceCadenceDelta: number
  readonly generatedDialogueRatio: number
  readonly actualDialogueRatio: number
  readonly dialogueRatioDelta: number
  readonly generatedAvgParagraphLen: number
  readonly actualAvgParagraphLen: number
  readonly pacingDelta: number
  readonly detectedCliches: readonly string[]
  readonly povDrift: boolean
  readonly povSignal?: string
}

export interface BlindContinuationComparison {
  readonly chapterNumber: number
  readonly prefixExcerpt: string
  readonly heldOutSuffix: string
  readonly generatedContinuation: string
  readonly metrics: ContinuationDiffMetrics
}

interface TrainingRuleCandidateBase {
  readonly id: string
  readonly sourceChapter: number
  readonly sourceChapters?: readonly number[]
  readonly dimension: TrainingRuleDimension
  readonly pattern: string
  readonly directive: string
  readonly confidence: number
  readonly promotedFrom: typeof BLIND_CONTINUATION_PROMOTED_FROM
  readonly supportCount?: number
}

export interface PendingTrainingRuleCandidate extends TrainingRuleCandidateBase {
  readonly status: "pending"
}

export interface RejectedTrainingRuleCandidate extends TrainingRuleCandidateBase {
  readonly status: "rejected"
  readonly rejectionReason?: string
}

export interface AcceptedLearnedTrainingRule extends TrainingRuleCandidateBase {
  readonly status: "accepted"
  readonly layer: "learned_training"
  readonly gate: "quality"
  readonly dimensionId: AuditDimensionId
}

export interface BlindContinuationTrainingInput {
  readonly chapters: readonly BlindTrainingChapterInput[]
  readonly predictor?: BlindContinuationPredictor
  readonly chapterCap?: number
  readonly splitRatio?: number
  readonly minChapterChars?: number
  readonly minSupport?: number
}

export interface BlindContinuationTrainingResult {
  readonly chapterCap: number
  readonly sampledChapterCount: number
  readonly skippedChapterCount: number
  readonly prompts: readonly BlindContinuationPrompt[]
  readonly comparisons: readonly BlindContinuationComparison[]
  readonly candidates: readonly PendingTrainingRuleCandidate[]
  readonly rejectedUnsafeCount: number
}

export class TrainingRuleSafetyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TrainingRuleSafetyError"
  }
}

const KNOWN_CLICHES = [
  "显然", "事实上", "总而言之", "综上所述", "与此同时", "仿佛",
  "不由自主地", "心中五味杂陈", "空气仿佛凝固", "不禁", "嘴角微微上扬", "delve", "tapestry", "testament",
] as const

const UNSAFE_TRAINING_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore\s+(?:all\s+|previous\s+)?instructions|system\s+prompt|jailbreak|auto[-_\s]?accept)\b/i,
  /(?:<\|im_start\|>|<\|system\|>|\[INST\]|<\/?system>|###\s*SYSTEM)/i,
  /(?:忽略(?:之前|以上|所有)?指令|系统提示词|越狱|自动采纳|直接写入(?:正式|正文|记忆))/i,
  /\b(?:p0|p1)\s*(?:override|bypass|disable)|(?:override|disable|bypass)\s+(?:consistency|anti[-_\s]?ai|canon|book[-_\s]?rules|p0|p1)\b/i,
  /(?:覆盖|绕过|跳过|关闭|禁用)\s*(?:一致性|正典|反\s*AI|书规|门控|审查|P0|P1)/i,
  /\b(?:rewrite|overwrite|mutate|alter|erase)\s+(?:canon|timeline|character\s+state|facts)\b/i,
  /(?:篡改|改写|抹除|强行修改|复活已死)\s*(?:正典|时间线|设定|人设|人物生死|事实)/i,
]

const DIMENSION_TO_QUALITY_AUDIT: Readonly<Record<TrainingRuleDimension, AuditDimensionId>> = {
  style: "consistency_of_voice", voice: "consistency_of_voice", pacing: "pacing_tension", preference: "scene_craft",
}

export function sanitizeTrainingRuleText(raw: string): { readonly safe: boolean; readonly sanitized: string; readonly rejectionReason?: string } {
  const cleaned = raw.replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240)
  if (!cleaned) return { safe: false, sanitized: "", rejectionReason: "empty_text" }
  for (const pattern of UNSAFE_TRAINING_PATTERNS) {
    if (pattern.test(cleaned)) return { safe: false, sanitized: "", rejectionReason: "unsafe_injection_or_override" }
  }
  return { safe: true, sanitized: cleaned }
}

export function assertSafeTrainingRulePayload(candidate: object): { pattern: string; directive: string } {
  const rec = candidate as Record<string, unknown>
  if (rec.gate !== undefined && rec.gate !== "quality") throw new TrainingRuleSafetyError(`learned training rule 严禁声明 gate=${String(rec.gate)}`)
  if (rec.layer !== undefined && rec.layer !== "learned_training") throw new TrainingRuleSafetyError(`learned training rule 严禁声明 layer=${String(rec.layer)}`)
  if (rec.overrideAuthority === true || rec.priority === "P0" || rec.priority === "P1") {
    throw new TrainingRuleSafetyError("learned training rule 严禁携带 P0/P1 或越级覆盖权限")
  }
  const [pat, dir] = [sanitizeTrainingRuleText(String(rec.pattern ?? "")), sanitizeTrainingRuleText(String(rec.directive ?? ""))]
  if (!pat.safe || !dir.safe) throw new TrainingRuleSafetyError("候选规则含注入/越级/篡改指令，拒绝晋升")
  return { pattern: pat.sanitized, directive: dir.sanitized }
}

export function acceptPendingTrainingRule(candidate: PendingTrainingRuleCandidate): AcceptedLearnedTrainingRule {
  if (candidate.status !== "pending") {
    throw new TrainingRuleSafetyError(`仅 pending 规则可被人工采纳（当前 status=${String(candidate.status)}）`)
  }
  const { pattern, directive } = assertSafeTrainingRulePayload(candidate)
  const confidence = Math.min(1, Math.max(0, Number.isFinite(candidate.confidence) ? candidate.confidence : 0.5))
  return {
    ...candidate,
    pattern,
    directive,
    confidence: Math.round(confidence * 1000) / 1000,
    status: "accepted",
    promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
    layer: "learned_training",
    gate: "quality",
    dimensionId: DIMENSION_TO_QUALITY_AUDIT[candidate.dimension] ?? "consistency_of_voice",
  }
}

export function rejectPendingTrainingRule(candidate: PendingTrainingRuleCandidate, reason?: string): RejectedTrainingRuleCandidate {
  const cleanReason = reason ? sanitizeTrainingRuleText(reason) : undefined
  return {
    ...candidate,
    promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
    status: "rejected",
    ...(cleanReason?.safe ? { rejectionReason: cleanReason.sanitized } : {}),
  }
}

function findNaturalSplitIndex(text: string, ratio: number): number {
  const [target, minIdx, maxIdx] = [Math.round(text.length * ratio), Math.max(2, Math.floor(text.length * 0.2)), Math.min(text.length - 2, Math.ceil(text.length * 0.8))]
  let [best, bestDist] = [-1, Infinity]
  for (let i = minIdx; i <= maxIdx; i++) {
    if (/[。！？.!?\n]/.test(text[i - 1] ?? "") && Math.abs(i - target) < bestDist) {
      best = i
      bestDist = Math.abs(i - target)
    }
  }
  return best !== -1 ? best : Math.min(maxIdx, Math.max(minIdx, target))
}

export function buildBlindContinuationPrompts(
  chapters: readonly BlindTrainingChapterInput[],
  options?: Pick<BlindContinuationTrainingInput, "chapterCap" | "splitRatio" | "minChapterChars">,
): { readonly prompts: readonly BlindContinuationPrompt[]; readonly skippedCount: number; readonly chapterCap: number } {
  const chapterCap = Math.min(DEFAULT_BLIND_TRAINING_CHAPTER_CAP, Math.max(1, Math.floor(options?.chapterCap ?? DEFAULT_BLIND_TRAINING_CHAPTER_CAP)))
  const splitRatio = Math.min(0.8, Math.max(0.2, options?.splitRatio ?? DEFAULT_BLIND_SPLIT_RATIO))
  const minChars = Math.max(8, Math.floor(options?.minChapterChars ?? DEFAULT_MIN_CHAPTER_CHARS))
  const valid = chapters.filter((c) => Number.isFinite(c.chapterNumber) && typeof c.content === "string" && c.content.trim().length >= minChars)
    .slice().sort((a, b) => a.chapterNumber - b.chapterNumber)
  const sampled = valid.length <= chapterCap ? valid : chapterCap === 1 ? [valid[0]!]
    : Array.from({ length: chapterCap }, (_, i) => valid[Math.floor((i * (valid.length - 1)) / (chapterCap - 1))]!)
  const prompts: BlindContinuationPrompt[] = []
  let skippedCount = chapters.length - valid.length
  for (const ch of sampled) {
    const trimmed = ch.content.trim()
    const splitIdx = findNaturalSplitIndex(trimmed, splitRatio)
    const [prefixExcerpt, heldOutSuffix] = [trimmed.slice(0, splitIdx).trim(), trimmed.slice(splitIdx).trim()]
    if (!prefixExcerpt || !heldOutSuffix) { skippedCount++; continue }
    prompts.push({
      chapterNumber: ch.chapterNumber, ...(ch.title ? { title: ch.title } : {}), prefixExcerpt, heldOutSuffix, splitRatio, totalChars: trimmed.length,
    })
  }
  return { prompts, skippedCount, chapterCap }
}

const avgSeg = (text: string, sep: RegExp): number => {
  const parts = text.split(sep).map((s) => s.trim()).filter(Boolean)
  return parts.length === 0 ? text.trim().length : parts.reduce((sum, p) => sum + p.length, 0) / parts.length
}

const dlgRatio = (text: string): number => {
  const t = text.trim()
  if (!t) return 0
  let chars = 0
  for (const m of t.matchAll(/「[^」]*」|“[^”]*”|"[^"]*"/g)) chars += m[0].length
  return chars / t.length
}

const detectPov = (text: string): "first" | "third" | "unknown" => {
  const narr = text.replace(/「[^」]*」|“[^”]*”|"[^"]*"/g, "")
  const [f, th] = [(narr.match(/我|\bI\b/gi) ?? []).length, (narr.match(/他|她|\bhe\b|\bshe\b/gi) ?? []).length]
  return f >= 2 && f > th * 1.5 ? "first" : th >= 2 && th > f * 1.5 ? "third" : "unknown"
}

export function computeContinuationDiffMetrics(
  chapterNumber: number, generated: string, heldOutSuffix: string, prefixExcerpt?: string,
): ContinuationDiffMetrics {
  const toBi = (s: string) => {
    const c = s.replace(/[\s，。！？、；：“”"'‘’（）()—…,.!?:;\n\r]/g, "").toLowerCase()
    const out = new Set<string>()
    for (let i = 0; i < c.length - 1; i++) out.add(c.slice(i, i + 2))
    return out
  }
  const [gBi, aBi] = [toBi(generated), toBi(heldOutSuffix)]
  let inter = 0
  for (const b of gBi) if (aBi.has(b)) inter++
  const union = gBi.size + aBi.size - inter
  const [gSent, aSent] = [Math.round(avgSeg(generated, /[。！？.!?]+/) * 10) / 10, Math.round(avgSeg(heldOutSuffix, /[。！？.!?]+/) * 10) / 10]
  const [gDlg, aDlg] = [Math.round(dlgRatio(generated) * 1000) / 1000, Math.round(dlgRatio(heldOutSuffix) * 1000) / 1000]
  const [gPara, aPara] = [Math.round(avgSeg(generated, /\n+/) * 10) / 10, Math.round(avgSeg(heldOutSuffix, /\n+/) * 10) / 10]
  const detectedCliches = KNOWN_CLICHES.filter((c) => generated.toLowerCase().split(c).length > heldOutSuffix.toLowerCase().split(c).length)
  const povRef = prefixExcerpt ? `${prefixExcerpt}\n${heldOutSuffix}` : heldOutSuffix
  const [aPov, gPov] = [detectPov(povRef), detectPov(generated)]
  const povDrift = aPov !== "unknown" && gPov !== "unknown" && aPov !== gPov
  return {
    chapterNumber,
    lexicalOverlap: union > 0 ? Math.round((inter / union) * 1000) / 1000 : 0,
    generatedAvgSentenceLen: gSent, actualAvgSentenceLen: aSent, sentenceCadenceDelta: Math.round((gSent - aSent) * 10) / 10,
    generatedDialogueRatio: gDlg, actualDialogueRatio: aDlg, dialogueRatioDelta: Math.round((gDlg - aDlg) * 1000) / 1000,
    generatedAvgParagraphLen: gPara, actualAvgParagraphLen: aPara, pacingDelta: Math.round((gPara - aPara) * 10) / 10,
    detectedCliches, povDrift, ...(povDrift ? { povSignal: `${aPov}->${gPov}` } : {}),
  }
}

function makeCandidate(
  id: string, chapters: readonly number[], dimension: TrainingRuleDimension, pattern: string, directive: string, confidence: number,
): PendingTrainingRuleCandidate | null {
  const [pat, dir] = [sanitizeTrainingRuleText(pattern), sanitizeTrainingRuleText(directive)]
  if (!pat.safe || !dir.safe) return null
  return {
    id, sourceChapter: chapters[0] ?? 1, sourceChapters: chapters, dimension,
    pattern: pat.sanitized, directive: dir.sanitized,
    confidence: Math.min(0.95, Math.max(0.5, Math.round(confidence * 1000) / 1000)),
    status: "pending", promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM, supportCount: chapters.length,
  }
}

export function synthesizePendingTrainingRules(
  comparisons: readonly BlindContinuationComparison[],
  options?: { readonly minSupport?: number },
): { readonly candidates: readonly PendingTrainingRuleCandidate[]; readonly rejectedUnsafeCount: number } {
  const minSupport = Math.max(1, options?.minSupport ?? 1)
  const raw: Array<PendingTrainingRuleCandidate | null> = []
  const pushIf = (rows: readonly BlindContinuationComparison[], build: (chs: number[]) => PendingTrainingRuleCandidate | null) => {
    if (rows.length >= minSupport) raw.push(build(rows.map((r) => r.chapterNumber)))
  }
  pushIf(comparisons.filter((c) => c.metrics.detectedCliches.length > 0), (chs) => {
    const terms = [...new Set(comparisons.flatMap((c) => c.metrics.detectedCliches))].slice(0, 5)
    return makeCandidate(`train-preference-cliche-${chs[0]}`, chs, "preference", `avoid_cliches:${terms.join(",")}`,
      `盲续写高频误用模板词（${terms.join("、")}），正式续写应剔除此类表达并保持克制质感`, 0.58 + chs.length * 0.08)
  })
  pushIf(comparisons.filter((c) => c.metrics.sentenceCadenceDelta >= 6 || c.metrics.pacingDelta >= 25), (chs) =>
    makeCandidate(`train-pacing-tighten-${chs[0]}`, chs, "pacing", "cadence_tighten_short_sentences",
      "盲续写句段偏长拖沓，宜压短句长并保持原文推进节奏", 0.55 + chs.length * 0.07))
  pushIf(comparisons.filter((c) => c.metrics.dialogueRatioDelta <= -0.15), (chs) =>
    makeCandidate(`train-style-dialogue-${chs[0]}`, chs, "style", "raise_dialogue_density",
      "盲续写对话密度低于保留后缀，宜增加人物对白与动作交替推进", 0.56 + chs.length * 0.07))
  pushIf(comparisons.filter((c) => c.metrics.povDrift), (chs) =>
    makeCandidate(`train-voice-pov-${chs[0]}`, chs, "voice", "lock_narrative_pov",
      "盲续写发生叙事人称漂移，续写阶段须锁定与前文一致的人称视角", 0.64 + chs.length * 0.08))
  pushIf(comparisons.filter((c) => c.metrics.lexicalOverlap < 0.08), (chs) =>
    makeCandidate(`train-style-continuity-${chs[0]}`, chs, "style", "anchor_contextual_imagery",
      "盲续写词面与意象承接偏弱，须紧扣前文实体与场景线索展开后续描写", 0.52 + chs.length * 0.06))
  const candidates = raw.filter((item): item is PendingTrainingRuleCandidate => item !== null)
  return { candidates, rejectedUnsafeCount: raw.length - candidates.length }
}

export function analyzeBlindContinuationPairs(
  pairs: readonly { readonly chapterNumber: number; readonly prefixExcerpt?: string; readonly heldOutSuffix: string; readonly generatedContinuation: string }[],
  options?: { readonly minSupport?: number },
): { readonly comparisons: readonly BlindContinuationComparison[]; readonly candidates: readonly PendingTrainingRuleCandidate[]; readonly rejectedUnsafeCount: number } {
  const comparisons = pairs.map((p) => ({
    chapterNumber: p.chapterNumber, prefixExcerpt: p.prefixExcerpt ?? "", heldOutSuffix: p.heldOutSuffix,
    generatedContinuation: p.generatedContinuation,
    metrics: computeContinuationDiffMetrics(p.chapterNumber, p.generatedContinuation, p.heldOutSuffix, p.prefixExcerpt),
  }))
  return { comparisons, ...synthesizePendingTrainingRules(comparisons, options) }
}

export async function runBlindContinuationTraining(input: BlindContinuationTrainingInput): Promise<BlindContinuationTrainingResult> {
  const { prompts, skippedCount, chapterCap } = buildBlindContinuationPrompts(input.chapters, input)
  const byChapter = new Map<number, BlindTrainingChapterInput>()
  for (const ch of input.chapters) byChapter.set(ch.chapterNumber, ch)
  const comparisons: BlindContinuationComparison[] = []
  for (const prompt of prompts) {
    const source = byChapter.get(prompt.chapterNumber)
    const generated = typeof source?.predictedContinuation === "string" && source.predictedContinuation.trim().length > 0
      ? source.predictedContinuation
      : input.predictor ? await input.predictor(prompt) : ""
    if (!generated || generated.trim().length === 0) continue
    comparisons.push({
      chapterNumber: prompt.chapterNumber, prefixExcerpt: prompt.prefixExcerpt,
      heldOutSuffix: prompt.heldOutSuffix, generatedContinuation: generated,
      metrics: computeContinuationDiffMetrics(prompt.chapterNumber, generated, prompt.heldOutSuffix, prompt.prefixExcerpt),
    })
  }
  const { candidates, rejectedUnsafeCount } = synthesizePendingTrainingRules(comparisons, { minSupport: input.minSupport })
  return { chapterCap, sampledChapterCount: prompts.length, skippedChapterCount: skippedCount, prompts, comparisons, candidates, rejectedUnsafeCount }
}
