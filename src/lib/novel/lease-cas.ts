/**
 * lease-cas.ts — 确定性零 LLM 执行租约（LeaseToken）与乐观 CAS 修订号守卫（MOD-15）。
 *
 * 职责：
 *   - 防止并发主控运行（main-control）对同一项目交错写入；
 *   - 防止陈旧写者（stale revision）静默覆盖较新的 stage-output-journal / 状态记录；
 *   - 纯机械确定性：零 IO、零网络、零 LLM 调用。
 */

export const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000

export interface LeaseToken {
  readonly leaseId: string
  readonly scope: string
  readonly holder: string
  readonly casRevision: number
  readonly acquiredAt: number
  readonly expiresAt: number
}

export interface LeaseAcquireOptions {
  scope: string
  holder?: string
  now?: number
  ttlMs?: number
  leaseId?: string
}

export class CasConflictError extends Error {
  readonly scope: string
  readonly expectedRevision: number
  readonly actualRevision: number

  constructor(scope: string, expectedRevision: number, actualRevision: number, detail?: string) {
    super(
      detail ??
        `CAS revision conflict on "${scope}": expected ${expectedRevision}, actual ${actualRevision}`,
    )
    this.name = "CasConflictError"
    this.scope = scope
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
  }
}

export class LeaseConflictError extends Error {
  readonly scope: string
  readonly activeHolder: string
  readonly expiresAt: number

  constructor(scope: string, activeHolder: string, expiresAt: number, detail?: string) {
    super(
      detail ??
        `Lease conflict on "${scope}": active lease held by "${activeHolder}" until ${expiresAt}`,
    )
    this.name = "LeaseConflictError"
    this.scope = scope
    this.activeHolder = activeHolder
    this.expiresAt = expiresAt
  }
}

export function isLeaseExpired(lease: Pick<LeaseToken, "expiresAt">, now = Date.now()): boolean {
  return lease.expiresAt <= now
}

export function nextCasRevision(currentRevision?: number): number {
  const base = typeof currentRevision === "number" && Number.isInteger(currentRevision) && currentRevision >= 0
    ? currentRevision
    : 0
  return base + 1
}

/** 校验预期修订号与当前实测修订号一致；通过则返回单调递增的下一修订号，否则抛出 `CasConflictError`。 */
export function assertCasRevision(
  scope: string,
  expectedRevision: number,
  actualRevision: number,
): number {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new CasConflictError(scope, expectedRevision, actualRevision, `Invalid expected CAS revision on "${scope}": ${expectedRevision}`)
  }
  if (expectedRevision !== actualRevision) {
    throw new CasConflictError(scope, expectedRevision, actualRevision)
  }
  return nextCasRevision(actualRevision)
}

/** 乐观比较并交换状态载荷：要求 `currentState.casRevision ?? 0 === expectedRevision`，返回带下一修订号的新状态。 */
export function compareAndSwapState<T extends { casRevision?: number }>(
  scope: string,
  currentState: T | null | undefined,
  expectedRevision: number,
  nextState: Omit<T, "casRevision">,
): T & { casRevision: number } {
  const actualRevision = currentState?.casRevision ?? 0
  const nextRevision = assertCasRevision(scope, expectedRevision, actualRevision)
  return {
    ...nextState,
    casRevision: nextRevision,
  } as T & { casRevision: number }
}

interface LeaseRegistryEntry {
  lease: LeaseToken | null
  revision: number
}

export interface LeaseRegistry {
  acquire(options: LeaseAcquireOptions): LeaseToken
  verify(token: LeaseToken, now?: number): LeaseToken
  renew(token: LeaseToken, now?: number, ttlMs?: number): LeaseToken
  release(token: Pick<LeaseToken, "scope" | "leaseId">): boolean
  peek(scope: string, now?: number): LeaseToken | null
  currentRevision(scope: string): number
  clear(): void
}

function sanitizeLeaseTtlMs(ttlMs?: number): number {
  return typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
    ? ttlMs
    : DEFAULT_LEASE_TTL_MS
}

export function createLeaseRegistry(): LeaseRegistry {
  const entries = new Map<string, LeaseRegistryEntry>()
  let seq = 0

  const acquire = (options: LeaseAcquireOptions): LeaseToken => {
    const scope = options.scope.trim()
    if (!scope) throw new LeaseConflictError("(empty)", "", 0, "Lease scope must be non-empty")
    const now = options.now ?? Date.now()
    const ttlMs = sanitizeLeaseTtlMs(options.ttlMs)
    const entry = entries.get(scope) ?? { lease: null, revision: 0 }
    seq += 1
    const holder = options.holder?.trim() || `holder-${seq}`
    const leaseId = options.leaseId?.trim() || `lease-${seq}`

    if (entry.lease && !isLeaseExpired(entry.lease, now)) {
      throw new LeaseConflictError(scope, entry.lease.holder, entry.lease.expiresAt)
    }

    const nextRev = nextCasRevision(entry.revision)
    const lease: LeaseToken = {
      leaseId,
      scope,
      holder,
      casRevision: nextRev,
      acquiredAt: now,
      expiresAt: now + ttlMs,
    }
    entries.set(scope, { lease, revision: nextRev })
    return lease
  }

  const verify = (token: LeaseToken, now = Date.now()): LeaseToken => {
    const entry = entries.get(token.scope)
    if (isLeaseExpired(token, now)) {
      throw new LeaseConflictError(
        token.scope,
        entry?.lease?.holder ?? token.holder,
        token.expiresAt,
        `Lease "${token.leaseId}" on "${token.scope}" expired at ${token.expiresAt}`,
      )
    }
    if (!entry) {
      throw new LeaseConflictError(
        token.scope,
        token.holder,
        token.expiresAt,
        `Unknown lease scope "${token.scope}" for "${token.leaseId}"`,
      )
    }
    if (entry.revision !== token.casRevision) {
      throw new CasConflictError(token.scope, token.casRevision, entry.revision)
    }
    if (!entry.lease || entry.lease.leaseId !== token.leaseId) {
      throw new LeaseConflictError(
        token.scope,
        entry.lease?.holder ?? token.holder,
        entry.lease?.expiresAt ?? token.expiresAt,
        `Lease "${token.leaseId}" on "${token.scope}" is no longer active`,
      )
    }
    return token
  }

  const renew = (token: LeaseToken, now = Date.now(), ttlMs?: number): LeaseToken => {
    verify(token, now)
    const entry = entries.get(token.scope)
    const nextRev = nextCasRevision(entry?.revision ?? token.casRevision)
    const updated: LeaseToken = {
      ...token,
      casRevision: nextRev,
      expiresAt: now + sanitizeLeaseTtlMs(ttlMs),
    }
    entries.set(token.scope, { lease: updated, revision: nextRev })
    return updated
  }

  const release = (token: Pick<LeaseToken, "scope" | "leaseId">): boolean => {
    const entry = entries.get(token.scope)
    if (!entry?.lease || entry.lease.leaseId !== token.leaseId) return false
    entries.set(token.scope, { lease: null, revision: entry.revision })
    return true
  }

  const peek = (scope: string, now = Date.now()): LeaseToken | null => {
    const entry = entries.get(scope)
    if (!entry?.lease || isLeaseExpired(entry.lease, now)) return null
    return entry.lease
  }

  const currentRevision = (scope: string): number => entries.get(scope)?.revision ?? 0

  const clear = (): void => {
    entries.clear()
    seq = 0
  }

  return { acquire, verify, renew, release, peek, currentRevision, clear }
}

const defaultProjectRunLeaseRegistry = createLeaseRegistry()

export function acquireProjectRunLease(options: LeaseAcquireOptions): LeaseToken {
  return defaultProjectRunLeaseRegistry.acquire(options)
}

export function verifyProjectRunLease(token: LeaseToken, now = Date.now()): LeaseToken {
  return defaultProjectRunLeaseRegistry.verify(token, now)
}

export function releaseProjectRunLease(token: Pick<LeaseToken, "scope" | "leaseId">): boolean {
  return defaultProjectRunLeaseRegistry.release(token)
}

export function getProjectRunLeaseRevision(scope: string): number {
  return defaultProjectRunLeaseRegistry.currentRevision(scope)
}

export function resetProjectRunLeasesForTest(): void {
  defaultProjectRunLeaseRegistry.clear()
}
