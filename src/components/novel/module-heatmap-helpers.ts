import type { CSSProperties } from "react"
import type { ModuleAtlas, ModuleAtlasEntry, ModuleHeat, ModuleHit } from "@/lib/novel/tools"
import { pad } from "@/lib/utils"

/** 主链泳道（按写作流程顺序）。 */
export const MAIN_LANES = [
  "bootstrap",
  "director",
  "incubate",
  "world",
  "outline",
  "plan",
  "draft",
  "gate",
  "accept",
  "memory",
  "review",
  "deliver",
] as const

/** 辅助泳道（默认折叠）。 */
export const SUPPORT_LANES = [
  "agent",
  "knowledge",
  "simulation",
  "analysis",
  "ui",
  "state",
  "support",
  "other",
] as const

/** 返工回路：门控/审阅未过时回到上一段重做。 */
export const REWORK_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["gate", "draft"],
  ["review", "gate"],
]

export const HEAT_ACTIVE_WINDOW_MS = 60_000
export const MAIN_NODE_LIMIT = 12
export const EXPANDED_NODE_LIMIT = 60

/** 模块泳道到管线动态节点 ID 的映射（用于跨视图联动聚焦）。 */
export const STAGE_TO_PIPELINE_STAGE: Readonly<Record<string, string>> = {
  bootstrap: "goal",
  director: "outline",
  incubate: "outline",
  world: "outline",
  outline: "outline",
  plan: "chapter-plan",
  draft: "draft",
  gate: "self-gate",
  accept: "ingest",
  memory: "reflow",
  review: "review-gate",
  deliver: "deliver",
  agent: "draft",
  knowledge: "knowledge-base",
  simulation: "review-gate",
  analysis: "review-gate",
  ui: "deliver",
  state: "reflow",
  support: "goal",
  other: "goal",
}

export type HeatmapStatusFilter = "all" | "active" | "error" | "cold"

/** 将外部传入的阶段 ID 规范为模块接线泳道 ID（兼容管线节点 ID 映射）。 */
export function resolveAtlasFocusStage(stage: string | null | undefined): string | null {
  if (!stage) return null
  if ((MAIN_LANES as readonly string[]).includes(stage)) return stage
  if ((SUPPORT_LANES as readonly string[]).includes(stage)) return stage
  for (const [atlasStage, pipelineStage] of Object.entries(STAGE_TO_PIPELINE_STAGE)) {
    if (pipelineStage === stage) return atlasStage
  }
  return null
}

export interface NowStepInfo {
  mainIdx: number
  total: number
  label: string
  calls: number
  prevLabel: string
}

export function formatClock(ms: number): string {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * 使用 oklch 空间 color-mix 渲染热度底色，兼容 `--accent` 的任意主题色值定义。
 */
export function heatBackgroundStyle(level: number, hasHeat: boolean): CSSProperties | undefined {
  if (!hasHeat) return undefined
  const clamped = Math.max(0, Math.min(1, level))
  const pct = Math.round((0.12 + clamped * 0.44) * 100)
  return {
    backgroundColor: `color-mix(in oklch, var(--accent) ${pct}%, transparent)`,
  }
}

export function formatLatencySummary(
  heat: ModuleHeat | undefined,
): { avgMs: number; totalMs: number } | null {
  if (!heat || heat.count <= 0 || heat.totalMs <= 0) return null
  return {
    avgMs: Math.round(heat.totalMs / heat.count),
    totalMs: Math.round(heat.totalMs),
  }
}

function matchesStatusFilter(
  heat: ModuleHeat | undefined,
  status: HeatmapStatusFilter,
  activeCutoff: number,
): boolean {
  if (status === "all") return true
  if (status === "active") return (heat?.lastAt ?? 0) >= activeCutoff
  if (status === "error") return (heat?.errors ?? 0) > 0
  return (heat?.count ?? 0) === 0
}

export function groupAtlasByLane(atlas: ModuleAtlas): Map<string, ModuleAtlasEntry[]> {
  const grouped = new Map<string, ModuleAtlasEntry[]>()
  for (const entry of atlas.modules) {
    const stageId = atlas.stages[entry.s]?.id ?? "other"
    const list = grouped.get(stageId) ?? []
    list.push(entry)
    grouped.set(stageId, list)
  }
  return grouped
}

/** 为每个模块构建「被谁引用」反向路径列表。 */
export function buildReverseEdges(atlas: ModuleAtlas): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const entry of atlas.modules) {
    for (const targetIdx of entry.i) {
      const target = atlas.modules[targetIdx]
      if (!target) continue
      const callers = map.get(target.p) ?? []
      callers.push(entry.p)
      map.set(target.p, callers)
    }
  }
  return map
}

export function computeActiveLanes(
  hits: readonly ModuleHit[],
  index: Map<string, ModuleAtlasEntry>,
  stages: ModuleAtlas["stages"],
  cutoff: number,
): Set<string> {
  const lanes = new Set<string>()
  for (const hit of hits) {
    if (hit.at < cutoff) continue
    const entry = index.get(hit.path)
    if (!entry) continue
    const id = stages[entry.s]?.id
    if (id) lanes.add(id)
  }
  return lanes
}

export type StageLabelTranslateFn = (key: string, options?: { defaultValue?: string }) => string

/** 解析模块热图泳道/阶段的本地化名称（缺键或 mock 场景安全回退到 fallback）。 */
export function resolveHeatmapStageLabel(
  stageId: string,
  fallback: string,
  t: StageLabelTranslateFn,
): string {
  const key = `heatmap.stages.${stageId}`
  const translated = t(key, { defaultValue: fallback })
  return !translated || translated === key ? fallback : translated
}

/** 计算当前最近一次模块调用对应的步骤信息（用于热图顶栏实时提示）。 */
export function computeNowStepInfo(
  hits: readonly ModuleHit[],
  index: Map<string, ModuleAtlasEntry>,
  stages: ModuleAtlas["stages"],
  originLabel: string,
  resolveStageLabel?: (stageId: string, fallback: string) => string,
): NowStepInfo | null {
  const stageOf = (path: string): string | null => {
    const entry = index.get(path)
    return entry ? (stages[entry.s]?.id ?? null) : null
  }
  let cur: string | null = null
  let prev: string | null = null
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    const s = stageOf(hits[i].path)
    if (!s) continue
    if (!cur) {
      cur = s
      continue
    }
    if (s !== cur) {
      prev = s
      break
    }
  }
  if (!cur) return null
  let calls = 0
  for (const hit of hits) {
    if (stageOf(hit.path) === cur) calls += 1
  }
  const mainIdx = (MAIN_LANES as readonly string[]).indexOf(cur)
  const rawLabel = stages.find((s) => s.id === cur)?.label ?? cur
  const label = resolveStageLabel ? resolveStageLabel(cur, rawLabel) : rawLabel
  const rawPrevLabel = prev ? (stages.find((s) => s.id === prev)?.label ?? prev) : originLabel
  const prevLabel = prev && resolveStageLabel ? resolveStageLabel(prev, rawPrevLabel) : rawPrevLabel
  return { mainIdx, total: MAIN_LANES.length, label, calls, prevLabel }
}

export function filterAndSortLaneModules(
  entries: readonly ModuleAtlasEntry[],
  heat: Map<string, ModuleHeat>,
  queryFilter: string,
  statusFilter: HeatmapStatusFilter,
  activeCutoff: number,
): ModuleAtlasEntry[] {
  const normalizedQuery = queryFilter.trim().toLowerCase()
  return entries
    .filter((entry) => {
      if (normalizedQuery && !entry.p.toLowerCase().includes(normalizedQuery)) return false
      return matchesStatusFilter(heat.get(entry.p), statusFilter, activeCutoff)
    })
    .sort((a, b) => {
      const ah = heat.get(a.p)?.count ?? 0
      const bh = heat.get(b.p)?.count ?? 0
      if (ah !== bh) return bh - ah
      return b.l - a.l
    })
}
