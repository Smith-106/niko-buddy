// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { reconcileDoubleEntryLedgers } from "./double-entry-ledger-validator"

describe("double-entry-ledger-validator", () => {
  it("passes cleanly across volumes when opening==prev.closing, arithmetic balances, quotas hold, and seasons advance", () => {
    const report = reconcileDoubleEntryLedgers({
      volumes: [
        {
          volume: 1,
          kit: {
            characterVoiceQuotas: [{ characterName: "林渊", minAppearances: 1, maxAppearances: 2 }],
            continuityLedger: [
              {
                chapter: 1,
                balances: [
                  { accountKey: "gold:hero", opening: 100, delta: 50, closing: 150, kind: "currency" },
                  { accountKey: "xp:hero", opening: 10, delta: 5, closing: 15, kind: "cultivation" },
                ],
                appearingCharacters: ["林渊"],
                seasonAnchor: { season: "spring", dayIndex: 1 },
              },
            ],
          },
        },
        {
          volume: 2,
          kit: {
            characterVoiceQuotas: [{ characterName: "林渊", minAppearances: 1, maxAppearances: 2 }],
            continuityLedger: [
              {
                chapter: 2,
                balances: [
                  { accountKey: "gold:hero", opening: 150, delta: -30, closing: 120, kind: "currency" },
                  { accountKey: "xp:hero", opening: 15, delta: 10, closing: 25, kind: "cultivation" },
                ],
                appearingCharacters: ["林渊"],
                seasonAnchor: { season: "summer", dayIndex: 95 },
              },
            ],
          },
        },
      ],
    })
    expect(report.ok).toBe(true)
    expect(report.errorCount).toBe(0)
    expect(report.warningCount).toBe(0)
    expect(report.checkedChapters).toBe(2)
    expect(report.characterAppearances).toEqual({ 林渊: 2 })
  })

  it("detects opening mismatch, arithmetic failure, cultivation regression, quota bounds, skipped season, and day regression", () => {
    const report = reconcileDoubleEntryLedgers({
      ledgers: [
        {
          chapter: 1,
          balances: [
            { accountKey: "gold:hero", opening: 100, delta: 10, closing: 120, kind: "currency" },
            { accountKey: "xp:hero", opening: 50, delta: -10, closing: 40, kind: "cultivation" },
          ],
          appearingCharacters: ["配角甲"],
          seasonAnchor: { season: "spring", dayIndex: 20 },
        },
        {
          chapter: 2,
          balances: [
            { accountKey: "gold:hero", opening: 99, delta: 1, closing: 100, kind: "currency" },
            { accountKey: "xp:hero", opening: 40, delta: -5, closing: 35, monotonicNonDecreasing: true },
          ],
          appearingCharacters: ["配角甲"],
          seasonAnchor: { season: "autumn", dayIndex: 10 },
        },
      ],
      characterQuotas: [
        { characterName: "主角", minAppearances: 1 },
        { characterName: "配角甲", maxAppearances: 1 },
      ],
    })

    expect(report.ok).toBe(false)
    const codes = report.discrepancies.map((d) => d.code)
    expect(codes).toContain("arithmetic_conservation_failed")
    expect(codes).toContain("opening_closing_mismatch")
    expect(codes).toContain("monotonicity_violated")
    expect(codes).toContain("quota_under_min")
    expect(codes).toContain("quota_over_max")
    expect(codes).toContain("season_skipped")
    expect(codes).toContain("day_index_regressed")
  })

  it("handles empty input, volumes without quotas, blank keys/names, adjacent/same seasons, and error vs warning monotonicity", () => {
    const empty = reconcileDoubleEntryLedgers({})
    expect(empty).toEqual({
      ok: true,
      errorCount: 0,
      warningCount: 0,
      checkedChapters: 0,
      discrepancies: [],
      characterAppearances: {},
    })

    const noQuotaVol = reconcileDoubleEntryLedgers({
      volumes: [
        {
          volume: 1,
          kit: {
            continuityLedger: [
              {
                chapter: 1,
                balances: [
                  { accountKey: "   ", opening: 0, delta: 1, closing: 99 },
                  { accountKey: "mana:hero", opening: 10, delta: -2, closing: 8, kind: "cultivation" },
                  { accountKey: "stone:hero", opening: 10, delta: -1, closing: 9, kind: "resource", monotonicNonDecreasing: true },
                ],
                appearingCharacters: ["林渊", "  ", "林渊"],
                seasonAnchor: { season: "winter", dayIndex: 10 },
              },
              {
                chapter: 2,
                balances: [],
                appearingCharacters: ["苏璃"],
              },
              {
                chapter: 3,
                balances: [],
                seasonAnchor: { season: "winter", dayIndex: 10 },
              },
              {
                chapter: 4,
                balances: [],
                seasonAnchor: { season: "spring", dayIndex: 20 },
              },
              {
                chapter: 5,
                balances: [{ accountKey: "gold:hero", opening: 10, delta: 0, closing: 10 }],
                seasonAnchor: { season: "autumn", dayIndex: 15 },
              },
            ],
          },
        },
      ],
    })
    expect(noQuotaVol.characterAppearances).toEqual({ 林渊: 1, 苏璃: 1 })
    expect(noQuotaVol.discrepancies.some((d) => d.code === "monotonicity_violated" && d.severity === "warning" && d.volume === 1)).toBe(true)
    expect(noQuotaVol.discrepancies.some((d) => d.code === "monotonicity_violated" && d.severity === "error" && d.volume === 1)).toBe(true)
    expect(noQuotaVol.discrepancies.some((d) => d.code === "season_skipped" && d.volume === 1)).toBe(true)
    expect(noQuotaVol.discrepancies.some((d) => d.code === "day_index_regressed" && d.volume === 1)).toBe(true)

    const emptyWithQuotas = reconcileDoubleEntryLedgers({
      ledgers: [],
      characterQuotas: [
        { characterName: "   ", minAppearances: 1 },
        { characterName: "林渊", minAppearances: 1 },
      ],
    })
    expect(emptyWithQuotas.checkedChapters).toBe(0)
    expect(emptyWithQuotas.warningCount).toBe(1)
    expect(emptyWithQuotas.discrepancies[0]).toMatchObject({
      code: "quota_under_min",
      chapter: 0,
      subject: "林渊",
    })

    const flatNoQuotas = reconcileDoubleEntryLedgers({
      ledgers: [
        { chapter: 2, balances: [{ accountKey: "g", opening: 10, delta: 0, closing: 10 }] },
        { chapter: 1, balances: [{ accountKey: "g", opening: 5, delta: 5, closing: 10 }] },
      ],
    })
    expect(flatNoQuotas.ok).toBe(true)
    expect(flatNoQuotas.checkedChapters).toBe(2)

    const volQuotaBlankAndDup = reconcileDoubleEntryLedgers({
      volumes: [
        {
          volume: 1,
          kit: {
            characterVoiceQuotas: [
              { characterName: "  ", minAppearances: 1 },
              { characterName: "林渊", minAppearances: 2, maxAppearances: 0 },
            ],
            continuityLedger: [
              { chapter: 1, balances: [], appearingCharacters: ["林渊", "林渊"] },
            ],
          },
        },
        {
          volume: 2,
          kit: {},
        },
      ],
    })
    expect(volQuotaBlankAndDup.discrepancies.some((d) => d.code === "quota_over_max" && d.volume === 1)).toBe(true)
  })
})
