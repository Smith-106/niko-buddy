// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 编辑器本地内联审校辅助模块（100% 确定性规则，零 LLM 调用，零异步副作用）。
 * 识别两类作家级微信号：
 * 1. Show / Tell（中文抽象情绪告知词、英文过滤词）
 * 2. 角色口吻一致性（同段视角切换、古今语域冲突、引号混用、连续对白标签稀疏）
 */

import i18n from "@/i18n"

export type InlineHintKind = "show-tell" | "voice"

export interface InlineHintDiagnostic {
  id: string
  /** 1-based 行号 */
  line: number
  /** 0-based 起始字符偏移 */
  startOffset: number
  /** 0-based 结束字符偏移 */
  endOffset: number
  kind: InlineHintKind
  excerpt: string
  message: string
  suggestion: string
}

interface LineEntry {
  lineNumber: number
  startOffset: number
  text: string
}

const ZH_TELL_PATTERNS: RegExp[] = [
  /感到(?:非常|十分|格外|极其|异常|无比)?(?:愤怒|悲伤|难过|开心|高兴|痛苦|绝望|害怕|恐惧|紧张|焦虑|震惊|委屈|失望|感动|失落|孤单|心痛|欣慰)/g,
  /心里(?:十分|非常|格外|极其|异常|有些|有点|暗暗)?(?:悲伤|愤怒|难过|开心|痛苦|绝望|害怕|恐惧|紧张|失落|委屈|不是滋味|觉得)/g,
  /忍不住(?:觉得|感到|暗想|心想|生出)/g,
  /显得(?:格外|十分|非常|异常)[\u4e00-\u9fff]{1,4}/g,
  /内心(?:充满了|涌起一股|十分|非常)[\u4e00-\u9fff]{1,6}/g,
]

const EN_STRONG_FILTER_RE = /\b(?:felt\s+very(?:\s+[a-z]+)?|realized\s+that|seemed\s+to\s+be|appeared\s+to\s+be|felt\s+a\s+sense\s+of)\b/gi
const EN_SOFT_FILTER_RE = /\b(?:noticed\s+that|knew\s+that|decided\s+that|thought\s+that|wondered\s+if)\b/gi

const ZH_FIRST_PERSON_RE = /(?:^|[，。！？；\s　])我(?:想|觉得|看|听|走|站|坐|拿|推|笑|叹|转|低头|抬头|心想|暗想|忍不住|知道|明白)/
const ZH_THIRD_INNER_RE = /(?:^|[，。！？；\s　])[他她](?:心里|内心|心想|暗想|暗自|忍不住|觉得|感到|以为|意识到)/
const EN_FIRST_PERSON_RE = /(?:^|[.!?\s])I\s+(?:walked|looked|thought|felt|said|turned|saw|heard|knew)\b/
const EN_THIRD_INNER_RE = /(?:^|[.!?\s])(?:He|She)\s+(?:thought|felt|wondered|realized|knew|secretly)\b/

const CLASSICAL_REGISTER_RE = /(?:本座|在下|道友|施主|陛下|微臣|奴婢|老夫|尔等|少侠|公子|剑气|灵力|丹田|元婴|宗门|师尊|晚辈)/
const MODERN_REGISTER_RE = /(?:手机|电脑|微信|Wi-?Fi|咖啡|地铁|KPI|PPT|充电宝|互联网|外卖|点赞|空调|键盘|短视频|二维码|App|\bOK\b)/i
const ARCHAIC_SELF_RE = /(?:本座|在下|老夫|寡人|微臣|奴婢)/
const CASUAL_SELF_RE = /(?:俺|咱|哥们|老子)/

const DIALOGUE_START_RE = /^[　\s]*(?:“[^”]*”|「[^」]*」|"[^"]*")/
const DIALOGUE_ATTRIBUTION_RE = /(?:说|道|问|答|笑|叹|喊|叫|嘀咕|低声|冷冷|开口|摇头|点头|看向|转身|\b(?:said|asked|replied|whispered|muttered|called)\b)/i

function splitLinesWithOffsets(text: string): LineEntry[] {
  const entries: LineEntry[] = []
  let offset = 0
  let lineNumber = 1
  const rawLines = text.split("\n")
  for (const raw of rawLines) {
    const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    entries.push({ lineNumber, startOffset: offset, text: clean })
    offset += raw.length + 1
    lineNumber += 1
  }
  return entries
}

/** 用等长空格遮罩对白引号内部，保证正文人称偏移量与原文 1:1 对齐。 */
function maskQuotedSegments(lineText: string): string {
  return lineText.replace(/“[^”]*”|「[^」]*」|"[^"]*"/g, (segment) => " ".repeat(segment.length))
}

function pushDiagnostic(
  list: InlineHintDiagnostic[],
  seenIds: Set<string>,
  ruleTag: string,
  entry: Omit<InlineHintDiagnostic, "id">,
): void {
  const id = `${entry.kind}:${ruleTag}:${entry.line}:${entry.startOffset}:${entry.endOffset}`
  if (seenIds.has(id)) return
  seenIds.add(id)
  list.push({ id, ...entry })
}

function detectShowTellInLine(
  line: LineEntry,
  out: InlineHintDiagnostic[],
  seenIds: Set<string>,
): void {
  for (const pattern of ZH_TELL_PATTERNS) {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(line.text)) !== null) {
      const startOffset = line.startOffset + match.index
      const endOffset = startOffset + match[0].length
      pushDiagnostic(out, seenIds, "zh-tell", {
        line: line.lineNumber,
        startOffset,
        endOffset,
        kind: "show-tell",
        excerpt: match[0],
        message: i18n.t("components.editor.gutterHelpers.zhTellMessage", { excerpt: match[0] }),
        suggestion: i18n.t("components.editor.gutterHelpers.zhTellSuggestion"),
      })
    }
  }

  EN_STRONG_FILTER_RE.lastIndex = 0
  let enMatch: RegExpExecArray | null
  while ((enMatch = EN_STRONG_FILTER_RE.exec(line.text)) !== null) {
    const startOffset = line.startOffset + enMatch.index
    const endOffset = startOffset + enMatch[0].length
    pushDiagnostic(out, seenIds, "en-filter", {
      line: line.lineNumber,
      startOffset,
      endOffset,
      kind: "show-tell",
      excerpt: enMatch[0],
      message: i18n.t("components.editor.gutterHelpers.enFilterMessage", { excerpt: enMatch[0] }),
      suggestion: i18n.t("components.editor.gutterHelpers.enFilterSuggestion"),
    })
  }

  EN_SOFT_FILTER_RE.lastIndex = 0
  const softMatches = [...line.text.matchAll(EN_SOFT_FILTER_RE)]
  if (softMatches.length >= 2) {
    const second = softMatches[1]!
    const idx = second.index ?? 0
    pushDiagnostic(out, seenIds, "en-filter-cluster", {
      line: line.lineNumber,
      startOffset: line.startOffset + idx,
      endOffset: line.startOffset + idx + second[0].length,
      kind: "show-tell",
      excerpt: second[0],
      message: i18n.t("components.editor.gutterHelpers.enFilterClusterMessage", { excerpt: second[0] }),
      suggestion: i18n.t("components.editor.gutterHelpers.enFilterClusterSuggestion"),
    })
  }
}

function detectVoiceConsistencyInLine(
  line: LineEntry,
  out: InlineHintDiagnostic[],
  seenIds: Set<string>,
): void {
  const narrativeText = maskQuotedSegments(line.text)

  const zhFirst = ZH_FIRST_PERSON_RE.exec(narrativeText)
  const zhThird = ZH_THIRD_INNER_RE.exec(narrativeText)
  if (zhFirst && zhThird) {
    const startOffset = line.startOffset + zhThird.index
    const excerpt = zhThird[0].trim()
    pushDiagnostic(out, seenIds, "zh-pov-shift", {
      line: line.lineNumber,
      startOffset,
      endOffset: startOffset + zhThird[0].length,
      kind: "voice",
      excerpt,
      message: i18n.t("components.editor.gutterHelpers.zhPovShiftMessage"),
      suggestion: i18n.t("components.editor.gutterHelpers.zhPovShiftSuggestion"),
    })
  }

  const enFirst = EN_FIRST_PERSON_RE.exec(narrativeText)
  const enThird = EN_THIRD_INNER_RE.exec(narrativeText)
  if (enFirst && enThird) {
    const startOffset = line.startOffset + enThird.index
    const excerpt = enThird[0].trim()
    pushDiagnostic(out, seenIds, "en-pov-shift", {
      line: line.lineNumber,
      startOffset,
      endOffset: startOffset + enThird[0].length,
      kind: "voice",
      excerpt,
      message: i18n.t("components.editor.gutterHelpers.enPovShiftMessage"),
      suggestion: i18n.t("components.editor.gutterHelpers.enPovShiftSuggestion"),
    })
  }

  const classical = CLASSICAL_REGISTER_RE.exec(line.text)
  const modern = MODERN_REGISTER_RE.exec(line.text)
  if (classical && modern) {
    const startOffset = line.startOffset + modern.index
    pushDiagnostic(out, seenIds, "register-clash", {
      line: line.lineNumber,
      startOffset,
      endOffset: startOffset + modern[0].length,
      kind: "voice",
      excerpt: modern[0],
      message: i18n.t("components.editor.gutterHelpers.registerClashMessage", { classical: classical[0], modern: modern[0] }),
      suggestion: i18n.t("components.editor.gutterHelpers.registerClashSuggestion"),
    })
  }

  const archaicSelf = ARCHAIC_SELF_RE.exec(line.text)
  const casualSelf = CASUAL_SELF_RE.exec(line.text)
  if (archaicSelf && casualSelf) {
    const startOffset = line.startOffset + casualSelf.index
    pushDiagnostic(out, seenIds, "self-ref-clash", {
      line: line.lineNumber,
      startOffset,
      endOffset: startOffset + casualSelf[0].length,
      kind: "voice",
      excerpt: casualSelf[0],
      message: i18n.t("components.editor.gutterHelpers.selfRefClashMessage", { archaic: archaicSelf[0], casual: casualSelf[0] }),
      suggestion: i18n.t("components.editor.gutterHelpers.selfRefClashSuggestion"),
    })
  }
}

function detectDialogueConsistency(
  lines: LineEntry[],
  out: InlineHintDiagnostic[],
  seenIds: Set<string>,
): void {
  const curlyLines: LineEntry[] = []
  const cornerLines: LineEntry[] = []
  let bareDialogueStreak = 0

  for (const line of lines) {
    const trimmed = line.text.trim()
    if (!trimmed) {
      bareDialogueStreak = 0
      continue
    }

    if (/“[^”]+”/.test(line.text)) curlyLines.push(line)
    if (/「[^」]+」/.test(line.text)) cornerLines.push(line)

    const isDialogueOnlyLine = DIALOGUE_START_RE.test(trimmed)
    const outsideQuotes = maskQuotedSegments(trimmed).trim()
    const hasAttribution = outsideQuotes.length > 0 && DIALOGUE_ATTRIBUTION_RE.test(outsideQuotes)

    if (isDialogueOnlyLine && !hasAttribution && outsideQuotes.replace(/[，。！？、；：,.!?\s]/g, "").length === 0) {
      bareDialogueStreak += 1
      if (bareDialogueStreak >= 3) {
        const startOffset = line.startOffset + (line.text.length - line.text.trimStart().length)
        const excerpt = trimmed.slice(0, Math.min(24, trimmed.length))
        pushDiagnostic(out, seenIds, "sparse-dialogue", {
          line: line.lineNumber,
          startOffset,
          endOffset: startOffset + excerpt.length,
          kind: "voice",
          excerpt,
          message: i18n.t("components.editor.gutterHelpers.sparseDialogueMessage"),
          suggestion: i18n.t("components.editor.gutterHelpers.sparseDialogueSuggestion"),
        })
      }
    } else {
      bareDialogueStreak = 0
    }
  }

  if (curlyLines.length > 0 && cornerLines.length > 0) {
    const target = cornerLines.length <= curlyLines.length ? cornerLines[0]! : curlyLines[0]!
    const match = (cornerLines.length <= curlyLines.length ? /「[^」]+」/ : /“[^”]+”/).exec(target.text)
    if (match) {
      const startOffset = target.startOffset + match.index
      pushDiagnostic(out, seenIds, "mixed-quotes", {
        line: target.lineNumber,
        startOffset,
        endOffset: startOffset + match[0].length,
        kind: "voice",
        excerpt: match[0],
        message: i18n.t("components.editor.gutterHelpers.mixedQuotesMessage"),
        suggestion: i18n.t("components.editor.gutterHelpers.mixedQuotesSuggestion"),
      })
    }
  }
}

/**
 * 100% 本地确定性扫描正文，返回 Show/Tell 与角色口吻一致性内联提示。
 * 绝不发起任何网络/LLM 请求，绝不改写输入文本。
 */
export function analyzeInlineWritingHints(text: string): InlineHintDiagnostic[] {
  if (!text || !text.trim()) return []
  const lines = splitLinesWithOffsets(text)
  const diagnostics: InlineHintDiagnostic[] = []
  const seenIds = new Set<string>()

  for (const line of lines) {
    if (!line.text.trim() || /^\s*#/.test(line.text)) continue
    detectShowTellInLine(line, diagnostics, seenIds)
    detectVoiceConsistencyInLine(line, diagnostics, seenIds)
  }

  detectDialogueConsistency(lines, diagnostics, seenIds)

  return diagnostics.sort((a, b) => a.startOffset - b.startOffset || a.line - b.line)
}

/** 按 1-based 行号分组内联审校提示，供行边栏标点渲染。 */
export function groupDiagnosticsByLine(
  diagnostics: readonly InlineHintDiagnostic[],
): Map<number, InlineHintDiagnostic[]> {
  const map = new Map<number, InlineHintDiagnostic[]>()
  for (const item of diagnostics) {
    const bucket = map.get(item.line)
    if (bucket) bucket.push(item)
    else map.set(item.line, [item])
  }
  return map
}

/** 将一条审校提示格式化为 Draft-first 建议笔记正文。 */
export function formatHintAsDraftNote(diagnostic: InlineHintDiagnostic): string {
  const tag = diagnostic.kind === "show-tell" ? "Show/Tell" : i18n.t("components.editor.gutterHelpers.voiceTag")
  return `[L${diagnostic.line} · ${tag}] 「${diagnostic.excerpt}」— ${diagnostic.suggestion}`
}
