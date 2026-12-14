/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import {
  dropLegacyVectorTable,
  legacyVectorRowCount,
  listExpectedVectorPageIds,
  vectorReconcilePages,
} from "@/lib/embedding"
import { VectorHealthCard } from "./vector-health-card"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"

// 与项目惯例一致：返回 defaultValue 并做 {{var}} 插值，断言中文可见文案
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const dv = typeof opts?.defaultValue === "string" ? opts.defaultValue : key
      return dv.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(opts?.[name] ?? ""))
    },
  }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (sel: (s: { project: { path: string } | null }) => unknown) =>
    sel({ project: { path: "/p/book" } }),
}))
vi.mock("@/lib/embedding", () => ({
  countVectorChunks: vi.fn(async () => 7),
  legacyVectorRowCount: vi.fn(async () => 0),
  triggerIdleCompaction: vi.fn(async () => ({ chunks_compacted: 1, old_fragments_cleared: 0 })),
  dropLegacyVectorTable: vi.fn(async () => {}),
  listExpectedVectorPageIds: vi.fn(async () => []),
  vectorReconcilePages: vi.fn(async () => ({
    deleted_pages: [],
    missing_pages: [],
    unchanged_pages: [],
    failed_pages: [],
    drifted: 0,
    pending_consumed: 0,
    skipped: true,
  })),
}))
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ skipped: true })) }))

function stubConfirm() {
  const fn = vi.fn<(opts: { message: string }) => boolean>()
  setConfirmDialogHandler(fn)
  return fn
}

describe("VectorHealthCard", () => {
  beforeEach(() => {
    vi.mocked(dropLegacyVectorTable).mockClear()
    vi.mocked(legacyVectorRowCount).mockReset().mockResolvedValue(0)
  })
  afterEach(() => {
    cleanup()
    resetConfirmDialogForTests()
  })

  it("渲染健康数与三个运维按钮", async () => {
    render(<VectorHealthCard />)
    expect(await screen.findByTestId("vector-health-card")).toBeTruthy()
    expect(await screen.findByText(/Chunk总数 7/)).toBeTruthy()
    expect(screen.getByRole("button", { name: /立即压缩/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /对账校验/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /清理旧版残留/ })).toBeTruthy()
  })

  it("空清单对账诚实展示已跳过，不假报 reconcile ok", async () => {
    render(<VectorHealthCard />)
    fireEvent.click(screen.getAllByRole("button", { name: /对账校验/ })[0])
    expect(await screen.findByText(/已跳过/)).toBeTruthy()
    expect(vectorReconcilePages).toHaveBeenCalledWith("/p/book", [], { pruneStale: true })
  })

  it("非空清单对账传递期望页 ID 并展示清理与缺失计数", async () => {
    vi.mocked(listExpectedVectorPageIds).mockResolvedValueOnce(["ch-001", "role-a"])
    vi.mocked(vectorReconcilePages).mockResolvedValueOnce({
      deleted_pages: ["stale-1"],
      missing_pages: ["role-a"],
      unchanged_pages: ["ch-001"],
      failed_pages: [],
      drifted: 2,
      pending_consumed: 0,
      skipped: false,
    })
    render(<VectorHealthCard />)
    fireEvent.click(screen.getAllByRole("button", { name: /对账校验/ })[0])
    expect(await screen.findByText("对账完成（清理 1 页，缺失 1 页）")).toBeTruthy()
    expect(vectorReconcilePages).toHaveBeenCalledWith("/p/book", ["ch-001", "role-a"], { pruneStale: true })
  })

  it("清理旧版残留：legacy 为 0 或加载失败（null）时按钮禁用且不触发清理", async () => {
    const confirmSpy = stubConfirm().mockReturnValue(true)
    vi.mocked(legacyVectorRowCount).mockResolvedValueOnce(0)
    render(<VectorHealthCard />)
    await screen.findByText(/旧表残留 0/)
    const btnZero = screen.getByTestId("vector-health-drop-legacy") as HTMLButtonElement
    expect(btnZero.disabled).toBe(true)
    fireEvent.click(btnZero)
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(dropLegacyVectorTable).not.toHaveBeenCalled()
    cleanup()

    vi.mocked(legacyVectorRowCount).mockRejectedValueOnce(new Error("read-fail"))
    render(<VectorHealthCard />)
    await screen.findByText(/旧表残留 —/)
    const btnNull = screen.getByTestId("vector-health-drop-legacy") as HTMLButtonElement
    expect(btnNull.disabled).toBe(true)
    fireEvent.click(btnNull)
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(dropLegacyVectorTable).not.toHaveBeenCalled()
  })

  it("清理旧版残留：第一次确认取消 → 不删除", async () => {
    vi.mocked(legacyVectorRowCount).mockResolvedValue(3)
    const confirmSpy = stubConfirm().mockReturnValueOnce(false)
    render(<VectorHealthCard />)
    await screen.findByText(/旧表残留 3/)
    fireEvent.click(screen.getByTestId("vector-health-drop-legacy"))
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1))
    expect(confirmSpy.mock.calls[0][0].message).toMatch(/不可恢复/)
    expect(dropLegacyVectorTable).not.toHaveBeenCalled()
  })

  it("清理旧版残留：第二次确认取消 → 不删除", async () => {
    vi.mocked(legacyVectorRowCount).mockResolvedValue(3)
    const confirmSpy = stubConfirm().mockReturnValueOnce(true).mockReturnValueOnce(false)
    render(<VectorHealthCard />)
    await screen.findByText(/旧表残留 3/)
    fireEvent.click(screen.getByTestId("vector-health-drop-legacy"))
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(2))
    expect(dropLegacyVectorTable).not.toHaveBeenCalled()
  })

  it("清理旧版残留：两次确认通过 → 删除并提示完成；按钮为危险样式", async () => {
    vi.mocked(legacyVectorRowCount).mockResolvedValue(3)
    stubConfirm().mockReturnValue(true)
    render(<VectorHealthCard />)
    await screen.findByText(/旧表残留 3/)
    const btn = screen.getByTestId("vector-health-drop-legacy")
    expect(btn.className).toContain("bg-destructive")
    fireEvent.click(btn)
    await waitFor(() => expect(dropLegacyVectorTable).toHaveBeenCalledWith("/p/book"))
    expect(await screen.findByText("旧版残留已清理")).toBeTruthy()
  })
})
