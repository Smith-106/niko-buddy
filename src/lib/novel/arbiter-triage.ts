/**
 * arbiter-triage.ts — MOD-09 Arbiter 干预分诊器、零 LLM 历史压缩与高精度 CJK Token 估算。
 *
 * 借鉴 `ainovel-cli` 与 `opennovel`：
 *   1. `estimateCjkTokens`：区分汉字、全角标点、ASCII 与空白的高精度 CJK token 估算；
 *   2. `compactStoreSummaryZeroLlm`：零 LLM 历史摘要压缩（保留最新高保真项 + 早期状态变迁浓缩）；
 *   3. `triageInterventionScope`：区分局部措辞/细节瑕疵走 `hot_fix`（段落级局部热修）
 *      vs 结构性崩坏走 `revise`（整章重构），防止局部小瑕误触全章重写。
 *
 * 纪律：纯函数、零 LLM、零 IO。
 */

export type ArbiterInterventionScope = "none" | "hot_fix" | "revise"

export interface InterventionIssueLike {
  severity?: string
  type?: string
  message?: string
  evidence?: string
  suggestion?: string
}

export interface InterventionTriageInput {
  issues?: readonly InterventionIssueLike[]
  userRequest?: string
  totalParagraphs?: number
  affectedParagraphIndices?: readonly number[]
}

export interface InterventionTriageResult {
  scope: ArbiterInterventionScope
  reason: string
  hotFixTargets: string[]
  structuralSignals: string[]
  directive: string
}

export interface CjkTokenBreakdown {
  cjkIdeographs: number
  cjkPunctuation: number
  asciiChars: number
  whitespaceChars: number
  estimatedTokens: number
}

export interface CompactableStoreEntry {
  chapter?: number
  chapterNumber?: number
  happened?: string
  summary?: string
  stateChanges?: ReadonlyArray<string | { kind?: string; entity?: string; change?: string }>
  keyReveals?: readonly string[]
  endingHook?: string
}

export interface CompactStoreSummaryOptions {
  maxTokens?: number
  preserveLatestCount?: number
  maxEntries?: number
}

export interface CompactStoreSummaryResult {
  compactedText: string
  originalTokens: number
  compactedTokens: number
  droppedCount: number
  preservedChapters: number[]
  zeroLlm: true
}

const STRUCTURAL_TYPES = new Set([
  "consistency",
  "continuity",
  "timeline",
  "foreshadowing",
  "setting",
  "consistency_mechanical",
  "contract",
  "state_delta_light_check",
  "timeline_consistency",
  "character_consistency",
  "setting_consistency",
  "foreshadowing_integrity",
  "plot_continuity",
  "causal_chain",
  "knowledge_boundary",
  "memory_consistency",
  "location_consistency",
  "ability_consistency",
  "subplot_resolution",
  "arc_structural",
  "canon_alignment",
  "secret_guarding",
  "emotional_arc_consistency",
  "truncation",
  "incomplete",
])

const STRUCTURAL_TEXT_RE =
  /整章重写|整章重构|结构性崩坏|剧情断裂|时间线断裂|人设崩坏|逻辑崩坏|因果断裂|情节推翻|凭空|被截断|大幅大改|rewrite\s+whole|restructure/i

const HOT_FIX_TEXT_RE =
  /局部|热修|hot_fix|hotfix|这一段|该段|这句|第\s*\d+\s*段|措辞|用词|错别字|标点|微调|细节瑕疵|顺一下|润色|去AI味|小瑕疵|替换/i

/**
 * 高精度 CJK token 估算：
 * - 汉字（CJK 统一表意文字）：约 1.5 字/token（≈0.67 token/字）
 * - 全角/中文标点：约 2 符号/token
 * - ASCII 字母数字/符号：约 4 字符/token
 * - 连续空白折叠后按 8 字符/token 计
 */
export function estimateCjkTokensBreakdown(text: string): CjkTokenBreakdown {
  if (!text) {
    return {
      cjkIdeographs: 0,
      cjkPunctuation: 0,
      asciiChars: 0,
      whitespaceChars: 0,
      estimatedTokens: 0,
    }
  }
  const cjkIdeographs = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) ?? []).length
  const cjkPunctuation = (text.match(/[\u3000-\u303f\uff00-\uffef]/g) ?? []).length
  const whitespaceChars = (text.match(/\s/g) ?? []).length
  const asciiChars = Math.max(0, text.length - cjkIdeographs - cjkPunctuation - whitespaceChars)
  const raw = cjkIdeographs / 1.5 + cjkPunctuation / 2 + asciiChars / 4 + whitespaceChars / 8
  return {
    cjkIdeographs,
    cjkPunctuation,
    asciiChars,
    whitespaceChars,
    estimatedTokens: Math.max(1, Math.ceil(raw)),
  }
}

/** 返回高精度 CJK token 估算整数（空串返回 0）。 */
export function estimateCjkTokens(text: string): number {
  return estimateCjkTokensBreakdown(text).estimatedTokens
}

function formatEntryOneLine(entry: CompactableStoreEntry, highFidelity: boolean): string {
  const ch = entry.chapterNumber ?? entry.chapter ?? 0
  const body = (entry.happened ?? entry.summary ?? "").trim().replace(/\s+/g, " ")
  const deltas = (entry.stateChanges ?? [])
    .map((sc) => (typeof sc === "string" ? sc : `${sc.entity ?? ""}:${sc.change ?? ""}`).trim())
    .filter(Boolean)
  const reveals = (entry.keyReveals ?? []).map((r) => r.trim()).filter(Boolean)
  if (highFidelity) {
    const parts = [`[第${ch}章] ${body}`]
    if (deltas.length > 0) parts.push(`变更(${deltas.slice(0, 4).join("；")})`)
    if (reveals.length > 0) parts.push(`揭示(${reveals.slice(0, 3).join("；")})`)
    if (entry.endingHook?.trim()) parts.push(`钩子(${entry.endingHook.trim()})`)
    return parts.join(" | ")
  }
  const shortBody = body.length > 60 ? `${body.slice(0, 60)}...` : body
  const deltaTail = deltas.length > 0 ? ` | 变更(${deltas.slice(0, 2).join("；")})` : ""
  return `[第${ch}章] ${shortBody}${deltaTail}`
}

/**
 * 零 LLM 历史摘要压缩（ainovel StoreSummaryCompact 模式）：
 * 将 store 历史条目/文本按最新高保真、早期浓缩、超预算逐条裁剪的确定性策略压缩。
 */
export function compactStoreSummaryZeroLlm(
  entries: readonly CompactableStoreEntry[] | string,
  options?: CompactStoreSummaryOptions,
): CompactStoreSummaryResult {
  const maxTokens = Math.max(40, options?.maxTokens ?? 1200)
  const preserveLatestCount = Math.max(1, options?.preserveLatestCount ?? 2)

  if (typeof entries === "string") {
    const lines = entries
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    const originalTokens = estimateCjkTokens(entries)
    if (lines.length === 0 || originalTokens <= maxTokens) {
      return {
        compactedText: lines.join("\n"),
        originalTokens,
        compactedTokens: estimateCjkTokens(lines.join("\n")),
        droppedCount: 0,
        preservedChapters: [],
        zeroLlm: true,
      }
    }
    const kept = [...lines]
    let droppedCount = 0
    while (kept.length > 1 && estimateCjkTokens(kept.join("\n")) > maxTokens) {
      kept.shift()
      droppedCount += 1
    }
    const prefix = droppedCount > 0 ? `[早期历史已零LLM压缩省略 ${droppedCount} 条]\n` : ""
    let compactedText = `${prefix}${kept.join("\n")}`
    while (compactedText.length > 20 && estimateCjkTokens(compactedText) > maxTokens) {
      compactedText = compactedText.slice(0, Math.max(16, Math.floor(compactedText.length * 0.8)))
    }
    return {
      compactedText,
      originalTokens,
      compactedTokens: estimateCjkTokens(compactedText),
      droppedCount,
      preservedChapters: [],
      zeroLlm: true,
    }
  }

  const ordered = [...entries].sort(
    (a, b) => (a.chapterNumber ?? a.chapter ?? 0) - (b.chapterNumber ?? b.chapter ?? 0),
  )
  const bounded = options?.maxEntries && ordered.length > options.maxEntries
    ? ordered.slice(ordered.length - options.maxEntries)
    : ordered
  const originalText = ordered.map((e) => formatEntryOneLine(e, true)).join("\n")
  const originalTokens = estimateCjkTokens(originalText)

  if (bounded.length === 0) {
    return {
      compactedText: "",
      originalTokens: 0,
      compactedTokens: 0,
      droppedCount: 0,
      preservedChapters: [],
      zeroLlm: true,
    }
  }

  const splitIdx = Math.max(0, bounded.length - preserveLatestCount)
  const earlyLines = bounded.slice(0, splitIdx).map((e) => ({
    chapter: e.chapterNumber ?? e.chapter ?? 0,
    line: formatEntryOneLine(e, false),
  }))
  const recentLines = bounded.slice(splitIdx).map((e) => ({
    chapter: e.chapterNumber ?? e.chapter ?? 0,
    line: formatEntryOneLine(e, true),
  }))

  const renderCompacted = (items: ReadonlyArray<{ chapter: number; line: string }>, dropped: number): string => {
    const hdr = dropped > 0 ? `[早期历史已零LLM压缩省略 ${dropped} 章]\n` : ""
    return `${hdr}${items.map((x) => x.line).join("\n")}`
  }

  let droppedCount = ordered.length - bounded.length
  while (
    earlyLines.length > 0
    && estimateCjkTokens(renderCompacted([...earlyLines, ...recentLines], droppedCount)) > maxTokens
  ) {
    earlyLines.shift()
    droppedCount += 1
  }

  const allKept = [...earlyLines, ...recentLines]
  while (allKept.length > 1 && estimateCjkTokens(renderCompacted(allKept, droppedCount)) > maxTokens) {
    allKept.shift()
    droppedCount += 1
  }

  let compactedText = renderCompacted(allKept, droppedCount)
  const curTokens = estimateCjkTokens(compactedText)
  if (curTokens > maxTokens) {
    const ratio = maxTokens > 0 ? (maxTokens / curTokens) * 0.95 : 0
    compactedText = compactedText.slice(0, Math.floor(compactedText.length * ratio))
    while (compactedText.length > 0 && estimateCjkTokens(compactedText) > maxTokens) {
      compactedText = compactedText.slice(0, compactedText.length - 1)
    }
  }
  return {
    compactedText,
    originalTokens,
    compactedTokens: estimateCjkTokens(compactedText),
    droppedCount,
    preservedChapters: allKept.map((x) => x.chapter).filter((n) => n > 0),
    zeroLlm: true,
  }
}

/**
 * Arbiter 干预分诊器：区分局部措辞/细节瑕疵走 `hot_fix`（段落级局部热修）
 * vs 结构性崩坏走 `revise`（整章重构），避免局部小瑕误触全章重写。
 */
export function triageInterventionScope(input: InterventionTriageInput): InterventionTriageResult {
  const issues = input.issues ?? []
  const request = input.userRequest?.trim() ?? ""
  const structuralSignals: string[] = []
  const hotFixTargets: string[] = []

  if (request) {
    if (STRUCTURAL_TEXT_RE.test(request)) {
      structuralSignals.push(`请求包含结构性重构语义：${request.slice(0, 40)}`)
    } else if (HOT_FIX_TEXT_RE.test(request)) {
      hotFixTargets.push(`局部指令：${request.slice(0, 60)}`)
    }
  }

  let errorCount = 0
  for (const issue of issues) {
    const sev = (issue.severity ?? "warning").toLowerCase()
    const typ = (issue.type ?? "").toLowerCase()
    const msg = issue.message ?? ""
    const targetDesc = issue.evidence?.trim() || msg.slice(0, 40)

    if (sev === "error") errorCount += 1
    const isStructuralType = STRUCTURAL_TYPES.has(typ)
    const hasStructuralCue = STRUCTURAL_TEXT_RE.test(msg)

    if ((sev === "error" && isStructuralType) || hasStructuralCue) {
      structuralSignals.push(msg || typ || "structural_error")
    } else if (targetDesc) {
      hotFixTargets.push(targetDesc)
    }
  }

  if (errorCount >= 4) {
    structuralSignals.push(`阻断级错误达 ${errorCount} 项，超出局部热修安全半径`)
  }
  if (
    typeof input.totalParagraphs === "number" &&
    input.totalParagraphs > 0 &&
    input.affectedParagraphIndices &&
    input.affectedParagraphIndices.length / input.totalParagraphs > 0.4
  ) {
    structuralSignals.push("波及段落超过 40%，需整章统筹修订")
  }

  if (structuralSignals.length > 0) {
    return {
      scope: "revise",
      reason: structuralSignals[0]!,
      hotFixTargets,
      structuralSignals,
      directive: "",
    }
  }

  if (issues.length > 0 || hotFixTargets.length > 0) {
    const scopeSummary = hotFixTargets.slice(0, 4).join("；") || "局部措辞/细节瑕疵"
    return {
      scope: "hot_fix",
      reason: `仅命中局部瑕疵（${issues.length || hotFixTargets.length} 处，无结构性崩坏），路由至段落级局部热修 (hot_fix)`,
      hotFixTargets,
      structuralSignals: [],
      directive: buildHotFixRepairDirective(
        { scope: "hot_fix", reason: scopeSummary, hotFixTargets, structuralSignals: [], directive: "" },
        issues,
      ),
    }
  }

  return {
    scope: "none",
    reason: "未检出需干预的问题。",
    hotFixTargets: [],
    structuralSignals: [],
    directive: "",
  }
}

/** 为 `hot_fix` 路由生成约束指令：仅修改命中局部段落，禁止整章重写。 */
export function buildHotFixRepairDirective(
  triage: InterventionTriageResult,
  issues: readonly InterventionIssueLike[],
): string {
  if (triage.scope !== "hot_fix") return ""
  const lines = issues
    .slice(0, 5)
    .map((iss, i) => `${i + 1}. ${iss.evidence ? `[定位: ${iss.evidence}] ` : ""}${iss.message ?? ""}${iss.suggestion ? `（建议：${iss.suggestion}）` : ""}`)
  return [
    "【Arbiter 局部热修指令 (hot_fix)】",
    "本次仅需做段落级局部热修，严禁重写整章结构或改动未涉事段落的剧情走向与对白骨架：",
    ...(lines.length > 0 ? lines : triage.hotFixTargets.map((t, i) => `${i + 1}. ${t}`)),
  ].join("\n")
}
