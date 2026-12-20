// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  AcpExtraMcpServerSpec,
  AcpPendingPermission,
  AcpSessionResult,
  AcpStatusSnapshot,
} from "@/lib/antigravity-acp-client"
import { STEWARD_NAVIGATE_EVENT } from "@/lib/mcp/steward-bridge"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import {
  accumulateUsage,
  buildUnexpectedDisconnectResumable,
  clearSlotConnectionState,
  mergeServerSlotSnapshot,
  recordSessionHistory,
  resolveEventTargetSlot,
  resolveSnapshotResumableOverride,
} from "@/stores/antigravity-acp-store-helpers"
import { useWikiStore } from "@/stores/wiki-store"
import {
  assessPermissionWriteRisk,
  normalizeCandidatePath,
} from "./antigravity-acp-permission-helpers"
import { AcpStewardReceiptStrip } from "./antigravity-acp-steward-strip"

const mockInvoke = vi.fn()
const mockConnect = vi.fn()
const mockCreateSession = vi.fn()
const mockLoadSession = vi.fn()
const mockSwitchSlot = vi.fn()
const mockGetStatus = vi.fn()
const mockSendPrompt = vi.fn()
const mockListChapterDrafts = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => true,
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mockListChapterDrafts(...args),
  }
})

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    connectAntigravityAcp: (...args: unknown[]) => mockConnect(...args),
    createAntigravityAcpSession: (...args: unknown[]) => mockCreateSession(...args),
    loadAntigravityAcpSession: (...args: unknown[]) => mockLoadSession(...args),
    switchAntigravityAcpSlot: (...args: unknown[]) => mockSwitchSlot(...args),
    getAntigravityAcpStatus: (...args: unknown[]) => mockGetStatus(...args),
    sendAntigravityAcpPrompt: (...args: unknown[]) => mockSendPrompt(...args),
  }
})

import {
  runLoadHistorySessionAction,
  runRebuildSessionWithMcpAction,
  runResumeSessionAction,
  runSendAcpPromptAction,
} from "./antigravity-acp-action-helpers"
import {
  runHandOffArchitectToWriterAction,
  runHandOffReviewerToWriterAction,
  runPrepareParallelAuditAction,
} from "./antigravity-acp-handoff-actions"

const t = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

function makeStatus(overrides: Partial<AcpStatusSnapshot> = {}): AcpStatusSnapshot {
  return {
    connected: true,
    binaryPath: "agy",
    agentName: "antigravity",
    agentVersion: "1.0.0",
    protocolVersion: 1,
    authMethods: [],
    activeSlot: "writer",
    activeSessionId: "sid-writer-1",
    cwd: "C:/book",
    configOptions: [],
    pendingPermissions: [],
    httpMcpEnabled: true,
    attachedLocalMcp: true,
    localMcpScope: "project",
    localMcpProfile: "writer-sub",
    inFlightPrompt: false,
    supportsLoadSession: true,
    localMcpStale: false,
    localMcpStaleReason: null,
    ...overrides,
  }
}

function makeSessionResult(overrides: Partial<AcpSessionResult> = {}): AcpSessionResult {
  return {
    slot: "writer",
    sessionId: "sid-new-9999",
    cwd: "C:/book",
    configOptions: [],
    attachedLocalMcp: false,
    localMcpScope: null,
    localMcpProfile: "writer-sub",
    rawResult: {},
    ...overrides,
  }
}

const EXTRA_MCP: AcpExtraMcpServerSpec[] = [
  { name: "extra-ro", transport: "http", url: "http://127.0.0.1:9999/mcp", readOnly: true },
]

describe("10D final branch ratchet closure (handoff, actions, permission, store, steward)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAntigravityAcpStore.getState().reset()
    useWikiStore.setState({
      project: { path: "C:/book", name: "Book", createdAt: 0 } as never,
      activeView: "antigravityAcp",
      selectedFile: null,
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("covers antigravity-acp-handoff-actions edge branches (unmount aborts, non-object switch, stale reload fallback, architect/parallel guards)", async () => {
    const applyStatusSnapshot = vi.fn()
    const applySessionCreated = vi.fn()
    const appendSystemMessage = vi.fn()
    const setActiveSlot = vi.fn()
    const setAuthRequired = vi.fn()
    const setBusy = vi.fn()
    const setError = vi.fn()
    const setMcpStatus = vi.fn()
    const setSlotComposerText = vi.fn()
    const clearSavedDraftsForSlot = vi.fn()
    const fetchMcpStatus = vi.fn().mockResolvedValue({ running: true, port: 8000, scope: "project" })
    const focusMock = vi.fn()
    const promptInputRef = { current: { focus: focusMock } as unknown as HTMLTextAreaElement }

    // 1. Reuse writer slot, switch returns non-object AND unmounts mid-flight -> aborted=true in Reviewer->Writer & Architect->Writer
    useAntigravityAcpStore.getState().applyStatusSnapshot(
      makeStatus({
        activeSlot: "reviewer",
        slots: {
          writer: {
            slot: "writer",
            sessionId: "sid-w-reuse",
            cwd: "C:/book",
            configOptions: [],
            pendingPermissions: [],
            attachedLocalMcp: true,
            localMcpProfile: "writer-sub",
            readOnly: false,
            inFlightPrompt: false,
            localMcpStale: false,
          },
          reviewer: {
            slot: "reviewer",
            sessionId: "sid-r-1",
            cwd: "C:/book",
            configOptions: [],
            pendingPermissions: [],
            attachedLocalMcp: true,
            localMcpProfile: "reviewer",
            readOnly: true,
            inFlightPrompt: false,
            localMcpStale: false,
          },
        },
      }),
    )

    const mountedAbortRef = { current: true }
    mockListChapterDrafts.mockResolvedValue([])
    mockSwitchSlot.mockImplementationOnce(async () => {
      mountedAbortRef.current = false
      return null
    })
    await runHandOffReviewerToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/book",
      projectPath: "C:/book",
      statusHttpMcpEnabled: undefined,
      supportsLoadSession: true,
      enableHttpMcp: true,
      language: "zh",
      mountedRef: mountedAbortRef,
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })
    expect(setSlotComposerText).not.toHaveBeenCalled()

    // 2. Reuse writer slot, switch returns non-object while mounted -> still calls setActiveSlot("writer") and skips applyStatusSnapshot
    const mountedRef = { current: true }
    mockSwitchSlot.mockResolvedValueOnce("non-status-string")
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/book",
      chapterNextChapter: 3,
      statusHttpMcpEnabled: undefined,
      supportsLoadSession: true,
      enableHttpMcp: true,
      language: "zh",
      mountedRef,
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })
    expect(applyStatusSnapshot).not.toHaveBeenCalled()
    expect(setActiveSlot).toHaveBeenCalledWith("writer")
    expect(focusMock).toHaveBeenCalled()

    // 3. Architect->Writer abort mid-flight + auth error path + unmount in catch/finally
    const mountedAbortArchRef = { current: true }
    mockSwitchSlot.mockImplementationOnce(async () => {
      mountedAbortArchRef.current = false
      return null
    })
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/book",
      chapterNextChapter: 4,
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "zh",
      mountedRef: mountedAbortArchRef,
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })

    // Auth error while mounted, then non-auth error while unmounted
    mockSwitchSlot.mockRejectedValueOnce(new Error("authentication required"))
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/book",
      chapterNextChapter: 4,
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "zh",
      mountedRef: { current: true },
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })
    expect(setAuthRequired).toHaveBeenCalledWith(true)
    expect(setError).toHaveBeenCalledWith("authentication required")

    const unmountErrRef = { current: true }
    mockSwitchSlot.mockImplementationOnce(async () => {
      unmountErrRef.current = false
      throw new Error("plain failure")
    })
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/book",
      chapterNextChapter: 4,
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "zh",
      mountedRef: unmountErrRef,
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })

    // 4. Stale writer slot with extraMcpServers + full-legacy -> loadSession throws -> createSession returns attachedLocalMcp: false & unmounts during fetchMcpStatus
    useAntigravityAcpStore.getState().applyStatusSnapshot(
      makeStatus({
        activeSlot: "writer",
        slots: {
          writer: {
            slot: "writer",
            sessionId: "sid-w-stale",
            cwd: "C:/book",
            configOptions: [],
            pendingPermissions: [],
            attachedLocalMcp: false,
            localMcpProfile: "full-legacy",
            readOnly: false,
            inFlightPrompt: false,
            localMcpStale: true,
          },
        },
      }),
    )
    useAntigravityAcpStore.getState().setMcpProfile("full-legacy", "writer")
    const unmountAfterMcpRef = { current: true }
    mockLoadSession.mockRejectedValueOnce(new Error("stale load failed"))
    mockCreateSession.mockResolvedValueOnce(
      makeSessionResult({ slot: "writer", sessionId: "sid-w-fresh", attachedLocalMcp: false }),
    )
    fetchMcpStatus.mockImplementationOnce(async () => {
      unmountAfterMcpRef.current = false
      return null
    })
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/book",
      chapterNextChapter: 5,
      statusHttpMcpEnabled: undefined,
      supportsLoadSession: true,
      enableHttpMcp: true,
      allowFullLegacy: true,
      extraMcpServers: EXTRA_MCP,
      language: "zh",
      mountedRef: unmountAfterMcpRef,
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })
    expect(mockLoadSession).toHaveBeenCalled()
    expect(mockCreateSession).toHaveBeenCalled()
    expect(applySessionCreated).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sid-w-fresh" }),
      expect.stringContaining("antigravityAcp.sessionStarted:"),
      "writer",
    )

    // 5. Parallel audit: stale architect with extraMcpServers -> loadSession fails -> createSession attachedLocalMcp=false, switch back returns non-object
    useAntigravityAcpStore.getState().applyStatusSnapshot(
      makeStatus({
        activeSlot: "reviewer",
        slots: {
          reviewer: {
            slot: "reviewer",
            sessionId: "sid-rev-ready",
            cwd: "C:/book",
            configOptions: [],
            pendingPermissions: [],
            attachedLocalMcp: true,
            localMcpProfile: "reviewer",
            readOnly: true,
            inFlightPrompt: false,
            localMcpStale: false,
          },
          architect: {
            slot: "architect",
            sessionId: "sid-arch-stale",
            cwd: "C:/book",
            configOptions: [],
            pendingPermissions: [],
            attachedLocalMcp: false,
            localMcpProfile: "architect",
            readOnly: false,
            inFlightPrompt: false,
            localMcpStale: true,
          },
        },
      }),
    )
    mockSwitchSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "reviewer" }))
    mockLoadSession.mockRejectedValueOnce(new Error("arch stale load fail"))
    mockCreateSession.mockResolvedValueOnce(
      makeSessionResult({ slot: "architect", sessionId: "sid-arch-new", attachedLocalMcp: false }),
    )
    fetchMcpStatus.mockResolvedValueOnce(null)
    mockSwitchSlot.mockResolvedValueOnce("non-status-object")
    await runPrepareParallelAuditAction({
      connected: true,
      busy: false,
      reviewerPrompting: false,
      workspacePath: "C:/book",
      projectPath: "C:/book",
      chapterNextChapter: 6,
      statusHttpMcpEnabled: undefined,
      supportsLoadSession: true,
      enableHttpMcp: true,
      extraMcpServers: EXTRA_MCP,
      language: "zh",
      mountedRef: { current: true },
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })

    // 6. Parallel audit: unmount right after createAntigravityAcpSession (L559 & L648)
    useAntigravityAcpStore.getState().applyStatusSnapshot(
      makeStatus({
        activeSlot: "reviewer",
        slots: {
          reviewer: {
            slot: "reviewer",
            sessionId: "sid-rev-ready",
            cwd: "C:/book",
            configOptions: [],
            pendingPermissions: [],
            attachedLocalMcp: true,
            localMcpProfile: "reviewer",
            readOnly: true,
            inFlightPrompt: false,
            localMcpStale: false,
          },
          architect: {
            slot: "architect",
            sessionId: "",
            cwd: "C:/book",
            configOptions: [],
            pendingPermissions: [],
            attachedLocalMcp: false,
            localMcpProfile: "architect",
            readOnly: false,
            inFlightPrompt: false,
            localMcpStale: true,
          },
        },
      }),
    )
    const unmountArchCreateRef = { current: true }
    mockSwitchSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "reviewer" }))
    mockCreateSession.mockImplementationOnce(async () => {
      unmountArchCreateRef.current = false
      return makeSessionResult({ slot: "architect", sessionId: "sid-arch-unmount", attachedLocalMcp: true })
    })
    await runPrepareParallelAuditAction({
      connected: true,
      busy: false,
      reviewerPrompting: false,
      workspacePath: "C:/book",
      projectPath: "C:/book",
      chapterNextChapter: 6,
      statusHttpMcpEnabled: true,
      supportsLoadSession: false,
      enableHttpMcp: true,
      language: "zh",
      mountedRef: unmountArchCreateRef,
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })

    // 7. Parallel audit: unmount right after switchAntigravityAcpSlot("reviewer") (L576) + fetchMcpStatus unmount (L561)
    const unmountSwitchBackRef = { current: true }
    mockSwitchSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "reviewer" }))
    mockCreateSession.mockResolvedValueOnce(
      makeSessionResult({ slot: "architect", sessionId: "sid-arch-sb", attachedLocalMcp: true }),
    )
    fetchMcpStatus.mockResolvedValueOnce({ running: true, port: 8000, scope: "project" })
    mockSwitchSlot.mockImplementationOnce(async () => {
      unmountSwitchBackRef.current = false
      return makeStatus({ activeSlot: "reviewer" })
    })
    await runPrepareParallelAuditAction({
      connected: true,
      busy: false,
      reviewerPrompting: false,
      workspacePath: "C:/book",
      projectPath: "C:/book",
      chapterNextChapter: 6,
      statusHttpMcpEnabled: true,
      supportsLoadSession: false,
      enableHttpMcp: true,
      language: "zh",
      mountedRef: unmountSwitchBackRef,
      promptInputRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      setSlotComposerText,
      t,
    })
  })

  it("covers antigravity-acp-action-helpers remaining 13 branches", async () => {
    const applyStatusSnapshot = vi.fn()
    const applySessionCreated = vi.fn()
    const clearSavedDraftsForSlot = vi.fn()
    const fetchMcpStatus = vi.fn().mockResolvedValue({ running: true, port: 8000, scope: "project" })
    const setAuthRequired = vi.fn()
    const setBusy = vi.fn()
    const setError = vi.fn()
    const setMcpStatus = vi.fn()
    const beginPromptTurn = vi.fn()
    const finishPromptTurn = vi.fn()
    const setComposerText = vi.fn()

    // 1. runRebuildSessionWithMcpAction with allowFullLegacy=true & full-legacy & no extraMcpServers -> hits L189[0]
    const setEnableHttpMcp = vi.fn()
    mockLoadSession.mockResolvedValueOnce(
      makeSessionResult({ slot: "writer", sessionId: "sid-refresh-legacy", attachedLocalMcp: true }),
    )
    mockGetStatus.mockResolvedValueOnce(makeStatus())
    await runRebuildSessionWithMcpAction({
      startLocalMcpFirst: false,
      busy: false,
      prompting: false,
      workspacePath: "C:/book",
      connected: true,
      statusHttpMcpEnabled: true,
      supportsLoadSession: true,
      activeSessionId: "sid-existing-1",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      transcript: [],
      mountedRef: { current: true },
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setEnableHttpMcp,
      setError,
      setMcpStatus,
      t,
    })
    expect(mockLoadSession).toHaveBeenCalledWith(
      "sid-existing-1",
      "C:/book",
      true,
      "full-legacy",
      undefined,
      true,
    )

    // 2. runResumeSlotSessionAction cold-start persisted: mcp_server_start throws + supportsLoadSession=false (mounted=true & mounted=false)
    useAntigravityAcpStore.getState().hydratePersistedSlotSessions({
      slots: {
        writer: {
          slot: "writer",
          sessionId: "sid-persisted-1",
          cwd: "C:/book",
          attachLocalMcp: true,
          mcpProfile: "writer-sub",
          updatedAt: Date.now(),
        },
      },
      history: { writer: [], reviewer: [], architect: [] },
    })
    const persistedSlots = useAntigravityAcpStore.getState().slots
    mockInvoke.mockRejectedValueOnce(new Error("mcp start failed"))
    mockConnect.mockResolvedValueOnce(makeStatus({ supportsLoadSession: false }))
    await runResumeSessionAction({
      slots: persistedSlots,
      prompting: false,
      busy: false,
      connected: false,
      mcpRunning: false,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t,
    })
    expect(setError).toHaveBeenCalledWith("antigravityAcp.resumeUnsupportedHint")

    // Mounted=false when supportsLoadSession=false (L457[1])
    const resumeUnmountRef = { current: true }
    mockConnect.mockImplementationOnce(async () => {
      resumeUnmountRef.current = false
      return makeStatus({ supportsLoadSession: false })
    })
    await runResumeSessionAction({
      slots: persistedSlots,
      prompting: false,
      busy: false,
      connected: false,
      mcpRunning: true,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: resumeUnmountRef,
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t,
    })

    // 3. runLoadHistorySessionAction guards (empty sid), cold connect mcp_server_start error + supportsLoadSession=false, unmount after Promise.all, auth error
    await runLoadHistorySessionAction({
      sessionId: "   ",
      prompting: false,
      busy: false,
      connected: true,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t,
    })

    mockInvoke.mockRejectedValueOnce(new Error("mcp start err"))
    mockConnect.mockResolvedValueOnce(makeStatus({ supportsLoadSession: false }))
    await runLoadHistorySessionAction({
      sessionId: "sid-hist-1",
      prompting: false,
      busy: false,
      connected: false,
      mcpRunning: false,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t,
    })

    // Unmount during Promise.all in runLoadHistorySessionAction (L570[1])
    const histUnmountRef = { current: true }
    mockLoadSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "sid-hist-2" }))
    mockGetStatus.mockResolvedValueOnce(makeStatus())
    fetchMcpStatus.mockImplementationOnce(async () => {
      histUnmountRef.current = false
      return null
    })
    await runLoadHistorySessionAction({
      sessionId: "sid-hist-2",
      prompting: false,
      busy: false,
      connected: true,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: histUnmountRef,
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t,
    })

    // Auth error catch in runLoadHistorySessionAction (L580-583)
    mockLoadSession.mockRejectedValueOnce(new Error("authentication required"))
    await runLoadHistorySessionAction({
      sessionId: "sid-hist-3",
      prompting: false,
      busy: false,
      connected: true,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t,
    })
    expect(setAuthRequired).toHaveBeenCalledWith(true)

    // 4. runSendAcpPromptAction latest_draft sorting with missing createdAt (L897)
    mockListChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "ch1", content: "draft body 1", status: "pending", createdAt: undefined },
      { id: "d2", chapterName: "ch2", content: "draft body 2", status: "ready", createdAt: undefined },
    ])
    mockSendPrompt.mockResolvedValueOnce({ stopReason: "end_turn" })
    await runSendAcpPromptAction({
      composerText: "continue chapter",
      activeSessionId: "sid-w-1",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      prompting: false,
      attachContext: false,
      attachContextMode: "latest_draft",
      projectPath: "C:/book",
      selectedFile: null,
      fileContent: "",
      beginPromptTurn,
      finishPromptTurn,
      setAuthRequired,
      setSlotComposerText: setComposerText,
      setError,
    })
    expect(mockSendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ contextTitle: "[Draft] ch1" }),
    )
  })

  it("covers antigravity-acp-permission-helpers remaining 14 branches", () => {
    const basePerm = (overrides: Partial<AcpPendingPermission> = {}): AcpPendingPermission => ({
      requestId: "req-1",
      sessionId: "sid-1",
      title: "",
      options: [],
      ...overrides,
    })

    // 1. decodePercentUtf8Once with non-percent characters mixed with %2e
    expect(normalizeCandidatePath("%2enovel/status.json")).toBe(".novel/status.json")

    // 2. rawParams with null, deep recursion (> MAX_WALK_DEPTH), top-level string with shell write signal
    expect(assessPermissionWriteRisk(basePerm({ rawParams: null })).level).toBe("normal")
    expect(
      assessPermissionWriteRisk(
        basePerm({
          toolKind: undefined,
          rawParams: { a: { b: { c: { d: { e: { f: { g: { h: ".novel/status.json" } } } } } } } },
        }),
      ).level,
    ).toBe("normal")
    expect(
      assessPermissionWriteRisk(
        basePerm({
          rawParams: "echo hi > .novel/status.json",
        }),
      ).level,
    ).toBe("high")

    // 3. Long string (> 1024 chars) with shell write signal only in tail (L215[1])
    const longTail = `${"a".repeat(1100)} && echo x > chapters/ch01.md`
    const longRes = assessPermissionWriteRisk(basePerm({ rawParams: longTail }))
    expect(longRes.level).toBe("high")
    expect(longRes.categories).toEqual(["formal_manuscript"])

    // 4. Priority context array exceeding MAX_CANDIDATE_STRINGS (L246, L249) + nested object under path key (L231-232) + >64 path keys (L274)
    const manyPaths = Array.from({ length: 70 }, (_, idx) => `tmp/file-${idx}.txt`)
    const manyPathObj: Record<string, unknown> = {
      path: manyPaths,
      filepath: { inner: "chapters/ch02.md" },
      command: [123, null], // non-string array -> joined === "" (L294[1])
    }
    for (let i = 0; i < 5; i += 1) {
      manyPathObj[`target_path`] = `chapters/ch0${i}.md`
    }
    const priorityRes = assessPermissionWriteRisk(
      basePerm({
        locations: ["   ", "chapters/ch09.md"],
        title: "",
        rawParams: manyPathObj,
      }),
    )
    expect(priorityRes.level).toBe("high")
    expect(priorityRes.categories).toEqual(["formal_manuscript"])

    // Exceed priorityCandidates >= 64 before another string path key hits L274[1]
    const over64Obj: Record<string, unknown> = {
      paths: Array.from({ length: 65 }, (_, i) => `safe/${i}.txt`),
      file: "safe/extra.txt",
      src: { nestedStr: "safe/nested.txt" },
    }
    expect(assessPermissionWriteRisk(basePerm({ rawParams: over64Obj })).level).toBe("normal")
  })

  it("covers antigravity-acp-store remaining 10 branches", () => {
    const store = useAntigravityAcpStore.getState()

    // 1. handleAcpEvent when disconnected
    store.handleAcpEvent({
      kind: "session_update",
      params: { sessionId: "sid-unknown", update: { sessionUpdate: "plan", entries: [] } },
    })

    // 2. Connected state, unknown sessionId with no hintSlot -> resolvedSlot is null
    store.applyStatusSnapshot(
      makeStatus({
        connected: true,
        activeSlot: "writer",
        slots: {
          writer: {
            slot: "writer",
            sessionId: "sid-w-real",
            cwd: "C:/book",
            configOptions: [],
            pendingPermissions: [],
            attachedLocalMcp: true,
            localMcpProfile: "full-legacy",
            readOnly: false,
            inFlightPrompt: false,
          },
        },
      }),
    )
    // Multi-slot snapshot with writer localMcpProfile === "full-legacy" sets allowWriterFullLegacy=true (L544[0])
    expect(useAntigravityAcpStore.getState().allowWriterFullLegacy).toBe(true)

    store.handleAcpEvent({
      kind: "session_update",
      params: { sessionId: "sid-mismatch-other", update: { sessionUpdate: "plan", entries: [] } },
    })

    // 3. tool_call with rawOutput + locations (L459-460)
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: {
        sessionId: "sid-w-real",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "read_file",
          status: "completed",
          rawOutput: { ok: true },
          locations: [{ path: "C:/book/ch1.md" }],
        },
      },
    })
    const tools = useAntigravityAcpStore.getState().slots.writer.transcript[0]?.tools
    expect(tools?.[0]?.rawOutput).toBeTruthy()
    expect(tools?.[0]?.locations).toEqual(["C:/book/ch1.md"])

    // 4. Legacy single-slot snapshot: resumableSlots without source (L587[1]) + localMcpProfile="full-legacy" (L621[0])
    store.reset()
    store.applyStatusSnapshot(
      makeStatus({
        connected: true,
        activeSlot: "writer",
        activeSessionId: null,
        localMcpProfile: "full-legacy",
        resumableSlots: {
          writer: {
            slot: "writer",
            sessionId: "sid-legacy-res",
            cwd: "C:/book",
            attachLocalMcp: true,
            mcpProfile: "writer-sub",
          },
        },
      }),
    )
    expect(useAntigravityAcpStore.getState().allowWriterFullLegacy).toBe(true)
    expect(useAntigravityAcpStore.getState().slots.writer.resumableSource).toBe("disconnect")

    // 5. clearPersistedSlotResume without slotOverride (L1082[1])
    store.clearPersistedSlotResume()
    expect(useAntigravityAcpStore.getState().slots.writer.resumableSessionId).toBeNull()

    // 6. finishPromptTurn when activeAssistantId is null, last transcript item is assistant, usage provided & stopReason null (L791[0], L798[1])
    store.applyStatusSnapshot(makeStatus({ activeSlot: "writer", activeSessionId: "sid-w-2" }))
    store.beginPromptTurn("hello", "writer")
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: {
        sessionId: "sid-w-2",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "assistant reply" },
        },
      },
    })
    store.finishPromptTurn(null, "writer")
    store.finishPromptTurn(null, "writer", { inputTokens: 10, outputTokens: 20, totalTokens: 30 })
    const tr = useAntigravityAcpStore.getState().slots.writer.transcript
    expect(tr[tr.length - 1]?.usage?.totalTokens).toBe(30)

    // 7. setAttachContextMode & recordSavedDraftForMessage without slotOverride (L932[1], L945[1])
    store.setAttachContextMode("selected_file")
    expect(useAntigravityAcpStore.getState().slots.writer.attachContextMode).toBe("selected_file")
    store.recordSavedDraftForMessage("msg-1", "saved ch1")
    expect(useAntigravityAcpStore.getState().slots.writer.savedDraftMsgMap["msg-1"]).toBe("saved ch1")
  })

  it("covers AcpStewardReceiptStrip remaining branches (invalid event, traversal open_file, character/review jumps)", () => {
    const setActiveViewSpy = vi.fn()
    const setSelectedFileSpy = vi.fn()
    useWikiStore.setState({
      project: { path: "C:/book", name: "Book", createdAt: 0 } as never,
      setActiveView: setActiveViewSpy,
      setSelectedFile: setSelectedFileSpy,
    })

    // Seed completed character + review + world tools in transcript
    useAntigravityAcpStore.setState((state) => ({
      ...state,
      transcript: [
        {
          id: "asst-steward",
          role: "assistant",
          text: "done",
          tools: [
            { id: "t-char", title: "character.upsert_aura", status: "completed" },
            { id: "t-antiai", title: "review.update_anti_ai_rule", status: "completed" },
            { id: "t-genre", title: "world.set_genre", status: "completed" },
          ],
        },
      ],
    }))

    render(<AcpStewardReceiptStrip activeSlot="writer" t={t} />)

    // Invalid navigate event detail -> hits L49[0]
    act(() => {
      window.dispatchEvent(new CustomEvent(STEWARD_NAVIGATE_EVENT, { detail: null }))
    })

    // Valid open_file event, click jump with empty projectPath cleared -> hits L95[1] (no setSelectedFile)
    act(() => {
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_file", filePath: "chapters/ch1.md" },
        }),
      )
    })
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(setSelectedFileSpy).toHaveBeenCalled()

    // Dismiss open_file receipt -> now showing character/review/world receipts
    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss-current"))

    // Click through all 3 remaining tool receipts and trigger jump on each
    for (let i = 0; i < 3; i += 1) {
      fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
      const nextBtn = screen.queryByTestId("acp-steward-receipt-next")
      if (nextBtn && !(nextBtn as HTMLButtonElement).disabled) {
        fireEvent.click(nextBtn)
      }
    }
    expect(setActiveViewSpy).toHaveBeenCalledWith("soul")
    expect(setActiveViewSpy).toHaveBeenCalledWith("antiAiRules")
    expect(setActiveViewSpy).toHaveBeenCalledWith("genreLibrary")

    // Also cover planning & world tool jump branches
    cleanup()
    setActiveViewSpy.mockClear()
    useAntigravityAcpStore.setState((state) => ({
      ...state,
      transcript: [
        {
          id: "asst-steward-2",
          role: "assistant",
          text: "done",
          tools: [
            { id: "t-story", title: "planning.upsert_storyline", status: "completed" },
            { id: "t-chron", title: "planning.upsert_chronicle", status: "completed" },
            { id: "t-state", title: "planning.upsert_character_state", status: "completed" },
            { id: "t-beat", title: "planning.upsert_scene_beat", status: "completed" },
            { id: "t-world", title: "world.upsert_section", status: "completed" },
            { id: "t-export", title: "ops.export_book", status: "completed" },
          ],
        },
      ],
    }))
    render(<AcpStewardReceiptStrip activeSlot="writer" t={t} />)
    for (let i = 0; i < 6; i += 1) {
      fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
      const nextBtn = screen.queryByTestId("acp-steward-receipt-next")
      if (nextBtn && !(nextBtn as HTMLButtonElement).disabled) {
        fireEvent.click(nextBtn)
      }
    }
    expect(setActiveViewSpy).toHaveBeenCalledWith("storylineStudio")
    expect(setActiveViewSpy).toHaveBeenCalledWith("storyChronicle")
    expect(setActiveViewSpy).toHaveBeenCalledWith("stateLedger")
    expect(setActiveViewSpy).toHaveBeenCalledWith("sceneBeats")
    expect(setActiveViewSpy).toHaveBeenCalledWith("worldLibrary")
    expect(setActiveViewSpy).toHaveBeenCalledWith("workbench")
  })

  it("covers antigravity-acp-store-helpers remaining 14 branches", () => {
    // 1. accumulateUsage with both cachedTokens undefined (L268[1] x2, L272[1])
    const acc = accumulateUsage(
      { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      { inputTokens: 4, outputTokens: 5, totalTokens: 9 },
    )
    expect(acc).toEqual({ inputTokens: 5, outputTokens: 7, totalTokens: 12 })
    expect("cachedTokens" in acc).toBe(false)

    // 2. recordSessionHistory exceeding SESSION_HISTORY_LIMIT (L283[0])
    const manyHistory = Array.from({ length: 12 }, (_, idx) => ({
      sessionId: `sid-${idx}`,
      cwd: "C:/book",
      attachedLocalMcp: true,
      mcpProfile: "writer-sub" as const,
      createdAt: idx,
    }))
    const trimmed = recordSessionHistory(manyHistory, {
      sessionId: "sid-new",
      cwd: "C:/book",
      attachedLocalMcp: true,
      mcpProfile: "writer-sub",
      createdAt: 999,
    })
    expect(trimmed.length).toBeLessThanOrEqual(manyHistory.length)
    expect(trimmed[0]?.sessionId).toBe("sid-new")

    // 3. resolveEventTargetSlot when no live slot sessions exist (L475[1], L478[0], L478[1])
    useAntigravityAcpStore.getState().reset()
    const freshState = useAntigravityAcpStore.getState()
    expect(resolveEventTargetSlot(freshState, "architect", "sid-orphan")).toBe("architect")
    expect(resolveEventTargetSlot(freshState, null, "sid-orphan")).toBe("writer")

    // 4. clearSlotConnectionState with resumableOverride.source undefined (L544[1])
    const cleared = clearSlotConnectionState(freshState.slots.writer, false, {
      sessionId: "sid-res",
      cwd: "C:/book",
      attachLocalMcp: true,
      mcpProfile: "writer-sub",
    })
    expect(cleared.resumableSource).toBe("disconnect")

    // 5. resolveSnapshotResumableOverride when persisted vs non-persisted (L567[0], L567[1])
    const persistedPrev = {
      ...freshState.slots.writer,
      resumableSessionId: "sid-p",
      resumableSource: "persisted" as const,
    }
    expect(resolveSnapshotResumableOverride(persistedPrev, undefined, true)).toBeUndefined()
    expect(resolveSnapshotResumableOverride(freshState.slots.writer, undefined, true)).toBeNull()

    // 6. buildUnexpectedDisconnectResumable with resumableCwd fallback and null cwd (L636[2], L636[3])
    const withResCwd = buildUnexpectedDisconnectResumable({
      ...freshState.slots.writer,
      sessionId: null,
      cwd: null,
      resumableSessionId: "sid-r1",
      resumableCwd: "C:/res-cwd",
    })
    expect(withResCwd?.cwd).toBe("C:/res-cwd")
    const withNullCwd = buildUnexpectedDisconnectResumable({
      ...freshState.slots.writer,
      sessionId: "sid-r2",
      cwd: null,
      resumableCwd: null,
    })
    expect(withNullCwd?.cwd).toBeNull()

    // 7. mergeServerSlotSnapshot with parentCodeRepoWarning explicitly undefined (L656[1])
    const merged = mergeServerSlotSnapshot(freshState.slots.writer, {
      slot: "writer",
      sessionId: "sid-m1",
      cwd: "C:/book",
      configOptions: [],
      pendingPermissions: [],
      attachedLocalMcp: true,
      readOnly: false,
      inFlightPrompt: false,
      parentCodeRepoWarning: undefined,
    })
    expect(merged.parentCodeRepoWarning).toBeNull()
  })
})
