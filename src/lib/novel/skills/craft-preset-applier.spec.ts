// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { BOOK_RULES_FILE } from "../planning/book-rules"
import {
  BUILT_IN_CRAFT_PRESETS,
  CUSTOM_CRAFT_PRESETS_FILE,
  NOVEL_CONFIG_RELATIVE_FILE,
  PRESET_JOURNAL_FILE,
  applyCraftPresetToProject,
  computeMissingPresetSkills,
  findCraftPresetById,
  loadCraftPresetJournal,
  loadCustomCraftPresets,
  mergeFencedPresetHint,
  parseCustomCraftPresetsJson,
  rollbackLastCraftPreset,
  saveCustomCraftPresets,
  stripFencedPresetHint,
  type CraftPresetDefinition,
} from "./craft-preset-applier"
import { USER_SKILL_CONFIG_FILE } from "./user-skill-store"
import { resolveRuntimeSkillsForStage } from "./runtime-skill-resolver"
import type { UserSkill } from "./skill-library"

function makeSkill(overrides: Partial<UserSkill> & { id: string; name: string }): UserSkill {
  return {
    description: "skill description",
    kind: ["style"],
    stages: ["drafting"],
    modes: ["standard"],
    content: "body",
    source: "linked",
    priority: 50,
    tags: [],
    categoryId: "default",
    ...overrides,
  }
}

const memFs = vi.hoisted(() => ({
  files: new Map<string, string>(),
  failFileExists: false,
  failCreateDir: false,
  failWritePaths: new Set<string>(),
  failOnWriteAttempt: new Map<string, number>(),
  writeCounts: new Map<string, number>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: vi.fn(async () => {
      if (memFs.failCreateDir) throw new Error("mkdir eexist")
    }),
    fileExists: vi.fn(async (path: string) => {
      if (memFs.failFileExists) throw new Error("exists unsupported")
      return memFs.files.has(path.replace(/\\/g, "/"))
    }),
    readFile: vi.fn(async (path: string) => {
      const val = memFs.files.get(path.replace(/\\/g, "/"))
      if (val === undefined) throw new Error(`ENOENT: ${path}`)
      return val
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      const norm = path.replace(/\\/g, "/")
      const nextCount = (memFs.writeCounts.get(norm) ?? 0) + 1
      memFs.writeCounts.set(norm, nextCount)
      const failAttempt = memFs.failOnWriteAttempt.get(norm)
      if (memFs.failWritePaths.has(norm) || (failAttempt !== undefined && nextCount >= failAttempt)) {
        throw new Error(`disk fail on ${norm}`)
      }
      memFs.files.set(norm, content)
    }),
  }
})

beforeEach(() => {
  memFs.files.clear()
  memFs.failFileExists = false
  memFs.failCreateDir = false
  memFs.failWritePaths.clear()
  memFs.failOnWriteAttempt.clear()
  memFs.writeCounts.clear()
})

describe("craft-preset-applier — fenced hints, preset lookup & custom JSON parsing", () => {
  it("stripFencedPresetHint and mergeFencedPresetHint preserve user text and handle empty hints", () => {
    expect(stripFencedPresetHint(undefined)).toBe("")
    expect(mergeFencedPresetHint(undefined, "p1", "   ")).toBe("")
    expect(mergeFencedPresetHint("手写约束。", "p1", "  ")).toBe("手写约束。")

    const first = mergeFencedPresetHint("手写约束。", "p1", "流派规则A")
    expect(first).toContain("手写约束。")
    expect(first).toContain("<!-- preset-hint:start:p1 -->")

    const replaced = mergeFencedPresetHint(first, "p2", "流派规则B")
    expect(replaced).toContain("手写约束。")
    expect(replaced).not.toContain("流派规则A")
    expect(replaced).toContain("<!-- preset-hint:start:p2 -->")
  })

  it("parseCustomCraftPresetsJson validates JSON, array shape, item filtering, and optional fields", () => {
    expect(() => parseCustomCraftPresetsJson("{bad")).toThrow("解析失败")
    expect(() => parseCustomCraftPresetsJson("{}")).toThrow("非空的 presets 数组")
    expect(() => parseCustomCraftPresetsJson("[]")).toThrow("非空的 presets 数组")
    expect(() => parseCustomCraftPresetsJson(JSON.stringify([null, { id: " ", name: "x" }, { id: "a", name: "" }]))).toThrow(
      "未找到包含有效 id 与 name",
    )

    const parsed = parseCustomCraftPresetsJson(
      JSON.stringify({
        presets: [
          {
            id: " custom-1 ",
            name: " 自定义预设 ",
            genres: ["悬疑", 123],
            tone: "冷静",
            primaryExpert: "expert-a",
            secondaryExpert: "expert-b",
            craftSkills: ["skill-1"],
            characterSkills: ["char-1"],
            suggestedSoulSkills: ["soul-1"],
            coreRules: ["rule-1"],
            avoidExperts: ["expert-avoid"],
            taskSkillNames: { outline: ["o1"], writing: ["w1"], review: ["r1"] },
            extraPromptHint: "提示词",
            defaultProhibitions: ["禁剧透"],
          },
          { id: "custom-1", name: "重复跳过" },
          { id: "custom-2", name: "最小条目", secondaryExpert: "   ", taskSkillNames: "bad" },
        ],
      }),
    )
    expect(parsed).toHaveLength(2)
    expect(parsed[0]?.defaultProhibitions).toEqual(["禁剧透"])
    expect(parsed[1]?.secondaryExpert).toBeNull()
  })

  it("loadCustomCraftPresets & saveCustomCraftPresets handle missing, blank, corrupt, and mkdir errors", async () => {
    expect(await loadCustomCraftPresets("/proj")).toEqual([])

    memFs.files.set(`/proj/${CUSTOM_CRAFT_PRESETS_FILE}`, "   ")
    expect(await loadCustomCraftPresets("/proj")).toEqual([])

    memFs.files.set(`/proj/${CUSTOM_CRAFT_PRESETS_FILE}`, "{corrupt")
    expect(await loadCustomCraftPresets("/proj")).toEqual([])

    memFs.failCreateDir = true
    const sample = findCraftPresetById("satirical-xiuxian")
    if (!sample) throw new Error("missing built-in sample")
    await saveCustomCraftPresets("/proj", [sample])
    const loaded = await loadCustomCraftPresets("/proj")
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.id).toBe("satirical-xiuxian")
  })
})

describe("craft-preset-applier — two-phase apply, auto-rollback & one-click rollbackLastCraftPreset", () => {
  it("rejects unknown preset or blank projectPath and tolerates fileExists throw", async () => {
    await expect(applyCraftPresetToProject("/proj", "missing-id")).rejects.toThrow("未找到")
    await expect(applyCraftPresetToProject("  ", "satirical-xiuxian")).rejects.toThrow("缺少有效的项目路径")

    memFs.failFileExists = true
    memFs.files.set(
      `/proj/${USER_SKILL_CONFIG_FILE}`,
      JSON.stringify({
        selectedSkillId: "old",
        disabledSkillIds: [],
        skills: [
          {
            id: "exp-avoid",
            name: "expert-fox-unreliable-sensory-horror",
            description: "avoid me",
            content: "body",
            scope: "novel",
          },
        ],
      }),
    )

    const result = await applyCraftPresetToProject("/proj", "satirical-xiuxian", {
      now: new Date("2026-12-01T12:00:00Z"),
      extraSkills: [
        makeSkill({
          id: "ext-primary",
          name: "expert-satirical-capitalist-cultivation",
          description: "primary",
        }),
        makeSkill({
          id: "dup-name",
          name: "expert-fox-unreliable-sensory-horror",
          description: "dup",
        }),
      ],
    })
    expect(result.addedSkills).toEqual(["expert-satirical-capitalist-cultivation"])
    expect(result.disabledExperts).toContain("expert-fox-unreliable-sensory-horror")
    expect(result.updatedNovelConfig.activeCraftPresetId).toBe("satirical-xiuxian")

    const journal = await loadCraftPresetJournal("/proj")
    expect(journal.entries).toHaveLength(1)
  })

  it("auto-rolls back both pre-existing and newly-created files when Phase 2 fails mid-transaction", async () => {
    const preRules = JSON.stringify({ version: "1.0", prohibitions: ["旧禁令"] })
    memFs.files.set(`/proj-rb/${BOOK_RULES_FILE}`, preRules)
    // Fail when writing the 4th file (preset-journal.json) after skills, rules, novel-config succeeded
    memFs.failWritePaths.add(`/proj-rb/${PRESET_JOURNAL_FILE}`)

    const basePreset = BUILT_IN_CRAFT_PRESETS[0]
    if (!basePreset) throw new Error("missing BUILT_IN_CRAFT_PRESETS[0]")
    const customPreset: CraftPresetDefinition = {
      ...basePreset,
      id: "custom-rb",
      secondaryExpert: null,
      genres: [],
      defaultProhibitions: ["新禁令"],
    }

    await expect(
      applyCraftPresetToProject("/proj-rb", customPreset, {
        now: new Date("2026-12-01T12:05:00Z"),
        baseNovelConfig: { genre: "悬疑" },
      }),
    ).rejects.toThrow("已自动回滚 3 个文件")

    // BOOK_RULES existed before -> restored to exact preRules
    expect(memFs.files.get(`/proj-rb/${BOOK_RULES_FILE}`)).toBe(preRules)
    // USER_SKILL_CONFIG and NOVEL_CONFIG did not exist -> reset cleanly
    expect(memFs.files.has(`/proj-rb/${USER_SKILL_CONFIG_FILE}`)).toBe(true)
    expect(memFs.files.has(`/proj-rb/${NOVEL_CONFIG_RELATIVE_FILE}`)).toBe(true)

    // Rollback !existedBefore BOOK_RULES_FILE & swallows write error on USER_SKILL_CONFIG rollback
    memFs.files.clear()
    memFs.writeCounts.clear()
    memFs.failWritePaths.clear()
    // Fail 1st novel-config write (after skills & book-rules were created fresh), and fail 2nd skills write (during rollback)
    memFs.failWritePaths.add(`/proj-rb2/${NOVEL_CONFIG_RELATIVE_FILE}`)
    memFs.failOnWriteAttempt.set(`/proj-rb2/${USER_SKILL_CONFIG_FILE}`, 2)
    await expect(applyCraftPresetToProject("/proj-rb2", customPreset)).rejects.toThrow("已自动回滚 2 个文件")
    expect(memFs.files.has(`/proj-rb2/${BOOK_RULES_FILE}`)).toBe(true)
  })

  it("rollbackLastCraftPreset restores mixed existedBefore/non-existent files and rejects when empty or all rolled_back", async () => {
    await expect(rollbackLastCraftPreset("/empty-proj")).rejects.toThrow("没有可回滚")

    memFs.files.set(
      `/proj-mix/${PRESET_JOURNAL_FILE}`,
      JSON.stringify({ version: 1, entries: "invalid" }),
    )
    expect((await loadCraftPresetJournal("/proj-mix")).entries).toEqual([])

    memFs.files.set(`/proj-mix/${BOOK_RULES_FILE}`, JSON.stringify({ prohibitions: ["已有"] }))
    await applyCraftPresetToProject("/proj-mix", "satirical-xiuxian", {
      now: new Date("2026-12-02T00:00:00Z"),
    })

    const rb = await rollbackLastCraftPreset("/proj-mix")
    expect(rb.restoredFiles).toEqual([
      USER_SKILL_CONFIG_FILE,
      BOOK_RULES_FILE,
      NOVEL_CONFIG_RELATIVE_FILE,
    ])
    expect(memFs.files.get(`/proj-mix/${BOOK_RULES_FILE}`)).toContain("已有")

    await expect(rollbackLastCraftPreset("/proj-mix")).rejects.toThrow("没有可回滚")
  })

  it("computeMissingPresetSkills handles name vs id matches and optional secondaryExpert", () => {
    const basePreset = BUILT_IN_CRAFT_PRESETS[0]
    if (!basePreset) throw new Error("missing BUILT_IN_CRAFT_PRESETS[0]")
    const preset: CraftPresetDefinition = {
      ...basePreset,
      primaryExpert: "p-exp",
      secondaryExpert: null,
      taskSkillNames: { outline: ["sk-a"], writing: ["sk-b"], review: ["sk-c"] },
    }
    const missing = computeMissingPresetSkills(preset, [
      makeSkill({ id: "id-a", name: " sk-a " }),
      makeSkill({ id: "sk-b", name: "" }),
    ])
    expect(missing).toEqual(["sk-c", "p-exp"])

    const withSecondary = computeMissingPresetSkills(
      {
        ...basePreset,
        primaryExpert: "p-exp",
        secondaryExpert: "s-exp",
        taskSkillNames: {
          outline: undefined as unknown as string[],
          writing: undefined as unknown as string[],
          review: ["  "],
        },
      },
      [],
    )
    expect(withSecondary).toEqual(["p-exp", "s-exp"])
  })

  it("covers rollback of non-existent BOOK_RULES, empty version fallback, and parseCustomCraftPresetsJson invalid entries", async () => {
    memFs.files.clear()
    memFs.writeCounts.clear()
    memFs.failWritePaths.clear()
    memFs.failOnWriteAttempt.clear()
    memFs.files.set(`/proj-ver/${BOOK_RULES_FILE}`, JSON.stringify({ version: "", prohibitions: [] }))
    await applyCraftPresetToProject("/proj-ver", "satirical-xiuxian")
    expect(JSON.parse(memFs.files.get(`/proj-ver/${BOOK_RULES_FILE}`) ?? "{}").version).toBeTruthy()

    memFs.files.clear()
    await applyCraftPresetToProject("/proj-fresh", "satirical-xiuxian")
    const rbFresh = await rollbackLastCraftPreset("/proj-fresh")
    expect(rbFresh.restoredFiles).toEqual([USER_SKILL_CONFIG_FILE, BOOK_RULES_FILE, NOVEL_CONFIG_RELATIVE_FILE])

    const parsed = parseCustomCraftPresetsJson(
      JSON.stringify([
        { id: 123, name: "bad-id" },
        { id: "bad-name", name: 456 },
        { id: "ok-1", name: "Valid Preset", genres: ["都市"] },
      ]),
    )
    expect(parsed.map((p) => p.id)).toEqual(["ok-1"])
  })

  it("#194.1b: 应用开箱预设自动安装可选扩展包，运行时解析 taskSkillNames 零 unavailable 缺口", async () => {
    for (const presetId of ["commercial-thrill", "deathgame-puzzle", "literary-wuxia-history"]) {
      memFs.files.clear()
      const applied = await applyCraftPresetToProject(`/proj-${presetId}`, presetId, {
        now: new Date("2026-12-29T00:00:00Z"),
      })

      // 自动装载了 SkillHub / web-novel-craft 可选包中的技能
      expect(
        applied.updatedUserSkillConfig.skills.some(
          (skill) => skill.id.startsWith("skillhub:") || skill.id.startsWith("web-novel-craft:"),
        ),
      ).toBe(true)

      for (const stage of ["outline", "writing", "review"] as const) {
        const resolved = await resolveRuntimeSkillsForStage({
          projectPath: `/proj-${presetId}`,
          stage,
          novelConfig: applied.updatedNovelConfig,
          skillConfigOverride: applied.updatedUserSkillConfig,
        })
        expect(resolved.missingNames).toEqual([])
        expect(resolved.gaps.filter((gap) => gap.type === "unavailable")).toEqual([])
        expect(resolved.skills.length).toBeGreaterThan(0)
      }
    }
  })
})
