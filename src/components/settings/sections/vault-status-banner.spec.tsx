// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react"
import { VaultStatusBanner } from "./vault-status-banner"
import * as credHelpers from "@/lib/credential-ref-helpers"
import { toast } from "@/lib/toast"

const projectStoreMocks = vi.hoisted(() => ({
  migrateAllSecretsToVault: vi.fn(),
}))

vi.mock("@/lib/project-store", () => ({
  migrateAllSecretsToVault: projectStoreMocks.migrateAllSecretsToVault,
}))

vi.mock("@/lib/toast", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
  },
}))

describe("VaultStatusBanner (D4.1)", () => {
  beforeEach(() => {
    credHelpers.clearVaultDegradationState()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it("renders nothing when OS keyring is healthy", () => {
    const { container } = render(<VaultStatusBanner />)
    expect(container.firstChild).toBeNull()
  })

  it("renders alert banner on degradation and recovers on retry", async () => {
    vi.spyOn(credHelpers, "getVaultDegradationState").mockReturnValue({
      degraded: true,
      reason: "keyring locked",
      failedKeyCount: 2,
      lastDegradedAt: "2026-12-18T00:00:00.000Z",
    })
    vi.spyOn(credHelpers, "isOsVaultAvailable").mockResolvedValue(true)
    const retryMigrate = vi.fn(async () => {})

    render(<VaultStatusBanner onRetryMigrate={retryMigrate} />)
    expect(screen.getByTestId("vault-degradation-banner")).toBeTruthy()
    expect(screen.getByText(/keyring locked/)).toBeTruthy()

    fireEvent.click(screen.getByTestId("vault-degradation-retry-btn"))
    await waitFor(() => {
      expect(retryMigrate).toHaveBeenCalledTimes(1)
    })
  })

  it("shows info toast when OS vault is still unavailable and error toast when retryMigrate throws", async () => {
    vi.spyOn(credHelpers, "getVaultDegradationState").mockReturnValue({
      degraded: true,
      reason: "",
      failedKeyCount: 1,
      lastDegradedAt: "2026-12-18T00:00:00.000Z",
    })
    const availSpy = vi.spyOn(credHelpers, "isOsVaultAvailable").mockResolvedValueOnce(false)
    const retryMigrate = vi.fn().mockRejectedValue(new Error("migration failed"))

    render(<VaultStatusBanner onRetryMigrate={retryMigrate} />)
    fireEvent.click(screen.getByTestId("vault-degradation-retry-btn"))
    await waitFor(() => {
      expect(toast.info).toHaveBeenCalled()
    })
    expect(retryMigrate).not.toHaveBeenCalled()

    availSpy.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("vault-degradation-retry-btn"))
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled()
    })
  })

  it("uses default migrateAllSecretsToVault path covering unavailable, partial failure, and recovery", async () => {
    let listener: ((s: credHelpers.VaultDegradationState) => void) | null = null
    let currentState: credHelpers.VaultDegradationState = {
      degraded: true,
      reason: "os keychain locked",
      failedKeyCount: 2,
      lastDegradedAt: "2026-12-18T00:00:00.000Z",
    }
    vi.spyOn(credHelpers, "getVaultDegradationState").mockImplementation(() => currentState)
    vi.spyOn(credHelpers, "subscribeVaultDegradation").mockImplementation((cb) => {
      listener = cb
      return () => {
        listener = null
      }
    })
    vi.spyOn(credHelpers, "clearVaultDegradationState").mockImplementation(() => {
      currentState = { degraded: false, reason: "", failedKeyCount: 0, lastDegradedAt: null }
      listener?.(currentState)
    })
    vi.spyOn(credHelpers, "isOsVaultAvailable").mockResolvedValue(true)

    render(<VaultStatusBanner />)
    expect(screen.getByTestId("vault-degradation-banner")).toBeTruthy()

    // 1. report.vaultAvailable === false
    projectStoreMocks.migrateAllSecretsToVault.mockResolvedValueOnce({
      vaultAvailable: false,
      migratedCount: 0,
      failedCount: 0,
    })
    fireEvent.click(screen.getByTestId("vault-degradation-retry-btn"))
    await waitFor(() => {
      expect(toast.info).toHaveBeenCalled()
    })

    // 2. reportedFailures > 0
    projectStoreMocks.migrateAllSecretsToVault.mockResolvedValueOnce({
      vaultAvailable: true,
      migratedCount: 0,
      failedCount: 1,
    })
    fireEvent.click(screen.getByTestId("vault-degradation-retry-btn"))
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled()
    })

    // 3. full recovery
    projectStoreMocks.migrateAllSecretsToVault.mockResolvedValueOnce({
      vaultAvailable: true,
      migratedCount: 1,
      failedCount: 0,
    })
    fireEvent.click(screen.getByTestId("vault-degradation-retry-btn"))
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalled()
      expect(screen.queryByTestId("vault-degradation-banner")).toBeNull()
    })
  })
})
