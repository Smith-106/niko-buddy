// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * legacy-agent-os-gate.ts — 旧版内置重型 Agent OS 显式 opt-in 闸门（Epic #100 Tier 2.2）。
 *
 * 默认关闭（`novelConfig.enableLegacyAgentOs === false`），防止被动/自动触发路径在无作者显式开启时
 * 静默拉起冷启动孵化器、长程战役巡航、自动控制内核或开书导演自动推进；
 * 同时保留直调 API 与 `.novel/director-pipeline.json` MCP 契约向后兼容。
 */

import type { NovelConfig } from "@/types/app-config"

export const LEGACY_AGENT_OS_SURFACES = [
  "autonomous_incubator",
  "campaign_runner",
  "control_kernel",
  "director_pipeline",
] as const

export type LegacyAgentOsSurface = (typeof LEGACY_AGENT_OS_SURFACES)[number]

export interface LegacyAgentOsGuardMetadata {
  surface: LegacyAgentOsSurface
  flag: "enableLegacyAgentOs"
  enabled: boolean
  defaultEnabled: false
  reason: string
}

export class LegacyAgentOsDisabledError extends Error {
  readonly surface: LegacyAgentOsSurface
  readonly metadata: LegacyAgentOsGuardMetadata

  constructor(metadata: LegacyAgentOsGuardMetadata, detail?: string) {
    const suffix = detail ? ` (${detail})` : ""
    super(`[legacy-agent-os] ${metadata.surface} 已降级为显式 opt-in：请先开启 novelConfig.enableLegacyAgentOs${suffix}`)
    this.name = "LegacyAgentOsDisabledError"
    this.surface = metadata.surface
    this.metadata = metadata
  }
}

/**
 * 判断是否显式开启旧版内置 Agent OS（默认 false，仅当 `config.enableLegacyAgentOs === true` 返回 true）。
 */
export function isLegacyAgentOsEnabled(
  config?: Pick<NovelConfig, "enableLegacyAgentOs"> | null,
): boolean {
  return config?.enableLegacyAgentOs === true
}

/** 构造旧版 Agent OS 降级表面守卫元数据（纯函数，零 IO）。 */
export function getLegacyAgentOsGuardMetadata(
  surface: LegacyAgentOsSurface,
  config?: Pick<NovelConfig, "enableLegacyAgentOs"> | null,
): LegacyAgentOsGuardMetadata {
  const enabled = isLegacyAgentOsEnabled(config)
  return {
    surface,
    flag: "enableLegacyAgentOs",
    enabled,
    defaultEnabled: false,
    reason: enabled
      ? "enableLegacyAgentOs=true（已显式开启旧版内置 Agent OS）"
      : "enableLegacyAgentOs 未开启（默认降级关闭，避免自动/被动触发重型自治编排）",
  }
}

/**
 * 断言旧版 Agent OS 已获显式 opt-in；未开启时抛出 `LegacyAgentOsDisabledError`。
 */
export function assertLegacyAgentOsOptIn(
  surface: LegacyAgentOsSurface,
  config?: Pick<NovelConfig, "enableLegacyAgentOs"> | null,
  detail?: string,
): void {
  const metadata = getLegacyAgentOsGuardMetadata(surface, config)
  if (!metadata.enabled) {
    throw new LegacyAgentOsDisabledError(metadata, detail)
  }
}
