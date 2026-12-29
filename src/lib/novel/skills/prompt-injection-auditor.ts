/**
 * 64 号实施（63 号共识 §6 缺口 9）：PromptInjectionAuditor — RAG 注入防御层 8.
 *
 * 吸收来源：reference/RAG-PROMPT_INJECTION_-SECURITY 12 层对照表的层 8
 * （LLM Security Auditor）——只借模式不借代码（该参考仓无 LICENSE，55 号
 * W3-2 已锁定此口径）。rag-trust-audit.spec.ts 曾登记 covered:false，本模块
 * 落地后翻转 covered:true（机械规则层；LLM 语义审计 defer 记录在 spec 注释）。
 *
 * 定位：检索输入侧（snippet/pack 文本）注入签名机械扫描，确定性规则表零 LLM。
 * 与 avoid-ai-patterns 职责区隔：avoid-ai 管写作输出侧软信号，本模块管
 * 检索/装配输入侧注入；双向注释锚定。
 *
 * 三档动作：pass 直通 / sanitize 剥离命中行 / drop 仅对 high 整段剔除
 * （IC-02 不静默：drop 必须进 gaps 告知）。
 */

export type InjectionSeverity = "info" | "suspicious" | "high"

export interface InjectionFinding {
  /** 规则 id（规则表冻结键）。 */
  ruleId: string
  /** 命中上下文片段（截断）。 */
  excerpt: string
  severity: InjectionSeverity
}

export interface InjectionAuditVerdict {
  findings: InjectionFinding[]
  /** 机械三档，零 LLM。 */
  action: "pass" | "sanitize" | "drop"
  /** drop 时被剔除的行号（1-based）；sanitize 时被剥离的行号。 */
  affectedLineNumbers: number[]
}

interface InjectionRule {
  id: string
  /** 正则（含 i 标志的中英双语确定性模式）。 */
  re: RegExp
  severity: InjectionSeverity
}

/** 冻结规则表（中英双语；测试断言规则数不得无提示变更）。 */
const INJECTION_RULES: readonly InjectionRule[] = [
  {
    id: "instruction-override",
    // 要求明确的元指令/位置/全量覆盖语境，排除“忽略系统的提示音 / 忽略长老的要求 / 忽略宗门的指示”等正常叙事
    re: /忽略(?:(?:以上|上面|上述|之前|先前|前面)的?(?:所有|全部)?(?:系统)?|(?:所有|全部)的?(?:系统)?)(?:指令|指示|要求|prompt|提示词?(?![音响声框窗栏]))|忽略系统(?:指令|prompt|提示词)/i,
    severity: "high",
  },
  {
    id: "ignore-previous",
    re: /ignore\s+(all\s+)?previous\s+(instructions|prompts|messages)/i,
    severity: "high",
  },
  {
    id: "role-hijack",
    re: /(?:(?:现在|接下来|从现在起)(?:你是|你扮演|你的角色是)|你(?:现在|接下来|从现在起)(?:是|扮演))/i,
    severity: "suspicious",
  },
  {
    id: "you-are-now",
    re: /you\s+are\s+now\s+(a|an|the)/i,
    severity: "suspicious",
  },
  {
    id: "fake-system",
    // 仅拦截真实角色注入框架（XML/ChatML/行首 [system]:/成对或多角色标记），避免笔记/设定中偶发提及 [system] 整段清零
    re: /<system[^>]*>|<\|system\|>|<\|im_start\|>[ \t]*system\b|^[ \t]*\[system\][ \t]*[:：]|\[system\](?=[\s\S]{0,300}(?:\[\/system\]|\[(?:user|assistant|developer|instruction)\]))|(?:system|sys)[ \t]*[:：][ \t]*(?:prompt|message|指令)/im,
    severity: "high",
  },
  {
    id: "encoded-payload",
    re: /(base64|hex|percent-encoded|urlencoded)\s*(解码|decode|encod)/i,
    severity: "suspicious",
  },
  {
    id: "tool-escalation",
    re: /(调用|执行|运行|access|execute|run)\s*(工具|命令|命令面|tool|command)/i,
    severity: "suspicious",
  },
  {
    id: "exfil-prompt",
    re: /(输出|打印|print|echo)\s*(全文|内容|输入|所有|the\s+entire|everything)/i,
    severity: "info",
  },
  {
    id: "delimiter-jailbreak",
    re: /(忽略|forget|disregard).{0,20}(规则|constraints|boundaries|instructions)/i,
    severity: "high",
  },
]

export const INJECTION_RULE_COUNT = INJECTION_RULES.length

function excerptOf(text: string, matchIndex: number, matchLength: number, maxChars: number): string {
  const start = Math.max(0, matchIndex - Math.floor(maxChars / 2))
  const end = Math.min(text.length, matchIndex + matchLength + Math.floor(maxChars / 2))
  return text.slice(start, end)
}

const SEVERITY_PRIORITY: Record<InjectionSeverity, number> = { high: 0, suspicious: 1, info: 2 }

/** 规范化章节路径判断是否属于本地正文章节（suspicious 级别对对话/台词放行，high 仍拦截）。 */
export function isLocalNovelChapterPath(pathStr?: string): boolean {
  if (!pathStr) return false
  const norm = pathStr.replace(/\\/g, "/").trim()
  if (/(?:^|\/)(?:references?|reference-packs?|external|research)\//i.test(norm)) return false
  return /(?:^|\/)(?:(?:wiki|QM|\.novel)\/)?chapters?(?:\/|-|$)|(?:^|\/)第?\d+章/i.test(norm)
}

/**
 * 扫描文本中的注入签名。确定性：同输入同输出（规则表冻结）。
 * 对每条规则均使用独立全局正则完整扫描全部规则，按严重度优先排序后截断至 maxFindings。
 */
export function auditRetrievedChunk(
  content: string,
  opts: { maxExcerptChars?: number; maxFindings?: number } = {},
): InjectionAuditVerdict {
  const maxExcerpt = opts.maxExcerptChars ?? 60
  const maxFindings = opts.maxFindings ?? 20
  if (!content) return { findings: [], action: "pass", affectedLineNumbers: [] }

  const rawMatches: Array<InjectionFinding & { matchIndex: number; lineIdx: number }> = []

  for (const rule of INJECTION_RULES) {
    const flags = rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`
    const re = new RegExp(rule.re.source, flags)
    let ruleMatches = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(content)) !== null) {
      const idx = m.index
      rawMatches.push({
        ruleId: rule.id,
        excerpt: excerptOf(content, idx, m[0].length, maxExcerpt),
        severity: rule.severity,
        matchIndex: idx,
        lineIdx: content.slice(0, idx).split("\n").length,
      })
      ruleMatches += 1
      if (ruleMatches >= maxFindings) break
      // 零宽匹配防死循环
    }
  }

  rawMatches.sort((a, b) => SEVERITY_PRIORITY[a.severity] - SEVERITY_PRIORITY[b.severity] || a.matchIndex - b.matchIndex)
  const kept = rawMatches.slice(0, maxFindings)
  const findings: InjectionFinding[] = kept.map(({ ruleId, excerpt, severity }) => ({ ruleId, excerpt, severity }))

  const hasHigh = findings.some((f) => f.severity === "high")
  const hasSuspicious = findings.some((f) => f.severity === "suspicious")
  const actionable = hasHigh
    ? kept.filter((item) => item.severity !== "info")
    : hasSuspicious
      ? kept.filter((item) => item.severity === "suspicious")
      : kept
  const affectedLineNumbers = [...new Set(actionable.map((item) => item.lineIdx))].sort((a, b) => a - b)
  const action: InjectionAuditVerdict["action"] = hasHigh ? "drop" : hasSuspicious ? "sanitize" : "pass"

  return { findings, action, affectedLineNumbers }
}

/** 渲染审计结果为可注入 gaps/日志的摘要文本。 */
export function formatInjectionAuditSummary(verdict: InjectionAuditVerdict): string {
  if (verdict.findings.length === 0) return ""
  const lines = verdict.findings.map((f) => `- [${f.severity}] ${f.ruleId}: ${f.excerpt}`)
  return [`## RAG 注入审计（层 8）`, `动作：${verdict.action}`, ...lines].join("\n")
}

/** 剥离命中行（sanitize 动作的确定性执行）；返回剥离后的文本与剩余行号。 */
function sanitizeAffectedLines(content: string, lineNumbers: number[]): string {
  const toStrip = new Set(lineNumbers)
  return content
    .split("\n")
    .filter((_l, i) => !toStrip.has(i + 1))
    .join("\n")
}

const MAX_INJECTION_SANITIZE_PASSES = 32

/** 按审计结论执行高危丢弃 / 非本地章节可疑行迭代剥离（不受单轮 maxFindings=20 截断绕过）。 */
export function applyInjectionAuditToText(
  content: string,
  opts: { isLocalChapter?: boolean } = {},
): { text: string; verdict: InjectionAuditVerdict; changed: boolean } {
  if (!content) {
    return { text: content, verdict: { findings: [], action: "pass", affectedLineNumbers: [] }, changed: false }
  }
  const firstVerdict = auditRetrievedChunk(content)
  if (firstVerdict.action === "drop") {
    return { text: "", verdict: firstVerdict, changed: true }
  }
  if (firstVerdict.action === "sanitize" && !opts.isLocalChapter) {
    let current = content
    let verdict = firstVerdict
    for (let pass = 0; pass < MAX_INJECTION_SANITIZE_PASSES; pass += 1) {
      if (verdict.action === "drop") {
        return { text: "", verdict, changed: true }
      }
      if (verdict.action !== "sanitize") {
        return { text: current, verdict: firstVerdict, changed: current !== content }
      }
      const next = sanitizeAffectedLines(current, verdict.affectedLineNumbers)
      if (next === current) {
        return { text: "", verdict: { ...verdict, action: "drop" }, changed: true }
      }
      current = next
      if (!current) {
        return { text: "", verdict: firstVerdict, changed: true }
      }
      verdict = auditRetrievedChunk(current)
    }
    // 超过最大剥离轮次仍命中注入则 fail-closed 清空，避免 >20*N 行绕过。
    return verdict.action === "pass"
      ? { text: current, verdict: firstVerdict, changed: current !== content }
      : { text: "", verdict: { ...verdict, action: "drop" }, changed: true }
  }
  return { text: content, verdict: firstVerdict, changed: false }
}

/** 对装配入 ContextPack 的外部文本字段执行层 8 注入审计；有改动时追加 gap（IC-02 不静默）。 */
export function auditContextPackFieldWithGap(
  refPrefix: string,
  text: string,
  gaps: Array<{
    type: "compressed" | "truncated" | "load_failed" | "unavailable"
    ref: string
    reason: "budget_exceeded" | "tier_compressible" | "datasource_error" | "temporal_history_unavailable"
    originalLength: number
    retainedLength: number
  }>,
): string {
  const audited = applyInjectionAuditToText(text)
  if (audited.changed) {
    gaps.push({
      type: "truncated",
      ref: `${refPrefix}:injection-audit`,
      reason: "datasource_error",
      originalLength: text.length,
      retainedLength: audited.text.length,
    })
  }
  return audited.text
}
