import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/platform"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
      isTauri: vi.fn(),
    
  }
})

// localStorage polyfill for the Node test environment
function makeLocalStorage(): Storage {
  const store = new Map<string, string>()
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => { store.clear() },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  } as unknown as Storage
}

const FALLBACK_KEY = "niko_buddy_fallback_fingerprint"

async function loadCrypto() {
  vi.resetModules()
  return await import("./crypto")
}

const hex64 = "a".repeat(64)
const hex64b = "b".repeat(64)

beforeEach(() => {
  vi.mocked(invoke).mockReset()
  vi.mocked(isTauri).mockReset()
  ;(globalThis as { localStorage?: Storage }).localStorage = makeLocalStorage()
})

afterEach(() => {
  delete (globalThis as { localStorage?: Storage }).localStorage
})

async function makeLegacyV1Ciphertext(plaintext: string, hexKey: string): Promise<string> {
  const keyBytes = new Uint8Array(32)
  for (let i = 0; i < 32; i++) {
    keyBytes[i] = parseInt(hexKey.slice(i * 2, i * 2 + 2), 16)
  }
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  )
  const nonce = new Uint8Array(12).fill(5)
  const rawCipher = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      key,
      new TextEncoder().encode(plaintext),
    ),
  )
  const combined = new Uint8Array(12 + rawCipher.length)
  combined.set(nonce, 0)
  combined.set(rawCipher, 12)
  let bin = ""
  for (let i = 0; i < combined.length; i++) bin += String.fromCharCode(combined[i]!)
  return "enc::v1::" + btoa(bin)
}

describe("device fingerprint resolution (via public encryptString / decryptString)", () => {
  it("prefers a Tauri fingerprint and caches it across legacy enc::v1:: decryptions", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue(hex64)
    const legacyCipher = await makeLegacyV1Ciphertext("sk-cached-fp", hex64)
    const crypto = await loadCrypto()
    expect(await crypto.decryptString(legacyCipher)).toBe("sk-cached-fp")
    // second call returns the cached key/fingerprint without re-invoking
    vi.mocked(invoke).mockResolvedValue(hex64b)
    expect(await crypto.decryptString(legacyCipher)).toBe("sk-cached-fp")
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1)
  })

  it("falls back to localStorage when the Tauri fingerprint is too short", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      vi.mocked(isTauri).mockReturnValue(true)
      vi.mocked(invoke).mockResolvedValue("short")
      const dummyV1 = await makeLegacyV1Ciphertext("probe", hex64)
      const crypto = await loadCrypto()
      await crypto.safeDecryptApiKey(dummyV1)
      const stored = globalThis.localStorage!.getItem(FALLBACK_KEY)
      expect(stored).toHaveLength(64)
      expect(warnSpy).toHaveBeenCalledWith(
        "[crypto] Device fingerprint too short, expected ≥64 chars, got:",
        5,
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("falls back when the Tauri invoke rejects", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      vi.mocked(isTauri).mockReturnValue(true)
      vi.mocked(invoke).mockRejectedValue(new Error("no command"))
      const dummyV1 = await makeLegacyV1Ciphertext("probe", hex64)
      const crypto = await loadCrypto()
      await crypto.safeDecryptApiKey(dummyV1)
      expect(globalThis.localStorage!.getItem(FALLBACK_KEY)).toHaveLength(64)
      expect(warnSpy).toHaveBeenCalledWith(
        "[crypto] Failed to get device fingerprint, using fallback:",
        { name: "Error", message: "no command" },
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("sanitizes non-Error rejections when Tauri fingerprint invoke fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      vi.mocked(isTauri).mockReturnValue(true)
      vi.mocked(invoke).mockRejectedValue("ipc-offline")
      const dummyV1 = await makeLegacyV1Ciphertext("probe", hex64)
      const crypto = await loadCrypto()
      await crypto.safeDecryptApiKey(dummyV1)
      expect(globalThis.localStorage!.getItem(FALLBACK_KEY)).toHaveLength(64)
      expect(warnSpy).toHaveBeenCalledWith(
        "[crypto] Failed to get device fingerprint, using fallback:",
        "ipc-offline",
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("uses the stored fallback when present", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    globalThis.localStorage!.setItem(FALLBACK_KEY, hex64b)
    const legacyCipher = await makeLegacyV1Ciphertext("sk-stored-fallback", hex64b)
    const crypto = await loadCrypto()
    expect(await crypto.decryptString(legacyCipher)).toBe("sk-stored-fallback")
  })

  it("browser-only environment generates and persists a random fingerprint", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const cryptoA = await loadCrypto()
    const cipher = await cryptoA.encryptString("sk-web-persisted")
    const fp = globalThis.localStorage!.getItem(FALLBACK_KEY)
    expect(fp).toHaveLength(64)
    // fresh module reload reads the same persisted fallback from localStorage
    const cryptoB = await loadCrypto()
    expect(await cryptoB.decryptString(cipher)).toBe("sk-web-persisted")
    expect(globalThis.localStorage!.getItem(FALLBACK_KEY)).toBe(fp)
  })
})

describe("encrypt/decrypt round trips", () => {
  it("isEncrypted detects both v1 and v2 prefixes", async () => {
    const crypto = await loadCrypto()
    expect(crypto.isEncrypted("enc::v2::abc")).toBe(true)
    expect(crypto.isEncrypted("enc::v1::abc")).toBe(true)
    expect(crypto.isEncrypted("plain")).toBe(false)
    expect(crypto.isEncrypted("")).toBe(false)
  })

  it("encryptString: empty and already-encrypted inputs pass through", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const crypto = await loadCrypto()
    expect(await crypto.encryptString("")).toBe("")
    expect(await crypto.encryptString("enc::v1::existing")).toBe("enc::v1::existing")
    expect(await crypto.encryptString("enc::v2::existing")).toBe("enc::v2::existing")
  })

  it("encryptString → decryptString round trip with the v2 device key", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const crypto = await loadCrypto()
    const encrypted = await crypto.encryptString("sk-secret-123")
    expect(encrypted.startsWith("enc::v2::")).toBe(true)
    expect(await crypto.decryptString(encrypted)).toBe("sk-secret-123")
  })

  it("decryptString: empty and plaintext pass through", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const crypto = await loadCrypto()
    expect(await crypto.decryptString("")).toBe("")
    expect(await crypto.decryptString("plain-api-key")).toBe("plain-api-key")
  })

  it("decryptString rejects ciphertext shorter than the nonce", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const crypto = await loadCrypto()
    await expect(crypto.decryptString("enc::v1::AAAA")).rejects.toThrow("Ciphertext too short")
    await expect(crypto.decryptString("enc::v2::AAAA")).rejects.toThrow("Ciphertext too short")
  })

  it("W5-3: decryptString preserves legacy enc::v1:: readability while encryptString uses get_device_key_material_v2_cmd", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "get_device_fingerprint_cmd") return hex64
      if (cmd === "get_device_key_material_v2_cmd") return hex64b
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    })
    const keyBytes = new Uint8Array(32).fill(0xaa)
    const legacyKey = await globalThis.crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM", length: 256 }, false, ["encrypt"])
    const nonce = new Uint8Array(12).fill(7)
    const rawCipher = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, legacyKey, new TextEncoder().encode("sk-legacy-v1")))
    const combined = new Uint8Array(12 + rawCipher.length)
    combined.set(nonce, 0)
    combined.set(rawCipher, 12)
    let bin = ""
    for (let i = 0; i < combined.length; i++) bin += String.fromCharCode(combined[i]!)
    const legacyPayload = "enc::v1::" + btoa(bin)

    const crypto = await loadCrypto()
    expect(await crypto.decryptString(legacyPayload)).toBe("sk-legacy-v1")
    const v2Encrypted = await crypto.encryptString("sk-modern-v2")
    expect(v2Encrypted.startsWith("enc::v2::")).toBe(true)
    expect(await crypto.decryptString(v2Encrypted)).toBe("sk-modern-v2")
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("get_device_fingerprint_cmd")
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("get_device_key_material_v2_cmd")
  })

  it("W5-3: Tauri v2 key material unavailable or too short fails closed without falling back", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "dpapi_is_supported_cmd") return false
      if (cmd === "get_device_key_material_v2_cmd") return "short"
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    })
    const cryptoA = await loadCrypto()
    await expect(cryptoA.encryptString("secret")).rejects.toThrow("v2 key material")

    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "dpapi_is_supported_cmd") return false
      if (cmd === "get_device_key_material_v2_cmd") throw new Error("salt store offline")
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    })
    const cryptoB = await loadCrypto()
    await expect(cryptoB.encryptString("secret")).rejects.toThrow("salt store offline")
  })

  it("rejects an invalid (non-hex) fingerprint during key derivation", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue("z".repeat(64)) // not hex
    const crypto = await loadCrypto()
    await expect(crypto.encryptString("secret")).rejects.toThrow("Invalid device fingerprint")
  })
})

describe("safe wrappers", () => {
  it("safeEncryptApiKey succeeds on a healthy device", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const crypto = await loadCrypto()
    const out = await crypto.safeEncryptApiKey("k")
    expect(out.startsWith("enc::v2::")).toBe(true)
  })

  it("safeEncryptApiKey wraps failures and never returns plaintext", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      vi.mocked(isTauri).mockReturnValue(true)
      vi.mocked(invoke).mockResolvedValue("not-hex-".padEnd(64, "x"))
      const crypto = await loadCrypto()
      await expect(crypto.safeEncryptApiKey("secret")).rejects.toThrow("API key encryption failed")
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("safeDecryptApiKey returns the plaintext on success and '' on failure", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const crypto = await loadCrypto()
    const enc = await crypto.encryptString("sk")
    expect(await crypto.safeDecryptApiKey(enc)).toBe("sk")

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(await crypto.safeDecryptApiKey("enc::v1::AAAA")).toBe("")
      expect(warnSpy).toHaveBeenCalledWith(
        "[crypto] Decryption failed, keys may be mismatched:",
        { name: "Error", message: "Ciphertext too short" },
      )
    } finally {
      warnSpy.mockRestore()
    }

    const warnNonErrSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const decryptSpy = vi.spyOn(globalThis.crypto.subtle, "decrypt").mockRejectedValueOnce("raw-decrypt-failure")
    try {
      expect(await crypto.safeDecryptApiKey(enc)).toBe("")
      expect(warnNonErrSpy).toHaveBeenCalledWith(
        "[crypto] Decryption failed, keys may be mismatched:",
        "raw-decrypt-failure",
      )
    } finally {
      decryptSpy.mockRestore()
      warnNonErrSpy.mockRestore()
    }
  })

  it("decrypting with a mismatched device key yields empty via safeDecryptApiKey", async () => {
    // encrypt under fingerprint A (fresh module)…
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue(hex64)
    const cryptoA = await loadCrypto()
    const enc = await cryptoA.encryptString("secret-data")
    // …then decrypt under fingerprint B (fresh module, different key)
    vi.mocked(invoke).mockResolvedValue(hex64b)
    const cryptoB = await loadCrypto()
    expect(await cryptoB.safeDecryptApiKey(enc)).toBe("")
  })
})

describe("recursive object encryption", () => {
  async function freshCrypto() {
    vi.mocked(isTauri).mockReturnValue(false)
    return await loadCrypto()
  }

  it("encryptApiKeysInObject: scalars and null pass through", async () => {
    const crypto = await freshCrypto()
    expect(await crypto.encryptApiKeysInObject(null)).toBeNull()
    expect(await crypto.encryptApiKeysInObject(undefined)).toBeUndefined()
    expect(await crypto.encryptApiKeysInObject("plain")).toBe("plain")
    expect(await crypto.encryptApiKeysInObject(42)).toBe(42)
  })

  it("encryptApiKeysInObject: arrays, nested objects, and key-name variants", async () => {
    const crypto = await freshCrypto()
    const obj = {
      apiKey: "k1",
      api_key: "k2",
      "api-key": "k3",
      API_KEY: "k4",
      nested: { apiKey: "k5", other: "v" },
      list: [{ apiKey: "k6" }, { plain: "x" }],
      empty: "",
      notAKey: "sk-visible",
    }
    const out = await crypto.encryptApiKeysInObject(obj) as Record<string, unknown>
    expect(out.apiKey).not.toBe("k1")
    expect((out.nested as Record<string, unknown>).apiKey).not.toBe("k5")
    expect((out.list as Array<{ apiKey: string }>)[0]!.apiKey).not.toBe("k6")
    expect(out.empty).toBe("")
    expect(out.notAKey).toBe("sk-visible")
    // round trip
    const back = await crypto.decryptApiKeysInObject(out) as Record<string, unknown>
    expect(back.apiKey).toBe("k1")
    expect(back.api_key).toBe("k2")
    expect(back["api-key"]).toBe("k3")
    expect(back.API_KEY).toBe("k4")
    expect((back.nested as Record<string, unknown>).apiKey).toBe("k5")
    expect((back.list as Array<{ apiKey: string }>)[0]!.apiKey).toBe("k6")
    expect(back.notAKey).toBe("sk-visible")
  })

  it("decryptApiKeysInObject: scalars pass through; corrupt encrypted values become ''", async () => {
    const crypto = await freshCrypto()
    expect(await crypto.decryptApiKeysInObject(null)).toBeNull()
    expect(await crypto.decryptApiKeysInObject("x")).toBe("x")
    expect(await crypto.decryptApiKeysInObject(42)).toBe(42)
    expect(await crypto.decryptApiKeysInObject(true)).toBe(true)
    expect(await crypto.decryptApiKeysInObject([1, 2])).toEqual([1, 2])
    const out = await crypto.decryptApiKeysInObject({ apiKey: "enc::v1::existing", nested: { apiKey: "plain" } })
    expect(out).toEqual({ apiKey: "", nested: { apiKey: "plain" } })
  })

  it("safeEncryptApiKey stringifies non-Error rejections", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      vi.mocked(isTauri).mockReturnValue(false)
      const encryptSpy = vi.spyOn(globalThis.crypto.subtle, "encrypt")
        .mockRejectedValue("cipher backend offline")
      try {
        const crypto = await loadCrypto()
        await expect(crypto.safeEncryptApiKey("secret")).rejects.toThrow(
          "API key encryption failed: cipher backend offline",
        )
        expect(errorSpy).toHaveBeenCalled()
      } finally {
        encryptSpy.mockRestore()
      }
    } finally {
      errorSpy.mockRestore()
    }
  })
})

describe("countApiKeyStatus", () => {
  it("counts encrypted vs plaintext across nested structures", async () => {
    const crypto = await loadCrypto()
    expect(crypto.countApiKeyStatus(null)).toEqual({ total: 0, encrypted: 0, plaintext: 0 })
    expect(crypto.countApiKeyStatus("str")).toEqual({ total: 0, encrypted: 0, plaintext: 0 })
    expect(crypto.countApiKeyStatus(7)).toEqual({ total: 0, encrypted: 0, plaintext: 0 })

    const status = crypto.countApiKeyStatus({
      apiKey: "enc::v1::x",
      api_key: "plain",
      nested: { apiKey: "enc::v1::y", apiKey2: "plain2" },
      list: [{ apiKey: "plain3" }],
      empty: "",
      // apiKey-named field with an empty string — matched by the field pattern
      // but skipped by the `if (val)` guard (never counted).
      apiKeyEmpty: "",
      other: 1,
    })
    expect(status).toEqual({ total: 5, encrypted: 2, plaintext: 3 })
  })
})

describe("Windows DPAPI fallback encryption (enc::v3::)", () => {
  it("recognizes enc::v3:: in isEncrypted, avoids double encryption, and counts it as encrypted", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const crypto = await loadCrypto()
    expect(crypto.isEncrypted("enc::v3::AQID")).toBe(true)
    expect(await crypto.encryptString("enc::v3::existing")).toBe("enc::v3::existing")
    expect(
      crypto.countApiKeyStatus({
        apiKey: "enc::v3::AQID",
        nested: { apiKey: "enc::v2::BBBB" },
      }),
    ).toEqual({ total: 2, encrypted: 2, plaintext: 0 })
  })

  it("uses DPAPI commands when supported on Windows Tauri, caches capability probe, and preserves v1/v2 decrypt", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    let probeCalls = 0
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === "dpapi_is_supported_cmd") {
        probeCalls += 1
        return true
      }
      if (cmd === "dpapi_encrypt_secret_cmd") {
        const plain = (args as { plaintext: string }).plaintext
        return `enc::v3::${btoa(plain)}`
      }
      if (cmd === "dpapi_decrypt_secret_cmd") {
        const cipher = (args as { ciphertext: string }).ciphertext
        if (!cipher.startsWith("enc::v3::")) throw new Error("dpapi_invalid_prefix")
        return atob(cipher.slice("enc::v3::".length))
      }
      if (cmd === "get_device_fingerprint_cmd") return hex64
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    })

    const crypto = await loadCrypto()
    const c1 = await crypto.encryptString("sk-dpapi-one")
    const c2 = await crypto.encryptString("sk-dpapi-two")
    expect(c1.startsWith("enc::v3::")).toBe(true)
    expect(c2.startsWith("enc::v3::")).toBe(true)
    expect(probeCalls).toBe(1)

    expect(await crypto.decryptString(c1)).toBe("sk-dpapi-one")
    expect(await crypto.decryptString(c2)).toBe("sk-dpapi-two")

    // Legacy v1 remains decryptable even while DPAPI v3 is active
    const legacyV1 = await makeLegacyV1Ciphertext("sk-legacy-still-ok", hex64)
    expect(await crypto.decryptString(legacyV1)).toBe("sk-legacy-still-ok")
  })

  it("falls back to enc::v2:: when dpapi_is_supported_cmd returns false or throws", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    let probeCallsA = 0
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "dpapi_is_supported_cmd") {
        probeCallsA += 1
        return false
      }
      if (cmd === "get_device_key_material_v2_cmd") return hex64b
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    })

    const cryptoA = await loadCrypto()
    const encA1 = await cryptoA.encryptString("sk-fallback-false-1")
    const encA2 = await cryptoA.encryptString("sk-fallback-false-2")
    expect(encA1.startsWith("enc::v2::")).toBe(true)
    expect(encA2.startsWith("enc::v2::")).toBe(true)
    expect(probeCallsA).toBe(1)
    expect(await cryptoA.decryptString(encA1)).toBe("sk-fallback-false-1")

    let probeCallsB = 0
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "dpapi_is_supported_cmd") {
        probeCallsB += 1
        throw new Error("command not registered")
      }
      if (cmd === "get_device_key_material_v2_cmd") return hex64b
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    })

    const cryptoB = await loadCrypto()
    const encB1 = await cryptoB.encryptString("sk-fallback-err-1")
    const encB2 = await cryptoB.encryptString("sk-fallback-err-2")
    expect(encB1.startsWith("enc::v2::")).toBe(true)
    expect(encB2.startsWith("enc::v2::")).toBe(true)
    expect(probeCallsB).toBe(1)
  })

  it("rejects enc::v3:: decryption outside Tauri and fails closed on tampered or invalid DPAPI payloads", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const webCrypto = await loadCrypto()
    await expect(webCrypto.decryptString("enc::v3::AQID")).rejects.toThrow("Tauri desktop runtime")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(await webCrypto.safeDecryptApiKey("enc::v3::AQID")).toBe("")
    } finally {
      warnSpy.mockRestore()
    }

    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "dpapi_is_supported_cmd") return true
      if (cmd === "dpapi_encrypt_secret_cmd") return "enc::v2::wrong-prefix"
      if (cmd === "dpapi_decrypt_secret_cmd") throw new Error("dpapi_unprotect_failed")
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    })
    const tauriCrypto = await loadCrypto()
    await expect(tauriCrypto.encryptString("sk-bad-out")).rejects.toThrow("invalid ciphertext format")
    await expect(tauriCrypto.decryptString("enc::v3::tampered")).rejects.toThrow("dpapi_unprotect_failed")
  })
})
