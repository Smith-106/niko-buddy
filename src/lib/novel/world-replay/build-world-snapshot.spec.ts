// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import type { CharacterStateStore } from "../character/character-state"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import type { ForeshadowingStore } from "../planning/foreshadowing-tracker"
import {
  buildWorldSnapshotAsOf,
  deriveWorldChapterRange,
  diffWorldSnapshots,
} from "./build-world-snapshot"

function makeCharacterStore(): CharacterStateStore {
  return {
    lastUpdated: "2026-12-30",
    characters: [
      {
        characterName: "Lin Yuan",
        currentLocation: "Sword Peak",
        status: "Injured",
        equipment: ["Frost Blade", "Jade Pendant"],
        abilities: ["Sword Flight", "Thunder Step"],
        relationships: { "Su Qi": "ally" },
        isAlive: true,
        lastUpdatedChapter: 5,
        lastUpdatedAt: "2026-12-30",
        cultivation: {
          system: "Immortal",
          realm: "Golden Core",
          stage: "Early",
          milestones: [
            { chapter: 1, realm: "Qi Condensation", stage: "Late" },
            { chapter: 5, realm: "Golden Core", stage: "Early" },
          ],
        },
        chapterSnapshots: {
          "1": {
            chapterNumber: 1,
            currentLocation: "Outer Valley",
            status: "Healthy",
            equipment: ["Iron Sword"],
            abilities: ["Basic Slash"],
            isAlive: true,
            cultivation: {
              system: "Immortal",
              realm: "Qi Condensation",
              stage: "Late",
            },
          },
          "3": {
            chapterNumber: 3,
            currentLocation: "Cloud Sect",
            status: "Focused",
            equipment: ["Frost Blade"],
            abilities: ["Sword Flight"],
            isAlive: true,
            cultivation: {
              system: "Immortal",
              realm: "Foundation",
              stage: "Peak",
            },
          },
          "5": {
            chapterNumber: 5,
            currentLocation: "Sword Peak",
            status: "Injured",
            equipment: ["Frost Blade", "Jade Pendant"],
            abilities: ["Sword Flight", "Thunder Step"],
            isAlive: true,
            cultivation: {
              system: "Immortal",
              realm: "Golden Core",
              stage: "Early",
            },
          },
        },
      },
      {
        characterName: "Elder Chen",
        currentLocation: "Sword Tomb",
        status: "Deceased",
        equipment: [],
        abilities: ["Sword Array"],
        relationships: {},
        isAlive: false,
        deathChapter: 4,
        lastUpdatedChapter: 4,
        lastUpdatedAt: "2026-12-30",
        chapterSnapshots: {
          "1": {
            chapterNumber: 1,
            currentLocation: "Sect Hall",
            status: "Guarding",
            equipment: ["Sect Seal"],
            abilities: ["Sword Array"],
            isAlive: true,
          },
          "4": {
            chapterNumber: 4,
            currentLocation: "Sword Tomb",
            status: "Deceased",
            equipment: [],
            abilities: ["Sword Array"],
            isAlive: false,
            deathChapter: 4,
          },
        },
      },
      {
        characterName: "Su Qi",
        currentLocation: "Black Market",
        status: "Undercover",
        equipment: ["Hidden Dagger"],
        abilities: ["Stealth"],
        relationships: {},
        isAlive: true,
        lastUpdatedChapter: 4,
        lastUpdatedAt: "2026-12-30",
        chapterSnapshots: {
          "4": {
            chapterNumber: 4,
            currentLocation: "Black Market",
            status: "Undercover",
            equipment: ["Hidden Dagger"],
            abilities: ["Stealth"],
            isAlive: true,
          },
        },
      },
    ],
  }
}

function makeResourceStore(): ResourceLedgerStore {
  return {
    lastUpdated: "2026-12-30",
    entries: [
      {
        item: "Spirit Stones",
        canonicalKey: "spirit_stones",
        currentHolder: "Lin Yuan",
        acquiredChapter: 1,
        currentBalance: 350,
        unit: "pcs",
        lastAuditedChapter: 5,
        transferHistory: [
          { fromChapter: 1, fromHolder: "Ruins", toHolder: "Lin Yuan", kind: "gain", delta: 100, stockBalance: 100, unit: "pcs" },
          { fromChapter: 3, fromHolder: "Sect", toHolder: "Lin Yuan", kind: "gain", delta: 250, stockBalance: 350, unit: "pcs" },
        ],
        chapterBalances: {
          "1": { chapterNumber: 1, balance: 100, holder: "Lin Yuan", unit: "pcs" },
          "3": { chapterNumber: 3, balance: 350, holder: "Lin Yuan", unit: "pcs" },
        },
      },
      {
        item: "Bronze Token",
        canonicalKey: "bronze_token",
        currentHolder: "Su Qi",
        acquiredChapter: 2,
        currentBalance: 1,
        unit: "token",
        lastAuditedChapter: 5,
        transferHistory: [
          { fromChapter: 2, fromHolder: "Elder Chen", toHolder: "Lin Yuan", kind: "transfer", stockBalance: 1, unit: "token" },
          { fromChapter: 5, fromHolder: "Lin Yuan", toHolder: "Su Qi", kind: "transfer", stockBalance: 1, unit: "token" },
        ],
        chapterBalances: {
          "2": { chapterNumber: 2, balance: 1, holder: "Lin Yuan", unit: "token" },
          "5": { chapterNumber: 5, balance: 1, holder: "Su Qi", unit: "token" },
        },
      },
      {
        item: "Secret Scroll",
        canonicalKey: "secret_scroll",
        currentHolder: "Su Qi",
        acquiredChapter: 4,
        currentBalance: 1,
        unit: "scroll",
        lastAuditedChapter: 4,
        transferHistory: [
          { fromChapter: 4, fromHolder: "Archive", toHolder: "Su Qi", kind: "gain", stockBalance: 1, unit: "scroll" },
        ],
      },
    ],
  }
}

function makeForeshadowingStore(): ForeshadowingStore {
  return {
    lastUpdated: "2026-12-30",
    items: [
      {
        id: "fs-sword-seal",
        name: "Broken Sword Seal",
        description: "Crack in the sect seal",
        status: "resolved",
        plantedChapter: 1,
        advancedChapters: [3],
        resolvedChapter: 5,
        relatedCharacters: ["Lin Yuan", "Elder Chen"],
        relatedEvents: ["Tomb Battle"],
        notes: "",
      },
      {
        id: "fs-market-spy",
        name: "Black Market Informant",
        description: "Unknown informant sending notes",
        status: "planted",
        plantedChapter: 4,
        advancedChapters: [],
        relatedCharacters: ["Su Qi"],
        relatedEvents: [],
        notes: "",
      },
    ],
  }
}

function makeTruncatedCharacterStore(): CharacterStateStore {
  return {
    lastUpdated: "2026-12-30",
    characters: [
      {
        characterName: "Ancient Wanderer",
        currentLocation: "North Sea",
        status: "Meditating",
        equipment: ["Compass"],
        abilities: ["Star Divination"],
        relationships: {},
        isAlive: true,
        lastUpdatedChapter: 15,
        lastUpdatedAt: "2026-12-30",
        snapshotWindowTruncated: true,
        chapterSnapshots: {
          "1": {
            chapterNumber: 1,
            currentLocation: "South Village",
            status: "Young",
            equipment: ["Wooden Staff"],
            abilities: [],
            isAlive: true,
          },
          "10": {
            chapterNumber: 10,
            currentLocation: "East Harbor",
            status: "Traveling",
            equipment: ["Compass"],
            abilities: ["Star Divination"],
            isAlive: true,
          },
          "15": {
            chapterNumber: 15,
            currentLocation: "North Sea",
            status: "Meditating",
            equipment: ["Compass"],
            abilities: ["Star Divination"],
            isAlive: true,
          },
        },
      },
      {
        characterName: "Lin Yuan",
        currentLocation: "North Sea",
        status: "Ready",
        equipment: ["Frost Blade"],
        abilities: ["Sword Flight"],
        relationships: {},
        isAlive: true,
        lastUpdatedChapter: 15,
        lastUpdatedAt: "2026-12-30",
        chapterSnapshots: {
          "1": {
            chapterNumber: 1,
            currentLocation: "Outer Valley",
            status: "Healthy",
            equipment: ["Iron Sword"],
            abilities: [],
            isAlive: true,
          },
          "5": {
            chapterNumber: 5,
            currentLocation: "Cloud Sect",
            status: "Training",
            equipment: ["Frost Blade"],
            abilities: ["Sword Flight"],
            isAlive: true,
          },
          "15": {
            chapterNumber: 15,
            currentLocation: "North Sea",
            status: "Ready",
            equipment: ["Frost Blade"],
            abilities: ["Sword Flight"],
            isAlive: true,
          },
        },
      },
    ],
  }
}

describe("world-replay/build-world-snapshot", () => {
  it("derives chapter range from loaded stores and falls back to chapter 1 on empty inputs", () => {
    expect(deriveWorldChapterRange({})).toEqual({
      minChapter: 1,
      headChapter: 1,
      availableChapters: [1],
    })

    const range = deriveWorldChapterRange({
      characterStore: makeCharacterStore(),
      resourceStore: makeResourceStore(),
      foreshadowingStore: makeForeshadowingStore(),
    })
    expect(range.minChapter).toBe(1)
    expect(range.headChapter).toBe(5)
    expect(range.availableChapters).toEqual([1, 2, 3, 4, 5])
  })

  it("slices characters, resources, and foreshadowing strictly as of chapter N without future leakage", () => {
    const charStore = makeCharacterStore()
    const resourceStore = makeResourceStore()
    const foreshadowStore = makeForeshadowingStore()

    const headSnap = buildWorldSnapshotAsOf({
      characterStore: charStore,
      resourceStore,
      foreshadowingStore: foreshadowStore,
    })
    expect(headSnap.asOfChapter).toBe(5)
    expect(headSnap.headChapter).toBe(5)
    expect(headSnap.isReadOnlyReplay).toBe(false)
    expect(headSnap.characterStore.characters).toHaveLength(3)
    expect(headSnap.resourceStore.entries).toHaveLength(3)
    expect(headSnap.foreshadowingStore.items).toHaveLength(2)

    // 回放到第 2 章：严格隔离未来章角色、资源与伏笔状态
    const ch2 = buildWorldSnapshotAsOf({
      characterStore: charStore,
      resourceStore,
      foreshadowingStore: foreshadowStore,
      asOfChapter: 2,
    })
    expect(ch2.asOfChapter).toBe(2)
    expect(ch2.headChapter).toBe(5)
    expect(ch2.isReadOnlyReplay).toBe(true)
    expect(ch2.truncatedCharacters).toEqual([])

    // Su Qi 在第 4 章登场，第 2 章不可见
    expect(ch2.characterStore.characters.map((c) => c.characterName)).toEqual(["Lin Yuan", "Elder Chen"])
    expect(ch2.metrics.filteredFutureCharacters).toBe(1)
    const linAt2 = ch2.characterStore.characters.find((c) => c.characterName === "Lin Yuan")
    expect(linAt2?.currentLocation).toBe("Outer Valley")
    expect(linAt2?.cultivation?.realm).toBe("Qi Condensation")
    const elderAt2 = ch2.characterStore.characters.find((c) => c.characterName === "Elder Chen")
    expect(elderAt2?.isAlive).toBe(true)
    expect(elderAt2?.deathChapter).toBeUndefined()

    // 资源：Secret Scroll (Ch.4) 不可见；Bronze Token (Ch.2) 持有人是 Lin Yuan 而非 Ch.5 的 Su Qi
    expect(ch2.resourceStore.entries.map((e) => e.item)).toEqual(["Spirit Stones", "Bronze Token"])
    expect(ch2.metrics.filteredFutureResources).toBe(1)
    const stonesAt2 = ch2.resourceStore.entries.find((e) => e.item === "Spirit Stones")
    expect(stonesAt2?.currentBalance).toBe(100)
    const tokenAt2 = ch2.resourceStore.entries.find((e) => e.item === "Bronze Token")
    expect(tokenAt2?.currentHolder).toBe("Lin Yuan")

    // 伏笔：fs-market-spy (Ch.4) 不可见；fs-sword-seal 在 Ch.2 尚未推进也尚未回收
    expect(ch2.foreshadowingStore.items).toHaveLength(1)
    expect(ch2.metrics.filteredFutureForeshadowings).toBe(1)
    expect(ch2.foreshadowingStore.items[0]?.status).toBe("planted")
    expect(ch2.foreshadowingStore.items[0]?.advancedChapters).toEqual([])
    expect(ch2.foreshadowingStore.items[0]?.resolvedChapter).toBeUndefined()
  })

  it("propagates truncatedCharacters explicitly without fabricating chapter-1 state for pruned windows", () => {
    const store = makeTruncatedCharacterStore()
    const ch5 = buildWorldSnapshotAsOf({
      characterStore: store,
      asOfChapter: 5,
    })

    expect(ch5.isReadOnlyReplay).toBe(true)
    expect(ch5.truncatedCharacters).toEqual(["Ancient Wanderer"])
    expect(ch5.metrics.truncatedCharacterCount).toBe(1)
    // Ancient Wanderer 绝不伪造第 1 章状态混入第 5 章快照
    expect(ch5.characterStore.characters.map((c) => c.characterName)).toEqual(["Lin Yuan"])

    // Diff Ch.5 -> Ch.15 时，透传裁剪警示且不误报 Ancient Wanderer 为新增角色
    const ch15 = buildWorldSnapshotAsOf({
      characterStore: store,
      asOfChapter: 15,
    })
    const diff = diffWorldSnapshots(ch5, ch15)
    expect(diff.truncatedCharactersFrom).toEqual(["Ancient Wanderer"])
    expect(diff.truncatedCharactersTo).toEqual([])
    expect(diff.truncatedCharactersUnion).toEqual(["Ancient Wanderer"])
    expect(diff.characters.some((c) => c.characterName === "Ancient Wanderer")).toBe(false)
    expect(diff.characters.some((c) => c.characterName === "Lin Yuan" && c.kind === "changed")).toBe(true)
  })

  it("computes structured Ch.A -> Ch.B diff across characters, resources, and foreshadowings", () => {
    const input = {
      characterStore: makeCharacterStore(),
      resourceStore: makeResourceStore(),
      foreshadowingStore: makeForeshadowingStore(),
    }
    const ch2 = buildWorldSnapshotAsOf({ ...input, asOfChapter: 2 })
    const ch5 = buildWorldSnapshotAsOf({ ...input, asOfChapter: 5 })
    const diff = diffWorldSnapshots(ch2, ch5)

    expect(diff.fromChapter).toBe(2)
    expect(diff.toChapter).toBe(5)
    expect(diff.summary.characterAdded).toBe(1) // Su Qi
    expect(diff.summary.characterChanged).toBe(2) // Lin Yuan, Elder Chen
    expect(diff.summary.resourceAdded).toBe(1) // Secret Scroll
    expect(diff.summary.resourceChanged).toBe(2) // Spirit Stones balance, Bronze Token holder
    expect(diff.summary.foreshadowingAdded).toBe(1) // fs-market-spy
    expect(diff.summary.foreshadowingChanged).toBe(1) // fs-sword-seal planted -> resolved

    const elderDiff = diff.characters.find((c) => c.characterName === "Elder Chen")
    expect(elderDiff?.kind).toBe("changed")
    expect(elderDiff?.changes.some((ch) => ch.field === "vital" && ch.before === "alive" && ch.after === "deceased@Ch.4")).toBe(true)

    const tokenDiff = diff.resources.find((r) => r.canonicalKey === "bronzetoken")
    expect(tokenDiff?.item).toBe("Bronze Token")
    expect(tokenDiff?.kind).toBe("changed")
    expect(tokenDiff?.changes).toContainEqual({
      field: "holder",
      before: "Lin Yuan",
      after: "Su Qi",
    })

    const sealDiff = diff.foreshadowings.find((f) => f.id === "fs-sword-seal")
    expect(sealDiff?.statusBefore).toBe("planted")
    expect(sealDiff?.statusAfter).toBe("resolved")

    // 同章比对零差异
    const sameDiff = diffWorldSnapshots(ch2, ch2)
    expect(sameDiff.summary.totalChanges).toBe(0)
  })

  it("keeps snapshots immutable and does not mutate caller stores", () => {
    const charStore = makeCharacterStore()
    const resourceStore = makeResourceStore()
    const foreshadowStore = makeForeshadowingStore()
    const beforeCharJson = JSON.stringify(charStore)
    const beforeResourceJson = JSON.stringify(resourceStore)
    const beforeForeshadowJson = JSON.stringify(foreshadowStore)

    const snap = buildWorldSnapshotAsOf({
      characterStore: charStore,
      resourceStore,
      foreshadowingStore: foreshadowStore,
      asOfChapter: 3,
    })

    snap.characterStore.characters[0]?.equipment.push("Mutated Item")
    snap.resourceStore.entries[0]?.transferHistory.push({
      fromChapter: 99,
      fromHolder: "A",
      toHolder: "B",
    })
    snap.foreshadowingStore.items[0]?.advancedChapters.push(99)

    expect(JSON.stringify(charStore)).toBe(beforeCharJson)
    expect(JSON.stringify(resourceStore)).toBe(beforeResourceJson)
    expect(JSON.stringify(foreshadowStore)).toBe(beforeForeshadowJson)
  })

  it("enforces one-way dependency guard: zero static imports of canon/**", () => {
    const source = readFileSync(resolve(__dirname, "./build-world-snapshot.ts"), "utf8")
    expect(source).not.toMatch(/from\s+["'][^"']*\/canon(?:\/|["'])/)
  })
})
