// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only
// UpdateAvailableBanner 完整交互与事件监听单测。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import {
  render,
  screen,
  fireEvent,
  act,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { UpdateAvailableBanner } from "./update-available-banner"
import { useUpdaterStore } from "@/stores/updater-store"
import { GITHUB_RELEASES_URL, UPDATE_AVAILABLE_EVENT } from "@/lib/app-updater"
import zhLocale from "@/i18n/zh.json"

function lookupLocale(tree: Record<string, unknown>, key: string): string | undefined {
  let cursor: unknown = tree
  for (const part of key.split(".")) {
    if (!cursor || typeof cursor !== "object") return undefined
    cursor = (cursor as Record<string, unknown>)[part]
  }
  return typeof cursor === "string" ? cursor : undefined
}

const mocks = vi.hoisted(() => ({
  setActiveView: vi.fn(),
  setActiveSettingsCategory: vi.fn(),
  openExternalUrl: vi.fn(async (_url: string) => {}),
  toastError: vi.fn(),
  loggerWarn: vi.fn(),
  t: vi.fn((key: string, params?: Record<string, unknown>) => {
    const resolved = lookupLocale(zhLocale as Record<string, unknown>, key)
    const template = resolved ?? (typeof params?.defaultValue === "string" ? params.defaultValue : key)
    return template.replace(/\{\{(\w+)\}\}/g, (m, k: string) =>
      params && k in params ? String(params[k]) : m,
    )
  }),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      setActiveView: mocks.setActiveView,
      setActiveSettingsCategory: mocks.setActiveSettingsCategory,
    }),
}))

vi.mock("@/lib/open-external-url", () => ({
  openExternalUrl: mocks.openExternalUrl,
}))

vi.mock("@/lib/toast", () => ({
  toast: {
    error: mocks.toastError,
    info: vi.fn(),
    warning: vi.fn(),
    success: vi.fn(),
  },
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: mocks.loggerWarn,
    },
  }
})

beforeEach(() => {
  setupDomGlobals()
  useUpdaterStore.getState().clearUpdate()
  mocks.setActiveView.mockReset()
  mocks.setActiveSettingsCategory.mockReset()
  mocks.openExternalUrl.mockReset()
  mocks.openExternalUrl.mockResolvedValue(undefined)
  mocks.toastError.mockReset()
  mocks.loggerWarn.mockReset()
})

afterEach(() => {
  cleanup()
})

describe("UpdateAvailableBanner", () => {
  it("空闲态不渲染任何 DOM", () => {
    render(<UpdateAvailableBanner />)
    expect(screen.queryByTestId("update-available-banner")).toBeNull()
  })

  it("安装版发现新版：显示版本号、首行更新说明，点击按钮跳转设置-版本更新页", () => {
    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.52.0",
      releaseNotes: "修复客户端更新状态机\n第二行明细",
      isPortable: false,
    })

    render(<UpdateAvailableBanner />)

    const banner = screen.getByTestId("update-available-banner")
    expect(banner).toBeInTheDocument()
    expect(banner).toHaveAttribute("data-distribution-mode", "installed")
    expect(banner.textContent).toContain("发现新版本 v2.52.0")
    expect(banner.textContent).toContain("修复客户端更新状态机")

    fireEvent.click(screen.getByTestId("update-available-banner-action"))
    expect(mocks.setActiveSettingsCategory).toHaveBeenCalledWith("changelog")
    expect(mocks.setActiveView).toHaveBeenCalledWith("settings")
    expect(mocks.openExternalUrl).not.toHaveBeenCalled()
  })

  it("点击忽略按钮关闭提示条并记录 dismissedVersion", () => {
    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.52.0",
      isPortable: false,
    })

    render(<UpdateAvailableBanner />)
    expect(screen.getByTestId("update-available-banner")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("update-available-banner-dismiss"))
    expect(screen.queryByTestId("update-available-banner")).toBeNull()
    expect(useUpdaterStore.getState().dismissedVersion).toBe("2.52.0")
    expect(useUpdaterStore.getState().status).toBe("dismissed")
  })

  it("便携版发现新版：展示便携版提示并调用 openExternalUrl 打开 GitHub Releases", async () => {
    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.52.0",
      releaseNotes: "便携版更新说明",
      isPortable: true,
    })

    render(<UpdateAvailableBanner />)

    const banner = screen.getByTestId("update-available-banner")
    expect(banner).toHaveAttribute("data-distribution-mode", "portable")
    expect(screen.getByTestId("update-available-banner-action").textContent).toContain("下载便携包")

    fireEvent.click(screen.getByTestId("update-available-banner-action"))
    await waitFor(() => {
      expect(mocks.openExternalUrl).toHaveBeenCalledWith(GITHUB_RELEASES_URL)
    })
    expect(mocks.setActiveView).not.toHaveBeenCalled()
  })

  it("便携版打开外链失败时记录 logger.warn 并弹出 toast.error", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("opener blocked"))
    useUpdaterStore.getState().setAvailableUpdate({
      version: "2.52.0",
      isPortable: true,
    })

    render(<UpdateAvailableBanner />)
    fireEvent.click(screen.getByTestId("update-available-banner-action"))

    await waitFor(() => {
      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        "UpdateAvailableBanner",
        "failed to open GitHub Releases for portable update",
        { error: "opener blocked" },
      )
    })
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining("opener blocked"))
  })

  it("监听 window 的 niko:update-available 事件自动写入 store 并渲染横幅", () => {
    render(<UpdateAvailableBanner />)
    expect(screen.queryByTestId("update-available-banner")).toBeNull()

    // 非法载荷应被忽略
    act(() => {
      window.dispatchEvent(new CustomEvent(UPDATE_AVAILABLE_EVENT, { detail: { version: "   " } }))
    })
    expect(screen.queryByTestId("update-available-banner")).toBeNull()

    act(() => {
      window.dispatchEvent(
        new CustomEvent(UPDATE_AVAILABLE_EVENT, {
          detail: {
            version: "2.53.0",
            releaseNotes: "事件通知更新",
            isPortable: true,
            status: "portable_redirect",
          },
        }),
      )
    })

    const banner = screen.getByTestId("update-available-banner")
    expect(banner).toBeInTheDocument()
    expect(banner).toHaveAttribute("data-distribution-mode", "portable")
    expect(banner.textContent).toContain("2.53.0")
  })
})
