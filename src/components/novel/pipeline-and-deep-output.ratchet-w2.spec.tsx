// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup, renderHook } from "@testing-library/react"
import type { TFunction } from "i18next"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { DeepChapterGenerationResult } from "@/lib/novel/chapter"
import type { TraceEntry } from "@/lib/novel/control-plane"
import type { RunEvent } from "@/lib/novel/pipeline"
import { useModuleHeatStore } from "@/stores/module-heat-store"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import { useWikiStore } from "@/stores/wiki-store"

expect.extend(jestDomMatchers)

const novelMocks = vi.hoisted(() => ({
  loadRunEventLedgerStore: vi.fn(),
  loadTraceSnapshot: vi.fn(),
  buildStageJournalRuntime: vi.fn(),
  resolveDeepChapterRunner: vi.fn(),
  writeDraft: vi.fn(),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    writeDraft: (...args: unknown[]) => novelMocks.writeDraft(...args),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadTraceSnapshot: (...args: unknown[]) => novelMocks.loadTraceSnapshot(...args),
    resolveDeepChapterRunner: (...args: unknown[]) => novelMocks.resolveDeepChapterRunner(...args),
  }
})
vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    loadRunEventLedgerStore: (...args: unknown[]) => novelMocks.loadRunEventLedgerStore(...args),
    buildStageJournalRuntime: (...args: unknown[]) => novelMocks.buildStageJournalRuntime(...args),
  }
})

vi.mock("./pipeline-motion-panel", () => ({
  PipelineMotionPanel: ({
    input,
    focusedStage,
    onClearFocus,
    onJumpToHeatmap,
  }: {
    input: { events: readonly RunEvent[]; traceEntries: readonly TraceEntry[] }
    focusedStage: string | null
    onClearFocus: () => void
    onJumpToHeatmap: (stageId: string) => void
  }) => (
    <div
      data-testid="mock-pipeline-motion-panel"
      data-events={input.events.length}
      data-entries={input.traceEntries.length}
      data-focus={focusedStage ?? ""}
    >
      <button type="button" data-testid="mock-clear-focus" onClick={onClearFocus}>
        clear
      </button>
      <button type="button" data-testid="mock-jump-heatmap" onClick={() => onJumpToHeatmap("drafting")}>
        jump
      </button>
    </div>
  ),
}))

import { PipelineMotionView } from "./pipeline-motion-view"
import { useMainControlDeepOutput, type UseMainControlDeepOutputParams } from "./use-main-control-deep-output"

const mockT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeDeepOutput(content = "深章正文内容"): DeepChapterGenerationResult {
  return {
    finalContent: content,
    partial: false,
    stages: [],
    decisionGates: {
      overall: "pass",
      consistency: { status: "passed", verdict: "pass", findings: [] },
      anti_ai: { status: "passed", verdict: "pass", findings: [] },
      quality: { status: "passed", verdict: "pass", findings: [] },
    },
    finalConsistencyReviewed: true,
  } as unknown as DeepChapterGenerationResult
}

describe("PipelineMotionView ratchet w2", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useModuleHeatStore.getState().setFocusStage("planning")
    useWikiStore.getState().setActiveView("wiki")
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it("handles empty projectPath with/without traceEntries, fixed ledgerEvents without traceEntries, and focus/heatmap callbacks", async () => {
    const sampleTrace: TraceEntry[] = [
      {
        id: "t1",
        toolName: "read_file",
        status: "ok",
        at: 1,
        summary: "ok",
      } as unknown as TraceEntry,
    ]

    // 1. Empty projectPath without traceEntries
    const { rerender } = render(<PipelineMotionView projectPath="" />)
    const panel = await screen.findByTestId("mock-pipeline-motion-panel")
    expect(panel).toHaveAttribute("data-events", "0")
    expect(panel).toHaveAttribute("data-entries", "0")

    // Trigger onClearFocus and onJumpToHeatmap
    fireEvent.click(screen.getByTestId("mock-clear-focus"))
    expect(useModuleHeatStore.getState().focusStage).toBeNull()

    fireEvent.click(screen.getByTestId("mock-jump-heatmap"))
    expect(useModuleHeatStore.getState().focusStage).toBe("drafting")
    expect(useWikiStore.getState().activeView).toBe("moduleHeatmap")

    // 2. Empty projectPath WITH traceEntries
    rerender(<PipelineMotionView projectPath="" traceEntries={sampleTrace} />)
    await waitFor(() => {
      expect(screen.getByTestId("mock-pipeline-motion-panel")).toHaveAttribute("data-entries", "1")
    })

    // 3. Fixed ledgerEvents WITH traceEntries undefined
    rerender(<PipelineMotionView projectPath="/proj" ledgerEvents={[]} />)
    await waitFor(() => {
      expect(screen.getByTestId("mock-pipeline-motion-panel")).toHaveAttribute("data-events", "0")
    })
  })

  it("falls back to empty entries when loadTraceSnapshot returns null and reports error on streak >= 2", async () => {
    vi.useFakeTimers()
    novelMocks.loadRunEventLedgerStore
      .mockRejectedValueOnce(new Error("fail-1"))
      .mockRejectedValueOnce(new Error("fail-2"))
      .mockResolvedValueOnce({ events: [] })
    novelMocks.loadTraceSnapshot.mockResolvedValue(null)

    render(<PipelineMotionView projectPath="C:/proj-poll" pollMs={50} />)

    // First tick fails (first = true, streak = 1)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId("motion-load-error").textContent).toContain("fail-1")

    // Second tick fails (first = false, hasDataRef = false, streak = 2 -> hits streak >= 2 branch)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60)
    })
    expect(screen.getByTestId("motion-load-error").textContent).toContain("fail-2")

    // Third tick succeeds with null snapshot -> hits snapshot?.snapshot?.entries ?? []
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60)
    })
    expect(screen.queryByTestId("motion-load-error")).not.toBeInTheDocument()
    expect(screen.getByTestId("mock-pipeline-motion-panel")).toHaveAttribute("data-entries", "0")
  })
})

describe("useMainControlDeepOutput ratchet w2", () => {
  const originalClipboard = navigator.clipboard

  beforeEach(() => {
    vi.clearAllMocks()
    useMainControlRuntimeStore.getState().syncProject("")
    useMainControlRuntimeStore.getState().syncProject("C:/proj-deep")
  })

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    })
    cleanup()
  })

  function makeParams(
    overrides: Partial<UseMainControlDeepOutputParams> = {},
  ): UseMainControlDeepOutputParams {
    const projectPath = overrides.projectPath ?? "C:/proj-deep"
    return {
      bumpDataVersion: vi.fn(),
      busyApprovalCallId: null,
      currentChapterNumber: 5,
      deepChapterNumber: undefined,
      deepOutput: null,
      deepRunning: false,
      deepSavedDraftId: null,
      deepSavingDraft: false,
      goal: "写第五章",
      goalRef: { current: "写第五章" },
      llmConfig: useWikiStore.getState().llmConfig,
      mountedRef: { current: true },
      novelConfig: useWikiStore.getState().novelConfig,
      projectPath,
      projectPathRef: { current: projectPath },
      running: false,
      setCancelledAt: vi.fn(),
      setDeepCopyNote: vi.fn(),
      setDeepGatesOpen: vi.fn(),
      setDeepSaveNote: vi.fn(),
      setDeepSavingDraft: vi.fn(),
      setError: vi.fn(),
      t: mockT,
      ...overrides,
    }
  }

  it("handles empty draft id, stale save result, manual save early returns, and chapter fallback", async () => {
    const out = makeDeepOutput("正文A")
    const ctrl = new AbortController()
    useMainControlRuntimeStore.getState().beginDeepRun({
      projectPath: "C:/proj-deep",
      chapterNumber: undefined,
      controller: ctrl,
      startedAt: 1,
    })
    useMainControlRuntimeStore.getState().finishDeepRunSuccess(ctrl, out)

    // 1. handleSaveDeepOutputToDrafts early return when !deepOutput
    const emptyParams = makeParams({ deepOutput: null })
    const { result: emptyHook } = renderHook(() => useMainControlDeepOutput(emptyParams))
    await act(async () => {
      await emptyHook.current.handleSaveDeepOutputToDrafts()
      await emptyHook.current.handleCopyDeepOutput()
    })
    expect(novelMocks.writeDraft).not.toHaveBeenCalled()

    // 2. writeDraft returns empty id -> hits else branch L125-128 and targetChapter fallback L303
    novelMocks.writeDraft.mockResolvedValueOnce({ id: "" })
    const params = makeParams({
      deepOutput: out,
      deepChapterNumber: undefined,
      currentChapterNumber: 7,
    })
    const { result } = renderHook(() => useMainControlDeepOutput(params))
    await act(async () => {
      await result.current.handleSaveDeepOutputToDrafts()
    })
    expect(params.setDeepSaveNote).toHaveBeenCalledWith(
      expect.objectContaining({ isError: true }),
    )

    // 3. writeDraft resolves after unmount -> canApplyResult() false hits L121#1
    const saveDef = deferred<{ id: string }>()
    novelMocks.writeDraft.mockReturnValueOnce(saveDef.promise)
    const mountedRef = { current: true }
    const staleParams = makeParams({ deepOutput: out, mountedRef })
    const { result: staleHook } = renderHook(() => useMainControlDeepOutput(staleParams))
    const p = staleHook.current.handleSaveDeepOutputToDrafts()
    mountedRef.current = false
    await act(async () => {
      saveDef.resolve({ id: "draft-late" })
      await p
    })
    expect(staleParams.bumpDataVersion).not.toHaveBeenCalled()
  })

  it("handles startDeepChapter with undefined stageJournal and post-finish auto-save skipped when output was replaced", async () => {
    const out = makeDeepOutput("新深章")
    novelMocks.buildStageJournalRuntime.mockReturnValue(undefined)
    novelMocks.resolveDeepChapterRunner.mockResolvedValue(async () => {
      // Simulate output already saved or replaced before finish check
      useMainControlRuntimeStore.getState().syncProject("C:/other-proj")
      return out
    })

    const params = makeParams()
    const { result } = renderHook(() => useMainControlDeepOutput(params))
    await act(async () => {
      await result.current.startDeepChapter()
    })
    // writeDraft skipped because postFinishState.deepOutput !== out (hits L198#1)
    expect(novelMocks.writeDraft).not.toHaveBeenCalled()
  })

  it("handles handleCopyDeepOutput success-after-unmount and clipboard rejection (active & stale)", async () => {
    const out = makeDeepOutput("可复制正文")
    const ctrl = new AbortController()
    useMainControlRuntimeStore.getState().beginDeepRun({
      projectPath: "C:/proj-deep",
      chapterNumber: 1,
      controller: ctrl,
      startedAt: 1,
    })
    useMainControlRuntimeStore.getState().finishDeepRunSuccess(ctrl, out)

    // 1. Success after unmount -> hits L248#1
    const copyOkDef = deferred<void>()
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(() => copyOkDef.promise) },
      configurable: true,
    })
    const mountedRef1 = { current: true }
    const params1 = makeParams({ deepOutput: out, mountedRef: mountedRef1 })
    const { result: hook1 } = renderHook(() => useMainControlDeepOutput(params1))
    const p1 = hook1.current.handleCopyDeepOutput()
    mountedRef1.current = false
    await act(async () => {
      copyOkDef.resolve()
      await p1
    })
    expect(params1.setDeepCopyNote).toHaveBeenCalledTimes(1) // only initial null

    // 2. Reject while mounted & matching -> hits L256#0, L261
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("clipboard denied")) },
      configurable: true,
    })
    const params2 = makeParams({ deepOutput: out })
    const { result: hook2 } = renderHook(() => useMainControlDeepOutput(params2))
    await act(async () => {
      await hook2.current.handleCopyDeepOutput()
    })
    expect(params2.setDeepCopyNote).toHaveBeenLastCalledWith(
      expect.stringContaining("clipboard denied"),
    )

    // 3. Reject after projectPath changes -> hits L256#1 & L258
    const copyErrDef = deferred<void>()
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(() => copyErrDef.promise) },
      configurable: true,
    })
    const projectPathRef = { current: "C:/proj-deep" }
    const params3 = makeParams({ deepOutput: out, projectPathRef })
    const { result: hook3 } = renderHook(() => useMainControlDeepOutput(params3))
    const p3 = hook3.current.handleCopyDeepOutput()
    projectPathRef.current = "C:/proj-switched"
    await act(async () => {
      copyErrDef.reject(new Error("stale err"))
      await p3
    })
    expect(params3.setDeepCopyNote).toHaveBeenCalledTimes(1)
  })
})
