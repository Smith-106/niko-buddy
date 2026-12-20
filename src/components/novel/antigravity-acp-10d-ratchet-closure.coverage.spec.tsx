// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  parseAcpSessionUpdate,
  parseAcpUsage,
} from "@/lib/antigravity-acp-client"
import { runStewardBridgeRequest } from "@/lib/mcp/steward-bridge"
import {
  ACP_EXTRA_MCP_NAMES_STORAGE_KEY,
  ACP_SLOT_SESSIONS_STORAGE_KEY,
  clearPersistedAcpSlotSessions,
  loadPersistedAcpSlotSessions,
  loadPersistedExtraMcpNames,
  removePersistedAcpSlotSession,
  savePersistedAcpSlotSession,
  savePersistedExtraMcpNames,
} from "@/stores/antigravity-acp-session-persistence"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import {
  applyPendingTextDeltasToState,
  buildUnexpectedDisconnectResumable,
  hydrateSlotsWithPersistedSessions,
  mergeServerSlotSnapshot,
  upsertTranscriptItem,
} from "@/stores/antigravity-acp-store-helpers"
import { useWikiStore } from "@/stores/wiki-store"
import {
  assessPermissionWriteRisk,
  classifyHighRiskTargetPath,
  normalizeCandidatePath,
} from "./antigravity-acp-permission-helpers"
import {
  AntigravityAcpQuickActions,
  buildWriterQuickActionPrompt,
  inferChapterContext,
  resolveRecommendedQuickAction,
  type WriterQuickActionId,
} from "./antigravity-acp-quick-actions"
import {
  AcpSessionHeaderBanners,
  AcpTranscriptMessageItem,
} from "./antigravity-acp-transcript-sections"

const mockInvoke = vi.fn()
const mockDetect = vi.fn()
const mockGetStatus = vi.fn()
const mockConnect = vi.fn()
const mockDisconnect = vi.fn()
const mockCreateSession = vi.fn()
const mockLoadSession = vi.fn()
const mockSwitchSlot = vi.fn()
const mockSendPrompt = vi.fn()
const mockSyncPlugin = vi.fn()
const mockListChapterDrafts = vi.fn()
const mockLoadForeshadowingTracker = vi.fn()
const mockLoadNovelSessionStatus = vi.fn()
const mockRunMechanicalGateForMcp = vi.fn()
const mockGetMcpServerStatus = vi.fn()
const mockStartMcpServer = vi.fn()
const mockGetAntigravityWriterPluginStatus = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => true,
  pickDirectory: vi.fn().mockResolvedValue("C:/picked"),
}))

vi.mock("@/lib/project-store", () => ({
  saveNovelConfig: vi.fn().mockResolvedValue(undefined),
}))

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
    loadNovelSessionStatus: (...args: unknown[]) => mockLoadNovelSessionStatus(...args),
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: (...args: unknown[]) => mockLoadForeshadowingTracker(...args),
  }
})

vi.mock("@/lib/mcp/mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/mechanical-gate")>()
  return {
    ...actual,
    runMechanicalGateForMcp: (...args: unknown[]) => mockRunMechanicalGateForMcp(...args),
  }
})

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    detectAntigravityAcp: (...args: unknown[]) => mockDetect(...args),
    getAntigravityAcpStatus: (...args: unknown[]) => mockGetStatus(...args),
    connectAntigravityAcp: (...args: unknown[]) => mockConnect(...args),
    disconnectAntigravityAcp: (...args: unknown[]) => mockDisconnect(...args),
    createAntigravityAcpSession: (...args: unknown[]) => mockCreateSession(...args),
    loadAntigravityAcpSession: (...args: unknown[]) => mockLoadSession(...args),
    switchAntigravityAcpSlot: (...args: unknown[]) => mockSwitchSlot(...args),
    sendAntigravityAcpPrompt: (...args: unknown[]) => mockSendPrompt(...args),
    syncProjectWriterPlugin: (...args: unknown[]) => mockSyncPlugin(...args),
    getWriterPluginStatus: (...args: unknown[]) => mockGetAntigravityWriterPluginStatus(...args),
    listenAntigravityAcpEvents: vi.fn().mockResolvedValue(() => {}),
  }
})

vi.mock("@/commands/mcp-server", () => ({
  getMcpServerStatus: (...args: unknown[]) => mockGetMcpServerStatus(...args),
  startMcpServer: (...args: unknown[]) => mockStartMcpServer(...args),
  getAntigravityWriterPluginStatus: (...args: unknown[]) =>
    mockGetAntigravityWriterPluginStatus(...args),
}))

import {
  runHandOffReviewerToWriterAction,
  runPrepareParallelAuditAction,
} from "./antigravity-acp-handoff-actions"
import { AntigravityAcpView } from "./antigravity-acp-view"

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

function seedStoreForConnectedView() {
  useWikiStore.setState({
    project: { path: "C:/book", name: "book" } as never,
    fileTree: [
      {
        name: "chapters",
        path: "chapters",
        is_dir: true,
        children: [
          { name: "ch01.md", path: "chapters/ch01.md", is_dir: false },
          { name: "ch02.md", path: "chapters/ch02.md", is_dir: false },
        ],
      },
    ],
    selectedFile: "chapters/ch01.md",
    fileContent: "Chapter 1 body content",
    novelConfig: {} as never,
    llmConfig: {} as never,
    providerConfigs: {} as never,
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
  })

  useAntigravityAcpStore.setState((s) => ({
    status: {
      connected: true,
      activeSlot: "writer",
      httpMcpEnabled: true,
      supportsLoadSession: false,
      localMcpStaleReason: "mcp_server_stopped",
    } as never,
    activeSlot: "writer",
    activeSessionId: "active-sid-1",
    resumableSessionId: "resumable-sid-1",
    resumableCwd: "C:/book",
    resumableSource: "persisted",
    error: "transient error",
    hasRecentDraftWrite: true,
    recentDraftWriteSummary: "第2章草稿已写入",
    sessionHistory: [
      {
        sessionId: "hist-1",
        cwd: "C:/book",
        attachedLocalMcp: true,
        mcpProfile: "writer-sub",
        createdAt: 1000,
      },
    ],
    transcript: [
      { id: "m1", role: "user", text: "请续写第2章", createdAt: 1 },
      { id: "m2", role: "assistant", text: "已完成 prepareId: prep-77", createdAt: 2 },
    ],
    slots: {
      ...s.slots,
      writer: {
        ...s.slots.writer,
        sessionId: "active-sid-1",
        cwd: "C:/book",
        attachedLocalMcp: true,
        localMcpStale: true,
        localMcpStaleReason: "mcp_server_stopped",
        hasRecentDraftWrite: true,
        recentDraftWriteSummary: "第2章草稿已写入",
        resumableSessionId: "resumable-sid-1",
        resumableCwd: "C:/book",
        resumableSource: "persisted",
        sessionHistory: [
          {
            sessionId: "hist-1",
            cwd: "C:/book",
            attachedLocalMcp: true,
            mcpProfile: "writer-sub",
            createdAt: 1000,
          },
        ],
        transcript: [
          { id: "m1", role: "user", text: "请续写第2章", createdAt: 1 },
          { id: "m2", role: "assistant", text: "已完成 prepareId: prep-77", createdAt: 2 },
        ],
      },
      reviewer: {
        ...s.slots.reviewer,
        sessionId: "rev-sid-1",
        cwd: "C:/book",
        transcript: [{ id: "r1", role: "assistant", text: "评审结论：节奏偏慢", createdAt: 3 }],
      },
      architect: {
        ...s.slots.architect,
        sessionId: "arch-sid-1",
        cwd: "C:/book",
        transcript: [{ id: "a1", role: "assistant", text: "细纲建议：拉高冲突", createdAt: 4 }],
      },
    },
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  useAntigravityAcpStore.getState().reset()
  mockInvoke.mockImplementation(async (cmd: string) => {
    if (cmd === "antigravity_cli_detect") {
      return { installed: true, acp_supported: true, version: "1.6.0" }
    }
    if (cmd === "mcp_server_start") {
      return { running: true, host: "127.0.0.1", port: 45871, endpoint: "http://127.0.0.1:45871/mcp" }
    }
    return { running: false, host: "127.0.0.1", port: 45871, endpoint: "http://127.0.0.1:45871/mcp" }
  })
  mockGetMcpServerStatus.mockResolvedValue({ running: false, host: "127.0.0.1", port: 45871, endpoint: "http://127.0.0.1:45871/mcp" })
  mockStartMcpServer.mockResolvedValue({ running: true, host: "127.0.0.1", port: 45871, endpoint: "http://127.0.0.1:45871/mcp" })
  mockGetAntigravityWriterPluginStatus.mockResolvedValue({
    pluginName: "niko-buddy-writer",
    pluginVersion: "1.0.0",
    declarativeOnly: true,
    skillCount: 4,
    agentCount: 3,
    isolatedPluginPath: "C:/isolated",
    isolatedPluginUpToDate: true,
    projectPath: "C:/book",
    projectState: "needs_update",
    projectVersion: "0.9.0",
    projectHasClaudeMd: false,
    globalInstalled: true,
    globalEnabled: true,
    globalUpToDate: true,
    globalPath: "C:/global",
    parentCodeRepoWarning: null,
  })
  mockDetect.mockResolvedValue({ installed: true, acp_supported: true, version: "1.6.0" })
  mockGetStatus.mockResolvedValue({
    connected: true,
    activeSlot: "writer",
    activeSessionId: "active-sid-1",
    httpMcpEnabled: true,
    supportsLoadSession: false,
    localMcpStale: true,
    localMcpStaleReason: "mcp_server_stopped",
    slots: {
      writer: {
        slot: "writer",
        sessionId: "active-sid-1",
        cwd: "C:/book",
        attachedLocalMcp: true,
        localMcpStale: true,
        localMcpStaleReason: "mcp_server_stopped",
      },
    },
  })
  mockConnect.mockResolvedValue({
    connected: true,
    activeSlot: "writer",
    httpMcpEnabled: true,
    supportsLoadSession: false,
  })
  mockDisconnect.mockResolvedValue(undefined)
  mockCreateSession.mockResolvedValue({ sessionId: "new-sid-2", attachedLocalMcp: true })
  mockLoadSession.mockResolvedValue({ sessionId: "hist-1", attachedLocalMcp: true })
  mockSwitchSlot.mockImplementation(async (slot: string) => ({
    connected: true,
    activeSlot: slot,
    httpMcpEnabled: true,
    supportsLoadSession: false,
  }))
  mockSyncPlugin.mockResolvedValue({ status: { projectState: "synced" }, wroteClaudeMd: false })
  mockListChapterDrafts.mockResolvedValue([
    { id: "d-old", chapterName: "第1章", content: "正文1", status: "ready", createdAt: 100 },
    { id: "d-new", chapterName: "第2章", content: "正文2", status: "ready", createdAt: 200 },
  ])
  mockLoadForeshadowingTracker.mockResolvedValue({ items: [] })
  mockLoadNovelSessionStatus.mockResolvedValue(null)
  mockRunMechanicalGateForMcp.mockResolvedValue({
    verdict: "warning",
    summary: { p0ErrorCount: 0, p0WarningCount: 1, p1ErrorCount: 0, p1WarningCount: 1 },
    metricsSummary: { slopClassification: "low" },
    issues: [{ priority: "P1", type: "anti_ai", message: "套话偏多" }],
    pinpointHits: [],
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("AntigravityAcpView targeted callback & pane closure", () => {
  it("covers clipboard timers, focus error/success, capsule quick actions, error dismiss, fallback continue (connected & disconnected), transcript actions, external MCP rebuild, and sequential slot handoffs", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    seedStoreForConnectedView()
    render(<AntigravityAcpView />)

    // Wait for initial detect/refresh to finish so buttons are enabled
    await waitFor(() => expect((screen.getByTestId("acp-refresh-btn") as HTMLButtonElement).disabled).toBe(false))

    // Trigger window focus: first rejecting getAntigravityAcpStatus (L402 catch), then succeeding
    mockGetStatus.mockRejectedValueOnce(new Error("focus poll boom"))
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })

    // Click Refresh (L837), Sync Plugin (L850), and Start MCP & Rebuild (L848)
    fireEvent.click(screen.getByTestId("acp-refresh-btn"))
    await waitFor(() => expect((screen.getByTestId("acp-refresh-btn") as HTMLButtonElement).disabled).toBe(false))

    const syncBtn = await screen.findByTestId("acp-capsule-sync-plugin-btn")
    fireEvent.click(syncBtn)
    await waitFor(() => expect(mockSyncPlugin).toHaveBeenCalled())

    const quickFixBtn = screen.getByTestId("acp-capsule-quick-fix-btn")
    fireEvent.click(quickFixBtn)
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("mcp_server_start", expect.anything()))

    // Expand Ops panel, toggle external MCP (L816) and click rebuild inside AcpExternalMcpBridgeCard (ops-strips L144)
    fireEvent.click(screen.getByTestId("acp-ops-details-toggle"))
    const extToggle = screen.getByTestId("acp-external-mcp-toggle-weknora")
    fireEvent.click(extToggle)
    expect(useAntigravityAcpStore.getState().enabledExtraMcpNames).toContain("weknora")
    const extRebuild = screen.getByTestId("acp-external-mcp-rebuild-btn") as HTMLButtonElement
    await waitFor(() => expect(extRebuild.disabled).toBe(false))
    fireEvent.click(extRebuild)
    await waitFor(() => expect(extRebuild.disabled).toBe(false))

    // Dismiss error banner (L809), dismiss draft write banner (transcript-sections L385), refill user message (transcript-sections L462)
    act(() => {
      useAntigravityAcpStore.setState((s) => ({
        error: "dismiss me",
        hasRecentDraftWrite: true,
        recentDraftWriteSummary: "第2章草稿已写入",
        transcript: [
          { id: "m1", role: "user", text: "请续写第2章", createdAt: 1 },
          { id: "m2", role: "assistant", text: "已完成 prepareId: prep-77", createdAt: 2 },
        ],
        slots: {
          ...s.slots,
          writer: {
            ...s.slots.writer,
            hasRecentDraftWrite: true,
            recentDraftWriteSummary: "第2章草稿已写入",
            transcript: [
              { id: "m1", role: "user", text: "请续写第2章", createdAt: 1 },
              { id: "m2", role: "assistant", text: "已完成 prepareId: prep-77", createdAt: 2 },
            ],
          },
        },
      }))
    })
    fireEvent.click(screen.getByTestId("acp-error-dismiss-btn"))
    expect(useAntigravityAcpStore.getState().error).toBeNull()

    fireEvent.click(screen.getByTestId("acp-handoff-dismiss"))
    expect(useAntigravityAcpStore.getState().hasRecentDraftWrite).toBe(false)

    fireEvent.click(screen.getByTestId("acp-refill-msg-m1"))
    expect(useAntigravityAcpStore.getState().composerText).toBe("请续写第2章")

    // Fallback continue session while connected=true (L718 -> handleNewSession)
    act(() => {
      useAntigravityAcpStore.setState({
        activeSessionId: null,
        resumableSessionId: "resumable-sid-1",
        resumableCwd: "C:/book",
        resumableSource: "persisted",
      })
    })
    fireEvent.click(screen.getByTestId("acp-resume-fallback-btn"))
    await waitFor(() => expect(mockCreateSession).toHaveBeenCalled())

    // Sequential slot handoffs (awaiting idle between each so busy=false!)
    await waitFor(() => expect((screen.getByTestId("acp-handoff-parallel-audit-btn") as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByTestId("acp-handoff-parallel-audit-btn"))
    await waitFor(() => expect((screen.getByTestId("acp-handoff-parallel-audit-btn") as HTMLButtonElement).disabled).toBe(false))

    act(() => {
      useAntigravityAcpStore.setState({ activeSlot: "reviewer" })
    })
    await waitFor(() => expect((screen.getByTestId("acp-handoff-writer-revision-btn") as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByTestId("acp-handoff-writer-revision-btn"))
    await waitFor(() => expect(mockListChapterDrafts).toHaveBeenCalled())

    act(() => {
      useAntigravityAcpStore.setState({ activeSlot: "architect" })
    })
    await waitFor(() => expect((screen.getByTestId("acp-handoff-architect-to-writer-btn") as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByTestId("acp-handoff-architect-to-writer-btn"))
    await waitFor(() => expect(mockSwitchSlot).toHaveBeenCalled())
  })

  it("covers disconnected fallback continue session path (view L735)", async () => {
    seedStoreForConnectedView()
    mockGetStatus.mockResolvedValue({
      connected: false,
      activeSlot: "writer",
      httpMcpEnabled: true,
      supportsLoadSession: false,
    })
    useAntigravityAcpStore.setState((s) => ({
      status: { connected: false, activeSlot: "writer", httpMcpEnabled: true, supportsLoadSession: false } as never,
      activeSessionId: null,
      resumableSessionId: "resumable-sid-1",
      resumableCwd: "C:/book",
      resumableSource: "persisted",
      transcript: [{ id: "m1", role: "user", text: "keep visible", createdAt: 1 }],
      slots: {
        ...s.slots,
        writer: {
          ...s.slots.writer,
          sessionId: null,
          resumableSessionId: "resumable-sid-1",
          resumableCwd: "C:/book",
          resumableSource: "persisted",
        },
      },
    }))
    render(<AntigravityAcpView />)
    const fallbackBtn = await screen.findByTestId("acp-resume-fallback-btn")
    await waitFor(() => expect((fallbackBtn as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(fallbackBtn)
    await waitFor(() => expect(mockConnect).toHaveBeenCalled())
  })

  it("covers export/handoff clipboard clearTimeout + 1800ms reset timer + reject paths", async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    seedStoreForConnectedView()
    render(<AntigravityAcpView />)
    await act(async () => {
      await vi.runOnlyPendingTimersAsync()
    })

    // Click export twice to trigger clearTimeout (L672) then advance 1900ms for reset (L673-676)
    const exportBtn = screen.getByTestId("acp-export-transcript-btn")
    await act(async () => {
      fireEvent.click(exportBtn)
      await Promise.resolve()
      fireEvent.click(exportBtn)
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(1900)
    })

    // Click native handoff twice (clearTimeout L704 + reset L705-708) then reject (L711-714)
    const handoffBtn = screen.getByTestId("acp-copy-native-handoff-btn")
    await act(async () => {
      fireEvent.click(handoffBtn)
      await Promise.resolve()
      fireEvent.click(handoffBtn)
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(1900)
    })

    writeText.mockRejectedValueOnce(new Error("handoff copy denied"))
    await act(async () => {
      fireEvent.click(handoffBtn)
      await Promise.resolve()
    })
    expect(useAntigravityAcpStore.getState().error).toContain("handoff copy denied")
  })

  it("covers ContextSidebar callbacks (transcript-pane L392, L393, L529, L533; view L802) and DraftDrawer mechanical gate + handlePrefillWriterFixPrompt (view L822; draft-drawer L82)", async () => {
    seedStoreForConnectedView()
    mockGetStatus.mockResolvedValue({
      connected: true,
      activeSlot: "writer",
      httpMcpEnabled: true,
      supportsLoadSession: true,
    })
    useAntigravityAcpStore.setState((s) => ({
      status: { ...s.status, supportsLoadSession: true } as never,
      contextSidebarOpen: true,
      draftDrawerOpen: false,
      activeSlot: "writer",
    }))

    render(<AntigravityAcpView />)
    await waitFor(() => expect(screen.getByTestId("acp-context-sidebar")).toBeTruthy())

    // Click chapter item -> view L802 + transcript-pane L529
    fireEvent.click(screen.getByTestId("acp-context-chapter-2"))
    expect(useWikiStore.getState().selectedFile).toBe("chapters/ch02.md")

    // Click history load -> transcript-pane L533
    const histBtn = screen.getByTestId("acp-history-load-hist-1") as HTMLButtonElement
    await waitFor(() => expect(histBtn.disabled).toBe(false))
    fireEvent.click(histBtn)
    await waitFor(() => expect(mockLoadSession).toHaveBeenCalled())

    // Click open drafts from sidebar -> transcript-pane L393
    fireEvent.click(screen.getByTestId("acp-context-sidebar-open-drafts"))
    await waitFor(() => expect(screen.getByTestId("acp-draft-drawer-gate-panel")).toBeTruthy())

    // Run mechanical gate with 2 pending drafts -> hits draft-drawer L82 sort comparator
    fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
    await waitFor(() => expect(screen.getByTestId("acp-draft-drawer-gate-result")).toBeTruthy())

    // Prefill fix prompt while in writer slot -> view L829
    fireEvent.click(screen.getByTestId("acp-draft-drawer-prefill-fix-btn"))
    expect(useAntigravityAcpStore.getState().composerText).toContain("第2章")

    // Prefill fix prompt while in reviewer slot -> view L825-827 (switches to writer!)
    act(() => {
      useAntigravityAcpStore.setState({ activeSlot: "reviewer" })
    })
    fireEvent.click(screen.getByTestId("acp-draft-drawer-prefill-fix-btn"))
    expect(useAntigravityAcpStore.getState().slots.writer.composerText).toContain("第2章")

    // Gate error catch + empty drafts + pass/fail verdicts
    mockRunMechanicalGateForMcp.mockRejectedValueOnce(new Error("gate crashed"))
    fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
    await waitFor(() => expect(screen.getByTestId("acp-draft-drawer-gate-error")).toBeTruthy())

    mockListChapterDrafts.mockResolvedValueOnce([])
    fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
    await waitFor(() => expect(screen.getByTestId("acp-draft-drawer-gate-error")).toBeTruthy())

    mockRunMechanicalGateForMcp.mockResolvedValueOnce({
      verdict: "fail",
      summary: { p0ErrorCount: 1, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
      metricsSummary: { slopClassification: "high" },
      issues: [],
      pinpointHits: [],
    })
    fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
    await waitFor(() => expect(screen.getByTestId("acp-draft-drawer-gate-result").textContent).toContain("fail"))

    // Re-open ContextSidebar and click close -> transcript-pane L392
    act(() => {
      useAntigravityAcpStore.setState({ contextSidebarOpen: true, draftDrawerOpen: false })
    })
    await waitFor(() => expect(screen.getByTestId("acp-context-sidebar-close")).toBeTruthy())
    fireEvent.click(screen.getByTestId("acp-context-sidebar-close"))
    expect(useAntigravityAcpStore.getState().contextSidebarOpen).toBe(false)
  })
})

describe("antigravity-acp-client parser edge branch closure", () => {
  it("covers summarizeToolPayload, extractToolLocations, plan, current_mode_update, available_commands_update, and parseAcpUsage", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular

    // Circular rawInput (catch branch) + empty {} rawOutput + mixed locations > MAX
    const manyLocs = [
      "  ",
      "chapters/ch01.md",
      { path: "chapters/ch02.md", line: 12.8 },
      { uri: "file:///book/ch03.md", line: 0 },
      { path: "   " },
      42,
      "chapters/ch04.md",
      "chapters/ch05.md",
      "chapters/ch06.md",
      "chapters/ch07.md",
      "chapters/ch08.md",
      "chapters/ch09.md",
      "chapters/ch10.md",
      "chapters/ch11.md",
    ]
    const parsedTool = parseAcpSessionUpdate({
      update: {
        type: "tool_call_update",
        id: "tc-1",
        name: "read_file",
        kind: "read",
        rawInput: circular,
        rawOutput: {},
        locations: manyLocs,
      },
    })
    expect(parsedTool).toMatchObject({ type: "tool_call", toolCallId: "tc-1", title: "read_file" })

    // String rawInput with secret redaction & truncation + content-text rawOutput + [] empty
    const longSecret = `Bearer secret_token_1234567890 ${"a".repeat(300)}`
    const parsedTool2 = parseAcpSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        rawInput: longSecret,
        rawOutput: { type: "text", text: "ok output" },
        locations: [],
      },
    })
    expect(parsedTool2 && parsedTool2.type === "tool_call" && parsedTool2.rawInput).toContain("[REDACTED]")
    expect(parsedTool2 && parsedTool2.type === "tool_call" && parsedTool2.rawOutput).toBe("ok output")

    const parsedEmptyArr = parseAcpSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        rawInput: "   ",
        rawOutput: [],
      },
    })
    expect(parsedEmptyArr && parsedEmptyArr.type === "tool_call" && parsedEmptyArr.rawInput).toBeUndefined()

    // Plan update with invalid items + cap overflow
    const manyPlanEntries = [
      null,
      { content: "   " },
      { content: "Step 1", status: "in_progress", priority: "high" },
      ...Array.from({ length: 25 }, (_, i) => ({ content: `Task ${i}` })),
    ]
    const parsedPlan = parseAcpSessionUpdate({
      update: { sessionUpdate: "plan", entries: manyPlanEntries },
    })
    expect(parsedPlan?.type).toBe("plan")

    // current_mode_update via modeId & empty
    expect(
      parseAcpSessionUpdate({ update: { sessionUpdate: "current_mode_update", modeId: "ask" } }),
    ).toEqual({ type: "current_mode_update", modeId: "ask" })
    expect(
      parseAcpSessionUpdate({ update: { sessionUpdate: "current_mode_update", modeId: "  " } }),
    ).toBeNull()

    // available_commands_update with invalid entries & cap overflow
    const manyCmds = [
      "bad",
      { name: "  " },
      { name: "review", description: "Run review" },
      ...Array.from({ length: 40 }, (_, i) => ({ name: `cmd_${i}` })),
    ]
    const parsedCmds = parseAcpSessionUpdate({
      update: { sessionUpdate: "available_commands_update", availableCommands: manyCmds },
    })
    expect(parsedCmds?.type).toBe("available_commands_update")

    // parseAcpUsage edge branches
    expect(parseAcpUsage(null)).toBeNull()
    expect(parseAcpUsage({})).toBeNull()
    expect(
      parseAcpUsage({
        prompt_tokens: 100,
        completion_tokens: 50,
        cache_read_input_tokens: 25,
      }),
    ).toEqual({ inputTokens: 100, outputTokens: 50, cachedTokens: 25, totalTokens: 150 })
    expect(parseAcpUsage({ total_tokens: 99 })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 99,
    })
  })
})

describe("antigravity-acp-session-persistence edge branch closure", () => {
  it("covers sanitization, TTL, corrupted envelopes, removal/clear paths, and extra MCP name storage", () => {
    // Corrupted / invalid envelopes
    for (const payload of ["{bad json", "[]", JSON.stringify({ version: 2, workspaces: {} })]) {
      localStorage.setItem(ACP_SLOT_SESSIONS_STORAGE_KEY, payload)
      expect(loadPersistedAcpSlotSessions("C:/book").slots).toEqual({})
    }

    // Envelope with malformed workspace keys, expired entries, secret prepareId/chapterHint, full-legacy downgrade
    const now = Date.now()
    localStorage.setItem(
      ACP_SLOT_SESSIONS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        workspaces: {
          "   ": {},
          badWs: "not-an-obj",
          "c:/book": {
            slots: {
              writer: {
                slot: "writer",
                sessionId: "sid-valid",
                cwd: "C:/book",
                attachLocalMcp: true,
                mcpProfile: "full-legacy",
                lastPrepareId: "prep_ok-1",
                lastChapterHint: "第3章",
                updatedAt: now,
              },
              reviewer: {
                slot: "reviewer",
                sessionId: "Bearer secret",
                cwd: "C:/book",
                updatedAt: now,
              },
              architect: {
                slot: "architect",
                sessionId: "sid-expired",
                cwd: "C:/book",
                updatedAt: now - 365 * 24 * 60 * 60 * 1000,
              },
            },
            history: {
              writer: [
                null,
                { sessionId: "bad\nid", cwd: "C:/book" },
                { sessionId: "sid-no-cwd", cwd: "bad\ncwd" },
                {
                  sessionId: "sid-h1",
                  cwd: "C:/book",
                  mcpProfile: "unknown-profile",
                  lastPrepareId: "bearer_secret",
                  lastChapterHint: "sk-ant-secret",
                  updatedAt: "not-a-number",
                },
              ],
            },
          },
        },
      }),
    )
    const loaded = loadPersistedAcpSlotSessions("C:/book")
    expect(loaded.slots.writer?.mcpProfile).toBe("writer-sub")
    expect(loaded.slots.writer?.lastPrepareId).toBe("prep_ok-1")
    expect(loaded.slots.reviewer).toBeUndefined()
    expect(loaded.slots.architect).toBeUndefined()

    // Save + remove when history remains vs empty, and clear specific vs all
    savePersistedAcpSlotSession("C:/book", {
      slot: "architect",
      sessionId: "arch-1",
      cwd: "C:/book",
      attachLocalMcp: false,
      mcpProfile: "architect",
    })
    removePersistedAcpSlotSession("   ", "writer")
    removePersistedAcpSlotSession("C:/missing", "writer")
    removePersistedAcpSlotSession("C:/book", "writer")
    clearPersistedAcpSlotSessions("   ")
    clearPersistedAcpSlotSessions("C:/book")
    clearPersistedAcpSlotSessions()

    // Extra MCP names persistence
    localStorage.setItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY, "{bad")
    expect(loadPersistedExtraMcpNames()).toEqual([])
    localStorage.setItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY, JSON.stringify({ not: "array" }))
    expect(loadPersistedExtraMcpNames()).toEqual([])
    savePersistedExtraMcpNames([
      "niko-buddy",
      "niko-buddy-local",
      "niko-buddy_ext",
      "bad name!",
      "weknora",
      "WEKNORA",
      "s1",
      "s2",
      "s3",
      "s4",
      "s5",
      "s6",
      "s7",
      "s8",
      "s9",
    ])
    expect(loadPersistedExtraMcpNames().length).toBe(8)
    savePersistedExtraMcpNames([])
    expect(localStorage.getItem(ACP_EXTRA_MCP_NAMES_STORAGE_KEY)).toBeNull()

    // Storage throw safety
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked")
    })
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota full")
    })
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("remove blocked")
    })
    expect(loadPersistedExtraMcpNames()).toEqual([])
    savePersistedExtraMcpNames(["weknora"])
    clearPersistedAcpSlotSessions()
    getItemSpy.mockRestore()
    setItemSpy.mockRestore()
    removeItemSpy.mockRestore()
  })
})

describe("permission-helpers, store-helpers, quick-actions, handoff-actions & steward-bridge branch closure", () => {
  it("covers permission-helpers deep walk, >1024 head/tail shell signals, arrays, and quoted paths", () => {
    expect(normalizeCandidatePath("")).toBe("")
    expect(classifyHighRiskTargetPath(".novel/status.json")).toBe("status_json")
    expect(classifyHighRiskTargetPath("wiki/chapters/ch01.md")).toBe("formal_manuscript")

    const longHeadWrite = `echo hi > "wiki/chapters/ch01.md" ${"x".repeat(1200)}`
    const longTailWrite = `${"y".repeat(1200)} sed -i 's/a/b/' .novel/status.json`
    const deep: Record<string, unknown> = { a: { b: { c: { d: { e: { f: { g: "wiki/chapters/ch99.md" } } } } } } }

    const res1 = assessPermissionWriteRisk({
      requestId: "p1",
      sessionId: "sid-1",
      title: "run_shell",
      toolKind: "execute",
      rawParams: {
        cmd: longHeadWrite,
        notes: [longTailWrite, ["chapters/ch02.md", deep]],
        paths: ['"chapters/ch03.md"', "status.json"],
      },
      options: [],
    })
    expect(res1.level).toBe("high")

    const res2 = assessPermissionWriteRisk({
      requestId: "p2",
      sessionId: "sid-1",
      title: "read_only_tool",
      toolKind: "read",
      rawParams: { path: "notes/outline.md", empty: null },
      options: [],
    })
    expect(res2.level).toBe("normal")
  })

  it("covers store-helpers hydrate dedupe, disconnect resumable, mergeServerSlotSnapshot, upsertTranscriptItem & pending text deltas", () => {
    const freshSlots = useAntigravityAcpStore.getState().slots
    const baseSlots = {
      writer: {
        ...freshSlots.writer,
        sessionHistory: [
          { sessionId: "dup-1", cwd: "C:/book", attachedLocalMcp: true, mcpProfile: "writer-sub" as const, createdAt: 500 },
        ],
      },
      reviewer: { ...freshSlots.reviewer },
      architect: { ...freshSlots.architect },
    }
    const hydrated = hydrateSlotsWithPersistedSessions(baseSlots, {
      slots: {
        writer: {
          slot: "writer",
          sessionId: "pers-1",
          cwd: "C:/book",
          attachLocalMcp: true,
          mcpProfile: "writer-sub",
          updatedAt: 900,
        },
      },
      history: {
        writer: [
          { slot: "writer", sessionId: "dup-1", cwd: "C:/book", attachLocalMcp: true, mcpProfile: "writer-sub", updatedAt: 400 },
          { slot: "writer", sessionId: "new-2", cwd: "C:/book", attachLocalMcp: false, mcpProfile: "writer-sub", updatedAt: 800 },
        ],
        reviewer: [],
        architect: [],
      },
    })
    expect(hydrated.writer.sessionHistory.map((h) => h.sessionId)).toEqual(["new-2", "dup-1"])
    expect(hydrated.writer.resumableSessionId).toBe("pers-1")

    expect(buildUnexpectedDisconnectResumable(freshSlots.writer)).toBeNull()
    expect(
      buildUnexpectedDisconnectResumable(hydrated.writer, undefined, "C:/override"),
    ).toMatchObject({ sessionId: "pers-1", cwd: "C:/override", source: "disconnect" })

    const mergedRev = mergeServerSlotSnapshot(freshSlots.reviewer, {
      slot: "reviewer",
      sessionId: "rev-s1",
      cwd: "C:/book",
      attachedLocalMcp: true,
      localMcpProfile: "writer-sub",
      inFlightPrompt: true,
      parentCodeRepoWarning: { repoRoot: "C:/parent", projectPath: "C:/parent/book" },
    } as never)
    expect(mergedRev.mcpProfile).toBe("reviewer")
    expect(mergedRev.readOnly).toBe(true)
    expect(mergedRev.prompting).toBe(true)

    const mergedWriter = mergeServerSlotSnapshot(freshSlots.writer, {
      slot: "writer",
      sessionId: "w-s1",
      cwd: "C:/book",
      attachedLocalMcp: true,
      localMcpProfile: "writer-sub",
    } as never)
    expect(mergedWriter.mcpProfile).toBe("writer-sub")

    const list = [
      { id: "a", role: "assistant" as const, text: "1" },
      { id: "b", role: "assistant" as const, text: "2" },
    ]
    expect(upsertTranscriptItem(list, "a", (x) => ({ ...x, text: "1+" }))[0]?.text).toBe("1+")
    expect(upsertTranscriptItem(list, "b", (x) => ({ ...x, text: "2+" }))[1]?.text).toBe("2+")
    expect(upsertTranscriptItem(list, "c", (x) => ({ ...x, text: "3" })).length).toBe(3)

    const storeState = useAntigravityAcpStore.getState()
    expect(applyPendingTextDeltasToState(storeState, { writer: { text: "hi", thought: "" } })).toBe(storeState)

    const connectedState = {
      ...storeState,
      status: { connected: true, activeSlot: "writer", httpMcpEnabled: true } as never,
    }
    expect(applyPendingTextDeltasToState(connectedState, { writer: { text: "", thought: "" } })).toBe(connectedState)
    const updatedThought = applyPendingTextDeltasToState(connectedState, {
      writer: { text: "", thought: "thinking..." },
    }) as typeof connectedState
    const lastWriterItem = updatedThought.slots.writer.transcript[updatedThought.slots.writer.transcript.length - 1]
    expect(lastWriterItem?.thought).toBe("thinking...")
  })

  it("covers quick-actions recommendations, chapter inference, and bilingual prompts", () => {
    expect(resolveRecommendedQuickAction({ chapterCount: 0, activeProfile: "reviewer" }).reason).toBe("reviewerProfile")
    expect(resolveRecommendedQuickAction({ chapterCount: 0, activeProfile: "architect" }).reason).toBe("architectProfile")
    expect(resolveRecommendedQuickAction({ chapterCount: 0, pendingDraftCount: 2 }).reason).toBe("pendingDrafts")
    expect(resolveRecommendedQuickAction({ chapterCount: 0 }).reason).toBe("noChapters")
    expect(resolveRecommendedQuickAction({ chapterCount: 3 }).reason).toBe("readyNext")

    const inferred = inferChapterContext(
      [
        { name: "empty", path: "empty", is_dir: true, children: [] },
        {
          name: "chapters",
          path: "wiki/chapters",
          is_dir: true,
          children: [
            { name: "01_start.md", path: "wiki/chapters/01_start.md", is_dir: false },
            { name: "ch01_alt.md", path: "wiki/chapters/ch01_alt.md", is_dir: false },
            { name: "第03章.md", path: "wiki/chapters/第03章.md", is_dir: false },
            { name: "notes.md", path: "wiki/chapters/notes.md", is_dir: false },
          ],
        },
      ],
      "wiki/chapters/ch05.md",
    )
    expect(inferred.currentChapter).toBe(5)
    expect(inferred.nextChapter).toBe(6)

    const allIds: WriterQuickActionId[] = [
      "draft_next",
      "review_current",
      "polish_draft",
      "canon_audit",
      "book_setup",
      "workflow_next",
      "arc_plan",
      "extract_snapshot",
    ]
    for (const id of allIds) {
      expect(buildWriterQuickActionPrompt(id, inferred, "zh").length).toBeGreaterThan(20)
      expect(buildWriterQuickActionPrompt(id, inferred, "en").length).toBeGreaterThan(20)
    }
  })

  it("covers handoff-actions multi-draft sorting (L357, L660), abort paths, and auth error catches", async () => {
    const mountedRef = { current: true }
    const promptInputRef = { current: null }
    const setBusy = vi.fn()
    const setError = vi.fn()
    const setAuthRequired = vi.fn()
    const setSlotComposerText = vi.fn()
    const baseCommon = {
      connected: true,
      busy: false,
      workspacePath: "C:/book",
      projectPath: "C:/book",
      statusHttpMcpEnabled: true,
      supportsLoadSession: false,
      enableHttpMcp: true,
      language: "zh",
      mountedRef,
      promptInputRef,
      fetchMcpStatus: vi.fn().mockResolvedValue({ running: true, port: 45871 }),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      appendSystemMessage: vi.fn(),
      setActiveSlot: vi.fn(),
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: tStub,
    }

    // Multiple pending drafts triggers sort comparator in both actions
    mockListChapterDrafts.mockResolvedValue([
      { id: "d1", chapterName: "第1章", content: "c1", status: "ready", createdAt: 10 },
      { id: "d2", chapterName: "第2章", content: "c2", status: "pending", createdAt: 30 },
    ])
    await runHandOffReviewerToWriterAction({ ...baseCommon, writerPrompting: false })
    expect(setSlotComposerText).toHaveBeenCalledWith("writer", expect.stringContaining("第2章"))

    await runPrepareParallelAuditAction({
      ...baseCommon,
      reviewerPrompting: false,
      chapterNextChapter: 3,
    })
    expect(setSlotComposerText).toHaveBeenCalledWith("architect", expect.stringContaining("第2章"))

    // listChapterDrafts rejection + auth error catch
    mockListChapterDrafts.mockRejectedValueOnce(new Error("draft list fail"))
    mockCreateSession.mockRejectedValueOnce(new Error("-32000 Authentication required"))
    await runHandOffReviewerToWriterAction({ ...baseCommon, writerPrompting: false })
    expect(setAuthRequired).toHaveBeenCalledWith(true)

    mockCreateSession.mockRejectedValueOnce(new Error("-32000 Authentication required"))
    await runPrepareParallelAuditAction({
      ...baseCommon,
      reviewerPrompting: false,
      chapterNextChapter: 3,
    })
    expect(setError).toHaveBeenCalled()
  })

  it("covers steward-bridge path/export/maxChars/market_radar validation and post-output filters", async () => {
    const mockToolExecute = vi.fn().mockResolvedValue(
      JSON.stringify({
        content: "A".repeat(400),
        signals: [
          { title: "玄幻热度", genre: "xuanhuan", summary: "升级流" },
          { title: "科幻趋势", genre: "scifi", summary: "赛博" },
        ],
      }),
    )
    const deps = {
      createStewardTools: vi.fn().mockReturnValue([
        { name: "world_studio", execute: mockToolExecute },
        { name: "maintenance_ops_studio", execute: mockToolExecute },
        { name: "research_creative_studio", execute: mockToolExecute },
      ]),
    }

    // world.read_source invalid paths & invalid maxChars
    await expect(
      runStewardBridgeRequest(
        "steward-world-read",
        "C:/book",
        { action: "read_source_file", relativePath: "../secret.txt" },
        deps as never,
      ),
    ).rejects.toThrow("路径非法")

    await expect(
      runStewardBridgeRequest(
        "steward-world-read",
        "C:/book",
        { action: "read_source_file", relativePath: "sources/doc.md", maxChars: 50 },
        deps as never,
      ),
    ).rejects.toThrow("maxChars")

    // world.read_source valid truncation
    const truncated = (await runStewardBridgeRequest(
      "steward-world-read",
      "C:/book",
      { action: "read_source_file", relativePath: "./sources/doc.md", maxChars: 250 },
      deps as never,
    )) as Record<string, unknown>
    expect(truncated.truncated).toBe(true)

    // ops.export_book mode normalization & invalid mode/exportPath
    await runStewardBridgeRequest(
      "steward-ops-write",
      "C:/book",
      { action: "export_book", mode: "full", exportPath: "exports/book.md" },
      deps as never,
    )
    await expect(
      runStewardBridgeRequest(
        "steward-ops-write",
        "C:/book",
        { action: "export_book", mode: "badmode" },
        deps as never,
      ),
    ).rejects.toThrow("导出模式")
    await expect(
      runStewardBridgeRequest(
        "steward-ops-write",
        "C:/book",
        { action: "export_book", exportPath: "chapters/ch01.md" },
        deps as never,
      ),
    ).rejects.toThrow("exports/")

    // research_creative_studio inspect_market_radar filter
    const filtered = (await runStewardBridgeRequest(
      "steward-creative-read",
      "C:/book",
      { action: "inspect_market_radar", query: "升级", genre: "xuanhuan" },
      deps as never,
    )) as { signals: Array<{ title: string }> }
    expect(filtered.signals.length).toBe(1)

    // Additional steward-bridge branches: filePath fallback, no maxChars, non-truncated content, non-string mode, invalid path type, plain-text tool output
    await expect(
      runStewardBridgeRequest(
        "steward-world-read",
        "C:/book",
        { action: "read_source_file", relativePath: 123 as never },
        deps as never,
      ),
    ).rejects.toThrow("路径非法")

    const noMaxChars = (await runStewardBridgeRequest(
      "steward-world-read",
      "C:/book",
      { action: "read_source_file", filePath: "sources/short.md" },
      deps as never,
    )) as Record<string, unknown>
    expect(noMaxChars.truncated).toBeUndefined()

    const highMaxChars = (await runStewardBridgeRequest(
      "steward-world-read",
      "C:/book",
      { action: "read_source_file", filePath: "sources/short.md", maxChars: 2000 },
      deps as never,
    )) as Record<string, unknown>
    expect(highMaxChars.truncated).toBeUndefined()

    await expect(
      runStewardBridgeRequest(
        "steward-ops-write",
        "C:/book",
        { action: "export_book", mode: 42 as never },
        deps as never,
      ),
    ).rejects.toThrow("导出模式")

    await runStewardBridgeRequest(
      "steward-ops-write",
      "C:/book",
      { action: "export_book" },
      deps as never,
    )

    const plainTextDeps = {
      createStewardTools: vi.fn().mockReturnValue([
        { name: "maintenance_ops_studio", execute: vi.fn().mockResolvedValue("plain text result") },
      ]),
    }
    const plainRes = await runStewardBridgeRequest(
      "steward-ops-read",
      "C:/book",
      { action: "inspect_status_dashboard" },
      plainTextDeps as never,
    )
    expect(plainRes).toBeTruthy()
  })

  it("covers persistence no-storage & empty/non-string edge branches, handoff aborted/no-project branches, quick-actions empty-chapter branches, and transcript-sections UI badges", async () => {
    // 1. Persistence extra branches: non-string / empty fields, array slots/history, remove-last-slot deletion
    localStorage.setItem(
      ACP_SLOT_SESSIONS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        workspaces: {
          "c:/emptyws": {
            slots: [],
            history: [],
          },
          "c:/badfields": {
            slots: {
              writer: { slot: "writer", sessionId: 123, cwd: 456 },
              reviewer: { slot: "reviewer", sessionId: "", cwd: "" },
              architect: {
                slot: "architect",
                sessionId: "arch-ok",
                cwd: "C:/badfields",
                lastPrepareId: "",
                lastChapterHint: "line1\nline2",
                updatedAt: Date.now(),
              },
            },
            history: {
              architect: [
                {
                  slot: "architect",
                  sessionId: "arch-ok2",
                  cwd: "C:/badfields",
                  lastPrepareId: "Bearer",
                  lastChapterHint: "",
                  updatedAt: Date.now(),
                },
              ],
            },
          },
        },
      }),
    )
    const loadedBad = loadPersistedAcpSlotSessions("C:/badfields")
    expect(loadedBad.slots.architect?.sessionId).toBe("arch-ok")
    expect(loadPersistedAcpSlotSessions("C:/emptyws").slots).toEqual({})

    // Save single slot with no history, then remove -> deletes workspace entry (L349)
    localStorage.setItem(
      ACP_SLOT_SESSIONS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        workspaces: {
          "c:/solo": {
            slots: {
              writer: { slot: "writer", sessionId: "solo-1", cwd: "C:/solo", updatedAt: Date.now() },
            },
            history: { writer: [], reviewer: [], architect: [] },
          },
        },
      }),
    )
    removePersistedAcpSlotSession("C:/solo", "writer")
    expect(loadPersistedAcpSlotSessions("C:/solo").slots.writer).toBeUndefined()
    savePersistedExtraMcpNames([123 as unknown as string, "valid-mcp"])

    // Simulate unavailable localStorage (L161, L173, L362, L413, L429)
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true })
    try {
      expect(loadPersistedAcpSlotSessions("C:/book").slots).toEqual({})
      expect(loadPersistedExtraMcpNames()).toEqual([])
      savePersistedExtraMcpNames(["weknora"])
      clearPersistedAcpSlotSessions()
    } finally {
      if (origDesc) Object.defineProperty(globalThis, "localStorage", origDesc)
    }

    // 2. Handoff actions: mountedRef=false abort, empty projectPath, undefined createdAt, non-auth error
    const abortedRef = { current: false }
    const baseAbort = {
      connected: true,
      busy: false,
      workspacePath: "C:/book",
      projectPath: "",
      statusHttpMcpEnabled: true,
      supportsLoadSession: false,
      enableHttpMcp: true,
      language: "zh",
      mountedRef: abortedRef,
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn().mockResolvedValue({ running: true, port: 45871 }),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      appendSystemMessage: vi.fn(),
      setActiveSlot: vi.fn(),
      setAuthRequired: vi.fn(),
      setBusy: vi.fn(),
      setError: vi.fn(),
      setMcpStatus: vi.fn(),
      setSlotComposerText: vi.fn(),
      t: tStub,
    }
    await runHandOffReviewerToWriterAction({ ...baseAbort, writerPrompting: false })
    await runPrepareParallelAuditAction({ ...baseAbort, reviewerPrompting: false, chapterNextChapter: 2 })

    // Undefined createdAt sort + non-auth error catch
    const liveRef = { current: true }
    mockListChapterDrafts.mockResolvedValue([
      { id: "da", chapterName: "第1章", content: "x", status: "ready" },
      { id: "db", chapterName: "第2章", content: "y", status: "ready" },
    ])
    mockCreateSession.mockRejectedValueOnce(new Error("network reset"))
    await runHandOffReviewerToWriterAction({ ...baseAbort, mountedRef: liveRef, projectPath: "C:/book", writerPrompting: false })
    mockCreateSession.mockRejectedValueOnce(new Error("network reset"))
    await runPrepareParallelAuditAction({ ...baseAbort, mountedRef: liveRef, projectPath: "C:/book", reviewerPrompting: false, chapterNextChapter: 2 })

    // 3. Quick-actions empty chapter context (zh + en) + component render
    const emptyCtx = inferChapterContext(
      [
        { name: "readme.txt", path: "readme.txt", is_dir: false },
        { name: "ch00.md", path: "chapters/ch00.md", is_dir: false },
      ],
      null,
    )
    expect(emptyCtx.currentChapter).toBeNull()
    for (const id of ["draft_next", "review_current", "polish_draft", "canon_audit", "book_setup", "extract_snapshot"] as WriterQuickActionId[]) {
      expect(buildWriterQuickActionPrompt(id, emptyCtx, "zh").length).toBeGreaterThan(10)
      expect(buildWriterQuickActionPrompt(id, emptyCtx, "en").length).toBeGreaterThan(10)
    }
    const onSelectPrompt = vi.fn()
    render(
      <AntigravityAcpQuickActions
        chapterContext={emptyCtx}
        pendingDraftCount={0}
        activeProfile="writer-sub"
        disabled={false}
        onSelectPrompt={onSelectPrompt}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-quick-action-book_setup"))
    expect(onSelectPrompt).toHaveBeenCalled()

    // 4. Transcript sections banners & message item badges/tools/saving/saved states
    render(
      <>
        <AcpSessionHeaderBanners
          activeSessionId="sid-1"
          authMethods={[]}
          authRequired={false}
          backgroundPermissionSlots={[]}
          busy={false}
          configOptions={[{ id: "model", name: "Model", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }]}
          connected={true}
          cumulativeUsage={{ inputTokens: 200, outputTokens: 100, totalTokens: 300 }}
          currentMode="code"
          error={null}
          handleAuthenticate={vi.fn()}
          handleConfigChange={vi.fn()}
          handleResumeSession={vi.fn()}
          planEntries={[]}
          prompting={false}
          resumableCwd={null}
          resumableSessionId={null}
          resumableSource={null}
          status={null}
          t={tStub}
          workspacePath="C:/book"
        />
        <AcpTranscriptMessageItem
          handleCopyMessage={vi.fn().mockResolvedValue(undefined)}
          handleSaveMessageAsDraft={vi.fn().mockResolvedValue(undefined)}
          hasProjectPath={true}
          isCopied={true}
          isSavingDraft={true}
          isStreamingMessage={false}
          item={{
            id: "msg-rich",
            role: "assistant",
            text: "Generated chapter body",
            thought: "Thinking step",
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            tools: [
              {
                id: "t-fail",
                title: "world.read_source",
                status: "failed",
                rawInput: "{\"filePath\":\"sources/a.md\"}",
                rawOutput: "error reading",
                locations: ["sources/a.md:10"],
              },
              {
                id: "t-run",
                title: "plain_tool",
                status: "in_progress",
              },
            ],
            createdAt: 1,
          }}
          openMessageSnapshotPreview={vi.fn()}
          savedDraftChapter="第2章"
          snapshotCandidate={{ rawJson: "{\"summary\":\"ok\"}", chapterNumber: 2, detectedFields: ["summary"] }}
          t={tStub}
        />
      </>,
    )
    expect(screen.getByTestId("acp-current-mode-badge")).toBeTruthy()
    expect(screen.getByTestId("acp-cumulative-usage-badge")).toBeTruthy()
    expect(screen.getByTestId("acp-msg-usage-msg-rich")).toBeTruthy()
  })
})
