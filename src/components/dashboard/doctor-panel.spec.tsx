/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { DoctorPanel } from "./doctor-panel"

const mocks = vi.hoisted(() => ({
  t: vi.fn((k: string) => k),
  projectPath: "/p/book" as string | null,
  setProject: vi.fn(),
  runDoctor: vi.fn(async () => ({
    verdict: "ok",
    findings: [
      { id: "status-json", severity: "ok", name: "status.json", message: "存在" },
      { id: "fts-index", severity: "warn", name: "fts", message: "索引未就绪" },
    ],
  })),
  collectDoctorExtras: vi.fn(async () => ({
    canonDualWriteEnabled: true,
    ftsIndexReady: true,
    budgetTasks: [{ taskId: "t1" }],
    budgetCompleted: [],
    volumeArc: null,
    fanficMergePending: null,
    translationDraftCount: 0,
    playGraphErrors: 0,
  })),
  safeRebuildFtsIndex: vi.fn(async () => ({ indexed: 1, errors: [] as string[] })),
  safeRunVectorReconcile: vi.fn(async () => ({ ok: true, detail: "deleted=0" }) as { ok: boolean; detail: string; skipped?: boolean }),
  safeTriggerVectorCompaction: vi.fn(async () => ({ ok: true, detail: "ok" })),
  resetProjectState: vi.fn(async () => {}),
}))

vi.mock("react-i18next", () => ({  initReactI18next: { type: "3rdParty", init: () => {} },  useTranslation: () => ({ t: mocks.t }) }))
vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: (selector: (s: { project: { path: string | null } | null; setProject: typeof mocks.setProject }) => unknown) =>
        selector({ project: { path: mocks.projectPath }, setProject: mocks.setProject }),
    
  }
})
vi.mock("@/lib/novel/governance/doctor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/governance/doctor")>()
  return { ...actual, runProjectDoctor: mocks.runDoctor }
})
vi.mock("@/lib/doctor-extras", () => ({
  collectDoctorExtras: mocks.collectDoctorExtras,
  safeRebuildFtsIndex: mocks.safeRebuildFtsIndex,
  safeRunVectorReconcile: mocks.safeRunVectorReconcile,
  safeTriggerVectorCompaction: mocks.safeTriggerVectorCompaction,
}))
vi.mock("@/lib/reset-project-state", () => ({
  resetProjectState: mocks.resetProjectState,
}))

describe("DoctorPanel", () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => cleanup())

  it("挂载自动跑诊断并渲染报告（formatDoctorReport 契约）", async () => {
    render(<DoctorPanel />)
    expect(await screen.findByTestId("doctor-panel")).toBeTruthy()
    expect(mocks.runDoctor).toHaveBeenCalled()
    expect(await screen.findByText(/status\.json/)).toBeTruthy()
  })

  it("无项目时优雅降级", async () => {
    mocks.projectPath = null
    render(<DoctorPanel />)
    expect(await screen.findByTestId("doctor-panel")).toBeTruthy()
  })

  it("诊断失败时显示错误横幅（含原文）", async () => {
    mocks.projectPath = "/p/book"
    mocks.runDoctor.mockRejectedValueOnce(new Error("读盘炸了"))
    render(<DoctorPanel />)
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain("novel.doctor.failed")
    expect(alert.textContent).toContain("读盘炸了")
  })

  it("点击刷新按钮重新跑诊断", async () => {
    mocks.projectPath = "/p/book"
    render(<DoctorPanel />)
    await screen.findByText(/status\.json/)
    const before = mocks.runDoctor.mock.calls.length
    fireEvent.click(screen.getByLabelText("novel.doctor.refresh"))
    await waitFor(() => expect(mocks.runDoctor.mock.calls.length).toBeGreaterThan(before))
  })

  it("verdict 映射：critical/degraded/healthy 全部走 i18n 键且空发现渲染 noProblems", async () => {
    mocks.projectPath = "/p/book"
    for (const [verdict, key] of [
      ["critical", "novel.doctor.verdictCritical"],
      ["degraded", "novel.doctor.verdictDegraded"],
      ["healthy", "novel.doctor.verdictHealthy"],
    ] as const) {
      mocks.runDoctor.mockResolvedValueOnce({ verdict, findings: [] })
      const { unmount } = render(<DoctorPanel />)
      expect(await screen.findByText(key)).toBeTruthy()
      expect(screen.getByText("novel.doctor.noProblems")).toBeTruthy()
      expect(screen.queryByText("novel.doctor.okCount")).toBeNull()
      unmount()
    }
  })

  it("error 级发现逐条渲染，ok 级发现收进计数行", async () => {
    mocks.projectPath = "/p/book"
    mocks.runDoctor.mockResolvedValueOnce({
      verdict: "critical",
      findings: [
        { id: "fts-index", severity: "error", name: "fts", message: "索引缺失" },
        { id: "status-json", severity: "ok", name: "status.json", message: "存在" },
        { id: "chapter-backups", severity: "ok", name: "备份", message: "有" },
      ],
    })
    render(<DoctorPanel />)
    expect(await screen.findByText("fts")).toBeTruthy()
    expect(screen.getByText(/索引缺失/)).toBeTruthy()
    expect(screen.getByText("novel.doctor.okCount")).toBeTruthy()
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.okCount", { count: 2 })
    // sr-only 保留英文 verdict 供测试定位
    expect(document.body.innerHTML).toContain("(critical)")
  })

  it("一键重建 FTS 索引：调重建、写 healNote、重跑诊断", async () => {
    mocks.projectPath = "/p/book"
    render(<DoctorPanel />)
    await screen.findByText(/status\.json/)
    const runsBefore = mocks.runDoctor.mock.calls.length
    fireEvent.click(screen.getByText("novel.doctor.rebuildFts"))
    expect(await screen.findByText("novel.doctor.ftsHealNote")).toBeTruthy()
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.ftsHealNote", { indexed: 1, errors: 0 })
    expect(mocks.safeRebuildFtsIndex).toHaveBeenCalledWith("/p/book")
    await waitFor(() => expect(mocks.runDoctor.mock.calls.length).toBeGreaterThan(runsBefore))
  })

  it("向量压缩与向量对账：各自调对应修复并写 healNote", async () => {
    mocks.projectPath = "/p/book"
    render(<DoctorPanel />)
    await screen.findByText(/status\.json/)
    fireEvent.click(screen.getByText("novel.doctor.vectorCompact"))
    expect(await screen.findByText("novel.doctor.compactHealNote")).toBeTruthy()
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.compactHealNote", { ok: "true", detail: "ok" })
    expect(mocks.safeTriggerVectorCompaction).toHaveBeenCalledWith("/p/book")
    fireEvent.click(screen.getByText("novel.doctor.vectorReconcile"))
    expect(await screen.findByText("novel.doctor.reconcileHealNote")).toBeTruthy()
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.reconcileHealNote", { ok: "true", detail: "deleted=0" })
    expect(mocks.safeRunVectorReconcile).toHaveBeenCalledWith("/p/book")
  })

  it("heal 失败时 healNote 显示错误原文", async () => {
    mocks.projectPath = "/p/book"
    mocks.safeRebuildFtsIndex.mockRejectedValueOnce(new Error("fts 炸了"))
    render(<DoctorPanel />)
    await screen.findByText(/status\.json/)
    fireEvent.click(screen.getByText("novel.doctor.rebuildFts"))
    expect(await screen.findByText("fts 炸了")).toBeTruthy()
  })

  it("heal 进行中按钮禁用并显示进度，完成后写 healNote", async () => {
    mocks.projectPath = "/p/book"
    let release!: (v: { indexed: number; errors: string[] }) => void
    mocks.safeRebuildFtsIndex.mockImplementationOnce(
      () => new Promise<{ indexed: number; errors: string[] }>((r) => { release = r }),
    )
    render(<DoctorPanel />)
    await screen.findByText(/status\.json/)
    fireEvent.click(screen.getByText("novel.doctor.rebuildFts"))
    // healing 非空：当前按钮显示进度，其余修复按钮禁用（与 heal 首行守卫同一状态机）
    expect(await screen.findByText("novel.doctor.rebuildingFts")).toBeTruthy()
    expect((screen.getByText("novel.doctor.vectorCompact") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByText("novel.doctor.vectorReconcile") as HTMLButtonElement).disabled).toBe(true)
    release({ indexed: 2, errors: [] })
    expect(await screen.findByText("novel.doctor.ftsHealNote")).toBeTruthy()
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.ftsHealNote", { indexed: 2, errors: 0 })
    expect(mocks.safeRebuildFtsIndex).toHaveBeenCalledTimes(1)
  })

  it("支持结构化 i18n 诊断项、行内一键修复与跳过对账本地化", async () => {
    mocks.projectPath = "/p/book"
    mocks.runDoctor.mockResolvedValueOnce({
      verdict: "degraded",
      findings: [
        {
          id: "fts-index",
          severity: "warn",
          name: "FTS 索引",
          message: "fallback",
          nameKey: "novel.doctor.checks.ftsIndex.name",
          messageKey: "novel.doctor.checks.ftsIndex.missing",
          actionKind: "rebuild-fts",
        },
        {
          id: "status-json",
          severity: "ok",
          name: "status.json",
          message: "ok",
          nameKey: "novel.doctor.checks.statusJson.name",
          messageKey: "novel.doctor.checks.statusJson.ok",
        },
      ],
    } as never)
    mocks.collectDoctorExtras.mockResolvedValueOnce({
      canonDualWriteEnabled: true,
      ftsIndexReady: false,
      budgetTasks: [],
      budgetCompleted: [],
      volumeArc: null,
      fanficMergePending: null,
      translationDraftCount: 0,
      playGraphErrors: 0,
    } as never)
    mocks.safeRunVectorReconcile.mockResolvedValueOnce({
      ok: true,
      skipped: true,
      detail: "skipped_no_manifest",
    })
    render(<DoctorPanel />)
    expect(await screen.findByText("novel.doctor.checks.ftsIndex.name")).toBeTruthy()
    fireEvent.click(screen.getByTestId("doctor-quick-heal-fts"))
    expect(await screen.findByRole("status")).toBeTruthy()
    expect(mocks.safeRebuildFtsIndex).toHaveBeenCalledWith("/p/book")

    fireEvent.click(screen.getByText("novel.doctor.vectorReconcile"))
    await waitFor(() =>
      expect(mocks.t).toHaveBeenCalledWith("novel.doctor.reconcileSkipped"),
    )
  })

  it("#196.13 UI-observable: 渲染 openkb-lint 断链 file:line 明细列表并支持展开/收起", async () => {
    mocks.projectPath = "/p/book"
    const details = [
      "wiki/entities/hero.md:12 — 断链目标 [[ghost-1]] 未匹配到任何设定条目",
      "wiki/entities/hero.md:18 — 断链目标 [[ghost-2]] 未匹配到任何设定条目",
      "wiki/entities/city.md:5 — 断链目标 [[ghost-3]] 未匹配到任何设定条目",
      "wiki/entities/sect.md:9 — 断链目标 [[ghost-4]] 未匹配到任何设定条目",
      "wiki/entities/item.md:3 — 断链目标 [[ghost-5]] 未匹配到任何设定条目",
      "wiki/entities/extra.md:27 — 断链目标 [[ghost-6]] 未匹配到任何设定条目",
    ]
    mocks.runDoctor.mockResolvedValueOnce({
      verdict: "critical",
      findings: [
        {
          id: "openkb-lint",
          severity: "error",
          name: "知识库 Lint",
          message: "OpenKB 知识库发现 6 处结构问题（错误 6，警告 0）",
          nameKey: "novel.doctor.checks.openkbLint.name",
          messageKey: "novel.doctor.checks.openkbLint.issues",
          messageParams: { total: 6, errors: 6, warns: 0 },
          details,
        },
      ],
    } as never)

    render(<DoctorPanel />)
    const list = await screen.findByTestId("doctor-finding-details-openkb-lint")
    expect(list.textContent).toContain("wiki/entities/hero.md:12")
    expect(list.textContent).toContain("ghost-5")
    expect(list.textContent).not.toContain("wiki/entities/extra.md:27")

    const toggleBtn = screen.getByTestId("doctor-finding-details-toggle-openkb-lint")
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId("doctor-finding-details-openkb-lint").textContent).toContain(
      "wiki/entities/extra.md:27",
    )

    fireEvent.click(toggleBtn)
    expect(screen.getByTestId("doctor-finding-details-openkb-lint").textContent).not.toContain(
      "wiki/entities/extra.md:27",
    )
  })
})
