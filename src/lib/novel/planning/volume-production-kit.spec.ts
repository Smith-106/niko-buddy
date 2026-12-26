// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  OUTLINE_MODEL_SCHEMA_VERSION,
  outlineModelContentKey,
  validateOutlineModel,
  type OutlineModel,
} from "./outline-model"
import { validateVolumeProductionKit } from "./volume-production-kit"

describe("volume-production-kit", () => {
  it("keeps outlineModelContentKey byte-identical when productionKit is omitted", () => {
    const base: OutlineModel = {
      schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
      updatedAt: "2026-12-26",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "开篇",
          chapters: [],
        },
      ],
    }
    expect(outlineModelContentKey(base)).not.toContain("productionKit")
    expect(validateOutlineModel(base).ok).toBe(true)

    const withKit: OutlineModel = {
      ...base,
      volumes: [
        {
          ...base.volumes[0]!,
          productionKit: {
            version: "1.0",
            characterVoiceQuotas: [
              { characterName: "林渊", minAppearances: 2, maxAppearances: 10, voiceMarkers: ["少言"] },
            ],
            chapterBlueprints: [
              { chapter: 1, objective: "入城试探", requiredCharacters: ["林渊"], targetWords: 3000 },
            ],
            continuityLedger: [
              {
                chapter: 1,
                balances: [{ accountKey: "silver:linyuan", opening: 100, delta: -20, closing: 80, kind: "currency" }],
                appearingCharacters: ["林渊"],
                seasonAnchor: { season: "spring", dayIndex: 1 },
              },
            ],
          },
        },
      ],
    }
    expect(outlineModelContentKey(withKit)).toContain("productionKit")
    expect(validateOutlineModel(withKit).ok).toBe(true)
  })

  it("reports validation errors for invalid quotas, blueprints, and ledgers", () => {
    expect(validateVolumeProductionKit(undefined).ok).toBe(true)
    expect(validateVolumeProductionKit({}).ok).toBe(true)
    expect(
      validateVolumeProductionKit({
        characterVoiceQuotas: [{ characterName: null as unknown as string }],
      }).ok,
    ).toBe(false)
    const bad = validateVolumeProductionKit(
      {
        characterVoiceQuotas: [
          { characterName: "" },
          { characterName: "   " },
          { characterName: "林渊", minAppearances: 5, maxAppearances: 2 },
          { characterName: "林渊", minAppearances: 1.5, maxAppearances: -1 },
          { characterName: "配角甲", minAppearances: -1, maxAppearances: 2.5 },
        ],
        chapterBlueprints: [
          { chapter: 0, objective: "" },
          { chapter: 1.5, objective: "  " },
          { chapter: 1, objective: "ok", targetWords: 50 },
          { chapter: 1, objective: "dup", targetWords: 150.5 },
        ],
        continuityLedger: [
          { chapter: 0, balances: [] },
          {
            chapter: 1,
            balances: [
              { accountKey: "", opening: Number.NaN, delta: 0, closing: 0 },
              { accountKey: "a", opening: 0, delta: Number.POSITIVE_INFINITY, closing: 0 },
              { accountKey: "b", opening: 0, delta: 0, closing: Number.NEGATIVE_INFINITY },
            ],
            seasonAnchor: { season: "monsoon" as never, dayIndex: -1 },
          },
          {
            chapter: 1,
            balances: "not-array" as unknown as [],
            seasonAnchor: { season: "spring", dayIndex: Number.NaN },
          },
        ],
      },
      1,
    )
    expect(bad.ok).toBe(false)
    expect(bad.issues.length).toBeGreaterThanOrEqual(14)

    const nonArrayKit = validateVolumeProductionKit({
      characterVoiceQuotas: "bad" as unknown as [],
      chapterBlueprints: "bad" as unknown as [],
      continuityLedger: "bad" as unknown as [],
    })
    expect(nonArrayKit.ok).toBe(false)
    expect(nonArrayKit.issues).toEqual([
      "productionKit.characterVoiceQuotas 必须是数组",
      "productionKit.chapterBlueprints 必须是数组",
      "productionKit.continuityLedger 必须是数组",
    ])
  })
})
