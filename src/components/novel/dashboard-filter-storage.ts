// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { logger, toErrorMessage } from "@/lib/utils"

/** Q2 已验证计数类型（十类，见 status-dashboard-view.tsx provenance）。 */
export const DASHBOARD_DIM_TYPES = [
  "character",
  "organization",
  "event",
  "location",
  "chapter",
  "foreshadowing",
  "secret",
  "conflict",
  "canon-rule",
  "timeline-point",
] as const

export type DashboardDimType = (typeof DASHBOARD_DIM_TYPES)[number]

/** 维度开关持久化键（dashboard 私有；绝不碰 mode preset / allowedNodeTypes）。 */
export const DASHBOARD_FILTER_KEY = "niko.statusDashboard.hiddenTypes.v1"

/** 同 tab 即时同步事件（storage 事件只跨 tab 触发）。 */
export const DASHBOARD_FILTERS_EVENT = "niko:dashboard-filters-changed"

export function loadDashboardHiddenTypes(): Set<string> {
  try {
    if (typeof localStorage === "undefined") return new Set()
    const raw = localStorage.getItem(DASHBOARD_FILTER_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((v): v is string => typeof v === "string"))
  } catch (err) {
    logger.warn("StatusDashboardView", "loadDashboardHiddenTypes failed", { error: toErrorMessage(err) })
    return new Set()
  }
}

/** additive 写：只增删单个 type，永不写 allowedNodeTypes/hideStructural/hideIsolated。 */
export function saveDashboardHiddenTypes(next: ReadonlySet<string>): void {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(DASHBOARD_FILTER_KEY, JSON.stringify([...next]))
  } catch (err) {
    // 配额/隐私模式失败时降级：开关本次会话仍有效，只是不持久化。
    logger.warn("StatusDashboardView", "saveDashboardHiddenTypes localStorage failed", { error: toErrorMessage(err) })
  }
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(DASHBOARD_FILTERS_EVENT))
    }
  } catch (err) {
    // 非 DOM 环境（单测）无事件总线，记录降级。
    logger.warn("StatusDashboardView", "dispatch dashboard filters event failed", { error: toErrorMessage(err) })
  }
}

/** additive 切换单个类型（Q3 ruling：只写 hiddenTypes）。 */
export function toggleDashboardHiddenType(prev: ReadonlySet<string>, type: string): Set<string> {
  const next = new Set(prev)
  if (next.has(type)) next.delete(type)
  else next.add(type)
  return next
}
