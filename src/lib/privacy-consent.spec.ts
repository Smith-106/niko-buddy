// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const storageMem: Record<string, string> = {}
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => storageMem[key] ?? null,
    setItem: (key: string, val: string) => {
      storageMem[key] = String(val)
    },
    removeItem: (key: string) => {
      delete storageMem[key]
    },
    clear: () => {
      for (const k of Object.keys(storageMem)) delete storageMem[k]
    },
  },
  writable: true,
  configurable: true,
})

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  getRustAirGapMode: vi.fn(async (): Promise<boolean> => {
    throw new Error("readback unavailable")
  }),
  setRustAirGapMode: vi.fn(async (enabled: boolean) => enabled),
  loggerWarn: vi.fn(),
  safeFetch: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: mocks.isTauri,
}))

vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    safeFetch: mocks.safeFetch,
    getRustAirGapMode: mocks.getRustAirGapMode,
    setRustAirGapMode: mocks.setRustAirGapMode,
  }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: mocks.loggerWarn,
    },
  }
})

import {
  CloudAiConsentDeclinedError,
  ensureCloudAiConsentForProvider,
  ensureCloudAiConsentForUrl,
  getCloudAiConsentRecord,
  grantCloudAiConsent,
  hasCloudAiConsent,
  isCloudAiEndpointUrl,
  isLocalAirGapEnabled,
  markCloudAiConsentHostFailed,
  markCloudAiConsentHostMounted,
  registerCloudAiConsentPromptHandler,
  revokeCloudAiConsent,
  subscribeCloudAiConsent,
  syncAirGapModeToRust,
} from "./privacy-consent"
import {
  __clearMetricsBufferForTest,
  __peekMetricsBufferForTest,
  streamChat,
} from "./llm-client"
import type { LlmConfig } from "@/stores/wiki-store"

const STORAGE_KEY = "niko.privacy.cloudAiConsent.v1"

describe("isCloudAiEndpointUrl", () => {
  it("returns false for loopback, mDNS .local, RFC1918 private networks, and invalid/non-HTTP URLs", () => {
    const localUrls = [
      "",
      "   ",
      "not-a-url",
      "file:///etc/passwd",
      "ftp://api.openai.com/file",
      "http://localhost:11434/v1/chat/completions",
      "http://ollama.localhost:11434/api/chat",
      "http://127.0.0.1:1234/v1/chat/completions",
      "http://127.42.0.9:8080/v1",
      "http://[::1]:11434/v1",
      "http://[0:0:0:0:0:0:0:1]:11434/v1",
      "http://0.0.0.0:8000/v1",
      "http://mac-studio.local:11434/v1",
      "http://box.localdomain:8080/v1",
      "http://10.0.0.5:8000/v1",
      "http://172.16.0.1:8000/v1",
      "http://172.31.255.254:8000/v1",
      "http://192.168.1.50:11434/v1",
      "http://[::ffff:127.0.0.1]:11434/v1",
      "http://[::ffff:192.168.1.10]:11434/v1",
      "http://[::ffff:7f00:1]:11434/v1",
      "http://[::ffff:c0a8:10a]:11434/v1",
    ]
    for (const url of localUrls) {
      expect(isCloudAiEndpointUrl(url), `expected local/false for ${url}`).toBe(false)
    }
  })

  it("returns true for public HTTP/HTTPS endpoints", () => {
    const cloudUrls = [
      "https://api.openai.com/v1/chat/completions",
      "https://api.anthropic.com/v1/messages",
      "https://api.deepseek.com/v1/chat/completions",
      "http://8.8.8.8/v1/embeddings",
      "https://172.15.0.1/v1",
      "https://172.32.0.1/v1",
      "https://[2606:4700::1]/v1",
    ]
    for (const url of cloudUrls) {
      expect(isCloudAiEndpointUrl(url), `expected cloud/true for ${url}`).toBe(true)
    }
  })
})

describe("cloud AI consent persistence & subscriptions", () => {
  beforeEach(() => {
    for (const k of Object.keys(storageMem)) delete storageMem[k]
    revokeCloudAiConsent()
    mocks.loggerWarn.mockClear()
  })

  it("persists consent record, notifies subscribers, and revokes cleanly", () => {
    expect(getCloudAiConsentRecord()).toBeNull()
    expect(hasCloudAiConsent()).toBe(false)

    const events: Array<ReturnType<typeof getCloudAiConsentRecord>> = []
    const unsub = subscribeCloudAiConsent((rec) => events.push(rec))
    const unsubThrowing = subscribeCloudAiConsent(() => {
      throw new Error("subscriber-boom")
    })

    const granted = grantCloudAiConsent("api.openai.com")
    expect(granted.granted).toBe(true)
    expect(granted.version).toBe("2026-04-v1")
    expect(granted.lastEndpointHost).toBe("api.openai.com")
    expect(Date.parse(granted.grantedAt)).not.toBeNaN()
    expect(hasCloudAiConsent()).toBe(true)
    expect(getCloudAiConsentRecord()).toEqual(granted)
    expect(events).toHaveLength(1)
    expect(events[0]?.lastEndpointHost).toBe("api.openai.com")
    expect(mocks.loggerWarn).toHaveBeenCalled()

    revokeCloudAiConsent()
    expect(hasCloudAiConsent()).toBe(false)
    expect(getCloudAiConsentRecord()).toBeNull()
    expect(events).toHaveLength(2)
    expect(events[1]).toBeNull()

    unsub()
    unsubThrowing()
    grantCloudAiConsent("api.anthropic.com")
    expect(events).toHaveLength(2)
  })

  it("ignores corrupted JSON or outdated consent version records", () => {
    storageMem[STORAGE_KEY] = "{not-valid-json"
    expect(getCloudAiConsentRecord()).toBeNull()
    expect(hasCloudAiConsent()).toBe(false)

    storageMem[STORAGE_KEY] = JSON.stringify({
      version: "2020-01-old",
      granted: true,
      grantedAt: new Date().toISOString(),
    })
    expect(getCloudAiConsentRecord()).toBeNull()
    expect(hasCloudAiConsent()).toBe(false)
  })
})

describe("ensureCloudAiConsentForUrl", () => {
  let unregister: (() => void) | null = null

  beforeEach(() => {
    for (const k of Object.keys(storageMem)) delete storageMem[k]
    revokeCloudAiConsent()
    mocks.loggerWarn.mockClear()
  })

  afterEach(() => {
    unregister?.()
    unregister = null
    markCloudAiConsentHostMounted(false)
    vi.useRealTimers()
  })

  it("passes safely in headless environments when no prompt handler is registered", async () => {
    await expect(
      ensureCloudAiConsentForUrl("https://api.openai.com/v1/chat/completions"),
    ).resolves.toBeUndefined()
    expect(hasCloudAiConsent()).toBe(false)
  })

  it("bypasses prompt handler for local/private URLs or when already granted", async () => {
    const handler = vi.fn(async () => false)
    unregister = registerCloudAiConsentPromptHandler(handler)

    await ensureCloudAiConsentForUrl("http://127.0.0.1:11434/v1/chat/completions")
    await ensureCloudAiConsentForUrl("http://192.168.1.20:11434/v1/chat/completions")
    expect(handler).not.toHaveBeenCalled()

    grantCloudAiConsent("api.openai.com")
    await ensureCloudAiConsentForUrl("https://api.openai.com/v1/chat/completions")
    expect(handler).not.toHaveBeenCalled()
  })

  it("coalesces concurrent prompts, strips query string, persists on accept, and throws CloudAiConsentDeclinedError on decline", async () => {
    let resolvePrompt!: (accepted: boolean) => void
    const handler = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePrompt = resolve
        }),
    )
    unregister = registerCloudAiConsentPromptHandler(handler)

    const p1 = ensureCloudAiConsentForUrl("https://api.openai.com/v1/chat/completions?token=secret")
    const p2 = ensureCloudAiConsentForUrl("https://api.openai.com/v1/chat/completions?token=secret2")

    await Promise.resolve()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith({
      endpointHost: "api.openai.com",
      endpointUrl: "https://api.openai.com/v1/chat/completions",
    })

    resolvePrompt(false)
    await expect(p1).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)
    await expect(p2).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)
    expect(hasCloudAiConsent()).toBe(false)

    // Subsequent prompt accepted
    const acceptHandler = vi.fn(async () => true)
    const staleUnregister = unregister
    unregister = registerCloudAiConsentPromptHandler(acceptHandler)
    // Calling stale cleanup must not clear the newly registered handler
    staleUnregister()

    await expect(
      ensureCloudAiConsentForUrl("https://api.anthropic.com/v1/messages"),
    ).resolves.toBeUndefined()
    expect(acceptHandler).toHaveBeenCalledTimes(1)
    expect(hasCloudAiConsent()).toBe(true)
    expect(getCloudAiConsentRecord()?.lastEndpointHost).toBe("api.anthropic.com")
  })

  it("fails closed with CloudAiConsentDeclinedError when prompt handler throws", async () => {
    unregister = registerCloudAiConsentPromptHandler(async () => {
      throw new Error("dialog-crashed")
    })

    await expect(
      ensureCloudAiConsentForUrl("https://api.deepseek.com/v1/chat/completions"),
    ).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)
    expect(hasCloudAiConsent()).toBe(false)
    expect(mocks.loggerWarn).toHaveBeenCalled()
  })

  it("AI-P0-1: awaits delayed prompt handler registration when UI host is mounted and prompts user", async () => {
    markCloudAiConsentHostMounted(true)

    const consentPromise = ensureCloudAiConsentForUrl("https://api.openai.com/v1/chat/completions")
    // 注册前必须保持挂起（严禁 fail-open 放行）
    let settled = false
    void consentPromise.then(
      () => { settled = true },
      () => { settled = true },
    )
    await Promise.resolve()
    expect(settled).toBe(false)

    // 模拟懒加载 CloudAiConsentDialog chunk 加载完成并注册处理器
    const delayedHandler = vi.fn(async () => true)
    unregister = registerCloudAiConsentPromptHandler(delayedHandler)

    await expect(consentPromise).resolves.toBeUndefined()
    expect(delayedHandler).toHaveBeenCalledTimes(1)
    expect(delayedHandler).toHaveBeenCalledWith({
      endpointHost: "api.openai.com",
      endpointUrl: "https://api.openai.com/v1/chat/completions",
    })
    expect(hasCloudAiConsent()).toBe(true)
  })

  it("AI-P0-1: fails closed with CloudAiConsentDeclinedError when UI host is mounted but handler registration times out", async () => {
    vi.useFakeTimers()
    markCloudAiConsentHostMounted(true)

    const consentPromise = ensureCloudAiConsentForUrl("https://api.openai.com/v1/chat/completions")
    const caught = consentPromise.catch((err: unknown) => err)

    await vi.advanceTimersByTimeAsync(5000)

    const err = await caught
    expect(err).toBeInstanceOf(CloudAiConsentDeclinedError)
    expect((err as CloudAiConsentDeclinedError).endpointHost).toBe("api.openai.com")
    expect(hasCloudAiConsent()).toBe(false)
    expect(mocks.loggerWarn).toHaveBeenCalled()
  })

  it("AI-P0-1: fails closed immediately when markCloudAiConsentHostFailed is called after chunk load error", async () => {
    markCloudAiConsentHostMounted(true)

    const pendingConsent = ensureCloudAiConsentForUrl("https://api.anthropic.com/v1/messages")
    markCloudAiConsentHostFailed()

    await expect(pendingConsent).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)
    // 后续调用也不再等待超时，直接 fail-closed
    await expect(
      ensureCloudAiConsentForUrl("https://api.openai.com/v1/embeddings"),
    ).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)
    expect(hasCloudAiConsent()).toBe(false)
  })
})

describe("syncAirGapModeToRust", () => {
  beforeEach(async () => {
    mocks.isTauri.mockReset()
    mocks.getRustAirGapMode.mockReset()
    mocks.getRustAirGapMode.mockRejectedValue(new Error("readback unavailable"))
    mocks.setRustAirGapMode.mockReset()
    mocks.loggerWarn.mockClear()
    mocks.isTauri.mockReturnValue(false)
    await syncAirGapModeToRust(false)
  })

  it("skips IPC when not running inside Tauri", async () => {
    mocks.isTauri.mockReturnValue(false)
    await syncAirGapModeToRust(true)
    expect(mocks.setRustAirGapMode).not.toHaveBeenCalled()
    expect(isLocalAirGapEnabled()).toBe(true)
  })

  it("delegates to setRustAirGapMode in Tauri, warns without throwing, and rolls back localAirGapEnabled on failure", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.setRustAirGapMode.mockResolvedValueOnce(true)
    await syncAirGapModeToRust(true)
    expect(mocks.setRustAirGapMode).toHaveBeenCalledWith(true)
    expect(isLocalAirGapEnabled()).toBe(true)

    mocks.setRustAirGapMode.mockRejectedValueOnce(new Error("ipc unavailable"))
    await expect(syncAirGapModeToRust(false)).resolves.toBeUndefined()
    expect(mocks.setRustAirGapMode).toHaveBeenLastCalledWith(false)
    expect(isLocalAirGapEnabled()).toBe(true)
    expect(mocks.loggerWarn).toHaveBeenCalled()
  })

  it("STD-004: rolls back localAirGapEnabled when Rust rejects toggle due to NIKO_BUDDY_AIR_GAP lock or IPC error", async () => {
    mocks.isTauri.mockReturnValue(true)

    // 1) Starting from false, IPC failure while enabling keeps localAirGapEnabled = false
    mocks.setRustAirGapMode.mockRejectedValueOnce(new Error("ipc transport failure"))
    await expect(syncAirGapModeToRust(true)).resolves.toBeUndefined()
    expect(isLocalAirGapEnabled()).toBe(false)
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "privacy-consent",
      "failed to sync air-gap mode to Rust transport",
      expect.objectContaining({ enabled: true, rolledBackTo: false }),
    )

    // 2) Enabling succeeds -> localAirGapEnabled = true
    mocks.setRustAirGapMode.mockResolvedValueOnce(true)
    await syncAirGapModeToRust(true)
    expect(isLocalAirGapEnabled()).toBe(true)

    // 3) Attempting to disable while locked by NIKO_BUDDY_AIR_GAP -> rolls back to true
    mocks.loggerWarn.mockClear()
    mocks.setRustAirGapMode.mockRejectedValueOnce(
      new Error("AIR_GAP_LOCKED_BY_ENV: cannot disable AIR_GAP_MODE while NIKO_BUDDY_AIR_GAP is active"),
    )
    await expect(syncAirGapModeToRust(false)).resolves.toBeUndefined()
    expect(isLocalAirGapEnabled()).toBe(true)
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "privacy-consent",
      "failed to sync air-gap mode to Rust transport",
      expect.objectContaining({ enabled: false, rolledBackTo: true }),
    )

    // 4) Subsequent successful disable updates localAirGapEnabled = false
    mocks.setRustAirGapMode.mockResolvedValueOnce(false)
    await syncAirGapModeToRust(false)
    expect(isLocalAirGapEnabled()).toBe(false)
  })

  it("STD-B-006: 并发乱序失败不覆盖较新 Air-Gap 状态，且新请求失败时回读 Rust 真源或保留已确认值", async () => {
    mocks.isTauri.mockReturnValue(true)

    // 1) 旧请求 A(false) 已在 IPC 飞行中，新请求 B(true) 并发入队；A 失败不得阻止 B 生效，更不得用旧值覆盖 B
    let rejectFirst!: (err: Error) => void
    mocks.setRustAirGapMode
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((_resolve, reject) => {
            rejectFirst = reject
          }),
      )
      .mockResolvedValueOnce(true)

    const p1 = syncAirGapModeToRust(false)
    await Promise.resolve()
    const p2 = syncAirGapModeToRust(true)
    rejectFirst(new Error("stale ipc timeout"))
    await Promise.all([p1, p2])
    expect(isLocalAirGapEnabled()).toBe(true)

    // 2) 旧请求 C(false) 飞行期间新请求 D(true) 入队；C 成功把 Rust 置为 false，随后 D 失败：
    //    即使在 D 发起瞬间本地仍是 true，D 失败后不得回滚回陈旧 true，而是采用 Rust 回读真源 false
    let resolveThird!: (value: boolean) => void
    mocks.setRustAirGapMode
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveThird = resolve
          }),
      )
      .mockRejectedValueOnce(new Error("AIR_GAP_LOCKED_BY_ENV"))
    mocks.getRustAirGapMode.mockResolvedValueOnce(false)

    const p3 = syncAirGapModeToRust(false)
    await Promise.resolve()
    const p4 = syncAirGapModeToRust(true)
    resolveThird(false)
    await Promise.all([p3, p4])
    expect(mocks.getRustAirGapMode).toHaveBeenCalledTimes(1)
    expect(isLocalAirGapEnabled()).toBe(false)

    // 3) 队列中积压的中间请求（true -> false -> true）会被较新序列号跳过，只落最新状态
    mocks.setRustAirGapMode.mockReset()
    let resolveLead!: (value: boolean) => void
    mocks.setRustAirGapMode
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveLead = resolve
          }),
      )
      .mockResolvedValueOnce(true)

    const q1 = syncAirGapModeToRust(true)
    await Promise.resolve()
    const q2 = syncAirGapModeToRust(false)
    const q3 = syncAirGapModeToRust(true)
    resolveLead(true)
    await Promise.all([q1, q2, q3])
    expect(mocks.setRustAirGapMode).toHaveBeenCalledTimes(2)
    expect(mocks.setRustAirGapMode).toHaveBeenNthCalledWith(1, true)
    expect(mocks.setRustAirGapMode).toHaveBeenNthCalledWith(2, true)
    expect(isLocalAirGapEnabled()).toBe(true)
  })
})

describe("llm-client cloud AI consent gate integration", () => {
  beforeEach(() => {
    for (const k of Object.keys(storageMem)) delete storageMem[k]
    revokeCloudAiConsent()
    mocks.safeFetch.mockReset()
    __clearMetricsBufferForTest()
  })

  it("blocks cloud streamChat request without retries or HTTP calls when consent is declined", async () => {
    const unregister = registerCloudAiConsentPromptHandler(async () => false)
    const onError = vi.fn()
    const onToken = vi.fn()
    const onDone = vi.fn()
    const config: LlmConfig = {
      provider: "openai",
      apiKey: "sk-test-key",
      maxContextSize: 32000,
      model: "gpt-4o-mini",
      ollamaUrl: "http://127.0.0.1:11434",
      customEndpoint: "",
    }
    try {
      await streamChat(
        config,
        [{ role: "user", content: "测试隐私门禁" }],
        { onToken, onDone, onError },
      )
    } finally {
      unregister()
    }

    expect(mocks.safeFetch).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    const err = onError.mock.calls[0]?.[0]
    expect(err).toBeInstanceOf(CloudAiConsentDeclinedError)
    expect((err as CloudAiConsentDeclinedError).endpointHost).toBe("api.openai.com")
    const metrics = __peekMetricsBufferForTest()
    expect(metrics[metrics.length - 1]?.errorKind).toBe("consent_declined")
  })

  it("SEC-01 / SPEC-002: enforces cloud AI consent for all cloud CLI/ACP/subagent providers while allowing local ollama", async () => {
    const unregister = registerCloudAiConsentPromptHandler(async () => false)
    try {
      for (const provider of [
        "claude-code",
        "codex-cli",
        "antigravity-cli",
        "antigravity-acp",
        "antigravity-subagent",
        "cursor-cli",
      ] as const) {
        await expect(ensureCloudAiConsentForProvider(provider)).rejects.toBeInstanceOf(
          CloudAiConsentDeclinedError,
        )
      }
      await expect(
        ensureCloudAiConsentForProvider("ollama", "http://127.0.0.1:11434/v1"),
      ).resolves.toBeUndefined()
    } finally {
      unregister()
    }
  })

  it("SPEC-002: blocks cursor-cli streamChat with CloudAiConsentDeclinedError before spawning local proxy", async () => {
    const unregister = registerCloudAiConsentPromptHandler(async () => false)
    const onError = vi.fn()
    const onToken = vi.fn()
    const onDone = vi.fn()
    const config: LlmConfig = {
      provider: "cursor-cli",
      apiKey: "",
      maxContextSize: 32000,
      model: "claude-3.5-sonnet",
      ollamaUrl: "",
      customEndpoint: "",
    }
    try {
      await streamChat(
        config,
        [{ role: "user", content: "测试 cursor-cli 知情同意" }],
        { onToken, onDone, onError },
      )
    } finally {
      unregister()
    }

    expect(mocks.safeFetch).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(CloudAiConsentDeclinedError)
    expect((onError.mock.calls[0]?.[0] as CloudAiConsentDeclinedError).endpointHost).toBe("cursor-cli")
    const metrics = __peekMetricsBufferForTest()
    expect(metrics[metrics.length - 1]?.errorKind).toBe("consent_declined")
  })
})
