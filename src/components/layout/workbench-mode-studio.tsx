// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 工作台三模式与创作引导工作室（吸收 StoryForge 长篇工作台优势并规避双左栏/错位空态缺陷）。
 *
 * 包含 6 个纯展示/轻量交互子组件：
 * - WorkbenchModeTabs：顶栏三模式胶囊切换（引导分步 / 图谱分镜 / Agent 主控）
 * - WorkbenchNoProjectHero：无项目时的诚实宣纸引导横幅
 * - WorkbenchCreationStepper：7 步横向自适应长篇创作进度条（严格遵守 Draft-first 与 R-04）
 * - WorkbenchCraftToolbox：3 组创作者语言辅助工具箱（叙事追踪 / 改稿打磨 / 灵感参考）
 * - WorkbenchCanvasModePanel：图谱分镜模式（真实资产 KPI + 4 张可视化工作室直达卡）
 * - WorkbenchAgentModePanel：Agent 主控模式（Draft-first 会话状态条 + 6 张 AI 协作与整书优化卡）
 */

import { useRef, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import {
  Activity,
  ArrowRight,
  Backpack,
  BookMarked,
  BookOpen,
  Bot,
  Check,
  Clapperboard,
  Clock,
  Compass,
  FileSearch,
  Gauge,
  GitBranch,
  GitFork,
  Globe2,
  LayoutDashboard,
  ListChecks,
  ListOrdered,
  ListTree,
  Network,
  PenTool,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Users,
  Wand2,
  type LucideIcon,
} from "lucide-react"
import type { WikiState } from "@/stores/wiki-store"
import type {
  CreationStepItem,
  WorkbenchCreationProgress,
  WorkbenchMode,
} from "./workbench-creation-stepper"

type NavView = WikiState["activeView"]
type OptimizationMode = "legacy_polish" | "serial_threshold_repair"

const MODE_OPTIONS: readonly { id: WorkbenchMode; labelKey: string; icon: LucideIcon }[] = [
  { id: "step_by_step", labelKey: "wb.mode.stepByStep", icon: ListOrdered },
  { id: "canvas_node", labelKey: "wb.mode.canvasNode", icon: Network },
  { id: "agent_copilot", labelKey: "wb.mode.agentCopilot", icon: Bot },
]

export function WorkbenchModeTabs({
  mode,
  onChange,
}: {
  mode: WorkbenchMode
  onChange: (next: WorkbenchMode) => void
}) {
  const { t } = useTranslation()
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null
    if (event.key === "ArrowRight") nextIndex = (index + 1) % MODE_OPTIONS.length
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + MODE_OPTIONS.length) % MODE_OPTIONS.length
    else if (event.key === "Home") nextIndex = 0
    else if (event.key === "End") nextIndex = MODE_OPTIONS.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const target = MODE_OPTIONS[nextIndex]
    if (!target) return
    onChange(target.id)
    tabRefs.current[nextIndex]?.focus()
  }

  return (
    <div
      role="tablist"
      aria-label={t("wb.mode.ariaLabel")}
      data-testid="workbench-mode-tabs"
      className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-secondary/70 p-1"
    >
      {MODE_OPTIONS.map((option, index) => {
        const Icon = option.icon
        const active = option.id === mode
        return (
          <button
            key={option.id}
            id={`workbench-mode-tab-${option.id}`}
            ref={(el) => {
              tabRefs.current[index] = el
            }}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`workbench-mode-panel-${option.id}`}
            tabIndex={active ? 0 : -1}
            data-testid={`workbench-mode-${option.id}`}
            onClick={() => onChange(option.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              active
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            }`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t(option.labelKey)}</span>
          </button>
        )
      })}
    </div>
  )
}

export function WorkbenchNoProjectHero({ onOpenView }: { onOpenView: (view: NavView) => void }) {
  const { t } = useTranslation()
  return (
    <section
      className="editorial-paper-sheet mb-5 p-5 sm:p-6"
      data-testid="workbench-no-project-hero"
    >
      <div className="flex flex-col gap-4 @lg/main:flex-row @lg/main:items-center @lg/main:justify-between">
        <div className="space-y-1.5">
          <span className="inline-flex rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
            {t("wb.emptyHero.badge")}
          </span>
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            {t("wb.emptyHero.title")}
          </h2>
          <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
            {t("wb.emptyHero.desc")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="workbench-empty-director"
            onClick={() => onOpenView("director")}
            className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Clapperboard className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("wb.emptyHero.newBookCta")}</span>
          </button>
          <button
            type="button"
            data-testid="workbench-empty-bookshelf"
            onClick={() => onOpenView("bookshelf")}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <BookMarked className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("wb.emptyHero.bookshelfCta")}</span>
          </button>
          <button
            type="button"
            data-testid="workbench-empty-dismantle"
            onClick={() => onOpenView("bookAnalysis")}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <BookOpen className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("wb.emptyHero.dismantleCta")}</span>
          </button>
        </div>
      </div>
    </section>
  )
}

function stepOrderBadgeClass(step: CreationStepItem): string {
  if (step.status === "done") return "border border-success/45 bg-success/15 text-success-foreground"
  if (step.tone === "draft") return "border border-info/45 bg-info/15 text-info-foreground"
  if (step.tone === "repair") return "border border-warning/50 bg-warning/20 text-warning-foreground"
  if (step.status === "in_progress") return "bg-primary text-primary-foreground"
  return "bg-secondary text-muted-foreground"
}

function stepCardBorderClass(step: CreationStepItem): string {
  if (step.tone === "draft") return "border-info/45 bg-info/10 hover:border-info"
  if (step.tone === "repair") return "border-warning/45 bg-warning/10 hover:border-warning"
  if (step.status === "done") return "border-success/35 bg-background/70 hover:border-primary/50 hover:bg-accent/40"
  if (step.status === "in_progress") return "border-primary/45 bg-primary/5 hover:bg-primary/10"
  return "border-border/75 bg-background/50 hover:border-primary/40 hover:bg-accent/40"
}

export function WorkbenchCreationStepper({
  progress,
  onOpenView,
  onOpenWorkstation,
}: {
  progress: WorkbenchCreationProgress
  onOpenView: (view: NavView) => void
  onOpenWorkstation: () => void
}) {
  const { t } = useTranslation()
  const pct = Math.round((progress.completedSteps / Math.max(progress.totalSteps, 1)) * 100)

  return (
    <section
      className="editorial-paper-sheet mb-5 p-5"
      data-testid="workbench-creation-stepper"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            {t("wb.stepper.title")}
          </h2>
          <p className="text-xs text-muted-foreground">{t("wb.stepper.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2.5">
          <span
            data-testid="workbench-stepper-summary"
            className="rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium tabular-nums text-foreground"
          >
            {t("wb.stepper.progressSummary", {
              done: progress.completedSteps,
              total: progress.totalSteps,
            })}
          </span>
          <div className="hidden h-1.5 w-24 overflow-hidden rounded-full bg-secondary sm:block">
            <div
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2.5 @md/main:grid-cols-4 @3xl/main:grid-cols-7">
        {progress.steps.map((step) => (
          <button
            key={step.id}
            type="button"
            data-testid={`workbench-step-${step.id}`}
            data-step-status={step.status}
            onClick={() => (step.openWorkstation ? onOpenWorkstation() : onOpenView(step.targetView))}
            className={`group flex min-w-0 flex-col justify-between gap-2 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${stepCardBorderClass(step)}`}
          >
            <div className="flex items-center justify-between gap-1">
              <span
                className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${stepOrderBadgeClass(step)}`}
              >
                {step.status === "done" ? <Check className="h-3 w-3" aria-hidden="true" /> : step.order}
              </span>
              {step.badgeKey ? (
                <span className="shrink-0 whitespace-nowrap rounded-full border border-border/70 bg-card px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-foreground">
                  {t(step.badgeKey)}
                  {step.count !== null && step.count > 0 && progress.loaded ? `·${step.count}` : ""}
                </span>
              ) : step.count !== null && progress.loaded ? (
                <span className="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground">
                  {step.count}
                </span>
              ) : null}
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-foreground group-hover:text-primary">
                {t(step.titleKey)}
              </div>
              <div className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">
                {t(step.hintKey)}
              </div>
            </div>
          </button>
        ))}
      </div>
    </section>
  )
}

interface CraftToolItem {
  readonly id: string
  readonly titleKey: string
  readonly descKey: string
  readonly icon: LucideIcon
  readonly count?: number
  readonly onClick: () => void
}

interface CraftToolGroup {
  readonly id: string
  readonly titleKey: string
  readonly items: readonly CraftToolItem[]
}

function buildCraftToolGroups(
  progress: WorkbenchCreationProgress,
  onOpenView: (view: NavView) => void,
  onOpenWorkstation: () => void,
): readonly CraftToolGroup[] {
  const reviewQueueCount = progress.pendingDraftChapters + progress.repairChapters
  return [
    {
      id: "narrative",
      titleKey: "wb.craft.groupNarrative",
      items: [
        {
          id: "foreshadowingMap",
          titleKey: "wb.craft.foreshadowTimeline",
          descKey: "wb.craft.foreshadowTimelineDesc",
          icon: GitFork,
          count: progress.openForeshadowingCount > 0 ? progress.openForeshadowingCount : undefined,
          onClick: () => onOpenView("foreshadowingMap"),
        },
        {
          id: "storylineStudio",
          titleKey: "wb.craft.storylineStudio",
          descKey: "wb.craft.storylineStudioDesc",
          icon: GitBranch,
          onClick: () => onOpenView("storylineStudio"),
        },
        {
          id: "storyChronicle",
          titleKey: "wb.craft.storyChronicle",
          descKey: "wb.craft.storyChronicleDesc",
          icon: Clock,
          onClick: () => onOpenView("storyChronicle"),
        },
        {
          id: "characterStudio",
          titleKey: "wb.craft.characterCognition",
          descKey: "wb.craft.characterCognitionDesc",
          icon: Users,
          count: progress.characterCount > 0 ? progress.characterCount : undefined,
          onClick: onOpenWorkstation,
        },
        {
          id: "stateLedger",
          titleKey: "wb.craft.stateLedger",
          descKey: "wb.craft.stateLedgerDesc",
          icon: Backpack,
          onClick: () => onOpenView("stateLedger"),
        },
        {
          id: "sceneBeats",
          titleKey: "wb.craft.sceneBeats",
          descKey: "wb.craft.sceneBeatsDesc",
          icon: ListTree,
          onClick: () => onOpenView("sceneBeats"),
        },
        {
          id: "canonEditor",
          titleKey: "wb.craft.canonConsistency",
          descKey: "wb.craft.canonConsistencyDesc",
          icon: ScrollText,
          count: progress.entityCount > 0 ? progress.entityCount : undefined,
          onClick: () => onOpenView("canonEditor"),
        },
      ],
    },
    {
      id: "polish",
      titleKey: "wb.craft.groupPolish",
      items: [
        {
          id: "reviewCenter",
          titleKey: "wb.craft.revisionGate",
          descKey: "wb.craft.revisionGateDesc",
          icon: ShieldCheck,
          count: reviewQueueCount > 0 ? reviewQueueCount : undefined,
          onClick: () => onOpenView("reviewCenter"),
        },
        {
          id: "revisionImpact",
          titleKey: "wb.craft.revisionImpact",
          descKey: "wb.craft.revisionImpactDesc",
          icon: Activity,
          onClick: () => onOpenView("revisionImpact"),
        },
        {
          id: "followUpCenter",
          titleKey: "wb.craft.followUpDrafts",
          descKey: "wb.craft.followUpDraftsDesc",
          icon: ListChecks,
          onClick: () => onOpenView("followUpCenter"),
        },
        {
          id: "styleEngine",
          titleKey: "wb.craft.styleDeAi",
          descKey: "wb.craft.styleDeAiDesc",
          icon: SlidersHorizontal,
          onClick: () => onOpenView("styleEngine"),
        },
      ],
    },
    {
      id: "reference",
      titleKey: "wb.craft.groupReference",
      items: [
        {
          id: "bookAnalysis",
          titleKey: "wb.craft.dismantleLibrary",
          descKey: "wb.craft.dismantleLibraryDesc",
          icon: FileSearch,
          onClick: () => onOpenView("bookAnalysis"),
        },
        {
          id: "knowledgeLibrary",
          titleKey: "wb.craft.knowledgeResearch",
          descKey: "wb.craft.knowledgeResearchDesc",
          icon: BookOpen,
          onClick: () => onOpenView("knowledgeLibrary"),
        },
        {
          id: "storySimulation",
          titleKey: "wb.craft.storySimulation",
          descKey: "wb.craft.storySimulationDesc",
          icon: Compass,
          onClick: () => onOpenView("storySimulation"),
        },
      ],
    },
  ]
}

export function WorkbenchCraftToolbox({
  progress,
  onOpenView,
  onOpenWorkstation,
}: {
  progress: WorkbenchCreationProgress
  onOpenView: (view: NavView) => void
  onOpenWorkstation: () => void
}) {
  const { t } = useTranslation()
  const groups = buildCraftToolGroups(progress, onOpenView, onOpenWorkstation)

  return (
    <section
      className="editorial-paper-sheet mb-5 p-5"
      data-testid="workbench-craft-toolbox"
    >
      <div className="mb-4">
        <h2 className="text-sm font-semibold tracking-tight text-foreground">
          {t("wb.craft.title")}
        </h2>
        <p className="text-xs text-muted-foreground">{t("wb.craft.subtitle")}</p>
      </div>
      <div className="grid grid-cols-1 gap-4 @lg/main:grid-cols-3">
        {groups.map((group) => (
          <div key={group.id} className="flex flex-col gap-2">
            <h3 className="text-xs font-semibold text-muted-foreground">{t(group.titleKey)}</h3>
            <div className="grid flex-1 auto-rows-fr gap-2">
              {group.items.map((item) => {
                const Icon = item.icon
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`workbench-craft-${item.id}`}
                    onClick={item.onClick}
                    className="group flex h-full min-h-[4.25rem] w-full items-start gap-2.5 rounded-lg border border-border/75 bg-background/55 px-3 py-2.5 text-left transition-colors hover:border-primary/45 hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground transition-colors group-hover:bg-primary/15 group-hover:text-primary">
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium text-foreground">
                          {t(item.titleKey)}
                        </span>
                        {typeof item.count === "number" ? (
                          <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-foreground">
                            {item.count}
                          </span>
                        ) : null}
                      </span>
                      <span className="mt-0.5 block line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                        {t(item.descKey)}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

function buildCanvasStudioCards(
  progress: WorkbenchCreationProgress,
  showLiveCounts: boolean,
  t: (key: string, opts?: Record<string, unknown>) => string,
): readonly {
  id: string
  view: NavView
  icon: LucideIcon
  titleKey: string
  descKey: string
  metricText?: string
}[] {
  return [
    {
      id: "graph",
      view: "graph",
      icon: Network,
      titleKey: "wb.canvasMode.graphTitle",
      descKey: "wb.canvasMode.graphDesc",
      metricText: showLiveCounts ? t("wb.canvasMode.nodesMetric", { count: progress.entityCount + progress.characterCount }) : undefined,
    },
    {
      id: "worldLibrary",
      view: "worldLibrary",
      icon: Globe2,
      titleKey: "wb.canvasMode.worldTitle",
      descKey: "wb.canvasMode.worldDesc",
      metricText: showLiveCounts ? t("wb.canvasMode.entitiesMetric", { count: progress.entityCount }) : undefined,
    },
    {
      id: "sceneBeats",
      view: "sceneBeats",
      icon: ListTree,
      titleKey: "wb.canvasMode.sceneBeatsTitle",
      descKey: "wb.canvasMode.sceneBeatsDesc",
      metricText: showLiveCounts ? t("wb.canvasMode.chaptersMetric", { count: progress.chapterCount }) : undefined,
    },
    {
      id: "stateLedger",
      view: "stateLedger",
      icon: Backpack,
      titleKey: "wb.canvasMode.stateLedgerTitle",
      descKey: "wb.canvasMode.stateLedgerDesc",
      metricText: showLiveCounts ? t("wb.canvasMode.charactersMetric", { count: progress.characterCount }) : undefined,
    },
    {
      id: "reviewCenter",
      view: "reviewCenter",
      icon: LayoutDashboard,
      titleKey: "wb.canvasMode.storyboardTitle",
      descKey: "wb.canvasMode.storyboardDesc",
      metricText: showLiveCounts ? t("wb.canvasMode.chaptersMetric", { count: progress.chapterCount }) : undefined,
    },
    {
      id: "statusDashboard",
      view: "statusDashboard",
      icon: Gauge,
      titleKey: "wb.canvasMode.timelineTitle",
      descKey: "wb.canvasMode.timelineDesc",
      metricText: showLiveCounts ? t("wb.canvasMode.foreshadowMetric", { count: progress.openForeshadowingCount }) : undefined,
    },
    {
      id: "revisionImpact",
      view: "revisionImpact",
      icon: Activity,
      titleKey: "wb.canvasMode.revisionImpactTitle",
      descKey: "wb.canvasMode.revisionImpactDesc",
    },
    {
      id: "storylineStudio",
      view: "storylineStudio",
      icon: GitBranch,
      titleKey: "wb.canvasMode.storylineTitle",
      descKey: "wb.canvasMode.storylineDesc",
    },
    {
      id: "storyChronicle",
      view: "storyChronicle",
      icon: Clock,
      titleKey: "wb.canvasMode.chronicleTitle",
      descKey: "wb.canvasMode.chronicleDesc",
    },
  ]
}

export function WorkbenchCanvasModePanel({
  progress,
  onOpenView,
}: {
  progress: WorkbenchCreationProgress
  onOpenView: (view: NavView) => void
}) {
  const { t } = useTranslation()
  const showLiveCounts = progress.hasProject && progress.loaded
  const stats = [
    { id: "entities", labelKey: "wb.canvasMode.statEntities", value: progress.entityCount },
    { id: "characters", labelKey: "wb.canvasMode.statCharacters", value: progress.characterCount },
    { id: "chapters", labelKey: "wb.canvasMode.statChapters", value: progress.chapterCount },
    { id: "foreshadowing", labelKey: "wb.canvasMode.statForeshadowing", value: progress.openForeshadowingCount },
  ]
  const studios = buildCanvasStudioCards(progress, showLiveCounts, t)

  return (
    <section
      className="editorial-paper-sheet mb-5 p-5 sm:p-6"
      data-testid="workbench-canvas-mode"
    >
      <div className="mb-4 space-y-1">
        <span className="inline-flex rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
          {t("wb.canvasMode.badge")}
        </span>
        <h2 className="text-base font-semibold tracking-tight text-foreground">
          {t("wb.canvasMode.title")}
        </h2>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("wb.canvasMode.subtitle")}
        </p>
      </div>

      <div className="mb-5 grid grid-cols-2 gap-2.5 @md/main:grid-cols-4">
        {stats.map((stat) => (
          <div
            key={stat.id}
            data-testid={`workbench-canvas-stat-${stat.id}`}
            className="rounded-xl border border-border/75 bg-background/60 px-3.5 py-2.5"
          >
            <div className="text-[11px] text-muted-foreground">{t(stat.labelKey)}</div>
            <div className="mt-1 text-lg font-semibold tabular-nums text-foreground">
              {showLiveCounts ? stat.value : "—"}
            </div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-3 @md/main:grid-cols-2 @2xl/main:grid-cols-3">
        {studios.map((studio) => {
          const Icon = studio.icon
          return (
            <button
              key={studio.id}
              type="button"
              data-testid={`workbench-canvas-card-${studio.id}`}
              onClick={() => onOpenView(studio.view)}
              className="editorial-press group flex flex-col justify-between gap-3 rounded-xl border border-border/80 bg-background/65 p-4 text-left transition-colors hover:border-primary/50 hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex items-start justify-between gap-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-primary">
                  <Icon className="h-4 w-4" aria-hidden="true" />
                </span>
                {studio.metricText ? (
                  <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium tabular-nums text-foreground">
                    {studio.metricText}
                  </span>
                ) : null}
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  <span>{t(studio.titleKey)}</span>
                  <ArrowRight className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" aria-hidden="true" />
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">{t(studio.descKey)}</p>
              </div>
            </button>
          )
        })}
      </div>
    </section>
  )
}

function resolveAgentBannerMeta(
  progress: WorkbenchCreationProgress,
  t: (key: string, opts?: Record<string, unknown>) => string,
): {
  status: "draft" | "repair" | "neutral" | "clean"
  containerClass: string
  dotClass: string
  label: string
} {
  if (progress.hasPendingDraft) {
    return {
      status: "draft",
      containerClass: "border-info/50 bg-info/15 text-foreground",
      dotClass: "bg-info",
      label: t("wb.agentMode.draftPendingNotice", { status: progress.pendingDraftStatus ?? "ready" }),
    }
  }
  if (progress.repairChapters > 0) {
    return {
      status: "repair",
      containerClass: "border-warning/50 bg-warning/15 text-foreground",
      dotClass: "bg-warning",
      label: t("wb.agentMode.repairNeededNotice", { count: progress.repairChapters }),
    }
  }
  if (!progress.hasProject || !progress.loaded) {
    return {
      status: "neutral",
      containerClass: "border-border/80 bg-secondary/70 text-muted-foreground",
      dotClass: "bg-muted-foreground/60",
      label: !progress.hasProject ? t("wb.agentMode.noProjectNotice") : t("wb.agentMode.loadingNotice"),
    }
  }
  return {
    status: "clean",
    containerClass: "border-success/40 bg-success/10 text-foreground",
    dotClass: "bg-success",
    label: t("wb.agentMode.draftCleanNotice"),
  }
}

export function WorkbenchAgentModePanel({
  progress,
  onOpenView,
  onOpenOptimization,
}: {
  progress: WorkbenchCreationProgress
  onOpenView: (view: NavView) => void
  onOpenOptimization: (mode: OptimizationMode) => void
}) {
  const { t } = useTranslation()
  const banner = resolveAgentBannerMeta(progress, t)
  const actions: readonly {
    id: string
    icon: LucideIcon
    titleKey: string
    descKey: string
    primary?: boolean
    onClick: () => void
  }[] = [
    {
      id: "mainControl",
      icon: Sparkles,
      titleKey: "wb.agentMode.mainControlTitle",
      descKey: "wb.agentMode.mainControlDesc",
      primary: true,
      onClick: () => onOpenView("mainControl"),
    },
    {
      id: "director",
      icon: Clapperboard,
      titleKey: "wb.agentMode.directorTitle",
      descKey: "wb.agentMode.directorDesc",
      onClick: () => onOpenView("director"),
    },
    {
      id: "legacyPolish",
      icon: Wand2,
      titleKey: "wb.agentMode.legacyPolishTitle",
      descKey: "wb.agentMode.legacyPolishDesc",
      onClick: () => onOpenOptimization("legacy_polish"),
    },
    {
      id: "serialRepair",
      icon: ShieldCheck,
      titleKey: "wb.agentMode.serialRepairTitle",
      descKey: "wb.agentMode.serialRepairDesc",
      onClick: () => onOpenOptimization("serial_threshold_repair"),
    },
    {
      id: "creativeHub",
      icon: PenTool,
      titleKey: "wb.agentMode.creativeHubTitle",
      descKey: "wb.agentMode.creativeHubDesc",
      onClick: () => onOpenView("creativeHub"),
    },
    {
      id: "antigravityAcp",
      icon: Bot,
      titleKey: "wb.agentMode.acpTitle",
      descKey: "wb.agentMode.acpDesc",
      onClick: () => onOpenView("antigravityAcp"),
    },
  ]

  return (
    <section
      className="editorial-paper-sheet mb-5 p-5 sm:p-6"
      data-testid="workbench-agent-mode"
    >
      <div className="mb-4 flex flex-col gap-3 @md/main:flex-row @md/main:items-center @md/main:justify-between">
        <div className="space-y-1">
          <span className="inline-flex rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
            {t("wb.agentMode.badge")}
          </span>
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            {t("wb.agentMode.title")}
          </h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("wb.agentMode.subtitle")}
          </p>
        </div>
        <div
          data-testid="workbench-agent-draft-banner"
          data-agent-status={banner.status}
          className={`inline-flex shrink-0 items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium ${banner.containerClass}`}
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${banner.dotClass}`} aria-hidden="true" />
          <span>{banner.label}</span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 @md/main:grid-cols-2 @2xl/main:grid-cols-3">
        {actions.map((action) => {
          const Icon = action.icon
          return (
            <button
              key={action.id}
              type="button"
              data-testid={`workbench-agent-card-${action.id}`}
              onClick={action.onClick}
              className={`editorial-press group flex flex-col justify-between gap-2.5 rounded-xl border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                action.primary
                  ? "border-primary/45 bg-primary/5 hover:bg-primary/10"
                  : "border-border/80 bg-background/60 hover:border-primary/45 hover:bg-accent/50"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-primary">
                  <Icon className="h-4 w-4" aria-hidden="true" />
                </span>
                <ArrowRight className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <div className="text-sm font-semibold text-foreground">{t(action.titleKey)}</div>
                <p className="text-xs leading-relaxed text-muted-foreground">{t(action.descKey)}</p>
              </div>
            </button>
          )
        })}
      </div>
    </section>
  )
}
