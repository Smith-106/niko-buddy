// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 工作台总览页（T1 底座）— niko-buddy 一体化工作台入口。
 *
 * 需求：所有功能经 UI 点击可达；UX 友好；资产/工作监控高效可视化。
 * 设计：模块卡片网格（点击切到对应 activeView）+ 顶部项目/生产状态条。
 * 复用：卡片→setActiveView 跳现有视图；后续新模块注册进 MODULE_CARDS 即可上卡。
 * 批次三·12：顶部先给「下一步推荐 + 最近使用」；AI 实况并入主控（主控页「AI 实况」页签）；
 * 模块接线 / 管线动态是开发用视图，收进底部默认折叠的「开发者视图」。
 */

import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Activity,
  ArchiveRestore,
  BookOpen,
  BookMarked,
  Bot,
  Brain,
  Clapperboard,
  Flame,
  Database,
  FolderOpen,
  LayoutDashboard,
  ListChecks,
  Network,
  PenTool,
  ScrollText,
  Settings,
  Stethoscope,
  Sparkles,
  TrendingUp,
  Workflow,
  type LucideIcon,
} from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { isPlannedView } from "./planned-views"
import { readRecentViews } from "./workbench-helpers"
import { WorkbenchNextSteps, WorkbenchRecentViews } from "./workbench-widgets"
import type { WikiState } from "@/stores/wiki-store"

type NavView = WikiState["activeView"]

interface ModuleCard {
  /** 跳转的 activeView；计划态模块走 planned-views 登记表（同一真源），卡片置灰。 */
  view: NavView
  icon: LucideIcon
  labelKey: string
  descKey: string
  /** 分组：production 生产链 / assets 资产库 / config 配置 / data 数据 / dev 开发者视图（默认折叠）。 */
  group: "production" | "assets" | "config" | "data" | "dev"
}

const GROUP_ORDER: ModuleCard["group"][] = ["production", "assets", "config", "data", "dev"]

const MODULE_CARDS: ModuleCard[] = [
  // 生产链
  { view: "director", icon: Clapperboard, labelKey: "wb.card.director", descKey: "wb.card.directorDesc", group: "production" },
  { view: "bookAnalysis", icon: BookOpen, labelKey: "wb.card.dismantling", descKey: "wb.card.dismantlingDesc", group: "production" },
  { view: "reviewCenter", icon: LayoutDashboard, labelKey: "wb.card.reviewCenter", descKey: "wb.card.reviewCenterDesc", group: "production" },
  { view: "graph", icon: Network, labelKey: "wb.card.graph", descKey: "wb.card.graphDesc", group: "production" },
  { view: "mainControl", icon: Sparkles, labelKey: "wb.card.mainControl", descKey: "wb.card.mainControlDesc", group: "production" },
  { view: "storySimulation", icon: Sparkles, labelKey: "wb.card.simulation", descKey: "wb.card.simulationDesc", group: "production" },
  { view: "followUpCenter", icon: ListChecks, labelKey: "wb.card.followUp", descKey: "wb.card.followUpDesc", group: "production" },
  { view: "bookshelf", icon: BookMarked, labelKey: "wb.card.bookshelf", descKey: "wb.card.bookshelfDesc", group: "production" },
  { view: "creativeHub", icon: PenTool, labelKey: "wb.card.creativeHub", descKey: "wb.card.creativeHubDesc", group: "production" },
  { view: "antigravityAcp", icon: Bot, labelKey: "wb.card.antigravityAcp", descKey: "wb.card.antigravityAcpDesc", group: "production" },
  // 资产库
  { view: "skillLibrary", icon: Sparkles, labelKey: "wb.card.skillLibrary", descKey: "wb.card.skillLibraryDesc", group: "assets" },
  { view: "canonEditor", icon: ScrollText, labelKey: "wb.card.canonEditor", descKey: "wb.card.canonEditorDesc", group: "assets" },
  { view: "knowledgeLibrary", icon: BookOpen, labelKey: "wb.card.knowledge", descKey: "wb.card.knowledgeDesc", group: "assets" },
  { view: "worldLibrary", icon: FolderOpen, labelKey: "wb.card.worldLibrary", descKey: "wb.card.worldLibraryDesc", group: "assets" },
  { view: "genreLibrary", icon: FolderOpen, labelKey: "wb.card.genreLibrary", descKey: "wb.card.genreLibraryDesc", group: "assets" },
  { view: "storyModeLibrary", icon: FolderOpen, labelKey: "wb.card.storyMode", descKey: "wb.card.storyModeDesc", group: "assets" },
  { view: "titleStudio", icon: PenTool, labelKey: "wb.card.titleStudio", descKey: "wb.card.titleStudioDesc", group: "assets" },
  { view: "styleEngine", icon: Sparkles, labelKey: "wb.card.styleEngine", descKey: "wb.card.styleEngineDesc", group: "assets" },
  { view: "antiAiRules", icon: Brain, labelKey: "wb.card.antiAi", descKey: "wb.card.antiAiDesc", group: "assets" },
  { view: "marketRadar", icon: TrendingUp, labelKey: "wb.card.marketRadar", descKey: "wb.card.marketRadarDesc", group: "assets" },
  // 配置
  { view: "settings", icon: Settings, labelKey: "wb.card.settings", descKey: "wb.card.settingsDesc", group: "config" },
  { view: "modelRoutes", icon: Network, labelKey: "wb.card.modelRoutes", descKey: "wb.card.modelRoutesDesc", group: "config" },
  { view: "mcpManager", icon: Network, labelKey: "wb.card.mcp", descKey: "wb.card.mcpDesc", group: "config" },
  { view: "workflowEditor", icon: Workflow, labelKey: "wb.card.workflowEditor", descKey: "wb.card.workflowEditorDesc", group: "config" },
  { view: "help", icon: BookOpen, labelKey: "wb.card.help", descKey: "wb.card.helpDesc", group: "config" },
  // 数据
  { view: "diagnosticsCenter", icon: Stethoscope, labelKey: "wb.card.diagnostics", descKey: "wb.card.diagnosticsDesc", group: "data" },
  { view: "backupExport", icon: ArchiveRestore, labelKey: "wb.card.backup", descKey: "wb.card.backupDesc", group: "data" },
  { view: "dataManager", icon: Database, labelKey: "wb.card.dataManager", descKey: "wb.card.dataManagerDesc", group: "data" },
  { view: "exportCenter", icon: ArchiveRestore, labelKey: "wb.card.exportCenter", descKey: "wb.card.exportCenterDesc", group: "data" },
  // 开发者视图（折叠）
  { view: "moduleHeatmap", icon: Flame, labelKey: "wb.card.heatmap", descKey: "wb.card.heatmapDesc", group: "dev" },
  { view: "pipelineMotion", icon: Activity, labelKey: "wb.card.pipelineMotion", descKey: "wb.card.pipelineMotionDesc", group: "dev" },
]

export function WorkbenchView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const novelMode = useWikiStore((s) => s.novelMode)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  // 首屏读一次即可：离开工作台再回来会重新挂载
  const [recentViews] = useState(readRecentViews)

  const groups = useMemo(
    () =>
      GROUP_ORDER.map((g) => ({
        group: g,
        cards: MODULE_CARDS.filter((c) => c.group === g),
      })),
    [],
  )

  return (
    <div className="@container subtle-scroll flex h-full flex-col overflow-y-auto p-6" data-testid="workbench-view">
      {/* 顶部状态条：项目/模式 */}
      <div className="mb-5 flex items-center justify-between rounded-lg border bg-muted/30 px-4 py-3">
        <div>
          <h1 className="text-lg font-semibold">{t("wb.title")}</h1>
          <p className="text-xs text-muted-foreground">
            {project ? project.name : t("wb.noProject")}
            {novelMode ? ` · ${t("wb.novelMode")}` : ""}
          </p>
        </div>
        <LayoutDashboard className="h-6 w-6 text-muted-foreground" />
      </div>

      <WorkbenchNextSteps hasProject={Boolean(project)} onOpen={setActiveView} />
      <WorkbenchRecentViews views={recentViews} onOpen={setActiveView} />

      {/* 分组模块卡片 */}
      {groups.map(({ group, cards }) => {
        const grid = (
          <div className="grid grid-cols-1 gap-3 @[420px]:grid-cols-2 @[680px]:grid-cols-3 @[960px]:grid-cols-4">
            {cards.map((card) => {
              const Icon = card.icon
              // 计划态唯一真源：planned-views 登记表（与 content-area 占位页共用），
              // 卡片上的 planned 标记不再各自硬编码，两边不会漂移。
              const planned = isPlannedView(card.view)
              return (
                <button
                  key={card.labelKey}
                  type="button"
                  disabled={planned}
                  onClick={() => setActiveView(card.view)}
                  data-workbench-card={card.view}
                  className={`soft-card group flex min-w-0 flex-col items-start gap-2 rounded-lg border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    planned
                      ? "cursor-not-allowed opacity-50"
                      : "hover:border-primary/50 hover:bg-accent/50"
                  }`}
                >
                  <div className="flex w-full items-center justify-between">
                    <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground transition-colors group-hover:bg-primary/10 group-hover:text-primary">
                      <Icon className="h-5 w-5" aria-hidden="true" />
                    </span>
                    {planned && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                        {t("wb.planned")}
                      </span>
                    )}
                  </div>
                  <span className="text-sm font-medium">{t(card.labelKey)}</span>
                  <span className="line-clamp-2 text-xs text-muted-foreground">
                    {t(card.descKey)}
                  </span>
                </button>
              )
            })}
          </div>
        )
        if (group === "dev") {
          return (
            <details key={group} className="mb-6" data-testid="workbench-dev-views">
              <summary className="mb-2 cursor-pointer text-sm font-semibold text-muted-foreground">
                {t("wb.group.dev")}
              </summary>
              {grid}
            </details>
          )
        }
        return (
          <section key={group} className="mb-6">
            <h2 className="mb-2 text-sm font-semibold text-muted-foreground">{t(`wb.group.${group}`)}</h2>
            {grid}
          </section>
        )
      })}
    </div>
  )
}
