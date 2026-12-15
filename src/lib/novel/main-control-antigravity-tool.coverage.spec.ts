// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import type { AntigravitySubagentResult } from "@/lib/antigravity-acp-client"

const isPermittedMock = vi.hoisted(() => vi.fn((_mode: string) => true))

vi.mock("@/lib/tos-trigger-monitor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tos-trigger-monitor")>()),
  isGoogleAntigravityModePermitted: (mode: string) => isPermittedMock(mode),
}))

const { createMainControlAntigravitySubagentTools } = await import("./main-control-antigravity-tool")

function makeSubagentResult(overrides: Partial<AntigravitySubagentResult> = {}): AntigravitySubagentResult {
  return {
    ok: true,
    role: "reviewer",
    sandbox: true,
    workspacePath: "/proj",
    binaryPath: "/bin/agy",
    status: "completed",
    conversationId: "conv-1",
    response: "ok",
    error: null,
    stderrSummary: null,
    durationSeconds: 1.2,
    numTurns: 1,
    usage: null,
    exitCode: 0,
    ...overrides,
  }
}

afterEach(() => {
  isPermittedMock.mockReset()
  isPermittedMock.mockReturnValue(true)
  vi.unstubAllGlobals()
})

describe("main-control-antigravity-tool coverage", () => {
  it("validates compliance policy and every invalid param type/format", async () => {
    const [tool] = createMainControlAntigravitySubagentTools("  ")
    expect(tool).toBeDefined()

    isPermittedMock.mockImplementationOnce(() => false)
    expect(await tool.execute({ task: "review" })).toContain("未放行受控 headless 子智能体模式")

    isPermittedMock.mockImplementation((mode) => mode !== "cli_headless")
    expect(await tool.execute({ task: "review" })).toContain("未放行受控 headless 子智能体模式")
    isPermittedMock.mockReturnValue(true)

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ task: 123 }, "task 参数必须为非空字符串"],
      [{ task: "abc\0def" }, "空字节 (NUL)"],
      [{ task: "ok", role: 42 }, "role 参数必须为字符串"],
      [{ task: "ok", contextExcerpt: 42 }, "contextExcerpt 参数必须为字符串"],
      [{ task: "ok", contextExcerpt: "a\0b" }, "contextExcerpt 参数不能包含空字节"],
      [{ task: "ok", model: 42 }, "model 参数必须为字符串"],
      [{ task: "ok", model: "a".repeat(81) }, "非法 model 参数"],
      [{ task: "ok", model: "bad model!" }, "非法 model 参数"],
      [{ task: "ok", effort: 42 }, "effort 参数必须为字符串"],
      [{ task: "ok", sandbox: "yes" }, "sandbox 参数必须为布尔值"],
      [{ task: "ok", sandbox: false }, "禁止关闭沙箱"],
      [{ task: "ok", timeoutSecs: "30" }, "timeoutSecs 参数必须为有限数值"],
      [{ task: "ok", timeoutSecs: Number.NaN }, "timeoutSecs 参数必须为有限数值"],
    ]

    for (const [params, expected] of cases) {
      const out = await tool.execute(params)
      expect(out).toContain(expected)
    }
  })

  it("normalizes whitespace optional params, renders full preview with truncated task, and supports crypto fallback runId", async () => {
    const runSubagent = vi.fn(async () => makeSubagentResult())
    const [tool] = createMainControlAntigravitySubagentTools("   ", {
      isDesktop: () => true,
      runSubagent,
    })

    const longTask = `${"甲".repeat(210)}\n结尾`
    await expect(
      tool.generatePreview?.({
        task: longTask,
        role: "architect",
        contextExcerpt: "设定摘录",
        model: "gemini-2.5-pro",
        effort: "high",
        sandbox: false,
        timeoutSecs: 60,
      }),
    ).rejects.toThrow("禁止关闭沙箱")

    const preview = await tool.generatePreview?.({
      task: longTask,
      role: "architect",
      contextExcerpt: "设定摘录",
      model: "gemini-2.5-pro",
      effort: "high",
      timeoutSecs: 60,
    })
    expect(preview).toContain("开启（--sandbox）")
    expect(preview).toContain("应用专用 cli-workspace（只读隔离）")
    expect(preview).toContain("模型：gemini-2.5-pro")
    expect(preview).toContain("思考强度：high")
    expect(preview).toContain("附加参考摘录：4 字符")
    expect(preview).toContain("…")

    vi.stubGlobal("crypto", undefined)
    const out = await tool.execute({
      task: "检查章节",
      role: "   ",
      contextExcerpt: "   ",
      model: "   ",
      effort: "   ",
      sandbox: null,
      timeoutSecs: null,
    })
    expect(JSON.parse(out)).toMatchObject({ ok: true })
    expect(runSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "reviewer",
        contextExcerpt: null,
        model: null,
        effort: null,
        sandbox: true,
        workspacePath: null,
        runId: expect.stringMatching(/^agy-\d+-[a-z0-9]+$/),
      }),
      expect.any(Object),
    )
  })

  it("handles abort during validation, abort during runSubagent resolution, and non-Error throw when aborted", async () => {
    const ac1 = new AbortController()
    isPermittedMock.mockImplementationOnce(() => {
      ac1.abort()
      return true
    })
    const [tool1] = createMainControlAntigravitySubagentTools("/proj", {
      isDesktop: () => true,
      runSubagent: vi.fn(),
    })
    await expect(tool1.execute({ task: "check" }, ac1.signal)).rejects.toThrow("操作已取消")

    const ac2 = new AbortController()
    const [tool2] = createMainControlAntigravitySubagentTools("/proj", {
      isDesktop: () => true,
      runSubagent: async () => {
        ac2.abort()
        return makeSubagentResult()
      },
    })
    await expect(tool2.execute({ task: "check" }, ac2.signal)).rejects.toThrow("操作已取消")

    const ac3 = new AbortController()
    const [tool3] = createMainControlAntigravitySubagentTools("/proj", {
      isDesktop: () => true,
      runSubagent: async () => {
        ac3.abort()
        throw "raw-abort-string"
      },
    })
    await expect(tool3.execute({ task: "check" }, ac3.signal)).rejects.toThrow("操作已取消")
  })
})
