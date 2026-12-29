// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { CharacterState, CharacterStateStore } from "./character-state"
import {
  compactCharacterChapterSnapshots,
  pruneCharacterStateFutureSnapshots,
  recordCharacterStateChapterSnapshot,
  resolveCharacterStateAsOf,
  resolveCharacterStateAsOfDetailed,
  sliceCharacterStateStoreAsOf,
} from "./character-state-slice"

function makeCharacter(overrides: Partial<CharacterState> = {}): CharacterState {
  return {
    characterName: "林砚",
    currentLocation: "青云山",
    status: "完好",
    equipment: ["铁剑"],
    abilities: ["引气"],
    relationships: {},
    lastUpdatedChapter: 1,
    lastUpdatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  }
}

describe("character-state-slice Wave A time slicing", () => {
  it("records chapter snapshots and strictly slices <= asOfChapter", () => {
    const ch1 = makeCharacter({ currentLocation: "外门", status: "健康", equipment: ["木剑"], lastUpdatedChapter: 1 })
    const r1 = recordCharacterStateChapterSnapshot(undefined, ch1, 1, { note: "入门" })
    const ch5 = makeCharacter({ currentLocation: "秘境", status: "重伤", equipment: ["断剑"], lastUpdatedChapter: 5 })
    const r2 = recordCharacterStateChapterSnapshot(r1.state, ch5, 5, { note: "遇伏" })

    const at0 = resolveCharacterStateAsOf(r2.state, 0)
    expect(at0).toBeNull()

    const at3 = resolveCharacterStateAsOf(r2.state, 3)
    expect(at3?.currentLocation).toBe("外门")
    expect(at3?.status).toBe("健康")
    expect(at3?.equipment).toEqual(["木剑"])
    expect(at3?.lastUpdatedChapter).toBe(1)

    const at5 = resolveCharacterStateAsOf(r2.state, 5)
    expect(at5?.currentLocation).toBe("秘境")
    expect(at5?.status).toBe("重伤")
    expect(at5?.equipment).toEqual(["断剑"])
  })

  it("backfills legacy head snapshot when updating a different chapter", () => {
    const legacy = makeCharacter({ currentLocation: "坊市", status: "平静", lastUpdatedChapter: 2 })
    const next = makeCharacter({ currentLocation: "内门", status: "筑基", lastUpdatedChapter: 8 })
    const { state } = recordCharacterStateChapterSnapshot(legacy, next, 8)
    expect(resolveCharacterStateAsOf(state, 4)?.currentLocation).toBe("坊市")
    expect(resolveCharacterStateAsOf(state, 8)?.currentLocation).toBe("内门")
  })

  it("prunes future snapshots on overwriteFuture and recomputes head", () => {
    const r1 = recordCharacterStateChapterSnapshot(undefined, makeCharacter({ currentLocation: "客栈", lastUpdatedChapter: 2 }), 2)
    const r2 = recordCharacterStateChapterSnapshot(r1.state, makeCharacter({ currentLocation: "错误未来地点", lastUpdatedChapter: 12 }), 12)
    const fixed = recordCharacterStateChapterSnapshot(
      r2.state,
      makeCharacter({ currentLocation: "修正地点", lastUpdatedChapter: 4 }),
      4,
      { overwriteFuture: true },
    )
    expect(fixed.prunedSnapshots).toBe(1)
    expect(fixed.state.currentLocation).toBe("修正地点")
    expect(fixed.state.lastUpdatedChapter).toBe(4)
    expect(fixed.state.chapterSnapshots?.["12"]).toBeUndefined()

    const pruned = pruneCharacterStateFutureSnapshots(fixed.state, 2)
    expect(pruned.prunedSnapshots).toBe(1)
    expect(pruned.state?.currentLocation).toBe("客栈")
    expect(pruned.state?.lastUpdatedChapter).toBe(2)

    const completelyPruned = pruneCharacterStateFutureSnapshots(makeCharacter({ lastUpdatedChapter: 9 }), 3)
    expect(completelyPruned.state).toBeNull()
    expect(completelyPruned.prunedSnapshots).toBe(1)
  })

  it("sliceCharacterStateStoreAsOf drops future-only characters and keeps historical ones", () => {
    const store: CharacterStateStore = {
      characters: [
        recordCharacterStateChapterSnapshot(undefined, makeCharacter({ characterName: "旧角色", lastUpdatedChapter: 2 }), 2).state,
        recordCharacterStateChapterSnapshot(undefined, makeCharacter({ characterName: "未来角色", lastUpdatedChapter: 9 }), 9).state,
      ],
      lastUpdated: "2026-12-01T00:00:00Z",
    }
    const unchanged = sliceCharacterStateStoreAsOf(store)
    expect(unchanged.filteredFutureCount).toBe(0)
    expect(unchanged.store.characters).toHaveLength(2)

    const sliced = sliceCharacterStateStoreAsOf(store, 5)
    expect(sliced.filteredFutureCount).toBe(1)
    expect(sliced.store.characters.map((c) => c.characterName)).toEqual(["旧角色"])
  })

  it("clones cultivation milestones, preserves alive/death flags, and handles legacy fallback branches", () => {
    const withCult = makeCharacter({
      lastUpdatedChapter: 3,
      isAlive: false,
      deathChapter: 3,
      cultivation: {
        realm: "筑基",
        stage: "中期",
        milestones: [{ chapter: 2, realm: "筑基", note: "破境" }],
      },
    })
    const recorded = recordCharacterStateChapterSnapshot(undefined, withCult, 3, {
      pruneFutureAfterChapter: 3,
    })
    expect(recorded.state.cultivation?.milestones).toEqual([{ chapter: 2, realm: "筑基", note: "破境" }])
    expect(recorded.state.isAlive).toBe(false)
    expect(recorded.state.deathChapter).toBe(3)

    // 没有快照的旧角色，chapter <= cutoff 时保留；prune <= cutoff 时原样返回
    const legacy = makeCharacter({ lastUpdatedChapter: 2 })
    expect(resolveCharacterStateAsOf(legacy, 5)).toBe(legacy)
    expect(resolveCharacterStateAsOf(legacy, 1)).toBeNull()
    expect(pruneCharacterStateFutureSnapshots(legacy, 5).state).toBe(legacy)
  })

  it("Wave A Batch 3: empty ordered snapshots after prune, cultivation without milestones, and snapshot fallbacks", () => {
    const emptyAfterPrune = recordCharacterStateChapterSnapshot(
      undefined,
      makeCharacter({ lastUpdatedChapter: 2 }),
      2,
      { pruneFutureAfterChapter: 0 },
    )
    expect(emptyAfterPrune.prunedSnapshots).toBe(1)
    expect(emptyAfterPrune.state.chapterSnapshots).toBeUndefined()

    const cultNoMilestones = makeCharacter({
      lastUpdatedChapter: 4,
      cultivation: { realm: "炼气", stage: "圆满" },
    })
    const recCult = recordCharacterStateChapterSnapshot(undefined, cultNoMilestones, 4)
    expect(recCult.state.cultivation?.realm).toBe("炼气")
    expect(recCult.state.cultivation?.milestones).toBeUndefined()

    const preloaded = makeCharacter({
      lastUpdatedChapter: 1,
      lastUpdatedAt: "2026-12-01T00:00:00Z",
      chapterSnapshots: {
        "0": {
          chapterNumber: 0,
          currentLocation: "非法",
          status: "异常",
          equipment: [],
          abilities: [],
        },
        "2": {
          chapterNumber: 2,
          currentLocation: "谷底",
          status: "潜伏",
          equipment: ["匕首"],
          abilities: [],
        },
      },
    })
    const merged = recordCharacterStateChapterSnapshot(
      undefined,
      { ...preloaded, currentLocation: "山巅", lastUpdatedChapter: 1 },
      1,
    )
    expect(merged.state.currentLocation).toBe("谷底")
    expect(merged.state.lastUpdatedAt).toBe("2026-12-01T00:00:00Z")

    const emptyUpdatedAt = recordCharacterStateChapterSnapshot(
      undefined,
      makeCharacter({ lastUpdatedAt: "", lastUpdatedChapter: 2 }),
      2,
    )
    expect(emptyUpdatedAt.state.chapterSnapshots?.["2"]?.updatedAt).toBeUndefined()
  })

  it("#201.12: flags pruned 300-chapter window gap instead of silently returning Ch.1 state", () => {
    let state = makeCharacter({ currentLocation: "新手村", status: "炼气一层", lastUpdatedChapter: 1 })
    for (let ch = 1; ch <= 25; ch += 1) {
      state = recordCharacterStateChapterSnapshot(
        state,
        makeCharacter({ currentLocation: `地点-${ch}`, status: `阶段-${ch}`, lastUpdatedChapter: ch }),
        ch,
      ).state
    }
    const compacted = compactCharacterChapterSnapshots(state, 12)
    expect(compacted.snapshotWindowTruncated).toBe(true)
    // 查询落入已裁剪中段区间（1 < 8 < 15）必须显式返回 truncated: true 且不冒充第 1 章
    const midDetail = resolveCharacterStateAsOfDetailed(compacted, 8)
    expect(midDetail.truncated).toBe(true)
    expect(midDetail.state).toBeNull()
    expect(midDetail.prunedRange).toEqual({ afterChapter: 1, beforeChapter: 15 })
    expect(resolveCharacterStateAsOf(compacted, 8)).toBeNull()

    // 查询首章基线与近窗章节仍精确命中
    expect(resolveCharacterStateAsOf(compacted, 1)?.currentLocation).toBe("地点-1")
    expect(resolveCharacterStateAsOf(compacted, 20)?.currentLocation).toBe("地点-20")
  })
})
