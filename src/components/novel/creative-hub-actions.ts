// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * 创作中枢（CreativeHubView）纯路由映射表：
 * 将诊断发现（DoctorFinding）、下一步建议（CreativeNextItem.code）、门控阻塞、
 * 诊断结论与绑定状态映射为可点击的站内视图跳转目标（零 IO、零副作用）。
 */

import i18n from "@/i18n"
import type { WikiState } from "@/stores/wiki-store"

export type CreativeHubTargetView = WikiState["activeView"]

export interface CreativeHubActionTarget {
  readonly view: CreativeHubTargetView
  readonly label: string
}

function createActionTarget(view: CreativeHubTargetView, labelKey: string): CreativeHubActionTarget {
  return {
    view,
    get label() {
      return i18n.t(labelKey)
    },
  }
}

/** 诊断项 id → 修复视图目标 */
export const CREATIVE_FINDING_ACTION_MAP: Readonly<Record<string, CreativeHubActionTarget>> = {
  "status-json": createActionTarget("director", "creativeHub.actions.initDirector"),
  "canon-dual-write": createActionTarget("canonEditor", "creativeHub.actions.canonCorrection"),
  "fts-index": createActionTarget("search", "creativeHub.actions.rebuildFtsIndex"),
  "chapter-backups": createActionTarget("backupExport", "creativeHub.actions.backupRestore"),
  "budget-ledger": createActionTarget("diagnosticsCenter", "creativeHub.actions.diagnosticsCenter"),
  "volume-arc": createActionTarget("sources", "creativeHub.actions.volumeArc"),
  "fanfic-merge-pending": createActionTarget("diagnosticsCenter", "creativeHub.actions.diagnosticsHandle"),
  "translation-drafts": createActionTarget("diagnosticsCenter", "creativeHub.actions.diagnosticsView"),
  "play-graph": createActionTarget("storySimulation", "creativeHub.actions.playGraph"),
}

const DEFAULT_FINDING_ACTION: CreativeHubActionTarget = createActionTarget(
  "diagnosticsCenter",
  "creativeHub.actions.diagnosticsCenter",
)

/** 根据诊断项 id 解析跳转目标（未知 id 安全回退到诊断中心）。 */
export function resolveFindingActionTarget(findingId: string): CreativeHubActionTarget {
  return CREATIVE_FINDING_ACTION_MAP[findingId] ?? DEFAULT_FINDING_ACTION
}

/** 门控名 → 修复视图目标 */
export const CREATIVE_GATE_ACTION_MAP: Readonly<Record<string, CreativeHubActionTarget>> = {
  consistency: createActionTarget("reviewCenter", "creativeHub.actions.gateConsistency"),
  anti_ai: createActionTarget("antiAiRules", "creativeHub.actions.gateAntiAi"),
  quality: createActionTarget("reviewCenter", "creativeHub.actions.gateQuality"),
}

const DEFAULT_GATE_ACTION: CreativeHubActionTarget = createActionTarget(
  "reviewCenter",
  "creativeHub.actions.reviewCenter",
)

/** 根据被阻塞的门控解析修复视图目标。 */
export function resolveBlockingGateActionTarget(blockingGate: string | null): CreativeHubActionTarget {
  if (!blockingGate) return createActionTarget("mainControl", "creativeHub.actions.mainControl")
  return CREATIVE_GATE_ACTION_MAP[blockingGate] ?? DEFAULT_GATE_ACTION
}

/** 根据下一步建议的 code 解析一键跳转目标。 */
export function resolveNextStepActionTarget(code?: string): CreativeHubActionTarget {
  if (!code) {
    return createActionTarget("wiki", "creativeHub.actions.continueWriting")
  }
  if (code.startsWith("blockingGate=")) {
    return resolveBlockingGateActionTarget(code.slice("blockingGate=".length))
  }
  if (code === "verdict=critical") {
    return createActionTarget("diagnosticsCenter", "creativeHub.actions.diagnosticsCenter")
  }
  if (code === "meta=corrupt") {
    return createActionTarget("diagnosticsCenter", "creativeHub.actions.diagnosticsCheck")
  }
  if (code === "meta=null") {
    return createActionTarget("director", "creativeHub.actions.completeDirector")
  }
  return createActionTarget("wiki", "creativeHub.actions.continueWriting")
}

/** 诊断卡片快捷跳转目标（critical/degraded → 诊断中心；healthy → 状态总览）。 */
export function resolveDiagnosisActionTarget(verdict: "healthy" | "degraded" | "critical"): CreativeHubActionTarget {
  if (verdict === "healthy") {
    return createActionTarget("statusDashboard", "creativeHub.actions.viewStatusDashboard")
  }
  return createActionTarget("diagnosticsCenter", "creativeHub.actions.diagnosticsCenter")
}

/** 小说状态（binding）卡片的快捷跳转目标。 */
export function resolveBindingActionTarget(hasMeta: boolean, metaCorrupt: boolean): CreativeHubActionTarget {
  if (metaCorrupt) {
    return createActionTarget("diagnosticsCenter", "creativeHub.actions.diagnosticsCheck")
  }
  if (!hasMeta) {
    return createActionTarget("director", "creativeHub.actions.directorSettings")
  }
  return createActionTarget("wiki", "creativeHub.actions.writeInWiki")
}
