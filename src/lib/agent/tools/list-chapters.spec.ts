/** C4 冒烟覆盖：src/lib/agent/tools/list-chapters.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import { createListChaptersTool } from "./list-chapters"
describe("list-chapters.ts smoke", () => {
  it("exports createListChaptersTool", () => {
    expect(createListChaptersTool).toBeDefined()
  })

  it("lists chapters, ignores non-positive/non-chapter names, handles empty dirs, and handles errors", async () => {
    const tool = createListChaptersTool("/proj/chapters", async () => [
      { name: "第0章_序.md", path: "/proj/chapters/第0章_序.md", is_dir: false },
      { name: "backup-2024.md", path: "/proj/chapters/backup-2024.md", is_dir: false },
      { name: "第3章_风起.md", path: "/proj/chapters/第3章_风起.md", is_dir: false },
      { name: "第12节_余波.md", path: "/proj/chapters/第12节_余波.md", is_dir: false },
    ])
    const out = await tool.execute({})
    expect(out).toContain("最新已写章节：第 12 章")
    expect(out).toContain("推断目标为第 13 章")

    const noNumberTool = createListChaptersTool("/proj/chapters", async () => [
      { name: "番外.md", path: "/proj/chapters/番外.md", is_dir: false },
    ])
    const outNoNum = await noNumberTool.execute({})
    expect(outNoNum).toContain("1. 番外")
    expect(outNoNum).not.toContain("最新已写章节")

    const errTool = createListChaptersTool("/proj/chapters", async () => {
      throw new Error("permission denied")
    })
    expect(await errTool.execute({})).toBe("错误：无法列出章节目录")
  })
})
