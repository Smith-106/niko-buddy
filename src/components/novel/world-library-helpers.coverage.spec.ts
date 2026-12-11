// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { WorldBlueprint, WorldLayer } from "@/lib/novel/canon"
import {
  addCrossRefInBlueprint,
  addLayerEntryInBlueprint,
  cloneWorldBlueprint,
  collectUnlistedCastLocations,
  computeWorldBlueprintStats,
  createSeedWorldBlueprint,
  removeCrossRefInBlueprint,
  removeLayerEntryInBlueprint,
  removeLocationInBlueprint,
  removePlaneInBlueprint,
  updateCrossRefInBlueprint,
  updateLayerEntryInBlueprint,
  upsertLocationInBlueprint,
  upsertPlaneInBlueprint,
  validateCrossRefInput,
  validateLayerEntryInput,
  wouldCreateLocationCycle,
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

  it("Wave P1 location & plane helpers prevent cycles, re-parent on delete, track stats, and collect unlisted cast locations", () => {
    const base = makeMinimalBlueprint({ layers: { geography: ["青石镇"] } })
    const s1 = upsertLocationInBlueprint(base, { id: "l1", name: "九州", regionType: "realm", faction: "天盟" })
    const s2 = upsertLocationInBlueprint(s1, { id: "l2", name: "青州", parentId: "l1", regionType: "region" })
    const s3 = upsertLocationInBlueprint(s2, { id: "l3", name: "云崖宗", parentId: "l2", regionType: "sect" })

    // Cycle guards: self, child, grandchild
    expect(wouldCreateLocationCycle(s3.locations ?? [], "l1", "l1")).toBe(true)
    expect(wouldCreateLocationCycle(s3.locations ?? [], "l1", "l2")).toBe(true)
    expect(wouldCreateLocationCycle(s3.locations ?? [], "l1", "l3")).toBe(true)
    expect(wouldCreateLocationCycle(s3.locations ?? [], "l3", "l1")).toBe(false)

    // Attempting to reparent l1 under its descendant l3 is rejected cleanly
    const cycleAttempt = upsertLocationInBlueprint(s3, { id: "l1", name: "九州", parentId: "l3", regionType: "realm" })
    expect(cycleAttempt.locations?.find((l) => l.id === "l1")?.parentId).toBeUndefined()

    // Deleting intermediate node l2 re-parents l3 up to l1
    const afterRemove = removeLocationInBlueprint(s3, "l2")
    expect(afterRemove.locations?.map((l) => [l.id, l.parentId])).toEqual([
      ["l1", undefined],
      ["l3", "l1"],
    ])

    // Plane upsert, update, stats, and removal
    const withPlane = upsertPlaneInBlueprint(afterRemove, {
      id: "p1",
      name: "太虚境",
      ruleOverride: "禁绝飞遁",
    })
    const stats = computeWorldBlueprintStats(withPlane)
    expect(stats.locationsCount).toBe(2)
    expect(stats.planesCount).toBe(1)

    const unlisted = collectUnlistedCastLocations(withPlane, [
      { location: "青石镇" },
      { location: "云崖宗" },
      { location: "寒鸦谷" },
      { location: "寒鸦谷" },
      { location: "  " },
    ])
    // 云崖宗已在地点树中自动过滤；青石镇仅在旧扁平地理层、寒鸦谷未登记，均去重保序返回以便一键收编进地点树
    expect(unlisted).toEqual(["青石镇", "寒鸦谷"])

    const planeRemoved = removePlaneInBlueprint(withPlane, "p1")
    expect(planeRemoved.planes).toBeUndefined()
  })
})
