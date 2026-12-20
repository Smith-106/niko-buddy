/**
 * R-anwa-1 (26 审计落地): WorldBlueprint — 世界观分层骨架与一致性.
 *
 * 架构需求参考（独立洁净室设计实现，未复制上游源码）：reference/AI-Novel-Writing-Assistant server/src/services/world/
 * worldStructure.ts（WorldStructuredData：axioms/background/geography/cultures/
 * magicSystem/politics/races/religions/technology/conflicts/history/economy/
 * factions 分层）+ worldConsistency.ts + worldSkeletonGeneration.ts。
 * 26 号审计三票共识盲区（value 8/5/6 全票 worth_absorbing）。
 *
 * 定位：世界观分层骨架数据模型 + 确定性完备性/一致性检查 + prompt 注入。
 * 骨架内容本身由写作流程产出（draft-first），本模块只做结构治理与
 * 确定性校验，不伪造语义生成。
 */

export const WORLD_LAYERS = [
  "axioms",
  "background",
  "geography",
  "cultures",
  "races",
  "magicSystem",
  "politics",
  "technology",
  "economy",
  "religions",
  "history",
  "conflicts",
  "factions",
] as const

export type WorldLayer = (typeof WORLD_LAYERS)[number]

/** 必填层（ANWA worldStructure 核心层；缺任一视为骨架不完备）。 */
export const REQUIRED_WORLD_LAYERS: WorldLayer[] = [
  "axioms",
  "background",
  "geography",
  "cultures",
  "conflicts",
]

/** 真实与幻想写实度基调。 */
export type WorldRealityMode = "historical" | "altered_history" | "fantasy"

/** 现实常识与虚构设定冲突时的仲裁优先级。 */
export type WorldConflictPriority = "history_first" | "balanced" | "setting_first"

export interface WorldRealityPolicy {
  mode: WorldRealityMode
  conflictPriority: WorldConflictPriority
  note?: string
}

/** 单条可执行世界公理的权威方向：虚构覆写现实 vs 现实常识兜底。 */
export type WorldAxiomAuthority = "fiction_overrides_reality" | "reality_baseline"

/** 世界公理执罚级别：P0 硬阻断 / 软警告 / 仅提示词注入。 */
export type WorldAxiomEnforcement = "hard_block" | "soft_warn" | "prompt_only"

export interface WorldAxiomRule {
  id: string
  title: string
  statement: string
  layer?: WorldLayer
  authority: WorldAxiomAuthority
  enforcement: WorldAxiomEnforcement
  /** 确定性机械禁词（零 LLM；仅在 enforcement !== "prompt_only" 时生效）。 */
  forbidTerms?: string[]
  /** 上下文窗口豁免短语（命中点 ±24 字内出现任一短语则放行）。 */
  exemptPhrases?: string[]
  /** 从第 N 章起锁定生效（缺省全书生效）。 */
  lockedAtChapter?: number
}

export interface WorldPowerRankNode {
  id: string
  name: string
  aliases?: string[]
  /** 单调大阶秩（数字越大或越小由所属体系 direction 决定）。 */
  order: number
  /** 可选小阶上限（如 9 层 → 复合秩 order * 100 + subLevel）。 */
  subLevels?: number
  /** 本阶战力上限或核心标志。 */
  ceiling?: string
  /** 本阶（及更低阶）禁止使用的越阶能力词（如炼气期禁「御剑飞行」）。 */
  forbidAbilityTerms?: string[]
}

export interface WorldPowerSystemSpec {
  id: string
  name: string
  /** 升序（如炼气→筑基→金丹）或降序（如序列 9→序列 8）。 */
  direction: "ascending" | "descending"
  /** 体系代价、瓶颈或通用禁忌说明。 */
  costOrTaboo?: string
  /** 合法跌境语境词（如「跌境」「散功」「自废修为」）。 */
  allowRegressionPhrases?: string[]
  ranks: WorldPowerRankNode[]
}

/** Codex-Lite 条目上下文裁剪重要度分级。 */
export type WorldEntryTier = "core" | "common" | "background"

export interface WorldEntryMeta {
  tier: WorldEntryTier
  /** 一句话规则/设定摘要（进入 Prompt 注入）。 */
  summary?: string
  /** 首次确立/出处章号。 */
  sourceChapter?: number
  /** 原文依据短摘（选填）。 */
  quote?: string
}

export function worldEntryMetaKey(layer: WorldLayer, entry: string): string {
  return `${layer}:${entry.trim()}`
}

/** Wave P1 可选：地点层级类型。 */
export type WorldLocationRegionType =
  | "realm"
  | "continent"
  | "region"
  | "city"
  | "sect"
  | "landmark"
  | "secret"

/** Wave P1 可选：结构化地点树节点（父子归属、派系、通行路程与地貌）。 */
export interface WorldLocationNode {
  id: string
  name: string
  parentId?: string
  regionType?: WorldLocationRegionType
  faction?: string
  travelNote?: string
  climateOrFeature?: string
}

/** Wave P1 可选：位面 / 秘境 / 副本特殊规则（默认折叠，按需启用）。 */
export interface WorldPlaneRule {
  id: string
  name: string
  entryCondition?: string
  ruleOverride: string
  timeRatio?: string
  riskNote?: string
}

export interface WorldBlueprint {
  version: string
  worldType: string
  /** 分层内容：层名 → 条目列表（每层 0..n 条）。 */
  layers: Partial<Record<WorldLayer, string[]>>
  /** 交叉引用：条目跨层引用（如 magicSystem 引用某 race 名）。 */
  crossRefs?: Array<{ from: WorldLayer; to: WorldLayer; term: string }>
  /** v1.1 可选：真实与幻想基调及冲突裁决优先级。 */
  realityPolicy?: WorldRealityPolicy
  /** v1.1 可选：可执行世界宪法规则（直连稳定前缀与 P0 机械门控）。 */
  axiomsStructured?: WorldAxiomRule[]
  /** v1.1 可选：有序力量/境界阶梯（驱动数值序数校验与修炼台账）。 */
  powerSystems?: WorldPowerSystemSpec[]
  /** v1.1 可选：按 `${layer}:${entry}` 挂载的 Codex-Lite 分级与一句话规则元数据。 */
  entryMeta?: Record<string, WorldEntryMeta>
  /** v1.2 可选：结构化地点树（父子归属/派系/路程）。 */
  locations?: WorldLocationNode[]
  /** v1.2 可选：位面 / 秘境 / 特殊区域规则覆写。 */
  planes?: WorldPlaneRule[]
}

export function createEmptyWorldBlueprint(worldType: string): WorldBlueprint {
  return { version: "1.0", worldType, layers: {}, crossRefs: [] }
}

export interface WorldFinding {
  code:
    | "missing_layer"
    | "empty_layer"
    | "dangling_cross_ref"
    | "invalid_axiom"
    | "invalid_power_system"
  layer?: WorldLayer
  severity: "error" | "warn"
  message: string
}

export interface WorldValidation {
  findings: WorldFinding[]
  /** 完备（必填层全非空）且无 error → complete。 */
  verdict: "complete" | "incomplete"
}

function matchesCrossRefEntry(entry: string, term: string): boolean {
  const e = entry.trim()
  const t = term.trim()
  if (!e || !t) return false
  if (e === t) return true
  return (
    e.startsWith(`${t}：`) ||
    e.startsWith(`${t}:`) ||
    e.startsWith(`${t}（`) ||
    e.startsWith(`${t}(`) ||
    e.startsWith(`${t} —`) ||
    e.startsWith(`${t} -`)
  )
}

function validateStructuredWorldExtensions(bp: WorldBlueprint, findings: WorldFinding[]): void {
  for (const axiom of bp.axiomsStructured ?? []) {
    if (!axiom.id?.trim() || !axiom.statement?.trim()) {
      findings.push({
        code: "invalid_axiom",
        layer: axiom.layer ?? "axioms",
        severity: "warn",
        message: `世界宪法条目「${axiom.title || axiom.id || "未命名"}」缺少有效规则表述`,
      })
    }
  }
  for (const sys of bp.powerSystems ?? []) {
    if (!sys.name?.trim() || !Array.isArray(sys.ranks) || sys.ranks.length === 0) {
      findings.push({
        code: "invalid_power_system",
        layer: "magicSystem",
        severity: "warn",
        message: `力量体系「${sys.name || sys.id || "未命名"}」缺少名称或至少一个境界阶梯`,
      })
      continue
    }
    const seenIds = new Set<string>()
    for (const rank of sys.ranks) {
      if (!rank.name?.trim() || seenIds.has(rank.id)) {
        findings.push({
          code: "invalid_power_system",
          layer: "magicSystem",
          severity: "warn",
          message: `力量体系「${sys.name}」存在空境界名或重复境界 ID（${rank.id || "空"}）`,
        })
      }
      if (rank.id) seenIds.add(rank.id)
    }
  }
}

/**
 * 确定性骨架校验：必填层缺失/为空 → error；可选层为空 → 无发现（合法稀疏）；
 * crossRefs 的 to 层若未包含被引条目（支持精确名或 `名称：说明` 前缀）→ dangling warn。
 */
export function validateWorldBlueprint(bp: WorldBlueprint): WorldValidation {
  const findings: WorldFinding[] = []

  for (const layer of REQUIRED_WORLD_LAYERS) {
    const entries = bp.layers[layer] ?? []
    if (entries.length === 0) {
      findings.push({
        code: "missing_layer",
        layer,
        severity: "error",
        message: `必填层「${layer}」缺失或为空`,
      })
    }
  }

  for (const ref of bp.crossRefs ?? []) {
    const targetEntries = bp.layers[ref.to] ?? []
    if (!targetEntries.some((entry) => matchesCrossRefEntry(entry, ref.term))) {
      findings.push({
        code: "dangling_cross_ref",
        layer: ref.to,
        severity: "warn",
        message: `交叉引用悬空：「${ref.from}」引用「${ref.to}」层不存在的条目「${ref.term}」`,
      })
    }
  }

  validateStructuredWorldExtensions(bp, findings)

  return {
    findings,
    verdict: findings.some((f) => f.severity === "error") ? "incomplete" : "complete",
  }
}

const REALITY_MODE_ZH: Record<WorldRealityMode, string> = {
  historical: "历史写实",
  altered_history: "历史微架空",
  fantasy: "架空幻想",
}

const CONFLICT_PRIORITY_ZH: Record<WorldConflictPriority, string> = {
  history_first: "史实/常识优先",
  balanced: "均衡协调",
  setting_first: "世界设定优先",
}

const ENFORCEMENT_TAG_ZH: Record<WorldAxiomEnforcement, string> = {
  hard_block: "硬禁",
  soft_warn: "警示",
  prompt_only: "提示",
}

const AUTHORITY_TAG_ZH: Record<WorldAxiomAuthority, string> = {
  fiction_overrides_reality: "虚构覆写现实",
  reality_baseline: "现实常识兜底",
}

const ENFORCEMENT_RANK: Record<WorldAxiomEnforcement, number> = {
  hard_block: 0,
  soft_warn: 1,
  prompt_only: 2,
}

/**
 * 渲染紧凑的「世界基调、可执行宪法与力量阶梯」Prompt 片段，用于并入稳定前缀 `baseCanonRules`。
 * 若蓝图未配置任何 v1.1 结构化宪法/基调/力量体系，返回 ""（旧书字节级零回归）。
 */
export function worldBlueprintConstitutionToPromptFragment(
  bp: WorldBlueprint | null | undefined,
  options?: { chapterNumber?: number },
): string {
  if (!bp) return ""
  const lines: string[] = []

  if (bp.realityPolicy) {
    const p = bp.realityPolicy
    const notePart = p.note?.trim() ? `；说明：${p.note.trim()}` : ""
    lines.push(
      `写实基调：${REALITY_MODE_ZH[p.mode]}；冲突裁决：${CONFLICT_PRIORITY_ZH[p.conflictPriority]}${notePart}`,
    )
  }

  const activeAxioms = (bp.axiomsStructured ?? [])
    .filter((a) => {
      if (!a.statement?.trim()) return false
      if (
        a.lockedAtChapter !== undefined &&
        options?.chapterNumber !== undefined &&
        options.chapterNumber < a.lockedAtChapter
      ) {
        return false
      }
      return true
    })
    .sort((a, b) => ENFORCEMENT_RANK[a.enforcement] - ENFORCEMENT_RANK[b.enforcement])

  for (const a of activeAxioms) {
    const label = a.title?.trim() ? `${a.title.trim()}：` : ""
    const forbid = a.forbidTerms?.filter((t) => t.trim()).join("、")
    const forbidPart = forbid ? `（禁词：${forbid}）` : ""
    const gatePart =
      options?.chapterNumber === undefined && a.lockedAtChapter !== undefined
        ? `（第${a.lockedAtChapter}章起生效）`
        : ""
    lines.push(
      `[${ENFORCEMENT_TAG_ZH[a.enforcement]}|${AUTHORITY_TAG_ZH[a.authority]}] ${label}${a.statement.trim()}${forbidPart}${gatePart}`,
    )
  }

  for (const sys of bp.powerSystems ?? []) {
    if (!sys.name?.trim() || !sys.ranks?.length) continue
    const ordered = [...sys.ranks].sort((a, b) =>
      sys.direction === "descending" ? b.order - a.order : a.order - b.order,
    )
    const ladder = ordered
      .map((r) => (r.subLevels && r.subLevels > 1 ? `${r.name}(1-${r.subLevels})` : r.name))
      .join(" → ")
    const costPart = sys.costOrTaboo?.trim() ? `；代价/禁忌：${sys.costOrTaboo.trim()}` : ""
    lines.push(
      `力量体系【${sys.name.trim()}（${sys.direction === "descending" ? "降序" : "升序"}）】：${ladder}${costPart}`,
    )
  }

  for (const plane of bp.planes ?? []) {
    if (!plane.name?.trim() || !plane.ruleOverride?.trim()) continue
    const extras: string[] = []
    if (plane.entryCondition?.trim()) extras.push(`准入：${plane.entryCondition.trim()}`)
    if (plane.timeRatio?.trim()) extras.push(`时间流速：${plane.timeRatio.trim()}`)
    if (plane.riskNote?.trim()) extras.push(`风险：${plane.riskNote.trim()}`)
    const extraPart = extras.length > 0 ? `（${extras.join("；")}）` : ""
    lines.push(`位面/秘境【${plane.name.trim()}】：${plane.ruleOverride.trim()}${extraPart}`)
  }

  if (lines.length === 0) return ""
  return ["## 世界基调与宪法（硬约束优先）", ...lines.map((l) => `- ${l}`)].join("\n")
}

/** 提取蓝图中所有已登记的规范地名（合并结构化 locations 与 geography 层，去重保序）。 */
export function extractBlueprintKnownLocations(bp: WorldBlueprint | null | undefined): string[] {
  if (!bp) return []
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string | undefined) => {
    const clean = typeof raw === "string" ? raw.trim() : ""
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  for (const loc of Array.isArray(bp.locations) ? bp.locations : []) {
    push(loc?.name)
  }
  const geo = bp.layers?.geography
  if (Array.isArray(geo)) {
    for (const entry of geo) push(entry)
  }
  return out
}

function sanitizeLocations(
  rawLocations: readonly WorldLocationNode[] | undefined,
): { list: WorldLocationNode[] | undefined; changed: boolean } {
  if (rawLocations === undefined) return { list: undefined, changed: false }
  if (!Array.isArray(rawLocations)) return { list: undefined, changed: true }
  let changed = false
  const validNodes: WorldLocationNode[] = []
  for (const item of rawLocations) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) {
      changed = true
      continue
    }
    const trimmedName = typeof item.name === "string" ? item.name.trim() : ""
    if (!trimmedName) {
      changed = true
      continue
    }
    if (trimmedName !== item.name) changed = true
    validNodes.push(trimmedName === item.name ? item : { ...item, name: trimmedName })
  }
  const validIds = new Set(validNodes.map((n) => n.id))
  const byId = new Map(validNodes.map((n) => [n.id, n]))
  const brokenCycleIds = new Set<string>()
  const stateMap = new Map<string, 1 | 2>() // 1=visiting, 2=done
  for (const node of validNodes) {
    if (stateMap.has(node.id)) continue
    const path: string[] = []
    let cur: WorldLocationNode | undefined = node
    while (cur && cur.parentId && cur.parentId !== cur.id && validIds.has(cur.parentId)) {
      const st = stateMap.get(cur.id)
      if (st === 2) break
      if (st === 1) {
        brokenCycleIds.add(cur.id)
        break
      }
      stateMap.set(cur.id, 1)
      path.push(cur.id)
      cur = byId.get(cur.parentId)
    }
    for (const pid of path) stateMap.set(pid, 2)
  }
  const sanitized = validNodes.map((node) => {
    if (
      node.parentId &&
      (node.parentId === node.id || !validIds.has(node.parentId) || brokenCycleIds.has(node.id))
    ) {
      changed = true
      const { parentId: _drop, ...rest } = node
      return rest
    }
    return node
  })
  if (sanitized.length === 0) {
    return { list: undefined, changed: changed || rawLocations.length > 0 }
  }
  return { list: changed ? sanitized : (rawLocations as WorldLocationNode[]), changed }
}

function sanitizePlanes(
  rawPlanes: readonly WorldPlaneRule[] | undefined,
): { list: WorldPlaneRule[] | undefined; changed: boolean } {
  if (rawPlanes === undefined) return { list: undefined, changed: false }
  if (!Array.isArray(rawPlanes)) return { list: undefined, changed: true }
  let changed = false
  const sanitized: WorldPlaneRule[] = []
  for (const item of rawPlanes) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) {
      changed = true
      continue
    }
    const name = typeof item.name === "string" ? item.name.trim() : ""
    const ruleOverride = typeof item.ruleOverride === "string" ? item.ruleOverride.trim() : ""
    if (!name || !ruleOverride) {
      changed = true
      continue
    }
    if (name !== item.name || ruleOverride !== item.ruleOverride) {
      changed = true
      sanitized.push({ ...item, name, ruleOverride })
    } else {
      sanitized.push(item)
    }
  }
  if (sanitized.length === 0) {
    return { list: undefined, changed: changed || rawPlanes.length > 0 }
  }
  return { list: changed ? sanitized : (rawPlanes as WorldPlaneRule[]), changed }
}

/** 规范化部分或老版本 WorldBlueprint 快照，防御缺失 layers、非法数组或悬空/自指地点节点；合法快照零拷贝返回原引用。 */
export function normalizeWorldBlueprint(raw: WorldBlueprint): WorldBlueprint {
  let changed = false
  const version = typeof raw.version === "string" && raw.version.trim() ? raw.version : "1.0"
  if (version !== raw.version) changed = true
  const worldType = typeof raw.worldType === "string" ? raw.worldType : ""
  if (worldType !== raw.worldType) changed = true

  const safeLayers: Partial<Record<WorldLayer, string[]>> = {}
  const srcLayers = raw.layers && typeof raw.layers === "object" ? raw.layers : null
  if (!srcLayers) changed = true
  for (const layer of WORLD_LAYERS) {
    const entries = srcLayers?.[layer]
    if (entries === undefined) continue
    if (!Array.isArray(entries)) {
      changed = true
      continue
    }
    const cleaned = entries.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
    if (cleaned.length !== entries.length) changed = true
    if (cleaned.length > 0) safeLayers[layer] = cleaned
    else if (entries.length === 0) safeLayers[layer] = entries
  }

  const crossRefsValid = raw.crossRefs === undefined || Array.isArray(raw.crossRefs)
  if (!crossRefsValid) changed = true

  let nextPowerSystems = raw.powerSystems
  if (raw.powerSystems !== undefined) {
    if (!Array.isArray(raw.powerSystems)) {
      nextPowerSystems = undefined
      changed = true
    } else if (raw.powerSystems.some((s) => !Array.isArray(s.ranks))) {
      nextPowerSystems = raw.powerSystems.map((sys) => ({
        ...sys,
        ranks: Array.isArray(sys.ranks) ? sys.ranks : [],
      }))
      changed = true
    }
  }

  const locResult = sanitizeLocations(raw.locations)
  const planeResult = sanitizePlanes(raw.planes)
  if (locResult.changed || planeResult.changed) changed = true

  if (!changed) return raw

  return {
    version,
    worldType,
    layers: safeLayers,
    crossRefs: Array.isArray(raw.crossRefs) ? raw.crossRefs : [],
    ...(raw.realityPolicy && typeof raw.realityPolicy === "object" ? { realityPolicy: raw.realityPolicy } : {}),
    ...(Array.isArray(raw.axiomsStructured) && raw.axiomsStructured.length > 0
      ? { axiomsStructured: raw.axiomsStructured }
      : {}),
    ...(nextPowerSystems && nextPowerSystems.length > 0 ? { powerSystems: nextPowerSystems } : {}),
    ...(raw.entryMeta && typeof raw.entryMeta === "object" && !Array.isArray(raw.entryMeta)
      ? { entryMeta: raw.entryMeta }
      : {}),
    ...(locResult.list ? { locations: locResult.list } : {}),
    ...(planeResult.list ? { planes: planeResult.list } : {}),
  }
}

const TIER_SORT_WEIGHT: Record<WorldEntryTier, number> = {
  core: 0,
  common: 1,
  background: 2,
}

/**
 * 渲染世界观 prompt 片段（仅渲染非空层；空蓝图返回 ""）。
 * 层序固定为 WORLD_LAYERS 声明序，输出确定性；若存在 `entryMeta`，按 `core > common`
 * 优先排序并默认过滤 `background` 条目以保护章节上下文预算（无 `entryMeta` 时 100% 兼容旧输出）。
 */
export function worldBlueprintToPromptFragment(
  bp: WorldBlueprint,
  options?: { includeBackground?: boolean },
): string {
  const metaMap = bp.entryMeta
  const hasMeta = Boolean(metaMap && Object.keys(metaMap).length > 0)
  const includeBackground = options?.includeBackground ?? false
  const sections: string[] = []

  for (const layer of WORLD_LAYERS) {
    const rawEntries = bp.layers[layer] ?? []
    if (rawEntries.length === 0) continue
    if (!hasMeta) {
      sections.push(`### ${layer}\n${rawEntries.map((e) => `- ${e}`).join("\n")}`)
      continue
    }
    const enriched = rawEntries
      .map((entry, idx) => {
        const meta = metaMap?.[worldEntryMetaKey(layer, entry)]
        const tier: WorldEntryTier = meta?.tier ?? "common"
        return { entry, idx, tier, summary: meta?.summary?.trim() ?? "" }
      })
      .filter((item) => includeBackground || item.tier !== "background")
      .sort((a, b) => TIER_SORT_WEIGHT[a.tier] - TIER_SORT_WEIGHT[b.tier] || a.idx - b.idx)

    if (enriched.length === 0) continue
    const rendered = enriched.map((item) => {
      const prefix = item.tier === "core" ? "[核心] " : ""
      const suffix = item.summary ? ` — ${item.summary}` : ""
      return `- ${prefix}${item.entry}${suffix}`
    })
    sections.push(`### ${layer}\n${rendered.join("\n")}`)
  }

  const locations = Array.isArray(bp.locations) ? bp.locations.filter((l) => l?.name?.trim()) : []
  if (locations.length > 0) {
    const byId = new Map(locations.map((l) => [l.id, l]))
    const locLines = locations.map((loc) => {
      const parentName = loc.parentId ? byId.get(loc.parentId)?.name?.trim() : ""
      const pathLabel = parentName ? `${parentName} > ${loc.name.trim()}` : loc.name.trim()
      const details: string[] = []
      if (loc.faction?.trim()) details.push(`归属：${loc.faction.trim()}`)
      if (loc.travelNote?.trim()) details.push(`路程：${loc.travelNote.trim()}`)
      if (loc.climateOrFeature?.trim()) details.push(loc.climateOrFeature.trim())
      return details.length > 0 ? `- ${pathLabel}（${details.join("；")}）` : `- ${pathLabel}`
    })
    sections.push(`### locations\n${locLines.join("\n")}`)
  }

  if (sections.length === 0) return ""
  return [`# 世界观骨架（${bp.worldType}）`, ...sections].join("\n\n")
}

// ── 持久化（MIG-001：补产物管线）──────────────────────────────────
// world-blueprint 之前只有校验器无持久化——orchestrator 拿不到真实 blueprint
// 只能吃手动 checkbox。补上 .novel/world-blueprint.json 原子 store，让
// 写作流程/编辑器能把骨架落盘，collectPhaseGateInput 才能读真实完备度。
import { createAtomicJsonStore, isDefaultMissingFileError } from "../projection-store"

const worldBlueprintStore = createAtomicJsonStore<WorldBlueprint | null>(
  "world-blueprint.json",
  () => null,
)

/** 持久化世界观骨架（.novel/world-blueprint.json 原子写）。 */
export async function saveWorldBlueprint(projectPath: string, bp: WorldBlueprint): Promise<void> {
  await worldBlueprintStore.save(projectPath, bp)
}

import { readFile } from "@/commands/fs"
import { toErrorMessage } from "@/lib/utils"

export interface WorldBlueprintReadOnlyResult {
  loaded: boolean
  blueprint: WorldBlueprint | null
  loadError?: string
}

/**
 * 纯只读加载 `.novel/world-blueprint.json`（零写盘，供 `gate.check_mechanical` 等只读门控使用）。
 * 缺失/空文件返回 `{ loaded: false, blueprint: null }`；开启 `failOnCorrupt` 时区分损坏/读错。
 */
export async function loadWorldBlueprintReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string> = readFile,
  options: { failOnCorrupt?: boolean } = {},
): Promise<WorldBlueprintReadOnlyResult> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  if (!root) return { loaded: false, blueprint: null }
  const bpPath = `${root}/.novel/world-blueprint.json`
  let raw: string
  try {
    raw = await readFileText(bpPath)
  } catch (err) {
    if (options.failOnCorrupt && !isDefaultMissingFileError(err)) {
      return { loaded: false, blueprint: null, loadError: `读取世界观蓝图失败：${toErrorMessage(err)}` }
    }
    return { loaded: false, blueprint: null }
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return { loaded: false, blueprint: null }
  }
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (options.failOnCorrupt) {
        return { loaded: false, blueprint: null, loadError: "world-blueprint.json 根节点必须为 JSON 对象" }
      }
      return { loaded: false, blueprint: null }
    }
    const rec = parsed as Record<string, unknown>
    if (rec.axiomsStructured !== undefined && !Array.isArray(rec.axiomsStructured)) {
      if (options.failOnCorrupt) {
        return { loaded: false, blueprint: null, loadError: "world-blueprint.json 的 axiomsStructured 必须为数组" }
      }
      return { loaded: false, blueprint: null }
    }
    if (rec.powerSystems !== undefined && !Array.isArray(rec.powerSystems)) {
      if (options.failOnCorrupt) {
        return { loaded: false, blueprint: null, loadError: "world-blueprint.json 的 powerSystems 必须为数组" }
      }
      return { loaded: false, blueprint: null }
    }
    if (rec.locations !== undefined && !Array.isArray(rec.locations)) {
      if (options.failOnCorrupt) {
        return { loaded: false, blueprint: null, loadError: "world-blueprint.json 的 locations 必须为数组" }
      }
      return { loaded: false, blueprint: null }
    }
    if (rec.planes !== undefined && !Array.isArray(rec.planes)) {
      if (options.failOnCorrupt) {
        return { loaded: false, blueprint: null, loadError: "world-blueprint.json 的 planes 必须为数组" }
      }
      return { loaded: false, blueprint: null }
    }
    return { loaded: true, blueprint: parsed as WorldBlueprint }
  } catch (err) {
    if (options.failOnCorrupt) {
      return { loaded: false, blueprint: null, loadError: `世界观蓝图 JSON 损坏：${toErrorMessage(err)}` }
    }
    return { loaded: false, blueprint: null }
  }
}

/** 读取持久化世界观骨架；未写过返回 null，文件损坏或 I/O 异常按 fail-closed 向上抛出。 */
export async function loadWorldBlueprint(projectPath: string): Promise<WorldBlueprint | null> {
  return worldBlueprintStore.load(projectPath)
}

// ── 生成器（MIG-002：从实体推导骨架层，接线产物生产管线）──────────────
// world-blueprint 之前有 store + 校验但无生成器——骨架永远 incomplete，
// worldComplete 判不死。补确定性推导：按 entities/ 物理子目录聚类映射到
// WORLD_LAYERS，产出骨架草稿（治理数据非正文，Draft-first 语义）。
import { listEntityFiles } from "../canon/entity-subdir-resolver"
import { normalizePath } from "@/lib/path-utils"

/** entity 物理子目录 → 骨架层映射（保守推导：实体是骨架的原料）。 */
const SUBDIR_TO_LAYER: Record<string, WorldLayer> = {
  locations: "geography",
  organizations: "factions",
  items: "technology",
  events: "conflicts",
  characters: "cultures",
  rules: "axioms",
  axioms: "axioms",
  lore: "background",
  background: "background",
  world: "background",
  history: "history",
  magic: "magicSystem",
  politics: "politics",
  races: "races",
  religions: "religions",
  economy: "economy",
}

/** spec 辅助：暴露映射表供断言（避免内部实现漂移）。 */
export const SUBDIR_TO_LAYER_TEST_EXPORT = SUBDIR_TO_LAYER

const WORLD_LAYER_SET: ReadonlySet<string> = new Set(WORLD_LAYERS)

export interface WorldBlueprintSeed {
  idea?: { title?: string; genre?: string; coreConflict?: string }
  existing?: WorldBlueprint | null
  fillMissingRequired?: boolean
}

export interface WorldBlueprintPatch {
  worldType?: string
  version?: string
  /** 合并策略：merge（默认，去重追加各层）或 replace（覆盖传入的层，保留未传入的层）。 */
  mode?: "merge" | "replace"
  layers?: Partial<Record<WorldLayer, string[]>>
  crossRefs?: Array<{ from: WorldLayer; to: WorldLayer; term: string }>
  realityPolicy?: WorldRealityPolicy | null
  axiomsStructured?: WorldAxiomRule[]
  powerSystems?: WorldPowerSystemSpec[]
  entryMeta?: Record<string, WorldEntryMeta>
  locations?: WorldLocationNode[]
  planes?: WorldPlaneRule[]
  fillMissingRequired?: boolean
  idea?: { title?: string; genre?: string; coreConflict?: string }
}

function dedupeTrimmedEntries(entries: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of entries) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function dedupeCrossRefs(
  refs: readonly { from: WorldLayer; to: WorldLayer; term: string }[],
): Array<{ from: WorldLayer; to: WorldLayer; term: string }> {
  const seen = new Set<string>()
  const out: Array<{ from: WorldLayer; to: WorldLayer; term: string }> = []
  for (const ref of refs) {
    if (!WORLD_LAYER_SET.has(ref.from) || !WORLD_LAYER_SET.has(ref.to)) continue
    const term = ref.term.trim()
    if (!term) continue
    const key = `${ref.from}\0${ref.to}\0${term}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ from: ref.from, to: ref.to, term })
  }
  return out
}

function deterministicRequiredLayerSeed(
  layer: WorldLayer,
  worldType: string,
  idea?: { title?: string; genre?: string; coreConflict?: string },
): string {
  const title = idea?.title?.trim() || "未命名作品"
  const genre = idea?.genre?.trim() || worldType.trim() || "fantasy"
  const conflict = idea?.coreConflict?.trim() || "核心矛盾待进一步细化"
  switch (layer) {
    case "axioms":
      return `${genre}世界基本法则（待按《${title}》细化）`
    case "background":
      return `《${title}》（${genre}）时代背景与世界格局基线`
    case "geography":
      return `《${title}》核心舞台与地理格局（待细化）`
    case "cultures":
      return `《${title}》主要社会文化与人物群体（待细化）`
    case "conflicts":
      return `核心冲突：${conflict}`
    default:
      return `《${title}》${layer}基线设定`
  }
}

function cloneAxiomRule(item: WorldAxiomRule): WorldAxiomRule {
  return {
    ...item,
    ...(item.forbidTerms ? { forbidTerms: [...item.forbidTerms] } : {}),
    ...(item.exemptPhrases ? { exemptPhrases: [...item.exemptPhrases] } : {}),
  }
}

function clonePowerSystemSpec(item: WorldPowerSystemSpec): WorldPowerSystemSpec {
  return {
    ...item,
    ...(item.allowRegressionPhrases ? { allowRegressionPhrases: [...item.allowRegressionPhrases] } : {}),
    ranks: (item.ranks ?? []).map((r) => ({
      ...r,
      ...(r.aliases ? { aliases: [...r.aliases] } : {}),
      ...(r.forbidAbilityTerms ? { forbidAbilityTerms: [...r.forbidAbilityTerms] } : {}),
    })),
  }
}

function cloneLocationNode(item: WorldLocationNode): WorldLocationNode {
  return { ...item }
}

function clonePlaneRule(item: WorldPlaneRule): WorldPlaneRule {
  return { ...item }
}

function mergeByIdDeep<T extends { id: string }>(
  existing: readonly T[] | undefined,
  incoming: readonly T[] | undefined,
  mode: "merge" | "replace",
  cloneItem: (item: T) => T,
): T[] | undefined {
  if (incoming === undefined) return existing ? existing.map(cloneItem) : undefined
  if (mode === "replace") return incoming.map(cloneItem)
  const map = new Map<string, T>()
  for (const item of existing ?? []) map.set(item.id, cloneItem(item))
  for (const item of incoming) map.set(item.id, cloneItem(item))
  return [...map.values()]
}

function mergeEntryMetaMapDeep(
  existing: Record<string, WorldEntryMeta> | undefined,
  incoming: Record<string, WorldEntryMeta> | undefined,
  mode: "merge" | "replace",
): Record<string, WorldEntryMeta> | undefined {
  const cloneMap = (src: Record<string, WorldEntryMeta>): Record<string, WorldEntryMeta> => {
    const out: Record<string, WorldEntryMeta> = {}
    for (const [k, v] of Object.entries(src)) out[k] = { ...v }
    return out
  }
  if (incoming === undefined) return existing ? cloneMap(existing) : undefined
  if (mode === "replace") return cloneMap(incoming)
  return { ...(existing ? cloneMap(existing) : {}), ...cloneMap(incoming) }
}

/**
 * 确定性合并/覆盖世界观骨架补丁（纯函数，不修改入参）。
 *
 * - `mode: "merge"`（默认）：在已有层后去重追加新条目；
 * - `mode: "replace"`：对本次显式传入的层直接替换，未传入的层保持原样；
 * - `fillMissingRequired: true`：对仍为空的 5 个必填层补齐确定性种子条目，
 *   消除开书 Phase 2 (world) 的 axioms/background 数学死锁。
 */
export function mergeWorldBlueprintPatch(
  existing: WorldBlueprint | null,
  patch: WorldBlueprintPatch,
): WorldBlueprint {
  const mode = patch.mode ?? "merge"
  const worldType = patch.worldType?.trim() || existing?.worldType?.trim() || "fantasy"
  const version = patch.version?.trim() || existing?.version?.trim() || "1.0"

  const nextLayers: Partial<Record<WorldLayer, string[]>> = {}
  if (existing?.layers) {
    for (const layer of WORLD_LAYERS) {
      const prev = existing.layers[layer]
      if (Array.isArray(prev)) {
        nextLayers[layer] = dedupeTrimmedEntries(prev)
      }
    }
  }

  if (patch.layers) {
    for (const [rawLayer, rawEntries] of Object.entries(patch.layers)) {
      if (!WORLD_LAYER_SET.has(rawLayer) || !Array.isArray(rawEntries)) continue
      const layer = rawLayer as WorldLayer
      const incoming = dedupeTrimmedEntries(rawEntries)
      if (mode === "replace") {
        nextLayers[layer] = incoming
      } else {
        nextLayers[layer] = dedupeTrimmedEntries([...(nextLayers[layer] ?? []), ...incoming])
      }
    }
  }

  if (patch.fillMissingRequired) {
    for (const layer of REQUIRED_WORLD_LAYERS) {
      const current = nextLayers[layer] ?? []
      if (current.length === 0) {
        nextLayers[layer] = [deterministicRequiredLayerSeed(layer, worldType, patch.idea)]
      }
    }
  }

  const existingRefs = Array.isArray(existing?.crossRefs) ? existing.crossRefs : []
  const nextCrossRefs =
    patch.crossRefs !== undefined
      ? mode === "replace"
        ? dedupeCrossRefs(patch.crossRefs)
        : dedupeCrossRefs([...existingRefs, ...patch.crossRefs])
      : dedupeCrossRefs(existingRefs)

  const nextRealityPolicy =
    patch.realityPolicy === null
      ? undefined
      : patch.realityPolicy !== undefined
        ? { ...patch.realityPolicy }
        : existing?.realityPolicy
          ? { ...existing.realityPolicy }
          : undefined
  const nextAxiomsStructured = mergeByIdDeep(
    existing?.axiomsStructured,
    patch.axiomsStructured,
    mode,
    cloneAxiomRule,
  )
  const nextPowerSystems = mergeByIdDeep(
    existing?.powerSystems,
    patch.powerSystems,
    mode,
    clonePowerSystemSpec,
  )
  const nextEntryMeta = mergeEntryMetaMapDeep(existing?.entryMeta, patch.entryMeta, mode)
  const mergedLocations = mergeByIdDeep(existing?.locations, patch.locations, mode, cloneLocationNode)
  const nextLocations = sanitizeLocations(mergedLocations).list
  const nextPlanes = mergeByIdDeep(existing?.planes, patch.planes, mode, clonePlaneRule)

  return {
    version,
    worldType,
    layers: nextLayers,
    crossRefs: nextCrossRefs,
    ...(nextRealityPolicy ? { realityPolicy: nextRealityPolicy } : {}),
    ...(nextAxiomsStructured ? { axiomsStructured: nextAxiomsStructured } : {}),
    ...(nextPowerSystems ? { powerSystems: nextPowerSystems } : {}),
    ...(nextEntryMeta ? { entryMeta: nextEntryMeta } : {}),
    ...(nextLocations ? { locations: nextLocations } : {}),
    ...(nextPlanes ? { planes: nextPlanes } : {}),
  }
}

/**
 * 从项目实体推导世界骨架草稿：读 entities/ 各子目录实体名，映射到
 * WORLD_LAYERS 对应层。只做确定性聚合（不 LLM 生成语义），产物是骨架
 * 治理草稿供后续编辑/draft-first 完善。
 *
 * - 省略 `seed` 时 100% 保持既有行为（空项目返回必填层为空数组的 incomplete 骨架）；
 * - 提供 `seed.fillMissingRequired: true` 时按 `seed.idea` 确定性补齐缺失的 5 个必填层
 *   （含 `axioms` 与 `background`），确保 `validateWorldBlueprint` 返回 `complete`。
 */
export async function deriveWorldBlueprint(
  projectPath: string,
  worldType = "fantasy",
  seed?: WorldBlueprintSeed,
): Promise<WorldBlueprint> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const entities = await listEntityFiles(pp).catch(() => [])

  // 按子目录聚类实体名 → 映射到骨架层
  const byLayer = new Map<WorldLayer, string[]>()
  for (const e of entities) {
    // path 形如 wiki/entities/<subdir>/<name>.md 或 wiki/entities/<name>.md
    const m = e.path.match(/entities\/([a-z-]+)\//)
    const subdir = m?.[1]
    const layer = subdir ? SUBDIR_TO_LAYER[subdir] : undefined
    if (!layer) continue
    if (!byLayer.has(layer)) byLayer.set(layer, [])
    byLayer.get(layer)!.push(e.name)
  }

  const derivedLayers: Partial<Record<WorldLayer, string[]>> = {}
  for (const [layer, names] of byLayer) {
    derivedLayers[layer] = [...names].sort()
  }

  if (!seed) {
    const bp = createEmptyWorldBlueprint(worldType)
    for (const [layer, names] of Object.entries(derivedLayers)) {
      bp.layers[layer as WorldLayer] = names
    }
    // 保底必填层：entities 为空的必填层给空数组，保持向后兼容
    if (entities.length === 0) {
      for (const layer of REQUIRED_WORLD_LAYERS) {
        bp.layers[layer] = bp.layers[layer] ?? []
      }
    }
    return bp
  }

  const merged = mergeWorldBlueprintPatch(seed.existing ?? null, {
    worldType,
    mode: "merge",
    layers: derivedLayers,
    fillMissingRequired: seed.fillMissingRequired,
    idea: seed.idea,
  })
  if (!seed.fillMissingRequired && entities.length === 0 && !seed.existing) {
    for (const layer of REQUIRED_WORLD_LAYERS) {
      merged.layers[layer] = merged.layers[layer] ?? []
    }
  }
  return merged
}

/** 推导并持久化世界骨架（derive + save 一步到位）。 */
export async function deriveAndSaveWorldBlueprint(
  projectPath: string,
  worldType = "fantasy",
  seed?: WorldBlueprintSeed,
): Promise<WorldBlueprint> {
  let effectiveSeed = seed
  if (seed !== undefined && seed.existing === undefined) {
    const existing = await loadWorldBlueprint(projectPath)
    effectiveSeed = { ...seed, existing }
  }
  const bp = await deriveWorldBlueprint(projectPath, worldType, effectiveSeed)
  await saveWorldBlueprint(projectPath, bp)
  return bp
}
