// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Phase 2 护城河 MCP 工具桥接处理器（Issues #101 / #102，严格经领域 barrel 导入）。
 */

import {
  evaluateSecrecyLocks,
  loadSecrecyLocks,
  upsertDeclarativeInvariants,
  upsertSecrecyLocks,
  type DeclarativeInvariantsPatch,
  type SecrecyLockRule,
} from "@/lib/novel/canon"
import { readDraftChapterNumber } from "@/lib/novel/chapter"
import {
  auditProjectPacingCadence,
  upsertPacingBlueprint,
  type PacingBlueprintPatch,
} from "@/lib/novel/planning"
import { scanProjectMacroFatigue } from "@/lib/novel/review"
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
  let secrecyLocks: unknown = undefined
  if (hasLocks) {
    secrecyLocks = await upsertSecrecyLocks(
      projectPath,
      params.secrecyLocks as SecrecyLockRule[],
      { merge },
    )
  }
  return {
    ok: true,
    projectPath,
    merge,
    ...(invariants !== undefined ? { invariants } : {}),
    ...(secrecyLocks !== undefined ? { secrecyLocks } : {}),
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
    ? {
        schemaVersion: 1 as const,
        locks: params.locks as SecrecyLockRule[],
        updatedAt: new Date().toISOString(),
      }
    : await loadSecrecyLocks(projectPath)
  const report = evaluateSecrecyLocks({ chapterNumber, text, store })
  return {
    ok: true,
    projectPath,
    chapterNumber,
    ...report,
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
