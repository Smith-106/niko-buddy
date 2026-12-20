// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"

const mockAcceptDraftAndIngest = vi.fn()
const mockCreateMainControlAcceptSeam = vi.fn()
const mockListChapterDrafts = vi.fn()
const mockLoadNovelSessionStatus = vi.fn()
const mockBeginAdoption = vi.fn()
const mockRunAdoption = vi.fn()
const mockReleaseAdoption = vi.fn()
const mockReleaseOwnedAdoptions = vi.fn()
let capturedAdoptAndIngest: ((input: Record<string, unknown>) => Promise<unknown>) | null = null
let capturedOnAdopted: ((path: string) => void) | null = null

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mockListChapterDrafts(...args),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    createMainControlAcceptSeam: (...args: unknown[]) => mockCreateMainControlAcceptSeam(...args),
    loadNovelSessionStatus: (...args: unknown[]) => mockLoadNovelSessionStatus(...args),
  }
})
vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    acceptDraftAndIngest: (...args: unknown[]) => mockAcceptDraftAndIngest(...args),
  }
})

vi.mock("@/components/layout/preview-panel-helpers", () => ({
  getChapterWriteCoordinator: () => ({
    beginAdoption: (...args: unknown[]) => mockBeginAdoption(...args),
    runAdoption: (...args: unknown[]) => mockRunAdoption(...args),
    releaseAdoption: (...args: unknown[]) => mockReleaseAdoption(...args),
    releaseOwnedAdoptions: (...args: unknown[]) => mockReleaseOwnedAdoptions(...args),
  }),
}))

vi.mock("@/components/layout/chapter-draft-dock", () => ({
  ChapterDraftDock: ({
    adoptAndIngest,
    onAdopted,
  }: {
    adoptAndIngest?: (input: Record<string, unknown>) => Promise<unknown>
    onAdopted?: (path: string) => void
  }) => {
    capturedAdoptAndIngest = adoptAndIngest ?? null
    capturedOnAdopted = onAdopted ?? null
    return <div data-testid="mock-chapter-draft-dock" />
  },
}))

import { AntigravityAcpDraftDrawer } from "./antigravity-acp-draft-drawer"
import { AntigravityAcpSlotBar } from "./antigravity-acp-slot-bar"
import { AcpPromptComposer } from "./antigravity-acp-transcript-sections"

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

beforeEach(() => {
  vi.clearAllMocks()
  capturedAdoptAndIngest = null
  capturedOnAdopted = null
  useAntigravityAcpStore.getState().reset()
  useWikiStore.setState({
    project: { path: "C:/book", name: "book" } as never,
    selectedFile: "chapters/ch01.md",
    fileContent: "Chapter 1 body",
    novelConfig: {} as never,
    llmConfig: {} as never,
  })
  mockListChapterDrafts.mockResolvedValue([])
  mockLoadNovelSessionStatus.mockResolvedValue(null)
  mockCreateMainControlAcceptSeam.mockReturnValue(vi.fn().mockResolvedValue(undefined))
  mockBeginAdoption.mockReturnValue({ ok: true, lease: { id: "lease-1" }, admittedTail: Promise.resolve() })
  mockRunAdoption.mockImplementation((_lease: unknown, fn: () => Promise<unknown>) => fn())
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("AntigravityAcpDraftDrawer zero-key adoption & lease error coverage", () => {
  it("covers skipped-no-model zero-key closure banner, prefill, dismiss, busy lease error, and runAdoption error", async () => {
    const onPrefillFixPrompt = vi.fn()
    const onAdopted = vi.fn()

    const { rerender, unmount } = render(
      <AntigravityAcpDraftDrawer
        open={false}
        onClose={vi.fn()}
        projectPath="C:/book"
        selectedFile="chapters/ch01.md"
        onOpenMainControlDrafts={vi.fn()}
        onPrefillFixPrompt={onPrefillFixPrompt}
        onAdopted={onAdopted}
      />,
    )
    expect(screen.queryByTestId("acp-draft-drawer")).toBeNull()

    rerender(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/book"
        selectedFile="chapters/ch01.md"
        onOpenMainControlDrafts={vi.fn()}
        onPrefillFixPrompt={onPrefillFixPrompt}
        onAdopted={onAdopted}
      />,
    )
    expect(screen.getByTestId("acp-draft-drawer")).toBeTruthy()
    expect(capturedAdoptAndIngest).toBeTypeOf("function")

    // 1. skipped-no-model path triggers zero-key memory closure banner
    mockAcceptDraftAndIngest.mockImplementationOnce(async (opts: { accept: (p: string) => Promise<void>; formalChapterPath: string }) => {
      await opts.accept(opts.formalChapterPath)
      return { ingest: "skipped-no-model", formalChapterPath: opts.formalChapterPath }
    })
    const onAcceptSettled = vi.fn()
    await act(async () => {
      await capturedAdoptAndIngest?.({
        projectPath: "C:/book",
        formalChapterPath: "C:/book/chapters/ch05.md",
        draftId: "d5",
        chapterName: "第5章",
        expectedDraftContent: "body",
        onAcceptSettled,
      })
    })
    expect(onAcceptSettled).toHaveBeenCalledTimes(1)
    expect(mockReleaseAdoption).toHaveBeenCalled()

    await waitFor(() => expect(screen.getByTestId("acp-draft-drawer-zero-key-snapshot-btn")).toBeTruthy())
    fireEvent.click(screen.getByTestId("acp-draft-drawer-zero-key-snapshot-btn"))
    expect(onPrefillFixPrompt).toHaveBeenCalledWith(expect.stringContaining("ch05.md"))

    // Dismiss zero-key banner
    const dismissBtn = screen
      .getByTestId("acp-draft-drawer-zero-key-memory-closure")
      .querySelector("button[aria-label]")
    if (dismissBtn) fireEvent.click(dismissBtn)

    // 2. normal ingest clears banner
    mockAcceptDraftAndIngest.mockResolvedValueOnce({ ingest: "completed", formalChapterPath: "C:/book/chapters/ch06.md" })
    await act(async () => {
      await capturedAdoptAndIngest?.({
        projectPath: "C:/book",
        formalChapterPath: "C:/book/chapters/ch06.md",
        draftId: "d6",
        chapterNumber: 6,
      })
    })

    // 3. busy lease error (!begin.ok)
    mockBeginAdoption.mockReturnValueOnce({ ok: false, lease: null, admittedTail: Promise.resolve() })
    mockAcceptDraftAndIngest.mockImplementationOnce(async (opts: { accept: (p: string) => Promise<void>; formalChapterPath: string }) => {
      await opts.accept(opts.formalChapterPath)
      return { ingest: "completed", formalChapterPath: opts.formalChapterPath }
    })
    await expect(
      capturedAdoptAndIngest?.({
        projectPath: "C:/book",
        formalChapterPath: "C:/book/chapters/ch07.md",
        draftId: "d7",
      }),
    ).rejects.toThrow()

    // 4. runAdoption throw releases lease
    mockRunAdoption.mockRejectedValueOnce(new Error("write failed"))
    mockAcceptDraftAndIngest.mockImplementationOnce(async (opts: { accept: (p: string) => Promise<void>; formalChapterPath: string }) => {
      await opts.accept(opts.formalChapterPath)
      return { ingest: "completed", formalChapterPath: opts.formalChapterPath }
    })
    await expect(
      capturedAdoptAndIngest?.({
        projectPath: "C:/book",
        formalChapterPath: "C:/book/chapters/ch08.md",
        draftId: "d8",
      }),
    ).rejects.toThrow("write failed")

    // 5. handleAdopted callback
    act(() => {
      capturedOnAdopted?.("C:/book/chapters/ch08.md")
    })
    expect(onAdopted).toHaveBeenCalledWith("C:/book/chapters/ch08.md")

    unmount()
    expect(mockReleaseOwnedAdoptions).toHaveBeenCalled()
  })
})

describe("AntigravityAcpSlotBar & AcpPromptComposer full branch coverage", () => {
  it("covers all handoff buttons, keyboard arrow navigation, and background permission alerts in SlotBar", () => {
    const onSwitchSlot = vi.fn()
    const onHandOffToReviewer = vi.fn()
    const onHandOffReviewerToWriter = vi.fn()
    const onHandOffArchitectToWriter = vi.fn()
    const onPrepareParallelAudit = vi.fn()
    const slots = useAntigravityAcpStore.getState().slots
    slots.reviewer.transcript = [{ id: "r1", role: "assistant", text: "Review done", createdAt: 1 }]
    slots.architect.transcript = [{ id: "a1", role: "assistant", text: "Blueprint done", createdAt: 1 }]
    slots.reviewer.pendingPermissions = [{ requestId: "p1", title: "Read", options: [] } as never]

    const { rerender } = render(
      <AntigravityAcpSlotBar
        activeSlot="writer"
        slots={slots}
        connected={true}
        busy={false}
        workspaceReady={true}
        hasRecentDraftWrite={true}
        onSwitchSlot={onSwitchSlot}
        onHandOffToReviewer={onHandOffToReviewer}
        onHandOffReviewerToWriter={onHandOffReviewerToWriter}
        onHandOffArchitectToWriter={onHandOffArchitectToWriter}
        onPrepareParallelAudit={onPrepareParallelAudit}
      />,
    )

    fireEvent.click(screen.getByTestId("acp-handoff-reviewer-slot-btn"))
    expect(onHandOffToReviewer).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("acp-handoff-parallel-audit-btn"))
    expect(onPrepareParallelAudit).toHaveBeenCalledTimes(1)

    // Keyboard navigation on tablist
    const writerTab = screen.getByTestId("acp-slot-tab-writer")
    fireEvent.keyDown(writerTab, { key: "ArrowRight" })
    fireEvent.keyDown(writerTab, { key: "ArrowLeft" })
    fireEvent.keyDown(writerTab, { key: "Home" })
    fireEvent.keyDown(writerTab, { key: "End" })
    expect(onSwitchSlot).toHaveBeenCalled()

    rerender(
      <AntigravityAcpSlotBar
        activeSlot="reviewer"
        slots={slots}
        connected={true}
        busy={false}
        workspaceReady={true}
        hasRecentDraftWrite={false}
        onSwitchSlot={onSwitchSlot}
        onHandOffToReviewer={onHandOffToReviewer}
        onHandOffReviewerToWriter={onHandOffReviewerToWriter}
        onHandOffArchitectToWriter={onHandOffArchitectToWriter}
        onPrepareParallelAudit={onPrepareParallelAudit}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-handoff-writer-revision-btn"))
    expect(onHandOffReviewerToWriter).toHaveBeenCalledTimes(1)

    rerender(
      <AntigravityAcpSlotBar
        activeSlot="architect"
        slots={slots}
        connected={true}
        busy={false}
        workspaceReady={true}
        hasRecentDraftWrite={false}
        onSwitchSlot={onSwitchSlot}
        onHandOffToReviewer={onHandOffToReviewer}
        onHandOffReviewerToWriter={onHandOffReviewerToWriter}
        onHandOffArchitectToWriter={onHandOffArchitectToWriter}
        onPrepareParallelAudit={onPrepareParallelAudit}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-handoff-architect-to-writer-btn"))
    expect(onHandOffArchitectToWriter).toHaveBeenCalledTimes(1)
  })

  it("covers AcpPromptComposer context checkboxes, truncated badge, Ctrl+Enter send, cancel, and /compact command", () => {
    const handleSend = vi.fn().mockResolvedValue(undefined)
    const handleCancel = vi.fn().mockResolvedValue(undefined)
    const setAttachContext = vi.fn()
    const setAttachContextMode = vi.fn()
    const setComposerText = vi.fn()
    const handleSelectQuickActionPrompt = vi.fn()

    const { rerender } = render(
      <AcpPromptComposer
        activeProfile="writer-sub"
        activeSessionId="s1"
        attachContext={true}
        attachContextMode="selected_file"
        attachedSnippet={{ text: "snippet", truncated: true }}
        availableCommands={[{ name: "plan", description: "Plan" }]}
        chapterContext={{ nextChapter: 2, chapterCount: 1, latestChapterNumber: 1 } as never}
        composerText="Draft chapter 2"
        fileContent="Chapter 1 content"
        handleCancel={handleCancel}
        handleSelectQuickActionPrompt={handleSelectQuickActionPrompt}
        handleSend={handleSend}
        pendingDraftCount={2}
        promptInputRef={{ current: null }}
        prompting={false}
        selectedFile="chapters/ch01.md"
        selectedFileDisplayName="ch01.md"
        setAttachContext={setAttachContext}
        setAttachContextMode={setAttachContextMode}
        setComposerText={setComposerText}
        t={tStub}
      />,
    )

    expect(screen.getByTestId("acp-context-truncated-badge")).toBeTruthy()
    fireEvent.click(screen.getByTestId("acp-attach-context"))
    expect(setAttachContext).toHaveBeenCalledWith(false)
    expect(setAttachContextMode).toHaveBeenCalledWith("none")

    fireEvent.click(screen.getByTestId("acp-attach-latest-draft"))
    expect(setAttachContextMode).toHaveBeenCalledWith("latest_draft")

    const textarea = screen.getByTestId("acp-prompt-input")
    fireEvent.change(textarea, { target: { value: "updated" } })
    expect(setComposerText).toHaveBeenCalledWith("updated")
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true })
    expect(handleSend).toHaveBeenCalledWith("Draft chapter 2")

    fireEvent.click(screen.getByTestId("acp-send-btn"))
    expect(handleSend).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByTestId("acp-one-click-compact-btn"))
    expect(handleSend).toHaveBeenCalledWith("/compact")

    rerender(
      <AcpPromptComposer
        activeProfile="writer-sub"
        activeSessionId="s1"
        attachContext={false}
        attachContextMode="latest_draft"
        attachedSnippet={null}
        availableCommands={[]}
        chapterContext={{ nextChapter: 2, chapterCount: 1, latestChapterNumber: 1 } as never}
        composerText=""
        fileContent=""
        handleCancel={handleCancel}
        handleSelectQuickActionPrompt={handleSelectQuickActionPrompt}
        handleSend={handleSend}
        pendingDraftCount={1}
        promptInputRef={{ current: null }}
        prompting={true}
        selectedFile={null}
        selectedFileDisplayName=""
        setAttachContext={setAttachContext}
        setAttachContextMode={setAttachContextMode}
        setComposerText={setComposerText}
        t={tStub}
      />,
    )

    fireEvent.click(screen.getByTestId("acp-attach-latest-draft"))
    expect(setAttachContextMode).toHaveBeenCalledWith("none")
    fireEvent.click(screen.getByTestId("acp-cancel-btn"))
    expect(handleCancel).toHaveBeenCalledTimes(1)
  })
})
