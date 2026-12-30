// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

const clearCrashRecoveryMock = vi.hoisted(() => vi.fn())
const loadPendingCrashRecoveriesMock = vi.hoisted(() => vi.fn())
const scanCloudConflictCopiesMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/editor-crash-recovery", () => ({
  clearCrashRecovery: clearCrashRecoveryMock,
  loadPendingCrashRecoveries: loadPendingCrashRecoveriesMock,
  scanCloudConflictCopies: scanCloudConflictCopiesMock,
}))

import type { CloudConflictCopy, CrashRecoveryEntry } from "@/lib/editor-crash-recovery"
import { CrashRecoveryBanner } from "./crash-recovery-banner"

afterEach(() => {
  cleanup()
  clearCrashRecoveryMock.mockReset()
  loadPendingCrashRecoveriesMock.mockReset()
  scanCloudConflictCopiesMock.mockReset()
})

const SAMPLE_ENTRY: CrashRecoveryEntry = {
  entryId: "a1b2c3d4e5f60718293a4b5c",
  targetRelPath: "QM/chapters/第1章.md",
  content: "第一段\n崩溃前补写的精彩反转\n第三段",
  updatedAtMs: 1700000050000,
  baseMtimeMs: 1700000010000,
  diskMtimeMs: 1700000010000,
  diskContent: "第一段\n磁盘上的旧草稿\n第三段",
  isNewerThanDisk: true,
  contentSha256: "abc123",
  recoveryFilePath: ".novel/.crash-recovery/a1b2c3d4e5f60718293a4b5c.tmp",
}

const SAMPLE_CONFLICT: CloudConflictCopy = {
  relPath: "QM/chapters/第1章-DESKTOP-AB12CD3.md",
  fileName: "第1章-DESKTOP-AB12CD3.md",
  provider: "onedrive",
  suspectedOriginalRelPath: "QM/chapters/第1章.md",
  sizeBytes: 1024,
  modifiedAtMs: 1700000020000,
}

describe("CrashRecoveryBanner", () => {
  it("renders Myers diff preview and requires explicit user click to confirm restore or discard", async () => {
    const onConfirmRestore = vi.fn()
    const onDiscardEntry = vi.fn()

    render(
      <CrashRecoveryBanner
        entries={[SAMPLE_ENTRY]}
        onConfirmRestore={onConfirmRestore}
        onDiscardEntry={onDiscardEntry}
      />,
    )

    // 绝不静默自动恢复
    expect(onConfirmRestore).not.toHaveBeenCalled()

    const diffPanel = screen.getByTestId("crash-recovery-diff-panel")
    expect(diffPanel.textContent).toContain("磁盘上的旧草稿")
    expect(diffPanel.textContent).toContain("崩溃前补写的精彩反转")

    // 收起与重新展开差异视图
    const toggleBtn = screen.getByTestId("crash-recovery-toggle-diff")
    fireEvent.click(toggleBtn)
    expect(screen.queryByTestId("crash-recovery-diff-panel")).toBeNull()
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId("crash-recovery-diff-panel")).toBeTruthy()

    // 显式点击确认恢复
    fireEvent.click(screen.getByTestId("crash-recovery-confirm-restore"))
    await waitFor(() => expect(onConfirmRestore).toHaveBeenCalledTimes(1))
    expect(onConfirmRestore).toHaveBeenCalledWith(SAMPLE_ENTRY)

    // 显式点击丢弃
    fireEvent.click(screen.getByTestId("crash-recovery-discard"))
    await waitFor(() => expect(onDiscardEntry).toHaveBeenCalledTimes(1))
    expect(onDiscardEntry).toHaveBeenCalledWith(SAMPLE_ENTRY)
  })

  it("displays non-blocking workspace lock warning that can be dismissed and read-only cloud conflict alert without any delete button", async () => {
    const onConflictsReloaded = vi.fn()
    scanCloudConflictCopiesMock.mockResolvedValue({
      conflicts: [SAMPLE_CONFLICT],
      scannedFiles: 5,
      truncated: false,
    })

    render(
      <CrashRecoveryBanner
        projectPath="/book"
        entries={[]}
        conflicts={[SAMPLE_CONFLICT]}
        workspaceLock={{
          acquired: false,
          lockPath: ".novel/.workspace.lock",
          warning: "检测到另一实例可能正在编辑此工作区",
        }}
        onConfirmRestore={vi.fn()}
        onConflictsReloaded={onConflictsReloaded}
      />,
    )

    const lockBanner = screen.getByTestId("workspace-lock-warning-banner")
    expect(lockBanner.textContent).toContain("另一实例可能正在编辑")
    fireEvent.click(screen.getByTestId("workspace-lock-dismiss"))
    expect(screen.queryByTestId("workspace-lock-warning-banner")).toBeNull()

    const conflictBanner = screen.getByTestId("cloud-conflict-readonly-banner")
    expect(conflictBanner.textContent).toContain("QM/chapters/第1章-DESKTOP-AB12CD3.md")
    expect(conflictBanner.textContent).toContain("OneDrive")
    // 只读告警：不包含任何删除按钮
    expect(conflictBanner.textContent).not.toContain("删除冲突")
    expect(screen.queryByTestId("crash-recovery-discard")).toBeNull()

    fireEvent.click(screen.getByTestId("cloud-conflict-rescan"))
    await waitFor(() => expect(scanCloudConflictCopiesMock).toHaveBeenCalledWith("/book"))
    expect(onConflictsReloaded).toHaveBeenCalledWith([SAMPLE_CONFLICT])
  })

  it("falls back to clearCrashRecovery and reloads entries when onDiscardEntry is omitted", async () => {
    clearCrashRecoveryMock.mockResolvedValue({
      removedCount: 1,
      removedIds: [SAMPLE_ENTRY.entryId],
    })
    loadPendingCrashRecoveriesMock.mockResolvedValue({
      entries: [],
      workspaceLock: { acquired: true, lockPath: ".novel/.workspace.lock", warning: null },
    })
    const onEntriesReloaded = vi.fn()

    render(
      <CrashRecoveryBanner
        projectPath="/book"
        entries={[SAMPLE_ENTRY]}
        onConfirmRestore={vi.fn()}
        onEntriesReloaded={onEntriesReloaded}
      />,
    )

    fireEvent.click(screen.getByTestId("crash-recovery-discard"))
    await waitFor(() =>
      expect(clearCrashRecoveryMock).toHaveBeenCalledWith("/book", {
        entryId: SAMPLE_ENTRY.entryId,
      }),
    )
    await waitFor(() => expect(onEntriesReloaded).toHaveBeenCalledWith([]))
  })

  it("renders nothing when there are no pending recoveries, no conflicts, and lock is acquired", () => {
    const { container } = render(
      <CrashRecoveryBanner
        entries={[]}
        conflicts={[]}
        workspaceLock={{ acquired: true, lockPath: ".novel/.workspace.lock", warning: null }}
        onConfirmRestore={vi.fn()}
      />,
    )
    expect(container.firstChild).toBeNull()
  })
})
