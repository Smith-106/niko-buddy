// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Phase 2 护城河 MCP 工具桥接处理器（Issues #101 / #102，严格经领域 barrel 导入）。
 */

import {
  evaluateSecrecyLocks,
  loadSecrecyLocks,
  normalizeSecrecyLocksStore,
  suggestSecrecyLockUnlocks,
  upsertDeclarativeInvariants,
  upsertSecrecyLocks,
  type DeclarativeInvariantsPatch,
  type SecrecyLockRule,
  type SecrecyLockRulePatch,
  type SecrecyLockSchemaWarning,
  type SecrecyLockUnlockForeshadowingRef,
  type SecrecyLocksStore,
} from "@/lib/novel/canon"
import { readDraftChapterNumber } from "@/lib/novel/chapter"
import {
  buildUpcomingForeshadowingCalendar,
  getForeshadowingWatermark,
  loadForeshadowingTracker,
} from "@/lib/novel/memory"
import {
  auditProjectPacingCadence,
  castCallbacksToContextText,
  suggestProjectCastCallbacks,
  upsertPacingBlueprint,
  type PacingBlueprintPatch,
} from "@/lib/novel/planning"
import {
  auditProjectCharacterVoices,
  formatCharacterVoiceAuditDigest,
  scanProjectMacroFatigue,
} from "@/lib/novel/review"
import { logger, toErrorMessage } from "@/lib/utils"
import { selectChapter } from "./state-bridge-ops"
import { DRAFT_ID_PATTERN, type StateBridgeDeps } from "./state-bridge-types"
import type { DraftLister } from "./state-bridge-meta-handlers"

export async function runRulesUpsertInvariants(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const merge = params.merge !== false
  const hasInvariants = params.invariants !== undefined && params.invariants !== null
  const hasLocks = Array.isArray(params.secrecyLocks)
  if (!hasInvariants && !hasLocks) {
    throw new Error("rules.upsert_invariants: 至少须提供 invariants 或 secrecyLocks 之一")
  }
  let invariants: unknown = undefined
  if (hasInvariants) {
    invariants = await upsertDeclarativeInvariants(
      projectPath,
      params.invariants as DeclarativeInvariantsPatch,
      { merge },
    )
  }
  let secrecyLocks: SecrecyLocksStore | undefined = undefined
  if (hasLocks) {
    secrecyLocks = await upsertSecrecyLocks(
      projectPath,
      params.secrecyLocks as Array<SecrecyLockRule | SecrecyLockRulePatch>,
      { merge },
    )
  }
  const warnings: SecrecyLockSchemaWarning[] = secrecyLocks?.warnings ?? []
  return {
    ok: true,
    projectPath,
    merge,
    ...(invariants !== undefined ? { invariants } : {}),
    ...(secrecyLocks !== undefined ? { secrecyLocks } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

async function resolveSecrecyTargetText(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<{ text: string; chapterNumber: number }> {
  const explicitChapter =
    typeof params.chapterNumber === "number" && Number.isInteger(params.chapterNumber) && params.chapterNumber >= 1
      ? params.chapterNumber
      : undefined
  if (typeof params.text === "string" && params.text.trim().length > 0) {
    return { text: params.text, chapterNumber: explicitChapter ?? 1 }
  }
  if (typeof params.draftId === "string" && params.draftId.trim().length > 0) {
    const draftId = params.draftId.trim()
    if (!DRAFT_ID_PATTERN.test(draftId)) {
      throw new Error(`gate.check_secrecy_locks: 非法 draftId：${draftId}`)
    }
    const listDrafts = deps.listDrafts ?? fallbackListDrafts
    const draft = deps.readDraft
      ? await deps.readDraft(projectPath, draftId)
      : (await listDrafts(projectPath)).find((d) => d.id === draftId) ?? null
    if (!draft) throw new Error(`gate.check_secrecy_locks: 找不到草稿 ${draftId}`)
    return {
      text: draft.content,
      chapterNumber: explicitChapter ?? readDraftChapterNumber(draft.chapterName) ?? 1,
    }
  }
  if (explicitChapter !== undefined) {
    const chapters = await deps.listChapters(projectPath)
    if (chapters.length === 0) {
      throw new Error("gate.check_secrecy_locks: 项目下没有正式章节")
    }
    const selected = selectChapter(chapters, String(explicitChapter))
    const text = await deps.readFileText(selected.path)
    return { text, chapterNumber: selected.number ?? explicitChapter }
  }
  throw new Error("gate.check_secrecy_locks: 必须提供 text、draftId 或 chapterNumber 之一")
}

export async function runGateCheckSecrecyLocks(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<Record<string, unknown>> {
  const { text, chapterNumber } = await resolveSecrecyTargetText(
    projectPath,
    params,
    deps,
    fallbackListDrafts,
  )
  const store = Array.isArray(params.locks)
    ? normalizeSecrecyLocksStore({
        schemaVersion: 1,
        locks: params.locks,
        updatedAt: new Date().toISOString(),
      })
    : await loadSecrecyLocks(projectPath)
  const report = evaluateSecrecyLocks({ chapterNumber, text, store })
  let foreshadowings: readonly SecrecyLockUnlockForeshadowingRef[] = []
  try {
    const fsStore = await loadForeshadowingTracker(projectPath)
    if (Array.isArray(fsStore?.items)) foreshadowings = fsStore.items
  } catch (err) {
    logger.warn("mcp:moat-handlers", "loadForeshadowingTracker skipped for secrecy unlock hints", {
      projectPath,
      error: toErrorMessage(err),
    })
  }
  const unlockHints = suggestSecrecyLockUnlocks({
    store,
    currentChapter: chapterNumber,
    foreshadowings,
  })
  return {
    ok: true,
    projectPath,
    chapterNumber,
    ...report,
    ...(unlockHints.length > 0 ? { unlockHints } : {}),
    ...(store.warnings && store.warnings.length > 0 ? { warnings: store.warnings } : {}),
    zeroLlm: true,
  }
}

export async function runReviewMacroFatigueScan(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const chapterNumber =
    typeof params.chapterNumber === "number" && Number.isInteger(params.chapterNumber) && params.chapterNumber >= 1
      ? params.chapterNumber
      : undefined
  const windowChapters =
    typeof params.windowChapters === "number" && Number.isInteger(params.windowChapters)
      ? Math.max(2, Math.min(100, params.windowChapters))
      : undefined
  const report = await scanProjectMacroFatigue(projectPath, {
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(windowChapters !== undefined ? { windowChapters } : {}),
  })
  return {
    ok: true,
    projectPath,
    ...report,
    zeroLlm: true,
  }
}

export async function runPlanningUpsertPacingBlueprint(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!params.blueprint || typeof params.blueprint !== "object" || Array.isArray(params.blueprint)) {
    throw new Error("planning.upsert_pacing_blueprint: 必须提供 blueprint 对象")
  }
  const merge = params.merge !== false
  const store = await upsertPacingBlueprint(
    projectPath,
    params.blueprint as PacingBlueprintPatch,
    { merge },
  )
  return {
    ok: true,
    projectPath,
    merge,
    blueprint: store,
  }
}

export async function runAuditPacingCadence(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const chapterNumber =
    typeof params.chapterNumber === "number" && Number.isInteger(params.chapterNumber) && params.chapterNumber >= 1
      ? params.chapterNumber
      : undefined
  const volumeNumber =
    typeof params.volumeNumber === "number" && Number.isInteger(params.volumeNumber) && params.volumeNumber >= 1
      ? params.volumeNumber
      : undefined
  const report = await auditProjectPacingCadence(projectPath, {
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(volumeNumber !== undefined ? { volumeNumber } : {}),
  })
  return {
    ok: true,
    projectPath,
    ...report,
    zeroLlm: true,
  }
}

function optionalIntParam(
  params: Record<string, unknown>,
  key: string,
  min: number,
  max?: number,
): number | undefined {
  const val = params[key]
  if (typeof val !== "number" || !Number.isInteger(val) || val < min) return undefined
  return max !== undefined ? Math.min(max, val) : val
}

function optionalTrimmedString(params: Record<string, unknown>, key: string): string | undefined {
  const val = params[key]
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined
}

async function inferLatestChapterNumber(
  projectPath: string,
  deps: StateBridgeDeps,
): Promise<number | undefined> {
  try {
    const chapters = await deps.listChapters(projectPath)
    let maxNum = 0
    for (const ch of chapters) {
      const n = readDraftChapterNumber(ch.name)
      if (n !== undefined && n > maxNum) maxNum = n
    }
    return maxNum > 0 ? maxNum : undefined
  } catch (err) {
    logger.warn("mcp:moat-handlers", "inferLatestChapterNumber skipped", {
      error: toErrorMessage(err),
    })
    return undefined
  }
}

export async function runForeshadowingUpcomingCalendar(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
): Promise<Record<string, unknown>> {
  const store = await loadForeshadowingTracker(projectPath)
  const explicitCurrent = optionalIntParam(params, "currentChapter", 1)
  const currentChapter =
    explicitCurrent
    ?? (await inferLatestChapterNumber(projectPath, deps))
    ?? Math.max(1, getForeshadowingWatermark(store.items))
  const aheadChapters = optionalIntParam(params, "aheadChapters", 0, 1_000) ?? 15
  const report = buildUpcomingForeshadowingCalendar(store, currentChapter, aheadChapters)
  return {
    ok: true,
    projectPath,
    ...report,
    zeroLlm: true,
  }
}

async function resolveVoiceAuditTarget(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<{ chapterNumber?: number; chapterText?: string }> {
  const explicitChapter = optionalIntParam(params, "chapterNumber", 1)
  if (typeof params.text === "string" && params.text.trim().length > 0) {
    return { chapterNumber: explicitChapter, chapterText: params.text }
  }
  const draftId = optionalTrimmedString(params, "draftId")
  if (!draftId) {
    return { chapterNumber: explicitChapter }
  }
  if (!DRAFT_ID_PATTERN.test(draftId)) {
    throw new Error(`review.audit_character_voices: 非法 draftId：${draftId}`)
  }
  const listDrafts = deps.listDrafts ?? fallbackListDrafts
  const draft = deps.readDraft
    ? await deps.readDraft(projectPath, draftId)
    : (await listDrafts(projectPath)).find((d) => d.id === draftId) ?? null
  if (!draft) {
    throw new Error(`review.audit_character_voices: 找不到草稿 ${draftId}`)
  }
  return {
    chapterNumber: explicitChapter ?? readDraftChapterNumber(draft.chapterName),
    chapterText: draft.content,
  }
}

export async function runReviewAuditCharacterVoices(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<Record<string, unknown>> {
  const { chapterNumber, chapterText } = await resolveVoiceAuditTarget(
    projectPath,
    params,
    deps,
    fallbackListDrafts,
  )
  const windowChapters = optionalIntParam(params, "windowChapters", 1, 50)
  const rawSim = params.similarityThreshold
  const similarityThreshold =
    typeof rawSim === "number" && Number.isFinite(rawSim)
      ? Math.max(0.1, Math.min(0.99, rawSim))
      : undefined

  const report = await auditProjectCharacterVoices(projectPath, {
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(chapterText !== undefined ? { chapterText } : {}),
    ...(windowChapters !== undefined ? { windowChapters } : {}),
    ...(similarityThreshold !== undefined ? { similarityThreshold } : {}),
  })
  return {
    ok: true,
    projectPath,
    ...report,
    digest: formatCharacterVoiceAuditDigest(report),
    zeroLlm: true,
  }
}

function parseOptionalTargetPeak(params: Record<string, unknown>): string | number | undefined {
  const textPeak = optionalTrimmedString(params, "targetPeak")
  if (textPeak !== undefined) return textPeak
  return optionalIntParam(params, "targetPeak", 1)
}

export async function runPlanningSuggestCallbacks(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
): Promise<Record<string, unknown>> {
  const currentChapter =
    optionalIntParam(params, "currentChapter", 1)
    ?? (await inferLatestChapterNumber(projectPath, deps))
    ?? 1
  const targetPeak = parseOptionalTargetPeak(params)
  const protagonistName = optionalTrimmedString(params, "protagonistName")
  const minAbsenceChapters = optionalIntParam(params, "minAbsenceChapters", 1, 10_000)
  const maxSuggestions = optionalIntParam(params, "maxSuggestions", 1, 15)

  const result = await suggestProjectCastCallbacks(projectPath, {
    currentChapter,
    ...(targetPeak !== undefined ? { targetPeak } : {}),
    ...(protagonistName !== undefined ? { protagonistName } : {}),
    ...(minAbsenceChapters !== undefined ? { minAbsenceChapters } : {}),
    ...(maxSuggestions !== undefined ? { maxSuggestions } : {}),
  })
  return {
    ok: true,
    projectPath,
    ...result,
    contextText: castCallbacksToContextText(result),
    zeroLlm: true,
  }
}
