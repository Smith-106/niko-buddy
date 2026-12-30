import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BookStructureProfile, BookStyleProfile, ExtractedCharacter } from "./types"
import { derivePipelineRecipeFromBookAnalysis } from "./recipe-deriver"
import {
  RECIPE_APPLY_SNAPSHOT_FILE,
  applyDerivedRecipe,
  diffWorkflowConfigRecipe,
  loadLatestRecipeSnapshot,
  rollbackDerivedRecipe,
} from "./recipe-applier-bridge"
import { createDefaultWorkflowConfig, loadWorkflowConfig } from "../control-plane/workflow-config-store"

const diskFiles = vi.hoisted(() => new Map<string, string>())
const readFileMock = vi.hoisted(() =>
  vi.fn(async (filePath: string) => {
    const val = diskFiles.get(filePath)
    if (val === undefined) throw new Error(`ENOENT: ${filePath}`)
    return val
  }),
)
const writeFileAtomicMock = vi.hoisted(() =>
  vi.fn(async (filePath: string, content: string) => {
    diskFiles.set(filePath, content)
  }),
)
const createDirectoryMock = vi.hoisted(() => vi.fn(async () => {}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: readFileMock,
    writeFileAtomic: writeFileAtomicMock,
    createDirectory: createDirectoryMock,
  }
})

function makeStyleProfile(overrides: Partial<BookStyleProfile> = {}): BookStyleProfile {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    sampledChapterIds: ["ch1", "ch2"],
    narrativeDensity: "",
    descriptionWeight: "",
    emotionRendering: "",
    sentenceStyle: "",
    rhetoricDensity: "",
    transitionStyle: "",
    narrativeVoice: "第三人称限知",
    dialogueStyle: "",
    thematicHabits: "",
    constitution: "",
    samples: [],
    ...overrides,
  }
}

function makeCharacter(category: ExtractedCharacter["category"], name: string): ExtractedCharacter {
  return {
    id: `c-${name}`,
    name,
    aliases: [],
    importance: 8,
    category,
    firstAppearance: 1,
    lastAppearance: 10,
    appearanceCount: 10,
    description: "",
    personality: "",
    speechStyle: "",
    relationships: [],
    keyEvents: [],
  }
}

beforeEach(() => {
  diskFiles.clear()
  readFileMock.mockClear()
  writeFileAtomicMock.mockClear()
  createDirectoryMock.mockClear()
})

describe("derivePipelineRecipeFromBookAnalysis (zero-LLM deterministic)", () => {
  it("derives commercial web-serial recipe deterministically from fast-paced thrill profile", () => {
    const input = {
      bookTitle: "极道升级路",
      styleProfile: makeStyleProfile({
        narrativeDensity: "快节奏、高密冲突、每章强钩子",
        sentenceStyle: "短句凌厉、推进极快",
        constitution: "以打脸反杀与境界升级为核心爽点循环，保持高张力。",
      }),
      structureProfile: {
        schemaVersion: 1,
        generatedAt: 1,
        analyzedChapterRange: { start: 1, end: 5 },
        goldenThree: {
          firstConflictCharOffset: 120,
          protagonistDilemmaChapter: 1,
          goldfingerOrHookChapter: 1,
          firstPayoffChapter: 2,
          openingRetentionSummary: "开篇退婚加系统觉醒，快节奏打脸升级",
          openingHooks: [],
        },
        chapterBeats: [
          { chapterNumber: 1, title: "一", charCount: 3000, dialogueRatio: 0.25, conflict: "退婚", infoGap: "系统", payoffType: "face_slap", tensionScore: 8.5, hookType: "crisis_imminent", hookExcerpt: "" },
          { chapterNumber: 2, title: "二", charCount: 3000, dialogueRatio: 0.28, conflict: "逼迫", infoGap: "境界", payoffType: "upgrade", tensionScore: 8.0, hookType: "profit_reversal", hookExcerpt: "" },
        ],
        hookCounts: { crisis_imminent: 2, info_gap_reveal: 0, faction_pressure: 0, emotional_break: 0, profit_reversal: 1, mystery_seed: 0, other: 0 },
        payoffCounts: { face_slap: 2, upgrade: 2, harvest: 1, reversal: 0, comedy: 0, angst: 0, mystery_reveal: 0, none: 0 },
        worldviewGoldfinger: { highConceptPitch: "玄幻修仙系统爽文", goldfingerCoreRule: "", costOrCooldown: "", upgradeLoop: "", volumeArcPattern: "" },
        desensitizedTemplate: { schemaVersion: 1, generatedAt: 1, openingBeatPattern: [], chapterMicroBeatCycle: [], volumeArcTemplate: "", hookDistributionGuide: "", antiPlagiarismNotice: "" },
        llmEnhanced: false,
      } satisfies BookStructureProfile,
      characters: [makeCharacter("protagonist", "林风"), makeCharacter("antagonist", "赵狂")],
    }

    const run1 = derivePipelineRecipeFromBookAnalysis(input)
    const run2 = derivePipelineRecipeFromBookAnalysis(input)
    expect(run1).toEqual(run2)
    expect(run1.baseBuiltinId).toBe("commercial-web-serial")
    expect(run1.recipe.review?.thrillPullPolicy).toBe("commercial")
    expect(run1.recipe.context?.previousChaptersLookback).toBe(3)
    expect(run1.recipe.stages?.outlineThrillSoftGateEnabled).toBe(true)
    expect(run1.recipe.stages?.requireAntagonistOnInit).toBe(true)
    expect(run1.recipe.consistencyHardGateLocked).toBe(true)
  })

  it("derives literary recipe with protected sidecar, discovery mode, and long lookback for slow-burn literary profile", () => {
    const input = {
      bookTitle: "长河旧事",
      styleProfile: makeStyleProfile({
        narrativeDensity: "慢热沉郁、克制留白、重心理描写与时代意象",
        descriptionWeight: "具象风物与克制抒情并重",
        emotionRendering: "内敛苍凉，通过细微动作折射情绪",
        sentenceStyle: "长句绵密、韵律缓慢、严肃文学语体",
        constitution: "坚持克制留白与长句节拍，禁止套路化打脸或生硬反转，保持人物内在弧线自然生长。",
      }),
      characters: [makeCharacter("protagonist", "沈舟"), makeCharacter("supporting", "阿秀")],
    }

    const run1 = derivePipelineRecipeFromBookAnalysis(input)
    const run2 = derivePipelineRecipeFromBookAnalysis(input)
    expect(run1).toEqual(run2)
    expect(run1.baseBuiltinId).toBe("literary-character-study")
    expect(run1.recipe.genreProfileId).toBe("literary")
    expect(run1.recipe.review?.thrillPullPolicy).toBe("literary")
    expect(run1.recipe.context?.previousChaptersLookback).toBe(6)
    expect(run1.recipe.context?.styleSidecarTier).toBe("protected")
    expect(run1.recipe.stages?.authorStyle).toBe("discovery")
    expect(run1.recipe.stages?.requireAntagonistOnInit).toBe(false)
    expect(run1.recipe.stages?.requireVolumesOnInit).toBe(false)
    expect(run1.recipe.stages?.literaryPolishAfterGate).toBe(true)
    expect(run1.recipe.stages?.outlineThrillSoftGateEnabled).toBe(false)
  })

  it("derives light-novel recipe with light_novel genre, protected sidecar, and elevated dialogue/recent weights", () => {
    const input = {
      bookTitle: "异世界咖啡馆的吐槽日常",
      styleProfile: makeStyleProfile({
        narrativeDensity: "轻小说节奏轻快、欢脱日常",
        dialogueStyle: "高对白、二次元吐槽密集、口语化强",
        thematicHabits: "轻喜治愈、群像互动",
      }),
      structureProfile: {
        schemaVersion: 1,
        generatedAt: 1,
        analyzedChapterRange: { start: 1, end: 4 },
        goldenThree: {
          firstConflictCharOffset: 400,
          protagonistDilemmaChapter: 1,
          goldfingerOrHookChapter: 1,
          firstPayoffChapter: 1,
          openingRetentionSummary: "异世界轻喜剧吐槽开篇",
          openingHooks: [],
        },
        chapterBeats: [
          { chapterNumber: 1, title: "一", charCount: 2500, dialogueRatio: 0.54, conflict: "误会", infoGap: "", payoffType: "comedy", tensionScore: 5.5, hookType: "other", hookExcerpt: "" },
          { chapterNumber: 2, title: "二", charCount: 2500, dialogueRatio: 0.58, conflict: "乌龙", infoGap: "", payoffType: "comedy", tensionScore: 5.8, hookType: "other", hookExcerpt: "" },
        ],
        hookCounts: { crisis_imminent: 0, info_gap_reveal: 0, faction_pressure: 0, emotional_break: 0, profit_reversal: 0, mystery_seed: 0, other: 2 },
        payoffCounts: { face_slap: 0, upgrade: 0, harvest: 0, reversal: 0, comedy: 4, angst: 0, mystery_reveal: 0, none: 0 },
        worldviewGoldfinger: { highConceptPitch: "二次元轻小说校园异世界", goldfingerCoreRule: "", costOrCooldown: "", upgradeLoop: "", volumeArcPattern: "" },
        desensitizedTemplate: { schemaVersion: 1, generatedAt: 1, openingBeatPattern: [], chapterMicroBeatCycle: [], volumeArcTemplate: "", hookDistributionGuide: "", antiPlagiarismNotice: "" },
        llmEnhanced: false,
      } satisfies BookStructureProfile,
      characters: [makeCharacter("protagonist", "林夏"), makeCharacter("supporting", "白露")],
    }

    const run1 = derivePipelineRecipeFromBookAnalysis(input)
    const run2 = derivePipelineRecipeFromBookAnalysis(input)
    expect(run1).toEqual(run2)
    expect(run1.recipe.genreProfileId).toBe("light_novel")
    expect(run1.recipe.context?.styleSidecarTier).toBe("protected")
    expect(run1.recipe.context?.sourceWeights?.recent_chapter).toBe(1.2)
    expect(run1.recipe.stages?.requireAntagonistOnInit).toBe(false)
    expect(run1.recipe.consistencyHardGateLocked).toBe(true)
  })
})

describe("recipe-applier-bridge atomic apply & lossless rollback", () => {
  it("applies derived recipe via workflow-config single writer and rolls back losslessly", async () => {
    const projectPath = "E:/Novel"
    const initial = await loadWorkflowConfig(projectPath)
    expect(initial).toEqual(createDefaultWorkflowConfig())

    const draft = derivePipelineRecipeFromBookAnalysis({
      bookTitle: "长河旧事",
      styleProfile: makeStyleProfile({
        narrativeDensity: "慢热克制、严肃文学长句",
      }),
    })

    const diffBefore = diffWorkflowConfigRecipe(initial, draft.recipe)
    expect(diffBefore.length).toBeGreaterThanOrEqual(3)

    const applied = await applyDerivedRecipe(projectPath, draft.recipe, {
      now: () => "2026-12-30T08:00:00.000Z",
      sourceBookTitle: "长河旧事",
    })
    expect(applied.appliedConfig.recipe?.id).toBe(draft.recipe.id)
    expect(applied.appliedConfig.consistencyHardGateLocked).toBe(true)
    expect(diskFiles.has(`${projectPath}/${RECIPE_APPLY_SNAPSHOT_FILE}`)).toBe(true)
    expect(diskFiles.has(`${projectPath}/.novel/workflow-config.json`)).toBe(true)

    const loadedAfterApply = await loadWorkflowConfig(projectPath)
    expect(loadedAfterApply.recipe?.id).toBe(draft.recipe.id)
    expect(await loadLatestRecipeSnapshot(projectPath)).not.toBeNull()

    const rolledBack = await rollbackDerivedRecipe(projectPath, {
      now: () => "2026-12-30T08:05:00.000Z",
    })
    expect(rolledBack.rolledBackRecipeId).toBe(draft.recipe.id)
    expect(rolledBack.restoredConfig.recipe).toBeUndefined()
    expect(rolledBack.restoredConfig.consistencyHardGateLocked).toBe(true)

    const loadedAfterRollback = await loadWorkflowConfig(projectPath)
    expect(loadedAfterRollback.recipe).toBeUndefined()
    expect(await loadLatestRecipeSnapshot(projectPath)).toBeNull()
  })
})
