// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 100% coverage spec for src/components/settings/sections/changelog-section.tsx

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import {
  render,
  screen,
  fireEvent,
  act,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { ChangelogSection } from "./changelog-section"
import type { ChangelogEntry } from "@/lib/changelog"
import { GITHUB_RELEASES_URL } from "@/lib/app-updater"
import { useUpdaterStore } from "@/stores/updater-store"
import { useWikiStore } from "@/stores/wiki-store"
import zhLocale from "@/i18n/zh.json"

function lookupZhLocale(key: string): string | undefined {
  let o: unknown = zhLocale
  for (const p of key.split(".")) {
    if (o == null || typeof o !== "object") return undefined
    o = (o as Record<string, unknown>)[p]
  }
  return typeof o === "string" ? o : undefined
}

// ── hoisted mocks ────────────────────────────────────────────────────────────

/**
 * 结构子集：镜像真实 @tauri-apps/plugin-updater 的 Update 类中
 * changelog-section 实际消费的成员（version/body/download/install）。
 * 真实 Update 还要求 currentVersion/rawJson/downloadAndInstall/close 等，
 * 测试数据无需构造这些成员。
 */
interface MockUpdate {
  version: string
  body?: string
  download?: (onEvent?: (e: { event: string; data: Record<string, unknown> }) => void) => Promise<void>
  install?: () => Promise<void>
}

const mocks = vi.hoisted(() => {
  const langState = { language: "zh" }
  return {
    langState,
    t: vi.fn((key: string, params?: Record<string, unknown>) => {
      const template =
        lookupZhLocale(key) ?? (typeof params?.defaultValue === "string" ? params.defaultValue : key)
      return template.replace(/\{\{(\w+)\}\}/g, (m, k: string) =>
        params && k in params ? String(params[k]) : m,
      )
    }),
    allChangelog: vi.fn<() => ChangelogEntry[]>(() => []),
    isTauri: vi.fn(() => false),
    isPortableRuntime: vi.fn(async () => false),
    openExternalUrl: vi.fn(async (_url: string) => {}),
    formatUpdateErrorMessage: vi.fn((_err: unknown) => "formatted-update-error"),
    checkUpdate: vi.fn<() => Promise<MockUpdate | null>>(async () => null),
    loggerError: vi.fn(),
    loggerInfo: vi.fn(),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t, i18n: mocks.langState }),
}))

vi.mock("@/lib/changelog", () => ({
  allChangelog: mocks.allChangelog,
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: mocks.isTauri,
  }
})

vi.mock("@/lib/app-updater", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/app-updater")>()
  return {
    ...actual,
    isPortableRuntime: mocks.isPortableRuntime,
  }
})

vi.mock("@/lib/open-external-url", () => ({
  openExternalUrl: mocks.openExternalUrl,
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      error: mocks.loggerError,
      info: mocks.loggerInfo,
    },
  }
})

vi.mock("@/lib/update-error-message", () => ({
  formatUpdateErrorMessage: mocks.formatUpdateErrorMessage,
}))

// Intercepts the dynamic import("@tauri-apps/plugin-updater") too.
vi.mock("@tauri-apps/plugin-updater", () => ({
  check: mocks.checkUpdate,
}))

function longHighlights(prefix: string): string[] {
  return Array.from({ length: 7 }, (_, i) => `${prefix} line ${i + 1}`)
}

const ENTRIES = [
  {
    version: __APP_VERSION__, // vite define from package.json
    date: "2026-09-07",
    highlights: { zh: longHighlights("zh"), en: longHighlights("en") },
  },
  {
    version: "2.4.0",
    date: "2026-07-01",
    highlights: { zh: ["zh short"], en: ["en short"] },
  },
  {
    version: "2.3.0",
    date: "2026-06-01",
    highlights: { zh: [], en: [] },
  },
]

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  setupDomGlobals()
  useUpdaterStore.getState().clearUpdate()
  mocks.langState.language = "zh"
  mocks.allChangelog.mockClear()
  mocks.allChangelog.mockReturnValue(ENTRIES)
  mocks.isTauri.mockClear()
  mocks.isTauri.mockReturnValue(false)
  mocks.isPortableRuntime.mockClear()
  mocks.isPortableRuntime.mockResolvedValue(false)
  mocks.openExternalUrl.mockClear()
  mocks.openExternalUrl.mockResolvedValue(undefined)
  mocks.formatUpdateErrorMessage.mockClear()
  mocks.checkUpdate.mockClear()
  mocks.checkUpdate.mockResolvedValue(null)
  mocks.loggerError.mockClear()
  mocks.loggerInfo.mockClear()
})

describe("ChangelogSection", () => {
  it("zh 语言：当前版本徽标 + 收起/展开长条目", () => {
    render(<ChangelogSection />)
    expect(screen.getByText((_, el) => el?.tagName === "SPAN" && el.textContent === `v${__APP_VERSION__}`)).toBeInTheDocument()
    const fingerprint = screen.getByTestId("changelog-build-fingerprint")
    expect(fingerprint.textContent).toContain(`#${__APP_GIT_SHA__}`)
    expect(fingerprint.textContent).toContain("UTC")
    expect(screen.getByText("← 当前版本")).toBeInTheDocument()
    expect(screen.getByText((_, el) => el?.tagName === "SPAN" && el.textContent === "v2.4.0")).toBeInTheDocument()
    // 长条目：默认只显示前 5 条 + 查看更多按钮
    expect(screen.getByText("zh line 1")).toBeInTheDocument()
    expect(screen.queryByText("zh line 6")).not.toBeInTheDocument()
    expect(screen.getByText("查看更多 2 条")).toBeInTheDocument()
    expect(screen.getByText("查看更多 2 条")).toHaveAttribute("aria-expanded", "false")
    expect(screen.getByText("查看更多 2 条").className).toContain("min-h-6")

    fireEvent.click(screen.getByText("查看更多 2 条"))
    expect(screen.getByText("zh line 6")).toBeInTheDocument()
    expect(screen.getByText("zh line 7")).toBeInTheDocument()
    expect(screen.getByText("收起")).toBeInTheDocument()
    expect(screen.getByText("收起")).toHaveAttribute("aria-expanded", "true")

    fireEvent.click(screen.getByText("收起"))
    expect(screen.queryByText("zh line 6")).not.toBeInTheDocument()
    expect(screen.getByText("查看更多 2 条")).toBeInTheDocument()
  })

  it("en 语言渲染英文条目", () => {
    mocks.langState.language = "en"
    render(<ChangelogSection />)
    expect(screen.getByText("en line 1")).toBeInTheDocument()
    expect(screen.getByText("en short")).toBeInTheDocument()
    expect(screen.getByText(`当前版本：v${__APP_VERSION__}`)).toBeInTheDocument()
  })

  it("短条目与空 highlights 无展开按钮", () => {
    render(<ChangelogSection />)
    const buttons = screen
      .queryAllByText(/查看更多|收起/)
      .filter((el) => el.tagName === "BUTTON")
    expect(buttons).toHaveLength(1) // 只有 2.5.0 的长条目有
    expect(screen.getByText("zh short")).toBeInTheDocument()
  })

  it("非 Tauri 环境检查更新 → 桌面版错误提示", async () => {
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("仅桌面版支持自动更新检测")).toBeInTheDocument()
    })
    expect(mocks.checkUpdate).not.toHaveBeenCalled()
  })

  it("Tauri 检查更新：无可用更新 → up-to-date", async () => {
    mocks.isTauri.mockReturnValue(true)
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("当前已是最新版本")).toBeInTheDocument()
    })
    expect(mocks.checkUpdate).toHaveBeenCalled()
  })

  it("Tauri 检查更新：有可用更新（body 有内容）→ 横幅 + 下载按钮", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.checkUpdate.mockResolvedValue({ version: "3.0.0", body: "  Release notes here  " })
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("发现新版本：v3.0.0")).toBeInTheDocument()
    })
    expect(screen.getByText("Release notes here")).toBeInTheDocument()
    expect(screen.getByText("下载更新")).toBeInTheDocument()
  })

  it("Tauri 检查更新：body 为 undefined → 不显示 notes", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.checkUpdate.mockResolvedValue({ version: "3.1.0" })
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("发现新版本：v3.1.0")).toBeInTheDocument()
    })
    expect(screen.queryByText("Release notes here")).not.toBeInTheDocument()
  })

  it("Tauri 检查更新：check 抛错 → 格式化错误提示", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.checkUpdate.mockRejectedValue(new Error("net-down"))
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("formatted-update-error")).toBeInTheDocument()
    })
    expect(mocks.formatUpdateErrorMessage).toHaveBeenCalled()
  })

  it("检查中状态：按钮禁用 + 正在检查... 文案", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.checkUpdate.mockReturnValue(new Promise(() => {}))
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    const checkingBtn = screen.getByText("正在检查...").closest("button") as HTMLButtonElement
    expect(checkingBtn.disabled).toBe(true)
  })

  it("下载更新：Started/Progress/Finished 事件推进进度 → ready 状态", async () => {
    mocks.isTauri.mockReturnValue(true)
    let progressCb: ((e: { event: string; data: Record<string, unknown> }) => void) | undefined
    let resolveDownload: (() => void) | undefined
    mocks.checkUpdate.mockResolvedValue({
      version: "3.2.0",
      body: "b",
      download: vi.fn(async (cb?: (e: { event: string; data: Record<string, unknown> }) => void) => {
        progressCb = cb
        await new Promise<void>((resolve) => {
          resolveDownload = resolve
        })
      }),
      install: vi.fn(async () => {}),
    })
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("下载更新")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("下载更新"))
    await waitFor(() => {
      expect(screen.getByText("正在下载更新...")).toBeInTheDocument()
    })
    expect(screen.getByText("0%")).toBeInTheDocument()

    progressCb?.({ event: "Started", data: { contentLength: 100 } })
    act(() => progressCb?.({ event: "Progress", data: { chunkLength: 50 } }))
    expect(screen.getByText("50%")).toBeInTheDocument()
    act(() => progressCb?.({ event: "Progress", data: { chunkLength: 50 } }))
    // round(100/100*100)=100 → min(100,99)=99
    expect(screen.getByText("99%")).toBeInTheDocument()
    act(() => progressCb?.({ event: "Finished", data: {} }))
    expect(screen.getByText("100%")).toBeInTheDocument()

    resolveDownload?.()
    await waitFor(() => {
      expect(screen.getByText("更新已下载完成！安装时会关闭当前软件，请确保已保存编辑内容。")).toBeInTheDocument()
    })
    expect(screen.getByText("立即安装")).toBeInTheDocument()
  })

  it("下载更新：无 contentLength 时进度 +1 回退", async () => {
    mocks.isTauri.mockReturnValue(true)
    let progressCb: ((e: { event: string; data: Record<string, unknown> }) => void) | undefined
    let resolveDownload: (() => void) | undefined
    mocks.checkUpdate.mockResolvedValue({
      version: "3.3.0",
      body: "b",
      download: vi.fn(async (cb?: (e: { event: string; data: Record<string, unknown> }) => void) => {
        progressCb = cb
        await new Promise<void>((resolve) => {
          resolveDownload = resolve
        })
      }),
      install: vi.fn(async () => {}),
    })
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("下载更新")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("下载更新"))
    await waitFor(() => {
      expect(screen.getByText("正在下载更新...")).toBeInTheDocument()
    })
    act(() => progressCb?.({ event: "Started", data: {} })) // 无 contentLength
    act(() => progressCb?.({ event: "Progress", data: { chunkLength: 10 } }))
    // totalSize=0 → prev+1 = 1
    expect(screen.getByText("1%")).toBeInTheDocument()
    act(() => progressCb?.({ event: "Finished", data: {} }))
    expect(screen.getByText("100%")).toBeInTheDocument()

    resolveDownload?.()
    await waitFor(() => {
      expect(screen.getByText("立即安装")).toBeInTheDocument()
    })
  })

  it("下载更新：download 抛错 → 格式化错误", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.checkUpdate.mockResolvedValue({
      version: "3.4.0",
      body: "b",
      download: vi.fn(async () => {
        throw new Error("dl-fail")
      }),
      install: vi.fn(async () => {}),
    })
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("下载更新")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("下载更新"))
    await waitFor(() => {
      expect(screen.getByText("formatted-update-error")).toBeInTheDocument()
    })
    expect(mocks.formatUpdateErrorMessage).toHaveBeenCalled()
  })

  it("立即安装：install 成功", async () => {
    mocks.isTauri.mockReturnValue(true)
    const install = vi.fn(async () => {})
    mocks.checkUpdate.mockResolvedValue({
      version: "3.5.0",
      body: "b",
      download: vi.fn(async () => {}),
      install,
    })
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("下载更新")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("下载更新"))
    await waitFor(() => {
      expect(screen.getByText("立即安装")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("立即安装"))
    await waitFor(() => {
      expect(install).toHaveBeenCalled()
    })
  })

  it("立即安装：正常重启退出语义不报错且记录 info 日志", async () => {
    mocks.isTauri.mockReturnValue(true)
    const install = vi.fn(async () => {
      throw new Error("process exited with code 0")
    })
    mocks.checkUpdate.mockResolvedValue({
      version: "3.6.0",
      body: "b",
      download: vi.fn(async () => {}),
      install,
    })
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("下载更新")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("下载更新"))
    await waitFor(() => {
      expect(screen.getByText("立即安装")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("立即安装"))
    await waitFor(() => {
      expect(install).toHaveBeenCalled()
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      "changelog-section",
      "updater install triggered expected app exit",
      { detail: "process exited with code 0" },
    )
    expect(mocks.loggerError).not.toHaveBeenCalled()
  })

  it("立即安装：真实安装失败设置 error 状态、显示错误并记录 logger.error（绝不吞错）", async () => {
    mocks.isTauri.mockReturnValue(true)
    const install = vi.fn(async () => {
      throw new Error("signature mismatch")
    })
    mocks.checkUpdate.mockResolvedValue({
      version: "3.6.1",
      body: "b",
      download: vi.fn(async () => {}),
      install,
    })
    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("下载更新")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("下载更新"))
    await waitFor(() => {
      expect(screen.getByText("立即安装")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("立即安装"))
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("安装更新失败：signature mismatch")
    })
    expect(mocks.loggerError).toHaveBeenCalledWith(
      "changelog-section",
      "failed to install downloaded update",
      { error: "signature mismatch" },
    )
  })

  it("便携版发现新版：展示便携版提示与外链按钮，禁止下载与安装，并同步 updater-store", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.isPortableRuntime.mockResolvedValue(true)
    const download = vi.fn(async () => {})
    const install = vi.fn(async () => {})
    mocks.checkUpdate.mockResolvedValue({
      version: "3.7.0",
      body: "便携版更新说明",
      download,
      install,
    })

    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))

    await waitFor(() => {
      expect(screen.getByTestId("changelog-portable-update-notice")).toBeInTheDocument()
    })
    expect(screen.getByTestId("changelog-portable-update-notice").textContent).toContain("v3.7.0")
    expect(screen.getByText("便携版更新说明")).toBeInTheDocument()
    expect(screen.queryByText("下载更新")).not.toBeInTheDocument()
    expect(download).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
    expect(useUpdaterStore.getState().availableVersion).toBe("3.7.0")
    expect(useUpdaterStore.getState().isPortable).toBe(true)

    fireEvent.click(screen.getByTestId("changelog-open-portable-releases"))
    await waitFor(() => {
      expect(mocks.openExternalUrl).toHaveBeenCalledWith(GITHUB_RELEASES_URL)
    })
  })

  it("便携版打开外链失败时显示错误并记录 logger.error；无更新时清空 updater-store", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.isPortableRuntime.mockResolvedValue(true)
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("opener denied"))
    mocks.checkUpdate.mockResolvedValueOnce({
      version: "3.8.0",
      body: "",
      download: vi.fn(),
      install: vi.fn(),
    })

    render(<ChangelogSection />)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByTestId("changelog-open-portable-releases")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("changelog-open-portable-releases"))
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("opener denied")
    })
    expect(mocks.loggerError).toHaveBeenCalledWith(
      "changelog-section",
      "failed to open portable releases page",
      { error: "opener denied" },
    )

    // 再次检查无更新时应清空 store
    mocks.checkUpdate.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByText("检查更新"))
    await waitFor(() => {
      expect(screen.getByText("当前已是最新版本")).toBeInTheDocument()
    })
    expect(useUpdaterStore.getState().availableVersion).toBeNull()
    expect(useUpdaterStore.getState().status).toBe("idle")
  })

  it("SEC-02: blocks update check and download when offline/air-gap mode is enabled", async () => {
    mocks.isTauri.mockReturnValue(true)
    const download = vi.fn(async () => {})
    mocks.checkUpdate.mockResolvedValue({ version: "3.9.0", body: "b", download, install: vi.fn() })

    useWikiStore.setState({ offlineMode: true })
    try {
      render(<ChangelogSection />)
      fireEvent.click(screen.getByText("检查更新"))
      await waitFor(() => {
        expect(mocks.formatUpdateErrorMessage).toHaveBeenCalled()
      })
      expect(mocks.checkUpdate).not.toHaveBeenCalled()

      // Enable online to discover update, then flip offlineMode ON before clicking download
      useWikiStore.setState({ offlineMode: false })
      fireEvent.click(screen.getByText("检查更新"))
      await waitFor(() => {
        expect(screen.getByText("下载更新")).toBeInTheDocument()
      })
      useWikiStore.setState({ offlineMode: true })
      fireEvent.click(screen.getByText("下载更新"))
      await waitFor(() => {
        expect(mocks.formatUpdateErrorMessage).toHaveBeenCalledTimes(2)
      })
      expect(download).not.toHaveBeenCalled()
    } finally {
      useWikiStore.setState({ offlineMode: false })
    }
  })
})
