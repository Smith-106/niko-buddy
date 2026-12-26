// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  analyzeParagraphRhythm,
  analyzeTextHygieneAndMarkdownLeak,
} from "./paragraph-rhythm-gate"

describe("paragraph-rhythm-gate", () => {
  it("flags uniform long paragraphs as tofu block (ParaSD < 30 error) and low mean", () => {
    const p = "风吹过长街的青石板路，远处的灯笼在夜色里轻轻晃动，摊主收起最后几盏油灯，巷子尽头传来一阵缓慢的脚步声。".repeat(2)
    const body = [p, p, p, p, p].join("\n\n")
    const report = analyzeParagraphRhythm(body)
    expect(report.paragraphCount).toBe(5)
    expect(report.paraSd).toBe(0)
    expect(report.findings.some((f) => f.code === "para_sd_tofu_block" && f.severity === "error")).toBe(true)
  })

  it("flags ParaSD in [30, 35) warning and MinParaAvg < 45 warning on statistical sample", () => {
    const p1 = "甲".repeat(120)
    const p2 = "乙".repeat(60)
    const p3 = "丙".repeat(120)
    const p4 = "丁".repeat(120)
    const p5 = "戊".repeat(120)
    const sdWarn = analyzeParagraphRhythm([p1, p2, p3, p4, p5].join("\n\n"), {
      minParaSdError: 20,
      minParaSdWarn: 35,
    })
    expect(sdWarn.paraSd).toBeGreaterThanOrEqual(20)
    expect(sdWarn.paraSd).toBeLessThan(35)
    expect(sdWarn.findings.some((f) => f.code === "para_sd_low" && f.severity === "warning")).toBe(true)

    const shortParas = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? "短".repeat(10) : "长".repeat(75)))
    const avgWarn = analyzeParagraphRhythm(shortParas.join("\n\n"))
    expect(avgWarn.meanParaChars).toBeLessThan(45)
    expect(avgWarn.findings.some((f) => f.code === "min_para_avg_low")).toBe(true)
  })

  it("detects long non-dialogue paragraphs, consecutive short runs, and strict H11 first-3-Hanzi repeats", () => {
    const longNonDial = "雪".repeat(380)
    const longDial = `“${"话".repeat(380)}”`
    const body = [
      longDial,
      longNonDial,
      "他停。",
      "她看。",
      "风动。",
      "“林渊走”进了巷口，雨声沿着瓦檐慢慢滚落到石阶边缘。",
      "林渊走过石桥，顺手理了理被夜风吹乱的灰色衣摆。",
      "【林渊走】回客栈，在柜台前放下沉甸甸的铜灯笼。",
    ].join("\n\n")
    const report = analyzeParagraphRhythm(body)
    expect(report.maxNonDialogueParaChars).toBe(380)
    expect(report.findings.some((f) => f.code === "max_non_dialogue_exceeded")).toBe(true)
    expect(report.consecutiveShortRuns).toEqual([{ fromPara: 3, length: 3 }])
    expect(report.h11Violations).toEqual([
      { opening: "林渊走", count: 3, paragraphs: [6, 7, 8] },
    ])
    expect(report.findings.some((f) => f.code === "h11_opening_repeat")).toBe(true)
  })

  it("supports disabling the rhythm gate and handles empty input", () => {
    expect(analyzeParagraphRhythm("").paragraphCount).toBe(0)
    expect(analyzeParagraphRhythm("甲".repeat(400), { enabled: false }).findings).toEqual([])
  })

  it("detects UTF-8 BOM, CRLF on rawText, and Markdown leaks on stripped body", () => {
    const raw = "\uFEFF正文第一行\r\n第二行"
    const body = [
      "## 残留标题",
      "**加粗**内容",
      "- 列表项",
      "> 引用行",
      "| a | b |",
      "链接 [这里](https://example.com)",
      "```ts",
      "const x = 1",
    ].join("\n")
    const report = analyzeTextHygieneAndMarkdownLeak(raw, body)
    expect(report.hasBom).toBe(true)
    expect(report.hasCr).toBe(true)
    expect(report.markdownLeaks.map((h) => h.kind)).toEqual([
      "heading",
      "emphasis",
      "list",
      "blockquote",
      "table",
      "link",
      "code_fence",
    ])
    expect(report.findings.some((f) => f.code === "utf8_bom" && f.severity === "error")).toBe(true)
    expect(report.findings.some((f) => f.code === "non_lf_newline" && f.severity === "warning")).toBe(true)
    expect(report.findings.some((f) => f.code === "markdown_leak" && f.severity === "error")).toBe(true)

    const clean = analyzeTextHygieneAndMarkdownLeak("纯净正文\n第二段", "纯净正文\n第二段")
    expect(clean.hasBom).toBe(false)
    expect(clean.hasCr).toBe(false)
    expect(clean.markdownLeaks).toEqual([])
    expect(clean.findings).toEqual([])
  })
})
