// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockFiles = new Map<string, string>()

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async () => undefined),
  readFile: vi.fn(async (path: string) => {
    const normalized = path.replace(/\\/g, "/")
    if (!mockFiles.has(normalized)) {
      throw new Error(`ENOENT: no such file or directory, open '${normalized}'`)
    }
    return mockFiles.get(normalized)!
  }),
  fileExists: vi.fn(async (path: string) => mockFiles.has(path.replace(/\\/g, "/"))),
  writeFileAtomic: vi.fn(async (path: string, content: string) => {
    mockFiles.set(path.replace(/\\/g, "/"), content)
  }),
}))

import {
  DOMAIN_SLICE_SPECS,
  DOMAIN_STORE_CONTAINER_FILES,
  createDomainContainerSliceStore,
  domainContainerPath,
  legacySlicePath,
  readRawDomainSlice,
} from "./domain-store-containers"
import { loadCognitionState, saveCognitionState, emptyCognitionState } from "./character/character-cognition"
import {
  loadCharacterStates,
  saveCharacterStates,
  createEmptyCharacterStateStore,
  compactCharacterStateSnapshots,
} from "./character/character-state"
import {
  loadEncounterMatrix,
  saveEncounterMatrix,
  createEmptyEncounterMatrixStore,
  migrateEncounterMatrixV1ToV2,
} from "./character/encounter-matrix"
import { loadForeshadowingTracker, saveForeshadowingTracker, createEmptyForeshadowingStore } from "./planning/foreshadowing-tracker"
import { loadSubplotBoard, saveSubplotBoard, createEmptySubplotBoardStore } from "./planning/subplot-board"
import { loadEmotionalArcs, saveEmotionalArcs, createEmptyEmotionalArcStore } from "./planning/emotional-arcs"
import { loadResourceLedger, saveResourceLedger, createEmptyResourceLedgerStore } from "./memory/resource-ledger"
import { loadParticleLedger, saveParticleLedger, createEmptyParticleLedgerStore } from "./memory/particle-ledger"
import { loadChapterSummaries, saveChapterSummaries, createEmptyChapterSummariesStore } from "./chapter/chapter-summaries"

const PROJECT = "/proj/book"

describe("domain-store-containers（9 投影合并为 4 域容器 + 旧文件只读回退）", () => {
  beforeEach(() => {
    mockFiles.clear()
  })

  it("定义恰好 4 个域容器与 9 个分片映射（总物理文件 <= 6 <= 7）", () => {
    const containerValues = Object.values(DOMAIN_STORE_CONTAINER_FILES)
    expect(containerValues).toEqual([
      "characters-store.json",
      "plot-store.json",
      "ledgers-store.json",
      "summaries-store.json",
    ])
    expect(Object.keys(DOMAIN_SLICE_SPECS)).toHaveLength(9)
    const uniqueContainers = new Set(Object.values(DOMAIN_SLICE_SPECS).map((s) => s.containerFile))
    expect([...uniqueContainers].sort()).toEqual([...containerValues].sort())
  })

  it("写入 9 个投影只产生 4 个物理域容器文件，且同容器兄弟分片互不覆盖", async () => {
    await saveCognitionState(PROJECT, { ...emptyCognitionState(), lastUpdatedChapter: 1 })
    await saveCharacterStates(PROJECT, {
      ...createEmptyCharacterStateStore(),
      characters: [
        {
          id: "c1",
          characterName: "林默",
          status: "alive",
          currentLocation: "青云城",
          chapterSnapshots: {},
        } as never,
      ],
    })
    await saveEncounterMatrix(PROJECT, {
      ...createEmptyEncounterMatrixStore(),
      edges: [{ a: "林默", b: "苏璃", chapter: 1, context: "初遇", witnessedBy: [] }],
    })

    await saveForeshadowingTracker(PROJECT, {
      ...createEmptyForeshadowingStore(),
      items: [{ id: "f1", name: "玉佩", status: "planted", plantedChapter: 1 } as never],
    })
    await saveSubplotBoard(PROJECT, {
      ...createEmptySubplotBoardStore("2026-01-01"),
      items: [{ id: "s1", title: "宗门试炼", status: "active", summary: "主线旁支", relatedCharacters: [], progress: [] } as never],
    })

    await saveEmotionalArcs(PROJECT, {
      ...createEmptyEmotionalArcStore("2026-01-01"),
      beats: [{ chapterNumber: 1, character: "林默", emotion: "警惕", intensity: 0.7, trigger: "夜袭", notes: "" }],
    })
    await saveResourceLedger(PROJECT, {
      ...createEmptyResourceLedgerStore(),
      entries: [{ item: "寒铁剑", currentHolder: "林默", acquiredChapter: 1, transferHistory: [] }],
    })
    await saveParticleLedger(PROJECT, {
      ...createEmptyParticleLedgerStore(),
      entries: [{ kind: "currency", character: "林默", name: "灵石", delta: "+10", chapter: 1 } as never],
    })

    await saveChapterSummaries(PROJECT, {
      ...createEmptyChapterSummariesStore(),
      entries: [{ chapter: 1, happened: "入城", keyReveals: [], stateChanges: [], endingHook: "" }],
    })

    // 磁盘上只写了 4 个物理域容器，绝不写入旧 9 个独立文件
    expect([...mockFiles.keys()].sort()).toEqual([
      domainContainerPath(PROJECT, "characters-store.json"),
      domainContainerPath(PROJECT, "ledgers-store.json"),
      domainContainerPath(PROJECT, "plot-store.json"),
      domainContainerPath(PROJECT, "summaries-store.json"),
    ])

    // 所有 9 个 store 读回与写入一致，同容器兄弟分片无相互覆盖
    expect((await loadCognitionState(PROJECT))?.lastUpdatedChapter).toBe(1)
    expect((await loadCharacterStates(PROJECT)).characters).toHaveLength(1)
    expect((await loadEncounterMatrix(PROJECT)).edges).toHaveLength(1)
    expect((await loadForeshadowingTracker(PROJECT)).items).toHaveLength(1)
    expect((await loadSubplotBoard(PROJECT)).items).toHaveLength(1)
    expect((await loadEmotionalArcs(PROJECT)).beats).toHaveLength(1)
    expect((await loadResourceLedger(PROJECT)).entries).toHaveLength(1)
    expect((await loadParticleLedger(PROJECT)).entries).toHaveLength(1)
    expect((await loadChapterSummaries(PROJECT)).entries).toHaveLength(1)
  })

  it("读侧只读回退：容器缺失或分片缺失时无缝读取旧独立 .novel/<legacy>.json", async () => {
    // 模拟 63 章活体老书库：仅有旧独立 JSON，无新域容器
    mockFiles.set(
      legacySlicePath(PROJECT, "character-states.json"),
      JSON.stringify({
        characters: [{ id: "legacy-1", characterName: "旧角色", status: "alive", chapterSnapshots: {} }],
        lastUpdated: "2026-01-01",
      }),
    )
    mockFiles.set(
      legacySlicePath(PROJECT, "foreshadowing-tracker.json"),
      JSON.stringify({
        items: [{ id: "legacy-f1", name: "旧伏笔", status: "planted", plantedChapter: 12 }],
        lastUpdated: "2026-01-01",
      }),
    )

    // 读回老数据且不写盘
    const chars = await loadCharacterStates(PROJECT)
    expect(chars.characters[0]?.characterName).toBe("旧角色")
    const fsStore = await loadForeshadowingTracker(PROJECT)
    expect(fsStore.items[0]?.name).toBe("旧伏笔")
    expect(mockFiles.has(domainContainerPath(PROJECT, "characters-store.json"))).toBe(false)

    // 部分迁移场景：characters-store.json 已存在但只有 cognitionState 分片，characterStates 仍回退读旧文件
    await saveCognitionState(PROJECT, { ...emptyCognitionState(), lastUpdatedChapter: 2 })
    const charsStillReadable = await loadCharacterStates(PROJECT)
    expect(charsStillReadable.characters[0]?.characterName).toBe("旧角色")
    const rawSlice = await readRawDomainSlice(PROJECT, "characterStates")
    expect(rawSlice.source).toBe("legacy")

    // 一旦写入 characterStates，容器优先胜出（旧文件不再覆盖新数据）
    await saveCharacterStates(PROJECT, {
      characters: [{ id: "new-1", characterName: "新角色", status: "alive", chapterSnapshots: {} } as never],
      lastUpdated: "2026-03-01",
    })
    const afterWrite = await loadCharacterStates(PROJECT)
    expect(afterWrite.characters[0]?.characterName).toBe("新角色")
    expect((await readRawDomainSlice(PROJECT, "characterStates")).source).toBe("container")
  })

  it("并发写入同一容器的不同分片通过项目锁串行合并，零丢写", async () => {
    await Promise.all([
      saveCognitionState(PROJECT, { ...emptyCognitionState(), lastUpdatedChapter: 3 }),
      saveCharacterStates(PROJECT, {
        characters: [{ id: "c-conc", characterName: "并发角色", status: "alive", chapterSnapshots: {} } as never],
        lastUpdated: "t-char",
      }),
      saveEncounterMatrix(PROJECT, {
        edges: [{ a: "甲", b: "乙", chapter: 3, context: "并行", witnessedBy: [] }],
        lastUpdated: "t-enc",
      }),
    ])

    expect((await loadCognitionState(PROJECT))?.lastUpdatedChapter).toBe(3)
    expect((await loadCharacterStates(PROJECT)).characters[0]?.characterName).toBe("并发角色")
    expect((await loadEncounterMatrix(PROJECT)).edges).toHaveLength(1)
  })

  it("onCorrupt:'throw' 在容器 JSON 损坏时 load 与 save 均 fail-closed 抛错且不覆写兄弟分片", async () => {
    const strictStore = createDomainContainerSliceStore<{ ok: boolean }>(
      "cognitionState",
      undefined,
      { onMissing: "null", onCorrupt: "throw" },
    )
    const containerFile = domainContainerPath(PROJECT, "characters-store.json")
    mockFiles.set(containerFile, "{corrupt-json")
    await expect(strictStore.load(PROJECT)).rejects.toThrow()
    await expect(strictStore.save(PROJECT, { ok: true })).rejects.toThrow(/Refusing to overwrite corrupt/)
    expect(mockFiles.get(containerFile)).toBe("{corrupt-json")
  })

  it("空项目执行 migrateEncounterMatrixV1ToV2 与 compactCharacterStateSnapshots 安全返回未迁移且不落盘", async () => {
    const encRes = await migrateEncounterMatrixV1ToV2(PROJECT)
    expect(encRes.migrated).toBe(false)
    expect(encRes.previousFormatVersion).toBe("missing")

    const charRes = await compactCharacterStateSnapshots(PROJECT)
    expect(charRes.compacted).toBe(false)
    expect(charRes.charactersChecked).toBe(0)
    expect(mockFiles.size).toBe(0)
  })
})
