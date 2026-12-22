// SPDX-License-Identifier: GPL-3.0-only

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
    <div
      role="status"
      aria-live="polite"
      data-testid="view-loading-skeleton"
      className="flex h-full w-full flex-col gap-5 p-6"
    >
      <span className="sr-only">{t("common.loading")}</span>
      <div className="flex items-center justify-between gap-4">
        <div className="h-6 w-48 animate-pulse rounded-lg bg-muted/70" />
        <div className="h-7 w-24 animate-pulse rounded-lg bg-muted/60" />
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="h-24 animate-pulse rounded-xl border border-border/40 bg-muted/45" />
        <div className="h-24 animate-pulse rounded-xl border border-border/40 bg-muted/45" />
        <div className="h-24 animate-pulse rounded-xl border border-border/40 bg-muted/45" />
      </div>
      <div className="flex flex-1 flex-col gap-3 rounded-xl border border-border/40 bg-muted/30 p-5">
        <div className="h-4 w-2/5 animate-pulse rounded bg-muted/70" />
        <div className="h-3.5 w-full animate-pulse rounded bg-muted/55" />
        <div className="h-3.5 w-11/12 animate-pulse rounded bg-muted/55" />
        <div className="h-3.5 w-4/5 animate-pulse rounded bg-muted/55" />
      </div>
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

function renderPrimaryWorkspaceView(
  activeView: string,
  novelMode: boolean,
  projectId: string,
  projectPath: string,
): React.ReactNode | null {
  switch (activeView) {
    case "settings":
      return <Suspense fallback={<LoadingView />}><SettingsView /></Suspense>
    case "sources":
      return <Suspense fallback={<LoadingView />}><SourcesView /></Suspense>
    case "search":
      return <Suspense fallback={<LoadingView />}><SearchView /></Suspense>
    case "soul":
      return <Suspense fallback={<LoadingView />}><SoulView /></Suspense>
    case "storySimulation":
      return <Suspense fallback={<LoadingView />}><StorySimulationView /></Suspense>
    case "skillLibrary":
    case "writingSkillLibrary":
    case "skillFavorites":
      return <Suspense fallback={<LoadingView />}><UnifiedSkillLibraryView /></Suspense>
    case "lint":
      return <Suspense fallback={<LoadingView />}>{novelMode ? <MemoryCenterView /> : <LintView />}</Suspense>
    case "graph":
      return <Suspense fallback={<LoadingView />}><GraphView /></Suspense>
    case "reviewCenter":
      return <Suspense fallback={<LoadingView />}><ReviewCenterView /></Suspense>
    case "bookAnalysis":
      return <Suspense fallback={<LoadingView />}><BookAnalysisView /></Suspense>
    case "backupExport":
      return <Suspense fallback={<LoadingView />}><BackupExportView /></Suspense>
    case "diagnosticsCenter":
      return <Suspense fallback={<LoadingView />}><DiagnosticsCenterView /></Suspense>
    case "canonEditor":
      return <Suspense fallback={<LoadingView />}><CanonEditor projectId={projectPath} /></Suspense>
    case "director":
      return <Suspense fallback={<LoadingView />}><DirectorView projectId={projectPath} /></Suspense>
    case "moduleHeatmap":
      return <Suspense fallback={<LoadingView />}><ModuleHeatmapView projectId={projectId} /></Suspense>
    case "pipelineMotion":
      return <Suspense fallback={<LoadingView />}><PipelineMotionView projectPath={projectPath} /></Suspense>
    case "liveExecution":
      return <Suspense fallback={<LoadingView />}><LiveExecutionView projectPath={projectPath} /></Suspense>
    case "followUpCenter":
      return <Suspense fallback={<LoadingView />}><FollowupCenterView projectPath={projectPath} /></Suspense>
    default:
      return null
  }
}

function renderCreativeStudioView(
  activeView: string,
  projectId: string,
  projectPath: string,
): React.ReactNode {
  switch (activeView) {
    case "creativeHub":
      return <Suspense fallback={<LoadingView />}><CreativeHubView projectPath={projectPath} /></Suspense>
    case "bookshelf":
      return <Suspense fallback={<LoadingView />}><BookshelfView projectPath={projectPath} /></Suspense>
    case "genreLibrary":
      return <Suspense fallback={<LoadingView />}><GenreLibraryView projectPath={projectPath} /></Suspense>
    case "storyModeLibrary":
      return <Suspense fallback={<LoadingView />}><StoryModeLibraryView projectPath={projectPath} /></Suspense>
    case "titleStudio":
      return <Suspense fallback={<LoadingView />}><TitleStudioView projectPath={projectPath} /></Suspense>
    case "styleEngine":
      return <Suspense fallback={<LoadingView />}><StyleEngineView projectPath={projectPath} /></Suspense>
    case "antiAiRules":
      return <Suspense fallback={<LoadingView />}><AntiAiRulesView projectPath={projectPath} /></Suspense>
    case "modelRoutes":
      return <Suspense fallback={<LoadingView />}><ModelRoutesView projectPath={projectPath} /></Suspense>
    case "mcpManager":
      return <Suspense fallback={<LoadingView />}><McpManagerView projectPath={projectPath} /></Suspense>
    case "antigravityAcp":
      return <Suspense fallback={<LoadingView />}><AntigravityAcpView /></Suspense>
    case "workflowEditor":
      return <Suspense fallback={<LoadingView />}><WorkflowEditorView projectPath={projectPath} /></Suspense>
    case "marketRadar":
      return <Suspense fallback={<LoadingView />}><MarketRadarView projectPath={projectPath} /></Suspense>
    case "help":
      return <Suspense fallback={<LoadingView />}><HelpView projectPath={projectPath} /></Suspense>
    case "exportCenter":
      return <Suspense fallback={<LoadingView />}><ExportCenterView projectPath={projectPath} /></Suspense>
    case "mainControl":
      return <Suspense fallback={<LoadingView />}><MainControlView projectId={projectId} /></Suspense>
    case "dataManager":
      return <Suspense fallback={<LoadingView />}><DataManagerView /></Suspense>
    case "worldLibrary":
      return <Suspense fallback={<LoadingView />}><WorldLibraryView /></Suspense>
    case "knowledgeLibrary":
      return <Suspense fallback={<LoadingView />}><AssetLibraryView projectPath={projectPath} /></Suspense>
    case "workbench":
      return <Suspense fallback={<LoadingView />}><WorkbenchView /></Suspense>
    default:
      return <Suspense fallback={<LoadingView />}><ChatPanel /></Suspense>
  }
}

export function ContentArea() {
  const activeView = useWikiStore((s) => s.activeView)
  const novelMode = useWikiStore((s) => s.novelMode)
  const projectId = useWikiStore((s) => s.project?.id ?? "")
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const showWritingWorkspace = activeView === "wiki" || activeView === "trash"
  const showPlannedView = !showWritingWorkspace && isPlannedView(activeView)
  const extendedStudioContent =
    !showWritingWorkspace && !showPlannedView ? renderExtendedStudioView(activeView) : null

  const content = showWritingWorkspace
    ? <WritingWorkspace />
    : showPlannedView
      ? <PlannedView view={activeView} />
      : extendedStudioContent
        ?? renderPrimaryWorkspaceView(activeView, novelMode, projectId, projectPath)
        ?? renderCreativeStudioView(activeView, projectId, projectPath)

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
