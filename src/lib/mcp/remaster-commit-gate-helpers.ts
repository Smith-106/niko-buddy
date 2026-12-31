// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * remaster-commit-gate-helpers.ts — `draft.accept` 与 `chapter.commit_bundle` 共享的
 * remaster 前置三闸参数解析、快照候选提取与阻断校验辅助（Issue #212）。
 *
 * 严格经 `@/lib/novel/<domain>` 领域 barrel 导入；零 silent catch；单函数 CC <= 15。
 */

import {
  evaluateRemasterCommitGates,
  type RemasterSnapshotCandidate,
} from "@/lib/novel/control-plane"
import { logger, toErrorMessage } from "@/lib/utils"

interface ForeshadowingCandidateItem {
  id?: string
  name: string
  status: string
}

interface ForeshadowingPatchLike {
  id?: unknown
  name?: unknown
  status?: unknown
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function parseSnapshotRawToRecord(raw: unknown, logScope: string): Record<string, unknown> | null {
  if (isPlainRecord(raw)) return raw
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isPlainRecord(parsed) ? parsed : null
  } catch (err) {
    logger.warn(logScope, "failed to parse staged snapshot JSON for remaster commit gates", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function collectFactEntries(arr: unknown, out: string[]): void {
  if (!Array.isArray(arr)) return
  for (const entry of arr) {
    if (typeof entry === "string" && entry.trim()) {
      out.push(entry.trim())
    } else if (entry && typeof entry === "object") {
      out.push(JSON.stringify(entry))
    }
  }
}

function extractFactTextsFromSnapshot(obj: Record<string, unknown>): string[] {
  const factTexts: string[] = []
  if (typeof obj.summary === "string" && obj.summary.trim()) {
    factTexts.push(obj.summary.trim())
  }
  for (const key of ["newCanonFacts", "worldFacts", "events"] as const) {
    collectFactEntries(obj[key], factTexts)
  }
  return factTexts
}

function toForeshadowingCandidateItem(
  item: ForeshadowingPatchLike,
  trimName: boolean,
): ForeshadowingCandidateItem | null {
  if (typeof item.name !== "string" || typeof item.status !== "string") return null
  const name = trimName ? item.name.trim() : item.name
  if (trimName && !name) return null
  const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined
  return {
    ...(id ? { id } : {}),
    name,
    status: item.status,
  }
}

function extractForeshadowingsFromSnapshot(
  obj: Record<string, unknown>,
): ForeshadowingCandidateItem[] {
  const foreshadowings: ForeshadowingCandidateItem[] = []
  if (!Array.isArray(obj.foreshadowings)) return foreshadowings
  for (const item of obj.foreshadowings) {
    if (!isPlainRecord(item)) continue
    const candidate = toForeshadowingCandidateItem(item, false)
    if (candidate) foreshadowings.push(candidate)
  }
  return foreshadowings
}

function extractForeshadowingChangesFromSnapshot(obj: Record<string, unknown>): string[] {
  const changes: string[] = []
  if (!Array.isArray(obj.foreshadowingChanges)) return changes
  for (const line of obj.foreshadowingChanges) {
    if (typeof line === "string" && line.trim()) {
      changes.push(line)
    }
  }
  return changes
}

function appendForeshadowingPatches(
  target: ForeshadowingCandidateItem[],
  patches?: readonly ForeshadowingPatchLike[],
): void {
  if (!patches) return
  for (const patch of patches) {
    const candidate = toForeshadowingCandidateItem(patch, true)
    if (candidate) target.push(candidate)
  }
}

export function parseRemasterModeAndCampaignId(
  params: Record<string, unknown>,
  toolName: string,
): { remasterMode: boolean; campaignId?: string } {
  if (params.remasterMode !== undefined && typeof params.remasterMode !== "boolean") {
    throw new Error(`${toolName}: remasterMode 必须是布尔值`)
  }
  let campaignId: string | undefined
  if (params.campaignId !== undefined && params.campaignId !== null) {
    if (typeof params.campaignId !== "string") {
      throw new Error(`${toolName}: campaignId 必须是 1..128 位单行非空字符串`)
    }
    const trimmed = params.campaignId.trim()
    if (trimmed.length < 1 || trimmed.length > 128 || /[\r\n]/.test(trimmed)) {
      throw new Error(`${toolName}: campaignId 必须是 1..128 位单行非空字符串`)
    }
    campaignId = trimmed
  }
  return {
    remasterMode: params.remasterMode === true || campaignId !== undefined,
    ...(campaignId ? { campaignId } : {}),
  }
}

export function buildRemasterSnapshotCandidate(options: {
  rawSnapshot?: unknown
  logScope: string
  extraForeshadowingPatches?: readonly ForeshadowingPatchLike[]
}): RemasterSnapshotCandidate | undefined {
  const obj = parseSnapshotRawToRecord(options.rawSnapshot, options.logScope)
  const factTexts = obj ? extractFactTextsFromSnapshot(obj) : []
  const foreshadowings = obj ? extractForeshadowingsFromSnapshot(obj) : []
  const foreshadowingChanges = obj ? extractForeshadowingChangesFromSnapshot(obj) : []
  appendForeshadowingPatches(foreshadowings, options.extraForeshadowingPatches)

  if (factTexts.length === 0 && foreshadowings.length === 0 && foreshadowingChanges.length === 0) {
    return undefined
  }
  return {
    ...(factTexts.length > 0 ? { factTexts } : {}),
    ...(foreshadowings.length > 0 ? { foreshadowings } : {}),
    ...(foreshadowingChanges.length > 0 ? { foreshadowingChanges } : {}),
  }
}

export async function enforceRemasterCommitGatesIfEnabled(params: {
  projectPath: string
  chapterNumber: number | undefined
  content: string
  remasterMode: boolean
  campaignId?: string
  snapshotCandidate?: RemasterSnapshotCandidate
  evaluator?: typeof evaluateRemasterCommitGates
  fsDeps?: Parameters<typeof evaluateRemasterCommitGates>[1]
}): Promise<void> {
  if (!params.remasterMode && !params.campaignId) return
  if (params.chapterNumber === undefined) {
    throw new Error("REMASTER_GATE_BLOCKED: remasterMode 要求目标草稿具备有效章节号")
  }
  const evaluator = params.evaluator ?? evaluateRemasterCommitGates
  const gateInput = {
    projectPath: params.projectPath,
    chapterNumber: params.chapterNumber,
    content: params.content,
    ...(params.campaignId ? { campaignId: params.campaignId } : {}),
    ...(params.snapshotCandidate ? { snapshotCandidate: params.snapshotCandidate } : {}),
  }
  const gateRes = params.fsDeps
    ? await evaluator(gateInput, params.fsDeps)
    : await evaluator(gateInput)
  if (!gateRes.passed) {
    const codes = gateRes.blockingErrorCodes.join(",") || "REMASTER_GATE_FAILED"
    const detail = gateRes.violations.map((v) => v.message).join("；")
    throw new Error(`REMASTER_GATE_BLOCKED(${codes}): ${detail}`)
  }
}
