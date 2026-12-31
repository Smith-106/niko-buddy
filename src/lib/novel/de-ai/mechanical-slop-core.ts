/**
 * mechanical-slop-core.ts — slopScore 核心块（零 LLM 纯正则+算术）
 *
 * M12-1 增量切片：纯搬迁自 mechanical-slop-detector.ts（零逻辑变更）。
 * 内聚块：TIER1/2/3 中文 slop 词库 + SLOP 公式常量区 + 私有统计 helpers +
 * SlopHit/SlopReport + slopScore/classifySlop。原模块重导出本文件全部对外
 * 符号，对外 import 路径/符号名/签名不变。
 * 过渡公开导出（原模块二级检测器内用，非对外 ABI）：
 * TRANSITION_OPENER_THRESHOLD、SENTENCE_CV_LOW_THRESHOLD、
 * SENTENCE_MIN_FOR_CV_PENALTY、countOccurrences、collectTierRegexHits、
 * splitSentences、coefficientOfVariation。
 *
 * 纯函数纪律：本文件 import 仅 ./normalize-source-text 与 ../genre-profile（纯数据/纯函数，无 IO/LLM 依赖）；
 * 零 @/ 导入，零 store/fs/invoke/streamChat。
 */

import { normalizeSourceText } from "./normalize-source-text"
import {
  getDeAiExemptionsForGenre,
  type GenreDeAiExemptions,
  type GenreProfile,
} from "../genre-profile"

// ============================================================================
// 三级中文 slop 词库 (从 de-ai-rules.ts CHINESE_NOVEL_DE_AI_RULES 提取)
// 分级对齐 autonovel: TIER1 强禁用 / TIER2 可疑 / TIER3 机械句式正则
// ============================================================================

/** TIER1_BANNED: 总结腔/解释腔/AI 特征词 — 命中即高 penalty (强禁用) */
const TIER1_BANNED = [
  // 总结腔
  "这一切", "显然", "事实上", "实际上", "毫无疑问", "无可否认",
  // 解释腔
  "其实", "说白了", "换句话说", "简单来说", "通俗点讲",
  // Stage 6 ISS-20260802-001: high-signal summary / conclusion boilerplate.
  "值得一提的是", "不难发现", "综上所述", "总而言之",
  // S1a absorb (humanizer-zh 23 条禁止模式, 未覆盖部分): AI 套话/指纹词
  "众所周知", "不可否认", "显而易见", "不言而喻", "毋庸置疑",
  "值得注意的是", "需要指出的是", "在某种程度上",
  "多维度", "深层次", "彰显", "淋漓尽致",
  "令人印象深刻", "引人注目", "至关重要",
  // AI 特征词 (过度使用即 slop, 合理语境由中低 penalty + LLM 复核兜底)
  "似乎", "仿佛", "如同", "宛如", "犹如",
  // A11 TIER1 扩容: 高频中文 AI 强信号 (结语腔/情感强化), 已核实不与现有词重叠；
  // 「不禁」已由 TIER3 正则覆盖故不重复; 避免 突然/终于 等正常叙事常用词逆向误伤
  "意味深长",
  "久久无法平静",
  "涌上心头",
  "难以忘怀",
  "刻骨铭心",
  "历历在目",
  "心潮澎湃",
  "思绪万千",
] as const

/** TIER2_SUSPICIOUS: 模板句首/空洞形容/转折滥用 — 命中计中 penalty (可疑) */
const TIER2_SUSPICIOUS = [
  // 模板句首
  "与此同时", "紧接着", "就在这时", "恰在此时", "正当此刻",
  // 空洞形容
  "复杂", "微妙", "深刻", "独特", "特殊", "某种程度",
  // Stage 6 ISS-20260802-001: business / framework boilerplate.
  "赋能", "抓手", "底层逻辑", "颗粒度",
  // 转折滥用 (每段都用即 slop)
  "然而", "但是", "不过", "可是",
  // A11 TIER2 扩容: 可疑情感/动作虚饰 (空洞限定), 已核实不与现有库重叠
  "微微一愣",
  "一丝不易察觉的",
  "莫名地",
  "若有所思地",
  "说不清缘由",
  "无端地",
  "隐约觉得",
  "怔怔地",
] as const

/** 统一中英文引号方言字符类（支持弯引号 “”、直角引号 「」『』 与直引号 "） */
export const OPEN_QUOTE_CHAR_CLASS = "[「『“\"]"
export const CLOSE_QUOTE_CHAR_CLASS = "[」』”\"]"
export const CLOSE_QUOTE_BY_OPEN: Readonly<Record<string, string>> = {
  "「": "」",
  "『": "』",
  "“": "”",
  "\"": "\"",
}

/** TIER3 基线句式正则（8 条原始基线） */
const TIER3_BASELINE_PATTERNS: readonly RegExp[] = [
  /目光交汇的瞬间/,
  /空气仿佛凝固/,
  /心中五味杂陈/,
  /眼神变得坚定/,
  /时间一分一秒过去/,
  /双方陷入僵持/,
  /既[^，。,.]{1,8}又[^，。,.]{1,8}/, // 机械排比 既...又...（兼容 NFKC 后半角标点）
  /不仅[^，。,.]{1,8}还[^，。,.]{1,8}/, // 机械排比 不仅...还...
]

/**
 * TIER3 扩展句式正则（QF-v1 E6 + Stage 6 + T19 + A11）。
 * 与 TIER1_BANNED 去重（移除重复的「至关重要」），修正「喃喃自语」错字，
 * 并在所有排除标点类与对白引号类上兼容 NFKC 及弯/直角/直引号方言。
 */
const TIER3_EXTENDED_PATTERNS: readonly RegExp[] = [
  // --- QF-v1 E6 bounded extension (generic Chinese AI mannerisms) ---
  /不禁(?:陷入了?|感到|觉得)/,
  /心中暗道/,
  /嘴角(?:勾起|扬起)一丝/,
  /深吸一口气/,
  /眉头[微紧]?[锁皱]/,
  /一抹[^，。,.]{0,6}闪过/,
  /无法言说的/,
  /说不清道不明/,
  /像是在[说告]诉/,
  /空气中弥漫着/,
  /时间仿佛静止/,
  /不由自主地/,
  // Stage 6 ISS-20260802-001: density-marked boilerplate terms（「至关重要」已在 TIER1_BANNED，不再双计）.
  /确保/,
  /全方位/,
  // --- TASK-P2-19 (T19): TIER3_EXTENDED — 中文 AI 机械腔批量扩展 (synthetic-degraded 语料驱动) ---
  // 心理描写模板 (AI 腔常见: 过度概括式情绪)
  /心中充满了/,
  /心中[^，。,.]{0,8}充满/,
  /感到[^，。,.]{0,6}意外/,
  /感到[^。.]{0,12}不安/,
  /充满了疑惑/,  // 焦虑/疑惑/恐惧等概括
  /充满了[^，。,.]{2,6}和[^，。,.]{2,6}/,  // 充满了 X 和 Y 并列情绪
  /无法[^，。,.]{0,8}改变/,
  /不知道该如何[^，。,.]{0,8}/,  // 不知道如何面对/选择/回答
  /只能默默[^，。,.]{0,8}/,
  /暗暗[^，。,.]{0,8}决定/,
  // 叙事模板句 (AI 转场/开场套路)
  /从此[^，。,.]{0,12}发生了/,
  /等待[^，。,.]{0,6}的将是一场/,  // 等待她的将是一场…
  /命运的齿轮/,  // 经典 AI 命运腔
  /一切只是开始/,
  /一切才刚刚开始/,
  /时间仿佛[^，。,.]{0,6}停止/,  // 同义变体 (时间仿佛静止/停止)
  /目光在空气中相遇/,
  /努力保持镇定/,
  /她只能默默祈祷/,
  /[^，。,.]{0,6}心跳加速/,
  // 商战/职场 AI 腔 (过度抽象叙事)
  /[^。.]{0,10}的战略意义/,  // 过度抽象名词化
  /[^。.]{0,10}的深远影响/,
  /[^。.]{0,10}提供了新的[^。.]{0,6}/,
  /在[^，。,.]{3,8}的背景下/,  // 在...的背景下
  /[^。.]{0,8}翻天(?:覆地|地覆)/,  // 翻天覆地的变化 等
  /无法避免的冲突/,
  /[^。.]{0,8}的碰撞/,  // 文化/理念/价值观的碰撞
  // 对白/交互 AI 腔（统一支持 「」『』“”" 引号方言）
  new RegExp(`${OPEN_QUOTE_CHAR_CLASS}好了${CLOSE_QUOTE_CHAR_CLASS}?[^。.]{0,6}说`),
  new RegExp(`${OPEN_QUOTE_CHAR_CLASS}没事${CLOSE_QUOTE_CHAR_CLASS}?[^。.]{0,6}说`),
  new RegExp(`${OPEN_QUOTE_CHAR_CLASS}就这样${CLOSE_QUOTE_CHAR_CLASS}?[^。.]{0,6}说`),
  new RegExp(`${OPEN_QUOTE_CHAR_CLASS}好久不见${CLOSE_QUOTE_CHAR_CLASS}`),
  new RegExp(`${OPEN_QUOTE_CHAR_CLASS}你还好吗${CLOSE_QUOTE_CHAR_CLASS}`),
  new RegExp(`${OPEN_QUOTE_CHAR_CLASS}我会一直${CLOSE_QUOTE_CHAR_CLASS}`),
  new RegExp(`${OPEN_QUOTE_CHAR_CLASS}我回来了${CLOSE_QUOTE_CHAR_CLASS}`),
  // --- A11 TIER3 扩容: 高频中文 AI 腔句式 (心理/动作模板, 与现有正则不重叠) ---
  /喃喃自语/,
  /眼底深处闪过/,
  /压在心头的/,
  /出来时已成/,
  /暗中计划/,
  /不禁陷入(?:深思|回忆)/,
  /内心深处涌起的/,
  /刚想开口/,
]

/**
 * TIER3_FILLER: 机械句式正则 (prose cliché)。
 */
const TIER3_FILLER: readonly RegExp[] = [
  ...TIER3_BASELINE_PATTERNS,
  ...TIER3_EXTENDED_PATTERNS,
]

/** Exported for tests — count of extended TIER3 patterns (non-baseline, dynamically synced). */
export const TIER3_EXTENDED_PATTERN_COUNT = TIER3_EXTENDED_PATTERNS.length

// ============================================================================
// A3 质检公平性窗口：slop 公式常量区（集中一处，便于校准与回退）
// ============================================================================

/**
 * 公式开关: RAW_COUNT_FALLBACK = true → 回退旧裸计数制 (tier*n weight 直接求和)；
 * false (默认) → 新 density 制：severity = Σ max(0, density_i - target_i) * weight_i
 *   + Σ_sameTypeBurst * SLOP_CLUSTER_PENALTY。一键回退便于 A/B 比对与发版降级。
 */
export const RAW_COUNT_FALLBACK = false

/** slop 惩罚上限 (0-10)。 */
export const SLOP_PENALTY_MAX = 10
/** classifySlop 阈值（DD-3）——【待校准】暂维持 8/5，需真实语料校准后收敛。 */
export const SLOP_CLASSIFY_BLOCK_THRESHOLD = 8
/** classifySlop 阈值（DD-3）——【待校准】。 */
export const SLOP_CLASSIFY_WARN_THRESHOLD = 5

/** 裸计数旧公式权重 (RAW_COUNT_FALLBACK 时用)。 */
export const RAW_COUNT_WEIGHTS = { tier1: 1.5, tier2: 0.8, tier3: 1.0 } as const

/** 词数口径: Chinese 无词界，以非空白字符近似词数（density = hits / words * 1000）。 */
export const SLOP_DENSITY_PER = 1000
/** 密度分母下限（35 号 DD-3 标定 S4）: 短文本会系统性放大密度（~170 字样本 1 词命中
 *  即越 warn 线），与 SENTENCE_MIN_FOR_CV_PENALTY 同款 guard；生产 2-5K 字章节不受影响。 */
export const SLOP_DENSITY_MIN_WORDS = 500
/** 各 tier 每千字可容忍命中密度（低于容忍线不计 severity = 不误伤）。
 *  35 号 DD-3 标定 S2: tier3 3.0→1.0（human 层 tier3 密度全 0，ai P50=1.52，
 *  下调零 FPR 且 TPR warn 0.57→0.63-0.67）。 */
export const SLOP_DENSITY_TARGETS = {
  tier1: 1.0,
  tier2: 2.0,
  tier3: 1.0,
} as const
/** 各 tier 超出容忍线的边际权重。 */
export const SLOP_DENSITY_WEIGHTS = {
  tier1: 3.0,
  tier2: 1.5,
  tier3: 1.0,
} as const
/** 同类型短窗连击单体罚分。 */
export const SLOP_CLUSTER_PENALTY = 1.5
/** 同类型连击判定窗口（字符）。 */
export const SLOP_CLUSTER_WINDOW_CHARS = 200
/** 同类型连击最小爆发次数：窗口内 >= 3 次同类型命中算一次连击。 */
export const SLOP_CLUSTER_MIN_BURST = 3

/** 段落开头转折词比阈值（结构罚，与 density 无关，保留）。 */
export const TRANSITION_OPENER_THRESHOLD = 0.4
/**
 * 句长变异系数阈值 (低于此 → 句式机械 → +2 惩罚)。
 * 中文短句为主 CV 天然偏低 (autonovel 英文按词数分句 CV 分布更高, 阈值 0.3 对英文
 * 合理但对中文过严 — 正常中文叙事 CV 常在 0.2~0.3)。中文版调到 0.1: 只有句长
 * 极度一致 (几乎全同长) 才罚。另加 SENTENCE_MIN_FOR_CV_PENALTY 句数 guard,
 * 避免短文本 (2-3 句) 偶然 CV 低被误罚。
 */
export const SENTENCE_CV_LOW_THRESHOLD = 0.1
export const SENTENCE_MIN_FOR_CV_PENALTY = 5
/** 结构罚常量（CV 过齐 / 转折开头过多）。 */
const STRUCTURAL_PENALTY_CV = 2
const STRUCTURAL_PENALTY_TRANSITION = 2

/** 段落开头转折词集合 (用于 transitionOpenerRatio 统计) */
const PARAGRAPH_TRANSITION_OPENERS = [
  "然而", "但是", "不过", "可是", "与此同时", "紧接着", "此外", "因此",
] as const
// ============================================================================
// slopScore: 机械算术 (零 LLM)
// ============================================================================

export interface SlopHit {
  kw: string
  count: number
}

export interface SlopScoreOptions {
  /** 可选体裁标识或已解析 GenreProfile；未传或商业男频时逐字节保持默认逻辑。 */
  genre?: string | GenreProfile
  /** 显式指定修辞词 TIER1→TIER2 降档与每千字密度上限（绝不关闭 P1 门）。 */
  deAiExemptions?: GenreDeAiExemptions
}

export interface SlopReport {
  tier1Hits: SlopHit[]
  tier2Hits: SlopHit[]
  tier3Hits: SlopHit[]
  /** 句长变异系数 (CV): 越低越机械 (全短句/全长句), 高 CV = 句长多样 = 更人写 */
  sentenceLengthCV: number
  /** 段落开头转折词占比: 越高越模板化 */
  transitionOpenerRatio: number
  /** 综合 slop 惩罚分 0-10 (0=clean, 10=pure slop) */
  slopPenalty: number
  /** S1a: 防绕过预处理计数 (零宽+同形字) — humanizer 旁路痕迹, 0=无旁路 */
  bypassCount?: number
  /** S1a: 被剥离的零宽字符数 */
  zeroWidthCount?: number
  /** S1a: 被还原的同形字字符数 */
  homoglyphCount?: number
  /** Wave C: 破折号命中次数（—— / — / --） */
  emDashCount?: number
  /** Wave C: 省略号命中次数（…… / … / ...） */
  ellipsisCount?: number
  /** #206.5: 仅在体裁降档生效时返回，记录从 TIER1 降档至 TIER2 的修辞词命中 */
  downgradedTier1Hits?: SlopHit[]
  /** #206.5: 仅在体裁降档生效时返回，标记降档词合计密度是否超过每千字上限 */
  downgradedDensityExceeded?: boolean
}

const TIER1_BANNED_SET = new Set<string>(TIER1_BANNED)
/** 降档词每千字密度上限硬顶，防止异常配置通过无穷大变相关闭 P1 门。 */
const MAX_DE_AI_EXEMPTION_DENSITY_PER_K = 10

interface EffectiveSlopLexicons {
  readonly tier1: readonly string[]
  readonly tier2: readonly string[]
  readonly downgraded: readonly string[]
  readonly maxDensityPerK: number
}

function resolveEffectiveSlopLexicons(options?: SlopScoreOptions): EffectiveSlopLexicons | null {
  if (!options) return null
  const exemptions = options.deAiExemptions ?? getDeAiExemptionsForGenre(options.genre)
  if (!exemptions || exemptions.downgradeTier1ToTier2.length === 0) return null
  const downgradedSet = new Set(
    exemptions.downgradeTier1ToTier2.filter((word) => TIER1_BANNED_SET.has(word)),
  )
  if (downgradedSet.size === 0) return null
  const rawMax = exemptions.maxDensityPerK
  const maxDensityPerK = Number.isFinite(rawMax)
    ? Math.max(0, Math.min(MAX_DE_AI_EXEMPTION_DENSITY_PER_K, rawMax))
    : MAX_DE_AI_EXEMPTION_DENSITY_PER_K
  const tier1 = TIER1_BANNED.filter((word) => !downgradedSet.has(word))
  const downgraded = TIER1_BANNED.filter((word) => downgradedSet.has(word))
  const tier2 = [...TIER2_SUSPICIOUS, ...downgraded]
  return { tier1, tier2, downgraded, maxDensityPerK }
}

/** 统计某词在文本中的出现次数 (indexOf 遍历, 中文无词界) */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    count++
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return count
}

/** 统计某词在文本中的所有出现位置（字符索引，供同型短窗连击聚类）。 */
function occurrencePositions(haystack: string, needle: string): number[] {
  const positions: number[] = []
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    positions.push(idx)
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return positions
}

/** 统计某正则命中的所有位置（matchAll/bepush 的 index）。 */
function regexOccurrencePositions(text: string, pattern: RegExp): number[] {
  const positions: number[] = []
  const re = new RegExp(pattern.source, "g")
  let m: RegExpExecArray | null
  let guard = 0
  while ((m = re.exec(text)) !== null && guard++ < 1000) {
    positions.push(m.index)
  }
  return positions
}

/** 收集某 tier（词库 + 可选正则）全部匹配位置。 */
function collectTierPositions(
  text: string,
  lexicon: readonly string[],
  patterns: readonly RegExp[],
): number[] {
  const positions: number[] = []
  for (const kw of lexicon) positions.push(...occurrencePositions(text, kw))
  for (const re of patterns) positions.push(...regexOccurrencePositions(text, re))
  return positions.sort((a, b) => a - b)
}

/**
 * 同类型短窗连击计数: 同一窗口 (SLOP_CLUSTER_WINDOW_CHARS) 内 >= SLOP_CLUSTER_MIN_BURST
 * 次同类型命中计 1 次连击。滑窗贪心: 以每个起点向后取窗口内最大连续同型命中段。
 */
function countSameTypeBursts(positions: number[]): number {
  if (positions.length < SLOP_CLUSTER_MIN_BURST) return 0
  let bursts = 0
  let i = 0
  while (i < positions.length) {
    let j = i + 1
    while (
      j < positions.length &&
      positions[j] - positions[i] <= SLOP_CLUSTER_WINDOW_CHARS
    ) {
      j++
    }
    const run = j - i
    if (run >= SLOP_CLUSTER_MIN_BURST) {
      bursts++
      i += run
    } else {
      i++
    }
  }
  return bursts
}

/** 收集 tier 命中 (词库版) */
function collectTierHits(text: string, lexicon: readonly string[]): SlopHit[] {
  const hits: SlopHit[] = []
  for (const kw of lexicon) {
    const count = countOccurrences(text, kw)
    if (count > 0) hits.push({ kw, count })
  }
  return hits
}

/** 收集 tier 命中 (正则版, TIER3) */
export function collectTierRegexHits(text: string, patterns: readonly RegExp[]): SlopHit[] {
  const hits: SlopHit[] = []
  for (const re of patterns) {
    const matches = text.match(new RegExp(re.source, "g"))
    if (matches && matches.length > 0) {
      hits.push({ kw: re.source, count: matches.length })
    }
  }
  return hits
}

/** 按句号/问号/叹号分句, 返回每句长度数组 (字符数)；先折叠省略号防止 NFKC 后 ...... 误劈短句 */
export function splitSentences(text: string): number[] {
  if (!text || text.trim().length === 0) return []
  const collapsed = text.replace(/\.{3,}/g, "…")
  // 中文句末标点 + 英文句号
  const sentences = collapsed.split(/[。！？.?!]/).map((s) => s.trim()).filter((s) => s.length > 0)
  return sentences.map((s) => s.length)
}

/** 计算句长变异系数 CV = stddev / mean (越低越机械) */
export function coefficientOfVariation(lengths: number[]): number {
  if (lengths.length === 0) return 0
  const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length
  if (mean === 0) return 0
  const variance = lengths.reduce((sum, l) => sum + (l - mean) ** 2, 0) / lengths.length
  const stddev = Math.sqrt(variance)
  return mean > 0 ? stddev / mean : 0
}

/** 统计段落开头转折词占比 */
function transitionOpenerRatio(text: string): number {
  if (!text || text.trim().length === 0) return 0
  const paragraphs = text.split(/\n+/).map((p) => p.trim()).filter((p) => p.length > 0)
  let openerCount = 0
  for (const p of paragraphs) {
    if (PARAGRAPH_TRANSITION_OPENERS.some((op) => p.startsWith(op))) openerCount++
  }
  return openerCount / paragraphs.length
}

/**
 * 机械 slop 检测 (零 LLM 纯算术)。
 * 入口走 normalizeSourceText (NFKC + 零宽 + soft-hyphen) 得归一化文本, 再统计 ——
 * A4 检测视图: 只读归一化副本, 不写存储字节。
 *
 * A3 默认 density 制（质检公平性窗口）:
 *   density_i  = tierCount_i / words * SLOP_DENSITY_PER    (每千字命中密度)
 *   severity   = Σ_tier max(0, density_i - target_i) * weight_i
 *              + Σ_sameTypeBurst * SLOP_CLUSTER_PENALTY
 *              + structural (CV 过齐 / 转折开头过多)
 *   slopPenalty = clamp(severity, 0, 10)
 *
 * RAW_COUNT_FALLBACK = true 时回退旧裸计数制。
 */
/** 剥离文档顶部标准 YAML frontmatter（避免 --- 与 summary 污染破折号/分句/词频统计）。 */
function stripLeadingYamlFrontmatter(raw: string): string {
  const clean = raw.replace(/^\uFEFF/, "")
  const lines = clean.split(/\r?\n/)
  if (lines.length < 3 || lines[0]!.trim() !== "---") return raw
  let hasYamlKey = false
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (trimmed === "---") {
      return hasYamlKey ? lines.slice(i + 1).join("\n") : raw
    }
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue
    if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
      hasYamlKey = true
    } else if (!hasYamlKey) {
      return raw
    }
  }
  return raw
}

export function slopScore(rawText: string, options?: SlopScoreOptions): SlopReport {
  const bodyText = stripLeadingYamlFrontmatter(rawText)
  const { text, zeroWidthCount, homoglyphCount } = normalizeSourceText(bodyText)
  const bypassCount = zeroWidthCount + homoglyphCount
  const effective = resolveEffectiveSlopLexicons(options)
  const tier1Lexicon = effective ? effective.tier1 : TIER1_BANNED
  const tier2Lexicon = effective ? effective.tier2 : TIER2_SUSPICIOUS

  const tier1Hits = collectTierHits(text, tier1Lexicon)
  const tier2Hits = collectTierHits(text, tier2Lexicon)
  const tier3Hits = collectTierRegexHits(text, TIER3_FILLER)
  const downgradedTier1Hits = effective ? collectTierHits(text, effective.downgraded) : undefined

  const tier1Count = tier1Hits.reduce((s, h) => s + h.count, 0)
  const tier2Count = tier2Hits.reduce((s, h) => s + h.count, 0)
  const tier3Count = tier3Hits.reduce((s, h) => s + h.count, 0)

  const sentenceLengths = splitSentences(bodyText)
  const sentenceLengthCV = coefficientOfVariation(sentenceLengths)
  const transRatio = transitionOpenerRatio(text)

  let downgradedDensityExceeded = false
  let penalty: number
  if (RAW_COUNT_FALLBACK) {
    // 旧裸计数制 (A/B 比对 / 发版降级)。
    /* v8 ignore next -- 台账 mechanical-slop-core.ts L413：RAW_COUNT_FALLBACK 是 `export const ... = false`（L165）编译期常量，全仓无 spec / 运行时消费者可改写，故本分支恒不执行；保留是刻意的 A/B 回退与发版降级开关 */
    penalty =
      tier1Count * RAW_COUNT_WEIGHTS.tier1 +
      tier2Count * RAW_COUNT_WEIGHTS.tier2 +
      tier3Count * RAW_COUNT_WEIGHTS.tier3
  } else {
    // A3 density 制 (篇幅归一)。
    const words = Math.max(SLOP_DENSITY_MIN_WORDS, text.replace(/\s+/g, "").length)
    const density1 = (tier1Count / words) * SLOP_DENSITY_PER
    const density2 = (tier2Count / words) * SLOP_DENSITY_PER
    const density3 = (tier3Count / words) * SLOP_DENSITY_PER

    let severity =
      Math.max(0, density1 - SLOP_DENSITY_TARGETS.tier1) * SLOP_DENSITY_WEIGHTS.tier1 +
      Math.max(0, density2 - SLOP_DENSITY_TARGETS.tier2) * SLOP_DENSITY_WEIGHTS.tier2 +
      Math.max(0, density3 - SLOP_DENSITY_TARGETS.tier3) * SLOP_DENSITY_WEIGHTS.tier3

    if (effective && downgradedTier1Hits) {
      const downgradedCount = downgradedTier1Hits.reduce((s, h) => s + h.count, 0)
      const downgradedDensity = (downgradedCount / words) * SLOP_DENSITY_PER
      if (downgradedDensity > effective.maxDensityPerK) {
        downgradedDensityExceeded = true
        severity += (downgradedDensity - effective.maxDensityPerK) * SLOP_DENSITY_WEIGHTS.tier1
      }
    }

    // 同类型连击 (同 tier 短窗集中命中)。
    const tier1Bursts = countSameTypeBursts(collectTierPositions(text, tier1Lexicon, []))
    const tier2Bursts = countSameTypeBursts(collectTierPositions(text, tier2Lexicon, []))
    const tier3Bursts = countSameTypeBursts(collectTierPositions(text, [], TIER3_FILLER))

    penalty = severity + (tier1Bursts + tier2Bursts + tier3Bursts) * SLOP_CLUSTER_PENALTY
  }

  // 结构罚 (与篇幅无关，保留): CV 过齐 / 转折开头过多。
  if (
    sentenceLengths.length >= SENTENCE_MIN_FOR_CV_PENALTY &&
    sentenceLengthCV < SENTENCE_CV_LOW_THRESHOLD
  ) {
    penalty += STRUCTURAL_PENALTY_CV
  }
  if (transRatio > TRANSITION_OPENER_THRESHOLD) {
    penalty += STRUCTURAL_PENALTY_TRANSITION
  }
  penalty = Math.max(0, Math.min(SLOP_PENALTY_MAX, penalty))

  const emDashCount = (bodyText.match(/——|—|--/g) ?? []).length
  // 在未 NFKC 原文上计数，避免单个中文「……」被 NFKC 展开为 6 点后双计
  const ellipsisCount = (bodyText.match(/……|…|\.{3,}/g) ?? []).length

  const report: SlopReport = {
    tier1Hits,
    tier2Hits,
    tier3Hits,
    sentenceLengthCV,
    transitionOpenerRatio: transRatio,
    slopPenalty: penalty,
    bypassCount,
    zeroWidthCount,
    homoglyphCount,
    emDashCount,
    ellipsisCount,
  }
  if (effective && downgradedTier1Hits) {
    report.downgradedTier1Hits = downgradedTier1Hits
    report.downgradedDensityExceeded = downgradedDensityExceeded
  }
  return report
}

/**
 * slop 分级判定 (DD-3): >=8 阻断 Anti-AI / 5-8 warning 注入 / <5 不注入。
 * 返回 verdict: 'block' | 'warn' | 'clean', 供 dimension-review-adapter 前置门控。
 */
export function classifySlop(report: SlopReport): "block" | "warn" | "clean" {
  if (report.slopPenalty >= 8) return "block"
  if (report.slopPenalty >= 5) return "warn"
  return "clean"
}

export interface ProperNounInvarianceResult {
  invariant: boolean
  preserved: string[]
  dropped: string[]
  altered: string[]
  addedUnknown: string[]
  summary: string
}

const NON_PERSON_SECOND_CHARS = new Set(
  Array.from(
    "的了着过得地之与和及或而则乃便就却也都又再还才只很更最太已将正刚被把从向往在于以为是有无不非未没别莫勿此那这其各每某几多少全半个只条片座棵株根枝等们么吗呢吧啊呀哇哦嗯中间内外上下前后左右旁边侧里头尾顶底口处",
  ),
)

const NON_PERSON_BIGRAM_WORDS = new Set<string>(
  [
    "林深", "林密", "林暗", "林静", "林幽", "林木", "林立", "林海", "林荫", "林阴", "林泉", "林涛", "林莽", "林径",
    "林道", "林路", "林地", "林区", "林场", "林带", "林业", "林火", "林影", "林雾", "林风", "林鸟", "林梢", "林壑",
    "陈旧", "陈年", "陈设", "陈列", "陈词", "陈情", "陈述", "陈腐", "陈酿", "陈气", "陈迹", "陈规", "陈案",
    "周遭", "周围", "周身", "周全", "周密", "周折", "周旋", "周期", "周年", "周日", "周岁", "周末", "周边", "周转", "周到", "周正",
    "苏醒", "白日", "白色", "白衣", "白发", "白雪", "白云", "白雾", "白银", "白纸", "白昼", "白天", "白费", "白忙", "白搭", "白眼", "白骨",
    "高大", "高度", "高声", "高楼", "高峰", "高山", "高空", "高手", "高昂", "高兴", "高级", "高明", "高傲", "高贵", "高悬", "高举", "高喊",
    "方才", "方向", "方式", "方法", "方面", "方圆", "方阵", "方丈", "方便", "方案", "方寸", "方位",
    "石阶", "石桥", "石碑", "石头", "石壁", "石门", "石室", "石板", "石柱", "石像", "石块", "石桌", "石凳", "石子", "石路", "石缝",
    "江水", "江面", "江岸", "江南", "江北", "江湖", "江山", "江风", "江雾",
    "风声", "风雨", "风雪", "风景", "风暴", "风格", "风度", "风险", "风向", "风浪", "风尘", "风波", "风俗", "风气", "风采", "风貌",
    "云层", "云雾", "云海", "云端", "云霞", "云朵", "云烟",
    "花瓣", "花园", "花朵", "花香", "花草", "花木", "花纹", "花费", "花样", "花灯",
    "叶落", "叶片", "叶脉", "叶影", "叶尖",
    "山坡", "山峰", "山谷", "山脚", "山腰", "山顶", "山洞", "山路", "山道", "山林", "山庄", "山门", "山风", "山雾", "山泉", "山石", "山脉", "山河", "山野", "山村",
    "水声", "水面", "水流", "水汽", "水雾", "水波", "水花", "水滴", "水缸", "水井", "水桶", "水坑", "水洼", "水草", "水底", "水银", "水墨",
    "金光", "金色", "金钱", "金银", "金属", "金丹", "金殿", "金印", "金甲", "金钗", "金牌", "金针",
    "陆地", "陆续", "陆路", "顾忌", "顾虑", "顾及", "顾问", "顾客", "顾盼", "顾全", "顾念",
    "许久", "许多", "许可", "许诺", "许愿", "何必", "何苦", "何况", "何曾", "何尝", "何妨", "何止", "何等", "何如", "何故",
    "谢意", "谢礼", "谢罪", "谢幕", "谢绝", "唐突", "严厉", "严格", "严肃", "严密", "严峻", "严寒", "严防", "严禁", "严重",
    "温和", "温暖", "温柔", "温度", "温润", "温热", "温顺", "温存", "温习",
    "冷笑", "冷哼", "冷声", "冷静", "冷漠", "冷淡", "冷冽", "冷峻", "冷酷", "冷清", "冷落", "冷风", "冷汗", "冷箭", "冷眼", "冷光", "冷气", "冷血", "冷意",
    "古怪", "古老", "古董", "古籍", "古卷", "古人", "古代", "古风", "古道", "古刹", "古树", "古琴", "古剑", "古铜", "古玉",
    "安稳", "安静", "安全", "安心", "安排", "安慰", "安抚", "安顿", "安详", "安宁", "安然", "安分", "安危", "安康", "安好", "安插", "安装", "安放",
    "平静", "平常", "平时", "平日", "平安", "平稳", "平淡", "平缓", "平息", "平复", "平地", "平原", "平面", "平分", "平均", "平白", "平生", "平素", "平庸", "平反",
    "正好", "正常", "正式", "正确", "正当", "正面", "正直", "正经", "正气", "正色", "正宗", "正统", "正派", "正途", "正午", "正厅", "正堂", "正门", "正殿", "正房", "正巧",
    "长久", "长远", "长剑", "长刀", "长枪", "长袍", "长衫", "长袖", "长发", "长叹", "长啸", "长夜", "长街", "长廊", "长桌", "长凳", "长老", "长辈", "长官", "长相", "长势", "长进", "长度", "长短", "长途",
    "明月", "明亮", "明白", "明显", "明确", "明日", "明天", "明早", "明晨", "明年", "明灯", "明火", "明暗", "明察", "明鉴", "明智", "明朗", "明媚", "明镜", "明哲",
  ],
)

const NON_PERSON_LEFT_COMPOUNDS = new Set<string>(
  [
    "山林", "树林", "密林", "竹林", "森林", "园林", "松林", "丛林", "幽林", "老林", "古林", "荒林",
    "枫林", "梅林", "桃林", "杏林", "柏林", "碑林", "翰林", "儒林", "武林", "绿林", "禅林", "石林", "深林",
  ],
)

const NON_PERSON_RIGHT_COMPOUNDS = new Set<string>(
  ["深处", "干事", "先生", "大人", "掌柜", "长老", "公子", "姑娘", "小姐", "少爷", "师兄", "师姐", "师弟", "师妹"],
)

const PERSON_PREFIX_CUE_RE =
  /(?:父亲|母亲|师父|师尊|师兄|师姐|师弟|师妹|公子|少爷|小姐|姑娘|大人|长老|掌柜|向|对|朝|冲|跟|同|问|答|见|唤|叫|找|带|拉|扶|救|杀|斩|盯|望|看|给|替|帮|把|将|被|由|让|随)$/
const PERSON_SUFFIX_ACTION_RE =
  /^(?:说道|笑道|问道|答道|回道|喝道|叹道|喊道|吼道|冷笑|轻笑|苦笑|微笑|大笑|低声|沉声|轻声|冷声|淡淡|缓缓|开口|起身|转身|站起|坐下|走|跑|步|迈|踏|进|出|来|去|回|退|跃|掠|冲|停|立|站|坐|躺|跪|俯|仰|抬|垂|皱|睁|闭|望|看|盯|瞥|扫|转|挥|握|攥|抓|捏|拿|举|提|拔|抽|收|放|推|拉|撬|翻|合|开|关|敲|拍|按|点|指|摆|摇|晃|伸|缩|抱|背|扛|带|领|携|穿|戴|脱|换|吃|喝|饮|睡|醒|想|思|念|听|闻|觉|感|知|懂|怕|怒|喜|惊|愣|怔|默|叹|哭|泪|忍|咬|抿|勾|扬|微微|轻轻|猛地|骤然|立刻|连忙|快步|独自|默默|冷冷|平静|沉着|皱眉|点头|摇头|拱手|抱拳|行礼|低头|抬头|回头|扭头|侧头|转头|说|道|问|答|回|笑|哼|喝|喊|吼|叫|骂|的)/

function collectNounRightContexts(text: string, noun: string): Set<string> {
  const contexts = new Set<string>()
  let idx = text.indexOf(noun)
  while (idx !== -1) {
    const right = text.slice(idx + noun.length, idx + noun.length + 2)
    if (/^[\u4e00-\u9fff]{2}$/.test(right)) contexts.add(right)
    idx = text.indexOf(noun, idx + noun.length)
  }
  return contexts
}

function isLikelyPersonCandidateAt(
  residualText: string,
  matchIndex: number,
  tok: string,
  nounRightContexts: ReadonlySet<string>,
): boolean {
  const secondChar = tok[1] ?? ""
  if (NON_PERSON_SECOND_CHARS.has(secondChar) || NON_PERSON_BIGRAM_WORDS.has(tok)) {
    return false
  }
  const prevChar = matchIndex > 0 ? (residualText[matchIndex - 1] ?? "") : ""
  const nextChar = residualText[matchIndex + tok.length] ?? ""
  if (prevChar && NON_PERSON_LEFT_COMPOUNDS.has(`${prevChar}${tok[0]}`)) return false
  if (nextChar && NON_PERSON_RIGHT_COMPOUNDS.has(`${secondChar}${nextChar}`)) return false

  const rightSlice = residualText.slice(matchIndex + tok.length, matchIndex + tok.length + 4)
  if (nounRightContexts.size > 0 && nounRightContexts.has(rightSlice.slice(0, 2))) {
    return true
  }
  const leftSlice = residualText.slice(Math.max(0, matchIndex - 3), matchIndex)
  return PERSON_SUFFIX_ACTION_RE.test(rightSlice) || PERSON_PREFIX_CUE_RE.test(leftSlice)
}

function collectTwoCharNearMatchCounts(
  residualText: string,
  re: RegExp,
  nounRightContexts: ReadonlySet<string>,
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const m of residualText.matchAll(re)) {
    const tok = m[0]!
    const idx = m.index ?? 0
    if (!isLikelyPersonCandidateAt(residualText, idx, tok, nounRightContexts)) continue
    counts.set(tok, (counts.get(tok) ?? 0) + 1)
  }
  return counts
}

/**
 * 检测专名是否被近形改写（如「林渊」→「林远」、「林远」→「林墨」、「青铜钥匙」→「青铜密钥」）。
 * 先剔除精确匹配的原专名，避免保留下来的原专名自身触发误报；
 * 对 2 字专名引入非人名常词/跨词滤网与上下文人名槽位验证，防止把同姓景物/常规词（如「林深」「山林深处」）
 * 误判为 P0 专名篡改；若提供 `beforeText`，仅将相对修订前**新增或频次上升**的近形词视为篡改。
 */
export function isNearMatchAlteration(noun: string, text: string, beforeText?: string): boolean {
  if (noun.length < 2) return false
  const residualText = text.split(noun).join(" ")
  const residualBefore = beforeText !== undefined ? beforeText.split(noun).join(" ") : undefined
  if (noun.length === 2) {
    const escapedFirst = noun[0]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const re = new RegExp(`${escapedFirst}[\\u4e00-\\u9fff]`, "g")
    const nounRightContexts = beforeText !== undefined ? collectNounRightContexts(beforeText, noun) : new Set<string>()
    const afterCounts = collectTwoCharNearMatchCounts(residualText, re, nounRightContexts)
    if (afterCounts.size === 0) return false
    if (residualBefore === undefined) return true
    const beforeCounts = collectTwoCharNearMatchCounts(residualBefore, re, nounRightContexts)
    for (const [tok, cnt] of afterCounts) {
      if (cnt > (beforeCounts.get(tok) ?? 0)) return true
    }
    return false
  }
  for (let i = 0; i < noun.length; i += 1) {
    const stem = noun.slice(0, i) + noun.slice(i + 1)
    if (stem.length < 2) continue
    if (residualBefore === undefined) {
      if (residualText.includes(stem)) return true
    } else if (countOccurrences(residualText, stem) > countOccurrences(residualBefore, stem)) {
      return true
    }
  }
  return false
}

const PARTIAL_DROP_SUFFIX_RE = /\(\d+->\d+\)$/

/**
 * 判定专名核对结果是否构成 Stage 5 实质返修的 P0 级专名破坏：
 * - 命中真实近形篡改（`altered.length > 0`），或
 * - 已知专名在返修后完全消失（`beforeCount > 0 && afterCount === 0`，不带 `(a->b)` 后缀）。
 * 正常代词替换引起的轻微频次变化（如 `陈屿(14->12)` 且无篡改）或按审稿建议补入已有正典实体，
 * 不应被误判为 P0 专名破坏而强制回滚整轮返修。
 */
export function hasSevereProperNounViolation(result: ProperNounInvarianceResult): boolean {
  if (result.altered.length > 0) return true
  return result.dropped.some((entry) => !PARTIAL_DROP_SUFFIX_RE.test(entry))
}

/**
 * MOD-16 修文前后专名不变性校验（零 LLM）：
 * 检查已知专名（人名/地名/器物/势力）在去 AI 润色/返修前后是否被遗漏、局部频次缩水、篡改或凭空引入。
 */
export function verifyProperNounInvariance(
  beforeText: string,
  afterText: string,
  knownNouns: readonly string[],
): ProperNounInvarianceResult {
  const before = normalizeSourceText(beforeText).text
  const after = normalizeSourceText(afterText).text
  const uniqueNouns = [
    ...new Set(knownNouns.map((n) => normalizeSourceText(n).text.trim()).filter((n) => n.length > 0)),
  ]
  const preserved: string[] = []
  const dropped: string[] = []
  const altered: string[] = []
  const addedUnknown: string[] = []

  for (const noun of uniqueNouns) {
    const beforeCount = countOccurrences(before, noun)
    const afterCount = countOccurrences(after, noun)
    if (beforeCount > 0 && afterCount === 0) {
      dropped.push(noun)
      if (isNearMatchAlteration(noun, after, before)) altered.push(noun)
    } else if (beforeCount > 0 && afterCount < beforeCount) {
      dropped.push(`${noun}(${beforeCount}->${afterCount})`)
      if (isNearMatchAlteration(noun, after, before)) altered.push(noun)
    } else if (beforeCount > 0) {
      preserved.push(noun)
    } else if (afterCount > 0) {
      addedUnknown.push(noun)
    }
  }

  const invariant = dropped.length === 0 && altered.length === 0 && addedUnknown.length === 0
  const summary = invariant
    ? `专名不变性通过（保留 ${preserved.length} 项已知专名）。`
    : `专名不变性违背：丢失=[${dropped.join("、")}]，疑似篡改=[${altered.join("、")}]，新增未知=[${addedUnknown.join("、")}]。`

  return { invariant, preserved, dropped, altered, addedUnknown, summary }
}
