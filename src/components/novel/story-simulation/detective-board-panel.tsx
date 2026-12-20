import { useState, useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Eye, EyeOff, Filter, MessageSquare, Zap, Clock } from "lucide-react"
import { actionTypeShortLabel } from "@/lib/novel/director"
import type { RumorEvent, NovelAgent, TimelineEvent } from "@/lib/novel/director"

interface ClueTimelinePanelProps {
  agents: Map<string, NovelAgent>
  rumors: RumorEvent[]
  events: TimelineEvent[]
}

type ClueType = "event" | "rumor"
type FilterAgent = "all" | string

interface ClueItem {
  id: string
  type: ClueType
  nodeIndex: number
  round: number
  timestamp: number
  title: string
  content: string
  actorName?: string
  targetName?: string
  knowAgents: string[]
  unknowAgents: string[]
  isSecret: boolean
}

function buildClueItems(
  agents: Map<string, NovelAgent>,
  agentList: NovelAgent[],
  events: TimelineEvent[],
  rumors: RumorEvent[],
  t: ReturnType<typeof useTranslation>["t"],
): ClueItem[] {
  const allAgentIds = agentList.map((a) => a.characterId)
  const eventClues: ClueItem[] = events
    .filter((e) => e.content && e.content.trim())
    .map((e) => {
      const knowAgents = e.observableBy || []
      const isPublic = knowAgents.length === allAgentIds.length
      return {
        id: `ev_${e.id}`, type: "event", nodeIndex: e.nodeIndex, round: e.round,
        timestamp: new Date(e.timestamp).getTime(), title: actionTypeShortLabel(e.actionType),
        content: e.content, actorName: e.actorName, targetName: e.targetName, knowAgents,
        unknowAgents: allAgentIds.filter((id) => !knowAgents.includes(id)),
        isSecret: !isPublic && knowAgents.length <= 2,
      }
    })
  const rumorClues: ClueItem[] = rumors.map((r) => {
    const knowAgents = r.observableBy || []
    const spreaderName = r.spreadBy ? agents.get(r.spreadBy)?.name : null
    const sourceName = r.sourceId ? agents.get(r.sourceId)?.name : null
    return {
      id: `rumor_${r.id}`, type: "rumor", nodeIndex: r.nodeIndex, round: r.round,
      timestamp: new Date(r.timestamp).getTime(),
      title: sourceName ? t("storySimulation.rumorSourcedFrom", { name: sourceName }) : t("storySimulation.rumor"),
      content: r.content, actorName: spreaderName || sourceName || undefined, knowAgents,
      unknowAgents: allAgentIds.filter((id) => !knowAgents.includes(id)),
      isSecret: knowAgents.length <= 2,
    }
  })
  return [...eventClues, ...rumorClues].sort((a, b) =>
    a.nodeIndex !== b.nodeIndex ? a.nodeIndex - b.nodeIndex : a.round !== b.round ? a.round - b.round : a.timestamp - b.timestamp,
  )
}

function ClueFilterBar({
  filterType, setFilterType, filterAgent, setFilterAgent, filterNode, setFilterNode,
  showOnlyUnknown, setShowOnlyUnknown, agentList, nodeList, totalCount,
}: {
  filterType: "all" | ClueType
  setFilterType: (v: "all" | ClueType) => void
  filterAgent: FilterAgent
  setFilterAgent: (v: FilterAgent) => void
  filterNode: "all" | number
  setFilterNode: (v: "all" | number) => void
  showOnlyUnknown: boolean
  setShowOnlyUnknown: (v: boolean) => void
  agentList: NovelAgent[]
  nodeList: number[]
  totalCount: number
}) {
  const { t } = useTranslation()
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b p-2 text-xs">
      <div className="flex items-center gap-1 text-muted-foreground">
        <Filter className="h-3.5 w-3.5 shrink-0" /><span>{t("storySimulation.filter")}</span>
      </div>
      <div className="inline-flex rounded-md border bg-muted/40 p-0.5">
        <button type="button" className={`rounded px-2 py-1 ${filterType === "all" ? "bg-background elevation-1" : "text-muted-foreground hover:text-foreground"}`} onClick={() => setFilterType("all")}>
          {t("storySimulation.all")}
        </button>
        <button type="button" className={`flex items-center gap-1 rounded px-2 py-1 ${filterType === "event" ? "bg-background elevation-1" : "text-muted-foreground hover:text-foreground"}`} onClick={() => setFilterType("event")}>
          <Zap className="h-3 w-3 shrink-0" />{t("storySimulation.eventType")}
        </button>
        <button type="button" className={`flex items-center gap-1 rounded px-2 py-1 ${filterType === "rumor" ? "bg-background elevation-1" : "text-muted-foreground hover:text-foreground"}`} onClick={() => setFilterType("rumor")}>
          <MessageSquare className="h-3 w-3 shrink-0" />{t("storySimulation.rumor")}
        </button>
      </div>
      <select className="rounded border bg-background px-2 py-1 text-xs" value={filterAgent} onChange={(e) => setFilterAgent(e.target.value)}>
        <option value="all">{t("storySimulation.allCharacters")}</option>
        {agentList.map((a) => <option key={a.characterId} value={a.characterId}>{a.name}</option>)}
      </select>
      <select className="rounded border bg-background px-2 py-1 text-xs" value={filterNode === "all" ? "all" : String(filterNode)} onChange={(e) => setFilterNode(e.target.value === "all" ? "all" : Number(e.target.value))}>
        <option value="all">{t("storySimulation.allNodes")}</option>
        {nodeList.map((n) => <option key={n} value={n}>{t("storySimulation.nodeTitle", { index: n + 1 })}</option>)}
      </select>
      {filterAgent !== "all" && (
        <label className="flex items-center gap-1 text-muted-foreground">
          <input type="checkbox" checked={showOnlyUnknown} onChange={(e) => setShowOnlyUnknown(e.target.checked)} className="h-3 w-3" />
          {t("storySimulation.showOnlyUnknown")}
        </label>
      )}
      <div className="ml-auto text-xs text-muted-foreground">{t("storySimulation.totalClues", { count: totalCount })}</div>
    </div>
  )
}

function ClueTimelineCard({
  clue,
  agentCount,
  getAgentName,
}: {
  clue: ClueItem
  agentCount: number
  getAgentName: (id: string) => string
}) {
  const { t } = useTranslation()
  const info = clue.type === "event"
    ? { label: t("storySimulation.eventType"), icon: Zap, color: "border border-info/40 bg-info/15 text-info-foreground" }
    : { label: t("storySimulation.rumor"), icon: MessageSquare, color: "border border-warning/45 bg-warning/15 text-warning-foreground" }
  const Icon = info.icon
  return (
    <div className="relative rounded-md border bg-background/70 p-2.5 text-xs">
      <div className={`absolute -left-[7px] top-3 h-3 w-3 rounded-full border-2 border-background ${clue.isSecret ? "bg-warning" : "bg-primary"}`} />
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium ${info.color}`}>
          <Icon className="h-2.5 w-2.5 shrink-0" />{info.label}
        </span>
        <span className="text-xs text-muted-foreground">{t("storySimulation.roundLabel", { round: clue.round + 1 })}</span>
        {clue.isSecret && (
          <span className="inline-flex items-center gap-1 rounded bg-warning/10 px-1.5 py-0.5 text-xs font-medium text-warning-foreground">
            <EyeOff className="h-2.5 w-2.5 shrink-0" />{t("storySimulation.secret")}
          </span>
        )}
      </div>
      {clue.actorName && (
        <div className="mb-1 text-xs font-medium text-foreground">
          {clue.actorName}{clue.targetName && <> → {clue.targetName}</>}
        </div>
      )}
      <div className="mb-2 leading-relaxed text-foreground/90 break-words">{clue.content}</div>
      <div className="flex flex-wrap items-start gap-1.5 border-t pt-1.5">
        <Eye className="mt-0.5 h-3 w-3 shrink-0 text-success" />
        <div className="flex flex-wrap gap-1">
          {clue.knowAgents.length === 0 ? (
            <span className="text-xs text-muted-foreground">{t("storySimulation.knownByNone")}</span>
          ) : clue.knowAgents.length === agentCount ? (
            <span className="text-xs text-success-foreground">{t("storySimulation.knownByAll")}</span>
          ) : (
            clue.knowAgents.map((id) => (
              <span key={id} className="rounded bg-success/10 px-1.5 py-0.5 text-xs text-success-foreground">{getAgentName(id)}</span>
            ))
          )}
        </div>
      </div>
      {clue.unknowAgents.length > 0 && clue.unknowAgents.length < agentCount && (
        <div className="flex flex-wrap items-start gap-1.5 mt-1">
          <EyeOff className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
          <div className="flex flex-wrap gap-1">
            {clue.unknowAgents.slice(0, 5).map((id) => (
              <span key={id} className="rounded bg-muted/50 px-1.5 py-0.5 text-xs text-muted-foreground">{getAgentName(id)}</span>
            ))}
            {clue.unknowAgents.length > 5 && (
              <span className="text-xs text-muted-foreground">{t("storySimulation.morePeople", { count: clue.unknowAgents.length - 5 })}</span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function ClueTimelinePanel({ agents, rumors, events }: ClueTimelinePanelProps) {
  const { t } = useTranslation()
  const [filterType, setFilterType] = useState<"all" | ClueType>("all")
  const [filterAgent, setFilterAgent] = useState<FilterAgent>("all")
  const [filterNode, setFilterNode] = useState<"all" | number>("all")
  const [showOnlyUnknown, setShowOnlyUnknown] = useState(false)

  const agentList = useMemo(() => Array.from(agents.values()), [agents])
  const nodeList = useMemo(() => {
    const nodes = new Set<number>()
    events.forEach((e) => nodes.add(e.nodeIndex))
    rumors.forEach((r) => nodes.add(r.nodeIndex))
    return Array.from(nodes).sort((a, b) => a - b)
  }, [events, rumors])

  const clues = useMemo(() => buildClueItems(agents, agentList, events, rumors, t), [agents, agentList, events, rumors, t])
  const filteredClues = useMemo(() => clues.filter((clue) => {
    if (filterType !== "all" && clue.type !== filterType) return false
    if (filterNode !== "all" && clue.nodeIndex !== filterNode) return false
    if (filterAgent !== "all") {
      const knows = clue.knowAgents.includes(filterAgent)
      if (showOnlyUnknown ? knows : !knows) return false
    }
    return true
  }), [clues, filterType, filterAgent, filterNode, showOnlyUnknown])

  const groupedByNode = useMemo(() => {
    const groups = new Map<number, ClueItem[]>()
    for (const clue of filteredClues) {
      if (!groups.has(clue.nodeIndex)) groups.set(clue.nodeIndex, [])
      groups.get(clue.nodeIndex)!.push(clue)
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a - b)
  }, [filteredClues])

  const getAgentName = (id: string) => agents.get(id)?.name || id

  if (clues.length === 0) {
    return <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("storySimulation.noClueData")}</div>
  }

  return (
    <div className="flex h-full flex-col">
      <ClueFilterBar
        filterType={filterType} setFilterType={setFilterType} filterAgent={filterAgent} setFilterAgent={setFilterAgent}
        filterNode={filterNode} setFilterNode={setFilterNode} showOnlyUnknown={showOnlyUnknown} setShowOnlyUnknown={setShowOnlyUnknown}
        agentList={agentList} nodeList={nodeList} totalCount={filteredClues.length}
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {groupedByNode.length === 0 ? (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("storySimulation.noMatchingClues")}</div>
        ) : (
          <div className="space-y-4">
            {groupedByNode.map(([nodeIndex, nodeClues]) => (
              <div key={nodeIndex}>
                <div className="mb-2 flex items-center gap-2">
                  <Clock className="h-3.5 w-3.5 shrink-0 text-primary" />
                  <span className="text-xs font-medium text-primary">{t("storySimulation.nodeTitle", { index: nodeIndex + 1 })}</span>
                  <span className="text-xs text-muted-foreground">{t("storySimulation.countClues", { count: nodeClues.length })}</span>
                </div>
                <div className="space-y-2 pl-5 border-l-2 border-muted">
                  {nodeClues.map((clue) => (
                    <ClueTimelineCard key={clue.id} clue={clue} agentCount={agentList.length} getAgentName={getAgentName} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
