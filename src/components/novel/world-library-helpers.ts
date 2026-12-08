// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 世界设定库纯辅助逻辑（F1-F15 拆分）：
 * 仅依赖 `@/lib/novel` barrel 与纯数据结构校验，严禁直接读写磁盘（Check #15 单写手合规）。
 */

import i18n from "@/i18n"
import { REQUIRED_WORLD_LAYERS, WORLD_LAYERS, createEmptyWorldBlueprint, mergeWorldBlueprintPatch, validateWorldBlueprint } from "@/lib/novel"
import type { WorldBlueprint, WorldLayer, WorldValidation } from "@/lib/novel/canon"

export const CORRUPT_BLUEPRINT_ERROR = i18n.t("novel.worldLibrary.corruptBlueprint")
export const DEFAULT_WORLD_TYPE = "fantasy"

export interface WorldCrossRef {
  from: WorldLayer
  to: WorldLayer
  term: string
}

export type WorldValidationErrorCode =
  | "worldTypeRequired"
  | "entryRequired"
  | "entryDuplicate"
  | "crossRefTermRequired"
  | "crossRefDuplicate"

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: WorldValidationErrorCode }

const WORLD_LAYER_SET: ReadonlySet<string> = new Set(WORLD_LAYERS)
const REQUIRED_LAYER_SET: ReadonlySet<WorldLayer> = new Set(REQUIRED_WORLD_LAYERS)

/** 判断错误文案是否属于「文件存在但 JSON/结构损坏无法解析」场景（需两步确认才允许重置）。 */
export function isCorruptWorldBlueprintError(errorMessage: string | null | undefined): boolean {
  if (!errorMessage) return false
  if (errorMessage === CORRUPT_BLUEPRINT_ERROR) return true
  return /世界蓝图存在，但无法解析|unexpected token|json|corrupt|invalid.*blueprint|无法解析|损坏/i.test(errorMessage)
}

/** 判断指定层是否属于必填骨架层。 */
export function isRequiredWorldLayer(layer: WorldLayer): boolean {
  return REQUIRED_LAYER_SET.has(layer)
}

/** 按既有校验器构造前端视图快照（纯计算）。 */
export function buildSnapshotFromBlueprint(blueprint: WorldBlueprint): {
  blueprint: WorldBlueprint
  validation: WorldValidation
} {
  return {
    blueprint,
    validation: validateWorldBlueprint(blueprint),
  }
}

/**
 * 空态模版 / Seed 世界蓝图构造：
 * - `mode: "seed"`（默认）：调用 domain 层 `mergeWorldBlueprintPatch(..., { fillMissingRequired: true })`
 *   确定性补齐 5 个必填层基线，使 `validateWorldBlueprint` 立即达标；
 * - `mode: "empty"`：构造仅含 `worldType` 的空白蓝图骨架。
 */
export function createSeedWorldBlueprint(
  worldType?: string,
  mode: "seed" | "empty" = "seed",
): WorldBlueprint {
  const normalizedType = worldType?.trim() || DEFAULT_WORLD_TYPE
  const base = createEmptyWorldBlueprint(normalizedType)
  if (mode === "empty") return base
  return mergeWorldBlueprintPatch(base, {
    worldType: normalizedType,
    mode: "replace",
    fillMissingRequired: true,
  })
}

/** 深拷贝世界蓝图（纯函数，绝不原地修改入参）。 */
export function cloneWorldBlueprint(bp: WorldBlueprint): WorldBlueprint {
  const layers: Partial<Record<WorldLayer, string[]>> = {}
  const sourceLayers = bp.layers ?? {}
  for (const layer of WORLD_LAYERS) {
    const entries = sourceLayers[layer]
    if (Array.isArray(entries) && entries.length > 0) {
      layers[layer] = [...entries]
    }
  }
  const sourceRefs = Array.isArray(bp.crossRefs) ? bp.crossRefs : []
  const crossRefs = sourceRefs.map((ref) => ({
    from: ref.from,
    to: ref.to,
    term: ref.term,
  }))
  return {
    version: bp.version || "1.0",
    worldType: bp.worldType ?? "",
    layers,
    crossRefs,
  }
}

/** 校验世界类型输入（禁止纯空白）。 */
export function validateWorldTypeInput(rawWorldType: string): ValidationResult<string> {
  const trimmed = rawWorldType.trim()
  if (!trimmed) {
    return { ok: false, code: "worldTypeRequired" }
  }
  return { ok: true, value: trimmed }
}

/** 校验层条目输入（禁止纯空白与同层重复；编辑自身时忽略 `editingIndex`）。 */
export function validateLayerEntryInput(
  bp: WorldBlueprint,
  layer: WorldLayer,
  rawEntry: string,
  editingIndex?: number,
): ValidationResult<string> {
  const trimmed = rawEntry.trim()
  if (!trimmed) {
    return { ok: false, code: "entryRequired" }
  }
  const existing = bp.layers[layer] ?? []
  const duplicated = existing.some((item, idx) => idx !== editingIndex && item.trim() === trimmed)
  if (duplicated) {
    return { ok: false, code: "entryDuplicate" }
  }
  return { ok: true, value: trimmed }
}

/** 校验交叉引用输入（禁止空 term 与完全重复边；编辑自身时忽略 `editingIndex`）。 */
export function validateCrossRefInput(
  bp: WorldBlueprint,
  input: { from: WorldLayer; to: WorldLayer; term: string },
  editingIndex?: number,
): ValidationResult<WorldCrossRef> {
  const term = input.term.trim()
  if (!term) {
    return { ok: false, code: "crossRefTermRequired" }
  }
  const from = WORLD_LAYER_SET.has(input.from) ? input.from : WORLD_LAYERS[0]
  const to = WORLD_LAYER_SET.has(input.to) ? input.to : WORLD_LAYERS[0]
  const existing = bp.crossRefs ?? []
  const duplicated = existing.some(
    (ref, idx) =>
      idx !== editingIndex &&
      ref.from === from &&
      ref.to === to &&
      ref.term.trim() === term,
  )
  if (duplicated) {
    return { ok: false, code: "crossRefDuplicate" }
  }
  return { ok: true, value: { from, to, term } }
}

/** 纯函数：更新 worldType。 */
export function updateWorldTypeInBlueprint(bp: WorldBlueprint, worldType: string): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  next.worldType = worldType.trim()
  return next
}

/** 纯函数：向指定层追加条目（已去重校验）。 */
export function addLayerEntryInBlueprint(
  bp: WorldBlueprint,
  layer: WorldLayer,
  rawEntry: string,
): WorldBlueprint {
  const check = validateLayerEntryInput(bp, layer, rawEntry)
  if (!check.ok) return cloneWorldBlueprint(bp)
  const next = cloneWorldBlueprint(bp)
  const current = next.layers[layer] ?? []
  next.layers[layer] = [...current, check.value]
  return next
}

/** 纯函数：原位更新指定层第 `index` 条条目。 */
export function updateLayerEntryInBlueprint(
  bp: WorldBlueprint,
  layer: WorldLayer,
  index: number,
  rawEntry: string,
): WorldBlueprint {
  const current = bp.layers[layer] ?? []
  if (index < 0 || index >= current.length) return cloneWorldBlueprint(bp)
  const check = validateLayerEntryInput(bp, layer, rawEntry, index)
  if (!check.ok) return cloneWorldBlueprint(bp)
  const next = cloneWorldBlueprint(bp)
  const updated = [...(next.layers[layer] ?? [])]
  updated[index] = check.value
  next.layers[layer] = updated
  return next
}

/** 纯函数：删除指定层第 `index` 条条目（清空后移除空数组键保持整洁）。 */
export function removeLayerEntryInBlueprint(
  bp: WorldBlueprint,
  layer: WorldLayer,
  index: number,
): WorldBlueprint {
  const current = bp.layers[layer] ?? []
  if (index < 0 || index >= current.length) return cloneWorldBlueprint(bp)
  const next = cloneWorldBlueprint(bp)
  const filtered = (next.layers[layer] ?? []).filter((_, idx) => idx !== index)
  if (filtered.length === 0) {
    delete next.layers[layer]
  } else {
    next.layers[layer] = filtered
  }
  return next
}

/** 纯函数：新增交叉引用。 */
export function addCrossRefInBlueprint(bp: WorldBlueprint, input: WorldCrossRef): WorldBlueprint {
  const check = validateCrossRefInput(bp, input)
  if (!check.ok) return cloneWorldBlueprint(bp)
  const next = cloneWorldBlueprint(bp)
  next.crossRefs = [...(next.crossRefs ?? []), check.value]
  return next
}

/** 纯函数：原位更新第 `index` 条交叉引用。 */
export function updateCrossRefInBlueprint(
  bp: WorldBlueprint,
  index: number,
  input: WorldCrossRef,
): WorldBlueprint {
  const current = bp.crossRefs ?? []
  if (index < 0 || index >= current.length) return cloneWorldBlueprint(bp)
  const check = validateCrossRefInput(bp, input, index)
  if (!check.ok) return cloneWorldBlueprint(bp)
  const next = cloneWorldBlueprint(bp)
  const updated = [...(next.crossRefs ?? [])]
  updated[index] = check.value
  next.crossRefs = updated
  return next
}

/** 纯函数：删除第 `index` 条交叉引用。 */
export function removeCrossRefInBlueprint(bp: WorldBlueprint, index: number): WorldBlueprint {
  const current = bp.crossRefs ?? []
  if (index < 0 || index >= current.length) return cloneWorldBlueprint(bp)
  const next = cloneWorldBlueprint(bp)
  next.crossRefs = (next.crossRefs ?? []).filter((_, idx) => idx !== index)
  return next
}
