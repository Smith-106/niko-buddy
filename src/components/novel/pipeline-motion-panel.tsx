// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * pipeline-motion-panel.tsx — 「管线动态」面板（只读，拓扑大屏 + 检视台）。
 *
 * 诚实口径（死守契约）：零事件且未开回放/演示时显示空态；
 * 返工计数为 0 的边画虚线，不画红；统计条全部来自事件计数。
 */

import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Activity } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import type { PipelineMotionInput, PipelineMotionProjection } from "@/lib/novel/control-plane"
import {
  usePipelineReplay,
  type MorphBranchId,
  type PipelineRouteId,
} from "./use-pipeline-replay"
import { PipelineMotionControls } from "./pipeline-motion-controls"
import { PipelineMotionSvg } from "./pipeline-motion-svg"
import { PipelineMotionInspector } from "./pipeline-motion-inspector"

export interface PipelineMotionPanelProps {
  /** 注入投影结果（测试可替换）。 */
  readonly projection?: PipelineMotionProjection
  /** 注入输入（未给 projection 时用于计算）。 */
  readonly input?: PipelineMotionInput
  readonly projectPath?: string
  readonly embedded?: boolean
  readonly isLivePolling?: boolean
  readonly onRefresh?: () => void
  readonly focusedStage?: string | null
  readonly onClearFocus?: () => void
  readonly onJumpToHeatmap?: (atlasStageId: string) => void
}

export function PipelineMotionPanel({
  projection,
  input,
  embedded = false,
  isLivePolling = false,
  onRefresh,
  focusedStage,
  onClearFocus,
  onJumpToHeatmap,
}: PipelineMotionPanelProps) {
  const { t } = useTranslation()
  const [route, setRoute] = useState<PipelineRouteId>("A")
  const [morph, setMorph] = useState<MorphBranchId>("morph-chapter")
  const [chapterId, setChapterId] = useState<number | null>(null)
  const [authoritativeOnly, setAuthoritativeOnly] = useState(false)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)

  const {
    resolved,
    replaying,
    showingDemo,
    finished,
    mode,
    isEmpty,
    availableChapterIds,
    toggleReplay,
  } = usePipelineReplay({
    projection,
    input,
    chapterId,
    authoritativeOnly,
    isLivePolling,
  })

  const effectiveNodeId = selectedNodeId ?? focusedStage ?? null
  const selectedNode =
    effectiveNodeId
      ? [...resolved.nodes, ...resolved.externals].find((n) => n.id === effectiveNodeId) ?? null
      : null

  return (
    <section
      data-testid="pipeline-motion-panel"
      className={
        embedded
          ? "rounded-md border border-border bg-card p-3 font-mono text-foreground"
          : "flex min-h-0 flex-1 flex-col rounded-md border border-border bg-card p-3 font-mono text-foreground"
      }
    >
      <style>
        {`.motion-glow{filter:drop-shadow(0 0 6px color-mix(in oklch,var(--info,#38bdf8) 65%,transparent))}.motion-glow-red{filter:drop-shadow(0 0 6px rgba(248,81,73,.75))}.motion-glow-amber{filter:drop-shadow(0 0 6px color-mix(in oklch,var(--warning,#f59e0b) 60%,transparent))}.motion-pulse-dot{filter:drop-shadow(0 0 6px currentColor)}.motion-node-focus:focus-visible{outline:2px solid var(--ring,var(--accent));outline-offset:3px}`}
      </style>

      <PipelineMotionControls
        counts={resolved.counts}
        mode={mode}
        replaying={replaying}
        showingDemo={showingDemo}
        finished={finished}
        onToggleReplay={toggleReplay}
        onRefresh={onRefresh}
        chapterIds={availableChapterIds}
        chapterId={chapterId}
        onChapterChange={setChapterId}
        authoritativeOnly={authoritativeOnly}
        onAuthoritativeChange={setAuthoritativeOnly}
        route={route}
        onRouteChange={setRoute}
        morph={morph}
        onMorphChange={setMorph}
      />

      {isEmpty ? (
        <EditorialEmptyState
          testId="motion-empty"
          surface="plain"
          className={embedded ? "min-h-[160px]" : "min-h-[220px] flex-1"}
          icon={<Activity className="h-5 w-5" />}
          description={t("pipelineMotion.emptyNotice")}
        />
      ) : (
        <PipelineMotionSvg
          resolved={resolved}
          selectedNodeId={selectedNodeId}
          focusedStage={focusedStage}
          onSelectNode={(id) => {
            const next = effectiveNodeId === id ? null : id
            setSelectedNodeId(next)
            if (focusedStage) onClearFocus?.()
          }}
        />
      )}

      <PipelineMotionInspector
        resolved={resolved}
        selectedNode={selectedNode}
        onClearSelection={() => {
          setSelectedNodeId(null)
          onClearFocus?.()
        }}
        onJumpToHeatmap={onJumpToHeatmap}
      />
    </section>
  )
}
