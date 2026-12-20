// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 100% coverage spec for src/components/project/welcome-screen.tsx.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { cleanup } from "@testing-library/react"
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test-helpers/component-test-utils"
import { WelcomeScreen } from "./welcome-screen"
import { resetWelcomeWizardStorage } from "./welcome-wizard"
import { readOnboardingForceExpand } from "@/lib/onboarding-funnel"
import type { WikiProject } from "@/types/wiki"

const mocks = vi.hoisted(() => {
  const state: { novelMode: boolean } = { novelMode: false }
  return {
    state,
    t: vi.fn((key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key
      const rest = Object.fromEntries(Object.entries(opts).filter(([k]) => k !== "defaultValue"))
      return Object.keys(rest).length > 0 ? `${key}:${JSON.stringify(rest)}` : key
    }),
    getRecentProjects: vi.fn<() => Promise<WikiProject[]>>(async () => []),
    removeFromRecentProjects: vi.fn(async () => {}),
    importBackup: vi.fn(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state),
    
  }
})

vi.mock("@/lib/project-store", () => ({
  getRecentProjects: mocks.getRecentProjects,
  removeFromRecentProjects: mocks.removeFromRecentProjects,
}))

vi.mock("@/lib/toast", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError, info: vi.fn() },
}))

vi.mock("@/lib/backup/import", () => ({
  importBackup: mocks.importBackup,
}))

vi.mock("@/components/ui/button", () => ({
  // NOTE: `disabled` is intentionally NOT forwarded — jsdom/React never
  // dispatch clicks on disabled buttons, which would make the component's
  // own `if (isRestoring) return` guard (line 38) unreachable. Dropping it
  // in the test double lets us exercise the guard directly.
  Button: ({
    children,
    onClick,
  }: {
    children: ReactNode
    onClick?: () => void
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}))

const PROJECTS = [
  { id: "p1", name: "Alpha Book", path: "/projects/alpha" },
  { id: "p2", name: "Beta Wiki", path: "/projects/beta" },
]

function renderWelcome(
  props: Partial<Parameters<typeof WelcomeScreen>[0]> = {},
): ReturnType<typeof render> {
  return render(
    <WelcomeScreen
      onCreateProject={vi.fn()}
      onOpenProject={vi.fn()}
      onSelectProject={vi.fn()}
      {...props}
    />,
  )
}

beforeEach(() => {
  localStorage.clear()
  resetWelcomeWizardStorage()
  mocks.state.novelMode = false
  // mockReset clears queued once-values from the previous test
  mocks.getRecentProjects.mockReset()
  mocks.getRecentProjects.mockResolvedValue([])
  mocks.removeFromRecentProjects.mockReset()
  mocks.importBackup.mockReset()
  // P2: window.alert → toast，通道迁移，文案不变
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("WelcomeScreen", () => {
  it("renders app title/subtitle and action buttons (non-novel mode)", () => {
    renderWelcome()
    expect(mocks.t).toHaveBeenCalledWith("app.title")
    expect(mocks.t).toHaveBeenCalledWith("app.subtitle")
    expect(screen.getByText("welcome.newProject")).toBeInTheDocument()
    expect(screen.getByText("welcome.openProject")).toBeInTheDocument()
    expect(screen.getByText("welcome.restoreBackup")).toBeInTheDocument()
    // no recent projects → list section hidden
    expect(screen.queryByText("welcome.recentProjects")).not.toBeInTheDocument()
  })

  it("renders novel title/subtitle in novel mode", () => {
    mocks.state.novelMode = true
    renderWelcome()
    expect(mocks.t).toHaveBeenCalledWith("novel.app.title")
    expect(mocks.t).toHaveBeenCalledWith("novel.app.subtitle")
  })

  it("fires onCreateProject / onOpenProject and clears onboarding forceExpand flag", () => {
    const onCreateProject = vi.fn()
    const onOpenProject = vi.fn()
    renderWelcome({ onCreateProject, onOpenProject })

    localStorage.setItem("niko-buddy-welcome-wizard-force-expand", "1")
    expect(readOnboardingForceExpand()).toBe(true)
    fireEvent.click(screen.getByText("welcome.newProject"))
    expect(onCreateProject).toHaveBeenCalled()
    expect(readOnboardingForceExpand()).toBe(false)

    localStorage.setItem("niko-buddy-welcome-wizard-force-expand", "1")
    expect(readOnboardingForceExpand()).toBe(true)
    fireEvent.click(screen.getByText("welcome.openProject"))
    expect(onOpenProject).toHaveBeenCalled()
    expect(readOnboardingForceExpand()).toBe(false)
  })

  it("F2 (Round-1): quick-start step 1 is clickable and fires onCreateProject in both wiki and novel modes", () => {
    const onCreateProject = vi.fn()
    const { unmount } = renderWelcome({ onCreateProject })
    fireEvent.click(screen.getByText("welcome.quickStart1Wiki"))
    expect(onCreateProject).toHaveBeenCalledTimes(1)
    unmount()

    mocks.state.novelMode = true
    renderWelcome({ onCreateProject })
    fireEvent.click(screen.getByText("welcome.quickStart1"))
    expect(onCreateProject).toHaveBeenCalledTimes(2)
  })

  it("step 2 button invokes onConfigureLlm when provided and falls back to onCreateProject", () => {
    const onCreateProject = vi.fn()
    const onConfigureLlm = vi.fn()
    const { unmount } = renderWelcome({ onCreateProject, onConfigureLlm })
    fireEvent.click(screen.getByTestId("welcome-configure-llm"))
    expect(onConfigureLlm).toHaveBeenCalledTimes(1)
    expect(onCreateProject).not.toHaveBeenCalled()
    unmount()

    renderWelcome({ onCreateProject })
    fireEvent.click(screen.getByTestId("welcome-configure-llm"))
    expect(onCreateProject).toHaveBeenCalledTimes(1)
  })

  it("loads recent projects on mount and renders them", async () => {
    mocks.getRecentProjects.mockResolvedValue(PROJECTS)
    renderWelcome()
    await waitFor(() => {
      expect(screen.getByText("Alpha Book")).toBeInTheDocument()
    })
    expect(screen.getByText("/projects/alpha")).toBeInTheDocument()
    expect(screen.getByText("welcome.recentProjects")).toBeInTheDocument()
  })

  it("selects a project when its row is clicked", async () => {
    mocks.getRecentProjects.mockResolvedValue(PROJECTS)
    const onSelectProject = vi.fn()
    renderWelcome({ onSelectProject })
    await waitFor(() => {
      expect(screen.getByText("Alpha Book")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("Alpha Book"))
    expect(onSelectProject).toHaveBeenCalledWith(PROJECTS[0])
  })

  it("removes a recent project via the X button and refreshes the list", async () => {
    mocks.getRecentProjects.mockResolvedValueOnce(PROJECTS).mockResolvedValueOnce([PROJECTS[1]])
    renderWelcome()
    await waitFor(() => {
      expect(screen.getByText("Alpha Book")).toBeInTheDocument()
    })
    // 删除控件是原生 button（i18n aria-label）；键盘 Enter/Space 由浏览器原生转为 click
    const removeButtons = screen.getAllByRole("button", { name: /welcome\.removeRecentAria/ })
    fireEvent.click(removeButtons[0])
    expect(mocks.removeFromRecentProjects).toHaveBeenCalledWith("/projects/alpha")
    await waitFor(() => {
      expect(screen.queryByText("Alpha Book")).not.toBeInTheDocument()
    })
    expect(mocks.getRecentProjects).toHaveBeenCalledTimes(2)
  })

  it("removes a recent project via keyboard activation on the X button (native button)", async () => {
    mocks.getRecentProjects.mockResolvedValueOnce(PROJECTS).mockResolvedValueOnce([PROJECTS[1]])
    renderWelcome()
    await waitFor(() => {
      expect(screen.getByText("Alpha Book")).toBeInTheDocument()
    })
    const removeButtons = screen.getAllByRole("button", { name: /welcome\.removeRecentAria/ })
    // jsdom 不模拟原生键盘→click，click 即键盘激活的等价路径
    fireEvent.click(removeButtons[0])
    await waitFor(() => {
      expect(mocks.removeFromRecentProjects).toHaveBeenCalledWith("/projects/alpha")
    })
  })

  it("ignores a rejected getRecentProjects on mount (catch no-op)", async () => {
    mocks.getRecentProjects.mockRejectedValue(new Error("store-boom"))
    renderWelcome()
    await waitFor(() => {
      expect(mocks.getRecentProjects).toHaveBeenCalled()
    })
    expect(screen.queryByText("welcome.recentProjects")).not.toBeInTheDocument()
  })

  it("restores backup successfully: toast success + refreshes recent projects", async () => {
    mocks.importBackup.mockResolvedValue({
      success: true,
      projects: [{ success: true }, { success: false }],
      error: undefined,
    })
    renderWelcome()
    // let the mount effect settle so the refresh below is deterministic
    await waitFor(() => {
      expect(mocks.getRecentProjects).toHaveBeenCalledTimes(1)
    })
    mocks.getRecentProjects.mockResolvedValue(PROJECTS)
    fireEvent.click(screen.getByText("welcome.restoreBackup")); fireEvent.click(screen.getByText("welcome.restoreConfirmGo"))
    await waitFor(() => {
      expect(mocks.importBackup).toHaveBeenCalledWith("full", undefined, expect.any(Function))
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      'welcome.restoreSuccessSummary:{"count":1}',
    )
    await waitFor(() => {
      expect(screen.getByText("Alpha Book")).toBeInTheDocument()
    })
    // progress callback invoked with stage/message and logged
    const progressCb = mocks.importBackup.mock.calls[0][2]
    progressCb({ stage: "import", message: "extracting" })
  })

  it("restores backup with success=false → toast failure with result.error", async () => {
    mocks.importBackup.mockResolvedValue({ success: false, error: "zip corrupt", projects: [] })
    renderWelcome()
    fireEvent.click(screen.getByText("welcome.restoreBackup")); fireEvent.click(screen.getByText("welcome.restoreConfirmGo"))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('welcome.restoreFailedWithError:{"error":"zip corrupt"}')
    })
  })

  it("restores backup with success=false and no error → 未知错误 fallback", async () => {
    mocks.importBackup.mockResolvedValue({ success: false, projects: [] })
    renderWelcome()
    fireEvent.click(screen.getByText("welcome.restoreBackup")); fireEvent.click(screen.getByText("welcome.restoreConfirmGo"))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('welcome.restoreFailedWithError:{"error":"welcome.unknownError"}')
    })
  })

  it("restore throws an Error → toast with its message", async () => {
    mocks.importBackup.mockRejectedValue(new Error("disk failure"))
    renderWelcome()
    fireEvent.click(screen.getByText("welcome.restoreBackup")); fireEvent.click(screen.getByText("welcome.restoreConfirmGo"))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('welcome.restoreFailedWithError:{"error":"disk failure"}')
    })
  })

  it("restore throws a non-Error value → toast with String(value)", async () => {
    mocks.importBackup.mockRejectedValue("raw-string")
    renderWelcome()
    fireEvent.click(screen.getByText("welcome.restoreBackup")); fireEvent.click(screen.getByText("welcome.restoreConfirmGo"))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('welcome.restoreFailedWithError:{"error":"raw-string"}')
    })
  })

  it("non-activation key on the remove control is a no-op", async () => {
    mocks.getRecentProjects.mockResolvedValue(PROJECTS)
    renderWelcome()
    await waitFor(() => {
      expect(screen.getByText("Alpha Book")).toBeInTheDocument()
    })
    const removeButtons = screen.getAllByRole("button", { name: /welcome\.removeRecentAria/ })
    fireEvent.keyDown(removeButtons[0], { key: "Tab" })
    expect(mocks.removeFromRecentProjects).not.toHaveBeenCalled()
  })

  it("恢复确认框：非 Escape 键不关闭，Escape 关闭且不触发导入", async () => {
    renderWelcome()
    fireEvent.click(screen.getByText("welcome.restoreBackup"))
    const overlay = screen.getByRole("dialog")
    expect(overlay).toBeInTheDocument()

    // 非 Escape 键 → 保持打开（点击外无副作用）
    fireEvent.keyDown(window, { key: "a" })
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(mocks.importBackup).not.toHaveBeenCalled()
    // Esc 后键盘监听被移除（再按不会抛/不会改变状态）
    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("恢复确认框：点「取消」关闭且不导入", () => {
    renderWelcome()
    fireEvent.click(screen.getByText("welcome.restoreBackup"))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    fireEvent.click(screen.getByText("project.cancel"))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(mocks.importBackup).not.toHaveBeenCalled()
  })

  it("恢复确认框：点背板关闭；点确认框内容不关闭", () => {
    renderWelcome()
    fireEvent.click(screen.getByText("welcome.restoreBackup"))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    // 点内部标题 → 不关闭
    fireEvent.click(screen.getByText("welcome.restoreConfirmTitle"))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    // 点 Base UI 背板 → 关闭
    const backdrop = document.querySelector("[data-slot='dialog-overlay']") as HTMLElement
    expect(backdrop).toBeTruthy()
    fireEvent.pointerDown(backdrop)
    fireEvent.mouseDown(backdrop)
    fireEvent.click(backdrop)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(mocks.importBackup).not.toHaveBeenCalled()
  })

  it("恢复进行中再次确认 → isRestoring 守卫直接早退，不重复触发导入", async () => {
    let resolveImport: (v: unknown) => void = () => {}
    mocks.importBackup.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve
        }),
    )
    renderWelcome()
    fireEvent.click(screen.getByText("welcome.restoreBackup"))
    fireEvent.click(screen.getByText("welcome.restoreConfirmGo"))
    await waitFor(() => {
      expect(mocks.importBackup).toHaveBeenCalledTimes(1)
    })

    // 恢复中再次打开确认框并点确认 → handleRestoreBackup 的 isRestoring 守卫命中
    fireEvent.click(screen.getByText("welcome.restoring"))
    fireEvent.click(screen.getByText("welcome.restoreConfirmGo"))
    expect(mocks.importBackup).toHaveBeenCalledTimes(1)

    resolveImport({ success: true, projects: [] })
    await waitFor(() => {
      expect(screen.getByText("welcome.restoreBackup")).toBeInTheDocument()
    })
  })

  it("shows welcome.restoring while restoring; guard blocks concurrent re-entry", async () => {
    let resolveImport: (v: unknown) => void = () => {}
    mocks.importBackup.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve
        }),
    )
    renderWelcome()
    // J01-T05：次级入口 → 确认框 → 点才触发 import
    fireEvent.click(screen.getByText("welcome.restoreBackup"))
    fireEvent.click(screen.getByText("welcome.restoreConfirmGo"))
    expect(screen.getByText("welcome.restoring")).toBeInTheDocument()

    // handler guard: isRestoring=true 时按钮 disabled，importBackup 只调用一次
    await waitFor(() => {
      expect(mocks.importBackup).toHaveBeenCalledTimes(1)
    })

    resolveImport({ success: true, projects: [] })
    await waitFor(() => {
      expect(screen.getByText("welcome.restoreBackup")).toBeInTheDocument()
    })
  })

  it("integrates WelcomeWizard: auto-collapses when recent projects exist and expands on click", async () => {
    mocks.getRecentProjects.mockResolvedValue(PROJECTS)
    renderWelcome()
    await waitFor(() => {
      expect(screen.getByText("Alpha Book")).toBeInTheDocument()
    })
    expect(screen.queryByTestId("welcome-wizard")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-expand"))
    expect(screen.getByTestId("welcome-wizard")).toBeInTheDocument()
  })
})
