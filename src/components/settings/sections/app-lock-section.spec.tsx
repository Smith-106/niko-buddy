/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import { AppLockSection } from "./app-lock-section"
import { APP_LOCK_NOW_EVENT, notifyAppLockStateChanged } from "@/lib/app-lock-idle"
import { useWikiStore } from "@/stores/wiki-store"

const APP_LOCK_IDLE_STORAGE_KEY = "niko.appLock.idleMinutes"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(),
  lockState: vi.fn(),
  setPassphrase: vi.fn(),
  invokeTyped: vi.fn(),
  t: vi.fn((key: string) => key),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri(),
  }
})

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: (...args: unknown[]) => mocks.invokeTyped(...args),
}))

vi.mock("@/lib/app-lock/lock-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/app-lock/lock-client")>()
  return {
    ...actual,
    lockState: () => mocks.lockState(),
    setPassphrase: (passphrase: string, currentPassphrase?: string) =>
      mocks.setPassphrase(passphrase, currentPassphrase),
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  useWikiStore.setState({ providerConfigs: {} })
  mocks.isTauri.mockReturnValue(true)
  mocks.lockState.mockResolvedValue("not_configured")
  mocks.setPassphrase.mockResolvedValue("unlocked")
  mocks.invokeTyped.mockResolvedValue(true)
})

afterEach(() => {
  cleanup()
})

describe("AppLockSection", () => {
  it("non-Tauri 环境提示仅桌面端可用", () => {
    mocks.isTauri.mockReturnValue(false)
    render(<AppLockSection />)
    expect(screen.getByTestId("app-lock-desktop-only")).toBeInTheDocument()
    expect(mocks.lockState).not.toHaveBeenCalled()
  })

  it("未配置状态允许初次设置口令并清空输入框", async () => {
    render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-status")).toHaveTextContent(
        "settings.sections.dataManagement.appLock.statusNotConfigured",
      )
    })

    fireEvent.change(screen.getByTestId("app-lock-new-input"), { target: { value: "secret-pass" } })
    fireEvent.change(screen.getByTestId("app-lock-confirm-input"), { target: { value: "secret-pass" } })
    fireEvent.click(screen.getByTestId("app-lock-section-submit"))

    await waitFor(() => {
      expect(mocks.setPassphrase).toHaveBeenCalledWith("secret-pass", undefined)
    })
    expect(screen.getByTestId("app-lock-section-feedback")).toHaveAttribute("data-status", "ok")
    expect((screen.getByTestId("app-lock-new-input") as HTMLInputElement).value).toBe("")
  })

  it("已锁定时要求提供 currentPassphrase 并转发轮换请求", async () => {
    mocks.lockState.mockResolvedValue("locked")
    render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-status")).toHaveTextContent(
        "settings.sections.dataManagement.appLock.statusLocked",
      )
    })

    // 缺少当前口令时阻断
    fireEvent.change(screen.getByTestId("app-lock-new-input"), { target: { value: "new-secret" } })
    fireEvent.change(screen.getByTestId("app-lock-confirm-input"), { target: { value: "new-secret" } })
    fireEvent.click(screen.getByTestId("app-lock-section-submit"))
    expect(mocks.setPassphrase).not.toHaveBeenCalled()
    expect(screen.getByTestId("app-lock-section-feedback")).toHaveTextContent("currentRequiredError")

    // 填写当前口令后提交
    fireEvent.change(screen.getByTestId("app-lock-current-input"), { target: { value: "old-secret" } })
    fireEvent.click(screen.getByTestId("app-lock-section-submit"))

    await waitFor(() => {
      expect(mocks.setPassphrase).toHaveBeenCalledWith("new-secret", "old-secret")
    })
  })

  it("校验口令过短、确认不一致、IPC 失败与重试恢复", async () => {
    mocks.lockState.mockRejectedValueOnce(new Error("ipc down"))
    render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-retry")).toBeInTheDocument()
    })

    mocks.lockState.mockResolvedValueOnce("unlocked")
    fireEvent.click(screen.getByTestId("app-lock-section-retry"))
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-status")).toHaveTextContent(
        "settings.sections.dataManagement.appLock.statusUnlocked",
      )
    })

    // 过短
    fireEvent.change(screen.getByTestId("app-lock-new-input"), { target: { value: "abc" } })
    fireEvent.change(screen.getByTestId("app-lock-confirm-input"), { target: { value: "abc" } })
    fireEvent.click(screen.getByTestId("app-lock-section-submit"))
    expect(screen.getByTestId("app-lock-section-feedback")).toHaveTextContent("tooShortError")

    // 不一致
    fireEvent.change(screen.getByTestId("app-lock-new-input"), { target: { value: "valid-secret" } })
    fireEvent.change(screen.getByTestId("app-lock-confirm-input"), { target: { value: "other-secret" } })
    fireEvent.click(screen.getByTestId("app-lock-section-submit"))
    expect(screen.getByTestId("app-lock-section-feedback")).toHaveTextContent("mismatchError")

    // IPC 失败展示错误提示
    mocks.setPassphrase.mockRejectedValueOnce(new Error("wrong current passphrase"))
    fireEvent.change(screen.getByTestId("app-lock-confirm-input"), { target: { value: "valid-secret" } })
    fireEvent.click(screen.getByTestId("app-lock-section-submit"))
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-feedback")).toHaveAttribute("data-status", "error")
    })
  })

  it("解锁态查询 vault_has_any_llm_key 并展示密钥库托管状态（含自定义 provider 探针、空态与异常降级）", async () => {
    mocks.lockState.mockResolvedValueOnce("unlocked")
    mocks.invokeTyped.mockResolvedValueOnce(true)
    const { unmount } = render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-vault-status")).toHaveTextContent("vaultProtected")
    })
    expect(mocks.invokeTyped).toHaveBeenCalledWith("vault_has_any_llm_key")
    unmount()

    useWikiStore.setState({
      providerConfigs: {
        openai: { apiKey: "" },
        "custom-deepseek": { apiKey: "" },
      },
    })
    mocks.lockState.mockResolvedValueOnce("unlocked")
    mocks.invokeTyped.mockResolvedValueOnce(false)
    mocks.invokeTyped.mockResolvedValueOnce(false)
    const second = render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-vault-status")).toHaveTextContent("vaultEmpty")
    })
    expect(mocks.invokeTyped).toHaveBeenCalledWith("vault_has_any_llm_key", {
      extraKeys: ["llm-key:providerConfigs:custom-deepseek.apiKey"],
    })
    expect(mocks.invokeTyped).toHaveBeenLastCalledWith("vault_has_secret", {
      key: "llm-key:embeddingConfig:apiKey",
    })
    second.unmount()

    mocks.lockState.mockResolvedValueOnce("unlocked")
    mocks.invokeTyped.mockRejectedValueOnce(new Error("vault unavailable"))
    render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-status")).toHaveTextContent("statusUnlocked")
    })
    expect(screen.queryByTestId("app-lock-vault-status")).toBeNull()
  })

  it("仅解锁态渲染「立即锁屏」按钮与「闲置自动锁屏」下拉框并正确联动", async () => {
    mocks.lockState.mockResolvedValueOnce("not_configured")
    const first = render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-status")).toHaveTextContent("statusNotConfigured")
    })
    expect(screen.queryByTestId("app-lock-unlocked-controls")).toBeNull()
    first.unmount()

    mocks.lockState.mockResolvedValueOnce("unlocked")
    render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-unlocked-controls")).toBeInTheDocument()
    })

    const select = screen.getByTestId("app-lock-idle-select") as HTMLSelectElement
    expect(select.value).toBe("0")
    fireEvent.change(select, { target: { value: "15" } })
    expect(select.value).toBe("15")
    expect(localStorage.getItem(APP_LOCK_IDLE_STORAGE_KEY)).toBe("15")

    const onLockNow = vi.fn()
    window.addEventListener(APP_LOCK_NOW_EVENT, onLockNow)
    fireEvent.click(screen.getByTestId("app-lock-lock-now"))
    expect(onLockNow).toHaveBeenCalledTimes(1)
    window.removeEventListener(APP_LOCK_NOW_EVENT, onLockNow)
  })

  it("P2: 监听 APP_LOCK_STATE_CHANGED_EVENT 切换为 unlocked 时自动重新探测凭据库密钥状态", async () => {
    mocks.lockState.mockResolvedValueOnce("locked")
    render(<AppLockSection />)

    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-status")).toHaveTextContent("statusLocked")
    })
    // 锁定状态下尚未探测凭据库
    expect(mocks.invokeTyped).not.toHaveBeenCalled()
    expect(screen.queryByTestId("app-lock-vault-status")).toBeNull()

    mocks.invokeTyped.mockResolvedValueOnce(true)
    notifyAppLockStateChanged("unlocked")

    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-status")).toHaveTextContent("statusUnlocked")
      expect(screen.getByTestId("app-lock-vault-status")).toHaveTextContent("vaultProtected")
    })
    expect(mocks.invokeTyped).toHaveBeenCalledWith("vault_has_any_llm_key")
  })
})
