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

  it("渲染国际化引导诊断摘要并支持一键重启向导（含 resetCount 与完成通知）", async () => {
    mocks.projectPath = "/p/book"
    const persistedFunnel = {
      startedAt: "2026-12-18T00:00:00.000Z",
      visitedSteps: [0, 1, 2],
      selectedTone: "fantasy",
      selectedDepthProfile: "balanced_pro",
      completedAt: "2026-12-18T00:05:00.000Z",
      collapsedCount: 0,
      completedCount: 1,
      resetCount: 0,
    }
    localStorage.setItem("niko-buddy-welcome-wizard-funnel", JSON.stringify(persistedFunnel))
    mocks.collectDoctorExtras.mockResolvedValueOnce({
      canonDualWriteEnabled: true,
      ftsIndexReady: true,
      budgetTasks: [],
      budgetCompleted: [],
      volumeArc: null,
      fanficMergePending: null,
      translationDraftCount: 0,
      playGraphErrors: 0,
      onboardingFunnel: persistedFunnel,
    } as never)
    render(<DoctorPanel />)
    const summary = await screen.findByTestId("doctor-onboarding-summary")
    expect(summary.textContent).toContain("novel.doctor.onboardingSummary")
    expect(mocks.t).toHaveBeenCalledWith("welcome.wizard.toneFantasy")
    expect(mocks.t).toHaveBeenCalledWith("novel.settings.writerDepthProfiles.balanced_pro.label")
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.onboardingCompleted")
    fireEvent.click(screen.getByTestId("doctor-onboarding-reset"))
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.onboardingInProgress")
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.onboardingResetDone")
    expect(mocks.t).toHaveBeenCalledWith(
      "novel.doctor.onboardingSummary",
      expect.objectContaining({ completedCount: 1, skippedCount: 0, rate: "100%", resetCount: 1 }),
    )
  })

  it("老用户未初始化漏斗时依然渲染重置引导入口并支持跳过状态摘要", async () => {
    mocks.projectPath = "/p/book"
    mocks.collectDoctorExtras.mockResolvedValueOnce({
      canonDualWriteEnabled: true,
      ftsIndexReady: true,
      budgetTasks: [],
      budgetCompleted: [],
      volumeArc: null,
      fanficMergePending: null,
      translationDraftCount: 0,
      playGraphErrors: 0,
      onboardingFunnel: null,
    } as never)
    const { unmount } = render(<DoctorPanel />)
    expect(await screen.findByText("novel.doctor.onboardingNotStarted")).toBeTruthy()
    expect(screen.getByTestId("doctor-onboarding-reset")).toBeTruthy()
    unmount()

    const skippedFunnel = {
      startedAt: "2026-12-18T00:00:00.000Z",
      visitedSteps: [0],
      selectedTone: "fantasy",
      selectedDepthProfile: "balanced_pro",
      skippedAt: "2026-12-18T00:01:00.000Z",
      collapsedCount: 0,
      skippedCount: 1,
    }
    mocks.collectDoctorExtras.mockResolvedValueOnce({
      canonDualWriteEnabled: true,
      ftsIndexReady: true,
      budgetTasks: [],
      budgetCompleted: [],
      volumeArc: null,
      fanficMergePending: null,
      translationDraftCount: 0,
      playGraphErrors: 0,
      onboardingFunnel: skippedFunnel,
    } as never)
    render(<DoctorPanel />)
    await screen.findByTestId("doctor-onboarding-summary")
    expect(mocks.t).toHaveBeenCalledWith("novel.doctor.onboardingSkipped")
  })

  it("支持结构化 i18n 诊断项、行内一键修复、跳过对账本地化、里程碑与返回欢迎屏", async () => {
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
      onboardingFunnel: {
        startedAt: "2026-12-18T00:00:00.000Z",
        visitedSteps: [0, 1, 2],
        selectedTone: "fantasy",
        selectedDepthProfile: "balanced_pro",
        completedAt: "2026-12-18T00:05:00.000Z",
        collapsedCount: 0,
        completedCount: 1,
        firstProjectCreatedAt: "2026-12-18T00:06:00.000Z",
      },
    } as never)
    mocks.safeRunVectorReconcile.mockResolvedValueOnce({
      ok: true,
      skipped: true,
      detail: "skipped_no_manifest",
    })
    render(<DoctorPanel />)
    expect(await screen.findByText("novel.doctor.checks.ftsIndex.name")).toBeTruthy()
    expect(screen.getByTestId("doctor-onboarding-milestones")).toBeTruthy()
    fireEvent.click(screen.getByTestId("doctor-quick-heal-fts"))
    expect(await screen.findByRole("status")).toBeTruthy()
    expect(mocks.safeRebuildFtsIndex).toHaveBeenCalledWith("/p/book")

    fireEvent.click(screen.getByText("novel.doctor.vectorReconcile"))
    await waitFor(() =>
      expect(mocks.t).toHaveBeenCalledWith("novel.doctor.reconcileSkipped"),
    )

    fireEvent.click(screen.getByTestId("doctor-onboarding-open-welcome"))
    await waitFor(() => {
      expect(mocks.resetProjectState).toHaveBeenCalledTimes(1)
      expect(mocks.setProject).toHaveBeenCalledWith(null)
    })
  })

  it("#126.2: 返回欢迎屏优先调用 onSwitchProject 或 qmai:switch-project 统一清理链路", async () => {
    mocks.projectPath = "/p/book"
    const onSwitchProject = vi.fn()
    const { unmount } = render(<DoctorPanel onSwitchProject={onSwitchProject} />)
    await screen.findByTestId("doctor-onboarding-open-welcome")
    fireEvent.click(screen.getByTestId("doctor-onboarding-open-welcome"))
    expect(onSwitchProject).toHaveBeenCalledTimes(1)
    expect(mocks.setProject).not.toHaveBeenCalled()
    unmount()

    const switchListener = vi.fn((e: Event) => e.preventDefault())
    window.addEventListener("qmai:switch-project", switchListener)
    try {
      render(<DoctorPanel />)
      await screen.findByTestId("doctor-onboarding-open-welcome")
      fireEvent.click(screen.getByTestId("doctor-onboarding-open-welcome"))
      expect(switchListener).toHaveBeenCalledTimes(1)
      expect(mocks.setProject).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener("qmai:switch-project", switchListener)
    }
  })
})
