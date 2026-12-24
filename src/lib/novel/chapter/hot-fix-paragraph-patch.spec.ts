// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from "vitest"
import { logger } from "@/lib/utils"
import {
  HOT_FIX_PATCH_PROTOCOL_DIRECTIVE,
  applyHotFixParagraphPatches,
  looksLikeMalformedHotFixPatch,
  parseHotFixParagraphPatches,
} from "./hot-fix-paragraph-patch"

describe("parseHotFixParagraphPatches", () => {
  it("解析原始 JSON 数组与 ```json 代码块补丁", () => {
    const raw = JSON.stringify([
      { paragraph_index: 2, original_excerpt: "旧句", replacement: "新句", reason: "去AI腔" },
    ])
    expect(parseHotFixParagraphPatches(raw)).toEqual([
      { paragraph_index: 2, original_excerpt: "旧句", replacement: "新句", reason: "去AI腔" },
    ])

    const fenced = "```json\n" + raw + "\n```"
    expect(parseHotFixParagraphPatches(fenced)).toEqual([
      { paragraph_index: 2, original_excerpt: "旧句", replacement: "新句", reason: "去AI腔" },
    ])
    const prefixedFenced = "好的，以下是局部修改补丁：\n```json\n" + raw + "\n```\n已完成修改。"
    expect(parseHotFixParagraphPatches(prefixedFenced)).toEqual([
      { paragraph_index: 2, original_excerpt: "旧句", replacement: "新句", reason: "去AI腔" },
    ])
    const prefixedBare = "说明[注]如下：" + raw + " 以上。"
    expect(parseHotFixParagraphPatches(prefixedBare)).toEqual([
      { paragraph_index: 2, original_excerpt: "旧句", replacement: "新句", reason: "去AI腔" },
    ])
    expect(HOT_FIX_PATCH_PROTOCOL_DIRECTIVE).toContain("paragraph_index")
  })

  it("looksLikeMalformedHotFixPatch 识别截断/损坏补丁协议并放行正常小说正文", () => {
    expect(looksLikeMalformedHotFixPatch('[{"paragraph_index": 2, "original_excerpt": "未闭合')).toBe(true)
    expect(looksLikeMalformedHotFixPatch("好的：\n```json\n[{\"replacement\":\"新\"")).toBe(true)
    expect(looksLikeMalformedHotFixPatch('{"original_excerpt":"旧句"}')).toBe(true)
    expect(looksLikeMalformedHotFixPatch("   [{\"broken\":")).toBe(true)
    expect(looksLikeMalformedHotFixPatch("林渊推开旧屋木门，听见雨水顺着檐角滴落。")).toBe(false)
    expect(looksLikeMalformedHotFixPatch("   ")).toBe(false)
  })

  it("普通正文、空串、空数组、字段缺失或畸形 JSON 均返回 null 以安全回退全稿路径", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      expect(parseHotFixParagraphPatches("")).toBeNull()
      expect(parseHotFixParagraphPatches("林渊推开旧屋木门，听见雨水顺着檐角滴落。")).toBeNull()
      expect(parseHotFixParagraphPatches("[]")).toBeNull()
      expect(parseHotFixParagraphPatches('[{"original_excerpt": "   ", "replacement": "x"}]')).toBeNull()
      expect(parseHotFixParagraphPatches('[{"original_excerpt": "旧", "replacement": 123}]')).toBeNull()
      expect(parseHotFixParagraphPatches('[{"paragraph_index": -1, "original_excerpt": "旧", "replacement": "新"}]')).toBeNull()
      expect(parseHotFixParagraphPatches('[{"paragraph_index": 1.5, "original_excerpt": "旧", "replacement": "新"}]')).toBeNull()
      expect(parseHotFixParagraphPatches('[{"original_excerpt": "旧", "replacement": "新", "reason": 42}]')).toBeNull()
      expect(parseHotFixParagraphPatches('[{"original_excerpt": "未闭合')).toBeNull()
      expect(parseHotFixParagraphPatches('[{"broken": }]')).toBeNull()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe("applyHotFixParagraphPatches", () => {
  const ORIGINAL = [
    "第一段：雨夜静谧，林渊站在青石巷口。",
    "第二段：总而言之，这一切令人印象深刻，他推开了门。",
    "第三段：屋里只有一盏摇曳的油灯。",
    "第四段：墙角木箱落满灰尘，锁扣早已生锈。",
  ].join("\n\n")

  it("按 1-based paragraph_index 精准外科替换并逐字节保留未涉事段落与分隔符", () => {
    const res = applyHotFixParagraphPatches(ORIGINAL, [
      {
        paragraph_index: 2,
        original_excerpt: "总而言之，这一切令人印象深刻，他推开了门。",
        replacement: "他压低呼吸，抬手推开了虚掩的木门。",
        reason: "删除模板腔",
      },
    ])

    expect(res.applied).toBe(true)
    expect(res.appliedCount).toBe(1)
    expect(res.rejectedCount).toBe(0)
    const paras = res.content.split("\n\n")
    expect(paras).toHaveLength(4)
    expect(paras[0]).toBe("第一段：雨夜静谧，林渊站在青石巷口。")
    expect(paras[1]).toBe("第二段：他压低呼吸，抬手推开了虚掩的木门。")
    expect(paras[2]).toBe("第三段：屋里只有一盏摇曳的油灯。")
    expect(paras[3]).toBe("第四段：墙角木箱落满灰尘，锁扣早已生锈。")
  })

  it("支持省略 paragraph_index 的全文唯一匹配、多段补丁及保留 CRLF 分隔符与 $& 字面量", () => {
    const crlfOriginal = "甲段原样。\r\n\r\n乙段有旧词。\r\n丙段有另一旧词。"
    const res = applyHotFixParagraphPatches(crlfOriginal, [
      { original_excerpt: "旧词", replacement: "新词$&1" },
      { paragraph_index: 3, original_excerpt: "另一旧词", replacement: "精准词" },
    ])
    // 注意："旧词"同时出现在乙段和丙段 → 省略 paragraph_index 时跨段不唯一应拒绝！
    expect(res.applied).toBe(false)
    expect(res.content).toBe(crlfOriginal)
    expect(res.rejectedCount).toBe(1)

    const uniqueRes = applyHotFixParagraphPatches(crlfOriginal, [
      { original_excerpt: "乙段有旧词", replacement: "乙段有新词$&1" },
      { paragraph_index: 2, original_excerpt: "另一旧词", replacement: "精准词" }, // 兼容 0-based index=2 命中第3段
    ])
    expect(uniqueRes.applied).toBe(true)
    expect(uniqueRes.appliedCount).toBe(2)
    expect(uniqueRes.content).toBe("甲段原样。\r\n\r\n乙段有新词$&1。\r\n丙段有精准词。")
  })

  it("任一补丁缺失或同段歧义时原子整批拒绝，不产生半截损坏", () => {
    const dupPara = "第一段：正常。\n\n第二段：灯影晃动，灯影晃动不止。\n\n第三段：结尾。"
    const partialFail = applyHotFixParagraphPatches(dupPara, [
      { paragraph_index: 1, original_excerpt: "正常", replacement: "平静" },
      { paragraph_index: 2, original_excerpt: "不存在的句子", replacement: "替换" },
    ])
    expect(partialFail.applied).toBe(false)
    expect(partialFail.content).toBe(dupPara)
    expect(partialFail.appliedCount).toBe(0)
    expect(partialFail.rejectedCount).toBe(1)

    const ambiguousSamePara = applyHotFixParagraphPatches(dupPara, [
      { paragraph_index: 2, original_excerpt: "灯影晃动", replacement: "火光摇曳" },
    ])
    expect(ambiguousSamePara.applied).toBe(false)
    expect(ambiguousSamePara.content).toBe(dupPara)
    expect(ambiguousSamePara.reason).toContain("ambiguous_excerpt_in_paragraph_2")
  })
})
