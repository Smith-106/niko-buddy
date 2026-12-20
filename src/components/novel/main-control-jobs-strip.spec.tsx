// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-jobs-strip.spec — 主控总管家后台长作业条 UI 全分支确定性测试。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import {
  resetStewardJobs,
  startStewardJob,
} from "@/lib/novel/control-plane/main-control-job-hub"
import { MainControlJobsStrip } from "./main-control-jobs-strip"

expect.extend(jestDomMatchers)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && "count" in params ? `${key}:${String(params.count)}` : key,
  }),
}))

vi.mock("@/lib/novel/control-plane", async () => {
  const hub = await vi.importActual<typeof import("@/lib/novel/control-plane/main-control-job-hub")>(
    "@/lib/novel/control-plane/main-control-job-hub",
  )
  return {
    cancelStewardJob: hub.cancelStewardJob,
    listStewardJobs: hub.listStewardJobs,
    subscribeStewardJobs: hub.subscribeStewardJobs,
  }
})

beforeEach(() => {
  resetStewardJobs()
})

afterEach(() => {
  cleanup()
  resetStewardJobs()
})

describe("MainControlJobsStrip", () => {
  it("空项目路径或无作业时返回 null，并在切换项目与清空作业时响应式更新", () => {
    const { container, rerender } = render(<MainControlJobsStrip projectPath="" />)
    expect(container.firstChild).toBeNull()

    rerender(<MainControlJobsStrip projectPath="/proj-empty" />)
    expect(container.firstChild).toBeNull()

    let releaseA!: () => void
    const jobA = startStewardJob({
      kind: "book_optimization",
      projectPath: "/proj-a",
      title: "项目 A 作业",
      targetView: "reviewCenter",
      progressTotal: 10,
      run: async () => {
        await new Promise<void>((resolve) => {
          releaseA = resolve
        })
        return { summary: "ok" }
      },
    })

    rerender(<MainControlJobsStrip projectPath="/proj-a" />)
    expect(screen.getByTestId("main-control-jobs-strip")).toBeInTheDocument()
    expect(screen.getByTestId(`main-control-job-${jobA.id}`)).toBeInTheDocument()

    // 切回空路径后清空展示
    rerender(<MainControlJobsStrip projectPath="" />)
    expect(container.firstChild).toBeNull()

    // 切回 /proj-a 后再通过 resetStewardJobs 清空全部作业
    rerender(<MainControlJobsStrip projectPath="/proj-a" />)
    expect(screen.getByTestId("main-control-jobs-strip")).toBeInTheDocument()
    act(() => {
      resetStewardJobs("/proj-a")
    })
    expect(container.firstChild).toBeNull()
    releaseA?.()
  })

  it("完整覆盖 running / done / error / cancelled 四态、有无 progressTotal、空 progressLabel、跳转视图与取消按钮", async () => {
    const onOpenView = vi.fn()
    let releaseRunningWithTotal!: () => void
    let updateRunningWithTotal!: (patch: { progressCurrent?: number; progressLabel?: string }) => void
    let releaseRunningNoTotal!: () => void

    const runningWithTotal = startStewardJob({
      kind: "book_optimization",
      projectPath: "/proj-states",
      title: "整书返修中",
      targetView: "reviewCenter",
      progressTotal: 10,
      progressLabel: "第 3 章",
      run: async ({ updateProgress }) => {
        updateRunningWithTotal = updateProgress
        await new Promise<void>((resolve) => {
          releaseRunningWithTotal = resolve
        })
        return { summary: "完成" }
      },
    })

    const runningNoTotal = startStewardJob({
      kind: "snapshot_scan",
      projectPath: "/proj-states",
      title: "无总数扫库",
      progressTotal: 0,
      progressLabel: "",
      run: async () => {
        await new Promise<void>((resolve) => {
          releaseRunningNoTotal = resolve
        })
        return { summary: "ok" }
      },
    })

    const doneNoTotal = startStewardJob({
      kind: "book_analysis",
      projectPath: "/proj-states",
      title: "无总数已完成",
      targetView: "bookAnalysis",
      progressTotal: 0,
      run: async () => ({ summary: "done" }),
    })

    const failedJob = startStewardJob({
      kind: "story_simulation",
      projectPath: "/proj-states",
      title: "推演失败任务",
      run: async () => {
        throw new Error("模型配额不足")
      },
    })

    render(<MainControlJobsStrip projectPath="/proj-states" onOpenView={onOpenView} />)

    await waitFor(() => {
      expect(screen.getByTestId(`main-control-job-${doneNoTotal.id}`)).toHaveTextContent("100%")
      expect(screen.getByTestId(`main-control-job-${failedJob.id}`)).toHaveTextContent("模型配额不足")
    })

    // running 且 progressTotal > 0：进度超上限时钳制为 100%
    await waitFor(() => expect(typeof updateRunningWithTotal).toBe("function"))
    act(() => {
      updateRunningWithTotal({ progressCurrent: 15, progressLabel: "收尾中" })
    })
    const runningCard = screen.getByTestId(`main-control-job-${runningWithTotal.id}`)
    expect(runningCard).toHaveTextContent("100%")
    expect(runningCard).toHaveTextContent("收尾中")

    // running 且 progressTotal === 0 -> 0%，无 targetView 不渲染跳转按钮
    const noTotalCard = screen.getByTestId(`main-control-job-${runningNoTotal.id}`)
    expect(noTotalCard).toHaveTextContent("0%")
    expect(screen.queryByTestId(`main-control-job-open-${runningNoTotal.id}`)).toBeNull()

    // 有 targetView + onOpenView 时渲染跳转按钮并触发回调
    fireEvent.click(screen.getByTestId(`main-control-job-open-${runningWithTotal.id}`))
    expect(onOpenView).toHaveBeenCalledWith("reviewCenter")

    // 非 running 任务不渲染取消按钮
    expect(screen.queryByTestId(`main-control-job-cancel-${doneNoTotal.id}`)).toBeNull()
    expect(screen.queryByTestId(`main-control-job-cancel-${failedJob.id}`)).toBeNull()

    // 点击取消按钮：running -> cancelled，取消按钮消失且展示“已取消”
    fireEvent.click(screen.getByTestId(`main-control-job-cancel-${runningWithTotal.id}`))
    await waitFor(() => {
      expect(screen.queryByTestId(`main-control-job-cancel-${runningWithTotal.id}`)).toBeNull()
      expect(screen.getByTestId(`main-control-job-${runningWithTotal.id}`)).toHaveTextContent("已取消")
    })

    releaseRunningWithTotal?.()
    releaseRunningNoTotal?.()
  })

  it("未传 onOpenView 时隐藏跳转按钮，且超过 4 条作业时仅展示前 4 条并显示真实总数", async () => {
    for (let i = 1; i <= 5; i += 1) {
      startStewardJob({
        kind: "book_analysis",
        projectPath: "/proj-many",
        title: `批处理任务 ${i}`,
        targetView: "reviewCenter",
        progressTotal: 10,
        run: async () => ({ summary: `ok-${i}` }),
      })
    }

    render(<MainControlJobsStrip projectPath="/proj-many" />)

    await waitFor(() => {
      expect(screen.getByText("mainControl.stewardJobsTitle:5")).toBeInTheDocument()
    })

    const strip = screen.getByTestId("main-control-jobs-strip")
    const renderedCards = strip.querySelectorAll('[data-testid^="main-control-job-steward-job-"]')
    expect(renderedCards).toHaveLength(4)
    expect(strip.querySelectorAll('[data-testid^="main-control-job-open-"]')).toHaveLength(0)
  })
})
