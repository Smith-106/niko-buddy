import { beforeEach, describe, expect, it, vi } from "vitest"
import zhLocale from "@/i18n/zh.json"
import enLocale from "@/i18n/en.json"
import { BUILT_IN_CRAFT_PRESETS } from "./craft-preset-applier"
import {
  OUT_OF_BOX_WRITING_PRESETS,
  applyOutOfBoxWritingPresetBestEffort,
  resolveDefaultWritingPresetId,
  type WritingPresetWizardTone,
} from "./writing-presets"

const mocks = vi.hoisted(() => ({
  applyCraftPresetToProject: vi.fn(),
  loggerWarn: vi.fn(),
}))

vi.mock("./craft-preset-applier", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./craft-preset-applier")>()
  return {
    ...actual,
    applyCraftPresetToProject: (...args: unknown[]) => mocks.applyCraftPresetToProject(...args),
  }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    },
  }
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe("writing-presets (P1-D)", () => {
  it("4 套开箱预设 ID 全部存在于 BUILT_IN_CRAFT_PRESETS 且结构完整无重复", () => {
    expect(OUT_OF_BOX_WRITING_PRESETS).toHaveLength(4)
    const builtInIds = new Set(BUILT_IN_CRAFT_PRESETS.map((p) => p.id))
    const curatedIds = OUT_OF_BOX_WRITING_PRESETS.map((p) => p.id)

    expect(new Set(curatedIds).size).toBe(4)
    expect(curatedIds).toEqual([
      "commercial-thrill",
      "deathgame-puzzle",
      "cuttlefish-mystery",
      "literary-wuxia-history",
    ])
    const zhPresets = zhLocale.project.writingPreset as Record<
      string,
      { label: string; description: string; tags: Record<string, string> }
    >
    const enPresets = enLocale.project.writingPreset as Record<
      string,
      { label: string; description: string; tags: Record<string, string> }
    >
    for (const preset of OUT_OF_BOX_WRITING_PRESETS) {
      expect(builtInIds.has(preset.id)).toBe(true)
      expect(preset.label.trim().length).toBeGreaterThan(0)
      expect(preset.description.trim().length).toBeGreaterThan(0)
      expect(preset.genreTags).toHaveLength(3)
      expect(preset.genreTagKeys).toHaveLength(preset.genreTags.length)
      expect(new Set(preset.genreTagKeys).size).toBe(preset.genreTagKeys.length)
      expect(preset.recommendedTones.length).toBeGreaterThan(0)

      const zhTags = zhPresets[preset.id]?.tags
      const enTags = enPresets[preset.id]?.tags
      expect(zhTags).toBeDefined()
      expect(enTags).toBeDefined()
      preset.genreTagKeys.forEach((tagKey, index) => {
        expect(tagKey).toMatch(/^[a-z][A-Za-z0-9]+$/)
        expect(zhTags[tagKey]).toBe(preset.genreTags[index])
        expect(enTags[tagKey]?.trim().length).toBeGreaterThan(0)
        expect(enTags[tagKey]).not.toMatch(/[\u4e00-\u9fff]/)
      })
    }
  })

  it("resolveDefaultWritingPresetId 精确覆盖全部 WriterGenreTone 分支与空值回落", () => {
    const cases: Array<[WritingPresetWizardTone | null | undefined, string]> = [
      ["mystery", "deathgame-puzzle"],
      ["scifi", "cuttlefish-mystery"],
      ["realistic", "literary-wuxia-history"],
      ["fantasy", "commercial-thrill"],
      ["general", "commercial-thrill"],
      [null, "commercial-thrill"],
      [undefined, "commercial-thrill"],
    ]
    for (const [tone, expected] of cases) {
      expect(resolveDefaultWritingPresetId(tone)).toBe(expected)
    }
  })

  it("applyOutOfBoxWritingPresetBestEffort 在 presetId=none 时直接跳过不写盘", async () => {
    const result = await applyOutOfBoxWritingPresetBestEffort("C:/books/novel", "none")
    expect(result).toEqual({
      applied: false,
      presetId: "none",
      skipped: true,
    })
    expect(mocks.applyCraftPresetToProject).not.toHaveBeenCalled()
    expect(mocks.loggerWarn).not.toHaveBeenCalled()
  })

  it("applyOutOfBoxWritingPresetBestEffort 成功应用预设并返回 applied=true", async () => {
    mocks.applyCraftPresetToProject.mockResolvedValueOnce({ txId: "tx-1" })
    const result = await applyOutOfBoxWritingPresetBestEffort("C:/books/novel", "deathgame-puzzle")
    expect(mocks.applyCraftPresetToProject).toHaveBeenCalledWith("C:/books/novel", "deathgame-puzzle")
    expect(result).toEqual({
      applied: true,
      presetId: "deathgame-puzzle",
    })
    expect(mocks.loggerWarn).not.toHaveBeenCalled()
  })

  it("applyOutOfBoxWritingPresetBestEffort 底层抛错时吞吐不抛出并经 redactLogText 脱敏记 warn", async () => {
    mocks.applyCraftPresetToProject.mockRejectedValueOnce(
      new Error("write failed Authorization: Bearer sk-super-secret-token-999999"),
    )
    const result = await applyOutOfBoxWritingPresetBestEffort("C:/books/novel", "cuttlefish-mystery")
    expect(result.applied).toBe(false)
    expect(result.presetId).toBe("cuttlefish-mystery")
    expect(result.error).toBeDefined()
    expect(result.error).not.toContain("sk-super-secret-token-999999")
    expect(result.error).toContain("Authorization: Bearer ***")
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "writing-presets",
      "Out-of-box writing preset apply failed (best-effort)",
      expect.objectContaining({
        presetId: "cuttlefish-mystery",
        error: result.error,
      }),
    )
  })
})
