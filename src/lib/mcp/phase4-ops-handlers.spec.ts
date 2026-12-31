// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  handleCanonAutoSupersedePlan,
  handleCanonAutoSupersedePreview,
  handleCanonDetectContradictions,
  handleOpsAcquireLease,
  handleOpsListLeases,
  handleOpsPipelineTelemetry,
  handleOpsReleaseLease,
  handleOpsRenewLease,
} from "./phase4-ops-handlers"

const barrelMocks = vi.hoisted(() => ({
  detectCanonContradictions: vi.fn(),
  planCanonAutoSupersede: vi.fn(),
  acquireResourceLease: vi.fn(),
  renewResourceLease: vi.fn(),
  releaseResourceLease: vi.fn(),
  listActiveResourceLeases: vi.fn(),
  queryPipelineTelemetry: vi.fn(),
}))

vi.mock("@/lib/novel/canon", () => ({
  detectCanonContradictions: barrelMocks.detectCanonContradictions,
  planCanonAutoSupersede: barrelMocks.planCanonAutoSupersede,
}))

vi.mock("@/lib/novel/control-plane", () => ({
  acquireResourceLease: barrelMocks.acquireResourceLease,
  renewResourceLease: barrelMocks.renewResourceLease,
  releaseResourceLease: barrelMocks.releaseResourceLease,
  listActiveResourceLeases: barrelMocks.listActiveResourceLeases,
}))

vi.mock("@/lib/novel/telemetry", () => ({
  queryPipelineTelemetry: barrelMocks.queryPipelineTelemetry,
}))

const PROJECT_PATH = "/books/demo"

describe("phase4-ops-handlers", () => {
  beforeEach(() => {
    barrelMocks.detectCanonContradictions.mockReset()
    barrelMocks.planCanonAutoSupersede.mockReset()
    barrelMocks.acquireResourceLease.mockReset()
    barrelMocks.renewResourceLease.mockReset()
    barrelMocks.releaseResourceLease.mockReset()
    barrelMocks.listActiveResourceLeases.mockReset()
    barrelMocks.queryPipelineTelemetry.mockReset()
  })

  it("handleCanonDetectContradictions 转发过滤参数并校验非法输入", async () => {
    barrelMocks.detectCanonContradictions.mockResolvedValue({
      projectPath: PROJECT_PATH,
      totalFacts: 10,
      totalActiveFacts: 6,
      contradictions: [],
      summaryByKind: {
        mutex_slot_conflict: 0,
        numeric_jump_anomaly: 0,
        posthumous_activity: 0,
      },
    })

    const res = await handleCanonDetectContradictions(
      { subject: "周守业", chapter: 20, numericJumpRatio: 4 },
      PROJECT_PATH,
    )
    expect(res.ok).toBe(true)
    expect(barrelMocks.detectCanonContradictions).toHaveBeenCalledWith(PROJECT_PATH, {
      subject: "周守业",
      chapter: 20,
      numericJumpRatio: 4,
    })

    await expect(
      handleCanonDetectContradictions({ chapter: 0 }, PROJECT_PATH),
    ).rejects.toThrow(/chapter/)
  })

  it("handleCanonAutoSupersedePlan 转发 dryRun 与置信度阈值并校验越界参数", async () => {
    barrelMocks.planCanonAutoSupersede.mockResolvedValue({
      projectPath: PROJECT_PATH,
      dryRun: true,
      minAutoConfidence: 0.9,
      actor: "architect",
      totalActiveFacts: 4,
      autoSupersedeOps: [],
      reviewerArbitrationQueue: [],
      appliedCount: 0,
      skippedCount: 0,
      remainingActiveFacts: 4,
    })

    const res = await handleCanonAutoSupersedePlan(
      { dryRun: true, minAutoConfidence: 0.9, actor: "architect" },
      PROJECT_PATH,
    )
    expect(res.ok).toBe(true)
    expect(barrelMocks.planCanonAutoSupersede).toHaveBeenCalledWith(PROJECT_PATH, {
      dryRun: true,
      minAutoConfidence: 0.9,
      actor: "architect",
      subject: undefined,
      chapter: undefined,
      numericJumpRatio: undefined,
    })

    await expect(
      handleCanonAutoSupersedePlan({ minAutoConfidence: 1.5 }, PROJECT_PATH),
    ).rejects.toThrow(/minAutoConfidence/)

    await handleCanonAutoSupersedePlan(
      { dryRun: false, leaseHolder: "writer-a", leaseEtag: "etag-1" },
      PROJECT_PATH,
    )
    expect(barrelMocks.planCanonAutoSupersede).toHaveBeenLastCalledWith(PROJECT_PATH, {
      dryRun: false,
      minAutoConfidence: undefined,
      actor: undefined,
      leaseHolder: "writer-a",
      leaseEtag: "etag-1",
      subject: undefined,
      chapter: undefined,
      numericJumpRatio: undefined,
    })
  })

  it("handleOpsAcquireLease 与 handleOpsReleaseLease 透传资源锁语义与冲突状态", async () => {
    barrelMocks.acquireResourceLease.mockResolvedValue({
      acquired: false,
      code: "LEASE_CONFLICT",
      conflict: {
        resource: "chapter:64",
        holder: "writer-a",
        expiresAt: 999999,
        etag: "lease-r1",
      },
    })

    const conflictRes = await handleOpsAcquireLease(
      { resource: "chapter:64", holder: "writer-b", ttlMs: 60_000 },
      PROJECT_PATH,
    )
    expect(conflictRes.ok).toBe(false)
    expect(conflictRes.code).toBe("LEASE_CONFLICT")

    barrelMocks.releaseResourceLease.mockResolvedValue({
      released: true,
      resource: "chapter:64",
      holder: "writer-a",
      etag: "lease-r1",
    })
    const releaseRes = await handleOpsReleaseLease(
      { resource: "chapter:64", holder: "writer-a", etag: "lease-r1" },
      PROJECT_PATH,
    )
    expect(releaseRes.ok).toBe(true)
    expect(barrelMocks.releaseResourceLease).toHaveBeenCalledWith(PROJECT_PATH, {
      resource: "chapter:64",
      holder: "writer-a",
      etag: "lease-r1",
    })

    await expect(handleOpsAcquireLease({ resource: "chapter:64" }, PROJECT_PATH)).rejects.toThrow(
      /holder/,
    )
  })

  it("handleOpsPipelineTelemetry 校验章节范围并转发聚合查询", async () => {
    barrelMocks.queryPipelineTelemetry.mockResolvedValue({
      projectPath: PROJECT_PATH,
      totalEvents: 5,
      totalChaptersTracked: 2,
      firstPassRate: 0.5,
      avgReworkRounds: 0.5,
      topBlockingGates: [],
      stageDurationDistribution: {},
      recentEvents: [],
    })

    const res = await handleOpsPipelineTelemetry(
      { fromChapter: 1, toChapter: 10, lastNChapters: 5, recentLimit: 10 },
      PROJECT_PATH,
    )
    expect(res.ok).toBe(true)
    expect(barrelMocks.queryPipelineTelemetry).toHaveBeenCalledWith(PROJECT_PATH, {
      fromChapter: 1,
      toChapter: 10,
      lastNChapters: 5,
      recentLimit: 10,
    })

    await expect(
      handleOpsPipelineTelemetry({ fromChapter: 12, toChapter: 5 }, PROJECT_PATH),
    ).rejects.toThrow(/fromChapter/)
  })

  it("#170.3: handleCanonAutoSupersedePreview 强制 dryRun=true 并 fail-closed 拒绝 dryRun=false", async () => {
    barrelMocks.planCanonAutoSupersede.mockResolvedValue({
      projectPath: PROJECT_PATH,
      dryRun: true,
      minAutoConfidence: 0.85,
      totalActiveFacts: 2,
      autoSupersedeOps: [],
      reviewerArbitrationQueue: [],
      appliedCount: 0,
      skippedCount: 0,
      remainingActiveFacts: 2,
    })

    const res = await handleCanonAutoSupersedePreview({ subject: "周守业", chapter: 10 }, PROJECT_PATH)
    expect(res.ok).toBe(true)
    expect(barrelMocks.planCanonAutoSupersede).toHaveBeenCalledWith(PROJECT_PATH, {
      dryRun: true,
      minAutoConfidence: undefined,
      actor: undefined,
      subject: "周守业",
      chapter: 10,
      numericJumpRatio: undefined,
    })

    await expect(
      handleCanonAutoSupersedePreview({ dryRun: false }, PROJECT_PATH),
    ).rejects.toThrow(/dryRun/)
  })

  it("Issue #217-6: handleOpsRenewLease 与 handleOpsListLeases 校验入参并支持按 resource/holder 过滤", async () => {
    barrelMocks.renewResourceLease.mockResolvedValue({
      renewed: true,
      lease: {
        resource: "chapter:64",
        holder: "writer-a",
        etag: "lease-r2",
        acquiredAt: 1000,
        renewedAt: 2000,
        expiresAt: 62000,
        revision: 2,
      },
    })

    const renewOk = await handleOpsRenewLease(
      { resource: "chapter:64", holder: "writer-a", etag: "lease-r1", ttlMs: 60_000 },
      PROJECT_PATH,
    )
    expect(renewOk.ok).toBe(true)
    expect(barrelMocks.renewResourceLease).toHaveBeenCalledWith(PROJECT_PATH, {
      resource: "chapter:64",
      holder: "writer-a",
      etag: "lease-r1",
      ttlMs: 60_000,
    })

    barrelMocks.renewResourceLease.mockResolvedValueOnce({
      renewed: false,
      code: "LEASE_ETAG_MISMATCH",
      resource: "chapter:64",
    })
    const renewFail = await handleOpsRenewLease(
      { resource: "chapter:64", holder: "writer-a", etag: "stale" },
      PROJECT_PATH,
    )
    expect(renewFail.ok).toBe(false)
    expect(renewFail.code).toBe("LEASE_ETAG_MISMATCH")

    await expect(handleOpsRenewLease({ resource: "chapter:64" }, PROJECT_PATH)).rejects.toThrow(
      /holder/,
    )

    barrelMocks.listActiveResourceLeases.mockResolvedValue([
      {
        resource: "canon",
        holder: "arch-1",
        etag: "e1",
        acquiredAt: 1,
        renewedAt: 1,
        expiresAt: 999999,
        revision: 1,
      },
      {
        resource: "chapter:64",
        holder: "writer-a",
        etag: "e2",
        acquiredAt: 1,
        renewedAt: 1,
        expiresAt: 999999,
        revision: 1,
      },
    ])

    const allLeases = await handleOpsListLeases({}, PROJECT_PATH)
    expect(allLeases.ok).toBe(true)
    expect(allLeases.count).toBe(2)

    const filteredByResource = await handleOpsListLeases({ resource: "chapter:64" }, PROJECT_PATH)
    expect(filteredByResource.leases as Array<{ resource: string }>).toHaveLength(1)
    expect((filteredByResource.leases as Array<{ resource: string }>)[0]?.resource).toBe("chapter:64")

    const filteredByHolder = await handleOpsListLeases({ holder: "arch-1" }, PROJECT_PATH)
    expect(filteredByHolder.leases as Array<{ holder: string }>).toHaveLength(1)
    expect((filteredByHolder.leases as Array<{ holder: string }>)[0]?.holder).toBe("arch-1")

    await expect(handleOpsListLeases({ resource: "../bad" }, PROJECT_PATH)).rejects.toThrow(
      /resource/,
    )
  })
})
