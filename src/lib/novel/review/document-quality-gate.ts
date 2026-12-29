/**
 * document-quality-gate.ts — MOD-14 零 LLM 确定性文档摄取质量门控。
 *
 * 职责：
 *  1. 跨页/分块高频页眉页脚去重（>=90% 页频 + 归一化页码模式）
 *  2. 盗版/采集站点水印与版权套话行清理（前置剥离隐形水印字符）
 *  3. 空页/低密度/疑似扫描页检测（生成可读诊断 + 可选外部 PaddleOCR sidecar 注入契约，默认休眠零打包）
 *
 * 边界：纯确定性零 LLM；零 Python/PyMuPDF 依赖；不直接写正式章节。
 */

import { stripInvisibleBypassChars } from "../de-ai/normalize-source-text"

export interface PaddleOcrSidecarRequest {
  sourcePath?: string
  pageIndices: readonly number[]
  pages: readonly string[]
}

export interface PaddleOcrSidecarResponse {
  pages: readonly string[]
  engine?: string
}

export interface PaddleOcrSidecarHook {
  invokeOcr: (request: PaddleOcrSidecarRequest) => Promise<PaddleOcrSidecarResponse>
}

export interface DocumentQualityGateOptions {
  sourcePath?: string
  pages?: readonly string[]
  /** 触发跨页页眉页脚统计的最小页数（默认 3） */
  minPagesForRecurringBanner?: number
  /** 页眉页脚跨页频次阈值（默认 0.9，即 >=90% 页面出现） */
  recurringThreshold?: number
  /** 单页最低可读字符数，低于此值判为低密度/扫描页（默认 20） */
  minReadableCharsPerPage?: number
  /** 可读页占比低于此值时建议 OCR（默认 0.6） */
  minReadablePageRatio?: number
  extraWatermarkPatterns?: readonly RegExp[]
  /** 外部 PaddleOCR sidecar 契约（默认休眠，仅当显式提供且 runOcrIfRecommended=true 时调用） */
  ocrSidecar?: PaddleOcrSidecarHook
  runOcrIfRecommended?: boolean
}

export interface DocumentQualityGateResult {
  cleanedText: string
  pages: string[]
  pageCount: number
  headerFooterRemovedCount: number
  removedHeaderFooterPatterns: string[]
  watermarkRemovedCount: number
  removedWatermarkLines: string[]
  invisibleCharsStripped: number
  emptyPageIndices: number[]
  lowDensityPageIndices: number[]
  affectedPageIndices: number[]
  ocrRecommended: boolean
  ocrInvoked: boolean
  ocrEngine?: string
  diagnosisMessage: string | null
  warnings: string[]
}

const CHAPTER_HEADING_GUARD_RE =
  /^\s*(?:#{1,6}\s*)?(?:第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*[章节回]|chapter\s*0*\d+)/i

const PAGE_NUMBER_BANNER_RE =
  /^(?:[-—–·\s]*第\s*\d+\s*[页頁](?:\s*[/／]\s*共?\s*\d+\s*[页頁])?[-—–·\s]*|[-—–·\s]*page\s*\d+(?:\s*(?:of|\/)\s*\d+)?[-—–·\s]*|[-—–·]+\s*\d+\s*[-—–·]+|\d+\s*\/\s*\d+)$/i

const PIRACY_WATERMARK_LINE_RE: readonly RegExp[] = [
  /(?:笔趣阁|顶点小说|飘天文学|起点中文网|晋江文学城|纵横中文网|纵横小说|17K小说网|红袖添香|潇湘书院|uu看书|八一中文网|全本小说网|飞卢小说网|小说狂人|卡提诺|新笔趣阁).*(?:www\.|https?:|\.com|\.cn|\.net|\.cc|\.org|记住|收藏|更新|阅读|网址|首发)/i,
  /^(?:【[^】]{1,24}】\s*)?(?:一秒记住|请记住本站域名|天才一秒记住本站地址|手机版阅读网址|手机用户请浏览阅读|欢迎广大书友光临阅读|最新章节请到|本章未完[，,]请点击下一页继续阅读|本站所有小说为转载作品).{0,80}$/i,
  /^(?:本章完[，,]?(?:求收藏|求推荐票|求月票)|本书由.{1,30}整理(?:制作)?|请支持正版阅读|更多精彩小说请访问\s*(?:www\.|https?:)).{0,60}$/i,
  /^(?:Copyright\s*©|All\s+Rights\s+Reserved|未经授权禁止转载|版权所有[，,\s]*侵权必究).{0,100}$/i,
]

function splitDocumentPages(rawText: string, explicitPages?: readonly string[]): { pages: string[]; separator: string } {
  if (explicitPages && explicitPages.length > 0) {
    return { pages: [...explicitPages], separator: "\f" }
  }
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  if (normalized.includes("\f")) {
    return { pages: normalized.split("\f"), separator: "\f" }
  }
  const pageBreakRe = /\n---+\s*page(?:\s+break|\s+\d+)?\s*---+\n/i
  if (pageBreakRe.test(normalized)) {
    return { pages: normalized.split(pageBreakRe), separator: "\n\n" }
  }
  return { pages: [normalized], separator: "\n\n" }
}

function normalizeBannerLine(line: string): string {
  return line
    .trim()
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .toLowerCase()
}

function isWatermarkLine(line: string, hadInvisibleChars: boolean, extraPatterns?: readonly RegExp[]): boolean {
  const trimmed = line.trim()
  if (!trimmed) return hadInvisibleChars
  if (CHAPTER_HEADING_GUARD_RE.test(trimmed)) return false
  for (const re of PIRACY_WATERMARK_LINE_RE) {
    if (re.test(trimmed)) return true
  }
  if (extraPatterns) {
    for (const re of extraPatterns) {
      if (re.test(trimmed)) return true
    }
  }
  // 高密度隐形水印残留且为站点域名/采集提示横幅
  if (hadInvisibleChars && trimmed.length <= 60 && /(?:www\.|https?:|\.com|\.cn|\.net|小说|首发|盗版|抓取)/i.test(trimmed)) {
    return true
  }
  return false
}

function detectRecurringBanners(
  pageLines: readonly string[][],
  minPages: number,
  threshold: number,
): Set<string> {
  const pageCount = pageLines.length
  const patternsToStrip = new Set<string>()
  if (pageCount < minPages) return patternsToStrip

  const docFreq = new Map<string, number>()
  const pageNumFreq = new Map<string, number>()

  for (const lines of pageLines) {
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean)
    if (nonEmpty.length === 0) continue
    // 聚焦页眉（前 2 行）与页脚（后 2 行）及短横幅行
    const candidates = new Set<string>()
    for (const line of [...nonEmpty.slice(0, 2), ...nonEmpty.slice(-2)]) {
      if (line.length <= 100 && !CHAPTER_HEADING_GUARD_RE.test(line)) {
        candidates.add(line)
      }
    }
    const seenNormalized = new Set<string>()
    for (const raw of candidates) {
      const norm = normalizeBannerLine(raw)
      if (!norm || seenNormalized.has(norm)) continue
      seenNormalized.add(norm)
      docFreq.set(norm, (docFreq.get(norm) ?? 0) + 1)
      if (PAGE_NUMBER_BANNER_RE.test(raw)) {
        pageNumFreq.set(norm, (pageNumFreq.get(norm) ?? 0) + 1)
      }
    }
  }

  const requiredPages = Math.ceil(pageCount * threshold)
  for (const [norm, count] of docFreq.entries()) {
    if (count >= requiredPages) {
      patternsToStrip.add(norm)
    }
  }
  for (const [norm, count] of pageNumFreq.entries()) {
    if (count >= 2) {
      patternsToStrip.add(norm)
    }
  }
  return patternsToStrip
}

function analyzePageDensity(
  cleanedPages: readonly string[],
  minReadableCharsPerPage: number,
  minReadablePageRatio: number,
): {
  emptyPageIndices: number[]
  lowDensityPageIndices: number[]
  affectedPageIndices: number[]
  ocrRecommended: boolean
  diagnosisMessage: string | null
} {
  const emptyPageIndices: number[] = []
  const lowDensityPageIndices: number[] = []
  const affectedPageIndices: number[] = []
  let totalAlnumCjk = 0

  for (let i = 0; i < cleanedPages.length; i += 1) {
    const page = cleanedPages[i] ?? ""
    const nonWs = page.replace(/\s+/g, "")
    const alnumCjk = (nonWs.match(/[\p{L}\p{N}]/gu) ?? []).length
    totalAlnumCjk += alnumCjk

    if (nonWs.length === 0) {
      emptyPageIndices.push(i)
      affectedPageIndices.push(i)
    } else if (
      (cleanedPages.length > 1 && alnumCjk < minReadableCharsPerPage) ||
      (cleanedPages.length === 1 && alnumCjk < 8 && nonWs.length < minReadableCharsPerPage)
    ) {
      lowDensityPageIndices.push(i)
      affectedPageIndices.push(i)
    }
  }

  const pageCount = cleanedPages.length
  const readablePages = pageCount - affectedPageIndices.length
  const readableRatio = pageCount > 0 ? readablePages / pageCount : 0
  const ocrRecommended =
    totalAlnumCjk === 0 ||
    (affectedPageIndices.length > 0 &&
      (readableRatio < minReadablePageRatio || (pageCount > 1 && affectedPageIndices.length >= Math.ceil(pageCount * 0.4))))

  const diagnosisMessage = ocrRecommended
    ? `检测到 ${affectedPageIndices.length}/${pageCount} 页为空白或低密度疑似扫描页，建议通过外部 PaddleOCR sidecar 执行文字识别`
    : null

  return {
    emptyPageIndices,
    lowDensityPageIndices,
    affectedPageIndices,
    ocrRecommended,
    diagnosisMessage,
  }
}

/**
 * 零 LLM 确定性文档摄取质量门控（同步纯函数）。
 */
export function runDocumentQualityGate(
  rawText: string,
  options: DocumentQualityGateOptions = {},
): DocumentQualityGateResult {
  const minPages = options.minPagesForRecurringBanner ?? 3
  const recurringThreshold = options.recurringThreshold ?? 0.9
  const minReadableCharsPerPage = options.minReadableCharsPerPage ?? 20
  const minReadablePageRatio = options.minReadablePageRatio ?? 0.6

  const { pages: splitPages, separator } = splitDocumentPages(rawText, options.pages)
  let invisibleCharsStripped = 0
  let watermarkRemovedCount = 0
  const removedWatermarkLines: string[] = []

  const afterWatermarkPages: string[][] = splitPages.map((page) => {
    const lines = page.replace(/\r\n?/g, "\n").split("\n")
    const kept: string[] = []
    for (const rawLine of lines) {
      const stripped = stripInvisibleBypassChars(rawLine)
      invisibleCharsStripped += stripped.totalStripped
      const hadInvisibleTrap = stripped.totalStripped >= 1 && rawLine.trim().length > 0
      if (isWatermarkLine(stripped.text, hadInvisibleTrap, options.extraWatermarkPatterns)) {
        if (stripped.text.trim()) removedWatermarkLines.push(stripped.text.trim())
        watermarkRemovedCount += 1
        continue
      }
      kept.push(stripped.text)
    }
    return kept
  })

  const bannerPatterns = detectRecurringBanners(afterWatermarkPages, minPages, recurringThreshold)
  let headerFooterRemovedCount = 0
  const removedHeaderFooterSet = new Set<string>()

  const cleanedPages = afterWatermarkPages.map((lines) => {
    const kept: string[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed && !CHAPTER_HEADING_GUARD_RE.test(trimmed)) {
        const norm = normalizeBannerLine(trimmed)
        if (bannerPatterns.has(norm)) {
          headerFooterRemovedCount += 1
          removedHeaderFooterSet.add(trimmed)
          continue
        }
      }
      kept.push(line)
    }
    return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim()
  })

  const cleanedText = cleanedPages.filter((p, idx) => p.length > 0 || cleanedPages.length === 1 || idx === 0).join(separator === "\f" ? "\n\n" : separator).trim()
  const density = analyzePageDensity(cleanedPages, minReadableCharsPerPage, minReadablePageRatio)

  const warnings: string[] = []
  if (headerFooterRemovedCount > 0) {
    warnings.push(`已自动清理 ${headerFooterRemovedCount} 行跨页重复页眉/页脚`)
  }
  if (watermarkRemovedCount > 0) {
    warnings.push(`已自动清理 ${watermarkRemovedCount} 行版权/盗版水印横幅`)
  }
  if (density.diagnosisMessage) {
    warnings.push(density.diagnosisMessage)
  }

  return {
    cleanedText,
    pages: cleanedPages,
    pageCount: cleanedPages.length,
    headerFooterRemovedCount,
    removedHeaderFooterPatterns: [...removedHeaderFooterSet],
    watermarkRemovedCount,
    removedWatermarkLines,
    invisibleCharsStripped,
    emptyPageIndices: density.emptyPageIndices,
    lowDensityPageIndices: density.lowDensityPageIndices,
    affectedPageIndices: density.affectedPageIndices,
    ocrRecommended: density.ocrRecommended,
    ocrInvoked: false,
    diagnosisMessage: density.diagnosisMessage,
    warnings,
  }
}

/**
 * 可选外部 PaddleOCR sidecar 异步增强入口（默认休眠，仅当 ocrRecommended && ocrSidecar && runOcrIfRecommended=true 时触发）。
 */
export async function runDocumentQualityGateWithSidecar(
  rawText: string,
  options: DocumentQualityGateOptions = {},
): Promise<DocumentQualityGateResult> {
  const initial = runDocumentQualityGate(rawText, options)
  if (!initial.ocrRecommended || !options.ocrSidecar || options.runOcrIfRecommended !== true) {
    return initial
  }

  const ocrResult = await options.ocrSidecar.invokeOcr({
    sourcePath: options.sourcePath,
    pageIndices: initial.affectedPageIndices,
    pages: initial.pages,
  })
  const mergedPages = [...initial.pages]
  for (let idx = 0; idx < initial.affectedPageIndices.length; idx += 1) {
    const pageIndex = initial.affectedPageIndices[idx]!
    const ocrText = ocrResult.pages[idx] ?? ocrResult.pages[pageIndex]
    if (typeof ocrText === "string" && ocrText.trim().length > 0) {
      mergedPages[pageIndex] = ocrText.trim()
    }
  }
  const rerun = runDocumentQualityGate(mergedPages.join("\f"), {
    ...options,
    pages: mergedPages,
    ocrSidecar: undefined,
    runOcrIfRecommended: false,
  })
  return {
    ...rerun,
    headerFooterRemovedCount: initial.headerFooterRemovedCount + rerun.headerFooterRemovedCount,
    removedHeaderFooterPatterns: [...new Set([...initial.removedHeaderFooterPatterns, ...rerun.removedHeaderFooterPatterns])],
    watermarkRemovedCount: initial.watermarkRemovedCount + rerun.watermarkRemovedCount,
    removedWatermarkLines: [...initial.removedWatermarkLines, ...rerun.removedWatermarkLines],
    invisibleCharsStripped: initial.invisibleCharsStripped + rerun.invisibleCharsStripped,
    ocrInvoked: true,
    ocrEngine: ocrResult.engine ?? "paddleocr-sidecar",
  }
}

// ============================================================================
// Stage 6 零 LLM 元评论泄漏与乱码断层检测（零 @/、零 pangu、Node 24 直引兼容）
// ============================================================================

export interface Stage6MetaLeakResult {
  readonly leaked: boolean
  readonly matchedPatterns: readonly string[]
}

const STAGE6_META_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "## GCR 记录", re: /##\s*GCR\s*记录/iu },
  { label: "### 批判", re: /###\s*批判\s*[①②③④⑤\d]/u },
  { label: "### 修订", re: /###\s*修订\s*[①②③④⑤\d]/u },
  { label: "## 最终文本", re: /##\s*最终文本/u },
  { label: "两轮 GCR 后封顶", re: /两轮\s*GCR\s*后封顶/iu },
  {
    label: "修改说明",
    // 锚定行首/标题/元包装语境，避免角色对白或正常叙事提到“修改说明”被误判为 LLM 元评论泄漏
    re: /^[ \t]*(?:#{1,6}[ \t]*|\*\*|【|\[|（|\()?(?:以下为|附[：:]?[ \t]*|本次)?修改说明(?:如下)?(?:\*\*|】|\]|）|\))?[ \t]*(?:[：:]|$)/mu,
  },
  { label: "以下为润色", re: /以下为润色/u },
  { label: "以下为修改", re: /以下为修改/u },
  { label: "已为您润色", re: /已为您润色/u },
  { label: "作为AI", re: /作为\s*(?:一名)?\s*AI/iu },
  { label: "^[N]", re: /^\s*\[N\]/mu },
]

const STAGE6_META_REQUEST_RE = /请(?:先)?补充|给我.{0,12}(?:五句|五句话)|待补全后再推进|等你补完/u
const STAGE6_META_REFUSAL_RE = /只给任务书|不写正文|本轮只|任务书|错误草稿/u
const DUPLICATE_H1_CHAPTER_HEADING_RE =
  /^#\s+(?:第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*[章节回]|chapter\s*0*\d+)/gimu

/**
 * 零 LLM 检出 Stage 6 润色产物中的 GCR 过程痕、元评论、AI 自白及同章重复一级章头（S0002/S0026）。
 */
export function detectStage6MetaCommentaryLeak(text: string): Stage6MetaLeakResult {
  if (!text || !text.trim()) {
    return { leaked: false, matchedPatterns: [] }
  }
  const normalized = stripInvisibleBypassChars(text).text.replace(/\r\n?/g, "\n")
  const matchedPatterns: string[] = []
  for (const entry of STAGE6_META_PATTERNS) {
    if (entry.re.test(normalized)) {
      matchedPatterns.push(entry.label)
    }
  }
  const compact = normalized.replace(/\s+/g, "")
  if (STAGE6_META_REQUEST_RE.test(compact) && STAGE6_META_REFUSAL_RE.test(compact)) {
    matchedPatterns.push("meta_request_refusal")
  }
  const h1ChapterMatches = normalized.match(DUPLICATE_H1_CHAPTER_HEADING_RE)
  if ((h1ChapterMatches?.length ?? 0) >= 2) {
    matchedPatterns.push("duplicate_h1_chapter_heading")
  }
  return {
    leaked: matchedPatterns.length > 0,
    matchedPatterns,
  }
}

const GARBLED_MOJIBAKE_PAIR_RE =
  /Ã[\u0080-\u00bf©¨¼¶¤§«»°±µ·]|Â[\u0080-\u00ff]|â€[™œ\u009d\u009c\u0098\u0099\u0093\u0094\u00a6]?|æ[\u0080-\u00bf–—‡†‰]|ä[\u0080-\u00bf¸]/u
const GARBLED_SENTINEL_RE = /(?:锟斤拷|烫烫烫|锘挎)/u
const GARBLED_CJK_DOT_SPAN_RE = /(?<!\.)([\u4e00-\u9fff]+)\.(?!\.)([\u4e00-\u9fff]+)/gu
const CJK_GRAMMAR_PARTICLE_CHARS = new Set(
  "的了把被在着过地得和与而但却就都也又再还很更最让给向从到往对将是有不没他她它我你这那一个吗呢吧啊呀哦",
)
// 外文/西幻译名高频音译汉字（用于豁免 克莱恩.莫雷蒂 / 阿兹克.艾格斯 / 亚当.斯密 等译名点号分隔符）
const HIGH_SIGNAL_TRANSLIT_CHARS = new Set(
  "阿埃艾爱安奥巴芭贝彼博布查彻达戴丹当德邓迪蒂丁杜俄恩尔法菲费芬弗福夫盖甘戈格古哈汉翰赫亨荷霍基吉加迦贾杰凯卡凯坎康柯科克肯库拉莱兰朗劳勒雷蕾黎里莉丽利烈琳卢鲁伦罗洛玛麦迈曼梅蒙米密莫姆穆纳娜奈内尼妮诺欧帕潘佩皮普奇乔切琴琼萨塞赛桑瑟森沙莎珊史斯苏索塔泰坦汤特腾提汀廷图托瓦威维韦沃乌西希夏仙肖辛欣休亚雅伊依仪怡因银樱尤约于俞虞宇扎詹哲珍甄卓兹佐黛廉华保波",
)
const ALL_TRANSLIT_CHARS = new Set([
  ...HIGH_SIGNAL_TRANSLIT_CHARS,
  ..."昂本比毕宾步察道登东冬度厄方丰风佛富高根谷固光广贡圭海豪郝弘侯胡虎怀欢黄简建江姜金津京景静九久居理力连列林凌刘柳龙隆路陆美敏明墨南宁平齐契山善尚绍舍申什施石世舒思松素唐陶万卫温文吴武悉香祥晓谢新星修秀徐许宣雪延严岩炎颜燕扬杨洋阳姚耶叶义易意毅音英盈影永游友余羽雨玉郁元原源远月岳悦越云赞泽章昭赵真振郑芝织志智中钟仲周朱珠竹姿紫宗祖",
])

function extractTrailingTranslitRun(text: string): string {
  let start = text.length
  while (start > 0 && text.length - start < 5 && ALL_TRANSLIT_CHARS.has(text[start - 1]!)) {
    start -= 1
  }
  return text.slice(start)
}

function extractLeadingTranslitRun(text: string): string {
  let end = 0
  while (end < text.length && end < 5 && ALL_TRANSLIT_CHARS.has(text[end]!)) {
    end += 1
  }
  return text.slice(0, end)
}

function isLikelyForeignNameDotSeparator(left: string, right: string): boolean {
  if (left.length < 2 || right.length < 2) return false
  const prevChar = left[left.length - 1]!
  const nextChar = right[0]!
  if (CJK_GRAMMAR_PARTICLE_CHARS.has(prevChar) || CJK_GRAMMAR_PARTICLE_CHARS.has(nextChar)) {
    return false
  }
  const leftName = extractTrailingTranslitRun(left)
  const rightName = extractLeadingTranslitRun(right)
  if (leftName.length < 2 || rightName.length < 2) return false
  let leftHigh = 0
  for (const ch of leftName) {
    if (HIGH_SIGNAL_TRANSLIT_CHARS.has(ch)) leftHigh += 1
  }
  let rightHigh = 0
  for (const ch of rightName) {
    if (HIGH_SIGNAL_TRANSLIT_CHARS.has(ch)) rightHigh += 1
  }
  if (leftHigh >= 1 && rightHigh >= 1) return true
  return leftHigh + rightHigh >= 2
}

function hasGarbledCjkDotBreak(text: string): boolean {
  GARBLED_CJK_DOT_SPAN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = GARBLED_CJK_DOT_SPAN_RE.exec(text)) !== null) {
    const left = match[1] ?? ""
    const right = match[2] ?? ""
    if (!isLikelyForeignNameDotSeparator(left, right)) {
      return true
    }
  }
  return false
}

let cachedGateGbkReverseMap: Map<number, [number, number]> | null = null

function getGateGbkReverseMap(): Map<number, [number, number]> {
  if (cachedGateGbkReverseMap) return cachedGateGbkReverseMap
  const rev = new Map<number, [number, number]>()
  try {
    const dec = new TextDecoder("gbk")
    for (let b1 = 0x81; b1 <= 0xfe; b1 += 1) {
      for (let b2 = 0x40; b2 <= 0xfe; b2 += 1) {
        if (b2 === 0x7f) continue
        const s = dec.decode(new Uint8Array([b1, b2]))
        if (s.length === 1) {
          const cp = s.codePointAt(0)
          if (cp !== undefined && !rev.has(cp)) {
            rev.set(cp, [b1, b2])
          }
        }
      }
    }
  } catch (err) {
    // 非 ICU 运行时优雅退化为空表
    console.warn("[DocumentQualityGate] gbk TextDecoder unavailable, falling back to empty map", {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  cachedGateGbkReverseMap = rev
  return rev
}

function isDecodedCjkOrPrintable(decoded: string): boolean {
  if (!decoded) return false
  for (const ch of decoded) {
    const cp = ch.codePointAt(0) ?? 0
    const isCjk = cp >= 0x4e00 && cp <= 0x9fff
    const isCjkPunct = (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff01 && cp <= 0xff5e)
    const isPrintableAscii = cp >= 0x20 && cp <= 0x7e
    if (!isCjk && !isCjkPunct && !isPrintableAscii) return false
  }
  return /[\u4e00-\u9fff]/.test(decoded)
}

function isValidUtf8Bytes(bytes: readonly number[]): boolean {
  let i = 0
  while (i < bytes.length) {
    const b0 = bytes[i]!
    if (b0 <= 0x7f) {
      i += 1
      continue
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= bytes.length) return false
      const b1 = bytes[i + 1]!
      if (b1 < 0x80 || b1 > 0xbf) return false
      i += 2
      continue
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= bytes.length) return false
      const b1 = bytes[i + 1]!
      const b2 = bytes[i + 2]!
      if (b0 === 0xe0) {
        if (b1 < 0xa0 || b1 > 0xbf) return false
      } else if (b0 === 0xed) {
        if (b1 < 0x80 || b1 > 0x9f) return false
      } else if (b1 < 0x80 || b1 > 0xbf) {
        return false
      }
      if (b2 < 0x80 || b2 > 0xbf) return false
      i += 3
      continue
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= bytes.length) return false
      const b1 = bytes[i + 1]!
      const b2 = bytes[i + 2]!
      const b3 = bytes[i + 3]!
      if (b0 === 0xf0) {
        if (b1 < 0x90 || b1 > 0xbf) return false
      } else if (b0 === 0xf4) {
        if (b1 < 0x80 || b1 > 0x8f) return false
      } else if (b1 < 0x80 || b1 > 0xbf) {
        return false
      }
      if (b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) return false
      i += 4
      continue
    }
    return false
  }
  return true
}

function hasUtf8AsGbkMojibake(text: string): boolean {
  const runs = text.match(/[\u4e00-\u9fff\u3400-\u4dbf\ue000-\uf8ff]{3,}/g)
  if (!runs) return false
  const rev = getGateGbkReverseMap()
  if (rev.size === 0) return false
  const utf8Dec = new TextDecoder("utf-8", { fatal: true })
  for (const run of runs) {
    const chars = Array.from(run)
    for (let idx = 0; idx + 2 < chars.length; idx += 1) {
      const firstPair = rev.get(chars[idx]!.codePointAt(0) ?? -1)
      if (!firstPair || firstPair[0] < 0xe4 || firstPair[0] > 0xe9) continue
      const bytes: number[] = []
      for (let end = idx; end < chars.length; end += 1) {
        const pair = rev.get(chars[end]!.codePointAt(0) ?? -1)
        if (!pair) break
        bytes.push(pair[0], pair[1])
        if (bytes.length % 3 === 0 && isValidUtf8Bytes(bytes)) {
          const decoded = utf8Dec.decode(new Uint8Array(bytes))
          if (end - idx + 1 >= 3 && isDecodedCjkOrPrintable(decoded)) return true
        }
      }
    }
  }
  return false
}

/**
 * 纯函数乱码与坏字符检测（零 @/、零 pangu）：
 * 覆盖 U+FFFD 替换符、C0/C1 控制符、PUA 私用区、UTF-8/Latin1/GBK 错码及 S0012 中日文夹杂断句符号故障。
 */
export function detectGarbledTextFault(text: string): boolean {
  if (!text) return false
  if (GARBLED_MOJIBAKE_PAIR_RE.test(text) || GARBLED_SENTINEL_RE.test(text) || hasGarbledCjkDotBreak(text)) {
    return true
  }
  let latinExtendedBurst = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp === 0xfffd) return true
    if (
      (cp >= 0x00 && cp <= 0x08) ||
      cp === 0x0b ||
      cp === 0x0c ||
      (cp >= 0x0e && cp <= 0x1f) ||
      (cp >= 0x7f && cp <= 0x9f)
    ) {
      return true
    }
    if (cp >= 0xe000 && cp <= 0xf8ff) return true
    if (cp >= 0x00c0 && cp <= 0x00ff) {
      latinExtendedBurst += 1
      if (latinExtendedBurst >= 2) return true
    } else {
      latinExtendedBurst = 0
    }
  }
  return hasUtf8AsGbkMojibake(text)
}
