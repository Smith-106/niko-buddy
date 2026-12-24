// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only
import { afterEach, describe, it, expect, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"

// fs：@/commands/fs 基于 Tauri invoke，node 环境下必须 mock；readFile 用于按 entry.path 读历史 JSON。
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async () => JSON.stringify({ summary: "历史摘要", chapterNumber: 1 }, null, 2)),
  }
})

// chapter-ingest：SSR（renderToStaticMarkup）不执行 useEffect，异步加载不触发；mock 保持可导入。
vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listSnapshotHistory: vi.fn(),
    loadSnapshot: vi.fn(),
    restoreSnapshotHistory: vi.fn(),
    syncSnapshotToMemory: vi.fn(),
  }
})

import { HistoryEntryRow, SnapshotDiffModal, SnapshotViewer } from "./snapshot-viewer"
import type { SnapshotHistoryEntry } from "@/lib/novel/chapter"

const entry: SnapshotHistoryEntry = {
  fileName: "2026-01-01T00-00-00.000Z.snapshot.json",
  path: "/project/.novel/snapshots/history/001/2026-01-01T00-00-00.000Z.snapshot.json",
  createdAt: "2026-01-01 00:00",
}

describe("snapshot-viewer 章节版本对比 (TASK-303)", () => {
  afterEach(() => {
    cleanup()
  })

  it("历史版本行渲染对比按钮（「对比当前版本」），与恢复操作并列", () => {
    const html = renderToStaticMarkup(
      <HistoryEntryRow
        entry={entry}
        disabled={false}
        restoring={false}
        onCompare={() => {}}
        onRestore={() => {}}
      />,
    )
    expect(html).toContain("对比当前版本")
    expect(html).toContain(entry.createdAt)
    expect(html).toContain("恢复")
  })

  it("对比模态打开时渲染标题，并异步解析轻量差异编辑器渲染只读 JSON diff", async () => {
    const original = JSON.stringify({ summary: "历史摘要", chapterNumber: 1 }, null, 2)
    const modified = JSON.stringify({ summary: "当前摘要", chapterNumber: 1 }, null, 2)

    const html = renderToStaticMarkup(
      <SnapshotDiffModal open original={original} modified={modified} onClose={() => {}} />,
    )
    expect(html).toContain("对比当前版本")
    expect(html).toContain("snapshot-diff-monaco-loading")

    const { container } = render(
      <SnapshotDiffModal open original={original} modified={modified} onClose={() => {}} />,
    )
    const editor = await waitFor(() => screen.getByTestId("lightweight-diff-editor"))
    expect(editor).toHaveAttribute("data-language", "json")
    expect(editor).toHaveAttribute("data-readonly", "true")
    expect(editor).toHaveAttribute("data-view-mode", "side-by-side")
    expect(screen.getByTestId("diff-stats-added")).toHaveTextContent("+1")
    expect(screen.getByTestId("diff-stats-removed")).toHaveTextContent("-1")
    expect(screen.queryByTestId("diff-modified-textarea")).toBeNull()
    expect(container.querySelector("del")?.textContent).toBe("历史")
    expect(container.querySelector("ins")?.textContent).toBe("当前")

    fireEvent.click(screen.getByTestId("diff-view-unified"))
    expect(editor).toHaveAttribute("data-view-mode", "unified")
  })

  it("open=false 时不渲染对比模态，也不挂载差异编辑器", () => {
    const html = renderToStaticMarkup(
      <SnapshotDiffModal open={false} original="" modified="" onClose={() => {}} />,
    )
    expect(html).toBe("")
    expect(screen.queryByTestId("lightweight-diff-editor")).toBeNull()
  })

  it("SnapshotViewer 整体 SSR 冒烟：不抛错（历史列表由 effect 异步填充，SSR 不执行 effect）", () => {
    expect(() =>
      renderToStaticMarkup(
        <SnapshotViewer projectPath="/project" chapterNumber={1} onClose={() => {}} />,
      ),
    ).not.toThrow()
  })
})
