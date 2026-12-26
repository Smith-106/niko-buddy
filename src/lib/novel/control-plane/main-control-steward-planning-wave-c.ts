// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-planning-wave-c.ts — `planning_studio` Wave C 只读扩展动作：
 * - `inspect_volume_production_kit`：查看卷级三件套（声线配额、细纲、账本）
 * - `reconcile_double_entry_ledger`：跨章/跨卷复式平账校验
 * - `evaluate_pre_launch_maturity`：开书前设定成熟度红蓝自检门
 *
 * 严格零写盘、零新增工具名（不破坏 22 工具 / 7 总管 / 122 Rust 工具断言）。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"

function readOptionalVolume(params: Record<string, unknown>): number | undefined {
  const raw = params.volumeNumber
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) return Math.floor(raw)
  return undefined
}

export async function handleInspectVolumeProductionKit(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<string> {
  const [{ loadOutlineModel }, { validateVolumeProductionKit }] = await Promise.all([
    import("../planning/outline-model-store"),
    import("../planning/volume-production-kit"),
  ])
  const { model } = await loadOutlineModel(projectPath)
  const volumeFilter = readOptionalVolume(params)
  if (!model) {
    return formatMainControlMcpOutput({ ok: false, reason: "outline_model_missing", volumes: [] })
  }
  const volumes = model.volumes
    .filter((v) => volumeFilter === undefined || v.number === volumeFilter)
    .map((v) => ({
      volume: v.number,
      title: v.title,
      hasProductionKit: v.productionKit !== undefined,
      validation: validateVolumeProductionKit(v.productionKit, v.number),
      productionKit: v.productionKit ?? null,
    }))
  return formatMainControlMcpOutput({ ok: true, volumeCount: volumes.length, volumes })
}

export async function handleReconcileDoubleEntryLedger(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<string> {
  const [{ loadOutlineModel }, { reconcileDoubleEntryLedgers }] = await Promise.all([
    import("../planning/outline-model-store"),
    import("../review/double-entry-ledger-validator"),
  ])
  const { model } = await loadOutlineModel(projectPath)
  const volumeFilter = readOptionalVolume(params)
  if (!model) {
    return formatMainControlMcpOutput({
      ok: true,
      errorCount: 0,
      warningCount: 0,
      checkedChapters: 0,
      discrepancies: [],
      characterAppearances: {},
      note: "outline-model.json 不存在，无可校验账本",
    })
  }
  const volumes = model.volumes
    .filter((v) => v.productionKit !== undefined && (volumeFilter === undefined || v.number === volumeFilter))
    .map((v) => ({ volume: v.number, kit: v.productionKit! }))
  const report = reconcileDoubleEntryLedgers({ volumes })
  return formatMainControlMcpOutput(report)
}

export async function handleEvaluatePreLaunchMaturity(projectPath: string): Promise<string> {
  const [
    { loadBookRulesReadOnly, loadWorldBlueprintReadOnly },
    { loadCharacterStates },
    { loadOutlineModel },
    { evaluatePreLaunchMaturityGate },
  ] = await Promise.all([
    import("../canon"),
    import("../character"),
    import("../planning/outline-model-store"),
    import("../planning/pre-launch-maturity-gate"),
  ])
  const [bookRulesLoad, worldBlueprintLoad, outlineModelLoad, charStore] = await Promise.all([
    loadBookRulesReadOnly(projectPath),
    loadWorldBlueprintReadOnly(projectPath),
    loadOutlineModel(projectPath),
    loadCharacterStates(projectPath).catch((err: unknown) => {
      logger.warn("main-control-steward-planning", "loadCharacterStates failed in pre-launch maturity gate", {
        error: toErrorMessage(err),
      })
      return { characters: [] }
    }),
  ])
  const knownCharacterNames = (charStore.characters ?? [])
    .map((c) => c.characterName.trim())
    .filter(Boolean)
  const report = evaluatePreLaunchMaturityGate({
    bookRules: bookRulesLoad.loaded ? bookRulesLoad.rules : null,
    worldBlueprint: worldBlueprintLoad.blueprint,
    outlineModel: outlineModelLoad.model,
    knownCharacterNames,
  })
  return formatMainControlMcpOutput(report)
}
