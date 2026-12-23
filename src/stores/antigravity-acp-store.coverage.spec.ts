// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AcpEventPayload, AcpStatusSnapshot } from "@/lib/antigravity-acp-client"

const mocks = vi.hoisted(() => ({
  listen: vi.fn<(event: string, cb: (evt: { payload: AcpEventPayload }) => void) => Promise<() => void>>(),
  isTauri: vi.fn(() => true),
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return { ...actual, isTauri: mocks.isTauri }
})

import {
  disposeAcpEventListener,
  ensureAcpEventListener,
  useAntigravityAcpStore,
} from "./antigravity-acp-store"

function makeStatus(overrides: Partial<AcpStatusSnapshot> = {}): AcpStatusSnapshot {
  return {
    connected: true,
    binaryPath: "agy.exe",
    agentName: "Antigravity",
    agentVersion: "2.0.0",
    protocolVersion: 1,
    authMethods: [],
    activeSessionId: "s-writer",
    cwd: "C:/proj",
    configOptions: [],
    pendingPermissions: [],
    httpMcpEnabled: true,
    inFlightPrompt: false,
    ...overrides,
  }
}

describe("antigravity-acp-store coverage", () => {
  beforeEach(() => {
    mocks.listen.mockReset()
    mocks.isTauri.mockReturnValue(true)
    disposeAcpEventListener()
    useAntigravityAcpStore.getState().reset()
  })

  afterEach(() => {
    disposeAcpEventListener()
    useAntigravityAcpStore.getState().reset()
  })

  it("handles disconnect/connect/stale/stderr/protocol_warning and permission edge cases", () => {
    const store = useAntigravityAcpStore.getState()

    // Disconnected guards: stale / permission_request / permission_resolved / session_update no-op
    store.handleAcpEvent({ kind: "local_mcp_stale", slot: "writer", reason: "token_expired" } as AcpEventPayload)
    store.handleAcpEvent({
      kind: "permission_request",
      permission: { requestId: "r0", sessionId: "s0", title: "perm", options: [] },
    })
    store.handleAcpEvent({ kind: "permission_resolved", requestId: "r0", optionId: null })
    store.handleAcpEvent({
      kind: "session_update",
      params: { sessionId: "s0", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t" } } },
    })

    // Connect both writer and reviewer with status snapshot
    store.applyStatusSnapshot(
      makeStatus({
        slots: {
          writer: {
            slot: "writer",
            sessionId: "sw1",
            cwd: "C:/w",
            pendingPermissions: [],
            configOptions: [],
            inFlightPrompt: false,
            attachedLocalMcp: true,
            readOnly: false,
            localMcpStale: false,
            localMcpStaleReason: null,
          },
          reviewer: {
            slot: "reviewer",
            sessionId: "sr1",
            cwd: "C:/r",
            pendingPermissions: [],
            configOptions: [],
            inFlightPrompt: false,
            attachedLocalMcp: false,
            readOnly: true,
            localMcpStale: false,
            localMcpStaleReason: null,
          },
        },
        resumableSlots: {
          writer: { slot: "writer", sessionId: "sw-old", cwd: "C:/w", attachLocalMcp: true, mcpProfile: "writer-sub" },
        },
      }),
    )

    // local_mcp_stale with unmatched slot/session returns state; with message sets error
    store.handleAcpEvent({ kind: "local_mcp_stale", sessionId: "non-existent", reason: "stale" } as AcpEventPayload)
    store.handleAcpEvent({
      kind: "local_mcp_stale",
      slot: "writer",
      reason: "stale_reason",
      message: "MCP需要重连",
    } as AcpEventPayload)
    expect(useAntigravityAcpStore.getState().error).toBe("MCP需要重连")

    // blank stderr skipped; protocol_warning w/ and w/o preview
    const prevStderrLen = useAntigravityAcpStore.getState().stderrLogs.length
    store.handleAcpEvent({ kind: "stderr", message: "   \n" })
    expect(useAntigravityAcpStore.getState().stderrLogs).toHaveLength(prevStderrLen)
    store.handleAcpEvent({
      kind: "protocol_warning",
      code: "OVERSIZE",
      message: "truncated frame",
      bytes: 200,
      limitBytes: 100,
      preview: "  abc  ",
    })
    store.handleAcpEvent({
      kind: "protocol_warning",
      code: "WARN2",
      message: "no preview",
      bytes: 50,
      limitBytes: 100,
      preview: "",
    })
    expect(useAntigravityAcpStore.getState().stderrLogs.length).toBeGreaterThanOrEqual(2)

    // permission_request falling back to permission.slot and deduping requestId; permission_resolved unmatched vs matched
    store.handleAcpEvent({
      kind: "permission_request",
      permission: { requestId: "p1", sessionId: "sw1", slot: "writer", title: "Allow write", options: [] },
    })
    store.handleAcpEvent({
      kind: "permission_request",
      permission: { requestId: "p1", sessionId: "sw1", slot: "writer", title: "Allow write v2", options: [] },
    })
    expect(useAntigravityAcpStore.getState().slots.writer.pendingPermissions).toHaveLength(1)
    store.handleAcpEvent({ kind: "permission_resolved", requestId: "missing-id", optionId: null })
    store.handleAcpEvent({ kind: "permission_resolved", requestId: "p1", optionId: null })
    expect(useAntigravityAcpStore.getState().slots.writer.pendingPermissions).toHaveLength(0)

    // W0-6: permission_resolved with timedOut=true appends diagnostic line; extension_notification routed & invalid ignored
    store.handleAcpEvent({
      kind: "permission_request",
      permission: { requestId: "p-ttl", sessionId: "sw1", slot: "writer", title: "Timed out tool", options: [] },
    })
    store.handleAcpEvent({
      kind: "permission_resolved",
      requestId: "p-ttl",
      optionId: null,
      timedOut: true,
      reason: "permission_timeout",
    })
    expect(useAntigravityAcpStore.getState().slots.writer.pendingPermissions).toHaveLength(0)
    expect(
      useAntigravityAcpStore
        .getState()
        .slots.writer.stderrLogs.some((line) => line.includes("[permission_timeout]")),
    ).toBe(true)

    store.handleAcpEvent({
      kind: "extension_notification",
      method: "session/progress",
      params: { sessionId: "sw1", message: "step ok" },
      slot: "writer",
    })
    store.handleAcpEvent({
      kind: "extension_notification",
      method: "session/update",
      params: {},
    })
    expect(
      useAntigravityAcpStore
        .getState()
        .slots.writer.stderrLogs.some((line) => line.includes("[extension:session/progress] step ok")),
    ).toBe(true)

    // session_update config_option_update, thought chunk, other/unparsed, non-draft tool_call
    store.handleAcpEvent({
      kind: "session_update",
      params: {
        sessionId: "sw1",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [{ id: "m", name: "Model", category: "model", currentValue: "gpt-4o", options: [] }],
        },
      },
    })
    store.handleAcpEvent({
      kind: "session_update",
      params: {
        sessionId: "sw1",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考中..." } },
      },
    })
    store.handleAcpEvent({
      kind: "session_update",
      params: { sessionId: "sw1", update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
    })
    store.handleAcpEvent({
      kind: "session_update",
      params: {},
    })
    store.handleAcpEvent({
      kind: "session_update",
      params: {
        sessionId: "sw1",
        update: { sessionUpdate: "tool_call", toolCallId: "t-read", title: "chapter.read", status: "completed" },
      },
    })

    // Partial slot disconnect while reviewer stays live, then disconnect reviewer (anyOtherLive=false)
    store.handleAcpEvent({
      kind: "disconnected",
      slot: "writer",
      reason: "eof",
      resumableSessionId: "sw1",
      cwd: "C:/w",
    })
    expect(useAntigravityAcpStore.getState().status?.connected).toBe(true)
    store.handleAcpEvent({
      kind: "disconnected",
      slot: "reviewer",
      reason: "closed",
    })
    expect(useAntigravityAcpStore.getState().status?.connected).toBe(false)

    // Full disconnected event clears authRequired and resets status snapshot
    store.setAuthRequired(true)
    store.handleAcpEvent({ kind: "disconnected", reason: "closed" })
    expect(useAntigravityAcpStore.getState().authRequired).toBe(false)
  })

  it("handles applyStatusSnapshot disconnected/resumable/legacy branches and applySessionCreated options", () => {
    const store = useAntigravityAcpStore.getState()

    // Disconnected snapshot with resumableSlots omitted vs explicit null/populated
    store.applyStatusSnapshot(makeStatus({ connected: false, resumableSlots: undefined }))
    store.applyStatusSnapshot(
      makeStatus({
        connected: false,
        resumableSlots: {
          writer: { slot: "writer", sessionId: "rw", cwd: "C:/w", attachLocalMcp: true, mcpProfile: null },
          reviewer: { slot: "reviewer", sessionId: "rr", cwd: "C:/r", attachLocalMcp: false, mcpProfile: "reviewer" },
          architect: { slot: "architect", sessionId: "ra", cwd: "C:/a", attachLocalMcp: false, mcpProfile: null },
        },
      }),
    )

    // Connected snapshot with st.slots partial (only writer present -> reviewer/architect fallback)
    store.applyStatusSnapshot(
      makeStatus({
        connected: true,
        activeSlot: "writer",
        parentCodeRepoWarning: "repo warn",
        slots: {
          writer: {
            slot: "writer",
            sessionId: "sw",
            cwd: "C:/w",
            pendingPermissions: [],
            configOptions: [],
            inFlightPrompt: false,
            attachedLocalMcp: false,
            readOnly: false,
            localMcpStale: false,
            localMcpStaleReason: null,
          },
        },
        resumableSlots: {
          reviewer: { slot: "reviewer", sessionId: "rr", cwd: "C:/r", attachLocalMcp: false, mcpProfile: null },
        },
      }),
    )

    // Legacy single-slot mode (slots === undefined)
    store.applyStatusSnapshot(
      makeStatus({
        slots: undefined,
        activeSlot: "reviewer",
        activeSessionId: "s-rev",
        localMcpProfile: "writer-sub",
        parentCodeRepoWarning: "legacy warn",
        inFlightPrompt: undefined as unknown as boolean,
      }),
    )
    expect(useAntigravityAcpStore.getState().slots.reviewer.mcpProfile).toBe("reviewer")

    store.applyStatusSnapshot(
      makeStatus({
        slots: undefined,
        activeSlot: "writer",
        activeSessionId: null,
        resumableSlots: {
          writer: { slot: "writer", sessionId: "w-res", cwd: "C:/w", attachLocalMcp: true, mcpProfile: null },
        },
      }),
    )
    store.applyStatusSnapshot(
      makeStatus({
        slots: undefined,
        activeSlot: "writer",
        activeSessionId: null,
        resumableSlots: undefined,
      }),
    )

    // applySessionCreated variants: preserveTranscript, reviewer forced, no systemMessage, explicit warning
    store.applySessionCreated(
      {
        sessionId: "s-new-1",
        cwd: "C:/proj",
        attachedLocalMcp: true,
        localMcpProfile: "writer-sub",
        localMcpScope: "write",
        readOnly: false,
        configOptions: [],
        parentCodeRepoWarning: "warn-on-create",
        rawResult: {},
      },
      "会话就绪",
      "writer",
      { preserveTranscript: false },
    )
    store.applySessionCreated(
      {
        sessionId: "s-new-2",
        cwd: "C:/proj",
        attachedLocalMcp: false,
        readOnly: false,
        configOptions: [],
        rawResult: {},
      },
      undefined,
      "writer",
      { preserveTranscript: true },
    )
    store.applySessionCreated(
      {
        sessionId: "s-rev-2",
        cwd: "C:/proj",
        attachedLocalMcp: false,
        readOnly: true,
        configOptions: [],
        rawResult: {},
      },
      "保留消息",
      "reviewer",
      { preserveTranscript: true },
    )
    expect(useAntigravityAcpStore.getState().slots.reviewer.readOnly).toBe(true)
  })

  it("handles store mutators, no-ops & ensureAcpEventListener edge paths", async () => {
    const store = useAntigravityAcpStore.getState()
    store.setActiveSlot("writer")
    store.setSlotComposerText("writer", "hello")
    store.setSlotComposerText("writer", "hello")
    store.setComposerText("world")
    store.setComposerText("world")
    store.setConfigOptions([{ id: "a", name: "A", currentValue: "1", options: [] }])
    store.setConfigOptions((prev) => [...prev, { id: "b", name: "B", currentValue: "2", options: [] }], "writer")
    store.setAuthRequired(true)
    store.setError("err-x")
    store.setPrompting(true, "writer")
    store.finishPromptTurn(undefined, "writer")
    store.markRecentDraftWrite("   ", "writer")
    expect(useAntigravityAcpStore.getState().slots.writer.recentDraftWriteSummary).toBeNull()
    store.markRecentDraftWrite("第1章草稿", "writer")
    expect(useAntigravityAcpStore.getState().slots.writer.recentDraftWriteSummary).toBe("第1章草稿")
    store.appendSystemMessage("系统通知", "writer")
    store.clearTranscript("writer")
    store.clearStderr()

    // Non-Tauri short circuit
    mocks.isTauri.mockReturnValue(false)
    await expect(ensureAcpEventListener()).resolves.toBeUndefined()
    expect(mocks.listen).not.toHaveBeenCalled()

    // Generation mismatch after disposeAcpEventListener before promise resolves (cleans up unlisten)
    mocks.isTauri.mockReturnValue(true)
    const lateUnlisten = vi.fn()
    let resolveLate!: (fn: () => void) => void
    mocks.listen.mockImplementationOnce(
      () => new Promise<() => void>((resolve) => {
        resolveLate = resolve
      }),
    )
    const pending = ensureAcpEventListener()
    disposeAcpEventListener()
    resolveLate(lateUnlisten)
    await pending
    expect(lateUnlisten).toHaveBeenCalledTimes(1)

    // Listener failure resets listenerPromise so subsequent retry succeeds
    mocks.listen.mockRejectedValueOnce(new Error("tauri bus offline"))
    await expect(ensureAcpEventListener()).rejects.toThrow("tauri bus offline")
    const okUnlisten = vi.fn()
    const listenerHolder: { handler: ((evt: { payload: AcpEventPayload }) => void) | null } = {
      handler: null,
    }
    mocks.listen.mockImplementationOnce(async (_event, cb) => {
      listenerHolder.handler = cb
      return okUnlisten
    })
    await ensureAcpEventListener()
    // Dispose invalidates gen check inside callback
    disposeAcpEventListener()
    listenerHolder.handler?.({ payload: { kind: "stderr", message: "stale event after dispose" } })
    expect(okUnlisten).toHaveBeenCalledTimes(1)
  })
})

describe("antigravity-acp-store complementary branch coverage", () => {
  beforeEach(() => {
    mocks.listen.mockReset()
    mocks.isTauri.mockReturnValue(true)
    disposeAcpEventListener()
    useAntigravityAcpStore.getState().reset()
  })

  afterEach(() => {
    disposeAcpEventListener()
    useAntigravityAcpStore.getState().reset()
  })

  it("covers null status disconnects, legacy slot disconnect, stale without message, blank permSid, unknown evt, and title fallback", () => {
    const store = useAntigravityAcpStore.getState()

    // status === null 时 slot 断连与全量断连
    store.handleAcpEvent({ kind: "disconnected", slot: "writer", reason: "eof" })
    expect(useAntigravityAcpStore.getState().status).toBeNull()
    store.handleAcpEvent({ kind: "disconnected", reason: "closed" })
    expect(useAntigravityAcpStore.getState().status).toBeNull()

    // legacy snapshot (slots === undefined) 后触发单槽断连，覆盖 state.status.slots ?? {}
    store.applyStatusSnapshot(makeStatus({ slots: undefined, activeSlot: "writer", activeSessionId: "s-leg" }))
    store.handleAcpEvent({ kind: "disconnected", slot: "writer", reason: "eof" })
    expect(useAntigravityAcpStore.getState().status?.connected).toBe(false)

    // 重连以覆盖 local_mcp_stale 无 message、permission_request 空白 sessionId、未知 evt.kind、tool_call_update 缺省 title
    store.applyStatusSnapshot(
      makeStatus({
        slots: {
          writer: {
            slot: "writer",
            sessionId: "sw-cov",
            cwd: "C:/w",
            pendingPermissions: [],
            configOptions: [],
            inFlightPrompt: false,
            attachedLocalMcp: true,
            readOnly: false,
            localMcpStale: false,
            localMcpStaleReason: null,
          },
        },
      }),
    )
    store.handleAcpEvent({ kind: "local_mcp_stale", slot: "writer", reason: "token_expired" } as AcpEventPayload)
    expect(useAntigravityAcpStore.getState().slots.writer.localMcpStale).toBe(true)

    store.handleAcpEvent({
      kind: "permission_request",
      slot: "writer",
      permission: { requestId: "p-blank-sid", sessionId: "   ", title: "Allow", options: [] },
    })
    expect(useAntigravityAcpStore.getState().slots.writer.pendingPermissions).toHaveLength(1)

    store.handleAcpEvent({ kind: "unrecognized_event_kind" } as unknown as AcpEventPayload)

    store.handleAcpEvent({
      kind: "session_update",
      params: {
        sessionId: "sw-cov",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc-no-title", status: "in_progress" },
      },
    })
    const writerTranscript = useAntigravityAcpStore.getState().slots.writer.transcript
    expect(writerTranscript[0]?.tools?.[0]?.title).toBe("tc-no-title")
  })

  it("covers resumable mcpProfile fallback, missing activeSlot in slots map, legacy snapshot omitting resumableSlots/arrays, and default slotOverride mutators", () => {
    const store = useAntigravityAcpStore.getState()

    // disconnected + reviewer resumable mcpProfile 为 undefined
    store.applyStatusSnapshot(
      makeStatus({
        connected: false,
        resumableSlots: {
          reviewer: { slot: "reviewer", sessionId: "rr-1", cwd: "C:/r", attachLocalMcp: false },
        },
      }),
    )
    expect(useAntigravityAcpStore.getState().slots.reviewer.resumableMcpProfile).toBeNull()

    // connected + st.slots 为空对象（activeSlot === "writer" 不在 st.slots 中）
    store.applyStatusSnapshot(
      makeStatus({
        connected: true,
        activeSlot: "writer",
        cwd: "C:/active-w",
        parentCodeRepoWarning: "warn-active",
        slots: {},
      }),
    )
    expect(useAntigravityAcpStore.getState().slots.writer.cwd).toBe("C:/active-w")
    expect(useAntigravityAcpStore.getState().slots.writer.parentCodeRepoWarning).toBe("warn-active")

    store.applyStatusSnapshot(
      makeStatus({
        connected: true,
        activeSlot: "writer",
        cwd: undefined as unknown as string,
        parentCodeRepoWarning: undefined,
        slots: {},
      }),
    )
    expect(useAntigravityAcpStore.getState().slots.writer.cwd).toBeNull()
    expect(useAntigravityAcpStore.getState().slots.writer.parentCodeRepoWarning).toBeNull()

    // legacy snapshot 不包含 resumableSlots 属性且 cwd/pendingPermissions/configOptions 缺省
    const legacyNoResumable = makeStatus({
      slots: undefined,
      activeSlot: "writer",
      activeSessionId: null,
      cwd: undefined as unknown as string,
      pendingPermissions: undefined as unknown as [],
      configOptions: undefined as unknown as [],
    })
    delete (legacyNoResumable as { resumableSlots?: unknown }).resumableSlots
    store.applyStatusSnapshot(legacyNoResumable)
    expect(useAntigravityAcpStore.getState().slots.writer.pendingPermissions).toEqual([])

    // applySessionCreated 省略 slotOverride（命中 res.slot 与 configOptions ?? []）
    store.applySessionCreated({
      slot: "reviewer",
      sessionId: "sr-created",
      cwd: "C:/r",
      attachedLocalMcp: false,
      readOnly: true,
      configOptions: undefined as unknown as [],
      rawResult: {},
    })
    expect(useAntigravityAcpStore.getState().slots.reviewer.sessionId).toBe("sr-created")

    // 缺省 slotOverride 触发 ?? state.activeSlot 分支（上一步 applySessionCreated 已将 activeSlot 切为 reviewer）
    store.setPrompting(true)
    store.finishPromptTurn("end_turn")
    store.appendSystemMessage("default-slot-msg")
    expect(
      useAntigravityAcpStore.getState().slots.reviewer.transcript.some((m) => m.text === "default-slot-msg"),
    ).toBe(true)
    store.clearTranscript()
    expect(useAntigravityAcpStore.getState().slots.reviewer.transcript).toEqual([])
  })

  it("covers live listener callback dispatch and stale catch generation mismatch", async () => {
    const holder: { handler: ((evt: { payload: AcpEventPayload }) => void) | null } = { handler: null }
    mocks.listen.mockImplementationOnce(async (_event, cb) => {
      holder.handler = cb
      return () => {}
    })
    await ensureAcpEventListener()
    holder.handler?.({ payload: { kind: "stderr", message: "live-stderr-line" } })
    expect(useAntigravityAcpStore.getState().stderrLogs).toContain("live-stderr-line")

    // extension_notification 在断连态与异会话态均被忽略，仅匹配槽位落日志
    useAntigravityAcpStore.getState().handleAcpEvent({
      kind: "extension_notification",
      method: "session/progress",
      params: { sessionId: "foreign-sid", message: "dropped-when-disconnected" },
    })
    expect(
      useAntigravityAcpStore.getState().stderrLogs.some((l) => l.includes("dropped-when-disconnected")),
    ).toBe(false)

    useAntigravityAcpStore.getState().applyStatusSnapshot(
      makeStatus({
        connected: true,
        activeSlot: "writer",
        activeSessionId: "sid-writer-1",
      }),
    )
    useAntigravityAcpStore.getState().handleAcpEvent({
      kind: "extension_notification",
      method: "session/progress",
      params: { sessionId: "foreign-sid", message: "dropped-foreign-session" },
    })
    expect(
      useAntigravityAcpStore.getState().slots.writer.stderrLogs.some((l) => l.includes("dropped-foreign-session")),
    ).toBe(false)

    useAntigravityAcpStore.getState().handleAcpEvent({
      kind: "extension_notification",
      method: "session/progress",
      params: { sessionId: "sid-writer-1", message: "matched-writer-progress" },
      slot: "writer",
    })
    expect(
      useAntigravityAcpStore.getState().slots.writer.stderrLogs.some((l) => l.includes("matched-writer-progress")),
    ).toBe(true)

    disposeAcpEventListener()
    let rejectLate!: (err: Error) => void
    mocks.listen.mockImplementationOnce(
      () => new Promise<() => void>((_resolve, reject) => {
        rejectLate = reject
      }),
    )
    const pendingFail = ensureAcpEventListener()
    disposeAcpEventListener()
    rejectLate(new Error("late bus error"))
    await expect(pendingFail).rejects.toThrow("late bus error")
  })
})
