import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  appendExemplarABSample,
  buildPovCognition,
  appendRewriteRateASample,
  appendRoutingROISample,
  cognitionToContextText,
  emptyCognitionState,
  exemplarABStats,
  fromCanonGraph,
  loadCognitionState,
  mergeCognitionFromSnapshot,
  resolveCanonicalName,
  resolveChapterPovCharacter,
  resolveMatchingMap,
  rewriteRateABStats,
  saveCognitionFoldPreservingTelemetry,
  saveCognitionState,
  type CanonCognitionInput,
  type CognitionState,
} from "./character-cognition"
import { buildNameAliasMap } from "../book-analysis/alias-resolver"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { CanonFact } from "../canon/canon-graph-client"

// fromCanonGraph 经 canon-graph-client 引入 @tauri-apps/api/core（仅 import，
// 不调用 invoke）—— 与 canon-backfill.spec 同款 mock，避免依赖 Tauri 运行时。
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))

// buildPovCognition 唯一的取数口是 canon-graph-client 的 getFactsKnownBy（会打
// canon_facts_known_by invoke）。用部分 mock 只替换这一个函数，fromCanonGraph 等
// 仍走真实实现，既有用例零影响。
const getFactsKnownByStub = vi.hoisted(() => vi.fn())
vi.mock("../canon/canon-graph-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-graph-client")>()
  return { ...actual, getFactsKnownBy: getFactsKnownByStub }
})

// vi.hoisted: 内存文件系统 mock, 控制 save/loadCognitionState 与 A/B 埋点读写
// (走 @/commands/fs readFile/writeFileAtomic/createDirectory/fileExists,
// 同 aura-evolution.spec / emotion-ledger.spec 的 mock 模式)。
const fsMocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  return {
    files,
    readFile: vi.fn(async (p: string) => {
      const k = String(p).replace(/\\/g, "/")
      if (!files.has(k)) throw new Error(`ENOENT: ${p}`)
      return files.get(k)!
    }),
    writeFileAtomic: vi.fn(async (p: string, c: string) => {
      files.set(String(p).replace(/\\/g, "/"), c)
    }),
    createDirectory: vi.fn(async () => {}),
    fileExists: vi.fn(async (p: string) => {
      return files.has(String(p).replace(/\\/g, "/"))
    }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: fsMocks.readFile,
      writeFileAtomic: fsMocks.writeFileAtomic,
      createDirectory: fsMocks.createDirectory,
      fileExists: fsMocks.fileExists,
    
  }
})

beforeEach(() => {
  fsMocks.files.clear()
  vi.clearAllMocks()
})

function snapshotWith(changes: string[], characterAliases?: Record<string, string[]>): ChapterSnapshot {
  return {
    chapterNumber: 1,
    knowledgeChanges: changes,
    characterAliases,
  } as unknown as ChapterSnapshot
}

describe("resolveCanonicalName", () => {
  it("returns NFKC-normalized name when no alias map is provided", () => {
    // 菜月・昴 → NFKC + strip ・ → 菜月昴
    expect(resolveCanonicalName("菜月・昴")).toBe("菜月昴")
    expect(resolveCanonicalName("菜月昴")).toBe("菜月昴")
  })

  it("uses alias map canonical when matchesAnyAlias hits", () => {
    const map = buildNameAliasMap("菜月昴", ["昴", "菜月・昴"])
    expect(resolveCanonicalName("昴", map)).toBe("菜月昴")
    expect(resolveCanonicalName("菜月・昴", map)).toBe("菜月昴")
    expect(resolveCanonicalName("菜月昴", map)).toBe("菜月昴")
  })

  it("falls back to NFKC when alias map does not match", () => {
    const map = buildNameAliasMap("林动", ["小动"])
    // 昴 does not appear in 林动's alias map → NFKC fallback
    expect(resolveCanonicalName("菜月・昴", map)).toBe("菜月昴")
  })

  it("returns empty string for blank names (trimmed empty guard)", () => {
    expect(resolveCanonicalName("")).toBe("")
    expect(resolveCanonicalName("   ")).toBe("")
  })
})

describe("resolveMatchingMap", () => {
  it("finds the matching map across multiple characters", () => {
    const maps = [
      buildNameAliasMap("林动", ["小动"]),
      buildNameAliasMap("菜月昴", ["昴", "菜月・昴"]),
    ]
    const matched = resolveMatchingMap("菜月・昴", maps)
    expect(matched?.canonical).toBe("菜月昴")
  })

  it("returns undefined when no map matches", () => {
    const maps = [buildNameAliasMap("林动", ["小动"])]
    expect(resolveMatchingMap("菜月・昴", maps)).toBeUndefined()
  })

  it("returns undefined for empty alias map list", () => {
    expect(resolveMatchingMap("菜月昴", undefined)).toBeUndefined()
    expect(resolveMatchingMap("菜月昴", [])).toBeUndefined()
  })

  it("returns undefined for a blank name even when maps exist", () => {
    const maps = [buildNameAliasMap("林动", ["小动"])]
    expect(resolveMatchingMap("  ", maps)).toBeUndefined()
  })
})

describe("mergeCognitionFromSnapshot identity resolution", () => {
  it("folds 菜月昴 / 菜月・昴 / 昴 onto one CharacterCognition entry via alias map", () => {
    const aliasMaps = [buildNameAliasMap("菜月昴", ["昴", "菜月・昴"])]
    const snapshot = snapshotWith(
      [
        "菜月昴知道真相",
        "菜月・昴意识到危险",
        "昴察觉到气息",
      ],
      { 菜月昴: ["昴", "菜月・昴"] },
    )

    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot, aliasMaps)

    expect(result.characters).toHaveLength(1)
    expect(result.characters[0].character).toBe("菜月昴")
    expect(result.characters[0].knows).toEqual(
      expect.arrayContaining(["真相", "危险", "气息"]),
    )
    expect(result.characters[0].doesNotKnow).toHaveLength(0)
  })

  it("folds 菜月・昴 onto 菜月昴 via NFKC fallback when no alias map is provided", () => {
    const snapshot = snapshotWith([
      "菜月昴知道真相",
      "菜月・昴意识到危险",
    ])

    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)

    expect(result.characters).toHaveLength(1)
    expect(result.characters[0].character).toBe("菜月昴")
    expect(result.characters[0].knows).toEqual(
      expect.arrayContaining(["真相", "危险"]),
    )
  })

  it("does not split cognition across alias variants (regression for S4 TASK-001)", () => {
    const aliasMaps = [buildNameAliasMap("菜月昴", ["昴", "菜月・昴"])]
    const snapshot = snapshotWith(
      [
        "菜月昴不知道暗号",
        "菜月・昴知道暗号",
      ],
      { 菜月昴: ["昴", "菜月・昴"] },
    )

    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot, aliasMaps)

    expect(result.characters).toHaveLength(1)
    // 菜月昴 first does-not-know 暗号, then knows 暗号 → doesNotKnow should drop it
    expect(result.characters[0].character).toBe("菜月昴")
    expect(result.characters[0].doesNotKnow).not.toContain("暗号")
    expect(result.characters[0].knows).toContain("暗号")
  })

  it("keeps distinct characters separate when no alias overlap", () => {
    const snapshot = snapshotWith([
      "林动知道武学",
      "林动不知道真相",
    ])

    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)

    expect(result.characters).toHaveLength(1)
    expect(result.characters[0].character).toBe("林动")
  })

  it("records reader-knows and skips blank/whitespace changes", () => {
    const snapshot = snapshotWith(["", "   ", "读者知道了关键线索"])
    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)
    expect(result.readerKnows).toEqual(["关键线索"])
    expect(result.lastUpdatedChapter).toBe(1)
  })

  it("does not duplicate reader-knows entries", () => {
    const snapshot = snapshotWith(["读者知道真相", "读者知道真相"])
    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)
    expect(result.readerKnows).toEqual(["真相"])
  })

  it("ignores changes matching no knowledge pattern (knowMatch/extra fallthrough)", () => {
    const snapshot = snapshotWith(["一阵风吹过门缝", "读者知道背景设定"])
    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)
    expect(result.characters).toHaveLength(0)
    expect(result.readerKnows).toEqual(["背景设定"])
  })

  it("does not re-push a know entry the character already knows (knowRegex dedupe)", () => {
    const snapshot = snapshotWith(["林动知道武学", "林动知道武学"])
    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)
    expect(result.characters[0].knows).toEqual(["武学"])
  })

  it("does not re-push a know entry already known via extra-know pattern", () => {
    const snapshot = snapshotWith(["林动知道密语", "林动得知密语"])
    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)
    expect(result.characters[0].knows).toEqual(["密语"])
    expect(result.characters[0].doesNotKnow).toHaveLength(0)
  })

  it("dedupes doesNotKnow entries", () => {
    const snapshot = snapshotWith(["林动不知道真相", "林动不知道真相"])
    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)
    expect(result.characters[0].doesNotKnow).toEqual(["真相"])
  })

  it("extra-know pattern promotes info from doesNotKnow to knows", () => {
    const snapshot = snapshotWith(["林动不知道密语", "林动得知密语"])
    const result = mergeCognitionFromSnapshot(emptyCognitionState(), snapshot)
    expect(result.characters[0].knows).toContain("密语")
    expect(result.characters[0].doesNotKnow).not.toContain("密语")
  })

  it("merges onto existing state without mutating it, keeps max chapter", () => {
    const current: CognitionState = {
      characters: [{ character: "林动", knows: ["武学"], doesNotKnow: [] }],
      readerKnows: ["旧线索"],
      lastUpdatedChapter: 2,
    }
    const result = mergeCognitionFromSnapshot(
      current,
      snapshotWith(["林动知道新事"]),
    )
    expect(result.lastUpdatedChapter).toBe(2)
    expect(current.characters[0].knows).toEqual(["武学"])
    expect(result.characters[0].knows).toEqual(["武学", "新事"])
    expect(result.readerKnows).toEqual(["旧线索"])
  })
})

describe("saveCognitionState / loadCognitionState (fs mock)", () => {
  it("roundtrips state through the mock filesystem", async () => {
    const state: CognitionState = {
      characters: [{ character: "林动", knows: ["武学"], doesNotKnow: ["真相"] }],
      readerKnows: ["背景"],
      lastUpdatedChapter: 3,
    }
    await saveCognitionState("/proj", state)
    expect(await loadCognitionState("/proj")).toEqual(state)
  })

  it("returns null when the cognition file does not exist", async () => {
    expect(await loadCognitionState("/missing-proj")).toBeNull()
  })

  it("returns null when the cognition file is empty/whitespace", async () => {
    fsMocks.files.set("/empty-proj/.novel/cognition-state.json", "   ")
    expect(await loadCognitionState("/empty-proj")).toBeNull()
  })

  it("throws a descriptive error for corrupt JSON", async () => {
    fsMocks.files.set("/bad-proj/.novel/cognition-state.json", "{not json")
    await expect(loadCognitionState("/bad-proj")).rejects.toThrow(
      /Failed to parse cognition-state.json/,
    )
  })

  it("stringifies non-Error parse failures (defensive String(err) path)", async () => {
    fsMocks.files.set("/bad-proj/.novel/cognition-state.json", "{}")
    const parseSpy = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw "boom"
    })
    try {
      await expect(loadCognitionState("/bad-proj")).rejects.toThrow(
        /Failed to parse cognition-state.json: boom/,
      )
    } finally {
      parseSpy.mockRestore()
    }
  })
})

describe("appendRoutingROISample", () => {
  it("appends a sample, creating minimal state when the file is absent", async () => {
    await appendRoutingROISample("/roi-proj", {
      variant: "enabled",
      irrelevantRatio: 0.1,
      chapterId: "3",
      timestamp: "t1",
    })
    const saved = await loadCognitionState("/roi-proj")
    expect(saved?.characters).toEqual([])
    expect(saved?.routingROIBuckets).toHaveLength(1)
    expect(saved?.routingROIBuckets?.[0]).toMatchObject({
      variant: "enabled",
      irrelevantRatio: 0.1,
      chapterId: "3",
    })
  })

  it("appends to existing buckets and caps at 1024 (drops oldest)", async () => {
    const state: CognitionState = {
      characters: [],
      readerKnows: [],
      lastUpdatedChapter: 0,
      routingROIBuckets: [],
    }
    for (let i = 0; i < 1024; i++) {
      state.routingROIBuckets!.push({
        variant: "disabled",
        irrelevantRatio: i / 100,
        chapterId: "c",
        timestamp: `t${i}`,
      })
    }
    await saveCognitionState("/roi-cap", state)
    await appendRoutingROISample("/roi-cap", {
      variant: "enabled",
      irrelevantRatio: 0.5,
      chapterId: "c",
      timestamp: "t1024",
    })
    const saved = await loadCognitionState("/roi-cap")
    expect(saved?.routingROIBuckets).toHaveLength(1024)
    expect(saved?.routingROIBuckets?.[0].timestamp).toBe("t1")
    expect(saved?.routingROIBuckets?.[1023].timestamp).toBe("t1024")
  })

  it("swallows non-fatal write failures", async () => {
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    await expect(
      appendRoutingROISample("/roi-fail", {
        variant: "enabled",
        irrelevantRatio: 0.1,
        chapterId: "3",
        timestamp: "t1",
      }),
    ).resolves.toBeUndefined()
  })
})

describe("appendExemplarABSample / exemplarABStats", () => {
  it("appends exemplar samples and computes per-variant averages", async () => {
    await appendExemplarABSample("/ex-proj", {
      variant: "enabled",
      score: 5,
      chapterId: "1",
      timestamp: "t1",
    })
    await appendExemplarABSample("/ex-proj", {
      variant: "disabled",
      score: 3,
      chapterId: "1",
      timestamp: "t2",
    })
    await appendExemplarABSample("/ex-proj", {
      variant: "enabled",
      score: 4,
      chapterId: "1",
      timestamp: "t3",
    })
    const saved = await loadCognitionState("/ex-proj")
    expect(saved?.exemplarABuckets).toHaveLength(3)
    const stats = exemplarABStats(saved)
    expect(stats.enabledAvg).toBe(4.5)
    expect(stats.disabledAvg).toBe(3)
  })

  it("caps exemplar buckets at 1024 (drops oldest)", async () => {
    const state: CognitionState = {
      characters: [],
      readerKnows: [],
      lastUpdatedChapter: 0,
      exemplarABuckets: [],
    }
    for (let i = 0; i < 1024; i++) {
      state.exemplarABuckets!.push({
        variant: "disabled",
        score: i % 5,
        chapterId: "c",
        timestamp: `t${i}`,
      })
    }
    await saveCognitionState("/ex-cap", state)
    await appendExemplarABSample("/ex-cap", {
      variant: "enabled",
      score: 5,
      chapterId: "c",
      timestamp: "t1024",
    })
    const saved = await loadCognitionState("/ex-cap")
    expect(saved?.exemplarABuckets).toHaveLength(1024)
    expect(saved?.exemplarABuckets?.[0].timestamp).toBe("t1")
    expect(saved?.exemplarABuckets?.[1023].timestamp).toBe("t1024")
  })

  it("returns null averages for null / missing / empty data", () => {
    expect(exemplarABStats(null)).toEqual({ enabledAvg: null, disabledAvg: null })
    expect(exemplarABStats(emptyCognitionState())).toEqual({
      enabledAvg: null,
      disabledAvg: null,
    })
    expect(
      exemplarABStats({ ...emptyCognitionState(), exemplarABuckets: [] }),
    ).toEqual({ enabledAvg: null, disabledAvg: null })
  })

  it("returns null average for the group without samples", () => {
    const stats = exemplarABStats({
      ...emptyCognitionState(),
      exemplarABuckets: [
        { variant: "disabled", score: 2, chapterId: "1", timestamp: "t1" },
      ],
    })
    expect(stats.enabledAvg).toBeNull()
    expect(stats.disabledAvg).toBe(2)
  })
})

describe("appendRewriteRateASample / rewriteRateABStats", () => {
  it("appends rewrite-rate samples and computes per-variant averages", async () => {
    await appendRewriteRateASample("/rr-proj", {
      variant: "disabled",
      rewriteRate: 0.4,
      chapterId: "1",
      timestamp: "t1",
    })
    await appendRewriteRateASample("/rr-proj", {
      variant: "enabled",
      rewriteRate: 0.2,
      chapterId: "1",
      timestamp: "t2",
    })
    const saved = await loadCognitionState("/rr-proj")
    expect(saved?.rewriteRateABuckets).toHaveLength(2)
    const stats = rewriteRateABStats(saved)
    expect(stats.enabledAvg).toBe(0.2)
    expect(stats.disabledAvg).toBe(0.4)
  })

  it("caps rewrite-rate buckets at 1024 (drops oldest)", async () => {
    const state: CognitionState = {
      characters: [],
      readerKnows: [],
      lastUpdatedChapter: 0,
      rewriteRateABuckets: [],
    }
    for (let i = 0; i < 1024; i++) {
      state.rewriteRateABuckets!.push({
        variant: "disabled",
        rewriteRate: i / 1000,
        chapterId: "c",
        timestamp: `t${i}`,
      })
    }
    await saveCognitionState("/rr-cap", state)
    await appendRewriteRateASample("/rr-cap", {
      variant: "enabled",
      rewriteRate: 0.5,
      chapterId: "c",
      timestamp: "t1024",
    })
    const saved = await loadCognitionState("/rr-cap")
    expect(saved?.rewriteRateABuckets).toHaveLength(1024)
    expect(saved?.rewriteRateABuckets?.[0].timestamp).toBe("t1")
    expect(saved?.rewriteRateABuckets?.[1023].timestamp).toBe("t1024")
  })

  it("returns null averages for null / missing / empty data", () => {
    expect(rewriteRateABStats(null)).toEqual({
      enabledAvg: null,
      disabledAvg: null,
    })
    expect(rewriteRateABStats(emptyCognitionState())).toEqual({
      enabledAvg: null,
      disabledAvg: null,
    })
    expect(
      rewriteRateABStats({ ...emptyCognitionState(), rewriteRateABuckets: [] }),
    ).toEqual({ enabledAvg: null, disabledAvg: null })
  })

  it("returns null average for the group without samples", () => {
    const stats = rewriteRateABStats({
      ...emptyCognitionState(),
      rewriteRateABuckets: [
        { variant: "enabled", rewriteRate: 0.1, chapterId: "1", timestamp: "t1" },
      ],
    })
    expect(stats.enabledAvg).toBe(0.1)
    expect(stats.disabledAvg).toBeNull()
  })
})

describe("cognitionToContextText", () => {
  it("returns empty string for an empty state", () => {
    expect(cognitionToContextText(emptyCognitionState())).toBe("")
  })

  it("returns empty string when only reader-knows is present is false (chars only)", () => {
    // readerKnows empty → 读者知道 line skipped
    const state: CognitionState = {
      characters: [{ character: "林动", knows: ["武学"], doesNotKnow: [] }],
      readerKnows: [],
      lastUpdatedChapter: 1,
    }
    expect(cognitionToContextText(state)).toBe("林动知道：武学")
  })

  it("formats characters and reader-knows lines", () => {
    const state: CognitionState = {
      characters: [
        { character: "林动", knows: ["武学"], doesNotKnow: [] },
        { character: "菜月昴", knows: [], doesNotKnow: ["真相"] },
      ],
      readerKnows: ["背景"],
      lastUpdatedChapter: 1,
    }
    expect(cognitionToContextText(state)).toBe(
      "林动知道：武学\n菜月昴不知道：真相\n读者知道：背景",
    )
  })
})


// ════════════════════════════════════════════════════════════════════════════
// T25 (F-13/A-04.4): fromCanonGraph — 从 canon 图读认知轴（VIEW only，默认快照
// 折叠路径 mergeCognitionFromSnapshot 完全不变）
// ════════════════════════════════════════════════════════════════════════════

function makeCanonEdge(overrides: Partial<CanonFact> & { id: string }): CanonFact {
  return {
    sourceId: "白砚",
    targetId: "轩辕剑",
    predicate: "OWNS",
    edgeKind: "world_fact",
    archived: false,
    ...overrides,
  }
}

describe("fromCanonGraph (T25 认知轴)", () => {
  it("maps per-POV facts into knows text with revealedAt suffix", () => {
    const entries: CanonCognitionInput[] = [
      {
        character: "白砚",
        facts: [makeCanonEdge({ id: "e1", revealedAt: 3 })],
      },
    ]
    expect(fromCanonGraph(entries)).toEqual([
      { character: "白砚", knows: ["白砚 OWNS 轩辕剑（第3章）"], doesNotKnow: [] },
    ])
  })

  it("suffix falls back validAt → sourceChapter → no suffix", () => {
    const entries: CanonCognitionInput[] = [
      {
        character: "甲",
        facts: [
          makeCanonEdge({ id: "e1", validAt: 2 }),
          makeCanonEdge({ id: "e2", sourceChapter: 7 }),
          makeCanonEdge({ id: "e3" }),
        ],
      },
    ]
    const [entry] = fromCanonGraph(entries)
    expect(entry!.knows).toEqual([
      "白砚 OWNS 轩辕剑（第2章）",
      "白砚 OWNS 轩辕剑（第7章）",
      "白砚 OWNS 轩辕剑",
    ])
  })

  it("folds the POV character name through alias maps", () => {
    const aliasMaps = [{ canonical: "白砚", aliases: ["小白"] }]
    const entries: CanonCognitionInput[] = [
      { character: "小白", facts: [makeCanonEdge({ id: "e1" })] },
    ]
    const [entry] = fromCanonGraph(entries, aliasMaps)
    expect(entry!.character).toBe("白砚")
  })

  it("deterministic order (chapter asc, id asc), dedup, archived skip, empty-facts entry kept", () => {
    const entries: CanonCognitionInput[] = [
      {
        character: "乙",
        facts: [
          makeCanonEdge({ id: "b", revealedAt: 4 }),
          makeCanonEdge({ id: "a", revealedAt: 4 }),
          makeCanonEdge({ id: "dup", revealedAt: 1 }),
          makeCanonEdge({ id: "dup", revealedAt: 1 }), // 渲染文本相同 → 去重
          makeCanonEdge({ id: "dead", revealedAt: 0, archived: true }),
        ],
      },
      { character: "丙", facts: [] },
    ]
    const result = fromCanonGraph(entries)
    expect(result[0]!.knows).toEqual([
      "白砚 OWNS 轩辕剑（第1章）",
      "白砚 OWNS 轩辕剑（第4章）", // a 在 b 前：同章按 id 码点序；重复文本已去重
    ])
    expect(result[0]!.doesNotKnow).toEqual([])
    // 零已知事实的 POV 显式保留（knows 空数组 = 该角色从 canon 无已知记录）。
    expect(result[1]).toEqual({ character: "丙", knows: [], doesNotKnow: [] })
  })

  it("fail-loud on handle leak: known_by slipping into the input throws (POV 防泄密兑底)", () => {
    const leaked = makeCanonEdge({ id: "e1" }) as unknown as CanonFact & { known_by?: string[] }
    leaked.known_by = ["乙"]
    expect(() => fromCanonGraph([{ character: "乙", facts: [leaked] }])).toThrow(/禁句柄外泄/)
  })
  it("buildPovCognition 按 POV 角色取已知事实并投影为认知轴", async () => {
    getFactsKnownByStub.mockResolvedValue([makeCanonEdge({ id: "e1", revealedAt: 3 })])
    const out = await buildPovCognition("proj-1", "白砚", 5)
    // 第四个实参 includeInvalidated 固定为 true（召回已失效窗口边）
    expect(getFactsKnownByStub).toHaveBeenCalledWith("proj-1", "白砚", 5, true)
    expect(out).toEqual([
      { character: "白砚", knows: ["白砚 OWNS 轩辕剑（第3章）"], doesNotKnow: [] },
    ])
  })
})

// ══════════════════════════════════════════════════════════════════════════
// P2-IMP-12 (M3a): resolveChapterPovCharacter — POV 真源落地（快照 povCharacter
// 人工声明 → 解析角色 id；无值 return null 保持降级契约）
// ══════════════════════════════════════════════════════════════════════════

describe("resolveChapterPovCharacter (P2-IMP-12 POV 真源)", () => {
  const seedSnapshot = (projectPath: string, chapterNumber: number, payload: Record<string, unknown>) => {
    const prefix = chapterNumber < 0
      ? `outline-${String(Math.abs(chapterNumber)).padStart(3, "0")}`
      : String(chapterNumber).padStart(3, "0")
    fsMocks.files.set(`${projectPath}/.novel/snapshots/${prefix}.snapshot.json`, JSON.stringify(payload))
  }

  it("povCharacter 存在 → 解析出规范角色 id（NFKC + 中点折叠）", async () => {
    seedSnapshot("/pov-proj", 1, { chapterNumber: 1, povCharacter: "菜月・昴" })
    await expect(resolveChapterPovCharacter("/pov-proj", 1)).resolves.toBe("菜月昴")
  })

  it("缺 povCharacter 声明 → null（世界层投影降级契约，绝不臆造 POV）", async () => {
    seedSnapshot("/pov-none", 2, { chapterNumber: 2, summary: "无声明" })
    await expect(resolveChapterPovCharacter("/pov-none", 2)).resolves.toBeNull()
  })

  it("空白声明 → null（trim 后为空视为未声明）", async () => {
    seedSnapshot("/pov-blank", 3, { chapterNumber: 3, povCharacter: "   " })
    await expect(resolveChapterPovCharacter("/pov-blank", 3)).resolves.toBeNull()
  })

  it("快照文件缺失 → null（不抛错，不阻断主链）", async () => {
    await expect(resolveChapterPovCharacter("/missing-pov-proj", 9)).resolves.toBeNull()
  })

  it("outline 章号（负数）→ outline-XXX 快照路径前缀同形解析", async () => {
    seedSnapshot("/pov-outline", -1, { chapterNumber: -1, povCharacter: "白砚" })
    await expect(resolveChapterPovCharacter("/pov-outline", -1)).resolves.toBe("白砚")
  })

  it("非字符串 povCharacter（脏数据）→ null（不臆造）", async () => {
    seedSnapshot("/pov-dirty", 4, { chapterNumber: 4, povCharacter: 42 })
    await expect(resolveChapterPovCharacter("/pov-dirty", 4)).resolves.toBeNull()
  })

  it("DEF-015: 非 ENOENT I/O 异常与损坏快照 JSON 必须 fail-closed 抛错，绝不静默伪装成无 POV", async () => {
    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(resolveChapterPovCharacter("/pov-eacces", 5)).rejects.toThrow("EACCES")

    fsMocks.files.set("/pov-corrupt/.novel/snapshots/006.snapshot.json", "{bad json")
    await expect(resolveChapterPovCharacter("/pov-corrupt", 6)).rejects.toThrow()
  })
})

describe("R2-M04 遥测桶保留与并发锁保护", () => {
  it("mergeCognitionFromSnapshot 浅拷贝透传已有遥测桶且缺失时不新增键", () => {
    const base = emptyCognitionState()
    const snap = {
      chapterId: "ch-1",
      chapterNumber: 1,
      summary: "",
      characters: ["林晚"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: ["林晚知道秘密"],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    } as ChapterSnapshot

    const mergedWithout = mergeCognitionFromSnapshot(base, snap)
    expect("routingROIBuckets" in mergedWithout).toBe(false)
    expect("exemplarABuckets" in mergedWithout).toBe(false)
    expect("rewriteRateABuckets" in mergedWithout).toBe(false)

    const withTelemetry: CognitionState = {
      ...base,
      routingROIBuckets: [{ variant: "enabled", irrelevantRatio: 0.1, chapterId: "1", timestamp: "t1" }],
      exemplarABuckets: [{ variant: "disabled", score: 4, chapterId: "1", timestamp: "t2" }],
      rewriteRateABuckets: [{ variant: "enabled", rewriteRate: 0.2, chapterId: "1", timestamp: "t3" }],
    }
    const mergedWith = mergeCognitionFromSnapshot(withTelemetry, snap)
    expect(mergedWith.routingROIBuckets).toEqual(withTelemetry.routingROIBuckets)
    expect(mergedWith.routingROIBuckets).not.toBe(withTelemetry.routingROIBuckets)
    expect(mergedWith.exemplarABuckets).toEqual(withTelemetry.exemplarABuckets)
    expect(mergedWith.rewriteRateABuckets).toEqual(withTelemetry.rewriteRateABuckets)
  })

  it("saveCognitionFoldPreservingTelemetry 写盘重放结果时保留磁盘已有 3 个遥测桶", async () => {
    await saveCognitionState("/fold-keep", {
      characters: [{ character: "旧", knows: ["旧事"], doesNotKnow: [] }],
      readerKnows: [],
      lastUpdatedChapter: 1,
      routingROIBuckets: [{ variant: "enabled", irrelevantRatio: 0.12, chapterId: "1", timestamp: "t1" }],
      exemplarABuckets: [{ variant: "enabled", score: 5, chapterId: "1", timestamp: "t2" }],
      rewriteRateABuckets: [{ variant: "disabled", rewriteRate: 0.3, chapterId: "1", timestamp: "t3" }],
    })
    await saveCognitionFoldPreservingTelemetry("/fold-keep", {
      characters: [{ character: "新", knows: ["新事"], doesNotKnow: [] }],
      readerKnows: ["读者事"],
      lastUpdatedChapter: 2,
    })
    const loaded = await loadCognitionState("/fold-keep")
    expect(loaded?.characters[0]?.character).toBe("新")
    expect(loaded?.routingROIBuckets).toHaveLength(1)
    expect(loaded?.exemplarABuckets).toHaveLength(1)
    expect(loaded?.rewriteRateABuckets).toHaveLength(1)
  })

  it("并发调用 3 个遥测追加函数在 withProjectionStoreWriteLock 串行化下不丢写", async () => {
    await Promise.all([
      appendRoutingROISample("/conc-tel", { variant: "enabled", irrelevantRatio: 0.1, chapterId: "1", timestamp: "t1" }),
      appendExemplarABSample("/conc-tel", { variant: "enabled", score: 5, chapterId: "1", timestamp: "t2" }),
      appendRewriteRateASample("/conc-tel", { variant: "disabled", rewriteRate: 0.25, chapterId: "1", timestamp: "t3" }),
    ])
    const loaded = await loadCognitionState("/conc-tel")
    expect(loaded?.routingROIBuckets).toHaveLength(1)
    expect(loaded?.exemplarABuckets).toHaveLength(1)
    expect(loaded?.rewriteRateABuckets).toHaveLength(1)
  })
})

describe("#195.7c 回归：新获知事实自动清除冲突或已解决的 misbelieves", () => {
  it("KNOW_RE 与 EXTRA_KNOW_RES 获知新真相后清除匹配/否定/同主语冲突误判，同时保留无关 misbelieves", () => {
    const initial: CognitionState = {
      characters: [
        {
          character: "林澈",
          knows: [],
          doesNotKnow: [],
          misbelieves: [
            "凶手是管家",
            "苏遥已死",
            "密室在东塔",
            "宝藏藏在北山",
            "林动是敌国奸细",
          ],
        },
      ],
      readerKnows: [],
      lastUpdatedChapter: 1,
    }

    const updated = mergeCognitionFromSnapshot(
      initial,
      snapshotWith([
        "林澈知道凶手其实是村长",
        "林澈得知苏遥没有死",
        "林澈意识到密室在东塔",
        "林澈察觉林动学会了剑法",
      ]),
    )

    const lin = updated.characters[0]!
    expect(lin.knows).toEqual(
      expect.arrayContaining(["凶手其实是村长", "苏遥没有死", "密室在东塔", "林动学会了剑法"]),
    )
    // 已解决/冲突的误判应被移除
    expect(lin.misbelieves).not.toContain("凶手是管家")
    expect(lin.misbelieves).not.toContain("苏遥已死")
    expect(lin.misbelieves).not.toContain("密室在东塔")
    // 无关误判必须保留
    expect(lin.misbelieves).toEqual(["宝藏藏在北山", "林动是敌国奸细"])
  })
})
