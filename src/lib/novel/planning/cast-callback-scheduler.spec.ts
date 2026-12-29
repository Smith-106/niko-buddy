// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { logger } from "@/lib/utils"
import type { CharacterState, CharacterStateStore } from "../character/character-state"
import type { EncounterMatrixStore } from "../character/encounter-matrix"
import type { ForeshadowingStore } from "./foreshadowing-tracker"
import type { SubplotBoardStore } from "./subplot-board"
import { OUTLINE_MODEL_SCHEMA_VERSION, outlineChapterId, type OutlineModel } from "./outline-model"
import {
  castCallbacksToContextText,
  computeAbsenceWeight,
  suggestCastCallbacks,
  suggestProjectCastCallbacks,
} from "./cast-callback-scheduler"

function makeCharacter(overrides: Partial<CharacterState> & { characterName: string }): CharacterState {
  return {
    currentLocation: "青云镇",
    status: "正常",
    equipment: [],
    abilities: [],
    relationships: {},
    lastUpdatedChapter: 10,
    lastUpdatedAt: "2026-12-28T00:00:00Z",
    ...overrides,
  }
}

function makeOutlineModel(): OutlineModel {
  return {
    schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
    updatedAt: "2026-12-28T00:00:00Z",
    volumes: [
      {
        number: 1,
        title: "第一卷·青云启程",
        arc: "主角从青云镇踏入修行界",
        chapters: [
          {
            id: outlineChapterId(1, 1),
            volume: 1,
            chapter: 1,
            title: "启程",
            pov: "林渊",
            arc: "青云旧事",
            entities: ["林渊", "沈清河"],
            foreshadow: { plant: ["f-jade-seal"], payoff: [] },
            constraints: [],
            prose: { goal: "离乡", scenes: ["青云镇茶肆告别"], emotion: "怅然" },
            updatedAt: "2026-12-28T00:00:00Z",
          },
          {
            id: outlineChapterId(1, 70),
            volume: 1,
            chapter: 70,
            title: "山雨欲来",
            pov: "林渊",
            arc: "前夜",
            entities: ["林渊"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "集结旧部", scenes: ["北境关前"], emotion: "紧绷" },
            updatedAt: "2026-12-28T00:00:00Z",
          },
        ],
      },
      {
        number: 2,
        title: "第二卷·北境血战",
        arc: "北境决战与青云旧盟重逢",
        peakTier: "climax",
        peakIntensity: 88,
        peakClimaxEvent: "青云旧盟在寒霜谷支援破局",
        chapters: [
          {
            id: outlineChapterId(2, 71),
            volume: 2,
            chapter: 71,
            title: "寒霜谷重逢",
            pov: "林渊",
            arc: "北境血战",
            entities: ["林渊", "沈清河"],
            foreshadow: { plant: [], payoff: ["f-jade-seal"] },
            constraints: [],
            prose: {
              goal: "沈清河携残缺玉玺从青云镇赶赴寒霜谷解围",
              scenes: ["寒霜谷破阵", "玉玺验明正身"],
              emotion: "热血",
            },
            updatedAt: "2026-12-28T00:00:00Z",
          },
        ],
      },
    ],
  }
}

describe("cast-callback-scheduler", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("ranks dormant high-intimacy ally with unresolved foreshadowing and subplot above minor NPCs", () => {
    const characters: CharacterStateStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      characters: [
        makeCharacter({
          characterName: "林渊",
          currentLocation: "北境军营",
          lastSeenChapter: 64,
          lastUpdatedChapter: 64,
        }),
        makeCharacter({
          characterName: "沈清河",
          currentLocation: "青云镇",
          status: "闭关疗伤",
          relationships: { 林渊: "师父与救命恩人", 苏晴: "盟友" },
          lastSeenChapter: 12,
          lastUpdatedChapter: 12,
        }),
        makeCharacter({
          characterName: "客栈掌柜",
          currentLocation: "青云镇",
          status: "经营客栈",
          relationships: {},
          lastSeenChapter: 12,
          lastUpdatedChapter: 12,
        }),
      ],
    }

    const encounterMatrix: EncounterMatrixStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      edges: [
        { a: "林渊", b: "沈清河", chapter: 2, context: "授剑", witnessedBy: ["苏晴"] },
        { a: "林渊", b: "沈清河", chapter: 6, context: "共御强敌", witnessedBy: ["陆尘"] },
        { a: "沈清河", b: "苏晴", chapter: 10, context: "托付玉玺", witnessedBy: [] },
        { a: "沈清河", b: "陆尘", chapter: 12, context: "密谈", witnessedBy: [] },
        { a: "林渊", b: "客栈掌柜", chapter: 12, context: "投宿", witnessedBy: [] },
      ],
    }

    const foreshadowing: ForeshadowingStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      items: [
        {
          id: "f-jade-seal",
          name: "残缺玉玺的身世",
          description: "沈清河临别时暗藏半枚玉玺",
          status: "advanced",
          plantedChapter: 10,
          advancedChapters: [12],
          relatedCharacters: ["沈清河"],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "f-resolved",
          name: "已回收旧账",
          description: "已完结",
          status: "resolved",
          plantedChapter: 3,
          advancedChapters: [],
          resolvedChapter: 8,
          relatedCharacters: ["客栈掌柜"],
          relatedEvents: [],
          notes: "",
        },
      ],
    }

    const subplots: SubplotBoardStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      items: [
        {
          id: "sp-qingyun-oath",
          title: "青云宗旧部重组",
          status: "active",
          startChapter: 11,
          relatedCharacters: ["沈清河"],
          summary: "沈清河暗中联络青云宗散落弟子",
          progress: ["第12章：已集结三名旧部"],
          notes: "",
        },
      ],
    }

    const result = suggestCastCallbacks({
      currentChapter: 64,
      characters,
      encounterMatrix,
      foreshadowing,
      subplots,
      protagonistName: "林渊",
    })

    expect(result.suggestions).toHaveLength(2)
    expect(result.suggestions[0]!.characterName).toBe("沈清河")
    expect(result.suggestions[1]!.characterName).toBe("客栈掌柜")
    expect(result.suggestions[0]!.score).toBeGreaterThan(result.suggestions[1]!.score)
    expect(result.suggestions[0]!.scoreBreakdown.intimacyWeight).toBeGreaterThan(
      result.suggestions[1]!.scoreBreakdown.intimacyWeight,
    )
    expect(result.suggestions[0]!.scoreBreakdown.unresolvedHookWeight).toBe(20)
    expect(result.suggestions[1]!.scoreBreakdown.unresolvedHookWeight).toBe(0)
    expect(result.suggestions[0]!.suggestedCausalBridge).toContain("残缺玉玺的身世")
    expect(result.suggestions[0]!.suggestedCausalBridge).toContain("青云宗旧部重组")
    expect(result.suggestions[0]!.suggestedCausalBridge).toContain("青云镇")
    expect(result.suggestions[0]!.suggestedCausalBridge).toContain("林渊（师父与救命恩人）")
  })

  it("excludes deceased characters, active recent characters, and protagonist", () => {
    const characters: CharacterStateStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      characters: [
        makeCharacter({ characterName: "林渊", lastSeenChapter: 5 }),
        makeCharacter({ characterName: "已故长老", isAlive: false, deathChapter: 15, lastSeenChapter: 15 }),
        makeCharacter({ characterName: "阵亡暗卫", deathChapter: 18, lastSeenChapter: 18 }),
        makeCharacter({ characterName: "近期同伴", isAlive: true, lastSeenChapter: 45 }),
        makeCharacter({ characterName: "幸存旧友", isAlive: true, lastSeenChapter: 20, currentLocation: "白鹿书院" }),
      ],
    }

    const result = suggestCastCallbacks({
      currentChapter: 50,
      protagonistName: "林渊",
      minAbsenceChapters: 10,
      characters,
    })

    expect(result.suggestions.map((s) => s.characterName)).toEqual(["幸存旧友"])
    expect(result.suggestions[0]!.absentChapters).toBe(30)
  })

  it("boosts targetPeak relevance and flags peakTransitionUpcoming when within 10 chapters of next volume", () => {
    const outlineModel = makeOutlineModel()
    const characters: CharacterStateStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      characters: [
        makeCharacter({ characterName: "林渊", currentLocation: "北境关", lastSeenChapter: 65 }),
        makeCharacter({
          characterName: "沈清河",
          currentLocation: "青云镇",
          relationships: { 林渊: "师父" },
          lastSeenChapter: 15,
        }),
        makeCharacter({
          characterName: "南荒药师",
          currentLocation: "赤焰沼泽",
          relationships: { 林渊: "旧识" },
          lastSeenChapter: 15,
        }),
      ],
    }
    const foreshadowing: ForeshadowingStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      items: [
        {
          id: "f-jade-seal",
          name: "残缺玉玺",
          description: "关联青云镇旧盟",
          status: "planted",
          plantedChapter: 1,
          advancedChapters: [],
          relatedCharacters: ["沈清河"],
          relatedEvents: [],
          notes: "",
        },
      ],
    }

    const upcoming = suggestCastCallbacks({
      currentChapter: 65,
      targetPeak: "北境血战",
      protagonistName: "林渊",
      characters,
      foreshadowing,
      outlineModel,
    })

    expect(upcoming.peakTransitionUpcoming).toBe(true)
    expect(upcoming.chaptersToNextVolume).toBe(6)
    expect(upcoming.nextVolumeNumber).toBe(2)
    expect(upcoming.nextVolumeTitle).toBe("第二卷·北境血战")
    expect(upcoming.targetPeakLabel).toBe("第二卷·北境血战")

    const shen = upcoming.suggestions.find((s) => s.characterName === "沈清河")!
    const medic = upcoming.suggestions.find((s) => s.characterName === "南荒药师")!
    expect(shen.scoreBreakdown.targetPeakRelevanceWeight).toBeGreaterThan(0)
    expect(medic.scoreBreakdown.targetPeakRelevanceWeight).toBe(0)
    expect(shen.targetPeakMatches.length).toBeGreaterThanOrEqual(2)

    const farFromBoundary = suggestCastCallbacks({
      currentChapter: 50,
      targetPeak: 2,
      protagonistName: "林渊",
      characters,
      foreshadowing,
      outlineModel,
    })
    expect(farFromBoundary.peakTransitionUpcoming).toBe(false)
    expect(farFromBoundary.chaptersToNextVolume).toBe(21)
  })

  it("groups nostalgic old-location callbacks cleanly while filtering generic and recently visited locations", () => {
    const characters: CharacterStateStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      characters: [
        makeCharacter({ characterName: "林渊", currentLocation: "皇城", lastSeenChapter: 80 }),
        makeCharacter({ characterName: "皇城旧吏", currentLocation: "皇城", lastSeenChapter: 20 }),
        makeCharacter({ characterName: "无名散修", currentLocation: "未知", lastSeenChapter: 15 }),
        makeCharacter({ characterName: "空白定位", currentLocation: "   ", lastSeenChapter: 15 }),
        makeCharacter({ characterName: "沈清河", currentLocation: "青云镇", lastSeenChapter: 12 }),
        makeCharacter({ characterName: "铁匠老周", currentLocation: "青云镇", lastSeenChapter: 18 }),
        makeCharacter({ characterName: "白鹿院长", currentLocation: "白鹿书院", lastSeenChapter: 35 }),
      ],
    }

    const foreshadowing: ForeshadowingStore = {
      lastUpdated: "2026-12-28T00:00:00Z",
      items: [
        {
          id: "f-well",
          name: "青云古井秘道",
          description: "青云镇后山古井通往灵脉",
          status: "planted",
          plantedChapter: 8,
          advancedChapters: [],
          relatedCharacters: ["沈清河"],
          relatedEvents: [],
          notes: "",
        },
      ],
    }

    const result = suggestCastCallbacks({
      currentChapter: 80,
      protagonistName: "林渊",
      characters,
      foreshadowing,
      outlineModel: makeOutlineModel(),
      targetPeak: "北境血战",
    })

    const locations = result.locationCallbacks.map((l) => l.location)
    expect(locations).toEqual(["青云镇", "白鹿书院"])
    expect(locations).not.toContain("未知")
    expect(locations).not.toContain("皇城")

    const qingyun = result.locationCallbacks[0]!
    expect(qingyun.lastVisitedChapter).toBe(18)
    expect(qingyun.absentChapters).toBe(62)
    expect(qingyun.residentCharacters).toEqual(["沈清河", "铁匠老周"])
    expect(qingyun.unresolvedHooks).toContain("青云古井秘道")
    expect(qingyun.targetPeakRelevant).toBe(true)

    const contextText = castCallbacksToContextText(result)
    expect(contextText).toContain("青云镇")
    expect(contextText).toContain("沈清河")
  })

  it("keeps absenceWeight peaking in the 30-100 sweet spot and non-zero beyond 150 chapters", () => {
    const w15 = computeAbsenceWeight(15)
    const w65 = computeAbsenceWeight(65)
    const w140 = computeAbsenceWeight(140)
    const w300 = computeAbsenceWeight(300)

    expect(w65).toBeGreaterThan(w15)
    expect(w65).toBeGreaterThan(w140)
    expect(w140).toBeGreaterThan(w300)
    expect(w300).toBeGreaterThan(0)
  })

  it("loads project stores concurrently in suggestProjectCastCallbacks and fail-softs with logger.warn on non-ENOENT errors", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})

    const result = await suggestProjectCastCallbacks(
      "/mock/project",
      { currentChapter: 64, protagonistName: "林渊", maxSuggestions: 20 },
      {
        loadCharacterStates: async () => ({
          lastUpdated: "2026-12-28T00:00:00Z",
          characters: [
            makeCharacter({ characterName: "林渊", currentLocation: "京城", lastSeenChapter: 64 }),
            makeCharacter({ characterName: "沈清河", currentLocation: "青云镇", lastSeenChapter: 14 }),
          ],
        }),
        loadEncounterMatrix: async () => {
          throw new Error("ENOENT: no such file or directory")
        },
        loadEntityAliases: async () => {
          throw new Error("ENOENT: no such file or directory")
        },
        loadForeshadowingTracker: async () => {
          throw new Error("disk I/O permission denied")
        },
        loadSubplotBoard: async () => ({ items: [], lastUpdated: "" }),
        loadOutlineModel: async () => ({
          model: null,
          migratedFrom: null,
          error: "JSON 解析失败（语法错误）",
        }),
      },
    )

    expect(result.maxSuggestions).toBe(15)
    expect(result.suggestions.map((s) => s.characterName)).toEqual(["沈清河"])
    expect(result.degradedSources).toEqual(["foreshadowing-tracker", "outline-model"])
    expect(warnSpy).toHaveBeenCalledTimes(2)
  })

  it("Issue #112 (#104-4): computes lastSeenChapter as max(lastSeen, lastUpdated, encounterMatrixMax) with alias normalization", () => {
    const characters: CharacterStateStore = {
      lastUpdated: "2026-12-29T00:00:00Z",
      characters: [
        makeCharacter({ characterName: "林渊", currentLocation: "京城", lastSeenChapter: 64, lastUpdatedChapter: 64 }),
        // character-states 里停留在 Ch.34，但 encounter-matrix 里第 63 章已通过别名出场 -> 绝不能误判为缺席 30 章
        makeCharacter({ characterName: "苏晚", currentLocation: "云州", lastSeenChapter: 34, lastUpdatedChapter: 34 }),
        // character-states 里 lastSeenChapter 落后于 lastUpdatedChapter (20 vs 58) -> 取 58（并被 witnessedBy 63 进一步更新）
        makeCharacter({ characterName: "陆沉", currentLocation: "南境", lastSeenChapter: 20, lastUpdatedChapter: 58 }),
        // 真正缺席：仅 Ch.15 出场
        makeCharacter({ characterName: "白老", currentLocation: "药庐", lastSeenChapter: 15, lastUpdatedChapter: 15 }),
      ],
    }
    const encounterMatrix: EncounterMatrixStore = {
      lastUpdated: "2026-12-29T00:00:00Z",
      edges: [
        { a: "林渊", b: "阿晚", chapter: 63, context: "云州夜谈", witnessedBy: ["陆沉"] },
      ],
    }

    const res = suggestCastCallbacks({
      currentChapter: 64,
      protagonistName: "林渊",
      minAbsenceChapters: 10,
      characters,
      encounterMatrix,
      entityAliases: { 苏晚: ["阿晚"] },
    })

    expect(res.suggestions.map((s) => s.characterName)).toEqual(["白老"])
    // 若调低 minAbsenceChapters=1，验证苏晚与陆沉的真实 lastSeenChapter 均为 63（而非 34 / 20）
    const allRes = suggestCastCallbacks({
      currentChapter: 64,
      protagonistName: "林渊",
      minAbsenceChapters: 1,
      characters,
      encounterMatrix,
      entityAliases: { 苏晚: ["阿晚"] },
    })
    const suWan = allRes.suggestions.find((s) => s.characterName === "苏晚")
    expect(suWan?.lastSeenChapter).toBe(63)
    expect(suWan?.absentChapters).toBe(1)
    const luChen = allRes.suggestions.find((s) => s.characterName === "陆沉")
    expect(luChen?.lastSeenChapter).toBe(63)
    expect(luChen?.absentChapters).toBe(1)
  })
})
