// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { Suspense, lazy } from "react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { ErrorBoundary } from "@/components/error-boundary"
import { WritingWorkspace } from "./writing-workspace"
import { PlannedView } from "./planned-view"
import { isPlannedView } from "./planned-views"

const SearchView = lazy(async () => {
  const mod = await import("@/components/search/search-view")
  return { default: mod.SearchView }
})

const ChatPanel = lazy(async () => {
  const mod = await import("@/components/chat/chat-panel")
  return { default: mod.ChatPanel }
})

const SettingsView = lazy(async () => {
  const mod = await import("@/components/settings/settings-view")
  return { default: mod.SettingsView }
})

const SourcesView = lazy(async () => {
  const mod = await import("@/components/sources/sources-view")
  return { default: mod.SourcesView }
})

const LintView = lazy(async () => {
  const mod = await import("@/components/lint/lint-view")
  return { default: mod.LintView }
})

const MemoryCenterView = lazy(async () => {
  const mod = await import("@/components/novel/memory-center-view")
  return { default: mod.MemoryCenterView }
})

const GraphView = lazy(async () => {
  const mod = await import("@/components/graph/graph-view")
  return { default: mod.GraphView }
})

const StatusDashboardView = lazy(async () => {
  const mod = await import("@/components/novel/status-dashboard-view")
  return { default: mod.StatusDashboardView }
})

const StorySimulationView = lazy(() => import("@/components/novel/story-simulation/story-simulation-view").then((m) => ({ default: m.StorySimulationView })))
const UnifiedSkillLibraryView = lazy(() => import("@/components/skill-library/unified-skill-library-view").then((m) => ({ default: m.UnifiedSkillLibraryView })))
const DataManagerView = lazy(() => import("@/components/novel/data-manager-view").then((m) => ({ default: m.DataManagerView })))
const AssetLibraryView = lazy(() => import("@/components/novel/asset-library-view").then((m) => ({ default: m.AssetLibraryView })))
const WorldLibraryView = lazy(() => import("@/components/novel/world-library-view").then((m) => ({ default: m.WorldLibraryView })))
const WorkbenchView = lazy(() => import("./workbench-view").then((m) => ({ default: m.WorkbenchView })))
const SoulView = lazy(async () => {
  const mod = await import("@/components/novel/soul-view")
  return { default: mod.SoulView }
})

const ReviewCenterView = lazy(async () => {
  const mod = await import("@/components/review/review-center-view")
  return { default: mod.ReviewCenterView }
})

const BookAnalysisView = lazy(async () => {
  const mod = await import("@/components/novel/book-analysis-view")
  return { default: mod.BookAnalysisView }
})

const BackupExportView = lazy(async () => {
  const mod = await import("@/components/novel/backup-export-view")
  return { default: mod.BackupExportView }
})

const DiagnosticsCenterView = lazy(async () => {
  const mod = await import("@/components/novel/diagnostics-center")
  return { default: mod.DiagnosticsCenterView }
})

const CanonEditor = lazy(async () => {
  const mod = await import("@/components/canon-editor/canon-editor")
  return { default: mod.CanonEditor }
})

const DirectorView = lazy(async () => {
  const mod = await import("@/components/novel/director-view")
  return { default: mod.DirectorView }
})

const ModuleHeatmapView = lazy(async () => {
  const mod = await import("@/components/novel/module-heatmap-view")
  return { default: mod.ModuleHeatmapView }
})

const PipelineMotionView = lazy(async () => {
  const mod = await import("@/components/novel/pipeline-motion-view")
  return { default: mod.PipelineMotionView }
})

const LiveExecutionView = lazy(async () => {
  const mod = await import("@/components/novel/live-execution-view")
  return { default: mod.LiveExecutionView }
})

const FollowupCenterView = lazy(async () => {
  const mod = await import("@/components/novel/followup-center-view")
  return { default: mod.FollowupCenterView }
})

const CreativeHubView = lazy(async () => {
  const mod = await import("@/components/novel/creative-hub-view")
  return { default: mod.CreativeHubView }
})

const BookshelfView = lazy(async () => {
  const mod = await import("@/components/novel/bookshelf-view")
  return { default: mod.BookshelfView }
})

const GenreLibraryView = lazy(async () => {
  const mod = await import("@/components/novel/genre-library-view")
  return { default: mod.GenreLibraryView }
})

const StoryModeLibraryView = lazy(async () => {
  const mod = await import("@/components/novel/story-mode-library-view")
  return { default: mod.StoryModeLibraryView }
})

const TitleStudioView = lazy(async () => {
  const mod = await import("@/components/novel/title-studio-view")
  return { default: mod.TitleStudioView }
})

const StyleEngineView = lazy(async () => {
  const mod = await import("@/components/novel/style-engine-view")
  return { default: mod.StyleEngineView }
})

const AntiAiRulesView = lazy(async () => {
  const mod = await import("@/components/novel/anti-ai-rules-view")
  return { default: mod.AntiAiRulesView }
})

const ModelRoutesView = lazy(async () => {
  const mod = await import("@/components/novel/model-routes-view")
  return { default: mod.ModelRoutesView }
})

const McpManagerView = lazy(async () => {
  const mod = await import("@/components/novel/mcp-manager-view")
  return { default: mod.McpManagerView }
})

const AntigravityAcpView = lazy(async () => {
  const mod = await import("@/components/novel/antigravity-acp-view")
  return { default: mod.AntigravityAcpView }
})

const WorkflowEditorView = lazy(async () => {
  const mod = await import("@/components/novel/workflow-editor-view")
  return { default: mod.WorkflowEditorView }
})

const MarketRadarView = lazy(async () => {
  const mod = await import("@/components/novel/market-radar-view")
  return { default: mod.MarketRadarView }
})

const HelpView = lazy(async () => {
  const mod = await import("@/components/novel/help-view")
  return { default: mod.HelpView }
})

const ExportCenterView = lazy(async () => {
  const mod = await import("@/components/novel/export-center-view")
  return { default: mod.ExportCenterView }
})

const MainControlView = lazy(async () => {
  const mod = await import("@/components/novel/main-control-view")
  return { default: mod.MainControlView }
})

const ForeshadowingStudioView = lazy(async () => {
  const mod = await import("@/components/novel/foreshadowing-studio-view")
  return { default: mod.ForeshadowingStudioView }
})

const StateLedgerView = lazy(async () => {
  const mod = await import("@/components/novel/state-ledger-view")
  return { default: mod.StateLedgerView }
})

const SceneBeatsView = lazy(async () => {
  const mod = await import("@/components/novel/scene-beats-view")
  return { default: mod.SceneBeatsView }
})

const RevisionImpactView = lazy(async () => {
  const mod = await import("@/components/novel/revision-impact-view")
  return { default: mod.RevisionImpactView }
})

const StorylineStudioView = lazy(async () => {
  const mod = await import("@/components/novel/storyline-studio-view")
  return { default: mod.StorylineStudioView }
})

const StoryChronicleView = lazy(async () => {
  const mod = await import("@/components/novel/story-chronicle-view")
  return { default: mod.StoryChronicleView }
})

function LoadingView() {
  const { t } = useTranslation()
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
      <span>{t("common.loading")}</span>
    </div>
  )
}

function renderExtendedStudioView(activeView: string) {
  switch (activeView) {
    case "statusDashboard":
      return <Suspense fallback={<LoadingView />}><StatusDashboardView /></Suspense>
    case "foreshadowingMap":
      return <Suspense fallback={<LoadingView />}><ForeshadowingStudioView /></Suspense>
    case "stateLedger":
      return <Suspense fallback={<LoadingView />}><StateLedgerView /></Suspense>
    case "sceneBeats":
      return <Suspense fallback={<LoadingView />}><SceneBeatsView /></Suspense>
    case "revisionImpact":
      return <Suspense fallback={<LoadingView />}><RevisionImpactView /></Suspense>
    case "storylineStudio":
      return <Suspense fallback={<LoadingView />}><StorylineStudioView /></Suspense>
    case "storyChronicle":
      return <Suspense fallback={<LoadingView />}><StoryChronicleView /></Suspense>
    default:
      return null
  }
}

export function ContentArea() {
  const activeView = useWikiStore((s) => s.activeView)
  const novelMode = useWikiStore((s) => s.novelMode)
  const projectId = useWikiStore((s) => s.project?.id ?? "")
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const showWritingWorkspace = activeView === "wiki" || activeView === "trash"
  // 计划态视图：已进 union（可被赋值/深链）但功能未实现，渲染如实占位的
  // PlannedView，而不是落到 default 的聊天面板（语义错误的页面）。
  const showPlannedView = !showWritingWorkspace && isPlannedView(activeView)
  const extendedStudioContent =
    !showWritingWorkspace && !showPlannedView ? renderExtendedStudioView(activeView) : null

  let content: React.ReactNode = null
  
  if (showWritingWorkspace) {
    content = <WritingWorkspace />
  } else if (showPlannedView) {
    content = <PlannedView view={activeView} />
  } else if (extendedStudioContent) {
    content = extendedStudioContent
  } else {
    switch (activeView) {
      case "settings":
        content = (
          <Suspense fallback={<LoadingView />}>
            <SettingsView />
          </Suspense>
        )
        break
      case "sources":
        content = (
          <Suspense fallback={<LoadingView />}>
            <SourcesView />
          </Suspense>
        )
        break
      case "search":
        content = <Suspense fallback={<LoadingView />}><SearchView /></Suspense>
        break
      case "soul":
        content = (
          <Suspense fallback={<LoadingView />}>
            <SoulView />
          </Suspense>
        )
        break
      case "storySimulation":
        content = (
          <Suspense fallback={<LoadingView />}>
            <StorySimulationView />
          </Suspense>
        )
        break
      case "skillLibrary":
      case "writingSkillLibrary":
      case "skillFavorites":
        content = (
          <Suspense fallback={<LoadingView />}>
            <UnifiedSkillLibraryView />
          </Suspense>
        )
        break
      case "lint":
        content = (
          <Suspense fallback={<LoadingView />}>
            {novelMode ? <MemoryCenterView /> : <LintView />}
          </Suspense>
        )
        break
      case "graph":
        content = (
          <Suspense fallback={<LoadingView />}>
            <GraphView />
          </Suspense>
        )
        break
      case "reviewCenter":
        content = (
          <Suspense fallback={<LoadingView />}>
            <ReviewCenterView />
          </Suspense>
        )
        break
      case "bookAnalysis":
        content = (
          <Suspense fallback={<LoadingView />}>
            <BookAnalysisView />
          </Suspense>
        )
        break
      case "backupExport":
        content = (
          <Suspense fallback={<LoadingView />}>
            <BackupExportView />
          </Suspense>
        )
        break
      case "diagnosticsCenter":
        content = (
          <Suspense fallback={<LoadingView />}>
            <DiagnosticsCenterView />
          </Suspense>
        )
        break
      case "canonEditor":
        content = (
          <Suspense fallback={<LoadingView />}>
            <CanonEditor projectId={projectPath} />
          </Suspense>
        )
        break
      case "director":
        content = (
          <Suspense fallback={<LoadingView />}>
            <DirectorView projectId={projectPath} />
          </Suspense>
        )
        break
      case "moduleHeatmap":
        content = (
          <Suspense fallback={<LoadingView />}>
            <ModuleHeatmapView projectId={projectId} />
          </Suspense>
        )
        break
      case "pipelineMotion":
        content = (
          <Suspense fallback={<LoadingView />}>
            <PipelineMotionView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "liveExecution":
        content = (
          <Suspense fallback={<LoadingView />}>
            <LiveExecutionView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "followUpCenter":
        content = (
          <Suspense fallback={<LoadingView />}>
            <FollowupCenterView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "creativeHub":
        content = (
          <Suspense fallback={<LoadingView />}>
            <CreativeHubView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "bookshelf":
        content = (
          <Suspense fallback={<LoadingView />}>
            <BookshelfView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "genreLibrary":
        content = (
          <Suspense fallback={<LoadingView />}>
            <GenreLibraryView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "storyModeLibrary":
        content = (
          <Suspense fallback={<LoadingView />}>
            <StoryModeLibraryView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "titleStudio":
        content = (
          <Suspense fallback={<LoadingView />}>
            <TitleStudioView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "styleEngine":
        content = (
          <Suspense fallback={<LoadingView />}>
            <StyleEngineView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "antiAiRules":
        content = (
          <Suspense fallback={<LoadingView />}>
            <AntiAiRulesView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "modelRoutes":
        content = (
          <Suspense fallback={<LoadingView />}>
            <ModelRoutesView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "mcpManager":
        content = (
          <Suspense fallback={<LoadingView />}>
            <McpManagerView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "antigravityAcp":
        content = (
          <Suspense fallback={<LoadingView />}>
            <AntigravityAcpView />
          </Suspense>
        )
        break
      case "workflowEditor":
        content = (
          <Suspense fallback={<LoadingView />}>
            <WorkflowEditorView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "marketRadar":
        content = (
          <Suspense fallback={<LoadingView />}>
            <MarketRadarView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "help":
        content = (
          <Suspense fallback={<LoadingView />}>
            <HelpView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "exportCenter":
        content = (
          <Suspense fallback={<LoadingView />}>
            <ExportCenterView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "mainControl":
        content = (
          <Suspense fallback={<LoadingView />}>
            <MainControlView projectId={projectId} />
          </Suspense>
        )
        break
      case "dataManager":
        content = (
          <Suspense fallback={<LoadingView />}>
            <DataManagerView />
          </Suspense>
        )
        break
      case "worldLibrary":
        // 世界设定库工作室（Paper Ink 三栏渐进式书卷门户）：
        // 统一读写 `.novel/world-blueprint.json`（Check #15 单写手入口 `saveWorldBlueprint` + `bumpDataVersion`）。
        content = (
          <Suspense fallback={<LoadingView />}>
            <WorldLibraryView />
          </Suspense>
        )
        break
      case "knowledgeLibrary":
        // 资产库可视化（全部库 · 守恒/健康）：数据源 .novel/asset-library/<库>.json，
        // 零新真源；装载只读，唯一写操作是用户显式点击的关系库迁移；未生成显式空态（不造条目）。
        content = (
          <Suspense fallback={<LoadingView />}>
            <AssetLibraryView projectPath={projectPath} />
          </Suspense>
        )
        break
      case "workbench":
        content = (
          <Suspense fallback={<LoadingView />}>
            <WorkbenchView />
          </Suspense>
        )
        break
      default:
        content = (
          <Suspense fallback={<LoadingView />}>
            <ChatPanel />
          </Suspense>
        )
        break
    }
  }

  // F1（Round-1 评估）：内容区单点 ErrorBoundary——任一视图（写作台/设置/图谱/评审/
  // 故事模拟/预览等）渲染崩溃时只降级内容区，不白屏整个应用；key 随视图切换重置。
  return (
    <div className="h-full w-full min-w-0">
      <ErrorBoundary key={`${projectId || "none"}:${showWritingWorkspace ? "writing" : activeView}`}>
        {content}
      </ErrorBoundary>
    </div>
  )
}
