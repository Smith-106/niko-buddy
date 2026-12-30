// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import {
  DesktopProofreadReader,
  type ProofreadChapterItem,
} from "./desktop-proofread-reader"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: fsMocks.readFile,
}))

vi.mock("./wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => (
    <div data-testid="mock-wiki-reader">
      <p>{body}</p>
      <a href="#entity">entity-link</a>
    </div>
  ),
}))

const CHAPTERS: ProofreadChapterItem[] = [
  { path: "/proj/wiki/chapters/ch-001.md", title: "第1章 夜雨初逢", chapterNumber: 1, wordCount: 2400 },
  { path: "/proj/wiki/chapters/ch-002.md", title: "第2章 长安问剑", chapterNumber: 2, wordCount: 3100 },
  { path: "/proj/wiki/chapters/ch-003.md", title: "第3章 破晓时分", chapterNumber: 3, wordCount: 2950 },
]

describe("DesktopProofreadReader", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("ch-001.md")) return "---\ntitle: 第1章\n---\n\n第一章磁盘正文"
      if (filePath.endsWith("ch-002.md")) return "---\ntitle: 第2章\n---\n\n第二章无缝连读正文"
      if (filePath.endsWith("ch-003.md")) return "# 第3章\n第三章终幕正文"
      return ""
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("renders current chapter read-only via WikiReader and supports seamless prev/next navigation", async () => {
    const onSelectChapter = vi.fn()
    const onExitToEdit = vi.fn()

    render(
      <DesktopProofreadReader
        chapters={CHAPTERS}
        currentPath="/proj/wiki/chapters/ch-001.md"
        currentContent={"---\ntitle: 第1章\n---\n\n第一章内存校对正文"}
        onSelectChapter={onSelectChapter}
        onExitToEdit={onExitToEdit}
      />,
    )

    // 当前章直接消费内存正文，不发冗余磁盘读取
    expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("第一章内存校对正文")
    expect(screen.getByTestId("proofread-chapter-title").textContent).toBe("第1章 夜雨初逢")
    expect(fsMocks.readFile).not.toHaveBeenCalled()
    expect((screen.getByTestId("proofread-prev-btn") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId("proofread-next-btn") as HTMLButtonElement).disabled).toBe(false)

    // 下一章无缝连读
    fireEvent.click(screen.getByTestId("proofread-next-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("第二章无缝连读正文")
    })
    expect(screen.getByTestId("proofread-chapter-title").textContent).toBe("第2章 长安问剑")
    expect(onSelectChapter).toHaveBeenCalledWith("/proj/wiki/chapters/ch-002.md")

    // 继续翻到末章后禁用下一章按钮
    fireEvent.click(screen.getByTestId("proofread-next-top-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("第三章终幕正文")
    })
    expect((screen.getByTestId("proofread-next-btn") as HTMLButtonElement).disabled).toBe(true)

    // 翻回上一章
    fireEvent.click(screen.getByTestId("proofread-prev-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("proofread-chapter-title").textContent).toBe("第2章 长安问剑")
    })
  })

  it("triggers onExitToEdit on surface double-click or button click, while ignoring interactive targets", () => {
    const onExitToEdit = vi.fn()

    render(
      <DesktopProofreadReader
        chapters={CHAPTERS}
        currentPath="/proj/wiki/chapters/ch-002.md"
        currentContent="第二章正文段落"
        onExitToEdit={onExitToEdit}
      />,
    )

    // 双击交互链接不误触退出
    fireEvent.doubleClick(screen.getByText("entity-link"))
    expect(onExitToEdit).not.toHaveBeenCalled()

    // 双击正文阅读区回切编辑态
    fireEvent.doubleClick(screen.getByTestId("proofread-reader-surface"))
    expect(onExitToEdit).toHaveBeenCalledTimes(1)
    expect(onExitToEdit).toHaveBeenCalledWith("/proj/wiki/chapters/ch-002.md")

    // 点击顶部返回编辑按钮
    fireEvent.click(screen.getByTestId("proofread-exit-edit-btn"))
    expect(onExitToEdit).toHaveBeenCalledTimes(2)
  })

  it("preserves unsaved dirty draft across cross-chapter previews and returns to dirty chapter on exit", async () => {
    const onSelectChapter = vi.fn()
    const onExitToEdit = vi.fn()
    const dirtyDraft = "---\ntitle: 第1章\n---\n\n未保存的脏稿内容必须完整保留"

    render(
      <DesktopProofreadReader
        chapters={CHAPTERS}
        currentPath="/proj/wiki/chapters/ch-001.md"
        currentContent={dirtyDraft}
        hasUnsavedChanges
        onSelectChapter={onSelectChapter}
        onExitToEdit={onExitToEdit}
      />,
    )

    expect(screen.getByTestId("proofread-unsaved-badge")).toBeTruthy()
    expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("未保存的脏稿内容必须完整保留")

    // 脏稿状态下向前连读第 2 章：仅本地只读预览，不触发宿主切章，避免丢弃脏稿
    fireEvent.click(screen.getByTestId("proofread-next-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("第二章无缝连读正文")
    })
    expect(onSelectChapter).not.toHaveBeenCalled()

    // 翻回第 1 章仍显示内存脏稿，未被磁盘旧稿覆盖
    fireEvent.click(screen.getByTestId("proofread-prev-btn"))
    expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("未保存的脏稿内容必须完整保留")

    // 退出编辑态始终回到带脏稿的章节路径
    fireEvent.click(screen.getByTestId("proofread-next-btn"))
    fireEvent.click(screen.getByTestId("proofread-exit-edit-btn"))
    expect(onExitToEdit).toHaveBeenCalledWith("/proj/wiki/chapters/ch-001.md")
  })

  it("logs console.warn and displays inline alert when loading an adjacent chapter fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const failingLoader = vi.fn().mockRejectedValueOnce(new Error("disk busy"))

    render(
      <DesktopProofreadReader
        chapters={CHAPTERS}
        currentPath="/proj/wiki/chapters/ch-001.md"
        currentContent="第一章内容"
        loadChapterContent={failingLoader}
        onExitToEdit={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId("proofread-next-btn"))
    await waitFor(() => {
      const alert = screen.getByTestId("proofread-reader-error")
      expect(alert.getAttribute("role")).toBe("alert")
      expect(alert.textContent).toContain("disk busy")
    })
    expect(warnSpy).toHaveBeenCalledWith(
      "[desktop-proofread-reader] failed to read chapter:",
      "/proj/wiki/chapters/ch-002.md",
      "disk busy",
    )
  })
})
