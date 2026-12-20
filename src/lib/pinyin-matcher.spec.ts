import { describe, expect, it } from "vitest"
import { filterByPinyin, type PinyinSearchCandidate } from "./pinyin-matcher"

describe("filterByPinyin", () => {
  const candidates: PinyinSearchCandidate[] = [
    { id: "1", label: "章节标题", aliases: ["ch-title"], keywords: ["header"] },
    { id: "2", label: "伏笔埋设", aliases: ["plant"], keywords: ["线索回收"] },
    { id: "3", label: "设定对照表格", aliases: ["matrix"], keywords: ["gfm"] },
    { id: "4", label: "   " },
  ]

  it("覆盖空查询、空白候选项、精确/前缀/子串与 limit 钳位", () => {
    const all = filterByPinyin(candidates, "   ", 10)
    expect(all).toHaveLength(4)
    expect(all[0]?.matchSource).toBe("exact")

    const exact = filterByPinyin(candidates, "章节标题", 5)
    expect(exact[0]?.item.id).toBe("1")
    expect(exact[0]?.score).toBe(120)

    const prefix = filterByPinyin(candidates, "章节", 5)
    expect(prefix[0]?.matchSource).toBe("prefix")

    const sub = filterByPinyin(candidates, "对照", 5)
    expect(sub[0]?.item.id).toBe("3")
    expect(sub[0]?.matchSource).toBe("substring")

    const clamped = filterByPinyin(candidates, "设", 0)
    expect(clamped).toHaveLength(1)
  })

  it("覆盖 native pinyinMatch、首字母前缀/子串、全拼子串与别名加权", () => {
    // 首位拼音匹配（spanBonus=12）
    const firstPinyin = filterByPinyin(candidates, "fubi", 5)
    expect(firstPinyin[0]?.item.id).toBe("2")
    expect(firstPinyin[0]?.matchSource).toBe("pinyin")

    // 非首位拼音子串匹配（命中 fullPinyin.indexOf）
    const midFull = filterByPinyin(candidates, "angj", 5)
    expect(midFull.some((r) => r.item.id === "1")).toBe(true)

    // 首字母开头匹配与非开头匹配
    const initStart = filterByPinyin(candidates, "zjbt", 5)
    expect(initStart[0]?.item.id).toBe("1")
    const initMid = filterByPinyin(candidates, "bms", 5)
    expect(initMid.some((r) => r.item.id === "2")).toBe(true)

    // 别名与关键词命中
    const byAlias = filterByPinyin(candidates, "ch-title", 5)
    expect(byAlias[0]?.item.id).toBe("1")
    expect(byAlias[0]?.matchSource).toBe("alias")
    const byKeyword = filterByPinyin(candidates, "线索回收", 5)
    expect(byKeyword[0]?.item.id).toBe("2")
    expect(byKeyword[0]?.matchSource).toBe("alias")

    // 同分按 label 字典序排序
    const tied = filterByPinyin(
      [
        { id: "b", label: "beta" },
        { id: "a", label: "alpha" },
      ],
      "a",
      5,
    )
    expect(tied.map((r) => r.item.id)).toEqual(["a", "b"])
  })

  it("覆盖非首位 pinyinMatch 与 2048 条缓存上限淘汰分支", () => {
    const bulk: PinyinSearchCandidate[] = Array.from({ length: 2055 }, (_, i) => ({
      id: `bulk-${i}`,
      label: `条目${i}`,
    }))
    const res = filterByPinyin(bulk, "tm2050", 5)
    expect(res.length).toBeGreaterThanOrEqual(1)

    // 非首字 pinyin-pro match 命中（nativeIndices[0] > 0）
    const nonZeroMatch = filterByPinyin([{ id: "nz", label: "前往伏笔" }], "fubi", 5)
    expect(nonZeroMatch[0]?.item.id).toBe("nz")

    // 非首字母子串（跳过 pinyinMatch）
    const pureInitMid = filterByPinyin([{ id: "im", label: "天地元气", keywords: [] }], "yq", 5)
    expect(pureInitMid[0]?.item.id).toBe("im")

    // 无命中返回空数组
    expect(filterByPinyin(candidates, "zzzzzzzznotfound", 5)).toEqual([])
  })
})
