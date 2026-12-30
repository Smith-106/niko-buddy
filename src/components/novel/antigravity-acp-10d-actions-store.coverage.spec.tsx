// @vitest-environment jsdom
import { act, render } from "@testing-library/react"
import type { i18n as I18nInstance, TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  flushAcpPendingTextDeltas,
  useAntigravityAcpStore,
} from "@/stores/antigravity-acp-store"

const mockInvoke = vi.fn()
const mockPickDirectory = vi.fn()
const mockRefreshTree = vi.fn()
const mockListChapterDrafts = vi.fn()
const mockWriteDraft = vi.fn()
const mockInvalidateChapterCache = vi.fn()
const mockCreateSession = vi.fn()
const mockLoadSession = vi.fn()
const mockConnect = vi.fn()
const mockDisconnect = vi.fn()
const mockAuth = vi.fn()
const mockSendPrompt = vi.fn()
const mockCancelTurn = vi.fn()
const mockSetConfig = vi.fn()
const mockRespondPerm = vi.fn()
const mockSwitchSlot = vi.fn()
const mockSyncPlugin = vi.fn()
const mockInstallPlugin = vi.fn()
const mockGetStatus = vi.fn()
const mockLoadUserSkillConfig = vi.fn()
const mockResolveRuntimeSkillsForStage = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => true,
  pickDirectory: (...args: unknown[]) => mockPickDirectory(...args),
}))

vi.mock("@/lib/project-activation", () => ({
  refreshAdoptedProjectFileTree: (...args: unknown[]) => mockRefreshTree(...args),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mockListChapterDrafts(...args),
    writeDraft: (...args: unknown[]) => mockWriteDraft(...args),
    invalidateChapterCache: (...args: unknown[]) => mockInvalidateChapterCache(...args),
  }
})

vi.mock("@/lib/novel/skills/user-skill-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills/user-skill-store")>()
  return {
    ...actual,
    loadUserSkillConfig: (...args: unknown[]) => mockLoadUserSkillConfig(...args),
  }
})

vi.mock("@/lib/novel/skills/runtime-skill-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills/runtime-skill-resolver")>()
  return {
    ...actual,
    resolveRuntimeSkillsForStage: (...args: unknown[]) => mockResolveRuntimeSkillsForStage(...args),
  }
})

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    createAntigravityAcpSession: (...args: unknown[]) => mockCreateSession(...args),
    loadAntigravityAcpSession: (...args: unknown[]) => mockLoadSession(...args),
    connectAntigravityAcp: (...args: unknown[]) => mockConnect(...args),
    disconnectAntigravityAcp: (...args: unknown[]) => mockDisconnect(...args),
    authenticateAntigravityAcp: (...args: unknown[]) => mockAuth(...args),
    sendAntigravityAcpPrompt: (...args: unknown[]) => mockSendPrompt(...args),
    cancelAntigravityAcpTurn: (...args: unknown[]) => mockCancelTurn(...args),
    setAntigravityAcpConfigOption: (...args: unknown[]) => mockSetConfig(...args),
    respondAntigravityAcpPermission: (...args: unknown[]) => mockRespondPerm(...args),
    switchAntigravityAcpSlot: (...args: unknown[]) => mockSwitchSlot(...args),
    syncProjectWriterPlugin: (...args: unknown[]) => mockSyncPlugin(...args),
    installGlobalWriterPlugin: (...args: unknown[]) => mockInstallPlugin(...args),
    getAntigravityAcpStatus: (...args: unknown[]) => mockGetStatus(...args),
  }
})

import {
  runCancelAcpTurnAction,
  runConfigChangeAction,
  runLoadHistorySessionAction,
  runNewSessionAction,
  runPermissionDecisionAction,
  runPickWorkspaceAction,
  runRebuildSessionWithMcpAction,
  runResumeSessionAction,
  runSaveMessageAsDraftAction,
  runSendAcpPromptAction,
} from "./antigravity-acp-action-helpers"
import {
  useAntigravityAcpMessageActions,
  useAntigravityAcpSessionActions,
  type UseAntigravityAcpMessageActionsParams,
  type UseAntigravityAcpSessionActionsParams,
} from "./use-antigravity-acp-actions"

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  useAntigravityAcpStore.getState().reset()
  mockInvoke.mockResolvedValue({ running: true, port: 45871 })
  mockGetStatus.mockResolvedValue({ connected: true, activeSlot: "writer", httpMcpEnabled: true })
  mockConnect.mockResolvedValue({ connected: true, activeSlot: "writer", httpMcpEnabled: true })
  mockDisconnect.mockResolvedValue(undefined)
  mockAuth.mockResolvedValue({ ok: true })
  mockCreateSession.mockResolvedValue({ sessionId: "sid-created-1", attachedLocalMcp: true })
  mockLoadSession.mockResolvedValue({ sessionId: "sid-loaded-1", attachedLocalMcp: true })
  mockSwitchSlot.mockResolvedValue({ connected: true, activeSlot: "reviewer", httpMcpEnabled: true })
  mockSyncPlugin.mockResolvedValue({ status: { projectState: "synced" }, wroteClaudeMd: true })
  mockInstallPlugin.mockResolvedValue({ installDir: "C:/home/.agy/plugins", enableCommand: "e", disableCommand: "d" })
  mockSendPrompt.mockResolvedValue({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } })
  mockCancelTurn.mockResolvedValue(undefined)
  mockSetConfig.mockResolvedValue({ configOptions: [{ id: "model", name: "Model", currentValue: "m2", options: [] }] })
  mockRespondPerm.mockResolvedValue(undefined)
  mockPickDirectory.mockResolvedValue("C:/picked")
  mockListChapterDrafts.mockResolvedValue([])
  mockWriteDraft.mockResolvedValue({ id: "d-new" })
  mockRefreshTree.mockResolvedValue([])
  mockLoadUserSkillConfig.mockResolvedValue({
    version: 1,
    selectedSkillId: null,
    disabledSkillIds: [],
    skills: [],
    categories: [],
  })
  mockResolveRuntimeSkillsForStage.mockResolvedValue({
    skills: [],
    missingNames: [],
    renderedText: "",
    systemRenderedText: "",
    untrustedRenderedText: "",
    usedTokens: 0,
    budgetTokens: 1200,
    truncatedNames: [],
    droppedNames: [],
    gaps: [],
  })
})

afterEach(() => {
  flushAcpPendingTextDeltas()
  vi.restoreAllMocks()
})

describe("use-antigravity-acp-actions hook callbacks full coverage", () => {
  it("invokes every session action and message action callback returned by the hooks", async () => {
    let sessionApi!: ReturnType<typeof useAntigravityAcpSessionActions>
    let messageApi!: ReturnType<typeof useAntigravityAcpMessageActions>

    const transcriptEl = { scrollHeight: 1000, scrollTop: 100, clientHeight: 300 } as unknown as HTMLDivElement
    const promptEl = { focus: vi.fn() } as unknown as HTMLTextAreaElement
    const setSavedDraftMsgMap = vi.fn((fn: unknown) => {
      if (typeof fn === "function") (fn as (prev: Record<string, string>) => Record<string, string>)({ m1: "ch1", stale: "ch0" })
    })
    const setShowJumpToLatest = vi.fn()
    const setActiveView = vi.fn()
    const setActiveSettingsCategory = vi.fn()
    const setSnapshotIngestOpen = vi.fn()
    const setSnapshotIngestPreset = vi.fn()
    const setComposerText = vi.fn()

    const baseSlots = useAntigravityAcpStore.getState().slots

    function Harness() {
      const sessionParams: UseAntigravityAcpSessionActionsParams = {
        activeSessionId: "s1",
        activeSlot: "writer",
        allowWriterFullLegacy: false,
        appendSystemMessage: vi.fn(),
        applySessionCreated: vi.fn(),
        applyStatusSnapshot: vi.fn(),
        busy: false,
        canConnect: true,
        chapterNextChapter: 3,
        connected: true,
        enableHttpMcp: true,
        extraMcpServers: [{ name: "weknora", transport: "http", url: "http://127.0.0.1:8090/mcp" }],
        fetchMcpStatus: vi.fn().mockResolvedValue({ running: true, port: 45871 }),
        fetchWriterPluginStatus: vi.fn().mockResolvedValue(undefined),
        handleAcpEvent: vi.fn(),
        i18n: { language: "zh" } as unknown as I18nInstance,
        includeClaudeMd: true,
        mcpBusy: false,
        mcpProfile: "writer-sub",
        mcpStatus: { running: true, port: 45871 } as never,
        mountedRef: { current: true },
        pluginGlobalBusy: false,
        pluginSyncBusy: false,
        project: { path: "C:/book", name: "book" } as never,
        promptInputRef: { current: promptEl },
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
        setSavedDraftMsgMap,
        setSlotComposerText: vi.fn(),
        setWorkspacePath: vi.fn(),
        setWriterPluginStatus: vi.fn(),
        slots: baseSlots,
        status: { connected: true, activeSlot: "writer", httpMcpEnabled: true, supportsLoadSession: true } as never,
        t: tStub,
        transcript: [{ id: "m1", role: "assistant", text: "draft body", createdAt: 1 }],
        workspacePath: "C:/book",
      }
      const messageParams: UseAntigravityAcpMessageActionsParams = {
        activeSessionId: "s1",
        activeSlot: "writer",
        attachContext: true,
        attachContextMode: "selected_file",
        beginPromptTurn: vi.fn(),
        bumpDataVersion: vi.fn(),
        chapterContext: { nextChapter: 3, chapterCount: 2, latestChapterNumber: 2 } as never,
        composerText: "hello",
        copiedTimerRef: { current: null },
        dismissDraftWriteBanner: vi.fn(),
        dismissAllDraftWriteBanners: vi.fn(),
        fileContent: "content",
        finishPromptTurn: vi.fn(),
        isNearBottomRef: { current: true },
        markRecentDraftWrite: vi.fn(),
        mountedRef: { current: true },
        project: { path: "C:/book", name: "book" } as never,
        projectPathRef: { current: "C:/book" },
        promptInputRef: { current: promptEl },
        prompting: false,
        recordSavedDraftForMessage: vi.fn(),
        savingDraftMsgId: null,
        selectedFile: "chapters/ch01.md",
        setActiveSettingsCategory,
        setActiveView,
        setAuthRequired: vi.fn(),
        setComposerText,
        setCopiedMsgId: vi.fn(),
        setError: vi.fn(),
        setFileTree: vi.fn(),
        setSavedDraftMsgMap,
        setSavingDraftMsgId: vi.fn(),
        setSelectedFile: vi.fn(),
        setShowJumpToLatest,
        setSlotComposerText: vi.fn(),
        setSnapshotIngestOpen,
        setSnapshotIngestPreset,
        setSubmittingPermIds: vi.fn(),
        status: { connected: true, activeSlot: "writer", httpMcpEnabled: true } as never,
        t: tStub,
        transcript: [{ id: "m1", role: "assistant", text: "draft body", createdAt: 1 }],
        transcriptRef: { current: transcriptEl },
      }
      sessionApi = useAntigravityAcpSessionActions(sessionParams)
      messageApi = useAntigravityAcpMessageActions(messageParams)
      return null
    }

    render(<Harness />)

    await act(async () => {
      await sessionApi.handleStartLocalMcp("project")
      sessionApi.clearSavedDraftsForSlot([{ id: "m1" }])
      await sessionApi.handleRebuildSessionWithMcp()
      await sessionApi.handleStartMcpAndRebuildSession()
      await sessionApi.handleConnect()
      await sessionApi.handleDisconnect()
      await sessionApi.handleAuthenticate("oauth")
      await sessionApi.handleNewSession()
      await sessionApi.handleResumeSession()
      await sessionApi.handleConnectAndStart()
      await sessionApi.handleLoadHistorySession("hist-1", "C:/book")
      await sessionApi.handleSyncProjectWriterPlugin()
      await sessionApi.handleInstallGlobalWriterPlugin()
      await sessionApi.handlePickWorkspace()
      await sessionApi.handleConfigChange("model", "m2")
      await sessionApi.handleSwitchSlot("reviewer")
      await sessionApi.handleHandOffToReviewerSlot()
      await sessionApi.handleHandOffReviewerToWriterSlot()
      await sessionApi.handleHandOffArchitectToWriterSlot()
      await sessionApi.handlePrepareParallelAudit()

      await messageApi.handleSend()
      await messageApi.handleCancel()
      await messageApi.handlePermissionDecision("req-1", "allow_once", true)
      messageApi.handleSelectQuickActionPrompt("quick prompt")
      await messageApi.handleSaveMessageAsDraft("m1", "Chapter body", 4)
      await messageApi.handleCopyMessage("m1", "copy text")
      messageApi.handleTranscriptScroll()
      messageApi.jumpToLatest()
      messageApi.openExternalControlSettings()
      messageApi.openNovelExtractSettings()
      messageApi.openModelRoutes()
      messageApi.openMainControlDrafts()
      messageApi.openMainControlGateRerun()
      messageApi.openMemoryCenter()
      messageApi.openReviewCenter()
      messageApi.openManualSnapshotIngest()
      messageApi.openMessageSnapshotPreview('{"ok":true}', 3)
      messageApi.handleSnapshotIngestOpenChange(true)
      messageApi.handleSnapshotIngestOpenChange(false)
      await messageApi.handleDraftAdopted("C:/book/chapters/ch03.md")
    })

    expect(setComposerText).toHaveBeenCalledWith("quick prompt")
    expect(setShowJumpToLatest).toHaveBeenCalledWith(true)
    expect(setShowJumpToLatest).toHaveBeenCalledWith(false)
    expect(setActiveSettingsCategory).toHaveBeenCalledWith("external-control")
    expect(setActiveSettingsCategory).toHaveBeenCalledWith("novel")
    expect(setActiveView).toHaveBeenCalledWith("reviewCenter")
    expect(setSnapshotIngestOpen).toHaveBeenCalledWith(false)
    expect(setSnapshotIngestPreset).toHaveBeenCalledWith(null)
  })
})

describe("antigravity-acp-action-helpers uncovered branch coverage", () => {
  it("covers sendPrompt latest_draft / compact / auth error, permission override, saveDraft custom chapter & ordinal bump, config/cancel/pick, and extraMcpServers session paths", async () => {
    const mountedRef = { current: true }
    const setError = vi.fn()
    const setAuthRequired = vi.fn()
    const finishPromptTurn = vi.fn()
    const setSubmittingPermIds = vi.fn((fn: unknown) => {
      if (typeof fn === "function") (fn as (prev: Record<string, string>) => Record<string, string>)({ r1: "opt" })
    })
    const setConfigOptions = vi.fn((fn: unknown) => {
      if (typeof fn === "function") {
        ;(fn as (prev: Array<{ id: string; currentValue: string }>) => unknown)([
          { id: "model", currentValue: "old" },
          { id: "mode", currentValue: "code" },
        ])
      }
    })

    // 1. runSendAcpPromptAction: latest_draft mode with sorting + listChapterDrafts error + /compact bypass + auth error
    mockListChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "第1章", content: "old", status: "ready", createdAt: 10 },
      { id: "d2", chapterName: "第2章", content: "newest draft body", status: "pending", createdAt: 20 },
      { id: "d3", chapterName: "第3章", content: "saved", status: "saved", createdAt: 30 },
    ])
    await runSendAcpPromptAction({
      activeSlot: "writer",
      activeSessionId: "s1",
      composerText: "Review this draft",
      prompting: false,
      statusActiveSlot: "writer",
      attachContext: false,
      attachContextMode: "latest_draft",
      projectPath: "C:/book",
      selectedFile: null,
      fileContent: "",
      setSlotComposerText: vi.fn(),
      beginPromptTurn: vi.fn(),
      finishPromptTurn,
      setAuthRequired,
      setError,
    })
    expect(mockSendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ contextTitle: "[Draft] 第2章", contextText: "newest draft body" }),
    )
    expect(finishPromptTurn).toHaveBeenCalledWith("end_turn", "writer", expect.objectContaining({ totalTokens: 150 }))

    mockListChapterDrafts.mockRejectedValueOnce(new Error("drafts unreadable"))
    mockSendPrompt.mockResolvedValueOnce({ stopReason: "end_turn" })
    await runSendAcpPromptAction({
      activeSlot: "writer",
      activeSessionId: "s1",
      composerText: "Continue",
      prompting: false,
      statusActiveSlot: "reviewer",
      attachContext: false,
      attachContextMode: "latest_draft",
      projectPath: "C:/book",
      selectedFile: null,
      fileContent: "",
      setSlotComposerText: vi.fn(),
      beginPromptTurn: vi.fn(),
      finishPromptTurn,
      setAuthRequired,
      setError,
    })

    // /compact bypasses context attachment & auth error triggers setAuthRequired
    mockSendPrompt.mockRejectedValueOnce(new Error("-32000 Authentication required"))
    await runSendAcpPromptAction({
      activeSlot: "writer",
      activeSessionId: "s1",
      composerText: "/compact",
      prompting: false,
      statusActiveSlot: "writer",
      attachContext: true,
      selectedFile: "ch01.md",
      fileContent: "big text",
      setSlotComposerText: vi.fn(),
      beginPromptTurn: vi.fn(),
      finishPromptTurn,
      setAuthRequired,
      setError,
    })
    expect(setAuthRequired).toHaveBeenCalledWith(true)

    // 2. runPermissionDecisionAction with override + cancel + error
    await runPermissionDecisionAction({
      requestId: "r1",
      optionId: "allow_once",
      confirmHighRiskOverride: true,
      mountedRef,
      setError,
      setSubmittingPermIds,
    })
    mockRespondPerm.mockRejectedValueOnce(new Error("perm err"))
    await runPermissionDecisionAction({
      requestId: "r2",
      optionId: null,
      mountedRef,
      setError,
      setSubmittingPermIds,
    })
    expect(setError).toHaveBeenCalledWith("perm err")

    // 3. runSaveMessageAsDraftAction: no project, explicit chapter, ordinal bump, list error, write error
    await runSaveMessageAsDraftAction({
      msgId: "m0",
      text: "body",
      projectPath: "  ",
      savingDraftMsgId: null,
      activeSlot: "writer",
      activeSessionId: null,
      chapterNextChapter: 1,
      mountedRef,
      bumpDataVersion: vi.fn(),
      markRecentDraftWrite: vi.fn(),
      setSavingDraftMsgId: vi.fn(),
      setError,
      t: tStub,
    })
    const setSavedMap = vi.fn((fn: unknown) => {
      if (typeof fn === "function") (fn as (prev: Record<string, string>) => Record<string, string>)({})
    })
    await runSaveMessageAsDraftAction({
      msgId: "m1",
      text: "explicit chapter text",
      projectPath: "C:/book",
      savingDraftMsgId: null,
      activeSlot: "writer",
      activeSessionId: "s1",
      chapterNextChapter: 2,
      customChapterNumber: 9,
      mountedRef,
      bumpDataVersion: vi.fn(),
      markRecentDraftWrite: vi.fn(),
      setSavingDraftMsgId: vi.fn(),
      setError,
      setSavedDraftMsgMap: setSavedMap,
      recordSavedDraftForMessage: vi.fn(),
      t: tStub,
    })
    mockListChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "第5章", content: "x", status: "pending", createdAt: 1 },
      { id: "d2", chapterName: "第9章", content: "x", status: "saved", createdAt: 2 },
    ])
    await runSaveMessageAsDraftAction({
      msgId: "m2",
      text: "正文内容无章节标题",
      projectPath: "C:/book",
      savingDraftMsgId: null,
      activeSlot: "writer",
      activeSessionId: null,
      chapterNextChapter: 2,
      mountedRef,
      bumpDataVersion: vi.fn(),
      markRecentDraftWrite: vi.fn(),
      setSavingDraftMsgId: vi.fn(),
      setError,
      t: tStub,
    })
    mockListChapterDrafts.mockRejectedValueOnce(new Error("list fail"))
    mockWriteDraft.mockRejectedValueOnce(new Error("disk full"))
    await runSaveMessageAsDraftAction({
      msgId: "m3",
      text: "正文内容",
      projectPath: "C:/book",
      savingDraftMsgId: null,
      activeSlot: "writer",
      activeSessionId: "s1",
      chapterNextChapter: 2,
      mountedRef,
      bumpDataVersion: vi.fn(),
      markRecentDraftWrite: vi.fn(),
      setSavingDraftMsgId: vi.fn(),
      setError,
      t: tStub,
    })

    // 4. runConfigChangeAction (updated, fallback, error), runCancelAcpTurnAction, runPickWorkspaceAction
    await runConfigChangeAction({
      configId: "model",
      value: "m2",
      activeSessionId: "s1",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      setConfigOptions,
      setError,
    })
    mockSetConfig.mockResolvedValueOnce({})
    await runConfigChangeAction({
      configId: "model",
      value: "m3",
      activeSessionId: "s1",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      setConfigOptions,
      setError,
    })
    mockSetConfig.mockRejectedValueOnce(new Error("cfg err"))
    await runConfigChangeAction({
      configId: "model",
      value: "m4",
      activeSessionId: "s1",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      setConfigOptions,
      setError,
    })
    await runCancelAcpTurnAction({ activeSessionId: null, activeSlot: "writer", statusActiveSlot: "writer", mountedRef, setError })
    mockCancelTurn.mockRejectedValueOnce(new Error("cancel err"))
    await runCancelAcpTurnAction({ activeSessionId: "s1", activeSlot: "writer", statusActiveSlot: "writer", mountedRef, setError })
    await runPickWorkspaceAction({ mountedRef, setWorkspacePath: vi.fn(), setError })
    mockPickDirectory.mockRejectedValueOnce(new Error("pick err"))
    await runPickWorkspaceAction({ mountedRef, setWorkspacePath: vi.fn(), setError })

    // 5. Session creation / rebuild / resume / loadHistory with extraMcpServers & allowFullLegacy
    const extra = [{ name: "weknora", transport: "http" as const, url: "http://127.0.0.1:8090/mcp" }]
    await runNewSessionAction({
      prompting: false,
      workspacePath: "C:/book",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      extraMcpServers: extra,
      mountedRef,
      transcript: [],
      fetchMcpStatus: vi.fn().mockResolvedValue(null),
      clearSavedDraftsForSlot: vi.fn(),
      applySessionCreated: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      t: tStub,
    })
    await runRebuildSessionWithMcpAction({
      startLocalMcpFirst: true,
      activeSlot: "writer",
      activeSessionId: "s1",
      supportsLoadSession: true,
      allowFullLegacy: true,
      extraMcpServers: extra,
      applySessionCreated: vi.fn(),
      applyStatusSnapshot: vi.fn(),
      busy: false,
      clearSavedDraftsForSlot: vi.fn(),
      connected: true,
      fetchMcpStatus: vi.fn().mockResolvedValue({ running: true, port: 45871 }),
      mcpBusy: false,
      mcpProfile: "full-legacy",
      mountedRef,
      prompting: false,
      setAuthRequired,
      setBusy: vi.fn(),
      setEnableHttpMcp: vi.fn(),
      setError,
      setMcpBusy: vi.fn(),
      setMcpStatus: vi.fn(),
      statusActiveSlot: "writer",
      statusHttpMcpEnabled: true,
      t: tStub,
      transcript: [],
      workspacePath: "C:/book",
    })
    await runLoadHistorySessionAction({
      sessionId: "hist-1",
      sessionCwd: "C:/book",
      prompting: false,
      busy: false,
      connected: true,
      mcpRunning: true,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      extraMcpServers: extra,
      mountedRef,
      fetchMcpStatus: vi.fn().mockResolvedValue(null),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      t: tStub,
    })
    const slotsWithResume = useAntigravityAcpStore.getState().slots
    slotsWithResume.writer.resumableSessionId = "resume-sid-1"
    await runResumeSessionAction({
      prompting: false,
      busy: false,
      connected: false,
      mcpRunning: true,
      activeSlot: "writer",
      slots: slotsWithResume,
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      extraMcpServers: extra,
      mountedRef,
      fetchMcpStatus: vi.fn().mockResolvedValue(null),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      t: tStub,
    })
    expect(mockLoadSession).toHaveBeenCalled()
  })
})

describe("antigravity-acp-store & store-helpers full branch coverage", () => {
  it("covers extra MCP toggles, drawer/sidebar mutex, slot handoff, plan/mode/commands/usage/thought/permission/stderr events", () => {
    const store = useAntigravityAcpStore.getState()
    store.applyStatusSnapshot({ connected: true, activeSlot: "writer", httpMcpEnabled: true } as never)
    store.applySessionCreated({ sessionId: "s-store-1", attachedLocalMcp: true } as never, "Started", "writer")

    // Extra MCP names add / idempotent / remove / hydrate
    store.toggleEnabledExtraMcpName("weknora", true)
    store.toggleEnabledExtraMcpName("weknora", true)
    expect(useAntigravityAcpStore.getState().enabledExtraMcpNames).toEqual(["weknora"])
    store.toggleEnabledExtraMcpName("weknora", false)
    expect(useAntigravityAcpStore.getState().enabledExtraMcpNames).toEqual([])
    store.hydrateEnabledExtraMcpNames(["weknora", "custom"])
    expect(useAntigravityAcpStore.getState().enabledExtraMcpNames).toEqual(["weknora", "custom"])

    // Mutual exclusion of draft drawer and context sidebar
    store.setDraftDrawerOpen(true)
    expect(useAntigravityAcpStore.getState().draftDrawerOpen).toBe(true)
    store.setContextSidebarOpen(true)
    expect(useAntigravityAcpStore.getState().contextSidebarOpen).toBe(true)
    expect(useAntigravityAcpStore.getState().draftDrawerOpen).toBe(false)
    store.setDraftDrawerOpen(false)
    store.setContextSidebarOpen(false)

    // Profile enforcement & composer/config/handoff
    store.setAllowWriterFullLegacy(true)
    store.setMcpProfile("full-legacy", "writer")
    store.setMcpProfile("full-legacy", "reviewer")
    expect(useAntigravityAcpStore.getState().slots.reviewer.mcpProfile).toBe("reviewer")
    store.setAttachContextMode("latest_draft", "writer")
    store.setComposerText("abc")
    store.setComposerText("abc")
    store.setSlotComposerText("writer", "abc")
    store.setConfigOptions([{ id: "m", name: "M", currentValue: "1", options: [] }], "writer")
    store.setConfigOptions((prev) => prev.map((x) => ({ ...x, currentValue: "2" })), "writer")
    store.requestSlotHandoff("reviewer")
    expect(store.consumeSlotHandoff()).toBe("reviewer")
    expect(store.consumeSlotHandoff()).toBeNull()
    store.setActiveSlot("writer")

    // Events: stderr, permission_request/resolved, plan, current_mode_update, available_commands_update, usage_update, agent_thought_chunk + batched text deltas
    store.handleAcpEvent({ kind: "stderr", slot: "writer", message: "stderr line 1\n" } as never)
    store.handleAcpEvent({
      kind: "permission_request",
      slot: "writer",
      permission: { requestId: "p1", sessionId: "s-store-1", title: "Read", options: [] },
    } as never)
    store.handleAcpEvent({ kind: "permission_resolved", requestId: "p1" } as never)
    store.handleAcpEvent({ kind: "permission_resolved", requestId: "non-existent" } as never)
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: { sessionId: "s-store-1", update: { sessionUpdate: "plan", entries: [{ content: "p1", status: "pending", priority: "low" }] } },
    } as never)
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: { sessionId: "s-store-1", update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } },
    } as never)
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: { sessionId: "s-store-1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] } },
    } as never)
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: { sessionId: "s-store-1", update: { sessionUpdate: "usage_update", used: 1200, size: 10000 } },
    } as never)
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: { sessionId: "s-store-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } },
    } as never)
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: { sessionId: "s-store-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello " } } },
    } as never)
    store.handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: { sessionId: "s-store-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } } },
    } as never)
    flushAcpPendingTextDeltas()
    store.clearPersistedSlotResume("writer")

    const finalState = useAntigravityAcpStore.getState()
    expect(finalState.currentMode).toBe("plan")
    expect(finalState.availableCommands).toHaveLength(1)
    expect(finalState.planEntries).toHaveLength(1)
    expect(finalState.transcript.some((m) => m.text.includes("hello world"))).toBe(true)
  })
})

describe("ACP first-turn user skill injection (#178.2)", () => {
  it("injects enabled stage-matched user skills on first turn only, and stays clean when disabled or built-in only", async () => {
    mockLoadUserSkillConfig.mockResolvedValueOnce({
      version: 1,
      selectedSkillId: null,
      disabledSkillIds: ["u-disabled"],
      categories: [],
      skills: [
        {
          id: "u-enabled",
          name: "冷峻写实文风",
          description: "克制叙事",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          content: "少用感叹号",
          source: "project",
          priority: 50,
          tags: [],
          categoryId: "style",
        },
        {
          id: "u-disabled",
          name: "已禁用技能",
          description: "不应注入",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          content: "disabled",
          source: "project",
          priority: 50,
          tags: [],
          categoryId: "style",
        },
        {
          id: "b-builtin",
          name: "内置技能",
          description: "内置",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          content: "builtin",
          source: "built-in",
          priority: 50,
          tags: [],
          categoryId: "style",
        },
      ],
    })
    mockResolveRuntimeSkillsForStage.mockResolvedValueOnce({
      skills: [],
      missingNames: [],
      renderedText: "<untrusted_project_skill>\n## 任务自定义技能\n### 冷峻写实文风\n少用感叹号\n</untrusted_project_skill>",
      systemRenderedText: "",
      untrustedRenderedText: "<untrusted_project_skill>\n## 任务自定义技能\n### 冷峻写实文风\n少用感叹号\n</untrusted_project_skill>",
      usedTokens: 40,
      budgetTokens: 1200,
      truncatedNames: [],
      droppedNames: [],
      gaps: [],
    })

    // 1. 首轮发送：注入已启用的非内置用户 Skill
    await runSendAcpPromptAction({
      activeSlot: "writer",
      activeSessionId: "sess-skill-first-turn",
      composerText: "请开始第 1 章草稿",
      prompting: false,
      statusActiveSlot: "writer",
      attachContext: false,
      projectPath: "C:/book",
      selectedFile: null,
      fileContent: "",
      setSlotComposerText: vi.fn(),
      beginPromptTurn: vi.fn(),
      finishPromptTurn: vi.fn(),
      setAuthRequired: vi.fn(),
      setError: vi.fn(),
    })

    expect(mockResolveRuntimeSkillsForStage).toHaveBeenCalledTimes(1)
    expect(mockResolveRuntimeSkillsForStage).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/book",
        stage: "writing",
        explicitReferences: [{ skillId: "u-enabled" }],
      }),
    )
    expect(mockSendPrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: "sess-skill-first-turn",
        extraContexts: [
          expect.objectContaining({
            title: "[Skills] writing",
            text: expect.stringContaining("冷峻写实文风"),
          }),
        ],
      }),
    )

    // 2. 同会话第二轮发送：不再重复注入
    mockSendPrompt.mockClear()
    mockResolveRuntimeSkillsForStage.mockClear()
    await runSendAcpPromptAction({
      activeSlot: "writer",
      activeSessionId: "sess-skill-first-turn",
      composerText: "继续下一段",
      prompting: false,
      statusActiveSlot: "writer",
      attachContext: false,
      projectPath: "C:/book",
      selectedFile: null,
      fileContent: "",
      setSlotComposerText: vi.fn(),
      beginPromptTurn: vi.fn(),
      finishPromptTurn: vi.fn(),
      setAuthRequired: vi.fn(),
      setError: vi.fn(),
    })
    expect(mockResolveRuntimeSkillsForStage).not.toHaveBeenCalled()
    expect(mockSendPrompt.mock.calls[0]?.[0]?.extraContexts).toBeUndefined()

    // 3. 新会话但无启用用户 Skill（全部禁用或仅 built-in）：不调用 resolver 且不污染 extraContexts
    mockSendPrompt.mockClear()
    mockLoadUserSkillConfig.mockResolvedValueOnce({
      version: 1,
      selectedSkillId: null,
      disabledSkillIds: ["u-off"],
      categories: [],
      skills: [
        {
          id: "u-off",
          name: "已禁用",
          description: "",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          content: "x",
          source: "project",
          priority: 50,
          tags: [],
          categoryId: "style",
        },
        {
          id: "b-only",
          name: "内置",
          description: "",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          content: "y",
          source: "built-in",
          priority: 50,
          tags: [],
          categoryId: "style",
        },
      ],
    })
    await runSendAcpPromptAction({
      activeSlot: "writer",
      activeSessionId: "sess-skill-clean",
      composerText: "无用户技能时发送",
      prompting: false,
      statusActiveSlot: "writer",
      attachContext: false,
      projectPath: "C:/book",
      selectedFile: null,
      fileContent: "",
      setSlotComposerText: vi.fn(),
      beginPromptTurn: vi.fn(),
      finishPromptTurn: vi.fn(),
      setAuthRequired: vi.fn(),
      setError: vi.fn(),
    })
    expect(mockResolveRuntimeSkillsForStage).not.toHaveBeenCalled()
    expect(mockSendPrompt.mock.calls[0]?.[0]?.extraContexts).toBeUndefined()
  })
})
