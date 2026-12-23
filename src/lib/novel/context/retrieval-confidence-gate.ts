/**
 * retrieval-confidence-gate.ts — MOD-06-ts 置信重排闸门、三级零成本查询路由、
 * 双层关键词路由与图截断声明格式器。
 *
 * 吸收模式：
 *   - skip / llm / default 三级零成本查询路由（routeNovelQueryTier）
 *   - top1 - top2 < τ 置信重排触发闸门（shouldTriggerConfidenceRerank，高置信单跳直出跳过昂贵重排）
 *   - τ = 0.5 multi-query 扇出控制（shouldTriggerMultiQueryFanout）
 *   - ll_keywords（具体实体/事件）vs hl_keywords（跨章主题/因果）双层关键词抽取（splitDualLevelKeywords）
 *   - 图截断声明结构化字段与格式器（formatGraphTruncationNotice / buildGraphTruncationState）
 *
 * 全模块确定性纯函数，零 IO、零 LLM、零 any。
 */

export const DEFAULT_CONFIDENCE_RERANK_TAU = 0.5
export const DEFAULT_MULTI_QUERY_FANOUT_TAU = 0.5

export type NovelQueryTier = "skip" | "llm" | "broad" | "default"

export interface DualLevelKeywordOptions {
  aliases?: ReadonlyMap<string, string>
}

export interface DualLevelKeywords {
  /** 低层关键词：具体实体名、引号字面量、物品/地点、章号、动作事件。 */
  ll_keywords: string[]
  /** 高层关键词：跨章主题、因果推演、伏笔关系、文风/弧线、对比推理。 */
  hl_keywords: string[]
  /** 推荐检索模式：local=实体直查，global=主题图谱，hybrid=双层混合，bypass=跳过。 */
  recommendedMode: "local" | "global" | "hybrid" | "bypass"
}

export interface QueryTierDecision {
  tier: NovelQueryTier
  reason: string
  dualLevel: DualLevelKeywords
}

export interface ScoreCandidateLike {
  relevance?: number
  score?: number
}

export interface ConfidenceRerankGateResult {
  shouldRerank: boolean
  top1: number
  top2: number
  margin: number
  tau: number
  reason: "insufficient_candidates" | "high_confidence_margin" | "low_confidence_margin"
}

export interface MultiQueryFanoutDecision {
  shouldFanout: boolean
  maxQueries: number
  tau: number
  margin: number
  tier: NovelQueryTier
  reason:
    | "tier_skip"
    | "llm_tier_complex"
    | "broad_inventory_fanout"
    | "high_confidence_single_hop"
    | "low_confidence_fanout"
    | "unscored_default_fanout"
}

export type GraphTruncationStage = "graph_nodes" | "graph_related" | "community_summary" | "hybrid"

export interface GraphTruncationNoticeInput {
  truncated?: boolean
  stage?: GraphTruncationStage
  originalCount: number
  retainedCount: number
  reason?: string
}

export interface GraphTruncationState {
  truncated: boolean
  stage: GraphTruncationStage
  originalCount: number
  retainedCount: number
  droppedCount: number
  reason: string
  noticeText: string
}

const SKIP_PHRASES = new Set([
  "你好",
  "您好",
  "谢谢",
  "多谢",
  "感谢",
  "好的",
  "好",
  "收到",
  "明白",
  "知道了",
  "继续",
  "可以",
  "行",
  "嗯",
  "嗯嗯",
  "ok",
  "okay",
  "hi",
  "hello",
  "thanks",
  "thank you",
  "yes",
  "no",
  "ping",
])

const HL_SIGNAL_TERMS = [
  "为什么",
  "为何",
  "原因",
  "因果",
  "动机",
  "伏笔",
  "主线",
  "暗线",
  "主题",
  "象征",
  "格局",
  "关系网",
  "脉络",
  "演进",
  "演变",
  "转变",
  "宿命",
  "冲突",
  "矛盾",
  "对比",
  "比较",
  "影响",
  "后果",
  "总结",
  "梳理",
  "文风",
  "风格",
  "写法",
  "节奏",
  "成长弧",
  "背叛",
  "救赎",
  "悬念",
  "why",
  "cause",
  "causal",
  "motive",
  "motivation",
  "theme",
  "arc",
  "foreshadow",
  "foreshadowing",
  "timeline",
  "compare",
  "relationship",
  "summary",
  "overall",
]

interface CompiledHlSignalTerm {
  term: string
  testRe: RegExp | null
  replaceRe: RegExp | null
}

const COMPILED_HL_SIGNAL_TERMS: readonly CompiledHlSignalTerm[] = HL_SIGNAL_TERMS.map((term) => {
  const isAscii = /^[a-z]+$/i.test(term)
  return {
    term,
    testRe: isAscii ? new RegExp(`\\b${term}\\b`, "i") : null,
    replaceRe: isAscii ? new RegExp(`\\b${term}\\b`, "gi") : null,
  }
})

function isAsciiWordCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

function replaceAliasWithBoundary(text: string, alias: string): { next: string; matched: boolean } {
  if (!alias) return { next: text, matched: false }
  const startsAscii = isAsciiWordCharCode(alias.charCodeAt(0))
  const endsAscii = isAsciiWordCharCode(alias.charCodeAt(alias.length - 1))
  let cursor = 0
  let lastAppend = 0
  let matched = false
  let out = ""

  while (cursor <= text.length - alias.length) {
    const pos = text.indexOf(alias, cursor)
    if (pos === -1) break
    const leftBlocked = startsAscii && pos > 0 && isAsciiWordCharCode(text.charCodeAt(pos - 1))
    const rightPos = pos + alias.length
    const rightBlocked = endsAscii && rightPos < text.length && isAsciiWordCharCode(text.charCodeAt(rightPos))
    if (leftBlocked || rightBlocked) {
      cursor = pos + 1
      continue
    }
    out += text.slice(lastAppend, pos) + " "
    matched = true
    lastAppend = rightPos
    cursor = rightPos
  }

  if (!matched) return { next: text, matched: false }
  out += text.slice(lastAppend)
  return { next: out, matched: true }
}

const LLM_COMPLEXITY_RE =
  /(?:为什么|为何|因果|关系网|如何演进|怎么发展|跨章|多线|伏笔.{0,6}(?:回收|关联)|对比|比较|前因后果|整体脉络|性格转变|why\s+|how\s+did|compare\s+|across\s+chapters|timeline)/i

const QUOTE_LITERAL_RE = /[「“『"]([^」”』"]{1,40})[」”』"]/g
const FACET_MENTION_RE = /(?:character|location|item):([^\s和与及在的,，。！？、:：]{1,24})/g
const CHAPTER_REF_RE = /(?:第\s*\d+\s*章|chapter\s*\d+|ch\s*\d+)/gi

const ZH_STOP_SEGMENTS = new Set([
  "的",
  "了",
  "在",
  "是",
  "有",
  "和",
  "与",
  "及",
  "或",
  "吗",
  "呢",
  "吧",
  "啊",
  "什么",
  "哪里",
  "哪一章",
  "怎么",
  "如何",
  "请问",
  "查找",
  "搜索",
  "查询",
  "一下",
  "关于",
])

function pushUnique(target: string[], seen: Set<string>, value: string): void {
  const clean = value.trim()
  if (!clean || seen.has(clean)) return
  seen.add(clean)
  target.push(clean)
}

/**
 * 双层关键词抽取与路由（ll_keywords 具体实体/事件 vs hl_keywords 跨章主题/因果）。
 */
export function splitDualLevelKeywords(
  query: string,
  opts: DualLevelKeywordOptions = {},
): DualLevelKeywords {
  const trimmed = query.trim()
  const ll_keywords: string[] = []
  const hl_keywords: string[] = []
  const seenLl = new Set<string>()
  const seenHl = new Set<string>()

  if (!trimmed) {
    return { ll_keywords, hl_keywords, recommendedMode: "bypass" }
  }

  let work = trimmed

  // 1) 引号字面量 & 显式分面实体 → 低层具体实体关键词
  QUOTE_LITERAL_RE.lastIndex = 0
  let qm: RegExpExecArray | null
  while ((qm = QUOTE_LITERAL_RE.exec(trimmed)) !== null) {
    pushUnique(ll_keywords, seenLl, qm[1] ?? "")
    work = work.replace(qm[0], " ")
  }

  FACET_MENTION_RE.lastIndex = 0
  let fm: RegExpExecArray | null
  while ((fm = FACET_MENTION_RE.exec(work)) !== null) {
    pushUnique(ll_keywords, seenLl, fm[1] ?? "")
    work = work.replace(fm[0], " ")
  }

  CHAPTER_REF_RE.lastIndex = 0
  let cm: RegExpExecArray | null
  while ((cm = CHAPTER_REF_RE.exec(work)) !== null) {
    pushUnique(ll_keywords, seenLl, cm[0])
    work = work.replace(cm[0], " ")
  }

  if (opts.aliases && opts.aliases.size > 0) {
    const sortedAliases = [...opts.aliases.entries()]
      .filter(([alias]) => alias.length > 0)
      .sort((a, b) => b[0].length - a[0].length)
    for (const [alias, canon] of sortedAliases) {
      const res = replaceAliasWithBoundary(work, alias)
      if (res.matched) {
        pushUnique(ll_keywords, seenLl, canon)
        work = res.next
      }
    }
  }

  // 2) 高层主题/因果/跨章关系词命中 → hl_keywords（使用模块顶层预编译正则表）
  for (const entry of COMPILED_HL_SIGNAL_TERMS) {
    const matched = entry.testRe ? entry.testRe.test(work) : work.includes(entry.term)
    if (matched) {
      pushUnique(hl_keywords, seenHl, entry.term)
      work = entry.replaceRe
        ? work.replace(entry.replaceRe, " ")
        : work.split(entry.term).join(" ")
    }
  }

  // 3) 剩余片段切分（去除虚词后作为具体实体/事件补充进入 ll_keywords）
  const segments = work
    .split(/[\s,，。！？、；;:：()（）【】[\]<>《》\-_/\\]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

  for (const seg of segments) {
    const lowerSeg = seg.toLowerCase()
    if (ZH_STOP_SEGMENTS.has(lowerSeg) || seenHl.has(seg) || seenHl.has(lowerSeg)) continue
    if (SKIP_PHRASES.has(lowerSeg)) continue
    pushUnique(ll_keywords, seenLl, seg)
  }

  let recommendedMode: DualLevelKeywords["recommendedMode"]
  if (ll_keywords.length > 0 && hl_keywords.length > 0) {
    recommendedMode = "hybrid"
  } else if (ll_keywords.length > 0) {
    recommendedMode = "local"
  } else if (hl_keywords.length > 0) {
    recommendedMode = "global"
  } else {
    recommendedMode = "bypass"
  }

  return { ll_keywords, hl_keywords, recommendedMode }
}

const BROAD_INVENTORY_TIER_RE =
  /(?:列出所有|全部登场|所有未回收|一共有多少|全部.{0,6}(?:角色|人物|伏笔|设定|章节|势力|线索|道具|关系)|盘点.{0,6}(?:所有|全部|伏笔|人物|线索|角色)|梳理全部|汇总所有)/

/**
 * skip / broad / llm / default 四级零成本查询路由。
 * - skip: 空白/纯标点/寒暄确认语（零检索成本）
 * - broad: 严格显式全称盘点词（列出所有/全部登场/所有未回收/一共有多少等），走扩池路由并受 40% 预算封顶
 * - llm: 跨章因果推演、多实体关系对比、长复合问句（需扩展重排/图谱）
 * - default: 常规单跳实体/字面/剧情检索
 */
export function routeNovelQueryTier(
  query: string,
  opts: DualLevelKeywordOptions = {},
): QueryTierDecision {
  const trimmed = query.trim()
  const dualLevel = splitDualLevelKeywords(trimmed, opts)

  if (!trimmed) {
    return { tier: "skip", reason: "empty_query", dualLevel }
  }

  const strippedPunct = trimmed.replace(/[\s\p{P}\p{S}]+/gu, "")
  if (!strippedPunct) {
    return { tier: "skip", reason: "punctuation_only", dualLevel }
  }

  if (SKIP_PHRASES.has(trimmed.toLowerCase()) || SKIP_PHRASES.has(strippedPunct.toLowerCase())) {
    return { tier: "skip", reason: "conversational_filler", dualLevel }
  }

  if (BROAD_INVENTORY_TIER_RE.test(trimmed)) {
    return { tier: "broad", reason: "broad_inventory_query", dualLevel }
  }

  if (
    LLM_COMPLEXITY_RE.test(trimmed) ||
    (dualLevel.hl_keywords.length >= 1 && dualLevel.ll_keywords.length >= 2) ||
    dualLevel.hl_keywords.length >= 2
  ) {
    return { tier: "llm", reason: "multi_hop_or_thematic_query", dualLevel }
  }

  return { tier: "default", reason: "single_hop_standard_query", dualLevel }
}

function extractCandidateScore(item: number | ScoreCandidateLike): number | null {
  if (typeof item === "number") {
    return Number.isFinite(item) ? item : null
  }
  if (item && typeof item === "object") {
    const val = typeof item.relevance === "number" ? item.relevance : item.score
    if (typeof val === "number" && Number.isFinite(val)) return val
  }
  return null
}

/**
 * top1 - top2 < τ 置信重排触发闸门（默认 τ = 0.5）。
 * 高置信单跳（margin >= τ）直接短路跳过昂贵重排。
 */
export function shouldTriggerConfidenceRerank(
  candidates: readonly (number | ScoreCandidateLike)[],
  tau: number = DEFAULT_CONFIDENCE_RERANK_TAU,
): ConfidenceRerankGateResult {
  const safeTau = Number.isFinite(tau) && tau >= 0 ? tau : DEFAULT_CONFIDENCE_RERANK_TAU
  const scores = candidates
    .map(extractCandidateScore)
    .filter((s): s is number => s !== null)
    .sort((a, b) => b - a)

  if (scores.length <= 1) {
    return {
      shouldRerank: false,
      top1: scores[0] ?? 0,
      top2: 0,
      margin: Infinity,
      tau: safeTau,
      reason: "insufficient_candidates",
    }
  }

  const top1 = scores[0] ?? 0
  const top2 = scores[1] ?? 0
  const margin = Math.max(0, top1 - top2)

  if (margin >= safeTau) {
    return {
      shouldRerank: false,
      top1,
      top2,
      margin,
      tau: safeTau,
      reason: "high_confidence_margin",
    }
  }

  return {
    shouldRerank: true,
    top1,
    top2,
    margin,
    tau: safeTau,
    reason: "low_confidence_margin",
  }
}

/**
 * τ = 0.5 multi-query 扇出控制：
 * - tier === "skip" → 不扇出（maxQueries = 0）
 * - 高置信单跳（top1 - top2 >= τ 且非 llm tier）→ 不扇出（maxQueries = 1）
 * - 低置信（top1 - top2 < τ）或 llm 复杂推理 → 触发 multi-query 扇出（maxQueries 默认 3）
 */
export function shouldTriggerMultiQueryFanout(params: {
  query: string
  initialCandidates?: readonly (number | ScoreCandidateLike)[]
  tau?: number
  maxQueries?: number
  aliases?: ReadonlyMap<string, string>
  tierDecision?: QueryTierDecision
}): MultiQueryFanoutDecision {
  const tau =
    typeof params.tau === "number" && Number.isFinite(params.tau) && params.tau >= 0
      ? params.tau
      : DEFAULT_MULTI_QUERY_FANOUT_TAU
  const maxQueries = Math.max(2, Math.trunc(params.maxQueries ?? 3))
  const tierDecision = params.tierDecision ?? routeNovelQueryTier(params.query, { aliases: params.aliases })

  if (tierDecision.tier === "skip") {
    return {
      shouldFanout: false,
      maxQueries: 0,
      tau,
      margin: Infinity,
      tier: "skip",
      reason: "tier_skip",
    }
  }

  if (tierDecision.tier === "broad") {
    return {
      shouldFanout: true,
      maxQueries,
      tau,
      margin: 0,
      tier: "broad",
      reason: "broad_inventory_fanout",
    }
  }

  if (tierDecision.tier === "llm") {
    return {
      shouldFanout: true,
      maxQueries,
      tau,
      margin: 0,
      tier: "llm",
      reason: "llm_tier_complex",
    }
  }

  const candidates = params.initialCandidates
  if (!candidates || candidates.length === 0) {
    return {
      shouldFanout: true,
      maxQueries: Math.min(2, maxQueries),
      tau,
      margin: 0,
      tier: tierDecision.tier,
      reason: "unscored_default_fanout",
    }
  }

  const gate = shouldTriggerConfidenceRerank(candidates, tau)
  if (candidates.length === 1) {
    const singleScore = gate.top1
    if (singleScore >= tau) {
      return {
        shouldFanout: false,
        maxQueries: 1,
        tau,
        margin: singleScore,
        tier: tierDecision.tier,
        reason: "high_confidence_single_hop",
      }
    }
    return {
      shouldFanout: true,
      maxQueries,
      tau,
      margin: singleScore,
      tier: tierDecision.tier,
      reason: "low_confidence_fanout",
    }
  }

  if (!gate.shouldRerank) {
    return {
      shouldFanout: false,
      maxQueries: 1,
      tau,
      margin: gate.margin,
      tier: tierDecision.tier,
      reason: "high_confidence_single_hop",
    }
  }

  return {
    shouldFanout: true,
    maxQueries,
    tau,
    margin: gate.margin,
    tier: tierDecision.tier,
    reason: "low_confidence_fanout",
  }
}

/**
 * 构造结构化图截断状态对象（IC-02 透传）。
 */
export function buildGraphTruncationState(
  info: GraphTruncationNoticeInput,
): GraphTruncationState {
  const originalCount = Math.max(0, Math.trunc(info.originalCount))
  const retainedCount = Math.max(0, Math.min(originalCount, Math.trunc(info.retainedCount)))
  const droppedCount = Math.max(0, originalCount - retainedCount)
  const truncated = info.truncated === true || droppedCount > 0
  const stage: GraphTruncationStage = info.stage ?? "graph_nodes"
  const reason = (info.reason ?? (truncated ? "top_k_cap" : "none")).trim() || "top_k_cap"

  if (!truncated || (droppedCount === 0 && info.truncated !== true)) {
    return {
      truncated: false,
      stage,
      originalCount,
      retainedCount,
      droppedCount: 0,
      reason: "none",
      noticeText: "",
    }
  }

  const effectiveDropped = droppedCount > 0 ? droppedCount : Math.max(1, originalCount - retainedCount)
  const noticeText =
    `[图检索截断警示] stage=${stage}：下游图检索结果已截断` +
    `（原始 ${originalCount} 条，保留 ${retainedCount} 条，省略 ${effectiveDropped} 条；原因：${reason}）。`

  return {
    truncated: true,
    stage,
    originalCount,
    retainedCount,
    droppedCount: effectiveDropped,
    reason,
    noticeText,
  }
}

/**
 * 图截断声明格式器：未截断返回空串；截断时输出结构化警示声明供注入上下文。
 */
export function formatGraphTruncationNotice(info: GraphTruncationNoticeInput): string {
  return buildGraphTruncationState(info).noticeText
}
