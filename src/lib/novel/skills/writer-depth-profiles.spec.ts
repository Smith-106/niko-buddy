// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import {
  WRITER_CORE_CAPABILITY_KEYS,
  WRITER_DEPTH_PROFILES,
  applyWriterDepthProfileBestEffort,
  assessWriterCapabilityReadiness,
  buildWriterDepthProfilePatch,
  detectActiveWriterDepthProfile,
  getWriterDepthProfile,
  resolveRecommendedDepthProfileId,
} from "./writer-depth-profiles"

describe("writer-depth-profiles", () => {
  it("提供 4 档透明预设（含 hybrid_serial）且绝不触碰 ADR-48 锁定的实验检索开关", () => {
    expect(WRITER_DEPTH_PROFILES.map((p) => p.id)).toEqual([
      "fast_serial",
      "balanced_pro",
      "deep_craft",
      "hybrid_serial",
    ])
    for (const profile of WRITER_DEPTH_PROFILES) {
      const patch = buildWriterDepthProfilePatch(profile.id)
      expect(patch.dualKbRoutingEnabled).toBeUndefined()
      expect(patch.usefulnessRerankEnabled).toBeUndefined()
      expect(getWriterDepthProfile(profile.id).id).toBe(profile.id)
    }
    const hybridPatch = buildWriterDepthProfilePatch("hybrid_serial")
    expect(hybridPatch.reviewBeforeSave).toBe(false)
    expect(hybridPatch.autoIngestOnSave).toBe(true)
    expect(hybridPatch.communitySummaryEnabled).toBe(true)
  })

  it("detectActiveWriterDepthProfile 精确识别三档与自定义组合", () => {
    for (const profile of WRITER_DEPTH_PROFILES) {
      const merged = { ...DEFAULT_NOVEL_CONFIG, ...buildWriterDepthProfilePatch(profile.id) }
      expect(detectActiveWriterDepthProfile(merged)).toBe(profile.id)
    }
    expect(detectActiveWriterDepthProfile({})).toBe("custom")
    expect(
      detectActiveWriterDepthProfile({
        ...DEFAULT_NOVEL_CONFIG,
        ...buildWriterDepthProfilePatch("balanced_pro"),
        reviewReasoningEffort: "low",
      }),
    ).toBe("custom")
  })

  it("assessWriterCapabilityReadiness 准确计算 basic / balanced / full 三档就绪度", () => {
    const basic = assessWriterCapabilityReadiness({
      sceneBreakdownEnabled: false,
      deepPreviousChaptersAnalysis: false,
      literaryPolishAfterGate: false,
      deepChapterReview: true,
      temporalFactsEnabled: false,
      communitySummaryEnabled: false,
    })
    expect(basic.tier).toBe("basic")
    expect(basic.activeCount).toBe(1)
    expect(basic.totalCount).toBe(WRITER_CORE_CAPABILITY_KEYS.length)
    expect(basic.score).toBe(17)

    const balanced = assessWriterCapabilityReadiness({
      sceneBreakdownEnabled: true,
      deepPreviousChaptersAnalysis: true,
      literaryPolishAfterGate: false,
      deepChapterReview: true,
      temporalFactsEnabled: true,
      communitySummaryEnabled: false,
    })
    expect(balanced.tier).toBe("balanced")
    expect(balanced.activeCount).toBe(4)

    const full = assessWriterCapabilityReadiness({
      ...DEFAULT_NOVEL_CONFIG,
      ...buildWriterDepthProfilePatch("balanced_pro"),
    })
    expect(full.tier).toBe("full")
    expect(full.score).toBe(100)
    expect(full.inactiveKeys).toEqual([])
  })

  it("resolveRecommendedDepthProfileId 与 applyWriterDepthProfileBestEffort 正确联动且失败不阻断", async () => {
    expect(resolveRecommendedDepthProfileId("commercial-thrill")).toBe("balanced_pro")
    expect(resolveRecommendedDepthProfileId("deathgame-puzzle")).toBe("balanced_pro")
    expect(resolveRecommendedDepthProfileId("cuttlefish-mystery")).toBe("deep_craft")
    expect(resolveRecommendedDepthProfileId("literary-wuxia-history")).toBe("deep_craft")
    expect(resolveRecommendedDepthProfileId("none")).toBe("balanced_pro")

    const apply = vi.fn()
    const persist = vi.fn().mockResolvedValue({ next: DEFAULT_NOVEL_CONFIG })
    const okRes = await applyWriterDepthProfileBestEffort("p-1", "/proj", "balanced_pro", {
      prev: DEFAULT_NOVEL_CONFIG,
      apply,
      persist,
    })
    expect(okRes).toEqual({ applied: true, profileId: "balanced_pro", readinessScore: 100 })
    expect(persist).toHaveBeenCalledTimes(1)

    const failPersist = vi.fn().mockRejectedValue(new Error("disk full"))
    const failRes = await applyWriterDepthProfileBestEffort("p-1", "/proj", "deep_craft", {
      prev: DEFAULT_NOVEL_CONFIG,
      apply,
      persist: failPersist,
    })
    expect(failRes.applied).toBe(false)
    expect(failRes.readinessScore).toBe(100)
    expect(failRes.error).toContain("disk full")
  })
})
