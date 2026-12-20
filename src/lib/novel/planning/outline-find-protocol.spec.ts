/** C4 冒烟覆盖：src/lib/novel/planning/outline-find-protocol.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import { OUTLINE_FIND_CHAPTER_INTENTS, shouldIncludeOutlineFindProtocol, buildOutlineFindProtocol, formatTargetChapterLine, stripOutlineFindProtocol } from "./outline-find-protocol"
describe("outline-find-protocol.ts smoke", () => {
  it("exports OUTLINE_FIND_CHAPTER_INTENTS", () => {
    expect(OUTLINE_FIND_CHAPTER_INTENTS).toBeDefined()
  })
  it("exports shouldIncludeOutlineFindProtocol", () => {
    expect(shouldIncludeOutlineFindProtocol).toBeDefined()
  })
  it("exports buildOutlineFindProtocol", () => {
    expect(buildOutlineFindProtocol).toBeDefined()
  })
  it("exports formatTargetChapterLine", () => {
    expect(formatTargetChapterLine).toBeDefined()
  })
  it("exports stripOutlineFindProtocol", () => {
    expect(stripOutlineFindProtocol).toBeDefined()
  })
})

describe("formatTargetChapterLine", () => {
  it("渲染目标章号提示行", () => {
    expect(formatTargetChapterLine(7)).toContain("第 7 章")
  })
})

describe("outline-find-protocol 完整行为覆盖", () => {
  it("shouldIncludeOutlineFindProtocol 仅对章节写作四意图返回 true", () => {
    expect(shouldIncludeOutlineFindProtocol(undefined)).toBe(false)
    expect(shouldIncludeOutlineFindProtocol(null)).toBe(false)
    expect(shouldIncludeOutlineFindProtocol("")).toBe(false)
    expect(shouldIncludeOutlineFindProtocol("generate_outline")).toBe(false)
    for (const intent of OUTLINE_FIND_CHAPTER_INTENTS) {
      expect(shouldIncludeOutlineFindProtocol(intent)).toBe(true)
    }
  })

  it("buildOutlineFindProtocol 覆盖指定章号与缺省/非正数章号分支", () => {
    const withNum = buildOutlineFindProtocol(12)
    expect(withNum).toContain("## 大纲定位协议（写章节前必须遵守）")
    expect(withNum).toContain("本次写作目标：第 12 章。")

    for (const n of [undefined, 0, -1]) {
      const noNum = buildOutlineFindProtocol(n)
      expect(noNum).toContain("写作前必须先明确本次要写的目标章号 N")
    }
  })

  it("stripOutlineFindProtocol 移除中间/文末协议块并保留无协议文本", () => {
    const block = buildOutlineFindProtocol(5)
    const middle = `## 上一节\n内容\n\n\n${block}\n\n\n## 下一节\n保留正文`
    expect(stripOutlineFindProtocol(middle)).toBe("## 上一节\n内容\n## 下一节\n保留正文")

    const trailing = `## 前置提示\n内容\n\n${block}`
    expect(stripOutlineFindProtocol(trailing)).toBe("## 前置提示\n内容")

    expect(stripOutlineFindProtocol("  普通提示词\n\n\n内容  ")).toBe("普通提示词\n\n内容")
  })
})
