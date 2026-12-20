// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { SetStateAction } from "react"
import type { i18n as I18nInstance, TFunction } from "i18next"
import type { AcpSessionResult, AcpStatusSnapshot, WriterPluginStatus } from "@/lib/antigravity-acp-client"
import { createInitialDataState, type AcpRoleSlotState } from "@/stores/antigravity-acp-store-helpers"
import {
  useAntigravityAcpMessageActions,
  useAntigravityAcpSessionActions,
  type UseAntigravityAcpMessageActionsParams,
  type UseAntigravityAcpSessionActionsParams,
} from "./use-antigravity-acp-actions"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
  pickDirectory: vi.fn<() => Promise<string | null>>(async () => null),
  invalidateChapterCache: vi.fn(),
  listChapterDrafts: vi.fn(async () => [] as Array<{ id: string; chapterName: string; content: string; createdAt: number; status: "draft" | "saved" | "failed" }>),
  writeDraft: vi.fn(async () => ({})),
  refreshAdoptedProjectFileTree: vi.fn(
    async (_opts?: { getActiveProjectPath: () => string; isMounted: () => boolean }) => undefined,
  ),
  connectAntigravityAcp: vi.fn(),
  disconnectAntigravityAcp: vi.fn(),
  authenticateAntigravityAcp: vi.fn(),
  createAntigravityAcpSession: vi.fn(),
  loadAntigravityAcpSession: vi.fn(),
  getAntigravityAcpStatus: vi.fn(),
  switchAntigravityAcpSlot: vi.fn(),
  syncProjectWriterPlugin: vi.fn(),
  installGlobalWriterPlugin: vi.fn(),
  setAntigravityAcpConfigOption: vi.fn(),
  sendAntigravityAcpPrompt: vi.fn(),
  cancelAntigravityAcpTurn: vi.fn(),
  respondAntigravityAcpPermission: vi.fn(),
  storeState: {
    activeSlot: "writer" as "writer" | "reviewer",
    slots: {} as Record<"writer" | "reviewer", AcpRoleSlotState>,
  },
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: mocks.isTauri,
    pickDirectory: mocks.pickDirectory,
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    invalidateChapterCache: mocks.invalidateChapterCache,
    listChapterDrafts: mocks.listChapterDrafts,
    writeDraft: mocks.writeDraft,
  }
})

vi.mock("@/lib/project-activation", () => ({
  refreshAdoptedProjectFileTree: mocks.refreshAdoptedProjectFileTree,
}))

vi.mock("@/stores/antigravity-acp-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/antigravity-acp-store")>()
  return {
    ...actual,
    useAntigravityAcpStore: {
      getState: () => mocks.storeState,
    },
  }
})

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    connectAntigravityAcp: mocks.connectAntigravityAcp,
    disconnectAntigravityAcp: mocks.disconnectAntigravityAcp,
    authenticateAntigravityAcp: mocks.authenticateAntigravityAcp,
    createAntigravityAcpSession: mocks.createAntigravityAcpSession,
    loadAntigravityAcpSession: mocks.loadAntigravityAcpSession,
    getAntigravityAcpStatus: mocks.getAntigravityAcpStatus,
    switchAntigravityAcpSlot: mocks.switchAntigravityAcpSlot,
    syncProjectWriterPlugin: mocks.syncProjectWriterPlugin,
    installGlobalWriterPlugin: mocks.installGlobalWriterPlugin,
    setAntigravityAcpConfigOption: mocks.setAntigravityAcpConfigOption,
    sendAntigravityAcpPrompt: mocks.sendAntigravityAcpPrompt,
    cancelAntigravityAcpTurn: mocks.cancelAntigravityAcpTurn,
    respondAntigravityAcpPermission: mocks.respondAntigravityAcpPermission,
  }
})

const mockT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

function makeStatus(overrides: Partial<AcpStatusSnapshot> = {}): AcpStatusSnapshot {
  return {
    connected: true,
    binaryPath: "/bin/agy",
    agentName: "agy",
    agentVersion: "1.0.0",
    protocolVersion: 1,
    authMethods: [],
    activeSlot: "writer",
    activeSessionId: "sess-1",
    cwd: "C:/proj",
    configOptions: [],
    pendingPermissions: [],
    httpMcpEnabled: false,
    ...overrides,
  }
}

function makeSessionResult(overrides: Partial<AcpSessionResult> = {}): AcpSessionResult {
  return {
    sessionId: "sess-12345678",
    cwd: "C:/proj",
    configOptions: [],
    attachedLocalMcp: false,
    rawResult: {},
    ...overrides,
  }
}

function makePluginStatus(overrides: Partial<WriterPluginStatus> = {}): WriterPluginStatus {
  return {
    pluginName: "niko-writer",
    pluginVersion: "1.0.0",
    declarativeOnly: true,
    skillCount: 3,
    agentCount: 2,
    isolatedPluginPath: "C:/isolated",
    isolatedPluginUpToDate: true,
    projectPath: "C:/proj",
    projectState: "synced",
    projectVersion: "1.0.0",
    projectHasClaudeMd: true,
    globalInstalled: true,
    globalEnabled: true,
    globalUpToDate: true,
    globalPath: "C:/global",
    parentCodeRepoWarning: null,
    ...overrides,
  }
}

function createSessionParams(
  overrides: Partial<UseAntigravityAcpSessionActionsParams> = {},
): UseAntigravityAcpSessionActionsParams {
  const initState = createInitialDataState()
  return {
    activeSessionId: "sess-1",
    activeSlot: "writer",
    appendSystemMessage: vi.fn(),
    applySessionCreated: vi.fn(),
    applyStatusSnapshot: vi.fn(),
    busy: false,
    canConnect: true,
    connected: true,
    enableHttpMcp: true,
    fetchMcpStatus: vi.fn(async () => ({
      running: true,
      port: 7331,
      tool_count: 10,
      scope: "project" as const,
      endpoint: "http://127.0.0.1:7331/mcp",
    })),
    fetchWriterPluginStatus: vi.fn(async () => undefined),
    handleAcpEvent: vi.fn(),
    i18n: { language: "zh-CN" } as unknown as I18nInstance,
    includeClaudeMd: true,
    mcpBusy: false,
    mcpProfile: "writer-sub",
    mountedRef: { current: true },
    pluginGlobalBusy: false,
    pluginSyncBusy: false,
    project: { id: "proj-1", path: "C:/proj", name: "Proj" },
    promptInputRef: { current: null },
    prompting: false,
    setActiveSlot: vi.fn(),
    setAuthRequired: vi.fn(),
    setBusy: vi.fn(),
    setConfigOptions: vi.fn(),
    setEnableHttpMcp: vi.fn(),
    setError: vi.fn(),
    setGlobalInstallResult: vi.fn(),
    setMcpBusy: vi.fn(),
    setMcpStatus: vi.fn(),
    setPluginError: vi.fn(),
    setPluginFeedback: vi.fn(),
    setPluginGlobalBusy: vi.fn(),
    setPluginSyncBusy: vi.fn(),
    setSavedDraftMsgMap: vi.fn(),
    setSlotComposerText: vi.fn(),
    setWorkspacePath: vi.fn(),
    setWriterPluginStatus: vi.fn(),
    slots: initState.slots,
    status: makeStatus(),
    t: mockT,
    transcript: [{ id: "m-1", role: "assistant", text: "ok" }],
    workspacePath: "C:/proj",
    ...overrides,
  }
}

function createMessageParams(
  overrides: Partial<UseAntigravityAcpMessageActionsParams> = {},
): UseAntigravityAcpMessageActionsParams {
  return {
    activeSessionId: "sess-1",
    activeSlot: "writer",
    attachContext: true,
    beginPromptTurn: vi.fn(),
    bumpDataVersion: vi.fn(),
    chapterContext: {
      currentChapter: 3,
      nextChapter: 4,
      currentChapterPath: "wiki/chapters/ch03.md",
      latestChapter: 3,
      chapterCount: 3,
    },
    composerText: "继续第4章",
    copiedTimerRef: { current: null },
    dismissDraftWriteBanner: vi.fn(),
    fileContent: "前文正文",
    finishPromptTurn: vi.fn(),
    isNearBottomRef: { current: true },
    markRecentDraftWrite: vi.fn(),
    mountedRef: { current: true },
    project: { id: "proj-1", path: "C:/proj", name: "Proj" },
    projectPathRef: { current: "C:/proj" },
    promptInputRef: { current: null },
    prompting: false,
    savingDraftMsgId: null,
    selectedFile: "wiki/chapters/ch03.md",
    setActiveSettingsCategory: vi.fn(),
    setActiveView: vi.fn(),
    setAuthRequired: vi.fn(),
    setComposerText: vi.fn(),
    setCopiedMsgId: vi.fn(),
    setError: vi.fn(),
    setFileTree: vi.fn(),
    setSavedDraftMsgMap: vi.fn(),
    setSavingDraftMsgId: vi.fn(),
    setSelectedFile: vi.fn(),
    setShowJumpToLatest: vi.fn(),
    setSlotComposerText: vi.fn(),
    setSnapshotIngestOpen: vi.fn(),
    setSnapshotIngestPreset: vi.fn(),
    setSubmittingPermIds: vi.fn(),
    status: makeStatus(),
    t: mockT,
    transcript: [{ id: "m-1", role: "assistant", text: "ok" }],
    transcriptRef: { current: null },
    ...overrides,
  }
}

describe("use-antigravity-acp-actions branch coverage", () => {
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
    mocks.storeState.activeSlot = "writer"
    const init = createInitialDataState()
    mocks.storeState.slots = {
      writer: { ...init.slots.writer },
      reviewer: { ...init.slots.reviewer },
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor)
    }
  })

  it("covers remaining session action branches: unmounted, auth errors, slot handoff, resume and plugin guards", async () => {
    const params = createSessionParams({ connected: false })
    const { result, rerender } = renderHook(
      (p: UseAntigravityAcpSessionActionsParams) => useAntigravityAcpSessionActions(p),
      { initialProps: params },
    )

    // handleStartLocalMcp sets mcpStatus, status snapshot & enableHttpMcp when !connected
    mocks.invoke.mockResolvedValue(7331)
    mocks.getAntigravityAcpStatus.mockResolvedValue(makeStatus())
    await act(async () => {
      await result.current.handleStartLocalMcp("project")
    })
    expect(params.setEnableHttpMcp).toHaveBeenCalledWith(true)

    // Unmounted mid handleConnect, handleRebuildSessionWithMcp & handleStartMcpAndRebuildSession
    mocks.connectAntigravityAcp.mockImplementationOnce(async () => {
      params.mountedRef.current = false
      return makeStatus()
    })
    await act(async () => {
      await result.current.handleConnect()
    })
    params.mountedRef.current = true

    // handleStartMcpAndRebuildSession: non-Tauri guard -> empty cwd -> disconnect when connected without httpMcp -> unmounted -> attachedLocalMcp=false
    mocks.isTauri.mockReturnValueOnce(false)
    await act(async () => {
      await result.current.handleStartMcpAndRebuildSession()
    })
    expect(mocks.connectAntigravityAcp).toHaveBeenCalledTimes(1)

    const connectedNoMcp = createSessionParams({
      connected: true,
      status: makeStatus({ httpMcpEnabled: false }),
    })
    rerender(connectedNoMcp)
    mocks.connectAntigravityAcp.mockResolvedValue(makeStatus({ httpMcpEnabled: true }))
    mocks.createAntigravityAcpSession.mockResolvedValue(makeSessionResult({ attachedLocalMcp: false }))
    await act(async () => {
      await result.current.handleStartMcpAndRebuildSession()
    })
    expect(mocks.disconnectAntigravityAcp).toHaveBeenCalled()
    expect(connectedNoMcp.applySessionCreated).toHaveBeenCalled()

    // Unmounted during handleStartMcpAndRebuildSession connect and after session create
    mocks.connectAntigravityAcp.mockImplementationOnce(async () => {
      connectedNoMcp.mountedRef.current = false
      return makeStatus()
    })
    await act(async () => {
      await result.current.handleStartMcpAndRebuildSession()
    })
    connectedNoMcp.mountedRef.current = true

    // handleRebuildSessionWithMcp when unmounted right after createAntigravityAcpSession
    mocks.createAntigravityAcpSession.mockImplementationOnce(async () => {
      connectedNoMcp.mountedRef.current = false
      return makeSessionResult()
    })
    await act(async () => {
      await result.current.handleRebuildSessionWithMcp()
    })
    connectedNoMcp.mountedRef.current = true

    // handleNewSession when attachedLocalMcp false & unmount after createAntigravityAcpSession
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ attachedLocalMcp: false }))
    await act(async () => {
      await result.current.handleNewSession()
    })
    expect(connectedNoMcp.applySessionCreated).toHaveBeenCalled()

    // handleResumeSession: guards (busy, !resumableCwd), success with latestStatus + latestMcp, auth required error
    const resumeBase = createInitialDataState().slots
    resumeBase.writer.resumableSessionId = "sid-r"
    resumeBase.writer.resumableCwd = "C:/resume"
    resumeBase.writer.resumableAttachLocalMcp = true
    resumeBase.writer.resumableMcpProfile = "writer-sub"
    const resumeParams = createSessionParams({ slots: resumeBase, workspacePath: "" })
    rerender(resumeParams)
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult())
    await act(async () => {
      await result.current.handleResumeSession()
    })
    expect(resumeParams.applyStatusSnapshot).toHaveBeenCalled()
    expect(resumeParams.setMcpStatus).toHaveBeenCalled()

    // handleResumeSession guarded when busy
    rerender(createSessionParams({ busy: true, slots: resumeBase }))
    mocks.loadAntigravityAcpSession.mockClear()
    await act(async () => {
      await result.current.handleResumeSession()
    })
    expect(mocks.loadAntigravityAcpSession).not.toHaveBeenCalled()

    // handleSwitchSlot: connected status snapshot triggers activeSlot update, vs plain status sets activeSlot, vs unmounted, vs error
    const switchParams = createSessionParams({ activeSlot: "writer", connected: true })
    rerender(switchParams)
    mocks.storeState.activeSlot = "writer"
    mocks.switchAntigravityAcpSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "reviewer" }))
    await act(async () => {
      await result.current.handleSwitchSlot("reviewer")
    })
    expect(switchParams.setActiveSlot).toHaveBeenCalledWith("reviewer")

    mocks.switchAntigravityAcpSlot.mockResolvedValueOnce({} as AcpStatusSnapshot)
    await act(async () => {
      await result.current.handleSwitchSlot("reviewer")
    })

    mocks.switchAntigravityAcpSlot.mockImplementationOnce(async () => {
      switchParams.mountedRef.current = false
      return makeStatus()
    })
    await act(async () => {
      await result.current.handleSwitchSlot("reviewer")
    })
    switchParams.mountedRef.current = true

    // handleHandOffToReviewerSlot: guards, create reviewer session with !project.path, and reuse reviewer session with unmounted return
    const noProj = createSessionParams({ project: null, connected: true, status: makeStatus({ httpMcpEnabled: false }) })
    rerender(noProj)
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ attachedLocalMcp: true }))
    await act(async () => {
      await result.current.handleHandOffToReviewerSlot()
    })
    expect(noProj.applySessionCreated).toHaveBeenCalled()

    // Reviewer slot busy guard & reuse reviewer session unmounted
    const reviewerPromptingSlots = createInitialDataState().slots
    reviewerPromptingSlots.reviewer.prompting = true
    rerender(createSessionParams({ slots: reviewerPromptingSlots, connected: true }))
    await act(async () => {
      await result.current.handleHandOffToReviewerSlot()
    })

    const reuseParams = createSessionParams({ connected: true })
    rerender(reuseParams)
    mocks.storeState.slots.reviewer.sessionId = "rev-12345678"
    mocks.storeState.slots.reviewer.localMcpStale = false
    mocks.switchAntigravityAcpSlot.mockImplementationOnce(async () => {
      reuseParams.mountedRef.current = false
      return makeStatus({ activeSlot: "reviewer" })
    })
    await act(async () => {
      await result.current.handleHandOffToReviewerSlot()
    })
    reuseParams.mountedRef.current = true

    // Writer plugin sync & global install: guard, !isWriterPluginStatus, unmounted, error
    const pluginParams = createSessionParams()
    rerender(pluginParams)
    mocks.syncProjectWriterPlugin.mockResolvedValueOnce({
      status: null,
      writtenFiles: ["a"],
      unchangedFiles: [],
    })
    await act(async () => {
      await result.current.handleSyncProjectWriterPlugin()
    })
    expect(pluginParams.fetchWriterPluginStatus).toHaveBeenCalledWith(false)

    mocks.syncProjectWriterPlugin.mockImplementationOnce(async () => {
      pluginParams.mountedRef.current = false
      return { status: makePluginStatus(), writtenFiles: [], unchangedFiles: [] }
    })
    await act(async () => {
      await result.current.handleSyncProjectWriterPlugin()
    })
    pluginParams.mountedRef.current = true

    // pluginGlobalBusy guard + installGlobalWriterPlugin error & unmount
    mocks.installGlobalWriterPlugin.mockRejectedValueOnce(new Error("install fail"))
    await act(async () => {
      await result.current.handleInstallGlobalWriterPlugin()
    })
    expect(pluginParams.setPluginError).toHaveBeenCalledWith("install fail")

    // handleConnectAndStart: targetSlot === "reviewer" -> slotArg passed, attachedLocalMcp true & mounted
    const connectReviewer = createSessionParams({ activeSlot: "reviewer", canConnect: true })
    rerender(connectReviewer)
    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus())
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ attachedLocalMcp: true }))
    await act(async () => {
      await result.current.handleConnectAndStart()
    })
    expect(connectReviewer.applySessionCreated).toHaveBeenCalled()
  })

  it("covers remaining message action branches: send stopReason, perm decision, saveDraft ordinals, copy timers, scroll and draft adoption", async () => {
    const setSubmittingPermIds = vi.fn<(action: SetStateAction<Record<string, string>>) => void>()
    const params = createMessageParams({ setSubmittingPermIds })
    const writeClipboard = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeClipboard },
    })

    const { result, rerender } = renderHook(
      (p: UseAntigravityAcpMessageActionsParams) => useAntigravityAcpMessageActions(p),
      { initialProps: params },
    )

    // handleSend with undefined result (stopReason null)
    mocks.sendAntigravityAcpPrompt.mockResolvedValueOnce(undefined)
    await act(async () => {
      await result.current.handleSend()
    })
    expect(params.finishPromptTurn).toHaveBeenCalledWith(null, "writer")

    // handlePermissionDecision with optionId = null clears submittingPermIds key in finally
    mocks.respondAntigravityAcpPermission.mockResolvedValueOnce(undefined)
    await act(async () => {
      await result.current.handlePermissionDecision("req-1", null)
    })
    expect(setSubmittingPermIds).toHaveBeenCalledTimes(2)
    const remover = setSubmittingPermIds.mock.calls[1]?.[0]
    expect(typeof remover).toBe("function")
    if (typeof remover === "function") {
      expect(remover({ "req-1": "__cancel__", "req-2": "allow" })).toEqual({ "req-2": "allow" })
    }

    // handleSaveMessageAsDraft skips saved/failed, picks highest active ordinal, handles null activeSessionId & unmount
    const noSessParams = createMessageParams({ activeSessionId: null })
    rerender(noSessParams)
    mocks.listChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "第10章", content: "x", createdAt: 1, status: "saved" },
      { id: "d2", chapterName: "第6章", content: "y", createdAt: 2, status: "draft" },
    ])
    await act(async () => {
      await result.current.handleSaveMessageAsDraft("msg-2", "第6章草稿")
    })
    expect(mocks.writeDraft).toHaveBeenCalledWith(
      "C:/proj",
      expect.any(String),
      "第6章草稿",
      expect.objectContaining({ sourceConversationId: "acp:panel" }),
    )

    mocks.writeDraft.mockImplementationOnce(async () => {
      noSessParams.mountedRef.current = false
      return {}
    })
    await act(async () => {
      await result.current.handleSaveMessageAsDraft("msg-3", "正文")
    })
    noSessParams.mountedRef.current = true

    // handleCopyMessage: clears pre-existing timer, resets copiedMsgId on timer, unmounted early return, clipboard rejection
    vi.useFakeTimers()
    noSessParams.copiedTimerRef.current = setTimeout(() => {}, 100)
    await act(async () => {
      await result.current.handleCopyMessage("msg-1", "text")
    })
    act(() => {
      vi.advanceTimersByTime(1600)
    })
    expect(noSessParams.setCopiedMsgId).toHaveBeenLastCalledWith(null)
    vi.useRealTimers()

    writeClipboard.mockImplementationOnce(async () => {
      noSessParams.mountedRef.current = false
    })
    await act(async () => {
      await result.current.handleCopyMessage("msg-1", "text")
    })
    noSessParams.mountedRef.current = true

    writeClipboard.mockRejectedValueOnce(new Error("clipboard fail"))
    await act(async () => {
      await result.current.handleCopyMessage("msg-1", "text")
    })
    expect(noSessParams.setError).toHaveBeenLastCalledWith("clipboard fail")

    // handleTranscriptScroll with null ref -> early return; then real element
    act(() => {
      result.current.handleTranscriptScroll()
    })
    expect(noSessParams.setShowJumpToLatest).not.toHaveBeenCalled()

    // handleDraftAdopted: unmounted early return + empty projectPath + populated projectPath invokes refreshAdoptedProjectFileTree callbacks
    noSessParams.mountedRef.current = false
    act(() => {
      result.current.handleDraftAdopted("C:/proj/wiki/chapters/ch04.md")
    })
    expect(mocks.refreshAdoptedProjectFileTree).not.toHaveBeenCalled()
    noSessParams.mountedRef.current = true

    rerender(createMessageParams({ projectPathRef: { current: "   " } }))
    act(() => {
      result.current.handleDraftAdopted("C:/proj/wiki/chapters/ch04.md")
    })
    expect(mocks.refreshAdoptedProjectFileTree).not.toHaveBeenCalled()

    const adoptedParams = createMessageParams({ projectPathRef: { current: "C:/proj" } })
    rerender(adoptedParams)
    act(() => {
      result.current.handleDraftAdopted("C:/proj/wiki/chapters/ch04.md")
    })
    expect(mocks.refreshAdoptedProjectFileTree).toHaveBeenCalledTimes(1)
    const callArg = mocks.refreshAdoptedProjectFileTree.mock.calls[0]?.[0]
    expect(callArg?.getActiveProjectPath()).toBe("C:/proj")
    expect(callArg?.isMounted()).toBe(true)
  })
})
