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

import { useEffect, useMemo, useRef, useState } from "react"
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
  GitFork,
  Globe2,
  LayoutDashboard,
  ListChecks,
  Network,
  PenTool,
  ScrollText,
  Settings,
  Stethoscope,
  Sparkles,
  TrendingUp,
  Users,
  Workflow,
  type LucideIcon,
} from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { EditorialRailCard, EditorialStudioShell } from "@/components/ui/editorial-studio-shell"
import { isPlannedView } from "./planned-views"
import { readRecentViews } from "./workbench-helpers"
import {
  deriveWorkbenchStatusProjection,
  loadWorkbenchStatusProjection,
  type WorkbenchStatusProjection,
} from "./workbench-status-projection"
import { listDirectory, readFile } from "@/commands/fs"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  createInitialWorkbenchCreationProgress,
  loadWorkbenchCreationProgress,
  type WorkbenchCreationProgress,
  type WorkbenchMode,
} from "./workbench-creation-stepper"
import {
  WorkbenchAgentModePanel,
  WorkbenchCanvasModePanel,
  WorkbenchCraftToolbox,
  WorkbenchCreationStepper,
  WorkbenchModeTabs,
  WorkbenchNoProjectHero,
} from "./workbench-mode-studio"
import {
  getCachedWorkbenchRhythmSnapshot,
  loadWorkbenchRhythmData,
  WorkbenchRhythmPanel,
  type WorkbenchRhythmData,
} from "./workbench-rhythm-panel"
import { WorkbenchNextSteps, WorkbenchRecentViews, WorkbenchStagePortal } from "./workbench-widgets"
import type { WikiState } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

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
  { view: "foreshadowingMap", icon: GitFork, labelKey: "visualStudio.foreshadowingStudio.title", descKey: "visualStudio.foreshadowingStudio.subtitle", group: "production" },
  { view: "statusDashboard", icon: LayoutDashboard, labelKey: "wb.card.statusDashboard", descKey: "wb.card.statusDashboardDesc", group: "production" },
  { view: "stateLedger", icon: ListChecks, labelKey: "wb.craft.stateLedger", descKey: "wb.craft.stateLedgerDesc", group: "production" },
  { view: "sceneBeats", icon: ScrollText, labelKey: "wb.craft.sceneBeats", descKey: "wb.craft.sceneBeatsDesc", group: "production" },
  { view: "revisionImpact", icon: Activity, labelKey: "wb.craft.revisionImpact", descKey: "wb.craft.revisionImpactDesc", group: "production" },
  { view: "storylineStudio", icon: Workflow, labelKey: "wb.craft.storylineStudio", descKey: "wb.craft.storylineStudioDesc", group: "production" },
  { view: "storyChronicle", icon: BookOpen, labelKey: "wb.craft.storyChronicle", descKey: "wb.craft.storyChronicleDesc", group: "production" },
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

function WorkbenchModuleCatalog({
  groups,
  onSelectView,
}: {
  groups: readonly { group: ModuleCard["group"]; cards: readonly ModuleCard[] }[]
  onSelectView: (view: NavView) => void
}) {
  const { t } = useTranslation()
  return (
    <details className="editorial-paper-sheet p-5" data-testid="workbench-all-modules">
      <summary className="flex cursor-pointer list-none items-center justify-between text-sm font-semibold text-foreground">
        <span>{t("wb.stage.allModulesSummary")}</span>
        <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs font-normal tabular-nums text-muted-foreground">
          {t("wb.stage.allModulesCount", { count: MODULE_CARDS.length })}
        </span>
      </summary>
      <div className="mt-5 divide-y divide-border/65">
        {groups.map(({ group, cards }) => {
          const grid = (
            <div className="grid grid-cols-1 gap-2 @[420px]:grid-cols-2 @[680px]:grid-cols-3 @[960px]:grid-cols-4">
              {cards.map((card) => {
                const Icon = card.icon
                const planned = isPlannedView(card.view)
                return (
                  <button
                    key={card.labelKey}
                    type="button"
                    disabled={planned}
                    onClick={() => onSelectView(card.view)}
                    data-workbench-card={card.view}
                    className={`editorial-press group flex min-w-0 flex-col items-start gap-2 rounded-xl border border-transparent bg-transparent p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      planned
                        ? "cursor-not-allowed opacity-50"
                        : "hover:border-border/75 hover:bg-accent/50"
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <span className="flex h-9 w-9 items-center justify-center rounded-full bg-secondary/80 text-foreground transition-colors group-hover:bg-accent">
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      </span>
                      {planned && (
                        <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                          {t("wb.planned")}
                        </span>
                      )}
                    </div>
                    <span className="text-sm font-semibold text-foreground">{t(card.labelKey)}</span>
                    <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {t(card.descKey)}
                    </span>
                  </button>
                )
              })}
            </div>
          )
          if (group === "dev") {
            return (
              <details key={group} className="py-5 first:pt-0 last:pb-0" data-testid="workbench-dev-views">
                <summary className="mb-2.5 cursor-pointer text-sm font-semibold text-muted-foreground">
                  {t("wb.group.dev")}
                </summary>
                {grid}
              </details>
            )
          }
          return (
            <section key={group} className="py-5 first:pt-0 last:pb-0">
              <h2 className="mb-2.5 text-sm font-semibold text-muted-foreground">{t(`wb.group.${group}`)}</h2>
              {grid}
            </section>
          )
        })}
      </div>
    </details>
  )
}

function openChapterInEditor(
  filePath: string,
  actions: {
    setSelectedFile?: (path: string | null) => void
    setFileContent?: (content: string) => void
    setActiveView: (view: NavView) => void
  },
) {
  actions.setSelectedFile?.(filePath)
  void readFile(filePath)
    .then((content) => {
      actions.setFileContent?.(content)
    })
    .catch((error: unknown) => {
      logger.warn("[workbench]", "open chapter from rhythm failed", { filePath, error: toErrorMessage(error) })
    })
  actions.setActiveView("wiki")
}

function createSharedWorkbenchInputs(normalizedProjectPath: string) {
  const status = loadNovelSessionStatus(normalizedProjectPath).catch((error: unknown) => {
    logger.warn("[workbench]", "loadNovelSessionStatus failed", {
      projectPath: normalizedProjectPath,
      error: toErrorMessage(error),
    })
    return null
  })
  const chapterEntries = listDirectory(`${normalizedProjectPath}/wiki/chapters`).catch((error: unknown) => {
    logger.warn("[workbench]", "listDirectory chapters failed", {
      projectPath: normalizedProjectPath,
      error: toErrorMessage(error),
    })
    return [] as FileNode[]
  })
  return { status, chapterEntries }
}

function useWorkbenchProjectMetrics(
  hasProject: boolean,
  projectPath: string,
  dataVersion: number,
): {
  projection: WorkbenchStatusProjection
  creationProgress: WorkbenchCreationProgress
  rhythmData: WorkbenchRhythmData | null
} {
  const lastProjectPathRef = useRef(projectPath)
  const [projection, setProjection] = useState<WorkbenchStatusProjection>(() =>
    deriveWorkbenchStatusProjection({
      hasProject,
      status: null,
      chapterFileNames: [],
      loaded: false,
    }),
  )
  const [creationProgress, setCreationProgress] = useState<WorkbenchCreationProgress>(() =>
    createInitialWorkbenchCreationProgress(hasProject, false),
  )
  const [rhythmData, setRhythmData] = useState<WorkbenchRhythmData | null>(() =>
    hasProject && projectPath ? (getCachedWorkbenchRhythmSnapshot(projectPath, dataVersion) ?? null) : null,
  )

  useEffect(() => {
    const projectSwitched = lastProjectPathRef.current !== projectPath
    lastProjectPathRef.current = projectPath

    if (!hasProject) {
      setProjection(
        deriveWorkbenchStatusProjection({ hasProject: false, status: null, chapterFileNames: [], loaded: true }),
      )
      setCreationProgress(createInitialWorkbenchCreationProgress(false, true))
      setRhythmData(null)
      return
    }
    if (!projectPath) {
      setProjection(
        deriveWorkbenchStatusProjection({ hasProject: true, status: null, chapterFileNames: [], loaded: false }),
      )
      setCreationProgress(createInitialWorkbenchCreationProgress(true, false))
      setRhythmData(null)
      return
    }
    const normalized = normalizePath(projectPath).trim()
    const cachedRhythm = getCachedWorkbenchRhythmSnapshot(normalized, dataVersion)
    if (projectSwitched) {
      setProjection(
        deriveWorkbenchStatusProjection({ hasProject: true, status: null, chapterFileNames: [], loaded: false }),
      )
      setCreationProgress(createInitialWorkbenchCreationProgress(true, false))
      setRhythmData(cachedRhythm ?? null)
    }

    let cancelled = false
    const sharedPreloaded = createSharedWorkbenchInputs(normalized)
    void loadWorkbenchStatusProjection(normalized, sharedPreloaded)
      .then((next) => {
        if (!cancelled) setProjection(next)
      })
      .catch((error: unknown) => {
        logger.warn("[workbench]", "loadWorkbenchStatusProjection failed", {
          projectPath: normalized,
          error: toErrorMessage(error),
        })
      })
    void loadWorkbenchCreationProgress(normalized, sharedPreloaded)
      .then((next) => {
        if (!cancelled) setCreationProgress(next)
      })
      .catch((error: unknown) => {
        logger.warn("[workbench]", "loadWorkbenchCreationProgress failed", {
          projectPath: normalized,
          error: toErrorMessage(error),
        })
      })
    if (cachedRhythm !== undefined) {
      setRhythmData(cachedRhythm)
    } else {
      void loadWorkbenchRhythmData(normalized, { ...sharedPreloaded, dataVersion })
        .then((next) => {
          if (!cancelled) setRhythmData(next)
        })
        .catch((error: unknown) => {
          logger.warn("[workbench]", "loadWorkbenchRhythmData failed", {
            projectPath: normalized,
            error: toErrorMessage(error),
          })
          if (!cancelled) setRhythmData(null)
        })
    }
    return () => {
      cancelled = true
    }
  }, [hasProject, projectPath, dataVersion])

  return { projection, creationProgress, rhythmData }
}

function WorkbenchRightRail({
  hasProject,
  chapterCount,
  creationProgress,
  onOpenView,
  onOpenWorkstation,
}: {
  hasProject: boolean
  chapterCount: number
  creationProgress: WorkbenchCreationProgress
  onOpenView: (view: NavView) => void
  onOpenWorkstation: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <EditorialRailCard
        testId="workbench-rail-status"
        title={t("wb.stage.railStatusTitle")}
        icon={<BookOpen className="h-4 w-4" />}
        description={
          hasProject
            ? t("wb.stage.railStatusChapters", { count: chapterCount })
            : t("wb.stage.railStatusNoProject")
        }
      >
        {hasProject && creationProgress.loaded ? (
          <div className="flex flex-wrap gap-1.5" data-testid="workbench-rail-asset-chips">
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium tabular-nums text-foreground">
              {t("wb.rail.entitiesChip", { count: creationProgress.entityCount })}
            </span>
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium tabular-nums text-foreground">
              {t("wb.rail.charactersChip", { count: creationProgress.characterCount })}
            </span>
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium tabular-nums text-foreground">
              {t("wb.rail.foreshadowChip", { count: creationProgress.openForeshadowingCount })}
            </span>
          </div>
        ) : null}
      </EditorialRailCard>
      <EditorialRailCard
        testId="workbench-rail-shortcuts"
        title={t("wb.stage.railQuickLinksTitle")}
        icon={<Sparkles className="h-4 w-4" />}
        description={t("wb.stage.railQuickLinksDesc")}
      >
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={() => onOpenView("worldLibrary")}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Globe2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("wb.stage.serialWorldCta")}</span>
          </button>
          <button
            type="button"
            onClick={onOpenWorkstation}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Users className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("wb.stage.serialWorkstationCta")}</span>
          </button>
        </div>
      </EditorialRailCard>
    </>
  )
}

export function WorkbenchView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const novelMode = useWikiStore((s) => s.novelMode)
  const dataVersion = useWikiStore((s) => s.dataVersion) ?? 0
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const openBookOptimization = useWikiStore((s) => s.openBookOptimization)
  const navigateWithReturn = useWikiStore((s) => s.navigateWithReturn)
  const setSelectedSoulTab = useWikiStore((s) => s.setSelectedSoulTab)
  const [mode, setMode] = useState<WorkbenchMode>("step_by_step")
  const [recentViews] = useState(readRecentViews)
  const projectPath = project && "path" in project && typeof project.path === "string" ? project.path : ""
  const { projection, creationProgress, rhythmData } = useWorkbenchProjectMetrics(Boolean(project), projectPath, dataVersion)

  const groups = useMemo(
    () => GROUP_ORDER.map((g) => ({ group: g, cards: MODULE_CARDS.filter((c) => c.group === g) })),
    [],
  )

  const handleOpenWorkstation = () => {
    if (navigateWithReturn) {
      navigateWithReturn("soul", { soulTab: "workstation" })
      return
    }
    setSelectedSoulTab?.("workstation")
    setActiveView("soul")
  }

  const handleOpenOptimization = (optMode: "legacy_polish" | "serial_threshold_repair") => {
    if (openBookOptimization) {
      openBookOptimization(optMode)
      return
    }
    setActiveView("reviewCenter")
  }

  const handleOpenChapterFromRhythm = (filePath: string) =>
    openChapterInEditor(filePath, { setSelectedFile, setFileContent, setActiveView })

  return (
    <EditorialStudioShell
      testId="workbench-view"
      stretchMain
      header={
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <div className="flex items-center gap-2.5">
              <LayoutDashboard className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
              <h1 className="text-base font-semibold tracking-tight text-foreground">{t("wb.title")}</h1>
            </div>
            <p className="text-xs text-muted-foreground">
              {project ? project.name : t("wb.noProject")}
              {novelMode ? ` · ${t("wb.novelMode")}` : ""}
            </p>
          </div>
          <WorkbenchModeTabs mode={mode} onChange={setMode} />
        </>
      }
      main={
        <div className="@container flex flex-1 flex-col">
          {!project ? <WorkbenchNoProjectHero onOpenView={setActiveView} /> : null}
          {mode === "step_by_step" ? (
            <div
              id="workbench-mode-panel-step_by_step"
              role="tabpanel"
              aria-labelledby="workbench-mode-tab-step_by_step"
            >
              {project ? (
                <WorkbenchCreationStepper
                  progress={creationProgress}
                  onOpenView={setActiveView}
                  onOpenWorkstation={handleOpenWorkstation}
                />
              ) : null}
              <WorkbenchStagePortal
                projection={projection}
                onOpenView={setActiveView}
                onOpenWorkstation={handleOpenWorkstation}
                onOpenOptimization={handleOpenOptimization}
              />
              {projectPath ? (
                <WorkbenchRhythmPanel
                  projectPath={projectPath}
                  dataVersion={dataVersion}
                  initialData={rhythmData}
                  onSelectChapter={handleOpenChapterFromRhythm}
                />
              ) : null}
              <WorkbenchCraftToolbox
                progress={creationProgress}
                onOpenView={setActiveView}
                onOpenWorkstation={handleOpenWorkstation}
              />
              <WorkbenchNextSteps hasProject={Boolean(project)} onOpen={setActiveView} />
              <WorkbenchRecentViews views={recentViews} onOpen={setActiveView} />
              <WorkbenchModuleCatalog groups={groups} onSelectView={setActiveView} />
            </div>
          ) : null}
          {mode === "canvas_node" ? (
            <div
              id="workbench-mode-panel-canvas_node"
              role="tabpanel"
              aria-labelledby="workbench-mode-tab-canvas_node"
            >
              <WorkbenchCanvasModePanel progress={creationProgress} onOpenView={setActiveView} />
              <WorkbenchRecentViews views={recentViews} onOpen={setActiveView} />
            </div>
          ) : null}
          {mode === "agent_copilot" ? (
            <div
              id="workbench-mode-panel-agent_copilot"
              role="tabpanel"
              aria-labelledby="workbench-mode-tab-agent_copilot"
            >
              <WorkbenchAgentModePanel
                progress={creationProgress}
                onOpenView={setActiveView}
                onOpenOptimization={handleOpenOptimization}
              />
              <WorkbenchRecentViews views={recentViews} onOpen={setActiveView} />
            </div>
          ) : null}
        </div>
      }
      rightRail={
        <WorkbenchRightRail
          hasProject={Boolean(project)}
          chapterCount={projection.chapterCount}
          creationProgress={creationProgress}
          onOpenView={setActiveView}
          onOpenWorkstation={handleOpenWorkstation}
        />
      }
    />
  )
}
