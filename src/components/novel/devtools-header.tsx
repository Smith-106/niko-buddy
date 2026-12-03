import { Activity, Flame } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useModuleHeatStore } from "@/stores/module-heat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { cn } from "@/lib/utils"

export type DevToolsTab = "moduleHeatmap" | "pipelineMotion"

export interface DevToolsHeaderProps {
  readonly active: DevToolsTab
  readonly isLivePolling?: boolean
}

export function DevToolsHeader({ active, isLivePolling = false }: DevToolsHeaderProps) {
  const { t } = useTranslation()
  const hitCount = useModuleHeatStore((s) => s.hits.length)
  const switchTab = (next: DevToolsTab) => {
    if (next === active) return
    useModuleHeatStore.getState().setFocusStage(null)
    useWikiStore.getState().setActiveView(next)
  }

  return (
    <nav
      aria-label={t("devtools.navLabel", { defaultValue: "开发者视图导航" })}
      data-testid="devtools-header"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/80 px-3 py-1.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-testid="devtools-tab-heatmap"
          aria-current={active === "moduleHeatmap" ? "page" : undefined}
          onClick={() => switchTab("moduleHeatmap")}
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors",
            active === "moduleHeatmap"
              ? "border-accent bg-accent/15 text-foreground"
              : "border-transparent text-muted-foreground hover:border-border hover:bg-muted hover:text-foreground",
          )}
        >
          <Flame className="h-3.5 w-3.5 text-accent" />
          <span>{t("devtools.tabHeatmap", { defaultValue: "模块接线" })}</span>
        </button>

        <button
          type="button"
          data-testid="devtools-tab-pipeline"
          aria-current={active === "pipelineMotion" ? "page" : undefined}
          onClick={() => switchTab("pipelineMotion")}
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors",
            active === "pipelineMotion"
              ? "border-accent bg-accent/15 text-foreground"
              : "border-transparent text-muted-foreground hover:border-border hover:bg-muted hover:text-foreground",
          )}
        >
          <Activity className="h-3.5 w-3.5 text-info" />
          <span>{t("devtools.tabPipeline", { defaultValue: "管线动态" })}</span>
        </button>
      </div>

      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {isLivePolling ? (
          <span
            data-testid="devtools-live-indicator"
            className="inline-flex items-center gap-1 rounded border border-info/40 bg-info/10 px-1.5 py-0.5 text-[11px] text-info"
          >
            <span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-full bg-info" />
            <span>{t("devtools.liveBadge", { defaultValue: "实时" })}</span>
          </span>
        ) : null}
        <span data-testid="devtools-hit-count" className="tabular-nums">
          {t("devtools.hitCount", { count: hitCount, defaultValue: `${hitCount} 次调用` })}
        </span>
      </div>
    </nav>
  )
}
