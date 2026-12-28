// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * writing-governance.ts — 4 份重叠写作规则文件的两层规范化治理投影（Epic #100 Tier 2.5）。
 *
 * 将原有 4 份平行配置文件清晰归并进 2 层权威语义：
 * - `hardConstitution`（硬宪法，P0/P1 机械强制门控）：
 *   1) `.novel/book-rules.json`（全书铁律 / 分期禁忌 / 同人边界）
 *   2) `.niko-buddy/de-ai-skills.json`（机械反 AI 门控与禁用词）
 * - `softCraftGuide`（软技法指南，P2 建议性文风与技法指引）：
 *   1) `.niko-buddy/writing-style.json`（项目文风预设）
 *   2) `.niko-buddy/writing-skills.json`（15 项核心写作技能包）
 *
 * 优先级固定：`hardConstitution > softCraftGuide`（硬宪法永远压过软文风建议）。
 */

import { EMPTY_BOOK_RULES, type BookRules } from "./book-rules"

export const TWO_LAYER_WRITING_GOVERNANCE_VERSION = "1.0" as const

export interface GovernanceLayerSourceRef {
  id: "book_rules" | "de_ai_skills" | "writing_style" | "writing_skills"
  path: string
  loaded: boolean
  priority: "P0" | "P1" | "P2"
}

export interface HardConstitutionLayer {
  layer: "hardConstitution"
  enforcement: "mechanical_hard_gate"
  priorityOrder: readonly ["P0_consistency", "P1_anti_ai"]
  sources: readonly [GovernanceLayerSourceRef, GovernanceLayerSourceRef]
  bookRules: {
    path: ".novel/book-rules.json"
    loaded: boolean
    rules: BookRules
    promptFragment: string
  }
  deAiGates: {
    path: ".niko-buddy/de-ai-skills.json"
    loaded: boolean
    configSource?: string
    effectiveSkillId: string | null
    defaultSkillId?: string | null
    avoidWords: readonly string[]
    structuredRuleCount?: number
    thresholds?: { slopWarn: number; slopBlock: number }
  }
}

export interface SoftCraftGuideLayer {
  layer: "softCraftGuide"
  enforcement: "advisory_craft_guidance"
  priorityOrder: readonly ["P2_craft_style"]
  sources: readonly [GovernanceLayerSourceRef, GovernanceLayerSourceRef]
  writingStyle: {
    path: ".niko-buddy/writing-style.json"
    loaded: boolean
    genre: string | null
    enabledPresetId: string | null
    enabledPresetName: string | null
    omittedInCompact?: boolean
  }
  writingSkills: {
    path: ".niko-buddy/writing-skills.json"
    loaded: boolean
    enabledSkillCount: number
    enabledSkillIds: readonly string[]
  }
}

export interface TwoLayerWritingGovernance {
  version: typeof TWO_LAYER_WRITING_GOVERNANCE_VERSION
  precedence: "hardConstitution > softCraftGuide"
  hardConstitution: HardConstitutionLayer
  softCraftGuide: SoftCraftGuideLayer
}

export interface BuildTwoLayerWritingGovernanceInput {
  bookRules?: {
    loaded?: boolean
    rules?: BookRules | null
    promptFragment?: string
  }
  deAiGates?: {
    loaded?: boolean
    configSource?: string
    effectiveSkillId?: string | null
    defaultSkillId?: string | null
    avoidWords?: readonly string[]
    structuredRuleCount?: number
    thresholds?: { slopWarn: number; slopBlock: number }
  }
  writingStyle?: {
    loaded?: boolean
    genre?: string | null
    enabledPresetId?: string | null
    enabledPresetName?: string | null
    omittedInCompact?: boolean
  }
  writingSkills?: {
    loaded?: boolean
    enabledSkillIds?: readonly string[]
  }
}

function buildHardConstitutionLayer(
  input: Pick<BuildTwoLayerWritingGovernanceInput, "bookRules" | "deAiGates">,
): HardConstitutionLayer {
  const bookRulesLoaded = input.bookRules?.loaded === true
  const deAiLoaded = input.deAiGates?.loaded === true
  const avoidWords = Array.isArray(input.deAiGates?.avoidWords)
    ? [...input.deAiGates.avoidWords]
    : []
  return {
    layer: "hardConstitution",
    enforcement: "mechanical_hard_gate",
    priorityOrder: ["P0_consistency", "P1_anti_ai"],
    sources: [
      { id: "book_rules", path: ".novel/book-rules.json", loaded: bookRulesLoaded, priority: "P0" },
      { id: "de_ai_skills", path: ".niko-buddy/de-ai-skills.json", loaded: deAiLoaded, priority: "P1" },
    ],
    bookRules: {
      path: ".novel/book-rules.json",
      loaded: bookRulesLoaded,
      rules: input.bookRules?.rules ?? EMPTY_BOOK_RULES,
      promptFragment: input.bookRules?.promptFragment ?? "",
    },
    deAiGates: {
      path: ".niko-buddy/de-ai-skills.json",
      loaded: deAiLoaded,
      ...(input.deAiGates?.configSource !== undefined ? { configSource: input.deAiGates.configSource } : {}),
      effectiveSkillId: input.deAiGates?.effectiveSkillId ?? null,
      ...(input.deAiGates?.defaultSkillId !== undefined ? { defaultSkillId: input.deAiGates.defaultSkillId } : {}),
      avoidWords,
      ...(input.deAiGates?.structuredRuleCount !== undefined ? { structuredRuleCount: input.deAiGates.structuredRuleCount } : {}),
      ...(input.deAiGates?.thresholds !== undefined ? { thresholds: input.deAiGates.thresholds } : {}),
    },
  }
}

function buildSoftCraftGuideLayer(
  input: Pick<BuildTwoLayerWritingGovernanceInput, "writingStyle" | "writingSkills">,
): SoftCraftGuideLayer {
  const styleLoaded = input.writingStyle?.loaded === true
  const enabledSkillIds = Array.isArray(input.writingSkills?.enabledSkillIds)
    ? [...input.writingSkills.enabledSkillIds]
    : []
  const skillsLoaded = input.writingSkills?.loaded ?? enabledSkillIds.length > 0
  return {
    layer: "softCraftGuide",
    enforcement: "advisory_craft_guidance",
    priorityOrder: ["P2_craft_style"],
    sources: [
      { id: "writing_style", path: ".niko-buddy/writing-style.json", loaded: styleLoaded, priority: "P2" },
      { id: "writing_skills", path: ".niko-buddy/writing-skills.json", loaded: skillsLoaded, priority: "P2" },
    ],
    writingStyle: {
      path: ".niko-buddy/writing-style.json",
      loaded: styleLoaded,
      genre: input.writingStyle?.genre ?? null,
      enabledPresetId: input.writingStyle?.enabledPresetId ?? null,
      enabledPresetName: input.writingStyle?.enabledPresetName ?? null,
      ...(input.writingStyle?.omittedInCompact !== undefined
        ? { omittedInCompact: input.writingStyle.omittedInCompact }
        : {}),
    },
    writingSkills: {
      path: ".niko-buddy/writing-skills.json",
      loaded: skillsLoaded,
      enabledSkillCount: enabledSkillIds.length,
      enabledSkillIds,
    },
  }
}

/**
 * 组装两层写作治理快照（纯函数，零 IO）：
 * - `hardConstitution` = `.novel/book-rules.json` + `.niko-buddy/de-ai-skills.json`
 * - `softCraftGuide` = `.niko-buddy/writing-style.json` + `.niko-buddy/writing-skills.json`
 */
export function buildTwoLayerWritingGovernance(
  input: BuildTwoLayerWritingGovernanceInput = {},
): TwoLayerWritingGovernance {
  return {
    version: TWO_LAYER_WRITING_GOVERNANCE_VERSION,
    precedence: "hardConstitution > softCraftGuide",
    hardConstitution: buildHardConstitutionLayer(input),
    softCraftGuide: buildSoftCraftGuideLayer(input),
  }
}
