// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { AntigravitySubagentResult } from "@/lib/antigravity-acp-client"
import {
  MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES,
  createMainControlAntigravitySubagentTools,
} from "./main-control-antigravity-tool"
import {
  SubagentBudgetTracker,
  SubagentMemoCache,
  buildSubagentMemoKey,
  getOrCreateSharedProjectSubagentState,
} from "./main-control-antigravity-cache"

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

  it("支持同参数确定性记忆缓存（跳过二次冷启动）与单轮预算熔断保护", async () => {
    let clock = 1_000_000
    const runSubagent = vi.fn(async (req: { task: string }) =>
      makeResult({ response: `结果:${req.task}`, durationSeconds: 4.5 }),
    )
    const [tool] = createMainControlAntigravitySubagentTools("D:/Books/NovelA", {
      isDesktop: () => true,
      runSubagent,
      maxDelegationsPerRun: 2,
      cacheTtlMs: 60_000,
      now: () => clock,
    })

    // 第 1 次真实调用
    const first = JSON.parse(await tool.execute({ task: "核对伏笔A" })) as Record<string, unknown>
    expect(first.ok).toBe(true)
    expect(first.cached).toBe(false)
    expect(runSubagent).toHaveBeenCalledTimes(1)

    // 预览应预报缓存命中
    const previewCached = await tool.generatePreview!({ task: "核对伏笔A" })
    expect(previewCached).toContain("命中确定性缓存")

    // 第 2 次同参数直接命中缓存，不消耗真实委派次数也不冷启动
    const second = JSON.parse(await tool.execute({ task: "核对伏笔A" })) as Record<string, unknown>
    expect(second.ok).toBe(true)
    expect(second.cached).toBe(true)
    expect(second.savedColdStart).toBe(true)
    expect(runSubagent).toHaveBeenCalledTimes(1)

    // 第 3 次不同任务消耗第 2 次真实委派（触及上限 2/2）
    const third = JSON.parse(await tool.execute({ task: "核对伏笔B" })) as Record<string, unknown>
    expect(third.ok).toBe(true)
    expect(third.cached).toBe(false)
    expect(runSubagent).toHaveBeenCalledTimes(2)

    // 第 4 次新任务触发预算熔断，优雅引导切往 B2 ACP 面板
    const fourth = JSON.parse(await tool.execute({ task: "核对伏笔C" })) as Record<string, unknown>
    expect(fourth.ok).toBe(false)
    expect(fourth.status).toBe("BUDGET_EXCEEDED")
    expect(String(fourth.error)).toContain("Antigravity ACP 面板")
    expect(runSubagent).toHaveBeenCalledTimes(2)

    // 缓存过期后不再命中（且已熔断）
    clock += 61_000
    const afterExpire = JSON.parse(await tool.execute({ task: "核对伏笔A" })) as Record<string, unknown>
    expect(afterExpire.status).toBe("BUDGET_EXCEEDED")
  })

  it("支持项目级共享预算/缓存池、并行 Promise.all 原子预扣防绕过、dataVersion 失效与 preview 前 3 行配额透出", async () => {
    const sharedWorkspace = `D:/Books/SharedPoolBook-${Math.random().toString(36).slice(2)}`
    let dataVersion = 1
    let releaseFirst!: () => void
    const runSubagent = vi.fn(
      (req: { task: string }) =>
        new Promise<AntigravitySubagentResult>((resolve) => {
          if (req.task === "并发任务1") {
            releaseFirst = () => resolve(makeResult({ response: `done:${req.task}` }))
          } else {
            resolve(makeResult({ response: `done:${req.task}` }))
          }
        }),
    )

    // 两个独立工具实例通过 useSharedPool: true 共享同一项目池（模拟 main-control 与 steward-ops-bridge）
    const [toolA] = createMainControlAntigravitySubagentTools(sharedWorkspace, {
      isDesktop: () => true,
      runSubagent,
      useSharedPool: true,
      maxDelegationsPerRun: 1,
      getDataVersion: () => dataVersion,
    })
    const [toolB] = createMainControlAntigravitySubagentTools(sharedWorkspace, {
      isDesktop: () => true,
      runSubagent,
      useSharedPool: true,
      maxDelegationsPerRun: 1,
      getDataVersion: () => dataVersion,
    })

    // 预览前 3 行必须展示配额与缓存命中预报
    const firstLines = (await toolA.generatePreview!({ task: "并发任务1" })).split("\n").slice(0, 3).join("\n")
    expect(firstLines).toContain("0/1")

    // 并发 Promise.all 发起两个不同任务，仅允许 1 个预扣成功，第 2 个立即 BUDGET_EXCEEDED
    const p1 = toolA.execute({ task: "并发任务1" })
    const p2 = toolB.execute({ task: "并发任务2" })
    const r2 = JSON.parse(await p2) as Record<string, unknown>
    expect(r2.status).toBe("BUDGET_EXCEEDED")
    releaseFirst()
    const r1 = JSON.parse(await p1) as Record<string, unknown>
    expect(r1.ok).toBe(true)
    expect(runSubagent).toHaveBeenCalledTimes(1)

    // toolB 调用同参数任务在同 dataVersion 下命中共享缓存
    const hit = JSON.parse(await toolB.execute({ task: "并发任务1" })) as Record<string, unknown>
    expect(hit.cached).toBe(true)

    // dataVersion 变更或 bypassCache=true 令缓存失效（触发已耗尽预算熔断）
    dataVersion = 2
    const afterVersionBump = JSON.parse(await toolB.execute({ task: "并发任务1" })) as Record<string, unknown>
    expect(afterVersionBump.status).toBe("BUDGET_EXCEEDED")
  })

  it("recovers shared-pool budget automatically after the 15-minute sliding window expires", async () => {
    let clock = 1_000_000
    const runSubagent = vi.fn().mockResolvedValue({
      ok: true,
      role: "reviewer",
      sandbox: true,
      workspacePath: "C:\\books\\window-recovery-book",
      status: "ok",
      conversationId: "conv-win",
      durationSeconds: 1.5,
      numTurns: 1,
      usage: null,
      response: "滑动窗口恢复测试通过",
      error: null,
      stderrSummary: null,
      exitCode: 0,
    })

    const [tool] = createMainControlAntigravitySubagentTools("C:\\books\\window-recovery-book", {
      isDesktop: () => true,
      runSubagent,
      useSharedPool: true,
      maxDelegationsPerRun: 1,
      budgetWindowMs: 15 * 60 * 1000,
      cacheTtlMs: 0,
      now: () => clock,
    })

    const first = JSON.parse(await tool.execute({ task: "任务一" })) as Record<string, unknown>
    expect(first.ok).toBe(true)

    const blocked = JSON.parse(await tool.execute({ task: "任务二" })) as Record<string, unknown>
    expect(blocked.status).toBe("BUDGET_EXCEEDED")

    // 推进时钟越过 15 分钟滑动窗口，共享池配额应自动恢复而不永久锁死
    clock += 15 * 60 * 1000 + 1
    const recovered = JSON.parse(await tool.execute({ task: "任务三" })) as Record<string, unknown>
    expect(recovered.ok).toBe(true)
    expect(runSubagent).toHaveBeenCalledTimes(2)
  })
})

describe("main-control-antigravity-cache — LRU、TTL、累计耗时熔断与共享池淘汰", () => {
  it("buildSubagentMemoKey 区分所有规范化字段并在 null/undefined 缺省下确定性稳定", () => {
    const k1 = buildSubagentMemoKey({
      workspacePath: null,
      role: "reviewer",
      model: null,
      effort: null,
      task: "检查第1章",
      contextExcerpt: null,
    })
    const k2 = buildSubagentMemoKey({
      workspacePath: "",
      role: "reviewer",
      model: "",
      effort: "",
      task: "检查第1章",
      contextExcerpt: "",
      dataVersion: 0,
    })
    const k3 = buildSubagentMemoKey({
      workspacePath: "D:/Books/A",
      role: "reviewer",
      model: "gemini-3.8-flash-high",
      effort: "high",
      task: "检查第1章",
      contextExcerpt: "片段",
      dataVersion: 2,
    })
    expect(k1).toBe(k2)
    expect(k1).not.toBe(k3)
  })

  it("SubagentMemoCache 支持默认构造、覆盖更新同键、LRU 淘汰与 ttlMs<=0 / !ok 忽略", () => {
    const defaultCache = new SubagentMemoCache()
    expect(defaultCache.has("missing")).toBe(false)

    let clock = 10_000
    const lru = new SubagentMemoCache({ maxEntries: 2, ttlMs: 5_000, now: () => clock })
    const rA = makeResult({ response: "A" })
    const rA2 = makeResult({ response: "A2" })
    const rB = makeResult({ response: "B" })
    const rC = makeResult({ response: "C" })
    const rFail = makeResult({ ok: false, response: "" })

    lru.set("fail", rFail)
    expect(lru.has("fail")).toBe(false)

    lru.set("kA", rA)
    lru.set("kB", rB)
    // 覆盖已有键刷新顺序（kB 成为最旧，kA 刷新到最新）
    lru.set("kA", rA2)
    expect(lru.get("kA")?.response).toBe("A2")
    // 写入 kC 触发容量上限淘汰最旧键 kB
    lru.set("kC", rC)
    expect(lru.has("kB")).toBe(false)
    expect(lru.has("kA")).toBe(true)
    expect(lru.has("kC")).toBe(true)

    // 过期后 get/has 自动清除
    clock += 5_000
    expect(lru.has("kA")).toBe(false)

    // ttlMs <= 0 不缓存任何结果
    const disabled = new SubagentMemoCache({ maxEntries: 0, ttlMs: -10 })
    disabled.set("k1", rA)
    expect(disabled.get("k1")).toBeNull()
  })

  it("SubagentBudgetTracker 覆盖默认构造、累计耗时上限熔断、release/finalize 零值防护与非有限耗时归一", () => {
    const defaultTracker = new SubagentBudgetTracker()
    defaultTracker.recordCacheHit()
    expect(defaultTracker.snapshot().cacheHits).toBe(1)
    // inFlight 为 0 时调用 releaseReservation / finalizeReservation 不变负
    defaultTracker.releaseReservation()
    defaultTracker.finalizeReservation(Number.NaN)
    defaultTracker.recordDelegation(-5)
    expect(defaultTracker.snapshot().inFlightDelegations).toBe(0)
    expect(defaultTracker.snapshot().cumulativeDurationSecs).toBe(0)

    let clock = 50_000
    const durationTracker = new SubagentBudgetTracker({
      maxDelegationsPerRun: 10,
      maxCumulativeTimeoutSecs: 20,
      windowMs: 5_000,
      now: () => clock,
    })
    const res1 = durationTracker.tryReserve()
    expect(res1.reserved).toBe(true)
    expect(res1.snapshot.inFlightDelegations).toBe(1)
    durationTracker.releaseReservation()
    expect(durationTracker.snapshot().inFlightDelegations).toBe(0)

    // 累计耗时达到 20s 触发耗时上限熔断
    const res2 = durationTracker.tryReserve()
    expect(res2.reserved).toBe(true)
    durationTracker.finalizeReservation(20.5)
    const snap = durationTracker.snapshot()
    expect(snap.exhausted).toBe(true)
    expect(snap.exhaustedReason).toContain("本轮累计子智能体耗时已达上限")
    expect(durationTracker.tryReserve().reserved).toBe(false)

    // 滑动窗口过期后恢复
    clock += 5_001
    expect(durationTracker.snapshot().exhausted).toBe(false)
  })

  it("getOrCreateSharedProjectSubagentState 支持 null 默认键、LRU 刷新与超过 16 池淘汰最旧项目", () => {
    const nullPool1 = getOrCreateSharedProjectSubagentState(null)
    const nullPool2 = getOrCreateSharedProjectSubagentState("  __default__  ")
    expect(nullPool1).toBe(nullPool2)

    const prefix = `D:/Books/PoolEvict-${Math.random().toString(36).slice(2)}`
    const first = getOrCreateSharedProjectSubagentState(`${prefix}/p0`)
    for (let i = 1; i <= 18; i += 1) {
      getOrCreateSharedProjectSubagentState(`${prefix}/p${i}`)
    }
    // 超过 MAX_SHARED_PROJECT_POOLS (16) 后 p0 已被淘汰，再次获取将创建新实例
    const recreated = getOrCreateSharedProjectSubagentState(`${prefix}/p0`)
    expect(recreated).not.toBe(first)
  })
})
