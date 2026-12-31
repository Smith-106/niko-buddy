// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * character-voice-audit.ts — 多角色声纹区分度与 OOC 漂移审计引擎（Issue #104-2，零 LLM 确定性引擎）。
 *   1. 对话抽取与说话人归属（中文弯引号/直角引号/西文双引号，前向 40 字与后向 25 字归属 + 别名映射）
 *   2. CharacterAura 禁忌词/口癖规则提取与 OOC 违规定位（1-based 行号与摘录）
 *   3. 10 章滑动窗口多角色 CJK 2-gram + 3-gram TF-IDF 余弦相似度矩阵与声纹同质化告警
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import { extractChapterNumber, flattenMdFiles } from "../chapter/chapter-utils"
import { loadEntityAliases } from "../canon/entity-alias-store"
import { BUILT_IN_CHARACTER_AURAS } from "../character/character-aura-builtin"
import { loadCharacterAuraStore } from "../character/character-aura-store"
import type { CharacterAura, CharacterAuraBinding } from "../character/character-aura-types"
import { loadCharacterStates, type CharacterState, type CharacterStateStore } from "../character/character-state"
import { sliceCharacterStateStoreAsOf } from "../character/character-state-slice"

export const DEFAULT_VOICE_SIMILARITY_THRESHOLD = 0.78
export const DEFAULT_VOICE_WINDOW_CHAPTERS = 10

const MAX_SIMILARITY_MATRIX_PAIRS = 30
const PREFIX_WINDOW_CHARS = 40
const SUFFIX_WINDOW_CHARS = 25
const MIN_ELIGIBLE_UTTERANCES = 2
const MIN_ELIGIBLE_HANZI = 20

export type QuoteStyle = "curly" | "corner" | "double_corner" | "straight"
export type AttributionSource = "prefix" | "suffix" | "alternating"
export type AuraVoiceRuleField = "boundaries" | "valueAntiPatterns" | "expressionDna" | "behaviorRules" | "styleDescription"
export type VoiceViolationSeverity = "warning" | "error"

export interface DialogueCharacterEntry { characterName: string; aliases?: readonly string[] }
export interface CharacterDialogueSample {
  characterName: string; matchedAlias: string; utterance: string
  lineNumber: number; attributionSource: AttributionSource; quoteStyle: QuoteStyle
  addresseeName?: string
}
export interface ExtractDialogueSamplesResult { samples: CharacterDialogueSample[]; unattributedCount: number }
export interface AuraForbiddenRule { term: string; sourceField: AuraVoiceRuleField; severity: VoiceViolationSeverity }
export interface ExtractedAuraVoiceRules { forbiddenRules: AuraForbiddenRule[]; catchphrases: string[] }
export interface CharacterCatchphraseHit { term: string; count: number; lineNumbers: number[] }
export interface CharacterForbiddenViolation {
  characterName: string; term: string; lineNumber: number
  excerpt: string; sourceField: AuraVoiceRuleField; severity: VoiceViolationSeverity
}
export interface CharacterVoiceStats {
  characterName: string; auraId?: string; auraName?: string
  utteranceCount: number; totalChars: number; avgUtteranceChars: number
  minUtteranceChars: number; maxUtteranceChars: number
  questionRatio: number; exclamationRatio: number
  catchphraseHits: CharacterCatchphraseHit[]
  forbiddenViolations: CharacterForbiddenViolation[]
}
export interface VoiceSimilarityPair {
  characterA: string; characterB: string; similarity: number; sharedTopNgrams: string[]
  utteranceCountA: number; utteranceCountB: number
  isHomogenized: boolean; alertType?: "voice_homogenization"
}
export interface VoiceHomogenizationSummary {
  windowChapters: number; analyzedChapterCount: number; eligibleCharacterCount: number
  similarityThreshold: number; similarityMatrix: VoiceSimilarityPair[]; homogenizedPairs: VoiceSimilarityPair[]
}
export interface VoiceAuditChapterInput { chapterNumber: number; text: string }
export interface AuditCharacterVoicesInput {
  chapterText: string; chapterNumber?: number; recentChapters?: readonly VoiceAuditChapterInput[]
  auras?: readonly CharacterAura[]; bindings?: readonly CharacterAuraBinding[]
  knownCharacters?: readonly string[]; entityAliases?: Readonly<Record<string, readonly string[]>>
  similarityThreshold?: number; windowChapters?: number
}
export interface AuditProjectCharacterVoicesOptions {
  chapterNumber?: number; chapterText?: string; similarityThreshold?: number; windowChapters?: number; asOfChapter?: number
}
export interface CharacterVoiceAuditReport {
  chapterNumber: number | null; passed: boolean; summary: string
  totalDialogues: number; attributedDialogues: number; unattributedCount: number
  characterStats: CharacterVoiceStats[]; forbiddenViolations: CharacterForbiddenViolation[]
  voiceHomogenization: VoiceHomogenizationSummary; warnings: string[]
}

interface QuoteSpan { utterance: string; startCol: number; endCol: number; quoteStyle: QuoteStyle }
interface AliasToken { pattern: string; characterName: string }
interface MentionHit { characterName: string; matchedAlias: string; index: number; endIndex: number; isAddressee: boolean }
interface CharacterCorpusBucket { utteranceCount: number; hanziCount: number; ngrams: Map<string, number> }
interface TfIdfVector { weights: Map<string, number>; norm: number; utteranceCount: number }

const QUOTE_OPENERS: Readonly<Record<string, { closer: string; style: QuoteStyle }>> = {
  "“": { closer: "”", style: "curly" },
  "「": { closer: "」", style: "corner" },
  "『": { closer: "』", style: "double_corner" },
  '"': { closer: '"', style: "straight" },
}
const ADDRESSEE_PREPOSITION_RE = /(?:对着|向着|朝着|冲着|望着|看着|盯着|瞧着|望向|看向|面向|对|向|朝|冲|跟|同|问|答|给|替|帮|指着|拉住|拦住)$/
const SPEECH_ATTRIBUTION_RE =
  /(?:说道|笑道|问道|答道|回道|喝道|叹道|喊道|吼道|叫道|骂道|冷笑道|轻笑道|嗤笑道|沉声道|低声道|轻声道|冷声道|厉声道|缓声道|柔声道|淡淡道|平静道|开口道|反问道|追问道|喃喃道|说|道|问|答|回|笑|哼|叹|喝|喊|吼|叫|骂|低声|沉声|轻声|冷声|厉声|淡淡|缓缓|平静|开口|接话|插嘴|补充|反问|追问|嘟囔|嘀咕|喃喃|低语|耳语|冷哼|轻笑|冷笑|嗤笑)/
const SENTENCE_BOUNDARY_RE = /[。！？!?]/
const DIALOGUE_PUNCTUATION_RE = /[，。！？…、：；,.!?]/
const SCENE_DIVIDER_RE = /^\s*(?:\*{3,}|-{3,}|={3,}|—{2,}|[·•]{3,}|(?:\*\s+){2,}\*)\s*$/
const HEADING_LINE_RE = /^\s*#{1,6}\s+\S/
const CLAUSE_SPLIT_RE = /[\r\n。！？；;]+/
const QUOTED_TOKEN_RE = /「([^「」\r\n]{1,20})」|『([^『』\r\n]{1,20})』|“([^“”\r\n]{1,20})”|‘([^‘’\r\n]{1,20})’|"([^"\r\n]{1,20})"|'([^'\r\n]{1,20})'/g
const PROHIBITION_CUE_RE =
  /(严禁使用|严禁|禁止使用|禁止|禁用|忌用|避用|切忌|切勿使用|切勿说|切勿用|切勿|绝不会说|绝不会用|绝不会使用|绝不会|绝不说|绝不使用|绝不用|从不说|从不使用|从不用|从不|避免说|避免使用|避免用|避免|不要说|不要用|不要使用|不得说|不得使用|不得用|不可说|不可用|禁说|少说|少用|不说|不用)/
const EXPLICIT_LEXICAL_PROHIBITION_CUE_RE =
  /(?:严禁使用|严禁|禁止使用|禁止|禁用|忌用|避用|切忌|切勿使用|切勿说|切勿用|绝不会说|绝不会用|绝不会使用|绝不说|绝不使用|绝不用|从不说|从不使用|从不用|避免说|避免使用|避免用|不要说|不要用|不要使用|不得说|不得使用|不得用|不可说|不可用|禁说|少说|少用|不说|不用)/
const STRONG_PROHIBITION_RE = /(?:严禁|禁止|禁用|绝不|不得|不可|禁说|从不)/
const CATCHPHRASE_CUE_RE = /(?:口癖|口头禅|常用词|常用语|常用|习惯用语|习惯说|习惯用|习惯|招牌台词|高频词|爱说|常说)(?:有|为|是|包括|使用)?[：:\s]*/
const PROHIBITION_SUBCLAUSE_SPLIT_RE =
  /[，,](?=\s*(?:严禁|禁止|禁用|忌用|避用|切忌|切勿|绝不|从不|避免|不要|不得|不可|禁说|少说|少用|不说|不用))/
const CATCHPHRASE_SUBCLAUSE_SPLIT_RE = /[，,](?=\s*(?:口癖|口头禅|常用|习惯|招牌台词|高频词|爱说|常说))/
const RETIRED_OR_DEAD_STATUS_RE =
  /^(?:已故|死亡|已死|身亡|阵亡|陨落|退场|已退场|永久退场|下线|离场)$|(?:已死亡|已身亡|已阵亡|已陨落|已退场|永久退场|正式退场)/
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g

/** 非具体词条的元描述词，避免把"禁说脏话/现代网络词"误当成字面禁用词 */
const META_RULE_NOUNS = new Set<string>(
  "脏话 粗口 网络词 网络用语 现代词 现代网络词 现代用语 口癖 口头禅 套话 废话 语气词 感叹词 方言 敬语 自称 俚语 流行语 流行词 术语 成语 文言 白话 词汇 词语 短语 台词 用词 一切 任何".split(" "),
)

const roundTo = (value: number, digits: number): number => Math.round(value * Math.pow(10, digits)) / Math.pow(10, digits)
const normalizeThreshold = (v?: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : DEFAULT_VOICE_SIMILARITY_THRESHOLD
const normalizeWindowChapters = (v?: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(1, Math.min(50, Math.floor(v))) : DEFAULT_VOICE_WINDOW_CHAPTERS
const normalizePositiveInt = (v?: number): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined

function findFrontmatterLineCount(lines: readonly string[]): number {
  if (lines.length < 3 || lines[0].replace(/^\uFEFF/, "").trim() !== "---") return 0
  let hasYamlKey = false
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (trimmed === "---") return hasYamlKey ? i + 1 : 0
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue
    if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
      hasYamlKey = true
    } else if (!hasYamlKey) {
      return 0
    }
  }
  return 0
}

function buildAliasTokens(characters: readonly DialogueCharacterEntry[]): AliasToken[] {
  const seen = new Set<string>()
  const tokens: AliasToken[] = []
  for (const entry of characters) {
    const canonical = entry.characterName.trim()
    if (!canonical) continue
    for (const raw of [canonical, ...(entry.aliases ?? [])]) {
      const pattern = raw.trim()
      const key = `${pattern}\0${canonical}`
      if (!pattern || seen.has(key)) continue
      seen.add(key)
      tokens.push({ pattern, characterName: canonical })
    }
  }
  return tokens.sort((a, b) => b.pattern.length - a.pattern.length || a.pattern.localeCompare(b.pattern, "zh-Hans-CN"))
}

const SHORT_DIALOGUE_PREFIX_SPEECH_RE =
  /(?:说道|笑道|问道|答道|回道|喝道|叹道|喊道|吼道|叫道|骂道|冷笑道|轻笑道|嗤笑道|沉声道|低声道|轻声道|冷声道|厉声道|缓声道|柔声道|淡淡道|平静道|开口道|反问道|追问道|喃喃道|低喝|冷喝|轻喝|大喝|低声|沉声|轻声|冷声|厉声|开口|接话|插嘴|补充|反问|追问|嘟囔|嘀咕|喃喃|低语|耳语|说|道|问|答|回|喝|喊|吼|叫|骂)[，,：:\s]*$/
const SHORT_DIALOGUE_SUFFIX_SPEECH_RE =
  /(?:说道|笑道|问道|答道|回道|喝道|叹道|喊道|吼道|叫道|骂道|沉声道|低声道|轻声道|冷声道|厉声道|淡淡道|平静道|开口道|反问道|追问道|喃喃道|低喝|冷喝|轻喝|大喝|低语|耳语|喃喃|说|道|问|答|回|喝|喊|吼|叫|骂)/
const EMPHASIS_SUFFIX_GUARD_RE = /^(?:二字|两字|三字|一词|字样|之名|之称|与|和|的)/

function isInlineEmphasisQuote(line: string, startCol: number, endCol: number, utterance: string): boolean {
  const compact = utterance.replace(/\s+/g, "")
  if (compact.length > 3 || DIALOGUE_PUNCTUATION_RE.test(compact)) return false
  const before = line.slice(0, startCol).trim()
  const after = line.slice(endCol).trim()
  // 独占一行的无标点短对白（如「好」「走」「有诈」）保留为真实台词
  if (before.length === 0 && after.length === 0) return false
  // 引号前有冒号或紧邻说话归属动词时保留为真实短对白
  if (/[:：]$/.test(before) || SHORT_DIALOGUE_PREFIX_SPEECH_RE.test(before)) return false
  // 引号后若紧跟「二字/一词/与/和」等强调标记，属于叙述中强调引号
  if (EMPHASIS_SUFFIX_GUARD_RE.test(after)) return true
  // 引号后紧跟明确说话归属后缀时保留为真实短对白
  const suffixHead = after.replace(/^[，,、—…]+/, "").slice(0, 12)
  if (suffixHead.length > 0 && SHORT_DIALOGUE_SUFFIX_SPEECH_RE.test(suffixHead)) return false
  return true
}

function findMatchingQuoteClose(line: string, openIdx: number, openChar: string, closer: string): number {
  if (openChar === closer) {
    return line.indexOf(closer, openIdx + 1)
  }
  let depth = 1
  for (let j = openIdx + 1; j < line.length; j += 1) {
    const ch = line[j]
    if (ch === openChar) depth += 1
    else if (ch === closer) {
      depth -= 1
      if (depth === 0) return j
    }
  }
  return -1
}

function scanLineQuoteSpans(line: string): QuoteSpan[] {
  const spans: QuoteSpan[] = []
  let i = 0
  while (i < line.length) {
    const openChar = line[i]
    const opener = QUOTE_OPENERS[openChar]
    const closeIdx = opener ? findMatchingQuoteClose(line, i, openChar, opener.closer) : -1
    if (!opener || closeIdx === -1) {
      i += 1
      continue
    }
    const utterance = line.slice(i + 1, closeIdx).trim()
    if (utterance.length > 0 && !isInlineEmphasisQuote(line, i, closeIdx + 1, utterance)) {
      spans.push({ utterance, startCol: i, endCol: closeIdx + 1, quoteStyle: opener.style })
    }
    i = closeIdx + 1
  }
  return spans
}

function hasOverlap(occupied: Uint8Array, start: number, end: number): boolean {
  for (let idx = start; idx < end; idx += 1) {
    if (occupied[idx] === 1) return true
  }
  return false
}

function findCharacterMentions(windowText: string, tokens: readonly AliasToken[]): MentionHit[] {
  if (!windowText || tokens.length === 0) return []
  const occupied = new Uint8Array(windowText.length)
  const hits: MentionHit[] = []
  for (const token of tokens) {
    let pos = windowText.indexOf(token.pattern)
    while (pos !== -1) {
      const end = pos + token.pattern.length
      if (!hasOverlap(occupied, pos, end)) {
        occupied.fill(1, pos, end)
        const before = windowText.slice(Math.max(0, pos - 4), pos).trimEnd()
        hits.push({ characterName: token.characterName, matchedAlias: token.pattern, index: pos, endIndex: end, isAddressee: ADDRESSEE_PREPOSITION_RE.test(before) })
      }
      pos = windowText.indexOf(token.pattern, pos + 1)
    }
  }
  return hits.sort((a, b) => a.index - b.index)
}

function selectPrefixSpeaker(prefixRaw: string, tokens: readonly AliasToken[]): MentionHit | null {
  if (!prefixRaw.trim()) return null
  const recent = prefixRaw.slice(-PREFIX_WINDOW_CHARS)
  const segments = recent.split(SENTENCE_BOUNDARY_RE)
  const lastSegment = segments[segments.length - 1] ?? recent
  const hits = findCharacterMentions(lastSegment, tokens)
  const resolvedHits = hits.length > 0 ? hits : findCharacterMentions(recent, tokens)
  if (resolvedHits.length === 0) return null
  const nonAddressees = resolvedHits.filter((hit) => !hit.isAddressee)
  return nonAddressees.length > 0 ? nonAddressees[nonAddressees.length - 1] : resolvedHits[resolvedHits.length - 1]
}

function selectSuffixSpeaker(suffixRaw: string, tokens: readonly AliasToken[]): MentionHit | null {
  const trimmedLead = suffixRaw.replace(/^[\s，,、—…]+/, "")
  if (!trimmedLead) return null
  const firstSentence = trimmedLead.slice(0, SUFFIX_WINDOW_CHARS).split(SENTENCE_BOUNDARY_RE)[0] ?? ""
  const hits = findCharacterMentions(firstSentence, tokens)
  if (hits.length === 0) return null
  for (const hit of hits) {
    if (!hit.isAddressee && SPEECH_ATTRIBUTION_RE.test(firstSentence.slice(hit.endIndex, hit.endIndex + 12))) return hit
  }
  return hits.find((hit) => !hit.isAddressee) ?? hits[0]
}

function findPrecedingActionLine(lines: readonly string[], lineIdx: number, startLineIdx: number): string | null {
  let blankCount = 0
  for (let i = lineIdx - 1; i >= startLineIdx; i -= 1) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) {
      blankCount += 1
      if (blankCount >= 2) return null
      continue
    }
    if (SCENE_DIVIDER_RE.test(trimmed) || HEADING_LINE_RE.test(trimmed)) return null
    return scanLineQuoteSpans(trimmed).length === 0 ? lines[i]!.trimEnd() : null
  }
  return null
}

function resolveLinePrefixWindow(line: string, span: QuoteSpan, prevEnd: number, precedingActionLine: string | null): string {
  const sameLineBefore = line.slice(prevEnd, span.startCol)
  if (sameLineBefore.trim().length > 0) return sameLineBefore
  if (prevEnd === 0 && precedingActionLine) return precedingActionLine
  return ""
}

function selectAddresseeFromWindows(
  prefixRaw: string,
  suffixRaw: string,
  speakerName: string,
  tokens: readonly AliasToken[],
): string | undefined {
  const prefixHits = findCharacterMentions(prefixRaw.slice(-PREFIX_WINDOW_CHARS), tokens)
    .filter((hit) => hit.isAddressee && hit.characterName !== speakerName)
  if (prefixHits.length > 0) return prefixHits[prefixHits.length - 1]!.characterName
  const suffixHead = suffixRaw.replace(/^[\s，,、—…]+/, "").slice(0, SUFFIX_WINDOW_CHARS).split(SENTENCE_BOUNDARY_RE)[0] ?? ""
  return findCharacterMentions(suffixHead, tokens).find((hit) => hit.isAddressee && hit.characterName !== speakerName)?.characterName
}

function attributeQuoteSpan(
  span: QuoteSpan,
  lineNumber: number,
  prefixWindow: string,
  suffixWindow: string,
  tokens: readonly AliasToken[],
): CharacterDialogueSample | null {
  const prefixHit = selectPrefixSpeaker(prefixWindow, tokens)
  const hit = prefixHit ?? selectSuffixSpeaker(suffixWindow, tokens)
  if (!hit) return null
  const addresseeName = selectAddresseeFromWindows(prefixWindow, suffixWindow, hit.characterName, tokens)
  return {
    characterName: hit.characterName, matchedAlias: hit.matchedAlias, utterance: span.utterance,
    lineNumber, attributionSource: prefixHit ? "prefix" : "suffix", quoteStyle: span.quoteStyle,
    ...(addresseeName ? { addresseeName } : {}),
  }
}

interface DialogueExchangeTracker {
  speakers: string[]
  lastSpeaker: string | null
  aliasBySpeaker: Map<string, string>
  blankRun: number
  nonDialogueRun: number
}

function resetDialogueExchange(tracker: DialogueExchangeTracker): void {
  tracker.speakers = []
  tracker.lastSpeaker = null
  tracker.aliasBySpeaker.clear()
  tracker.nonDialogueRun = 0
}

function recordExchangeSpeaker(tracker: DialogueExchangeTracker, characterName: string, matchedAlias: string): void {
  if (!tracker.speakers.includes(characterName)) tracker.speakers.push(characterName)
  tracker.lastSpeaker = characterName
  if (!tracker.aliasBySpeaker.has(characterName)) tracker.aliasBySpeaker.set(characterName, matchedAlias)
}

function tryAttributeAlternatingTurn(
  line: string,
  spans: readonly QuoteSpan[],
  lineNumber: number,
  tracker: DialogueExchangeTracker,
): CharacterDialogueSample | null {
  if (spans.length !== 1 || tracker.speakers.length !== 2 || !tracker.lastSpeaker) return null
  const span = spans[0]!
  if (line.slice(0, span.startCol).trim().length > 0 || line.slice(span.endCol).trim().length > 0) return null
  const nextSpeaker = tracker.speakers[0] === tracker.lastSpeaker ? tracker.speakers[1]! : tracker.speakers[0]!
  return {
    characterName: nextSpeaker,
    matchedAlias: tracker.aliasBySpeaker.get(nextSpeaker) ?? nextSpeaker,
    utterance: span.utterance,
    lineNumber,
    attributionSource: "alternating",
    quoteStyle: span.quoteStyle,
    addresseeName: tracker.lastSpeaker,
  }
}

/** 抽取单章全部中文/西文引号对话，并基于前向 40 字/后向 25 字窗口、前一行动作行、两人交替轮次与别名归属说话人。 */
export function extractChapterDialogueSamples(
  chapterText: string,
  characters: readonly DialogueCharacterEntry[],
): ExtractDialogueSamplesResult {
  if (!chapterText || !chapterText.trim()) return { samples: [], unattributedCount: 0 }
  const lines = chapterText.split(/\r?\n/)
  const startLineIdx = findFrontmatterLineCount(lines)
  const tokens = buildAliasTokens(characters)
  const samples: CharacterDialogueSample[] = []
  let unattributedCount = 0
  const exchange: DialogueExchangeTracker = { speakers: [], lastSpeaker: null, aliasBySpeaker: new Map(), blankRun: 0, nonDialogueRun: 0 }

  for (let lineIdx = startLineIdx; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!
    const trimmed = line.trim()
    if (!trimmed) {
      exchange.blankRun += 1
      if (exchange.blankRun >= 2) resetDialogueExchange(exchange)
      continue
    }
    exchange.blankRun = 0
    if (SCENE_DIVIDER_RE.test(trimmed) || HEADING_LINE_RE.test(trimmed)) {
      resetDialogueExchange(exchange)
      continue
    }
    const spans = scanLineQuoteSpans(line)
    if (spans.length === 0) {
      exchange.nonDialogueRun += 1
      if (exchange.nonDialogueRun >= 2) resetDialogueExchange(exchange)
      continue
    }
    exchange.nonDialogueRun = 0
    const precedingActionLine = findPrecedingActionLine(lines, lineIdx, startLineIdx)
    for (let s = 0; s < spans.length; s += 1) {
      const span = spans[s]!
      const prevEnd = s > 0 ? spans[s - 1]!.endCol : 0
      const nextStart = s + 1 < spans.length ? spans[s + 1]!.startCol : line.length
      const sample =
        attributeQuoteSpan(span, lineIdx + 1, resolveLinePrefixWindow(line, span, prevEnd, precedingActionLine), line.slice(span.endCol, nextStart), tokens)
        ?? tryAttributeAlternatingTurn(line, spans, lineIdx + 1, exchange)
      if (sample) {
        samples.push(sample)
        recordExchangeSpeaker(exchange, sample.characterName, sample.matchedAlias)
      } else {
        unattributedCount += 1
      }
    }
  }
  return { samples, unattributedCount }
}

function extractQuotedTokens(text: string): string[] {
  const results: string[] = []
  QUOTED_TOKEN_RE.lastIndex = 0
  let match = QUOTED_TOKEN_RE.exec(text)
  while (match !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? "").trim()
    if (raw.length >= 1 && raw.length <= 16) results.push(raw)
    match = QUOTED_TOKEN_RE.exec(text)
  }
  return results
}

function cleanRuleToken(raw: string): string {
  return raw.trim().replace(/^[-•*·\s「『“‘"'(（【\[]+/, "").replace(/[」』”’"')）】\]等之类\s]+$/, "").trim()
}

function isUsableRuleToken(token: string, fromQuotes: boolean): boolean {
  if (!token || META_RULE_NOUNS.has(token)) return false
  if (fromQuotes) return token.length >= 1 && token.length <= 16
  return token.length >= 2 && token.length <= 10 && !/[，,。！？；;：:\s]/.test(token) && !/(?:写成|忽视|掩盖|替代|简化|当成|等同|变成)/.test(token)
}

function parseDelimitedRuleTokens(segment: string): string[] {
  const cleaned = segment
    .replace(/^(?:(?:使用|用词|口癖|口头禅|词汇|短语|词语|台词|说|用|出现|任何|一切)\s*)*(?:[：:]|\s+|[是为](?=[：:\s]))*\s*/, "")
    .trim()
  if (!cleaned) return []
  const tokens: string[] = []
  for (const part of cleaned.split(/[、，,/|]+/)) {
    const token = cleanRuleToken(part)
    if (isUsableRuleToken(token, false)) tokens.push(token)
  }
  return tokens
}

function addForbiddenRule(map: Map<string, AuraForbiddenRule>, term: string, sourceField: AuraVoiceRuleField, severity: VoiceViolationSeverity): void {
  const key = term.toLowerCase()
  const existing = map.get(key)
  if (!existing || (existing.severity === "warning" && severity === "error")) {
    map.set(key, { term: existing?.term ?? term, sourceField, severity })
  }
}

function sliceProhibitionScopeTail(rawTail: string): string {
  const parts = rawTail.split(/[，,]/)
  if (parts.length <= 1) return rawTail
  const kept: string[] = [parts[0]!]
  const firstHasQuotes = extractQuotedTokens(parts[0]!).length > 0
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i]!.trim()
    if (!seg) break
    const startsWithQuote = /^[「『“‘"']/.test(seg)
    if (firstHasQuotes && !startsWithQuote) break
    if (!firstHasQuotes && (seg.length > 8 || /[地说时但却并而仍会要应须需]/.test(seg))) break
    kept.push(parts[i]!)
  }
  return kept.join("，")
}

function collectClauseForbiddenRules(trimmed: string, sourceField: AuraVoiceRuleField, isStrictField: boolean, targetMap: Map<string, AuraForbiddenRule>): void {
  const cueMatch = PROHIBITION_CUE_RE.exec(trimmed)
  if (!cueMatch) return
  const tail = sliceProhibitionScopeTail(trimmed.slice(cueMatch.index + cueMatch[0].length))
  const severity: VoiceViolationSeverity = isStrictField || STRONG_PROHIBITION_RE.test(cueMatch[0]) ? "error" : "warning"
  const quoted = extractQuotedTokens(tail).filter((t) => isUsableRuleToken(t, true))
  if (quoted.length > 0) {
    for (const token of quoted) addForbiddenRule(targetMap, token, sourceField, severity)
    return
  }
  if (!EXPLICIT_LEXICAL_PROHIBITION_CUE_RE.test(cueMatch[0]) && !/^\s*[：:]/.test(tail)) return
  for (const token of parseDelimitedRuleTokens(tail)) addForbiddenRule(targetMap, token, sourceField, severity)
}

function collectFieldForbiddenRules(fieldText: string | undefined, sourceField: AuraVoiceRuleField, targetMap: Map<string, AuraForbiddenRule>): void {
  if (!fieldText || !fieldText.trim()) return
  const isStrictField = sourceField === "boundaries" || sourceField === "valueAntiPatterns"
  for (const majorClause of fieldText.split(CLAUSE_SPLIT_RE)) {
    for (const rawSub of majorClause.split(PROHIBITION_SUBCLAUSE_SPLIT_RE)) {
      const trimmed = rawSub.trim()
      if (trimmed) collectClauseForbiddenRules(trimmed, sourceField, isStrictField, targetMap)
    }
  }
}

function collectFieldCatchphrases(fieldText: string | undefined, forbiddenKeys: ReadonlySet<string>, target: Set<string>): void {
  if (!fieldText || !fieldText.trim()) return
  for (const majorClause of fieldText.split(CLAUSE_SPLIT_RE)) {
    for (const rawSub of majorClause.split(CATCHPHRASE_SUBCLAUSE_SPLIT_RE)) {
      const trimmed = rawSub.trim()
      if (!trimmed || PROHIBITION_CUE_RE.test(trimmed)) continue
      for (const token of extractQuotedTokens(trimmed)) {
        if (isUsableRuleToken(token, true) && !forbiddenKeys.has(token.toLowerCase())) target.add(token)
      }
      const cueMatch = CATCHPHRASE_CUE_RE.exec(trimmed)
      if (!cueMatch) continue
      const tail = trimmed.slice(cueMatch.index + cueMatch[0].length)
      if (extractQuotedTokens(tail).length > 0) continue
      for (const token of parseDelimitedRuleTokens(tail)) {
        if (!forbiddenKeys.has(token.toLowerCase())) target.add(token)
      }
    }
  }
}

/** 从绑定的 CharacterAura 文本字段中确定性提取禁忌词与招牌口癖。 */
export function extractAuraVoiceRules(aura: CharacterAura): ExtractedAuraVoiceRules {
  const forbiddenMap = new Map<string, AuraForbiddenRule>()
  collectFieldForbiddenRules(aura.boundaries, "boundaries", forbiddenMap)
  collectFieldForbiddenRules(aura.valueAntiPatterns, "valueAntiPatterns", forbiddenMap)
  collectFieldForbiddenRules(aura.behaviorRules, "behaviorRules", forbiddenMap)
  collectFieldForbiddenRules(aura.expressionDna, "expressionDna", forbiddenMap)
  collectFieldForbiddenRules(aura.styleDescription, "styleDescription", forbiddenMap)

  const forbiddenKeys = new Set<string>(forbiddenMap.keys())
  const catchphrases = new Set<string>()
  collectFieldCatchphrases(aura.expressionDna, forbiddenKeys, catchphrases)
  collectFieldCatchphrases(aura.styleDescription, forbiddenKeys, catchphrases)
  return { forbiddenRules: [...forbiddenMap.values()], catchphrases: [...catchphrases] }
}

function buildViolationExcerpt(utterance: string, matchIndex: number, matchLen: number): string {
  const compact = utterance.replace(/\s+/g, " ").trim()
  if (compact.length <= 80) return compact
  const start = Math.max(0, matchIndex - 24)
  const end = Math.min(compact.length, matchIndex + matchLen + 40)
  return `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`
}

function scanUtteranceRules(
  characterName: string,
  sample: CharacterDialogueSample,
  rules: ExtractedAuraVoiceRules,
  catchphraseLines: Map<string, number[]>,
  forbiddenViolations: CharacterForbiddenViolation[],
): void {
  const lower = sample.utterance.toLowerCase()
  for (const phrase of rules.catchphrases) {
    if (!lower.includes(phrase.toLowerCase())) continue
    const list = catchphraseLines.get(phrase) ?? []
    list.push(sample.lineNumber)
    catchphraseLines.set(phrase, list)
  }
  for (const rule of rules.forbiddenRules) {
    const idx = lower.indexOf(rule.term.toLowerCase())
    if (idx === -1) continue
    forbiddenViolations.push({
      characterName, term: rule.term, lineNumber: sample.lineNumber,
      excerpt: buildViolationExcerpt(sample.utterance, idx, rule.term.length),
      sourceField: rule.sourceField, severity: rule.severity,
    })
  }
}

function computeSingleCharacterStats(
  characterName: string,
  samples: readonly CharacterDialogueSample[],
  aura: CharacterAura | undefined,
): CharacterVoiceStats {
  const rules = aura ? extractAuraVoiceRules(aura) : { forbiddenRules: [], catchphrases: [] }
  let totalChars = 0
  let minChars = Number.POSITIVE_INFINITY
  let maxChars = 0
  let questionCount = 0
  let exclamationCount = 0
  const catchphraseLines = new Map<string, number[]>()
  const forbiddenViolations: CharacterForbiddenViolation[] = []

  for (const sample of samples) {
    const visibleLen = sample.utterance.replace(/\s+/g, "").length
    totalChars += visibleLen
    minChars = Math.min(minChars, visibleLen)
    maxChars = Math.max(maxChars, visibleLen)
    if (/[？?]/.test(sample.utterance)) questionCount += 1
    if (/[！!]/.test(sample.utterance)) exclamationCount += 1
    scanUtteranceRules(characterName, sample, rules, catchphraseLines, forbiddenViolations)
  }

  const count = samples.length
  const catchphraseHits = [...catchphraseLines.entries()]
    .map(([term, lineNumbers]) => ({ term, count: lineNumbers.length, lineNumbers }))
    .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term, "zh-Hans-CN"))

  return {
    characterName, auraId: aura?.id, auraName: aura?.name, utteranceCount: count, totalChars,
    avgUtteranceChars: count > 0 ? roundTo(totalChars / count, 2) : 0,
    minUtteranceChars: count > 0 ? minChars : 0,
    maxUtteranceChars: maxChars,
    questionRatio: count > 0 ? roundTo(questionCount / count, 3) : 0,
    exclamationRatio: count > 0 ? roundTo(exclamationCount / count, 3) : 0,
    catchphraseHits, forbiddenViolations,
  }
}

function accumulateCjkNgrams(utterance: string, bucket: CharacterCorpusBucket): void {
  bucket.hanziCount += utterance.match(CJK_CHAR_RE)?.length ?? 0
  bucket.utteranceCount += 1
  for (const run of utterance.match(CJK_RUN_RE) ?? []) {
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const bi = run.slice(i, i + 2)
      bucket.ngrams.set(bi, (bucket.ngrams.get(bi) ?? 0) + 1)
    }
    for (let i = 0; i + 3 <= run.length; i += 1) {
      const tri = run.slice(i, i + 3)
      bucket.ngrams.set(tri, (bucket.ngrams.get(tri) ?? 0) + 1)
    }
  }
}

function buildTfIdfVectors(buckets: ReadonlyMap<string, CharacterCorpusBucket>): Map<string, TfIdfVector> {
  const eligible = [...buckets.entries()].filter(
    ([, b]) => (b.utteranceCount >= MIN_ELIGIBLE_UTTERANCES || b.hanziCount >= MIN_ELIGIBLE_HANZI) && b.ngrams.size > 0,
  )
  const df = new Map<string, number>()
  for (const [, bucket] of eligible) {
    for (const term of bucket.ngrams.keys()) df.set(term, (df.get(term) ?? 0) + 1)
  }
  const vectors = new Map<string, TfIdfVector>()
  for (const [name, bucket] of eligible) {
    const weights = new Map<string, number>()
    let sumSq = 0
    for (const [term, count] of bucket.ngrams) {
      // 平滑 IDF：确保 2 角色语料下共享词项仍具正权重，避免 log(2/2)=0 漏报同质化
      const weight = count * (1 + Math.log((eligible.length + 1) / ((df.get(term) ?? 1) + 1)))
      weights.set(term, weight)
      sumSq += weight * weight
    }
    if (sumSq > 0) vectors.set(name, { weights, norm: Math.sqrt(sumSq), utteranceCount: bucket.utteranceCount })
  }
  return vectors
}

function computeCosineSimilarity(vecA: TfIdfVector, vecB: TfIdfVector): { similarity: number; sharedTopNgrams: string[] } {
  const [smaller, larger] = vecA.weights.size <= vecB.weights.size ? [vecA, vecB] : [vecB, vecA]
  let dot = 0
  const shared: Array<{ term: string; score: number }> = []
  for (const [term, wSmall] of smaller.weights) {
    const wLarge = larger.weights.get(term)
    if (wLarge === undefined) continue
    dot += wSmall * wLarge
    shared.push({ term, score: wSmall * wLarge })
  }
  const rawSim = vecA.norm > 0 && vecB.norm > 0 ? dot / (vecA.norm * vecB.norm) : 0
  shared.sort((a, b) => b.score - a.score || a.term.localeCompare(b.term, "zh-Hans-CN"))
  return { similarity: roundTo(Math.max(0, Math.min(1, rawSim)), 4), sharedTopNgrams: shared.slice(0, 5).map((item) => item.term) }
}

function collectWindowChapters(
  targetChapterText: string,
  targetChapterNumber: number | undefined,
  recentChapters: readonly VoiceAuditChapterInput[] | undefined,
  windowChapters: number,
): VoiceAuditChapterInput[] {
  const byNumber = new Map<number, VoiceAuditChapterInput>()
  let maxSeen = 0
  for (const ch of recentChapters ?? []) {
    const num = normalizePositiveInt(ch.chapterNumber)
    if (!num) continue
    maxSeen = Math.max(maxSeen, num)
    byNumber.set(num, { chapterNumber: num, text: typeof ch.text === "string" ? ch.text : "" })
  }
  const effectiveNum = normalizePositiveInt(targetChapterNumber) ?? maxSeen + 1
  if (targetChapterText.trim().length > 0) byNumber.set(effectiveNum, { chapterNumber: effectiveNum, text: targetChapterText })
  return [...byNumber.values()].sort((a, b) => a.chapterNumber - b.chapterNumber).slice(-windowChapters)
}

function analyzeVoiceHomogenization(
  windowChaptersList: readonly VoiceAuditChapterInput[],
  characters: readonly DialogueCharacterEntry[],
  windowLimit: number,
  similarityThreshold: number,
): VoiceHomogenizationSummary {
  const buckets = new Map<string, CharacterCorpusBucket>()
  for (const chapter of windowChaptersList) {
    for (const sample of extractChapterDialogueSamples(chapter.text, characters).samples) {
      let bucket = buckets.get(sample.characterName)
      if (!bucket) {
        bucket = { utteranceCount: 0, hanziCount: 0, ngrams: new Map<string, number>() }
        buckets.set(sample.characterName, bucket)
      }
      accumulateCjkNgrams(sample.utterance, bucket)
    }
  }

  const vectors = buildTfIdfVectors(buckets)
  const names = [...vectors.keys()].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"))
  const allPairs: VoiceSimilarityPair[] = []
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const vecA = vectors.get(names[i])!
      const vecB = vectors.get(names[j])!
      const { similarity, sharedTopNgrams } = computeCosineSimilarity(vecA, vecB)
      const isHomogenized = similarity > similarityThreshold
      allPairs.push({
        characterA: names[i], characterB: names[j], similarity, sharedTopNgrams,
        utteranceCountA: vecA.utteranceCount, utteranceCountB: vecB.utteranceCount, isHomogenized,
        ...(isHomogenized ? { alertType: "voice_homogenization" as const } : {}),
      })
    }
  }
  allPairs.sort((a, b) => b.similarity - a.similarity || a.characterA.localeCompare(b.characterA, "zh-Hans-CN") || a.characterB.localeCompare(b.characterB, "zh-Hans-CN"))
  return {
    windowChapters: windowLimit, analyzedChapterCount: windowChaptersList.length,
    eligibleCharacterCount: names.length, similarityThreshold,
    similarityMatrix: allPairs.slice(0, MAX_SIMILARITY_MATRIX_PAIRS),
    homogenizedPairs: allPairs.filter((pair) => pair.isHomogenized),
  }
}

function registerCanonicalAliases(
  byName: Map<string, Set<string>>,
  aliasToCanonical: Map<string, string>,
  rawCanonical: string,
  aliases: readonly string[] | undefined,
): void {
  const canonical = rawCanonical.trim()
  if (!canonical) return
  let aliasSet = byName.get(canonical)
  if (!aliasSet) {
    aliasSet = new Set<string>()
    byName.set(canonical, aliasSet)
  }
  for (const rawAlias of aliases ?? []) {
    const trimmed = rawAlias.trim()
    if (!trimmed || trimmed === canonical) continue
    aliasSet.add(trimmed)
    if (!aliasToCanonical.has(trimmed)) aliasToCanonical.set(trimmed, canonical)
  }
}

function buildCharacterDirectory(
  bindings: readonly CharacterAuraBinding[],
  knownCharacters: readonly string[],
  entityAliases?: Readonly<Record<string, readonly string[]>>,
): DialogueCharacterEntry[] {
  const byName = new Map<string, Set<string>>()
  const aliasToCanonical = new Map<string, string>()

  for (const [rawCanonical, aliases] of Object.entries(entityAliases ?? {})) {
    registerCanonicalAliases(byName, aliasToCanonical, rawCanonical, aliases)
  }
  for (const binding of bindings) {
    registerCanonicalAliases(byName, aliasToCanonical, binding.characterName, binding.aliases)
  }
  for (const name of knownCharacters) {
    const trimmed = name.trim()
    if (!trimmed) continue
    const canonical = byName.has(trimmed) ? trimmed : (aliasToCanonical.get(trimmed) ?? trimmed)
    registerCanonicalAliases(byName, aliasToCanonical, canonical, canonical !== trimmed ? [trimmed] : undefined)
  }
  return [...byName.entries()].map(([characterName, aliasSet]) => ({ characterName, aliases: [...aliasSet] }))
}

function buildAuraByCharacterMap(bindings: readonly CharacterAuraBinding[], auras: readonly CharacterAura[]): Map<string, CharacterAura> {
  const auraById = new Map<string, CharacterAura>()
  for (const builtIn of BUILT_IN_CHARACTER_AURAS) auraById.set(builtIn.id, builtIn)
  for (const aura of auras) auraById.set(aura.id, aura)
  const byCharacter = new Map<string, CharacterAura>()
  for (const binding of bindings) {
    const canonical = binding.characterName.trim()
    const aura = auraById.get(binding.auraId)
    if (canonical && aura) byCharacter.set(canonical, aura)
  }
  return byCharacter
}

function buildAuditWarnings(
  forbiddenViolations: readonly CharacterForbiddenViolation[],
  homogenizedPairs: readonly VoiceSimilarityPair[],
  similarityThreshold: number,
): string[] {
  const warnings: string[] = []
  for (const v of forbiddenViolations) {
    const tag = v.severity === "error" ? "OOC违规" : "OOC提醒"
    warnings.push(`[${tag}] ${v.characterName} 在第 ${v.lineNumber} 行台词使用了禁忌词「${v.term}」（来源 ${v.sourceField}）：${v.excerpt}`)
  }
  for (const pair of homogenizedPairs) {
    const shared = pair.sharedTopNgrams.length > 0 ? `，高频重合片段：${pair.sharedTopNgrams.join("、")}` : ""
    warnings.push(`[voice_homogenization] ${pair.characterA} 与 ${pair.characterB} 声纹余弦相似度 ${pair.similarity.toFixed(2)} > ${similarityThreshold.toFixed(2)}${shared}`)
  }
  return warnings
}

/** 纯函数：对目标章及近期窗口执行零 LLM 角色声纹区分度与 OOC 漂移审计。 */
export function auditChapterCharacterVoices(input: AuditCharacterVoicesInput): CharacterVoiceAuditReport {
  const similarityThreshold = normalizeThreshold(input.similarityThreshold)
  const windowLimit = normalizeWindowChapters(input.windowChapters)
  const bindings = input.bindings ?? []
  const characterEntries = buildCharacterDirectory(bindings, input.knownCharacters ?? [], input.entityAliases)
  const auraByCharacter = buildAuraByCharacterMap(bindings, input.auras ?? [])

  const targetExtraction = extractChapterDialogueSamples(input.chapterText, characterEntries)
  const samplesByCharacter = new Map<string, CharacterDialogueSample[]>()
  for (const sample of targetExtraction.samples) {
    const list = samplesByCharacter.get(sample.characterName) ?? []
    list.push(sample)
    samplesByCharacter.set(sample.characterName, list)
  }

  const characterStats = [...samplesByCharacter.entries()]
    .map(([name, samples]) => computeSingleCharacterStats(name, samples, auraByCharacter.get(name)))
    .sort((a, b) => b.utteranceCount - a.utteranceCount || a.characterName.localeCompare(b.characterName, "zh-Hans-CN"))
  const forbiddenViolations = characterStats
    .flatMap((stat) => stat.forbiddenViolations)
    .sort((a, b) => a.lineNumber - b.lineNumber || a.characterName.localeCompare(b.characterName, "zh-Hans-CN"))

  const windowList = collectWindowChapters(input.chapterText, input.chapterNumber, input.recentChapters, windowLimit)
  const voiceHomogenization = analyzeVoiceHomogenization(windowList, characterEntries, windowLimit, similarityThreshold)
  const warnings = buildAuditWarnings(forbiddenViolations, voiceHomogenization.homogenizedPairs, similarityThreshold)
  const passed = forbiddenViolations.length === 0 && voiceHomogenization.homogenizedPairs.length === 0
  const totalDialogues = targetExtraction.samples.length + targetExtraction.unattributedCount
  const summary = passed
    ? `声纹与 OOC 审计通过：共抽取 ${totalDialogues} 句台词（已归属 ${targetExtraction.samples.length} 句，涉及 ${characterStats.length} 位角色），无禁忌词违规或声纹同质化。`
    : `声纹与 OOC 审计发现 ${forbiddenViolations.length} 处禁忌词违规、${voiceHomogenization.homogenizedPairs.length} 组角色声纹同质化（阈值 ${similarityThreshold.toFixed(2)}）。`

  return {
    chapterNumber: normalizePositiveInt(input.chapterNumber) ?? null,
    passed, summary, totalDialogues,
    attributedDialogues: targetExtraction.samples.length,
    unattributedCount: targetExtraction.unattributedCount,
    characterStats, forbiddenViolations, voiceHomogenization, warnings,
  }
}

function readFrontmatterNumber(frontmatter: Record<string, string | string[]> | null): number | null {
  if (!frontmatter) return null
  for (const key of ["chapter_number", "chapterNumber", "chapter"]) {
    const raw = frontmatter[key]
    if (typeof raw !== "string") continue
    const parsed = Number.parseInt(raw.trim(), 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

const VOICE_AUDIT_READ_CONCURRENCY = 8
const VOICE_AUDIT_CACHE_LIMIT = 200

interface VoiceCandidateFile {
  name: string
  path: string
  mtimeMs?: number
}

const voiceAuditChapterCache = new Map<string, { mtimeMs: number; chapter: VoiceAuditChapterInput | null }>()

/** #204.7：清空声纹审计章节 mtimeMs 缓存。 */
function clearVoiceAuditChapterCache(): void {
  voiceAuditChapterCache.clear()
}

registerProjectResetCallback("character-voice-audit", () => {
  clearVoiceAuditChapterCache()
})

function setCachedVoiceChapter(key: string, mtimeMs: number, chapter: VoiceAuditChapterInput | null): void {
  if (voiceAuditChapterCache.has(key)) voiceAuditChapterCache.delete(key)
  voiceAuditChapterCache.set(key, { mtimeMs, chapter })
  while (voiceAuditChapterCache.size > VOICE_AUDIT_CACHE_LIMIT) {
    const oldest = voiceAuditChapterCache.keys().next().value
    if (oldest === undefined) break
    voiceAuditChapterCache.delete(oldest)
  }
}

function flattenCandidateNodesWithMtime(nodes: readonly FileNode[]): VoiceCandidateFile[] {
  const out: VoiceCandidateFile[] = []
  const stack: FileNode[] = [...nodes].reverse()
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.is_dir && Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push(node.children[i]!)
      }
      continue
    }
    if (!node.is_dir && node.name.toLowerCase().endsWith(".md")) {
      out.push({
        name: node.name,
        path: node.path,
        ...(typeof node.mtime_ms === "number" && Number.isFinite(node.mtime_ms) && node.mtime_ms > 0
          ? { mtimeMs: node.mtime_ms }
          : {}),
      })
    }
  }
  return out
}

async function listCandidateChapterFiles(projectPath: string): Promise<VoiceCandidateFile[]> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const collected: VoiceCandidateFile[] = []
  const seenPaths = new Set<string>()
  for (const dir of [`${pp}/QM/chapters`, `${pp}/wiki/chapters`, `${pp}/chapters`]) {
    try {
      for (const file of flattenCandidateNodesWithMtime(await listDirectory(dir))) {
        if (/(?:^|[-_.])draft\.md$/i.test(file.name.trim())) continue
        const key = normalizePath(file.path)
        if (seenPaths.has(key)) continue
        seenPaths.add(key)
        collected.push(file)
      }
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        logger.warn("CharacterVoiceAudit", "读取章节目录失败，已跳过该目录", { dir, error: toErrorMessage(err) })
      }
    }
  }
  return collected
}

function selectWindowCandidateFiles(
  files: ReadonlyArray<VoiceCandidateFile>,
  targetChapterNumber: number | undefined,
  windowLimit: number,
): Array<{ file: VoiceCandidateFile; byName: number | null }> {
  const safeLimit = Math.max(1, Math.floor(windowLimit))
  const byNameDedup = new Map<number, { file: VoiceCandidateFile; byName: number }>()
  const unnumbered: Array<{ file: VoiceCandidateFile; byName: null }> = []
  for (const file of files) {
    const byName = extractChapterNumber(file.name.replace(/\.md$/i, ""))
    if (byName === null) { unnumbered.push({ file, byName: null }); continue }
    if (targetChapterNumber !== undefined && byName > targetChapterNumber) continue
    const existing = byNameDedup.get(byName)
    if (!existing || (file.mtimeMs ?? 0) > (existing.file.mtimeMs ?? 0)) {
      byNameDedup.set(byName, { file, byName })
    }
  }
  // #204.7：无数字文件名按 mtimeMs 降序排序并纳入 windowLimit 总预算，杜绝无上限串行扫全书
  unnumbered.sort((a, b) => {
    const ma = a.file.mtimeMs ?? 0
    const mb = b.file.mtimeMs ?? 0
    if (mb !== ma) return mb - ma
    return a.file.name.localeCompare(b.file.name, "zh-Hans-CN", { numeric: true })
  })
  const sorted = [...byNameDedup.values()].sort((a, b) => a.byName - b.byName).slice(-safeLimit)
  const remainingBudget = Math.max(0, safeLimit - sorted.length)
  return remainingBudget > 0 ? [...sorted, ...unnumbered.slice(0, remainingBudget)] : sorted
}

async function readSingleChapterInput(file: VoiceCandidateFile, fallbackNumber: number | null, targetChapterNumber: number | undefined): Promise<VoiceAuditChapterInput | null> {
  const normPath = normalizePath(file.path)
  if (file.mtimeMs !== undefined) {
    const hit = voiceAuditChapterCache.get(normPath)
    if (hit && hit.mtimeMs === file.mtimeMs) {
      if (!hit.chapter) return null
      if (targetChapterNumber !== undefined && hit.chapter.chapterNumber > targetChapterNumber) return null
      return hit.chapter
    }
  }
  try {
    const raw = (await readFile(file.path)).replace(/^\uFEFF/, "")
    const { frontmatter } = parseFrontmatter(raw)
    const titleNum = typeof frontmatter?.title === "string" ? extractChapterNumber(frontmatter.title) : null
    const chapterNumber = readFrontmatterNumber(frontmatter) ?? fallbackNumber ?? titleNum
    const parsed: VoiceAuditChapterInput | null = chapterNumber && chapterNumber > 0 ? { chapterNumber, text: raw } : null
    if (file.mtimeMs !== undefined) {
      setCachedVoiceChapter(normPath, file.mtimeMs, parsed)
    }
    if (!parsed || (targetChapterNumber !== undefined && parsed.chapterNumber > targetChapterNumber)) return null
    return parsed
  } catch (err) {
    if (!isFileNotFoundError(err)) logger.warn("CharacterVoiceAudit", "读取章节正文失败，已跳过该章", { path: file.path, error: toErrorMessage(err) })
    return null
  }
}

async function loadProjectWindowChapters(projectPath: string, targetChapterNumber: number | undefined, windowLimit: number): Promise<VoiceAuditChapterInput[]> {
  const files = await listCandidateChapterFiles(projectPath)
  if (files.length === 0) return []
  const candidates = selectWindowCandidateFiles(files, targetChapterNumber, windowLimit)
  const results = new Array<VoiceAuditChapterInput | null>(candidates.length).fill(null)
  let nextIdx = 0
  const workers = Math.min(VOICE_AUDIT_READ_CONCURRENCY, candidates.length)
  // #204.7：受控并发（8）读盘替代串行 for-await
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIdx < candidates.length) {
        const idx = nextIdx
        nextIdx += 1
        const item = candidates[idx]!
        results[idx] = await readSingleChapterInput(item.file, item.byName, targetChapterNumber)
      }
    }),
  )
  const loadedByNumber = new Map<number, { chapter: VoiceAuditChapterInput; mtimeMs: number }>()
  for (let i = 0; i < results.length; i += 1) {
    const loaded = results[i]
    if (!loaded) continue
    const mtimeMs = candidates[i]?.file.mtimeMs ?? 0
    const existing = loadedByNumber.get(loaded.chapterNumber)
    if (!existing || mtimeMs > existing.mtimeMs) {
      loadedByNumber.set(loaded.chapterNumber, { chapter: loaded, mtimeMs })
    }
  }
  return [...loadedByNumber.values()].map((entry) => entry.chapter).sort((a, b) => a.chapterNumber - b.chapterNumber).slice(-windowLimit)
}

const IGNORED_CHARACTER_FILE_STEMS = new Set(["index", "readme", "overview", "template"])

async function listEntityCharacterNamesFromDir(dir: string): Promise<string[]> {
  try {
    const files = flattenMdFiles(await listDirectory(dir))
    const names: string[] = []
    for (const file of files) {
      const stem = file.name.replace(/\.md$/i, "").trim()
      if (!stem || stem.startsWith(".") || stem.startsWith("_")) continue
      if (IGNORED_CHARACTER_FILE_STEMS.has(stem.toLowerCase())) continue
      names.push(stem)
    }
    return names
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("CharacterVoiceAudit", "读取角色实体目录失败，已跳过该来源", { dir, error: toErrorMessage(err) })
    }
    return []
  }
}

function isRetiredOrDeadAsOf(state: CharacterState, asOfChapter: number | undefined): boolean {
  if (state.isAlive === false) {
    if (asOfChapter === undefined || state.deathChapter === undefined) return true
    return state.deathChapter < asOfChapter
  }
  if (asOfChapter !== undefined && state.deathChapter !== undefined && state.deathChapter < asOfChapter) {
    return true
  }
  if (state.isAlive !== true && RETIRED_OR_DEAD_STATUS_RE.test(state.status.trim())) {
    if (asOfChapter === undefined || state.lastUpdatedChapter <= 0) return true
    return state.lastUpdatedChapter < asOfChapter
  }
  return false
}

function resolveCharacterRosterAsOf(
  store: CharacterStateStore | null,
  asOfChapter: number | undefined,
): { activeStateNames: string[]; excludedCharacters: Set<string> } {
  const activeStateNames: string[] = []
  const excludedCharacters = new Set<string>()
  if (!store) return { activeStateNames, excludedCharacters }

  const sliced = asOfChapter !== undefined ? sliceCharacterStateStoreAsOf(store, asOfChapter).store : store
  const activeInSlice = new Set<string>()
  for (const character of sliced.characters) {
    const name = character.characterName.trim()
    if (!name) continue
    if (isRetiredOrDeadAsOf(character, asOfChapter)) {
      excludedCharacters.add(name)
      continue
    }
    activeInSlice.add(name)
    activeStateNames.push(name)
  }
  if (asOfChapter !== undefined) {
    for (const rawChar of store.characters) {
      const name = rawChar.characterName.trim()
      if (name && !activeInSlice.has(name)) excludedCharacters.add(name)
    }
  }
  return { activeStateNames, excludedCharacters }
}

async function loadKnownCharactersSafe(
  projectPath: string,
  asOfChapter: number | undefined,
): Promise<{
  knownCharacters: string[]
  entityAliases: Record<string, string[]>
  excludedCharacters: Set<string>
}> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const [stateStore, qmEntityNames, wikiEntityNames, rawAliases] = await Promise.all([
    loadCharacterStates(projectPath).catch((err) => {
      if (!isFileNotFoundError(err)) {
        logger.warn("CharacterVoiceAudit", "加载角色状态失败，将回退其余角色名来源", { projectPath: pp, error: toErrorMessage(err) })
      }
      return null as CharacterStateStore | null
    }),
    listEntityCharacterNamesFromDir(`${pp}/QM/entities/characters`),
    listEntityCharacterNamesFromDir(`${pp}/wiki/entities/characters`),
    loadEntityAliases(projectPath)
      .then((store) => store.aliases)
      .catch((err) => {
        if (!isFileNotFoundError(err)) {
          logger.warn("CharacterVoiceAudit", "加载实体别名表失败，已跳过别名来源", { projectPath: pp, error: toErrorMessage(err) })
        }
        return {} as Record<string, string[]>
      }),
  ])

  const { activeStateNames, excludedCharacters } = resolveCharacterRosterAsOf(stateStore, asOfChapter)
  const entityAliases: Record<string, string[]> = {}
  for (const [canonical, aliases] of Object.entries(rawAliases)) {
    if (!excludedCharacters.has(canonical.trim())) entityAliases[canonical] = aliases
  }

  const merged = new Set<string>()
  for (const name of [...activeStateNames, ...qmEntityNames, ...wikiEntityNames, ...Object.keys(entityAliases)]) {
    const trimmed = name.trim()
    if (trimmed && !excludedCharacters.has(trimmed)) merged.add(trimmed)
  }
  return { knownCharacters: [...merged], entityAliases, excludedCharacters }
}

function resolveTargetAndRecentChapters(loadedChapters: readonly VoiceAuditChapterInput[], requestedChapter: number | undefined, inlineText: string) {
  if (inlineText) {
    const recent = requestedChapter !== undefined ? loadedChapters.filter((ch) => ch.chapterNumber < requestedChapter) : [...loadedChapters]
    return { targetChapterText: inlineText, resolvedChapterNumber: requestedChapter, recentChapters: recent }
  }
  const matched = requestedChapter !== undefined ? loadedChapters.find((ch) => ch.chapterNumber === requestedChapter) : loadedChapters[loadedChapters.length - 1]
  if (!matched) return { targetChapterText: "", resolvedChapterNumber: requestedChapter, recentChapters: [...loadedChapters] }
  return { targetChapterText: matched.text, resolvedChapterNumber: matched.chapterNumber, recentChapters: loadedChapters.filter((ch) => ch.chapterNumber !== matched.chapterNumber) }
}

/** 项目级只读运行器：加载角色灵魂、多源角色名录（状态/实体卡/别名表）与近 10 章正文并执行零 LLM 声纹与 OOC 审计。 */
export async function auditProjectCharacterVoices(projectPath: string, options?: AuditProjectCharacterVoicesOptions): Promise<CharacterVoiceAuditReport> {
  const windowLimit = normalizeWindowChapters(options?.windowChapters)
  const similarityThreshold = normalizeThreshold(options?.similarityThreshold)
  const requestedChapter = normalizePositiveInt(options?.chapterNumber)
  const explicitAsOf = normalizePositiveInt(options?.asOfChapter)
  const [auraStore, loadedChapters] = await Promise.all([
    loadCharacterAuraStore(projectPath),
    loadProjectWindowChapters(projectPath, requestedChapter, windowLimit),
  ])
  const resolved = resolveTargetAndRecentChapters(loadedChapters, requestedChapter, typeof options?.chapterText === "string" ? options.chapterText : "")
  const effectiveAsOfChapter = explicitAsOf ?? resolved.resolvedChapterNumber
  const knownMeta = await loadKnownCharactersSafe(projectPath, effectiveAsOfChapter)
  const activeBindings = auraStore.bindings.filter((b) => !knownMeta.excludedCharacters.has(b.characterName.trim()))
  return auditChapterCharacterVoices({
    chapterText: resolved.targetChapterText, chapterNumber: resolved.resolvedChapterNumber, recentChapters: resolved.recentChapters,
    auras: auraStore.customAuras, bindings: activeBindings,
    knownCharacters: knownMeta.knownCharacters, entityAliases: knownMeta.entityAliases,
    similarityThreshold, windowChapters: windowLimit,
  })
}

/** 将声纹与 OOC 审计报告格式化为紧凑可读摘要。 */
export function formatCharacterVoiceAuditDigest(report: CharacterVoiceAuditReport): string {
  if (report.totalDialogues === 0 && report.voiceHomogenization.similarityMatrix.length === 0) return ""
  const lines = [
    `[角色声纹与 OOC 审计] ${report.passed ? "PASS" : "WARN"} | 台词 ${report.attributedDialogues}/${report.totalDialogues} | 角色 ${report.characterStats.length} | 违规 ${report.forbiddenViolations.length} | 同质化 ${report.voiceHomogenization.homogenizedPairs.length}`,
  ]
  for (const warning of report.warnings.slice(0, 8)) lines.push(`- ${warning}`)
  return lines.join("\n")
}
