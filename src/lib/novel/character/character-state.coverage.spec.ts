import { describe, expect, it } from "vitest"
import {
  characterStatesToContextText,
  isCultivationGenre,
  recordCultivationBreakthrough,
  retainCharacterStates,
  type CharacterState,
} from "./character-state"

function makeChar(name: string, overrides: Partial<CharacterState> = {}): CharacterState {
  return {
    characterName: name,
    currentLocation: "",
    status: "",
    equipment: [],
    abilities: [],
    relationships: {},
    lastUpdatedChapter: 1,
    lastUpdatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

describe("character-state extra branch coverage", () => {
  it("covers retainCharacterStates non-finite recency, richness fields, and tie-break by index", () => {
    const hero = makeChar("主角", { lastUpdatedChapter: 1 })
    const a = makeChar("甲", {
      lastSeenChapter: Number.NaN,
      lastUpdatedChapter: Number.NaN,
      equipment: undefined as unknown as string[],
      abilities: undefined as unknown as string[],
      relationships: undefined as unknown as Record<string, string>,
    })
    const b = makeChar("乙", {
      lastSeenChapter: Number.NaN,
      lastUpdatedChapter: Number.NaN,
      equipment: undefined as unknown as string[],
      abilities: undefined as unknown as string[],
      relationships: undefined as unknown as Record<string, string>,
    })
    const rich = makeChar("丙", {
      lastUpdatedChapter: 1,
      emotion: { valence: 0.2, arousal: 0.3, dominance: 0.4 },
      cultivation: { realm: "筑基" },
    })

    const kept = retainCharacterStates([hero, a, b, rich], 3)
    expect(kept.map((c) => c.characterName)).toEqual(["主角", "乙", "丙"])
  })

  it("covers characterStatesToContextText fallback realm label, isCultivationGenre, and recordCultivationBreakthrough", () => {
    const text = characterStatesToContextText({
      characters: [
        makeChar("林凡", {
          currentLocation: "青云山",
          status: "正常",
          cultivation: { realm: "", bottleneck: "灵力不足" },
        }),
      ],
      lastUpdated: "",
    })
    expect(text).toContain("境界：未定［瓶颈：灵力不足］")

    expect(isCultivationGenre(undefined, undefined, undefined)).toBe(false)
    expect(isCultivationGenre("都市", [makeChar("林凡", { cultivation: { realm: "", milestones: [{ chapter: 1, realm: "练气" }] } })])).toBe(true)
    expect(isCultivationGenre("", [], "仙侠")).toBe(true)

    const base = makeChar("林凡", {
      lastUpdatedChapter: 5,
      cultivation: {
        realm: "筑基",
        stage: "中期",
        milestones: [{ chapter: 5, realm: "筑基" }],
      },
    })
    // Insert earlier chapter milestone so latest remains previous latest (preserving prevStage)
    const updated = recordCultivationBreakthrough(base, { chapter: 2, realm: "练气" }, "2026-01-02T00:00:00Z")
    expect(updated.cultivation?.realm).toBe("筑基")
    expect(updated.cultivation?.stage).toBe("中期")

    const fresh = recordCultivationBreakthrough(
      makeChar("苏婉"),
      { chapter: 3, realm: "金丹", stage: "初期", note: "渡劫" },
      "2026-01-03T00:00:00Z",
    )
    expect(fresh.cultivation?.realm).toBe("金丹")
    expect(fresh.cultivation?.stage).toBe("初期")
    expect(fresh.cultivation?.milestones?.[0]?.note).toBe("渡劫")
  })
})
