// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getClipperTokenStatus: vi.fn(),
  getClipperAllowedExtensions: vi.fn(),
  getClipperPairingToken: vi.fn(),
  rotateClipperToken: vi.fn(),
  addClipperAllowedExtension: vi.fn(),
  removeClipperAllowedExtension: vi.fn(),
  writeFileAtomic: vi.fn(),
  syncWikiFtsAfterWrite: vi.fn(),
}))

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
      i18n: { language: "zh" },
    }),
  }
})

vi.mock("@/commands/mcp-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/mcp-server")>()
  return {
    ...actual,
    getClipperTokenStatus: (...args: unknown[]) => mocks.getClipperTokenStatus(...args),
    getClipperAllowedExtensions: (...args: unknown[]) => mocks.getClipperAllowedExtensions(...args),
    getClipperPairingToken: (...args: unknown[]) => mocks.getClipperPairingToken(...args),
    rotateClipperToken: (...args: unknown[]) => mocks.rotateClipperToken(...args),
    addClipperAllowedExtension: (...args: unknown[]) => mocks.addClipperAllowedExtension(...args),
    removeClipperAllowedExtension: (...args: unknown[]) => mocks.removeClipperAllowedExtension(...args),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    writeFileAtomic: (...args: unknown[]) => mocks.writeFileAtomic(...args),
  }
})

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: (...args: unknown[]) => mocks.syncWikiFtsAfterWrite(...args),
  syncWikiFtsAfterDelete: vi.fn(),
}))

import { ExternalControlClipperCard } from "./settings/sections/external-control-clipper-card"
import { ChatPanelEmptyState } from "./chat/chat-panel-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import {
  clearChapterUndoHistory,
  useWritingUndoHistory,
} from "./editor/writing-undo-history"
import {
  getCachedFrontmatter,
  useChapterDebouncedSave,
  type InFlightSaveRecord,
} from "./layout/preview-chapter-lifecycle-helpers"
import {
  ChapterAdoptionUnavailableError,
  getChapterWriteCoordinator,
} from "./layout/preview-panel-helpers"

describe("release v2.52 coverage UI batch 9", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearChapterUndoHistory()
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.syncWikiFtsAfterWrite.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("covers ExternalControlClipperCard actions, fallbacks, errors, and unmount-race branches", async () => {
    const validStatus = {
      configured: true,
      prefix: "clip_",
      maskedPreview: "clip_****1234",
      fingerprint: "fp-abcd",
      length: 40,
    }
    mocks.getClipperTokenStatus.mockResolvedValue(validStatus)
    mocks.getClipperAllowedExtensions.mockResolvedValue(["abcdefghijklmnop1234"])
    mocks.getClipperPairingToken.mockResolvedValue("clip_secret_token_value")
    mocks.rotateClipperToken.mockResolvedValue({ ...validStatus, fingerprint: "fp-next" })
    mocks.addClipperAllowedExtension.mockResolvedValue(["abcdefghijklmnop1234", "zyxwvutsrqponmlk9876"])
    mocks.removeClipperAllowedExtension.mockResolvedValue([])

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const { unmount } = render(<ExternalControlClipperCard loadEnabled />)
    await waitFor(() => {
      expect(screen.getByTestId("clipper-token-preview").textContent).toBe("clip_****1234")
    })

    // 连续点击两次 copyToken 命中 copiedTimerRef !== null 清理分支
    fireEvent.click(screen.getByTestId("clipper-copy-token"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1)
    })
    fireEvent.click(screen.getByTestId("clipper-copy-token"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(2)
    })

    // clipboard.writeText 失败 + legacy execCommand 缺失 -> 错误提示
    writeText.mockRejectedValueOnce(new Error("clipboard denied"))
    fireEvent.click(screen.getByTestId("clipper-copy-token"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error").textContent).toContain("clipboard denied")
    })
    // clipboard.writeText 失败 + legacy execCommand 返回 true -> 降级成功
    const docAny = document as unknown as { execCommand?: (cmd: string) => boolean }
    const origExec = docAny.execCommand
    docAny.execCommand = vi.fn().mockReturnValue(true)
    writeText.mockRejectedValueOnce(new Error("clipboard denied 2"))
    fireEvent.click(screen.getByTestId("clipper-copy-token"))
    await waitFor(() => {
      expect(docAny.execCommand).toHaveBeenCalledWith("copy")
    })
    docAny.execCommand = origExec

    // rotateToken: 返回非 McpTokenStatus (null) + 抛错分支
    mocks.rotateClipperToken.mockResolvedValueOnce("invalid-status")
    fireEvent.click(screen.getByTestId("clipper-rotate-token"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-token-preview").textContent).toBe("—")
    })
    mocks.rotateClipperToken.mockRejectedValueOnce(new Error("rotate boom"))
    fireEvent.click(screen.getByTestId("clipper-rotate-token"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error").textContent).toContain("rotate boom")
    })

    // addExtension: 非法 ID -> 有效 ID 成功 -> 返回非数组 -> 抛错
    const input = screen.getByTestId("clipper-extension-input")
    fireEvent.change(input, { target: { value: "short" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toBeTruthy()
    })

    fireEvent.change(input, { target: { value: "zyxwvutsrqponmlk9876" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-extension-item-1")).toBeTruthy()
    })

    mocks.addClipperAllowedExtension.mockResolvedValueOnce("not-an-array")
    fireEvent.change(input, { target: { value: "1234567890abcdef1234" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-extension-empty")).toBeTruthy()
    })

    mocks.addClipperAllowedExtension.mockRejectedValueOnce(new Error("add failed"))
    fireEvent.change(input, { target: { value: "1234567890abcdef5678" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error").textContent).toContain("add failed")
    })

    // removeExtension: 非数组与抛错
    mocks.addClipperAllowedExtension.mockResolvedValueOnce(["abcdefghijklmnop1234"])
    fireEvent.change(input, { target: { value: "abcdefghijklmnop1234" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-extension-remove-0")).toBeTruthy()
    })
    mocks.removeClipperAllowedExtension.mockRejectedValueOnce(new Error("remove failed"))
    fireEvent.click(screen.getByTestId("clipper-extension-remove-0"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error").textContent).toContain("remove failed")
    })
    mocks.removeClipperAllowedExtension.mockResolvedValueOnce("not-array")
    fireEvent.click(screen.getByTestId("clipper-extension-remove-0"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-extension-empty")).toBeTruthy()
    })
    unmount()

    // 卸载竞态分支：覆盖 copyToken / rotateToken / addExtension / removeExtension 在 unmount 后的 resolve 与 reject
    for (const mode of ["copy-ok", "copy-err", "rotate-ok", "rotate-err", "add-ok", "add-err", "rm-ok", "rm-err"] as const) {
      let resolveOp!: (v: unknown) => void
      let rejectOp!: (e: Error) => void
      const deferred = new Promise((res, rej) => {
        resolveOp = res
        rejectOp = rej
      })
      mocks.getClipperTokenStatus.mockResolvedValueOnce(validStatus)
      mocks.getClipperAllowedExtensions.mockResolvedValueOnce(["abcdefghijklmnop1234"])
      if (mode.startsWith("copy")) mocks.getClipperPairingToken.mockReturnValueOnce(deferred)
      if (mode.startsWith("rotate")) mocks.rotateClipperToken.mockReturnValueOnce(deferred)
      if (mode.startsWith("add")) mocks.addClipperAllowedExtension.mockReturnValueOnce(deferred)
      if (mode.startsWith("rm")) mocks.removeClipperAllowedExtension.mockReturnValueOnce(deferred)

      const view = render(<ExternalControlClipperCard loadEnabled />)
      await waitFor(() => {
        expect(screen.getByTestId("clipper-extension-remove-0")).toBeTruthy()
      })
      if (mode.startsWith("copy")) fireEvent.click(screen.getByTestId("clipper-copy-token"))
      if (mode.startsWith("rotate")) fireEvent.click(screen.getByTestId("clipper-rotate-token"))
      if (mode.startsWith("add")) {
        fireEvent.change(screen.getByTestId("clipper-extension-input"), { target: { value: "zyxwvutsrqponmlk9876" } })
        fireEvent.click(screen.getByTestId("clipper-extension-add"))
      }
      if (mode.startsWith("rm")) fireEvent.click(screen.getByTestId("clipper-extension-remove-0"))
      view.unmount()

      await act(async () => {
        if (mode.endsWith("ok")) resolveOp(mode.startsWith("copy") ? "tok" : validStatus)
        else rejectOp(new Error(`${mode} fail`))
        await Promise.resolve()
      })
    }
  })

  it("covers writing-undo-history char budget pruning, chapter LRU cap, :: suffix clear, and RAF guard", () => {
    const rafTasks: Array<() => void> = []
    const setValue = vi.fn()
    const markDirty = vi.fn()
    const rebuild = vi.fn()
    const resize = vi.fn()
    const textarea = document.createElement("textarea")
    textarea.value = "initial"

    const { result, rerender } = renderHook(
      ({ filePath }: { filePath: string | null }) => {
        const textareaRef = useRef<HTMLTextAreaElement | null>(textarea)
        const headingRef = useRef("# Ch1")
        const valueRef = useRef("initial")
        const hook = useWritingUndoHistory({
          filePath,
          textareaRef,
          headingRef,
          valueRef,
          setValue,
          markDirty,
          rebuild,
          scheduleRaf: (_k, fn) => {
            rafTasks.push(fn)
            return () => {}
          },
          resize,
        })
        return { hook, textareaRef, valueRef }
      },
      { initialProps: { filePath: "projA::C:/book/ch1.md" as string | null } },
    )

    // 1. 先塞一个 3M 字符的旧章，再切到新章塞满 > 8M 触发 pruneUndoCacheByCharBudget（先淘汰非当前章，再裁当前章 redo，再裁当前章 undo 保底 1 条）
    const chunk2M = "字".repeat(2_200_000)
    act(() => {
      result.current.hook.recordSnapshot({ value: chunk2M, start: 0, end: 0 }, { forceCommit: true })
    })
    rerender({ filePath: "projA::C:/book/ch2.md" })
    act(() => {
      result.current.hook.recordSnapshot({ value: `${chunk2M}1`, start: 0, end: 0 }, { forceCommit: true })
      result.current.hook.recordSnapshot({ value: `${chunk2M}2`, start: 0, end: 0 }, { forceCommit: true })
      // Undo 一次制造 redo 栈，再压入超大内容触发裁 redo + 裁 undo
      const undoEvt = {
        key: "z",
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault: vi.fn(),
        currentTarget: textarea,
      } as unknown as ReactKeyboardEvent<HTMLTextAreaElement>
      result.current.hook.handleUndoRedoKeyDown(undoEvt)
      result.current.hook.recordSnapshot({ value: "甲".repeat(4_500_000), start: 0, end: 0 }, { forceCommit: true })
      result.current.hook.recordSnapshot({ value: "乙".repeat(4_500_000), start: 0, end: 0 }, { forceCommit: true })
    })

    // 2. 清理带 :: 后缀的章节键 + justCleared 阻断 recordExternalReplacement
    clearChapterUndoHistory("C:/book/ch2.md")
    act(() => {
      result.current.hook.recordExternalReplacement({ value: "should-skip", start: 0, end: 0 })
    })

    // 3. 连续切换 >16 个章节触发 getOrCreateChapterStacks / touchChapterCache LRU 淘汰
    for (let i = 0; i < 19; i += 1) {
      rerender({ filePath: `C:/book/lru-${i}.md` })
      act(() => {
        result.current.hook.recordSnapshot({ value: `v-${i}`, start: 0, end: 0 }, { forceCommit: true })
      })
    }

    // 4. applySnapshot RAF 触发时 textareaRef.current === null 早退
    result.current.textareaRef.current = null
    for (const task of rafTasks) task()
    expect(setValue).toHaveBeenCalled()
  })

  it("covers preview-chapter-lifecycle-helpers LRU eviction and useChapterDebouncedSave branches", async () => {
    // 1. getCachedFrontmatter > 32 淘汰最旧条目
    for (let i = 0; i < 35; i += 1) {
      expect(getCachedFrontmatter(`---\ntitle: Ch ${i}\n---\nBody ${i}`).body).toContain(`Body ${i}`)
    }

    const writeCoordinator = getChapterWriteCoordinator()
    const saveTimerRef = { current: null as ReturnType<typeof setTimeout> | null }
    const lastLoadedRef = { current: "old-body" }
    const selectedFileRef = { current: "C:/proj-debounced/chapters/ch1.md" as string | null }
    const mountedRef = { current: true }
    const inFlightSaveRef = { current: null as InFlightSaveRecord | null }
    const bumpDataVersion = vi.fn()
    const clearFinalChapterSaveForPath = vi.fn()
    const setSaveStatus = vi.fn()
    const onBackgroundSaveFailed = vi.fn()
    const verifyBeforeWrite = vi.fn()
    const recordBaseline = vi.fn()
    const clearDiskConflictForPath = vi.fn()

    const { result } = renderHook(() =>
      useChapterDebouncedSave(
        {
          bumpDataVersion,
          clearFinalChapterSaveForPath,
          mountedRef,
          observedSeqFor: () => writeCoordinator.currentSequence(),
          project: { id: "p1", name: "P1", path: "C:/proj-debounced" } as never,
          saveTimerRef,
          setSaveStatus,
          t: ((k: string) => k) as never,
          writeCoordinator,
        },
        lastLoadedRef,
        selectedFileRef,
        { verifyBeforeWrite, recordBaseline, clearDiskConflictForPath },
        inFlightSaveRef,
        onBackgroundSaveFailed,
      ),
    )

    // Case A: diskGuard 返回 false + 已切换文件 -> onBackgroundSaveFailed(..., true)
    verifyBeforeWrite.mockResolvedValueOnce(false)
    selectedFileRef.current = "C:/proj-debounced/chapters/other.md"
    act(() => {
      result.current("C:/proj-debounced/chapters/ch1.md", "new-body", undefined, true)
    })
    await waitFor(() => {
      expect(onBackgroundSaveFailed).toHaveBeenCalledWith("C:/proj-debounced/chapters/ch1.md", "new-body", true)
    })

    // Case B: diskGuard 返回 true + 写盘成功 + 内容未变（contentChanged=false）且仍选中
    selectedFileRef.current = "C:/proj-debounced/chapters/ch1.md"
    verifyBeforeWrite.mockResolvedValueOnce(true)
    act(() => {
      result.current("C:/proj-debounced/chapters/ch1.md", "old-body", undefined, true)
    })
    await waitFor(() => {
      expect(recordBaseline).toHaveBeenCalledWith("C:/proj-debounced/chapters/ch1.md", "old-body")
    })
    expect(bumpDataVersion).not.toHaveBeenCalled()

    // Case C: 写盘抛 ChapterAdoptionUnavailableError("relocated") -> 静默忽略
    verifyBeforeWrite.mockResolvedValueOnce(true)
    mocks.writeFileAtomic.mockRejectedValueOnce(
      new ChapterAdoptionUnavailableError("relocated", {
        fromPath: "C:/proj-debounced/chapters/ch1.md",
        toPath: "C:/proj-debounced/chapters/ch1-renamed.md",
        intentId: 1,
        deleteIssued: true,
      }),
    )
    act(() => {
      result.current("C:/proj-debounced/chapters/ch1.md", "reloc-body", undefined, true)
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(onBackgroundSaveFailed).toHaveBeenCalledTimes(1)

    // Case D: 写盘抛普通错误且已切走 -> onBackgroundSaveFailed(..., false)
    verifyBeforeWrite.mockResolvedValueOnce(true)
    selectedFileRef.current = null
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("EIO write fail"))
    act(() => {
      result.current("C:/proj-debounced/chapters/ch1.md", "err-body", undefined, true)
    })
    await waitFor(() => {
      expect(onBackgroundSaveFailed).toHaveBeenCalledWith("C:/proj-debounced/chapters/ch1.md", "err-body", false)
    })

    // Case E: 写盘抛普通错误且仍选中 -> setSaveStatus
    verifyBeforeWrite.mockResolvedValueOnce(true)
    selectedFileRef.current = "C:/proj-debounced/chapters/ch1.md"
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("EACCES write fail"))
    act(() => {
      result.current("C:/proj-debounced/chapters/ch1.md", "err-selected-body", undefined, true)
    })
    await waitFor(() => {
      expect(setSaveStatus).toHaveBeenCalled()
    })

    // Case F: wasRelocatedSince -> 早退
    const oldSeq = writeCoordinator.currentSequence()
    const moveIntent = writeCoordinator.captureIntent("title", "C:/proj-debounced/chapters/ch1.md", oldSeq)
    writeCoordinator.noteRelocation(
      moveIntent,
      "C:/proj-debounced/chapters/ch1.md",
      "C:/proj-debounced/chapters/ch1-renamed.md",
    )
    const beforeCalls = mocks.writeFileAtomic.mock.calls.length
    act(() => {
      result.current("C:/proj-debounced/chapters/ch1.md", "stale-body", oldSeq, true)
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(mocks.writeFileAtomic.mock.calls.length).toBe(beforeCalls)
  })

  it("covers ChatPanelEmptyState novelMode, null llmConfig, unusable CTA click, usable model, and suggestion click branches", () => {
    const prev = useWikiStore.getState()
    const onSuggest = vi.fn()
    try {
      // 1. novelMode=true 且模型不可用 -> 显示配置 CTA，点击跳转设置 llm 分类，点击建议触发回调
      act(() => {
        useWikiStore.setState({
          novelMode: true,
          aiChatModel: "",
          providerConfigs: {},
          llmConfig: {
            ...prev.llmConfig,
            provider: "openai",
            apiKey: "",
            model: "",
          },
          activeView: "wiki",
          activeSettingsCategory: null,
        })
      })
      const view1 = render(<ChatPanelEmptyState onSuggest={onSuggest} />)
      fireEvent.click(screen.getByTestId("chat-empty-configure-model"))
      expect(useWikiStore.getState().activeSettingsCategory).toBe("llm")
      expect(useWikiStore.getState().activeView).toBe("settings")
      fireEvent.click(screen.getByText("novel.chat.suggestWorldview"))
      expect(onSuggest).toHaveBeenCalledWith("novel.chat.suggestWorldview")
      view1.unmount()

      // 2. novelMode=false 且 llmConfig=null / aiChatModel 与 providerConfigs 缺省 -> 走非小说建议且不显示 CTA
      act(() => {
        useWikiStore.setState({
          novelMode: false,
          llmConfig: null as never,
          aiChatModel: undefined as never,
          providerConfigs: undefined as never,
        })
      })
      const view2 = render(<ChatPanelEmptyState onSuggest={onSuggest} />)
      expect(screen.queryByTestId("chat-empty-configure-model")).toBeNull()
      fireEvent.click(screen.getByText("chat.suggestKnowledgeStructure"))
      expect(onSuggest).toHaveBeenCalledWith("chat.suggestKnowledgeStructure")
      view2.unmount()

      // 3. novelMode=false 且模型可用 -> 不显示 CTA
      act(() => {
        useWikiStore.setState({
          novelMode: false,
          aiChatModel: "",
          providerConfigs: {},
          llmConfig: {
            ...prev.llmConfig,
            provider: "openai",
            apiKey: "sk-usable",
            model: "gpt-5",
          },
        })
      })
      render(<ChatPanelEmptyState onSuggest={onSuggest} />)
      expect(screen.queryByTestId("chat-empty-configure-model")).toBeNull()
    } finally {
      act(() => {
        useWikiStore.setState({
          novelMode: prev.novelMode,
          llmConfig: prev.llmConfig,
          providerConfigs: prev.providerConfigs,
          aiChatModel: prev.aiChatModel,
          activeView: prev.activeView,
          activeSettingsCategory: prev.activeSettingsCategory,
        })
      })
    }
  })
})
