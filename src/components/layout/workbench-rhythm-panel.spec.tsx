// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { FileNode } from "@/types/wiki"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"

const mocks = vi.hoisted(() => ({
  project: { id: "p1", name: "测试长篇", path: "/books/demo" } as { id: string; name: string; path: string } | null,
  novelMode: true,
  dataVersion: 1,
  isTauri: vi.fn(() => true),
  listDirectory: vi.fn<(dir: string) => Promise<FileNode[]>>(async () => []),
  readFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
  loadNovelSessionStatus: vi.fn<(projectPath: string) => Promise<NovelSessionStatus | null>>(async () => null),
  loadRunEventLedgerStore: vi.fn(async () => ({ events: [] })),
  loadCharacterStates: vi.fn(async () => ({ characters: [] })),
  loadForeshadowingTracker: vi.fn(async () => ({ items: [] })),
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
  setFileContent: vi.fn(),
  openBookOptimization: vi.fn(),
  navigateWithReturn: vi.fn(),
  setSelectedSoulTab: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return { ...actual, isTauri: mocks.isTauri }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, listDirectory: mocks.listDirectory, readFile: mocks.readFile }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return { ...actual, loadNovelSessionStatus: mocks.loadNovelSessionStatus }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return { ...actual, loadRunEventLedgerStore: mocks.loadRunEventLedgerStore }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return { ...actual, loadCharacterStates: mocks.loadCharacterStates }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return { ...actual, loadForeshadowingTracker: mocks.loadForeshadowingTracker }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (sel: (s: unknown) => unknown) =>
    sel({
      project: mocks.project,
      novelMode: mocks.novelMode,
      dataVersion: mocks.dataVersion,
      setActiveView: mocks.setActiveView,
      setSelectedFile: mocks.setSelectedFile,
      setFileContent: mocks.setFileContent,
      openBookOptimization: mocks.openBookOptimization,
      navigateWithReturn: mocks.navigateWithReturn,
      setSelectedSoulTab: mocks.setSelectedSoulTab,
    }),
}))

import { WorkbenchView } from "./workbench-view"
import { deriveWorkbenchRhythmData, loadWorkbenchRhythmData, resetWorkbenchRhythmCache } from "./workbench-rhythm-panel"
import { loadWorkbenchStatusProjection } from "./workbench-status-projection"
import { loadWorkbenchCreationProgress } from "./workbench-creation-stepper"
import { logger } from "@/lib/utils"

setupDomGlobals()

function makeChapterNode(num: number, mtimeMs: number, root = "/books/demo"): FileNode {
  const padded = String(num).padStart(3, "0")
  return {
    name: `ch-${padded}.md`,
    path: `${root}/wiki/chapters/ch-${padded}.md`,
    is_dir: false,
    mtime_ms: mtimeMs,
  }
}

describe("REV-039：工作台重复加载去重、节奏缓存、并发封顶与切页状态保留", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetWorkbenchRhythmCache()
    mocks.project = { id: "p1", name: "测试长篇", path: "/books/demo" }
    mocks.novelMode = true
    mocks.dataVersion = 1
    mocks.isTauri.mockReturnValue(true)
    mocks.loadNovelSessionStatus.mockResolvedValue({
      schema_version: 1,
      session_id: "s1",
      updated_at: "2026-12-10T10:00:00Z",
      status: "running",
      current_task: { chapter_number: 2 },
    } as unknown as NovelSessionStatus)
    mocks.loadRunEventLedgerStore.mockResolvedValue({ events: [] })
    mocks.loadCharacterStates.mockResolvedValue({ characters: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [] })
  })

  afterEach(() => {
    cleanup()
    resetWorkbenchRhythmCache()
  })

  it("WorkbenchView 挂载与 dataVersion++ 时仅调用 1 次 listDirectory(wiki/chapters) 和 1 次 loadNovelSessionStatus，且切模式保留节奏数据", async () => {
    let ch2Mtime = 2000
    mocks.listDirectory.mockImplementation(async (dir) => {
      if (dir.endsWith("/wiki/chapters")) {
        return [makeChapterNode(1, 1000), makeChapterNode(2, ch2Mtime)]
      }
      return []
    })
    mocks.readFile.mockImplementation(async (path) => {
      if (path.endsWith("ch-001.md")) return "# 第一章 初见\n" + "墨".repeat(1200)
      if (path.endsWith("ch-002.md")) return "# 第二章 风起\n" + "雨".repeat(ch2Mtime === 2000 ? 1500 : 2400)
      return ""
    })

    const { rerender } = render(<WorkbenchView />)
    await waitFor(() => {
      expect(screen.getByTestId("workbench-rhythm-panel")).toBeTruthy()
    })

    const chapterListCalls1 = mocks.listDirectory.mock.calls.filter(([dir]) => dir === "/books/demo/wiki/chapters")
    expect(chapterListCalls1).toHaveLength(1)
    expect(mocks.loadNovelSessionStatus).toHaveBeenCalledTimes(1)
    expect(mocks.readFile).toHaveBeenCalledTimes(2)

    // 切换工作台模式页签：step_by_step -> canvas_node -> agent_copilot -> step_by_step
    fireEvent.click(screen.getByTestId("workbench-mode-canvas_node"))
    expect(screen.queryByTestId("workbench-rhythm-panel")).toBeNull()
    fireEvent.click(screen.getByTestId("workbench-mode-agent_copilot"))
    fireEvent.click(screen.getByTestId("workbench-mode-step_by_step"))

    // 节奏面板立即呈现，且未触发任何额外 IPC 或文件读取
    expect(screen.getByTestId("workbench-rhythm-panel")).toBeTruthy()
    expect(mocks.listDirectory.mock.calls.filter(([dir]) => dir === "/books/demo/wiki/chapters")).toHaveLength(1)
    expect(mocks.loadNovelSessionStatus).toHaveBeenCalledTimes(1)
    expect(mocks.loadRunEventLedgerStore).toHaveBeenCalledTimes(1)
    expect(mocks.readFile).toHaveBeenCalledTimes(2)

    // dataVersion++ 且仅第 2 章 mtime_ms 变更：共享加载各 +1，且第 1 章命中缓存仅重读第 2 章
    ch2Mtime = 3000
    mocks.dataVersion = 2
    mocks.readFile.mockClear()
    rerender(<WorkbenchView />)

    await waitFor(() => {
      expect(mocks.loadNovelSessionStatus).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledTimes(1)
    })
    expect(mocks.listDirectory.mock.calls.filter(([dir]) => dir === "/books/demo/wiki/chapters")).toHaveLength(2)
    expect(mocks.readFile).toHaveBeenCalledWith("/books/demo/wiki/chapters/ch-002.md")
  })

  it("loadWorkbenchRhythmData 限制 readFile 并发上限为 6，命中 (path, mtime_ms) 缓存，并响应项目重置回调清空缓存", async () => {
    const nodes = Array.from({ length: 15 }, (_, idx) => makeChapterNode(idx + 1, 5000 + idx, "/books/conc"))
    mocks.listDirectory.mockResolvedValue(nodes)

    let inFlight = 0
    let maxInFlight = 0
    mocks.readFile.mockImplementation(async (path) => {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return `# 标题 ${path.slice(-9)}\n` + "字".repeat(1000)
    })

    const first = await loadWorkbenchRhythmData("/books/conc")
    expect(first?.totalChapters).toBe(15)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(6)
    expect(mocks.readFile).toHaveBeenCalledTimes(15)

    // 再次加载且 mtime_ms 不变：全部命中 (path, mtime_ms) 缓存，0 次 readFile
    mocks.readFile.mockClear()
    const second = await loadWorkbenchRhythmData("/books/conc")
    expect(second?.totalChapters).toBe(15)
    expect(second?.totalWords).toBe(first?.totalWords)
    expect(mocks.readFile).not.toHaveBeenCalled()

    // 触发项目切换重置回调：workbench-rhythm-cache 被清空，下次加载重新读取全部章节
    runRegisteredProjectResetCallbacks()
    mocks.readFile.mockClear()
    const third = await loadWorkbenchRhythmData("/books/conc")
    expect(third?.totalChapters).toBe(15)
    expect(mocks.readFile).toHaveBeenCalledTimes(15)
  })

  it("独立调用 loadWorkbenchStatusProjection 与 loadWorkbenchCreationProgress（无预加载参）继续兼容工作", async () => {
    mocks.listDirectory.mockImplementation(async (dir) => {
      if (dir.endsWith("/wiki/chapters")) return [makeChapterNode(1, 1000, "/books/standalone")]
      return []
    })

    const projection = await loadWorkbenchStatusProjection("/books/standalone")
    expect(projection.stage).toBe("active_serial")
    expect(projection.chapterCount).toBe(1)

    const progress = await loadWorkbenchCreationProgress("/books/standalone")
    expect(progress.loaded).toBe(true)
    expect(progress.chapterCount).toBe(1)
  })

  it("REV2-031：preloaded Promise 失败时捕获并记录 logger.warn，不向调用方抛出未捕获异常", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      const progress = await loadWorkbenchCreationProgress("/books/preloaded-fail", {
        status: Promise.reject(new Error("stepper preloaded status err")),
        chapterEntries: Promise.reject(new Error("stepper preloaded chapters err")),
      })
      expect(progress.loaded).toBe(true)
      expect(progress.chapterCount).toBe(0)
      expect(warnSpy).toHaveBeenCalledWith(
        "[workbench-stepper]",
        "preloaded status failed",
        { error: "stepper preloaded status err" },
      )
      expect(warnSpy).toHaveBeenCalledWith(
        "[workbench-stepper]",
        "preloaded chapterEntries failed",
        { error: "stepper preloaded chapters err" },
      )

      const rhythm = await loadWorkbenchRhythmData("/books/preloaded-fail", {
        status: Promise.reject(new Error("rhythm preloaded status err")),
        chapterEntries: Promise.reject(new Error("rhythm preloaded chapters err")),
      })
      expect(rhythm?.totalChapters).toBe(0)
      expect(warnSpy).toHaveBeenCalledWith(
        "[workbench-rhythm] preloaded status failed",
        "rhythm preloaded status err",
      )
      expect(warnSpy).toHaveBeenCalledWith(
        "[workbench-rhythm] preloaded chapterEntries failed",
        "rhythm preloaded chapters err",
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("REV2-031：deriveWorkbenchRhythmData 复用统一中文序数解析与 perChapter 门控分类", () => {
    const data = deriveWorkbenchRhythmData({
      chapters: [
        { filePath: "/books/demo/wiki/chapters/index.md", fileName: "index.md", content: "# 目录" },
        { filePath: "/books/demo/wiki/chapters/第十二章.md", fileName: "第十二章.md", content: "# 第十二章 破局\n正文内容。" },
      ],
      status: {
        book_optimization: {
          phase: "paused",
          queue: [12],
          perChapter: {
            12: { status: "ready", after: { overallPassed: true, sixDimMedian: 8.6 } },
          },
        },
      } as unknown as NovelSessionStatus,
      ledgerEvents: [],
    })
    expect(data.totalChapters).toBe(1)
    expect(data.chapters[0]?.chapterNumber).toBe(12)
    expect(data.chapters[0]?.gateState).toBe("draft")
    expect(data.chapters[0]?.score).toBe(8.6)
  })
})
