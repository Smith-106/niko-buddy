/**
 * R-inkos-4 (23-inkos-coverage roadmap P1): BM25 Ranking — 词项级精确评分.
 *
 * 架构需求参考（独立洁净室设计实现，未复制上游源码）：reference/inkos packages/core/src/retrieval（SQLite FTS5/BM25
 * 关键词投影，与向量检索互补召回）— 23 号覆盖审计 2/3 absorb_now；实码校准
 * 确认 search-adapter 已有 keyword 召回分支（searchWiki，非算法评分）后，
 * 本模块补 BM25 算法级评分，作为 keyword 分支的排序增强（纯函数，可独立
 * 测试，未来可注入 search-adapter 排序）。
 *
 * 中文处理：无第三方分词依赖（桌面单机零外部服务纪律），采用字符 bigram +
 * ASCII 词元混合切分——中文信息检索的确定性基线做法。
 *
 * 64 号实施（63 号共识 §6 缺口 10）：zero-LLM 查询分解（fidelis 模式）——
 * 查询分类/verbatim 前置闸门/子查询分解，全部确定性纯函数零 LLM，与既有
 * BM25 评分拼成纯本地检索路径。
 */

import {
  routeNovelQueryTier,
  splitDualLevelKeywords,
  type DualLevelKeywords,
  type NovelQueryTier,
} from "./retrieval-confidence-gate"

/** BM25 参数（标准默认：Okapi k1=1.5, b=0.75）。 */
export const BM25_K1 = 1.5
export const BM25_B = 0.75

export interface RankedDoc {
  id: string
  score: number
}

/**
 * 确定性中文/混合文本切分：连续 ASCII 字母数字串按词元保留（小写化），
 * 其余（CJK 等）按字符 bigram 切分（单字长度文本保留 unigram）。
 */
export function tokenizeForBm25(text: string): string[] {
  const tokens: string[] = []
  const asciiRuns = text.toLowerCase().match(/[a-z0-9]+/g) ?? []
  tokens.push(...asciiRuns)
  // 移除 ASCII run 后按标点/空白/符号分段做 CJK bigram + unigram，避免标点污染相邻双字特征。
  const segments = text
    .replace(/[a-zA-Z0-9]+/g, "\u0000")
    .split(/[\u0000\s\p{P}\p{S}]+/u)
    .filter(Boolean)
  for (const seg of segments) {
    const chars = [...seg]
    for (let i = 0; i < chars.length; i++) {
      if (i + 1 < chars.length) {
        tokens.push(chars[i] + chars[i + 1])
        tokens.push(chars[i])
      } else {
        tokens.push(chars[i])
      }
    }
  }
  return tokens
}

export interface Bm25Doc {
  id: string
  text: string
}

/** 高频单字中文虚词集合（评分层降噪，避免「的/了/在/是」拉高无关文档 BM25 得分）。 */
const CJK_SINGLE_CHAR_STOPWORDS = new Set([
  "的", "了", "在", "是", "和", "与", "及", "着", "过", "把", "被", "将", "给", "向", "从", "到",
  "对", "为", "而", "但", "却", "也", "都", "就", "还", "又", "很", "更", "最", "不", "没", "无",
  "这", "那", "之", "于", "以", "其", "所", "一", "个", "上", "下", "中", "里", "来", "去", "说",
  "道", "啊", "呢", "吗", "吧", "哦", "嗯",
])

function filterScoringStopwords(tokens: readonly string[]): string[] {
  const filtered = tokens.filter((t) => !(t.length === 1 && CJK_SINGLE_CHAR_STOPWORDS.has(t)))
  return filtered.length > 0 ? filtered : [...tokens]
}

/**
 * BM25 排序：对 docs 按 Okapi BM25 相对 query 评分，降序返回。
 * 确定性：同分按输入序稳定（sort 为稳定排序），零分文档仍返回（调用方可截断）。
 */
export function rankByBm25(
  query: string,
  docs: Bm25Doc[],
  opts: { k1?: number; b?: number } = {},
): RankedDoc[] {
  const k1 = opts.k1 ?? BM25_K1
  const b = opts.b ?? BM25_B
  const rawQTokens = tokenizeForBm25(query)
  if (rawQTokens.length === 0 || docs.length === 0) {
    return docs.map((d) => ({ id: d.id, score: 0 }))
  }
  const qTokens = filterScoringStopwords(rawQTokens)

  const docTokens = docs.map((d) => filterScoringStopwords(tokenizeForBm25(d.text)))
  const docLens = docTokens.map((t) => t.length)
  const avgLen =
    docLens.reduce((s, l) => s + l, 0) / Math.max(docLens.length, 1)
  const N = docs.length

  // df: 包含词项的文档数
  const df = new Map<string, number>()
  for (const tokens of docTokens) {
    const seen = new Set(tokens)
    for (const t of seen) df.set(t, (df.get(t) ?? 0) + 1)
  }
  const idf = (t: string): number => {
    const n = df.get(t) ?? 0
    return Math.log(1 + (N - n + 0.5) / (n + 0.5))
  }

  const scored = docs.map((d, i) => {
    const tf = new Map<string, number>()
    for (const t of docTokens[i]) tf.set(t, (tf.get(t) ?? 0) + 1)
    const len = docLens[i]
    let score = 0
    for (const q of new Set(qTokens)) {
      const f = tf.get(q) ?? 0
      if (f === 0) continue
      const denom = f + k1 * (1 - b + b * (len / avgLen))
      score += idf(q) * ((f * (k1 + 1)) / denom)
    }
    return { id: d.id, score }
  })

  return scored.sort((a, b2) => b2.score - a.score)
}

export interface ScopedBm25Doc extends Bm25Doc {
  subject?: string
}

const CN_DIGIT_VALUES: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}
const CN_UNIT_VALUES: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }

/** 解析阿拉伯数字或中文数字为正整数（如 "十二" -> 12、"一百三十一" -> 131）。 */
export function parseChineseOrArabicInt(raw: string): number | null {
  const s = raw.trim()
  if (!s) return null
  if (/^\d+$/.test(s)) {
    const n = Number.parseInt(s, 10)
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }
  let total = 0
  let section = 0
  let current = 0
  let hasToken = false
  for (const ch of s) {
    if (ch in CN_DIGIT_VALUES) {
      current = CN_DIGIT_VALUES[ch]!
      hasToken = true
    } else if (ch in CN_UNIT_VALUES) {
      const unit = CN_UNIT_VALUES[ch]!
      section += (current === 0 ? 1 : current) * unit
      current = 0
      hasToken = true
    } else if (ch === "万") {
      total += (section + current) * 10000
      section = 0
      current = 0
      hasToken = true
    } else {
      return null
    }
  }
  const value = total + section + current
  return hasToken && value > 0 ? value : null
}

/** 从查询提取章节号线索（不误匹配 第X轮 / 第X题 等非章节序数）。 */
export function extractChapterNumberHint(query: string): number | null {
  const mZh = /第\s*([0-9零〇一二两三四五六七八九十百千万]+)\s*[章回节]/.exec(query)
  if (mZh?.[1]) {
    const parsed = parseChineseOrArabicInt(mZh[1])
    if (parsed !== null) return parsed
  }
  const mSubj = /\bchapter-(?:[^-\s]+-)?(\d+)\b/i.exec(query)
  if (mSubj?.[1]) return parseChineseOrArabicInt(mSubj[1])
  const mEn = /\bchapter\s+(\d+)\b/i.exec(query)
  if (mEn?.[1]) return parseChineseOrArabicInt(mEn[1])
  return null
}

/** 基于 subject 前缀判断是否属于目标项目（不检视 poisonType/kind）。 */
export function isSubjectInProjectScope(
  subject: string | undefined,
  project: string | undefined,
): boolean {
  if (!project || !subject || !subject.startsWith("chapter-")) return true
  return subject === `chapter-${project}` || subject.startsWith(`chapter-${project}-`)
}

function parseSubjectTrailingChapter(subject: string | undefined): number | null {
  if (!subject) return null
  const m = /-(\d+)$/.exec(subject)
  return m?.[1] ? Number.parseInt(m[1], 10) : null
}

/**
 * 作用域隔离 + 章节号优先的确定性 Canon BM25 排序（与 Rust Channel-A 口径对齐）。
 */
export function rankScopedCanonDocs(
  query: string,
  docs: ScopedBm25Doc[],
  opts: {
    project?: string
    scopeIsolation?: boolean
    chapterPrioritization?: boolean
    includeZeroScoreSameChapter?: boolean
    k1?: number
    b?: number
  } = {},
): RankedDoc[] {
  const scopeIsolation = opts.scopeIsolation !== false
  const chapterPrioritization = opts.chapterPrioritization !== false
  const includeZeroScoreSameChapter = opts.includeZeroScoreSameChapter === true
  const inScope =
    scopeIsolation && opts.project
      ? docs.filter((d) => isSubjectInProjectScope(d.subject, opts.project))
      : docs
  const ranked = rankByBm25(query, inScope, { k1: opts.k1, b: opts.b })
  if (!chapterPrioritization) return ranked
  const chapterHint = extractChapterNumberHint(query)
  if (chapterHint === null) return ranked
  const subjectById = new Map<string, string | undefined>()
  for (const d of inScope) subjectById.set(d.id, d.subject)
  const prioritized: RankedDoc[] = []
  const rest: RankedDoc[] = []
  for (const r of ranked) {
    const sameChapter = parseSubjectTrailingChapter(subjectById.get(r.id)) === chapterHint
    if (sameChapter && (includeZeroScoreSameChapter || r.score > 0)) {
      prioritized.push(r)
    } else {
      rest.push(r)
    }
  }
  return prioritized.length > 0 ? [...prioritized, ...rest] : ranked
}

// ============================================================================
// 64 号实施（63 号共识 §6 缺口 10）：zero-LLM 查询分解（fidelis 模式吸收）
// ============================================================================

/**
 * 查询分解结果：verbatim 字面量 / 实体提及 / 残查询。
 * 纯函数零 LLM：引号提取 + 实体前缀识别 + 残查询裁剪。
 */
export interface QueryDecomposition {
  original: string
  /** 引号字面量（「」“”『』"" 提取，长度≥1 的非空白串）。 */
  verbatim: string[]
  /** 实体前缀提及（character:/location:/item: 前缀标记，或已知别名命中）。 */
  entityMentions: string[]
  /** 实体分面（最多各 1）。 */
  facets: { character?: string; location?: string; item?: string }
  /** 去除 verbatim/实体后的残查询（空白归一）。 */
  rest: string
}

const QUOTE_PAIRS: Array<[string, string]> = [
  ["「", "」"],
  ["“", "”"],
  ["『", "』"],
  ['"', '"'],
]

const ENTITY_PREFIXES: Array<[keyof QueryDecomposition["facets"], string]> = [
  ["character", "character:"],
  ["location", "location:"],
  ["item", "item:"],
]

/**
 * 分解查询为 verbatim 字面量 + 实体提及 + 残查询。
 * 确定性：同输入同输出；无引号/实体时 rest 为原始查询。
 */
export function decomposeNovelQuery(
  query: string,
  opts: { aliases?: ReadonlyMap<string, string> } = {},
): QueryDecomposition {
  const original = query
  let work = query
  const verbatim: string[] = []

  // 引号字面量提取（支持四组引号；括号内不得含嵌套同组引号）
  for (const [open, close] of QUOTE_PAIRS) {
    for (;;) {
      const start = work.indexOf(open)
      if (start === -1) break
      const end = work.indexOf(close, start + open.length)
      if (end === -1) break
      const literal = work.slice(start + open.length, end).trim()
      if (literal) verbatim.push(literal)
      work = work.slice(0, start) + " " + work.slice(end + close.length)
    }
  }

  // 实体前缀提及 + 别名命中（先 matchAll 再移除，避免 exec 循环中改写 work 引发 lastIndex 错位）
  const entityMentions: string[] = []
  const facets: QueryDecomposition["facets"] = {}
  for (const [facet, prefix] of ENTITY_PREFIXES) {
    // 实体名：中文/字母数字/下划线，非贪婪；不跨连接词（和/与/及/在/的/和空白）
    const re = new RegExp(prefix + "([^\\s和与及在的,，。！？、:：]{1,24})", "g")
    const matches = Array.from(work.matchAll(re))
    if (matches.length === 0) continue
    for (const m of matches) {
      const name = m[1]
      if (!name) continue
      entityMentions.push(prefix + name)
      if (!facets[facet]) facets[facet] = name
    }
    work = work.replace(re, " ")
  }
  if (opts.aliases) {
    // 别名按长度降序匹配，防短别名抢先截断长别名
    const sortedAliases = [...opts.aliases.entries()]
      .filter(([alias]) => Boolean(alias))
      .sort((a, b) => b[0].length - a[0].length)
    for (const [alias, canon] of sortedAliases) {
      if (work.includes(alias)) {
        entityMentions.push(`character:${canon}`)
        if (!facets.character) facets.character = canon
        work = work.split(alias).join(" ")
      }
    }
  }

  const rest = work.replace(/\s+/g, " ").trim()
  return { original, verbatim, entityMentions, facets, rest }
}

/**
 * 查询意图分类（确定性规则表，零 LLM）：
 * - verbatim_lookup：存在 verbatim 字面量 → 字面量精确查找优先
 * - entity_fact：存在实体分面 → 实体事实查询
 * - continuity_check：残查询含时序词 → 连续性核查
 * - style_lookup：含风格/文风词 → 风格查询
 * - scene_search：其余 → 场景/剧情搜索
 */
export type QueryIntent =
  | "verbatim_lookup"
  | "broad_inventory"
  | "entity_fact"
  | "continuity_check"
  | "style_lookup"
  | "scene_search"

const BROAD_INVENTORY_INTENT_RE =
  /(?:列出所有|全部登场|所有未回收|一共有多少|全部.{0,6}(?:角色|人物|伏笔|设定|章节|势力|线索|道具|关系)|盘点.{0,6}(?:所有|全部|伏笔|人物|线索|角色)|梳理全部|汇总所有)/

export function classifyNovelIntent(d: QueryDecomposition): QueryIntent {
  if (d.verbatim.length > 0) return "verbatim_lookup"
  if (BROAD_INVENTORY_INTENT_RE.test(d.original)) return "broad_inventory"
  if (d.facets.character || d.facets.location || d.facets.item) return "entity_fact"
  const r = d.rest
  if (/(之前|之后|后来|先|顺序|几天前|何时|哪一(chapter|章)|时序)/.test(r)) return "continuity_check"
  if (/(文风|风格|写法|口吻|笔触|腔调)/.test(r)) return "style_lookup"
  return "scene_search"
}

/**
 * 查询计划：intent + 分解 + 分支路由剪枝 + verbatim 前置闸门结果。
 * 纯函数零 LLM；verbatim 闸门：字面量逐条对 corpusTitles 做精确子串匹配，
 * 全部命中 → pass（keyword 保底直出）；部分/未命中 → 普通路径。
 */
export interface QueryPlan {
  intent: QueryIntent
  decomposition: QueryDecomposition
  /** 各分支是否参与检索（按 intent 剪枝）。 */
  route: { keyword: boolean; vector: boolean; canon: boolean; graph: boolean; recentChapters: boolean }
  verbatimGate: { pass: boolean; hits: string[]; missed: string[] }
  /** MOD-06-ts 三级零成本查询路由档位（skip / llm / default）。 */
  tier?: NovelQueryTier
  /** MOD-06-ts 双层关键词抽取（ll_keywords 具体实体 vs hl_keywords 跨章主题）。 */
  dualLevel?: DualLevelKeywords
}

export function buildQueryPlan(
  query: string,
  corpusTitles?: ReadonlySet<string>,
): QueryPlan {
  const decomposition = decomposeNovelQuery(query)
  const intent = classifyNovelIntent(decomposition)
  const tierDecision = routeNovelQueryTier(query)
  const dualLevel = splitDualLevelKeywords(query)

  let route: QueryPlan["route"]
  if (tierDecision.tier === "skip") {
    route = { keyword: false, vector: false, canon: false, graph: false, recentChapters: false }
  } else {
    switch (intent) {
      case "verbatim_lookup":
        route = { keyword: true, vector: false, canon: true, graph: false, recentChapters: true }
        break
      case "entity_fact":
        route = { keyword: true, vector: true, canon: true, graph: true, recentChapters: false }
        break
      case "continuity_check":
        route = { keyword: true, vector: true, canon: true, graph: false, recentChapters: true }
        break
      case "style_lookup":
        route = { keyword: true, vector: false, canon: false, graph: false, recentChapters: false }
        break
      default:
        route = {
          keyword: true,
          vector: true,
          canon: true,
          graph: true,
          recentChapters: true,
        }
    }
  }

  // verbatim 前置闸门
  const hits: string[] = []
  const missed: string[] = []
  if (corpusTitles) {
    for (const v of decomposition.verbatim) {
      const found = [...corpusTitles].some((t) => t.includes(v) || v.includes(t))
      if (found) hits.push(v)
      else missed.push(v)
    }
  }
  const pass = decomposition.verbatim.length > 0 && hits.length === decomposition.verbatim.length

  return {
    intent,
    decomposition,
    route,
    verbatimGate: { pass, hits, missed },
    tier: tierDecision.tier,
    dualLevel,
  }
}

// ──────────────────────────────────────────────────────────────────────────
// R5-A01: 章节前缀剥离 + 仅 bigram/ASCII PRF+RRF 重排 + Channel-A Protected 装配
// ──────────────────────────────────────────────────────────────────────────

export interface ChannelACanonDoc extends ScopedBm25Doc {
  tier?: string
}

export interface ScopedCanonPrfOptions {
  project?: string
  scopeIsolation?: boolean
  chapterPrioritization?: boolean
  includeZeroScoreSameChapter?: boolean
  rrfK?: number
  prfWeight?: number
  feedbackTopDocs?: number
  maxExpansionTerms?: number
  k1?: number
  b?: number
}

export interface AssembleChannelAOptions extends ScopedCanonPrfOptions {
  hardInjectProtected?: boolean
  limit?: number
}

const CHAPTER_HINT_STRIP_RE =
  /[（(]?\s*(?:第\s*[0-9零一二两三四五六七八九十百千]+\s*章|chapter-\d+|ch(?:apter)?\s*\d+)\s*[）)]?/gi

const CROSS_CHAPTER_CONTINUITY_RE = /(伏笔|回收进度|进度核查|前文回顾|线索回顾)/

/** 剥离查询中的显式章节号前缀/标签，防止数字与「章」字产生跨章伪共现。 */
export function stripChapterHintForScoring(query: string): string {
  const stripped = query.replace(CHAPTER_HINT_STRIP_RE, " ").replace(/\s+/g, " ").trim()
  return stripped.length > 0 ? stripped : query.trim()
}

/** 识别明确要求跨越前文连续性/伏笔追踪的查询（不强制用当章注入压制跨章高相关命中）。 */
export function isCrossChapterContinuityQuery(query: string): boolean {
  return CROSS_CHAPTER_CONTINUITY_RE.test(query)
}

interface BigramDocTf {
  id: string
  tf: Map<string, number>
  len: number
}

interface BigramCorpusStats {
  docTfs: BigramDocTf[]
  corpusDf: Map<string, number>
  avgLen: number
}

function buildBigramCorpusStats(docs: readonly ScopedBm25Doc[]): BigramCorpusStats {
  const corpusDf = new Map<string, number>()
  let totalLen = 0
  const docTfs = docs.map((d) => {
    const tf = new Map<string, number>()
    let len = 0
    for (const tok of tokenizeForBm25(d.text)) {
      if (tok.length < 2) continue
      len += 1
      if (!tf.has(tok)) corpusDf.set(tok, (corpusDf.get(tok) ?? 0) + 1)
      tf.set(tok, (tf.get(tok) ?? 0) + 1)
    }
    totalLen += len
    return { id: d.id, tf, len }
  })
  return {
    docTfs,
    corpusDf,
    avgLen: docTfs.length > 0 ? totalLen / docTfs.length || 1 : 1,
  }
}

function extractBigramExpansionTerms(
  feedbackTexts: readonly string[],
  excludeTerms: ReadonlySet<string>,
  maxTerms: number,
  corpusDf?: ReadonlyMap<string, number>,
  corpusSize = 0,
): string[] {
  if (feedbackTexts.length === 0 || maxTerms <= 0) return []
  const df = new Map<string, number>()
  const tfTotal = new Map<string, number>()
  for (const text of feedbackTexts) {
    const seen = new Set<string>()
    for (const tok of tokenizeForBm25(text)) {
      // 严禁将单字 unigram 作为 PRF 扩展词（防「的/在/有/是/者/不」跨文档伪桥接）
      if (tok.length < 2 || excludeTerms.has(tok)) continue
      // 剔除全池仅出现 1 次的 hapax bigram，避免无桥接能力词占据扩展槽位
      if (corpusDf && (corpusDf.get(tok) ?? 0) < 2) continue
      tfTotal.set(tok, (tfTotal.get(tok) ?? 0) + 1)
      if (!seen.has(tok)) {
        seen.add(tok)
        df.set(tok, (df.get(tok) ?? 0) + 1)
      }
    }
  }
  const idfOf = (tok: string): number => {
    if (!corpusDf || corpusSize <= 0) return 0
    const cdf = corpusDf.get(tok) ?? 0
    return Math.log((corpusSize - cdf + 0.5) / (cdf + 0.5) + 1)
  }
  return Array.from(tfTotal.entries())
    .sort((a, b) => {
      const dfDiff = (df.get(b[0]) ?? 0) - (df.get(a[0]) ?? 0)
      if (dfDiff !== 0) return dfDiff
      const tfDiff = b[1] - a[1]
      if (tfDiff !== 0) return tfDiff
      if (corpusDf && corpusSize > 0) {
        const idfDiff = idfOf(b[0]) - idfOf(a[0])
        if (Math.abs(idfDiff) > 1e-12) return idfDiff
      }
      return a[0].localeCompare(b[0])
    })
    .slice(0, maxTerms)
    .map(([tok]) => tok)
}

function buildPositiveRankMap(ranked: readonly RankedDoc[]): Map<string, number> {
  const ranks = new Map<string, number>()
  let rank = 1
  for (const item of ranked) {
    if (item.score > 0) {
      ranks.set(item.id, rank)
      rank += 1
    }
  }
  return ranks
}

function rankByBigramOnlyBm25(
  terms: readonly string[],
  stats: BigramCorpusStats,
  k1 = 1.5,
  b = 0.75,
): RankedDoc[] {
  const qSet = Array.from(new Set(terms.filter((t) => t.length >= 2)))
  if (qSet.length === 0 || stats.docTfs.length === 0) {
    return stats.docTfs.map((d) => ({ id: d.id, score: 0 }))
  }
  const { docTfs, corpusDf, avgLen } = stats
  const totalDocs = docTfs.length
  const idf = new Map<string, number>()
  for (const term of qSet) {
    const df = corpusDf.get(term) ?? 0
    idf.set(term, Math.log((totalDocs - df + 0.5) / (df + 0.5) + 1))
  }
  return docTfs
    .map((d) => {
      let score = 0
      for (const term of qSet) {
        const f = d.tf.get(term) ?? 0
        if (f === 0) continue
        const termIdf = idf.get(term) ?? 0
        score += termIdf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (d.len / avgLen))))
      }
      return { id: d.id, score }
    })
    .sort((x, y) => y.score - x.score)
}

/**
 * R5-A01: 作用域隔离 + bigram/ASCII 1-hop PRF + RRF 重排。
 * 默认 `includeZeroScoreSameChapter = false`，仅当显式传入 `true` 时提升零分同章项。
 */
export function rankScopedCanonDocsWithPrf(
  query: string,
  docs: readonly ScopedBm25Doc[],
  opts: ScopedCanonPrfOptions = {},
): RankedDoc[] {
  const scopeIsolation = opts.scopeIsolation !== false
  const chapterPrioritization = opts.chapterPrioritization !== false
  const includeZeroScoreSameChapter = opts.includeZeroScoreSameChapter === true
  const rrfK = opts.rrfK ?? 20
  const prfWeight = opts.prfWeight ?? 0.25
  const feedbackTopDocs = opts.feedbackTopDocs ?? 3
  const maxExpansionTerms = opts.maxExpansionTerms ?? 16

  const scopedDocs =
    scopeIsolation && opts.project
      ? docs.filter((d) => isSubjectInProjectScope(d.subject, opts.project))
      : [...docs]
  if (scopedDocs.length === 0) return []

  const docById = new Map(scopedDocs.map((d, idx) => [d.id, { doc: d, idx }]))
  const chapterHint = extractChapterNumberHint(query)
  const isCrossCh = isCrossChapterContinuityQuery(query)
  const scoringQuery = stripChapterHintForScoring(query)
  const bm25Opts = { k1: opts.k1, b: opts.b }

  const baseRanked = rankByBm25(scoringQuery, scopedDocs, bm25Opts)
  const baseRankMap = buildPositiveRankMap(baseRanked)

  let prfRankMap = new Map<string, number>()
  if (baseRankMap.size > 0) {
    const positives = baseRanked.filter((r) => r.score > 0)
    const feedbackOrdered =
      chapterHint !== null && !isCrossCh
        ? [
            ...positives.filter(
              (r) => parseSubjectTrailingChapter(docById.get(r.id)?.doc.subject) === chapterHint,
            ),
            ...positives.filter(
              (r) => parseSubjectTrailingChapter(docById.get(r.id)?.doc.subject) !== chapterHint,
            ),
          ]
        : positives
    const feedbackTexts = feedbackOrdered
      .slice(0, feedbackTopDocs)
      .map((r) => docById.get(r.id)?.doc.text ?? "")
      .filter((t) => t.length > 0)
    const baseTokens = new Set(tokenizeForBm25(scoringQuery))
    const corpusStats = buildBigramCorpusStats(scopedDocs)
    const expansionTerms = extractBigramExpansionTerms(
      feedbackTexts,
      baseTokens,
      maxExpansionTerms,
      corpusStats.corpusDf,
      scopedDocs.length,
    )
    if (expansionTerms.length > 0) {
      const prfRanked = rankByBigramOnlyBm25(
        expansionTerms,
        corpusStats,
        opts.k1 ?? 1.5,
        opts.b ?? 0.75,
      )
      prfRankMap = buildPositiveRankMap(prfRanked)
    }
  }

  const fused: RankedDoc[] = scopedDocs.map((doc) => {
    const bRank = baseRankMap.get(doc.id)
    const pRank = prfRankMap.get(doc.id)
    const score =
      (bRank !== undefined ? 1 / (rrfK + bRank) : 0) +
      (pRank !== undefined ? prfWeight / (rrfK + pRank) : 0)
    return { id: doc.id, score }
  })

  return fused.sort((a, b) => {
    if (chapterPrioritization && chapterHint !== null && !isCrossCh) {
      const aSame = parseSubjectTrailingChapter(docById.get(a.id)?.doc.subject) === chapterHint
      const bSame = parseSubjectTrailingChapter(docById.get(b.id)?.doc.subject) === chapterHint
      const aBoost = aSame && (includeZeroScoreSameChapter || a.score > 0) ? 1 : 0
      const bBoost = bSame && (includeZeroScoreSameChapter || b.score > 0) ? 1 : 0
      if (bBoost !== aBoost) return bBoost - aBoost
    }
    const diff = b.score - a.score
    if (Math.abs(diff) > 1e-12) return diff
    return (docById.get(a.id)?.idx ?? 0) - (docById.get(b.id)?.idx ?? 0)
  })
}

/**
 * R5-A01 Channel-A 显式装配：当启用 `hardInjectProtected` 时，在同章正得分词汇命中之后
 * 追加同章 `tier === "protected"` 设定块（跨章伏笔回顾查询不压制跨章正得分命中）。
 */
export function assembleScopedChannelACanon(
  query: string,
  docs: readonly ChannelACanonDoc[],
  opts: AssembleChannelAOptions = {},
): RankedDoc[] {
  const ranked = rankScopedCanonDocsWithPrf(query, docs, {
    ...opts,
    includeZeroScoreSameChapter: false,
  })
  const chapterHint = extractChapterNumberHint(query)
  const isCrossCh = isCrossChapterContinuityQuery(query)
  const hardInjectProtected = opts.hardInjectProtected === true

  let assembled = ranked
  if (hardInjectProtected && chapterHint !== null && !isCrossCh && opts.chapterPrioritization !== false) {
    const docById = new Map(docs.map((d) => [d.id, d]))
    const isSameChapter = (id: string) =>
      parseSubjectTrailingChapter(docById.get(id)?.subject) === chapterHint
    const samePositive: RankedDoc[] = []
    const sameProtectedZero: RankedDoc[] = []
    const crossPositive: RankedDoc[] = []
    const restZero: RankedDoc[] = []
    for (const r of ranked) {
      const same = isSameChapter(r.id)
      const isProtected = docById.get(r.id)?.tier === "protected"
      if (same && r.score > 0) samePositive.push(r)
      else if (same && isProtected) sameProtectedZero.push(r)
      else if (r.score > 0) crossPositive.push(r)
      else restZero.push(r)
    }
    assembled = [...samePositive, ...sameProtectedZero, ...crossPositive, ...restZero]
  }

  return typeof opts.limit === "number" && opts.limit >= 0
    ? assembled.slice(0, opts.limit)
    : assembled
}
