// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * phase4-craft-handlers.ts — Phase 4 商业爆款质检三件套 MCP 桥接处理器（Issue #118）。
 *
 * 严格经 `@/lib/novel/planning` 与 `@/lib/novel/review` 领域 barrel 导入，零深导入。
 */

import {
  auditSetupPayoffSufficiency,
  linkCausalChain,
  type AuditSetupPayoffOptions,
  type CausalChainStatus,
  type LinkCausalChainInput,
} from "@/lib/novel/planning"
import {
  analyzeSceneInfoDelta,
  auditCommercialConversion,
  type AnalyzeSceneInfoDeltaOptions,
  type CommercialConversionAuditOptions,
  type CommercialPlatformPreset,
} from "@/lib/novel/review"

const VALID_CAUSAL_STATUSES = new Set<string>(["planned", "planted", "triggered", "paid_off"])
const VALID_PLATFORMS = new Set<string>(["tomato", "qidian", "general"])

function readOptionalPositiveInt(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
  max = 100_000,
): number | undefined {
  const value = payload[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${toolName}: \`${field}\` 必须是 1..${max} 的正整数`)
  }
  return value
}

function readRequiredPositiveInt(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
  max = 100_000,
): number {
  const parsed = readOptionalPositiveInt(payload, field, toolName, max)
  if (parsed === undefined) {
    throw new Error(`${toolName}: 缺少必填正整数参数 \`${field}\``)
  }
  return parsed
}

function readOptionalPositiveIntArray(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
  maxItems = 200,
): number[] | undefined {
  const value = payload[field]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error(`${toolName}: \`${field}\` 必须是最多 ${maxItems} 项的正整数数组`)
  }
  const out: number[] = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > 100_000) {
      throw new Error(`${toolName}: \`${field}[${i}]\` 必须是 1..100000 的正整数`)
    }
    out.push(item)
  }
  return out
}

function readOptionalTrimmedString(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
): string | undefined {
  const value = payload[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new Error(`${toolName}: \`${field}\` 必须是字符串`)
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readRequiredString(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
): string {
  const value = readOptionalTrimmedString(payload, field, toolName)
  if (!value) {
    throw new Error(`${toolName}: 缺少必填非空字符串参数 \`${field}\``)
  }
  return value
}

function readOptionalStringArray(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
  maxItems = 64,
): string[] | undefined {
  const value = payload[field]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error(`${toolName}: \`${field}\` 必须是最多 ${maxItems} 项的字符串数组`)
  }
  const out: string[] = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(`${toolName}: \`${field}[${i}]\` 必须是非空字符串`)
    }
    out.push(item.trim())
  }
  return out
}

/** 处理 `audit.setup_payoff_sufficiency` MCP 桥接请求。 */
export async function handleAuditSetupPayoffSufficiency(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "audit.setup_payoff_sufficiency"
  const chapterNumber = readOptionalPositiveInt(payload, "chapterNumber", tool)
  const targetChapters = readOptionalPositiveIntArray(payload, "targetChapters", tool)
  const climaxChapters = readOptionalPositiveIntArray(payload, "climaxChapters", tool)
  const minSetupLeadChapters = readOptionalPositiveInt(payload, "minSetupLeadChapters", tool, 500)

  const options: AuditSetupPayoffOptions = {
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(targetChapters !== undefined ? { targetChapters } : {}),
    ...(climaxChapters !== undefined ? { climaxChapters } : {}),
    ...(minSetupLeadChapters !== undefined ? { minSetupLeadChapters } : {}),
  }

  const report = await auditSetupPayoffSufficiency(projectPath, options)
  return {
    ok: true,
    projectPath,
    ...report,
    zeroLlm: true,
  }
}

/** 处理 `planning.link_causal_chain` MCP 桥接请求。 */
export async function handlePlanningLinkCausalChain(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "planning.link_causal_chain"
  const id = readOptionalTrimmedString(payload, "id", tool)
  const setupChapter = readRequiredPositiveInt(payload, "setupChapter", tool)
  const setupSummary = readRequiredString(payload, "setupSummary", tool)
  const catalystChapter = readOptionalPositiveInt(payload, "catalystChapter", tool)
  const catalystSummary = readOptionalTrimmedString(payload, "catalystSummary", tool)
  const payoffChapter = readRequiredPositiveInt(payload, "payoffChapter", tool)
  const payoffSummary = readRequiredString(payload, "payoffSummary", tool)
  const foreshadowingId = readOptionalTrimmedString(payload, "foreshadowingId", tool)
  const setupNodeId = readOptionalTrimmedString(payload, "setupNodeId", tool)
  const catalystNodeId = readOptionalTrimmedString(payload, "catalystNodeId", tool)
  const payoffNodeId = readOptionalTrimmedString(payload, "payoffNodeId", tool)
  const entities = readOptionalStringArray(payload, "entities", tool)

  let status: CausalChainStatus | undefined
  if (payload.status !== undefined && payload.status !== null) {
    if (typeof payload.status !== "string" || !VALID_CAUSAL_STATUSES.has(payload.status)) {
      throw new Error(`${tool}: \`status\` 必须是 planned / planted / triggered / paid_off`)
    }
    status = payload.status as CausalChainStatus
  }

  const input: LinkCausalChainInput = {
    ...(id ? { id } : {}),
    setupChapter,
    setupSummary,
    ...(catalystChapter !== undefined ? { catalystChapter } : {}),
    ...(catalystSummary ? { catalystSummary } : {}),
    payoffChapter,
    payoffSummary,
    ...(foreshadowingId ? { foreshadowingId } : {}),
    ...(setupNodeId ? { setupNodeId } : {}),
    ...(catalystNodeId ? { catalystNodeId } : {}),
    ...(payoffNodeId ? { payoffNodeId } : {}),
    ...(entities !== undefined ? { entities } : {}),
    ...(status !== undefined ? { status } : {}),
  }

  const result = await linkCausalChain(projectPath, input)
  return {
    ok: true,
    projectPath,
    ...result,
    zeroLlm: true,
  }
}

/** 处理 `audit.commercial_conversion` MCP 桥接请求。 */
export async function handleAuditCommercialConversion(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "audit.commercial_conversion"
  let platform: CommercialPlatformPreset | undefined
  if (payload.platform !== undefined && payload.platform !== null) {
    if (typeof payload.platform !== "string" || !VALID_PLATFORMS.has(payload.platform)) {
      throw new Error(`${tool}: \`platform\` 必须是 tomato / qidian / general`)
    }
    platform = payload.platform as CommercialPlatformPreset
  }

  const protagonistName = readOptionalTrimmedString(payload, "protagonistName", tool)
  const fromChapter = readOptionalPositiveInt(payload, "fromChapter", tool)
  const toChapter = readOptionalPositiveInt(payload, "toChapter", tool)
  if (fromChapter !== undefined && toChapter !== undefined && fromChapter > toChapter) {
    throw new Error(`${tool}: \`fromChapter\` (${fromChapter}) 不能大于 \`toChapter\` (${toChapter})`)
  }
  const paywallChapter = readOptionalPositiveInt(payload, "paywallChapter", tool)

  const options: CommercialConversionAuditOptions = {
    ...(platform !== undefined ? { platform } : {}),
    ...(protagonistName ? { protagonistName } : {}),
    ...(fromChapter !== undefined ? { fromChapter } : {}),
    ...(toChapter !== undefined ? { toChapter } : {}),
    ...(paywallChapter !== undefined ? { paywallChapter } : {}),
  }

  const report = await auditCommercialConversion(projectPath, options)
  return {
    ok: true,
    projectPath,
    ...report,
    zeroLlm: true,
  }
}

/** 处理 `review.scene_info_delta` MCP 桥接请求。 */
export async function handleReviewSceneInfoDelta(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "review.scene_info_delta"
  const chapterNumber = readRequiredPositiveInt(payload, "chapterNumber", tool)
  const content = readOptionalTrimmedString(payload, "content", tool)
  const povCharacter = readOptionalTrimmedString(payload, "povCharacter", tool)
  const priorWindowChapters = readOptionalPositiveInt(payload, "priorWindowChapters", tool, 30)

  const options: AnalyzeSceneInfoDeltaOptions = {
    chapterNumber,
    ...(content ? { content } : {}),
    ...(povCharacter ? { povCharacter } : {}),
    ...(priorWindowChapters !== undefined ? { priorWindowChapters } : {}),
  }

  const report = await analyzeSceneInfoDelta(projectPath, options)
  return {
    ok: true,
    projectPath,
    ...report,
    zeroLlm: true,
  }
}
