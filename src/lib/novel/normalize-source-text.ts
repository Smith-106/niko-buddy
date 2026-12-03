/**
 * normalize-source-text.ts —— 统一字符归一入口 (roadmap A4, 质检公平性窗口)
 *
 * 职责: 为「检测/索引视图」提供一致的文本归一原语; 不用于改写正文存储。
 *  - stripInvisibleBypassChars: 零宽 + Bidi 方向控制 + Unicode Tag 字符剥离（不做繁简转换）
 *  - normalizeText: 隐形防绕过剥离 + CJK 同形字还原 (自 mechanical-slop-detector 提升, ABI 兼容)
 *  - normalizeSourceText: NFKC + 软连字符剥离 + normalizeText (检测视图统一入口)
 *
 * @license MIT © Niko Buddy
 */

/** 零宽字符正则: ZWSP U+200B / ZWNJ U+200C / ZWJ U+200D / WORD JOINER U+2060 / BOM U+FEFF */
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g

/** Bidi 方向控制字符正则: LRM/RLM (U+200E..U+200F), LRE..RLO (U+202A..U+202E), LRI..PDI (U+2066..U+2069) */
const BIDI_CONTROL_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

/** Unicode Tag 字符正则 (U+E0000..U+E007F, 必须使用 /u 以按完整码点计数/剥离) */
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/gu

/**
 * C2 (roadmap batch C2): 「生僻混淆同形字」键集 — 仅这些键计入 homoglyphCount /
 * bypassCount 作为 AI-humanizer 旁路信号。
 */
const SUSPICIOUS_HOMOGLYPH_KEYS: ReadonlySet<string> = new Set<string>([
  "а", "е", "о", "р", "с", "х", "у", "к", "м", "н", "в", "т",
  "А", "Е", "О", "Р", "С", "Х", "У", "К", "М", "Н", "В", "Т",
])

export { SUSPICIOUS_HOMOGLYPH_KEYS }

const CJK_HOMOGLYPH_MAP: Readonly<Record<string, string>> = {
  "０": "0", "１": "1", "２": "2", "３": "3", "４": "4",
  "５": "5", "６": "6", "７": "7", "８": "8", "９": "9",
  "裡": "里", "裏": "里", "牠": "它", "妳": "你", "妳們": "你们",
  "的確": "的确", "彷彿": "仿佛", "傢伙": "家伙", "因為": "因为",
  "已經": "已经", "認識": "认识", "時間": "时间", "媽媽": "妈妈",
  "父親": "父亲", "母親": "母亲", "聲音": "声音", "樣": "样",
  "邊": "边", "隻": "只", "雙": "双", "無": "无", "們": "们",
  "說": "说", "話": "话", "書": "书", "讀": "读", "寫": "写",
  "車": "车", "門": "门", "問": "问", "開": "开", "關": "关",
  "點": "点", "頭": "头", "體": "体", "鳥": "鸟", "馬": "马",
  "魚": "鱼", "鳥瞰": "鸟瞰",
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x",
  "у": "y", "к": "k", "м": "m", "н": "h", "в": "b", "т": "t",
  "А": "A", "Е": "E", "О": "O", "Р": "P", "С": "C", "Х": "X",
  "У": "Y", "К": "K", "М": "M", "Н": "H", "В": "B", "Т": "T",
}

const CJK_HOMOGLYPH_KEYS = Object.keys(CJK_HOMOGLYPH_MAP).sort((a, b) => b.length - a.length)
const CJK_HOMOGLYPH_RE = new RegExp(`(${CJK_HOMOGLYPH_KEYS.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "g")

export interface StripInvisibleResult {
  text: string
  zeroWidthCount: number
  bidiAndTagCount: number
  totalStripped: number
}

/**
 * 仅剥离零宽字符、Bidi 方向控制符与 Unicode Tag 字符，不做繁简/同形字转换。
 * 供导入清洗门控使用（保真保留繁体原文）。
 */
export function stripInvisibleBypassChars(rawText: string): StripInvisibleResult {
  if (!rawText) {
    return { text: rawText, zeroWidthCount: 0, bidiAndTagCount: 0, totalStripped: 0 }
  }
  let zeroWidthCount = 0
  let bidiAndTagCount = 0
  const noZeroWidth = rawText.replace(ZERO_WIDTH_RE, () => {
    zeroWidthCount++
    return ""
  })
  const noBidi = noZeroWidth.replace(BIDI_CONTROL_RE, () => {
    bidiAndTagCount++
    return ""
  })
  const text = noBidi.replace(UNICODE_TAG_RE, () => {
    bidiAndTagCount++
    return ""
  })
  return {
    text,
    zeroWidthCount,
    bidiAndTagCount,
    totalStripped: zeroWidthCount + bidiAndTagCount,
  }
}

/**
 * normalizeText 结果: 剥离/还原后的文本 + 被剥离的防绕过字符计数。
 * 调用方可用 bypassCount 作为额外的 AI 信号 (humanizer 旁路痕迹)。
 */
export interface NormalizeTextResult {
  text: string
  /** 剥离的隐形字符数（含零宽字符、Bidi 控制符与 Unicode Tag 字符） */
  zeroWidthCount: number
  /** 还原的『生僻混淆同形字』字符数 (仅 SUSPICIOUS_HOMOGLYPH_KEYS 内键计入; 常见繁简互转/全角不计数) */
  homoglyphCount: number
  /** 总防绕过字符数 (zeroWidth + homoglyph) */
  bypassCount: number
  /** 剥离的 Bidi 控制符与 Unicode Tag 字符数（仅 >0 时附带，保零值契约向后兼容） */
  bidiAndTagCount?: number
}

/**
 * 防绕过预处理: 剥离零宽/Bidi/Unicode Tag 字符 + 还原 CJK 同形字。
 */
export function normalizeText(rawText: string): NormalizeTextResult {
  if (!rawText) return { text: rawText, zeroWidthCount: 0, homoglyphCount: 0, bypassCount: 0 }
  const stripped = stripInvisibleBypassChars(rawText)
  const zeroWidthCount = stripped.totalStripped
  let homoglyphCount = 0
  const normalized = stripped.text.replace(CJK_HOMOGLYPH_RE, (m) => {
    if (SUSPICIOUS_HOMOGLYPH_KEYS.has(m)) homoglyphCount++
    /* v8 ignore next */
    return CJK_HOMOGLYPH_MAP[m as keyof typeof CJK_HOMOGLYPH_MAP] ?? m
  })
  const result: NormalizeTextResult = {
    text: normalized,
    zeroWidthCount,
    homoglyphCount,
    bypassCount: zeroWidthCount + homoglyphCount,
  }
  if (stripped.bidiAndTagCount > 0) {
    result.bidiAndTagCount = stripped.bidiAndTagCount
  }
  return result
}

/**
 * 统一归一入口 (A4): NFKC → 软连字符剥离(U+00AD) → 隐形防绕过剥离 → 同形字还原。
 * 仅用于检测/索引视图; 返回与 normalizeText 同形的计数结构。
 */
export function normalizeSourceText(rawText: string): NormalizeTextResult {
  if (!rawText) return { text: rawText, zeroWidthCount: 0, homoglyphCount: 0, bypassCount: 0 }
  const nfkc = rawText.normalize("NFKC")
  const noSoftHyphen = nfkc.replace(/\u00AD/g, "")
  return normalizeText(noSoftHyphen)
}
