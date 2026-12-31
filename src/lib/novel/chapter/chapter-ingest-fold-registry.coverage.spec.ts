// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig } from "@/types/app-config"
import type { CharacterState, CharacterStateStore, EmotionLedgerEntry } from "../character/character-state"
import type { ResourceEntry, ResourceLedgerStore } from "../memory/resource-ledger"
import type { EmotionalArcBeat, EmotionalArcStore } from "../planning/emotional-arcs"
import type { Foreshadowing, ForeshadowingStore } from "../planning/foreshadowing-tracker"
import type { Subplot, SubplotBoardStore } from "../planning/subplot-board"
import {
  emptyLedger,
  PROJECTION_REGISTRY,
  recordProjectionStatus,
  type ProjectionRegistryEntry,
} from "../projection-status-ledger"
import type { ChapterSnapshot } from "./chapter-ingest"

const mocks = vi.hoisted(() => ({
  archiveAndRemoveEntityPage: vi.fn<(src: string, dst: string, reason: string) => Promise<void>>(),
  createDirectory: vi.fn<(dir: string) => Promise<void>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  listEntityFiles: vi.fn<(pp: string, opts?: { failLoud?: boolean }) => Promise<Array<{ name: string; path: string }>>>(),
  isMissingFile: vi.fn<(path: string, err: unknown) => Promise<boolean>>(),
  writeSnapshotToWiki: vi.fn<(pp: string, snap: ChapterSnapshot) => Promise<string[]>>(),
  loadCharacterStates: vi.fn<(pp: string) => Promise<CharacterStateStore>>(),
  runStagedMemoryRebuild: vi.fn(),
  findChapterFileByNumber: vi.fn<(pp: string, ch: number) => Promise<string | null>>(),
  loadValidMemorySnapshots: vi.fn(),
  loadProjectionStatusLedger: vi.fn(),
  mergeProjectionLedgerDelta: vi.fn(),
  embedPage: vi.fn(),
  wikiStoreEmbeddingConfig: { enabled: false, model: "", endpoint: "", apiKey: "" } as EmbeddingConfig,
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  archiveAndRemoveEntityPage: (...args: [string, string, string]) => mocks.archiveAndRemoveEntityPage(...args),
  createDirectory: (...args: [string]) => mocks.createDirectory(...args),
  readFile: (...args: [string]) => mocks.readFile(...args),
  writeFileAtomic: (...args: [string, string]) => mocks.writeFileAtomic(...args),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.loggerWarn(...args),
      info: (...args: unknown[]) => mocks.loggerInfo(...args),
    },
  }
})

vi.mock("../host-port", () => ({
  getWikiStorePort: () => ({
    getState: () => ({ embeddingConfig: mocks.wikiStoreEmbeddingConfig }),
  }),
}))

vi.mock("../canon/entity-subdir-resolver", () => ({
  listEntityFiles: (...args: [string, { failLoud?: boolean }?]) => mocks.listEntityFiles(...args),
}))

vi.mock("./chapter-ingest-snapshot-io", () => ({
  isMissingFile: (...args: [string, unknown]) => mocks.isMissingFile(...args),
}))

vi.mock("../graph-adapter", () => ({
  writeSnapshotToWiki: (...args: [string, ChapterSnapshot]) => mocks.writeSnapshotToWiki(...args),
}))

vi.mock("../character/character-state", () => ({
  loadCharacterStates: (...args: [string]) => mocks.loadCharacterStates(...args),
}))

vi.mock("../memory/memory-rebuild-staging", () => ({
  runStagedMemoryRebuild: (...args: unknown[]) => mocks.runStagedMemoryRebuild(...args),
}))

vi.mock("./chapter-utils", () => ({
  findChapterFileByNumber: (...args: [string, number]) => mocks.findChapterFileByNumber(...args),
}))

vi.mock("./chapter-ingest-history", () => ({
  loadValidMemorySnapshots: (...args: unknown[]) => mocks.loadValidMemorySnapshots(...args),
}))

vi.mock("../projection-status-ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../projection-status-ledger")>()
  return {
    ...actual,
    loadProjectionStatusLedger: (...args: unknown[]) => mocks.loadProjectionStatusLedger(...args),
    mergeProjectionLedgerDelta: (...args: unknown[]) => mocks.mergeProjectionLedgerDelta(...args),
    withProjectionStoreWriteLock: async <T,>(_pp: string, fn: () => Promise<T>) => fn(),
  }
})

vi.mock("@/lib/embedding", () => ({
  embedPage: (...args: unknown[]) => mocks.embedPage(...args),
}))

import {
  cleanupSupersededEntityFiles,
  preserveManualCharacterOverlay,
  preserveManualEmotionalArcOverlay,
  preserveManualForeshadowingOverlay,
  preserveManualResourceLedgerOverlay,
  preserveManualSubplotOverlay,
  rebuildDerivedMemoryFromSnapshots,
  rebuildFromCommittedSnapshot,
  rebuildFromCommittedSnapshotStaged,
  rebuildRegistryProjections,
  registryAliasMaps,
  replayFailedProjectionsFromLedger,
  selfHealFailedProjections,
  storeEntry,
  syncFoldProjectionIds,
  unfoldedDriftClasses,
  writeStructuredMemoryDocuments,
} from "./chapter-ingest-fold-registry"

function makeSnapshot(chapterNumber: number, overrides?: Partial<ChapterSnapshot>): ChapterSnapshot {
  return {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    chapterTitle: `第${chapterNumber}章`,
    summary: `第${chapterNumber}章摘要`,
    characters: ["林墨"],
    locations: ["青云峰"],
    items: [],
    organizations: [],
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
    ...overrides,
  }
}

function makeForeshadow(overrides: Partial<Foreshadowing> & { id: string; name: string }): Foreshadowing {
  return {
    description: "",
    plantedChapter: 1,
    status: "planted",
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "",
    ...overrides,
  }
}

function makeCharacter(overrides: Partial<CharacterState> & { characterName: string }): CharacterState {
  return {
    currentLocation: "青云峰",
    status: "正常",
    equipment: [],
    abilities: [],
    relationships: {},
    lastUpdatedChapter: 1,
    lastUpdatedAt: "2026-12-31T00:00:00Z",
    ...overrides,
  }
}

function makeSubplot(overrides: Partial<Subplot> & { id: string; title: string }): Subplot {
  return {
    status: "active",
    startChapter: 1,
    relatedCharacters: ["林墨"],
    summary: "",
    progress: [],
    notes: "",
    ...overrides,
  }
}

function makeResource(overrides: Partial<ResourceEntry> & { item: string }): ResourceEntry {
  return {
    currentHolder: "林墨",
    acquiredChapter: 1,
    transferHistory: [],
    ...overrides,
  }
}

function makeBeat(overrides: Partial<EmotionalArcBeat> & { character: string; chapterNumber: number }): EmotionalArcBeat {
  return {
    emotion: "平静",
    intensity: 5,
    trigger: "日常",
    notes: "",
    ...overrides,
  }
}

describe("chapter-ingest-fold-registry coverage: memory docs, registry helpers & superseded cleanup", () => {
  const registeredTestKeys: string[] = []

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.archiveAndRemoveEntityPage.mockResolvedValue(undefined)
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.listEntityFiles.mockResolvedValue([])
    mocks.isMissingFile.mockResolvedValue(false)
    mocks.writeSnapshotToWiki.mockResolvedValue([])
    mocks.loadCharacterStates.mockResolvedValue({ characters: [], lastUpdated: "" })
    mocks.findChapterFileByNumber.mockResolvedValue(null)
    mocks.loadValidMemorySnapshots.mockResolvedValue([])
    mocks.loadProjectionStatusLedger.mockResolvedValue(emptyLedger())
    mocks.mergeProjectionLedgerDelta.mockImplementation(async (_pp: string, delta: { chapters: Record<string, Record<string, unknown>> }) => {
      const applied = new Set<unknown>()
      for (const entries of Object.values(delta.chapters)) {
        for (const cell of Object.values(entries)) applied.add(cell)
      }
      return applied
    })
    mocks.embedPage.mockResolvedValue(undefined)
    mocks.wikiStoreEmbeddingConfig = { enabled: false, model: "", endpoint: "", apiKey: "" }
  })

  afterEach(() => {
    while (registeredTestKeys.length > 0) {
      const key = registeredTestKeys.pop()!
      delete PROJECTION_REGISTRY[key]
    }
  })

  it("writeStructuredMemoryDocuments handles fold-conflicts JSONL parsing/errors, live character state fallback, and write failure", async () => {
    // 1) fold-conflicts 包含有效 JSON、空行、非法 JSON、非对象 JSON（数组）
    mocks.readFile.mockResolvedValueOnce(
      [
        "",
        JSON.stringify({ chapter: 1, entity: "林墨", field: "status", reason: "conflict" }),
        "{bad json",
        "[1, 2, 3]",
        "null",
      ].join("\n"),
    )
    mocks.loadCharacterStates.mockRejectedValueOnce(new Error("state read fail"))

    const written = await writeStructuredMemoryDocuments("/proj", [makeSnapshot(1)])
    expect(written.length).toBeGreaterThan(0)
    expect(mocks.createDirectory).toHaveBeenCalledWith("/proj/wiki/memory")
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "Chapter Ingest",
      expect.stringContaining("loadCharacterStates failed"),
      expect.anything(),
    )
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "Chapter Ingest",
      expect.stringContaining("skipping malformed fold-conflicts.jsonl line"),
      expect.anything(),
    )

    // 2) fold-conflicts 为空空白文件
    mocks.readFile.mockResolvedValueOnce("   \n  ")
    await expect(writeStructuredMemoryDocuments("/proj", [makeSnapshot(1)])).resolves.toBeInstanceOf(Array)

    // 3) fold-conflicts 读取失败（非致命 info）
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    await expect(writeStructuredMemoryDocuments("/proj", [makeSnapshot(1)])).resolves.toBeInstanceOf(Array)
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      "Chapter Ingest",
      expect.stringContaining("fold-conflicts.jsonl unavailable"),
      expect.anything(),
    )

    // 4) 任意 writeFileAtomic 失败抛出错误
    mocks.readFile.mockResolvedValueOnce("")
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    await expect(writeStructuredMemoryDocuments("/proj", [makeSnapshot(1)])).rejects.toThrow("disk full")
  })

  it("syncFoldProjectionIds, unfoldedDriftClasses, registryAliasMaps, and storeEntry cover all optional hooks", async () => {
    const syncId = "__cov_sync_proj__"
    const driftId = "__cov_drift_proj__"
    registeredTestKeys.push(syncId, driftId)

    const loadFn = vi.fn(async () => ({ items: ["live"] }))
    const saveFn = vi.fn(async () => {})
    const shouldApplyFn = vi.fn(() => true)
    const finalizeFn = vi.fn((store: { items: string[] }) => ({ items: [...store.items, "finalized"] }))
    const preserveFn = vi.fn((live: { items: string[] } | null, replayed: { items: string[] }) => ({
      items: [...(live?.items ?? []), ...replayed.items],
    }))

    const fullEntry = storeEntry<{ items: string[] }>("sync-file.json", {
      load: loadFn,
      createEmpty: () => ({ items: [] }),
      applyToStore: (store, snap) => ({ items: [...store.items, `ch${snap.chapterNumber}`] }),
      save: saveFn,
      shouldApply: shouldApplyFn,
      syncDirectWrite: true,
      containerFile: "domain-sync.json",
      finalizeReplay: finalizeFn,
      preserveManualOverlay: preserveFn,
    })

    const minimalEntry = storeEntry<{ count: number }>("drift-file.json", {
      load: async () => null,
      createEmpty: () => ({ count: 0 }),
      applyToStore: (store) => ({ count: store.count + 1 }),
      save: async () => {},
    })

    PROJECTION_REGISTRY[syncId] = fullEntry
    PROJECTION_REGISTRY[driftId] = minimalEntry

    expect(syncFoldProjectionIds()).toContain(syncId)
    expect(unfoldedDriftClasses().has("drift-file.json")).toBe(true)
    expect(unfoldedDriftClasses().has("sync-file.json")).toBe(false)

    expect(fullEntry.containerFile).toBe("domain-sync.json")
    expect(fullEntry.shouldApply?.(makeSnapshot(1))).toBe(true)
    await expect(fullEntry.load?.("/proj")).resolves.toEqual({ items: ["live"] })
    expect(fullEntry.createEmpty?.({ now: "" })).toEqual({ items: [] })
    expect(fullEntry.applyToStore?.({ items: [] }, makeSnapshot(2), { now: "" })).toEqual({ items: ["ch2"] })
    expect(fullEntry.foldFromSnapshot?.([makeSnapshot(1), makeSnapshot(2)], { now: "" })).toEqual({
      items: ["ch1", "ch2", "finalized"],
    })
    expect(minimalEntry.foldFromSnapshot?.([makeSnapshot(1)], { now: "" })).toEqual({ count: 1 })
    await fullEntry.save?.("/proj", { items: ["saved"] })
    expect(saveFn).toHaveBeenCalledWith("/proj", { items: ["saved"] })
    expect(fullEntry.preserveManualOverlay?.({ items: ["L"] }, { items: ["R"] })).toEqual({
      items: ["L", "R"],
    })

    // registryAliasMaps：优先 ctx.aliasMaps，缺省由 snapshot.characterAliases 派生（无别名时为 undefined）
    const customAliases = [{ canonical: "林墨", aliases: ["小墨"] }]
    expect(registryAliasMaps({ now: "", aliasMaps: customAliases }, makeSnapshot(1))).toBe(customAliases)
    expect(registryAliasMaps({ now: "" }, makeSnapshot(1))).toBeUndefined()
    expect(
      registryAliasMaps({ now: "" }, makeSnapshot(1, { characterAliases: { 林墨: ["小墨"] } })),
    ).toBeInstanceOf(Array)
  })

  it("cleanupSupersededEntityFiles handles list errors, written skips, probe errors, mixed sources, metadata supersede, and archive failure", async () => {
    const snap = makeSnapshot(3, {
      snapshotId: "snap-3-v2",
      supersedes: "snap-3-v1",
      sourceType: "chapter",
      sourceSequence: 3,
      revision: 2,
    })

    // 1) listEntityFiles 失败 + onFailure 且 isMissingFile 返回 true（不触发 onFailure）
    const onFailureMissing = vi.fn()
    mocks.listEntityFiles.mockRejectedValueOnce(new Error("ENOENT"))
    mocks.isMissingFile.mockResolvedValueOnce(true)
    await cleanupSupersededEntityFiles("/proj", snap, [], onFailureMissing)
    expect(onFailureMissing).not.toHaveBeenCalled()

    // 2) listEntityFiles 失败 + onFailure 且 isMissingFile 返回 false / 抛错 / 无 onFailure
    const onFailureReal = vi.fn()
    mocks.listEntityFiles.mockRejectedValueOnce(new Error("EACCES"))
    mocks.isMissingFile.mockResolvedValueOnce(false)
    await cleanupSupersededEntityFiles("/proj", snap, [], onFailureReal)
    expect(onFailureReal).toHaveBeenCalledWith(expect.any(Error), {
      targetEntity: "/proj/wiki/entities",
      phase: "list_entities",
    })

    const onFailureStat = vi.fn()
    mocks.listEntityFiles.mockRejectedValueOnce(new Error("EACCES"))
    mocks.isMissingFile.mockRejectedValueOnce(new Error("stat err"))
    await cleanupSupersededEntityFiles("/proj", snap, [], onFailureStat)
    expect(onFailureStat).toHaveBeenCalledWith(expect.objectContaining({ message: "stat err" }), {
      targetEntity: "/proj/wiki/entities",
      phase: "list_entities",
    })

    mocks.listEntityFiles.mockRejectedValueOnce(new Error("EIO"))
    await cleanupSupersededEntityFiles("/proj", snap, [])

    // 3) 正常列举并覆盖所有文件分支
    mocks.listEntityFiles.mockResolvedValueOnce([
      { name: "written.md", path: "/proj/wiki/entities/written.md" },
      { name: "probe-fail.md", path: "/proj/wiki/entities/probe-fail.md" },
      { name: "mixed.md", path: "/proj/wiki/entities/mixed.md" },
      { name: "ch3-only.md", path: "/proj/wiki/entities/ch3-only.md" },
      { name: "by-supersedes.md", path: "/proj/wiki/entities/by-supersedes.md" },
      { name: "by-revision.md", path: "/proj/wiki/entities/by-revision.md" },
      { name: "keep-newer-rev.md", path: "/proj/wiki/entities/keep-newer-rev.md" },
      { name: "empty-basename", path: "/proj/wiki/entities/" },
    ])

    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("probe-fail.md")) throw new Error("read boom")
      if (p.endsWith("mixed.md")) {
        return "---\nsources:\n  - 003.snapshot.json\n  - 001.snapshot.json\n---\n混引不删"
      }
      if (p.endsWith("ch3-only.md")) {
        return "---\nsources:\n  - 003.snapshot.json\n---\n仅本章引用"
      }
      if (p.endsWith("by-supersedes.md")) {
        return "---\nsnapshot_id: snap-3-v1\n---\n按 supersedes 删除"
      }
      if (p.endsWith("by-revision.md")) {
        return "---\nsource_type: chapter\nsource_sequence: 3\nsource_revision: 1\n---\n旧版本删除"
      }
      if (p.endsWith("keep-newer-rev.md")) {
        return "---\nsource_type: chapter\nsource_sequence: 3\nsource_revision: 2\n---\n同版本保留"
      }
      return "---\nsnapshot_id: snap-3-v1\n---\n兜底文件名"
    })

    mocks.archiveAndRemoveEntityPage.mockImplementation(async (src: string) => {
      if (src.endsWith("by-revision.md")) throw new Error("archive boom")
    })

    const onFailureRun = vi.fn()
    await cleanupSupersededEntityFiles(
      "/proj/",
      snap,
      ["/proj/wiki/entities/written.md"],
      onFailureRun,
    )

    // 额外覆盖：currentSnapshot.revision 未设置时默认回退为 1
    mocks.listEntityFiles.mockResolvedValueOnce([
      { name: "rev0.md", path: "/proj/wiki/entities/rev0.md" },
    ])
    mocks.readFile.mockResolvedValueOnce(
      "---\nsource_type: chapter\nsource_sequence: 4\nsource_revision: 1\n---\n同版本保留",
    )
    await cleanupSupersededEntityFiles(
      "/proj",
      makeSnapshot(4, { sourceType: "chapter", sourceSequence: 4 }),
      [],
    )

    // 应归档 ch3-only, by-supersedes, by-revision, empty-basename(fallback entity-3.md)
    const archivedSources = mocks.archiveAndRemoveEntityPage.mock.calls.map((c) => c[0])
    expect(archivedSources).toEqual(
      expect.arrayContaining([
        "/proj/wiki/entities/ch3-only.md",
        "/proj/wiki/entities/by-supersedes.md",
        "/proj/wiki/entities/by-revision.md",
        "/proj/wiki/entities/",
      ]),
    )
    expect(archivedSources).not.toContain("/proj/wiki/entities/written.md")
    expect(archivedSources).not.toContain("/proj/wiki/entities/mixed.md")
    expect(archivedSources).not.toContain("/proj/wiki/entities/keep-newer-rev.md")
    expect(onFailureRun).toHaveBeenCalledWith(expect.any(Error), {
      targetEntity: "/proj/wiki/entities/probe-fail.md",
      phase: "probe_entity_file",
    })
    expect(onFailureRun).toHaveBeenCalledWith(expect.any(Error), {
      targetEntity: "/proj/wiki/entities/by-revision.md",
      phase: "cleanup_superseded",
    })
  })
})

describe("chapter-ingest-fold-registry coverage: manual overlay preservation functions", () => {
  it("preserveManualForeshadowingOverlay covers null/empty live, id/name/semantic match, manual vs snapshot, rollback downgrade, and abandoned/planted", () => {
    const replayed: ForeshadowingStore = {
      items: [
        makeForeshadow({
          id: "fs-1-1",
          name: "青铜古镜",
          description: "重放描述",
          status: "advanced",
          advancedChapters: [2],
          notes: "重放备注",
        }),
        makeForeshadow({
          id: "fs-1-2",
          name: "黑风密诏",
          status: "planted",
          advancedChapters: [],
        }),
        makeForeshadow({
          id: "fs-1-3",
          name: "赤焰剑鞘",
          status: "resolved",
          resolvedChapter: 3,
          advancedChapters: [2],
        }),
        makeForeshadow({
          id: "fs-1-4",
          name: "仅重放新增伏笔",
          status: "planted",
        }),
      ],
      lastUpdated: "2026-12-31T00:00:00Z",
    }

    expect(preserveManualForeshadowingOverlay(null, replayed)).toBe(replayed)
    expect(preserveManualForeshadowingOverlay({ items: [], lastUpdated: "" }, replayed)).toBe(replayed)

    const live: ForeshadowingStore = {
      items: [
        // 1) id 匹配 + manual 来源 + resolvedChapter=9 不在有效快照中 -> 降级回 advanced 且清除 resolvedChapter，剔除无效第 9 章推进，多章号排序
        makeForeshadow({
          id: "fs-1-1",
          name: "青铜古镜",
          source: "manual",
          status: "resolved",
          resolvedChapter: 9,
          advancedChapters: [3, 1, 9],
        }),
        // 2) 精确 name 匹配 + mcp 来源 + abandoned 状态保留
        makeForeshadow({
          id: "custom-mcp-1",
          name: "黑风密诏",
          source: "mcp",
          status: "abandoned",
          description: "人工弃置",
          notes: "改线废弃",
        }),
        // 3) 语义匹配（foreshadowNamesMatch）+ snapshot 来源（显式 source="snapshot"）-> 采纳 replayed
        makeForeshadow({
          id: "fs-9-9",
          name: "赤焰剑鞘之谜",
          source: "snapshot",
          status: "planted",
        }),
        // 4) 仅在 live 中的无 source 非 fs-N-N ID（视为人工）-> 保留
        makeForeshadow({
          id: "manual-only-1",
          name: "手工独有伏笔",
          status: "planted",
        }),
        // 5) 仅在 live 中的旧快照 fs-8-1（无 source 且匹配 SNAPSHOT_FORESHADOW_ID_RE）-> 丢弃
        makeForeshadow({
          id: "fs-8-1",
          name: "已删章快照伏笔",
          status: "planted",
        }),
      ],
      lastUpdated: "2026-12-30T00:00:00Z",
    }

    const snaps = [makeSnapshot(1), makeSnapshot(2), makeSnapshot(3), makeSnapshot(Number.NaN)]
    const merged = preserveManualForeshadowingOverlay(live, replayed, snaps)
    const byName = new Map(merged.items.map((i) => [i.name, i]))

    const mirror = byName.get("青铜古镜")!
    expect(mirror.status).toBe("advanced")
    expect(mirror.resolvedChapter).toBeUndefined()
    expect(mirror.advancedChapters).toEqual([1, 2, 3])
    expect(mirror.description).toBe("重放描述")
    expect(mirror.notes).toBe("重放备注")

    expect(byName.get("黑风密诏")?.status).toBe("abandoned")
    expect(byName.get("赤焰剑鞘")?.status).toBe("resolved")
    expect(byName.has("手工独有伏笔")).toBe(true)
    expect(byName.has("已删章快照伏笔")).toBe(false)
    expect(byName.has("仅重放新增伏笔")).toBe(true)

    // 额外覆盖：不传 snapshots 时，manual resolvedChapter 保持 resolved，且无推进无废弃走 planted
    const plantedReplay: ForeshadowingStore = {
      items: [
        makeForeshadow({ id: "m-1", name: "甲", status: "planted" }),
        makeForeshadow({ id: "m-2", name: "乙", status: "planted" }),
      ],
      lastUpdated: "",
    }
    const plantedLive: ForeshadowingStore = {
      items: [
        makeForeshadow({ id: "m-1", name: "甲", source: "manual", status: "resolved", resolvedChapter: 2 }),
        makeForeshadow({ id: "m-2", name: "乙", source: "manual", status: "planted" }),
      ],
      lastUpdated: "",
    }
    const mergedNoSnaps = preserveManualForeshadowingOverlay(plantedLive, plantedReplay)
    expect(mergedNoSnaps.items[0]).toMatchObject({ status: "resolved", resolvedChapter: 2 })
    expect(mergedNoSnaps.items[1]).toMatchObject({ status: "planted" })
  })

  it("preserveManualCharacterOverlay covers invalid names, manual/mcp merge, status/lastSeen/vitality reconciliation, and rollback", () => {
    const replayed: CharacterStateStore = {
      characters: [
        makeCharacter({ characterName: "林墨", status: "重放正常", lastUpdatedChapter: 2, lastSeenChapter: 2, isAlive: true }),
        makeCharacter({ characterName: "苏砚秋", status: "重放阵亡", lastUpdatedChapter: 3, isAlive: false, deathChapter: 3 }),
        makeCharacter({ characterName: "周守业", status: "重放旧态", lastUpdatedChapter: 2, isAlive: true }),
        makeCharacter({ characterName: "陈长老", status: "快照态", lastUpdatedChapter: 2 }),
        makeCharacter({ characterName: "新角色", status: "登场", lastUpdatedChapter: 3 }),
      ],
      lastUpdated: "2026-12-31T00:00:00Z",
    }

    expect(preserveManualCharacterOverlay(null, replayed)).toBe(replayed)
    expect(preserveManualCharacterOverlay({ characters: [], lastUpdated: "" }, replayed)).toBe(replayed)

    const live: CharacterStateStore = {
      characters: [
        // 脏名称应过滤
        makeCharacter({ characterName: "   " }),
        // manual 且 lastUpdatedChapter=9（已删章），死亡在已删第 9 章 -> 回滚复活并清除 deathChapter，回退 replayed.status 与 lastUpdatedChapter
        makeCharacter({
          characterName: "林墨",
          source: "manual",
          status: "林墨", // 等于角色名也无效
          lastUpdatedChapter: 9,
          lastSeenChapter: 9,
          isAlive: false,
          deathChapter: 9,
        }),
        // mcp 且 replayed 已判定死亡 -> 保持 isAlive=false 与 replayed.deathChapter
        makeCharacter({
          characterName: "苏砚秋",
          source: "mcp",
          status: "存活",
          lastUpdatedChapter: 3,
          isAlive: true,
        }),
        // manual 且在有效章内更新较新且有效 status，双方 lastSeenChapter 皆 undefined -> 删除 lastSeenChapter
        makeCharacter({
          characterName: "周守业",
          source: "manual",
          status: "暗中潜伏",
          lastUpdatedChapter: 3,
          isAlive: true,
        }),
        // snapshot 角色命中 -> 直接用 replayed
        makeCharacter({ characterName: "陈长老", source: "snapshot", status: "旧快照" }),
        // 仅在 live 的 manual 保留，仅在 live 的 snapshot 丢弃
        makeCharacter({ characterName: "手工角色", source: "manual", status: "隐居" }),
        makeCharacter({ characterName: "已删快照角色", source: "snapshot", status: "已删" }),
      ],
      lastUpdated: "2026-12-30T00:00:00Z",
    }

    const snaps = [makeSnapshot(1), makeSnapshot(2), makeSnapshot(3)]
    const merged = preserveManualCharacterOverlay(live, replayed, snaps)
    const byName = new Map(merged.characters.map((c) => [c.characterName, c]))

    const lin = byName.get("林墨")!
    expect(lin.isAlive).toBe(true)
    expect(lin.deathChapter).toBeUndefined()
    expect(lin.status).toBe("重放正常")
    expect(lin.lastUpdatedChapter).toBe(2)
    expect(lin.lastSeenChapter).toBe(2)

    const su = byName.get("苏砚秋")!
    expect(su.isAlive).toBe(false)
    expect(su.deathChapter).toBe(3)

    const zhou = byName.get("周守业")!
    expect(zhou.status).toBe("暗中潜伏")
    expect(zhou.lastUpdatedChapter).toBe(3)
    expect(zhou.lastSeenChapter).toBeUndefined()

    expect(byName.get("陈长老")?.status).toBe("快照态")
    expect(byName.has("手工角色")).toBe(true)
    expect(byName.has("已删快照角色")).toBe(false)
    expect(byName.has("新角色")).toBe(true)

    // 覆盖 liveSeenValid=true、replayed.isAlive=false 无 deathChapter 回退 live.deathChapter、以及 live.deathChapter >= replayed.lastUpdatedChapter
    const extraCharMerge = preserveManualCharacterOverlay(
      {
        characters: [
          makeCharacter({
            characterName: "独行者",
            source: "manual",
            lastSeenChapter: 99,
            isAlive: false,
          }),
          makeCharacter({
            characterName: "无死章重放",
            source: "manual",
            lastSeenChapter: 2,
            isAlive: false,
            deathChapter: 2,
          }),
          makeCharacter({
            characterName: "未来死章",
            source: "manual",
            lastUpdatedChapter: 2,
            lastSeenChapter: 2,
            isAlive: true,
            deathChapter: 3,
          }),
        ],
        lastUpdated: "",
      },
      {
        characters: [
          makeCharacter({ characterName: "独行者", lastUpdatedChapter: 1 }),
          makeCharacter({ characterName: "无死章重放", lastUpdatedChapter: 2, isAlive: false }),
          makeCharacter({ characterName: "未来死章", lastUpdatedChapter: 2, isAlive: true }),
        ],
        lastUpdated: "",
      },
      [makeSnapshot(1), makeSnapshot(2), makeSnapshot(3)],
    )
    expect(extraCharMerge.characters[0]?.lastSeenChapter).toBeUndefined()
    expect(extraCharMerge.characters[0]?.isAlive).toBe(true)
    expect(extraCharMerge.characters[1]).toMatchObject({ isAlive: false, deathChapter: 2, lastSeenChapter: 2 })
    expect(extraCharMerge.characters[2]?.deathChapter).toBeUndefined()
  })

  it("preserveManualSubplotOverlay clones live items, merges distinct replayed items, and folds snapshots when provided", () => {
    const replayed: SubplotBoardStore = {
      items: [
        makeSubplot({ id: "sp-1", title: "旧案追踪" }),
        makeSubplot({ id: "sp-dup-title", title: "盐引风波" }),
        makeSubplot({ id: "sp-new", title: "新支线" }),
      ],
      lastUpdated: "2026-12-31T00:00:00Z",
    }

    expect(preserveManualSubplotOverlay(null, replayed)).toBe(replayed)
    expect(preserveManualSubplotOverlay({ items: [], lastUpdated: "" }, replayed)).toBe(replayed)

    const live: SubplotBoardStore = {
      items: [
        makeSubplot({ id: "sp-1", title: "旧案追踪", relatedCharacters: ["林墨"] }),
        makeSubplot({ id: "sp-2", title: "盐引风波" }),
      ],
      lastUpdated: "2026-12-30T00:00:00Z",
    }

    const snap = makeSnapshot(3, {
      foreshadowingChanges: ["回收：盐引风波-幕后主使落网"],
    })
    const merged = preserveManualSubplotOverlay(live, replayed, [snap])
    expect(merged.items.map((i) => i.title)).toEqual(["旧案追踪", "盐引风波", "新支线"])
    expect(merged.items.find((i) => i.title === "盐引风波")?.status).toBe("resolved")
    // 不修改原始 live 数组
    expect(live.items[1]?.status).toBe("active")

    // 无 snapshots 时不折叠
    const mergedNoSnaps = preserveManualSubplotOverlay(live, replayed)
    expect(mergedNoSnaps.items.find((i) => i.title === "盐引风波")?.status).toBe("active")
  })

  it("preserveManualResourceLedgerOverlay covers explicit source, heuristic detection, transfer dedupe, and latest-holder precedence", () => {
    const replayed: ResourceLedgerStore = {
      entries: [
        makeResource({
          item: "玄铁令",
          currentHolder: "苏砚秋",
          acquiredChapter: 1,
          transferHistory: [
            { fromChapter: 5, fromHolder: "林墨", toHolder: "苏砚秋" },
            { fromChapter: 2, fromHolder: "师父", toHolder: "林墨" },
          ],
        }),
        makeResource({
          item: "灵石",
          currentHolder: "周守业",
          acquiredChapter: 3,
          transferHistory: [],
        }),
        makeResource({
          item: "旧令牌",
          currentHolder: "重放持有者",
          acquiredChapter: 2,
          transferHistory: [],
        }),
        makeResource({
          item: "重放新增资源",
          currentHolder: "林墨",
          acquiredChapter: 4,
          transferHistory: [],
        }),
      ],
      lastUpdated: "2026-12-31T00:00:00Z",
    }

    expect(preserveManualResourceLedgerOverlay(null, replayed)).toBe(replayed)
    expect(preserveManualResourceLedgerOverlay({ entries: [], lastUpdated: "" }, replayed)).toBe(replayed)

    const live: ResourceLedgerStore = {
      entries: [
        // 1) 无 source，但含 transferHistory detail（delta/unit）-> 启发式判定为人工；replayed 章节更晚(5>2) -> 采纳 replayed.currentHolder
        makeResource({
          item: "玄铁令",
          currentHolder: "林墨",
          acquiredChapter: 2,
          transferHistory: [
            { fromChapter: 2, fromHolder: "师父", toHolder: "林墨" }, // 与 replayed 重复应去重
            { fromChapter: 1, fromHolder: "宗门", toHolder: "师父", delta: 1, unit: "枚" },
          ],
        }),
        // 2) source="manual"，live 审计章更晚(6>3) -> 保留 live.currentHolder
        makeResource({
          item: "灵石",
          source: "manual",
          currentHolder: "林墨",
          acquiredChapter: 1,
          lastAuditedChapter: 6,
          currentBalance: 500,
          transferHistory: [],
        }),
        // 3) 显式 source="snapshot" -> 采纳 replayed
        makeResource({
          item: "旧令牌",
          source: "snapshot",
          currentHolder: "旧持有者",
          acquiredChapter: 1,
          transferHistory: [],
        }),
        // 4) 仅在 live：通过 canonicalKey / aliases / chapterBalances 启发式识别为人工 -> 保留
        makeResource({
          item: "手工丹药",
          canonicalKey: "elixir-01",
          currentHolder: "林墨",
          acquiredChapter: 1,
          transferHistory: [],
        }),
        makeResource({
          item: "别名法宝",
          aliases: ["古宝"],
          currentHolder: "林墨",
          acquiredChapter: 1,
          transferHistory: [],
        }),
        makeResource({
          item: "结余灵药",
          chapterBalances: { "1": { chapterNumber: 1, balance: 10, holder: "林墨" } },
          currentHolder: "林墨",
          acquiredChapter: 1,
          transferHistory: [],
        }),
        // 5) 仅在 live：纯普通快照条目 -> 丢弃
        makeResource({
          item: "已删章普通物品",
          currentHolder: "路人",
          acquiredChapter: 9,
          transferHistory: [],
        }),
      ],
      lastUpdated: "2026-12-30T00:00:00Z",
    }

    const merged = preserveManualResourceLedgerOverlay(live, replayed)
    const byItem = new Map(merged.entries.map((e) => [e.item, e]))

    const token = byItem.get("玄铁令")!
    expect(token.currentHolder).toBe("苏砚秋")
    expect(token.acquiredChapter).toBe(1)
    expect(token.transferHistory.map((t) => t.fromChapter)).toEqual([1, 2, 5])

    expect(byItem.get("灵石")?.currentHolder).toBe("林墨")
    expect(byItem.get("旧令牌")?.currentHolder).toBe("重放持有者")
    expect(byItem.has("手工丹药")).toBe(true)
    expect(byItem.has("已删章普通物品")).toBe(false)
    expect(byItem.has("重放新增资源")).toBe(true)
  })

  it("preserveManualEmotionalArcOverlay covers null/empty beats, manual beat merge/sort, and debtLedger pruning", () => {
    const replayed: EmotionalArcStore = {
      beats: [
        makeBeat({ character: "林墨", chapterNumber: 2, emotion: "戒备", trigger: "遇伏", notes: "重放注" }),
        makeBeat({ character: "苏砚秋", chapterNumber: 3, emotion: "欣慰", trigger: "破案", notes: "重放注2" }),
      ],
      lastUpdated: "2026-12-31T00:00:00Z",
    }

    expect(preserveManualEmotionalArcOverlay(null, replayed)).toBe(replayed)

    const debtEntryWithHistory: EmotionLedgerEntry = {
      characterName: "林墨",
      valence: -0.4,
      arousal: 0.6,
      dominance: -0.2,
      netValue: -4,
      lastUpdatedChapter: 5,
      history: [
        { chapter: 2, delta: -6, reason: "受辱" },
        { chapter: 5, delta: 2, reason: "已删章回击" },
      ],
    }
    const debtEntryRemovedAll: EmotionLedgerEntry = {
      characterName: "路人甲",
      valence: -0.5,
      arousal: 0.5,
      dominance: 0,
      netValue: -5,
      lastUpdatedChapter: 9,
      history: [{ chapter: 9, delta: -5, reason: "已删章" }],
    }
    const debtEntryNoHistoryValid: EmotionLedgerEntry = {
      characterName: "周守业",
      valence: -0.3,
      arousal: 0.3,
      dominance: 0.1,
      netValue: -4,
      lastUpdatedChapter: 2,
      history: [],
    }
    const debtEntryNoHistoryInvalid: EmotionLedgerEntry = {
      characterName: "路人乙",
      valence: -0.3,
      arousal: 0.3,
      dominance: 0.1,
      netValue: -4,
      lastUpdatedChapter: 8,
      history: [],
    }

    const snaps = [makeSnapshot(1), makeSnapshot(2), makeSnapshot(3), makeSnapshot(Number.NaN)]

    // 1) live.beats 为空但有 debtLedger（带快照裁剪）
    const emptyBeatsWithDebt = preserveManualEmotionalArcOverlay(
      {
        beats: [],
        debtLedger: [debtEntryWithHistory, debtEntryRemovedAll, debtEntryNoHistoryValid, debtEntryNoHistoryInvalid],
        lastUpdated: "",
      },
      replayed,
      snaps,
    )
    expect(emptyBeatsWithDebt.debtLedger?.map((d) => d.characterName)).toEqual(["林墨", "周守业"])
    expect(emptyBeatsWithDebt.debtLedger?.[0]?.lastUpdatedChapter).toBe(2)

    // 2) live.beats 为空且无 debtLedger -> 返回 replayed
    expect(preserveManualEmotionalArcOverlay({ beats: [], lastUpdated: "" }, replayed, snaps)).toBe(replayed)

    // 3) live.beats 仅含 snapshot 条目，无 manual/mcp -> 不传 snapshots 时原样保留 debtLedger
    const snapshotOnlyWithDebt = preserveManualEmotionalArcOverlay(
      {
        beats: [makeBeat({ character: "林墨", chapterNumber: 2, source: "snapshot" })],
        debtLedger: [debtEntryNoHistoryValid],
        lastUpdated: "",
      },
      replayed,
    )
    expect(snapshotOnlyWithDebt.debtLedger).toEqual([debtEntryNoHistoryValid])

    // 4) live.beats 仅含 snapshot 且 debtLedger 全部被剪空 -> 返回 replayed
    expect(
      preserveManualEmotionalArcOverlay(
        {
          beats: [makeBeat({ character: "林墨", chapterNumber: 2, source: "snapshot" })],
          debtLedger: [debtEntryRemovedAll],
          lastUpdated: "",
        },
        replayed,
        snaps,
      ),
    ).toBe(replayed)

    // 5) live.beats 含匹配 manual（空字段回退 replayed）+ 仅 live 存在的 mcp（按章节号重排）
    const merged = preserveManualEmotionalArcOverlay(
      {
        beats: [
          makeBeat({
            character: "林墨",
            chapterNumber: 2,
            source: "manual",
            emotion: "   ",
            trigger: "",
            notes: "   ",
            intensity: 9,
          }),
          makeBeat({
            character: "周守业",
            chapterNumber: 1,
            source: "mcp",
            emotion: "凝重",
            trigger: "夜审",
            notes: "人工补录",
          }),
        ],
        debtLedger: [debtEntryNoHistoryValid],
        lastUpdated: "",
      },
      replayed,
      snaps,
    )
    expect(merged.beats.map((b) => [b.character, b.chapterNumber])).toEqual([
      ["周守业", 1],
      ["林墨", 2],
      ["苏砚秋", 3],
    ])
    expect(merged.beats[1]).toMatchObject({
      emotion: "戒备",
      trigger: "遇伏",
      notes: "重放注",
      intensity: 9,
    })
    expect(merged.debtLedger).toEqual([debtEntryNoHistoryValid])

    // 6) 仅匹配 replayed、无 live-only 条目 -> addedLiveOnly=false 分支
    const matchedOnly = preserveManualEmotionalArcOverlay(
      {
        beats: [makeBeat({ character: "林墨", chapterNumber: 2, source: "manual", emotion: "愤怒", trigger: "决裂", notes: "手记" })],
        lastUpdated: "",
      },
      replayed,
      snaps,
    )
    expect(matchedOnly.beats).toHaveLength(2)
    expect(matchedOnly.beats[0]?.emotion).toBe("愤怒")
  })
})

describe("chapter-ingest-fold-registry coverage: rebuild, global orphan cleanup, vector rebuild & self-heal", () => {
  const registeredTestKeys: string[] = []

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.archiveAndRemoveEntityPage.mockResolvedValue(undefined)
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.listEntityFiles.mockResolvedValue([])
    mocks.writeSnapshotToWiki.mockResolvedValue([])
    mocks.findChapterFileByNumber.mockResolvedValue(null)
    mocks.loadValidMemorySnapshots.mockResolvedValue([])
    mocks.loadProjectionStatusLedger.mockResolvedValue(emptyLedger())
    mocks.mergeProjectionLedgerDelta.mockImplementation(async (_pp: string, delta: { chapters: Record<string, Record<string, unknown>> }) => {
      const applied = new Set<unknown>()
      for (const entries of Object.values(delta.chapters)) {
        for (const cell of Object.values(entries)) applied.add(cell)
      }
      return applied
    })
    mocks.embedPage.mockResolvedValue(undefined)
    mocks.runStagedMemoryRebuild.mockResolvedValue({ ok: true, rebuiltProjections: [], warnings: [] })
    mocks.wikiStoreEmbeddingConfig = { enabled: false, model: "", endpoint: "", apiKey: "" }
  })

  afterEach(() => {
    while (registeredTestKeys.length > 0) {
      const key = registeredTestKeys.pop()!
      delete PROJECTION_REGISTRY[key]
    }
  })

  it("rebuildRegistryProjections handles fold+overlay success/error, rebuildFromSnapshots, and non-rebuildable/noop skips", async () => {
    const idOk = "__cov_rebuild_ok__"
    const idPlain = "__cov_rebuild_plain__"
    const idOverlayErr = "__cov_rebuild_overlay_err__"
    const idHook = "__cov_rebuild_hook__"
    const idNoop = "__cov_rebuild_noop__"
    const idNonRebuild = "__cov_non_rebuild__"
    registeredTestKeys.push(idOk, idPlain, idOverlayErr, idHook, idNoop, idNonRebuild)

    const saveOk = vi.fn(async () => {})
    const savePlain = vi.fn(async () => {})
    const saveErr = vi.fn(async () => {})
    const hookFn = vi.fn(async () => {})

    PROJECTION_REGISTRY[idOk] = storeEntry<string>("ok.json", {
      load: async () => "LIVE",
      createEmpty: () => "INIT",
      applyToStore: (s, snap) => `${s}+${snap.chapterNumber}`,
      save: saveOk,
      preserveManualOverlay: (live, replayed) => `${live}|${replayed}`,
    })
    PROJECTION_REGISTRY[idPlain] = storeEntry<string>("plain.json", {
      load: async () => null,
      createEmpty: () => "P",
      applyToStore: (s, snap) => `${s}+${snap.chapterNumber}`,
      save: savePlain,
    })
    PROJECTION_REGISTRY[idOverlayErr] = storeEntry<string>("err.json", {
      load: async () => {
        throw new Error("corrupt live")
      },
      createEmpty: () => "INIT",
      applyToStore: (s, snap) => `${s}+${snap.chapterNumber}`,
      save: saveErr,
      preserveManualOverlay: (live, replayed) => `${live}|${replayed}`,
    })
    PROJECTION_REGISTRY[idHook] = {
      category: "fold_rebuildable",
      rebuildable: true,
      file: null,
      rebuildFromSnapshots: hookFn,
    }
    PROJECTION_REGISTRY[idNoop] = {
      category: "fold_rebuildable",
      rebuildable: true,
      file: null,
    }
    PROJECTION_REGISTRY[idNonRebuild] = {
      category: "single_snapshot_idempotent",
      rebuildable: false,
      file: null,
    } as ProjectionRegistryEntry

    mocks.loadValidMemorySnapshots.mockResolvedValueOnce([makeSnapshot(1)])
    const res = await rebuildRegistryProjections(
      "/proj",
      { now: "2026-12-31T00:00:00Z" },
      new Set([idOk, idPlain, idOverlayErr, idHook, idNoop, idNonRebuild]),
    )

    expect(res.rebuilt).toEqual([idOk, idPlain, idOverlayErr, idHook])
    expect(saveOk).toHaveBeenCalledWith("/proj", "LIVE|INIT+1")
    expect(savePlain).toHaveBeenCalledWith("/proj", "P+1")
    expect(saveErr).toHaveBeenCalledWith("/proj", "INIT+1")
    expect(hookFn).toHaveBeenCalledTimes(1)
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "Chapter Ingest",
      expect.stringContaining(`preserveManualOverlay load failed for ${idOverlayErr}`),
      expect.anything(),
    )
  })

  it("rebuildFromCommittedSnapshot runs graph rebuild (skipping flashback), global orphan cleanup, and vector re-embed with fallbacks", async () => {
    const snap1 = makeSnapshot(1, { chapterTitle: "第一章 风起", summary: "第一章有效摘要" })
    const snap2 = makeSnapshot(2, { chapterTitle: "", summary: "第二章有效摘要" })
    const snap3 = makeSnapshot(3, { summary: "   " })
    const snapFlashback = makeSnapshot(4, { timelineMode: "flashback", summary: "" })

    mocks.loadValidMemorySnapshots.mockResolvedValueOnce([snap1, snap2, snap3, snapFlashback])
    mocks.writeSnapshotToWiki.mockImplementation(async (_pp, snap) => {
      if (snap.chapterNumber === 1) return ["/proj/wiki/entities/active.md"]
      return []
    })

    // 构造全局孤儿清扫场景：已写保护、纯手工页、混编页、读盘失败、孤儿页(其中1个归档失败) + 空基名兜底
    mocks.listEntityFiles.mockResolvedValueOnce([
      { name: "active.md", path: "/proj/wiki/entities/active.md" },
      { name: "manual.md", path: "/proj/wiki/entities/manual.md" },
      { name: "hybrid.md", path: "/proj/wiki/entities/hybrid.md" },
      { name: "unreadable.md", path: "/proj/wiki/entities/unreadable.md" },
      { name: "orphan-removed.md", path: "/proj/wiki/entities/orphan-removed.md" },
      { name: "orphan-fail.md", path: "/proj/wiki/entities/orphan-fail.md" },
      { name: "empty", path: "/proj/wiki/entities/" },
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("manual.md")) return "---\nsources:\n  - manual-note.md\n---\n纯手工"
      if (p.endsWith("hybrid.md")) return "---\nsources:\n  - 009.snapshot.json\n  - manual-note.md\n---\n混编保留"
      if (p.endsWith("unreadable.md")) throw new Error("read orphan fail")
      if (p.endsWith("orphan-removed.md")) return "---\nsources:\n  - 009.snapshot.json\n---\n已删章孤儿"
      if (p.endsWith("orphan-fail.md")) return "---\nsources:\n  - 001.snapshot.json\n---\n不再写出的孤儿"
      return "---\nsources:\n  - 009.snapshot.json\n---\n空名兜底"
    })
    mocks.archiveAndRemoveEntityPage.mockImplementation(async (src: string) => {
      if (src.endsWith("orphan-fail.md")) throw new Error("orphan archive fail")
    })
    mocks.findChapterFileByNumber.mockImplementation(async (_pp: string, ch: number) =>
      ch === 1 ? "/proj/QM/chapters/第001章_风起.md" : null,
    )
    mocks.wikiStoreEmbeddingConfig = {
      enabled: true,
      model: "bge-m3",
      endpoint: "http://127.0.0.1:11434",
      apiKey: "",
    }

    await rebuildFromCommittedSnapshot("/proj/")

    // 回忆章(ch4)不应调用 writeSnapshotToWiki
    expect(mocks.writeSnapshotToWiki).toHaveBeenCalledTimes(3)
    expect(mocks.writeSnapshotToWiki.mock.calls.map((c) => c[1].chapterNumber)).toEqual([1, 2, 3])

    // 孤儿清扫：保留 active/manual/hybrid，归档 orphan-removed/orphan-fail/空名
    const archived = mocks.archiveAndRemoveEntityPage.mock.calls.map((c) => c[0])
    expect(archived).toEqual(
      expect.arrayContaining([
        "/proj/wiki/entities/orphan-removed.md",
        "/proj/wiki/entities/orphan-fail.md",
        "/proj/wiki/entities/",
      ]),
    )
    expect(archived).not.toContain("/proj/wiki/entities/active.md")
    expect(archived).not.toContain("/proj/wiki/entities/manual.md")
    expect(archived).not.toContain("/proj/wiki/entities/hybrid.md")

    // 向量重建：ch1 用文件 stem，ch2 回退 chapter-002 且 title 回退 pageId，ch3/ch4 跳过并告警
    expect(mocks.embedPage).toHaveBeenCalledTimes(2)
    expect(mocks.embedPage).toHaveBeenCalledWith(
      "/proj/",
      "第001章_风起",
      "第一章 风起",
      "第一章有效摘要",
      mocks.wikiStoreEmbeddingConfig,
    )
    expect(mocks.embedPage).toHaveBeenCalledWith(
      "/proj/",
      "chapter-002",
      "chapter-002",
      "第二章有效摘要",
      mocks.wikiStoreEmbeddingConfig,
    )
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "Chapter Ingest",
      expect.stringContaining("2 snapshot(s) skipped"),
      { skipped: 2 },
    )
  })

  it("handles graph write failure (skips orphan cleanup), listEntityFiles failure, zero candidates, zero toArchive, vector error, and wrapper delegations", async () => {
    // 1) writeSnapshotToWiki 失败 -> 跳过全局孤儿清扫 + embedPage 失败记 warn
    mocks.loadValidMemorySnapshots.mockResolvedValueOnce([makeSnapshot(1)])
    mocks.writeSnapshotToWiki.mockRejectedValueOnce(new Error("wiki write failed"))
    mocks.embedPage.mockRejectedValueOnce(new Error("embed failed"))
    await rebuildDerivedMemoryFromSnapshots("/proj", undefined, {
      embeddingConfig: { enabled: true, model: "m1", endpoint: "", apiKey: "" },
    })
    expect(mocks.listEntityFiles).not.toHaveBeenCalled()
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "Graph projection rebuild failed for chapter",
      expect.objectContaining({ chapter: 1 }),
    )
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "Vector projection rebuild failed",
      expect.objectContaining({ error: "embed failed" }),
    )

    // 2) listEntityFiles 失败 -> warn 并安全返回
    mocks.loadValidMemorySnapshots.mockResolvedValueOnce([makeSnapshot(1)])
    mocks.writeSnapshotToWiki.mockResolvedValueOnce([])
    mocks.listEntityFiles.mockRejectedValueOnce(new Error("list boom"))
    await rebuildFromCommittedSnapshot("/proj")
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "Chapter Ingest",
      expect.stringContaining("list entities failed during global orphan cleanup"),
      expect.anything(),
    )

    // 3) 所有实体都在 allWrittenPaths 中（candidatePaths.length === 0）
    mocks.loadValidMemorySnapshots.mockResolvedValueOnce([makeSnapshot(1)])
    mocks.writeSnapshotToWiki.mockResolvedValueOnce(["/proj/wiki/entities/only.md"])
    mocks.listEntityFiles.mockResolvedValueOnce([{ name: "only.md", path: "/proj/wiki/entities/only.md" }])
    await rebuildFromCommittedSnapshot("/proj")
    expect(mocks.archiveAndRemoveEntityPage).not.toHaveBeenCalled()

    // 4) 有候选文件但全部为手工页（toArchive.length === 0）+ 全有效 summary 向量重建（skippedNoSummary === 0）
    mocks.loadValidMemorySnapshots.mockResolvedValueOnce([makeSnapshot(1, { summary: "全有效摘要" })])
    mocks.writeSnapshotToWiki.mockResolvedValueOnce([])
    mocks.listEntityFiles.mockResolvedValueOnce([{ name: "hand.md", path: "/proj/wiki/entities/hand.md" }])
    mocks.readFile.mockResolvedValueOnce("# 手工文档，无 snapshot source")
    await rebuildFromCommittedSnapshot("/proj", undefined, {
      embeddingConfig: { enabled: true, model: "m1", endpoint: "", apiKey: "" },
    })
    expect(mocks.archiveAndRemoveEntityPage).not.toHaveBeenCalled()
    expect(mocks.embedPage).toHaveBeenCalled()

    // 5) rebuildFromCommittedSnapshotStaged 委托
    const stagedRes = await rebuildFromCommittedSnapshotStaged("/proj", { now: "2026-12-31T00:00:00Z" })
    expect(mocks.runStagedMemoryRebuild).toHaveBeenCalledWith("/proj", { now: "2026-12-31T00:00:00Z" })
    expect(stagedRes).toEqual({ ok: true, rebuiltProjections: [], warnings: [] })
  })

  it("selfHealFailedProjections & replayFailedProjectionsFromLedger cover empty/committed ledger, partial concurrent merge, and error catch", async () => {
    // 1) 无 failed 投影（仅有 committed）-> attempted=false
    const committedLedger = recordProjectionStatus(emptyLedger(), 1, "character", "committed")
    mocks.loadProjectionStatusLedger.mockResolvedValueOnce(committedLedger)
    await expect(selfHealFailedProjections("/proj")).resolves.toEqual({ attempted: false, healed: [] })

    // 2) 有 failed 投影，测试并发冲突时仅返回 applied 中命中的投影
    const projA = "character"
    const projB = "foreshadow"
    const origA = PROJECTION_REGISTRY[projA]
    const origB = PROJECTION_REGISTRY[projB]
    PROJECTION_REGISTRY[projA] = {
      category: "fold_rebuildable",
      rebuildable: true,
      file: "character-states.json",
      rebuildFromSnapshots: vi.fn(async () => {}),
    }
    PROJECTION_REGISTRY[projB] = {
      category: "fold_rebuildable",
      rebuildable: true,
      file: "foreshadowing-tracker.json",
      rebuildFromSnapshots: vi.fn(async () => {}),
    }
    try {
      let failedLedger = recordProjectionStatus(emptyLedger(), 1, "vector", "failed", "not fold")
      failedLedger = recordProjectionStatus(failedLedger, 1, "sync_snapshot_to_memory", "failed", "not rebuildable")
      failedLedger = recordProjectionStatus(failedLedger, 1, projA, "failed", "err A")
      failedLedger = recordProjectionStatus(failedLedger, 2, projB, "failed", "err B")
      mocks.loadProjectionStatusLedger.mockResolvedValueOnce(failedLedger)
      mocks.loadValidMemorySnapshots.mockResolvedValueOnce([makeSnapshot(1), makeSnapshot(2)])
      // 模拟只有 projA 被并发合并写入，projB 被并发更新跳过
      mocks.mergeProjectionLedgerDelta.mockImplementationOnce(
        async (_pp: string, delta: { chapters: Record<string, Record<string, unknown>> }) =>
          new Set([delta.chapters["1"]?.[projA]]),
      )

      const partialRes = await replayFailedProjectionsFromLedger("/proj")
      expect(partialRes).toEqual({ attempted: true, healed: [projA] })
    } finally {
      if (origA) PROJECTION_REGISTRY[projA] = origA
      else delete PROJECTION_REGISTRY[projA]
      if (origB) PROJECTION_REGISTRY[projB] = origB
      else delete PROJECTION_REGISTRY[projB]
    }

    // 3) 异常捕获返回 error 字段
    mocks.loadProjectionStatusLedger.mockRejectedValueOnce(new Error("ledger unreadable"))
    const errRes = await selfHealFailedProjections("/proj")
    expect(errRes).toEqual({ attempted: true, healed: [], error: "ledger unreadable" })
  })
})
