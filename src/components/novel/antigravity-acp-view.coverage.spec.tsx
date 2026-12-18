/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, waitFor } from "@testing-library/react"

const acpMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
  getAntigravityAcpStatus: vi.fn<() => Promise<unknown>>(async () => null),
  getWriterPluginStatus: vi.fn<() => Promise<unknown>>(async () => null),
  isWriterPluginStatus: vi.fn((_raw: unknown) => false),
  ensureAcpEventListener: vi.fn<() => Promise<void>>(async () => {}),
  applyStatusSnapshot: vi.fn(),
  setError: vi.fn(),
  capturedFetchMcpStatus: null as (() => Promise<unknown>) | null,
  wikiState: {
    project: null as { path: string; name: string } | null,
    fileTree: undefined as unknown[] | undefined,
    selectedFile: null as string | null,
    fileContent: "",
    dataVersion: 0,
    bumpDataVersion: vi.fn(),
    setSelectedFile: vi.fn(),
    setFileTree: vi.fn(),
    setActiveView: vi.fn(),
    setActiveSettingsCategory: vi.fn(),
    llmConfig: undefined,
    novelConfig: undefined,
    embeddingConfig: undefined,
    providerConfigs: undefined,
    defaultLlmModel: undefined as string | undefined,
    aiChatModel: undefined as string | undefined,
  },
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: "zh" } }),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: acpMocks.invoke }))

vi.mock("@/lib/platform", () => ({ isTauri: () => acpMocks.isTauri() }))

vi.mock("@/lib/antigravity-acp-client", () => ({
  ACP_ROLE_SLOTS: ["writer", "reviewer", "architect"],
  getAntigravityAcpStatus: () => acpMocks.getAntigravityAcpStatus(),
  getWriterPluginStatus: () => acpMocks.getWriterPluginStatus(),
  isWriterPluginStatus: (raw: unknown) => acpMocks.isWriterPluginStatus(raw),
}))

vi.mock("@/lib/novel", () => ({
  detectAntigravityMemoryMode: vi.fn(() => ({ mode: "manual" })),
}))

vi.mock("@/components/layout/writing-workspace-widgets", () => ({
  usePendingDraftCount: () => 0,
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: typeof acpMocks.wikiState) => unknown) => selector(acpMocks.wikiState),
}))

vi.mock("@/stores/antigravity-acp-store", () => {
  const storeState = {
    status: null,
    activeSlot: "writer",
    slots: {
      writer: { hasRecentDraftWrite: false, pendingPermissions: [] },
      reviewer: { hasRecentDraftWrite: false, pendingPermissions: [] },
      architect: { hasRecentDraftWrite: false, pendingPermissions: [] },
    },
    transcript: [],
    composerText: "",
    prompting: false,
    stderrLogs: [],
    pendingPermissions: [],
    configOptions: [],
    lastStopReason: null,
    hasRecentDraftWrite: false,
    recentDraftWriteSummary: null,
    lastLocalMcpSkipReason: null,
    activeSessionId: null,
    activeAssistantId: null,
    authRequired: false,
    error: null,
    mcpProfile: "minimal",
    localMcpProfile: "minimal",
    parentCodeRepoWarning: null,
    resumableSessionId: null,
    resumableCwd: null,
    resumableSource: null,
    availableCommands: [],
    applyStatusSnapshot: acpMocks.applyStatusSnapshot,
    applySessionCreated: vi.fn(),
    beginPromptTurn: vi.fn(),
    finishPromptTurn: vi.fn(),
    setActiveSlot: vi.fn(),
    setSlotComposerText: vi.fn(),
    setComposerText: vi.fn(),
    setConfigOptions: vi.fn(),
    setMcpProfile: vi.fn(),
    setAuthRequired: vi.fn(),
    setError: acpMocks.setError,
    clearTranscript: vi.fn(),
    clearStderr: vi.fn(),
    dismissDraftWriteBanner: vi.fn(),
    markRecentDraftWrite: vi.fn(),
    appendSystemMessage: vi.fn(),
    hydratePersistedSlotSessions: vi.fn(),
    clearPersistedSlotResume: vi.fn(),
    handleAcpEvent: vi.fn(),
  }
  return {
    ensureAcpEventListener: () => acpMocks.ensureAcpEventListener(),
    useAntigravityAcpStore: (selector: (s: typeof storeState) => unknown) => selector(storeState),
  }
})

vi.mock("./antigravity-acp-quick-actions", () => ({
  inferChapterContext: vi.fn(() => null),
}))
vi.mock("./antigravity-acp-slot-bar", () => ({ AntigravityAcpSlotBar: () => null }))
vi.mock("./antigravity-snapshot-ingest-dialog", () => ({ AntigravitySnapshotIngestDialog: () => null }))
vi.mock("./antigravity-acp-ops-strips", () => ({ AntigravityAcpOpsPanel: () => null }))
vi.mock("./antigravity-acp-transcript-pane", () => ({ AntigravityAcpTranscriptPane: () => null }))
vi.mock("./antigravity-acp-view-sections", () => ({
  AntigravityAcpHeader: () => null,
  AntigravityAcpStatusCapsule: () => null,
  collectSnapshotCandidates: () => ({}),
  computeAcpOpsStatusMeta: () => ({
    displayedMcpProfile: "minimal",
    effectiveParentRepoWarning: null,
    isArchitectSlot: false,
    isProfileLockedSlot: false,
    isReviewerSlot: false,
    profileChangePending: false,
    opsAttentionCount: 0,
    capsuleStatusText: "",
    mcpStale: false,
  }),
  resolveStopReasonBadge: () => ({ label: "", highlighted: false }),
}))

vi.mock("./use-antigravity-acp-actions", () => ({
  useAntigravityAcpSessionActions: (params: { fetchMcpStatus: () => Promise<unknown> }) => {
    acpMocks.capturedFetchMcpStatus = params.fetchMcpStatus
    return {
      handleInstallGlobalWriterPlugin: vi.fn(),
      handleNewSession: vi.fn(),
      handlePickWorkspace: vi.fn(),
      handleRebuildSessionWithMcp: vi.fn(),
      handleStartLocalMcp: vi.fn(),
      handleStartMcpAndRebuildSession: vi.fn(),
      handleSyncProjectWriterPlugin: vi.fn(),
      handleAuthenticate: vi.fn(),
      handleResumeSession: vi.fn(),
      clearSavedDraftsForSlot: vi.fn(),
      handleDisconnect: vi.fn(),
      handleConnect: vi.fn(),
      handleConnectAndStart: vi.fn(),
      handleSwitchSlot: vi.fn(),
      handleHandOffToReviewerSlot: vi.fn(),
    }
  },
  useAntigravityAcpMessageActions: () => ({
    openExternalControlSettings: vi.fn(),
    openManualSnapshotIngest: vi.fn(),
    openNovelExtractSettings: vi.fn(),
    handleCancel: vi.fn(),
    handleConfigChange: vi.fn(),
    handleCopyMessage: vi.fn(),
    handleDraftAdopted: vi.fn(),
    handlePermissionDecision: vi.fn(),
    handleSaveMessageAsDraft: vi.fn(),
    handleSelectQuickActionPrompt: vi.fn(),
    handleSend: vi.fn(),
    handleTranscriptScroll: vi.fn(),
    jumpToLatest: vi.fn(),
    openMainControlDrafts: vi.fn(),
    openMainControlGateRerun: vi.fn(),
    openMemoryCenter: vi.fn(),
    openMessageSnapshotPreview: vi.fn(),
    openReviewCenter: vi.fn(),
    handleSnapshotIngestOpenChange: vi.fn(),
  }),
}))

import { AntigravityAcpView } from "./antigravity-acp-view"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  acpMocks.isTauri.mockReturnValue(false)
  acpMocks.capturedFetchMcpStatus = null
  acpMocks.invoke.mockResolvedValue({ installed: true, acp_supported: true })
  acpMocks.getAntigravityAcpStatus.mockResolvedValue(null)
  acpMocks.getWriterPluginStatus.mockResolvedValue(null)
  acpMocks.ensureAcpEventListener.mockResolvedValue(undefined)
  acpMocks.wikiState.project = null
  acpMocks.wikiState.fileTree = undefined
  acpMocks.wikiState.selectedFile = null
  acpMocks.wikiState.providerConfigs = undefined
  acpMocks.wikiState.defaultLlmModel = undefined
  acpMocks.wikiState.aiChatModel = undefined
})

afterEach(() => cleanup())

describe("AntigravityAcpView branch coverage", () => {
  it("handles non-Tauri guards, window focus noop, direct fetchMcpStatus null, and undefined wiki store defaults", async () => {
    acpMocks.isTauri.mockReturnValue(false)
    render(<AntigravityAcpView />)

    expect(acpMocks.invoke).not.toHaveBeenCalled()
    expect(acpMocks.ensureAcpEventListener).not.toHaveBeenCalled()
    expect(await acpMocks.capturedFetchMcpStatus?.()).toBeNull()

    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    expect(acpMocks.getAntigravityAcpStatus).not.toHaveBeenCalled()
  })

  it("handles mounted errors, null status snapshots on mount and focus, and transcriptRef null", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    acpMocks.isTauri.mockReturnValue(true)
    acpMocks.getWriterPluginStatus.mockRejectedValueOnce(new Error("plugin err"))
    acpMocks.invoke.mockRejectedValueOnce(new Error("detect err"))
    acpMocks.ensureAcpEventListener.mockRejectedValueOnce(new Error("listener err"))

    const { unmount } = render(<AntigravityAcpView />)
    await waitFor(() => expect(acpMocks.setError).toHaveBeenCalledWith("detect err"))
    await waitFor(() => expect(acpMocks.setError).toHaveBeenCalledWith("listener err"))
    unmount()

    // Null status snapshot on mount (L242) and on focus (L267)
    acpMocks.getAntigravityAcpStatus.mockClear()
    acpMocks.applyStatusSnapshot.mockClear()
    acpMocks.invoke.mockResolvedValue({ installed: true, acp_supported: true })
    acpMocks.getAntigravityAcpStatus.mockResolvedValue(null)
    acpMocks.getWriterPluginStatus.mockResolvedValue(null)
    acpMocks.ensureAcpEventListener.mockResolvedValue(undefined)
    render(<AntigravityAcpView />)
    await waitFor(() => expect(acpMocks.getAntigravityAcpStatus).toHaveBeenCalledTimes(1))
    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => expect(acpMocks.getAntigravityAcpStatus).toHaveBeenCalledTimes(2))
    expect(acpMocks.applyStatusSnapshot).not.toHaveBeenCalled()

    warnSpy.mockRestore()
  })

  it("drops post-unmount resolutions and rejections for writer plugin, refreshState, event listener, and window focus", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    acpMocks.isTauri.mockReturnValue(true)

    // Case A: resolves after unmount (L213, L240, L251, L265)
    const dPluginOk = deferred<unknown>()
    const dDetectOk = deferred<unknown>()
    const dFocusStatus = deferred<unknown>()
    acpMocks.getWriterPluginStatus.mockReturnValueOnce(dPluginOk.promise)
    acpMocks.invoke.mockImplementation((cmd: string) =>
      cmd === "antigravity_cli_detect" ? dDetectOk.promise : Promise.resolve(null),
    )
    acpMocks.getAntigravityAcpStatus
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce(dFocusStatus.promise)

    const viewA = render(<AntigravityAcpView />)
    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    viewA.unmount()
    await act(async () => {
      dPluginOk.resolve(null)
      dDetectOk.resolve({ installed: true, acp_supported: true })
      dFocusStatus.resolve({ connected: true, httpMcpEnabled: true })
    })
    expect(acpMocks.applyStatusSnapshot).not.toHaveBeenCalled()

    // Case B: rejections after unmount (L221 false, L249 false, L251 false, L259 false)
    const dPluginErr = deferred<unknown>()
    const dDetectErr = deferred<unknown>()
    const dListenerErr = deferred<void>()
    acpMocks.getWriterPluginStatus.mockReturnValueOnce(dPluginErr.promise)
    acpMocks.invoke.mockImplementation((cmd: string) =>
      cmd === "antigravity_cli_detect" ? dDetectErr.promise : Promise.resolve(null),
    )
    acpMocks.ensureAcpEventListener.mockReturnValueOnce(dListenerErr.promise)

    const viewB = render(<AntigravityAcpView />)
    viewB.unmount()
    await act(async () => {
      dPluginErr.reject(new Error("late plugin err"))
      dDetectErr.reject(new Error("late detect err"))
      dListenerErr.reject(new Error("late listener err"))
    })
    expect(acpMocks.setError).not.toHaveBeenCalled()

    warnSpy.mockRestore()
  })
})
