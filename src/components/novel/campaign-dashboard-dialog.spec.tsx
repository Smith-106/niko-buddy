/** @vitest-environment jsdom */
import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { CampaignDashboardDialog } from "./campaign-dashboard-dialog"
import type { CampaignChapterResult, CampaignReport, CampaignRunOptions, ChapterDraft } from "@/lib/novel/control-plane"

function withReviewedBody<T extends CampaignChapterResult>(chapter: T) {
  return {
    ...chapter,
    reviewedBodySha256: createHash("sha256").update(JSON.stringify([chapter.chapterNumber, chapter.content])).digest("hex"),
  }
}

const mocks = vi.hoisted(() => ({
  projectPath: "/mock/project",
  projectNull: false,
  getNextChapterNumber: vi.fn(async (_path?: string) => 5),
  runAutonomousDraftCampaign: vi.fn(async (_options?: CampaignRunOptions): Promise<CampaignReport> => ({
    projectPath: "/mock/project",
    startChapter: 5,
    endChapter: 6,
    totalChapters: 2,
    completedChapters: 2,
    totalWords: 5200,
    startTime: new Date().toISOString(),
    endTime: new Date().toISOString(),
    results: [
      {
        chapterNumber: 5,
        title: "第五章 风暴前夕",
        content: "暴风雨在天边聚集，雷光撕裂黑夜。",
        taskBrief: "起草第5章",
        draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
        wordCount: 2600,
        status: "ready" as CampaignChapterResult["status"],
        reviewResults: [],
        revised: false,
      },
      {
        chapterNumber: 6,
        title: "第六章 破晓之战",
        content: "曙光初现，战鼓雷鸣。",
        taskBrief: "起草第6章",
        draftContent: "曙光初现，战鼓雷鸣。",
        wordCount: 2600,
        status: "ready" as CampaignChapterResult["status"],
        reviewResults: [],
        revised: false,
      },
    ],
    summary: {
      allPassed: true,
      readyCount: 2,
      failedCount: 0,
    },
  })),
  batchAcceptCampaignDrafts: vi.fn(async (_path?: string, _results?: any[], _options?: any) => ({
    acceptedCount: 2,
    ingestedCount: 2,
    chapterPaths: ["/mock/project/wiki/chapters/chapter-005.md", "/mock/project/wiki/chapters/chapter-006.md"],
  })),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
  invalidateChapterCache: vi.fn(),
  bumpDataVersion: vi.fn(),
  setFileTree: vi.fn(),
  listChapterDrafts: vi.fn(async () => [] as ChapterDraft[]),
  acceptChapterDraft: vi.fn(async () => ({ formalChapterPath: "/mock/project/wiki/chapters/chapter-005.md" })),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: unknown) => unknown) =>
      selector({
        project: mocks.projectNull ? null : { path: mocks.projectPath },
        llmConfig: { provider: "mock", model: "gpt-4o" },
        novelConfig: { chapterTargetChars: 2500 },
        setFileTree: mocks.setFileTree,
        bumpDataVersion: mocks.bumpDataVersion,
      }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: vi.fn(async () => []),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: {
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
    error: mocks.toastError,
  },
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    getNextChapterNumber: mocks.getNextChapterNumber,
    invalidateChapterCache: mocks.invalidateChapterCache,
    listChapterDrafts: mocks.listChapterDrafts,
    acceptChapterDraft: mocks.acceptChapterDraft,
    acceptChapterDraftWithLifecycle: mocks.acceptChapterDraft,
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    runAutonomousDraftCampaign: mocks.runAutonomousDraftCampaign,
    batchAcceptCampaignDrafts: mocks.batchAcceptCampaignDrafts,
  }
})

describe("CampaignDashboardDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getNextChapterNumber.mockResolvedValue(5)
    mocks.runAutonomousDraftCampaign.mockImplementation(async (options: any) => {
      const results = [
        {
          chapterNumber: 5,
          title: "第五章 风暴前夕",
          content: "暴风雨在天边聚集，雷光撕裂黑夜。",
          taskBrief: "起草第5章",
          draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
        {
          chapterNumber: 6,
          title: "第六章 破晓之战",
          content: "曙光初现，战鼓雷鸣。",
          taskBrief: "起草第6章",
          draftContent: "曙光初现，战鼓雷鸣。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
      ].map(withReviewedBody)
      options?.onChapterComplete?.(5, results[0])
      options?.onChapterComplete?.(6, results[1])
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 6,
        totalChapters: 2,
        completedChapters: 2,
        totalWords: 5200,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results,
        summary: {
          allPassed: true,
          readyCount: 2,
          failedCount: 0,
        },
      }
    })
    mocks.batchAcceptCampaignDrafts.mockResolvedValue({
      acceptedCount: 2,
      ingestedCount: 2,
      chapterPaths: ["/mock/project/wiki/chapters/chapter-005.md", "/mock/project/wiki/chapters/chapter-006.md"],
    })
  })
  afterEach(() => {
    cleanup()
  })
  afterEach(() => {
    cleanup()
  })

  it("正确渲染战役调度工作台基础配置", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)

    expect(screen.getByText(/长程战役调度工作台/)).toBeDefined()
    expect(screen.getByText("启动战役")).toBeDefined()
    expect(screen.getByText("验收后自动同步设定记忆")).toBeDefined()

    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalledWith("/mock/project")
    })
  })

  it("点击启动战役能够推进批量生成并显示章节结果卡片", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)

    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })

    const startBtn = screen.getByRole("button", { name: "启动战役" })
    fireEvent.click(startBtn)

    await waitFor(() => {
      expect(mocks.runAutonomousDraftCampaign).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: "/mock/project",
          startChapter: 5,
        }),
      )
    })

    await waitFor(() => {
      expect(screen.getByText("第五章 风暴前夕")).toBeDefined()
      expect(screen.getByText("第六章 破晓之战")).toBeDefined()
      expect(screen.getByText(/批量验收并写入正文 \(2\)/)).toBeDefined()
    })
  })

  it("支持批量验收就绪章节并原子落盘", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)

    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })

    // 先启动生成结果
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))

    await waitFor(() => {
      expect(screen.getByText(/批量验收并写入正文 \(2\)/)).toBeDefined()
    })

    const acceptBtn = screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })
    fireEvent.click(acceptBtn)

    await waitFor(() => {
      expect(mocks.batchAcceptCampaignDrafts).toHaveBeenCalled()
      expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("批量验收完成"))
    })
  })
})

describe("CampaignDashboardDialog 增补：未覆盖分支收敛", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getNextChapterNumber.mockResolvedValue(5)
    mocks.runAutonomousDraftCampaign.mockImplementation(async (options: any) => {
      const results = [
        {
          chapterNumber: 5,
          title: "第五章 风暴前夕",
          content: "暴风雨在天边聚集，雷光撕裂黑夜。",
          taskBrief: "起草第5章",
          draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
        {
          chapterNumber: 6,
          title: "第六章 破晓之战",
          content: "曙光初现，战鼓雷鸣。",
          taskBrief: "起草第6章",
          draftContent: "曙光初现，战鼓雷鸣。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
      ].map(withReviewedBody)
      options?.onChapterComplete?.(5, results[0])
      options?.onChapterComplete?.(6, results[1])
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 6,
        totalChapters: 2,
        completedChapters: 2,
        totalWords: 5200,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results,
        summary: { allPassed: true, readyCount: 2, failedCount: 0 },
      }
    })
    mocks.batchAcceptCampaignDrafts.mockResolvedValue({
      acceptedCount: 2,
      ingestedCount: 2,
      chapterPaths: ["/mock/project/wiki/chapters/chapter-005.md", "/mock/project/wiki/chapters/chapter-006.md"],
    })
  })
  afterEach(() => {
    cleanup()
  })

  const readyResults = () => [
    {
      chapterNumber: 5,
      title: "第五章 风暴前夕",
      content: "暴风雨在天边聚集，雷光撕裂黑夜。",
      taskBrief: "起草第5章",
      draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
      wordCount: 2600,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
    },
    {
      chapterNumber: 6,
      title: "第六章 破晓之战",
      content: "曙光初现，战鼓雷鸣。",
      taskBrief: "起草第6章",
      draftContent: "曙光初现，战鼓雷鸣。",
      wordCount: 2600,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
    },
  ].map(withReviewedBody)

  it("open=false 时不探测章节号（守卫早退）", async () => {
    render(<CampaignDashboardDialog open={false} onOpenChange={vi.fn()} />)
    await new Promise((r) => setTimeout(r, 50))
    expect(mocks.getNextChapterNumber).not.toHaveBeenCalled()
  })

  it("章节号探测返回非正数：不回填起始章节", async () => {
    mocks.getNextChapterNumber.mockResolvedValueOnce(0)
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalledWith("/mock/project")
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getByText(/长程战役调度工作台/)).toBeDefined()
  })

  it("章节号探测失败：console.error 且面板不受影响", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      mocks.getNextChapterNumber.mockRejectedValueOnce(new Error("ipc 断开"))
      render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => {
        expect(errSpy).toHaveBeenCalledWith(
          "[Campaign] detect next chapter failed:",
          expect.anything(),
        )
      })
      expect(screen.getByText("启动战役")).toBeDefined()
    } finally {
      errSpy.mockRestore()
    }
  })

  it("运行中重复点击启动：第二次直接返回（防重入）", async () => {
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(() => new Promise(() => {}))
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(mocks.runAutonomousDraftCampaign).toHaveBeenCalledTimes(1)
    })
    // 终止按钮出现证明正在跑；此时启动按钮已卸载，run 只调过一次
    expect(screen.getByRole("button", { name: "终止战役" })).toBeDefined()
    expect(mocks.runAutonomousDraftCampaign).toHaveBeenCalledTimes(1)
  })

  it("onChapterStart / onProgress 回调驱动进度文案", async () => {
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options: any) => {
      options?.onChapterStart?.(5, 1, 2)
      options?.onProgress?.({ message: "自定义进度：检索世界观" })
      options?.onChapterComplete?.(5, readyResults()[0])
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 5,
        totalChapters: 1,
        completedChapters: 1,
        totalWords: 2600,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [readyResults()[0]],
        summary: { allPassed: true, readyCount: 1, failedCount: 0 },
      }
    })
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText("自定义进度：检索世界观")).toBeDefined()
    })
  })

  it("同章重复完成：原地更新而不是追加第二张卡片", async () => {
    const [r5] = readyResults()
    const updated = { ...r5, title: "第五章 风暴前夕（修订版）" }
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options: any) => {
      options?.onChapterComplete?.(5, r5)
      options?.onChapterComplete?.(5, updated)
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 5,
        totalChapters: 1,
        completedChapters: 1,
        totalWords: 2600,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [updated],
        summary: { allPassed: true, readyCount: 1, failedCount: 0 },
      }
    })
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText("第五章 风暴前夕（修订版）")).toBeDefined()
    })
    expect(screen.queryByText("第五章 风暴前夕", { exact: true })).toBeNull()
  })
})

describe("CampaignDashboardDialog 增补2：巡航 / 中止 / 验收边界", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getNextChapterNumber.mockResolvedValue(5)
    mocks.runAutonomousDraftCampaign.mockImplementation(async (options: any) => {
      const results = [
        {
          chapterNumber: 5,
          title: "第五章 风暴前夕",
          content: "暴风雨在天边聚集，雷光撕裂黑夜。",
          taskBrief: "起草第5章",
          draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
        {
          chapterNumber: 6,
          title: "第六章 破晓之战",
          content: "曙光初现，战鼓雷鸣。",
          taskBrief: "起草第6章",
          draftContent: "曙光初现，战鼓雷鸣。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
      ].map(withReviewedBody)
      options?.onChapterComplete?.(5, results[0])
      options?.onChapterComplete?.(6, results[1])
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 6,
        totalChapters: 2,
        completedChapters: 2,
        totalWords: 5200,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results,
        summary: { allPassed: true, readyCount: 2, failedCount: 0 },
      }
    })
    mocks.batchAcceptCampaignDrafts.mockResolvedValue({
      acceptedCount: 2,
      ingestedCount: 2,
      chapterPaths: ["/mock/project/wiki/chapters/chapter-005.md", "/mock/project/wiki/chapters/chapter-006.md"],
    })
  })
  afterEach(() => {
    cleanup()
  })

  const readyResults = () => [
    {
      chapterNumber: 5,
      title: "第五章 风暴前夕",
      content: "暴风雨在天边聚集，雷光撕裂黑夜。",
      taskBrief: "起草第5章",
      draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
      wordCount: 2600,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
    },
  ].map(withReviewedBody)

  it.each([false, true])("巡航落盘和已验证摄取分开计数（autoIngested=%s）", async (autoIngested) => {
    const auto = { ...readyResults()[0], autoAccepted: true, autoIngested }
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async () => ({
      projectPath: "/mock/project",
      startChapter: 5,
      endChapter: 5,
      totalChapters: 1,
      completedChapters: 1,
      totalWords: 2600,
      startTime: new Date().toISOString(),
      endTime: new Date().toISOString(),
      results: [auto],
      summary: { allPassed: true, readyCount: 1, failedCount: 0 },
    }))
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByText(/开启全自动巡航推进/))
    fireEvent.click(screen.getByTestId("campaign-cruise-confirm-auto-accept"))
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(mocks.runAutonomousDraftCampaign).toHaveBeenCalledWith(
        expect.objectContaining({ cruiseMode: true, confirmAutoAccept: true }),
      )
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        `全自动巡航完成！自动落盘 1 章，已验证事实库摄取 ${Number(autoIngested)} 章`,
      )
    })
  })

  it("巡航后刷新文件树失败：warn 但不影响成功文案", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { listDirectory } = await import("@/commands/fs")
    vi.mocked(listDirectory).mockRejectedValueOnce(new Error("ls 失败"))
    try {
      const auto = { ...readyResults()[0], autoAccepted: true }
      mocks.runAutonomousDraftCampaign.mockImplementationOnce(async () => ({
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 5,
        totalChapters: 1,
        completedChapters: 1,
        totalWords: 2600,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [auto],
        summary: { allPassed: true, readyCount: 1, failedCount: 0 },
      }))
      render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => {
        expect(mocks.getNextChapterNumber).toHaveBeenCalled()
      })
      fireEvent.click(screen.getByText(/开启全自动巡航推进/))
      fireEvent.click(screen.getByTestId("campaign-cruise-confirm-auto-accept"))
      fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
      await waitFor(() => {
        expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("全自动巡航完成"))
      })
      expect(warnSpy).toHaveBeenCalledWith("巡航落盘后刷新文件树异常:", expect.anything())
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("Draft-first 二次确认：cruiseMode 默认 false；勾选后展示二次确认框；未二次确认仅传 confirmAutoAccept: false，取消巡航或关闭弹窗自动复位", async () => {
    const { rerender } = render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })

    // 1. cruiseMode 默认 false，二次确认框不显示
    const cruiseCheckbox = screen.getByText(/开启全自动巡航推进/).closest("label")!.querySelector("input") as HTMLInputElement
    expect(cruiseCheckbox.checked).toBe(false)
    expect(screen.queryByTestId("campaign-cruise-confirm-auto-accept")).toBeNull()

    // 2. 勾选 cruiseMode 后暴露二次确认框（默认未勾选），直接启动时传 confirmAutoAccept: false
    fireEvent.click(cruiseCheckbox)
    const confirmCheckbox = screen.getByTestId("campaign-cruise-confirm-auto-accept") as HTMLInputElement
    expect(confirmCheckbox.checked).toBe(false)
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(mocks.runAutonomousDraftCampaign).toHaveBeenCalledWith(
        expect.objectContaining({ cruiseMode: true, confirmAutoAccept: false }),
      )
    })
    expect(mocks.toastInfo).toHaveBeenCalledWith(expect.stringContaining("未勾选二次确认"))

    // 3. 勾选二次确认后再取消 cruiseMode -> 二次确认复位为 false
    fireEvent.click(confirmCheckbox)
    expect(confirmCheckbox.checked).toBe(true)
    fireEvent.click(cruiseCheckbox)
    expect(screen.queryByTestId("campaign-cruise-confirm-auto-accept")).toBeNull()
    fireEvent.click(cruiseCheckbox)
    const reappearedConfirm = screen.getByTestId("campaign-cruise-confirm-auto-accept") as HTMLInputElement
    expect(reappearedConfirm.checked).toBe(false)

    // 4. 勾选二次确认后关闭弹窗再重新打开 -> 二次确认复位为 false
    fireEvent.click(reappearedConfirm)
    expect(reappearedConfirm.checked).toBe(true)
    rerender(<CampaignDashboardDialog open={false} onOpenChange={vi.fn()} />)
    rerender(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    const afterReopenConfirm = screen.getByTestId("campaign-cruise-confirm-auto-accept") as HTMLInputElement
    expect(afterReopenConfirm.checked).toBe(false)
  })

  it("战役抛错：toast.error 带原因", async () => {
    mocks.runAutonomousDraftCampaign.mockRejectedValueOnce(new Error("模型炸了"))
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("模型炸了"))
    })
  })

  it("用户终止战役：abort 后拒绝走 info 通道而非 error", async () => {
    let rejectRun!: (e: Error) => void
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRun = reject
        }),
    )
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "终止战役" })).toBeDefined()
    })
    fireEvent.click(screen.getByRole("button", { name: "终止战役" }))
    rejectRun(new Error("aborted"))
    await waitFor(() => {
      expect(mocks.toastInfo).toHaveBeenCalledWith("战役推进已被用户终止")
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("报告就绪为 0 但面板有就绪卡：禁止验收", async () => {
    const [r5] = readyResults()
    const blocked = { ...r5, status: "blocked" as const }
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options?: any) => {
      options?.onChapterComplete?.(5, r5)
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 5,
        totalChapters: 1,
        completedChapters: 1,
        totalWords: 2600,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [blocked],
        summary: { allPassed: false, readyCount: 0, failedCount: 0 },
      }
    })
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled())
    expect(screen.getByRole("button", { name: /批量验收并写入正文 \(0\)/ })).toHaveProperty("disabled", true)
    expect(mocks.batchAcceptCampaignDrafts).not.toHaveBeenCalled()
  })

  it("只提交带凭证且未自动落盘的就绪章节，正式落盘为 0 时提示而非报成功", async () => {
    const [candidate] = readyResults()
    const other = withReviewedBody({ ...candidate, chapterNumber: 6 })
    const results = [
      candidate,
      { ...other, autoAccepted: true },
      { ...other, chapterNumber: 7, reviewedBodySha256: undefined },
    ]
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options?: CampaignRunOptions) => {
      for (const chapter of results) options?.onChapterComplete?.(chapter.chapterNumber, chapter)
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 7,
        totalChapters: 3,
        completedChapters: 3,
        totalWords: 7800,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results,
        summary: { allPassed: true, readyCount: 3, failedCount: 0 },
      }
    })
    mocks.batchAcceptCampaignDrafts.mockResolvedValueOnce({ acceptedCount: 0, ingestedCount: 0, chapterPaths: [] })

    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    const accept = await screen.findByRole("button", { name: /批量验收并写入正文 \(1\)/ })
    await waitFor(() => expect(accept).toHaveProperty("disabled", false))
    mocks.toastSuccess.mockClear()
    fireEvent.click(accept)

    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith("批量验收未落盘任何章节"))
    expect(mocks.batchAcceptCampaignDrafts).toHaveBeenCalledWith("/mock/project", [candidate], expect.anything())
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(screen.queryByText(/已成功验收写入/)).toBeNull()
  })

  it("批量验收透传 onProgress：落盘进度文案可观测", async () => {
    mocks.batchAcceptCampaignDrafts.mockImplementationOnce(
      async (_path?: string, _results?: any[], options?: any) => {
        options?.onProgress?.(1, 2, "a/b/c.md")
        return { acceptedCount: 2, ingestedCount: 2, chapterPaths: ["x", "y"] }
      },
    )
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeDefined()
    })
    fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
    await waitFor(() => {
      expect(screen.getByText("正在落盘: 第 1/2 篇 (c.md)")).toBeDefined()
    })
  })

  it("验收后刷新文件树失败：warn 但成功横幅照常", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { listDirectory } = await import("@/commands/fs")
    vi.mocked(listDirectory).mockRejectedValueOnce(new Error("tree 失败"))
    try {
      render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => {
        expect(mocks.getNextChapterNumber).toHaveBeenCalled()
      })
      fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeDefined()
      })
      fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
      await waitFor(() => {
        expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("批量验收完成"))
      })
      expect(warnSpy).toHaveBeenCalledWith("刷新文件树失败:", expect.anything())
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("批量验收失败：toast.error 带原因", async () => {
    mocks.batchAcceptCampaignDrafts.mockRejectedValueOnce(new Error("落盘 IO 错"))
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeDefined()
    })
    fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("落盘 IO 错"))
    })
  })
})

describe("CampaignDashboardDialog 增补3：输入 / 开关 / 展开 / 关闭", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getNextChapterNumber.mockResolvedValue(5)
    mocks.runAutonomousDraftCampaign.mockImplementation(async (options: any) => {
      const results = [
        {
          chapterNumber: 5,
          title: "第五章 风暴前夕",
          content: "暴风雨在天边聚集，雷光撕裂黑夜。",
          taskBrief: "起草第5章",
          draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
        {
          chapterNumber: 6,
          title: "第六章 破晓之战",
          content: "曙光初现，战鼓雷鸣。",
          taskBrief: "起草第6章",
          draftContent: "曙光初现，战鼓雷鸣。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
      ].map(withReviewedBody)
      options?.onChapterComplete?.(5, results[0])
      options?.onChapterComplete?.(6, results[1])
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 6,
        totalChapters: 2,
        completedChapters: 2,
        totalWords: 5200,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results,
        summary: { allPassed: true, readyCount: 2, failedCount: 0 },
      }
    })
    mocks.batchAcceptCampaignDrafts.mockResolvedValue({
      acceptedCount: 2,
      ingestedCount: 2,
      chapterPaths: ["/mock/project/wiki/chapters/chapter-005.md", "/mock/project/wiki/chapters/chapter-006.md"],
    })
  })
  afterEach(() => {
    cleanup()
  })

  it("验收中重复点击：第二次直接返回（防重入）", async () => {
    let resolveAccept!: (v: { acceptedCount: number; ingestedCount: number; chapterPaths: string[] }) => void
    mocks.batchAcceptCampaignDrafts.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAccept = resolve as (v: {
            acceptedCount: number
            ingestedCount: number
            chapterPaths: string[]
          }) => void
        }),
    )
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeDefined()
    })
    const acceptBtn = screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })
    fireEvent.click(acceptBtn)
    fireEvent.click(acceptBtn)
    expect(mocks.batchAcceptCampaignDrafts).toHaveBeenCalledTimes(1)
    resolveAccept({ acceptedCount: 2, ingestedCount: 2, chapterPaths: [] })
    await waitFor(() => {
      expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("批量验收完成"))
    })
  })

  it("起始章节 / 连写章数输入：改值后空态提示同步", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    const startInput = (await screen.findByDisplayValue("5")) as HTMLInputElement
    fireEvent.change(startInput, { target: { value: "7" } })
    const countInput = screen.getByDisplayValue("3") as HTMLInputElement
    fireEvent.change(countInput, { target: { value: "2" } })
    await waitFor(() => {
      expect(screen.getByText(/第 7 至 8 章/)).toBeDefined()
    })
  })

  it("关闭自动摄取开关：验收透传 autoIngest=false", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByText("验收后自动同步设定记忆"))
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeDefined()
    })
    fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
    await waitFor(() => {
      expect(mocks.batchAcceptCampaignDrafts).toHaveBeenCalledWith(
        "/mock/project",
        expect.anything(),
        expect.objectContaining({ autoIngest: false }),
      )
    })
  })

  it("展开章节详情：正文选段可观测；关闭按钮回传 false", async () => {
    const onOpenChange = vi.fn()
    render(<CampaignDashboardDialog open={true} onOpenChange={onOpenChange} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText("第五章 风暴前夕")).toBeDefined()
    })
    fireEvent.click(screen.getByRole("button", { name: "展开第 5 章详情" }))
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "第 5 章详情" })).toBeDefined()
    })
    expect(screen.getByRole("region", { name: "第 5 章详情" }).textContent).toContain(
      "暴风雨在天边聚集",
    )
    fireEvent.click(screen.getAllByRole("button", { name: "关闭" })[0])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe("CampaignDashboardDialog 增补4：分支缺口收敛（77-branch 冲刺）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.projectNull = false
    mocks.getNextChapterNumber.mockResolvedValue(5)
    mocks.runAutonomousDraftCampaign.mockImplementation(async (options: any) => {
      const results = [
        {
          chapterNumber: 5,
          title: "第五章 风暴前夕",
          content: "暴风雨在天边聚集，雷光撕裂黑夜。",
          taskBrief: "起草第5章",
          draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
        {
          chapterNumber: 6,
          title: "第六章 破晓之战",
          content: "曙光初现，战鼓雷鸣。",
          taskBrief: "起草第6章",
          draftContent: "曙光初现，战鼓雷鸣。",
          wordCount: 2600,
          status: "ready" as const,
          reviewResults: [],
          revised: false,
        },
      ].map(withReviewedBody)
      options?.onChapterComplete?.(5, results[0])
      options?.onChapterComplete?.(6, results[1])
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 6,
        totalChapters: 2,
        completedChapters: 2,
        totalWords: 5200,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results,
        summary: { allPassed: true, readyCount: 2, failedCount: 0 },
      }
    })
    mocks.batchAcceptCampaignDrafts.mockResolvedValue({
      acceptedCount: 2,
      ingestedCount: 2,
      chapterPaths: ["/mock/project/wiki/chapters/chapter-005.md", "/mock/project/wiki/chapters/chapter-006.md"],
    })
  })
  afterEach(() => {
    cleanup()
  })

  it("卸载后探测拒绝：cancelled 守卫吞掉迟到错误（L86）", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    let rejectDetect!: (e: Error) => void
    mocks.getNextChapterNumber.mockImplementationOnce(
      () =>
        new Promise<number>((_resolve, reject) => {
          rejectDetect = reject
        }),
    )
    try {
      const { unmount } = render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => {
        expect(mocks.getNextChapterNumber).toHaveBeenCalled()
      })
      unmount()
      rejectDetect(new Error("迟到 IPC"))
      await new Promise((r) => setTimeout(r, 50))
      expect(errSpy).not.toHaveBeenCalled()
    } finally {
      errSpy.mockRestore()
    }
  })

  it("无项目时启动守卫早退：不探测章节号也不调度战役（L95）", async () => {
    mocks.projectNull = true
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await new Promise((r) => setTimeout(r, 30))
    expect(mocks.getNextChapterNumber).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    expect(mocks.runAutonomousDraftCampaign).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "启动战役" })).toBeDefined()
  })

  it("项目中途关闭后点验收：守卫早退不落盘（L173）", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeDefined()
    })
    // 模拟用户在结果就绪后关闭了项目：store 读到 null，触发重渲染拿到新闭包
    mocks.toastSuccess.mockClear()
    mocks.projectNull = true
    fireEvent.click(screen.getByRole("button", { name: "展开第 5 章详情" }))
    expect(screen.getByRole("region", { name: "第 5 章详情" })).toBeDefined()
    fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
    expect(mocks.batchAcceptCampaignDrafts).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it("战役抛错前已有部分完成：验收走 chapterResults 兜底（L174 ?? 右）", async () => {
    const partial = withReviewedBody({
      chapterNumber: 5,
      title: "第五章 风暴前夕",
      content: "暴风雨在天边聚集，雷光撕裂黑夜。",
      taskBrief: "起草第5章",
      draftContent: "暴风雨在天边聚集，雷光撕裂黑夜。",
      wordCount: 2600,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
    })
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options: any) => {
      options?.onChapterComplete?.(5, partial)
      throw new Error("第 6 章调度崩了")
    })
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("第 6 章调度崩了"))
    })
    // campaignReport 为 null，但 chapterResults 有 1 章就绪 → 兜底可验收
    const acceptBtn = await screen.findByRole("button", { name: /批量验收并写入正文 \(1\)/ })
    fireEvent.click(acceptBtn)
    await waitFor(() => {
      expect(mocks.batchAcceptCampaignDrafts).toHaveBeenCalledWith(
        "/mock/project",
        [partial],
        expect.anything(),
      )
    })
  })

  it("验收零摄取：明确报告正式落盘数与零验证摄取", async () => {
    mocks.batchAcceptCampaignDrafts.mockResolvedValueOnce({
      acceptedCount: 2,
      ingestedCount: 0,
      chapterPaths: ["a", "b"],
    })
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeDefined()
    })
    fireEvent.click(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ }))
    await waitFor(() => {
      expect(mocks.toastSuccess).toHaveBeenCalledWith("批量验收完成！成功落盘 2 个章节，已验证事实库摄取 0 章")
    })
    expect(screen.getByText("已成功验收写入 2 章节。")).toBeDefined()
  })

  it("巡航卡片渲染：autoAccepted 章显示巡航落盘徽（L323 cons）", async () => {
    const auto = {
      chapterNumber: 5,
      title: "第五章 风暴前夕",
      content: "暴风雨在天边聚集。",
      taskBrief: "起草第5章",
      draftContent: "暴风雨在天边聚集。",
      wordCount: 1200,
      status: "ready" as const,
      autoAccepted: true,
      reviewResults: [],
      revised: false,
    }
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options: any) => {
      options?.onChapterComplete?.(5, auto)
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 5,
        totalChapters: 1,
        completedChapters: 1,
        totalWords: 1200,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [auto],
        summary: { allPassed: true, readyCount: 1, failedCount: 0 },
      }
    })
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText("巡航落盘")).toBeDefined()
    })
  })

  it("阻断/失败卡片渲染：非就绪章无就绪徽（L327 else / L332 / L337）", async () => {
    const blocked = {
      chapterNumber: 5,
      title: "第五章 卡住",
      content: "内容待定。",
      taskBrief: "起草第5章",
      draftContent: "内容待定。",
      wordCount: 100,
      status: "blocked" as const,
      reviewResults: [],
      revised: false,
    }
    const failed = {
      chapterNumber: 6,
      title: "第六章 崩了",
      content: "内容待定。",
      taskBrief: "起草第6章",
      draftContent: "内容待定。",
      wordCount: 100,
      status: "failed" as const,
      reviewResults: [],
      revised: false,
    }
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options: any) => {
      options?.onChapterComplete?.(5, blocked)
      options?.onChapterComplete?.(6, failed)
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 6,
        totalChapters: 2,
        completedChapters: 2,
        totalWords: 200,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [blocked, failed],
        summary: { allPassed: false, readyCount: 0, failedCount: 1 },
      }
    })
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText("阻断转人工")).toBeDefined()
    })
    expect(screen.getByText("失败")).toBeDefined()
    expect(screen.queryByText("就绪")).toBeNull()
  })

  it("空标题/空正文/超长正文卡片（L314 || 右 / L359 双向）", async () => {
    const empty = {
      chapterNumber: 5,
      title: "",
      content: "",
      taskBrief: "起草第5章",
      draftContent: "",
      wordCount: 0,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
    }
    const longChapter = {
      chapterNumber: 6,
      title: "第六章 长文",
      content: "甲".repeat(600),
      taskBrief: "起草第6章",
      draftContent: "甲".repeat(600),
      wordCount: 600,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
    }
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options: any) => {
      options?.onChapterComplete?.(5, empty)
      options?.onChapterComplete?.(6, longChapter)
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 6,
        totalChapters: 2,
        completedChapters: 2,
        totalWords: 600,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [empty, longChapter],
        summary: { allPassed: true, readyCount: 2, failedCount: 0 },
      }
    })
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText("正文起草")).toBeDefined()
    })
    fireEvent.click(screen.getByRole("button", { name: "展开第 5 章详情" }))
    expect(screen.getByRole("region", { name: "第 5 章详情" }).textContent).toContain("空正文")
    fireEvent.click(screen.getByRole("button", { name: "展开第 6 章详情" }))
    const longText = screen.getByRole("region", { name: "第 6 章详情" }).textContent ?? ""
    expect(longText.endsWith("...")).toBe(true)
  })

  it("已展开章节可收起（L348 cons → null）", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText("第五章 风暴前夕")).toBeDefined()
    })
    fireEvent.click(screen.getByRole("button", { name: "展开第 5 章详情" }))
    expect(screen.getByRole("region", { name: "第 5 章详情" })).toBeDefined()
    fireEvent.click(screen.getByRole("button", { name: "收起第 5 章详情" }))
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "第 5 章详情" })).toBeNull()
    })
  })

  it("起始章节输入非法时回落到 1（L238 || 右）", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    const startInput = (await screen.findByDisplayValue("5")) as HTMLInputElement
    fireEvent.change(startInput, { target: { value: "" } })
    expect(startInput.value).toBe("1")
    expect(screen.getByText(/第 1 至 3 章/)).toBeDefined()
  })

  it("连写章数输入非法时回落到 1（L250 || 右）", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.getNextChapterNumber).toHaveBeenCalled()
    })
    const countInput = screen.getByDisplayValue("3") as HTMLInputElement
    fireEvent.change(countInput, { target: { value: "abc" } })
    expect(countInput.value).toBe("1")
    expect(screen.getByText(/第 5 至 5 章/)).toBeDefined()
  })
})

describe("CampaignDashboardDialog R2-U03 / P1-01 增强", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.projectNull = false
    mocks.getNextChapterNumber.mockResolvedValue(5)
    mocks.batchAcceptCampaignDrafts.mockResolvedValue({
      acceptedCount: 1,
      ingestedCount: 1,
      chapterPaths: ["/mock/project/wiki/chapters/chapter-005.md"],
    })
  })
  afterEach(() => {
    cleanup()
  })

  it("展示 partial 截断草稿徽章，展开详情呈现 error / decisionGates / reviewResults", async () => {
    const partialChapter: CampaignChapterResult = {
      chapterNumber: 5,
      title: "第五章 半途截断",
      content: "半截正文",
      taskBrief: "起草第5章",
      draftContent: "半截正文",
      wordCount: 500,
      status: "partial",
      error: "模型输出提前中断",
      decisionGates: {
        overall: "manual_review",
        consistency: {
          status: "failed",
          verdict: "fail",
          findings: [
            {
              severity: "error",
              type: "timeline_consistency",
              message: "时间线矛盾",
              evidence: "",
              relatedMemory: "",
              suggestion: "修正时间戳",
            },
          ],
          repair_suggestions: ["修正时间戳"],
          retry_count: 1,
        },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      },
      reviewResults: [
        {
          severity: "error",
          type: "timeline_consistency",
          message: "时间线矛盾",
          evidence: "",
          relatedMemory: "",
          suggestion: "修正时间戳",
        },
      ],
      revised: false,
    }
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options?: CampaignRunOptions) => {
      options?.onChapterComplete?.(5, partialChapter)
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 5,
        totalChapters: 1,
        completedChapters: 1,
        totalWords: 500,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [partialChapter],
        summary: { allPassed: false, readyCount: 0, failedCount: 0 },
      }
    })

    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByTestId("campaign-chapter-badge-partial-5")).toBeTruthy()
    })
    fireEvent.click(screen.getByRole("button", { name: "展开第 5 章详情" }))
    expect(screen.getByTestId("campaign-chapter-error-5").textContent).toContain("模型输出提前中断")
    expect(screen.getByTestId("campaign-chapter-gates-5").textContent).toContain("设定一致性：未通过（1）")
    expect(screen.getByTestId("campaign-chapter-findings-5").textContent).toContain("时间线矛盾")
  })

  it("支持单章重试与从此章续跑，保留既有历史章结果不丢弃", async () => {
    const ch5Ready = withReviewedBody({
      chapterNumber: 5,
      title: "第五章 已就绪",
      content: "第五章正文",
      taskBrief: "t5",
      draftContent: "第五章正文",
      wordCount: 2000,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
    })
    const ch6Failed: CampaignChapterResult = {
      chapterNumber: 6,
      title: "第六章 失败",
      content: "",
      taskBrief: "t6",
      draftContent: "",
      wordCount: 0,
      status: "failed",
      error: "超时",
      reviewResults: [],
      revised: false,
    }
    const ch6Retried = withReviewedBody({
      ...ch6Failed,
      title: "第六章 重试通过",
      content: "第六章正文",
      wordCount: 2100,
      status: "ready" as const,
      error: undefined,
    })

    mocks.runAutonomousDraftCampaign
      .mockImplementationOnce(async (options?: CampaignRunOptions) => {
        options?.onChapterComplete?.(5, ch5Ready)
        options?.onChapterComplete?.(6, ch6Failed)
        return {
          projectPath: "/mock/project",
          startChapter: 5,
          endChapter: 6,
          totalChapters: 2,
          completedChapters: 2,
          totalWords: 2000,
          startTime: new Date().toISOString(),
          endTime: new Date().toISOString(),
          results: [ch5Ready, ch6Failed],
          summary: { allPassed: false, readyCount: 1, failedCount: 1 },
        }
      })
      .mockImplementationOnce(async (options?: CampaignRunOptions) => {
        options?.onChapterComplete?.(6, ch6Retried)
        return {
          projectPath: "/mock/project",
          startChapter: 6,
          endChapter: 6,
          totalChapters: 1,
          completedChapters: 1,
          totalWords: 2100,
          startTime: new Date().toISOString(),
          endTime: new Date().toISOString(),
          results: [ch6Retried],
          summary: { allPassed: true, readyCount: 1, failedCount: 0 },
        }
      })

    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => expect(screen.getByTestId("campaign-retry-chapter-6")).toBeTruthy())

    fireEvent.click(screen.getByTestId("campaign-retry-chapter-6"))
    await waitFor(() => {
      expect(mocks.runAutonomousDraftCampaign).toHaveBeenLastCalledWith(
        expect.objectContaining({ startChapter: 6, chapterCount: 1 }),
      )
      expect(screen.getByText("第六章 重试通过")).toBeTruthy()
    })
    // 历史第 5 章保留且可批量验收计数升至 2
    expect(screen.getByText("第五章 已就绪")).toBeTruthy()
    expect(screen.getByRole("button", { name: /批量验收并写入正文 \(2\)/ })).toBeTruthy()
  })

  it("终止进入 isCancelling 过渡态不提前切回空闲，且运行/验收期拦截关闭并在落盘后刷新缓存与版本", async () => {
    let rejectRun!: (e: Error) => void
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRun = reject
        }),
    )
    const onOpenChange = vi.fn()
    render(<CampaignDashboardDialog open={true} onOpenChange={onOpenChange} />)
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "终止战役" })).toBeTruthy())

    // 运行期关闭按钮禁用
    expect(screen.getByRole("button", { name: "关闭" })).toHaveProperty("disabled", true)

    fireEvent.click(screen.getByRole("button", { name: "终止战役" }))
    // 进入过渡态：显示“正在终止...”且禁用，不立刻回到“启动战役”
    const cancellingBtn = await screen.findByRole("button", { name: "正在终止..." })
    expect(cancellingBtn).toHaveProperty("disabled", true)
    expect(screen.queryByRole("button", { name: "启动战役" })).toBeNull()
    expect(onOpenChange).not.toHaveBeenCalled()

    rejectRun(new Error("aborted"))
    await waitFor(() => expect(screen.getByRole("button", { name: "启动战役" })).toBeTruthy())

    // 批量验收落盘后调 invalidateChapterCache + bumpDataVersion
    const ready = withReviewedBody({
      chapterNumber: 5,
      title: "第五章",
      content: "正文",
      taskBrief: "t",
      draftContent: "正文",
      wordCount: 1000,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
    })
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async (options?: CampaignRunOptions) => {
      options?.onChapterComplete?.(5, ready)
      return {
        projectPath: "/mock/project",
        startChapter: 5,
        endChapter: 5,
        totalChapters: 1,
        completedChapters: 1,
        totalWords: 1000,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        results: [ready],
        summary: { allPassed: true, readyCount: 1, failedCount: 0 },
      }
    })
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    const acceptBtn = await screen.findByRole("button", { name: /批量验收并写入正文 \(1\)/ })
    fireEvent.click(acceptBtn)
    await waitFor(() => {
      expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("/mock/project")
      expect(mocks.bumpDataVersion).toHaveBeenCalled()
    })
  })

  it("W2-3: 批量验收透传 novelConfig，且非自动晋升但落盘待审草稿（含 draftId）时仍刷新 bumpDataVersion", async () => {
    const persisted = {
      ...withReviewedBody({
        chapterNumber: 5,
        title: "第五章",
        content: "待审草稿正文",
        taskBrief: "t",
        draftContent: "待审草稿正文",
        wordCount: 1200,
        status: "ready" as const,
        reviewResults: [],
        revised: false,
      }),
      autoAccepted: false,
      draftId: "draft_camp_5",
      draftPath: "/mock/project/.qm-drafts/draft_camp_5.md",
    }
    mocks.runAutonomousDraftCampaign.mockResolvedValueOnce({
      projectPath: "/mock/project",
      startChapter: 5,
      endChapter: 5,
      totalChapters: 1,
      completedChapters: 1,
      totalWords: 1200,
      startTime: new Date().toISOString(),
      endTime: new Date().toISOString(),
      results: [persisted],
      summary: { allPassed: true, readyCount: 1, failedCount: 0 },
    })

    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))

    await waitFor(() => {
      expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)
    })

    const acceptBtn = await screen.findByRole("button", { name: /批量验收并写入正文 \(1\)/ })
    fireEvent.click(acceptBtn)

    await waitFor(() => {
      expect(mocks.batchAcceptCampaignDrafts).toHaveBeenCalledWith(
        "/mock/project",
        [persisted],
        expect.objectContaining({
          novelConfig: { chapterTargetChars: 2500 },
        }),
      )
    })
  })
})

describe("CampaignDashboardDialog S-5 磁盘草稿重开回读与 Draft-first 采纳", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.projectNull = false
    mocks.getNextChapterNumber.mockResolvedValue(5)
    mocks.listChapterDrafts.mockResolvedValue([])
    mocks.acceptChapterDraft.mockResolvedValue({
      formalChapterPath: "/mock/project/wiki/chapters/chapter-005.md",
    })
  })
  afterEach(() => {
    cleanup()
  })

  it("[UI-observable] 关闭后重开弹窗自动回读 .qm-drafts/ 并渲染未采纳 autonomous-campaign 草稿且支持 Draft-first 采纳", async () => {
    const passedDraft: ChapterDraft = {
      id: "draft_camp_passed",
      chapterName: "第5章",
      content: "风起云涌正文内容",
      createdAt: 1700000001,
      status: "draft",
      sourceConversationId: "autonomous-campaign:chapter-5",
      adoptionGate: { status: "passed", bodySha256: "a".repeat(64) },
    }
    const blockedDraft: ChapterDraft = {
      id: "draft_camp_blocked",
      chapterName: "第6章",
      content: "待修草稿",
      createdAt: 1700000002,
      status: "draft",
      sourceConversationId: "autonomous-campaign:chapter-6",
      adoptionGate: { status: "blocked" },
    }
    const partialDraft: ChapterDraft = {
      id: "draft_camp_partial",
      chapterName: "第7章",
      content: "截断",
      createdAt: 1700000003,
      status: "draft",
      sourceConversationId: "autonomous-campaign:chapter-7",
      partial: true,
      adoptionGate: { status: "partial" },
    }
    const nonCampaignDraft: ChapterDraft = {
      id: "draft_chat_8",
      chapterName: "第8章",
      content: "对话草稿",
      createdAt: 1700000004,
      status: "draft",
      sourceConversationId: "chat:conv-1",
      adoptionGate: { status: "passed", bodySha256: "b".repeat(64) },
    }
    const alreadySavedDraft: ChapterDraft = {
      id: "draft_camp_saved",
      chapterName: "第4章",
      content: "已保存草稿",
      createdAt: 1700000000,
      status: "saved",
      sourceConversationId: "autonomous-campaign:chapter-4",
      adoptionGate: { status: "passed", bodySha256: "c".repeat(64) },
    }

    const { rerender } = render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.listChapterDrafts).toHaveBeenCalledWith("/mock/project")
    })
    expect(screen.queryByTestId("campaign-persisted-drafts-section")).toBeNull()

    // 关闭弹窗，磁盘新写入未采纳战役草稿后重开
    rerender(<CampaignDashboardDialog open={false} onOpenChange={vi.fn()} />)
    mocks.listChapterDrafts.mockResolvedValueOnce([
      passedDraft,
      blockedDraft,
      partialDraft,
      nonCampaignDraft,
      alreadySavedDraft,
    ])
    rerender(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)

    const section = await screen.findByTestId("campaign-persisted-drafts-section")
    expect(section).toBeDefined()
    expect(screen.getByTestId("campaign-persisted-draft-draft_camp_passed")).toBeDefined()
    expect(screen.getByTestId("campaign-persisted-draft-draft_camp_blocked")).toBeDefined()
    expect(screen.getByTestId("campaign-persisted-draft-draft_camp_partial")).toBeDefined()
    expect(screen.queryByTestId("campaign-persisted-draft-draft_chat_8")).toBeNull()
    expect(screen.queryByTestId("campaign-persisted-draft-draft_camp_saved")).toBeNull()

    expect(screen.getByTestId("campaign-persisted-draft-gate-draft_camp_passed").textContent).toBe("门控已通过")
    expect(screen.getByTestId("campaign-persisted-draft-gate-draft_camp_passed").getAttribute("data-gate-status")).toBe("passed")
    expect(screen.getByTestId("campaign-persisted-draft-words-draft_camp_passed").textContent).toContain("8 字")

    expect(screen.getByTestId("campaign-persisted-draft-gate-draft_camp_blocked").textContent).toBe("门控拦截")
    expect(screen.getByTestId("campaign-persisted-draft-gate-draft_camp_partial").textContent).toBe("截断稿（不完整）")

    const passedBtn = screen.getByTestId("campaign-persisted-draft-accept-draft_camp_passed") as HTMLButtonElement
    const blockedBtn = screen.getByTestId("campaign-persisted-draft-accept-draft_camp_blocked") as HTMLButtonElement
    const partialBtn = screen.getByTestId("campaign-persisted-draft-accept-draft_camp_partial") as HTMLButtonElement
    expect(passedBtn.disabled).toBe(false)
    expect(blockedBtn.disabled).toBe(true)
    expect(partialBtn.disabled).toBe(true)

    // 重开渲染本身绝不自动采纳
    expect(mocks.acceptChapterDraft).not.toHaveBeenCalled()

    // 配置目录刷新返回值并显式点击采纳已过门控草稿
    const refreshedTree = [{ name: "wiki", path: "/mock/project/wiki", is_dir: true, children: [] }]
    const { listDirectory } = await import("@/commands/fs")
    vi.mocked(listDirectory).mockImplementation(async (dir: string) =>
      dir === "/mock/project" ? refreshedTree : [],
    )

    fireEvent.click(passedBtn)

    await waitFor(() => {
      expect(mocks.acceptChapterDraft).toHaveBeenCalledWith({
        projectPath: "/mock/project",
        draftId: "draft_camp_passed",
        formalChapterPath: "/mock/project/wiki/chapters/chapter-005.md",
        confirmed: true,
        expectedDraftContent: "风起云涌正文内容",
      })
    })
    await waitFor(() => {
      expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("/mock/project")
      expect(mocks.bumpDataVersion).toHaveBeenCalled()
      expect(mocks.setFileTree).toHaveBeenCalledWith(refreshedTree)
      expect(screen.queryByTestId("campaign-persisted-draft-draft_camp_passed")).toBeNull()
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("第5章"))
  })

  it("采纳磁盘草稿失败时提示错误且保留草稿项；加载 .qm-drafts 失败非致命降级", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mocks.listChapterDrafts.mockRejectedValueOnce(new Error("read drafts io err"))
      const { rerender } = render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
      await waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith("[Campaign] load persisted drafts failed:", "read drafts io err")
      })
      expect(screen.queryByTestId("campaign-persisted-drafts-section")).toBeNull()

      const passedDraft: ChapterDraft = {
        id: "draft_camp_err",
        chapterName: "第9章",
        content: "第九章正文",
        createdAt: 1700000009,
        status: "draft",
        sourceConversationId: "autonomous-campaign:chapter-9",
        adoptionGate: { status: "passed", bodySha256: "d".repeat(64) },
      }
      mocks.listChapterDrafts.mockResolvedValueOnce([passedDraft])
      mocks.acceptChapterDraft.mockRejectedValueOnce(new Error("accept io fail"))
      rerender(<CampaignDashboardDialog open={false} onOpenChange={vi.fn()} />)
      rerender(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)

      const acceptBtn = await screen.findByTestId("campaign-persisted-draft-accept-draft_camp_err")
      fireEvent.click(acceptBtn)

      await waitFor(() => {
        expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("accept io fail"))
      })
      expect(screen.getByTestId("campaign-persisted-draft-draft_camp_err")).toBeDefined()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("CORR-003：同会话单条采纳持久化草稿后同步扣减 readyCount 与批量验收按钮计数", async () => {
    const campaignChapter5 = withReviewedBody({
      chapterNumber: 5,
      title: "第五章 同步测试",
      content: "第五章正文内容。",
      taskBrief: "起草第5章",
      draftContent: "第五章正文内容。",
      wordCount: 7,
      status: "ready" as const,
      reviewResults: [],
      revised: false,
      draftId: "draft_camp_sync_5",
    })
    const persistedChapter5: ChapterDraft = {
      id: "draft_camp_sync_5",
      chapterName: "第5章",
      content: "第五章正文内容。",
      createdAt: 1700000010,
      status: "draft",
      sourceConversationId: "autonomous-campaign:chapter-5",
      adoptionGate: { status: "passed", bodySha256: "e".repeat(64) },
    }
    mocks.runAutonomousDraftCampaign.mockImplementationOnce(async () => ({
      projectPath: "/mock/project",
      startChapter: 5,
      endChapter: 5,
      totalChapters: 1,
      completedChapters: 1,
      totalWords: 7,
      startTime: new Date().toISOString(),
      endTime: new Date().toISOString(),
      results: [campaignChapter5],
      summary: { allPassed: true, readyCount: 1, failedCount: 0 },
    }))
    mocks.listChapterDrafts
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([persistedChapter5])

    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => expect(mocks.getNextChapterNumber).toHaveBeenCalled())

    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(screen.getByText(/批量验收并写入正文 \(1\)/)).toBeDefined()
    })
    const acceptSingleBtn = await screen.findByTestId("campaign-persisted-draft-accept-draft_camp_sync_5")
    fireEvent.click(acceptSingleBtn)

    await waitFor(() => {
      expect(mocks.acceptChapterDraft).toHaveBeenCalled()
      const batchBtn = screen.getByRole("button", { name: /批量验收并写入正文 \(0\)/ }) as HTMLButtonElement
      expect(batchBtn.disabled).toBe(true)
    })
  })

  it("D3：勾选并行重叠调度开关后将 overlapGateWithWriter: true 透传给 runAutonomousDraftCampaign", async () => {
    render(<CampaignDashboardDialog open={true} onOpenChange={vi.fn()} />)
    await waitFor(() => expect(mocks.getNextChapterNumber).toHaveBeenCalled())

    const overlapToggle = screen.getByTestId("campaign-overlap-gate-toggle") as HTMLInputElement
    expect(overlapToggle.checked).toBe(false)

    fireEvent.click(overlapToggle)
    expect(overlapToggle.checked).toBe(true)

    fireEvent.click(screen.getByRole("button", { name: "启动战役" }))
    await waitFor(() => {
      expect(mocks.runAutonomousDraftCampaign).toHaveBeenCalledWith(
        expect.objectContaining({
          overlapGateWithWriter: true,
        }),
      )
    })
  })
})

