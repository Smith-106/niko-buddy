// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-job-hub.spec — 主控总管家纯内存长作业桥单测。
 * 覆盖：启动/进度更新/完成、项目路径隔离、取消中止、失败落错、订阅通知、reset 清理与 30 条上限淘汰。
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  cancelStewardJob,
  getStewardJob,
  listStewardJobs,
  resetStewardJobs,
  startStewardJob,
  subscribeStewardJobs,
} from "./main-control-job-hub"

afterEach(() => {
  resetStewardJobs()
})

describe("main-control-job-hub", () => {
  it("记录作业启动、进度推进、targetView 与完成结果，并按项目路径隔离列表", async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeStewardJobs(listener)
    try {
      const started = startStewardJob({
        kind: "book_optimization",
        projectPath: "C:\\books\\alpha",
        title: "整书优化批次",
        targetView: "reviewCenter",
        progressTotal: 10,
        progressLabel: "初始化",
        run: async ({ updateProgress }) => {
          updateProgress({ progressCurrent: 5, progressLabel: "第 5 章返修中" })
          return { summary: "全部达标", result: { passed: 10 } }
        },
      })

      expect(started.status).toBe("running")
      expect(started.targetView).toBe("reviewCenter")

      await vi.waitFor(() => {
        expect(getStewardJob(started.id)?.status).toBe("done")
      })

      const finalJob = getStewardJob(started.id)
      expect(finalJob?.progressCurrent).toBe(10)
      expect(finalJob?.summary).toBe("全部达标")
      expect(finalJob?.result).toEqual({ passed: 10 })
      expect(listener).toHaveBeenCalled()

      // 同路径不同斜杠可查到，其他项目隔离
      expect(listStewardJobs("C:/books/alpha")).toHaveLength(1)
      expect(listStewardJobs("C:/books/beta")).toHaveLength(0)
    } finally {
      unsubscribe()
    }
  })

  it("cancelStewardJob 触发 AbortSignal 并将作业置为 cancelled", async () => {
    let aborted = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const job = startStewardJob({
      kind: "snapshot_scan",
      projectPath: "/proj/cancel",
      title: "扫描任务",
      run: async ({ signal }) => {
        signal.addEventListener("abort", () => {
          aborted = true
          release()
        })
        await gate
        return { summary: "不应写入完成摘要" }
      },
    })

    // 等待异步 run 回调注册 abort 监听器后再执行取消
    await Promise.resolve()
    const cancelled = cancelStewardJob(job.id)
    expect(cancelled?.status).toBe("cancelled")
    expect(aborted).toBe(true)
    await Promise.resolve()
    expect(getStewardJob(job.id)?.status).toBe("cancelled")
  })

  it("run 抛错时落为 error 状态并记录错误原因", async () => {
    const job = startStewardJob({
      kind: "story_simulation",
      projectPath: "/proj/err",
      title: "推演失败测试",
      run: async () => {
        throw new Error("llm timeout")
      },
    })

    await vi.waitFor(() => {
      expect(getStewardJob(job.id)?.status).toBe("error")
    })
    expect(getStewardJob(job.id)?.error).toContain("llm timeout")
  })

  it("resetStewardJobs 中止在途任务并清空全部记录，且总记录数受 30 条上限保护", async () => {
    for (let i = 0; i < 35; i += 1) {
      startStewardJob({
        kind: "book_analysis",
        projectPath: "/proj/cap",
        title: `任务 ${i}`,
        run: async () => ({ summary: `ok-${i}` }),
      })
    }

    await vi.waitFor(() => {
      const done = listStewardJobs("/proj/cap").filter((j) => j.status === "done")
      expect(done.length).toBeGreaterThan(0)
    })
    // 再启动 1 条触发 pruneOverflowJobs
    startStewardJob({
      kind: "book_analysis",
      projectPath: "/proj/cap",
      title: "触发淘汰",
      run: async () => ({ summary: "ok" }),
    })
    expect(listStewardJobs("/proj/cap").length).toBeLessThanOrEqual(30)

    resetStewardJobs()
    expect(listStewardJobs("/proj/cap")).toHaveLength(0)
  })
})
