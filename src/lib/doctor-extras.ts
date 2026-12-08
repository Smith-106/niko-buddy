import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { getCanonRevision, loadFanficMergeProposal } from "@/lib/novel/canon"
import { getWikiFtsStatsNative, loadFtsIndex } from "@/lib/novel/context"
import { loadInteractiveGraph, validateInteractiveGraph } from "@/lib/novel/export-kit"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { lintProjectOpenKbWiki, type OpenKbLintReport } from "@/lib/novel/governance"
import {
  allocateVolumeArc,
  arcSegmentForChapter,
  getChapterVolumes,
} from "@/lib/novel/director"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  buildRedactedDiagnosticBundle,
  DiagnosticBundleAuthorizationError,
  type RedactedDiagnosticBundle,
} from "@/lib/novel/tools"
import type { PipelineTimingSummary } from "@/lib/novel/pipeline"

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

export interface DoctorExtrasCollected extends Record<string, unknown> {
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
}

export async function collectDoctorExtras(projectPath: string): Promise<DoctorExtrasCollected> {
  const pp = normalizePath(projectPath)
  // 首 tick 并行派发全部 IO：避免串行 await 把读盘拖到测试 mockClear() 之后（dashboard-view 竞态）且更快。
  const [canonRev, ftsIdx, ftsNativeStats, status, proposal, drafts, graph, openKbLint] = await Promise.all([
    getCanonRevision(pp).catch((err) => { logger.warn("DoctorExtras", "getCanonRevision failed", { error: toErrorMessage(err) }); return 0 }),
    loadFtsIndex(pp).catch((err) => { logger.warn("DoctorExtras", "loadFtsIndex failed", { error: toErrorMessage(err) }); return null }),
    getWikiFtsStatsNative(pp).catch((err) => { logger.warn("DoctorExtras", "getWikiFtsStatsNative failed", { error: toErrorMessage(err) }); return null }),
    loadNovelSessionStatus(pp).catch((err) => { logger.warn("DoctorExtras", "loadNovelSessionStatus failed", { error: toErrorMessage(err) }); return null }),
    loadFanficMergeProposal(pp).catch((err) => { logger.warn("DoctorExtras", "loadFanficMergeProposal failed", { error: toErrorMessage(err) }); return null }),
    listDirectory(`${pp}/.novel/translation-drafts`)
      .then((tree) => tree.filter((n) => !n.is_dir).length)
      .catch((err) => { logger.warn("DoctorExtras", "listDirectory translation-drafts failed", { error: toErrorMessage(err) }); return 0 }),
    loadInteractiveGraph(pp).catch((err) => { logger.warn("DoctorExtras", "loadInteractiveGraph failed", { error: toErrorMessage(err) }); return null }),
    lintProjectOpenKbWiki(pp).catch((err) => { logger.warn("DoctorExtras", "lintProjectOpenKbWiki failed", { error: toErrorMessage(err) }); return null }),
  ])
  const canonDualWriteEnabled = canonRev > 0
  const ftsIndexReady = ftsIdx !== null || Boolean(ftsNativeStats?.ready)
  let budgetTasks: DoctorExtrasCollected["budgetTasks"] = []
  let budgetCompleted: string[] = []
  let budgetTotals: DoctorExtrasCollected["budgetTotals"] = { tokenCost: 0, latencyMs: 0, entries: 0 }
  let volumeArc: DoctorExtrasCollected["volumeArc"] = null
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
  // volumeArc 真源：卷纲 frontmatter（chapter_range_*）定位当前卷 + allocateVolumeArc 派段。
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
  const fanficMergePending = proposal
    ? { sourceBookId: proposal.sourceBookId, mode: proposal.mode }
    : null
  const playGraphErrors = graph
    ? validateInteractiveGraph(graph).filter((d) =>
        ["missing_start", "dangling_edge", "empty_choice"].includes(d.code),
      ).length
    : 0
  const openKbLintIssues = openKbLint ? openKbLint.issueCount : 0
  const openKbLintSummary: DoctorOpenKbLintSummary | null = openKbLint
    ? {
        scannedPages: openKbLint.scannedPages,
        errorCount: openKbLint.errorCount,
        warnCount: openKbLint.warnCount,
        byDimension: openKbLint.byDimension,
      }
    : null
  return {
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
): Promise<{ ok: boolean; detail: string; pathStats?: VectorPathExistenceStats }> {
  try {
    const pp = normalizePath(projectPath)
    const mod = await import("@/lib/embedding")
    const expectedPageIds = await mod.listExpectedVectorPageIds(pp)
    const report = await mod.vectorReconcilePages(pp, expectedPageIds, { pruneStale: true })
    if (report.skipped === true) {
      return { ok: true, detail: "已跳过（无预置索引清单，请先触发索引构建）" }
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
