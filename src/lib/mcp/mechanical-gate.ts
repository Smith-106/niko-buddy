/**
 * 零 LLM / 零磁盘写的机械门控只读门面（`gate.check_mechanical`）。
 *
 * ## 职责边界
 *
 * 1. **薄门面不重写引擎**：所有确定性规则均经 `@/lib/novel` barrel 与 `@/lib/user-memory`
 *    调用生产实现，禁止深导入 `src/lib/novel/*` 内部模块。
 * 2. **严格只读（零磁盘写）**：
 *    - P0 连续性预检传 `{ readOnly: true, includeNonBlockingAudit: true }`，跳过
 *      `collectContinuityMetric` 与 `appendAuditFindings`；
 *    - `book-rules.json` 与 `user-memory.json` 仅做纯只读 `readFile`，缺失/损坏静默降级。
 * 3. **门控优先级与诚实契约**：
 *    - `Consistency(P0) > Anti-AI(P1) > Quality(P2)`；
 *    - `mechanicalOnly: true`、`semanticReviewCompleted: false`；
 *    - `gates.quality` 恒为 `pending`；
 *    - `verdict` 永不返回冒充语义审查通过的 `"pass"`（无告警时为 `"mechanical_pass_pending_semantic"`）。
 */

import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { evaluateBookRulesMechanicalPreflight, evaluateWorldBlueprintAxioms, loadBookRulesReadOnly, loadWorldBlueprintReadOnly, type RuleFinding, type WorldBlueprint } from "@/lib/novel/canon"
import { buildDecisionGates, resolveChapterLengthSpec, type ChapterLengthSpec, type DeepChapterDecisionGates } from "@/lib/novel/chapter"
import { loadCharacterStates } from "@/lib/novel/character"
import { AntiAiCandidatePool, TIERED_DEAI_TABLE, cavityPatternPenalty, characterActionsToText, classifySlop, detectCharacterActions, detectChorusSing, detectSilentStretch, extractDeAiChapterBody, mergeTieredDeAiTable, normalizeDeAiTieredOverrides, overCorrectionReport, overCorrectionToText, runDeAiDetection, slopReportToText, slopScore, type AntiAiAnalysisReport, type CharacterActionHit, type ChorusHit, type CompliancePlatform, type DeAiDetectResult, type ExclamationSplitAnalysis, type ParagraphRhythmReport, type SilentStretch, type SlopHit, type SlopReport, type StatisticalFactorReport, type TextHygieneReport, type TieredDeAiEntry } from "@/lib/novel/de-ai"
import { runContinuityMechanicalPreflight, type NovelReviewResult, type ZeroFrameSeamReport } from "@/lib/novel/review"
import { buildLineStartOffsets, computeMechanicalGateBodySha256, countLiteralOccurrences, countNonWhitespaceCodePoints, evaluateMechanicalComplianceAndOriginality, evaluateMechanicalExclamationSplit, evaluateMechanicalWaveCGates, isHighSurrogate, isLowSurrogate, listProjectFormalChaptersReadOnly, loadAndEvaluateDeclarativeInvariants, loadAndEvaluateSecrecyLocks, loadAndEvaluateSpatiotemporal, loadAndEvaluateZeroFrameSeam, normalizeCompliancePlatform, normalizeCustomRedlines, offsetToLineColumn, pinpointTierRank, priorityRank, severityRank } from "./mechanical-gate-helpers"
import { createDefaultStore, getAvoidWords, getDefaultUserMemoryPath, loadUserMemory, type UserMemoryStore } from "@/lib/user-memory"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import { getNovelHostPorts, isNovelHostPortsRegistered } from "@/lib/novel/host-port"

/** 单次机械报告（full 模式）返回 pinpoint 命中条目硬上限，防止超大草稿撑爆 MCP 响应。 */
export const MAX_PINPOINT_HITS = 200
/** compact 模式下返回 pinpoint 命中条目硬上限（按优先级排序取前 N 条）。 */
export const COMPACT_MAX_PINPOINT_HITS = 25
/** pinpoint 上下文片段左右各截取字符数。 */
const PINPOINT_SNIPPET_RADIUS = 20

export type MechanicalGateDetailLevel = "compact" | "full"

export interface MechanicalGateInput {
  projectPath: string
  /** 待检测文本（可含 YAML frontmatter 与 H1 标题，门面会剥离后检测正文）。 */
  text: string
  /** 可选章号（1 起）；传入时启用 P0 确定性连续性引擎与过程库三口诀预检。 */
  chapterNumber?: number
  /** 可选题材标识（缺省读取当前项目配置的 genre）。 */
  genre?: string
  /** 可选单章目标字数（缺省读取当前项目配置的 chapterTargetChars）。 */
  targetChars?: number
  /** 可选书目角色名单（缺省只读加载 character-states.json）。 */
  characterNames?: readonly string[]
  /** 可选合规检查平台预设（`tomato` / `qidian` / `general`，缺省读取项目配置）。 */
  platform?: CompliancePlatform
  /** 可选自定义合规红线词表（缺省读取项目配置）。 */
  customRedlines?: readonly string[]
  /** 可选前章正文（显式传入时直接用于零帧切章核验；缺省在 chapterNumber > 1 时只读加载第 N-1 章）。 */
  previousChapterContent?: string
  /** 可选是否启用跨章零帧衔接核验（默认 true；显式 false 时跳过）。 */
  includeSeamCheck?: boolean
  /** 响应详略度：`"compact"` 返回高信号精简摘要；缺省或 `"full"` 返回完整机械报告。 */
  detailLevel?: MechanicalGateDetailLevel
}

export interface MechanicalGateIssue {
  priority: "P0" | "P1"
  gate: "consistency" | "anti_ai"
  severity: "error" | "warning" | "info"
  type: string
  message: string
  evidence: string
  suggestion: string
  continuityMeta?: NovelReviewResult["continuityMeta"]
}

export interface MechanicalPinpointHit {
  id: string
  term: string
  category: string
  tier: "1A" | "1B" | "3" | "slop"
  /** 1-based 行号（相对剥离 frontmatter/标题后的正文）。 */
  line: number
  /** 1-based 列号（相对剥离 frontmatter/标题后的正文）。 */
  column: number
  startIndex: number
  endIndex: number
  snippet: string
  suggestion: string
}

export interface MechanicalGateBucketSummary {
  priority: "P0" | "P1"
  status: "failed" | "warning" | "mechanical_passed_pending_semantic"
  verdict: "fail" | "warning" | "pending"
  errorCount: number
  warningCount: number
  infoCount: number
  issues: MechanicalGateIssue[]
}

export interface MechanicalQualityGateSummary {
  priority: "P2"
  status: "pending"
  verdict: "pending"
  note: string
}

export interface MechanicalGateSummary {
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  blockingGate: "consistency" | "anti_ai" | null
  p0ErrorCount: number
  p0WarningCount: number
  p1ErrorCount: number
  p1WarningCount: number
  p2Status: "pending"
  nextAction: string
}

export interface MechanicalGateMetricsSummary {
  slopPenalty: number
  slopClassification: "clean" | "warn" | "block"
  cavityPatternPenalty: number
  humanizerCavityScore: number
  overCorrectionFlagCount: number
  repeatedActionCount: number
  chorusHitCount: number
  silentStretchCount: number
  statisticalWarningCount: number
  avoidWordHitCount: number
  bookRulesLoaded: boolean
  bookRulesVerdict: "comply" | "violate"
  bookRulesFindingCount: number
  tier1aHits?: number
  tier1bHits?: number
  tier1ABWeightedScore?: number
  repeatedOpeningCount?: number
  distanceRepetitionCount?: number
  paraSd?: number
  h11ViolationCount?: number
  markdownLeakCount?: number
  zeroFrameSeamScore?: number
  zeroFrameSeamFindingCount?: number
}

export interface MechanicalGateCompactReport {
  detailLevel: "compact"
  mechanicalOnly: true
  semanticReviewCompleted: false
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  blockingGate: "consistency" | "anti_ai" | null
  chapterNumber: number | null
  genre: string | null
  bodySha256: string
  exclamationSplit: ExclamationSplitAnalysis
  paragraphRhythm?: ParagraphRhythmReport
  textHygiene?: TextHygieneReport
  zeroFrameSeam?: ZeroFrameSeamReport
  bodyStats: MechanicalGateReport["bodyStats"]
  summary: MechanicalGateSummary
  issues: MechanicalGateIssue[]
  pinpointHits: MechanicalPinpointHit[]
  pinpointTotalCount: number
  pinpointTruncated: boolean
  metricsSummary: MechanicalGateMetricsSummary
  workflowHint: string
  meta: MechanicalGateReport["meta"]
}

export interface MechanicalGateReport {
  detailLevel: "full"
  mechanicalOnly: true
  semanticReviewCompleted: false
  verdict: "fail" | "warning" | "mechanical_pass_pending_semantic"
  blockingGate: "consistency" | "anti_ai" | null
  chapterNumber: number | null
  genre: string | null
  bodySha256: string
  exclamationSplit: ExclamationSplitAnalysis
  paragraphRhythm?: ParagraphRhythmReport
  textHygiene?: TextHygieneReport
  zeroFrameSeam?: ZeroFrameSeamReport
  summary: MechanicalGateSummary
  workflowHint: string
  bodyStats: {
    rawChars: number
    bodyChars: number
    nonWhitespaceChars: number
    lineCount: number
    lengthSpec: ChapterLengthSpec
    lengthStatus: "ok" | "under_min" | "over_draft_max"
  }
  gates: {
    consistency: MechanicalGateBucketSummary
    anti_ai: MechanicalGateBucketSummary
    quality: MechanicalQualityGateSummary
  }
  decisionGates: DeepChapterDecisionGates
  issues: MechanicalGateIssue[]
  metrics: {
    slop: {
      penalty: number
      classification: "clean" | "warn" | "block"
      summary: string
      tier1Hits: SlopReport["tier1Hits"]
      tier2Hits: SlopReport["tier2Hits"]
      tier3Hits: SlopReport["tier3Hits"]
      sentenceLengthCV: number
      transitionOpenerRatio: number
      bypassCount: number
      cavityPatternPenalty: number
      cavityPatternHits: SlopHit[]
    }
    overCorrection: {
      humanizerCavityScore: number
      sentenceLengthCV: number
      fillerDensityPer1000: number
      fillerCount: number
      flags: string[]
      summary: string
    }
    pinpointHits: MechanicalPinpointHit[]
    pinpointTotalCount: number
    pinpointTruncated: boolean
    characterActions: CharacterActionHit[]
    chorusHits: ChorusHit[]
    silentStretches: SilentStretch[]
    statisticalFactors: {
      available: boolean
      hasWarnings: boolean
      warningCount: number
      summary: string
      calibrationSource: string
      factors: StatisticalFactorReport[]
    }
    avoidWordHits: Array<{ word: string; count: number }>
    bookRules: {
      loaded: boolean
      verdict: "comply" | "violate"
      findings: RuleFinding[]
      schemaErrors?: Awaited<ReturnType<typeof loadBookRulesReadOnly>>["schemaErrors"]
    }
    deAiSignals?: {
      tierAudit?: DeAiDetectResult["tierAudit"]
      repeatedOpenings: NonNullable<DeAiDetectResult["repeatedOpenings"]>
      distanceRepetitions: NonNullable<DeAiDetectResult["distanceRepetitions"]>
    }
  }
  meta: {
    llmCalls: 0
    diskWrites: 0
    note: string
  }
}

export type MechanicalGateAnyReport = MechanicalGateReport | MechanicalGateCompactReport

export interface MechanicalGateDeps {
  readFileText: (path: string) => Promise<string>
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  runContinuityPreflight: (
    projectPath: string,
    chapterNumber: number | undefined,
    options?: {
      chapterText?: string
      readOnly?: boolean
      includeNonBlockingAudit?: boolean
    },
  ) => Promise<NovelReviewResult[]>
  loadCharacterNames: (projectPath: string) => Promise<string[]>
  loadUserMemory: (projectPath: string) => Promise<UserMemoryStore>
  analyzeStatisticalFactors: (body: string) => Promise<AntiAiAnalysisReport | null>
  readDefaultTargetChars: () => number | undefined
  readDefaultGenre: () => string | undefined
  readDefaultPlatform?: () => CompliancePlatform | undefined
  readDefaultCustomRedlines?: () => readonly string[] | undefined
}

const NON_MISSING_FILE_ERROR_RE =
  /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b|permission denied|access is denied|corrupt|invalid json|malformed json|json parse|failed to parse|unexpected token|unexpected end of json|syntaxerror/i

function isStrictMissingFileError(err: unknown): boolean {
  if (err instanceof SyntaxError) return false
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : ""
  if (code && /^(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS)$/i.test(code)) return false
  if (NON_MISSING_FILE_ERROR_RE.test(toErrorMessage(err))) return false
  return isFileNotFoundError(err)
}

function makeMechanicalLoadError(source: string, relatedMemory: string, detail: string): NovelReviewResult {
  return {
    severity: "error",
    type: "consistency_mechanical",
    message: `${source}加载失败（已按 Fail-Closed 阻断）：${detail}`,
    evidence: `mechanical_gate_load_error (${relatedMemory}): ${detail}`,
    relatedMemory,
    suggestion: `请检查并修复 ${relatedMemory} 的读取权限或 JSON 格式后重跑 gate.check_mechanical`,
  }
}

let cachedCandidatePoolPromise: Promise<AntiAiCandidatePool | null> | null = null

async function getLazyCandidatePool(): Promise<AntiAiCandidatePool | null> {
  if (!cachedCandidatePoolPromise) {
    let pending: Promise<AntiAiCandidatePool | null> | null = null
    pending = (async () => {
      try {
        const pool = new AntiAiCandidatePool()
        await pool.loadCorpus()
        if (!pool.loaded) {
          if (cachedCandidatePoolPromise === pending) cachedCandidatePoolPromise = null
          return null
        }
        return pool
      } catch (err) {
        if (cachedCandidatePoolPromise === pending) cachedCandidatePoolPromise = null
        logger.warn("mcp:mechanical-gate", "AntiAiCandidatePool loadCorpus failed (retryable)", {
          error: toErrorMessage(err),
        })
        return null
      }
    })()
    cachedCandidatePoolPromise = pending
  }
  return cachedCandidatePoolPromise
}

const defaultDeps: MechanicalGateDeps = {
  readFileText: (path) => readFile(path),
  listChapters: (projectPath) => listProjectFormalChaptersReadOnly(projectPath),
  runContinuityPreflight: (projectPath, chapterNumber, options) =>
    runContinuityMechanicalPreflight(projectPath, chapterNumber, options),
  loadCharacterNames: async (projectPath) => {
    const store = await loadCharacterStates(projectPath)
    return (store.characters ?? [])
      .map((c) => c.characterName.trim())
      .filter((name) => name.length > 0)
  },
  loadUserMemory: async (projectPath) =>
    loadUserMemory(getDefaultUserMemoryPath(projectPath), { strict: true }),
  analyzeStatisticalFactors: async (body) => {
    try {
      const pool = await getLazyCandidatePool()
      return pool ? pool.analyze(body) : null
    } catch (err) {
      logger.warn("mcp:mechanical-gate", "analyzeStatisticalFactors fallback to null", {
        error: toErrorMessage(err),
      })
      return null
    }
  },
  readDefaultTargetChars: () =>
    (isNovelHostPortsRegistered() ? getNovelHostPorts().wikiStore?.getState().novelConfig.chapterTargetChars : undefined)
    ?? DEFAULT_NOVEL_CONFIG.chapterTargetChars,
  readDefaultGenre: () =>
    (isNovelHostPortsRegistered() ? getNovelHostPorts().wikiStore?.getState().novelConfig.genre : undefined)
    ?? DEFAULT_NOVEL_CONFIG.genre,
  readDefaultPlatform: () => {
    const cfg = isNovelHostPortsRegistered()
      ? (getNovelHostPorts().wikiStore?.getState().novelConfig as unknown as Record<string, unknown> | undefined)
      : undefined
    return normalizeCompliancePlatform(cfg?.platform ?? cfg?.compliancePlatform)
  },
  readDefaultCustomRedlines: () => {
    const cfg = isNovelHostPortsRegistered()
      ? (getNovelHostPorts().wikiStore?.getState().novelConfig as unknown as Record<string, unknown> | undefined)
      : undefined
    return normalizeCustomRedlines(cfg?.customRedlines)
  },
}

/** 截取单行上下文片段（UTF-16 代理对安全，绝不在边界截断 emoji / CJK 扩展 B 字符）。 */
export function buildPinpointSnippet(text: string, startIndex: number, endIndex: number): string {
  let from = Math.max(0, Math.min(text.length, startIndex - PINPOINT_SNIPPET_RADIUS))
  if (from > 0 && from < text.length && isLowSurrogate(text.charCodeAt(from)) && isHighSurrogate(text.charCodeAt(from - 1))) {
    from -= 1
  }
  let to = Math.max(from, Math.min(text.length, endIndex + PINPOINT_SNIPPET_RADIUS))
  if (to > from && to < text.length && isHighSurrogate(text.charCodeAt(to - 1)) && isLowSurrogate(text.charCodeAt(to))) {
    to += 1
  }
  const raw = text.slice(from, to).replace(/\r?\n/g, " ")
  const prefix = from > 0 ? "…" : ""
  const suffix = to < text.length ? "…" : ""
  return `${prefix}${raw}${suffix}`
}

interface TieredDeAiLoadResult {
  table: readonly TieredDeAiEntry[] | undefined
  loadError?: string
}

async function loadTieredDeAiTableReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<TieredDeAiLoadResult> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const overridesPath = `${root}/.niko-buddy/de-ai-tiered-overrides.json`
  let raw: string
  try {
    raw = await readFileText(overridesPath)
  } catch (err) {
    if (isStrictMissingFileError(err)) return { table: undefined }
    const detail = toErrorMessage(err)
    logger.warn("mcp:mechanical-gate", "loadTieredDeAiTableReadOnly read error (fail-closed)", {
      path: overridesPath,
      error: detail,
    })
    return { table: undefined, loadError: detail }
  }
  if (!raw.trim()) return { table: undefined }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { table: undefined, loadError: "de-ai-tiered-overrides.json 根节点必须为 JSON 对象" }
    }
    const overrides = normalizeDeAiTieredOverrides(parsed)
    const hasOverride =
      overrides.customEntries.length > 0
      || overrides.disabledTerms.length > 0
      || Object.keys(overrides.tierOverrides).length > 0
    return { table: hasOverride ? mergeTieredDeAiTable(TIERED_DEAI_TABLE, overrides) : undefined }
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("mcp:mechanical-gate", "loadTieredDeAiTableReadOnly parse error (fail-closed)", {
      path: overridesPath,
      error: detail,
    })
    return { table: undefined, loadError: detail }
  }
}

/**
 * 按 `P0 > P1`、`error > warning > info` 稳定排序并去重机械问题列表。
 *
 * 相同 `(priority, gate, type, message, evidence)` 只保留严重度最高的一条，
 * 若后续重复项带有 `continuityMeta` 而首条缺失则补齐，绝不修改原输入对象。
 */
export function dedupeMechanicalIssues(issues: readonly MechanicalGateIssue[]): MechanicalGateIssue[] {
  const sorted = [...issues].sort(
    (a, b) => priorityRank(a.priority) - priorityRank(b.priority) || severityRank(a.severity) - severityRank(b.severity),
  )
  const byKey = new Map<string, MechanicalGateIssue>()
  const result: MechanicalGateIssue[] = []
  for (const issue of sorted) {
    const key = `${issue.priority}\0${issue.gate}\0${issue.type}\0${(issue.message ?? "").trim()}\0${(issue.evidence ?? "").trim()}`
    const existing = byKey.get(key)
    if (!existing) {
      const cloned: MechanicalGateIssue = { ...issue }
      byKey.set(key, cloned)
      result.push(cloned)
    } else if (!existing.continuityMeta && issue.continuityMeta) {
      existing.continuityMeta = issue.continuityMeta
    }
  }
  return result
}

function resolveMechanicalNextAction(
  verdict: MechanicalGateSummary["verdict"],
  blockingGate: MechanicalGateSummary["blockingGate"],
): string {
  if (blockingGate === "consistency") return "fix_p0_consistency_then_recheck"
  if (blockingGate === "anti_ai") return "fix_p1_anti_ai_then_recheck"
  if (verdict === "warning") return "review_warnings_then_semantic_review"
  return "proceed_to_p2_semantic_review"
}

/** 构造面向 Agent 的精简下一步门控指引（严守 Consistency(P0) > Anti-AI(P1) > Quality(P2) 与 Draft-first）。 */
export function buildMechanicalGateWorkflowHint(
  summary: MechanicalGateSummary,
  options?: {
    detailLevel?: MechanicalGateDetailLevel
    pinpointTruncated?: boolean
    pinpointTotalCount?: number
  },
): string {
  if (summary.blockingGate === "consistency") {
    return `P0 连续性/书规门控阻断（${summary.p0ErrorCount} 项 error）：优先修复全部 P0 问题，修订后调用 chapter.write 更新草稿并重跑 gate.check_mechanical（严禁跳过 P0 直接做润色或采纳）。`
  }
  if (summary.blockingGate === "anti_ai") {
    const truncNote = options?.pinpointTruncated
      ? `，pinpoint 共 ${options.pinpointTotalCount ?? 0} 处已截断`
      : ""
    return `P1 反 AI 机械门控阻断（${summary.p1ErrorCount} 项 error${truncNote}）：按 pinpointHits 定点替换 AI 腔与机械句式，更新草稿后重跑 gate.check_mechanical。`
  }
  if (summary.verdict === "warning") {
    return `机械预检无阻断项，但存在 ${summary.p0WarningCount} 项 P0 警告与 ${summary.p1WarningCount} 项 P1 警告；建议复核警告项后进入 P2 语义审读（context.prepare_write 传 draftId + dimension），严禁把机械警告通过等同于语义审查通过。`
  }
  return "零 LLM 机械预检无阻断/警告项（P2 语义门控仍为 pending）；下一步可调用 context.prepare_write（draftId + dimension）完成语义审读，或提示用户在应用内审阅并采纳草稿。"
}

function summarizeBucket(
  priority: "P0" | "P1",
  issues: MechanicalGateIssue[],
): MechanicalGateBucketSummary {
  const sorted = [...issues].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
  const errorCount = sorted.filter((i) => i.severity === "error").length
  const warningCount = sorted.filter((i) => i.severity === "warning").length
  const infoCount = sorted.filter((i) => i.severity === "info").length
  const status: MechanicalGateBucketSummary["status"] =
    errorCount > 0
      ? "failed"
      : warningCount > 0
        ? "warning"
        : "mechanical_passed_pending_semantic"
  const verdict: MechanicalGateBucketSummary["verdict"] =
    errorCount > 0
      ? "fail"
      : warningCount > 0
        ? "warning"
        : "pending"
  return {
    priority,
    status,
    verdict,
    errorCount,
    warningCount,
    infoCount,
    issues: sorted,
  }
}

function resolveBookRulesGateMetric(
  bookRulesLoad: Awaited<ReturnType<typeof loadBookRulesReadOnly>>,
  bookRulesValidation: ReturnType<typeof evaluateBookRulesMechanicalPreflight>["validation"],
): MechanicalGateReport["metrics"]["bookRules"] {
  const hasSchemaErrors = (bookRulesLoad.schemaErrors?.length ?? 0) > 0
  const hasLoadError = Boolean(bookRulesLoad.loadError)
  return {
    loaded: bookRulesLoad.loaded,
    verdict: bookRulesValidation.verdict === "violate" || hasSchemaErrors || hasLoadError ? "violate" : "comply",
    findings: bookRulesValidation.findings,
    ...(hasSchemaErrors ? { schemaErrors: bookRulesLoad.schemaErrors } : {}),
  }
}

function applyDeAiStructuralSignals(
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

function buildDeAiSummaryFields(
  deAiDetection: DeAiDetectResult,
): Pick<
  MechanicalGateMetricsSummary,
  "tier1aHits" | "tier1bHits" | "tier1ABWeightedScore" | "repeatedOpeningCount" | "distanceRepetitionCount"
> {
  return {
    tier1aHits: deAiDetection.tierAudit?.tier1a.hitCount ?? 0,
    tier1bHits: deAiDetection.tierAudit?.tier1b.hitCount ?? 0,
    tier1ABWeightedScore: deAiDetection.tierAudit?.combinedWeightedScore ?? 0,
    repeatedOpeningCount: deAiDetection.repeatedOpenings?.length ?? 0,
    distanceRepetitionCount: deAiDetection.distanceRepetitions?.length ?? 0,
  }
}

function buildDeAiSignalsMetric(
  deAiDetection: DeAiDetectResult,
): NonNullable<MechanicalGateReport["metrics"]["deAiSignals"]> {
  return {
    ...(deAiDetection.tierAudit ? { tierAudit: deAiDetection.tierAudit } : {}),
    repeatedOpenings: deAiDetection.repeatedOpenings ?? [],
    distanceRepetitions: deAiDetection.distanceRepetitions ?? [],
  }
}

type BookRulesLoadResult = Awaited<ReturnType<typeof loadBookRulesReadOnly>>
type TieredDeAiTableResult = readonly TieredDeAiEntry[] | undefined
type BookRulesMetricResult = ReturnType<typeof resolveBookRulesGateMetric>

function resolveMechanicalGateOptions(input: MechanicalGateInput, deps: MechanicalGateDeps) {
  const rawText = input.text ?? ""
  const extracted = extractDeAiChapterBody(rawText)
  const body = extracted.trim().length > 0 ? extracted : rawText
  const effectiveGenre =
    typeof input.genre === "string" && input.genre.trim().length > 0
      ? input.genre.trim()
      : deps.readDefaultGenre()?.trim() || undefined
  const effectiveTargetChars =
    typeof input.targetChars === "number" && Number.isFinite(input.targetChars) && input.targetChars > 0
      ? input.targetChars
      : deps.readDefaultTargetChars()
  const lengthSpec = resolveChapterLengthSpec(effectiveTargetChars)
  const chapterNumber =
    typeof input.chapterNumber === "number" && Number.isInteger(input.chapterNumber) && input.chapterNumber >= 1
      ? input.chapterNumber
      : undefined
  const detailLevel: MechanicalGateDetailLevel = input.detailLevel === "compact" ? "compact" : "full"
  const effectivePlatform = normalizeCompliancePlatform(input.platform) ?? deps.readDefaultPlatform?.()
  const effectiveCustomRedlines = normalizeCustomRedlines([
    ...(deps.readDefaultCustomRedlines?.() ?? []),
    ...(input.customRedlines ?? []),
  ])
  return { rawText, body, effectiveGenre, effectivePlatform, effectiveCustomRedlines, lengthSpec, chapterNumber, detailLevel }
}

async function loadMechanicalGateInputs(
  input: MechanicalGateInput,
  body: string,
  chapterNumber: number | undefined,
  deps: MechanicalGateDeps,
  shareDefaultCharStore: boolean,
) {
  const loadFailures: NovelReviewResult[] = []
  // 默认路径共享单次 character-states.json 读盘，仍保留 DEF-W2-012 fail-closed 语义。
  const sharedCharStorePromise =
    shareDefaultCharStore && input.characterNames === undefined
      ? loadCharacterStates(input.projectPath)
      : undefined
  // 并发执行所有只读 I/O（零磁盘写）；非 ENOENT/损坏错误一律记为 P0 阻断项（DEF-W2-012）。
  const [continuityResults, bookRulesLoad, worldBlueprintLoad, invariantsLoad, secrecyLocksLoad, spatiotemporalLoad, characterNames, userMemoryStore, statReport, tieredDeAiLoad] =
    await Promise.all([
      sharedCharStorePromise
        ? runContinuityMechanicalPreflight(input.projectPath, chapterNumber, {
            chapterText: body,
            readOnly: true,
            includeNonBlockingAudit: true,
            prefetchedSources: { characterStates: sharedCharStorePromise },
          })
        : deps.runContinuityPreflight(input.projectPath, chapterNumber, {
            chapterText: body,
            readOnly: true,
            includeNonBlockingAudit: true,
          }),
      loadBookRulesReadOnly(input.projectPath, deps.readFileText, { failOnCorrupt: true }),
      loadWorldBlueprintReadOnly(input.projectPath, deps.readFileText, { failOnCorrupt: true }),
      loadAndEvaluateDeclarativeInvariants(input.projectPath, body, chapterNumber, deps.readFileText, deps.listChapters),
      loadAndEvaluateSecrecyLocks(input.projectPath, body, chapterNumber, deps.readFileText),
      loadAndEvaluateSpatiotemporal(input.projectPath, body, chapterNumber, deps.readFileText, {
        listChapters: deps.listChapters,
        characterStatesPromise: sharedCharStorePromise,
      }),
      input.characterNames !== undefined
        ? Promise.resolve([...input.characterNames].map((n) => n.trim()).filter((n) => n.length > 0))
        : (sharedCharStorePromise
            ? sharedCharStorePromise.then((store) =>
                (store.characters ?? []).map((c) => c.characterName.trim()).filter((n) => n.length > 0),
              )
            : deps.loadCharacterNames(input.projectPath)
          ).catch((err) => {
            if (!isStrictMissingFileError(err)) {
              const detail = toErrorMessage(err)
              logger.warn("mcp:mechanical-gate", "loadCharacterNames failed (fail-closed)", { error: detail })
              loadFailures.push(makeMechanicalLoadError("角色状态文件", ".novel/character-states.json", detail))
            }
            return []
          }),
      deps.loadUserMemory(input.projectPath).catch((err) => {
        if (!isStrictMissingFileError(err)) {
          const detail = toErrorMessage(err)
          logger.warn("mcp:mechanical-gate", "loadUserMemory failed (fail-closed)", { error: detail })
          loadFailures.push(makeMechanicalLoadError("用户记忆/避用词文件", ".novel/user-memory.json", detail))
        }
        return createDefaultStore()
      }),
      deps.analyzeStatisticalFactors(body),
      loadTieredDeAiTableReadOnly(input.projectPath, deps.readFileText),
    ])
  if (bookRulesLoad.loadError) loadFailures.push(makeMechanicalLoadError("书籍治理规则文件", ".novel/book-rules.json", bookRulesLoad.loadError))
  if (worldBlueprintLoad.loadError) loadFailures.push(makeMechanicalLoadError("世界观蓝图文件", ".novel/world-blueprint.json", worldBlueprintLoad.loadError))
  if (invariantsLoad.loadError) loadFailures.push(makeMechanicalLoadError("声明式不变量文件", ".novel/invariants.json", invariantsLoad.loadError))
  if (secrecyLocksLoad.loadError) loadFailures.push(makeMechanicalLoadError("信息差保密锁文件", ".novel/secrecy-locks.json", secrecyLocksLoad.loadError))
  if (spatiotemporalLoad.loadError) loadFailures.push(makeMechanicalLoadError("世界地理拓扑文件", ".novel/world-topology.json", spatiotemporalLoad.loadError))
  if (tieredDeAiLoad.loadError) loadFailures.push(makeMechanicalLoadError("De-AI 分级词表覆写文件", ".niko-buddy/de-ai-tiered-overrides.json", tieredDeAiLoad.loadError))
  const zeroFrameSeamLoad = await loadAndEvaluateZeroFrameSeam(input.projectPath, body, chapterNumber, deps.readFileText, {
    previousChapterContent: input.previousChapterContent,
    includeSeamCheck: input.includeSeamCheck,
    knownCharacters: characterNames,
    activeSecrecyLocks: secrecyLocksLoad.activeLocks,
    listChapters: deps.listChapters,
  })
  return { continuityResults, bookRulesLoad, worldBlueprintLoad, invariantsReviewResults: [...invariantsLoad.reviewResults, ...secrecyLocksLoad.reviewResults, ...spatiotemporalLoad.p0ReviewResults, ...zeroFrameSeamLoad.p0ReviewResults], spatiotemporalP1Results: [...spatiotemporalLoad.p1ReviewResults, ...zeroFrameSeamLoad.p1ReviewResults], zeroFrameSeam: zeroFrameSeamLoad.report, characterNames, userMemoryStore, statReport, tieredDeAiTable: tieredDeAiLoad.table, loadFailures }
}

function collectMechanicalP0Issues(
  continuityResults: NovelReviewResult[],
  bookRulesLoad: BookRulesLoadResult,
  worldBlueprint: WorldBlueprint | null,
  chapterNumber: number | undefined,
  body: string,
  characterNames: readonly string[],
  loadFailures: readonly NovelReviewResult[],
): {
  p0ReviewResults: NovelReviewResult[]
  p0Issues: MechanicalGateIssue[]
  bookRulesMetric: BookRulesMetricResult
} {
  // ── P0：确定性连续性 + 书籍治理规则（BookRules）+ 世界蓝图宪法 + Fail-Closed 规则加载阻断 ──
  const p0ReviewResults: NovelReviewResult[] = [...continuityResults, ...loadFailures]
  const { validation: bookRulesValidation, reviewResults: bookRulesReviewResults } =
    evaluateBookRulesMechanicalPreflight(
      bookRulesLoad.rules, body, characterNames, bookRulesLoad.loaded, bookRulesLoad.schemaErrors, chapterNumber,
    )
  const bookRulesMetric = resolveBookRulesGateMetric(bookRulesLoad, bookRulesValidation)
  p0ReviewResults.push(...bookRulesReviewResults)
  try {
    for (const f of evaluateWorldBlueprintAxioms({ text: body, blueprint: worldBlueprint, chapterNumber })) {
      p0ReviewResults.push({
        severity: f.severity, type: "consistency_mechanical", message: f.message,
        evidence: f.evidence ?? f.ruleId, relatedMemory: ".novel/world-blueprint.json",
        suggestion: f.severity === "error" ? "违反世界观宪法硬约束，请修改正文使其满足世界宪法公理" : "触发世界观宪法软约束提示，请核对世界宪法设定一致性",
      })
    }
  } catch (err) {
    p0ReviewResults.push(makeMechanicalLoadError("世界观蓝图宪法", ".novel/world-blueprint.json", toErrorMessage(err)))
  }

  const p0Issues: MechanicalGateIssue[] = p0ReviewResults.map((r) => ({
    priority: "P0",
    gate: "consistency",
    severity: r.severity,
    type: r.type,
    message: r.message,
    evidence: r.evidence,
    suggestion: r.suggestion,
    ...(r.continuityMeta ? { continuityMeta: r.continuityMeta } : {}),
  }))
  return { p0ReviewResults, p0Issues, bookRulesMetric }
}

function collectSlopAndPinpointSignals(
  body: string,
  detailLevel: MechanicalGateDetailLevel,
  tieredDeAiTable: TieredDeAiTableResult,
  p1ReviewResults: NovelReviewResult[],
) {
  // 1) Slop 分数 + 补漏模式
  const slopReport = slopScore(body)
  const slopClass = classifySlop(slopReport)
  const slopSummary = slopReportToText(slopReport)
  const cavityPatterns = cavityPatternPenalty(body)
  if (slopClass === "block") {
    p1ReviewResults.push({
      severity: "error",
      type: "anti_ai",
      message: `机械 slop 阻断: ${slopSummary || `penalty ${slopReport.slopPenalty.toFixed(1)}/10`}`,
      evidence: `penalty ${slopReport.slopPenalty.toFixed(1)}/10 (机械正则检测, 零 LLM)`,
      relatedMemory: "",
      suggestion: "降低 AI 味: 删总结腔/解释腔, 打破机械句式, 具体化情绪替代概述",
    })
  } else if (slopClass === "warn") {
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `机械 slop 警告: ${slopSummary || `penalty ${slopReport.slopPenalty.toFixed(1)}/10`}`,
      evidence: `penalty ${slopReport.slopPenalty.toFixed(1)}/10 (机械正则检测, 零 LLM)`,
      relatedMemory: "",
      suggestion: "复核高频禁用词与机械句式，必要时定点替换",
    })
  }
  if (slopReport.overcorrectionHits?.length) {
    const ocPenalty = (slopReport.overcorrectionPenalty ?? 0).toFixed(1)
    const excerpts = slopReport.overcorrectionHits.slice(0, 3).map((h) => `${h.detail}（${h.excerpt}）`).join("；")
    p1ReviewResults.push({
      severity: "info", type: "anti_ai", evidence: excerpts, relatedMemory: "",
      message: `反矫枉过正提示 (+${ocPenalty}): 检测到 ${slopReport.overcorrectionHits.length} 处过度碎句或说教金句收尾`,
      suggestion: "保持自然句长起伏，避免机械拆碎短句或段尾抽象升华",
    })
  }

  // 2) Pinpoint 静态定位命中（含 1-based 行列号 + 偏移 + 上下文片段）
  const deAiDetection = tieredDeAiTable
    ? runDeAiDetection(body, { tieredTable: tieredDeAiTable })
    : runDeAiDetection(body)
  applyDeAiStructuralSignals(deAiDetection, p1ReviewResults)
  const lineStarts = buildLineStartOffsets(body)
  const pinpointTotalCount = deAiDetection.hits.length
  const pinpointCap = detailLevel === "compact" ? COMPACT_MAX_PINPOINT_HITS : MAX_PINPOINT_HITS
  const pinpointTruncated = pinpointTotalCount > pinpointCap
  const selectedRawPinpointHits =
    detailLevel === "compact"
      ? [...deAiDetection.hits]
          .sort(
            (a, b) =>
              pinpointTierRank(a.tier) - pinpointTierRank(b.tier)
              || a.startIndex - b.startIndex,
          )
          .slice(0, COMPACT_MAX_PINPOINT_HITS)
      : deAiDetection.hits.slice(0, MAX_PINPOINT_HITS)
  const pinpointHits: MechanicalPinpointHit[] = selectedRawPinpointHits.map((hit) => {
    const { line, column } = offsetToLineColumn(lineStarts, hit.startIndex)
    return {
      id: hit.id,
      term: hit.term,
      category: hit.category,
      tier: hit.tier,
      line,
      column,
      startIndex: hit.startIndex,
      endIndex: hit.endIndex,
      snippet: buildPinpointSnippet(body, hit.startIndex, hit.endIndex),
      suggestion: hit.suggestion,
    }
  })

  return {
    slopReport, slopClass, slopSummary, cavityPatterns, deAiDetection,
    pinpointHits, pinpointTotalCount, pinpointTruncated,
    lineCount: body.length === 0 ? 0 : lineStarts.length,
  }
}

function collectMechanicalStyleSignals(
  body: string,
  characterNames: readonly string[],
  statReport: AntiAiAnalysisReport | null,
  p1ReviewResults: NovelReviewResult[],
) {
  // 3) 改写器腔检测 (humanizer cavity)
  const overCorrection = overCorrectionReport(body)
  const overCorrectionSummary = overCorrectionToText(overCorrection)
  if (overCorrection.flags.length > 0) {
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `改写痕迹警告 (humanizer 腔): ${overCorrection.flags.join("；")}`,
      evidence: overCorrectionSummary,
      relatedMemory: "",
      suggestion: "保留自然句长不均匀性与口语克制，避免为降 AI 分而过度改写",
    })
  }

  // 4) 角色行为模式重复
  const characterActions = detectCharacterActions(body, characterNames)
  const repeatedActions = characterActions.filter((h) => h.totalCount >= 3)
  if (repeatedActions.length > 0) {
    p1ReviewResults.push({
      severity: "warning",
      type: "character_behavior",
      message: `角色行为模式: ${repeatedActions.map((h) => `"${h.action}"×${h.totalCount}`).join(", ")}`,
      evidence: characterActionsToText(characterActions),
      relatedMemory: "",
      suggestion: "减少重复动作标签，用差异化微动作替代，避免角色标签化",
    })
  }

  // 5) 轮唱结构信号
  const chorusHits = detectChorusSing(body)
  if (chorusHits.length > 0) {
    p1ReviewResults.push({
      severity: "warning",
      type: "style",
      message: `轮唱对话信号: ${chorusHits.map((h) => `第${h.para}段起连续${h.shouts}段短喊话`).join("；")}`,
      evidence: JSON.stringify(chorusHits),
      relatedMemory: "",
      suggestion: "穿插动作、环境反应或压缩回合，打破连续短句轮唱",
    })
  }

  // 6) 角色静默段信号
  const silentStretches = detectSilentStretch(body, characterNames)
  if (silentStretches.length > 0) {
    p1ReviewResults.push({
      severity: "warning",
      type: "style",
      message: `角色长段静默: ${silentStretches.map((s) => `第${s.fromPara}-${s.toPara}段(${Math.round(s.ratio * 100)}%)`).join("；")}`,
      evidence: JSON.stringify(silentStretches),
      relatedMemory: "",
      suggestion: "核对主要角色是否无故掉线，必要时补充在场锚点",
    })
  }

  // 7) 四统计因子候选池（warn-only，降级安全）
  if (statReport && statReport.hasWarnings) {
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `统计因子警告: ${statReport.summary}`,
      evidence: statReport.factors
        .filter((f) => f.warn)
        .map((f) => `${f.factor}=${f.value.toFixed(3)} (阈值 ${f.threshold})`)
        .join("; "),
      relatedMemory: "",
      suggestion: "统计信号仅供参考（不阻断），可结合段落长度与句式变化复核",
    })
  }

  return { overCorrection, overCorrectionSummary, characterActions, repeatedActions, chorusHits, silentStretches }
}

function collectMechanicalAvoidAndLengthSignals(
  body: string,
  userMemoryStore: UserMemoryStore,
  lengthSpec: ChapterLengthSpec,
  p1ReviewResults: NovelReviewResult[],
  lineCount: number,
) {
  // 8) 用户自定义避用词
  const avoidWords = getAvoidWords(userMemoryStore)
  const avoidWordHits: Array<{ word: string; count: number }> = []
  for (const word of avoidWords) {
    const count = countLiteralOccurrences(body, word)
    if (count > 0) avoidWordHits.push({ word, count })
  }
  if (avoidWordHits.length > 0) {
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `命中用户避用词: ${avoidWordHits.map((h) => `「${h.word}」×${h.count}`).join("、")}`,
      evidence: avoidWordHits.map((h) => `${h.word}×${h.count}`).join(", "),
      relatedMemory: ".novel/user-memory.json",
      suggestion: "替换用户记忆中声明禁用的词汇",
    })
  }

  // 9) 章节字数规格边界（零分配 Unicode 码点口径，复用 lineStarts 行数）
  const nonWhitespaceChars = countNonWhitespaceCodePoints(body)
  let lengthStatus: "ok" | "under_min" | "over_draft_max" = "ok"
  if (nonWhitespaceChars < lengthSpec.minChars) {
    lengthStatus = "under_min"
    p1ReviewResults.push({
      severity: "warning",
      type: "style",
      message: `章节字数低于下限：当前 ${nonWhitespaceChars} 字，下限 ${lengthSpec.minChars} 字（目标参考 ${lengthSpec.targetChars} 字）`,
      evidence: `nonWhitespaceChars=${nonWhitespaceChars}, minChars=${lengthSpec.minChars}, targetChars=${lengthSpec.targetChars}`,
      relatedMemory: "",
      suggestion: `建议补充完整情节推进（至少达到 ${lengthSpec.minChars} 字；目标参考约 ${lengthSpec.targetChars} 字，非硬性上限），避免正文明显过短未写完。`,
    })
  } else if (nonWhitespaceChars > lengthSpec.draftMaxChars) {
    lengthStatus = "over_draft_max"
    p1ReviewResults.push({
      severity: "info",
      type: "style",
      message: `章节字数（${nonWhitespaceChars} 字）高于推荐参考区间上沿（推荐参考 ${lengthSpec.targetChars} 字 / 参考上沿 ${lengthSpec.draftMaxChars} 字，非硬性上限）`,
      evidence: `nonWhitespaceChars=${nonWhitespaceChars}, draftMaxChars=${lengthSpec.draftMaxChars}, targetChars=${lengthSpec.targetChars}`,
      relatedMemory: "",
      suggestion: "此项仅为推荐参考字数提示、非硬性上限，不计入 P1 告警也不阻断门控；若剧情饱满且节奏成立可直接保留，严禁为凑/压字数删改有效剧情。",
    })
  }

  return { avoidWordHits, nonWhitespaceChars, lineCount, lengthStatus }
}

function summarizeMechanicalBuckets(
  p0Issues: MechanicalGateIssue[],
  p1ReviewResults: NovelReviewResult[],
  detailLevel: MechanicalGateDetailLevel,
  pinpointTruncated: boolean,
  pinpointTotalCount: number,
) {
  const p1Issues: MechanicalGateIssue[] = p1ReviewResults.map((r) => ({
    priority: "P1",
    gate: "anti_ai",
    severity: r.severity,
    type: r.type,
    message: r.message,
    evidence: r.evidence,
    suggestion: r.suggestion,
  }))

  const consistencyBucket = summarizeBucket("P0", p0Issues)
  const antiAiBucket = summarizeBucket("P1", p1Issues)
  const qualityGate: MechanicalQualityGateSummary = {
    priority: "P2",
    status: "pending",
    verdict: "pending",
    note: "质量门控 (P2) 需经语义审查评估；本次仅完成零 LLM 机械预检，未执行语义审查。",
  }

  // 严守 Consistency(P0) > Anti-AI(P1) > Quality(P2)
  const blockingGate: "consistency" | "anti_ai" | null =
    consistencyBucket.errorCount > 0
      ? "consistency"
      : antiAiBucket.errorCount > 0
        ? "anti_ai"
        : null

  const hasAnyWarning = consistencyBucket.warningCount > 0 || antiAiBucket.warningCount > 0
  const verdict: MechanicalGateReport["verdict"] =
    blockingGate !== null
      ? "fail"
      : hasAnyWarning
        ? "warning"
        : "mechanical_pass_pending_semantic"

  const dedupedIssues = dedupeMechanicalIssues([...consistencyBucket.issues, ...antiAiBucket.issues])
  const summary: MechanicalGateSummary = {
    verdict,
    blockingGate,
    p0ErrorCount: dedupedIssues.filter((i) => i.priority === "P0" && i.severity === "error").length,
    p0WarningCount: dedupedIssues.filter((i) => i.priority === "P0" && i.severity === "warning").length,
    p1ErrorCount: dedupedIssues.filter((i) => i.priority === "P1" && i.severity === "error").length,
    p1WarningCount: dedupedIssues.filter((i) => i.priority === "P1" && i.severity === "warning").length,
    p2Status: "pending",
    nextAction: resolveMechanicalNextAction(verdict, blockingGate),
  }
  const workflowHint = buildMechanicalGateWorkflowHint(summary, {
    detailLevel,
    pinpointTruncated,
    pinpointTotalCount,
  })
  return {
    consistencyBucket, antiAiBucket, qualityGate, blockingGate,
    verdict, dedupedIssues, summary, workflowHint, p1Issues,
  }
}

interface MechanicalReportBaseContext {
  options: ReturnType<typeof resolveMechanicalGateOptions>
  bodySha256: string
  exclamationSplit: ExclamationSplitAnalysis
  paragraphRhythm: ParagraphRhythmReport
  textHygiene: TextHygieneReport
  zeroFrameSeam?: ZeroFrameSeamReport
  buckets: ReturnType<typeof summarizeMechanicalBuckets>
  bodyStats: MechanicalGateReport["bodyStats"]
  meta: MechanicalGateReport["meta"]
  slopSignals: ReturnType<typeof collectSlopAndPinpointSignals>
  styleSignals: ReturnType<typeof collectMechanicalStyleSignals>
  statReport: AntiAiAnalysisReport | null
  avoidWordHits: Array<{ word: string; count: number }>
  bookRulesMetric: BookRulesMetricResult
}

function buildMechanicalCompactReport(params: MechanicalReportBaseContext): MechanicalGateCompactReport {
  const { options, bodySha256, exclamationSplit, paragraphRhythm, textHygiene, zeroFrameSeam, buckets, bodyStats, meta, slopSignals, styleSignals, statReport, avoidWordHits, bookRulesMetric } = params
  const metricsSummary: MechanicalGateMetricsSummary = {
    slopPenalty: slopSignals.slopReport.slopPenalty, slopClassification: slopSignals.slopClass,
    cavityPatternPenalty: slopSignals.cavityPatterns.penalty,
    humanizerCavityScore: styleSignals.overCorrection.humanizerCavityScore,
    overCorrectionFlagCount: styleSignals.overCorrection.flags.length,
    repeatedActionCount: styleSignals.repeatedActions.length,
    chorusHitCount: styleSignals.chorusHits.length, silentStretchCount: styleSignals.silentStretches.length,
    statisticalWarningCount: statReport?.warningCount ?? 0, avoidWordHitCount: avoidWordHits.length,
    bookRulesLoaded: bookRulesMetric.loaded, bookRulesVerdict: bookRulesMetric.verdict,
    bookRulesFindingCount: bookRulesMetric.findings.length,
    paraSd: paragraphRhythm.paraSd, h11ViolationCount: paragraphRhythm.h11Violations.length,
    markdownLeakCount: textHygiene.markdownLeaks.length,
    ...(zeroFrameSeam ? { zeroFrameSeamScore: zeroFrameSeam.score, zeroFrameSeamFindingCount: zeroFrameSeam.findings.length } : {}),
    ...buildDeAiSummaryFields(slopSignals.deAiDetection),
  }
  return {
    detailLevel: "compact", mechanicalOnly: true, semanticReviewCompleted: false,
    verdict: buckets.verdict, blockingGate: buckets.blockingGate,
    chapterNumber: options.chapterNumber ?? null, genre: options.effectiveGenre ?? null,
    bodySha256, exclamationSplit, paragraphRhythm, textHygiene,
    ...(zeroFrameSeam ? { zeroFrameSeam } : {}),
    bodyStats, summary: buckets.summary, issues: buckets.dedupedIssues,
    pinpointHits: slopSignals.pinpointHits, pinpointTotalCount: slopSignals.pinpointTotalCount,
    pinpointTruncated: slopSignals.pinpointTruncated, metricsSummary,
    workflowHint: buckets.workflowHint, meta,
  }
}

function buildMechanicalFullReport(
  params: MechanicalReportBaseContext & { p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[] },
): MechanicalGateReport {
  const { options, bodySha256, exclamationSplit, paragraphRhythm, textHygiene, zeroFrameSeam, buckets, bodyStats, meta, p0ReviewResults, p1ReviewResults, slopSignals, styleSignals, statReport, avoidWordHits, bookRulesMetric } = params
  const allReviewResults: NovelReviewResult[] = [...p0ReviewResults, ...p1ReviewResults]
  const decisionGates = buildDecisionGates(allReviewResults, 0, false, options.effectiveGenre, false)
  const { slopReport, slopClass, slopSummary, cavityPatterns, deAiDetection, pinpointHits, pinpointTotalCount, pinpointTruncated } = slopSignals
  const { overCorrection, overCorrectionSummary, characterActions, chorusHits, silentStretches } = styleSignals

  return {
    detailLevel: "full", mechanicalOnly: true, semanticReviewCompleted: false,
    verdict: buckets.verdict, blockingGate: buckets.blockingGate,
    chapterNumber: options.chapterNumber ?? null, genre: options.effectiveGenre ?? null,
    bodySha256, exclamationSplit, paragraphRhythm, textHygiene,
    ...(zeroFrameSeam ? { zeroFrameSeam } : {}),
    summary: buckets.summary, workflowHint: buckets.workflowHint, bodyStats,
    gates: { consistency: buckets.consistencyBucket, anti_ai: buckets.antiAiBucket, quality: buckets.qualityGate },
    decisionGates,
    issues: [...buckets.consistencyBucket.issues, ...buckets.antiAiBucket.issues],
    metrics: {
      slop: {
        penalty: slopReport.slopPenalty, classification: slopClass, summary: slopSummary,
        tier1Hits: slopReport.tier1Hits, tier2Hits: slopReport.tier2Hits, tier3Hits: slopReport.tier3Hits,
        sentenceLengthCV: slopReport.sentenceLengthCV, transitionOpenerRatio: slopReport.transitionOpenerRatio,
        bypassCount: slopReport.bypassCount ?? 0, cavityPatternPenalty: cavityPatterns.penalty, cavityPatternHits: cavityPatterns.hits,
      },
      overCorrection: {
        humanizerCavityScore: overCorrection.humanizerCavityScore, sentenceLengthCV: overCorrection.sentenceLengthCV,
        fillerDensityPer1000: overCorrection.fillerDensityPer1000, fillerCount: overCorrection.fillerCount,
        flags: overCorrection.flags, summary: overCorrectionSummary,
      },
      pinpointHits, pinpointTotalCount, pinpointTruncated, characterActions, chorusHits, silentStretches,
      statisticalFactors: {
        available: statReport !== null, hasWarnings: statReport?.hasWarnings ?? false,
        warningCount: statReport?.warningCount ?? 0,
        summary: statReport?.summary ?? "统计候选池不可用，已优雅降级跳过",
        calibrationSource: statReport?.calibrationSource ?? "unavailable",
        factors: statReport?.factors ?? [],
      },
      avoidWordHits, bookRules: bookRulesMetric, deAiSignals: buildDeAiSignalsMetric(deAiDetection),
    },
    meta,
  }
}

/**
 * 执行零 LLM、零写盘的确定性机械门控检查（供 MCP `gate.check_mechanical` 调用）。
 */
export async function runMechanicalGateForMcp(
  input: MechanicalGateInput & { detailLevel: "compact" },
  depsOverrides?: Partial<MechanicalGateDeps>,
): Promise<MechanicalGateCompactReport>
export async function runMechanicalGateForMcp(
  input: MechanicalGateInput & { detailLevel?: "full" },
  depsOverrides?: Partial<MechanicalGateDeps>,
): Promise<MechanicalGateReport>
export async function runMechanicalGateForMcp(
  input: MechanicalGateInput,
  depsOverrides?: Partial<MechanicalGateDeps>,
): Promise<MechanicalGateReport | MechanicalGateCompactReport>
export async function runMechanicalGateForMcp(
  input: MechanicalGateInput,
  depsOverrides?: Partial<MechanicalGateDeps>,
): Promise<MechanicalGateReport | MechanicalGateCompactReport> {
  const deps: MechanicalGateDeps = { ...defaultDeps, ...depsOverrides }
  const options = resolveMechanicalGateOptions(input, deps)
  const shareDefaultCharStore =
    depsOverrides?.runContinuityPreflight === undefined && depsOverrides?.loadCharacterNames === undefined
  const inputs = await loadMechanicalGateInputs(input, options.body, options.chapterNumber, deps, shareDefaultCharStore)
  const { p0ReviewResults, p0Issues, bookRulesMetric } = collectMechanicalP0Issues(
    inputs.continuityResults, inputs.bookRulesLoad, inputs.worldBlueprintLoad.blueprint, options.chapterNumber, options.body, inputs.characterNames, [...inputs.loadFailures, ...inputs.invariantsReviewResults],
  )
  // ── P1：零 LLM 反 AI / 机械腔 / 行为重复 / 结构信号 / 避用词 / 字数边界 + 合规红线与原创度护栏 + 时空非 P0 提示 ──
  const p1ReviewResults: NovelReviewResult[] = [...inputs.spatiotemporalP1Results]
  const complianceP0Results: NovelReviewResult[] = []
  evaluateMechanicalComplianceAndOriginality(options.body, options.effectiveGenre, complianceP0Results, p1ReviewResults, {
    platform: options.effectivePlatform,
    customRedlines: options.effectiveCustomRedlines,
  })
  if (complianceP0Results.length > 0) {
    p0ReviewResults.push(...complianceP0Results)
    for (const r of complianceP0Results) {
      p0Issues.push({
        priority: "P0",
        gate: "consistency",
        severity: r.severity,
        type: r.type,
        message: r.message,
        evidence: r.evidence,
        suggestion: r.suggestion,
      })
    }
  }
  const bodySha256 = await computeMechanicalGateBodySha256(options.rawText)
  const exclamationSplit = evaluateMechanicalExclamationSplit(options.body, inputs.bookRulesLoad.rules, p1ReviewResults)
  const { paragraphRhythm, textHygiene } = evaluateMechanicalWaveCGates(options.rawText, options.body, inputs.bookRulesLoad.rules, p1ReviewResults)
  const slopSignals = collectSlopAndPinpointSignals(options.body, options.detailLevel, inputs.tieredDeAiTable, p1ReviewResults)
  const styleSignals = collectMechanicalStyleSignals(options.body, inputs.characterNames, inputs.statReport, p1ReviewResults)
  const { avoidWordHits, nonWhitespaceChars, lineCount, lengthStatus } =
    collectMechanicalAvoidAndLengthSignals(
      options.body, inputs.userMemoryStore, options.lengthSpec, p1ReviewResults, slopSignals.lineCount,
    )
  const buckets = summarizeMechanicalBuckets(p0Issues, p1ReviewResults, options.detailLevel, slopSignals.pinpointTruncated, slopSignals.pinpointTotalCount)
  const bodyStats: MechanicalGateReport["bodyStats"] = {
    rawChars: options.rawText.length, bodyChars: options.body.length, nonWhitespaceChars, lineCount,
    lengthSpec: options.lengthSpec, lengthStatus,
  }
  const meta: MechanicalGateReport["meta"] = {
    llmCalls: 0, diskWrites: 0, note: "本报告由零 LLM、零写盘的确定性机械预检生成，不等同于完整语义审查。",
  }
  const reportCtx = {
    options, bodySha256, exclamationSplit, paragraphRhythm, textHygiene, zeroFrameSeam: inputs.zeroFrameSeam, buckets, bodyStats, meta, slopSignals, styleSignals,
    statReport: inputs.statReport, avoidWordHits, bookRulesMetric,
  }
  return options.detailLevel === "compact"
    ? buildMechanicalCompactReport(reportCtx)
    : buildMechanicalFullReport({ ...reportCtx, p0ReviewResults, p1ReviewResults })
}
