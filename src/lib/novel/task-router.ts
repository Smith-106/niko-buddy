/**
 * 主脑任务路由模块
 * 自动识别用户输入意图，将写作请求路由到对应能力
 */

export type NovelTaskIntent =
  | "write_chapter"        // 写新章节
  | "continue_chapter"     // 续写章节
  | "rewrite_chapter"      // 改写章节
  | "polish_chapter"       // 润色章节
  | "review_chapter"       // 审稿
  | "lint_chapter"         // 连贯性检查
  | "generate_outline"     // 生成大纲
  | "search_plot"          // 剧情搜索
  | "extract_memory"       // 章节摄取
  | "character_query"      // 人物查询
  | "foreshadowing_query"  // 伏笔查询
  | "timeline_query"       // 时间线查询
  | "setting_query"        // 设定查询
  | "general_chat"         // 一般对话

/**
 * P1-IMP-07：KbIntent 五值——与 reference/REFERENCE-KB-VIEW.json 的
 * routing.agent intent 值域对齐（plan/draft/revise/lookup/style）。
 * 由 NovelTaskIntent 穷举映射（KB_INTENT_ALIASES），供检索路由门消费。
 */
export type KbIntent = "plan" | "draft" | "revise" | "lookup" | "style"

export const KB_INTENTS: readonly KbIntent[] = ["plan", "draft", "revise", "lookup", "style"]

/**
 * P1-IMP-07：NovelTaskIntent → KbIntent 穷举映射（Record<NovelTaskIntent,KbIntent>
 * 编译期防漏——新增 intent 未映射即 TS 报错）。三模型共识（qwen D2 方案）。
 */
export const KB_INTENT_ALIASES: Record<NovelTaskIntent, KbIntent> = {
  write_chapter: "draft",
  continue_chapter: "draft",
  rewrite_chapter: "revise",
  polish_chapter: "style",
  review_chapter: "revise",
  lint_chapter: "lookup",
  generate_outline: "plan",
  search_plot: "lookup",
  extract_memory: "plan",
  character_query: "lookup",
  foreshadowing_query: "lookup",
  timeline_query: "lookup",
  setting_query: "lookup",
  general_chat: "lookup",
}

import { triageInterventionScope, type ArbiterInterventionScope } from "./arbiter-triage"

export function toKbIntent(intent: NovelTaskIntent): KbIntent {
  return KB_INTENT_ALIASES[intent]
}

export interface TaskRouteResult {
  intent: NovelTaskIntent
  confidence: number
  chapterNumber?: number
  extractedParams: Record<string, string>
  /** MOD-09 Arbiter 分诊：区分局部热修 (hot_fix) vs 整章重构 (revise)。 */
  interventionScope?: ArbiterInterventionScope
}

interface IntentPattern {
  intent: NovelTaskIntent
  patterns: RegExp[]
  keywords: string[]
  weight: number
}

const INTENT_PATTERNS: IntentPattern[] = [
  {
    intent: "write_chapter",
    patterns: [
      /^(写|生成|创作|撰写)\s*(第\s*\d+\s*章|新章节|下一章)/,
      /^(开始|帮我)(写|创作|生成)\s*(第\s*\d+\s*章|章节)/,
      /生成\s*(第\s*\d+\s*章|新的?一?章)/,
      /(?<![重改续新])写\s*第\s*\d+\s*章/,
      /^(write|generate|create|draft)\s*(chapter|ch\.?)\s*\d+/i,
      /^(write|generate|create)\s*(a\s*)?(new|next)\s*chapter\b/i,
      /(根据|按照).*(第\s*[\d一二三四五六七八九十百〇零两]+\s*章).*(章纲|大纲|细纲).*(生成|写|创作|撰写).*(正文|章节)?/,
      /(根据|按照).*(章纲|大纲|细纲).*(生成|写|创作|撰写).*(正文|章节)/,
      // TASK-001：章节页交接模板（main-control-handoff.ts:26-29 buildChapterDraftGoal
      // → `为「第12章 旧梦」生成本章草稿`）。上面全部以写/生成/创作/撰写动词锚定 `^`，
      // 而交接文案以「为」开头，全部失配。此条只锚定该模板形状：
      // 介词（为/给）+ 引号包裹的「第N章 + 标题」+ 生成(本章|该章|这章)草稿。
      // 必须保持全锚定——裸 /生成本章草稿/ 会误命中「为什么要生成本章草稿？」
      // 「生成本章草稿的验收标准有哪些？」「他说「生成本章草稿」是什么意思」等提及/否定句。
      // 代词限定 本章|该章|这章（不含「大纲」），「生成大纲草稿」仍归 generate_outline。
      // N 的字符类复用 CHAPTER_NUMBER_PATTERNS 的中文数字集合（含 千/〇/零/两）。
      //
      // B4（复核阻断）：尾端必须 `$` 全锚定。此前只锚 `^` 不锚 `$`，于是任何以该模板
      // 开头、后面拖了问题/统计/释义尾巴的句子都整条命中：
      //   「为「第12章 旧梦」生成本章草稿吗？」
      //   「为「第12章 旧梦」生成本章草稿的验收标准有哪些？」
      //   「为「第12章 旧梦」生成本章草稿的字数统计」
      //   「为「第12章 旧梦」生成本章草稿是什么意思」
      // 而路由判 write_chapter 会在 main-control 装配层武装 run_chapter_workflow
      // （resolveRequiredToolsOnce），误命中即跑完整条深章流水线（数分钟 + LLM 成本）
      // 并把正文当答案交付——正是 RV-01 要消灭的代价。
      // 尾锚只放行句末标点（。！!），不允许 `？`/后缀从句：带问号的是提问，不是指令。
      // 不得为了好写而放宽成不锚定（放宽即复活上述四类误命中）。
      /^[为给]\s*[「“"]\s*第\s*[\d一二三四五六七八九十百千〇零两]+\s*章[^」”"]*[」”"]\s*生成\s*(本章|该章|这章)\s*草稿\s*[。！!]?\s*$/,
    ],
    keywords: ["写章节", "生成章节", "创作章节", "新章节", "写第", "章纲生成正文"],
    weight: 10,
  },
  {
    intent: "continue_chapter",
    patterns: [
      /^(继续|续写|接着写|往下写)/,
      /(继续|续)(写|创作)\s*(第\s*\d+\s*章|当前|这一?章|下去)/,
      /继续\s*(生成|写|创作|撰写)\s*(第\s*[\d一二三四五六七八九十百〇零两]+\s*章|下一章|当前|这一?章|正文|章节)?/,
      /接着(写|往下)/,
      /^(continue|resume)\s*(writing\s*)?(chapter|ch\.?)\s*\d+/i,
      /^(continue|resume)\s*(the\s*)?(current|this|next)\s*chapter\b/i,
    ],
    keywords: ["续写", "继续写", "继续生成", "接着写", "往下写", "继续创作"],
    weight: 12,
  },
  {
    intent: "rewrite_chapter",
    patterns: [
      /^(改写|重写|重新写)\s*(第\s*\d+\s*章|这一段|这段|这一?章)/,
      /(改写|重写|重新)(写|创作)\s*(第\s*\d+\s*章|这)/,
      /把.+(改|重写|换一种写法)/,
    ],
    keywords: ["改写", "重写", "重新写", "换一种写法"],
    weight: 9,
  },
  {
    intent: "polish_chapter",
    patterns: [
      /^(润色|优化|美化|修饰|精修)/,
      /(润色|优化|精修)\s*(一下|这段|这一?章|第\s*\d+\s*章)/,
      /让.+(更|节奏更紧|文笔更好|更流畅)/,
      /帮我.+(润色|优化)/,
    ],
    keywords: ["润色", "优化", "精修", "修饰", "更流畅", "文笔"],
    weight: 9,
  },
  {
    intent: "review_chapter",
    patterns: [
      /^(审稿|审阅|检查|审核)\s*(第\s*\d+\s*章|这一?章|当前)/,
      /(帮我|请)(审稿|审阅|检查)/,
      /有没有.*(人设崩坏|矛盾|问题|错误)/,
      /检查.*(人设|时间线|伏笔|连贯)/,
    ],
    keywords: ["审稿", "审阅", "人设崩坏", "矛盾检查"],
    weight: 9,
  },
  {
    intent: "lint_chapter",
    patterns: [
      /^(连贯性检查|崩坏检查|一致性检查)/,
      /(检查|查看).*(连贯|一致|崩坏|时间线错误|地点错误)/,
      /有没有.*(时间线|地点|能力体系).*(错误|问题|矛盾)/,
    ],
    keywords: ["连贯性检查", "崩坏检查", "时间线错误", "一致性"],
    weight: 8,
  },
  {
    intent: "generate_outline",
    patterns: [
      /^(生成|创建|写)\s*(大纲|总大纲|分卷大纲|细纲)/,
      /(生成|帮我写|创建)\s*(第?\s*\d*\s*卷?\s*大纲|细纲)/,
      /(大纲|细纲)\s*(生成|创建)/,
    ],
    keywords: ["生成大纲", "创建大纲", "写大纲", "细纲", "分卷大纲"],
    weight: 9,
  },
  {
    intent: "search_plot",
    patterns: [
      /^(搜索|查找|找|查)\s*(剧情|情节|伏笔|人物|事件)/,
      /(找|搜|查).*(之前|前面|历史|出现过|提到过)/,
      /哪一?章.*(提到|出现|发生)/,
    ],
    keywords: ["搜索", "查找", "找一下", "哪章提到", "什么时候出现"],
    weight: 7,
  },
  {
    intent: "extract_memory",
    patterns: [
      /^(提取|摄取|生成快照|章节摄取)/,
      /(提取|摄取|生成)\s*(记忆|快照|章节信息)/,
      /重新(提取|生成)\s*(快照|记忆)/,
    ],
    keywords: ["提取记忆", "生成快照", "章节摄取", "重新提取"],
    weight: 8,
  },
  {
    intent: "character_query",
    patterns: [
      /^(.{1,6})(现在|目前|当前)\s*(在哪|状态|怎么样|情况)/,
      /(谁|哪些人物)\s*(出场|出现|在场)/,
      /(.{1,6})(知道|不知道|了解|认识)\s*(什么|谁|哪些)/,
    ],
    keywords: ["人物状态", "在哪里", "知道什么", "不知道什么", "出场人物"],
    weight: 7,
  },
  {
    intent: "foreshadowing_query",
    patterns: [
      /^(伏笔|还有哪些伏笔|未回收的伏笔)/,
      /(还没|未)(回收|解决|揭示)的?(伏笔|悬念|线索)/,
      /伏笔.*(状态|进度|回收)/,
    ],
    keywords: ["伏笔", "未回收", "悬念", "线索", "回收进度"],
    weight: 8,
  },
  {
    intent: "timeline_query",
    patterns: [
      /^(时间线|当前时间|现在是什么时候)/,
      /(时间线|时间)\s*(是|到了|进展到)/,
      /现在(是|到了)\s*(什么时候|哪一天|第几天)/,
    ],
    keywords: ["时间线", "什么时候", "第几天", "时间进展"],
    weight: 7,
  },
  {
    intent: "setting_query",
    patterns: [
      /^(设定|世界观|规则|正史)/,
      /(什么|哪些)\s*(设定|规则|正史)/,
      /(.{1,8})的?(设定|属性|能力|特点)/,
    ],
    keywords: ["设定", "世界观", "正史", "规则", "能力体系"],
    weight: 6,
  },
]

const CHAPTER_NUMBER_PATTERNS = [
  /第\s*(\d+)\s*章/,
  // PAT-G9 (odyssey generalize): include 千 so multi-volume chapter numbers
  // (>1000, e.g. 第一千章) match here and reach parseChineseChapterNumber,
  // which already handles the 千 multiplier (CORR-006). Without 千 in the
  // capture class, 第一千章 failed at this regex and never entered parsing.
  /第\s*([一二三四五六七八九十百千〇零两]+)\s*章/,
  /chapter\s*(\d+)/i,
  /ch\.?\s*(\d+)/i,
]

/**
 * ISS-20260709-006/007/008 三项收敛：路由评分与守卫公共核。
 * - 006（1.6 倍率）：KEYWORD_SCORE_RATIO=0.6 单一真源，MAX_SCORE_MULTIPLIER=1.6=1+0.6。
 * - 007（否定守卫）：NEGATED_OPENING_RE 单一真源，hasNegatedOpening 供 isOpening 共用。
 * - 008（真值守卫）：hasTruthyText 供 routeTask/buildTaskDirective 共用（空/空白即无指令）。
 * 语义与收敛前字面量完全等价。
 */
export const KEYWORD_SCORE_RATIO = 0.6

export const MAX_SCORE_MULTIPLIER = 1 + KEYWORD_SCORE_RATIO

export const NEGATED_OPENING_RE =
  /(?:不要|别|禁止|避免|勿|不用|不需)[^。！？\n]{0,12}(?:第一章|第\s*1\s*章|开篇章节|小说开头|开篇|开局|首章)/

/**
 * ISS-20260709-007 统一否定守卫：否定词表单一真源。
 * NEGATED_OPENING_RE 与 isNegatedBefore 共用同一组否定词，不另建清单。
 */
export const NEGATION_WORD_RE = /(?:不要|不需要|不用|不必|无需|禁止|避免|勿|别)/

/**
 * 判定 `index` 位置上的触发词是否被否定（同一小句内前置否定）。
 *
 * 以标点/换行为小句边界：`不要重复第一章的内容，继续写` 中的“继续写”不被否定。
 * 窗口上限 12 字，避免跨短语误伤（如“不要担心，直接写第一章”仍算非否定）。
 */
export function isNegatedBefore(text: string, index: number): boolean {
  const start = Math.max(0, index - 12)
  const window = text.slice(start, index)
  const boundary = Math.max(
    window.lastIndexOf("，"),
    window.lastIndexOf(","),
    window.lastIndexOf("。"),
    window.lastIndexOf("."),
    window.lastIndexOf("；"),
    window.lastIndexOf(";"),
    window.lastIndexOf("！"),
    window.lastIndexOf("？"),
    window.lastIndexOf("\n"),
  )
  const clause = boundary >= 0 ? window.slice(boundary + 1) : window
  return NEGATION_WORD_RE.test(clause)
}

/**
 * 触发词是否至少有一处未被否定（ISS-20260709-007）。
 *
 * 逐处判定而非“整句含否定词”：`别写第2章，写第3章` 中第 3 章那处未否定，
 * 因此仍是写章请求；`不要写第2章` 两处全被否定，才抑制该意图。
 */
export function hasUnnegatedPatternMatch(text: string, pattern: RegExp): boolean {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`
  for (const match of text.matchAll(new RegExp(pattern.source, flags))) {
    if (match.index !== undefined && !isNegatedBefore(text, match.index)) return true
  }
  return false
}

/** 关键词版本（`includes` 等价语义，逐处判定否定）。 */
export function hasUnnegatedKeyword(text: string, keyword: string): boolean {
  if (!keyword) return false
  let index = text.indexOf(keyword)
  while (index >= 0) {
    if (!isNegatedBefore(text, index)) return true
    index = text.indexOf(keyword, index + 1)
  }
  return false
}

/** 真值守卫：去空白后非空即为有效指令（与 `if (!trimmed)` 等价，收敛三处重复）。 */
export function hasTruthyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

/** 否定守卫：开篇关键词被否定词前置修饰时视为非开篇请求（CORR-005 收敛）。 */
export function hasNegatedOpening(text: string): boolean {
  return NEGATED_OPENING_RE.test(text)
}

/** 章节号真值守卫：`!== undefined` 重复收敛（与 hasTruthyText 同族）。 */
export function hasChapterNumber(value: number | undefined): value is number {
  return value !== undefined
}

export function routeTask(userInput: string): TaskRouteResult {
  // ISS-20260709-006/007/008：真值守卫收敛（与 buildTaskDirective/isOpening 共用）。
  const trimmed = userInput.trim()
  if (!hasTruthyText(trimmed)) {
    return { intent: "general_chat", confidence: 1, extractedParams: {} }
  }

  if (isOpeningChapterRequest(trimmed)) {
    const chapterNumber = extractOpeningChapterNumber(trimmed)
    const extractedParams: Record<string, string> = {}
    /* v8 ignore next */
    if (hasChapterNumber(chapterNumber)) {
      extractedParams.chapterNumber = String(chapterNumber)
    }
    return {
      intent: "write_chapter",
      confidence: 1,
      chapterNumber,
      extractedParams,
    }
  }

  const scores: { intent: NovelTaskIntent; score: number }[] = []

  for (const intentDef of INTENT_PATTERNS) {
    let score = 0

    // 正则匹配（ISS-20260709-007：逐处否定守卫，全被否定的触发词不计分）
    for (const pattern of intentDef.patterns) {
      if (hasUnnegatedPatternMatch(trimmed, pattern)) {
        score += intentDef.weight
        break
      }
    }

    // 关键词匹配（ISS-20260709-006：1.6 倍率收敛到 KEYWORD_SCORE_RATIO；007 同守卫）
    for (const keyword of intentDef.keywords) {
      if (hasUnnegatedKeyword(trimmed, keyword)) {
        score += intentDef.weight * KEYWORD_SCORE_RATIO
        break
      }
    }

    if (score > 0) {
      scores.push({ intent: intentDef.intent, score })
    }
  }

  // 提取章节号
  const chapterNumber = extractChapterNumber(trimmed)
  const extractedParams: Record<string, string> = {}
  if (hasChapterNumber(chapterNumber)) {
    extractedParams.chapterNumber = String(chapterNumber)
  }

  if (scores.length === 0) {
    // TASK-001：与下方正常返回同形——把 :357 已算出的章节号同时给顶层
    // chapterNumber。此前 general_chat 路径的章节号只存在于 extractedParams，
    // 调用方读 route.chapterNumber 恒为 undefined（「请帮我看看第十章的内容」）。
    return { intent: "general_chat", confidence: 0.5, chapterNumber, extractedParams }
  }

  scores.sort((a, b) => b.score - a.score)
  const best = scores[0]
  // CORR-006 (odyssey): compute maxPossible from the actual max weight, not a
  // hardcoded 16. continue_chapter has weight 12, so its pattern+keyword score
  // is 12 + 12*0.6 = 19.2; the old constant 16 capped it at 100% identically to
  // a weight-10 intent, making relative confidence uncomparable. max score for
  // any intent = weight * (1 + 0.6) = weight * 1.6.
  // ISS-20260709-006：经 MAX_SCORE_MULTIPLIER 收敛（= 1 + KEYWORD_SCORE_RATIO）。
  const maxPossible = Math.max(...INTENT_PATTERNS.map((p) => p.weight * MAX_SCORE_MULTIPLIER))
  const confidence = Math.min(best.score / maxPossible, 1)
  const interventionScope = resolveRouteInterventionScope(trimmed, best.intent)

  return {
    intent: best.intent,
    confidence,
    chapterNumber,
    extractedParams,
    ...(interventionScope ? { interventionScope } : {}),
  }
}

/** MOD-09：为改写/润色类请求分诊 `hot_fix`（段落级局部热修）vs `revise`（整章重构）。 */
export function resolveRouteInterventionScope(
  userInput: string,
  intent: NovelTaskIntent,
): ArbiterInterventionScope | undefined {
  if (intent !== "rewrite_chapter" && intent !== "polish_chapter") return undefined
  const triaged = triageInterventionScope({ userRequest: userInput })
  if (triaged.scope !== "none") return triaged.scope
  return intent === "polish_chapter" ? "hot_fix" : "revise"
}

function extractChapterNumber(text: string): number | undefined {
  // “下一章”类续写请求的目标章节由章节库/会话状态推算，
  // 文本中顺带提到的其他章节号（如“不要重复第一章内容”）只是引用。
  if (hasNextChapterContinuationWording(text)) return undefined

  const openingChapterNumber = extractOpeningChapterNumber(text)
  if (hasChapterNumber(openingChapterNumber)) return openingChapterNumber

  // ISS-20260709-007：优先取未被否定的章节号（“不要写第1章，写第5章” → 5）。
  const unnegatedChapterNumber = firstUnnegatedChapterNumber(text)
  if (hasChapterNumber(unnegatedChapterNumber)) return unnegatedChapterNumber

  for (const pattern of CHAPTER_NUMBER_PATTERNS) {
    const match = text.match(pattern)
    if (match) {
      const num = /^\d+$/.test(match[1])
        ? Number(match[1])
        : parseChineseChapterNumber(match[1])
      if (Number.isFinite(num) && num > 0) return num
    }
  }
  return undefined
}

// “继续生成下一章”类请求：续写语义优先于开篇关键词。
// 修复 issue #9：自定义下一章提示词中出现“开篇200字内必须制造钩子”
// 之类的写作要求时，“开篇/第一章”字样不应把目标章节劫持为第1章。
const NEXT_CHAPTER_CONTINUATION_RE = /下一章|下1章|下章|新的?一章/

function hasNextChapterContinuationWording(text: string): boolean {
  return NEXT_CHAPTER_CONTINUATION_RE.test(text.replace(/\s+/g, ""))
}

// 全文出现明确的“第N章”（N>3）时，说明用户的目标章节并非开篇章节，
// 文本里顺带提到的“开篇/第一章”只是写作要求或剧情引用。
//
// RVF-06：章节号字符类补齐中文数字（与 CHAPTER_NUMBER_PATTERNS 同集合
// `[\d一二三四五六七八九十百千〇零两]`）。旧版 `/第(\d+)章/` 只认阿拉伯数字，
// 于是「为「第十二章 首章」生成本章草稿」判不出“目标章 >3”，落到下面的“首章”分支被取成 1。
//
// `includeChinese=false` 只给 isOpeningChapterRequest 的**意图门**用（原因写在该调用点）：
// 取号要认中文数字；但意图门认了中文数字会把「生成/创作 + 第N章」这类写章请求从
// write_chapter 翻成 general_chat（实测 16 条，因为通用写章意图正则只覆盖阿拉伯数字），
// 以及把「写首章，第五章再回收伏笔」翻成 foreshadowing_query。取号与意图门在此分开，
// 保证本函数的中文数字扩展只影响“取哪个章号”，不影响“判哪个意图”。
function hasExplicitLaterChapterNumber(text: string, includeChinese = true): boolean {
  const compact = text.replace(/\s+/g, "")
  const explicit = compact.match(
    includeChinese ? /第([\d一二三四五六七八九十百千〇零两]+)章/ : /第(\d+)章/,
  )
  const raw = explicit?.[1]
  if (!raw) return false
  // 字符类内全为阿拉伯/中文数字与十百千乘数，parseChineseChapterNumber 不会返回 NaN。
  const num = /^\d+$/.test(raw) ? Number(raw) : parseChineseChapterNumber(raw)
  return num > 3
}

// “开篇/开局/首章/开头”这类弱关键词：仅当紧跟写作动词，或请求本身
// 就是一句很短的开篇指令时，才视为“写开篇章节”。避免长提示词里的
// “开篇200字内必须制造钩子”这类局部写作要求被误判。
function isAmbientOpeningKeywordRequest(text: string): boolean {
  const compact = text.replace(/\s+/g, "")
  if (/(写|生成|创作|撰写|开始)(一?个)?(小说)?(开篇|开局|首章|开头)/.test(compact)) return true
  return compact.length <= 12 && /开篇|开局|首章|小说开头/.test(compact)
}

function isOpeningChapterRequest(text: string): boolean {
  if (hasNextChapterContinuationWording(text)) return false
  // RVF-06：意图门只认阿拉伯数字（includeChinese=false）。中文数字的识别限定在
  // 取号（extractOpeningChapterNumber）——意图门一旦认中文数字，「生成第四章，开篇要有钩子」
  // 这类写章请求会因为通用写章正则只覆盖阿拉伯数字而被翻成 general_chat（已实测），
  // 即为了修章号而弄丢意图。取号归取号，意图归意图。
  if (hasExplicitLaterChapterNumber(text, false)) return false
  // CORR-005 (odyssey): guard against negative directives. Bare `/第一章/` and
  // `/开篇章节/` patterns match any mention, so "不要写第一章" (don't write
  // chapter 1) was misclassified as write_chapter intent=1. If the opening
  // keyword is preceded by a negation within the same clause, treat as
  // non-opening (falls through to general intent scoring). This is a
  // best-effort guard — regex routing cannot fully resolve negation semantics
  // (documented constraint); the deep-chapter-generation mainchain still
  // derives the final target from context, so a misroute here is recoverable.
  // ISS-20260709-007：经 hasNegatedOpening 公共守卫收敛（语义等价）。
  if (hasNegatedOpening(text)) {
    return false
  }
  if ([
    /生成前三章/,
    /写前三章/,
    /黄金三章/,
    /第一章/,
    /第\s*1\s*章/,
    /开篇章节/,
    /小说开头/,
    /(?<![重改])(生成|写|创作|撰写)\s*(第二章|第\s*2\s*章|第\s*二\s*章)/,
    /(?<![重改])(生成|写|创作|撰写)\s*(第三章|第\s*3\s*章|第\s*三\s*章)/,
  ].some((pattern) => hasUnnegatedPatternMatch(text, pattern))) {
    return true
  }
  return isAmbientOpeningKeywordRequest(text)
}

function extractOpeningChapterNumber(text: string): number | undefined {
  /* v8 ignore next */
  if (hasNextChapterContinuationWording(text)) return undefined
  // RVF-06：显式“第N章”（N>3，含中文数字）说明目标章不是开篇章——不得把“首章/开篇”
  // 这类弱关键词读成第 1 章（「为「第十二章 首章」生成本章草稿」→ 12）。
  // 取号沿用否定守卫（与 extractChapterNumber 的章号兜底同源）：“不要写第5章”仍不取 5。
  // 守卫命中但无可取章号时仍返回 undefined，与非开篇路径的既有行为一致。
  if (hasExplicitLaterChapterNumber(text)) return firstUnnegatedChapterNumber(text)
  // ISS-20260709-007：逐处否定守卫——“别写第2章，写第3章”不得取被否定的第2章。
  // RVF-06：字符类补齐中文数字（一/二/三/两），与 CHAPTER_NUMBER_PATTERNS 同集合。
  // 旧版只认阿拉伯 1/2/3，于是「为「第二章 首章」生成本章草稿」跳过这个显式章号循环，
  // 落到下面的“首章”分支被取成 1（应为 2）——「首章」二字只是书名/章节标题的一部分。
  // 本循环在“首章/第一章”分支之前，显式「第N章」优先于标题里的弱关键词。
  for (const match of text.matchAll(/第\s*([123一二三两])\s*章/g)) {
    if (match.index !== undefined && isNegatedBefore(text, match.index)) continue
    const raw = match[1]
    return /^\d+$/.test(raw) ? Number(raw) : parseChineseChapterNumber(raw)
  }
  if (hasUnnegatedPatternMatch(text, /首章|第一章|第\s*1\s*章|开篇章节|小说开头|生成前三章|写前三章|黄金三章/)) {
    return 1
  }
  /* v8 ignore start -- 台账 task-router.ts L532-533：两个 return 被上游 L524 循环遮蔽。L524 的 /第\s*([123一二三两])\s*章/g 是 /第二章|第\s*二\s*章/ 与 /第三章|第\s*三\s*章/ 的超集，用同一个 isNegatedBefore 逐处判否定，并在首个非否定匹配处 return。故 L532/L533 的模式若存在非否定匹配，L524 早已返回 2/3；能走到这里的第二章/第三章必然全被否定，条件恒 false */
  if (hasUnnegatedPatternMatch(text, /第二章|第\s*二\s*章/)) return 2
  if (hasUnnegatedPatternMatch(text, /第三章|第\s*三\s*章/)) return 3
  /* v8 ignore stop */
  if (isAmbientOpeningKeywordRequest(text)) return 1
  return undefined
}

/**
 * ISS-20260709-007：取第一个未被否定的章节号。
 *
 * “不要写第1章，写第5章” → 5；全被否定时返回 undefined（交由后续兜底）。
 */
function firstUnnegatedChapterNumber(text: string): number | undefined {
  for (const pattern of CHAPTER_NUMBER_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`
    for (const match of text.matchAll(new RegExp(pattern.source, flags))) {
      if (match.index === undefined || isNegatedBefore(text, match.index)) continue
      const raw = match[1]
      /* v8 ignore next -- 台账 task-router.ts L549：CHAPTER_NUMBER_PATTERNS 的 4 个模式全部带且仅带一个捕获组，且量词均为 +（\d+ 或中文数字字符类 +），故 match[1] 恒为非空字符串，!raw 永不成立 */
      if (!raw) continue
      const num = /^\d+$/.test(raw) ? Number(raw) : parseChineseChapterNumber(raw)
      if (Number.isFinite(num) && num > 0) return num
    }
  }
  return undefined
}

function parseChineseChapterNumber(text: string): number {
  const normalized = text.replace(/两/g, "二").replace(/〇/g, "零")
  const digitMap: Record<string, number> = {
    零: 0,
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  }

  if (!/[十百千]/.test(normalized)) {
    const digits = [...normalized].map((char) => digitMap[char])
    /* v8 ignore next */
    if (digits.some((digit) => digit === undefined)) return NaN
    return Number(digits.join(""))
  }

  let total = 0
  let current = 0
  for (const char of normalized) {
    if (char === "千") {
      // CORR-006 (odyssey): support the thousands multiplier so multi-volume
      // chapter numbers (>1000, e.g. 第两千三百四十五) parse correctly.
      total += (current || 1) * 1000
      current = 0
    } else if (char === "百") {
      total += (current || 1) * 100
      current = 0
    } else if (char === "十") {
      total += (current || 1) * 10
      current = 0
    } else if (digitMap[char] !== undefined) { /* v8 ignore start */
      current = digitMap[char]
    } else {
      return NaN
    } /* v8 ignore stop */
  }
  return total + current
}

/**
 * 根据任务路由结果生成对 AI 的系统提示增强
 */
export function buildTaskDirective(route: TaskRouteResult): string {
  const directives: Record<NovelTaskIntent, string> = {
    write_chapter: "用户要求生成新章节。请根据上下文包中的大纲、人物状态和伏笔状态，生成完整的章节正文。注意保持人设一致，结尾留有钩子。",
    continue_chapter: "用户要求续写当前章节。请从上一段结尾处自然衔接，保持风格、节奏一致，不要重复已有内容。",
    rewrite_chapter: "用户要求改写章节内容。请根据用户的修改要求重写指定段落，保持整体连贯性。",
    polish_chapter: "用户要求润色章节。请在保持剧情不变的前提下，优化文笔、增强节奏感和画面感。",
    review_chapter: "用户要求审稿。请按照17项审稿维度逐一检查，输出结构化的审稿结果 JSON 数组。",
    lint_chapter: "用户要求连贯性检查。请检查人设、时间线、伏笔、角色认知等维度的一致性，输出结构化检查结果。",
    generate_outline: "用户要求生成大纲。请根据题材和规模生成结构化的大纲，包含分卷计划、人物设定、伏笔计划。",
    search_plot: "用户要求搜索剧情。请根据检索结果回答用户关于剧情内容的问题。",
    extract_memory: "用户要求提取章节记忆。请从章节正文中提取结构化信息（摘要、人物、事件、伏笔等）。",
    character_query: "用户在查询人物信息。请根据已有的人物状态和认知信息回答。",
    foreshadowing_query: "用户在查询伏笔状态。请列出当前所有伏笔及其状态（已埋设/推进中/已回收）。",
    timeline_query: "用户在查询时间线。请根据时间线数据回答当前时间进展。",
    setting_query: "用户在查询设定信息。请根据正史设定和世界观回答。",
    general_chat: "",
  }

  const directive = directives[route.intent]
  // ISS-20260709-008：真值守卫收敛（与 routeTask 空输入早退同一谓词）。
  if (!hasTruthyText(directive)) return ""

  const scopeLine =
    route.interventionScope === "hot_fix"
      ? "\n干预分级：hot_fix（仅做段落级局部热修，保持其余未涉事段落不变）"
      : route.interventionScope === "revise"
        ? "\n干预分级：revise（结构性/整章重构修订）"
        : ""
  return `\n## 任务类型识别\n意图：${intentToLabel(route.intent)}（置信度 ${Math.round(route.confidence * 100)}%）\n指令：${directive}${scopeLine}\n`
}

function intentToLabel(intent: NovelTaskIntent): string {
  const labels: Record<NovelTaskIntent, string> = {
    write_chapter: "章节生成",
    continue_chapter: "章节续写",
    rewrite_chapter: "章节改写",
    polish_chapter: "章节润色",
    review_chapter: "AI 审稿",
    lint_chapter: "连贯性检查",
    generate_outline: "大纲生成",
    search_plot: "剧情搜索",
    extract_memory: "章节摄取",
    character_query: "人物查询",
    foreshadowing_query: "伏笔查询",
    timeline_query: "时间线查询",
    setting_query: "设定查询",
    general_chat: "一般对话",
  }
  /* v8 ignore next */
  return labels[intent] || "未知"
}

export type MainControlToolMaskProfile = "read_plan" | "write_edit" | "full"

export interface ClassifyMainControlIntentOptions {
  explicitIntent?: NovelTaskIntent
}

const READ_PLAN_INTENTS = new Set<NovelTaskIntent>([
  "review_chapter",
  "lint_chapter",
  "generate_outline",
  "search_plot",
  "extract_memory",
  "character_query",
  "foreshadowing_query",
  "timeline_query",
  "setting_query",
])

const WRITE_EDIT_INTENTS = new Set<NovelTaskIntent>([
  "write_chapter",
  "continue_chapter",
  "rewrite_chapter",
  "polish_chapter",
])

/**
 * 将主控任务归类为 3 个固定工具掩码档位之一（read_plan / write_edit / full），
 * 确保相同档位下发送到 LLM 的工具前缀逐字节稳定，最大化 Prompt Cache 复用。
 */
export function classifyMainControlIntent(
  goal: string,
  options?: ClassifyMainControlIntentOptions,
): MainControlToolMaskProfile {
  const intent = options?.explicitIntent ?? routeTask(goal).intent
  if (WRITE_EDIT_INTENTS.has(intent)) return "write_edit"
  if (READ_PLAN_INTENTS.has(intent)) return "read_plan"
  return "full"
}
