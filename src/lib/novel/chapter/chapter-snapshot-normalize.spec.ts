import { describe, expect, it } from "vitest"
import {
  buildAliasMapsFromSnapshot,
  buildSnapshotRevisionId,
  ensureSnapshotIdentity,
  inferSnapshotSourceSequence,
  inferSnapshotSourceType,
  normalizeChapterSnapshot,
  normalizeEntityFlags,
  normalizeModalityFacts,
  normalizePositiveInteger,
  normalizeSnapshotAliasRecord,
  normalizeSnapshotDetailRecord,
  normalizeSnapshotList,
  normalizeSnapshotText,
  normalizeValidationWarnings,
} from "./chapter-snapshot-normalize"
import type { ChapterSnapshot } from "./chapter-ingest"

describe("normalizeSnapshotText", () => {
  it("keeps strings and stringifies numbers/booleans, everything else becomes empty", () => {
    expect(normalizeSnapshotText("abc")).toBe("abc")
    expect(normalizeSnapshotText(42)).toBe("42")
    expect(normalizeSnapshotText(true)).toBe("true")
    expect(normalizeSnapshotText(null)).toBe("")
    expect(normalizeSnapshotText(undefined)).toBe("")
    expect(normalizeSnapshotText({})).toBe("")
    expect(normalizeSnapshotText([])).toBe("")
  })
})

describe("normalizePositiveInteger", () => {
  it("returns positive integers only", () => {
    expect(normalizePositiveInteger(5)).toBe(5)
    expect(normalizePositiveInteger("7")).toBe(7)
    expect(normalizePositiveInteger(0)).toBeUndefined()
    expect(normalizePositiveInteger(-3)).toBeUndefined()
    // parseChapterNumber accepts any finite positive number (integer check is not applied)
    expect(normalizePositiveInteger(1.5)).toBe(1.5)
    expect(normalizePositiveInteger("abc")).toBeUndefined()
    expect(normalizePositiveInteger(null)).toBeUndefined()
    expect(normalizePositiveInteger(Number.NaN)).toBeUndefined()
  })
})

describe("normalizeSnapshotList", () => {
  it("normalizes array items, trims and drops empties", () => {
    expect(normalizeSnapshotList([" a ", " b", "", 3, null, "  "])).toEqual(["a", "b", "3"])
  })

  it("wraps a single value into a list", () => {
    expect(normalizeSnapshotList("solo")).toEqual(["solo"])
    expect(normalizeSnapshotList(9)).toEqual(["9"])
  })

  it("returns empty list for empty/absent values", () => {
    expect(normalizeSnapshotList(undefined)).toEqual([])
    expect(normalizeSnapshotList("")).toEqual([])
    expect(normalizeSnapshotList("   ")).toEqual([])
    expect(normalizeSnapshotList({})).toEqual([])
  })
})

describe("normalizeSnapshotAliasRecord", () => {
  it("builds a trimmed alias record, dropping empty aliases and names", () => {
    expect(normalizeSnapshotAliasRecord({ " 菜月昴 ": [" 昴 ", ""], "": ["x"] })).toEqual({ 菜月昴: ["昴"] })
  })

  it("returns undefined for absent / non-object / empty record", () => {
    expect(normalizeSnapshotAliasRecord(undefined)).toBeUndefined()
    expect(normalizeSnapshotAliasRecord("x")).toBeUndefined()
    expect(normalizeSnapshotAliasRecord([])).toBeUndefined()
    expect(normalizeSnapshotAliasRecord({ a: [] })).toBeUndefined()
  })
})

describe("buildAliasMapsFromSnapshot", () => {
  it("builds NameAliasMap entries from characterAliases, skipping blank canonical names", () => {
    const maps = buildAliasMapsFromSnapshot({
      characterAliases: { 菜月昴: ["昴"], "": ["x"] },
    } as unknown as ChapterSnapshot)
    expect(maps).toBeDefined()
    expect(maps!.map((m) => m.canonical)).toEqual(["菜月昴"])
  })

  it("returns undefined when no aliases", () => {
    expect(buildAliasMapsFromSnapshot({} as unknown as ChapterSnapshot)).toBeUndefined()
    expect(buildAliasMapsFromSnapshot({ characterAliases: {} } as unknown as ChapterSnapshot)).toBeUndefined()
    // null-valued alias entry exercises the `aliases ?? []` guard
    const withNull = buildAliasMapsFromSnapshot({ characterAliases: { 菜月昴: null } } as unknown as ChapterSnapshot)
    expect(withNull).toBeDefined()
  })
})

describe("normalizeEntityFlags / normalizeValidationWarnings / normalizeSnapshotDetailRecord", () => {
  it("normalizes entity flags to booleans", () => {
    expect(normalizeEntityFlags({ a: 1, b: 0, "": true })).toEqual({ a: true, b: false })
    expect(normalizeEntityFlags(undefined)).toBeUndefined()
    expect(normalizeEntityFlags("x")).toBeUndefined()
  })

  it("normalizes validation warnings, keeping only known types with messages", () => {
    expect(normalizeValidationWarnings([
      { type: "entity_new", message: " 新角色: 阿宁 " },
      { type: "canon_conflict", message: "冲突" },
      { type: "bogus", message: "忽略" },
      { message: "no type" },
      null,
      "string",
    ])).toEqual([
      { type: "entity_new", message: "新角色: 阿宁" },
      { type: "canon_conflict", message: "冲突" },
    ])
    expect(normalizeValidationWarnings([{ type: "entity_new", message: "  " }])).toBeUndefined()
    expect(normalizeValidationWarnings("nope")).toBeUndefined()
  })

  it("passes through detail records as-is", () => {
    const details = { 阿宁: { identity: "主角" } }
    expect(normalizeSnapshotDetailRecord(details)).toBe(details)
    expect(normalizeSnapshotDetailRecord(null)).toBeUndefined()
    expect(normalizeSnapshotDetailRecord([])).toBeUndefined()
  })
})

describe("normalizeChapterSnapshot", () => {
  it("returns null for non-object payloads", () => {
    expect(normalizeChapterSnapshot(null)).toBeNull()
    expect(normalizeChapterSnapshot("x")).toBeNull()
    expect(normalizeChapterSnapshot([])).toBeNull()
    expect(normalizeChapterSnapshot(undefined)).toBeNull()
  })

  it("normalizes a full payload into a ChapterSnapshot", () => {
    const snapshot = normalizeChapterSnapshot({
      chapterId: "chapter-3",
      chapterNumber: "3",
      chapterTitle: "第3章 夜",
      summary: "摘要",
      characters: ["阿宁"],
      characterAliases: { 阿宁: ["宁"] },
      locations: ["码头"],
      organizations: ["商会"],
      items: ["剑"],
      events: ["大战"],
      characterStateChanges: ["阿宁：受伤"],
      relationshipChanges: [],
      knowledgeChanges: ["阿宁知道秘密"],
      foreshadowingChanges: ["新增：黑剑-伏笔"],
      newCanonFacts: ["阿宁是主角"],
      timelineEvents: ["第三天：出发"],
      conflicts: ["对峙"],
      endingHook: "钩子",
      graphNodes: ["角色:阿宁"],
      graphEdges: ["阿宁->出场于->码头"],
      sourceType: "chapter",
      sourceSequence: 3,
      revision: 2,
      snapshotId: "chapter-3-r2",
      supersedes: "chapter-3-r1",
      isHistorical: false,
      entityIsNew: { 阿宁: true },
      validationWarnings: [{ type: "entity_new", message: "新角色" }],
      memorySyncedAt: "2026-06-09T00:00:00.000Z",
      characterDetails: { 阿宁: { identity: "主角" } },
      itemDetails: { 剑: { holder: "阿宁" } },
    } as unknown as Record<string, unknown>, { chapterId: "chapter-3", chapterNumber: 3 })

    expect(snapshot).not.toBeNull()
    expect(snapshot!.chapterId).toBe("chapter-3")
    expect(snapshot!.chapterNumber).toBe(3)
    expect(snapshot!.summary).toBe("摘要")
    expect(snapshot!.characters).toEqual(["阿宁"])
    expect(snapshot!.characterAliases).toEqual({ 阿宁: ["宁"] })
    expect(snapshot!.sourceType).toBe("chapter")
    expect(snapshot!.revision).toBe(2)
    expect(snapshot!.entityIsNew).toEqual({ 阿宁: true })
    expect(snapshot!.validationWarnings).toEqual([{ type: "entity_new", message: "新角色" }])
    expect(snapshot!.characterDetails).toEqual({ 阿宁: { identity: "主角" } })
  })

  it("applies fallback chapterId/chapterNumber and rejects invalid sourceType", () => {
    const snapshot = normalizeChapterSnapshot({ summary: "s" }, { chapterId: "chapter-9", chapterNumber: 9 })
    expect(snapshot).not.toBeNull()
    expect(snapshot!.chapterId).toBe("chapter-9")
    expect(snapshot!.chapterNumber).toBe(9)
    expect(snapshot!.sourceType).toBeUndefined()

    const weird = normalizeChapterSnapshot({ chapterNumber: 2, sourceType: "bogus" }, { chapterId: "x", chapterNumber: 2 })
    expect(weird!.sourceType).toBeUndefined()
  })

  it("derives default chapterId from chapterNumber", () => {
    const snapshot = normalizeChapterSnapshot({ chapterNumber: 4 })
    expect(snapshot!.chapterId).toBe("chapter-4")
  })

  it("falls back to 0 when chapterNumber is missing entirely and no fallback is provided", () => {
    const snapshot = normalizeChapterSnapshot({ summary: "s" })
    expect(snapshot).not.toBeNull()
    expect(snapshot!.chapterNumber).toBe(0)
    expect(snapshot!.chapterId).toBe("chapter-0")
  })
})

describe("identity helpers", () => {
  it("infers source type and sequence from sign/magnitude of chapterNumber", () => {
    expect(inferSnapshotSourceType({ chapterNumber: 5 })).toBe("chapter")
    expect(inferSnapshotSourceType({ chapterNumber: -2 })).toBe("outline")
    expect(inferSnapshotSourceSequence({ chapterNumber: -12 })).toBe(12)
    expect(inferSnapshotSourceSequence({ chapterNumber: 7 })).toBe(7)
  })

  it("builds snapshot revision ids", () => {
    expect(buildSnapshotRevisionId({ chapterId: "chapter-1" }, 3)).toBe("chapter-1-r3")
  })

  it("ensureSnapshotIdentity fills defaults and honors overrides", () => {
    const base = {
      chapterId: "chapter-1",
      chapterNumber: 1,
      summary: "",
      characters: [],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    } as unknown as ChapterSnapshot

    const identified = ensureSnapshotIdentity(base)
    expect(identified.sourceType).toBe("chapter")
    expect(identified.sourceSequence).toBe(1)
    expect(identified.revision).toBe(1)
    expect(identified.snapshotId).toBe("chapter-1-r1")
    expect(identified.isHistorical).toBe(false)

    const overridden = ensureSnapshotIdentity(base, {
      sourceType: "outline",
      sourceSequence: 9,
      revision: 4,
      snapshotId: "outline-9-r4",
      supersedes: "old",
      isHistorical: true,
    })
    expect(overridden.sourceType).toBe("outline")
    expect(overridden.sourceSequence).toBe(9)
    expect(overridden.revision).toBe(4)
    expect(overridden.supersedes).toBe("old")
    expect(overridden.isHistorical).toBe(true)

    const preserved = ensureSnapshotIdentity({ ...base, sourceType: "outline", sourceSequence: 3, revision: 2, snapshotId: "id", supersedes: "s", isHistorical: true })
    expect(preserved.sourceType).toBe("outline")
    expect(preserved.sourceSequence).toBe(3)
    expect(preserved.revision).toBe(2)
    expect(preserved.supersedes).toBe("s")
    expect(preserved.isHistorical).toBe(true)
  })
})

describe("W1 补强：normalizeModalityFacts 模态三元组清洗", () => {
  it("非数组/空数组返回 undefined", () => {
    expect(normalizeModalityFacts(undefined)).toBeUndefined()
    expect(normalizeModalityFacts(null)).toBeUndefined()
    expect(normalizeModalityFacts([])).toBeUndefined()
    expect(normalizeModalityFacts("belief")).toBeUndefined()
  })

  it("清洗三元组：空 subject/object 丢弃，predicate 缺省回退“认为”", () => {
    expect(
      normalizeModalityFacts([
        { subject: "林烬", predicate: "相信", object: "明早出发" },
        { subject: "", predicate: "怀疑", object: "x" },
        { subject: "苏遥", predicate: "", object: "无异常" },
        { subject: "旁白", object: "" },
        null,
        "str",
        42,
        ["not", "object"],
      ]),
    ).toEqual([
      { subject: "林烬", predicate: "相信", object: "明早出发" },
      { subject: "苏遥", predicate: "认为", object: "无异常" },
    ])
  })

  it("全部被丢弃时返回 undefined", () => {
    expect(normalizeModalityFacts([{ subject: "", object: "" }])).toBeUndefined()
    expect(normalizeModalityFacts([null])).toBeUndefined()
  })

  it("数字/布尔 subject 与 object 被字符串化后保留", () => {
    expect(normalizeModalityFacts([{ subject: 42, predicate: "记得", object: true }])).toEqual([
      { subject: "42", predicate: "记得", object: "true" },
    ])
  })
})

describe("Issue #183.4: normalizeCharacterStateChanges & normalizeForeshadowingChanges", () => {
  it("supports both legacy strings and structured characterStateChanges objects without dropping rich fields", () => {
    const snap = normalizeChapterSnapshot({
      chapterNumber: 1,
      characterStateChanges: [
        "阿宁：受伤",
        { character: "林晚", status: "突破筑基", location: "青云峰", detail: "灵气稳固" },
        { characterName: "周守业", field: "位置", from: "码头", to: "南城暗巷", equipment: ["黑剑", "断印"] },
        { name: "苏未晞" },
        { summary: "众人撤离码头" },
        {},
        "阿宁：受伤",
      ],
    })
    expect(snap?.characterStateChanges).toEqual([
      "阿宁：受伤",
      "林晚：突破筑基；位置：青云峰；灵气稳固",
      "周守业：位置：码头 -> 南城暗巷；装备：黑剑、断印",
      "苏未晞",
      "众人撤离码头",
    ])
  })

  it("supports both legacy strings and structured foreshadowingChanges objects across plant/advance/resolve/abandon", () => {
    const snap = normalizeChapterSnapshot({
      chapterNumber: 1,
      foreshadowingChanges: [
        "新增伏笔：黑剑-佩剑伏笔",
        { id: "fs-1", title: "锈钥匙", action: "plant", detail: "藏于旧屋暗格" },
        { clue: "青铜古印", status: "advanced", summary: "印底显现裂纹" },
        { foreshadowing: "黑剑来历", action: "resolved", description: "前代宗主遗剑" },
        { id: "fs-old", action: "abandon", note: "支线收束放弃" },
        { title: "推进伏笔：旧信", detail: "字迹呼应" },
        { detail: "码头黑影闪过" },
        {},
      ],
    })
    expect(snap?.foreshadowingChanges).toEqual([
      "新增伏笔：黑剑-佩剑伏笔",
      "新增伏笔：锈钥匙-藏于旧屋暗格",
      "推进伏笔：青铜古印-印底显现裂纹",
      "回收伏笔：黑剑来历-前代宗主遗剑",
      "废弃伏笔：fs-old-支线收束放弃",
      "推进伏笔：旧信-字迹呼应",
      "新增伏笔：码头黑影闪过",
    ])
  })

  it("wires structured characterStateChanges & foreshadowingChanges through normalizeChapterSnapshot", () => {
    const snap = normalizeChapterSnapshot({
      chapterNumber: 12,
      characterStateChanges: [{ character: "林晚", change: "左臂负伤", location: "旧码头" }],
      foreshadowingChanges: [{ title: "锈钥匙", action: "advance", detail: "现身密室门锁" }],
      timelineEvents: [
        "天元三年春：初入青云宗",
        { date: "天元三年秋", summary: "宗门大比夺魁" },
        { event: "夜探藏经阁" },
        { time: "三日后", description: "暗流涌动" },
      ],
    })
    expect(snap?.characterStateChanges).toEqual(["林晚：左臂负伤；位置：旧码头"])
    expect(snap?.foreshadowingChanges).toEqual(["推进伏笔：锈钥匙-现身密室门锁"])
    expect(snap?.timelineEvents).toEqual([
      "天元三年春：初入青云宗",
      "天元三年秋：宗门大比夺魁",
      "夜探藏经阁",
      "三日后：暗流涌动",
    ])
  })
})
