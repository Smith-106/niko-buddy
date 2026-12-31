// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { EmotionalArcStore } from "../planning/emotional-arcs"
import type { ResourceLedgerStore } from "../memory/resource-ledger"

const hoisted = vi.hoisted(() => ({
  loadEmotionalArcs: vi.fn<(projectPath: string) => Promise<EmotionalArcStore>>(),
  saveEmotionalArcs: vi.fn<(projectPath: string, store: EmotionalArcStore) => Promise<void>>(),
  loadResourceLedger: vi.fn<(projectPath: string) => Promise<ResourceLedgerStore>>(),
  saveResourceLedger: vi.fn<(projectPath: string, store: ResourceLedgerStore) => Promise<void>>(),
  storeBumpDataVersion: vi.fn<() => void>(),
  getWikiStorePort: vi.fn(),
}))

vi.mock("../planning/emotional-arcs", () => ({
  loadEmotionalArcs: hoisted.loadEmotionalArcs,
  saveEmotionalArcs: hoisted.saveEmotionalArcs,
}))

vi.mock("../memory/resource-ledger", () => ({
  loadResourceLedger: hoisted.loadResourceLedger,
  saveResourceLedger: hoisted.saveResourceLedger,
}))

vi.mock("../host-port", () => ({
  getWikiStorePort: hoisted.getWikiStorePort,
}))

import {
  handleUpsertEmotionalArc,
  handleUpsertResourceLedger,
} from "./main-control-steward-planning-ledgers"

const PROJECT = "/tmp/steward-ledgers-project"

describe("main-control-steward-planning-ledgers coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.loadEmotionalArcs.mockResolvedValue({ beats: [], lastUpdated: "" })
    hoisted.saveEmotionalArcs.mockResolvedValue(undefined)
    hoisted.loadResourceLedger.mockResolvedValue({ entries: [], lastUpdated: "" })
    hoisted.saveResourceLedger.mockResolvedValue(undefined)
    hoisted.getWikiStorePort.mockReturnValue({
      getState: () => ({
        bumpDataVersion: hoisted.storeBumpDataVersion,
      }),
    })
  })

  describe("handleUpsertEmotionalArc", () => {
    it("rejects empty beats array, non-object-only beats array, and >100 beats cap", async () => {
      expect(await handleUpsertEmotionalArc(PROJECT, { beats: [] })).toContain("需要至少 1 条情感弧线节拍")
      expect(await handleUpsertEmotionalArc(PROJECT, { beats: [null, "bad", [1, 2], 42] })).toContain("需要至少 1 条情感弧线节拍")

      const tooMany = Array.from({ length: 101 }, (_, i) => ({
        character: "林砚",
        chapterNumber: i + 1,
        emotion: "冷静",
      }))
      expect(await handleUpsertEmotionalArc(PROJECT, { beats: tooMany })).toContain("单次最多写入 100 条节拍")
      expect(hoisted.saveEmotionalArcs).not.toHaveBeenCalled()
    })

    it("throws on missing character, chapterNumber, or emotion and normalizes aliases/clamping", async () => {
      await expect(
        handleUpsertEmotionalArc(PROJECT, { chapterNumber: 1, emotion: "怒" }),
      ).rejects.toThrow(/缺少非空 character/)

      await expect(
        handleUpsertEmotionalArc(PROJECT, { character: "林砚", chapterNumber: 0, emotion: "怒" }),
      ).rejects.toThrow(/缺少正整数 chapterNumber/)

      await expect(
        handleUpsertEmotionalArc(PROJECT, { character: "林砚", chapterNumber: "  ", emotion: "怒" }),
      ).rejects.toThrow(/缺少正整数 chapterNumber/)

      await expect(
        handleUpsertEmotionalArc(PROJECT, { character: "林砚", chapterNumber: "abc", emotion: "怒" }),
      ).rejects.toThrow(/缺少正整数 chapterNumber/)

      await expect(
        handleUpsertEmotionalArc(PROJECT, { character: "林砚", chapterNumber: 1, emotion: "   " }),
      ).rejects.toThrow(/缺少非空 emotion/)

      const bump = vi.fn()
      const raw = await handleUpsertEmotionalArc(
        PROJECT,
        {
          beats: [
            null,
            ["ignored"],
            {
              characterName: "  苏七 ",
              chapterNumber: " 3.8 ",
              arcChange: "  决意  ",
              intensity: "1.9",
              trigger: " 师门遇袭 ",
              notes: " 首次立誓 ",
            },
            {
              character: "Beta",
              chapterNumber: 1.4,
              emotion: "隐忍",
              intensity: -0.5,
            },
            {
              character: "Alpha",
              chapterNumber: 1,
              emotion: "戒备",
              intensity: "not-a-number",
            },
            {
              character: "周宁",
              chapterNumber: 2,
              emotion: "惊愕",
              intensity: Number.NaN,
            },
          ],
        },
        { bumpDataVersion: bump },
      )

      const parsed = JSON.parse(raw) as {
        ok: boolean
        action: string
        created: number
        updated: number
        totalBeats: number
      }
      expect(parsed).toMatchObject({
        ok: true,
        action: "upsert_emotional_arc",
        created: 4,
        updated: 0,
        totalBeats: 4,
      })
      expect(bump).toHaveBeenCalledTimes(1)
      expect(hoisted.saveEmotionalArcs).toHaveBeenCalledTimes(1)

      const savedStore = hoisted.saveEmotionalArcs.mock.calls[0]?.[1]
      expect(savedStore?.beats.map((b) => `${b.chapterNumber}:${b.character}:${b.intensity}`)).toEqual([
        "1:Alpha:0",
        "1:Beta:0",
        "2:周宁:0",
        "3:苏七:1",
      ])
      expect(savedStore?.beats.every((b) => b.source === "mcp")).toBe(true)
    })

    it("updates existing beat preserving or explicitly clearing trigger/notes and falls back to store bump", async () => {
      const store: EmotionalArcStore = {
        beats: [
          {
            character: "林砚",
            chapterNumber: 5,
            emotion: "迟疑",
            intensity: 0.4,
            trigger: "旧诱因",
            notes: "旧备注",
            source: "snapshot",
          },
        ],
        lastUpdated: "2026-01-01T00:00:00.000Z",
      }
      hoisted.loadEmotionalArcs.mockResolvedValue(store)

      // Update without trigger/notes in params -> preserves existing trigger/notes
      const preserveOut = JSON.parse(
        await handleUpsertEmotionalArc(PROJECT, {
          character: "林砚",
          chapterNumber: 5,
          emotion: "坚定",
          intensity: 0.85,
        }),
      ) as { created: number; updated: number; totalBeats: number }
      expect(preserveOut).toMatchObject({ created: 0, updated: 1, totalBeats: 1 })
      expect(store.beats[0]).toMatchObject({
        emotion: "坚定",
        intensity: 0.85,
        trigger: "旧诱因",
        notes: "旧备注",
        source: "mcp",
      })
      expect(hoisted.storeBumpDataVersion).toHaveBeenCalledTimes(1)

      // Update with explicit empty trigger/notes in params -> clears them; then overwrite with non-empty values
      await handleUpsertEmotionalArc(PROJECT, {
        character: "林砚",
        chapterNumber: 5,
        emotion: "平静",
        intensity: "0.2",
        trigger: "",
        notes: "",
      })
      expect(store.beats[0]?.trigger).toBe("")
      expect(store.beats[0]?.notes).toBe("")

      await handleUpsertEmotionalArc(PROJECT, {
        beats: [
          {
            character: "林砚",
            chapterNumber: 5,
            emotion: "震怒",
            intensity: 0.95,
            trigger: "新诱因",
            notes: "新备注",
          },
        ],
      })
      expect(store.beats[0]).toMatchObject({
        emotion: "震怒",
        intensity: 0.95,
        trigger: "新诱因",
        notes: "新备注",
        source: "mcp",
      })
    })
  })

  describe("handleUpsertResourceLedger", () => {
    it("rejects empty entries, non-object-only entries, >100 entries, missing item, and transfer without fromChapter", async () => {
      expect(await handleUpsertResourceLedger(PROJECT, { entries: [] })).toContain("需要至少 1 条资源条目")
      expect(await handleUpsertResourceLedger(PROJECT, { entries: [null, 123, ["arr"]] })).toContain("需要至少 1 条资源条目")

      const tooMany = Array.from({ length: 101 }, (_, i) => ({ item: `灵石-${i}` }))
      expect(await handleUpsertResourceLedger(PROJECT, { entries: tooMany })).toContain("单次最多写入 100 条资源台账")

      await expect(
        handleUpsertResourceLedger(PROJECT, { currentHolder: "林砚" }),
      ).rejects.toThrow(/缺少非空 item/)

      await expect(
        handleUpsertResourceLedger(PROJECT, { item: "玄铁令", transfer: { fromHolder: "师父", toHolder: "林砚" } }),
      ).rejects.toThrow(/缺少正整数 fromChapter/)
      expect(hoisted.saveResourceLedger).not.toHaveBeenCalled()
    })

    it("creates entries across all fallback chains (holder/chapter/transfer/aliases/metadata)", async () => {
      const bump = vi.fn()
      const raw = await handleUpsertResourceLedger(
        PROJECT,
        {
          entries: [
            null,
            ["bad"],
            {
              // Full fields + valid transfer + aliases array with blanks/non-strings
              itemName: "  下品灵石  ",
              currentHolder: "林砚",
              acquiredChapter: "4.9",
              transferredFrom: "掌门",
              unit: "枚",
              currentBalance: "120",
              lastAuditedChapter: 4,
              canonicalKey: "res:spirit-stone-low",
              aliases: [" 灵石 ", "", 99, "碎灵石"],
              transfer: {
                chapterNumber: 4,
                fromHolder: "掌门",
                toHolder: "林砚",
                delta: 120,
                kind: "gain",
                stockBalance: 120,
                evidence: "第4章赏赐",
              },
            },
            {
              // Holder & chapter fall back to transfer; invalid kind ignored; transfer.unit overrides fallback
              item: "青铜古镜",
              transfer: {
                fromChapter: 7,
                fromHolder: "残碑",
                toHolder: "苏七",
                kind: "bogus_kind",
                unit: "面",
              },
              aliases: "not-an-array",
            },
            {
              // Minimal item: currentHolder -> "", acquiredChapter -> 1, non-object transfer ignored
              item: "无名玉简",
              transfer: "not-an-object",
            },
          ],
        },
        { bumpDataVersion: bump },
      )

      const parsed = JSON.parse(raw) as {
        ok: boolean
        action: string
        created: number
        updated: number
        totalEntries: number
      }
      expect(parsed).toMatchObject({
        ok: true,
        action: "upsert_resource_ledger",
        created: 3,
        updated: 0,
        totalEntries: 3,
      })
      expect(bump).toHaveBeenCalledTimes(1)

      const saved = hoisted.saveResourceLedger.mock.calls[0]?.[1]
      expect(saved?.entries[0]).toMatchObject({
        item: "下品灵石",
        source: "mcp",
        currentHolder: "林砚",
        acquiredChapter: 4,
        transferredFrom: "掌门",
        unit: "枚",
        currentBalance: 120,
        lastAuditedChapter: 4,
        canonicalKey: "res:spirit-stone-low",
        aliases: ["灵石", "碎灵石"],
        transferHistory: [
          {
            fromChapter: 4,
            fromHolder: "掌门",
            toHolder: "林砚",
            delta: 120,
            unit: "枚",
            kind: "gain",
            stockBalance: 120,
            evidence: "第4章赏赐",
          },
        ],
      })
      expect(saved?.entries[1]).toMatchObject({
        item: "青铜古镜",
        currentHolder: "苏七",
        acquiredChapter: 7,
        transferHistory: [
          {
            fromChapter: 7,
            fromHolder: "残碑",
            toHolder: "苏七",
            unit: "面",
          },
        ],
      })
      expect(saved?.entries[1]?.aliases).toBeUndefined()
      expect(saved?.entries[1]?.transferHistory[0]?.kind).toBeUndefined()
      expect(saved?.entries[2]).toMatchObject({
        item: "无名玉简",
        currentHolder: "",
        acquiredChapter: 1,
        transferHistory: [],
      })
    })

    it("updates existing entries by item name or canonicalKey, synthesizes/dedupes/sorts transfers, and merges metadata", async () => {
      const store: ResourceLedgerStore = {
        entries: [
          {
            item: "玄铁重剑",
            source: "snapshot",
            currentHolder: "林砚",
            acquiredChapter: 10,
            canonicalKey: "item:iron-sword",
            transferHistory: [
              {
                fromChapter: 10,
                fromHolder: "",
                toHolder: "林砚",
                kind: "gain",
              },
            ],
          },
        ],
        lastUpdated: "",
      }
      hoisted.loadResourceLedger.mockResolvedValue(store)

      // 1. Update matched by canonicalKey with changed holder & acquiredChapter (no explicit transfer) -> auto-appends transfer & lowers acquiredChapter
      const res1 = JSON.parse(
        await handleUpsertResourceLedger(PROJECT, {
          item: "黑铁巨剑",
          canonicalKey: "item:iron-sword",
          currentHolder: "苏七",
          acquiredChapter: 8,
          transferredFrom: "林砚",
          unit: "柄",
          currentBalance: 1,
          lastAuditedChapter: 12,
          aliases: ["重剑", "玄铁剑"],
        }),
      ) as { created: number; updated: number; totalEntries: number }
      expect(res1).toMatchObject({ created: 0, updated: 1, totalEntries: 1 })
      expect(store.entries[0]).toMatchObject({
        source: "mcp",
        currentHolder: "苏七",
        acquiredChapter: 8,
        transferredFrom: "林砚",
        unit: "柄",
        currentBalance: 1,
        lastAuditedChapter: 12,
        aliases: ["重剑", "玄铁剑"],
      })
      // Auto-generated transfer at ch 8 sorted before ch 10
      expect(store.entries[0]?.transferHistory.map((t) => t.fromChapter)).toEqual([8, 10])
      expect(hoisted.storeBumpDataVersion).toHaveBeenCalledTimes(1)

      // 2. Duplicate transfer deduped; transfer updates holder & stockBalance when currentHolder/currentBalance omitted; later acquiredChapter does NOT overwrite earlier one; aliases merged uniquely
      await handleUpsertResourceLedger(PROJECT, {
        item: "玄铁重剑",
        acquiredChapter: 15,
        aliases: ["玄铁剑", "镇岳剑"],
        transfer: {
          fromChapter: 8,
          fromHolder: "林砚",
          toHolder: "苏七",
          kind: "transfer",
        },
      })
      expect(store.entries[0]?.acquiredChapter).toBe(8)
      expect(store.entries[0]?.aliases).toEqual(["重剑", "玄铁剑", "镇岳剑"])
      expect(store.entries[0]?.transferHistory).toHaveLength(2)

      // 3. Explicit transfer with new toHolder & stockBalance propagates when currentHolder/currentBalance omitted
      await handleUpsertResourceLedger(PROJECT, {
        item: "玄铁重剑",
        transfer: {
          fromChapter: 14,
          fromHolder: "苏七",
          toHolder: "陈墨",
          kind: "stock",
          delta: 0,
          stockBalance: 2,
          unit: "柄",
        },
      })
      expect(store.entries[0]?.currentHolder).toBe("陈墨")
      expect(store.entries[0]?.currentBalance).toBe(2)
      expect(store.entries[0]?.transferHistory.map((t) => t.fromChapter)).toEqual([8, 10, 14])

      // 4. Changing holder without acquiredChapter and without transfer updates holder without adding transfer; empty aliases array leaves existing aliases intact
      await handleUpsertResourceLedger(PROJECT, {
        item: "玄铁重剑",
        currentHolder: "周宁",
        aliases: [],
      })
      expect(store.entries[0]?.currentHolder).toBe("周宁")
      expect(store.entries[0]?.transferHistory).toHaveLength(3)
      expect(store.entries[0]?.aliases).toEqual(["重剑", "玄铁剑", "镇岳剑"])

      // 5. Same holder + explicit currentBalance + transfer with different stockBalance keeps explicit currentBalance & currentHolder
      await handleUpsertResourceLedger(PROJECT, {
        item: "玄铁重剑",
        currentHolder: "周宁",
        currentBalance: 5,
        transfer: {
          fromChapter: 16,
          fromHolder: "周宁",
          toHolder: "林砚",
          kind: "loss",
          delta: -1,
          stockBalance: 4,
        },
      })
      expect(store.entries[0]?.currentHolder).toBe("周宁")
      expect(store.entries[0]?.currentBalance).toBe(5)
      expect(store.entries[0]?.transferHistory).toHaveLength(4)
    })
  })
})
