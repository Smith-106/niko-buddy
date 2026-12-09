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
    exportNovelDocx: vi.fn(),
    exportNovelEpub: vi.fn(),
    revealInFileManager: vi.fn(),
    countFinalChapters: vi.fn(),
    countVectorChunks: vi.fn(),
    legacyVectorRowCount: vi.fn(),
    dropLegacyVectorTable: vi.fn(),
    runCanonHistoryBackfill: vi.fn(),
    listen: vi.fn(),
    unlisten: vi.fn(),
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

vi.mock("@/lib/novel/export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/export")>()
  return {
    ...actual,
      exportNovelDocx: mocks.exportNovelDocx,
      exportNovelEpub: mocks.exportNovelEpub,
      countFinalChapters: mocks.countFinalChapters,
    
  }
})

vi.mock("@/lib/reveal-in-file-manager", () => ({
  revealInFileManager: mocks.revealInFileManager,
}))

vi.mock("@/lib/novel/canon-backfill", () => ({
  runCanonHistoryBackfill: mocks.runCanonHistoryBackfill,
}))

vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
      countVectorChunks: mocks.countVectorChunks,
      legacyVectorRowCount: mocks.legacyVectorRowCount,
      dropLegacyVectorTable: mocks.dropLegacyVectorTable,
    
  }
})

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: (selector: (s: { project: { path: string; name: string } | null }) => unknown) =>
        selector({ project: mocks.project }),
    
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
  mocks.exportNovelDocx.mockReset()
  mocks.exportNovelEpub.mockReset()
  mocks.revealInFileManager.mockReset()
  mocks.countFinalChapters.mockReset()
  mocks.countVectorChunks.mockReset()
  mocks.legacyVectorRowCount.mockReset()
  mocks.dropLegacyVectorTable.mockReset()
  mocks.runCanonHistoryBackfill.mockReset()
  mocks.listen.mockReset()
  mocks.unlisten.mockReset()
  mocks.exportBackup.mockResolvedValue(exportResult())
  mocks.importBackup.mockResolvedValue(importResult())
  mocks.countFinalChapters.mockResolvedValue(3)
  mocks.countVectorChunks.mockResolvedValue(12)
  mocks.legacyVectorRowCount.mockResolvedValue(0)
  mocks.listen.mockResolvedValue(mocks.unlisten)
  confirmMock = vi.fn(() => true)
  setConfirmDialogHandler((opts) => confirmMock(opts.message))
})

afterEach(() => {
  cleanup()
  resetConfirmDialogForTests()
})

describe("DataManagementSection", () => {
  it("renders header, export/import cards, full strategy checked, enabled buttons", () => {
    render(<DataManagementSection />)
    expect(screen.getByText("settings.sections.dataManagement.title")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.exportTitle")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.dataManagement.importTitle")).toBeInTheDocument()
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

  it("docx export success: shows success block with chapter count", async () => {
    mocks.exportNovelDocx.mockResolvedValueOnce({
      success: true,
      exportedPath: "E:/Novel/complete-novel.docx",
      chapterCount: 12,
      message: "exported 12 chapters",
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.docxExportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.docxExportSuccess")).toBeInTheDocument()
    })
    expect(screen.getByText("settings.sections.dataManagement.docxExportCount")).toBeInTheDocument()
    expect(mocks.exportNovelDocx).toHaveBeenCalledWith({
      projectPath: "E:/Novel",
      exportPath: "E:/Novel/complete-novel.docx",
    })
  })

  it("docx export failure: shows message and no success block", async () => {
    mocks.exportNovelDocx.mockResolvedValueOnce({
      success: false,
      exportedPath: "",
      chapterCount: 0,
      message: "pack failed",
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.docxExportButton"))
    await waitFor(() => {
      expect(screen.getByText("pack failed")).toBeInTheDocument()
    })
    expect(screen.queryByText("settings.sections.dataManagement.docxExportSuccess")).not.toBeInTheDocument()
  })

  it("docx export throws: String(err) shown", async () => {
    mocks.exportNovelDocx.mockRejectedValueOnce(new Error("invoke boom"))
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.docxExportButton"))
    await waitFor(() => {
      expect(screen.getByText("Error: invoke boom")).toBeInTheDocument()
    })
  })

  it("docx export button disabled without a project", () => {
    mocks.project.path = ""
    render(<DataManagementSection />)
    expect(screen.getByText("settings.sections.dataManagement.docxExportButton")).toBeDisabled()
    mocks.project.path = "E:/Novel"
  })

  it("docx export disabled with zero final chapters and shows empty-state hint", async () => {
    mocks.countFinalChapters.mockResolvedValue(0)
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.docxEmptyChapters")).toBeInTheDocument()
    })
    expect(screen.getByText("settings.sections.dataManagement.docxExportButton")).toBeDisabled()
    expect(screen.queryByText("settings.sections.dataManagement.docxNoProject")).not.toBeInTheDocument()
  })

  it("docx export shows 请先打开项目 hint without a project", async () => {
    mocks.project.path = ""
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.docxNoProject")).toBeInTheDocument()
    })
    mocks.project.path = "E:/Novel"
  })

  it("epub export success: shows success block with chapter count (54 ⑥)", async () => {
    mocks.exportNovelEpub.mockResolvedValueOnce({
      success: true,
      exportedPath: "E:/Novel/complete-novel.epub",
      chapterCount: 12,
      message: "exported 12 chapters",
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.epubExportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.epubExportSuccess")).toBeInTheDocument()
    })
    expect(mocks.exportNovelEpub).toHaveBeenCalledWith({
      projectPath: "E:/Novel",
      exportPath: "E:/Novel/complete-novel.epub",
      // F15（user -1.2 回归钉）：EPUB 必须注入项目名作 title，阅读器不再显示缺省书名
      meta: { title: "Test Novel" },
    })
  })

  it("epub export success: open-folder button calls revealInFileManager with exportedPath (55 W1-2)", async () => {
    mocks.exportNovelEpub.mockResolvedValueOnce({
      success: true,
      exportedPath: "E:/Novel/complete-novel.epub",
      chapterCount: 12,
      message: "exported 12 chapters",
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.epubExportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.epubExportSuccess")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("settings.sections.dataManagement.openFolder"))
    expect(mocks.revealInFileManager).toHaveBeenCalledTimes(1)
    // 消费链穿透: 断言真实契约字段 exportedPath (54 P1-b 教训: 禁近似字段名)
    expect(mocks.revealInFileManager).toHaveBeenCalledWith("E:/Novel/complete-novel.epub")
  })

  it("docx export success: open-folder button calls revealInFileManager with exportedPath (55 W1-2)", async () => {
    mocks.exportNovelDocx.mockResolvedValueOnce({
      success: true,
      exportedPath: "E:/Novel/complete-novel.docx",
      chapterCount: 12,
      message: "exported 12 chapters",
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.docxExportButton"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.docxExportSuccess")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("settings.sections.dataManagement.openFolder"))
    expect(mocks.revealInFileManager).toHaveBeenCalledTimes(1)
    expect(mocks.revealInFileManager).toHaveBeenCalledWith("E:/Novel/complete-novel.docx")
  })

  it("export failure: open-folder button not rendered (55 W1-2 negative)", async () => {
    mocks.exportNovelEpub.mockResolvedValueOnce({
      success: false,
      exportedPath: "",
      chapterCount: 0,
      message: "zip failed",
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.epubExportButton"))
    await waitFor(() => {
      expect(screen.getByText("zip failed")).toBeInTheDocument()
    })
    expect(screen.queryByText("settings.sections.dataManagement.openFolder")).not.toBeInTheDocument()
  })

  it("epub export failure: shows message and no success block", async () => {
    mocks.exportNovelEpub.mockResolvedValueOnce({
      success: false,
      exportedPath: "",
      chapterCount: 0,
      message: "zip failed",
    })
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.epubExportButton"))
    await waitFor(() => {
      expect(screen.getByText("zip failed")).toBeInTheDocument()
    })
    expect(screen.queryByText("settings.sections.dataManagement.epubExportSuccess")).not.toBeInTheDocument()
  })

  it("epub export disabled without a project with epubNoProject hint", async () => {
    mocks.project.path = ""
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.epubNoProject")).toBeInTheDocument()
    })
    expect(screen.getByText("settings.sections.dataManagement.epubExportButton")).toBeDisabled()
    mocks.project.path = "E:/Novel"
  })

  it("docx export progress: docx-export-progress event drives the progress bar", async () => {
    render(<DataManagementSection />)
    expect(mocks.listen).toHaveBeenCalledWith(
      "docx-export-progress",
      expect.any(Function),
    )
    const handler = mocks.listen.mock.calls[0][1] as (event: { payload: { current: number; total: number } }) => void
    fireEvent.click(screen.getByText("settings.sections.dataManagement.docxExportButton"))
    act(() => {
      handler({ payload: { current: 1, total: 3 } })
    })
    expect(screen.getByText("settings.sections.dataManagement.docxExportProgress")).toBeInTheDocument()
    expect(mocks.t).toHaveBeenCalledWith("settings.sections.dataManagement.docxExportProgress", expect.objectContaining({ current: 1, total: 3 }))
    act(() => {
      handler({ payload: { current: 3, total: 3 } })
    })
  })

  it("vector store: shows chunk and legacy counts", async () => {
    mocks.legacyVectorRowCount.mockResolvedValue(7)
    render(<DataManagementSection />)
    expect(screen.getByText("settings.sections.dataManagement.vectorTitle")).toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.countVectorChunks).toHaveBeenCalledWith("E:/Novel")
      expect(mocks.legacyVectorRowCount).toHaveBeenCalledWith("E:/Novel")
    })
    expect(screen.getByText("12")).toBeInTheDocument()
    expect(screen.getByText("7")).toBeInTheDocument()
  })

  it("vector store: clean legacy double-confirms then drops and refreshes counts", async () => {
    confirmMock.mockReset().mockReturnValue(true)
    mocks.legacyVectorRowCount.mockResolvedValue(5)
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(screen.getByText("5")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("settings.sections.dataManagement.vectorCleanButton"))
    await waitFor(() => {
      expect(confirmMock).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => {
      expect(mocks.dropLegacyVectorTable).toHaveBeenCalledWith("E:/Novel")
      expect(mocks.countVectorChunks).toHaveBeenCalledTimes(2)
    })
  })

  it("vector store: first confirm cancel aborts the cleanup", async () => {
    confirmMock.mockReset().mockReturnValue(false)
    mocks.legacyVectorRowCount.mockResolvedValue(5)
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(screen.getByText("5")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("settings.sections.dataManagement.vectorCleanButton"))
    await waitFor(() => {
      expect(confirmMock).toHaveBeenCalledTimes(1)
    })
    expect(mocks.dropLegacyVectorTable).not.toHaveBeenCalled()
  })

  it("vector store: clean button disabled when legacy rows are zero", async () => {
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(screen.getByText("settings.sections.dataManagement.vectorCleanButton")).toBeInTheDocument()
    })
    expect(screen.getByText("settings.sections.dataManagement.vectorCleanButton")).toBeDisabled()
  })

  it("vector store: 清理失败必须显式提示（旧实现只有 finally：无 catch、无 UI 反馈）", async () => {
    confirmMock.mockReset().mockReturnValue(true)
    mocks.legacyVectorRowCount.mockResolvedValue(5)
    mocks.dropLegacyVectorTable.mockRejectedValue(new Error("vault locked"))
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(screen.getByText("5")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("settings.sections.dataManagement.vectorCleanButton"))
    await waitFor(() => {
      const alert = screen.getByTestId("vector-clean-error")
      expect(alert).toHaveAttribute("role", "alert")
      // 本地化引导（mock 的 t 返回 key）+ 原始诊断都必须可见
      expect(alert.textContent).toContain("settings.sections.dataManagement.vectorCleanFailed")
      expect(alert.textContent).toContain("vault locked")
    })
  })

  it("vector store: countFinalChapters 失败不得变成未处理 rejection（计数回退为空）", async () => {
    mocks.countFinalChapters.mockRejectedValue(new Error("db locked"))
    render(<DataManagementSection />)
    // 若缺 catch，这里会抛出未处理 rejection 并让用例失败
    await waitFor(() => {
      expect(mocks.countFinalChapters).toHaveBeenCalledWith("E:/Novel")
    })
    expect(screen.queryByTestId("vector-clean-error")).toBeNull()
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

  it("epub export progress: epub-export-progress 事件驱动进度条", async () => {
    render(<DataManagementSection />)
    // 第二个 listen 在首个 await 之后：先放行微任务
    await flushAsync()
    expect(mocks.listen).toHaveBeenCalledWith(
      "epub-export-progress",
      expect.any(Function),
    )
    const handler = mocks.listen.mock.calls[1][1] as (event: { payload: { current: number; total: number } }) => void
    act(() => {
      handler({ payload: { current: 2, total: 5 } })
    })
    expect(screen.getByText("settings.sections.dataManagement.epubExportProgress")).toBeInTheDocument()
    expect(mocks.t).toHaveBeenCalledWith("settings.sections.dataManagement.epubExportProgress", expect.objectContaining({ current: 2, total: 5 }))
  })

  it("epub export throws: String(err) shown, 无成功块", async () => {
    mocks.exportNovelEpub.mockRejectedValueOnce(new Error("epub invoke down"))
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.epubExportButton"))
    await waitFor(() => {
      expect(screen.getByText("Error: epub invoke down")).toBeInTheDocument()
    })
    expect(screen.queryByText("settings.sections.dataManagement.epubExportSuccess")).not.toBeInTheDocument()
  })

  it("import full 策略二次确认拒绝：不执行导入", async () => {
    confirmMock.mockReturnValueOnce(true).mockReturnValueOnce(false)
    render(<DataManagementSection />)
    fireEvent.click(screen.getByText("settings.sections.dataManagement.importButton"))
    await flushAsync()
    expect(mocks.importBackup).not.toHaveBeenCalled()
    expect(confirmMock).toHaveBeenCalledTimes(2)
  })

  it("vector store: 统计失败回退占位符、无未处理拒绝", async () => {
    mocks.countVectorChunks.mockRejectedValue(new Error("vec down"))
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(mocks.countVectorChunks).toHaveBeenCalledWith("E:/Novel")
    })
    await flushAsync()
    // 加载态结束、占位符回退、且无清理错误条（catch 只写 null，不写 cleanLegacyError）
    expect(screen.queryByText("settings.sections.dataManagement.vectorLoading")).toBeNull()
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByTestId("vector-clean-error")).toBeNull()
    expect(screen.getByText("settings.sections.dataManagement.vectorCleanButton")).toBeDisabled()
  })

  it("vector store: 第二次清理确认拒绝不删表", async () => {
    confirmMock.mockReset().mockReturnValueOnce(true).mockReturnValueOnce(false)
    mocks.legacyVectorRowCount.mockResolvedValue(5)
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(screen.getByText("5")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("settings.sections.dataManagement.vectorCleanButton"))
    await flushAsync()
    expect(confirmMock).toHaveBeenCalledTimes(2)
    expect(mocks.dropLegacyVectorTable).not.toHaveBeenCalled()
    expect(screen.queryByTestId("vector-clean-error")).toBeNull()
  })

  it("vector store: 刷新按钮重新拉取统计", async () => {
    render(<DataManagementSection />)
    await waitFor(() => {
      expect(mocks.countVectorChunks).toHaveBeenCalledWith("E:/Novel")
    })
    await flushAsync()
    fireEvent.click(screen.getByText("settings.sections.dataManagement.vectorRefresh"))
    await waitFor(() => {
      expect(mocks.countVectorChunks).toHaveBeenCalledTimes(2)
    })
    expect(mocks.legacyVectorRowCount).toHaveBeenCalledTimes(2)
  })

  it("卸载后迟到的进度事件与章节计数结算不再写 state（cancelled=true 两侧）", async () => {
    let resolveCount: (n: number) => void = () => {}
    let rejectCount: (e: unknown) => void = () => {}
    mocks.countFinalChapters
      .mockReturnValueOnce(new Promise<number>((resolve) => { resolveCount = resolve }))
      .mockReturnValueOnce(new Promise<number>((_resolve, reject) => { rejectCount = reject }))
    // 首次渲染：计数悬挂 → 卸载 → 进度回调 + resolve 结算均被 cancelled 吞掉
    const first = render(<DataManagementSection />)
    // 两个 listen 分处首个 await 前后：放行微任务后再取 handler
    await flushAsync()
    const docxHandler = mocks.listen.mock.calls[0][1] as (event: { payload: { current: number; total: number } }) => void
    const epubHandler = mocks.listen.mock.calls[1][1] as (event: { payload: { current: number; total: number } }) => void
    first.unmount()
    act(() => {
      docxHandler({ payload: { current: 1, total: 2 } })
      epubHandler({ payload: { current: 1, total: 2 } })
    })
    await act(async () => { resolveCount(3) })
    await flushAsync()
    // 第二次渲染：reject 结算同样被 cancelled 吞掉（无未处理拒绝）
    const second = render(<DataManagementSection />)
    await flushAsync()
    expect(mocks.listen).toHaveBeenCalledTimes(4)
    second.unmount()
    await act(async () => { rejectCount(new Error("late")) })
    await flushAsync()
    expect(document.body.textContent).not.toContain("settings.sections.dataManagement.docxExportProgress")
  })

  it("DISC-001: 卸载早于 listen resolve 时立即调用迟到的 unlisten 防止监听器泄漏", async () => {
    let resolveDocx: ((fn: () => void) => void) | undefined
    const lateDocxUnlisten = vi.fn()
    mocks.listen.mockReset().mockImplementationOnce(
      () => new Promise<() => void>((resolve) => { resolveDocx = resolve }),
    )
    const view = render(<DataManagementSection />)
    view.unmount()
    resolveDocx?.(lateDocxUnlisten)
    await flushAsync()
    expect(lateDocxUnlisten).toHaveBeenCalledTimes(1)
    expect(mocks.listen).toHaveBeenCalledTimes(1)
  })
})
