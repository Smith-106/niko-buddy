// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Phase 4A（Issue #116）长篇防脱轨双引擎 MCP 桥接处理器。
 *
 * 严格遵守 C19 边界约束：全部从 `@/lib/novel/planning` barrel 导入，禁止深导入内部文件。
 */

import { readChapterDraftById, readDraftChapterNumber } from "@/lib/novel/chapter"
import {
  auditOutlineDrift,
  checkProjectSpatiotemporalContinuity,
  reanchorOutline,
  upsertWorldTopology,
  type CustomMilestoneOverride,
  type InjuryDebuffRecord,
  type WorldLocationNode,
  type WorldRouteEdge,
  type WorldTopologyPatch,
  type WorldTopologyStore,
} from "@/lib/novel/planning"
import { DRAFT_ID_PATTERN } from "./state-bridge-types"

function extractParams(payload: Record<string, unknown>): Record<string, unknown> {
  const nested = payload.params
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as Record<string, unknown>
  }
  return payload
}

function optionalIntParam(
  params: Record<string, unknown>,
  key: string,
  toolName: string,
  min = 1,
  max?: number,
): number | undefined {
  const val = params[key]
  if (val === undefined || val === null) return undefined
  if (typeof val !== "number" || !Number.isInteger(val) || val < min) {
    throw new Error(`${toolName}: ${key} 必须是 >= ${min} 的整数`)
  }
  if (max !== undefined && val > max) {
    throw new Error(`${toolName}: ${key} 不能超过 ${max}`)
  }
  return val
}

function optionalFiniteNumber(
  params: Record<string, unknown>,
  key: string,
  toolName: string,
): number | undefined {
  const val = params[key]
  if (val === undefined || val === null) return undefined
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`${toolName}: ${key} 必须是有限数值`)
  }
  return val
}

function optionalDraftIdParam(params: Record<string, unknown>, toolName: string): string | undefined {
  const val = params.draftId
  if (val === undefined || val === null) return undefined
  if (typeof val !== "string" || !DRAFT_ID_PATTERN.test(val.trim())) {
    throw new Error(`${toolName}: 非法 draftId：${String(val)}`)
  }
  return val.trim()
}

function parseMilestoneOverrides(raw: unknown): CustomMilestoneOverride[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: CustomMilestoneOverride[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`planning.reanchor_outline: customMilestoneOverrides[${i}] 必须是对象`)
    }
    const obj = item as Record<string, unknown>
    const milestoneId = typeof obj.milestoneId === "string" ? obj.milestoneId.trim() : ""
    const targetChapter = obj.targetChapter
    if (!milestoneId || typeof targetChapter !== "number" || !Number.isInteger(targetChapter) || targetChapter < 1) {
      throw new Error(
        `planning.reanchor_outline: customMilestoneOverrides[${i}] 需要有效 milestoneId 与正整数 targetChapter`,
      )
    }
    out.push({ milestoneId, targetChapter })
  }
  return out
}

function parseStringRecord(raw: unknown, toolName: string, field: string): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${toolName}: ${field} 必须是字符串映射对象`)
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") {
      throw new Error(`${toolName}: ${field}.${k} 必须是字符串`)
    }
    out[k] = v
  }
  return out
}

/**
 * `audit.outline_drift` — 大纲-正文-指南针三源双向漂移审计（Read，零 LLM）。
 */
export async function handleAuditOutlineDrift(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "audit.outline_drift"
  const params = extractParams(payload)
  const fromChapter = optionalIntParam(params, "fromChapter", toolName, 1)
  const toChapter = optionalIntParam(params, "toChapter", toolName, 1)
  const driftThresholdChapters = optionalIntParam(params, "driftThresholdChapters", toolName, 0, 500)

  const report = await auditOutlineDrift(projectPath, {
    ...(fromChapter !== undefined ? { fromChapter } : {}),
    ...(toChapter !== undefined ? { toChapter } : {}),
    ...(driftThresholdChapters !== undefined ? { driftThresholdChapters } : {}),
  })
  return {
    ok: true,
    projectPath,
    ...report,
  }
}

/**
 * `planning.reanchor_outline` — 弹性重锚方案预览与原子落盘（Project，默认 `dryRun: true`）。
 */
export async function handlePlanningReanchorOutline(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "planning.reanchor_outline"
  const params = extractParams(payload)
  const dryRun = params.dryRun !== false
  const maxShiftChapters = optionalIntParam(params, "maxShiftChapters", toolName, 0, 500)
  const preserveVolumeBoundaries =
    typeof params.preserveVolumeBoundaries === "boolean"
      ? params.preserveVolumeBoundaries
      : undefined
  const driftThresholdChapters = optionalIntParam(params, "driftThresholdChapters", toolName, 0, 500)
  const customMilestoneOverrides = parseMilestoneOverrides(params.customMilestoneOverrides)
  const leaseHolderRaw = params.leaseHolder
  if (leaseHolderRaw !== undefined && leaseHolderRaw !== null && typeof leaseHolderRaw !== "string") {
    throw new Error(`${toolName}: leaseHolder 必须是字符串`)
  }
  const leaseEtagRaw = params.leaseEtag
  if (leaseEtagRaw !== undefined && leaseEtagRaw !== null && typeof leaseEtagRaw !== "string") {
    throw new Error(`${toolName}: leaseEtag 必须是字符串`)
  }
  const leaseHolder = typeof leaseHolderRaw === "string" && leaseHolderRaw.trim() ? leaseHolderRaw.trim() : undefined
  const leaseEtag = typeof leaseEtagRaw === "string" && leaseEtagRaw.trim() ? leaseEtagRaw.trim() : undefined

  const result = await reanchorOutline(projectPath, {
    dryRun,
    ...(maxShiftChapters !== undefined ? { maxShiftChapters } : {}),
    ...(preserveVolumeBoundaries !== undefined ? { preserveVolumeBoundaries } : {}),
    ...(driftThresholdChapters !== undefined ? { driftThresholdChapters } : {}),
    ...(customMilestoneOverrides !== undefined ? { customMilestoneOverrides } : {}),
    ...(leaseHolder !== undefined ? { leaseHolder } : {}),
    ...(leaseEtag !== undefined ? { leaseEtag } : {}),
  })
  return {
    ok: true,
    projectPath,
    ...result,
  }
}

/**
 * `world.upsert_topology` — 原子更新世界地理拓扑、通行耗时图与角色伤势状态表（Project）。
 */
export async function handleWorldUpsertTopology(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const params = extractParams(payload)
  const source =
    params.patch && typeof params.patch === "object" && !Array.isArray(params.patch)
      ? (params.patch as Record<string, unknown>)
      : params

  const hasLocations = Array.isArray(source.locations)
  const hasRoutes = Array.isArray(source.routes)
  const hasDebuffs = Array.isArray(source.injuryDebuffs)
  if (!hasLocations && !hasRoutes && !hasDebuffs) {
    throw new Error("world.upsert_topology: 至少须提供 locations、routes 或 injuryDebuffs 之一")
  }

  const patch: WorldTopologyPatch = {
    ...(hasLocations ? { locations: source.locations as WorldLocationNode[] } : {}),
    ...(hasRoutes ? { routes: source.routes as WorldRouteEdge[] } : {}),
    ...(hasDebuffs ? { injuryDebuffs: source.injuryDebuffs as InjuryDebuffRecord[] } : {}),
  }
  const merge = params.merge !== false
  const topology = await upsertWorldTopology(projectPath, patch, { merge })
  return {
    ok: true,
    projectPath,
    merge,
    topology,
    zeroLlm: true,
  }
}

/**
 * `gate.check_spatiotemporal` — 场景级时空/地理可达性/伤势恢复连续性零 LLM 门控校验（Read）。
 */
export async function handleGateCheckSpatiotemporal(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "gate.check_spatiotemporal"
  const params = extractParams(payload)
  const draftId = optionalDraftIdParam(params, toolName)
  let chapterNumber = optionalIntParam(params, "chapterNumber", toolName, 1)
  let rawContent =
    typeof params.content === "string"
      ? params.content
      : typeof params.text === "string"
        ? params.text
        : undefined
  if (draftId !== undefined) {
    const draft = await readChapterDraftById(projectPath, draftId)
    if (!draft) {
      throw new Error(`${toolName}: 找不到草稿 ${draftId}`)
    }
    if (rawContent === undefined) rawContent = draft.content
    chapterNumber = chapterNumber ?? readDraftChapterNumber(draft.chapterName)
  }
  const previousCharacterLocations = parseStringRecord(
    params.previousCharacterLocations,
    toolName,
    "previousCharacterLocations",
  )
  const previousTimestampHours = optionalFiniteNumber(params, "previousTimestampHours", toolName)
  const explicitElapsedHours = optionalFiniteNumber(params, "explicitElapsedHours", toolName)
  const topology =
    params.topology && typeof params.topology === "object" && !Array.isArray(params.topology)
      ? (params.topology as WorldTopologyStore)
      : undefined

  const report = await checkProjectSpatiotemporalContinuity(projectPath, {
    ...(draftId !== undefined ? { draftId } : {}),
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(rawContent !== undefined ? { content: rawContent } : {}),
    ...(topology !== undefined ? { topology } : {}),
    ...(previousCharacterLocations !== undefined ? { previousCharacterLocations } : {}),
    ...(previousTimestampHours !== undefined ? { previousTimestampHours } : {}),
    ...(explicitElapsedHours !== undefined ? { explicitElapsedHours } : {}),
  })
  return {
    ok: true,
    projectPath,
    ...(draftId !== undefined ? { draftId } : {}),
    ...report,
    zeroLlm: true,
  }
}
