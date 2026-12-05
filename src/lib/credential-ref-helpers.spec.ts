import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => {
  const vault = new Map<string, string>()
  const state = {
    tauri: false,
    vaultAvailable: true,
    fingerprint: "0".repeat(64),
  }
  const defaultInvoke = async (cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "vault_status":
        return state.vaultAvailable
      case "vault_put_secret": {
        const key = String(args?.key ?? "")
        const secret = String(args?.secret ?? "")
        vault.set(key, secret)
        return `com.nikobuddy.app:${key}`
      }
      case "vault_get_secret": {
        const key = String(args?.key ?? "")
        return vault.get(key) ?? null
      }
      case "vault_delete_secret": {
        const key = String(args?.key ?? "")
        return vault.delete(key)
      }
      case "get_device_fingerprint_cmd":
        return state.fingerprint
      default:
        throw new Error(`Unexpected invoke: ${cmd}`)
    }
  }
  return {
    vault,
    defaultInvoke,
    get tauri() {
      return state.tauri
    },
    set tauri(v: boolean) {
      state.tauri = v
    },
    get vaultAvailable() {
      return state.vaultAvailable
    },
    set vaultAvailable(v: boolean) {
      state.vaultAvailable = v
    },
    invoke: vi.fn(defaultInvoke),
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => mocks.tauri,
  }
})

import { encryptString } from "./crypto"
import {
  buildVaultSecretKey,
  hasUnmigratedSecrets,
  migrateConfigSecrets,
  resolveApiKeysInObject,
  sealApiKeysInObject,
} from "./credential-ref-helpers"

describe("credential-ref-helpers", () => {
  beforeEach(() => {
    mocks.vault.clear()
    mocks.tauri = true
    mocks.vaultAvailable = true
    mocks.invoke.mockReset()
    mocks.invoke.mockImplementation(mocks.defaultInvoke)
  })

  it("buildVaultSecretKey sanitizes segments under llm-key: prefix", () => {
    expect(buildVaultSecretKey("llmConfig", "apiKey")).toBe("llm-key:llmConfig:apiKey")
    expect(buildVaultSecretKey("projectRerank/1", "nested\\apiKey")).toBe(
      "llm-key:projectRerank_1:nested_apiKey",
    )
  })

  it("stores secrets in OS vault and strips plaintext when sealing + resolves back", async () => {
    const sealed = await sealApiKeysInObject(
      {
        provider: "openai",
        apiKey: "sk-live-secret-999",
        nested: [{ api_key: "sk-nested-1" }, { plain: "keep" }],
        emptyApiKey: "",
      },
      "llmConfig",
    )

    expect(sealed.apiKey).toBe("vault::llm-key:llmConfig:apiKey")
    expect(JSON.stringify(sealed)).not.toContain("sk-live-secret-999")
    expect(JSON.stringify(sealed)).not.toContain("sk-nested-1")
    expect(sealed.nested[0].api_key).toBe("vault::llm-key:llmConfig:nested.0.api_key")
    expect(sealed.emptyApiKey).toBe("")
    expect(mocks.vault.get("llm-key:llmConfig:apiKey")).toBe("sk-live-secret-999")

    const resolved = await resolveApiKeysInObject(sealed)
    expect(resolved.apiKey).toBe("sk-live-secret-999")
    expect(resolved.nested[0].api_key).toBe("sk-nested-1")
  })

  it("cleans up cleared secret key when apiKey is set to empty string", async () => {
    mocks.vault.set("llm-key:llmConfig:apiKey", "old-secret")
    await sealApiKeysInObject({ apiKey: "" }, "llmConfig")
    expect(mocks.vault.has("llm-key:llmConfig:apiKey")).toBe(false)
  })

  it("falls back cleanly to enc::v1:: when OS vault is unavailable or non-Tauri", async () => {
    mocks.vaultAvailable = false
    const sealed = await sealApiKeysInObject({ apiKey: "sk-fallback" }, "llmConfig")
    expect(sealed.apiKey).toMatch(/^enc::v1::/)
    expect(mocks.vault.size).toBe(0)
    expect((await resolveApiKeysInObject(sealed)).apiKey).toBe("sk-fallback")

    mocks.tauri = false
    const webSealed = await sealApiKeysInObject({ apiKey: "sk-web" }, "llmConfig")
    expect(webSealed.apiKey).toMatch(/^enc::v1::/)
    expect((await resolveApiKeysInObject(webSealed)).apiKey).toBe("sk-web")
  })

  it("falls back per-field when vault_put_secret fails", async () => {
    mocks.invoke.mockImplementationOnce(async (cmd) => {
      if (cmd === "vault_status") return true
      throw new Error("wrong call")
    })
    mocks.invoke.mockImplementationOnce(async (cmd) => {
      if (cmd === "vault_put_secret") throw new Error("keyring locked")
      throw new Error("wrong call")
    })
    const sealed = await sealApiKeysInObject({ apiKey: "sk-partial" }, "llmConfig")
    expect(sealed.apiKey).toMatch(/^enc::v1::/)
  })

  it("migrates both plaintext and legacy enc::v1:: records to vault:: and preserves enc::v1:: on failure", async () => {
    const legacyEnc = await encryptString("sk-from-legacy-enc")
    const input = {
      plaintextProvider: { apiKey: "sk-from-plain" },
      encProvider: { apiKey: legacyEnc },
      alreadyVault: { apiKey: "vault::llm-key:providerConfigs:alreadyVault.apiKey" },
    }
    expect(hasUnmigratedSecrets(input, true)).toBe(true)

    const migrated = await migrateConfigSecrets(input, "providerConfigs", true)
    expect(migrated.changed).toBe(true)
    expect(migrated.value.plaintextProvider.apiKey).toBe(
      "vault::llm-key:providerConfigs:plaintextProvider.apiKey",
    )
    expect(migrated.value.encProvider.apiKey).toBe(
      "vault::llm-key:providerConfigs:encProvider.apiKey",
    )
    expect(migrated.value.alreadyVault.apiKey).toBe(
      "vault::llm-key:providerConfigs:alreadyVault.apiKey",
    )
    expect(mocks.vault.get("llm-key:providerConfigs:encProvider.apiKey")).toBe(
      "sk-from-legacy-enc",
    )

    // Second pass is strictly idempotent.
    expect(hasUnmigratedSecrets(migrated.value, true)).toBe(false)
    const second = await migrateConfigSecrets(migrated.value, "providerConfigs", true)
    expect(second.changed).toBe(false)

    // Preserves legacy enc::v1:: when vault_put_secret errors.
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "vault_put_secret") {
        throw new Error("vault write failed")
      }
      return mocks.defaultInvoke(cmd, args)
    })
    const failed = await migrateConfigSecrets({ apiKey: legacyEnc }, "llmConfig", true)
    expect(failed.changed).toBe(false)
    expect(failed.value.apiKey).toBe(legacyEnc)
  })
})
