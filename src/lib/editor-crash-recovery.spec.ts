// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const invokeTypedMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: invokeTypedMock,
}))

import {
  clearCrashRecovery,
  loadPendingCrashRecoveries,
  scanCloudConflictCopies,
  scheduleCrashRecoveryWrite,
} from "./editor-crash-recovery"

describe("editor-crash-recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    invokeTypedMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("debounces repeated edits within 5s, flushes at maxWaitMs during continuous typing, and writes latest snapshot", async () => {
    invokeTypedMock.mockResolvedValue({
      entryId: "a1b2c3d4e5f60718293a4b5c",
      recoveryFilePath: ".novel/.crash-recovery/a1b2c3d4e5f60718293a4b5c.tmp",
      updatedAtMs: 1700000005000,
      contentSha256: "abc",
      byteLength: 12,
    })

    const onWritten = vi.fn()
    scheduleCrashRecoveryWrite(
      {
        projectPath: "/book",
        targetRelPath: "QM\\chapters\\ch1.md",
        content: "第一稿",
        baseMtimeMs: 1700000000000,
      },
      { onWritten },
    )

    vi.advanceTimersByTime(3000)
    expect(invokeTypedMock).not.toHaveBeenCalled()

    scheduleCrashRecoveryWrite(
      {
        projectPath: "/book",
        targetRelPath: "QM/chapters/ch1.md",
        content: "最新热稿内容",
        baseMtimeMs: 1700000000000,
      },
      { onWritten },
    )

    // 默认 maxWaitMs=5000ms 保底：距首次编辑 4999ms 尚未触发，第 5000ms 触发一次原子落盘
    vi.advanceTimersByTime(1999)
    expect(invokeTypedMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(invokeTypedMock).toHaveBeenCalledTimes(1)
    expect(invokeTypedMock).toHaveBeenCalledWith("crash_recovery_write", {
      projectPath: "/book",
      targetRelPath: "QM/chapters/ch1.md",
      content: "最新热稿内容",
      baseMtimeMs: 1700000000000,
    })
    expect(onWritten).toHaveBeenCalledTimes(1)

    // 连续不停顿输入（每 1s 输入一次，持续 11s）：必须每 5s 至少落盘一次
    for (let sec = 1; sec <= 11; sec += 1) {
      scheduleCrashRecoveryWrite({
        projectPath: "/book",
        targetRelPath: "QM/chapters/ch1.md",
        content: `连续输入-${sec}`,
      })
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(invokeTypedMock.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it("supports immediate flush and cancellation without writing", async () => {
    invokeTypedMock.mockResolvedValue({
      entryId: "00112233445566778899aabb",
      recoveryFilePath: ".novel/.crash-recovery/00112233445566778899aabb.tmp",
      updatedAtMs: 1700000010000,
      contentSha256: "def",
      byteLength: 6,
    })

    const cancelled = scheduleCrashRecoveryWrite({
      projectPath: "/book",
      targetRelPath: "QM/chapters/ch2.md",
      content: "cancelled",
    })
    cancelled.cancel()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(invokeTypedMock).not.toHaveBeenCalled()

    const handle = scheduleCrashRecoveryWrite({
      projectPath: "/book",
      targetRelPath: "QM/chapters/ch2.md",
      content: "flushed",
    })
    const result = await handle.flush()
    expect(result?.entryId).toBe("00112233445566778899aabb")
    expect(invokeTypedMock).toHaveBeenCalledTimes(1)
  })

  it("logs warning and invokes onError when write fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onError = vi.fn()
    invokeTypedMock.mockRejectedValue(new Error("disk full"))

    const handle = scheduleCrashRecoveryWrite(
      {
        projectPath: "/book",
        targetRelPath: "QM/chapters/ch1.md",
        content: "content",
      },
      { onError },
    )

    const result = await handle.flush()
    expect(result).toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it("filters loadPendingCrashRecoveries to strictly newer differing snapshots while preserving workspaceLock warning", async () => {
    invokeTypedMock.mockResolvedValue({
      entries: [
        {
          entryId: "111111111111111111111111",
          targetRelPath: "QM/chapters/ch1.md",
          content: "热稿新内容",
          updatedAtMs: 1700000020000,
          baseMtimeMs: 1700000010000,
          diskMtimeMs: 1700000010000,
          diskContent: "磁盘旧内容",
          isNewerThanDisk: true,
          contentSha256: "aaa",
          recoveryFilePath: ".novel/.crash-recovery/111111111111111111111111.tmp",
        },
        {
          entryId: "222222222222222222222222",
          targetRelPath: "QM/chapters/ch2.md",
          content: "与磁盘一致",
          updatedAtMs: 1700000020000,
          baseMtimeMs: 1700000010000,
          diskMtimeMs: 1700000010000,
          diskContent: "与磁盘一致",
          isNewerThanDisk: true,
          contentSha256: "bbb",
          recoveryFilePath: ".novel/.crash-recovery/222222222222222222222222.tmp",
        },
        {
          entryId: "333333333333333333333333",
          targetRelPath: "QM/chapters/ch3.md",
          content: "过期旧热稿",
          updatedAtMs: 1700000005000,
          baseMtimeMs: 1700000000000,
          diskMtimeMs: 1700000015000,
          diskContent: "磁盘已更新",
          isNewerThanDisk: false,
          contentSha256: "ccc",
          recoveryFilePath: ".novel/.crash-recovery/333333333333333333333333.tmp",
        },
      ],
      workspaceLock: {
        acquired: false,
        lockPath: ".novel/.workspace.lock",
        warning: "检测到另一实例可能正在编辑此工作区",
      },
    })

    const report = await loadPendingCrashRecoveries("/book")
    expect(report.entries).toHaveLength(1)
    expect(report.entries[0]?.targetRelPath).toBe("QM/chapters/ch1.md")
    expect(report.workspaceLock.acquired).toBe(false)
    expect(report.workspaceLock.warning).toContain("另一实例")
  })

  it("cancels pending debounce timer on clearCrashRecovery and maps scanCloudConflictCopies", async () => {
    invokeTypedMock
      .mockResolvedValueOnce({ removedCount: 1, removedIds: ["111111111111111111111111"] })
      .mockResolvedValueOnce({
        conflicts: [
          {
            relPath: "QM/chapters/ch1-DESKTOP-AB12.md",
            fileName: "ch1-DESKTOP-AB12.md",
            provider: "onedrive",
            suspectedOriginalRelPath: "QM/chapters/ch1.md",
            sizeBytes: 512,
            modifiedAtMs: 1700000000000,
          },
        ],
        scannedFiles: 10,
        truncated: false,
      })

    scheduleCrashRecoveryWrite({
      projectPath: "/book",
      targetRelPath: "QM/chapters/ch1.md",
      content: "unsaved",
    })

    const cleared = await clearCrashRecovery("/book", {
      targetRelPath: "QM/chapters/ch1.md",
    })
    expect(cleared.removedCount).toBe(1)

    // 推进 6s，确认已取消的定时器不会回写
    await vi.advanceTimersByTimeAsync(6000)
    expect(invokeTypedMock).toHaveBeenCalledTimes(1)
    expect(invokeTypedMock).toHaveBeenCalledWith("crash_recovery_clear", {
      projectPath: "/book",
      targetRelPath: "QM/chapters/ch1.md",
      entryId: null,
    })

    const scan = await scanCloudConflictCopies("/book")
    expect(scan.conflicts).toHaveLength(1)
    expect(scan.conflicts[0]?.provider).toBe("onedrive")
    expect(invokeTypedMock).toHaveBeenLastCalledWith("scan_cloud_conflict_copies", {
      projectPath: "/book",
    })
  })
})
