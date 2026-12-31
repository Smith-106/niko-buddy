// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import {
  clearAllEditorUnsaved,
  useEditorUnsavedSignal,
} from "@/components/layout/use-unsaved-close-guard"
import type { FileNode } from "@/types/wiki"
import { WikiEditorStageD2Extensions } from "./wiki-editor-stage-d2-extensions"

const mocks = vi.hoisted(() => ({
  fileTree: [] as FileNode[],
  setSelectedFile: vi.fn(),
  dataVersion: 0,
  fileContentPath: "/book/QM/chapters/ch-001.md" as string | null,
  readFile: vi.fn(async (p: string) => `# Read\n\nContent from ${p}`),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (
    selector: (s: {
      fileTree: FileNode[]
      setSelectedFile: typeof mocks.setSelectedFile
      dataVersion: number
      fileContentPath: string | null
    }) => unknown,
  ) =>
    selector({
      fileTree: mocks.fileTree,
      setSelectedFile: mocks.setSelectedFile,
      dataVersion: mocks.dataVersion,
      fileContentPath: mocks.fileContentPath,
    }),
}))

vi.mock("@/commands/fs", () => ({
  readFile: (path: string) => mocks.readFile(path),
}))

vi.mock("./wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => <div data-testid="mock-wiki-reader">{body}</div>,
}))

function DirtyMockEditor({ onUnmount }: { onUnmount: () => void }) {
  const { markDirty } = useEditorUnsavedSignal(0)
  useEffect(() => {
    markDirty()
    return () => onUnmount()
  }, [markDirty, onUnmount])
  return <textarea data-testid="mock-writing-textarea" defaultValue="unsaved dirty text" />
}

describe("WikiEditorStageD2Extensions", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    clearAllEditorUnsaved()
    mocks.dataVersion = 0
    mocks.fileContentPath = "/book/QM/chapters/ch-001.md"
    mocks.fileTree = [
      {
        name: "QM",
        path: "/book/QM",
        is_dir: true,
        children: [
          {
            name: "chapters",
            path: "/book/QM/chapters",
            is_dir: true,
            children: [
              { name: "ch-001.md", path: "/book/QM/chapters/ch-001.md", is_dir: false },
              { name: "ch-002.md", path: "/book/QM/chapters/ch-002.md", is_dir: false },
            ],
          },
        ],
      },
    ]
  })

  afterEach(() => {
    cleanup()
    clearAllEditorUnsaved()
  })

  it("keeps editor children mounted in proofread mode so unsaved dirty signal survives and blocks host chapter switch on QM/chapters layout", async () => {
    const onEditorUnmount = vi.fn()
    render(
      <WikiEditorStageD2Extensions
        immersiveWriting
        projectPath="/book"
        currentPath="/book/QM/chapters/ch-001.md"
        currentContent="未保存的脏稿正文"
      >
        <DirtyMockEditor onUnmount={onEditorUnmount} />
      </WikiEditorStageD2Extensions>,
    )

    fireEvent.click(screen.getByTestId("wiki-editor-proofread-toggle"))

    // 校对阅读器挂载，同时编辑区子树保持挂载（仅 hidden），未触发 unmount 清空脏标记
    await screen.findByTestId("desktop-proofread-reader")
    expect(onEditorUnmount).not.toHaveBeenCalled()
    expect(screen.getByTestId("mock-writing-textarea")).toBeTruthy()
    expect(screen.getByTestId("wiki-editor-edit-stage").className).toContain("hidden")

    // QM/chapters 两章全部发现且检测到未保存脏稿徽标
    expect(screen.getByTestId("proofread-unsaved-badge")).toBeTruthy()
    expect(screen.getByTestId("proofread-chapter-progress").textContent).toContain("1")
    expect(screen.getByTestId("proofread-chapter-progress").textContent).toContain("2")

    // 翻页至第 2 章时，因脏稿标记仍为 true，绝不触发 setSelectedFile 切章
    fireEvent.click(screen.getByTestId("proofread-next-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("/book/QM/chapters/ch-002.md")
    })
    expect(mocks.setSelectedFile).not.toHaveBeenCalled()
  })

  it("#209-10: exits proofread mode on projectPath switch and avoids duplicate disk read on clean chapter flip", async () => {
    const { rerender } = render(
      <WikiEditorStageD2Extensions
        immersiveWriting
        projectPath="/book"
        currentPath="/book/QM/chapters/ch-001.md"
        currentContent="干净态第一章正文"
      >
        <div data-testid="clean-editor">clean</div>
      </WikiEditorStageD2Extensions>,
    )

    fireEvent.click(screen.getByTestId("wiki-editor-proofread-toggle"))
    await screen.findByTestId("desktop-proofread-reader")
    expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("干净态第一章正文")

    // 干净态翻页至第 2 章：通知宿主切章，自身绝不发二次重复 readFile
    fireEvent.click(screen.getByTestId("proofread-next-btn"))
    expect(mocks.setSelectedFile).toHaveBeenCalledWith("/book/QM/chapters/ch-002.md")
    expect(mocks.readFile).not.toHaveBeenCalled()

    // 切书后自动退出校对态，防止跨书残留
    mocks.fileContentPath = "/book-b/QM/chapters/ch-001.md"
    rerender(
      <WikiEditorStageD2Extensions
        immersiveWriting
        projectPath="/book-b"
        currentPath="/book-b/QM/chapters/ch-001.md"
        currentContent="新书第一章"
      >
        <div data-testid="clean-editor">clean</div>
      </WikiEditorStageD2Extensions>,
    )
    expect(screen.queryByTestId("desktop-proofread-reader")).toBeNull()
  })
})
