// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 世界设定库纯辅助逻辑（F1-F15 拆分）：
 * 仅依赖 `@/lib/novel` barrel 与纯数据结构校验，严禁直接读写磁盘（Check #15 单写手合规）。
 */

import i18n from "@/i18n"
import {
  REQUIRED_WORLD_LAYERS,
  WORLD_LAYERS,
  createEmptyWorldBlueprint,
  mergeWorldBlueprintPatch,
  validateWorldBlueprint,
  worldBlueprintConstitutionToPromptFragment,
  worldBlueprintToPromptFragment,
  worldEntryMetaKey,
} from "@/lib/novel/canon"
import type {
  WorldAxiomRule,
  WorldBlueprint,
  WorldEntryMeta,
  WorldLayer,
  WorldLocationNode,
  WorldPlaneRule,
  WorldPowerSystemSpec,
  WorldRealityPolicy,
  WorldValidation,
} from "@/lib/novel/canon"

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

/** 深拷贝世界蓝图（纯函数，绝不原地修改入参，完整保留 v1.1 写实基调/宪法/力量体系/条目元数据）。 */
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
  const cloned: WorldBlueprint = {
    version: bp.version || "1.0",
    worldType: bp.worldType ?? "",
    layers,
    crossRefs,
  }
  if (bp.realityPolicy) {
    cloned.realityPolicy = { ...bp.realityPolicy }
  }
  if (Array.isArray(bp.axiomsStructured) && bp.axiomsStructured.length > 0) {
    cloned.axiomsStructured = bp.axiomsStructured.map((a) => ({
      ...a,
      ...(a.forbidTerms ? { forbidTerms: [...a.forbidTerms] } : {}),
      ...(a.exemptPhrases ? { exemptPhrases: [...a.exemptPhrases] } : {}),
    }))
  }
  if (Array.isArray(bp.powerSystems) && bp.powerSystems.length > 0) {
    cloned.powerSystems = bp.powerSystems.map((sys) => ({
      ...sys,
      ranks: (sys.ranks ?? []).map((r) => ({
        ...r,
        ...(r.aliases ? { aliases: [...r.aliases] } : {}),
        ...(r.forbidAbilityTerms ? { forbidAbilityTerms: [...r.forbidAbilityTerms] } : {}),
      })),
      ...(sys.allowRegressionPhrases ? { allowRegressionPhrases: [...sys.allowRegressionPhrases] } : {}),
    }))
  }
  if (bp.entryMeta && Object.keys(bp.entryMeta).length > 0) {
    const nextMeta: Record<string, WorldEntryMeta> = {}
    for (const [k, v] of Object.entries(bp.entryMeta)) {
      if (v) nextMeta[k] = { ...v }
    }
    if (Object.keys(nextMeta).length > 0) cloned.entryMeta = nextMeta
  }
  if (Array.isArray(bp.locations) && bp.locations.length > 0) {
    cloned.locations = bp.locations.map((loc) => ({ ...loc }))
  }
  if (Array.isArray(bp.planes) && bp.planes.length > 0) {
    cloned.planes = bp.planes.map((plane) => ({ ...plane }))
  }
  return cloned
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

/** 纯函数：原位更新指定层第 `index` 条条目（同步迁移 `entryMeta` 键）。 */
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
  const oldEntry = current[index] ?? ""
  const updated = [...(next.layers[layer] ?? [])]
  updated[index] = check.value
  next.layers[layer] = updated
  if (next.entryMeta && oldEntry !== check.value) {
    const oldKey = worldEntryMetaKey(layer, oldEntry)
    const newKey = worldEntryMetaKey(layer, check.value)
    if (oldKey in next.entryMeta) {
      const moved = next.entryMeta[oldKey]
      delete next.entryMeta[oldKey]
      if (moved) next.entryMeta[newKey] = moved
    }
  }
  return next
}

/** 纯函数：删除指定层第 `index` 条条目（清空后移除空数组键，并清理孤立 `entryMeta`）。 */
export function removeLayerEntryInBlueprint(
  bp: WorldBlueprint,
  layer: WorldLayer,
  index: number,
): WorldBlueprint {
  const current = bp.layers[layer] ?? []
  if (index < 0 || index >= current.length) return cloneWorldBlueprint(bp)
  const next = cloneWorldBlueprint(bp)
  const removed = current[index] ?? ""
  const filtered = (next.layers[layer] ?? []).filter((_, idx) => idx !== index)
  if (filtered.length === 0) {
    delete next.layers[layer]
  } else {
    next.layers[layer] = filtered
  }
  if (next.entryMeta) {
    delete next.entryMeta[worldEntryMetaKey(layer, removed)]
    if (Object.keys(next.entryMeta).length === 0) delete next.entryMeta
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

/** 切分中英文逗号/顿号/分号分隔词表并去重。 */
export function splitCsvTerms(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，、;；]/)) {
    const clean = part.trim()
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

/** 纯函数：更新或清空世界写实基调策略。 */
export function updateRealityPolicyInBlueprint(
  bp: WorldBlueprint,
  policy: WorldRealityPolicy | undefined,
): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  if (!policy) {
    delete next.realityPolicy
  } else {
    const note = policy.note?.trim()
    next.realityPolicy = {
      mode: policy.mode,
      conflictPriority: policy.conflictPriority,
      ...(note ? { note } : {}),
    }
  }
  return next
}

/** 纯函数：新增或按 id 原位更新结构化世界宪法公理。 */
export function upsertAxiomInBlueprint(bp: WorldBlueprint, axiom: WorldAxiomRule): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const list = [...(next.axiomsStructured ?? [])]
  const clean: WorldAxiomRule = {
    id: axiom.id.trim(),
    title: axiom.title.trim(),
    statement: axiom.statement.trim(),
    ...(axiom.layer ? { layer: axiom.layer } : {}),
    authority: axiom.authority,
    enforcement: axiom.enforcement,
    ...(axiom.forbidTerms && axiom.forbidTerms.length > 0 ? { forbidTerms: [...axiom.forbidTerms] } : {}),
    ...(axiom.exemptPhrases && axiom.exemptPhrases.length > 0 ? { exemptPhrases: [...axiom.exemptPhrases] } : {}),
    ...(axiom.lockedAtChapter !== undefined ? { lockedAtChapter: axiom.lockedAtChapter } : {}),
  }
  const idx = list.findIndex((item) => item.id === clean.id)
  if (idx >= 0) {
    list[idx] = clean
  } else {
    list.push(clean)
  }
  next.axiomsStructured = list
  return next
}

/** 纯函数：按 id 删除结构化世界宪法公理。 */
export function removeAxiomInBlueprint(bp: WorldBlueprint, id: string): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const remaining = (next.axiomsStructured ?? []).filter((item) => item.id !== id)
  if (remaining.length === 0) {
    delete next.axiomsStructured
  } else {
    next.axiomsStructured = remaining
  }
  return next
}

/** 纯函数：新增或按 id 原位更新力量/境界体系。 */
export function upsertPowerSystemInBlueprint(
  bp: WorldBlueprint,
  spec: WorldPowerSystemSpec,
): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const list = [...(next.powerSystems ?? [])]
  const totalRanks = spec.ranks.length
  const clean: WorldPowerSystemSpec = {
    id: spec.id.trim(),
    name: spec.name.trim(),
    direction: spec.direction,
    ranks: spec.ranks.map((r, idx) => ({
      id: r.id?.trim() || `rank-${idx + 1}`,
      name: r.name.trim(),
      order:
        Number.isFinite(r.order) && r.order > 0
          ? Math.trunc(r.order)
          : spec.direction === "descending"
            ? totalRanks - idx
            : idx + 1,
      ...(r.subLevels !== undefined && r.subLevels > 1 ? { subLevels: Math.trunc(r.subLevels) } : {}),
      ...(r.aliases && r.aliases.length > 0 ? { aliases: [...r.aliases] } : {}),
      ...(r.ceiling?.trim() ? { ceiling: r.ceiling.trim() } : {}),
      ...(r.forbidAbilityTerms && r.forbidAbilityTerms.length > 0
        ? { forbidAbilityTerms: [...r.forbidAbilityTerms] }
        : {}),
    })),
    ...(spec.costOrTaboo?.trim() ? { costOrTaboo: spec.costOrTaboo.trim() } : {}),
    ...(spec.allowRegressionPhrases && spec.allowRegressionPhrases.length > 0
      ? { allowRegressionPhrases: [...spec.allowRegressionPhrases] }
      : {}),
  }
  const idx = list.findIndex((item) => item.id === clean.id)
  if (idx >= 0) {
    list[idx] = clean
  } else {
    list.push(clean)
  }
  next.powerSystems = list
  return next
}

/** 纯函数：按 id 删除力量/境界体系。 */
export function removePowerSystemInBlueprint(bp: WorldBlueprint, id: string): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const remaining = (next.powerSystems ?? []).filter((item) => item.id !== id)
  if (remaining.length === 0) {
    delete next.powerSystems
  } else {
    next.powerSystems = remaining
  }
  return next
}

/** 纯函数：查询指定层条目的 Codex-Lite 元数据。 */
export function getEntryMetaFromBlueprint(
  bp: WorldBlueprint,
  layer: WorldLayer,
  entry: string,
): WorldEntryMeta | undefined {
  return bp.entryMeta?.[worldEntryMetaKey(layer, entry)]
}

/** 纯函数：更新或清除指定层条目的 Codex-Lite 元数据。 */
export function updateEntryMetaInBlueprint(
  bp: WorldBlueprint,
  layer: WorldLayer,
  entry: string,
  meta: WorldEntryMeta | null,
): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const key = worldEntryMetaKey(layer, entry)
  const summary = meta?.summary?.trim()
  const quote = meta?.quote?.trim()
  const sourceChapter =
    meta?.sourceChapter !== undefined && Number.isInteger(meta.sourceChapter) && meta.sourceChapter >= 1
      ? meta.sourceChapter
      : undefined
  const isEmptyDefault = !meta || (meta.tier === "common" && !summary && !quote && sourceChapter === undefined)
  if (isEmptyDefault) {
    if (next.entryMeta) {
      delete next.entryMeta[key]
      if (Object.keys(next.entryMeta).length === 0) delete next.entryMeta
    }
    return next
  }
  next.entryMeta = {
    ...(next.entryMeta ?? {}),
    [key]: {
      tier: meta.tier,
      ...(summary ? { summary } : {}),
      ...(sourceChapter !== undefined ? { sourceChapter } : {}),
      ...(quote ? { quote } : {}),
    },
  }
  return next
}

/** 判断 candidateParentId 是否会导致地点树形成自环或祖先环。 */
export function wouldCreateLocationCycle(
  locations: readonly WorldLocationNode[],
  nodeId: string,
  candidateParentId: string | undefined,
): boolean {
  if (!candidateParentId) return false
  if (candidateParentId === nodeId) return true
  const byId = new Map(locations.map((loc) => [loc.id, loc]))
  const visited = new Set<string>([nodeId])
  let cur: string | undefined = candidateParentId
  while (cur) {
    if (visited.has(cur)) return true
    visited.add(cur)
    cur = byId.get(cur)?.parentId
  }
  return false
}

/** 纯函数：新增或按 id 原位更新地点树节点（自动防护父子环）。 */
export function upsertLocationInBlueprint(
  bp: WorldBlueprint,
  node: WorldLocationNode,
): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const list = [...(next.locations ?? [])]
  const id = node.id.trim()
  const name = node.name.trim()
  if (!id || !name) return next
  const rawParent = node.parentId?.trim() || undefined
  const safeParent =
    rawParent && !wouldCreateLocationCycle(list, id, rawParent) && list.some((item) => item.id === rawParent)
      ? rawParent
      : undefined
  const clean: WorldLocationNode = {
    id,
    name,
    ...(safeParent ? { parentId: safeParent } : {}),
    ...(node.regionType ? { regionType: node.regionType } : {}),
    ...(node.faction?.trim() ? { faction: node.faction.trim() } : {}),
    ...(node.travelNote?.trim() ? { travelNote: node.travelNote.trim() } : {}),
    ...(node.climateOrFeature?.trim() ? { climateOrFeature: node.climateOrFeature.trim() } : {}),
  }
  const idx = list.findIndex((item) => item.id === clean.id)
  if (idx >= 0) {
    list[idx] = clean
  } else {
    list.push(clean)
  }
  next.locations = list
  return next
}

/** 纯函数：按 id 删除地点节点（将直接子地点自动上移挂载至祖父节点，避免孤儿）。 */
export function removeLocationInBlueprint(bp: WorldBlueprint, id: string): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const existing = next.locations ?? []
  const target = existing.find((item) => item.id === id)
  const remainingBase = existing.filter((item) => item.id !== id)
  const remaining = remainingBase
    .map((item) => {
      if (item.parentId !== id) return item
      const promotedParent =
        target?.parentId &&
        target.parentId !== item.id &&
        !wouldCreateLocationCycle(remainingBase, item.id, target.parentId)
          ? target.parentId
          : undefined
      if (promotedParent) return { ...item, parentId: promotedParent }
      const { parentId: _drop, ...rest } = item
      return rest
    })
  if (remaining.length === 0) {
    delete next.locations
  } else {
    next.locations = remaining
  }
  return next
}

/** 纯函数：新增或按 id 原位更新位面 / 秘境规则。 */
export function upsertPlaneInBlueprint(bp: WorldBlueprint, plane: WorldPlaneRule): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const list = [...(next.planes ?? [])]
  const id = plane.id.trim()
  const name = plane.name.trim()
  const ruleOverride = plane.ruleOverride.trim()
  if (!id || !name || !ruleOverride) return next
  const clean: WorldPlaneRule = {
    id,
    name,
    ruleOverride,
    ...(plane.entryCondition?.trim() ? { entryCondition: plane.entryCondition.trim() } : {}),
    ...(plane.timeRatio?.trim() ? { timeRatio: plane.timeRatio.trim() } : {}),
    ...(plane.riskNote?.trim() ? { riskNote: plane.riskNote.trim() } : {}),
  }
  const idx = list.findIndex((item) => item.id === clean.id)
  if (idx >= 0) {
    list[idx] = clean
  } else {
    list.push(clean)
  }
  next.planes = list
  return next
}

/** 纯函数：按 id 删除位面 / 秘境规则。 */
export function removePlaneInBlueprint(bp: WorldBlueprint, id: string): WorldBlueprint {
  const next = cloneWorldBlueprint(bp)
  const remaining = (next.planes ?? []).filter((item) => item.id !== id)
  if (remaining.length === 0) {
    delete next.planes
  } else {
    next.planes = remaining
  }
  return next
}

/** 收集角色状态里已出现、但尚未登记到世界地点树中的地名（去重保序）。 */
export function collectUnlistedCastLocations(
  bp: WorldBlueprint,
  cast: readonly { location?: string | null }[],
): string[] {
  const existingNames = new Set(
    (bp.locations ?? []).map((loc) => loc.name.trim().toLowerCase()).filter(Boolean),
  )
  const seen = new Set<string>()
  const out: string[] = []
  for (const row of cast) {
    const loc = typeof row.location === "string" ? row.location.trim() : ""
    const key = loc.toLowerCase()
    if (!loc || existingNames.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push(loc)
  }
  return out
}

export interface WorldBlueprintStats {
  axiomsCount: number
  hardBlockAxiomsCount: number
  powerSystemsCount: number
  totalRanksCount: number
  locationsCount: number
  planesCount: number
  coreEntryCount: number
  backgroundEntryCount: number
  estimatedPromptChars: number
}

/** 计算蓝图宪法、力量体系、地点树、位面与预计注入字数统计（纯函数）。 */
export function computeWorldBlueprintStats(bp: WorldBlueprint | null | undefined): WorldBlueprintStats {
  if (!bp) {
    return {
      axiomsCount: 0,
      hardBlockAxiomsCount: 0,
      powerSystemsCount: 0,
      totalRanksCount: 0,
      locationsCount: 0,
      planesCount: 0,
      coreEntryCount: 0,
      backgroundEntryCount: 0,
      estimatedPromptChars: 0,
    }
  }
  const axioms = bp.axiomsStructured ?? []
  const systems = bp.powerSystems ?? []
  const locations = bp.locations ?? []
  const planes = bp.planes ?? []
  const metaValues = Object.values(bp.entryMeta ?? {})
  const constitutionChars = worldBlueprintConstitutionToPromptFragment(bp).length
  const layersChars = worldBlueprintToPromptFragment(bp).length
  return {
    axiomsCount: axioms.length,
    hardBlockAxiomsCount: axioms.filter((a) => a.enforcement === "hard_block").length,
    powerSystemsCount: systems.length,
    totalRanksCount: systems.reduce((sum, s) => sum + (s.ranks?.length ?? 0), 0),
    locationsCount: locations.length,
    planesCount: planes.length,
    coreEntryCount: metaValues.filter((m) => m?.tier === "core").length,
    backgroundEntryCount: metaValues.filter((m) => m?.tier === "background").length,
    estimatedPromptChars: constitutionChars + layersChars,
  }
}

export interface WorldLibraryMutations {
  onSaveWorldType: (nextWorldType: string) => Promise<boolean>
  onAddEntry: (layer: WorldLayer, entry: string) => Promise<boolean>
  onUpdateEntry: (layer: WorldLayer, index: number, nextEntry: string) => Promise<boolean>
  onDeleteEntry: (layer: WorldLayer, index: number) => Promise<boolean>
  onUpdateEntryMeta: (layer: WorldLayer, entry: string, meta: WorldEntryMeta | null) => Promise<boolean>
  onSaveRealityPolicy: (policy: WorldRealityPolicy | undefined) => Promise<boolean>
  onUpsertAxiom: (axiom: WorldAxiomRule) => Promise<boolean>
  onRemoveAxiom: (id: string) => Promise<boolean>
  onUpsertPowerSystem: (spec: WorldPowerSystemSpec) => Promise<boolean>
  onRemovePowerSystem: (id: string) => Promise<boolean>
  onUpsertLocation: (node: WorldLocationNode) => Promise<boolean>
  onRemoveLocation: (id: string) => Promise<boolean>
  onUpsertPlane: (plane: WorldPlaneRule) => Promise<boolean>
  onRemovePlane: (id: string) => Promise<boolean>
  onAddCrossRef: (ref: WorldCrossRef) => Promise<boolean>
  onUpdateCrossRef: (index: number, ref: WorldCrossRef) => Promise<boolean>
  onDeleteCrossRef: (index: number) => Promise<boolean>
}

export function buildWorldLibraryMutations(
  blueprint: WorldBlueprint,
  persistBlueprint: (next: WorldBlueprint) => Promise<boolean>,
): WorldLibraryMutations {
  return {
    onSaveWorldType: (nextType) => persistBlueprint(updateWorldTypeInBlueprint(blueprint, nextType)),
    onAddEntry: (layer, entry) => persistBlueprint(addLayerEntryInBlueprint(blueprint, layer, entry)),
    onUpdateEntry: (layer, idx, next) => persistBlueprint(updateLayerEntryInBlueprint(blueprint, layer, idx, next)),
    onDeleteEntry: (layer, idx) => persistBlueprint(removeLayerEntryInBlueprint(blueprint, layer, idx)),
    onUpdateEntryMeta: (layer, entry, meta) => persistBlueprint(updateEntryMetaInBlueprint(blueprint, layer, entry, meta)),
    onSaveRealityPolicy: (policy) => persistBlueprint(updateRealityPolicyInBlueprint(blueprint, policy)),
    onUpsertAxiom: (axiom) => persistBlueprint(upsertAxiomInBlueprint(blueprint, axiom)),
    onRemoveAxiom: (id) => persistBlueprint(removeAxiomInBlueprint(blueprint, id)),
    onUpsertPowerSystem: (spec) => persistBlueprint(upsertPowerSystemInBlueprint(blueprint, spec)),
    onRemovePowerSystem: (id) => persistBlueprint(removePowerSystemInBlueprint(blueprint, id)),
    onUpsertLocation: (node) => persistBlueprint(upsertLocationInBlueprint(blueprint, node)),
    onRemoveLocation: (id) => persistBlueprint(removeLocationInBlueprint(blueprint, id)),
    onUpsertPlane: (plane) => persistBlueprint(upsertPlaneInBlueprint(blueprint, plane)),
    onRemovePlane: (id) => persistBlueprint(removePlaneInBlueprint(blueprint, id)),
    onAddCrossRef: (ref) => persistBlueprint(addCrossRefInBlueprint(blueprint, ref)),
    onUpdateCrossRef: (idx, ref) => persistBlueprint(updateCrossRefInBlueprint(blueprint, idx, ref)),
    onDeleteCrossRef: (idx) => persistBlueprint(removeCrossRefInBlueprint(blueprint, idx)),
  }
}
