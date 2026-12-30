import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    createDirectory: fsMocks.createDirectory,
  }
})

import {
  PROMPT_OVERRIDES_VERSION,
  PROMPT_OVERRIDE_DESCRIPTORS,
  PROMPT_OVERRIDE_IDS,
  applyPromptOverride,
  createEmptyPromptOverridesStore,
  findMissingRequiredVariables,
  getPromptOverrideDescriptor,
  isPromptOverrideId,
  listPromptOverrideDescriptors,
  loadPromptOverridesStore,
  normalizePromptOverridesStore,
  renderPromptWithVariables,
  resetPromptOverride,
  resolvePromptOverrideTemplate,
  savePromptOverride,
  type PromptOverrideId,
} from "./prompt-overrides-store"
import { __resetLocksForTest } from "../novel-locks"
import { PROMPTS } from "./prompt-templates"

const EXPECTED_IDS: readonly PromptOverrideId[] = [
  "outlineGeneration",
  "outlineRefinementGeneration",
  "deepChapterBrief",
  "deepChapterDraft",
  "deepChapterRevision",
  "deepChapterExpansion",
  "deepChapterFinalPolish",
  "reviewChapterSystem",
]

const REMOVED_LEGACY_IDS = [
  "chapterGeneration",
  "chapterContinuation",
  "chapterRevision",
  "consistencyCheck",
] as const

describe("prompt-overrides-store descriptors & normalization", () => {
  beforeEach(() => {
    __resetLocksForTest()
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
    fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
  })

  it("registers all 8 active prompt descriptors with variables, requiredVariables, and default samples", () => {
    expect(PROMPT_OVERRIDE_IDS).toEqual(EXPECTED_IDS)
    expect(PROMPT_OVERRIDE_DESCRIPTORS).toHaveLength(8)
    expect(listPromptOverrideDescriptors()).toBe(PROMPT_OVERRIDE_DESCRIPTORS)
    for (const id of EXPECTED_IDS) {
      expect(isPromptOverrideId(id)).toBe(true)
      const descriptor = getPromptOverrideDescriptor(id)
      expect(descriptor).toBeDefined()
      expect(descriptor?.runtimeStatus).toBe("active")
      expect(descriptor?.legacyNote).toBeUndefined()
      expect(descriptor?.defaultTemplate.trim().length).toBeGreaterThan(0)
      const declaredVarNames = new Set((descriptor?.variables ?? []).map((variable) => variable.name))
      for (const reqVar of descriptor?.requiredVariables ?? []) {
        expect(declaredVarNames.has(reqVar)).toBe(true)
      }
      expect(findMissingRequiredVariables(id, descriptor!.defaultTemplate)).toEqual([])
      for (const variable of descriptor?.variables ?? []) {
        expect(descriptor?.defaultSampleVariables).toHaveProperty(variable.name)
        expect(descriptor?.defaultTemplate).toMatch(new RegExp(`\\{\\{\\s*${variable.name}\\s*\\}\\}`))
      }
      const referencedVars = Array.from(
        descriptor!.defaultTemplate.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g),
        (match) => match[1],
      )
      for (const varName of referencedVars) {
        expect(declaredVarNames.has(varName)).toBe(true)
      }
      const rendered = renderPromptWithVariables(
        descriptor!.defaultTemplate,
        descriptor!.defaultSampleVariables,
      )
      expect(rendered.length).toBeGreaterThan(0)
      expect(rendered).not.toMatch(/\{\{[^}]+\}\}/)
    }
    const briefDescriptor = getPromptOverrideDescriptor("deepChapterBrief")
    expect(briefDescriptor?.defaultTemplate).toContain("【章节契约】")
    expect(briefDescriptor?.defaultTemplate).toContain("TARGET_CHAPTER_NUMBER: {{chapterNumber}}")
    expect(
      renderPromptWithVariables(
        briefDescriptor!.defaultTemplate,
        briefDescriptor!.defaultSampleVariables,
      ),
    ).toContain("TARGET_CHAPTER_NUMBER: 3")
    expect(isPromptOverrideId("nonExistentPrompt")).toBe(false)
    expect(getPromptOverrideDescriptor("nonExistentPrompt")).toBeUndefined()
    const draftDescriptor = getPromptOverrideDescriptor("deepChapterDraft")
    expect(draftDescriptor?.variables.find((v) => v.name === "draftMaxChars")?.description).toContain("推荐参考")
    expect(draftDescriptor?.defaultTemplate).toContain("非硬性上限")
    expect(draftDescriptor?.defaultTemplate).not.toContain("最多 {{draftMaxChars}} 字")
  })

  it("#206.6: 4 个 legacy 模板已正式下线，但读取旧盘 JSON 时向后兼容忽略未知键", () => {
    for (const legacyId of REMOVED_LEGACY_IDS) {
      expect(isPromptOverrideId(legacyId)).toBe(false)
      expect(getPromptOverrideDescriptor(legacyId)).toBeUndefined()
      expect(PROMPT_OVERRIDE_IDS).not.toContain(legacyId)
    }
    expect(PROMPT_OVERRIDE_DESCRIPTORS.every((d) => d.runtimeStatus === "active")).toBe(true)
  })

  it("aligns outlineGeneration and outlineRefinementGeneration defaultTemplate with runtime prompt contracts", () => {
    const outlineDescriptor = getPromptOverrideDescriptor("outlineGeneration")!
    expect(outlineDescriptor.defaultTemplate).toContain("## 本卷目标")
    expect(outlineDescriptor.defaultTemplate).toContain("## 爽点节奏")
    expect(outlineDescriptor.defaultTemplate).toContain("## 情绪弧线")
    expect(outlineDescriptor.defaultTemplate).toContain("## 人物弧线")
    expect(outlineDescriptor.defaultTemplate).toContain("## 伏笔布局")
    expect(outlineDescriptor.defaultTemplate).toContain("| ID | 内容 | 优先级 | 预计回收时机 |")
    expect(outlineDescriptor.defaultTemplate).toContain("## 关键反转")
    expect(outlineDescriptor.defaultTemplate).toContain("## 章节定位")
    expect(outlineDescriptor.defaultTemplate).toContain("| 章 | 定位 | 压力级 | 情绪强度 | 说明 |")
    expect(outlineDescriptor.defaultTemplate).toContain("每一章在表格之外再写四行：本章目标、冲突、转折、章尾钩子。")

    const runtimeOutline = PROMPTS.outlineGeneration("玄幻", "长篇", "少年守墓", "已有背景")
    const renderedOutline = renderPromptWithVariables(outlineDescriptor.defaultTemplate, {
      genre: "玄幻",
      scale: "长篇",
      premise: "少年守墓",
      context: "已有背景",
      languageDirective: runtimeOutline.split("\n").find((line) => line.includes("OUTPUT LANGUAGE")) ?? "",
    })
    expect(renderedOutline).toContain("| ID | 内容 | 优先级 | 预计回收时机 |")
    expect(renderedOutline).toContain("| 章 | 定位 | 压力级 | 情绪强度 | 说明 |")

    const refineDescriptor = getPromptOverrideDescriptor("outlineRefinementGeneration")!
    for (const key of ["outlineContext", "sectionHints", "userRequest", "sectionTitle", "sectionKey", "languageDirective"]) {
      expect(refineDescriptor.defaultTemplate).toContain(`{{${key}}}`)
    }
  })

  it("normalizes invalid payloads, unknown keys and blank templates cleanly", () => {
    expect(normalizePromptOverridesStore(null)).toEqual(createEmptyPromptOverridesStore())
    expect(normalizePromptOverridesStore("invalid")).toEqual(createEmptyPromptOverridesStore())
    expect(normalizePromptOverridesStore({ version: 1, overrides: "bad" })).toEqual(
      createEmptyPromptOverridesStore(),
    )

    const normalized = normalizePromptOverridesStore({
      version: 99,
      updatedAt: " 2026-12-01T00:00:00Z ",
      overrides: {
        outlineGeneration: { template: "自定义大纲 {{genre}} {{premise}}", updatedAt: "2026-12-01T01:00:00Z" },
        reviewChapterSystem: { template: "审稿 {{langReminder}}", updatedAt: 123 },
        chapterGeneration: { template: "旧章节生成模板", updatedAt: "ignored" },
        chapterContinuation: { template: "旧章节续写模板", updatedAt: "ignored" },
        chapterRevision: { template: "旧章节修改模板", updatedAt: "ignored" },
        consistencyCheck: { template: "旧一致性检查模板", updatedAt: "ignored" },
        deepChapterDraft: { template: "   ", updatedAt: "ignored" },
        notAObjectEntry: "bad",
        unknownPromptId: { template: "should drop" },
      },
    })

    expect(normalized).toEqual({
      version: PROMPT_OVERRIDES_VERSION,
      updatedAt: "2026-12-01T00:00:00Z",
      overrides: {
        outlineGeneration: {
          template: "自定义大纲 {{genre}} {{premise}}",
          updatedAt: "2026-12-01T01:00:00Z",
        },
        reviewChapterSystem: {
          template: "审稿 {{langReminder}}",
          updatedAt: "",
        },
      },
    })
  })
})

describe("prompt-overrides-store persistence (load/save/reset)", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
    fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
  })

  it("fail-open returns empty store for blank projectPath, missing file, corrupt JSON, or unexpected fs error", async () => {
    expect(await loadPromptOverridesStore("   ")).toEqual(createEmptyPromptOverridesStore())
    expect(fsMocks.readFile).not.toHaveBeenCalled()

    const enoent = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })
    fsMocks.readFile.mockRejectedValueOnce(enoent)
    expect(await loadPromptOverridesStore("E:/Novel")).toEqual(createEmptyPromptOverridesStore())

    fsMocks.readFile.mockResolvedValueOnce("{corrupt-json")
    expect(await loadPromptOverridesStore("E:/Novel")).toEqual(createEmptyPromptOverridesStore())

    fsMocks.readFile.mockRejectedValueOnce(new Error("ReferenceError: window is not defined"))
    expect(await loadPromptOverridesStore("E:/Novel")).toEqual(createEmptyPromptOverridesStore())
  })

  it("savePromptOverride persists atomically to .novel/prompt-overrides.json and rejects blank/invalid input", async () => {
    await expect(savePromptOverride("", "outlineGeneration", "x")).rejects.toThrow("缺少项目路径")
    await expect(
      savePromptOverride("E:/Novel", "unknownId" as PromptOverrideId, "x"),
    ).rejects.toThrow("不支持的提示词覆盖标识")
    await expect(savePromptOverride("E:/Novel", "outlineGeneration", "   \n ")).rejects.toThrow(
      "不能为空白",
    )
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    fsMocks.readFile.mockRejectedValueOnce(enoent)
    const saved = await savePromptOverride("E:\\Novel", "outlineGeneration", "覆写：{{genre}} / {{premise}}", {
      now: () => "2026-12-01T03:00:00.000Z",
    })

    expect(saved).toEqual({
      version: 1,
      updatedAt: "2026-12-01T03:00:00.000Z",
      overrides: {
        outlineGeneration: {
          template: "覆写：{{genre}} / {{premise}}",
          updatedAt: "2026-12-01T03:00:00.000Z",
        },
      },
    })
    expect(fsMocks.createDirectory).toHaveBeenCalledWith("E:/Novel/.novel")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "E:/Novel/.novel/prompt-overrides.json",
      JSON.stringify(saved, null, 2),
    )

    // default clock path + preserving existing entries when saving another id
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(saved))
    const savedSecond = await savePromptOverride("E:/Novel", "reviewChapterSystem", "审稿：{{langReminder}}")
    expect(savedSecond.overrides.outlineGeneration?.template).toBe("覆写：{{genre}} / {{premise}}")
    expect(savedSecond.overrides.reviewChapterSystem?.template).toBe("审稿：{{langReminder}}")
    expect(savedSecond.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it("resetPromptOverride removes the specified entry and validates inputs", async () => {
    await expect(resetPromptOverride("", "outlineGeneration")).rejects.toThrow("缺少项目路径")
    await expect(
      resetPromptOverride("E:/Novel", "unknownId" as PromptOverrideId),
    ).rejects.toThrow("不支持的提示词覆盖标识")

    const initial = {
      version: 1,
      updatedAt: "2026-12-01T03:00:00.000Z",
      overrides: {
        outlineGeneration: { template: "大纲覆写", updatedAt: "2026-12-01T03:00:00.000Z" },
        reviewChapterSystem: { template: "审稿覆写", updatedAt: "2026-12-01T03:00:00.000Z" },
      },
    }
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(initial))

    const afterReset = await resetPromptOverride("E:/Novel", "outlineGeneration", {
      now: () => "2026-12-01T04:00:00.000Z",
    })
    expect(afterReset.overrides.outlineGeneration).toBeUndefined()
    expect(afterReset.overrides.reviewChapterSystem?.template).toBe("审稿覆写")
    expect(afterReset.updatedAt).toBe("2026-12-01T04:00:00.000Z")

    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(afterReset))
    const afterDefaultClockReset = await resetPromptOverride("E:/Novel", "reviewChapterSystem")
    expect(afterDefaultClockReset.overrides).toEqual({})
    expect(afterDefaultClockReset.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it("serializes concurrent savePromptOverride and resetPromptOverride calls via project lock without lost updates", async () => {
    const disk = new Map<string, string>()
    const normFsPath = (filePath: string) => filePath.replace(/\\/g, "/").replace(/\/+/g, "/")
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      const raw = disk.get(normFsPath(filePath))
      if (raw === undefined) {
        const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" })
        throw enoent
      }
      return raw
    })
    fsMocks.writeFileAtomic.mockImplementation(async (filePath: string, content: string) => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      disk.set(normFsPath(filePath), content)
    })

    // 1. 并发保存两个不同 id（含 Windows/POSIX 路径写法混用），锁应保证两者均不丢写
    await Promise.all([
      savePromptOverride("E:/Novel", "outlineGeneration", "大纲覆写 {{genre}} {{premise}}"),
      savePromptOverride("E:\\Novel\\", "deepChapterDraft", "草稿覆写 {{userRequest}} {{taskBrief}}"),
    ])

    const afterConcurrentSaves = await loadPromptOverridesStore("E:/Novel")
    expect(afterConcurrentSaves.overrides.outlineGeneration?.template).toBe("大纲覆写 {{genre}} {{premise}}")
    expect(afterConcurrentSaves.overrides.deepChapterDraft?.template).toBe("草稿覆写 {{userRequest}} {{taskBrief}}")

    // 2. 并发执行 save + reset：两个操作均完整保留，不互相覆盖
    await Promise.all([
      savePromptOverride("E:/Novel", "reviewChapterSystem", "审稿覆写 {{langReminder}}"),
      resetPromptOverride("E:/Novel", "outlineGeneration"),
    ])

    const afterMixedOps = await loadPromptOverridesStore("E:/Novel")
    expect(afterMixedOps.overrides.outlineGeneration).toBeUndefined()
    expect(afterMixedOps.overrides.deepChapterDraft?.template).toBe("草稿覆写 {{userRequest}} {{taskBrief}}")
    expect(afterMixedOps.overrides.reviewChapterSystem?.template).toBe("审稿覆写 {{langReminder}}")
  })

  it("#206.6: savePromptOverride 拒绝已下线 legacy ID 与缺失必备占位符（如 {{deAiRules}}）并阻断落盘", async () => {
    for (const legacyId of REMOVED_LEGACY_IDS) {
      await expect(
        savePromptOverride("E:/Novel", legacyId as unknown as PromptOverrideId, "legacy body"),
      ).rejects.toThrow("不支持的提示词覆盖标识")
    }

    // deepChapterFinalPolish 缺失 {{deAiRules}} 必须阻断抛错且不写盘
    await expect(
      savePromptOverride("E:/Novel", "deepChapterFinalPolish", "润色正文：{{currentContent}}"),
    ).rejects.toThrow("{{deAiRules}}")
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    // 同时缺失 {{deAiRules}} 与 {{currentContent}} 应一并提示
    await expect(
      savePromptOverride("E:/Novel", "deepChapterFinalPolish", "只有说明没有占位符"),
    ).rejects.toThrow("{{deAiRules}}、{{currentContent}}")
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    // 保留 {{ deAiRules }}（允许空白）与 {{currentContent}} 时放行落盘
    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    fsMocks.readFile.mockRejectedValueOnce(enoent)
    const saved = await savePromptOverride(
      "E:/Novel",
      "deepChapterFinalPolish",
      "规则：{{ deAiRules }}\n正文：{{currentContent}}",
      { now: () => "2026-12-30T00:00:00.000Z" },
    )
    expect(saved.overrides.deepChapterFinalPolish?.template).toContain("{{ deAiRules }}")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
  })

  it("normalizes padded projectPath consistently across lock key, load, save, and reset", async () => {
    const disk = new Map<string, string>()
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      const raw = disk.get(filePath)
      if (raw === undefined) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      }
      return raw
    })
    fsMocks.writeFileAtomic.mockImplementation(async (filePath: string, content: string) => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      disk.set(filePath, content)
    })

    await Promise.all([
      savePromptOverride("  E:/Novel  ", "outlineGeneration", "空格大纲 {{genre}} {{premise}}"),
      savePromptOverride("E:/Novel", "deepChapterDraft", "无空格草稿 {{userRequest}} {{taskBrief}}"),
    ])

    expect(fsMocks.createDirectory).toHaveBeenCalledWith("E:/Novel/.novel")
    expect(fsMocks.readFile).toHaveBeenCalledWith("E:/Novel/.novel/prompt-overrides.json")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "E:/Novel/.novel/prompt-overrides.json",
      expect.any(String),
    )

    const loaded = await loadPromptOverridesStore("  E:/Novel  ")
    expect(loaded.overrides.outlineGeneration?.template).toBe("空格大纲 {{genre}} {{premise}}")
    expect(loaded.overrides.deepChapterDraft?.template).toBe("无空格草稿 {{userRequest}} {{taskBrief}}")

    const afterReset = await resetPromptOverride("  E:/Novel  ", "outlineGeneration")
    expect(afterReset.overrides.outlineGeneration).toBeUndefined()
    expect(afterReset.overrides.deepChapterDraft?.template).toBe("无空格草稿 {{userRequest}} {{taskBrief}}")
  })
})

describe("renderPromptWithVariables & resolvePromptOverrideTemplate", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
  })

  it("replaces {{key}} placeholders safely without eval, clearing nullish known keys and keeping unknown keys", () => {
    const rendered = renderPromptWithVariables(
      "类型={{ genre }} | 章={{chapterNumber}} | 可选={{optionalNull}}|{{optionalUndef}} | 未知={{unknownKey}} | 原型={{toString}}",
      {
        genre: "悬疑",
        chapterNumber: 12,
        optionalNull: null,
        optionalUndef: undefined,
      },
    )
    expect(rendered).toBe("类型=悬疑 | 章=12 | 可选=| | 未知={{unknownKey}} | 原型={{toString}}")
    expect(renderPromptWithVariables("静态文本")).toBe("静态文本")
  })

  it("returns byte-identical defaultRenderer() output when projectPath is empty or no override exists", async () => {
    const defaultOutput = "DEFAULT_PROMPT_BYTES\n行2"
    const renderer = vi.fn(() => defaultOutput)

    const emptyProjectResult = await resolvePromptOverrideTemplate("", "outlineGeneration", { genre: "都市" }, renderer)
    expect(emptyProjectResult).toBe(defaultOutput)
    expect(fsMocks.readFile).not.toHaveBeenCalled()

    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    fsMocks.readFile.mockRejectedValueOnce(enoent)
    const missingOverrideResult = await resolvePromptOverrideTemplate(
      "E:/Novel",
      "outlineGeneration",
      { genre: "都市" },
      renderer,
    )
    expect(missingOverrideResult).toBe(defaultOutput)
    expect(renderer).toHaveBeenCalledTimes(2)

    expect(
      applyPromptOverride(
        { version: 1, updatedAt: "", overrides: { outlineGeneration: { template: "   ", updatedAt: "" } } },
        "outlineGeneration",
        { genre: "都市" },
        renderer,
      ),
    ).toBe(defaultOutput)
  })

  it("renders persisted override with variables when configured", async () => {
    const renderer = vi.fn(() => "SHOULD_NOT_BE_USED")
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        version: 1,
        updatedAt: "2026-12-01T05:00:00.000Z",
        overrides: {
          reviewChapterSystem: {
            template: "自定义审稿角色\n{{langReminder}}",
            updatedAt: "2026-12-01T05:00:00.000Z",
          },
        },
      }),
    )

    const resolved = await resolvePromptOverrideTemplate(
      "E:/Novel",
      "reviewChapterSystem",
      { langReminder: "ONLY CHINESE" },
      renderer,
    )
    expect(resolved).toBe("自定义审稿角色\nONLY CHINESE")
    expect(renderer).not.toHaveBeenCalled()
  })
})
