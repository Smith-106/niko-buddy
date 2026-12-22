// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  analyzeInlineWritingHints,
  formatHintAsDraftNote,
  groupDiagnosticsByLine,
} from "./wiki-editor-gutter-helpers"

describe("wiki-editor-gutter-helpers", () => {
  it("空白或干净感官展示正文返回空诊断列表", () => {
    expect(analyzeInlineWritingHints("")).toEqual([])
    expect(analyzeInlineWritingHints("   \n\n  ")).toEqual([])

    const cleanText = [
      "# 第1章 雨夜",
      "",
      "　　冷风顺着窗缝钻进来，他把铜杯攥得发响，指节泛白。",
      "“你确定要走？”林默压低声音，眼尾却瞄向门口。",
      "“别无选择。”苏青把包袱甩上肩头。",
    ].join("\n")

    expect(analyzeInlineWritingHints(cleanText)).toEqual([])
  })

  it("识别中文 Show / Tell 抽象情绪与告知词，偏移量与行号 100% 精确", () => {
    const text = [
      "第一行正常描写，夜风微凉。",
      "他感到非常愤怒，心里十分悲伤，忍不住觉得这里显得格外冷清。",
    ].join("\n")

    const hints = analyzeInlineWritingHints(text)
    const showTell = hints.filter((h) => h.kind === "show-tell")
    expect(showTell.length).toBeGreaterThanOrEqual(4)
    expect(showTell.map((h) => h.excerpt)).toEqual(
      expect.arrayContaining(["感到非常愤怒", "心里十分悲伤", "忍不住觉得", "显得格外冷清"]),
    )
    for (const h of showTell) {
      expect(h.line).toBe(2)
      expect(text.slice(h.startOffset, h.endOffset)).toBe(h.excerpt)
    }
  })

  it("识别英文过滤词 felt very / realized that / seemed to be 及连续弱过滤词", () => {
    const text =
      "She felt very nervous and realized that the witness seemed to be hiding something.\nHe noticed that the clock stopped and decided that it was late."

    const hints = analyzeInlineWritingHints(text)
    const showTell = hints.filter((h) => h.kind === "show-tell")
    expect(showTell.map((h) => h.excerpt)).toEqual(
      expect.arrayContaining(["felt very nervous", "realized that", "seemed to be", "decided that"]),
    )
    for (const h of showTell) {
      expect(text.slice(h.startOffset, h.endOffset)).toBe(h.excerpt)
    }
  })

  it("识别同段人称视角切换（但不对“我看见他”误报）", () => {
    const safeFirstPerson = "我看着他推开木门，风雪立刻扑到他肩上。"
    expect(analyzeInlineWritingHints(safeFirstPerson)).toEqual([])

    const povSlip = "我推开铁门走进去。他心里暗暗吃惊，觉得自己算漏了这一步。"
    const hints = analyzeInlineWritingHints(povSlip)
    expect(hints.some((h) => h.kind === "voice")).toBe(true)
  })

  it("识别古今语域冲突与人物自称口吻冲突", () => {
    const clashText = "本座催动灵力走出宗门，顺手拿出手机连上WiFi。\n“老夫一生行事何须解释，咱先溜为敬。”"
    const hints = analyzeInlineWritingHints(clashText)
    const voiceHints = hints.filter((h) => h.kind === "voice")
    expect(voiceHints.length).toBeGreaterThanOrEqual(2)
    expect(voiceHints.some((h) => h.excerpt === "手机")).toBe(true)
    expect(voiceHints.some((h) => h.excerpt === "咱")).toBe(true)
  })

  it("识别连续无标签对白稀疏与引号风格混用", () => {
    const text = [
      "“第一句毫无动作提示。”",
      "“第二句也没有提示。”",
      "“第三句依旧缺少说话人。”",
      "「这里突然切成了直角引号。」",
    ].join("\n")

    const hints = analyzeInlineWritingHints(text)
    const voiceHints = hints.filter((h) => h.kind === "voice")
    expect(voiceHints.length).toBeGreaterThanOrEqual(2)
    expect(voiceHints.some((h) => h.line === 3 && h.message.includes("对话标签稀疏"))).toBe(true)
    expect(voiceHints.some((h) => h.line === 4 && h.message.includes("引号风格混用"))).toBe(true)
  })

  it("groupDiagnosticsByLine 与 formatHintAsDraftNote 正确聚合与格式化建议笔记", () => {
    const hints = analyzeInlineWritingHints("他感到非常愤怒。\n我站在门口。她心里十分悲伤，暗暗觉得不妥。")
    const grouped = groupDiagnosticsByLine(hints)
    expect(grouped.get(1)?.length).toBe(1)
    expect(grouped.get(2)?.length).toBeGreaterThanOrEqual(2)

    const note = formatHintAsDraftNote(hints[0]!)
    expect(note).toContain("[L1 · Show/Tell]")
    expect(note).toContain("感到非常愤怒")
  })

  it("覆盖 CRLF 换行、英文同段视角切换、直角引号多于弯引号混用与 voice 类型笔记格式化", () => {
    const crlfEnPov = "I walked into the dim hallway. He thought about turning back.\r\n「第一句直角引号。」\r\n「第二句直角引号。」\r\n“第三句混入弯引号。”"
    const hints = analyzeInlineWritingHints(crlfEnPov)
    const enPov = hints.find((h) => h.id.includes("en-pov-shift"))
    expect(enPov).toBeDefined()
    expect(enPov?.kind).toBe("voice")

    const mixedQuote = hints.find((h) => h.id.includes("mixed-quotes"))
    expect(mixedQuote).toBeDefined()
    expect(mixedQuote?.line).toBe(4)
    expect(mixedQuote?.excerpt).toBe("“第三句混入弯引号。”")

    const voiceNote = formatHintAsDraftNote(enPov!)
    expect(voiceNote).toContain("[L1 · ")
    expect(voiceNote).not.toContain("Show/Tell")
  })
})
