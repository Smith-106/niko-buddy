import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { EmotionLedgerStore } from "../character/character-state"
import type { EmotionalArcStore } from "../planning/emotional-arcs"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import type { SubplotBoardStore } from "../planning/subplot-board"

const mocks = vi.hoisted(() => ({
  loadEmotionalArcs: vi.fn<() => Promise<EmotionalArcStore>>(),
  emotionalArcsToContextText: vi.fn<(store: EmotionalArcStore) => string>(),
  loadSubplotBoard: vi.fn<() => Promise<SubplotBoardStore>>(),
  subplotBoardToContextText: vi.fn<(store: SubplotBoardStore) => string>(),
  loadResourceLedger: vi.fn<() => Promise<ResourceLedgerStore>>(),
  resourceLedgerToContextText: vi.fn<(store: ResourceLedgerStore) => string>(),
  loadEmotionLedger: vi.fn<() => Promise<EmotionLedgerStore>>(),
  emotionLedgerToContextText: vi.fn<(store: EmotionLedgerStore) => string>(),
  loadAuraEvolution: vi.fn(),
  auraEvolutionToContextText: vi.fn(),
  loadCognitionState: vi.fn(),
  cognitionToContextText: vi.fn(),
  foldEmotionalArc: vi.fn<(snaps: ChapterSnapshot[], ctx: { now: string }) => unknown>(),
  foldResourceLedger: vi.fn<(snaps: ChapterSnapshot[], ctx: { now: string }) => unknown>(),
  foldCognition: vi.fn<(snaps: ChapterSnapshot[], ctx: { now: string }) => unknown>(),
}))

vi.mock("../chapter/chapter-ingest", () => ({}))
vi.mock("../projection-status-ledger", () => ({
  PROJECTION_REGISTRY: {
    emotional_arc: { foldFromSnapshot: mocks.foldEmotionalArc },
    resource_ledger: { foldFromSnapshot: mocks.foldResourceLedger },
    cognition: { foldFromSnapshot: mocks.foldCognition },
  },
}))
vi.mock("../planning/emotional-arcs", () => ({
  loadEmotionalArcs: mocks.loadEmotionalArcs,
  emotionalArcsToContextText: mocks.emotionalArcsToContextText,
}))
vi.mock("../planning/subplot-board", () => ({
  loadSubplotBoard: mocks.loadSubplotBoard,
  subplotBoardToContextText: mocks.subplotBoardToContextText,
}))
vi.mock("../memory/resource-ledger", () => ({
  loadResourceLedger: mocks.loadResourceLedger,
  resourceLedgerToContextText: mocks.resourceLedgerToContextText,
}))
vi.mock("../planning/emotion-ledger", () => ({
  loadEmotionLedger: mocks.loadEmotionLedger,
  emotionLedgerToContextText: mocks.emotionLedgerToContextText,
}))
vi.mock("../character/aura-evolution", () => ({
  loadAuraEvolution: mocks.loadAuraEvolution,
  auraEvolutionToContextText: mocks.auraEvolutionToContextText,
}))
vi.mock("../character/character-cognition", () => ({
  loadCognitionState: mocks.loadCognitionState,
  cognitionToContextText: mocks.cognitionToContextText,
}))

import {
  readEmotionalArcsText,
  readEmotionLedgerText,
  readResourceLedgerText,
  readSubplotBoardText,
} from "./context-derived-stores"

function makeMinimalSnapshot(chapterNumber: number, itemDetails?: ChapterSnapshot["itemDetails"]): ChapterSnapshot {
  return {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    summary: `ch${chapterNumber}`,
    characters: [],
    characterAliases: {},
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
    entityIsNew: {},
    validationWarnings: [],
    ...(itemDetails !== undefined ? { itemDetails } : {}),
  }
}

describe("context-derived-stores (Wave 28 branch coverage)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.emotionalArcsToContextText.mockImplementation((s) => `arcs:${s.beats.length}`)
    mocks.subplotBoardToContextText.mockImplementation((s) => `subplots:${s.items.map((i) => i.id).join(",")}`)
    mocks.resourceLedgerToContextText.mockImplementation((s) => `resources:${s.entries.map((e) => e.item).join(",")}`)
    mocks.emotionLedgerToContextText.mockImplementation((s) => `emotions:${s.entries.map((e) => e.characterName).join(",")}`)
  })

  it("covers parseChineseChapterNumber edge lengths, unsafe integers, consecutive digits, bare/unit 万, empty text, title ref, and non-array progress", async () => {
    const baseItem = {
      status: "active" as const,
      startChapter: 1,
      lastSeenChapter: 2,
      relatedCharacters: [],
      notes: "",
    }
    const store: SubplotBoardStore = {
      lastUpdated: "2026-01-01",
      items: [
        // 1. 长度 > 16 的中文数字 -> null -> fail-closed 过滤 (L78)
        { ...baseItem, id: "too-long", title: "线1", summary: "第一二三四五六七八九一二三四五六七八章", progress: [] },
        // 2. 16 位纯中文数字超 MAX_SAFE_INTEGER -> null (L86)
        { ...baseItem, id: "unsafe-plain", title: "线2", summary: "第九九九九九九九九九九九九九九九九章", progress: [] },
        // 3. 含单位且连续两位非零数字 (L99 hasCurrentNum=true) + 省略首因子十 (L104)
        { ...baseItem, id: "consec-ten", title: "线3", summary: "第十二三章与第十章", progress: [] },
        // 4. 含万：一万零五 (hasCurrentNum=true)、万 (sectionVal===0)、十万 (hasCurrentNum=false, sectionVal>0)
        { ...baseItem, id: "wan-1", title: "线4", summary: "第一万零五章", progress: [] },
        { ...baseItem, id: "wan-2", title: "线5", summary: "第万章", progress: [] },
        { ...baseItem, id: "wan-3", title: "线6", summary: "第十万章", progress: [] },
        // 5. 含万超 MAX_SAFE_INTEGER (14 个九 + 万, 长度 15 <= 16) -> null (L119)
        { ...baseItem, id: "unsafe-wan", title: "线7", summary: "第九九九九九九九九九九九九九九万章", progress: [] },
        // 6. title 直接命中未来章号 (L150)
        { ...baseItem, id: "title-future", title: "第20章伏笔", summary: "", progress: [] },
        // 7. summary 为空串 (L123) 且 progress 非数组 (L152)，且含合法历史章号（第十章 < beforeChapter=20） -> 放行
        {
          ...baseItem,
          id: "kept-no-progress",
          title: "第十章旧案",
          summary: "",
          progress: undefined as unknown as string[],
        },
      ],
    }
    mocks.loadSubplotBoard.mockResolvedValueOnce(store)
    const gaps: Array<[string, string | undefined]> = []
    const out = await readSubplotBoardText("/proj", {
      beforeChapter: 20,
      recordGap: (ref, reason) => gaps.push([ref, reason]),
    })
    expect(out).toBe("subplots:kept-no-progress")
    expect(gaps).toEqual([["subplotBoard", "temporal_history_unavailable"]])
  })

  it("covers readEmotionalArcsText direct array preloadedSnapshots, invalid fold result, and empty fold view with live prior beats", async () => {
    const liveBeat = {
      character: "林渊",
      chapterNumber: 1,
      emotion: "决意",
      intensity: 4,
      trigger: "出发",
      notes: "",
    }
    // 1. invalid fold result -> throw -> datasource_error (L302) + direct array preloadedSnapshots (L164)
    mocks.loadEmotionalArcs.mockResolvedValueOnce({ lastUpdated: "t", beats: [liveBeat] })
    mocks.foldEmotionalArc.mockReturnValueOnce({ invalid: true })
    const gaps1: Array<[string, string | undefined]> = []
    const res1 = await readEmotionalArcsText("/proj", {
      beforeChapter: 2,
      preloadedSnapshots: [makeMinimalSnapshot(1)],
      recordGap: (ref, reason) => gaps1.push([ref, reason]),
    })
    expect(res1).toBe("")
    expect(gaps1).toEqual([["emotionalArcs", "datasource_error"]])

    // 2. fold 返回合法空 beats，live store 有章前 beats，且 snapshots.length === beforeChapter - 1 -> 命中 L309:68
    mocks.loadEmotionalArcs.mockResolvedValueOnce({ lastUpdated: "t", beats: [liveBeat] })
    mocks.foldEmotionalArc.mockReturnValueOnce({ lastUpdated: "t", beats: [] })
    const gaps2: Array<[string, string | undefined]> = []
    const res2 = await readEmotionalArcsText("/proj", {
      beforeChapter: 2,
      preloadedSnapshots: [makeMinimalSnapshot(1)],
      recordGap: (ref, reason) => gaps2.push([ref, reason]),
    })
    expect(res2).toBe("arcs:1")
    expect(gaps2).toEqual([["emotionalArcs", "temporal_history_unavailable"]])
  })

  it("covers readResourceLedgerText tail holder mismatch, invalid fold result, missing itemDetails and non-string detail.holder", async () => {
    // 1. tail transfer toHolder !== currentHolder (L251)
    mocks.loadResourceLedger.mockResolvedValueOnce({
      lastUpdated: "t",
      entries: [
        {
          item: "玄铁剑",
          currentHolder: "苏璃",
          acquiredChapter: 1,
          transferHistory: [{ fromChapter: 1, fromHolder: "师父", toHolder: "林渊" }],
        },
      ],
    })
    mocks.foldResourceLedger.mockReturnValueOnce({ lastUpdated: "t", entries: [] })
    const gaps1: Array<[string, string | undefined]> = []
    const res1 = await readResourceLedgerText("/proj", {
      beforeChapter: 2,
      preloadedSnapshots: [makeMinimalSnapshot(1)],
      recordGap: (ref, reason) => gaps1.push([ref, reason]),
    })
    expect(res1).toBe("resources:")
    expect(gaps1).toEqual([["resourceLedger", "temporal_history_unavailable"]])

    // 2. invalid fold result -> datasource_error (L376)
    mocks.loadResourceLedger.mockResolvedValueOnce({ lastUpdated: "t", entries: [] })
    mocks.foldResourceLedger.mockReturnValueOnce({ broken: 1 })
    const gaps2: Array<[string, string | undefined]> = []
    const res2 = await readResourceLedgerText("/proj", {
      beforeChapter: 2,
      preloadedSnapshots: [makeMinimalSnapshot(1)],
      recordGap: (ref, reason) => gaps2.push([ref, reason]),
    })
    expect(res2).toBe("")
    expect(gaps2).toEqual([["resourceLedger", "datasource_error"]])

    // 3. valid fold entries with snapshot.itemDetails undefined (L383) and non-string holder (L384)
    mocks.loadResourceLedger.mockResolvedValueOnce({
      lastUpdated: "t",
      entries: [
        { item: "玉佩", currentHolder: "林渊", acquiredChapter: 1, transferHistory: [] },
      ],
    })
    mocks.foldResourceLedger.mockReturnValueOnce({
      lastUpdated: "t",
      entries: [
        { item: "玉佩", currentHolder: "林渊", acquiredChapter: 1, transferHistory: [] },
      ],
    })
    const gaps3: Array<[string, string | undefined]> = []
    const res3 = await readResourceLedgerText("/proj", {
      beforeChapter: 3,
      preloadedSnapshots: [
        makeMinimalSnapshot(1, undefined),
        makeMinimalSnapshot(2, {
          玉佩: {
            holder: 123 as unknown as string,
            previousHolders: "",
            abilities: "护心",
            limitations: "",
            origin: "",
          },
        }),
      ],
      recordGap: (ref, reason) => gaps3.push([ref, reason]),
    })
    expect(res3).toBe("resources:玉佩")
    expect(gaps3).toEqual([])
  })

  it("covers readEmotionLedgerText event.chapter > lastUpdatedChapter rejection and all-retained no-gap path", async () => {
    const baseAxes = { valence: 0, arousal: 0, dominance: 0 }
    // 1. event.chapter (4) < beforeChapter (5) 但 > lastUpdatedChapter (3) -> 被过滤 (L439:91)
    mocks.loadEmotionLedger.mockResolvedValueOnce({
      lastUpdated: "t",
      entries: [
        {
          characterName: "林渊",
          ...baseAxes,
          netValue: 1,
          lastUpdatedChapter: 3,
          history: [{ chapter: 4, delta: 1, reason: "晚于更新章" }],
        },
      ],
    })
    const gaps1: Array<[string, string | undefined]> = []
    expect(
      await readEmotionLedgerText("/proj", {
        beforeChapter: 5,
        recordGap: (ref, reason) => gaps1.push([ref, reason]),
      }),
    ).toBe("emotions:")
    expect(gaps1).toEqual([["emotionLedger", "temporal_history_unavailable"]])

    // 2. 全部条目合法保留 -> 不记录 gap (L441 if#1)
    mocks.loadEmotionLedger.mockResolvedValueOnce({
      lastUpdated: "t",
      entries: [
        {
          characterName: "苏璃",
          ...baseAxes,
          netValue: 0,
          lastUpdatedChapter: 2,
          history: [{ chapter: 2, delta: 0, reason: "正常" }],
        },
      ],
    })
    const gaps2: Array<[string, string | undefined]> = []
    expect(
      await readEmotionLedgerText("/proj", {
        beforeChapter: 5,
        recordGap: (ref, reason) => gaps2.push([ref, reason]),
      }),
    ).toBe("emotions:苏璃")
    expect(gaps2).toEqual([])
  })
})
