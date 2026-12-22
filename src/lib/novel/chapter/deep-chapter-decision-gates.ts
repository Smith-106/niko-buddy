/**
 * deep-chapter-decision-gates — 决策门纯函数子模块（arch-risk W4 god-object 拆分）。
 *
 * 从 deep-chapter-generation.ts 抽出的自足纯函数块：决策门类型 +
 * buildDecisionGates/collect*Issues/createEmpty*。接口与实现原样搬迁，
 * 主文件只做编排——改决策门逻辑不再动 3000 行编排体。
 */

import type { DraftGateStatus } from "../lifecycle-types"
import {
  resolveAuditDimensionId,
  resolveReviewGateKey,
  type NovelReviewResult,
} from "../review/review-adapter"
import {
  getExplicitUpgradeThreshold,
  getUpgradeThreshold,
  getRepairScope,
  GATE_MAPPING,
  normalizeAuditGenre,
  type AuditDimensionId,
} from "../review/audit-taxonomy"

export type DeepChapterDecisionGateKey = "consistency" | "anti_ai" | "quality"
export type DeepChapterGateVerdict = "pending" | "pass" | "warning" | "fail" | "manual_review"
export type SixDimStatus = "complete" | "partial_failed" | "failed" | "skipped"

export interface SixDimGateMetadata {
  status?: SixDimStatus
  coreFailed?: boolean
}

export interface DeepChapterDecisionGate {
  status: "pending" | "passed" | "failed"
  verdict: DeepChapterGateVerdict
  findings: NovelReviewResult[]
  repair_suggestions: string[]
  retry_count: number
  updated_at?: string
  manual_review_required?: boolean
  /**
   * 仅 P0/P1 门在显式题材阈值（GENRE_UPGRADE_THRESHOLDS）命中时填充：
   * 记录触发 warn→fail 升级的规范 37 维 AuditDimensionId 列表，
   * 供 collectBlockingIssues 精准收集升级阻断告警（P2 quality 永不使用）。
   */
  upgraded_warning_dimensions?: AuditDimensionId[]
}

export interface DeepChapterDecisionGates {
  consistency: DeepChapterDecisionGate
  anti_ai: DeepChapterDecisionGate
  quality: DeepChapterDecisionGate
  overall: DeepChapterGateVerdict
  /** DEF-032: 6-dim 审查执行健康态，用于阻断 6-dim 全挂或核心维失败时的自动采纳。 */
  six_dim_status?: SixDimStatus
  /** DEF-032: 核心一致性/连续性维度（consistency/continuity）是否发生 executionFailed。 */
  six_dim_core_failed?: boolean
}

export function createEmptyDecisionGate(): DeepChapterDecisionGate {
  return {
    status: "pending",
    verdict: "pending",
    findings: [],
    repair_suggestions: [],
    retry_count: 0,
  }
}

export function emptyDecisionGates(): DeepChapterDecisionGates {
  return {
    consistency: createEmptyDecisionGate(),
    anti_ai: createEmptyDecisionGate(),
    quality: createEmptyDecisionGate(),
    overall: "pending",
  }
}

/**
 * 解析审查 finding type → 三门控键（consistency / anti_ai / quality）。
 * DEBT-20260824-T24-02 偿还：已迁移到 review-adapter.resolveReviewGateKey
 * （GATE_MAPPING 唯一真源），normalize 口径（trim + lowercase）一致。
 */
function resolveDecisionGateKey(type: string): DeepChapterDecisionGateKey {
  return resolveReviewGateKey(type) as DeepChapterDecisionGateKey
}

function uniqueSuggestions(findings: NovelReviewResult[]): string[] {
  return [...new Set(
    findings
      .map((item) => item.suggestion?.trim())
      .filter((value): value is string => Boolean(value)),
  )]
}

/**
 * ISS-20260709-044 去耦合：单门 verdict 显式分支（行为等价）。
 *
 * 解开前：`createGate` 内 `status` 与 `verdict` 由同一嵌套三元一次算出，WARNING 路由
 * （collectRepairIssues）与 verdict 判定字面交织——读者无法分辨“门状态机”与“修复路由”边界。
 * 解开后：状态（resolveGateStatus）与裁决（本函数）各自显式 if/else；路由函数只读
 * `severity`（见 collectRepairIssues），三者经真值表 spec 锁定（p1-iss-044-gate-verdict.spec.ts）。
 * 真值表（与改前三元逐项等价）：manualReview+（error|升级）→ manual_review；
 * （error|升级）→ fail；warning → warning；否则 pass。
 */
export function resolveGateVerdict(input: {
  hasError: boolean
  upgradedToFail: boolean
  hasWarning: boolean
  manualReviewRequired: boolean
}): DeepChapterGateVerdict {
  if (input.manualReviewRequired && (input.hasError || input.upgradedToFail)) {
    return "manual_review"
  }
  if (input.hasError || input.upgradedToFail) {
    return "fail"
  }
  if (input.hasWarning) {
    return "warning"
  }
  return "pass"
}

export function resolveGateStatus(input: {
  hasError: boolean
  upgradedToFail: boolean
}): "passed" | "failed" {
  if (input.hasError || input.upgradedToFail) {
    return "failed"
  }
  return "passed"
}

/**
 * S1-B: 统计单个 P0/P1 门内命中显式题材阈值（GENRE_UPGRADE_THRESHOLDS，不回退默认阈值 3）
 * 的 warning 规范维度列表；按维度首次出现顺序去重返回。
 */
function collectUpgradedWarningDimensions(
  findings: readonly NovelReviewResult[],
  normalizedGenre: string | undefined,
): AuditDimensionId[] {
  if (normalizedGenre === undefined) return []
  const counts = new Map<AuditDimensionId, number>()
  for (const item of findings) {
    if (item.severity !== "warning") continue
    const dimId = resolveAuditDimensionId(item)
    if (!dimId) continue
    counts.set(dimId, (counts.get(dimId) ?? 0) + 1)
  }
  const upgraded: AuditDimensionId[] = []
  for (const [dimId, count] of counts) {
    const threshold = getExplicitUpgradeThreshold(normalizedGenre, dimId)
    if (threshold !== undefined && count >= threshold) {
      upgraded.push(dimId)
    }
  }
  return upgraded
}

export function buildDecisionGates(
  reviewResults: NovelReviewResult[],
  retryCount: number,
  manualReviewRequired = false,
  genre?: string,
  semanticReviewCompleted = true,
  sixDimMeta?: SixDimGateMetadata,
): DeepChapterDecisionGates {
  const grouped: Record<DeepChapterDecisionGateKey, NovelReviewResult[]> = {
    consistency: [],
    anti_ai: [],
    quality: [],
  }
  for (const item of reviewResults) {
    grouped[resolveDecisionGateKey(item.type)].push(item)
  }
  const updatedAt = new Date().toISOString()
  const normalizedGenre = normalizeAuditGenre(genre)
  const createGate = (findings: NovelReviewResult[], gateKey: DeepChapterDecisionGateKey): DeepChapterDecisionGate => {
    const hasError = findings.some((item) => item.severity === "error")
    if (!semanticReviewCompleted && !hasError) {
      return { ...createEmptyDecisionGate(), findings, retry_count: retryCount }
    }
    const hasWarning = findings.some((item) => item.severity === "warning")
    const warningCount = findings.filter((item) => item.severity === "warning").length
    const upgradedWarningDims =
      gateKey === "quality"
        ? []
        : collectUpgradedWarningDimensions(findings, normalizedGenre)
    // 53 号报告 P0-3 接线② + S1-B：题材级 warn→fail 升级（inkos getUpgradeThreshold 模式，AGPL 只借模式）。
    // - P2 quality：仅 genre 已传且 warning 总数 >= getUpgradeThreshold 时升级（保持既有默认阈值 3 兼容，非阻断）；
    // - P0/P1：仅在显式注册的 GENRE_UPGRADE_THRESHOLDS 命中时升级（绝不回退默认阈值 3，避免未注册题材误升级）。
    const upgradedToFail =
      gateKey === "quality"
        ? normalizedGenre !== undefined &&
          !hasError &&
          hasWarning &&
          warningCount >= getUpgradeThreshold(normalizedGenre, GATE_MAPPING.quality.dimensionIds[0])
        : !hasError && upgradedWarningDims.length > 0
    // ISS-20260709-044: 状态与裁决分两步显式分支（与改前嵌套三元逐项等价）。
    const status = resolveGateStatus({ hasError, upgradedToFail })
    return {
      status,
      verdict: resolveGateVerdict({ hasError, upgradedToFail, hasWarning, manualReviewRequired }),
      findings,
      repair_suggestions: uniqueSuggestions(findings),
      retry_count: retryCount,
      updated_at: updatedAt,
      manual_review_required: manualReviewRequired && (hasError || upgradedToFail) ? true : undefined,
      ...(gateKey !== "quality" && upgradedWarningDims.length > 0
        ? { upgraded_warning_dimensions: upgradedWarningDims }
        : {}),
    }
  }
  const gates: DeepChapterDecisionGates = {
    consistency: createGate(grouped.consistency, "consistency"),
    anti_ai: createGate(grouped.anti_ai, "anti_ai"),
    quality: createGate(grouped.quality, "quality"),
    overall: "pass",
  }
  // ISS-20260709-044: overall 经显式分支函数聚合（与改前 CORR-108 注释块逐项等价）。
  gates.overall = resolveOverallVerdict(gates, manualReviewRequired)
  if (!semanticReviewCompleted && gates.overall === "pass") gates.overall = "pending"
  // DEF-032: 透传或从 findings 自动推导 6-dim 失败态，防止 6-dim 全挂 / 核心维执行失败被下游视为干净 pass。
  const inferredSixDimFailed = reviewResults.some((item) => item.message.startsWith("[6-dim review unavailable:"))
  const inferredCoreDimFailed = reviewResults.some((item) => {
    if (item.relatedMemory !== "dimension-execution-failed") return false
    const normalizedType = (item.type || "").trim().toLowerCase()
    return (
      normalizedType === "consistency"
      || normalizedType === "continuity"
      || resolveDecisionGateKey(item.type) === "consistency"
    )
  })
  const inferredAnyDimFailed = reviewResults.some(
    (item) => item.relatedMemory === "dimension-execution-failed",
  )
  const resolvedSixDimStatus: SixDimStatus | undefined =
    sixDimMeta?.status
    ?? (inferredSixDimFailed ? "failed" : inferredAnyDimFailed ? "partial_failed" : undefined)
  const resolvedCoreFailed: boolean | undefined =
    sixDimMeta?.coreFailed !== undefined
      ? sixDimMeta.coreFailed
      : inferredCoreDimFailed
        ? true
        : undefined
  if (resolvedSixDimStatus !== undefined) {
    gates.six_dim_status = resolvedSixDimStatus
  }
  if (resolvedCoreFailed === true) {
    gates.six_dim_core_failed = true
  }
  return gates
}

/**
 * ISS-20260709-044 去耦合：overall 聚合显式分支（行为等价）。
 * CORR-108 (ADR-17 priority: Consistency > Anti-AI > Quality)：任一门 failed →
 * overall fail（Quality-failure 不被 Anti-AI warning 掩盖）；manualReviewRequired +
 * 任一 failed → manual_review；否则任一 warning → warning；否则 pass。
 * 本函数只读各门已算好的 status/verdict，不再参与单门判定——与 WARNING 路由
 * （collectRepairIssues，只读 severity）彻底解开：判定归判定，路由归路由。
 */
export function resolveOverallVerdict(
  gates: Pick<DeepChapterDecisionGates, "consistency" | "anti_ai" | "quality">,
  manualReviewRequired: boolean,
): DeepChapterGateVerdict {
  const anyFailed =
    gates.consistency.status === "failed" ||
    gates.anti_ai.status === "failed" ||
    gates.quality.status === "failed"
  if (manualReviewRequired && anyFailed) {
    return "manual_review"
  }
  if (anyFailed) {
    return "fail"
  }
  if (
    gates.consistency.verdict === "warning" ||
    gates.anti_ai.verdict === "warning" ||
    gates.quality.verdict === "warning"
  ) {
    return "warning"
  }
  return "pass"
}

/**
 * 收集单门阻断项（单一真源，供 `collectBlockingIssues` 与 `revision-verdict-guard` 复用）：
 * - 仅当 `gate.status === "failed"` 时生效，否则返回空数组；
 * - 收集全部 `severity === "error"` finding；
 * - 对 P0/P1 门（`gateKey !== "quality"`），额外收集命中显式题材升级维度 `upgraded_warning_dimensions` 的 `warning`；
 * - P2 `quality` 门严格仅收 `error`，守恒 `isNonBlockingQualityUpgrade` 非阻断语义。
 */
export function collectGateBlockingIssues(
  gate: DeepChapterDecisionGate,
  gateKey: DeepChapterDecisionGateKey,
): NovelReviewResult[] {
  if (gate.status !== "failed") return []
  const blocking: NovelReviewResult[] = []
  const upgradedDims =
    gateKey !== "quality" && gate.upgraded_warning_dimensions?.length
      ? new Set<AuditDimensionId>(gate.upgraded_warning_dimensions)
      : undefined
  for (const finding of gate.findings) {
    if (finding.severity === "error") {
      blocking.push(finding)
      continue
    }
    if (upgradedDims && finding.severity === "warning") {
      const dimId = resolveAuditDimensionId(finding)
      if (dimId && upgradedDims.has(dimId)) {
        blocking.push(finding)
      }
    }
  }
  return blocking
}

export function collectBlockingIssues(decisionGates: DeepChapterDecisionGates): NovelReviewResult[] {
  // CORR-005 fix: accumulate error-severity findings across ALL failed gates.
  // S1-B: for failed P0/P1 gates, also include warnings matching explicit upgraded_warning_dimensions;
  // P2 quality strictly remains error-only so isNonBlockingQualityUpgrade never becomes blocking.
  const blocking: NovelReviewResult[] = []
  for (const gateKey of ["consistency", "anti_ai", "quality"] as const) {
    blocking.push(...collectGateBlockingIssues(decisionGates[gateKey], gateKey))
  }
  return blocking
}

/**
 * S1-C: 按 `audit-taxonomy.ts` 的 `RepairScope`（`resettle_only` vs 其余）拆分阻断项。
 * 注意：`RepairScope` 控制阶段5前置机械重结算还是进入正文返修循环，与 `arbiter-triage.ts`
 * 的 `ArbiterInterventionScope`（`"none" | "hot_fix" | "revise"`）分属不同契约，禁止混淆。
 */
export function partitionBlockingIssuesByScope(
  decisionGates: DeepChapterDecisionGates,
  genre?: string,
): { resettle: NovelReviewResult[]; rewrite: NovelReviewResult[] } {
  const blocking = collectBlockingIssues(decisionGates)
  const normalizedGenre = normalizeAuditGenre(genre)
  if (normalizedGenre === undefined) {
    return { resettle: [], rewrite: blocking }
  }
  const resettle: NovelReviewResult[] = []
  const rewrite: NovelReviewResult[] = []
  for (const finding of blocking) {
    const dimId =
      resolveAuditDimensionId(finding)
      ?? GATE_MAPPING[resolveDecisionGateKey(finding.type)].dimensionIds[0]
    const scope = getRepairScope(normalizedGenre, dimId)
    if (scope === "resettle_only") {
      resettle.push(finding)
    } else {
      rewrite.push(finding)
    }
  }
  return { resettle, rewrite }
}

/**
 * S1-C: 收集当前阻断项中题材路由为 `resettle_only` 的子集（纯函数）。
 */
export function collectResettleIssues(
  decisionGates: DeepChapterDecisionGates,
  genre?: string,
): NovelReviewResult[] {
  return partitionBlockingIssuesByScope(decisionGates, genre).resettle
}

/**
 * F-003 (ANL-010): route WARNING-severity review findings to the stage-5
 * repair loop. Error-only collectBlockingIssues MUST stay that way —
 * warnings never block, but SHOULD reach the repair model. Exported for TS-01.
 *
 * ISS-20260709-044: WARNING 路由唯一入口，只读 finding.severity，不读/不写门 verdict。
 */
export function collectRepairIssues(
  decisionGates: DeepChapterDecisionGates,
  genre?: string,
): NovelReviewResult[] {
  const warnings: NovelReviewResult[] = []
  const normalizedGenre = normalizeAuditGenre(genre)
  for (const gateKey of ["consistency", "anti_ai", "quality"] as const) {
    const gate = decisionGates[gateKey]
    // 53 号报告 P0-3 接线③ additive: 题材级 repair_scope 路由 (inkos
    // getRepairScope 模式)。scope=warn_only/resettle_only 的门不进自动修复。
    if (normalizedGenre !== undefined) {
      const scope = getRepairScope(normalizedGenre, GATE_MAPPING[gateKey].dimensionIds[0])
      if (scope === "warn_only" || scope === "resettle_only") continue
    }
    for (const finding of gate.findings) {
      if (finding.severity === "warning") {
        warnings.push(finding)
      }
    }
  }
  return warnings
}

const LITERARY_POLISH_TYPES: ReadonlySet<string> = new Set<string>([
  "plot",
  "thrill",
  "pacing",
  "pull",
  "quality",
  ...GATE_MAPPING.quality.dimensionIds,
])

function isLiteraryPolishType(normalizedType: string): boolean {
  if (!normalizedType || resolveDecisionGateKey(normalizedType) !== "quality") return false
  return (
    LITERARY_POLISH_TYPES.has(normalizedType)
    || normalizedType.includes("thrill")
    || normalizedType.includes("pacing")
    || normalizedType.includes("pull")
    || normalizedType.includes("plot")
  )
}

/**
 * Track B literary polish (optional, post Track A gate-green):
 * Quality 12-dim + legacy thril/pacing/pull warnings only. Never includes consistency/anti_ai findings.
 */
export function collectLiteraryPolishIssues(decisionGates: DeepChapterDecisionGates): NovelReviewResult[] {
  const out: NovelReviewResult[] = []
  for (const finding of collectRepairIssues(decisionGates)) {
    const t = (finding.type || "").toLowerCase()
    if (isLiteraryPolishType(t)) {
      out.push(finding)
    }
  }
  const quality = decisionGates.quality
  for (const finding of quality.findings) {
    if (finding.severity === "error") continue
    const t = (finding.type || "").toLowerCase()
    if (isLiteraryPolishType(t)) {
      if (!out.some((x) => x.message === finding.message)) out.push(finding)
    }
  }
  return out
}

/**
 * N-4: 守恒 Consistency(P0) > Anti-AI(P1) > Quality(P2) 优先级。
 * 仅当 P0 与 P1 均已通过（passed）、Quality 门因题材 warning 阈值升级为 failed
 * 且不含任何 severity === "error" 阻断项时，判定为非阻断质量升级（不死锁草稿采纳，
 * 且 Stage 5.7 / Stage 7.6 复核亦按同源语义豁免，避免误回滚抛光/去AI味成果）。
 */
export function isNonBlockingQualityUpgrade(gates: DeepChapterDecisionGates): boolean {
  return (
    gates.consistency.status === "passed"
    && gates.anti_ai.status === "passed"
    && gates.quality.status === "failed"
    && !gates.quality.findings.some((item) => item.severity === "error")
  )
}

function isQualityOnlyFailure(gates: DeepChapterDecisionGates): boolean {
  return (
    gates.consistency.status === "passed"
    && gates.anti_ai.status === "passed"
    && gates.quality.status === "failed"
  )
}

function isBlockedByDecisionGates(
  gates: DeepChapterDecisionGates,
  strictQualityBlocking: boolean,
  qualityFailExempt: boolean,
): boolean {
  if (gates.consistency.status === "failed" || gates.anti_ai.status === "failed") {
    return true
  }
  const hasStrictQualityError =
    strictQualityBlocking
    && gates.quality.status === "failed"
    && gates.quality.findings.some((item) => item.severity === "error")
  if (hasStrictQualityError) return true
  return gates.overall === "fail" && !qualityFailExempt
}

function isHealthyForAutoAdoption(
  gates: DeepChapterDecisionGates,
  evidence: {
    reviewed: boolean
    sixDimStatus?: SixDimStatus
    sixDimCoreFailed?: boolean
  },
  qualityFailExempt: boolean,
): boolean {
  const effectiveSixDimStatus = evidence.sixDimStatus ?? gates.six_dim_status
  const effectiveSixDimCoreFailed = evidence.sixDimCoreFailed === true || gates.six_dim_core_failed === true
  if (effectiveSixDimStatus === "failed" || effectiveSixDimCoreFailed) {
    return false
  }
  const consistencyReadable =
    gates.consistency.status === "passed"
    && (gates.consistency.verdict === "pass" || gates.consistency.verdict === "warning")
  const overallReadable =
    gates.overall === "pass" || gates.overall === "warning" || qualityFailExempt
  return evidence.reviewed && consistencyReadable && overallReadable
}

/**
 * 草稿采纳门控裁决（守恒 Consistency(P0) > Anti-AI(P1) > Quality(P2) 与 rule-stack.ts P2 非短路口径）：
 * - P0 (`consistency`) 或 P1 (`anti_ai`) 失败 → 恒返回 `"blocked"`（绝不被 Quality 覆盖）；
 * - P2 (`quality`) 默认仅作建议/告警提示，**不阻断草稿采纳**（包括题材 warning 升级与普通 quality error）；
 * - 仅当调用方显式开启 `evidence.strictQualityBlocking === true` 策略时，P2 `quality` 门内真实 `error`
 *   才会阻断草稿采纳返回 `"blocked"`。
 */
export function decideDraftAdoptionGate(
  gates: DeepChapterDecisionGates,
  evidence: {
    reviewed: boolean
    manualReviewRequired?: boolean
    partial?: boolean
    sixDimStatus?: SixDimStatus
    sixDimCoreFailed?: boolean
    /** 显式严格质量拦截策略开关（默认 false：P2 Quality 仅建议/告警，不阻断草稿采纳）。 */
    strictQualityBlocking?: boolean
  },
): DraftGateStatus {
  if (evidence.partial) return "partial"
  if (evidence.manualReviewRequired || gates.overall === "manual_review") return "manual_review"
  const strictQualityBlocking = evidence.strictQualityBlocking === true
  const qualityFailExempt =
    isNonBlockingQualityUpgrade(gates)
    || (!strictQualityBlocking && isQualityOnlyFailure(gates))
  if (isBlockedByDecisionGates(gates, strictQualityBlocking, qualityFailExempt)) {
    return "blocked"
  }
  // DEF-032: 6-dim 审查完全失败或核心一致性/连续性维度 executionFailed 时，禁止返回 "passed" 自动采纳。
  return isHealthyForAutoAdoption(gates, evidence, qualityFailExempt) ? "passed" : "unassessed"
}
