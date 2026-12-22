import type { KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"
import { REWORK_EDGES } from "@/lib/novel/control-plane"
import type { MotionNodeProjection, PipelineMotionProjection } from "@/lib/novel/control-plane"
import {
  MORPH_BRANCHES,
  REFERENCE_BRANCH_POINT,
  ROUTE_STUB_IDS,
} from "./use-pipeline-replay"

const NODE_W = 120
const NODE_H = 30
const REVIEW_DIMS: ReadonlyArray<{ id: string; labelKey: string }> = [
  { id: "thrill", labelKey: "components.novelD.pipelineMotionSvg.dimThrill" },
  { id: "coherence", labelKey: "components.novelD.pipelineMotionSvg.dimCoherence" },
  { id: "pacing", labelKey: "components.novelD.pipelineMotionSvg.dimPacing" },
  { id: "character", labelKey: "components.novelD.pipelineMotionSvg.dimCharacter" },
  { id: "continuity", labelKey: "components.novelD.pipelineMotionSvg.dimContinuity" },
  { id: "hook", labelKey: "components.novelD.pipelineMotionSvg.dimHook" },
  { id: "cognition", labelKey: "components.novelD.pipelineMotionSvg.dimCognition" },
  { id: "canon", labelKey: "components.novelD.pipelineMotionSvg.dimCanon" },
  { id: "anti-ai", labelKey: "components.novelD.pipelineMotionSvg.dimAntiAi" },
]

/** 7 层正交拓扑坐标：revise/retrospective 收窄至 820 以避免右侧 1100 边界裁切。 */
const NODE_XY: Record<string, { x: number; y: number }> = {
  goal: { x: 360, y: 60 },
  evidence: { x: 640, y: 60 },
  outline: { x: 360, y: 145 },
  "chapter-plan": { x: 640, y: 145 },
  draft: { x: 500, y: 230 },
  "self-gate": { x: 360, y: 315 },
  review: { x: 640, y: 315 },
  "review-gate": { x: 500, y: 455 },
  revise: { x: 820, y: 455 },
  ingest: { x: 500, y: 545 },
  deliver: { x: 360, y: 625 },
  reflow: { x: 640, y: 625 },
  retrospective: { x: 820, y: 625 },
  "model-router": { x: 130, y: 230 },
  "knowledge-base": { x: 130, y: 145 },
}

const TRUNK_ORDER: ReadonlyArray<readonly [string, string]> = [
  ["goal", "evidence"],
  ["outline", "chapter-plan"],
  ["evidence", "outline"],
  ["chapter-plan", "draft"],
  ["draft", "self-gate"],
  ["self-gate", "review"],
  ["review", "review-gate"],
  ["review-gate", "ingest"],
  ["ingest", "deliver"],
  ["deliver", "reflow"],
  ["reflow", "retrospective"],
]

const STATE_TEXT: Record<MotionNodeProjection["state"], string> = {
  current: "var(--info, #38bdf8)",
  visited: "var(--foreground)",
  idle: "var(--muted-foreground)",
}

const STATE_STROKE: Record<MotionNodeProjection["state"], string> = {
  current: "var(--info, #38bdf8)",
  visited: "var(--muted-foreground)",
  idle: "var(--border)",
}

const STATE_FILL: Record<MotionNodeProjection["state"], string> = {
  current: "color-mix(in oklch, var(--info, var(--accent)) 18%, var(--card))",
  visited: "color-mix(in oklch, var(--accent) 8%, var(--card))",
  idle: "var(--card)",
}

function nodeXY(id: string): { x: number; y: number } {
  return NODE_XY[id] ?? { x: 500, y: 60 }
}

/** 主干正交边：同行水平从侧边相连，同列竖连，异行异列上出下入 L 形（review→review-gate 避让芯片条）。 */
function trunkPath(from: string, to: string): string {
  const a = nodeXY(from)
  const b = nodeXY(to)
  if (a.x === b.x) {
    return `M ${a.x} ${a.y + NODE_H / 2} V ${b.y - NODE_H / 2}`
  }
  if (a.y === b.y) {
    return a.x < b.x
      ? `M ${a.x + NODE_W / 2} ${a.y} H ${b.x - NODE_W / 2}`
      : `M ${a.x - NODE_W / 2} ${a.y} H ${b.x + NODE_W / 2}`
  }
  const outY = a.y + NODE_H / 2
  const inY = b.y - NODE_H / 2
  const midY = from === "review" && to === "review-gate" ? 412 : (outY + inY) / 2
  return `M ${a.x} ${outY} V ${midY} H ${b.x} V ${inY}`
}

function reworkGeometry(from: string, to: string): { d: string; badge: { x: number; y: number } } {
  if (from === "review-gate" && to === "revise") {
    return { d: "M 560 455 H 760", badge: { x: 660, y: 443 } }
  }
  if (from === "revise" && to === "draft") {
    return { d: "M 880 455 H 928 V 230 H 560", badge: { x: 928, y: 342 } }
  }
  return { d: "M 360 330 V 352 H 978 V 455 H 880", badge: { x: 978, y: 405 } }
}

function stateGlyph(state: MotionNodeProjection["state"]): string {
  return state === "current" ? "▶" : state === "visited" ? "●" : "○"
}

function handleNodeKey(e: KeyboardEvent<SVGGElement>, onActivate: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault()
    onActivate()
  }
}

function ReworkEdgeGroup({
  from,
  to,
  count,
  reducedMotion,
}: {
  from: string
  to: string
  count: number
  reducedMotion: boolean
}) {
  const active = count > 0
  const { d, badge } = reworkGeometry(from, to)
  // 保持既有单测契约：活跃返工描边固定为 #f85149，未触发为虚线 4 3
  const stroke = active ? "#f85149" : "var(--border)"
  return (
    <g>
      <path
        d={d}
        fill="none"
        stroke={stroke}
        strokeWidth={active ? 2.5 : 1.5}
        strokeDasharray={active ? undefined : "4 3"}
        data-testid={`motion-rework-${from}-${to}`}
        data-active={active ? "true" : "false"}
        className={active ? "motion-glow-red" : undefined}
      />
      {active ? (
        <>
          {!reducedMotion ? (
            <circle r="4" fill="#f85149" className="motion-pulse-dot">
              <animateMotion dur="1.4s" repeatCount="indefinite" path={d} />
            </circle>
          ) : null}
          <circle
            cx={badge.x}
            cy={badge.y}
            r="9"
            fill="color-mix(in oklch, var(--destructive) 22%, var(--card))"
            stroke="#f85149"
            strokeWidth="1"
          />
          <text x={badge.x} y={badge.y + 4} textAnchor="middle" fontSize="12" fill="#f85149">
            {count}
          </text>
        </>
      ) : null}
    </g>
  )
}

function InteractiveNode({
  node,
  highlighted,
  onSelect,
}: {
  node: MotionNodeProjection
  highlighted: boolean
  onSelect: (id: string) => void
}) {
  const { x, y } = nodeXY(node.id)
  const stroke = STATE_STROKE[node.state]
  const fill = STATE_FILL[node.state]
  const isDecision = node.kind === "decision"
  const w = NODE_W / 2
  const h = NODE_H / 2 + 6
  const focusStroke = highlighted ? "var(--primary, var(--accent))" : undefined

  return (
    <g
      data-testid={`motion-node-${node.id}`}
      data-state={node.state}
      role="button"
      tabIndex={0}
      aria-label={node.label}
      aria-pressed={highlighted}
      onClick={() => onSelect(node.id)}
      onKeyDown={(e) => handleNodeKey(e, () => onSelect(node.id))}
      className="cursor-pointer motion-node-focus focus:outline-none"
    >
      {isDecision ? (
        <>
          {focusStroke ? (
            <polygon
              points={`${x},${y - h - 4} ${x + w + 5},${y} ${x},${y + h + 4} ${x - w - 5},${y}`}
              fill="none"
              stroke={focusStroke}
              strokeWidth={1.5}
              strokeDasharray="3 2"
            />
          ) : null}
          <polygon
            points={`${x},${y - h} ${x + w},${y} ${x},${y + h} ${x - w},${y}`}
            fill={fill}
            stroke={stroke}
            strokeWidth={node.state === "current" ? 2.5 : 1.5}
            className={node.state === "current" ? "motion-glow" : undefined}
          />
          <text x={x} y={y + 4} textAnchor="middle" fontSize="12" fill={STATE_TEXT[node.state]}>
            {stateGlyph(node.state)} ◆ {node.label}
          </text>
        </>
      ) : (
        <>
          {focusStroke ? (
            <rect
              x={x - NODE_W / 2 - 4}
              y={y - NODE_H / 2 - 4}
              width={NODE_W + 8}
              height={NODE_H + 8}
              rx={7}
              fill="none"
              stroke={focusStroke}
              strokeWidth={1.5}
              strokeDasharray="3 2"
            />
          ) : null}
          <rect
            x={x - NODE_W / 2}
            y={y - NODE_H / 2}
            width={NODE_W}
            height={NODE_H}
            rx={5}
            fill={fill}
            stroke={stroke}
            strokeWidth={node.state === "current" ? 2.5 : 1.5}
            className={node.state === "current" ? "motion-glow" : undefined}
          />
          <text x={x} y={y + 4} textAnchor="middle" fontSize="12" fill={STATE_TEXT[node.state]}>
            {node.kind === "terminal"
              ? `${stateGlyph(node.state)} ■ ${node.label}`
              : `${stateGlyph(node.state)} ${node.label}`}
          </text>
        </>
      )}
    </g>
  )
}

function ExternalDepNode({
  node,
  tos,
  highlighted,
  onSelect,
}: {
  node: MotionNodeProjection
  tos: readonly string[]
  highlighted: boolean
  onSelect: (id: string) => void
}) {
  const { x, y } = nodeXY(node.id)
  const lit = node.state !== "idle"
  const stroke = lit ? "var(--warning, #f59e0b)" : "var(--border)"
  const text = lit ? "var(--warning-foreground, var(--warning, #f59e0b))" : "var(--muted-foreground)"
  return (
    <g
      data-testid={`motion-node-${node.id}`}
      data-state={node.state}
      role="button"
      tabIndex={0}
      aria-label={node.label}
      aria-pressed={highlighted}
      onClick={() => onSelect(node.id)}
      onKeyDown={(e) => handleNodeKey(e, () => onSelect(node.id))}
      className="cursor-pointer motion-node-focus focus:outline-none"
    >
      {tos.map((to) => {
        const target = nodeXY(to)
        const d =
          x < target.x
            ? `M ${x + NODE_W / 2} ${y} H ${(x + NODE_W / 2 + (target.x - NODE_W / 2)) / 2} V ${target.y} H ${target.x - NODE_W / 2}`
            : `M ${x - NODE_W / 2} ${y} H ${(x - NODE_W / 2 + (target.x + NODE_W / 2)) / 2} V ${target.y} H ${target.x + NODE_W / 2}`
        return (
          <path
            key={to}
            d={d}
            fill="none"
            stroke={stroke}
            strokeWidth={lit ? 2 : 1.25}
            strokeDasharray="5 4"
            pointerEvents="none"
            className={lit ? "motion-glow-amber" : undefined}
          />
        )
      })}
      {highlighted ? (
        <rect
          x={x - NODE_W / 2 - 4}
          y={y - NODE_H / 2 - 4}
          width={NODE_W + 8}
          height={NODE_H + 8}
          rx={7}
          fill="none"
          stroke="var(--primary, var(--accent))"
          strokeWidth={1.5}
          strokeDasharray="3 2"
        />
      ) : null}
      <rect
        x={x - NODE_W / 2}
        y={y - NODE_H / 2}
        width={NODE_W}
        height={NODE_H}
        rx={5}
        fill={lit ? "color-mix(in oklch, var(--warning, #f59e0b) 14%, var(--card))" : "var(--card)"}
        stroke={stroke}
        strokeWidth={1.5}
        className={lit ? "motion-glow-amber" : undefined}
      />
      <text x={x} y={y + 4} textAnchor="middle" fontSize="12" fill={text}>
        {stateGlyph(node.state)} ◇ {node.label}
      </text>
    </g>
  )
}

function TopologyAnnotations({
  resolved,
  reducedMotion,
}: {
  resolved: PipelineMotionProjection
  reducedMotion: boolean
}) {
  const { t } = useTranslation()
  const dimLit = ["self-gate", "review", "review-gate"].some(
    (id) => resolved.nodes.find((n) => n.id === id)?.state !== "idle",
  )
  const dimStroke = dimLit ? "var(--info, #38bdf8)" : "var(--border)"
  const dimFill = dimLit ? "var(--info, #38bdf8)" : "var(--muted-foreground)"
  const reflowLit = ["reflow", "retrospective"].some(
    (id) => resolved.nodes.find((n) => n.id === id)?.state !== "idle",
  )
  const reflowStroke = reflowLit ? "var(--success, #34d399)" : "var(--border)"
  const reflowPath = `M ${nodeXY("retrospective").x + NODE_W / 2} ${nodeXY("retrospective").y} H 1038 V 30 H ${nodeXY("goal").x} V ${nodeXY("goal").y - NODE_H / 2}`

  return (
    <>
      <g data-testid={ROUTE_STUB_IDS[0]} data-branch={REFERENCE_BRANCH_POINT}>
        <path
          d="M 680 75 V 115 H 400 V 130"
          fill="none"
          stroke="var(--warning, #f59e0b)"
          strokeWidth={1.5}
          strokeDasharray="5 4"
          opacity={0.75}
        />
        <text x={540} y={127} textAnchor="middle" fontSize="12" fill="var(--warning-foreground, var(--warning, #f59e0b))">
          {t("components.novelD.pipelineMotionSvg.stubB")}
        </text>
      </g>
      <g data-testid={ROUTE_STUB_IDS[1]}>
        <path
          d="M 400 168 H 600"
          fill="none"
          stroke="var(--warning, #f59e0b)"
          strokeWidth={1.5}
          strokeDasharray="5 4"
          opacity={0.75}
        />
        <text x={500} y={184} textAnchor="middle" fontSize="12" fill="var(--warning-foreground, var(--warning, #f59e0b))">
          {t("components.novelD.pipelineMotionSvg.stubC")}
        </text>
      </g>
      <g data-testid={ROUTE_STUB_IDS[2]}>
        <path
          d="M 300 254 H 428 L 440 240"
          fill="none"
          stroke="var(--warning, #f59e0b)"
          strokeWidth={1.5}
          strokeDasharray="5 4"
          opacity={0.75}
        />
        <text x={364} y={268} textAnchor="middle" fontSize="12" fill="var(--warning-foreground, var(--warning, #f59e0b))">
          {t("components.novelD.pipelineMotionSvg.stubD")}
        </text>
      </g>
      {MORPH_BRANCHES.map((branch, i) => (
        <g key={branch.id} data-testid={`motion-branch-${branch.id}`}>
          <rect
            x={262 + i * 130}
            y={652}
            width={120}
            height={20}
            rx={10}
            fill="var(--card)"
            stroke="var(--border)"
            strokeWidth={1}
          />
          <text x={322 + i * 130} y={666} textAnchor="middle" fontSize="12" fill="var(--muted-foreground)">
            {t(branch.i18nKey)}
          </text>
        </g>
      ))}
      <g data-testid="motion-review-dims">
        <line
          x1={nodeXY("review").x}
          y1={nodeXY("review").y + NODE_H / 2}
          x2={nodeXY("review").x}
          y2={371}
          stroke={dimStroke}
          strokeWidth={1}
        />
        {REVIEW_DIMS.map((dim, i) => (
          <g key={dim.id}>
            <rect
              x={221 + i * 62}
              y={371}
              width={56}
              height={20}
              rx={10}
              fill="var(--card)"
              stroke={dimStroke}
              strokeWidth={1}
            />
            <text x={249 + i * 62} y={385} textAnchor="middle" fontSize="12" fill={dimFill}>
              {t(dim.labelKey)}
            </text>
          </g>
        ))}
      </g>
      <g data-testid="motion-reflow-loop">
        <path
          d={reflowPath}
          fill="none"
          stroke={reflowStroke}
          strokeWidth={reflowLit ? 2.5 : 1.5}
          strokeDasharray={reflowLit ? undefined : "6 4"}
          className={reflowLit ? "motion-glow" : undefined}
        />
        {reflowLit && !reducedMotion ? (
          <circle r="4" fill="var(--success, #34d399)" className="motion-pulse-dot">
            <animateMotion dur="1.6s" repeatCount="indefinite" path={reflowPath} />
          </circle>
        ) : null}
        <text
          x={1058}
          y={330}
          fontSize="12"
          fill={reflowLit ? "var(--success, #34d399)" : "var(--muted-foreground)"}
          transform="rotate(90 1058,330)"
          textAnchor="middle"
        >
          {t("components.novelD.pipelineMotionSvg.memoryReflow")}
        </text>
      </g>
    </>
  )
}

export interface PipelineMotionSvgProps {
  readonly resolved: PipelineMotionProjection
  readonly selectedNodeId: string | null
  readonly focusedStage?: string | null
  readonly onSelectNode: (nodeId: string) => void
}

export function PipelineMotionSvg({
  resolved,
  selectedNodeId,
  focusedStage,
  onSelectNode,
}: PipelineMotionSvgProps) {
  const { t } = useTranslation()
  const reducedMotion = usePrefersReducedMotion()
  const { hotEdge } = resolved
  const isHotEdge = (from: string, to: string): boolean =>
    Boolean(hotEdge && hotEdge.from === from && hotEdge.to === to)

  return (
    <div className="w-full overflow-x-auto">
      <svg
        data-testid="motion-diagram"
        viewBox="0 0 1100 680"
        className="mx-auto block h-auto w-full max-w-full"
        role="group"
        aria-label={t("components.novelD.pipelineMotionSvg.diagramAriaLabel")}
      >
        {TRUNK_ORDER.map(([from, to], index) => {
          const hot = isHotEdge(from, to)
          const d = trunkPath(from, to)
          return (
            <g key={`${from}->${to}`}>
              <path
                d={d}
                fill="none"
                stroke={hot ? "var(--info, #38bdf8)" : "var(--border)"}
                strokeWidth={hot ? 2.5 : 1.5}
                data-testid={`motion-edge-${index}`}
                data-hot={hot ? "true" : "false"}
                className={hot ? "motion-glow" : undefined}
              />
              {hot && !reducedMotion ? (
                <circle r="4" fill="var(--info, #38bdf8)" className="motion-pulse-dot">
                  <animateMotion dur="1.2s" repeatCount="indefinite" path={d} />
                </circle>
              ) : null}
            </g>
          )
        })}

        {REWORK_EDGES.map((edge) => (
          <ReworkEdgeGroup
            key={`${edge.from}-${edge.to}`}
            from={edge.from}
            to={edge.to}
            count={resolved.reworkCounts[`${edge.from}->${edge.to}`] ?? 0}
            reducedMotion={reducedMotion}
          />
        ))}

        {resolved.nodes.map((node) => (
          <InteractiveNode
            key={node.id}
            node={node}
            highlighted={selectedNodeId === node.id || focusedStage === node.id}
            onSelect={onSelectNode}
          />
        ))}

        {resolved.externals.map((node) => (
          <ExternalDepNode
            key={node.id}
            node={node}
            tos={node.id === "knowledge-base" ? ["evidence", "chapter-plan"] : ["draft"]}
            highlighted={selectedNodeId === node.id || focusedStage === node.id}
            onSelect={onSelectNode}
          />
        ))}

        <TopologyAnnotations resolved={resolved} reducedMotion={reducedMotion} />
      </svg>
    </div>
  )
}
