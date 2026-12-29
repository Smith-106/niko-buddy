import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BookStyleProfile } from "../book-analysis/types"

const mem = new Map<string, string>()

const fsHooks = vi.hoisted(() => ({
  readDelayMs: 0,
  readError: null as Error | null,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: vi.fn(async (path: string) => {
        if (fsHooks.readDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, fsHooks.readDelayMs))
        }
        if (fsHooks.readError) throw fsHooks.readError
        if (!mem.has(path)) throw new Error("ENOENT")
        return mem.get(path)!
      }),
      writeFileAtomic: vi.fn(async (path: string, content: string) => {
        mem.set(path, content)
      }),
      createDirectory: vi.fn(async () => {}),
    
  }
})

import {
  loadWritingStyleStore,
  saveWritingStyleStore,
  inspectWritingStyleCorruption,
  upsertWritingStylePreset,
  createWritingStylePreset,
  updateWritingStylePreset,
  duplicateWritingStylePreset,
  deleteWritingStylePreset,
  setEnabledWritingStyle,
  getEnabledWritingStyle,
  buildWritingStyleContext,
  buildWritingStyleVoiceGuide,
  resolveEnabledStyleDualModeExemplars,
} from "./writing-style-store"
import { evaluateStyleDimensions24, extractDualModeSamples } from "../de-ai/style-dual-mode"
import { __resetLocksForTest } from "../novel-locks"

const PROJECT = "E:/Novel"

function makeProfile(overrides: Partial<BookStyleProfile> = {}): BookStyleProfile {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    sampledChapterIds: ["ch-0001"],
    narrativeDensity: "密度高、推进快",
    descriptionWeight: "",
    emotionRendering: "",
    sentenceStyle: "",
    rhetoricDensity: "",
    transitionStyle: "",
    narrativeVoice: "",
    dialogueStyle: "",
    thematicHabits: "",
    constitution: "1. 朴素\n2. 克制",
    samples: ["原文片段一", "原文片段二"],
    ...overrides,
  }
}

beforeEach(() => {
  __resetLocksForTest()
  mem.clear()
  fsHooks.readDelayMs = 0
})

describe("writing-style-store", () => {
  it("dedupes presets by sourceBook and overwrites the profile", async () => {
    const a = await upsertWritingStylePreset(PROJECT, { name: "凡人·文风", sourceBook: "凡人", profile: makeProfile() })
    const b = await upsertWritingStylePreset(PROJECT, {
      name: "凡人·文风",
      sourceBook: "凡人",
      profile: makeProfile({ narrativeDensity: "更新后的密度" }),
    })

    expect(a.id).toBe(b.id)
    const store = await loadWritingStyleStore(PROJECT)
    expect(store.styles).toHaveLength(1)
    expect(store.styles[0].profile.narrativeDensity).toBe("更新后的密度")
  })

  it("enables and clears the active style", async () => {
    const preset = await upsertWritingStylePreset(PROJECT, { name: "x", sourceBook: "凡人", profile: makeProfile() })
    await setEnabledWritingStyle(PROJECT, preset.id)
    expect((await getEnabledWritingStyle(PROJECT))?.id).toBe(preset.id)

    await setEnabledWritingStyle(PROJECT, null)
    expect(await getEnabledWritingStyle(PROJECT)).toBeNull()
  })

  it("ignores an unknown style id when enabling", async () => {
    await upsertWritingStylePreset(PROJECT, { name: "x", sourceBook: "凡人", profile: makeProfile() })
    await setEnabledWritingStyle(PROJECT, "does-not-exist")
    expect(await getEnabledWritingStyle(PROJECT)).toBeNull()
  })

  it("returns empty context when nothing is enabled", async () => {
    await upsertWritingStylePreset(PROJECT, { name: "x", sourceBook: "凡人", profile: makeProfile() })
    expect(await buildWritingStyleContext(PROJECT)).toBe("")
  })

  it("injects the guard, constitution and samples by default", async () => {
    const preset = await upsertWritingStylePreset(PROJECT, { name: "x", sourceBook: "凡人修仙传", profile: makeProfile() })
    await setEnabledWritingStyle(PROJECT, preset.id)

    const ctx = await buildWritingStyleContext(PROJECT)
    expect(ctx).toContain("《凡人修仙传》")
    expect(ctx).toContain("严禁借用")
    expect(ctx).toContain("朴素")
    expect(ctx).toContain("原文片段一")
  })

  it("omits samples when includeSamples is false", async () => {
    const preset = await upsertWritingStylePreset(PROJECT, { name: "x", sourceBook: "凡人", profile: makeProfile() })
    await setEnabledWritingStyle(PROJECT, preset.id)

    const ctx = await buildWritingStyleContext(PROJECT, { includeSamples: false })
    expect(ctx).not.toContain("原文片段一")
    expect(ctx).toContain("朴素")
  })

  it("coerces a non-array styles field from a persisted file to []", async () => {
    // Array.isArray(parsed.styles) 为 false → 回退 [] 臂
    mem.set(`${PROJECT}/.niko-buddy/writing-style.json`, JSON.stringify({ version: 1, enabledStyleId: null, styles: "not-an-array" }))
    const store = await loadWritingStyleStore(PROJECT)
    expect(store.styles).toEqual([])
    expect(store.enabledStyleId).toBeNull()
  })

  it("returns null when the enabled style id is no longer present in the store", async () => {
    // enabledStyleId 已设置但对应 preset 被删 → find 回退 ?? null 臂
    mem.set(PROJECT + "/.niko-buddy/writing-style.json", JSON.stringify({ version: 1, enabledStyleId: "ghost", styles: [] }))
    expect(await getEnabledWritingStyle(PROJECT)).toBeNull()
  })

  it("skips blank samples and stops at the samples char limit", async () => {
    const preset = await upsertWritingStylePreset(PROJECT, {
      name: "x",
      sourceBook: "凡人",
      profile: makeProfile({ samples: ["   ", "片段一", "片段二"], constitution: "朴素" }),
    })
    await setEnabledWritingStyle(PROJECT, preset.id)

    // 空白样本 continue; 累计超限 break → 只保留 non-blank 首个片段
    const ctx = await buildWritingStyleContext(PROJECT, { samplesCharLimit: 4 })
    expect(ctx).toContain("片段一")
    expect(ctx).not.toContain("片段二")
  })

  it("omits the samples section when every sample is blank", async () => {
    const preset = await upsertWritingStylePreset(PROJECT, {
      name: "x",
      sourceBook: "凡人",
      profile: makeProfile({ samples: ["  ", "\n "] }),
    })
    await setEnabledWritingStyle(PROJECT, preset.id)

    const ctx = await buildWritingStyleContext(PROJECT, { includeSamples: true })
    expect(ctx).not.toContain("文风参考片段")
  })

  it("clips an over-long constitution to the configured limit", async () => {
    const preset = await upsertWritingStylePreset(PROJECT, {
      name: "x",
      sourceBook: "凡人",
      profile: makeProfile({ constitution: "约束".repeat(1000) }),
    })
    await setEnabledWritingStyle(PROJECT, preset.id)

    const ctx = await buildWritingStyleContext(PROJECT, { constitutionCharLimit: 100 })
    expect(ctx).toContain("…")
    expect(ctx.length).toBeLessThan(800)
  })

  it("createWritingStylePreset always appends with a unique id even for identical sourceBook and never touches style-profile.json", async () => {
    const first = await createWritingStylePreset(PROJECT, {
      name: "  冷峻预设一  ",
      sourceBook: "  凡人  ",
      profile: { constitution: "1. 克制" },
    })
    const second = await createWritingStylePreset(PROJECT, {
      name: "冷峻预设二",
      sourceBook: "凡人",
    })
    expect(first.id).not.toBe(second.id)
    expect(first.name).toBe("冷峻预设一")
    expect(first.sourceBook).toBe("凡人")
    expect(first.profile.constitution).toBe("1. 克制")
    expect(second.sourceBook).toBe("凡人")
    expect(second.profile.samples).toEqual([])
    const store = await loadWritingStyleStore(PROJECT)
    expect(store.styles).toHaveLength(2)
    expect([...mem.keys()].every((k) => k.endsWith("/.niko-buddy/writing-style.json"))).toBe(true)
  })

  it("createWritingStylePreset rejects blank name", async () => {
    await expect(createWritingStylePreset(PROJECT, { name: "   " })).rejects.toThrow("风格预设名称不能为空")
  })

  it("updateWritingStylePreset deep-merges profile and voiceStyleGuide and throws when missing or blank name", async () => {
    const created = await createWritingStylePreset(PROJECT, {
      name: "基础预设",
      sourceBook: "原书",
      profile: {
        constitution: "规则A",
        samples: ["旧样本"],
        sampledChapterIds: ["ch-1"],
      },
    })
    const updated1 = await updateWritingStylePreset(PROJECT, created.id, {
      profile: {
        narrativeVoice: "第一人称",
        voiceStyleGuide: { punctuationStyle: "中文直角引号「」" },
        sampledChapterIds: ["ch-1", "ch-2"],
        generatedAt: 999,
      },
    })
    expect(updated1.name).toBe("基础预设")
    expect(updated1.sourceBook).toBe("原书")
    expect(updated1.profile.constitution).toBe("规则A")
    expect(updated1.profile.narrativeVoice).toBe("第一人称")
    expect(updated1.profile.sampledChapterIds).toEqual(["ch-1", "ch-2"])
    expect(updated1.profile.generatedAt).toBe(999)
    expect(updated1.profile.voiceStyleGuide).toEqual({
      punctuationStyle: "中文直角引号「」",
      paragraphStyle: "",
      dialogueTagStyle: "",
    })

    const updated2 = await updateWritingStylePreset(PROJECT, created.id, {
      name: "基础预设·改",
      sourceBook: "新源书",
      profile: {
        samples: ["新样本"],
        voiceStyleGuide: { paragraphStyle: "短段换行" },
      },
    })
    expect(updated2.name).toBe("基础预设·改")
    expect(updated2.sourceBook).toBe("新源书")
    expect(updated2.profile.samples).toEqual(["新样本"])
    expect(updated2.profile.voiceStyleGuide).toEqual({
      punctuationStyle: "中文直角引号「」",
      paragraphStyle: "短段换行",
      dialogueTagStyle: "",
    })

    const updated3 = await updateWritingStylePreset(PROJECT, created.id, {})
    expect(updated3.profile.voiceStyleGuide?.paragraphStyle).toBe("短段换行")

    await expect(updateWritingStylePreset(PROJECT, "missing-id", { name: "x" })).rejects.toThrow("未找到风格预设")
    await expect(updateWritingStylePreset(PROJECT, created.id, { name: "  " })).rejects.toThrow("风格预设名称不能为空")
  })

  it("duplicateWritingStylePreset deep-clones samples and voiceStyleGuide and supports default/custom name", async () => {
    const orig = await createWritingStylePreset(PROJECT, {
      name: "原型风",
      sourceBook: "原书",
      profile: {
        samples: ["样本A"],
        voiceStyleGuide: {
          punctuationStyle: "「」",
          paragraphStyle: "空行分段",
          dialogueTagStyle: "动作接话",
        },
      },
    })
    const copyDefault = await duplicateWritingStylePreset(PROJECT, orig.id)
    expect(copyDefault.id).not.toBe(orig.id)
    expect(copyDefault.name).toBe("原型风 (副本)")
    expect(copyDefault.profile.samples).toEqual(["样本A"])
    expect(copyDefault.profile.samples).not.toBe(orig.profile.samples)
    expect(copyDefault.profile.voiceStyleGuide).toEqual(orig.profile.voiceStyleGuide)
    expect(copyDefault.profile.voiceStyleGuide).not.toBe(orig.profile.voiceStyleGuide)

    const copyNamed = await duplicateWritingStylePreset(PROJECT, orig.id, "  自定义副本名  ")
    expect(copyNamed.name).toBe("自定义副本名")

    const noGuide = await createWritingStylePreset(PROJECT, { name: "无指南预设" })
    const noGuideCopy = await duplicateWritingStylePreset(PROJECT, noGuide.id)
    expect(noGuideCopy.profile.voiceStyleGuide).toBeUndefined()

    await expect(duplicateWritingStylePreset(PROJECT, "no-such-id")).rejects.toThrow("未找到风格预设")
  })

  it("deleteWritingStylePreset removes preset, clears enabledStyleId when active is deleted, and no-ops when missing", async () => {
    const a = await createWritingStylePreset(PROJECT, { name: "A" })
    const b = await createWritingStylePreset(PROJECT, { name: "B" })
    await setEnabledWritingStyle(PROJECT, a.id)

    const afterDeleteB = await deleteWritingStylePreset(PROJECT, b.id)
    expect(afterDeleteB.styles.map((s) => s.id)).toEqual([a.id])
    expect(afterDeleteB.enabledStyleId).toBe(a.id)

    const afterMissing = await deleteWritingStylePreset(PROJECT, "not-there")
    expect(afterMissing.styles.map((s) => s.id)).toEqual([a.id])

    const afterDeleteA = await deleteWritingStylePreset(PROJECT, a.id)
    expect(afterDeleteA.styles).toEqual([])
    expect(afterDeleteA.enabledStyleId).toBeNull()
  })

  it("buildWritingStyleVoiceGuide renders active preset guide or returns empty string when absent/blank", async () => {
    expect(await buildWritingStyleVoiceGuide(PROJECT)).toBe("")

    const noGuide = await createWritingStylePreset(PROJECT, { name: "无指南" })
    await setEnabledWritingStyle(PROJECT, noGuide.id)
    expect(await buildWritingStyleVoiceGuide(PROJECT)).toBe("")

    const blankGuide = await createWritingStylePreset(PROJECT, {
      name: "空白指南",
      profile: {
        voiceStyleGuide: { punctuationStyle: " ", paragraphStyle: "", dialogueTagStyle: "\n" },
      },
    })
    await setEnabledWritingStyle(PROJECT, blankGuide.id)
    expect(await buildWritingStyleVoiceGuide(PROJECT)).toBe("")

    const fullGuide = await createWritingStylePreset(PROJECT, {
      name: "白描指南",
      sourceBook: "",
      profile: {
        voiceStyleGuide: {
          punctuationStyle: "使用「」直角引号",
          paragraphStyle: "短段推进",
          dialogueTagStyle: "以动作代说",
        },
      },
    })
    await setEnabledWritingStyle(PROJECT, fullGuide.id)
    const rendered = await buildWritingStyleVoiceGuide(PROJECT)
    expect(rendered).toContain("《白描指南》")
    expect(rendered).toContain("使用「」直角引号")
    expect(rendered).toContain("短段推进")
    expect(rendered).toContain("以动作代说")

    // 持久化文件中部分 voiceStyleGuide 字段缺失时的 ?? "" 兜底覆盖
    mem.set(
      `${PROJECT}/.niko-buddy/writing-style.json`,
      JSON.stringify({
        version: 1,
        enabledStyleId: "partial",
        styles: [
          {
            id: "partial",
            name: "局部",
            sourceBook: "书名",
            profile: {
              ...makeProfile(),
              voiceStyleGuide: { punctuationStyle: "只配标点" },
            },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    )
    const partialRendered = await buildWritingStyleVoiceGuide(PROJECT)
    expect(partialRendered).toContain("《书名》")
    expect(partialRendered).toContain("只配标点")
    expect(partialRendered).not.toContain("段落与排版风格")

    // 无基础 voiceStyleGuide 且缺失 punctuationStyle 的新建 + 仅含 paragraphStyle 的读取兜底
    const pOnly = await createWritingStylePreset(PROJECT, {
      name: "只配段落",
      profile: { voiceStyleGuide: { paragraphStyle: "三行换段" } },
    })
    expect(pOnly.profile.voiceStyleGuide).toEqual({
      punctuationStyle: "",
      paragraphStyle: "三行换段",
      dialogueTagStyle: "",
    })
    mem.set(
      `${PROJECT}/.niko-buddy/writing-style.json`,
      JSON.stringify({
        version: 1,
        enabledStyleId: "para-only",
        styles: [
          {
            id: "para-only",
            name: "段落流",
            sourceBook: "",
            profile: {
              ...makeProfile(),
              voiceStyleGuide: { paragraphStyle: "只配段落" },
            },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    )
    const paraRendered = await buildWritingStyleVoiceGuide(PROJECT)
    expect(paraRendered).toContain("《段落流》")
    expect(paraRendered).toContain("只配段落")
    expect(paraRendered).not.toContain("标点与引号规范")
  })

  it("buildWritingStyleContext falls back to preset.name when sourceBook is empty or whitespace", async () => {
    const preset = await createWritingStylePreset(PROJECT, {
      name: "冷峻白描预设",
      sourceBook: "   ",
      profile: { constitution: "1. 动作优先", samples: ["他推门而入。"] },
    })
    await setEnabledWritingStyle(PROJECT, preset.id)

    const ctx = await buildWritingStyleContext(PROJECT)
    expect(ctx).toContain("目标文风来源：《冷峻白描预设》。")
    expect(ctx).not.toContain("《》")
    expect(ctx).not.toContain("《   》")
  })

  it("loadWritingStyleStore defensively normalizes damaged entries and prevents TypeError on consumption", async () => {
    mem.set(
      `${PROJECT}/.niko-buddy/writing-style.json`,
      JSON.stringify({
        version: 1,
        enabledStyleId: "broken-1",
        styles: [
          null,
          42,
          "bad",
          { name: "missing-id" },
          {
            id: "broken-1",
            name: 123,
            sourceBook: null,
            createdAt: "bad-ts",
            updatedAt: null,
            profile: {
              constitution: 99,
              narrativeVoice: null,
              samples: [null, 123, "有效样本"],
              sampledChapterIds: [1, "ch-001"],
              voiceStyleGuide: { punctuationStyle: 88, paragraphStyle: "短段" },
            },
          },
          {
            id: "broken-2",
            name: "缺profile",
          },
        ],
      }),
    )

    const store = await loadWritingStyleStore(PROJECT)
    expect(store.styles).toHaveLength(2)
    expect(store.styles[0]).toMatchObject({
      id: "broken-1",
      name: "broken-1",
      sourceBook: "",
      createdAt: 0,
      updatedAt: 0,
      profile: {
        constitution: "",
        narrativeVoice: "",
        samples: ["有效样本"],
        sampledChapterIds: ["ch-001"],
        voiceStyleGuide: {
          punctuationStyle: "",
          paragraphStyle: "短段",
          dialogueTagStyle: "",
        },
      },
    })
    expect(store.styles[1]?.profile.samples).toEqual([])
    expect(store.styles[1]?.profile.constitution).toBe("")

    const ctx = await buildWritingStyleContext(PROJECT)
    expect(ctx).toContain("《broken-1》")
    expect(ctx).toContain("有效样本")
    const guide = await buildWritingStyleVoiceGuide(PROJECT)
    expect(guide).toContain("短段")
  })

  it("loadWritingStyleStore returns empty store when root JSON is non-object", async () => {
    mem.set(`${PROJECT}/.niko-buddy/writing-style.json`, JSON.stringify(["bad-root"]))
    expect(await loadWritingStyleStore(PROJECT)).toEqual({ version: 1, enabledStyleId: null, styles: [] })
  })

  it("serializes concurrent RMW mutators via withProjectLock without losing writes", async () => {
    fsHooks.readDelayMs = 10
    const [p1, p2] = await Promise.all([
      createWritingStylePreset(PROJECT, { name: "并发文风一", sourceBook: "书A" }),
      createWritingStylePreset(PROJECT, { name: "并发文风二", sourceBook: "书B" }),
    ])
    await Promise.all([
      setEnabledWritingStyle(PROJECT, p1.id),
      updateWritingStylePreset(PROJECT, p2.id, { profile: { constitution: "并发更新宪法" } }),
    ])

    const finalStore = await loadWritingStyleStore(PROJECT)
    expect(finalStore.styles.map((s) => s.name)).toEqual(["并发文风一", "并发文风二"])
    expect(finalStore.enabledStyleId).toBe(p1.id)
    expect(finalStore.styles.find((s) => s.id === p2.id)?.profile.constitution).toBe("并发更新宪法")
  })

  it("rejects blank projectPath on all write APIs and normalizes padded projectPath across locks and disk paths (STD-W4G-03)", async () => {
    mem.set("   /.niko-buddy/writing-style.json", JSON.stringify({ version: 1, enabledStyleId: null, styles: [] }))
    expect(await loadWritingStyleStore("   ")).toEqual({ version: 1, enabledStyleId: null, styles: [] })

    await expect(saveWritingStyleStore("   ", { version: 1, enabledStyleId: null, styles: [] })).rejects.toThrow("缺少项目路径")
    await expect(upsertWritingStylePreset("   ", { name: "x", sourceBook: "b", profile: makeProfile() })).rejects.toThrow("缺少项目路径")
    await expect(createWritingStylePreset("   ", { name: "x" })).rejects.toThrow("缺少项目路径")
    await expect(updateWritingStylePreset("   ", "id-1", { name: "y" })).rejects.toThrow("缺少项目路径")
    await expect(duplicateWritingStylePreset("   ", "id-1")).rejects.toThrow("缺少项目路径")
    await expect(deleteWritingStylePreset("   ", "id-1")).rejects.toThrow("缺少项目路径")
    await expect(setEnabledWritingStyle("   ", null)).rejects.toThrow("缺少项目路径")

    fsHooks.readDelayMs = 10
    const [p1, p2] = await Promise.all([
      createWritingStylePreset(`  ${PROJECT}  `, { name: "空格文风甲", sourceBook: "甲" }),
      createWritingStylePreset(PROJECT, { name: "无空格文风乙", sourceBook: "乙" }),
    ])
    expect(mem.has(`${PROJECT}/.niko-buddy/writing-style.json`)).toBe(true)
    const loaded = await loadWritingStyleStore(`  ${PROJECT}  `)
    expect(loaded.styles.map((s) => s.id)).toEqual([p1.id, p2.id])
  })

  it("DEF-W2-020: fail-closed on corrupt JSON, invalid root, or non-ENOENT read error before RMW writes", async () => {
    const filePath = `${PROJECT}/.niko-buddy/writing-style.json`
    mem.set(filePath, "{corrupt-json")
    await expect(
      upsertWritingStylePreset(PROJECT, { name: "新文风", sourceBook: "书", profile: makeProfile() }),
    ).rejects.toThrow(/JSON 损坏/)
    expect(mem.get(filePath)).toBe("{corrupt-json")

    mem.set(filePath, JSON.stringify(["not-an-object"]))
    await expect(createWritingStylePreset(PROJECT, { name: "新文风" })).rejects.toThrow(/根节点无效/)
    expect(mem.get(filePath)).toBe(JSON.stringify(["not-an-object"]))

    const validContent = JSON.stringify({ version: 1, enabledStyleId: null, styles: [] })
    mem.set(filePath, validContent)
    fsHooks.readError = new Error("EACCES: permission denied")
    try {
      await expect(setEnabledWritingStyle(PROJECT, null)).rejects.toThrow("EACCES")
    } finally {
      fsHooks.readError = null
    }
    expect(mem.get(filePath)).toBe(validContent)
  })

  it("#55: preserves dimensions24 and dualModeSamples across sanitize/load/merge and feeds baseline + fallback exemplars", async () => {
    const sampleText = [
      "「你咋又回来啦？门锁不是刚换过嘛！」他冷哼道：「少来这套呗！」",
      "",
      "深秋的冷雨沿着青石阶缓缓流淌，远处檐角悬着的旧灯笼在夜风里轻轻晃动，将巷口那块斑驳界碑映得忽明忽暗，而林默只是沉默穿过长街。",
    ].join("\n")
    const dimensions24 = evaluateStyleDimensions24(sampleText)
    const dualModeSamples = extractDualModeSamples(sampleText, { perModeCount: 2 })
    const preset = await upsertWritingStylePreset(PROJECT, {
      name: "巅峰榜·文风",
      sourceBook: "巅峰榜样书",
      profile: makeProfile({
        voiceStyleGuide: {
          punctuationStyle: "直角引号「」为主",
          paragraphStyle: "短段快节奏",
          dialogueTagStyle: "极简动作带出",
        },
        dimensions24,
        dualModeSamples,
      }),
    })
    await setEnabledWritingStyle(PROJECT, preset.id)

    const loaded = await getEnabledWritingStyle(PROJECT)
    expect(loaded?.profile.dimensions24?.dimensionCount).toBe(24)
    expect(loaded?.profile.dualModeSamples?.hasCompletePair).toBe(true)
    expect(loaded?.profile.voiceStyleGuide?.punctuationStyle).toBe("直角引号「」为主")

    // evaluateStyleDimensions24 uses persisted dimensions24 as baseline directly
    const evalReport = evaluateStyleDimensions24(sampleText, loaded!.profile)
    expect(evalReport.overallAlignmentScore).toBeGreaterThanOrEqual(90)
    expect(evalReport.driftedDimensions).toEqual([])

    // Fallback exemplars carry anti-plagiarism isolation tag
    const fallbackExemplars = await resolveEnabledStyleDualModeExemplars(PROJECT)
    expect(fallbackExemplars.length).toBeGreaterThanOrEqual(2)
    expect(fallbackExemplars.every((ex) => ex.note?.includes("只学句法节拍禁抄人名设定"))).toBe(true)
  })

  it("Issue #153: guards empty sourceBook in upsert, fails closed on corrupt JSON/IO in load, and continues past oversized samples", async () => {
    // 1. Empty sourceBook must NOT overwrite an existing manual preset
    const manual = await createWritingStylePreset(PROJECT, {
      name: "手工预设",
      sourceBook: "",
      profile: { constitution: "手工规则" },
    })
    const upsertedEmpty = await upsertWritingStylePreset(PROJECT, {
      name: "无源书提取",
      sourceBook: "   ",
      profile: makeProfile({ constitution: "新提取规则" }),
    })
    expect(upsertedEmpty.id).not.toBe(manual.id)
    const afterUpsert = await loadWritingStyleStore(PROJECT)
    expect(afterUpsert.styles).toHaveLength(2)
    expect(afterUpsert.styles.find((s) => s.id === manual.id)?.profile.constitution).toBe("手工规则")

    // 2. Oversized first sample is skipped with continue (not break) so later shorter samples still inject
    const oversizedFirst = await upsertWritingStylePreset(PROJECT, {
      name: "超长首样本测试",
      sourceBook: "样书",
      profile: makeProfile({
        constitution: "规则",
        samples: ["超长".repeat(100), "短样本二", "短样本三"],
      }),
    })
    await setEnabledWritingStyle(PROJECT, oversizedFirst.id)
    const ctx = await buildWritingStyleContext(PROJECT, { samplesCharLimit: 20 })
    expect(ctx).not.toContain("超长".repeat(100))
    expect(ctx).toContain("短样本二")
    expect(ctx).toContain("短样本三")

    // 3. loadWritingStyleStore fails closed on corrupt JSON and non-ENOENT I/O errors
    const filePath = `${PROJECT}/.niko-buddy/writing-style.json`
    mem.set(filePath, "{broken-json")
    await expect(loadWritingStyleStore(PROJECT)).rejects.toThrow(/JSON 损坏/)

    mem.set(filePath, JSON.stringify({ version: 1, enabledStyleId: null, styles: [] }))
    fsHooks.readError = new Error("EACCES: permission denied")
    try {
      await expect(loadWritingStyleStore(PROJECT)).rejects.toThrow("EACCES")
    } finally {
      fsHooks.readError = null
    }
  })

  it("Issue #184 F-04: strips UTF-8 BOM in loadWritingStyleStoreForWrite and inspectWritingStyleCorruption without write deadlock", async () => {
    const filePath = `${PROJECT}/.niko-buddy/writing-style.json`
    const initialStore = {
      version: 1,
      enabledStyleId: "bom-style-1",
      styles: [
        {
          id: "bom-style-1",
          name: "BOM 文风",
          sourceBook: "旧书",
          profile: makeProfile({ constitution: "旧宪法" }),
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }
    mem.set(filePath, `\uFEFF${JSON.stringify(initialStore)}`)

    // 只读加载与损坏巡检均应容忍前导 BOM
    const loaded = await loadWritingStyleStore(PROJECT)
    expect(loaded.styles).toHaveLength(1)
    const corruption = await inspectWritingStyleCorruption(PROJECT)
    expect(corruption.exists).toBe(true)
    expect(corruption.corrupted).toBe(false)
    expect(corruption.parseError).toBeNull()

    // 所有 RMW 写路径（update / create / setEnabled / upsert / delete）在 BOM 文件上不得死锁
    const updated = await updateWritingStylePreset(PROJECT, "bom-style-1", {
      profile: { constitution: "新宪法" },
    })
    expect(updated.profile.constitution).toBe("新宪法")

    // 重新写回带 BOM 文件，验证 create + setEnabled 同样不报 JSON 损坏
    mem.set(filePath, `\uFEFF${mem.get(filePath)!}`)
    const created = await createWritingStylePreset(PROJECT, { name: "BOM 后新增文风", sourceBook: "新书" })
    const toggled = await setEnabledWritingStyle(PROJECT, created.id)
    expect(toggled.enabledStyleId).toBe(created.id)
    expect(toggled.styles).toHaveLength(2)
  })
})
