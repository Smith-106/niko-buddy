// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * CharacterRelationCanvas — 基于 @xyflow/react 的交互式人物关系网络画布。
 *
 * 只读消费既有 `SettingProjection`（cast + edges）、结构化关系条目与 `CharacterWorkstationItem`（零新真源）：
 * - 按关系语义自动分类着色（盟友与师承 / 敌对与冲突 / 情感与羁绊 / 其他关联）；
 * - 采用以当前选中角色为圆心的双环确定性径向排布；
 * - 点击任意人物节点可双向联动选中编辑工位。
 */

import { memo, useEffect, useMemo, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
  type ReactFlowInstance,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { Users } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"
import type { CastRow, RelationshipEdge } from "@/lib/novel/control-plane"
import { useVisualThemePalette, type VisualThemePalette } from "@/lib/visual-theme-palette"
import { assignParallelEdgeLanes } from "./canvas-layout-utils"
import { useCanvasPagehideFlush, type CanvasViewportSnapshot } from "./use-canvas-pagehide-flush"

export type RelationTone = "ally" | "rival" | "bond" | "neutral"

export interface CharacterGraphInputNode {
  readonly id: string
  readonly name: string
  readonly category?: string
  readonly location?: string | null
  readonly isAlive?: boolean | null
  readonly relationCount?: number
}

export interface CharacterGraphInputEdge {
  readonly from: string
  readonly to: string
  readonly label: string
}

export interface CharacterFlowNodeData extends Record<string, unknown> {
  readonly characterId: string
  readonly name: string
  readonly location: string | null
  readonly isAlive: boolean | null
  readonly degree: number
  readonly isFocused: boolean
}

export type CharacterFlowNode = Node<CharacterFlowNodeData, "characterCard">

const RIVAL_RE = /敌|仇|宿敌|对手|追杀|背叛|死敌|反目|rival|enemy|hostile|foe/i
const ALLY_RE = /盟|友|师|徒|同伴|搭档|同门|效忠|下属|上司|护卫|ally|mentor|friend|partner/i
const BOND_RE = /爱|恋|妻|夫|父|母|兄|弟|姐|妹|亲|血脉|羁绊|挚爱|暗恋|青梅|family|love|bond|kin/i

/** 纯函数：根据自由文本或结构化关系类别判定语义色调。 */
export function classifyRelationTone(label: string): RelationTone {
  if (RIVAL_RE.test(label)) return "rival"
  if (BOND_RE.test(label)) return "bond"
  if (ALLY_RE.test(label)) return "ally"
  return "neutral"
}

function toneStrokeColor(tone: RelationTone, palette: VisualThemePalette): string {
  switch (tone) {
    case "rival":
      return palette.destructive
    case "ally":
      return palette.success
    case "bond":
      return palette.warning
    default:
      return palette.primary
  }
}

function pickRingAngles(count: number, startAngle: number, isOuter: boolean): number[] {
  if (count <= 0) return []
  if (count === 1) return [isOuter ? Math.PI / 2 : 0]
  if (count === 2) {
    return isOuter ? [Math.PI / 6, (5 * Math.PI) / 6] : [(-5 * Math.PI) / 6, -Math.PI / 6]
  }
  if (count === 4 && !isOuter) {
    return [-Math.PI / 4, Math.PI / 4, (3 * Math.PI) / 4, (-3 * Math.PI) / 4]
  }
  return Array.from({ length: count }, (_, idx) => (2 * Math.PI * idx) / count + startAngle)
}

function pickFacingHandles(
  source: { x: number; y: number } | undefined,
  target: { x: number; y: number } | undefined,
): { sourceHandle: string; targetHandle: string } {
  if (!source || !target) return { sourceHandle: "sr", targetHandle: "tl" }
  const dx = target.x - source.x
  const dy = target.y - source.y
  if (Math.abs(dx) >= Math.abs(dy) * 1.15) {
    return dx >= 0 ? { sourceHandle: "sr", targetHandle: "tl" } : { sourceHandle: "sl", targetHandle: "tr" }
  }
  return dy >= 0 ? { sourceHandle: "sb", targetHandle: "tt" } : { sourceHandle: "st", targetHandle: "tb" }
}

export const DEFAULT_MAX_RELATION_NODES = 48

function selectFocusedSubgraphNodes(
  allNodes: readonly CharacterGraphInputNode[],
  centerItem: CharacterGraphInputNode,
  edges: ReadonlyArray<{ from: string; to: string }>,
  degree: ReadonlyMap<string, number>,
  maxNodes: number,
): CharacterGraphInputNode[] {
  if (maxNodes <= 0 || allNodes.length <= maxNodes) return [...allNodes]
  const byName = new Map(allNodes.map((n) => [n.name, n]))
  const adjacency = new Map<string, Set<string>>()
  for (const e of edges) {
    if (!adjacency.has(e.from)) adjacency.set(e.from, new Set())
    if (!adjacency.has(e.to)) adjacency.set(e.to, new Set())
    adjacency.get(e.from)!.add(e.to)
    adjacency.get(e.to)!.add(e.from)
  }
  const sortByDegreeDesc = (names: Iterable<string>) =>
    [...names].sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || a.localeCompare(b))

  const picked: CharacterGraphInputNode[] = [centerItem]
  const pickedNames = new Set<string>([centerItem.name])
  const addFrom = (candidates: readonly string[]) => {
    for (const name of candidates) {
      if (picked.length >= maxNodes) break
      if (pickedNames.has(name)) continue
      const node = byName.get(name)
      if (!node) continue
      pickedNames.add(name)
      picked.push(node)
    }
  }

  // 1 跳邻居优先，其次 2 跳邻居，剩余额度按全局度数 Top-K 补足
  const hop1 = sortByDegreeDesc(adjacency.get(centerItem.name) ?? [])
  addFrom(hop1)
  if (picked.length < maxNodes) {
    const hop2Set = new Set<string>()
    for (const h1 of hop1) {
      for (const h2 of adjacency.get(h1) ?? []) {
        if (!pickedNames.has(h2)) hop2Set.add(h2)
      }
    }
    addFrom(sortByDegreeDesc(hop2Set))
  }
  if (picked.length < maxNodes) {
    addFrom(sortByDegreeDesc(allNodes.map((n) => n.name)))
  }
  return picked
}

interface DedupCharacterEdge {
  from: string
  to: string
  label: string
  tone: RelationTone
  bidirectional: boolean
}

function collectGraphNodesAndEdges(
  characters: readonly CharacterGraphInputNode[],
  rawEdges: readonly CharacterGraphInputEdge[],
  toneFilter: RelationTone | "all",
  defaultEdgeLabel: string,
): {
  allNodes: CharacterGraphInputNode[]
  dedupEdges: DedupCharacterEdge[]
  degree: Map<string, number>
} {
  const nodeMap = new Map<string, CharacterGraphInputNode>()
  for (const ch of characters) {
    const key = ch.name.trim()
    if (!key) continue
    nodeMap.set(key, { ...ch, id: ch.id || key, name: key })
  }
  const dedupEdges: DedupCharacterEdge[] = []
  const seenDirected = new Set<string>()
  const pairIndex = new Map<string, number>()
  for (const edge of rawEdges) {
    const from = edge.from.trim()
    const to = edge.to.trim()
    const label = edge.label.trim()
    if (!from || !to || from === to) continue
    const tone = classifyRelationTone(label)
    if (toneFilter !== "all" && tone !== toneFilter) continue
    const sig = `${from}::${to}::${label}`
    if (seenDirected.has(sig)) continue
    seenDirected.add(sig)
    if (!nodeMap.has(from)) nodeMap.set(from, { id: from, name: from })
    if (!nodeMap.has(to)) nodeMap.set(to, { id: to, name: to })
    const pairKey = [from, to].sort().join("::") + `::${tone}`
    const existingIdx = pairIndex.get(pairKey)
    if (existingIdx !== undefined && dedupEdges[existingIdx].from !== from) {
      dedupEdges[existingIdx].bidirectional = true
      continue
    }
    pairIndex.set(pairKey, dedupEdges.length)
    dedupEdges.push({ from, to, label: label || defaultEdgeLabel, tone, bidirectional: false })
  }
  const degree = new Map<string, number>()
  for (const edge of dedupEdges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1)
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1)
  }
  return { allNodes: Array.from(nodeMap.values()), dedupEdges, degree }
}

/** 纯函数：合并角色表、投影边与结构化关系，生成防共线的紧凑/双环径向布局节点与分类边。 */
export function buildCharacterRelationGraph(params: {
  readonly characters: readonly CharacterGraphInputNode[]
  readonly edges: readonly CharacterGraphInputEdge[]
  readonly activeCharacterId?: string | null
  readonly toneFilter?: RelationTone | "all"
  readonly defaultEdgeLabel?: string
  readonly maxNodes?: number
  readonly layoutScale?: number
}): { nodes: CharacterFlowNode[]; edges: Array<Edge & { data: { tone: RelationTone } }> } {
  const {
    characters,
    edges: rawEdges,
    activeCharacterId,
    toneFilter = "all",
    defaultEdgeLabel = "-",
    maxNodes = DEFAULT_MAX_RELATION_NODES,
    layoutScale,
  } = params
  const scale = typeof layoutScale === "number" && Number.isFinite(layoutScale) && layoutScale > 1 ? layoutScale : 1
  const { allNodes, dedupEdges, degree } = collectGraphNodesAndEdges(characters, rawEdges, toneFilter, defaultEdgeLabel)
  if (allNodes.length === 0) return { nodes: [], edges: [] }

  const centerItem =
    allNodes.find((item) => item.id === activeCharacterId || item.name === activeCharacterId) ??
    [...allNodes].sort((a, b) => (degree.get(b.name) ?? 0) - (degree.get(a.name) ?? 0))[0]

  // #126.6b: 聚焦 N-hop + Top-K 节点上限裁剪，避免 300 角色渲染 2400 个 Handle 冻结 DOM
  const visibleNodes = selectFocusedSubgraphNodes(allNodes, centerItem, dedupEdges, degree, maxNodes)
  const visibleNameSet = new Set(visibleNodes.map((n) => n.name))
  const visibleEdges = dedupEdges.filter((e) => visibleNameSet.has(e.from) && visibleNameSet.has(e.to))

  const neighbors = new Set<string>()
  for (const edge of visibleEdges) {
    if (edge.from === centerItem.name) neighbors.add(edge.to)
    if (edge.to === centerItem.name) neighbors.add(edge.from)
  }

  const innerRing = visibleNodes.filter((n) => n.name !== centerItem.name && neighbors.has(n.name))
  const outerRing = visibleNodes.filter((n) => n.name !== centerItem.name && !neighbors.has(n.name))

  const cx = Math.round(360 * scale)
  const cy = Math.round(200 * scale)
  const halfCardX = Math.round(76 * scale)
  const halfCardY = Math.round(30 * scale)
  const positioned: CharacterFlowNode[] = [
    {
      id: centerItem.name,
      type: "characterCard",
      position: { x: cx - halfCardX, y: cy - halfCardY },
      data: {
        characterId: centerItem.id,
        name: centerItem.name,
        location: centerItem.location ?? null,
        isAlive: centerItem.isAlive ?? null,
        degree: degree.get(centerItem.name) ?? 0,
        isFocused: true,
      },
    },
  ]

  const placeRing = (
    ring: readonly CharacterGraphInputNode[],
    rx: number,
    ry: number,
    startAngle: number,
    isOuter: boolean,
  ) => {
    const angles = pickRingAngles(ring.length, startAngle, isOuter)
    const scaledRx = Math.round(rx * scale)
    const scaledRy = Math.round(ry * scale)
    ring.forEach((item, idx) => {
      const angle = angles[idx] ?? startAngle
      positioned.push({
        id: item.name,
        type: "characterCard",
        position: {
          x: Math.round(cx + scaledRx * Math.cos(angle) - halfCardX),
          y: Math.round(cy + scaledRy * Math.sin(angle) - halfCardY),
        },
        data: {
          characterId: item.id,
          name: item.name,
          location: item.location ?? null,
          isAlive: item.isAlive ?? null,
          degree: degree.get(item.name) ?? 0,
          isFocused: false,
        },
      })
    })
  }

  if (visibleNodes.length <= 6) {
    const singleRing = [...innerRing, ...outerRing]
    const rx = singleRing.length <= 3 ? 235 : 265
    const ry = singleRing.length <= 3 ? 148 : 165
    const startAngle = singleRing.length === 5 ? -Math.PI / 2 : -Math.PI / 6
    placeRing(singleRing, rx, ry, startAngle, false)
  } else {
    placeRing(innerRing, 260, 175, -Math.PI / 6, false)
    const outerStart = -Math.PI / 6 + Math.PI / Math.max(innerRing.length, 3)
    placeRing(
      outerRing,
      innerRing.length > 0 ? 410 : 265,
      innerRing.length > 0 ? 255 : 175,
      outerStart,
      innerRing.length > 0,
    )
  }

  const posById = new Map(positioned.map((node) => [node.id, node.position]))
  const compactEdgeLabel = (raw: string) => (raw.length > 10 ? `${raw.slice(0, 9)}…` : raw)
  const flowEdges: Array<Edge & { data: { tone: RelationTone } }> = visibleEdges.map((edge, idx) => {
    const { sourceHandle, targetHandle } = pickFacingHandles(posById.get(edge.from), posById.get(edge.to))
    return {
      id: `char-edge-${edge.from}-${edge.to}-${idx}`,
      source: edge.from,
      target: edge.to,
      sourceHandle,
      targetHandle,
      label: compactEdgeLabel(edge.label),
      type: "default",
      markerEnd: { type: MarkerType.ArrowClosed, width: 13, height: 13 },
      markerStart: edge.bidirectional ? { type: MarkerType.ArrowClosed, width: 13, height: 13 } : undefined,
      data: { tone: edge.tone },
    }
  })

  return { nodes: positioned, edges: flowEdges }
}

const CharacterNodeCard = memo(function CharacterNodeCard({
  data,
  selected,
}: NodeProps<CharacterFlowNode>) {
  const { t } = useTranslation()
  const initial = data.name.slice(0, 1)
  return (
    <div
      data-testid={`character-relation-node-${data.name}`}
      className={`flex w-[152px] items-center gap-2 rounded-xl border px-2.5 py-2 text-xs transition-colors elevation-1 ${
        data.isFocused || selected
          ? "border-primary bg-card ring-2 ring-primary/25"
          : "border-border/80 bg-card hover:border-primary/45"
      }`}
    >
      <Handle id="tt" type="target" position={Position.Top} className="!h-1.5 !w-1.5 !border-0 !bg-transparent" />
      <Handle id="st" type="source" position={Position.Top} className="!h-1.5 !w-1.5 !border-0 !bg-transparent" />
      <Handle id="tl" type="target" position={Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-transparent" />
      <Handle id="sl" type="source" position={Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-transparent" />
      <span
        aria-hidden="true"
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
          data.isFocused
            ? "bg-primary text-primary-foreground"
            : "bg-secondary text-foreground"
        }`}
      >
        {initial}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1">
          <span className="truncate font-semibold text-foreground">{data.name}</span>
          {data.isAlive !== null ? (
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${data.isAlive ? "bg-success" : "bg-muted-foreground"}`}
            />
          ) : null}
        </div>
        <div className="truncate text-[0.625rem] text-muted-foreground">
          {data.location || t("visualStudio.characterRelation.degreeCount", { count: data.degree })}
        </div>
      </div>
      <Handle id="tr" type="target" position={Position.Right} className="!h-1.5 !w-1.5 !border-0 !bg-transparent" />
      <Handle id="sr" type="source" position={Position.Right} className="!h-1.5 !w-1.5 !border-0 !bg-transparent" />
      <Handle id="tb" type="target" position={Position.Bottom} className="!h-1.5 !w-1.5 !border-0 !bg-transparent" />
      <Handle id="sb" type="source" position={Position.Bottom} className="!h-1.5 !w-1.5 !border-0 !bg-transparent" />
    </div>
  )
})

const CHARACTER_NODE_TYPES: NodeTypes = {
  characterCard: CharacterNodeCard,
}

export interface CharacterRelationSectionProps {
  readonly characters?: readonly CharacterGraphInputNode[]
  readonly castRows?: readonly CastRow[]
  readonly relationEdges?: readonly RelationshipEdge[]
  readonly structuredEntries?: readonly { from: string; to: string; kind: string; note?: string }[]
  readonly activeCharacterId?: string | null
  readonly onSelectCharacter?: (characterId: string) => void
  readonly tall?: boolean
}

function mergeCharacterGraphInputs(args: {
  characters: readonly CharacterGraphInputNode[]
  castRows: readonly CastRow[]
  relationEdges: readonly RelationshipEdge[]
  structuredEntries: readonly { from: string; to: string; kind: string; note?: string }[]
}): { characters: CharacterGraphInputNode[]; edges: CharacterGraphInputEdge[] } {
  const byName = new Map<string, CharacterGraphInputNode>()
  for (const ch of args.characters) {
    byName.set(ch.name, ch)
  }
  for (const row of args.castRows) {
    const existing = byName.get(row.name)
    byName.set(row.name, {
      id: existing?.id ?? row.name,
      name: row.name,
      location: row.location ?? existing?.location,
      isAlive: row.isAlive ?? existing?.isAlive,
      relationCount: row.relationCount,
    })
  }
  const edges: CharacterGraphInputEdge[] = args.relationEdges.map((edge) => ({
    from: edge.from,
    to: edge.to,
    label: edge.description,
  }))
  for (const entry of args.structuredEntries) {
    edges.push({
      from: entry.from,
      to: entry.to,
      label: entry.note ? `${entry.kind}·${entry.note}` : entry.kind,
    })
  }
  return { characters: Array.from(byName.values()), edges }
}

function useCharacterRelationAutoFit(
  flowEnabled: boolean,
  fitKey: string,
  containerRef: RefObject<HTMLDivElement | null>,
  flowInstanceRef: RefObject<ReactFlowInstance<Node<CharacterFlowNodeData>, Edge> | null>,
) {
  const prevFitKeyRef = useRef<string | null>(null)
  const lastSizeRef = useRef<{ width: number; height: number } | null>(null)

  useEffect(() => {
    if (!flowEnabled) return
    if (prevFitKeyRef.current === null) {
      prevFitKeyRef.current = fitKey
      return
    }
    if (prevFitKeyRef.current === fitKey) return
    prevFitKeyRef.current = fitKey
    const rafId = window.requestAnimationFrame(() => {
      const inst = flowInstanceRef.current
      if (!inst) return
      void inst.fitView({ padding: 0.28 }).catch((err: unknown) => {
        logger.warn("CharacterRelationCanvas", "fitView failed after layout change", {
          fitKey,
          error: toErrorMessage(err),
        })
      })
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [fitKey, flowEnabled, flowInstanceRef])

  useEffect(() => {
    const el = containerRef.current
    if (!flowEnabled || !el || typeof ResizeObserver === "undefined") return
    let rafId: number | null = null
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (!rect || rect.width <= 0 || rect.height <= 0) return
      const prev = lastSizeRef.current
      lastSizeRef.current = { width: rect.width, height: rect.height }
      if (!prev) return
      if (Math.abs(rect.width - prev.width) < 8 && Math.abs(rect.height - prev.height) < 8) return
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(() => {
        const inst = flowInstanceRef.current
        if (!inst) return
        void inst.fitView({ padding: 0.28 }).catch((err: unknown) => {
          logger.warn("CharacterRelationCanvas", "fitView failed after container resize", {
            error: toErrorMessage(err),
          })
        })
      })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [containerRef, flowEnabled, flowInstanceRef])
}

function CharacterRelationCanvasBody({
  nodes,
  styledEdges,
  flowEnabled,
  tall,
  fitKey,
  palette,
  onSelectCharacter,
  onViewportChange,
}: {
  nodes: Array<Node<CharacterFlowNodeData>>
  styledEdges: Edge[]
  flowEnabled: boolean
  tall: boolean
  fitKey: string
  palette: VisualThemePalette
  onSelectCharacter?: (characterId: string) => void
  onViewportChange?: (viewport: CanvasViewportSnapshot) => void
}) {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const flowInstanceRef = useRef<ReactFlowInstance<Node<CharacterFlowNodeData>, Edge> | null>(null)
  useCharacterRelationAutoFit(flowEnabled, fitKey, containerRef, flowInstanceRef)

  if (nodes.length === 0) {
    return (
      <p data-testid="character-relation-empty" className="py-6 text-center text-xs text-muted-foreground">
        {t("novel.characterRelation.empty")}
      </p>
    )
  }
  if (!flowEnabled) {
    return (
      <div
        data-testid="character-relation-fallback"
        className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4"
      >
        {nodes.map((node) => (
          <button
            key={node.id}
            type="button"
            data-testid={`character-relation-node-${node.data.name}`}
            onClick={() => onSelectCharacter?.(node.data.characterId)}
            className={`rounded-xl border p-2.5 text-left text-xs transition-colors hover:bg-accent/60 ${
              node.data.isFocused ? "border-primary bg-card" : "border-border/75 bg-background/70"
            }`}
          >
            <div className="truncate font-semibold text-foreground">{node.data.name}</div>
            <div className="truncate text-[0.625rem] text-muted-foreground">
              {node.data.location || t("visualStudio.characterRelation.degreeCount", { count: node.data.degree })}
            </div>
          </button>
        ))}
      </div>
    )
  }
  return (
    <div
      ref={containerRef}
      data-testid="character-relation-canvas"
      className={`w-full overflow-hidden rounded-xl border border-border/75 bg-background/60 ${
        tall ? "min-h-[520px] h-[clamp(520px,calc(100dvh_-_20rem),960px)]" : "h-[380px]"
      }`}
    >
      <ReactFlow
        nodes={nodes}
        edges={styledEdges}
        nodeTypes={CHARACTER_NODE_TYPES}
        className={palette.isDark ? "dark" : "light"}
        fitView
        fitViewOptions={{ padding: 0.28 }}
        minZoom={0.35}
        maxZoom={1.5}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        onInit={(instance) => {
          flowInstanceRef.current = instance
        }}
        onMoveEnd={(_event, viewport) => {
          onViewportChange?.({ x: viewport.x, y: viewport.y, zoom: viewport.zoom })
        }}
        onNodeClick={(_event, node) => {
          const cid = (node.data as CharacterFlowNodeData)?.characterId
          if (cid) onSelectCharacter?.(cid)
        }}
      >
        <Background color={palette.border} gap={20} size={1} />
        <Controls position="top-right" orientation="horizontal" showInteractive={false} />
        {nodes.length > 12 ? (
          <MiniMap
            pannable
            zoomable
            nodeColor={() => palette.primary}
            maskColor={palette.isDark ? "rgba(0,0,0,0.45)" : "rgba(250,246,238,0.65)"}
            style={{ width: 108, height: 64 }}
          />
        ) : null}
      </ReactFlow>
    </div>
  )
}

const EMPTY_CHARACTERS: readonly CharacterGraphInputNode[] = []
const EMPTY_CAST_ROWS: readonly CastRow[] = []
const EMPTY_RELATION_EDGES: readonly RelationshipEdge[] = []
const EMPTY_STRUCTURED_ENTRIES: readonly { from: string; to: string; kind: string; note?: string }[] = []

export function CharacterRelationSection({
  characters = EMPTY_CHARACTERS,
  castRows = EMPTY_CAST_ROWS,
  relationEdges = EMPTY_RELATION_EDGES,
  structuredEntries = EMPTY_STRUCTURED_ENTRIES,
  activeCharacterId = null,
  onSelectCharacter,
  tall = false,
}: CharacterRelationSectionProps) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const uiFontSizeScale = useWikiStore((s) => s.uiFontSizeScale)
  const layoutScale = Number.isFinite(uiFontSizeScale) && uiFontSizeScale > 1 ? uiFontSizeScale : 1
  const [toneFilter, setToneFilter] = useState<RelationTone | "all">("all")
  const viewportRef = useRef<CanvasViewportSnapshot | null>(null)

  const merged = useMemo(
    () =>
      mergeCharacterGraphInputs({
        characters,
        castRows,
        relationEdges,
        structuredEntries,
      }),
    [castRows, characters, relationEdges, structuredEntries],
  )

  const { nodes, edges } = useMemo(
    () =>
      buildCharacterRelationGraph({
        characters: merged.characters,
        edges: merged.edges,
        activeCharacterId,
        toneFilter,
        defaultEdgeLabel: t("visualStudio.characterRelation.defaultEdgeLabel"),
        layoutScale,
      }),
    [activeCharacterId, layoutScale, merged.characters, merged.edges, t, toneFilter],
  )

  const styledEdges = useMemo<Edge[]>(() => {
    const lanes = assignParallelEdgeLanes(edges)
    return edges.map((edge) => {
      const stroke = toneStrokeColor(edge.data.tone, palette)
      const lane = lanes.get(edge.id)
      return {
        ...edge,
        zIndex: 10,
        markerEnd: { type: MarkerType.ArrowClosed, width: 13, height: 13, color: stroke },
        markerStart: edge.markerStart
          ? { type: MarkerType.ArrowClosed, width: 13, height: 13, color: stroke }
          : undefined,
        style: { stroke, strokeWidth: 1.75 },
        labelStyle: {
          fill: palette.foreground,
          fontSize: 11,
          fontWeight: 500,
          transform: lane && lane.labelOffsetY !== 0 ? `translateY(${lane.labelOffsetY}px)` : undefined,
        },
        labelBgStyle: { fill: palette.card, fillOpacity: 0.98, stroke: palette.border },
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 6,
      }
    })
  }, [edges, palette])

  const flowEnabled = typeof window !== "undefined" && typeof ResizeObserver !== "undefined"
  useCanvasPagehideFlush("character-relation", () => viewportRef.current, flowEnabled)
  const filterTabs: ReadonlyArray<{ id: RelationTone | "all"; label: string }> = [
    { id: "all", label: t("novel.characterRelation.filterAll") },
    { id: "ally", label: t("novel.characterRelation.filterAlly") },
    { id: "rival", label: t("novel.characterRelation.filterRival") },
    { id: "bond", label: t("novel.characterRelation.filterBond") },
  ]

  return (
    <section
      aria-label={t("novel.characterRelation.title")}
      data-testid="character-relation-canvas-section"
      className="editorial-paper-sheet flex flex-col gap-3 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/65 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <Users className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">
              {t("novel.characterRelation.title")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t("novel.characterRelation.subtitle", {
                nodes: nodes.length,
                edges: edges.length,
              })}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[0.6875rem]">
          {filterTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-testid={`character-relation-filter-${tab.id}`}
              onClick={() => setToneFilter(tab.id)}
              className={`rounded-full px-2.5 py-0.5 transition-colors ${
                toneFilter === tab.id
                  ? "bg-card font-semibold text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <CharacterRelationCanvasBody
        nodes={nodes}
        styledEdges={styledEdges}
        flowEnabled={flowEnabled}
        tall={tall}
        fitKey={`${toneFilter}|${layoutScale}|${activeCharacterId ?? ""}|${nodes.length}`}
        palette={palette}
        onSelectCharacter={onSelectCharacter}
        onViewportChange={(vp) => {
          viewportRef.current = vp
        }}
      />
    </section>
  )
}
