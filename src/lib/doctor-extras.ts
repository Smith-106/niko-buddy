import { listDirectory, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { getCanonRevision, loadFactsFile, loadFanficMergeProposal, summarizeFactsStore } from "@/lib/novel/canon"
import { getWikiFtsStatsNative, loadFtsIndex } from "@/lib/novel/context"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { lintProjectOpenKbWiki, type OpenKbLintIssue, type OpenKbLintReport } from "@/lib/novel/governance"
import type { DoctorLegacyFactsHealth } from "@/lib/novel/governance/doctor"
import {
  allocateVolumeArc,
  arcSegmentForChapter,
  getChapterVolumes,
} from "@/lib/novel/director"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { PromotionStore } from "@/lib/novel/memory/promotion-bridge"
import {
  buildRedactedDiagnosticBundle,
  DiagnosticBundleAuthorizationError,
  type RedactedDiagnosticBundle,
} from "@/lib/novel/tools"
import type { PipelineTimingSummary } from "@/lib/novel/pipeline"
import { readOnboardingFunnelMetrics, type OnboardingFunnelMetrics } from "@/lib/onboarding-funnel"
import { getWriterPluginStatus } from "@/lib/antigravity-acp-client"
import {
  buildWorkspaceMaintenanceHints,
  type WorkspaceMaintenanceHint,
} from "@/lib/workspace-health-probes"

export interface VectorPathExistenceStats {
  expectedCount: number
  presentCount: number
  missingCount: number
  deletedCount: number
  failedCount: number
  inSync: boolean
}

export interface DoctorOpenKbLintSummary {
  scannedPages: number
  errorCount: number
  warnCount: number
  byDimension: OpenKbLintReport["byDimension"]
}

export interface DoctorOpenKbLintIssueDetail {
  file: string
  line?: number
  dimension: OpenKbLintIssue["dimension"]
  severity: OpenKbLintIssue["severity"]
  message: string
  target?: string
}

export interface DoctorExtrasCollected extends Record<string, unknown> {
  /** 当 status.json 已由 collectDoctorExtras 成功读出时透传 true，避免 runProjectDoctor 重复读盘。 */
  statusJsonExists?: boolean
  /** 当章节备份目录已并行检查时透传，避免 runProjectDoctor 二次 listDirectory。 */
  backupsPresent?: boolean
  canonDualWriteEnabled: boolean
  ftsIndexReady: boolean
  budgetTasks: ReadonlyArray<{ taskId: string }>
  budgetCompleted: string[]
  /** 累计台账：stage_metrics tokenCost/latencyMs 求和（真源 status.json）。 */
  budgetTotals: { tokenCost: number; latencyMs: number; entries: number }
  volumeArc: { volumeNumber: number; segment: string | null; completedInVolume: number } | null
  fanficMergePending: { sourceBookId: string; mode: string } | null
  translationDraftCount: number
  playGraphErrors: number
  openKbLintIssues: number
  openKbLintSummary: DoctorOpenKbLintSummary | null
  /** #196.13：透传 OpenKB Linter 逐条问题明细（含 file/line/message/severity）供 Doctor UI 展示。 */
  openKbLintIssueDetails: DoctorOpenKbLintIssueDetail[]
  /** Issue #148：只读探测 facts.json 取代与 promotions.json 索引模式健康度（绝不写盘）。 */
  legacyFactsHealth?: DoctorLegacyFactsHealth | null
  /** 本地隐私保留的新手引导漏斗快照（用于自检诊断与用户授权诊断包）。 */
  onboardingFunnel: OnboardingFunnelMetrics | null
  /** Issue #210-8：只读工作区维护提示（写作插件版本漂移探测）。 */
  workspaceMaintenanceHints?: WorkspaceMaintenanceHint[]
}

async function readLegacyFactsSummary(pp: string): Promise<{
  present: boolean
  factsTotal: number
  supersededFactsCount: number
  unstructuredFactsCount: number
  enrichableFactsCount: number
  potentialSupersedeCount: number
  factsNeedBackfill: boolean
}> {
  const empty = {
    present: false,
    factsTotal: 0,
    supersededFactsCount: 0,
    unstructuredFactsCount: 0,
    enrichableFactsCount: 0,
    potentialSupersedeCount: 0,
    factsNeedBackfill: false,
  }
  try {
    const rawFacts = await readFile(`${pp}/.novel/facts.json`)
    if (typeof rawFacts !== "string" || rawFacts.trim().length === 0) return empty
    const loaded = loadFactsFile(rawFacts)
    const summary = summarizeFactsStore(loaded)
    const { sanitizeAndSupersedeLegacyFacts } = await import("@/lib/novel/chapter")
    const dryRun = sanitizeAndSupersedeLegacyFacts(loaded)
    return {
      present: true,
      factsTotal: summary.total,
      supersededFactsCount: summary.superseded,
      unstructuredFactsCount: loaded.facts.filter((f) => f.predicate === "状态").length,
      enrichableFactsCount: dryRun.predicatesEnriched,
      potentialSupersedeCount: dryRun.supersededCount,
      factsNeedBackfill: dryRun.changed || (summary.total >= 20 && summary.superseded === 0),
    }
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("DoctorExtras", "collectLegacyFactsHealth read facts.json failed", {
        error: toErrorMessage(err),
      })
    }
    return empty
  }
}

async function readLegacyPromotionsSummary(pp: string): Promise<{
  present: boolean
  promotionsMissingIndexModeCount: number
  promotionsFtsOnlyCount: number
}> {
  const empty = { present: false, promotionsMissingIndexModeCount: 0, promotionsFtsOnlyCount: 0 }
  try {
    const rawPromotions = await readFile(`${pp}/.novel/promotions.json`)
    if (typeof rawPromotions !== "string" || rawPromotions.trim().length === 0) return empty
    const parsed = JSON.parse(rawPromotions) as Partial<PromotionStore>
    if (!parsed || typeof parsed !== "object" || !parsed.records || typeof parsed.records !== "object") {
      return empty
    }
    const { backfillLegacyPromotionIndexModes } = await import("@/lib/novel/chapter")
    const promoDryRun = backfillLegacyPromotionIndexModes(parsed as PromotionStore)
    let promotionsFtsOnlyCount = 0
    for (const rec of Object.values(parsed.records)) {
      const isCanon = rec?.channel === "canon-dual-write" || rec?.channel === "canon-backfill"
      if (isCanon && rec.indexMode === "fts_only") promotionsFtsOnlyCount += 1
    }
    return {
      present: true,
      promotionsMissingIndexModeCount: promoDryRun.backfilledCount,
      promotionsFtsOnlyCount,
    }
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("DoctorExtras", "collectLegacyFactsHealth read promotions.json failed", {
        error: toErrorMessage(err),
      })
    }
    return empty
  }
}

async function collectLegacyFactsHealth(pp: string): Promise<DoctorLegacyFactsHealth | null> {
  const [facts, promos] = await Promise.all([readLegacyFactsSummary(pp), readLegacyPromotionsSummary(pp)])
  if (!facts.present && !promos.present) return null
  return {
    factsTotal: facts.factsTotal,
    supersededFactsCount: facts.supersededFactsCount,
    unstructuredFactsCount: facts.unstructuredFactsCount,
    enrichableFactsCount: facts.enrichableFactsCount,
    potentialSupersedeCount: facts.potentialSupersedeCount,
    promotionsMissingIndexModeCount: promos.promotionsMissingIndexModeCount,
    promotionsFtsOnlyCount: promos.promotionsFtsOnlyCount,
    needsBackfill: facts.factsNeedBackfill || promos.promotionsMissingIndexModeCount > 0,
  }
}

async function resolveDoctorFtsIndexReady(pp: string): Promise<boolean> {
  // 优先检查原生 SQLite FTS5；已就绪时直接短路跳过 multi-MB fts-index.json 的全量 JSON.parse
  const nativeStats = await getWikiFtsStatsNative(pp).catch((err) => {
    logger.warn("DoctorExtras", "getWikiFtsStatsNative failed", { error: toErrorMessage(err) })
    return null
  })
  if (nativeStats?.ready) return true
  const ftsIdx = await loadFtsIndex(pp).catch((err) => {
    logger.warn("DoctorExtras", "loadFtsIndex failed", { error: toErrorMessage(err) })
    return null
  })
  return ftsIdx !== null
}

async function loadStatusAndVolumeArc(pp: string): Promise<{
  status: Awaited<ReturnType<typeof loadNovelSessionStatus>>
  volumeArc: DoctorExtrasCollected["volumeArc"]
}> {
  const status = await loadNovelSessionStatus(pp).catch((err) => {
    logger.warn("DoctorExtras", "loadNovelSessionStatus failed", { error: toErrorMessage(err) })
    return null
  })
  let volumeArc: DoctorExtrasCollected["volumeArc"] = null
  if (typeof status?.current_task?.chapter_number === "number") {
    const chapterNumber = status.current_task.chapter_number
    try {
      const volumes = await getChapterVolumes(pp, chapterNumber)
      const current = volumes.length > 0 ? volumes[0] : undefined
      if (current) {
        const start = current.chapterRangeStart ?? chapterNumber
        const end = current.chapterRangeEnd ?? chapterNumber
        const allocations = allocateVolumeArc(current.volumeNumber, start, end)
        const segment = arcSegmentForChapter(allocations, chapterNumber)
        volumeArc = {
          volumeNumber: current.volumeNumber,
          segment,
          completedInVolume: Math.max(0, chapterNumber - start + 1),
        }
      }
    } catch (err) {
      logger.warn("DoctorExtras", "getChapterVolumes failed", { error: toErrorMessage(err) })
      volumeArc = null
    }
  }
  return { status, volumeArc }
}

async function collectWorkspaceMaintenanceHints(pp: string): Promise<WorkspaceMaintenanceHint[]> {
  try {
    const status = await getWriterPluginStatus(pp)
    return buildWorkspaceMaintenanceHints({ writerPluginStatus: status })
  } catch (err) {
    logger.warn("DoctorExtras", "collectWorkspaceMaintenanceHints failed", {
      error: toErrorMessage(err),
    })
    return []
  }
}

export async function collectDoctorExtras(projectPath: string): Promise<DoctorExtrasCollected> {
  const pp = normalizePath(projectPath)
  // 首 tick 并行派发全部独立 IO（status+volumeArc 链式重叠其他重 IO，native FTS5 就绪短路跳过 fts-index.json）
  const [
    canonRev,
    ftsIndexReady,
    statusAndArc,
    proposal,
    drafts,
    openKbLint,
    backupsPresent,
    legacyFactsHealth,
    workspaceMaintenanceHints,
  ] = await Promise.all([
    getCanonRevision(pp).catch((err) => { logger.warn("DoctorExtras", "getCanonRevision failed", { error: toErrorMessage(err) }); return 0 }),
    resolveDoctorFtsIndexReady(pp),
    loadStatusAndVolumeArc(pp),
    loadFanficMergeProposal(pp).catch((err) => { logger.warn("DoctorExtras", "loadFanficMergeProposal failed", { error: toErrorMessage(err) }); return null }),
    listDirectory(`${pp}/.novel/translation-drafts`)
      .then((tree) => tree.filter((n) => !n.is_dir).length)
      .catch((err) => { logger.warn("DoctorExtras", "listDirectory translation-drafts failed", { error: toErrorMessage(err) }); return 0 }),
    lintProjectOpenKbWiki(pp).catch((err) => { logger.warn("DoctorExtras", "lintProjectOpenKbWiki failed", { error: toErrorMessage(err) }); return null }),
    listDirectory(`${pp}/.niko-buddy/chapter-backups`)
      .then((tree) => tree.some((n) => !n.is_dir))
      .catch((err) => { logger.warn("DoctorExtras", "listDirectory chapter-backups failed", { error: toErrorMessage(err) }); return false }),
    collectLegacyFactsHealth(pp).catch((err) => { logger.warn("DoctorExtras", "collectLegacyFactsHealth failed", { error: toErrorMessage(err) }); return null }),
    collectWorkspaceMaintenanceHints(pp),
  ])
  const { status, volumeArc } = statusAndArc
  const canonDualWriteEnabled = canonRev > 0
  let budgetTasks: DoctorExtrasCollected["budgetTasks"] = []
  let budgetCompleted: string[] = []
  let budgetTotals: DoctorExtrasCollected["budgetTotals"] = { tokenCost: 0, latencyMs: 0, entries: 0 }
  if (status?.current_task?.task_id) {
    budgetTasks = [{ taskId: status.current_task.task_id }]
    if (status.current_task.status === "completed") budgetCompleted = [status.current_task.task_id]
  }
  // budget 完整台账真源：status.json stage_metrics 累计（tokenCost/latencyMs/条数）。
  if (Array.isArray(status?.stage_metrics)) {
    let tokenCost = 0
    let latencyMs = 0
    for (const entry of status.stage_metrics) {
      if (typeof entry?.tokenCost === "number" && Number.isFinite(entry.tokenCost)) tokenCost += entry.tokenCost
      if (typeof entry?.latencyMs === "number" && Number.isFinite(entry.latencyMs)) latencyMs += entry.latencyMs
    }
    budgetTotals = { tokenCost, latencyMs, entries: status.stage_metrics.length }
  }
  const fanficMergePending = proposal
    ? { sourceBookId: proposal.sourceBookId, mode: proposal.mode }
    : null
  const playGraphErrors = 0
  const openKbLintIssues = openKbLint ? openKbLint.issueCount : 0
  const openKbLintSummary: DoctorOpenKbLintSummary | null = openKbLint
    ? {
        scannedPages: openKbLint.scannedPages,
        errorCount: openKbLint.errorCount,
        warnCount: openKbLint.warnCount,
        byDimension: openKbLint.byDimension,
      }
    : null
  const openKbLintIssueDetails: DoctorOpenKbLintIssueDetail[] = openKbLint
    ? (openKbLint.issues ?? []).map((issue) => ({
        file: issue.file ?? issue.path,
        ...(typeof issue.line === "number" && issue.line > 0 ? { line: issue.line } : {}),
        dimension: issue.dimension,
        severity: issue.severity,
        message: issue.message,
        ...(issue.target ? { target: issue.target } : {}),
      }))
    : []
  const onboardingFunnel = readOnboardingFunnelMetrics()
  return {
    ...(status !== null ? { statusJsonExists: true } : {}),
    backupsPresent,
    canonDualWriteEnabled,
    ftsIndexReady,
    budgetTasks,
    budgetCompleted,
    budgetTotals,
    volumeArc,
    fanficMergePending,
    translationDraftCount: drafts,
    playGraphErrors,
    openKbLintIssues,
    openKbLintSummary,
    openKbLintIssueDetails,
    ...(legacyFactsHealth ? { legacyFactsHealth } : {}),
    onboardingFunnel,
    workspaceMaintenanceHints,
  }
}

/** Issue #148：Doctor 一键自愈入口——幂等清洗回填存量 facts.json 并巡检 promotions.json 缺失 indexMode。 */
export async function safeBackfillLegacyFacts(projectPath: string): Promise<{
  ok: boolean
  detail: string
  factsUpdated: boolean
  subjectsCleaned: number
  predicatesEnriched: number
  supersededCount: number
  promotionsBackfilledCount: number
  promotionsPendingWrite: boolean
}> {
  try {
    const [{ backfillLegacyFactsAndPromotions }, { writePromotionsStore }] = await Promise.all([
      import("@/lib/novel/chapter"),
      import("@/lib/novel/memory"),
    ])
    const res = await backfillLegacyFactsAndPromotions(projectPath, { writePromotionsStore })
    const detail = `factsUpdated=${res.factsUpdated},enriched=${res.predicatesEnriched},superseded=${res.supersededCount},promotionsBackfilled=${res.promotionsBackfilledCount}`
    return {
      ok: true,
      detail,
      factsUpdated: res.factsUpdated,
      subjectsCleaned: res.subjectsCleaned,
      predicatesEnriched: res.predicatesEnriched,
      supersededCount: res.supersededCount,
      promotionsBackfilledCount: res.promotionsBackfilledCount,
      promotionsPendingWrite: res.promotionsPendingWrite,
    }
  } catch (err) {
    return {
      ok: false,
      detail: toErrorMessage(err),
      factsUpdated: false,
      subjectsCleaned: 0,
      predicatesEnriched: 0,
      supersededCount: 0,
      promotionsBackfilledCount: 0,
      promotionsPendingWrite: false,
    }
  }
}

export async function safeRebuildFtsIndex(projectPath: string): Promise<{ indexed: number; errors: string[] }> {
  try {
    const mod = await import("@/lib/novel/context")
    return await mod.rebuildWikiFtsIndex(projectPath)
  } catch (err) {
    return { indexed: 0, errors: [toErrorMessage(err)] }
  }
}

export async function safeTriggerVectorCompaction(projectPath: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const mod = await import("@/lib/embedding")
    const r = await mod.triggerIdleCompaction(projectPath)
    return { ok: true, detail: r ? "ok" : "no report" }
  } catch (err) {
    return { ok: false, detail: toErrorMessage(err) }
  }
}

export async function safeRunVectorReconcile(
  projectPath: string,
): Promise<{ ok: boolean; detail: string; skipped?: boolean; pathStats?: VectorPathExistenceStats }> {
  try {
    const pp = normalizePath(projectPath)
    const mod = await import("@/lib/embedding")
    const expectedPageIds = await mod.listExpectedVectorPageIds(pp)
    const report = await mod.vectorReconcilePages(pp, expectedPageIds, { pruneStale: true })
    if (report.skipped === true) {
      return { ok: true, skipped: true, detail: "skipped_no_manifest" }
    }
    const missingSet = new Set(report.missing_pages ?? [])
    const deletedPages = report.deleted_pages ?? []
    const failedSet = new Set(report.failed_pages ?? [])
    const presentCount = expectedPageIds.filter((id) => !missingSet.has(id) && !failedSet.has(id)).length
    const pathStats: VectorPathExistenceStats = {
      expectedCount: expectedPageIds.length,
      presentCount,
      missingCount: missingSet.size,
      deletedCount: deletedPages.length,
      failedCount: failedSet.size,
      inSync: missingSet.size === 0 && deletedPages.length === 0 && failedSet.size === 0,
    }
    const parts = [`deleted=${deletedPages.length}`]
    if (missingSet.size > 0) parts.push(`missing=${missingSet.size}`)
    if (failedSet.size > 0) parts.push(`failed=${failedSet.size}`)
    return {
      ok: true,
      detail: parts.join(","),
      pathStats,
    }
  } catch (err) {
    return { ok: false, detail: toErrorMessage(err) }
  }
}

export interface CollectUserAuthorizedDiagnosticBundleOptions {
  userAuthorized: boolean
  startupTimings?: PipelineTimingSummary | null
  configSummary?: Record<string, unknown>
  snapshotSummary?: Record<string, unknown>
  generatedAt?: string
}

/**
 * 采集并构建用户显式授权的脱敏诊断包（fail-closed：未授权时不触碰任何项目文件）。
 */
export async function collectUserAuthorizedDiagnosticBundle(
  projectPath: string,
  options: CollectUserAuthorizedDiagnosticBundleOptions,
): Promise<RedactedDiagnosticBundle> {
  if (!options || options.userAuthorized !== true) {
    throw new DiagnosticBundleAuthorizationError()
  }
  const pp = normalizePath(projectPath)
  const doctorExtras = await collectDoctorExtras(pp)
  return buildRedactedDiagnosticBundle({
    userAuthorized: true,
    generatedAt: options.generatedAt,
    doctorExtras,
    startupTimings: options.startupTimings ?? null,
    configSummary: options.configSummary,
    snapshotSummary: {
      projectPathHint: pp ? "<PROJECT_ROOT>" : "<NONE>",
      ...options.snapshotSummary,
    },
  })
}
