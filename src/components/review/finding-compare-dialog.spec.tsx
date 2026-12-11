// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test-helpers/component-test-utils"
import { FindingCompareDialog, type FindingCompareDialogProps } from "./finding-compare-dialog"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"

const mocks = vi.hoisted(() => {
  let resolveGenerate: ((eds: unknown[]) => void) | null = null
  let rejectGenerate: ((err: unknown) => void) | null = null
  return {
    generateReviewRewriteEdits: vi.fn(),
    applyReviewRewriteEditsToMarkdown: vi.fn(),
    writeFindingRewriteDraft: vi.fn(async () => {}),
    acceptFindingRewriteDraft: vi.fn(async () => {}),
    rejectFindingRewriteDraft: vi.fn(async () => {}),
    reviewChapter: vi.fn(),
    writeFileAtomic: vi.fn(async () => {}),
    readFile: vi.fn(async () => CHAPTER),
    t: vi.fn((key: string) => key),
    resolveGenerate,
    rejectGenerate,
  }
})

vi.mock("@/lib/review-rewrite-plan", () => ({
  generateReviewRewriteEdits: mocks.generateReviewRewriteEdits,
  applyReviewRewriteEditsToMarkdown: mocks.applyReviewRewriteEditsToMarkdown,
}))

vi.mock("@/lib/novel/novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/novel-session-status")>()
  return {
    ...actual,
      writeFindingRewriteDraft: mocks.writeFindingRewriteDraft,
      acceptFindingRewriteDraft: mocks.acceptFindingRewriteDraft,
      rejectFindingRewriteDraft: mocks.rejectFindingRewriteDraft,
    
  }
})

// finding-compare-dialog.tsx 从领域公开子入口 @/lib/novel/review 导入 reviewChapter；
// 直接 mock 公开入口避免 control-plane -> campaign-runner-helpers -> review-adapter
// 的 importOriginal 重入窗口导致 review/index.ts 绑定到未 mock 的真实 reviewChapter。
vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    reviewChapter: mocks.reviewChapter,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      writeFileAtomic: mocks.writeFileAtomic,
      readFile: mocks.readFile,
    
  }
})

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children, onOpenChange }: any) => (
    <div data-testid="dialog" data-open={String(open)}>
      {open ? children : null}
      <button type="button" data-testid="dialog-open" onClick={() => onOpenChange(true)}>
        open-change-true
      </button>
      <button type="button" data-testid="dialog-close" onClick={() => onOpenChange(false)}>
        open-change-false
      </button>
    </div>
  ),
  DialogContent: ({ children }: any) => <div data-testid="dialog-content">{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
}))

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, disabled, variant }: any) => (
    <button type="button" onClick={onClick} disabled={disabled} data-variant={variant}>
      {children}
    </button>
  ),
}))

vi.mock("@/components/novel/monaco-diff-editor", () => ({
  MonacoDiffEditor: ({ original, modified, onModifiedChange }: any) => (
    <div>
      <span data-testid="diff-original">{original}</span>
      <span data-testid="diff-modified">{modified}</span>
      <button type="button" data-testid="diff-modify" onClick={() => onModifiedChange("新改写文本")}>
        modify
      </button>
    </div>
  ),
}))

const FINDING: NovelReviewActionItem = {
  id: "f1",
  severity: "high",
  reviewSeverity: "error",
  source: "review",
  message: "证据不一致",
  detail: "细节",
  evidence: "原文片段甲",
  secondaryEvidence: "次要证据",
  suggestion: "建议改法",
  targetPath: "chapters/ch1.md",
}

const EDITS = [
  { id: "e1", originalText: "原文片段甲", replacementText: "替换文本乙" },
  { id: "e2", originalText: "第二段原文", replacementText: "第二段替换" },
]

const CHAPTER = "## 第一章\n\n原文片段甲与第二段原文都在这。\n"

function baseProps(): FindingCompareDialogProps {
  return {
    open: true,
    finding: FINDING,
    chapterContent: CHAPTER,
    llmConfig: { provider: "openai", apiKey: "k", model: "m", ollamaUrl: "" } as never,
    projectPath: "/proj",
    sessionId: "s1",
    onClose: vi.fn(),
    onAccept: vi.fn(),
    onReject: vi.fn(),
  }
}

describe("FindingCompareDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.generateReviewRewriteEdits.mockResolvedValue(EDITS)
    mocks.applyReviewRewriteEditsToMarkdown.mockReturnValue({ markdown: CHAPTER, applied: [], ok: true } as never)
    mocks.reviewChapter.mockResolvedValue([])
    mocks.writeFindingRewriteDraft.mockResolvedValue(undefined)
    mocks.acceptFindingRewriteDraft.mockResolvedValue(undefined)
    mocks.rejectFindingRewriteDraft.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.readFile.mockResolvedValue(CHAPTER)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    cleanup()
  })

  it("open=false：不触发生成，对话框内容不渲染", () => {
    render(<FindingCompareDialog {...baseProps()} open={false} />)
    expect(mocks.generateReviewRewriteEdits).not.toHaveBeenCalled()
    expect(screen.getByTestId("dialog")).toHaveAttribute("data-open", "false")
    expect(screen.queryByText("对比改写")).not.toBeInTheDocument()
  })

  it("open=true：生成 loading → 成功写入 pending draft 并展示 diff；Dialog 关闭回调", async () => {
    const onClose = vi.fn()
    const props = baseProps()
    props.onClose = onClose
    render(<FindingCompareDialog {...props} />)

    // 初始 loading
    expect(screen.getByText("生成改写中…")).toBeInTheDocument()

    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())
    expect(screen.getByTestId("prose-diff-viewer")).toHaveTextContent("原文片段甲")
    expect(screen.getByTestId("prose-diff-viewer")).toHaveTextContent("替换文本乙")
    fireEvent.click(screen.getByTestId("finding-diff-mode-monaco"))
    expect(await screen.findByTestId("diff-original")).toHaveTextContent("原文片段甲")
    expect(screen.getByTestId("diff-modified")).toHaveTextContent("替换文本乙")
    expect(mocks.writeFindingRewriteDraft).toHaveBeenCalledWith("/proj", "s1", {
      chapterId: "chapters/ch1.md",
      originalText: "原文片段甲",
      replacementText: "替换文本乙",
      findingId: "f1",
    })

    // Dialog onOpenChange(false) → onClose；onOpenChange(true) → 不触发
    fireEvent.click(screen.getByTestId("dialog-close"))
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("dialog-open"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("生成 0 条 edits → 显示未定位提示且不写 draft", async () => {
    mocks.generateReviewRewriteEdits.mockResolvedValue([])
    render(<FindingCompareDialog {...baseProps()} />)
    await waitFor(() =>
      expect(screen.getByText("未在正文中定位到证据片段，请手动选择原文后重试")).toBeInTheDocument(),
    )
    expect(mocks.writeFindingRewriteDraft).not.toHaveBeenCalled()
    expect(screen.queryByText("暂无改写建议")).not.toBeInTheDocument()
  })

  it("pending draft 写入失败 → errorMsg（Error 实例）", async () => {
    mocks.writeFindingRewriteDraft.mockRejectedValueOnce(new Error("write-fail"))
    render(<FindingCompareDialog {...baseProps()} />)
    await waitFor(() => expect(screen.getByText("write-fail")).toBeInTheDocument())
  })

  it("生成异常：Error 实例取 message；非 Error 用 String 化", async () => {
    mocks.generateReviewRewriteEdits.mockRejectedValueOnce(new Error("gen-fail"))
    const first = render(<FindingCompareDialog {...baseProps()} />)
    await waitFor(() => expect(screen.getByText("gen-fail")).toBeInTheDocument())
    first.unmount()

    mocks.generateReviewRewriteEdits.mockRejectedValueOnce("raw-fail")
    const second = render(<FindingCompareDialog {...baseProps()} />)
    await waitFor(() => expect(screen.getByText("raw-fail")).toBeInTheDocument())
    second.unmount()
  })

  it("open 后立即关闭：cancelled 丢弃异步结果", async () => {
    let resolveGenerate!: (eds: unknown[]) => void
    mocks.generateReviewRewriteEdits.mockReturnValue(
      new Promise((resolve) => {
        resolveGenerate = resolve
      }),
    )
    const { rerender, unmount } = render(<FindingCompareDialog {...baseProps()} />)
    rerender(<FindingCompareDialog {...baseProps()} open={false} />)
    await act(async () => {
      resolveGenerate(EDITS)
    })
    expect(mocks.writeFindingRewriteDraft).not.toHaveBeenCalled()
    unmount()
  })

  it("生成挂起期间关闭，随后 reject → 外层 catch 的 cancelled 分支直接 return", async () => {
    let rejectGenerate!: (err: unknown) => void
    mocks.generateReviewRewriteEdits.mockReturnValue(
      new Promise((_, reject) => {
        rejectGenerate = reject
      }),
    )
    const { rerender, unmount } = render(<FindingCompareDialog {...baseProps()} />)
    rerender(<FindingCompareDialog {...baseProps()} open={false} />)
    await act(async () => {
      rejectGenerate(new Error("late-gen-fail"))
    })
    // cancelled → 不写入 errorMsg，DOM 无错误文案
    expect(screen.queryByText("late-gen-fail")).not.toBeInTheDocument()
    expect(mocks.writeFindingRewriteDraft).not.toHaveBeenCalled()
    unmount()
  })

  it("draft 写入挂起期间关闭，随后 reject → catch 的 !cancelled 分支跳过", async () => {
    let rejectDraft!: (err: unknown) => void
    mocks.writeFindingRewriteDraft.mockReturnValue(
      new Promise((_, reject) => {
        rejectDraft = reject
      }),
    )
    const { rerender, unmount } = render(<FindingCompareDialog {...baseProps()} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())
    rerender(<FindingCompareDialog {...baseProps()} open={false} />)
    await act(async () => {
      rejectDraft(new Error("late-draft-fail"))
    })
    expect(screen.queryByText("late-draft-fail")).not.toBeInTheDocument()
    unmount()
  })

  it("pending draft 写入失败（非 Error）→ String 化错误文案", async () => {
    mocks.writeFindingRewriteDraft.mockRejectedValueOnce("draft-boom")
    render(<FindingCompareDialog {...baseProps()} />)
    await waitFor(() => expect(screen.getByText("draft-boom")).toBeInTheDocument())
  })

  it("取消按钮 → onClose；拒绝按钮 → rejectFindingRewriteDraft + onReject", async () => {
    const props = baseProps()
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("取消"))
    expect(props.onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText("拒绝"))
    await waitFor(() => expect(mocks.rejectFindingRewriteDraft).toHaveBeenCalledWith("/proj", "s1"))
    expect(props.onReject).toHaveBeenCalledTimes(1)
  })

  it("接受：门控通过 → 写回章节文件 + acceptFindingRewriteDraft + onAccept（多 edit 时仅首条替换 modifiedText）", async () => {
    const props = baseProps()
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    // 切至 Monaco 精修编辑 → modifiedText 变化
    fireEvent.click(screen.getByTestId("finding-diff-mode-monaco"))
    fireEvent.click(await screen.findByTestId("diff-modify"))

    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledWith("chapters/ch1.md", CHAPTER))
    expect(mocks.readFile).toHaveBeenCalledWith("chapters/ch1.md")
    expect(mocks.acceptFindingRewriteDraft).toHaveBeenCalledWith("/proj", "s1")
    expect(props.onAccept).toHaveBeenCalledTimes(1)

    const [chapterArg, finalEdits] = mocks.applyReviewRewriteEditsToMarkdown.mock.calls[0] as unknown as [
      string,
      { replacementText: string }[],
    ]
    expect(chapterArg).toBe(CHAPTER)
    expect(finalEdits[0].replacementText).toBe("新改写文本")
    expect(finalEdits[1].replacementText).toBe("第二段替换")
    expect(mocks.reviewChapter).toHaveBeenCalledWith(
      "/proj",
      CHAPTER,
      1,
      { llmConfig: props.llmConfig },
      undefined,
    )
  })

  it("接受：TOCTOU 校验检测到门控期间磁盘变更 → 阻断写回不覆写用户编辑", async () => {
    mocks.readFile
      .mockResolvedValueOnce(CHAPTER)
      .mockResolvedValueOnce("## 第一章\n\n用户刚手动保存的新正文。\n")
    const props = baseProps()
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() =>
      expect(screen.getByText("无法将改写锚点应用到当前章节正文，请检查后重试。")).toBeInTheDocument(),
    )
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.acceptFindingRewriteDraft).not.toHaveBeenCalled()
    expect(props.onAccept).not.toHaveBeenCalled()
  })

  it("接受：越界 targetPath（CWE-22）→ 阻断读取与写回", async () => {
    const props = baseProps()
    props.finding = { ...FINDING, targetPath: "../.niko-buddy/mcp-config.json" }
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() =>
      expect(screen.getByText("读取目标章节最新内容失败，为避免覆盖已取消写回。")).toBeInTheDocument(),
    )
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(props.onAccept).not.toHaveBeenCalled()
  })

  it("父组件重渲染传入新 llmConfig 对象引用时不重复调用 LLM 也不清空用户修改", async () => {
    const props = baseProps()
    const { rerender } = render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())
    expect(mocks.generateReviewRewriteEdits).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("finding-diff-mode-monaco"))
    fireEvent.click(await screen.findByTestId("diff-modify"))
    expect(screen.getByTestId("diff-modified")).toHaveTextContent("新改写文本")

    rerender(
      <FindingCompareDialog
        {...props}
        llmConfig={{ ...props.llmConfig }}
      />,
    )
    expect(mocks.generateReviewRewriteEdits).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("diff-modified")).toHaveTextContent("新改写文本")
  })

  it("拒绝：rejectFindingRewriteDraft 抛错时展示错误且不误调 onReject", async () => {
    mocks.rejectFindingRewriteDraft.mockRejectedValueOnce(new Error("reject-boom"))
    const props = baseProps()
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("拒绝"))
    await waitFor(() => expect(screen.getByText("reject-boom")).toBeInTheDocument())
    expect(props.onReject).not.toHaveBeenCalled()
  })

  it("接受：写回章节文件失败 → errorMsg，不 accept", async () => {
    mocks.writeFileAtomic.mockRejectedValue(new Error("disk full"))
    const props = baseProps()
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("finding-diff-mode-monaco"))
    fireEvent.click(await screen.findByTestId("diff-modify"))
    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() => expect(screen.getByText("disk full")).toBeInTheDocument())
    expect(mocks.acceptFindingRewriteDraft).not.toHaveBeenCalled()
    expect(props.onAccept).not.toHaveBeenCalled()
  })

  it("接受：rewritten.ok=false（锚点部分失败）→ 展示阻断，不写回不 accept", async () => {
    mocks.applyReviewRewriteEditsToMarkdown.mockReturnValue({
      markdown: CHAPTER,
      applied: [],
      ok: false,
      failed: [{ id: "e1", originalText: "原文片段甲", replacementText: "替换文本乙" }],
    } as never)
    const props = baseProps()
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("finding-diff-mode-monaco"))
    fireEvent.click(await screen.findByTestId("diff-modify"))
    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() =>
      expect(screen.getByText("无法将改写锚点应用到当前章节正文，请检查后重试。")).toBeInTheDocument(),
    )
    expect(mocks.reviewChapter).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.acceptFindingRewriteDraft).not.toHaveBeenCalled()
  })

  it("接受：重读 targetPath 失败 → errorMsg，不写回不 accept", async () => {
    mocks.readFile.mockRejectedValue(new Error("no such file"))
    const props = baseProps()
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("finding-diff-mode-monaco"))
    fireEvent.click(await screen.findByTestId("diff-modify"))
    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() =>
      expect(screen.getByText("读取目标章节最新内容失败，为避免覆盖已取消写回。")).toBeInTheDocument(),
    )
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.acceptFindingRewriteDraft).not.toHaveBeenCalled()
  })

  it("接受：门控阻断（severity=error）→ 展示阻断列表，不 accept", async () => {
    const props = baseProps()
    mocks.reviewChapter.mockResolvedValue([
      { severity: "error", message: "连续性错误" },
      { severity: "warning", message: "轻度警告" },
    ] as never)
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() => expect(screen.getByText("连续性错误")).toBeInTheDocument())
    expect(screen.queryByText("轻度警告")).not.toBeInTheDocument()
    expect(screen.getByText(/1 个阻断问题/)).toBeInTheDocument()
    expect(mocks.acceptFindingRewriteDraft).not.toHaveBeenCalled()
    expect(props.onAccept).not.toHaveBeenCalled()
  })

  it("接受：reviewChapter 抛错 → errorMsg，不 accept", async () => {
    const props = baseProps()
    mocks.reviewChapter.mockRejectedValue(new Error("gate-fail"))
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() => expect(screen.getByText("gate-fail")).toBeInTheDocument())
    expect(mocks.acceptFindingRewriteDraft).not.toHaveBeenCalled()
    expect(props.onAccept).not.toHaveBeenCalled()
  })

  it("接受：reviewChapter 抛非 Error → String 化错误文案", async () => {
    const props = baseProps()
    mocks.reviewChapter.mockRejectedValue("gate-boom")
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() => expect(screen.getByText("gate-boom")).toBeInTheDocument())
    expect(props.onAccept).not.toHaveBeenCalled()
  })

  it("门控回检进行中：按钮禁用且文案变化", async () => {
    const props = baseProps()
    let resolveReview!: (v: unknown) => void
    mocks.reviewChapter.mockReturnValue(
      new Promise((resolve) => {
        resolveReview = resolve
      }),
    )
    render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("接受改写"))
    const acceptBtn = screen.getByText("门控回检中…") as HTMLButtonElement
    expect(acceptBtn.disabled).toBe(true)
    await act(async () => {
      resolveReview([])
    })
    await waitFor(() => expect(props.onAccept).toHaveBeenCalledTimes(1))
  })

  it("无 edits 时接受按钮禁用", async () => {
    mocks.generateReviewRewriteEdits.mockResolvedValue([])
    render(<FindingCompareDialog {...baseProps()} />)
    await waitFor(() => expect(screen.getByText("未在正文中定位到证据片段，请手动选择原文后重试")).toBeInTheDocument())
    const acceptBtn = screen.getByText("接受改写") as HTMLButtonElement
    expect(acceptBtn.disabled).toBe(true)
  })

  it("edit 缺 originalText 时 diff 展示空串（源码 ?? 兜底）", async () => {
    mocks.generateReviewRewriteEdits.mockResolvedValue([
      { id: "e1", originalText: undefined as unknown as string, replacementText: "替换文本" },
    ])
    render(<FindingCompareDialog {...baseProps()} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("finding-diff-mode-monaco"))
    expect(await screen.findByTestId("diff-original")).toHaveTextContent("")
    expect(screen.getByTestId("diff-modified")).toHaveTextContent("替换文本")
    expect(mocks.writeFindingRewriteDraft).toHaveBeenCalledWith("/proj", "s1", {
      chapterId: "chapters/ch1.md",
      originalText: undefined,
      replacementText: "替换文本",
      findingId: "f1",
    })
  })

  it("CONFIRM-002: 门控回检进行中关闭/卸载弹窗后，异步 reviewChapter 返回不得覆写磁盘或翻回 accepted", async () => {
    const props = baseProps()
    let resolveReview!: (v: unknown) => void
    mocks.reviewChapter.mockReturnValue(
      new Promise((resolve) => {
        resolveReview = resolve
      }),
    )
    const view = render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())

    fireEvent.click(screen.getByText("接受改写"))
    await waitFor(() => expect((screen.getByText("门控回检中…") as HTMLButtonElement).disabled).toBe(true))
    // 门控期间 Cancel/Reject 禁用且 onOpenChange(false) 被拦截
    expect((screen.getByText("取消") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByText("拒绝") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId("dialog-close"))
    expect(props.onClose).not.toHaveBeenCalled()

    // 卸载后 reviewChapter 返回：不得写盘、不得 acceptFindingRewriteDraft、不得调用 onAccept
    view.unmount()
    await act(async () => {
      resolveReview([])
    })
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.acceptFindingRewriteDraft).not.toHaveBeenCalled()
    expect(props.onAccept).not.toHaveBeenCalled()
  })

  it("CONFIRM-002: chapterContent 为空时从磁盘目标路径读取正文生成改写，且草稿写失败时阻断接受", async () => {
    mocks.readFile.mockResolvedValue("磁盘真实章节：原文片段甲")
    mocks.writeFindingRewriteDraft.mockRejectedValueOnce(new Error("draft disk full"))
    const props = { ...baseProps(), chapterContent: "" }
    render(<FindingCompareDialog {...props} />)

    await waitFor(() => expect(mocks.generateReviewRewriteEdits).toHaveBeenCalled())
    expect(mocks.readFile).toHaveBeenCalledWith("chapters/ch1.md")
    expect(mocks.generateReviewRewriteEdits.mock.calls[0]?.[1]).toBe("磁盘真实章节：原文片段甲")
    await waitFor(() => expect(screen.getByText("draft disk full")).toBeInTheDocument())
    expect((screen.getByText("接受改写") as HTMLButtonElement).disabled).toBe(true)
  })

  it("FINAL-002: 切换 finding 重新生成期间立即清空旧 edits 并禁用接受按钮", async () => {
    const props = baseProps()
    const view = render(<FindingCompareDialog {...props} />)
    await waitFor(() => expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument())
    expect((screen.getByText("接受改写") as HTMLButtonElement).disabled).toBe(false)

    // 切换到新 finding，令新生成挂起
    mocks.generateReviewRewriteEdits.mockReturnValueOnce(new Promise(() => {}))
    view.rerender(
      <FindingCompareDialog
        {...props}
        finding={{ ...props.finding, id: "f2", targetPath: "chapters/ch2.md" }}
      />,
    )
    expect((screen.getByText("接受改写") as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId("prose-diff-viewer")).not.toBeInTheDocument()
  })
})
