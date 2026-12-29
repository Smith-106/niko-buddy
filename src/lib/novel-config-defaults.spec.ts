import { describe, expect, it } from "vitest"
import {
  DEFAULT_NOVEL_CONFIG,
  DEFAULT_RERANK_CONFIG,
  SEARCH_RECIPE_IDS,
  TASK_PROMPT_KEYS,
  foldLegacyNovelConfigPatch,
  getNovelTaskModel,
  isSearchRecipeId,
  resolveNovelCommunitySummary,
  resolveNovelRetrieval,
  resolveNovelTaskModels,
  resolveNovelTypography,
} from "./novel-config-defaults"

describe("novel-config-defaults", () => {
  it("exports canonical search recipes and validates recipe ids accurately", () => {
    expect(SEARCH_RECIPE_IDS).toEqual(["default", "diverse", "local", "balanced"])
    for (const id of SEARCH_RECIPE_IDS) {
      expect(isSearchRecipeId(id)).toBe(true)
    }
    expect(isSearchRecipeId("unknown-recipe")).toBe(false)
    expect(isSearchRecipeId("")).toBe(false)
    expect(isSearchRecipeId(null)).toBe(false)
    expect(isSearchRecipeId(42)).toBe(false)
  })

  it("exports default rerank config, task prompt keys, and ADR-48/AG2 locked novel defaults", () => {
    expect(DEFAULT_RERANK_CONFIG).toMatchObject({
      enabled: false,
      useMainLlm: true,
      maxCandidates: 12,
      recipe: "default",
    })
    expect(TASK_PROMPT_KEYS).toEqual(["writing", "outline", "review", "summary", "extract"])
    expect(DEFAULT_NOVEL_CONFIG.retrieval.dualKbRoutingEnabled).toBe(true)
    expect(DEFAULT_NOVEL_CONFIG.retrieval.usefulnessRerankEnabled).toBe(true)
    expect(DEFAULT_NOVEL_CONFIG.retrieval.hardInjectEnabled).toBe(true)
    expect(DEFAULT_NOVEL_CONFIG.retrieval.trustFilterEnabled).toBe(true)
    expect(DEFAULT_NOVEL_CONFIG.preWriteGateMode).toBe("block")
    expect(DEFAULT_NOVEL_CONFIG.sceneBreakdownEnabled).toBe(true)
    expect(DEFAULT_NOVEL_CONFIG.stateDeltaBlocksTrackA).toBe(true)
  })

  it("keeps DEFAULT_NOVEL_CONFIG top-level keys strictly <= 35 and drops dead legacy keys", () => {
    const keys = Object.keys(DEFAULT_NOVEL_CONFIG)
    expect(keys.length).toBeLessThanOrEqual(35)
    expect(keys.length).toBe(33)
    for (const deadKey of [
      "autoExtractOnImport",
      "enableLegacyAgentOs",
      "consensusEnabled",
      "consensusWritingModels",
      "consensusReviewModels",
      "consensusDebateRounds",
    ]) {
      expect(keys).not.toContain(deadKey)
    }
  })

  it("resolves nested groups with legacy flat override compatibility and folds patches cleanly", () => {
    expect(resolveNovelTaskModels({ ...DEFAULT_NOVEL_CONFIG, reviewModel: "anthropic/sonnet" }).review).toBe(
      "anthropic/sonnet",
    )
    expect(getNovelTaskModel({ ...DEFAULT_NOVEL_CONFIG, extractModel: "ollama/qwen" }, "extract")).toBe("ollama/qwen")
    expect(resolveNovelTypography({ ...DEFAULT_NOVEL_CONFIG, quoteConvention: "直角引号" }).quoteConvention).toBe(
      "直角引号",
    )
    expect(resolveNovelCommunitySummary({ ...DEFAULT_NOVEL_CONFIG, communitySummaryInterval: 9 }).interval).toBe(9)
    expect(resolveNovelRetrieval({ ...DEFAULT_NOVEL_CONFIG, dualKbRoutingEnabled: false }).dualKbRoutingEnabled).toBe(
      false,
    )

    const folded = foldLegacyNovelConfigPatch(DEFAULT_NOVEL_CONFIG, {
      reviewModel: "openai/gpt-5",
      dialoguePunctuationStyle: "「」",
      communitySummaryEnabled: false,
      dualKbRoutingEnabled: false,
    })
    expect(folded.taskModels.review).toBe("openai/gpt-5")
    expect(folded.typography.dialoguePunctuationStyle).toBe("「」")
    expect(folded.communitySummary.enabled).toBe(false)
    expect(folded.retrieval.dualKbRoutingEnabled).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(folded, "reviewModel")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(folded, "dualKbRoutingEnabled")).toBe(false)
    expect(Object.keys(folded).length).toBe(33)
  })
})
