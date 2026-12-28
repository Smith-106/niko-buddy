// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { EMPTY_BOOK_RULES } from "./book-rules"
import {
  TWO_LAYER_WRITING_GOVERNANCE_VERSION,
  buildTwoLayerWritingGovernance,
} from "./index"

describe("Epic #100 Tier 2.5 buildTwoLayerWritingGovernance", () => {
  it("清晰划分 hardConstitution (P0/P1 机械硬门) 与 softCraftGuide (P2 软技法指南)", () => {
    const gov = buildTwoLayerWritingGovernance({
      bookRules: {
        loaded: true,
        rules: { ...EMPTY_BOOK_RULES, prohibitions: ["禁止现代热梗"] },
        promptFragment: "铁律：禁止现代热梗",
      },
      deAiGates: {
        loaded: true,
        configSource: "legacy_json",
        effectiveSkillId: "project:deai-1",
        defaultSkillId: "builtin:default",
        avoidWords: ["骤然", "陡然"],
        structuredRuleCount: 12,
        thresholds: { slopWarn: 0.4, slopBlock: 0.7 },
      },
      writingStyle: {
        loaded: true,
        genre: "悬疑",
        enabledPresetId: "style-noir",
        enabledPresetName: "冷硬悬疑",
      },
      writingSkills: {
        loaded: true,
        enabledSkillIds: ["skill-pacing", "skill-dialogue"],
      },
    })

    expect(gov.version).toBe(TWO_LAYER_WRITING_GOVERNANCE_VERSION)
    expect(gov.precedence).toBe("hardConstitution > softCraftGuide")

    // 硬宪法层：book-rules + de-ai-skills
    expect(gov.hardConstitution.enforcement).toBe("mechanical_hard_gate")
    expect(gov.hardConstitution.priorityOrder).toEqual(["P0_consistency", "P1_anti_ai"])
    expect(gov.hardConstitution.sources.map((s) => s.path)).toEqual([
      ".novel/book-rules.json",
      ".niko-buddy/de-ai-skills.json",
    ])
    expect(gov.hardConstitution.bookRules.loaded).toBe(true)
    expect(gov.hardConstitution.bookRules.rules.prohibitions).toEqual(["禁止现代热梗"])
    expect(gov.hardConstitution.deAiGates.effectiveSkillId).toBe("project:deai-1")
    expect(gov.hardConstitution.deAiGates.avoidWords).toEqual(["骤然", "陡然"])

    // 软技法层：writing-style + writing-skills
    expect(gov.softCraftGuide.enforcement).toBe("advisory_craft_guidance")
    expect(gov.softCraftGuide.priorityOrder).toEqual(["P2_craft_style"])
    expect(gov.softCraftGuide.sources.map((s) => s.path)).toEqual([
      ".niko-buddy/writing-style.json",
      ".niko-buddy/writing-skills.json",
    ])
    expect(gov.softCraftGuide.writingStyle.enabledPresetId).toBe("style-noir")
    expect(gov.softCraftGuide.writingSkills.enabledSkillCount).toBe(2)
    expect(gov.softCraftGuide.writingSkills.enabledSkillIds).toEqual(["skill-pacing", "skill-dialogue"])
  })

  it("缺省入参时安全降级为空治理对象且保持 2 层结构完整", () => {
    const empty = buildTwoLayerWritingGovernance()
    expect(empty.hardConstitution.bookRules.loaded).toBe(false)
    expect(empty.hardConstitution.deAiGates.avoidWords).toEqual([])
    expect(empty.softCraftGuide.writingStyle.loaded).toBe(false)
    expect(empty.softCraftGuide.writingSkills.enabledSkillCount).toBe(0)
  })
})
