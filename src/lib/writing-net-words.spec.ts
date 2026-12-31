// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  computeChapterGoalProgress,
  getDailyNetWords,
  recordTypingDelta,
} from "./writing-net-words"

const STORAGE_KEY = "niko-buddy-writing-net-words-v1"

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("writing-net-words", () => {
  it("tracks manual typed additions and deletions accurately while ignoring whitespace", () => {
    const projectPath = "D:/novels/book-alpha"
    const date = "2026-12-30"

    const first = recordTypingDelta({
      projectPath,
      previousText: "",
      nextText: "林渊推开石门，　\n寒风扑面。",
      date,
    })
    // 非空白字符共 12 字
    expect(first.typedAddedChars).toBe(12)
    expect(first.deletedChars).toBe(0)
    expect(first.netWords).toBe(12)

    // 仅增加空格与换行不产生字数变化
    const whitespaceOnly = recordTypingDelta({
      projectPath,
      previousText: "林渊推开石门，　\n寒风扑面。",
      nextText: "林渊推开石门，   \n\n  寒风扑面。",
      date,
    })
    expect(whitespaceOnly.netWords).toBe(12)

    // 删掉 3 个非空白字符（"风扑面"）
    const afterDelete = recordTypingDelta({
      projectPath,
      previousText: "林渊推开石门，寒风扑面。",
      nextText: "林渊推开石门，寒。",
      date,
    })
    expect(afterDelete.typedAddedChars).toBe(12)
    expect(afterDelete.deletedChars).toBe(3)
    expect(afterDelete.netWords).toBe(9)

    // 继续删到低于当日手打新增，净增如实反映为负值
    const negativeNet = recordTypingDelta({
      projectPath,
      previousText: "一二三四五六七八九十",
      nextText: "",
      date,
    })
    expect(negativeNet.deletedChars).toBe(13)
    expect(negativeNet.netWords).toBe(-1)
  })

  it("excludes explicit paste and oversized single-shot bursts from manual net words", () => {
    const projectPath = "D:/novels/book-alpha"
    const date = "2026-12-30"

    // 显式粘贴 15 字不计入 netWords
    const pasted = recordTypingDelta({
      projectPath,
      previousText: "",
      nextText: "这是一段从外部复制进来的测试文本。",
      date,
      isPaste: true,
    })
    expect(pasted.typedAddedChars).toBe(0)
    expect(pasted.pastedChars).toBe(17)
    expect(pasted.netWords).toBe(0)

    // 超出单次手打阈值（默认 80 字）的大段注入同样识别为粘贴
    const bigBlock = "剑".repeat(120)
    const burst = recordTypingDelta({
      projectPath,
      previousText: "",
      nextText: bigBlock,
      date,
    })
    expect(burst.typedAddedChars).toBe(0)
    expect(burst.pastedChars).toBe(137)
    expect(burst.netWords).toBe(0)

    // 正常手打 6 字仍准确计入
    const manual = recordTypingDelta({
      projectPath,
      previousText: bigBlock,
      nextText: `${bigBlock}风声鹤唳。`,
      date,
    })
    expect(manual.typedAddedChars).toBe(5)
    expect(manual.netWords).toBe(5)
  })

  it("isolates records by normalized projectPath and YYYY-MM-DD date", () => {
    recordTypingDelta({
      projectPath: "C:\\Novels\\BookA\\",
      previousText: "",
      nextText: "第一本书十个字的内容",
      date: "2026-12-29",
    })
    recordTypingDelta({
      projectPath: "c:/Novels/BookA",
      previousText: "",
      nextText: "第二天新写六字",
      date: "2026-12-30",
    })
    recordTypingDelta({
      projectPath: "C:/Novels/BookB",
      previousText: "",
      nextText: "另一本书",
      date: "2026-12-30",
    })

    expect(getDailyNetWords("C:/Novels/BookA", "2026-12-29").netWords).toBe(10)
    expect(getDailyNetWords("C:\\Novels\\BookA\\", "2026-12-30").netWords).toBe(7)
    expect(getDailyNetWords("C:/Novels/BookB", "2026-12-30").netWords).toBe(4)
    expect(getDailyNetWords("C:/Novels/BookB", "2026-12-29").netWords).toBe(0)
    expect(getDailyNetWords("   ", "2026-12-30").netWords).toBe(0)
  })

  it("prunes stale day buckets beyond 60 days and warns on corrupt storage", () => {
    const projectPath = "D:/novels/long-runner"
    for (let i = 1; i <= 65; i += 1) {
      const month = i <= 31 ? "01" : i <= 59 ? "02" : "03"
      const dayNum = i <= 31 ? i : i <= 59 ? i - 31 : i - 59
      const dateKey = `2026-${month}-${String(dayNum).padStart(2, "0")}`
      recordTypingDelta({
        projectPath,
        previousText: "",
        nextText: "字",
        date: dateKey,
      })
    }

    // 最早的 5 天应被裁剪，最新日期保留
    expect(getDailyNetWords(projectPath, "2026-01-01").netWords).toBe(0)
    expect(getDailyNetWords(projectPath, "2026-03-06").netWords).toBe(1)

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    localStorage.setItem(STORAGE_KEY, "{broken")
    expect(getDailyNetWords(projectPath, "2026-03-06").netWords).toBe(0)
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it("computes chapter goal progress with bounds and default 3000 target", () => {
    const mid = computeChapterGoalProgress(1500, 3000)
    expect(mid).toEqual({
      currentWords: 1500,
      targetChars: 3000,
      remainingWords: 1500,
      overTargetWords: 0,
      percent: 50,
      reached: false,
    })

    const over = computeChapterGoalProgress(3600, 3000)
    expect(over).toEqual({
      currentWords: 3600,
      targetChars: 3000,
      remainingWords: 0,
      overTargetWords: 600,
      percent: 100,
      reached: true,
    })

    const fallback = computeChapterGoalProgress(-20, 0)
    expect(fallback.currentWords).toBe(0)
    expect(fallback.targetChars).toBe(3000)
    expect(fallback.percent).toBe(0)
    expect(fallback.reached).toBe(false)
  })

  it("#209-4: guards deletion branch with burstLimit and isPaste so undo-paste or chapter switch never plunges netWords negative", () => {
    const projectPath = "D:/novels/burst-delete-guard"
    const date = "2026-12-30"

    // 先手打 20 字
    const typed = recordTypingDelta({
      projectPath,
      previousText: "",
      nextText: "林渊踏入青石古道，袖中长剑微鸣不止。",
      date,
    })
    expect(typed.netWords).toBe(18)

    // 粘贴 500 字后再撤销（单次删减 500 字 > 默认 burstLimit 80）：不应把 netWords 砸成 -482
    const pastedBlock = "剑".repeat(500)
    recordTypingDelta({
      projectPath,
      previousText: "林渊踏入青石古道，袖中长剑微鸣不止。",
      nextText: `林渊踏入青石古道，袖中长剑微鸣不止。${pastedBlock}`,
      date,
      isPaste: true,
    })
    const afterUndoPaste = recordTypingDelta({
      projectPath,
      previousText: `林渊踏入青石古道，袖中长剑微鸣不止。${pastedBlock}`,
      nextText: "林渊踏入青石古道，袖中长剑微鸣不止。",
      date,
    })
    expect(afterUndoPaste.deletedChars).toBe(0)
    expect(afterUndoPaste.netWords).toBe(18)

    // 显式 isPaste 覆盖删短块同样不扣减手打净增
    const afterPasteOverwriteShrink = recordTypingDelta({
      projectPath,
      previousText: "林渊踏入青石古道，袖中长剑微鸣不止。",
      nextText: "短替换",
      date,
      isPaste: true,
    })
    expect(afterPasteOverwriteShrink.deletedChars).toBe(0)
    expect(afterPasteOverwriteShrink.netWords).toBe(18)

    // 正常小幅手删（<= burstLimit）仍如实扣减
    const afterSmallDelete = recordTypingDelta({
      projectPath,
      previousText: "林渊踏入青石古道，袖中长剑微鸣不止。",
      nextText: "林渊踏入青石古道，袖中长剑。",
      date,
    })
    expect(afterSmallDelete.deletedChars).toBe(4)
    expect(afterSmallDelete.netWords).toBe(14)
  })
})
