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
      case "vault_has_secret": {
        const key = String(args?.key ?? "")
        return vault.has(key)
      }
      case "vault_delete_secret": {
        const key = String(args?.key ?? "")
        return vault.delete(key)
      }
      case "get_device_fingerprint_cmd":
        return state.fingerprint
      case "get_device_key_material_v2_cmd":
        return "1".repeat(64)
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
import { logger } from "./utils"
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
    expect(buildVaultSecretKey("", "")).toBe("llm-key:_:apiKey")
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
    // Option C KPI-C2B-01: resolveApiKeysInObject keeps opaque vault:: pointers without reading plaintext
    expect(resolved.apiKey).toBe("vault::llm-key:llmConfig:apiKey")
    expect(resolved.nested[0].api_key).toBe("vault::llm-key:llmConfig:nested.0.api_key")
    expect(JSON.stringify(resolved)).not.toContain("sk-live-secret-999")
    expect(JSON.stringify(resolved)).not.toContain("sk-nested-1")
  })

  it("cleans up cleared secret key when apiKey is set to empty string", async () => {
    mocks.vault.set("llm-key:llmConfig:apiKey", "old-secret")
    await sealApiKeysInObject({ apiKey: "" }, "llmConfig")
    expect(mocks.vault.has("llm-key:llmConfig:apiKey")).toBe(false)
  })

  it("falls back cleanly to enc::v1:: when OS vault is unavailable or non-Tauri", async () => {
    mocks.vaultAvailable = false
    const sealed = await sealApiKeysInObject({ apiKey: "sk-fallback" }, "llmConfig")
    expect(sealed.apiKey).toMatch(/^enc::v2::/)
    expect(mocks.vault.size).toBe(0)
    expect((await resolveApiKeysInObject(sealed)).apiKey).toBe("sk-fallback")

    mocks.tauri = false
    const webSealed = await sealApiKeysInObject({ apiKey: "sk-web" }, "llmConfig")
    expect(webSealed.apiKey).toMatch(/^enc::v2::/)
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
    expect(sealed.apiKey).toMatch(/^enc::v2::/)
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

  it("handles primitives, top-level/nested arrays, delete errors, invalid vault refs, and legacy decrypt failures", async () => {
    expect(await sealApiKeysInObject(null, "llmConfig")).toBeNull()
    expect(await sealApiKeysInObject("plain" as never, "llmConfig")).toBe("plain")
    expect(await resolveApiKeysInObject(null)).toBeNull()

    const sealedTopArray = await sealApiKeysInObject(
      [null, 42, { apiKey: "sk-top-arr" }, { apiKey: "" }] as unknown[],
      "arrStore",
    )
    expect((sealedTopArray[2] as { apiKey: string }).apiKey).toBe("vault::llm-key:arrStore:2.apiKey")
    expect(sealedTopArray[0]).toBeNull()
    expect(sealedTopArray[1]).toBe(42)

    const resolvedArray = await resolveApiKeysInObject([
      null,
      "keep",
      { apiKey: "vault::llm-key:arrStore:2.apiKey" },
    ])
    expect((resolvedArray[2] as { apiKey: string }).apiKey).toBe(
      "vault::llm-key:arrStore:2.apiKey",
    )

    // DEF-W2-059: vault_delete_secret errors during empty-secret cleanup must surface loudly
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "vault_delete_secret") throw new Error("delete failed")
      return mocks.defaultInvoke(cmd, args)
    })
    await expect(sealApiKeysInObject({ apiKey: "" }, "arrStore")).rejects.toThrow(
      /failed to revoke cleared API key.*delete failed/,
    )

    // Invalid/missing vault refs, vault_has_secret failure, corrupt legacy cipher, and plaintext pass-through
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "vault_has_secret" && args?.key === "broken") throw new Error("probe failed")
      return mocks.defaultInvoke(cmd, args)
    })
    const resolvedEdge = await resolveApiKeysInObject({
      emptyVaultApiKey: "vault::",
      missingVaultApiKey: "vault::llm-key:missing:k",
      brokenVaultApiKey: "vault::broken",
      corruptApiKey: "enc::v1::corrupt",
      rawApiKey: "sk-plain-raw",
    })
    expect(resolvedEdge).toEqual({
      emptyVaultApiKey: "",
      missingVaultApiKey: "",
      brokenVaultApiKey: "",
      corruptApiKey: "",
      rawApiKey: "sk-plain-raw",
    })

    mocks.tauri = false
    await expect(
      resolveApiKeysInObject({ apiKey: "vault::llm-key:arrStore:2.apiKey" }),
    ).resolves.toEqual({ apiKey: "" })
    mocks.tauri = true
    mocks.invoke.mockImplementation(mocks.defaultInvoke)

    // hasUnmigratedSecrets + migrateConfigSecrets array paths and empty/corrupt enc::v1:: edge cases
    const legacyEnc = await encryptString("sk-arr-legacy")
    const emptyPlainEnc = await encryptString("")
    expect(hasUnmigratedSecrets([null, { apiKey: legacyEnc }], false)).toBe(false)
    expect(hasUnmigratedSecrets([null, { apiKey: "sk-plain-arr" }], false)).toBe(true)
    expect(
      hasUnmigratedSecrets(
        { first: { deep: { apiKey: "sk-hit" } }, second: { apiKey: "sk-skipped" } },
        false,
      ),
    ).toBe(true)

    const topArrMig = await migrateConfigSecrets([null, { apiKey: "sk-m1" }], "migArr", true)
    expect(topArrMig.changed).toBe(true)
    expect((topArrMig.value[1] as { apiKey: string }).apiKey).toBe(
      "vault::llm-key:migArr:1.apiKey",
    )

    const nestedArrMig = await migrateConfigSecrets(
      { items: [null, { apiKey: legacyEnc }, { apiKey: emptyPlainEnc }] },
      "migNested",
      true,
    )
    expect(nestedArrMig.changed).toBe(true)
    expect((nestedArrMig.value.items[1] as { apiKey: string }).apiKey).toBe(
      "vault::llm-key:migNested:items.1.apiKey",
    )

    // With vaultAvailable=false, plaintext migrates to enc::v1:: while existing enc::v1:: is kept as-is
    const offlineMig = await migrateConfigSecrets(
      { p: { apiKey: "sk-p" }, e: { apiKey: legacyEnc } },
      "migOffline",
      false,
    )
    expect(offlineMig.changed).toBe(true)
    expect(offlineMig.value.p.apiKey).toMatch(/^enc::v2::/)
    expect(offlineMig.value.e.apiKey).toBe(legacyEnc)

    const corruptMig = await migrateConfigSecrets({ apiKey: "enc::v1::broken" }, "migErr", true)
    expect(corruptMig.changed).toBe(false)

    // sealApiKeysInObject skips already-sealed vault:: and enc::v1:: entries and handles vault_status errors
    const encPre = await encryptString("sk-already-enc")
    const reSealed = await sealApiKeysInObject(
      { v: { apiKey: "vault::llm-key:s:v.apiKey" }, e: { apiKey: encPre } },
      "reSeal",
    )
    expect(reSealed.v.apiKey).toBe("vault::llm-key:s:v.apiKey")
    expect(reSealed.e.apiKey).toBe(encPre)

    mocks.invoke.mockImplementationOnce(async (cmd) => {
      if (cmd === "vault_status") throw new Error("vault_status failed")
      throw new Error("unexpected")
    })
    const statusErrSealed = await sealApiKeysInObject({ apiKey: "sk-status-err" }, "statusErr")
    expect(statusErrSealed.apiKey).toMatch(/^enc::v2::/)
  })

  it("DEF-W2-059: 清空多个 API Key 时汇总 vault_delete_secret 撤销失败并脱敏记录日志（不泄露同对象其它密钥原文）", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    try {
      mocks.invoke.mockImplementation(async (cmd, args) => {
        if (cmd === "vault_delete_secret") {
          throw new Error(`keyring locked for ${String(args?.key ?? "")}`)
        }
        return mocks.defaultInvoke(cmd, args)
      })

      let caughtError: Error | null = null
      try {
        await sealApiKeysInObject(
          {
            clearedPrimary: { apiKey: "" },
            activeSibling: { apiKey: "sk-sibling-top-secret-xyz" },
            nested: [{ api_key: "" }],
          },
          "providerStore",
        )
      } catch (err) {
        caughtError = err as Error
      }

      expect(caughtError).not.toBeNull()
      expect(caughtError!.message).toContain("clearedPrimary.apiKey")
      expect(caughtError!.message).toContain("nested.0.api_key")
      expect(caughtError!.message).toContain("llm-key:providerStore:clearedPrimary.apiKey")
      expect(caughtError!.message).not.toContain("sk-sibling-top-secret-xyz")
      expect(errorSpy).toHaveBeenCalledTimes(2)
      const serializedLogs = JSON.stringify(errorSpy.mock.calls)
      expect(serializedLogs).not.toContain("sk-sibling-top-secret-xyz")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("并发探测对象树中的所有 vault API key 槽位并保留不透明引用", async () => {
    const inFlight: string[] = []
    let maxConcurrent = 0
    const resolvers = new Map<string, (val: boolean) => void>()

    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "vault_has_secret") {
        const key = String(args?.key ?? "")
        inFlight.push(key)
        maxConcurrent = Math.max(maxConcurrent, inFlight.length)
        return await new Promise<boolean>((resolve) => {
          resolvers.set(key, (val) => {
            const idx = inFlight.indexOf(key)
            if (idx >= 0) inFlight.splice(idx, 1)
            resolve(val)
          })
        })
      }
      return mocks.defaultInvoke(cmd, args)
    })

    const promise = resolveApiKeysInObject({
      apiKey: "vault::llm-key:root:apiKey",
      nested: {
        a: { api_key: "vault::llm-key:a:api_key" },
        list: [{ apiKey: "vault::llm-key:list0:apiKey" }],
      },
    })

    // 全部 3 个 keyring 存在性探测请求应在同一轮事件循环中并发发出
    expect(maxConcurrent).toBe(3)
    expect(resolvers.size).toBe(3)

    resolvers.get("llm-key:root:apiKey")?.(true)
    resolvers.get("llm-key:a:api_key")?.(true)
    resolvers.get("llm-key:list0:apiKey")?.(false)

    const resolved = await promise
    expect(resolved).toEqual({
      apiKey: "vault::llm-key:root:apiKey",
      nested: {
        a: { api_key: "vault::llm-key:a:api_key" },
        list: [{ apiKey: "" }],
      },
    })
  })
})
