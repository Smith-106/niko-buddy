// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { StrictMode, act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import App from "./App"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface ProjectLike {
  id: string
  name: string
  path: string
}

interface MockWikiState {
  project: ProjectLike | null
  setProject: ReturnType<typeof vi.fn>
  setFileTree: ReturnType<typeof vi.fn>
  setSelectedFile: ReturnType<typeof vi.fn>
  uiFontSizeScale: number
  communitySummaryError: string | null
  setCommunitySummaryError: ReturnType<typeof vi.fn>
  theme: string
  setTheme: ReturnType<typeof vi.fn>
  scheduledImportConfig: { enabled: boolean; intervalMs: number }
}

const mocks = vi.hoisted(() => {
  const state: MockWikiState = {
    project: null,
    setProject: vi.fn(),
    setFileTree: vi.fn(),
    setSelectedFile: vi.fn(),
    uiFontSizeScale: 1,
    communitySummaryError: null,
    setCommunitySummaryError: vi.fn(),
    theme: "light",
    setTheme: vi.fn(),
    scheduledImportConfig: { enabled: false, intervalMs: 30000 },
  }
  return {
    state,
    isTauri: vi.fn(() => false),
    initializeApp: vi.fn(async () => {}),
    setupAutoSave: vi.fn(() => () => {}),
    armColdStartResetSkip: vi.fn(),
    applyTheme: vi.fn(),
    watchSystemTheme: vi.fn(() => () => {}),
    setTitle: vi.fn(async () => {}),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: MockWikiState) => unknown) => selector(mocks.state),
      { getState: () => mocks.state },
    ),
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: mocks.isTauri,
  }
})

vi.mock("@/lib/composition-root", () => ({
  initializeApp: mocks.initializeApp,
  hydrateProjectOnOpen: vi.fn(async () => {}),
}))

vi.mock("@/lib/auto-save", () => ({
  setupAutoSave: mocks.setupAutoSave,
}))

vi.mock("@/lib/project-reset-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-reset-registry")>()
  return {
    ...actual,
    armColdStartResetSkip: mocks.armColdStartResetSkip,
  }
})

vi.mock("@/lib/theme-utils", () => ({
  applyTheme: mocks.applyTheme,
  watchSystemTheme: mocks.watchSystemTheme,
}))

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: mocks.setTitle }),
}))

vi.mock("@/components/layout/app-layout", () => ({
  AppLayout: () => <div data-testid="ratchet-app-layout">app-layout</div>,
}))

vi.mock("@/components/gate/GateHost", () => ({
  GateHost: () => <div data-testid="ratchet-gate-host">gate-host</div>,
}))

vi.mock("@/components/project/welcome-screen", () => ({
  WelcomeScreen: () => <div data-testid="ratchet-welcome">welcome</div>,
}))

vi.mock("@/components/lock/AppLockOverlay", () => ({
  APP_LOCK_CONFIGURED_STORAGE_KEY: "qmai.appLock.configured",
  AppLockOverlay: ({ onReady }: { onReady: () => void }) => (
    <button data-testid="ratchet-unlock" onClick={onReady}>
      unlock
    </button>
  ),
}))

describe("App.tsx Wave 2 coverage ratchet", () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.state.project = null
    mocks.state.theme = "light"
    mocks.isTauri.mockReturnValue(false)
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it("handles qmai:sync-theme for all valid themes, ignores unknown theme values, and guards coldStartArmedRef under StrictMode", async () => {
    await act(async () => {
      root.render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
    })
    expect(mocks.armColdStartResetSkip).toHaveBeenCalledTimes(1)

    const validThemes = ["light", "dark", "deep-blue", "eye-care", "paper-ink", "system"] as const
    for (const theme of validThemes) {
      await act(async () => {
        window.dispatchEvent(new CustomEvent("qmai:sync-theme", { detail: theme }))
      })
    }
    await act(async () => {
      window.dispatchEvent(new CustomEvent("qmai:sync-theme", { detail: "unsupported-theme" }))
    })

    expect(mocks.state.setTheme.mock.calls.map((c) => c[0])).toEqual([...validThemes])
  })

  it("loads lazy GateHost in Tauri mode once unlocked with project and guards coldStartArmedRef under StrictMode", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.state.project = { id: "p-1", name: "测试书", path: "/proj/book" }

    await act(async () => {
      root.render(
        <StrictMode>
          <App />
        </StrictMode>,
      )
    })

    const unlockBtn = container.querySelector('[data-testid="ratchet-unlock"]') as HTMLButtonElement | null
    expect(unlockBtn).not.toBeNull()

    await act(async () => {
      unlockBtn!.click()
    })
    // 等待懒加载 GateHost 与 AppLayout resolve
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="ratchet-gate-host"]')).not.toBeNull()
    expect(mocks.armColdStartResetSkip).toHaveBeenCalledTimes(1)
  })
})
