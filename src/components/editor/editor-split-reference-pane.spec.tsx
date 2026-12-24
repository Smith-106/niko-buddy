// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { EditorSplitReferencePane } from "./editor-split-reference-pane"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: mocks.readFile,
}))

vi.mock("./wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => <div data-testid="mock-wiki-reader">{body}</div>,
}))

const sampleTree: FileNode[] = [
  {
    name: ".novel",
    path: "/proj/.novel",
    is_dir: true,
    children: [{ name: "status.md", path: "/proj/.novel/status.md", is_dir: false }],
  },
  {
    name: "wiki",
    path: "/proj/wiki",
    is_dir: true,
    children: [
      { name: "chapters", path: "/proj/wiki/chapters", is_dir: true, children: [
        { name: "ch1.md", path: "/proj/wiki/chapters/ch1.md", is_dir: false },
        { name: "ch2.md", path: "/proj/wiki/chapters/ch2.md", is_dir: false },
      ] },
      { name: "outline.md", path: "/proj/wiki/outline.md", is_dir: false },
      { name: "cover.png", path: "/proj/wiki/cover.png", is_dir: false },
    ],
  },
]

describe("EditorSplitReferencePane", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({
      project: { id: "p1", name: "测试书", path: "/proj" },
      fileTree: sampleTree,
    })
    mocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("ch2.md")) return "---\ntitle: 第2章\n---\n\n第二章对照正文"
      if (filePath.endsWith("outline.md")) return "# 卷纲\n核心主线大纲"
      return "# 第1章\n第一章正文"
    })
  })

  afterEach(() => {
    cleanup()
    useWikiStore.setState({ project: null, fileTree: [] })
    vi.restoreAllMocks()
  })

  it("collects non-.novel markdown files, auto-selects a non-current doc, strips frontmatter, and allows filtering & switching", async () => {
    const onClose = vi.fn()
    render(
      <EditorSplitReferencePane
        currentFilePath="/proj/wiki/chapters/ch1.md"
        onClose={onClose}
      />,
    )

    // 跳过 .novel 与 .png，默认首选非当前文件的 ch2.md（按排序 ch1, ch2, outline -> 首选 ch2）
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader").textContent).toBe("第二章对照正文")
    })
    const select = screen.getByTestId("split-reference-select") as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      "/proj/wiki/chapters/ch1.md",
      "/proj/wiki/chapters/ch2.md",
      "/proj/wiki/outline.md",
    ])
    expect(select.value).toBe("/proj/wiki/chapters/ch2.md")

    // 切换到大纲文档
    fireEvent.change(select, { target: { value: "/proj/wiki/outline.md" } })
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("核心主线大纲")
    })

    // 过滤文档名
    fireEvent.change(screen.getByTestId("split-reference-filter-input"), { target: { value: "outline" } })
    expect(select.options).toHaveLength(1)
    expect(select.options[0]?.value).toBe("/proj/wiki/outline.md")

    // 关闭按钮回调
    fireEvent.click(screen.getByTestId("split-reference-close-btn"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("renders empty hint when no markdown documents exist", () => {
    useWikiStore.setState({ fileTree: [] })
    render(<EditorSplitReferencePane currentFilePath={null} onClose={vi.fn()} />)
    expect(screen.getByTestId("split-reference-empty")).toBeTruthy()
    expect((screen.getByTestId("split-reference-select") as HTMLSelectElement).disabled).toBe(true)
  })

  it("logs console.warn and displays inline alert when readFile fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.readFile.mockRejectedValueOnce(new Error("permission denied"))

    render(
      <EditorSplitReferencePane
        currentFilePath="/proj/wiki/chapters/ch1.md"
        onClose={vi.fn()}
      />,
    )

    await waitFor(() => {
      const alert = screen.getByTestId("split-reference-error")
      expect(alert.getAttribute("role")).toBe("alert")
      expect(alert.textContent).toContain("permission denied")
    })
    expect(warnSpy).toHaveBeenCalledWith(
      "[editor-split-reference] failed to read reference file:",
      "/proj/wiki/chapters/ch2.md",
      "permission denied",
    )
  })

  it("P2: 过滤关键词将当前选中文档过滤掉时，自动同步 selectedRefPath 与 select 至首个匹配文档", async () => {
    render(
      <EditorSplitReferencePane
        currentFilePath="/proj/wiki/chapters/ch1.md"
        onClose={vi.fn()}
      />,
    )

    // 初始选中 ch2.md
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader").textContent).toBe("第二章对照正文")
    })
    const select = screen.getByTestId("split-reference-select") as HTMLSelectElement
    expect(select.value).toBe("/proj/wiki/chapters/ch2.md")

    // 输入过滤词 "outline" 滤掉 ch2.md → 自动切换并加载 outline.md
    fireEvent.change(screen.getByTestId("split-reference-filter-input"), {
      target: { value: "outline" },
    })

    await waitFor(() => {
      expect(select.value).toBe("/proj/wiki/outline.md")
      expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("核心主线大纲")
    })
  })
})
