/** C4 冒烟覆盖：src/lib/novel/chapter/deep-chapter-resolve.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import {
  resolveCurrentChapterLengthSpec,
  resolveWritingConfig,
  applyCachePrefix,
  relocateCanonPoolToSystem,
} from "./deep-chapter-resolve"
describe("deep-chapter-resolve.ts smoke", () => {
  it("exports resolveCurrentChapterLengthSpec", () => {
    expect(resolveCurrentChapterLengthSpec).toBeDefined()
  })
  it("exports resolveWritingConfig", () => {
    expect(resolveWritingConfig).toBeDefined()
  })
  it("exports applyCachePrefix", () => {
    expect(applyCachePrefix).toBeDefined()
  })
})

describe("relocateCanonPoolToSystem (热池 B 搬迁不复制)", () => {
  const canon = "## 世界规则基线\n灵气枯竭不可违背"

  it("命中 user 与 cachePrefix 中的 canon 文本时搬迁至 system[0] BP1 块并从 user/cachePrefix 净删，不重复注入", () => {
    const cachePrefix = `总大纲\n\n${canon}\n上下文：\n角色状态`
    const userContent = `${cachePrefix}\n\n任务指令：写第8章`
    const res = relocateCanonPoolToSystem([{ role: "user", content: userContent }], cachePrefix, canon)

    expect(res.messages).toHaveLength(2)
    expect(res.messages[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: `${canon}\n`, cacheControl: true }],
    })
    expect(res.messages[1]!.role).toBe("user")
    expect(res.messages[1]!.content).toBe("总大纲\n上下文：\n角色状态\n\n任务指令：写第8章")
    expect(String(res.messages[1]!.content)).not.toContain(canon)
    expect(res.cachePrefix).toBe("总大纲\n上下文：\n角色状态")

    const withBp = applyCachePrefix(res.messages, res.cachePrefix)
    const userBlocks = withBp[1]!.content as Array<{ type: string; text: string; cacheControl?: boolean }>
    expect(userBlocks[0]).toEqual({ type: "text", text: "总大纲\n上下文：\n角色状态", cacheControl: true })
    expect(userBlocks[1]).toEqual({ type: "text", text: "\n\n任务指令：写第8章" })
  })

  it("已有 system 字符串消息时将 canon 块前置而不覆盖既有 system", () => {
    const cachePrefix = `${canon}\n\n章节细纲`
    const res = relocateCanonPoolToSystem(
      [
        { role: "system", content: "写手角色" },
        { role: "user", content: `${cachePrefix}\n指令` },
      ],
      cachePrefix,
      canon,
    )
    expect(res.messages).toHaveLength(2)
    expect(res.messages[0]!.content).toEqual([
      { type: "text", text: `${canon}\n`, cacheControl: true },
      { type: "text", text: "写手角色" },
    ])
  })

  it("未命中 canon 文本或删除后前缀不对齐时放弃搬迁、原样返回（绝不重复注入）", () => {
    const orig = [{ role: "user" as const, content: "总大纲\n上下文：\n角色状态\n指令" }]
    const res = relocateCanonPoolToSystem(orig, "总大纲\n上下文：\n角色状态", canon)
    expect(res.messages).toBe(orig)
    expect(res.cachePrefix).toBe("总大纲\n上下文：\n角色状态")
  })
})
