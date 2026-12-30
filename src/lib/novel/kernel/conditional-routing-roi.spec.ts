import { beforeEach, describe, expect, it, vi } from "vitest"

// fs mocks — appendRoutingROISample 用 loadCognitionState/saveCognitionState
// （经 fileExists + readFile + createDirectory + writeFileAtomic）写 cognition-state.json。
const fsMocks = vi.hoisted(() => ({
  fileExists: vi.fn(async (_path: string): Promise<boolean> => false),
  readFile: vi.fn(async (_path: string): Promise<string> => ""),
  writeFileAtomic: vi.fn(async (_path: string, _contents: string): Promise<void> => {}),
  createDirectory: vi.fn(async (_path: string): Promise<void> => {}),
  listDirectory: vi.fn(async (_path: string): Promise<any[]> => []),
  getFileModifiedTime: vi.fn(async (_path: string): Promise<number> => 0),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: fsMocks.readFile,
      fileExists: fsMocks.fileExists,
      writeFileAtomic: fsMocks.writeFileAtomic,
      createDirectory: fsMocks.createDirectory,
      listDirectory: fsMocks.listDirectory,
      getFileModifiedTime: fsMocks.getFileModifiedTime,
    
  }
})

import {
  computeIrrelevantRatio,
  type ContextPack,
  type ContextEntity,
} from "../context/context-engine"
import {
  loadCognitionState,
} from "../character/character-cognition"

/** 构造最小 ContextPack（仅 ROI 关心的 3 字段：characterStates/relatedSettings/cognitionStates）。 */
function packWith(fields: Partial<Pick<ContextPack, "characterStates" | "relatedSettings" | "cognitionStates">>): ContextPack {
  return {
    task: "",
    chapterGoal: "",
    outline: "",
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: fields.characterStates ?? "",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: fields.cognitionStates ?? "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: fields.relatedSettings ?? "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
    gaps: [],
    styleExemplars: [],
    activeEntities: [],
  }
}

function entity(name: string): ContextEntity {
  return { entityId: `/P/wiki/entities/${name}.md`, name, type: "character", tags: [] }
}

describe("EPIC-003 / ADR-32 / TASK-008: 条件路由 ROI 验证", () => {
  beforeEach(() => {
    fsMocks.fileExists.mockReset()
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset()
    fsMocks.createDirectory.mockReset()
  })

  describe("computeIrrelevantRatio — enabled variant < disabled variant", () => {
    it("enabled（activeEntities 覆盖候选）irrelevantRatio < disabled（零 activeEntities）", () => {
      // contextPack 含 3 个候选 entity name（cognitionStates + characterStates）。
      const pack = packWith({
        cognitionStates: "Alice知道：线索\nBob不知道：真相\nCarol知道：秘密",
        characterStates: "- Alice：在场\n- Bob：缺席\n- Carol：在场",
      })

      // enabled variant：activeEntities 覆盖 Alice + Bob（2/3）→ Carol 无关 → 1/3。
      const enabledRatio = computeIrrelevantRatio(pack, [entity("Alice"), entity("Bob")])
      // disabled variant：零 activeEntities → 全候选无关 → 1.0。
      const disabledRatio = computeIrrelevantRatio(pack, [])

      // 核心断言：条件路由 enabled 降低无关占比。
      expect(enabledRatio).toBeLessThan(disabledRatio)
      expect(enabledRatio).toBeCloseTo(1 / 3, 5)
      expect(disabledRatio).toBe(1)
    })

    it("enabled 全覆盖时 irrelevantRatio = 0（条件路由完全消除无关内容）", () => {
      const pack = packWith({
        cognitionStates: "Alice知道：线索\nBob不知道：真相",
      })
      // activeEntities 覆盖全部候选 → 0 无关。
      const ratio = computeIrrelevantRatio(pack, [entity("Alice"), entity("Bob")])
      expect(ratio).toBe(0)
    })

    it("disabled（零 activeEntities）irrelevantRatio = 1（全候选视为无关）", () => {
      const pack = packWith({
        cognitionStates: "Alice知道：线索\nBob不知道：真相",
      })
      // 零 activeEntities → 全候选无关（disabled variant 典型）。
      const ratio = computeIrrelevantRatio(pack, [])
      expect(ratio).toBe(1)
    })

    it("零候选时 irrelevantRatio = 0（无法判定，保守返回 0）", () => {
      const pack = packWith({ cognitionStates: "", characterStates: "", relatedSettings: "" })
      const ratio = computeIrrelevantRatio(pack, [entity("Alice")])
      expect(ratio).toBe(0)
    })

    it("relatedSettings 候选也参与占比统计", () => {
      const pack = packWith({
        relatedSettings: "- 森林：地点\n- 城堡：地点\n- 河流：地点",
      })
      // activeEntities 覆盖 1/3 → 2/3 无关。
      const ratio = computeIrrelevantRatio(pack, [entity("森林")])
      expect(ratio).toBeCloseTo(2 / 3, 5)
    })
  })

  describe("loadCognitionState — 历史 cognition-state.json 读兼容", () => {
    it("legacy cognition-state.json 正常读取 characters", async () => {
      const legacy = {
        characters: [{ character: "Alice", knows: ["x"], doesNotKnow: [] }],
        readerKnows: [],
        lastUpdatedChapter: 3,
      }
      fsMocks.fileExists.mockResolvedValue(true)
      fsMocks.readFile.mockResolvedValue(JSON.stringify(legacy))

      const state = await loadCognitionState("/P")
      expect(state).not.toBeNull()
      expect(state!.characters).toEqual(legacy.characters)
    })
  })
})
