// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Phase 4 运维与 Canon 仲裁 MCP 桥接处理器（Issue #117）。
 *
 * 严格经 `@/lib/novel/canon`、`@/lib/novel/control-plane`、`@/lib/novel/telemetry`
 * 领域 barrel 导入（由 Wave 4E 统一接线导出）。
 */

import {
  detectCanonContradictions,
  planCanonAutoSupersede,
  type DetectCanonContradictionsOptions,
  type PlanCanonAutoSupersedeOptions,
} from "@/lib/novel/canon"
import {
  acquireResourceLease,
  listActiveResourceLeases,
  releaseResourceLease,
  renewResourceLease,
} from "@/lib/novel/control-plane"
import {
  queryPipelineTelemetry,
  type QueryPipelineTelemetryOptions,
} from "@/lib/novel/telemetry"

function readOptionalNonEmptyString(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
): string | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") {
    throw new Error(`${toolName}: \`${field}\` 必须是字符串`)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(`${toolName}: \`${field}\` 不能为空白字符串`)
  }
  return trimmed
}

function requireNonEmptyString(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
): string {
  const value = readOptionalNonEmptyString(payload, field, toolName)
  if (value === undefined) {
    throw new Error(`${toolName}: 缺少必填字符串参数 \`${field}\``)
  }
  return value
}

function readOptionalPositiveInt(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
): number | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new Error(`${toolName}: \`${field}\` 必须是正整数`)
  }
  return raw
}

function readOptionalFiniteNumber(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
  min: number,
  max: number,
): number | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new Error(`${toolName}: \`${field}\` 必须是 [${min}, ${max}] 区间内的有限数字`)
  }
  return raw
}

function readOptionalBoolean(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
): boolean | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "boolean") {
    throw new Error(`${toolName}: \`${field}\` 必须是布尔值`)
  }
  return raw
}

/** 处理 `canon.detect_contradictions` MCP 请求。 */
export async function handleCanonDetectContradictions(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "canon.detect_contradictions"
  const options: DetectCanonContradictionsOptions = {
    subject: readOptionalNonEmptyString(payload, "subject", toolName),
    chapter: readOptionalPositiveInt(payload, "chapter", toolName),
    numericJumpRatio: readOptionalFiniteNumber(payload, "numericJumpRatio", toolName, 1.1, 10_000),
  }
  const report = await detectCanonContradictions(projectPath, options)
  return {
    ok: true,
    ...report,
  }
}

/** 处理 `canon.auto_supersede_preview` 只读预览 MCP 请求（#170.3：fail-closed 强制 dryRun=true）。 */
export async function handleCanonAutoSupersedePreview(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "canon.auto_supersede_preview"
  const dryRun = readOptionalBoolean(payload, "dryRun", toolName)
  if (dryRun === false) {
    throw new Error(`${toolName}: 只读预览模式禁止 \`dryRun: false\``)
  }
  const options: PlanCanonAutoSupersedeOptions = {
    dryRun: true,
    minAutoConfidence: readOptionalFiniteNumber(payload, "minAutoConfidence", toolName, 0, 1),
    actor: readOptionalNonEmptyString(payload, "actor", toolName),
    subject: readOptionalNonEmptyString(payload, "subject", toolName),
    chapter: readOptionalPositiveInt(payload, "chapter", toolName),
    numericJumpRatio: readOptionalFiniteNumber(payload, "numericJumpRatio", toolName, 1.1, 10_000),
  }
  const result = await planCanonAutoSupersede(projectPath, options)
  return {
    ok: true,
    ...result,
  }
}

/** 处理 `canon.auto_supersede_plan` MCP 请求。 */
export async function handleCanonAutoSupersedePlan(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "canon.auto_supersede_plan"
  const options: PlanCanonAutoSupersedeOptions = {
    dryRun: readOptionalBoolean(payload, "dryRun", toolName),
    minAutoConfidence: readOptionalFiniteNumber(payload, "minAutoConfidence", toolName, 0, 1),
    actor: readOptionalNonEmptyString(payload, "actor", toolName),
    leaseHolder: readOptionalNonEmptyString(payload, "leaseHolder", toolName),
    leaseEtag: readOptionalNonEmptyString(payload, "leaseEtag", toolName),
    subject: readOptionalNonEmptyString(payload, "subject", toolName),
    chapter: readOptionalPositiveInt(payload, "chapter", toolName),
    numericJumpRatio: readOptionalFiniteNumber(payload, "numericJumpRatio", toolName, 1.1, 10_000),
  }
  const result = await planCanonAutoSupersede(projectPath, options)
  return {
    ok: true,
    ...result,
  }
}

/** 处理 `ops.acquire_lease` MCP 请求。 */
export async function handleOpsAcquireLease(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "ops.acquire_lease"
  const resource = requireNonEmptyString(payload, "resource", toolName)
  const holder = requireNonEmptyString(payload, "holder", toolName)
  const ttlMs = readOptionalPositiveInt(payload, "ttlMs", toolName)
  const forceTakeoverIfExpired = readOptionalBoolean(payload, "forceTakeoverIfExpired", toolName)

  const result = await acquireResourceLease(projectPath, {
    resource,
    holder,
    ttlMs,
    forceTakeoverIfExpired,
  })
  return {
    ok: result.acquired,
    ...result,
  }
}

/** 处理 `ops.renew_lease` MCP 请求。 */
export async function handleOpsRenewLease(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "ops.renew_lease"
  const resource = requireNonEmptyString(payload, "resource", toolName)
  const holder = requireNonEmptyString(payload, "holder", toolName)
  const etag = readOptionalNonEmptyString(payload, "etag", toolName)
  const ttlMs = readOptionalPositiveInt(payload, "ttlMs", toolName)

  const result = await renewResourceLease(projectPath, {
    resource,
    holder,
    etag,
    ttlMs,
  })
  return {
    ok: result.renewed,
    ...result,
  }
}

/** 处理 `ops.release_lease` MCP 请求。 */
export async function handleOpsReleaseLease(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "ops.release_lease"
  const resource = requireNonEmptyString(payload, "resource", toolName)
  const holder = requireNonEmptyString(payload, "holder", toolName)
  const etag = readOptionalNonEmptyString(payload, "etag", toolName)

  const result = await releaseResourceLease(projectPath, {
    resource,
    holder,
    etag,
  })
  return {
    ok: result.released,
    ...result,
  }
}

/** 处理 `ops.list_leases` MCP 请求（列出当前未过期活跃资源租约，支持按 resource / holder 过滤）。 */
export async function handleOpsListLeases(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "ops.list_leases"
  const resourceFilter = readOptionalNonEmptyString(payload, "resource", toolName)
  if (resourceFilter !== undefined && !/^[a-zA-Z0-9_:-]{2,64}$/.test(resourceFilter)) {
    throw new Error(`${toolName}: \`resource\` 仅允许 2-64 位字母/数字/下划线/冒号/连字符`)
  }
  const holderFilter = readOptionalNonEmptyString(payload, "holder", toolName)

  const all = await listActiveResourceLeases(projectPath)
  const leases = all.filter((lease) => {
    if (resourceFilter !== undefined && lease.resource !== resourceFilter) return false
    if (holderFilter !== undefined && lease.holder !== holderFilter) return false
    return true
  })
  return {
    ok: true,
    count: leases.length,
    leases,
  }
}

/** 处理 `ops.pipeline_telemetry` MCP 请求。 */
export async function handleOpsPipelineTelemetry(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "ops.pipeline_telemetry"
  const fromChapter = readOptionalPositiveInt(payload, "fromChapter", toolName)
  const toChapter = readOptionalPositiveInt(payload, "toChapter", toolName)
  if (fromChapter !== undefined && toChapter !== undefined && fromChapter > toChapter) {
    throw new Error(`${toolName}: \`fromChapter\` (${fromChapter}) 不能大于 \`toChapter\` (${toChapter})`)
  }
  const options: QueryPipelineTelemetryOptions = {
    fromChapter,
    toChapter,
    lastNChapters: readOptionalPositiveInt(payload, "lastNChapters", toolName),
    recentLimit: readOptionalPositiveInt(payload, "recentLimit", toolName),
  }
  const report = await queryPipelineTelemetry(projectPath, options)
  return {
    ok: true,
    ...report,
  }
}
