// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  buildEntityMatcherIndex,
  findEntityMatchAtOffset,
  type EntityMatcherEntry,
} from "./editor-entity-matcher"

describe("editor-entity-matcher (零 wikilink 最长匹配 Trie)", () => {
  it("前缀重叠时严格优先最长匹配", () => {
    const entries: EntityMatcherEntry[] = [
      { canonicalName: "萧炎", kind: "character" },
      { canonicalName: "萧炎长老", kind: "character" },
      { canonicalName: "长老", kind: "character" },
    ]
    const index = buildEntityMatcherIndex(entries)
    const text = "大殿内萧炎长老缓缓起身。"
    // "萧" 在索引 3，"炎"=4，"长"=5，"老"=6
    for (const offset of [3, 4, 5, 6]) {
      const hit = findEntityMatchAtOffset(index, text, offset)
      expect(hit).not.toBeNull()
      expect(hit?.matchedText).toBe("萧炎长老")
      expect(hit?.canonicalName).toBe("萧炎长老")
      expect(hit?.start).toBe(3)
      expect(hit?.end).toBe(7)
      expect(hit?.viaAlias).toBe(false)
    }
    // 紧邻非实体字 "内"(2) 与 "缓"(7) 在严格覆盖模式下不命中
    expect(findEntityMatchAtOffset(index, text, 2)).toBeNull()
    expect(findEntityMatchAtOffset(index, text, 7)).toBeNull()
  })

  it("等长重叠词条按起点靠左优先，并支持别名归一映射", () => {
    const index = buildEntityMatcherIndex([
      { canonicalName: "李白", kind: "character", aliases: ["青莲居士", "太白"] },
      { canonicalName: "白衣", kind: "item" },
    ])

    // "李"(0) "白"(1) "衣"(2) — 偏移 1 同时被 [0,2) 李白 与 [1,3) 白衣 覆盖，优先靠左
    const overlapText = "李白衣袂飘飘"
    expect(findEntityMatchAtOffset(index, overlapText, 1)?.canonicalName).toBe("李白")
    expect(findEntityMatchAtOffset(index, overlapText, 2)?.canonicalName).toBe("白衣")

    // 别名命中
    const aliasText = "坊间盛传青莲居士曾留诗于此。"
    const aliasHit = findEntityMatchAtOffset(index, aliasText, 5)
    expect(aliasHit).toEqual({
      matchedText: "青莲居士",
      canonicalName: "李白",
      kind: "character",
      kinds: ["character"],
      start: 4,
      end: 8,
      viaAlias: true,
    })
  })

  it("同名冲突时主名优先于别称，且同规范名跨类别自动合并 kinds", () => {
    const index = buildEntityMatcherIndex([
      { canonicalName: "青锋剑", kind: "item", aliases: ["青锋"] },
      { canonicalName: "青锋", kind: "character" },
      { canonicalName: "青锋剑", kind: "character" },
    ])

    // "青锋" 既是青锋剑的别称，又是独立角色主名 -> 主名优先
    const hitPrimary = findEntityMatchAtOffset(index, "青锋步入庭院", 0)
    expect(hitPrimary?.canonicalName).toBe("青锋")
    expect(hitPrimary?.viaAlias).toBe(false)
    expect(hitPrimary?.kind).toBe("character")

    // "青锋剑" 同时注册了 item 与 character -> 合并类别且 character 为主类
    const hitMerged = findEntityMatchAtOffset(index, "他抽出青锋剑迎敌", 4)
    expect(hitMerged?.canonicalName).toBe("青锋剑")
    expect(hitMerged?.kind).toBe("character")
    expect(hitMerged?.kinds).toEqual(["character", "item"])
  })

  it("过滤空词与默认单字噪声，并支持显式 allowSingleChar / minLength", () => {
    const defaultIndex = buildEntityMatcherIndex([
      { canonicalName: "   ", kind: "character" },
      { canonicalName: "林", kind: "character", aliases: ["玄", "林玄"] },
    ])
    expect(defaultIndex.size).toBe(1)
    expect(findEntityMatchAtOffset(defaultIndex, "林中有人", 0)).toBeNull()
    expect(findEntityMatchAtOffset(defaultIndex, "林玄走了进来", 0)?.canonicalName).toBe("林")

    const singleCharIndex = buildEntityMatcherIndex(
      [{ canonicalName: "剑", kind: "item" }],
      { allowSingleChar: true },
    )
    expect(findEntityMatchAtOffset(singleCharIndex, "拔剑出鞘", 1)?.canonicalName).toBe("剑")
  })

  it("正确区分 Alt+Hover 严格覆盖与 F12 紧贴词尾边界，并校验越界偏移", () => {
    const index = buildEntityMatcherIndex([{ canonicalName: "林玄", kind: "character" }])
    const text = "林玄转身离去"

    // 越界与非有限偏移安全返回 null
    expect(findEntityMatchAtOffset(index, text, -1)).toBeNull()
    expect(findEntityMatchAtOffset(index, text, 99)).toBeNull()
    expect(findEntityMatchAtOffset(index, text, Number.NaN)).toBeNull()
    expect(findEntityMatchAtOffset(index, "", 0)).toBeNull()

    // 偏移 2 位于 "林玄|转" 紧贴词尾
    expect(findEntityMatchAtOffset(index, text, 2)).toBeNull()
    expect(
      findEntityMatchAtOffset(index, text, 2, { includeTrailingBoundary: true })?.canonicalName,
    ).toBe("林玄")

    // 光标处于整段文本末尾（offset === text.length）
    const endOnly = "林玄"
    expect(findEntityMatchAtOffset(index, endOnly, 2)).toBeNull()
    expect(
      findEntityMatchAtOffset(index, endOnly, 2, { includeTrailingBoundary: true })?.canonicalName,
    ).toBe("林玄")
  })

  it("英文词条大小写不敏感且遵守 ASCII 单词边界，避免子串误报", () => {
    const index = buildEntityMatcherIndex([
      { canonicalName: "Nova", kind: "character", aliases: ["AI"] },
    ])

    expect(findEntityMatchAtOffset(index, "She said hello.", 5)).toBeNull()
    const hitAlias = findEntityMatchAtOffset(index, "The ai core awakened.", 5)
    expect(hitAlias?.canonicalName).toBe("Nova")
    expect(hitAlias?.viaAlias).toBe(true)

    const hitName = findEntityMatchAtOffset(index, "NOVA smiled.", 2)
    expect(hitName?.canonicalName).toBe("Nova")
    expect(hitName?.matchedText).toBe("NOVA")
    expect(hitName?.viaAlias).toBe(false)
  })

  it("万字正文与大规模实体词表下偏移查询稳定 < 2ms", () => {
    const entries: EntityMatcherEntry[] = []
    for (let i = 0; i < 400; i += 1) {
      entries.push({
        canonicalName: `角色甲乙${i}`,
        kind: i % 2 === 0 ? "character" : "item",
        aliases: [`别称丙丁${i}`, `旧号戊己${i}`],
      })
    }
    entries.push({ canonicalName: "林玄长老", kind: "character", aliases: ["林玄"] })

    const index = buildEntityMatcherIndex(entries)
    const filler = "山风掠过青石板路，远方灯火明灭不定。".repeat(550)
    const targetOffset = filler.length + 2
    const longText = `${filler}林玄长老静立阶前。${filler}`

    const startMs = performance.now()
    for (let i = 0; i < 100; i += 1) {
      const hit = findEntityMatchAtOffset(index, longText, targetOffset)
      expect(hit?.canonicalName).toBe("林玄长老")
    }
    const avgMs = (performance.now() - startMs) / 100
    expect(avgMs).toBeLessThan(2)
  })
})
