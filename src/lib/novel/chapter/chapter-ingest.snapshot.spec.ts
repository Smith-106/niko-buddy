import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"

/**
 * chapter-ingest.ts snapshot-history / persistence coverage
 * (s/l/b/f 100% target, sibling of chapter-ingest.behavior.spec.ts).
 *
 * Covers loadSnapshot / listSnapshots / listSnapshotHistory /
 * restoreSnapshotHistory / saveEditedSnapshot / syncSnapshotToMemory /
 * deleteChapterSnapshots / exportStructuredMemoryToWiki / snapshotMarkdownPath
 * and the internal cleanup/supersede + rebuildFromCommittedSnapshot flows.
 */

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  writeFilesAtomic: vi.fn(),
  listDirectory: vi.fn(),
  fileExists: vi.fn(),
  createDirectory: vi.fn(),
  deleteFile: vi.fn(),
  archiveAndRemoveEntityPage: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: (...args: unknown[]) => fsMocks.readFile(...args),
      writeFileAtomic: (...args: unknown[]) => fsMocks.writeFileAtomic(...args),
      writeFilesAtomic: (...args: unknown[]) => fsMocks.writeFilesAtomic(...args),
      listDirectory: (...args: unknown[]) => fsMocks.listDirectory(...args),
      fileExists: (...args: unknown[]) => fsMocks.fileExists(...args),
      createDirectory: (...args: unknown[]) => fsMocks.createDirectory(...args),
      deleteFile: (...args: unknown[]) => fsMocks.deleteFile(...args),
      archiveAndRemoveEntityPage: (...args: unknown[]) => fsMocks.archiveAndRemoveEntityPage(...args),
    
  }
})

const streamChatMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
      streamChat: (...args: unknown[]) => streamChatMock(...args),
      combineAbortSignals: (signal?: AbortSignal, timeoutSignal?: AbortSignal): AbortSignal | undefined => {
        const signals = [signal, timeoutSignal].filter(Boolean) as AbortSignal[]
        if (signals.length === 0) return undefined
        if (signals.length === 1) return signals[0]
        const controller = new AbortController()
        for (const s of signals) {
          if (s.aborted) { controller.abort(); break }
          s.addEventListener("abort", () => controller.abort(), { once: true })
        }
        return controller.signal
      },
      DEFAULT_LLM_REQUEST_TIMEOUT_MS: 1000,
    
  }
})

const storeState = vi.hoisted(() => ({
  novelMode: true,
  llmConfig: { provider: "custom", model: "extract-model", customEndpoint: "http://localhost:11434", apiKey: "" } as LlmConfig,
  novelConfig: {
    communitySummaryAsync: false,
    communitySummaryEnabled: true,
    communitySummaryInterval: 5,
    reviewModel: "",
  } as NovelConfig,
  embeddingConfig: { enabled: false, model: "" },
  outputLanguage: "zh-CN",
  setCommunitySummaryError: vi.fn(),
  bumpDataVersion: vi.fn(),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: { getState: () => storeState },
  }
})

const moduleMocks = vi.hoisted(() => ({
  writeSnapshotToWiki: vi.fn(),
  writePatchFieldsToWiki: vi.fn(),
  shouldRebuildCommunitySummaries: vi.fn(),
  generateCommunitySummaries: vi.fn(),
  mergeSnapshotTimeline: vi.fn(),
  clearGraphCache: vi.fn(),
  clearTemporalFactsCache: vi.fn(),
  buildEntityLinkIndex: vi.fn(),
  resolveEntityLink: vi.fn(),
  extractEntitySummary: vi.fn(),
  embedPage: vi.fn(),
}))

vi.mock("../graph-adapter", () => ({
  canonicalizeSnapshotCharacters: (snapshot: unknown) => snapshot,
  sanitizeEntitySlug: (name: string) => name,
  writeSnapshotToWiki: (...args: unknown[]) => moduleMocks.writeSnapshotToWiki(...args),
  writePatchFieldsToWiki: (...args: unknown[]) => moduleMocks.writePatchFieldsToWiki(...args),
  canonicalizeGraphNodeId: (_snapshot: unknown, raw: string) => raw.trim(),
  detectNodeType: () => "character",
  getCharacterNamesForMatching: (snapshot: { characterAliases?: Record<string, string[]> }, name: string) => [
    name,
    ...(snapshot.characterAliases?.[name] ?? []),
  ],
  snapshotToGraphNodes: () => [],
  snapshotToGraphEdges: () => [],
}))

vi.mock("../tools/model-resolver", () => ({
  resolveNovelModel: (cfg: unknown) => cfg,
}))

vi.mock("../memory/community-summary", () => ({
  shouldRebuildCommunitySummaries: (...args: unknown[]) => moduleMocks.shouldRebuildCommunitySummaries(...args),
  generateCommunitySummaries: (...args: unknown[]) => moduleMocks.generateCommunitySummaries(...args),
}))

vi.mock("../planning/timeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/timeline")>()
  return {
    ...actual,
    mergeSnapshotTimeline: (...args: unknown[]) => moduleMocks.mergeSnapshotTimeline(...args),
  }
})

vi.mock("@/lib/graph-relevance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/graph-relevance")>()
  return {
    ...actual,
      clearGraphCache: (...args: unknown[]) => moduleMocks.clearGraphCache(...args),
    
  }
})

vi.mock("../context/context-engine", () => ({
  clearTemporalFactsCache: (...args: unknown[]) => moduleMocks.clearTemporalFactsCache(...args),
}))

vi.mock("@/lib/dedup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dedup")>()
  return {
    ...actual,
      buildEntityLinkIndex: (...args: unknown[]) => moduleMocks.buildEntityLinkIndex(...args),
      resolveEntityLink: (...args: unknown[]) => moduleMocks.resolveEntityLink(...args),
      extractEntitySummary: (...args: unknown[]) => moduleMocks.extractEntitySummary(...args),
    
  }
})


vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
      embedPage: (...args: unknown[]) => moduleMocks.embedPage(...args),
    
  }
})

import {
  backupCommunitySummariesLastGood,
  deleteChapterSnapshots,
  exportStructuredMemoryToWiki,
  listSnapshotHistory,
  listSnapshots,
  loadSnapshot,
  restoreCommunitySummariesLastGood,
  restoreSnapshotHistory,
  saveEditedSnapshot,
  snapshotMarkdownPath,
  syncSnapshotToMemory,
  type ChapterSnapshot,
} from "./chapter-ingest"
import { withProjectLock } from "../novel-locks"
import { sourceTaintLockKey } from "../memory/source-taint-tracker"
import { PROJECTION_REGISTRY } from "../projection-status-ledger"
import { saveSnapshot, withSnapshotWriteLock } from "./chapter-ingest-snapshot-io"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"

const PROJECT = "E:/Novel"

function findWrittenDomainSlice<T = Record<string, unknown>>(
  containerFile: string,
  sliceKey: string,
): T | undefined {
  for (let i = fsMocks.writeFileAtomic.mock.calls.length - 1; i >= 0; i--) {
    const [p, content] = fsMocks.writeFileAtomic.mock.calls[i]!
    if (!String(p).endsWith(`.novel/${containerFile}`)) continue
    try {
      const parsed = JSON.parse(String(content)) as Record<string, unknown>
      if (Object.prototype.hasOwnProperty.call(parsed, sliceKey)) {
        return parsed[sliceKey] as T
      }
    } catch {
      // ignore non-JSON test fixtures
    }
  }
  return undefined
}

function baseSnapshot(chapterNumber = 1, overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    summary: "摘要",
    characters: ["阿宁"],
    locations: ["码头"],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: ["阿宁：受伤"],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: [],
    timelineEvents: [],
    conflicts: [],
    endingHook: "钩子",
    graphNodes: [],
    graphEdges: [],
    sourceType: "chapter",
    sourceSequence: chapterNumber,
    revision: 1,
    snapshotId: `chapter-${chapterNumber}-r1`,
    ...overrides,
  }
}

function snapshotRaw(chapterNumber: number): Record<string, unknown> {
  return { ...baseSnapshot(chapterNumber) }
}

function defaultReadFile(path: string): string {
  const p = String(path)
  if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
  if (p.endsWith(".snapshot.json")) {
    const m = p.match(/(?:outline-)?(\d+)\.snapshot\.json$/)
    const chapterNumber = m ? Number.parseInt(m[1], 10) : 1
    return JSON.stringify(snapshotRaw(chapterNumber))
  }
  if (p.endsWith("wiki/canon.md")) return "# 正史\n"
  throw new Error("ENOENT: no such file or directory")
}

beforeEach(() => {
  vi.clearAllMocks()
  storeState.novelMode = true
  storeState.llmConfig = { provider: "custom", model: "extract-model", customEndpoint: "http://localhost:11434", apiKey: "" } as LlmConfig
  storeState.novelConfig = {
    communitySummaryAsync: false,
    communitySummaryEnabled: true,
    communitySummaryInterval: 5,
    reviewModel: "",
  } as NovelConfig
  storeState.embeddingConfig = { enabled: false, model: "" }
  storeState.outputLanguage = "zh-CN"
  fsMocks.readFile.mockImplementation((path: string) => defaultReadFile(path))
  fsMocks.listDirectory.mockRejectedValue(new Error("ENOENT: no such file or directory"))
  fsMocks.createDirectory.mockResolvedValue(undefined)
  fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  fsMocks.writeFilesAtomic.mockResolvedValue(undefined)
  fsMocks.deleteFile.mockResolvedValue(undefined)
  fsMocks.fileExists.mockResolvedValue(false)
  moduleMocks.writeSnapshotToWiki.mockResolvedValue([])
  moduleMocks.writePatchFieldsToWiki.mockResolvedValue([])
  moduleMocks.shouldRebuildCommunitySummaries.mockReturnValue(false)
  moduleMocks.generateCommunitySummaries.mockResolvedValue(undefined)
  moduleMocks.mergeSnapshotTimeline.mockResolvedValue(undefined)
  moduleMocks.clearGraphCache.mockReturnValue(undefined)
  moduleMocks.clearTemporalFactsCache.mockReturnValue(undefined)
  moduleMocks.buildEntityLinkIndex.mockReturnValue({})
  moduleMocks.resolveEntityLink.mockReturnValue(null)
  moduleMocks.extractEntitySummary.mockReturnValue(null)
  moduleMocks.embedPage.mockResolvedValue(undefined)
})

describe("saveSnapshot", () => {
  it("返回本次实际序列化的 normalized snapshot（与 JSON 写入字节逐字相同，identity 已完成）", async () => {
    const raw: ChapterSnapshot = {
      chapterId: "chapter-1",
      chapterNumber: 1,
      summary: "摘要",
      characters: ["阿宁"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: ["第一天"],
      conflicts: [],
      endingHook: "钩子",
      graphNodes: [],
      graphEdges: [],
    }

    const returned = await saveSnapshot(PROJECT, raw)

    const batch = fsMocks.writeFilesAtomic.mock.calls[0]![0] as Array<[string, string]>
    const jsonWrite = batch.find(([p]) => String(p).endsWith(".novel/snapshots/001.snapshot.json"))
    const mdWrite = batch.find(([p]) => String(p).endsWith(".novel/snapshots/001.snapshot.md"))
    expect(jsonWrite).toBeDefined()
    expect(mdWrite).toBeDefined()

    // saver 返回值就是写盘 JSON 的同一序列化，不是重算或默认值。
    expect(JSON.stringify(returned, null, 2)).toBe(String(jsonWrite![1]))
    expect(await computeCheckpointDigest(JSON.stringify(returned, null, 2)))
      .toBe(await computeCheckpointDigest(String(jsonWrite![1])))
    expect(returned.chapterId).toBe("chapter-1")
    expect(returned.revision).toBe(1)
    expect(returned.snapshotId).toBe("chapter-1-r1")
    expect(returned.sourceType).toBe("chapter")
    expect(returned.sourceSequence).toBe(1)
    // 既有 timeline 第三写语义不变：用同一 normalized snapshot 的 events。
    expect(moduleMocks.mergeSnapshotTimeline).toHaveBeenCalledWith(PROJECT, 1, returned.timelineEvents)
  })
})

describe("loadSnapshot", () => {
  it("loads and normalizes a positive chapter snapshot", async () => {
    const snapshot = await loadSnapshot(PROJECT, 1)
    expect(snapshot?.chapterNumber).toBe(1)
    expect(snapshot?.characters).toContain("阿宁")
  })

  it("loads a negative (outline) snapshot from the outline-### file", async () => {
    const snapshot = await loadSnapshot(PROJECT, -3)
    expect(snapshot?.chapterNumber).toBe(3)
  })

  it("returns null when the file is missing", async () => {
    fsMocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    await expect(loadSnapshot(PROJECT, 1)).resolves.toBeNull()
  })

  it("returns null when the file contains invalid JSON", async () => {
    fsMocks.readFile.mockResolvedValueOnce("{broken")
    await expect(loadSnapshot(PROJECT, 1)).resolves.toBeNull()
  })
})

describe("listSnapshots", () => {
  it("parses chapter and outline snapshot file names, filters junk and sorts", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "002.snapshot.json", path: `${PROJECT}/.novel/snapshots/002.snapshot.json`, is_dir: false },
      { name: "outline-001.snapshot.json", path: `${PROJECT}/.novel/snapshots/outline-001.snapshot.json`, is_dir: false },
      { name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false },
      { name: "junk.txt", path: `${PROJECT}/.novel/snapshots/junk.txt`, is_dir: false },
      { name: "not-a-number.snapshot.json", path: `${PROJECT}/.novel/snapshots/not-a-number.snapshot.json`, is_dir: false },
    ])
    await expect(listSnapshots(PROJECT)).resolves.toEqual([-1, 1, 2])
  })

  it("returns [] when the snapshot dir is missing", async () => {
    await expect(listSnapshots(PROJECT)).resolves.toEqual([])
  })
})

describe("snapshotMarkdownPath", () => {
  it("formats positive and negative chapter prefixes", () => {
    expect(snapshotMarkdownPath(PROJECT, 1)).toBe(`${PROJECT}/.novel/snapshots/001.snapshot.md`)
    expect(snapshotMarkdownPath(PROJECT, -12)).toBe(`${PROJECT}/.novel/snapshots/outline-012.snapshot.md`)
  })
})

describe("listSnapshotHistory", () => {
  it("maps, formats and sorts history entries newest-first", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "2026-06-01T00-00-00.000Z.snapshot.json", path: `${PROJECT}/.novel/snapshots/history/001/2026-06-01T00-00-00.000Z.snapshot.json`, is_dir: false },
      { name: "2026-06-02T00-00-00.000Z.snapshot.json", path: `${PROJECT}/.novel/snapshots/history/001/2026-06-02T00-00-00.000Z.snapshot.json`, is_dir: false },
      { name: "2026-06-01-00-00-00.000Z.snapshot.json", path: `${PROJECT}/.novel/snapshots/history/001/2026-06-01-00-00-00.000Z.snapshot.json`, is_dir: false },
      { name: "other.txt", path: `${PROJECT}/.novel/snapshots/history/001/other.txt`, is_dir: false },
      { name: "dir", path: `${PROJECT}/.novel/snapshots/history/001/dir`, is_dir: true },
    ])
    const entries = await listSnapshotHistory(PROJECT, 1)
    expect(entries.map((e) => e.fileName)).toEqual([
      "2026-06-02T00-00-00.000Z.snapshot.json",
      "2026-06-01T00-00-00.000Z.snapshot.json",
      "2026-06-01-00-00-00.000Z.snapshot.json",
    ])
    // ISO "T"-separated names keep the raw stem (the -HH-MM-SS transform
    // targets the legacy dash-separated timestamp format only)
    expect(entries[1]!.createdAt).toBe("2026-06-01T00-00-00.000Z")
    // legacy dash-separated names get the transform (note: the replacement
    // substitutes seconds for the millis group — source behavior, kept as-is)
    expect(entries[2]!.createdAt).toBe("2026-06-01:00:00.00Z")
  })

  it("returns [] when the history dir is missing", async () => {
    await expect(listSnapshotHistory(PROJECT, 1)).resolves.toEqual([])
  })
})

describe("saveEditedSnapshot", () => {
  it("throws on invalid snapshot data", async () => {
    // NOTE: normalizeChapterSnapshot never returns null for the spread object
    // (snapshot.chapterNumber is read before the check), so the defensive
    // throw is unreachable — the null input surfaces as a TypeError instead.
    await expect(saveEditedSnapshot(PROJECT, null as unknown as ChapterSnapshot))
      .rejects.toThrow(/Cannot read properties of null/)
  })

  it("throws Invalid snapshot data for a non-object snapshot payload", async () => {
    // 数组直接传参 (非 spread) → normalizeChapterSnapshot 顶层 Array.isArray → null → 防御性 throw
    await expect(saveEditedSnapshot(PROJECT, [] as unknown as ChapterSnapshot))
      .rejects.toThrow("Invalid snapshot data.")
  })

  it("backs up the current snapshot and saves a materialized next revision", async () => {
    const currentRaw = JSON.stringify(snapshotRaw(1))
    // current snapshot exists on disk → backup path + revision bump
    fsMocks.fileExists.mockImplementation(async (path: string) => String(path).endsWith(".novel/snapshots/001.snapshot.json"))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return currentRaw
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    const edited = baseSnapshot(1, { summary: "编辑后的摘要" })
    await saveEditedSnapshot(PROJECT, edited)
    // history backup written
    const historyWrite = fsMocks.writeFileAtomic.mock.calls.find(([p]) => String(p).includes("/history/001/"))
    expect(historyWrite).toBeTruthy()
    const history = JSON.parse(String(historyWrite![1]))
    expect(history.isHistorical).toBe(true)
    // current snapshot has revision 2 + supersedes r1
    const batchFiles = fsMocks.writeFilesAtomic.mock.calls.map(([files]) => files as Array<[string, string]>).flat()
    const jsonWrite = batchFiles.find(([p]) => String(p).endsWith(".novel/snapshots/001.snapshot.json"))
    const saved = JSON.parse(String(jsonWrite![1]))
    expect(saved.revision).toBe(2)
    expect(saved.supersedes).toBe("chapter-1-r1")
    expect(saved.isHistorical).toBe(false)
    expect(moduleMocks.clearTemporalFactsCache).toHaveBeenCalledWith(PROJECT)
  })

  it("writes the raw (non-object) current snapshot verbatim to history", async () => {
    fsMocks.fileExists.mockResolvedValueOnce(true)
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return "[]"
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    await saveEditedSnapshot(PROJECT, baseSnapshot(1))
    const historyWrite = fsMocks.writeFileAtomic.mock.calls.find(([p]) => String(p).includes("/history/001/"))
    expect(String(historyWrite![1])).toBe("[]")
  })
})

describe("restoreSnapshotHistory", () => {
  it("rejects unsafe history file names (traversal / wrong suffix / empty)", async () => {
    await expect(restoreSnapshotHistory(PROJECT, 1, "")).rejects.toThrow("Invalid snapshot history file name.")
    await expect(restoreSnapshotHistory(PROJECT, 1, "../evil.snapshot.json")).rejects.toThrow("Invalid snapshot history file name.")
    await expect(restoreSnapshotHistory(PROJECT, 1, "a/b.snapshot.json")).rejects.toThrow("Invalid snapshot history file name.")
    await expect(restoreSnapshotHistory(PROJECT, 1, "evil.json")).rejects.toThrow("Invalid snapshot history file name.")
    await expect(restoreSnapshotHistory(PROJECT, 1, "  ")).rejects.toThrow("Invalid snapshot history file name.")
  })

  it("throws when the history file holds invalid snapshot data", async () => {
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("history/001/2026-06-01.snapshot.json")) return "[]"
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return "[]"
      throw new Error("ENOENT")
    })
    await expect(restoreSnapshotHistory(PROJECT, 1, "2026-06-01.snapshot.json")).rejects.toThrow("Invalid snapshot history file.")
  })

  it.each([
    ["path traversal name", "../evil.snapshot.json", undefined, "Invalid snapshot history file name."],
    ["malformed JSON history file", "2026-06-01.snapshot.json", "{broken", /JSON|Unexpected|Expected/i],
    ["non-object history snapshot", "2026-06-01.snapshot.json", "[]", "Invalid snapshot history file."],
  ])("does not write any backup before rejecting %s", async (_kind, fileName, historyRaw, expectedError) => {
    fsMocks.fileExists.mockImplementation(async (path: string) => String(path).endsWith(".novel/snapshots/001.snapshot.json"))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(`history/001/${fileName}`) && historyRaw !== undefined) return historyRaw
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      throw new Error("ENOENT")
    })

    await expect(restoreSnapshotHistory(PROJECT, 1, fileName)).rejects.toThrow(expectedError)
    // 非法/损坏历史文件在读取或备份当前快照前即报错，绝不写盘任何历史备份或快照。
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(fsMocks.writeFilesAtomic).not.toHaveBeenCalled()
  })

  it("restores a history snapshot with a bumped revision and calls the data-version bump callback", async () => {
    const onDataVersionBump = vi.fn()
    const restored = await restoreSnapshotHistory(PROJECT, 1, "2026-06-01T00-00-00.000Z.snapshot.json", onDataVersionBump)
    expect(restored.revision).toBe(2)
    expect(restored.snapshotId).toBe("chapter-1-r2")
    expect(restored.isHistorical).toBe(false)
    const restoreBatchFiles = fsMocks.writeFilesAtomic.mock.calls.map(([files]) => files as Array<[string, string]>).flat()
    const jsonWrite = restoreBatchFiles.find(([p]) => String(p).endsWith(".novel/snapshots/001.snapshot.json"))
    expect(jsonWrite).toBeTruthy()
    expect(moduleMocks.writeSnapshotToWiki).toHaveBeenCalled()
    expect(moduleMocks.clearTemporalFactsCache).toHaveBeenCalledWith(PROJECT)
    expect(moduleMocks.clearGraphCache).toHaveBeenCalled()
    expect(onDataVersionBump).toHaveBeenCalled()
    expect(storeState.bumpDataVersion).not.toHaveBeenCalled()
  })

  it("falls back to the store bump when no callback is injected", async () => {
    await restoreSnapshotHistory(PROJECT, 1, "2026-06-01T00-00-00.000Z.snapshot.json")
    expect(storeState.bumpDataVersion).toHaveBeenCalled()
  })

  it("supersedes the existing current snapshot when one exists", async () => {
    fsMocks.fileExists.mockImplementation(async (path: string) => String(path).endsWith(".novel/snapshots/001.snapshot.json"))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify({ ...snapshotRaw(1), revision: 5, snapshotId: "chapter-1-r5" })
      if (p.endsWith("history/001/2026-06-01T00-00-00.000Z.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    await restoreSnapshotHistory(PROJECT, 1, "2026-06-01T00-00-00.000Z.snapshot.json")
    const restoreBatchFiles2 = fsMocks.writeFilesAtomic.mock.calls.map(([files]) => files as Array<[string, string]>).flat()
    const jsonWrite = restoreBatchFiles2.find(([p]) => String(p).endsWith(".novel/snapshots/001.snapshot.json"))
    const saved = JSON.parse(String(jsonWrite![1]))
    expect(saved.revision).toBe(6)
    expect(saved.supersedes).toBe("chapter-1-r5")
  })
})

describe("syncSnapshotToMemory", () => {
  it("throws on invalid snapshot data", async () => {
    // NOTE: normalizeChapterSnapshot never returns null for the spread object
    // (snapshot.chapterNumber is read before the check), so the defensive
    // throw is unreachable — the null input surfaces as a TypeError instead.
    await expect(syncSnapshotToMemory(PROJECT, null as unknown as ChapterSnapshot))
      .rejects.toThrow(/Cannot read properties of null/)
  })

  it("syncs entity pages, cognition/character/foreshadow stores and bumps data version", async () => {
    const snapshot = baseSnapshot(1, {
      knowledgeChanges: ["阿宁知道秘密"],
      characterStateChanges: ["阿宁：受伤"],
      foreshadowingChanges: ["新增伏笔：黑剑"],
    })
    const result = await syncSnapshotToMemory(PROJECT, snapshot)
    expect(result.memorySyncedAt).toBeTruthy()
    expect(result.writtenEntityPaths).toEqual([])
    // the synced snapshot itself is a valid memory snapshot → 7 memory docs written
    expect(result.memoryPagePaths).toHaveLength(7)
    expect(moduleMocks.writeSnapshotToWiki).toHaveBeenCalled()
    expect(moduleMocks.mergeSnapshotTimeline).toHaveBeenCalled()
    expect(moduleMocks.clearTemporalFactsCache).toHaveBeenCalledWith(PROJECT)
    expect(moduleMocks.clearGraphCache).toHaveBeenCalled()
    expect(storeState.bumpDataVersion).toHaveBeenCalled()
    expect(findWrittenDomainSlice("characters-store.json", "characterStates")).toBeDefined()
    expect(findWrittenDomainSlice("plot-store.json", "foreshadowing")).toBeDefined()
    expect(findWrittenDomainSlice("characters-store.json", "cognitionState")).toBeDefined()
  })

  it("does not publish memory projections when the snapshot write fails", async () => {
    fsMocks.writeFilesAtomic.mockRejectedValueOnce(new Error("synthetic snapshot write failure"))
    const snapshot = baseSnapshot(1, { knowledgeChanges: ["阿宁知道秘密"] })
    await expect(syncSnapshotToMemory(PROJECT, snapshot)).rejects.toThrow("synthetic snapshot write failure")
    expect(moduleMocks.writeSnapshotToWiki).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic.mock.calls.some(([path]) => String(path).endsWith("cognition-state.json") || String(path).includes("/wiki/memory/"))).toBe(false)
  })

  it("skips cognition/character/foreshadow sync when the change lists are empty", async () => {
    const snapshot = baseSnapshot(1, {
      knowledgeChanges: [],
      characterStateChanges: [],
      foreshadowingChanges: [],
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    expect(findWrittenDomainSlice("characters-store.json", "characterStates")).toBeUndefined()
    expect(findWrittenDomainSlice("plot-store.json", "foreshadowing")).toBeUndefined()
    expect(findWrittenDomainSlice("characters-store.json", "cognitionState")).toBeUndefined()
  })

  it("注册表条目缺 loader/saver 时跳过该投影，不让 sync 主链崩掉（防御守卫）", async () => {
    // 注册表完整性守卫：syncDirectWrite 类投影若因重构/注册疏漏丢了 load/save，
    // 必须单个跳过（继续其余类），不得让整次 sync 抛 TypeError。
    const entry = PROJECTION_REGISTRY.cognition!
    // 跳过只读类型约束注入「注册表疏漏」形态（Reflect.set 不做类型收窄，且 finally 还原）。
    const savedLoad = entry.load
    Reflect.set(entry, "load", undefined)
    try {
      const snapshot = baseSnapshot(1, {
        knowledgeChanges: ["阿宁知道秘密"],
        characterStateChanges: ["阿宁：受伤"],
        foreshadowingChanges: ["新增伏笔：黑剑"],
      })

      await expect(syncSnapshotToMemory(PROJECT, snapshot)).resolves.toMatchObject({ writtenEntityPaths: [] })

      // cognition 被跳过…
      expect(findWrittenDomainSlice("characters-store.json", "cognitionState")).toBeUndefined()
      // …其余两类照常 fold。
      expect(findWrittenDomainSlice("characters-store.json", "characterStates")).toBeDefined()
      expect(findWrittenDomainSlice("plot-store.json", "foreshadowing")).toBeDefined()
    } finally {
      Reflect.set(entry, "load", savedLoad)
    }
  })

  it("uses the injected data-version bump callback", async () => {    const bump = vi.fn()
    await syncSnapshotToMemory(PROJECT, baseSnapshot(1), bump)
    expect(bump).toHaveBeenCalled()
    expect(storeState.bumpDataVersion).not.toHaveBeenCalled()
  })

  it("sync 直写 3 类各记 committed 审计事件（#6① per-class 记账）", async () => {
    // 透传 ledger 写入：appendProjectionAuditEntry 的 RMW 需读到自身写入
    let ledgerContent = ""
    fsMocks.writeFileAtomic.mockImplementation(async (p: string, c: string) => {
      if (String(p).endsWith(".novel/projection-status.json")) {
        ledgerContent = typeof c === "string" ? c : ""
      }
    })
    fsMocks.readFile.mockImplementation((p: string) =>
      String(p).endsWith(".novel/projection-status.json") && ledgerContent
        ? Promise.resolve(ledgerContent)
        : Promise.resolve(defaultReadFile(p)),
    )
    const snapshot = baseSnapshot(1, {
      knowledgeChanges: ["阿宁知道秘密"],
      characterStateChanges: ["阿宁：受伤"],
      foreshadowingChanges: ["新增伏笔：黑剑"],
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    const ledgerWrites = fsMocks.writeFileAtomic.mock.calls
      .map(([p, c]) => ({ p: String(p), c: typeof c === "string" ? c : "" }))
      .filter(({ p }) => p.endsWith(".novel/projection-status.json"))
    const ledgerWrite = ledgerWrites[ledgerWrites.length - 1]
    expect(ledgerWrite).toBeTruthy()
    const trail = JSON.parse(ledgerWrite.c).auditTrail as Array<{ projection: string; status: string }>
    const syncEvents = trail.filter((e) => ["cognition", "character", "foreshadow"].includes(e.projection))
    expect(syncEvents.map((e) => e.projection).sort()).toEqual(["character", "cognition", "foreshadow"])
    for (const e of syncEvents) {
      expect(e.status).toBe("committed")
    }
  })

  it("单类 fold 失败记 failed 事件且不阻断其余类（#6①）", async () => {
    // 透传 ledger 写入 + 只让 characterStates 写入 characters-store.json 失败
    let ledgerContent = ""
    fsMocks.writeFileAtomic.mockImplementation(async (p: string, c: string) => {
      const path = String(p)
      if (path.endsWith(".novel/projection-status.json")) {
        ledgerContent = typeof c === "string" ? c : ""
      } else if (path.endsWith(".novel/characters-store.json") && typeof c === "string" && c.includes('"characterStates"')) {
        throw new Error("disk full")
      }
    })
    fsMocks.readFile.mockImplementation((p: string) =>
      String(p).endsWith(".novel/projection-status.json") && ledgerContent
        ? Promise.resolve(ledgerContent)
        : Promise.resolve(defaultReadFile(p)),
    )
    const snapshot = baseSnapshot(1, {
      knowledgeChanges: ["阿宁知道秘密"],
      characterStateChanges: ["阿宁：受伤"],
      foreshadowingChanges: ["新增伏笔：黑剑"],
    })
    await expect(syncSnapshotToMemory(PROJECT, snapshot)).resolves.toBeTruthy() // 不阻断
    const ledgerWrites = fsMocks.writeFileAtomic.mock.calls
      .map(([p, c]) => ({ p: String(p), c: typeof c === "string" ? c : "" }))
      .filter(({ p }) => p.endsWith(".novel/projection-status.json"))
    const ledgerWrite = ledgerWrites[ledgerWrites.length - 1]
    const trail = JSON.parse(ledgerWrite.c).auditTrail as Array<{ projection: string; status: string; error?: string }>
    const characterEvent = trail.find((e) => e.projection === "character")
    expect(characterEvent?.status).toBe("failed")
    expect(characterEvent?.error).toContain("disk full")
    expect(trail.find((e) => e.projection === "cognition")?.status).toBe("committed")
    expect(trail.find((e) => e.projection === "foreshadow")?.status).toBe("committed")
  })

  it("#7 last-good 兜底：backup 把现版摘要复制为 .last-good 快照", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "3.json", path: "E:/Novel/.novel/community-summaries/3.json", is_dir: false },
      { name: "7.json", path: "E:/Novel/.novel/community-summaries/7.json", is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (String(p).endsWith("community-summaries/3.json")) return "{\"communityId\":3,\"summary\":\"老三版\"}"
      if (String(p).endsWith("community-summaries/7.json")) return "{\"communityId\":7,\"summary\":\"老七版\"}"
      return defaultReadFile(p)
    })
    await backupCommunitySummariesLastGood(PROJECT)
    const backupWrites = fsMocks.writeFileAtomic.mock.calls
      .map(([p, c]) => [String(p), String(c)])
      .filter(([p]) => String(p).endsWith(".last-good"))
    expect(backupWrites).toHaveLength(2)
    expect(backupWrites.some(([p, c]) => p.endsWith("3.json.last-good") && c.includes("老三版"))).toBe(true)
    expect(backupWrites.some(([p, c]) => p.endsWith("7.json.last-good") && c.includes("老七版"))).toBe(true)
  })

  it("#7 last-good 兜底：restore 把 .last-good 快照复制回原位（整体失败恢复）", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "3.json.last-good", path: "E:/Novel/.novel/community-summaries/3.json.last-good", is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (String(p).endsWith("3.json.last-good")) return "{\"communityId\":3,\"summary\":\"老三版\"}"
      return defaultReadFile(p)
    })
    await restoreCommunitySummariesLastGood(PROJECT)
    const restores = fsMocks.writeFileAtomic.mock.calls
      .map(([p, c]) => [String(p), String(c)])
      .filter(([p]) => String(p).endsWith("community-summaries/3.json"))
    expect(restores).toHaveLength(1)
    expect(restores[0][1]).toContain("老三版")
    // 目录不存在/无 last-good → 幂等跳过不抛
    fsMocks.listDirectory.mockRejectedValue(new Error("ENOENT"))
    await expect(restoreCommunitySummariesLastGood(PROJECT)).resolves.toBeUndefined()
  })
})

describe("exportStructuredMemoryToWiki", () => {
  it("returns [] when the latest snapshot is not a valid memory snapshot", async () => {
    const invalid = baseSnapshot(1, { chapterNumber: 0 })
    await expect(exportStructuredMemoryToWiki(PROJECT, invalid)).resolves.toEqual([])
  })

  it("writes structured memory documents for valid snapshots", async () => {
    // chapters dir lists chapter-001.md → actual chapter numbers [1]
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/chapters")) {
        return [{ name: "chapter-001.md", path: `${PROJECT}/wiki/chapters/chapter-001.md`, is_dir: false }]
      }
      if (p.endsWith(".novel/snapshots")) {
        return [{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith("wiki/chapters/chapter-001.md")) return "---\nchapter_number: 1\n---\n# 第1章\n"
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    const paths = await exportStructuredMemoryToWiki(PROJECT, baseSnapshot(1))
    expect(paths.length).toBeGreaterThan(0)
    const memoryWrites = fsMocks.writeFileAtomic.mock.calls.filter(([p]) => String(p).includes("wiki/memory/"))
    expect(memoryWrites.length).toBe(7) // chapter-snapshots / character-cognition / character-states / foreshadowing / timeline / canon-facts / conflicts
  })

  it("accepts the latest snapshot even when the chapters dir cannot be listed", async () => {
    // chapters dir missing → actual [] → latest snapshot (chapterNumber > 0) is valid
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      if (String(path).endsWith(".novel/snapshots")) {
        return [{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    const paths = await exportStructuredMemoryToWiki(PROJECT, baseSnapshot(1))
    expect(paths.length).toBeGreaterThan(0)
  })

  it("skips chapter files whose frontmatter is not a chapter page during memory-window listing", async () => {
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/chapters")) {
        return [{ name: "chapter-001.md", path: `${PROJECT}/wiki/chapters/chapter-001.md`, is_dir: false }]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/chapters/chapter-001.md")) return "# 第1章\n\n正文（无 frontmatter）"
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    const paths = await exportStructuredMemoryToWiki(PROJECT, baseSnapshot(1))
    expect(paths.length).toBeGreaterThan(0)
  })

  it("tolerates unreadable chapter files during memory-window listing", async () => {
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/chapters")) {
        return [{ name: "chapter-001.md", path: `${PROJECT}/wiki/chapters/chapter-001.md`, is_dir: false }]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/chapters/chapter-001.md")) throw new Error("read denied")
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    const paths = await exportStructuredMemoryToWiki(PROJECT, baseSnapshot(1))
    expect(paths.length).toBeGreaterThan(0)
  })

  it("drops memory snapshots that are out of the actual-chapter window", async () => {
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/chapters")) {
        return [
          { name: "chapter-001.md", path: `${PROJECT}/wiki/chapters/chapter-001.md`, is_dir: false },
          { name: "chapter-002.md", path: `${PROJECT}/wiki/chapters/chapter-002.md`, is_dir: false },
        ]
      }
      if (p.endsWith(".novel/snapshots")) {
        return [
          { name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false },
          { name: "099.snapshot.json", path: `${PROJECT}/.novel/snapshots/099.snapshot.json`, is_dir: false },
        ]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith(".novel/snapshots/099.snapshot.json")) return JSON.stringify(snapshotRaw(99))
      if (p.endsWith("wiki/chapters/chapter-001.md")) return "---\nchapter_number: 1\n---\n"
      if (p.endsWith("wiki/chapters/chapter-002.md")) return "---\nchapter_number: 2\n---\n"
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    const paths = await exportStructuredMemoryToWiki(PROJECT, baseSnapshot(1))
    // chapter 99 is 97 above the max actual chapter 2 → invalid → excluded
    expect(paths.length).toBeGreaterThan(0)
    const docs = fsMocks.writeFileAtomic.mock.calls.filter(([p]) => String(p).includes("wiki/memory/"))
    expect(docs.length).toBe(7)
  })
})

describe("deleteChapterSnapshots (rebuild path)", () => {
  it("deletes snapshot json/md/history files, rebuilds projections and bumps", async () => {
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/chapters")) {
        return [{ name: "chapter-001.md", path: `${PROJECT}/wiki/chapters/chapter-001.md`, is_dir: false }]
      }
      if (p.endsWith(".novel/snapshots")) {
        return [{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith("wiki/chapters/chapter-001.md")) return "---\nchapter_number: 1\n---\n# 第1章\n"
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    const bump = vi.fn()
    await deleteChapterSnapshots(PROJECT, 1, bump)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/snapshots/001.snapshot.json`)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/snapshots/001.snapshot.md`)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/snapshots/history/001`)
    // rebuild folded the single snapshot into every store (4 domain containers)
    expect(findWrittenDomainSlice("characters-store.json", "characterStates")).toBeDefined()
    expect(findWrittenDomainSlice("plot-store.json", "foreshadowing")).toBeDefined()
    expect(findWrittenDomainSlice("ledgers-store.json", "emotionalArcs")).toBeDefined()
    expect(findWrittenDomainSlice("ledgers-store.json", "resourceLedger")).toBeDefined()
    expect(findWrittenDomainSlice("plot-store.json", "subplotBoard")).toBeDefined()
    const jsonWrites = fsMocks.writeFileAtomic.mock.calls.map(([p]) => String(p))
    expect(jsonWrites.some((p) => p.endsWith("wiki/memory/chapter-snapshots.md"))).toBe(true)
    expect(moduleMocks.writeSnapshotToWiki).toHaveBeenCalled()
    expect(moduleMocks.clearGraphCache).toHaveBeenCalled()
    expect(moduleMocks.clearTemporalFactsCache).toHaveBeenCalledWith(PROJECT)
    expect(bump).toHaveBeenCalled()
  })

  it("skips deleteFile when files do not exist and ignores delete failures", async () => {
    fsMocks.fileExists.mockResolvedValue(false)
    fsMocks.deleteFile.mockRejectedValue(new Error("delete denied"))
    const bump = vi.fn()
    await deleteChapterSnapshots(PROJECT, 1, bump)
    expect(fsMocks.deleteFile).not.toHaveBeenCalled()
    expect(bump).toHaveBeenCalled()
  })

  it("主快照删除失败按 fail-closed 中止；其余附属产物删除失败不阻断清理与 bump", async () => {
    // 1. 主快照 json 删除非 ENOENT 失败必须立即中止，严禁假绿清理关联台账
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockRejectedValue(new Error("delete denied"))
    const blockedBump = vi.fn()
    await expect(deleteChapterSnapshots(PROJECT, 1, blockedBump)).rejects.toThrow("删除主快照失败")
    expect(blockedBump).not.toHaveBeenCalled()

    // 2. 主快照删除成功后，其余 6 条附属产物删除失败逐条容错，不阻断后续删除与 bump
    fsMocks.deleteFile.mockReset()
    fsMocks.deleteFile.mockImplementation(async (path: string) => {
      if (String(path).endsWith("001.snapshot.json")) return undefined
      throw new Error("delete denied")
    })
    const bump = vi.fn()
    await expect(deleteChapterSnapshots(PROJECT, 1, bump)).resolves.toBeUndefined()

    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/snapshots/001.snapshot.json`)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/snapshots/001.snapshot.md`)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/snapshots/history/001`)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/chapter-ingest-output/001.output.json`)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/chapter-ingest-output/001.wiki-patch.json`)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/chapter-ingest-output/001.search-index.json`)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith(`${PROJECT}/.novel/chapter-ingest-output/001.vector-index.json`)
    expect(fsMocks.deleteFile).toHaveBeenCalledTimes(7)
    expect(bump).toHaveBeenCalledTimes(1)
  })

  it("re-embeds every snapshot when the embedding config is enabled, tolerating embed failures", async () => {
    storeState.embeddingConfig = { enabled: true, model: "emb" }
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/chapters")) {
        return [{ name: "chapter-001.md", path: `${PROJECT}/wiki/chapters/chapter-001.md`, is_dir: false }]
      }
      if (p.endsWith(".novel/snapshots")) {
        return [
          { name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false },
          { name: "002.snapshot.json", path: `${PROJECT}/.novel/snapshots/002.snapshot.json`, is_dir: false },
        ]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith(".novel/snapshots/002.snapshot.json")) return JSON.stringify(snapshotRaw(2))
      if (p.endsWith("wiki/chapters/chapter-001.md")) return "---\nchapter_number: 1\n---\n"
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    moduleMocks.embedPage.mockImplementation(async (_pp: string, pageId: string) => {
      if (pageId === "chapter-002") throw new Error("embed boom")
      return undefined
    })
    await deleteChapterSnapshots(PROJECT, 1)
    expect(moduleMocks.embedPage).toHaveBeenCalledTimes(2)
  })

  it("tolerates per-chapter graph rebuild failures", async () => {
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      if (String(path).endsWith(".novel/snapshots")) {
        return [{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    moduleMocks.writeSnapshotToWiki.mockRejectedValue(new Error("graph rebuild boom"))
    await expect(deleteChapterSnapshots(PROJECT, 1)).resolves.toBeUndefined()
  })

  it("serializes behind withSnapshotWriteLock for the same chapter", async () => {
    const order: string[] = []
    let lockEntered!: () => void
    const entered = new Promise<void>((resolve) => { lockEntered = resolve })
    let releaseLock!: () => void
    const gate = new Promise<void>((resolve) => { releaseLock = resolve })

    fsMocks.fileExists.mockImplementation(async () => {
      order.push("delete-checked")
      return false
    })

    const holder = withSnapshotWriteLock(PROJECT, 1, async () => {
      lockEntered()
      await gate
      order.push("holder-finished")
    })
    await entered

    const deleting = deleteChapterSnapshots(PROJECT, 1, vi.fn())
    try {
      await Promise.resolve()
      await Promise.resolve()
      // 写锁未释放前，deleteChapterSnapshots 不得进入删除或重建路径。
      expect(order).toEqual([])
      expect(fsMocks.fileExists).not.toHaveBeenCalled()
      expect(fsMocks.deleteFile).not.toHaveBeenCalled()
    } finally {
      releaseLock()
      await Promise.all([holder, deleting])
    }
    expect(order[0]).toBe("holder-finished")
    expect(order).toContain("delete-checked")
  })

  it("Axis B #2: 快照 JSON 缺失时仍清理污点台账 stale 条目，且 taint 传播在释放 snapshot 写锁之后执行", async () => {
    const ledgerPath = `${PROJECT}/.novel/source-taint-ledger.json`
    const initialLedger = {
      version: 1,
      entries: {
        "1": {
          chapterNumber: 1,
          path: `${PROJECT}/wiki/chapters/chapter-001.md`,
          sourceRefs: [],
          sourceReceiptHash: "h1",
          needs_review: true,
          taintReasons: ["stale"],
          dirtySources: ["canon:old"],
        },
        "2": {
          chapterNumber: 2,
          path: `${PROJECT}/wiki/chapters/chapter-002.md`,
          sourceRefs: [],
          sourceReceiptHash: "h2",
          needs_review: false,
          taintReasons: [],
          dirtySources: [],
        },
      },
    }
    let currentLedgerRaw = JSON.stringify(initialLedger)

    fsMocks.fileExists.mockResolvedValue(false)
    fsMocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === ledgerPath) return currentLedgerRaw
      throw new Error("ENOENT")
    })
    fsMocks.writeFileAtomic.mockImplementation(async (p: unknown, content: unknown) => {
      if (String(p) === ledgerPath) currentLedgerRaw = String(content)
    })

    // 1) 持有 source-taint 锁时启动 deleteChapterSnapshots，验证其在释放 snapshot 写锁之后才等待 source-taint 锁（无嵌套锁）
    let releaseTaintLock!: () => void
    const taintGate = new Promise<void>((resolve) => { releaseTaintLock = resolve })
    let taintEntered!: () => void
    const taintEnteredPromise = new Promise<void>((resolve) => { taintEntered = resolve })
    let bumpDone!: () => void
    const bumpDonePromise = new Promise<void>((resolve) => { bumpDone = resolve })

    const taintHolder = withProjectLock(sourceTaintLockKey(PROJECT), async () => {
      taintEntered()
      await taintGate
    })
    await taintEnteredPromise

    const deleting = deleteChapterSnapshots(PROJECT, 1, () => bumpDone())
    await bumpDonePromise

    // 此时 bump 已触发且 snapshot 写锁已释放，第二个 snapshot 写锁可立即获取，即使 source-taint 锁尚未释放
    let secondSnapshotAcquired = false
    await withSnapshotWriteLock(PROJECT, 1, async () => {
      secondSnapshotAcquired = true
    })
    expect(secondSnapshotAcquired).toBe(true)

    releaseTaintLock()
    await Promise.all([taintHolder, deleting])

    const saved = JSON.parse(currentLedgerRaw) as { entries: Record<string, unknown> }
    expect(saved.entries["1"]).toBeUndefined()
    expect(saved.entries["2"]).toBeDefined()
  })
})

describe("superseded-entity cleanup (cleanupSupersededEntityFiles)", () => {
  it("deletes entity files whose snapshot_id matches the current supersedes", async () => {
    const snapshot = baseSnapshot(1, { supersedes: "chapter-1-r1", revision: 2 })
    fsMocks.listDirectory.mockImplementation(async (dir: string) =>
      String(dir).includes("wiki/entities")
        ? [{ name: "旧阿宁.md", path: `${PROJECT}/wiki/entities/旧阿宁.md`, is_dir: false }]
        : [],
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/entities/旧阿宁.md")) {
        return "---\nsnapshot_id: chapter-1-r1\n---\n旧内容"
      }
      throw new Error("ENOENT")
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    expect(fsMocks.archiveAndRemoveEntityPage).toHaveBeenCalledWith(
      `${PROJECT}/wiki/entities/旧阿宁.md`,
      expect.stringContaining(`${PROJECT}/.novel/archived-superseded-entities/`),
      "superseded_entity_cleanup",
    )
  })

  it("deletes entity files from an older revision of the same source chapter", async () => {
    const snapshot = baseSnapshot(1, { sourceType: "chapter", sourceSequence: 1, revision: 3 })
    fsMocks.listDirectory.mockImplementation(async (dir: string) =>
      String(dir).includes("wiki/entities")
        ? [{ name: "旧页.md", path: `${PROJECT}/wiki/entities/旧页.md`, is_dir: false }]
        : [],
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/entities/旧页.md")) {
        return "---\nsource_type: chapter\nsource_sequence: 1\nsource_revision: 2\n---\n旧内容"
      }
      throw new Error("ENOENT")
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    expect(fsMocks.archiveAndRemoveEntityPage).toHaveBeenCalledWith(
      `${PROJECT}/wiki/entities/旧页.md`,
      expect.stringContaining(`${PROJECT}/.novel/archived-superseded-entities/`),
      "superseded_entity_cleanup",
    )
  })

  it("keeps entity files that reference only other snapshots", async () => {
    const snapshot = baseSnapshot(1, { revision: 2, snapshotId: "chapter-1-r2" })
    fsMocks.listDirectory.mockImplementation(async (dir: string) =>
      String(dir).includes("wiki/entities")
        ? [{ name: "其他页.md", path: `${PROJECT}/wiki/entities/其他页.md`, is_dir: false }]
        : [],
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/entities/其他页.md")) {
        return "---\nsource: 001.snapshot.json 999.snapshot.json\n---\n其他内容"
      }
      throw new Error("ENOENT")
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    expect(fsMocks.archiveAndRemoveEntityPage).not.toHaveBeenCalled()
  })

  it("deletes entity files that reference only the current snapshot source", async () => {
    const snapshot = baseSnapshot(1, { revision: 2, snapshotId: "chapter-1-r2" })
    fsMocks.listDirectory.mockImplementation(async (dir: string) =>
      String(dir).includes("wiki/entities")
        ? [{ name: "纯当前.md", path: `${PROJECT}/wiki/entities/纯当前.md`, is_dir: false }]
        : [],
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/entities/纯当前.md")) {
        return "---\nsource: 001.snapshot.json\n---\n内容"
      }
      throw new Error("ENOENT")
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    expect(fsMocks.archiveAndRemoveEntityPage).toHaveBeenCalledWith(
      `${PROJECT}/wiki/entities/纯当前.md`,
      expect.stringContaining(`${PROJECT}/.novel/archived-superseded-entities/`),
      "superseded_entity_cleanup",
    )
  })

  it("skips unreadable entity files and ignores delete failures", async () => {
    const snapshot = baseSnapshot(1, { revision: 2, snapshotId: "chapter-1-r2" })
    fsMocks.listDirectory.mockImplementation(async (dir: string) =>
      String(dir).includes("wiki/entities")
        ? [
            { name: "a.md", path: `${PROJECT}/wiki/entities/a.md`, is_dir: false },
            { name: "b.md", path: `${PROJECT}/wiki/entities/b.md`, is_dir: false },
          ]
        : [],
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/entities/a.md")) return "---\nsource: 001.snapshot.json\n---\n"
      throw new Error("ENOENT")
    })
    fsMocks.archiveAndRemoveEntityPage.mockRejectedValue(new Error("delete denied"))
    await syncSnapshotToMemory(PROJECT, snapshot)
    // b.md unreadable → skipped; a.md delete failure ignored
    expect(fsMocks.archiveAndRemoveEntityPage).toHaveBeenCalled()
  })

  it("is a no-op when the entities dir cannot be listed", async () => {
    await syncSnapshotToMemory(PROJECT, baseSnapshot(1))
    expect(fsMocks.archiveAndRemoveEntityPage).not.toHaveBeenCalled()
  })

  it("keeps freshly written entity files out of the deletion candidates", async () => {
    const snapshot = baseSnapshot(1, { revision: 2, snapshotId: "chapter-1-r2" })
    moduleMocks.writeSnapshotToWiki.mockResolvedValue([`${PROJECT}/wiki/entities/阿宁.md`])
    fsMocks.listDirectory.mockImplementation(async (dir: string) =>
      String(dir).includes("wiki/entities")
        ? [{ name: "阿宁.md", path: `${PROJECT}/wiki/entities/阿宁.md`, is_dir: false }]
        : [],
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/entities/阿宁.md")) return "---\nsource: 001.snapshot.json\n---\n"
      throw new Error("ENOENT")
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    expect(fsMocks.archiveAndRemoveEntityPage).not.toHaveBeenCalled()
  })

  it("全路径比对：同名嵌套/顶层文件不再被 basename 误配；混引其他章节的文件永不删", async () => {
    const snapshot = baseSnapshot(1, { revision: 2, snapshotId: "chapter-1-r2", supersedes: "chapter-1-r1" })
    // 实际写出的只有嵌套 items/Same.md —— 顶层同名 Same.md 不得被 basename 误配成
    // written 而跳过（flatten 旧 bug），嵌套同路径本身受 writtenPaths 全路径保护。
    moduleMocks.writeSnapshotToWiki.mockResolvedValue([`${PROJECT}/wiki/entities/items/Same.md`])
    fsMocks.listDirectory.mockImplementation(async (dir: string) =>
      String(dir).includes("wiki/entities")
        ? [
            { name: "entities", path: `${PROJECT}/wiki/entities`, is_dir: true, children: [
              { name: "Same.md", path: `${PROJECT}/wiki/entities/Same.md`, is_dir: false },
              { name: "items", path: `${PROJECT}/wiki/entities/items`, is_dir: true, children: [
                { name: "Same.md", path: `${PROJECT}/wiki/entities/items/Same.md`, is_dir: false },
              ] },
              { name: "characters", path: `${PROJECT}/wiki/entities/characters`, is_dir: true, children: [
                { name: "Old.md", path: `${PROJECT}/wiki/entities/characters/Old.md`, is_dir: false },
                { name: "Shared.md", path: `${PROJECT}/wiki/entities/characters/Shared.md`, is_dir: false },
              ] },
            ] },
          ]
        : [],
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      // 顶层同名文件：仅引用本章快照 → 孤儿，应删。
      if (p.endsWith("wiki/entities/Same.md")) return "---\nsource: 001.snapshot.json\n---\n顶层同名旧页"
      // 嵌套 stale：仅引用本章快照 → 孤儿，应删。
      if (p.endsWith("wiki/entities/characters/Old.md")) return "---\nsource: 001.snapshot.json\n---\n嵌套旧页"
      // 嵌套 mixed：引用了其他章节快照（002）→ 永不删，即便 metadata snapshot_id 命中 supersedes。
      if (p.endsWith("wiki/entities/characters/Shared.md")) return "---\nsnapshot_id: chapter-1-r1\nsource: 001.snapshot.json 002.snapshot.json\n---\n混引页"
      throw new Error("ENOENT")
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    const deletes = fsMocks.archiveAndRemoveEntityPage.mock.calls.map(([p]) => String(p))
    // 精确归档清理两个孤儿路径：顶层同名 + 嵌套 stale。
    expect(deletes).toEqual([
      `${PROJECT}/wiki/entities/Same.md`,
      `${PROJECT}/wiki/entities/characters/Old.md`,
    ])
  })
})
describe("snapshot residual branches (L2A)", () => {
  it("restores with no current snapshot on disk (null-current fallbacks)", async () => {
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) throw new Error("ENOENT")
      if (p.includes("history/001/")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    const restored = await restoreSnapshotHistory(PROJECT, 1, "2026-06-01T00-00-00.000Z.snapshot.json")
    expect(restored.revision).toBe(2)
    expect(restored.supersedes).toBe("chapter-1-r1")
  })

  it("rejects an undefined history file name through the ?? '' fallback", async () => {
    await expect(restoreSnapshotHistory(PROJECT, 1, undefined as unknown as string))
      .rejects.toThrow("Invalid snapshot history file name.")
  })

  it("ignores entity files whose source_sequence is not numeric", async () => {
    const snapshot = baseSnapshot(1, { revision: 2, snapshotId: "chapter-1-r2" })
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "怪页.md", path: `${PROJECT}/wiki/entities/怪页.md`, is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path).endsWith("wiki/entities/怪页.md")) {
        return "---\nsource_type: chapter\nsource_sequence: abc\nsource_revision: 1\n---\n内容"
      }
      throw new Error("ENOENT")
    })
    await syncSnapshotToMemory(PROJECT, snapshot)
    expect(fsMocks.deleteFile).not.toHaveBeenCalled()
  })

  it("logs String(err) when graph rebuild fails with a non-Error", async () => {
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      if (String(path).endsWith(".novel/snapshots")) {
        return [{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    moduleMocks.writeSnapshotToWiki.mockRejectedValue("graph rebuild boom string")
    await expect(deleteChapterSnapshots(PROJECT, 1)).resolves.toBeUndefined()
  })

  it("logs String(err) when vector re-embed fails with a non-Error", async () => {
    storeState.embeddingConfig = { enabled: true, model: "emb" }
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      if (String(path).endsWith(".novel/snapshots")) {
        return [{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }]
      }
      throw new Error("ENOENT")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/snapshots/001.snapshot.json")) return JSON.stringify(snapshotRaw(1))
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT")
    })
    moduleMocks.embedPage.mockRejectedValue("embed boom string")
    await expect(deleteChapterSnapshots(PROJECT, 1)).resolves.toBeUndefined()
  })
})
