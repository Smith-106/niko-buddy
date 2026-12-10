/**
 * OS Credential Vault reference indirection helpers (P0-1).
 *
 * Persists API secrets inside the OS keyring (`credential_vault`) when running in
 * Tauri and writes only opaque `vault::llm-key:<storeKey>:<fieldPath>` pointers into
 * `app-state.json`. Falls back to legacy `enc::v1::` device-bound encryption in Web mode
 * or when the OS credential store is unavailable/fails, preserving non-breaking reads for
 * both `vault::` and `enc::v1::` entries.
 */

import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/platform"
import {
  decryptString,
  encryptString,
  isApiKeyField,
  isEncrypted,
  isVaultRef,
  VAULT_REF_PREFIX,
} from "@/lib/crypto"
import { logger, toErrorMessage } from "@/lib/utils"

const VAULT_LLM_KEY_PREFIX = "llm-key:"

export { VAULT_REF_PREFIX, isVaultRef }

/** Sanitize a single key segment into `[A-Za-z0-9._-]` accepted by `credential_vault::account_for`. */
export function sanitizeVaultSegment(segment: string): string {
  const cleaned = segment.replace(/[^A-Za-z0-9._-]/g, "_")
  return cleaned.length > 0 ? cleaned : "_"
}

/** Build deterministic WebView-allowlisted OS vault key: `llm-key:<storeKey>:<fieldPath>`. */
export function buildVaultSecretKey(storeKey: string, fieldPath: string): string {
  const safeStore = sanitizeVaultSegment(storeKey)
  const safePath = fieldPath
    .split(".")
    .filter((p) => p.length > 0)
    .map(sanitizeVaultSegment)
    .join(".")
  return `${VAULT_LLM_KEY_PREFIX}${safeStore}:${safePath || "apiKey"}`
}

/** Probe whether OS keyring storage is active in the current desktop session. */
export async function isOsVaultAvailable(): Promise<boolean> {
  if (!isTauri()) return false
  try {
    return Boolean(await invoke<boolean>("vault_status"))
  } catch {
    return false
  }
}

async function storeSecretWithFallback(
  vaultKey: string,
  plaintext: string,
  vaultAvailable: boolean,
): Promise<string> {
  if (vaultAvailable) {
    try {
      await invoke<string>("vault_put_secret", { key: vaultKey, secret: plaintext })
      return `${VAULT_REF_PREFIX}${vaultKey}`
    } catch (err) {
      console.warn(
        "[credential-ref] vault_put_secret failed, falling back to device-bound encryption:",
        toErrorMessage(err),
      )
    }
  }
  return encryptString(plaintext)
}

interface VaultRevocationFailure {
  fieldPath: string
  vaultKey: string
  error: string
}

async function sealWalk<T>(
  value: T,
  storeKey: string,
  pathPrefix: string,
  vaultAvailable: boolean,
  revocationFailures: VaultRevocationFailure[],
): Promise<T> {
  if (value === null || value === undefined || typeof value !== "object") {
    return value
  }
  if (Array.isArray(value)) {
    const out = await Promise.all(
      value.map((item, idx) =>
        sealWalk(
          item,
          storeKey,
          pathPrefix ? `${pathPrefix}.${idx}` : `${idx}`,
          vaultAvailable,
          revocationFailures,
        ),
      ),
    )
    return out as unknown as T
  }

  const result: Record<string, unknown> = { ...(value as Record<string, unknown>) }
  for (const [key, fieldVal] of Object.entries(result)) {
    const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key
    if (isApiKeyField(key) && typeof fieldVal === "string") {
      if (!fieldVal) {
        if (vaultAvailable) {
          const vaultKey = buildVaultSecretKey(storeKey, nextPath)
          try {
            await invoke<boolean>("vault_delete_secret", {
              key: vaultKey,
            })
          } catch (err) {
            const detail = toErrorMessage(err)
            logger.error("credential-ref", "vault_delete_secret failed while revoking cleared API key", {
              storeKey,
              fieldPath: nextPath,
              vaultKey,
              error: detail,
            })
            revocationFailures.push({
              fieldPath: nextPath,
              vaultKey,
              error: detail,
            })
          }
        }
        continue
      }
      if (isVaultRef(fieldVal) || isEncrypted(fieldVal)) {
        result[key] = fieldVal
        continue
      }
      const vaultKey = buildVaultSecretKey(storeKey, nextPath)
      result[key] = await storeSecretWithFallback(vaultKey, fieldVal, vaultAvailable)
    } else if (typeof fieldVal === "object" && fieldVal !== null) {
      result[key] = await sealWalk(fieldVal, storeKey, nextPath, vaultAvailable, revocationFailures)
    }
  }
  return result as T
}

/**
 * Seal all API key fields in an object before writing it to `app-state.json`.
 * Uses `vault::llm-key:<storeKey>:<fieldPath>` when OS vault is available, otherwise `enc::v1::`.
 */
export async function sealApiKeysInObject<T = unknown>(obj: T, storeKey: string): Promise<T> {
  if (obj === null || obj === undefined || typeof obj !== "object") return obj
  const vaultAvailable = await isOsVaultAvailable()
  const revocationFailures: VaultRevocationFailure[] = []
  const sealed = await sealWalk(obj, storeKey, "", vaultAvailable, revocationFailures)
  if (revocationFailures.length > 0) {
    const summary = revocationFailures
      .map((item) => `${item.fieldPath} (${item.vaultKey}): ${item.error}`)
      .join("; ")
    throw new Error(`[credential-ref] failed to revoke cleared API key(s) from OS vault: ${summary}`)
  }
  return sealed
}

async function resolveApiKeyString(rawVal: string): Promise<string> {
  if (isVaultRef(rawVal)) {
    const vaultKey = rawVal.slice(VAULT_REF_PREFIX.length)
    if (!vaultKey || !isTauri()) return ""
    try {
      return (await invoke<string | null>("vault_get_secret", { key: vaultKey })) ?? ""
    } catch (err) {
      console.warn("[credential-ref] vault_get_secret failed:", toErrorMessage(err))
      return ""
    }
  }
  if (isEncrypted(rawVal)) {
    try {
      return await decryptString(rawVal)
    } catch (err) {
      console.warn("[credential-ref] legacy decryption failed:", toErrorMessage(err))
      return ""
    }
  }
  return rawVal
}

interface ApiKeyResolveSlot {
  target: Record<string, unknown>
  key: string
  rawVal: string
}

function cloneAndCollectApiKeySlots(value: unknown, slots: ApiKeyResolveSlot[]): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value
  if (Array.isArray(value)) {
    return value.map((item) => cloneAndCollectApiKeySlots(item, slots))
  }
  const cloned: Record<string, unknown> = {}
  for (const [key, fieldVal] of Object.entries(value as Record<string, unknown>)) {
    if (isApiKeyField(key) && typeof fieldVal === "string" && fieldVal) {
      cloned[key] = fieldVal
      slots.push({ target: cloned, key, rawVal: fieldVal })
    } else if (typeof fieldVal === "object" && fieldVal !== null) {
      cloned[key] = cloneAndCollectApiKeySlots(fieldVal, slots)
    } else {
      cloned[key] = fieldVal
    }
  }
  return cloned
}

/**
 * Resolve all API key fields (`vault::` pointers and legacy `enc::v1::` ciphertexts) back to memory.
 * 收集整棵对象树的所有密钥槽位后经 Promise.all 并发解密，消除串行 OS keyring 往返耗时。
 */
export async function resolveApiKeysInObject<T = unknown>(obj: T): Promise<T> {
  if (obj === null || obj === undefined || typeof obj !== "object") return obj
  const slots: ApiKeyResolveSlot[] = []
  const cloned = cloneAndCollectApiKeySlots(obj, slots)
  if (slots.length > 0) {
    const resolvedValues = await Promise.all(slots.map((slot) => resolveApiKeyString(slot.rawVal)))
    for (let i = 0; i < slots.length; i++) {
      slots[i].target[slots[i].key] = resolvedValues[i]
    }
  }
  return cloned as T
}

/** Return `true` when an object holds plaintext keys or (with OS vault active) unmigrated `enc::v1::` keys. */
export function hasUnmigratedSecrets(obj: unknown, vaultAvailable: boolean): boolean {
  let found = false
  function walk(v: unknown): void {
    if (found || v === null || v === undefined || typeof v !== "object") return
    if (Array.isArray(v)) {
      v.forEach(walk)
      return
    }
    for (const [key, val] of Object.entries(v as Record<string, unknown>)) {
      if (isApiKeyField(key) && typeof val === "string") {
        if (!val || isVaultRef(val)) continue
        if (!isEncrypted(val) || vaultAvailable) {
          found = true
          return
        }
      } else if (typeof val === "object" && val !== null) {
        walk(val)
        if (found) return
      }
    }
  }
  walk(obj)
  return found
}

/**
 * Idempotently migrate plaintext and `enc::v1::` secrets in a raw config object to `vault::` refs
 * (or `enc::v1::` if vault is unavailable). Preserves existing `enc::v1::` values if vault write or decryption fails.
 */
export async function migrateConfigSecrets<T>(
  raw: T,
  storeKey: string,
  vaultAvailable: boolean,
): Promise<{ changed: boolean; value: T }> {
  if (!hasUnmigratedSecrets(raw, vaultAvailable)) {
    return { changed: false, value: raw }
  }
  let changed = false

  async function walk<U>(node: U, pathPrefix: string): Promise<U> {
    if (node === null || node === undefined || typeof node !== "object") return node
    if (Array.isArray(node)) {
      const items = await Promise.all(
        node.map((item, idx) =>
          walk(item, pathPrefix ? `${pathPrefix}.${idx}` : `${idx}`),
        ),
      )
      return items as unknown as U
    }
    const out: Record<string, unknown> = { ...(node as Record<string, unknown>) }
    for (const [key, val] of Object.entries(out)) {
      const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key
      if (isApiKeyField(key) && typeof val === "string") {
        if (!val || isVaultRef(val)) continue
        if (isEncrypted(val)) {
          if (!vaultAvailable) continue
          try {
            const plaintext = await decryptString(val)
            if (!plaintext) continue
            const vaultKey = buildVaultSecretKey(storeKey, nextPath)
            await invoke<string>("vault_put_secret", { key: vaultKey, secret: plaintext })
            out[key] = `${VAULT_REF_PREFIX}${vaultKey}`
            changed = true
          } catch (err) {
            console.warn(
              "[credential-ref] keeping legacy encrypted secret after migration failure:",
              toErrorMessage(err),
            )
          }
        } else {
          const vaultKey = buildVaultSecretKey(storeKey, nextPath)
          out[key] = await storeSecretWithFallback(vaultKey, val, vaultAvailable)
          changed = true
        }
      } else if (typeof val === "object" && val !== null) {
        out[key] = await walk(val, nextPath)
      }
    }
    return out as U
  }

  const nextVal = await walk(raw, "")
  return { changed, value: nextVal }
}
