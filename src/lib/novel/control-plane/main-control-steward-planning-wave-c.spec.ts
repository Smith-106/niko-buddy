// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const hoisted = vi.hoisted(() => ({
  loadOutlineModel: vi.fn(),
  loadBookRulesReadOnly: vi.fn(),
  loadWorldBlueprintReadOnly: vi.fn(),
  loadCharacterStates: vi.fn(),
}))

vi.mock("../planning/outline-model-store", () => ({
  loadOutlineModel: hoisted.loadOutlineModel,
}))
vi.mock("../canon", () => ({
  loadBookRulesReadOnly: hoisted.loadBookRulesReadOnly,
  loadWorldBlueprintReadOnly: hoisted.loadWorldBlueprintReadOnly,
}))
vi.mock("../character", () => ({
  loadCharacterStates: hoisted.loadCharacterStates,
}))

import {
  handleEvaluatePreLaunchMaturity,
  handleInspectVolumeProductionKit,
  handleReconcileDoubleEntryLedger,
} from "./main-control-steward-planning-wave-c"
import { createPlanningStudioTool } from "./main-control-steward-planning"

function makeSampleOutlineModel() {
  return {
    schemaVersion: 2,
    updatedAt: "2026-12-26",
    volumes: [
      {
        number: 1,
        title: "第一卷 启程",
        arc: "开篇",
        chapters: [
          {
            id: "v01c001",
            volume: 1,
            chapter: 1,
            title: "雨夜",
            pov: "林砚",
            arc: "起势",
            entities: ["林砚"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "立住危机", scenes: [], emotion: "紧张" },
            updatedAt: "2026-12-26",
          },
        ],
        productionKit: {
          characterVoiceQuotas: [{ characterName: "林砚", maxAppearances: 1, voiceMarkers: ["冷硬短句"] }],
          chapterBlueprints: [
            { chapter: 1, objective: "立住危机" },
          ],
          continuityLedger: [
            {
              chapter: 1,
              balances: [
                { accountKey: "gold:protagonist", opening: 100, delta: -20, closing: 80, kind: "currency" },
              ],
              appearingCharacters: ["林砚"],
              seasonAnchor: { season: "spring", dayIndex: 1 },
            },
            {
              chapter: 2,
              balances: [
                { accountKey: "gold:protagonist", opening: 99, delta: 0, closing: 99, kind: "currency" },
              ],
              appearingCharacters: ["林砚"],
              seasonAnchor: { season: "spring", dayIndex: 2 },
            },
          ],
        },
      },
      {
        number: 2,
        title: "第二卷 远行",
        arc: "进阶",
        chapters: [
          {
            id: "v02c003",
            volume: 2,
            chapter: 3,
            title: "渡口",
            pov: "林砚",
            arc: "转折",
            entities: ["林砚"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "渡江破局", scenes: [], emotion: "凝重" },
            updatedAt: "2026-12-26",
          },
        ],
      },
    ],
  }
}

describe("main-control-steward-planning-wave-c", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.loadOutlineModel.mockResolvedValue({ model: null, migratedFrom: null })
    hoisted.loadBookRulesReadOnly.mockResolvedValue({ loaded: false, rules: null })
    hoisted.loadWorldBlueprintReadOnly.mockResolvedValue({ blueprint: null })
    hoisted.loadCharacterStates.mockResolvedValue({ characters: [] })
  })

  it("outline-model 缺失时三个只读动作优雅降级", async () => {
    const kit = JSON.parse(await handleInspectVolumeProductionKit("/proj", {}))
    expect(kit).toMatchObject({ ok: false, reason: "outline_model_missing", volumes: [] })

    const ledger = JSON.parse(await handleReconcileDoubleEntryLedger("/proj", {}))
    expect(ledger).toMatchObject({ ok: true, errorCount: 0, checkedChapters: 0 })

    const maturity = JSON.parse(await handleEvaluatePreLaunchMaturity("/proj"))
    expect(maturity).toHaveProperty("ready")
    expect(maturity).toHaveProperty("score")
  })

  it("支持 volumeNumber 过滤、复式平账异常检出与开书成熟度评估", async () => {
    hoisted.loadOutlineModel.mockResolvedValue({ model: makeSampleOutlineModel(), migratedFrom: null })
    hoisted.loadBookRulesReadOnly.mockResolvedValue({
      loaded: true,
      rules: { version: "1.0", prohibitions: ["禁词"], allowedDeviations: [] },
    })
    hoisted.loadWorldBlueprintReadOnly.mockResolvedValue({
      blueprint: {
        version: "1.0",
        worldType: "xianxia",
        layers: {
          axioms: ["凡人不可御剑"],
          background: ["大夏景元"],
          geography: ["九州"],
          cultures: ["礼法"],
          conflicts: ["仙凡之隔"],
        },
      },
    })
    hoisted.loadCharacterStates.mockResolvedValue({
      characters: [{ characterName: "林砚" }],
    })

    const kitAll = JSON.parse(await handleInspectVolumeProductionKit("/proj", {}))
    expect(kitAll.ok).toBe(true)
    expect(kitAll.volumeCount).toBe(2)

    const kitV1 = JSON.parse(await handleInspectVolumeProductionKit("/proj", { volumeNumber: 1 }))
    expect(kitV1.volumeCount).toBe(1)
    expect(kitV1.volumes[0].hasProductionKit).toBe(true)

    const ledger = JSON.parse(await handleReconcileDoubleEntryLedger("/proj", { volumeNumber: 1 }))
    expect(ledger.ok).toBe(false)
    expect(ledger.errorCount).toBeGreaterThanOrEqual(1)

    const maturity = JSON.parse(await handleEvaluatePreLaunchMaturity("/proj"))
    expect(maturity).toHaveProperty("blueChecks")
    expect(maturity).toHaveProperty("redChecks")
    expect(maturity.ready).toBe(false)

    // loadCharacterStates failure degrades cleanly with empty character list
    hoisted.loadCharacterStates.mockRejectedValueOnce(new Error("char store unavailable"))
    const degraded = JSON.parse(await handleEvaluatePreLaunchMaturity("/proj"))
    expect(degraded).toHaveProperty("ready")
  })

  it("planning_studio 工具以 auto 权限派发全部 3 个 Wave C 只读动作", async () => {
    const tool = createPlanningStudioTool("/proj", "standard")
    for (const action of [
      "inspect_volume_production_kit",
      "reconcile_double_entry_ledger",
      "evaluate_pre_launch_maturity",
    ]) {
      expect(tool.resolvePermission?.({ action })).toBe("auto")
      const raw = await tool.execute({ action })
      const parsed = JSON.parse(raw)
      expect(parsed).toBeTypeOf("object")
    }
  })
})
