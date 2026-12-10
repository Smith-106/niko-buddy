import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import { invoke } from "@tauri-apps/api/core"

const isTauriMock = vi.fn()

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
      isTauri: () => isTauriMock(),
    
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

import {
  detectLocalCliConfig,
  invalidateLocalCliDetectCache,
  resolveRuntimeLocalCliConfig,
} from "./local-cli-config"

beforeEach(() => {
  vi.clearAllMocks()
  invalidateLocalCliDetectCache()
})

afterEach(() => {
  vi.useRealTimers()
})

function makeConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "claude-code",
    apiKey: "",
    model: "",
    ollamaUrl: "http://localhost:11434",
    customEndpoint: "",
    maxContextSize: 128000,
    apiMode: "chat_completions",
    reasoning: { mode: "off" },
    ...overrides,
  }
}

describe("detectLocalCliConfig", () => {
  it("returns null for providers without a CLI command", async () => {
    isTauriMock.mockReturnValue(true)
    await expect(detectLocalCliConfig("custom")).resolves.toBeNull()
    await expect(detectLocalCliConfig("openai")).resolves.toBeNull()
  })

  it("returns an unsupported result outside Tauri", async () => {
    isTauriMock.mockReturnValue(false)
    const result = await detectLocalCliConfig("claude-code")
    expect(result).toEqual({
      installed: false,
      version: null,
      path: null,
      error: "仅桌面端支持本地 CLI 检测",
    })
    expect(invoke).not.toHaveBeenCalled()
  })

  it("invokes claude_cli_detect for claude-code", async () => {
    isTauriMock.mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue({
      installed: true,
      version: "2.1.169",
      path: "claude.cmd",
      model: "opus",
      error: null,
    })
    const result = await detectLocalCliConfig("claude-code")
    expect(invoke).toHaveBeenCalledWith("claude_cli_detect")
    expect(result?.model).toBe("opus")
  })

  it("invokes codex_cli_detect for codex-cli", async () => {
    isTauriMock.mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue({
      installed: false,
      version: null,
      path: null,
      error: "not found",
    })
    const result = await detectLocalCliConfig("codex-cli")
    expect(invoke).toHaveBeenCalledWith("codex_cli_detect")
    expect(result?.installed).toBe(false)
  })
})

describe("resolveRuntimeLocalCliConfig", () => {
  it("returns the config untouched for non-CLI providers", async () => {
    const config = makeConfig({ provider: "openai", model: "gpt-4o" })
    await expect(resolveRuntimeLocalCliConfig(config)).resolves.toBe(config)
  })

  it("overrides the model with the detected local model", async () => {
    isTauriMock.mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue({ model: "  claude-sonnet-4-5  " })
    const config = makeConfig({ model: "" })
    const result = await resolveRuntimeLocalCliConfig(config)
    expect(result.model).toBe("claude-sonnet-4-5")
  })

  it("keeps the config when the detected model is blank", async () => {
    isTauriMock.mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue({ model: "   " })
    const config = makeConfig({ model: "" })
    await expect(resolveRuntimeLocalCliConfig(config)).resolves.toBe(config)
  })

  it("keeps the config when the detected model field is absent or null", async () => {
    isTauriMock.mockReturnValue(true)
    // `detected?.model?.trim()` short-circuits to undefined, so the
    // `?? ""` fallback supplies the empty model.
    vi.mocked(invoke).mockResolvedValue({ model: null })
    const config = makeConfig({ model: "" })
    await expect(resolveRuntimeLocalCliConfig(config)).resolves.toBe(config)
    invalidateLocalCliDetectCache("claude-code")
    vi.mocked(invoke).mockResolvedValue({ installed: true, version: null, path: null, error: null })
    await expect(resolveRuntimeLocalCliConfig(config)).resolves.toBe(config)
  })

  it("keeps the config when detection throws", async () => {
    isTauriMock.mockReturnValue(true)
    vi.mocked(invoke).mockRejectedValue(new Error("invoke failed"))
    const config = makeConfig({ model: "" })
    await expect(resolveRuntimeLocalCliConfig(config)).resolves.toBe(config)
  })

  it("cursor-cli / antigravity-cli 各自映射到对应 detect 命令", async () => {
    isTauriMock.mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue({
      installed: false,
      version: null,
      path: null,
      model: null,
      error: null,
    })

    await detectLocalCliConfig("cursor-cli")
    expect(invoke).toHaveBeenCalledWith("cursor_cli_detect")

    await detectLocalCliConfig("antigravity-cli")
    expect(invoke).toHaveBeenCalledWith("antigravity_cli_detect")
  })

  it("TC-004：45s TTL 内命中内存缓存、并发调用去重、过期或显式失效后重新探测", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    isTauriMock.mockReturnValue(true)

    let resolveFirst!: (v: unknown) => void
    vi.mocked(invoke).mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveFirst = resolve
      }),
    )

    // 并发调用共享同一次 IPC
    const p1 = detectLocalCliConfig("claude-code")
    const p2 = detectLocalCliConfig("claude-code")
    expect(invoke).toHaveBeenCalledTimes(1)
    resolveFirst({ installed: true, version: "1.0", path: "claude", model: "opus", error: null })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1?.model).toBe("opus")
    expect(r2?.model).toBe("opus")

    // TTL 内再次调用直接命中缓存，不触发新 IPC
    await vi.advanceTimersByTimeAsync(20_000)
    const r3 = await detectLocalCliConfig("claude-code")
    expect(r3?.model).toBe("opus")
    expect(invoke).toHaveBeenCalledTimes(1)

    // 超过 45s TTL 后重新探测
    vi.mocked(invoke).mockResolvedValueOnce({
      installed: true,
      version: "1.1",
      path: "claude",
      model: "sonnet",
      error: null,
    })
    await vi.advanceTimersByTimeAsync(26_000)
    const r4 = await detectLocalCliConfig("claude-code")
    expect(r4?.model).toBe("sonnet")
    expect(invoke).toHaveBeenCalledTimes(2)

    // 显式 invalidate 后立刻重新探测
    vi.mocked(invoke).mockResolvedValueOnce({
      installed: true,
      version: "1.2",
      path: "claude",
      model: "haiku",
      error: null,
    })
    invalidateLocalCliDetectCache("claude-code")
    const r5 = await detectLocalCliConfig("claude-code")
    expect(r5?.model).toBe("haiku")
    expect(invoke).toHaveBeenCalledTimes(3)
  })
})
