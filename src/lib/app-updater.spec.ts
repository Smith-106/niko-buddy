import { afterEach, describe, expect, it, vi } from "vitest"
import {
  GITHUB_RELEASES_URL,
  UPDATE_AVAILABLE_EVENT,
  isNormalUpdaterExit,
  isPortableRuntime,
  runAppUpdateFlow,
  checkForAppUpdate,
  type UpdateAvailableEventDetail,
} from "./app-updater"
import { isTauri } from "@/lib/platform"
import { check } from "@tauri-apps/plugin-updater"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { openExternalUrl } from "@/lib/open-external-url"
import { requestConfirm } from "@/lib/confirm-dialog"
import { toast } from "@/lib/toast"
import { getRustAirGapMode, setRustAirGapMode } from "@/lib/tauri-fetch"
import { isLocalAirGapEnabled } from "@/lib/privacy-consent"
import { useWikiStore } from "@/stores/wiki-store"

vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    getRustAirGapMode: vi.fn(async () => false),
    setRustAirGapMode: vi.fn(async (enabled: boolean) => enabled),
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: vi.fn(),
  }
})
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }))
vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({ invokeTyped: vi.fn() }))
vi.mock("@/lib/open-external-url", () => ({ openExternalUrl: vi.fn() }))
vi.mock("@/lib/confirm-dialog", () => ({ requestConfirm: vi.fn() }))
vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}))

function createBindings() {
  return {
    isTauri: true,
    check: vi.fn(),
    confirm: vi.fn(),
    message: vi.fn(),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
  }
}

describe("isNormalUpdaterExit", () => {
  it("recognizes only explicit exit-0 / normal restart messages case-insensitively", () => {
    expect(isNormalUpdaterExit("Process Exited With Code 0")).toBe(true)
    expect(isNormalUpdaterExit("IPC channel closed during shutdown")).toBe(true)
    expect(isNormalUpdaterExit("Application is exiting now")).toBe(true)
    expect(isNormalUpdaterExit("Restarting for update...")).toBe(true)
  })

  it("rejects non-zero or ambiguous process exits alongside generic IO, network, or signature errors", () => {
    expect(isNormalUpdaterExit("installer process exited with code 1")).toBe(false)
    expect(isNormalUpdaterExit("child process exited")).toBe(false)
    expect(isNormalUpdaterExit("process exited unexpectedly")).toBe(false)
    expect(isNormalUpdaterExit("connection closed unexpectedly")).toBe(false)
    expect(isNormalUpdaterExit("socket disconnected")).toBe(false)
    expect(isNormalUpdaterExit("signature mismatch")).toBe(false)
    expect(isNormalUpdaterExit("")).toBe(false)
  })
})

describe("isPortableRuntime", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.mocked(isTauri).mockReset()
    vi.mocked(invokeTyped).mockReset()
  })

  it("returns false immediately outside Tauri without calling IPC", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    await expect(isPortableRuntime()).resolves.toBe(false)
    expect(invokeTyped).not.toHaveBeenCalled()
  })

  it("returns true when get_app_runtime_info reports is_portable or portable distribution_mode", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invokeTyped).mockResolvedValueOnce({
      is_portable: true,
      distribution_mode: "portable",
      version_info_path: "D:/portable/version-info.json",
    } as never)
    await expect(isPortableRuntime()).resolves.toBe(true)
    expect(invokeTyped).toHaveBeenCalledWith("get_app_runtime_info")

    vi.mocked(invokeTyped).mockResolvedValueOnce({
      is_portable: false,
      distribution_mode: "portable",
      version_info_path: null,
    } as never)
    await expect(isPortableRuntime()).resolves.toBe(true)
  })

  it("returns false for installed runtime and degrades safely on IPC errors", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invokeTyped).mockResolvedValueOnce({
      is_portable: false,
      distribution_mode: "installed",
      version_info_path: null,
    } as never)
    await expect(isPortableRuntime()).resolves.toBe(false)

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.mocked(invokeTyped).mockRejectedValueOnce(new Error("ipc timeout"))
    await expect(isPortableRuntime()).resolves.toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("get_app_runtime_info failed"))
    warnSpy.mockRestore()
  })
})

describe("runAppUpdateFlow", () => {
  it("does not prompt during silent startup checks when an update is available", async () => {
    const bindings = createBindings()
    bindings.check.mockResolvedValue({
      version: "2.2.29",
      body: "update notes",
    })

    const result = await runAppUpdateFlow(bindings, { mode: "silent" })

    expect(result).toEqual({
      status: "update_available",
      prompted: false,
      version: "2.2.29",
      releaseNotes: "update notes",
    })
    expect(bindings.confirm).not.toHaveBeenCalled()
    expect(bindings.message).not.toHaveBeenCalled()
  })

  it("blocks download/install and returns portable_redirect in silent mode for portable runtime", async () => {
    const bindings = createBindings()
    const download = vi.fn()
    const install = vi.fn()
    bindings.check.mockResolvedValue({
      version: "2.52.0",
      body: "portable release notes",
      download,
      install,
    })

    const result = await runAppUpdateFlow(bindings, {
      mode: "silent",
      isPortable: async () => true,
    })

    expect(result).toEqual({
      status: "portable_redirect",
      prompted: false,
      version: "2.52.0",
      releaseNotes: "portable release notes",
    })
    expect(download).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
    expect(bindings.confirm).not.toHaveBeenCalled()
    expect(bindings.message).not.toHaveBeenCalled()
  })

  it("prompts and opens GitHub Releases in interactive mode for portable runtime without downloading", async () => {
    const bindings = createBindings()
    const download = vi.fn()
    const install = vi.fn()
    bindings.check.mockResolvedValue({
      version: "2.52.0",
      body: "portable notes",
      download,
      install,
    })
    bindings.confirm.mockResolvedValueOnce(true)

    const result = await runAppUpdateFlow(bindings, {
      mode: "interactive",
      isPortable: async () => true,
    })

    expect(result).toEqual({
      status: "portable_redirect",
      prompted: true,
      version: "2.52.0",
      releaseNotes: "portable notes",
    })
    expect(download).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
    expect(bindings.confirm).toHaveBeenCalledWith(
      expect.stringContaining(GITHUB_RELEASES_URL),
      expect.objectContaining({ kind: "info" }),
    )
    expect(bindings.openExternalUrl).toHaveBeenCalledWith(GITHUB_RELEASES_URL)
  })

  it("handles declined portable prompt and openExternalUrl failures safely", async () => {
    const bindings = createBindings()
    bindings.check.mockResolvedValue({
      version: "2.52.0",
      body: "",
      download: vi.fn(),
      install: vi.fn(),
    })
    bindings.confirm.mockResolvedValueOnce(false)

    const declinedRes = await runAppUpdateFlow(bindings, {
      mode: "interactive",
      isPortable: async () => true,
    })
    expect(declinedRes.status).toBe("portable_redirect")
    expect(bindings.openExternalUrl).not.toHaveBeenCalled()

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    bindings.confirm.mockResolvedValueOnce(true)
    bindings.openExternalUrl.mockRejectedValueOnce(new Error("opener unavailable"))
    const failedOpenRes = await runAppUpdateFlow(bindings, {
      mode: "interactive",
      isPortable: async () => true,
    })
    expect(failedOpenRes.status).toBe("portable_redirect")
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("failed to open portable releases URL"))
    warnSpy.mockRestore()
  })

  it("degrades safely to installed mode if isPortable detector throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const bindings = createBindings()
    bindings.check.mockResolvedValue({
      version: "2.52.0",
      body: "notes",
    })

    const result = await runAppUpdateFlow(bindings, {
      mode: "silent",
      isPortable: async () => {
        throw new Error("detector failed")
      },
    })

    expect(result).toEqual({
      status: "update_available",
      prompted: false,
      version: "2.52.0",
      releaseNotes: "notes",
    })
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("portable runtime check failed"))
    warnSpy.mockRestore()
  })

  it("prompts in interactive mode and stops when the user declines the update", async () => {
    const bindings = createBindings()
    bindings.check.mockResolvedValue({
      version: "2.2.29",
      body: "update notes",
    })
    bindings.confirm.mockResolvedValue(false)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({
      status: "declined",
      prompted: true,
      version: "2.2.29",
    })
    expect(bindings.confirm).toHaveBeenCalledTimes(1)
    expect(bindings.message).not.toHaveBeenCalled()
  })

  it("never calls dialog APIs during silent startup checks even when an update exists", async () => {
    const bindings = createBindings()
    bindings.check.mockResolvedValue({
      version: "2.2.29",
      body: "update notes",
    })

    await runAppUpdateFlow(bindings, { mode: "silent" })

    expect(bindings.confirm).not.toHaveBeenCalled()
    expect(bindings.message).not.toHaveBeenCalled()
  })
})

describe("runAppUpdateFlow — full-coverage extensions", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.mocked(isTauri).mockReset()
    vi.mocked(check).mockReset()
    vi.mocked(requestConfirm).mockReset()
    vi.mocked(toast.error).mockReset()
    vi.mocked(toast.warning).mockReset()
    vi.mocked(toast.info).mockReset()
  })

  it("returns no_update immediately when not running in Tauri", async () => {
    const bindings = createBindings()
    bindings.isTauri = false

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "no_update", prompted: false })
    expect(bindings.check).not.toHaveBeenCalled()
  })

  it("returns no_update when the check finds nothing", async () => {
    const bindings = createBindings()
    bindings.check.mockResolvedValue(null)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "no_update", prompted: false })
  })

  it("downloads and reports downloaded when the user defers installation", async () => {
    const bindings = createBindings()
    const update = {
      version: "2.2.29",
      body: "  ",
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn(),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    bindings.message.mockResolvedValue(undefined)

    const events: string[] = []
    const result = await runAppUpdateFlow(bindings, {
      onStatus: (ev) => events.push(ev.phase),
    })

    expect(result).toEqual({ status: "downloaded", prompted: true, version: "2.2.29" })
    expect(update.download).toHaveBeenCalled()
    expect(update.install).not.toHaveBeenCalled()
    expect(bindings.message).not.toHaveBeenCalled()
    expect(events).toEqual(["downloading", "downloaded"])
  })

  it("installs and reports installed when the user confirms installation", async () => {
    const bindings = createBindings()
    const update = {
      version: "2.2.29",
      body: undefined,
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockResolvedValue(undefined),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValue(true)
    bindings.message.mockResolvedValue(undefined)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "installed", prompted: true, version: "2.2.29" })
    expect(update.install).toHaveBeenCalled()
  })

  it("reports a download failure and declines when download rejects with an Error", async () => {
    const bindings = createBindings()
    const update = {
      version: "2.2.29",
      body: null,
      download: vi.fn().mockRejectedValue(new Error("disk full")),
      install: vi.fn(),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValueOnce(true)
    bindings.message.mockResolvedValue(undefined)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "declined", prompted: true, version: "2.2.29" })
    expect(bindings.message).toHaveBeenCalledWith(
      expect.stringContaining("下载更新失败：disk full"),
      expect.anything(),
    )
  })

  it("reports a download failure when download rejects with a non-Error value", async () => {
    const bindings = createBindings()
    const update = {
      version: "2.2.29",
      body: "",
      download: vi.fn().mockRejectedValue("raw failure"),
      install: vi.fn(),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValueOnce(true)
    bindings.message.mockResolvedValue(undefined)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "declined", prompted: true, version: "2.2.29" })
    expect(bindings.message).toHaveBeenCalledWith(
      expect.stringContaining("下载更新失败：raw failure"),
      expect.anything(),
    )
  })

  it("treats a process-exit install error as a successful install", async () => {
    const bindings = createBindings()
    const update = {
      version: "2.2.29",
      body: "",
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockRejectedValue(new Error("process exited with code 0")),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValue(true)
    bindings.message.mockResolvedValue(undefined)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "installed", prompted: true, version: "2.2.29" })
  })

  it("does NOT misclassify generic network closed/disconnected install errors as installed", async () => {
    const bindings = createBindings()
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const update = {
      version: "2.2.29",
      body: "",
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockRejectedValue(new Error("connection closed unexpectedly")),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValue(true)
    bindings.message.mockResolvedValue(undefined)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "downloaded", prompted: true, version: "2.2.29" })
    expect(bindings.message).toHaveBeenCalledWith(
      expect.stringContaining("安装更新失败：connection closed unexpectedly"),
      expect.anything(),
    )
    errorSpy.mockRestore()
  })

  it("reports a real install failure and returns downloaded", async () => {
    const bindings = createBindings()
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const update = {
      version: "2.2.29",
      body: "",
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockRejectedValue(new Error("signature mismatch")),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValue(true)
    bindings.message.mockResolvedValue(undefined)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "downloaded", prompted: true, version: "2.2.29" })
    expect(bindings.message).toHaveBeenCalledWith(
      expect.stringContaining("安装更新失败：signature mismatch"),
      expect.anything(),
    )
    expect(errorSpy).toHaveBeenCalled()
  })

  it("reports an install failure when install rejects with a non-Error value", async () => {
    const bindings = createBindings()
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const update = {
      version: "2.2.29",
      body: "",
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockRejectedValue("boom string"),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValue(true)
    bindings.message.mockResolvedValue(undefined)

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "downloaded", prompted: true, version: "2.2.29" })
    expect(bindings.message).toHaveBeenCalledWith(
      expect.stringContaining("安装更新失败：boom string"),
      expect.anything(),
    )
    errorSpy.mockRestore()
  })

  it("swallows a failing error dialog after an install failure", async () => {
    const bindings = createBindings()
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const update = {
      version: "2.2.29",
      body: "",
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockRejectedValue(new Error("bad")),
    }
    bindings.check.mockResolvedValue(update)
    bindings.confirm.mockResolvedValue(true)
    bindings.message.mockRejectedValueOnce(new Error("dialog closed"))

    const result = await runAppUpdateFlow(bindings)

    expect(result).toEqual({ status: "downloaded", prompted: true, version: "2.2.29" })
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("failed to display install failure dialog"))
    errorSpy.mockRestore()
  })
})

describe("checkForAppUpdate — full-coverage extensions", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.mocked(isTauri).mockReset()
    vi.mocked(check).mockReset()
    vi.mocked(invokeTyped).mockReset()
    vi.mocked(openExternalUrl).mockReset()
    vi.mocked(requestConfirm).mockReset()
    vi.mocked(toast.error).mockReset()
    vi.mocked(toast.warning).mockReset()
    vi.mocked(toast.info).mockReset()
  })

  it("returns null when not running in Tauri", async () => {
    vi.mocked(isTauri).mockReturnValue(false)

    const result = await checkForAppUpdate()

    expect(result).toBeNull()
    expect(check).not.toHaveBeenCalled()
  })

  it("returns result, calls onResult, and dispatches niko:update-available event in silent mode", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invokeTyped).mockResolvedValue({
      is_portable: false,
      distribution_mode: "installed",
      version_info_path: null,
    } as never)
    vi.mocked(check).mockResolvedValue({ version: "2.52.0", body: "  release highlights  " } as never)

    const onResult = vi.fn()
    const received: UpdateAvailableEventDetail[] = []
    const originalWindow = globalThis.window
    const dispatchEvent = vi.fn((ev: Event) => {
      received.push((ev as CustomEvent<UpdateAvailableEventDetail>).detail)
      return true
    })
    Object.defineProperty(globalThis, "window", {
      value: { dispatchEvent },
      configurable: true,
    })

    try {
      const result = await checkForAppUpdate({ mode: "silent", onResult })

      expect(result).toEqual({
        status: "update_available",
        prompted: false,
        version: "2.52.0",
        releaseNotes: "  release highlights  ",
      })
      expect(onResult).toHaveBeenCalledWith(result)
      expect(dispatchEvent).toHaveBeenCalledTimes(1)
      expect(dispatchEvent.mock.calls[0][0].type).toBe(UPDATE_AVAILABLE_EVENT)
      expect(received).toEqual([
        {
          version: "2.52.0",
          releaseNotes: "release highlights",
          isPortable: false,
          status: "update_available",
        },
      ])
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
      })
    }
  })

  it("returns portable_redirect and dispatches portable event in silent mode when portable runtime is detected", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invokeTyped).mockResolvedValue({
      is_portable: true,
      distribution_mode: "portable",
      version_info_path: "C:/portable/version-info.json",
    } as never)
    vi.mocked(check).mockResolvedValue({
      version: "2.52.0",
      body: "portable fix",
      download: vi.fn(),
      install: vi.fn(),
    } as never)

    const received: UpdateAvailableEventDetail[] = []
    const originalWindow = globalThis.window
    const dispatchEvent = vi.fn((ev: Event) => {
      received.push((ev as CustomEvent<UpdateAvailableEventDetail>).detail)
      return true
    })
    Object.defineProperty(globalThis, "window", {
      value: { dispatchEvent },
      configurable: true,
    })

    try {
      const result = await checkForAppUpdate({ mode: "silent" })
      expect(result).toEqual({
        status: "portable_redirect",
        prompted: false,
        version: "2.52.0",
        releaseNotes: "portable fix",
      })
      expect(received).toEqual([
        {
          version: "2.52.0",
          releaseNotes: "portable fix",
          isPortable: true,
          status: "portable_redirect",
        },
      ])
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
      })
    }
  })

  it("runs the update flow with app-themed requestConfirm when running in Tauri", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invokeTyped).mockResolvedValue({
      is_portable: false,
      distribution_mode: "installed",
      version_info_path: null,
    } as never)
    vi.mocked(check).mockResolvedValue({ version: "2.2.29", body: "" } as never)
    vi.mocked(requestConfirm).mockResolvedValue(false)

    const result = await checkForAppUpdate()

    expect(result).toEqual({ status: "declined", prompted: true, version: "2.2.29" })
    expect(check).toHaveBeenCalled()
    expect(requestConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "发现新版本",
        confirmLabel: "立即更新",
        cancelLabel: "稍后再说",
        variant: "default",
      }),
    )
  })

  it("reports download failures via app-themed toast.error instead of native dialog", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invokeTyped).mockResolvedValue({
      is_portable: false,
      distribution_mode: "installed",
      version_info_path: null,
    } as never)
    vi.mocked(check).mockResolvedValue({
      version: "2.2.29",
      body: "",
      download: vi.fn().mockRejectedValue(new Error("timeout")),
      install: vi.fn(),
    } as never)
    vi.mocked(requestConfirm).mockResolvedValueOnce(true)

    await checkForAppUpdate()

    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("下载更新失败：timeout"))
  })

  it("localizes prompts and error notifications when UI locale is en", async () => {
    const { default: i18n } = await import("@/i18n")
    const prevLang = i18n.language
    try {
      await i18n.changeLanguage("en")
      vi.mocked(isTauri).mockReturnValue(true)
      vi.mocked(invokeTyped).mockResolvedValue({
        is_portable: false,
        distribution_mode: "installed",
        version_info_path: null,
      } as never)
      vi.mocked(check).mockResolvedValue({
        version: "2.2.29",
        body: "Bug fixes",
        download: vi.fn().mockRejectedValue(new Error("offline")),
        install: vi.fn(),
      } as never)
      vi.mocked(requestConfirm).mockResolvedValueOnce(true)

      await checkForAppUpdate()

      expect(requestConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Update Available",
          confirmLabel: "Update Now",
          cancelLabel: "Later",
        }),
      )
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Failed to download update: offline"))
      expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/[\u4e00-\u9fff]/))
    } finally {
      await i18n.changeLanguage(prevLang)
    }
  })

  it("logs a warning and returns null when the update check throws", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(check).mockRejectedValue(new Error("network"))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    const result = await checkForAppUpdate()

    expect(result).toBeNull()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("checkForAppUpdate failed"))
    warnSpy.mockRestore()
  })

  it("skips a second concurrent check while one is in flight", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    let resolveCheck: (value: unknown) => void = () => {}
    vi.mocked(check).mockImplementation(
      () => new Promise((resolve) => {
        resolveCheck = resolve
      }) as never,
    )

    const first = checkForAppUpdate()
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1))
    await expect(checkForAppUpdate()).resolves.toBeNull()
    resolveCheck(null)
    await expect(first).resolves.toEqual({ status: "no_update", prompted: false })

    expect(check).toHaveBeenCalledTimes(1)
  })

  it("SEC-P0-1: skips checkForAppUpdate without outbound check when offlineMode or Rust air-gap is active", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(setRustAirGapMode).mockImplementation(async (enabled: boolean) => enabled)
    useWikiStore.getState().setOfflineMode(true)
    try {
      await vi.waitFor(() => expect(isLocalAirGapEnabled()).toBe(true))
      await expect(checkForAppUpdate({ mode: "silent" })).resolves.toBeNull()
      expect(check).not.toHaveBeenCalled()
    } finally {
      useWikiStore.getState().setOfflineMode(false)
      await vi.waitFor(() => expect(isLocalAirGapEnabled()).toBe(false))
    }

    vi.mocked(getRustAirGapMode).mockResolvedValueOnce(true)
    await expect(checkForAppUpdate({ mode: "interactive" })).resolves.toBeNull()
    expect(check).not.toHaveBeenCalled()
  })

  it("#200.2: enforces Rust updater_assert_allowed gate when Tauri IPC bridge is present", async () => {
    const { assertUpdaterNetworkAllowed } = await import("./app-updater")
    const originalWindow = globalThis.window
    Object.defineProperty(globalThis, "window", {
      value: { __TAURI_INTERNALS__: { invoke: vi.fn() } },
      configurable: true,
    })
    try {
      vi.mocked(invokeTyped).mockResolvedValueOnce(undefined as never)
      await expect(assertUpdaterNetworkAllowed(false)).resolves.toBeUndefined()
      expect(invokeTyped).toHaveBeenCalledWith("updater_assert_allowed")

      vi.mocked(invokeTyped).mockRejectedValueOnce(new Error("air-gap blocked by rust"))
      await expect(assertUpdaterNetworkAllowed(false)).rejects.toThrow("air-gap blocked by rust")
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
      })
    }
  })
})
