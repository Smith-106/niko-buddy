/** C4 冒烟覆盖：src/lib/novel/planning/outline-templates.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import { VOLUME_OUTLINE_REQUIRED_FIELDS, CHAPTER_BLUEPRINT_FIELDS, CHAPTER_OUTLINE_REQUIRED_SECTIONS, CHAPTER_POSITION_TYPES, CHAPTER_HOOK_TYPES, CHAPTER_END_HOOK_TYPES, getVolumeOutlineTemplate, getChapterOutlineTemplate } from "./outline-templates"
describe("outline-templates.ts smoke", () => {
  it("exports VOLUME_OUTLINE_REQUIRED_FIELDS", () => {
    expect(VOLUME_OUTLINE_REQUIRED_FIELDS).toBeDefined()
  })
  it("exports CHAPTER_BLUEPRINT_FIELDS", () => {
    expect(CHAPTER_BLUEPRINT_FIELDS).toBeDefined()
  })
  it("exports CHAPTER_OUTLINE_REQUIRED_SECTIONS", () => {
    expect(CHAPTER_OUTLINE_REQUIRED_SECTIONS).toBeDefined()
  })
  it("exports CHAPTER_POSITION_TYPES", () => {
    expect(CHAPTER_POSITION_TYPES).toBeDefined()
  })
  it("exports CHAPTER_HOOK_TYPES", () => {
    expect(CHAPTER_HOOK_TYPES).toBeDefined()
  })
  it("exports CHAPTER_END_HOOK_TYPES", () => {
    expect(CHAPTER_END_HOOK_TYPES).toBeDefined()
  })
  it("exports getVolumeOutlineTemplate", () => {
    expect(getVolumeOutlineTemplate).toBeDefined()
  })
  it("exports getChapterOutlineTemplate", () => {
    expect(getChapterOutlineTemplate).toBeDefined()
  })
  it("preserves byte-identical output when overrides are omitted or empty", () => {
    const baseVolume = getVolumeOutlineTemplate(1, "破局卷", "第1-20章")
    expect(getVolumeOutlineTemplate(1, "破局卷", "第1-20章", undefined)).toBe(baseVolume)
    expect(getVolumeOutlineTemplate(1, "破局卷", "第1-20章", { volumeExtraInstructions: "   " })).toBe(baseVolume)

    const baseChapter = getChapterOutlineTemplate(5, "暗潮涌动")
    expect(getChapterOutlineTemplate(5, "暗潮涌动", undefined)).toBe(baseChapter)
    expect(getChapterOutlineTemplate(5, "暗潮涌动", { customChapterSections: ["  "] })).toBe(baseChapter)
  })
  it("appends extra instructions and custom sections when templateOverrides are configured", () => {
    const vol = getVolumeOutlineTemplate(2, "风云起", "第21-50章", {
      volumeExtraInstructions: "每10章兑现阶段性回报",
      customVolumeSections: ["势力态势变化", "  "],
    })
    expect(vol).toContain("## 附加工作流模板规则\n\n每10章兑现阶段性回报")
    expect(vol).toContain("## 势力态势变化")

    const chap = getChapterOutlineTemplate(12, "孤城", {
      chapterExtraInstructions: "保持双线时间锚点一致",
      customChapterSections: ["角色动机校验"],
    })
    expect(chap).toContain("### 附加工作流模板规则\n\n保持双线时间锚点一致")
    expect(chap).toContain("### 角色动机校验")
  })

  it("covers empty title branches and single-override variants (instructions-only vs sections-only)", () => {
    const untitledVol = getVolumeOutlineTemplate(1, "", "第1-10章", {
      customVolumeSections: ["独立章节规划"],
    })
    expect(untitledVol).toContain("# 卷纲_第1卷.md")
    expect(untitledVol).not.toContain("附加工作流模板规则")
    expect(untitledVol).toContain("## 独立章节规划")

    const untitledChap = getChapterOutlineTemplate(0, "", {
      chapterExtraInstructions: "仅追加规则",
    })
    expect(untitledChap).toContain("# 章纲（第001章）")
    expect(untitledChap).toContain("- 章节标题：第0章")
    expect(untitledChap).toContain("### 附加工作流模板规则\n\n仅追加规则")
  })
})
