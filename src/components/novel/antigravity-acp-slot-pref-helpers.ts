// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Per-slot model & thinking-effort persistence and safe auto-replay helpers
 * for the Antigravity ACP panel (`writer` / `reviewer` / `architect`).
 *
 * Never persists tokens, transcripts, or arbitrary config keys; unknown or
 * unsupported model/effort options during replay are silently skipped.
 */

import {
  setAntigravityAcpConfigOption,
  type AcpConfigOption,
  type AcpRoleSlotId,
} from "@/lib/antigravity-acp-client"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  savePersistedAcpSlotModelPref,
  type AcpEffortLevel,
} from "@/stores/antigravity-acp-session-persistence"

const EFFORT_LEVEL_SET: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"])
const MODEL_CONFIG_ID_RE = /^(?:model|selected_model|default_model)$/i
const EFFORT_CONFIG_ID_RE = /^(?:effort|thinking_effort|reasoning_effort|thinking_level|thinking)$/i

interface ExtractedSlotModelPref {
  model?: string
  effort?: AcpEffortLevel
}

function normalizeAcpEffortLevel(raw: string): AcpEffortLevel | null {
  const lower = raw.trim().toLowerCase()
  return EFFORT_LEVEL_SET.has(lower) ? (lower as AcpEffortLevel) : null
}

/** 从 ACP `config_option` 变更中提取可持久化的 model / effort 字段（非相关键返回 null）。 */
function extractModelAndEffortFromConfigChange(
  configId: string,
  value: string,
): ExtractedSlotModelPref | null {
  const id = configId.trim()
  const trimmedValue = value.trim()
  if (!id || !trimmedValue) return null
  if (MODEL_CONFIG_ID_RE.test(id)) {
    return { model: trimmedValue }
  }
  if (EFFORT_CONFIG_ID_RE.test(id)) {
    const effort = normalizeAcpEffortLevel(trimmedValue)
    return effort ? { effort } : null
  }
  return null
}

/** 同步更新内存 store 并按工作区持久化槽位 model / effort 偏好。 */
export function persistSlotConfigChangePref(params: {
  workspacePath?: string
  slot: AcpRoleSlotId
  configId: string
  value: string
  setSlotModelPref?: (
    slot: AcpRoleSlotId,
    pref: { model?: string | null; effort?: AcpEffortLevel | null },
  ) => void
}): void {
  const extracted = extractModelAndEffortFromConfigChange(params.configId, params.value)
  if (!extracted) return
  params.setSlotModelPref?.(params.slot, extracted)
  const ws = params.workspacePath?.trim()
  if (ws) {
    savePersistedAcpSlotModelPref(ws, params.slot, extracted)
  }
}

function findMatchingOption(
  options: readonly AcpConfigOption[],
  kind: "model" | "effort",
  desiredValue: string,
): { option: AcpConfigOption; targetValue: string } | null {
  const pattern = kind === "model" ? MODEL_CONFIG_ID_RE : EFFORT_CONFIG_ID_RE
  const desiredLower = desiredValue.trim().toLowerCase()
  for (const opt of options) {
    if (!pattern.test(opt.id.trim())) continue
    if (opt.options.length === 0) {
      return { option: opt, targetValue: desiredValue.trim() }
    }
    const exact = opt.options.find((choice) => choice.value === desiredValue.trim())
    if (exact) return { option: opt, targetValue: exact.value }
    const ci = opt.options.find((choice) => choice.value.toLowerCase() === desiredLower)
    if (ci) return { option: opt, targetValue: ci.value }
  }
  return null
}

/**
 * 新建/重建槽位会话后，尽力自动回放该槽位持久化的 `preferredModel` / `preferredEffort`。
 * 若当前服务端未提供对应选项或调用失败，仅记录 warn，绝不阻塞主流程。
 */
export async function reapplyPersistedSlotModelPrefs(params: {
  sessionId: string
  slot: AcpRoleSlotId
  slotArg?: AcpRoleSlotId
  configOptions: readonly AcpConfigOption[]
  preferredModel: string | null
  preferredEffort: AcpEffortLevel | null
  setConfigOptions: (
    options: AcpConfigOption[] | ((prev: AcpConfigOption[]) => AcpConfigOption[]),
    slot?: AcpRoleSlotId,
  ) => void
}): Promise<{ applied: string[]; skipped: string[] }> {
  const applied: string[] = []
  const skipped: string[] = []
  const candidates: Array<{ kind: "model" | "effort"; value: string }> = []
  if (params.preferredModel?.trim()) candidates.push({ kind: "model", value: params.preferredModel.trim() })
  if (params.preferredEffort) candidates.push({ kind: "effort", value: params.preferredEffort })

  for (const item of candidates) {
    const match = findMatchingOption(params.configOptions, item.kind, item.value)
    if (!match) {
      skipped.push(item.kind)
      continue
    }
    if (match.option.currentValue === match.targetValue) {
      continue
    }
    try {
      await setAntigravityAcpConfigOption(
        params.sessionId,
        match.option.id,
        match.targetValue,
        params.slotArg,
      )
      params.setConfigOptions(
        (prev) => prev.map((o) => (o.id === match.option.id ? { ...o, currentValue: match.targetValue } : o)),
        params.slot,
      )
      applied.push(item.kind)
    } catch (err) {
      skipped.push(item.kind)
      logger.warn("acp-slot-pref", "failed to reapply persisted slot preference", {
        slot: params.slot,
        kind: item.kind,
        error: toErrorMessage(err),
      })
    }
  }
  return { applied, skipped }
}
