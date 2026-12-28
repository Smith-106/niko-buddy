// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"

const mocks = vi.hoisted(() => ({
  fileExists: vi.fn(async (_path: string) => true),
  readFile: vi.fn(async (_path: string) => "旧第一行\n旧第二行"),
  listDirectory: vi.fn(async () => []),
  pickOpen: vi.fn(async () => null),
  pickSave: vi.fn(async () => null),
  invoke: vi.fn(async () => ({ success: true })),
  listen: vi.fn(async () => () => {}),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: mocks.fileExists,
    readFile: mocks.readFile,
    listDirectory: mocks.listDirectory,
    pickOpen: mocks.pickOpen,
    pickSave: mocks.pickSave,
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@/components/backup/CloudBackupPanel", () => ({
  CloudBackupPanel: () => <div data-testid="mock-cloud-panel" />,
}))

vi.mock("@/components/timemachine/SnapshotTimeline", () => ({
  SnapshotTimeline: () => <div data-testid="mock-snapshot-panel" />,
}))

import { BackupExportView } from "./backup-export-view"
import { DraftHunkDiffPanel } from "./draft-hunk-diff-panel"

describe("BackupExportView passphrase UX ratchet coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({
      project: { id: "p1", name: "测试书", path: "/proj" },
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("口令框支持显示/隐藏切换与 Caps Lock 按键提示及失焦清除", () => {
    render(<BackupExportView />)

    const input = document.getElementById("backup-passphrase") as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.type).toBe("password")

    // 切换显示明文与隐藏密文
    const toggleBtn = screen.getByTestId("backup-passphrase-toggle")
    fireEvent.click(toggleBtn)
    expect(input.type).toBe("text")
    expect(toggleBtn).toHaveAttribute("aria-pressed", "true")

    fireEvent.click(toggleBtn)
    expect(input.type).toBe("password")
    expect(toggleBtn).toHaveAttribute("aria-pressed", "false")

    // 模拟 CapsLock 开启与关闭（自定义 KeyboardEvent.getModifierState，经 fireEvent 触发 React 合成事件）
    const downEvent = new KeyboardEvent("keydown", { key: "A", bubbles: true, cancelable: true })
    Object.defineProperty(downEvent, "getModifierState", { value: (k: string) => k === "CapsLock" })
    fireEvent(input, downEvent)
    expect(screen.getByTestId("backup-passphrase-capslock")).toBeInTheDocument()

    // 失焦清除 CapsLock 提示
    fireEvent.blur(input)
    expect(screen.queryByTestId("backup-passphrase-capslock")).not.toBeInTheDocument()

    // keyup 关闭 CapsLock
    const upEvent = new KeyboardEvent("keyup", { key: "A", bubbles: true, cancelable: true })
    Object.defineProperty(upEvent, "getModifierState", { value: () => false })
    fireEvent(input, upEvent)
    expect(screen.queryByTestId("backup-passphrase-capslock")).not.toBeInTheDocument()
  })
})

describe("DraftHunkDiffPanel ratchet coverage", () => {
  const originalClipboard = navigator.clipboard

  afterEach(() => {
    cleanup()
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    })
  })

  it("支持单块拒绝后重新接受，以及无 clipboard 时安全忽略复制", () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    })

    render(
      <DraftHunkDiffPanel
        original={"第一段\n旧内容\n尾段"}
        modified={"第一段\n新内容\n尾段"}
        onSaveMergedDraft={vi.fn()}
      />,
    )

    const rejectBtn = document.querySelector<HTMLButtonElement>('[data-testid^="draft-hunk-reject-"]:not([data-testid="draft-hunk-reject-all"])')
    const acceptBtn = document.querySelector<HTMLButtonElement>('[data-testid^="draft-hunk-accept-"]:not([data-testid="draft-hunk-accept-all"])')
    expect(rejectBtn).not.toBeNull()
    expect(acceptBtn).not.toBeNull()

    fireEvent.click(rejectBtn as HTMLButtonElement)
    expect(rejectBtn).toHaveAttribute("aria-pressed", "true")
    expect(acceptBtn).toHaveAttribute("aria-pressed", "false")

    // 重新点击单块接受，覆盖 onChangeDecision(hunk.id, "accept")
    fireEvent.click(acceptBtn as HTMLButtonElement)
    expect(acceptBtn).toHaveAttribute("aria-pressed", "true")

    // 无 clipboard 时点击复制直接返回，不出现状态条
    fireEvent.click(screen.getByTestId("draft-hunk-copy-merged"))
    expect(screen.queryByTestId("draft-hunk-status")).not.toBeInTheDocument()
  })
})
