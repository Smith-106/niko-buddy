/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, waitFor } from "@testing-library/react"

const acpMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
  getAntigravityAcpStatus: vi.fn<() => Promise<unknown>>(async () => null),
  switchAntigravityAcpSlot: vi.fn<(slot: string) => Promise<unknown>>(async () => null),
  getWriterPluginStatus: vi.fn<() => Promise<unknown>>(async () => null),
  isWriterPluginStatus: vi.fn((_raw: unknown) => false),
  ensureAcpEventListener: vi.fn<() => Promise<void>>(async () => {}),
  applyStatusSnapshot: vi.fn(),
  setError: vi.fn(),
  consumeSlotHandoff: vi.fn<() => string | null>(() => null),
  setActiveSlot: vi.fn(),
  setSlotComposerText: vi.fn(),
  setComposerText: vi.fn(),
  setMcpProfile: vi.fn(),
  setAllowWriterFullLegacy: vi.fn(),
  setDraftDrawerOpen: vi.fn(),
  setContextSidebarOpen: vi.fn(),
  setAttachContextMode: vi.fn(),
  toggleEnabledExtraMcpName: vi.fn(),
  clearTranscript: vi.fn(),
  saveNovelConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  capturedFetchMcpStatus: null as (() => Promise<unknown>) | null,
  capturedHeaderProps: null as Record<string, unknown> | null,
  capturedOpsProps: null as Record<string, unknown> | null,
  capturedTranscriptProps: null as Record<string, unknown> | null,
  capturedSlotBarProps: null as Record<string, unknown> | null,
  capturedCapabilitiesStripProps: null as Record<string, unknown> | null,
  storeStateRef: null as Record<string, unknown> | null,
  wikiState: {
    project: null as { id?: string; path: string; name: string } | null,
    fileTree: undefined as unknown[] | undefined,
    selectedFile: null as string | null,
    fileContent: "",
    dataVersion: 0,
    bumpDataVersion: vi.fn(),
    setSelectedFile: vi.fn(),
    setFileTree: vi.fn(),
    setActiveView: vi.fn(),
    setActiveSettingsCategory: vi.fn(),
    setNovelConfig: vi.fn(),
    llmConfig: undefined,
    novelConfig: undefined as Record<string, unknown> | undefined,
    embeddingConfig: undefined,
    mcpConfig: undefined as { servers: unknown[] } | undefined,
    searchApiConfig: undefined as Record<string, unknown> | undefined,
    offlineMode: false,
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
  switchAntigravityAcpSlot: (slot: string) => acpMocks.switchAntigravityAcpSlot(slot),
  getWriterPluginStatus: () => acpMocks.getWriterPluginStatus(),
  isWriterPluginStatus: (raw: unknown) => acpMocks.isWriterPluginStatus(raw),
}))

vi.mock("@/lib/novel/memory", () => ({
  detectAntigravityMemoryMode: vi.fn(() => ({ mode: "manual" })),
}))

vi.mock("@/lib/project-store", () => ({
  saveNovelConfig: (...args: unknown[]) => acpMocks.saveNovelConfig(...args),
}))

vi.mock("@/components/layout/writing-workspace-widgets", () => ({
  usePendingDraftCount: () => 0,
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: typeof acpMocks.wikiState) => unknown) => selector(acpMocks.wikiState),
}))

vi.mock("@/stores/antigravity-acp-store", () => {
  const storeState = {
    status: null as Record<string, unknown> | null,
    activeSlot: "writer",
    slots: {
      writer: { hasRecentDraftWrite: false, pendingPermissions: [], transcript: [] as unknown[] },
      reviewer: { hasRecentDraftWrite: false, pendingPermissions: [], transcript: [] as unknown[] },
      architect: { hasRecentDraftWrite: false, pendingPermissions: [], transcript: [] as unknown[] },
    },
    transcript: [] as unknown[],
    composerText: "",
    prompting: false,
    stderrLogs: [],
    pendingPermissions: [],
    configOptions: [],
    lastStopReason: null,
    hasRecentDraftWrite: false,
    recentDraftWriteSummary: null,
    lastLocalMcpSkipReason: null,
    activeSessionId: null as string | null,
    activeAssistantId: null,
    authRequired: false,
    error: null,
    mcpProfile: "writer-sub",
    localMcpProfile: "writer-sub",
    allowWriterFullLegacy: false,
    draftDrawerOpen: false,
    contextSidebarOpen: false,
    attachContextMode: "none",
    enabledExtraMcpNames: [] as string[],
    cumulativeUsage: null,
    lastUsage: null,
    currentMode: null,
    planEntries: [],
    sessionHistory: [],
    savedDraftMsgMap: {},
    parentCodeRepoWarning: null,
    resumableSessionId: null,
    resumableCwd: null,
    resumableSource: null,
    availableCommands: [],
    applyStatusSnapshot: acpMocks.applyStatusSnapshot,
    applySessionCreated: vi.fn(),
    beginPromptTurn: vi.fn(),
    finishPromptTurn: vi.fn(),
    consumeSlotHandoff: () => acpMocks.consumeSlotHandoff(),
    setActiveSlot: acpMocks.setActiveSlot,
    setSlotComposerText: acpMocks.setSlotComposerText,
    setComposerText: acpMocks.setComposerText,
    setConfigOptions: vi.fn(),
    setMcpProfile: acpMocks.setMcpProfile,
    setAllowWriterFullLegacy: acpMocks.setAllowWriterFullLegacy,
    setDraftDrawerOpen: acpMocks.setDraftDrawerOpen,
    setContextSidebarOpen: acpMocks.setContextSidebarOpen,
    setAttachContextMode: acpMocks.setAttachContextMode,
    toggleEnabledExtraMcpName: acpMocks.toggleEnabledExtraMcpName,
    hydrateEnabledExtraMcpNames: vi.fn(),
    recordSavedDraftForMessage: vi.fn(),
    dismissAllDraftWriteBanners: vi.fn(),
    setAuthRequired: vi.fn(),
    setError: acpMocks.setError,
    clearTranscript: acpMocks.clearTranscript,
    clearStderr: vi.fn(),
    dismissDraftWriteBanner: vi.fn(),
    markRecentDraftWrite: vi.fn(),
    appendSystemMessage: vi.fn(),
    hydratePersistedSlotSessions: vi.fn(),
    hydratePersistedSlotModelPrefs: vi.fn(),
    setSlotModelPref: vi.fn(),
    setBlindReviewHandoffMode: vi.fn(),
    blindReviewHandoffMode: false,
    clearPersistedSlotResume: vi.fn(),
    handleAcpEvent: vi.fn(),
  }
  acpMocks.storeStateRef = storeState
  const useStore = Object.assign(
    (selector: (s: typeof storeState) => unknown) => selector(storeState),
    { getState: () => storeState },
  )
  return {
    ensureAcpEventListener: () => acpMocks.ensureAcpEventListener(),
    useAntigravityAcpStore: useStore,
  }
})

vi.mock("./antigravity-acp-quick-actions", () => ({
  inferChapterContext: vi.fn(() => null),
}))
vi.mock("./antigravity-acp-slot-bar", () => ({
  AntigravityAcpSlotBar: (props: Record<string, unknown>) => {
    acpMocks.capturedSlotBarProps = props
    return null
  },
}))
vi.mock("./antigravity-snapshot-ingest-dialog", () => ({ AntigravitySnapshotIngestDialog: () => null }))
vi.mock("./antigravity-acp-ops-strips", () => ({
  AntigravityAcpOpsPanel: (props: Record<string, unknown>) => {
    acpMocks.capturedOpsProps = props
    return null
  },
}))
vi.mock("./antigravity-acp-transcript-pane", () => ({
  AntigravityAcpTranscriptPane: (props: Record<string, unknown>) => {
    acpMocks.capturedTranscriptProps = props
    return null
  },
}))
vi.mock("./antigravity-acp-view-sections", () => ({
  AcpCapabilitiesStrip: (props: Record<string, unknown>) => {
    acpMocks.capturedCapabilitiesStripProps = props
    return null
  },
  AntigravityAcpHeader: (props: Record<string, unknown>) => {
    acpMocks.capturedHeaderProps = props
    return null
  },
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
      handleToggleMcpSessionFull: vi.fn(),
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
      handleHandOffReviewerToWriterSlot: vi.fn(),
      handleHandOffArchitectToWriterSlot: vi.fn(),
      handlePrepareParallelAudit: vi.fn(),
      handleConfigChange: vi.fn(),
      handleLoadHistorySession: vi.fn(),
    }
  },
  useAntigravityAcpMessageActions: () => ({
    openExternalControlSettings: vi.fn(),
    openMcpSettings: vi.fn(),
    openWebSearchSettings: vi.fn(),
    openManualSnapshotIngest: vi.fn(),
    openModelRoutes: vi.fn(),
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
  acpMocks.capturedHeaderProps = null
  acpMocks.capturedOpsProps = null
  acpMocks.capturedTranscriptProps = null
  acpMocks.capturedSlotBarProps = null
  acpMocks.capturedCapabilitiesStripProps = null
  acpMocks.consumeSlotHandoff.mockReturnValue(null)
  acpMocks.switchAntigravityAcpSlot.mockResolvedValue(null)
  acpMocks.invoke.mockResolvedValue({ installed: true, acp_supported: true })
  if (acpMocks.storeStateRef) {
    acpMocks.storeStateRef.status = null
    acpMocks.storeStateRef.activeSlot = "writer"
    acpMocks.storeStateRef.transcript = []
    acpMocks.storeStateRef.allowWriterFullLegacy = false
    acpMocks.storeStateRef.enabledExtraMcpNames = []
    acpMocks.storeStateRef.attachContextMode = "none"
  }
  acpMocks.getAntigravityAcpStatus.mockResolvedValue(null)
  acpMocks.getWriterPluginStatus.mockResolvedValue(null)
  acpMocks.ensureAcpEventListener.mockResolvedValue(undefined)
  acpMocks.wikiState.project = null
  acpMocks.wikiState.fileTree = undefined
  acpMocks.wikiState.selectedFile = null
  acpMocks.wikiState.providerConfigs = undefined
  acpMocks.wikiState.searchApiConfig = undefined
  acpMocks.wikiState.offlineMode = false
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
    // Exercise SlotBar onToggleBlindReviewMode callback wiring
    const toggle = acpMocks.capturedSlotBarProps?.onToggleBlindReviewMode as (() => void) | undefined
    toggle?.()
    expect(acpMocks.storeStateRef?.setBlindReviewHandoffMode).toHaveBeenCalledWith(true)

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

  it("Wave 8D-5B: covers fetchMcpStatus error, slot handoff switch failure, clipboard export/handoff, keyboard shortcuts, and view callbacks", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    acpMocks.isTauri.mockReturnValue(true)
    acpMocks.wikiState.project = { path: "E:/BookA", name: "BookA" }
    acpMocks.wikiState.selectedFile = "E:/BookA/wiki/chapters/ch1.md"
    acpMocks.wikiState.fileContent = "第一章内容"
    acpMocks.wikiState.mcpConfig = {
      servers: [
        { id: "ext1", name: "ext1", enabled: true, transport: "http", endpoint: "https://ext.example.com/mcp", tools: [] },
      ],
    }
    acpMocks.storeStateRef!.status = { connected: true, activeSlot: "writer", httpMcpEnabled: true, cwd: "E:/BookA" }
    acpMocks.storeStateRef!.transcript = [{ id: "m1", role: "assistant", text: "正文建议" }]
    acpMocks.storeStateRef!.enabledExtraMcpNames = ["ext1"]
    acpMocks.storeStateRef!.attachContextMode = "selected_file"
    acpMocks.consumeSlotHandoff.mockReturnValueOnce("reviewer")
    acpMocks.switchAntigravityAcpSlot.mockRejectedValueOnce(new Error("switch err"))
    acpMocks.getAntigravityAcpStatus.mockResolvedValueOnce({
      connected: true,
      activeSlot: "writer",
      httpMcpEnabled: true,
      cwd: "E:/BookA",
    })
    acpMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") return Promise.reject(new Error("mcp status err"))
      if (cmd === "antigravity_acp_ecosystem_info") {
        return Promise.resolve({
          available: true,
          cliVersion: "1.6.1",
          mcpServers: [
            { name: "kb", transport: "http", enabled: true },
            { name: "off", transport: "stdio", enabled: false },
          ],
          plugins: [
            { name: "agy-fast", enabled: true, version: "2.1.0" },
            { name: "disabled-p", enabled: false },
          ],
          agents: ["architect-pro"],
        })
      }
      return Promise.resolve({ installed: true, acp_supported: true })
    })

    const view = render(<AntigravityAcpView embedded />)
    await waitFor(() => expect(acpMocks.setActiveSlot).toHaveBeenCalledWith("reviewer"))

    // Keyboard shortcuts
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "3", altKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", ctrlKey: true, shiftKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, shiftKey: true }))
    })
    expect(acpMocks.setDraftDrawerOpen).toHaveBeenCalled()
    expect(acpMocks.setContextSidebarOpen).toHaveBeenCalled()

    // Header / Ops / Transcript / SlotBar callbacks
    const hdr = acpMocks.capturedHeaderProps as Record<string, (...a: unknown[]) => void>
    const ops = acpMocks.capturedOpsProps as Record<string, (...a: unknown[]) => void>
    const tr = acpMocks.capturedTranscriptProps as Record<string, (...a: unknown[]) => void>
    const sb = acpMocks.capturedSlotBarProps as Record<string, (...a: unknown[]) => void>

    await act(async () => {
      hdr.onExportTranscript()
      hdr.onCopyNativeHandoff()
      hdr.onClearTranscript()
      hdr.onRefresh()
      hdr.onDisconnect()
      hdr.onConnect()
      hdr.onConnectAndStart()
      ops.onAllowWriterFullLegacyChange(false)
      ops.handleMcpProfileChange("full-legacy")
      ops.handleMcpProfileChange("writer-sub")
      ops.onToggleExternalMcp("ext1", false)
      ops.onAddExtraDir()
      ops.onRefreshEcosystem()
      ops.onRemoveExtraDir("E:/Extra")
      ops.onSelectedAgentChange("architect")
      ops.onSandboxModeChange(true)
      tr.onDismissError()
      tr.onDismissResumableSession()
      tr.onFallbackContinueSession()
      tr.onForkSession()
      tr.onPickWorkspace()
      tr.onPrefillFixPrompt("修复节奏")
      tr.onRefreshRemoteSessions()
      tr.onSelectChapterFile("E:/BookA/wiki/chapters/ch2.md")
      tr.onSetMode("plan")
      tr.setAttachContext(false)
      tr.setAttachContext((prev: boolean) => !prev)
      tr.setAttachContextMode("none")
      tr.setDraftDrawerOpen(true)
      tr.onToggleOpsExpanded()
      await tr.handleSend()
      await tr.handleSend("with media", {
        images: [{ mimeType: "image/png", dataBase64: "AA==", name: "p.png" }],
        extraFiles: [{ path: "E:/BookA/a.md", name: "a.md" }],
      })
      sb.onHandOffToReviewer()
      sb.onHandOffReviewerToWriter()
      sb.onHandOffArchitectToWriter()
      sb.onPrepareParallelAudit()
      await Promise.resolve()
    })

    // Clipboard failure paths
    writeText.mockRejectedValueOnce(new Error("clip exp err")).mockRejectedValueOnce(new Error("clip hand err"))
    await act(async () => {
      hdr.onExportTranscript()
      hdr.onCopyNativeHandoff()
      await Promise.resolve()
    })
    await waitFor(() => expect(acpMocks.setError).toHaveBeenCalledWith("clip exp err"))

    // Project path switch cleanup branch + searchApiConfig provider labels
    acpMocks.wikiState.searchApiConfig = { provider: "tavily", apiKey: "tvly-key" }
    view.rerender(<AntigravityAcpView />)
    expect(acpMocks.capturedCapabilitiesStripProps?.webSearchProviderLabel).toBe("Tavily")
    acpMocks.wikiState.searchApiConfig = { provider: "serpapi", apiKey: "serp-key" }
    view.rerender(<AntigravityAcpView />)
    expect(acpMocks.capturedCapabilitiesStripProps?.webSearchProviderLabel).toBe("SerpApi")
    acpMocks.wikiState.searchApiConfig = { provider: "searxng", apiKey: "", searXngUrl: "https://search.example.com" }
    view.rerender(<AntigravityAcpView />)
    expect(acpMocks.capturedCapabilitiesStripProps?.webSearchProviderLabel).toBe("SearXNG")
    acpMocks.wikiState.searchApiConfig = { provider: "tavily", apiKey: "" }
    acpMocks.wikiState.project = { path: "E:/BookB", name: "BookB" }
    view.rerender(<AntigravityAcpView />)
    expect(acpMocks.capturedCapabilitiesStripProps?.webSearchProviderLabel).toBeNull()
    view.unmount()
    warnSpy.mockRestore()
  })

  it("covers clipboard double-click timer reset, 1800ms expiry, and fallback continue when disconnected", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.useFakeTimers()
    try {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      })
      acpMocks.isTauri.mockReturnValue(false)
      acpMocks.wikiState.project = { path: "E:/BookC", name: "BookC" }
      acpMocks.storeStateRef!.status = { connected: false, activeSlot: "writer", httpMcpEnabled: false, cwd: "E:/BookC" }
      acpMocks.storeStateRef!.transcript = [{ id: "m2", role: "assistant", text: "导出内容" }]

      const view = render(<AntigravityAcpView />)
      const hdr = acpMocks.capturedHeaderProps as Record<string, (...a: unknown[]) => void>
      const tr = acpMocks.capturedTranscriptProps as Record<string, (...a: unknown[]) => void>

      await act(async () => {
        hdr.onExportTranscript()
        hdr.onCopyNativeHandoff()
        await Promise.resolve()
        // 二次点击命中 clearTimeout(prevTimer) 分支
        hdr.onExportTranscript()
        hdr.onCopyNativeHandoff()
        await Promise.resolve()
      })
      act(() => {
        vi.advanceTimersByTime(1900)
      })
      // connected=false 时走 handleConnectAndStart 分支
      act(() => {
        tr.onFallbackContinueSession()
      })
      // empty transcript & empty workspace early-return branches
      acpMocks.storeStateRef!.transcript = []
      acpMocks.wikiState.project = null
      view.rerender(<AntigravityAcpView />)
      act(() => {
        ;(acpMocks.capturedHeaderProps as Record<string, () => void>).onExportTranscript()
      })
      expect(writeText).toHaveBeenCalledTimes(4)
      view.unmount()
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })

  it("covers remaining slot/transcript undefined guards, handoffSlot switch null/error, and unmount clipboard guards", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      // 1) Null status + handoffSlot -> sets active slot directly (line 395)
      acpMocks.isTauri.mockReturnValue(true)
      acpMocks.consumeSlotHandoff.mockReturnValueOnce("architect")
      acpMocks.getAntigravityAcpStatus.mockResolvedValueOnce(null)
      acpMocks.invoke.mockResolvedValue({ installed: true, acp_supported: true })
      const v1 = render(<AntigravityAcpView />)
      await waitFor(() => expect(acpMocks.setActiveSlot).toHaveBeenCalledWith("architect"))
      v1.unmount()

      // 2) Connected status + handoffSlot + switchAntigravityAcpSlot rejects (line 378-379) + missing slots/transcript keys
      acpMocks.consumeSlotHandoff.mockReturnValueOnce("reviewer")
      acpMocks.getAntigravityAcpStatus.mockResolvedValueOnce({
        connected: true,
        activeSlot: "writer",
        httpMcpEnabled: true,
        cwd: "E:/BookD",
      })
      acpMocks.switchAntigravityAcpSlot.mockRejectedValueOnce(new Error("slot switch err"))
      const origSlots = acpMocks.storeStateRef!.slots
      const origTranscript = acpMocks.storeStateRef!.transcript
      acpMocks.storeStateRef!.slots = {
        writer: { hasRecentDraftWrite: false, transcript: [] },
      }
      acpMocks.storeStateRef!.transcript = undefined
      const v2 = render(<AntigravityAcpView />)
      await waitFor(() => expect(acpMocks.switchAntigravityAcpSlot).toHaveBeenCalledWith("reviewer"))
      v2.unmount()

      // 3) Unmount while clipboard writeText is pending (lines 717, 749) + empty workspace onCopyNativeHandoff (line 735)
      acpMocks.storeStateRef!.slots = origSlots
      acpMocks.storeStateRef!.transcript = [{ id: "m9", role: "assistant", text: "pending clip" }]
      acpMocks.wikiState.project = { path: "", name: "EmptyWs" }
      acpMocks.storeStateRef!.status = { connected: false, activeSlot: "writer", httpMcpEnabled: false, cwd: "" }
      acpMocks.isTauri.mockReturnValue(false)
      let resolveExp!: () => void
      let resolveHand!: () => void
      const writeText = vi.fn()
        .mockImplementationOnce(() => new Promise<void>((r) => { resolveExp = r }))
        .mockImplementationOnce(() => new Promise<void>((r) => { resolveHand = r }))
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

      const v3 = render(<AntigravityAcpView />)
      // Empty ws -> early return at line 735
      act(() => {
        ;(acpMocks.capturedHeaderProps as Record<string, () => void>).onCopyNativeHandoff()
      })
      expect(writeText).not.toHaveBeenCalled()

      acpMocks.wikiState.project = { path: "E:/BookE", name: "BookE" }
      v3.rerender(<AntigravityAcpView />)
      act(() => {
        ;(acpMocks.capturedHeaderProps as Record<string, () => void>).onExportTranscript()
        ;(acpMocks.capturedHeaderProps as Record<string, () => void>).onCopyNativeHandoff()
      })
      v3.unmount()
      await act(async () => {
        resolveExp()
        resolveHand()
        await Promise.resolve()
      })

      // 4) Undefined slots object in buildSlotMetaKey (line 89)
      acpMocks.storeStateRef!.slots = undefined
      acpMocks.storeStateRef!.transcript = origTranscript
      try {
        const v4 = render(<AntigravityAcpView />)
        v4.unmount()
      } catch {
        // render downstream reads slots.writer; buildSlotMetaKey already executed line 89
      } finally {
        acpMocks.storeStateRef!.slots = origSlots
      }
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("handleOneClickEnableHybrid preserves existing nested taskModels and passes project.id + project.path to saveNovelConfig (#193.4a)", async () => {
    acpMocks.saveNovelConfig.mockClear()
    acpMocks.wikiState.setNovelConfig.mockClear()
    acpMocks.isTauri.mockReturnValue(false)
    acpMocks.wikiState.project = { id: "proj-42", path: "E:/Books/MyNovel", name: "MyNovel" }
    acpMocks.wikiState.novelConfig = {
      taskModels: {
        review: "claude-reviewer",
        polish: "sonnet-polish",
        planner: "opus-planner",
        canonAudit: "haiku-canon",
        extract: "",
        summary: "existing-summary-model",
      },
      autoIngestOnSave: false,
    }

    const view = render(<AntigravityAcpView />)
    const tr = acpMocks.capturedTranscriptProps as Record<string, (...a: unknown[]) => void>
    await act(async () => {
      tr.onOneClickEnableHybrid("deepseek-v3")
      await Promise.resolve()
    })

    expect(acpMocks.wikiState.setNovelConfig).toHaveBeenCalledTimes(1)
    const patch = acpMocks.wikiState.setNovelConfig.mock.calls[0]![0] as Record<string, unknown>
    expect(patch).toEqual({
      taskModels: {
        review: "claude-reviewer",
        polish: "sonnet-polish",
        planner: "opus-planner",
        canonAudit: "haiku-canon",
        extract: "deepseek-v3",
        summary: "existing-summary-model",
      },
      autoIngestOnSave: true,
    })
    expect(patch).not.toHaveProperty("extractModel")
    expect(patch).not.toHaveProperty("summaryModel")

    await waitFor(() => {
      expect(acpMocks.saveNovelConfig).toHaveBeenCalledTimes(1)
    })
    expect(acpMocks.saveNovelConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        taskModels: {
          review: "claude-reviewer",
          polish: "sonnet-polish",
          planner: "opus-planner",
          canonAudit: "haiku-canon",
          extract: "deepseek-v3",
          summary: "existing-summary-model",
        },
        autoIngestOnSave: true,
      }),
      "proj-42",
      "E:/Books/MyNovel",
    )
    view.unmount()
  })
})
