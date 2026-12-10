import { useState, useMemo } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { MessageCircle, Users, Eye, CheckCircle, GitBranch, Filter } from "lucide-react"
import type { RumorEvent, NovelAgent, TimelineEvent } from "@/lib/novel/director"

type RumorFilter = "all" | "unverified" | "verified" | "falsified"

interface RumorPropagationPanelProps {
  rumors: RumorEvent[]
  agents: Map<string, NovelAgent>
  events: TimelineEvent[]
}

interface RumorTreeNode {
  rumor: RumorEvent
  children: RumorTreeNode[]
  spreaderName?: string
}

function buildRumorFamilyTree(rumors: RumorEvent[], targetRumorId: string): RumorTreeNode | null {
  const rumorMap = new Map<string, RumorEvent>()
  for (const r of rumors) {
    rumorMap.set(r.id, r)
  }

  const target = rumorMap.get(targetRumorId)
  if (!target) return null

  const ancestors: RumorEvent[] = []
  let current: RumorEvent | undefined = target
  while (current) {
    ancestors.unshift(current)
    current = current.parentId ? rumorMap.get(current.parentId) : undefined
  }

  const rootRumor = ancestors[0]

  function buildNode(rumor: RumorEvent): RumorTreeNode {
    const children = rumors
      .filter((r) => r.parentId === rumor.id)
      .map((r) => buildNode(r))
    return {
      rumor,
      children,
    }
  }

  return buildNode(rootRumor)
}

function getAgentName(agents: Map<string, NovelAgent>, agentId: string): string {
  return agents.get(agentId)?.name ?? agentId
}

export function RumorPropagationPanel({ rumors, agents, events }: RumorPropagationPanelProps) {
  const { t } = useTranslation()
  const [selectedRumorId, setSelectedRumorId] = useState<string | null>(null)
  const [filter, setFilter] = useState<RumorFilter>("all")

  const filteredRumors = useMemo(() => {
    switch (filter) {
      case "unverified":
        return rumors.filter((r) => r.verifiedBy.length === 0)
      case "verified":
        return rumors.filter((r) => r.verifiedBy.length > 0 && r.distortion < 0.5)
      case "falsified":
        return rumors.filter((r) => r.verifiedBy.length > 0 && r.distortion >= 0.5)
      default:
        return rumors
    }
  }, [rumors, filter])

  const selectedRumor = useMemo(
    () => rumors.find((r) => r.id === selectedRumorId) ?? null,
    [rumors, selectedRumorId],
  )

  const sourceEvent = useMemo(() => {
    if (!selectedRumor?.sourceId) return null
    return events.find((e) => e.id === selectedRumor.sourceId) ?? null
  }, [selectedRumor, events])

  const familyTree = useMemo(() => {
    if (!selectedRumorId) return null
    return buildRumorFamilyTree(rumors, selectedRumorId)
  }, [rumors, selectedRumorId])

  if (rumors.length === 0) {
    return (
      <div className="flex h-full items-center justify-center rounded-lg border bg-muted/30 p-6 text-center text-xs text-muted-foreground">
        {t("storySimulation.noRumorData")}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 md:flex-row">
      <div className="flex max-h-56 w-full shrink-0 flex-col gap-2 md:max-h-none md:w-72">
        <div className="flex items-center gap-2">
          <Filter className="h-3.5 w-3.5 text-muted-foreground" />
          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value as RumorFilter)}
            className="h-7 flex-1 rounded border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
          >
            <option value="all">{t("storySimulation.allRumors")}</option>
            <option value="unverified">{t("storySimulation.unverified")}</option>
            <option value="verified">{t("storySimulation.verified")}</option>
            <option value="falsified">{t("storySimulation.falsified")}</option>
          </select>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
          {filteredRumors.length === 0 ? (
            <div className="rounded-md border bg-muted/20 p-4 text-center text-xs text-muted-foreground">
              {t("storySimulation.noMatchingRumors")}
            </div>
          ) : (
            filteredRumors.map((rumor) => (
              <button
                key={rumor.id}
                type="button"
                onClick={() => setSelectedRumorId(rumor.id)}
                aria-label={rumor.content}
                className={`w-full rounded-md border p-2.5 text-left transition-colors ${
                  selectedRumorId === rumor.id
                    ? "border-primary bg-primary/5"
                    : "bg-background/70 hover:bg-muted/30"
                }`}
              >
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span
                    className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                      rumor.distortion < 0.3
                        ? "bg-success/15 text-success-foreground dark:bg-success/20 dark:text-success-foreground"
                        : rumor.distortion < 0.6
                          ? "bg-warning/15 text-warning-foreground dark:bg-warning/20 dark:text-warning-foreground"
                          : "bg-destructive/15 text-destructive dark:bg-destructive/20 dark:text-destructive"
                    }`}
                  >
                    {t("storySimulation.distortion", { value: (rumor.distortion * 100).toFixed(0) })}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t("storySimulation.roundLabel", { round: rumor.round + 1 })}
                  </span>
                </div>
                <div className="mb-1.5 line-clamp-2 text-xs">
                  {rumor.content}
                </div>
                <div className="flex items-center gap-3 text-xs text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Users className="h-3 w-3" />
                    {rumor.believedBy.length}
                  </span>
                  <span className="flex items-center gap-1">
                    <CheckCircle className="h-3 w-3" />
                    {rumor.verifiedBy.length}
                  </span>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-md border bg-background/70 p-3">
        {selectedRumor ? (
          <div className="space-y-4">
            <div>
              <div className="mb-2 flex items-center gap-2">
                <MessageCircle className="h-4 w-4 text-primary" />
                <span className="text-sm font-medium">{t("storySimulation.rumorDetail")}</span>
              </div>
              <div className="rounded-md border bg-muted/20 p-3 text-xs">
                {selectedRumor.content}
              </div>
            </div>

            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <GitBranch className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm font-medium">{t("storySimulation.spreadTree")}</span>
              </div>

              <div className="space-y-2">
                {familyTree ? (
                  <RumorTreeNodeView
                    node={familyTree}
                    agents={agents}
                    selectedRumorId={selectedRumorId}
                    depth={0}
                    isRoot={true}
                    sourceEvent={sourceEvent}
                  />
                ) : (
                  <div className="text-xs text-muted-foreground">{t("storySimulation.noSpreadChain")}</div>
                )}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-md border bg-muted/20 p-2 text-center">
                <div className="text-xs text-muted-foreground">{t("storySimulation.distortionRate")}</div>
                <div
                  className={`text-lg font-semibold ${
                    selectedRumor.distortion < 0.3
                      ? "text-success-foreground"
                      : selectedRumor.distortion < 0.6
                        ? "text-warning-foreground"
                        : "text-destructive"
                  }`}
                >
                  {(selectedRumor.distortion * 100).toFixed(0)}%
                </div>
              </div>
              <div className="rounded-md border bg-muted/20 p-2 text-center">
                <div className="text-xs text-muted-foreground">{t("storySimulation.visibleCount")}</div>
                <div className="text-lg font-semibold">
                  {selectedRumor.observableBy.length}
                </div>
              </div>
              <div className="rounded-md border bg-muted/20 p-2 text-center">
                <div className="text-xs text-muted-foreground">{t("storySimulation.verifiedCount")}</div>
                <div className="text-lg font-semibold">
                  {selectedRumor.verifiedBy.length}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            <div className="text-center">
              <Eye className="mx-auto mb-2 h-8 w-8 opacity-50" />
              <div>{t("storySimulation.selectRumorHint")}</div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

interface RumorTreeNodeViewProps {
  node: RumorTreeNode
  agents: Map<string, NovelAgent>
  selectedRumorId: string | null
  depth: number
  isRoot: boolean
  sourceEvent: TimelineEvent | null
}

function RumorTreeNodeView({
  node,
  agents,
  selectedRumorId,
  depth,
  isRoot,
  sourceEvent,
}: RumorTreeNodeViewProps) {
  const { t } = useTranslation()
  const { rumor } = node
  const isSelected = rumor.id === selectedRumorId
  const spreaderName = rumor.spreadBy ? getAgentName(agents, rumor.spreadBy) : undefined

  return (
    <div className="relative">
      <div className="flex gap-2">
        {depth > 0 && (
          <div className="relative w-5 shrink-0">
            <div className="absolute left-2 top-0 h-full w-px bg-muted" />
            <div className="absolute left-2 top-3 h-px w-3 bg-muted" />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div
            className={`rounded-md border p-2.5 transition-colors ${
              isSelected
                ? "border-primary bg-primary/5"
                : "bg-background/70 hover:bg-muted/20"
            }`}
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {isRoot ? (
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                    {t("storySimulation.originalRumor")}
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {t("storySimulation.generation", { gen: rumor.generation })}
                  </span>
                )}
                <span
                  className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                    rumor.distortion < 0.3
                      ? "bg-success/15 text-success-foreground dark:bg-success/20 dark:text-success-foreground"
                      : rumor.distortion < 0.6
                        ? "bg-warning/15 text-warning-foreground dark:bg-warning/20 dark:text-warning-foreground"
                        : "bg-destructive/15 text-destructive dark:bg-destructive/20 dark:text-destructive"
                  }`}
                >
                  {t("storySimulation.distortion", { value: (rumor.distortion * 100).toFixed(0) })}
                </span>
              </div>
              <span className="text-xs text-muted-foreground">
                {t("storySimulation.roundLabel", { round: rumor.round + 1 })}
              </span>
            </div>
            <div className="mb-1.5 line-clamp-2 text-xs">{rumor.content}</div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {spreaderName && (
                <span className="flex items-center gap-1">
                  <Users className="h-3 w-3" />
                  {t("storySimulation.spreader", { name: spreaderName })}
                </span>
              )}
              <span className="flex items-center gap-1">
                <Eye className="h-3 w-3" />
                {t("storySimulation.visiblePeople", { count: rumor.observableBy.length })}
              </span>
              <span className="flex items-center gap-1">
                <CheckCircle className="h-3 w-3" />
                {t("storySimulation.believedPeople", { count: rumor.believedBy.length })}
              </span>
            </div>
            {isRoot && sourceEvent && (
              <div className="mt-2 rounded-md border bg-muted/20 p-2 text-xs text-muted-foreground">
                <div className="mb-0.5 font-medium text-foreground">
                  {t("storySimulation.sourceEvent", {
                    name: sourceEvent.actorName,
                    action: actionTypeLabel(sourceEvent.actionType, t),
                  })}
                </div>
                <div className="line-clamp-2">{sourceEvent.content}</div>
              </div>
            )}
          </div>
        </div>
      </div>
      {node.children.length > 0 && (
        <div className="mt-2 space-y-2">
          {node.children.map((child) => (
            <RumorTreeNodeView
              key={child.rumor.id}
              node={child}
              agents={agents}
              selectedRumorId={selectedRumorId}
              depth={depth + 1}
              isRoot={false}
              sourceEvent={null}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function actionTypeLabel(type: string, t: TFunction): string {
  switch (type) {
    case "evaluate":
      return t("storySimulation.actionEvaluate")
    case "pushPlot":
      return t("storySimulation.rumorActionDefault")
    case "observe":
      return t("storySimulation.actionObserve")
    case "react":
      return t("storySimulation.actionReact")
    case "speak":
      return t("storySimulation.rumorActionSpeak")
    case "ally":
      return t("storySimulation.actionAlly")
    case "confront":
      return t("storySimulation.actionConfront")
    case "conceal":
      return t("storySimulation.actionConceal")
    case "investigate":
      return t("storySimulation.actionInvestigate")
    default:
      return t("storySimulation.rumorActionDefault")
  }
}
