// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * anti-overcorrection-detector.ts — 机械层反矫枉过正检测器（零 LLM，归 Anti-AI P1）。
 *
 * 针对润色/去 AI 味后常见的两类矫枉过正人工腔进行纯算术检测：
 *   1. 连续短句碎片塌陷：非对白段落中连续 >= 4 句超短碎句（净字符 <= 8）；
 *   2. 段/章尾说教金句收尾：段末或章末出现抽象哲理/格言升华式总结句。
 *
 * 纪律：
 *   - 仅产出加性可选字段 `overcorrectionPenalty` / `overcorrectionHits`，
 *     绝不修改既有 `SlopReport.slopPenalty` 标定基线；
 *   - 零 LLM，严格纯函数，可独立调用或经 `slopScore` 自动挂载。
 */

export type OvercorrectionHitKind =
  | "fragmented_short_sentence_run"
  | "moralizing_aphorism_ending"

export interface OvercorrectionHit {
  readonly kind: OvercorrectionHitKind
  readonly severity: "warn" | "high"
  readonly paragraphIndex: number
  readonly excerpt: string
  readonly detail: string
}

export interface AntiOvercorrectionResult {
  readonly penalty: number
  readonly hits: OvercorrectionHit[]
  readonly maxShortSentenceRun: number
  readonly endingAphorismCount: number
}

export interface OvercorrectionDeltaReport {
  readonly penaltyDelta: number
  /** 未经 3.0 上限截断的原始惩罚差值，用于识别满上限后的继续退化与 warn -> high 升级。 */
  readonly rawPenaltyDelta: number
  readonly addedHitsCount: number
  /** 新增的 high 级矫枉过正命中数（包含 warn -> high 升级与新引入的 high 命中）。 */
  readonly addedHighHitsCount: number
  readonly regressed: boolean
  readonly after: AntiOvercorrectionResult
}

const SHORT_SENTENCE_MAX_CHARS = 8
const SHORT_SENTENCE_RUN_MIN = 4
const SHORT_SENTENCE_RUN_HIGH = 6
const MAX_OVERCORRECTION_PENALTY = 3.0

// 对话行识别：以中英文引号开头，或引号包裹字符占比较高
const DIALOGUE_LINE_OPEN_RE = /^[「『“"‘']/
const QUOTE_SEGMENT_RE = /[「『“][^」』”]*[」』”]|"[^"]*"/g
const SENTENCE_SPLIT_RE = /[。！？.?!]+/
const CLEAN_CHAR_RE = /[\s\u3000，,；;：:、…—·()（）「」『』“”"'《》]/g

// 段/章尾抽象说教与金句升华收尾模式（纯确定性正则）
const MORALIZING_ENDING_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "意义升华", re: /(?:这或许就是|或许这就是|大概这就是|也许这就是).{1,18}(?:的意义|的真谛|的宿命|的代价|的归宿)/ },
  { label: "从来不是", re: /(?:原来|终究|归根结底).{1,16}(?:从来都不是|从来不是|本就不是|不过是一场)/ },
  { label: "哲理定论", re: /(?:世间万物|人心从来|命运从来|岁月从来|时间从来).{1,20}(?:终究|不会|总是|从来)/ },
  { label: "宏大预告", re: /(?:一切都才刚刚开始|真正的风暴才刚刚开始|属于.{1,8}的时代.{0,6}拉开了序幕|命运的齿轮.{0,6}开始转动)/ },
  { label: "说教格言", re: /(?:真正的.{1,8}从来不是|成长的代价总是|人生就是这样|这世上没有永恒的|时间会证明一切|善恶终有报)/ },
]

function isDialogueParagraph(paragraph: string): boolean {
  const trimmed = paragraph.trim()
  if (DIALOGUE_LINE_OPEN_RE.test(trimmed)) return true
  const quoted = trimmed.match(QUOTE_SEGMENT_RE)
  if (!quoted) return false
  const quotedChars = quoted.reduce((sum, seg) => sum + seg.length, 0)
  return quotedChars / Math.max(1, trimmed.length) >= 0.5
}

function stripDialogueSpans(paragraph: string): string {
  return paragraph.replace(QUOTE_SEGMENT_RE, " ")
}

function extractSentences(paragraph: string): string[] {
  return paragraph
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function detectShortSentenceRunsInParagraph(
  paragraph: string,
  paragraphIndex: number,
  hits: OvercorrectionHit[],
): number {
  if (isDialogueParagraph(paragraph)) return 0
  const narrative = stripDialogueSpans(paragraph)
  const sentences = extractSentences(narrative)
  let currentRun: string[] = []
  let maxRun = 0

  const flushRun = (): void => {
    if (currentRun.length >= SHORT_SENTENCE_RUN_MIN) {
      const severity = currentRun.length >= SHORT_SENTENCE_RUN_HIGH ? "high" : "warn"
      hits.push({
        kind: "fragmented_short_sentence_run",
        severity,
        paragraphIndex,
        excerpt: currentRun.slice(0, 6).join("。").slice(0, 80),
        detail: `连续 ${currentRun.length} 句超短叙事碎句（<= ${SHORT_SENTENCE_MAX_CHARS} 字）`,
      })
    }
    currentRun = []
  }

  for (const sentence of sentences) {
    const netLen = sentence.replace(CLEAN_CHAR_RE, "").length
    if (netLen >= 1 && netLen <= SHORT_SENTENCE_MAX_CHARS) {
      currentRun.push(sentence)
      if (currentRun.length > maxRun) maxRun = currentRun.length
    } else {
      flushRun()
    }
  }
  flushRun()
  return maxRun
}

function detectMoralizingEndingInParagraph(
  paragraph: string,
  paragraphIndex: number,
  isLastParagraph: boolean,
  hits: OvercorrectionHit[],
): boolean {
  if (isDialogueParagraph(paragraph)) return false
  const sentences = extractSentences(stripDialogueSpans(paragraph))
  const lastSentence = sentences[sentences.length - 1]
  if (!lastSentence) return false

  for (const pattern of MORALIZING_ENDING_PATTERNS) {
    if (pattern.re.test(lastSentence)) {
      hits.push({
        kind: "moralizing_aphorism_ending",
        severity: isLastParagraph ? "high" : "warn",
        paragraphIndex,
        excerpt: lastSentence.slice(0, 80),
        detail: `${isLastParagraph ? "章末" : "段末"}触发说教金句收尾（${pattern.label}）`,
      })
      return true
    }
  }
  return false
}

function computeRawOvercorrectionPenalty(hits: readonly OvercorrectionHit[]): number {
  let rawPenalty = 0
  for (const hit of hits) {
    rawPenalty += hit.severity === "high" ? 0.8 : 0.45
  }
  return Math.round(rawPenalty * 100) / 100
}

/**
 * 机械层反矫枉过正检测（零 LLM）：识别连续碎句塌陷与段/章尾说教金句。
 */
export function detectAntiOvercorrection(rawText: string): AntiOvercorrectionResult {
  const paragraphs = rawText
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)

  if (paragraphs.length === 0) {
    return { penalty: 0, hits: [], maxShortSentenceRun: 0, endingAphorismCount: 0 }
  }

  const hits: OvercorrectionHit[] = []
  let maxShortSentenceRun = 0
  let endingAphorismCount = 0

  for (let i = 0; i < paragraphs.length; i += 1) {
    const paragraph = paragraphs[i]!
    const paragraphIndex = i + 1
    const isLast = i === paragraphs.length - 1

    const runLen = detectShortSentenceRunsInParagraph(paragraph, paragraphIndex, hits)
    if (runLen > maxShortSentenceRun) maxShortSentenceRun = runLen

    if (detectMoralizingEndingInParagraph(paragraph, paragraphIndex, isLast, hits)) {
      endingAphorismCount += 1
    }
  }

  const rawPenalty = computeRawOvercorrectionPenalty(hits)
  const penalty = Math.round(Math.min(MAX_OVERCORRECTION_PENALTY, rawPenalty) * 100) / 100

  return {
    penalty,
    hits,
    maxShortSentenceRun,
    endingAphorismCount,
  }
}

/**
 * 对比润色前后的反矫枉过正增量，判断本次润色是否引入了新的碎片化、说教金句或严重度升级退化。
 */
export function compareOvercorrectionDelta(
  beforeText: string,
  afterText: string,
): OvercorrectionDeltaReport {
  const before = detectAntiOvercorrection(beforeText)
  const after = detectAntiOvercorrection(afterText)
  const penaltyDelta = Math.round((after.penalty - before.penalty) * 100) / 100
  const rawPenaltyDelta = Math.round(
    (computeRawOvercorrectionPenalty(after.hits) - computeRawOvercorrectionPenalty(before.hits)) * 100,
  ) / 100
  const addedHitsCount = Math.max(0, after.hits.length - before.hits.length)
  const beforeHighCount = before.hits.filter((hit) => hit.severity === "high").length
  const afterHighCount = after.hits.filter((hit) => hit.severity === "high").length
  const addedHighHitsCount = Math.max(0, afterHighCount - beforeHighCount)
  return {
    penaltyDelta,
    rawPenaltyDelta,
    addedHitsCount,
    addedHighHitsCount,
    regressed: rawPenaltyDelta > 0 || addedHighHitsCount > 0,
    after,
  }
}
