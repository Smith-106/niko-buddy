import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => {
  const storeMap = new Map<string, unknown>()
  const vaultMap = new Map<string, string>()
  const fsMap = new Map<string, string>()
  const defaultInvoke = async (cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "vault_status":
        return true
      case "vault_put_secret": {
        const key = String(args?.key ?? "")
        const secret = String(args?.secret ?? "")
        vaultMap.set(key, secret)
        return `com.nikobuddy.app:${key}`
      }
      case "vault_has_secret": {
        const key = String(args?.key ?? "")
        return vaultMap.has(key)
      }
      case "vault_delete_secret": {
        const key = String(args?.key ?? "")
        return vaultMap.delete(key)
      }
      case "get_device_fingerprint_cmd":
        return "a".repeat(64)
      case "get_device_key_material_v2_cmd":
        return "b".repeat(64)
      default:
        throw new Error(`Unexpected invoke in project-store.vault.spec: ${cmd}`)
    }
  }
  return {
    storeMap,
    vaultMap,
    fsMap,
    defaultInvoke,
    invoke: vi.fn(defaultInvoke),
    store: {
      get: vi.fn(<T = unknown>(k: string) =>
        Promise.resolve((storeMap.has(k) ? storeMap.get(k) : undefined) as T | undefined),
      ),
      set: vi.fn(async (k: string, v: unknown) => {
        storeMap.set(k, v)
      }),
      delete: vi.fn(async (k: string) => {
        storeMap.delete(k)
      }),
      keys: vi.fn(async () => Array.from(storeMap.keys())),
      save: vi.fn(async () => {}),
    },
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => true,
  }
})

vi.mock("@/lib/web-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-store")>()
  return {
    ...actual,
    getStore: async () => mocks.store,
  }
})

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async () => {}),
  fileExists: vi.fn(async (p: string) => mocks.fsMap.has(p)),
  readFile: vi.fn(async (p: string) => {
    const val = mocks.fsMap.get(p)
    if (val === undefined) throw new Error(`ENOENT: ${p}`)
    return val
  }),
  writeFile: vi.fn(async (p: string, content: string) => {
    mocks.fsMap.set(p, content)
  }),
  writeFileAtomic: vi.fn(async (p: string, content: string) => {
    mocks.fsMap.set(p, content)
  }),
}))

import { encryptString } from "./crypto"
import {
  loadLlmConfig,
  loadRerankConfig,
  migratePlaintextApiKeys,
  saveLlmConfig,
  saveRerankConfig,
} from "./project-store"

describe("project-store OS credential_vault integration", () => {
  beforeEach(() => {
    mocks.storeMap.clear()
    mocks.vaultMap.clear()
    mocks.fsMap.clear()
    mocks.store.get.mockClear()
    mocks.store.set.mockClear()
    mocks.store.save.mockClear()
    mocks.invoke.mockReset()
    mocks.invoke.mockImplementation(mocks.defaultInvoke)
  })

  it("saveLlmConfig writes vault:: pointer to raw store and loadLlmConfig resolves original secret", async () => {
    await saveLlmConfig({ provider: "openai", apiKey: "sk-x" } as never)

    const raw = (await mocks.store.get("llmConfig")) as { provider: string; apiKey: string }
    expect(raw.apiKey).toBe("vault::llm-key:llmConfig:apiKey")
    expect(mocks.vaultMap.get("llm-key:llmConfig:apiKey")).toBe("sk-x")

    const loaded = await loadLlmConfig()
    expect(loaded).toEqual({ provider: "openai", apiKey: "vault::llm-key:llmConfig:apiKey" })
  })

  it("migratePlaintextApiKeys migrates plaintext and legacy enc::v1:: into vault:: idempotently", async () => {
    const legacyEnc = await encryptString("sk-legacy-cipher")
    await mocks.store.set("llmConfig", { provider: "openai", apiKey: "sk-plain" })
    await mocks.store.set("providerConfigs", { anthropic: { apiKey: legacyEnc } })
    mocks.store.set.mockClear()

    await migratePlaintextApiKeys()

    expect((await mocks.store.get("llmConfig")) as { apiKey: string }).toEqual({
      provider: "openai",
      apiKey: "vault::llm-key:llmConfig:apiKey",
    })
    expect(mocks.vaultMap.get("llm-key:llmConfig:apiKey")).toBe("sk-plain")

    expect(
      (await mocks.store.get("providerConfigs")) as Record<string, { apiKey: string }>,
    ).toEqual({
      anthropic: { apiKey: "vault::llm-key:providerConfigs:anthropic.apiKey" },
    })
    expect(mocks.vaultMap.get("llm-key:providerConfigs:anthropic.apiKey")).toBe("sk-legacy-cipher")

    // Second invocation short-circuits with zero store writes.
    mocks.store.set.mockClear()
    await migratePlaintextApiKeys()
    expect(mocks.store.set).not.toHaveBeenCalled()
  })

  it("saveRerankConfig scopes vault key per projectId as llm-key:projectRerankConfigs.<pid>:apiKey", async () => {
    await saveRerankConfig({ enabled: true, model: "m1", apiKey: "sk-p1" } as never, "p1")

    const map = (await mocks.store.get("projectRerankConfigs")) as Record<
      string,
      { apiKey: string }
    >
    expect(map.p1.apiKey).toBe("vault::llm-key:projectRerankConfigs.p1:apiKey")
    expect(mocks.vaultMap.get("llm-key:projectRerankConfigs.p1:apiKey")).toBe("sk-p1")

    const loaded = await loadRerankConfig("p1")
    expect(loaded?.apiKey).toBe("vault::llm-key:projectRerankConfigs.p1:apiKey")
  })

  it("migrates legacy global rerank file secret without projectId into global store vault ref", async () => {
    const legacyFilePath = "/legacy-global-proj/.niko-buddy/rerank-config.json"
    mocks.fsMap.set(
      legacyFilePath,
      JSON.stringify({ enabled: true, model: "m-legacy", apiKey: "sk-legacy-global" }),
    )

    const loaded = await loadRerankConfig(undefined, "/legacy-global-proj")
    expect(loaded?.apiKey).toBe("vault::llm-key:rerankConfig:apiKey")
    const globalStored = (await mocks.store.get("rerankConfig")) as { apiKey: string }
    expect(globalStored.apiKey).toBe("vault::llm-key:rerankConfig:apiKey")
    expect(mocks.vaultMap.get("llm-key:rerankConfig:apiKey")).toBe("sk-legacy-global")
    const cleanedDisk = JSON.parse(mocks.fsMap.get(legacyFilePath) ?? "{}") as Record<string, unknown>
    expect(cleanedDisk.apiKey).toBeUndefined()
  })
})
