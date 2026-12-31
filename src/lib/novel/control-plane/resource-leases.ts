// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 多 Agent 资源级租约锁管理器（Issue #117，`.novel/leases.json`）。
 *
 * 设计原则：
 * - 单写者原子持久化：`withProjectLock` + `writeFileAtomic`，损坏 JSON / 非 ENOENT 读盘异常一律 fail-closed；
 * - 资源粒度：`chapter:<N>`、`planning`、`canon` 或自定义安全键（`/^[a-z0-9_:-]{2,64}$/i`）；
 * - 租约冲突 fail-closed：非持有者申请或写入被活跃租约保护的资源时拒绝并返回 `LEASE_CONFLICT`；
 * - 向后兼容单 Agent：当目标资源无活跃租约时 `assertLeaseWritable` 放行写操作。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { isTauri } from "@/lib/platform"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"

const RESOURCE_LEASES_SCHEMA_VERSION = 1 as const
const RESOURCE_LEASES_FILE = ".novel/leases.json"
const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000
const MIN_LEASE_TTL_MS = 1_000
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000

const RESOURCE_KEY_RE = /^[a-z0-9_:-]{2,64}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

let etagFallbackCounter = 0

export interface ResourceLeaseRecord {
  resource: string
  holder: string
  etag: string
  acquiredAt: number
  renewedAt: number
  expiresAt: number
  revision: number
}

export interface ResourceLeaseConflictInfo {
  resource: string
  holder: string
  expiresAt: number
  etag: string
}

export interface ResourceLeasesStore {
  schemaVersion: 1
  leases: Record<string, ResourceLeaseRecord>
  updatedAt: string
}

export interface AcquireResourceLeaseInput {
  resource: string
  holder: string
  ttlMs?: number
  forceTakeoverIfExpired?: boolean
  nowMs?: number
}

export type AcquireResourceLeaseResult =
  | {
      acquired: true
      renewed: boolean
      lease: ResourceLeaseRecord
    }
  | {
      acquired: false
      code: "LEASE_CONFLICT"
      conflict: ResourceLeaseConflictInfo
    }

export interface ReleaseResourceLeaseInput {
  resource: string
  holder: string
  etag?: string
  nowMs?: number
}

export interface RenewResourceLeaseInput {
  resource: string
  holder: string
  etag?: string
  ttlMs?: number
  nowMs?: number
}

export type RenewResourceLeaseResult =
  | {
      renewed: true
      lease: ResourceLeaseRecord
    }
  | {
      renewed: false
      code: "LEASE_NOT_FOUND" | "LEASE_HOLDER_MISMATCH" | "LEASE_ETAG_MISMATCH"
      resource: string
      activeLease?: ResourceLeaseConflictInfo
    }

export type ReleaseResourceLeaseResult =
  | {
      released: true
      resource: string
      holder: string
      etag: string
    }
  | {
      released: false
      code: "LEASE_NOT_FOUND" | "LEASE_HOLDER_MISMATCH" | "LEASE_ETAG_MISMATCH"
      resource: string
      activeLease?: ResourceLeaseConflictInfo
    }

export interface AssertLeaseWritableInput {
  resource: string
  holder?: string
  etag?: string
  nowMs?: number
  readFileText?: (path: string) => Promise<string>
}

export type AssertLeaseWritableResult =
  | {
      ok: true
      leaseEnforced: boolean
      resource: string
      activeLease?: ResourceLeaseRecord
    }
  | {
      ok: false
      code: "LEASE_CONFLICT"
      resource: string
      activeLease: ResourceLeaseRecord
    }

function normalizeProjectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

export function resourceLeasesFilePath(projectPath: string): string {
  return `${normalizeProjectRoot(projectPath)}/${RESOURCE_LEASES_FILE}`
}

function resourceLeasesLockKey(projectPath: string): string {
  return `leases:${normalizeProjectRoot(projectPath)}`
}

function createEmptyResourceLeasesStore(): ResourceLeasesStore {
  return {
    schemaVersion: RESOURCE_LEASES_SCHEMA_VERSION,
    leases: {},
    updatedAt: "",
  }
}

export function validateResourceKey(resource: string): string {
  if (typeof resource !== "string") {
    throw new Error("Invalid lease resource key: must be a string")
  }
  const trimmed = resource.trim()
  if (!RESOURCE_KEY_RE.test(trimmed)) {
    throw new Error(
      `Invalid lease resource key "${resource}": must match /^[a-z0-9_:-]{2,64}$/i`,
    )
  }
  return trimmed
}

function validateLeaseHolder(holder: string): string {
  if (typeof holder !== "string") {
    throw new Error("Invalid lease holder: must be a non-empty string")
  }
  const trimmed = holder.trim()
  if (trimmed.length === 0 || trimmed.length > 128 || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error("Invalid lease holder: must be 1..=128 non-control characters")
  }
  return trimmed
}

function resolveLeaseTtlMs(ttlMs?: number): number {
  if (ttlMs === undefined) return DEFAULT_LEASE_TTL_MS
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs)) {
    throw new Error("Invalid lease ttlMs: must be a finite number")
  }
  const rounded = Math.trunc(ttlMs)
  if (rounded < MIN_LEASE_TTL_MS || rounded > MAX_LEASE_TTL_MS) {
    throw new Error(
      `Invalid lease ttlMs (${ttlMs}): must be within ${MIN_LEASE_TTL_MS}..=${MAX_LEASE_TTL_MS}`,
    )
  }
  return rounded
}

function resolveNowMs(nowMs?: number): number {
  if (nowMs === undefined) return Date.now()
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
    throw new Error("Invalid nowMs: must be a non-negative finite number")
  }
  return Math.trunc(nowMs)
}

function generateLeaseEtag(revision: number, nowMs: number): string {
  etagFallbackCounter += 1
  const cryptoObj = globalThis.crypto
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    const token = cryptoObj.randomUUID().replace(/-/g, "").slice(0, 12)
    return `lease-r${revision}-${nowMs.toString(36)}-${token}`
  }
  return `lease-r${revision}-${nowMs.toString(36)}-${etagFallbackCounter.toString(36)}`
}

function isMissingStoreFileError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

function parseLeaseRecord(key: string, raw: unknown): ResourceLeaseRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Corrupt ${RESOURCE_LEASES_FILE}: lease "${key}" must be an object`)
  }
  const rec = raw as Record<string, unknown>
  if (
    typeof rec.resource !== "string" ||
    !RESOURCE_KEY_RE.test(rec.resource) ||
    typeof rec.holder !== "string" ||
    rec.holder.trim().length === 0 ||
    typeof rec.etag !== "string" ||
    rec.etag.trim().length === 0 ||
    typeof rec.acquiredAt !== "number" ||
    !Number.isFinite(rec.acquiredAt) ||
    typeof rec.expiresAt !== "number" ||
    !Number.isFinite(rec.expiresAt)
  ) {
    throw new Error(`Corrupt ${RESOURCE_LEASES_FILE}: invalid lease record for "${key}"`)
  }
  const renewedAt =
    typeof rec.renewedAt === "number" && Number.isFinite(rec.renewedAt)
      ? rec.renewedAt
      : rec.acquiredAt
  const revision =
    typeof rec.revision === "number" && Number.isSafeInteger(rec.revision) && rec.revision >= 1
      ? rec.revision
      : 1
  return {
    resource: rec.resource,
    holder: rec.holder,
    etag: rec.etag,
    acquiredAt: rec.acquiredAt,
    renewedAt,
    expiresAt: rec.expiresAt,
    revision,
  }
}

function parseLeasesStoreRaw(raw: string): ResourceLeasesStore {
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""))
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Corrupt ${RESOURCE_LEASES_FILE}: root must be a JSON object`)
  }
  const obj = parsed as Record<string, unknown>
  if (obj.schemaVersion !== RESOURCE_LEASES_SCHEMA_VERSION) {
    throw new Error(
      `Corrupt ${RESOURCE_LEASES_FILE}: unsupported schemaVersion ${String(obj.schemaVersion)}`,
    )
  }
  if (!obj.leases || typeof obj.leases !== "object" || Array.isArray(obj.leases)) {
    throw new Error(`Corrupt ${RESOURCE_LEASES_FILE}: leases field must be an object`)
  }
  const leases: Record<string, ResourceLeaseRecord> = {}
  for (const [key, value] of Object.entries(obj.leases as Record<string, unknown>)) {
    const record = parseLeaseRecord(key, value)
    leases[record.resource] = record
  }
  return {
    schemaVersion: RESOURCE_LEASES_SCHEMA_VERSION,
    leases,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  }
}

function isTauriIpcUnavailableOutsideTauri(err: unknown): boolean {
  if (isTauri()) return false
  const msg = toErrorMessage(err)
  return (
    msg.includes("window is not defined")
    || msg.includes("__TAURI_INTERNALS__")
    || msg.includes("tauri unavailable")
    || msg.includes("Cannot read properties of undefined (reading 'invoke')")
  )
}

async function readLeasesStoreUnlocked(
  projectPath: string,
  readFileText: (path: string) => Promise<string> = readFile,
): Promise<ResourceLeasesStore> {
  const filePath = resourceLeasesFilePath(projectPath)
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isMissingStoreFileError(err)) {
      return createEmptyResourceLeasesStore()
    }
    if (readFileText === readFile && isTauriIpcUnavailableOutsideTauri(err)) {
      return createEmptyResourceLeasesStore()
    }
    const detail = toErrorMessage(err)
    logger.warn("resource-leases", "Failed to read leases.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Failed to read ${RESOURCE_LEASES_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) {
    throw new Error(`Corrupt ${RESOURCE_LEASES_FILE}: file is empty`)
  }
  try {
    return parseLeasesStoreRaw(raw)
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("resource-leases", "Corrupt leases.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(detail.startsWith("Corrupt ") ? detail : `Corrupt ${RESOURCE_LEASES_FILE}: ${detail}`)
  }
}

async function writeLeasesStoreUnlocked(
  projectPath: string,
  store: ResourceLeasesStore,
  nowMs: number,
): Promise<void> {
  const root = normalizeProjectRoot(projectPath)
  await createDirectory(`${root}/.novel`)
  const payload: ResourceLeasesStore = {
    schemaVersion: RESOURCE_LEASES_SCHEMA_VERSION,
    leases: store.leases,
    updatedAt: new Date(nowMs).toISOString(),
  }
  await writeFileAtomic(
    resourceLeasesFilePath(projectPath),
    `${JSON.stringify(payload, null, 2)}\n`,
  )
}

function pruneExpiredLeases(
  leases: Record<string, ResourceLeaseRecord>,
  nowMs: number,
  skipResource?: string,
): { active: Record<string, ResourceLeaseRecord>; prunedCount: number } {
  const active: Record<string, ResourceLeaseRecord> = {}
  let prunedCount = 0
  for (const [key, lease] of Object.entries(leases)) {
    if (lease.expiresAt <= nowMs && key !== skipResource) {
      prunedCount += 1
      continue
    }
    active[key] = lease
  }
  return { active, prunedCount }
}

function toConflictInfo(lease: ResourceLeaseRecord): ResourceLeaseConflictInfo {
  return {
    resource: lease.resource,
    holder: lease.holder,
    expiresAt: lease.expiresAt,
    etag: lease.etag,
  }
}

/**
 * 申请或续约资源级写租约。
 * - 自动清理过期租约（`expiresAt <= nowMs`）；
 * - 同一 `holder` 重复申请则续约 TTL 并推进 `etag`；
 * - 若被其他活跃 `holder` 持有则 fail-closed 返回 `LEASE_CONFLICT`。
 */
export async function acquireResourceLease(
  projectPath: string,
  input: AcquireResourceLeaseInput,
): Promise<AcquireResourceLeaseResult> {
  const resource = validateResourceKey(input.resource)
  const holder = validateLeaseHolder(input.holder)
  const ttlMs = resolveLeaseTtlMs(input.ttlMs)
  const nowMs = resolveNowMs(input.nowMs)
  const allowTakeoverExpired = input.forceTakeoverIfExpired !== false

  return withProjectLock(resourceLeasesLockKey(projectPath), async () => {
    const store = await readLeasesStoreUnlocked(projectPath)
    const previous = store.leases[resource]
    const isPreviousExpired = previous !== undefined && previous.expiresAt <= nowMs

    if (previous && !isPreviousExpired && previous.holder !== holder) {
      return {
        acquired: false,
        code: "LEASE_CONFLICT",
        conflict: toConflictInfo(previous),
      }
    }

    if (previous && isPreviousExpired && !allowTakeoverExpired && previous.holder !== holder) {
      return {
        acquired: false,
        code: "LEASE_CONFLICT",
        conflict: toConflictInfo(previous),
      }
    }

    const { active } = pruneExpiredLeases(store.leases, nowMs)
    const renewed = Boolean(previous && !isPreviousExpired && previous.holder === holder)
    const nextRevision = (previous?.revision ?? 0) + 1
    const nextLease: ResourceLeaseRecord = {
      resource,
      holder,
      etag: generateLeaseEtag(nextRevision, nowMs),
      acquiredAt: renewed && previous ? previous.acquiredAt : nowMs,
      renewedAt: nowMs,
      expiresAt: nowMs + ttlMs,
      revision: nextRevision,
    }

    active[resource] = nextLease
    await writeLeasesStoreUnlocked(
      projectPath,
      { ...store, leases: active },
      nowMs,
    )
    return {
      acquired: true,
      renewed,
      lease: nextLease,
    }
  })
}

/**
 * 释放资源级写租约。
 * - 非持有者或 `etag` 不匹配一律拒绝（`LEASE_HOLDER_MISMATCH` / `LEASE_ETAG_MISMATCH`）。
 */
export async function releaseResourceLease(
  projectPath: string,
  input: ReleaseResourceLeaseInput,
): Promise<ReleaseResourceLeaseResult> {
  const resource = validateResourceKey(input.resource)
  const holder = validateLeaseHolder(input.holder)
  const nowMs = resolveNowMs(input.nowMs)

  return withProjectLock(resourceLeasesLockKey(projectPath), async () => {
    const store = await readLeasesStoreUnlocked(projectPath)
    const existing = store.leases[resource]
    if (!existing || existing.expiresAt <= nowMs) {
      if (existing) {
        const { active } = pruneExpiredLeases(store.leases, nowMs)
        await writeLeasesStoreUnlocked(projectPath, { ...store, leases: active }, nowMs)
      }
      return {
        released: false,
        code: "LEASE_NOT_FOUND",
        resource,
      }
    }

    if (existing.holder !== holder) {
      return {
        released: false,
        code: "LEASE_HOLDER_MISMATCH",
        resource,
        activeLease: toConflictInfo(existing),
      }
    }

    if (input.etag !== undefined && existing.etag !== input.etag) {
      return {
        released: false,
        code: "LEASE_ETAG_MISMATCH",
        resource,
        activeLease: toConflictInfo(existing),
      }
    }

    const { active } = pruneExpiredLeases(store.leases, nowMs)
    delete active[resource]
    await writeLeasesStoreUnlocked(projectPath, { ...store, leases: active }, nowMs)
    return {
      released: true,
      resource,
      holder,
      etag: existing.etag,
    }
  })
}

/**
 * 写前租约守卫（供 `chapter.write` / `draft.patch` / `chapter.commit_bundle` 调用）。
 * - 若目标资源无活跃租约则放行（向后兼容单 Agent 工作流）；
 * - 若存在活跃租约则强制要求匹配 `holder`（以及显式传入时的 `etag`），否则返回 `LEASE_CONFLICT`。
 */
export async function assertLeaseWritable(
  projectPath: string,
  input: AssertLeaseWritableInput,
): Promise<AssertLeaseWritableResult> {
  const resource = validateResourceKey(input.resource)
  const nowMs = resolveNowMs(input.nowMs)
  return withProjectLock(resourceLeasesLockKey(projectPath), async () => {
    const store = await readLeasesStoreUnlocked(projectPath, input.readFileText)
    const existing = store.leases[resource]

    if (!existing || existing.expiresAt <= nowMs) {
      return {
        ok: true,
        leaseEnforced: false,
        resource,
      }
    }

    const candidateHolder = typeof input.holder === "string" ? input.holder.trim() : ""
    if (!candidateHolder || candidateHolder !== existing.holder) {
      return {
        ok: false,
        code: "LEASE_CONFLICT",
        resource,
        activeLease: existing,
      }
    }

    if (input.etag !== undefined && input.etag !== existing.etag) {
      return {
        ok: false,
        code: "LEASE_CONFLICT",
        resource,
        activeLease: existing,
      }
    }

    return {
      ok: true,
      leaseEnforced: true,
      resource,
      activeLease: existing,
    }
  })
}

/**
 * 显式续约已持有的活跃资源租约（#217-6）。
 * - 仅当目标资源存在未过期租约且 `holder`（以及显式传入的 `etag`）严格匹配时续期并轮换 `etag`；
 * - 不会静默新抢占不存在或已过期的租约（返回 `LEASE_NOT_FOUND`）。
 */
export async function renewResourceLease(
  projectPath: string,
  input: RenewResourceLeaseInput,
): Promise<RenewResourceLeaseResult> {
  const resource = validateResourceKey(input.resource)
  const holder = validateLeaseHolder(input.holder)
  const ttlMs = resolveLeaseTtlMs(input.ttlMs)
  const nowMs = resolveNowMs(input.nowMs)

  return withProjectLock(resourceLeasesLockKey(projectPath), async () => {
    const store = await readLeasesStoreUnlocked(projectPath)
    const existing = store.leases[resource]
    if (!existing || existing.expiresAt <= nowMs) {
      if (existing) {
        const { active } = pruneExpiredLeases(store.leases, nowMs)
        await writeLeasesStoreUnlocked(projectPath, { ...store, leases: active }, nowMs)
      }
      return {
        renewed: false,
        code: "LEASE_NOT_FOUND",
        resource,
      }
    }

    if (existing.holder !== holder) {
      return {
        renewed: false,
        code: "LEASE_HOLDER_MISMATCH",
        resource,
        activeLease: toConflictInfo(existing),
      }
    }

    if (input.etag !== undefined && existing.etag !== input.etag) {
      return {
        renewed: false,
        code: "LEASE_ETAG_MISMATCH",
        resource,
        activeLease: toConflictInfo(existing),
      }
    }

    const { active } = pruneExpiredLeases(store.leases, nowMs)
    const nextRevision = existing.revision + 1
    const nextLease: ResourceLeaseRecord = {
      resource,
      holder,
      etag: generateLeaseEtag(nextRevision, nowMs),
      acquiredAt: existing.acquiredAt,
      renewedAt: nowMs,
      expiresAt: nowMs + ttlMs,
      revision: nextRevision,
    }
    active[resource] = nextLease
    await writeLeasesStoreUnlocked(
      projectPath,
      { ...store, leases: active },
      nowMs,
    )
    return {
      renewed: true,
      lease: nextLease,
    }
  })
}

/** 列出所有未过期的活跃资源租约（按 resource 字典序排列）。 */
export async function listActiveResourceLeases(
  projectPath: string,
  nowMs?: number,
): Promise<ResourceLeaseRecord[]> {
  const now = resolveNowMs(nowMs)
  return withProjectLock(resourceLeasesLockKey(projectPath), async () => {
    const store = await readLeasesStoreUnlocked(projectPath)
    return Object.values(store.leases)
      .filter((lease) => lease.expiresAt > now)
      .sort((a, b) => a.resource.localeCompare(b.resource))
  })
}
