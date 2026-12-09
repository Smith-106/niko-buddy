// @vitest-environment jsdom
/**
 * BookAnalysisInputDialog — 拆书作品导入对话框。
 * 覆盖：空路径提交报错、选文件成功/取消/非字符串/抛错、提交成功回调、取消重置、i18n 文案渲染。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { loadDepthPreference, saveDepthPreference } from "@/lib/novel/book-analysis"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"

const dialogMocks = vi.hoisted(() => ({
  openDialog: vi.fn<(options?: unknown) => Promise<string | string[] | null>>(async () => null),
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  // NOTE: props（含 onKeyDown）必须透传——组件把 Enter 提交挂在 DialogContent 上，
  // 不透传则 Enter/IME 守卫分支在测试中永不可达。
  DialogContent: ({ children, ...rest }: React.HTMLAttributes<HTMLDivElement> & { children?: React.ReactNode }) => (
    <div {...rest}>{children}</div>
  ),
  DialogHeader: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/ui/button", () => ({
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...props} />,
}))

vi.mock("@/components/ui/input", () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}))

vi.mock("@/components/ui/label", () => ({
  Label: ({ children }: { children: React.ReactNode }) => <label>{children}</label>,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    pickOpen: dialogMocks.openDialog,
  }
})

import { BookAnalysisInputDialog } from "./book-analysis-input-dialog"

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  dialogMocks.openDialog.mockResolvedValue(null)
})

afterEach(() => cleanup())

function renderDialog(props: Partial<Parameters<typeof BookAnalysisInputDialog>[0]> = {}) {
  const base = {
    open: true,
    onOpenChange: vi.fn(),
    onSubmit: vi.fn(),
  }
  const merged = { ...base, ...props }
  render(<BookAnalysisInputDialog open={merged.open} onOpenChange={merged.onOpenChange} onSubmit={merged.onSubmit} />)
  return merged
}

describe("BookAnalysisInputDialog", () => {
  it("shows an error when submitting with an empty path", () => {
    renderDialog()
    fireEvent.click(screen.getByRole("button", { name: /开始拆书/ }))
    expect(screen.getByText(/请选择一个小说文件/)).toBeInTheDocument()
  })

  it("selects a file via the browse button and submits the config", async () => {
    const onSubmit = vi.fn()
    renderDialog({ onSubmit })
    dialogMocks.openDialog.mockResolvedValue("E:/Novel/凡人修仙传.txt")
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    expect(await screen.findByDisplayValue("E:/Novel/凡人修仙传.txt")).toBeInTheDocument()
    expect(dialogMocks.openDialog).toHaveBeenCalledWith({
      multiple: false,
      filters: [
        {
          name: "支持的小说文件",
          extensions: expect.arrayContaining(["txt", "md", "html", "htm", "epub"]),
        },
      ],
    })

    // 先制造一次空提交错误，再成功提交验证错误被清除
    fireEvent.click(screen.getByRole("button", { name: /开始拆书/ }))
    expect(onSubmit).toHaveBeenCalledWith({ sourceType: "file", sourcePath: "E:/Novel/凡人修仙传.txt", depth: "standard" })
    expect(screen.queryByText(/请选择一个小说文件/)).not.toBeInTheDocument()
    // 表单重置
    await waitFor(() => expect(screen.queryByDisplayValue("E:/Novel/凡人修仙传.txt")).not.toBeInTheDocument())
  })

  it("supports selecting .html/.htm/.epub files and submits", async () => {
    const onSubmit = vi.fn()
    renderDialog({ onSubmit })
    dialogMocks.openDialog.mockResolvedValue("E:/Novel/归途.epub")
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    expect(await screen.findByDisplayValue("E:/Novel/归途.epub")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /开始拆书/ }))
    expect(onSubmit).toHaveBeenCalledWith({ sourceType: "file", sourcePath: "E:/Novel/归途.epub", depth: "standard" })
  })

  it("ignores a null selection from the file dialog", async () => {
    renderDialog()
    dialogMocks.openDialog.mockResolvedValue(null)
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    await waitFor(() => expect(dialogMocks.openDialog).toHaveBeenCalled())
    expect(screen.getByPlaceholderText(/点击右侧按钮选择小说文件/)).toHaveValue("")
  })

  it("ignores a non-string selection (e.g. array path)", async () => {
    renderDialog()
    dialogMocks.openDialog.mockResolvedValue(["E:/a.txt"])
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    await waitFor(() => expect(dialogMocks.openDialog).toHaveBeenCalled())
    expect(screen.getByPlaceholderText(/点击右侧按钮选择小说文件/)).toHaveValue("")
  })

  it("clears the error after a successful file selection", async () => {
    renderDialog()
    fireEvent.click(screen.getByRole("button", { name: /开始拆书/ }))
    expect(screen.getByText(/请选择一个小说文件/)).toBeInTheDocument()
    dialogMocks.openDialog.mockResolvedValue("E:/book.txt")
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    await waitFor(() => expect(screen.queryByText(/请选择一个小说文件/)).not.toBeInTheDocument())
  })

  it("reports a selection failure with console.error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    renderDialog()
    dialogMocks.openDialog.mockRejectedValue(new Error("denied"))
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    expect(await screen.findByText("选择文件失败")).toBeInTheDocument()
    expect(errorSpy).toHaveBeenCalledWith(expect.any(Error))
    errorSpy.mockRestore()
  })

  it("cancels: clears state and closes the dialog", () => {
    const onOpenChange = vi.fn()
    renderDialog({ onOpenChange })
    fireEvent.click(screen.getByRole("button", { name: /取消/ }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("clears error and path when cancelling after an error", async () => {
    const onOpenChange = vi.fn()
    renderDialog({ onOpenChange })
    fireEvent.click(screen.getByRole("button", { name: /开始拆书/ }))
    expect(screen.getByText(/请选择一个小说文件/)).toBeInTheDocument()
    dialogMocks.openDialog.mockResolvedValue("E:/book.txt")
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    await screen.findByDisplayValue("E:/book.txt")
    fireEvent.click(screen.getByRole("button", { name: /取消/ }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    await waitFor(() => expect(screen.queryByDisplayValue("E:/book.txt")).not.toBeInTheDocument())
    expect(screen.queryByText(/请选择一个小说文件/)).not.toBeInTheDocument()
  })

  it("renders the informational copy", () => {
    renderDialog()
    expect(screen.getByText("拆书作品")).toBeInTheDocument()
    expect(screen.getByText(/支持 TXT（UTF-8\/GBK）、MD、HTML\/HTM 与 EPUB 格式/)).toBeInTheDocument()
    expect(screen.getByText("导入后可进行：")).toBeInTheDocument()
    expect(screen.getByText(/自动识别章节/)).toBeInTheDocument()
    expect(screen.getByText(/提示：大型小说/)).toBeInTheDocument()
  })

  it("Enter 提交：已选文件时直接�交配置并重置表单", async () => {
    const onSubmit = vi.fn()
    renderDialog({ onSubmit })
    dialogMocks.openDialog.mockResolvedValue("E:/Novel/斗破.txt")
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    await screen.findByDisplayValue("E:/Novel/斗破.txt")

    fireEvent.keyDown(screen.getByPlaceholderText(/点击右侧按钮选择小说文件/), { key: "Enter" })
    expect(onSubmit).toHaveBeenCalledWith({ sourceType: "file", sourcePath: "E:/Novel/斗破.txt", depth: "standard" })
    await waitFor(() => expect(screen.queryByDisplayValue("E:/Novel/斗破.txt")).not.toBeInTheDocument())
  })

  it("Enter 提交：未选文件时报错而不回调", () => {
    const onSubmit = vi.fn()
    renderDialog({ onSubmit })
    fireEvent.keyDown(screen.getByPlaceholderText(/点击右侧按钮选择小说文件/), { key: "Enter" })
    expect(screen.getByText(/请选择一个小说文件/)).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("非 Enter 键不触发提交", () => {
    const onSubmit = vi.fn()
    renderDialog({ onSubmit })
    fireEvent.keyDown(screen.getByPlaceholderText(/点击右侧按钮选择小说文件/), { key: "a" })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.queryByText(/请选择一个小说文件/)).not.toBeInTheDocument()
  })

  it("输入法组合中的 Enter 不做提交（IME 守卫）", async () => {
    const onSubmit = vi.fn()
    renderDialog({ onSubmit })
    dialogMocks.openDialog.mockResolvedValue("E:/Novel/遮天.txt")
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    await screen.findByDisplayValue("E:/Novel/遮天.txt")

    // isComposing=true / keyCode 229 两种信号均视为组合中
    fireEvent.keyDown(screen.getByPlaceholderText(/点击右侧按钮选择小说文件/), {
      key: "Enter",
      isComposing: true,
    } as never)
    fireEvent.keyDown(screen.getByPlaceholderText(/点击右侧按钮选择小说文件/), {
      key: "Enter",
      keyCode: 229,
    } as never)
    expect(onSubmit).not.toHaveBeenCalled()
    // 表单仍保留已选文件（未被重置）
    expect(screen.getByDisplayValue("E:/Novel/遮天.txt")).toBeInTheDocument()
  })

  it("初始化读取已保存的分析深度偏好，切换单选按钮并提交会同步保存", async () => {
    saveDepthPreference("deep")
    const onSubmit = vi.fn()
    const { rerender } = render(<BookAnalysisInputDialog open={true} onOpenChange={vi.fn()} onSubmit={onSubmit} />)

    const radios = screen.getAllByRole("radio")
    expect(radios).toHaveLength(3)
    expect(radios[2]).toHaveAttribute("aria-checked", "true")

    fireEvent.click(radios[0])
    expect(radios[0]).toHaveAttribute("aria-checked", "true")
    expect(loadDepthPreference()).toBe("fast")

    saveDepthPreference("deep")
    rerender(<BookAnalysisInputDialog open={false} onOpenChange={vi.fn()} onSubmit={onSubmit} />)
    rerender(<BookAnalysisInputDialog open={true} onOpenChange={vi.fn()} onSubmit={onSubmit} />)
    expect(screen.getAllByRole("radio")[2]).toHaveAttribute("aria-checked", "true")

    dialogMocks.openDialog.mockResolvedValue("E:/Novel/深度样本.txt")
    fireEvent.click(screen.getByRole("button", { name: /浏览/ }))
    await screen.findByDisplayValue("E:/Novel/深度样本.txt")
    fireEvent.click(screen.getByRole("button", { name: /开始拆书/ }))
    expect(onSubmit).toHaveBeenCalledWith({ sourceType: "file", sourcePath: "E:/Novel/深度样本.txt", depth: "deep" })
    expect(loadDepthPreference()).toBe("deep")
  })
})
