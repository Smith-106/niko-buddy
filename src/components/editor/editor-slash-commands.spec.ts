import { describe, expect, it } from "vitest"
import {
  EDITOR_SLASH_COMMANDS,
  applySlashCommandInsert,
  buildParagraphSelectionAfterSlashStrip,
  detectActiveSlashTrigger,
  filterSlashCommands,
} from "./editor-slash-commands"

describe("editor-slash-commands", () => {
  it("在行首或空白后精确识别 / 触发区间，拒绝 URL/路径/未闭合双链", () => {
    expect(detectActiveSlashTrigger("/", 1)).toEqual({ start: 0, end: 1, query: "" })
    expect(detectActiveSlashTrigger("第一段\n/sc", 7)).toEqual({ start: 4, end: 7, query: "sc" })
    expect(detectActiveSlashTrigger("前面文字 /伏笔", 8)).toEqual({ start: 5, end: 8, query: "伏笔" })
    expect(detectActiveSlashTrigger("[[林渊]] /scene", 13)).toEqual({ start: 7, end: 13, query: "scene" })

    // 边界拒绝场景
    expect(detectActiveSlashTrigger("", 0)).toBeNull()
    expect(detectActiveSlashTrigger("abc", 99)).toBeNull()
    expect(detectActiveSlashTrigger("https://example.com", 8)).toBeNull()
    expect(detectActiveSlashTrigger("a/b", 3)).toBeNull()
    expect(detectActiveSlashTrigger("[[角色/林", 7)).toBeNull()
    expect(detectActiveSlashTrigger("/scene 后续", 9)).toBeNull()
    expect(detectActiveSlashTrigger(`/${"a".repeat(40)}`, 41)).toBeNull()
  })

  it("支持按中英文关键词过滤，且在禁用 AI 时隐藏 AI 动作命令", () => {
    const allWithAi = filterSlashCommands("", { allowAiActions: true })
    expect(allWithAi.length).toBe(EDITOR_SLASH_COMMANDS.length)

    const noAi = filterSlashCommands("", { allowAiActions: false })
    expect(noAi.every((c) => c.category !== "ai")).toBe(true)

    expect(filterSlashCommands("伏笔", { allowAiActions: false }).map((c) => c.id)).toEqual(["foreshadow"])
    expect(filterSlashCommands("polish", { allowAiActions: true }).map((c) => c.id)).toEqual(["polish"])
    expect(filterSlashCommands("polish", { allowAiActions: false })).toEqual([])
  })

  it("applySlashCommandInsert 替换触发区间并返回准确光标位置", () => {
    const trigger = detectActiveSlashTrigger("前缀 /dialogue 后缀", 12)!
    const dialogueCmd = EDITOR_SLASH_COMMANDS.find((c) => c.id === "dialogue")!
    const { nextText, nextCaret } = applySlashCommandInsert("前缀 /dialogue 后缀", trigger, dialogueCmd)
    expect(nextText).toBe("前缀 「」\n\n「」 后缀")
    expect(nextCaret).toBe(4)

    // 无 snippet 的命令安全退化为空串
    const polishCmd = EDITOR_SLASH_COMMANDS.find((c) => c.id === "polish")!
    const emptyInsert = applySlashCommandInsert("/polish", { start: 0, end: 7, query: "polish" }, polishCmd)
    expect(emptyInsert).toEqual({ nextText: "", nextCaret: 0 })
  })

  it("buildParagraphSelectionAfterSlashStrip 清除触发串并提取所在段落或前一段正文", () => {
    const text1 = "第一段正文。\n\n第二段准备润色 /polish"
    const t1 = detectActiveSlashTrigger(text1, text1.length)!
    const r1 = buildParagraphSelectionAfterSlashStrip(text1, t1)
    expect(r1.strippedText).toBe("第一段正文。\n\n第二段准备润色 ")
    expect(r1.selection?.text).toBe("第二段准备润色 ")

    // 独立空行触发 -> 回退到前一段非空正文
    const text2 = "上一段正文。\n\n/deai"
    const t2 = detectActiveSlashTrigger(text2, text2.length)!
    const r2 = buildParagraphSelectionAfterSlashStrip(text2, t2)
    expect(r2.selection?.text).toBe("上一段正文。")

    // 前面全是空白但后面有正文
    const text3 = "/polish\n\n后段正文"
    const t3 = detectActiveSlashTrigger(text3, 7)!
    const r3 = buildParagraphSelectionAfterSlashStrip(text3, t3)
    expect(r3.selection?.text).toBe("后段正文")

    // 空文档仅触发串 -> selection 为 null
    const text4 = "/polish"
    const t4 = detectActiveSlashTrigger(text4, 7)!
    expect(buildParagraphSelectionAfterSlashStrip(text4, t4)).toEqual({
      strippedText: "",
      selection: null,
    })

    // 仅空白与换行 -> selection 为 null
    const text5 = "   \n\n/polish"
    const t5 = detectActiveSlashTrigger(text5, text5.length)!
    expect(buildParagraphSelectionAfterSlashStrip(text5, t5).selection).toBeNull()
  })
})
