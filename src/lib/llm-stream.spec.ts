import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { StreamCallbacks } from "./llm-client"
import { logger } from "./utils"

const mocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
  streamChatWithFailover: vi.fn() as ReturnType<typeof vi.fn> | undefined,
}))

vi.mock("./llm-client", () => ({
  streamChat: (...args: unknown[]) => mocks.streamChat(...args),
  get streamChatWithFailover() {
    return mocks.streamChatWithFailover
  },
}))

import { createManagedStreamChat, streamChatManaged } from "./llm-stream"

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

function makeCallbacks(overrides: Partial<StreamCallbacks> = {}): StreamCallbacks {
  return {
    onToken: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    ...overrides,
  }
}

describe("llm-stream (streamChatManaged facade)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.streamChatWithFailover = vi.fn(async () => {})
    mocks.streamChat.mockResolvedValue(undefined)
  })

  it("defaults to direct streamChat when claudeCliFailoverEnabled is false or undefined (B-7)", async () => {
    await streamChatManaged(makeConfig(), [{ role: "user", content: "hi" }], makeCallbacks())
    await streamChatManaged(
      makeConfig({ claudeCliFailoverEnabled: false }),
      [{ role: "user", content: "hi" }],
      makeCallbacks(),
    )

    expect(mocks.streamChat).toHaveBeenCalledTimes(2)
    expect(mocks.streamChatWithFailover).not.toHaveBeenCalled()
  })

  it("routes to streamChatWithFailover when claudeCliFailoverEnabled is true", async () => {
    const cfg = makeConfig({ claudeCliFailoverEnabled: true })
    const cbs = makeCallbacks()
    const controller = new AbortController()

    await streamChatManaged(cfg, [{ role: "user", content: "hi" }], cbs, controller.signal, { temperature: 0.2 }, {
      source: "OutlineGen",
    })

    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(mocks.streamChatWithFailover).toHaveBeenCalledTimes(1)
    expect(mocks.streamChatWithFailover).toHaveBeenCalledWith(
      cfg,
      [{ role: "user", content: "hi" }],
      expect.objectContaining({ onStatus: expect.any(Function) }),
      controller.signal,
      { temperature: 0.2 },
    )
  })

  it("respects explicit options.failoverEnabled true and false overrides", async () => {
    const cfgDisabled = makeConfig({ claudeCliFailoverEnabled: false })
    await streamChatManaged(cfgDisabled, [{ role: "user", content: "hi" }], makeCallbacks(), undefined, undefined, {
      failoverEnabled: true,
    })
    expect(mocks.streamChatWithFailover).toHaveBeenCalledWith(
      cfgDisabled,
      [{ role: "user", content: "hi" }],
      expect.any(Object),
      undefined,
      undefined,
      { failoverEnabled: true },
    )

    const cfgEnabled = makeConfig({ claudeCliFailoverEnabled: true })
    await streamChatManaged(cfgEnabled, [{ role: "user", content: "hi" }], makeCallbacks(), undefined, undefined, {
      failoverEnabled: false,
    })
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
  })

  it("falls back safely to streamChat when partial test mock lacks streamChatWithFailover", async () => {
    mocks.streamChatWithFailover = undefined
    const cfg = makeConfig({ claudeCliFailoverEnabled: true })

    await streamChatManaged(cfg, [{ role: "user", content: "hi" }], makeCallbacks())

    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
  })

  it("injects default onStatus logger when omitted and suppresses internal claude-cli control events", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, cbs: StreamCallbacks) => {
      cbs.onStatus?.("claude-cli:stream-start:req-1")
      cbs.onStatus?.("模型仅输出思考内容未生成正文，已自动关闭思考重试一次")
      cbs.onDone()
    })

    await streamChatManaged(makeConfig(), [{ role: "user", content: "hi" }], makeCallbacks())

    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy).toHaveBeenCalledWith("LlmStream", "模型仅输出思考内容未生成正文，已自动关闭思考重试一次")
    infoSpy.mockRestore()
  })

  it("preserves caller-provided onStatus callback without overriding it", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    const callerStatus = vi.fn()
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, cbs: StreamCallbacks) => {
      cbs.onStatus?.("自定义状态")
    })

    await streamChatManaged(makeConfig(), [{ role: "user", content: "hi" }], makeCallbacks({ onStatus: callerStatus }), undefined, undefined, {
      source: "CustomSource",
    })

    expect(callerStatus).toHaveBeenCalledWith("自定义状态")
    expect(infoSpy).not.toHaveBeenCalled()
    infoSpy.mockRestore()
  })

  it("createManagedStreamChat injects source tag for DI callers", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, cbs: StreamCallbacks) => {
      cbs.onStatus?.("自动切换备用接口")
    })
    const fn = createManagedStreamChat("DeepOutlineGeneration")
    await fn(makeConfig(), [{ role: "user", content: "outline" }], makeCallbacks())

    expect(infoSpy).toHaveBeenCalledWith("DeepOutlineGeneration", "自动切换备用接口")
    infoSpy.mockRestore()
  })

  it("preserves exact 3-arg call arity when signal and overrides are omitted and tolerates null config", async () => {
    await streamChatManaged(null as unknown as LlmConfig, [{ role: "user", content: "hi" }], makeCallbacks())

    expect(mocks.streamChat).toHaveBeenCalledWith(null, [{ role: "user", content: "hi" }], expect.any(Object))
    expect(mocks.streamChat.mock.calls[0]).toHaveLength(3)
  })
})
