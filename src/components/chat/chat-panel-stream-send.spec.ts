// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// NB-02: runStandardChatStream failover routing & sanitizeStreamErrorMessage guard.

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage } from "@/lib/llm-client"
import { logger } from "@/lib/utils"
import { refreshProjectState } from "@/lib/project-refresh"
import { createStreamSessionGuard } from "./stream-session"

const mocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
  streamChatWithFailover: vi.fn(),
  assembleChatContext: vi.fn(),
  getActiveMessages: vi.fn(),
  buildPromptCacheKey: vi.fn(),
  resolveUserVisibleReasoning: vi.fn(),
  isTauri: vi.fn(() => false),
}))

vi.mock("@/lib/llm-client", () => ({
  streamChat: mocks.streamChat,
  streamChatWithFailover: mocks.streamChatWithFailover,
}))

vi.mock("./chat-panel-context-assembly", () => ({
  assembleChatContext: mocks.assembleChatContext,
}))

vi.mock("@/stores/chat-store", () => ({
  useChatStore: Object.assign(vi.fn(), {
    getState: () => ({
      getActiveMessages: mocks.getActiveMessages,
      conversations: [],
    }),
  }),
  chatMessagesToLLM: (msgs: Array<{ role: "user" | "assistant" | "system"; content: string }>) =>
    msgs.map((m) => ({ role: m.role, content: m.content })),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: Object.assign(vi.fn(), {
    getState: () => ({ project: null }),
  }),
}))



vi.mock("@/lib/prompt-cache-key", () => ({
  buildPromptCacheKey: mocks.buildPromptCacheKey,
}))

vi.mock("@/lib/user-visible-reasoning", () => ({
  resolveUserVisibleReasoning: mocks.resolveUserVisibleReasoning,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: mocks.isTauri,
}))

vi.mock("@/lib/claude-cli-transport", () => ({
  activeRustStreamIds: new Map<string, string>(),
}))

vi.mock("@/lib/ingest", () => ({
  executeIngestWrites: vi.fn(),
}))

vi.mock("@/lib/project-refresh", () => ({
  refreshProjectState: vi.fn(),
}))

import { runStandardChatStream, runWriteIngestToWiki, sanitizeStreamErrorMessage } from "./chat-panel-stream-send"

function makeConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "openai",
    apiKey: "sk-test",
    model: "gpt-4o",
    ollamaUrl: "http://127.0.0.1:11434",
    customEndpoint: "",
    maxContextSize: 128000,
    ...overrides,
  }
}

function makeParams(effectiveChatLlmConfig: LlmConfig) {
  const controller = new AbortController()
  const guard = createStreamSessionGuard()
  const convId = "conv-1"
  const sessionId = guard.start(convId)
  const runtimeRefs = {
    abortControllersRef: { current: { [convId]: controller } as Record<string, AbortController> },
    streamSessionGuardRef: { current: guard },
    activeStreamSessionsRef: { current: { [convId]: sessionId } as Record<string, number> },
    novelManagedStopRef: { current: {} as Record<string, boolean> },
  }
  return {
    text: "你好",
    capturedConvId: convId,
    sessionId,
    controller,
    runtimeRefs,
    project: null,
    novelMode: false,
    effectiveTaskRoute: null,
    goldenThreeChapter: undefined,
    dismantlingDirective: "",
    llmConfig: effectiveChatLlmConfig,
    effectiveChatLlmConfig,
    maxHistoryMessages: 20,
    sessionSummaries: {},
    requestSoulDialog: vi.fn(async () => false),
    setReplayContextPack: vi.fn(),
    appendStreamToken: vi.fn(),
    finalizeStream: vi.fn(),
    injectReminders: vi.fn((opts: { llmMessages: ChatMessage[] }) => opts.llmMessages),
    isStillActive: () => true,
    cleanupCancelled: vi.fn(),
  }
}

describe("chat-panel-stream-send (NB-02)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.assembleChatContext.mockResolvedValue({
      systemMessages: [{ role: "system", content: "system prompt" }],
      queryRefs: [],
      langReminder: undefined,
    })
    mocks.getActiveMessages.mockReturnValue([{ role: "user", content: "hi" }])
    mocks.buildPromptCacheKey.mockReturnValue(undefined)
    mocks.resolveUserVisibleReasoning.mockReturnValue(undefined)
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, cbs) => {
      cbs.onToken("hello")
      cbs.onDone()
    })
    mocks.streamChatWithFailover.mockImplementation(async (_cfg, _msgs, cbs) => {
      cbs.onToken("failover-ok")
      cbs.onDone()
    })
  })

  it("routes standard stream through streamChatWithFailover with failoverEnabled: true when claudeCliFailoverEnabled is true", async () => {
    const cfg = makeConfig({ claudeCliFailoverEnabled: true })
    const params = makeParams(cfg)

    await runStandardChatStream(params)

    expect(mocks.streamChatWithFailover).toHaveBeenCalledTimes(1)
    expect(mocks.streamChatWithFailover).toHaveBeenCalledWith(
      cfg,
      expect.any(Array),
      expect.any(Object),
      params.controller.signal,
      expect.any(Object),
      { failoverEnabled: true },
    )
    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(params.finalizeStream).toHaveBeenCalled()
  })

  it("uses direct streamChat when claudeCliFailoverEnabled is false or undefined", async () => {
    await runStandardChatStream(makeParams(makeConfig({ claudeCliFailoverEnabled: false })))
    await runStandardChatStream(makeParams(makeConfig()))

    expect(mocks.streamChat).toHaveBeenCalledTimes(2)
    expect(mocks.streamChatWithFailover).not.toHaveBeenCalled()
  })

  it("forwards onStatus only while active without leaking status into assistant stream tokens", async () => {
    const onStatus = vi.fn()
    let active = true
    mocks.streamChatWithFailover.mockImplementation(async (_cfg, _msgs, cbs) => {
      cbs.onStatus?.("主接口不可达，已切换备用线路")
      active = false
      cbs.onStatus?.("过期的状态事件")
      cbs.onToken("正文片段")
      cbs.onDone()
    })

    const cfg = makeConfig({ claudeCliFailoverEnabled: true })
    const params = makeParams(cfg)
    params.isStillActive = () => active
    ;(params as { onStatus?: (s: string) => void }).onStatus = onStatus

    await runStandardChatStream(params)

    expect(onStatus).toHaveBeenCalledTimes(1)
    expect(onStatus).toHaveBeenCalledWith("主接口不可达，已切换备用线路")
    expect(params.appendStreamToken).not.toHaveBeenCalledWith("主接口不可达，已切换备用线路", "conv-1")
  })

  it("sanitizeStreamErrorMessage scrubs sensitive URLs and auth headers", () => {
    const msg = sanitizeStreamErrorMessage(
      new Error("Authorization: Bearer secret-123 at https://example.com/v1/chat?token=abc"),
    )
    expect(msg).toContain("[redacted]")
    expect(msg).toContain("[url]")
    expect(msg).not.toContain("https://example.com")
    expect(msg).not.toContain("Authorization")
  })

  it("#195.6: sanitizeStreamErrorMessage preserves plain English error prose while redacting explicit secrets", () => {
    expect(sanitizeStreamErrorMessage(new Error("Invalid API key provided"))).toBe("Invalid API key provided")
    expect(sanitizeStreamErrorMessage(new Error("Invalid api_key provided"))).toBe("Invalid api_key provided")
    expect(sanitizeStreamErrorMessage(new Error("Authorization failed for workspace"))).toBe(
      "Authorization failed for workspace",
    )
    expect(sanitizeStreamErrorMessage(new Error("max_tokens: 4096 exceeded"))).toBe("max_tokens: 4096 exceeded")

    const withSk = sanitizeStreamErrorMessage(
      new Error("Incorrect API key provided: sk-proj-abc1234567890xyz"),
    )
    expect(withSk).toContain("Incorrect API key provided:")
    expect(withSk).toContain("[redacted]")
    expect(withSk).not.toContain("sk-proj-abc1234567890xyz")

    const withKv = sanitizeStreamErrorMessage(
      new Error('Upstream rejected api_key="my-secret-val" token=tok_987 secret: topsecret Bearer eyJ12345'),
    )
    expect(withKv).not.toContain("my-secret-val")
    expect(withKv).not.toContain("tok_987")
    expect(withKv).not.toContain("topsecret")
    expect(withKv).not.toContain("eyJ12345")
    expect(withKv).toContain("[redacted]")
  })

  it("runWriteIngestToWiki logs a warning and resolves when refreshProjectState fails", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    vi.mocked(refreshProjectState).mockRejectedValueOnce(new Error("refresh boom"))

    await expect(runWriteIngestToWiki({ pp: "/P", llmConfig: makeConfig() })).resolves.toBeUndefined()

    expect(warnSpy).toHaveBeenCalledWith(
      "ChatPanelStreamSend",
      "refreshProjectState failed after ingest write",
      expect.objectContaining({
        projectPath: "/P",
        error: expect.stringContaining("refresh boom"),
      }),
    )
    warnSpy.mockRestore()
  })

  it("DISC-003: does not invoke cleanupCancelled or finalizeStream when session was cleared by tab deletion or project reset", async () => {
    const params = makeParams(makeConfig())
    let resolveStream!: () => void
    let capturedHandlers: {
      onToken: (t: string) => void
      onDone: () => void
      onError: (e: Error) => void
    } | null = null

    mocks.streamChat.mockImplementation(async (_cfg, _msgs, handlers) => {
      capturedHandlers = handlers
      await new Promise<void>((resolve) => {
        resolveStream = resolve
      })
    })

    const runPromise = runStandardChatStream(params)
    await vi.waitFor(() => expect(capturedHandlers).not.toBeNull())

    // 模拟删除流式标签 / 切换项目：停止 guard、清除 activeSession 与 abortControllers，再 abort controller
    params.runtimeRefs.streamSessionGuardRef.current.stop(params.capturedConvId, params.sessionId, () => {})
    delete params.runtimeRefs.activeStreamSessionsRef.current[params.capturedConvId]
    delete params.runtimeRefs.abortControllersRef.current[params.capturedConvId]
    params.controller.abort()

    // 即使传输层在 abort 后补发 onDone/onError 并 resolve，也不得调用 cleanupCancelled 或 finalizeStream
    capturedHandlers!.onDone()
    capturedHandlers!.onError(new Error("late error"))
    resolveStream()
    await runPromise

    expect(params.cleanupCancelled).not.toHaveBeenCalled()
    expect(params.finalizeStream).not.toHaveBeenCalled()
  })

  it("DISC-003-N1: rejects late onDone/onError when controller is aborted or replaced even if sessionId matches", async () => {
    const params = makeParams(makeConfig())
    let resolveStream!: () => void
    let capturedHandlers: {
      onToken: (t: string) => void
      onDone: () => void
      onError: (e: Error) => void
    } | null = null

    mocks.streamChat.mockImplementation(async (_cfg, _msgs, handlers) => {
      capturedHandlers = handlers
      await new Promise<void>((resolve) => {
        resolveStream = resolve
      })
    })

    const runPromise = runStandardChatStream(params)
    await vi.waitFor(() => expect(capturedHandlers).not.toBeNull())

    // 模拟新流以新 controller 接管同 convId（即便 sessionId 碰撞，旧 controller 回调也必须被拒）
    const newerController = new AbortController()
    params.runtimeRefs.abortControllersRef.current[params.capturedConvId] = newerController
    params.controller.abort()

    capturedHandlers!.onDone()
    capturedHandlers!.onError(new Error("stale stream error"))
    resolveStream()
    await runPromise

    expect(params.finalizeStream).not.toHaveBeenCalled()
    expect(params.cleanupCancelled).not.toHaveBeenCalled()
    expect(params.runtimeRefs.abortControllersRef.current[params.capturedConvId]).toBe(newerController)
  })

  it("DISC-010-R1: attaches untrustedRuntimeSkills only to the final user message and never to system messages", async () => {
    const cfg = makeConfig()
    const params = makeParams(cfg)
    params.project = { id: "proj-1", name: "demo", path: "D:/project" } as never
    mocks.assembleChatContext.mockResolvedValueOnce({
      cancelled: false,
      systemMessages: [{ role: "system", content: "trusted-system-only" }],
      queryRefs: [],
      langReminder: undefined,
      untrustedRuntimeSkills: "<untrusted_project_skill>\n### 项目风格\n短句描写\n</untrusted_project_skill>",
    })

    await runStandardChatStream(params)

    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    const sentMessages = mocks.streamChat.mock.calls[0]?.[1] as ChatMessage[]
    const systemText = sentMessages
      .filter((m) => m.role === "system")
      .map((m) => String(m.content))
      .join("\n")
    const lastUser = sentMessages[sentMessages.length - 1]
    expect(systemText).not.toContain("<untrusted_project_skill>")
    expect(systemText).not.toContain("短句描写")
    expect(lastUser?.role).toBe("user")
    expect(String(lastUser?.content)).toContain("<untrusted_project_skill>")
    expect(String(lastUser?.content)).toContain("短句描写")
    expect(String(lastUser?.content)).toContain("hi")
  })

  it("#140.3: stream onError preserves already-accumulated streamed content before appending error notice", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, cbs) => {
      cbs.onToken("第一段已生成正文。")
      cbs.onError(new Error("connection reset"))
    })
    const params = makeParams(makeConfig())
    await runStandardChatStream(params)
    expect(params.finalizeStream).toHaveBeenCalledWith(
      expect.stringContaining("第一段已生成正文。"),
      undefined,
      "conv-1",
    )
    expect(params.finalizeStream).toHaveBeenCalledWith(
      expect.stringContaining("connection reset"),
      undefined,
      "conv-1",
    )
    errSpy.mockRestore()
  })
})
