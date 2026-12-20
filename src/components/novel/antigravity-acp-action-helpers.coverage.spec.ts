// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TFunction } from "i18next"
import type { AcpSessionResult, AcpStatusSnapshot, WriterPluginGlobalResult } from "@/lib/antigravity-acp-client"
import { createInitialDataState, type AcpRoleSlotState } from "@/stores/antigravity-acp-store-helpers"
import type { LocalMcpStatus } from "./antigravity-acp-view-helpers"
import {
  runAuthenticateAcpAction,
  runCancelAcpTurnAction,
  runConnectAcpAction,
  runConnectAndStartAction,
  runCopyMessageAction,
  runDisconnectAcpAction,
  runHandOffArchitectToWriterAction,
  runHandOffReviewerToWriterAction,
  runHandOffToReviewerAction,
  runInstallGlobalWriterPluginAction,
  runLoadHistorySessionAction,
  runNewSessionAction,
  runPermissionDecisionAction,
  runPickWorkspaceAction,
  runRebuildSessionWithMcpAction,
  runResumeSessionAction,
  runSaveMessageAsDraftAction,
  runSendAcpPromptAction,
  runStartLocalMcpAction,
  runSwitchSlotAction,
  runSyncProjectWriterPluginAction,
} from "./antigravity-acp-action-helpers"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
  pickDirectory: vi.fn<() => Promise<string | null>>(async () => null),
  listChapterDrafts: vi.fn<
    () => Promise<Array<{ id: string; chapterName: string; content: string; createdAt: number; status: "draft" | "saved" | "failed" }>>
  >(async () => []),
  writeDraft: vi.fn(async () => ({})),
  connectAntigravityAcp: vi.fn(),
  disconnectAntigravityAcp: vi.fn(),
  authenticateAntigravityAcp: vi.fn(),
  createAntigravityAcpSession: vi.fn(),
  loadAntigravityAcpSession: vi.fn(),
  getAntigravityAcpStatus: vi.fn(),
  switchAntigravityAcpSlot: vi.fn(),
  syncProjectWriterPlugin: vi.fn(),
  installGlobalWriterPlugin: vi.fn(),
  sendAntigravityAcpPrompt: vi.fn(),
  cancelAntigravityAcpTurn: vi.fn(),
  respondAntigravityAcpPermission: vi.fn(),
  storeState: {
    activeSlot: "writer" as "writer" | "reviewer" | "architect",
    slots: {} as Record<"writer" | "reviewer" | "architect", AcpRoleSlotState>,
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
    listChapterDrafts: mocks.listChapterDrafts,
    writeDraft: mocks.writeDraft,
  }
})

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
    sendAntigravityAcpPrompt: mocks.sendAntigravityAcpPrompt,
    cancelAntigravityAcpTurn: mocks.cancelAntigravityAcpTurn,
    respondAntigravityAcpPermission: mocks.respondAntigravityAcpPermission,
  }
})

const mockT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

const SAMPLE_MCP: LocalMcpStatus = {
  running: true,
  port: 45871,
  tool_count: 41,
  scope: "project",
  endpoint: "http://127.0.0.1:45871/mcp",
}

function makeStatus(overrides: Partial<AcpStatusSnapshot> = {}): AcpStatusSnapshot {
  return {
    connected: true,
    binaryPath: "/bin/agy",
    agentName: "agy",
    agentVersion: "1.0.0",
    protocolVersion: 1,
    authMethods: [],
    activeSlot: "writer",
    activeSessionId: "sess-12345678",
    cwd: "C:/proj",
    configOptions: [],
    pendingPermissions: [],
    httpMcpEnabled: true,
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

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isTauri.mockReturnValue(true)
  const init = createInitialDataState()
  mocks.storeState.activeSlot = "writer"
  mocks.storeState.slots = init.slots
  mocks.getAntigravityAcpStatus.mockResolvedValue(makeStatus())
  mocks.listChapterDrafts.mockResolvedValue([])
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("antigravity-acp-action-helpers branch coverage", () => {
  it("covers unmounted error/finally paths in startLocalMcp, rebuild, connect, disconnect, and authenticate", async () => {
    const setError = vi.fn()
    const setBusy = vi.fn()
    const setAuthRequired = vi.fn()
    const setMcpStatus = vi.fn()
    const applyStatusSnapshot = vi.fn()

    // runStartLocalMcpAction: reject while unmounted
    const m1 = { current: true }
    mocks.invoke.mockImplementationOnce(async () => {
      m1.current = false
      throw new Error("start fail")
    })
    await runStartLocalMcpAction({
      scope: "project",
      mcpBusy: false,
      connected: false,
      mountedRef: m1,
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      applyStatusSnapshot,
      setMcpBusy: setBusy,
      setError,
      setMcpStatus,
      setEnableHttpMcp: vi.fn(),
    })
    expect(setError).toHaveBeenCalledTimes(1)
    expect(setError).toHaveBeenCalledWith(null)

    // runRebuildSessionWithMcpAction: non-auth error while unmounted
    const m2 = { current: true }
    mocks.createAntigravityAcpSession.mockImplementationOnce(async () => {
      m2.current = false
      throw new Error("plain failure")
    })
    await runRebuildSessionWithMcpAction({
      startLocalMcpFirst: false,
      activeSlot: "writer",
      applySessionCreated: vi.fn(),
      applyStatusSnapshot,
      busy: false,
      clearSavedDraftsForSlot: vi.fn(),
      connected: true,
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      mcpProfile: "writer-sub",
      mountedRef: m2,
      prompting: false,
      setAuthRequired,
      setBusy,
      setEnableHttpMcp: vi.fn(),
      setError,
      setMcpStatus,
      statusActiveSlot: "writer",
      statusHttpMcpEnabled: true,
      t: mockT,
      transcript: [],
      workspacePath: "C:/proj",
    })
    expect(setAuthRequired).not.toHaveBeenCalled()

    // runConnectAcpAction: mounted with latestMcp non-null + unmounted reject
    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus())
    await runConnectAcpAction({
      workspacePath: "C:/proj",
      enableHttpMcp: true,
      mountedRef: { current: true },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      applyStatusSnapshot,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
    })
    expect(setMcpStatus).toHaveBeenCalledWith(SAMPLE_MCP)

    const m3 = { current: true }
    setError.mockClear()
    mocks.connectAntigravityAcp.mockImplementationOnce(async () => {
      m3.current = false
      throw new Error("connect err")
    })
    await runConnectAcpAction({
      workspacePath: "C:/proj",
      enableHttpMcp: false,
      mountedRef: m3,
      fetchMcpStatus: vi.fn(async () => null),
      applyStatusSnapshot,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
    })
    expect(setError).toHaveBeenCalledWith(null)
    expect(setError).not.toHaveBeenCalledWith("connect err")

    // runDisconnectAcpAction: reject while unmounted
    const m4 = { current: true }
    setBusy.mockClear()
    mocks.disconnectAntigravityAcp.mockImplementationOnce(async () => {
      m4.current = false
      throw new Error("disconnect err")
    })
    await runDisconnectAcpAction({
      mountedRef: m4,
      handleAcpEvent: vi.fn(),
      setBusy,
      setError,
    })
    expect(setBusy).toHaveBeenCalledTimes(1)

    // runAuthenticateAcpAction: reject while unmounted
    const m5 = { current: true }
    setBusy.mockClear()
    mocks.authenticateAntigravityAcp.mockImplementationOnce(async () => {
      m5.current = false
      throw new Error("auth err")
    })
    await runAuthenticateAcpAction({
      methodId: "oauth",
      mountedRef: m5,
      appendSystemMessage: vi.fn(),
      setAuthRequired,
      setBusy,
      setError,
      t: mockT,
    })
    expect(setBusy).toHaveBeenCalledTimes(1)
  })

  it("covers runNewSessionAction, runResumeSessionAction, runSwitchSlotAction, and runConnectAndStartAction branches", async () => {
    const setBusy = vi.fn()
    const setError = vi.fn()
    const setAuthRequired = vi.fn()
    const setMcpStatus = vi.fn()
    const clearSavedDraftsForSlot = vi.fn()
    const applySessionCreated = vi.fn()
    const applyStatusSnapshot = vi.fn()

    // runNewSessionAction: unmount before fetchMcpStatus resolves
    const mNew = { current: true }
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult())
    await runNewSessionAction({
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: mNew,
      transcript: [],
      fetchMcpStatus: vi.fn(async () => {
        mNew.current = false
        return SAMPLE_MCP
      }),
      clearSavedDraftsForSlot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t: mockT,
    })
    expect(clearSavedDraftsForSlot).not.toHaveBeenCalled()
    expect(applySessionCreated).toHaveBeenCalled()

    // runNewSessionAction: non-auth error
    mocks.createAntigravityAcpSession.mockRejectedValueOnce(new Error("generic new err"))
    await runNewSessionAction({
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      enableHttpMcp: false,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      transcript: [],
      fetchMcpStatus: vi.fn(async () => null),
      clearSavedDraftsForSlot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t: mockT,
    })
    expect(setAuthRequired).not.toHaveBeenCalled()
    expect(setError).toHaveBeenCalledWith("generic new err")

    // runResumeSessionAction: fallback enableHttpMcp + fallback mcpProfile + unmount on resolve
    const init = createInitialDataState()
    init.slots.writer = {
      ...init.slots.writer,
      resumableSessionId: "prev-12345678",
      resumableCwd: "C:/proj",
      resumableAttachLocalMcp: false,
      resumableMcpProfile: null,
    }
    const mResume = { current: true }
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "prev-12345678" }))
    await runResumeSessionAction({
      prompting: false,
      busy: false,
      activeSlot: "writer",
      slots: init.slots,
      workspacePath: "C:/proj",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "architect",
      mountedRef: mResume,
      fetchMcpStatus: vi.fn(async () => {
        mResume.current = false
        return SAMPLE_MCP
      }),
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t: mockT,
    })
    expect(mocks.loadAntigravityAcpSession).toHaveBeenCalledWith(
      "prev-12345678",
      "C:/proj",
      true,
      undefined,
      undefined,
    )

    // runResumeSessionAction: non-auth error while unmounted
    const mResumeErr = { current: true }
    setError.mockClear()
    mocks.loadAntigravityAcpSession.mockImplementationOnce(async () => {
      mResumeErr.current = false
      throw new Error("resume plain err")
    })
    await runResumeSessionAction({
      prompting: false,
      busy: false,
      activeSlot: "writer",
      slots: init.slots,
      workspacePath: "C:/proj",
      statusActiveSlot: "writer",
      enableHttpMcp: false,
      mcpProfile: "writer-sub",
      mountedRef: mResumeErr,
      fetchMcpStatus: vi.fn(async () => null),
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t: mockT,
    })
    expect(setAuthRequired).not.toHaveBeenCalled()
    expect(setError).not.toHaveBeenCalledWith("resume plain err")

    // runSwitchSlotAction: reject while unmounted
    const mSwitch = { current: true }
    setError.mockClear()
    mocks.switchAntigravityAcpSlot.mockImplementationOnce(async () => {
      mSwitch.current = false
      throw new Error("switch err")
    })
    await runSwitchSlotAction({
      targetSlot: "reviewer",
      busy: false,
      activeSlot: "writer",
      connected: true,
      mountedRef: mSwitch,
      applyStatusSnapshot,
      setActiveSlot: vi.fn(),
      setBusy,
      setError,
    })
    expect(setError).not.toHaveBeenCalledWith("switch err")

    // runConnectAndStartAction: early return when !canConnect
    mocks.connectAntigravityAcp.mockClear()
    await runConnectAndStartAction({
      canConnect: false,
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      transcript: [],
      fetchMcpStatus: vi.fn(async () => null),
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
      t: mockT,
    })
    expect(mocks.connectAntigravityAcp).not.toHaveBeenCalled()

    // runConnectAndStartAction: unmount before fetchMcpStatus resolves
    const mCas = { current: true }
    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus())
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult())
    setBusy.mockClear()
    await runConnectAndStartAction({
      canConnect: true,
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: mCas,
      transcript: [],
      fetchMcpStatus: vi.fn(async () => {
        mCas.current = false
        return SAMPLE_MCP
      }),
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
      t: mockT,
    })
    expect(setBusy).toHaveBeenCalledTimes(1)

    // runConnectAndStartAction: non-auth error
    mocks.connectAntigravityAcp.mockRejectedValueOnce(new Error("connect start boom"))
    await runConnectAndStartAction({
      canConnect: true,
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      transcript: [],
      fetchMcpStatus: vi.fn(async () => null),
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
      t: mockT,
    })
    expect(setError).toHaveBeenCalledWith("connect start boom")
  })

  it("covers runHandOffToReviewerAction, writer plugin actions, and remaining message actions", async () => {
    const setActiveSlot = vi.fn()
    const setError = vi.fn()
    const setPluginError = vi.fn()
    const setPluginFeedback = vi.fn()

    // 复用 reviewer 槽位且 applyStatusSnapshot 已同步 activeSlot = "reviewer"
    mocks.storeState.slots.reviewer = {
      ...mocks.storeState.slots.reviewer,
      sessionId: "rev-12345678",
      localMcpStale: false,
      attachedLocalMcp: true,
    }
    mocks.switchAntigravityAcpSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "reviewer" }))
    await runHandOffToReviewerAction({
      connected: true,
      busy: false,
      reviewerPrompting: false,
      workspacePath: "C:/proj",
      projectPath: "C:/proj",
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "zh-CN",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot: () => {
        mocks.storeState.activeSlot = "reviewer"
      },
      applySessionCreated: vi.fn(),
      appendSystemMessage: vi.fn(),
      setActiveSlot,
      setAuthRequired: vi.fn(),
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText: vi.fn(),
      t: mockT,
    })
    expect(setActiveSlot).not.toHaveBeenCalled()

    // 新建 reviewer 槽位：statusHttpMcpEnabled 为 undefined（回退 enableHttpMcp）且在 fetchMcpStatus 期间卸载
    mocks.storeState.slots.reviewer = {
      ...mocks.storeState.slots.reviewer,
      sessionId: null,
    }
    const mHandoff = { current: true }
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "rev-99999999" }))
    await runHandOffToReviewerAction({
      connected: true,
      busy: false,
      reviewerPrompting: false,
      workspacePath: "C:/proj",
      projectPath: undefined,
      statusHttpMcpEnabled: undefined,
      enableHttpMcp: true,
      language: "zh-CN",
      mountedRef: mHandoff,
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => {
        mHandoff.current = false
        return SAMPLE_MCP
      }),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      appendSystemMessage: vi.fn(),
      setActiveSlot,
      setAuthRequired: vi.fn(),
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText: vi.fn(),
      t: mockT,
    })
    expect(mocks.createAntigravityAcpSession).toHaveBeenCalledWith("C:/proj", true, "reviewer", "reviewer")

    // handoff 异常且已卸载
    const mHandoffErr = { current: true }
    setError.mockClear()
    mocks.createAntigravityAcpSession.mockImplementationOnce(async () => {
      mHandoffErr.current = false
      throw new Error("handoff fail")
    })
    await runHandOffToReviewerAction({
      connected: true,
      busy: false,
      reviewerPrompting: false,
      workspacePath: "C:/proj",
      projectPath: undefined,
      statusHttpMcpEnabled: false,
      enableHttpMcp: false,
      language: "en",
      mountedRef: mHandoffErr,
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => null),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      appendSystemMessage: vi.fn(),
      setActiveSlot,
      setAuthRequired: vi.fn(),
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText: vi.fn(),
      t: mockT,
    })
    expect(setError).not.toHaveBeenCalledWith("handoff fail")

    // writer plugin sync: 早退与卸载报错
    mocks.isTauri.mockReturnValueOnce(false)
    await runSyncProjectWriterPluginAction({
      projectPath: "C:/proj",
      pluginSyncBusy: false,
      includeClaudeMd: false,
      mountedRef: { current: true },
      fetchWriterPluginStatus: vi.fn(async () => {}),
      setPluginSyncBusy: vi.fn(),
      setPluginError,
      setPluginFeedback,
      setWriterPluginStatus: vi.fn(),
      t: mockT,
    })
    expect(mocks.syncProjectWriterPlugin).not.toHaveBeenCalled()

    const mSyncErr = { current: true }
    setPluginError.mockClear()
    mocks.syncProjectWriterPlugin.mockImplementationOnce(async () => {
      mSyncErr.current = false
      throw new Error("sync fail")
    })
    await runSyncProjectWriterPluginAction({
      projectPath: "C:/proj",
      pluginSyncBusy: false,
      includeClaudeMd: true,
      mountedRef: mSyncErr,
      fetchWriterPluginStatus: vi.fn(async () => {}),
      setPluginSyncBusy: vi.fn(),
      setPluginError,
      setPluginFeedback,
      setWriterPluginStatus: vi.fn(),
      t: mockT,
    })
    expect(setPluginError).not.toHaveBeenCalledWith("sync fail")

    // global writer plugin install: 早退、二次挂载检查早退、卸载报错
    await runInstallGlobalWriterPluginAction({
      pluginGlobalBusy: true,
      mountedRef: { current: true },
      fetchWriterPluginStatus: vi.fn(async () => {}),
      setPluginGlobalBusy: vi.fn(),
      setPluginError,
      setPluginFeedback,
      setGlobalInstallResult: vi.fn(),
      t: mockT,
    })
    expect(mocks.installGlobalWriterPlugin).not.toHaveBeenCalled()

    const globalRes: WriterPluginGlobalResult = {
      ok: true,
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      installPath: "C:/global",
      enabled: false,
      disabled: true,
      writtenFiles: [],
      unchangedFiles: [],
      enableCommand: "enable",
      disableCommand: "disable",
    }
    const mGlobal = { current: true }
    setPluginFeedback.mockClear()
    mocks.installGlobalWriterPlugin.mockResolvedValueOnce(globalRes)
    await runInstallGlobalWriterPluginAction({
      pluginGlobalBusy: false,
      mountedRef: mGlobal,
      fetchWriterPluginStatus: vi.fn(async () => {
        mGlobal.current = false
      }),
      setPluginGlobalBusy: vi.fn(),
      setPluginError,
      setPluginFeedback,
      setGlobalInstallResult: vi.fn(),
      t: mockT,
    })
    expect(setPluginFeedback).toHaveBeenCalledWith(null)
    expect(setPluginFeedback).toHaveBeenCalledTimes(1)

    const mGlobalErr = { current: true }
    setPluginError.mockClear()
    mocks.installGlobalWriterPlugin.mockImplementationOnce(async () => {
      mGlobalErr.current = false
      throw new Error("global fail")
    })
    await runInstallGlobalWriterPluginAction({
      pluginGlobalBusy: false,
      mountedRef: mGlobalErr,
      fetchWriterPluginStatus: vi.fn(async () => {}),
      setPluginGlobalBusy: vi.fn(),
      setPluginError,
      setPluginFeedback,
      setGlobalInstallResult: vi.fn(),
      t: mockT,
    })
    expect(setPluginError).not.toHaveBeenCalledWith("global fail")

    // runPickWorkspaceAction: 卸载时报错
    const mPick = { current: true }
    setError.mockClear()
    mocks.pickDirectory.mockImplementationOnce(async () => {
      mPick.current = false
      throw new Error("pick fail")
    })
    await runPickWorkspaceAction({
      mountedRef: mPick,
      setWorkspacePath: vi.fn(),
      setError,
    })
    expect(setError).not.toHaveBeenCalled()

    // runSendAcpPromptAction: 非鉴权错误
    const setAuth = vi.fn()
    mocks.sendAntigravityAcpPrompt.mockRejectedValueOnce(new Error("prompt plain fail"))
    await runSendAcpPromptAction({
      activeSlot: "writer",
      activeSessionId: "sess-1",
      composerText: "hello",
      prompting: false,
      statusActiveSlot: "writer",
      attachContext: false,
      selectedFile: null,
      fileContent: "",
      setSlotComposerText: vi.fn(),
      beginPromptTurn: vi.fn(),
      finishPromptTurn: vi.fn(),
      setAuthRequired: setAuth,
      setError,
    })
    expect(setAuth).not.toHaveBeenCalled()
    expect(setError).toHaveBeenCalledWith("prompt plain fail")

    // runCancelAcpTurnAction: 卸载时报错
    const mCancel = { current: true }
    setError.mockClear()
    mocks.cancelAntigravityAcpTurn.mockImplementationOnce(async () => {
      mCancel.current = false
      throw new Error("cancel fail")
    })
    await runCancelAcpTurnAction({
      activeSessionId: "sess-1",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      mountedRef: mCancel,
      setError,
    })
    expect(setError).not.toHaveBeenCalled()

    // runPermissionDecisionAction: 卸载时报错与 finally
    const mPerm = { current: true }
    const setSubmitting = vi.fn()
    setError.mockClear()
    mocks.respondAntigravityAcpPermission.mockImplementationOnce(async () => {
      mPerm.current = false
      throw new Error("perm fail")
    })
    await runPermissionDecisionAction({
      requestId: "req-1",
      optionId: null,
      mountedRef: mPerm,
      setError,
      setSubmittingPermIds: setSubmitting,
    })
    expect(setSubmitting).toHaveBeenCalledTimes(1)
    expect(setError).not.toHaveBeenCalledWith("perm fail")

    // runSaveMessageAsDraftAction: 无法解析章号的草稿 + 较小章号 + 卸载报错
    mocks.listChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "第5章 序", content: "a", createdAt: 1, status: "draft" },
      { id: "d2", chapterName: "番外无章号", content: "b", createdAt: 2, status: "draft" },
      { id: "d3", chapterName: "第2章 旧", content: "c", createdAt: 3, status: "draft" },
    ])
    const mDraft = { current: true }
    setError.mockClear()
    mocks.writeDraft.mockImplementationOnce(async () => {
      mDraft.current = false
      throw new Error("draft write fail")
    })
    await runSaveMessageAsDraftAction({
      msgId: "m-1",
      text: "无章号正文",
      projectPath: "C:/proj",
      savingDraftMsgId: null,
      activeSlot: "writer",
      activeSessionId: "sess-1",
      chapterNextChapter: 3,
      mountedRef: mDraft,
      bumpDataVersion: vi.fn(),
      markRecentDraftWrite: vi.fn(),
      setSavingDraftMsgId: vi.fn(),
      setError,
      setSavedDraftMsgMap: vi.fn(),
      t: mockT,
    })
    expect(mocks.writeDraft).toHaveBeenCalledWith(
      "C:/proj",
      expect.stringContaining("6"),
      "无章号正文",
      expect.objectContaining({ sourceMessageId: "m-1" }),
    )
    expect(setError).toHaveBeenCalledWith(null)
    expect(setError).toHaveBeenCalledTimes(1)

    // runCopyMessageAction: 定时器触发前卸载 + 复制失败且已卸载
    vi.useFakeTimers()
    const writeText = vi.fn(async () => {})
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    const mCopy = { current: true }
    const setCopiedMsgId = vi.fn()
    const copiedTimerRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
    await runCopyMessageAction({
      msgId: "m-copy",
      text: "copy me",
      mountedRef: mCopy,
      copiedTimerRef,
      setCopiedMsgId,
      setError,
    })
    mCopy.current = false
    await vi.advanceTimersByTimeAsync(1500)
    expect(setCopiedMsgId).toHaveBeenCalledTimes(1)
    expect(setCopiedMsgId).toHaveBeenCalledWith("m-copy")

    const mCopyErr = { current: true }
    setError.mockClear()
    writeText.mockImplementationOnce(async () => {
      mCopyErr.current = false
      throw new Error("clip fail")
    })
    await runCopyMessageAction({
      msgId: "m-copy-2",
      text: "fail",
      mountedRef: mCopyErr,
      copiedTimerRef,
      setCopiedMsgId,
      setError,
    })
    expect(setError).not.toHaveBeenCalled()
  })

  it("enforces Writer writer-sub default lock and forwards allowFullLegacy: true only on explicit Writer opt-in", async () => {
    const mountedRef = { current: true }
    const setAuthRequired = vi.fn()
    const setBusy = vi.fn()
    const setError = vi.fn()
    const setMcpStatus = vi.fn()
    const setEnableHttpMcp = vi.fn()
    const applyStatusSnapshot = vi.fn()
    const applySessionCreated = vi.fn()
    const clearSavedDraftsForSlot = vi.fn()
    const fetchMcpStatus = vi.fn(async () => SAMPLE_MCP)

    // 1) runNewSessionAction: Writer full-legacy without opt-in omits mcpProfile & allowFullLegacy
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "s-lock-1" }))
    await runNewSessionAction({
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      mountedRef,
      transcript: [],
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t: mockT,
    })
    expect(mocks.createAntigravityAcpSession).toHaveBeenLastCalledWith(
      "C:/proj",
      true,
      undefined,
      undefined,
    )

    // 2) runNewSessionAction: Writer full-legacy WITH opt-in forwards "full-legacy" and true
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "s-opt-1" }))
    await runNewSessionAction({
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      mountedRef,
      transcript: [],
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t: mockT,
    })
    expect(mocks.createAntigravityAcpSession).toHaveBeenLastCalledWith(
      "C:/proj",
      true,
      "full-legacy",
      undefined,
      true,
    )

    // 3) runResumeSessionAction: Writer full-legacy WITH opt-in forwards "full-legacy" and true
    const init = createInitialDataState()
    init.slots.writer = {
      ...init.slots.writer,
      resumableSessionId: "prev-opt-1",
      resumableCwd: "C:/proj",
      resumableAttachLocalMcp: true,
      resumableMcpProfile: "full-legacy",
    }
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "prev-opt-1" }))
    mocks.getAntigravityAcpStatus.mockResolvedValueOnce(null)
    await runResumeSessionAction({
      prompting: false,
      busy: false,
      activeSlot: "writer",
      slots: init.slots,
      workspacePath: "C:/proj",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      mountedRef,
      fetchMcpStatus,
      applyStatusSnapshot,
      applySessionCreated,
      setAuthRequired,
      setBusy,
      setError,
      setMcpStatus,
      t: mockT,
    })
    expect(mocks.loadAntigravityAcpSession).toHaveBeenLastCalledWith(
      "prev-opt-1",
      "C:/proj",
      true,
      "full-legacy",
      undefined,
      true,
    )

    // 4) runRebuildSessionWithMcpAction & runConnectAndStartAction WITH opt-in forward "full-legacy" and true
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "s-reb-1" }))
    mocks.getAntigravityAcpStatus.mockResolvedValueOnce(null)
    await runRebuildSessionWithMcpAction({
      startLocalMcpFirst: false,
      activeSlot: "writer",
      applySessionCreated,
      applyStatusSnapshot,
      busy: false,
      clearSavedDraftsForSlot,
      connected: true,
      fetchMcpStatus,
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      mountedRef,
      prompting: false,
      setAuthRequired,
      setBusy,
      setEnableHttpMcp,
      setError,
      setMcpStatus,
      statusActiveSlot: "writer",
      statusHttpMcpEnabled: true,
      t: mockT,
      transcript: [],
      workspacePath: "C:/proj",
    })
    expect(mocks.createAntigravityAcpSession).toHaveBeenLastCalledWith(
      "C:/proj",
      true,
      "full-legacy",
      undefined,
      true,
    )

    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus())
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "s-cs-1" }))
    await runConnectAndStartAction({
      canConnect: true,
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      mountedRef,
      transcript: [],
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
      t: mockT,
    })
    expect(mocks.createAntigravityAcpSession).toHaveBeenLastCalledWith(
      "C:/proj",
      true,
      "full-legacy",
      undefined,
      true,
    )
  })

  it("runConnectAndStartAction 在 enableHttpMcp 且本地 MCP 未运行时按需以 project 范围拉起（失败不阻断连接）", async () => {
    const mountedRef = { current: true }
    const fetchMcpStatus = vi.fn(async () => SAMPLE_MCP)
    const clearSavedDraftsForSlot = vi.fn()
    const applyStatusSnapshot = vi.fn()
    const applySessionCreated = vi.fn()
    const setBusy = vi.fn()
    const setError = vi.fn()
    const setAuthRequired = vi.fn()
    const setMcpStatus = vi.fn()

    mocks.invoke.mockClear()
    mocks.invoke.mockResolvedValueOnce(17321)
    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus())
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "s-auto-mcp-1", attachedLocalMcp: true }))

    await runConnectAndStartAction({
      canConnect: true,
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      enableHttpMcp: true,
      mcpRunning: false,
      mcpProfile: "writer-sub",
      mountedRef,
      transcript: [],
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
      t: mockT,
    })

    expect(mocks.invoke).toHaveBeenCalledWith("mcp_server_start", { scope: "project" })
    expect(applySessionCreated).toHaveBeenCalled()

    // MCP 启动失败时 fail-soft：继续建立 ACP 连接而不报错中断
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.invoke.mockRejectedValueOnce(new Error("port busy"))
    mocks.connectAntigravityAcp.mockResolvedValueOnce(makeStatus())
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(makeSessionResult({ sessionId: "s-auto-mcp-2" }))

    await runConnectAndStartAction({
      canConnect: true,
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      enableHttpMcp: true,
      mcpRunning: false,
      mcpProfile: "writer-sub",
      mountedRef,
      transcript: [],
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy,
      setError,
      setAuthRequired,
      setMcpStatus,
      t: mockT,
    })
    expect(setError).not.toHaveBeenCalledWith("port busy")
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it("supports lossless rebuild via session/load (with fallback to newSession), history session loading, Reviewer->Writer & Architect->Writer handoffs, and latest_draft context attachment + usage forwarding", async () => {
    const applySessionCreated = vi.fn()
    const applyStatusSnapshot = vi.fn()
    const appendSystemMessage = vi.fn()
    const setSlotComposerText = vi.fn()
    const clearSavedDraftsForSlot = vi.fn()
    const finishPromptTurn = vi.fn()
    const setError = vi.fn()

    // 1. Lossless rebuild succeeds via loadAntigravityAcpSession -> preserveTranscript: true
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "sess-lossless-1", attachedLocalMcp: true }),
    )
    await runRebuildSessionWithMcpAction({
      startLocalMcpFirst: false,
      connected: true,
      statusHttpMcpEnabled: true,
      busy: false,
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      activeSessionId: "sess-lossless-1",
      supportsLoadSession: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      transcript: [{ id: "u1", role: "user", text: "hi" }],
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy: vi.fn(),
      setError,
      setAuthRequired: vi.fn(),
      setEnableHttpMcp: vi.fn(),
      setMcpStatus: vi.fn(),
      t: mockT,
    })
    expect(mocks.loadAntigravityAcpSession).toHaveBeenCalledWith("sess-lossless-1", "C:/proj", true, undefined, undefined)
    expect(applySessionCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "sess-lossless-1" }),
      expect.stringContaining("sessionRefreshedLossless"),
      "writer",
      { preserveTranscript: true },
    )
    expect(clearSavedDraftsForSlot).not.toHaveBeenCalled()

    // 2. Lossless rebuild falls back cleanly to createAntigravityAcpSession if loadSession rejects
    mocks.loadAntigravityAcpSession.mockRejectedValueOnce(new Error("expired"))
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "sess-fresh-2", attachedLocalMcp: true }),
    )
    await runRebuildSessionWithMcpAction({
      startLocalMcpFirst: false,
      connected: true,
      statusHttpMcpEnabled: true,
      busy: false,
      prompting: false,
      workspacePath: "C:/proj",
      activeSlot: "writer",
      statusActiveSlot: "writer",
      activeSessionId: "sess-expired-1",
      supportsLoadSession: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      transcript: [],
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setBusy: vi.fn(),
      setError,
      setAuthRequired: vi.fn(),
      setEnableHttpMcp: vi.fn(),
      setMcpStatus: vi.fn(),
      t: mockT,
    })
    expect(mocks.createAntigravityAcpSession).toHaveBeenCalled()
    expect(applySessionCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "sess-fresh-2" }),
      expect.stringContaining("sessionStartedWithMcp"),
      "writer",
    )

    // 3. History session loading via runLoadHistorySessionAction
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "sess-hist-9", attachedLocalMcp: true }),
    )
    await runLoadHistorySessionAction({
      sessionId: "sess-hist-9",
      sessionCwd: "C:/proj",
      workspacePath: "C:/proj",
      busy: false,
      prompting: false,
      activeSlot: "writer",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef: { current: true },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      applyStatusSnapshot,
      applySessionCreated,
      setBusy: vi.fn(),
      setError,
      setAuthRequired: vi.fn(),
      setMcpStatus: vi.fn(),
      t: mockT,
    })
    expect(mocks.loadAntigravityAcpSession).toHaveBeenLastCalledWith("sess-hist-9", "C:/proj", true, undefined, undefined)

    // 4. Reviewer -> Writer revision handoff (reuses healthy writer slot, strictly pre-fill only)
    mocks.storeState.slots.writer = {
      ...mocks.storeState.slots.writer,
      sessionId: "sess-w-live",
      localMcpStale: false,
      attachedLocalMcp: true,
    }
    mocks.storeState.slots.reviewer = {
      ...mocks.storeState.slots.reviewer,
      transcript: [{ id: "r1", role: "assistant", text: "P0 连续性冲突：雨夜时间倒流。" }],
    }
    mocks.listChapterDrafts.mockResolvedValueOnce([
      { id: "draft-r1", chapterName: "第5章", content: "正文内容", createdAt: 1000, status: "draft" },
    ])
    mocks.switchAntigravityAcpSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "writer" }))
    await runHandOffReviewerToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/proj",
      projectPath: "C:/proj",
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "zh-CN",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot: vi.fn(),
      setAuthRequired: vi.fn(),
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: mockT,
    })
    expect(setSlotComposerText).toHaveBeenCalledWith(
      "writer",
      expect.stringContaining("draft.patch"),
    )

    // 5. Architect -> Writer drafting handoff
    mocks.storeState.slots.architect = {
      ...mocks.storeState.slots.architect,
      transcript: [{ id: "a1", role: "assistant", text: "第 6 章分场景细纲：决战前夜。" }],
    }
    mocks.switchAntigravityAcpSlot.mockResolvedValueOnce(makeStatus({ activeSlot: "writer" }))
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/proj",
      chapterNextChapter: 6,
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "zh-CN",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot: vi.fn(),
      setAuthRequired: vi.fn(),
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: mockT,
    })
    expect(setSlotComposerText).toHaveBeenCalledWith(
      "writer",
      expect.stringContaining("context.prepare_write"),
    )

    // 6. Send prompt with attachContextMode: "latest_draft" + usage telemetry forwarding
    mocks.listChapterDrafts.mockResolvedValueOnce([
      { id: "draft-send", chapterName: "第5章", content: "最新待审草稿正文。", createdAt: 2000, status: "draft" },
    ])
    mocks.sendAntigravityAcpPrompt.mockResolvedValueOnce({
      stopReason: "end_turn",
      usage: { inputTokens: 600, outputTokens: 200, totalTokens: 800 },
      rawResult: {},
    })
    await runSendAcpPromptAction({
      activeSessionId: "sess-w-live",
      activeSlot: "writer",
      composerText: "请优化对话节奏",
      prompting: false,
      statusActiveSlot: "writer",
      attachContext: false,
      attachContextMode: "latest_draft",
      projectPath: "C:/proj",
      selectedFile: null,
      fileContent: "",
      setSlotComposerText: vi.fn(),
      beginPromptTurn: vi.fn(),
      finishPromptTurn,
      setError,
      setAuthRequired: vi.fn(),
    })
    expect(mocks.sendAntigravityAcpPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-w-live",
        contextTitle: "[Draft] 第5章",
        contextText: "最新待审草稿正文。",
      }),
    )
    expect(finishPromptTurn).toHaveBeenCalledWith(
      "end_turn",
      "writer",
      expect.objectContaining({ inputTokens: 600, outputTokens: 200, totalTokens: 800 }),
    )
  })

  it("covers stale lossless load, fallback session creation, empty cwd, and error paths in handoff actions", async () => {
    const applySessionCreated = vi.fn()
    const applyStatusSnapshot = vi.fn()
    const appendSystemMessage = vi.fn()
    const setSlotComposerText = vi.fn()
    const setAuthRequired = vi.fn()
    const setError = vi.fn()

    // 1. Reviewer handoff: stale reviewer slot succeeds via lossless loadAntigravityAcpSession
    mocks.storeState.slots.reviewer = {
      ...mocks.storeState.slots.reviewer,
      sessionId: "sess-rev-stale",
      localMcpStale: true,
      attachedLocalMcp: false,
    }
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "sess-rev-stale", attachedLocalMcp: true }),
    )
    await runHandOffToReviewerAction({
      connected: true,
      busy: false,
      reviewerPrompting: false,
      workspacePath: "C:/proj",
      projectPath: "C:/proj",
      statusHttpMcpEnabled: true,
      supportsLoadSession: true,
      enableHttpMcp: true,
      language: "en",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: mockT,
    })
    expect(applySessionCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "sess-rev-stale" }),
      expect.stringContaining("sessionRefreshedLossless"),
      "reviewer",
      { preserveTranscript: true },
    )

    // 2. Reviewer -> Writer handoff: empty cwd + stale writer slot lossless load failure -> fallback create + listChapterDrafts error
    await runHandOffReviewerToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "   ",
      projectPath: "C:/proj",
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "en",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: mockT,
    })
    expect(setError).toHaveBeenCalledWith("antigravityAcp.workspaceRequired")

    mocks.storeState.slots.writer = {
      ...mocks.storeState.slots.writer,
      sessionId: "sess-w-stale",
      localMcpStale: true,
      mcpProfile: "full-legacy",
    }
    mocks.listChapterDrafts.mockRejectedValueOnce(new Error("disk err"))
    mocks.loadAntigravityAcpSession.mockRejectedValueOnce(new Error("stale expired"))
    mocks.createAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "sess-w-recreated", attachedLocalMcp: true }),
    )
    await runHandOffReviewerToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/proj",
      projectPath: "C:/proj",
      statusHttpMcpEnabled: true,
      supportsLoadSession: true,
      enableHttpMcp: true,
      allowFullLegacy: true,
      language: "en",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: mockT,
    })
    expect(mocks.createAntigravityAcpSession).toHaveBeenLastCalledWith("C:/proj", true, "full-legacy", "writer", true)

    // 3. Architect -> Writer handoff: empty cwd + auth-required error path + lossless load success
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "",
      chapterNextChapter: 7,
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "en",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: mockT,
    })
    expect(setError).toHaveBeenCalledWith("antigravityAcp.workspaceRequired")

    mocks.storeState.slots.writer = {
      ...mocks.storeState.slots.writer,
      sessionId: "sess-w-auth",
      localMcpStale: true,
      mcpProfile: "writer-sub",
    }
    mocks.loadAntigravityAcpSession.mockResolvedValueOnce(
      makeSessionResult({ sessionId: "sess-w-auth", attachedLocalMcp: true }),
    )
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/proj",
      chapterNextChapter: 7,
      statusHttpMcpEnabled: true,
      supportsLoadSession: true,
      enableHttpMcp: true,
      language: "en",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: mockT,
    })
    expect(applySessionCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "sess-w-auth" }),
      expect.stringContaining("sessionRefreshedLossless"),
      "writer",
      { preserveTranscript: true },
    )

    mocks.storeState.slots.writer = {
      ...mocks.storeState.slots.writer,
      sessionId: null,
      localMcpStale: false,
    }
    mocks.createAntigravityAcpSession.mockRejectedValueOnce(new Error("RPC error -32000: auth required"))
    await runHandOffArchitectToWriterAction({
      connected: true,
      busy: false,
      writerPrompting: false,
      workspacePath: "C:/proj",
      chapterNextChapter: 7,
      statusHttpMcpEnabled: true,
      enableHttpMcp: true,
      language: "en",
      mountedRef: { current: true },
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn(async () => SAMPLE_MCP),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText,
      t: mockT,
    })
    expect(setAuthRequired).toHaveBeenCalledWith(true)
  })
})
