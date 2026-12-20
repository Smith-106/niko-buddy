import { describe, expect, it } from "vitest"
import { normalizeChapterSnapshot } from "../chapter/chapter-snapshot-normalize"
import {
  extractPhysicalContinuitySlicesFromText,
  filterPromptSecretKnowledge,
  mergeChapterPhysicalSlices,
  reconcileCharacterClaims,
  type CharacterClaim,
} from "./physical-continuity-extractor"

function makeSnap(chapterNumber: number, overrides: Record<string, unknown> = {}) {
  const snap = normalizeChapterSnapshot({
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    ...overrides,
  })
  if (!snap) throw new Error(`Failed to normalize chapter ${chapterNumber}`)
  return snap
}

describe("physical-continuity-extractor (Wave 28 branch coverage)", () => {
  it("covers non-finite Arabic number overflow across counts/timeline and Chinese tens with/without leading digit", () => {
    const huge = "9".repeat(320)
    const text = [
      `共有${huge}人，增援${huge}人，离队${huge}人，第${huge}天启程。`,
      "随后清点共有十五人，后来又汇合二十五人。",
    ].join("\n")
    const slices = extractPhysicalContinuitySlicesFromText(text, 2)
    expect(slices.setCountSnapshots).toEqual([{ ref: "party:队伍", chapter: 2, count: 15 }])
    expect(slices.explainedCountDeltas["party:队伍"]).toBe(25)
    expect(slices.latestDayAnchor).toBeUndefined()
  })

  it("ignores NON_CHAR_PREFIXES in heuristic verb and threshold-outside detection", () => {
    const slices = extractPhysicalContinuitySlicesFromText(
      "众人说道快走。门外传来众人的声音。",
      1,
    )
    expect(slices.presenceEvents).toEqual([])
    expect(slices.locationAtEnd).toEqual({})
  })

  it("covers departed speech fallback label, reentry without transition verb, and cross-scene location update", () => {
    const departedSlice = extractPhysicalContinuitySlicesFromText(
      "林渊说道：我一直在这里。",
      2,
      {
        knownCharacters: ["林渊"],
        priorPresence: { 林渊: { location: "", status: "departed", chapter: 1 } },
      },
    )
    expect(departedSlice.presenceEvents).toEqual([
      { ref: "character:林渊", chapter: 2, location: "已离场" },
      { ref: "character:林渊", chapter: 2, location: "同场景发言" },
    ])

    // 折返属于 ENTRANCE_REENTRY_RE 但不在 TRANSITION_VERB_RE；跨 --- 场景切换无转移/重入动词
    const moveSlice = extractPhysicalContinuitySlicesFromText(
      "林渊在青云城。林渊折返古刹阁。\n---\n林渊身处黑风林。",
      3,
      { knownCharacters: ["林渊"], knownLocations: ["青云城", "古刹阁", "黑风林"] },
    )
    expect(moveSlice.locationAtEnd["林渊"]).toBe("黑风林")
    expect(moveSlice.reconciledCount).toBeGreaterThanOrEqual(2)
  })

  it("covers default-open container take, barrier open action, and crossing unclosed barrier", () => {
    const slices = extractPhysicalContinuitySlicesFromText(
      "林渊从木箱取出玉佩。林渊推开北城门。林渊穿过北城门。林渊穿过南城门。",
      1,
      { knownCharacters: ["林渊"] },
    )
    expect(slices.containerEvents).toEqual([])
    expect(slices.barrierEvents).toEqual([{ ref: "barrier:北城门", chapter: 1, isOpen: true }])
    expect(slices.reconciledCount).toBeGreaterThanOrEqual(1)
  })

  it("covers filterPromptSecretKnowledge rule without secretTerms", () => {
    const out = filterPromptSecretKnowledge(
      ["古玉藏在密室", "今日天气晴朗"],
      "林渊",
      [{ character: "林渊", secret: "古玉" }],
    )
    expect(out).toEqual(["今日天气晴朗"])
  })

  it("covers reconcileCharacterClaims same-chapter grade/confidence tiebreakers and next-value death conflict", () => {
    const claims: CharacterClaim[] = [
      { ref: "character:林渊", character: "林渊", category: "ability", key: "境界", value: "练气期", sourceChapter: 1, confidence: 0.3, grade: "rumor" },
      { ref: "character:林渊", character: "林渊", category: "ability", key: "境界", value: "金丹期", sourceChapter: 1, confidence: 0.82, grade: "canon" },
      { ref: "character:林渊", character: "林渊", category: "ability", key: "境界", value: "筑基期", sourceChapter: 1, confidence: 0.95, grade: "canon" },
      { ref: "character:苏璃", character: "苏璃", category: "status", key: "生死", value: "存活", sourceChapter: 1, confidence: 0.6, grade: "observed" },
      { ref: "character:苏璃", character: "苏璃", category: "status", key: "生死", value: "已死", sourceChapter: 2, confidence: 0.6, grade: "observed" },
    ]
    const result = reconcileCharacterClaims(claims)
    // 同章按 grade -> confidence 排序，筑基期(0.95)胜出成为 active，金丹期(0.82)与其冲突，练气期(rumor)被抑制
    expect(result.suppressedRumorConflicts).toBe(1)
    const deathConflict = result.conflicts.find((c) => c.character === "苏璃")
    expect(deathConflict?.severity).toBe("critical")
    expect(result.resolvedClaims.find((c) => c.character === "林渊")?.value).toBe("筑基期")
  })

  it("covers mergeChapterPhysicalSlices locationless dead/departed, non-matching knowledge/death state lines, invalid priorTexts, and omitted currentChapter/currentText", () => {
    // 空快照且省略 currentChapter / currentText -> targetChapter = 1
    const emptyMerged = mergeChapterPhysicalSlices([])
    expect(emptyMerged.chapter).toBe(1)
    expect(emptyMerged.presenceEvents).toEqual([])

    const snap1 = makeSnap(1, {
      characters: ["王五", "赵六"],
      summary: "王五身亡。赵六已经离开。",
      knowledgeChanges: ["王五得知了暗道出口"],
      characterStateChanges: ["：已死"],
    })
    const merged = mergeChapterPhysicalSlices([snap1], "   ", undefined, {
      priorTexts: [
        { chapter: 0, text: "无效章号" },
        { chapter: 1, text: "   " },
      ],
    })
    expect(merged.chapter).toBe(2)
    expect(merged.deadCharacters).toContain("王五")
    expect(merged.departedCharacters).toContain("赵六")
    expect(merged.locationAtEnd).toEqual({})
  })
})
