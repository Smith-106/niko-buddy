// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * prepare-write-sidecar-runner.ts — API 与 MCP 共用的 3 写前雷达 + 伏笔日历收集器（#171.1b）。
 *
 * 严格只读、零 LLM 并发聚合：
 * 1. `macroFatigue` + `cooldownBlacklist`（宏观重复疲劳雷达）
 * 2. `upcomingCalendar`（伏笔到期日历）
 * 3. `pacingCadence`（节奏脉冲与卷级过热熔断）
 * 4. `callbackSuggestions`（角色/场景回访建议）
 *
 * 单雷达异常降级为 `degradedSidecars` + `warnings`，永不阻断写作上下文装配。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import {
  buildUpcomingForeshadowingCalendar,
  type UpcomingForeshadowingCalendarReport,
} from "../planning/foreshadowing-debt"
import { loadForeshadowingTracker } from "../planning/foreshadowing-tracker"
import {
  auditProjectPacingCadence,
  formatPacingCadencePromptDigest,
  type PacingCadenceReport,
} from "../planning/pacing-blueprint"
import {
  suggestProjectCastCallbacks,
  type CastCallbackResult,
} from "../planning/cast-callback-scheduler"
import {
  formatMacroFatiguePromptDigest,
  scanProjectMacroFatigue,
  type CooldownBlacklistItem,
  type MacroFatigueReport,
} from "../review/macro-fatigue-radar"

export interface PrepareWriteSidecars {
  macroFatigue?: MacroFatigueReport
  cooldownBlacklist?: CooldownBlacklistItem[]
  upcomingCalendar?: UpcomingForeshadowingCalendarReport
  pacingCadence?: PacingCadenceReport
  callbackSuggestions?: CastCallbackResult
}

export interface PrepareWriteSidecarResult {
  sidecars: PrepareWriteSidecars
  degradedSidecars: string[]
  warnings: string[]
}

export interface PrepareWriteSidecarDeps {
  scanMacroFatigue?: typeof scanProjectMacroFatigue
  loadForeshadowingCalendar?: (
    projectPath: string,
    targetChapter: number,
  ) => Promise<UpcomingForeshadowingCalendarReport>
  auditPacingCadence?: typeof auditProjectPacingCadence
  suggestCastCallbacks?: typeof suggestProjectCastCallbacks
}

function unwrapSidecarResult<T>(
  settled: PromiseSettledResult<T>,
  name: string,
  label: string,
  degradedSidecars: string[],
  warnings: string[],
): T | null {
  if (settled.status === "fulfilled") return settled.value
  const reason = toErrorMessage(settled.reason)
  logger.warn("prepare-write-sidecar-runner", `${label} skipped`, { error: reason })
  degradedSidecars.push(name)
  warnings.push(`sidecar "${name}" 读取失败已降级：${reason}`)
  return null
}

/** 并发收集写前 3 雷达（宏观疲劳/节奏脉冲/角色回访）与伏笔日历；空库静默省略，异常单路降级。 */
export async function runPrepareWriteSidecars(
  projectPath: string,
  targetChapter: number,
  deps?: PrepareWriteSidecarDeps,
): Promise<PrepareWriteSidecarResult> {
  const degradedSidecars: string[] = []
  const warnings: string[] = []
  const scanMacro = deps?.scanMacroFatigue ?? scanProjectMacroFatigue
  const loadCalendar =
    deps?.loadForeshadowingCalendar
    ?? (async (pp: string, ch: number) =>
      buildUpcomingForeshadowingCalendar(await loadForeshadowingTracker(pp), ch))
  const auditPacing = deps?.auditPacingCadence ?? auditProjectPacingCadence
  const suggestCallbacks = deps?.suggestCastCallbacks ?? suggestProjectCastCallbacks

  const [macroRes, calendarRes, cadenceRes, callbackRes] = await Promise.allSettled([
    scanMacro(projectPath, { chapterNumber: targetChapter }),
    loadCalendar(projectPath, targetChapter),
    auditPacing(projectPath, { chapterNumber: targetChapter, scanChapterWords: false }),
    suggestCallbacks(projectPath, { currentChapter: targetChapter }),
  ])

  const macroFatigue = unwrapSidecarResult(macroRes, "macroFatigue", "scanProjectMacroFatigue", degradedSidecars, warnings)
  const upcomingCalendar = unwrapSidecarResult(calendarRes, "upcomingCalendar", "buildUpcomingForeshadowingCalendar", degradedSidecars, warnings)
  const pacingCadence = unwrapSidecarResult(cadenceRes, "pacingCadence", "auditProjectPacingCadence", degradedSidecars, warnings)
  const callbackSuggestions = unwrapSidecarResult(callbackRes, "callbackSuggestions", "suggestProjectCastCallbacks", degradedSidecars, warnings)

  const sidecars: PrepareWriteSidecars = {}
  if (macroFatigue && macroFatigue.analyzedChapterCount > 0) {
    sidecars.macroFatigue = macroFatigue
    sidecars.cooldownBlacklist = macroFatigue.cooldownBlacklist
  }
  if (upcomingCalendar && upcomingCalendar.activeTotal > 0) {
    sidecars.upcomingCalendar = upcomingCalendar
  }
  if (
    pacingCadence
    && (pacingCadence.metrics.currentVolumeNumber !== null
      || pacingCadence.trippedFuses.length > 0
      || pacingCadence.metrics.observedChapterCount > 0
      || pacingCadence.nextVolumeExplorationTrigger.triggered)
  ) {
    sidecars.pacingCadence = pacingCadence
  }
  if (
    callbackSuggestions
    && (callbackSuggestions.suggestions.length > 0
      || callbackSuggestions.locationCallbacks.length > 0
      || callbackSuggestions.peakTransitionUpcoming)
  ) {
    sidecars.callbackSuggestions = callbackSuggestions
  }
  return { sidecars, degradedSidecars, warnings }
}

function formatCalendarDigest(calendar: UpcomingForeshadowingCalendarReport): string {
  const items = [...calendar.overdue, ...calendar.dueSoon].slice(0, 5)
  if (items.length === 0) return ""
  const lines = items.map((entry) => {
    const tag = entry.bucket === "overdue" ? "已逾期" : "近期到期"
    const dueCh = entry.dueEnd ?? entry.dueStart ?? entry.nextTouchChapter ?? "?"
    return `- [${tag}] ${entry.name || entry.id}（计划第 ${dueCh} 章回收）`
  })
  return `### 伏笔到期日历（活跃 ${calendar.activeTotal}，逾期 ${calendar.overdueCount}，近期 ${calendar.dueSoonCount}）\n${lines.join("\n")}`
}

function formatCallbacksDigest(callbacks: CastCallbackResult): string {
  const lines: string[] = []
  for (const s of callbacks.suggestions.slice(0, 3)) {
    lines.push(`- 角色回访：${s.characterName}（已缺席 ${s.absentChapters} 章，上次在 ${s.currentLocation || "未知地点"}）— ${s.suggestedCausalBridge}`)
  }
  for (const loc of callbacks.locationCallbacks.slice(0, 2)) {
    lines.push(`- 地点回访：${loc.location}（已阔别 ${loc.absentChapters} 章）— ${loc.suggestedRevisitHook}`)
  }
  if (callbacks.peakTransitionUpcoming && callbacks.nextVolumeTitle) {
    lines.push(`- 卷间转折预警：距下一卷《${callbacks.nextVolumeTitle}》剩余 ${callbacks.chaptersToNextVolume ?? "?"} 章`)
  }
  return lines.length > 0 ? `### 角色与地点回访雷达\n${lines.join("\n")}` : ""
}

/** 将写前雷达聚合结果渲染为紧凑只读提示词片段；无有效信号时返回空串，避免污染空库上下文。 */
export function formatPrepareWriteSidecarsPrompt(result: PrepareWriteSidecarResult): string {
  const sections: string[] = []
  const { macroFatigue, upcomingCalendar, pacingCadence, callbackSuggestions } = result.sidecars
  if (macroFatigue) {
    const digest = formatMacroFatiguePromptDigest(macroFatigue).trim()
    if (digest) sections.push(digest)
  }
  if (pacingCadence) {
    const digest = formatPacingCadencePromptDigest(pacingCadence).trim()
    if (digest) sections.push(digest)
  }
  if (upcomingCalendar) {
    const digest = formatCalendarDigest(upcomingCalendar).trim()
    if (digest) sections.push(digest)
  }
  if (callbackSuggestions) {
    const digest = formatCallbacksDigest(callbackSuggestions).trim()
    if (digest) sections.push(digest)
  }
  if (sections.length === 0) return ""
  return ["## 写前只读雷达摘要（防疲劳 / 节奏 / 伏笔 / 回访）", ...sections].join("\n\n")
}
