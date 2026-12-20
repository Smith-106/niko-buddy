// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => {
  const wikiState = {
    project: { id: "p1", name: "Novel", path: "/proj-a" } as { id: string; name: string; path: string } | null,
    selectedFile: null as string | null,
    fileTree: undefined as Array<{ name: string; path: string; is_dir: boolean }> | undefined,
    llmConfig: { provider: "openai", model: "gpt-test", apiKey: "k", baseUrl: "" },
    novelConfig: {
      chapterTargetChars: 3000,
      enableProjectLifecycleTools: false,
      enableAntigravitySubagentTool: false,
      enableUserMcpTools: false,
    } as Record<string, unknown>,
    novelMode: true,
    offlineMode: false,
    aiWorkflowMode: "standard",
    setNovelConfig: vi.fn() as ((patch: Record<string, unknown>) => void) | undefined,
    setActiveView: vi.fn(),
    setActiveSettingsCategory: vi.fn(),
    setSelectedFile: vi.fn(),
    setFileTree: vi.fn(),
    bumpDataVersion: vi.fn(),
  }
  const acpState = {
    setComposerText: vi.fn(),
  }
  return {
    wikiState,
    acpState,
    persistNovelConfigPatch: vi.fn(),
    invalidateChapterCache: vi.fn(),
    refreshAdoptedProjectFileTree: vi.fn(async () => {}),
    onDraftAdoptedRef: { current: null as ((path: string) => void) | null },
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: unknown) => unknown) => selector(mocks.wikiState),
      { getState: () => mocks.wikiState },
    ),
  }
})

vi.mock("@/stores/antigravity-acp-store", () => ({
  useAntigravityAcpStore: {
    getState: () => mocks.acpState,
  },
}))

vi.mock("@/lib/project-activation", () => ({
  refreshAdoptedProjectFileTree: mocks.refreshAdoptedProjectFileTree,
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    invalidateChapterCache: mocks.invalidateChapterCache,
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    persistNovelConfigPatch: (...args: unknown[]) => mocks.persistNovelConfigPatch(...args),
    loadTraceSnapshot: vi.fn(async () => null),
  }
})

vi.mock("./main-control-settings-block", () => ({
  MainControlSettingsBlock: () => <div data-testid="mock-mc-settings" />,
}))

vi.mock("./main-control-jobs-strip", () => ({
  MainControlJobsStrip: () => <div data-testid="mock-mc-jobs" />,
}))

vi.mock("./pipeline-motion-view", () => ({
  PipelineMotionView: () => <div data-testid="mock-mc-motion" />,
}))

vi.mock("./antigravity-snapshot-ingest-dialog", () => ({
  AntigravitySnapshotIngestDialog: ({
    onPrefillPrompt,
    onCommitted,
  }: {
    onPrefillPrompt: (prompt: string) => void
    onCommitted: () => void
  }) => (
    <div data-testid="mock-snapshot-dialog">
      <button type="button" data-testid="mock-snapshot-prefill" onClick={() => onPrefillPrompt("填充快照提示词")}>
        prefill
      </button>
      <button type="button" data-testid="mock-snapshot-commit" onClick={onCommitted}>
        commit
      </button>
    </div>
  ),
}))

vi.mock("./main-control-run-panels", () => ({
  MainControlRunPanels: ({
    handleDraftAdopted,
  }: {
    handleDraftAdopted: (formalPath: string) => void
  }) => {
    mocks.onDraftAdoptedRef.current = handleDraftAdopted
    return (
      <button
        type="button"
        data-testid="mock-trigger-adopt"
        onClick={() => handleDraftAdopted("/proj-a/wiki/chapters/ch01.md")}
      >
        adopt
      </button>
    )
  },
}))

import { setMainControlGoalHandoff } from "./main-control-handoff"
import { MainControlView } from "./main-control-view"

describe("MainControlView ratchet w2", () => {
  beforeEach(() => {
    setupDomGlobals({ scrollTo: true })
    vi.clearAllMocks()
    mocks.wikiState.project = { id: "p1", name: "Novel", path: "/proj-a" }
    mocks.wikiState.fileTree = undefined
    mocks.wikiState.setNovelConfig = vi.fn()
    mocks.onDraftAdoptedRef.current = null
    mocks.persistNovelConfigPatch.mockImplementation(
      async (input: { patch: Record<string, unknown>; apply: (p: Record<string, unknown>) => void }) => {
        input.apply(input.patch)
      },
    )
  })

  afterEach(() => {
    cleanup()
  })

  it("covers AntigravitySnapshotIngestDialog callbacks (L716-721), controlled opt-in props (L111, L123), undefined fileTree (L178), and goalSource transition (L892)", async () => {
    setMainControlGoalHandoff("写第1章")
    render(
      <MainControlView
        enableProjectLifecycleTools={true}
        enableUserMcpTools={true}
      />,
    )

    // Snapshot ingest dialog callbacks
    fireEvent.click(screen.getByTestId("mock-snapshot-prefill"))
    expect(mocks.acpState.setComposerText).toHaveBeenCalledWith("填充快照提示词")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("antigravityAcp")

    fireEvent.click(screen.getByTestId("mock-snapshot-commit"))
    expect(mocks.wikiState.bumpDataVersion).toHaveBeenCalledTimes(1)

    // Edit goal input when goalSource starts as "chapter-draft-handoff" -> transitions to "user-input" (L892#0)
    const goalInput = screen.getByTestId("main-control-goal")
    fireEvent.change(goalInput, { target: { value: "手动改写的目标" } })
    expect(goalInput).toHaveValue("手动改写的目标")
  })

  it("covers empty-project persistOptInFlag branches (L86, L89, L90, L95, L98), switchedProject without switchedBetweenProjects (L396#1), and handleDraftAdopted guards (L571, L574)", async () => {
    // 1. Mount with project = null, toggle opt-in while setNovelConfig exists -> hits L86#1, L90#1, L95#1, L98#1
    mocks.wikiState.project = null
    const { rerender, unmount } = render(<MainControlView />)

    // Click lifecycle toggle -> queues persistOptInFlag with project=null
    const lifecycleCheckbox = screen.getByTestId("main-control-project-lifecycle-toggle")
    fireEvent.click(lifecycleCheckbox)
    await waitFor(() => {
      expect(mocks.persistNovelConfigPatch).toHaveBeenCalledTimes(1)
    })

    // Trigger handleDraftAdopted while projectPath is "" -> hits L574 (if (!targetRoot) return)
    fireEvent.click(screen.getByTestId("mock-trigger-adopt"))
    expect(mocks.invalidateChapterCache).not.toHaveBeenCalled()

    // Now set setNovelConfig to undefined before next queued persist runs -> hits L89
    const antigravityCheckbox = screen.getByTestId("main-control-antigravity-subagent-toggle")
    mocks.persistNovelConfigPatch.mockImplementationOnce(async () => {
      mocks.wikiState.setNovelConfig = undefined
    })
    fireEvent.click(lifecycleCheckbox)
    fireEvent.click(antigravityCheckbox)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // Switch project from null ("") -> "/proj-b": switchedProject=true, switchedBetweenProjects=false -> hits L396#1
    mocks.wikiState.project = { id: "p2", name: "Book2", path: "/proj-b" }
    rerender(<MainControlView />)

    // Capture handleDraftAdopted, unmount, then invoke -> hits L571 (if (!mountedRef.current) return)
    const adoptFn = mocks.onDraftAdoptedRef.current
    unmount()
    adoptFn?.("/proj-b/wiki/chapters/ch02.md")
    expect(mocks.invalidateChapterCache).not.toHaveBeenCalled()
  })
})
