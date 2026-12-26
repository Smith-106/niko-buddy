/**
 * OS Credential Vault reference indirection helpers (P0-1).
 *
 * Persists API secrets inside the OS keyring (`credential_vault`) when running in
 * Tauri and writes only opaque `vault::llm-key:<storeKey>:<fieldPath>` pointers into
 * `app-state.json`. Falls back to legacy `enc::v1::` device-bound encryption in Web mode
 * or when the OS credential store is unavailable/fails, preserving non-breaking reads for
 * both `vault::` and `enc::v1::` entries.
 */

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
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

export interface VaultDegradationState {
  degraded: boolean
  reason: string | null
  failedKeyCount: number
  lastDegradedAt: string | null
}

type VaultDegradationListener = (state: VaultDegradationState) => void

let vaultDegradationState: VaultDegradationState = {
  degraded: false,
  reason: null,
  failedKeyCount: 0,
  lastDegradedAt: null,
}

const vaultDegradationListeners = new Set<VaultDegradationListener>()

function notifyVaultDegradationListeners(): void {
  const snapshot: VaultDegradationState = { ...vaultDegradationState }
  for (const listener of vaultDegradationListeners) {
    try {
      listener(snapshot)
    } catch (err) {
      logger.warn("credential-ref", "vault degradation listener threw", {
        error: toErrorMessage(err),
      })
    }
  }
}

export function getVaultDegradationState(): VaultDegradationState {
  return { ...vaultDegradationState }
}

export function subscribeVaultDegradation(listener: VaultDegradationListener): () => void {
  vaultDegradationListeners.add(listener)
  return () => {
    vaultDegradationListeners.delete(listener)
  }
}

export function clearVaultDegradationState(): void {
  if (!vaultDegradationState.degraded && vaultDegradationState.failedKeyCount === 0) return
  vaultDegradationState = {
    degraded: false,
    reason: null,
    failedKeyCount: 0,
    lastDegradedAt: null,
  }
  notifyVaultDegradationListeners()
}

function recordVaultDegradation(reason: string): void {
  vaultDegradationState = {
    degraded: true,
    reason,
    failedKeyCount: vaultDegradationState.failedKeyCount + 1,
    lastDegradedAt: new Date().toISOString(),
  }
  notifyVaultDegradationListeners()
}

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
    return Boolean(await invokeTyped("vault_status"))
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
      await invokeTyped("vault_put_secret", { key: vaultKey, secret: plaintext })
      return `${VAULT_REF_PREFIX}${vaultKey}`
    } catch (err) {
      const detail = toErrorMessage(err)
      logger.warn("credential-ref", "vault_put_secret failed, falling back to enc::v2 encryption", {
        vaultKey,
        error: detail,
      })
      console.warn(
        "[credential-ref] vault_put_secret failed, falling back to device-bound encryption:",
        detail,
      )
      recordVaultDegradation(detail)
    }
  } else if (isTauri()) {
    const detail = "OS keyring unavailable; stored with device-bound enc::v2 fallback"
    logger.warn("credential-ref", detail, { vaultKey })
    recordVaultDegradation(detail)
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
            await invokeTyped("vault_delete_secret", {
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
      // Option C KPI-C2B-01: 零 WebView 密钥暴露，仅做存在性探测并保留不透明 vault::llm-key:... 指针，
      // 真实密钥仅由 Rust safe_http 代理层在内存注入。
      const exists = Boolean(await invokeTyped("vault_has_secret", { key: vaultKey }))
      return exists ? rawVal : ""
    } catch (err) {
      const detail = toErrorMessage(err)
      console.warn("[credential-ref] vault_has_secret failed:", detail)
      recordVaultDegradation(`vault-probe-failed: ${detail}`)
      return ""
    }
  }
  if (isEncrypted(rawVal)) {
    if (isTauri()) {
      recordVaultDegradation("persisted-enc-fallback")
    }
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
): Promise<{ changed: boolean; value: T; failedCount: number }> {
  if (!hasUnmigratedSecrets(raw, vaultAvailable)) {
    return { changed: false, value: raw, failedCount: 0 }
  }
  let changed = false
  let failedCount = 0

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
            await invokeTyped("vault_put_secret", { key: vaultKey, secret: plaintext })
            out[key] = `${VAULT_REF_PREFIX}${vaultKey}`
            changed = true
          } catch (err) {
            const detail = toErrorMessage(err)
            failedCount += 1
            recordVaultDegradation(detail)
            console.warn(
              "[credential-ref] keeping legacy encrypted secret after migration failure:",
              detail,
            )
          }
        } else {
          const vaultKey = buildVaultSecretKey(storeKey, nextPath)
          const stored = await storeSecretWithFallback(vaultKey, val, vaultAvailable)
          if (vaultAvailable && !isVaultRef(stored)) {
            failedCount += 1
          }
          out[key] = stored
          changed = true
        }
      } else if (typeof val === "object" && val !== null) {
        out[key] = await walk(val, nextPath)
      }
    }
    return out as U
  }

  const nextVal = await walk(raw, "")
  return { changed, value: nextVal, failedCount }
}
