// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import {
  WRITER_CORE_CAPABILITY_KEYS,
  WRITER_DEPTH_PROFILES,
  assessWriterCapabilityReadiness,
  buildWriterDepthProfilePatch,
  detectActiveWriterDepthProfile,
  getWriterDepthProfile,
} from "./writer-depth-profiles"

describe("writer-depth-profiles", () => {
  it("提供 3 档透明预设且绝不触碰 ADR-48 锁定的实验检索开关", () => {
    expect(WRITER_DEPTH_PROFILES.map((p) => p.id)).toEqual([
      "fast_serial",
      "balanced_pro",
      "deep_craft",
    ])
    for (const profile of WRITER_DEPTH_PROFILES) {
      const patch = buildWriterDepthProfilePatch(profile.id)
      expect(patch.dualKbRoutingEnabled).toBeUndefined()
      expect(patch.usefulnessRerankEnabled).toBeUndefined()
      expect(getWriterDepthProfile(profile.id).id).toBe(profile.id)
    }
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
})
