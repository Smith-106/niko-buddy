// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type {
  CharacterAura,
  CharacterAuraBinding,
  CharacterState,
  CharacterStateStore,
} from "@/lib/novel/character"
import { runCharacterRead, type CharacterReadDeps } from "./atomic-read-tools-character"

function makeDeps(overrides: Partial<CharacterReadDeps> = {}): CharacterReadDeps {
  return {
    loadCharacterStates: async () => ({ characters: [], lastUpdated: "2026-12-08T00:00:00Z" }),
    listBindableNovelCharacters: async () => [],
    getCharacterAuraBindings: async () => [],
    listCharacterAuras: async () => [],
    listEntityFiles: async () => [],
    readFileText: async () => "",
    ...overrides,
  }
}

describe("atomic-read-tools-character branch coverage", () => {
  it("handles undefined stateStore fields, blank entries, unrelated entity files, and includeState=false", async () => {
    let readCount = 0
    const emptyStore = {
      get characters() {
        readCount += 1
        return readCount === 1 ? undefined : []
      },
      lastUpdated: undefined,
    } as unknown as CharacterStateStore

    const resEmpty = await runCharacterRead(
      "/proj",
      { includeState: false },
      makeDeps({
        loadCharacterStates: async () => emptyStore,
        listBindableNovelCharacters: async () => ["", "   ", "白露"],
        getCharacterAuraBindings: async () => [
          { characterName: "   ", auraId: "a0" } as CharacterAuraBinding,
        ],
        listEntityFiles: async () => [
          { name: "   ", path: "/proj/wiki/entities/characters/blank.md" },
          { name: "黑风谷", path: "/proj/wiki/entities/locations/valley.md" },
        ],
      }),
    )
    expect(resEmpty.lastUpdated).toBe("")
    expect(resEmpty.characters).toHaveLength(1)
    expect(resEmpty.characters[0]?.name).toBe("白露")
    expect(resEmpty.characters[0]?.state).toBeUndefined()
  })

  it("projects optional state fields (lastSeenChapter, emotion) and falls back for missing arrays/relationships", async () => {
    const sparseState = {
      characterName: "缺省角色",
      currentLocation: undefined,
      status: undefined,
      equipment: undefined,
      abilities: undefined,
      relationships: undefined,
      lastUpdatedChapter: 1,
      lastUpdatedAt: "2026-12-08T00:00:00Z",
    } as unknown as CharacterState

    const richState: CharacterState = {
      characterName: "林默",
      currentLocation: "青石镇",
      status: "轻伤潜伏",
      equipment: ["玄铁剑"],
      abilities: ["踏雪步"],
      relationships: { 苏青: "同门" },
      lastUpdatedChapter: 5,
      lastUpdatedAt: "2026-12-08T01:00:00Z",
      lastSeenChapter: 5,
      emotion: { valence: -0.2, arousal: 0.6, dominance: 0.4 },
    }

    const blankNameState = { characterName: "   " } as unknown as CharacterState
    const deps = makeDeps({
      loadCharacterStates: async () => ({
        characters: [blankNameState, sparseState, richState],
        lastUpdated: "2026-12-08T01:00:00Z",
      }),
      listBindableNovelCharacters: async () => ["无状态路人"],
      getCharacterAuraBindings: async () => [
        {
          characterName: "林默",
          auraId: "aura-1",
          aliases: ["小默"],
        } as CharacterAuraBinding,
      ],
      listCharacterAuras: async () => [
        {
          id: "aura-1",
          name: "孤狼剑客",
          builtIn: false,
          sourceNote: "",
          styleDescription: "",
          behaviorRules: "",
          boundaries: "",
        } as CharacterAura,
      ],
    })

    const all = await runCharacterRead("/proj", { includeState: true, includeRelationships: true }, deps)
    const sparse = all.characters.find((c) => c.name === "缺省角色")
    expect(sparse?.state?.equipment).toEqual([])
    expect(sparse?.state?.abilities).toEqual([])
    expect(sparse?.state?.relationships).toEqual({})

    const rich = all.characters.find((c) => c.name === "林默")
    expect(rich?.state?.lastSeenChapter).toBe(5)
    expect(rich?.state?.emotion).toEqual({ valence: -0.2, arousal: 0.6, dominance: 0.4 })

    // query 命中 name / alias / currentLocation / status 以及无匹配时遍历 sparse/no-state 角色
    expect((await runCharacterRead("/proj", { query: "林默" }, deps)).characters.map((c) => c.name)).toEqual(["林默"])
    expect((await runCharacterRead("/proj", { query: "小默" }, deps)).characters.map((c) => c.name)).toEqual(["林默"])
    expect((await runCharacterRead("/proj", { query: "青石镇" }, deps)).characters.map((c) => c.name)).toEqual(["林默"])
    expect((await runCharacterRead("/proj", { query: "轻伤潜伏" }, deps)).characters.map((c) => c.name)).toEqual(["林默"])
    expect((await runCharacterRead("/proj", { query: "完全不存在关键词" }, deps)).characters).toEqual([])

    // 单角色精确查询且 entityPath 为 null -> entityMarkdown = null
    const single = await runCharacterRead("/proj", { name: "无状态路人" }, deps)
    expect(single.characters).toHaveLength(1)
    expect(single.characters[0]?.entityMarkdown).toBeNull()
  })
})
