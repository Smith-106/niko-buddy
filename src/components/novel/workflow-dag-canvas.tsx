/**
 * workflow-dag-canvas.tsx — 基于 @xyflow/react 的工作流 DAG 与互动影游分支画布。
 *
 * 兼容 Vitest jsdom/happy-dom（容器 0x0 宽高或缺少 ResizeObserver 时不崩溃，
 * 并保持拓扑卡片、变量作用域与 P0 锁徽章稳定渲染）。
 *
 * @license MIT © Niko Buddy
 */
import { memo, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { AlertTriangle, CheckCircle2, GitBranch, Lock, RefreshCw, Sparkles, Unlock } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { InteractiveStoryGraph } from "@/lib/novel/export-kit"
import type { NovelSkillStage } from "@/lib/novel/skills"
import {
  buildInteractiveFilmFlowGraph,
  buildWorkflowDagGraph,
  type InteractiveFilmFlowNode,
  type WorkflowDagFlowNode,
  type WorkflowDraftForm,
} from "./workflow-canvas-helpers"
import { assignParallelEdgeLanes } from "./canvas-layout-utils"
import { useCanvasPagehideFlush, type CanvasViewportSnapshot } from "./use-canvas-pagehide-flush"

function getWorkflowStageGroupLabel(
  t: (key: string, opts?: { defaultValue?: string }) => string,
  group: "fixed" | "free",
): string {
  return group === "fixed"
    ? t("novel.workflowEditor.dagGroupFixed")
    : t("novel.workflowEditor.dagGroupFree")
}

const WorkflowStageNodeCard = memo(function WorkflowStageNodeCard({
  data,
  selected,
}: NodeProps<WorkflowDagFlowNode>) {
  const { t } = useTranslation()
  const isP0 = data.id === "p0-consistency-gate"
  return (
    <div
      data-testid={`workflow-flow-card-${data.id}`}
      className={`w-60 rounded-lg border px-3 py-2 text-xs elevation-1 transition-colors ${
        isP0
          ? "border-warning/70 bg-warning/10"
          : selected
            ? "border-primary bg-card ring-2 ring-primary/30"
            : data.enabled
              ? "border-border bg-card"
              : "border-dashed border-border/70 bg-muted/35 text-muted-foreground"
      }`}
    >
      <Handle type="target" position={Position.Left} className="!h-2 !w-2 !bg-primary" />
      <div className="flex items-center justify-between gap-1.5">
        <span className="truncate font-semibold text-foreground">{data.title}</span>
        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-xs">
          {data.locked ? <Lock className="h-2.5 w-2.5 text-warning-foreground" /> : <Unlock className="h-2.5 w-2.5" />}
          {getWorkflowStageGroupLabel(t, data.group)}
        </span>
      </div>
      <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{data.subtitle}</p>
      <div className="mt-1.5 space-y-1 text-[10px]">
        <div className="truncate text-muted-foreground">IN: {data.inputs.join(", ")}</div>
        <div className="truncate text-primary/80">OUT: {data.outputs.join(", ")}</div>
      </div>
      <Handle type="source" position={Position.Right} className="!h-2 !w-2 !bg-primary" />
    </div>
  )
})

const InteractiveFilmNodeCard = memo(function InteractiveFilmNodeCard({
  data,
  selected,
}: NodeProps<InteractiveFilmFlowNode>) {
  return (
    <div
      data-testid={`film-flow-card-${data.id}`}
      className={`w-56 rounded-lg border px-3 py-2 text-xs elevation-1 ${
        data.hasDiagnostic
          ? "border-destructive bg-destructive/10"
          : selected
            ? "border-primary bg-card ring-2 ring-primary/30"
            : "border-border bg-card"
      }`}
    >
      <Handle type="target" position={Position.Left} className="!h-2 !w-2 !bg-primary" />
      <div className="flex items-center justify-between gap-1">
        <span className="truncate font-semibold text-foreground">{data.title}</span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase">{data.kind}</span>
      </div>
      <p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">{data.text}</p>
      <Handle type="source" position={Position.Right} className="!h-2 !w-2 !bg-primary" />
    </div>
  )
})

const WORKFLOW_NODE_TYPES: NodeTypes = {
  workflowStage: WorkflowStageNodeCard as NodeTypes[string],
}

const FILM_NODE_TYPES: NodeTypes = {
  interactiveFilm: InteractiveFilmNodeCard as NodeTypes[string],
}

function highlightAdjacentEdges(edges: readonly Edge[], selectedId: string | null): Edge[] {
  if (!selectedId) return [...edges]
  return edges.map((edge) => {
    const adjacent = edge.source === selectedId || edge.target === selectedId
    return {
      ...edge,
      animated: adjacent || edge.animated,
      style: adjacent
        ? { stroke: "var(--color-primary, #2563eb)", strokeWidth: 2.5 }
        : { opacity: 0.35 },
    }
  })
}

function WorkflowTopologyList({
  nodes,
  selectedId,
  onSelect,
  onToggleSkillStage,
}: {
  readonly nodes: readonly WorkflowDagFlowNode[]
  readonly selectedId: string | null
  readonly onSelect: (nodeId: string) => void
  readonly onToggleSkillStage?: (stage: NovelSkillStage) => void
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="workflow-dag-node-list" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {nodes.map((node) => {
        const d = node.data
        const isSelected = selectedId === node.id
        const isP0 = d.id === "p0-consistency-gate"
        return (
          <div
            key={node.id}
            data-testid={`workflow-dag-node-${node.id}`}
            data-stage-group={d.group}
            data-locked={String(d.locked)}
            data-toggled={String(d.toggled)}
            className={`rounded-md border p-2.5 text-xs transition-colors ${
              isP0
                ? "border-amber-500/60 bg-amber-500/5"
                : isSelected
                  ? "border-primary bg-primary/5"
                  : "border-border bg-background hover:border-primary/40"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                data-testid={`workflow-dag-select-${node.id}`}
                aria-pressed={isSelected}
                onClick={() => onSelect(node.id)}
                className="min-w-0 flex-1 cursor-pointer rounded-sm text-left font-medium text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {d.title}
              </button>
              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px]">
                {getWorkflowStageGroupLabel(t, d.group)}
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1 text-[10px]">
              <span className="text-muted-foreground">IN:</span>
              {d.inputs.map((inp) => (
                <span key={inp} className="rounded bg-muted/70 px-1 py-0.5 font-mono">{inp}</span>
              ))}
            </div>
            <div className="mt-1 flex flex-wrap gap-1 text-[10px]">
              <span className="text-muted-foreground">OUT:</span>
              {d.outputs.map((outp) => (
                <span key={outp} className="rounded bg-primary/10 px-1 py-0.5 font-mono text-primary">{outp}</span>
              ))}
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              {isP0 ? (
                <span
                  data-testid="workflow-dag-p0-lock"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-400"
                >
                  <Lock className="h-3 w-3 shrink-0" />
                  {d.lockReason}
                </span>
              ) : d.locked ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Lock className="h-3 w-3 shrink-0" />
                  {d.badgeText}
                </span>
              ) : (
                <>
                  <span className="text-[11px] text-muted-foreground">{d.badgeText}</span>
                  {d.stageKey && onToggleSkillStage && (
                    <Button
                      type="button"
                      size="sm"
                      variant={d.enabled ? "outline" : "secondary"}
                      data-testid={`workflow-dag-toggle-${d.stageKey}`}
                      className="h-6 px-2 text-[11px]"
                      onClick={() => onToggleSkillStage(d.stageKey!)}
                    >
                      {d.enabled
                        ? t("novel.workflowEditor.dagDisableStage")
                        : t("novel.workflowEditor.dagEnableStage")}
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function WorkflowDagInspector({
  selectedNode,
  edges,
}: {
  readonly selectedNode: WorkflowDagFlowNode | null
  readonly edges: readonly Edge[]
}) {
  const { t } = useTranslation()
  if (!selectedNode) return null
  const d = selectedNode.data
  const inbound = edges.filter((e) => e.target === selectedNode.id).map((e) => e.source)
  const outbound = edges.filter((e) => e.source === selectedNode.id).map((e) => e.target)
  return (
    <div data-testid="workflow-dag-inspector" className="rounded-md border bg-card p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          {d.locked && <Lock className="h-3.5 w-3.5 text-amber-600" />}
          <span>{d.title}</span>
        </div>
        <span className="rounded bg-muted px-2 py-0.5 font-mono text-[11px]">{d.id}</span>
      </div>
      <p className="mt-1 text-muted-foreground">
        {d.lockReason ??
          t("novel.workflowEditor.dagInspectorHint")}
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <div>
          <span className="font-medium text-foreground">
            {t("novel.workflowEditor.dagInboundLabel")}：
          </span>
          <span className="text-muted-foreground">
            {inbound.length > 0
              ? inbound.join(" → ")
              : t("novel.workflowEditor.dagEntryNode")}
          </span>
        </div>
        <div>
          <span className="font-medium text-foreground">
            {t("novel.workflowEditor.dagOutboundLabel")}：
          </span>
          <span className="text-muted-foreground">
            {outbound.length > 0
              ? outbound.join(" → ")
              : t("novel.workflowEditor.dagTerminalNode")}
          </span>
        </div>
      </div>
    </div>
  )
}

export interface WorkflowDagCanvasProps {
  readonly mode: "workflow" | "film"
  readonly draft: WorkflowDraftForm
  readonly storyGraph?: InteractiveStoryGraph | null
  readonly onToggleSkillStage?: (stage: NovelSkillStage) => void
  readonly onSelectStageFocus?: (stageId: string) => void
}

function InteractiveFilmCanvasView({
  storyGraph,
}: {
  readonly storyGraph?: InteractiveStoryGraph | null
}) {
  const { t, i18n } = useTranslation()
  const [selectedFilmId, setSelectedFilmId] = useState<string | null>(null)
  const [forceSample, setForceSample] = useState(false)
  const lang = i18n?.language
  const film = useMemo(() => {
    void lang
    return buildInteractiveFilmFlowGraph(forceSample ? null : storyGraph)
  }, [forceSample, storyGraph, lang])
  const canMountReactFlow = typeof globalThis.ResizeObserver === "function"
  const filmEdges = highlightAdjacentEdges(film.edges, selectedFilmId)
  const activeFilmNode = film.nodes.find((n) => n.id === selectedFilmId) ?? film.nodes[0] ?? null

  return (
    <div data-testid="film-dag-canvas" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2 text-xs">
        <div className="flex items-center gap-2">
          <GitBranch className="h-4 w-4 text-primary" />
          <span className="font-medium text-foreground">
            {t("novel.workflowEditor.filmTitle")}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
            {film.usingSample
              ? t("novel.workflowEditor.filmSampleBadge")
              : t("novel.workflowEditor.filmProjectBadge")}
          </span>
        </div>
        {storyGraph && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="film-toggle-sample"
            onClick={() => setForceSample((v) => !v)}
            className="h-7 gap-1 text-xs"
          >
            <RefreshCw className="h-3 w-3" />
            {forceSample
              ? t("novel.workflowEditor.filmUseProject")
              : t("novel.workflowEditor.filmUseSample")}
          </Button>
        )}
      </div>

      <div className="h-[min(68vh,760px)] min-h-[440px] w-full overflow-hidden rounded-md border bg-muted/10">
        {canMountReactFlow ? (
          <ReactFlow
            nodes={film.nodes}
            edges={filmEdges}
            nodeTypes={FILM_NODE_TYPES}
            fitView
            fitViewOptions={{ padding: 0.3 }}
            onNodeClick={(_e, node) => setSelectedFilmId(node.id)}
          >
            <Background />
            <Controls />
            <MiniMap style={{ width: 108, height: 68 }} />
          </ReactFlow>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            {t("novel.workflowEditor.canvasFallback")}
          </div>
        )}
      </div>

      <div data-testid="film-diagnostics-panel" className="rounded-md border bg-card p-3 text-xs">
        <div className="flex items-center gap-1.5 font-medium">
          {film.diagnostics.length === 0 ? (
            <>
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
              <span>
                {t("novel.workflowEditor.filmDiagOk", {
                  count: film.nodes.length,
                })}
              </span>
            </>
          ) : (
            <>
              <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
              <span>
                {t("novel.workflowEditor.filmDiagWarn", {
                  count: film.diagnostics.length,
                })}
              </span>
            </>
          )}
        </div>
        {film.diagnostics.length > 0 && (
          <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-destructive">
            {film.diagnostics.map((d, idx) => (
              <li key={`${d.code}-${d.nodeId ?? idx}`}>[{d.code}] {d.message}</li>
            ))}
          </ul>
        )}
      </div>

      <div data-testid="film-dag-node-list" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {film.nodes.map((node) => (
          <button
            key={node.id}
            type="button"
            data-testid={`film-node-${node.id}`}
            onClick={() => setSelectedFilmId(node.id)}
            className={`rounded-md border p-2.5 text-left text-xs ${
              activeFilmNode?.id === node.id ? "border-primary bg-primary/5" : "border-border bg-background"
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="font-medium">{node.data.title}</span>
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase">{node.data.kind}</span>
            </div>
            <p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">{node.data.text}</p>
          </button>
        ))}
      </div>

      <pre data-testid="film-ink-preview" className="max-h-40 overflow-auto rounded-md border bg-muted/30 p-2.5 font-mono text-[11px]">
        {film.inkPreview}
      </pre>
    </div>
  )
}

export function WorkflowDagCanvas({
  mode,
  draft,
  storyGraph,
  onToggleSkillStage,
  onSelectStageFocus,
}: WorkflowDagCanvasProps) {
  const { t, i18n } = useTranslation()
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>("p0-consistency-gate")
  const viewportRef = useRef<CanvasViewportSnapshot | null>(null)
  const lang = i18n?.language
  const dag = useMemo(() => {
    void lang
    return buildWorkflowDagGraph(draft)
  }, [draft, lang])
  const canMountReactFlow = typeof globalThis.ResizeObserver === "function"
  useCanvasPagehideFlush("workflow-dag", () => viewportRef.current, mode !== "film" && canMountReactFlow)

  if (mode === "film") {
    return <InteractiveFilmCanvasView storyGraph={storyGraph} />
  }

  const rawHighlightedEdges = highlightAdjacentEdges(dag.edges, selectedWorkflowId)
  const lanes = assignParallelEdgeLanes(rawHighlightedEdges)
  const highlightedEdges = rawHighlightedEdges.map((edge) => {
    const lane = lanes.get(edge.id)
    return lane && lane.labelOffsetY !== 0
      ? { ...edge, labelStyle: { ...edge.labelStyle, transform: `translateY(${lane.labelOffsetY}px)` } }
      : edge
  })
  const selectedNode = dag.nodes.find((n) => n.id === selectedWorkflowId) ?? null
  const handleSelect = (nodeId: string) => {
    setSelectedWorkflowId(nodeId)
    onSelectStageFocus?.(nodeId)
  }

  return (
    <div data-testid="workflow-dag-canvas" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2 text-xs">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          <span className="font-medium text-foreground">
            {t("novel.workflowEditor.dagTitle")}
          </span>
        </div>
        <span className="text-muted-foreground">
          {t("novel.workflowEditor.dagHint")}
        </span>
      </div>

      <div className="h-[min(68vh,760px)] min-h-[440px] w-full overflow-hidden rounded-md border bg-muted/10">
        {canMountReactFlow ? (
          <ReactFlow
            nodes={dag.nodes}
            edges={highlightedEdges}
            nodeTypes={WORKFLOW_NODE_TYPES}
            fitView
            fitViewOptions={{ padding: 0.3 }}
            onMoveEnd={(_event, viewport) => {
              viewportRef.current = { x: viewport.x, y: viewport.y, zoom: viewport.zoom }
            }}
            onNodeClick={(_e, node) => handleSelect(node.id)}
          >
            <Background />
            <Controls />
            <MiniMap style={{ width: 108, height: 68 }} />
          </ReactFlow>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            {t("novel.workflowEditor.canvasFallback")}
          </div>
        )}
      </div>

      <WorkflowDagInspector selectedNode={selectedNode} edges={dag.edges} />
      <WorkflowTopologyList
        nodes={dag.nodes}
        selectedId={selectedWorkflowId}
        onSelect={handleSelect}
        onToggleSkillStage={onToggleSkillStage}
      />
    </div>
  )
}
