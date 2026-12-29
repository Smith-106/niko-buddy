// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * macro-fatigue-radar.ts — 15 章宏观审美疲劳与套话雷达（Issue #102，零 LLM 确定性引擎）。
 *
 * 在默认 15 章滑动窗口内从四个确定性维度扫描长篇写作疲劳信号：
 *   1. 高频道具/动作/意象 CJK n-gram 密度与连续聚集尖峰（phraseSpikes）
 *   2. 跨章句首模板与情绪动作套话复用率（openingCliches）
 *   3. 章末钩子类型与爽点原型连击检测 + 香农熵（hookAnalysis）
 *   4. 自动生成的冷却黑名单（cooldownBlacklist），可直接注入章节准备包
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadCharacterStates } from "../character/character-state"
import { extractChapterNumber, flattenMdFiles } from "../chapter/chapter-utils"
import {
  discoverProjectChapterFiles,
  isDraftLikeChapterFile,
  isMissingPathError,
  selectSortedWindowChapterFiles,
} from "../planning/chapter-dir-discovery"

export const DEFAULT_MACRO_FATIGUE_WINDOW = 15
export const MAX_COOLDOWN_BLACKLIST_ITEMS = 18

export const ENDING_HOOK_CATEGORIES = [
  "crisis_imminent",
  "mystery_box",
  "false_safety_uncanny",
  "contrast_reveal",
  "emotional_cliffhanger",
  "foreshadowing_seed",
  "dialogue_cliffhanger",
  "other",
] as const

export type EndingHookCategory = (typeof ENDING_HOOK_CATEGORIES)[number]
export type MacroFatigueRiskLevel = "low" | "medium" | "high"
export type OpeningClicheCategory = "sentence_opening" | "emotional_action" | "action_clause"

export interface MacroFatigueChapterInput {
  chapterNumber: number
  title?: string
  text: string
  hookType?: string
  payoffArchetype?: string
}

export interface MacroFatigueOptions {
  windowChapters?: number
  /** 可选专名/实体白名单：命中的人名、地名、势力名或自定义词条不计入 phraseSpikes 与 cooldownBlacklist。 */
  ignoreTerms?: readonly string[]
}

export interface ScanProjectMacroFatigueOptions {
  chapterNumber?: number
  windowChapters?: number
  /** 额外专名白名单（与自动读取的项目实体名合并）。 */
  ignoreTerms?: readonly string[]
}

export interface PhraseSpikeEntry {
  phrase: string
  chaptersHit: number
  chapterNumbers: number[]
  totalCount: number
  consecutiveStreak: number
  densityPer10kChars: number
  fatigueScore: number
}

export interface OpeningClicheEntry {
  pattern: string
  category: OpeningClicheCategory
  chaptersHit: number
  chapterNumbers: number[]
  totalCount: number
  reuseRate: number
}

export interface RecentHookEntry {
  chapterNumber: number
  hookType: EndingHookCategory
  payoffArchetype?: string
  inferred: boolean
}

export interface MacroFatigueHookAnalysis {
  streakCount: number
  streakType: EndingHookCategory | null
  payoffStreakCount: number
  payoffStreakType: string | null
  entropy: number
  /** 未归入具体钩子类别（`other`）的章节占比（0..1）；`entropy` 仅在已分类钩子分母上计算。 */
  unclassifiedRatio: number
  recentHooks: RecentHookEntry[]
}

export interface CooldownBlacklistItem {
  term: string
  reason: string
  chaptersHit: number
  suggestedCooldownChapters: number
}

export interface MacroFatigueReport {
  windowChapters: number
  analyzedChapterCount: number
  chapterRange: [number, number] | null
  fatigueScore: number
  riskLevel: MacroFatigueRiskLevel
  phraseSpikes: PhraseSpikeEntry[]
  openingCliches: OpeningClicheEntry[]
  hookAnalysis: MacroFatigueHookAnalysis
  cooldownBlacklist: CooldownBlacklistItem[]
  warnings: string[]
}

const VALID_HOOK_SET = new Set<string>(ENDING_HOOK_CATEGORIES)

/** 边界停用单字：短语首尾出现虚词/高频功能字时直接过滤，避免碎片污染。 */
const EDGE_STOP_CHARS = new Set<string>(
  "的了在是我你他她它们这那就都也还把被给从向到着过吗呢吧啊呀哦嗯和与或但而却又很太更最不没有会能要可让只才再已将对为以之其所于因如若虽然便则乃既此彼个些里上下中内外前后去说道看想知觉像似跟比得地么什怎哪谁几多少正刚先并且仍经",
)

/** 常见整词停用表（避免把高频衔接词/方位词判成套话道具）。 */
const STOP_PHRASES = new Set<string>(
  "什么 怎么 因为 所以 虽然 但是 如果 或者 然而 只是 还是 已经 并非 似乎 仿佛 竟然 居然 忽然 突然 顿时 立刻 随即 终于 毕竟 简直 完全 根本 其实 显然 当然 自己 他们 我们 你们 这个 那个 这些 那些 这里 那里 这样 那样 一下 一个 一些 一直 一切 一起 一边 没有 不是 不会 不能 不要 可以 可能 应该 必须 知道 觉得 看见 看到 听见 听到 说道 问道 笑道 回道 此时 此刻 如今 现在 刚才 随后 之后 之前 之中 之上 之下 之间 之外 之内 眼中 心中 手中 面前 眼前 身后 身旁 目光 神色 脸色 声音 语气 众人 所有人 每个人 不知 不过 片刻".split(" "),
)

/** 常见网文高频情绪动作套话词典。 */
const CURATED_EMOTIONAL_ACTIONS: readonly string[] =
  "瞳孔微缩 瞳孔骤缩 冷笑一声 眉头一皱 眉头微皱 眉头紧锁 深吸一口气 指尖微顿 沉默片刻 微微一愣 嘴角微扬 嘴角勾起 眼神一凛 眸光一闪 心头一震 心头一沉 倒吸一口凉气 浑身一震 脸色骤变 神色微变 缓缓开口 轻轻叹了口气 陷入沉默 目光闪烁 呼吸一滞 手指微蜷 喉结滚动 面色一沉 冷哼一声 眼底闪过".split(" ")

const ACTION_CUE_RE = /[眉眼眸瞳唇嘴手指掌拳头脸色心胸喉肩背步身笑叹顿沉震凝垂抬转微骤冷轻缓默吸吐闭睁]/
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g
const SENTENCE_SPLIT_RE = /[。！？!?\n]+/
const CLAUSE_SPLIT_RE = /[。！？!?，,、；;：\n「」『』“”"'（）()【】\[\]]+/
const LEADING_PUNCT_RE = /^[\s「『“"'（(【\[—…·]+/

const FALSE_SAFETY_CALM_RE = /看似平静|松了口气|一切如常|归于平静|终于结束|总算过去|风平浪静|安然无恙|太平无事|各自散去|熄灯落锁|收账入匣|合上账册/
const FALSE_SAFETY_TWIST_RE = /却|然而|悄然|不知|暗处|阴影|渗出|多了一|少了一|诡异|异样|不对劲|冰冷|笑意|盯着|印泥未干|少了一页|多出一笔|寒意|窗外|门缝/
const FALSE_SAFETY_DIRECT_RE = /细思极恐|背脊发凉|毛骨悚然|不寒而栗|血字|多出一双|无声无息|影子动了|镜中|脊背发寒|凉意顺着|悄无声息/
const CRISIS_RE = /杀机|危机|袭来|逼近|围堵|包围|警报|爆炸|倒计时|来不及|死期|陷阱|伏击|破门|冲杀|剑拔弩张|骤然降临|大敌当前|血色|警钟|逃无可逃|缉拿|查封|抄家|锁拿|革职|问斩|大祸临头|祸事|兵临|封城|搜查|拿人|军令|限期|三日之内|大限|刀光|剑影|火光冲天|急报|八百里加急|变故陡生|骤变|杀局|绝境|悬于一线|危在旦夕/
const CONTRAST_RE = /原来|竟然是|居然是|真相|身份|真面目|底牌|反转|截然不同|却是|(?<!究)竟是|揭晓|赫然写着|赫然是|露出了|撕下|账目|对不上|亏空|暗账|夹页|假账|银两|差额|少算|多出|印鉴|私印|伪造|实则是|实乃|岂料|哪知|殊不知|方才明白|恍然|水落石出|原是|并非|恰恰相反|早已被|早已换|早有预谋|翻盘|反将一军|契书|签押|落款|朱批|密折/
const MYSTERY_RE = /究竟|是谁|为何|何人|秘密|谜团|未知|信封|密函|古籍|残卷|符号|消失|失踪|无人知晓|等待揭开|下落不明|查无此人|无从查起|线索|疑点|蹊跷|何处|何物|来历|背后|幕后|藏着|去向|未曾记载|空白页|撕去|涂抹|暗记|暗号|谜底|扑朔迷离|[？?][」』”"'\s]*$/
const EMOTIONAL_RE = /泪|眼眶|哽咽|誓言|约定|告别|背叛|原谅|心痛|决绝|转身离去|再见|永别|愧疚|牵挂|叹息|长叹|默然|怅然|酸涩|微红|发涩|失神|不舍|执念|保重|莫忘|珍重|意难平|心头一酸|黯然|独坐|孤影/
const FORESHADOWING_RE = /伏笔|暗潮|山雨欲来|风满楼|序幕|才刚刚开始|尚未结束|远未结束|来日方长|棋局|落子|布子|暗流|涌动|悄然展开|启程|动身|北上|南下|入京|赴任|传书|飞鸽|驿马|风雪将至|变天了|风雨欲来|前兆|征兆|一封信|拜帖|请柬|调令|圣旨|公文|文书|案卷|记下这一笔|留待日后|日后再算|且看明日|好戏才|真正的较量/
const DIALOGUE_END_QUOTE_RE = /[「『“"][^「『“"」』”"\n]{4,140}[」』”"]\s*$/
const DIALOGUE_SPEECH_LEAD_RE = /(?:说道|缓声道|低声道|冷声道|轻声道|沉声道|笑道|淡淡道|开口道|留下一句|只说了一句|道)[：:]\s*[「『“"]/
const ENDING_HOOK_TAIL_WINDOW = 600
const MAX_ENTITY_FILES_TO_READ = 200
const ENTITY_WHITELIST_DIRS = [
  "QM/entities/characters",
  "QM/entities/locations",
  "QM/entities/factions",
  "wiki/entities/characters",
  "wiki/entities/locations",
  "wiki/entities/factions",
] as const

interface NormalizedIgnoreTerms {
  terms: string[]
  set: Set<string>
}

function addCleanWhitelistTerm(target: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return
  const trimmed = raw.trim()
  if (trimmed.length < 2) return
  target.add(trimmed)
  const beforeParen = trimmed.split(/[（(]/)[0]?.trim()
  if (beforeParen && beforeParen.length >= 2) target.add(beforeParen)
  const parenMatches = trimmed.matchAll(/[（(]([^）)]+)[）)]/g)
  for (const match of parenMatches) {
    const inner = match[1]?.trim()
    if (inner && inner.length >= 2 && /^[\u4e00-\u9fff]{2,8}$/.test(inner)) {
      target.add(inner)
    }
  }
}

function normalizeIgnoreTerms(ignoreTerms?: readonly string[]): NormalizedIgnoreTerms {
  const set = new Set<string>()
  if (ignoreTerms) {
    for (const item of ignoreTerms) addCleanWhitelistTerm(set, item)
  }
  return { terms: [...set], set }
}

function isIgnoredProperNounPhrase(phrase: string, ignored: NormalizedIgnoreTerms): boolean {
  if (ignored.set.size === 0) return false
  if (ignored.set.has(phrase)) return true
  for (const term of ignored.terms) {
    if (term.length < 2) continue
    // 1. 专名内部切片（如实体「沈砚辞」衍生的「沈砚」「砚辞」）
    if (term.length > phrase.length && term.includes(phrase)) return true
    // 2. 专名前后粘连单字（如「沈砚辞笑」「向沈砚辞」），避免误伤更长独立道具词
    if (phrase.length > term.length && phrase.length - term.length <= 1 && phrase.includes(term)) return true
  }
  return false
}

function isIgnoredProperNounOpening(pattern: string, ignored: NormalizedIgnoreTerms): boolean {
  if (ignored.set.size === 0) return false
  if (isIgnoredProperNounPhrase(pattern, ignored)) return true
  return ignored.terms.some((term) => term.length >= 2 && pattern.startsWith(term))
}

interface PhraseStat {
  totalCount: number
  chapterCounts: Map<number, number>
}

interface ChapterTermOccurrence {
  totalCount: number
  chapters: Set<number>
}

function roundTo(value: number, digits: number): number {
  const factor = Math.pow(10, digits)
  return Math.round(value * factor) / factor
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function normalizeWindowChapters(windowChapters?: number): number {
  if (typeof windowChapters !== "number" || !Number.isFinite(windowChapters)) {
    return DEFAULT_MACRO_FATIGUE_WINDOW
  }
  return Math.max(1, Math.min(100, Math.floor(windowChapters)))
}

function normalizeWindowInput(
  chapters: readonly MacroFatigueChapterInput[],
  windowChapters: number,
): MacroFatigueChapterInput[] {
  const byNumber = new Map<number, MacroFatigueChapterInput>()
  for (const ch of chapters) {
    if (!Number.isFinite(ch.chapterNumber) || ch.chapterNumber <= 0) continue
    const num = Math.floor(ch.chapterNumber)
    byNumber.set(num, { ...ch, chapterNumber: num, text: typeof ch.text === "string" ? ch.text : "" })
  }
  return [...byNumber.values()].sort((a, b) => a.chapterNumber - b.chapterNumber).slice(-windowChapters)
}

function stripMarkdownNoise(text: string): string {
  return parseFrontmatter(text).body.replace(/^#{1,6}\s+.*$/gm, "").trim()
}

function countCjkChars(text: string): number {
  return text.match(CJK_CHAR_RE)?.length ?? 0
}

function computeMaxConsecutiveChapterStreak(chapterNumbers: readonly number[]): number {
  if (chapterNumbers.length === 0) return 0
  let maxStreak = 1
  let current = 1
  for (let i = 1; i < chapterNumbers.length; i += 1) {
    current = chapterNumbers[i] === chapterNumbers[i - 1] + 1 ? current + 1 : 1
    if (current > maxStreak) maxStreak = current
  }
  return maxStreak
}

function isCandidatePhrase(phrase: string): boolean {
  if (phrase.length < 2 || phrase.length > 7 || STOP_PHRASES.has(phrase)) return false
  if (EDGE_STOP_CHARS.has(phrase[0]) || EDGE_STOP_CHARS.has(phrase[phrase.length - 1])) return false
  return new Set(phrase).size > 1
}

function collectRunPhrases(run: string, counts: Map<string, number>): void {
  const maxLen = Math.min(7, run.length)
  for (let start = 0; start < run.length; start += 1) {
    for (let len = 2; len <= maxLen && start + len <= run.length; len += 1) {
      const phrase = run.slice(start, start + len)
      if (isCandidatePhrase(phrase)) counts.set(phrase, (counts.get(phrase) ?? 0) + 1)
    }
  }
}

function collectChapterPhraseCounts(cleanText: string): Map<string, number> {
  const counts = new Map<string, number>()
  const runs = cleanText.match(CJK_RUN_RE)
  if (!runs) return counts
  for (const run of runs) collectRunPhrases(run, counts)
  return counts
}

function accumulatePhraseStats(
  window: readonly MacroFatigueChapterInput[],
  cleanedTexts: readonly string[],
): Map<string, PhraseStat> {
  const stats = new Map<string, PhraseStat>()
  for (let i = 0; i < window.length; i += 1) {
    const chapterNum = window[i].chapterNumber
    for (const [phrase, count] of collectChapterPhraseCounts(cleanedTexts[i])) {
      let entry = stats.get(phrase)
      if (!entry) {
        entry = { totalCount: 0, chapterCounts: new Map<number, number>() }
        stats.set(phrase, entry)
      }
      entry.totalCount += count
      entry.chapterCounts.set(chapterNum, count)
    }
  }
  return stats
}

function pruneSubsumedPhrases(candidates: PhraseSpikeEntry[]): PhraseSpikeEntry[] {
  const byLengthDesc = [...candidates].sort((a, b) =>
    b.phrase.length !== a.phrase.length ? b.phrase.length - a.phrase.length : b.totalCount - a.totalCount,
  )
  const kept: PhraseSpikeEntry[] = []
  for (const item of byLengthDesc) {
    const subsumed = kept.some(
      (longer) =>
        longer.phrase.length > item.phrase.length &&
        longer.phrase.includes(item.phrase) &&
        longer.chaptersHit >= item.chaptersHit &&
        longer.totalCount >= item.totalCount * 0.8,
    )
    if (!subsumed) kept.push(item)
  }
  return kept
}

function detectPhraseSpikes(
  window: readonly MacroFatigueChapterInput[],
  cleanedTexts: readonly string[],
  totalWindowCjkChars: number,
  ignored: NormalizedIgnoreTerms,
): PhraseSpikeEntry[] {
  if (window.length < 3) return []
  const rawCandidates: PhraseSpikeEntry[] = []
  for (const [phrase, stat] of accumulatePhraseStats(window, cleanedTexts)) {
    if (isIgnoredProperNounPhrase(phrase, ignored)) continue
    const chapterNumbers = [...stat.chapterCounts.keys()].sort((a, b) => a - b)
    const chaptersHit = chapterNumbers.length
    if (chaptersHit < 3) continue
    const consecutiveStreak = computeMaxConsecutiveChapterStreak(chapterNumbers)
    const densityPer10kChars = roundTo((stat.totalCount / Math.max(1, totalWindowCjkChars)) * 10_000, 2)
    if (stat.totalCount < 4 && consecutiveStreak < 3 && densityPer10kChars < 2.0) continue

    const fatigueScore = clampScore(
      (chaptersHit / window.length) * 30 +
        (consecutiveStreak >= 3 ? (consecutiveStreak - 2) * 12 : 0) +
        Math.min(35, densityPer10kChars * 3.5) +
        Math.min(25, Math.log2(stat.totalCount + 1) * 7) +
        (phrase.length >= 3 ? 8 : 0),
    )
    rawCandidates.push({
      phrase,
      chaptersHit,
      chapterNumbers,
      totalCount: stat.totalCount,
      consecutiveStreak,
      densityPer10kChars,
      fatigueScore,
    })
  }
  return pruneSubsumedPhrases(rawCandidates)
    .sort((a, b) =>
      b.fatigueScore - a.fatigueScore ||
      b.chaptersHit - a.chaptersHit ||
      b.totalCount - a.totalCount ||
      b.phrase.length - a.phrase.length ||
      a.phrase.localeCompare(b.phrase, "zh-Hans-CN"),
    )
    .slice(0, 20)
}

function recordOccurrence(
  map: Map<string, ChapterTermOccurrence>,
  term: string,
  chapterNumber: number,
  delta: number,
): void {
  let entry = map.get(term)
  if (!entry) {
    entry = { totalCount: 0, chapters: new Set<number>() }
    map.set(term, entry)
  }
  entry.totalCount += delta
  entry.chapters.add(chapterNumber)
}

function extractSentenceOpening(sentence: string): string | null {
  const cleaned = sentence.replace(LEADING_PUNCT_RE, "").trim()
  if (!cleaned) return null
  const commaLead = cleaned.match(/^([\u4e00-\u9fff]{3,5})[，,、]/)
  if (commaLead?.[1]) return commaLead[1]
  const cjkLead = cleaned.match(/^[\u4e00-\u9fff]{3,5}/)
  if (!cjkLead?.[0]) return null
  return cjkLead[0].length >= 4 ? cjkLead[0].slice(0, 4) : cjkLead[0]
}

function countSubstringOccurrences(text: string, needle: string): number {
  let count = 0
  let pos = text.indexOf(needle)
  while (pos !== -1) {
    count += 1
    pos = text.indexOf(needle, pos + needle.length)
  }
  return count
}

function scanChapterCliches(
  chapterNumber: number,
  cleanText: string,
  openingMap: Map<string, ChapterTermOccurrence>,
  curatedMap: Map<string, ChapterTermOccurrence>,
  dynamicMap: Map<string, ChapterTermOccurrence>,
): void {
  for (const sentence of cleanText.split(SENTENCE_SPLIT_RE)) {
    const opening = extractSentenceOpening(sentence)
    if (opening && !STOP_PHRASES.has(opening)) recordOccurrence(openingMap, opening, chapterNumber, 1)
  }
  for (const cliche of CURATED_EMOTIONAL_ACTIONS) {
    const count = countSubstringOccurrences(cleanText, cliche)
    if (count > 0) recordOccurrence(curatedMap, cliche, chapterNumber, count)
  }
  for (const rawClause of cleanText.split(CLAUSE_SPLIT_RE)) {
    const clause = rawClause.trim()
    if (clause.length < 4 || clause.length > 6) continue
    if (!/^[\u4e00-\u9fff]+$/.test(clause) || !ACTION_CUE_RE.test(clause) || STOP_PHRASES.has(clause)) continue
    recordOccurrence(dynamicMap, clause, chapterNumber, 1)
  }
}

function buildClicheEntries(
  source: Map<string, ChapterTermOccurrence>,
  category: OpeningClicheCategory,
  analyzedCount: number,
  minChapters: number,
  minTotal: number,
  minReuseRate: number,
  excludeTerms?: ReadonlySet<string>,
): OpeningClicheEntry[] {
  const entries: OpeningClicheEntry[] = []
  for (const [pattern, stat] of source) {
    if (excludeTerms?.has(pattern)) continue
    const chapterNumbers = [...stat.chapters].sort((a, b) => a - b)
    const chaptersHit = chapterNumbers.length
    const reuseRate = roundTo(chaptersHit / Math.max(1, analyzedCount), 3)
    if (chaptersHit < minChapters || (stat.totalCount < minTotal && reuseRate < minReuseRate)) continue
    entries.push({ pattern, category, chaptersHit, chapterNumbers, totalCount: stat.totalCount, reuseRate })
  }
  return entries
}

function detectOpeningCliches(
  window: readonly MacroFatigueChapterInput[],
  cleanedTexts: readonly string[],
  ignored: NormalizedIgnoreTerms,
): OpeningClicheEntry[] {
  if (window.length < 2) return []
  const openingMap = new Map<string, ChapterTermOccurrence>()
  const curatedMap = new Map<string, ChapterTermOccurrence>()
  const dynamicMap = new Map<string, ChapterTermOccurrence>()

  for (let i = 0; i < window.length; i += 1) {
    scanChapterCliches(window[i].chapterNumber, cleanedTexts[i], openingMap, curatedMap, dynamicMap)
  }
  const curated = buildClicheEntries(curatedMap, "emotional_action", window.length, 2, 3, 0.2)
  const curatedSet = new Set(curated.map((e) => e.pattern))
  const openings = buildClicheEntries(openingMap, "sentence_opening", window.length, 3, 4, 0.3, curatedSet)
    .filter((entry) => !isIgnoredProperNounOpening(entry.pattern, ignored))
  const seen = new Set([...curatedSet, ...openings.map((e) => e.pattern)])
  const dynamic = buildClicheEntries(dynamicMap, "action_clause", window.length, 3, 3, 0.25, seen)
    .filter((entry) => !isIgnoredProperNounOpening(entry.pattern, ignored))

  return [...curated, ...openings, ...dynamic]
    .sort((a, b) =>
      b.chaptersHit - a.chaptersHit ||
      b.totalCount - a.totalCount ||
      b.reuseRate - a.reuseRate ||
      a.pattern.localeCompare(b.pattern, "zh-Hans-CN"),
    )
    .slice(0, 20)
}

function normalizeHookCategory(raw?: string): EndingHookCategory | null {
  if (typeof raw !== "string") return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  return VALID_HOOK_SET.has(normalized) ? (normalized as EndingHookCategory) : "other"
}

/** 基于章末最后 600 字的确定性启发式规则，推断章末钩子类型（覆盖古典/对话/账目反转/伏笔/悬念/危机/情感）。 */
export function inferEndingHookCategory(text: string): EndingHookCategory {
  const tail = stripMarkdownNoise(text).slice(-ENDING_HOOK_TAIL_WINDOW).trim()
  if (!tail) return "other"
  if (FALSE_SAFETY_DIRECT_RE.test(tail) || (FALSE_SAFETY_CALM_RE.test(tail) && FALSE_SAFETY_TWIST_RE.test(tail))) {
    return "false_safety_uncanny"
  }
  if (CRISIS_RE.test(tail)) return "crisis_imminent"
  if (CONTRAST_RE.test(tail)) return "contrast_reveal"
  if (MYSTERY_RE.test(tail)) return "mystery_box"
  if (EMOTIONAL_RE.test(tail)) return "emotional_cliffhanger"
  if (FORESHADOWING_RE.test(tail)) return "foreshadowing_seed"
  const closingBeat = tail.slice(-220).trim()
  if (DIALOGUE_END_QUOTE_RE.test(closingBeat) || DIALOGUE_SPEECH_LEAD_RE.test(closingBeat)) {
    return "dialogue_cliffhanger"
  }
  return "other"
}

function computeLongestNonEmptyStreak<T extends string>(
  items: readonly (T | null)[],
  ignoreValue?: T,
): { count: number; value: T | null } {
  let bestCount = 0
  let bestValue: T | null = null
  let curCount = 0
  let curValue: T | null = null
  for (const item of items) {
    if (!item || (ignoreValue !== undefined && item === ignoreValue)) {
      curCount = 0
      curValue = null
      continue
    }
    curCount = item === curValue ? curCount + 1 : 1
    curValue = item
    if (curCount >= bestCount) {
      bestCount = curCount
      bestValue = curValue
    }
  }
  return { count: bestCount, value: bestValue }
}

function computeShannonEntropy(labels: readonly string[]): number {
  if (labels.length === 0) return 0
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  let entropy = 0
  for (const count of counts.values()) {
    const p = count / labels.length
    if (p > 0) entropy -= p * Math.log2(p)
  }
  return roundTo(entropy, 4)
}

function analyzeHooksAndPayoffs(window: readonly MacroFatigueChapterInput[]): MacroFatigueHookAnalysis {
  const recentHooks: RecentHookEntry[] = window.map((ch) => {
    const explicitHook = normalizeHookCategory(ch.hookType)
    const payoffArchetype =
      typeof ch.payoffArchetype === "string" && ch.payoffArchetype.trim() ? ch.payoffArchetype.trim() : undefined
    return {
      chapterNumber: ch.chapterNumber,
      hookType: explicitHook ?? inferEndingHookCategory(ch.text),
      payoffArchetype,
      inferred: explicitHook === null,
    }
  })
  const hookStreak = computeLongestNonEmptyStreak(recentHooks.map((h) => h.hookType), "other")
  const payoffStreak = computeLongestNonEmptyStreak(recentHooks.map((h) => h.payoffArchetype ?? null))
  const classifiedHooks = recentHooks.map((h) => h.hookType).filter((h) => h !== "other")
  const unclassifiedCount = recentHooks.length - classifiedHooks.length
  const unclassifiedRatio = recentHooks.length > 0 ? roundTo(unclassifiedCount / recentHooks.length, 4) : 0
  return {
    streakCount: hookStreak.count,
    streakType: hookStreak.value,
    payoffStreakCount: payoffStreak.count,
    payoffStreakType: payoffStreak.value,
    entropy: computeShannonEntropy(classifiedHooks),
    unclassifiedRatio,
    recentHooks,
  }
}

function buildCooldownBlacklist(
  phraseSpikes: readonly PhraseSpikeEntry[],
  openingCliches: readonly OpeningClicheEntry[],
  ignored: NormalizedIgnoreTerms,
): CooldownBlacklistItem[] {
  const seen = new Set<string>()
  const list: CooldownBlacklistItem[] = []

  for (const spike of phraseSpikes) {
    if (list.length >= MAX_COOLDOWN_BLACKLIST_ITEMS) break
    if (seen.has(spike.phrase) || isIgnoredProperNounPhrase(spike.phrase, ignored)) continue
    seen.add(spike.phrase)
    list.push({
      term: spike.phrase,
      reason: `高频短语/道具在 ${spike.chaptersHit} 章中出现 ${spike.totalCount} 次（连击 ${spike.consecutiveStreak} 章，密度 ${spike.densityPer10kChars}/万字）`,
      chaptersHit: spike.chaptersHit,
      suggestedCooldownChapters: Math.min(10, Math.max(3, spike.chaptersHit + (spike.consecutiveStreak >= 3 ? 2 : 0))),
    })
  }
  for (const cliche of openingCliches) {
    if (list.length >= MAX_COOLDOWN_BLACKLIST_ITEMS) break
    if (seen.has(cliche.pattern)) continue
    if (cliche.category !== "emotional_action" && isIgnoredProperNounOpening(cliche.pattern, ignored)) continue
    seen.add(cliche.pattern)
    const label =
      cliche.category === "sentence_opening"
        ? "句首模板"
        : cliche.category === "emotional_action"
          ? "情绪动作套话"
          : "高频动作短句"
    list.push({
      term: cliche.pattern,
      reason: `${label}跨 ${cliche.chaptersHit} 章复用 ${cliche.totalCount} 次（复用率 ${Math.round(cliche.reuseRate * 100)}%）`,
      chaptersHit: cliche.chaptersHit,
      suggestedCooldownChapters: Math.min(8, Math.max(3, cliche.chaptersHit + 1)),
    })
  }
  return list
}

function resolveRiskLevel(
  fatigueScore: number,
  phraseSpikes: readonly PhraseSpikeEntry[],
  openingCliches: readonly OpeningClicheEntry[],
  hookAnalysis: MacroFatigueHookAnalysis,
): MacroFatigueRiskLevel {
  const severeSpike = phraseSpikes.some((s) => s.consecutiveStreak >= 4 && s.totalCount >= 6)
  if (fatigueScore >= 60 || hookAnalysis.streakCount >= 4 || hookAnalysis.payoffStreakCount >= 4 || severeSpike) {
    return "high"
  }
  if (
    fatigueScore >= 30 ||
    hookAnalysis.streakCount >= 3 ||
    hookAnalysis.payoffStreakCount >= 3 ||
    phraseSpikes.length >= 3 ||
    openingCliches.length >= 3
  ) {
    return "medium"
  }
  return "low"
}

function countClassifiedHooks(hookAnalysis: MacroFatigueHookAnalysis): number {
  let count = 0
  for (const entry of hookAnalysis.recentHooks) {
    if (entry.hookType !== "other") count += 1
  }
  return count
}

function computeOverallFatigue(
  phraseSpikes: readonly PhraseSpikeEntry[],
  openingCliches: readonly OpeningClicheEntry[],
  hookAnalysis: MacroFatigueHookAnalysis,
): { fatigueScore: number; riskLevel: MacroFatigueRiskLevel } {
  const topSpikes = phraseSpikes.slice(0, 5)
  const avgTopSpike =
    topSpikes.length > 0 ? topSpikes.reduce((sum, item) => sum + item.fatigueScore, 0) / topSpikes.length : 0
  const phraseBurden = Math.min(45, avgTopSpike * 0.35 + Math.min(15, phraseSpikes.length * 3))
  const clicheBurden = Math.min(30, openingCliches.reduce((sum, item) => sum + 4 + item.reuseRate * 6, 0))
  const hookStreakPts = hookAnalysis.streakCount >= 4 ? 22 : hookAnalysis.streakCount >= 3 ? 15 : 0
  const payoffPts = hookAnalysis.payoffStreakCount >= 3 ? 12 : 0
  const classifiedCount = countClassifiedHooks(hookAnalysis)
  const entropyPts = classifiedCount >= 5 && hookAnalysis.entropy < 0.8 ? 8 : 0
  const fatigueScore = clampScore(phraseBurden + clicheBurden + Math.min(25, hookStreakPts + payoffPts + entropyPts))
  return { fatigueScore, riskLevel: resolveRiskLevel(fatigueScore, phraseSpikes, openingCliches, hookAnalysis) }
}

function buildWarnings(
  phraseSpikes: readonly PhraseSpikeEntry[],
  openingCliches: readonly OpeningClicheEntry[],
  hookAnalysis: MacroFatigueHookAnalysis,
): string[] {
  const warnings: string[] = []
  if (phraseSpikes.length > 0) {
    const top = phraseSpikes.slice(0, 3).map((s) => `「${s.phrase}」(${s.chaptersHit}章/${s.totalCount}次)`).join("、")
    warnings.push(`高频道具/短语过载：${top}，建议进入冷却期并替换为新意象。`)
  }
  if (openingCliches.length > 0) {
    const top = openingCliches.slice(0, 3).map((c) => `「${c.pattern}」(${c.chaptersHit}章)`).join("、")
    warnings.push(`句首/动作套话跨章复用偏高：${top}，建议变换起句结构与肢体动作描写。`)
  }
  if (hookAnalysis.streakType && hookAnalysis.streakCount >= 3) {
    const level = hookAnalysis.streakCount >= 4 ? "高危" : "警告"
    warnings.push(`[${level}] 章末钩子类型「${hookAnalysis.streakType}」已连续重复 ${hookAnalysis.streakCount} 章，建议下章切换其他断章结构。`)
  }
  if (hookAnalysis.payoffStreakType && hookAnalysis.payoffStreakCount >= 3) {
    warnings.push(`爽点原型「${hookAnalysis.payoffStreakType}」已连续重复 ${hookAnalysis.payoffStreakCount} 章，建议切换爽点兑现手法。`)
  }
  const classifiedCount = countClassifiedHooks(hookAnalysis)
  if (classifiedCount >= 5 && hookAnalysis.entropy < 0.8) {
    warnings.push(`窗口内章末钩子多样性偏低（已分类 ${classifiedCount} 章 Shannon 熵 ${hookAnalysis.entropy.toFixed(2)} < 0.80），建议主动错峰安排悬念/反转/情感/危机钩子。`)
  }
  return warnings
}

/** 纯函数：对给定章节数组执行 15 章滑动窗口宏观审美疲劳与套话检测（零 IO、零 LLM）。 */
export function analyzeMacroFatigue(
  chapters: readonly MacroFatigueChapterInput[],
  options?: MacroFatigueOptions,
): MacroFatigueReport {
  const windowChapters = normalizeWindowChapters(options?.windowChapters)
  const window = normalizeWindowInput(chapters, windowChapters)
  if (window.length === 0) {
    return {
      windowChapters,
      analyzedChapterCount: 0,
      chapterRange: null,
      fatigueScore: 0,
      riskLevel: "low",
      phraseSpikes: [],
      openingCliches: [],
      hookAnalysis: {
        streakCount: 0,
        streakType: null,
        payoffStreakCount: 0,
        payoffStreakType: null,
        entropy: 0,
        unclassifiedRatio: 0,
        recentHooks: [],
      },
      cooldownBlacklist: [],
      warnings: [],
    }
  }
  const ignored = normalizeIgnoreTerms(options?.ignoreTerms)
  const cleanedTexts = window.map((ch) => stripMarkdownNoise(ch.text))
  const totalCjk = cleanedTexts.reduce((sum, t) => sum + countCjkChars(t), 0)
  const phraseSpikes = detectPhraseSpikes(window, cleanedTexts, totalCjk, ignored)
  const openingCliches = detectOpeningCliches(window, cleanedTexts, ignored)
  const hookAnalysis = analyzeHooksAndPayoffs(window)
  const cooldownBlacklist = buildCooldownBlacklist(phraseSpikes, openingCliches, ignored)
  const { fatigueScore, riskLevel } = computeOverallFatigue(phraseSpikes, openingCliches, hookAnalysis)
  return {
    windowChapters,
    analyzedChapterCount: window.length,
    chapterRange: [window[0].chapterNumber, window[window.length - 1].chapterNumber],
    fatigueScore,
    riskLevel,
    phraseSpikes,
    openingCliches,
    hookAnalysis,
    cooldownBlacklist,
    warnings: buildWarnings(phraseSpikes, openingCliches, hookAnalysis),
  }
}

function readFrontmatterString(
  frontmatter: Record<string, string | string[]> | null,
  keys: readonly string[],
): string | undefined {
  if (!frontmatter) return undefined
  for (const key of keys) {
    const val = frontmatter[key]
    if (typeof val === "string" && val.trim()) return val.trim()
  }
  return undefined
}

async function loadChapterInputFromFile(
  file: { name: string; path: string },
  fallbackNumber: number | null,
): Promise<MacroFatigueChapterInput | null> {
  try {
    const raw = (await readFile(file.path)).replace(/^\uFEFF/, "")
    const { frontmatter, body } = parseFrontmatter(raw)
    const fmStr = readFrontmatterString(frontmatter, ["chapter_number", "chapterNumber"])
    const fmNum = fmStr ? Number.parseInt(fmStr, 10) : null
    const title = readFrontmatterString(frontmatter, ["title"])
    const chapterNumber =
      (fmNum && Number.isFinite(fmNum) && fmNum > 0 ? fmNum : null) ??
      fallbackNumber ??
      (title ? extractChapterNumber(title) : null)
    if (!chapterNumber || chapterNumber <= 0) return null
    return {
      chapterNumber,
      title,
      text: body,
      hookType: readFrontmatterString(frontmatter, ["hook_type", "hookType"]),
      payoffArchetype: readFrontmatterString(frontmatter, ["payoff_archetype", "payoffArchetype"]),
    }
  } catch (err) {
    logger.warn("MacroFatigueRadar", "读取章节文件失败，已跳过该章", {
      path: file.path,
      error: toErrorMessage(err),
    })
    return null
  }
}

function extractEntityNamesFromFileStem(fileName: string, target: Set<string>): void {
  const stem = fileName.replace(/\.md$/i, "").trim()
  if (!stem) return
  addCleanWhitelistTerm(target, stem)
  for (const seg of stem.split(/[-_./\s]+/)) {
    if (seg.length >= 2 && /^[\u4e00-\u9fff]{2,10}$/.test(seg)) {
      addCleanWhitelistTerm(target, seg)
    }
  }
}

async function collectEntityNamesFromMarkdownFile(filePath: string, target: Set<string>): Promise<void> {
  try {
    const raw = (await readFile(filePath)).replace(/^\uFEFF/, "")
    if (!raw.trim()) return
    const { frontmatter, body } = parseFrontmatter(raw)
    if (frontmatter) {
      for (const key of ["title", "name", "canonical_name", "canonicalName"]) {
        addCleanWhitelistTerm(target, frontmatter[key])
      }
      const aliases = frontmatter.aliases
      if (Array.isArray(aliases)) {
        for (const alias of aliases) addCleanWhitelistTerm(target, alias)
      } else if (typeof aliases === "string") {
        for (const part of aliases.split(/[,，、;；]/)) addCleanWhitelistTerm(target, part)
      }
    }
    const heading = body.match(/^#\s+([^\n]+)/m)?.[1]
    if (heading) addCleanWhitelistTerm(target, heading)
  } catch (err) {
    if (!isMissingPathError(err)) {
      logger.warn("MacroFatigueRadar", "读取实体档案标题失败，已跳过该文件", {
        path: filePath,
        error: toErrorMessage(err),
      })
    }
  }
}

async function collectEntityNamesFromDirectories(projectPath: string, target: Set<string>): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const seenPaths = new Set<string>()
  let filesRead = 0

  for (const relDir of ENTITY_WHITELIST_DIRS) {
    const dir = `${pp}/${relDir}`
    try {
      const entries = await listDirectory(dir)
      if (!Array.isArray(entries)) continue
      for (const file of flattenMdFiles(entries)) {
        if (isDraftLikeChapterFile(file.name)) continue
        const key = normalizePath(file.path)
        if (seenPaths.has(key)) continue
        seenPaths.add(key)
        extractEntityNamesFromFileStem(file.name, target)
        if (filesRead < MAX_ENTITY_FILES_TO_READ) {
          filesRead += 1
          await collectEntityNamesFromMarkdownFile(file.path, target)
        }
      }
    } catch (err) {
      if (!isMissingPathError(err)) {
        logger.warn("MacroFatigueRadar", "扫描实体白名单目录失败，已跳过该目录", {
          dir,
          error: toErrorMessage(err),
        })
      }
    }
  }
}

async function readOptionalEntityJsonRecord(
  filePath: string,
  label: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = (await readFile(filePath))?.replace(/^\uFEFF/, "")
    if (!raw || !raw.trim()) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch (err) {
    if (!isMissingPathError(err)) {
      logger.warn("MacroFatigueRadar", `读取 ${label} 实体白名单失败，已跳过`, {
        path: filePath,
        error: toErrorMessage(err),
      })
    }
    return null
  }
}

async function collectCharacterStateEntityNames(projectPath: string, target: Set<string>): Promise<void> {
  // #161.3：走域容器优先加载器 loadCharacterStates（characters-store.json -> character-states.json）。
  try {
    const store = await loadCharacterStates(projectPath)
    if (!store || !Array.isArray(store.characters)) return
    for (const item of store.characters) {
      if (!item || typeof item !== "object") continue
      addCleanWhitelistTerm(target, item.characterName)
      const maybeAliases = (item as unknown as { aliases?: unknown }).aliases
      if (Array.isArray(maybeAliases)) {
        for (const alias of maybeAliases) addCleanWhitelistTerm(target, alias)
      }
    }
  } catch (err) {
    if (!isMissingPathError(err)) {
      logger.warn("MacroFatigueRadar", "读取角色状态域容器实体白名单失败，已跳过", {
        projectPath,
        error: toErrorMessage(err),
      })
    }
  }
}

async function collectEntityAliasNames(projectPath: string, target: Set<string>): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const parsed = await readOptionalEntityJsonRecord(`${pp}/.novel/entity-aliases.json`, "entity-aliases.json")
  const aliasesMap = parsed?.aliases
  if (!aliasesMap || typeof aliasesMap !== "object" || Array.isArray(aliasesMap)) return
  for (const [canonical, aliasList] of Object.entries(aliasesMap as Record<string, unknown>)) {
    addCleanWhitelistTerm(target, canonical)
    if (Array.isArray(aliasList)) {
      for (const alias of aliasList) addCleanWhitelistTerm(target, alias)
    }
  }
}

async function collectEntityNamesFromJsonStores(projectPath: string, target: Set<string>): Promise<void> {
  await Promise.all([
    collectCharacterStateEntityNames(projectPath, target),
    collectEntityAliasNames(projectPath, target),
  ])
}

async function loadProjectEntityWhitelist(
  projectPath: string,
  extraTerms?: readonly string[],
): Promise<string[]> {
  const names = new Set<string>()
  if (extraTerms) {
    for (const term of extraTerms) addCleanWhitelistTerm(names, term)
  }
  await Promise.all([
    collectEntityNamesFromDirectories(projectPath, names),
    collectEntityNamesFromJsonStores(projectPath, names),
  ])
  return [...names]
}

/** 项目级加载器：按 `QM/chapters` → `wiki/chapters` → `chapters` 探测近期章节并运行零 LLM 宏观疲劳雷达。 */
export async function scanProjectMacroFatigue(
  projectPath: string,
  options?: ScanProjectMacroFatigueOptions,
): Promise<MacroFatigueReport> {
  const windowChapters = normalizeWindowChapters(options?.windowChapters)
  const files = await discoverProjectChapterFiles(projectPath, "MacroFatigueRadar")
  if (files.length === 0) {
    return analyzeMacroFatigue([], { windowChapters, ignoreTerms: options?.ignoreTerms })
  }

  const maxChapter =
    typeof options?.chapterNumber === "number" && Number.isFinite(options.chapterNumber) && options.chapterNumber > 0
      ? Math.floor(options.chapterNumber)
      : undefined
  const targets = selectSortedWindowChapterFiles(files, maxChapter, windowChapters)

  const loadedByNumber = new Map<number, MacroFatigueChapterInput>()
  for (const item of targets) {
    const parsed = await loadChapterInputFromFile(item, item.byName)
    if (!parsed) continue
    if (maxChapter !== undefined && parsed.chapterNumber > maxChapter) continue
    if (!loadedByNumber.has(parsed.chapterNumber)) {
      loadedByNumber.set(parsed.chapterNumber, parsed)
    }
  }
  const ignoreTerms = await loadProjectEntityWhitelist(projectPath, options?.ignoreTerms)
  return analyzeMacroFatigue([...loadedByNumber.values()], { windowChapters, ignoreTerms })
}

/** 将宏观疲劳雷达结果格式化为紧凑 Prompt 摘要，供章节准备包注入冷却黑名单与钩子提示。 */
export function formatMacroFatiguePromptDigest(report: MacroFatigueReport): string {
  if (report.analyzedChapterCount === 0) return ""
  const lines = [
    `[宏观疲劳雷达] 窗口 ${report.analyzedChapterCount}/${report.windowChapters} 章 | 疲劳分 ${report.fatigueScore}/100 (${report.riskLevel})`,
  ]
  if (report.cooldownBlacklist.length > 0) {
    const terms = report.cooldownBlacklist.slice(0, 12).map((i) => `${i.term}(冷${i.suggestedCooldownChapters}章)`).join("、")
    lines.push(`- 冷却黑名单（本章避用）：${terms}`)
  }
  if (report.hookAnalysis.streakType && report.hookAnalysis.streakCount >= 3) {
    lines.push(`- 钩子防连击：${report.hookAnalysis.streakType} 已连用 ${report.hookAnalysis.streakCount} 章，本章必须切换断章钩子`)
  }
  return lines.join("\n")
}
