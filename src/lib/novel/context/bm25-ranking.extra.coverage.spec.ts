import { describe, expect, it } from "vitest"
import {
  assembleScopedChannelACanon,
  rankScopedCanonDocsWithPrf,
} from "./bm25-ranking"

describe("bm25-ranking extra branch coverage", () => {
  it("covers empty-bigram avgLen fallback and cross-chapter positive hits in assembleScopedChannelACanon", () => {
    const emptyBigramRanked = rankScopedCanonDocsWithPrf("x", [
      { id: "d1", subject: "book:ch1", text: "a" },
      { id: "d2", subject: "book:ch2", text: "" },
    ])
    expect(emptyBigramRanked).toHaveLength(2)

    const assembled = assembleScopedChannelACanon(
      "第2章 黑雾古剑",
      [
        { id: "same-pos", subject: "chapter-book-2", text: "黑雾古剑锋利无比" },
        { id: "same-prot", subject: "chapter-book-2", text: "无关背景设定", tier: "protected" },
        { id: "cross-pos", subject: "chapter-book-1", text: "黑雾古剑初现于此" },
        { id: "zero-other", subject: "chapter-book-3", text: "毫无交集的段落" },
      ],
      { hardInjectProtected: true, limit: 4 },
    )
    expect(assembled.map((r) => r.id)).toEqual(["same-pos", "same-prot", "cross-pos", "zero-other"])
  })
})
