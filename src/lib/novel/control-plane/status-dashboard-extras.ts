// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * status-dashboard-extras.ts — `ops.status_dashboard` 的零 LLM 投影健康度与长篇资产启用度聚合（Issues #64, #65）。
 *
 * 从 `main-control-steward-ops.ts` 拆出，保持主文件简洁且所有读取均优雅降级、零 LLM、零写盘。
 */

import { canonQuery } from "@/commands/canon"
import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { CanonIndexMode } from "../canon/canon-entity-embedding"
import { loadFactsFile, summarizeFactsStore, type FactsStoreSummary } from "../canon/facts-store"
import { listPostAcceptProposals } from "../chapter/accept-draft-with-ingest"
import { isMissingFile } from "../chapter/chapter-ingest-utils"
import { getCharacterAuraBindings, listCharacterAuras } from "../character/character-aura"
import { loadCognitionState } from "../character/character-cognition"
import type { PromotionRecord } from "../memory/promotion-bridge"
import { loadResourceLedger } from "../memory/resource-ledger"
import { loadStoryCompass } from "../planning/story-compass"
import { loadSubplotBoard } from "../planning/subplot-board"
import { loadProjectionStatusLedger, type ProjectionStatusLedger } from "../projection-status-ledger"
import { auditProjectStyleDriftRadar, type StyleSchemaHealth } from "../de-ai/style-drift-radar"
import { loadWritingStyleStore } from "../skills/writing-style-store"
import { stewardCatchFallback } from "./main-control-steward-policy"

const LOG_SCOPE = "steward-ops-extras"

export interface FailedProjectionRecord {
  chapter: number
  projection: string
  error: string
  updatedAt: string
}

export interface ProjectionHealthSummary {
  failedCount: number
  communitySummaryFailedCount: number
  latestCommunitySummaryError: string | null
  failedProjections: FailedProjectionRecord[]
  warning: string | null
}

export interface LongformAssetsOverview {
  auraPresetCount: number
  auraBindingCount: number
  subplotCount: number
  activeSubplotCount: number
  emotionalArcBeatCount: number
  cognitionCharacterCount: number
  resourceLedgerCount: number
  writingStylePresetCount: number
  writingStyleSampleCount: number
  pendingProposalCount: number
  totalProposalCount: number
  storyCompassLastUpdated: string | null
  failedProjectionCount: number
  communitySummaryFailedCount: number
}

/** Issue #93：facts.json × promotions.json × LanceDB/Canon 索引诚实对账快照。 */
export interface CanonIndexReconciliation {
  factsCount: number
  activeFactsCount: number
  supersededFactsCount: number
  expiredFactsCount: number
  lancedbIndexedCount: number
  canonMaxRevision: number
  lancedbProbeAvailable: boolean
  promotedCanonCount: number
  indexMode: CanonIndexMode | "mixed" | "unknown"
  healthy: boolean
  warnings: string[]
}

export interface BuildCanonIndexReconciliationOptions {
  probeCanonQuery?: (projectPath: string) => Promise<{ total: number; max_revision: number }>
  readJsonFile?: (path: string) => Promise<string>
}

async function readFactsSummarySafe(
  pp: string,
  readJson: (path: string) => Promise<string>,
): Promise<FactsStoreSummary> {
  const path = `${pp}/.novel/facts.json`
  try {
    const raw = await readJson(path)
    return summarizeFactsStore(loadFactsFile(raw))
  } catch (err) {
    if (!(await isMissingFile(path, err))) {
      logger.warn(LOG_SCOPE, "读取 facts.json 对账摘要失败，降级为 0", { path, error: toErrorMessage(err) })
    }
    return { total: 0, active: 0, superseded: 0, expired: 0 }
  }
}

async function readPromotionIndexSummarySafe(
  pp: string,
  readJson: (path: string) => Promise<string>,
): Promise<{ promotedCanonCount: number; indexMode: CanonIndexMode | "mixed" | "unknown" }> {
  const path = `${pp}/.novel/promotions.json`
  try {
    const raw = await readJson(path)
    const parsed = JSON.parse(raw) as { records?: Record<string, Partial<PromotionRecord>> }
    const records = Object.values(parsed?.records ?? {}).filter(
      (r) => r && (r.channel === "canon-dual-write" || r.channel === "canon-backfill"),
    )
    if (records.length === 0) return { promotedCanonCount: 0, indexMode: "unknown" }
    const modes = new Set<CanonIndexMode>()
    for (const r of records) {
      if (r.indexMode === "vector" || r.indexMode === "fts_only" || r.indexMode === "skipped") {
        modes.add(r.indexMode)
      }
    }
    if (modes.size === 0) return { promotedCanonCount: records.length, indexMode: "unknown" }
    if (modes.size === 1) return { promotedCanonCount: records.length, indexMode: [...modes][0]! }
    return { promotedCanonCount: records.length, indexMode: "mixed" }
  } catch (err) {
    if (!(await isMissingFile(path, err))) {
      logger.warn(LOG_SCOPE, "读取 promotions.json 索引模式失败，降级为 unknown", { path, error: toErrorMessage(err) })
    }
    return { promotedCanonCount: 0, indexMode: "unknown" }
  }
}

function collectCanonReconciliationWarnings(input: {
  facts: FactsStoreSummary
  lancedbIndexedCount: number
  lancedbProbeAvailable: boolean
  promotedCanonCount: number
  indexMode: CanonIndexMode | "mixed" | "unknown"
}): string[] {
  const warnings: string[] = []
  const { facts, lancedbIndexedCount, lancedbProbeAvailable, promotedCanonCount, indexMode } = input
  if (facts.total > 0 && lancedbProbeAvailable && lancedbIndexedCount === 0) {
    warnings.push(
      `facts.json 存在 ${facts.total} 条事实（活跃 ${facts.active} 条），但 LanceDB/Canon 索引条目为 0，存在事实库与索引严重脱节。`,
    )
  } else if (facts.total > 0 && !lancedbProbeAvailable) {
    warnings.push(
      `facts.json 存在 ${facts.total} 条事实，但未能探测到 LanceDB/Canon 索引计数（IPC 不可用或探测异常）。`,
    )
  } else if (lancedbProbeAvailable && facts.active > 0 && lancedbIndexedCount > 0) {
    const ratio = Math.abs(facts.active - lancedbIndexedCount) / Math.max(facts.active, lancedbIndexedCount)
    if (ratio >= 0.5 && Math.abs(facts.active - lancedbIndexedCount) >= 5) {
      warnings.push(
        `facts.json 活跃事实（${facts.active}）与 LanceDB/Canon 索引条目（${lancedbIndexedCount}）差异超过 50%，建议执行索引对账或回填。`,
      )
    }
  }
  if (facts.total >= 20 && facts.superseded === 0) {
    warnings.push(
      `facts.json 已累积 ${facts.total} 条事实但 supersededFactsCount=0，建议核查跨章状态取代是否生效。`,
    )
  }
  if (indexMode === "fts_only") {
    warnings.push("Canon 晋升记录当前处于 FTS-only 降级索引模式（未写入语义向量）。")
  } else if (promotedCanonCount > 0 && indexMode === "unknown") {
    warnings.push(
      `检测到 ${promotedCanonCount} 条历史 Canon 晋升记录缺少显式 indexMode 标记（可能未真实写入向量索引）。`,
    )
  }
  return warnings
}

/**
 * Issue #93：零 LLM 构建 `facts.json` 与 LanceDB/Canon 索引的诚实对账指标，
 * 供 `status_dashboard` 与 `ops.diagnostics` 共享。
 */
export async function buildCanonIndexReconciliation(
  projectPath: string,
  options?: BuildCanonIndexReconciliationOptions,
): Promise<CanonIndexReconciliation> {
  const pp = normalizePath(projectPath)
  const readJson = options?.readJsonFile ?? ((p: string) => readFile(p))
  const probe = options?.probeCanonQuery ?? ((p: string) => canonQuery(p, { archived: false }))

  const [facts, promo, canonProbe] = await Promise.all([
    readFactsSummarySafe(pp, readJson),
    readPromotionIndexSummarySafe(pp, readJson),
    probe(pp).catch((err) => {
      logger.warn(LOG_SCOPE, "探测 LanceDB/Canon 索引计数失败（非致命降级）", { error: toErrorMessage(err) })
      return null
    }),
  ])

  const lancedbProbeAvailable = canonProbe !== null
  const lancedbIndexedCount = canonProbe ? Math.max(0, Number(canonProbe.total) || 0) : 0
  const canonMaxRevision = canonProbe ? Math.max(0, Number(canonProbe.max_revision) || 0) : 0
  const warnings = collectCanonReconciliationWarnings({
    facts,
    lancedbIndexedCount,
    lancedbProbeAvailable,
    promotedCanonCount: promo.promotedCanonCount,
    indexMode: promo.indexMode,
  })

  return {
    factsCount: facts.total,
    activeFactsCount: facts.active,
    supersededFactsCount: facts.superseded,
    expiredFactsCount: facts.expired,
    lancedbIndexedCount,
    canonMaxRevision,
    lancedbProbeAvailable,
    promotedCanonCount: promo.promotedCanonCount,
    indexMode: promo.indexMode,
    healthy: warnings.length === 0,
    warnings,
  }
}

function collectChapterFailedProjections(
  chKey: string,
  cellMap: Record<string, { status?: string; last_error?: string; updated_at?: string }>,
  out: FailedProjectionRecord[],
): void {
  const chNum = Number(chKey)
  const chapter = Number.isFinite(chNum) ? chNum : 0
  for (const [projId, entry] of Object.entries(cellMap)) {
    if (!entry || entry.status !== "failed") continue
    out.push({
      chapter,
      projection: projId,
      error: entry.last_error || "unknown error",
      updatedAt: entry.updated_at || "",
    })
  }
}

function summarizeProjectionHealth(ledger: ProjectionStatusLedger | null): ProjectionHealthSummary {
  const failedProjections: FailedProjectionRecord[] = []
  if (ledger?.chapters) {
    for (const [chKey, cellMap] of Object.entries(ledger.chapters)) {
      if (cellMap && typeof cellMap === "object") {
        collectChapterFailedProjections(chKey, cellMap, failedProjections)
      }
    }
  }
  failedProjections.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.chapter - a.chapter)

  const communityFailed = failedProjections.filter((r) => r.projection === "community_summary")
  const latestCommunitySummaryError = communityFailed[0]?.error ?? null

  let warning: string | null = null
  if (communityFailed.length > 0) {
    warning = `社区摘要投影（community_summary）已失败 ${communityFailed.length} 次（最近错误：${latestCommunitySummaryError ?? "未知错误"}）。请检查 summaryModel/extractModel 配置后调用 projection.rebuild_community_summary 重建。`
  } else if (failedProjections.length > 0) {
    warning = `检测到 ${failedProjections.length} 条派生投影失败，建议在记忆中心或通过 MCP 复查修复。`
  }

  return {
    failedCount: failedProjections.length,
    communitySummaryFailedCount: communityFailed.length,
    latestCommunitySummaryError,
    failedProjections: failedProjections.slice(0, 10),
    warning,
  }
}

export interface StyleDriftDashboardSummary {
  schemaHealth: StyleSchemaHealth
  scannedChapterCount: number
  latestChapterNumber: number | null
  hasBaseline24D: boolean
  driftStatus: string | null
  driftScore: number | null
  retentionStatus: string
  retentionScore: number
  summary: string
}

export async function collectStatusDashboardExtras(
  projectPath: string,
  arcBeatCount: number,
): Promise<{
  projectionHealth: ProjectionHealthSummary
  longformAssets: LongformAssetsOverview
  canonIndexReconciliation: CanonIndexReconciliation
  styleDriftSummary: StyleDriftDashboardSummary | null
}> {
  const [
    ledger,
    auras,
    auraBindings,
    subplotBoard,
    cognition,
    resourceLedger,
    writingStyleStore,
    proposals,
    storyCompass,
    canonIndexReconciliation,
    styleDriftReport,
  ] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "读取投影状态账本", loadProjectionStatusLedger(projectPath), null),
    stewardCatchFallback(LOG_SCOPE, "读取角色灵韵预设", listCharacterAuras(projectPath), []),
    stewardCatchFallback(LOG_SCOPE, "读取角色灵韵绑定", getCharacterAuraBindings(projectPath), []),
    stewardCatchFallback(LOG_SCOPE, "读取支线看板", loadSubplotBoard(projectPath), null),
    stewardCatchFallback(LOG_SCOPE, "读取角色认知态", loadCognitionState(projectPath), null),
    stewardCatchFallback(LOG_SCOPE, "读取资源账本", loadResourceLedger(projectPath), null),
    stewardCatchFallback(LOG_SCOPE, "读取文风库", loadWritingStyleStore(projectPath), null),
    stewardCatchFallback(LOG_SCOPE, "读取采纳后提案列表", listPostAcceptProposals(projectPath, { limit: 1 }), null),
    stewardCatchFallback(LOG_SCOPE, "读取故事罗盘", loadStoryCompass(projectPath), null),
    stewardCatchFallback(
      LOG_SCOPE,
      "构建 Canon/Facts 索引对账",
      buildCanonIndexReconciliation(projectPath),
      {
        factsCount: 0,
        activeFactsCount: 0,
        supersededFactsCount: 0,
        expiredFactsCount: 0,
        lancedbIndexedCount: 0,
        canonMaxRevision: 0,
        lancedbProbeAvailable: false,
        promotedCanonCount: 0,
        indexMode: "unknown" as const,
        healthy: true,
        warnings: [],
      },
    ),
    stewardCatchFallback(
      LOG_SCOPE,
      "构建 24 维风格漂移与黄金期摘要",
      auditProjectStyleDriftRadar(projectPath),
      null,
    ),
  ])

  const projectionHealth = summarizeProjectionHealth(ledger)
  const subplots = Array.isArray(subplotBoard?.items) ? subplotBoard.items : []
  const activeSubplotCount = subplots.filter((s) => s.status !== "resolved" && !s.abandoned).length
  const styles = Array.isArray(writingStyleStore?.styles) ? writingStyleStore.styles : []
  const writingStyleSampleCount = styles.reduce(
    (sum, item) => sum + (Array.isArray(item.profile?.samples) ? item.profile.samples.length : 0),
    0,
  )
  const cognitionCharacters = cognition?.characters ? Object.keys(cognition.characters).length : 0
  const compassUpdated = storyCompass?.lastUpdated?.trim() ? storyCompass.lastUpdated : null

  return {
    projectionHealth,
    longformAssets: {
      auraPresetCount: Array.isArray(auras) ? auras.length : 0,
      auraBindingCount: Array.isArray(auraBindings) ? auraBindings.length : 0,
      subplotCount: subplots.length,
      activeSubplotCount,
      emotionalArcBeatCount: arcBeatCount,
      cognitionCharacterCount: cognitionCharacters,
      resourceLedgerCount: Array.isArray(resourceLedger?.entries) ? resourceLedger.entries.length : 0,
      writingStylePresetCount: styles.length,
      writingStyleSampleCount,
      pendingProposalCount: proposals?.pendingCount ?? 0,
      totalProposalCount: proposals?.total ?? 0,
      storyCompassLastUpdated: compassUpdated,
      failedProjectionCount: projectionHealth.failedCount,
      communitySummaryFailedCount: projectionHealth.communitySummaryFailedCount,
    },
    canonIndexReconciliation,
    styleDriftSummary: styleDriftReport
      ? {
          schemaHealth: styleDriftReport.schemaHealth,
          scannedChapterCount: styleDriftReport.scannedChapterCount,
          latestChapterNumber: styleDriftReport.latestChapterNumber,
          hasBaseline24D: styleDriftReport.hasBaseline24D,
          driftStatus: styleDriftReport.driftRadar?.status ?? null,
          driftScore: styleDriftReport.driftRadar?.driftScore ?? null,
          retentionStatus: styleDriftReport.goldenPeriodRetention.status,
          retentionScore: styleDriftReport.goldenPeriodRetention.score,
          summary: styleDriftReport.summary,
        }
      : null,
  }
}
