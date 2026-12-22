// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import { act, fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import {
  BackupExportView,
  type CanonAutoBackupResult,
  type CanonExportResult,
  type CanonRestoreResult,
  type CanonVerifyResult,
} from "./backup-export-view"

const mocks = vi.hoisted(() => ({
  t: vi.fn((key: string, opts?: Record<string, unknown>) => {
    if (opts && typeof opts.components === "string") {
      return `${key}|${opts.components}`
    }
    if (opts && typeof opts.message === "string") {
      return `${key}|${opts.message}`
    }
    return key
  }),
  invoke: vi.fn(),
  save: vi.fn(),
  open: vi.fn(),
  ask: vi.fn(),
  listDir: vi.fn(),
  fileExists: vi.fn(),
  listen: vi.fn(),
  unlisten: vi.fn(),
  listenHandler: null as ((event: { payload: unknown }) => void) | null,
  project: { path: "E:/Novel", name: "Novel" } as { path: string; name: string } | null,
  isTauri: true,
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: mocks.ask,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri,
}))

vi.mock("@/commands/fs", () => ({
  listDirectory: mocks.listDir,
  fileExists: mocks.fileExists,
  pickOpen: mocks.open,
  pickSave: mocks.save,
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: { project: unknown }) => unknown) =>
      selector({ project: mocks.project }),
  }
})

vi.mock("@/components/backup/CloudBackupPanel", () => ({
  CloudBackupPanel: ({ projectPath }: { projectPath: string }) => (
    <div data-testid="mock-cloud-backup">{projectPath}</div>
  ),
}))

vi.mock("@/components/timemachine/SnapshotTimeline", () => ({
  SnapshotTimeline: ({ projectPath }: { projectPath: string }) => (
    <div data-testid="mock-snapshot-timeline">{projectPath}</div>
  ),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeVerifyResult(overrides: Partial<CanonVerifyResult> = {}): CanonVerifyResult {
  return {
    success: true,
    containerChecksumMatches: true,
    computedChecksum: "c".repeat(64),
    manifestFound: true,
    fileCount: 8,
    contentDigestVerified: true,
    warnings: [],
    error: null,
    formatVersion: 2,
    componentCounts: {
      status: 1,
      drafts: 0,
      qmDrafts: 0,
      canonLancedb: 1,
      wiki: 2,
      snapshots: 0,
      rootDocs: 0,
    },
    ...overrides,
  }
}

function makeExportResult(overrides: Partial<CanonExportResult> = {}): CanonExportResult {
  return {
    success: true,
    warnings: [],
    fileCount: 3,
    totalSize: 512,
    checksumSha256: "a".repeat(64),
    sidecarPath: "E:/out.zip.sha256",
    error: null,
    ...overrides,
  }
}

function makeRestoreResult(overrides: Partial<CanonRestoreResult> = {}): CanonRestoreResult {
  return {
    success: true,
    restoredStatus: false,
    restoredDrafts: false,
    restoredCanonLancedb: false,
    restoredFiles: 0,
    checksumVerified: true,
    autoBackupPath: null,
    warnings: [],
    error: null,
    formatVersion: 2,
    restoredWiki: false,
    restoredSnapshots: false,
    restoredQmDrafts: false,
    restoredRootDocs: false,
    ...overrides,
  }
}

function makeAutoResult(overrides: Partial<CanonAutoBackupResult> = {}): CanonAutoBackupResult {
  return {
    success: true,
    backupPath: "E:/Novel/backups/auto/manual.zip",
    checksumSha256: "b".repeat(64),
    warnings: [],
    error: null,
    ...overrides,
  }
}

beforeEach(() => {
  mocks.t.mockClear()
  mocks.invoke.mockReset()
  mocks.save.mockReset()
  mocks.open.mockReset()
  mocks.ask.mockReset()
  mocks.listDir.mockReset()
  mocks.fileExists.mockReset()
  mocks.fileExists.mockResolvedValue(false)
  mocks.listDir.mockImplementation(async (dirPath: string) => {
    if (String(dirPath).includes("/backups/auto")) {
      return [{ name: "20260102-auto.zip", path: "E:/Novel/backups/auto/20260102-auto.zip" }]
    }
    return []
  })
  mocks.listen.mockReset()
  mocks.unlisten.mockReset()
  mocks.listenHandler = null
  mocks.listen.mockImplementation(
    (_event: string, handler: (e: { payload: unknown }) => void) => {
      mocks.listenHandler = handler
      return Promise.resolve(mocks.unlisten)
    },
  )
  mocks.project = { path: "E:/Novel", name: "Novel" }
  mocks.isTauri = true
  localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe("BackupExportView coverage", () => {
  it("renders verify card branches (contentDigestVerified=false, formatVersion, componentCounts) and restore all-false v2 flags", async () => {
    mocks.open.mockResolvedValue("E:/v2.zip")
    mocks.ask.mockResolvedValue(true)
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "canon_verify_export") {
        return makeVerifyResult({
          contentDigestVerified: false,
          formatVersion: 2,
          componentCounts: {
            status: 1,
            drafts: 0,
            qmDrafts: 0,
            canonLancedb: 0,
            wiki: 3,
            snapshots: 0,
            rootDocs: 0,
          },
        })
      }
      if (cmd === "canon_restore_project") {
        return makeRestoreResult()
      }
      return undefined
    })

    render(<BackupExportView />)
    fireEvent.click(screen.getByText("novel.backupExport.verifyButton"))
    const summary = await screen.findByTestId("verify-component-summary")
    expect(summary.textContent).toContain("novel.backupExport.restoreComponentWiki(3)")
    expect(screen.getByText(/✗/)).toBeInTheDocument()
    expect(screen.getByText(/novel\.backupExport\.verifyFormatVersion/)).toBeInTheDocument()

    fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
    const detail = await screen.findByTestId("restore-components-detail")
    // All 7 component flags are false -> render "—"
    expect(detail.textContent?.match(/—/g)?.length).toBe(7)
  })

  it("handles v2 restore with undefined counts, all-zero counts, undefined formatVersion, and empty verify error", async () => {
    mocks.open.mockResolvedValue("E:/test.zip")
    mocks.ask.mockResolvedValue(false)

    // 1) v2 with componentCounts undefined -> default 3-component fallback label
    mocks.invoke.mockResolvedValueOnce(makeVerifyResult({ formatVersion: 2, componentCounts: undefined }))
    const { unmount } = render(<BackupExportView />)
    fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
    await waitFor(() => {
      expect(mocks.ask).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("novel.backupExport.restoreComponentWiki"),
          variant: "destructive",
        }),
      )
    })

    // 2) v2 with all-zero componentCounts -> scopeEmpty fallback
    mocks.invoke.mockResolvedValueOnce(
      makeVerifyResult({
        formatVersion: 2,
        componentCounts: {
          status: 0,
          drafts: 0,
          qmDrafts: 0,
          canonLancedb: 0,
          wiki: 0,
          snapshots: 0,
          rootDocs: 0,
        },
      }),
    )
    fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
    await waitFor(() => {
      expect(mocks.ask).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("novel.backupExport.scopeEmpty"),
          variant: "destructive",
        }),
      )
    })

    // 3) formatVersion undefined -> defaults to v1 warning
    mocks.invoke.mockResolvedValueOnce(makeVerifyResult({ formatVersion: undefined }))
    fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
    await waitFor(() => {
      expect(mocks.ask).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: "novel.backupExport.restoreConfirmV1Warning",
          variant: "destructive",
        }),
      )
    })

    // 4) preflight failed with null/empty error -> verifyPreflightFailed fallback
    mocks.invoke.mockResolvedValueOnce(makeVerifyResult({ success: false, error: "" }))
    fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
    expect(await screen.findByText("novel.backupExport.verifyPreflightFailed")).toBeInTheDocument()
    unmount()
  })

  it("handles progress current=0 percent fallback and cancelBackup failure with null progress + unmount during cancel", async () => {
    const saveDef = deferred<string | null>()
    mocks.save.mockReturnValueOnce(saveDef.promise)
    mocks.invoke.mockImplementationOnce(async (cmd: string) => {
      if (cmd === "cancel_backup") throw new Error("cancel err")
      return undefined
    })

    const r1 = render(<BackupExportView />)
    fireEvent.click(screen.getByText("novel.backupExport.exportButton"))
    const cancelBtn = await screen.findByTestId("backup-cancel-button")

    // Progress is still null -> cancel error creates fallback progress object
    fireEvent.click(cancelBtn)
    await waitFor(() => {
      expect(screen.getByTestId("backup-progress-area").textContent).toContain(
        "novel.backupExport.cancelFailed|Error: cancel err",
      )
    })

    // Emit progress event with current=0 and total=10 -> exercises `(progress.current || 0)` falsy branch
    act(() => {
      mocks.listenHandler?.({ payload: { stage: "packing", current: 0, total: 10 } })
    })
    expect(screen.getByTestId("backup-progress-area").textContent).toContain("0/10 (0%)")

    // Unmount while second cancel is in flight -> mountedRef.current false branch in finally
    const cancelDef = deferred<void>()
    mocks.invoke.mockImplementationOnce(() => cancelDef.promise)
    fireEvent.click(screen.getByTestId("backup-cancel-button"))
    r1.unmount()
    await act(async () => {
      cancelDef.resolve(undefined)
      saveDef.resolve(null)
      await Promise.resolve()
    })
  })

  it("ignores stale completions after unmount across export, verify, restore, history restore, and auto backup", async () => {
    // Export: stale after pickSave
    {
      const saveDef = deferred<string | null>()
      mocks.save.mockReturnValueOnce(saveDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.exportButton"))
      r.unmount()
      await act(async () => {
        saveDef.resolve("E:/a.zip")
        await Promise.resolve()
      })
      expect(mocks.invoke).not.toHaveBeenCalledWith("canon_export_project", expect.anything())
    }

    // Export: stale after invoke resolve
    {
      const expDef = deferred<CanonExportResult>()
      mocks.save.mockResolvedValueOnce("E:/b.zip")
      mocks.invoke.mockReturnValueOnce(expDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.exportButton"))
      await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("canon_export_project", expect.anything()))
      r.unmount()
      await act(async () => {
        expDef.resolve(makeExportResult())
        await Promise.resolve()
      })
    }

    // Export: stale after invoke reject
    {
      const expDef = deferred<CanonExportResult>()
      mocks.save.mockResolvedValueOnce("E:/c.zip")
      mocks.invoke.mockReturnValueOnce(expDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.exportButton"))
      await waitFor(() => expect(mocks.save).toHaveBeenCalled())
      await act(async () => { await Promise.resolve() })
      r.unmount()
      await act(async () => {
        expDef.reject(new Error("late export err"))
        await Promise.resolve()
      })
    }

    // Verify: stale after pickOpen, invoke resolve, invoke reject
    {
      const openDef = deferred<string | null>()
      mocks.open.mockReturnValueOnce(openDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.verifyButton"))
      r.unmount()
      await act(async () => {
        openDef.resolve("E:/v.zip")
        await Promise.resolve()
      })
    }
    {
      const verDef = deferred<CanonVerifyResult>()
      mocks.open.mockResolvedValueOnce("E:/v2.zip")
      mocks.invoke.mockReturnValueOnce(verDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.verifyButton"))
      await act(async () => { await Promise.resolve() })
      r.unmount()
      await act(async () => {
        verDef.resolve(makeVerifyResult())
        await Promise.resolve()
      })
    }
    {
      const verDef = deferred<CanonVerifyResult>()
      mocks.open.mockResolvedValueOnce("E:/v3.zip")
      mocks.invoke.mockReturnValueOnce(verDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.verifyButton"))
      await act(async () => { await Promise.resolve() })
      r.unmount()
      await act(async () => {
        verDef.reject(new Error("late verify err"))
        await Promise.resolve()
      })
    }

    // Restore: stale after pickOpen, stale after pickOpen reject, stale after verify/ask/restore
    {
      const openDef = deferred<string | null>()
      mocks.open.mockReturnValueOnce(openDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
      r.unmount()
      await act(async () => {
        openDef.resolve("E:/r.zip")
        await Promise.resolve()
      })
    }
    {
      const openDef = deferred<string | null>()
      mocks.open.mockReturnValueOnce(openDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
      r.unmount()
      await act(async () => {
        openDef.reject(new Error("late open err"))
        await Promise.resolve()
      })
    }
    {
      const verDef = deferred<CanonVerifyResult>()
      mocks.open.mockResolvedValueOnce("E:/r-ver.zip")
      mocks.invoke.mockReturnValueOnce(verDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
      await act(async () => { await Promise.resolve() })
      r.unmount()
      await act(async () => {
        verDef.resolve(makeVerifyResult())
        await Promise.resolve()
      })
    }
    {
      const askDef = deferred<boolean>()
      mocks.open.mockResolvedValueOnce("E:/r-ask.zip")
      mocks.invoke.mockResolvedValueOnce(makeVerifyResult())
      mocks.ask.mockReturnValueOnce(askDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
      await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1))
      r.unmount()
      await act(async () => {
        askDef.resolve(true)
        await Promise.resolve()
      })
    }
    {
      const resDef = deferred<CanonRestoreResult>()
      mocks.open.mockResolvedValueOnce("E:/r-res.zip")
      mocks.ask.mockResolvedValueOnce(true)
      mocks.invoke
        .mockResolvedValueOnce(makeVerifyResult())
        .mockReturnValueOnce(resDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.restoreButton"))
      await waitFor(() =>
        expect(mocks.invoke).toHaveBeenCalledWith("canon_restore_project", expect.anything()),
      )
      r.unmount()
      await act(async () => {
        resDef.resolve(makeRestoreResult())
        await Promise.resolve()
      })
    }

    // History restore: stale on reject
    {
      const verDef = deferred<CanonVerifyResult>()
      mocks.invoke.mockReturnValueOnce(verDef.promise)
      const r = render(<BackupExportView />)
      const histBtn = await screen.findByTestId("restore-history-20260102-auto.zip")
      fireEvent.click(histBtn)
      r.unmount()
      await act(async () => {
        verDef.reject(new Error("late hist err"))
        await Promise.resolve()
      })
    }

    // Auto backup: stale on resolve & stale on reject
    {
      const autoDef = deferred<CanonAutoBackupResult>()
      mocks.invoke.mockReturnValueOnce(autoDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.autoButton"))
      r.unmount()
      await act(async () => {
        autoDef.resolve(makeAutoResult())
        await Promise.resolve()
      })
    }
    {
      const autoDef = deferred<CanonAutoBackupResult>()
      mocks.invoke.mockReturnValueOnce(autoDef.promise)
      const r = render(<BackupExportView />)
      fireEvent.click(screen.getByText("novel.backupExport.autoButton"))
      r.unmount()
      await act(async () => {
        autoDef.reject(new Error("late auto err"))
        await Promise.resolve()
      })
    }

    expect(screen.queryByTestId("backup-export-view")).toBeNull()
  })
})
