// SPDX-License-Identifier: GPL-3.0-only
/**
 * Graph document rendering — node grouping, filtering, risk tracking,
 * mind-map generation, and human-readable document export.
 */
import type { GraphEdge, GraphNode } from "./wiki-graph"
import { todayStamp } from "./utils"

// ── Exported types ─────────────────────────────────────────────────

export interface MindMapNode {
  id: string
  label: string
  children: MindMapNode[]
  /** 原始图谱节点类型（raw type）：导图胶囊按类型着色；分组/根节点无此字段时用中性样式。 */
  nodeType?: string
}

export interface GraphNodeRelationSummary {
  title: string
  items: string[]
}

export interface GraphDocumentIsolationStats {
  total: number
  isolated: number
}

export interface GraphDocumentQuickRiskFilter {
  key: string
  label: string
  nodeType: string
  riskState: string
}

export interface GraphRiskSummaryItem extends GraphDocumentQuickRiskFilter {
  count: number
}

export interface GraphRiskSummaryItemColor {
  bg: string
  border: string
  text: string
  dotBg: string
}

export type GraphDocumentSortMode = "default" | "links-desc" | "links-asc" | "title"

// ── Label maps ─────────────────────────────────────────────────────

const TYPE_LABELS: Record<string, string> = {
  character: "人物", location: "地点", organization: "组织",
  item: "物品", event: "事件", chapter: "章节", outline: "大纲",
  foreshadowing: "伏笔", secret: "秘密", conflict: "冲突",
  "timeline-point": "时间点", "canon-rule": "正史规则",
  entity: "实体", concept: "概念", source: "素材",
  query: "问答记录", synthesis: "综合整理", overview: "总览",
  comparison: "对比", other: "其他",
}

const RELATION_LABELS: Record<string, string> = {
  APPEARS_IN: "出场于", HAPPENS_IN: "发生于", KNOWS: "知晓",
  OWNS: "持有", BELONGS_TO: "隶属于", OPPOSES: "对立",
  SUPPORTS: "支持", AFFECTS: "影响", CAUSED_BY: "源于",
  FORESHADOWS: "伏笔指向", REVEALS: "揭示",
}

const RISK_LABELS: Record<string, string> = {
  foreshadowing: "需追踪", secret: "需核对",
  "canon-rule": "不可违背", "timeline-point": "需校验", conflict: "需推进",
}

const RISK_STATE_LABELS: Record<string, string> = {
  foreshadowing: "未回收", secret: "未揭露",
  "canon-rule": "稳定", "timeline-point": "需校验", conflict: "待推进",
}

const RISK_STATE_OPTIONS: Record<string, string[]> = {
  foreshadowing: ["未回收", "推进中", "已回收"],
  secret: ["未揭露", "部分揭露", "已揭露"],
  "canon-rule": ["稳定", "疑似冲突"],
  "timeline-point": ["正常", "疑似矛盾"],
  conflict: ["待推进", "推进中", "已解决"],
}

const DOCUMENT_GROUPS = [
  { title: "剧情事件", types: ["event", "conflict", "foreshadowing", "secret", "timeline-point", "canon-rule", "chapter", "outline", "source"] },
  { title: "重要角色", types: ["character"] },
  { title: "地点与场景", types: ["location"] },
  { title: "组织与势力", types: ["organization"] },
  { title: "关键物品", types: ["item"] },
  { title: "其他节点", types: ["entity", "concept", "query", "synthesis", "overview", "comparison", "other"] },
]

// ── Label accessors ────────────────────────────────────────────────

export function getGraphNodeTypeLabel(type: string): string { return TYPE_LABELS[type] ?? type }
export function getGraphRelationLabel(relation: string | undefined): string { return relation ? RELATION_LABELS[relation] ?? relation : "关联" }
export function getGraphNodeRiskLabel(type: string): string | null { return RISK_LABELS[type] ?? null }
export function getGraphNodeRiskStateLabel(type: string): string | null { return RISK_STATE_LABELS[type] ?? null }
export function getGraphNodeRiskStateOptions(type: string): string[] { return RISK_STATE_OPTIONS[type] ?? [] }

export function getNextGraphNodeRiskStateLabel(type: string, current: string | null): string | null {
  const opts = getGraphNodeRiskStateOptions(type)
  if (opts.length === 0) return null
  if (!current) return opts[0]!
  const idx = opts.indexOf(current)
  return opts[(idx === -1 ? 0 : idx + 1) % opts.length]!
}

export function setGraphNodeRiskStateInContent(content: string, state: string): string {
  if (/^状态：.*$/m.test(content)) return content.replace(/^状态：.*$/m, `状态：${state}`)
  const titleMatch = content.match(/^# .*(?:\r?\n)+/)
  if (titleMatch) return content.replace(titleMatch[0], `${titleMatch[0]}状态：${state}\n\n`)
  return `状态：${state}\n\n${content}`
}

// ── Internal helpers ───────────────────────────────────────────────

function typeLabel(t: string): string { return getGraphNodeTypeLabel(t) }
function relationLabel(r: string | undefined): string { return getGraphRelationLabel(r) }
function wikiLink(label: string): string { return `[[${label}]]` }
function nodeLabel(nodes: GraphNode[], id: string): string { return nodes.find((n) => n.id === id)?.label ?? id }

export function getGraphNodeRelatedEdges(edges: GraphEdge[], nodeId: string): GraphEdge[] {
  return edges.filter((e) => e.source === nodeId || e.target === nodeId)
}

function relatedEdges(edges: GraphEdge[], nodeId: string): GraphEdge[] {
  return getGraphNodeRelatedEdges(edges, nodeId)
}

// ── Grouping / filtering ───────────────────────────────────────────

export function groupGraphDocumentNodes(nodes: GraphNode[]): Array<{ title: string; nodes: GraphNode[] }> {
  const used = new Set<string>()
  const groups: Array<{ title: string; nodes: GraphNode[] }> = []
  for (const group of DOCUMENT_GROUPS) {
    const matched = nodes.filter((n) => group.types.includes(n.type))
    if (matched.length === 0) continue
    groups.push({ title: group.title, nodes: matched })
    for (const n of matched) used.add(n.id)
  }
  const remaining = nodes.filter((n) => !used.has(n.id))
  if (remaining.length > 0) groups.push({ title: "其他节点", nodes: remaining })
  return groups
}

export function filterGraphDocumentNodes(nodes: GraphNode[], nodeType: string): GraphNode[] {
  return nodeType === "all" ? nodes : nodes.filter((n) => n.type === nodeType)
}

export function filterGraphDocumentNodesBySearch(nodes: GraphNode[], query: string): GraphNode[] {
  const kw = query.trim().toLowerCase()
  return kw ? nodes.filter((n) => `${n.label} ${n.path ?? ""}`.toLowerCase().includes(kw)) : nodes
}

export function filterGraphDocumentNodesByRiskState(nodes: GraphNode[], riskStateOverrides: Record<string, string>, selectedRiskState: string): GraphNode[] {
  if (selectedRiskState === "all") return nodes
  return nodes.filter((n) => (riskStateOverrides[n.id] ?? getGraphNodeRiskStateLabel(n.type)) === selectedRiskState)
}

export function filterGraphDocumentNodesByRelations(nodes: GraphNode[], edges: GraphEdge[], hideUnrelated: boolean): GraphNode[] {
  return hideUnrelated ? nodes.filter((n) => edges.some((e) => e.source === n.id || e.target === n.id)) : nodes
}

export function filterGraphDocumentNodesByIsolation(nodes: GraphNode[], edges: GraphEdge[], showOnlyIsolated: boolean): GraphNode[] {
  return showOnlyIsolated ? nodes.filter((n) => !edges.some((e) => e.source === n.id || e.target === n.id)) : nodes
}

export function getGraphDocumentIsolationStats(nodes: GraphNode[], edges: GraphEdge[]): GraphDocumentIsolationStats {
  return { total: nodes.length, isolated: filterGraphDocumentNodesByIsolation(nodes, edges, true).length }
}

// ── Dropdown options ───────────────────────────────────────────────

export function getGraphDocumentNodeTypeOptions(nodes: GraphNode[]): Array<{ value: string; label: string }> {
  const types = Array.from(new Set(nodes.map((n) => n.type)))
  return [{ value: "all", label: "全部类型" }, ...types.map((t) => ({ value: t, label: getGraphNodeTypeLabel(t) }))]
}

export function getGraphDocumentRiskStateOptions(nodes: GraphNode[], riskStateOverrides: Record<string, string>): Array<{ value: string; label: string }> {
  const states = Array.from(new Set(nodes.map((n) => riskStateOverrides[n.id] ?? getGraphNodeRiskStateLabel(n.type)).filter(Boolean) as string[]))
  return [{ value: "all", label: "全部状态" }, ...states.map((s) => ({ value: s, label: s }))]
}

export function getGraphDocumentSortOptions(): Array<{ value: GraphDocumentSortMode; label: string }> {
  return [
    { value: "default", label: "默认顺序" },
    { value: "links-desc", label: "关联最多" },
    { value: "links-asc", label: "关联最少" },
    { value: "title", label: "标题排序" },
  ]
}

// ── Risk tracking ──────────────────────────────────────────────────

export function getGraphDocumentQuickRiskFilters(): GraphDocumentQuickRiskFilter[] {
  return [
    { key: "secret-unrevealed", label: "未揭露秘密", nodeType: "secret", riskState: "未揭露" },
    { key: "foreshadowing-unresolved", label: "未回收伏笔", nodeType: "foreshadowing", riskState: "未回收" },
    { key: "canon-rule-conflict", label: "疑似冲突规则", nodeType: "canon-rule", riskState: "疑似冲突" },
    { key: "timeline-conflict", label: "疑似矛盾时间点", nodeType: "timeline-point", riskState: "疑似矛盾" },
    { key: "conflict-pending", label: "待推进冲突", nodeType: "conflict", riskState: "待推进" },
  ]
}

export function buildGraphRiskSummaryItems(nodes: GraphNode[], riskStateOverrides: Record<string, string>): GraphRiskSummaryItem[] {
  return getGraphDocumentQuickRiskFilters().map((filter) => ({
    ...filter,
    count: nodes.filter((n) => n.type === filter.nodeType && (riskStateOverrides[n.id] ?? getGraphNodeRiskStateLabel(n.type)) === filter.riskState).length,
  }))
}

export function buildGraphRiskSummaryItemsForGroup(nodes: GraphNode[], riskStateOverrides: Record<string, string>): GraphRiskSummaryItem[] {
  return buildGraphRiskSummaryItems(nodes, riskStateOverrides)
}

export function filterNonZeroRiskSummaryItems(items: GraphRiskSummaryItem[]): GraphRiskSummaryItem[] {
  return items.filter((item) => item.count > 0)
}

export function getGraphRiskSummaryItemColor(item: GraphRiskSummaryItem): GraphRiskSummaryItemColor {
  if (item.key === "canon-rule-conflict" || item.key === "timeline-conflict") {
    return { bg: "bg-destructive/10", border: "border-destructive/40", text: "text-destructive dark:text-destructive", dotBg: "bg-destructive" }
  }
  return { bg: "bg-warning/10", border: "border-warning/40", text: "text-warning-foreground dark:text-warning-foreground", dotBg: "bg-warning" }
}

export function getGraphNodeRiskStateLabelColor(state: string): GraphRiskSummaryItemColor {
  if (state === "疑似冲突" || state === "疑似矛盾") {
    return { bg: "bg-destructive/10", border: "border-destructive/40", text: "text-destructive dark:text-destructive", dotBg: "bg-destructive" }
  }
  if (state === "未回收" || state === "推进中" || state === "未揭露" || state === "部分揭露" || state === "待推进") {
    return { bg: "bg-warning/10", border: "border-warning/40", text: "text-warning-foreground dark:text-warning-foreground", dotBg: "bg-warning" }
  }
  return { bg: "bg-success/10", border: "border-success/40", text: "text-success-foreground dark:text-success-foreground", dotBg: "bg-success" }
}

export function getGraphRiskSummaryTotal(items: GraphRiskSummaryItem[]): number {
  return items.reduce((sum, item) => sum + item.count, 0)
}

export function buildGraphRiskReport(nodes: GraphNode[], riskStateOverrides: Record<string, string>): string {
  const riskTypes = new Set(["foreshadowing", "secret", "canon-rule", "timeline-point", "conflict"])
  const riskNodes = nodes.filter((n) => riskTypes.has(n.type))
  const lines: string[] = ["# 风险排查报告", "", `生成时间：${todayStamp()}`, "", `共 ${riskNodes.length} 个风险追踪节点。`, ""]

  for (const node of riskNodes) {
    const state = riskStateOverrides[node.id] ?? getGraphNodeRiskStateLabel(node.type)
    /* v8 ignore next -- defensive fallback label when node risk state is undefined */
    lines.push(`## ${node.label}`, "", `- 类型：${getGraphNodeTypeLabel(node.type)}`, "", `- 状态：${state ?? "未知"}`, "")
    const defaultState = getGraphNodeRiskStateLabel(node.type)
    if (riskStateOverrides[node.id] !== undefined && defaultState !== state) {
      lines.push(`- 变更：${defaultState} → ${state}`, "")
    }
    if (node.path) lines.push(`- 档案：${node.path}`, "")
    lines.push("")
  }
  return lines.join("\n")
}

// ── Sorting ────────────────────────────────────────────────────────

export function sortGraphDocumentNodes(nodes: GraphNode[], mode: GraphDocumentSortMode): GraphNode[] {
  if (mode === "default") return nodes
  const sorted = [...nodes]
  if (mode === "links-desc") { sorted.sort((a, b) => (b.linkCount - a.linkCount) || a.label.localeCompare(b.label, "zh-CN")); return sorted }
  if (mode === "links-asc") { sorted.sort((a, b) => (a.linkCount - b.linkCount) || a.label.localeCompare(b.label, "zh-CN")); return sorted }
  sorted.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"))
  return sorted
}

// ── Relation summary ───────────────────────────────────────────────

export function buildGraphNodeRelationSummary(node: GraphNode, nodes: GraphNode[], edges: GraphEdge[]): GraphNodeRelationSummary[] {
  const summary = new Map<string, string[]>()
  for (const edge of relatedEdges(edges, node.id)) {
    const otherId = edge.source === node.id ? edge.target : edge.source
    const label = relationLabel(edge.relation)
    summary.set(label, [...(summary.get(label) ?? []), nodeLabel(nodes, otherId)])
  }
  return Array.from(summary.entries()).map(([title, items]) => ({ title, items }))
}

// ── Document generation ────────────────────────────────────────────

function groupNodes(nodes: GraphNode[]): Array<{ title: string; nodes: GraphNode[] }> {
  return groupGraphDocumentNodes(nodes)
}

function pushNodeSection(lines: string[], node: GraphNode, nodes: GraphNode[], edges: GraphEdge[], heading: string): void {
  const nodeEdges = relatedEdges(edges, node.id)
  const eventEdges = nodeEdges.filter((e) => {
    const otherId = e.source === node.id ? e.target : e.source
    const other = nodes.find((n) => n.id === otherId)
    return other?.type === "event" || other?.type === "chapter" || other?.type === "outline"
  })

  lines.push(`### ${heading} ${wikiLink(node.label)}`, "")
  lines.push("#### 基础信息", "")
  lines.push(`- 节点类型：${typeLabel(node.type)}`)
  lines.push(`- 关联数量：${node.linkCount}`)
  lines.push(`- 来源路径：${node.path || "暂无"}`, "")
  lines.push("#### 关系网络", "")

  if (nodeEdges.length === 0) {
    lines.push("暂无已记录关系。", "")
  } else {
    lines.push("| 关联对象 | 关系 | 方向 | 权重 |")
    lines.push("| --- | --- | --- | --- |")
    for (const edge of nodeEdges.slice(0, 12)) {
      const isSrc = edge.source === node.id
      const otherId = isSrc ? edge.target : edge.source
      lines.push(`| ${wikiLink(nodeLabel(nodes, otherId))} | ${relationLabel(edge.relation)} | ${isSrc ? "指向对方" : "来自对方"} | ${edge.weight} |`)
    }
    lines.push("")
  }

  lines.push("#### 相关事件", "")
  if (eventEdges.length === 0) {
    lines.push("暂无直接关联事件。", "")
  } else {
    for (const edge of eventEdges.slice(0, 8)) {
      const otherId = edge.source === node.id ? edge.target : edge.source
      lines.push(`- ${wikiLink(nodeLabel(nodes, otherId))}：${relationLabel(edge.relation)}`)
    }
    lines.push("")
  }

  lines.push("#### 可补充设定", "")
  lines.push("- 经用户确认后，可在该节点对应的真实档案页中补充事件、关系、状态与设定。", "")
}

/** Generate a full markdown document from the graph data. */
export function buildGraphDocument(nodes: GraphNode[], edges: GraphEdge[]): string {
  const lines = ["# 小说图谱文档", "", "本文档由当前小说档案页自动生成，用于阅读图谱结构；需要长期生效的修改应写入具体节点档案页。", ""]

  const groups = groupNodes(nodes)
  groups.forEach((group, gi) => {
    lines.push(`## ${gi + 1}. ${group.title}`, "")
    group.nodes.forEach((node, ni) => pushNodeSection(lines, node, nodes, edges, `${gi + 1}.${ni + 1}`))
  })

  lines.push(`## ${groups.length + 1}. 全部关系`, "")
  if (edges.length === 0) {
    lines.push("暂无关系。")
  } else {
    lines.push("| 起点 | 关系 | 终点 | 权重 |")
    lines.push("| --- | --- | --- | --- |")
    for (const edge of edges) {
      lines.push(`| ${wikiLink(nodeLabel(nodes, edge.source))} | ${relationLabel(edge.relation)} | ${wikiLink(nodeLabel(nodes, edge.target))} | ${edge.weight} |`)
    }
  }
  return lines.join("\n")
}

/** Build a mind-map tree structure from the graph. */
export function buildGraphMindMap(nodes: GraphNode[], edges: GraphEdge[]): MindMapNode[] {
  const groups = new Map<string, GraphNode[]>()
  for (const node of nodes) {
    const label = typeLabel(node.type)
    groups.set(label, [...(groups.get(label) ?? []), node])
  }

  const root: MindMapNode = { id: "root", label: "小说图谱", children: [] }
  for (const [groupLabel, groupNodes] of groups) {
    root.children.push({
      id: `group:${groupLabel}`,
      label: groupLabel,
      children: groupNodes.map((node) => ({
        id: node.id,
        label: node.label,
        nodeType: node.type,
        children: relatedEdges(edges, node.id).slice(0, 8).map((edge) => {
          const otherId = edge.source === node.id ? edge.target : edge.source
          const other = nodes.find((n) => n.id === otherId)
          return { id: `${node.id}:${otherId}`, label: other?.label ?? otherId, nodeType: other?.type, children: [] }
        }),
      })),
    })
  }
  return [root]
}
