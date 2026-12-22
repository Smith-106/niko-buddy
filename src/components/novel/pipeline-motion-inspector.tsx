import { useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUpRight, X } from "lucide-react"
import type { MotionNodeDetail, MotionNodeProjection, PipelineMotionProjection } from "@/lib/novel/control-plane"
import { PIPELINE_TO_HEATMAP_STAGE } from "./use-pipeline-replay"

const STAGE_CAPSULES: ReadonlyArray<{ id: string; labelKey: string }> = [
  { id: "goal", labelKey: "components.novelD.pipelineMotionInspector.stageGoal" },
  { id: "evidence", labelKey: "components.novelD.pipelineMotionInspector.stageEvidence" },
  { id: "outline", labelKey: "components.novelD.pipelineMotionInspector.stageOutline" },
  { id: "chapter-plan", labelKey: "components.novelD.pipelineMotionInspector.stageChapterPlan" },
  { id: "draft", labelKey: "components.novelD.pipelineMotionInspector.stageDraft" },
  { id: "self-gate", labelKey: "components.novelD.pipelineMotionInspector.stageSelfGate" },
  { id: "review", labelKey: "components.novelD.pipelineMotionInspector.stageReview" },
  { id: "review-gate", labelKey: "components.novelD.pipelineMotionInspector.stageReviewGate" },
  { id: "revise", labelKey: "components.novelD.pipelineMotionInspector.stageRevise" },
  { id: "ingest", labelKey: "components.novelD.pipelineMotionInspector.stageIngest" },
  { id: "deliver", labelKey: "components.novelD.pipelineMotionInspector.stageDeliver" },
  { id: "reflow", labelKey: "components.novelD.pipelineMotionInspector.stageReflow" },
  { id: "retrospective", labelKey: "components.novelD.pipelineMotionInspector.stageRetrospective" },
]

function logToneColor(tone: string): string {
  return tone === "error"
    ? "var(--destructive, #f87171)"
    : tone === "rework"
      ? "var(--warning-foreground, var(--warning, #f59e0b))"
      : tone === "pass"
        ? "var(--success, #34d399)"
        : "var(--muted-foreground)"
}

function phaseGroupKey(label: string): string {
  if (/retriev|evidence|取证|goal|目标/.test(label)) return "components.novelD.pipelineMotionInspector.phaseOpening"
  if (/generat|draft|outline|plan|正文|大纲|章纲|生成/.test(label)) return "components.novelD.pipelineMotionInspector.phaseDispatch"
  if (/gate|review|critic|revise|返修|审/.test(label)) return "components.novelD.pipelineMotionInspector.phaseReview"
  return "components.novelD.pipelineMotionInspector.phaseFinish"
}

function NodeDetailCard({
  node,
  detail,
  onClose,
  onJumpToHeatmap,
}: {
  node: MotionNodeProjection
  detail?: MotionNodeDetail
  onClose: () => void
  onJumpToHeatmap?: (atlasStageId: string) => void
}) {
  const { t } = useTranslation()
  const atlasStageId = PIPELINE_TO_HEATMAP_STAGE[node.id] ?? "support"

  return (
    <div
      data-testid="motion-node-inspector"
      className="mt-2 rounded border border-border bg-muted/30 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-foreground">{node.label}</span>
          <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
            {node.id} · {node.state}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {onJumpToHeatmap ? (
            <button
              type="button"
              data-testid="motion-inspector-jump"
              onClick={() => onJumpToHeatmap(atlasStageId)}
              className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-foreground hover:bg-muted"
            >
              <ArrowUpRight className="h-3 w-3" />
              <span>{t("pipelineMotion.jumpToHeatmap")}</span>
            </button>
          ) : null}
          <button
            type="button"
            aria-label={t("pipelineMotion.closeInspector")}
            onClick={onClose}
            className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="mt-1.5 flex flex-wrap gap-3 text-muted-foreground">
        <span>
          {t("pipelineMotion.nodeEventsCount", {
            count: detail?.eventCount ?? 0,
          })}
        </span>
        <span>
          {t("pipelineMotion.nodeErrorsCount", {
            count: detail?.errorCount ?? 0,
          })}
        </span>
        {detail && detail.chapters.length > 0 ? (
          <span>
            {t("pipelineMotion.nodeChapters", {
              chapters: detail.chapters
                .map((c) => t("pipelineMotion.chapterOption", { chapter: c }))
                .join(", "),
            })}
          </span>
        ) : null}
        {detail && detail.actors.length > 0 ? (
          <span>
            {t("pipelineMotion.nodeActors", {
              actors: detail.actors.join(", "),
            })}
          </span>
        ) : null}
      </div>

      {detail?.lastDetail ? (
        <p className="mt-1 truncate text-muted-foreground">
          {detail.lastTs ? `${detail.lastTs} · ` : ""}
          {detail.lastDetail}
        </p>
      ) : null}
    </div>
  )
}

export interface PipelineMotionInspectorProps {
  readonly resolved: PipelineMotionProjection
  readonly selectedNode: MotionNodeProjection | null
  readonly onClearSelection: () => void
  readonly onJumpToHeatmap?: (atlasStageId: string) => void
}

export function PipelineMotionInspector({
  resolved,
  selectedNode,
  onClearSelection,
  onJumpToHeatmap,
}: PipelineMotionInspectorProps) {
  const { t } = useTranslation()
  const [logExpanded, setLogExpanded] = useState(false)

  const currentNode =
    [...resolved.nodes, ...resolved.externals].find((node) => node.state === "current") ?? null
  const lastLog = resolved.log.length > 0 ? resolved.log[resolved.log.length - 1] : null
  const visibleLog = logExpanded ? resolved.log : resolved.log.slice(-8)

  return (
    <>
      {selectedNode ? (
        <NodeDetailCard
          node={selectedNode}
          detail={resolved.nodeDetails?.[selectedNode.id]}
          onClose={onClearSelection}
          onJumpToHeatmap={onJumpToHeatmap}
        />
      ) : null}

      <div className="mt-2 border-t border-border pt-2">
        <div className="mb-1 flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">session log</p>
          {resolved.log.length > 8 ? (
            <button
              type="button"
              data-testid="motion-log-expand"
              onClick={() => setLogExpanded((prev) => !prev)}
              className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {logExpanded
                ? t("pipelineMotion.collapseLog")
                : t("pipelineMotion.expandLog", {
                  count: resolved.log.length,
                })}
            </button>
          ) : null}
        </div>

        {resolved.log.length === 0 ? (
          <p data-testid="motion-log-empty" className="text-xs text-muted-foreground">
            {t("components.novelD.pipelineMotionInspector.logEmpty")}
          </p>
        ) : (
          <ul
            data-testid="motion-log"
            className="max-h-36 space-y-0.5 overflow-y-auto rounded border border-border/60 bg-muted/40 p-2 text-xs"
          >
            {visibleLog.map((entry, index) => (
              <li key={`${entry.ts}-${index}`} className="flex items-center gap-2">
                <span className="shrink-0 text-muted-foreground tabular-nums">{entry.ts}</span>
                <span
                  className="shrink-0 rounded border px-1"
                  style={{ color: logToneColor(entry.tone), borderColor: logToneColor(entry.tone) }}
                >
                  {entry.tone}
                </span>
                <span className="truncate" style={{ color: logToneColor(entry.tone) }}>
                  {entry.label}
                </span>
                <span className="ml-auto shrink-0 text-kind-slate">{t(phaseGroupKey(entry.label))}</span>
              </li>
            ))}
          </ul>
        )}

        <div
          data-testid="motion-status"
          className="mt-1 flex flex-wrap items-center gap-1.5 rounded border border-border/60 bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground"
        >
          <span className="text-success-foreground">$</span>
          <span className="text-kind-slate">niko-buddy pipeline --live</span>
          <span className="text-kind-slate">|</span>
          <span className="text-muted-foreground">{t("components.novelD.pipelineMotionInspector.stagePrefix")}</span>
          {STAGE_CAPSULES.map((cap) => {
            const active = currentNode?.id === cap.id
            return (
              <span
                key={cap.id}
                data-stage={cap.id}
                data-active={active ? "true" : "false"}
                className={
                  active
                    ? "rounded border border-info/40 bg-info/12 px-1 text-info-foreground"
                    : "rounded border border-border px-1 text-muted-foreground"
                }
              >
                [{t(cap.labelKey)}]
              </span>
            )
          })}
          <span className="ml-auto text-muted-foreground">
            {currentNode ? (
              <>
                {t("components.novelD.pipelineMotionInspector.currentPath", { label: currentNode.label })}
                {lastLog ? ` · ${lastLog.label}` : ""}
              </>
            ) : (
              <>
                {t("components.novelD.pipelineMotionInspector.idle")}
                {lastLog ? t("components.novelD.pipelineMotionInspector.lastLogSuffix", { label: lastLog.label }) : ""}
              </>
            )}
          </span>
        </div>
      </div>
    </>
  )
}
