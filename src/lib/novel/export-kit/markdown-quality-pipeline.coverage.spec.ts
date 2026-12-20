import { describe, expect, it } from "vitest"
import {
  hasMarkdownContentChanged,
  repairStructuredMarkdownLocally,
} from "./markdown-quality-pipeline"

describe("markdown-quality-pipeline coverage branches", () => {
  it("repairs tables missing separator rows, preserves code-fenced tables, and fixes unpaired bold", () => {
    const raw = [
      "```markdown",
      "标题内容",
      "| 角色 | 境界 |",
      "| 林渊 | 筑基 |",
      "",
      "~~~",
      "| 假表头 | 假列 |",
      "| --- | --- |",
      "| 假值1 | 假值2 |",
      "~~~",
      "",
      "这里有一个**未闭合加粗",
      "```",
    ].join("\n")

    const repaired = repairStructuredMarkdownLocally(raw)
    expect(repaired).toContain("| --- | --- |")
    expect(repaired).not.toContain("**未闭合加粗")
    expect(hasMarkdownContentChanged(raw, repaired)).toBe(false)
  })

  it("ignores table separators in integrity comparison and skips mismatched column tables", () => {
    const a = [
      "# 第一章",
      "> 引文",
      "- 列表项",
      "| 甲 | 乙 |",
      "| --- | --- |",
      "| 一 | 二 |",
      "| 错列 |",
      "| --- | --- |",
      "| 一 | 二 |",
      "```ts",
      "const x = 1",
      "```",
    ].join("\n")
    const b = [
      "## 第一章",
      "引文",
      "1. 列表项",
      "| 甲 | 乙 |",
      "| 一 | 二 |",
      "| 错列 |",
      "| --- | --- |",
      "| 一 | 二 |",
      "```ts",
      "const x = 1",
      "```",
    ].join("\n")
    expect(hasMarkdownContentChanged(a, b)).toBe(false)
    expect(hasMarkdownContentChanged(a, `${b}\n额外改动`)).toBe(true)
  })
})
