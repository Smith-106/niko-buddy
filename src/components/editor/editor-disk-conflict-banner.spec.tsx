// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { computeContentDigest, EditorDiskConflictBanner } from "./editor-disk-conflict-banner"

afterEach(() => cleanup())

describe("computeContentDigest", () => {
  it("produces deterministic digests, detects edits, and measures UTF-8 byte length accurately", () => {
    const a1 = computeContentDigest("第一章\n正文内容😀")
    const a2 = computeContentDigest("第一章\n正文内容😀")
    const b = computeContentDigest("第一章\n正文内容！")

    expect(a1).toEqual(a2)
    expect(a1.hash).not.toBe(b.hash)
    // 3 CJK (9B) + '\n' (1B) + 4 CJK (12B) + emoji (4B) = 26 bytes
    expect(a1.byteLength).toBe(26)
  })
})

describe("EditorDiskConflictBanner", () => {
  it("renders alert banner with Keep Local, Reload Disk, and inline Compare Diff toggle", () => {
    const onKeepLocalOverwrite = vi.fn()
    const onReloadDisk = vi.fn()
    render(
      <EditorDiskConflictBanner
        conflict={{
          path: "/proj/wiki/chapters/ch1.md",
          diskContent: "第一行\n外部磁盘修改行\n第三行",
          localContent: "第一行\n本地未保存修改行\n第三行",
          detectedAt: 1700000000000,
        }}
        onKeepLocalOverwrite={onKeepLocalOverwrite}
        onReloadDisk={onReloadDisk}
      />,
    )

    const banner = screen.getByTestId("editor-disk-conflict-banner")
    expect(banner.getAttribute("role")).toBe("alert")

    fireEvent.click(screen.getByTestId("disk-conflict-keep-local"))
    expect(onKeepLocalOverwrite).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("disk-conflict-reload-disk"))
    expect(onReloadDisk).toHaveBeenCalledTimes(1)

    // 展开差异对比视图
    const toggleBtn = screen.getByTestId("disk-conflict-toggle-diff")
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByTestId("editor-disk-conflict-diff")).toBeNull()

    fireEvent.click(toggleBtn)
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true")
    const diffBox = screen.getByTestId("editor-disk-conflict-diff")
    expect(diffBox.textContent).toContain("外部磁盘修改行")
    expect(diffBox.textContent).toContain("本地未保存修改行")

    // 收起差异视图
    fireEvent.click(toggleBtn)
    expect(screen.queryByTestId("editor-disk-conflict-diff")).toBeNull()
  })

  it("disables action buttons while busy and handles identical line content gracefully", () => {
    render(
      <EditorDiskConflictBanner
        conflict={{
          path: "/proj/wiki/chapters/ch1.md",
          diskContent: "同内容\r\n第二行",
          localContent: "同内容\n第二行",
          detectedAt: 1700000000000,
        }}
        busy
        onKeepLocalOverwrite={vi.fn()}
        onReloadDisk={vi.fn()}
      />,
    )

    expect((screen.getByTestId("disk-conflict-keep-local") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId("disk-conflict-reload-disk") as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId("disk-conflict-toggle-diff"))
    expect(screen.getByTestId("editor-disk-conflict-diff").textContent).toContain("两端正文行级内容一致")
  })
})
