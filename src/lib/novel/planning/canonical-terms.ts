// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * canonical-terms.ts — 150 万字连载权威词典单写者存储与确定性防错硬闸（#167 F1）。
 *
 * 定位与硬边界：
 * 1. `.novel/canonical-terms.json` 的唯一原子写入者（经 `createAtomicJsonStore` 落盘，
 *    并在 `scripts/check-consistency.mjs` `NOVEL_JSON_WRITER_ALLOWLIST` 登记）。
 * 2. 严禁被 `src/lib/novel/canon/**` 静态导入，避免膨胀 canon 打包预算。
 * 3. 默认零误伤裁决：
 *    - 词典缺失或为空时，返回 0 条 finding、零行为变化；
 *    - 仅命中用户显式声明的 `forbiddenVariants` 时报 P0（阻断 accept）；
 *    - 其余启发式未登记近似变体 / 原话漂移一律 `severity: "P2"`（非阻断 warning），
 *      绝不报 P0/P1、绝不阻断 accept。
 */

import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { createAtomicJsonStore, isDefaultMissingFileError } from "../projection-store"
import type { NovelReviewResult } from "../review/review-adapter"

const CANONICAL_TERMS_FILE = ".novel/canonical-terms.json"
const CANONICAL_TERMS_SCHEMA_VERSION = "1.0"
const DEFAULT_EXEMPT_CONTEXT_RADIUS = 24
const VERBATIM_CONTEXT_RADIUS = 60

export const CANONICAL_TERM_CATEGORIES = [
  "proper_noun",
  "official_title",
  "law_decree",
  "martial_skill",
  "oath_contract",
] as const

export type CanonicalTermCategory = (typeof CANONICAL_TERM_CATEGORIES)[number]

export interface CanonicalTermEntry {
  readonly id: string
  readonly category: CanonicalTermCategory
  /** 唯一权威写法。 */
  readonly canonical: string
  /** 用户显式声明的禁用写法（命中即 P0 阻断）。 */
  readonly forbiddenVariants: readonly string[]
  /** 可选精确原话（法令条文 / 契约原话），启发式漂移仅报 P2 警告。 */
  readonly verbatimPhrase?: string
  /** 可选局部豁免短语（命中点 ±24 字内出现即放行）。 */
  readonly exemptContexts?: readonly string[]
  /** 可选出处或使用说明。 */
  readonly note?: string
}

export interface CanonicalTermsStore {
  readonly version: string
  readonly terms: readonly CanonicalTermEntry[]
}

export type CanonicalTermFindingCode =
  | "canonical_forbidden_variant"
  | "canonical_near_variant"
  | "canonical_verbatim_drift"

export type CanonicalTermFindingSeverity = "P0" | "P2"

export interface CanonicalTermFinding {
  readonly code: CanonicalTermFindingCode
  /** P0 = 显式禁用变体阻断；P2 = 启发式近似变体/原话漂移非阻断警告（永不报 P1）。 */
  readonly severity: CanonicalTermFindingSeverity
  readonly blocking: boolean
  readonly termId: string
  readonly category: CanonicalTermCategory
  readonly canonical: string
  readonly matchedText: string
  readonly lineNumber: number
  readonly message: string
  readonly suggestion: string
}

export interface CanonicalTermGateReport {
  readonly verdict: "pass" | "warning" | "fail"
  readonly findings: readonly CanonicalTermFinding[]
  readonly blockingFindings: readonly CanonicalTermFinding[]
  readonly advisoryFindings: readonly CanonicalTermFinding[]
  readonly checkedTermCount: number
}

const VALID_CATEGORY_SET: ReadonlySet<string> = new Set(CANONICAL_TERM_CATEGORIES)
const CJK_WORD_RE = /^[\u4e00-\u9fff]{3,}$/
const ORDINAL_OR_NUMERAL_RE = /^[一二三四五六七八九十百千万零两0-9第初末前后上下左右大小]$/
const COMMON_FUNCTION_CHAR_RE = /^[的了是在不有和人这中为来个们到说国和我你他她它也就要得着把被让给向从于对之其]$/
const QUOTED_SEGMENT_RE = /[“「『"]([^”」』"\r\n]{4,120})[”」』"]/g

function createEmptyCanonicalTermsStore(): CanonicalTermsStore {
  return { version: CANONICAL_TERMS_SCHEMA_VERSION, terms: [] }
}

const canonicalTermsStore = createAtomicJsonStore<CanonicalTermsStore>(
  "canonical-terms.json",
  createEmptyCanonicalTermsStore,
  { onMissing: "empty", onCorrupt: "throw" },
)

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeCanonicalTermEntry(raw: unknown, index: number): CanonicalTermEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const canonical = typeof obj.canonical === "string" ? obj.canonical.trim() : ""
  if (!canonical) return null
  const rawCategory = typeof obj.category === "string" ? obj.category.trim() : ""
  const category: CanonicalTermCategory = VALID_CATEGORY_SET.has(rawCategory)
    ? (rawCategory as CanonicalTermCategory)
    : "proper_noun"
  const rawId = typeof obj.id === "string" ? obj.id.trim() : ""
  const id = rawId || `term_${index + 1}`
  const forbiddenVariants = normalizeStringArray(obj.forbiddenVariants).filter((v) => v !== canonical)
  const verbatimPhrase = typeof obj.verbatimPhrase === "string" ? obj.verbatimPhrase.trim() : ""
  const exemptContexts = normalizeStringArray(obj.exemptContexts)
  const note = typeof obj.note === "string" ? obj.note.trim() : ""
  return {
    id,
    category,
    canonical,
    forbiddenVariants,
    ...(verbatimPhrase ? { verbatimPhrase } : {}),
    ...(exemptContexts.length > 0 ? { exemptContexts } : {}),
    ...(note ? { note } : {}),
  }
}

function normalizeCanonicalTermsStore(raw: unknown): CanonicalTermsStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyCanonicalTermsStore()
  }
  const obj = raw as Record<string, unknown>
  const version = typeof obj.version === "string" && obj.version.trim()
    ? obj.version.trim()
    : CANONICAL_TERMS_SCHEMA_VERSION
  const rawTerms = Array.isArray(obj.terms) ? obj.terms : []
  const terms: CanonicalTermEntry[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < rawTerms.length; i += 1) {
    const entry = normalizeCanonicalTermEntry(rawTerms[i], i)
    if (!entry) continue
    const uniqueId = seenIds.has(entry.id) ? `${entry.id}_${i + 1}` : entry.id
    seenIds.add(uniqueId)
    terms.push(uniqueId === entry.id ? entry : { ...entry, id: uniqueId })
  }
  return { version, terms }
}

/** 读取并规范化项目权威词典（缺失返回空词典；JSON 损坏或 I/O 异常向上抛出）。 */
export async function loadCanonicalTerms(projectPath: string): Promise<CanonicalTermsStore> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  if (!root) return createEmptyCanonicalTermsStore()
  const raw = await canonicalTermsStore.load(root)
  return normalizeCanonicalTermsStore(raw)
}

/** 唯一原子写入 `.novel/canonical-terms.json`。 */
export async function saveCanonicalTerms(
  projectPath: string,
  store: CanonicalTermsStore,
): Promise<void> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  if (!root) throw new Error("saveCanonicalTerms 需要有效的 projectPath")
  const normalized = normalizeCanonicalTermsStore(store)
  await canonicalTermsStore.save(root, normalized)
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1
  const limit = Math.min(offset, text.length)
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

function isExemptByContext(
  text: string,
  at: number,
  matchLen: number,
  exemptContexts?: readonly string[],
): boolean {
  if (!exemptContexts || exemptContexts.length === 0) return false
  const start = Math.max(0, at - DEFAULT_EXEMPT_CONTEXT_RADIUS)
  const end = Math.min(text.length, at + matchLen + DEFAULT_EXEMPT_CONTEXT_RADIUS)
  const win = text.slice(start, end)
  return exemptContexts.some((phrase) => phrase.length > 0 && win.includes(phrase))
}

function isCoveredByCanonicalWord(
  text: string,
  at: number,
  variant: string,
  canonical: string,
): boolean {
  if (!canonical.includes(variant)) return false
  let idx = canonical.indexOf(variant)
  while (idx !== -1) {
    const start = at - idx
    if (start >= 0 && text.startsWith(canonical, start)) return true
    idx = canonical.indexOf(variant, idx + 1)
  }
  return false
}

/**
 * 查找单条权威词条在正文中未豁免、未被权威词遮蔽的禁用变体命中（按长度降序）。
 * 长变体的全部未遮蔽命中区间均记入 `matchedSpans`，避免短子串变体在长变体后续出现处重复误报；
 * 返回列表按 `variant` 去重，保留每个禁用变体的首次有效命中位置。
 */
export function findUnexemptedForbiddenVariants(
  text: string,
  term: CanonicalTermEntry,
): Array<{ readonly variant: string; readonly start: number; readonly end: number }> {
  const ordered = [...term.forbiddenVariants].sort((a, b) => b.length - a.length)
  const matchedSpans: Array<[number, number]> = []
  const hits: Array<{ readonly variant: string; readonly start: number; readonly end: number }> = []
  for (const variant of ordered) {
    if (!variant || variant === term.canonical) continue
    let reportedForVariant = false
    let from = 0
    while (from <= text.length) {
      const at = text.indexOf(variant, from)
      if (at === -1) break
      const end = at + variant.length
      const covered =
        matchedSpans.some(([s, e]) => at >= s && end <= e)
        || isCoveredByCanonicalWord(text, at, variant, term.canonical)
        || isExemptByContext(text, at, variant.length, term.exemptContexts)
      if (!covered) {
        matchedSpans.push([at, end])
        if (!reportedForVariant) {
          reportedForVariant = true
          hits.push({ variant, start: at, end })
        }
      }
      from = end
    }
  }
  return hits
}

function collectForbiddenVariantFindings(
  text: string,
  term: CanonicalTermEntry,
  out: CanonicalTermFinding[],
): void {
  for (const hit of findUnexemptedForbiddenVariants(text, term)) {
    out.push({
      code: "canonical_forbidden_variant",
      severity: "P0",
      blocking: true,
      termId: term.id,
      category: term.category,
      canonical: term.canonical,
      matchedText: hit.variant,
      lineNumber: lineNumberAtOffset(text, hit.start),
      message: `命中禁用变体「${hit.variant}」，权威写法应为「${term.canonical}」`,
      suggestion: `请将「${hit.variant}」统一替换为权威写法「${term.canonical}」`,
    })
  }
}

function isSingleCharNearVariant(candidate: string, canonical: string): boolean {
  if (candidate.length !== canonical.length) return false
  let diffCount = 0
  let diffIndex = -1
  for (let i = 0; i < canonical.length; i += 1) {
    if (candidate[i] !== canonical[i]) {
      diffCount += 1
      diffIndex = i
      if (diffCount > 1) return false
    }
  }
  if (diffCount !== 1 || diffIndex < 0) return false
  const candCh = candidate[diffIndex]!
  const canonCh = canonical[diffIndex]!
  if (ORDINAL_OR_NUMERAL_RE.test(candCh) && ORDINAL_OR_NUMERAL_RE.test(canonCh)) return false
  if (COMMON_FUNCTION_CHAR_RE.test(candCh)) return false
  return true
}

function isOverlappingKnownCanon(
  segment: string,
  pos: number,
  len: number,
  canonical: string,
): boolean {
  const start = Math.max(0, pos - canonical.length + 1)
  const end = Math.min(segment.length, pos + len + canonical.length - 1)
  const slice = segment.slice(start, end)
  return slice.includes(canonical)
}

function collectNearVariantFindings(
  text: string,
  term: CanonicalTermEntry,
  allCanonicals: ReadonlySet<string>,
  out: CanonicalTermFinding[],
): void {
  const canonical = term.canonical
  if (!CJK_WORD_RE.test(canonical)) return
  const len = canonical.length
  const forbiddenSet = new Set(term.forbiddenVariants)
  const reported = new Set<string>()
  const segmentRe = /[\u4e00-\u9fff]{3,}/g
  let segMatch: RegExpExecArray | null
  while ((segMatch = segmentRe.exec(text)) !== null) {
    const seg = segMatch[0]
    if (seg.length < len) continue
    for (let i = 0; i <= seg.length - len; i += 1) {
      const candidate = seg.slice(i, i + len)
      if (candidate === canonical || reported.has(candidate)) continue
      if (forbiddenSet.has(candidate) || allCanonicals.has(candidate)) continue
      if (!isSingleCharNearVariant(candidate, canonical)) continue
      if (isOverlappingKnownCanon(seg, i, len, canonical)) continue
      const absOffset = segMatch.index + i
      if (isExemptByContext(text, absOffset, len, term.exemptContexts)) continue
      reported.add(candidate)
      out.push({
        code: "canonical_near_variant",
        severity: "P2",
        blocking: false,
        termId: term.id,
        category: term.category,
        canonical,
        matchedText: candidate,
        lineNumber: lineNumberAtOffset(text, absOffset),
        message: `疑似未登记近似变体「${candidate}」（权威写法「${canonical}」，仅作复核提示）`,
        suggestion: `请确认「${candidate}」是否为笔误；若是，请改为「${canonical}」或将该变体加入禁用表`,
      })
    }
  }
}

function computeCharOverlapRatio(a: string, b: string): number {
  if (!a || !b) return 0
  const counts = new Map<string, number>()
  for (const ch of a) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let shared = 0
  for (const ch of b) {
    const remain = counts.get(ch) ?? 0
    if (remain > 0) {
      shared += 1
      counts.set(ch, remain - 1)
    }
  }
  return (2 * shared) / (a.length + b.length)
}

function collectVerbatimDriftFindings(
  text: string,
  term: CanonicalTermEntry,
  out: CanonicalTermFinding[],
): void {
  const phrase = term.verbatimPhrase?.trim() ?? ""
  if (phrase.length < 4) return
  const reportedOffsets = new Set<number>()
  let searchFrom = 0
  while (searchFrom < text.length) {
    const anchorAt = text.indexOf(term.canonical, searchFrom)
    if (anchorAt === -1) break
    const winStart = Math.max(0, anchorAt - VERBATIM_CONTEXT_RADIUS)
    const winEnd = Math.min(text.length, anchorAt + term.canonical.length + VERBATIM_CONTEXT_RADIUS)
    const localWin = text.slice(winStart, winEnd)
    QUOTED_SEGMENT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = QUOTED_SEGMENT_RE.exec(localWin)) !== null) {
      const quoted = match[1]?.trim() ?? ""
      if (!quoted || quoted === phrase) continue
      const absOffset = winStart + match.index
      if (reportedOffsets.has(absOffset)) continue
      const ratio = computeCharOverlapRatio(quoted, phrase)
      if (ratio >= 0.7) {
        if (isExemptByContext(text, absOffset, quoted.length, term.exemptContexts)) continue
        reportedOffsets.add(absOffset)
        out.push({
          code: "canonical_verbatim_drift",
          severity: "P2",
          blocking: false,
          termId: term.id,
          category: term.category,
          canonical: term.canonical,
          matchedText: quoted,
          lineNumber: lineNumberAtOffset(text, absOffset),
          message: `「${term.canonical}」引述原话疑似漂移（仅作复核提示）`,
          suggestion: `请核对契约/法令原话是否应为「${phrase}」`,
        })
      }
    }
    searchFrom = anchorAt + Math.max(1, term.canonical.length)
  }
}

/**
 * 确定性权威词典三检纯函数（零 LLM、零写盘）。
 * - 词典为空或正文为空时直接返回 0 条 finding（零开销放行）；
 * - 仅显式 `forbiddenVariants` 命中返回 P0（blocking: true）；
 * - 近似变体与原话漂移一律返回 P2（blocking: false），绝不报 P0/P1、绝不阻断 accept。
 */
export function evaluateCanonicalTermGate(
  text: string,
  store: CanonicalTermsStore | null | undefined,
): CanonicalTermGateReport {
  if (!store || !Array.isArray(store.terms) || store.terms.length === 0 || !text.trim()) {
    return {
      verdict: "pass",
      findings: [],
      blockingFindings: [],
      advisoryFindings: [],
      checkedTermCount: 0,
    }
  }
  const normalized = normalizeCanonicalTermsStore(store)
  if (normalized.terms.length === 0) {
    return {
      verdict: "pass",
      findings: [],
      blockingFindings: [],
      advisoryFindings: [],
      checkedTermCount: 0,
    }
  }
  const allCanonicals = new Set(normalized.terms.map((t) => t.canonical))
  const findings: CanonicalTermFinding[] = []
  for (const term of normalized.terms) {
    collectForbiddenVariantFindings(text, term, findings)
    collectNearVariantFindings(text, term, allCanonicals, findings)
    collectVerbatimDriftFindings(text, term, findings)
  }
  const blockingFindings = findings.filter((f) => f.severity === "P0")
  const advisoryFindings = findings.filter((f) => f.severity !== "P0")
  const verdict: CanonicalTermGateReport["verdict"] =
    blockingFindings.length > 0 ? "fail" : advisoryFindings.length > 0 ? "warning" : "pass"
  return {
    verdict,
    findings,
    blockingFindings,
    advisoryFindings,
    checkedTermCount: normalized.terms.length,
  }
}

function mapBlockingFindingToReviewResult(finding: CanonicalTermFinding): NovelReviewResult {
  return {
    severity: "error",
    type: "consistency_mechanical",
    message: `[权威词典 ${finding.termId}] ${finding.message}`,
    evidence: `line=${finding.lineNumber}, forbidden=${finding.matchedText}, canonical=${finding.canonical}`,
    relatedMemory: CANONICAL_TERMS_FILE,
    suggestion: finding.suggestion,
  }
}

/**
 * 供 `unified-mechanical-gate.ts` 极简单行委托调用的只读守卫：
 * - 文件不存在或词典为空 → 0 条结果、零行为变化；
 * - JSON 损坏/I/O 错误 → 返回 `loadError`（按统一门控 Fail-Closed 语义）；
 * - 仅将用户显式 `forbiddenVariants` 命中映射为 P0 `consistency_mechanical` error；
 *   启发式近似变体/原话漂移保持 P2 提示，绝不进入 P0/P1、绝不阻断 accept。
 */
export async function runCanonicalTermsMechanicalGuard(
  projectPath: string,
  body: string,
  readFileText: (path: string) => Promise<string>,
  enabled = true,
): Promise<{
  p0ReviewResults: NovelReviewResult[]
  advisoryFindings: readonly CanonicalTermFinding[]
  loadError?: string
}> {
  if (!enabled) return { p0ReviewResults: [], advisoryFindings: [] }
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  if (!root) return { p0ReviewResults: [], advisoryFindings: [] }
  const filePath = `${root}/${CANONICAL_TERMS_FILE}`
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isDefaultMissingFileError(err)) {
      return { p0ReviewResults: [], advisoryFindings: [] }
    }
    const detail = toErrorMessage(err)
    logger.warn("canonical-terms", "failed to read canonical-terms.json", { filePath, error: detail })
    return { p0ReviewResults: [], advisoryFindings: [], loadError: detail }
  }
  if (!raw || !raw.trim()) return { p0ReviewResults: [], advisoryFindings: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""))
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("canonical-terms", "failed to parse canonical-terms.json", { filePath, error: detail })
    return { p0ReviewResults: [], advisoryFindings: [], loadError: detail }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      p0ReviewResults: [],
      advisoryFindings: [],
      loadError: `${CANONICAL_TERMS_FILE} 根节点必须为 JSON 对象`,
    }
  }
  const report = evaluateCanonicalTermGate(body, normalizeCanonicalTermsStore(parsed))
  return {
    p0ReviewResults: report.blockingFindings.map(mapBlockingFindingToReviewResult),
    advisoryFindings: report.advisoryFindings,
  }
}
