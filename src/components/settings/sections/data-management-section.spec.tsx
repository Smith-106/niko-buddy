// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 100% coverage spec for src/components/settings/sections/data-management-section.tsx

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import {
  act,
  fireEvent,
  render,
  screen,
} from "@/test-helpers/component-test-utils"
import { DataManagementSection } from "./data-management-section"
import type { BackupProgressPayload } from "@/lib/backup/types"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"

let confirmMock = vi.fn<(message?: string) => boolean>(() => true)

const mocks = vi.hoisted(() => {
  return {
    t: vi.fn((key: string, _options?: Record<string, unknown>) => key),
    exportBackup: vi.fn(),
    cancelBackup: vi.fn(async () => {}),
    importBackup: vi.fn(),
    runCanonHistoryBackfill: vi.fn(),
    setActiveView: vi.fn(),
    setActiveSettingsCategory: vi.fn(),
    project: { path: "E:/Novel", name: "Test Novel" },
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
  initReactI18next: { type: "3rdParty", init: vi.fn() },
}))

vi.mock("@/lib/backup/export", () => ({
  exportBackup: mocks.exportBackup,
  cancelBackup: mocks.cancelBackup,
}))

vi.mock("@/lib/backup/import", () => ({
  importBackup: mocks.importBackup,
}))

vi.mock("@/lib/novel/canon/canon-backfill", () => ({
  runCanonHistoryBackfill: mocks.runCanonHistoryBackfill,
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (
      selector: (s: {
        project: { path: string; name: string } | null
        offlineMode: boolean
        setActiveView: typeof mocks.setActiveView
        setActiveSettingsCategory: typeof mocks.setActiveSettingsCategory
      }) => unknown,
    ) =>
      selector({
        project: mocks.project,
        offlineMode: false,
        setActiveView: mocks.setActiveView,
        setActiveSettingsCategory: mocks.setActiveSettingsCategory,
      }),
  }
})

function exportResult(overrides: Partial<Parameters<typeof mocks.exportBackup>[0]> & object = {}) {
  return {
    success: true,
    warnings: [] as string[],
    fileCount: 3,
    totalSize: 512,
    error: null,
    ...overrides,
  }
}

function importResult(overrides: object = {}) {
  return {
    success: true,
    appState: null,
    localStorageData: null,
    projects: [] as Array<{ id: string; path: string; name: string; success: boolean; error: string | null }>,
    warnings: [] as string[],
    error: null,
    ...overrides,
  }
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

beforeEach(() => {
  mocks.t.mockClear()
  mocks.exportBackup.mockReset()
  mocks.importBackup.mockReset()
  mocks.runCanonHistoryBackfill.mockReset()
  mocks.setActiveView.mockReset()
  mocks.setActiveSettingsCategory.mockReset()
  mocks.exportBackup.mockResolvedValue(exportResult())
  mocks.importBackup.mockResolvedValue(importResult())
  confirmMock = vi.fn(() => true)
  setConfirmDialogHandler((opts) => confirmMock(opts.message))
})

afterEach(() => {
  cleanup()
  resetConfirmDialogForTests()
})

describe("DataManagementSection", () => {
  it("renders header, export/import cards, privacy policy section, full strategy checked, enabled buttons", () => {
    render(<DataManagementSection />)
    expect(screen.getByText("settings.sections.dataManagement.title")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.exportTitle")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.importTitle")).toBeInTheDocument()
    expect(screen.getByTestId("privacy-policy-section")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.securityWarning")).toBeInTheDocument()
    const fullRadio = screen.getByRole("radio", { name: "settings.sections.dataManagement.importStrategyFull" }) as HTMLInputElement
    expect(fullRadio.checked).toBe(true)
    expect(screen.getByText("settings.sections.dataManagement.exportButton")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.importButton")).toBeInTheDocument()
  })

  it("export success: shows success block, file count + size in B, and warnings", async () => {
    mocks.exportBackup.mockResolvedValue(
      exportResult({ fileCount: 2, totalSize: 512, warnings: ["disk nearly full"] }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.exportSuccess")).toBeInTheDocument()
    })
    // 文件数/大小经 t() 插值渲染 —— 断言 t 收到的 params
    const fileCountCall = mocks.t.mock.calls.find(
      (c) => c[0] === "settings.sections.dataManagement.fileCount",
    )
    expect(fileCountCall?.[1]).toMatchObject({ count: 2, size: "512 B" })
    expect(screen.getByText("⚠ disk nearly full")).toBeInTheDocument()
  })

  it("export success with KB-sized output", async () => {
    mocks.exportBackup.mockResolvedValue(exportResult({ totalSize: 2048 }))
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.exportSuccess")).toBeInTheDocument()
    })
    const fileCountCall = mocks.t.mock.calls.find(
      (c) => c[0] === "settings.sections.dataManagement.fileCount",
    )
    expect(fileCountCall?.[1]).toMatchObject({ size: "2.0 KB" })
  })

  it("export success with MB-sized output", async () => {
    mocks.exportBackup.mockResolvedValue(exportResult({ totalSize: 3 * 1024 * 1024 }))
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.exportSuccess")).toBeInTheDocument()
    })
    const fileCountCall = mocks.t.mock.calls.find(
      (c) => c[0] === "settings.sections.dataManagement.fileCount",
    )
    expect(fileCountCall?.[1]).toMatchObject({ size: "3.0 MB" })
  })

  it("export success with GB-sized output", async () => {
    mocks.exportBackup.mockResolvedValue(exportResult({ totalSize: 2 * 1024 * 1024 * 1024 }))
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.exportSuccess")).toBeInTheDocument()
    })
    const fileCountCall = mocks.t.mock.calls.find(
      (c) => c[0] === "settings.sections.dataManagement.fileCount",
    )
    expect(fileCountCall?.[1]).toMatchObject({ size: "2.0 GB" })
  })

  it("export failure: shows String(err) (with Error: prefix) and no success block", async () => {
    mocks.exportBackup.mockRejectedValue(new Error("disk write failed"))
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await waitFor(() => {
      expect(screen.getByText("Error: disk write failed")).toBeInTheDocument()
    })
    expect(screen.queryByText("settings.sections.dataManagement.exportSuccess")).not.toBeInTheDocument()
  })

  it("export progress: pending export shows progress bar, then clears when not done", async () => {
    let progressCb: ((p: BackupProgressPayload) => void) | undefined
    let resolveExport: ((r: ReturnType<typeof exportResult>) => void) | undefined
    // 注意：不能用 async 包装的 mock —— React 19.2 act 环境下 async 内层 await 的
    // resolve 传播不可靠；用裸 Promise 工厂（与通过测试的模式一致）
    mocks.exportBackup.mockImplementation(
      (cb: (p: BackupProgressPayload) => void) =>
        new Promise<ReturnType<typeof exportResult>>((resolve) => {
          progressCb = cb
          resolveExport = resolve
        }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await flushAsync()

    expect(screen.getByText("settings.sections.dataManagement.exporting")).toBeInTheDocument()
    act(() =>
      progressCb?.({
        operation: "export",
        stage: "archiving",
        current: 3,
        total: 10,
        message: "packing files",
      }),
    )
    expect(screen.getByText("packing files")).toBeInTheDocument()
    expect(screen.getByText("3 / 10")).toBeInTheDocument()
    // width 30% 由 style 呈现 —— 直接定位带 width 样式的内层进度条
    const bar = screen
      .getByText("packing files")
      .parentElement!.querySelectorAll("div")[1] as HTMLElement
    expect(bar.style.width).toBe("30%")

    await act(async () => {
      resolveExport?.(exportResult())
    })
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.exportSuccess")).toBeInTheDocument()
    })
    // stage 非 done → finally 清空 progress → 进度条隐藏
    expect(screen.queryByText("packing files")).not.toBeInTheDocument()
  })

  it("export progress with stage done is retained in finally", async () => {
    let progressCb: ((p: BackupProgressPayload) => void) | undefined
    mocks.exportBackup.mockImplementation((cb: (p: BackupProgressPayload) => void) => {
      progressCb = cb
      // 在 promise 兑现前上报 stage=done 的进度 → finally 的
      // `p && p.stage === "done" ? p : null` 走保留分支
      cb({
        operation: "export",
        stage: "done",
        current: 10,
        total: 10,
        message: "done now",
      })
      return exportResult()
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.exportSuccess")).toBeInTheDocument()
    })
    await flushAsync()
    // stage done → progress 保留（但 isBusy=false 时进度条不渲染）
    expect(screen.queryByText("done now")).not.toBeInTheDocument()
    // 再次导出时 progress 不应因 done 残留而立即清空（同一 finally 逻辑）
    expect(progressCb).toBeDefined()
  })

  it("export 挂起时显示取消按钮，点击调用 cancelBackup", async () => {
    let resolveExport: ((r: ReturnType<typeof exportResult>) => void) | undefined
    mocks.exportBackup.mockImplementation(
      () =>
        new Promise<ReturnType<typeof exportResult>>((resolve) => {
          resolveExport = resolve
        }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await flushAsync()
    const cancelBtn = screen.getByText("settings.sections.dataManagement.cancelExport")
    expect(cancelBtn).toBeInTheDocument()
    fireEvent.click(cancelBtn)
    expect(mocks.cancelBackup).toHaveBeenCalled()
    await act(async () => {
      resolveExport?.(exportResult())
    })
    await waitFor(() => {
      expect(screen.queryByText("settings.sections.dataManagement.cancelExport")).toBeNull()
    })
  })

  it("取消按钮：cancelBackup 拒绝时记 warn 且不产生未处理拒绝（BB-0206）", async () => {
    mocks.exportBackup.mockImplementation(
      () => new Promise<ReturnType<typeof exportResult>>(() => {}),
    )
    mocks.cancelBackup.mockRejectedValueOnce(new Error("boom"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      render(<DataManagementSection />)
      fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
      await flushAsync()
      fireEvent.click(screen.getByText("settings.sections.dataManagement.cancelExport"))
      await flushAsync()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it("progress bar renders 0% width when total is 0", async () => {
    let progressCb: ((p: BackupProgressPayload) => void) | undefined
    mocks.exportBackup.mockImplementation(
      (cb: (p: BackupProgressPayload) => void) =>
        new Promise<ReturnType<typeof exportResult>>((resolve) => {
          progressCb = cb
          void resolve
        }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.exportButton"))
    await flushAsync()
    act(() =>
      progressCb?.({
        operation: "export",
        stage: "counting",
        current: 0,
        total: 0,
        message: "counting files",
      }),
    )
    expect(screen.getByText("0 / 0")).toBeInTheDocument()
    const bar = screen
      .getByText("counting files")
      .parentElement!.querySelectorAll("div")[1] as HTMLElement
    expect(bar.style.width).toBe("0%")
  })

  it("import double-confirm：首次取消不执行；full 需两次确认，global-only 一次", async () => {
    // B 波二次确认：首次取消 → importBackup 零调用。
    confirmMock.mockReturnValueOnce(false)
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await flushAsync()
    expect(mocks.importBackup).not.toHaveBeenCalled()
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(confirmMock).toHaveBeenCalledWith("settings.sections.dataManagement.importConfirm")
    expect(mocks.t).toHaveBeenCalledWith(
      "settings.sections.dataManagement.importConfirm",
      expect.objectContaining({ strategy: "settings.sections.dataManagement.importStrategyFullShort" }),
    )
    cleanup()

    // full 策略：两次确认都通过 → 执行。
    confirmMock.mockClear()
    confirmMock.mockReturnValue(true)
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await waitFor(() => expect(mocks.importBackup).toHaveBeenCalled())
    expect(confirmMock).toHaveBeenCalledTimes(2)
    cleanup()

    // global-only：一次确认 → 执行。
    confirmMock.mockClear()
    render(<DataManagementSection />)
    fireEvent.click(screen.getByRole("radio", { name: "settings.sections.dataManagement.importStrategyGlobalOnly" }))
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await waitFor(() => expect(mocks.importBackup).toHaveBeenCalledWith(
      "global-only",
      undefined,
      expect.any(Function),
    ))
    expect(confirmMock).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it("import success with mixed project outcomes: count + failed list", async () => {
    mocks.importBackup.mockResolvedValue(
      importResult({
        projects: [
          { id: "p1", path: "/a", name: "A", success: true, error: null },
          { id: "p2", path: "/b", name: "B", success: false, error: "zip corrupt" },
        ],
      }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.importSuccess")).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.importSuccess")).toBeInTheDocument()
    })
    const restoredCall = mocks.t.mock.calls.find(
      (c) => c[0] === "settings.sections.dataManagement.restoredProjects",
    )
    expect(restoredCall?.[1]).toMatchObject({ count: 1 })
    expect(screen.getByText("✗ p2: zip corrupt")).toBeInTheDocument()
  })

  it("import success with all-successful projects: count only, no failed list", async () => {
    mocks.importBackup.mockResolvedValue(
      importResult({
        projects: [
          { id: "p1", path: "/a", name: "A", success: true, error: null },
          { id: "p2", path: "/b", name: "B", success: true, error: null },
        ],
      }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.importSuccess")).toBeInTheDocument()
    })
    const restoredCall = mocks.t.mock.calls.find(
      (c) => c[0] === "settings.sections.dataManagement.restoredProjects",
    )
    expect(restoredCall?.[1]).toMatchObject({ count: 2 })
    expect(screen.queryByText(/✗/)).not.toBeInTheDocument()
  })

  it("import success without projects: no count line", async () => {
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.importSuccess")).toBeInTheDocument()
    })
    expect(
      mocks.t.mock.calls.some((c) => c[0] === "settings.sections.dataManagement.restoredProjects"),
    ).toBe(false)
  })

  it("import failure: shows the error and import warnings", async () => {
    mocks.importBackup.mockResolvedValue(
      importResult({
        success: false,
        error: "import rejected",
        warnings: ["partial data lost"],
      }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await waitFor(() => {
      expect(screen.getByText("import rejected")).toBeInTheDocument()
    })
    expect(screen.getByText("⚠ partial data lost")).toBeInTheDocument()
  })

  it("import throws: String(err) shown (Error: prefix)", async () => {
    mocks.importBackup.mockRejectedValue(new Error("no permission"))
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await waitFor(() => expect(screen.getByText("Error: no permission")).toBeInTheDocument())
  })

  it("importing state: spinner text while pending, then done", async () => {
    let resolveImport: ((r: unknown) => void) | undefined
    mocks.importBackup.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve
        }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await flushAsync()
    expect(screen.getByText("settings.sections.dataManagement.importing")).toBeInTheDocument()

    resolveImport?.(importResult())
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.importSuccess")).toBeInTheDocument()
    })
  })

  it("switching strategy to global-only passes it to importBackup", async () => {
    render(<DataManagementSection />)
    const globalOnly = screen.getByRole("radio", { name: "settings.sections.dataManagement.importStrategyGlobalOnly" })
    fireEvent.click(globalOnly)
    expect((globalOnly as HTMLInputElement).checked).toBe(true)

    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await waitFor(() => {
      expect(mocks.importBackup).toHaveBeenCalledWith(
        "global-only",
        undefined,
        expect.any(Function),
      )
    })
  })

  it("busy state disables both buttons", async () => {
    mocks.exportBackup.mockImplementation(() => new Promise(() => {}))
    render(<DataManagementSection />)
    const exportBtn = screen.getByText("settings.sections.dataManagement.exportButton")
    const importBtn = screen.getByText("settings.sections.dataManagement.importButton")
    fireEvent.click(exportBtn)
    await flushAsync()
    expect(exportBtn.closest("button")).toBeDisabled()
    expect(importBtn.closest("button")).toBeDisabled()
  })

  it("import progress bar renders while importing", async () => {
    let progressCb: ((p: BackupProgressPayload) => void) | undefined
    let resolveImport: ((r: unknown) => void) | undefined
    mocks.importBackup.mockImplementation(
      (_strategy: string, _projects: unknown, cb: (p: BackupProgressPayload) => void) =>
        new Promise((resolve) => {
          progressCb = cb
          resolveImport = resolve
        }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await flushAsync()
    act(() =>
      progressCb?.({
        operation: "import",
        stage: "restoring",
        current: 1,
        total: 4,
        message: "restoring project",
      }),
    )
    expect(screen.getByText("restoring project")).toBeInTheDocument()
    expect(screen.getByText("1 / 4")).toBeInTheDocument()

    // 兑现前把进度推到 stage=done → import finally 的保留分支
    act(() =>
      progressCb?.({
        operation: "import",
        stage: "done",
        current: 4,
        total: 4,
        message: "import done",
      }),
    )

    await act(async () => {
      resolveImport?.(importResult())
    })
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.importSuccess")).toBeInTheDocument()
    })
    // isBusy=false → 进度条隐藏（尽管 stage=done 保留了 progress 状态）
    expect(screen.queryByText("import done")).not.toBeInTheDocument()
  })

  it("manuscript export deep-link card navigates to ExportCenterView and removes legacy DOCX/EPUB cards", () => {
    render(<DataManagementSection />)
    expect(screen.queryByText("settings.sections.dataManagement.docxExportButton")).not.toBeInTheDocument()
    expect(screen.queryByText("settings.sections.dataManagement.epubExportButton")).not.toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.openExportCenterTitle")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.openExportCenterDesc")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("data-management-open-export-center"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("exportCenter")
  })

  it("maintenance deep-link card navigates to Settings -> maintenance and removes duplicate VectorStoreCard", () => {
    render(<DataManagementSection />)
    expect(screen.queryByText("settings.sections.dataManagement.vectorTitle")).not.toBeInTheDocument()
    expect(screen.queryByText("settings.sections.dataManagement.vectorCleanButton")).not.toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.openMaintenanceTitle")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.openMaintenanceDesc")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("data-management-open-maintenance"))
    expect(mocks.setActiveSettingsCategory).toHaveBeenCalledWith("maintenance")
  })

  it("canon backfill calls the current project path and shows the report", async () => {
    mocks.runCanonHistoryBackfill.mockResolvedValueOnce({
      projectPath: "E:/Novel",
      discoveredChapters: [1, 2, 3],
      selectedChapters: [1, 2, 3],
      factsTotal: 2,
      factsWritten: 2,
      factsQueued: 0,
      consistent: true,
      divergences: [],
      perChapter: [
        { chapter: 1, status: "backfilled", factCount: 2, written: 2, queued: 0 },
        { chapter: 2, status: "no-facts", factCount: 0, written: 0, queued: 0 },
        { chapter: 3, status: "snapshot-unreadable", factCount: 0, written: 0, queued: 0 },
      ],
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.canonBackfillButton"))
    await waitFor(() => {
      expect(mocks.runCanonHistoryBackfill).toHaveBeenCalledWith("E:/Novel")
    })
    expect(screen.getByText("settings.sections.dataManagement.canonBackfillSummary")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.canonBackfillConsistent")).toBeInTheDocument()
  })

  it("canon backfill shows the divergent report without claiming a gate pass", async () => {
    mocks.runCanonHistoryBackfill.mockResolvedValueOnce({
      projectPath: "E:/Novel",
      discoveredChapters: [1],
      selectedChapters: [1],
      factsTotal: 1,
      factsWritten: 0,
      factsQueued: 1,
      consistent: false,
      divergences: [{ digest: "d", reasons: ["queued"] }],
      perChapter: [{ chapter: 1, status: "backfilled", factCount: 1, written: 0, queued: 1 }],
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.canonBackfillButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.canonBackfillDivergent")).toBeInTheDocument()
    })
    expect(screen.queryByText("settings.sections.dataManagement.canonBackfillConsistent")).not.toBeInTheDocument()
  })

  it("canon backfill shows String(err) and leaves the report empty", async () => {
    mocks.runCanonHistoryBackfill.mockRejectedValueOnce(new Error("canon ipc down"))
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.canonBackfillButton"))
    await waitFor(() => {
      expect(screen.getByText("Error: canon ipc down")).toBeInTheDocument()
    })
    expect(screen.queryByText("settings.sections.dataManagement.canonBackfillSummary")).not.toBeInTheDocument()
  })

  it("canon backfill button shows the running label until the report returns", async () => {
    let resolveBackfill: ((report: object) => void) | undefined
    mocks.runCanonHistoryBackfill.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBackfill = resolve
        }),
    )
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.canonBackfillButton"))
    await flushAsync()
    expect(screen.getByText("settings.sections.dataManagement.canonBackfillRunning")).toBeInTheDocument()
    await act(async () => {
      resolveBackfill?.({
        projectPath: "E:/Novel",
        discoveredChapters: [],
        selectedChapters: [],
        factsTotal: 0,
        factsWritten: 0,
        factsQueued: 0,
        consistent: true,
        divergences: [],
        perChapter: [],
      })
    })
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.canonBackfillSummary")).toBeInTheDocument()
    })
  })

  it("canon backfill button is disabled and explains when no project is open", () => {
    mocks.project.path = ""
    render(<DataManagementSection />)
    expect(screen.getByText("settings.sections.dataManagement.canonBackfillButton")).toBeDisabled()
    expect(screen.getByText("settings.sections.dataManagement.canonBackfillNoProject")).toBeInTheDocument()
    mocks.project.path = "E:/Novel"
  })

  it("A7 导入方式：radiogroup 由可见标题命名，页面无孤立 label", () => {
    render(<DataManagementSection />)
    expect(screen.getByRole("radiogroup", { name: "settings.sections.dataManagement.importStrategy" })).toBeInTheDocument()
    const orphans = Array.from(document.querySelectorAll("label")).filter((l) => !(l as HTMLLabelElement).control)
    expect(orphans).toHaveLength(0)
  })

  it("import full 策略二次确认拒绝：不执行导入", async () => {
    confirmMock.mockReturnValueOnce(true).mockReturnValueOnce(false)
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await flushAsync()
    expect(mocks.importBackup).not.toHaveBeenCalled()
    expect(confirmMock).toHaveBeenCalledTimes(2)
  })
})
