// @vitest-environment jsdom
import React, { act } from "react"
import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import zhLocale from "@/i18n/zh.json"
import type {
  CampaignChapterResult,
  CampaignReport,
  CampaignRunOptions,
  ChapterDraft,
  MainControlStep,
  PipelineMotionProjection,
  SettingProjection,
} from "@/lib/novel/control-plane"
import type { CleanupIssue, Foreshadowing, ForeshadowingStore } from "@/lib/novel/memory"
import type { WorldBlueprint, WorldLayer } from "@/lib/novel/canon"
import type { ManuscriptExportHistoryEntry } from "@/lib/export/pdf-export-gate"
import type {
  ChapterWindowPreset,
  ForeshadowingChainRow,
  ForeshadowingDebtLevel,
  ForeshadowingMilestone,
} from "./foreshadowing-visual-model"

configure({ asyncUtilTimeout: 10000 })
vi.setConfig({ testTimeout: 30_000 })
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

// ── Shared Hoisted Mocks ────────────────────────────────────────────

interface WikiStoreMockState {
  project: { id: string; name: string; path: string } | null
  dataVersion: number
  llmConfig: { provider: string; model: string }
  novelConfig: { chapterTargetChars: number }
  worldLibraryTarget: { sectionId?: string; layerKey?: string } | null
  setWorldLibraryTarget: (next: { sectionId?: string; layerKey?: string } | null) => void
  navigateWithReturn?: (view: string, opts?: { soulTab?: string }) => void
  setFileTree: (tree: unknown) => void
  bumpDataVersion: () => void
}

function lookupZhLocale(key: string): string | undefined {
  let cur: unknown = zhLocale
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" ? cur : undefined
}

function keepRawInteractionKey(key: string): boolean {
  return (
    key === "mainControl.stepsEmpty" ||
    key.startsWith("antigravityAcp.") ||
    key.startsWith("novel.worldLibrary.") ||
    key.includes(".milestone")
  )
}

const mocks = vi.hoisted(() => {
  const wikiState: WikiStoreMockState = {
    project: { id: "p1", name: "Novel", path: "/proj/demo" },
    dataVersion: 1,
    llmConfig: { provider: "mock", model: "gpt-4o" },
    novelConfig: { chapterTargetChars: 2500 },
    worldLibraryTarget: null,
    setWorldLibraryTarget: vi.fn((next: { sectionId?: string; layerKey?: string } | null) => {
      wikiState.worldLibraryTarget = next
    }),
    navigateWithReturn: vi.fn(),
    setFileTree: vi.fn(),
    bumpDataVersion: vi.fn(() => {
      wikiState.dataVersion += 1
    }),
  }

  return {
    wikiState,
    reducedMotion: false,
    t: ((key: string, opts?: Record<string, unknown> | string) => {
      if (keepRawInteractionKey(key)) {
        if (opts && typeof opts === "object" && typeof opts.defaultValue === "string") {
          return opts.defaultValue.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
            opts[k] !== undefined ? String(opts[k]) : `{{${k}}}`,
          )
        }
        return opts && typeof opts === "object" ? `${key}:${JSON.stringify(opts)}` : key
      }
      const raw =
        lookupZhLocale(key) ??
        (typeof opts === "string"
          ? opts
          : typeof opts?.defaultValue === "string"
            ? opts.defaultValue
            : key)
      if (opts && typeof opts === "object") {
        return raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
          opts[k] !== undefined ? String(opts[k]) : `{{${k}}}`,
        )
      }
      return raw
    }) as unknown as TFunction,
    toastSuccess: vi.fn(),
    toastInfo: vi.fn(),
    toastError: vi.fn(),
    // fs commands
    readFile: vi.fn(),
    listDirectory: vi.fn(),
    fileExists: vi.fn(),
    openFileLocation: vi.fn(),
    openProjectFolder: vi.fn(),
    pickDirectory: vi.fn(),
    // campaign / novel barrel overrides
    getNextChapterNumber: vi.fn(),
    runAutonomousDraftCampaign: vi.fn(),
    batchAcceptCampaignDrafts: vi.fn(),
    invalidateChapterCache: vi.fn(),
    listChapterDrafts: vi.fn(),
    acceptChapterDraft: vi.fn(),
    resolveChapterDraftAdoptionTarget: vi.fn(),
    inspectExportableChaptersOverride: null as ((projectPath: string) => Promise<unknown>) | null,
    // canon / skills overrides
    loadWorldBlueprint: vi.fn(),
    saveWorldBlueprint: vi.fn(),
    loadAssetLibrarySnapshot: vi.fn(),
    loadAssetLibraryArtifact: vi.fn(),
    // foreshadowing helpers override
    addForeshadowingOverride: null as ((...args: unknown[]) => unknown) | null,
    // captured child callbacks for WorldLibraryView
    worldCaptured: {
      constitution: null as Record<string, unknown> | null,
      crossRefs: null as Record<string, unknown> | null,
      rightRail: null as Record<string, unknown> | null,
      errorPanel: null as Record<string, unknown> | null,
      emptyCard: null as Record<string, unknown> | null,
      summaryEditor: null as Record<string, unknown> | null,
      topology: null as Record<string, unknown> | null,
      relationCanvas: null as Record<string, unknown> | null,
    },
    plotTreeCanvasProps: null as Record<string, unknown> | null,
  }
})

// ── Module Mocks ────────────────────────────────────────────────────

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}))

vi.mock("@/hooks/use-prefers-reduced-motion", () => ({
  usePrefersReducedMotion: () => mocks.reducedMotion,
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: WikiStoreMockState) => unknown) => selector(mocks.wikiState),
      { getState: () => mocks.wikiState },
    ),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: {
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
    error: mocks.toastError,
  },
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    listDirectory: mocks.listDirectory,
    fileExists: mocks.fileExists,
    openFileLocation: mocks.openFileLocation,
    openProjectFolder: mocks.openProjectFolder,
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    pickDirectory: mocks.pickDirectory,
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    getNextChapterNumber: (...args: unknown[]) => mocks.getNextChapterNumber(...args),
    invalidateChapterCache: (...args: unknown[]) => mocks.invalidateChapterCache(...args),
    listChapterDrafts: (...args: unknown[]) => mocks.listChapterDrafts(...args),
    acceptChapterDraft: (...args: unknown[]) => mocks.acceptChapterDraft(...args),
    acceptChapterDraftWithLifecycle: (...args: unknown[]) => mocks.acceptChapterDraft(...args),
    resolveChapterDraftAdoptionTarget: (...args: unknown[]) => mocks.resolveChapterDraftAdoptionTarget(...args),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    runAutonomousDraftCampaign: (...args: unknown[]) => mocks.runAutonomousDraftCampaign(...args),
    batchAcceptCampaignDrafts: (...args: unknown[]) => mocks.batchAcceptCampaignDrafts(...args),
  }
})
vi.mock("@/lib/novel/export-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/export-kit")>()
  return {
    ...actual,
    inspectExportableChapters: (...args: Parameters<typeof actual.inspectExportableChapters>) =>
      mocks.inspectExportableChaptersOverride
        ? (mocks.inspectExportableChaptersOverride(args[0]) as ReturnType<typeof actual.inspectExportableChapters>)
        : actual.inspectExportableChapters(...args),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadWorldBlueprint: (...args: unknown[]) => mocks.loadWorldBlueprint(...args),
    saveWorldBlueprint: (...args: unknown[]) => mocks.saveWorldBlueprint(...args),
    loadBookRulesReadOnly: vi.fn(async () => ({ loaded: false, rules: actual.EMPTY_BOOK_RULES })),
    saveBookRules: vi.fn(async () => undefined),
  }
})

vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    loadAssetLibrarySnapshot: (...args: unknown[]) => mocks.loadAssetLibrarySnapshot(...args),
    loadAssetLibraryArtifact: (...args: unknown[]) => mocks.loadAssetLibraryArtifact(...args),
  }
})

vi.mock("./foreshadowing-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./foreshadowing-helpers")>()
  return {
    ...actual,
    addForeshadowingToItems: (...args: Parameters<typeof actual.addForeshadowingToItems>) =>
      mocks.addForeshadowingOverride
        ? (mocks.addForeshadowingOverride(...args) as ReturnType<typeof actual.addForeshadowingToItems>)
        : actual.addForeshadowingToItems(...args),
  }
})

vi.mock("./foreshadowing-plot-tree-canvas", () => ({
  default: (props: Record<string, unknown>) => {
    mocks.plotTreeCanvasProps = props
    return React.createElement("div", { "data-testid": "mock-plot-tree-canvas" })
  },
}))

vi.mock("./safe-markdown-prose", () => ({
  SafeMarkdownProse: ({ content }: { content: string }) =>
    React.createElement("div", { "data-testid": "mock-markdown" }, content),
}))

vi.mock("./antigravity-acp-quick-actions", () => ({
  AntigravityAcpQuickActions: ({
    onSelectPrompt,
    disabled,
  }: {
    onSelectPrompt: (p: string) => void
    disabled: boolean
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        "data-testid": "mock-acp-quick-action",
        disabled,
        onClick: () => onSelectPrompt("快速续写"),
      },
      "quick",
    ),
}))

vi.mock("@/components/export/PdfExportDialog", () => ({
  PdfExportDialog: ({ title, paragraphs }: { title: string; paragraphs: string[] }) =>
    React.createElement(
      "div",
      { "data-testid": "mock-pdf-export-dialog" },
      `${title}|${paragraphs.length}`,
    ),
}))

vi.mock("./world-topology-canvas", () => ({
  WorldTopologySection: (props: Record<string, unknown>) => {
    mocks.worldCaptured.topology = props
    return React.createElement("div", { "data-testid": "mock-world-topology" })
  },
}))

vi.mock("./character-relation-canvas", () => ({
  CharacterRelationSection: (props: Record<string, unknown>) => {
    mocks.worldCaptured.relationCanvas = props
    return React.createElement("div", { "data-testid": "mock-char-relation" })
  },
}))

vi.mock("./world-constitution-panel", () => ({
  WorldConstitutionPanel: (props: Record<string, unknown>) => {
    mocks.worldCaptured.constitution = props
    return React.createElement("div", { "data-testid": "mock-world-constitution" })
  },
}))

vi.mock("./world-geography-planes-panel", () => ({
  WorldGeographyPlanesPanel: () => React.createElement("div", { "data-testid": "mock-world-geo" }),
}))

vi.mock("./world-power-ladder-panel", () => ({
  WorldPowerLadderPanel: () => React.createElement("div", { "data-testid": "mock-world-power" }),
}))

vi.mock("./world-history-timeline", () => ({
  WorldHistoryTimeline: () => React.createElement("div", { "data-testid": "mock-world-history" }),
}))

vi.mock("./world-library-widgets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./world-library-widgets")>()
  return {
    ...actual,
    WorldCrossRefsSection: (props: Record<string, unknown>) => {
      mocks.worldCaptured.crossRefs = props
      return React.createElement("div", { "data-testid": "mock-world-crossrefs" })
    },
    WorldLayersEditorTable: () => React.createElement("div", { "data-testid": "mock-world-layers-table" }),
    WorldLibraryEmptySeedCard: (props: Record<string, unknown>) => {
      mocks.worldCaptured.emptyCard = props
      return React.createElement("div", { "data-testid": "mock-world-empty-card" })
    },
    WorldLibraryErrorPanel: (props: Record<string, unknown>) => {
      mocks.worldCaptured.errorPanel = props
      return React.createElement("div", { "data-testid": "mock-world-error-panel" })
    },
    WorldTypeSummaryEditor: (props: Record<string, unknown>) => {
      mocks.worldCaptured.summaryEditor = props
      return React.createElement("div", { "data-testid": "mock-world-type-editor" })
    },
  }
})

vi.mock("./world-library-editorial", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./world-library-editorial")>()
  return {
    ...actual,
    WorldLibraryRightRail: (props: Record<string, unknown>) => {
      mocks.worldCaptured.rightRail = props
      return React.createElement("div", { "data-testid": "mock-world-right-rail" })
    },
    WorldLibraryFindingsSection: () => React.createElement("div", { "data-testid": "mock-world-findings" }),
    WorldLibrarySettingCenterSection: () => React.createElement("div", { "data-testid": "mock-world-setting-center" }),
  }
})

// ── Target Imports ──────────────────────────────────────────────────

import { MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES } from "@/lib/novel/control-plane"
import { MainControlStepsBlock, StepIcon } from "./main-control-steps-block"
import { PipelineMotionSvg } from "./pipeline-motion-svg"
import {
  StudioFilterBar,
  StudioHeader,
  StudioInspectorDrawer,
  StudioKpiBar,
  StudioListPanel,
} from "./foreshadowing-studio-parts"
import { ForeshadowingPlotTree } from "./foreshadowing-plot-tree"
import { ForeshadowingTimelineChain } from "./foreshadowing-timeline-chain"
import {
  createForeshadowingCleanupActions,
  createForeshadowingCrudActions,
  useForeshadowingStoreSync,
  type ForeshadowingFormMode,
} from "./use-foreshadowing-panel-state"
import {
  AcpDisconnectedOnboardingCard,
  AcpDraftHandoffStrip,
  AcpPermissionApprovalList,
  AcpPromptComposer,
  AcpSessionHeaderBanners,
  AcpStderrDiagnosticsDrawer,
  AcpTranscriptMessageItem,
} from "./antigravity-acp-transcript-sections"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { CampaignDashboardDialog } from "./campaign-dashboard-dialog"
import {
  ExportCenterView,
  loadExportCenterSnapshot,
  manuscriptExportPath,
  type ManuscriptExportHistoryStore,
} from "./export-center-view"
import {
  WorldLibraryView,
  loadRelationshipLibrarySnapshot,
  loadWorldBlueprintSnapshot,
  type WorldBlueprintSnapshot,
} from "./world-library-view"
import { CORRUPT_BLUEPRINT_ERROR } from "./world-library-helpers"

// ── Shared Reset & Builders ─────────────────────────────────────────

function resetAllMocks(): void {
  mocks.reducedMotion = false
  mocks.toastSuccess.mockReset()
  mocks.toastInfo.mockReset()
  mocks.toastError.mockReset()
  mocks.readFile.mockReset()
  mocks.listDirectory.mockReset()
  mocks.fileExists.mockReset()
  mocks.openFileLocation.mockReset()
  mocks.openProjectFolder.mockReset()
  mocks.pickDirectory.mockReset()
  mocks.getNextChapterNumber.mockReset()
  mocks.runAutonomousDraftCampaign.mockReset()
  mocks.batchAcceptCampaignDrafts.mockReset()
  mocks.invalidateChapterCache.mockReset()
  mocks.listChapterDrafts.mockReset()
  mocks.acceptChapterDraft.mockReset()
  mocks.resolveChapterDraftAdoptionTarget.mockReset()
  mocks.inspectExportableChaptersOverride = null
  mocks.loadWorldBlueprint.mockReset()
  mocks.saveWorldBlueprint.mockReset()
  mocks.loadAssetLibrarySnapshot.mockReset()
  mocks.loadAssetLibraryArtifact.mockReset()
  mocks.addForeshadowingOverride = null
  mocks.plotTreeCanvasProps = null
  mocks.worldCaptured.constitution = null
  mocks.worldCaptured.crossRefs = null
  mocks.worldCaptured.rightRail = null
  mocks.worldCaptured.errorPanel = null
  mocks.worldCaptured.emptyCard = null
  mocks.worldCaptured.summaryEditor = null
  mocks.worldCaptured.topology = null
  mocks.worldCaptured.relationCanvas = null

  mocks.wikiState.project = { id: "p1", name: "Novel", path: "/proj/demo" }
  mocks.wikiState.dataVersion = 1
  mocks.wikiState.worldLibraryTarget = null
  ;(mocks.wikiState.setWorldLibraryTarget as ReturnType<typeof vi.fn>).mockClear()
  mocks.wikiState.navigateWithReturn = vi.fn()
  ;(mocks.wikiState.setFileTree as ReturnType<typeof vi.fn>).mockClear()
  ;(mocks.wikiState.bumpDataVersion as ReturnType<typeof vi.fn>).mockClear()
}

function makeForeshadowing(overrides: Partial<Foreshadowing> = {}): Foreshadowing {
  return {
    id: "fs-1",
    name: "断剑之谜",
    description: "古剑在第一章埋下",
    status: "planted",
    plantedChapter: 1,
    advancedChapters: [3],
    relatedCharacters: ["林烬"],
    relatedEvents: ["剑阁试炼"],
    notes: "须在第10章回收",
    ...overrides,
  }
}

function makeChainRow(overrides: {
  id?: string
  name?: string
  status?: Foreshadowing["status"]
  debtLevel?: ForeshadowingDebtLevel
  startChapter?: number
  lastActiveChapter?: number
  endChapter?: number
  staleChapters?: number
  description?: string
  notes?: string
  inferredCharacters?: string[]
  inferredThemes?: string[]
  milestones?: ForeshadowingMilestone[]
} = {}): ForeshadowingChainRow {
  const startChapter = overrides.startChapter ?? 1
  const endChapter = overrides.endChapter ?? 12
  const item = makeForeshadowing({
    id: overrides.id ?? "r1",
    name: overrides.name ?? "断剑",
    status: overrides.status ?? "planted",
    plantedChapter: startChapter,
    description: overrides.description ?? "描述文案",
    notes: overrides.notes ?? "备注信息",
    relatedCharacters: overrides.inferredCharacters ?? ["林烬"],
  })
  return {
    item,
    debtLevel: overrides.debtLevel ?? "critical",
    startChapter,
    lastActiveChapter: overrides.lastActiveChapter ?? 4,
    endChapter,
    span: Math.max(1, endChapter - startChapter + 1),
    staleChapters: overrides.staleChapters ?? 8,
    inferredCharacters: overrides.inferredCharacters ?? ["林烬"],
    inferredThemes: overrides.inferredThemes ?? ["主线"],
    milestones: overrides.milestones ?? [
      { kind: "planted", chapter: startChapter },
      { kind: "advanced", chapter: 4 },
      { kind: "overdue", chapter: endChapter, staleSpan: 8 },
    ],
  }
}

// ════════════════════════════════════════════════════════════════════
// 4. main-control-steps-block.tsx
// ════════════════════════════════════════════════════════════════════

describe("MainControlStepsBlock — full branch & param-summary coverage", () => {
  beforeEach(() => resetAllMocks())
  afterEach(() => cleanup())

  it("renders empty state, all 5 step statuses, param serialization edge cases, lifecycle workspace paths, and approval actions", () => {
    const { rerender } = render(<MainControlStepsBlock steps={[]} />)
    expect(screen.getByText("mainControl.stepsEmpty")).toBeTruthy()

    const nonCreateLifecycle = MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES.find((n) => n !== "project_create") ?? "project_open"
    const sharedEmptyParams: Record<string, unknown> = {}
    const deepParams: Record<string, unknown> = {
      skipUndef: undefined,
      skipFn: () => {},
      skipSym: Symbol("x"),
      nil: null,
      num: 42,
      flag: true,
      big: BigInt(9),
      arr: [1, "a", { deep1: { deep2: { deep3: { deep4: "cut" } } } }],
      longText: "x".repeat(200),
      extraKeyAfterExhaustion: "never-printed",
    }

    const steps: MainControlStep[] = [
      {
        callId: "c-run",
        name: "draft_chapter",
        status: "running",
        params: sharedEmptyParams,
        at: 1,
      },
      {
        callId: "c-done",
        name: "review_chapter",
        status: "done",
        params: deepParams,
        result: "通过",
        at: 2,
      },
      {
        callId: "c-err",
        name: "export_book",
        status: "error",
        params: { nested: { a: { b: { c: { d: 1 } } } }, arr2: [1, 2, 3, 4, 5] },
        error: "写入失败",
        at: 3,
      },
      {
        callId: "c-cancel",
        name: "cancel_job",
        status: "cancelled",
        params: { k: "v" },
        at: 4,
      },
      {
        callId: "c-app-1",
        name: "project_create",
        status: "approval_required",
        params: { parentDir: "C:\\books\\", name: "my-novel" },
        preview: "将新建项目",
        at: 5,
      },
      {
        callId: "c-app-2",
        name: "project_create",
        status: "approval_required",
        params: { parentDir: "D:\\only-parent\\" },
        result: "fallback result preview",
        at: 6,
      },
      {
        callId: "c-app-3",
        name: "project_create",
        status: "approval_required",
        params: { name: "only-name" },
        at: 7,
      },
      {
        callId: "c-app-4",
        name: "project_create",
        status: "approval_required",
        params: {},
        at: 8,
      },
      {
        callId: "c-app-5",
        name: nonCreateLifecycle,
        status: "approval_required",
        params: { path: "E:\\ws\\book" },
        at: 9,
      },
      {
        callId: "c-app-6",
        name: nonCreateLifecycle,
        status: "approval_required",
        params: { path: "   " },
        at: 10,
      },
    ]

    const onApprove = vi.fn()
    const onReject = vi.fn()
    rerender(
      <MainControlStepsBlock
        steps={steps}
        busyApprovalCallId="c-app-2"
        onApproveStep={onApprove}
        onRejectStep={onReject}
      />,
    )

    // Rerender with same params object to hit WeakMap cache
    rerender(
      <MainControlStepsBlock
        steps={steps}
        busyApprovalCallId="c-app-2"
        onApproveStep={onApprove}
        onRejectStep={onReject}
      />,
    )

    expect(screen.getByTestId("main-control-step-target-workspace-c-app-1").textContent).toContain("C:/books/my-novel")
    expect(screen.getByTestId("main-control-step-target-workspace-c-app-2").textContent).toContain("D:/only-parent")
    expect(screen.getByTestId("main-control-step-target-workspace-c-app-3").textContent).toContain("only-name")
    expect(screen.queryByTestId("main-control-step-target-workspace-c-app-4")).toBeNull()
    expect(screen.getByTestId("main-control-step-target-workspace-c-app-5").textContent).toContain("E:/ws/book")
    expect(screen.queryByTestId("main-control-step-target-workspace-c-app-6")).toBeNull()

    expect((screen.getByTestId("main-control-step-approve-c-app-2") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId("main-control-step-approve-c-app-1"))
    fireEvent.click(screen.getByTestId("main-control-step-reject-c-app-1"))
    expect(onApprove).toHaveBeenCalledWith("c-app-1")
    expect(onReject).toHaveBeenCalledWith("c-app-1")

    // StepIcon standalone render check
    render(<StepIcon status="done" />)
  })
})

// ════════════════════════════════════════════════════════════════════
// 5. pipeline-motion-svg.tsx
// ════════════════════════════════════════════════════════════════════

describe("PipelineMotionSvg — full topology, state, keyboard & reducedMotion coverage", () => {
  beforeEach(() => resetAllMocks())
  afterEach(() => cleanup())

  it("renders all node kinds, states, hotEdge, rework badges, external deps, annotations, keyboard and reducedMotion", () => {
    const projection: PipelineMotionProjection = {
      checked: true,
      nodes: [
        { id: "goal", label: "目标", kind: "stage", state: "visited", lastTs: null },
        { id: "review", label: "审稿", kind: "stage", state: "current", lastTs: null },
        { id: "self-gate", label: "自检门", kind: "decision", state: "current", lastTs: null },
        { id: "review-gate", label: "复审门", kind: "decision", state: "visited", lastTs: null },
        { id: "deliver", label: "交付", kind: "terminal", state: "idle", lastTs: null },
        { id: "reflow", label: "回流", kind: "stage", state: "visited", lastTs: null },
        { id: "unknown-extra", label: "兜底坐标", kind: "stage", state: "idle", lastTs: null },
      ],
      externals: [
        { id: "knowledge-base", label: "知识库", kind: "stage", state: "visited", lastTs: null },
        { id: "model-router", label: "模型路由", kind: "stage", state: "idle", lastTs: null },
        // right-side external node to exercise x >= target.x path geometry
        { id: "revise", label: "右外依", kind: "stage", state: "current", lastTs: null },
      ],
      hotEdge: { from: "goal", to: "evidence" },
      reworkCounts: {
        "review-gate->revise": 2,
        "revise->draft": 1,
        "self-gate->revise": 0,
      },
      counts: {
        events: 10,
        evidence: 2,
        generated: 3,
        gates: 2,
        passed: 1,
        reworks: 3,
        accepts: 1,
        errors: 0,
        chapters: 3,
      },
      log: [],
    }

    const onSelect = vi.fn()
    mocks.reducedMotion = false
    const { rerender } = render(
      <PipelineMotionSvg
        resolved={projection}
        selectedNodeId="self-gate"
        focusedStage="knowledge-base"
        onSelectNode={onSelect}
      />,
    )

    expect(screen.getByTestId("motion-diagram")).toBeTruthy()
    expect(screen.getByTestId("motion-edge-0").getAttribute("data-hot")).toBe("true")
    expect(screen.getByTestId("motion-rework-review-gate-revise").getAttribute("data-active")).toBe("true")

    // Click & keyboard (Enter, Space, ignored key) on interactive & external nodes
    const selfGate = screen.getByTestId("motion-node-self-gate")
    fireEvent.click(selfGate)
    fireEvent.keyDown(selfGate, { key: "Enter" })
    fireEvent.keyDown(selfGate, { key: " " })
    fireEvent.keyDown(selfGate, { key: "Escape" })

    const kbNode = screen.getByTestId("motion-node-knowledge-base")
    fireEvent.click(kbNode)
    fireEvent.keyDown(kbNode, { key: "Enter" })
    expect(onSelect).toHaveBeenCalledTimes(5)

    // Rerender with reducedMotion=true, idle annotations, and regular node highlighted
    mocks.reducedMotion = true
    const idleProjection: PipelineMotionProjection = {
      ...projection,
      nodes: projection.nodes.map((n) => ({ ...n, state: "idle" })),
      hotEdge: null,
      reworkCounts: { "review-gate->revise": 1 },
    }
    rerender(
      <PipelineMotionSvg
        resolved={idleProjection}
        selectedNodeId="goal"
        focusedStage={null}
        onSelectNode={onSelect}
      />,
    )
    expect(screen.getByTestId("motion-edge-0").getAttribute("data-hot")).toBe("false")
  })
})

// ════════════════════════════════════════════════════════════════════
// 6. foreshadowing-studio-parts.tsx
// ════════════════════════════════════════════════════════════════════

describe("foreshadowing-studio-parts — KPI, tabs keyboard, filter, list, header & inspector coverage", () => {
  beforeEach(() => resetAllMocks())
  afterEach(() => cleanup())

  it("renders StudioKpiBar tones (>=80, 50-79, <50), StudioHeader, StudioFilterBar, StudioListPanel & StudioInspectorDrawer", () => {
    const onCleanup = vi.fn()
    const onAdd = vi.fn()
    const onTabChange = vi.fn()
    const onStatusChange = vi.fn()
    const onSearchChange = vi.fn()
    const onCharChange = vi.fn()
    const onSelect = vi.fn()

    const { rerender } = render(
      <>
        <StudioHeader disabled={false} onCleanup={onCleanup} onAdd={onAdd} t={mocks.t} />
        <StudioKpiBar total={10} healthScore={85} critical={0} warning={1} resolved={5} t={mocks.t} />
        <StudioFilterBar
          idPrefix="fs"
          activeTab="timeline"
          onTabChange={onTabChange}
          statusFilter="all"
          onStatusFilterChange={onStatusChange}
          searchQuery=""
          onSearchChange={onSearchChange}
          characterFilter={null}
          onCharacterChange={onCharChange}
          availableCharacters={["林烬", "苏青"]}
          counts={{ total: 10, open: 5, critical: 1, warning: 1, resolved: 3, abandoned: 1 }}
          t={mocks.t}
        />
        <StudioListPanel rows={[]} selectedItemId={null} onSelect={onSelect} t={mocks.t} />
      </>,
    )

    fireEvent.click(screen.getByTestId("studio-cleanup-btn"))
    fireEvent.click(screen.getByTestId("studio-add-btn"))
    expect(onCleanup).toHaveBeenCalledTimes(1)
    expect(onAdd).toHaveBeenCalledTimes(1)

    // Tab clicks & WAI-ARIA keyboard navigation (ArrowRight, ArrowLeft, Home, End, ignored)
    const tabTimeline = screen.getByTestId("studio-tab-timeline")
    fireEvent.click(screen.getByTestId("studio-tab-tree"))
    fireEvent.keyDown(tabTimeline, { key: "ArrowRight" })
    fireEvent.keyDown(tabTimeline, { key: "ArrowLeft" })
    fireEvent.keyDown(tabTimeline, { key: "Home" })
    fireEvent.keyDown(tabTimeline, { key: "End" })
    fireEvent.keyDown(tabTimeline, { key: "Tab" })
    expect(onTabChange).toHaveBeenCalledTimes(5)

    fireEvent.change(screen.getByTestId("studio-search-input"), { target: { value: "剑" } })
    expect(onSearchChange).toHaveBeenCalledWith("剑")

    fireEvent.change(screen.getByTestId("studio-character-select"), { target: { value: "林烬" } })
    fireEvent.change(screen.getByTestId("studio-character-select"), { target: { value: "" } })
    expect(onCharChange).toHaveBeenNthCalledWith(1, "林烬")
    expect(onCharChange).toHaveBeenNthCalledWith(2, null)

    fireEvent.click(screen.getByTestId("studio-status-critical"))
    expect(onStatusChange).toHaveBeenCalledWith("critical")

    // Mid & low health tones + empty characters + non-empty list + open/closed inspectors
    const openRow = makeChainRow({
      id: "open-1",
      name: "悬置伏笔",
      status: "planted",
      debtLevel: "critical",
      staleChapters: 6,
      milestones: [
        { kind: "planted", chapter: 1 },
        { kind: "advanced", chapter: 3 },
        { kind: "overdue", chapter: 9 }, // staleSpan omitted -> tests ?? 0
      ],
    })
    const resolvedRow = makeChainRow({
      id: "res-1",
      name: "已回收伏笔",
      status: "resolved",
      debtLevel: "resolved",
      staleChapters: 0,
      description: "",
      notes: "",
      inferredCharacters: [],
      milestones: [
        { kind: "planted", chapter: 1 },
        { kind: "resolved", chapter: 8 },
      ],
    })

    const onClose = vi.fn()
    const onJump = vi.fn()
    const onAdvance = vi.fn()
    const onResolve = vi.fn()
    const onAbandon = vi.fn()
    const onEdit = vi.fn()
    const onDelete = vi.fn()

    rerender(
      <>
        <StudioKpiBar total={5} healthScore={60} critical={1} warning={2} resolved={1} t={mocks.t} />
        <StudioKpiBar total={5} healthScore={30} critical={3} warning={1} resolved={0} t={mocks.t} />
        <StudioFilterBar
          idPrefix="fs2"
          activeTab="list"
          onTabChange={onTabChange}
          statusFilter="open"
          onStatusFilterChange={onStatusChange}
          searchQuery="q"
          onSearchChange={onSearchChange}
          characterFilter="林烬"
          onCharacterChange={onCharChange}
          availableCharacters={[]}
          counts={{ total: 2, open: 1, critical: 1, warning: 0, resolved: 1, abandoned: 0 }}
          t={mocks.t}
        />
        <StudioListPanel rows={[openRow, resolvedRow]} selectedItemId="open-1" onSelect={onSelect} t={mocks.t} />
        <StudioInspectorDrawer
          selectedRow={openRow}
          watermark={10}
          saving={false}
          onClose={onClose}
          onJumpToChapter={onJump}
          onAdvanceAtWatermark={onAdvance}
          onResolve={onResolve}
          onAbandon={onAbandon}
          onEdit={onEdit}
          onDelete={onDelete}
          t={mocks.t}
        />
      </>,
    )

    fireEvent.click(screen.getByText("已回收伏笔"))
    expect(onSelect).toHaveBeenCalledWith("res-1")

    fireEvent.click(screen.getByLabelText("关闭"))
    fireEvent.click(screen.getByTestId("inspector-jump-ch-1"))
    fireEvent.click(screen.getByTestId("inspector-advance-btn"))
    fireEvent.click(screen.getByTestId("inspector-resolve-btn"))
    fireEvent.click(screen.getByTestId("inspector-edit-btn"))
    fireEvent.click(screen.getByTestId("inspector-abandon-btn"))
    fireEvent.click(screen.getByTestId("inspector-delete-btn"))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onJump).toHaveBeenCalledWith(1)
    expect(onAdvance).toHaveBeenCalledWith("open-1")
    expect(onResolve).toHaveBeenCalledWith("open-1")
    expect(onEdit).toHaveBeenCalledWith(openRow.item)
    expect(onAbandon).toHaveBeenCalledWith("open-1")
    expect(onDelete).toHaveBeenCalledWith("open-1")

    // Closed inspector hides open-only and abandon buttons
    rerender(
      <StudioInspectorDrawer
        selectedRow={resolvedRow}
        watermark={10}
        saving={true}
        onClose={onClose}
        onJumpToChapter={onJump}
        onAdvanceAtWatermark={onAdvance}
        onResolve={onResolve}
        onAbandon={onAbandon}
        onEdit={onEdit}
        onDelete={onDelete}
        t={mocks.t}
      />,
    )
    expect(screen.queryByTestId("inspector-advance-btn")).toBeNull()
    expect(screen.queryByTestId("inspector-resolve-btn")).toBeNull()
    expect(screen.queryByTestId("inspector-abandon-btn")).toBeNull()
  })
})

// ════════════════════════════════════════════════════════════════════
// 7. foreshadowing-plot-tree.tsx
// ════════════════════════════════════════════════════════════════════

describe("ForeshadowingPlotTree — outline, canvas, grouping, tones & expand/collapse coverage", () => {
  beforeEach(() => resetAllMocks())
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("covers empty tree, all 5 debt tones, outline inline detail with/without jump, grouping, expand/collapse & canvas mode", async () => {
    // Empty rows
    const { rerender } = render(
      <ForeshadowingPlotTree
        rows={[]}
        maxChapter={20}
        totalOpen={0}
        totalResolved={0}
        totalCritical={0}
        defaultDisplayMode="outline"
      />,
    )
    expect(screen.getByTestId("foreshadowing-tree-empty")).toBeTruthy()

    const rows: ForeshadowingChainRow[] = [
      makeChainRow({ id: "p-crit", name: "危急线", debtLevel: "critical", status: "planted", startChapter: 1, endChapter: 15, inferredCharacters: ["林烬"] }),
      makeChainRow({ id: "p-warn", name: "警告线", debtLevel: "warning", status: "advanced", startChapter: 2, endChapter: 10, inferredCharacters: ["林烬"] }),
      makeChainRow({ id: "p-res", name: "回收线", debtLevel: "resolved", status: "resolved", startChapter: 3, endChapter: 8, inferredCharacters: ["苏青"], milestones: [{ kind: "planted", chapter: 3 }, { kind: "resolved", chapter: 8 }] }),
      makeChainRow({ id: "p-ab", name: "废弃线", debtLevel: "abandoned", status: "abandoned", startChapter: 4, endChapter: 5, inferredCharacters: [], description: "", notes: "", milestones: [{ kind: "planted", chapter: 4 }, { kind: "abandoned", chapter: 5 }] }),
      makeChainRow({ id: "p-ok", name: "健康线", debtLevel: "normal", status: "planted", startChapter: 12, endChapter: 14, inferredCharacters: ["林烬"], milestones: [{ kind: "planted", chapter: 12 }] }),
    ]

    const onJump = vi.fn()
    rerender(
      <ForeshadowingPlotTree
        rows={rows}
        maxChapter={20}
        totalOpen={3}
        totalResolved={1}
        totalCritical={1}
        defaultDisplayMode="outline"
        showInlineDetail={true}
        onJumpToChapter={onJump}
      />,
    )

    // Expand all, collapse all, toggle branch twice
    fireEvent.click(screen.getByTestId("plot-tree-collapse-all"))
    fireEvent.click(screen.getByTestId("plot-tree-expand-all"))

    // Select item (uncontrolled toggle on & off) + jump to chapter
    fireEvent.click(screen.getByText("危急线"))
    const jumpBtns = screen.getAllByRole("button").filter((b) => b.textContent?.includes("milestoneKind.planted"))
    expect(jumpBtns.length).toBeGreaterThan(0)
    fireEvent.click(jumpBtns[0])
    expect(onJump).toHaveBeenCalledWith(1)
    // Toggle off local selection
    fireEvent.click(screen.getByText("危急线"))

    // Toggle a single branch header twice (hits defaultExpandedSet then manualExpanded override)
    const branchEl = screen.getAllByTestId(/^plot-tree-branch-/)[0]
    const branchBtn = branchEl.querySelector("button") as HTMLButtonElement
    fireEvent.click(branchBtn)
    fireEvent.click(branchBtn)

    // Switch grouping to volume and theme
    fireEvent.click(screen.getByTestId("plot-tree-group-volume"))
    fireEvent.click(screen.getByTestId("plot-tree-group-theme"))

    // Without onJumpToChapter -> renders static span milestones; with controlled onSelectItem
    const onSelect = vi.fn()
    rerender(
      <ForeshadowingPlotTree
        rows={rows}
        maxChapter={20}
        totalOpen={3}
        totalResolved={1}
        totalCritical={1}
        defaultDisplayMode="outline"
        selectedItemId="p-crit"
        onSelectItem={onSelect}
        showInlineDetail={true}
      />,
    )
    fireEvent.click(screen.getByTestId("plot-tree-expand-all"))
    fireEvent.click(screen.getByText("危急线"))
    expect(onSelect).toHaveBeenCalledWith("p-crit")

    // Switch to canvas mode with ResizeObserver defined (tall=true and tall=false)
    class FakeRO {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeRO)
    rerender(
      <ForeshadowingPlotTree
        rows={rows}
        maxChapter={20}
        totalOpen={3}
        totalResolved={1}
        totalCritical={1}
        defaultDisplayMode="outline"
        tall={true}
      />,
    )
    fireEvent.click(screen.getByTestId("plot-tree-mode-canvas"))
    await waitFor(() => {
      expect(screen.getByTestId("mock-plot-tree-canvas")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("plot-tree-mode-outline"))
    expect(screen.getByTestId("foreshadowing-tree-outline")).toBeTruthy()
  })
})

// ════════════════════════════════════════════════════════════════════
// 8. foreshadowing-timeline-chain.tsx
// ════════════════════════════════════════════════════════════════════

describe("ForeshadowingTimelineChain — milestones, ruler, presets, pagination & inline detail coverage", () => {
  beforeEach(() => resetAllMocks())
  afterEach(() => cleanup())

  it("covers empty, single/multi presets, all debt & milestone kinds, pagination, scope reset & inline detail", () => {
    const onWindowChange = vi.fn()
    const onSortChange = vi.fn()
    const onJump = vi.fn()

    const { rerender } = render(
      <ForeshadowingTimelineChain
        rows={[]}
        viewStartChapter={1}
        viewEndChapter={1}
        watermark={5}
        presets={[{ id: "all", kind: "all", start: 1, end: 1 }]}
        activeWindowId="all"
        onWindowChange={onWindowChange}
      />,
    )
    expect(screen.getByTestId("foreshadowing-timeline-empty")).toBeTruthy()

    const presets: ChapterWindowPreset[] = [
      { id: "all", kind: "all", start: 1, end: 20 },
      { id: "recent", kind: "recent", start: 10, end: 20 },
      { id: "vol-1", kind: "volume", start: 1, end: 10, volumeIndex: 1 },
      { id: "vol-x", kind: "volume", start: 11, end: 20 },
    ]

    const rows: ForeshadowingChainRow[] = [
      makeChainRow({
        id: "t-crit",
        name: "超时危急",
        debtLevel: "critical",
        status: "planted",
        startChapter: 1,
        lastActiveChapter: 4,
        endChapter: 25, // extendsAfter
        staleChapters: 10,
        milestones: [
          { kind: "planted", chapter: 2 },
          { kind: "advanced", chapter: 4 },
          { kind: "overdue", chapter: 18, staleSpan: 10 },
        ],
      }),
      makeChainRow({
        id: "t-warn",
        name: "警告伏笔",
        debtLevel: "warning",
        status: "advanced",
        startChapter: 3,
        lastActiveChapter: 6,
        endChapter: 16,
        staleChapters: 4,
        milestones: [
          { kind: "planted", chapter: 3 },
          { kind: "overdue", chapter: 16 }, // staleSpan omitted -> ?? 0
        ],
      }),
      makeChainRow({
        id: "t-res",
        name: "已回收",
        debtLevel: "resolved",
        status: "resolved",
        startChapter: 5,
        lastActiveChapter: 12,
        endChapter: 12,
        staleChapters: 0,
        milestones: [
          { kind: "planted", chapter: 5 },
          { kind: "resolved", chapter: 12 },
        ],
      }),
      makeChainRow({
        id: "t-ab",
        name: "已废弃",
        debtLevel: "abandoned",
        status: "abandoned",
        startChapter: 1, // extendsBefore when viewStart=2
        lastActiveChapter: 6,
        endChapter: 6,
        staleChapters: 0,
        description: "",
        notes: "",
        inferredCharacters: [],
        milestones: [
          { kind: "planted", chapter: 2 },
          { kind: "abandoned", chapter: 6 },
        ],
      }),
      makeChainRow({
        id: "t-ok",
        name: "健康线",
        debtLevel: "normal",
        status: "planted",
        startChapter: 8,
        lastActiveChapter: 8,
        endChapter: 8,
        staleChapters: 0,
        milestones: [{ kind: "planted", chapter: 8 }],
      }),
    ]

    rerender(
      <ForeshadowingTimelineChain
        rows={rows}
        viewStartChapter={2}
        viewEndChapter={20}
        watermark={15}
        presets={presets}
        activeWindowId="all"
        onWindowChange={onWindowChange}
        sortBy="urgency"
        onSortChange={onSortChange}
        onJumpToChapter={onJump}
        initialVisibleCount={2}
        compact={true}
        showInlineDetail={true}
      />,
    )

    // Preset & sort buttons
    fireEvent.click(screen.getByTestId("timeline-window-recent"))
    expect(onWindowChange).toHaveBeenCalledWith("recent")
    fireEvent.click(screen.getByTestId("timeline-sort-planted"))
    expect(onSortChange).toHaveBeenCalledWith("planted")

    // Load more -> renders remaining rows (including resolved/abandoned/healthy) + collapse button
    fireEvent.click(screen.getByTestId("timeline-load-more"))
    expect(screen.getByTestId("timeline-chain-row-t-ok")).toBeTruthy()
    expect(screen.getByTestId("timeline-collapse-list")).toBeTruthy()

    // Click milestone dots (non-overdue jumps; overdue only selects)
    const plantedDot = screen.getAllByLabelText(/milestonePlanted.*"chapter":2/)[0]
    fireEvent.click(plantedDot)
    expect(onJump).toHaveBeenCalledWith(2)

    // Inline detail rendered because t-crit is now selected (uncontrolled)
    const detail = screen.getByTestId("timeline-inline-detail-t-crit")
    const detailBtn = detail.querySelector("button") as HTMLButtonElement
    fireEvent.click(detailBtn)
    expect(onJump).toHaveBeenCalledWith(2)

    // Click overdue dot -> toggles selection off without jumping
    onJump.mockClear()
    const overdueDot = screen.getByLabelText(/milestoneOverdue.*"chapter":18/)
    fireEvent.click(overdueDot)
    expect(onJump).not.toHaveBeenCalled()

    // Collapse list
    fireEvent.click(screen.getByTestId("timeline-collapse-list"))
    expect(screen.queryByTestId("timeline-chain-row-t-ok")).toBeNull()

    // Scope change resets pagination + small ruler span (<=4) + controlled onSelectItem without onJumpToChapter
    const onSelect = vi.fn()
    rerender(
      <ForeshadowingTimelineChain
        rows={rows}
        viewStartChapter={2}
        viewEndChapter={2}
        watermark={50}
        presets={presets}
        activeWindowId="vol-1"
        onWindowChange={onWindowChange}
        sortBy="recent"
        selectedItemId="t-ab"
        onSelectItem={onSelect}
        initialVisibleCount={10}
        compact={false}
        showInlineDetail={true}
      />,
    )
    fireEvent.click(screen.getByText("已废弃"))
    expect(onSelect).toHaveBeenCalledWith("t-ab")
  })
})

// ════════════════════════════════════════════════════════════════════
// 9. use-foreshadowing-panel-state.ts
// ════════════════════════════════════════════════════════════════════

describe("use-foreshadowing-panel-state — store sync, concurrency guards, cleanup & CRUD actions", () => {
  beforeEach(() => resetAllMocks())
  afterEach(() => cleanup())

  it("exercises useForeshadowingStoreSync load, error, retry, project switch, revision/inflight guards & save errors", async () => {
    const apiRef: { current: ReturnType<typeof useForeshadowingStoreSync> | null } = { current: null }
    const onResetUi = vi.fn()

    function Harness({
      projectPath,
      dataVersion,
      loader,
      saver,
      bumpDataVersion,
    }: {
      projectPath: string | null
      dataVersion: number
      loader: (p: string) => Promise<ForeshadowingStore>
      saver: (p: string, s: ForeshadowingStore) => Promise<void>
      bumpDataVersion?: () => void
    }) {
      const api = useForeshadowingStoreSync({
        projectPath,
        dataVersion,
        loader,
        saver,
        bumpDataVersion,
        onResetUi,
      })
      apiRef.current = api
      return React.createElement("div", { "data-testid": "fs-sync-harness" }, api.loadError ?? String(api.loading))
    }

    const initialStore: ForeshadowingStore = {
      items: [makeForeshadowing({ id: "i1" })],
      lastUpdated: "2026-01-01T00:00:00Z",
    }
    const loader = vi.fn<(p: string) => Promise<ForeshadowingStore>>().mockResolvedValue(initialStore)
    const saver = vi.fn<(p: string, s: ForeshadowingStore) => Promise<void>>().mockResolvedValue(undefined)
    const bump = vi.fn()

    // 1. Null project path -> persist returns false
    const { rerender, unmount } = render(
      <Harness projectPath={null} dataVersion={0} loader={loader} saver={saver} bumpDataVersion={bump} />,
    )
    await waitFor(() => expect(apiRef.current?.loading).toBe(false))
    expect(await apiRef.current?.persistItems([])).toBe(false)

    // 2. Load succeeds
    rerender(<Harness projectPath="/p1" dataVersion={0} loader={loader} saver={saver} bumpDataVersion={bump} />)
    await waitFor(() => expect(apiRef.current?.store?.items).toHaveLength(1))

    // 3. Direct array with stale expectedRevision -> rejected (returns false)
    let staleRes = true
    await act(async () => {
      staleRes = (await apiRef.current?.persistItems([], 999)) ?? true
    })
    expect(staleRes).toBe(false)

    // 4. Direct array with matching revision -> succeeds
    let directRes = false
    await act(async () => {
      directRes = (await apiRef.current?.persistItems([makeForeshadowing({ id: "i2" })])) ?? false
    })
    expect(directRes).toBe(true)
    expect(bump).toHaveBeenCalledTimes(1)

    // 5. Concurrent persist blocked while savingRef is true + saver rejection sets saveError
    let rejectSave!: (e: Error) => void
    saver.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSave = reject
        }),
    )
    let p1Promise!: Promise<boolean>
    let p2Result = true
    await act(async () => {
      p1Promise = apiRef.current!.persistItems((items) => items)
      p2Result = await apiRef.current!.persistItems((items) => items)
    })
    expect(p2Result).toBe(false)
    await act(async () => {
      rejectSave(new Error("disk full"))
      expect(await p1Promise).toBe(false)
    })
    expect(apiRef.current?.saveError).toBe("disk full")

    // 6. Updater returning null -> returns false
    await act(async () => {
      expect(await apiRef.current?.persistItems(() => null)).toBe(false)
    })

    // 7. Load error + retryLoad + in-flight load awaited by persistItems
    loader.mockRejectedValueOnce(new Error("corrupt json"))
    act(() => {
      apiRef.current?.retryLoad()
    })
    await waitFor(() => expect(apiRef.current?.loadError).toBe("corrupt json"))

    let resolveInFlight!: (s: ForeshadowingStore) => void
    loader.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve
        }),
    )
    act(() => {
      apiRef.current?.retryLoad()
    })
    let waitSavePromise!: Promise<boolean>
    await act(async () => {
      waitSavePromise = apiRef.current!.persistItems((items) => [...items, makeForeshadowing({ id: "i3" })])
      resolveInFlight(initialStore)
      expect(await waitSavePromise).toBe(true)
    })

    // 8. In-flight load fails while persist waits -> returns false
    let rejectInFlight!: (e: Error) => void
    loader.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectInFlight = reject
        }),
    )
    act(() => {
      apiRef.current?.retryLoad()
    })
    await act(async () => {
      const p = apiRef.current!.persistItems((items) => items)
      rejectInFlight(new Error("reload fail"))
      expect(await p).toBe(false)
    })

    // 9. Context switch during saver resolve & unmount during saver reject
    let resolveLateSave!: () => void
    saver.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateSave = resolve
        }),
    )
    loader.mockResolvedValue(initialStore)
    let latePromise!: Promise<boolean>
    await act(async () => {
      latePromise = apiRef.current!.persistItems((items) => items)
    })
    rerender(<Harness projectPath="/p2" dataVersion={1} loader={loader} saver={saver} bumpDataVersion={bump} />)
    await act(async () => {
      resolveLateSave()
      expect(await latePromise).toBe(false)
    })

    await waitFor(() => expect(apiRef.current?.store?.items).toHaveLength(1))
    let rejectLateSave!: (e: Error) => void
    saver.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectLateSave = reject
        }),
    )
    let lateErrPromise!: Promise<boolean>
    await act(async () => {
      lateErrPromise = apiRef.current!.persistItems((items) => items)
    })
    unmount()
    await act(async () => {
      rejectLateSave(new Error("after unmount"))
      expect(await lateErrPromise).toBe(false)
    })
  })

  it("exercises createForeshadowingCleanupActions and createForeshadowingCrudActions across all validation & capacity paths", async () => {
    const items: Foreshadowing[] = [
      makeForeshadowing({ id: "a1", name: "噪声伏笔", status: "planted", plantedChapter: 1, advancedChapters: [] }),
      makeForeshadowing({ id: "a2", name: "陈旧伏笔", status: "planted", plantedChapter: 1, advancedChapters: [] }),
      makeForeshadowing({ id: "a3", name: "最新伏笔", status: "planted", plantedChapter: 50, advancedChapters: [] }),
    ]
    const setCleanupOpen = vi.fn()
    const setCleanupIssues = vi.fn()
    const setCleanupNotice = vi.fn()

    let currentItems = [...items]
    let persistResult = true
    const persistItems = vi.fn(async (input: Foreshadowing[] | ((latest: Foreshadowing[]) => Foreshadowing[] | null)) => {
      const next = typeof input === "function" ? input(currentItems) : input
      if (!next) return false
      if (!persistResult) return false
      currentItems = next
      return true
    })

    const issues: CleanupIssue[] = [
      { kind: "noise", ids: ["a1"], reason: "noise", confidence: "high" },
      { kind: "stale", ids: ["a2"], reason: "stale", confidence: "medium" },
    ]
    const cleanupActions = createForeshadowingCleanupActions({
      allItems: items,
      cleanupIssues: issues,
      t: mocks.t,
      persistItems,
      setCleanupOpen,
      setCleanupIssues,
      setCleanupNotice,
    })

    cleanupActions.handleRunCleanupScan()
    expect(setCleanupOpen).toHaveBeenCalledWith(true)

    await cleanupActions.handleApplyCleanupIssue(issues[0])
    expect(setCleanupNotice).toHaveBeenLastCalledWith(null)

    await cleanupActions.handleBulkCleanup()
    expect(setCleanupNotice).toHaveBeenCalled()

    // Failed persist short-circuits
    persistResult = false
    await cleanupActions.handleApplyCleanupIssue(issues[0])
    await cleanupActions.handleBulkCleanup()
    persistResult = true

    // CRUD actions
    const setSaveError = vi.fn()
    const setCapacityBlocked = vi.fn()
    const setFormMode = vi.fn()
    const makeCrud = (overrides: {
      allItems?: Foreshadowing[]
      atCapacity?: boolean
      saving?: boolean
      loadError?: string | null
      hasStore?: boolean
      formMode?: ForeshadowingFormMode
    } = {}) =>
      createForeshadowingCrudActions({
        allItems: overrides.allItems ?? currentItems,
        atCapacity: overrides.atCapacity ?? false,
        saving: overrides.saving ?? false,
        loadError: overrides.loadError ?? null,
        hasStore: overrides.hasStore ?? true,
        formMode: overrides.formMode ?? null,
        t: mocks.t,
        persistItems,
        setSaveError,
        setCapacityBlocked,
        setFormMode,
      })

    // handleClickAdd guards: saving / loadError / !hasStore / atCapacity / normal
    makeCrud({ saving: true }).handleClickAdd()
    makeCrud({ loadError: "err" }).handleClickAdd()
    makeCrud({ hasStore: false }).handleClickAdd()
    expect(setFormMode).not.toHaveBeenCalled()

    makeCrud({ atCapacity: true }).handleClickAdd()
    expect(setCapacityBlocked).toHaveBeenCalledWith(true)

    makeCrud().handleClickAdd()
    expect(setFormMode).toHaveBeenLastCalledWith({ kind: "create" })

    makeCrud().handleCancelForm()
    expect(setFormMode).toHaveBeenLastCalledWith(null)

    const makeDraft = (overrides: Partial<{
      name: string
      description: string
      status: Foreshadowing["status"]
      plantedChapter: string
      advancedChaptersText: string
      resolvedChapter: string
      relatedCharactersText: string
      relatedEventsText: string
      notes: string
    }> = {}) => ({
      name: "新伏笔",
      description: "desc",
      status: "planted" as const,
      plantedChapter: "5",
      advancedChaptersText: "",
      resolvedChapter: "",
      relatedCharactersText: "",
      relatedEventsText: "",
      notes: "",
      ...overrides,
    })

    // handleCreateSubmit: allItems at capacity (500)
    const fullItems = Array.from({ length: 500 }, (_, i) => makeForeshadowing({ id: `cap-${i}`, name: `伏笔${i}` }))
    expect(await makeCrud({ allItems: fullItems }).handleCreateSubmit(makeDraft())).toBe(false)

    // handleCreateSubmit: latestItems at capacity inside updater
    currentItems = fullItems
    expect(await makeCrud({ allItems: [] }).handleCreateSubmit(makeDraft())).toBe(false)

    // handleCreateSubmit: addForeshadowingToItems returns capacityExceeded vs validation error vs success
    currentItems = [makeForeshadowing({ id: "u1", name: "原有" })]
    mocks.addForeshadowingOverride = () => ({ ok: false, code: "capacityExceeded" })
    expect(await makeCrud().handleCreateSubmit(makeDraft({ name: "超限", description: "", plantedChapter: "1" }))).toBe(false)

    mocks.addForeshadowingOverride = null
    // Invalid empty name -> validation error
    expect(await makeCrud().handleCreateSubmit(makeDraft({ name: "   ", description: "", plantedChapter: "1" }))).toBe(false)
    expect(setSaveError).toHaveBeenCalled()

    // Valid create
    expect(await makeCrud().handleCreateSubmit(makeDraft({ name: "全新伏笔", description: "详细说明", plantedChapter: "6", notes: "备忘" }))).toBe(true)

    // handleEditSubmit: invalid & valid
    expect(await makeCrud().handleEditSubmit("missing-id", makeDraft({ name: "改名", description: "", plantedChapter: "2" }))).toBe(false)
    expect(await makeCrud().handleEditSubmit("u1", makeDraft({ name: "改名后", description: "新描述", plantedChapter: "2", notes: "新备忘" }))).toBe(true)

    // Advance, resolve, abandon, delete (both missing id error and matching edit formMode close + onSuccess)
    const editCrud = makeCrud({ formMode: { kind: "edit", itemId: "u1" } })
    expect(await editCrud.handleAdvanceItem("missing", 8)).toBe(false)
    expect(await editCrud.handleAdvanceItem("u1", 8)).toBe(true)
    expect(setFormMode).toHaveBeenLastCalledWith(null)
    await editCrud.handleAbandonItem("u1")
    const createdId = currentItems.find((i) => i.name === "全新伏笔")!.id
    await makeCrud().handleResolveItem(createdId)
    const onDeleteSuccess = vi.fn()
    await makeCrud().handleDeleteItem(createdId, onDeleteSuccess)
    expect(onDeleteSuccess).toHaveBeenCalledTimes(1)
  })
})


// ════════════════════════════════════════════════════════════════════
// 10. antigravity-acp-transcript-sections.tsx
// ════════════════════════════════════════════════════════════════════

describe("antigravity-acp-transcript-sections — banners, handoff, permissions, messages, onboarding, stderr & composer", () => {
  beforeEach(() => {
    resetAllMocks()
    useAntigravityAcpStore.setState({ composerText: "" })
  })
  afterEach(() => cleanup())

  it("covers AcpSessionHeaderBanners auth, configOptions, resume variants & error banner", () => {
    const handleAuthenticate = vi.fn(async () => undefined)
    const handleConfigChange = vi.fn(async () => undefined)
    const handleResumeSession = vi.fn(async () => undefined)

    const { rerender } = render(
      <AcpSessionHeaderBanners
        activeSessionId={null}
        authMethods={[{ id: "oauth", name: "Google OAuth" }]}
        authRequired={true}
        busy={true}
        configOptions={[]}
        connected={true}
        error="连接超时"
        handleAuthenticate={handleAuthenticate}
        handleConfigChange={handleConfigChange}
        handleResumeSession={handleResumeSession}
        prompting={false}
        resumableCwd="/proj/demo"
        resumableSessionId="sess-1234567890"
        status={{
          connected: true,
          binaryPath: null,
          agentName: null,
          agentVersion: null,
          protocolVersion: null,
          authMethods: [],
          activeSessionId: null,
          cwd: null,
          configOptions: [],
          pendingPermissions: [],
          httpMcpEnabled: false,
          supportsLoadSession: false,
        }}
        t={mocks.t}
        workspacePath="/proj/demo"
      />,
    )

    expect(screen.getByTestId("acp-auth-panel").textContent).toContain("antigravityAcp.authRequiredTitle")
    expect((screen.getByTestId("acp-auth-oauth") as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId("acp-resume-session-banner").textContent).toContain("antigravityAcp.resumeUnsupportedHint")
    expect((screen.getByTestId("acp-resume-session-btn") as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId("acp-error-banner").textContent).toContain("连接超时")

    // Optional auth + resumable clickable
    rerender(
      <AcpSessionHeaderBanners
        activeSessionId={null}
        authMethods={[{ id: "apikey", name: "API Key" }]}
        authRequired={false}
        busy={false}
        configOptions={[]}
        connected={true}
        error={null}
        handleAuthenticate={handleAuthenticate}
        handleConfigChange={handleConfigChange}
        handleResumeSession={handleResumeSession}
        prompting={false}
        resumableCwd={null}
        resumableSessionId="sess-abcdef12"
        status={{
          connected: true,
          binaryPath: null,
          agentName: null,
          agentVersion: null,
          protocolVersion: null,
          authMethods: [],
          activeSessionId: null,
          cwd: null,
          configOptions: [],
          pendingPermissions: [],
          httpMcpEnabled: false,
          supportsLoadSession: true,
        }}
        t={mocks.t}
        workspacePath="/proj/demo"
      />,
    )
    expect(screen.getByTestId("acp-auth-panel").textContent).toContain("antigravityAcp.authOptionalTitle")
    fireEvent.click(screen.getByTestId("acp-auth-apikey"))
    expect(handleAuthenticate).toHaveBeenCalledWith("apikey")

    expect(screen.getByTestId("acp-resume-session-banner").textContent).toContain("antigravityAcp.resumeBannerHint")
    fireEvent.click(screen.getByTestId("acp-resume-session-btn"))
    expect(handleResumeSession).toHaveBeenCalledTimes(1)

    // Disconnected & empty workspace disables resume; active session renders config options
    rerender(
      <AcpSessionHeaderBanners
        activeSessionId="active-1"
        authMethods={[]}
        authRequired={false}
        busy={false}
        configOptions={[
          {
            id: "model",
            name: "Model",
            currentValue: "flash",
            options: [
              { value: "flash", name: "Flash" },
              { value: "pro", name: "Pro" },
            ],
          },
        ]}
        connected={true}
        error={null}
        handleAuthenticate={handleAuthenticate}
        handleConfigChange={handleConfigChange}
        handleResumeSession={handleResumeSession}
        prompting={false}
        resumableCwd={null}
        resumableSessionId={null}
        status={null}
        t={mocks.t}
        workspacePath="   "
      />,
    )
    fireEvent.change(screen.getByTestId("acp-config-model"), { target: { value: "pro" } })
    expect(handleConfigChange).toHaveBeenCalledWith("model", "pro")
    expect(screen.queryByTestId("acp-auth-panel")).toBeNull()
    expect(screen.queryByTestId("acp-resume-session-banner")).toBeNull()
  })

  it("covers AcpDraftHandoffStrip and AcpPermissionApprovalList across all option/submitting states", () => {
    const dismiss = vi.fn()
    const openMain = vi.fn()
    const openReview = vi.fn()
    const setDrawer = vi.fn()
    const handlePerm = vi.fn(async () => undefined)

    const { rerender } = render(
      <>
        <AcpDraftHandoffStrip
          activeSlot="writer"
          dismissDraftWriteBanner={dismiss}
          hasProjectPath={true}
          openMainControlDrafts={openMain}
          openReviewCenter={openReview}
          recentDraftWriteSummary="第 5 章草稿已写入"
          setDraftDrawerOpen={setDrawer}
          t={mocks.t}
        />
        <AcpPermissionApprovalList
          handlePermissionDecision={handlePerm}
          pendingPermissions={[
            {
              requestId: "req-1",
              sessionId: "s1",
              title: "写入草稿文件",
              toolKind: "fs_write",
              locations: ["/proj/demo/.qm-drafts/d1.json"],
              rawInputSummary: "Bearer secret_token_1234567890 ok",
              options: [
                { optionId: "allow_once", name: "仅本次允许", kind: "allow_once" },
                { optionId: "allow_always", name: "始终允许", kind: "allow_always" },
                { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
              ],
            },
            {
              requestId: "req-2",
              sessionId: "s1",
              title: "无附加字段请求",
              toolKind: null,
              locations: [],
              options: [
                { optionId: "allow_always", name: "永久放行", kind: null },
              ],
            },
          ]}
          submittingPermIds={{}}
          t={mocks.t}
        />
      </>,
    )

    expect(screen.getByTestId("acp-draft-handoff-strip").textContent).toContain("第 5 章草稿已写入")
    fireEvent.click(screen.getByTestId("acp-handoff-open-drawer"))
    fireEvent.click(screen.getByTestId("acp-handoff-main-control-drafts"))
    fireEvent.click(screen.getByTestId("acp-handoff-review-center"))
    fireEvent.click(screen.getByTestId("acp-handoff-dismiss"))
    expect(setDrawer).toHaveBeenCalledWith(true)
    expect(openMain).toHaveBeenCalledTimes(1)
    expect(openReview).toHaveBeenCalledTimes(1)
    expect(dismiss).toHaveBeenCalledWith("writer")

    expect(screen.getByTestId("acp-perm-kind-req-1").textContent).toContain("fs_write")
    expect(screen.getByTestId("acp-perm-locations-req-1").textContent).toContain("d1.json")
    expect(screen.getByTestId("acp-perm-input-req-1").textContent).toContain("Bearer [REDACTED]")
    expect(screen.getByTestId("acp-perm-always-warning-req-1")).toBeTruthy()
    expect(screen.getByTestId("acp-perm-always-warning-req-2")).toBeTruthy()
    expect(screen.queryByTestId("acp-perm-kind-req-2")).toBeNull()
    expect(screen.queryByTestId("acp-perm-locations-req-2")).toBeNull()
    expect(screen.queryByTestId("acp-perm-input-req-2")).toBeNull()

    fireEvent.click(screen.getByTestId("acp-perm-opt-req-1-allow_once"))
    fireEvent.click(screen.getByTestId("acp-perm-cancel-req-1"))
    expect(handlePerm).toHaveBeenNthCalledWith(1, "req-1", "allow_once")
    expect(handlePerm).toHaveBeenNthCalledWith(2, "req-1", null)

    // Submitting states + null summary / noProjectPath
    rerender(
      <>
        <AcpDraftHandoffStrip
          activeSlot="reviewer"
          dismissDraftWriteBanner={dismiss}
          hasProjectPath={false}
          openMainControlDrafts={openMain}
          openReviewCenter={openReview}
          recentDraftWriteSummary={null}
          setDraftDrawerOpen={setDrawer}
          t={mocks.t}
        />
        <AcpPermissionApprovalList
          handlePermissionDecision={handlePerm}
          pendingPermissions={[
            {
              requestId: "req-1",
              sessionId: "s1",
              title: "写入草稿文件",
              options: [{ optionId: "allow_once", name: "仅本次允许", kind: "allow_once" }],
            },
            {
              requestId: "req-2",
              sessionId: "s1",
              title: "取消中",
              options: [{ optionId: "allow_once", name: "允许", kind: "allow_once" }],
            },
          ]}
          submittingPermIds={{ "req-1": "allow_once", "req-2": "__cancel__" }}
          t={mocks.t}
        />
      </>,
    )
    expect((screen.getByTestId("acp-handoff-open-drawer") as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId("acp-perm-opt-req-1-allow_once").textContent).toContain("antigravityAcp.permission.submitting")
    expect(screen.getByTestId("acp-perm-cancel-req-2").textContent).toContain("antigravityAcp.permission.submitting")
  })

  it("covers AcpTranscriptMessageItem roles, snapshot/draft/copy buttons, thought, tools, onboarding, stderr & composer", () => {
    const handleCopy = vi.fn(async () => undefined)
    const handleSave = vi.fn(async () => undefined)
    const openSnap = vi.fn()
    const onConnect = vi.fn()
    const onToggleOps = vi.fn()
    const clearStderr = vi.fn()
    const handleCancel = vi.fn(async () => undefined)
    const handleQuick = vi.fn()
    const handleSend = vi.fn(async () => undefined)
    const setAttach = vi.fn()
    const setComposer = vi.fn()
    const inputRef = React.createRef<HTMLTextAreaElement>()

    const { rerender } = render(
      <>
        <AcpTranscriptMessageItem
          handleCopyMessage={handleCopy}
          handleSaveMessageAsDraft={handleSave}
          hasProjectPath={true}
          isStreamingMessage={false}
          item={{ id: "u1", role: "user", text: "请续写" }}
          openMessageSnapshotPreview={openSnap}
          savedDraftChapter={undefined}
          snapshotCandidate={null}
          t={mocks.t}
        />
        <AcpTranscriptMessageItem
          handleCopyMessage={handleCopy}
          handleSaveMessageAsDraft={handleSave}
          hasProjectPath={true}
          isStreamingMessage={false}
          item={{ id: "s1", role: "system", text: "已就绪" }}
          openMessageSnapshotPreview={openSnap}
          savedDraftChapter={undefined}
          snapshotCandidate={null}
          t={mocks.t}
        />
        <AcpTranscriptMessageItem
          copiedMsgId={null}
          handleCopyMessage={handleCopy}
          handleSaveMessageAsDraft={handleSave}
          hasProjectPath={true}
          isStreamingMessage={false}
          item={{
            id: "a1",
            role: "assistant",
            text: "第五章 正文",
            thought: "先构建悬念",
            tools: [{ id: "tool-1", title: "chapter.read", status: "completed" }],
          }}
          openMessageSnapshotPreview={openSnap}
          savedDraftChapter={undefined}
          savingDraftMsgId={null}
          snapshotCandidate={{ rawJson: "{\"chapterNumber\":5}", chapterNumber: 5, detectedFields: ["chapterNumber"] }}
          t={mocks.t}
        />
        <AcpTranscriptMessageItem
          isCopied={true}
          isSavingDraft={true}
          handleCopyMessage={handleCopy}
          handleSaveMessageAsDraft={handleSave}
          hasProjectPath={true}
          isStreamingMessage={false}
          item={{ id: "a2", role: "assistant", text: "保存中" }}
          openMessageSnapshotPreview={openSnap}
          savedDraftChapter={undefined}
          snapshotCandidate={{ rawJson: "{}", chapterNumber: null, detectedFields: [] }}
          t={mocks.t}
        />
        <AcpTranscriptMessageItem
          copiedMsgId="a3"
          savingDraftMsgId={null}
          handleCopyMessage={handleCopy}
          handleSaveMessageAsDraft={handleSave}
          hasProjectPath={true}
          isStreamingMessage={false}
          item={{ id: "a3", role: "assistant", text: "已保存草稿" }}
          openMessageSnapshotPreview={openSnap}
          savedDraftChapter="第 5 章"
          snapshotCandidate={null}
          t={mocks.t}
        />
        <AcpDisconnectedOnboardingCard
          busy={false}
          canConnect={true}
          onConnectAndStart={onConnect}
          onToggleOpsExpanded={onToggleOps}
          prompting={false}
          t={mocks.t}
          workspacePath="/proj/demo"
        />
        <AcpStderrDiagnosticsDrawer clearStderr={clearStderr} stderrLogs={["line1", "line2"]} t={mocks.t} />
        <AcpPromptComposer
          activeProfile="writer-sub"
          activeSessionId="sess-1"
          attachContext={false}
          attachedSnippet={{ text: "snippet", truncated: true }}
          chapterContext={{ currentChapter: 4, nextChapter: 5, currentChapterPath: null, latestChapter: 4, chapterCount: 4 }}
          composerText="续写第五章"
          fileContent="第一章正文"
          handleCancel={handleCancel}
          handleSelectQuickActionPrompt={handleQuick}
          handleSend={handleSend}
          pendingDraftCount={1}
          promptInputRef={inputRef}
          prompting={false}
          selectedFile="/proj/demo/ch4.md"
          selectedFileDisplayName="ch4.md"
          setAttachContext={setAttach}
          setComposerText={setComposer}
          t={mocks.t}
        />
      </>,
    )

    fireEvent.click(screen.getByTestId("acp-load-snapshot-msg-a1"))
    expect(openSnap).toHaveBeenCalledWith("{\"chapterNumber\":5}", 5)
    fireEvent.click(screen.getByTestId("acp-save-draft-msg-a1"))
    expect(handleSave).toHaveBeenCalledWith("a1", "第五章 正文")
    fireEvent.click(screen.getByTestId("acp-copy-msg-a1"))
    expect(handleCopy).toHaveBeenCalledWith("a1", "第五章 正文")

    expect(screen.getByTestId("acp-save-draft-msg-a2").textContent).toContain("antigravityAcp.savingAsDraft")
    expect(screen.getByTestId("acp-copy-msg-a2").textContent).toContain("antigravityAcp.copiedMessage")
    expect(screen.getByTestId("acp-save-draft-msg-a3").textContent).toContain("antigravityAcp.savedAsDraft")

    fireEvent.click(screen.getByTestId("acp-onboarding-connect-btn"))
    expect(onConnect).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText("antigravityAcp.statusCapsule.showDetails"))
    expect(onToggleOps).toHaveBeenCalledTimes(1)

    expect(screen.getByTestId("acp-stderr-content").textContent).toBe("line1\nline2")
    fireEvent.click(screen.getByTestId("acp-stderr-clear-btn"))
    expect(clearStderr).toHaveBeenCalledTimes(1)

    expect(screen.getByTestId("acp-context-truncated-badge")).toBeTruthy()
    fireEvent.click(screen.getByTestId("acp-attach-context"))
    expect(setAttach).toHaveBeenCalledWith(true)
    fireEvent.click(screen.getByTestId("mock-acp-quick-action"))
    expect(handleQuick).toHaveBeenCalledWith("快速续写")

    const textarea = screen.getByTestId("acp-prompt-input")
    fireEvent.change(textarea, { target: { value: "新提示词" } })
    expect(setComposer).toHaveBeenCalledWith("新提示词")
    fireEvent.keyDown(textarea, { key: "Enter" })
    expect(handleSend).not.toHaveBeenCalled()
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true })
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true })
    fireEvent.click(screen.getByTestId("acp-send-btn"))
    expect(handleSend).toHaveBeenCalledTimes(3)

    // Alternate states: store-subscribed composerText, hidden drawer/composer, prompting=true, busy onboarding w/o workspace, streaming msg
    act(() => {
      useAntigravityAcpStore.setState({ composerText: "来自 store" })
    })
    rerender(
      <>
        <AcpTranscriptMessageItem
          handleCopyMessage={handleCopy}
          handleSaveMessageAsDraft={handleSave}
          hasProjectPath={true}
          isStreamingMessage={true}
          item={{ id: "a4", role: "assistant", text: "流式输出中" }}
          openMessageSnapshotPreview={openSnap}
          savedDraftChapter={undefined}
          snapshotCandidate={null}
          t={mocks.t}
        />
        <AcpDisconnectedOnboardingCard
          busy={true}
          canConnect={false}
          onConnectAndStart={onConnect}
          onToggleOpsExpanded={onToggleOps}
          prompting={true}
          t={mocks.t}
          workspacePath="   "
        />
        <AcpStderrDiagnosticsDrawer clearStderr={clearStderr} hidden={true} stderrLogs={[]} t={mocks.t} />
        <AcpPromptComposer
          activeProfile="reviewer"
          activeSessionId={null}
          attachContext={false}
          attachedSnippet={null}
          chapterContext={{ currentChapter: null, nextChapter: 1, currentChapterPath: null, latestChapter: null, chapterCount: 0 }}
          fileContent=""
          handleCancel={handleCancel}
          handleSelectQuickActionPrompt={handleQuick}
          handleSend={handleSend}
          hidden={true}
          pendingDraftCount={null}
          promptInputRef={inputRef}
          prompting={true}
          selectedFile={null}
          selectedFileDisplayName=""
          setAttachContext={setAttach}
          setComposerText={setComposer}
          t={mocks.t}
        />
      </>,
    )
    expect(screen.queryByTestId("acp-save-draft-msg-a4")).toBeNull()
    expect(screen.getByTestId("acp-onboarding-card").textContent).toContain("antigravityAcp.onboarding.workspaceHint")
    expect(screen.getByTestId("acp-stderr-drawer").className).toBe("hidden")
    expect((screen.getByTestId("acp-prompt-input") as HTMLTextAreaElement).value).toBe("来自 store")
    fireEvent.click(screen.getByTestId("acp-cancel-btn"))
    expect(handleCancel).toHaveBeenCalledTimes(1)
  })
})

// ════════════════════════════════════════════════════════════════════
// 11. campaign-dashboard-dialog.tsx
// ════════════════════════════════════════════════════════════════════

function withReviewedBody<T extends CampaignChapterResult>(chapter: T): T {
  return {
    ...chapter,
    reviewedBodySha256: createHash("sha256")
      .update(JSON.stringify([chapter.chapterNumber, chapter.content]))
      .digest("hex"),
  }
}

function makeCampaignChapter(overrides: Partial<CampaignChapterResult> = {}): CampaignChapterResult {
  const base: CampaignChapterResult = {
    chapterNumber: 5,
    title: "第五章 风暴前夕",
    content: "雷鸣电闪，大军压境。",
    taskBrief: "起草第5章",
    draftContent: "雷鸣电闪，大军压境。",
    wordCount: 2400,
    status: "ready",
    reviewResults: [],
    revised: false,
    ...overrides,
  }
  return withReviewedBody(base)
}

function makeCampaignReport(
  results: CampaignChapterResult[],
  summaryOverrides: Partial<CampaignReport["summary"]> = {},
): CampaignReport {
  return {
    projectPath: "/proj/demo",
    startChapter: results[0]?.chapterNumber ?? 5,
    endChapter: results[results.length - 1]?.chapterNumber ?? 5,
    totalChapters: results.length,
    completedChapters: results.length,
    totalWords: results.reduce((acc, r) => acc + r.wordCount, 0),
    startTime: "2026-01-01T00:00:00Z",
    endTime: "2026-01-01T00:01:00Z",
    results,
    summary: {
      allPassed: results.every((r) => r.status === "ready"),
      readyCount: results.filter((r) => r.status === "ready").length,
      failedCount: results.filter((r) => r.status === "failed").length,
      ...summaryOverrides,
    },
  }
}

describe("CampaignDashboardDialog — config, cruise outcomes, chapter statuses/details, batch accept & persisted drafts", () => {
  beforeEach(() => {
    resetAllMocks()
    mocks.getNextChapterNumber.mockResolvedValue(5)
    mocks.listChapterDrafts.mockResolvedValue([])
    mocks.listDirectory.mockResolvedValue([])
    mocks.resolveChapterDraftAdoptionTarget.mockResolvedValue("/proj/demo/wiki/chapters/chapter-005.md")
    mocks.acceptChapterDraft.mockResolvedValue({ formalChapterPath: "/proj/demo/wiki/chapters/chapter-005.md" })
  })
  afterEach(() => cleanup())

  it("exercises config toggles/clamping, all chapter status badges, detail panel verdicts/findings/truncation, retry & resume", async () => {
    const ch5Ready = makeCampaignChapter({ chapterNumber: 5, title: "", content: "", wordCount: 0, status: "ready" })
    const ch6Auto = makeCampaignChapter({ chapterNumber: 6, title: "第六章 巡航", content: "甲".repeat(520), wordCount: 520, status: "ready", autoAccepted: true })
    const ch7Partial = makeCampaignChapter({
      chapterNumber: 7,
      title: "第七章 截断",
      content: "半截正文",
      wordCount: 400,
      status: "partial",
      error: "输出中断",
      decisionGates: {
        overall: "manual_review",
        consistency: { status: "failed", verdict: "fail", findings: [], repair_suggestions: [], retry_count: 1 },
        anti_ai: { status: "passed", verdict: "warning", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
      },
      reviewResults: [
        { severity: "error", type: "consistency", message: "时间线矛盾", evidence: "", relatedMemory: "", suggestion: "修正时间" },
        { severity: "warning", type: "style", message: "句式重复", evidence: "", relatedMemory: "", suggestion: "" },
      ],
    })
    const ch8Blocked = makeCampaignChapter({ chapterNumber: 8, title: "第八章 阻断", status: "blocked" })
    const ch9Failed = makeCampaignChapter({ chapterNumber: 9, title: "第九章 失败", status: "failed", error: "网络断开" })

    const allResults = [ch5Ready, ch6Auto, ch7Partial, ch8Blocked, ch9Failed]
    mocks.runAutonomousDraftCampaign.mockImplementation(async (options: CampaignRunOptions) => {
      options.onChapterStart?.(5, 1, allResults.length)
      for (const r of allResults) options.onChapterComplete?.(r.chapterNumber, r)
      return makeCampaignReport(allResults, { allPassed: false, readyCount: 1, failedCount: 1 })
    })

    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => expect(mocks.getNextChapterNumber).toHaveBeenCalledWith("/proj/demo"))

    // Config inputs clamping & invalid fallback
    const startInput = (await screen.findByDisplayValue("5")) as HTMLInputElement
    fireEvent.change(startInput, { target: { value: "" } })
    expect(startInput.value).toBe("1")
    fireEvent.change(startInput, { target: { value: "5" } })

    const countInput = screen.getByDisplayValue("3") as HTMLInputElement
    fireEvent.change(countInput, { target: { value: "abc" } })
    expect(countInput.value).toBe("1")
    fireEvent.change(countInput, { target: { value: "25" } })
    expect(countInput.value).toBe("20")
    fireEvent.change(countInput, { target: { value: "5" } })

    // Mode checkboxes: cruise on -> confirm on -> cruise off resets confirm; autoIngest & overlap
    const cruiseBox = screen.getByLabelText(/开启全自动巡航推进/) as HTMLInputElement
    const autoIngestBox = screen.getByLabelText(/验收后自动同步设定记忆/) as HTMLInputElement
    const overlapBox = screen.getByTestId("campaign-overlap-gate-toggle") as HTMLInputElement

    fireEvent.click(cruiseBox)
    const confirmBox = screen.getByTestId("campaign-cruise-confirm-auto-accept") as HTMLInputElement
    fireEvent.click(confirmBox)
    expect(confirmBox.checked).toBe(true)
    fireEvent.click(cruiseBox)
    expect(screen.queryByTestId("campaign-cruise-confirm-auto-accept")).toBeNull()
    fireEvent.click(autoIngestBox)
    fireEvent.click(overlapBox)
    expect(overlapBox.checked).toBe(true)

    // Start normal batch campaign
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText("正文起草")).toBeTruthy()
      expect(screen.getByText("巡航落盘")).toBeTruthy()
      expect(screen.getByText("就绪")).toBeTruthy()
      expect(screen.getByText("阻断转人工")).toBeTruthy()
      expect(screen.getByText("失败")).toBeTruthy()
      expect(screen.getByTestId("campaign-chapter-badge-partial-7")).toBeTruthy()
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("批量战役完成"))

    // Expand ch5 (empty content), ch6 (long content >500 chars), ch7 (error, decisionGates, reviewResults), then collapse ch7
    fireEvent.click(screen.getByRole("button", { name: "展开第 5 章详情" }))
    expect(screen.getByRole("region", { name: "第 5 章详情" }).textContent).toContain("空正文")

    fireEvent.click(screen.getByRole("button", { name: "展开第 6 章详情" }))
    expect(screen.getByRole("region", { name: "第 6 章详情" }).textContent?.endsWith("...")).toBe(true)

    fireEvent.click(screen.getByRole("button", { name: "展开第 7 章详情" }))
    expect(screen.getByTestId("campaign-chapter-error-7").textContent).toContain("输出中断")
    expect(screen.getByTestId("campaign-chapter-gates-7").textContent).toContain("需人工复核")
    expect(screen.getByTestId("campaign-chapter-findings-7").textContent).toContain("建议：修正时间")
    fireEvent.click(screen.getByRole("button", { name: "收起第 7 章详情" }))
    expect(screen.queryByRole("region", { name: "第 7 章详情" })).toBeNull()

    // Retry & Resume buttons
    mocks.runAutonomousDraftCampaign.mockClear()
    fireEvent.click(screen.getByTestId("campaign-retry-chapter-7"))
    await waitFor(() => expect(mocks.runAutonomousDraftCampaign).toHaveBeenCalledWith(expect.objectContaining({ startChapter: 7, chapterCount: 1 })))

    mocks.runAutonomousDraftCampaign.mockClear()
    fireEvent.click(screen.getByTestId("campaign-resume-from-8"))
    await waitFor(() => expect(mocks.runAutonomousDraftCampaign).toHaveBeenCalledWith(expect.objectContaining({ startChapter: 8 })))
  })

  it("exercises cruise mode outcome toasts, cancellation & dialog busy close guard", async () => {
    const onOpenChange = vi.fn()
    render(<CampaignDashboardDialog open={true} onOpenChange={onOpenChange} />)
    await waitFor(() => expect(mocks.getNextChapterNumber).toHaveBeenCalled())

    // 1. Cruise draft mode (without confirm checkbox) -> toast.info
    fireEvent.click(screen.getByLabelText(/开启全自动巡航推进/))
    mocks.runAutonomousDraftCampaign.mockResolvedValueOnce(makeCampaignReport([makeCampaignChapter({ chapterNumber: 5 })]))
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith(expect.stringContaining("巡航草稿模式完成")))

    // 2. Cruise auto-accept with autoAccepted > 0 -> toast.success
    fireEvent.click(screen.getByTestId("campaign-cruise-confirm-auto-accept"))
    mocks.runAutonomousDraftCampaign.mockResolvedValueOnce(
      makeCampaignReport([makeCampaignChapter({ chapterNumber: 5, autoAccepted: true, autoIngested: true })]),
    )
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("全自动巡航完成")))

    // 3. Cruise auto-accept with 0 autoAccepted & allPassed=false -> toast.info
    mocks.runAutonomousDraftCampaign.mockResolvedValueOnce(
      makeCampaignReport([makeCampaignChapter({ chapterNumber: 5, status: "blocked", autoAccepted: false })], { allPassed: false }),
    )
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith(expect.stringContaining("全自动巡航暂停")))

    // 3b. Run error triggers CAMPAIGN_RUN_MESSAGES.errorToast
    mocks.runAutonomousDraftCampaign.mockRejectedValueOnce(new Error("llm timeout"))
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("战役运行异常：llm timeout"))

    // 4. Deferred run -> cancel -> close blocked while busy (Escape triggers handleDialogOpenChange(false)) -> resolve -> close allowed
    let resolveDeferred!: (report: CampaignReport) => void
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(
      (opts: CampaignRunOptions) =>
        new Promise<CampaignReport>((resolve) => {
          opts.onChapterStart?.(5, 1, 3)
          resolveDeferred = resolve
        }),
    )
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    const cancelBtn = await screen.findByRole("button", { name: "终止战役" })
    fireEvent.click(cancelBtn)
    expect(screen.getByRole("button", { name: "正在终止..." })).toBeTruthy()
    // Pressing Escape on Dialog invokes Radix Dialog onOpenChange(false) -> blocked by `if (!nextOpen && isBusy) return`
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    expect(onOpenChange).not.toHaveBeenCalled()
    expect((screen.getByRole("button", { name: "关闭" }) as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      resolveDeferred(makeCampaignReport([], { allPassed: false }))
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "启动战役" })).toBeTruthy())
    const footerCloseBtn = screen
      .getAllByRole("button", { name: "关闭" })
      .find((el) => el.getAttribute("data-slot") !== "dialog-close")
    expect(footerCloseBtn).toBeTruthy()
    fireEvent.click(footerCloseBtn!)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("exercises executeBatchAccept (with/without ingested, 0 accepted, drafts refresh error, rejection) & persisted draft adoption", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const ch5 = makeCampaignChapter({ chapterNumber: 5, draftId: "d-pass" })
      const ch6 = makeCampaignChapter({ chapterNumber: 6, title: "第六章 伴随", draftId: "d-other" })
      const passedPreDraft: ChapterDraft = {
        id: "d-pre",
        chapterName: "第4章",
        content: "前置草稿正文",
        createdAt: 1700000000,
        status: "draft",
        sourceConversationId: "autonomous-campaign:chapter-4",
        adoptionGate: { status: "passed", bodySha256: "b".repeat(64) },
      }
      const passedDraft: ChapterDraft = {
        id: "d-pass",
        chapterName: "第5章",
        content: "正式待采纳草稿",
        createdAt: 1700000001,
        status: "draft",
        sourceConversationId: "autonomous-campaign:chapter-5",
        adoptionGate: { status: "passed", bodySha256: "a".repeat(64) },
      }
      const blockedDraft: ChapterDraft = {
        id: "d-block",
        chapterName: "第6章",
        content: "拦截草稿",
        createdAt: 1700000002,
        status: "draft",
        sourceConversationId: "autonomous-campaign:chapter-6",
        adoptionGate: { status: "blocked" },
      }
      mocks.listChapterDrafts.mockResolvedValue([passedPreDraft, passedDraft, blockedDraft])
      mocks.runAutonomousDraftCampaign.mockResolvedValue(makeCampaignReport([ch5, ch6]))

      const { rerender } = render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => expect(screen.getByTestId("campaign-persisted-draft-d-pre")).toBeTruthy())

      // Adopt a persisted draft while campaignReport is still null (hits `: prev` branch)
      fireEvent.click(screen.getByTestId("campaign-persisted-draft-accept-d-pre"))
      await waitFor(() => expect(screen.queryByTestId("campaign-persisted-draft-d-pre")).toBeNull())

      mocks.listChapterDrafts.mockResolvedValue([passedDraft, blockedDraft])
      fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
      await waitFor(() => expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeTruthy())

      // If project becomes null mid-session, batch accept guards and no-ops cleanly
      mocks.wikiState.project = null
      rerender(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
      fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
      expect(mocks.batchAcceptCampaignDrafts).not.toHaveBeenCalled()
      mocks.wikiState.project = { id: "p1", name: "Novel", path: "/proj/demo" }
      rerender(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => expect(screen.getByTestId("campaign-persisted-draft-accept-d-pass")).toBeTruthy())

      // Batch accept: deferred to exercise `isAccepting` spinner/label, then resolve with 1 accepted, 1 ingested + onProgress + post-accept listChapterDrafts throws
      mocks.listChapterDrafts.mockRejectedValueOnce(new Error("draft list err"))
      let resolveBatch!: (val: { acceptedCount: number; ingestedCount: number; chapterPaths: string[] }) => void
      mocks.batchAcceptCampaignDrafts.mockImplementationOnce(
        (_p: string, _items: unknown, opts: { onProgress?: (c: number, t: number, path: string) => void }) =>
          new Promise((resolve) => {
            opts.onProgress?.(1, 2, "/proj/demo/wiki/chapters/ch5.md")
            resolveBatch = resolve
          }),
      )
      fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
      await waitFor(() => expect(screen.getByText("正在写入正式章节...")).toBeTruthy())
      await act(async () => {
        resolveBatch({ acceptedCount: 1, ingestedCount: 1, chapterPaths: ["/proj/demo/wiki/chapters/ch5.md"] })
      })
      await waitFor(() => expect(screen.getByText(/同步更新设定记忆 1 章/)).toBeTruthy())
      expect(warnSpy).toHaveBeenCalledWith("[Campaign] refresh persisted drafts failed:", "draft list err")

      // Batch accept: 1 accepted, 0 ingested
      mocks.batchAcceptCampaignDrafts.mockResolvedValueOnce({ acceptedCount: 1, ingestedCount: 0, chapterPaths: ["/proj/demo/wiki/chapters/ch5.md"] })
      fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
      await waitFor(() => expect(screen.getByText("已成功验收写入 1 章节。")).toBeTruthy())

      // Batch accept: 0 accepted -> toast.info
      mocks.batchAcceptCampaignDrafts.mockResolvedValueOnce({ acceptedCount: 0, ingestedCount: 0, chapterPaths: [] })
      fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
      await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith("批量验收未落盘任何章节"))

      // Batch accept: throws -> toast.error
      mocks.batchAcceptCampaignDrafts.mockRejectedValueOnce(new Error("batch fail"))
      fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("批量验收失败：batch fail"))

      // Persisted draft accept: rejection first, then deferred success ("正在写入...")
      mocks.acceptChapterDraft.mockRejectedValueOnce(new Error("write denied"))
      fireEvent.click(screen.getByTestId("campaign-persisted-draft-accept-d-pass"))
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("采纳草稿失败：write denied"))

      let resolveAccept!: () => void
      mocks.acceptChapterDraft.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAccept = () => resolve({ formalChapterPath: "/proj/demo/wiki/chapters/chapter-005.md" })
          }),
      )
      fireEvent.click(screen.getByTestId("campaign-persisted-draft-accept-d-pass"))
      await waitFor(() => {
        expect(screen.getByTestId("campaign-persisted-draft-accept-d-pass").textContent).toBe("正在写入...")
      })
      await act(async () => {
        resolveAccept()
      })
      await waitFor(() => {
        expect(screen.queryByTestId("campaign-persisted-draft-d-pass")).toBeNull()
        expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("已采纳草稿"))
      })
    } finally {
      warnSpy.mockRestore()
    }
  })
})


// ════════════════════════════════════════════════════════════════════
// 12. export-center-view.tsx
// ════════════════════════════════════════════════════════════════════

describe("ExportCenterView — helpers, loading/empty/draft states, overwrite, 4 formats, single PDF & openLocation", () => {
  beforeEach(() => {
    resetAllMocks()
    mocks.fileExists.mockResolvedValue(false)
    mocks.openFileLocation.mockResolvedValue(undefined)
    mocks.openProjectFolder.mockResolvedValue(undefined)
    mocks.pickDirectory.mockResolvedValue("D:/picked-default")
  })
  afterEach(() => cleanup())

  it("covers manuscriptExportPath and loadExportCenterSnapshot success/error fallbacks", async () => {
    expect(manuscriptExportPath("/proj", "exports", "novel", "TXT")).toBe("/proj/exports/novel.txt")
    expect(manuscriptExportPath("/proj", "C:\\out\\", "book", "DOCX")).toBe("C:\\out/book.docx")
    expect(manuscriptExportPath("/proj", "/abs/out/", "book", "EPUB")).toBe("/abs/out/book.epub")
    expect(manuscriptExportPath("/proj", "  /\\  ", "   ", "PDF")).toBe("/proj//complete-novel.pdf")
    expect(manuscriptExportPath("/proj", "  \\  ", "   ", "PDF")).toBe("/proj/exports/complete-novel.pdf")

    const snap = {
      finalCount: 2,
      draftCount: 1,
      minChapter: 1,
      maxChapter: 2,
      totalWords: 3000,
      finalChapters: [{ chapterNumber: 1, title: "序幕", path: "wiki/chapters/ch1.md" }],
    }
    mocks.inspectExportableChaptersOverride = async () => snap
    expect(await loadExportCenterSnapshot("/proj")).toEqual(snap)

    mocks.inspectExportableChaptersOverride = async () => {
      throw new Error("fs broken")
    }
    expect(await loadExportCenterSnapshot("/proj")).toEqual({
      finalCount: 0,
      draftCount: 0,
      minChapter: null,
      maxChapter: null,
      totalWords: 0,
      finalChapters: [],
    })
  })

  it("covers empty projectPath, loading cancellation, zero-final/zero-draft, and draft-only toggle", async () => {
    const historyStore: ManuscriptExportHistoryStore = {
      load: vi.fn(async () => []),
      append: vi.fn(async (_p, entry) => [entry]),
    }

    // 1. Empty projectPath
    const { rerender, unmount } = render(<ExportCenterView projectPath="" historyStore={historyStore} />)
    expect(screen.getByTestId("export-center-empty")).toBeTruthy()

    // 2. Loading state + unmount cancellation
    let resolvePending!: (v: unknown) => void
    mocks.inspectExportableChaptersOverride = () =>
      new Promise((resolve) => {
        resolvePending = resolve
      })
    rerender(<ExportCenterView projectPath="/proj/loading" historyStore={historyStore} />)
    expect(screen.getByTestId("export-center-loading")).toBeTruthy()
    unmount()
    resolvePending({ finalCount: 0, draftCount: 0, minChapter: null, maxChapter: null, totalWords: 0, finalChapters: [] })

    // 3. Zero final + zero draft
    mocks.inspectExportableChaptersOverride = async () => ({
      finalCount: 0,
      draftCount: 0,
      minChapter: null,
      maxChapter: null,
      totalWords: 0,
      finalChapters: [],
    })
    const { rerender: rerender2 } = render(<ExportCenterView projectPath="/proj/none" historyStore={historyStore} />)
    await waitFor(() => expect(screen.getByTestId("export-center-no-chapters")).toBeTruthy())
    expect(screen.getByTestId("export-center-no-chapters").textContent).toContain("暂无可导出的已定稿章节")
    expect(screen.queryByTestId("export-single-pdf-card")).toBeNull()

    // 4. Zero final + 2 drafts -> toggling includeDrafts enables export and shows alert
    mocks.inspectExportableChaptersOverride = async () => ({
      finalCount: 0,
      draftCount: 2,
      minChapter: null,
      maxChapter: null,
      totalWords: 0,
      finalChapters: [],
    })
    rerender2(<ExportCenterView projectPath="/proj/drafts" historyStore={historyStore} />)
    await waitFor(() => {
      expect(screen.getByTestId("export-center-no-chapters").textContent).toContain("包含未定稿草稿")
    })
    expect((screen.getByTestId("export-txt-button") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId("export-include-drafts"))
    expect(screen.getByTestId("export-include-drafts-alert")).toBeTruthy()
    expect((screen.getByTestId("export-txt-button") as HTMLButtonElement).disabled).toBe(false)
  })

  it("covers all 4 export formats, range validation, overwrite confirm/cancel/error, pickDirectory, history failures, single PDF & openLocation", async () => {
    const snapshot = {
      finalCount: 2,
      draftCount: 1,
      minChapter: 1,
      maxChapter: 2,
      totalWords: 4500,
      finalChapters: [
        { chapterNumber: 1, title: "第一章 风起", path: "wiki/chapters/ch1.md" },
        { chapterNumber: 2, title: "", path: "/proj/demo/wiki/chapters/ch2.md" },
      ],
    }
    mocks.inspectExportableChaptersOverride = async () => snapshot

    const entries: ManuscriptExportHistoryEntry[] = [
      {
        id: "old-1",
        format: "DOCX",
        path: "/proj/demo/exports/old.docx",
        chapterCount: 2,
        draftCount: 1,
        includeDrafts: true,
        startChapter: 1,
        endChapter: 2,
        success: true,
        message: "ok",
        exportedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "old-2",
        format: "EPUB",
        path: "/proj/demo/exports/fail.epub",
        chapterCount: 0,
        draftCount: 0,
        includeDrafts: false,
        startChapter: null,
        endChapter: null,
        success: false,
        message: "broken",
        exportedAt: "2026-01-02T00:00:00Z",
      },
    ]
    const historyStore: ManuscriptExportHistoryStore = {
      load: vi.fn(async () => [...entries]),
      append: vi.fn(async (_p, entry) => {
        entries.push(entry)
        return [...entries]
      }),
    }

    let resolveTxt!: (val: { exportedPath: string; chapterCount: number; draftCount: number; success: boolean; message: string }) => void
    const exportTxt = vi.fn(
      () =>
        new Promise<{ exportedPath: string; chapterCount: number; draftCount: number; success: boolean; message: string }>((resolve) => {
          resolveTxt = resolve
        }),
    )
    const exportDocx = vi.fn(async () => ({
      exportedPath: "/proj/demo/exports/out.docx",
      chapterCount: 2,
      totalWords: 4500,
      success: true,
      message: "docx ok",
    }))
    const exportEpub = vi
      .fn()
      .mockRejectedValueOnce(new Error("epub crash"))
      .mockResolvedValue({
        exportedPath: "/proj/demo/exports/out.epub",
        chapterCount: 2,
        totalWords: 4500,
        success: true,
        message: "epub ok",
      })
    const exportPdf = vi.fn(async () => ({
      exportedPath: "/proj/demo/exports/out.pdf",
      chapterCount: 2,
      draftCount: 0,
      success: true,
      message: "pdf ok",
    }))
    const fileExistsCustom = vi.fn(async () => false)
    const pickDirCustom = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("E:/custom-out")
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("picker cancelled"))
    const openLocationCustom = vi.fn(async () => undefined)

    const { rerender } = render(
      <ExportCenterView
        projectPath="/proj/demo"
        actions={{ exportTxt, exportDocx, exportEpub, exportPdf }}
        historyStore={historyStore}
        fileExists={fileExistsCustom}
        pickDirectory={pickDirCustom}
        openLocation={openLocationCustom}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("export-center-count").textContent).toBe("2"))

    // Pick directory: returns path, returns null, throws
    fireEvent.click(screen.getByTestId("export-pick-directory"))
    await waitFor(() => expect((screen.getByTestId("export-folder-name") as HTMLInputElement).value).toBe("E:/custom-out"))
    fireEvent.click(screen.getByTestId("export-pick-directory"))
    fireEvent.click(screen.getByTestId("export-pick-directory"))

    // Overwrite confirm: occupied -> folder change clears; occupied via fileExists throw -> cancel; occupied -> confirm
    fileExistsCustom.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("export-docx-button"))
    await waitFor(() => expect(screen.getByTestId("export-overwrite-confirm")).toBeTruthy())
    fireEvent.change(screen.getByTestId("export-folder-name"), { target: { value: "out2" } })
    expect(screen.queryByTestId("export-overwrite-confirm")).toBeNull()

    fileExistsCustom.mockRejectedValueOnce(new Error("stat err"))
    fireEvent.click(screen.getByTestId("export-docx-button"))
    await waitFor(() => expect(screen.getByTestId("export-overwrite-confirm")).toBeTruthy())
    fireEvent.change(screen.getByTestId("export-file-name"), { target: { value: "my-book" } })
    expect(screen.queryByTestId("export-overwrite-confirm")).toBeNull()

    fileExistsCustom.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("export-docx-button"))
    await waitFor(() => expect(screen.getByTestId("export-overwrite-confirm")).toBeTruthy())
    fireEvent.click(screen.getByText("取消"))
    expect(screen.queryByTestId("export-overwrite-confirm")).toBeNull()

    // Range validation (invalid -> error alert, valid -> range mode) + TXT options + includeDrafts
    fireEvent.change(screen.getByTestId("export-start-chapter"), { target: { value: "5" } })
    fireEvent.change(screen.getByTestId("export-end-chapter"), { target: { value: "2" } })
    expect(screen.getByTestId("export-range-error")).toBeTruthy()
    expect((screen.getByTestId("export-docx-button") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId("export-start-chapter"), { target: { value: "1" } })
    fireEvent.change(screen.getByTestId("export-end-chapter"), { target: { value: "0" } }) // non-positive -> null
    fireEvent.click(screen.getByTestId("export-txt-indent"))
    fireEvent.click(screen.getByTestId("export-txt-bom"))
    fireEvent.click(screen.getByTestId("export-include-drafts"))

    // Confirm overwrite for DOCX
    fileExistsCustom.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("export-docx-button"))
    await waitFor(() => expect(screen.getByTestId("export-overwrite-confirm-button")).toBeTruthy())
    fireEvent.click(screen.getByTestId("export-overwrite-confirm-button"))
    await waitFor(() => expect(exportDocx).toHaveBeenCalledTimes(1))

    // TXT deferred -> exporting label -> resolve
    fireEvent.click(screen.getByTestId("export-txt-button"))
    await waitFor(() => expect(screen.getByTestId("export-txt-button").textContent).toContain("正在导出 TXT"))
    await act(async () => {
      resolveTxt({ exportedPath: "/proj/demo/out2/my-book.txt", chapterCount: 2, draftCount: 1, success: true, message: "ok" })
    })
    await waitFor(() => expect(screen.getByTestId("export-txt-button").textContent).toContain("导出 TXT"))

    // EPUB throws + historyStore.append rejects (in-memory fallback), then EPUB succeeds with includeDrafts=false
    ;(historyStore.append as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("append failed"))
    fireEvent.click(screen.getByTestId("export-epub-button"))
    await waitFor(() => expect(exportEpub).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId("export-include-drafts"))
    fireEvent.click(screen.getByTestId("export-epub-button"))
    await waitFor(() => expect(exportEpub).toHaveBeenCalledTimes(2))

    // PDF succeeds
    fireEvent.click(screen.getByTestId("export-pdf-button"))
    await waitFor(() => expect(exportPdf).toHaveBeenCalledTimes(1))

    // Single chapter PDF: select 2nd chapter (absolute path, empty title -> fallback "第 2 章") -> open -> close
    mocks.readFile.mockResolvedValueOnce("---\ntitle: x\n---\n# 标题\n第一段\n\n第二段")
    fireEvent.change(screen.getByTestId("export-single-chapter-select"), { target: { value: "/proj/demo/wiki/chapters/ch2.md" } })
    fireEvent.click(screen.getByTestId("export-single-pdf-button"))
    await waitFor(() => expect(screen.getByTestId("mock-pdf-export-dialog").textContent).toBe("第 2 章|3"))

    // Close modal via Escape key or dialog close button
    const closeDialogBtn = screen.getByRole("button", { name: "关闭" })
    fireEvent.click(closeDialogBtn)

    // Relative path chapter + readFile error -> toast.error
    mocks.readFile.mockRejectedValueOnce(new Error("read denied"))
    fireEvent.change(screen.getByTestId("export-single-chapter-select"), { target: { value: "wiki/chapters/ch1.md" } })
    fireEvent.click(screen.getByTestId("export-single-pdf-button"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("read denied")))

    // Open folder via injected openLocation
    const openBtns = screen.getAllByTestId("export-open-folder-button")
    fireEvent.click(openBtns[0])
    await waitFor(() => expect(openLocationCustom).toHaveBeenCalled())

    // Rerender without openLocation & pickDirectory + rejecting historyStore.load to cover default dynamic pickDirectory & openFileLocation fallback chain
    const failingHistory: ManuscriptExportHistoryStore = {
      load: vi.fn(async () => {
        throw new Error("history corrupt")
      }),
      append: vi.fn(async (_p, entry) => [entry]),
    }
    rerender(
      <ExportCenterView
        projectPath="/proj/demo"
        actions={{ exportDocx, exportEpub }}
        historyStore={failingHistory}
        fileExists={async () => false}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("export-history-empty")).toBeTruthy())

    // Dynamic import("@/lib/platform").pickDirectory
    fireEvent.click(screen.getByTestId("export-pick-directory"))
    await waitFor(() => expect(mocks.pickDirectory).toHaveBeenCalledTimes(1))

    // Export one DOCX so a history row with open-folder button appears
    fireEvent.click(screen.getByTestId("export-docx-button"))
    const defaultOpenBtn = await screen.findByTestId("export-open-folder-button")

    // Default openFileLocation succeeds
    fireEvent.click(defaultOpenBtn)
    await waitFor(() => expect(mocks.openFileLocation).toHaveBeenCalledTimes(1))

    // openFileLocation rejects -> fallback openProjectFolder succeeds
    mocks.openFileLocation.mockRejectedValueOnce(new Error("no finder"))
    fireEvent.click(defaultOpenBtn)
    await waitFor(() => expect(mocks.openProjectFolder).toHaveBeenCalledWith("/proj/demo"))

    // Both reject -> toast.error
    mocks.openFileLocation.mockRejectedValueOnce(new Error("no finder 2"))
    mocks.openProjectFolder.mockRejectedValueOnce(new Error("no folder"))
    fireEvent.click(defaultOpenBtn)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("no folder")))
  })
})

// ════════════════════════════════════════════════════════════════════
// 13. world-library-view.tsx
// ════════════════════════════════════════════════════════════════════

function makeWorldBlueprint(overrides: Partial<WorldBlueprint> = {}): WorldBlueprint {
  return {
    version: "1.0",
    worldType: "东方仙侠",
    layers: {
      axioms: ["灵气守恒"],
      background: ["太古遗脉"],
      magicSystem: ["九境炼气"],
      technology: ["傀儡机关"],
      geography: ["青石镇", "云海"],
      cultures: ["宗门礼制"],
      races: ["人族"],
      religions: ["道统"],
      economy: ["灵石本位"],
      politics: ["三宗鼎立"],
      factions: ["天剑门"],
      history: ["上古劫变"],
      conflicts: ["正魔之争"],
    },
    crossRefs: [{ from: "magicSystem", to: "geography", term: "灵脉" }],
    ...overrides,
  }
}

const sampleSettingProjection: SettingProjection = {
  cast: [
    { name: "林烬", location: "青石镇", status: "active", lastChapter: 5, isAlive: true, relationCount: 1 },
  ],
  edges: [{ from: "林烬", to: "苏青", description: "师兄妹", lastChapter: 5 }],
  charactersWithoutRelations: 0,
}

describe("WorldLibraryView — loaders, error/corrupt/seed/save persistence, editorial sections, target routing & project switching", () => {
  beforeEach(() => resetAllMocks())
  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it("covers loadWorldBlueprintSnapshot and loadRelationshipLibrarySnapshot across all branches", async () => {
    const bp = makeWorldBlueprint()
    mocks.loadWorldBlueprint.mockResolvedValueOnce(bp)
    const loaded = await loadWorldBlueprintSnapshot("/proj/demo")
    expect(loaded?.blueprint.worldType).toBe("东方仙侠")

    mocks.loadWorldBlueprint.mockResolvedValueOnce(null)
    mocks.fileExists.mockResolvedValueOnce(false)
    expect(await loadWorldBlueprintSnapshot("/proj/demo")).toBeNull()

    mocks.loadWorldBlueprint.mockResolvedValueOnce(null)
    mocks.fileExists.mockResolvedValueOnce(true)
    await expect(loadWorldBlueprintSnapshot("/proj/demo")).rejects.toThrow(CORRUPT_BLUEPRINT_ERROR)

    mocks.loadAssetLibrarySnapshot.mockResolvedValueOnce({ present: false })
    expect(await loadRelationshipLibrarySnapshot("/proj/demo")).toBeNull()

    mocks.loadAssetLibrarySnapshot.mockResolvedValueOnce({ present: true })
    mocks.loadAssetLibraryArtifact.mockResolvedValueOnce(null)
    expect(await loadRelationshipLibrarySnapshot("/proj/demo")).toBeNull()

    mocks.loadAssetLibrarySnapshot.mockResolvedValueOnce({ present: true })
    mocks.loadAssetLibraryArtifact.mockResolvedValueOnce({
      entries: [{ from: "林烬", to: "苏青", kind: "ally", strength: 8, note: "同门" }],
    })
    expect(await loadRelationshipLibrarySnapshot("/proj/demo")).toEqual({
      entries: [{ from: "林烬", to: "苏青", kind: "ally", strength: 8, note: "同门" }],
    })

    mocks.loadAssetLibrarySnapshot.mockResolvedValueOnce({ present: true })
    mocks.loadAssetLibraryArtifact.mockResolvedValueOnce({})
    expect(await loadRelationshipLibrarySnapshot("/proj/demo")).toEqual({ entries: [] })
  })

  it("covers no-project, loading, non-corrupt retry, corrupt reset flow, empty seed create, justSaved timer, concurrent save & saveError", async () => {
    // 1. No project
    mocks.wikiState.project = null
    const emptySettingLoader = vi.fn(async () => ({ cast: [], edges: [], charactersWithoutRelations: 0 }))
    const nullRelLoader = vi.fn(async () => null)
    const { rerender } = render(
      <WorldLibraryView loader={async () => null} settingLoader={emptySettingLoader} relationshipLoader={nullRelLoader} />,
    )
    expect(screen.getByTestId("world-library-no-project")).toBeTruthy()

    // 2. Loading -> Non-corrupt error -> retry -> Corrupt error -> request/cancel/confirm reset
    mocks.wikiState.project = { id: "p1", name: "Novel", path: "/proj/demo" }
    let resolveFirstLoad!: (v: WorldBlueprintSnapshot | null) => void
    const loader = vi
      .fn<(p: string) => Promise<WorldBlueprintSnapshot | null>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstLoad = resolve
          }),
      )
      .mockRejectedValueOnce(new Error(CORRUPT_BLUEPRINT_ERROR))
    const saver = vi.fn<(p: string, bp: WorldBlueprint) => Promise<void>>().mockResolvedValue(undefined)

    rerender(
      <WorldLibraryView
        loader={loader}
        settingLoader={emptySettingLoader}
        relationshipLoader={nullRelLoader}
        saver={saver}
      />,
    )
    expect(screen.getByTestId("world-library-loading")).toBeTruthy()
    await act(async () => {
      resolveFirstLoad(null)
    })
    await waitFor(() => expect(screen.getByTestId("mock-world-empty-card")).toBeTruthy())

    // Trigger save failure via emptyCard.onCreateSeed
    saver.mockRejectedValueOnce(new Error("save disk err"))
    await act(async () => {
      await (mocks.worldCaptured.emptyCard?.onCreateSeed as (w: string, m: "seed" | "empty") => Promise<void>)("仙侠", "empty")
    })
    expect(mocks.worldCaptured.emptyCard?.saveError).toBe("save disk err")

    // Trigger corrupt error by changing loader reference
    const errLoader = vi
      .fn<(p: string) => Promise<WorldBlueprintSnapshot | null>>()
      .mockRejectedValueOnce(new Error("temporary io"))
      .mockRejectedValueOnce(new Error(CORRUPT_BLUEPRINT_ERROR))
    rerender(
      <WorldLibraryView
        loader={errLoader}
        settingLoader={emptySettingLoader}
        relationshipLoader={nullRelLoader}
        saver={saver}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("mock-world-error-panel")).toBeTruthy())
    expect(mocks.worldCaptured.errorPanel?.isCorrupt).toBe(false)

    // Retry -> now hits CORRUPT_BLUEPRINT_ERROR
    act(() => {
      ;(mocks.worldCaptured.errorPanel?.onRetry as () => void)()
    })
    await waitFor(() => expect(mocks.worldCaptured.errorPanel?.isCorrupt).toBe(true))

    // Confirm before request is a no-op
    await act(async () => {
      await (mocks.worldCaptured.errorPanel?.onConfirmCorruptReset as () => Promise<void>)()
    })
    expect(saver).toHaveBeenCalledTimes(1)

    // Request -> cancel -> request -> confirm
    act(() => {
      ;(mocks.worldCaptured.errorPanel?.onRequestCorruptReset as () => void)()
    })
    expect(mocks.worldCaptured.errorPanel?.resetConfirmPending).toBe(true)
    act(() => {
      ;(mocks.worldCaptured.errorPanel?.onCancelCorruptReset as () => void)()
    })
    expect(mocks.worldCaptured.errorPanel?.resetConfirmPending).toBe(false)
    act(() => {
      ;(mocks.worldCaptured.errorPanel?.onRequestCorruptReset as () => void)()
    })

    // Use fake timers to cover the 2400ms justSaved timer + concurrent save guard
    vi.useFakeTimers()
    let resolveSlowSave!: () => void
    saver.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSlowSave = resolve
        }),
    )
    const pSave = (mocks.worldCaptured.errorPanel?.onConfirmCorruptReset as () => Promise<void>)()
    // Second concurrent save call is ignored while savingRef is true
    const concurrent = (mocks.worldCaptured.errorPanel?.onConfirmCorruptReset as () => Promise<void>)()
    await act(async () => {
      await concurrent
      resolveSlowSave()
      await pSave
    })
    expect(screen.getByTestId("world-library-saved-toast")).toBeTruthy()
    act(() => {
      vi.advanceTimersByTime(2500)
    })
    expect(screen.queryByTestId("world-library-saved-toast")).toBeNull()

    // Rerender with bumped dataVersion from self-save -> loader must NOT be re-invoked (self-save skip)
    const callsBeforeSelfBump = errLoader.mock.calls.length
    rerender(
      <WorldLibraryView
        loader={errLoader}
        settingLoader={emptySettingLoader}
        relationshipLoader={nullRelLoader}
        saver={saver}
      />,
    )
    expect(errLoader.mock.calls.length).toBe(callsBeforeSelfBump)
  })

  it("covers complete/incomplete overview pills, all focused sections, worldLibraryTarget routing, right rail, setting/rel errors & project switch/unmount guards", async () => {
    const completeSnap: WorldBlueprintSnapshot = {
      blueprint: makeWorldBlueprint(),
      validation: { verdict: "complete", findings: [] },
    }
    const incompleteSnap: WorldBlueprintSnapshot = {
      blueprint: makeWorldBlueprint({ crossRefs: [] }),
      validation: {
        verdict: "incomplete",
        findings: [
          { severity: "error", code: "missing_layer", layer: "axioms", message: "缺公理" },
          { severity: "warn", code: "empty_layer", layer: "economy", message: "经济单薄" },
        ],
      },
    }
    const loader = vi.fn(async () => completeSnap)
    const settingLoader = vi.fn(async () => sampleSettingProjection)
    const relLoader = vi.fn(async () => ({
      entries: [{ from: "林烬", to: "苏青", kind: "ally", strength: 9 }],
    }))
    const saver = vi.fn<(p: string, bp: WorldBlueprint) => Promise<void>>(async () => undefined)

    const { rerender, unmount } = render(
      <WorldLibraryView
        loader={loader}
        settingLoader={settingLoader}
        relationshipLoader={relLoader}
        saver={saver}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-summary")).toBeTruthy())
    expect(screen.getByTestId("world-library-verdict").textContent).toBe("novel.worldLibrary.verdictComplete")
    await waitFor(() => expect(screen.getByTestId("mock-world-topology")).toBeTruthy())

    // Exercise all overview pill buttons & back-to-overview
    fireEvent.click(screen.getByTestId("world-library-open-all-layers-btn"))
    expect(screen.getByTestId("mock-world-layers-table")).toBeTruthy()
    expect(screen.getByTestId("mock-world-findings")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-back-overview-btn"))

    fireEvent.click(screen.getByTestId("world-library-overview-axioms-pill"))
    expect(screen.getByTestId("mock-world-constitution")).toBeTruthy()
    expect(screen.getByTestId("mock-world-power")).toBeTruthy()
    // Invoke onBookRulesSaved -> calls bumpDataVersion
    ;(mocks.worldCaptured.constitution?.onBookRulesSaved as () => void)()
    expect(mocks.wikiState.bumpDataVersion).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("world-library-back-overview-btn"))

    fireEvent.click(screen.getByTestId("world-library-overview-power-pill"))
    expect(screen.getByTestId("mock-world-constitution")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-back-overview-btn"))

    fireEvent.click(screen.getByTestId("world-library-overview-locations-pill"))
    expect(screen.getByTestId("mock-world-geo")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-back-overview-btn"))

    fireEvent.click(screen.getByTestId("world-library-overview-budget-pill"))
    expect(screen.getByTestId("mock-world-layers-table")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-back-overview-btn"))

    fireEvent.click(screen.getByText(/overviewRelationsSummary/))
    await waitFor(() => expect(screen.getByTestId("mock-char-relation")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-open-workstation-btn"))
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("soul", { soulTab: "workstation" })

    // CrossRefs onJumpToLayer: valid layer & unknown layer fallback ("all-layers")
    act(() => {
      ;(mocks.worldCaptured.crossRefs?.onJumpToLayer as (layer: WorldLayer) => void)("history")
    })
    expect(screen.getByTestId("mock-world-history")).toBeTruthy()
    act(() => {
      ;(mocks.worldCaptured.crossRefs?.onJumpToLayer as (layer: WorldLayer) => void)("magicSystem")
    })
    expect(screen.getByTestId("mock-world-constitution")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-back-overview-btn"))

    fireEvent.click(screen.getByText(/overviewFindingsSummary/))
    expect(screen.getByTestId("mock-world-findings")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-back-overview-btn"))

    // Right rail quick callbacks
    ;(mocks.worldCaptured.rightRail?.onOpenStateLedger as () => void)()
    ;(mocks.worldCaptured.rightRail?.onOpenStoryChronicle as () => void)()
    ;(mocks.worldCaptured.rightRail?.onOpenCanonEditor as () => void)()
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("stateLedger")
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("storyChronicle")
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("canonEditor")

    // worldLibraryTarget routing: sectionId, valid layerKey, invalid layerKey -> "all-layers"
    mocks.wikiState.worldLibraryTarget = { sectionId: "history-conflict" }
    rerender(<WorldLibraryView loader={loader} settingLoader={settingLoader} relationshipLoader={relLoader} saver={saver} />)
    expect(screen.getByTestId("mock-world-history")).toBeTruthy()

    mocks.wikiState.worldLibraryTarget = { layerKey: "geography" }
    rerender(<WorldLibraryView loader={loader} settingLoader={settingLoader} relationshipLoader={relLoader} saver={saver} />)
    expect(screen.getByTestId("mock-world-geo")).toBeTruthy()

    mocks.wikiState.worldLibraryTarget = { layerKey: "nonexistent-layer" }
    rerender(<WorldLibraryView loader={loader} settingLoader={settingLoader} relationshipLoader={relLoader} saver={saver} />)
    expect(screen.getByTestId("mock-world-layers-table")).toBeTruthy()

    // Left nav click + right rail onQuickSeed (with failing saver to render world-library-save-error)
    saver.mockRejectedValueOnce(new Error("quick seed fail"))
    await act(async () => {
      ;(mocks.worldCaptured.rightRail?.onQuickSeed as () => void)()
    })
    await waitFor(() => expect(screen.getByTestId("world-library-save-error")).toBeTruthy())

    // Switch project + navigateWithReturn=undefined + incomplete snapshot + settingLoader/relLoader rejecting
    mocks.wikiState.project = { id: "p2", name: "Novel 2", path: "/proj/second" }
    mocks.wikiState.navigateWithReturn = undefined
    const loader2 = vi.fn(async () => incompleteSnap)
    const failingSetting = vi.fn(async () => {
      throw new Error("setting read err")
    })
    const failingRel = vi.fn(async () => {
      throw new Error("rel read err")
    })
    rerender(
      <WorldLibraryView
        loader={loader2}
        settingLoader={failingSetting}
        relationshipLoader={failingRel}
        saver={saver}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-verdict").textContent).toBe("novel.worldLibrary.verdictIncomplete"))
    fireEvent.click(screen.getByTestId("world-library-nav-people-relations"))
    expect(screen.queryByTestId("world-library-open-workstation-btn")).toBeNull()
    act(() => {
      ;(mocks.worldCaptured.crossRefs?.onJumpToLayer as (layer: WorldLayer) => void)("nonexistent" as WorldLayer)
    })
    expect(screen.getByTestId("mock-world-layers-table")).toBeTruthy()

    // Project switch mid-save (resolve after switch) & unmount mid-save (reject after unmount)
    let resolveMidSave!: () => void
    saver.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveMidSave = resolve
        }),
    )
    const pMid = (mocks.worldCaptured.summaryEditor?.onSaveWorldType as (t: string) => Promise<boolean>)("科幻")
    mocks.wikiState.project = { id: "p3", name: "Novel 3", path: "/proj/third" }
    rerender(
      <WorldLibraryView
        loader={loader2}
        settingLoader={settingLoader}
        relationshipLoader={relLoader}
        saver={saver}
      />,
    )
    await act(async () => {
      resolveMidSave()
      expect(await pMid).toBe(false)
    })

    await waitFor(() => expect(screen.getByTestId("world-library-summary")).toBeTruthy())
    let rejectUnmountSave!: (e: Error) => void
    saver.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectUnmountSave = reject
        }),
    )
    const pUnmount = (mocks.worldCaptured.summaryEditor?.onSaveWorldType as (t: string) => Promise<boolean>)("奇幻")
    unmount()
    await act(async () => {
      rejectUnmountSave(new Error("late err"))
      expect(await pUnmount).toBe(false)
    })
  })
})
