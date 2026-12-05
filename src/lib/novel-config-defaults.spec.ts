import { describe, expect, it } from "vitest"
import {
  DEFAULT_NOVEL_CONFIG,
  DEFAULT_RERANK_CONFIG,
  SEARCH_RECIPE_IDS,
  TASK_PROMPT_KEYS,
  isSearchRecipeId,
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
    expect(DEFAULT_NOVEL_CONFIG.dualKbRoutingEnabled).toBe(false)
    expect(DEFAULT_NOVEL_CONFIG.usefulnessRerankEnabled).toBe(false)
    expect(DEFAULT_NOVEL_CONFIG.hardInjectEnabled).toBe(true)
    expect(DEFAULT_NOVEL_CONFIG.preWriteGateMode).toBe("warn")
    expect(DEFAULT_NOVEL_CONFIG.sceneBreakdownEnabled).toBe(false)
    expect(DEFAULT_NOVEL_CONFIG.stateDeltaBlocksTrackA).toBe(false)
    expect(DEFAULT_NOVEL_CONFIG.trustFilterEnabled).toBe(false)
  })
})
