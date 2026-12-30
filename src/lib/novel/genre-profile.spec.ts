// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  COMMERCIAL_MALE_STRUCTURE_CUES,
  GENRE_PROFILE_BY_ID,
  OUTLINE_GENRE_CODES,
  WEB_NOVEL_GENRES,
  getDeAiExemptionsForGenre,
  getStructureCuesForGenre,
  resolveGenreProfile,
} from "./genre-profile"
import {
  OUTLINE_GENRE_CODES as CODES_FROM_PLANNING,
  OUTLINE_GENRE_CODE_TO_WEB_NOVEL,
  resolveDeAiGenre,
} from "./planning/genre-codes"
import {
  GENRE_BASELINES,
  WEB_NOVEL_GENRES as GENRES_FROM_DE_AI,
  getGenreBaseline,
} from "./de-ai/de-ai-rules"
import {
  GENRE_AUDIT_ACTIVATION,
  GENRE_REPAIR_SCOPE,
  GENRE_UPGRADE_THRESHOLDS,
  normalizeAuditGenre,
} from "./review/audit-taxonomy"
import { BUILT_IN_CRAFT_PRESETS } from "./skills/craft-preset-applier"

describe("genre-profile (#206.3..5 单一 GenreProfile 真源)", () => {
  it("注册表无重复 ID 与跨 Profile 别名冲突，且全部条目含合法 structureCues", () => {
    const profiles = Array.from(GENRE_PROFILE_BY_ID.values())
    expect(profiles.length).toBeGreaterThanOrEqual(20)

    const seenAliases = new Map<string, string>()
    for (const profile of profiles) {
      expect(profile.label.trim().length).toBeGreaterThan(0)
      expect(getStructureCuesForGenre(profile)).toBe(profile.structureCues)

      const keys = [
        profile.id,
        profile.label,
        profile.outlineCode,
        profile.deAiGenre,
        profile.audit?.auditKey,
        ...profile.aliases,
      ].filter((k): k is string => typeof k === "string" && k.trim().length > 0)

      for (const rawKey of keys) {
        const norm = rawKey.trim().toLowerCase()
        const existingOwner = seenAliases.get(norm)
        if (existingOwner !== undefined) {
          expect(existingOwner).toBe(profile.id)
        } else {
          seenAliases.set(norm, profile.id)
        }
        expect(resolveGenreProfile(rawKey)?.id).toBe(profile.id)
      }
    }
  })

  it("resolveGenreProfile 统一解析英文码 / 中文流派名 / 拼音键 / 空白与对象输入", () => {
    expect(resolveGenreProfile(undefined)).toBeUndefined()
    expect(resolveGenreProfile("")).toBeUndefined()
    expect(resolveGenreProfile("   ")).toBeUndefined()
    expect(resolveGenreProfile("non-existent-genre")).toBeUndefined()

    // 悬疑推理三套口径统一
    for (const alias of ["mystery", "MYSTERY", "tuili", "悬疑", "推理", "悬疑推理", "侦探"]) {
      expect(resolveGenreProfile(alias)?.id).toBe("mystery")
    }
    // 严肃文学 / 古风
    for (const alias of ["literary", "严肃文学", "纯文学", "社会派现实主义"]) {
      expect(resolveGenreProfile(alias)?.id).toBe("literary")
    }
    for (const alias of ["historical", "lishi", "历史", "古风", "gufeng"]) {
      expect(resolveGenreProfile(alias)?.id).toBe("historical")
    }
    // 传入已解析对象直接归一回自身
    const mystery = resolveGenreProfile("mystery")!
    expect(resolveGenreProfile(mystery)).toBe(mystery)
  })

  it("四域派生一致性：genre-codes / de-ai-rules / audit-taxonomy / craft-preset-applier", () => {
    // 1. planning/genre-codes (9 粗码)
    expect(CODES_FROM_PLANNING).toEqual(OUTLINE_GENRE_CODES)
    expect(OUTLINE_GENRE_CODES).toHaveLength(9)
    expect(OUTLINE_GENRE_CODE_TO_WEB_NOVEL).toEqual({
      mystery: "悬疑",
      xianxia: "仙侠",
      romance: "言情",
      military: undefined,
      scifi: "科幻",
      fantasy: undefined,
      historical: "历史",
      urban: "都市",
      general: undefined,
    })
    expect(resolveDeAiGenre("mystery")).toBe("悬疑")
    expect(resolveDeAiGenre("general")).toBeUndefined()

    // 2. de-ai-rules (14 流派基线)
    expect(GENRES_FROM_DE_AI).toEqual(WEB_NOVEL_GENRES)
    expect(GENRE_BASELINES).toHaveLength(14)
    expect(getGenreBaseline("mystery")?.genre).toBe("悬疑")
    expect(getGenreBaseline("tuili")?.genre).toBe("悬疑")
    expect(getGenreBaseline("dushi")?.genre).toBe("都市")

    // 3. audit-taxonomy (5 审计键)
    expect(Object.keys(GENRE_AUDIT_ACTIVATION).sort()).toEqual(["duanpian", "lingyi", "qita", "tiyu", "tuili"])
    expect(GENRE_REPAIR_SCOPE).toEqual({
      tuili: { consistency: "resettle_only" },
      lingyi: { consistency: "resettle_only" },
    })
    expect(GENRE_UPGRADE_THRESHOLDS).toEqual({
      "tuili:timeline_consistency": 1,
      "tuili:causal_chain": 1,
    })
    expect(normalizeAuditGenre("mystery")).toBe("tuili")
    expect(normalizeAuditGenre("悬疑")).toBe("tuili")
    expect(normalizeAuditGenre("tuili")).toBe("tuili")

    // 4. craft-preset-applier (预设题材对齐：所有注册表 craftPresetIds 均指向有效内置预设)
    const builtInPresetIds = new Set(BUILT_IN_CRAFT_PRESETS.map((p) => p.id))
    for (const profile of GENRE_PROFILE_BY_ID.values()) {
      for (const presetId of profile.craftPresetIds) {
        expect(builtInPresetIds.has(presetId)).toBe(true)
      }
    }
    expect(resolveGenreProfile("mystery")?.craftPresetIds).toEqual(resolveGenreProfile("tuili")?.craftPresetIds)
    expect(resolveGenreProfile("mystery")?.craftPresetIds).toEqual(resolveGenreProfile("悬疑")?.craftPresetIds)
    expect(resolveGenreProfile("mystery")?.craftPresetIds).toEqual(
      expect.arrayContaining(["cuttlefish-mystery", "deathgame-puzzle"]),
    )
    expect(resolveGenreProfile("严肃文学")?.craftPresetIds).toContain("literary-wuxia-history")
  })

  it("structureCues 契约：4 套词包齐备且缺省/商业男频回落商业男频黄金包", () => {
    expect(getStructureCuesForGenre(undefined)).toBe(COMMERCIAL_MALE_STRUCTURE_CUES)
    expect(getStructureCuesForGenre("unknown")).toBe(COMMERCIAL_MALE_STRUCTURE_CUES)
    expect(getStructureCuesForGenre("xuanhuan")).toBe(COMMERCIAL_MALE_STRUCTURE_CUES)
    const mysteryCues = getStructureCuesForGenre("mystery")
    expect(mysteryCues.packId).toBe("mystery")
    expect(getStructureCuesForGenre("推理")).toBe(mysteryCues)
    const romanceCues = getStructureCuesForGenre("romance")
    expect(romanceCues.packId).toBe("romance")
    expect(getStructureCuesForGenre("言情")).toBe(romanceCues)
    const literaryCues = getStructureCuesForGenre("literary")
    expect(literaryCues.packId).toBe("literary")
    expect(getStructureCuesForGenre("严肃文学")).toBe(literaryCues)
  })

  it("deAiExemptions 契约：仅严肃文学/古风配置 TIER1→TIER2 降档与有限密度上限，商业男频为 undefined", () => {
    expect(getDeAiExemptionsForGenre(undefined)).toBeUndefined()
    expect(getDeAiExemptionsForGenre("xuanhuan")).toBeUndefined()
    expect(getDeAiExemptionsForGenre("xianxia")).toBeUndefined()
    expect(getDeAiExemptionsForGenre("urban")).toBeUndefined()

    const literary = getDeAiExemptionsForGenre("严肃文学")
    expect(literary).toBeDefined()
    expect(literary!.downgradeTier1ToTier2).toEqual(expect.arrayContaining(["似乎", "仿佛", "如同", "宛如", "犹如"]))
    expect(literary!.maxDensityPerK).toBeGreaterThan(0)
    expect(literary!.maxDensityPerK).toBeLessThanOrEqual(5)

    const ancient = getDeAiExemptionsForGenre("古风")
    expect(ancient).toBeDefined()
    expect(ancient!.downgradeTier1ToTier2).toEqual(expect.arrayContaining(["仿佛", "如同", "宛如", "犹如"]))
    expect(ancient!.maxDensityPerK).toBeGreaterThan(0)
  })
})
