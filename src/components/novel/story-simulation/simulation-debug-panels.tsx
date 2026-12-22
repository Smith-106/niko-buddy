import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import { useStorySimulationStore } from "@/stores/story-simulation-store";
import { actionTypePhrase, actionTypePhraseOnly, actionTypeShortLabel } from "@/lib/novel/director"
import type { SimulationDebugTrace, StoryFramework, TimelineEvent } from "@/lib/novel/director"
import { RumorPropagationPanel } from "./rumor-propagation-panel";
import { ClueTimelinePanel } from "./detective-board-panel";
import { BranchManagerPanel } from "./branch-manager-panel";
import { MultiPovMeshPanel } from "./multi-pov-mesh-panel";
import { Button } from "@/components/ui/button";

export const PROGRESS_PHASES = [
  "extracting",
  "framework-generating",
  "simulating",
  "report-generating",
  "draft-generating",
] as const;

const STREAM_VIEW_TABS = [
  { id: "timeline", labelKey: "components.storySim.debugPanels.tabTimeline" },
  { id: "overview", labelKey: "components.storySim.debugPanels.tabOverview" },
  { id: "rumors", labelKey: "components.storySim.debugPanels.tabRumors" },
  { id: "clues", labelKey: "components.storySim.debugPanels.tabClues" },
  { id: "branches", labelKey: "components.storySim.debugPanels.tabBranches" },
  { id: "multi-pov-mesh", labelKey: "components.storySim.debugPanels.tabMultiPovMesh" },
] as const

type StreamViewId = (typeof STREAM_VIEW_TABS)[number]["id"]

function resolvePhaseLabel(phase: string | undefined, t: ReturnType<typeof useTranslation>["t"]): string {
  const map: Record<string, string> = {
    起: t("storySimulation.phaseQi"),
    承: t("storySimulation.phaseChen"),
    转: t("storySimulation.phaseZhuan"),
    合: t("storySimulation.phaseHe"),
  }
  return phase ? (map[phase] || phase) : t("storySimulation.phaseQi")
}

function SimulatingTimelineStreamTab(props: {
  events: TimelineEvent[]
  actors: string[]
  actionTypes: string[]
  filterActor: string
  filterType: string
  setFilterActor: (v: string) => void
  setFilterType: (v: string) => void
  groupedEvents: Array<{ nodeIndex: number; nodeInfo?: { title: string; phase: string }; events: TimelineEvent[] }>
  collapsedNodes: Set<number>
  toggleNode: (idx: number) => void
  expandAll: () => void
  collapseAll: () => void
  totalFiltered: number
  logRef: React.RefObject<HTMLDivElement | null>
  onInterviewAgent?: (agentId: string, agentName: string) => void
}) {
  const { t } = useTranslation()
  const {
    events, actors, actionTypes, filterActor, filterType, setFilterActor, setFilterType,
    groupedEvents, collapsedNodes, toggleNode, expandAll, collapseAll, totalFiltered, logRef, onInterviewAgent,
  } = props
  return (
    <>
      {events.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted-foreground">{t("storySimulation.filterLabel")}</span>
          <select value={filterActor} onChange={(e) => setFilterActor(e.target.value)} className="h-7 rounded border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring">
            <option value="all">{t("storySimulation.allCharacters")}</option>
            {actors.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
          <select value={filterType} onChange={(e) => setFilterType(e.target.value)} className="h-7 rounded border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring">
            <option value="all">{t("storySimulation.allActions")}</option>
            {actionTypes.map((type) => <option key={type} value={type}>{actionTypeShortLabel(type)}</option>)}
          </select>
          {(filterActor !== "all" || filterType !== "all") && (
            <button type="button" className="text-xs text-primary hover:underline" onClick={() => { setFilterActor("all"); setFilterType("all") }}>
              {t("components.storySim.debugPanels.clearFilter")}
            </button>
          )}
          <div className="ml-auto flex items-center gap-1">
            <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={expandAll}>{t("storySimulation.expandAll")}</button>
            <span className="text-muted-foreground">|</span>
            <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={collapseAll}>{t("storySimulation.collapseAll")}</button>
            <span className="ml-2 text-muted-foreground">{t("components.storySim.debugPanels.showingCount", { filtered: totalFiltered, total: events.length })}</span>
          </div>
        </div>
      )}
      <div ref={logRef} className="min-h-0 flex-1 overflow-y-auto rounded-lg border bg-muted/30 p-3 text-sm">
        {groupedEvents.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted-foreground">
            {events.length === 0 ? t("storySimulation.waitForActions") : t("storySimulation.noMatchingEvents")}
          </div>
        ) : (
          <div className="space-y-3">
            {groupedEvents.map(({ nodeIndex, nodeInfo, events: nodeEvents }) => {
              const isCollapsed = collapsedNodes.has(nodeIndex)
              const nodeTitle = nodeInfo?.title || t("storySimulation.nodeTitle", { index: nodeIndex + 1 })
              return (
                <div key={nodeIndex} className="rounded-md border bg-background/50">
                  <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent/50" onClick={() => toggleNode(nodeIndex)}>
                    {isCollapsed ? <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />}
                    <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">{resolvePhaseLabel(nodeInfo?.phase, t)}</span>
                    <span className="text-sm font-medium">{t("storySimulation.nodeWithTitle", { index: nodeIndex + 1, title: nodeTitle })}</span>
                    <span className="ml-auto text-xs text-muted-foreground">{t("components.storySim.debugPanels.nodeEventCount", { count: nodeEvents.length })}</span>
                  </button>
                  {!isCollapsed && (
                    <div className="space-y-1.5 border-t px-3 py-2">
                      {nodeEvents.map((ev) => (
                        <div key={ev.id} className="leading-relaxed">
                          <span className="mr-1 rounded bg-muted px-1 py-0.5 text-xs text-muted-foreground">R{ev.round + 1}</span>
                          {onInterviewAgent ? (
                            <button type="button" className="font-medium text-primary hover:underline" onClick={() => onInterviewAgent(ev.actorId, ev.actorName)}>{ev.actorName}</button>
                          ) : (
                            <span className="font-medium">{ev.actorName}</span>
                          )}
                          <span className="text-muted-foreground">
                            {" "}
                            {ev.targetName && ev.targetId && onInterviewAgent ? (
                              <>
                                {actionTypePhraseOnly(ev.actionType)}{" "}
                                <button type="button" className="text-primary hover:underline" onClick={() => onInterviewAgent(ev.targetId!, ev.targetName!)}>{ev.targetName}</button>：
                              </>
                            ) : (
                              <>{actionTypePhrase(ev.actionType, ev.targetName)}：</>
                            )}
                          </span>
                          <span>{ev.content}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </>
  )
}

/** 仿真中面板：进度条 + 实时时间线事件流（按节点分组折叠，带筛选）。 */
export function SimulatingTimelinePanel(props: {
  progress: number
  label: string
  events: TimelineEvent[]
  debugTraces: SimulationDebugTrace[]
  framework?: StoryFramework | null
  onInterviewAgent?: (agentId: string, agentName: string) => void
  onCancel?: () => void
  cancelling?: boolean
  branches: import("@/lib/novel/story-simulation/types").SimulationBranch[]
  activeBranchId: string | null
  compareBranchIds: string[]
  isCompareMode: boolean
  onSaveBranch: (name: string) => void
  onDeleteBranch: (id: string) => void
  onRenameBranch: (id: string, name: string) => void
  onSwitchBranch: (id: string) => void
  onToggleCompareBranch: (branchId: string) => void
  onSetCompareMode: (enabled: boolean) => void
  onClearCompareSelection: () => void
}) {
  const { progress, label, events, debugTraces, framework, onInterviewAgent, onCancel, cancelling } = props
  const { t } = useTranslation()
  const clamped = Math.min(100, Math.max(0, progress))
  const logRef = useRef<HTMLDivElement | null>(null)
  const [activeStreamView, setActiveStreamView] = useState<StreamViewId>("timeline")
  const currentRumors = useStorySimulationStore((s) => s.currentRumors)
  const currentAgents = useStorySimulationStore((s) => s.currentAgents)
  const timelineEvents = useStorySimulationStore((s) => s.timelineEvents)
  const [filterActor, setFilterActor] = useState<string>("all")
  const [filterType, setFilterType] = useState<string>("all")
  const [collapsedNodes, setCollapsedNodes] = useState<Set<number>>(new Set())

  const actors = useMemo(() => Array.from(new Set(events.map((e) => e.actorName))).sort(), [events])
  const actionTypes = useMemo(() => Array.from(new Set(events.map((e) => e.actionType))).sort(), [events])
  const nodeMap = useMemo(() => {
    const map = new Map<number, { title: string; phase: string }>()
    if (framework) for (const node of framework.nodes) map.set(node.index, { title: node.title, phase: node.phase })
    return map
  }, [framework])

  const groupedEvents = useMemo(() => {
    const filtered = events.filter((e) => (filterActor === "all" || e.actorName === filterActor) && (filterType === "all" || e.actionType === filterType))
    const groups = new Map<number, TimelineEvent[]>()
    for (const ev of filtered) {
      if (!groups.has(ev.nodeIndex)) groups.set(ev.nodeIndex, [])
      groups.get(ev.nodeIndex)!.push(ev)
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a - b).map(([nodeIndex, evs]) => ({ nodeIndex, nodeInfo: nodeMap.get(nodeIndex), events: evs }))
  }, [events, filterActor, filterType, nodeMap])

  const totalFiltered = groupedEvents.reduce((sum, g) => sum + g.events.length, 0)
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight }, [totalFiltered])

  const toggleNode = (idx: number) => {
    setCollapsedNodes((prev) => { const next = new Set(prev); if (next.has(idx)) next.delete(idx); else next.add(idx); return next })
  }
  const expandAll = () => setCollapsedNodes(new Set())
  const collapseAll = () => setCollapsedNodes(new Set(groupedEvents.map((g) => g.nodeIndex)))

  return (
    <div className="flex min-h-0 flex-1 flex-col p-6">
      <div className="mb-4 flex flex-col items-center gap-2">
        <div className="text-base font-medium">{label}</div>
        <div className="h-2 w-64 max-w-full overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${clamped}%` }} />
        </div>
        <div className="flex items-center gap-3">
          <div className="text-xs text-muted-foreground">{clamped}%</div>
          {onCancel && (
            <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={cancelling} className="h-7 text-xs">
              {cancelling ? t("storySimulation.cancelling") : t("components.storySim.debugPanels.cancelSimulation")}
            </Button>
          )}
        </div>
      </div>

      <div className="mb-3 flex justify-center">
        <div className="inline-flex flex-wrap rounded-md border bg-muted/40 p-0.5 text-xs">
          {STREAM_VIEW_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`rounded px-3 py-1.5 ${activeStreamView === tab.id ? "bg-background text-foreground elevation-1" : "text-muted-foreground hover:text-foreground"}`}
              onClick={() => setActiveStreamView(tab.id)}
            >
              {t(tab.labelKey)}
            </button>
          ))}
        </div>
      </div>

      {activeStreamView === "timeline" ? (
        <SimulatingTimelineStreamTab
          events={events} actors={actors} actionTypes={actionTypes}
          filterActor={filterActor} filterType={filterType} setFilterActor={setFilterActor} setFilterType={setFilterType}
          groupedEvents={groupedEvents} collapsedNodes={collapsedNodes} toggleNode={toggleNode}
          expandAll={expandAll} collapseAll={collapseAll} totalFiltered={totalFiltered}
          logRef={logRef} onInterviewAgent={onInterviewAgent}
        />
      ) : activeStreamView === "overview" ? (
        <div className="min-h-0 flex-1 overflow-hidden"><ProcessDebugPanel debugTraces={debugTraces} /></div>
      ) : activeStreamView === "rumors" ? (
        <div className="min-h-0 flex-1 overflow-hidden"><RumorPropagationPanel rumors={currentRumors} agents={currentAgents} events={timelineEvents} /></div>
      ) : activeStreamView === "clues" ? (
        <div className="min-h-0 flex-1 overflow-hidden"><ClueTimelinePanel agents={currentAgents} rumors={currentRumors} events={timelineEvents} /></div>
      ) : activeStreamView === "branches" ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <BranchManagerPanel
            branches={props.branches} activeBranchId={props.activeBranchId} compareBranchIds={props.compareBranchIds}
            isCompareMode={props.isCompareMode} onSaveBranch={props.onSaveBranch} onDeleteBranch={props.onDeleteBranch}
            onRenameBranch={props.onRenameBranch} onSwitchBranch={props.onSwitchBranch}
            onToggleCompareBranch={props.onToggleCompareBranch} onSetCompareMode={props.onSetCompareMode}
            onClearCompareSelection={props.onClearCompareSelection}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-hidden"><MultiPovMeshPanel agents={currentAgents} events={timelineEvents} /></div>
      )}
    </div>
  )
}

export function ProcessDebugPanel({
  debugTraces,
}: {
  debugTraces: SimulationDebugTrace[];
}) {
  const { t } = useTranslation()
  const latestTrace = debugTraces[debugTraces.length - 1];
  const displayTraces = debugTraces.slice(-50).reverse();

  if (!latestTrace) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
        {t("components.storySim.debugPanels.waitingTraceData")}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="h-full overflow-y-auto p-3 text-sm">
        <div className="mb-3 grid grid-cols-2 gap-2 md:grid-cols-4">
          <DebugStat
            label={t("storySimulation.statAllAgents")}
            value={latestTrace.blackboard.allAgentCount}
          />
          <DebugStat
            label={t("storySimulation.statActiveAgents")}
            value={latestTrace.blackboard.activeAgentCount}
          />
          <DebugStat
            label={t("storySimulation.statTotalEvents")}
            value={latestTrace.blackboard.totalEventCount}
          />
          <DebugStat
            label={t("storySimulation.statPublicEvents")}
            value={latestTrace.blackboard.publicEventCount}
          />
        </div>

        {latestTrace.blackboard.allAgentCount === 0 && (
          <div className="mb-3 rounded-md border border-warning/45 bg-warning/15 p-3 text-xs text-warning-foreground">
            <div className="mb-1 font-medium">{t("storySimulation.noAgentsWarnTitle")}</div>
            <div className="text-warning-foreground">
              {t("storySimulation.noAgentsWarnBody")}
            </div>
          </div>
        )}

        <div className="space-y-3">
          {displayTraces.map((trace) => (
            <div
              key={trace.id}
              className="rounded-md border bg-background/70 p-3"
            >
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                  {trace.type === "round-plan" ? t("storySimulation.traceRoundPlan") : t("components.storySim.debugPanels.traceEventWrite")}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t("storySimulation.nodeWithTitle", { index: trace.nodeIndex + 1, title: trace.nodeTitle })}
                </span>
                <span className="text-xs text-muted-foreground">
                  R{trace.round + 1}
                </span>
                {trace.strategy && (
                  <span className="text-xs text-muted-foreground">
                    {t("components.storySim.debugPanels.strategyLabel", {
                      value: trace.strategy === "all-agents"
                        ? t("storySimulation.strategyAll")
                        : trace.strategy === "subset"
                          ? t("storySimulation.strategySubset")
                          : t("storySimulation.strategyNone"),
                    })}
                  </span>
                )}
              </div>

              <div className="mb-2 grid gap-2 md:grid-cols-2">
                <DebugAgentList
                  title={t("storySimulation.candidateAgents")}
                  agents={trace.candidateAgents}
                />
                <DebugAgentList
                  title={t("storySimulation.actingAgents")}
                  agents={trace.selectedAgents}
                />
              </div>

              {trace.latestEvent && (
                <div className="mb-2 rounded border bg-muted/30 px-2 py-1.5 text-xs">
                  <span className="font-medium">{t("storySimulation.latestEvent")}</span>
                  <span className="text-muted-foreground">
                    {trace.latestEvent.actorName} /{" "}
                    {actionTypeShortLabel(trace.latestEvent.actionType)}
                  </span>
                  <span>：{trace.latestEvent.content}</span>
                </div>
              )}

              <div className="rounded border bg-muted/20 p-2">
                <div className="mb-1 text-xs font-medium">
                  {t("components.storySim.debugPanels.blackboardVisibleEvents")}
                </div>
                <div className="grid gap-1 md:grid-cols-2">
                  {trace.visibilityByAgent.map((agent) => (
                    <div
                      key={agent.agentId}
                      className="text-xs text-muted-foreground"
                    >
                      <span className="font-medium text-foreground">
                        {agent.agentName}
                      </span>
                      <span>{" "}{t("components.storySim.debugPanels.agentVisibleEventCount", { count: agent.visibleEventCount ?? 0 })}</span>
                      {agent.recentEvents && agent.recentEvents.length > 0 && (
                        <div className="mt-0.5 flex max-h-12 flex-wrap gap-1 overflow-y-auto">
                          {agent.recentEvents.map((event) => (
                            <span
                              key={event.id}
                              title={event.id}
                              className="inline-flex max-w-[160px] items-center truncate rounded-full border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground"
                            >
                              {event.id}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function DebugStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-md border bg-background/70 px-3 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-lg font-semibold">{value}</div>
    </div>
  );
}

export function DebugAgentList({
  title,
  agents,
}: {
  title: string;
  agents: SimulationDebugTrace["candidateAgents"];
}) {
  const { t } = useTranslation()
  return (
    <div className="rounded border bg-muted/20 p-2">
      <div className="mb-1 text-xs font-medium">{title}</div>
      <div className="flex flex-wrap gap-1">
        {agents.length === 0 ? (
          <span className="text-xs text-muted-foreground">{t("storySimulation.none")}</span>
        ) : (
          agents.map((agent) => (
            <span
              key={`${title}-${agent.agentId}`}
              className="max-w-[120px] truncate rounded bg-background px-1.5 py-0.5 text-xs text-muted-foreground"
              title={agent.reason}
            >
              {agent.agentName}
            </span>
          ))
        )}
      </div>
    </div>
  );
}
