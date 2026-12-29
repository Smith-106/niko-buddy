// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { i18n as I18nInstance, TFunction } from "i18next"
import type { AcpConfigOption, AcpSessionResult, AcpStatusSnapshot, WriterPluginGlobalResult, WriterPluginStatus } from "@/lib/antigravity-acp-client"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { createInitialDataState } from "@/stores/antigravity-acp-store-helpers"
import { peekMainControlTabHandoff, clearMainControlTabHandoff } from "./main-control-handoff"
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
  refreshAdoptedProjectFileTree: vi.fn(async () => undefined),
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
    attachedLocalMcp: true,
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
    transcript: [],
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
    composerText: "请继续写第4章",
    copiedTimerRef: { current: null },
    dismissDraftWriteBanner: vi.fn(),
    fileContent: "章节前文内容",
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
    transcript: [],
    transcriptRef: { current: null },
    ...overrides,
  }
}

describe("useAntigravityAcpSessionActions — 全分支覆盖", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
    useAntigravityAcpStore.setState(createInitialDataState())
  })

  afterEach(() => {
    vi.useRealTimers()
    clearMainControlTabHandoff()
  })

  it("handleStartLocalMcp：早退、未连接开启 httpMcp、状态为空与异常/卸载守卫", async () => {
    mocks.isTauri.mockReturnValueOnce(false)
    const paramsEarly = createSessionParams({ connected: false })
    const hook1 = renderHook(() => useAntigravityAcpSessionActions(paramsEarly))
    await act(async () => hook1.result.current.handleStartLocalMcp("project"))
    expect(mocks.invoke).not.toHaveBeenCalled()

    const paramsBusy = createSessionParams({ mcpBusy: true })
    const hookBusy = renderHook(() => useAntigravityAcpSessionActions(paramsBusy))
    await act(async () => hookBusy.result.current.handleStartLocalMcp("read"))
    expect(mocks.invoke).not.toHaveBeenCalled()

    // 未连接成功：打开 enableHttpMcp，兼容 getStatus 拒收与 fetchMcpStatus 返回 null
    mocks.invoke.mockResolvedValueOnce(7332)
    mocks.getAntigravityAcpStatus.mockRejectedValueOnce(new Error("no status"))
    const p2 = createSessionParams({
      connected: false,
      fetchMcpStatus: vi.fn(async () => null),
    })
    const hook2 = renderHook(() => useAntigravityAcpSessionActions(p2))
    await act(async () => hook2.result.current.handleStartLocalMcp("read"))
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_server_start", { scope: "read" })
    expect(p2.setMcpStatus).not.toHaveBeenCalled()
    expect(p2.applyStatusSnapshot).not.toHaveBeenCalled()
    expect(p2.setEnableHttpMcp).toHaveBeenCalledWith(true)
    expect(p2.setMcpBusy).toHaveBeenLastCalledWith(false)

    // 卸载 mid-flight：不写入状态
    const mountedRef = { current: true }
    mocks.invoke.mockImplementationOnce(async () => {
      mountedRef.current = false
      return 7333
    })
    mocks.getAntigravityAcpStatus.mockResolvedValueOnce(makeStatus())
    const pUnmounted = createSessionParams({ mountedRef })
    const hook3 = renderHook(() => useAntigravityAcpSessionActions(pUnmounted))
    await act(async () => hook3.result.current.handleStartLocalMcp("project"))
    expect(pUnmounted.applyStatusSnapshot).not.toHaveBeenCalled()
    expect(pUnmounted.setMcpBusy).toHaveBeenCalledTimes(1)

    // invoke 抛错
    mocks.invoke.mockRejectedValueOnce(new Error("port in use"))
    const pErr = createSessionParams()
    const hook4 = renderHook(() => useAntigravityAcpSessionActions(pErr))
    await act(async () => hook4.result.current.handleStartLocalMcp("project"))
    expect(pErr.setError).toHaveBeenCalledWith("port in use")
  })

  it("handleRebuildSessionWithMcp：早退、空 cwd、先断后连、authRequired 与正常失败", async () => {
    const hGuard = renderHook(() =>
      useAntigravityAcpSessionActions(createSessionParams({ prompting: true })),
    )
    await act(async () => hGuard.result.current.handleRebuildSessionWithMcp())
    expect(mocks.createAntigravityAcpSession).not.toHaveBeenCalled()

    const pNoCwd = createSessionParams({ workspacePath: "   " })
    const hNoCwd = renderHook(() => useAntigravityAcpSessionActions(pNoCwd))
    await act(async () => hNoCwd.result.current.handleRebuildSessionWithMcp())
    expect(pNoCwd.setError).toHaveBeenCalledWith("antigravityAcp.workspaceRequired")

    // 已连接但 httpMcpEnabled=false -> disconnect + connect + createSession (attachedLocalMcp=false)
    mocks.disconnectAntigravityAcp.mockResolvedValueOnce(undefined)
    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus({ httpMcpEnabled: true }))
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ attachedLocalMcp: false }),
    )
    mocks.getAntigravityAcpStatus.mockResolvedValueOnce(makeStatus({ httpMcpEnabled: true }))
    const pRebuild = createSessionParams({
      connected: true,
      status: makeStatus({ httpMcpEnabled: false }),
      transcript: [{ id: "m1", role: "user", text: "hi" }],
    })
    const hRebuild = renderHook(() => useAntigravityAcpSessionActions(pRebuild))
    await act(async () => hRebuild.result.current.handleRebuildSessionWithMcp())
    expect(mocks.disconnectAntigravityAcp).toHaveBeenCalled()
    expect(mocks.connectAntigravityAcp).toHaveBeenCalledWith({ cwd: "C:/proj", enableHttpMcp: true })
    expect(pRebuild.applySessionCreated).toHaveBeenCalledWith(
      expect.any(Object),
      expect.stringContaining("antigravityAcp.sessionStarted:"),
      "writer",
    )

    // 重连失败返回 -32000 认证错误 & connect 后卸载
    mocks.connectAntigravityAcp.mockRejectedValueOnce(new Error("ACP error -32000: auth required"))
    const pAuth = createSessionParams({ connected: false })
    const hAuth = renderHook(() => useAntigravityAcpSessionActions(pAuth))
    await act(async () => hAuth.result.current.handleRebuildSessionWithMcp())
    expect(pAuth.setAuthRequired).toHaveBeenCalledWith(true)
    expect(pAuth.setError).toHaveBeenCalledWith(expect.stringContaining("-32000"))

    // 普通错误 + connect 后卸载早退
    mocks.createAntigravityAcpSession.mockClear()
    const mountedRef = { current: true }
    mocks.connectAntigravityAcp.mockImplementationOnce(async () => {
      mountedRef.current = false
      return makeStatus({ httpMcpEnabled: true })
    })
    const pUnmount = createSessionParams({ connected: false, mountedRef })
    const hUnmount = renderHook(() => useAntigravityAcpSessionActions(pUnmount))
    await act(async () => hUnmount.result.current.handleRebuildSessionWithMcp())
    expect(mocks.createAntigravityAcpSession).not.toHaveBeenCalled()
  })

  it("handleStartMcpAndRebuildSession：早退、空 cwd、一键拉起+重建与认证异常", async () => {
    mocks.isTauri.mockReturnValueOnce(false)
    const hNonTauri = renderHook(() => useAntigravityAcpSessionActions(createSessionParams()))
    await act(async () => hNonTauri.result.current.handleStartMcpAndRebuildSession())
    expect(mocks.invoke).not.toHaveBeenCalled()

    const pNoCwd = createSessionParams({ workspacePath: "" })
    const hNoCwd = renderHook(() => useAntigravityAcpSessionActions(pNoCwd))
    await act(async () => hNoCwd.result.current.handleStartMcpAndRebuildSession())
    expect(pNoCwd.setError).toHaveBeenCalledWith("antigravityAcp.workspaceRequired")

    // 成功路径：已连接且 httpMcpEnabled=true 直接创建 session + attachedLocalMcp=true
    mocks.invoke.mockResolvedValueOnce(7335)
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ attachedLocalMcp: true }),
    )
    mocks.getAntigravityAcpStatus.mockRejectedValueOnce(new Error("skip status"))
    const pOk = createSessionParams({
      connected: true,
      status: makeStatus({ httpMcpEnabled: true }),
      fetchMcpStatus: vi.fn(async () => null),
    })
    const hOk = renderHook(() => useAntigravityAcpSessionActions(pOk))
    await act(async () => hOk.result.current.handleStartMcpAndRebuildSession())
    expect(pOk.applySessionCreated).toHaveBeenCalledWith(
      expect.any(Object),
      expect.stringContaining("sessionStartedWithMcp"),
      "writer",
    )
    expect(pOk.setMcpBusy).toHaveBeenLastCalledWith(false)
    expect(pOk.setBusy).toHaveBeenLastCalledWith(false)

    // disconnected 分支 + -32000 报错
    mocks.invoke.mockResolvedValueOnce(7335)
    mocks.disconnectAntigravityAcp.mockResolvedValueOnce(undefined)
    mocks.connectAntigravityAcp.mockRejectedValueOnce(new Error("-32000 unauthenticated"))
    const pFail = createSessionParams({
      connected: true,
      status: makeStatus({ httpMcpEnabled: false }),
    })
    const hFail = renderHook(() => useAntigravityAcpSessionActions(pFail))
    await act(async () => hFail.result.current.handleStartMcpAndRebuildSession())
    expect(pFail.setAuthRequired).toHaveBeenCalledWith(true)
    expect(pFail.setError).toHaveBeenCalledWith("-32000 unauthenticated")
  })

  it("handleConnect / handleDisconnect / handleAuthenticate：成功与异常路径", async () => {
    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus())
    const pConn = createSessionParams({
      workspacePath: "   ",
      fetchMcpStatus: vi.fn(async () => null),
    })
    const hConn = renderHook(() => useAntigravityAcpSessionActions(pConn))
    await act(async () => hConn.result.current.handleConnect())
    expect(mocks.connectAntigravityAcp).toHaveBeenCalledWith({ cwd: null, enableHttpMcp: true })
    expect(pConn.applyStatusSnapshot).toHaveBeenCalled()

    mocks.connectAntigravityAcp.mockRejectedValueOnce(new Error("connect failed"))
    await act(async () => hConn.result.current.handleConnect())
    expect(pConn.setError).toHaveBeenCalledWith("connect failed")

    mocks.disconnectAntigravityAcp.mockResolvedValueOnce(undefined)
    await act(async () => hConn.result.current.handleDisconnect())
    expect(pConn.handleAcpEvent).toHaveBeenCalledWith({
      kind: "disconnected",
      reason: "user_disconnect",
    })
    mocks.disconnectAntigravityAcp.mockRejectedValueOnce(new Error("disc failed"))
    await act(async () => hConn.result.current.handleDisconnect())
    expect(pConn.setError).toHaveBeenCalledWith("disc failed")

    mocks.authenticateAntigravityAcp.mockResolvedValueOnce(undefined)
    await act(async () => hConn.result.current.handleAuthenticate("oauth-personal"))
    expect(pConn.setAuthRequired).toHaveBeenCalledWith(false)
    expect(pConn.appendSystemMessage).toHaveBeenCalledWith(
      expect.stringContaining("authCompleted"),
    )
    mocks.authenticateAntigravityAcp.mockRejectedValueOnce(new Error("auth err"))
    await act(async () => hConn.result.current.handleAuthenticate("oauth-personal"))
    expect(pConn.setError).toHaveBeenCalledWith("auth err")
  })

  it("handleNewSession / handleResumeSession：早退、cwd 校验、恢复上下文与错误处理", async () => {
    const hPrompting = renderHook(() =>
      useAntigravityAcpSessionActions(createSessionParams({ prompting: true })),
    )
    await act(async () => hPrompting.result.current.handleNewSession())
    expect(mocks.createAntigravityAcpSession).not.toHaveBeenCalled()

    const pNewNoCwd = createSessionParams({ workspacePath: "" })
    const hNewNoCwd = renderHook(() => useAntigravityAcpSessionActions(pNewNoCwd))
    await act(async () => hNewNoCwd.result.current.handleNewSession())
    expect(pNewNoCwd.setError).toHaveBeenCalledWith("antigravityAcp.workspaceRequired")

    mocks.createAntigravityAcpSession.mockRejectedValueOnce(new Error("Authentication required"))
    const pNewErr = createSessionParams()
    const hNewErr = renderHook(() => useAntigravityAcpSessionActions(pNewErr))
    await act(async () => hNewErr.result.current.handleNewSession())
    expect(pNewErr.setAuthRequired).toHaveBeenCalledWith(true)
    expect(pNewErr.setError).toHaveBeenCalledWith("Authentication required")

    // handleResumeSession 早退：无 resumableSessionId / busy
    const hNoResume = renderHook(() => useAntigravityAcpSessionActions(createSessionParams()))
    await act(async () => hNoResume.result.current.handleResumeSession())
    expect(mocks.loadAntigravityAcpSession).not.toHaveBeenCalled()

    const initSlots = createInitialDataState().slots
    initSlots.writer.resumableSessionId = "old-sid-9999"
    initSlots.writer.resumableCwd = null
    const pResumeNoCwd = createSessionParams({ slots: initSlots, workspacePath: " " })
    const hResumeNoCwd = renderHook(() => useAntigravityAcpSessionActions(pResumeNoCwd))
    await act(async () => hResumeNoCwd.result.current.handleResumeSession())
    expect(pResumeNoCwd.setError).toHaveBeenCalledWith("antigravityAcp.workspaceRequired")

    initSlots.writer.resumableCwd = "C:/resumed-proj"
    initSlots.writer.resumableAttachLocalMcp = true
    initSlots.writer.resumableMcpProfile = "full-legacy"
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "old-sid-9999" }),
    )
    mocks.getAntigravityAcpStatus.mockRejectedValueOnce(new Error("status err"))
    const pResumeOk = createSessionParams({
      slots: initSlots,
      enableHttpMcp: false,
      fetchMcpStatus: vi.fn(async () => null),
    })
    const hResumeOk = renderHook(() => useAntigravityAcpSessionActions(pResumeOk))
    await act(async () => hResumeOk.result.current.handleResumeSession())
    expect(mocks.loadAntigravityAcpSession).toHaveBeenCalledWith(
      "old-sid-9999",
      "C:/resumed-proj",
      true,
      undefined,
      undefined,
    )
    expect(pResumeOk.applySessionCreated).toHaveBeenCalledWith(
      expect.any(Object),
      expect.stringContaining("sessionResumed"),
      "writer",
      { preserveTranscript: true },
    )

    // 显式 allowWriterFullLegacy=true 时才向 Writer 新建与恢复会话透传 full-legacy 与 true
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "old-sid-9999", localMcpProfile: "full-legacy" }),
    )
    mocks.getAntigravityAcpStatus.mockResolvedValueOnce(null)
    const pResumeOptIn = createSessionParams({
      slots: initSlots,
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      allowWriterFullLegacy: true,
      fetchMcpStatus: vi.fn(async () => null),
    })
    const hResumeOptIn = renderHook(() => useAntigravityAcpSessionActions(pResumeOptIn))
    await act(async () => hResumeOptIn.result.current.handleResumeSession())
    expect(mocks.loadAntigravityAcpSession).toHaveBeenLastCalledWith(
      "old-sid-9999",
      "C:/resumed-proj",
      true,
      "full-legacy",
      undefined,
      true,
    )

    mocks.createAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "new-legacy-1", localMcpProfile: "full-legacy" }),
    )
    await act(async () => hResumeOptIn.result.current.handleNewSession())
    expect(mocks.createAntigravityAcpSession).toHaveBeenLastCalledWith(
      "C:/proj",
      true,
      "full-legacy",
      undefined,
      true,
    )

    // 偏好自动回放：当槽位已存 preferredModel / preferredEffort 时，applySessionCreatedWithPrefs 触发 setAntigravityAcpConfigOption
    const prefSlots = createInitialDataState().slots
    prefSlots.writer.sessionId = "sid-pref-replay"
    prefSlots.writer.preferredModel = "gemini-helium-high"
    prefSlots.writer.preferredEffort = "high"
    prefSlots.writer.configOptions = [
      { id: "model", name: "Model", currentValue: "old-model", options: [{ value: "gemini-helium-high", name: "Helium" }] },
      { id: "effort", name: "Effort", currentValue: "low", options: [{ value: "high", name: "High" }] },
    ]
    useAntigravityAcpStore.setState({ slots: prefSlots, activeSlot: "writer" })
    mocks.setAntigravityAcpConfigOption.mockResolvedValue({})
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "sid-pref-replay" }),
    )
    const pPrefReplay = createSessionParams({
      slots: prefSlots,
      applySessionCreated: vi.fn((res, sysMsg, slot, opts) => {
        expect(res.sessionId).toBe("sid-pref-replay")
        expect(slot).toBe("writer")
        expect(sysMsg).toBeTruthy()
        expect(opts).toBeUndefined()
      }),
    })
    const hPrefReplay = renderHook(() => useAntigravityAcpSessionActions(pPrefReplay))
    await act(async () => hPrefReplay.result.current.handleNewSession())
    expect(mocks.setAntigravityAcpConfigOption).toHaveBeenCalledWith(
      "sid-pref-replay",
      "model",
      "gemini-helium-high",
      "writer",
    )
    expect(mocks.setAntigravityAcpConfigOption).toHaveBeenCalledWith(
      "sid-pref-replay",
      "effort",
      "high",
      "writer",
    )

    mocks.loadAntigravityAcpSession.mockRejectedValueOnce(new Error("ACP error -32000: expired"))
    await act(async () => hResumeOk.result.current.handleResumeSession())
    expect(pResumeOk.setAuthRequired).toHaveBeenCalledWith(true)
  })

  it("handleSwitchSlot & handleHandOffToReviewerSlot：离线切换、在线对齐、复用/新建 reviewer 与异常", async () => {
    const pOffline = createSessionParams({ connected: false, activeSlot: "writer" })
    const hOffline = renderHook(() => useAntigravityAcpSessionActions(pOffline))
    await act(async () => hOffline.result.current.handleSwitchSlot("writer"))
    expect(pOffline.setActiveSlot).not.toHaveBeenCalled()
    await act(async () => hOffline.result.current.handleSwitchSlot("reviewer"))
    expect(pOffline.setActiveSlot).toHaveBeenCalledWith("reviewer")

    // 在线 switch 返回有效 snapshot 但 store activeSlot 未变 -> 同时调用 applyStatusSnapshot + setActiveSlot
    mocks.switchAntigravityAcpSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "reviewer" }))
    const pOnline = createSessionParams({ connected: true, activeSlot: "writer" })
    const hOnline = renderHook(() => useAntigravityAcpSessionActions(pOnline))
    await act(async () => hOnline.result.current.handleSwitchSlot("reviewer"))
    expect(pOnline.applyStatusSnapshot).toHaveBeenCalled()
    expect(pOnline.setActiveSlot).toHaveBeenCalledWith("reviewer")

    // 在线 switch 返回非 snapshot 对象 -> fallback setActiveSlot；抛错 -> setError
    mocks.switchAntigravityAcpSlot.mockResolvedValueOnce(null)
    await act(async () => hOnline.result.current.handleSwitchSlot("architect"))
    expect(pOnline.setActiveSlot).toHaveBeenCalledWith("architect")

    mocks.switchAntigravityAcpSlot.mockRejectedValueOnce(new Error("switch failed"))
    await act(async () => hOnline.result.current.handleSwitchSlot("reviewer"))
    expect(pOnline.setError).toHaveBeenCalledWith("switch failed")

    // handoff 到 reviewer：已有未陈旧 session -> 直接 switch 并复用
    const reviewerSlots = createInitialDataState().slots
    reviewerSlots.reviewer.sessionId = "rev-session-1234"
    reviewerSlots.reviewer.attachedLocalMcp = true
    reviewerSlots.reviewer.localMcpStale = false
    useAntigravityAcpStore.setState({ slots: reviewerSlots, activeSlot: "writer" })
    mocks.listChapterDrafts.mockRejectedValueOnce(new Error("draft list err"))
    mocks.switchAntigravityAcpSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "reviewer" }))
    const pHandoffReuse = createSessionParams({ slots: reviewerSlots })
    const hReuse = renderHook(() => useAntigravityAcpSessionActions(pHandoffReuse))
    await act(async () => hReuse.result.current.handleHandOffToReviewerSlot())
    expect(pHandoffReuse.appendSystemMessage).toHaveBeenCalledWith(
      expect.stringContaining("reviewerReused"),
      "reviewer",
    )
    expect(pHandoffReuse.setSlotComposerText).toHaveBeenCalledWith("reviewer", expect.any(String))

    // handoff 新建 + project 为空 + authRequired 错误
    const emptyRevSlots = createInitialDataState().slots
    useAntigravityAcpStore.setState({ slots: emptyRevSlots })
    mocks.createAntigravityAcpSession.mockRejectedValueOnce(new Error("ACP -32000: need auth"))
    const pHandoffFail = createSessionParams({ project: null, slots: emptyRevSlots })
    const hFail = renderHook(() => useAntigravityAcpSessionActions(pHandoffFail))
    await act(async () => hFail.result.current.handleHandOffToReviewerSlot())
    expect(pHandoffFail.setAuthRequired).toHaveBeenCalledWith(true)
    expect(pHandoffFail.setError).toHaveBeenCalled()

    // handoff 未连接/空工作目录早退 + 无 MCP 新建 reviewer 会话分支
    mocks.createAntigravityAcpSession.mockClear()
    const hNotConn = renderHook(() => useAntigravityAcpSessionActions(createSessionParams({ connected: false })))
    await act(async () => hNotConn.result.current.handleHandOffToReviewerSlot())
    expect(mocks.createAntigravityAcpSession).not.toHaveBeenCalled()

    const pNoWs = createSessionParams({ workspacePath: "   " })
    const hNoWs = renderHook(() => useAntigravityAcpSessionActions(pNoWs))
    await act(async () => hNoWs.result.current.handleHandOffToReviewerSlot())
    expect(pNoWs.setError).toHaveBeenCalledWith("antigravityAcp.workspaceRequired")

    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ attachedLocalMcp: false }))
    const pNoMcp = createSessionParams({
      project: { id: "proj-1", path: "C:/proj", name: "Proj" },
      slots: createInitialDataState().slots,
      fetchMcpStatus: vi.fn(async () => null),
    })
    const hNoMcp = renderHook(() => useAntigravityAcpSessionActions(pNoMcp))
    await act(async () => hNoMcp.result.current.handleHandOffToReviewerSlot())
    expect(pNoMcp.applySessionCreated).toHaveBeenCalledWith(
      expect.any(Object),
      expect.stringContaining("reviewerStartedNoMcp"),
      "reviewer",
    )
  })

  it("WriterPlugin 同步/全局安装、ConnectAndStart(non-writer)、PickWorkspace 与 ConfigChange", async () => {
    // Sync plugin：isWriterPluginStatus false -> fallback fetchWriterPluginStatus(false)
    mocks.syncProjectWriterPlugin.mockResolvedValueOnce({
      ok: true,
      writtenFiles: undefined,
      unchangedFiles: undefined,
      status: null,
    })
    const pPlugin = createSessionParams()
    const hPlugin = renderHook(() => useAntigravityAcpSessionActions(pPlugin))
    await act(async () => hPlugin.result.current.handleSyncProjectWriterPlugin())
    expect(pPlugin.fetchWriterPluginStatus).toHaveBeenCalledWith(false)
    expect(pPlugin.setPluginFeedback).toHaveBeenCalledWith(
      expect.stringContaining("syncSuccess"),
    )

    // Sync plugin valid status & error
    mocks.syncProjectWriterPlugin.mockResolvedValueOnce({
      ok: true,
      writtenFiles: ["a.md"],
      unchangedFiles: [],
      status: makePluginStatus(),
    })
    await act(async () => hPlugin.result.current.handleSyncProjectWriterPlugin())
    expect(pPlugin.setWriterPluginStatus).toHaveBeenCalled()

    mocks.syncProjectWriterPlugin.mockRejectedValueOnce(new Error("sync fail"))
    await act(async () => hPlugin.result.current.handleSyncProjectWriterPlugin())
    expect(pPlugin.setPluginError).toHaveBeenCalledWith("sync fail")

    // Global plugin install：成功与失败与 mountedRef 守卫
    const globalRes: WriterPluginGlobalResult = {
      ok: true,
      pluginName: "niko",
      pluginVersion: "1.0.0",
      installPath: "C:/plugins/niko",
      enabled: true,
      disabled: false,
      writtenFiles: ["manifest.json"],
      unchangedFiles: [],
      enableCommand: "enable",
      disableCommand: "disable",
    }
    mocks.installGlobalWriterPlugin.mockResolvedValueOnce(globalRes)
    await act(async () => hPlugin.result.current.handleInstallGlobalWriterPlugin())
    expect(pPlugin.setGlobalInstallResult).toHaveBeenCalledWith(globalRes)
    expect(pPlugin.setPluginFeedback).toHaveBeenCalledWith(
      expect.stringContaining("globalInstallSuccess"),
    )

    const mountedPlugin = { current: true }
    mocks.installGlobalWriterPlugin.mockImplementationOnce(async () => {
      mountedPlugin.current = false
      return globalRes
    })
    const pPluginUnm = createSessionParams({ mountedRef: mountedPlugin })
    const hPluginUnm = renderHook(() => useAntigravityAcpSessionActions(pPluginUnm))
    await act(async () => hPluginUnm.result.current.handleInstallGlobalWriterPlugin())
    expect(pPluginUnm.setGlobalInstallResult).not.toHaveBeenCalled()

    mocks.installGlobalWriterPlugin.mockRejectedValueOnce(new Error("global fail"))
    await act(async () => hPlugin.result.current.handleInstallGlobalWriterPlugin())
    expect(pPlugin.setPluginError).toHaveBeenCalledWith("global fail")

    // ConnectAndStart non-writer slot + no cwd + auth error
    const hNoCwd = renderHook(() =>
      useAntigravityAcpSessionActions(createSessionParams({ workspacePath: "" })),
    )
    await act(async () => hNoCwd.result.current.handleConnectAndStart())
    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus())
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ attachedLocalMcp: false }),
    )
    const pConnStart = createSessionParams({ activeSlot: "architect", enableHttpMcp: false })
    const hConnStart = renderHook(() => useAntigravityAcpSessionActions(pConnStart))
    await act(async () => hConnStart.result.current.handleConnectAndStart())
    expect(mocks.createAntigravityAcpSession).toHaveBeenCalledWith(
      "C:/proj",
      false,
      "architect",
      "architect",
    )
    mocks.connectAntigravityAcp.mockRejectedValueOnce(new Error("-32000 connect auth"))
    await act(async () => hConnStart.result.current.handleConnectAndStart())
    expect(pConnStart.setAuthRequired).toHaveBeenCalledWith(true)

    // PickWorkspace：有效路径、空白与异常
    mocks.pickDirectory.mockResolvedValueOnce("  D:/new-proj  ")
    await act(async () => hConnStart.result.current.handlePickWorkspace())
    expect(pConnStart.setWorkspacePath).toHaveBeenCalledWith("D:/new-proj")
    mocks.pickDirectory.mockResolvedValueOnce("   ")
    await act(async () => hConnStart.result.current.handlePickWorkspace())
    mocks.pickDirectory.mockRejectedValueOnce(new Error("dialog aborted"))
    await act(async () => hConnStart.result.current.handlePickWorkspace())
    expect(pConnStart.setError).toHaveBeenCalledWith("dialog aborted")

    // handleConfigChange：早退、返回 configOptions、回退 mapper 与错误
    const hNoSid = renderHook(() =>
      useAntigravityAcpSessionActions(createSessionParams({ activeSessionId: null })),
    )
    await act(async () => hNoSid.result.current.handleConfigChange("model", "pro"))
    expect(mocks.setAntigravityAcpConfigOption).not.toHaveBeenCalled()

    const optPayload: AcpConfigOption[] = [
      { id: "model", name: "Model", currentValue: "flash", options: [{ value: "flash", name: "Flash" }] },
    ]
    mocks.setAntigravityAcpConfigOption.mockResolvedValueOnce({ configOptions: optPayload })
    await act(async () => hConnStart.result.current.handleConfigChange("model", "flash"))
    expect(pConnStart.setConfigOptions).toHaveBeenCalledWith(optPayload, "architect")

    mocks.setAntigravityAcpConfigOption.mockResolvedValueOnce({})
    await act(async () => hConnStart.result.current.handleConfigChange("model", "pro"))
    const cfgCalls = (pConnStart.setConfigOptions as ReturnType<typeof vi.fn>).mock.calls
    const lastSetCall = cfgCalls[cfgCalls.length - 1]
    expect(typeof lastSetCall?.[0]).toBe("function")
    const mapped = (lastSetCall?.[0] as (prev: AcpConfigOption[]) => AcpConfigOption[])([
      ...optPayload,
      { id: "thinking", name: "Thinking", currentValue: "low", options: [] },
    ])
    expect(mapped[0]?.currentValue).toBe("pro")
    expect(mapped[1]?.currentValue).toBe("low")

    mocks.setAntigravityAcpConfigOption.mockRejectedValueOnce(new Error("cfg err"))
    await act(async () => hConnStart.result.current.handleConfigChange("model", "pro"))
    expect(pConnStart.setError).toHaveBeenCalledWith("cfg err")

    // handleRebuildSessionWithMcp: getAntigravityAcpStatus 拒收时不阻断创建会话（console.warn 兜底）
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mocks.disconnectAntigravityAcp.mockResolvedValueOnce(undefined)
      mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus({ httpMcpEnabled: true }))
      mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ attachedLocalMcp: true }))
      mocks.getAntigravityAcpStatus.mockRejectedValueOnce(new Error("status warn test"))
      const pStatusFail = createSessionParams({ connected: false })
      const hStatusFail = renderHook(() => useAntigravityAcpSessionActions(pStatusFail))
      await act(async () => hStatusFail.result.current.handleRebuildSessionWithMcp())
      expect(pStatusFail.applySessionCreated).toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe("useAntigravityAcpMessageActions — 全分支覆盖", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
    clearMainControlTabHandoff()
  })

  afterEach(() => {
    vi.useRealTimers()
    clearMainControlTabHandoff()
  })

  it("handleSend / handleCancel / handlePermissionDecision / handleSelectQuickActionPrompt", async () => {
    const pBlank = createMessageParams({ composerText: "  " })
    const hBlank = renderHook(() => useAntigravityAcpMessageActions(pBlank))
    await act(async () => hBlank.result.current.handleSend())
    expect(mocks.sendAntigravityAcpPrompt).not.toHaveBeenCalled()

    // 带上下文发送（non-writer slot）& stopReason
    mocks.sendAntigravityAcpPrompt.mockResolvedValueOnce({ stopReason: "end_turn" })
    const pSend = createMessageParams({
      activeSlot: "reviewer",
      status: makeStatus({ activeSlot: "writer" }),
    })
    const hSend = renderHook(() => useAntigravityAcpMessageActions(pSend))
    await act(async () => hSend.result.current.handleSend())
    expect(mocks.sendAntigravityAcpPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        contextTitle: "wiki/chapters/ch03.md",
        contextText: "章节前文内容",
        slot: "reviewer",
      }),
    )
    expect(pSend.finishPromptTurn).toHaveBeenCalledWith("end_turn", "reviewer")

    // attachContext=false + auth error -> setAuthRequired + finishPromptTurn(null)
    mocks.sendAntigravityAcpPrompt.mockRejectedValueOnce(new Error("ACP -32000: login required"))
    const pAuthErr = createMessageParams({ attachContext: false })
    const hAuthErr = renderHook(() => useAntigravityAcpMessageActions(pAuthErr))
    await act(async () => hAuthErr.result.current.handleSend())
    expect(pAuthErr.setAuthRequired).toHaveBeenCalledWith(true)
    expect(pAuthErr.setError).toHaveBeenCalledWith(expect.stringContaining("-32000"))
    expect(pAuthErr.finishPromptTurn).toHaveBeenCalledWith(null, "writer")

    // handleCancel：无 activeSessionId 早退、成功、失败与卸载
    const hCancelNoSid = renderHook(() =>
      useAntigravityAcpMessageActions(createMessageParams({ activeSessionId: null })),
    )
    await act(async () => hCancelNoSid.result.current.handleCancel())
    expect(mocks.cancelAntigravityAcpTurn).not.toHaveBeenCalled()

    mocks.cancelAntigravityAcpTurn.mockResolvedValueOnce(undefined)
    await act(async () => hSend.result.current.handleCancel())
    mocks.cancelAntigravityAcpTurn.mockRejectedValueOnce(new Error("cancel err"))
    await act(async () => hSend.result.current.handleCancel())
    expect(pSend.setError).toHaveBeenCalledWith("cancel err")

    // handlePermissionDecision：null(__cancel__) 与 optionId 成功/异常
    mocks.respondAntigravityAcpPermission.mockResolvedValueOnce(undefined)
    await act(async () => hSend.result.current.handlePermissionDecision("req-1", null))
    expect(mocks.respondAntigravityAcpPermission).toHaveBeenCalledWith("req-1", null)
    mocks.respondAntigravityAcpPermission.mockRejectedValueOnce(new Error("perm err"))
    await act(async () => hSend.result.current.handlePermissionDecision("req-2", "allow_once"))
    expect(pSend.setError).toHaveBeenCalledWith("perm err")

    // handleSelectQuickActionPrompt
    const focusFn = vi.fn()
    const pFocus = createMessageParams({
      promptInputRef: { current: { focus: focusFn } as unknown as HTMLTextAreaElement },
    })
    const hFocus = renderHook(() => useAntigravityAcpMessageActions(pFocus))
    act(() => hFocus.result.current.handleSelectQuickActionPrompt("写一段对峙戏"))
    expect(pFocus.setComposerText).toHaveBeenCalledWith("写一段对峙戏")
    expect(focusFn).toHaveBeenCalled()
  })

  it("handleSaveMessageAsDraft / handleCopyMessage / Scroll / 导航 / Snapshot / handleDraftAdopted", async () => {
    const pNoProj = createMessageParams({ project: null })
    const hNoProj = renderHook(() => useAntigravityAcpMessageActions(pNoProj))
    await act(async () => hNoProj.result.current.handleSaveMessageAsDraft("m1", "正文"))
    expect(pNoProj.setError).toHaveBeenCalledWith("antigravityAcp.saveAsDraftNoProject")

    // 空正文与重复保存早退
    const pDup = createMessageParams({ savingDraftMsgId: "m1" })
    const hDup = renderHook(() => useAntigravityAcpMessageActions(pDup))
    await act(async () => hDup.result.current.handleSaveMessageAsDraft("m1", "   "))
    await act(async () => hDup.result.current.handleSaveMessageAsDraft("m1", "正文"))
    expect(mocks.writeDraft).not.toHaveBeenCalled()

    // 扫描未决草稿最大章号 (忽略 saved/failed) + 无 activeSessionId 回退 acp:panel
    mocks.listChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "第20章：已落盘", content: "", createdAt: 1, status: "saved" },
      { id: "d2", chapterName: "第6章：待审草稿", content: "", createdAt: 2, status: "draft" },
      { id: "d3", chapterName: "第18章：失败", content: "", createdAt: 3, status: "failed" },
    ])
    const pDraft = createMessageParams({ activeSessionId: null })
    const hDraft = renderHook(() => useAntigravityAcpMessageActions(pDraft))
    await act(async () => hDraft.result.current.handleSaveMessageAsDraft("m2", "无标题正文内容"))
    expect(mocks.writeDraft).toHaveBeenCalledWith(
      "C:/proj",
      expect.stringContaining("defaultChapterName"),
      "无标题正文内容",
      { sourceConversationId: "acp:panel", sourceMessageId: "m2" },
    )
    expect(pDraft.markRecentDraftWrite).toHaveBeenCalled()
    const saveCalls = (pDraft.setSavingDraftMsgId as ReturnType<typeof vi.fn>).mock.calls
    const finUpdater = saveCalls[saveCalls.length - 1]?.[0]
    expect(finUpdater("m2")).toBeNull()
    expect(finUpdater("other")).toBe("other")

    // listChapterDrafts 异常回退 & writeDraft 失败
    mocks.listChapterDrafts.mockRejectedValueOnce(new Error("list failed"))
    mocks.writeDraft.mockRejectedValueOnce(new Error("disk full"))
    await act(async () => hDraft.result.current.handleSaveMessageAsDraft("m3", "新正文"))
    expect(pDraft.setError).toHaveBeenCalledWith(expect.stringContaining("disk full"))

    // handleCopyMessage：成功清理旧定时器 + 1500ms 重置 + 复制失败
    vi.useFakeTimers()
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    const existingTimer = setTimeout(() => undefined, 5000)
    const pCopy = createMessageParams({ copiedTimerRef: { current: existingTimer } })
    const hCopy = renderHook(() => useAntigravityAcpMessageActions(pCopy))
    await act(async () => hCopy.result.current.handleCopyMessage("m4", "copy me"))
    expect(pCopy.setCopiedMsgId).toHaveBeenCalledWith("m4")
    act(() => vi.advanceTimersByTime(1500))
    expect(pCopy.setCopiedMsgId).toHaveBeenLastCalledWith(null)
    writeText.mockRejectedValueOnce(new Error("clipboard denied"))
    await act(async () => hCopy.result.current.handleCopyMessage("m5", "fail"))
    expect(pCopy.setError).toHaveBeenCalledWith("clipboard denied")
    vi.useRealTimers()

    // Scroll & jumpToLatest：null ref 与距离底部阈值判断
    const elStub = { scrollHeight: 1000, scrollTop: 100, clientHeight: 400 } as unknown as HTMLDivElement
    const pScroll = createMessageParams({
      transcriptRef: { current: elStub },
      transcript: [{ id: "1", role: "assistant", text: "ok" }],
    })
    const hScroll = renderHook(() => useAntigravityAcpMessageActions(pScroll))
    act(() => hScroll.result.current.handleTranscriptScroll())
    expect(pScroll.isNearBottomRef.current).toBe(false)
    expect(pScroll.setShowJumpToLatest).toHaveBeenCalledWith(true)
    act(() => hScroll.result.current.jumpToLatest())
    expect(elStub.scrollTop).toBe(1000)
    expect(pScroll.isNearBottomRef.current).toBe(true)
    expect(pScroll.setShowJumpToLatest).toHaveBeenLastCalledWith(false)

    // 导航与 Snapshot 回调
    act(() => {
      hScroll.result.current.openExternalControlSettings()
      hScroll.result.current.openNovelExtractSettings()
      hScroll.result.current.openMainControlDrafts()
      hScroll.result.current.openMainControlGateRerun()
      hScroll.result.current.openMemoryCenter()
      hScroll.result.current.openReviewCenter()
      hScroll.result.current.openManualSnapshotIngest()
      hScroll.result.current.openMessageSnapshotPreview("{}", 5)
      hScroll.result.current.handleSnapshotIngestOpenChange(true)
      hScroll.result.current.handleSnapshotIngestOpenChange(false)
    })
    expect(peekMainControlTabHandoff("C:/proj")).toBe("live")
    expect(pScroll.setActiveSettingsCategory).toHaveBeenCalledWith("external-control")
    expect(pScroll.setActiveSettingsCategory).toHaveBeenCalledWith("novel")
    expect(pScroll.setActiveView).toHaveBeenCalledWith("wiki")
    expect(pScroll.setActiveView).toHaveBeenCalledWith("reviewCenter")
    expect(pScroll.setActiveView).toHaveBeenCalledWith("canonEditor")
    expect(pScroll.setActiveView).not.toHaveBeenCalledWith("antigravityAcp")
    expect(pScroll.setSnapshotIngestPreset).toHaveBeenCalledWith({
      rawJson: "{}",
      chapterNumber: 5,
      autoPreview: true,
    })

    // handleDraftAdopted：正常刷新、空白 projectPath 早退、卸载早退
    act(() => hScroll.result.current.handleDraftAdopted("C:\\proj\\wiki\\chapters\\ch04.md"))
    expect(pScroll.setSelectedFile).toHaveBeenCalledWith("C:/proj/wiki/chapters/ch04.md")
    expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("C:/proj")
    expect(mocks.refreshAdoptedProjectFileTree).toHaveBeenCalled()

    const pNoRoot = createMessageParams({ projectPathRef: { current: "   " } })
    const hNoRoot = renderHook(() => useAntigravityAcpMessageActions(pNoRoot))
    act(() => hNoRoot.result.current.handleDraftAdopted("C:/proj/a.md"))
    expect(pNoRoot.dismissDraftWriteBanner).toHaveBeenCalled()

    const pUnm = createMessageParams({ mountedRef: { current: false } })
    const hUnm = renderHook(() => useAntigravityAcpMessageActions(pUnm))
    act(() => hUnm.result.current.handleDraftAdopted("C:/proj/a.md"))
    expect(pUnm.setSelectedFile).not.toHaveBeenCalled()
  })

  it("supports auto/full/settings MCP start scopes, per-session temporary full grant/revoke, and distinct non-self navigation (#193.4b / #193.6a)", async () => {
    mocks.invoke.mockResolvedValue(45871)
    mocks.getAntigravityAcpStatus.mockResolvedValue(makeStatus({ httpMcpEnabled: true }))

    const params = createSessionParams({
      connected: false,
      fetchMcpStatus: vi.fn(async () => ({
        running: true,
        port: 45871,
        tool_count: 54,
        scope: "auto" as const,
        endpoint: "http://127.0.0.1:45871/mcp",
        sessions: [
          {
            id: "mcp-sess-1",
            scope: "auto" as const,
            profile: "writer-sub",
            connected_at: 1000,
            last_call_at: 2000,
            calls: 3,
            auto_granted: true,
            full_granted: false,
          },
        ],
      })),
    })
    const { result } = renderHook(() => useAntigravityAcpSessionActions(params))

    await act(async () => {
      await result.current.handleStartLocalMcp("auto")
    })
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_server_start", { scope: "auto" })
    expect(params.setMcpStatus).toHaveBeenCalledWith(expect.objectContaining({ scope: "auto" }))
    expect(params.setEnableHttpMcp).toHaveBeenCalledWith(true)

    await act(async () => {
      await result.current.handleStartLocalMcp("full")
    })
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_server_start", { scope: "full" })

    await act(async () => {
      await result.current.handleToggleMcpSessionFull("mcp-sess-1", true)
    })
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_session_grant_full", { sessionId: "mcp-sess-1" })

    await act(async () => {
      await result.current.handleToggleMcpSessionFull("mcp-sess-1", false)
    })
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_session_revoke_full", { sessionId: "mcp-sess-1" })

    // Blank sessionId is ignored fail-closed
    const callsBeforeBlank = mocks.invoke.mock.calls.length
    await act(async () => {
      await result.current.handleToggleMcpSessionFull("   ", true)
    })
    expect(mocks.invoke.mock.calls.length).toBe(callsBeforeBlank)

    // Distinct non-self nav routing (#193.6a)
    const msgParams = createMessageParams()
    const { result: msgResult } = renderHook(() => useAntigravityAcpMessageActions(msgParams))
    act(() => msgResult.current.openMainControlDrafts())
    expect(msgParams.setActiveView).toHaveBeenLastCalledWith("wiki")
    act(() => msgResult.current.openMainControlGateRerun())
    expect(msgParams.setActiveView).toHaveBeenLastCalledWith("reviewCenter")
    act(() => msgResult.current.openMemoryCenter())
    expect(msgParams.setActiveView).toHaveBeenLastCalledWith("canonEditor")
    expect(msgParams.setActiveView).not.toHaveBeenCalledWith("antigravityAcp")
  })
})
