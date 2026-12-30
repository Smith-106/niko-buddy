// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * sensitive-word-scanner.ts — 轻量化纯规则只读敏感词扫描与复制副本脱敏器（#173.1 MVP）。
 *
 * 硬边界（默认不误伤 + 严禁自动改正文 + 零外联）：
 * - 纯内存预编译 Trie 线性扫描，10,000 字实测 < 5ms（硬预算 < 20ms）；
 * - 保守分级词表（strict 严禁 / highRisk 高风险），不误伤常规网文词汇；
 * - 零网络请求；所有忽略/脱敏均须用户显式触发且仅作用于纯文本复制副本，绝不回写正式正文。
 */

export type SensitiveWordSeverity = "strict" | "highRisk"

export interface SensitiveLexiconEntry {
  readonly word: string
  readonly severity: SensitiveWordSeverity
  readonly category: string
  readonly suggestion?: string
}

export interface SensitiveWordMatch {
  readonly id: string
  readonly word: string
  readonly severity: SensitiveWordSeverity
  readonly category: string
  readonly start: number
  readonly end: number
  readonly line: number
  readonly column: number
  readonly snippet: string
  readonly suggestion: string
  readonly ignored: boolean
}

export interface SensitiveScanOptions {
  readonly customEntries?: readonly SensitiveLexiconEntry[]
  readonly replaceBuiltin?: boolean
  readonly ignoredIds?: ReadonlySet<string> | readonly string[]
}

export interface SensitiveScanReport {
  readonly matches: readonly SensitiveWordMatch[]
  readonly activeMatches: readonly SensitiveWordMatch[]
  readonly strictCount: number
  readonly highRiskCount: number
  readonly ignoredCount: number
  readonly durationMs: number
  readonly scannedChars: number
  readonly hasStrictHits: boolean
}

export interface SafeDesensitizeOptions {
  readonly targetMatchIds?: ReadonlySet<string> | readonly string[]
  readonly mode?: "suggestion" | "mask"
}

export interface SafeDesensitizeResult {
  readonly text: string
  readonly appliedCount: number
  readonly appliedIds: readonly string[]
}

export const DEFAULT_SENSITIVE_LEXICON: readonly SensitiveLexiconEntry[] = Object.freeze([
  { word: "冰毒", severity: "strict", category: "违禁品", suggestion: "违禁散药" },
  { word: "海洛因", severity: "strict", category: "违禁品", suggestion: "烈性禁药" },
  { word: "摇头丸", severity: "strict", category: "违禁品", suggestion: "迷魂药丸" },
  { word: "罂粟壳", severity: "strict", category: "违禁品", suggestion: "禁制草壳" },
  { word: "制造炸药", severity: "strict", category: "危险品", suggestion: "配制火药" },
  { word: "自制炸弹", severity: "strict", category: "危险品", suggestion: "自制爆物" },
  { word: "枪支走私", severity: "strict", category: "违法犯罪", suggestion: "违禁军火走私" },
  { word: "网络赌博", severity: "strict", category: "违法犯罪", suggestion: "线上博弈" },
  { word: "地下赌场", severity: "strict", category: "违法犯罪", suggestion: "地下赌坊" },
  { word: "裸聊敲诈", severity: "strict", category: "违法犯罪", suggestion: "桃色勒索" },
  { word: "传销窝点", severity: "strict", category: "违法犯罪", suggestion: "非法集资据点" },
  { word: "信用卡套现", severity: "strict", category: "违法犯罪", suggestion: "违规套现" },
  { word: "邪教组织", severity: "strict", category: "违禁组织", suggestion: "诡秘教派" },
  { word: "煽动暴乱", severity: "strict", category: "高危涉政", suggestion: "鼓动骚乱" },
  { word: "人体器官买卖", severity: "strict", category: "违法犯罪", suggestion: "非法脏器交易" },
  { word: "血肉横飞", severity: "highRisk", category: "过激血腥", suggestion: "惨烈不堪" },
  { word: "脑浆迸裂", severity: "highRisk", category: "过激血腥", suggestion: "重创倒地" },
  { word: "开膛破肚", severity: "highRisk", category: "过激血腥", suggestion: "重伤垂危" },
  { word: "凌迟处死", severity: "highRisk", category: "过激血腥", suggestion: "施以极刑" },
  { word: "器官摘除", severity: "highRisk", category: "过激血腥", suggestion: "残酷剥离" },
  { word: "赤身裸体", severity: "highRisk", category: "低俗擦边", suggestion: "衣不蔽体" },
  { word: "春光乍泄", severity: "highRisk", category: "低俗擦边", suggestion: "衣衫微乱" },
  { word: "衣衫尽褪", severity: "highRisk", category: "低俗擦边", suggestion: "衣衫散落" },
  { word: "下药迷奸", severity: "highRisk", category: "低俗暴力", suggestion: "暗中下药" },
  { word: "割腕自杀", severity: "highRisk", category: "自残引导", suggestion: "轻生自残" },
  { word: "跳楼轻生", severity: "highRisk", category: "自残引导", suggestion: "高处坠落" },
  { word: "暴力催收", severity: "highRisk", category: "现实敏感", suggestion: "蛮横讨债" },
  { word: "黑社会老大", severity: "highRisk", category: "现实敏感", suggestion: "帮派头目" },
  { word: "贪污受贿", severity: "highRisk", category: "现实敏感", suggestion: "中饱私囊" },
  { word: "买凶杀人", severity: "highRisk", category: "暴力犯罪", suggestion: "雇人行凶" },
])

interface TrieNode {
  children: Map<string, TrieNode>
  entry: SensitiveLexiconEntry | null
}

function buildMaskFallback(word: string): string {
  const chars = Array.from(word)
  return chars.length <= 1 ? "*" : `${chars[0]}${"*".repeat(chars.length - 1)}`
}

function shouldReplaceEntry(prev: SensitiveLexiconEntry | null, next: SensitiveLexiconEntry): boolean {
  if (!prev) return true
  return prev.severity === next.severity || next.severity === "strict"
}

function compileLexiconTrie(entries: readonly SensitiveLexiconEntry[]): TrieNode {
  const root: TrieNode = { children: new Map(), entry: null }
  for (const raw of entries) {
    const word = raw.word.trim()
    if (!word) continue
    let node = root
    for (let i = 0; i < word.length; i += 1) {
      const ch = word[i]!
      let next = node.children.get(ch)
      if (!next) {
        next = { children: new Map(), entry: null }
        node.children.set(ch, next)
      }
      node = next
    }
    const normalized: SensitiveLexiconEntry = {
      word,
      severity: raw.severity,
      category: raw.category.trim() || "自定义规则",
      suggestion: raw.suggestion?.trim() || buildMaskFallback(word),
    }
    if (shouldReplaceEntry(node.entry, normalized)) node.entry = normalized
  }
  return root
}

let cachedDefaultTrie: TrieNode | null = null

function resolveScannerTrie(options?: SensitiveScanOptions): TrieNode {
  const custom = options?.customEntries ?? []
  if (options?.replaceBuiltin) return compileLexiconTrie(custom)
  if (custom.length === 0) {
    if (!cachedDefaultTrie) cachedDefaultTrie = compileLexiconTrie(DEFAULT_SENSITIVE_LEXICON)
    return cachedDefaultTrie
  }
  return compileLexiconTrie([...DEFAULT_SENSITIVE_LEXICON, ...custom])
}

function toIdSet(ids?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (!ids) return new Set()
  return ids instanceof Set ? ids : new Set(ids)
}

function extractContextSnippet(text: string, start: number, end: number): string {
  const left = Math.max(0, start - 12)
  const right = Math.min(text.length, end + 12)
  const prefix = left > 0 ? "…" : ""
  const suffix = right < text.length ? "…" : ""
  return `${prefix}${text.slice(left, right).replace(/\r?\n/g, " ")}${suffix}`
}

function findLongestTrieMatch(
  text: string,
  startIndex: number,
  root: TrieNode,
): { readonly end: number; readonly entry: SensitiveLexiconEntry } | null {
  let node: TrieNode | undefined = root
  let best: { readonly end: number; readonly entry: SensitiveLexiconEntry } | null = null
  for (let pos = startIndex; pos < text.length; pos += 1) {
    node = node.children.get(text[pos]!)
    if (!node) break
    if (node.entry) best = { end: pos + 1, entry: node.entry }
  }
  return best
}

/** 纯函数：在纯文本副本上执行只读敏感词扫描（预编译 Trie，10,000 字 < 20ms）。 */
export function scanSensitiveWords(
  text: string,
  options?: SensitiveScanOptions,
): SensitiveScanReport {
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now())
  const t0 = now()
  const root = resolveScannerTrie(options)
  const ignoredSet = toIdSet(options?.ignoredIds)
  const matches: SensitiveWordMatch[] = []
  let line = 1
  let lineStart = 0
  let i = 0

  while (i < text.length) {
    if (text[i] === "\n") {
      line += 1
      lineStart = i + 1
      i += 1
      continue
    }
    const hit = findLongestTrieMatch(text, i, root)
    if (!hit) {
      i += 1
      continue
    }
    const id = `${i}:${hit.end}:${hit.entry.word}`
    matches.push({
      id,
      word: hit.entry.word,
      severity: hit.entry.severity,
      category: hit.entry.category,
      start: i,
      end: hit.end,
      line,
      column: i - lineStart + 1,
      snippet: extractContextSnippet(text, i, hit.end),
      suggestion: hit.entry.suggestion ?? buildMaskFallback(hit.entry.word),
      ignored: ignoredSet.has(id),
    })
    for (let k = i; k < hit.end; k += 1) {
      if (text[k] === "\n") {
        line += 1
        lineStart = k + 1
      }
    }
    i = hit.end
  }

  const activeMatches = matches.filter((m) => !m.ignored)
  const strictCount = activeMatches.filter((m) => m.severity === "strict").length
  const highRiskCount = activeMatches.filter((m) => m.severity === "highRisk").length
  return {
    matches,
    activeMatches,
    strictCount,
    highRiskCount,
    ignoredCount: matches.length - activeMatches.length,
    durationMs: Math.round((now() - t0) * 100) / 100,
    scannedChars: text.length,
    hasStrictHits: strictCount > 0,
  }
}

/** 纯函数：仅对「待复制的纯文本副本」执行用户显式确认的脱敏替换，绝不修改正式正文。 */
export function applySafeDesensitizeSuggestion(
  copyBuffer: string,
  matches: readonly SensitiveWordMatch[],
  options?: SafeDesensitizeOptions,
): SafeDesensitizeResult {
  const mode = options?.mode ?? "suggestion"
  const targetSet = options?.targetMatchIds ? toIdSet(options.targetMatchIds) : null
  const candidates = matches
    .filter((m) => !m.ignored && (!targetSet || targetSet.has(m.id)))
    .sort((a, b) => b.start - a.start)

  let nextText = copyBuffer
  let lastReplacedStart = copyBuffer.length + 1
  const appliedIds: string[] = []

  for (const match of candidates) {
    if (match.end > lastReplacedStart) continue
    if (nextText.slice(match.start, match.end) !== match.word) continue
    const replacement = mode === "mask" ? buildMaskFallback(match.word) : match.suggestion
    nextText = `${nextText.slice(0, match.start)}${replacement}${nextText.slice(match.end)}`
    lastReplacedStart = match.start
    appliedIds.push(match.id)
  }

  appliedIds.reverse()
  return { text: nextText, appliedCount: appliedIds.length, appliedIds }
}
