// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ACP_EXTRA_MCP_NAMES_STORAGE_KEY,
  savePersistedAcpSlotSession,
} from "@/stores/antigravity-acp-session-persistence"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"

const mockListChapterDrafts = vi.fn()
const mockLoadForeshadowingTracker = vi.fn()
const mockSwitchSlot = vi.fn()
const mockCreateSession = vi.fn()
const mockConnect = vi.fn()
const mockDetect = vi.fn()
const mockGetStatus = vi.fn()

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
    loadNovelSessionStatus: vi.fn().mockResolvedValue(null),
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: (...args: unknown[]) => mockLoadForeshadowingTracker(...args),
    getActiveForeshadowings: (store: { items?: unknown[] }) => store?.items ?? [],
  }
})

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    detectAntigravityAcp: (...args: unknown[]) => mockDetect(...args),
    getAntigravityAcpStatus: (...args: unknown[]) => mockGetStatus(...args),
    connectAntigravityAcp: (...args: unknown[]) => mockConnect(...args),
    createAntigravityAcpSession: (...args: unknown[]) => mockCreateSession(...args),
    switchAntigravityAcpSlot: (...args: unknown[]) => mockSwitchSlot(...args),
    subscribeAntigravityAcpEvents: vi.fn().mockResolvedValue(() => {}),
  }
})

vi.mock("@/commands/mcp-server", () => ({
  getMcpServerStatus: vi.fn().mockResolvedValue({ running: false, port: 45871 }),
  getAntigravityWriterPluginStatus: vi.fn().mockResolvedValue({ projectState: "synced" }),
}))

import { AntigravityAcpCommandsBar } from "./antigravity-acp-commands-bar"
import { AntigravityAcpContextSidebar } from "./antigravity-acp-context-sidebar"
import { AntigravityAcpTranscriptPane } from "./antigravity-acp-transcript-pane"
import { AntigravityAcpView } from "./antigravity-acp-view"

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  useAntigravityAcpStore.getState().reset()
  useWikiStore.setState({
    project: { path: "C:/book", name: "book" } as never,
    fileTree: [{ name: "chapters", path: "chapters", is_dir: true, children: [{ name: "ch01.md", path: "chapters/ch01.md", is_dir: false }] }],
    selectedFile: "chapters/ch01.md",
    fileContent: "Chapter 1 content",
    mcpConfig: {
      servers: [
        {
          id: "weknora",
          name: "weknora",
          enabled: true,
          transport: "http",
          endpoint: "http://127.0.0.1:8090/mcp",
          tools: [{ name: "search", operation: "read" }],
        },
      ],
    } as never,
    activeView: "antigravityAcp" as never,
  })
  mockDetect.mockResolvedValue({ installed: true, acp_supported: true, version: "1.6.0" })
  mockGetStatus.mockResolvedValue({ connected: true, activeSlot: "writer", httpMcpEnabled: true })
  mockSwitchSlot.mockResolvedValue({ connected: true, activeSlot: "reviewer" })
  mockCreateSession.mockResolvedValue({ sessionId: "new-sid-1", attachedLocalMcp: true })
  mockConnect.mockResolvedValue({ connected: true, activeSlot: "writer" })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("AntigravityAcpContextSidebar & AntigravityAcpCommandsBar full coverage", () => {
  it("covers sidebar preflight clip warning, drafts, foreshadowing, chapters, session history, manual recovery, and error catches", async () => {
    const onClose = vi.fn()
    const onSelectChapterFile = vi.fn()
    const onOpenDraftDrawer = vi.fn()
    const onPrefillPrompt = vi.fn()
    const onLoadHistorySession = vi.fn()

    mockListChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "ch01.md", content: "正文", status: "ready", createdAt: 10 },
    ])
    mockLoadForeshadowingTracker.mockResolvedValueOnce({
      items: [{ id: "f1", name: "玉佩", description: "家族信物", plantedChapter: 1, status: "active" }],
    })

    const { rerender } = render(
      <AntigravityAcpContextSidebar
        open={false}
        onClose={onClose}
        projectPath="C:/book"
        fileTree={[]}
        selectedFile={null}
        activeSlot="writer"
        activeSessionId={null}
        sessionHistory={[]}
        busy={false}
        prompting={false}
        onSelectChapterFile={onSelectChapterFile}
        onOpenDraftDrawer={onOpenDraftDrawer}
        onPrefillPrompt={onPrefillPrompt}
        onLoadHistorySession={onLoadHistorySession}
      />,
    )
    expect(screen.queryByTestId("acp-context-sidebar")).toBeNull()

    rerender(
      <AntigravityAcpContextSidebar
        open={true}
        onClose={onClose}
        projectPath="C:/book"
        fileTree={[
          {
            name: "chapters",
            path: "chapters",
            is_dir: true,
            children: [{ name: "ch01.md", path: "chapters/ch01.md", is_dir: false }],
          },
        ]}
        selectedFile="chapters/ch01.md"
        fileContentLength={20_000}
        nextChapterNumber={2}
        activeSlot="writer"
        activeSessionId="sid-current-1"
        sessionHistory={[
          { sessionId: "sid-current-1", cwd: "C:/book", attachedLocalMcp: true, mcpProfile: "writer-sub", createdAt: 1000 },
          { sessionId: "sid-older-2", cwd: "C:/book", attachedLocalMcp: false, mcpProfile: "writer-sub", createdAt: 900 },
        ]}
        supportsLoadSession={true}
        busy={false}
        prompting={false}
        onSelectChapterFile={onSelectChapterFile}
        onOpenDraftDrawer={onOpenDraftDrawer}
        onPrefillPrompt={onPrefillPrompt}
        onLoadHistorySession={onLoadHistorySession}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("acp-context-sidebar-open-drafts")).toBeTruthy())
    expect(screen.getByTestId("acp-context-preflight-clip-warning")).toBeTruthy()

    fireEvent.click(screen.getByTestId("acp-context-preflight-pack-btn"))
    expect(onPrefillPrompt).toHaveBeenCalledWith(expect.stringContaining("context.prepare_write"))

    fireEvent.click(screen.getByTestId("acp-context-sidebar-open-drafts"))
    expect(onOpenDraftDrawer).toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("acp-context-foreshadowing-prefill-f1"))
    expect(onPrefillPrompt).toHaveBeenCalledWith(expect.stringContaining("玉佩"))

    fireEvent.click(screen.getByTestId("acp-context-chapter-1"))
    expect(onSelectChapterFile).toHaveBeenCalledWith("chapters/ch01.md")

    fireEvent.click(screen.getByTestId("acp-history-load-sid-older-2"))
    expect(onLoadHistorySession).toHaveBeenCalledWith("sid-older-2", "C:/book")

    // Manual session recovery: invalid -> clear on change -> valid Enter submit
    const input = screen.getByTestId("acp-manual-session-id-input")
    fireEvent.change(input, { target: { value: "x" } })
    fireEvent.click(screen.getByTestId("acp-manual-session-id-load-btn"))
    expect(screen.getByTestId("acp-manual-session-id-error")).toBeTruthy()

    fireEvent.change(input, { target: { value: "manual-sid-999" } })
    expect(screen.queryByTestId("acp-manual-session-id-error")).toBeNull()
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onLoadHistorySession).toHaveBeenCalledWith("manual-sid-999", "C:/book")

    // Error catches on refresh + close
    mockListChapterDrafts.mockRejectedValueOnce(new Error("draft io fail"))
    mockLoadForeshadowingTracker.mockRejectedValueOnce(new Error("tracker fail"))
    fireEvent.click(screen.getByTestId("acp-context-sidebar-refresh"))
    await waitFor(() => expect(screen.queryByTestId("acp-context-sidebar-open-drafts")).toBeNull())

    fireEvent.click(screen.getByTestId("acp-context-sidebar-close"))
    expect(onClose).toHaveBeenCalled()
  })

  it("covers commands bar deduplication, warn/critical/normal fill levels, and click handlers", () => {
    const onCompact = vi.fn()
    const onSelectCommand = vi.fn()

    const { rerender } = render(
      <AntigravityAcpCommandsBar
        activeSessionId={null}
        availableCommands={[]}
        disabled={false}
        onCompact={onCompact}
        onSelectCommand={onSelectCommand}
        t={tStub}
      />,
    )
    expect(screen.queryByTestId("acp-available-commands-bar")).toBeNull()

    rerender(
      <AntigravityAcpCommandsBar
        activeSessionId="sid-1"
        availableCommands={[
          { name: "  " },
          { name: "/compact", description: "Compact context" },
          { name: "compact" },
          { name: "/plan", description: "Enter plan" },
          { name: "plan" },
          { name: "review" },
        ]}
        lastUsage={{ inputTokens: 200_000, outputTokens: 1000, totalTokens: 201_000 }}
        disabled={false}
        onCompact={onCompact}
        onSelectCommand={onSelectCommand}
        t={tStub}
      />,
    )
    expect(screen.getByTestId("acp-context-fill-meter").getAttribute("data-fill-level")).toBe("warn")
    expect(screen.getByTestId("acp-compact-nudge-badge")).toBeTruthy()
    fireEvent.click(screen.getByTestId("acp-one-click-compact-btn"))
    expect(onCompact).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("acp-command-chip-plan"))
    expect(onSelectCommand).toHaveBeenCalledWith("/plan ")

    // Critical fill without advertised /compact
    rerender(
      <AntigravityAcpCommandsBar
        activeSessionId="sid-1"
        availableCommands={[]}
        lastUsage={{ inputTokens: 230_000, outputTokens: 0, totalTokens: 230_000 }}
        disabled={false}
        onCompact={onCompact}
        onSelectCommand={onSelectCommand}
        t={tStub}
      />,
    )
    expect(screen.getByTestId("acp-context-fill-meter").getAttribute("data-fill-level")).toBe("critical")

    // Normal fill
    rerender(
      <AntigravityAcpCommandsBar
        activeSessionId="sid-1"
        availableCommands={[]}
        lastUsage={{ inputTokens: 20_000, outputTokens: 0, totalTokens: 20_000 }}
        disabled={false}
        onCompact={onCompact}
        onSelectCommand={onSelectCommand}
        t={tStub}
      />,
    )
    expect(screen.getByTestId("acp-context-fill-meter").getAttribute("data-fill-level")).toBe("normal")
  })
})

describe("AntigravityAcpTranscriptPane empty-session actions & AntigravityAcpView shortcuts/recovery", () => {
  it("covers empty-session resume/create/rebuild buttons and jump-to-latest button in AntigravityAcpTranscriptPane", () => {
    const handleResumeSession = vi.fn().mockResolvedValue(undefined)
    const handleNewSession = vi.fn().mockResolvedValue(undefined)
    const handleRebuildSessionWithMcp = vi.fn().mockResolvedValue(undefined)
    const jumpToLatest = vi.fn()
    const setDraftDrawerOpen = vi.fn()
    const setContextSidebarOpen = vi.fn()

    render(
      <AntigravityAcpTranscriptPane
        activeAssistantId={null}
        activeSessionId={null}
        activeSlot="writer"
        attachContext={false}
        attachedSnippet={null}
        authMethods={[]}
        authRequired={false}
        busy={false}
        canConnect={true}
        chapterContext={{ latestChapter: 1, nextChapter: 2, chapterCount: 1 } as never}
        clearStderr={vi.fn()}
        configOptions={[]}
        connected={true}
        contextSidebarOpen={false}
        copiedMsgId={null}
        dismissDraftWriteBanner={vi.fn()}
        displayedMcpProfile="writer-sub"
        draftDrawerOpen={false}
        error={null}
        fileContent=""
        handleAuthenticate={vi.fn().mockResolvedValue(undefined)}
        handleCancel={vi.fn().mockResolvedValue(undefined)}
        handleConfigChange={vi.fn().mockResolvedValue(undefined)}
        handleCopyMessage={vi.fn().mockResolvedValue(undefined)}
        handleDraftAdopted={vi.fn()}
        handleNewSession={handleNewSession}
        handlePermissionDecision={vi.fn().mockResolvedValue(undefined)}
        handleRebuildSessionWithMcp={handleRebuildSessionWithMcp}
        handleResumeSession={handleResumeSession}
        handleSaveMessageAsDraft={vi.fn().mockResolvedValue(undefined)}
        handleSelectQuickActionPrompt={vi.fn()}
        handleSend={vi.fn().mockResolvedValue(undefined)}
        handleTranscriptScroll={vi.fn()}
        hasRecentDraftWrite={false}
        inFlight={false}
        isCalmDisconnected={false}
        isNearBottomRef={{ current: true }}
        isProfileLockedSlot={false}
        jumpToLatest={jumpToLatest}
        localMcpProfile="writer-sub"
        onConnectAndStart={vi.fn()}
        onToggleOpsExpanded={vi.fn()}
        opsExpanded={false}
        openMainControlDrafts={vi.fn()}
        openMainControlGateRerun={vi.fn()}
        openManualSnapshotIngest={vi.fn()}
        openMemoryCenter={vi.fn()}
        openMessageSnapshotPreview={vi.fn()}
        openNovelExtractSettings={vi.fn()}
        openReviewCenter={vi.fn()}
        pendingDraftCount={0}
        pendingPermissions={[]}
        project={{ path: "C:/book", name: "book" } as never}
        promptInputRef={{ current: null }}
        prompting={false}
        recentDraftWriteSummary={null}
        resumableCwd="C:/book"
        resumableSessionId="res-12345678"
        savedDraftMsgMap={{}}
        savingDraftMsgId={null}
        selectedFile={null}
        selectedFileDisplayName=""
        setAttachContext={vi.fn()}
        setComposerText={vi.fn()}
        setContextSidebarOpen={setContextSidebarOpen}
        setDraftDrawerOpen={setDraftDrawerOpen}
        showJumpToLatest={true}
        status={{ connected: true } as never}
        stderrLogs={[]}
        submittingPermIds={{}}
        t={tStub}
        transcript={[]}
        transcriptRef={{ current: null }}
        workspacePath="C:/book"
      />,
    )

    fireEvent.click(screen.getByTestId("acp-empty-resume-session-btn"))
    expect(handleResumeSession).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("acp-empty-create-session-btn"))
    expect(handleNewSession).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("acp-empty-create-session-mcp-btn"))
    expect(handleRebuildSessionWithMcp).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("acp-jump-latest-btn"))
    expect(jumpToLatest).toHaveBeenCalledTimes(1)
  })

  it("covers AntigravityAcpView keyboard shortcuts, persisted extra MCP hydration, export, and native handoff copy", async () => {
    localStorage.setItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY, JSON.stringify(["weknora"]))
    savePersistedAcpSlotSession("C:/book", {
      slot: "writer",
      sessionId: "persisted-sid-1",
      cwd: "C:/book",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
      lastPrepareId: "prep-saved-1",
      lastChapterHint: "ch01.md",
    })
    mockListChapterDrafts.mockResolvedValue([])
    mockLoadForeshadowingTracker.mockResolvedValue({ items: [] })

    useAntigravityAcpStore.setState((s) => ({
      status: { connected: true, activeSlot: "writer", httpMcpEnabled: true } as never,
      activeSlot: "writer",
      activeSessionId: "active-sid-1",
      transcript: [{ id: "m1", role: "assistant", text: "Chapter draft prepareId: prep-live-1", createdAt: 1 }],
      slots: {
        ...s.slots,
        writer: {
          ...s.slots.writer,
          sessionId: "active-sid-1",
          cwd: "C:/book",
          attachedLocalMcp: true,
          transcript: [{ id: "m1", role: "assistant", text: "Chapter draft prepareId: prep-live-1", createdAt: 1 }],
        },
      },
    }))

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    render(<AntigravityAcpView />)

    await waitFor(() => {
      expect(useAntigravityAcpStore.getState().enabledExtraMcpNames).toEqual(["weknora"])
    })

    // Keyboard shortcuts: Alt+1/2/3, Ctrl+Shift+D, Ctrl+Shift+B
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "3", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", ctrlKey: true, shiftKey: true }))
    })
    expect(useAntigravityAcpStore.getState().draftDrawerOpen).toBe(true)
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, shiftKey: true }))
    })
    expect(useAntigravityAcpStore.getState().contextSidebarOpen).toBe(true)

    // Export transcript & copy native handoff (success + clipboard failure)
    const exportBtn = screen.queryByTestId("acp-export-transcript-btn")
    if (exportBtn) {
      fireEvent.click(exportBtn)
      await waitFor(() => expect(writeText).toHaveBeenCalled())
    }
    const handoffBtn = screen.queryByTestId("acp-copy-native-handoff-btn")
    if (handoffBtn) {
      fireEvent.click(handoffBtn)
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("/swarm")))
      writeText.mockRejectedValueOnce(new Error("clipboard denied"))
      fireEvent.click(handoffBtn)
      await waitFor(() => expect(useAntigravityAcpStore.getState().error).toContain("clipboard denied"))
    }
  })
})
