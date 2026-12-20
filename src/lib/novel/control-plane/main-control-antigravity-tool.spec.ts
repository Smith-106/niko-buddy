// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { AntigravitySubagentResult } from "@/lib/antigravity-acp-client"
import {
  MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES,
  createMainControlAntigravitySubagentTools,
} from "./main-control-antigravity-tool"

function makeResult(partial?: Partial<AntigravitySubagentResult>): AntigravitySubagentResult {
  return {
    ok: true,
    role: "reviewer",
    sandbox: true,
    workspacePath: "D:/Books/NovelA",
    binaryPath: "C:/Users/niko/.gemini/antigravity/bin/agy.exe",
    status: "SUCCESS",
    conversationId: "conv-agy-123",
    response: "第12章节奏紧凑，但第3段与第7章伏笔存在时间线冲突。",
    error: null,
    stderrSummary: null,
    durationSeconds: 3.4,
    numTurns: 1,
    usage: {
      inputTokens: 1200,
      outputTokens: 320,
      thinkingTokens: 150,
      cacheReadTokens: 800,
      totalTokens: 1520,
    },
    exitCode: 0,
    ...partial,
  }
}

describe("main-control-antigravity-tool (受控未修改 agy 子智能体委托)", () => {
  it("注册 confirm 级别 action 工具，且 generatePreview 展示默认沙箱/工作区/合规与 Draft-first 边界", async () => {
    const runSubagent = vi.fn()
    const [tool] = createMainControlAntigravitySubagentTools("D:/Books/NovelA", {
      isDesktop: () => true,
      runSubagent,
    })

    expect(MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES).toEqual(["delegate_antigravity_subagent"])
    expect(tool.name).toBe("delegate_antigravity_subagent")
    expect(tool.category).toBe("action")
    expect(tool.permission).toBe("confirm")
    expect(tool.executeTimeoutMs).toBe(0)
    expect(tool.parameters).not.toHaveProperty("sandbox")

    const preview = await tool.generatePreview!({ task: "核对第 12 章与前文设定的冲突" })
    expect(preview).toContain("reviewer")
    expect(preview).toContain("开启（--sandbox）")
    expect(preview).toContain("120s")
    expect(preview).toContain("D:/Books/NovelA")
    expect(preview).toContain("2026-11-30")
    expect(preview).toContain("非 raw model proxy")
    expect(preview).toContain("绝不自动采纳草稿或改写正式章节")
    expect(runSubagent).not.toHaveBeenCalled()
  })

  it("在 generatePreview 与 execute 两端严格拦截非法参数与参数注入", async () => {
    const runSubagent = vi.fn()
    const [tool] = createMainControlAntigravitySubagentTools("D:/Books/NovelA", {
      isDesktop: () => true,
      runSubagent,
    })

    await expect(tool.generatePreview!({ task: "   " })).rejects.toThrow("不能为空")
    await expect(tool.generatePreview!({ task: "check", role: "superuser" })).rejects.toThrow("非法 role")
    await expect(tool.generatePreview!({ task: "check", effort: "turbo" })).rejects.toThrow("非法 effort")
    await expect(
      tool.generatePreview!({ task: "check", model: "--dangerously-skip-permissions" }),
    ).rejects.toThrow("不允许以 `-` 开头")
    await expect(
      tool.generatePreview!({ task: "a".repeat(16_001) }),
    ).rejects.toThrow("task 参数过长")
    await expect(
      tool.generatePreview!({ task: "check", contextExcerpt: "b".repeat(32_001) }),
    ).rejects.toThrow("contextExcerpt 参数过长")
    await expect(
      tool.generatePreview!({ task: "check", sandbox: false }),
    ).rejects.toThrow("禁止关闭沙箱")

    const execErr = await tool.execute({ task: "check", model: "--yolo" })
    expect(execErr).toContain("错误：delegate_antigravity_subagent 执行失败")
    expect(execErr).toContain("不允许以 `-` 开头")

    const sandboxLockErr = await tool.execute({ task: "check", sandbox: false })
    expect(sandboxLockErr).toContain("安全锁定")
    expect(sandboxLockErr).toContain("禁止关闭沙箱")
    expect(runSubagent).not.toHaveBeenCalled()
  })

  it("非桌面端优雅返回可读中文提示，不调用 Tauri 后端", async () => {
    const runSubagent = vi.fn()
    const [tool] = createMainControlAntigravitySubagentTools("D:/Books/NovelA", {
      isDesktop: () => false,
      runSubagent,
    })

    const out = await tool.execute({ task: "评估第 5 章大纲分支" })
    expect(out).toContain("仅可在桌面端")
    expect(out).toContain("Antigravity ACP 面板")
    expect(runSubagent).not.toHaveBeenCalled()
  })

  it("成功委派时传递默认 sandbox/timeout，并返回含合规版本与 Draft-first 声明的结构化 JSON", async () => {
    const runSubagent = vi.fn(async () => makeResult())
    const [tool] = createMainControlAntigravitySubagentTools("  D:/Books/NovelA  ", {
      isDesktop: () => true,
      runSubagent,
    })

    const raw = await tool.execute({
      task: "审校第 12 章连续性",
      role: "ARCHITECT",
      contextExcerpt: "第 12 章摘要...",
      model: "gemini-3.8-flash-high",
      effort: "HIGH",
      timeoutSecs: 999,
    })

    expect(runSubagent).toHaveBeenCalledWith(
      {
        task: "审校第 12 章连续性",
        role: "architect",
        workspacePath: "D:/Books/NovelA",
        contextExcerpt: "第 12 章摘要...",
        model: "gemini-3.8-flash-high",
        effort: "high",
        sandbox: true,
        timeoutSecs: 300,
        runId: expect.any(String),
      },
      { signal: undefined },
    )

    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(parsed.ok).toBe(true)
    expect(parsed.compliancePolicyVersion).toBe("2026-11-30")
    expect(parsed.complianceMode).toBe("harness_tool_or_subagent")
    expect(parsed.draftFirstNotice).toContain("不会自动采纳草稿")
    expect(parsed.conversationId).toBe("conv-agy-123")
    expect(parsed.response).toContain("第12章节奏紧凑")
  })

  it("超长子智能体输出受 <= 12000 字符上限保护并附截断说明", async () => {
    const runSubagent = vi.fn(async () =>
      makeResult({ response: "长分析".repeat(5_000) }),
    )
    const [tool] = createMainControlAntigravitySubagentTools("D:/Books/NovelA", {
      isDesktop: () => true,
      runSubagent,
    })

    const out = await tool.execute({ task: "深度体检全书" })
    expect(out.length).toBeLessThanOrEqual(12_000)
    expect(out).toContain("输出已截断")
  })

  it("子智能体返回 ok: false 或底层抛错时均返回结构化诊断而不是未捕获异常", async () => {
    const runSubagent = vi
      .fn()
      .mockResolvedValueOnce(
        makeResult({
          ok: false,
          status: "ERROR",
          response: "",
          error: "authentication required",
          exitCode: 1,
        }),
      )
      .mockRejectedValueOnce(new Error("Official Antigravity CLI (`agy`) not found"))

    const [tool] = createMainControlAntigravitySubagentTools("", {
      isDesktop: () => true,
      runSubagent,
    })

    const structuredErr = JSON.parse(await tool.execute({ task: "检查设定" })) as Record<
      string,
      unknown
    >
    expect(structuredErr.ok).toBe(false)
    expect(structuredErr.status).toBe("ERROR")
    expect(structuredErr.error).toBe("authentication required")
    expect(runSubagent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ workspacePath: null, runId: expect.any(String) }),
      { signal: undefined },
    )

    const thrownErr = await tool.execute({ task: "再次检查设定" })
    expect(thrownErr).toContain("错误：delegate_antigravity_subagent 执行失败")
    expect(thrownErr).toContain("not found")
  })

  it("支持 AbortSignal 预中止早退与运行中 AbortController.abort() 取消传播", async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const runSubagent = vi.fn()
    const [tool] = createMainControlAntigravitySubagentTools("D:/Books/NovelA", {
      isDesktop: () => true,
      runSubagent,
    })

    await expect(tool.execute({ task: "预中止任务" }, preAborted.signal)).rejects.toThrow("操作已取消")
    expect(runSubagent).not.toHaveBeenCalled()

    const activeController = new AbortController()
    const runSubagentAbortable = vi.fn(
      (request: { runId?: string | null }, options?: { signal?: AbortSignal }) =>
        new Promise<AntigravitySubagentResult>((_resolve, reject) => {
          expect(typeof request.runId).toBe("string")
          expect(request.runId?.length).toBeGreaterThan(0)
          expect(options?.signal).toBe(activeController.signal)
          options?.signal?.addEventListener(
            "abort",
            () => {
              reject(new Error("操作已取消"))
            },
            { once: true },
          )
        }),
    )
    const [abortableTool] = createMainControlAntigravitySubagentTools("D:/Books/NovelA", {
      isDesktop: () => true,
      runSubagent: runSubagentAbortable,
    })

    const pending = abortableTool.execute(
      { task: "运行中取消任务" },
      activeController.signal,
      { callId: "call_abort_1", toolName: "delegate_antigravity_subagent" },
    )
    activeController.abort()
    await expect(pending).rejects.toThrow("操作已取消")
    expect(runSubagentAbortable).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "运行中取消任务",
        runId: expect.stringContaining("agy-call_abort_1-"),
      }),
      { signal: activeController.signal },
    )
  })
})
