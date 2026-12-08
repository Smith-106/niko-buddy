// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import type { AcpEventPayload, AntigravitySubagentResult } from "./antigravity-acp-client"

const invokeMock = vi.hoisted(() => vi.fn())
const listenMock = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}))

const {
  connectAntigravityAcp,
  listenAntigravityAcpEvents,
  parseAcpConfigOptions,
  parseAcpSessionUpdate,
  runAntigravitySubagent,
} = await import("./antigravity-acp-client")

function makeSubagentResult(overrides: Partial<AntigravitySubagentResult> = {}): AntigravitySubagentResult {
  return {
    ok: true,
    role: "reviewer",
    sandbox: true,
    workspacePath: "/proj",
    binaryPath: "/bin/agy",
    status: "completed",
    conversationId: "c-1",
    response: "done",
    error: null,
    stderrSummary: null,
    durationSeconds: 0.5,
    numTurns: 1,
    usage: null,
    exitCode: 0,
    ...overrides,
  }
}

afterEach(() => {
  invokeMock.mockReset()
  listenMock.mockReset()
  vi.unstubAllGlobals()
})

describe("antigravity-acp-client coverage", () => {
  it("parseAcpConfigOptions handles non-object entries, invalid ids, fallback names, non-array choices, and descriptions", () => {
    const parsed = parseAcpConfigOptions([
      null,
      "bad",
      { id: 123, options: [{ value: "x" }] },
      { id: "   ", options: [{ value: "x" }] },
      { id: "bad-opts", options: "not-an-array" },
      {
        id: "model",
        name: "   ",
        options: [
          null,
          "bad-choice",
          { foo: "no-value-no-id" },
          { id: "id-only", name: "  ", description: "id choice desc" },
          { value: "v1", name: "Model V1", description: "primary" },
          { options: [{ value: "nested-1" }] },
        ],
      },
    ])

    expect(parsed).toEqual([
      {
        id: "model",
        name: "model",
        category: undefined,
        currentValue: "",
        options: [
          { value: "id-only", name: "id-only", description: "id choice desc" },
          { value: "v1", name: "Model V1", description: "primary" },
          { value: "nested-1", name: "nested-1", description: undefined },
        ],
      },
    ])
  })

  it("parseAcpSessionUpdate handles string/nested/array/empty content, type fallback, and tool_call fallbacks", () => {
    expect(parseAcpSessionUpdate({ update: {} })).toBeNull()
    expect(parseAcpSessionUpdate({ update: { type: "agent_message_chunk", content: "plain" } })).toEqual({
      type: "agent_message_chunk",
      text: "plain",
    })
    expect(parseAcpSessionUpdate({ update: { sessionUpdate: "agent_message_chunk", text: "from-text" } })).toEqual({
      type: "agent_message_chunk",
      text: "from-text",
    })
    expect(parseAcpSessionUpdate({ update: { sessionUpdate: "agent_message_chunk", content: { content: "nested" } } })).toEqual({
      type: "agent_message_chunk",
      text: "nested",
    })
    expect(parseAcpSessionUpdate({ update: { sessionUpdate: "agent_message_chunk", content: { other: 1 } } })).toBeNull()
    expect(parseAcpSessionUpdate({ update: { sessionUpdate: "agent_message_chunk", content: 123 } })).toBeNull()
    expect(
      parseAcpSessionUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: [null, { noText: true }, { text: "piece" }],
        },
      }),
    ).toEqual({
      type: "agent_message_chunk",
      text: "piece",
    })

    expect(parseAcpSessionUpdate({ update: { sessionUpdate: "agent_thought_chunk", text: "thinking" } })).toEqual({
      type: "agent_thought_chunk",
      text: "thinking",
    })
    expect(parseAcpSessionUpdate({ update: { sessionUpdate: "agent_thought_chunk", content: "" } })).toBeNull()

    expect(
      parseAcpSessionUpdate({
        update: { sessionUpdate: "tool_call", id: "tc-2", name: "read_file" },
      }),
    ).toEqual({
      type: "tool_call",
      toolCallId: "tc-2",
      title: "read_file",
      status: "in_progress",
    })
    expect(
      parseAcpSessionUpdate({
        update: { sessionUpdate: "tool_call_update", name: "   " },
      }),
    ).toEqual({
      type: "tool_call",
      toolCallId: "tool",
      title: null,
      status: "in_progress",
    })
  })

  it("connectAntigravityAcp defaults options and listenAntigravityAcpEvents ignores empty payload", async () => {
    invokeMock.mockResolvedValueOnce({ connected: true })
    await connectAntigravityAcp()
    expect(invokeMock).toHaveBeenCalledWith("antigravity_acp_connect", {
      cwd: null,
      enableHttpMcp: false,
    })

    let capturedCb: ((event: { payload: AcpEventPayload | undefined }) => void) | undefined
    listenMock.mockImplementationOnce(async (_topic: string, cb: (event: { payload: AcpEventPayload | undefined }) => void) => {
      capturedCb = cb
      return () => {}
    })
    const handler = vi.fn()
    await listenAntigravityAcpEvents(handler)
    capturedCb?.({ payload: undefined })
    expect(handler).not.toHaveBeenCalled()
  })

  it("runAntigravitySubagent covers crypto fallback runId, cancel rejection, late invoke rejection, and post-race aborted check", async () => {
    vi.stubGlobal("crypto", undefined)
    const ac1 = new AbortController()
    let rejectRun: ((err: unknown) => void) | undefined
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "antigravity_subagent_run") {
        return new Promise<AntigravitySubagentResult>((_resolve, reject) => {
          rejectRun = reject
        })
      }
      if (cmd === "antigravity_subagent_cancel") {
        return Promise.reject(new Error("cancel failed"))
      }
      return Promise.resolve(null)
    })

    const runPromise = runAntigravitySubagent({ task: "audit" }, { signal: ac1.signal })
    expect(invokeMock).toHaveBeenCalledWith(
      "antigravity_subagent_run",
      expect.objectContaining({
        runId: expect.stringMatching(/^subagent-\d+-[a-z0-9]+$/),
      }),
    )
    ac1.abort()
    await expect(runPromise).rejects.toThrow("操作已取消")
    rejectRun?.(new Error("late invoke rejection"))
    await Promise.resolve()
    await Promise.resolve()

    const ac2 = new AbortController()
    invokeMock.mockReset()
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "antigravity_subagent_run") {
        const settled = Promise.resolve(makeSubagentResult())
        ac2.abort()
        return settled
      }
      return Promise.resolve(true)
    })
    await expect(
      runAntigravitySubagent({ task: "audit", runId: "fixed-id" }, { signal: ac2.signal }),
    ).rejects.toThrow("操作已取消")

    const ac3 = new AbortController()
    invokeMock.mockReset()
    invokeMock.mockResolvedValueOnce(makeSubagentResult({ response: "clean-ok" }))
    const okRes = await runAntigravitySubagent({ task: "audit", runId: "ok-id" }, { signal: ac3.signal })
    expect(okRes.response).toBe("clean-ok")
  })
})
