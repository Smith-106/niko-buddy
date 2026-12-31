// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * social-address-gate.ts — 有向称谓 / 身份位阶 / 语境确定性门禁矩阵（#189.2，零 LLM）。
 *
 * 硬约束：
 * 1. 默认零误伤：当 `rules` 为空或未配置时，直接返回 0 条 finding、零行为变化。
 * 2. 严格有向：`speaker (A) -> addressee (B)` 不等价于 `B -> A`。
 * 3. 启发式安全降级：凡经启发式推断出的受话人或非显式禁用命中，严重度一律为 `P2`（`warning`），
 *    `blocking: false`，绝不报 `P0`/`P1`，绝不阻断 `accept`。
 * 4. 仅用户显式声明且明确标注为禁用的规则，在显式说话人 + 显式受话人 + 匹配语境下按配置分级，
 *    并严守 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`。
 */

import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  extractChapterDialogueSamples,
  type CharacterDialogueSample,
  type DialogueCharacterEntry,
} from "./character-voice-audit"
import type { NovelReviewResult } from "./review-adapter"

export const SOCIAL_ADDRESS_RULES_FILE = ".novel/social-address-rules.json" as const

export interface SocialAddressRulesStore {
  readonly version?: number | string
  readonly defaultContext?: "public" | "private"
  readonly rules: readonly SocialAddressRule[]
}

export type SocialAddressContext = "public" | "private" | "any"
export type SocialAddressSeverity = "P0" | "P1" | "P2"
export type SocialAddressConfidence = "explicit" | "heuristic"

export interface SocialAddressRule {
  readonly id: string
  /** 说话人规范名（A） */
  readonly speaker: string
  /** 受话人规范名（B） */
  readonly addressee: string
  readonly speakerAliases?: readonly string[]
  readonly addresseeAliases?: readonly string[]
  /** 适用语境：public（公开）/ private（私下）/ any（默认全语境） */
  readonly context?: SocialAddressContext
  readonly speakerRank?: string
  readonly addresseeRank?: string
  /** 允许称谓列表（用于建议与长词遮蔽保护，避免如“大师兄”误报“师兄”） */
  readonly allowedTerms?: readonly string[]
  /** 用户显式声明的禁用称谓列表 */
  readonly forbiddenTerms: readonly string[]
  /** 可选生效章节区间 [minChapter, maxChapter] */
  readonly chapterRange?: readonly [number, number]
  /** 显式命中时的分级（默认 "P0"；启发式命中一律强制降级为 "P2"） */
  readonly severity?: SocialAddressSeverity
  /** 显式命中 P1 时是否阻断（默认仅 P0 阻断；P2 永不阻断） */
  readonly blocking?: boolean
  /** 命中句/行内出现豁免词时放行（如“假扮”“复述”“演戏”） */
  readonly exemptContexts?: readonly string[]
  readonly note?: string
}

export interface EvaluateSocialAddressGateInput {
  readonly text: string
  readonly rules?: readonly SocialAddressRule[]
  readonly chapterNumber?: number
  readonly sceneContext?: "public" | "private"
  readonly knownCharacters?: readonly string[]
  readonly entityAliases?: Readonly<Record<string, readonly string[]>>
  readonly enabled?: boolean
}

export interface SocialAddressFinding {
  readonly ruleId: string
  readonly speaker: string
  readonly addressee: string
  readonly matchedTerm: string
  readonly lineNumber: number
  readonly excerpt: string
  readonly context: SocialAddressContext
  readonly detectedContext: "public" | "private" | "unknown"
  readonly confidence: SocialAddressConfidence
  readonly severity: SocialAddressSeverity
  readonly reviewSeverity: "error" | "warning"
  readonly blocking: boolean
  readonly message: string
  readonly suggestion: string
}

export interface SocialAddressGateReport {
  readonly verdict: "pass" | "warning" | "fail"
  readonly findings: readonly SocialAddressFinding[]
  readonly blockingFindings: readonly SocialAddressFinding[]
  readonly advisoryFindings: readonly SocialAddressFinding[]
  readonly checkedRuleCount: number
  readonly evaluatedDialogueCount: number
  readonly p0ReviewResults: NovelReviewResult[]
  readonly p1ReviewResults: NovelReviewResult[]
  readonly allReviewResults: NovelReviewResult[]
}

const PUBLIC_SCENE_RE =
  /(?:大殿|朝堂|议事厅|公堂|殿上|当众|众目睽睽|满堂|百官|群臣|众人面前|宴席|宴会|席间|演武场|校场|会客厅|宗门大比|广场之上|公开场合)/g
const PRIVATE_SCENE_RE =
  /(?:私下|独处|屏退左右|屏退众人|屏退|密室|书房内|卧房|内室|无人处|四下无人|关上房门|掩上门|悄悄|耳语|私聊|仅余二人|只剩二人)/g
const SCENE_RESET_RE = /^\s*(?:\*{3,}|-{3,}|={3,}|—{2,}|#{1,6}\s+\S)/
const NON_MISSING_SOCIAL_ADDRESS_ERROR_RE =
  /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b|permission denied|access is denied|corrupt|invalid json|malformed json|json parse|failed to parse|unexpected token|unexpected end of json|syntaxerror/i

function isMissingSocialAddressFileError(err: unknown): boolean {
  if (err instanceof SyntaxError) return false
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : ""
  if (code && /^(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS)$/i.test(code)) return false
  if (NON_MISSING_SOCIAL_ADDRESS_ERROR_RE.test(toErrorMessage(err))) return false
  return isFileNotFoundError(err) || /\bNotFound\b/.test(toErrorMessage(err))
}

function isRawSocialAddressRule(raw: unknown): raw is SocialAddressRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return (
    typeof rec.speaker === "string"
    && typeof rec.addressee === "string"
    && Array.isArray(rec.forbiddenTerms)
  )
}

/** 规范化 `.novel/social-address-rules.json`（兼容对象容器与纯规则数组）。 */
function normalizeSocialAddressRulesStore(raw: unknown): SocialAddressRulesStore {
  if (Array.isArray(raw)) {
    return {
      rules: raw.filter(isRawSocialAddressRule),
    }
  }
  if (!raw || typeof raw !== "object") {
    throw new Error(`${SOCIAL_ADDRESS_RULES_FILE} 根节点必须为 JSON 对象或规则数组`)
  }
  const rec = raw as Record<string, unknown>
  if (rec.rules !== undefined && !Array.isArray(rec.rules)) {
    throw new Error(`${SOCIAL_ADDRESS_RULES_FILE} 的 rules 字段必须为数组`)
  }
  const defaultContext =
    rec.defaultContext === "public" || rec.defaultContext === "private"
      ? rec.defaultContext
      : undefined
  const version =
    typeof rec.version === "number" || typeof rec.version === "string"
      ? rec.version
      : undefined
  return {
    ...(version !== undefined ? { version } : {}),
    ...(defaultContext ? { defaultContext } : {}),
    rules: Array.isArray(rec.rules) ? rec.rules.filter(isRawSocialAddressRule) : [],
  }
}

/**
 * 严格只读加载 `<projectPath>/.novel/social-address-rules.json`：
 * - 文件缺失静默返回 `{}`（默认零误伤）；
 * - 权限异常或 JSON 损坏返回 `{ loadError }`，供统一门控执行 Fail-Closed。
 */
export async function loadSocialAddressRulesReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<{ store?: SocialAddressRulesStore; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const filePath = `${root}/${SOCIAL_ADDRESS_RULES_FILE}`
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isMissingSocialAddressFileError(err)) return {}
    const detail = toErrorMessage(err)
    logger.warn("social-address-gate", "Failed to read social-address-rules.json", {
      filePath,
      error: detail,
    })
    return { loadError: detail }
  }
  if (!raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
    return { store: normalizeSocialAddressRulesStore(parsed) }
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("social-address-gate", "Failed to parse social-address-rules.json", {
      filePath,
      error: detail,
    })
    return { loadError: detail }
  }
}

interface NormalizedRule {
  readonly id: string
  readonly speaker: string
  readonly addressee: string
  readonly speakerAliases: readonly string[]
  readonly addresseeAliases: readonly string[]
  readonly context: SocialAddressContext
  readonly speakerRank?: string
  readonly addresseeRank?: string
  readonly allowedTerms: readonly string[]
  readonly forbiddenTerms: readonly string[]
  readonly chapterRange?: readonly [number, number]
  readonly severity: SocialAddressSeverity
  readonly blocking: boolean
  readonly exemptContexts: readonly string[]
  readonly note?: string
}

function dedupeStrings(items: readonly string[] | undefined): string[] {
  if (!items || items.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeRule(rule: SocialAddressRule, index: number): NormalizedRule | null {
  const speaker = rule.speaker.trim()
  const addressee = rule.addressee.trim()
  const forbiddenTerms = dedupeStrings(rule.forbiddenTerms)
  if (!speaker || !addressee || forbiddenTerms.length === 0) return null
  const severity: SocialAddressSeverity =
    rule.severity === "P0" || rule.severity === "P1" || rule.severity === "P2" ? rule.severity : "P0"
  const context: SocialAddressContext =
    rule.context === "public" || rule.context === "private" ? rule.context : "any"
  const blocking = severity === "P0" ? rule.blocking !== false : severity === "P1" ? rule.blocking === true : false
  return {
    id: rule.id.trim() || `social_address_${index + 1}`,
    speaker,
    addressee,
    speakerAliases: dedupeStrings(rule.speakerAliases),
    addresseeAliases: dedupeStrings(rule.addresseeAliases),
    context,
    speakerRank: rule.speakerRank?.trim() || undefined,
    addresseeRank: rule.addresseeRank?.trim() || undefined,
    allowedTerms: dedupeStrings(rule.allowedTerms),
    forbiddenTerms: forbiddenTerms.sort((a, b) => b.length - a.length),
    chapterRange: rule.chapterRange,
    severity,
    blocking,
    exemptContexts: dedupeStrings(rule.exemptContexts),
    note: rule.note?.trim() || undefined,
  }
}

function registerAliases(map: Map<string, Set<string>>, name: string, aliases?: readonly string[]): void {
  const canonical = name.trim()
  if (!canonical) return
  let set = map.get(canonical)
  if (!set) {
    set = new Set<string>()
    map.set(canonical, set)
  }
  for (const raw of aliases ?? []) {
    const trimmed = raw.trim()
    if (trimmed && trimmed !== canonical) set.add(trimmed)
  }
}

function buildDirectoryEntries(
  rules: readonly NormalizedRule[],
  knownCharacters: readonly string[] | undefined,
  entityAliases: Readonly<Record<string, readonly string[]>> | undefined,
): DialogueCharacterEntry[] {
  const map = new Map<string, Set<string>>()
  for (const [name, aliases] of Object.entries(entityAliases ?? {})) {
    registerAliases(map, name, aliases)
  }
  for (const rule of rules) {
    registerAliases(map, rule.speaker, rule.speakerAliases)
    registerAliases(map, rule.addressee, rule.addresseeAliases)
  }
  for (const name of knownCharacters ?? []) {
    registerAliases(map, name)
  }
  return [...map.entries()].map(([characterName, aliases]) => ({ characterName, aliases: [...aliases] }))
}

function findLastRegexMatchEnd(line: string, re: RegExp): number {
  re.lastIndex = 0
  let lastEnd = -1
  let match = re.exec(line)
  while (match !== null) {
    lastEnd = match.index + match[0].length
    match = re.exec(line)
  }
  return lastEnd
}

function buildLineContextMap(
  lines: readonly string[],
  defaultContext?: "public" | "private",
): Array<"public" | "private" | "unknown"> {
  const fallback: "public" | "private" | "unknown" = defaultContext ?? "unknown"
  let current: "public" | "private" | "unknown" = fallback
  const contexts: Array<"public" | "private" | "unknown"> = new Array(lines.length)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ""
    if (SCENE_RESET_RE.test(line)) current = fallback
    const pubEnd = findLastRegexMatchEnd(line, PUBLIC_SCENE_RE)
    const privEnd = findLastRegexMatchEnd(line, PRIVATE_SCENE_RE)
    if (pubEnd >= 0 || privEnd >= 0) {
      current = pubEnd > privEnd ? "public" : "private"
    }
    contexts[i] = current
  }
  return contexts
}

function isRuleActiveForChapter(rule: NormalizedRule, chapterNumber: number | undefined): boolean {
  if (!rule.chapterRange || chapterNumber === undefined) return true
  const [minCh, maxCh] = rule.chapterRange
  return chapterNumber >= minCh && chapterNumber <= maxCh
}

function isCoveredByAllowedTerm(
  utterance: string,
  at: number,
  term: string,
  allowedTerms: readonly string[],
): boolean {
  for (const allowed of allowedTerms) {
    if (!allowed.includes(term) || allowed === term) continue
    let idx = allowed.indexOf(term)
    while (idx !== -1) {
      const start = at - idx
      if (start >= 0 && utterance.startsWith(allowed, start)) return true
      idx = allowed.indexOf(term, idx + 1)
    }
  }
  return false
}

function findMatchedForbiddenTerm(utterance: string, rule: NormalizedRule): string | null {
  for (const term of rule.forbiddenTerms) {
    let from = 0
    while (from <= utterance.length) {
      const at = utterance.indexOf(term, from)
      if (at === -1) break
      if (!isCoveredByAllowedTerm(utterance, at, term, rule.allowedTerms)) return term
      from = at + term.length
    }
  }
  return null
}

function isExemptLine(lineText: string, utterance: string, exemptContexts: readonly string[]): boolean {
  if (exemptContexts.length === 0) return false
  return exemptContexts.some((phrase) => lineText.includes(phrase) || utterance.includes(phrase))
}

function resolveAddresseeAndConfidence(
  sample: CharacterDialogueSample,
  previousSample: CharacterDialogueSample | undefined,
): { addressee: string; confidence: SocialAddressConfidence } | null {
  if (sample.addresseeName) {
    const confidence: SocialAddressConfidence = sample.attributionSource === "alternating" ? "heuristic" : "explicit"
    return { addressee: sample.addresseeName, confidence }
  }
  if (previousSample && previousSample.characterName !== sample.characterName && sample.lineNumber - previousSample.lineNumber <= 3) {
    return { addressee: previousSample.characterName, confidence: "heuristic" }
  }
  return null
}

function buildExcerpt(utterance: string): string {
  const compact = utterance.replace(/\s+/g, " ").trim()
  return compact.length <= 72 ? compact : `${compact.slice(0, 72)}…`
}

function buildSuggestion(rule: NormalizedRule, matchedTerm: string): string {
  if (rule.allowedTerms.length > 0) {
    return `请将 ${rule.speaker} 对 ${rule.addressee} 的称谓「${matchedTerm}」改为合规称谓：${rule.allowedTerms.join(" / ")}`
  }
  return `请核对 ${rule.speaker} 对 ${rule.addressee} 的身份位阶与称谓规范，避免使用「${matchedTerm}」`
}

function evaluateRuleAgainstSample(params: {
  rule: NormalizedRule
  sample: CharacterDialogueSample
  lineText: string
  detectedContext: "public" | "private" | "unknown"
  confidence: SocialAddressConfidence
}): SocialAddressFinding | null {
  const { rule, sample, lineText, detectedContext, confidence } = params
  // 明确检测到相反语境时放行；但语境未知（unknown）时不再静默跳过，改为降级为 P2 非阻断复核提示
  const isUnknownContextFallback = rule.context !== "any" && detectedContext === "unknown"
  if (rule.context !== "any" && !isUnknownContextFallback && detectedContext !== rule.context) return null
  if (isExemptLine(lineText, sample.utterance, rule.exemptContexts)) return null
  const matchedTerm = findMatchedForbiddenTerm(sample.utterance, rule)
  if (!matchedTerm) return null

  const effectiveConfidence: SocialAddressConfidence = isUnknownContextFallback ? "heuristic" : confidence
  // 强制零误伤裁决：凡启发式推断或未知语境命中，严重度一律为 P2 warning、绝不阻断 accept。
  const effectiveSeverity: SocialAddressSeverity = effectiveConfidence === "heuristic" ? "P2" : rule.severity
  const blocking = effectiveConfidence === "explicit" && rule.blocking && effectiveSeverity !== "P2"
  const reviewSeverity: "error" | "warning" = blocking ? "error" : "warning"
  const contextLabel = rule.context === "public" ? "公开语境" : rule.context === "private" ? "私下语境" : "对话语境"
  const tag = effectiveConfidence === "heuristic" ? "启发式称谓提示" : "有向称谓违例"
  const contextDesc = isUnknownContextFallback ? `语境未知（规则限定${contextLabel}，降级复核）` : contextLabel
  return {
    ruleId: rule.id,
    speaker: rule.speaker,
    addressee: rule.addressee,
    matchedTerm,
    lineNumber: sample.lineNumber,
    excerpt: buildExcerpt(sample.utterance),
    context: rule.context,
    detectedContext,
    confidence: effectiveConfidence,
    severity: effectiveSeverity,
    reviewSeverity,
    blocking,
    message: `[${tag} ${rule.id}] ${rule.speaker}→${rule.addressee} 在${contextDesc}使用了禁用称谓「${matchedTerm}」`,
    suggestion: buildSuggestion(rule, matchedTerm),
  }
}

function emptySocialAddressReport(): SocialAddressGateReport {
  return {
    verdict: "pass",
    findings: [],
    blockingFindings: [],
    advisoryFindings: [],
    checkedRuleCount: 0,
    evaluatedDialogueCount: 0,
    p0ReviewResults: [],
    p1ReviewResults: [],
    allReviewResults: [],
  }
}

function mapFindingToReviewResult(finding: SocialAddressFinding): NovelReviewResult {
  const type =
    finding.severity === "P0"
      ? "consistency_mechanical"
      : finding.severity === "P1"
        ? "social_address_violation"
        : "social_address_advisory"
  return {
    severity: finding.reviewSeverity,
    type,
    message: finding.message,
    evidence: `line=${finding.lineNumber}, ${finding.speaker}->${finding.addressee}, term=${finding.matchedTerm}, confidence=${finding.confidence}, context=${finding.detectedContext}`,
    relatedMemory: "social-address-rules",
    suggestion: finding.suggestion,
  }
}

function partitionReviewResults(findings: readonly SocialAddressFinding[]): {
  p0ReviewResults: NovelReviewResult[]
  p1ReviewResults: NovelReviewResult[]
  allReviewResults: NovelReviewResult[]
} {
  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []
  const allReviewResults: NovelReviewResult[] = []
  for (const finding of findings) {
    const mapped = mapFindingToReviewResult(finding)
    allReviewResults.push(mapped)
    if (finding.confidence === "explicit" && finding.severity === "P0") {
      p0ReviewResults.push(mapped)
    } else if (finding.confidence === "explicit" && finding.severity === "P1") {
      p1ReviewResults.push(mapped)
    }
  }
  return { p0ReviewResults, p1ReviewResults, allReviewResults }
}

/**
 * 确定性有向称谓 / 位阶 / 语境门禁纯函数（零 LLM、零写盘，直供 `unified-mechanical-gate.ts` 委托）。
 * - `rules` 未配置/为空或 `enabled === false` 时立即返回 0 条 finding，零行为变化；
 * - 启发式推断命中强制降级为 `P2`（`warning`, `blocking: false`），绝不进入 P0/P1 阻断桶。
 */
export function evaluateSocialAddressGate(input: EvaluateSocialAddressGateInput): SocialAddressGateReport {
  if (input.enabled === false || !input.rules || input.rules.length === 0 || !input.text.trim()) {
    return emptySocialAddressReport()
  }

  const normalizedRules = input.rules
    .map((rule, idx) => normalizeRule(rule, idx))
    .filter((rule): rule is NormalizedRule => rule !== null && isRuleActiveForChapter(rule, input.chapterNumber))
  if (normalizedRules.length === 0) {
    return emptySocialAddressReport()
  }

  const rulesByPair = new Map<string, NormalizedRule[]>()
  for (const rule of normalizedRules) {
    const key = `${rule.speaker}\0${rule.addressee}`
    const list = rulesByPair.get(key) ?? []
    list.push(rule)
    rulesByPair.set(key, list)
  }

  const directory = buildDirectoryEntries(normalizedRules, input.knownCharacters, input.entityAliases)
  const { samples } = extractChapterDialogueSamples(input.text, directory)
  const lines = input.text.split(/\r?\n/)
  const lineContexts = buildLineContextMap(lines, input.sceneContext)
  const findings: SocialAddressFinding[] = []

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i]!
    const target = resolveAddresseeAndConfidence(sample, i > 0 ? samples[i - 1] : undefined)
    if (!target) continue
    const pairRules = rulesByPair.get(`${sample.characterName}\0${target.addressee}`)
    if (!pairRules) continue
    const lineText = lines[sample.lineNumber - 1] ?? ""
    const detectedContext = lineContexts[sample.lineNumber - 1] ?? "unknown"
    for (const rule of pairRules) {
      const finding = evaluateRuleAgainstSample({
        rule,
        sample,
        lineText,
        detectedContext,
        confidence: target.confidence,
      })
      if (finding) findings.push(finding)
    }
  }

  const blockingFindings = findings.filter((f) => f.blocking)
  const advisoryFindings = findings.filter((f) => !f.blocking)
  const verdict: SocialAddressGateReport["verdict"] =
    blockingFindings.length > 0 ? "fail" : findings.length > 0 ? "warning" : "pass"

  return {
    verdict,
    findings,
    blockingFindings,
    advisoryFindings,
    checkedRuleCount: normalizedRules.length,
    evaluatedDialogueCount: samples.length,
    ...partitionReviewResults(findings),
  }
}
