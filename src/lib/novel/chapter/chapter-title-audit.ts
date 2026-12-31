// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-title-audit.ts — 零 LLM 商业网文（番茄/起点）章节标题吸引力诊断器（Issue #212）。
 *
 * - 长度区间评估：12–28 字为最佳，对空标题/严重过短/偏短/偏长/严重过长分级提示；
 * - 四维钩子密度检测：动作（action）、冲突（conflict）、悬念（suspense）、反问/强情绪（rhetorical）；
 * - 旧式七字骈文/对偶文艺标题告警；
 * - 全书批量审计汇总与改写优先级排序（P0 > P1 > P2 > OK，同级按得分升序）。
 */

const OPTIMAL_TITLE_MIN_LENGTH = 12
const OPTIMAL_TITLE_MAX_LENGTH = 28

export type TitleLengthGrade =
  | "empty"
  | "critically_short"
  | "short"
  | "optimal"
  | "long"
  | "critically_long"

export type TitleHookCategory = "action" | "conflict" | "suspense" | "rhetorical"

export type TitleAttractivenessGrade = "S" | "A" | "B" | "C" | "D"

export type TitleRewritePriority = "P0" | "P1" | "P2" | "OK"

export type TitleAuditIssueCode =
  | "TITLE_EMPTY"
  | "TITLE_TOO_SHORT_SEVERE"
  | "TITLE_TOO_SHORT"
  | "TITLE_TOO_LONG"
  | "TITLE_TOO_LONG_SEVERE"
  | "LOW_HOOK_DENSITY"
  | "WEAK_HOOK_VARIETY"
  | "OLD_LITERARY_STYLE"
  | "GENERIC_PLACEHOLDER_TITLE"

export interface TitleAuditIssue {
  code: TitleAuditIssueCode
  severity: "high" | "medium" | "low"
  message: string
  suggestion: string
}

export interface ChapterTitleAuditInput {
  chapterNumber: number
  title: string
  filePath?: string
}

export interface ChapterTitleAuditOptions {
  minOptimalLength?: number
  maxOptimalLength?: number
  /** 批量审计时限制 `prioritizedQueue` 返回条数。 */
  topLimit?: number
}

export interface ChapterTitleAuditResult {
  chapterNumber: number
  filePath?: string
  rawTitle: string
  normalizedTitle: string
  charCount: number
  lengthGrade: TitleLengthGrade
  matchedHooks: Record<TitleHookCategory, string[]>
  hookCategoryCount: number
  totalHookHits: number
  /** 归一化钩子密度（0.00–1.00）。 */
  hookDensity: number
  isOldLiteraryStyle: boolean
  score: number
  grade: TitleAttractivenessGrade
  priority: TitleRewritePriority
  issues: TitleAuditIssue[]
}

export interface BookChapterTitleAuditReport {
  totalChapters: number
  averageScore: number
  optimalLengthCount: number
  optimalLengthRatio: number
  oldLiteraryCount: number
  zeroHookCount: number
  priorityCounts: Record<TitleRewritePriority, number>
  gradeCounts: Record<TitleAttractivenessGrade, number>
  results: ChapterTitleAuditResult[]
  prioritizedQueue: ChapterTitleAuditResult[]
}

const CHAPTER_PREFIX_RE =
  /^\s*第\s*(?:\d+|[零〇一二两三四五六七八九十百千万亿萬億]+)\s*[章节回卷]\s*[:：\-—_、\s]*/

const ACTION_SIGNALS: readonly string[] = [
  "反杀", "打脸", "摊牌", "掀桌", "抄家", "退婚", "休书", "觉醒", "突破",
  "秒杀", "镇压", "曝光", "揭穿", "硬刚", "截胡", "杀穿", "拿下", "干翻",
  "拍桌", "亮剑", "亮底牌", "掏出", "甩出", "踹开", "砸碎", "撕毁", "当场",
  "一脚", "一拳", "一剑", "一刀", "出手", "跪下", "按在地上", "杀", "斩",
  "夺", "抢", "撕", "砸", "踹", "炸", "轰", "灭", "掀", "跪", "逃", "追", "逼",
]

const CONFLICT_SIGNALS: readonly string[] = [
  "鸿门宴", "血债", "死局", "杀局", "反噬", "翻脸", "决裂", "争锋", "背叛",
  "陷害", "污蔑", "栽赃", "羞辱", "轻视", "嘲讽", "危机", "绝境", "灭门",
  "围杀", "对赌", "赌局", "生死", "代价", "后悔", "求饶", "跪地", "崩溃",
  "破防", "慌了", "急了", "傻眼", "懵了", "震惊", "全场", "全网", "休想",
  "不配", "算什么", "欠我的", "死", "血", "仇", "债", "叛",
]

const SUSPENSE_SIGNALS: readonly string[] = [
  "最后通牒", "另有其人", "不止一个", "原来是", "没想到", "倒计时", "不对劲",
  "真相", "秘密", "底牌", "身份", "原来", "竟然", "居然", "谁知", "忽然",
  "突然", "幕后", "黑手", "真正", "暗藏", "隐藏", "诡异", "失踪", "遗书",
  "密信", "暗号", "卧底", "内鬼", "反转", "变故", "惊变", "异变", "现身",
  "只剩", "背后", "竟是", "居然是",
]

const RHETORICAL_SIGNALS: readonly string[] = [
  "怎么可能", "演够了吗", "真以为", "你以为", "凭什么", "敢不敢", "装什么",
  "难道", "谁说", "敢吗", "配吗", "想跑", "还想", "莫非", "何必", "就这",
  "？", "?", "！", "!",
]

const VERNACULAR_MARKERS_RE =
  /(?:[我你他她它咱]|直接|当场|结果|居然|竟然|全场|全网|把|被|给|了|吗|吧|呢|啊|[？?!！])/

const CLASSICAL_IMAGERY_RE =
  /[风雪月霜雨雾云影尘梦孤寒残夜秋春暮晓归渡舟剑江湖青衫红颜长夜烟雨孤城惊鸿沧桑浮生锦瑟流年墨灯梅竹松雁琴酒醉泪幽苍岚烟柳鸿]/

const PURE_CJK_RE = /^[\u4e00-\u9fff]+$/

const GENERIC_PLACEHOLDER_RE =
  /^(?:无题|序章|楔子|尾声|过渡|日常|番外|后记|新章|待定|测试|untitled)$/i

function stripChapterPrefix(rawTitle: string): string {
  const trimmed = rawTitle.trim()
  const stripped = trimmed.replace(CHAPTER_PREFIX_RE, "").trim()
  return stripped.length > 0 ? stripped : ""
}

function classifyLength(
  charCount: number,
  minOptimal: number,
  maxOptimal: number,
): TitleLengthGrade {
  if (charCount === 0) return "empty"
  if (charCount <= 7) return "critically_short"
  if (charCount < minOptimal) return "short"
  if (charCount <= maxOptimal) return "optimal"
  if (charCount <= maxOptimal + 8) return "long"
  return "critically_long"
}

function collectHookMatches(text: string, signals: readonly string[]): string[] {
  const matched: string[] = []
  let remaining = text
  for (const token of signals) {
    if (remaining.includes(token)) {
      matched.push(token)
      // 消耗已命中长词，避免「反杀」重复命中单字「杀」虚高计数
      remaining = remaining.split(token).join(" ")
    }
  }
  return matched
}

function detectOldLiteraryStyle(normalizedTitle: string, charCount: number): boolean {
  if (charCount === 0) return false
  if (VERNACULAR_MARKERS_RE.test(normalizedTitle)) return false

  // 1) 经典七字骈文/诗句式单句（如「寒梅映雪剑如霜」「风起青萍末」的七字变体）
  if (charCount === 7 && PURE_CJK_RE.test(normalizedTitle)) {
    return true
  }

  // 2) 对偶骈文两段式（4+4 / 5+5 / 6+6 / 7+7，以空白/逗号/顿号/中点分隔）
  const clauses = normalizedTitle
    .split(/[\s,，、·—\-:：]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (
    clauses.length === 2
    && clauses[0]!.length === clauses[1]!.length
    && clauses[0]!.length >= 4
    && clauses[0]!.length <= 8
    && PURE_CJK_RE.test(clauses[0]!)
    && PURE_CJK_RE.test(clauses[1]!)
  ) {
    return true
  }

  // 3) 4–6 字纯意象文艺短题（如「雨夜孤灯」「雪落无声」「青衫旧梦」）
  if (
    charCount >= 4
    && charCount <= 6
    && PURE_CJK_RE.test(normalizedTitle)
    && CLASSICAL_IMAGERY_RE.test(normalizedTitle)
  ) {
    return true
  }

  return false
}

function computeLengthScore(grade: TitleLengthGrade): number {
  switch (grade) {
    case "optimal":
      return 35
    case "long":
      return 24
    case "short":
      return 22
    case "critically_long":
      return 12
    case "critically_short":
      return 8
    case "empty":
      return 0
  }
}

function computeAttractivenessGrade(score: number): TitleAttractivenessGrade {
  if (score >= 85) return "S"
  if (score >= 70) return "A"
  if (score >= 55) return "B"
  if (score >= 40) return "C"
  return "D"
}

function computeRewritePriority(
  score: number,
  lengthGrade: TitleLengthGrade,
  totalHookHits: number,
  isOldLiteraryStyle: boolean,
  isGenericPlaceholder: boolean,
): TitleRewritePriority {
  if (
    score < 50
    || lengthGrade === "empty"
    || lengthGrade === "critically_short"
    || isOldLiteraryStyle
    || isGenericPlaceholder
  ) {
    return "P0"
  }
  if (
    score < 70
    || totalHookHits === 0
    || lengthGrade === "short"
    || lengthGrade === "critically_long"
  ) {
    return "P1"
  }
  if (score < 85 || lengthGrade === "long") {
    return "P2"
  }
  return "OK"
}

function priorityRank(priority: TitleRewritePriority): number {
  switch (priority) {
    case "P0":
      return 0
    case "P1":
      return 1
    case "P2":
      return 2
    case "OK":
      return 3
  }
}

const HOOK_CATEGORIES: readonly TitleHookCategory[] = [
  "action",
  "conflict",
  "suspense",
  "rhetorical",
]

function buildLengthAuditIssue(
  lengthGrade: TitleLengthGrade,
  charCount: number,
  minOptimal: number,
  maxOptimal: number,
): TitleAuditIssue | null {
  switch (lengthGrade) {
    case "empty":
      return {
        code: "TITLE_EMPTY",
        severity: "high",
        message: "章名正文为空（仅剩章号前缀或空白）。",
        suggestion: `补充 ${minOptimal}–${maxOptimal} 字的具体冲突/悬念/爽点白话章名。`,
      }
    case "critically_short":
      return {
        code: "TITLE_TOO_SHORT_SEVERE",
        severity: "high",
        message: `章名仅 ${charCount} 字，信息量过低，移动端目录缺乏点击动机。`,
        suggestion: `扩写至 ${minOptimal}–${maxOptimal} 字，点明核心动作、对象与爽点反转。`,
      }
    case "short":
      return {
        code: "TITLE_TOO_SHORT",
        severity: "medium",
        message: `章名 ${charCount} 字，略短于最佳区间（${minOptimal}–${maxOptimal} 字）。`,
        suggestion: "补充具体结果、情绪反差或悬念追问以拉升点击率。",
      }
    case "long":
      return {
        code: "TITLE_TOO_LONG",
        severity: "low",
        message: `章名 ${charCount} 字，略超最佳区间（${minOptimal}–${maxOptimal} 字），部分卡片可能折行。`,
        suggestion: `精简修饰词，压缩至 ${maxOptimal} 字以内并前置核心冲突。`,
      }
    case "critically_long":
      return {
        code: "TITLE_TOO_LONG_SEVERE",
        severity: "medium",
        message: `章名长达 ${charCount} 字，在番茄/起点目录页会被严重截断。`,
        suggestion: `删除次要铺垫，保留单一最强冲突钩子并控制在 ${minOptimal}–${maxOptimal} 字。`,
      }
    case "optimal":
      return null
  }
}

function collectTitleAuditIssues(params: {
  normalizedTitle: string
  charCount: number
  lengthGrade: TitleLengthGrade
  minOptimal: number
  maxOptimal: number
  hookCategoryCount: number
  totalHookHits: number
  isOldLiteraryStyle: boolean
  isGenericPlaceholder: boolean
}): TitleAuditIssue[] {
  const issues: TitleAuditIssue[] = []
  const lengthIssue = buildLengthAuditIssue(
    params.lengthGrade,
    params.charCount,
    params.minOptimal,
    params.maxOptimal,
  )
  if (lengthIssue) issues.push(lengthIssue)

  if (params.charCount > 0 && params.totalHookHits === 0) {
    issues.push({
      code: "LOW_HOOK_DENSITY",
      severity: "high",
      message: "未检测到动作、冲突、悬念或反问钩子，标题偏平淡陈述。",
      suggestion: "引入具体动作结果（打脸/曝光/退婚/反杀）或强反问/悬念钩子。",
    })
  } else if (params.charCount > 0 && params.hookCategoryCount === 1 && params.totalHookHits === 1) {
    issues.push({
      code: "WEAK_HOOK_VARIETY",
      severity: "low",
      message: "仅命中单一钩子维度，吸引力层次略薄。",
      suggestion: "叠加「动作+冲突」或「悬念+反问」双钩子以增强代入感。",
    })
  }

  if (params.isOldLiteraryStyle) {
    issues.push({
      code: "OLD_LITERARY_STYLE",
      severity: "high",
      message: "检测到旧式七字骈文/对偶文艺标题，易导致商业网文目录点击率偏低。",
      suggestion: `改写为 ${params.minOptimal}–${params.maxOptimal} 字大白话强冲突/强爽点句式（避免空泛意象堆砌）。`,
    })
  }

  if (params.isGenericPlaceholder) {
    issues.push({
      code: "GENERIC_PLACEHOLDER_TITLE",
      severity: "high",
      message: `章名「${params.normalizedTitle}」属于通用占位词，缺乏情节识别度。`,
      suggestion: "替换为本章最具记忆点的具体事件或情绪爆点。",
    })
  }

  return issues
}

function computeTitleScore(params: {
  charCount: number
  lengthGrade: TitleLengthGrade
  hookCategoryCount: number
  totalHookHits: number
  isOldLiteraryStyle: boolean
  isGenericPlaceholder: boolean
}): number {
  const lengthScore = computeLengthScore(params.lengthGrade)
  const hookScore = Math.min(45, params.hookCategoryCount * 10 + Math.min(params.totalHookHits, 5) * 3)
  let styleScore = params.charCount === 0 ? 0 : 20
  if (params.isOldLiteraryStyle) styleScore -= 20
  if (params.isGenericPlaceholder) styleScore -= 15
  return Math.max(0, Math.min(100, lengthScore + hookScore + Math.max(0, styleScore)))
}

/** 诊断单章标题的商业网文吸引力（长度、四维钩子密度、旧式文艺骈文告警与改写优先级）。 */
export function auditChapterTitle(
  input: ChapterTitleAuditInput,
  options: ChapterTitleAuditOptions = {},
): ChapterTitleAuditResult {
  const minOptimal = Math.max(4, Math.floor(options.minOptimalLength ?? OPTIMAL_TITLE_MIN_LENGTH))
  const maxOptimal = Math.max(minOptimal, Math.floor(options.maxOptimalLength ?? OPTIMAL_TITLE_MAX_LENGTH))

  const normalizedTitle = stripChapterPrefix(input.title)
  const charCount = normalizedTitle.replace(/\s+/g, "").length
  const lengthGrade = classifyLength(charCount, minOptimal, maxOptimal)

  const matchedHooks: Record<TitleHookCategory, string[]> = {
    action: collectHookMatches(normalizedTitle, ACTION_SIGNALS),
    conflict: collectHookMatches(normalizedTitle, CONFLICT_SIGNALS),
    suspense: collectHookMatches(normalizedTitle, SUSPENSE_SIGNALS),
    rhetorical: collectHookMatches(normalizedTitle, RHETORICAL_SIGNALS),
  }
  const hookCategoryCount = HOOK_CATEGORIES.filter((cat) => matchedHooks[cat].length > 0).length
  const totalHookHits =
    matchedHooks.action.length
    + matchedHooks.conflict.length
    + matchedHooks.suspense.length
    + matchedHooks.rhetorical.length

  const hookDensity = charCount === 0
    ? 0
    : Math.min(1, Number(((hookCategoryCount * 0.18 + Math.min(totalHookHits, 5) * 0.08)).toFixed(2)))

  const isOldLiteraryStyle = detectOldLiteraryStyle(normalizedTitle, charCount)
  const isGenericPlaceholder = charCount > 0 && GENERIC_PLACEHOLDER_RE.test(normalizedTitle)

  const issues = collectTitleAuditIssues({
    normalizedTitle,
    charCount,
    lengthGrade,
    minOptimal,
    maxOptimal,
    hookCategoryCount,
    totalHookHits,
    isOldLiteraryStyle,
    isGenericPlaceholder,
  })
  const score = computeTitleScore({
    charCount,
    lengthGrade,
    hookCategoryCount,
    totalHookHits,
    isOldLiteraryStyle,
    isGenericPlaceholder,
  })
  const grade = computeAttractivenessGrade(score)
  const priority = computeRewritePriority(
    score,
    lengthGrade,
    totalHookHits,
    isOldLiteraryStyle,
    isGenericPlaceholder,
  )

  return {
    chapterNumber: input.chapterNumber,
    ...(input.filePath ? { filePath: input.filePath } : {}),
    rawTitle: input.title,
    normalizedTitle,
    charCount,
    lengthGrade,
    matchedHooks,
    hookCategoryCount,
    totalHookHits,
    hookDensity,
    isOldLiteraryStyle,
    score,
    grade,
    priority,
    issues,
  }
}

/** 批量诊断全书章节标题，输出汇总指标与按改写优先级（P0 > P1 > P2 > OK，同级低分优先）排序的待改队列。 */
export function auditBookChapterTitles(
  chapters: readonly ChapterTitleAuditInput[],
  options: ChapterTitleAuditOptions = {},
): BookChapterTitleAuditReport {
  const results = chapters
    .map((item) => auditChapterTitle(item, options))
    .sort((a, b) => a.chapterNumber - b.chapterNumber)

  const priorityCounts: Record<TitleRewritePriority, number> = { P0: 0, P1: 0, P2: 0, OK: 0 }
  const gradeCounts: Record<TitleAttractivenessGrade, number> = { S: 0, A: 0, B: 0, C: 0, D: 0 }

  let scoreSum = 0
  let optimalLengthCount = 0
  let oldLiteraryCount = 0
  let zeroHookCount = 0

  for (const r of results) {
    scoreSum += r.score
    priorityCounts[r.priority] += 1
    gradeCounts[r.grade] += 1
    if (r.lengthGrade === "optimal") optimalLengthCount += 1
    if (r.isOldLiteraryStyle) oldLiteraryCount += 1
    if (r.totalHookHits === 0) zeroHookCount += 1
  }

  const totalChapters = results.length
  const averageScore = totalChapters > 0 ? Number((scoreSum / totalChapters).toFixed(1)) : 0
  const optimalLengthRatio = totalChapters > 0 ? Number((optimalLengthCount / totalChapters).toFixed(3)) : 0

  const sortedQueue = [...results].sort((a, b) => {
    const pDiff = priorityRank(a.priority) - priorityRank(b.priority)
    if (pDiff !== 0) return pDiff
    if (a.score !== b.score) return a.score - b.score
    return a.chapterNumber - b.chapterNumber
  })

  const prioritizedQueue =
    typeof options.topLimit === "number" && Number.isInteger(options.topLimit) && options.topLimit >= 0
      ? sortedQueue.slice(0, options.topLimit)
      : sortedQueue

  return {
    totalChapters,
    averageScore,
    optimalLengthCount,
    optimalLengthRatio,
    oldLiteraryCount,
    zeroHookCount,
    priorityCounts,
    gradeCounts,
    results,
    prioritizedQueue,
  }
}
