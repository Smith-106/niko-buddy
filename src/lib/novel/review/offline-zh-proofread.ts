// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * offline-zh-proofread.ts — 零 LLM 毫秒级离线中文校对引擎（Issue #198.1）。
 *
 * 严格边界：
 *   1. 100% 离线确定性纯函数：零 LLM、零网络、零写盘、零静态导入 `src/lib/novel/canon/**`；
 *   2. 零静态导入 `pinyin-pro`：拼音能力通过可选注入 `pinyinFn` 提供，面板按需动态 `import("pinyin-pro")` 复用既有 `pinyin-vendor` chunk；
 *   3. 严格只读诊断：`autoApplyAllowed: false`，绝不自动改写正文；所有诊断固定为 P2 建议级，不覆盖 Consistency P0。
 */

export type ProofreadRuleCategory =
  | "punctuation"
  | "de_di_de"
  | "repeated_char"
  | "era_forbidden"
  | "homophone_canon"
  | "placeholder"

export type ProofreadSeverity = "error" | "warning" | "info"

export type EraPackId = "none" | "gufeng" | "xianxia" | "minguo"

/** 将一段连续汉字拆分为等长无声调拼音数组（每字一项，小写字母）。 */
export type PinyinResolver = (text: string) => string[]

export interface ProofreadGatePolicy {
  readonly priority: "P2"
  readonly overridesConsistencyP0: false
  readonly autoApplyAllowed: false
}

export interface ProofreadIssue {
  readonly id: string
  readonly category: ProofreadRuleCategory
  readonly severity: ProofreadSeverity
  readonly start: number
  readonly end: number
  readonly line: number
  readonly column: number
  readonly matchedText: string
  readonly suggestion?: string
  readonly message: string
  readonly excerpt: string
  readonly ruleCode: string
  readonly replaceable: boolean
}

export interface PlaceholderJumpEntry {
  readonly id: string
  readonly marker: string
  readonly note: string
  readonly start: number
  readonly end: number
  readonly line: number
  readonly column: number
  readonly excerpt: string
}

export interface EraForbiddenWordEntry {
  readonly term: string
  readonly suggestion?: string
  readonly reason: string
}

export interface EraForbiddenWordPackMeta {
  readonly id: EraPackId
  readonly labelKey: string
  readonly defaultLabel: string
  readonly description: string
  readonly words: readonly EraForbiddenWordEntry[]
}

export interface HomophoneCanonOptions {
  readonly canonNames: readonly string[]
  readonly pinyinFn?: PinyinResolver
  /** 跳过已知的合法高频通用词，避免短专名误报。 */
  readonly extraIgnoreWords?: readonly string[]
}

export interface OfflineZhProofreadOptions {
  readonly eraPack?: EraPackId | readonly EraPackId[]
  readonly customForbiddenWords?: readonly string[]
  readonly canonNames?: readonly string[]
  readonly pinyinFn?: PinyinResolver
  readonly enableRules?: Readonly<Partial<Record<ProofreadRuleCategory, boolean>>>
}

export interface OfflineZhProofreadReport {
  readonly issues: readonly ProofreadIssue[]
  readonly placeholders: readonly PlaceholderJumpEntry[]
  readonly hasBlockingPlaceholders: boolean
  readonly countsByCategory: Readonly<Record<ProofreadRuleCategory, number>>
  readonly totalIssues: number
  readonly charCount: number
  readonly durationMs: number
  readonly gatePolicy: ProofreadGatePolicy
}

const PROOFREAD_GATE_POLICY: ProofreadGatePolicy = {
  priority: "P2",
  overridesConsistencyP0: false,
  autoApplyAllowed: false,
}

const GUFENG_FORBIDDEN_WORDS: readonly EraForbiddenWordEntry[] = [
  { term: "手机", reason: "古风语境违和现代电子设备，建议改为传书、信鸽或玉简" },
  { term: "电脑", reason: "古风语境违和现代电子设备" },
  { term: "微信", reason: "古风语境违和现代通讯软件" },
  { term: "Wi-Fi", reason: "古风语境违和现代网络术语" },
  { term: "空调", reason: "古风语境违和现代电器，可改为冰鉴或炭盆" },
  { term: "电梯", reason: "古风语境违和现代设施" },
  { term: "沙发", reason: "古风语境违和现代家具，可改为软榻或圈椅" },
  { term: "汽车", reason: "古风语境违和现代交通工具，可改为马车" },
  { term: "火车", reason: "古风语境违和现代交通工具" },
  { term: "飞机", reason: "古风语境违和现代交通工具" },
  { term: "咖啡", reason: "古风语境违和现代饮品，可改为茶汤" },
  { term: "巧克力", reason: "古风语境违和现代食物" },
  { term: "分钟", suggestion: "片刻", reason: "古风时间计量违和，建议改为「片刻」或「半炷香」" },
  { term: "秒钟", suggestion: "瞬息", reason: "古风时间计量违和，建议改为「瞬息」或「刹那」" },
  { term: "小时", suggestion: "半个时辰", reason: "古风时间计量违和，建议改为「半个时辰」或「一炷香」" },
  { term: "公里", suggestion: "里", reason: "古风距离计量违和，建议改为「里」" },
  { term: "逻辑", suggestion: "道理", reason: "现代抽象术语，古风语境建议改为「道理」或「条理」" },
  { term: "概率", suggestion: "胜算", reason: "现代数学术语，古风语境建议改为「胜算」或「几成把握」" },
  { term: "百分比", reason: "现代数学表达，古风语境建议改为「几成」" },
  { term: "肾上腺素", reason: "现代生理学术语，古风语境建议改为「气血翻涌」" },
  { term: "多巴胺", reason: "现代神经科学术语" },
  { term: "DNA", reason: "现代生物学术语，古风语境建议改为「血脉」" },
  { term: "基因", suggestion: "血脉", reason: "现代生物学术语，古风语境建议改为「血脉」" },
  { term: "性价比", reason: "现代商业/网络用语，古风语境违和" },
  { term: "情绪价值", reason: "当代网络流行语，古风语境违和" },
  { term: "内卷", reason: "当代网络流行语，古风语境违和" },
  { term: "躺平", reason: "当代网络流行语，古风语境违和" },
  { term: "吐槽", reason: "当代网络流行语，古风语境建议改为「腹诽」或「讥讽」" },
  { term: "打卡", reason: "当代职场/网络用语，古风语境违和" },
  { term: "麦克风", reason: "现代电子设备，古风语境违和" },
  { term: "OK", reason: "现代英文口语，古风语境违和" },
]

const XIANXIA_FORBIDDEN_WORDS: readonly EraForbiddenWordEntry[] = [
  { term: "手机", reason: "仙侠语境违和现代设备，建议改为「传讯玉简」" },
  { term: "电脑", reason: "仙侠语境违和现代设备" },
  { term: "微信", reason: "仙侠语境违和现代通讯软件" },
  { term: "Wi-Fi", reason: "仙侠语境违和现代网络术语" },
  { term: "空调", reason: "仙侠语境违和现代电器，可改为聚灵阵或寒玉床" },
  { term: "电梯", reason: "仙侠语境违和现代设施" },
  { term: "沙发", reason: "仙侠语境违和现代家具" },
  { term: "汽车", reason: "仙侠语境违和现代交通工具" },
  { term: "飞机", reason: "仙侠语境违和现代交通工具" },
  { term: "咖啡", reason: "仙侠语境违和现代饮品，可改为灵茶" },
  { term: "分钟", suggestion: "片刻", reason: "仙侠时间计量违和，建议改为「片刻」或「一盏茶」" },
  { term: "秒钟", suggestion: "瞬息", reason: "仙侠时间计量违和，建议改为「瞬息」或「弹指间」" },
  { term: "小时", suggestion: "半个时辰", reason: "仙侠时间计量违和，建议改为「半个时辰」" },
  { term: "公里", suggestion: "里", reason: "仙侠距离计量违和，建议改为「里」" },
  { term: "肾上腺素", reason: "现代生理学术语，仙侠语境建议改为「血气翻腾」" },
  { term: "多巴胺", reason: "现代神经科学术语" },
  { term: "DNA", reason: "现代生物学术语，仙侠语境建议改为「血脉本源」" },
  { term: "基因", suggestion: "血脉", reason: "现代生物学术语，仙侠语境建议改为「血脉」" },
  { term: "性价比", reason: "当代商业用语，仙侠语境违和" },
  { term: "情绪价值", reason: "当代网络流行语，仙侠语境违和" },
  { term: "内卷", reason: "当代网络流行语，仙侠语境违和" },
  { term: "躺平", reason: "当代网络流行语，仙侠语境违和" },
  { term: "吐槽", reason: "当代网络流行语，仙侠语境违和" },
  { term: "打卡", reason: "当代职场/网络用语，仙侠语境违和" },
  { term: "OK", reason: "现代英文口语，仙侠语境违和" },
]

const MINGUO_FORBIDDEN_WORDS: readonly EraForbiddenWordEntry[] = [
  { term: "手机", reason: "民国时期尚未普及移动电话，可改为手摇电话或电报" },
  { term: "微信", reason: "民国语境违和当代社交软件" },
  { term: "电脑", reason: "民国语境违和当代计算机" },
  { term: "互联网", reason: "民国语境违和当代网络" },
  { term: "Wi-Fi", reason: "民国语境违和当代无线网络" },
  { term: "空调", reason: "民国语境违和现代空调，可改为电风扇或暖气片" },
  { term: "高铁", reason: "民国语境违和现代高速铁路，建议改为蒸汽火车" },
  { term: "二维码", reason: "民国语境违和当代扫码技术" },
  { term: "直播", reason: "民国语境违和当代网络直播" },
  { term: "网红", reason: "民国语境违和当代网络流行词" },
  { term: "外卖", reason: "民国语境违和当代用语，可改为堂食或伙计送菜" },
  { term: "快递", reason: "民国语境违和当代用语，可改为快马驿递或邮局挂号" },
  { term: "芯片", reason: "民国语境违和现代半导体技术" },
  { term: "算法", reason: "民国语境违和现代计算机术语" },
  { term: "人工智能", reason: "民国语境违和当代科技术语" },
  { term: "AI", reason: "民国语境违和当代英文缩写" },
  { term: "APP", reason: "民国语境违和当代英文缩写" },
  { term: "DNA", reason: "民国语境违和现代遗传学术语" },
  { term: "内卷", reason: "当代网络流行语，民国语境违和" },
  { term: "躺平", reason: "当代网络流行语，民国语境违和" },
  { term: "情绪价值", reason: "当代网络流行语，民国语境违和" },
  { term: "性价比", reason: "当代商业用语，民国语境违和" },
  { term: "吐槽", reason: "当代网络流行语，民国语境违和" },
  { term: "打卡", reason: "当代网络流行语，民国语境违和" },
]

export const ERA_FORBIDDEN_WORD_PACKS: readonly EraForbiddenWordPackMeta[] = [
  {
    id: "none",
    labelKey: "editor.proofread.eraPack.none",
    defaultLabel: "不启用时代禁词",
    description: "现代都市、科幻等不限制现代词汇的题材",
    words: [],
  },
  {
    id: "gufeng",
    labelKey: "editor.proofread.eraPack.gufeng",
    defaultLabel: "古风 / 古代",
    description: "拦截现代电器、公制单位、生物术语与当代网语",
    words: GUFENG_FORBIDDEN_WORDS,
  },
  {
    id: "xianxia",
    labelKey: "editor.proofread.eraPack.xianxia",
    defaultLabel: "仙侠 / 玄幻",
    description: "拦截现代日常科技词与网语，保留体系/维度等常用设定词",
    words: XIANXIA_FORBIDDEN_WORDS,
  },
  {
    id: "minguo",
    labelKey: "editor.proofread.eraPack.minguo",
    defaultLabel: "民国 / 近代",
    description: "放行电话、咖啡、汽车等近代词，拦截当代互联网与电子词",
    words: MINGUO_FORBIDDEN_WORDS,
  },
] as const

const ERA_PACK_BY_ID: ReadonlyMap<EraPackId, EraForbiddenWordPackMeta> = new Map(
  ERA_FORBIDDEN_WORD_PACKS.map((pack) => [pack.id, pack]),
)

interface LineIndex {
  readonly starts: number[]
}

function buildLineIndex(text: string): LineIndex {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return { starts }
}

function resolveLineColumn(index: LineIndex, offset: number): { line: number; column: number } {
  const { starts } = index
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (starts[mid]! <= offset) lo = mid + 1
    else hi = mid - 1
  }
  const lineIdx = Math.max(0, hi)
  return { line: lineIdx + 1, column: offset - starts[lineIdx]! + 1 }
}

function buildExcerpt(text: string, start: number, end: number, radius = 14): string {
  const from = Math.max(0, start - radius)
  const to = Math.min(text.length, end + radius)
  const prefix = from > 0 ? "…" : ""
  const suffix = to < text.length ? "…" : ""
  return `${prefix}${text.slice(from, to).replace(/\r?\n/g, "⏎")}${suffix}`
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// ──────────────────────────────────────────────────────────────────
// 规则 1：标点配对检测
// ──────────────────────────────────────────────────────────────────

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "“": "”",
  "‘": "’",
  "「": "」",
  "『": "』",
  "（": "）",
  "《": "》",
  "【": "】",
  "(": ")",
}

const CLOSE_TO_OPEN: Readonly<Record<string, string>> = {
  "”": "“",
  "’": "‘",
  "」": "「",
  "』": "『",
  "）": "（",
  "》": "《",
  "】": "【",
  ")": "(",
}

const NON_NESTABLE_OPENS = new Set(["“", "‘", "《", "【"])

interface OpenMark {
  readonly open: string
  readonly close: string
  readonly pos: number
}

function pushUnclosedIssue(
  out: ProofreadIssue[],
  text: string,
  lineIndex: LineIndex,
  mark: OpenMark,
): void {
  const { line, column } = resolveLineColumn(lineIndex, mark.pos)
  out.push({
    id: `punct-unclosed-${mark.pos}`,
    category: "punctuation",
    severity: "warning",
    start: mark.pos,
    end: mark.pos + 1,
    line,
    column,
    matchedText: mark.open,
    message: `未闭合的标点「${mark.open}」（缺少配对的「${mark.close}」）`,
    excerpt: buildExcerpt(text, mark.pos, mark.pos + 1),
    ruleCode: "PUNCT_UNCLOSED",
    replaceable: false,
  })
}

function findMatchingStackIndex(stack: readonly OpenMark[], expectedOpen: string): number {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i]!.open === expectedOpen) return i
  }
  return -1
}

function scanPunctuationPairing(text: string, lineIndex: LineIndex): ProofreadIssue[] {
  const issues: ProofreadIssue[] = []
  const stack: OpenMark[] = []

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    const closeChar = OPEN_TO_CLOSE[ch]
    if (closeChar) {
      const top = stack[stack.length - 1]
      if (top && top.open === ch && NON_NESTABLE_OPENS.has(ch)) {
        pushUnclosedIssue(issues, text, lineIndex, stack.pop()!)
      }
      stack.push({ open: ch, close: closeChar, pos: i })
      continue
    }

    const expectedOpen = CLOSE_TO_OPEN[ch]
    if (!expectedOpen) continue

    const matchIdx = findMatchingStackIndex(stack, expectedOpen)
    if (matchIdx < 0) {
      const { line, column } = resolveLineColumn(lineIndex, i)
      issues.push({
        id: `punct-extra-${i}`,
        category: "punctuation",
        severity: "warning",
        start: i,
        end: i + 1,
        line,
        column,
        matchedText: ch,
        message: `多余的闭合标点「${ch}」（缺少前序「${expectedOpen}」）`,
        excerpt: buildExcerpt(text, i, i + 1),
        ruleCode: "PUNCT_UNMATCHED_CLOSE",
        replaceable: false,
      })
      continue
    }

    while (stack.length - 1 > matchIdx) {
      pushUnclosedIssue(issues, text, lineIndex, stack.pop()!)
    }
    stack.pop()
  }

  for (const leftover of stack) {
    pushUnclosedIssue(issues, text, lineIndex, leftover)
  }
  return issues
}

// ──────────────────────────────────────────────────────────────────
// 规则 2：的 / 得 / 地 常见高置信度误用
// ──────────────────────────────────────────────────────────────────

interface DeDiDeRule {
  readonly code: string
  readonly regex: RegExp
  readonly targetChar: "的" | "得" | "地"
  readonly suggestion: "的" | "得" | "地"
  readonly reason: string
}

const DE_DI_DE_RULES: readonly DeDiDeRule[] = [
  {
    code: "DE_SHOULD_BE_DE_COMPLEMENT",
    regex:
      /([说笑哭跑走跳打看听写干做气急累疼痛亮黑红白快慢早晚多少好坏高低远近大小重轻吓惊冷热饿渴忙慌乱晕抖颤])(的)(很|厉害|不行|要命|要死|发抖|发颤|直哆嗦|飞快|太快|太慢|清楚|明白|起劲|开心|高兴|难看|满头大汗|喘不过气|合不拢嘴)/g,
    targetChar: "的",
    suggestion: "得",
    reason: "动词或形容词后接程度/状态补语，建议使用「得」",
  },
  {
    code: "DI_SHOULD_BE_DE_COMPLEMENT",
    regex:
      /([说笑哭跑走跳打看听写干做气急累疼痛亮黑红白快慢早晚多少好坏高低远近大小重轻吓惊冷热饿渴忙慌乱晕抖颤])(地)(很|厉害|不行|要命|要死|发抖|发颤|直哆嗦|飞快|太快|太慢|清楚|明白|起劲|开心|高兴|难看)/g,
    targetChar: "地",
    suggestion: "得",
    reason: "状态/程度补语前误用「地」，建议使用「得」",
  },
  {
    code: "DE_SHOULD_BE_DI_ADVERBIAL",
    regex:
      /(慢慢|轻轻|缓缓|静静|默默|悄悄|狠狠|紧紧|深深|牢牢|稳稳|急急|匆匆|呆呆|死死|直直|冷冷|淡淡|微微|暗暗|细细|小心翼翼|不紧不慢|不知不觉|目不转睛|大步流星)(的)(说|笑|看|盯|望|走|跑|点|摇|握|抓|推|拉|拔|挥|斩|刺|拍|敲|问|答|叹|站|坐|退|进|冲|飞|落|转|抬|低|闭|睁|咬|吸|吐|收|放|拿|举|指|扫|瞥|瞪|凝视|点头|摇头|转身|开口|说道|笑道|问道|叹道|喝道|冷哼|后退|前行|靠近|离开|挥手|起身)/g,
    targetChar: "的",
    suggestion: "地",
    reason: "叠词/成语状语修饰动词，建议使用「地」",
  },
  {
    code: "DE_COMPLEMENT_SHOULD_BE_DE_ATTRIBUTIVE",
    regex:
      /(我|你|他|她|它|我们|你们|他们|自己)(得)(声音|眼神|脸色|身影|目光|背影|笑容|名字|记忆|情绪|气息|语气|表情|神色|房间|衣袖|肩膀|眉头)/g,
    targetChar: "得",
    suggestion: "的",
    reason: "定语修饰名词短语，建议使用「的」",
  },
]

function scanDeDiDeUsage(text: string, lineIndex: LineIndex): ProofreadIssue[] {
  const issues: ProofreadIssue[] = []
  const seenOffsets = new Set<number>()

  for (const rule of DE_DI_DE_RULES) {
    rule.regex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.regex.exec(text)) !== null) {
      const prefix = match[1] ?? ""
      const charPos = match.index + prefix.length
      if (seenOffsets.has(charPos)) continue
      seenOffsets.add(charPos)

      const { line, column } = resolveLineColumn(lineIndex, charPos)
      issues.push({
        id: `dedide-${charPos}`,
        category: "de_di_de",
        severity: "warning",
        start: charPos,
        end: charPos + 1,
        line,
        column,
        matchedText: rule.targetChar,
        suggestion: rule.suggestion,
        message: `「${match[0]}」中「${rule.targetChar}」疑似误用：${rule.reason}`,
        excerpt: buildExcerpt(text, match.index, match.index + match[0].length),
        ruleCode: rule.code,
        replaceable: true,
      })
    }
  }
  return issues
}

// ──────────────────────────────────────────────────────────────────
// 规则 3：高频叠字误敲检测
// ──────────────────────────────────────────────────────────────────

const FUNCTION_DOUBLE_RE =
  /([的地得了着过在是和与将把被从向给让但却而则或以及所之其此这那])(\1)/g

const TRIPLE_CJK_RE = /([\u4e00-\u9fff])\1{2,}/g

const ALLOWED_ONOMATOPOEIA_TRIPLE = new Set([
  "哈",
  "嘿",
  "呵",
  "呜",
  "哇",
  "咚",
  "砰",
  "哒",
  "嗡",
  "啦",
  "啧",
  "咯",
  "咔",
  "哗",
  "呼",
  "嘶",
  "吱",
  "呜",
  "嘻",
  "啊",
  "哦",
  "嗯",
])

function isAllowedFunctionDouble(text: string, pos: number, ch: string): boolean {
  const prev = pos > 0 ? text[pos - 1] : ""
  const next = pos + 2 < text.length ? text[pos + 2] : ""
  if (ch === "了") {
    if (prev === "不" && next === "之") return true
    if (pos >= 2 && text.slice(pos - 2, pos) === "草草") return true
    if (pos >= 2 && text.slice(pos - 2, pos) === "小时") return true
  }
  if (ch === "将" && next === "好") return true
  if (ch === "是" && (prev === "是" || next === "是")) return true
  if (ch === "过" && prev === "不") return false
  return false
}

function scanRepeatedChars(text: string, lineIndex: LineIndex): ProofreadIssue[] {
  const issues: ProofreadIssue[] = []
  const coveredRanges: Array<[number, number]> = []

  TRIPLE_CJK_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TRIPLE_CJK_RE.exec(text)) !== null) {
    const ch = match[1]!
    if (ALLOWED_ONOMATOPOEIA_TRIPLE.has(ch)) continue
    const start = match.index
    const end = start + match[0].length
    coveredRanges.push([start, end])
    const { line, column } = resolveLineColumn(lineIndex, start)
    issues.push({
      id: `repeat-triple-${start}`,
      category: "repeated_char",
      severity: "warning",
      start,
      end,
      line,
      column,
      matchedText: match[0],
      suggestion: ch,
      message: `检测到连续重复字「${match[0]}」，疑似连击误敲`,
      excerpt: buildExcerpt(text, start, end),
      ruleCode: "REPEATED_CHAR_TRIPLE",
      replaceable: true,
    })
  }

  FUNCTION_DOUBLE_RE.lastIndex = 0
  while ((match = FUNCTION_DOUBLE_RE.exec(text)) !== null) {
    const ch = match[1]!
    const start = match.index
    const end = start + 2
    if (coveredRanges.some(([s, e]) => start >= s && end <= e)) continue
    if (isAllowedFunctionDouble(text, start, ch)) continue

    const { line, column } = resolveLineColumn(lineIndex, start)
    issues.push({
      id: `repeat-double-${start}`,
      category: "repeated_char",
      severity: "warning",
      start,
      end,
      line,
      column,
      matchedText: match[0],
      suggestion: ch,
      message: `虚词叠字「${match[0]}」疑似误敲，建议精简为「${ch}」`,
      excerpt: buildExcerpt(text, start, end),
      ruleCode: "REPEATED_FUNCTION_CHAR",
      replaceable: true,
    })
  }

  return issues
}

// ──────────────────────────────────────────────────────────────────
// 规则 4：时代违和词包检测
// ──────────────────────────────────────────────────────────────────

const ASCII_WORD_RE = /^[A-Za-z0-9_-]+$/

function resolveEraWordEntries(
  eraPack?: EraPackId | readonly EraPackId[],
  customWords?: readonly string[],
): EraForbiddenWordEntry[] {
  const packIds: EraPackId[] = Array.isArray(eraPack)
    ? eraPack
    : eraPack
      ? [eraPack]
      : []

  const byKey = new Map<string, EraForbiddenWordEntry>()
  for (const id of packIds) {
    const meta = ERA_PACK_BY_ID.get(id)
    if (!meta) continue
    for (const entry of meta.words) {
      byKey.set(entry.term.toLowerCase(), entry)
    }
  }
  for (const raw of customWords ?? []) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (!byKey.has(key)) {
      byKey.set(key, { term: trimmed, reason: "命中自定义时代禁词表" })
    }
  }
  return [...byKey.values()].sort((a, b) => b.term.length - a.term.length)
}

function scanEraForbiddenWords(
  text: string,
  lineIndex: LineIndex,
  eraPack?: EraPackId | readonly EraPackId[],
  customWords?: readonly string[],
): ProofreadIssue[] {
  const entries = resolveEraWordEntries(eraPack, customWords)
  if (entries.length === 0) return []

  const entryMap = new Map<string, EraForbiddenWordEntry>()
  const patternParts: string[] = []
  for (const entry of entries) {
    entryMap.set(entry.term.toLowerCase(), entry)
    const escaped = escapeRegExp(entry.term)
    patternParts.push(ASCII_WORD_RE.test(entry.term) ? `\\b${escaped}\\b` : escaped)
  }

  const regex = new RegExp(patternParts.join("|"), "gi")
  const issues: ProofreadIssue[] = []
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const rawMatched = match[0]
    const meta = entryMap.get(rawMatched.toLowerCase())
    if (!meta) continue

    const start = match.index
    const end = start + rawMatched.length
    const { line, column } = resolveLineColumn(lineIndex, start)
    issues.push({
      id: `era-${start}-${meta.term}`,
      category: "era_forbidden",
      severity: "warning",
      start,
      end,
      line,
      column,
      matchedText: rawMatched,
      suggestion: meta.suggestion,
      message: `时代违和词「${rawMatched}」：${meta.reason}`,
      excerpt: buildExcerpt(text, start, end),
      ruleCode: "ERA_FORBIDDEN_WORD",
      replaceable: Boolean(meta.suggestion),
    })
  }
  return issues
}

// ──────────────────────────────────────────────────────────────────
// 规则 5：[待补] / [TK] / TODO 占位符跳表
// ──────────────────────────────────────────────────────────────────

const PLACEHOLDER_RE =
  /\[(?:待补|待填|待定|待查|TK|TODO|TBD)(?:[:：\s][^\]]{0,80})?\]|【(?:待补|待填|待定|待查|TK|TODO|TBD)(?:[:：\s][^】]{0,80})?】|(?<![A-Za-z0-9_])(?:TODO|TBD)[:：][^\r\n]{0,80}|<<<\s*TK\s*>>>/gi

function extractPlaceholderNote(marker: string): string {
  const inner = marker
    .replace(/^[\[【<<<]\s*/, "")
    .replace(/\s*[\]】>>>]$/, "")
    .replace(/^(?:待补|待填|待定|待查|TK|TODO|TBD)\s*[:：]?\s*/i, "")
    .trim()
  return inner
}

/**
 * 独立扫描正文中全部 `[待补]` / `【待补】` / `[TK]` / `TODO` 占位符并生成有序跳表。
 * 纯只读扫描，用于编辑器跳表定位与导出前阻断提示。
 */
export function scanPlaceholderJumpTable(text: string): PlaceholderJumpEntry[] {
  if (!text) return []
  const lineIndex = buildLineIndex(text)
  const entries: PlaceholderJumpEntry[] = []

  PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PLACEHOLDER_RE.exec(text)) !== null) {
    const marker = match[0]
    const start = match.index
    const end = start + marker.length
    const { line, column } = resolveLineColumn(lineIndex, start)
    entries.push({
      id: `placeholder-${start}`,
      marker,
      note: extractPlaceholderNote(marker),
      start,
      end,
      line,
      column,
      excerpt: buildExcerpt(text, start, end),
    })
  }

  return entries
}

function placeholdersToIssues(entries: readonly PlaceholderJumpEntry[]): ProofreadIssue[] {
  return entries.map((entry) => ({
    id: entry.id,
    category: "placeholder",
    severity: "error",
    start: entry.start,
    end: entry.end,
    line: entry.line,
    column: entry.column,
    matchedText: entry.marker,
    message: entry.note
      ? `存在未完稿占位符「${entry.marker}」（${entry.note}），建议补全后再导出`
      : `存在未完稿占位符「${entry.marker}」，建议补全后再导出`,
    excerpt: entry.excerpt,
    ruleCode: "PLACEHOLDER_UNRESOLVED",
    replaceable: false,
  }))
}

// ──────────────────────────────────────────────────────────────────
// 规则 6：正典专名同音（pinyin-pro 注入）+ 编辑距离 <= 1 纠错
// ──────────────────────────────────────────────────────────────────

const PURE_CJK_RE = /^[\u4e00-\u9fff]{2,8}$/
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g

const COMMON_IGNORE_BIGRAMS = new Set([
  "因为", "所以", "什么", "自己", "我们", "你们", "他们", "她们", "一个", "不是",
  "没有", "已经", "可以", "还是", "这样", "那样", "时候", "知道", "觉得", "看着",
  "说道", "突然", "怎么", "这里", "那里", "开始", "现在", "之后", "之前", "出来",
  "进去", "起来", "下去", "过来", "过去", "一样", "一直", "一点", "一切", "所有",
  "大家", "应该", "必须", "可能", "虽然", "但是", "如果", "或者", "而且", "不过",
  "只是", "也是", "就是", "都是", "那是", "这是", "他的", "她的", "我的", "你的",
  "心里", "心中", "眼前", "面前", "身后", "身旁", "手中", "手里", "脸上", "眼中",
])

interface CanonTypoIndex {
  readonly exactSet: ReadonlySet<string>
  readonly lengths: readonly number[]
  readonly exactRegex: RegExp | null
  readonly byPinyin: ReadonlyMap<string, readonly string[]>
  readonly byDeleteSkeleton: ReadonlyMap<string, readonly string[]>
  readonly ignoreSet: ReadonlySet<string>
}

function normalizeSyllables(raw: readonly string[]): string[] {
  return raw.map((item) => item.toLowerCase().replace(/[^a-z0-9]/g, ""))
}

function addMapList(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key)
  if (!list) {
    map.set(key, [value])
    return
  }
  if (!list.includes(value)) list.push(value)
}

function buildCanonTypoIndex(
  canonNames: readonly string[],
  pinyinFn?: PinyinResolver,
  extraIgnoreWords?: readonly string[],
): CanonTypoIndex | null {
  const uniqueNames: string[] = []
  const exactSet = new Set<string>()
  const lengthSet = new Set<number>()

  for (const raw of canonNames) {
    const name = raw.trim()
    if (!PURE_CJK_RE.test(name) || exactSet.has(name)) continue
    exactSet.add(name)
    uniqueNames.push(name)
    lengthSet.add(name.length)
  }

  if (uniqueNames.length === 0) return null

  const byPinyin = new Map<string, string[]>()
  const byDeleteSkeleton = new Map<string, string[]>()

  for (const name of uniqueNames) {
    if (pinyinFn) {
      const syllables = normalizeSyllables(pinyinFn(name))
      if (syllables.length === name.length && syllables.every(Boolean)) {
        addMapList(byPinyin, `${name.length}:${syllables.join("'")}`, name)
      }
    }
    if (name.length >= 3) {
      for (let i = 0; i < name.length; i += 1) {
        const skeleton = `${name.length}:${name.slice(0, i)}${name.slice(i + 1)}`
        addMapList(byDeleteSkeleton, skeleton, name)
      }
    }
  }

  const sortedByLen = [...uniqueNames].sort((a, b) => b.length - a.length)
  const exactRegex = new RegExp(sortedByLen.map(escapeRegExp).join("|"), "g")
  const ignoreSet = new Set([...COMMON_IGNORE_BIGRAMS, ...(extraIgnoreWords ?? [])])

  return {
    exactSet,
    lengths: [...lengthSet].sort((a, b) => b - a),
    exactRegex,
    byPinyin,
    byDeleteSkeleton,
    ignoreSet,
  }
}

function collectProtectedCanonRanges(text: string, exactRegex: RegExp | null): Array<[number, number]> {
  if (!exactRegex) return []
  const ranges: Array<[number, number]> = []
  exactRegex.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = exactRegex.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length])
  }
  return ranges
}

function overlapsProtected(
  start: number,
  end: number,
  protectedRanges: readonly [number, number][],
): boolean {
  for (const [ps, pe] of protectedRanges) {
    if (pe <= start) continue
    if (ps >= end) break
    return true
  }
  return false
}

function countDifferentChars(a: string, b: string): number {
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) diff += 1
  }
  return diff
}

function findEditDistanceOneCandidate(
  candidate: string,
  index: CanonTypoIndex,
): string | null {
  if (candidate.length < 3) return null
  for (let i = 0; i < candidate.length; i += 1) {
    const skeleton = `${candidate.length}:${candidate.slice(0, i)}${candidate.slice(i + 1)}`
    const matches = index.byDeleteSkeleton.get(skeleton)
    if (!matches) continue
    for (const canon of matches) {
      if (canon !== candidate && countDifferentChars(candidate, canon) === 1) {
        return canon
      }
    }
  }
  return null
}

function scanRunForCanonTypos(
  run: string,
  runOffset: number,
  text: string,
  lineIndex: LineIndex,
  index: CanonTypoIndex,
  protectedRanges: readonly [number, number][],
  pinyinFn?: PinyinResolver,
): ProofreadIssue[] {
  const issues: ProofreadIssue[] = []
  const syllables = pinyinFn ? normalizeSyllables(pinyinFn(run)) : null
  const validSyllables = Boolean(syllables && syllables.length === run.length)
  const claimedRanges: Array<[number, number]> = []

  for (const len of index.lengths) {
    if (run.length < len) continue
    for (let i = 0; i <= run.length - len; i += 1) {
      const start = runOffset + i
      const end = start + len
      if (overlapsProtected(start, end, protectedRanges)) continue
      if (claimedRanges.some(([cs, ce]) => start < ce && end > cs)) continue

      const candidate = run.slice(i, i + len)
      if (index.exactSet.has(candidate) || index.ignoreSet.has(candidate)) continue

      let matchedCanon: string | null = null
      let mode: "homophone" | "edit_distance" | null = null

      if (validSyllables && syllables) {
        const pyKey = `${len}:${syllables.slice(i, i + len).join("'")}`
        const pyHits = index.byPinyin.get(pyKey)
        if (pyHits && pyHits.length > 0) {
          matchedCanon = pyHits[0]!
          mode = "homophone"
        }
      }

      if (!matchedCanon) {
        const editHit = findEditDistanceOneCandidate(candidate, index)
        if (editHit) {
          matchedCanon = editHit
          mode = "edit_distance"
        }
      }

      if (!matchedCanon || !mode) continue

      claimedRanges.push([start, end])
      const { line, column } = resolveLineColumn(lineIndex, start)
      const reasonText =
        mode === "homophone"
          ? `疑似正典专名「${matchedCanon}」的同音误写`
          : `疑似正典专名「${matchedCanon}」的单字误写（编辑距离 1）`

      issues.push({
        id: `canon-${mode}-${start}-${matchedCanon}`,
        category: "homophone_canon",
        severity: "warning",
        start,
        end,
        line,
        column,
        matchedText: candidate,
        suggestion: matchedCanon,
        message: `「${candidate}」${reasonText}`,
        excerpt: buildExcerpt(text, start, end),
        ruleCode: mode === "homophone" ? "CANON_HOMOPHONE_TYPO" : "CANON_EDIT_DISTANCE_TYPO",
        replaceable: true,
      })
    }
  }
  return issues
}

/**
 * 扫描正文中疑似误写的正典专名（同音匹配需注入 `pinyinFn`，3 字及以上同步覆盖编辑距离 <= 1）。
 * 严格只读，零静态引入 `src/lib/novel/canon/**` 与 `pinyin-pro`。
 */
export function detectHomophoneCanonTypos(
  text: string,
  options: HomophoneCanonOptions,
): ProofreadIssue[] {
  if (!text || options.canonNames.length === 0) return []
  const index = buildCanonTypoIndex(
    options.canonNames,
    options.pinyinFn,
    options.extraIgnoreWords,
  )
  if (!index) return []

  const lineIndex = buildLineIndex(text)
  const protectedRanges = collectProtectedCanonRanges(text, index.exactRegex)
  const issues: ProofreadIssue[] = []

  CJK_RUN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CJK_RUN_RE.exec(text)) !== null) {
    const runIssues = scanRunForCanonTypos(
      match[0],
      match.index,
      text,
      lineIndex,
      index,
      protectedRanges,
      options.pinyinFn,
    )
    for (const item of runIssues) issues.push(item)
  }

  issues.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))
  return issues
}

// ──────────────────────────────────────────────────────────────────
// 聚合入口
// ──────────────────────────────────────────────────────────────────

function isRuleEnabled(
  enableRules: OfflineZhProofreadOptions["enableRules"],
  category: ProofreadRuleCategory,
): boolean {
  return enableRules?.[category] !== false
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now()
}

function countByCategory(issues: readonly ProofreadIssue[]): Record<ProofreadRuleCategory, number> {
  const counts: Record<ProofreadRuleCategory, number> = {
    punctuation: 0,
    de_di_de: 0,
    repeated_char: 0,
    era_forbidden: 0,
    homophone_canon: 0,
    placeholder: 0,
  }
  for (const issue of issues) {
    counts[issue.category] += 1
  }
  return counts
}

/**
 * 执行零 LLM 毫秒级离线中文校对（标点配对 / 的得地 / 叠字 / 时代禁词 / [待补]跳表 / 正典同音纠错）。
 * 严禁自动改写正文；所有问题均以只读诊断返回，由 UI 显式点击单条建议后再替换选区。
 */
export function runOfflineZhProofread(
  text: string,
  options: OfflineZhProofreadOptions = {},
): OfflineZhProofreadReport {
  const startTime = nowMs()
  const safeText = text ?? ""
  const lineIndex = buildLineIndex(safeText)
  const issues: ProofreadIssue[] = []

  if (isRuleEnabled(options.enableRules, "punctuation")) {
    issues.push(...scanPunctuationPairing(safeText, lineIndex))
  }
  if (isRuleEnabled(options.enableRules, "de_di_de")) {
    issues.push(...scanDeDiDeUsage(safeText, lineIndex))
  }
  if (isRuleEnabled(options.enableRules, "repeated_char")) {
    issues.push(...scanRepeatedChars(safeText, lineIndex))
  }
  if (isRuleEnabled(options.enableRules, "era_forbidden")) {
    issues.push(
      ...scanEraForbiddenWords(
        safeText,
        lineIndex,
        options.eraPack,
        options.customForbiddenWords,
      ),
    )
  }

  const placeholders = isRuleEnabled(options.enableRules, "placeholder")
    ? scanPlaceholderJumpTable(safeText)
    : []
  if (placeholders.length > 0) {
    issues.push(...placeholdersToIssues(placeholders))
  }

  if (
    isRuleEnabled(options.enableRules, "homophone_canon") &&
    options.canonNames &&
    options.canonNames.length > 0
  ) {
    issues.push(
      ...detectHomophoneCanonTypos(safeText, {
        canonNames: options.canonNames,
        pinyinFn: options.pinyinFn,
      }),
    )
  }

  issues.sort((a, b) => a.start - b.start || a.category.localeCompare(b.category))
  const durationMs = Math.max(0, Math.round((nowMs() - startTime) * 100) / 100)

  return {
    issues,
    placeholders,
    hasBlockingPlaceholders: placeholders.length > 0,
    countsByCategory: countByCategory(issues),
    totalIssues: issues.length,
    charCount: safeText.length,
    durationMs,
    gatePolicy: PROOFREAD_GATE_POLICY,
  }
}
