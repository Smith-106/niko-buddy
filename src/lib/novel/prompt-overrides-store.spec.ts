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

const EXPECTED_IDS: readonly PromptOverrideId[] = [
  "outlineGeneration",
  "outlineRefinementGeneration",
  "chapterGeneration",
  "chapterContinuation",
  "chapterRevision",
  "consistencyCheck",
  "deepChapterBrief",
  "deepChapterDraft",
  "deepChapterRevision",
  "deepChapterExpansion",
  "deepChapterFinalPolish",
  "reviewChapterSystem",
]

describe("prompt-overrides-store descriptors & normalization", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
    fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
  })

  it("registers all 12 editable prompt descriptors with variables and default samples", () => {
    expect(PROMPT_OVERRIDE_IDS).toEqual(EXPECTED_IDS)
    expect(listPromptOverrideDescriptors()).toBe(PROMPT_OVERRIDE_DESCRIPTORS)
    for (const id of EXPECTED_IDS) {
      expect(isPromptOverrideId(id)).toBe(true)
      const descriptor = getPromptOverrideDescriptor(id)
      expect(descriptor).toBeDefined()
      expect(descriptor?.defaultTemplate.trim().length).toBeGreaterThan(0)
      for (const variable of descriptor?.variables ?? []) {
        expect(descriptor?.defaultSampleVariables).toHaveProperty(variable.name)
      }
      const rendered = renderPromptWithVariables(
        descriptor!.defaultTemplate,
        descriptor!.defaultSampleVariables,
      )
      expect(rendered.length).toBeGreaterThan(0)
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
        outlineGeneration: { template: "自定义大纲 {{genre}}", updatedAt: "2026-12-01T01:00:00Z" },
        chapterGeneration: { template: "   ", updatedAt: "ignored" },
        consistencyCheck: { template: "一致性 {{chapterContent}}", updatedAt: 123 },
        notAObjectEntry: "bad",
        unknownPromptId: { template: "should drop" },
      },
    })

    expect(normalized).toEqual({
      version: PROMPT_OVERRIDES_VERSION,
      updatedAt: "2026-12-01T00:00:00Z",
      overrides: {
        outlineGeneration: {
          template: "自定义大纲 {{genre}}",
          updatedAt: "2026-12-01T01:00:00Z",
        },
        consistencyCheck: {
          template: "一致性 {{chapterContent}}",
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
