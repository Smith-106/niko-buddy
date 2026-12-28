import { describe, expect, it } from "vitest"
import { BUILT_IN_CHARACTER_AURAS } from "./character-aura-builtin"

describe("BUILT_IN_CHARACTER_AURAS", () => {
  it("loads the 8 generic commercial web-novel archetypes with the full field contract", () => {
    expect(BUILT_IN_CHARACTER_AURAS).toHaveLength(8)
    for (const aura of BUILT_IN_CHARACTER_AURAS) {
      expect(aura.id).toMatch(/^builtin-/)
      expect(aura.builtIn).toBe(true)
      expect(aura.name.length).toBeGreaterThan(0)
      expect(aura.category).toBeTruthy()
      expect(aura.sourceNote).toContain("系统内置人物灵魂")
      expect(aura.corpus.length).toBeGreaterThan(0)
      expect(aura.styleDescription.length).toBeGreaterThan(0)
      expect(aura.behaviorRules).toContain(aura.mentalModel)
      expect(aura.behaviorRules).toContain(aura.decisionHeuristics)
      expect(aura.boundaries).toContain("诚实边界")
      expect(aura.notes).toBe(aura.valueAntiPatterns)
      expect(aura.expressionDna).toBe(aura.styleDescription)
      expect(aura.honestyBoundaries).toContain("服从大纲")
      expect(aura.skillFolder).toBeUndefined()
    }
  })

  it("provides pure Chinese prose fields without curly quotes or ASCII letters", () => {
    const curlyQuoteRe = /[\u2018\u2019\u201C\u201D]/
    for (const aura of BUILT_IN_CHARACTER_AURAS) {
      for (const field of [
        aura.name,
        aura.category ?? "",
        aura.corpus,
        aura.expressionDna ?? "",
        aura.mentalModel ?? "",
        aura.decisionHeuristics ?? "",
        aura.valueAntiPatterns ?? "",
      ]) {
        expect(field).not.toMatch(curlyQuoteRe)
        expect(field).not.toMatch(/[A-Za-z]/)
      }
    }
  })

  it("replaces legacy celebrity presets with commercial web-novel archetypes", () => {
    const names = BUILT_IN_CHARACTER_AURAS.map((a) => a.name)
    for (const archetype of [
      "苟道老六",
      "热血少年",
      "高冷剑修",
      "腹黑权谋",
      "毒舌吐槽",
      "疯批反派",
      "市井精明",
      "温润伪善",
    ]) {
      expect(names).toContain(archetype)
    }
    for (const legacyName of ["秦始皇", "乔布斯", "马斯克", "芒格", "张雪峰", "李白", "居里夫人", "简·奥斯汀"]) {
      expect(names).not.toContain(legacyName)
    }
  })
})
