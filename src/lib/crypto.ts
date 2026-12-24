// SPDX-License-Identifier: GPL-3.0-only
/**
 * API key encryption utilities using device-bound cryptography.
 *
 * Implements AES-256-GCM authenticated encryption with device fingerprint binding:
 * - Key derivation: SHA-256 of device identifier (machine + user + OS)
 * - Encryption: AES-256-GCM with random nonce and authentication tag
 * - Storage format: `enc::v1::<base64(nonce || ciphertext || tag)>`
 * - Fallback: Random localStorage-based fingerprint for non-Tauri environments
 */

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { isTauri } from "@/lib/platform"
import { bytesToHex, safeStorageGet, toErrorMessage } from "@/lib/utils"

const ENCRYPTED_PREFIX_V1 = "enc::v1::"
const ENCRYPTED_PREFIX = "enc::v2::"
const ENCRYPTED_PREFIX_V3 = "enc::v3::"
const FALLBACK_INSTALL_SALT_KEY = "niko_buddy_install_salt_v2"
export const VAULT_REF_PREFIX = "vault::"

// Cache derived key to avoid repeated expensive operations
let cachedKey: CryptoKey | null = null
let cachedFingerprint: string | null = null
let cachedKeyV2: CryptoKey | null = null
let cachedKeyMaterialV2: string | null = null
let cachedDpapiSupported: boolean | null = null
let ephemeralWebFingerprint: string | null = null
let ephemeralWebSalt: string | null = null

/**
 * Retrieve device fingerprint bound to this hardware/user combination (internal key-derivation helper).
 *
 * Security boundary (see `src/lib/device-id.ts`): NEVER re-export or reuse for telemetry/analytics,
 * because the raw fingerprint serves as legacy AES-256 key material.
 *
 * In Tauri environment: invokes Rust command for cryptographically secure fingerprint.
 * In browser-only environment: falls back to localStorage-stored random hex.
 *
 * Note: Fallback fingerprint is not cached to allow re-attempt when Tauri becomes available.
 */
async function getDeviceFingerprint(): Promise<string> {
  // Attempt Tauri-backed fingerprint in desktop environment
  if (isTauri()) {
    if (cachedFingerprint) return cachedFingerprint
    try {
      const fp = await invokeTyped("get_device_fingerprint_cmd")
      if (fp && fp.length >= 64) {
        cachedFingerprint = fp
        return cachedFingerprint
      }
      console.warn("[crypto] Device fingerprint too short, expected ≥64 chars, got:", fp?.length)
    } catch (e) {
      console.warn(
        "[crypto] Failed to get device fingerprint, using fallback:",
        e instanceof Error ? { name: e.name, message: e.message } : toErrorMessage(e),
      )
    }
  }

  // Fallback: generate random fingerprint stored in localStorage
  let fallback = safeStorageGet("niko_buddy_fallback_fingerprint")
  if (!fallback) {
    const buf = new Uint8Array(32)
    crypto.getRandomValues(buf)
    const generated = ephemeralWebFingerprint ?? bytesToHex(buf)
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("niko_buddy_fallback_fingerprint", generated)
      } else {
        ephemeralWebFingerprint = generated
      }
    } catch {
      ephemeralWebFingerprint = generated
    }
    fallback = generated
  }
  // Do not cache fallback fingerprint to allow retry when Tauri is ready
  return fallback
}

async function importAesKeyFromHex(hexKey: string): Promise<CryptoKey> {
  if (typeof hexKey !== "string" || hexKey.length < 64) {
    throw new Error(`Invalid device fingerprint length: ${hexKey?.length ?? 0}`)
  }
  const keyMaterial = new Uint8Array(32)
  for (let i = 0; i < 32; i++) {
    const hexByte = hexKey.slice(i * 2, i * 2 + 2)
    if (!/^[0-9a-f]{2}$/i.test(hexByte)) {
      throw new Error(`Invalid device fingerprint format at position ${i * 2}`)
    }
    keyMaterial[i] = parseInt(hexByte, 16)
  }
  return crypto.subtle.importKey(
    "raw",
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

/**
 * Derive legacy v1 AES-256 key from device fingerprint (decryption compatibility only).
 */
async function getDeviceKey(): Promise<CryptoKey> {
  if (cachedKey) return cachedKey
  const fingerprint = await getDeviceFingerprint()
  const key = await importAesKeyFromHex(fingerprint)
  cachedKey = key
  return key
}

async function getWebFallbackInstallSalt(): Promise<string> {
  let salt = safeStorageGet(FALLBACK_INSTALL_SALT_KEY)
  if (!salt || salt.length < 64) {
    const buf = new Uint8Array(32)
    crypto.getRandomValues(buf)
    const generated = ephemeralWebSalt ?? bytesToHex(buf)
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(FALLBACK_INSTALL_SALT_KEY, generated)
      } else {
        ephemeralWebSalt = generated
      }
      salt = generated
    } catch {
      ephemeralWebSalt = generated
      salt = generated
    }
  }
  return salt
}

async function getDeviceKeyMaterialV2(): Promise<string> {
  if (isTauri()) {
    if (cachedKeyMaterialV2) return cachedKeyMaterialV2
    const km = await invokeTyped("get_device_key_material_v2_cmd")
    if (!km || km.length < 64) {
      throw new Error(`Device v2 key material unavailable or invalid (len=${km?.length ?? 0})`)
    }
    return km
  }
  const fp = await getDeviceFingerprint()
  const salt = await getWebFallbackInstallSalt()
  const encoded = new TextEncoder().encode(`qmai::v2::${fp}::${salt}`)
  const digest = await crypto.subtle.digest("SHA-256", encoded)
  return bytesToHex(new Uint8Array(digest))
}

/** Derive v2 AES-256 key bound to device fingerprint + per-install 256-bit salt. */
async function getDeviceKeyV2(): Promise<CryptoKey> {
  if (isTauri() && cachedKeyV2) return cachedKeyV2
  const material = await getDeviceKeyMaterialV2()
  const key = await importAesKeyFromHex(material)
  if (isTauri()) {
    cachedKeyMaterialV2 = material
    cachedKeyV2 = key
  }
  return key
}

async function isDpapiSupported(): Promise<boolean> {
  if (!isTauri()) return false
  if (cachedDpapiSupported !== null) return cachedDpapiSupported
  try {
    const supported = await invokeTyped("dpapi_is_supported_cmd")
    cachedDpapiSupported = supported === true
  } catch (e) {
    console.warn(
      "[crypto] DPAPI capability probe failed, falling back to AES-256-GCM:",
      e instanceof Error ? e.message : toErrorMessage(e),
    )
    cachedDpapiSupported = false
  }
  return cachedDpapiSupported
}

/**
 * Check if a value is encrypted with our prefix format (`enc::v3::`, `enc::v2::`, or legacy `enc::v1::`).
 */
export function isEncrypted(value: string): boolean {
  return (
    typeof value === "string"
    && (
      value.startsWith(ENCRYPTED_PREFIX_V3)
      || value.startsWith(ENCRYPTED_PREFIX)
      || value.startsWith(ENCRYPTED_PREFIX_V1)
    )
  )
}

/**
 * Check if a stored value is an OS credential vault indirection pointer (`vault::<key>`).
 */
export function isVaultRef(value: string): boolean {
  return typeof value === "string" && value.startsWith(VAULT_REF_PREFIX)
}

/**
 * @deprecated Legacy device-bound encryption helper kept for fallback and decrypting
 * pre-vault `enc::v1::`/`enc::v2::`/`enc::v3::` secrets; desktop primary persistence uses `sealApiKeysInObject`.
 */
export async function encryptString(plaintext: string): Promise<string> {
  if (!plaintext) return plaintext
  if (isEncrypted(plaintext)) return plaintext // Avoid double encryption

  if (await isDpapiSupported()) {
    const dpapiCipher = await invokeTyped("dpapi_encrypt_secret_cmd", { plaintext })
    if (typeof dpapiCipher !== "string" || !dpapiCipher.startsWith(ENCRYPTED_PREFIX_V3)) {
      throw new Error("DPAPI encryption returned invalid ciphertext format")
    }
    return dpapiCipher
  }

  const key = await getDeviceKeyV2()

  // Generate 12-byte random nonce (GCM recommendation)
  const nonce = new Uint8Array(12)
  crypto.getRandomValues(nonce)

  const encoded = new TextEncoder().encode(plaintext)
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    key,
    encoded,
  )

  // Combine: nonce (12 bytes) + ciphertext + auth tag
  const combined = new Uint8Array(nonce.length + ciphertext.byteLength)
  combined.set(nonce, 0)
  combined.set(new Uint8Array(ciphertext), nonce.length)

  // Base64 encode using iterative approach to avoid stack overflow on large data
  let binary = ""
  for (let i = 0; i < combined.length; i++) {
    binary += String.fromCharCode(combined[i])
  }
  const b64 = btoa(binary)
  return ENCRYPTED_PREFIX + b64
}

/**
 * Decrypt an encrypted string (`enc::v3::` Windows DPAPI or `enc::v2::`/`enc::v1::` AES-256-GCM).
 * @param ciphertext Encrypted string with prefix
 * @returns Decrypted plaintext (or original if not encrypted)
 */
export async function decryptString(ciphertext: string): Promise<string> {
  if (!ciphertext) return ciphertext
  if (ciphertext.startsWith(ENCRYPTED_PREFIX_V3)) {
    if (!isTauri()) {
      throw new Error("DPAPI ciphertext (enc::v3::) can only be decrypted in Tauri desktop runtime")
    }
    const decrypted = await invokeTyped("dpapi_decrypt_secret_cmd", { ciphertext })
    if (typeof decrypted !== "string") {
      throw new Error("DPAPI decryption returned invalid plaintext")
    }
    return decrypted
  }

  const isV2 = ciphertext.startsWith(ENCRYPTED_PREFIX)
  const isV1 = !isV2 && ciphertext.startsWith(ENCRYPTED_PREFIX_V1)
  if (!isV2 && !isV1) {
    // Unencrypted plaintext, return as-is for backward compatibility
    return ciphertext
  }

  const data = ciphertext.slice((isV2 ? ENCRYPTED_PREFIX : ENCRYPTED_PREFIX_V1).length)
  const binary = Uint8Array.from(atob(data), c => c.charCodeAt(0))

  if (binary.length < 12) {
    throw new Error("Ciphertext too short")
  }

  const key = isV2 ? await getDeviceKeyV2() : await getDeviceKey()
  const nonce = binary.slice(0, 12)
  const cipherData = binary.slice(12)

  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce },
    key,
    cipherData,
  )

  return new TextDecoder().decode(plaintext)
}

/**
 * Safely encrypt API key, throwing error on failure instead of returning plaintext.
 */
export async function safeEncryptApiKey(plaintext: string): Promise<string> {
  try {
    return await encryptString(plaintext)
  } catch (e) {
    // ISS-20260709-050: 脱敏 — 只记名与 message，禁密钥/原文外泄。
    console.error("[crypto] Encryption failed, refusing to return plaintext:", e instanceof Error ? `${e.name}: ${e.message}` : toErrorMessage(e))
    throw new Error(`API key encryption failed: ${toErrorMessage(e)}`)
  }
}

/**
 * Safely decrypt API key, returning empty string on failure.
 */
export async function safeDecryptApiKey(ciphertext: string): Promise<string> {
  try {
    return await decryptString(ciphertext)
  } catch (e) {
    console.warn(
      "[crypto] Decryption failed, keys may be mismatched:",
      e instanceof Error ? { name: e.name, message: e.message } : toErrorMessage(e),
    )
    // Decryption failed, possibly different device, return empty for re-entry
    return ""
  }
}

// ── Object-level recursive encryption tools ────────────────────────────────────

const API_KEY_FIELD_PATTERN = /api[_-]?key/i

export function isApiKeyField(key: string): boolean {
  return API_KEY_FIELD_PATTERN.test(key)
}

/**
 * @deprecated Legacy recursive AES-256-GCM helper retained for Web fallback compatibility.
 * Desktop persistence should use `sealApiKeysInObject` in `@/lib/credential-ref-helpers`.
 */
export async function encryptApiKeysInObject<T = unknown>(obj: T): Promise<T> {
  if (obj === null || obj === undefined) return obj
  if (typeof obj === "string") return obj
  if (typeof obj !== "object") return obj

  // Handle arrays
  if (Array.isArray(obj)) {
    const results = await Promise.all(obj.map(item => encryptApiKeysInObject(item)))
    return results as unknown as T
  }

  // Handle objects
  const result: Record<string, unknown> = { ...(obj as Record<string, unknown>) }
  for (const [key, value] of Object.entries(result)) {
    if (API_KEY_FIELD_PATTERN.test(key) && typeof value === "string" && value) {
      result[key] = await safeEncryptApiKey(value)
    } else if (typeof value === "object" && value !== null) {
      result[key] = await encryptApiKeysInObject(value)
    }
  }
  return result as T
}

/**
 * @deprecated Legacy recursive AES-256-GCM decryption helper retained for `enc::v1::` compatibility.
 * Prefer `resolveApiKeysInObject` in `@/lib/credential-ref-helpers` which handles both `vault::` and `enc::v1::`.
 */
export async function decryptApiKeysInObject<T = unknown>(obj: T): Promise<T> {
  if (obj === null || obj === undefined) return obj
  if (typeof obj === "string") return obj
  if (typeof obj !== "object") return obj

  // Handle arrays
  if (Array.isArray(obj)) {
    const results = await Promise.all(obj.map(item => decryptApiKeysInObject(item)))
    return results as unknown as T
  }

  // Handle objects
  const result: Record<string, unknown> = { ...(obj as Record<string, unknown>) }
  for (const [key, value] of Object.entries(result)) {
    if (API_KEY_FIELD_PATTERN.test(key) && typeof value === "string" && value) {
      result[key] = await safeDecryptApiKey(value)
    } else if (typeof value === "object" && value !== null) {
      result[key] = await decryptApiKeysInObject(value)
    }
  }
  return result as T
}

// ── Encryption status statistics and migration ────────────────────────────────

/**
 * Count encrypted vs plaintext API key fields in an object tree.
 * Returns total count plus breakdown by encryption status.
 */
export function countApiKeyStatus(obj: unknown): { total: number; encrypted: number; plaintext: number } {
  let total = 0
  let encrypted = 0
  let plaintext = 0

  function walk(value: unknown) {
    if (value === null || value === undefined) return
    if (typeof value === "string") return
    if (typeof value !== "object") return

    if (Array.isArray(value)) {
      value.forEach(walk)
      return
    }

    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (API_KEY_FIELD_PATTERN.test(key) && typeof val === "string") {
        if (val) {
          total++
          if (isEncrypted(val) || isVaultRef(val)) {
            encrypted++
          } else {
            plaintext++
          }
        }
      } else if (typeof val === "object" && val !== null) {
        walk(val)
      }
    }
  }

  walk(obj)
  return { total, encrypted, plaintext }
}
