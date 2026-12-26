// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { EMPTY_BOOK_RULES } from "./book-rules"
import { createEmptyWorldBlueprint } from "./world-blueprint"
import { OUTLINE_MODEL_SCHEMA_VERSION, type OutlineModel } from "./outline-model"
import { evaluatePreLaunchMaturityGate } from "./pre-launch-maturity-gate"

describe("pre-launch-maturity-gate", () => {
  it("reports ready when blue and red hard checks pass", () => {
    const outlineModel: OutlineModel = {
      schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
      updatedAt: "2026-12-26",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "开篇",
          productionKit: {
            characterVoiceQuotas: [{ characterName: "林渊", minAppearances: 1 }],
            chapterBlueprints: [{ chapter: 1, objective: "起势", requiredCharacters: ["林渊"] }],
            continuityLedger: [
              {
                chapter: 1,
                balances: [{ accountKey: "gold", opening: 10, delta: 5, closing: 15 }],
                appearingCharacters: ["林渊"],
                seasonAnchor: { season: "spring", dayIndex: 1 },
              },
            ],
          },
          chapters: [
            {
              id: "v01c001",
              volume: 1,
              chapter: 1,
              title: "楔子",
              pov: "林渊",
              arc: "起势",
              entities: ["林渊"],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "建立悬念", scenes: [], emotion: "紧张" },
              updatedAt: "2026-12-26",
            },
          ],
        },
      ],
    }

    const report = evaluatePreLaunchMaturityGate({
      bookRules: {
        ...EMPTY_BOOK_RULES,
        protagonist: { name: "林渊", personalityLock: ["克制"], behavioralConstraints: [] },
        purgeTerms: ["废词"],
        spoilerGuards: [{ term: "真凶", unlockChapter: 10 }],
      },
      worldBlueprint: {
        ...createEmptyWorldBlueprint("xianxia"),
        layers: {
          axioms: ["灵气守恒"],
          background: ["大夏王朝"],
          geography: ["九州"],
          cultures: ["宗门礼制"],
          conflicts: ["正魔之争"],
        },
      },
      outlineModel,
      knownCharacterNames: ["林渊"],
    })

    expect(report.blueChecks).toHaveLength(4)
    expect(report.redChecks).toHaveLength(4)
    expect(report.totalCount).toBe(8)
    expect(report.ready).toBe(true)
    expect(report.blockers).toEqual([])
  })

  it("blocks launch on missing artifacts, purge/allowed collision, and ledger errors", () => {
    const report = evaluatePreLaunchMaturityGate({
      bookRules: {
        ...EMPTY_BOOK_RULES,
        purgeTerms: ["残词"],
        allowedDeviations: ["残词"],
      },
      worldBlueprint: null,
      outlineModel: {
        schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
        updatedAt: "2026-12-26",
        volumes: [
          {
            number: 1,
            title: "第一卷",
            arc: "",
            productionKit: {
              chapterBlueprints: [{ chapter: 1, objective: "入场", requiredCharacters: ["无名氏"] }],
              continuityLedger: [
                {
                  chapter: 1,
                  balances: [{ accountKey: "gold", opening: 10, delta: 5, closing: 99 }],
                },
              ],
            },
            chapters: [
              {
                id: "v01c001",
                volume: 1,
                chapter: 1,
                title: "第1章",
                pov: "",
                arc: "",
                entities: [],
                foreshadow: { plant: [], payoff: [] },
                constraints: [],
                prose: { goal: "", scenes: [], emotion: "" },
                updatedAt: "2026-12-26",
              },
            ],
          },
        ],
      },
      knownCharacterNames: ["林渊"],
    })

    expect(report.ready).toBe(false)
    expect(report.blockers.some((b) => b.includes("world_blueprint_valid"))).toBe(true)
    expect(report.blockers.some((b) => b.includes("no_purge_spoiler_collision"))).toBe(true)
    expect(report.blockers.some((b) => b.includes("no_double_entry_errors"))).toBe(true)
    expect(report.redChecks.find((c) => c.id === "no_empty_chapter_goals")?.passed).toBe(false)
    expect(report.redChecks.find((c) => c.id === "character_cast_consistency")?.passed).toBe(false)
  })

  it("covers invalid worldBlueprint findings, missing protagonist/quota permutations, spoiler guard errors, and cast deduplication", () => {
    const emptyOutline: OutlineModel = {
      schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
      updatedAt: "2026-12-26",
      volumes: [],
    }
    const invalidWbReport = evaluatePreLaunchMaturityGate({
      bookRules: {
        ...EMPTY_BOOK_RULES,
        protagonist: { name: "   ", personalityLock: [], behavioralConstraints: [] },
        spoilerGuards: [{ term: "  ", unlockChapter: 0 }],
      },
      worldBlueprint: createEmptyWorldBlueprint("xianxia"),
      outlineModel: emptyOutline,
    })
    expect(invalidWbReport.ready).toBe(false)
    expect(invalidWbReport.blueChecks.find((c) => c.id === "world_blueprint_valid")?.message).toContain("世界观蓝图存在阻塞问题")
    expect(invalidWbReport.blueChecks.find((c) => c.id === "protagonist_and_voice_quotas_defined")?.message).toBe("缺少主角人设锁与卷级声线配额")
    expect(invalidWbReport.redChecks.find((c) => c.id === "no_purge_spoiler_collision")?.passed).toBe(false)
    expect(invalidWbReport.redChecks.find((c) => c.id === "character_cast_consistency")?.passed).toBe(true)

    const onlyMissingProtagonist = evaluatePreLaunchMaturityGate({
      bookRules: null,
      worldBlueprint: null,
      outlineModel: {
        schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
        updatedAt: "2026-12-26",
        volumes: [
          {
            number: 1,
            title: "v1",
            arc: "a",
            productionKit: {
              characterVoiceQuotas: [{ characterName: "配角" }],
              chapterBlueprints: [
                { chapter: 1, objective: "o", requiredCharacters: ["无名", "无名", "  ", "配角"] },
              ],
            },
            chapters: [],
          },
        ],
      },
    })
    expect(onlyMissingProtagonist.blueChecks.find((c) => c.id === "book_rules_loaded")?.passed).toBe(false)
    expect(onlyMissingProtagonist.blueChecks.find((c) => c.id === "outline_has_volumes_and_chapters")?.passed).toBe(false)
    expect(onlyMissingProtagonist.blueChecks.find((c) => c.id === "protagonist_and_voice_quotas_defined")?.message).toBe("缺少主角人设锁")
    expect(onlyMissingProtagonist.redChecks.find((c) => c.id === "character_cast_consistency")?.message).toContain("无名")

    const onlyMissingQuotas = evaluatePreLaunchMaturityGate({
      bookRules: {
        ...EMPTY_BOOK_RULES,
        protagonist: { name: "林渊", personalityLock: ["冷静"], behavioralConstraints: [] },
      },
      worldBlueprint: null,
      outlineModel: {
        schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
        updatedAt: "2026-12-26",
        volumes: [
          {
            number: 1,
            title: "v1",
            arc: "a",
            productionKit: {
              chapterBlueprints: [{ chapter: 1, objective: "o" }],
            },
            chapters: [],
          },
        ],
      },
    })
    expect(onlyMissingQuotas.blueChecks.find((c) => c.id === "protagonist_and_voice_quotas_defined")?.message).toBe("缺少卷级声线配额")
  })
})
