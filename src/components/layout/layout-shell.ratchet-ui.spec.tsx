// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@testing-library/jest-dom/vitest"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import type { FileNode } from "@/types/wiki"
import type { ChapterBodySelection } from "@/lib/chapter-selection"

const mocks = vi.hoisted(() => ({
  getCurrentWindow: vi.fn(),
  isTauri: vi.fn(() => false),
  listDirectory: vi.fn(async (): Promise<FileNode[]> => []),
  readFile: vi.fn(async () => ""),
  hasUsableLlm: vi.fn(() => true),
  streamChatManaged: vi.fn(),
  loadUnifiedDeAiSkillPrompt: vi.fn<
    (projectPath: string | null, label: string, extra?: unknown) => Promise<string | null>
  >(async () => "去AI味技能规则"),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mocks.getCurrentWindow(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: mocks.listDirectory,
    readFile: mocks.readFile,
  }
})

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: () => mocks.hasUsableLlm(),
}))

vi.mock("@/lib/llm-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-stream")>()
  return {
    ...actual,
    streamChatManaged: (...args: unknown[]) => mocks.streamChatManaged(...args),
  }
})

vi.mock("@/lib/novel/de-ai-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai-adapter")>()
  return {
    ...actual,
    loadUnifiedDeAiSkillPrompt: (projectPath: string | null, label: string, extra?: unknown) =>
      mocks.loadUnifiedDeAiSkillPrompt(projectPath, label, extra),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
    info: vi.fn(),
  },
}))

import {
  clearAllEditorUnsaved,
  hasRegisteredUnsavedEdits,
  markEditorUnsaved,
  useEditorUnsavedSignal,
  useUnsavedCloseGuard,
  useUnsavedRegistryDirty,
} from "./use-unsaved-close-guard"
import { ReviewCenterSidebarPanel } from "./review-center-sidebar-panel"
import { useIsBelowBookOptSidebarBreakpoint } from "./sidebar-breakpoint"
import {
  classifyBookOptimizationChapterGate,
  deriveWorkbenchStatusProjection,
  hasActiveBookOptimizationBaseline,
  loadWorkbenchStatusProjection,
} from "./workbench-status-projection"
import { usePreviewSelectionTransform } from "./use-preview-selection-transform"
import { WriterStudiosDrawer } from "./writer-studios-drawer"
import {
  readNavExperienceMode,
  readWriterStudiosOpen,
  writeNavExperienceMode,
  writeWriterStudiosOpen,
} from "./nav-items"
import { ErrorBoundary } from "@/components/error-boundary"
import { ProseDiffStats } from "@/components/ui/prose-diff-stats"

describe("useUnsavedCloseGuard ratchet coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearAllEditorUnsaved()
    mocks.isTauri.mockReturnValue(false)
  })

  afterEach(() => {
    cleanup()
    clearAllEditorUnsaved()
    vi.unstubAllGlobals()
  })

  it("覆盖空 sourceId 守卫、markClean、无 DOM 降级、SSR 快照、默认 resolveCurrentWindow 与注册失败 warn", async () => {
    // 1) 空 sourceId 跳过
    markEditorUnsaved("", true)
    expect(hasRegisteredUnsavedEdits()).toBe(false)

    // 2) useEditorUnsavedSignal 的 markDirty 与 markClean
    const { result: sig } = renderHook(() => useEditorUnsavedSignal(1))
    act(() => {
      sig.current.markDirty()
    })
    expect(hasRegisteredUnsavedEdits()).toBe(true)
    act(() => {
      sig.current.markClean()
    })
    expect(hasRegisteredUnsavedEdits()).toBe(false)

    // 3) SSR server snapshot (() => false)
    function SsrDirtyProbe() {
      const dirty = useUnsavedRegistryDirty()
      return <span>{String(dirty)}</span>
    }
    expect(renderToString(<SsrDirtyProbe />)).toContain("false")

    // 4) 无 document 时 syncDomDirtySignal 守卫
    const origDoc = globalThis.document
    vi.stubGlobal("document", undefined)
    markEditorUnsaved("headless-editor", true)
    expect(hasRegisteredUnsavedEdits()).toBe(true)
    markEditorUnsaved("headless-editor", false)
    vi.stubGlobal("document", origDoc)

    // 5) isTauri()=true 且未传 getWindow / isTauriEnv：走动态 import("@tauri-apps/api/window")
    const winClose = vi.fn(async () => {})
    const unlisten = vi.fn()
    mocks.isTauri.mockReturnValue(true)
    mocks.getCurrentWindow.mockReturnValue({
      onCloseRequested: vi.fn(async () => unlisten),
      close: winClose,
    })

    const { result: guard, unmount } = renderHook(() =>
      useUnsavedCloseGuard({ hasUnsavedChanges: false }),
    )
    await waitFor(() => {
      expect(mocks.getCurrentWindow).toHaveBeenCalled()
    })
    await act(async () => {
      await guard.current.confirmClose()
    })
    expect(winClose).toHaveBeenCalledTimes(1)
    unmount()
    expect(unlisten).toHaveBeenCalledTimes(1)

    // 6) getWindow 抛错走 catch 降级日志
    renderHook(() =>
      useUnsavedCloseGuard({
        hasUnsavedChanges: true,
        isTauriEnv: () => true,
        getWindow: () => Promise.reject(new Error("window unavailable")),
      }),
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  })
})

describe("ReviewCenterSidebarPanel ratchet coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listDirectory.mockResolvedValue([])
  })

  afterEach(() => {
    cleanup()
  })

  it("点击整书优化与分镜工作室标签页，并计算奇偶数量维度的六维中位数（忽略 NaN）", () => {
    const setSelectedReviewDimension = vi.fn()
    useWikiStore.setState({
      project: null,
      selectedReviewDimension: "ai-review",
      setSelectedReviewDimension,
      reviewRun: {
        running: false,
        dimensionResults: {
          consistency: { score: 9.0, issues: [] },
          character: { score: 8.0, issues: [] },
          continuity: { score: 7.0, issues: [] },
          thrill: { score: Number.NaN, issues: [] },
        },
      } as unknown as ReturnType<typeof useWikiStore.getState>["reviewRun"],
    })

    const { rerender } = render(<ReviewCenterSidebarPanel />)

    fireEvent.click(screen.getByTestId("review-center-book-optimization-tab"))
    expect(setSelectedReviewDimension).toHaveBeenCalledWith("book-optimization")

    fireEvent.click(screen.getByTestId("review-center-storyboard-studio-tab"))
    expect(setSelectedReviewDimension).toHaveBeenCalledWith("storyboard-studio")

    // 偶数个有效分数（4 项 -> 取中间两项均值）
    useWikiStore.setState({
      reviewRun: {
        running: false,
        dimensionResults: {
          consistency: { score: 9.2, issues: [] },
          character: { score: 8.4, issues: [] },
          continuity: { score: 7.6, issues: [] },
          pacing: { score: 9.0, issues: [] },
        },
      } as unknown as ReturnType<typeof useWikiStore.getState>["reviewRun"],
    })
    rerender(<ReviewCenterSidebarPanel />)
    expect(screen.getByTestId("review-center-book-optimization-tab")).toBeInTheDocument()
  })
})

describe("sidebar-breakpoint SSR ratchet coverage", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("覆盖 SSR getServerBreakpointSnapshot 与 window=undefined 订阅降级", () => {
    function BreakpointProbe() {
      const below = useIsBelowBookOptSidebarBreakpoint()
      return <span>{String(below)}</span>
    }
    expect(renderToString(<BreakpointProbe />)).toContain("false")

    const origWindow = globalThis.window
    vi.stubGlobal("window", undefined)
    expect(renderToString(<BreakpointProbe />)).toContain("false")
    vi.stubGlobal("window", origWindow)
  })
})

describe("workbench-status-projection ratchet coverage", () => {
  it("覆盖所有剩余分支：baseline、chapterGate、serialSignals、空路径、默认 deps 与失败降级", async () => {
    // 1) hasActiveBookOptimizationBaseline
    expect(hasActiveBookOptimizationBaseline({ queue: [] } as unknown as NovelSessionStatus["book_optimization"])).toBe(false)
    expect(
      hasActiveBookOptimizationBaseline({ customFlag: true } as unknown as NovelSessionStatus["book_optimization"]),
    ).toBe(true)

    // 2) classifyBookOptimizationChapterGate
    expect(classifyBookOptimizationChapterGate(null)).toEqual({ gateState: "none", score: null })
    expect(
      classifyBookOptimizationChapterGate({
        status: "running",
      } as unknown as Parameters<typeof classifyBookOptimizationChapterGate>[0]),
    ).toEqual({ gateState: "none", score: null })

    // 3) hasActiveSerialSignals 的 3 条分支与 latestChapterNumber（maxParsed=null）
    const baseChapters = ["prologue.md"]
    const byDim = deriveWorkbenchStatusProjection({
      hasProject: true,
      loaded: true,
      chapterFileNames: baseChapters,
      status: {
        status: "idle",
        dimension_results: { consistency: { score: 9 } },
      } as unknown as NovelSessionStatus,
    })
    expect(byDim.stage).toBe("active_serial")

    const byAccepted = deriveWorkbenchStatusProjection({
      hasProject: true,
      loaded: true,
      chapterFileNames: baseChapters,
      status: {
        status: "idle",
        draft: { accepted_at: "2026-01-01T00:00:00Z" },
      } as unknown as NovelSessionStatus,
    })
    expect(byAccepted.stage).toBe("active_serial")

    const byCurrentTask = deriveWorkbenchStatusProjection({
      hasProject: true,
      loaded: true,
      chapterFileNames: baseChapters,
      status: {
        status: "idle",
        current_task: { chapter_number: 5 },
      } as unknown as NovelSessionStatus,
    })
    expect(byCurrentTask.stage).toBe("active_serial")
    expect(byCurrentTask.latestChapterNumber).toBe(5)

    // 4) loadWorkbenchStatusProjection 空路径
    const emptyProj = await loadWorkbenchStatusProjection("   ")
    expect(emptyProj.stage).toBe("no_project")

    // 5) 默认 deps.isTauri 返回 false
    mocks.isTauri.mockReturnValue(false)
    const webProj = await loadWorkbenchStatusProjection("/book")
    expect(webProj.loaded).toBe(false)

    // 6) 未传 preloaded，且 loadNovelSessionStatus 与 listDirectory 均 reject
    const errProj = await loadWorkbenchStatusProjection("/book", undefined, {
      isTauri: () => true,
      loadNovelSessionStatus: () => Promise.reject(new Error("status io err")),
      listDirectory: () => Promise.reject(new Error("dir io err")),
    })
    expect(errProj.stage).toBe("new_book")

    // 7) 未传 preloaded，正常返回章节文件列表（命中 flattenMdFiles(...).map）
    const okProj = await loadWorkbenchStatusProjection("/book", undefined, {
      isTauri: () => true,
      loadNovelSessionStatus: async () => null,
      listDirectory: async () => [
        { name: "chapter-1.md", path: "/book/wiki/chapters/chapter-1.md", is_dir: false },
      ],
    })
    expect(okProj.stage).toBe("imported_book")
    expect(okProj.chapterCount).toBe(1)
  })
})

describe("usePreviewSelectionTransform ratchet coverage", () => {
  const originalClipboard = navigator.clipboard
  const t = ((key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key) as unknown as TFunction

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.hasUsableLlm.mockReturnValue(true)
    mocks.loadUnifiedDeAiSkillPrompt.mockResolvedValue("自定义去AI味提示")
    useWikiStore.setState({
      llmConfig: {
        provider: "openai",
        apiKey: "k",
        model: "gpt-4o",
        ollamaUrl: "",
        customEndpoint: "",
        maxContextSize: 32000,
      },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    })
  })

  function buildHook(overrides: Partial<Parameters<typeof usePreviewSelectionTransform>[0]> = {}) {
    const handleSave = vi.fn()
    const setSaveStatus = vi.fn()
    const setSelectionActionPending = vi.fn()
    const setSelectionTransformAction = vi.fn()
    const setSelectionTransformCandidateContent = vi.fn()
    const setSelectionTransformConflict = vi.fn()
    const setSelectionTransformOpen = vi.fn()
    const setSelectionTransformSelection = vi.fn()
    const setSelectionTransformSourceContent = vi.fn()
    const mountedRef = { current: true }
    const selectedFileRef = { current: "/book/wiki/chapters/ch1.md" as string | null }
    const selectionActionAbortRef = { current: null as AbortController | null }
    const selectionActionFirstTokenRef = { current: false }
    const selectionActionInFlightRef = { current: false }
    const selectionActionTimedOutRef = { current: false }

    const params: Parameters<typeof usePreviewSelectionTransform>[0] = {
      fileContent: "---\ntitle: 第一章\n---\n\n# 第一章\n\n原始第一句。原始第二句。",
      handleSave,
      mountedRef,
      project: { id: "p1", name: "测试书", path: "/book" },
      selectedFileRef,
      selectionActionAbortRef,
      selectionActionFirstTokenRef,
      selectionActionInFlightRef,
      selectionActionTimedOutRef,
      selectionTransformCandidateContent: "改写第一句。",
      selectionTransformSelection: {
        start: 0,
        end: 6,
        text: "原始第一句。",
        bodySnapshot: "原始第一句。原始第二句。",
      },
      setSaveStatus,
      setSelectionActionPending,
      setSelectionTransformAction,
      setSelectionTransformCandidateContent,
      setSelectionTransformConflict,
      setSelectionTransformOpen,
      setSelectionTransformSelection,
      setSelectionTransformSourceContent,
      t,
      ...overrides,
    }

    return {
      params,
      hook: renderHook(() => usePreviewSelectionTransform(params)),
    }
  }

  it("覆盖主路径、防重入、无 LLM、技能加载失败、取消、超时、错误脱敏、重定位应用、复制与关闭", async () => {
    const sel: ChapterBodySelection = {
      start: 0,
      end: 6,
      text: "原始第一句。",
      bodySnapshot: "原始第一句。原始第二句。",
    }

    // 1) 空选区直接忽略；防重入忽略；无可用 LLM 提示
    const { hook, params } = buildHook()
    await act(async () => {
      await hook.result.current.handleSelectionAction("polish", { ...sel, text: "   " })
    })
    expect(params.setSelectionActionPending).not.toHaveBeenCalled()

    params.selectionActionInFlightRef.current = true
    await act(async () => {
      await hook.result.current.handleSelectionAction("polish", sel)
    })
    params.selectionActionInFlightRef.current = false
    expect(params.setSelectionActionPending).not.toHaveBeenCalled()

    mocks.hasUsableLlm.mockReturnValueOnce(false)
    await act(async () => {
      await hook.result.current.handleSelectionAction("polish", sel)
    })
    expect(params.setSaveStatus).toHaveBeenCalledWith("未配置可用的 AI 模型，无法处理选中文本")

    // 2) loadUnifiedDeAiSkillPrompt 抛错安全恢复 pending
    mocks.loadUnifiedDeAiSkillPrompt.mockRejectedValueOnce(new Error("skill load fail"))
    await act(async () => {
      await hook.result.current.handleSelectionAction("de-ai", sel)
    })
    expect(params.selectionActionInFlightRef.current).toBe(false)
    expect(params.setSelectionActionPending).toHaveBeenLastCalledWith(false)

    // 3) polish 成功流式输出并打开预览弹窗
    mocks.streamChatManaged.mockImplementationOnce(
      async (
        _cfg: unknown,
        _msgs: unknown,
        cb: { onToken: (s: string) => void; onDone: () => void },
      ) => {
        cb.onToken("新")
        cb.onToken("文")
        cb.onDone()
      },
    )
    await act(async () => {
      await hook.result.current.handleSelectionAction("polish", sel)
    })
    expect(params.setSelectionTransformCandidateContent).toHaveBeenCalledWith("新文")
    expect(params.setSelectionTransformOpen).toHaveBeenCalledWith(true)

    // 4) de-ai + project=null + 手动取消（handleSelectionActionCancel）
    const { hook: cancelHook, params: cancelParams } = buildHook({ project: null })
    mocks.loadUnifiedDeAiSkillPrompt.mockResolvedValueOnce(null)
    mocks.streamChatManaged.mockImplementationOnce(
      async (
        _cfg: unknown,
        _msgs: unknown,
        cb: { onDone: () => void },
        _signal: AbortSignal,
      ) => {
        cancelHook.result.current.handleSelectionActionCancel()
        cb.onDone()
      },
    )
    await act(async () => {
      await cancelHook.result.current.handleSelectionAction("de-ai", sel)
    })
    expect(cancelParams.setSaveStatus).toHaveBeenCalledWith("去AI味已取消")

    // 5) 超时触发 timeout message
    vi.useFakeTimers()
    mocks.streamChatManaged.mockImplementationOnce(
      async (
        _cfg: unknown,
        _msgs: unknown,
        cb: { onDone: () => void },
      ) => {
        vi.advanceTimersByTime(95_000)
        cb.onDone()
      },
    )
    await act(async () => {
      await hook.result.current.handleSelectionAction("polish", sel)
    })
    expect(params.setSaveStatus).toHaveBeenCalledWith(expect.stringContaining("超时"))
    vi.useRealTimers()

    // 6) onError 与 catch 路径脱敏 URL 和 Authorization
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.streamChatManaged.mockImplementationOnce(
      async (_cfg: unknown, _msgs: unknown, cb: { onError: (e: Error) => void }) => {
        cb.onError(new Error("failed at https://secret.host/v1 Bearer sk-12345"))
      },
    )
    await act(async () => {
      await hook.result.current.handleSelectionAction("polish", sel)
    })
    expect(params.setSaveStatus).toHaveBeenCalledWith("AI润色失败：failed at [url] [redacted]")

    mocks.streamChatManaged.mockRejectedValueOnce(
      new Error("network https://api.test/x api_key=abc999"),
    )
    await act(async () => {
      await hook.result.current.handleSelectionAction("de-ai", sel)
    })
    expect(params.setSaveStatus).toHaveBeenCalledWith("去AI味失败：network [url] [redacted]")
    errSpy.mockRestore()

    // 7) 文件切换后忽略晚到的 onDone / onError / catch
    mocks.streamChatManaged.mockImplementationOnce(
      async (_cfg: unknown, _msgs: unknown, cb: { onDone: () => void; onError: (e: Error) => void }) => {
        params.selectedFileRef.current = "/book/wiki/chapters/other.md"
        cb.onDone()
        cb.onError(new Error("late err"))
        throw new Error("late throw")
      },
    )
    await act(async () => {
      await hook.result.current.handleSelectionAction("polish", sel)
    })

    // 8) handleApplySelectionTransform：直接替换、唯一重定位替换、冲突告警、空参数守卫
    act(() => {
      hook.result.current.handleApplySelectionTransform()
    })
    expect(params.handleSave).toHaveBeenCalledWith(expect.stringContaining("改写第一句。"))

    const { hook: relocHook, params: relocParams } = buildHook({
      fileContent: "# 第一章\n\n前置新增段落。原始第一句。原始第二句。",
    })
    act(() => {
      relocHook.result.current.handleApplySelectionTransform()
    })
    expect(relocParams.handleSave).toHaveBeenCalledWith(expect.stringContaining("前置新增段落。改写第一句。"))

    const { hook: conflictHook, params: conflictParams } = buildHook({
      fileContent: "# 第一章\n\n完全不同的正文内容。",
    })
    act(() => {
      conflictHook.result.current.handleApplySelectionTransform()
    })
    expect(conflictParams.setSelectionTransformConflict).toHaveBeenCalled()
    expect(conflictParams.handleSave).not.toHaveBeenCalled()

    // 选区为纯空白且直接替换失败 -> 命中 relocateAndReplaceSelection 的 if (!needle.trim()) return direct
    const { hook: blankNeedleHook, params: blankNeedleParams } = buildHook({
      fileContent: "# 第一章\n\n完全不同的正文内容。",
      selectionTransformSelection: {
        start: 0,
        end: 3,
        text: "   ",
        bodySnapshot: "   不同快照",
      },
    })
    act(() => {
      blankNeedleHook.result.current.handleApplySelectionTransform()
    })
    expect(blankNeedleParams.setSelectionTransformConflict).toHaveBeenCalled()
    expect(blankNeedleParams.handleSave).not.toHaveBeenCalled()

    const { hook: emptySelHook, params: emptySelParams } = buildHook({
      selectionTransformSelection: null,
    })
    act(() => {
      emptySelHook.result.current.handleApplySelectionTransform()
    })
    expect(emptySelParams.handleSave).not.toHaveBeenCalled()

    // 9) handleCopySelectionTransform（成功 / 失败 / 空文本）与 handleCloseSelectionTransform
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    await act(async () => {
      await hook.result.current.handleCopySelectionTransform()
    })
    expect(mocks.toastSuccess).toHaveBeenCalled()

    writeText.mockRejectedValueOnce(new Error("denied"))
    await act(async () => {
      await hook.result.current.handleCopySelectionTransform()
    })
    expect(mocks.toastError).toHaveBeenCalled()

    const { hook: emptyCopyHook } = buildHook({ selectionTransformCandidateContent: "" })
    await act(async () => {
      await emptyCopyHook.result.current.handleCopySelectionTransform()
    })

    act(() => {
      hook.result.current.handleCloseSelectionTransform()
    })
    expect(params.setSelectionTransformOpen).toHaveBeenCalledWith(false)
  })
})

describe("ErrorBoundary resetKeys & fallback branches ratchet coverage", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("resetKeys 相同元素不复位、长度或元素变化时自动复位，并覆盖空 message 与无 stack 详情复制", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    let shouldThrow = true
    function Flaky({ label }: { label: string }) {
      if (shouldThrow) {
        const err = new Error("")
        err.stack = undefined
        throw err
      }
      return <div data-testid="recovered">{label}</div>
    }

    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const { rerender } = render(
      <ErrorBoundary resetKeys={["k1", 1]}>
        <Flaky label="v1" />
      </ErrorBoundary>,
    )

    // 复制无 stack 的错误详情
    const copyBtn = screen.getByText(/复制|copy/i)
    fireEvent.click(copyBtn)
    expect(writeText).toHaveBeenCalledWith("Error: \n")

    // 新数组但元素 Object.is 相同 -> 保持错误态不复位
    shouldThrow = false
    rerender(
      <ErrorBoundary resetKeys={["k1", 1]}>
        <Flaky label="v2" />
      </ErrorBoundary>,
    )
    expect(screen.queryByTestId("recovered")).not.toBeInTheDocument()

    // 元素变化 -> 自动复位恢复渲染
    rerender(
      <ErrorBoundary resetKeys={["k1", 2]}>
        <Flaky label="v3" />
      </ErrorBoundary>,
    )
    expect(screen.getByTestId("recovered").textContent).toBe("v3")

    // 再次触发错误后，通过 resetKeys 长度变化自动复位
    shouldThrow = true
    rerender(
      <ErrorBoundary resetKeys={["k1", 2]}>
        <Flaky label="v4" />
      </ErrorBoundary>,
    )
    shouldThrow = false
    rerender(
      <ErrorBoundary resetKeys={["k1"]}>
        <Flaky label="v5" />
      </ErrorBoundary>,
    )
    expect(screen.getByTestId("recovered").textContent).toBe("v5")
    errSpy.mockRestore()
  })
})

describe("ProseDiffStats ratchet coverage", () => {
  const originalClipboard = navigator.clipboard

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    })
  })

  it("覆盖 metaBadges、上下 hunk 步进、布局切换与 clipboard 缺失/同步抛错/异步成功与复位", async () => {
    const onLayoutChange = vi.fn()
    const onStepHunk = vi.fn()
    const stats = { addedChars: 12, deletedChars: 5, changedParagraphs: 2, totalHunks: 3, hasChanges: true }

    // 1) 渲染带 metaBadges（显式 tone + 默认 neutral）
    render(
      <ProseDiffStats
        stats={stats}
        layout="split"
        activeHunkIndex={0}
        modifiedText="修改后文本"
        metaBadges={[{ label: "通过", tone: "success" }, { label: "常规" }]}
        onLayoutChange={onLayoutChange}
        onStepHunk={onStepHunk}
      />,
    )

    expect(screen.getByText("通过")).toBeInTheDocument()
    expect(screen.getByText("常规")).toBeInTheDocument()

    // 2) 步进按钮与布局切换按钮
    fireEvent.click(screen.getByTestId("prose-diff-prev-hunk"))
    expect(onStepHunk).toHaveBeenCalledWith(-1)
    fireEvent.click(screen.getByTestId("prose-diff-next-hunk"))
    expect(onStepHunk).toHaveBeenCalledWith(1)
    fireEvent.click(screen.getByTestId("prose-diff-layout-split"))
    expect(onLayoutChange).toHaveBeenCalledWith("split")
    fireEvent.click(screen.getByTestId("prose-diff-layout-unified"))
    expect(onLayoutChange).toHaveBeenCalledWith("unified")

    // 3) 无 clipboard 直接返回
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    })
    fireEvent.click(screen.getByTestId("prose-diff-copy"))

    // 4) clipboard.writeText 同步抛错走 catch
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: () => {
          throw new Error("sync clipboard boom")
        },
      },
      configurable: true,
    })
    fireEvent.click(screen.getByTestId("prose-diff-copy"))

    // 5) 正常异步成功 -> 定时复位
    vi.useFakeTimers()
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(() => Promise.resolve()) },
      configurable: true,
    })
    fireEvent.click(screen.getByTestId("prose-diff-copy"))
    await act(async () => {
      await Promise.resolve()
    })
    act(() => {
      vi.advanceTimersByTime(1700)
    })
  })
})

describe("WriterStudiosDrawer & nav-items ratchet coverage", () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    if (typeof localStorage !== "undefined") {
      localStorage.clear()
    }
  })

  it("WriterStudiosDrawer 在 studio 激活态自动展开高亮，且 nav-items 覆盖无 localStorage 与存储异常降级", () => {
    const onSelectView = vi.fn()
    render(<WriterStudiosDrawer activeView="workbench" onSelectView={onSelectView} />)

    const wbBtn = document.querySelector('button[data-view="workbench"]') as HTMLButtonElement
    expect(wbBtn).not.toBeNull()
    expect(wbBtn).toHaveAttribute("aria-current", "page")
    fireEvent.click(wbBtn)
    expect(onSelectView).toHaveBeenCalledWith("workbench")

    // writeWriterStudiosOpen(false) 写 "0"
    expect(writeWriterStudiosOpen(false)).toBe(false)
    expect(readWriterStudiosOpen()).toBe(false)

    // localStorage 抛错分支
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("read denied")
    })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("write denied")
    })
    expect(readWriterStudiosOpen()).toBe(false)
    expect(writeWriterStudiosOpen(true)).toBe(true)
    vi.restoreAllMocks()

    // localStorage === undefined 分支
    vi.stubGlobal("localStorage", undefined)
    expect(readWriterStudiosOpen()).toBe(false)
    expect(writeWriterStudiosOpen(true)).toBe(true)
    expect(readNavExperienceMode()).toBe("writer")
    expect(writeNavExperienceMode("advanced")).toBe("advanced")
  })
})
