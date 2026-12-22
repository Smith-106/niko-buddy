// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, renderHook, act, waitFor } from "@testing-library/react"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  listen: vi.fn(),
  listDirectory: vi.fn(),
  inventoryProjectBackupScope: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: mocks.isTauri,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@/commands/fs", () => ({
  listDirectory: mocks.listDirectory,
}))

vi.mock("@/lib/backup/export", () => ({
  inventoryProjectBackupScope: mocks.inventoryProjectBackupScope,
}))

import {
  BackupWarnings,
  emptyFailedExport,
  emptyFailedRestore,
  emptyFailedVerify,
  formatBackupSize,
  useBackupExportLifecycle,
} from "./backup-export-contracts"

beforeEach(() => {
  mocks.isTauri.mockReturnValue(true)
  mocks.listen.mockReset().mockResolvedValue(() => {})
  mocks.listDirectory.mockReset().mockResolvedValue([])
  mocks.inventoryProjectBackupScope.mockReset().mockResolvedValue({ totalFiles: 1 })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("backup-export-contracts", () => {
  it("covers formatBackupSize, BackupWarnings, and emptyFailed* helpers", () => {
    expect(formatBackupSize(512)).toBe("512 B")
    expect(formatBackupSize(2048)).toBe("2.0 KB")
    expect(formatBackupSize(3 * 1024 * 1024)).toBe("3.0 MB")
    expect(formatBackupSize(2 * 1024 * 1024 * 1024)).toBe("2.0 GB")

    const empty = render(<BackupWarnings items={[]} />)
    expect(empty.container.firstChild).toBeNull()
    empty.unmount()

    const withWarn = render(<BackupWarnings items={["警告A"]} />)
    expect(withWarn.container.textContent).toContain("警告A")

    expect(emptyFailedExport("e1").error).toBe("e1")
    expect(emptyFailedRestore("e2").warnings).toEqual([])
    expect(emptyFailedRestore("e2", ["w"]).warnings).toEqual(["w"])
    expect(emptyFailedVerify("e3").error).toBe("e3")
  })

  it("covers useBackupExportLifecycle disposed listen, listen error, inventory/history error & non-Tauri", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    // 1) non-Tauri early return
    mocks.isTauri.mockReturnValue(false)
    const r0 = renderHook(() => useBackupExportLifecycle("/proj"))
    expect(r0.result.current.backupHistory).toEqual([])
    expect(r0.result.current.scopeInventory).toBeNull()
    r0.unmount()

    // 2) Tauri: listen resolves AFTER unmount (disposed=true -> safeUnlisten) + inventory/history reject
    mocks.isTauri.mockReturnValue(true)
    const unlistenSpy = vi.fn()
    let resolveListen!: (fn: () => void) => void
    mocks.listen.mockImplementationOnce(
      () => new Promise<() => void>((res) => { resolveListen = res }),
    )
    mocks.inventoryProjectBackupScope.mockRejectedValueOnce(new Error("inv-boom"))
    mocks.listDirectory.mockRejectedValueOnce(new Error("dir-boom"))

    const r1 = renderHook(() => useBackupExportLifecycle("/proj"))
    await waitFor(() => expect(warnSpy).toHaveBeenCalled())
    r1.unmount()
    await act(async () => { resolveListen(unlistenSpy) })
    expect(unlistenSpy).toHaveBeenCalled()

    // 3) Tauri: listen rejects + listDirectory returns null/entries + progress event
    mocks.listen.mockRejectedValueOnce(new Error("listen-boom"))
    mocks.listDirectory.mockResolvedValueOnce([
      { name: "a.zip", path: "/proj/backups/auto/a.zip" },
      { name: "b.zip", path: "/proj/backups/auto/b.zip" },
      { name: "ignore.txt", path: "/proj/backups/auto/ignore.txt" },
    ])
    const r2 = renderHook(({ p }) => useBackupExportLifecycle(p), { initialProps: { p: "/proj2" } })
    await waitFor(() => expect(r2.result.current.backupHistory).toHaveLength(2))
    expect(r2.result.current.backupHistory[0]?.name).toBe("b.zip")
    r2.rerender({ p: "/proj3" })
    r2.unmount()
  })
})
