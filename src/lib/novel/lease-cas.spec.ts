import { describe, expect, it } from "vitest"
import {
  CasConflictError,
  LeaseConflictError,
  assertCasRevision,
  compareAndSwapState,
  createLeaseRegistry,
  isLeaseExpired,
} from "./lease-cas"

describe("lease-cas", () => {
  it("enforces monotonic CAS revision and throws CasConflictError on stale writes", () => {
    expect(assertCasRevision("doc:1", 0, 0)).toBe(1)
    expect(assertCasRevision("doc:1", 2, 2)).toBe(3)
    expect(() => assertCasRevision("doc:1", 1, 2)).toThrow(CasConflictError)
    expect(() => assertCasRevision("doc:1", -1, 0)).toThrow(CasConflictError)

    const s1 = compareAndSwapState<{ casRevision?: number; value: string }>(
      "journal:d1",
      null,
      0,
      { value: "v1" },
    )
    expect(s1).toEqual({ value: "v1", casRevision: 1 })

    const s2 = compareAndSwapState("journal:d1", s1, 1, { value: "v2" })
    expect(s2).toEqual({ value: "v2", casRevision: 2 })

    expect(() => compareAndSwapState("journal:d1", s2, 1, { value: "stale" })).toThrow(CasConflictError)
  })

  it("manages exclusive leases, expiry takeover, renewal, and safe release", () => {
    const reg = createLeaseRegistry()
    const t0 = 10_000
    const leaseA = reg.acquire({ scope: "proj-1", holder: "run-a", now: t0, ttlMs: 500 })
    expect(leaseA.casRevision).toBe(1)
    expect(isLeaseExpired(leaseA, t0 + 499)).toBe(false)
    expect(isLeaseExpired(leaseA, t0 + 500)).toBe(true)

    expect(() => reg.acquire({ scope: "proj-1", holder: "run-b", now: t0 + 100, ttlMs: 500 })).toThrow(
      LeaseConflictError,
    )

    const renewed = reg.renew(leaseA, t0 + 200, 1000)
    expect(renewed.casRevision).toBe(2)
    expect(reg.verify(renewed, t0 + 500)).toBe(renewed)
    expect(() => reg.verify(leaseA, t0 + 250)).toThrow(CasConflictError)

    // Wrong leaseId cannot release active lease
    expect(reg.release({ scope: "proj-1", leaseId: "wrong-id" })).toBe(false)
    expect(reg.release(renewed)).toBe(true)

    // Re-acquiring after release advances revision monotonically
    const leaseB = reg.acquire({ scope: "proj-1", holder: "run-b", now: t0 + 300, ttlMs: 200 })
    expect(leaseB.casRevision).toBe(3)

    // Expired lease can be taken over without explicit release
    const leaseC = reg.acquire({ scope: "proj-1", holder: "run-c", now: t0 + 500, ttlMs: 200 })
    expect(leaseC.casRevision).toBe(4)

    // Same holder cannot silently overwrite active lease via acquire(); must renew() instead
    expect(() => reg.acquire({ scope: "proj-1", holder: "run-c", now: t0 + 550, ttlMs: 200 })).toThrow(
      LeaseConflictError,
    )

    // Released lease cannot pass verify() or be resurrected via renew()
    expect(reg.release(leaseC)).toBe(true)
    expect(() => reg.verify(leaseC, t0 + 560)).toThrow(LeaseConflictError)
    expect(() => reg.renew(leaseC, t0 + 560, 200)).toThrow(LeaseConflictError)

    // Unknown/unregistered scope cannot pass verify()
    expect(() => reg.verify({ ...leaseC, scope: "never-registered" }, t0 + 560)).toThrow(LeaseConflictError)
  })
})
