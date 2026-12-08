// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { NMEM_SNAPSHOT } from "./nmem-snapshot"
import {
  compileTechniques,
  fetchLiveSnapshot,
  measureCraftFieldFillRate,
} from "./technique-compiler"

describe("technique-compiler w30 coverage branches", () => {
  it("compileTechniques 在空 skills/universalRules 快照下回退默认 details 版本、哈希与无 sourceSkillIds", () => {
    const registry = compileTechniques({
      ...NMEM_SNAPSHOT,
      skills: [],
      universalRules: [],
    })
    const detailsPack = registry.packs.find((p) => p.packId === "craft.significant-details")
    expect(detailsPack).toBeDefined()
    expect(detailsPack?.params.skill_version).toBe(4)
    expect(detailsPack?.params.skill_content_hash).toBe(
      "ece939b443d40d8590ec8fd4c0d5aaa09fc8a275c33c83f80df27459232dd04d",
    )
    expect(detailsPack?.sourceSkillIds).toBeUndefined()
    expect(registry.skillPackIndex).toEqual({})
  })

  it("measureCraftFieldFillRate 覆盖数组内非字符串元素的 null/non-null 判定", () => {
    const onlyNull = measureCraftFieldFillRate(
      { wish: [null] as unknown as string[] },
      ["wish"],
    )
    expect(onlyNull.rate).toBe(0)
    expect(onlyNull.missing).toEqual(["wish"])

    const withNumber = measureCraftFieldFillRate(
      { wish: [null, 42] as unknown as string[] },
      ["wish"],
    )
    expect(withNumber.rate).toBe(1)
    expect(withNumber.filled).toEqual(["wish"])
  })

  it("fetchLiveSnapshot 覆盖 health.version 缺失、memories 非数组与单条记忆全缺省字段回退", async () => {
    const emptySnap = await fetchLiveSnapshot({
      baseUrl: "http://127.0.0.1:19999",
      fetchJson: async (url) => {
        if (url.endsWith("/health")) return { status: "ok" }
        return { memories: "not-an-array" }
      },
    })
    expect(emptySnap.serverVersion).toBe("")
    expect(emptySnap.memories).toEqual([])

    const blankMemSnap = await fetchLiveSnapshot({
      baseUrl: "http://127.0.0.1:19999",
      fetchJson: async (url) => {
        if (url.endsWith("/health")) return { status: "ok" }
        return { memories: [{}] }
      },
    })
    expect(blankMemSnap.memories).toEqual([
      {
        memoryId: "",
        title: "",
        contentExcerpt: "",
        createdAt: "",
        importance: 0,
        unitType: "",
        labels: [],
      },
    ])
  })
})
