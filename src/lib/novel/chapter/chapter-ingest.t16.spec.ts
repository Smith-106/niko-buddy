import { beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import type { StreamCallbacks } from "@/lib/llm-client"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"

/**
 * chapter-ingest.ts — T16 (F-14) canon 影子双写钩子覆盖。
 *
 * 验证：
 *  1. `isCanonDualWriteEligible` 仅 final/accepted 放行；pending/draft/... 拦截。
 *  2. `buildCanonDualWriteOps` 从 `newCanonFacts` 派生 episode 双写操作（digest = SHA-256 幂等键）。
 *  3. `runCanonDualWriteHook` 单点调用：deps 未注入 / reject(pending/draft) / 无新事实 → 不写 canon；
 *     final+事实 → 调 shadowWriteCanon；双写异常 → 非致命告警不阻断。
 *  4. 集成：ingestChapter 在 final 章路径触发双写；draft 章 early-return 不触达双写（reject 先于双写）。
 *
 * 复用 behavior spec 的依赖 mock 骨架，使 ingestChapter 完整跑通到钩子点；
 * 双写本身用真实 `shadowWriteCanon` + 注入 mock deps（writeCanon 断言）。
 */

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  writeFilesAtomic: vi.fn(),
  listDirectory: vi.fn(),
  fileExists: vi.fn(),
  createDirectory: vi.fn(),
  deleteFile: vi.fn(),
}))

const sourceFs = vi.hoisted(() => ({
  chapterPath: "E:/Novel/wiki/chapters/chapter-001.md",
  chapterSource: null as string | null,
  chapterSequence: [] as Array<string | Error>,
}))

/**
 * MF-01: 显式 chapterPath 保持稳定正文（初始 read 与提交前同路径复查同源），
 * unrelated paths 仍走各用例原本的 per-test 行为（ENOENT/错误/wiki-patch）。
 */
function mockChapterSource(content: string, path: string = sourceFs.chapterPath): void {
  sourceFs.chapterPath = path
  sourceFs.chapterSource = content
  sourceFs.chapterSequence = []
}

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: (path: unknown) => {
        const p = String(path)
        if (p === sourceFs.chapterPath) {
          const queued = sourceFs.chapterSequence.shift()
          if (queued instanceof Error) return Promise.reject(queued)
          if (typeof queued === "string") return Promise.resolve(queued)
          if (sourceFs.chapterSource !== null) return Promise.resolve(sourceFs.chapterSource)
        }
        return fsMocks.readFile(path)
      },
      writeFileAtomic: (...args: unknown[]) => fsMocks.writeFileAtomic(...args),
      writeFilesAtomic: (...args: unknown[]) => fsMocks.writeFilesAtomic(...args),
      listDirectory: (...args: unknown[]) => fsMocks.listDirectory(...args),
      fileExists: (...args: unknown[]) => fsMocks.fileExists(...args),
      createDirectory: (...args: unknown[]) => fsMocks.createDirectory(...args),
      deleteFile: (...args: unknown[]) => fsMocks.deleteFile(...args),
    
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
    reviewModel: "review-model",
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
  buildCanonDualWriteOps,
  collectSnapshotKnownBy,
  ingestChapter,
  isCanonDualWriteEligible,
  parseCanonFactTriple,
  parseFactsSubject,
  readBackChapterCanonEvidence,
  runCanonDualWriteHook,
  runCanonDualWriteHookOutcome,
  type ChapterSnapshot,
} from "./chapter-ingest"
import type { RawCanonEdge } from "../canon/canon-graph-client"
import { buildChapterIngestOutput } from "./chapter-ingest-output"
import { parseFrontmatter } from "@/lib/frontmatter"
import { computeCheckpointDigest, computeCheckpointDigestOf } from "../pipeline/checkpoint-digest"
import type { CanonDualWriteDeps } from "../canon/canon-dual-write"

const PROJECT = "E:/Novel"
const CHAPTER_PATH = sourceFs.chapterPath

function chapterContent(overrides: Record<string, string | number> = {}): string {
  const fm = {
    type: "chapter",
    chapter_number: 1,
    chapter_status: "final",
    title: "第1章 开局",
    ...overrides,
  }
  const fmLines = Object.entries(fm).map(([k, v]) => `${k}: ${typeof v === "string" && /[:#]/.test(v) ? `"${v}"` : v}`)
  return `---\n${fmLines.join("\n")}\n---\n\n# 第1章 开局\n\n正文内容……`
}

function llmSnapshotJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chapterId: "chapter-1",
    chapterNumber: 1,
    summary: "主角来到码头",
    characters: ["阿宁"],
    characterAliases: { 阿宁: ["宁"] },
    locations: ["码头"],
    organizations: [],
    items: [],
    events: ["夺剑大战"],
    characterStateChanges: ["阿宁：受伤"],
    relationshipChanges: [],
    knowledgeChanges: ["阿宁知道秘密"],
    foreshadowingChanges: ["新增伏笔：黑剑"],
    newCanonFacts: ["主角佩剑名为黑剑"],
    timelineEvents: ["第一天：抵达码头"],
    conflicts: ["对峙"],
    endingHook: "结尾钩子",
    graphNodes: [],
    graphEdges: [],
    ...overrides,
  }
}

function mockLlmJsonResponse(json: unknown, fence = ""): void {
  streamChatMock.mockImplementation(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
    const payload = typeof json === "string" ? json : JSON.stringify(json)
    callbacks.onToken(fence ? `\`\`\`${fence}\n${payload}\n\`\`\`` : payload)
    callbacks.onDone()
  })
}

function setupDefaultFs(): void {
  fsMocks.readFile.mockImplementation(async (path: string) => {
    const p = String(path)
    if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
    throw new Error("ENOENT: no such file or directory")
  })
  fsMocks.listDirectory.mockRejectedValue(new Error("ENOENT: no such file or directory"))
}

/** 构造最小章节快照（仅双写派生所需字段）。 */
function snapshotWithFacts(facts: string[] | undefined): ChapterSnapshot {
  return {
    chapterId: "chapter-1",
    chapterNumber: 1,
    summary: "摘要",
    characters: [],
    locations: [],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: facts as string[],
    timelineEvents: [],
    conflicts: [],
    endingHook: "",
    graphNodes: [],
    graphEdges: [],
  } as unknown as ChapterSnapshot
}

/** 注入双写 deps 的工厂；writeCanon/writeLegacy 为可断言 spy。 */
type T16TestDeps = CanonDualWriteDeps & { writeCanon: Mock; writeLegacy: Mock }

function makeDeps(extra: Partial<T16TestDeps> = {}): T16TestDeps {
  const writeCanon = vi.fn(async () => ({ ok: true, revision: 1 }))
  const writeLegacy = vi.fn(async () => ({ ok: true }))
  return {
    writeCanon,
    writeLegacy,
    queueRead: async () => "",
    queueWrite: async () => {},
    ...extra,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  invokeMock.mockReset()
  invokeMock.mockRejectedValue(new Error("tauri unavailable"))
  sourceFs.chapterPath = "E:/Novel/wiki/chapters/chapter-001.md"
  sourceFs.chapterSource = null
  sourceFs.chapterSequence = []
  storeState.novelMode = true
  storeState.llmConfig = { provider: "custom", model: "extract-model", customEndpoint: "http://localhost:11434", apiKey: "" } as LlmConfig
  storeState.novelConfig = {
    communitySummaryAsync: false,
    communitySummaryEnabled: true,
    communitySummaryInterval: 5,
    reviewModel: "review-model",
  } as NovelConfig
  storeState.embeddingConfig = { enabled: false, model: "" }
  storeState.outputLanguage = "zh-CN"
  setupDefaultFs()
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

describe("isCanonDualWriteEligible（reject 先于双写守卫）", () => {
  it("final → 放行", () => {
    expect(isCanonDualWriteEligible({ chapter_status: "final" })).toBe(true)
  })

  it("accepted → 放行（已 accept 章路径）", () => {
    expect(isCanonDualWriteEligible({ chapter_status: "accepted" })).toBe(true)
  })

  it("draft → 拦截（不写 canon）", () => {
    expect(isCanonDualWriteEligible({ chapter_status: "draft" })).toBe(false)
  })

  it("outline/revised/archived → 拦截", () => {
    expect(isCanonDualWriteEligible({ chapter_status: "outline" })).toBe(false)
    expect(isCanonDualWriteEligible({ chapter_status: "revised" })).toBe(false)
    expect(isCanonDualWriteEligible({ chapter_status: "archived" })).toBe(false)
  })

  it("chapter_status 缺失 / 非字符串 → 拦截", () => {
    expect(isCanonDualWriteEligible({})).toBe(false)
    expect(isCanonDualWriteEligible({ chapter_status: 5 })).toBe(false)
    expect(isCanonDualWriteEligible({ chapter_status: "FINAL" })).toBe(false)
  })
})

describe("buildCanonDualWriteOps（从 newCanonFacts 派生 episode + world_fact 双写操作）", () => {
  it("无 newCanonFacts（undefined）→ 空操作集", async () => {
    const ops = await buildCanonDualWriteOps(snapshotWithFacts(undefined))
    expect(ops).toEqual([])
  })

  it("newCanonFacts 为空数组 → 空操作集", async () => {
    const ops = await buildCanonDualWriteOps(snapshotWithFacts([]))
    expect(ops).toEqual([])
  })

  it("每条新正史事实同时派生 episode 与 world_fact 双写操作，episode digest 保持向后兼容", async () => {
    const facts = ["主角佩剑名为黑剑", "码头设防"]
    const ops = await buildCanonDualWriteOps(snapshotWithFacts(facts))
    expect(ops).toHaveLength(4)

    const digest0 = await computeCheckpointDigestOf({ chapter: 1, fact: facts[0] })
    const digest1 = await computeCheckpointDigestOf({ chapter: 1, fact: facts[1] })

    expect(ops[0]!.digest).toBe(digest0)
    expect(ops[1]!.digest).toBe(digest1)

    expect(ops[0]!.canonPayload).toEqual({
      kind: "episode",
      episode: {
        id: `ch1-ep-${digest0.slice(0, 12)}`,
        chapter_number: 1,
        entity_id: "chapter-1",
        summary: facts[0],
        digest: digest0,
      },
    })
    expect(ops[1]!.canonPayload).toEqual({
      kind: "episode",
      episode: {
        id: `ch1-ep-${digest1.slice(0, 12)}`,
        chapter_number: 1,
        entity_id: "chapter-1",
        summary: facts[1],
        digest: digest1,
      },
    })
    // 旧 view 占位负载（episode 保留 snapshot_fact；world_fact 走 snapshot_world_fact 不重入 legacy JSONL）
    expect(ops[0]!.legacyPayload).toEqual({ kind: "snapshot_fact", chapterNumber: 1, fact: facts[0] })
    expect(ops[0]!.content).toEqual({ chapter: 1, fact: facts[0] })

    const wfContent0 = {
      chapter: 1,
      kind: "world_fact",
      fact: facts[0],
      sourceId: "主角佩剑",
      predicate: "名为",
      targetId: "黑剑",
    }
    const wfDigest0 = await computeCheckpointDigestOf(wfContent0)
    expect(ops[2]!.digest).toBe(wfDigest0)
    expect(ops[2]!.legacyPayload).toEqual({
      kind: "snapshot_world_fact",
      chapterNumber: 1,
      fact: facts[0],
      subject: "主角佩剑",
      predicate: "名为",
      object: "黑剑",
    })
    expect(ops[2]!.canonPayload).toEqual({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 1,
        caused_by: "snapshot-world-facts",
        new_edges: [
          {
            id: `ch1-wf-${wfDigest0.slice(0, 12)}`,
            source_id: "主角佩剑",
            target_id: "黑剑",
            predicate: "名为",
            edge_kind: "world_fact",
            valid_at: 1,
            source_chapter: 1,
            revealed_at: 1,
            known_by: [],
            modality: "assertive",
            digest: wfDigest0,
          },
        ],
      },
    })

    const wfContent1 = {
      chapter: 1,
      kind: "world_fact",
      fact: facts[1],
      sourceId: "码头设防",
      predicate: "world_fact",
      targetId: "码头设防",
    }
    const wfDigest1 = await computeCheckpointDigestOf(wfContent1)
    expect(ops[3]!.digest).toBe(wfDigest1)
    expect(ops[3]!.canonPayload).toEqual({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 1,
        caused_by: "snapshot-world-facts",
        new_edges: [
          {
            id: `ch1-wf-${wfDigest1.slice(0, 12)}`,
            source_id: "码头设防",
            target_id: "码头设防",
            predicate: "world_fact",
            edge_kind: "world_fact",
            valid_at: 1,
            source_chapter: 1,
            revealed_at: 1,
            known_by: [],
            modality: "assertive",
            digest: wfDigest1,
          },
        ],
      },
    })
    // 单参调用纯确定性，绝不触发 IPC
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("parseCanonFactTriple：中文冒号/属性/动词与无结构回退解析确定且同角色不同事实不互撞", () => {
    expect(parseCanonFactTriple("林澈：佩剑名为黑剑", "chapter-1")).toEqual({
      sourceId: "林澈",
      predicate: "佩剑",
      targetId: "黑剑",
    })
    expect(parseCanonFactTriple("林澈：佩剑：霜刃", "chapter-2")).toEqual({
      sourceId: "林澈",
      predicate: "佩剑",
      targetId: "霜刃",
    })
    expect(parseCanonFactTriple("林澈的佩剑改为霜刃", "chapter-2")).toEqual({
      sourceId: "林澈",
      predicate: "佩剑",
      targetId: "霜刃",
    })
    expect(parseCanonFactTriple("林澈位于临冬镇", "chapter-1")).toEqual({
      sourceId: "林澈",
      predicate: "位于",
      targetId: "临冬镇",
    })
    expect(parseCanonFactTriple("主角佩剑名为黑剑", "chapter-1")).toEqual({
      sourceId: "主角佩剑",
      predicate: "名为",
      targetId: "黑剑",
    })
    expect(parseCanonFactTriple("码头设防", "chapter-1")).toEqual({
      sourceId: "码头设防",
      predicate: "world_fact",
      targetId: "码头设防",
    })
    // 同一角色的多条属性事实谓词互异，跨章改剑则命中同一 (sourceId, predicate)
    const swordV1 = parseCanonFactTriple("林澈：佩剑名为黑剑", "chapter-1")
    const identity = parseCanonFactTriple("林澈：身份是金鳞卫", "chapter-1")
    const swordV2 = parseCanonFactTriple("林澈的佩剑变为霜刃", "chapter-5")
    expect(swordV1.predicate).not.toBe(identity.predicate)
    expect({ sourceId: swordV2.sourceId, predicate: swordV2.predicate }).toEqual({
      sourceId: swordV1.sourceId,
      predicate: swordV1.predicate,
    })
  })

  it("known_by 归一化去重保序（povCharacter + presentCharacters + characters），且模态边合并认知主体", async () => {
    expect(
      collectSnapshotKnownBy(
        {
          povCharacter: " 林澈 ",
          presentCharacters: ["林澈", " 姜氏 ", ""],
          characters: ["姜氏", "沈舟", "  "],
        },
        [" 阿宁 ", "林澈"],
      ),
    ).toEqual(["阿宁", "林澈", "姜氏", "沈舟"])

    const snap = {
      ...snapshotWithFacts(["林澈：佩剑名为黑剑"]),
      chapterNumber: 3,
      povCharacter: " 林澈 ",
      presentCharacters: ["林澈", "姜氏"],
      characters: ["姜氏", "沈舟", "  "],
      beliefFacts: [{ subject: "林晚", predicate: "认为", object: "沈舟是凶手" }],
      hypothesisFacts: [{ subject: "沈舟", predicate: "猜测", object: "地宫有密道" }],
    } as ChapterSnapshot & { presentCharacters: string[] }

    const ops = await buildCanonDualWriteOps(snap)
    expect(ops).toHaveLength(4)

    const wfEdge = (ops[1]!.canonPayload as { kind: "supersede"; request: { new_edges: Array<Record<string, unknown>> } }).request.new_edges[0]!
    expect(wfEdge.known_by).toEqual(["林澈", "姜氏", "沈舟"])
    expect(wfEdge.source_chapter).toBe(3)
    expect(wfEdge.revealed_at).toBe(3)

    const beliefEdge = (ops[2]!.canonPayload as { kind: "supersede"; request: { new_edges: Array<Record<string, unknown>> } }).request.new_edges[0]!
    expect(beliefEdge.known_by).toEqual(["林晚", "林澈", "姜氏", "沈舟"])
    expect(beliefEdge.source_chapter).toBe(3)
    expect(beliefEdge.revealed_at).toBe(3)

    const hypEdge = (ops[3]!.canonPayload as { kind: "supersede"; request: { new_edges: Array<Record<string, unknown>> } }).request.new_edges[0]!
    expect(hypEdge.known_by).toEqual(["沈舟", "林澈", "姜氏"])
    expect(hypEdge.source_chapter).toBe(3)
    expect(hypEdge.revealed_at).toBe(3)
  })

  it("real old_edge_ids：仅纳入严格早章活跃同模态冲突边，排除同章/已失效/归档/异模态/同值边", async () => {
    const snap: ChapterSnapshot = {
      ...snapshotWithFacts(["林澈的佩剑改为霜刃"]),
      chapterNumber: 5,
      beliefFacts: [{ subject: "林晚", predicate: "认为", object: "沈舟无辜" }],
    }
    const existingEdges: RawCanonEdge[] = [
      // 命中：第 1 章活跃 assertive 佩剑=黑剑（冲突值）
      { id: "e-prior-sword", source_id: "林澈", target_id: "黑剑", predicate: "佩剑", edge_kind: "world_fact", valid_at: 1, invalid_at: null, archived: false, modality: "assertive" },
      // 命中：valid_at 缺失视作无下界先序边（兼容旧数据）
      { id: "e-prior-legacy", source_id: "林澈", target_id: "铁剑", predicate: "佩剑", edge_kind: "world_fact", valid_at: null, invalid_at: null, archived: false, modality: null },
      // 排除：同章（valid_at === 5）
      { id: "e-same-ch", source_id: "林澈", target_id: "木剑", predicate: "佩剑", edge_kind: "world_fact", valid_at: 5, invalid_at: null, archived: false, modality: "assertive" },
      // 排除：未来章（valid_at === 6）
      { id: "e-future-ch", source_id: "林澈", target_id: "金剑", predicate: "佩剑", edge_kind: "world_fact", valid_at: 6, invalid_at: null, archived: false, modality: "assertive" },
      // 排除：已封顶（invalid_at != null）
      { id: "e-invalidated", source_id: "林澈", target_id: "断剑", predicate: "佩剑", edge_kind: "world_fact", valid_at: 1, invalid_at: 3, archived: false, modality: "assertive" },
      // 排除：已归档（archived === true）
      { id: "e-archived", source_id: "林澈", target_id: "旧剑", predicate: "佩剑", edge_kind: "world_fact", valid_at: 1, invalid_at: null, archived: true, modality: "assertive" },
      // 排除：异模态（belief 不能被 assertive 封顶）
      { id: "e-diff-modality", source_id: "林澈", target_id: "传闻剑", predicate: "佩剑", edge_kind: "world_fact", valid_at: 1, invalid_at: null, archived: false, modality: "belief" },
      // 排除：同 target_id（无冲突）
      { id: "e-same-target", source_id: "林澈", target_id: "霜刃", predicate: "佩剑", edge_kind: "world_fact", valid_at: 2, invalid_at: null, archived: false, modality: "assertive" },
      // 命中 belief 边：第 2 章活跃 belief 同主体同谓词异值
      { id: "e-prior-belief", source_id: "林晚", target_id: "沈舟是凶手", predicate: "认为", edge_kind: "world_fact", valid_at: 2, invalid_at: null, archived: false, modality: "belief" },
    ]

    const ops = await buildCanonDualWriteOps(snap, { existingEdges })
    expect(ops).toHaveLength(3)
    const wfReq = (ops[1]!.canonPayload as { kind: "supersede"; request: { old_edge_ids: string[] } }).request
    expect(wfReq.old_edge_ids).toEqual(["e-prior-sword", "e-prior-legacy"])
    const beliefReq = (ops[2]!.canonPayload as { kind: "supersede"; request: { old_edge_ids: string[] } }).request
    expect(beliefReq.old_edge_ids).toEqual(["e-prior-belief"])
  })

  it("options.projectPath：经定向非空 canon_query IPC 查询先序边；IPC 拒绝时优雅降级空 old_edge_ids", async () => {
    const snap: ChapterSnapshot = {
      ...snapshotWithFacts(["林澈：佩剑改为霜刃"]),
      chapterNumber: 4,
    }
    invokeMock.mockResolvedValueOnce({
      edges: [
        { id: "e-ch1-sword", source_id: "林澈", target_id: "黑剑", predicate: "佩剑", edge_kind: "world_fact", valid_at: 1, invalid_at: null, archived: false, modality: "assertive" },
      ],
      max_revision: 3,
    })

    const ops = await buildCanonDualWriteOps(snap, { projectPath: PROJECT })
    expect(invokeMock).toHaveBeenCalledWith("canon_query", {
      projectId: PROJECT,
      filter: {
        archived: false,
        edge_kinds: ["world_fact"],
        entity_ids: ["林澈"],
        predicates: ["佩剑"],
      },
    })
    const wfReq = (ops[1]!.canonPayload as { kind: "supersede"; request: { old_edge_ids: string[] } }).request
    expect(wfReq.old_edge_ids).toEqual(["e-ch1-sword"])

    // DEF-008: 真实 DB/查询失败必须 fail-closed 抛错，禁止把旧边封顶静默降级为 []
    invokeMock.mockRejectedValueOnce(new Error("canon.db missing"))
    await expect(buildCanonDualWriteOps(snap, { projectPath: PROJECT })).rejects.toThrow("canon.db missing")

    // 非 Tauri 无头/单测宿主下 IPC 运行时缺失 → 允许非致命回退 old_edge_ids: []
    invokeMock.mockRejectedValueOnce(new Error("tauri unavailable"))
    const fallbackOps = await buildCanonDualWriteOps(snap, { projectPath: PROJECT })
    const fallbackReq = (fallbackOps[1]!.canonPayload as { kind: "supersede"; request: { old_edge_ids: string[] } }).request
    expect(fallbackReq.old_edge_ids).toEqual([])
  })

  it("T3：beliefFacts/hypothesisFacts 派生 supersede 边 ops（modality 承载，digest 键含 modality）", async () => {
    const ops = await buildCanonDualWriteOps({
      ...snapshotWithFacts(["正史事实"]),
      beliefFacts: [{ subject: "林晚", predicate: "认为", object: "沈舟是凶手" }],
      hypothesisFacts: [{ subject: "沈舟", predicate: "猜测", object: "地宫有密道" }],
    })
    // 1 episode + 1 world_fact + 2 modality ops
    expect(ops).toHaveLength(4)

    const belief = ops[2]!
    expect(belief.canonPayload.kind).toBe("supersede")
    const request = (belief.canonPayload as {
      kind: "supersede"
      request: {
        old_edge_ids: unknown[]
        cap_chapter: number
        caused_by: string
        new_edges: Array<Record<string, unknown>>
      }
    }).request
    expect(request.old_edge_ids).toEqual([])
    expect(request.cap_chapter).toBe(1)
    expect(request.caused_by).toBe("snapshot-modality-facts")
    expect(request.new_edges).toHaveLength(1)
    const edge = request.new_edges[0]!
    expect(edge.source_id).toBe("林晚")
    expect(edge.target_id).toBe("沈舟是凶手")
    expect(edge.predicate).toBe("认为")
    expect(edge.edge_kind).toBe("world_fact")
    expect(edge.valid_at).toBe(1)
    expect(edge.source_chapter).toBe(1)
    expect(edge.revealed_at).toBe(1)
    expect(edge.known_by).toEqual(["林晚"])
    expect(edge.modality).toBe("belief")
    expect(edge.digest).toBe(await computeCheckpointDigestOf({ chapter: 1, modality: "belief", fact: "林晚认为沈舟是凶手" }))

    const hypothesis = ops[3]!
    const hEdge = (hypothesis.canonPayload as { kind: "supersede"; request: { new_edges: Array<Record<string, unknown>> } }).request.new_edges[0]!
    expect(hEdge.modality).toBe("hypothesis")
    expect(hEdge.known_by).toEqual(["沈舟"])
    expect(hEdge.source_chapter).toBe(1)
    expect(hEdge.revealed_at).toBe(1)
    expect(hypothesis.legacyPayload).toEqual({
      kind: "snapshot_modality_fact",
      chapterNumber: 1,
      modality: "hypothesis",
      subject: "沈舟",
      predicate: "猜测",
      object: "地宫有密道",
    })
  })

  it("T3：仅模态事实（无 newCanonFacts）也派生 ops；两者皆空仍返回空", async () => {
    const onlyModal = await buildCanonDualWriteOps({
      ...snapshotWithFacts([]),
      beliefFacts: [{ subject: "甲", predicate: "相信", object: "乙已离开" }],
    })
    expect(onlyModal).toHaveLength(1)
    expect(onlyModal[0]!.canonPayload.kind).toBe("supersede")

    const none = await buildCanonDualWriteOps(snapshotWithFacts(undefined))
    expect(none).toEqual([])
  })
})

describe("runCanonDualWriteHook（单点双写钩子）", () => {
  it("deps 未注入 → skipped/no_deps（向后兼容，不触达 shadowWriteCanon）", async () => {
    const snap = snapshotWithFacts(["主角佩剑名为黑剑"])
    await expect(runCanonDualWriteHookOutcome(undefined, PROJECT, { chapter_status: "final" }, snap, 1234)).resolves.toEqual({
      status: "skipped",
      reason: "no_deps",
    })
  })

  it("章未 accept/final（draft=reject）→ skipped/not_eligible，不写 canon", async () => {
    const deps = makeDeps()
    const snap = snapshotWithFacts(["主角佩剑名为黑剑"])
    await expect(
      runCanonDualWriteHookOutcome(deps, PROJECT, { chapter_status: "draft" }, snap, 1234),
    ).resolves.toEqual({ status: "skipped", reason: "not_eligible" })
    expect(deps.writeCanon).not.toHaveBeenCalled()
    expect(deps.writeLegacy).not.toHaveBeenCalled()
  })

  it("final 但无新正史事实 → skipped/no_facts，不写 canon", async () => {
    const deps = makeDeps()
    const snap = snapshotWithFacts([])
    await expect(
      runCanonDualWriteHookOutcome(deps, PROJECT, { chapter_status: "final" }, snap, 1234),
    ).resolves.toEqual({ status: "skipped", reason: "no_facts" })
    expect(deps.writeCanon).not.toHaveBeenCalled()
  })

  it("final + 新事实 → completed + 原 ShadowWriteReport（每条事实派生 episode + world_fact，now 由入参提供）", async () => {
    const deps = makeDeps()
    const facts = ["主角佩剑名为黑剑", "码头设防"]
    const snap = snapshotWithFacts(facts)
    const outcome = await runCanonDualWriteHookOutcome(deps, PROJECT, { chapter_status: "final" }, snap, 1234)
    expect(outcome.status).toBe("completed")
    if (outcome.status !== "completed") throw new Error("expected completed outcome")
    expect(outcome.report.written).toBe(4)
    expect(outcome.report.queued).toBe(0)
    expect(outcome.report.reconcile.consistent).toBe(true)
    expect(deps.writeCanon).toHaveBeenCalledTimes(4)
    expect(deps.writeLegacy).toHaveBeenCalledTimes(4)
    const digest0 = await computeCheckpointDigestOf({ chapter: 1, fact: facts[0] })
    expect((deps.writeCanon.mock.calls[0]![1] as { episode: unknown }).episode).toEqual({
      id: `ch1-ep-${digest0.slice(0, 12)}`,
      chapter_number: 1,
      entity_id: "chapter-1",
      summary: facts[0],
      digest: digest0,
    })
    expect((deps.writeCanon.mock.calls[2]![1] as { kind: string }).kind).toBe("supersede")
  })

  it("shadowWriteCanon 抛 Error → 非致命告警，不阻断（双写失败落队异常路径）", async () => {
    const deps = makeDeps({
      writeCanon: vi.fn(async () => ({ ok: false, error: "canon boom" })),
      queueWrite: vi.fn(async () => {
        throw new Error("queue boom")
      }),
    })
    const snap = snapshotWithFacts(["主角佩剑名为黑剑"])
    await expect(runCanonDualWriteHookOutcome(deps, PROJECT, { chapter_status: "final" }, snap, 1234)).resolves.toMatchObject({
      status: "failed",
      reason: expect.stringContaining("queue boom"),
    })
    expect(deps.writeCanon).toHaveBeenCalled()
  })

  it("Ch2+ 老项目无 status.json 时，双写晋升传 createIfMissing: true 自动初始化 canon_migration=dual（TASK-003）", async () => {
    const writtenFiles = new Map<string, string>()
    fsMocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      writtenFiles.set(String(path), String(content))
    })
    fsMocks.writeFilesAtomic.mockImplementation(async (files: Array<[string, string]>) => {
      for (const [path, content] of files) {
        writtenFiles.set(String(path), String(content))
      }
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (writtenFiles.has(p)) return writtenFiles.get(p)!
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })

    const ch2Snap: ChapterSnapshot = {
      ...snapshotWithFacts(["林澈突破筑基期"]),
      chapterNumber: 2,
      chapterId: "chapter-2",
    }
    const deps = makeDeps()
    const outcome = await runCanonDualWriteHookOutcome(deps, PROJECT, { chapter_status: "final" }, ch2Snap, 99_999)
    expect(outcome.status).toBe("completed")

    const statusRaw = writtenFiles.get("E:/Novel/.novel/status.json")
    expect(statusRaw).toBeDefined()
    const parsed = JSON.parse(statusRaw!) as { canon_migration?: string; status?: string; draft?: { draft_status?: string } }
    expect(parsed.canon_migration).toBe("dual")
    expect(parsed.status).toBe("completed")
    expect(parsed.draft?.draft_status).toBe("pending")
  })

  it("shadowWriteCanon 抛非 Error → String(err) 兜底，仍非致命不阻断", async () => {
    const deps = makeDeps({
      writeCanon: vi.fn(async () => ({ ok: false, error: "canon boom" })),
      queueWrite: vi.fn(async () => {
        throw "queue boom string"
      }),
    })
    const snap = snapshotWithFacts(["主角佩剑名为黑剑"])
    await expect(runCanonDualWriteHookOutcome(deps, PROJECT, { chapter_status: "final" }, snap, 1234)).resolves.toMatchObject({
      status: "failed",
      reason: expect.stringContaining("queue boom string"),
    })
    expect(deps.writeCanon).toHaveBeenCalled()
  })

  it("legacy runCanonDualWriteHook 仍保持 Promise<void> 契约（副作用同一实现，回返值不变）", async () => {
    const deps = makeDeps()
    const snap = snapshotWithFacts(["主角佩剑名为黑剑"])
    await expect(
      runCanonDualWriteHook(deps, PROJECT, { chapter_status: "final" }, snap, 1234),
    ).resolves.toBeUndefined()
    expect(deps.writeCanon).toHaveBeenCalledTimes(2)
    expect(deps.writeLegacy).toHaveBeenCalledTimes(2)
  })
})

describe("ingestChapter — T16 双写钩子接入（reject 先于双写）", () => {
  it("final 章 + 新正史事实 → 触发 canon 双写（每条事实派生 episode + world_fact）", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ newCanonFacts: ["主角佩剑名为黑剑", "码头设防"] }))

    const deps = makeDeps()
    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { canonDualWriteDeps: deps })

    expect(result.snapshot).not.toBeNull()
    expect(result.snapshot!.chapterNumber).toBe(1)
    // 双写被触发：两个新事实 → 2 episode + 2 world_fact = 4 次 canon 写
    expect(deps.writeCanon).toHaveBeenCalledTimes(4)
    const firstEpisode = (deps.writeCanon.mock.calls[0]![1] as { episode: { summary: string } }).episode
    expect(firstEpisode.summary).toBe("主角佩剑名为黑剑")
    const firstWorldFact = (deps.writeCanon.mock.calls[2]![1] as { kind: string; request: { new_edges: Array<{ edge_kind: string }> } })
    expect(firstWorldFact.kind).toBe("supersede")
    expect(firstWorldFact.request.new_edges[0]!.edge_kind).toBe("world_fact")
  })

  it("54 ③: facts-store 接线——final 章 newCanonFacts 写入 facts.json (ADR-26 唯一真源)", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ newCanonFacts: ["主角：佩剑名为黑剑", "码头设防"] }))
    // facts.json 不存在 → 空表重建
    fsMocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    // facts.json 被写入且含两条事实 + episode 溯源
    const writeCall = fsMocks.writeFileAtomic.mock.calls.find((c) => String(c[0]).endsWith("facts.json"))
    expect(writeCall).toBeDefined()
    const written = JSON.parse(String(writeCall![1]))
    expect(written.schema_version).toBe("facts/1.0")
    expect(written.facts).toHaveLength(2)
    expect(written.facts[0]!.subject).toBe("主角")
    expect(written.facts[0]!.predicate).toBe("佩剑")
    expect(written.facts[0]!.object).toBe("黑剑")
    expect(written.facts[0]!.valid_at).toBe(1)
    expect(written.episodes).toHaveLength(1)
    expect(written.episodes[0]!.chapter).toBe(1)
  })

  it("54 ③: subject 解析排除误切——「名为/称为/因为/作为」不切分, 冒号仍优先", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ newCanonFacts: ["主角：佩剑名为黑剑"] }))
    // facts.json 不存在 → 空表重建
    fsMocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const writeCall = fsMocks.writeFileAtomic.mock.calls.find((c) => String(c[0]).endsWith("facts.json"))
    expect(writeCall).toBeDefined()
    const written = JSON.parse(String(writeCall![1]))
    // 冒号优先切分 → subject=主角 (即便后续有「名为」也不误切)
    expect(written.facts[0]!.subject).toBe("主角")
    // lookbehind: 无冒号时「李四被称为王」→ 不在「为」处切分, subject 回退 rawFact 前 20 字
    let subject = parseFactsSubject("李四被称为王")
    expect(subject).toContain("李四被称为王")
    subject = parseFactsSubject("主角因为愤怒离开")
    expect(subject).toContain("主角因为愤怒离开")
    subject = parseFactsSubject("赵六作为队长")
    expect(subject).toContain("赵六作为队长")
    subject = parseFactsSubject("李四成为队长")
    // 「成为」非排除词: 在「为」处切 → subject=李四成
    expect(subject.startsWith("李四成")).toBe(true)
    subject = parseFactsSubject("张三属于甲队")
    expect(subject).toBe("张三")
  })

  it("未注入 canonDualWriteDeps → 旧行为，不触发双写（零回归）", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ newCanonFacts: ["主角佩剑名为黑剑"] }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
  })

  it("draft 章 → early-return not_final，根本不触达双写（reject 先于双写断言）", async () => {
    mockChapterSource(chapterContent({ chapter_status: "draft" }))
    const deps = makeDeps()
    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { canonDualWriteDeps: deps })
    expect(result).toEqual({ snapshot: null, failReason: "not_final" })
    expect(deps.writeCanon).not.toHaveBeenCalled()
  })
})

describe("ingestChapter — 提交点实源绑定与归一化消费者连接", () => {
  const FIXED_NOW = "2026-11-20T00:00:00.000Z"
  const CHAPTER_62_PATH = `${PROJECT}/wiki/chapters/chapter-062.md`

  function chapter62Content(): string {
    return chapterContent({ chapter_number: 62, title: "第62章 雪夜" })
  }

  it("fixture：normalized-consumer 前后 output JSON 字节与 Canon op digest 不变（真实 buildChapterIngestOutput/buildCanonDualWriteOps + 真实 saver 写盘 JSON）", async () => {
    mockChapterSource(chapter62Content(), CHAPTER_62_PATH)
    mockLlmJsonResponse(llmSnapshotJson({
      chapterNumber: 62,
      newCanonFacts: ["主角佩剑名为黑剑", "码头设防"],
      beliefFacts: [{ subject: "阿宁", predicate: "认为", object: "沈舟是凶手" }],
      hypothesisFacts: [],
    }))
    const deps = makeDeps()

    const result = await ingestChapter(PROJECT, CHAPTER_62_PATH, undefined, undefined, { canonDualWriteDeps: deps })
    expect(result.snapshot).not.toBeNull()

    // 真实 saver 写盘 JSON：第一份 062.snapshot.json 属提交点（后续 sync 会再物化）。
    const snapshotBatch = fsMocks.writeFilesAtomic.mock.calls
      .map(([files]) => files as Array<[string, string]>)
      .flat()
      .find(([p]) => String(p).endsWith(".novel/snapshots/062.snapshot.json"))
    expect(snapshotBatch).toBeDefined()
    const savedSnapshotJson = String(snapshotBatch![1])
    const savedSnapshot = JSON.parse(savedSnapshotJson) as ChapterSnapshot

    // 旧消费者（pre-commit snapshot）vs 新消费者（saver 实际返回值）：逐字节相同。
    const outputBefore = JSON.stringify(
      buildChapterIngestOutput(result.snapshot!, { title: "第62章 雪夜", now: FIXED_NOW }),
      null,
      2,
    )
    const outputAfter = JSON.stringify(
      buildChapterIngestOutput(savedSnapshot, { title: "第62章 雪夜", now: FIXED_NOW }),
      null,
      2,
    )
    expect(outputAfter).toBe(outputBefore)
    expect(await computeCheckpointDigest(outputAfter)).toBe(await computeCheckpointDigest(outputBefore))

    // Canon 操作集：同一事实集 → 相同 digest / payload（不因 normalized 身份变化）。
    // 2 episode + 2 world_fact + 1 belief = 5 ops；既有 episode 与 belief digest 保持逐字节不变。
    const opsBefore = await buildCanonDualWriteOps(result.snapshot!)
    const opsAfter = await buildCanonDualWriteOps(savedSnapshot)
    expect(opsBefore).toHaveLength(5)
    expect(opsAfter.map((op) => op.digest)).toEqual(opsBefore.map((op) => op.digest))
    const expectedWfDigest0 = await computeCheckpointDigestOf({
      chapter: 62,
      kind: "world_fact",
      fact: "主角佩剑名为黑剑",
      sourceId: "主角佩剑",
      predicate: "名为",
      targetId: "黑剑",
    })
    const expectedWfDigest1 = await computeCheckpointDigestOf({
      chapter: 62,
      kind: "world_fact",
      fact: "码头设防",
      sourceId: "码头设防",
      predicate: "world_fact",
      targetId: "码头设防",
    })
    // 捕获本次真实 fixture 字节/digest 值（探测输出契约不变）。
    expect({
      outputCodeUnits: outputBefore.length,
      outputSha256: await computeCheckpointDigest(outputBefore),
      canonDigests: opsBefore.map((op) => op.digest),
    }).toEqual({
      outputCodeUnits: 8660,
      outputSha256: "a848f17936730b054a336282ccd8fe734a84f0b418c1088e8a009ec1b15213cc",
      canonDigests: [
        "967a4f8e09ae870ad3168b7999f7bb9f1536b583aeaaed075234239d977974a7",
        "18370a812865156b414f1f66ec75cea0ee5ad8596cbfcf9b13052458c59cbb2e",
        expectedWfDigest0,
        expectedWfDigest1,
        "93adf5bbc3c90c03b01ff8afac38d1a571e1cb1961df653c973df8cf14ba707f",
      ],
    })
    expect(await computeCheckpointDigestOf(opsAfter.map((op) => op.canonPayload)))
      .toBe(await computeCheckpointDigestOf(opsBefore.map((op) => op.canonPayload)))

    // receipt.snapshotJsonSha256 绑定 saver 实际写入字节（真实 normalized JSON 身份）。
    expect(result.receipt?.snapshotJsonSha256AtExtractionCommit).toBe(await computeCheckpointDigest(savedSnapshotJson))
    expect(savedSnapshot.revision).toBe(1)
    expect(savedSnapshot.snapshotId).toBe("chapter-62-r1")
    // ingest 返回体/后续投影输入保持 pre-commit snapshot 语义（无新身份字段）。
    expect(result.snapshot?.revision).toBeUndefined()
    expect(result.snapshot?.snapshotId).toBeUndefined()

    // 同一 read 的完整源摘要（parsed.body / content 原始字符串），readPath 为精确实参。
    const content = chapter62Content()
    const parsed = parseFrontmatter(content)
    expect(result.sourceBinding).toEqual({
      readPath: CHAPTER_62_PATH,
      chapterNumber: 62,
      bodySha256: await computeCheckpointDigest(parsed.body),
      contentSha256: await computeCheckpointDigest(content),
    })
    // 对外源引用/receipt 只有无正文摘要，不携带原文或持久新字段。
    expect(Object.keys(result.sourceBinding!).sort()).toEqual(
      ["bodySha256", "chapterNumber", "contentSha256", "readPath"].sort(),
    )
    expect(Object.keys(result.receipt!).sort()).toEqual(
      [
        "bodySha256",
        "canonOutcome",
        "chapterNumber",
        "contentSha256",
        "readPath",
        "snapshotIdAtExtractionCommit",
        "snapshotJsonSha256AtExtractionCommit",
        "snapshotRevisionAtExtractionCommit",
      ].sort(),
    )
    const published = JSON.stringify({ sourceBinding: result.sourceBinding, receipt: result.receipt })
    expect(published).not.toContain("正文内容")
    expect(published).not.toContain("originalContent")
    expect(published).not.toMatch(/bodyRevision|formalBodyRevision/)
  })

  it("snapshot revision 7、Canon 写响应 max_revision 23、正文 revision unknown 分域可见", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      revision: 99,
      snapshotId: "untrusted",
      newCanonFacts: ["主角佩剑名为黑剑"],
    }))
    // 盘上 r6 为可信 predecessor：模型自称的 revision/snapshotId 一律不采信，
    // committed 快照身份自既有 current 物化（r6 → r7）。
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path === `${PROJECT}/.novel/snapshots/001.snapshot.json`) {
        return JSON.stringify({
          chapterNumber: 1,
          chapterId: "chapter-1",
          revision: 6,
          snapshotId: "chapter-1-r6",
          isHistorical: false,
        })
      }
      if (path.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const writeCanon = vi.fn(async () => ({ ok: true, revision: 23 }))
    const deps = makeDeps({ writeCanon })

    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { canonDualWriteDeps: deps })
    expect(result.receipt?.snapshotRevisionAtExtractionCommit).toBe(7)
    expect(result.receipt?.snapshotIdAtExtractionCommit).toBe("chapter-1-r7")
    expect(result.canonOutcome?.status).toBe("completed")
    const outcome = result.canonOutcome
    if (outcome?.status !== "completed") throw new Error("expected completed canon outcome")
    expect(outcome.report.results.map((r) => r.canon.revision)).toEqual([23, 23])
    // 正文 revision 无真源 → sourceBinding 无该字段；snapshot revision / Canon max_revision 不交叉复制。
    expect(JSON.stringify(result.sourceBinding)).not.toContain("revision")
    expect(result.receipt?.snapshotRevisionAtExtractionCommit).not.toBe(outcome.report.results[0]!.canon.revision)
  })

  it("Canon 部分失败入队 → canonOutcome 原样携带 per-op outcome/queued，不装饰成全部成功", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ newCanonFacts: ["主角佩剑名为黑剑", "码头设防"] }))
    let calls = 0
    const deps = makeDeps({
      writeCanon: vi.fn(async () => {
        calls += 1
        return calls === 1 ? { ok: true, revision: 5 } : { ok: false, error: "canon boom" }
      }),
    })

    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { canonDualWriteDeps: deps })
    expect(result.snapshot).not.toBeNull()
    const outcome = result.canonOutcome
    if (outcome?.status !== "completed") throw new Error("expected completed canon outcome")
    expect(outcome.report.written).toBe(1)
    expect(outcome.report.queued).toBe(3)
    expect(outcome.report.results.map((r) => r.canon.ok)).toEqual([true, false, false, false])
    expect(outcome.report.results[1]!.canon.error).toBe("canon boom")
    expect(outcome.report.reconcile.consistent).toBe(false)
    // ingest 四态不变：snapshot 成功仍 ok（Canon 状态另列，不篡改 ingest 语义）。
    expect(result.receipt?.canonOutcome).toEqual(outcome)
  })

  it("无新正史事实且 canon deps 存在 → canonOutcome 为 skipped/no_facts，snapshot 仍成功", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ newCanonFacts: [], beliefFacts: [], hypothesisFacts: [] }))
    const deps = makeDeps()

    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { canonDualWriteDeps: deps })
    expect(result.snapshot).not.toBeNull()
    expect(result.canonOutcome).toEqual({ status: "skipped", reason: "no_facts" })
    expect(deps.writeCanon).not.toHaveBeenCalled()
  })

  it("W2-2: 提供 deps.upsertEntities 时同步章节角色等实体，且无事实时仍保持 skipped/no_facts", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ characters: ["阿宁", "沈舟"], newCanonFacts: [], beliefFacts: [], hypothesisFacts: [] }))
    const upsertEntities = vi.fn(async () => ({ ok: true, upserted: 2, maxRevision: 4 }))
    const deps = makeDeps({ upsertEntities })

    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { canonDualWriteDeps: deps })
    expect(result.snapshot).not.toBeNull()
    expect(result.canonOutcome).toEqual({ status: "skipped", reason: "no_facts" })
    expect(upsertEntities).toHaveBeenCalledWith(
      PROJECT,
      expect.arrayContaining([
        expect.objectContaining({ id: "character:阿宁", type: "character", canonical_name: "阿宁" }),
        expect.objectContaining({ id: "character:沈舟", type: "character", canonical_name: "沈舟" }),
      ]),
    )
  })

  it("P2-OBS-003: embeddingConfig.enabled=true 时将 embeddingConfig 透传给 deps.upsertEntities", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ characters: ["阿宁"], newCanonFacts: [], beliefFacts: [], hypothesisFacts: [] }))
    const upsertEntities = vi.fn(async () => ({ ok: true, upserted: 1, maxRevision: 5 }))
    const deps = makeDeps({ upsertEntities })
    const embeddingConfig = {
      enabled: true,
      endpoint: "https://emb.example/v1",
      apiKey: "k-test",
      model: "text-embedding-3-small",
    }

    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, {
      canonDualWriteDeps: deps,
      embeddingConfig,
    })
    expect(result.snapshot).not.toBeNull()
    expect(upsertEntities).toHaveBeenCalledWith(
      PROJECT,
      expect.arrayContaining([expect.objectContaining({ id: "character:阿宁" })]),
      { embeddingConfig },
    )
  })
})

describe("SPEC-4(e): MOD-16 evidenceSpan 双写附加与 queryCanonFactsByEvidenceSpan 回读桥", () => {
  it("buildCanonDualWriteOps(chapterText) 与 runCanonDualWriteHookOutcome 为匹配事实附加段落级 evidenceSpan", async () => {
    const snap = {
      ...snapshotWithFacts(["主角佩剑名为黑剑"]),
      beliefFacts: [{ subject: "阿宁", predicate: "怀疑", object: "沈舟暗藏密信" }],
    } as ChapterSnapshot
    const body = [
      "第一段描写码头夜雾。",
      "",
      "第二段写到主角佩剑名为黑剑，且阿宁怀疑沈舟暗藏密信。",
    ].join("\n")

    const ops = await buildCanonDualWriteOps(snap, { chapterText: body })
    expect(ops).toHaveLength(3)
    expect(ops[0]?.evidenceSpan).toMatchObject({ chapterNumber: 1, paragraphIndex: 2, quote: "主角佩剑名为黑剑" })
    expect(ops[1]?.evidenceSpan).toMatchObject({ chapterNumber: 1, paragraphIndex: 2 })
    expect(ops[2]?.evidenceSpan).toMatchObject({ chapterNumber: 1, paragraphIndex: 2 })
    expect(ops[0]?.canonPayload.kind).toBe("episode")
    if (ops[0]?.canonPayload.kind === "episode") {
      expect(ops[0].canonPayload.episode.evidence_span).toMatchObject({
        chapter_number: 1,
        paragraph_index: 2,
        quote: "主角佩剑名为黑剑",
      })
    }
    expect(ops[1]?.canonPayload.kind).toBe("supersede")
    if (ops[1]?.canonPayload.kind === "supersede") {
      expect(ops[1].canonPayload.request.new_edges?.[0]?.evidence_span).toMatchObject({
        chapter_number: 1,
        paragraph_index: 2,
      })
    }

    const deps = makeDeps()
    const outcome = await runCanonDualWriteHookOutcome(deps, PROJECT, { chapter_status: "final" }, snap, 1000, body)
    expect(outcome.status).toBe("completed")
    if (outcome.status === "completed") {
      expect(outcome.report.results[0]?.evidenceSpan?.paragraphIndex).toBe(2)
    }
  })

  it("readBackChapterCanonEvidence 与 ingestChapter 端到端经 queryCanonFactsByEvidenceSpan 回读正文段落偏移", async () => {
    const rawChapter = [
      "---",
      "type: chapter",
      "chapter_number: 1",
      "chapter_status: final",
      "title: 第1章 开局",
      "---",
      "",
      "首段铺陈码头夜色。",
      "",
      "次段明确写下主角佩剑名为黑剑，寒光冷冽。",
    ].join("\n")
    mockChapterSource(rawChapter)
    mockLlmJsonResponse(llmSnapshotJson({ newCanonFacts: ["主角佩剑名为黑剑"] }))
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "canon_query") {
        return {
          edges: [
            {
              id: "ch1-wf-1",
              source_id: "主角佩剑",
              target_id: "黑剑",
              predicate: "名为",
              edge_kind: "world_fact",
              valid_at: 1,
              archived: false,
              evidence_span: {
                chapter_number: 1,
                paragraph_index: 2,
                char_start: 11,
                char_end: 19,
                quote: "主角佩剑名为黑剑",
              },
            },
            {
              id: "ch1-wf-other",
              source_id: "无关",
              target_id: "段落1",
              predicate: "位于",
              edge_kind: "world_fact",
              valid_at: 1,
              archived: false,
              evidence_span: {
                chapter_number: 1,
                paragraph_index: 1,
                char_start: 0,
                char_end: 4,
              },
            },
          ],
          max_revision: 3,
        }
      }
      throw new Error(`unexpected invoke ${cmd}`)
    })

    const deps = makeDeps()
    const res = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { canonDualWriteDeps: deps })
    expect(res.canonOutcome?.status).toBe("completed")
    if (res.canonOutcome?.status === "completed") {
      // body 不含 frontmatter，次段应命中 paragraphIndex=2
      expect(res.canonOutcome.report.results[0]?.evidenceSpan?.paragraphIndex).toBe(2)
    }
    expect(res.evidenceReadBackCount).toBe(2)

    const p2Facts = await readBackChapterCanonEvidence(PROJECT, 1, { paragraphIndex: 2 })
    expect(p2Facts).toHaveLength(1)
    expect(p2Facts[0]?.id).toBe("ch1-wf-1")
    expect(p2Facts[0]?.evidenceSpan?.paragraphIndex).toBe(2)
  })
})
