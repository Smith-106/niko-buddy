// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Wave 2 高覆盖单测：review-section-panels / review-center-view / use-review-rewrite /
// use-finding-rewrite-controller / review-view

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { cleanup, renderHook } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { CognitionState } from "@/lib/novel/character"
import type {
  DimensionReviewResult,
  GenerationHistoryEntry,
  NovelReviewResult,
} from "@/lib/novel/review"
import type { DashboardIssueRewriteBackup, DashboardIssueState } from "@/lib/dashboard-issue-actions"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"
import type { ReviewRewriteEdit } from "@/lib/review-rewrite-plan"
import type { NovelReviewEntry, ReviewItem } from "@/stores/review-store"
import type { LlmConfig, ReviewRunState } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"
import type { StoryboardTab } from "./review-center-drawers"
import type { WishDriveProfile } from "@/components/novel/wish-drive"

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type MockWikiState = {
  project: WikiProject | null
  novelMode: boolean
  selectedFile: string | null
  selectedReviewFilePath: string
  selectedReviewDimension: string | null
  fileContent: string
  dataVersion: number
  reviewRun: ReviewRunState | null
  llmConfig: LlmConfig
  setSelectedFile: ReturnType<typeof vi.fn>
  setFileContent: ReturnType<typeof vi.fn>
  setActiveView: ReturnType<typeof vi.fn>
  setFileTree: ReturnType<typeof vi.fn>
  setPendingEditorHighlight: ReturnType<typeof vi.fn>
  setSelectedReviewDimension: ReturnType<typeof vi.fn>
  bumpDataVersion: ReturnType<typeof vi.fn>
  cancelReviewRun: ReturnType<typeof vi.fn>
  navigateWithReturn: ReturnType<typeof vi.fn>
}

type MockReviewState = {
  items: ReviewItem[]
  novelReviewEntries: NovelReviewEntry[]
  resolveItem: ReturnType<typeof vi.fn>
  setItems: ReturnType<typeof vi.fn>
  dismissItem: ReturnType<typeof vi.fn>
  clearResolved: ReturnType<typeof vi.fn>
  dismissNovelReviewEntry: ReturnType<typeof vi.fn>
}

const DEFAULT_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-4o",
  ollamaUrl: "http://127.0.0.1:11434",
  customEndpoint: "",
  azureApiVersion: "2024-10-21",
  azureModelFamily: "auto",
  maxContextSize: 128000,
  reasoning: { mode: "auto" },
  localCliIsolation: false,
}

const mocks = vi.hoisted(() => {
  const wikiState: MockWikiState = {
    project: { id: "p1", name: "TestBook", path: "E:/Book" },
    novelMode: true,
    selectedFile: "E:/Book/wiki/chapters/ch01.md",
    selectedReviewFilePath: "E:/Book/wiki/chapters/ch01.md",
    selectedReviewDimension: null,
    fileContent: "# Chapter 1\nOld sentence here.",
    dataVersion: 0,
    reviewRun: null,
    llmConfig: {
      provider: "openai",
      apiKey: "sk-test",
      model: "gpt-4o",
      ollamaUrl: "http://127.0.0.1:11434",
      customEndpoint: "",
      azureApiVersion: "2024-10-21",
      azureModelFamily: "auto",
      maxContextSize: 128000,
      reasoning: { mode: "auto" },
      localCliIsolation: false,
    },
    setSelectedFile: vi.fn(),
    setFileContent: vi.fn(),
    setActiveView: vi.fn(),
    setFileTree: vi.fn(),
    setPendingEditorHighlight: vi.fn(),
    setSelectedReviewDimension: vi.fn(),
    bumpDataVersion: vi.fn(),
    cancelReviewRun: vi.fn(),
    navigateWithReturn: vi.fn(),
  }

  const reviewState: MockReviewState = {
    items: [],
    novelReviewEntries: [],
    resolveItem: vi.fn(),
    setItems: vi.fn(),
    dismissItem: vi.fn(),
    clearResolved: vi.fn(),
    dismissNovelReviewEntry: vi.fn(),
  }

  const i18nExists = vi.fn((key: string) => key === "review.results.dimension.consistency")
  const i18nT = vi.fn((key: string, opts?: Record<string, unknown>) => {
    if (opts && typeof opts.defaultValue === "string") return opts.defaultValue
    return key
  })

  return {
    wikiState,
    reviewState,
    i18nExists,
    i18nT,
    isNarrowViewport: false,
    requestSidebarExpand: vi.fn(),
    requestConfirm: vi.fn<() => Promise<boolean>>(async () => true),
    hasUsableLlm: vi.fn(() => true),
    resolveDefaultModel: vi.fn((cfg: LlmConfig) => cfg),
    readFile: vi.fn<(path: string) => Promise<string>>(async () => "# Chapter 1\nOld sentence here."),
    writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(async () => {}),
    listDirectory: vi.fn(async () => []),
    deleteFile: vi.fn<(path: string) => Promise<void>>(async () => {}),
    syncWikiFtsAfterWrite: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    invalidateChapterCache: vi.fn(),
    extractChapterNumber: vi.fn((_name: string): number | null => 1),
    findChapterFileByNumber: vi.fn<(projectPath: string, ch: number) => Promise<string | null>>(
      async () => "E:/Book/wiki/chapters/ch01.md",
    ),
    loadCognitionState: vi.fn<() => Promise<CognitionState | null>>(async () => null),
    loadEmotionLedger: vi.fn(async () => ({ entries: [] })),
    getCircuitBreakerStatus: vi.fn<() => { status: "tripped" | "armed" | "open"; reason: string } | null>(() => null),
    exportEvidenceChainForReview: vi.fn(() => ({ json: '{"ok":true}' })),
    dismissFinding: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    listGenerationHistory: vi.fn<() => Promise<GenerationHistoryEntry[]>>(async () => []),
    deleteGenerationHistoryEntry: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    startNovelReviewRun: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    startSixDimensionReviewRun: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    reviewChapter: vi.fn<() => Promise<NovelReviewResult[]>>(async () => []),
    queryCanonBatch: vi.fn<
      () => Promise<{ results: Array<Array<{ edge_kind: string; predicate?: string; target_id?: string }>> }>
    >(async () => ({ results: [[]] })),
    writeFindingRewriteDraft: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    acceptFindingRewriteDraft: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    rejectFindingRewriteDraft: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    withProjectLock: vi.fn(async <T,>(_projectPath: string, fn: () => Promise<T>): Promise<T> => fn()),
    getUserMemoryStore: vi.fn(() => null),
    loadDashboardIssueState: vi.fn<() => Promise<DashboardIssueState>>(async () => ({
      ignored: {},
      rewrites: {},
    })),
    saveDashboardIssueState: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    restoreDashboardRewriteInMarkdown: vi.fn<(md: string, backup: DashboardIssueRewriteBackup) => string | null>(
      (md, backup) => (md.includes(backup.replacementText) ? md.replace(backup.replacementText, backup.originalText) : null),
    ),
    generateReviewRewriteEdits: vi.fn<() => Promise<ReviewRewriteEdit[]>>(async () => []),
    applyReviewRewriteEditsToMarkdown: vi.fn<
      (
        markdown: string,
        edits: ReviewRewriteEdit[],
      ) =>
        | { ok: true; markdown: string; applied: Array<{ edit: ReviewRewriteEdit; backup: Omit<DashboardIssueRewriteBackup, "itemId" | "targetPath"> }> }
        | { ok: false; failed: ReviewRewriteEdit[] }
    >((markdown, edits) => {
      let next = markdown
      const applied: Array<{ edit: ReviewRewriteEdit; backup: Omit<DashboardIssueRewriteBackup, "itemId" | "targetPath"> }> = []
      for (const edit of edits) {
        if (!next.includes(edit.originalText)) {
          return { ok: false, failed: [edit] }
        }
        next = next.replace(edit.originalText, edit.replacementText)
        applied.push({
          edit,
          backup: {
            evidence: edit.originalText,
            originalText: edit.originalText,
            replacementText: edit.replacementText,
            updatedAt: "2026-01-01T00:00:00Z",
          },
        })
      }
      return { ok: true, markdown: next, applied }
    }),
    findReviewRewriteAnchors: vi.fn<() => Array<{ selection: { text: string } }>>(() => []),
    formatMeasurementFingerprintSummary: vi.fn(() => "fp:v1:abc123"),
    loadStyleRadarInput: vi.fn(async () => null),
    lastFindingCompareProps: null as Record<string, unknown> | null,
    lastWishProfile: null as WishDriveProfile | null,
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.i18nT }),
}))

vi.mock("@/i18n", () => ({
  default: {
    t: (key: string, opts?: Record<string, unknown>) => mocks.i18nT(key, opts),
    exists: (key: string) => mocks.i18nExists(key),
  },
}))

vi.mock("@/stores/wiki-store", () => {
  const useWikiStore = Object.assign(
    (selector: (s: MockWikiState) => unknown) => selector(mocks.wikiState),
    { getState: () => mocks.wikiState },
  )
  return { useWikiStore }
})

vi.mock("@/stores/review-store", () => {
  const useReviewStore = Object.assign(
    (selector: (s: MockReviewState) => unknown) => selector(mocks.reviewState),
    { getState: () => mocks.reviewState },
  )
  return { useReviewStore }
})

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: () => mocks.requestConfirm(),
}))

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: () => mocks.hasUsableLlm(),
}))

vi.mock("@/lib/novel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel")>()
  return {
    ...actual,
    resolveDefaultModel: (cfg: LlmConfig) => mocks.resolveDefaultModel(cfg),
  }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    resolveDefaultModel: (cfg: LlmConfig) => mocks.resolveDefaultModel(cfg),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) => mocks.readFile(path),
    writeFileAtomic: (path: string, content: string) => mocks.writeFileAtomic(path, content),
    listDirectory: () => mocks.listDirectory(),
    deleteFile: (path: string) => mocks.deleteFile(path),
  }
})

vi.mock("@/lib/wiki-fts-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki-fts-sync")>()
  return {
    ...actual,
    syncWikiFtsAfterWrite: (...args: unknown[]) => mocks.syncWikiFtsAfterWrite(...args),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    invalidateChapterCache: (...args: unknown[]) => mocks.invalidateChapterCache(...args),
    extractChapterNumber: (name: string) => mocks.extractChapterNumber(name),
    findChapterFileByNumber: (pp: string, ch: number) => mocks.findChapterFileByNumber(pp, ch),
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCognitionState: () => mocks.loadCognitionState(),
    loadEmotionLedger: () => mocks.loadEmotionLedger(),
    getCircuitBreakerStatus: () => mocks.getCircuitBreakerStatus(),
  }
})

vi.mock("@/lib/novel/export-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/export-kit")>()
  return {
    ...actual,
    exportEvidenceChainForReview: () => mocks.exportEvidenceChainForReview(),
  }
})

vi.mock("@/lib/novel/governance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/governance")>()
  return {
    ...actual,
    dismissFinding: (...args: unknown[]) => mocks.dismissFinding(...args),
  }
})

vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    listGenerationHistory: () => mocks.listGenerationHistory(),
    deleteGenerationHistoryEntry: (...args: unknown[]) => mocks.deleteGenerationHistoryEntry(...args),
    startNovelReviewRun: (...args: unknown[]) => mocks.startNovelReviewRun(...args),
    startSixDimensionReviewRun: (...args: unknown[]) => mocks.startSixDimensionReviewRun(...args),
    reviewChapter: () => mocks.reviewChapter(),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    queryCanonBatch: () => mocks.queryCanonBatch(),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    writeFindingRewriteDraft: (...args: unknown[]) => mocks.writeFindingRewriteDraft(...args),
    acceptFindingRewriteDraft: (...args: unknown[]) => mocks.acceptFindingRewriteDraft(...args),
    rejectFindingRewriteDraft: (...args: unknown[]) => mocks.rejectFindingRewriteDraft(...args),
  }
})

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  return {
    ...actual,
    withProjectLock: <T,>(pp: string, fn: () => Promise<T>) => mocks.withProjectLock(pp, fn),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    formatMeasurementFingerprintSummary: () => mocks.formatMeasurementFingerprintSummary(),
  }
})

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    loadStyleRadarInput: () => mocks.loadStyleRadarInput(),
  }
})

vi.mock("@/lib/user-memory/session", () => ({
  getUserMemoryStore: () => mocks.getUserMemoryStore(),
}))

vi.mock("@/lib/dashboard-issue-actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dashboard-issue-actions")>()
  return {
    ...actual,
    loadDashboardIssueState: () => mocks.loadDashboardIssueState(),
    saveDashboardIssueState: (...args: unknown[]) => mocks.saveDashboardIssueState(...args),
    restoreDashboardRewriteInMarkdown: (md: string, backup: DashboardIssueRewriteBackup) =>
      mocks.restoreDashboardRewriteInMarkdown(md, backup),
  }
})

vi.mock("@/lib/review-rewrite-plan", () => ({
  generateReviewRewriteEdits: () => mocks.generateReviewRewriteEdits(),
  applyReviewRewriteEditsToMarkdown: (md: string, edits: ReviewRewriteEdit[]) =>
    mocks.applyReviewRewriteEditsToMarkdown(md, edits),
  findReviewRewriteAnchors: () => mocks.findReviewRewriteAnchors(),
}))

vi.mock("@/components/layout/sidebar-breakpoint", () => ({
  requestSidebarExpand: () => mocks.requestSidebarExpand(),
  useIsBelowBookOptSidebarBreakpoint: () => mocks.isNarrowViewport,
}))

vi.mock("@/components/editor/wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => <div data-testid="mock-wiki-reader">{body}</div>,
}))

vi.mock("@/components/novel/review-job-status-strip", () => ({
  ReviewJobStatusStrip: ({ refreshKey }: { refreshKey: string }) => (
    <div data-testid="mock-job-strip" data-refresh={refreshKey} />
  ),
}))

vi.mock("@/components/dashboard/dashboard-view", () => ({
  DashboardView: ({ headerActions }: { headerActions?: ReactNode }) => (
    <div data-testid="mock-dashboard-view">{headerActions}</div>
  ),
}))

vi.mock("@/components/novel/book-optimization-panel", () => ({
  BookOptimizationPanel: () => <div data-testid="mock-book-opt" />,
}))

vi.mock("@/components/novel/storyboard-studio-view", () => ({
  StoryboardStudioView: ({
    initialTab,
    onTabChange,
    onChapterOpened,
  }: {
    initialTab?: StoryboardTab
    onTabChange?: (tab: StoryboardTab) => void
    onChapterOpened?: () => void
  }) => (
    <div data-testid="mock-storyboard-studio" data-tab={initialTab}>
      <button type="button" data-testid="sb-studio-tab-timeline" onClick={() => onTabChange?.("timeline")}>
        tab
      </button>
      <button type="button" data-testid="sb-studio-open-chapter" onClick={() => onChapterOpened?.()}>
        open
      </button>
    </div>
  ),
}))

vi.mock("@/components/novel/corkboard-view", () => ({ CorkboardView: () => <div data-testid="mock-corkboard" /> }))
vi.mock("@/components/novel/plotgrid-view", () => ({ PlotgridView: () => <div data-testid="mock-plotgrid" /> }))
vi.mock("@/components/novel/timeline-view", () => ({ TimelineView: () => <div data-testid="mock-timeline" /> }))
vi.mock("@/components/novel/craft/arc-workbench", () => ({ ArcWorkbench: () => <div data-testid="mock-arc" /> }))
vi.mock("@/components/novel/craft/thrill-dashboard", () => ({ ThrillDashboard: () => <div data-testid="mock-thrill" /> }))
vi.mock("@/components/novel/craft/technique-panel", () => ({ TechniquePanel: () => <div data-testid="mock-technique" /> }))
vi.mock("@/components/novel/style-radar-panel", () => ({ StyleRadarPanel: () => <div data-testid="mock-style-radar" /> }))
vi.mock("@/components/novel/craft/thrill-echarts", () => ({
  SixDimRadarChart: () => <div data-testid="mock-six-dim-radar" />,
}))
vi.mock("@/components/novel/wish-drive", () => ({
  WishDrive: ({ profile }: { profile: WishDriveProfile | null }) => {
    mocks.lastWishProfile = profile
    return <div data-testid="mock-wish-drive" data-has-profile={String(Boolean(profile))} />
  },
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean
    onOpenChange?: (next: boolean) => void
    children: ReactNode
  }) =>
    open ? (
      <div data-testid="mock-dialog">
        <button type="button" data-testid="mock-dialog-backdrop-close" onClick={() => onOpenChange?.(false)}>
          x
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock("./finding-compare-dialog", () => ({
  FindingCompareDialog: (props: {
    open: boolean
    chapterContent: string
    onClose: () => void
    onAccept: () => void
    onReject: () => void
  }) => {
    mocks.lastFindingCompareProps = props
    return (
      <div data-testid="mock-finding-compare" data-chapter-content={props.chapterContent}>
        <button type="button" data-testid="mock-fc-close" onClick={props.onClose}>close</button>
        <button type="button" data-testid="mock-fc-accept" onClick={props.onAccept}>accept</button>
        <button type="button" data-testid="mock-fc-reject" onClick={props.onReject}>reject</button>
      </div>
    )
  },
}))

import {
  ReviewCognitionPanel,
  ReviewEmptyState,
  ReviewHistorySection,
  ReviewItemsQueueSection,
  ReviewScrollContent,
  ReviewTopStatusBlocks,
  ReviewViewHeader,
} from "./review-section-panels"
import {
  ReviewCenterView,
  deriveSixDimScores,
  projectWishDriveProfile,
} from "./review-center-view"
import { useReviewRewrite } from "./use-review-rewrite"
import { useFindingRewriteController } from "./use-finding-rewrite-controller"
import { ReviewView } from "./review-view"

function makeActionItem(overrides: Partial<NovelReviewActionItem> = {}): NovelReviewActionItem {
  return {
    id: "act-1",
    source: "review",
    severity: "blocking",
    reviewSeverity: "error",
    detail: "consistency",
    message: "Contradiction found",
    evidence: "Old sentence here.",
    secondaryEvidence: "Extra quote",
    suggestion: "Fix the sentence",
    targetPath: "E:/Book/wiki/chapters/ch01.md",
    ...overrides,
  }
}

function makeEdit(overrides: Partial<ReviewRewriteEdit> = {}): ReviewRewriteEdit {
  return {
    id: "e1",
    originalText: "Old sentence here.",
    replacementText: "New sentence here.",
    note: "Fixed",
    ...overrides,
  }
}

function resetMocks(): void {
  mocks.wikiState.project = { id: "p1", name: "TestBook", path: "E:/Book" }
  mocks.wikiState.novelMode = true
  mocks.wikiState.selectedFile = "E:/Book/wiki/chapters/ch01.md"
  mocks.wikiState.selectedReviewFilePath = "E:/Book/wiki/chapters/ch01.md"
  mocks.wikiState.selectedReviewDimension = null
  mocks.wikiState.fileContent = "# Chapter 1\nOld sentence here."
  mocks.wikiState.dataVersion = 0
  mocks.wikiState.reviewRun = null
  mocks.wikiState.llmConfig = { ...DEFAULT_LLM }
  mocks.wikiState.setSelectedFile.mockReset()
  mocks.wikiState.setFileContent.mockReset()
  mocks.wikiState.setActiveView.mockReset()
  mocks.wikiState.setFileTree.mockReset()
  mocks.wikiState.setPendingEditorHighlight.mockReset()
  mocks.wikiState.setSelectedReviewDimension.mockReset()
  mocks.wikiState.bumpDataVersion.mockReset()
  mocks.wikiState.cancelReviewRun.mockReset()
  mocks.wikiState.navigateWithReturn.mockReset()

  mocks.reviewState.items = []
  mocks.reviewState.novelReviewEntries = []
  mocks.reviewState.resolveItem.mockReset()
  mocks.reviewState.setItems.mockReset()
  mocks.reviewState.dismissItem.mockReset()
  mocks.reviewState.clearResolved.mockReset()
  mocks.reviewState.dismissNovelReviewEntry.mockReset()

  mocks.isNarrowViewport = false
  mocks.lastFindingCompareProps = null
  mocks.lastWishProfile = null
  mocks.requestSidebarExpand.mockReset()
  mocks.requestConfirm.mockReset().mockResolvedValue(true)
  mocks.hasUsableLlm.mockReset().mockReturnValue(true)
  mocks.resolveDefaultModel.mockReset().mockImplementation((cfg) => cfg)
  mocks.readFile.mockReset().mockResolvedValue("# Chapter 1\nOld sentence here.")
  mocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
  mocks.listDirectory.mockReset().mockResolvedValue([])
  mocks.deleteFile.mockReset().mockResolvedValue(undefined)
  mocks.syncWikiFtsAfterWrite.mockReset().mockResolvedValue(undefined)
  mocks.invalidateChapterCache.mockReset()
  mocks.extractChapterNumber.mockReset().mockReturnValue(1)
  mocks.findChapterFileByNumber.mockReset().mockResolvedValue("E:/Book/wiki/chapters/ch01.md")
  mocks.loadCognitionState.mockReset().mockResolvedValue(null)
  mocks.loadEmotionLedger.mockReset().mockResolvedValue({ entries: [] })
  mocks.getCircuitBreakerStatus.mockReset().mockReturnValue(null)
  mocks.exportEvidenceChainForReview.mockReset().mockReturnValue({ json: '{"ok":true}' })
  mocks.dismissFinding.mockReset().mockResolvedValue(undefined)
  mocks.listGenerationHistory.mockReset().mockResolvedValue([])
  mocks.deleteGenerationHistoryEntry.mockReset().mockResolvedValue(undefined)
  mocks.startNovelReviewRun.mockReset().mockResolvedValue(undefined)
  mocks.startSixDimensionReviewRun.mockReset().mockResolvedValue(undefined)
  mocks.reviewChapter.mockReset().mockResolvedValue([])
  mocks.queryCanonBatch.mockReset().mockResolvedValue({ results: [[]] })
  mocks.writeFindingRewriteDraft.mockReset().mockResolvedValue(undefined)
  mocks.acceptFindingRewriteDraft.mockReset().mockResolvedValue(undefined)
  mocks.rejectFindingRewriteDraft.mockReset().mockResolvedValue(undefined)
  mocks.withProjectLock.mockReset().mockImplementation(async (_pp, fn) => fn())
  mocks.getUserMemoryStore.mockReset().mockReturnValue(null)
  mocks.loadDashboardIssueState.mockReset().mockResolvedValue({ ignored: {}, rewrites: {} })
  mocks.saveDashboardIssueState.mockReset().mockResolvedValue(undefined)
  mocks.generateReviewRewriteEdits.mockReset().mockResolvedValue([])
  mocks.findReviewRewriteAnchors.mockReset().mockReturnValue([])
  mocks.i18nExists.mockReset().mockImplementation((key: string) => key === "review.results.dimension.consistency")
}

beforeEach(() => {
  resetMocks()
})

afterEach(() => {
  cleanup()
})

// ── 1. review-section-panels ────────────────────────────────────────────────────

describe("review-section-panels", () => {
  it("ReviewViewHeader / ReviewTopStatusBlocks / ReviewEmptyState 覆盖全部条件分支", () => {
    const onExport = vi.fn()
    const onReview = vi.fn()
    const onClear = vi.fn()
    const onDismiss = vi.fn()

    const { rerender } = render(
      <ReviewViewHeader
        novelMode={true}
        isReviewing={true}
        breakerStatus={{ status: "tripped", reason: "too intense" }}
        headerCount={3}
        allReviewResults={[{ type: "consistency", severity: "error", message: "m1", evidence: "", relatedMemory: "", suggestion: "" }]}
        hasTargetFile={true}
        reviewButtonLabel="Running..."
        resolvedCount={2}
        alertMessage="Rewrite alert"
        onExportEvidence={onExport}
        onNovelReview={onReview}
        onClearResolved={onClear}
        onDismissAlert={onDismiss}
      />,
    )
    expect(screen.getByTestId("mock-job-strip")).toHaveAttribute("data-refresh", "running")
    fireEvent.click(screen.getByTestId("export-evidence-chain"))
    expect(onExport).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText("novel.review.clearResolved"))
    expect(onClear).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText("common.dismiss"))
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // non-novelMode + custom title + 0 counts
    rerender(
      <ReviewViewHeader
        novelMode={false}
        isReviewing={false}
        breakerStatus={null}
        title="Custom Review"
        headerCount={0}
        allReviewResults={[]}
        hasTargetFile={false}
        reviewButtonLabel="Start"
        resolvedCount={1}
        alertMessage={null}
        onExportEvidence={onExport}
        onNovelReview={onReview}
        onClearResolved={onClear}
        onDismissAlert={onDismiss}
      />,
    )
    expect(screen.getByText("Custom Review")).toBeInTheDocument()
    expect(screen.getByText("review.clearResolved")).toBeInTheDocument()

    // ReviewTopStatusBlocks：Track B + fingerprint + summary + dimensionMeters + explicitContent
    mocks.wikiState.reviewRun = {
      runId: "r1",
      projectPath: "E:/Book",
      running: true,
      results: [],
      thinking: "global thinking",
      dimensionThinking: { thrill: "dim thrill thinking" },
    }
    const topView = render(
      <ReviewTopStatusBlocks
        reviewActionError="action err"
        reviewError="run err"
        dimensionKey="thrill"
        selectedDimensionResult={{ score: 8.5, status: "pass", summary: "Good thrill", issues: [] } as unknown as DimensionReviewResult}
        measurementFingerprint={{ protocolVersion: "v1" } as unknown as NonNullable<ReviewRunState["measurementFingerprint"]>}
        dimensionMeters={[{ key: "thrill", label: "Thrill", score: 8.5 }]}
        isReviewing={true}
        reviewThinkingContent="explicit stream"
        reviewThinkingTitle="Thinking"
      />,
    )
    expect(screen.getByTestId("review-action-error")).toHaveTextContent("action err")
    expect(screen.getByTestId("measurement-fingerprint-summary")).toHaveTextContent("fp:v1:abc123")
    expect(screen.getByText("reviewCenter.trackBDimBadge")).toBeInTheDocument()
    expect(screen.getByText("reviewCenter.notProductGate")).toBeInTheDocument()
    expect(screen.getByTestId("mock-wiki-reader")).toHaveTextContent("explicit stream")

    // Track A + 订阅 dimensionThinking（无 explicitContent）
    topView.rerender(
      <ReviewTopStatusBlocks
        reviewActionError={null}
        dimensionKey="consistency"
        selectedDimensionResult={{ score: 9.2, status: "pass", issues: [] } as unknown as DimensionReviewResult}
        dimensionMeters={[]}
        isReviewing={true}
        reviewThinkingTitle="Dim Thinking"
      />,
    )
    expect(screen.getByText("reviewCenter.trackADimBadge")).toBeInTheDocument()
    expect(screen.queryByTestId("mock-wiki-reader")).toBeNull() // consistency 无 thinking -> 返回 null

    // 无 dimensionKey -> 订阅 global thinking
    topView.rerender(
      <ReviewTopStatusBlocks
        reviewActionError={null}
        dimensionMeters={[]}
        isReviewing={true}
        reviewThinkingTitle="Global Thinking"
      />,
    )
    expect(screen.getByTestId("mock-wiki-reader")).toHaveTextContent("global thinking")

    // ReviewEmptyState：novelMode true/false + custom message + button click
    const onContinue = vi.fn()
    const emptyView = render(<ReviewEmptyState novelMode={true} onContinueWriting={onContinue} />)
    expect(screen.getByText("novel.review.allClear")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("review-empty-continue"))
    expect(onContinue).toHaveBeenCalledTimes(1)

    emptyView.rerender(<ReviewEmptyState novelMode={false} emptyMessage="Nothing left" onContinueWriting={onContinue} />)
    expect(screen.getByText("Nothing left")).toBeInTheDocument()
    expect(screen.getByText("review.allClearHint")).toBeInTheDocument()
  })

  it("ReviewItemsQueueSection / ReviewHistorySection / ReviewCognitionPanel / ReviewScrollContent 全分支", () => {
    const onBatchAccept = vi.fn()
    const onBatchUndo = vi.fn()
    const pendingItem: ReviewItem = {
      id: "i1",
      type: "contradiction",
      title: "Conflict",
      description: "desc",
      options: [{ label: "Fix", action: "open:a" }],
      createdAt: 1700000000000,
      resolved: false,
    }
    const resolvedItem: ReviewItem = {
      id: "i2",
      type: "suggestion",
      title: "Done",
      description: "desc2",
      options: [],
      createdAt: 1700000000000,
      resolved: true,
      resolvedAction: "ok",
    }
    const novelEntry: NovelReviewEntry = {
      id: "ne1",
      chapterNumber: 3,
      createdAt: "2026-01-01T12:00:00Z",
      results: [{ type: "consistency", severity: "error", message: "bad", evidence: "", relatedMemory: "", suggestion: "" }],
      resolved: false,
    }

    const qView = render(
      <ReviewItemsQueueSection
        novelMode={true}
        pending={[pendingItem]}
        resolved={[resolvedItem]}
        pendingNovelEntries={[novelEntry]}
        lastBatchIds={["i2"]}
        onOpenChapter={vi.fn()}
        onDismissNovelEntry={vi.fn()}
        onBatchAccept={onBatchAccept}
        onBatchUndo={onBatchUndo}
        onResolve={vi.fn()}
        onDismissItem={vi.fn()}
      />,
    )
    expect(screen.getByTestId("novel-review-entries-section")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("review-batch-accept"))
    fireEvent.click(screen.getByTestId("review-batch-undo"))
    expect(onBatchAccept).toHaveBeenCalledTimes(1)
    expect(onBatchUndo).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/novel\.review\.resolvedSeparator/)).toBeInTheDocument()

    qView.rerender(
      <ReviewItemsQueueSection
        novelMode={false}
        pending={[pendingItem]}
        resolved={[resolvedItem]}
        pendingNovelEntries={[]}
        lastBatchIds={null}
        onOpenChapter={vi.fn()}
        onDismissNovelEntry={vi.fn()}
        onBatchAccept={onBatchAccept}
        onBatchUndo={onBatchUndo}
        onResolve={vi.fn()}
        onDismissItem={vi.fn()}
      />,
    )
    expect(screen.getByText(/review\.resolvedSeparator/)).toBeInTheDocument()
    qView.unmount()

    // ReviewHistorySection 分页 + 嵌套结果分页 + 空结果 + 删除/展开
    const historyEntries: GenerationHistoryEntry[] = [
      {
        id: "h1",
        filePath: "E:/Book/.history/h1.json",
        title: "Ch1 Review",
        createdAt: "2026-05-01T10:00:00Z",
        kind: "review",
        results: [
          { type: "consistency", severity: "error", message: "err1", suggestion: "sug1" },
          { type: "custom_dim", severity: "warning", message: "warn1" },
          { type: "note_dim", severity: "info", message: "info1" },
        ],
      } as GenerationHistoryEntry,
      {
        id: "h2",
        filePath: "E:/Book/.history/h2.json",
        title: "Ch2 Review",
        createdAt: "2026-05-02T10:00:00Z",
        kind: "review",
        results: [],
      } as GenerationHistoryEntry,
    ]
    const onToggleExpand = vi.fn()
    const onDeleteEntry = vi.fn()
    let histPage = 0
    let resPage = 0
    const onHistoryPageChange = vi.fn((updater: (p: number) => number) => {
      histPage = updater(histPage)
    })
    const onEntryResultsPageChange = vi.fn((updater: (p: number) => number) => {
      resPage = updater(resPage)
    })

    const hView = render(
      <ReviewHistorySection
        reviewHistory={historyEntries}
        expandedHistoryId="h1"
        reviewHistoryPage={0}
        reviewEntryResultsPage={0}
        pageSize={1}
        onToggleExpand={onToggleExpand}
        onDeleteEntry={onDeleteEntry}
        onHistoryPageChange={onHistoryPageChange}
        onEntryResultsPageChange={onEntryResultsPageChange}
      />,
    )
    fireEvent.click(screen.getByText("Ch1 Review"))
    expect(onToggleExpand).toHaveBeenCalledWith("h1", true)
    fireEvent.click(screen.getByLabelText("novel.history.delete"))
    expect(onDeleteEntry).toHaveBeenCalledWith(historyEntries[0])

    // 点击嵌套结果下一页 + 历史列表下一页
    const nextBtns = screen.getAllByTestId("pagination-next")
    fireEvent.click(nextBtns[0]!)
    fireEvent.click(nextBtns[1]!)
    expect(resPage).toBe(1)
    expect(histPage).toBe(1)

    // 切到第 2 页渲染空结果条目 h2，再测上一页回调
    hView.rerender(
      <ReviewHistorySection
        reviewHistory={historyEntries}
        expandedHistoryId="h2"
        reviewHistoryPage={1}
        reviewEntryResultsPage={1}
        pageSize={1}
        onToggleExpand={onToggleExpand}
        onDeleteEntry={onDeleteEntry}
        onHistoryPageChange={onHistoryPageChange}
        onEntryResultsPageChange={onEntryResultsPageChange}
      />,
    )
    expect(screen.getByText("novel.history.emptyResult")).toBeInTheDocument()
    // 回到第 1 页且结果页为 1 以测试嵌套结果 prev 与历史 prev
    hView.rerender(
      <ReviewHistorySection
        reviewHistory={historyEntries}
        expandedHistoryId="h1"
        reviewHistoryPage={1}
        reviewEntryResultsPage={1}
        pageSize={1}
        onToggleExpand={onToggleExpand}
        onDeleteEntry={onDeleteEntry}
        onHistoryPageChange={onHistoryPageChange}
        onEntryResultsPageChange={onEntryResultsPageChange}
      />,
    )
    fireEvent.click(screen.getByTestId("pagination-prev"))
    expect(histPage).toBe(0)
    hView.rerender(
      <ReviewHistorySection
        reviewHistory={historyEntries}
        expandedHistoryId="h1"
        reviewHistoryPage={0}
        reviewEntryResultsPage={1}
        pageSize={1}
        onToggleExpand={onToggleExpand}
        onDeleteEntry={onDeleteEntry}
        onHistoryPageChange={onHistoryPageChange}
        onEntryResultsPageChange={onEntryResultsPageChange}
      />,
    )
    fireEvent.click(screen.getAllByTestId("pagination-prev")[0]!)
    expect(resPage).toBe(0)
    hView.unmount()

    // ReviewCognitionPanel：空态 + 完整角色认知 + 读者已知 + 缺省数组防御
    const onCogToggle = vi.fn()
    const emptyCognition = { lastUpdatedChapter: 0, characters: undefined, readerKnows: undefined } as unknown as CognitionState
    const cView = render(
      <ReviewCognitionPanel cognitionState={emptyCognition} cognitionExpanded={false} onToggle={onCogToggle} />,
    )
    fireEvent.click(screen.getByText("novel.cognition.title"))
    expect(onCogToggle).toHaveBeenCalledTimes(1)
    expect(screen.getByText("novel.cognition.noData")).toBeInTheDocument()

    const richCognition: CognitionState = {
      lastUpdatedChapter: 5,
      characters: [
        { character: "Alice", knows: ["Secret A"], doesNotKnow: ["Betrayal B"] },
        { character: "Bob", knows: undefined as unknown as string[], doesNotKnow: undefined as unknown as string[] },
      ],
      readerKnows: ["Truth X"],
    }
    cView.rerender(<ReviewCognitionPanel cognitionState={richCognition} cognitionExpanded={true} onToggle={onCogToggle} />)
    expect(screen.getByText("Secret A")).toBeInTheDocument()
    expect(screen.getByText("Betrayal B")).toBeInTheDocument()
    expect(screen.getByText("Truth X")).toBeInTheDocument()
    cView.unmount()

    // ReviewScrollContent：isEmpty=true 与 isEmpty=false
    const scrollProps = {
      reviewActionError: null,
      dimensionMeters: [],
      isReviewing: false,
      reviewThinkingTitle: "T",
      isEmpty: true,
      novelMode: true,
      onContinueWriting: vi.fn(),
      pending: [],
      resolved: [],
      pendingNovelEntries: [],
      lastBatchIds: null,
      onOpenChapter: vi.fn(),
      onDismissNovelEntry: vi.fn(),
      onBatchAccept: vi.fn(),
      onBatchUndo: vi.fn(),
      onResolve: vi.fn(),
      onDismissItem: vi.fn(),
      dimensionScoped: false,
      novelReviewActionItemsCount: 0,
      filteredActionItems: [],
      severityFilter: "all" as const,
      rewrites: {},
      rewriteBusyId: null,
      dismissTarget: null,
      dismissPanelId: "dp",
      dismissReason: "false_positive" as const,
      dismissNote: "",
      onSeverityFilterChange: vi.fn(),
      onOpenItem: vi.fn(),
      onOpenHighlight: vi.fn(),
      onRunAiRewrite: vi.fn(),
      onSetFindingCompareTarget: vi.fn(),
      onViewRewrite: vi.fn(),
      onRestoreRewrite: vi.fn(),
      onIgnoreItem: vi.fn(),
      onToggleDismissTarget: vi.fn(),
      onDismissReasonChange: vi.fn(),
      onDismissNoteChange: vi.fn(),
      onConfirmDismiss: vi.fn(),
      onCancelDismiss: vi.fn(),
      showReviewHistory: false,
      reviewHistory: [],
      expandedHistoryId: null,
      reviewHistoryPage: 0,
      reviewEntryResultsPage: 0,
      pageSize: 10,
      onToggleExpand: vi.fn(),
      onDeleteEntry: vi.fn(),
      onHistoryPageChange: vi.fn(),
      onEntryResultsPageChange: vi.fn(),
      cognitionState: null,
      cognitionExpanded: false,
      onToggleCognition: vi.fn(),
    }
    const scView = render(<ReviewScrollContent {...scrollProps} />)
    expect(screen.getByTestId("review-empty-continue")).toBeInTheDocument()
    scView.rerender(
      <ReviewScrollContent
        {...scrollProps}
        isEmpty={false}
        showReviewHistory={true}
        reviewHistory={historyEntries}
        cognitionState={richCognition}
      />,
    )
    expect(screen.getByText("novel.review.historyTitle")).toBeInTheDocument()
    expect(screen.getByText("novel.cognition.title")).toBeInTheDocument()
  })
})

// ── 2. review-center-view ───────────────────────────────────────────────────────

describe("review-center-view", () => {
  it("纯函数 deriveSixDimScores 与 projectWishDriveProfile 覆盖全部边界分支", () => {
    expect(deriveSixDimScores(null)).toBeUndefined()
    expect(deriveSixDimScores(undefined)).toBeUndefined()
    expect(
      deriveSixDimScores({
        consistency: { score: Number.NaN, status: "fail", issues: [] } as unknown as DimensionReviewResult,
      }),
    ).toBeUndefined()
    expect(
      deriveSixDimScores({
        consistency: { score: 9.1, status: "pass", issues: [] } as unknown as DimensionReviewResult,
        pacing: { score: Number.POSITIVE_INFINITY, status: "pass", issues: [] } as unknown as DimensionReviewResult,
      }),
    ).toEqual({ consistency: 9.1 })

    expect(projectWishDriveProfile([])).toBeNull()
    expect(projectWishDriveProfile([{ edge_kind: "other", predicate: "x", target_id: "y" }])).toBeNull()
    expect(
      projectWishDriveProfile([
        { edge_kind: "motivation", predicate: "复仇。细节", target_id: "t1" },
        { edge_kind: "motivation", predicate: "   ", target_id: "t1" },
        { edge_kind: "arc", predicate: "invalid_stage", target_id: "" },
      ]),
    ).toEqual({
      entityId: "canon:protagonist",
      wish: ["复仇"],
      motive: ["t1"],
      wmaAction: [],
      arcStage: null,
    })
    expect(
      projectWishDriveProfile([{ edge_kind: "arc", predicate: "climax", target_id: "" }]),
    ).toEqual({
      entityId: "canon:protagonist",
      wish: undefined,
      motive: undefined,
      wmaAction: [],
      arcStage: "climax",
    })
  })

  it("所有路由分支、雷达卡片、窄屏侧栏展开、抽屉切换/关闭与 wish-drive 查询全覆盖", async () => {
    // 1) DashboardView（带六维雷达）+ ReviewStartButton 全状态
    mocks.wikiState.selectedReviewDimension = null
    mocks.wikiState.reviewRun = {
      runId: "r-done",
      projectPath: "E:/Book",
      running: false,
      results: [{ type: "consistency", severity: "warning", message: "w1", evidence: "", relatedMemory: "", suggestion: "" }],
      dimensionResults: {
        consistency: { score: 8.8, status: "pass", issues: [] } as unknown as DimensionReviewResult,
      },
    }
    const { rerender, unmount } = render(<ReviewCenterView />)
    expect(screen.getByTestId("review-center-dashboard-six-dim-radar")).toBeInTheDocument()
    expect(screen.getByTestId("review-run-done")).toHaveTextContent("reviewCenter.reviewDone")

    // 点击开始审校 -> 先进入 preparingReview，再调 startSixDimensionReviewRun
    const readDef = createDeferred<string>()
    mocks.readFile.mockReturnValueOnce(readDef.promise)
    fireEvent.click(screen.getByText("reviewCenter.startReview"))
    expect(screen.getByTestId("review-run-status")).toHaveTextContent("reviewCenter.preparingReview")
    await act(async () => {
      readDef.resolve("# Ch1")
      await readDef.promise
    })
    await waitFor(() => expect(mocks.startSixDimensionReviewRun).toHaveBeenCalledTimes(1))

    // readFile 失败显示错误与重试提示
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.readFile.mockRejectedValueOnce(new Error("read boom"))
    fireEvent.click(screen.getByText("reviewCenter.startReview"))
    await waitFor(() => expect(screen.getByTestId("review-start-error")).toHaveTextContent("read boom"))
    expect(screen.getByText("reviewCenter.retryHint")).toBeInTheDocument()
    errSpy.mockRestore()

    // 审校完成 0 问题 + 无选中文件提示 + reviewRun.error 且不可审校
    mocks.wikiState.selectedReviewFilePath = ""
    mocks.wikiState.reviewRun = { runId: "r-0", projectPath: "E:/Book", running: false, results: [] }
    rerender(<ReviewCenterView />)
    expect(screen.getByTestId("review-start-hint")).toBeInTheDocument()
    expect(screen.getByTestId("review-run-done")).toHaveTextContent("reviewCenter.reviewDoneEmpty")

    mocks.wikiState.reviewRun = { runId: "r-err", projectPath: "E:/Book", running: false, results: [], error: "llm fail" }
    rerender(<ReviewCenterView />)
    expect(screen.getByTestId("review-start-error")).toHaveTextContent("llm fail")

    // running=true（有/无 dimensionProgress）与取消按钮
    mocks.wikiState.selectedReviewFilePath = "E:/Book/wiki/chapters/ch01.md"
    mocks.wikiState.reviewRun = {
      runId: "r-run",
      projectPath: "E:/Book",
      running: true,
      results: [],
      dimensionProgress: "3/6",
    }
    rerender(<ReviewCenterView />)
    expect(screen.getByTestId("review-run-status")).toHaveTextContent("3/6")
    fireEvent.click(screen.getByText("reviewCenter.cancelReview"))
    expect(mocks.wikiState.cancelReviewRun).toHaveBeenCalledTimes(1)

    mocks.wikiState.reviewRun = { runId: "r-run2", projectPath: "E:/Book", running: true, results: [] }
    rerender(<ReviewCenterView />)
    expect(screen.getByTestId("review-run-status")).toHaveTextContent("reviewCenter.reviewingAction")

    // 返回章节按钮
    fireEvent.click(screen.getByTestId("review-center-return-chapter"))
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith("E:/Book/wiki/chapters/ch01.md")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    // 2) 各路由分支：storyboard-studio / book-optimization（窄屏展开按钮）/ ai-review / character-report / six-dim
    mocks.wikiState.reviewRun = null
    mocks.wikiState.selectedReviewDimension = "storyboard-studio"
    rerender(<ReviewCenterView />)
    await waitFor(() => expect(screen.getByTestId("mock-storyboard-studio")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("sb-studio-tab-timeline"))
    fireEvent.click(screen.getByTestId("sb-studio-open-chapter"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    mocks.isNarrowViewport = true
    mocks.wikiState.selectedReviewDimension = "book-optimization"
    rerender(<ReviewCenterView />)
    await waitFor(() => expect(screen.getByTestId("mock-book-opt")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("review-center-expand-sidebar"))
    expect(mocks.requestSidebarExpand).toHaveBeenCalledTimes(1)

    mocks.wikiState.selectedReviewDimension = "ai-review"
    rerender(<ReviewCenterView />)
    expect(screen.getByText("novel.review.title")).toBeInTheDocument()

    mocks.wikiState.selectedReviewDimension = "character-report"
    rerender(<ReviewCenterView />)
    expect(screen.getAllByText("reviewCenter.characterHitReport").length).toBeGreaterThan(0)

    mocks.wikiState.selectedReviewDimension = "consistency"
    rerender(<ReviewCenterView />)
    expect(screen.getAllByText("reviewCenter.dimension.consistency").length).toBeGreaterThan(0)

    // 3) 抽屉开关：storyboard（切 tab、关闭回焦、全屏展开）& craft（wish-drive 查询成功 + 关闭回焦）
    fireEvent.click(screen.getByTestId("review-center-summary-storyboard"))
    expect(document.querySelector('[data-storyboard-panel="true"]')).not.toBeNull()
    fireEvent.click(document.querySelector('[data-storyboard-close="true"]')!)
    expect(document.querySelector('[data-storyboard-panel="true"]')).toBeNull()

    fireEvent.click(screen.getByTestId("review-center-summary-storyboard"))
    fireEvent.click(screen.getByTestId("storyboard-drawer-expand-fullscreen"))
    expect(mocks.wikiState.setSelectedReviewDimension).toHaveBeenCalledWith("storyboard-studio")

    // 打开 craft 抽屉 -> 切 wish-drive 触发 queryCanonBatch 成功
    mocks.queryCanonBatch.mockResolvedValueOnce({
      results: [[{ edge_kind: "motivation", predicate: "守护家园。", target_id: "home" }]],
    })
    fireEvent.click(screen.getByTestId("review-center-summary-craft"))
    fireEvent.click(document.querySelector('[data-craft-tab="wish-drive"]')!)
    await waitFor(() => expect(screen.getByTestId("mock-wish-drive")).toHaveAttribute("data-has-profile", "true"))
    fireEvent.click(document.querySelector('[data-craft-close="true"]')!)
    expect(document.querySelector('[data-craft-panel="true"]')).toBeNull()
    // 再次切换同抽屉关闭
    fireEvent.click(screen.getByTestId("review-center-summary-craft"))
    fireEvent.click(screen.getByTestId("review-center-summary-craft"))
    expect(document.querySelector('[data-craft-panel="true"]')).toBeNull()
    unmount()

    // 4) wish-drive 查询失败降级为空列表 & 卸载取消
    mocks.wikiState.selectedReviewDimension = null
    mocks.queryCanonBatch.mockRejectedValueOnce(new Error("canon fail"))
    const vFail = render(<ReviewCenterView />)
    fireEvent.click(screen.getByTestId("review-center-summary-craft"))
    fireEvent.click(document.querySelector('[data-craft-tab="wish-drive"]')!)
    await waitFor(() => expect(mocks.queryCanonBatch).toHaveBeenCalled())
    vFail.unmount()

    const canonDef = createDeferred<{ results: Array<Array<{ edge_kind: string; predicate?: string; target_id?: string }>> }>()
    mocks.queryCanonBatch.mockReturnValueOnce(canonDef.promise)
    const vCancel = render(<ReviewCenterView />)
    fireEvent.click(screen.getByTestId("review-center-summary-craft"))
    fireEvent.click(document.querySelector('[data-craft-tab="wish-drive"]')!)
    vCancel.unmount()
    canonDef.resolve({ results: [[]] })
    await Promise.resolve()
  })
})

// ── 3. use-review-rewrite ───────────────────────────────────────────────────────

describe("use-review-rewrite", () => {
  function setupRewriteHook(overrides: Partial<Parameters<typeof useReviewRewrite>[0]> = {}) {
    const persistIssueState = vi.fn(async () => {})
    const showAiRewriteAlert = vi.fn()
    const bumpDataVersion = vi.fn()
    const setFileContent = vi.fn()
    const setPendingEditorHighlight = vi.fn()
    const setSelectedFile = vi.fn()
    const setActiveView = vi.fn()
    const props = {
      project: { id: "p1", name: "Book", path: "E:/Book" } as WikiProject | null,
      issueState: { ignored: {}, rewrites: {} } as DashboardIssueState,
      persistIssueState,
      showAiRewriteAlert,
      t: mocks.i18nT as unknown as Parameters<typeof useReviewRewrite>[0]["t"],
      bumpDataVersion,
      selectedFile: "E:/Book/wiki/chapters/ch01.md" as string | null,
      setFileContent,
      setPendingEditorHighlight,
      setSelectedFile,
      setActiveView,
      ...overrides,
    }
    const hook = renderHook((p: Parameters<typeof useReviewRewrite>[0]) => useReviewRewrite(p), {
      initialProps: props,
    })
    return {
      ...hook,
      props,
      persistIssueState,
      showAiRewriteAlert,
      bumpDataVersion,
      setFileContent,
      setPendingEditorHighlight,
      setSelectedFile,
      setActiveView,
    }
  }

  it("runNovelReviewAiRewrite、单条/全量重生成、编辑辅助函数与项目切换重置全覆盖", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const item = makeActionItem()

    // 1) 无项目告警
    const noProj = setupRewriteHook({ project: null })
    await act(async () => {
      await noProj.result.current.runNovelReviewAiRewrite(item)
    })
    expect(noProj.showAiRewriteAlert).toHaveBeenCalledWith("review.rewrite.alertNoProject")
    // dialog 为空时编辑 helper 与 regenerateAll/One 安全早退
    act(() => {
      noProj.result.current.handleRewriteEditReplacementChange("x", "y")
      noProj.result.current.handleRewriteEditIgnoredChange("x", true)
      noProj.result.current.handleIgnoreAllRewriteEdits()
      noProj.result.current.handleEditAllRewriteEdits()
    })
    await act(async () => {
      await noProj.result.current.handleRegenerateAllRewrite()
      await noProj.result.current.handleRegenerateOneRewrite("x")
      await noProj.result.current.handleApplyRewrite()
      await noProj.result.current.handleRestoreRewrite(item)
      await noProj.result.current.handleViewRewrite(item)
    })
    noProj.unmount()

    // 2) 无可用模型、越界路径、读文件失败/空、空结果、抛错（含脱敏与空串回退）
    const ctx = setupRewriteHook()
    mocks.hasUsableLlm.mockReturnValueOnce(false)
    await act(async () => {
      await ctx.result.current.runNovelReviewAiRewrite(item)
    })
    expect(ctx.showAiRewriteAlert).toHaveBeenCalledWith("review.rewrite.alertNoModel")

    await act(async () => {
      await ctx.result.current.runNovelReviewAiRewrite(makeActionItem({ targetPath: "E:/Outside/evil.md" }))
    })
    expect(ctx.showAiRewriteAlert).toHaveBeenCalledWith("review.rewriteReadTargetFailed")

    mocks.readFile.mockRejectedValueOnce(new Error("read fail"))
    await act(async () => {
      await ctx.result.current.runNovelReviewAiRewrite(item)
    })
    expect(ctx.showAiRewriteAlert).toHaveBeenCalledWith("review.rewrite.alertNoChapter")

    mocks.generateReviewRewriteEdits.mockResolvedValueOnce([])
    await act(async () => {
      await ctx.result.current.runNovelReviewAiRewrite(item)
    })
    expect(ctx.result.current.rewriteError).toBe("review.rewrite.errorNoEdits")

    mocks.generateReviewRewriteEdits.mockRejectedValueOnce(new Error("https://api.example.com Bearer tok"))
    await act(async () => {
      await ctx.result.current.runNovelReviewAiRewrite(item)
    })
    expect(ctx.result.current.rewriteError).toContain("[url]")

    mocks.generateReviewRewriteEdits.mockRejectedValueOnce("")
    await act(async () => {
      await ctx.result.current.runNovelReviewAiRewrite(item)
    })
    expect(ctx.result.current.rewriteError).toBe("review.rewrite.errorRegenerate")

    // 3) 正常生成 2 条改写 -> 测试 4 个 edit helpers + regenerateAll + regenerateOne（含读盘降级缓存、空结果、失败、越界、成功）
    mocks.generateReviewRewriteEdits.mockResolvedValueOnce([
      makeEdit({ id: "a", originalText: "Old sentence here.", replacementText: "New 1" }),
      makeEdit({ id: "b", originalText: "Chapter 1", replacementText: "Chapter One" }),
    ])
    await act(async () => {
      await ctx.result.current.runNovelReviewAiRewrite(item)
    })
    expect(ctx.result.current.rewriteDialog?.edits).toHaveLength(2)

    const firstId = ctx.result.current.rewriteDialog!.edits[0]!.id
    act(() => {
      ctx.result.current.handleRewriteEditReplacementChange(firstId, "Edited 1")
      ctx.result.current.handleRewriteEditIgnoredChange(firstId, true)
      ctx.result.current.handleRewriteEditIgnoredChange(firstId, false)
      ctx.result.current.handleIgnoreAllRewriteEdits()
      ctx.result.current.handleEditAllRewriteEdits()
    })
    expect(ctx.result.current.rewriteDialog?.edits[0]?.editing).toBe(true)

    // regenerateOne: 不存在的 editId 早退
    await act(async () => {
      await ctx.result.current.handleRegenerateOneRewrite("non-existent")
    })

    // regenerateOne: readFile 失败回退缓存 + 成功更新第一条保留第二条
    mocks.readFile.mockRejectedValueOnce(new Error("disk hiccup"))
    mocks.generateReviewRewriteEdits.mockResolvedValueOnce([
      makeEdit({ originalText: "Old sentence here.", replacementText: "Regen 1", note: "r1" }),
    ])
    await act(async () => {
      await ctx.result.current.handleRegenerateOneRewrite(firstId)
    })
    expect(ctx.result.current.rewriteDialog?.edits[0]?.replacementText).toBe("Regen 1")

    // regenerateOne: 空结果与抛错
    mocks.generateReviewRewriteEdits.mockResolvedValueOnce([])
    await act(async () => {
      await ctx.result.current.handleRegenerateOneRewrite(firstId)
    })
    expect(ctx.result.current.rewriteError).toBe("review.rewrite.errorSingleNoResult")

    mocks.generateReviewRewriteEdits.mockRejectedValueOnce("")
    await act(async () => {
      await ctx.result.current.handleRegenerateOneRewrite(firstId)
    })
    expect(ctx.result.current.rewriteError).toBe("review.rewrite.errorRegenerate")

    // regenerateOne: 越界 dialog.targetPath
    act(() => {
      ctx.result.current.setRewriteDialog((cur) => (cur ? { ...cur, targetPath: "E:/Bad/x.md" } : cur))
    })
    await act(async () => {
      await ctx.result.current.handleRegenerateOneRewrite(firstId)
    })
    expect(ctx.result.current.rewriteError).toBe("review.rewriteReadTargetFailed")

    // handleRegenerateAllRewrite
    mocks.generateReviewRewriteEdits.mockResolvedValueOnce([makeEdit()])
    await act(async () => {
      await ctx.result.current.handleRegenerateAllRewrite()
    })
    expect(ctx.result.current.rewriteError).toBeNull()

    // 项目切换重置 dialog / error / busy
    ctx.rerender({ ...ctx.props, project: { id: "p2", name: "Book2", path: "E:/Book2" } })
    expect(ctx.result.current.rewriteDialog).toBeNull()
    expect(ctx.result.current.rewriteError).toBeNull()
    errSpy.mockRestore()
  })

  it("handleApplyRewrite / handleRestoreRewrite / handleViewRewrite 全分支与取消竞态", async () => {
    const item = makeActionItem()
    const ctx = setupRewriteHook()

    // 1) 无有效 edit -> errorNoActiveEdits
    act(() => {
      ctx.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit(), status: "ignored", editing: false }],
      })
    })
    await act(async () => {
      await ctx.result.current.handleApplyRewrite()
    })
    expect(ctx.result.current.rewriteError).toBe("review.rewrite.errorNoActiveEdits")

    // 2) 锚点匹配失败 -> errorAnchorFailed
    act(() => {
      ctx.result.current.setRewriteError(null)
      ctx.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit({ originalText: "MISSING ANCHOR" }), status: "pending", editing: false }],
      })
    })
    await act(async () => {
      await ctx.result.current.handleApplyRewrite()
    })
    expect(ctx.result.current.rewriteError).toBe("review.rewrite.errorAnchorFailed")

    // 3) 写入失败（write_failed）与空文件（empty_content -> failureMessage 为 null）
    act(() => {
      ctx.result.current.setRewriteError(null)
      ctx.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit(), status: "pending", editing: false }],
      })
    })
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    await act(async () => {
      await ctx.result.current.handleApplyRewrite()
    })
    expect(ctx.result.current.rewriteError).toBeTruthy()

    act(() => ctx.result.current.setRewriteError(null))
    mocks.readFile.mockResolvedValueOnce("")
    await act(async () => {
      await ctx.result.current.handleApplyRewrite()
    })
    expect(ctx.result.current.rewriteError).toBeNull()

    // 4) 成功 apply -> 写盘、bumpDataVersion、syncSelectedEditor、persistIssueState、关闭 dialog
    await act(async () => {
      await ctx.result.current.handleApplyRewrite()
    })
    expect(ctx.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(ctx.setFileContent).toHaveBeenCalledWith("# Chapter 1\nNew sentence here.")
    expect(ctx.persistIssueState).toHaveBeenCalledTimes(1)
    expect(ctx.result.current.rewriteDialog).toBeNull()

    // 5) handleRestoreRewrite & handleViewRewrite（带备份）
    const backup: DashboardIssueRewriteBackup = {
      itemId: `${item.id}:edit-1`,
      targetPath: item.targetPath,
      evidence: "Old sentence here.",
      originalText: "Old sentence here.",
      replacementText: "New sentence here.",
      updatedAt: "2026-01-01T00:00:00Z",
    }
    const backupCtx = setupRewriteHook({
      issueState: {
        ignored: {},
        rewrites: {
          [`${item.id}:edit-1`]: backup,
          [`${item.id}:edit-2`]: { ...backup, itemId: `${item.id}:edit-2`, replacementText: "NOT_IN_DOC" },
        },
      },
    })

    // viewRewrite 成功（命中 replacementText）与回退 firstBackup.replacementText
    mocks.readFile.mockResolvedValueOnce("# Chapter 1\nNew sentence here.")
    await act(async () => {
      await backupCtx.result.current.handleViewRewrite(item)
    })
    expect(backupCtx.setSelectedFile).toHaveBeenCalledWith(item.targetPath)
    expect(backupCtx.setActiveView).toHaveBeenCalledWith("wiki")

    mocks.readFile.mockResolvedValueOnce("# Chapter 1\nUnrelated text")
    await act(async () => {
      await backupCtx.result.current.handleViewRewrite(item)
    })
    expect(backupCtx.setPendingEditorHighlight).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "New sentence here." }),
    )

    // viewRewrite readFile 失败提前返回
    mocks.readFile.mockRejectedValueOnce(new Error("read fail"))
    await act(async () => {
      await backupCtx.result.current.handleViewRewrite(item)
    })

    // viewRewrite 越界路径告警
    const badBackupCtx = setupRewriteHook({
      issueState: {
        ignored: {},
        rewrites: { [item.id]: { ...backup, targetPath: "E:/Outside/bad.md" } },
      },
    })
    await act(async () => {
      await badBackupCtx.result.current.handleViewRewrite(item)
    })
    expect(badBackupCtx.showAiRewriteAlert).toHaveBeenCalledWith("review.rewriteReadTargetFailed")

    // restoreRewrite：失败告警 + 成功恢复
    await act(async () => {
      await badBackupCtx.result.current.handleRestoreRewrite(item)
    })
    expect(badBackupCtx.showAiRewriteAlert).toHaveBeenCalledTimes(2)
    badBackupCtx.unmount()

    mocks.readFile.mockResolvedValue("# Chapter 1\nNew sentence here.")
    await act(async () => {
      await backupCtx.result.current.handleRestoreRewrite(item)
    })
    expect(backupCtx.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(backupCtx.persistIssueState).toHaveBeenCalledWith({ ignored: {}, rewrites: {} })
    backupCtx.unmount()
    ctx.unmount()

    // 6) 有项目但无备份时 restore/view 早退 + 空内容 restore（failureMessage 为 null）
    const emptyBkCtx = setupRewriteHook({ issueState: { ignored: {}, rewrites: {} } })
    await act(async () => {
      await emptyBkCtx.result.current.handleRestoreRewrite(item)
      await emptyBkCtx.result.current.handleViewRewrite(item)
    })
    emptyBkCtx.unmount()

    const emptyDiskRestore = setupRewriteHook({
      issueState: { ignored: {}, rewrites: { [item.id]: backup } },
    })
    mocks.readFile.mockResolvedValueOnce("")
    await act(async () => {
      await emptyDiskRestore.result.current.handleRestoreRewrite(item)
    })
    expect(emptyDiskRestore.showAiRewriteAlert).not.toHaveBeenCalled()
    emptyDiskRestore.unmount()

    // 7) 写锁并发争用（同步双调用 apply / restore）、取消竞态与过期 dialog 丢弃
    const lockDef = createDeferred<void>()
    mocks.writeFileAtomic.mockReturnValueOnce(lockDef.promise)
    const busyCtx = setupRewriteHook({
      issueState: { ignored: {}, rewrites: { [item.id]: backup } },
    })
    act(() => {
      busyCtx.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit(), status: "pending", editing: false }],
      })
    })
    mocks.readFile.mockResolvedValue("# Chapter 1\nOld sentence here.")
    let applyP1!: Promise<void>
    let applyP2!: Promise<void>
    act(() => {
      applyP1 = busyCtx.result.current.handleApplyRewrite()
      applyP2 = busyCtx.result.current.handleApplyRewrite() // 同 tick 二次调用命中 !lock
    })
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    // 锁占用期间并发触发均被守卫忽略
    await act(async () => {
      await busyCtx.result.current.runNovelReviewAiRewrite(item)
      await busyCtx.result.current.handleRegenerateOneRewrite("e1")
      await busyCtx.result.current.handleRestoreRewrite(item)
    })
    // 卸载取消：锁释放后不更新状态
    busyCtx.unmount()
    lockDef.resolve()
    await Promise.all([applyP1, applyP2])

    // 同步双调用 restore 命中 !lock，并测 restore 卸载取消
    const restoreDef = createDeferred<void>()
    mocks.writeFileAtomic.mockReturnValueOnce(restoreDef.promise)
    const restoreRace = setupRewriteHook({
      issueState: { ignored: {}, rewrites: { [item.id]: backup } },
    })
    mocks.readFile.mockResolvedValue("# Chapter 1\nNew sentence here.")
    let r1!: Promise<void>
    let r2!: Promise<void>
    act(() => {
      r1 = restoreRace.result.current.handleRestoreRewrite(item)
      r2 = restoreRace.result.current.handleRestoreRewrite(item)
    })
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    restoreRace.unmount()
    restoreDef.resolve()
    await Promise.all([r1, r2])

    // persistIssueState 期间卸载取消（executeReviewApplyRewrite 尾部取消检查）
    const persistDef = createDeferred<void>()
    const persistRace = setupRewriteHook({
      persistIssueState: vi.fn(() => persistDef.promise),
    })
    act(() => {
      persistRace.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit(), status: "pending", editing: false }],
      })
    })
    mocks.readFile.mockResolvedValue("# Chapter 1\nOld sentence here.")
    let pApply!: Promise<void>
    act(() => {
      pApply = persistRace.result.current.handleApplyRewrite()
    })
    await waitFor(() => expect(persistRace.props.persistIssueState).toHaveBeenCalled())
    persistRace.unmount()
    persistDef.resolve()
    await pApply

    // runNovelReviewAiRewrite / regenerateOne / viewRewrite 的卸载取消与 dialog 已关闭丢弃
    const errSpy2 = vi.spyOn(console, "error").mockImplementation(() => {})
    const rdCancel1 = createDeferred<string>()
    mocks.readFile.mockReturnValueOnce(rdCancel1.promise)
    const c1 = setupRewriteHook()
    let cp1!: Promise<void>
    act(() => { cp1 = c1.result.current.runNovelReviewAiRewrite(item) })
    c1.unmount()
    rdCancel1.resolve("# Ch1")
    await cp1

    const genCancelOk = createDeferred<ReviewRewriteEdit[]>()
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(genCancelOk.promise)
    const c2 = setupRewriteHook()
    let cp2!: Promise<void>
    act(() => { cp2 = c2.result.current.runNovelReviewAiRewrite(item) })
    await waitFor(() => expect(mocks.generateReviewRewriteEdits).toHaveBeenCalled())
    c2.unmount()
    genCancelOk.resolve([makeEdit()])
    await cp2

    const genCancelErr = createDeferred<ReviewRewriteEdit[]>()
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(genCancelErr.promise)
    const c3 = setupRewriteHook()
    let cp3!: Promise<void>
    act(() => { cp3 = c3.result.current.runNovelReviewAiRewrite(item) })
    await waitFor(() => expect(mocks.generateReviewRewriteEdits).toHaveBeenCalled())
    c3.unmount()
    genCancelErr.reject(new Error("late"))
    await cp3

    // 生成完成前对话框已关闭（!current || current.item.id !== item.id）
    const genStaleDlg = createDeferred<ReviewRewriteEdit[]>()
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(genStaleDlg.promise)
    const c4 = setupRewriteHook()
    let cp4!: Promise<void>
    act(() => { cp4 = c4.result.current.runNovelReviewAiRewrite(item) })
    await waitFor(() => expect(mocks.generateReviewRewriteEdits).toHaveBeenCalled())
    act(() => c4.result.current.setRewriteDialog(null))
    await act(async () => {
      genStaleDlg.resolve([makeEdit()])
      await cp4
    })
    expect(c4.result.current.rewriteDialog).toBeNull()

    // regenerateOne：readFile 取消、generateEdits 取消、catch 取消、dialog 已关闭
    const rOneRead = createDeferred<string>()
    mocks.readFile.mockReturnValueOnce(rOneRead.promise)
    const c5 = setupRewriteHook()
    act(() => {
      c5.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit({ id: "ed-1" }), status: "pending", editing: false }],
      })
    })
    let cp5!: Promise<void>
    act(() => { cp5 = c5.result.current.handleRegenerateOneRewrite("ed-1") })
    c5.unmount()
    rOneRead.resolve("# Ch1")
    await cp5

    const rOneGenOk = createDeferred<ReviewRewriteEdit[]>()
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(rOneGenOk.promise)
    const c6 = setupRewriteHook()
    act(() => {
      c6.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit({ id: "ed-1" }), status: "pending", editing: false }],
      })
    })
    let cp6!: Promise<void>
    act(() => { cp6 = c6.result.current.handleRegenerateOneRewrite("ed-1") })
    await waitFor(() => expect(mocks.generateReviewRewriteEdits).toHaveBeenCalled())
    c6.unmount()
    rOneGenOk.resolve([makeEdit()])
    await cp6

    const rOneGenErr = createDeferred<ReviewRewriteEdit[]>()
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(rOneGenErr.promise)
    const c7 = setupRewriteHook()
    act(() => {
      c7.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit({ id: "ed-1" }), status: "pending", editing: false }],
      })
    })
    let cp7!: Promise<void>
    act(() => { cp7 = c7.result.current.handleRegenerateOneRewrite("ed-1") })
    await waitFor(() => expect(mocks.generateReviewRewriteEdits).toHaveBeenCalled())
    c7.unmount()
    rOneGenErr.reject(new Error("late one err"))
    await cp7

    const rOneStale = createDeferred<ReviewRewriteEdit[]>()
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(rOneStale.promise)
    const c8 = setupRewriteHook()
    act(() => {
      c8.result.current.setRewriteDialog({
        item,
        targetPath: item.targetPath,
        chapterContent: "# Chapter 1\nOld sentence here.",
        edits: [{ ...makeEdit({ id: "ed-1" }), status: "pending", editing: false }],
      })
    })
    let cp8!: Promise<void>
    act(() => { cp8 = c8.result.current.handleRegenerateOneRewrite("ed-1") })
    await waitFor(() => expect(mocks.generateReviewRewriteEdits).toHaveBeenCalled())
    act(() => c8.result.current.setRewriteDialog(null))
    await act(async () => {
      rOneStale.resolve([makeEdit()])
      await cp8
    })
    expect(c8.result.current.rewriteDialog).toBeNull()
    c4.unmount()
    c8.unmount()

    // viewRewrite：readFile 期间卸载取消
    const viewDef = createDeferred<string>()
    mocks.readFile.mockReturnValueOnce(viewDef.promise)
    const c9 = setupRewriteHook({
      issueState: { ignored: {}, rewrites: { [item.id]: backup } },
    })
    let cp9!: Promise<void>
    act(() => { cp9 = c9.result.current.handleViewRewrite(item) })
    c9.unmount()
    viewDef.resolve("# Chapter 1\nNew sentence here.")
    await cp9
    expect(c9.setSelectedFile).not.toHaveBeenCalled()
    errSpy2.mockRestore()
  })
})

// ── 4. use-finding-rewrite-controller ───────────────────────────────────────────

describe("use-finding-rewrite-controller", () => {
  function setupController(overrides: Partial<Parameters<typeof useFindingRewriteController>[0]> = {}) {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    const props: Parameters<typeof useFindingRewriteController>[0] = {
      open: true,
      finding: makeActionItem(),
      chapterContent: "# Chapter 1\nOld sentence here.",
      llmConfig: { ...DEFAULT_LLM },
      projectPath: "E:/Book",
      sessionId: "sess-1",
      onAccept,
      onReject,
      ...overrides,
    }
    const hook = renderHook(
      (p: Parameters<typeof useFindingRewriteController>[0]) => useFindingRewriteController(p),
      { initialProps: props },
    )
    return { ...hook, props, onAccept, onReject }
  }

  it("生成流程：open=false、磁盘回读、越界路径、读盘失败、空改写、多条改写与草稿失败、卸载取消", async () => {
    // open=false 不触发生成
    const closed = setupController({ open: false })
    expect(mocks.generateReviewRewriteEdits).not.toHaveBeenCalled()
    expect(closed.result.current.edits).toEqual([])
    closed.unmount()

    // chapterContent="" + 越界路径 -> 报错
    const badPath = setupController({
      chapterContent: "",
      finding: makeActionItem({ targetPath: "E:/Outside/bad.md" }),
    })
    await waitFor(() => expect(badPath.result.current.errorMsg).toBe("review.rewriteReadTargetFailed"))
    badPath.unmount()

    // chapterContent="" + readFile 失败 -> 报错
    mocks.readFile.mockRejectedValueOnce(new Error("no file"))
    const readErr = setupController({ chapterContent: "" })
    await waitFor(() => expect(readErr.result.current.errorMsg).toBe("review.rewriteReadTargetFailed"))
    readErr.unmount()

    // chapterContent="" + readFile 成功 + 空改写数组 -> rewriteAnchorNotFound
    mocks.readFile.mockResolvedValueOnce("# Chapter 1\nOld sentence here.")
    mocks.generateReviewRewriteEdits.mockResolvedValueOnce([])
    const emptyGen = setupController({ chapterContent: "" })
    await waitFor(() => expect(emptyGen.result.current.errorMsg).toBe("review.rewriteAnchorNotFound"))
    emptyGen.unmount()

    // 多条改写 + writeFindingRewriteDraft 失败 -> 阻断 handleAccept
    mocks.generateReviewRewriteEdits.mockResolvedValueOnce([
      makeEdit({ id: "e1", originalText: "Old sentence here.", replacementText: "New A" }),
      makeEdit({ id: "e2", originalText: "Chapter 1", replacementText: "Chapter One" }),
    ])
    mocks.writeFindingRewriteDraft.mockRejectedValueOnce(new Error("draft write boom"))
    const draftErr = setupController()
    await waitFor(() => expect(draftErr.result.current.errorMsg).toBe("draft write boom"))
    await act(async () => {
      await draftErr.result.current.handleAccept()
    })
    expect(draftErr.onAccept).not.toHaveBeenCalled()
    draftErr.unmount()

    // 卸载取消：生成中卸载后 resolve 与 reject 均不更新状态
    const genDef1 = createDeferred<ReviewRewriteEdit[]>()
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(genDef1.promise)
    const u1 = setupController()
    u1.unmount()
    genDef1.resolve([makeEdit()])

    const genDef2 = createDeferred<ReviewRewriteEdit[]>()
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(genDef2.promise)
    const u2 = setupController()
    u2.unmount()
    genDef2.reject(new Error("late gen err"))
    await Promise.resolve()
  })

  it("handleAccept 全链路（成功、防重入、门控拦截、锚点失败、冲突、读/写失败、FTS非致命失败、取消）与 handleReject", async () => {
    mocks.generateReviewRewriteEdits.mockResolvedValue([
      makeEdit({ id: "e1", originalText: "Old sentence here.", replacementText: "New A" }),
      makeEdit({ id: "e2", originalText: "# Chapter 1", replacementText: "# Chapter One" }),
    ])

    // 1) 成功路径（含 FTS 失败非致命 + selectedFile 命中更新 + compareMode 切换）
    const okCtx = setupController()
    await waitFor(() => expect(okCtx.result.current.edits).toHaveLength(2))
    act(() => {
      okCtx.result.current.setCompareMode("monaco")
      okCtx.result.current.setModifiedText("New A edited")
    })
    expect(okCtx.result.current.compareMode).toBe("monaco")

    mocks.readFile.mockResolvedValue("# Chapter 1\nOld sentence here.")
    mocks.reviewChapter.mockResolvedValueOnce([
      { type: "pacing", severity: "warning", message: "non-blocking", evidence: "", relatedMemory: "", suggestion: "" },
    ])
    mocks.syncWikiFtsAfterWrite.mockRejectedValueOnce(new Error("fts busy"))
    await act(async () => {
      await okCtx.result.current.handleAccept()
    })
    expect(okCtx.onAccept).toHaveBeenCalledTimes(1)
    expect(mocks.wikiState.setFileContent).toHaveBeenCalledWith("# Chapter One\nNew A edited")
    expect(mocks.wikiState.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(mocks.acceptFindingRewriteDraft).toHaveBeenCalledWith("E:/Book", "sess-1")
    okCtx.unmount()

    // 2) 目标路径越界
    const badTarget = setupController({ finding: makeActionItem({ targetPath: "E:/Other/x.md" }) })
    await waitFor(() => expect(badTarget.result.current.edits).toHaveLength(2))
    await act(async () => {
      await badTarget.result.current.handleAccept()
    })
    expect(badTarget.result.current.errorMsg).toBe("review.rewriteReadTargetFailed")
    badTarget.unmount()

    // 3) 首次 readFile 失败、锚点失败、reviewChapter 阻断、reviewChapter 抛错
    const errCtx = setupController()
    await waitFor(() => expect(errCtx.result.current.edits).toHaveLength(2))

    mocks.readFile.mockRejectedValueOnce(new Error("read fail"))
    await act(async () => {
      await errCtx.result.current.handleAccept()
    })
    expect(errCtx.result.current.errorMsg).toBe("review.rewriteReadTargetFailed")

    mocks.readFile.mockResolvedValueOnce("no matching anchor text")
    await act(async () => {
      await errCtx.result.current.handleAccept()
    })
    expect(errCtx.result.current.gateErrors?.[0]?.type).toBe("rewrite-apply")

    mocks.readFile.mockResolvedValueOnce("# Chapter 1\nOld sentence here.")
    mocks.reviewChapter.mockResolvedValueOnce([
      { type: "consistency", severity: "error", message: "blocked", evidence: "", relatedMemory: "", suggestion: "" },
    ])
    await act(async () => {
      await errCtx.result.current.handleAccept()
    })
    expect(errCtx.result.current.gateErrors?.[0]?.message).toBe("blocked")

    mocks.readFile.mockResolvedValueOnce("# Chapter 1\nOld sentence here.")
    mocks.reviewChapter.mockRejectedValueOnce(new Error("gate crashed"))
    await act(async () => {
      await errCtx.result.current.handleAccept()
    })
    expect(errCtx.result.current.errorMsg).toBe("gate crashed")

    // 4) 锁内复检：read_failed、conflict、write_error
    mocks.readFile
      .mockResolvedValueOnce("# Chapter 1\nOld sentence here.")
      .mockRejectedValueOnce(new Error("re-read fail"))
    mocks.reviewChapter.mockResolvedValueOnce([])
    await act(async () => {
      await errCtx.result.current.handleAccept()
    })
    expect(errCtx.result.current.errorMsg).toBe("review.rewriteReadTargetFailed")

    mocks.readFile
      .mockResolvedValueOnce("# Chapter 1\nOld sentence here.")
      .mockResolvedValueOnce("# Chapter 1\nExternally edited!")
    mocks.reviewChapter.mockResolvedValueOnce([])
    await act(async () => {
      await errCtx.result.current.handleAccept()
    })
    expect(errCtx.result.current.errorMsg).toBe("review.rewriteApplyFailed")

    mocks.readFile.mockResolvedValue("# Chapter 1\nOld sentence here.")
    mocks.reviewChapter.mockResolvedValueOnce([])
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk write err"))
    await act(async () => {
      await errCtx.result.current.handleAccept()
    })
    expect(errCtx.result.current.errorMsg).toBe("disk write err")

    // 5) 防重入 + handleReject 成功与失败
    const revDef = createDeferred<NovelReviewResult[]>()
    mocks.reviewChapter.mockReturnValueOnce(revDef.promise)
    let acceptP!: Promise<void>
    act(() => {
      acceptP = errCtx.result.current.handleAccept()
    })
    // 重入直接返回
    await act(async () => {
      await errCtx.result.current.handleAccept()
    })
    // 期间点击 reject 推进 sessionToken 触发取消分支
    mocks.rejectFindingRewriteDraft.mockRejectedValueOnce(new Error("reject fail"))
    await act(async () => {
      await errCtx.result.current.handleReject()
    })
    expect(errCtx.result.current.errorMsg).toBe("reject fail")
    await act(async () => {
      revDef.resolve([])
      await acceptP
    })

    mocks.rejectFindingRewriteDraft.mockResolvedValueOnce(undefined)
    await act(async () => {
      await errCtx.result.current.handleReject()
    })
    expect(errCtx.onReject).toHaveBeenCalledTimes(1)
    errCtx.unmount()

    // 6) 覆盖 selectedFile 不匹配、extractChapterNumber=null、以及各阶段取消竞态（草稿失败取消 / readFile 取消 / 锁前取消 / 锁内复读取消 / reviewChapter 抛错取消 / reject 卸载失败）
    mocks.wikiState.selectedFile = "E:/Book/wiki/chapters/other.md"
    mocks.extractChapterNumber.mockReturnValueOnce(null)
    mocks.readFile.mockResolvedValue("# Chapter 1\nOld sentence here.")
    mocks.reviewChapter.mockResolvedValueOnce([])
    const otherSel = setupController()
    await waitFor(() => expect(otherSel.result.current.edits).toHaveLength(2))
    await act(async () => {
      await otherSel.result.current.handleAccept()
    })
    expect(mocks.wikiState.setFileContent).not.toHaveBeenCalledWith("# Chapter One\nNew A")
    otherSel.unmount()

    // persistGeneratedRewriteDraft 在卸载后失败不触发 onError
    const draftDef = createDeferred<void>()
    mocks.writeFindingRewriteDraft.mockReturnValueOnce(draftDef.promise)
    const dCancel = setupController()
    await waitFor(() => expect(mocks.writeFindingRewriteDraft).toHaveBeenCalled())
    dCancel.unmount()
    draftDef.reject(new Error("late draft err"))
    await Promise.resolve()

    // handleAccept 在 readFile 期间卸载取消
    const accReadDef = createDeferred<string>()
    const a1 = setupController()
    await waitFor(() => expect(a1.result.current.edits).toHaveLength(2))
    mocks.readFile.mockReturnValueOnce(accReadDef.promise)
    let ap1!: Promise<void>
    act(() => { ap1 = a1.result.current.handleAccept() })
    a1.unmount()
    accReadDef.resolve("# Chapter 1\nOld sentence here.")
    await ap1

    // handleAccept 在 withProjectLock 进入前被取消（L105）
    const lockGateDef = createDeferred<void>()
    mocks.withProjectLock.mockImplementationOnce(async (_pp, fn) => {
      await lockGateDef.promise
      return fn()
    })
    const a2 = setupController()
    await waitFor(() => expect(a2.result.current.edits).toHaveLength(2))
    mocks.readFile.mockResolvedValue("# Chapter 1\nOld sentence here.")
    mocks.reviewChapter.mockResolvedValueOnce([])
    let ap2!: Promise<void>
    act(() => { ap2 = a2.result.current.handleAccept() })
    await waitFor(() => expect(mocks.withProjectLock).toHaveBeenCalled())
    a2.unmount()
    lockGateDef.resolve()
    await ap2

    // handleAccept 在锁内二次 readFile 期间取消（L110）
    const rereadDef = createDeferred<string>()
    const a3 = setupController()
    await waitFor(() => expect(a3.result.current.edits).toHaveLength(2))
    mocks.readFile
      .mockResolvedValueOnce("# Chapter 1\nOld sentence here.")
      .mockReturnValueOnce(rereadDef.promise)
    mocks.reviewChapter.mockResolvedValueOnce([])
    let ap3!: Promise<void>
    act(() => { ap3 = a3.result.current.handleAccept() })
    await waitFor(() => expect(mocks.withProjectLock).toHaveBeenCalled())
    a3.unmount()
    rereadDef.resolve("# Chapter 1\nOld sentence here.")
    await ap3

    // handleAccept 在 reviewChapter 抛错前被取消（L325）+ handleReject 卸载后失败（L339）
    const revThrowDef = createDeferred<NovelReviewResult[]>()
    const a4 = setupController()
    await waitFor(() => expect(a4.result.current.edits).toHaveLength(2))
    mocks.readFile.mockResolvedValue("# Chapter 1\nOld sentence here.")
    mocks.reviewChapter.mockReturnValueOnce(revThrowDef.promise)
    let ap4!: Promise<void>
    act(() => { ap4 = a4.result.current.handleAccept() })
    await waitFor(() => expect(mocks.reviewChapter).toHaveBeenCalled())
    const rejDef = createDeferred<void>()
    mocks.rejectFindingRewriteDraft.mockReturnValueOnce(rejDef.promise)
    let rp4!: Promise<void>
    act(() => { rp4 = a4.result.current.handleReject() })
    a4.unmount()
    revThrowDef.reject(new Error("late gate throw"))
    rejDef.reject(new Error("late reject throw"))
    await Promise.all([ap4, rp4])
  })
})

// ── 5. review-view ──────────────────────────────────────────────────────────────

describe("review-view", () => {
  it("常规模式：队列动作（save/open/delete 取消成功失败/create query+entity+concept+失败/generic）、预存条目与认知面板", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const b64Query = btoa(encodeURIComponent("# Saved Heading\nBody text"))
    mocks.reviewState.items = [
      {
        id: "q-save",
        type: "suggestion",
        title: "Save Q",
        description: "desc",
        options: [
          { label: "Save", action: `save:${b64Query}` },
          { label: "Open", action: "open:chapter1" },
          { label: "Delete", action: "delete:E:/Book/wiki/old.md" },
          { label: "CreateQuery", action: "__create_page__:query" },
          { label: "CreateEntity", action: "create:entity" },
          { label: "CreateConcept", action: "create:concept" },
          { label: "Generic", action: "noop:action" },
        ],
        createdAt: 1700000000000,
        resolved: false,
      },
      {
        id: "q-empty-title",
        type: "missing-page",
        title: "   ",
        description: "desc empty",
        options: [{ label: "CreateUntitled", action: "create:other" }],
        createdAt: 1700000000000,
        resolved: false,
      },
    ]
    mocks.reviewState.novelReviewEntries = [
      {
        id: "pre-1",
        chapterNumber: 2,
        createdAt: "2026-01-01T10:00:00Z",
        results: [{ type: "consistency", severity: "error", message: "pre-save err", evidence: "", relatedMemory: "", suggestion: "" }],
        resolved: false,
      },
    ]
    mocks.loadCognitionState.mockResolvedValue({
      lastUpdatedChapter: 2,
      characters: [{ character: "Hero", knows: ["Fact"], doesNotKnow: [] }],
      readerKnows: [],
    })
    mocks.listGenerationHistory.mockResolvedValue([
      {
        id: "hist-1",
        filePath: "E:/Book/.history/h1.json",
        title: "History 1",
        createdAt: "2026-05-01T10:00:00Z",
        kind: "review",
        results: [{ type: "consistency", severity: "error", message: "h-err" }],
      } as GenerationHistoryEntry,
    ])

    const { rerender } = render(<ReviewView />)
    await waitFor(() => expect(screen.getByText("History 1")).toBeInTheDocument())

    // 预存条目打开章节 & 标记已处理
    fireEvent.click(screen.getByTestId("novel-review-entry-open-pre-1"))
    await waitFor(() => expect(mocks.findChapterFileByNumber).toHaveBeenCalledWith("E:/Book", 2))
    fireEvent.click(screen.getByTestId("novel-review-entry-dismiss-pre-1"))
    expect(mocks.reviewState.dismissNovelReviewEntry).toHaveBeenCalledWith("pre-1")

    // 认知面板切换展开
    fireEvent.click(screen.getByText("novel.cognition.title"))

    // 历史条目展开/收起 + 删除（先取消，再测未展开时删除、展开时删除失败）
    fireEvent.click(screen.getByText("History 1"))
    fireEvent.click(screen.getByText("History 1"))
    mocks.requestConfirm.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByLabelText("novel.history.delete"))
    await waitFor(() => expect(mocks.deleteGenerationHistoryEntry).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByText("History 1"))
    mocks.requestConfirm.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByLabelText("novel.history.delete"))
    await waitFor(() => expect(mocks.requestConfirm).toHaveBeenCalledTimes(2))
    expect(mocks.deleteGenerationHistoryEntry).toHaveBeenCalledTimes(1)

    mocks.requestConfirm.mockResolvedValueOnce(true)
    mocks.deleteGenerationHistoryEntry.mockRejectedValueOnce(new Error("del hist err"))
    fireEvent.click(screen.getByLabelText("novel.history.delete"))
    await waitFor(() => expect(mocks.deleteGenerationHistoryEntry).toHaveBeenCalledTimes(2))

    // 队列操作：save / open / delete(取消、成功、失败) / create(query/entity/concept/untitled/write失败) / generic
    fireEvent.click(screen.getByText("Save"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenCalledWith("q-save", "novel.review.notifications.savedToChapterLibrary"))

    fireEvent.click(screen.getByText("Open"))
    await waitFor(() => expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki"))

    mocks.requestConfirm.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByText("Delete"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenCalledWith("q-save", "novel.review.notifications.deleteFailed"))

    mocks.requestConfirm.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByText("Delete"))
    await waitFor(() => expect(mocks.deleteFile).toHaveBeenCalledWith("E:/Book/wiki/old.md"))

    mocks.requestConfirm.mockResolvedValueOnce(true)
    mocks.deleteFile.mockRejectedValueOnce(new Error("del fail"))
    fireEvent.click(screen.getByText("Delete"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "novel.review.notifications.deleteFailed"))

    fireEvent.click(screen.getByText("CreateQuery"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledWith(expect.stringContaining("/wiki/queries/"), expect.any(String)))
    fireEvent.click(screen.getByText("CreateEntity"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledWith(expect.stringContaining("/wiki/entities/"), expect.any(String)))
    fireEvent.click(screen.getByText("CreateConcept"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledWith(expect.stringContaining("/wiki/concepts/"), expect.any(String)))
    fireEvent.click(screen.getByText("CreateUntitled"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenCalledWith("q-empty-title", "novel.review.notifications.created"))

    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("write page err"))
    fireEvent.click(screen.getByText("CreateQuery"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "novel.review.notifications.createFailed"))

    fireEvent.click(screen.getByText("Generic"))
    expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "novel.review.fallbacks.genericActionLabel")

    // 非 novelMode 下的 delete / create / generic 通知键分支
    mocks.wikiState.novelMode = false
    rerender(<ReviewView />)
    mocks.requestConfirm.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByText("Delete"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "review.notifications.deleteFailed"))

    mocks.requestConfirm.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByText("Delete"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "review.notifications.deleted"))

    mocks.requestConfirm.mockResolvedValueOnce(true)
    mocks.deleteFile.mockRejectedValueOnce(new Error("del fail 2"))
    fireEvent.click(screen.getByText("Delete"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "review.notifications.deleteFailed"))

    fireEvent.click(screen.getByText("CreateQuery"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "review.notifications.createdPage"))

    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("write fail 2"))
    fireEvent.click(screen.getByText("CreateQuery"))
    await waitFor(() => expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "review.notifications.createFailed"))

    fireEvent.click(screen.getByText("Generic"))
    expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "review.fallbacks.genericActionLabel")

    // 无项目时点击 save/open/delete/create 均回落 genericActionLabel（覆盖 project ? ... : ""）
    mocks.wikiState.project = null
    rerender(<ReviewView />)
    fireEvent.click(screen.getByText("Save"))
    expect(mocks.reviewState.resolveItem).toHaveBeenLastCalledWith("q-save", "review.fallbacks.genericActionLabel")

    errSpy.mockRestore()
  })

  it("审校结果流：打开/高亮、忽略、异议驳回（成功/失败/无项目）、对比弹窗、改写预览关闭、维度/角色过滤与历史加载失败", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.listGenerationHistory.mockRejectedValueOnce(new Error("history load fail"))
    mocks.wikiState.reviewRun = {
      runId: "run-9",
      projectPath: "E:/Book",
      filePath: "E:/Book/wiki/chapters/ch01.md",
      running: false,
      results: [
        {
          type: "character_consistency",
          severity: "error",
          message: "Character contradiction",
          evidence: "Old sentence here.",
          suggestion: "Fix char",
          continuityMeta: { ref: "c-ref-1", chapter: 1, subtype: "dead_alive" },
        } as NovelReviewResult,
        {
          type: "pacing",
          severity: "warning",
          message: "Pacing slow",
          evidence: "Slow part",
          continuityMeta: { ref: "c-warn-1", chapter: 2, subtype: "timeline_gap" },
        } as NovelReviewResult,
        {
          type: "note",
          severity: undefined as unknown as "info",
          message: "Info note",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
      dimensionResults: {
        consistency: {
          score: 8.5,
          status: "pass",
          issues: [
            {
              dimensionKey: "consistency",
              type: "character_consistency",
              severity: "error",
              message: "Dim contradiction",
              evidence: "Old sentence here.",
              continuityMeta: { ref: "c-dim-1", chapter: 1, subtype: "dead_alive" },
            },
          ],
        } as unknown as DimensionReviewResult,
      },
    }

    const { rerender } = render(<ReviewView />)
    await waitFor(() => expect(screen.getByText("Character contradiction")).toBeInTheDocument())

    // 严重度过滤（error / info 默认归类 / all）
    fireEvent.click(screen.getByTestId("review-severity-error"))
    expect(screen.queryByText("Pacing slow")).toBeNull()
    fireEvent.click(screen.getByTestId("review-severity-info"))
    expect(screen.getByText("Info note")).toBeInTheDocument()
    expect(screen.queryByText("Character contradiction")).toBeNull()
    fireEvent.click(screen.getByTestId("review-severity-all"))

    // 打开审校项（无高亮 & 有高亮命中锚点 & 无锚点 & readFile 报错）
    fireEvent.click(screen.getByText("Character contradiction"))
    await waitFor(() => expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki"))

    mocks.findReviewRewriteAnchors.mockReturnValueOnce([{ selection: { text: "Old sentence here." } }])
    fireEvent.click(screen.getAllByText("dashboard.actions.edit")[0]!)
    await waitFor(() =>
      expect(mocks.wikiState.setPendingEditorHighlight).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Old sentence here." }),
      ),
    )

    mocks.findReviewRewriteAnchors.mockReturnValueOnce([])
    fireEvent.click(screen.getAllByText("dashboard.actions.edit")[0]!)
    mocks.readFile.mockRejectedValueOnce(new Error("open item err"))
    fireEvent.click(screen.getAllByText("dashboard.actions.edit")[0]!)
    await waitFor(() => expect(errSpy).toHaveBeenCalled())

    // 异议驳回：warning 严重度 + error 严重度成功 + 失败 + 关闭告警
    const dismissBtns = screen.getAllByText("review.results.dismiss.dismissButton")
    fireEvent.click(dismissBtns[1]!) // warning severity branch
    fireEvent.click(screen.getByText("review.results.dismiss.confirmButton"))
    await waitFor(() => expect(mocks.dismissFinding).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getAllByText("review.results.dismiss.dismissButton")[0]!) // error -> critical branch
    fireEvent.click(screen.getByText("review.results.dismiss.confirmButton"))
    await waitFor(() => expect(mocks.dismissFinding).toHaveBeenCalledTimes(2))
    expect(screen.getByRole("alert")).toHaveTextContent("c-ref-1")
    fireEvent.click(screen.getByText("common.dismiss"))
    expect(screen.queryByRole("alert")).toBeNull()

    mocks.dismissFinding.mockRejectedValueOnce(new Error("dismiss boom"))
    fireEvent.click(screen.getAllByText("review.results.dismiss.dismissButton")[0]!)
    fireEvent.click(screen.getByText("review.results.dismiss.confirmButton"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("dismiss boom"))

    // 触发 showAiRewriteAlert（无可用 LLM 时点击 aiRewrite）
    mocks.hasUsableLlm.mockReturnValueOnce(false)
    fireEvent.click(screen.getAllByText("dashboard.actions.aiRewrite")[0]!)
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("review.rewrite.alertNoModel"))

    // 对比弹窗：selectedFile 匹配传 fileContent，不匹配传空串，点击 close/accept/reject 关闭
    fireEvent.click(screen.getAllByText("review.compareRewrite")[0]!)
    expect(screen.getByTestId("mock-finding-compare")).toHaveAttribute(
      "data-chapter-content",
      "# Chapter 1\nOld sentence here.",
    )
    fireEvent.click(screen.getByTestId("mock-fc-close"))
    expect(screen.queryByTestId("mock-finding-compare")).toBeNull()

    mocks.wikiState.selectedFile = "E:/Book/wiki/chapters/other.md"
    rerender(<ReviewView />)
    fireEvent.click(screen.getAllByText("review.compareRewrite")[0]!)
    expect(screen.getByTestId("mock-finding-compare")).toHaveAttribute("data-chapter-content", "")
    fireEvent.click(screen.getByTestId("mock-fc-accept"))
    expect(screen.queryByTestId("mock-finding-compare")).toBeNull()

    // 打开 AI 改写预览弹窗并通过 cancel 关闭
    mocks.generateReviewRewriteEdits.mockResolvedValueOnce([makeEdit()])
    fireEvent.click(screen.getAllByText("dashboard.actions.aiRewrite")[0]!)
    await waitFor(() => expect(screen.getByTestId("mock-dialog")).toBeInTheDocument())
    fireEvent.click(screen.getByText("common.cancel"))
    expect(screen.queryByTestId("mock-dialog")).toBeNull()

    // 忽略项（首次保存，再次忽略不重复）
    fireEvent.click(screen.getAllByText("dashboard.actions.ignore")[0]!)
    await waitFor(() => expect(mocks.saveDashboardIssueState).toHaveBeenCalledTimes(1))

    // 触发导出证据链 + 触发单章/六维重审 + 按钮四态文案
    fireEvent.click(screen.getByTestId("export-evidence-chain"))
    expect(mocks.exportEvidenceChainForReview).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText("novel.review.startReview"))
    await waitFor(() => expect(mocks.startNovelReviewRun).toHaveBeenCalledTimes(1))

    // characterOnly、dimensionKey、严重度过滤空态、resultScoreDimensionKeys、无项目时 persistIssueState 与 dismiss 报错
    rerender(<ReviewView characterOnly />)
    expect(screen.queryByText("Pacing slow")).toBeNull()

    // isReviewing=true 无 dimensionKey（覆盖 novel.review.reviewing 文案）
    mocks.wikiState.reviewRun = { ...mocks.wikiState.reviewRun!, running: true }
    rerender(<ReviewView />)
    expect(screen.getByText("novel.review.reviewing")).toBeInTheDocument()

    mocks.wikiState.reviewRun = { ...mocks.wikiState.reviewRun!, running: true, dimensionProgress: "2/6" }
    rerender(<ReviewView dimensionKey="consistency" />)
    expect(screen.getByText("2/6")).toBeInTheDocument()

    mocks.wikiState.reviewRun = { ...mocks.wikiState.reviewRun!, running: true, dimensionProgress: undefined }
    rerender(<ReviewView dimensionKey="consistency" />)
    expect(screen.getByText("review.reviewingDimension")).toBeInTheDocument()

    mocks.wikiState.reviewRun = { ...mocks.wikiState.reviewRun!, running: false }
    rerender(<ReviewView dimensionKey="consistency" />)
    expect(screen.getByText("review.rereviewDimension")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("review-severity-info"))
    expect(screen.getByTestId("review-severity-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("review-severity-all"))

    rerender(<ReviewView resultScoreDimensionKeys={["consistency"]} />)
    mocks.wikiState.project = null
    mocks.wikiState.reviewRun = { ...mocks.wikiState.reviewRun!, runId: undefined as unknown as string }
    rerender(<ReviewView resultScoreDimensionKeys={["consistency"]} />)

    // 无项目时打开对比弹窗、忽略项（覆盖 persistDashboardIssueState 无 projectPath）及驳回（"no project"）
    rerender(<ReviewView />)
    fireEvent.click(screen.getAllByText("review.compareRewrite")[0]!)
    fireEvent.click(screen.getByTestId("mock-fc-reject"))
    fireEvent.click(screen.getAllByText("dashboard.actions.ignore")[0]!)
    fireEvent.click(screen.getAllByText("review.results.dismiss.dismissButton")[0]!)
    fireEvent.click(screen.getByText("review.results.dismiss.confirmButton"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("no project"))

    // 历史加载竞态：切换项目丢弃旧项目 resolve & reject
    const histDef1 = createDeferred<GenerationHistoryEntry[]>()
    mocks.listGenerationHistory.mockReturnValueOnce(histDef1.promise)
    mocks.wikiState.project = { id: "p-race-1", name: "R1", path: "E:/Race1" }
    rerender(<ReviewView />)
    const histDef2 = createDeferred<GenerationHistoryEntry[]>()
    mocks.listGenerationHistory.mockReturnValueOnce(histDef2.promise)
    mocks.wikiState.project = { id: "p-race-2", name: "R2", path: "E:/Race2" }
    rerender(<ReviewView />)
    mocks.wikiState.project = { id: "p-race-3", name: "R3", path: "E:/Race3" }
    rerender(<ReviewView />)
    histDef1.resolve([])
    histDef2.reject(new Error("stale hist err"))
    await Promise.resolve()

    // 空状态点击继续写作
    mocks.wikiState.reviewRun = null
    rerender(<ReviewView />)
    fireEvent.click(screen.getByTestId("review-empty-continue"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    errSpy.mockRestore()
  })
})
