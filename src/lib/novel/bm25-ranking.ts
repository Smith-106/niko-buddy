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
  const qTokens = tokenizeForBm25(query)
  if (qTokens.length === 0 || docs.length === 0) {
    return docs.map((d) => ({ id: d.id, score: 0 }))
  }

  const docTokens = docs.map((d) => tokenizeForBm25(d.text))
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

  // 实体前缀提及 + 别名命中
  const entityMentions: string[] = []
  const facets: QueryDecomposition["facets"] = {}
  for (const [facet, prefix] of ENTITY_PREFIXES) {
    // 实体名：中文/字母数字/下划线，非贪婪；不跨连接词（和/与/及/在/的/和空白）
    const re = new RegExp(prefix + "([^\\s和与及在的,，。！？、:：]{1,24})", "g")
    let m: RegExpExecArray | null
    while ((m = re.exec(work)) !== null) {
      const name = m[1]
      entityMentions.push(prefix + name)
      if (!facets[facet]) facets[facet] = name
      work = work.replace(m[0], " ")
    }
  }
  if (opts.aliases) {
    for (const [alias, canon] of opts.aliases) {
      if (alias && work.includes(alias)) {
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
  | "entity_fact"
  | "continuity_check"
  | "style_lookup"
  | "scene_search"

export function classifyNovelIntent(d: QueryDecomposition): QueryIntent {
  if (d.verbatim.length > 0) return "verbatim_lookup"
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
