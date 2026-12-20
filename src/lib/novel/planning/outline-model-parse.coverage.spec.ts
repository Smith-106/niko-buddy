// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"

const fmOverride = vi.hoisted(() => ({
  next: null as { frontmatter: Record<string, unknown> | null; body: string } | null,
}))

vi.mock("@/lib/frontmatter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/frontmatter")>()
  return {
    ...actual,
    parseFrontmatter: (raw: string) => {
      if (fmOverride.next) {
        const val = fmOverride.next
        fmOverride.next = null
        return val
      }
      return actual.parseFrontmatter(raw)
    },
  }
})

import { parseOutlineMarkdownToModel } from "./outline-model-parse"

describe("outline-model-parse (Wave 30 branch coverage)", () => {
  it("readStructuredLiteraryContract 覆盖 JSON 字符串合法/损坏/非对象字符串与 inline outline_model literaryContract", () => {
    // 1) 合法 JSON 字符串 (L262/L264 true/L273)
    const validJsonMd = [
      "---",
      "type: outline",
      "volume: 1",
      "chapter: 1",
      "title: 雾港初见",
      'literary_contract: \'{"conflict":"正面交锋","hook":"门后异响"}\'',
      "---",
      "# 第1章 雾港初见",
    ].join("\n")
    const rValid = parseOutlineMarkdownToModel(validJsonMd)
    expect(rValid.model.volumes[0]?.chapters[0]?.literaryContract).toMatchObject({
      conflict: "正面交锋",
      hook: "门后异响",
    })

    // 2) 以 '{' 开头但 JSON.parse 抛错，回退读取顶层字段 (L264 true + catch)
    const badJsonMd = [
      "---",
      "type: outline",
      "volume: 1",
      "chapter: 2",
      "title: 损坏契约",
      'literary_contract: "{not-valid-json"',
      "conflict: 回退冲突",
      "hook: 回退钩子",
      "---",
      "# 第2章 损坏契约",
    ].join("\n")
    const rBad = parseOutlineMarkdownToModel(badJsonMd)
    expect(rBad.model.volumes[0]?.chapters[0]?.literaryContract).toMatchObject({
      conflict: "回退冲突",
      hook: "回退钩子",
    })

    // 3) 非 '{' 开头字符串 (L264 false)
    const plainStrMd = [
      "---",
      "type: outline",
      "volume: 1",
      "chapter: 3",
      "title: 普通字符串契约",
      "literary_contract: plain-text",
      "---",
      "# 第3章 普通字符串契约",
    ].join("\n")
    const rPlain = parseOutlineMarkdownToModel(plainStrMd)
    expect(rPlain.model.volumes[0]?.chapters[0]?.literaryContract).toBeUndefined()

    // 4) inline frontmatter outline_model 含 literaryContract (L911)
    fmOverride.next = {
      frontmatter: {
        outline_updated_at: "2026-12-08",
        outline_model: {
          volumes: [
            {
              number: 1,
              title: "第一卷",
              chapters: [
                {
                  chapter: 1,
                  title: "内联章",
                  literaryContract: { conflict: "内联冲突", hook: "内联钩子" },
                },
              ],
            },
          ],
        },
      },
      body: "",
    }
    const rInline = parseOutlineMarkdownToModel("---\n---\n")
    expect(rInline.source).toBe("frontmatter")
    expect(rInline.model.volumes[0]?.chapters[0]?.literaryContract).toMatchObject({
      conflict: "内联冲突",
      hook: "内联钩子",
    })
  })

  it("覆盖卷级弧线小节、列表去重、空契约小节、首写 hook/thrillBeat/payoff 初始化与伏笔 payoff 去重", () => {
    const md = [
      "# 第一卷 雾港暗流",
      "## 弧线",
      "主线调查旧案",
      "",
      "## 第1章 首写钩子与空节",
      "### 核心冲突",
      "",
      "### 钩子契约",
      "",
      "### 爽点节拍",
      "",
      "### 兑现点",
      "",
      "### 钩子契约",
      "钟楼深夜停摆",
      "### 钩子契约",
      "铁门渗出寒雾",
      "### 场景",
      "- 青石码头",
      "- 青石码头",
      "- 旧仓库",
      "### 伏笔",
      "- 回收 FS-01 与重复 FS-01",
      "",
      "## 第2章 首写爽点节拍",
      "### 爽点节拍",
      "当众反杀反转",
      "",
      "## 第3章 首写兑现点",
      "### 兑现点",
      "揭开青铜钥匙秘密",
    ].join("\n")

    const parsed = parseOutlineMarkdownToModel(md, { updatedAt: "2026-12-08" })
    const vol = parsed.model.volumes[0]
    expect(vol?.arc).toContain("主线调查旧案")

    const ch1 = vol?.chapters.find((c) => c.chapter === 1)
    expect(ch1?.prose.scenes).toEqual(["青石码头", "旧仓库"])
    expect(ch1?.foreshadow.payoff).toEqual(["FS-01"])
    expect(ch1?.literaryContract?.hook).toContain("钟楼深夜停摆")
    expect(ch1?.literaryContract?.hook).toContain("铁门渗出寒雾")

    const ch2 = vol?.chapters.find((c) => c.chapter === 2)
    expect(ch2?.literaryContract?.thrillBeat).toBe("当众反杀反转")

    const ch3 = vol?.chapters.find((c) => c.chapter === 3)
    expect(ch3?.literaryContract?.payoff).toBe("揭开青铜钥匙秘密")
  })
})
