// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * mobile-reading-metrics.ts — 手机 6 寸竖屏读者沉浸折行密度纯算术标尺（Issue #168.F6）。
 *
 * 严格边界：
 *   1. <5ms 纯确定性算术计算：零 LLM、零写盘、零网络、零随机数、零时钟依赖；
 *   2. 零静态导入 `src/lib/novel/canon/**`、`character-state.ts` 或 `secrecy-locks.ts`；
 *   3. 严格只读（`readOnly: true`）且定位为 P2 视觉体检信号，永不静默改写正式正文，
 *      永不覆盖 P0 Consistency 或 P1 Anti-AI 门控裁定。
 */

export const MOBILE_PLATFORM_PRESET_IDS = ["fanqie", "qidian", "comfort"] as const

export type MobilePlatformPresetId = (typeof MOBILE_PLATFORM_PRESET_IDS)[number]

export type MobileParagraphHeatLevel = "normal" | "warn" | "brick"

export type MobileFirstScreenVerdict = "airy" | "balanced" | "dense" | "wall"

export type ParagraphSplitBoundaryKind = "sentence" | "dialogue_turn" | "clause"

export type ParagraphSplitReasonCode = "brick_wall_split" | "warn_density_split"

export const DEFAULT_FIRST_SCREEN_CHARS = 340
export const MOBILE_HEAT_WARN_MIN_LINES = 8
export const MOBILE_HEAT_BRICK_MIN_LINES = 11

export interface MobilePlatformPreset {
  readonly id: MobilePlatformPresetId
  /** 单行等效全角字符数：番茄 19 / 起点 17 / 护眼 21。 */
  readonly charsPerLine: number
  /** 手机 6 寸竖屏首屏参考红线字数（默认 ~340 字）。 */
  readonly firstScreenTargetChars: number
  /** 6 寸竖屏模拟视口参考宽度（px）。 */
  readonly viewportWidthPx: number
  /** 模拟正文字号（px，仅用于纯 CSS 手机阅读器内联排版比例）。 */
  readonly fontSizePx: number
  /** 模拟正文行高倍率。 */
  readonly lineHeight: number
}

export const MOBILE_PLATFORM_PRESETS: Readonly<Record<MobilePlatformPresetId, MobilePlatformPreset>> = {
  fanqie: {
    id: "fanqie",
    charsPerLine: 19,
    firstScreenTargetChars: DEFAULT_FIRST_SCREEN_CHARS,
    viewportWidthPx: 360,
    fontSizePx: 16,
    lineHeight: 1.75,
  },
  qidian: {
    id: "qidian",
    charsPerLine: 17,
    firstScreenTargetChars: DEFAULT_FIRST_SCREEN_CHARS,
    viewportWidthPx: 360,
    fontSizePx: 18,
    lineHeight: 1.8,
  },
  comfort: {
    id: "comfort",
    charsPerLine: 21,
    firstScreenTargetChars: DEFAULT_FIRST_SCREEN_CHARS,
    viewportWidthPx: 360,
    fontSizePx: 15,
    lineHeight: 1.7,
  },
}

export interface MobileReadingGatePolicy {
  readonly priority: "P2"
  readonly overridesConsistencyP0: false
  readonly overridesAntiAiP1: false
  readonly deterministic: true
  readonly zeroLlm: true
  readonly readOnly: true
}

export interface ParagraphSplitSuggestion {
  /** 建议在该段落文本的此字符偏移处插入分段（只读参考，不自动改写）。 */
  readonly charOffset: number
  readonly beforePreview: string
  readonly afterPreview: string
  readonly linesBeforeSplit: number
  readonly boundaryKind: ParagraphSplitBoundaryKind
  readonly reasonCode: ParagraphSplitReasonCode
}

export interface MobileParagraphMetric {
  readonly paragraphIndex: number
  readonly text: string
  readonly charCount: number
  readonly visualWidth: number
  readonly estimatedLines: number
  readonly heatLevel: MobileParagraphHeatLevel
  readonly isDialogue: boolean
  readonly isShortBreathing: boolean
  readonly cumulativeCharsBefore: number
  readonly cumulativeCharsAfter: number
  readonly inFirstScreen: boolean
  readonly crossesFirstScreenBoundary: boolean
  /** 跨越首屏红线时，红线落在本段文本内的 UTF-16 字符索引；否则为 null。 */
  readonly firstScreenCutoffIndex: number | null
  readonly splitSuggestions: readonly ParagraphSplitSuggestion[]
}

export interface MobileSplitSuggestionItem extends ParagraphSplitSuggestion {
  readonly paragraphIndex: number
  readonly estimatedLines: number
  readonly heatLevel: Exclude<MobileParagraphHeatLevel, "normal">
}

export interface MobileReadingSummary {
  readonly totalParagraphs: number
  readonly totalChars: number
  readonly totalEstimatedLines: number
  readonly normalParagraphCount: number
  readonly warnParagraphCount: number
  readonly brickParagraphCount: number
  readonly maxParagraphLines: number
  readonly averageParagraphLines: number
  readonly firstScreenTargetChars: number
  readonly firstScreenReached: boolean
  readonly firstScreenCharCount: number
  readonly firstScreenParagraphCount: number
  readonly firstScreenEstimatedLines: number
  readonly firstScreenBoundaryParagraphIndex: number | null
  readonly firstScreenWarnCount: number
  readonly firstScreenBrickCount: number
  readonly firstScreenVerdict: MobileFirstScreenVerdict
  readonly dialogueParagraphCount: number
  readonly dialogueParagraphRatio: number
  readonly dialogueCharRatio: number
  readonly shortParagraphRatio: number
  /** 对话留白比（0..1）：对话段按 1.0 计权，非对话短段（<=3 行）按 0.5 计权。 */
  readonly dialogueWhitespaceRatio: number
  readonly totalSplitSuggestions: number
}

export interface MobileReadingMetricsReport {
  readonly preset: MobilePlatformPreset
  readonly gatePolicy: MobileReadingGatePolicy
  readonly paragraphs: readonly MobileParagraphMetric[]
  readonly splitSuggestions: readonly MobileSplitSuggestionItem[]
  readonly summary: MobileReadingSummary
}

export interface MobileReadingMetricsOptions {
  readonly preset?: MobilePlatformPresetId
  readonly firstScreenTargetChars?: number
  readonly targetMaxLinesPerSplit?: number
}

export interface MobileSplitSuggestionOptions {
  readonly preset?: MobilePlatformPresetId
  readonly charsPerLine?: number
  readonly targetMaxLines?: number
}

const GATE_POLICY: MobileReadingGatePolicy = {
  priority: "P2",
  overridesConsistencyP0: false,
  overridesAntiAiP1: false,
  deterministic: true,
  zeroLlm: true,
  readOnly: true,
}

const SHORT_BREATHING_MAX_LINES = 3
const DEFAULT_SPLIT_TARGET_MAX_LINES = 5
const PREVIEW_WINDOW_CHARS = 14

const SENTENCE_TERMINATORS = new Set(["。", "！", "？", "!", "?"])
const CLOSING_QUOTES_AND_BRACKETS = new Set(["”", "’", "」", "』", "）", ")", "》", "】", '"'])
const OPENING_DIALOGUE_QUOTES = new Set(["“", "「", "『", '"'])
const CLOSING_DIALOGUE_QUOTES = new Set(["”", "」", "』", '"'])
const CLAUSE_BREAK_CHARS = new Set(["；", ";", "，", ","])

interface SplitCandidate {
  readonly offset: number
  readonly widthAtOffset: number
  readonly kind: ParagraphSplitBoundaryKind
  readonly priority: number
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12288
}

function getVisualCharWeight(code: number): number {
  // 半角 ASCII（含字母、数字、半角标点与空格）按 0.5 全角字宽计；全角中文及标点按 1.0 计。
  if (code >= 0x20 && code <= 0x7e) return 0.5
  return 1
}

function measureVisualWidth(text: string): number {
  let width = 0
  for (let i = 0; i < text.length; i += 1) {
    width += getVisualCharWeight(text.charCodeAt(i))
  }
  return width
}

function countVisibleChars(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (!isWhitespaceCode(text.charCodeAt(i))) {
      count += 1
    }
  }
  return count
}

function estimateWrappedLines(visualWidth: number, charsPerLine: number): number {
  if (visualWidth <= 0) return 0
  const safeWidth = Math.max(1, charsPerLine)
  return Math.max(1, Math.ceil(visualWidth / safeWidth))
}

function classifyParagraphHeat(estimatedLines: number): MobileParagraphHeatLevel {
  if (estimatedLines >= MOBILE_HEAT_BRICK_MIN_LINES) return "brick"
  if (estimatedLines >= MOBILE_HEAT_WARN_MIN_LINES) return "warn"
  return "normal"
}

function stripYamlFrontmatter(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  if (!normalized.startsWith("---\n")) return normalized
  const closeIdx = normalized.indexOf("\n---", 3)
  if (closeIdx < 0) return normalized
  const afterClose = normalized.indexOf("\n", closeIdx + 4)
  return afterClose >= 0 ? normalized.slice(afterClose + 1) : ""
}

const MARKDOWN_HEADING_RE = /^#{1,6}(?:\s+.*|\s*)$/
const MARKDOWN_DIVIDER_RE = /^(?:(?:[*＊_-]\s*){3,}|={3,}|—{2,}|~{3,}|[·•]{3,})$/

function isNonProseMarkdownLine(trimmed: string): boolean {
  return MARKDOWN_HEADING_RE.test(trimmed) || MARKDOWN_DIVIDER_RE.test(trimmed)
}

function splitParagraphTexts(raw: string): string[] {
  const body = stripYamlFrontmatter(raw)
  const result: string[] = []
  for (const line of body.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length > 0 && !isNonProseMarkdownLine(trimmed)) {
      result.push(trimmed)
    }
  }
  return result
}

function isDialogueParagraph(text: string): boolean {
  if (text.length === 0) return false
  if (OPENING_DIALOGUE_QUOTES.has(text[0]!)) return true
  const quotedSegments = text.match(/“[^”]+”|「[^」]+」|『[^』]+』|"[^"]+"/g)
  if (!quotedSegments || quotedSegments.length === 0) return false
  let quotedChars = 0
  for (const seg of quotedSegments) {
    quotedChars += countVisibleChars(seg)
  }
  const totalChars = countVisibleChars(text)
  return quotedChars >= 4 && totalChars > 0 && quotedChars / totalChars >= 0.25
}

function findFirstScreenCutoffIndex(text: string, remainingVisibleChars: number): number {
  if (remainingVisibleChars <= 0) return 0
  let seen = 0
  for (let i = 0; i < text.length; i += 1) {
    if (!isWhitespaceCode(text.charCodeAt(i))) {
      seen += 1
      if (seen >= remainingVisibleChars) {
        return i + 1
      }
    }
  }
  return text.length
}

function resolveSplitConfig(
  presetOrOptions?: MobilePlatformPresetId | MobileSplitSuggestionOptions,
): { charsPerLine: number; targetMaxLines: number } {
  if (typeof presetOrOptions === "string") {
    return {
      charsPerLine: MOBILE_PLATFORM_PRESETS[presetOrOptions].charsPerLine,
      targetMaxLines: DEFAULT_SPLIT_TARGET_MAX_LINES,
    }
  }
  const presetId = presetOrOptions?.preset ?? "fanqie"
  const charsPerLine = Math.max(
    8,
    Math.floor(presetOrOptions?.charsPerLine ?? MOBILE_PLATFORM_PRESETS[presetId].charsPerLine),
  )
  const rawTarget = presetOrOptions?.targetMaxLines ?? DEFAULT_SPLIT_TARGET_MAX_LINES
  const targetMaxLines = Math.max(2, Math.min(MOBILE_HEAT_WARN_MIN_LINES - 1, Math.floor(rawTarget)))
  return { charsPerLine, targetMaxLines }
}

function updateQuoteDepth(ch: string, depth: number): number {
  if (ch === "“" || ch === "「" || ch === "『") return depth + 1
  if (ch === "”" || ch === "」" || ch === "』") return Math.max(0, depth - 1)
  if (ch === '"') return depth > 0 ? depth - 1 : depth + 1
  return depth
}

function collectSplitCandidates(text: string): SplitCandidate[] {
  const candidates: SplitCandidate[] = []
  let cumulativeWidth = 0
  let quoteDepth = 0
  let i = 0

  while (i < text.length) {
    const ch = text[i]!
    const prevDepth = quoteDepth
    quoteDepth = updateQuoteDepth(ch, quoteDepth)
    cumulativeWidth += getVisualCharWeight(text.charCodeAt(i))

    if (SENTENCE_TERMINATORS.has(ch)) {
      let endIdx = i + 1
      while (endIdx < text.length && CLOSING_QUOTES_AND_BRACKETS.has(text[endIdx]!)) {
        quoteDepth = updateQuoteDepth(text[endIdx]!, quoteDepth)
        cumulativeWidth += getVisualCharWeight(text.charCodeAt(endIdx))
        endIdx += 1
      }
      if (quoteDepth === 0) {
        candidates.push({ offset: endIdx, widthAtOffset: cumulativeWidth, kind: "sentence", priority: 3 })
      }
      i = endIdx
      continue
    }

    if (prevDepth > 0 && quoteDepth === 0 && CLOSING_DIALOGUE_QUOTES.has(ch)) {
      candidates.push({ offset: i + 1, widthAtOffset: cumulativeWidth, kind: "dialogue_turn", priority: 2 })
    } else if (quoteDepth === 0 && CLAUSE_BREAK_CHARS.has(ch)) {
      candidates.push({ offset: i + 1, widthAtOffset: cumulativeWidth, kind: "clause", priority: 1 })
    }
    i += 1
  }

  return candidates
}

function pickBestCandidateInWindow(
  candidates: readonly SplitCandidate[],
  startWidth: number,
  targetWidth: number,
  minChunkWidth: number,
  maxAllowedOffset: number,
): SplitCandidate | null {
  let best: SplitCandidate | null = null
  let bestScore = -Infinity

  for (const cand of candidates) {
    if (cand.offset > maxAllowedOffset) continue
    const chunkWidth = cand.widthAtOffset - startWidth
    if (chunkWidth < minChunkWidth) continue
    const overshoot = chunkWidth > targetWidth ? (chunkWidth - targetWidth) * 3 : 0
    const proximity = -Math.abs(targetWidth - chunkWidth)
    const score = cand.priority * 100 + proximity - overshoot
    if (score > bestScore) {
      bestScore = score
      best = cand
    }
  }
  return best
}

function buildSplitPreview(text: string, offset: number): { beforePreview: string; afterPreview: string } {
  const beforeSlice = text.slice(Math.max(0, offset - PREVIEW_WINDOW_CHARS), offset).trim()
  const afterSlice = text.slice(offset, Math.min(text.length, offset + PREVIEW_WINDOW_CHARS)).trim()
  return {
    beforePreview: offset > PREVIEW_WINDOW_CHARS ? `...${beforeSlice}` : beforeSlice,
    afterPreview: offset + PREVIEW_WINDOW_CHARS < text.length ? `${afterSlice}...` : afterSlice,
  }
}

/**
 * 为高密度段落（8–10 行预警 / 11+ 行黑砖墙）生成纯算术、只读的建议断段偏移。
 * 绝不修改原始字符串。
 */
export function suggestParagraphSplitPoints(
  paragraphText: string,
  presetOrOptions?: MobilePlatformPresetId | MobileSplitSuggestionOptions,
): readonly ParagraphSplitSuggestion[] {
  const trimmed = paragraphText.trim()
  if (trimmed.length === 0) return []

  const { charsPerLine, targetMaxLines } = resolveSplitConfig(presetOrOptions)
  const totalWidth = measureVisualWidth(trimmed)
  const totalLines = estimateWrappedLines(totalWidth, charsPerLine)
  if (totalLines < MOBILE_HEAT_WARN_MIN_LINES) return []

  const reasonCode: ParagraphSplitReasonCode =
    totalLines >= MOBILE_HEAT_BRICK_MIN_LINES ? "brick_wall_split" : "warn_density_split"
  const candidates = collectSplitCandidates(trimmed)
  const targetWidth = targetMaxLines * charsPerLine
  const minChunkWidth = Math.max(charsPerLine * 2, targetWidth * 0.45)
  const minTailChars = Math.min(18, charsPerLine)
  const maxAllowedOffset = Math.max(1, trimmed.length - minTailChars)

  const suggestions: ParagraphSplitSuggestion[] = []
  let cursorOffset = 0
  let cursorWidth = 0

  while (cursorOffset < trimmed.length) {
    const remainingWidth = totalWidth - cursorWidth
    if (estimateWrappedLines(remainingWidth, charsPerLine) < MOBILE_HEAT_WARN_MIN_LINES) {
      break
    }
    const eligible = candidates.filter((c) => c.offset > cursorOffset && c.offset <= maxAllowedOffset)
    const chosen = pickBestCandidateInWindow(
      eligible,
      cursorWidth,
      targetWidth,
      minChunkWidth,
      maxAllowedOffset,
    )

    let nextOffset: number
    let nextWidth: number
    let boundaryKind: ParagraphSplitBoundaryKind

    if (chosen) {
      nextOffset = chosen.offset
      nextWidth = chosen.widthAtOffset
      boundaryKind = chosen.kind
    } else {
      const fallbackOffset = Math.min(
        maxAllowedOffset,
        cursorOffset + Math.max(1, Math.floor(targetWidth)),
      )
      if (fallbackOffset <= cursorOffset) break
      nextOffset = fallbackOffset
      nextWidth = cursorWidth + measureVisualWidth(trimmed.slice(cursorOffset, nextOffset))
      boundaryKind = "clause"
    }

    const { beforePreview, afterPreview } = buildSplitPreview(trimmed, nextOffset)
    suggestions.push({
      charOffset: nextOffset,
      beforePreview,
      afterPreview,
      linesBeforeSplit: estimateWrappedLines(nextWidth - cursorWidth, charsPerLine),
      boundaryKind,
      reasonCode,
    })

    cursorOffset = nextOffset
    cursorWidth = nextWidth
  }

  return suggestions
}

function resolveFirstScreenVerdict(
  firstScreenBrickCount: number,
  firstScreenWarnCount: number,
  firstScreenParagraphCount: number,
  firstScreenEstimatedLines: number,
): MobileFirstScreenVerdict {
  if (firstScreenBrickCount > 0) return "wall"
  if (firstScreenWarnCount > 0) return "dense"
  if (firstScreenParagraphCount === 0) return "airy"
  const avgLines = firstScreenEstimatedLines / firstScreenParagraphCount
  if (avgLines <= 3.5) return "airy"
  if (avgLines <= 6) return "balanced"
  return "dense"
}

function computeSummary(
  paragraphs: readonly MobileParagraphMetric[],
  splitSuggestions: readonly MobileSplitSuggestionItem[],
  firstScreenTargetChars: number,
  firstScreenBoundaryParagraphIndex: number | null,
): MobileReadingSummary {
  const totalParagraphs = paragraphs.length
  let totalChars = 0
  let totalEstimatedLines = 0
  let normalParagraphCount = 0
  let warnParagraphCount = 0
  let brickParagraphCount = 0
  let maxParagraphLines = 0
  let firstScreenParagraphCount = 0
  let firstScreenEstimatedLines = 0
  let firstScreenWarnCount = 0
  let firstScreenBrickCount = 0
  let dialogueParagraphCount = 0
  let dialogueChars = 0
  let shortParagraphCount = 0
  let nonDialogueShortCount = 0

  for (const p of paragraphs) {
    totalChars += p.charCount
    totalEstimatedLines += p.estimatedLines
    if (p.estimatedLines > maxParagraphLines) maxParagraphLines = p.estimatedLines
    if (p.heatLevel === "normal") normalParagraphCount += 1
    else if (p.heatLevel === "warn") warnParagraphCount += 1
    else brickParagraphCount += 1

    if (p.inFirstScreen) {
      firstScreenParagraphCount += 1
      firstScreenEstimatedLines += p.estimatedLines
      if (p.heatLevel === "warn") firstScreenWarnCount += 1
      if (p.heatLevel === "brick") firstScreenBrickCount += 1
    }

    if (p.isDialogue) {
      dialogueParagraphCount += 1
      dialogueChars += p.charCount
    }
    if (p.isShortBreathing) {
      shortParagraphCount += 1
      if (!p.isDialogue) nonDialogueShortCount += 1
    }
  }

  const firstScreenReached = totalChars >= firstScreenTargetChars
  const firstScreenCharCount = Math.min(totalChars, firstScreenTargetChars)
  const dialogueParagraphRatio = totalParagraphs > 0 ? roundTo(dialogueParagraphCount / totalParagraphs, 4) : 0
  const dialogueCharRatio = totalChars > 0 ? roundTo(dialogueChars / totalChars, 4) : 0
  const shortParagraphRatio = totalParagraphs > 0 ? roundTo(shortParagraphCount / totalParagraphs, 4) : 0
  const dialogueWhitespaceRatio =
    totalParagraphs > 0
      ? roundTo(Math.min(1, (dialogueParagraphCount + nonDialogueShortCount * 0.5) / totalParagraphs), 4)
      : 0

  return {
    totalParagraphs,
    totalChars,
    totalEstimatedLines,
    normalParagraphCount,
    warnParagraphCount,
    brickParagraphCount,
    maxParagraphLines,
    averageParagraphLines: totalParagraphs > 0 ? roundTo(totalEstimatedLines / totalParagraphs, 2) : 0,
    firstScreenTargetChars,
    firstScreenReached,
    firstScreenCharCount,
    firstScreenParagraphCount,
    firstScreenEstimatedLines,
    firstScreenBoundaryParagraphIndex,
    firstScreenWarnCount,
    firstScreenBrickCount,
    firstScreenVerdict: resolveFirstScreenVerdict(
      firstScreenBrickCount,
      firstScreenWarnCount,
      firstScreenParagraphCount,
      firstScreenEstimatedLines,
    ),
    dialogueParagraphCount,
    dialogueParagraphRatio,
    dialogueCharRatio,
    shortParagraphRatio,
    dialogueWhitespaceRatio,
    totalSplitSuggestions: splitSuggestions.length,
  }
}

/**
 * 手机 6 寸竖屏折行密度与首屏体检纯算术分析入口（<5ms，零 LLM，只读）。
 */
export function analyzeMobileReadingMetrics(
  content: string,
  options?: MobileReadingMetricsOptions,
): MobileReadingMetricsReport {
  const presetId: MobilePlatformPresetId = options?.preset ?? "fanqie"
  const basePreset = MOBILE_PLATFORM_PRESETS[presetId]
  const firstScreenTargetChars = Math.max(
    80,
    Math.floor(options?.firstScreenTargetChars ?? basePreset.firstScreenTargetChars),
  )
  const preset: MobilePlatformPreset =
    firstScreenTargetChars === basePreset.firstScreenTargetChars
      ? basePreset
      : { ...basePreset, firstScreenTargetChars }

  const rawParagraphs = splitParagraphTexts(content)
  const paragraphs: MobileParagraphMetric[] = []
  const splitSuggestions: MobileSplitSuggestionItem[] = []
  let cumulativeChars = 0
  let firstScreenBoundaryParagraphIndex: number | null = null

  for (let idx = 0; idx < rawParagraphs.length; idx += 1) {
    const text = rawParagraphs[idx]!
    const paragraphIndex = idx + 1
    const charCount = countVisibleChars(text)
    const visualWidth = roundTo(measureVisualWidth(text), 2)
    const estimatedLines = estimateWrappedLines(visualWidth, preset.charsPerLine)
    const heatLevel = classifyParagraphHeat(estimatedLines)
    const isDialogue = isDialogueParagraph(text)
    const isShortBreathing = estimatedLines <= SHORT_BREATHING_MAX_LINES

    const cumulativeCharsBefore = cumulativeChars
    cumulativeChars += charCount
    const cumulativeCharsAfter = cumulativeChars

    const inFirstScreen = cumulativeCharsBefore < firstScreenTargetChars
    const crossesFirstScreenBoundary =
      firstScreenBoundaryParagraphIndex === null &&
      cumulativeCharsBefore < firstScreenTargetChars &&
      cumulativeCharsAfter >= firstScreenTargetChars

    let firstScreenCutoffIndex: number | null = null
    if (crossesFirstScreenBoundary) {
      firstScreenBoundaryParagraphIndex = paragraphIndex
      firstScreenCutoffIndex = findFirstScreenCutoffIndex(
        text,
        firstScreenTargetChars - cumulativeCharsBefore,
      )
    }

    const paraSplits =
      heatLevel === "normal"
        ? []
        : suggestParagraphSplitPoints(text, {
            charsPerLine: preset.charsPerLine,
            targetMaxLines: options?.targetMaxLinesPerSplit,
          })

    if (heatLevel !== "normal") {
      for (const s of paraSplits) {
        splitSuggestions.push({
          ...s,
          paragraphIndex,
          estimatedLines,
          heatLevel,
        })
      }
    }

    paragraphs.push({
      paragraphIndex,
      text,
      charCount,
      visualWidth,
      estimatedLines,
      heatLevel,
      isDialogue,
      isShortBreathing,
      cumulativeCharsBefore,
      cumulativeCharsAfter,
      inFirstScreen,
      crossesFirstScreenBoundary,
      firstScreenCutoffIndex,
      splitSuggestions: paraSplits,
    })
  }

  const summary = computeSummary(
    paragraphs,
    splitSuggestions,
    firstScreenTargetChars,
    firstScreenBoundaryParagraphIndex,
  )

  return {
    preset,
    gatePolicy: GATE_POLICY,
    paragraphs,
    splitSuggestions,
    summary,
  }
}
