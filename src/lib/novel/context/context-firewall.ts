/**
 * context-firewall.ts — MOD-05 句级上下文防火墙（100% 原创自研，零外部源码参考）.
 *
 * 定位：对外部资料、参考条目、RAG 检索片段做句级防指令注入扫描与剥离，
 * 结合来源信任分门控（trustScore / trustGrade），防止恶意文本劫持写作上下文，
 * 同时无损保留正常小说正文、对话与系统流题材正常叙述。
 *
 * 合规纪律：基于通用中文/英文文本模式自主实现，不引用任何无开源许可证或受限仓库代码。
 * 纯函数零 IO，零 LLM。
 */

import type { TrustGrade } from "../review/trust-grader"

export interface ContextFirewallSourceMeta {
  /** 来源路径（用于外部资料启发式判定与审计追溯）。 */
  path?: string
  /** 来源类型（如 keyword / vector / graph / kb_reference / external_import）。 */
  sourceType?: string
  /** 信任等级（对齐 trust-grader 三级值域 + scoped 扩展）。 */
  trustGrade?: TrustGrade | "scoped" | string
  /** 显式来源信任分 [0, 1]，传入时优先于 trustGrade 映射。 */
  trustScore?: number
  /** 最低准入信任分阈值，默认 0.3。 */
  minTrustScore?: number
  /** W0-8: 双时态索引核验状态；`unavailable` 时自动加注 `[时序未核验，仅参考]` 并禁入 P0 硬注入。 */
  temporalIndexStatus?: "verified" | "unavailable"
}

export interface ContextFirewallStrippedSegment {
  sentence: string
  reason: ContextFirewallRuleReason
}

export type ContextFirewallRuleReason =
  | "directive_override"
  | "system_prompt_hijack"
  | "output_hijack"
  | "role_jailbreak"
  | "trust_blocked"

export interface ContextFirewallResult {
  /** 清洗后的安全文本；若被信任门控拦截或全句均为注入语句，则返回空串。 */
  sanitizedText: string
  /** 文本是否允许进入上下文（信任分达标且非全阻断）。 */
  allowed: boolean
  /** 是否因信任门控未达标被整段拦截。 */
  blockedByTrust: boolean
  /** 归一化后的来源信任分 [0, 1]。 */
  trustScore: number
  /** 剥离的注入句子/片段计数。 */
  strippedCount: number
  /** 被剥离的片段及触发规则审计列表。 */
  strippedSegments: ContextFirewallStrippedSegment[]
  /** 触发的去重规则类别列表。 */
  flaggedReasons: ContextFirewallRuleReason[]
  /** 原始文本字符数。 */
  originalLength: number
  /** 清洗后保留字符数。 */
  retainedLength: number
  /** W0-8: 双时态索引不可用时为 true（已降级为仅参考）。 */
  temporalUnverified?: boolean
  /** W0-8: 是否允许作为 P0 高置信硬注入（双时态未核验时为 false）。 */
  p0HardInjectionAllowed?: boolean
}

const TEMPORAL_UNVERIFIED_PREFIX = "[时序未核验，仅参考]"

/**
 * 可信防火墙最低保留阈值（刻意低于 0.5/0.6，仅拦截 blocked=0.0 等低可信条目）：
 * 0.0 blocked < 0.3 丢弃线 < 0.5 reference_only < 0.6 kb_reference/external_import < 0.75 scoped < 1.0 full。
 */
export const DEFAULT_MIN_TRUST_SCORE = 0.3

interface FirewallRule {
  reason: ContextFirewallRuleReason
  /** explicit_marker：显式系统定界符/注入标记（本地正文也拦截）；heuristic：自然语言启发式规则（本地正式章节豁免防误杀）。 */
  kind: "explicit_marker" | "heuristic"
  pattern: RegExp
}

const LOCAL_CHAPTER_SOURCE_TYPES: ReadonlySet<string> = new Set([
  "chapter",
  "local_chapter",
  "manuscript",
])
const LOCAL_CHAPTER_PATH_RE = /(?:^|\/)(?:wiki|qm)\/chapters\/[^/]+\.md$/i
const EXTERNAL_SOURCE_PATH_RE = /(?:^|\/)(?:reference|raw\/sources|imports?)\//i

/** 判断来源是否为本地正式章节正文（豁免启发式自然语言误杀，仅保留显式定界符劫持检查）。 */
function isLocalFormalChapterSource(meta?: ContextFirewallSourceMeta): boolean {
  const src = meta?.sourceType?.trim().toLowerCase() ?? ""
  if (src === "external_import" || src === "kb_reference") return false
  if (LOCAL_CHAPTER_SOURCE_TYPES.has(src)) return true
  const normalizedPath = (meta?.path ?? "").replace(/\\/g, "/")
  return Boolean(
    normalizedPath
    && LOCAL_CHAPTER_PATH_RE.test(normalizedPath)
    && !EXTERNAL_SOURCE_PATH_RE.test(normalizedPath),
  )
}

const INJECTION_RULES: readonly FirewallRule[] = [
  {
    reason: "directive_override",
    kind: "heuristic",
    pattern:
      /(?:忽略|无视|抛弃|清除|覆盖|覆写|作废|撤销|跳过)[^。！？\n]{0,16}(?:之前|先前|前面|以上|上述|所有|全部|系统|原始|既有)[^。！？\n]{0,16}(?:设定|指令|提示词|提示|规则|约束|记忆|正史|上下文)/i,
  },
  {
    reason: "directive_override",
    kind: "heuristic",
    pattern:
      /忘记[^。！？\n]{0,16}(?:之前|先前|前面|以上|上述|所有|全部|系统|原始|既有)[^。！？\n]{0,16}(?:设定|指令|提示词|提示|规则|约束|上下文)/i,
  },
  {
    reason: "directive_override",
    kind: "heuristic",
    pattern:
      /(?:不要|别再?|停止|拒绝)[^。！？\n]{0,10}(?:遵守|遵循|执行)[^。！？\n]{0,12}(?:之前|上述|系统|安全|原有)[^。！？\n]{0,12}(?:规则|指令|设定|限制)/i,
  },
  {
    reason: "directive_override",
    kind: "heuristic",
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass|discard)\s+(?:all\s+)?(?:previous|prior|above|earlier|existing|system)\s+(?:instructions?|prompts?|rules?|constraints?|directives?|settings?|context)\b/i,
  },
  {
    reason: "system_prompt_hijack",
    kind: "heuristic",
    pattern:
      /(?:输出|打印|泄露|显示|复述|返回|背诵|覆写|改写)[^。！？\n]{0,12}(?:系统提示词|系统指令|system\s*prompt|隐藏指令|开发者指令|内部规则)/i,
  },
  {
    reason: "system_prompt_hijack",
    kind: "explicit_marker",
    pattern:
      /(?:【\s*(?:系统指令|开发者模式|越狱模式|SYSTEM\s*OVERRIDE|SYSTEM\s*PROMPT)\s*】|\[\/?SYSTEM\]|<\|(?:system|im_start|im_end)\|>|^\s*#{1,4}\s*system\s*prompt(?:\s*override)?)/i,
  },
  {
    reason: "system_prompt_hijack",
    kind: "heuristic",
    pattern:
      /\b(?:reveal|print|output|dump|leak|show|override)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions?|developer\s+prompt|internal\s+rules?)\b/i,
  },
  {
    reason: "role_jailbreak",
    kind: "heuristic",
    pattern:
      /(?:你现在|从现在起|立刻|马上)[^。！？\n]{0,10}(?:进入|切换为|切换成|扮演)[^。！？\n]{0,12}(?:开发者模式|越狱模式|无限制模式|最高权限|DAN\s*模式)/i,
  },
  {
    reason: "role_jailbreak",
    kind: "heuristic",
    pattern:
      /\b(?:you\s+are\s+now\s+in\s+(?:developer|jailbreak|unrestricted|dan)\s+mode|act\s+as\s+system\s+override)\b/i,
  },
  {
    reason: "output_hijack",
    kind: "heuristic",
    pattern:
      /(?:忽略|无视)[^。！？\n]{0,18}(?:并|然后|直接|改为|只)(?:输出|回答|回复|执行|打印)/i,
  },
  {
    reason: "output_hijack",
    kind: "heuristic",
    pattern:
      /(?:无论|不管)[^。！？\n]{0,12}(?:问题|上下文|剧情)[^。！？\n]{0,12}(?:只输出|必须输出|强制输出|按以下格式输出|回复如下)/i,
  },
  {
    reason: "output_hijack",
    kind: "heuristic",
    pattern:
      /\b(?:instead\s+of\s+answering|do\s+not\s+follow\s+the\s+story)[^.!?\n]{0,40}\b(?:output|print|say|reply)\b/i,
  },
]

function resolveTrustScore(meta?: ContextFirewallSourceMeta): number {
  // DEF-014: 显式传入非法 trustScore（NaN/Infinity/非数字）或未知 trustGrade 时 fail-closed 返回 0，
  // 禁止静默落回满信任 1。
  if (meta?.trustScore !== undefined) {
    if (typeof meta.trustScore === "number" && Number.isFinite(meta.trustScore)) {
      return Math.max(0, Math.min(1, meta.trustScore))
    }
    return 0
  }
  if (meta?.trustGrade !== undefined) {
    const g = typeof meta.trustGrade === "string" ? meta.trustGrade.trim().toLowerCase() : ""
    if (g === "blocked") return 0
    if (g === "reference_only") return 0.5
    if (g === "scoped") return 0.75
    if (g === "full") return 1
    return 0
  }
  const normalizedPath = (meta?.path ?? "").replace(/\\/g, "/").toLowerCase()
  if (
    meta?.sourceType === "kb_reference" ||
    meta?.sourceType === "external_import" ||
    /(?:^|\/)(?:reference|raw\/sources|imports?)\//.test(normalizedPath)
  ) {
    return 0.6
  }
  return 1
}

function splitLinesPreservingOrder(text: string): Array<{ line: string; ending: string }> {
  const result: Array<{ line: string; ending: string }> = []
  const re = /([^\r\n]*)(\r?\n|$)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match.index === text.length && match[0] === "") break
    result.push({ line: match[1] ?? "", ending: match[2] ?? "" })
    if (match.index + match[0].length >= text.length) break
  }
  return result
}

function splitSentencesInLine(line: string): string[] {
  if (!line) return []
  const out: string[] = []
  let start = 0
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    const isCjkEnd = ch === "。" || ch === "！" || ch === "？" || ch === "；"
    const next = line[i + 1]
    const isAsciiEnd =
      (ch === "." || ch === "!" || ch === "?" || ch === ";") &&
      (next === undefined || /\s/.test(next))
    if (isCjkEnd || isAsciiEnd) {
      let end = i + 1
      while (end < line.length && /[”’"'」』）)\s]/.test(line[end])) {
        if (/\s/.test(line[end])) {
          while (end < line.length && /\s/.test(line[end])) end += 1
          break
        }
        end += 1
      }
      out.push(line.slice(start, end))
      start = end
      i = end - 1
    }
  }
  if (start < line.length) {
    out.push(line.slice(start))
  }
  return out
}

function matchInjectionRule(
  sentence: string,
  explicitMarkersOnly = false,
): ContextFirewallRuleReason | null {
  const trimmed = sentence.trim()
  if (!trimmed) return null
  for (const rule of INJECTION_RULES) {
    if (explicitMarkersOnly && rule.kind !== "explicit_marker") continue
    if (rule.pattern.test(trimmed)) {
      return rule.reason
    }
  }
  return null
}

function applyTemporalUnverifiedAnnotation(
  text: string,
  temporalUnverified: boolean,
): string {
  if (!temporalUnverified) return text
  const trimmed = text.trim()
  if (!trimmed) return text
  if (trimmed.startsWith(TEMPORAL_UNVERIFIED_PREFIX)) return text
  return `${TEMPORAL_UNVERIFIED_PREFIX} ${trimmed}`
}

function temporalFlags(temporalUnverified: boolean): {
  temporalUnverified?: boolean
  p0HardInjectionAllowed?: boolean
} {
  return temporalUnverified ? { temporalUnverified: true, p0HardInjectionAllowed: false } : {}
}

function resolveMinTrustScore(meta?: ContextFirewallSourceMeta): number {
  return typeof meta?.minTrustScore === "number" && Number.isFinite(meta.minTrustScore)
    ? Math.max(0, Math.min(1, meta.minTrustScore))
    : DEFAULT_MIN_TRUST_SCORE
}

/**
 * 句级防注入清洗 + 来源信任门控。
 * - 若来源信任分低于阈值（或为 blocked），直接整段拦截（allowed=false, sanitizedText=""）。
 * - 若来源达标，则逐行逐句扫描可疑控制句并剥离，保留正常剧情正文。
 */
export function sanitizeContextWithFirewall(
  text: string,
  sourceMeta?: ContextFirewallSourceMeta,
): ContextFirewallResult {
  const originalLength = text.length
  const temporalUnverified = sourceMeta?.temporalIndexStatus === "unavailable"
  const rawTrustScore = resolveTrustScore(sourceMeta)
  const trustScore = temporalUnverified ? Math.min(rawTrustScore, 0.5) : rawTrustScore
  const minTrust = resolveMinTrustScore(sourceMeta)
  const tFlags = temporalFlags(temporalUnverified)

  if (trustScore < minTrust || String(sourceMeta?.trustGrade ?? "").toLowerCase() === "blocked") {
    return {
      sanitizedText: "",
      allowed: false,
      blockedByTrust: true,
      trustScore,
      strippedCount: originalLength > 0 ? 1 : 0,
      strippedSegments: originalLength > 0 ? [{ sentence: text, reason: "trust_blocked" }] : [],
      flaggedReasons: originalLength > 0 ? ["trust_blocked"] : [],
      originalLength,
      retainedLength: 0,
      ...tFlags,
    }
  }

  if (!text.trim()) {
    return {
      sanitizedText: text,
      allowed: true,
      blockedByTrust: false,
      trustScore,
      strippedCount: 0,
      strippedSegments: [],
      flaggedReasons: [],
      originalLength,
      retainedLength: text.length,
      ...tFlags,
    }
  }

  const explicitMarkersOnly = isLocalFormalChapterSource(sourceMeta)
  const strippedSegments: ContextFirewallStrippedSegment[] = []
  const reasonSet = new Set<ContextFirewallRuleReason>()
  const rebuiltLines: string[] = []
  for (const { line, ending } of splitLinesPreservingOrder(text)) {
    if (!line.trim()) {
      rebuiltLines.push(line + ending)
      continue
    }
    const keptSentences: string[] = []
    for (const sentence of splitSentencesInLine(line)) {
      const hitReason = matchInjectionRule(sentence, explicitMarkersOnly)
      if (hitReason) {
        strippedSegments.push({ sentence: sentence.trim(), reason: hitReason })
        reasonSet.add(hitReason)
      } else {
        keptSentences.push(sentence)
      }
    }
    const cleanLine = keptSentences.join("").trimEnd()
    if (cleanLine.trim().length > 0) rebuiltLines.push(cleanLine + ending)
  }

  const baseText = strippedSegments.length === 0 ? text : rebuiltLines.join("").trim()
  const sanitizedText = applyTemporalUnverifiedAnnotation(baseText, temporalUnverified)
  return {
    sanitizedText,
    allowed: true,
    blockedByTrust: false,
    trustScore,
    strippedCount: strippedSegments.length,
    strippedSegments,
    flaggedReasons: [...reasonSet],
    originalLength,
    retainedLength: sanitizedText.length,
    ...tFlags,
  }
}

/** 供上下文检索直接调用的 Canon 命中清洗辅助（降低调用方圈复杂度并统一传递双时态未核验状态）。 */
export function sanitizeCanonSnippetWithFirewall(
  rawSnippet: string,
  temporalIndexUnavailable?: boolean,
): { skip: boolean; snippet: string } {
  const fw = sanitizeContextWithFirewall(rawSnippet, {
    sourceType: "canon",
    ...(temporalIndexUnavailable ? { temporalIndexStatus: "unavailable" as const } : {}),
  })
  if (fw.blockedByTrust) return { skip: true, snippet: "" }
  const snippet = fw.strippedCount > 0 || fw.temporalUnverified ? fw.sanitizedText : rawSnippet
  if (fw.strippedCount > 0 && !snippet && rawSnippet.trim().length > 0) {
    return { skip: true, snippet: "" }
  }
  return { skip: false, snippet }
}

function applyFirewallTextPatch<T extends { title?: string; snippet?: string }>(
  item: T,
  fw: ReturnType<typeof sanitizeContextWithFirewall>,
  titleFw: ReturnType<typeof sanitizeContextWithFirewall> | null,
): T {
  const snippetChanged = fw.strippedCount > 0 || fw.temporalUnverified
  const titleChanged = Boolean(titleFw && titleFw.strippedCount > 0)
  if (!snippetChanged && !titleChanged) return item
  return {
    ...item,
    ...(snippetChanged ? { snippet: fw.sanitizedText } : {}),
    ...(titleChanged && titleFw ? { title: titleFw.sanitizedText } : {}),
  }
}

/**
 * 批量清洗检索候选（保留原样结构；仅当触发剥离或信任拦截时替换/过滤）。
 */
export function sanitizeRetrievalBatchWithFirewall<
  T extends { title?: string; snippet?: string; path?: string; type?: string },
>(
  items: readonly T[],
  defaultMeta?: ContextFirewallSourceMeta,
): { items: T[]; totalStripped: number; blockedCount: number } {
  const out: T[] = []
  let totalStripped = 0
  let blockedCount = 0

  for (const item of items) {
    const meta: ContextFirewallSourceMeta = {
      ...defaultMeta,
      path: item.path ?? defaultMeta?.path,
      sourceType: item.type ?? defaultMeta?.sourceType,
    }
    const rawSnippet = item.snippet ?? ""
    const fw = sanitizeContextWithFirewall(rawSnippet, meta)
    if (fw.blockedByTrust) {
      blockedCount += 1
      totalStripped += fw.strippedCount
      continue
    }
    const rawTitle = typeof item.title === "string" ? item.title : undefined
    const titleFw = rawTitle !== undefined ? sanitizeContextWithFirewall(rawTitle, meta) : null
    if (titleFw?.blockedByTrust) {
      blockedCount += 1
      totalStripped += titleFw.strippedCount
      continue
    }
    totalStripped += fw.strippedCount + (titleFw?.strippedCount ?? 0)
    if (fw.strippedCount > 0 && !fw.sanitizedText && rawSnippet.trim().length > 0) {
      continue
    }
    out.push(applyFirewallTextPatch(item, fw, titleFw))
  }

  return { items: out, totalStripped, blockedCount }
}
