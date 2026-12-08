// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { WorldBlueprint, WorldLayer } from "@/lib/novel/canon"
import {
  addCrossRefInBlueprint,
  addLayerEntryInBlueprint,
  cloneWorldBlueprint,
  createSeedWorldBlueprint,
  removeCrossRefInBlueprint,
  removeLayerEntryInBlueprint,
  updateCrossRefInBlueprint,
  updateLayerEntryInBlueprint,
  validateCrossRefInput,
  validateLayerEntryInput,
} from "./world-library-helpers"

function makeMinimalBlueprint(overrides: Partial<WorldBlueprint> = {}): WorldBlueprint {
  return {
    version: "1.0",
    worldType: "fantasy",
    layers: {},
    crossRefs: [],
    ...overrides,
  }
}

describe("world-library-helpers coverage", () => {
  it("cloneWorldBlueprint applies defensive defaults for missing layers, crossRefs, version, and worldType", () => {
    const legacy = {
      version: "",
      worldType: undefined,
      layers: undefined,
      crossRefs: "not-an-array",
    } as unknown as WorldBlueprint

    expect(cloneWorldBlueprint(legacy)).toEqual({
      version: "1.0",
      worldType: "",
      layers: {},
      crossRefs: [],
    })
  })

  it("validateLayerEntryInput handles absent layer array and duplicate checks", () => {
    const empty = makeMinimalBlueprint()
    expect(validateLayerEntryInput(empty, "magicSystem", " 灵气复苏 ")).toEqual({
      ok: true,
      value: "灵气复苏",
    })

    const withEntry = makeMinimalBlueprint({ layers: { magicSystem: ["灵气复苏"] } })
    expect(validateLayerEntryInput(withEntry, "magicSystem", "灵气复苏")).toEqual({
      ok: false,
      code: "entryDuplicate",
    })
    expect(validateLayerEntryInput(withEntry, "magicSystem", "灵气复苏", 0)).toEqual({
      ok: true,
      value: "灵气复苏",
    })
  })

  it("validateCrossRefInput covers invalid layer fallbacks, missing crossRefs, and partial/full duplicate matching", () => {
    const noRefs: WorldBlueprint = {
      version: "1.0",
      worldType: "scifi",
      layers: {},
    }
    const invalidFrom = "unknown_from" as unknown as WorldLayer
    const invalidTo = "unknown_to" as unknown as WorldLayer
    expect(validateCrossRefInput(noRefs, { from: invalidFrom, to: invalidTo, term: " 星核 " })).toEqual({
      ok: true,
      value: { from: "axioms", to: "axioms", term: "星核" },
    })

    const withRefs = makeMinimalBlueprint({
      crossRefs: [
        { from: "magicSystem", to: "races", term: "灵脉" },
        { from: "magicSystem", to: "geography", term: "禁地" },
      ],
    })
    // 同 from 不同 to → 不重复
    expect(
      validateCrossRefInput(withRefs, { from: "magicSystem", to: "cultures", term: "灵脉" }),
    ).toEqual({
      ok: true,
      value: { from: "magicSystem", to: "cultures", term: "灵脉" },
    })
    // 同 from + to 不同 term → 不重复
    expect(
      validateCrossRefInput(withRefs, { from: "magicSystem", to: "races", term: "血脉" }),
    ).toEqual({
      ok: true,
      value: { from: "magicSystem", to: "races", term: "血脉" },
    })
    // 完全重复 → crossRefDuplicate
    expect(
      validateCrossRefInput(withRefs, { from: "magicSystem", to: "races", term: " 灵脉 " }),
    ).toEqual({
      ok: false,
      code: "crossRefDuplicate",
    })
    // 编辑自身索引允许保留原值
    expect(
      validateCrossRefInput(withRefs, { from: "magicSystem", to: "races", term: "灵脉" }, 0),
    ).toEqual({
      ok: true,
      value: { from: "magicSystem", to: "races", term: "灵脉" },
    })
  })

  it("layer mutation helpers return clones on invalid inputs, empty layers, and out-of-bounds indices", () => {
    const empty = createSeedWorldBlueprint("xianxia", "empty")

    // 无效新增（空白）不改动
    expect(addLayerEntryInBlueprint(empty, "magicSystem", "   ")).toEqual(empty)
    // 向空层首次新增
    const added = addLayerEntryInBlueprint(empty, "magicSystem", "剑意")
    expect(added.layers.magicSystem).toEqual(["剑意"])
    // 重复新增返回等价副本
    expect(addLayerEntryInBlueprint(added, "magicSystem", "剑意")).toEqual(added)

    // updateLayerEntryInBlueprint：缺失层、越界索引、非法内容
    expect(updateLayerEntryInBlueprint(empty, "magicSystem", 0, "新条目")).toEqual(empty)
    expect(updateLayerEntryInBlueprint(added, "magicSystem", -1, "新条目")).toEqual(added)
    expect(updateLayerEntryInBlueprint(added, "magicSystem", 2, "新条目")).toEqual(added)
    expect(updateLayerEntryInBlueprint(added, "magicSystem", 0, "  ")).toEqual(added)

    // removeLayerEntryInBlueprint：缺失层、越界索引、清空删除键
    expect(removeLayerEntryInBlueprint(empty, "magicSystem", 0)).toEqual(empty)
    expect(removeLayerEntryInBlueprint(added, "magicSystem", -1)).toEqual(added)
    expect(removeLayerEntryInBlueprint(added, "magicSystem", 5)).toEqual(added)
    const removed = removeLayerEntryInBlueprint(added, "magicSystem", 0)
    expect(removed.layers.magicSystem).toBeUndefined()
  })

  it("crossRef mutation helpers handle missing crossRefs, invalid inputs, and out-of-bounds indices", () => {
    const noRefs: WorldBlueprint = {
      version: "1.0",
      worldType: "fantasy",
      layers: {},
    }
    const sampleRef = { from: "axioms" as const, to: "conflicts" as const, term: "天道" }

    // 空 term 新增返回克隆
    expect(addCrossRefInBlueprint(noRefs, { ...sampleRef, term: "  " })).toEqual({
      ...noRefs,
      crossRefs: [],
    })
    const withOne = addCrossRefInBlueprint(noRefs, sampleRef)
    expect(withOne.crossRefs).toEqual([sampleRef])
    // 重复新增返回克隆
    expect(addCrossRefInBlueprint(withOne, sampleRef)).toEqual(withOne)

    // updateCrossRefInBlueprint：缺失 crossRefs、越界索引、非法内容、合法更新
    expect(updateCrossRefInBlueprint(noRefs, 0, sampleRef).crossRefs).toEqual([])
    expect(updateCrossRefInBlueprint(withOne, -1, sampleRef)).toEqual(withOne)
    expect(updateCrossRefInBlueprint(withOne, 3, sampleRef)).toEqual(withOne)
    expect(updateCrossRefInBlueprint(withOne, 0, { ...sampleRef, term: "" })).toEqual(withOne)
    const updated = updateCrossRefInBlueprint(withOne, 0, { ...sampleRef, term: "劫数" })
    expect(updated.crossRefs).toEqual([{ ...sampleRef, term: "劫数" }])

    // removeCrossRefInBlueprint：缺失 crossRefs、越界索引、合法删除
    expect(removeCrossRefInBlueprint(noRefs, 0).crossRefs).toEqual([])
    expect(removeCrossRefInBlueprint(updated, -1)).toEqual(updated)
    expect(removeCrossRefInBlueprint(updated, 2)).toEqual(updated)
    expect(removeCrossRefInBlueprint(updated, 0).crossRefs).toEqual([])
  })
})
