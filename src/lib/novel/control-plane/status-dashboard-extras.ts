// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * status-dashboard-extras.ts — `ops.status_dashboard` 的零 LLM 投影健康度与长篇资产启用度聚合（Issues #64, #65）。
 *
 * 从 `main-control-steward-ops.ts` 拆出，保持主文件简洁且所有读取均优雅降级、零 LLM、零写盘。
 */

import { listPostAcceptProposals } from "../chapter/accept-draft-with-ingest"
import { getCharacterAuraBindings, listCharacterAuras } from "../character/character-aura"
import { loadCognitionState } from "../character/character-cognition"
import { loadResourceLedger } from "../memory/resource-ledger"
import { loadStoryCompass } from "../planning/story-compass"
import { loadSubplotBoard } from "../planning/subplot-board"
import { loadProjectionStatusLedger, type ProjectionStatusLedger } from "../projection-status-ledger"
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

export async function collectStatusDashboardExtras(
  projectPath: string,
  arcBeatCount: number,
): Promise<{
  projectionHealth: ProjectionHealthSummary
  longformAssets: LongformAssetsOverview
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
  }
}
