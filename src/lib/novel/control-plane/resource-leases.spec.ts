// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  acquireResourceLease,
  assertLeaseWritable,
  listActiveResourceLeases,
  releaseResourceLease,
  renewResourceLease,
  resourceLeasesFilePath,
  validateResourceKey,
} from "./resource-leases"

const memFs = vi.hoisted(() => new Map<string, string>())
const mockReadFile = vi.hoisted(() => vi.fn())
const mockWriteFileAtomic = vi.hoisted(() => vi.fn())
const mockCreateDirectory = vi.hoisted(() => vi.fn())

vi.mock("@/commands/fs", () => ({
  readFile: mockReadFile,
  writeFileAtomic: mockWriteFileAtomic,
  createDirectory: mockCreateDirectory,
}))

const PROJECT_PATH = "/books/test-leases"

describe("resource-leases", () => {
  beforeEach(() => {
    memFs.clear()
    mockReadFile.mockReset()
    mockWriteFileAtomic.mockReset()
    mockCreateDirectory.mockReset()

    mockReadFile.mockImplementation(async (path: string) => {
      const content = memFs.get(path)
      if (content === undefined) {
        throw new Error(`ENOENT: no such file ${path}`)
      }
      return content
    })
    mockWriteFileAtomic.mockImplementation(async (path: string, content: string) => {
      memFs.set(path, content)
    })
    mockCreateDirectory.mockResolvedValue(undefined)
  })

  it("支持合法资源键申请、同持有者续约推进 etag 以及跨持有者 fail-closed 冲突", async () => {
    const t0 = 1_700_000_000_000
    const first = await acquireResourceLease(PROJECT_PATH, {
      resource: "chapter:64",
      holder: "writer-agent-a",
      ttlMs: 60_000,
      nowMs: t0,
    })
    expect(first.acquired).toBe(true)
    if (!first.acquired) return
    expect(first.renewed).toBe(false)
    expect(first.lease.expiresAt).toBe(t0 + 60_000)
    expect(first.lease.revision).toBe(1)

    // 另一 Agent 申请同一资源 -> FAIL-CLOSED LEASE_CONFLICT
    const conflict = await acquireResourceLease(PROJECT_PATH, {
      resource: "chapter:64",
      holder: "architect-agent-b",
      ttlMs: 60_000,
      nowMs: t0 + 10_000,
    })
    expect(conflict.acquired).toBe(false)
    if (conflict.acquired) return
    expect(conflict.code).toBe("LEASE_CONFLICT")
    expect(conflict.conflict.holder).toBe("writer-agent-a")
    expect(conflict.conflict.etag).toBe(first.lease.etag)

    // 同一持有者续约 -> TTL 延长且 etag / revision 推进
    const renewed = await acquireResourceLease(PROJECT_PATH, {
      resource: "chapter:64",
      holder: "writer-agent-a",
      ttlMs: 120_000,
      nowMs: t0 + 20_000,
    })
    expect(renewed.acquired).toBe(true)
    if (!renewed.acquired) return
    expect(renewed.renewed).toBe(true)
    expect(renewed.lease.revision).toBe(2)
    expect(renewed.lease.etag).not.toBe(first.lease.etag)
    expect(renewed.lease.expiresAt).toBe(t0 + 140_000)
  })

  it("自动清理过期租约并允许新持有者接管（forceTakeoverIfExpired=false 时可拒绝）", async () => {
    const t0 = 1_700_000_000_000
    const leaseA = await acquireResourceLease(PROJECT_PATH, {
      resource: "planning",
      holder: "architect-1",
      ttlMs: 10_000,
      nowMs: t0,
    })
    expect(leaseA.acquired).toBe(true)

    // 过期后若 forceTakeoverIfExpired=false 则拒绝接管
    const blocked = await acquireResourceLease(PROJECT_PATH, {
      resource: "planning",
      holder: "architect-2",
      ttlMs: 10_000,
      forceTakeoverIfExpired: false,
      nowMs: t0 + 10_000,
    })
    expect(blocked.acquired).toBe(false)

    // 默认自动清理过期租约并接管
    const takeover = await acquireResourceLease(PROJECT_PATH, {
      resource: "planning",
      holder: "architect-2",
      ttlMs: 30_000,
      nowMs: t0 + 10_000,
    })
    expect(takeover.acquired).toBe(true)
    if (!takeover.acquired) return
    expect(takeover.renewed).toBe(false)
    expect(takeover.lease.holder).toBe("architect-2")
    expect(takeover.lease.expiresAt).toBe(t0 + 40_000)
  })

  it("releaseResourceLease 严格校验 holder 与 etag，匹配后干净释放", async () => {
    const t0 = 1_700_000_000_000
    const acq = await acquireResourceLease(PROJECT_PATH, {
      resource: "canon",
      holder: "canon-keeper",
      ttlMs: 60_000,
      nowMs: t0,
    })
    expect(acq.acquired).toBe(true)
    if (!acq.acquired) return

    const wrongHolder = await releaseResourceLease(PROJECT_PATH, {
      resource: "canon",
      holder: "intruder",
      nowMs: t0 + 1_000,
    })
    expect(wrongHolder).toMatchObject({
      released: false,
      code: "LEASE_HOLDER_MISMATCH",
    })

    const wrongEtag = await releaseResourceLease(PROJECT_PATH, {
      resource: "canon",
      holder: "canon-keeper",
      etag: "lease-wrong-etag",
      nowMs: t0 + 1_000,
    })
    expect(wrongEtag).toMatchObject({
      released: false,
      code: "LEASE_ETAG_MISMATCH",
    })

    const released = await releaseResourceLease(PROJECT_PATH, {
      resource: "canon",
      holder: "canon-keeper",
      etag: acq.lease.etag,
      nowMs: t0 + 2_000,
    })
    expect(released).toEqual({
      released: true,
      resource: "canon",
      holder: "canon-keeper",
      etag: acq.lease.etag,
    })

    const secondRelease = await releaseResourceLease(PROJECT_PATH, {
      resource: "canon",
      holder: "canon-keeper",
      nowMs: t0 + 3_000,
    })
    expect(secondRelease).toMatchObject({
      released: false,
      code: "LEASE_NOT_FOUND",
    })
  })

  it("assertLeaseWritable 无租约放行（单 Agent 兼容），有活跃租约时强制校验 holder 与 etag", async () => {
    const t0 = 1_700_000_000_000
    // 无活跃租约 -> 放行
    const openCheck = await assertLeaseWritable(PROJECT_PATH, {
      resource: "chapter:65",
      nowMs: t0,
    })
    expect(openCheck).toEqual({
      ok: true,
      leaseEnforced: false,
      resource: "chapter:65",
    })

    const acq = await acquireResourceLease(PROJECT_PATH, {
      resource: "chapter:65",
      holder: "writer-1",
      ttlMs: 60_000,
      nowMs: t0,
    })
    if (!acq.acquired) throw new Error("expected acquired")

    // 无 holder 或错误 holder -> LEASE_CONFLICT
    const noHolder = await assertLeaseWritable(PROJECT_PATH, {
      resource: "chapter:65",
      nowMs: t0 + 5_000,
    })
    expect(noHolder.ok).toBe(false)
    if (noHolder.ok) return
    expect(noHolder.code).toBe("LEASE_CONFLICT")
    expect(noHolder.activeLease.holder).toBe("writer-1")

    // 错误 etag -> LEASE_CONFLICT
    const badEtag = await assertLeaseWritable(PROJECT_PATH, {
      resource: "chapter:65",
      holder: "writer-1",
      etag: "stale-etag",
      nowMs: t0 + 5_000,
    })
    expect(badEtag.ok).toBe(false)

    // 正确 holder + etag -> 放行
    const valid = await assertLeaseWritable(PROJECT_PATH, {
      resource: "chapter:65",
      holder: "writer-1",
      etag: acq.lease.etag,
      nowMs: t0 + 5_000,
    })
    expect(valid.ok).toBe(true)
    if (!valid.ok) return
    expect(valid.leaseEnforced).toBe(true)
  })

  it("listActiveResourceLeases 过滤已过期租约并按资源键排序；非法键与损坏文件 fail-closed", async () => {
    const t0 = 1_700_000_000_000
    await acquireResourceLease(PROJECT_PATH, {
      resource: "planning",
      holder: "arch",
      ttlMs: 5_000,
      nowMs: t0,
    })
    await acquireResourceLease(PROJECT_PATH, {
      resource: "canon",
      holder: "keeper",
      ttlMs: 50_000,
      nowMs: t0,
    })
    await acquireResourceLease(PROJECT_PATH, {
      resource: "chapter:10",
      holder: "writer",
      ttlMs: 50_000,
      nowMs: t0,
    })

    const active = await listActiveResourceLeases(PROJECT_PATH, t0 + 10_000)
    expect(active.map((l) => l.resource)).toEqual(["canon", "chapter:10"])

    expect(() => validateResourceKey("../etc/passwd")).toThrow(/Invalid lease resource key/)
    expect(() => validateResourceKey("a")).toThrow(/Invalid lease resource key/)

    // 损坏 JSON 时 fail-closed 且不覆写
    memFs.set(resourceLeasesFilePath(PROJECT_PATH), "{bad-json")
    mockWriteFileAtomic.mockClear()
    await expect(
      acquireResourceLease(PROJECT_PATH, { resource: "canon", holder: "x", nowMs: t0 }),
    ).rejects.toThrow(/Corrupt/)
    await expect(assertLeaseWritable(PROJECT_PATH, { resource: "canon", nowMs: t0 })).rejects.toThrow(
      /Corrupt/,
    )
    expect(mockWriteFileAtomic).not.toHaveBeenCalled()
  })

  it("Issue #150: assertLeaseWritable 在同一项目锁内读盘，消除与并发 acquireResourceLease 之间的 TOCTOU 竞态", async () => {
    const t0 = 1_700_000_000_000
    let releaseWrite!: () => void
    let markWriteStarted!: () => void
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    const writeStarted = new Promise<void>((resolve) => {
      markWriteStarted = resolve
    })
    const events: string[] = []

    mockWriteFileAtomic.mockImplementationOnce(async (path: string, content: string) => {
      events.push("acquire-write-start")
      markWriteStarted()
      await writeGate
      memFs.set(path, content)
      events.push("acquire-write-end")
    })

    const acqPromise = acquireResourceLease(PROJECT_PATH, {
      resource: "planning",
      holder: "architect-a",
      ttlMs: 60_000,
      nowMs: t0,
    })

    await writeStarted
    expect(events).toEqual(["acquire-write-start"])

    // 并发调用 assertLeaseWritable，必须排队等待锁释放后读到刚写入的新租约，返回 LEASE_CONFLICT
    const checkPromise = assertLeaseWritable(PROJECT_PATH, {
      resource: "planning",
      holder: "writer-b",
      nowMs: t0 + 1_000,
    }).then((res) => {
      events.push(`check-done:${res.ok ? "ok" : res.code}`)
      return res
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(["acquire-write-start"])

    releaseWrite()
    const [acqRes, checkRes] = await Promise.all([acqPromise, checkPromise])
    expect(acqRes.acquired).toBe(true)
    expect(checkRes.ok).toBe(false)
    if (!checkRes.ok) {
      expect(checkRes.code).toBe("LEASE_CONFLICT")
      expect(checkRes.activeLease.holder).toBe("architect-a")
    }
    expect(events).toEqual([
      "acquire-write-start",
      "acquire-write-end",
      "check-done:LEASE_CONFLICT",
    ])
  })

  it("Issue #217-6: renewResourceLease 严格校验活跃租约与 holder/etag，成功续期推进 revision/etag，缺失/过期/不匹配 fail-closed", async () => {
    const t0 = 1_700_000_000_000

    // 不存在活跃租约 -> LEASE_NOT_FOUND
    const missing = await renewResourceLease(PROJECT_PATH, {
      resource: "chapter:77",
      holder: "writer-a",
      ttlMs: 60_000,
      nowMs: t0,
    })
    expect(missing).toEqual({
      renewed: false,
      code: "LEASE_NOT_FOUND",
      resource: "chapter:77",
    })

    const acq = await acquireResourceLease(PROJECT_PATH, {
      resource: "chapter:77",
      holder: "writer-a",
      ttlMs: 30_000,
      nowMs: t0,
    })
    if (!acq.acquired) throw new Error("expected acquired")

    // 错误 holder -> LEASE_HOLDER_MISMATCH
    const wrongHolder = await renewResourceLease(PROJECT_PATH, {
      resource: "chapter:77",
      holder: "writer-b",
      nowMs: t0 + 5_000,
    })
    expect(wrongHolder).toMatchObject({
      renewed: false,
      code: "LEASE_HOLDER_MISMATCH",
    })

    // 错误 etag -> LEASE_ETAG_MISMATCH
    const wrongEtag = await renewResourceLease(PROJECT_PATH, {
      resource: "chapter:77",
      holder: "writer-a",
      etag: "stale-etag",
      nowMs: t0 + 5_000,
    })
    expect(wrongEtag).toMatchObject({
      renewed: false,
      code: "LEASE_ETAG_MISMATCH",
    })

    // 匹配 holder + etag -> 成功续期
    const ok = await renewResourceLease(PROJECT_PATH, {
      resource: "chapter:77",
      holder: "writer-a",
      etag: acq.lease.etag,
      ttlMs: 120_000,
      nowMs: t0 + 10_000,
    })
    expect(ok.renewed).toBe(true)
    if (!ok.renewed) return
    expect(ok.lease.revision).toBe(2)
    expect(ok.lease.etag).not.toBe(acq.lease.etag)
    expect(ok.lease.expiresAt).toBe(t0 + 130_000)

    // 过期后 renew 必须返回 LEASE_NOT_FOUND（不会悄悄新建）
    const expired = await renewResourceLease(PROJECT_PATH, {
      resource: "chapter:77",
      holder: "writer-a",
      nowMs: t0 + 200_000,
    })
    expect(expired).toEqual({
      renewed: false,
      code: "LEASE_NOT_FOUND",
      resource: "chapter:77",
    })
  })
})
