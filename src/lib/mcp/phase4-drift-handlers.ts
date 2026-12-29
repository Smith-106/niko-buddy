// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Phase 4A（Issue #116）长篇防脱轨双引擎 MCP 桥接处理器。
 *
 * 严格遵守 C19 边界约束：全部从 `@/lib/novel/planning` barrel 导入，禁止深导入内部文件。
 */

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

function extractParams(payload: Record<string, unknown>): Record<string, unknown> {
  const nested = payload.params
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as Record<string, unknown>
  }
  return payload
}

function optionalPositiveInt(
  params: Record<string, unknown>,
  key: string,
  min = 1,
  max?: number,
): number | undefined {
  const val = params[key]
  if (typeof val !== "number" || !Number.isInteger(val) || val < min) return undefined
  return max !== undefined ? Math.min(max, val) : val
}

function optionalFiniteNumber(
  params: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = params[key]
  return typeof val === "number" && Number.isFinite(val) ? val : undefined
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
  const params = extractParams(payload)
  const fromChapter = optionalPositiveInt(params, "fromChapter", 1)
  const toChapter = optionalPositiveInt(params, "toChapter", 1)
  const driftThresholdChapters = optionalPositiveInt(params, "driftThresholdChapters", 0, 500)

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
  const params = extractParams(payload)
  const dryRun = params.dryRun !== false
  const maxShiftChapters = optionalPositiveInt(params, "maxShiftChapters", 0, 500)
  const preserveVolumeBoundaries =
    typeof params.preserveVolumeBoundaries === "boolean"
      ? params.preserveVolumeBoundaries
      : undefined
  const driftThresholdChapters = optionalPositiveInt(params, "driftThresholdChapters", 0, 500)
  const customMilestoneOverrides = parseMilestoneOverrides(params.customMilestoneOverrides)

  const result = await reanchorOutline(projectPath, {
    dryRun,
    ...(maxShiftChapters !== undefined ? { maxShiftChapters } : {}),
    ...(preserveVolumeBoundaries !== undefined ? { preserveVolumeBoundaries } : {}),
    ...(driftThresholdChapters !== undefined ? { driftThresholdChapters } : {}),
    ...(customMilestoneOverrides !== undefined ? { customMilestoneOverrides } : {}),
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
  const params = extractParams(payload)
  const chapterNumber = optionalPositiveInt(params, "chapterNumber", 1)
  const rawContent =
    typeof params.content === "string"
      ? params.content
      : typeof params.text === "string"
        ? params.text
        : undefined
  const previousCharacterLocations = parseStringRecord(
    params.previousCharacterLocations,
    "gate.check_spatiotemporal",
    "previousCharacterLocations",
  )
  const previousTimestampHours = optionalFiniteNumber(params, "previousTimestampHours")
  const explicitElapsedHours = optionalFiniteNumber(params, "explicitElapsedHours")
  const topology =
    params.topology && typeof params.topology === "object" && !Array.isArray(params.topology)
      ? (params.topology as WorldTopologyStore)
      : undefined

  const report = await checkProjectSpatiotemporalContinuity(projectPath, {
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
    ...report,
    zeroLlm: true,
  }
}
