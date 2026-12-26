// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { logger } from "@/lib/utils"

const ctxMocks = vi.hoisted(() => ({
  loadBookRulesReadOnly: vi.fn(),
  bookRulesToPromptFragment: vi.fn(),
  findChapterFileByNumber: vi.fn(),
  readFile: vi.fn(),
}))

vi.mock("@/lib/novel/canon", () => ({
  loadBookRulesReadOnly: ctxMocks.loadBookRulesReadOnly,
  bookRulesToPromptFragment: ctxMocks.bookRulesToPromptFragment,
}))
vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: ctxMocks.findChapterFileByNumber,
  }
})
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: ctxMocks.readFile,
  }
})

import {
  buildColdBlindReviewPackage,
  buildColdBlindReviewerHandoffPrompt,
  loadColdBlindReviewContext,
} from "./antigravity-acp-blind-handoff"

describe("antigravity-acp-blind-handoff", () => {
  it("严格剥离思维链、自夸摘要、改稿辩解与HTML注释，仅保留纯正文", () => {
    const raw = [
      "<thinking>这里先故意铺垫一下，其实后面要反转。</thinking>",
      "【写手思考】我觉得这段写得特别好，不要动。",
      "<!-- draft note -->",
      "夜雨敲打着青石屋檐，林砚按住了腰间旧刀。",
      "self-praise: brilliant pacing in paragraph 1",
      "之所以没改这一段，是因为读者肯定喜欢。",
      "“谁让你进来的？”她抬起头。",
      "<scratchpad>todo: check timeline</scratchpad>",
    ].join("\n")

    const pkg = buildColdBlindReviewPackage({
      chapterName: "第1章 夜雨",
      draftId: "draft-1",
      draftBody: raw,
      lang: "zh",
    })
    expect(pkg.strippedSignalsCount).toBeGreaterThanOrEqual(5)
    expect(pkg.pureDraftBody).toContain("夜雨敲打着青石屋檐，林砚按住了腰间旧刀。")
    expect(pkg.pureDraftBody).toContain("“谁让你进来的？”她抬起头。")
    expect(pkg.pureDraftBody).not.toContain("thinking")
    expect(pkg.pureDraftBody).not.toContain("scratchpad")
    expect(pkg.pureDraftBody).not.toContain("特别好")
    expect(pkg.pureDraftBody).not.toContain("之所以没改")
  })

  it("构造冷盲审净化包并确保零思维链、零 taskBrief/planBlueprint/prepareId、零写工具引用", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const pkg = buildColdBlindReviewPackage({
      chapterName: "第12章 夜审",
      draftId: "draft-12",
      draftBody: "<thought>内部推理</thought>\n【自评】满分\n风雪夜归人，推门见残灯。",
      previousChapterTailAnchor: "门闩悄然落下，窗外再无声息。",
      bookRulesSummary: "禁止现代俚语；主角保持克制。",
      lang: "zh",
    })
    const prompt = buildColdBlindReviewerHandoffPrompt(pkg, "zh", { attachedLocalMcp: true })
    expect(prompt).toContain("【冷盲审净化包 · 独立只读审校】")
    expect(prompt).toContain("风雪夜归人，推门见残灯。")
    expect(prompt).toContain("门闩悄然落下")
    expect(prompt).toContain("禁止现代俚语")
    expect(warnSpy).not.toHaveBeenCalled()

    // 脏数据（含蓝图/写工具标识）应触发运行时洁净告警
    const dirtyPrompt = buildColdBlindReviewerHandoffPrompt(
      {
        ...pkg,
        pureDraftBody: "inline taskBrief foo and chapter.write and prepareId p1",
      },
      "zh",
      { attachedLocalMcp: false },
    )
    expect(dirtyPrompt).toContain("chapter.write")
    expect(warnSpy).toHaveBeenCalledWith(
      "acp-blind-handoff",
      "cold blind-review prompt failed cleanliness check",
      expect.objectContaining({
        violations: expect.arrayContaining(["blueprint_or_brief", "write_tool_reference"]),
      }),
    )
    warnSpy.mockRestore()
  })

  it("attachedLocalMcp 为 true 时冷盲审提示词严格不超过 4096 UTF-8 字节", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const pkg = buildColdBlindReviewPackage({
      chapterName: "第99章 超长章节",
      draftId: "draft-99",
      draftBody: "长风破浪会有时，直挂云帆济沧海。".repeat(300),
      previousChapterTailAnchor: "前章尾帧锚点。",
      bookRulesSummary: "书规红线。",
      lang: "zh",
    })
    const prompt = buildColdBlindReviewerHandoffPrompt(pkg, "zh", { attachedLocalMcp: true })
    expect(new TextEncoder().encode(prompt).byteLength).toBeLessThanOrEqual(4096)
    expect(warnSpy).not.toHaveBeenCalled()

    const enPrompt = buildColdBlindReviewerHandoffPrompt(pkg, "en", { attachedLocalMcp: false })
    expect(enPrompt).toContain("[Cold Blind-Review Package | Read-Only Reviewer]")
    warnSpy.mockRestore()

    // Custom scoring redlines, empty chapter name, and long rules clipping
    const customPkg = buildColdBlindReviewPackage({
      chapterName: "   ",
      draftId: "   ",
      draftBody: "一段干净正文。",
      previousChapterTailAnchor: "",
      bookRulesSummary: "规则".repeat(300),
      scoringRedlines: ["自定义红线一", ""],
      lang: "en",
    })
    expect(customPkg.chapterName).toBe("Unnamed Draft")
    expect(customPkg.draftId).toBeUndefined()
    expect(customPkg.bookRulesSummary.length).toBeLessThanOrEqual(480)
    expect(customPkg.scoringRedlines).toEqual(["自定义红线一"])
  })

  it("loadColdBlindReviewContext 只读加载前章尾帧硬锚与书规要点并优雅降级", async () => {
    ctxMocks.loadBookRulesReadOnly.mockReset()
    ctxMocks.bookRulesToPromptFragment.mockReset()
    ctxMocks.findChapterFileByNumber.mockReset()
    ctxMocks.readFile.mockReset()

    expect(await loadColdBlindReviewContext("", "第5章")).toEqual({
      previousChapterTailAnchor: "",
      bookRulesSummary: "",
    })

    ctxMocks.loadBookRulesReadOnly.mockResolvedValueOnce({ loaded: true, rules: { version: "1.0" } })
    ctxMocks.bookRulesToPromptFragment.mockReturnValueOnce("禁止现代梗")
    ctxMocks.findChapterFileByNumber.mockResolvedValueOnce("C:/books/ch4.md")
    ctxMocks.readFile.mockResolvedValueOnce("<thinking>内部草稿</thinking>\n" + "前章正文".repeat(120) + "门闩落下。")
    const loaded = await loadColdBlindReviewContext("C:/books", "第5章 夜审")
    expect(loaded.bookRulesSummary).toBe("禁止现代梗")
    expect(loaded.previousChapterTailAnchor).toContain("门闩落下。")
    expect(loaded.previousChapterTailAnchor).not.toContain("thinking")
    expect(loaded.previousChapterTailAnchor.length).toBeLessThanOrEqual(320)

    ctxMocks.loadBookRulesReadOnly.mockRejectedValueOnce(new Error("rules err"))
    ctxMocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("idx err"))
    expect(await loadColdBlindReviewContext("C:/books", "第2章")).toEqual({
      previousChapterTailAnchor: "",
      bookRulesSummary: "",
    })

    // loaded=false & chapter 1 (no previous chapter) & prevPath=null branches
    ctxMocks.loadBookRulesReadOnly.mockResolvedValueOnce({ loaded: false, rules: null })
    expect(await loadColdBlindReviewContext("C:/books", "第1章 开篇")).toEqual({
      previousChapterTailAnchor: "",
      bookRulesSummary: "",
    })
    ctxMocks.loadBookRulesReadOnly.mockResolvedValueOnce({ loaded: true, rules: { version: "1.0" } })
    ctxMocks.bookRulesToPromptFragment.mockReturnValueOnce("")
    ctxMocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    expect(await loadColdBlindReviewContext("C:/books", "第3章")).toEqual({
      previousChapterTailAnchor: "",
      bookRulesSummary: "",
    })
    // Short previous chapter + English header without draftId/rules/anchor
    ctxMocks.loadBookRulesReadOnly.mockResolvedValueOnce({ loaded: false, rules: null })
    ctxMocks.findChapterFileByNumber.mockResolvedValueOnce("C:/books/ch2.md")
    ctxMocks.readFile.mockResolvedValueOnce("短尾帧。")
    const shortPrev = await loadColdBlindReviewContext("C:/books", "第3章")
    expect(shortPrev.previousChapterTailAnchor).toBe("短尾帧。")

    const bareEn = buildColdBlindReviewerHandoffPrompt(
      {
        chapterName: "Ch 3",
        pureDraftBody: "Pure line.",
        previousChapterTailAnchor: "",
        bookRulesSummary: "",
        scoringRedlines: ["Rule 1"],
        strippedSignalsCount: 0,
      },
      "en",
      { attachedLocalMcp: true },
    )
    expect(bareEn).toContain("Rule 1")
    expect(bareEn).not.toContain("Draft ID:")

    const zhEmptyName = buildColdBlindReviewPackage({
      chapterName: "   ",
      draftBody: "正文。",
      lang: "zh",
    })
    expect(zhEmptyName.chapterName).toBe("未命名草稿")

    const bareZh = buildColdBlindReviewerHandoffPrompt(
      {
        chapterName: "第3章",
        pureDraftBody: "干净正文。",
        previousChapterTailAnchor: "",
        bookRulesSummary: "",
        scoringRedlines: ["红线一"],
        strippedSignalsCount: 0,
      },
      "zh",
      { attachedLocalMcp: false },
    )
    expect(bareZh).not.toContain("草稿 ID")
    expect(bareZh).not.toContain("书规要点")
    expect(bareZh).not.toContain("- 前章尾帧硬锚：")

    const defaultLangPkg = buildColdBlindReviewPackage({
      chapterName: "ch1",
      draftBody: "正文",
      scoringRedlines: [],
    })
    expect(defaultLangPkg.scoringRedlines.length).toBeGreaterThan(0)
    expect(buildColdBlindReviewerHandoffPrompt(defaultLangPkg, "zh")).toContain("正文")

    ctxMocks.loadBookRulesReadOnly.mockResolvedValueOnce({ loaded: false, rules: null })
    expect(await loadColdBlindReviewContext("C:/books", "楔子")).toEqual({
      previousChapterTailAnchor: "",
      bookRulesSummary: "",
    })

    const hugeHeaderPkg = {
      ...defaultLangPkg,
      chapterName: "x".repeat(4200),
      pureDraftBody: "短正文",
    }
    expect(buildColdBlindReviewerHandoffPrompt(hugeHeaderPkg, "zh", { attachedLocalMcp: true })).toContain("短正文")
  })
})
