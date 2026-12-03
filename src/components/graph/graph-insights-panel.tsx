/**
 * graph-insights-panel.tsx — 图谱洞察侧栏（意外连接 + 知识缺口）。
 *
 * 从 graph-view.tsx 剥离的纯受控展示组件，不持有独立业务状态。
 *
 * @license MIT © Niko Buddy
 */
import { useTranslation } from "react-i18next"
import { AlertTriangle, Lightbulb, Link2, X } from "lucide-react"
import type { KnowledgeGap, SurprisingConnection } from "@/lib/graph-insights"

export interface GraphInsightsPanelProps {
  readonly surprisingConns: readonly SurprisingConnection[]
  readonly knowledgeGaps: readonly KnowledgeGap[]
  readonly dismissedInsights: ReadonlySet<string>
  readonly highlightedNodes: ReadonlySet<string>
  readonly onClose: () => void
  readonly onDismissConnection: (key: string, wasActive: boolean) => void
  readonly onHighlightNodes: (ids: Set<string>) => void
}

export function GraphInsightsPanel({
  surprisingConns,
  knowledgeGaps,
  dismissedInsights,
  highlightedNodes,
  onClose,
  onDismissConnection,
  onHighlightNodes,
}: GraphInsightsPanelProps) {
  const { t } = useTranslation()
  const visibleConnections = surprisingConns.filter((c) => !dismissedInsights.has(c.key))

  return (
    <div className="w-80 shrink-0 overflow-y-auto border-l bg-background">
      <div className="border-b px-4 py-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Lightbulb className="h-4 w-4 shrink-0 text-warning" />
            <span className="text-sm font-medium">{t("graph.insights")}</span>
          </div>
          <button
            type="button"
            className="rounded p-1 text-muted-foreground hover:bg-muted"
            aria-label={t("graph.dismissInsight")}
            onClick={onClose}
          >
            <X className="h-4 w-4 shrink-0" />
          </button>
        </div>
      </div>

      <div className="flex flex-col gap-4 p-3">
        {visibleConnections.length > 0 && (
          <div>
            <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Link2 className="h-3.5 w-3.5 shrink-0 text-info" />
              {t("graph.surprisingConnections")}
            </div>
            <div className="flex flex-col gap-2">
              {visibleConnections.map((conn) => {
                const ids = new Set([conn.source.id, conn.target.id])
                const isActive =
                  highlightedNodes.size === ids.size &&
                  [...ids].every((id) => highlightedNodes.has(id))
                return (
                  <div
                    key={conn.key}
                    className={`relative rounded-lg border p-3 text-sm transition-colors ${isActive ? "border-info/40 bg-info/10" : "hover:bg-muted/50"}`}
                  >
                    <button
                      type="button"
                      className="absolute top-1.5 right-1.5 z-10 rounded p-0.5 text-muted-foreground hover:bg-destructive/20 hover:text-destructive"
                      aria-label={t("graph.dismissInsight")}
                      onClick={(e) => {
                        e.stopPropagation()
                        onDismissConnection(conn.key, isActive)
                      }}
                    >
                      <X className="h-3.5 w-3.5 shrink-0" />
                    </button>
                    <button
                      type="button"
                      className="cursor-pointer pr-6 text-left"
                      onClick={() => onHighlightNodes(isActive ? new Set() : ids)}
                    >
                      <div className="text-xs font-medium text-foreground">
                        {conn.source.label} ↔ {conn.target.label}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {conn.reasons?.map((reason, i) => (
                          <span
                            key={`${conn.source.label}->${conn.target.label}#${i}-${reason}`}
                            className="mr-1 mb-1 inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
                          >
                            {reason}
                          </span>
                        ))}
                      </p>
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {knowledgeGaps.length > 0 && (
          <div>
            <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
              {t("graph.knowledgeGaps")}
            </div>
            <div className="flex flex-col gap-2">
              {knowledgeGaps.map((gap) => {
                const ids = new Set(gap.nodeIds)
                const isActive =
                  highlightedNodes.size > 0 &&
                  [...ids].every((id) => highlightedNodes.has(id)) &&
                  [...highlightedNodes].every((id) => ids.has(id))
                return (
                  <button
                    type="button"
                    key={gap.title}
                    className={`cursor-pointer rounded-lg border p-3 text-sm transition-colors ${isActive ? "border-warning/40 bg-warning/10" : "hover:bg-muted/50"}`}
                    onClick={() => onHighlightNodes(isActive ? new Set() : ids)}
                  >
                    <div className="mb-1 text-xs font-medium text-foreground">{gap.title}</div>
                    <p className="mb-2 text-xs text-muted-foreground">{gap.description}</p>
                    <p className="mb-2 text-xs italic text-muted-foreground">{gap.suggestion}</p>
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
