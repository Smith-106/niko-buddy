// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  acceptEditDeltaCandidateToUserMemory,
  aggregateEditDeltaCandidates,
  extractChapterEditDeltas,
  type EditDeltaCandidate,
} from "./edit-delta-miner"
import {
  clearSessionEditDeltaBuffer,
  dismissEditDeltaCandidate,
  getPendingEditDeltaCandidates,
  recordSessionEditDelta,
} from "./edit-delta-session-buffer"
import { createDefaultStore, type UserMemoryStore } from "./types"

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(),
    writeFileAtomic: vi.fn(),
  }
})

import { readFile, writeFileAtomic } from "@/commands/fs"

const mockedReadFile = vi.mocked(readFile)
const mockedWriteFileAtomic = vi.mocked(writeFileAtomic)

describe("user-memory/edit-delta-miner (#190.1)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearSessionEditDeltaBuffer()
  })

  describe("extractChapterEditDeltas", () => {
    it("extracts deleted phrases and consistent replacement pairs deterministically via fast-diff", () => {
      const before = "他不由得皱起眉头，心中不禁生出一丝寒意，转身离开。"
      const after = "他皱起眉头，心中忍不住生出一丝寒意，转身离开。"

      const delta = extractChapterEditDeltas(before, after, "ch-01")
      expect(delta.chapterKey).toBe("ch-01")
      expect(delta.deletedPhrases).toContain("不由得")
      expect(delta.replacementPairs).toEqual([{ from: "不禁", to: "忍不住" }])
      expect(mockedWriteFileAtomic).not.toHaveBeenCalled()
    })

    it("detects sentence length shift when author consistently shortens sentences", () => {
      const before = [
        "夜色深沉得像泼了一盆化不开的浓墨，远处的山峦在寒风中发出低沉的呜咽声。",
        "林墨紧握着腰间那柄早已锈迹斑斑的旧剑，脚步却没有丝毫停顿地向前迈去。",
      ].join("")
      const after = "夜色如墨。寒风呜咽。林墨握紧旧剑。他继续向前。"

      const delta = extractChapterEditDeltas(before, after, "ch-02")
      expect(delta.sentenceLengthDelta).not.toBeNull()
      expect(delta.sentenceLengthDelta?.direction).toBe("shorter")
      expect(delta.sentenceLengthDelta!.deltaChars).toBeLessThan(-4)
    })

    it("returns empty delta when text is unchanged", () => {
      const text = "风雨欲来，城门紧闭。"
      const delta = extractChapterEditDeltas(text, text, "ch-03")
      expect(delta.deletedPhrases).toEqual([])
      expect(delta.replacementPairs).toEqual([])
      expect(delta.sentenceLengthDelta).toBeNull()
    })
  })

  describe("aggregateEditDeltaCandidates (>= 3 cross-chapter threshold)", () => {
    it("does NOT promote patterns appearing in fewer than 3 chapters", () => {
      const ch1 = extractChapterEditDeltas(
        "他不由得抬头，心中不禁一动。",
        "他抬头，心中忍不住一动。",
        "ch-01",
      )
      const ch2 = extractChapterEditDeltas(
        "她不由得停步，心中不禁叹气。",
        "她停步，心中忍不住叹气。",
        "ch-02",
      )
      // 即使同章重复传入，也不应把 2 章误算为 3 章
      const candidates = aggregateEditDeltaCandidates([ch1, ch2, ch2])
      expect(candidates).toEqual([])
    })

    it("promotes deleted phrases, replacement pairs, and sentence length shifts once seen across >= 3 chapters", () => {
      const deltas = [
        extractChapterEditDeltas(
          "他不由得放慢脚步，心中不禁泛起波澜，四周的雾气在微弱的灯火下显得愈发诡异而沉重。长街尽头传来一阵若有若无的马蹄声，令人心头一紧。",
          "他放慢脚步，心中忍不住泛起波澜。雾气沉重。马蹄声响起。他屏住呼吸。",
          "ch-01",
        ),
        extractChapterEditDeltas(
          "她不由得皱眉，眼神中不禁透出一丝警惕，大殿之上众人的低语声交织成一张密不透风的网。灯影晃动之间，门外的脚步声越来越近。",
          "她皱眉，眼神中忍不住透出警惕。众人低语。灯影晃动。脚步逼近。",
          "ch-02",
        ),
        extractChapterEditDeltas(
          "林墨不由得按住剑柄，心底不禁升起寒意，荒原上的冷风卷起漫天沙砾拍打在破旧的衣袍上。远处孤狼的长嚎划破了寂静的夜空。",
          "林墨按住剑柄，心底忍不住升起寒意。冷风卷沙。孤狼长嚎。夜空寂静。",
          "ch-03",
        ),
      ]

      const candidates = aggregateEditDeltaCandidates(deltas)

      const delCandidate = candidates.find((c) => c.id === "del:不由得")
      expect(delCandidate).toBeDefined()
      expect(delCandidate?.category).toBe("vocabulary")
      expect(delCandidate?.preferenceKey).toBe("avoid_words:edit_delta:不由得")
      expect(delCandidate?.preferenceValue).toBe("不由得")
      expect(delCandidate?.occurrenceCount).toBe(3)
      expect(delCandidate?.chapterKeys).toEqual(["ch-01", "ch-02", "ch-03"])

      const repCandidate = candidates.find((c) => c.id === "rep:不禁->忍不住")
      expect(repCandidate).toBeDefined()
      expect(repCandidate?.category).toBe("vocabulary")
      expect(repCandidate?.preferenceKey).toBe("replace_phrase:不禁->忍不住")
      expect(repCandidate?.preferenceValue).toBe("不禁 -> 忍不住")
      expect(repCandidate?.occurrenceCount).toBe(3)

      const lenCandidate = candidates.find((c) => c.id === "len:shorter")
      expect(lenCandidate).toBeDefined()
      expect(lenCandidate?.category).toBe("style")
      expect(lenCandidate?.preferenceValue).toBe("prefer_shorter_sentences")
      expect(lenCandidate?.occurrenceCount).toBe(3)
    })
  })

  describe("edit-delta-session-buffer isolation & zero disk writes", () => {
    it("isolates candidates per projectPath and never writes to disk automatically", () => {
      recordSessionEditDelta("/books/alpha", "ch-01", "他不由得停下。", "他停下。")
      recordSessionEditDelta("/books/alpha", "ch-02", "她不由得转身。", "她转身。")
      expect(getPendingEditDeltaCandidates("/books/alpha")).toEqual([])

      const afterThird = recordSessionEditDelta("/books/alpha", "ch-03", "众人不由得沉默。", "众人沉默。")
      expect(afterThird.map((c) => c.id)).toEqual(["del:不由得"])

      // 不同项目严格隔离
      expect(getPendingEditDeltaCandidates("/books/beta")).toEqual([])
      expect(mockedWriteFileAtomic).not.toHaveBeenCalled()

      // 忽略候选仅影响内存
      dismissEditDeltaCandidate("/books/alpha", "del:不由得")
      expect(getPendingEditDeltaCandidates("/books/alpha")).toEqual([])
      expect(mockedWriteFileAtomic).not.toHaveBeenCalled()
    })

    it("#209-8: merges same-chapter second Ctrl+S edits instead of zeroing previous mined deltas", () => {
      // ch-01 首次保存删除「不由得」并替换「不禁->忍不住」
      recordSessionEditDelta("/books/merge", "ch-01", "他不由得抬头，心中不禁一动。", "他抬头，心中忍不住一动。")
      // ch-01 二次保存仅微调标点（本次增量为空），绝不可清零前次挖掘结果
      recordSessionEditDelta("/books/merge", "ch-01", "他抬头，心中忍不住一动。", "他抬头，心中忍不住一动！")

      recordSessionEditDelta("/books/merge", "ch-02", "她不由得停步，心中不禁叹气。", "她停步，心中忍不住叹气。")
      const candidates = recordSessionEditDelta(
        "/books/merge",
        "ch-03",
        "众人不由得沉默，心中不禁暗惊。",
        "众人沉默，心中忍不住暗惊。",
      )

      const ids = candidates.map((c) => c.id)
      expect(ids).toContain("del:不由得")
      expect(ids).toContain("rep:不禁->忍不住")
    })
  })

  describe("acceptEditDeltaCandidateToUserMemory (strict RMW)", () => {
    const sampleCandidate: EditDeltaCandidate = {
      id: "del:不由得",
      kind: "deleted_phrase",
      category: "vocabulary",
      preferenceKey: "avoid_words:edit_delta:不由得",
      preferenceValue: "不由得",
      sourceTerm: "不由得",
      occurrenceCount: 3,
      chapterKeys: ["ch-01", "ch-02", "ch-03"],
    }

    it("appends preference atomically via loadUserMemory(strict:true) -> addPreference -> saveUserMemory", async () => {
      const existingStore: UserMemoryStore = createDefaultStore()
      existingStore.preferences.push({
        id: "upref-existing",
        key: "custom_rule",
        value: "keep_dialogue_crisp",
        category: "dialogue",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })
      mockedReadFile.mockResolvedValueOnce(JSON.stringify(existingStore))
      mockedWriteFileAtomic.mockResolvedValueOnce(undefined)

      const result = await acceptEditDeltaCandidateToUserMemory("/books/alpha", sampleCandidate)

      expect(result.alreadyExisted).toBe(false)
      expect(result.filePath).toBe("/books/alpha/.novel/user-memory.json")
      expect(result.preference.key).toBe("avoid_words:edit_delta:不由得")
      expect(result.preference.value).toBe("不由得")
      expect(result.preference.category).toBe("vocabulary")

      expect(mockedReadFile).toHaveBeenCalledWith("/books/alpha/.novel/user-memory.json")
      expect(mockedWriteFileAtomic).toHaveBeenCalledTimes(1)
      const [writtenPath, writtenRaw] = mockedWriteFileAtomic.mock.calls[0]
      expect(writtenPath).toBe("/books/alpha/.novel/user-memory.json")
      const writtenStore = JSON.parse(writtenRaw) as UserMemoryStore
      expect(writtenStore.preferences).toHaveLength(2)
      expect(writtenStore.preferences[0].key).toBe("custom_rule")
      expect(writtenStore.preferences[1].key).toBe("avoid_words:edit_delta:不由得")
    })

    it("creates user-memory.json cleanly when ENOENT (first-time file)", async () => {
      mockedReadFile.mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))
      mockedWriteFileAtomic.mockResolvedValueOnce(undefined)

      const result = await acceptEditDeltaCandidateToUserMemory("/books/new-book", sampleCandidate)
      expect(result.alreadyExisted).toBe(false)
      expect(mockedWriteFileAtomic).toHaveBeenCalledTimes(1)
      const writtenStore = JSON.parse(mockedWriteFileAtomic.mock.calls[0][1]) as UserMemoryStore
      expect(writtenStore.preferences).toHaveLength(1)
      expect(writtenStore.preferences[0].value).toBe("不由得")
    })

    it("fails loud and refuses to overwrite when user-memory.json is corrupt", async () => {
      mockedReadFile.mockResolvedValueOnce("{broken json")

      await expect(
        acceptEditDeltaCandidateToUserMemory("/books/corrupt", sampleCandidate),
      ).rejects.toThrow(/Corrupt user-memory JSON/)

      expect(mockedWriteFileAtomic).not.toHaveBeenCalled()
    })

    it("fails loud and refuses to overwrite on non-ENOENT read failure", async () => {
      mockedReadFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))

      await expect(
        acceptEditDeltaCandidateToUserMemory("/books/locked", sampleCandidate),
      ).rejects.toThrow(/EACCES/)

      expect(mockedWriteFileAtomic).not.toHaveBeenCalled()
    })

    it("is idempotent when identical preference already exists", async () => {
      const existingStore = createDefaultStore()
      existingStore.preferences.push({
        id: "upref-dup",
        key: sampleCandidate.preferenceKey,
        value: sampleCandidate.preferenceValue,
        category: sampleCandidate.category,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })
      mockedReadFile.mockResolvedValueOnce(JSON.stringify(existingStore))

      const result = await acceptEditDeltaCandidateToUserMemory("/books/alpha", sampleCandidate)
      expect(result.alreadyExisted).toBe(true)
      expect(result.preference.id).toBe("upref-dup")
      expect(mockedWriteFileAtomic).not.toHaveBeenCalled()
    })

    it("updates existing preference in-place when same key and category receive a new value", async () => {
      const existingStore = createDefaultStore()
      existingStore.preferences.push({
        id: "upref-len",
        key: "style_tendency:sentence_length",
        value: "prefer_longer_sentences",
        category: "style",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })
      mockedReadFile.mockResolvedValueOnce(JSON.stringify(existingStore))
      mockedWriteFileAtomic.mockResolvedValueOnce(undefined)

      const updatedCandidate: EditDeltaCandidate = {
        id: "len:shorter",
        kind: "sentence_length_shift",
        category: "style",
        preferenceKey: "style_tendency:sentence_length",
        preferenceValue: "prefer_shorter_sentences",
        lengthDirection: "shorter",
        avgDeltaChars: 8,
        occurrenceCount: 3,
        chapterKeys: ["ch01", "ch02", "ch03"],
      }

      const result = await acceptEditDeltaCandidateToUserMemory("/books/alpha", updatedCandidate)
      expect(result.alreadyExisted).toBe(false)
      expect(result.preference.id).toBe("upref-len")
      expect(result.preference.value).toBe("prefer_shorter_sentences")
      expect(mockedWriteFileAtomic).toHaveBeenCalledTimes(1)
      const writtenStore = JSON.parse(mockedWriteFileAtomic.mock.calls[0][1]) as UserMemoryStore
      expect(writtenStore.preferences).toHaveLength(1)
      expect(writtenStore.preferences[0]?.value).toBe("prefer_shorter_sentences")
    })

    it("serializes concurrent accepts under project lock without lost updates", async () => {
      let diskState = JSON.stringify(createDefaultStore())
      mockedReadFile.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 10))
        return diskState
      })
      mockedWriteFileAtomic.mockImplementation(async (_path: string, contents: string) => {
        await new Promise((r) => setTimeout(r, 10))
        diskState = contents
      })

      const secondCandidate: EditDeltaCandidate = {
        id: "del:不禁",
        kind: "deleted_phrase",
        category: "vocabulary",
        preferenceKey: "avoid_words:edit_delta:不禁",
        preferenceValue: "不禁",
        sourceTerm: "不禁",
        occurrenceCount: 3,
        chapterKeys: ["ch01", "ch02", "ch03"],
      }

      await Promise.all([
        acceptEditDeltaCandidateToUserMemory("/books/concurrent", sampleCandidate),
        acceptEditDeltaCandidateToUserMemory("/books/concurrent", secondCandidate),
      ])

      const finalStore = JSON.parse(diskState) as UserMemoryStore
      expect(finalStore.preferences.map((p) => p.key).sort()).toEqual(
        ["avoid_words:edit_delta:不禁", "avoid_words:edit_delta:不由得"].sort(),
      )
    })

    it("skips fast-diff safely when chapter exceeds MAX_DIFF_CHARS (50,000)", () => {
      const oversizedBefore = `他不由得停下脚步。${"甲".repeat(50_005)}`
      const oversizedAfter = `他停下脚步。${"乙".repeat(50_005)}`
      const delta = extractChapterEditDeltas(oversizedBefore, oversizedAfter, "ch-giant")
      expect(delta.deletedPhrases).toEqual([])
      expect(delta.replacementPairs).toEqual([])
      expect(delta.sentenceLengthDelta).toBeNull()
    })

    it("#209-8: avoids preferenceKey collision for distinct replacement pairs sharing the same source term", async () => {
      let diskState = JSON.stringify(createDefaultStore())
      mockedReadFile.mockImplementation(async () => diskState)
      mockedWriteFileAtomic.mockImplementation(async (_path: string, contents: string) => {
        diskState = contents
      })

      const deltas = [
        extractChapterEditDeltas("天空突然暗了下来，人群突然散开。", "天空猛地暗了下来，人群忽地散开。", "ch-1"),
        extractChapterEditDeltas("屋门突然被推开，灯火突然熄灭。", "屋门猛地被推开，灯火忽地熄灭。", "ch-2"),
        extractChapterEditDeltas("风声突然止息，剑光突然亮起。", "风声猛地止息，剑光忽地亮起。", "ch-3"),
      ]
      const candidates = aggregateEditDeltaCandidates(deltas).filter((c) => c.kind === "replacement_pair")
      expect(candidates.map((c) => c.preferenceKey).sort()).toEqual([
        "replace_phrase:突然->忽地",
        "replace_phrase:突然->猛地",
      ])

      for (const cand of candidates) {
        await acceptEditDeltaCandidateToUserMemory("/books/no-collision", cand)
      }
      const saved = JSON.parse(diskState) as UserMemoryStore
      expect(saved.preferences).toHaveLength(2)
      expect(saved.preferences.map((p) => p.value).sort()).toEqual([
        "突然 -> 忽地",
        "突然 -> 猛地",
      ])
    })
  })
})
