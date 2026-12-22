import { GRAPH_MODE_PRESETS, type GraphMode } from "./graph-mode"
import type { GraphVisualTier } from "./graph-layout"
import type { GraphNode } from "./wiki-graph"

export const COMMUNITY_COLORS = [
  "#60a5fa",  // blue-400
  "#4ade80",  // green-400
  "#fb923c",  // orange-400
  "#c084fc",  // purple-400
  "#f87171",  // red-400
  "#2dd4bf",  // teal-400
  "#facc15",  // yellow-400
  "#f472b6",  // pink-400
  "#a78bfa",  // violet-400
  "#38bdf8",  // sky-400
  "#34d399",  // emerald-400
  "#fbbf24",  // amber-400
]

export const NODE_TYPE_COLORS: Record<string, string> = {
  entity: "#60a5fa",    // blue-400
  concept: "#c084fc",   // purple-400
  source: "#fb923c",    // orange-400
  query: "#4ade80",     // green-400
  synthesis: "#f87171", // red-400
  overview: "#facc15",  // yellow-400
  comparison: "#2dd4bf", // teal-400
  other: "#94a3b8",     // slate-400
  character: "#f472b6",  // pink-400
  location: "#34d399",   // emerald-400
  organization: "#a78bfa", // violet-400
  item: "#fbbf24",       // amber-400
  event: "#38bdf8",      // sky-400
  chapter: "#818cf8",    // indigo-400
  outline: "#2dd4bf",    // teal-400
  foreshadowing: "#fb923c", // orange-400
  secret: "#e879f9",     // fuchsia-400
  conflict: "#f87171",   // red-400
  "timeline-point": "#67e8f9", // cyan-300
  "canon-rule": "#a3e635", // lime-400
}

export type GraphLabelDisplayMode = "all" | "auto" | "focused"
export type GraphEdgeStyle = "curve" | "arrow" | "line"

/** 全图模式下渲染边标签的边数上限：超过则关闭边标签降噪（LOD）；焦点邻域模式不受限 */
export const EDGE_LABEL_FULL_GRAPH_THRESHOLD = 150

export function shouldRenderEdgeLabels(edgeCount: number, focusActive: boolean): boolean {
  if (focusActive) return true
  return edgeCount <= EDGE_LABEL_FULL_GRAPH_THRESHOLD
}

export function nodeColor(type: string): string {
  return NODE_TYPE_COLORS[type] ?? NODE_TYPE_COLORS.other
}

export function safeNodeLabel(node: GraphNode): string {
  const trimmed = node.label.trim()
  if (trimmed) return trimmed
  const fallback = node.id.split(":").slice(1).join(":").trim()
  return fallback || node.id
}

export function hexToRgba(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `rgba(${r},${g},${b},${alpha})`
}

export function mixColor(color1: string, color2: string, ratio: number): string {
  const hex = (c: string) => parseInt(c, 16)
  const r1 = hex(color1.slice(1, 3)), g1 = hex(color1.slice(3, 5)), b1 = hex(color1.slice(5, 7))
  const r2 = hex(color2.slice(1, 3)), g2 = hex(color2.slice(3, 5)), b2 = hex(color2.slice(5, 7))
  const r = Math.round(r1 + (r2 - r1) * ratio)
  const g = Math.round(g1 + (g2 - g1) * ratio)
  const b = Math.round(b1 + (b2 - b1) * ratio)
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`
}

/** 将偏亮的主题色/社区色在浅色（宣纸/护眼/日间）主题下深色化，保障胶囊与文字 >= 4.5:1 对比度。 */
export function getReadableAccentColor(hex: string, isDarkTheme: boolean): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return hex
  return isDarkTheme ? hex : mixColor(hex, "#0f172a", 0.45)
}

export function nodeSize(linkCount: number, maxLinks: number, visualSettings: GraphVisualTier): number {
  if (maxLinks === 0) return visualSettings.baseNodeSize
  const ratio = linkCount / maxLinks
  return visualSettings.baseNodeSize + Math.sqrt(ratio) * (visualSettings.maxNodeSize - visualSettings.baseNodeSize)
}

export function edgeTypeForStyle(edgeStyle: GraphEdgeStyle): string {
  if (edgeStyle === "curve") return "curve"
  if (edgeStyle === "arrow") return "arrow"
  return "clamped"
}

export function initialGraphPosition(node: GraphNode, index: number, total: number): { x: number; y: number } {
  const community = Number.isFinite(node.community) ? node.community : 0
  const communityAngle = community * 2.399963229728653
  const communityRadius = 25 + community * 6
  const centerX = Math.cos(communityAngle) * communityRadius
  const centerY = Math.sin(communityAngle) * communityRadius
  const nodeAngle = ((index / Math.max(total, 1)) * Math.PI * 2) + communityAngle
  const nodeRadius = 8 + (index % 11) * 2.5
  return {
    x: centerX + Math.cos(nodeAngle) * nodeRadius,
    y: centerY + Math.sin(nodeAngle) * nodeRadius,
  }
}

export function shouldShowNodeLabel(node: GraphNode, maxLinks: number, mode: GraphMode, labelDisplayMode: GraphLabelDisplayMode): boolean {
  if (labelDisplayMode === "all") return true
  if (labelDisplayMode === "focused") {
    return node.linkCount >= Math.max(2, Math.ceil(maxLinks * 0.35))
  }
  const preset = GRAPH_MODE_PRESETS[mode]
  /* v8 ignore next -- defensive branch for future GraphMode preset with labelVisibility='all' */
  if (preset.labelVisibility === "all") return true
  if (preset.labelVisibility === "minimal") {
    return node.linkCount >= Math.max(2, Math.ceil(maxLinks * 0.35))
  }
  return node.linkCount >= Math.max(1, Math.ceil(maxLinks * 0.2))
}

/** sigma 文本/高亮色（主题感知）。浅色值 = 历史字面量（零行为变化）；深色值 = slate 浅盘。 */
export interface SigmaThemeColors {
  /** 节点标签 */
  label: string
  /** 边标签 */
  edgeLabel: string
  /** 高亮边 */
  edgeHighlight: string
  /** dimmed 混色目标（向背景收敛：浅色混白系、深色混黑系） */
  dimMix: string
}

export function getSigmaThemeColors(isDark: boolean): SigmaThemeColors {
  return isDark
    ? { label: "#e2e8f0", edgeLabel: "#cbd5e1", edgeHighlight: "#f1f5f8", dimMix: "#0f172a" }
    : { label: "#1e293b", edgeLabel: "#334155", edgeHighlight: "#1e293b", dimMix: "#e2e8f0" }
}
