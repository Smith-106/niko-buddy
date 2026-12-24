// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"

const mockInvoke = vi.fn()
const mockListen = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => mockListen(...args),
}))

import {
  authenticateAntigravityAcp,
  cancelAntigravityAcpTurn,
  connectAntigravityAcp,
  createAntigravityAcpSession,
  disconnectAntigravityAcp,
  getAntigravityAcpStatus,
  getWriterPluginStatus,
  installGlobalWriterPlugin,
  isAcpAuthRequiredError,
  isAcpRoleSlotId,
  isWriterPluginStatus,
  listenAntigravityAcpEvents,
  loadAntigravityAcpSession,
  parseAcpConfigOptions,
  parseAcpSessionUpdate,
  parseAcpUsage,
  respondAntigravityAcpPermission,
  sendAntigravityAcpPrompt,
  setAntigravityAcpConfigOption,
  switchAntigravityAcpSlot,
  syncProjectWriterPlugin,
  type AcpExtraMcpServerSpec,
} from "./antigravity-acp-client"

describe("antigravity-acp-client 10D optional args & parsers coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInvoke.mockResolvedValue({ ok: true })
  })

  it("covers all invoke wrappers with extraMcpServers, allowFullLegacy, slot, and confirmHighRiskOverride", async () => {
    const extra: AcpExtraMcpServerSpec[] = [
      { name: "weknora", transport: "http", url: "http://127.0.0.1:8090/mcp", headers: [{ name: "X-Key", value: "abc" }] } as unknown as AcpExtraMcpServerSpec,
    ]
    await getAntigravityAcpStatus()
    await connectAntigravityAcp({ cwd: "C:/book", enableHttpMcp: true, slot: "writer" })
    await connectAntigravityAcp()
    await disconnectAntigravityAcp()
    await disconnectAntigravityAcp("reviewer")
    await authenticateAntigravityAcp("oauth")
    await authenticateAntigravityAcp("oauth", "writer")

    await createAntigravityAcpSession("C:/book")
    await createAntigravityAcpSession("C:/book", true, "full-legacy", "writer", true, extra)
    await loadAntigravityAcpSession("s1", "C:/book")
    await loadAntigravityAcpSession("s1", "C:/book", true, "full-legacy", "writer", true, extra)
    await switchAntigravityAcpSlot("architect")

    await getWriterPluginStatus()
    await getWriterPluginStatus("C:/book")
    await syncProjectWriterPlugin("C:/book")
    await syncProjectWriterPlugin("C:/book", true)
    await installGlobalWriterPlugin()
    await installGlobalWriterPlugin(false)

    await sendAntigravityAcpPrompt({ sessionId: "s1", text: "hi" })
    await sendAntigravityAcpPrompt({
      sessionId: "s1",
      text: "hi",
      contextTitle: "ch01.md",
      contextText: "body",
      slot: "writer",
    })
    await cancelAntigravityAcpTurn("s1")
    await cancelAntigravityAcpTurn("s1", "reviewer")
    await setAntigravityAcpConfigOption("s1", "model", "gemini-pro")
    await setAntigravityAcpConfigOption("s1", "model", "gemini-pro", "writer")
    await respondAntigravityAcpPermission("req-1", "allow_once")
    await respondAntigravityAcpPermission("req-2", "allow_once", true)

    let registeredCb: ((ev: { payload?: unknown }) => void) | undefined
    mockListen.mockImplementationOnce(async (_evt: string, cb: (ev: { payload?: unknown }) => void) => {
      registeredCb = cb
      return () => {}
    })
    const handler = vi.fn()
    await listenAntigravityAcpEvents(handler)
    registeredCb?.({ payload: undefined })
    registeredCb?.({ payload: { kind: "stderr", line: "ok" } })
    expect(handler).toHaveBeenCalledTimes(1)

    expect(mockInvoke).toHaveBeenCalledWith(
      "antigravity_acp_new_session",
      expect.objectContaining({
        cwd: "C:/book",
        attachLocalMcp: true,
        mcpProfile: "full-legacy",
        slot: "writer",
        allowFullLegacy: true,
        extraMcpServers: extra,
      }),
    )
    expect(mockInvoke).toHaveBeenCalledWith("antigravity_acp_respond_permission", {
      requestId: "req-2",
      optionId: "allow_once",
      confirmHighRiskOverride: true,
    })
  })

  it("covers parser helpers, guards, usage normalization, and commands parsing edge cases", () => {
    expect(isAcpRoleSlotId("writer")).toBe(true)
    expect(isAcpRoleSlotId("unknown")).toBe(false)
    expect(isAcpAuthRequiredError("-32000 Authentication required")).toBe(true)
    expect(isAcpAuthRequiredError("-32000 rate limit")).toBe(false)
    expect(isAcpAuthRequiredError("-32601 method not found")).toBe(false)
    expect(isAcpAuthRequiredError("normal error")).toBe(false)
    expect(isWriterPluginStatus(null)).toBe(false)
    expect(isWriterPluginStatus({})).toBe(false)

    expect(parseAcpUsage(null)).toBeNull()
    expect(parseAcpUsage({})).toBeNull()
    expect(parseAcpUsage({ totalTokens: 1200, inputTokens: 800, outputTokens: 400, cachedReadTokens: 200 })).toEqual(
      expect.objectContaining({ totalTokens: 1200, inputTokens: 800, outputTokens: 400 }),
    )
    expect(parseAcpUsage({ input_tokens: 500, output_tokens: 300 })).toEqual(
      expect.objectContaining({ inputTokens: 500, outputTokens: 300 }),
    )

    expect(
      parseAcpSessionUpdate({
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            null,
            { name: "" },
            { name: "/compact", description: "Compact", input: { hint: "opt" } },
            { name: "plan", description: "Plan" },
          ],
        },
      }),
    ).toEqual(expect.objectContaining({ type: "available_commands_update" }))

    expect(parseAcpConfigOptions([])).toEqual([])
    expect(
      parseAcpConfigOptions([
        null,
        {
          id: "model",
          name: "Model",
          currentValue: "m1",
          options: [{ value: "m1", name: "M1" }, { group: "G", options: [{ value: "m2", name: "M2" }] }],
        },
      ]),
    ).toHaveLength(1)

    expect(parseAcpSessionUpdate({})).toBeNull()
    expect(
      parseAcpSessionUpdate({
        update: { sessionUpdate: "plan", entries: [{ content: "step 1", status: "in_progress", priority: "high" }, null] },
      }),
    ).toEqual(expect.objectContaining({ type: "plan" }))
    expect(
      parseAcpSessionUpdate({ update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } }),
    ).toEqual(expect.objectContaining({ type: "current_mode_update" }))
    expect(
      parseAcpSessionUpdate({
        update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] },
      }),
    ).toEqual(expect.objectContaining({ type: "available_commands_update" }))
    expect(
      parseAcpSessionUpdate({ update: { sessionUpdate: "usage_update", used: 500, size: 10000 } }),
    ).toEqual(expect.objectContaining({ type: "usage_update", used: 500, size: 10000 }))
    expect(
      parseAcpSessionUpdate({
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } },
      }),
    ).toEqual(expect.objectContaining({ type: "agent_thought_chunk", text: "hmm" }))
    expect(parseAcpSessionUpdate({ update: { sessionUpdate: "unknown_kind" } })).toEqual(
      expect.objectContaining({ type: "other" }),
    )
  })

  it("covers null/malformed wire response guards and slot/plugin normalization branches", async () => {
    mockInvoke.mockResolvedValueOnce(null)
    expect(await getAntigravityAcpStatus()).toBeNull()

    mockInvoke.mockResolvedValueOnce({
      connected: true,
      activeSlot: "writer",
      slots: {
        writer: { slot: "writer", connected: true, localMcpProfile: "writer-safe", localMcpStaleReason: "project_changed" },
        invalid_slot: { slot: "bad", connected: false },
      },
      resumableSlots: {
        reviewer: { slot: "reviewer", sessionId: "s-rev", cwd: "C:/book", updatedAt: 1 },
        unknown_slot: { slot: "bad", sessionId: "x", cwd: "C:/book", updatedAt: 1 },
      },
      localMcpProfile: "full-legacy",
      localMcpStaleReason: "manual_reconnect_required",
    })
    const status = await getAntigravityAcpStatus()
    expect(status.activeSlot).toBe("writer")
    expect(status.slots?.writer?.slot).toBe("writer")
    expect(status.resumableSlots?.reviewer?.sessionId).toBe("s-rev")

    mockInvoke.mockResolvedValueOnce(null)
    expect(await createAntigravityAcpSession("C:/book")).toBeNull()

    mockInvoke.mockResolvedValueOnce(null)
    expect(await getWriterPluginStatus("C:/book")).toBeNull()

    mockInvoke.mockResolvedValueOnce({
      installed: true,
      projectState: "weird_state",
    })
    expect((await getWriterPluginStatus("C:/book")).projectState).toBe("not_synced")

    mockInvoke.mockResolvedValueOnce(null)
    expect(await syncProjectWriterPlugin("C:/book")).toBeNull()

    mockInvoke.mockResolvedValueOnce(null)
    expect(await sendAntigravityAcpPrompt({ sessionId: "s1", text: "hi" })).toBeNull()

    mockInvoke.mockResolvedValueOnce({ stopReason: "end_turn", usage: ["not-record"] })
    expect((await sendAntigravityAcpPrompt({ sessionId: "s1", text: "hi" })).usage).toBeNull()

    mockInvoke.mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 10 } })
    expect((await sendAntigravityAcpPrompt({ sessionId: "s1", text: "hi" })).usage).toEqual({ inputTokens: 10 })
  })
})
