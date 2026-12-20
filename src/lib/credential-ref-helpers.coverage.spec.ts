import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => {
  const state = { tauri: true, vaultAvailable: true }
  return {
    state,
    invoke: vi.fn(),
  }
})

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return { ...actual, isTauri: () => mocks.state.tauri }
})

import { encryptString } from "./crypto"
import {
  clearVaultDegradationState,
  getVaultDegradationState,
  resolveApiKeysInObject,
  sealApiKeysInObject,
  subscribeVaultDegradation,
} from "./credential-ref-helpers"

describe("credential-ref-helpers degradation & revocation branches", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.state.tauri = true
    mocks.state.vaultAvailable = true
    clearVaultDegradationState()
  })

  it("notifies degradation listeners, tolerates throwing listeners, and resets state on clear", async () => {
    // No-op clear when not degraded
    clearVaultDegradationState()
    expect(getVaultDegradationState().degraded).toBe(false)

    const seen: boolean[] = []
    const unsubGood = subscribeVaultDegradation((s) => seen.push(s.degraded))
    const unsubBad = subscribeVaultDegradation(() => {
      throw new Error("listener exploded")
    })

    // Tauri active but vault_status returns false -> triggers enc::v2 fallback + degradation event
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "vault_status") return false
      if (cmd === "get_device_fingerprint_cmd") return "a".repeat(64)
      if (cmd === "get_device_key_material_v2_cmd") return "b".repeat(64)
      return null
    })

    const sealed = await sealApiKeysInObject({ apiKey: "sk-test-123" }, "llmConfig")
    expect(typeof sealed.apiKey).toBe("string")
    expect(getVaultDegradationState().degraded).toBe(true)
    expect(seen).toContain(true)

    clearVaultDegradationState()
    expect(getVaultDegradationState().degraded).toBe(false)
    expect(seen[seen.length - 1]).toBe(false)

    unsubGood()
    unsubBad()
  })

  it("throws when vault_delete_secret fails while revoking cleared API key", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "vault_status") return true
      if (cmd === "vault_delete_secret") throw new Error("keyring locked")
      return null
    })
    await expect(
      sealApiKeysInObject({ apiKey: "" }, "llmConfig"),
    ).rejects.toThrow("failed to revoke cleared API key")
  })

  it("records persisted-enc-fallback degradation when resolving encrypted key under Tauri", async () => {
    mocks.state.tauri = false
    const enc = await encryptString("sk-legacy-secret")
    mocks.state.tauri = true
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_device_fingerprint_cmd") return "a".repeat(64)
      if (cmd === "get_device_key_material_v2_cmd") return "b".repeat(64)
      return null
    })
    await resolveApiKeysInObject({ apiKey: enc })
    expect(getVaultDegradationState().degraded).toBe(true)
    expect(getVaultDegradationState().reason).toBe("persisted-enc-fallback")
  })
})
