/**
 * self-assessment.ts — 长篇章节自评估闭环原语（Roadmap 批次 C8 / write 模式）。
 *
 * ## 背景
 *   长篇生成后需要一个"自评 → 找差距 → 给修复"的闭环，供上层编排（如多轮
 *   rewrite 收敛、章节门控、生成后自检）调用。本模块交付三个纯函数原语：
 *     score（六维机械打分）→ gap（低于阈值维度清单）→ fix（每 gap 一条修复文案）。
 *   组装入口：assessChapter(input) → { scores, gaps, fixes, overall, degraded }。
 *
 * ## 六维打分（零 LLM 启发式）
 *   - length           篇幅             chars / targetLength 达标度
 *   - dialogueRatio    对话-叙事平衡    对话字符占比落 [0.15, 0.5] 得满分
 *   - paragraphRhythm  段落节奏        平均段长落 [60, 220] 字符区间得满分
 *   - sentenceVariety  句式变化        中文健康句长变异系数曲线（CV∈[0.40,0.75] 得 80-100）
 *   - sceneBreaks      场景分段        显式分隔符/连续空行/时空转场密度（约每 1800 字一个断点，单场景保底 65-70）
 *   - openingHook      开篇钩子        首 1-2 句综合评估（对话/悬念标点/具象动作感官/短句张力）
 *
 *   每维输出 0-100 分 + 可审计证据（evidence 含抽样统计值）。
 *
 * ## gap / fix 对齐
 *   gap = score < threshold 的维度；fixes 与 gaps **按维度一一对应**，每条为
 *   可执行建议文案（buildFix）。默认阈值集中于 45~55，可经 input.goals 覆盖。
 *
 * ## LLM 扩展缝（同 canon-precision-filter 模式）
 *   assessChapter 第二参 options.llm 允许注入 LLM 评估器，对所有维度做一次
 *   覆盖打分（evaluate 返回 Partial<Record<dim, number>>）。未注入 => degraded=true
 *   （仅机械层）。注入后对所有维度取 LLM 覆盖值且 degraded=false（LLM 抛错则回退
 *   机械打分并保持 degraded）。本模块不直接依赖 llm-client——LLM 只经注入器进入，
 *   保持零副作用、纯函数、可离线单测。
 *
 * > 模式借鉴 canon-precision-filter（degraded 降级 + 注入 verify 缝）与
 * > dimension-review-adapter 六维拆解思想；只借模式不抄码，为全独立 TS 实现。
 *
 * 遵循 Niko Buddy CLAUDE.md：零 LLM 机械层 + 可注入扩展，纯函数无副作用。
 */

/** 六维维度标识。 */
export type SelfAssessmentDimensionKey =
  | "length"
  | "dialogueRatio"
  | "paragraphRhythm"
  | "sentenceVariety"
  | "sceneBreaks"
  | "openingHook"

/** 六维可读标签。 */
export const DIMENSION_LABELS: Record<SelfAssessmentDimensionKey, string> = {
  length: "篇幅",
  dialogueRatio: "对话节奏",
  paragraphRhythm: "段落节奏",
  sentenceVariety: "句式变化",
  sceneBreaks: "场景分段",
  openingHook: "开篇钩子",
}

/** 六维稳定顺序。 */
export const DIMENSION_KEYS: SelfAssessmentDimensionKey[] = [
  "length",
  "dialogueRatio",
  "paragraphRhythm",
  "sentenceVariety",
  "sceneBreaks",
  "openingHook",
]

/** 单维评估结果。 */
export interface DimensionAssessment {
  key: SelfAssessmentDimensionKey
  label: string
  /** 0-100 分。 */
  score: number
  /** 是否 gap（score < threshold）。 */
  gap: boolean
  /** 触发 gap 的阈值。 */
  threshold: number
  /** 可审计证据（含统计值）。 */
  evidence: string
}

/** 单条修复建议（与 gap 一一对齐）。 */
export interface FixSuggestion {
  dimension: SelfAssessmentDimensionKey
  label: string
  /** 当前(低)分。 */
  currentScore: number
  /** 阈值。 */
  threshold: number
  /** 可执行修复文案。 */
  text: string
}

/** assessChapter 输入：章节文本 + 可选目标锚点。 */
export interface SelfAssessmentInput {
  text: string
  /** 可选目标锚点：按维度覆盖阈值(0-100)与目标篇幅(字符)。 */
  goals?: {
    thresholds?: Partial<Record<SelfAssessmentDimensionKey, number>>
    targetLength?: number
  }
}

/** 可选注入的 LLM 评估器（扩展缝）。 */
export interface LlmEvaluator {
  /** 对六维做一次覆盖打分；返回部分维度覆盖分（未覆盖维保持机械分）。 */
  evaluate: (
    input: SelfAssessmentInput,
    mechanical: DimensionAssessment[]
  ) => Promise<Partial<Record<SelfAssessmentDimensionKey, number>>>
}

/** assessChapter 可选项。 */
export interface SelfAssessmentOptions {
  /** 可选 LLM 评估器。未注入 => degraded。 */
  llm?: LlmEvaluator | null
}

/** assessChapter 输出：scores + gaps + fixes。 */
export interface SelfAssessmentResult {
  scores: DimensionAssessment[]
  gaps: DimensionAssessment[]
  fixes: FixSuggestion[]
  /** 全部维度均分。 */
  overall: number
  /** true=仅机械层（未注入 LLM 或注入后抛错）；false=已 LLM 覆盖。 */
  degraded: boolean
}

/** 从原文抽取的可观测量（供评分函数消费）。 */
export interface ChapterSignals {
  /** 去空白字符数。 */
  charCount: number
  /** 句子总数。 */
  sentenceCount: number
  /** 对话字符数。 */
  dialogueChars: number
  /** 对话字符占比 0-1。 */
  dialogueRatio: number
  /** 平均段长（字符/段）。 */
  avgParagraphLength: number
  /** 句长变异系数。 */
  sentenceLengthCv: number
  /** 场景断点数。 */
  sceneBreakCount: number
  /** 首段首句长度。 */
  openingSentenceLength: number
  /** 首句是否含对话。 */
  openingHasDialogue: boolean
  /** 首句是否钩子（强调/短句）。 */
  openingHasEmphatic: boolean
  /** 首段长度（字符，用于识别超长静态铺陈段）。 */
  openingParagraphLength?: number
  /** 开篇窗口（首 1-2 句/前 120 字）是否含悬念/感叹标点。 */
  openingHasSuspensePunct?: boolean
  /** 开篇窗口是否含具象动作/冲突/感官钩子。 */
  openingHasActionOrSensory?: boolean
}

/** 默认目标篇幅（字符）。 */
const DEFAULT_TARGET_LENGTH = 3000

/** 各维默认 gap 阈值。 */
const DEFAULT_THRESHOLDS: Record<SelfAssessmentDimensionKey, number> = {
  length: 50,
  dialogueRatio: 55,
  paragraphRhythm: 55,
  sentenceVariety: 50,
  sceneBreaks: 50,
  openingHook: 45,
}

/** 句末标点（中英文）。句末标点用于切分句子。 */
const SENTENCE_END_RE = /[。！？!?…;；]+/g

/** 句末标点（含紧随的右引号/括号），用于切分首段前 1–2 句。 */
const OPENING_SENTENCE_SPLIT_RE = /[。！？!?…]+(?:[”"’'」』》）)\]])*/g

/** 开篇钩子检测窗口最大字符数。 */
const OPENING_WINDOW_MAX_CHARS = 120

/** 对话引号（中英文双引号）。 */
const DIALOGUE_QUOTE_RE = /[“”"「」『』]/

/** 开篇悬念/设问/感叹标点。 */
const OPENING_SUSPENSE_PUNCT_RE = /[？?！!…]/

/** 开篇具象动作/冲突/感官钩子。 */
const OPENING_ACTION_SENSORY_RE =
  /[推踹摔拔劈刺砸撞拽抓掐握攥拍敲冲闯扑逃追杀血刀剑枪爆裂碎颤抖吼喝喊骂骤猛啪砰轰咔哐雨雷雪雾腥痛疼闪啸响滴]/

/** 显式场景分隔行（单独成行的 ***、---、===、···、———、* * *、— — — 等）。 */
const SCENE_SEPARATOR_RE =
  /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:=\s*){3,}|(?:·\s*){3,}|(?:•\s*){3,}|(?:—\s*){3,}|(?:─\s*){3,}|＿{3,}|…{3,})\s*$/

/** Markdown 标题行（`# 第X章 ...` / `## 第一节` 等），统计正文信号时跳过（#146.2）。 */
const MARKDOWN_HEADING_RE = /^#{1,6}\s+/

/** 明确时空/地点/视角切换段首转场（不含对话引语开头，#147.1）。 */
const SCENE_TRANSITION_RE =
  /^(?:(?:[一二三四五六七八九十两\d]+(?:天|日|周|月|年|小时|个时辰|刻钟)(?:后|之后|以后))|(?:次日|翌日|第二天|第三天|数日后|几日后|几天后|数天后|数月后|半年后|一年后|半个时辰后|一个时辰后|一炷香后|片刻后|半小时后|一小时后|几个小时后|入夜|深夜|午夜|黎明|破晓|天亮时|次晨|傍晚时分|黄昏时分|当夜|是夜|暮色四合|夜幕降临|天色渐暗|东方泛白|一觉醒来|与此同时|同一时间|同一时刻|另一边|另一头|另一侧|而在另一边|此时此刻|转眼间|转眼已是|镜头一转|视线转回|画面一转))(?:[，,、：\s]|清晨|一早|上午|午后|下午|傍晚|黄昏|入夜|深夜|午夜)/

/** 自然地点/视角切换段首短语（如「回到客栈，…」「走出院门后，…」，#147.1）。 */
const NATURAL_LOCATION_TRANSITION_RE =
  /^(?:(?:回到|离开|走出|踏入|来到|赶到|转眼来到|折返)[^\s，,。！？!?]{1,12}(?:后|时)?[，,、])/

/** 空 YAML Frontmatter 块。 */
const EMPTY_FRONTMATTER_RE = /^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/

/** 标准 YAML Frontmatter 块（位于文本最顶部）。 */
const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

/** YAML 键值对行。 */
const YAML_KEY_LINE_RE = /^[A-Za-z0-9_.\u4e00-\u9fff-]+\s*:/

/** YAML 续行 / 列表项 / 注释行。 */
const YAML_CONT_LINE_RE = /^(?:\s+|-\s|\s*#)/

/** 判定 Frontmatter 内部是否为合法 YAML 块，避免误剥离顶部场景分隔线。 */
function isYamlFrontmatterBody(body: string): boolean {
  const lines = body.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length === 0) return true
  let hasKey = false
  for (const line of lines) {
    if (YAML_KEY_LINE_RE.test(line)) {
      hasKey = true
    } else if (!YAML_CONT_LINE_RE.test(line)) {
      return false
    }
  }
  return hasKey
}

/** 剥离首部 UTF-8 BOM 与 YAML Frontmatter（`--- ... ---`），避免元数据污染正文统计。 */
function stripFrontmatter(raw: string): string {
  const noBom = raw.replace(/^\uFEFF/, "")
  if (EMPTY_FRONTMATTER_RE.test(noBom)) {
    return noBom.replace(EMPTY_FRONTMATTER_RE, "")
  }
  const match = FRONTMATTER_RE.exec(noBom)
  if (!match || !isYamlFrontmatterBody(match[1] ?? "")) {
    return noBom
  }
  return noBom.slice(match[0].length)
}

/** 计算句子数与句长变异系数（CV）。 */
function computeSentenceStats(content: string): {
  sentenceCount: number
  sentenceLengthCv: number
} {
  const sentences = content
    .split(SENTENCE_END_RE)
    .map((s) => s.replace(/\s+/g, ""))
    .filter((s) => s.length > 0)
  const sentLens = sentences.map((s) => s.length)
  const sentMean = sentLens.length
    ? sentLens.reduce((a, b) => a + b, 0) / sentLens.length
    : 0
  const sentVar =
    sentLens.length > 1
      ? Math.sqrt(sentLens.reduce((a, l) => a + (l - sentMean) ** 2, 0) / sentLens.length)
      : 0
  const sentenceLengthCv = sentMean > 0 ? sentVar / sentMean : 0
  return { sentenceCount: sentences.length, sentenceLengthCv }
}

/** 统计引号配对内的对话字符数。 */
function countDialogueChars(content: string): number {
  let dialogueChars = 0
  let inQuote = false
  let buf = 0
  for (const ch of content) {
    if (DIALOGUE_QUOTE_RE.test(ch)) {
      if (inQuote) {
        dialogueChars += buf
        buf = 0
        inQuote = false
      } else {
        inQuote = true
        buf = 0
      }
    } else if (inQuote && !/\s/.test(ch)) {
      buf += 1
    }
  }
  return dialogueChars
}

/** 判断段落是否以明确的时空/地点/视角切换词开篇。 */
function isSceneTransitionParagraph(line: string): boolean {
  if (!line || DIALOGUE_QUOTE_RE.test(line[0]!)) return false
  return SCENE_TRANSITION_RE.test(line) || NATURAL_LOCATION_TRANSITION_RE.test(line)
}

/**
 * 统计真实场景断点数：仅计显式分隔行、连续 ≥2 空行、或明确时空转场段；
 * 普通 Markdown 段落间单空行（`\n\n`）不视为场景断点。
 */
function countSceneBreaks(rawLines: string[]): number {
  let count = 0
  let prevPara = false
  let blankRun = 0
  let hasExplicitBreak = false

  for (const line of rawLines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      if (prevPara) blankRun += 1
      continue
    }
    if (SCENE_SEPARATOR_RE.test(trimmed)) {
      if (prevPara) hasExplicitBreak = true
      continue
    }
    if (prevPara && (hasExplicitBreak || blankRun >= 2 || isSceneTransitionParagraph(trimmed))) {
      count += 1
    }
    prevPara = true
    blankRun = 0
    hasExplicitBreak = false
  }

  return count
}

/** 从首段切出第一句，以及前 1–2 句（上限 120 字）作为开篇钩子检测窗口。 */
function extractOpeningSentence(firstParagraph: string): {
  firstSentence: string
  openingWindow: string
} {
  const trimmed = firstParagraph.trim()
  if (!trimmed) {
    return { firstSentence: "", openingWindow: "" }
  }

  const endIndices: number[] = []
  OPENING_SENTENCE_SPLIT_RE.lastIndex = 0
  let match = OPENING_SENTENCE_SPLIT_RE.exec(trimmed)
  while (match !== null && endIndices.length < 2) {
    endIndices.push(match.index + match[0].length)
    match = OPENING_SENTENCE_SPLIT_RE.exec(trimmed)
  }

  if (endIndices.length === 0) {
    return {
      firstSentence: trimmed,
      openingWindow: trimmed.slice(0, OPENING_WINDOW_MAX_CHARS),
    }
  }

  const firstEnd = endIndices[0]!
  const firstSentence = trimmed.slice(0, firstEnd).trim()
  const windowEnd = endIndices[1] ?? firstEnd
  const rawWindow = trimmed.slice(0, windowEnd).trim()
  const openingWindow =
    rawWindow.length > OPENING_WINDOW_MAX_CHARS
      ? rawWindow.slice(0, OPENING_WINDOW_MAX_CHARS)
      : rawWindow

  return { firstSentence, openingWindow }
}

/** 从纯文本抽取可度量信号（无副作用、纯函数）。 */
export function extractSignals(text: string): ChapterSignals {
  const stripped = stripFrontmatter(text ?? "")
  // #146.2: 跳过 Markdown 标题行（# 第X章 ... / ## 小节），避免标题污染字数、段长与开篇钩子。
  const rawLines = stripped
    .split(/\r?\n/)
    .filter((line) => !MARKDOWN_HEADING_RE.test(line.trim()))
  const content = rawLines.join("\n")
  const charCount = content.replace(/\s+/g, "").length

  // 段落：忽略空行与分隔行。
  const paragraphs: string[] = []
  for (const line of rawLines) {
    const t = line.trim()
    if (t && !SCENE_SEPARATOR_RE.test(t)) paragraphs.push(t)
  }
  const paragraphCount = Math.max(paragraphs.length, 1)
  const avgParagraphLength = charCount / paragraphCount

  const { sentenceCount, sentenceLengthCv } = computeSentenceStats(content)
  const dialogueChars = countDialogueChars(content)
  const dialogueRatio = charCount > 0 ? dialogueChars / charCount : 0
  const sceneBreakCount = countSceneBreaks(rawLines)

  // 开篇特征：首段首句与前 1–2 句窗口（<=120 字）。
  const firstParagraph = paragraphs[0] ?? ""
  const { firstSentence, openingWindow } = extractOpeningSentence(firstParagraph)
  const openingSentenceLength = firstSentence.replace(/\s+/g, "").length
  const openingParagraphLength = firstParagraph.replace(/\s+/g, "").length
  const openingHasDialogue = DIALOGUE_QUOTE_RE.test(openingWindow)
  const openingHasSuspensePunct = OPENING_SUSPENSE_PUNCT_RE.test(openingWindow)
  const openingHasActionOrSensory = OPENING_ACTION_SENSORY_RE.test(openingWindow)
  const openingHasEmphatic =
    openingHasSuspensePunct || openingHasDialogue || openingSentenceLength <= 35

  return {
    charCount,
    sentenceCount,
    dialogueChars,
    dialogueRatio,
    avgParagraphLength,
    sentenceLengthCv,
    sceneBreakCount,
    openingSentenceLength,
    openingHasDialogue,
    openingHasEmphatic,
    openingParagraphLength,
    openingHasSuspensePunct,
    openingHasActionOrSensory,
  }
}

/** 把分值界为 0-100 的钳制。 */
function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)))
}

/**
 * 中文散文/小说健康句长变异系数（CV）评分曲线：
 *   - CV ∈ [0.40, 0.75] → 平滑映射至 80–100（峰值 0.50–0.65 → 94–100）
 *   - 过于齐整（CV < 0.25）或过于失衡（CV > 1.10）平滑扣分
 */
function scoreSentenceVariety(cv: number): number {
  if (cv <= 0) return 0
  if (cv < 0.25) return clamp((cv / 0.25) * 50)
  if (cv < 0.4) return clamp(50 + ((cv - 0.25) / 0.15) * 30)
  if (cv < 0.5) return clamp(80 + ((cv - 0.4) / 0.1) * 14)
  if (cv <= 0.65) {
    const dist = Math.abs(cv - 0.575) / 0.075
    return clamp(100 - dist * 6)
  }
  if (cv <= 0.75) return clamp(94 - ((cv - 0.65) / 0.1) * 14)
  if (cv <= 1.1) return clamp(80 - ((cv - 0.75) / 0.35) * 20)
  return clamp(Math.max(20, 60 - ((cv - 1.1) / 0.9) * 40))
}

/** 首句长度连续基础分（正常叙事平滑过渡，不出现断崖 0 分）。 */
function scoreOpeningBase(len: number): number {
  if (len <= 20) return 76
  if (len <= 35) return 76 - ((len - 20) / 15) * 6
  if (len <= 80) return 70 - ((len - 35) / 45) * 12
  if (len <= 150) return 58 - ((len - 80) / 70) * 13
  return Math.max(38, 45 - ((len - 150) / 100) * 7)
}

/** 格式化开篇钩子特征标签（供可审计 evidence 使用）。 */
function formatOpeningHookTags(
  len: number,
  hasDialogue: boolean,
  hasSuspense: boolean,
  hasAction: boolean
): string {
  const entries: readonly [boolean, string][] = [
    [hasDialogue, "dialogue"],
    [hasSuspense, "suspense"],
    [hasAction, "action"],
    [len > 0 && len <= 35, "short"],
  ]
  const tags = entries.filter(([active]) => active).map(([, tag]) => tag)
  return tags.length > 0 ? tags.join("+") : "plain"
}

/**
 * 开篇钩子综合打分：
 *   - 平滑连续基础分 + 对话/悬念标点/动作感官/短句张力加成
 *   - 超长静态铺陈段（>140 字）温和扣分，正常散文永不出现 0.0 断崖
 */
function scoreOpeningHook(signals: ChapterSignals): { score: number; evidence: string } {
  const len = signals.openingSentenceLength
  const paraLen = signals.openingParagraphLength ?? len
  const hasDialogue = signals.openingHasDialogue
  const hasSuspense =
    signals.openingHasSuspensePunct ?? (signals.openingHasEmphatic && !hasDialogue)
  const hasAction = signals.openingHasActionOrSensory ?? false
  const hasAnyHook = hasDialogue || hasSuspense || hasAction

  let raw = scoreOpeningBase(len)
  if (hasDialogue) raw += 14
  if (hasSuspense) raw += 12
  if (hasAction) raw += 8
  if (len > 0 && len <= 35 && hasAnyHook) raw += 4

  if (paraLen > 140) {
    const baseBloat = Math.min(10, ((paraLen - 140) / 80) * 8)
    raw -= hasAnyHook ? baseBloat * 0.3 : baseBloat
  }

  const score = Math.max(35, clamp(raw))
  const hookTag = formatOpeningHookTags(len, hasDialogue, hasSuspense, hasAction)
  return {
    score,
    evidence: `openingLen=${len} paraLen=${paraLen} hooks=${hookTag} → ${score}/100`,
  }
}

/**
 * 场景分段平滑曲线（#147.1）：
 *   - 基准期待 `expected = Math.max(1, Math.round(charCount / 1800))`
 *   - 0 断点（单场景连贯章）保底 65–70，不误判 0 分
 *   - 1–3 断点（或 ≤ 2×expected）映射 85–100，过度碎切（> 6 断点）温和回落
 */
function scoreSceneBreaks(signals: ChapterSignals): { score: number; evidence: string } {
  const n = signals.sceneBreakCount
  const expected = Math.max(1, Math.round(signals.charCount / 1800))
  const upperIdeal = Math.max(3, expected * 2)
  let score: number
  if (n === 0) {
    const lengthPenalty = Math.min(5, Math.max(0, (signals.charCount - 2500) / 500))
    score = clamp(70 - lengthPenalty)
  } else if (n < expected) {
    score = clamp(85 + (n / expected) * 15)
  } else if (n <= upperIdeal) {
    score = 100
  } else if (n <= 6) {
    score = clamp(100 - (n - upperIdeal) * 4)
  } else {
    score = clamp(Math.max(55, 88 - (n - 6) * 6))
  }
  return { score, evidence: `breaks=${n} expect=${expected} → ${score}/100` }
}

/**
 * 单维机械打分（零 LLM）。返回该维 0-100 分 + evidence。
 * 纯函数：输入 signals + 目标长度，输出稳定分数与可审计理由。
 */
export function scoreDimension(
  key: SelfAssessmentDimensionKey,
  signals: ChapterSignals,
  goals: SelfAssessmentInput["goals"] = {}
): { score: number; evidence: string } {
  const targetLength = goals.targetLength ?? DEFAULT_TARGET_LENGTH
  if (signals.charCount <= 0) {
    return { score: 0, evidence: "empty text → 0/100" }
  }
  switch (key) {
    case "length": {
      const ratio = targetLength > 0 ? signals.charCount / targetLength : 0
      const score = clamp(ratio * 100)
      return {
        score,
        evidence: `chars=${signals.charCount} target=${targetLength} → ${score}/100`,
      }
    }
    case "dialogueRatio": {
      const d = signals.dialogueRatio
      let score: number
      if (d >= 0.15 && d <= 0.5) score = 100
      else if (d < 0.15) score = clamp((d / 0.15) * 100)
      else score = clamp(((0.7 - d) / 0.2) * 100)
      const pct = (d * 100).toFixed(1)
      return { score, evidence: `dialogue=${pct}% → ${score}/100` }
    }
    case "paragraphRhythm": {
      const a = signals.avgParagraphLength
      let score: number
      if (a >= 60 && a <= 220) score = 100
      else if (a < 60) score = clamp(30 + (a / 60) * 70)
      else score = clamp(100 - ((a - 220) / 180) * 100)
      return { score, evidence: `avgPara=${a.toFixed(1)} → ${score}/100` }
    }
    case "sentenceVariety": {
      const cv = signals.sentenceLengthCv
      const score = scoreSentenceVariety(cv)
      return { score, evidence: `sentCv=${cv.toFixed(2)} → ${score}/100` }
    }
    case "sceneBreaks": {
      return scoreSceneBreaks(signals)
    }
    case "openingHook": {
      return scoreOpeningHook(signals)
    }
  }
}

/** 组装单维评估（带 gap 判定与证据）。 */
export function assessDimension(
  key: SelfAssessmentDimensionKey,
  signals: ChapterSignals,
  goals: SelfAssessmentInput["goals"] = {}
): DimensionAssessment {
  const label = DIMENSION_LABELS[key]
  const threshold = goals.thresholds?.[key] ?? DEFAULT_THRESHOLDS[key]
  const { score, evidence } = scoreDimension(key, signals, goals)
  return {
    key,
    label,
    score,
    gap: score < threshold,
    threshold,
    evidence: `[${label}] ${evidence}`,
  }
}

/**
 * 为某个 gap 维度生成一条可执行修复建议文案。
 * 与 gap 的来源维度一一对应（dimension = 该维 key）。
 */
export function buildFix(assessment: DimensionAssessment): FixSuggestion {
  const { key, label, score, threshold } = assessment
  const head = `「${label}」得分 ${score}/100，低于阈值 ${threshold}/100。`
  let tail = ""
  switch (key) {
    case "length":
      tail = " 请扩写主事件、补强环境与人物细节，使章节接近目标篇幅；或调低目标长度。"
      break
    case "dialogueRatio":
      tail = " 若对话过少请补人物对话交锋，若过多请补叙事段与心理描写，使对话占比落 15%~50%。"
      break
    case "paragraphRhythm":
      tail = " 将超长段拆分成短段制造节拍，或合并过碎短段，使平均段长接近 60~220 字。"
      break
    case "sentenceVariety":
      tail = " 穿插长短句：关键情绪用短促句收束，描述推进用长句延展，提升句长变异系数。"
      break
    case "sceneBreaks":
      tail = " 在时间/地点/视角切换处用分隔符（如 *** / ---）、连续空行或自然转场词分段，建议约每 1800 字安排 1 处场景过渡。"
      break
    case "openingHook":
      tail = " 用设问、对话引语或酷烈冲突作首句，收束短促有力，避免长篇静态铺陈开头。"
      break
  }
  return {
    dimension: key,
    label,
    currentScore: score,
    threshold,
    text: head + tail,
  }
}

/**
 * 全闭环入口：score → gap → fix。
 * 零 LLM 默认；options.llm 注入时对所有维度做一次覆盖打分并置 degraded=false。
 */
export async function assessChapter(
  input: SelfAssessmentInput,
  options: SelfAssessmentOptions = {}
): Promise<SelfAssessmentResult> {
  const goals = input.goals ?? {}
  const signals = extractSignals(input.text ?? "")

  // score（机械六维）。
  const mechanical: DimensionAssessment[] = DIMENSION_KEYS.map((k) =>
    assessDimension(k, signals, goals)
  )

  // 可选 LLM 覆盖。
  let degraded = true
  let scores: DimensionAssessment[] = mechanical
  if (options.llm) {
    try {
      const coverage = await options.llm.evaluate(input, mechanical)
      scores = mechanical.map((m) => {
        const v = coverage?.[m.key]
        const score = typeof v === "number" && Number.isFinite(v) ? clamp(v) : m.score
        return { ...m, score, gap: score < m.threshold }
      })
      degraded = false
    } catch {
      // LLM 抛错 => 回退机械并维持 degraded。
      degraded = true
      scores = mechanical
    }
  }

  // gap + fix。
  const gaps = scores.filter((s) => s.gap)
  const fixes = gaps.map((g) => buildFix(g))

  return {
    scores,
    gaps,
    fixes,
    overall: Math.round(scores.reduce((a, s) => a + s.score, 0) / scores.length),
    degraded,
  }
}
