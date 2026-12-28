// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { LlmConfig } from "@/types/app-config"
import {
  LEGACY_AGENT_OS_SURFACES,
  LegacyAgentOsDisabledError,
  assertLegacyAgentOsOptIn,
  getLegacyAgentOsGuardMetadata,
  isLegacyAgentOsEnabled,
} from "./index"
import {
  CONTROL_KERNEL_LEGACY_AGENT_OS_SURFACE,
  runAutonomousDraftCampaign,
  runAutonomousNovelIncubator,
  shouldAllowAutoControlKernelRoute,
} from "../control-plane"
import {
  DIRECTOR_PIPELINE_LEGACY_AGENT_OS_SURFACE,
  createDirectorPipeline,
} from "../planning/director-pipeline"
import { advanceDirectorAutomatically } from "../planning/director-auto-advance"

const DUMMY_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  ollamaUrl: "http://127.0.0.1:11434",
  customEndpoint: "https://example.invalid/v1",
  model: "test-model",
  maxContextSize: 128000,
}

describe("Epic #100 Tier 2.2 legacy-agent-os-gate", () => {
  it("isLegacyAgentOsEnabled 默认 false，仅显式 enableLegacyAgentOs=true 返回 true", () => {
    expect(isLegacyAgentOsEnabled()).toBe(false)
    expect(isLegacyAgentOsEnabled(null)).toBe(false)
    expect(isLegacyAgentOsEnabled({})).toBe(false)
    expect(isLegacyAgentOsEnabled(DEFAULT_NOVEL_CONFIG)).toBe(false)
    expect(isLegacyAgentOsEnabled({ enableLegacyAgentOs: false })).toBe(false)
    expect(isLegacyAgentOsEnabled({ enableLegacyAgentOs: true })).toBe(true)
  })

  it("getLegacyAgentOsGuardMetadata 与 assertLegacyAgentOsOptIn 覆盖全部 4 个降级表面", () => {
    expect(LEGACY_AGENT_OS_SURFACES).toEqual([
      "autonomous_incubator",
      "campaign_runner",
      "control_kernel",
      "director_pipeline",
    ])
    expect(CONTROL_KERNEL_LEGACY_AGENT_OS_SURFACE).toBe("control_kernel")
    expect(DIRECTOR_PIPELINE_LEGACY_AGENT_OS_SURFACE).toBe("director_pipeline")

    for (const surface of LEGACY_AGENT_OS_SURFACES) {
      const disabledMeta = getLegacyAgentOsGuardMetadata(surface, DEFAULT_NOVEL_CONFIG)
      expect(disabledMeta.enabled).toBe(false)
      expect(disabledMeta.defaultEnabled).toBe(false)
      expect(disabledMeta.flag).toBe("enableLegacyAgentOs")
      expect(() => assertLegacyAgentOsOptIn(surface, DEFAULT_NOVEL_CONFIG, "unit")).toThrow(
        LegacyAgentOsDisabledError,
      )

      const enabledMeta = getLegacyAgentOsGuardMetadata(surface, { enableLegacyAgentOs: true })
      expect(enabledMeta.enabled).toBe(true)
      expect(() => assertLegacyAgentOsOptIn(surface, { enableLegacyAgentOs: true })).not.toThrow()
    }
  })

  it("shouldAllowAutoControlKernelRoute 遵循 enableLegacyAgentOs 开关", () => {
    expect(shouldAllowAutoControlKernelRoute()).toBe(false)
    expect(shouldAllowAutoControlKernelRoute(DEFAULT_NOVEL_CONFIG)).toBe(false)
    expect(shouldAllowAutoControlKernelRoute({ enableLegacyAgentOs: true })).toBe(true)
  })

  it("被动/自动入口开启 requireLegacyAgentOsOptIn 且未 opt-in 时 fail-closed 拒绝（零副作用）", async () => {
    await expect(
      runAutonomousNovelIncubator({
        projectPath: "/tmp/no-io",
        idea: "测试灵感",
        llmConfig: DUMMY_LLM,
        novelConfig: DEFAULT_NOVEL_CONFIG,
        requireLegacyAgentOsOptIn: true,
      }),
    ).rejects.toBeInstanceOf(LegacyAgentOsDisabledError)

    await expect(
      runAutonomousDraftCampaign({
        projectPath: "/tmp/no-io",
        startChapter: 1,
        chapterCount: 1,
        llmConfig: DUMMY_LLM,
        novelConfig: DEFAULT_NOVEL_CONFIG,
        requireLegacyAgentOsOptIn: true,
      }),
    ).rejects.toBeInstanceOf(LegacyAgentOsDisabledError)

    await expect(
      advanceDirectorAutomatically(
        "/tmp/no-io",
        createDirectorPipeline(),
        { title: "测试", genre: "玄幻", coreConflict: "冲突" },
        {
          llmConfig: DUMMY_LLM,
          novelConfig: DEFAULT_NOVEL_CONFIG,
          requireLegacyAgentOsOptIn: true,
        },
      ),
    ).rejects.toBeInstanceOf(LegacyAgentOsDisabledError)
  })
})
