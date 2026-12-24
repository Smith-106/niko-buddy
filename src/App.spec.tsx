// @vitest-environment jsdom

import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  resetConfirmDialogForTests,
  setConfirmDialogHandler,
  type ConfirmDialogOptions,
} from "@/lib/confirm-dialog"
import App from "./App"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface ProjectLike {
  id: string
  name: string
  path: string
}

interface WikiState {
  project: ProjectLike | null
  setProject: ReturnType<typeof vi.fn>
  setFileTree: ReturnType<typeof vi.fn>
  setSelectedFile: ReturnType<typeof vi.fn>
  uiFontSizeScale: number
  communitySummaryError: string | null
  setCommunitySummaryError: ReturnType<typeof vi.fn>
  theme: string
  scheduledImportConfig: { enabled: boolean; intervalMs: number }
}

const mocks = vi.hoisted(() => {
  const state: WikiState = {
    project: null,
    setProject: vi.fn(),
    setFileTree: vi.fn(),
    setSelectedFile: vi.fn(),
    uiFontSizeScale: 1,
    communitySummaryError: null,
    setCommunitySummaryError: vi.fn(),
    theme: "light",
    scheduledImportConfig: { enabled: false, intervalMs: 30000 },
  }
  const getStateSnapshot: { project: ProjectLike | null; scheduledImportConfig: { enabled: boolean; intervalMs: number } } = {
    project: null,
    scheduledImportConfig: { enabled: false, intervalMs: 30000 },
  }
  return {
    state,
    getStateSnapshot,
    openProject: vi.fn(),
    isTauri: vi.fn(() => false),
    pickDirectory: vi.fn(async () => null),
    saveScheduledImportConfig: vi.fn(async () => {}),
    setupAutoSave: vi.fn(),
    initializeApp: vi.fn(async () => {}),
    hydrateProjectOnOpen: vi.fn(async () => {}),
    formatAppTitle: vi.fn((name: string | null | undefined) => (name ? `Niko - ${name}` : "Niko")),
    resetProjectState: vi.fn(async () => {}),
    toastError: vi.fn(),
    applyTheme: vi.fn(),
    watchSystemTheme: vi.fn(() => () => {}),
    stopScheduledImport: vi.fn(),
    getCurrentWindow: vi.fn(() => ({ setTitle: vi.fn() })),
    lockState: vi.fn(async () => "not_configured" as const),
    verifyPassphrase: vi.fn(async () => false),
    claimProjectOwnership: vi.fn(async () => ({ ok: true, conflict: false, tookOver: false })),
    releaseProjectOwnership: vi.fn(async () => {}),
    gateHostShouldThrow: false,
    gateHostRenderCount: 0,
    // project-owner 锁 (54 号设计隐患 1): 打开项目时读/写 .niko-buddy/owner.json
    readFile: vi.fn(async () => {
      throw new Error("ENOENT: no owner.json")
    }),
    writeFileAtomic: vi.fn(async () => {}),
    t: vi.fn((key: string, opts?: string | { message?: string; error?: string; defaultValue?: string }) => {
      if (typeof opts === "string") return opts
      if (opts?.defaultValue) return opts.defaultValue
      return `${key}::${opts?.message ?? opts?.error ?? ""}`
    }),
  }
})

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>()
  return {
    ...actual,
      default: {
        t: (key: string, opts?: unknown) =>
          key.startsWith("common.") || key.startsWith("gate.")
            ? actual.default.t(key, opts as never)
            : mocks.t(key, opts as never),
      },
    
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (selector: (s: WikiState) => unknown) => selector(mocks.state),
        { getState: () => mocks.getStateSnapshot },
      ),
    
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
      isTauri: mocks.isTauri,
      pickDirectory: mocks.pickDirectory,
    
  }
})

// project-owner 占用锁：并行环境下动态 import 真实模块有时序竞态，
// 显式 mock 保证 openProject→claim→hydrate 链路确定性。
vi.mock("@/lib/project-owner", () => ({
  claimProjectOwnership: mocks.claimProjectOwnership,
  releaseProjectOwnership: mocks.releaseProjectOwnership,
}))

vi.mock("@/components/gate/GateHost", () => ({
  GateHost: () => {
    mocks.gateHostRenderCount += 1
    if (mocks.gateHostShouldThrow) {
      throw new Error("gate host boom")
    }
    return <div data-testid="gate-host-mock">gate-host</div>
  },
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      openProject: mocks.openProject,
      readFile: mocks.readFile,
      writeFileAtomic: mocks.writeFileAtomic,
    
  }
})

vi.mock("@/lib/project-store", () => ({
  saveScheduledImportConfig: mocks.saveScheduledImportConfig,
}))

vi.mock("@/lib/auto-save", () => ({
  setupAutoSave: mocks.setupAutoSave,
}))

vi.mock("@/lib/composition-root", () => ({
  initializeApp: mocks.initializeApp,
  hydrateProjectOnOpen: mocks.hydrateProjectOnOpen,
}))

vi.mock("@/components/layout/app-layout", () => ({
  AppLayout: (props: { onSwitchProject: () => void }) => (
    <div>
      <span>app-layout</span>
      <button data-testid="layout-switch" onClick={props.onSwitchProject}>
        switch
      </button>
    </div>
  ),
}))

vi.mock("@/components/project/welcome-screen", () => ({
  WelcomeScreen: (props: {
    onCreateProject: () => void
    onOpenProject: () => void
    onSelectProject: (p: ProjectLike) => void
    onConfigureLlm?: () => void
  }) => (
    <div>
      <span>welcome-screen</span>
      <button data-testid="welcome-create" onClick={props.onCreateProject}>
        create
      </button>
      <button data-testid="welcome-open" onClick={props.onOpenProject}>
        open
      </button>
      <button data-testid="welcome-recent" onClick={() => props.onSelectProject({ id: "recent-1", name: "Recent", path: "/p/recent" })}>
        recent
      </button>
      {props.onConfigureLlm && (
        <button data-testid="welcome-configure-llm" onClick={props.onConfigureLlm}>
          configure-llm-welcome
        </button>
      )}
    </div>
  ),
}))

vi.mock("@/components/project/create-project-dialog", () => ({
  CreateProjectDialog: (props: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onCreated: (p: ProjectLike, options?: { landingView?: string }) => void
    onConfigureLlm?: () => void
  }) => (
    <div>
      <span>{`dialog-open:${String(props.open)}`}</span>
      <button data-testid="dialog-created" onClick={() => props.onCreated({ id: "new-1", name: "New", path: "/p/new" })}>
        created
      </button>
      <button
        data-testid="dialog-created-acp"
        onClick={() => props.onCreated({ id: "new-acp", name: "AcpBook", path: "/p/acp" }, { landingView: "antigravityAcp" })}
      >
        created-acp
      </button>
      <button data-testid="dialog-close" onClick={() => props.onOpenChange(false)}>
        close
      </button>
      {props.onConfigureLlm && (
        <button data-testid="dialog-configure-llm" onClick={props.onConfigureLlm}>
          configure-llm
        </button>
      )}
    </div>
  ),
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean
    onOpenChange?: (open: boolean) => void
    children?: ReactNode
  }) =>
    open ? (
      <div data-testid="llm-config-dialog">
        <button data-testid="llm-config-dialog-close" onClick={() => onOpenChange?.(false)}>
          close-llm
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2 data-testid="llm-config-title">{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p data-testid="llm-config-desc">{children}</p>,
}))

vi.mock("@/components/ui/confirm-dialog-host", () => ({
  ConfirmDialogHost: () => null,
}))

vi.mock("@/components/settings/sections/llm-provider-section", () => ({
  LlmProviderSection: () => <div data-testid="llm-provider-section">llm-provider-section</div>,
}))

vi.mock("@/lib/app-title", () => ({
  formatAppTitle: mocks.formatAppTitle,
}))

vi.mock("@/lib/reset-project-state", () => ({
  resetProjectState: mocks.resetProjectState,
}))

vi.mock("@/lib/toast", () => ({
  toast: { error: mocks.toastError },
}))

vi.mock("@/lib/theme-utils", () => ({
  applyTheme: mocks.applyTheme,
  watchSystemTheme: mocks.watchSystemTheme,
}))

vi.mock("@/lib/scheduled-import", () => ({
  stopScheduledImport: mocks.stopScheduledImport,
}))

vi.mock("@/lib/app-lock/lock-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/app-lock/lock-client")>()
  return {
    ...actual,
    lockState: (...a: unknown[]) => mocks.lockState(...a),
    verifyPassphrase: (...a: unknown[]) => mocks.verifyPassphrase(...a),
  }
})

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: mocks.getCurrentWindow,
}))

const DEFAULT_PROJECT: ProjectLike = { id: "p1", name: "MyBook", path: "/p/mybook" }

function renderApp(): { container: HTMLDivElement; cleanup: () => void } {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(<App />)
  })
  return {
    container,
    cleanup: () => {
      act(() => root.unmount())
      document.body.removeChild(container)
    },
  }
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function waitForSelector(
  container: HTMLElement,
  selector: string,
  timeoutMs = 3000,
): Promise<Element | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = container.querySelector(selector)
    if (found) return found
    await flushAsync()
  }
  return container.querySelector(selector)
}

function clickAndFlush(element: Element | null): Promise<void> {
  expect(element).not.toBeNull()
  act(() => {
    ;(element as HTMLElement).click()
  })
  return flushAsync()
}

describe("App 组件树渲染与初始化流程", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem("qmai-app-lock-configured")
    mocks.lockState.mockResolvedValue("not_configured")
    mocks.verifyPassphrase.mockResolvedValue(false)
    mocks.state.project = null
    mocks.state.uiFontSizeScale = 1
    mocks.state.communitySummaryError = null
    mocks.state.theme = "light"
    mocks.state.scheduledImportConfig = { enabled: false, intervalMs: 30000 }
    mocks.getStateSnapshot.project = null
    mocks.getStateSnapshot.scheduledImportConfig = { enabled: false, intervalMs: 30000 }
    mocks.openProject.mockResolvedValue({ id: "opened-1", name: "Opened", path: "/p/opened" })
    mocks.isTauri.mockReturnValue(false)
    mocks.pickDirectory.mockResolvedValue(null)
    mocks.initializeApp.mockResolvedValue(undefined)
    mocks.saveScheduledImportConfig.mockResolvedValue(undefined)
    mocks.stopScheduledImport.mockImplementation(() => {})
    mocks.getCurrentWindow.mockImplementation(() => ({ setTitle: vi.fn() }))
    document.documentElement.style.fontSize = ""
    document.title = ""
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("initializeApp 挂起期间显示 Loading 并只挂载一次 auto-save", () => {
    mocks.initializeApp.mockReturnValue(new Promise(() => {}))
    const { container, cleanup } = renderApp()

    expect(container.textContent).toContain("加载中...")
    expect(mocks.setupAutoSave).toHaveBeenCalledTimes(1)
    expect(mocks.initializeApp).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it("无项目时渲染欢迎页且冷启动不提前挂载创建对话框（REV-041）", async () => {
    const { container, cleanup } = renderApp()
    await flushAsync()

    expect(container.textContent).toContain("welcome-screen")
    expect(container.textContent).not.toContain("dialog-open:")
    expect(mocks.initializeApp).toHaveBeenCalled()
    expect(mocks.setupAutoSave).toHaveBeenCalled()
    expect(mocks.state.setProject).not.toHaveBeenCalled()
    cleanup()
  })

  it("有项目时渲染 AppLayout 且冷启动不提前挂载创建对话框，并设置文档标题（REV-041）", async () => {
    mocks.state.project = DEFAULT_PROJECT
    const { container, cleanup } = renderApp()
    await flushAsync()

    expect(container.textContent).toContain("app-layout")
    expect(container.textContent).not.toContain("dialog-open:")
    expect(mocks.formatAppTitle).toHaveBeenCalledWith("MyBook")
    expect(document.title).toBe("Niko - MyBook")
    cleanup()
  })

  it("按 uiFontSizeScale 设置根字体大小", () => {
    mocks.state.uiFontSizeScale = 1.25
    const { cleanup } = renderApp()

    expect(document.documentElement.style.fontSize).toBe("125%")
    cleanup()
  })

  it("communitySummaryError 存在时 toast 提示并清空", async () => {
    mocks.state.communitySummaryError = "boom"
    const { cleanup } = renderApp()
    await flushAsync()

    expect(mocks.toastError).toHaveBeenCalledWith("novel.settings.communitySummaryFailed::boom")
    expect(mocks.state.setCommunitySummaryError).toHaveBeenCalledWith(null)
    cleanup()
  })

  it("theme=system 时应用系统主题并挂接主题监听", async () => {
    mocks.state.theme = "system"
    mocks.watchSystemTheme.mockReturnValue(() => {})
    const { cleanup } = renderApp()
    await flushAsync()

    expect(mocks.applyTheme).toHaveBeenCalledWith("system")
    expect(mocks.watchSystemTheme).toHaveBeenCalledTimes(1)
    const onChange = mocks.watchSystemTheme.mock.calls[0]?.[0]
    expect(onChange).toBeTypeOf("function")
    ;(onChange as () => void)()
    expect(mocks.applyTheme).toHaveBeenCalledTimes(2)
    cleanup()
  })

  it("theme 非 system 时直接应用指定主题", async () => {
    mocks.state.theme = "dark"
    const { cleanup } = renderApp()
    await flushAsync()

    expect(mocks.applyTheme).toHaveBeenCalledWith("dark")
    expect(mocks.watchSystemTheme).not.toHaveBeenCalled()
    cleanup()
  })

  it("目录选择取消时 openProject 不被调用", async () => {
    mocks.pickDirectory.mockResolvedValue(null)
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-open"]'))
    expect(mocks.openProject).not.toHaveBeenCalled()
    cleanup()
  })

  it("打开目录成功时 openProject + hydrateProjectOnOpen 走完整链路", async () => {
    mocks.pickDirectory.mockResolvedValue("/p/opened")
    const opened: ProjectLike = { id: "opened-1", name: "Opened", path: "/p/opened" }
    mocks.openProject.mockResolvedValue(opened)
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-open"]'))
    expect(mocks.openProject).toHaveBeenCalledWith("/p/opened")
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith(opened)
    cleanup()
  })

  it("打开目录失败时 toast 提示", async () => {
    mocks.pickDirectory.mockResolvedValue("/p/opened")
    mocks.openProject.mockRejectedValue(new Error("bad"))
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-open"]'))
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("打开项目失败"))
    expect(mocks.toastError).toHaveBeenCalledWith(expect.not.stringContaining("操作失败："))
    cleanup()
  })

  it("选择最近项目成功时 hydrate 该项目", async () => {
    mocks.openProject.mockResolvedValue({ id: "recent-1", name: "Recent", path: "/p/recent" })
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-recent"]'))
    expect(mocks.openProject).toHaveBeenCalledWith("/p/recent")
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith({ id: "recent-1", name: "Recent", path: "/p/recent" })
    cleanup()
  })

  it("选择最近项目失败时 toast 提示", async () => {
    mocks.openProject.mockRejectedValue(new Error("bad-recent"))
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-recent"]'))
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("打开项目失败：bad-recent"))
    expect(mocks.toastError).toHaveBeenCalledWith(expect.not.stringContaining("操作失败："))
    cleanup()
  })

  it("创建对话框 open/close 切换", async () => {
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-create"]'))
    expect(container.textContent).toContain("dialog-open:true")

    await clickAndFlush(container.querySelector('[data-testid="dialog-close"]'))
    expect(container.textContent).toContain("dialog-open:false")
    cleanup()
  })

  it("P0-02：无项目欢迎屏下从建项弹窗触发 onConfigureLlm → 打开独立模型配置弹窗，关闭后自动回到建项弹窗", async () => {
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-create"]'))
    await waitForSelector(container, '[data-testid="dialog-configure-llm"]')
    expect(container.textContent).toContain("dialog-open:true")
    expect(container.querySelector('[data-testid="llm-config-dialog"]')).toBeNull()

    await clickAndFlush(container.querySelector('[data-testid="dialog-close"]'))
    await clickAndFlush(container.querySelector('[data-testid="dialog-configure-llm"]'))

    expect(await waitForSelector(container, '[data-testid="llm-config-dialog"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="llm-config-title"]')?.textContent).toContain("settings.sections.llm.title")
    expect(container.querySelector('[data-testid="llm-config-desc"]')?.textContent).toContain("settings.sections.llm.description")
    expect(container.querySelector('[data-testid="llm-provider-section"]')).not.toBeNull()

    await clickAndFlush(container.querySelector('[data-testid="llm-config-dialog-close"]'))
    expect(container.querySelector('[data-testid="llm-config-dialog"]')).toBeNull()
    expect(container.textContent).toContain("dialog-open:true")
    cleanup()
  })

  it("欢迎页第 2 步直达模型配置：关闭配置弹窗后停留在欢迎页（不误弹或挂载建项弹窗）", async () => {
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-configure-llm"]'))
    expect(await waitForSelector(container, '[data-testid="llm-config-dialog"]')).not.toBeNull()

    await clickAndFlush(container.querySelector('[data-testid="llm-config-dialog-close"]'))
    expect(container.querySelector('[data-testid="llm-config-dialog"]')).toBeNull()
    expect(container.textContent).not.toContain("dialog-open:")
    cleanup()
  })

  it("有项目分支在已打开过建项弹窗后同样传入 onConfigureLlm 并可往返模型配置弹窗", async () => {
    const { container, cleanup } = renderApp()
    await flushAsync()

    mocks.state.project = DEFAULT_PROJECT
    await clickAndFlush(container.querySelector('[data-testid="welcome-create"]'))
    expect(container.textContent).toContain("app-layout")

    const configBtn = await waitForSelector(container, '[data-testid="dialog-configure-llm"]')
    expect(configBtn).not.toBeNull()
    await clickAndFlush(configBtn)
    expect(await waitForSelector(container, '[data-testid="llm-config-dialog"]')).not.toBeNull()

    await clickAndFlush(container.querySelector('[data-testid="llm-config-dialog-close"]'))
    expect(container.querySelector('[data-testid="llm-config-dialog"]')).toBeNull()
    expect(container.textContent).toContain("dialog-open:true")
    cleanup()
  })

  it("创建对话框 onCreated 触发 hydrateProjectOnOpen", async () => {
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-create"]'))
    await clickAndFlush(container.querySelector('[data-testid="dialog-created"]'))
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith({ id: "new-1", name: "New", path: "/p/new" }, { fromCreate: true })
    cleanup()
  })

  it("创建对话框传 landingView=antigravityAcp 时透传至 hydrateProjectOnOpen", async () => {
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-create"]'))
    await clickAndFlush(container.querySelector('[data-testid="dialog-created-acp"]'))
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith(
      { id: "new-acp", name: "AcpBook", path: "/p/acp" },
      { fromCreate: true, landingView: "antigravityAcp" },
    )
    cleanup()
  })

  it("项目视图中创建对话框的 onCreated 同样触发 hydrateProjectOnOpen", async () => {
    // 先挂载欢迎页并打开对话框（showCreateDialog=true），再把项目注入 store，
    // 点击欢迎页 create 触发重渲染 → 切到项目分支，此时 dialog-created 绑定的是
    // 项目分支 CreateProjectDialog 的 onCreated（App.tsx 147 行）。
    const { container, cleanup } = renderApp()
    await flushAsync()

    mocks.state.project = DEFAULT_PROJECT
    await clickAndFlush(container.querySelector('[data-testid="welcome-create"]'))
    expect(container.textContent).toContain("app-layout")
    expect(container.textContent).toContain("dialog-open:true")

    await clickAndFlush(container.querySelector('[data-testid="dialog-created"]'))
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith({ id: "new-1", name: "New", path: "/p/new" }, { fromCreate: true })
    cleanup()
  })

  it("创建对话框 onCreated hydrate 失败时 toast 提示（与打开路径一致）", async () => {
    mocks.hydrateProjectOnOpen.mockRejectedValueOnce(new Error("hydrate-boom"))
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-create"]'))
    await clickAndFlush(container.querySelector('[data-testid="dialog-created"]'))
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith({ id: "new-1", name: "New", path: "/p/new" }, { fromCreate: true })
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("项目创建后初始化失败"))
    expect(mocks.toastError).toHaveBeenCalledWith(expect.not.stringContaining("操作失败："))
    cleanup()
  })

  it("切换项目：停止定时导入、保存配置、重置状态并清空项目", async () => {
    mocks.state.project = DEFAULT_PROJECT
    mocks.getStateSnapshot.project = DEFAULT_PROJECT
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="layout-switch"]'))
    expect(mocks.stopScheduledImport).toHaveBeenCalledTimes(1)
    expect(mocks.saveScheduledImportConfig).toHaveBeenCalledWith("/p/mybook", mocks.state.scheduledImportConfig)
    expect(mocks.resetProjectState).toHaveBeenCalledTimes(1)
    expect(mocks.state.setProject).toHaveBeenCalledWith(null)
    expect(mocks.state.setFileTree).toHaveBeenCalledWith([])
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith(null)
    cleanup()
  })

  it("切换项目时无当前项目则跳过配置保存", async () => {
    mocks.state.project = DEFAULT_PROJECT
    mocks.getStateSnapshot.project = null
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="layout-switch"]'))
    expect(mocks.saveScheduledImportConfig).not.toHaveBeenCalled()
    expect(mocks.resetProjectState).toHaveBeenCalled()
    cleanup()
  })

  it("切换项目时 stopScheduledImport 抛错被吞掉", async () => {
    mocks.state.project = DEFAULT_PROJECT
    mocks.getStateSnapshot.project = DEFAULT_PROJECT
    mocks.stopScheduledImport.mockImplementation(() => {
      throw new Error("stop-fail")
    })
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="layout-switch"]'))
    expect(mocks.resetProjectState).toHaveBeenCalled()
    cleanup()
  })

  it("切换项目时保存配置失败被吞掉", async () => {
    mocks.state.project = DEFAULT_PROJECT
    mocks.getStateSnapshot.project = DEFAULT_PROJECT
    mocks.saveScheduledImportConfig.mockRejectedValue(new Error("cfg-fail"))
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="layout-switch"]'))
    expect(mocks.resetProjectState).toHaveBeenCalled()
    cleanup()
  })

  it("Tauri 环境设置窗口标题", async () => {
    mocks.isTauri.mockReturnValue(true)
    ;(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    mocks.state.project = DEFAULT_PROJECT
    const setTitle = vi.fn()
    mocks.getCurrentWindow.mockReturnValue({ setTitle })
    const { cleanup } = renderApp()
    await flushAsync()

    expect(mocks.getCurrentWindow).toHaveBeenCalledTimes(1)
    expect(setTitle).toHaveBeenCalledWith("Niko - MyBook")
    expect(document.title).toBe("Niko - MyBook")
    cleanup()
  })

  it("Tauri 窗口标题设置失败被吞掉", async () => {
    mocks.isTauri.mockReturnValue(true)
    ;(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    mocks.state.project = DEFAULT_PROJECT
    mocks.getCurrentWindow.mockImplementation(() => {
      throw new Error("window-fail")
    })
    const { cleanup } = renderApp()
    await flushAsync()

    expect(document.title).toBe("Niko - MyBook")
    cleanup()
  })

  it("非 Tauri 环境不调用窗口模块", async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.state.project = DEFAULT_PROJECT
    const { cleanup } = renderApp()
    await flushAsync()

    expect(mocks.getCurrentWindow).not.toHaveBeenCalled()
    expect(document.title).toBe("Niko - MyBook")
    cleanup()
  })
})

// 54 号设计隐患 1：项目占用锁。打开项目时若异主且新鲜（conflict）必须让用户确认；
// 取消则不得 hydrate（避免两个引擎实例同时写 .niko-buddy/ 与 .novel/status.json）。
const OCCUPANT = {
  schema: "project-owner/1.0" as const,
  app: "NikoBuddyWrite",
  instance: "inst-other",
  startedAt: 1_767_325_445_000,
}

describe("App 项目占用锁（54 号设计隐患 1）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem("qmai-app-lock-configured")
    mocks.lockState.mockResolvedValue("not_configured")
    mocks.verifyPassphrase.mockResolvedValue(false)
    mocks.state.project = null
    mocks.state.theme = "light"
    mocks.getStateSnapshot.project = null
    mocks.openProject.mockResolvedValue({ id: "opened-1", name: "Opened", path: "/p/opened" })
    mocks.isTauri.mockReturnValue(false)
    mocks.pickDirectory.mockResolvedValue(null)
    mocks.initializeApp.mockResolvedValue(undefined)
    mocks.hydrateProjectOnOpen.mockResolvedValue(undefined)
    mocks.claimProjectOwnership.mockResolvedValue({ ok: true, conflict: false, tookOver: false })
  })

  afterEach(() => {
    resetConfirmDialogForTests()
    vi.restoreAllMocks()
  })

  it("最近项目冲突且用户取消：弹确认框列出占用方，且不 hydrate", async () => {
    const confirmSpy = vi.fn((_opts: ConfirmDialogOptions) => false)
    setConfirmDialogHandler(confirmSpy)
    mocks.openProject.mockResolvedValue({ id: "recent-1", name: "Recent", path: "/p/recent" })
    mocks.claimProjectOwnership.mockResolvedValue({ ok: false, conflict: true, tookOver: false, occupant: OCCUPANT })
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-recent"]'))

    expect(mocks.claimProjectOwnership).toHaveBeenCalledWith("/p/recent")
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    const message = confirmSpy.mock.calls[0]?.[0]?.message ?? ""
    expect(message).toContain("NikoBuddyWrite")
    expect(message).toContain("确定继续打开？")
    expect(mocks.hydrateProjectOnOpen).not.toHaveBeenCalled()
    cleanup()
  })

  it("最近项目冲突但用户确认继续：仍 hydrate 该项目", async () => {
    const confirmSpy = vi.fn((_opts: ConfirmDialogOptions) => true)
    setConfirmDialogHandler(confirmSpy)
    const recent = { id: "recent-1", name: "Recent", path: "/p/recent" }
    mocks.openProject.mockResolvedValue(recent)
    mocks.claimProjectOwnership.mockResolvedValue({ ok: false, conflict: true, tookOver: false, occupant: OCCUPANT })
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-recent"]'))

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith(recent)
    cleanup()
  })

  it("最近项目 claim 未成功但无冲突：不弹确认框，直接 hydrate", async () => {
    const confirmSpy = vi.fn((_opts: ConfirmDialogOptions) => false)
    setConfirmDialogHandler(confirmSpy)
    const recent = { id: "recent-1", name: "Recent", path: "/p/recent" }
    mocks.openProject.mockResolvedValue(recent)
    mocks.claimProjectOwnership.mockResolvedValue({ ok: false, conflict: false, tookOver: false, occupant: OCCUPANT })
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-recent"]'))

    expect(confirmSpy).not.toHaveBeenCalled()
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith(recent)
    cleanup()
  })

  it("选择目录冲突且用户取消：弹确认框且不 hydrate", async () => {
    const confirmSpy = vi.fn((_opts: ConfirmDialogOptions) => false)
    setConfirmDialogHandler(confirmSpy)
    mocks.pickDirectory.mockResolvedValue("/p/opened")
    mocks.claimProjectOwnership.mockResolvedValue({ ok: false, conflict: true, tookOver: false, occupant: OCCUPANT })
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-open"]'))

    expect(mocks.claimProjectOwnership).toHaveBeenCalledWith("/p/opened")
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(mocks.hydrateProjectOnOpen).not.toHaveBeenCalled()
    cleanup()
  })

  it("选择目录冲突但用户确认继续：仍 hydrate 该项目", async () => {
    const confirmSpy = vi.fn((_opts: ConfirmDialogOptions) => true)
    setConfirmDialogHandler(confirmSpy)
    const opened = { id: "opened-1", name: "Opened", path: "/p/opened" }
    mocks.pickDirectory.mockResolvedValue("/p/opened")
    mocks.openProject.mockResolvedValue(opened)
    mocks.claimProjectOwnership.mockResolvedValue({ ok: false, conflict: true, tookOver: false, occupant: OCCUPANT })
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-open"]'))

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith(opened)
    cleanup()
  })

  it("选择目录 claim 冲突但缺 occupant 记录：不弹确认框，直接 hydrate", async () => {
    const confirmSpy = vi.fn((_opts: ConfirmDialogOptions) => false)
    setConfirmDialogHandler(confirmSpy)
    const opened = { id: "opened-1", name: "Opened", path: "/p/opened" }
    mocks.pickDirectory.mockResolvedValue("/p/opened")
    mocks.openProject.mockResolvedValue(opened)
    mocks.claimProjectOwnership.mockResolvedValue({ ok: false, conflict: true, tookOver: false })
    const { container, cleanup } = renderApp()
    await flushAsync()

    await clickAndFlush(container.querySelector('[data-testid="welcome-open"]'))

    expect(confirmSpy).not.toHaveBeenCalled()
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith(opened)
    cleanup()
  })
})

describe("W11 A-04 AppLockOverlay 阻断宿主初始化与自动保存", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem("qmai-app-lock-configured")
    mocks.state.project = null
    mocks.state.theme = "light"
    mocks.isTauri.mockReturnValue(true)
    mocks.initializeApp.mockResolvedValue(undefined)
    mocks.verifyPassphrase.mockResolvedValue(false)
  })

  it("locked 态下不调用 initializeApp/setupAutoSave，解锁后立即初始化并展示主界面", async () => {
    mocks.lockState.mockResolvedValue("locked")
    mocks.verifyPassphrase.mockResolvedValueOnce(true)
    const { container, cleanup } = renderApp()
    await flushAsync()

    expect(mocks.initializeApp).not.toHaveBeenCalled()
    expect(mocks.setupAutoSave).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain("welcome-screen")
    const input = container.querySelector('[data-testid="app-lock-input"]') as HTMLInputElement
    expect(input).not.toBeNull()

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set
      setter?.call(input, "secret123")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await clickAndFlush(container.querySelector('[data-testid="app-lock-unlock"]'))
    await flushAsync()

    expect(mocks.verifyPassphrase).toHaveBeenCalledWith("secret123")
    expect(mocks.setupAutoSave).toHaveBeenCalledTimes(1)
    expect(mocks.initializeApp).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain("welcome-screen")
    cleanup()
  })

  it("lockState 查询失败进入 fail-closed，不调用 initializeApp 与 setupAutoSave", async () => {
    mocks.lockState.mockRejectedValue(new Error("ipc locked failed"))
    const { container, cleanup } = renderApp()
    await flushAsync()

    expect(mocks.initializeApp).not.toHaveBeenCalled()
    expect(mocks.setupAutoSave).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="app-lock-retry"]')).not.toBeNull()
    cleanup()
  })
})

describe("BUG-06: GateHost 可恢复错误浮条与切项目有序释放", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem("qmai-app-lock-configured")
    mocks.state.project = { id: "p-bug06", name: "Bug06Book", path: "/p/bug06" }
    mocks.getStateSnapshot.project = { id: "p-bug06", name: "Bug06Book", path: "/p/bug06" }
    mocks.state.theme = "light"
    mocks.isTauri.mockReturnValue(true)
    mocks.lockState.mockResolvedValue("not_configured")
    mocks.initializeApp.mockResolvedValue(undefined)
    mocks.saveScheduledImportConfig.mockResolvedValue(undefined)
    mocks.releaseProjectOwnership.mockResolvedValue(undefined)
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.gateHostShouldThrow = false
    mocks.gateHostRenderCount = 0
  })

  afterEach(() => {
    vi.useRealTimers()
    mocks.gateHostShouldThrow = false
  })

  it("GateHost 崩溃后渲染 role=alert 浮条，点击重新加载确认门后重挂载恢复", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      mocks.gateHostShouldThrow = true
      const { container, cleanup } = renderApp()
      await flushAsync()

      const banner = container.querySelector('[data-testid="gate-host-error-banner"]')
      expect(banner).not.toBeNull()
      expect(banner?.getAttribute("role")).toBe("alert")
      expect(banner?.textContent).toContain("写入确认门异常中断")
      const reloadBtn = container.querySelector('[data-testid="gate-host-reload"]')
      expect(reloadBtn).not.toBeNull()
      expect(reloadBtn?.textContent).toContain("重新加载确认门")
      expect(container.querySelector('[data-testid="gate-host-mock"]')).toBeNull()

      // 修复故障后点击「重新加载确认门」，通过 gateHostRetryKey 重挂载恢复 GateHost
      mocks.gateHostShouldThrow = false
      await clickAndFlush(reloadBtn)
      await flushAsync()

      expect(container.querySelector('[data-testid="gate-host-error-banner"]')).toBeNull()
      expect(container.querySelector('[data-testid="gate-host-mock"]')).not.toBeNull()
      expect(mocks.gateHostRenderCount).toBeGreaterThanOrEqual(2)
      cleanup()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it("handleSwitchProject 等待配置落盘与占用释放完成后再 resetProjectState 与清项目", async () => {
    const events: string[] = []
    let resolveSave!: () => void
    let resolveRelease!: () => void
    mocks.saveScheduledImportConfig.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          events.push("save:start")
          resolveSave = () => {
            events.push("save:done")
            resolve()
          }
        }),
    )
    mocks.releaseProjectOwnership.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          events.push("release:start")
          resolveRelease = () => {
            events.push("release:done")
            resolve()
          }
        }),
    )
    mocks.resetProjectState.mockImplementation(async () => {
      events.push("resetProjectState")
    })
    mocks.state.setProject.mockImplementation(() => {
      events.push("setProject")
    })

    const { container, cleanup } = renderApp()
    await flushAsync()

    const switchBtn = container.querySelector('[data-testid="layout-switch"]') as HTMLElement
    expect(switchBtn).not.toBeNull()

    await act(async () => {
      switchBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // 落盘与占用释放尚未完成前，绝不能提前 resetProjectState 或 setProject(null)
    expect(events).toContain("save:start")
    expect(events).toContain("release:start")
    expect(mocks.resetProjectState).not.toHaveBeenCalled()
    expect(mocks.state.setProject).not.toHaveBeenCalled()

    await act(async () => {
      resolveSave()
      resolveRelease()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.resetProjectState).toHaveBeenCalledTimes(1)
    expect(mocks.state.setProject).toHaveBeenCalledWith(null)
    expect(events.indexOf("save:done")).toBeLessThan(events.indexOf("resetProjectState"))
    expect(events.indexOf("release:done")).toBeLessThan(events.indexOf("resetProjectState"))
    cleanup()
  })

  it("清理挂起超过 2000ms 时超时兜底放行切项目，防止界面永久卡死", async () => {
    vi.useFakeTimers()
    mocks.saveScheduledImportConfig.mockImplementation(() => new Promise<void>(() => {}))
    mocks.releaseProjectOwnership.mockImplementation(() => new Promise<void>(() => {}))

    const { container, cleanup } = renderApp()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })

    const switchBtn = container.querySelector('[data-testid="layout-switch"]') as HTMLElement
    expect(switchBtn).not.toBeNull()

    await act(async () => {
      switchBtn.click()
      await vi.advanceTimersByTimeAsync(1_900)
    })
    expect(mocks.resetProjectState).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(mocks.resetProjectState).toHaveBeenCalledTimes(1)
    expect(mocks.state.setProject).toHaveBeenCalledWith(null)
    cleanup()
  })
})
