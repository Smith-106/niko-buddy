// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { FileNode, WikiProject } from "@/types/wiki"
import type { ThemeMode } from "@/lib/theme-utils"
import type { SettingProjection } from "@/lib/novel/control-plane"
import type { ForeshadowingStore } from "@/lib/novel/memory"
import type { WorkbenchStatusProjection } from "./workbench-status-projection"
import type { WorkbenchCreationProgress } from "./workbench-creation-stepper"
import type { WorkbenchRhythmData } from "./workbench-rhythm-panel"

interface CapturedSplitter {
  orientation: "vertical" | "horizontal"
  ariaLabel?: string
  resolveDragValue: (pos: { clientX: number; clientY: number }) => number | null
  onChange: (next: number) => void
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mocks = vi.hoisted(() => {
  const t = vi.fn((key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}::${JSON.stringify(opts)}` : key,
  )

  const wikiState: {
    project: WikiProject | null
    activeView: string
    setActiveView: ReturnType<typeof vi.fn>
    setActiveSettingsCategory: ReturnType<typeof vi.fn>
    selectedFile: string | null
    setSelectedFile: ReturnType<typeof vi.fn>
    fileContent: string | undefined
    setFileContent: ReturnType<typeof vi.fn>
    fileTree: FileNode[] | undefined
    setFileTree: ReturnType<typeof vi.fn>
    fileTreeProjectPath: string | null
    dataVersion: number
    bumpDataVersion: ReturnType<typeof vi.fn>
    chapterCreateNonce: number
    focusMode: boolean
    setFocusMode: ReturnType<typeof vi.fn>
    novelMode: boolean
    selectedReviewDimension: string | null
    selectedMemoryCenterEntry: string | null
    setSelectedMemoryCenterEntry: ReturnType<typeof vi.fn>
    searchPanelOpen: boolean
    setSearchPanelOpen: ReturnType<typeof vi.fn>
    chatExpanded: boolean
    setChatExpanded: ReturnType<typeof vi.fn>
    chatDockPosition: "bottom" | "right"
    aiWorkflowMode: "standard"
    llmConfig: { provider: string; model: string }
    novelConfig: { preWriteGateMode: "warn"; enableUserMcpTools?: boolean }
    offlineMode: boolean
    finalChapterSave: { projectPath: string; filePath: string; saving: boolean; phase?: string } | null
    skillLibraryDraftDirty: boolean
    writingSkillLibraryDraftDirty: boolean
    settingsDraftDirty: boolean
    uiFontSizeScale: number
    setUiFontSizeScale: ReturnType<typeof vi.fn>
    theme: ThemeMode
    setTheme: ReturnType<typeof vi.fn>
    returnContext: { view: string; label?: string } | null
    returnToOrigin: ReturnType<typeof vi.fn> | undefined
    navigateWithReturn: ReturnType<typeof vi.fn> | undefined
    setSelectedSoulTab: ReturnType<typeof vi.fn> | undefined
    openBookOptimization: ReturnType<typeof vi.fn> | undefined
  } = {
    project: { id: "p1", name: "测试长篇", path: "/proj" },
    activeView: "wiki",
    setActiveView: vi.fn(),
    setActiveSettingsCategory: vi.fn(),
    selectedFile: null,
    setSelectedFile: vi.fn(),
    fileContent: "",
    setFileContent: vi.fn(),
    fileTree: [],
    setFileTree: vi.fn(),
    fileTreeProjectPath: "/proj",
    dataVersion: 0,
    bumpDataVersion: vi.fn(),
    chapterCreateNonce: 0,
    focusMode: false,
    setFocusMode: vi.fn(),
    novelMode: true,
    selectedReviewDimension: null,
    selectedMemoryCenterEntry: null,
    setSelectedMemoryCenterEntry: vi.fn(),
    searchPanelOpen: false,
    setSearchPanelOpen: vi.fn(),
    chatExpanded: false,
    setChatExpanded: vi.fn(),
    chatDockPosition: "bottom",
    aiWorkflowMode: "standard",
    llmConfig: { provider: "openai", model: "gpt-test" },
    novelConfig: { preWriteGateMode: "warn" },
    offlineMode: false,
    finalChapterSave: null,
    skillLibraryDraftDirty: false,
    writingSkillLibraryDraftDirty: false,
    settingsDraftDirty: false,
    uiFontSizeScale: 1,
    setUiFontSizeScale: vi.fn(),
    theme: "light",
    setTheme: vi.fn(),
    returnContext: null,
    returnToOrigin: vi.fn(),
    navigateWithReturn: vi.fn(),
    setSelectedSoulTab: vi.fn(),
    openBookOptimization: vi.fn(),
  }

  const reviewState = {
    items: [] as Array<{ resolved: boolean }>,
    novelReviewEntries: [] as Array<{ resolved: boolean }>,
  }

  const chatState = {
    lastContextPack: null as unknown,
  }

  const outlineState = {
    tasks: [] as Array<Record<string, unknown>>,
    removeTask: vi.fn(),
  }

  const bookState = {
    tasks: [] as Array<Record<string, unknown>>,
    removeTask: vi.fn(),
    retryTask: vi.fn(() => ({ ok: true, taskId: "b1" })),
  }

  return {
    t,
    wikiState,
    reviewState,
    chatState,
    outlineState,
    bookState,
    plannedViews: new Set<string>(),
    capturedSplitters: new Map<string, CapturedSplitter>(),
    listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(async () => []),
    readFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
    fileExists: vi.fn<(path: string) => Promise<boolean>>(async () => true),
    getFileModifiedTime: vi.fn<(path: string) => Promise<number>>(async () => 0),
    isTauri: vi.fn(() => false),
    tauriWindow: {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    },
    loadNovelSessionStatus: vi.fn(async () => null as unknown),
    loadSettingProjection: vi.fn<(projectPath: string) => Promise<SettingProjection>>(async () => ({
      cast: [],
      edges: [],
      charactersWithoutRelations: 0,
    })),
    loadForeshadowingTracker: vi.fn(async (): Promise<ForeshadowingStore> => {
      throw new Error("no tracker")
    }),
    loadWorkbenchStatusProjection: vi.fn<
      (
        projectPath: string,
        preloaded?: { status?: Promise<unknown>; chapterEntries?: Promise<FileNode[]> },
      ) => Promise<WorkbenchStatusProjection>
    >(),
    loadWorkbenchCreationProgress: vi.fn<
      (
        projectPath: string,
        preloaded?: { status?: Promise<unknown>; chapterEntries?: Promise<FileNode[]> },
      ) => Promise<WorkbenchCreationProgress>
    >(),
    loadWorkbenchRhythmData: vi.fn<
      (
        projectPath: string,
        opts?: { status?: Promise<unknown>; chapterEntries?: Promise<FileNode[]>; dataVersion?: number },
      ) => Promise<WorkbenchRhythmData | null>
    >(),
    getCachedWorkbenchRhythmSnapshot: vi.fn<
      (projectPath: string, dataVersion: number) => WorkbenchRhythmData | undefined
    >(() => undefined),
    applyTheme: vi.fn(),
    saveTheme: vi.fn<(theme: ThemeMode) => Promise<void>>(async () => {}),
    openExternalUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
    capturedDraftDockProps: {} as {
      onOpenSnapshotIngest?: () => void
      onGenerateDraft?: () => void
    },
    capturedIngestFileTree: undefined as FileNode[] | undefined,
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: typeof mocks.wikiState) => unknown) => selector(mocks.wikiState),
      { getState: () => mocks.wikiState },
    ),
  }
})

vi.mock("@/stores/review-store", () => ({
  useReviewStore: (selector: (s: typeof mocks.reviewState) => unknown) => selector(mocks.reviewState),
}))

vi.mock("@/stores/chat-store", () => ({
  useChatStore: (selector: (s: typeof mocks.chatState) => unknown) => selector(mocks.chatState),
}))

vi.mock("@/stores/outline-generation-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/outline-generation-store")>()
  return {
    ...actual,
    useOutlineGenerationStore: Object.assign(
      (selector: (s: typeof mocks.outlineState) => unknown) => selector(mocks.outlineState),
      { getState: () => mocks.outlineState },
    ),
  }
})

vi.mock("@/stores/book-analysis-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/book-analysis-store")>()
  return {
    ...actual,
    useBookAnalysisStore: Object.assign(
      (selector: (s: typeof mocks.bookState) => unknown) => selector(mocks.bookState),
      { getState: () => mocks.bookState },
    ),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (path: string) => mocks.listDirectory(path),
    readFile: (path: string) => mocks.readFile(path),
    fileExists: (path: string) => mocks.fileExists(path),
    getFileModifiedTime: (path: string) => mocks.getFileModifiedTime(path),
  }
})

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mocks.tauriWindow,
}))

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: () => mocks.loadNovelSessionStatus(),
    loadSettingProjection: (projectPath: string) => mocks.loadSettingProjection(projectPath),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: () => mocks.loadForeshadowingTracker(),
  }
})

vi.mock("./planned-views", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./planned-views")>()
  return {
    ...actual,
    isPlannedView: (view: string) => mocks.plannedViews.has(view),
  }
})

vi.mock("./workbench-status-projection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workbench-status-projection")>()
  return {
    ...actual,
    loadWorkbenchStatusProjection: (
      projectPath: string,
      preloaded?: { status?: Promise<unknown>; chapterEntries?: Promise<FileNode[]> },
    ) => mocks.loadWorkbenchStatusProjection(projectPath, preloaded),
  }
})

vi.mock("./workbench-creation-stepper", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workbench-creation-stepper")>()
  return {
    ...actual,
    loadWorkbenchCreationProgress: (
      projectPath: string,
      preloaded?: { status?: Promise<unknown>; chapterEntries?: Promise<FileNode[]> },
    ) => mocks.loadWorkbenchCreationProgress(projectPath, preloaded),
  }
})

vi.mock("./workbench-rhythm-panel", () => ({
  getCachedWorkbenchRhythmSnapshot: (projectPath: string, dataVersion: number) =>
    mocks.getCachedWorkbenchRhythmSnapshot(projectPath, dataVersion),
  loadWorkbenchRhythmData: (
    projectPath: string,
    opts?: { status?: Promise<unknown>; chapterEntries?: Promise<FileNode[]>; dataVersion?: number },
  ) => mocks.loadWorkbenchRhythmData(projectPath, opts),
  WorkbenchRhythmPanel: ({
    projectPath,
    initialData,
    onSelectChapter,
  }: {
    projectPath: string
    initialData?: WorkbenchRhythmData | null
    onSelectChapter?: (filePath: string) => void
  }) => (
    <div data-testid="stub-workbench-rhythm" data-project-path={projectPath} data-has-initial={String(Boolean(initialData))}>
      <button
        type="button"
        data-testid="rhythm-select-chapter"
        onClick={() => onSelectChapter?.(`${projectPath}/wiki/chapters/ch-001.md`)}
      >
        open-chapter
      </button>
    </div>
  ),
}))

vi.mock("@/lib/theme-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/theme-utils")>()
  return {
    ...actual,
    applyTheme: (theme: ThemeMode) => mocks.applyTheme(theme),
  }
})

vi.mock("@/lib/project-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-store")>()
  return {
    ...actual,
    saveTheme: (theme: ThemeMode) => mocks.saveTheme(theme),
  }
})

vi.mock("@/lib/open-external-url", () => ({
  openExternalUrl: (url: string) => mocks.openExternalUrl(url),
}))

vi.mock("@/components/error-boundary", () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/ui/resize-splitter", () => ({
  ResizeSplitter: (props: CapturedSplitter) => {
    mocks.capturedSplitters.set(props.ariaLabel ?? props.orientation, props)
    return <div data-testid={`splitter-${props.orientation}`} />
  },
}))

vi.mock("./content-area", () => ({
  ContentArea: () => <div data-testid="stub-content-area" />,
}))

vi.mock("./activity-panel", () => ({
  ActivityPanel: () => <div data-testid="stub-activity-panel" />,
}))

vi.mock("./theme-picker-popover", () => ({
  ThemePickerPopover: () => <div data-testid="stub-theme-picker" />,
}))

vi.mock("./preview-panel", () => ({
  PreviewPanel: () => <div data-testid="stub-preview-panel" />,
}))

vi.mock("./knowledge-tree", () => ({
  KnowledgeTree: () => <div data-testid="stub-knowledge-tree" />,
  RawSourcesSection: () => <div data-testid="stub-raw-sources" />,
}))

vi.mock("./trash-panel", () => ({ TrashPanel: () => <div data-testid="stub-trash-panel" /> }))
vi.mock("./graph-sidebar-panel", () => ({ GraphSidebarPanel: () => <div data-testid="stub-graph-sidebar" /> }))
vi.mock("./soul-sidebar-panel", () => ({ SoulSidebarPanel: () => <div data-testid="stub-soul-sidebar" /> }))
vi.mock("./director-sidebar-panel", () => ({ DirectorSidebarPanel: () => <div data-testid="stub-director-sidebar" /> }))
vi.mock("./review-center-sidebar-panel", () => ({ ReviewCenterSidebarPanel: () => <div data-testid="stub-review-sidebar" /> }))
vi.mock("./book-analysis-sidebar-panel", () => ({ BookAnalysisSidebarPanel: () => <div data-testid="stub-book-analysis-sidebar" /> }))
vi.mock("@/components/skill-library/unified-skill-library-sidebar-panel", () => ({
  UnifiedSkillLibrarySidebarPanel: () => <div data-testid="stub-skill-sidebar" />,
}))

vi.mock("./sidebar-panel-import", () => ({
  useSidebarImport: () => ({
    chapterImporting: false,
    chapterImportMenuOpen: false,
    setChapterImportMenuOpen: vi.fn(),
    chapterImportMenuRef: { current: null },
    outlineImporting: false,
    outlineImportMenuOpen: false,
    setOutlineImportMenuOpen: vi.fn(),
    outlineImportMenuRef: { current: null },
    memoryDecisionRequest: null,
    closeMemoryDecision: vi.fn(),
    handleImportChapterFiles: vi.fn(async () => {}),
    handleImportChapterFolder: vi.fn(async () => {}),
    handleImportWholeTxtNovel: vi.fn(async () => {}),
    handleImportOutlineFiles: vi.fn(async () => {}),
    handleImportOutlineFolder: vi.fn(async () => {}),
  }),
}))

vi.mock("./writing-workspace-widgets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./writing-workspace-widgets")>()
  return {
    ...actual,
    usePendingDraftCount: () => 0,
  }
})

vi.mock("./workspace-outline-dock", () => ({
  WorkspaceOutlineDock: ({
    onOpenSourcesView,
    onClose,
  }: {
    onOpenSourcesView: () => void
    onClose: () => void
  }) => (
    <div data-testid="stub-outline-dock">
      <button type="button" data-testid="outline-dock-open-sources" onClick={onOpenSourcesView}>
        sources
      </button>
      <button type="button" data-testid="outline-dock-close" onClick={onClose}>
        close
      </button>
    </div>
  ),
}))

vi.mock("./chapter-draft-dock", () => ({
  ChapterDraftDock: (props: {
    onOpenSnapshotIngest: () => void
    onGenerateDraft: () => void
  }) => {
    mocks.capturedDraftDockProps.onOpenSnapshotIngest = props.onOpenSnapshotIngest
    mocks.capturedDraftDockProps.onGenerateDraft = props.onGenerateDraft
    return (
      <div data-testid="stub-chapter-draft-dock">
        <button type="button" data-testid="draft-dock-open-ingest" onClick={props.onOpenSnapshotIngest}>
          ingest
        </button>
      </div>
    )
  },
}))

vi.mock("@/components/novel/storyboard-studio-view", () => ({
  StoryboardStudioView: ({
    onClose,
    onChapterOpened,
  }: {
    onClose: () => void
    onChapterOpened: () => void
  }) => (
    <div data-testid="stub-storyboard-view">
      <button type="button" data-testid="storyboard-close" onClick={onClose}>
        close
      </button>
      <button type="button" data-testid="storyboard-open-chapter" onClick={onChapterOpened}>
        open
      </button>
    </div>
  ),
}))

vi.mock("@/components/novel/export-center-view", () => ({
  ExportCenterView: () => <div data-testid="stub-export-center" />,
}))

vi.mock("@/components/novel/foreshadowing-panel", () => ({
  ForeshadowingPanel: () => <div data-testid="stub-foreshadowing-panel" />,
}))

vi.mock("@/components/search/search-view", () => ({
  SearchView: () => <div data-testid="stub-search-view" />,
}))

vi.mock("@/components/novel/campaign-dashboard-dialog", () => ({
  CampaignDashboardDialog: () => <div data-testid="stub-campaign-dialog" />,
}))

vi.mock("@/components/novel/antigravity-snapshot-ingest-dialog", () => ({
  AntigravitySnapshotIngestDialog: ({
    fileTree,
    onOpenChange,
  }: {
    fileTree: FileNode[]
    onOpenChange: (open: boolean) => void
  }) => {
    mocks.capturedIngestFileTree = fileTree
    return (
      <div data-testid="stub-snapshot-ingest-dialog">
        <button type="button" data-testid="ingest-dialog-close" onClick={() => onOpenChange(false)}>
          close
        </button>
      </div>
    )
  },
}))

vi.mock("@/components/novel/autonomous-incubator-dialog", () => ({
  AutonomousIncubatorDialog: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div data-testid="stub-incubator-dialog">
        <button type="button" data-testid="incubator-close" onClick={() => onOpenChange(false)}>
          close
        </button>
      </div>
    ) : null,
}))

vi.mock("@/components/novel/cover-prompt-workbench", () => ({
  CoverPromptWorkbench: () => <div data-testid="stub-cover-prompt-workbench" />,
}))

vi.mock("@/components/export/PdfExportDialog", () => ({
  PdfExportDialog: () => <div data-testid="stub-pdf-export-dialog" />,
}))

vi.mock("@/components/tools/BatchReplacePanel", () => ({
  BatchReplacePanel: () => <div data-testid="stub-batch-replace-panel" />,
}))

vi.mock("@/components/chat/chat-panel", () => ({
  ChatPanel: () => (
    <div data-testid="stub-chat-panel">
      <textarea data-testid="chat-input-textarea" />
    </div>
  ),
}))

vi.mock("@/components/editor/backlinks-panel", () => ({
  BacklinksPanel: ({
    onNavigate,
  }: {
    onNavigate?: (path: string) => void
  }) => (
    <div data-testid="stub-backlinks-panel">
      <button
        type="button"
        data-testid="backlinks-navigate-btn"
        onClick={() => onNavigate?.("/proj/wiki/chapters/ch-002.md")}
      >
        go-ch2
      </button>
    </div>
  ),
}))

vi.mock("@/components/novel/context-pack-replay-panel", () => ({
  ContextPackReplayPanel: () => <div data-testid="stub-context-pack-panel" />,
}))

import { AppLayout } from "./app-layout"
import { WorkbenchView } from "./workbench-view"
import { WritingWorkspace } from "./writing-workspace"
import { SidebarPanel, resetSidebarWordCountCache } from "./sidebar-panel"
import { CommandPalette, buildChapterKeywords } from "./command-palette"
import { FocusContextPeekDrawer } from "./focus-context-peek-drawer"
import { IconSidebar } from "./icon-sidebar"
import { TitleBar } from "./title-bar"
import { NAV_EXPERIENCE_MODE_EVENT, NAV_EXPERIENCE_MODE_KEY } from "./nav-items"
import { requestSidebarExpand } from "./sidebar-breakpoint"

setupDomGlobals()

function makeLoadedProjection(chapterCount = 4): WorkbenchStatusProjection {
  return {
    stage: "active_serial",
    chapterCount,
    latestChapterNumber: chapterCount,
    hasPendingDraft: false,
    pendingDraftStatus: null,
    hasOptimizationBaseline: true,
    loaded: true,
  }
}

function makeLoadedProgress(): WorkbenchCreationProgress {
  return {
    hasProject: true,
    loaded: true,
    entityCount: 5,
    characterCount: 3,
    relationshipCount: 4,
    outlineCount: 2,
    chapterCount: 4,
    openForeshadowingCount: 2,
    totalForeshadowingCount: 5,
    passedChapters: 3,
    pendingDraftChapters: 0,
    repairChapters: 1,
    hasPendingDraft: false,
    pendingDraftStatus: null,
    completedSteps: 4,
    totalSteps: 7,
    steps: [],
  }
}

function makeRhythmData(): WorkbenchRhythmData {
  return {
    chapters: [
      {
        id: "ch1",
        filePath: "/proj/wiki/chapters/ch-001.md",
        chapterNumber: 1,
        label: "1",
        title: "第一章",
        words: 2400,
        intensity: 3,
        gateState: "pass",
        score: 9.1,
      },
    ],
    dailyActivity: [],
    hasDailyActivity: false,
    totalChapters: 1,
    totalBookChapters: 1,
    totalWords: 2400,
    avgWords: 2400,
    maxWords: 2400,
    activeDaysCount: 1,
    totalEventsIn28Days: 2,
    latestScore: 9.1,
    passedChapters: 1,
    repairChapters: 0,
  }
}

interface ControllableMediaQuery {
  matches: boolean
  media: string
  listeners: Set<() => void>
  mql: MediaQueryList
  setMatches: (next: boolean) => void
}

function createControllableMatchMedia(initial: { mobile: boolean; tablet: boolean }) {
  const entries = new Map<string, ControllableMediaQuery>()
  const makeEntry = (query: string, initialMatches: boolean): ControllableMediaQuery => {
    const listeners = new Set<() => void>()
    const entry: ControllableMediaQuery = {
      matches: initialMatches,
      media: query,
      listeners,
      mql: {
        get matches() {
          return entry.matches
        },
        media: query,
        onchange: null,
        addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
          if (typeof cb === "function") listeners.add(cb as () => void)
        },
        removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
          if (typeof cb === "function") listeners.delete(cb as () => void)
        },
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: () => true,
      } as MediaQueryList,
      setMatches(next: boolean) {
        entry.matches = next
        for (const listener of listeners) listener()
      },
    }
    return entry
  }

  entries.set("(max-width: 767px)", makeEntry("(max-width: 767px)", initial.mobile))
  entries.set(
    "(min-width: 768px) and (max-width: 1023px)",
    makeEntry("(min-width: 768px) and (max-width: 1023px)", initial.tablet),
  )

  const matchMedia = vi.fn((query: string): MediaQueryList => {
    const existing = entries.get(query)
    if (existing) return existing.mql
    const created = makeEntry(query, false)
    entries.set(query, created)
    return created.mql
  })

  return {
    matchMedia,
    setMobile: (next: boolean) => entries.get("(max-width: 767px)")?.setMatches(next),
    setTablet: (next: boolean) => entries.get("(min-width: 768px) and (max-width: 1023px)")?.setMatches(next),
  }
}

function resetMocks() {
  vi.clearAllMocks()
  mocks.plannedViews.clear()
  mocks.capturedSplitters.clear()
  mocks.capturedDraftDockProps = {}
  mocks.capturedIngestFileTree = undefined
  resetSidebarWordCountCache()
  localStorage.clear()

  Object.assign(mocks.wikiState, {
    project: { id: "p1", name: "测试长篇", path: "/proj" },
    activeView: "wiki",
    selectedFile: null,
    fileContent: "",
    fileTree: [],
    fileTreeProjectPath: "/proj",
    dataVersion: 0,
    chapterCreateNonce: 0,
    focusMode: false,
    novelMode: true,
    selectedReviewDimension: null,
    selectedMemoryCenterEntry: null,
    searchPanelOpen: false,
    chatExpanded: false,
    chatDockPosition: "bottom" as const,
    aiWorkflowMode: "standard" as const,
    llmConfig: { provider: "openai", model: "gpt-test" },
    novelConfig: { preWriteGateMode: "warn" as const },
    offlineMode: false,
    finalChapterSave: null,
    skillLibraryDraftDirty: false,
    writingSkillLibraryDraftDirty: false,
    settingsDraftDirty: false,
    uiFontSizeScale: 1,
    theme: "light" as ThemeMode,
    returnContext: null,
    returnToOrigin: vi.fn(),
    navigateWithReturn: vi.fn(),
    setSelectedSoulTab: vi.fn(),
    openBookOptimization: vi.fn(),
  })

  mocks.reviewState.items = []
  mocks.reviewState.novelReviewEntries = []
  mocks.chatState.lastContextPack = null
  mocks.outlineState.tasks = []
  mocks.bookState.tasks = []

  mocks.listDirectory.mockResolvedValue([])
  mocks.readFile.mockResolvedValue("")
  mocks.fileExists.mockResolvedValue(true)
  mocks.getFileModifiedTime.mockResolvedValue(0)
  mocks.isTauri.mockReturnValue(false)
  mocks.tauriWindow.minimize.mockResolvedValue(undefined)
  mocks.tauriWindow.toggleMaximize.mockResolvedValue(undefined)
  mocks.tauriWindow.close.mockResolvedValue(undefined)
  mocks.loadNovelSessionStatus.mockResolvedValue(null)
  mocks.loadSettingProjection.mockResolvedValue({
    cast: [],
    edges: [],
    charactersWithoutRelations: 0,
  })
  mocks.loadForeshadowingTracker.mockRejectedValue(new Error("no tracker"))
  mocks.loadWorkbenchStatusProjection.mockImplementation(async (_path, preloaded) => {
    await preloaded?.status
    await preloaded?.chapterEntries
    return makeLoadedProjection()
  })
  mocks.loadWorkbenchCreationProgress.mockImplementation(async (_path, preloaded) => {
    await preloaded?.status
    await preloaded?.chapterEntries
    return makeLoadedProgress()
  })
  mocks.loadWorkbenchRhythmData.mockImplementation(async (_path, opts) => {
    await opts?.status
    await opts?.chapterEntries
    return makeRhythmData()
  })
  mocks.getCachedWorkbenchRhythmSnapshot.mockReturnValue(undefined)
}

beforeEach(() => {
  resetMocks()
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("AppLayout wave2 uncovered branches", () => {
  it("handles undefined localStorage and undefined matchMedia gracefully", () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, "matchMedia", { value: undefined, configurable: true, writable: true })
    vi.stubGlobal("localStorage", undefined)

    try {
      const { container } = render(<AppLayout onSwitchProject={vi.fn()} />)
      expect(container.querySelector('[data-testid="title-bar"]')).toBeTruthy()
      const toggleBtn = screen.getByTitle("iconSidebar.toggleSidebar")
      fireEvent.click(toggleBtn)
      expect(screen.queryByLabelText("appLayout.sidebar")).toBeNull()
    } finally {
      Object.defineProperty(window, "matchMedia", { value: originalMatchMedia, configurable: true, writable: true })
      vi.unstubAllGlobals()
    }
  })

  it("handles mobile and tablet drawers, backdrop clicks, Escape key guards, and resize transitions", () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true })
    const media = createControllableMatchMedia({ mobile: true, tablet: false })
    Object.defineProperty(window, "matchMedia", { value: media.matchMedia, configurable: true, writable: true })

    try {
      const { container } = render(<AppLayout onSwitchProject={vi.fn()} />)

      // Mobile nav toggle in TitleBar
      const mobileToggle = screen.getByTestId("mobile-nav-toggle")
      expect(mobileToggle.getAttribute("aria-expanded")).toBe("false")
      fireEvent.click(mobileToggle)
      expect(mobileToggle.getAttribute("aria-expanded")).toBe("true")

      // Clicking overlay backdrop closes mobile nav
      const backdrop = container.querySelector(".bg-black\\/40") as HTMLElement
      expect(backdrop).toBeTruthy()
      fireEvent.click(backdrop)
      expect(mobileToggle.getAttribute("aria-expanded")).toBe("false")

      // Open mobile nav again and test non-Escape, defaultPrevented Escape, and real Escape
      fireEvent.click(mobileToggle)
      fireEvent.keyDown(window, { key: "Enter" })
      expect(mobileToggle.getAttribute("aria-expanded")).toBe("true")

      const preventedEsc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
      preventedEsc.preventDefault()
      window.dispatchEvent(preventedEsc)
      expect(mobileToggle.getAttribute("aria-expanded")).toBe("true")

      fireEvent.keyDown(window, { key: "Escape" })
      expect(mobileToggle.getAttribute("aria-expanded")).toBe("false")

      // Open mobile nav and click a navigation button to trigger closeMobileNav (onNavigate)
      fireEvent.click(mobileToggle)
      const searchBtn = container.querySelector('button[data-view="search"]') as HTMLButtonElement
      fireEvent.click(searchBtn)
      expect(mobileToggle.getAttribute("aria-expanded")).toBe("false")

      // Open mobile nav and toggle compact sidebar via IconSidebar toggle button
      fireEvent.click(mobileToggle)
      fireEvent.click(screen.getByTitle("iconSidebar.toggleSidebar"))
      const mobileSidebarAside = screen.getByLabelText("appLayout.sidebar")
      expect(mobileSidebarAside.className).toContain("left-0")

      // Transition to tablet viewport: compact sidebar moves to left-44
      act(() => {
        media.setMobile(false)
        media.setTablet(true)
      })
      const tabletSidebarAside = screen.getByLabelText("appLayout.sidebar")
      expect(tabletSidebarAside.className).toContain("left-44")

      // Escape closes compact sidebar; requestSidebarExpand re-opens it in compact viewport
      fireEvent.keyDown(window, { key: "Escape" })
      expect(screen.queryByLabelText("appLayout.sidebar")).toBeNull()
      act(() => {
        requestSidebarExpand()
      })
      expect(screen.getByLabelText("appLayout.sidebar")).toBeTruthy()

      // Transition to desktop viewport closes compact overlays
      act(() => {
        media.setTablet(false)
      })
      expect(screen.queryByLabelText("appLayout.sidebar")).toBeTruthy()
    } finally {
      Object.defineProperty(window, "innerWidth", { value: originalInnerWidth, configurable: true, writable: true })
    }
  })

  it("handles Ctrl+, and Ctrl+J shortcuts, modal overlay filtering, and command palette when project is null", () => {
    const rafCallbacks: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    mocks.wikiState.project = null
    mocks.wikiState.chatExpanded = false

    const focusChatTextarea = document.createElement("textarea")
    focusChatTextarea.setAttribute("data-testid", "chat-input-textarea")
    const focusSpy = vi.spyOn(focusChatTextarea, "focus")
    document.body.appendChild(focusChatTextarea)

    // Non-blocking overlay attributes (hidden, data-closed, aria-hidden="true") and nested command-palette nodes must not block shortcuts
    const hiddenModal = document.createElement("div")
    hiddenModal.setAttribute("role", "dialog")
    hiddenModal.setAttribute("aria-modal", "true")
    hiddenModal.setAttribute("hidden", "")
    const closedModal = document.createElement("div")
    closedModal.setAttribute("data-slot", "dialog-content")
    closedModal.setAttribute("data-closed", "")
    const ariaHiddenModal = document.createElement("div")
    ariaHiddenModal.setAttribute("role", "alertdialog")
    ariaHiddenModal.setAttribute("aria-hidden", "true")
    const paletteHost = document.createElement("div")
    paletteHost.setAttribute("data-testid", "command-palette")
    const nestedDialog = document.createElement("div")
    nestedDialog.setAttribute("data-slot", "dialog-content")
    paletteHost.appendChild(nestedDialog)
    document.body.append(hiddenModal, closedModal, ariaHiddenModal, paletteHost)

    try {
      render(<AppLayout onSwitchProject={vi.fn()} />)

      // Ctrl+, switches to settings
      fireEvent.keyDown(window, { key: ",", ctrlKey: true })
      expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("settings")

      // Ctrl+J toggles chatExpanded and focuses chat input via rAF
      fireEvent.keyDown(window, { key: "j", ctrlKey: true })
      expect(mocks.wikiState.setChatExpanded).toHaveBeenCalledWith(true)
      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(16)
      })
      expect(focusSpy).toHaveBeenCalledTimes(1)

      // Ctrl+J when chatExpanded is true toggles false without scheduling focus
      mocks.wikiState.chatExpanded = true
      fireEvent.keyDown(window, { key: "j", ctrlKey: true })
      expect(mocks.wikiState.setChatExpanded).toHaveBeenCalledWith(false)
      expect(rafCallbacks).toHaveLength(0)

      // Ctrl+J in focusMode dispatches niko-toggle-ai-chat
      const toggleEvents: Event[] = []
      const onToggle = (ev: Event) => toggleEvents.push(ev)
      window.addEventListener("niko-toggle-ai-chat", onToggle)
      mocks.wikiState.focusMode = true
      fireEvent.keyDown(window, { key: "j", metaKey: true })
      expect(toggleEvents).toHaveLength(1)
      window.removeEventListener("niko-toggle-ai-chat", onToggle)

      // Ctrl+K opens command palette even when project is null
      fireEvent.keyDown(window, { key: "k", ctrlKey: true })
      expect(screen.getByRole("combobox")).toBeTruthy()
    } finally {
      focusChatTextarea.remove()
      hiddenModal.remove()
      closedModal.remove()
      ariaHiddenModal.remove()
      paletteHost.remove()
    }
  })

  it("handles UnsavedCloseConfirmDialog backdrop click and keydown guards", async () => {
    let closeRequestedHandler: ((event: { preventDefault: () => void }) => void) | null = null
    const mockWin = {
      onCloseRequested: vi.fn(async (cb: (event: { preventDefault: () => void }) => void) => {
        closeRequestedHandler = cb
        return () => {}
      }),
      destroy: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    }

    render(
      <AppLayout
        onSwitchProject={vi.fn()}
        hasUnsavedChanges
        closeGuardOptions={{
          isTauriEnv: () => true,
          getWindow: () => mockWin,
        }}
      />,
    )

    await waitFor(() => {
      expect(closeRequestedHandler).toBeTruthy()
    })
    act(() => {
      closeRequestedHandler?.({ preventDefault: vi.fn() })
    })
    const dialog = screen.getByTestId("unsaved-close-guard-dialog")

    // Non-Escape and defaultPrevented Escape keep dialog open
    fireEvent.keyDown(window, { key: "Enter" })
    expect(screen.getByTestId("unsaved-close-guard-dialog")).toBeTruthy()
    const prevented = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    prevented.preventDefault()
    window.dispatchEvent(prevented)
    expect(screen.getByTestId("unsaved-close-guard-dialog")).toBeTruthy()

    // Clicking inner content does not dismiss
    const innerHeading = screen.getByText("appLayout.closeGuard.title")
    fireEvent.click(innerHeading)
    expect(screen.getByTestId("unsaved-close-guard-dialog")).toBeTruthy()

    // Clicking backdrop dismisses via onStay
    fireEvent.click(dialog)
    expect(screen.queryByTestId("unsaved-close-guard-dialog")).toBeNull()
  })

  it("handles sidebar resize rAF coalescing, sync fallback without rAF, unmount cancel, and null containerRef", () => {
    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
    let nextId = 1
    const cancelSpy = vi.fn()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++
      rafQueue.push({ id, cb })
      return id
    })
    vi.stubGlobal("cancelAnimationFrame", cancelSpy)

    const { unmount } = render(<AppLayout onSwitchProject={vi.fn()} />)
    const splitter = mocks.capturedSplitters.get("appLayout.resizeSidebar")
    expect(splitter).toBeTruthy()

    // Coalesce two rapid width changes into one rAF
    act(() => {
      splitter?.onChange(260)
      splitter?.onChange(310)
    })
    expect(rafQueue).toHaveLength(1)
    act(() => {
      rafQueue.shift()?.cb(16)
    })

    // Queue another rAF and unmount before it runs to verify cancelAnimationFrame
    act(() => {
      splitter?.onChange(290)
    })
    unmount()
    expect(cancelSpy).toHaveBeenCalled()
    expect(splitter?.resolveDragValue({ clientX: 250, clientY: 0 })).toBeNull()

    // Sync path when requestAnimationFrame is unavailable
    vi.stubGlobal("requestAnimationFrame", undefined)
    mocks.capturedSplitters.clear()
    render(<AppLayout onSwitchProject={vi.fn()} />)
    const syncSplitter = mocks.capturedSplitters.get("appLayout.resizeSidebar")
    act(() => {
      syncSplitter?.onChange(280)
    })
    expect(syncSplitter).toBeTruthy()
  })
})

describe("WorkbenchView wave2 uncovered branches", () => {
  it("loads project metrics, renders planned cards, asset chips, rhythm chapter open (success & failure), and mode tabs", async () => {
    mocks.plannedViews.add("marketRadar")
    mocks.readFile
      .mockResolvedValueOnce("# 第一章正文")
      .mockRejectedValueOnce(new Error("read failed"))

    render(<WorkbenchView />)

    // Planned card renders disabled state and badge
    const plannedBtn = document.querySelector('[data-workbench-card="marketRadar"]') as HTMLButtonElement
    expect(plannedBtn.disabled).toBe(true)
    expect(screen.getByText("wb.planned")).toBeTruthy()

    // Async metrics resolve -> asset chips appear in right rail
    await waitFor(() => {
      expect(screen.getByTestId("workbench-rail-asset-chips")).toBeTruthy()
    })

    // Rhythm panel chapter click: success path
    fireEvent.click(screen.getByTestId("rhythm-select-chapter"))
    await waitFor(() => {
      expect(mocks.wikiState.setFileContent).toHaveBeenCalledWith("# 第一章正文")
    })
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith("/proj/wiki/chapters/ch-001.md")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    // Rhythm panel chapter click: failure path logs warning without crashing
    fireEvent.click(screen.getByTestId("rhythm-select-chapter"))
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledTimes(2)
    })

    // Right rail shortcuts: worldLibrary and workstation (with navigateWithReturn)
    const railShortcuts = screen.getByTestId("workbench-rail-shortcuts")
    const railButtons = Array.from(railShortcuts.querySelectorAll("button"))
    fireEvent.click(railButtons[0])
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("worldLibrary")
    fireEvent.click(railButtons[1])
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("soul", { soulTab: "workstation" })

    // Switch to canvas_node and agent_copilot tabs and trigger optimization CTA
    fireEvent.click(screen.getByTestId("workbench-mode-canvas_node"))
    expect(document.getElementById("workbench-mode-panel-canvas_node")).toBeTruthy()
    fireEvent.click(screen.getByTestId("workbench-mode-agent_copilot"))
    expect(document.getElementById("workbench-mode-panel-agent_copilot")).toBeTruthy()
    fireEvent.click(screen.getByTestId("workbench-agent-card-legacyPolish"))
    expect(mocks.wikiState.openBookOptimization).toHaveBeenCalledWith("legacy_polish")
  })

  it("handles fallback navigation without navigateWithReturn/openBookOptimization, novelMode=false, cached rhythm, and project switching", async () => {
    mocks.wikiState.novelMode = false
    mocks.wikiState.navigateWithReturn = undefined
    mocks.wikiState.openBookOptimization = undefined
    const cached = makeRhythmData()
    mocks.getCachedWorkbenchRhythmSnapshot.mockReturnValue(cached)

    const { rerender } = render(<WorkbenchView />)
    await waitFor(() => {
      expect(screen.getByTestId("workbench-rail-asset-chips")).toBeTruthy()
    })
    // Cached rhythm skips loadWorkbenchRhythmData
    expect(mocks.loadWorkbenchRhythmData).not.toHaveBeenCalled()
    expect(screen.getByTestId("stub-workbench-rhythm").getAttribute("data-has-initial")).toBe("true")
    expect(screen.queryByText(/wb\.novelMode/)).toBeNull()

    // Fallback workstation button
    const railButtons = Array.from(screen.getByTestId("workbench-rail-shortcuts").querySelectorAll("button"))
    fireEvent.click(railButtons[1])
    expect(mocks.wikiState.setSelectedSoulTab).toHaveBeenCalledWith("workstation")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("soul")

    // Fallback optimization button
    fireEvent.click(screen.getByTestId("workbench-mode-agent_copilot"))
    fireEvent.click(screen.getByTestId("workbench-agent-card-serialRepair"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("reviewCenter")

    // Project switch resets metrics and re-fetches with no cached rhythm
    mocks.getCachedWorkbenchRhythmSnapshot.mockReturnValue(undefined)
    mocks.wikiState.project = { id: "p2", name: "新书", path: "/proj-2" }
    rerender(<WorkbenchView />)
    await waitFor(() => {
      expect(mocks.loadWorkbenchRhythmData).toHaveBeenCalledWith("/proj-2", expect.any(Object))
    })
  })

  it("handles shared input failures, metric loader rejections, and unmount cancellation", async () => {
    mocks.loadNovelSessionStatus.mockRejectedValue(new Error("status io err"))
    mocks.listDirectory.mockRejectedValue(new Error("dir io err"))
    mocks.loadWorkbenchStatusProjection.mockImplementation(async (_p, preloaded) => {
      await preloaded?.status
      await preloaded?.chapterEntries
      throw new Error("proj fail")
    })
    mocks.loadWorkbenchCreationProgress.mockRejectedValue(new Error("progress fail"))
    mocks.loadWorkbenchRhythmData.mockRejectedValue(new Error("rhythm fail"))

    const { unmount } = render(<WorkbenchView />)
    await waitFor(() => {
      expect(mocks.loadWorkbenchRhythmData).toHaveBeenCalledTimes(1)
    })
    unmount()

    // Pending promises resolving/rejecting after unmount hit cancelled === true guards
    const dProj = createDeferred<WorkbenchStatusProjection>()
    const dProg = createDeferred<WorkbenchCreationProgress>()
    const dRhythm = createDeferred<WorkbenchRhythmData | null>()
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadWorkbenchStatusProjection.mockReturnValue(dProj.promise)
    mocks.loadWorkbenchCreationProgress.mockReturnValue(dProg.promise)
    mocks.loadWorkbenchRhythmData.mockReturnValue(dRhythm.promise)

    const second = render(<WorkbenchView />)
    second.unmount()
    await act(async () => {
      dProj.resolve(makeLoadedProjection())
      dProg.resolve(makeLoadedProgress())
      dRhythm.reject(new Error("late reject"))
      await Promise.resolve()
    })

    // Project with empty path
    mocks.wikiState.project = { id: "p3", name: "无路径", path: "" }
    render(<WorkbenchView />)
    expect(screen.queryByTestId("stub-workbench-rhythm")).toBeNull()
  })
})

describe("WritingWorkspace wave2 uncovered branches", () => {
  it("handles StoryboardStudioView lazy toggle, links/outline docks, ResizeObserver fallback, and overlay dock backdrop", async () => {
    vi.stubGlobal("ResizeObserver", undefined)
    mocks.wikiState.selectedFile = "/proj/wiki/chapters/ch-001.md"
    mocks.wikiState.fileContent = "# 第一章\n正文内容"
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "right"

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 900,
      height: 680,
      top: 0,
      left: 0,
      right: 900,
      bottom: 680,
      toJSON: () => ({}),
    })

    const { unmount } = render(<WritingWorkspace />)

    // Trigger resize event in fallback mode
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })

    // Toggle StoryboardStudioView on, close via onClose, reopen and close via onChapterOpened
    fireEvent.click(screen.getByTestId("workspace-storyboard-toggle"))
    await waitFor(() => {
      expect(screen.getByTestId("stub-storyboard-view")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("storyboard-close"))
    expect(screen.queryByTestId("stub-storyboard-view")).toBeNull()

    fireEvent.click(screen.getByTestId("workspace-storyboard-toggle"))
    await waitFor(() => {
      expect(screen.getByTestId("stub-storyboard-view")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("storyboard-open-chapter"))
    expect(screen.queryByTestId("stub-storyboard-view")).toBeNull()

    // Open links dock: narrow workspace (<1280) hides right chat and overlayMode (<1024) renders backdrop
    fireEvent.click(screen.getByTestId("workspace-desk-links"))
    await waitFor(() => {
      expect(screen.getByTestId("stub-backlinks-panel")).toBeTruthy()
    })
    expect(screen.queryByTestId("splitter-vertical")).toBeNull()
    fireEvent.click(screen.getByTestId("backlinks-navigate-btn"))
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith("/proj/wiki/chapters/ch-002.md")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    // Clicking overlay backdrop closes dock
    const backdrop = document.querySelector(".bg-black\\/25") as HTMLElement
    expect(backdrop).toBeTruthy()
    fireEvent.click(backdrop)
    expect(screen.queryByTestId("workspace-chapter-dock")).toBeNull()

    // Toggle links dock on & off via button
    fireEvent.click(screen.getByTestId("workspace-desk-links"))
    expect(screen.getByTestId("workspace-chapter-dock")).toBeTruthy()
    fireEvent.click(screen.getByTestId("workspace-desk-links"))
    expect(screen.queryByTestId("workspace-chapter-dock")).toBeNull()

    // Open outline dock -> test onClose and onOpenSourcesView
    fireEvent.click(screen.getByTestId("workspace-desk-outline"))
    await waitFor(() => {
      expect(screen.getByTestId("stub-outline-dock")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("outline-dock-close"))
    expect(screen.queryByTestId("workspace-chapter-dock")).toBeNull()

    fireEvent.click(screen.getByTestId("workspace-desk-outline"))
    await waitFor(() => {
      expect(screen.getByTestId("stub-outline-dock")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("outline-dock-open-sources"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("sources")
    expect(screen.queryByTestId("workspace-chapter-dock")).toBeNull()

    // Open drafts dock -> open snapshot ingest with undefined fileTree, and test getCurrentChapterTitle with undefined fileContent
    mocks.wikiState.fileTree = undefined
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    await waitFor(() => {
      expect(screen.getByTestId("stub-chapter-draft-dock")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("draft-dock-open-ingest"))
    await waitFor(() => {
      expect(screen.getByTestId("stub-snapshot-ingest-dialog")).toBeTruthy()
    })
    expect(mocks.capturedIngestFileTree).toEqual([])
    const prevContent = mocks.wikiState.fileContent
    mocks.wikiState.fileContent = undefined
    mocks.capturedDraftDockProps.onGenerateDraft?.()
    mocks.wikiState.fileContent = prevContent
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("mainControl")

    // Bottom chat splitter resolveDragValue with rect.height > 0 and after unmount (null)
    mocks.wikiState.chatDockPosition = "bottom"
    unmount()
    mocks.capturedSplitters.clear()
    const bottomRender = render(<WritingWorkspace />)
    const hSplitter = [...mocks.capturedSplitters.values()].find((s) => s.orientation === "horizontal")
    expect(hSplitter?.resolveDragValue({ clientX: 0, clientY: 400 })).toBeTypeOf("number")
    bottomRender.unmount()
    expect(hSplitter?.resolveDragValue({ clientX: 0, clientY: 400 })).toBeNull()
  })

  it("handles focus mode strip, saving indicator, peek drawer Ctrl/Meta+Shift+B, and niko-toggle-ai-chat", async () => {
    const rafCallbacks: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })

    // First verify niko-toggle-ai-chat is ignored when focusMode is false
    mocks.wikiState.focusMode = false
    mocks.wikiState.selectedFile = "/proj/wiki/chapters/ch-001.md"
    mocks.wikiState.fileContent = "---\nstatus: final\n---\n# 第一章\n正文一段"
    mocks.wikiState.finalChapterSave = {
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch-001.md",
      saving: true,
    }
    const { rerender } = render(<WritingWorkspace />)
    act(() => {
      window.dispatchEvent(new CustomEvent("niko-toggle-ai-chat"))
    })
    expect(screen.queryByTestId("stub-chat-panel")).toBeNull()

    // Switch into focusMode = true
    mocks.wikiState.focusMode = true
    rerender(<WritingWorkspace />)
    expect(screen.getByTestId("focus-ai-strip")).toBeTruthy()
    expect(document.querySelector(".animate-pulse.bg-warning")).toBeTruthy()

    // Toggle peek drawer via button, then close via drawer close button (focus returns to trigger)
    const peekToggle = screen.getByTestId("focus-context-peek-toggle")
    fireEvent.click(peekToggle)
    expect(screen.getByTestId("focus-context-peek-drawer")).toBeTruthy()
    expect(peekToggle.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId("focus-peek-close"))
    expect(screen.queryByTestId("focus-context-peek-drawer")).toBeNull()

    // Toggle peek drawer via Ctrl+Shift+B and Meta+Shift+B; unrelated keys ignored
    fireEvent.keyDown(window, { key: "a", ctrlKey: true, shiftKey: true })
    expect(screen.queryByTestId("focus-context-peek-drawer")).toBeNull()
    fireEvent.keyDown(window, { key: "B", ctrlKey: true, shiftKey: true })
    expect(screen.getByTestId("focus-context-peek-drawer")).toBeTruthy()
    fireEvent.keyDown(window, { key: "b", metaKey: true, shiftKey: true })
    expect(screen.queryByTestId("focus-context-peek-drawer")).toBeNull()

    // niko-toggle-ai-chat opens focus AI chat and focuses textarea via rAF, second dispatch closes it
    act(() => {
      window.dispatchEvent(new CustomEvent("niko-toggle-ai-chat"))
    })
    await waitFor(() => {
      expect(screen.getByTestId("stub-chat-panel")).toBeTruthy()
    })
    act(() => {
      for (const cb of rafCallbacks.splice(0)) cb(16)
    })
    act(() => {
      window.dispatchEvent(new CustomEvent("niko-toggle-ai-chat"))
    })
    expect(screen.queryByTestId("stub-chat-panel")).toBeNull()

    // Switch finalChapterSave to saved state (bg-success dot) and click exit focus
    mocks.wikiState.finalChapterSave = {
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch-001.md",
      saving: false,
      phase: "saved",
    }
    rerender(<WritingWorkspace />)
    expect(document.querySelector(".bg-success")).toBeTruthy()

    fireEvent.click(screen.getByTestId("workspace-zen-toggle"))
    expect(mocks.wikiState.setFocusMode).toHaveBeenCalledWith(false)
  })
})

describe("SidebarPanel wave2 uncovered branches", () => {
  it("handles fileTree mtime extraction, module cache hits, per-chapter cache reuse, incubator dialog, and quick bridge fallbacks", async () => {
    const ch1Path = "/proj/wiki/chapters/vol-1/ch-001.md"
    const ch2Path = "/proj/wiki/chapters/ch-002.md"
    const ch3Path = "/proj/wiki/chapters/ch-003.md"
    const buildTree = (ch2Mtime: number): FileNode[] => [
      { name: "README.md", path: "/proj/README.md", is_dir: false },
      { name: "assets", path: "/proj/assets", is_dir: true, children: [] },
      {
        name: "wiki",
        path: "/proj/wiki",
        is_dir: true,
        children: [
          { name: "notes", path: "/proj/wiki/notes", is_dir: true },
          {
            name: "chapters",
            path: "/proj/wiki/chapters",
            is_dir: true,
            children: [
              {
                name: "vol-1",
                path: "/proj/wiki/chapters/vol-1",
                is_dir: true,
                children: [
                  { name: "ch-001.md", path: ch1Path, is_dir: false, mtime_ms: 1000 },
                ],
              },
              { name: "empty-sub", path: "/proj/wiki/chapters/empty-sub", is_dir: true },
              { name: "ch-002.md", path: ch2Path, is_dir: false, mtime_ms: ch2Mtime },
              { name: "ch-003.md", path: ch3Path, is_dir: false, mtime_ms: 0 },
            ],
          },
        ],
      },
    ]

    mocks.wikiState.dataVersion = 1
    mocks.wikiState.fileTree = buildTree(2000)
    mocks.readFile.mockImplementation(async (path: string) => {
      if (path === ch1Path) return "# 第一章\n甲乙丙丁"
      if (path === ch2Path) return "# 第二章\n戊己庚辛"
      return "# 第三章\n壬癸"
    })

    const first = render(<SidebarPanel />)
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledTimes(3)
    })
    expect(mocks.listDirectory).not.toHaveBeenCalled()

    // Unmount and remount with SAME dataVersion: module-level sidebarWordCountCache hits (0 new reads)
    first.unmount()
    mocks.readFile.mockClear()
    const second = render(<SidebarPanel />)
    await waitFor(() => {
      expect(screen.getByTestId("sidebar-quick-bridges")).toBeTruthy()
    })
    expect(mocks.readFile).not.toHaveBeenCalled()

    // Bump dataVersion with ch1 mtime unchanged and ch2 mtime changed -> only ch2 and ch3 (mtime=0) are re-read
    mocks.wikiState.dataVersion = 2
    mocks.wikiState.fileTree = buildTree(3000)
    second.rerender(<SidebarPanel />)
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledTimes(2)
    })
    expect(mocks.readFile).not.toHaveBeenCalledWith(ch1Path)
    expect(mocks.readFile).toHaveBeenCalledWith(ch2Path)
    expect(mocks.readFile).toHaveBeenCalledWith(ch3Path)

    // Open and close lazy AutonomousIncubatorDialog
    fireEvent.click(screen.getByTitle("sidebar.incubatorTitle"))
    await waitFor(() => {
      expect(screen.getByTestId("stub-incubator-dialog")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("incubator-close"))
    expect(screen.queryByTestId("stub-incubator-dialog")).toBeNull()

    // Switch tree mode buttons & quick bridge buttons WITH navigateWithReturn
    fireEvent.click(screen.getByTestId("sidebar-switch-outlines"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("sources")
    fireEvent.click(screen.getByTestId("sidebar-switch-chapters"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    fireEvent.click(screen.getByTestId("sidebar-bridge-world"))
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("worldLibrary")
    fireEvent.click(screen.getByTestId("sidebar-bridge-workstation"))
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("soul", { soulTab: "workstation" })

    // Quick bridge buttons WITHOUT navigateWithReturn fallback to setActiveView
    mocks.wikiState.navigateWithReturn = undefined
    second.rerender(<SidebarPanel />)
    fireEvent.click(screen.getByTestId("sidebar-bridge-world"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("worldLibrary")
    fireEvent.click(screen.getByTestId("sidebar-bridge-workstation"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("soul")
    second.unmount()

    // Chapters dir with undefined children returns [] (no listDirectory)
    resetSidebarWordCountCache()
    mocks.readFile.mockClear()
    mocks.listDirectory.mockClear()
    mocks.wikiState.dataVersion = 3
    mocks.wikiState.fileTree = [
      { name: "chapters", path: "/proj/wiki/chapters", is_dir: true },
    ]
    render(<SidebarPanel />)
    await waitFor(() => {
      expect(screen.getByTestId("stub-knowledge-tree")).toBeTruthy()
    })
    expect(mocks.listDirectory).not.toHaveBeenCalled()
  })
})

describe("CommandPalette wave2 uncovered branches", () => {
  it("covers buildChapterKeywords edge cases, Mac shortcuts, setting entry, toggle-chat, Home/End, hover suppression, and nav mode events", () => {
    expect(buildChapterKeywords("", "/proj/wiki/chapters/")).toBe("/proj/wiki/chapters/")
    expect(buildChapterKeywords("序章", "/proj/wiki/chapters/chapter-0.md")).toBe("/proj/wiki/chapters/chapter-0.md")
    expect(buildChapterKeywords("风起", "/proj/wiki/chapters/012-wind.md")).toContain("第12章")

    const originalPlatform = Object.getOwnPropertyDescriptor(window.navigator, "platform")
    const originalUserAgent = Object.getOwnPropertyDescriptor(window.navigator, "userAgent")
    Object.defineProperty(window.navigator, "platform", { value: "", configurable: true })
    Object.defineProperty(window.navigator, "userAgent", { value: "Macintosh", configurable: true })

    try {
      const onOpenChange = vi.fn()
      mocks.wikiState.focusMode = false
      mocks.wikiState.chatExpanded = false
      render(<CommandPalette open onOpenChange={onOpenChange} />)

      // Mac shortcut prefix rendered
      expect(screen.getByText("⌘J")).toBeTruthy()

      // Nav mode custom event with invalid detail + valid detail + storage events
      act(() => {
        window.dispatchEvent(new CustomEvent(NAV_EXPERIENCE_MODE_EVENT, { detail: "invalid" }))
        window.dispatchEvent(new CustomEvent(NAV_EXPERIENCE_MODE_EVENT, { detail: "advanced" }))
        window.dispatchEvent(new StorageEvent("storage", { key: "unrelated-key" }))
        window.dispatchEvent(new StorageEvent("storage", { key: NAV_EXPERIENCE_MODE_KEY }))
        window.dispatchEvent(new StorageEvent("storage", { key: null }))
      })

      const input = screen.getByRole("combobox")
      const listbox = screen.getByRole("listbox")

      // Keyboard Home/End and hover suppression until mouseMove
      fireEvent.keyDown(input, { key: "End" })
      const options = screen.getAllByRole("option")
      expect(options[options.length - 1].getAttribute("aria-selected")).toBe("true")

      // Hover ignored while keyboard navigation lock is active
      fireEvent.mouseEnter(options[1])
      expect(options[1].getAttribute("aria-selected")).toBe("false")

      // Mouse move unlocks hover
      fireEvent.mouseMove(listbox)
      fireEvent.mouseEnter(options[1])
      expect(options[1].getAttribute("aria-selected")).toBe("true")

      fireEvent.keyDown(input, { key: "Home" })
      expect(options[0].getAttribute("aria-selected")).toBe("true")

      // Empty query results: Home / End / ArrowDown / ArrowUp / Enter safely do nothing
      fireEvent.change(input, { target: { value: "zzzz-no-match-99999" } })
      fireEvent.keyDown(input, { key: "Home" })
      fireEvent.keyDown(input, { key: "End" })
      fireEvent.keyDown(input, { key: "ArrowDown" })
      fireEvent.keyDown(input, { key: "ArrowUp" })
      fireEvent.keyDown(input, { key: "Enter" })
      expect(onOpenChange).not.toHaveBeenCalled()

      // Select a setting:* entry
      fireEvent.change(input, { target: { value: "settings.categories.llm" } })
      fireEvent.keyDown(input, { key: "Enter" })
      expect(mocks.wikiState.setActiveSettingsCategory).toHaveBeenCalledWith("llm")
      expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("settings")
      expect(onOpenChange).toHaveBeenCalledWith(false)

      // Execute action:toggle-chat in non-focus mode
      fireEvent.change(input, { target: { value: "toggleChat" } })
      fireEvent.keyDown(input, { key: "Enter" })
      expect(mocks.wikiState.setChatExpanded).toHaveBeenCalledWith(true)

      // Execute action:toggle-chat in focusMode -> dispatches niko-toggle-ai-chat
      const received: Event[] = []
      const listener = (ev: Event) => received.push(ev)
      window.addEventListener("niko-toggle-ai-chat", listener)
      mocks.wikiState.focusMode = true
      fireEvent.change(input, { target: { value: "toggleChat" } })
      fireEvent.keyDown(input, { key: "Enter" })
      expect(received).toHaveLength(1)
      window.removeEventListener("niko-toggle-ai-chat", listener)
    } finally {
      if (originalPlatform) Object.defineProperty(window.navigator, "platform", originalPlatform)
      if (originalUserAgent) Object.defineProperty(window.navigator, "userAgent", originalUserAgent)
    }
  })
})

describe("FocusContextPeekDrawer wave2 uncovered branches", () => {
  it("handles closed state, empty projectPath, projection error, all character states, workstation fallback, and backlinks navigation", async () => {
    const onClose = vi.fn()
    const { rerender } = render(<FocusContextPeekDrawer open={false} onClose={onClose} projectPath="" />)
    expect(screen.queryByTestId("focus-context-peek-drawer")).toBeNull()

    // Open with empty projectPath -> noProjectCharacters on Characters tab
    rerender(<FocusContextPeekDrawer open onClose={onClose} projectPath="" />)
    fireEvent.keyDown(window, { key: "Enter" })
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("focus-peek-tab-characters"))
    expect(screen.getByText("layout.focusMode.noProjectCharacters")).toBeTruthy()
    expect(mocks.loadSettingProjection).not.toHaveBeenCalled()

    // Switch to Links tab -> clicking backlink navigates
    fireEvent.click(screen.getByTestId("focus-peek-tab-links"))
    fireEvent.click(screen.getByTestId("backlinks-navigate-btn"))
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith("/proj/wiki/chapters/ch-002.md")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    // With projectPath + failing loadSettingProjection -> falls back to empty cast
    mocks.loadSettingProjection.mockRejectedValueOnce(new Error("projection boom"))
    rerender(<FocusContextPeekDrawer open onClose={onClose} projectPath="/proj" />)
    fireEvent.click(screen.getByTestId("focus-peek-tab-characters"))
    await waitFor(() => {
      expect(screen.getByText("layout.focusMode.noCharactersYet")).toBeTruthy()
    })

    // With rich cast covering alive/deceased/unknown + status/null + location/null + lastChapter/null + edges slice
    mocks.loadSettingProjection.mockResolvedValueOnce({
      cast: [
        {
          name: "已故反派",
          isAlive: false,
          status: null,
          location: null,
          lastChapter: null,
          relationCount: 0,
        },
        {
          name: "主角甲",
          isAlive: true,
          status: null,
          location: "京城",
          lastChapter: 5,
          relationCount: 3,
        },
        {
          name: "神秘人",
          isAlive: null,
          status: null,
          location: null,
          lastChapter: null,
          relationCount: 0,
        },
        {
          name: "失踪配角",
          isAlive: null,
          status: "下落不明",
          location: "北境",
          lastChapter: 2,
          relationCount: 1,
        },
      ],
      edges: [
        { from: "主角甲", to: "甲", description: "师徒", lastChapter: 5 },
        { from: "主角甲", to: "乙", description: "盟友", lastChapter: 5 },
        { from: "主角甲", to: "丙", description: "宿敌", lastChapter: 5 },
      ],
      charactersWithoutRelations: 2,
    })
    mocks.wikiState.navigateWithReturn = undefined
    rerender(<FocusContextPeekDrawer open onClose={onClose} projectPath="/proj-2" />)
    await waitFor(() => {
      expect(screen.getByTestId("character-peek-card-已故反派")).toBeTruthy()
    })
    expect(screen.getByTestId("character-peek-card-主角甲").textContent).toContain("甲: 师徒 · 乙: 盟友")
    expect(screen.getByTestId("character-peek-card-主角甲").textContent).not.toContain("丙: 宿敌")
    expect(screen.getByTestId("character-peek-card-神秘人").textContent).toContain("layout.focusMode.characterUnknownStatus")
    expect(screen.getByTestId("character-peek-card-失踪配角").textContent).toContain("下落不明")

    // Open workstation without navigateWithReturn -> falls back to setActiveView("soul")
    fireEvent.click(screen.getByTestId("focus-peek-open-workstation"))
    expect(onClose).toHaveBeenCalled()
    expect(mocks.wikiState.setFocusMode).toHaveBeenCalledWith(false)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("soul")
  })
})

describe("IconSidebar wave2 uncovered branches", () => {
  it("handles writer mode core/extra clicks, 99+ review badge, unknown activeView, nav mode events, and CoverPromptWorkbench dialog", async () => {
    localStorage.setItem(NAV_EXPERIENCE_MODE_KEY, "writer")
    mocks.wikiState.activeView = "worldLibrary"
    mocks.reviewState.items = Array.from({ length: 5 }, () => ({ resolved: false }))

    const onNavigate = vi.fn()
    const { rerender } = render(<IconSidebar onSwitchProject={vi.fn()} onNavigate={onNavigate} />)

    // Writer mode core nav click and review badge (5)
    expect(screen.getByTestId("nav-badge").textContent).toBe("5")
    const coreWikiBtn = document.querySelector('button[data-view="wiki"][data-writer-core="true"]') as HTMLButtonElement
    fireEvent.click(coreWikiBtn)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")
    expect(onNavigate).toHaveBeenCalled()

    // Non-core active view extra button rendered and clickable
    const extraBtn = document.querySelector('button[data-view="worldLibrary"]') as HTMLButtonElement
    expect(extraBtn).toBeTruthy()
    fireEvent.click(extraBtn)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("worldLibrary")

    // Pending count > 99 shows "99+" and unknown activeView skips extra button
    mocks.reviewState.items = Array.from({ length: 105 }, () => ({ resolved: false }))
    mocks.wikiState.activeView = "nonexistentView"
    rerender(<IconSidebar onSwitchProject={vi.fn()} onNavigate={onNavigate} />)
    expect(screen.getByTestId("nav-badge").textContent).toBe("99+")

    // Custom event & storage listeners
    act(() => {
      window.dispatchEvent(new CustomEvent(NAV_EXPERIENCE_MODE_EVENT, { detail: "invalid" }))
      window.dispatchEvent(new CustomEvent(NAV_EXPERIENCE_MODE_EVENT, { detail: "advanced" }))
      window.dispatchEvent(new StorageEvent("storage", { key: "other" }))
      window.dispatchEvent(new StorageEvent("storage", { key: NAV_EXPERIENCE_MODE_KEY }))
      window.dispatchEvent(new StorageEvent("storage", { key: null }))
    })

    // CoverPromptWorkbench lazy dialog entry
    const coverBtn = document.querySelector('[data-cover-workbench-entry="true"]') as HTMLButtonElement
    fireEvent.click(coverBtn)
    await waitFor(() => {
      expect(screen.getByTestId("stub-cover-prompt-workbench")).toBeTruthy()
    })
  })
})

describe("TitleBar wave2 uncovered branches", () => {
  it("handles breadcrumbs, Mac shortcut, return pills, mobile toggle, focus mode styling, and Tauri window error handling", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(window.navigator, "platform")
    Object.defineProperty(window.navigator, "platform", { value: "MacIntel", configurable: true })

    try {
      mocks.isTauri.mockReturnValue(true)
      mocks.tauriWindow.minimize.mockRejectedValueOnce(new Error("minimize failed"))
      mocks.wikiState.activeView = "sources"
      mocks.wikiState.selectedFile = "C:\\proj\\wiki\\outlines\\卷一大纲.md"
      mocks.wikiState.focusMode = true
      mocks.wikiState.returnContext = { view: "workbench", label: "工作台" }

      const onToggleMobileNav = vi.fn()
      const { rerender } = render(
        <TitleBar onToggleMobileNav={onToggleMobileNav} mobileNavOpen />,
      )

      // Mac shortcut + focusMode class + breadcrumb stem from Windows path
      expect(screen.getByText("⌘ K")).toBeTruthy()
      expect(screen.getByTestId("title-bar").className).toContain("bg-background/85")
      expect(screen.getByTestId("titlebar-breadcrumb").textContent).toContain("卷一大纲")

      // Mobile nav toggle button
      const mobileBtn = screen.getByTestId("mobile-nav-toggle")
      expect(mobileBtn.getAttribute("aria-expanded")).toBe("true")
      fireEvent.click(mobileBtn)
      expect(onToggleMobileNav).toHaveBeenCalledTimes(1)

      // Workbench breadcrumb button
      fireEvent.click(screen.getByTestId("titlebar-workbench-btn"))
      expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("workbench")

      // Return pill with label
      const returnPill = screen.getByTestId("titlebar-return-pill")
      expect(returnPill.textContent).toContain("titleBar.returnToLabel")
      fireEvent.click(returnPill)
      expect(mocks.wikiState.returnToOrigin).toHaveBeenCalledTimes(1)

      // Focus toggle button
      fireEvent.click(screen.getByTestId("focus-mode-toggle"))
      expect(mocks.wikiState.setFocusMode).toHaveBeenCalledWith(false)

      // Window minimize error is swallowed cleanly
      fireEvent.click(screen.getByLabelText("titleBar.minimize::{\"defaultValue\":\"最小化\"}"))
      await waitFor(() => {
        expect(mocks.tauriWindow.minimize).toHaveBeenCalledTimes(1)
      })

      // Empty stem (".md") falls back to NAV_ITEMS label; returnContext without label shows default text
      mocks.wikiState.activeView = "wiki"
      mocks.wikiState.selectedFile = "/proj/wiki/chapters/.md"
      mocks.wikiState.returnContext = { view: "workbench" }
      rerender(<TitleBar />)
      expect(screen.getByTestId("titlebar-return-pill").textContent).toContain("titleBar.returnToOrigin")

      // Unknown view (not in NAV_ITEMS, e.g. "settings") yields null breadcrumb; same-view returnContext hides pill
      mocks.wikiState.activeView = "settings"
      mocks.wikiState.selectedFile = null
      mocks.wikiState.returnContext = { view: "settings", label: "设置" }
      rerender(<TitleBar />)
      expect(screen.queryByTestId("titlebar-return-pill")).toBeNull()
      expect(screen.getByTestId("titlebar-breadcrumb").textContent).not.toContain("/")
    } finally {
      if (originalPlatform) Object.defineProperty(window.navigator, "platform", originalPlatform)
    }
  })
})
