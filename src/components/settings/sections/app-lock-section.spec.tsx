/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import { AppLockSection } from "./app-lock-section"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(),
  lockState: vi.fn(),
  setPassphrase: vi.fn(),
  vaultHasSecret: vi.fn(),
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

vi.mock("@/lib/app-lock/lock-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/app-lock/lock-client")>()
  return {
    ...actual,
    lockState: () => mocks.lockState(),
    setPassphrase: (passphrase: string, currentPassphrase?: string) =>
      mocks.setPassphrase(passphrase, currentPassphrase),
    vaultHasSecret: (key: string) => mocks.vaultHasSecret(key),
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isTauri.mockReturnValue(true)
  mocks.lockState.mockResolvedValue("not_configured")
  mocks.setPassphrase.mockResolvedValue("unlocked")
  mocks.vaultHasSecret.mockResolvedValue(true)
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

  it("解锁态查询 vaultHasSecret 并展示密钥库托管状态（含空态与异常降级）", async () => {
    mocks.lockState.mockResolvedValueOnce("unlocked")
    mocks.vaultHasSecret.mockResolvedValueOnce(true)
    const { unmount } = render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-vault-status")).toHaveTextContent("vaultProtected")
    })
    expect(mocks.vaultHasSecret).toHaveBeenCalledWith("llm_api_key")
    unmount()

    mocks.lockState.mockResolvedValueOnce("unlocked")
    mocks.vaultHasSecret.mockResolvedValueOnce(false)
    const second = render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-vault-status")).toHaveTextContent("vaultEmpty")
    })
    second.unmount()

    mocks.lockState.mockResolvedValueOnce("unlocked")
    mocks.vaultHasSecret.mockRejectedValueOnce(new Error("vault unavailable"))
    render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-status")).toHaveTextContent("statusUnlocked")
    })
    expect(screen.queryByTestId("app-lock-vault-status")).toBeNull()
  })
})
