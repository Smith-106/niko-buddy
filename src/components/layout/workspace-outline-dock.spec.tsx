// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { FileNode } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  warn: vi.fn(),
  t: (key: string) => key,
  wikiState: {
    fileTree: [] as FileNode[] | undefined,
  },
}))

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({
      t: mocks.t,
    }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) => mocks.readFile(path),
  }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: <T,>(selector: (state: typeof mocks.wikiState) => T) => selector(mocks.wikiState),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.warn(...args),
    },
  }
})

vi.mock("@/components/editor/wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => <div data-testid="mock-wiki-reader">{body}</div>,
}))

import { WorkspaceOutlineDock } from "./workspace-outline-dock"

setupDomGlobals()

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("WorkspaceOutlineDock", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.readFile.mockReset()
    mocks.wikiState.fileTree = []
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("renders empty state when fileTree is undefined or contains no outline markdown files", () => {
    mocks.wikiState.fileTree = undefined
    const onOpenSourcesView = vi.fn()
    const onClose = vi.fn()

    const { rerender } = render(
      <WorkspaceOutlineDock onOpenSourcesView={onOpenSourcesView} onClose={onClose} />,
    )

    expect(screen.getByTestId("workspace-outline-dock")).toBeInTheDocument()
    expect(screen.getByText("workspace.outlineDock.empty")).toBeInTheDocument()
    expect(mocks.readFile).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("workspace-outline-open-full"))
    expect(onOpenSourcesView).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "workspace.outlineDock.goCreate" }))
    expect(onOpenSourcesView).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole("button", { name: "common.close" }))
    expect(onClose).toHaveBeenCalledTimes(1)

    // Non-outline files, non-md files, and empty directories should also yield empty state
    mocks.wikiState.fileTree = [
      { name: "empty-dir", path: "/book/wiki/outlines/empty-dir", is_dir: true },
      { name: "note.txt", path: "/book/wiki/outlines/note.txt", is_dir: false },
      { name: "ch01.md", path: "/book/wiki/chapters/ch01.md", is_dir: false },
    ]
    rerender(<WorkspaceOutlineDock onOpenSourcesView={onOpenSourcesView} onClose={onClose} />)
    expect(screen.getByText("workspace.outlineDock.empty")).toBeInTheDocument()
  })

  it("loads a single outline file without tab bar, strips frontmatter, and handles loading state", async () => {
    const req = deferred<string>()
    mocks.readFile.mockReturnValueOnce(req.promise)
    mocks.wikiState.fileTree = [
      {
        name: "QM",
        path: "/book/QM",
        is_dir: true,
        children: [
          {
            name: "outlines",
            path: "/book/QM/outlines",
            is_dir: true,
            children: [
              // Empty name exercises fallback to getFileName(node.path)
              { name: "", path: "/book/QM/outlines/master-outline.md", is_dir: false },
            ],
          },
        ],
      },
    ]

    render(<WorkspaceOutlineDock onOpenSourcesView={vi.fn()} onClose={vi.fn()} />)

    expect(screen.getByText("common.loading")).toBeInTheDocument()
    // Single outline should not render tab selector buttons
    expect(screen.queryByRole("button", { pressed: true })).not.toBeInTheDocument()

    await act(async () => {
      req.resolve("---\ntitle: 总纲\n---\n# 第一卷\n核心冲突展开。")
      await req.promise
    })

    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader")).toHaveTextContent("# 第一卷")
      expect(screen.getByTestId("mock-wiki-reader")).toHaveTextContent("核心冲突展开。")
    })
    expect(mocks.readFile).toHaveBeenCalledWith("/book/QM/outlines/master-outline.md")
  })

  it("renders sorted tabs for multiple outlines, switches active tab, and syncs when fileTree updates", async () => {
    mocks.readFile.mockImplementation(async (path: string) => `内容:${path}`)
    mocks.wikiState.fileTree = [
      {
        name: "wiki",
        path: "/book/wiki",
        is_dir: true,
        children: [
          {
            name: "outlines",
            path: "/book/wiki/outlines",
            is_dir: true,
            children: [
              { name: "vol-2.md", path: "/book/wiki/outlines/vol-2.md", is_dir: false },
              { name: "vol-1.md", path: "/book/wiki/outlines/vol-1.md", is_dir: false },
            ],
          },
        ],
      },
    ]

    const { rerender } = render(<WorkspaceOutlineDock onOpenSourcesView={vi.fn()} onClose={vi.fn()} />)

    const tab1 = screen.getByRole("button", { name: "vol-1" })
    const tab2 = screen.getByRole("button", { name: "vol-2" })
    expect(tab1).toHaveAttribute("aria-pressed", "true")
    expect(tab2).toHaveAttribute("aria-pressed", "false")

    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader")).toHaveTextContent("内容:/book/wiki/outlines/vol-1.md")
    })

    // Switch to vol-2
    fireEvent.click(tab2)
    expect(tab2).toHaveAttribute("aria-pressed", "true")
    expect(tab1).toHaveAttribute("aria-pressed", "false")
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader")).toHaveTextContent("内容:/book/wiki/outlines/vol-2.md")
    })

    // Keep selection when fileTree updates and still contains activePath (even with Windows separators)
    mocks.wikiState.fileTree = [
      {
        name: "wiki",
        path: "/book/wiki",
        is_dir: true,
        children: [
          {
            name: "outlines",
            path: "/book/wiki/outlines",
            is_dir: true,
            children: [
              { name: "vol-2.md", path: "\\book\\wiki\\outlines\\vol-2.md", is_dir: false },
              { name: "vol-3.md", path: "/book/wiki/outlines/vol-3.md", is_dir: false },
            ],
          },
        ],
      },
    ]
    rerender(<WorkspaceOutlineDock onOpenSourcesView={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByRole("button", { name: "vol-2" })).toHaveAttribute("aria-pressed", "true")

    // Fall back to first outline when activePath is removed from fileTree
    mocks.wikiState.fileTree = [
      { name: "vol-3.md", path: "/book/wiki/outlines/vol-3.md", is_dir: false },
    ]
    rerender(<WorkspaceOutlineDock onOpenSourcesView={vi.fn()} onClose={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader")).toHaveTextContent("内容:/book/wiki/outlines/vol-3.md")
    })

    // Reset to empty when all outline files disappear
    mocks.wikiState.fileTree = []
    rerender(<WorkspaceOutlineDock onOpenSourcesView={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByText("workspace.outlineDock.empty")).toBeInTheDocument()
  })

  it("displays alert error message and logs warning when readFile rejects", async () => {
    mocks.readFile.mockRejectedValueOnce(new Error("permission denied"))
    mocks.wikiState.fileTree = [
      { name: "broken.md", path: "/book/wiki/outlines/broken.md", is_dir: false },
    ]

    render(<WorkspaceOutlineDock onOpenSourcesView={vi.fn()} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("workspace.outlineDock.loadFailed")
    })
    expect(mocks.warn).toHaveBeenCalledWith(
      "workspace-outline-dock",
      "readFile failed",
      { error: "permission denied" },
    )
  })

  it("ignores late readFile resolution and rejection after unmount", async () => {
    const reqResolve = deferred<string>()
    mocks.readFile.mockReturnValueOnce(reqResolve.promise)
    mocks.wikiState.fileTree = [
      { name: "slow1.md", path: "/book/wiki/outlines/slow1.md", is_dir: false },
    ]

    const first = render(<WorkspaceOutlineDock onOpenSourcesView={vi.fn()} onClose={vi.fn()} />)
    first.unmount()

    await act(async () => {
      reqResolve.resolve("late content")
      await reqResolve.promise
    })

    const reqReject = deferred<string>()
    mocks.readFile.mockReturnValueOnce(reqReject.promise)
    mocks.wikiState.fileTree = [
      { name: "slow2.md", path: "/book/wiki/outlines/slow2.md", is_dir: false },
    ]

    const second = render(<WorkspaceOutlineDock onOpenSourcesView={vi.fn()} onClose={vi.fn()} />)
    second.unmount()

    await act(async () => {
      reqReject.reject(new Error("late failure"))
      await reqReject.promise.catch(() => undefined)
    })
    expect(mocks.warn).toHaveBeenCalledWith(
      "workspace-outline-dock",
      "readFile failed",
      { error: "late failure" },
    )
  })
})
