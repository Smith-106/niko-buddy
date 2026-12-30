// @vitest-environment jsdom
/**
 * use-review-rewrite.spec.tsx — AI 改写垂直簇的落盘失败路径与 DISC-007 安全/并发/生命周期回归测试。
 *
 * 目标行为：
 *   1) `handleApplyRewrite` 在 `writeFileAtomic` 失败时输出可见错误横幅且不推进版本/不写 issueState/不关框；
 *   2) 所有读写/恢复路径均先做 `isAllowedFindingTargetPath` 路径白名单拦截（fail-closed）；
 *   3) 章节读写在 `withProjectLock` 内执行 pre-write 磁盘冲突检测 + `writeFileAtomic`，写后触发 `invalidateChapterCache` 与非致命 `syncWikiFtsAfterWrite`；
 *   4) 同步写锁 + `rewriteBusyId` 拦截连点并发 RMW；
 *   5) 组件卸载或切换项目时立即取消在途异步改写/落盘，绝不写盘或污染新项目状态。
 */
import { describe, expect, it, vi, beforeEach } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(async () => ""),
  writeFileAtomic: vi.fn(async () => {}),
  generateReviewRewriteEdits: vi.fn(async () => [] as unknown[]),
  withProjectLock: vi.fn(),
  invalidateChapterCache: vi.fn(),
  syncWikiFtsAfterWrite: vi.fn(async () => {}),
  llmConfig: { provider: "custom", apiKey: "k", model: "m", customEndpoint: "https://x/v1" } as Record<string, unknown>,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    writeFileAtomic: mocks.writeFileAtomic,
  }
})

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  mocks.withProjectLock.mockImplementation((projectPath: string, fn: () => Promise<unknown>) =>
    actual.withProjectLock(projectPath, fn),
  )
  return {
    ...actual,
    withProjectLock: mocks.withProjectLock,
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    invalidateChapterCache: mocks.invalidateChapterCache,
  }
})

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: mocks.syncWikiFtsAfterWrite,
}))

vi.mock("@/lib/review-rewrite-plan", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/review-rewrite-plan")>()
  return {
    ...actual,
    generateReviewRewriteEdits: mocks.generateReviewRewriteEdits,
  }
})

vi.mock("@/lib/novel/tools", () => ({
  resolveDefaultModel: (cfg: unknown) => cfg,
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    getState: () => ({
      llmConfig: mocks.llmConfig,
    }),
  },
}))

import { useReviewRewrite, type ReviewRewriteDialogState } from "./use-review-rewrite"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"
import { logger } from "@/lib/utils"

const t = ((key: string) => key) as unknown as Parameters<typeof useReviewRewrite>[0]["t"]

const CHAPTER_PATH = "/P/wiki/chapters/chapter-001.md"

const ITEM = {
  id: "item-1",
  message: "第二段缺少转折",
  suggestion: "补一句过渡",
  evidence: "第二段。",
  targetPath: CHAPTER_PATH,
} as unknown as NovelReviewActionItem

const MARKDOWN = "第一段内容。\n第二段。\n第三段内容。"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeOptions(overrides: Record<string, unknown> = {}) {
  return {
    project: { id: "p1", path: "/P", name: "书" },
    issueState: { rewrites: {} },
    persistIssueState: vi.fn(async () => {}),
    showAiRewriteAlert: vi.fn(),
    t,
    bumpDataVersion: vi.fn(),
    selectedFile: null,
    setFileContent: vi.fn(),
    setPendingEditorHighlight: vi.fn(),
    setSelectedFile: vi.fn(),
    setActiveView: vi.fn(),
    ...overrides,
  } as unknown as Parameters<typeof useReviewRewrite>[0]
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.llmConfig = { provider: "custom", apiKey: "k", model: "m", customEndpoint: "https://x/v1" }
  mocks.readFile.mockResolvedValue(MARKDOWN)
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.syncWikiFtsAfterWrite.mockResolvedValue(undefined)
  mocks.generateReviewRewriteEdits.mockResolvedValue([
    { id: "e1", originalText: "第二段。", replacementText: "第二段，转折来了。" },
  ])
})

async function openDialog(options: ReturnType<typeof makeOptions>) {
  const hook = renderHook((props) => useReviewRewrite(props), { initialProps: options })
  await act(async () => {
    await hook.result.current.runNovelReviewAiRewrite(ITEM)
  })
  await waitFor(() => {
    expect(hook.result.current.rewriteDialog).not.toBeNull()
  })
  return hook
}

describe("useReviewRewrite handleApplyRewrite 落盘失败", () => {
  it("writeFileAtomic 抛错 → 错误横幅含原始诊断，且不推进版本/不写 issueState/不关框", async () => {
    const options = makeOptions()
    const hook = await openDialog(options)
    expect(
      (hook.result.current.rewriteDialog as ReviewRewriteDialogState).edits,
    ).toHaveLength(1)

    mocks.writeFileAtomic.mockRejectedValue(new Error("EACCES: permission denied"))
    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })

    expect(hook.result.current.rewriteError).toContain("EACCES: permission denied")
    expect(hook.result.current.rewriteError).toContain("common.operationFailed")
    expect(options.bumpDataVersion).not.toHaveBeenCalled()
    expect(options.persistIssueState).not.toHaveBeenCalled()
    expect(hook.result.current.rewriteDialog).not.toBeNull()
    expect(hook.result.current.rewriteBusyId).toBeNull()
  })

  it("先前失败后按钮被 rewriteError 挡住：不会再次尝试写盘（防重复提交）", async () => {
    const options = makeOptions()
    const hook = await openDialog(options)

    mocks.writeFileAtomic.mockRejectedValue(new Error("磁盘只读"))
    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })
    const attemptsAfterFailure = mocks.writeFileAtomic.mock.calls.length
    expect(attemptsAfterFailure).toBe(1)

    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })
    expect(mocks.writeFileAtomic.mock.calls.length).toBe(attemptsAfterFailure)
  })

  it("对照：写盘成功时清空错误、触发锁/缓存失效/FTS同步、推进版本并写回 issueState", async () => {
    const options = makeOptions()
    const hook = await openDialog(options)

    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })

    expect(mocks.withProjectLock).toHaveBeenCalledWith("/P", expect.any(Function))
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      CHAPTER_PATH,
      expect.stringContaining("第二段，转折来了。"),
    )
    expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("/P")
    expect(mocks.syncWikiFtsAfterWrite).toHaveBeenCalledWith("/P", [CHAPTER_PATH])
    expect(options.bumpDataVersion).toHaveBeenCalled()
    expect(options.persistIssueState).toHaveBeenCalled()
    expect(hook.result.current.rewriteError).toBeNull()
    expect(hook.result.current.rewriteDialog).toBeNull()
    expect(hook.result.current.rewriteBusyId).toBeNull()
  })

  it("覆盖 dialog 为空与无备份时的所有安全早退路径", async () => {
    const options = makeOptions()
    const hook = renderHook(() => useReviewRewrite(options))

    await act(async () => {
      await hook.result.current.handleApplyRewrite()
      await hook.result.current.handleRegenerateAllRewrite()
      await hook.result.current.handleRegenerateOneRewrite("e1")
      await hook.result.current.handleRestoreRewrite(ITEM)
      await hook.result.current.handleViewRewrite(ITEM)
      hook.result.current.handleRewriteEditReplacementChange("e1", "x")
      hook.result.current.handleRewriteEditIgnoredChange("e1", true)
      hook.result.current.handleIgnoreAllRewriteEdits()
      hook.result.current.handleEditAllRewriteEdits()
    })

    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.generateReviewRewriteEdits).not.toHaveBeenCalled()
    expect(hook.result.current.rewriteDialog).toBeNull()
  })

  it("覆盖忙态拦截、空有效编辑、全部忽略、重生成单条缺失及陈旧框竞态", async () => {
    const options = makeOptions()
    let resolvePending!: (v: unknown[]) => void
    mocks.generateReviewRewriteEdits.mockImplementationOnce(
      () => new Promise<unknown[]>((resolve) => { resolvePending = resolve }),
    )

    const hook = renderHook(() => useReviewRewrite(options))
    let runPromise!: Promise<void>
    await act(async () => {
      runPromise = hook.result.current.runNovelReviewAiRewrite(ITEM)
      await Promise.resolve()
    })

    // rewriteBusyId === ITEM.id 时 handleApplyRewrite 应早退
    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    resolvePending([{ id: "e1", originalText: "第二段。", replacementText: "第二段，新改写。" }])
    await act(async () => { await runPromise })

    const editId = hook.result.current.rewriteDialog!.edits[0]!.id
    act(() => {
      hook.result.current.handleRewriteEditReplacementChange(editId, "调整后")
      hook.result.current.handleRewriteEditIgnoredChange(editId, true)
      hook.result.current.handleRewriteEditIgnoredChange(editId, false)
      hook.result.current.handleEditAllRewriteEdits()
      hook.result.current.handleIgnoreAllRewriteEdits()
    })

    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })
    expect(hook.result.current.rewriteError).toBe("review.rewrite.errorNoActiveEdits")

    // 不存在的 editId 早退
    await act(async () => {
      await hook.result.current.handleRegenerateOneRewrite("missing-edit")
    })

    // 重生成单条期间被关闭弹窗 → setRewriteDialog 命中陈旧分支
    let resolveSingle!: (v: unknown[]) => void
    mocks.generateReviewRewriteEdits.mockImplementationOnce(
      () => new Promise<unknown[]>((resolve) => { resolveSingle = resolve }),
    )
    let singlePromise!: Promise<void>
    await act(async () => {
      singlePromise = hook.result.current.handleRegenerateOneRewrite(editId)
      await Promise.resolve()
      hook.result.current.setRewriteDialog(null)
    })
    resolveSingle([{ id: "e1", originalText: "第二段。", replacementText: "单条结果" }])
    await act(async () => { await singlePromise })
    expect(hook.result.current.rewriteDialog).toBeNull()
  })
})

describe("DISC-007 回归：路径白名单、同步忙锁、锁内冲突与 FTS 同步、卸载/切项目取消", () => {
  it("路径穿越与非章节目录路径在 run/apply/restore 均 fail-closed，零文件读写", async () => {
    const options = makeOptions({
      issueState: {
        rewrites: {
          "item-traversal:edit-1": {
            itemId: "item-traversal:edit-1",
            targetPath: "/P/wiki/chapters/../../../etc/passwd",
            evidence: "ev",
            originalText: "旧文",
            replacementText: "新文",
            updatedAt: "t",
          },
        },
      },
    })
    const hook = renderHook(() => useReviewRewrite(options))

    await act(async () => {
      await hook.result.current.runNovelReviewAiRewrite({
        ...ITEM,
        id: "item-traversal",
        targetPath: "/P/wiki/chapters/../../../etc/passwd",
      })
    })
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(mocks.generateReviewRewriteEdits).not.toHaveBeenCalled()
    expect(options.showAiRewriteAlert).toHaveBeenCalledWith("review.rewriteReadTargetFailed")

    await act(async () => {
      await hook.result.current.handleRestoreRewrite({
        ...ITEM,
        id: "item-traversal",
        targetPath: "/P/wiki/chapters/../../../etc/passwd",
      })
    })
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    // 若弹窗 targetPath 被篡改到非章节目录，handleApplyRewrite 也必须在读盘前拒绝
    act(() => {
      hook.result.current.setRewriteDialog({
        item: ITEM,
        targetPath: "/P/wiki/settings.md",
        chapterContent: MARKDOWN,
        edits: [{ id: "item-1:edit-1", originalText: "第二段。", replacementText: "新文", note: "", status: "pending", editing: false }],
      })
    })
    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(hook.result.current.rewriteError).toBe("review.rewriteReadTargetFailed")
  })

  it("handleApplyRewrite 与 handleRestoreRewrite 同步锁+rewriteBusyId 阻断连点并发 RMW", async () => {
    const options = makeOptions()
    const hook = await openDialog(options)

    const writeGate = deferred<void>()
    mocks.writeFileAtomic.mockReturnValueOnce(writeGate.promise)

    let firstApply!: Promise<void>
    let secondApply!: Promise<void>
    await act(async () => {
      // 同步连点两次：第二次在 React 尚未重渲染前即被 inFlightRef 拦截
      firstApply = hook.result.current.handleApplyRewrite()
      secondApply = hook.result.current.handleApplyRewrite()
      await Promise.resolve()
    })
    expect(hook.result.current.rewriteBusyId).toBe(ITEM.id)
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1))

    writeGate.resolve(undefined)
    await act(async () => {
      await Promise.all([firstApply, secondApply])
    })
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(hook.result.current.rewriteBusyId).toBeNull()

    // 同步测试 handleRestoreRewrite 连点锁
    const restoreOptions = makeOptions({
      issueState: {
        rewrites: {
          "item-1:edit-1": {
            itemId: "item-1:edit-1",
            targetPath: CHAPTER_PATH,
            evidence: "第二段。",
            originalText: "第二段。",
            replacementText: "第二段，转折来了。",
            updatedAt: "t",
          },
        },
      },
    })
    mocks.readFile.mockResolvedValue("第一段内容。\n第二段，转折来了。\n第三段内容。")
    const restoreGate = deferred<void>()
    mocks.writeFileAtomic.mockClear()
    mocks.writeFileAtomic.mockReturnValueOnce(restoreGate.promise)

    const restoreHook = renderHook(() => useReviewRewrite(restoreOptions))
    let r1!: Promise<void>
    let r2!: Promise<void>
    await act(async () => {
      r1 = restoreHook.result.current.handleRestoreRewrite(ITEM)
      r2 = restoreHook.result.current.handleRestoreRewrite(ITEM)
      await Promise.resolve()
    })
    expect(restoreHook.result.current.rewriteBusyId).toBe(ITEM.id)
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1))

    restoreGate.resolve(undefined)
    await act(async () => {
      await Promise.all([r1, r2])
    })
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(restoreHook.result.current.rewriteBusyId).toBeNull()
  })

  it("pre-write 磁盘冲突检测阻断脏写回；非致命 FTS 同步失败仅 logger.warn 不阻断成功", async () => {
    const options = makeOptions()
    const hook = await openDialog(options)

    // 冲突场景：第一次 readFile 读到旧内容，写前复检读到外部新改动
    mocks.readFile
      .mockResolvedValueOnce(MARKDOWN)
      .mockResolvedValueOnce(`${MARKDOWN}\n外部新写入内容`)
    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(hook.result.current.rewriteError).toBe("review.rewriteApplyFailed")
    expect(options.bumpDataVersion).not.toHaveBeenCalled()

    // 清除错误后重试，模拟 FTS 同步失败 → 仍应写盘成功并记录 logger.warn
    act(() => { hook.result.current.setRewriteError(null) })
    mocks.readFile.mockResolvedValue(MARKDOWN)
    mocks.syncWikiFtsAfterWrite.mockRejectedValueOnce(new Error("fts locked"))
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    await act(async () => {
      await hook.result.current.handleApplyRewrite()
    })
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("/P")
    expect(warnSpy).toHaveBeenCalledWith(
      "UseReviewRewrite",
      "syncWikiFtsAfterWrite failed",
      expect.objectContaining({ path: CHAPTER_PATH, error: "fts locked" }),
    )
    expect(options.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(hook.result.current.rewriteDialog).toBeNull()
    warnSpy.mockRestore()
  })

  it("组件卸载或切换项目时立即取消在途 apply，不落盘、不污染新项目状态", async () => {
    // 1) 卸载取消
    const unmountOptions = makeOptions()
    const unmountHook = await openDialog(unmountOptions)
    const readGate1 = deferred<string>()
    mocks.readFile.mockReturnValueOnce(readGate1.promise)

    let applyPromise1!: Promise<void>
    await act(async () => {
      applyPromise1 = unmountHook.result.current.handleApplyRewrite()
      await Promise.resolve()
    })
    unmountHook.unmount()
    readGate1.resolve(MARKDOWN)
    await act(async () => { await applyPromise1 })

    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(unmountOptions.bumpDataVersion).not.toHaveBeenCalled()
    expect(unmountOptions.persistIssueState).not.toHaveBeenCalled()

    // 2) 切换项目取消
    const switchOptions = makeOptions()
    const switchHook = await openDialog(switchOptions)
    const readGate2 = deferred<string>()
    mocks.readFile.mockReturnValueOnce(readGate2.promise)

    let applyPromise2!: Promise<void>
    await act(async () => {
      applyPromise2 = switchHook.result.current.handleApplyRewrite()
      await Promise.resolve()
    })
    switchHook.rerender(makeOptions({ project: { id: "p2", path: "/P2", name: "新书" } }))
    readGate2.resolve(MARKDOWN)
    await act(async () => { await applyPromise2 })

    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(switchOptions.bumpDataVersion).not.toHaveBeenCalled()
    expect(switchOptions.persistIssueState).not.toHaveBeenCalled()
    expect(switchHook.result.current.rewriteDialog).toBeNull()
    expect(switchHook.result.current.rewriteBusyId).toBeNull()
  })

  it("#159.1: 无可用模型时走 ACP writer 槽预填审校改写任务且严守 autoSend: false", async () => {
    const { useAntigravityAcpStore } = await import("@/stores/antigravity-acp-store")
    const acp = useAntigravityAcpStore.getState()
    const handoffSpy = vi.spyOn(acp, "requestSlotHandoff")
    const composerSpy = vi.spyOn(acp, "setComposerText")
    mocks.llmConfig = { provider: "openai", apiKey: "", model: "" }
    const options = makeOptions()
    const hook = renderHook(() => useReviewRewrite(options))

    await act(async () => {
      await hook.result.current.runNovelReviewAiRewrite(ITEM)
    })

    expect(options.showAiRewriteAlert).toHaveBeenCalledWith("review.rewrite.alertNoModel")
    expect(handoffSpy).toHaveBeenCalledWith("writer")
    expect(composerSpy).toHaveBeenCalledWith(expect.stringContaining("第二段缺少转折"))
    expect(options.setActiveView).toHaveBeenCalledWith("antigravityAcp")
    expect(useAntigravityAcpStore.getState().slots.writer.prompting).toBe(false)
    expect(mocks.generateReviewRewriteEdits).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    const direct = hook.result.current.prefillReviewRewriteInAcp(ITEM)
    expect(direct.slot).toBe("writer")
    expect(direct.autoSend).toBe(false)
    expect(direct.prompt).toContain(CHAPTER_PATH)
    handoffSpy.mockRestore()
    composerSpy.mockRestore()
  })
})
