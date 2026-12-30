// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  act,
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  waitFor,
} from "@/test-helpers/component-test-utils"
import type { ChapterDraft, MainControlStep } from "@/lib/novel/control-plane"
import type { ForeshadowingStore } from "@/lib/novel/memory"
import type { ChapterDraftDockAdoptAndIngest } from "./chapter-draft-dock"
import type { PreviewPanelAdoptionStart, PreviewPanelWriteGate } from "./preview-panel"
import { getChapterWriteCoordinator, resetChapterWriteCoordinator } from "./preview-panel-helpers"
import { clearMainControlTabHandoff } from "@/components/novel/main-control-handoff"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"

interface CapturedDockProps {
  onAdopted?: (path: string) => void
  onRunInlineGenerate?: (goal: string) => Promise<{ ok: boolean; message: string }>
  onRunInlineGateReview?: (draft: ChapterDraft) => Promise<{
    passed: boolean
    status: string
    summary: string
  }>
  onApprovePendingWrite?: (step: MainControlStep) => Promise<{ ok: boolean; message: string }>
  onRejectPendingWrite?: (step: MainControlStep) => Promise<{ ok: boolean; message: string }>
  adoptAndIngest?: ChapterDraftDockAdoptAndIngest
  pendingApprovals?: MainControlStep[]
}

const mocks = vi.hoisted(() => {
  const wikiState: {
    chatExpanded: boolean
    chatDockPosition: "bottom" | "right"
    project: { path: string } | null
    novelConfig: { preWriteGateMode: "warn"; enableUserMcpTools?: boolean }
    llmConfig: { provider: string; model: string }
    novelMode: boolean
    aiWorkflowMode: "standard"
    offlineMode: boolean
    focusMode: boolean
    setFocusMode: (v: boolean) => void
    setActiveView: (v: string) => void
    setActiveSettingsCategory: (c: string) => void
    setSelectedFile: (p: string | null) => void
    fileTree: Array<{ name: string; path: string; is_dir: boolean }>
    setFileTree: (tree: Array<{ name: string; path: string; is_dir: boolean }>) => void
    selectedFile: string | null
    fileContent: string
    dataVersion: number
    bumpDataVersion: () => void
    finalChapterSave: null
  } = {
    chatExpanded: false,
    chatDockPosition: "bottom",
    project: { path: "C:/novels/demo" },
    novelConfig: { preWriteGateMode: "warn" },
    llmConfig: { provider: "openai", model: "gpt-test" },
    novelMode: true,
    aiWorkflowMode: "standard",
    offlineMode: false,
    focusMode: false,
    setFocusMode: vi.fn((v: boolean) => {
      wikiState.focusMode = v
    }),
    setActiveView: vi.fn(),
    setActiveSettingsCategory: vi.fn(),
    setSelectedFile: vi.fn(),
    fileTree: [],
    setFileTree: vi.fn((tree) => {
      wikiState.fileTree = tree
    }),
    selectedFile: null,
    fileContent: "",
    dataVersion: 0,
    bumpDataVersion: vi.fn(() => {
      wikiState.dataVersion += 1
    }),
    finalChapterSave: null,
  }
  return {
    wikiState,
    t: vi.fn((key: string) => key),
    registerGate: true,
    capturedDock: {} as CapturedDockProps,
    capturedSplitters: new Map<string, (pos: { clientX: number; clientY: number }) => number | null>(),
  }
})

const gateMock = vi.hoisted(() => ({
  begin: vi.fn(
    async (_path: string, _owner?: object): Promise<PreviewPanelAdoptionStart> => ({
      status: "idle",
      lease: null,
    }),
  ),
  abort: vi.fn(),
}))

const fsMocks = vi.hoisted(() => ({
  fileExists: vi.fn(async (_path: string) => true),
  getFileModifiedTime: vi.fn(async (_path: string) => 0),
  listDirectory: vi.fn(async () => [] as Array<{ name: string; path: string; is_dir: boolean }>),
}))

const novelMocks = vi.hoisted(() => ({
  loadForeshadowingTracker: vi.fn(async (): Promise<ForeshadowingStore> => {
    throw new Error("skip")
  }),
  resolveWikiPath: vi.fn(async (projectPath: string) => `${projectPath}/wiki`),
  acceptDraftAndIngest: vi.fn(),
  createMainControlAcceptSeam: vi.fn(),
  runMainControlAgent: vi.fn(),
  createMainControlQualityDeps: vi.fn(),
  resolveDeepChapterRunner: vi.fn(),
  rerunMainControlGates: vi.fn(),
}))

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

vi.mock("./preview-panel", () => ({
  PreviewPanel: ({ writeGateRef }: { writeGateRef?: { current: PreviewPanelWriteGate | null } }) => {
    if (writeGateRef) {
      writeGateRef.current = mocks.registerGate ? gateMock : null
    }
    return <div data-testid="preview-panel">preview</div>
  },
}))

vi.mock("@/components/ui/resize-splitter", () => ({
  ResizeSplitter: ({
    orientation,
    resolveDragValue,
  }: {
    orientation: "vertical" | "horizontal"
    resolveDragValue: (pos: { clientX: number; clientY: number }) => number | null
  }) => {
    mocks.capturedSplitters.set(orientation, resolveDragValue)
    return <div data-testid={`splitter-${orientation}`} />
  },
}))

vi.mock("./chapter-draft-dock", () => ({
  ChapterDraftDock: (props: CapturedDockProps) => {
    mocks.capturedDock = props
    return (
      <div
        data-testid="chapter-draft-dock"
        data-pending-count={String(props.pendingApprovals?.length ?? 0)}
      >
        dock
      </div>
    )
  },
}))

vi.mock("@/components/chat/chat-panel", () => ({
  ChatPanel: () => <div data-testid="chat-panel">chat</div>,
}))

vi.mock("@/components/novel/export-center-view", () => ({
  ExportCenterView: () => <div data-testid="export-center-view" />,
}))

vi.mock("@/components/novel/foreshadowing-panel", () => ({
  ForeshadowingPanel: () => <div data-testid="foreshadowing-panel" />,
}))

vi.mock("@/components/sources/sources-view", () => ({
  SourcesView: () => <div data-testid="sources-view" />,
}))

vi.mock("@/components/search/search-view", () => ({
  SearchView: () => <div data-testid="search-view" />,
}))

vi.mock("@/components/novel/antigravity-snapshot-ingest-dialog", () => ({
  AntigravitySnapshotIngestDialog: () => null,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: fsMocks.fileExists,
    getFileModifiedTime: fsMocks.getFileModifiedTime,
    listDirectory: fsMocks.listDirectory,
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    resolveWikiPath: novelMocks.resolveWikiPath,
    createMainControlAcceptSeam: novelMocks.createMainControlAcceptSeam,
    runMainControlAgent: novelMocks.runMainControlAgent,
    createMainControlQualityDeps: novelMocks.createMainControlQualityDeps,
    resolveDeepChapterRunner: novelMocks.resolveDeepChapterRunner,
    rerunMainControlGates: novelMocks.rerunMainControlGates,
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: novelMocks.loadForeshadowingTracker,
  }
})
vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    acceptDraftAndIngest: novelMocks.acceptDraftAndIngest,
  }
})

import { WritingWorkspace } from "./writing-workspace"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const sampleDraft: ChapterDraft = {
  id: "d-cov",
  chapterName: "第02章",
  content: "正文",
  createdAt: 1,
  status: "draft",
}

const step1: MainControlStep = {
  callId: "c1",
  name: "write_chapter",
  params: { chapterNumber: 2 },
  status: "approval_required",
  preview: "写入第2章",
  at: 1,
}

const step2: MainControlStep = {
  callId: "c2",
  name: "write_chapter",
  params: { chapterNumber: 3 },
  status: "approval_required",
  preview: "写入第3章",
  at: 2,
}

async function openDraftsDock() {
  const utils = render(<WritingWorkspace />)
  fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
  await screen.findByTestId("chapter-draft-dock")
  return utils
}

beforeEach(() => {
  setupDomGlobals()
  resetChapterWriteCoordinator()
  clearMainControlTabHandoff()
  useAntigravityAcpStore.getState().reset()
  mocks.registerGate = true
  mocks.capturedDock = {}
  mocks.capturedSplitters.clear()
  mocks.wikiState.chatExpanded = false
  mocks.wikiState.chatDockPosition = "bottom"
  mocks.wikiState.project = { path: "C:/novels/demo" }
  mocks.wikiState.novelConfig = { preWriteGateMode: "warn" }
  mocks.wikiState.novelMode = true
  mocks.wikiState.offlineMode = false
  mocks.wikiState.focusMode = false
  mocks.wikiState.selectedFile = null
  mocks.wikiState.fileTree = []
  mocks.wikiState.fileContent = ""
  mocks.wikiState.dataVersion = 0
  vi.clearAllMocks()
  novelMocks.loadForeshadowingTracker.mockRejectedValue(new Error("skip"))
  novelMocks.resolveWikiPath.mockImplementation(async (p: string) => `${p}/wiki`)
  novelMocks.createMainControlQualityDeps.mockReturnValue({
    scoreChapter: vi.fn(),
    reviseChapter: vi.fn(),
  })
  novelMocks.resolveDeepChapterRunner.mockResolvedValue(undefined)
  novelMocks.runMainControlAgent.mockResolvedValue({
    ok: true,
    finalText: "",
    steps: [],
    drafts: [],
    roundsUsed: 0,
  })
  novelMocks.rerunMainControlGates.mockResolvedValue({ overall: "pass" })
  novelMocks.acceptDraftAndIngest.mockImplementation(
    async (input: { formalChapterPath: string; accept: (path: string) => Promise<void> }) => {
      await input.accept(input.formalChapterPath)
      return { formalChapterPath: input.formalChapterPath, ingest: "skipped-config" }
    },
  )
  novelMocks.createMainControlAcceptSeam.mockImplementation(() => async () => {})
  gateMock.begin.mockResolvedValue({ status: "idle", lease: null })
  gateMock.abort.mockReset()
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  clearMainControlTabHandoff()
  localStorage.clear()
})

describe("WritingWorkspace coverage", () => {
  it("returns null from bottom/right resize resolvers once containerRef is detached", async () => {
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    const rBottom = render(<WritingWorkspace />)
    const bottomResolver = mocks.capturedSplitters.get("horizontal")!
    rBottom.unmount()
    expect(bottomResolver({ clientX: 0, clientY: 100 })).toBeNull()

    mocks.wikiState.chatDockPosition = "right"
    const rRight = render(<WritingWorkspace />)
    const rightResolver = mocks.capturedSplitters.get("vertical")!
    rRight.unmount()
    expect(rightResolver({ clientX: 100, clientY: 0 })).toBeNull()
  })

  it("covers inline generate empty-goal fallbacks, novelMode=false, error throws, stale aborts, and empty projectPath guard", async () => {
    mocks.wikiState.selectedFile = "C:/novels/demo/wiki/chapters/ch01.md"
    mocks.wikiState.fileContent = "# 第一章 起风\n\n正文"
    mocks.wikiState.novelMode = false
    const { rerender, unmount } = await openDraftsDock()

    // Empty custom goal with selectedFile + novelMode=false
    await act(async () => {
      await mocks.capturedDock.onRunInlineGenerate?.("   ")
    })
    expect(novelMocks.resolveDeepChapterRunner).not.toHaveBeenCalled()
    expect(novelMocks.runMainControlAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        goal: expect.stringContaining("第一章 起风"),
        runDeepChapterGeneration: undefined,
      }),
    )

    // Empty custom goal without selectedFile + agent rejection while active
    mocks.wikiState.selectedFile = null
    mocks.wikiState.novelMode = true
    rerender(<WritingWorkspace />)
    novelMocks.runMainControlAgent.mockRejectedValueOnce(new Error("agent crashed"))
    let errRes: { ok: boolean; message: string } | undefined
    await act(async () => {
      errRes = await mocks.capturedDock.onRunInlineGenerate?.("")
    })
    expect(errRes?.ok).toBe(false)
    expect(errRes?.message).toContain("agent crashed")

    // Stale after resolveWikiPath (second call aborts first)
    const wikiDef = deferred<string>()
    novelMocks.resolveWikiPath.mockReturnValueOnce(wikiDef.promise)
    const pWiki = mocks.capturedDock.onRunInlineGenerate!("g1")
    const pSecond = mocks.capturedDock.onRunInlineGenerate!("g2")
    wikiDef.resolve("C:/novels/demo/wiki")
    const [rWiki] = await Promise.all([pWiki, pSecond])
    expect(rWiki.ok).toBe(false)

    // Stale after resolveDeepChapterRunner
    const runnerDef = deferred<undefined>()
    novelMocks.resolveDeepChapterRunner.mockReturnValueOnce(runnerDef.promise)
    const pRunner = mocks.capturedDock.onRunInlineGenerate!("g3")
    await waitFor(() => expect(novelMocks.resolveDeepChapterRunner).toHaveBeenCalled())
    const pRunner2 = mocks.capturedDock.onRunInlineGenerate!("g4")
    runnerDef.resolve(undefined)
    const [rRunner] = await Promise.all([pRunner, pRunner2])
    expect(rRunner.ok).toBe(false)

    // Stale after runMainControlAgent resolves
    const agentResDef = deferred<{ ok: boolean; finalText: string; steps: MainControlStep[]; drafts: ChapterDraft[]; roundsUsed: number }>()
    novelMocks.runMainControlAgent.mockReturnValueOnce(agentResDef.promise)
    const pAgentRes = mocks.capturedDock.onRunInlineGenerate!("g5")
    await waitFor(() => expect(novelMocks.runMainControlAgent).toHaveBeenCalled())
    const pAgentRes2 = mocks.capturedDock.onRunInlineGenerate!("g6")
    agentResDef.resolve({ ok: true, finalText: "", steps: [], drafts: [], roundsUsed: 1 })
    const [rAgentRes] = await Promise.all([pAgentRes, pAgentRes2])
    expect(rAgentRes.ok).toBe(false)

    // Stale after runMainControlAgent rejects
    const agentRejDef = deferred<never>()
    novelMocks.runMainControlAgent.mockReturnValueOnce(agentRejDef.promise)
    const pAgentRej = mocks.capturedDock.onRunInlineGenerate!("g7")
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const pAgentRej2 = mocks.capturedDock.onRunInlineGenerate!("g8")
    agentRejDef.reject(new Error("aborted err"))
    const [rAgentRej] = await Promise.all([pAgentRej, pAgentRej2])
    expect(rAgentRej.ok).toBe(false)

    // Switch project to null while dock remains mounted -> exercises !projectPath guards
    mocks.wikiState.project = null
    rerender(<WritingWorkspace />)
    const noProjGen = await mocks.capturedDock.onRunInlineGenerate!("x")
    expect(noProjGen.ok).toBe(false)
    const noProjGate = await mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    expect(noProjGate.passed).toBe(false)

    // handleDockAdoptedPath with empty projectPath skips tree refresh
    mocks.capturedDock.onAdopted?.("/mock/no-project.md")
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith("/mock/no-project.md")

    // handleDockAdoptedPath after unmount returns early
    const savedOnAdopted = mocks.capturedDock.onAdopted!
    mocks.wikiState.setSelectedFile = vi.fn()
    unmount()
    savedOnAdopted("/mock/after-unmount.md")
    expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()
  })

  it("covers inline approve & reject pending write unavailable, failed, error, stale abort, and project-switch paths", async () => {
    const { rerender } = await openDraftsDock()

    // Unavailable when no pending approval handlers exist
    const unavailApp = await mocks.capturedDock.onApprovePendingWrite!(step1)
    expect(unavailApp.ok).toBe(false)
    const unavailRej = await mocks.capturedDock.onRejectPendingWrite!(step1)
    expect(unavailRej.ok).toBe(false)

    const approveToolCall = vi.fn()
    const rejectToolCall = vi.fn()
    novelMocks.runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "",
      steps: [step1, step2],
      drafts: [],
      roundsUsed: 1,
      approveToolCall,
      rejectToolCall,
    })

    await act(async () => {
      await mocks.capturedDock.onRunInlineGenerate!("plan")
    })
    expect(screen.getByTestId("chapter-draft-dock").getAttribute("data-pending-count")).toBe("2")

    // 1) approve fails with no step and no error -> fallback message, keeps pending
    approveToolCall.mockResolvedValueOnce({ approved: false })
    const f1 = await mocks.capturedDock.onApprovePendingWrite!(step1)
    expect(f1.ok).toBe(false)

    // 2) approve fails with step still approval_required -> keeps pending
    approveToolCall.mockResolvedValueOnce({ approved: false, step: step1 })
    const f2 = await mocks.capturedDock.onApprovePendingWrite!(step1)
    expect(f2.ok).toBe(false)

    // 3) approve fails with step transitioned to failed + explicit error -> removes step1
    approveToolCall.mockResolvedValueOnce({
      approved: false,
      error: "权限不足",
      step: { ...step1, status: "failed" },
    })
    let f3: { ok: boolean; message: string } | undefined
    await act(async () => {
      f3 = await mocks.capturedDock.onApprovePendingWrite!(step1)
    })
    expect(f3).toEqual({ ok: false, message: "权限不足" })
    expect(screen.getByTestId("chapter-draft-dock").getAttribute("data-pending-count")).toBe("1")

    // 4) approve throws while valid -> formatted error
    approveToolCall.mockRejectedValueOnce(new Error("write denied"))
    const f4 = await mocks.capturedDock.onApprovePendingWrite!(step2)
    expect(f4.ok).toBe(false)
    expect(f4.message).toContain("write denied")

    // 5) concurrent approve aborts earlier approve -> hits isInvalid, controller mismatch, curr !== step.callId
    const appDef1 = deferred<{ approved: boolean }>()
    const appDef2 = deferred<{ approved: boolean }>()
    approveToolCall.mockReturnValueOnce(appDef1.promise).mockReturnValueOnce(appDef2.promise)
    const pA1 = mocks.capturedDock.onApprovePendingWrite!(step1)
    const pA2 = mocks.capturedDock.onApprovePendingWrite!(step2)
    await act(async () => {
      appDef1.resolve({ approved: true })
      await pA1
    })
    await act(async () => {
      appDef2.reject(new Error("late second"))
      await pA2
    })

    // 6) reject returns false -> unavailable
    rejectToolCall.mockReturnValueOnce(false)
    const rFalse = await mocks.capturedDock.onRejectPendingWrite!(step2)
    expect(rFalse.ok).toBe(false)

    // 7) reject throws -> formatted error
    rejectToolCall.mockImplementationOnce(() => {
      throw new Error("reject err")
    })
    const rThrow = await mocks.capturedDock.onRejectPendingWrite!(step2)
    expect(rThrow.ok).toBe(false)
    expect(rThrow.message).toContain("reject err")

    // 8) reject synchronously initiates another approve -> curr !== step.callId branch in reject finally
    const appDuringRej = deferred<{ approved: boolean }>()
    approveToolCall.mockReturnValueOnce(appDuringRej.promise)
    let nestedApprovePromise!: Promise<{ ok: boolean; message: string }>
    rejectToolCall.mockImplementationOnce(() => {
      nestedApprovePromise = mocks.capturedDock.onApprovePendingWrite!(step2)
      return true
    })
    await act(async () => {
      const rNested = await mocks.capturedDock.onRejectPendingWrite!(step1)
      expect(rNested.ok).toBe(true)
    })

    // Switch project while nested approve is still pending -> hits reject isInvalid + activeProjectPath mismatch in finally
    mocks.wikiState.project = { path: "C:/novels/other" }
    rerender(<WritingWorkspace />)
    await act(async () => {
      appDuringRej.reject(new Error("switched project"))
      const nestedOut = await nestedApprovePromise
      expect(nestedOut.ok).toBe(false)
    })

    // 9) reject where project switches synchronously during rejectToolCall -> hits L279 stale + L288 false branch
    const rejectSwitch = vi.fn(() => {
      mocks.wikiState.project = { path: "C:/novels/third" }
      rerender(<WritingWorkspace />)
      return true
    })
    novelMocks.runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "",
      steps: [step1],
      drafts: [],
      roundsUsed: 1,
      approveToolCall,
      rejectToolCall: rejectSwitch,
    })
    await act(async () => {
      await mocks.capturedDock.onRunInlineGenerate!("re-plan")
    })
    // Run outside outer act() so RTL rerender() commits synchronously inside rejectToolCall
    const rSwitched = await mocks.capturedDock.onRejectPendingWrite!(step1)
    expect(rSwitched.ok).toBe(false)
  })

  it("covers inline gate review overall fallback branches (pass/fail/warn) and stale resolve/reject", async () => {
    await openDraftsDock()

    novelMocks.rerunMainControlGates.mockResolvedValueOnce({ overall: "pass" })
    const gPass = await mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    expect(gPass).toMatchObject({ passed: true, status: "passed" })

    novelMocks.rerunMainControlGates.mockResolvedValueOnce({ overall: "fail" })
    const gFail = await mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    expect(gFail).toMatchObject({ passed: false, status: "blocked" })

    novelMocks.rerunMainControlGates.mockResolvedValueOnce({ overall: "warn" })
    const gWarn = await mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    expect(gWarn).toMatchObject({ passed: false, status: "manual_review" })

    // Pre-import stale abort (second call synchronously aborts first before rerunMainControlGates)
    const pSync1 = mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    const pSync2 = mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    const [rSync1] = await Promise.all([pSync1, pSync2])
    expect(rSync1.passed).toBe(false)

    // Stale resolve aborted by second gate run (wait until p1 enters rerunMainControlGates)
    const callsBeforeD1 = novelMocks.rerunMainControlGates.mock.calls.length
    const d1 = deferred<{ overall: "pass" }>()
    novelMocks.rerunMainControlGates.mockReturnValueOnce(d1.promise)
    const p1 = mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    await waitFor(() => {
      expect(novelMocks.rerunMainControlGates).toHaveBeenCalledTimes(callsBeforeD1 + 1)
    })
    const p2 = mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    d1.resolve({ overall: "pass" })
    const [r1] = await Promise.all([p1, p2])
    expect(r1.passed).toBe(false)

    // Stale reject aborted by second gate run (wait until p3 awaits d2.promise so rejection is observed)
    const callsBeforeD2 = novelMocks.rerunMainControlGates.mock.calls.length
    const d2 = deferred<never>()
    novelMocks.rerunMainControlGates.mockReturnValueOnce(d2.promise)
    const p3 = mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    await waitFor(() => {
      expect(novelMocks.rerunMainControlGates).toHaveBeenCalledTimes(callsBeforeD2 + 1)
    })
    const p4 = mocks.capturedDock.onRunInlineGateReview!(sampleDraft)
    d2.reject(new Error("aborted gate"))
    const [r3] = await Promise.all([p3, p4])
    expect(r3.passed).toBe(false)
  })

  it("covers draft adoption without chapterName, without preview gate, with pre-acquired lease, with busy coordinator, and unmounted completion", async () => {
    // 1) Without registered preview gate & without chapterName/chapterNumber
    mocks.registerGate = false
    const r1 = await openDraftsDock()
    await act(async () => {
      await mocks.capturedDock.adoptAndIngest!({
        projectPath: "C:/novels/demo",
        draftId: "d-noname",
        formalChapterPath: "/mock/ch-noname.md",
      })
    })
    expect(novelMocks.acceptDraftAndIngest).toHaveBeenLastCalledWith(
      expect.not.objectContaining({
        chapterName: expect.anything(),
        chapterNumber: expect.anything(),
      }),
    )

    // 2) Coordinator already holds an active adoption on same path -> begin.ok === false throws busy error
    const coord = getChapterWriteCoordinator()
    const blockerOwner = {}
    const held = coord.beginAdoption("/mock/busy.md", blockerOwner)
    expect(held.ok).toBe(true)
    await expect(
      mocks.capturedDock.adoptAndIngest!({
        projectPath: "C:/novels/demo",
        draftId: "d-busy",
        formalChapterPath: "/mock/busy.md",
      }),
    ).rejects.toThrow("该章节还有一次采纳正在落盘，请稍后重试")
    if (!held.ok || !held.lease) throw new Error("expected held adoption lease")
    coord.releaseAdoption(held.lease)
    r1.unmount()

    // 3) Gate returns a pre-acquired lease -> skips coordinator.beginAdoption
    mocks.registerGate = true
    const preOwner = {}
    gateMock.begin.mockImplementationOnce(async (path: string) => {
      const begun = coord.beginAdoption(path, preOwner)
      return { status: "idle", lease: begun.ok ? begun.lease : null }
    })
    const r2 = await openDraftsDock()
    await act(async () => {
      await mocks.capturedDock.adoptAndIngest!({
        projectPath: "C:/novels/demo",
        draftId: "d-lease",
        chapterName: "第03章",
        formalChapterPath: "/mock/pre-lease.md",
      })
    })

    // 4) Unmount before accept seam finishes -> skips onChapterAdopted while still calling onAcceptSettled
    const seamDef = deferred<void>()
    novelMocks.createMainControlAcceptSeam.mockImplementationOnce(() => () => seamDef.promise)
    const onAcceptSettled = vi.fn()
    const adoptPromise = mocks.capturedDock.adoptAndIngest!({
      projectPath: "C:/novels/demo",
      draftId: "d-unmount",
      formalChapterPath: "/mock/unmount.md",
      onAcceptSettled,
    })
    await waitFor(() => expect(novelMocks.createMainControlAcceptSeam).toHaveBeenCalled())
    r2.unmount()
    seamDef.resolve(undefined)
    await adoptPromise
    expect(onAcceptSettled).toHaveBeenCalledTimes(1)
  })
})
