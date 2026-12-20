/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { LlmCacheStatsCard } from "./llm-cache-stats-card"
import type { LlmRequestTraceSnapshot } from "@/lib/llm-client"
import { acquireEndpointSlot } from "@/lib/llm-endpoint-slot"

const mocks = vi.hoisted(() => ({
  getLlmRequestTraceSnapshot: vi.fn<() => LlmRequestTraceSnapshot>(),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    getLlmRequestTraceSnapshot: mocks.getLlmRequestTraceSnapshot,
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const dv = typeof opts?.defaultValue === "string" ? opts.defaultValue : key
      return dv.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(opts?.[name] ?? ""))
    },
  }),
}))

describe("LlmCacheStatsCard", () => {
  beforeEach(() => {
    mocks.getLlmRequestTraceSnapshot.mockReturnValue({
      requests: [],
      omittedRequestCount: 0,
    })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it("空采样时展示空状态文案", () => {
    render(<LlmCacheStatsCard />)
    expect(screen.getByTestId("llm-cache-stats-card")).toBeTruthy()
    expect(screen.getByTestId("llm-cache-stats-empty")).toBeTruthy()
  })

  it("有采样时聚合展示命中率、节省 token、分通道明细与淘汰提示", () => {
    mocks.getLlmRequestTraceSnapshot.mockReturnValue({
      omittedRequestCount: 4,
      requests: [
        {
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          apiMode: "anthropic_messages",
          startedAt: 100,
          finishedAt: 200,
          durationMs: 100,
          inputTokens: 1000,
          outputTokens: 50,
          cacheReadTokens: 800,
          savedTokens: 800,
          cacheHit: true,
          status: "success",
        },
        {
          provider: "openai",
          model: "gpt-4o",
          apiMode: "chat_completions",
          startedAt: 300,
          finishedAt: 400,
          durationMs: 100,
          inputTokens: 500,
          outputTokens: 20,
          cacheReadTokens: 0,
          savedTokens: 0,
          cacheHit: false,
          status: "success",
        },
      ],
    })

    render(<LlmCacheStatsCard />)
    expect(screen.getByTestId("llm-cache-hit-rate").textContent).toBe("50.0%")
    expect(screen.getByTestId("llm-cache-saved-tokens").textContent).toBe("800")
    expect(screen.getByTestId("llm-cache-total-input").textContent).toBe("1,500")
    expect(screen.getByTestId("llm-cache-provider-anthropic").textContent).toContain("1/1")
    expect(screen.getByTestId("llm-cache-provider-openai").textContent).toContain("0/1")
    expect(screen.getByTestId("llm-cache-omitted-note").textContent).toContain("4")
  })

  it("点击刷新按钮重新读取快照", () => {
    render(<LlmCacheStatsCard />)
    expect(screen.getByTestId("llm-cache-stats-empty")).toBeTruthy()

    mocks.getLlmRequestTraceSnapshot.mockReturnValue({
      omittedRequestCount: 0,
      requests: [
        {
          provider: "openai",
          model: "gpt-4o",
          apiMode: "chat_completions",
          startedAt: 10,
          finishedAt: 20,
          durationMs: 10,
          inputTokens: 400,
          cacheReadTokens: 300,
          savedTokens: 300,
          cacheHit: true,
          status: "success",
        },
      ],
    })

    fireEvent.click(screen.getByTestId("llm-cache-stats-refresh"))
    expect(screen.getByTestId("llm-cache-hit-rate").textContent).toBe("100.0%")
    expect(screen.getByTestId("llm-cache-saved-tokens").textContent).toBe("300")
  })

  it("P2: 按工作区展示热池、命中率、写浪费率与健康徽标（healthy / critical）", () => {
    render(
      <LlmCacheStatsCard
        snapshot={{
          omittedRequestCount: 5,
          requests: [
            {
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              apiMode: "anthropic_messages",
              workspaceRole: "main_control",
              poolId: "pool_a",
              promptCacheKey: "niko:main_control:1111111111111111",
              prefixFingerprint: "a".repeat(64),
              startedAt: 1_000,
              finishedAt: 2_000,
              durationMs: 1_000,
              inputTokens: 10_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 8_000,
              cacheHit: false,
              prefixDriftReason: "cold_start",
              status: "success",
            },
            {
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              apiMode: "anthropic_messages",
              workspaceRole: "main_control",
              poolId: "pool_a",
              promptCacheKey: "niko:main_control:1111111111111111",
              prefixFingerprint: "a".repeat(64),
              startedAt: 5_000,
              finishedAt: 6_000,
              durationMs: 1_000,
              inputTokens: 10_000,
              cacheReadTokens: 9_000,
              savedTokens: 9_000,
              cacheHit: true,
              status: "success",
            },
            {
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              apiMode: "anthropic_messages",
              workspaceRole: "review",
              poolId: "pool_b",
              promptCacheKey: "niko:review_6dim:ch1:2222222222222222",
              prefixFingerprint: "b".repeat(64),
              startedAt: 7_000,
              finishedAt: 8_000,
              durationMs: 1_000,
              inputTokens: 10_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 6_000,
              cacheHit: false,
              prefixDriftReason: "dynamic_leak",
              status: "success",
            },
          ],
        }}
      />,
    )

    const mcRow = screen.getByTestId("llm-cache-workspace-main_control")
    expect(mcRow.textContent).toContain("pool_a")
    expect(mcRow.textContent).toContain("90.0%")
    expect(screen.getByTestId("llm-cache-workspace-health-main_control").textContent).toBe("健康")

    const revRow = screen.getByTestId("llm-cache-workspace-review")
    expect(revRow.textContent).toContain("pool_b")
    expect(revRow.textContent).toContain("dynamic_leak: 1")
    expect(screen.getByTestId("llm-cache-workspace-health-review").textContent).toBe("告警")

    expect(screen.getByTestId("llm-cache-omitted-note").textContent).toContain("128")
    expect(screen.queryByTestId("llm-cache-pool-b-cross-model-warning")).toBeNull()
  })

  it("热池 B 跨模型时展示跨模型分裂预警条并列出冲突模型", () => {
    render(
      <LlmCacheStatsCard
        snapshot={{
          omittedRequestCount: 0,
          requests: [
            {
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              apiMode: "anthropic_messages",
              workspaceRole: "writing",
              poolId: "pool_b",
              startedAt: 1_000,
              finishedAt: 2_000,
              durationMs: 1_000,
              inputTokens: 20_000,
              cacheReadTokens: 0,
              cacheHit: false,
              status: "success",
            },
            {
              provider: "openai",
              model: "gpt-4o",
              apiMode: "chat_completions",
              workspaceRole: "review",
              poolId: "pool_b",
              startedAt: 3_000,
              finishedAt: 4_000,
              durationMs: 1_000,
              inputTokens: 20_000,
              cacheReadTokens: 0,
              cacheHit: false,
              status: "success",
            },
          ],
        }}
      />,
    )

    const banner = screen.getByTestId("llm-cache-pool-b-cross-model-warning")
    expect(banner.textContent).toContain("热池 B 跨模型分裂")
    expect(banner.textContent).toContain("anthropic/claude-sonnet-4-5")
    expect(banner.textContent).toContain("openai/gpt-4o")
  })

  it("D7.1: 渲染端点并发槽位诊断区块并展示活跃槽位指标", async () => {
    const release = await acquireEndpointSlot(
      "https://slot-card.example.com/v1/chat",
      1,
      undefined,
      () => new Error("aborted"),
    )
    try {
      render(<LlmCacheStatsCard />)
      const diag = screen.getByTestId("llm-endpoint-slot-diagnostics")
      expect(diag.textContent).toContain("https://slot-card.example.com/v1/chat")
    } finally {
      release()
    }
  })
})
