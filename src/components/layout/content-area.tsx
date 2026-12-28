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

const GraphView = lazy(async () => {
  const mod = await import("@/components/graph/graph-view")
  return { default: mod.GraphView }
})

const WorkbenchView = lazy(() =>
  import("./workbench-view").then((m) => ({ default: m.WorkbenchView })),
)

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

const CanonEditor = lazy(async () => {
  const mod = await import("@/components/canon-editor/canon-editor")
  return { default: mod.CanonEditor }
})

const DirectorView = lazy(async () => {
  const mod = await import("@/components/novel/director-view")
  return { default: mod.DirectorView }
})

const AntigravityAcpView = lazy(async () => {
  const mod = await import("@/components/novel/antigravity-acp-view")
  return { default: mod.AntigravityAcpView }
})

const ForeshadowingStudioView = lazy(async () => {
  const mod = await import("@/components/novel/foreshadowing-studio-view")
  return { default: mod.ForeshadowingStudioView }
})

const StateLedgerView = lazy(async () => {
  const mod = await import("@/components/novel/state-ledger-view")
  return { default: mod.StateLedgerView }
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

function renderCoreWorkspaceView(
  activeView: string,
  projectPath: string,
): React.ReactNode {
  switch (activeView) {
    case "settings":
      return <Suspense fallback={<LoadingView />}><SettingsView /></Suspense>
    case "sources":
      return <Suspense fallback={<LoadingView />}><SourcesView /></Suspense>
    case "search":
      return <Suspense fallback={<LoadingView />}><SearchView /></Suspense>
    case "soul":
      return <Suspense fallback={<LoadingView />}><SoulView /></Suspense>
    case "graph":
      return <Suspense fallback={<LoadingView />}><GraphView /></Suspense>
    case "reviewCenter":
      return <Suspense fallback={<LoadingView />}><ReviewCenterView /></Suspense>
    case "bookAnalysis":
      return <Suspense fallback={<LoadingView />}><BookAnalysisView /></Suspense>
    case "backupExport":
      return <Suspense fallback={<LoadingView />}><BackupExportView /></Suspense>
    case "canonEditor":
      return <Suspense fallback={<LoadingView />}><CanonEditor projectId={projectPath} /></Suspense>
    case "director":
      return <Suspense fallback={<LoadingView />}><DirectorView projectId={projectPath} /></Suspense>
    case "antigravityAcp":
      return <Suspense fallback={<LoadingView />}><AntigravityAcpView /></Suspense>
    case "foreshadowingMap":
      return <Suspense fallback={<LoadingView />}><ForeshadowingStudioView /></Suspense>
    case "stateLedger":
      return <Suspense fallback={<LoadingView />}><StateLedgerView /></Suspense>
    case "workbench":
      return <Suspense fallback={<LoadingView />}><WorkbenchView /></Suspense>
    default:
      return <Suspense fallback={<LoadingView />}><ChatPanel /></Suspense>
  }
}

export function ContentArea() {
  const activeView = useWikiStore((s) => s.activeView)
  const projectId = useWikiStore((s) => s.project?.id ?? "")
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const showWritingWorkspace = activeView === "wiki" || activeView === "trash"
  const showPlannedView = !showWritingWorkspace && isPlannedView(activeView)

  const content = showWritingWorkspace
    ? <WritingWorkspace />
    : showPlannedView
      ? <PlannedView view={activeView} />
      : renderCoreWorkspaceView(activeView, projectPath)

  // F1（Round-1 评估）：内容区单点 ErrorBoundary——任一视图渲染崩溃时只降级内容区，不白屏整个应用；key 随视图切换重置。
  return (
    <div className="h-full w-full min-w-0">
      <ErrorBoundary key={`${projectId || "none"}:${showWritingWorkspace ? "writing" : activeView}`}>
        {content}
      </ErrorBoundary>
    </div>
  )
}
