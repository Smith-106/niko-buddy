// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * unified-mechanical-gate.ts — API 与 MCP 共用的零 LLM、只读机械门控统一运行器（#171.1a）。
 *
 * 职责边界：
 * 1. 严格只读（零磁盘写），封装 MCP 7 守卫 + 合规原创度护栏统一协议，供 `mcp/mechanical-gate.ts`
 *    与 `novel/chapter/deep-chapter-review.ts` 共用，消除双轨漂移。
 * 2. 严守门控优先级 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`：
 *    - 任意 P0 error 必将 `blockingGate` 置为 `"consistency"`，不可被 P1/P2 翻转；
 *    - 仅 P1 error 时 `blockingGate` 为 `"anti_ai"`；
 *    - `quality.status` 恒为 `"pending"`，`verdict` 永不返回冒充语义审查通过的 `"pass"`。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  INVARIANTS_FILE,
  collectPriorInvariantHistory,
  evaluateDeclarativeInvariants,
  normalizeDeclarativeInvariantsConfig,
  type PriorChapterText,
} from "../canon/declarative-invariants"
import {
  evaluateSecrecyLocks as evaluateSecrecyLocksCore,
  isLockActiveAtChapter as isSecrecyLockActiveAtChapter,
  normalizeSecrecyLocksStore as normalizeSecrecyLocksStoreCore,
  SECRECY_LOCKS_FILE as SECRECY_LOCKS_FILE_PATH,
  type SecrecyLockRule as SecrecyLockRuleCore,
} from "../canon/secrecy-locks"
import { evaluateWorldBlueprintAxioms } from "../canon/world-constraint-gate"
import { extractChapterNumber, flattenMdFiles, isDraftChapterFile } from "../chapter/chapter-utils"
import { loadCharacterStates, type CharacterStateStore } from "../character/character-state"
import { sliceCharacterStateStoreAsOf } from "../character/character-state-slice"
import {
  COMPLIANCE_PLATFORMS,
  checkComplianceAndOriginality,
  type CompliancePlatform,
} from "../de-ai/compliance-originality-guard"
import { extractDeAiChapterBody, type DeAiDetectResult } from "../de-ai/de-ai-adapter"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import {
  evaluateBookRulesMechanicalPreflight,
  loadBookRulesReadOnly,
  type BookRules,
  type RuleFinding,
} from "../planning/book-rules"
import { evaluateSpatiotemporalContinuity } from "../planning/spatiotemporal-guard"
import { runCanonicalTermsMechanicalGuard } from "../planning/canonical-terms"
import { loadWorldBlueprintReadOnly, type WorldBlueprint } from "../planning/world-blueprint"
import {
  WORLD_TOPOLOGY_FILE,
  parseWorldTopologyRaw,
} from "../planning/world-topology"
import { runContinuityMechanicalPreflight, type NovelReviewResult } from "./review-adapter"
import { evaluateSocialAddressGate, type SocialAddressRule } from "./social-address-gate"
import {
  mapZeroFrameSeamToReviewResults,
  verifyZeroFrameSeam,
  type ZeroFrameSeamReport,
} from "./zero-frame-seam-verifier"

const CHAPTER_SUBDIRS = ["QM/chapters", "wiki/chapters", "chapters"] as const

const NON_MISSING_FILE_ERROR_RE =
  /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b|permission denied|access is denied|corrupt|invalid json|malformed json|json parse|failed to parse|unexpected token|unexpected end of json|syntaxerror/i

export interface UnifiedMechanicalGateGuards {
  readonly continuity?: boolean
  readonly bookRules?: boolean
  readonly worldBlueprint?: boolean
  readonly declarativeInvariants?: boolean
  readonly secrecyLocks?: boolean
  readonly spatiotemporal?: boolean
  readonly zeroFrameSeam?: boolean
  readonly complianceOriginality?: boolean
  readonly canonicalTerms?: boolean
  readonly socialAddress?: boolean
}

export interface UnifiedMechanicalGateIssue {
  priority: "P0" | "P1"
  gate: "consistency" | "anti_ai"
  severity: "error" | "warning" | "info"
  type: string
  message: string
  evidence: string
  suggestion: string
  continuityMeta?: NovelReviewResult["continuityMeta"]
}

export interface UnifiedMechanicalGateBucketSummary {
  priority: "P0" | "P1"
  status: "failed" | "warning" | "mechanical_passed_pending_semantic"
  verdict: "fail" | "warning" | "pending"
  errorCount: number
  warningCount: number
  infoCount: number
  issues: UnifiedMechanicalGateIssue[]
}

export interface UnifiedMechanicalQualityGateSummary {
  priority: "P2"
  status: "pending"
  verdict: "pending"
  note: string
}

export interface UnifiedMechanicalGateSummary {
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  blockingGate: "consistency" | "anti_ai" | null
  p0ErrorCount: number
  p0WarningCount: number
  p1ErrorCount: number
  p1WarningCount: number
  p2Status: "pending"
  nextAction: string
}

export interface UnifiedMechanicalGateInput {
  projectPath: string
  text: string
  chapterNumber?: number
  genre?: string
  characterNames?: readonly string[]
  platform?: CompliancePlatform
  customRedlines?: readonly string[]
  previousChapterContent?: string
  includeSeamCheck?: boolean
  /** 细粒度 7 守卫 + 合规原创度开关（全部默认 true）。 */
  guards?: UnifiedMechanicalGateGuards
  /** 调用方已预计算并希望并入统一门控的额外 P0 / P1 结果（如 world_sample / factCheck）。 */
  extraP0Results?: readonly NovelReviewResult[]
  extraP1Results?: readonly NovelReviewResult[]
  socialAddressRules?: readonly SocialAddressRule[]
  socialAddressContext?: "public" | "private"
}

export interface UnifiedMechanicalGateDeps {
  readFileText?: (path: string) => Promise<string>
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  runContinuityPreflight?: (
    projectPath: string,
    chapterNumber: number | undefined,
    options?: {
      chapterText?: string
      readOnly?: boolean
      includeNonBlockingAudit?: boolean
    },
  ) => Promise<NovelReviewResult[]>
  loadCharacterNames?: (projectPath: string) => Promise<string[]>
  /** 可选共享角色状态 Promise（避免默认路径重复读盘）。 */
  sharedCharStorePromise?: Promise<CharacterStateStore>
  /** 可选外部守卫评估器（供 MCP 复用带 mtime 缓存的只读实现）。 */
  evaluateDeclarativeInvariantsGuard?: (
    projectPath: string,
    body: string,
    chapterNumber: number | undefined,
    readFileText: (path: string) => Promise<string>,
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>,
  ) => Promise<{ reviewResults: NovelReviewResult[]; loadError?: string }>
  evaluateSecrecyLocksGuard?: (
    projectPath: string,
    body: string,
    chapterNumber: number | undefined,
    readFileText: (path: string) => Promise<string>,
  ) => Promise<{ reviewResults: NovelReviewResult[]; activeLocks: SecrecyLockRuleCore[]; loadError?: string }>
  evaluateSpatiotemporalGuard?: (
    projectPath: string,
    body: string,
    chapterNumber: number | undefined,
    readFileText: (path: string) => Promise<string>,
    options?: {
      listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
      characterStatesPromise?: Promise<CharacterStateStore | null>
    },
  ) => Promise<{ p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[]; loadError?: string }>
  evaluateZeroFrameSeamGuard?: (
    projectPath: string,
    body: string,
    chapterNumber: number | undefined,
    readFileText: (path: string) => Promise<string>,
    options?: {
      previousChapterContent?: string
      includeSeamCheck?: boolean
      knownCharacters?: readonly string[]
      activeSecrecyLocks?: readonly SecrecyLockRuleCore[]
      listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
    },
  ) => Promise<{
    report?: ZeroFrameSeamReport
    p0ReviewResults: NovelReviewResult[]
    p1ReviewResults: NovelReviewResult[]
  }>
}

export interface UnifiedMechanicalGateResult {
  body: string
  characterNames: string[]
  bookRulesLoad: Awaited<ReturnType<typeof loadBookRulesReadOnly>>
  bookRulesMetric: {
    loaded: boolean
    verdict: "comply" | "violate"
    findings: RuleFinding[]
    schemaErrors?: Awaited<ReturnType<typeof loadBookRulesReadOnly>>["schemaErrors"]
  }
  worldBlueprintLoad: Awaited<ReturnType<typeof loadWorldBlueprintReadOnly>>
  continuityResults: NovelReviewResult[]
  bookRulesReviewResults: NovelReviewResult[]
  worldBlueprintReviewResults: NovelReviewResult[]
  invariantsReviewResults: NovelReviewResult[]
  canonicalTermsReviewResults: NovelReviewResult[]
  socialAddressReviewResults: NovelReviewResult[]
  secrecyLocksReviewResults: NovelReviewResult[]
  spatiotemporalP0Results: NovelReviewResult[]
  spatiotemporalP1Results: NovelReviewResult[]
  zeroFrameSeamP0Results: NovelReviewResult[]
  zeroFrameSeamP1Results: NovelReviewResult[]
  complianceP0Results: NovelReviewResult[]
  complianceP1Results: NovelReviewResult[]
  loadFailures: NovelReviewResult[]
  zeroFrameSeam?: ZeroFrameSeamReport
  p0ReviewResults: NovelReviewResult[]
  p1ReviewResults: NovelReviewResult[]
  p0Issues: UnifiedMechanicalGateIssue[]
  p1Issues: UnifiedMechanicalGateIssue[]
  consistencyBucket: UnifiedMechanicalGateBucketSummary
  antiAiBucket: UnifiedMechanicalGateBucketSummary
  qualityGate: UnifiedMechanicalQualityGateSummary
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  blockingGate: "consistency" | "anti_ai" | null
  dedupedIssues: UnifiedMechanicalGateIssue[]
  summary: UnifiedMechanicalGateSummary
  enabledGuards: Required<Omit<UnifiedMechanicalGateGuards, "canonicalTerms" | "socialAddress">>
}

function severityRank(severity: "error" | "warning" | "info"): number {
  if (severity === "error") return 0
  if (severity === "warning") return 1
  return 2
}

function priorityRank(priority: "P0" | "P1"): number {
  return priority === "P0" ? 0 : 1
}

export function isStrictMissingFileError(err: unknown): boolean {
  if (err instanceof SyntaxError) return false
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : ""
  if (code && /^(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS)$/i.test(code)) return false
  if (NON_MISSING_FILE_ERROR_RE.test(toErrorMessage(err))) return false
  return isFileNotFoundError(err) || /\bNotFound\b/.test(toErrorMessage(err))
}

export function makeMechanicalLoadError(
  source: string,
  relatedMemory: string,
  detail: string,
): NovelReviewResult {
  return {
    severity: "error",
    type: "consistency_mechanical",
    message: `${source}加载失败（已按 Fail-Closed 阻断）：${detail}`,
    evidence: `mechanical_gate_load_error (${relatedMemory}): ${detail}`,
    relatedMemory,
    suggestion: `请检查并修复 ${relatedMemory} 的读取权限或 JSON 格式后重跑 gate.check_mechanical`,
  }
}

export function dedupeMechanicalIssues(
  issues: readonly UnifiedMechanicalGateIssue[],
): UnifiedMechanicalGateIssue[] {
  const sorted = [...issues].sort(
    (a, b) => priorityRank(a.priority) - priorityRank(b.priority) || severityRank(a.severity) - severityRank(b.severity),
  )
  const byKey = new Map<string, UnifiedMechanicalGateIssue>()
  const result: UnifiedMechanicalGateIssue[] = []
  for (const issue of sorted) {
    const key = `${issue.priority}\0${issue.gate}\0${issue.type}\0${(issue.message ?? "").trim()}\0${(issue.evidence ?? "").trim()}`
    const existing = byKey.get(key)
    if (!existing) {
      const cloned: UnifiedMechanicalGateIssue = { ...issue }
      byKey.set(key, cloned)
      result.push(cloned)
    } else if (!existing.continuityMeta && issue.continuityMeta) {
      existing.continuityMeta = issue.continuityMeta
    }
  }
  return result
}

export function resolveUnifiedMechanicalNextAction(
  verdict: UnifiedMechanicalGateSummary["verdict"],
  blockingGate: UnifiedMechanicalGateSummary["blockingGate"],
): string {
  if (blockingGate === "consistency") return "fix_p0_consistency_then_recheck"
  if (blockingGate === "anti_ai") return "fix_p1_anti_ai_then_recheck"
  if (verdict === "warning") return "review_warnings_then_semantic_review"
  return "proceed_to_p2_semantic_review"
}

export function summarizeMechanicalBucket(
  priority: "P0" | "P1",
  issues: readonly UnifiedMechanicalGateIssue[],
): UnifiedMechanicalGateBucketSummary {
  const sorted = [...issues].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
  const errorCount = sorted.filter((i) => i.severity === "error").length
  const warningCount = sorted.filter((i) => i.severity === "warning").length
  const infoCount = sorted.filter((i) => i.severity === "info").length
  const status: UnifiedMechanicalGateBucketSummary["status"] =
    errorCount > 0
      ? "failed"
      : warningCount > 0
        ? "warning"
        : "mechanical_passed_pending_semantic"
  const verdict: UnifiedMechanicalGateBucketSummary["verdict"] =
    errorCount > 0 ? "fail" : warningCount > 0 ? "warning" : "pending"
  return { priority, status, verdict, errorCount, warningCount, infoCount, issues: sorted }
}

export function summarizeUnifiedMechanicalBuckets(
  p0Issues: readonly UnifiedMechanicalGateIssue[],
  p1ReviewResults: readonly NovelReviewResult[],
): {
  consistencyBucket: UnifiedMechanicalGateBucketSummary
  antiAiBucket: UnifiedMechanicalGateBucketSummary
  qualityGate: UnifiedMechanicalQualityGateSummary
  blockingGate: "consistency" | "anti_ai" | null
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  dedupedIssues: UnifiedMechanicalGateIssue[]
  summary: UnifiedMechanicalGateSummary
  p1Issues: UnifiedMechanicalGateIssue[]
} {
  const p1Issues: UnifiedMechanicalGateIssue[] = p1ReviewResults.map((r) => ({
    priority: "P1",
    gate: "anti_ai",
    severity: r.severity,
    type: r.type,
    message: r.message,
    evidence: r.evidence,
    suggestion: r.suggestion,
  }))
  const consistencyBucket = summarizeMechanicalBucket("P0", p0Issues)
  const antiAiBucket = summarizeMechanicalBucket("P1", p1Issues)
  const qualityGate: UnifiedMechanicalQualityGateSummary = {
    priority: "P2",
    status: "pending",
    verdict: "pending",
    note: "质量门控 (P2) 需经语义审查评估；本次仅完成零 LLM 机械预检，未执行语义审查。",
  }
  const blockingGate: "consistency" | "anti_ai" | null =
    consistencyBucket.errorCount > 0
      ? "consistency"
      : antiAiBucket.errorCount > 0
        ? "anti_ai"
        : null
  const hasAnyWarning = consistencyBucket.warningCount > 0 || antiAiBucket.warningCount > 0
  const verdict: "fail" | "warning" | "mechanical_pass_pending_semantic" =
    blockingGate !== null ? "fail" : hasAnyWarning ? "warning" : "mechanical_pass_pending_semantic"
  const dedupedIssues = dedupeMechanicalIssues([...consistencyBucket.issues, ...antiAiBucket.issues])
  const summary: UnifiedMechanicalGateSummary = {
    verdict,
    blockingGate,
    p0ErrorCount: dedupedIssues.filter((i) => i.priority === "P0" && i.severity === "error").length,
    p0WarningCount: dedupedIssues.filter((i) => i.priority === "P0" && i.severity === "warning").length,
    p1ErrorCount: dedupedIssues.filter((i) => i.priority === "P1" && i.severity === "error").length,
    p1WarningCount: dedupedIssues.filter((i) => i.priority === "P1" && i.severity === "warning").length,
    p2Status: "pending",
    nextAction: resolveUnifiedMechanicalNextAction(verdict, blockingGate),
  }
  return {
    consistencyBucket,
    antiAiBucket,
    qualityGate,
    blockingGate,
    verdict,
    dedupedIssues,
    summary,
    p1Issues,
  }
}

export function resolveBookRulesGateMetric(
  bookRulesLoad: Awaited<ReturnType<typeof loadBookRulesReadOnly>>,
  bookRulesValidation: ReturnType<typeof evaluateBookRulesMechanicalPreflight>["validation"],
): UnifiedMechanicalGateResult["bookRulesMetric"] {
  const hasSchemaErrors = (bookRulesLoad.schemaErrors?.length ?? 0) > 0
  const hasLoadError = Boolean(bookRulesLoad.loadError)
  return {
    loaded: bookRulesLoad.loaded,
    verdict: bookRulesValidation.verdict === "violate" || hasSchemaErrors || hasLoadError ? "violate" : "comply",
    findings: bookRulesValidation.findings,
    ...(hasSchemaErrors ? { schemaErrors: bookRulesLoad.schemaErrors } : {}),
  }
}

export function applyDeAiStructuralSignals(
  deAiDetection: DeAiDetectResult,
  p1ReviewResults: NovelReviewResult[],
): void {
  const { tierAudit, repeatedOpenings = [], distanceRepetitions = [] } = deAiDetection
  if (tierAudit && (tierAudit.tier1a.hitCount > 0 || tierAudit.combinedWeightedScore >= 3)) {
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `分级去 AI 味子分警告: ${tierAudit.summary}`,
      evidence: `tier1a=${tierAudit.tier1a.hitCount}(${tierAudit.tier1a.subscore}), tier1b=${tierAudit.tier1b.hitCount}(${tierAudit.tier1b.subscore}), weighted=${tierAudit.combinedWeightedScore}`,
      relatedMemory: "",
      suggestion: "优先清理 Tier-1A 高频 AI 指纹词，并适度精简 Tier-1B 装饰性长句",
    })
  }
  if (repeatedOpenings.length > 0) {
    const top = repeatedOpenings.slice(0, 3)
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `同章段首重复 (H11): ${top.map((h) => `「${h.opening}」×${h.count}（第${h.paragraphs.join("、")}段）`).join("；")}`,
      evidence: JSON.stringify(top),
      relatedMemory: "",
      suggestion: "改写同章高频相似段落开头，避免连续或跨段采用相同句式起手",
    })
  }
  if (distanceRepetitions.length > 0) {
    const top = distanceRepetitions.slice(0, 3)
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `跨段远距句式重复 (X20): ${top.map((h) => `「${h.phrase}」×${h.count}（跨${h.maxParaGap}段：第${h.paragraphs.join("、")}段）`).join("；")}`,
      evidence: JSON.stringify(top),
      relatedMemory: "",
      suggestion: "替换远距复现的固定句式或意象短语，保持段落间表达差异",
    })
  }
}

export function buildDeAiSummaryFields(deAiDetection: DeAiDetectResult): {
  tier1aHits: number
  tier1bHits: number
  tier1ABWeightedScore: number
  repeatedOpeningCount: number
  distanceRepetitionCount: number
} {
  return {
    tier1aHits: deAiDetection.tierAudit?.tier1a.hitCount ?? 0,
    tier1bHits: deAiDetection.tierAudit?.tier1b.hitCount ?? 0,
    tier1ABWeightedScore: deAiDetection.tierAudit?.combinedWeightedScore ?? 0,
    repeatedOpeningCount: deAiDetection.repeatedOpenings?.length ?? 0,
    distanceRepetitionCount: deAiDetection.distanceRepetitions?.length ?? 0,
  }
}

export function buildDeAiSignalsMetric(deAiDetection: DeAiDetectResult): {
  tierAudit?: DeAiDetectResult["tierAudit"]
  repeatedOpenings: NonNullable<DeAiDetectResult["repeatedOpenings"]>
  distanceRepetitions: NonNullable<DeAiDetectResult["distanceRepetitions"]>
} {
  return {
    ...(deAiDetection.tierAudit ? { tierAudit: deAiDetection.tierAudit } : {}),
    repeatedOpenings: deAiDetection.repeatedOpenings ?? [],
    distanceRepetitions: deAiDetection.distanceRepetitions ?? [],
  }
}

async function listFormalChaptersFallback(
  projectPath: string,
): Promise<Array<{ name: string; path: string }>> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const results = await Promise.all(
    CHAPTER_SUBDIRS.map(async (subdir) => {
      try {
        return flattenMdFiles(await listDirectory(`${root}/${subdir}`))
      } catch (err) {
        if (!isStrictMissingFileError(err)) {
          logger.warn("unified-mechanical-gate", "listFormalChaptersFallback skipped dir", {
            dir: `${root}/${subdir}`,
            error: toErrorMessage(err),
          })
        }
        return []
      }
    }),
  )
  const seen = new Set<string>()
  const merged: Array<{ name: string; path: string }> = []
  for (const list of results) {
    for (const item of list) {
      const key = normalizePath(item.path)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
  }
  return merged
}

function isResourceLedgerShape(raw: unknown): raw is ResourceLedgerStore {
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as ResourceLedgerStore).entries))
}

async function loadOptionalResourceLedger(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<ResourceLedgerStore | undefined> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  for (const [path, extract] of [
    [`${root}/.novel/ledgers-store.json`, (p: unknown) => (p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>).resourceLedger : undefined)],
    [`${root}/.novel/resource-ledger.json`, (p: unknown) => p],
  ] as const) {
    try {
      const raw = await readFileText(path)
      if (!raw?.trim()) continue
      const candidate = extract(JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown)
      if (isResourceLedgerShape(candidate)) return candidate
    } catch (err) {
      if (!isStrictMissingFileError(err)) {
        logger.warn("unified-mechanical-gate", "optional resource ledger skipped", { path, error: toErrorMessage(err) })
      }
    }
  }
  return undefined
}

async function readOptionalGuardConfig<T>(
  filePath: string,
  label: string,
  readFileText: (path: string) => Promise<string>,
  parse: (raw: string) => { value?: T; loadError?: string },
): Promise<{ value?: T; loadError?: string }> {
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isStrictMissingFileError(err)) return {}
    const detail = toErrorMessage(err)
    logger.warn("unified-mechanical-gate", `failed to read ${label}`, { filePath, error: detail })
    return { loadError: detail }
  }
  try {
    return parse(raw)
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("unified-mechanical-gate", `failed to parse ${label}`, { filePath, error: detail })
    return { loadError: detail }
  }
}

function parseOptionalJsonObject<T>(
  raw: string,
  relPath: string,
  normalize: (parsed: unknown) => T,
): { value?: T; loadError?: string } {
  if (!raw?.trim()) return {}
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { loadError: `${relPath} 根节点必须为 JSON 对象` }
  }
  return { value: normalize(parsed) }
}

async function loadPriorChaptersForInvariants(
  projectPath: string,
  chapterNumber: number,
  readFileText: (path: string) => Promise<string>,
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>,
): Promise<PriorChapterText[]> {
  const files = await (listChapters ?? listFormalChaptersFallback)(projectPath).catch((err) => {
    logger.warn("unified-mechanical-gate", "listChapters failed for declarative invariants history", {
      error: toErrorMessage(err),
    })
    return []
  })
  const priorChapters: PriorChapterText[] = []
  for (const file of files) {
    if (isDraftChapterFile(file.name)) continue
    const num = extractChapterNumber(file.name)
    if (num === null || num < 1 || num >= chapterNumber) continue
    try {
      const text = await readFileText(file.path)
      const extracted = extractDeAiChapterBody(text)
      priorChapters.push({ chapterNumber: num, text: extracted.trim() ? extracted : text })
    } catch (err) {
      logger.warn("unified-mechanical-gate", "prior chapter read skipped for invariants", {
        chapterNumber: num,
        error: toErrorMessage(err),
      })
    }
  }
  priorChapters.sort((a, b) => a.chapterNumber - b.chapterNumber)
  return priorChapters
}

async function defaultEvaluateDeclarativeInvariantsGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>,
): Promise<{ reviewResults: NovelReviewResult[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const loaded = await readOptionalGuardConfig(
    `${root}/${INVARIANTS_FILE}`,
    "declarative invariants",
    readFileText,
    (raw) => parseOptionalJsonObject(raw, INVARIANTS_FILE, normalizeDeclarativeInvariantsConfig),
  )
  if (loaded.loadError) return { reviewResults: [], loadError: loaded.loadError }
  const config = loaded.value
  if (!config) return { reviewResults: [] }

  let priorMetricValues: Record<string, number> | undefined
  let priorTriggerChapters: Record<string, number> | undefined
  const needsHistory =
    chapterNumber !== undefined
    && chapterNumber > 1
    && (config.monotonicBoundRules.some((r) => Boolean(r.monotonic)) || config.cooldownRules.length > 0)
  if (needsHistory) {
    const priorChapters = await loadPriorChaptersForInvariants(projectPath, chapterNumber, readFileText, listChapters)
    const history = collectPriorInvariantHistory(priorChapters, config, chapterNumber)
    priorMetricValues = history.priorMetricValues
    priorTriggerChapters = history.priorTriggerChapters
  }
  const needsLedger = config.loadoutSlotRules?.some((r) => r.enforceCarriedState !== false) ?? false
  const resourceLedger = needsLedger ? await loadOptionalResourceLedger(projectPath, readFileText) : undefined
  const report = evaluateDeclarativeInvariants({
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    text: body,
    config,
    ...(priorMetricValues ? { priorMetricValues } : {}),
    ...(priorTriggerChapters ? { priorTriggerChapters } : {}),
    ...(resourceLedger ? { resourceLedger } : {}),
  })
  return {
    reviewResults: report.findings.map((f) => ({
      severity: f.severity === "P0" ? "error" : "warning",
      type: "consistency_mechanical",
      message: `[不变量 ${f.ruleId}] ${f.message}`,
      evidence: f.evidence ?? f.ruleId,
      relatedMemory: INVARIANTS_FILE,
      suggestion: f.severity === "P0"
        ? "违反项目声明式硬不变量（守恒/单调/冷却/章节区间禁词/装配槽位/资金池隔离/多币种汇率），请修正正文或显式记录变更"
        : "触发声明式不变量提示，请核对章节设定与数值一致性",
    })),
  }
}

async function defaultEvaluateSecrecyLocksGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
): Promise<{ reviewResults: NovelReviewResult[]; activeLocks: SecrecyLockRuleCore[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const loaded = await readOptionalGuardConfig(
    `${root}/${SECRECY_LOCKS_FILE_PATH}`,
    "secrecy locks",
    readFileText,
    (raw) => parseOptionalJsonObject(raw, SECRECY_LOCKS_FILE_PATH, normalizeSecrecyLocksStoreCore),
  )
  if (loaded.loadError) return { reviewResults: [], activeLocks: [], loadError: loaded.loadError }
  const store = loaded.value
  if (!store || store.locks.length === 0 || chapterNumber === undefined) {
    return { reviewResults: [], activeLocks: [] }
  }
  const activeLocks = store.locks.filter((lock) => isSecrecyLockActiveAtChapter(lock, chapterNumber))
  const report = evaluateSecrecyLocksCore({ chapterNumber, text: body, store })
  return {
    activeLocks,
    reviewResults: report.findings.map((f) => ({
      severity: f.severity === "P0" ? "error" : "warning",
      type: "consistency_mechanical",
      message: `[保密锁 ${f.secretId}] ${f.message}`,
      evidence: `scene=${f.sceneIndex}, line=${f.lineNumber}, witness=${f.witness}, lexeme=${f.matchedLexeme}`,
      relatedMemory: SECRECY_LOCKS_FILE_PATH,
      suggestion: f.severity === "P0"
        ? "疑似向禁知见证人泄露未解锁秘密，请调整场景对话/视角或先满足解锁条件（需审校复核确认）"
        : "触发信息差保密锁提示，请核对角色视角与已知信息边界",
    })),
  }
}

async function resolvePreviousCharacterLocations(
  chapterNumber: number,
  characterStatesPromise?: Promise<CharacterStateStore | null>,
): Promise<Record<string, string>> {
  const previousCharacterLocations: Record<string, string> = {}
  if (chapterNumber <= 1 || !characterStatesPromise) return previousCharacterLocations
  const store = await characterStatesPromise.catch((err) => {
    if (!isStrictMissingFileError(err)) {
      logger.warn("unified-mechanical-gate", "characterStatesPromise failed for spatiotemporal guard", {
        error: toErrorMessage(err),
      })
    }
    return null
  })
  if (!store || !Array.isArray(store.characters)) return previousCharacterLocations
  const sliced = sliceCharacterStateStoreAsOf(store, chapterNumber - 1).store
  for (const ch of sliced.characters) {
    if (ch.characterName.trim() && ch.currentLocation.trim()) {
      previousCharacterLocations[ch.characterName.trim()] = ch.currentLocation.trim()
    }
  }
  return previousCharacterLocations
}

function mapSpatiotemporalIssues(
  issues: ReturnType<typeof evaluateSpatiotemporalContinuity>["issues"],
): { p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[] } {
  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []
  for (const issue of issues) {
    const mapped: NovelReviewResult = {
      severity: issue.severity === "p0" ? "error" : issue.severity === "p1" ? "warning" : "info",
      type: "consistency_mechanical",
      message: `[时空连续性 ${issue.code}] ${issue.message}`,
      evidence: `line=${issue.line ?? 0}, character=${issue.character ?? ""}, from=${issue.from ?? ""}, to=${issue.to ?? ""}`,
      relatedMemory: WORLD_TOPOLOGY_FILE,
      suggestion: issue.severity === "p0"
        ? "存在时空/地理可达性或伤势恢复硬冲突，请修正行程耗时、时间锚点或角色伤势恢复周期"
        : "触发时空连续性提示，请核对章节时间推移与地理/伤势衔接",
    }
    if (issue.severity === "p0") p0ReviewResults.push(mapped)
    else p1ReviewResults.push(mapped)
  }
  return { p0ReviewResults, p1ReviewResults }
}

async function defaultEvaluateSpatiotemporalGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  options?: {
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
    characterStatesPromise?: Promise<CharacterStateStore | null>
  },
): Promise<{ p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const loaded = await readOptionalGuardConfig(
    `${root}/${WORLD_TOPOLOGY_FILE}`,
    "world topology",
    readFileText,
    (raw) => ({ value: parseWorldTopologyRaw(raw) }),
  )
  if (loaded.loadError) return { p0ReviewResults: [], p1ReviewResults: [], loadError: loaded.loadError }
  const topology = loaded.value
  if (!topology || chapterNumber === undefined || (topology.locations.length === 0 && topology.injuryDebuffs.length === 0)) {
    return { p0ReviewResults: [], p1ReviewResults: [] }
  }
  const previousCharacterLocations = await resolvePreviousCharacterLocations(
    chapterNumber,
    options?.characterStatesPromise,
  )
  const report = evaluateSpatiotemporalContinuity({
    chapterNumber,
    content: body,
    topology,
    ...(Object.keys(previousCharacterLocations).length > 0 ? { previousCharacterLocations } : {}),
  })
  return mapSpatiotemporalIssues(report.issues)
}

async function defaultEvaluateZeroFrameSeamGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  options?: {
    previousChapterContent?: string
    includeSeamCheck?: boolean
    knownCharacters?: readonly string[]
    activeSecrecyLocks?: readonly SecrecyLockRuleCore[]
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  },
): Promise<{
  report?: ZeroFrameSeamReport
  p0ReviewResults: NovelReviewResult[]
  p1ReviewResults: NovelReviewResult[]
}> {
  if (options?.includeSeamCheck === false) return { p0ReviewResults: [], p1ReviewResults: [] }
  let prevText = options?.previousChapterContent?.trim() ? options.previousChapterContent : undefined
  if (!prevText && chapterNumber !== undefined && chapterNumber > 1) {
    const prevChapter = chapterNumber - 1
    try {
      const files = await (options?.listChapters ?? listFormalChaptersFallback)(projectPath)
      const prevFile = files.find((f) => !isDraftChapterFile(f.name) && extractChapterNumber(f.name) === prevChapter)
      if (prevFile) {
        const raw = await readFileText(prevFile.path)
        const extracted = extractDeAiChapterBody(raw)
        prevText = extracted.trim() ? extracted : raw
      }
    } catch (err) {
      if (!isStrictMissingFileError(err)) {
        logger.warn("unified-mechanical-gate", "previous chapter read skipped for zero-frame seam", {
          chapterNumber: prevChapter,
          error: toErrorMessage(err),
        })
      }
    }
  }
  if (!prevText?.trim()) return { p0ReviewResults: [], p1ReviewResults: [] }
  const report = verifyZeroFrameSeam({
    previousChapterText: prevText,
    currentChapterText: body,
    ...(chapterNumber !== undefined && chapterNumber > 1 ? { previousChapterNumber: chapterNumber - 1 } : {}),
    ...(chapterNumber !== undefined ? { currentChapterNumber: chapterNumber } : {}),
    ...(options?.knownCharacters ? { knownCharacters: options.knownCharacters } : {}),
    ...(options?.activeSecrecyLocks ? { activeSecrecyLocks: options.activeSecrecyLocks } : {}),
  })
  const { p0ReviewResults, p1ReviewResults } = mapZeroFrameSeamToReviewResults(report)
  return { report, p0ReviewResults, p1ReviewResults }
}

function evaluateComplianceGuard(
  body: string,
  genre: string | undefined,
  platform: CompliancePlatform | undefined,
  customRedlines: readonly string[] | undefined,
): { p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[] } {
  const validPlatform = platform && (COMPLIANCE_PLATFORMS as readonly string[]).includes(platform) ? platform : undefined
  const report = checkComplianceAndOriginality(body, {
    ...(genre ? { genre } : {}),
    ...(validPlatform ? { platform: validPlatform } : {}),
    ...(customRedlines && customRedlines.length > 0 ? { customRedlines: [...customRedlines] } : {}),
  })
  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []
  for (const hit of report.complianceHits) {
    if (hit.tier === "hard_redline") {
      p0ReviewResults.push({
        severity: "error",
        type: "compliance_redline",
        message: `[合规红线 ${hit.ruleId}] ${hit.reason}`,
        evidence: `line=${hit.lineNumber}, matched=${hit.matchedText}`,
        relatedMemory: "",
        suggestion: hit.substitutes[0] ?? "删除或架空改写触发平台绝对红线的表述",
      })
    } else {
      p1ReviewResults.push({
        severity: hit.severity === "p2" ? "info" : "warning",
        type: "compliance_warning",
        message: `[合规预警 ${hit.ruleId}] ${hit.reason}`,
        evidence: `line=${hit.lineNumber}, matched=${hit.matchedText}`,
        relatedMemory: "",
        suggestion: hit.substitutes.length > 0
          ? `建议雅化替换为：${hit.substitutes.slice(0, 3).join(" / ")}`
          : "请复核语境并雅化措辞以降低平台机审风险",
      })
    }
  }
  for (const cliche of report.clicheHits) {
    p1ReviewResults.push({
      severity: "info",
      type: "originality_cliche",
      message: `[原创度提示 ${cliche.skeletonId}] 疑似命中高频套路骨架「${cliche.name}」`,
      evidence: `line=${cliche.lineNumber}, matched=${cliche.matchedText}`,
      relatedMemory: "",
      suggestion: cliche.rewriteAngle,
    })
  }
  return { p0ReviewResults, p1ReviewResults }
}

function resolveEnabledGuards(guards?: UnifiedMechanicalGateGuards): Required<Omit<UnifiedMechanicalGateGuards, "canonicalTerms" | "socialAddress">> {
  return {
    continuity: guards?.continuity !== false,
    bookRules: guards?.bookRules !== false,
    worldBlueprint: guards?.worldBlueprint !== false,
    declarativeInvariants: guards?.declarativeInvariants !== false,
    secrecyLocks: guards?.secrecyLocks !== false,
    spatiotemporal: guards?.spatiotemporal !== false,
    zeroFrameSeam: guards?.zeroFrameSeam !== false,
    complianceOriginality: guards?.complianceOriginality !== false,
  }
}

function emptyBookRulesLoad(): Awaited<ReturnType<typeof loadBookRulesReadOnly>> {
  return {
    rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } as BookRules,
    loaded: false,
  }
}

function evaluateWorldBlueprintP0(
  blueprint: WorldBlueprint | null,
  body: string,
  chapterNumber: number | undefined,
): NovelReviewResult[] {
  const out: NovelReviewResult[] = []
  try {
    for (const f of evaluateWorldBlueprintAxioms({ text: body, blueprint, chapterNumber })) {
      out.push({
        severity: f.severity,
        type: "consistency_mechanical",
        message: f.message,
        evidence: f.evidence ?? f.ruleId,
        relatedMemory: ".novel/world-blueprint.json",
        suggestion: f.severity === "error"
          ? "违反世界观宪法硬约束，请修改正文使其满足世界宪法公理"
          : "触发世界观宪法软约束提示，请核对世界宪法设定一致性",
      })
    }
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("unified-mechanical-gate", "evaluateWorldBlueprintAxioms failed (fail-closed)", { error: detail })
    out.push(makeMechanicalLoadError("世界观蓝图宪法", ".novel/world-blueprint.json", detail))
  }
  return out
}

function resolveSharedCharStorePromise(
  input: UnifiedMechanicalGateInput,
  depsOverrides?: UnifiedMechanicalGateDeps,
): Promise<CharacterStateStore> | undefined {
  if (depsOverrides?.sharedCharStorePromise) return depsOverrides.sharedCharStorePromise
  if (
    input.characterNames === undefined
    && depsOverrides?.loadCharacterNames === undefined
    && depsOverrides?.runContinuityPreflight === undefined
  ) {
    return loadCharacterStates(input.projectPath)
  }
  return undefined
}

function runContinuityGuardLoad(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  sharedCharStorePromise: Promise<CharacterStateStore> | undefined,
  depsOverrides?: UnifiedMechanicalGateDeps,
): Promise<NovelReviewResult[]> {
  if (sharedCharStorePromise && !depsOverrides?.runContinuityPreflight) {
    return runContinuityMechanicalPreflight(projectPath, chapterNumber, {
      chapterText: body,
      readOnly: true,
      includeNonBlockingAudit: true,
      prefetchedSources: { characterStates: sharedCharStorePromise },
    })
  }
  const runner = depsOverrides?.runContinuityPreflight ?? runContinuityMechanicalPreflight
  return runner(projectPath, chapterNumber, {
    chapterText: body,
    readOnly: true,
    includeNonBlockingAudit: true,
  })
}

function extractTrimmedCharacterNames(store: CharacterStateStore): string[] {
  return (store.characters ?? []).map((c) => c.characterName.trim()).filter((n) => n.length > 0)
}

function resolveUnifiedGateCharacterNames(
  input: UnifiedMechanicalGateInput,
  sharedCharStorePromise: Promise<CharacterStateStore> | undefined,
  depsOverrides: UnifiedMechanicalGateDeps | undefined,
  loadFailures: NovelReviewResult[],
): Promise<string[]> {
  if (input.characterNames !== undefined) {
    return Promise.resolve([...input.characterNames].map((n) => n.trim()).filter((n) => n.length > 0))
  }
  let promise: Promise<string[]>
  if (sharedCharStorePromise) {
    promise = sharedCharStorePromise.then(extractTrimmedCharacterNames)
  } else if (depsOverrides?.loadCharacterNames) {
    promise = depsOverrides.loadCharacterNames(input.projectPath)
  } else {
    promise = loadCharacterStates(input.projectPath).then(extractTrimmedCharacterNames)
  }
  return promise.catch((err) => {
    if (!isStrictMissingFileError(err)) {
      const detail = toErrorMessage(err)
      logger.warn("unified-mechanical-gate", "loadCharacterNames failed (fail-closed)", { error: detail })
      loadFailures.push(makeMechanicalLoadError("角色状态文件", ".novel/character-states.json", detail))
    }
    return [] as string[]
  })
}

function collectGuardLoadFailures(
  loads: {
    bookRulesLoad: { loadError?: string }
    worldBlueprintLoad: { loadError?: string }
    invariantsLoad: { loadError?: string }
    secrecyLocksLoad: { loadError?: string }
    spatiotemporalLoad: { loadError?: string }
    canonicalTermsLoad: { loadError?: string }
  },
  loadFailures: NovelReviewResult[],
): void {
  const entries: ReadonlyArray<readonly [string, string, string | undefined]> = [
    ["书籍治理规则文件", ".novel/book-rules.json", loads.bookRulesLoad.loadError],
    ["世界观蓝图文件", ".novel/world-blueprint.json", loads.worldBlueprintLoad.loadError],
    ["声明式不变量文件", ".novel/invariants.json", loads.invariantsLoad.loadError],
    ["信息差保密锁文件", ".novel/secrecy-locks.json", loads.secrecyLocksLoad.loadError],
    ["世界地理拓扑文件", ".novel/world-topology.json", loads.spatiotemporalLoad.loadError],
    ["权威词典文件", ".novel/canonical-terms.json", loads.canonicalTermsLoad.loadError],
  ]
  for (const [source, relatedMemory, loadError] of entries) {
    if (loadError) loadFailures.push(makeMechanicalLoadError(source, relatedMemory, loadError))
  }
}

async function loadUnifiedGateGuards(params: {
  input: UnifiedMechanicalGateInput
  body: string
  chapterNumber: number | undefined
  enabledGuards: Required<Omit<UnifiedMechanicalGateGuards, "canonicalTerms" | "socialAddress">>
  readFileText: (path: string) => Promise<string>
  depsOverrides?: UnifiedMechanicalGateDeps
}) {
  const { input, body, chapterNumber, enabledGuards, readFileText, depsOverrides } = params
  const listChapters = depsOverrides?.listChapters
  const loadFailures: NovelReviewResult[] = []
  const sharedCharStorePromise = resolveSharedCharStorePromise(input, depsOverrides)
  const invariantsEval = depsOverrides?.evaluateDeclarativeInvariantsGuard ?? defaultEvaluateDeclarativeInvariantsGuard
  const secrecyEval = depsOverrides?.evaluateSecrecyLocksGuard ?? defaultEvaluateSecrecyLocksGuard
  const spatioEval = depsOverrides?.evaluateSpatiotemporalGuard ?? defaultEvaluateSpatiotemporalGuard
  const seamEval = depsOverrides?.evaluateZeroFrameSeamGuard ?? defaultEvaluateZeroFrameSeamGuard

  const [continuityResults, bookRulesLoad, worldBlueprintLoad, invariantsLoad, secrecyLocksLoad, spatiotemporalLoad, characterNames, canonicalTermsLoad] =
    await Promise.all([
      enabledGuards.continuity
        ? runContinuityGuardLoad(input.projectPath, body, chapterNumber, sharedCharStorePromise, depsOverrides)
        : Promise.resolve([] as NovelReviewResult[]),
      enabledGuards.bookRules
        ? loadBookRulesReadOnly(input.projectPath, readFileText, { failOnCorrupt: true })
        : Promise.resolve(emptyBookRulesLoad()),
      enabledGuards.worldBlueprint
        ? loadWorldBlueprintReadOnly(input.projectPath, readFileText, { failOnCorrupt: true })
        : Promise.resolve({ blueprint: null, loaded: false } as Awaited<ReturnType<typeof loadWorldBlueprintReadOnly>>),
      enabledGuards.declarativeInvariants
        ? invariantsEval(input.projectPath, body, chapterNumber, readFileText, listChapters)
        : Promise.resolve({ reviewResults: [] as NovelReviewResult[], loadError: undefined as string | undefined }),
      enabledGuards.secrecyLocks
        ? secrecyEval(input.projectPath, body, chapterNumber, readFileText)
        : Promise.resolve({ reviewResults: [] as NovelReviewResult[], activeLocks: [] as SecrecyLockRuleCore[], loadError: undefined as string | undefined }),
      enabledGuards.spatiotemporal
        ? spatioEval(input.projectPath, body, chapterNumber, readFileText, {
            listChapters,
            characterStatesPromise: sharedCharStorePromise,
          })
        : Promise.resolve({ p0ReviewResults: [] as NovelReviewResult[], p1ReviewResults: [] as NovelReviewResult[], loadError: undefined as string | undefined }),
      resolveUnifiedGateCharacterNames(input, sharedCharStorePromise, depsOverrides, loadFailures),
      runCanonicalTermsMechanicalGuard(input.projectPath, body, readFileText, input.guards?.canonicalTerms !== false),
    ])

  collectGuardLoadFailures(
    { bookRulesLoad, worldBlueprintLoad, invariantsLoad, secrecyLocksLoad, spatiotemporalLoad, canonicalTermsLoad },
    loadFailures,
  )

  const zeroFrameSeamLoad = enabledGuards.zeroFrameSeam && input.includeSeamCheck !== false
    ? await seamEval(input.projectPath, body, chapterNumber, readFileText, {
        previousChapterContent: input.previousChapterContent,
        includeSeamCheck: input.includeSeamCheck,
        knownCharacters: characterNames,
        activeSecrecyLocks: secrecyLocksLoad.activeLocks,
        listChapters,
      })
    : { p0ReviewResults: [] as NovelReviewResult[], p1ReviewResults: [] as NovelReviewResult[] }

  return {
    continuityResults,
    bookRulesLoad,
    worldBlueprintLoad,
    invariantsLoad,
    canonicalTermsLoad,
    secrecyLocksLoad,
    spatiotemporalLoad,
    zeroFrameSeamLoad,
    characterNames,
    loadFailures,
  }
}

/**
 * 统一只读 7 守卫机械门控运行器（API 深度审稿 + MCP `gate.check_mechanical` 共享内核）。
 * 零 LLM、零写盘，严守 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`。
 */
export async function runUnifiedMechanicalGate(
  input: UnifiedMechanicalGateInput,
  depsOverrides?: UnifiedMechanicalGateDeps,
): Promise<UnifiedMechanicalGateResult> {
  const readFileText = depsOverrides?.readFileText ?? ((path: string) => readFile(path))
  const enabledGuards = resolveEnabledGuards(input.guards)
  const rawText = input.text ?? ""
  const extracted = extractDeAiChapterBody(rawText)
  const body = extracted.trim().length > 0 ? extracted : rawText
  const chapterNumber =
    typeof input.chapterNumber === "number" && Number.isInteger(input.chapterNumber) && input.chapterNumber >= 1
      ? input.chapterNumber
      : undefined
  const loaded = await loadUnifiedGateGuards({ input, body, chapterNumber, enabledGuards, readFileText, depsOverrides })

  const { validation: bookRulesValidation, reviewResults: bookRulesReviewResults } = enabledGuards.bookRules
    ? evaluateBookRulesMechanicalPreflight(
        loaded.bookRulesLoad.rules,
        body,
        loaded.characterNames,
        loaded.bookRulesLoad.loaded,
        loaded.bookRulesLoad.schemaErrors,
        chapterNumber,
      )
    : { validation: { verdict: "comply" as const, findings: [] as RuleFinding[] }, reviewResults: [] as NovelReviewResult[] }
  const bookRulesMetric = resolveBookRulesGateMetric(loaded.bookRulesLoad, bookRulesValidation)
  const worldBlueprintReviewResults = enabledGuards.worldBlueprint
    ? evaluateWorldBlueprintP0(loaded.worldBlueprintLoad.blueprint, body, chapterNumber)
    : []
  const complianceOutcome = enabledGuards.complianceOriginality
    ? evaluateComplianceGuard(body, input.genre, input.platform, input.customRedlines)
    : { p0ReviewResults: [] as NovelReviewResult[], p1ReviewResults: [] as NovelReviewResult[] }
  const socialAddressOutcome = evaluateSocialAddressGate({ text: body, rules: input.socialAddressRules, chapterNumber, sceneContext: input.socialAddressContext, knownCharacters: loaded.characterNames, enabled: input.guards?.socialAddress })

  const p0ReviewResults: NovelReviewResult[] = [
    ...loaded.continuityResults,
    ...loaded.loadFailures,
    ...loaded.invariantsLoad.reviewResults,
    ...loaded.canonicalTermsLoad.p0ReviewResults,
    ...socialAddressOutcome.p0ReviewResults,
    ...loaded.secrecyLocksLoad.reviewResults,
    ...loaded.spatiotemporalLoad.p0ReviewResults,
    ...loaded.zeroFrameSeamLoad.p0ReviewResults,
    ...bookRulesReviewResults,
    ...worldBlueprintReviewResults,
    ...complianceOutcome.p0ReviewResults,
    ...(input.extraP0Results ?? []),
  ]
  const p1ReviewResults: NovelReviewResult[] = [
    ...loaded.spatiotemporalLoad.p1ReviewResults,
    ...loaded.zeroFrameSeamLoad.p1ReviewResults,
    ...complianceOutcome.p1ReviewResults,
    ...socialAddressOutcome.p1ReviewResults,
    ...(input.extraP1Results ?? []),
  ]
  const p0Issues: UnifiedMechanicalGateIssue[] = p0ReviewResults.map((r) => ({
    priority: "P0",
    gate: "consistency",
    severity: r.severity,
    type: r.type,
    message: r.message,
    evidence: r.evidence,
    suggestion: r.suggestion,
    ...(r.continuityMeta ? { continuityMeta: r.continuityMeta } : {}),
  }))

  const buckets = summarizeUnifiedMechanicalBuckets(p0Issues, p1ReviewResults)
  return {
    body,
    characterNames: loaded.characterNames,
    bookRulesLoad: loaded.bookRulesLoad,
    bookRulesMetric,
    worldBlueprintLoad: loaded.worldBlueprintLoad,
    continuityResults: loaded.continuityResults,
    bookRulesReviewResults,
    worldBlueprintReviewResults,
    invariantsReviewResults: loaded.invariantsLoad.reviewResults,
    canonicalTermsReviewResults: loaded.canonicalTermsLoad.p0ReviewResults,
    socialAddressReviewResults: socialAddressOutcome.allReviewResults,
    secrecyLocksReviewResults: loaded.secrecyLocksLoad.reviewResults,
    spatiotemporalP0Results: loaded.spatiotemporalLoad.p0ReviewResults,
    spatiotemporalP1Results: loaded.spatiotemporalLoad.p1ReviewResults,
    zeroFrameSeamP0Results: loaded.zeroFrameSeamLoad.p0ReviewResults,
    zeroFrameSeamP1Results: loaded.zeroFrameSeamLoad.p1ReviewResults,
    complianceP0Results: complianceOutcome.p0ReviewResults,
    complianceP1Results: complianceOutcome.p1ReviewResults,
    loadFailures: loaded.loadFailures,
    zeroFrameSeam: loaded.zeroFrameSeamLoad.report,
    p0ReviewResults,
    p1ReviewResults,
    p0Issues,
    ...buckets,
    enabledGuards,
  }
}
