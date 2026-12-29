// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * `state-bridge` 流水线遥测埋点辅助（Issue #117）。
 *
 * 从 `state-bridge-handlers.ts` 独立拆分以保持单文件体积上限（<= 1200 行）；
 * 对 `draft -> gate -> blind_review -> patch -> commit` 五类生产 MCP 操作记录真实耗时与门控结果，
 * 遥测落盘失败只记 warn，绝不阻断主 MCP 响应。
 */

import { readDraftChapterNumber } from "@/lib/novel/chapter"
import type {
  PipelineTelemetryOutcome,
  PipelineTelemetryStage,
} from "@/lib/novel/telemetry"
import { logger, toErrorMessage } from "@/lib/utils"

import type {
  StateBridgeDeps,
  StateOp,
  StateRequestPayload,
  StateResponse,
} from "./state-bridge-types"

const TELEMETRY_STAGE_BY_OP: Partial<Record<StateOp, PipelineTelemetryStage>> = {
  "draft-write": "draft",
  "gate-check-mechanical": "gate",
  "draft-record-review": "blind_review",
  "draft-patch": "patch",
  "draft-accept": "commit",
  chapter_commit_bundle: "commit",
}

export function resolveBridgeTelemetryStage(op: StateOp): PipelineTelemetryStage | undefined {
  return TELEMETRY_STAGE_BY_OP[op]
}

function parsePositiveChapterInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value
  if (typeof value === "string") return readDraftChapterNumber(value)
  return undefined
}

function extractTelemetryChapterNumber(
  payload: StateRequestPayload,
  response: StateResponse,
): number | undefined {
  const params = payload.params ?? {}
  const fromParams =
    parsePositiveChapterInt(params.chapterNumber)
    ?? parsePositiveChapterInt(params.chapter)
    ?? parsePositiveChapterInt(params.chapterName)
    ?? parsePositiveChapterInt(params.draftId)
  if (fromParams !== undefined) return fromParams

  const val = response.value
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined
  const rec = val as Record<string, unknown>
  const target =
    rec.target && typeof rec.target === "object" && !Array.isArray(rec.target)
      ? (rec.target as Record<string, unknown>)
      : undefined
  return (
    parsePositiveChapterInt(rec.chapterNumber)
    ?? parsePositiveChapterInt(rec.chapterName)
    ?? parsePositiveChapterInt(target?.number)
    ?? parsePositiveChapterInt(target?.chapterName)
  )
}

function extractTelemetryOutcomeAndGates(
  op: StateOp,
  response: StateResponse,
): { outcome: PipelineTelemetryOutcome; blockingGates: string[] } {
  if (!response.ok) return { outcome: "fail", blockingGates: [op] }
  const val = response.value
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    return { outcome: "pass", blockingGates: [] }
  }
  const rec = val as Record<string, unknown>
  if (op === "gate-check-mechanical") {
    const p0Count = typeof rec.p0Count === "number" ? rec.p0Count : 0
    const failed = rec.passed === false || p0Count > 0
    const codes = Array.isArray(rec.blockingCodes)
      ? rec.blockingCodes.filter((c): c is string => typeof c === "string").slice(0, 10)
      : []
    return {
      outcome: failed ? "fail" : "pass",
      blockingGates: failed && codes.length === 0 ? ["mechanical_gate_p0"] : codes,
    }
  }
  if (op === "draft-record-review") {
    const verdict = typeof rec.verdict === "string" ? rec.verdict.toLowerCase() : ""
    if (verdict === "rework" || verdict === "revise") {
      return { outcome: "rework", blockingGates: ["blind_review_rework"] }
    }
    if (rec.passed === false || verdict === "fail" || verdict === "reject") {
      return { outcome: "fail", blockingGates: ["blind_review_fail"] }
    }
  }
  return { outcome: "pass", blockingGates: [] }
}

export async function recordBridgePipelineTelemetry(
  payload: StateRequestPayload,
  response: StateResponse,
  deps: StateBridgeDeps,
  stage: PipelineTelemetryStage,
  durationMs: number,
): Promise<void> {
  const recorder = deps.recordPipelineTelemetry
  if (!recorder) return
  const projectPath = (deps.readProjectPath() ?? "").trim()
  if (!projectPath) return
  const chapterNumber = extractTelemetryChapterNumber(payload, response)
  if (chapterNumber === undefined) return
  const { outcome, blockingGates } = extractTelemetryOutcomeAndGates(payload.op, response)
  try {
    await recorder(projectPath, {
      chapterNumber,
      stage,
      outcome,
      durationMs,
      blockingGates,
      actor: "mcp-bridge",
    })
  } catch (err) {
    logger.warn("mcp:state-bridge", "Failed to record pipeline telemetry event", {
      op: payload.op,
      stage,
      chapterNumber,
      error: toErrorMessage(err),
    })
  }
}
