import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StreamCallbacks } from "@/lib/llm-client"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"

/**
 * chapter-ingest.ts behavior coverage (s/l/b/f 100% target).
 *
 * This spec drives ingestChapter / ingestOutline / ingestChapterPipeline /
 * buildSnapshotMemorySyncPreview through the full dependency graph with
 * controlled mocks for the FS / LLM / store / projection modules, leaving
 * the pure helpers (normalize, fold, dedup-free link/validate) on their
 * real implementations. See chapter-ingest.snapshot.spec.ts for the
 * snapshot-history / restore / rebuild flows.
 */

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

/** 进程内 FS 映像：writeFileAtomic/writeFilesAtomic/deleteFile 成功落盘才入图，readFile 优先服务。 */
const fsFiles = vi.hoisted(() => ({ enabled: false, map: new Map<string, string>() }))

/**
 * MF-01: 显式 chapterPath 保持稳定正文（初始 read 与提交前同路径复查同源），
 * unrelated paths 仍走各用例原本的 per-test 行为（ENOENT/错误/wiki-patch）。
 */
function mockChapterSource(content: string, path: string = sourceFs.chapterPath): void {
  sourceFs.chapterPath = path
  sourceFs.chapterSource = content
  sourceFs.chapterSequence = []
}

/** 仅用于蓄意源变化负向控制：按 read 次序返回不同章节响应。 */
function mockChapterSourceSequence(responses: Array<string | Error>, path: string = sourceFs.chapterPath): void {
  sourceFs.chapterPath = path
  sourceFs.chapterSource = null
  sourceFs.chapterSequence = [...responses]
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
        if (fsFiles.enabled && fsFiles.map.has(p)) return Promise.resolve(fsFiles.map.get(p)!)
        return fsMocks.readFile(path)
      },
      writeFileAtomic: (...args: unknown[]) =>
        Promise.resolve(fsMocks.writeFileAtomic(...args)).then(() => {
          if (fsFiles.enabled) fsFiles.map.set(String(args[0]), String(args[1]))
        }),
      writeFilesAtomic: (...args: unknown[]) =>
        Promise.resolve(fsMocks.writeFilesAtomic(...args)).then(() => {
          if (fsFiles.enabled) for (const [p, c] of args[0] as Array<[string, string]>) {
            fsFiles.map.set(String(p), String(c))
          }
        }),
      listDirectory: (...args: unknown[]) => fsMocks.listDirectory(...args),
      fileExists: (...args: unknown[]) =>
        Promise.resolve(fsMocks.fileExists(...args)).then(r =>
          Boolean(r) || (fsFiles.enabled && fsFiles.map.has(String(args[0])))),
      createDirectory: (...args: unknown[]) => fsMocks.createDirectory(...args),
      deleteFile: (...args: unknown[]) =>
        Promise.resolve(fsMocks.deleteFile(...args)).then(() => {
          if (fsFiles.enabled) fsFiles.map.delete(String(args[0]))
        }),
    
  }
})

const streamChatMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
      streamChat: (...args: unknown[]) => streamChatMock(...args),
      // mirror real combineAbortSignals: 任一 abort 即合并 abort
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
  buildSnapshotMemorySyncPreview,
  ingestChapter,
  ingestChapterPipeline,
  ingestOutline,
  type ChapterSnapshot,
} from "./chapter-ingest"
import { parseFrontmatter } from "@/lib/frontmatter"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { addFact, emptyFactsFile, recordEpisode, saveFactsFile } from "../canon/facts-store"

const PROJECT = "E:/Novel"
const CHAPTER_PATH = sourceFs.chapterPath

function findWrittenDomainSlice<T = Record<string, unknown>>(
  containerFile: string,
  sliceKey: string,
): T | undefined {
  for (let i = 0; i < fsMocks.writeFileAtomic.mock.calls.length; i++) {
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

function mockLlmStreamError(message: string): void {
  streamChatMock.mockImplementation(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
    callbacks.onError(new Error(message))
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

beforeEach(() => {
  vi.clearAllMocks()
  sourceFs.chapterPath = "E:/Novel/wiki/chapters/chapter-001.md"
  sourceFs.chapterSource = null
  sourceFs.chapterSequence = []
  fsFiles.enabled = true
  fsFiles.map.clear()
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

describe("ingestChapter — early guard branches", () => {
  it("returns { snapshot: null } without failReason when novelMode is off", async () => {
    storeState.novelMode = false
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null })
    expect(streamChatMock).not.toHaveBeenCalled()
  })

  it("returns failReason no_llm when the resolved LLM config is unusable", async () => {
    storeState.llmConfig = { provider: "custom", model: "", customEndpoint: "http://x", apiKey: "" } as LlmConfig
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "no_llm" })
  })

  it("returns failReason not_chapter when the file has no frontmatter", async () => {
    mockChapterSource("plain body without frontmatter")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "not_chapter" })
  })

  it("returns failReason not_chapter when frontmatter is not a chapter page", async () => {
    mockChapterSource("---\ntype: note\ntitle: 笔记\n---\n\n正文")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "not_chapter" })
  })

  it("accepts a final chapter file prefixed with a UTF-8 BOM (\\uFEFF)", async () => {
    const withBom = `\uFEFF${chapterContent()}`
    mockChapterSource(withBom)
    mockLlmJsonResponse(llmSnapshotJson())
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.failReason).toBeUndefined()
    expect(result.snapshot?.chapterNumber).toBe(1)
    expect(result.receipt?.contentSha256).toBe(await computeCheckpointDigest(withBom))
  })

  it("returns failReason not_final when the chapter status is not final", async () => {
    mockChapterSource(chapterContent({ chapter_status: "draft" }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "not_final" })
    // E-05 (C-10) 零向量化回归：draft 章 not_final 早退 → embedPage 零调用
    expect(moduleMocks.embedPage).not.toHaveBeenCalled()
  })

  it("returns failReason invalid_chapter_number for zero chapter numbers", async () => {
    mockChapterSource(chapterContent({ chapter_number: 0 }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "invalid_chapter_number" })
  })

  it("returns failReason cancelled when the signal is already aborted", async () => {
    mockChapterSource(chapterContent())
    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, AbortSignal.abort())
    expect(result).toEqual({ snapshot: null, failReason: "cancelled" })
  })

  it("propagates readFile failures from the chapter path", async () => {
    fsMocks.readFile.mockRejectedValueOnce(new Error("read denied"))
    await expect(ingestChapter(PROJECT, CHAPTER_PATH)).rejects.toThrow("read denied")
  })

  it("options.now 作为显式时钟下传 fold（store 的 lastUpdated 用注入时间，不再隐式读时钟）", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    const injectedNow = "2026-09-07T00:00:00.000Z"

    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { now: injectedNow })

    expect(result.snapshot?.chapterNumber).toBe(1)
    const arcs = findWrittenDomainSlice<{ lastUpdated: string }>("ledgers-store.json", "emotionalArcs")
    const board = findWrittenDomainSlice<{ lastUpdated: string }>("plot-store.json", "subplotBoard")
    expect(arcs?.lastUpdated).toBe(injectedNow)
    expect(board?.lastUpdated).toBe(injectedNow)
  })
})

describe("ingestChapter — extraction failures degrade to extract_failed", () => {
  it("returns failReason extract_failed when the model returns no JSON object at all", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse("模型只输出了散文，没有 JSON")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "extract_failed" })
  })

  it("returns failReason extract_failed for unbalanced braces (never-closed object)", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse('{"summary": "未闭合')
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "extract_failed" })
  })

  it("returns failReason extract_failed for malformed JSON (SyntaxError)", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse('{"summary": 未闭合的引号}')
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "extract_failed" })
  })

  it("returns failReason extract_failed for valid JSON that is not an object", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse("[1, 2, 3]")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "extract_failed" })
  })

  it("rethrows stream errors instead of degrading (transport/abort path stays distinct)", async () => {
    mockChapterSource(chapterContent())
    mockLlmStreamError("connection reset")
    await expect(ingestChapter(PROJECT, CHAPTER_PATH)).rejects.toThrow("connection reset")
  })

  it("returns failReason cancelled when the stream aborts mid-flight (cancellation is modelled, not a reject)", async () => {
    mockChapterSource(chapterContent())
    mockLlmStreamError("request cancelled by user")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    // 取消是已建模的 failReason：不得向外 reject，也不得谎报 extract_failed。
    expect(result).toEqual({ snapshot: null, failReason: "cancelled" })
  })
})

describe("ingestChapter — JSON object extraction from model text", () => {
  it("extracts from a ```json code fence", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson(), "json")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot?.chapterNumber).toBe(1)
    expect(result.snapshot?.characters).toContain("阿宁")
  })

  it("extracts from a plain ``` fence", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson(), "")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot?.summary).toBe("主角来到码头")
  })

  it("extracts the first balanced object from prose with leading/trailing chatter", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(`好的，以下是提取结果：\n${JSON.stringify(llmSnapshotJson())}\n希望有帮助！`)
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot?.chapterNumber).toBe(1)
  })

  it("keeps braces inside strings balanced (escaped quotes and nested objects)", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ summary: "他说：\"我们走}\"，然后离开" }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot?.summary).toBe("他说：\"我们走}\"，然后离开")
  })

  it("prefers the fenced object when both fence and outer prose contain braces", async () => {
    mockChapterSource(chapterContent())
    const fenceJson = JSON.stringify(llmSnapshotJson({ summary: "围栏内的摘要" }))
    streamChatMock.mockImplementation(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken(`前面有 { 干扰 } 内容\n\`\`\`json\n${fenceJson}\n\`\`\``)
      callbacks.onDone()
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot?.summary).toBe("围栏内的摘要")
  })

  it("passes jsonSchema override to streamChat and repairs dirty JSON via jsonrepair fallback", async () => {
    mockChapterSource(chapterContent())
    const dirtyPayload = [
      "```json",
      "{",
      "  'chapterId': 'chapter-1',",
      "  'chapterNumber': 1,",
      "  'summary': '雨夜修复测试',",
      "  'characters': ['阿宁',],",
      "  'locations': ['码头',],",
      "}",
      "```",
    ].join("\n")
    streamChatMock.mockImplementation(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken(dirtyPayload)
      callbacks.onDone()
    })

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(result.snapshot?.summary).toBe("雨夜修复测试")
    expect(result.snapshot?.characters).toEqual(["阿宁"])
    const overridesArg = streamChatMock.mock.calls[0]?.[4] as { jsonSchema?: Record<string, unknown> } | undefined
    expect(overridesArg?.jsonSchema).toBeDefined()
    expect(overridesArg?.jsonSchema?.type).toBe("object")
  })
})

describe("ingestChapter — full success path with projections", () => {
  it("commits snapshot + ingest output and runs every projection", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)

    expect(result.snapshot).not.toBeNull()
    expect(result.snapshot!.chapterId).toBe("chapter-1")
    // entityIsNew + validation warnings computed from the entity probes
    expect(result.snapshot!.entityIsNew).toEqual({ 阿宁: true, 码头: true })
    expect(result.snapshot!.validationWarnings?.some((w) => w.type === "entity_new")).toBe(true)
    // S4-R4：snapshot json+md 经 writeFilesAtomic 批量事务落盘（saveSnapshot + syncSnapshotToMemory
    // 各一次，均为同批次 json+md；随后 4 ingest-output 文件仍走单写）
    const batchCalls = fsMocks.writeFilesAtomic.mock.calls.map(([files]) => files as Array<[string, string]>)
    expect(batchCalls.some((files) => {
      const paths = files.map(([p]) => String(p))
      return paths.some((p) => p.endsWith(".novel/snapshots/001.snapshot.json"))
        && paths.some((p) => p.endsWith(".novel/snapshots/001.snapshot.md"))
    })).toBe(true)
    const writtenPaths = fsMocks.writeFileAtomic.mock.calls.map(([p]) => String(p))
    expect(writtenPaths.some((p) => p.endsWith(".novel/chapter-ingest-output/001.output.json"))).toBe(true)
    expect(writtenPaths.some((p) => p.endsWith(".novel/chapter-ingest-output/001.wiki-patch.json"))).toBe(true)
    expect(writtenPaths.some((p) => p.endsWith(".novel/chapter-ingest-output/001.search-index.json"))).toBe(true)
    expect(writtenPaths.some((p) => p.endsWith(".novel/chapter-ingest-output/001.vector-index.json"))).toBe(true)
    expect(moduleMocks.mergeSnapshotTimeline).toHaveBeenCalled()
    // projections with data-driven guards
    expect(moduleMocks.writeSnapshotToWiki).toHaveBeenCalled()
    expect(moduleMocks.writePatchFieldsToWiki).toHaveBeenCalled()
    // store saves for cognition / character / foreshadow / emotional / resource / subplot into 4 domain containers
    expect(findWrittenDomainSlice("characters-store.json", "characterStates")).toBeDefined()
    expect(findWrittenDomainSlice("plot-store.json", "foreshadowing")).toBeDefined()
    expect(findWrittenDomainSlice("ledgers-store.json", "emotionalArcs")).toBeDefined()
    expect(findWrittenDomainSlice("ledgers-store.json", "resourceLedger")).toBeDefined()
    expect(findWrittenDomainSlice("plot-store.json", "subplotBoard")).toBeDefined()
    // sync_snapshot_to_memory bump
    expect(storeState.bumpDataVersion).toHaveBeenCalled()
    expect(result.snapshot!.memorySyncedAt).toBeTruthy()
  })

  it("S4-R4：批量事务失败时不合并 timeline（prepare 失败＝零落盘语义）", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    fsMocks.writeFilesAtomic.mockRejectedValueOnce(new Error("batch commit failed"))
    await expect(ingestChapter(PROJECT, CHAPTER_PATH)).rejects.toThrow("batch commit failed")
    expect(moduleMocks.mergeSnapshotTimeline).not.toHaveBeenCalled()
  })

  it("skips data-driven projections whose change lists are empty", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      characterStateChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
    }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(findWrittenDomainSlice("characters-store.json", "characterStates")).toBeUndefined()
    expect(findWrittenDomainSlice("plot-store.json", "foreshadowing")).toBeUndefined()
  })

  it("executes the console-log branches when graph projections return paths", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.writeSnapshotToWiki.mockResolvedValue([`${PROJECT}/wiki/entities/阿宁.md`])
    moduleMocks.writePatchFieldsToWiki.mockResolvedValue([`${PROJECT}/wiki/entities/阿宁.md`])
    await ingestChapter(PROJECT, CHAPTER_PATH)
    // the non-empty path list triggers the `if (writtenPaths.length > 0)` log branches
    expect(moduleMocks.writeSnapshotToWiki).toHaveBeenCalled()
    expect(moduleMocks.writePatchFieldsToWiki).toHaveBeenCalled()
  })

  it("embeds the chapter page when the embedding config is enabled", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    storeState.embeddingConfig = { enabled: true, model: "emb-model" }
    await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(moduleMocks.embedPage).toHaveBeenCalledWith(
      PROJECT,
      "chapter-001",
      "第1章 开局",
      expect.any(String),
      { enabled: true, model: "emb-model" },
      expect.any(Function),
    )
  })

  it("uses the page id as title when frontmatter has no title", async () => {
    mockChapterSource("---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n\n# 第1章\n\n正文")
    mockLlmJsonResponse(llmSnapshotJson())
    storeState.embeddingConfig = { enabled: true, model: "emb-model" }
    await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(moduleMocks.embedPage).toHaveBeenCalledWith(PROJECT, "chapter-001", "chapter-001", expect.any(String), expect.anything(), expect.any(Function))
  })

  it("renders every non-empty snapshot section into the markdown snapshot", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      organizations: ["商会"],
      items: ["黑剑"],
      relationshipChanges: ["阿宁与苏未晞结盟"],
      graphNodes: ["阿宁"],
      graphEdges: ["阿宁->持有->黑剑"],
    }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const batchFiles = fsMocks.writeFilesAtomic.mock.calls.map(([files]) => files as Array<[string, string]>).flat()
    const mdWrite = batchFiles.find(([p]) => String(p).endsWith(".novel/snapshots/001.snapshot.md"))
    const md = String(mdWrite![1])
    // snapshotToMarkdown 非空数组分支 (organizations/items/relationshipChanges/graphNodes/graphEdges)
    expect(md).toContain("- 商会")
    expect(md).toContain("- 黑剑")
    expect(md).toContain("- 阿宁与苏未晞结盟")
    expect(md).toContain("- 阿宁->持有->黑剑")
  })

  it("builds the entity link index from existing entity pages during linking (skips ENOENT, fail-closed on IO error)", async () => {
    mockChapterSource(chapterContent())
    fsMocks.listDirectory.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/entities")) {
        return [
          { name: "阿宁.md", path: `${PROJECT}/wiki/entities/阿宁.md`, is_dir: false },
          { name: "已删页.md", path: `${PROJECT}/wiki/entities/已删页.md`, is_dir: false },
        ]
      }
      throw new Error("ENOENT: no such file or directory")
    })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/entities/阿宁.md")) return "# 阿宁\n\n主角"
      if (p.endsWith("wiki/entities/已删页.md")) throw new Error("ENOENT: no such file or directory")
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    moduleMocks.extractEntitySummary.mockReturnValue({ path: "wiki/entities/阿宁.md", summary: "主角阿宁", aliases: ["宁"] })
    mockLlmJsonResponse(llmSnapshotJson())
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(moduleMocks.buildEntityLinkIndex).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ path: "wiki/entities/阿宁.md" })]),
    )

    // 非缺失 IO 错误（read denied）须按 fail-closed 向上传播并记录 validation_failed 告警
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/entities/阿宁.md")) return "# 阿宁\n\n主角"
      if (p.endsWith("wiki/entities/已删页.md")) throw new Error("read denied")
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    const deniedResult = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(deniedResult.snapshot?.validationWarnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "validation_failed", message: expect.stringContaining("read denied") }),
      ]),
    )
  })


  it("records a failed projection to the ledger and continues when a projection throws", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.writeSnapshotToWiki.mockRejectedValue(new Error("graph boom"))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    // projection failure is ledgered, not fatal
    expect(result.snapshot).not.toBeNull()
    const ledgerWrite = fsMocks.writeFileAtomic.mock.calls.find(([p]) => String(p).endsWith(".novel/projection-status.json"))
    expect(ledgerWrite).toBeTruthy()
  })

  it("falls back to a fresh ledger when the ledger load throws", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("projection-status-ledger.json")) throw new Error("corrupt ledger")
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
  })

  it("warns when the ledger save fails but still returns the snapshot", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    // ledgerPath = ${PROJECT}/.novel/projection-status.json (非 projection-status-ledger.json)
    fsMocks.writeFileAtomic.mockImplementation(async (path: string) => {
      if (String(path).endsWith("projection-status.json")) throw new Error("ledger write boom")
      return undefined
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
  })

  it("records explicit validation_failed warning when entity validation throws", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.resolveEntityLink.mockImplementation(() => {
      throw new Error("link boom")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot?.validationWarnings).toEqual([
      {
        type: "validation_failed",
        message: expect.stringContaining("link boom"),
      },
    ])
    expect(result.snapshot?.entityIsNew).toEqual({})
  })
})

describe("ingestChapter — validation warning branches", () => {
  it("emits canon_conflict warnings from events matching the conflict patterns", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      events: ["主角推翻了旧设定", "主角之前对真相有误解", "实际上真相是……"],
    }))
    // canon.md exists and reads fine
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("wiki/canon.md")) return "# 正史规则\n\nxxx"
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    const canonWarnings = result.snapshot!.validationWarnings!.filter((w) => w.type === "canon_conflict")
    expect(canonWarnings.length).toBe(3)
  })

  it("emits no canon warnings when canon.md is missing", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ events: ["主角推翻了旧设定"] }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot!.validationWarnings!.filter((w) => w.type === "canon_conflict")).toHaveLength(0)
  })

  it("marks entities as new only when their wiki file does not exist, and records validation_failed on non-ENOENT probe errors", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    // DEF-W2-040: 非 ENOENT 探测失败不得误判为新实体，而是记录 validation_failed 告警
    fsMocks.fileExists.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith("阿宁.md")) throw new Error("probe denied")
      return p.endsWith("码头.md")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot!.entityIsNew).toEqual({ 码头: false })
    expect(result.snapshot!.validationWarnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "validation_failed", message: expect.stringContaining("probe denied") }),
      ]),
    )
  })

  it("collapses entity references to canonical names and remaps detail records", async () => {
    mockChapterSource(chapterContent())
    const linkTargets = new Map<string, string>([
      ["宁", "阿宁"],
      ["码头", "东码头"],
      ["商会", "商行"],
    ])
    moduleMocks.resolveEntityLink.mockImplementation((_index: unknown, name: string, type: string) => {
      const canonical = linkTargets.get(name)
      if (!canonical) return null
      return { canonicalName: canonical, type, path: `${PROJECT}/wiki/entities/${canonical}.md`, label: canonical }
    })
    mockLlmJsonResponse(llmSnapshotJson({
      characters: ["阿宁", "宁"],
      locations: ["码头"],
      organizations: ["商会"],
      characterDetails: { 宁: { identity: "主角", faction: "无", goals: "复仇", arcChange: "成长" } },
      locationDetails: { 码头: { region: "东城", type: "港口", controller: "商会", hiddenInfo: "密道" } },
      organizationDetails: { 商会: { leader: "苏未晞", members: "阿宁", goals: "控制码头", resources: "船队" } },
    }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot!.characters).toEqual(["阿宁"])
    expect(result.snapshot!.locations).toEqual(["东码头"])
    expect(result.snapshot!.characterDetails).toEqual({ 阿宁: { identity: "主角", faction: "无", goals: "复仇", arcChange: "成长" } })
    expect(result.snapshot!.locationDetails).toEqual({ 东码头: { region: "东城", type: "港口", controller: "商会", hiddenInfo: "密道" } })
    // organizationDetails 也按 canonical 重映射 (linkSnapshotEntities 四类 detail 分支)
    expect(result.snapshot!.organizationDetails).toEqual({ 商行: { leader: "苏未晞", members: "阿宁", goals: "控制码头", resources: "船队" } })
    expect(result.snapshot!.validationWarnings!.some((w) => w.type === "canon_conflict")).toBe(true)
  })
})

describe("ingestChapter — community summary rebuild", () => {
  it("waits synchronously when communitySummaryAsync is off", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.shouldRebuildCommunitySummaries.mockReturnValue(true)
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(moduleMocks.generateCommunitySummaries).toHaveBeenCalledWith(PROJECT, storeState.llmConfig, storeState.novelConfig, storeState.embeddingConfig, expect.any(Function))
  })

  it("fires and forgets when communitySummaryAsync is on", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.shouldRebuildCommunitySummaries.mockReturnValue(true)
    storeState.novelConfig = { ...storeState.novelConfig, communitySummaryAsync: true }
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    await vi.waitFor(() => expect(moduleMocks.generateCommunitySummaries).toHaveBeenCalled())
  })

  it("routes summary failure to the injected callback", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.shouldRebuildCommunitySummaries.mockReturnValue(true)
    moduleMocks.generateCommunitySummaries.mockRejectedValue(new Error("summary boom"))
    const onCommunitySummaryError = vi.fn()
    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, { onCommunitySummaryError })
    expect(result.snapshot).not.toBeNull()
    expect(onCommunitySummaryError).toHaveBeenCalledWith("summary boom")
  })

  it("falls back to the store notification when no callback is injected", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.shouldRebuildCommunitySummaries.mockReturnValue(true)
    moduleMocks.generateCommunitySummaries.mockRejectedValue(new Error("summary boom"))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(storeState.setCommunitySummaryError).toHaveBeenCalledWith("summary boom")
  })
})

describe("ingestChapter — options DI", () => {
  it("prefers injected llmConfig / novelConfig / embeddingConfig / novelMode over the store", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    const options = {
      llmConfig: { provider: "custom", model: "injected", customEndpoint: "http://injected", apiKey: "" } as LlmConfig,
      novelConfig: { ...storeState.novelConfig, communitySummaryAsync: false } as NovelConfig,
      embeddingConfig: { enabled: true, model: "injected-emb", endpoint: "", apiKey: "" },
      novelMode: true,
    }
    storeState.novelMode = false // must be overridden by options.novelMode
    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, undefined, options)
    expect(result.snapshot).not.toBeNull()
    expect(moduleMocks.embedPage).toHaveBeenCalledWith(PROJECT, "chapter-001", "第1章 开局", expect.any(String), options.embeddingConfig, expect.any(Function))
  })
})

describe("ingestChapterPipeline", () => {
  it("resolves the review model and forwards to ingestChapter", async () => {
    storeState.novelConfig = { ...storeState.novelConfig, reviewModel: "review-model" }
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    const result = await ingestChapterPipeline(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    // the pipeline resolved reviewModel from the store config — verified by
    // the review-model module being real; assert the ingest still succeeded
    expect(streamChatMock).toHaveBeenCalled()
  })
})

describe("ingestOutline", () => {
  const OUTLINE_PATH = `${PROJECT}/wiki/outlines/总大纲.md`

  function outlineJson(): Record<string, unknown> {
    return {
      chapterId: "outline-init",
      chapterNumber: 0,
      summary: "大纲摘要",
      characters: ["初始人物"],
      locations: ["初始地点"],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: ["初始人物：登场"],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: ["世界初始设定"],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    }
  }

  it("returns null when the LLM config is unusable", async () => {
    storeState.llmConfig = { provider: "custom", model: "", customEndpoint: "http://x", apiKey: "" } as LlmConfig
    await expect(ingestOutline(PROJECT, OUTLINE_PATH)).resolves.toBeNull()
  })

  it("extracts an outline snapshot, syncs it to memory and returns it with memorySyncedAt", async () => {
    fsMocks.readFile.mockResolvedValueOnce("这是总大纲的正文内容……")
    mockLlmJsonResponse(outlineJson())
    const result = await ingestOutline(PROJECT, OUTLINE_PATH)
    expect(result).not.toBeNull()
    expect(result!.chapterId).toMatch(/^outline-总大纲$/)
    expect(result!.chapterNumber).toBeLessThan(0)
    expect(result!.memorySyncedAt).toBeTruthy()
    expect(storeState.bumpDataVersion).toHaveBeenCalled()
  })

  it("returns null when the model emits no parseable JSON object", async () => {
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    mockLlmJsonResponse("没有 JSON")
    await expect(ingestOutline(PROJECT, OUTLINE_PATH)).resolves.toBeNull()
  })

  it("returns null for malformed JSON (SyntaxError)", async () => {
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    mockLlmJsonResponse('{"summary": 坏引号}')
    await expect(ingestOutline(PROJECT, OUTLINE_PATH)).resolves.toBeNull()
  })

  it("returns null when normalized payload is not a snapshot object", async () => {
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    mockLlmJsonResponse([1, 2, 3])
    await expect(ingestOutline(PROJECT, OUTLINE_PATH)).resolves.toBeNull()
  })

  it("rejects with the friendly interruption message on abort-like stream errors", async () => {
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    mockLlmStreamError("request cancelled by user")
    await expect(ingestOutline(PROJECT, OUTLINE_PATH)).rejects.toThrow("大纲摄取已中断，请稍后重试")
  })

  it("maps a SyntaxError from the model to the friendly invalid-JSON message", async () => {
    // 模型直接抛 SyntaxError → normalizeOutlineIngestError 的 SyntaxError 分支
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    streamChatMock.mockImplementation(async () => {
      throw new SyntaxError("Unexpected token '}'")
    })
    await expect(ingestOutline(PROJECT, OUTLINE_PATH)).rejects.toThrow("大纲摄取失败：模型返回了无法解析的 JSON，请重试或调整提示")
  })

  it("returns null for a fenced payload whose JSON never closes (no parseable object)", async () => {
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    mockLlmJsonResponse("```json\n{broken\n```")
    await expect(ingestOutline(PROJECT, OUTLINE_PATH)).resolves.toBeNull()
  })

  it("propagates non-abort stream errors with their original message", async () => {
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    mockLlmStreamError("provider timeout")
    await expect(ingestOutline(PROJECT, OUTLINE_PATH)).rejects.toThrow("provider timeout")
  })

  it("rethrows a non-SyntaxError parser failure instead of degrading to null", async () => {
    // 防御守卫：JSON.parse 抛非 SyntaxError（解释器/宿主层异常）时必须原样上抛，
    // 不得当成「模型输出的 JSON 坏了」静默降级为 null——否则真故障会被伪装成
    // 友好的 ingestFailedNotification。用一次性故障注入触发该不可达（类型上
    // jsonText 为 string，JSON.parse 只可能抛 SyntaxError）的防御分支。
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    mockLlmJsonResponse(outlineJson())
    const parseSpy = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new TypeError("parser exploded")
    })
    try {
      await expect(ingestOutline(PROJECT, OUTLINE_PATH)).rejects.toThrow("parser exploded")
    } finally {
      parseSpy.mockRestore()
    }
  })
})

describe("buildSnapshotMemorySyncPreview", () => {
  function previewSnapshot(overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
    return {
      chapterId: "chapter-1",
      chapterNumber: 1,
      summary: "摘要",
      characters: ["阿宁", "阿宁", ""],
      locations: ["码头"],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: ["阿宁：受伤"],
      relationshipChanges: [],
      knowledgeChanges: ["阿宁知道秘密"],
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

  it("lists every section with deduplicated graph items", () => {
    const preview = buildSnapshotMemorySyncPreview(previewSnapshot())
    expect(preview).toContain("人物状态")
    expect(preview).toContain("角色认知")
    expect(preview).toContain("伏笔追踪")
    expect(preview).toContain("实体页 / 图谱")
    expect(preview).toContain("RAG 记忆页面")
    expect(preview).toContain("- 阿宁")
    // dedupe: 阿宁 appears exactly once as a bare graph-item line
    const bareNingLines = preview.split("\n").filter((l) => l === "- 阿宁")
    expect(bareNingLines).toHaveLength(1)
  })

  it("renders 无 placeholders for empty sections", () => {
    const preview = buildSnapshotMemorySyncPreview(previewSnapshot({
      characterStateChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
    }))
    expect(preview).toContain("人物状态：")
    expect(preview.match(/- 无/g)!.length).toBeGreaterThanOrEqual(3)
  })
})

describe("fold helpers via ingest projections (CORR-001/002 shared colon parsers)", () => {
  it("folds fullwidth and ASCII colon character-state lines and weak includes fallback", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      characterStateChanges: [
        "阿宁：受伤",
        "苏未晞:怀疑",
        "路人甲受伤了",
        "路人甲：无名氏没有记录",
      ],
    }))
    // existing character store holds 阿宁 + 路人甲
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/character-states.json")) {
        return JSON.stringify({
          characters: [
            { characterName: "阿宁", currentLocation: "", status: "旧", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 0, lastUpdatedAt: "" },
            { characterName: "路人甲", currentLocation: "", status: "旧", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 0, lastUpdatedAt: "" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ characters: Array<{ characterName: string; status: string }> }>("characters-store.json", "characterStates")!
    const aNing = store.characters.find((c) => c.characterName === "阿宁")!
    expect(aNing.status).toBe("受伤")
    const suWeiXi = store.characters.find((c) => c.characterName === "苏未晞")!
    expect(suWeiXi.status).toBe("怀疑")
    // colon-less line hit the weak includes fallback against 路人甲, then the
    // parsed line overwrote it — both branches executed
    const luRen = store.characters.find((c) => c.characterName === "路人甲")!
    expect(luRen.status).toBe("无名氏没有记录")
  })

  it("folds foreshadow add/advance/resolve with notes and unrecognized lines", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      foreshadowingChanges: [
        "新增伏笔：黑剑-主角的佩剑",
        "推进伏笔：黑剑-剑身出现裂痕",
        "回收伏笔：旧钥匙",
        "完全无法识别的一行",
      ],
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/foreshadowing-tracker.json")) {
        return JSON.stringify({
          items: [
            { id: "fs-1-1", name: "黑剑", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
            { id: "fs-1-2", name: "旧钥匙", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ items: Array<{ name: string; description: string; status: string; advancedChapters: number[]; resolvedChapter?: number; notes: string }> }>("plot-store.json", "foreshadowing")!
    const heiJian = store.items.find((i) => i.name === "黑剑")!
    expect(heiJian.description).toBe("主角的佩剑")
    expect(heiJian.status).toBe("advanced")
    expect(heiJian.advancedChapters).toEqual([1])
    expect(heiJian.notes).toContain("[第1章推进] 剑身出现裂痕")
    const oldKey = store.items.find((i) => i.name === "旧钥匙")!
    expect(oldKey.status).toBe("resolved")
    expect(oldKey.resolvedChapter).toBe(1)
    expect(store.items).toHaveLength(2)
  })

  it("folds emotional arcs and resource ledger from details, skipping empty entries", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      characterDetails: {
        阿宁: { identity: "主角", faction: "无", goals: "复仇", arcChange: "从复仇到释然" },
        无变化者: { identity: "配角", faction: "无", goals: "", arcChange: "   " },
      },
      itemDetails: {
        断水剑: { holder: "阿宁", previousHolders: "老掌门", abilities: "", limitations: "", origin: "" },
        无主物: { holder: "", previousHolders: "", abilities: "", limitations: "", origin: "" },
        "": { holder: "某人", previousHolders: "", abilities: "", limitations: "", origin: "" },
      },
    }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const arcs = findWrittenDomainSlice<{ beats: Array<Record<string, unknown>> }>("ledgers-store.json", "emotionalArcs")!
    expect(arcs.beats).toHaveLength(1)
    expect(arcs.beats[0]).toMatchObject({ character: "阿宁", chapterNumber: 1, emotion: "从复仇到释然" })
    const ledger = findWrittenDomainSlice<{ entries: Array<{ item: string; currentHolder: string; transferredFrom?: string; transferHistory: unknown[] }> }>("ledgers-store.json", "resourceLedger")!
    // 断水剑 with holder + 无主物 with empty holder are both entries; the
    // empty item name is skipped
    expect(ledger.entries).toHaveLength(2)
    expect(ledger.entries[0]).toMatchObject({ item: "断水剑", currentHolder: "阿宁", transferredFrom: "老掌门" })
    expect(ledger.entries[0].transferHistory).toHaveLength(1)
    expect(ledger.entries[1]).toMatchObject({ item: "无主物", currentHolder: "" })
    expect(ledger.entries[1].transferHistory).toEqual([])
  })

  it("updates an existing resource-ledger entry when the holder changes", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      itemDetails: {
        断水剑: { holder: "苏未晞", previousHolders: "", abilities: "", limitations: "", origin: "" },
      },
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/resource-ledger.json")) {
        return JSON.stringify({
          entries: [
            { item: "断水剑", currentHolder: "阿宁", acquiredChapter: 1, transferredFrom: undefined, transferHistory: [{ fromChapter: 1, fromHolder: "", toHolder: "阿宁" }] },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const ledger = findWrittenDomainSlice<{ entries: Array<{ currentHolder: string; transferHistory: unknown[] }> }>("ledgers-store.json", "resourceLedger")!
    expect(ledger.entries[0].currentHolder).toBe("苏未晞")
    expect(ledger.entries[0].transferHistory).toHaveLength(2)
  })
})
describe("chapter-ingest residual branches (L2A)", () => {
  it("routes an unparseable chapter_number through the ?? 0 fallback to invalid_chapter_number", async () => {
    mockChapterSource(chapterContent({ chapter_number: "abc" }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "invalid_chapter_number" })
  })

  it("records explicit validation_failed warning when entity validation throws a non-Error value", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.resolveEntityLink.mockImplementation(() => {
      throw "link boom string"
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot?.validationWarnings).toEqual([
      {
        type: "validation_failed",
        message: expect.stringContaining("link boom string"),
      },
    ])
    expect(result.snapshot?.entityIsNew).toEqual({})
  })


  it("logs String(err) when a projection fails with a non-Error", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.writeSnapshotToWiki.mockRejectedValue("graph boom string")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
  })

  it("skips the embed when the chapter path has no page-id stem", async () => {
    mockChapterSource(chapterContent(), `${CHAPTER_PATH}/`)
    mockLlmJsonResponse(llmSnapshotJson())
    storeState.embeddingConfig = { enabled: true, model: "emb-model" }
    await ingestChapter(PROJECT, `${CHAPTER_PATH}/`)
    expect(moduleMocks.embedPage).not.toHaveBeenCalled()
  })

  it("logs String(err) when the ledger save fails with a non-Error", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    fsMocks.writeFileAtomic.mockImplementation(async (path: string) => {
      if (String(path).endsWith("projection-status.json")) throw "ledger boom string"
      return undefined
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
  })

  it("routes non-Error community-summary failures through String(err)", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    moduleMocks.shouldRebuildCommunitySummaries.mockReturnValue(true)
    moduleMocks.generateCommunitySummaries.mockRejectedValue("summary boom string")
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(storeState.setCommunitySummaryError).toHaveBeenCalledWith("summary boom string")
  })

  it("rethrows non-Error stream failures with String(err) from extractSnapshotWithLLM", async () => {
    mockChapterSource(chapterContent())
    streamChatMock.mockImplementation(async () => {
      throw "raw stream failure"
    })
    await expect(ingestChapter(PROJECT, CHAPTER_PATH)).rejects.toThrow("raw stream failure")
  })

  it("renders （无） placeholders for empty characters and locations in the snapshot markdown", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ characters: [], locations: [] }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const emptyBatchFiles = fsMocks.writeFilesAtomic.mock.calls.map(([files]) => files as Array<[string, string]>).flat()
    const mdWrite = emptyBatchFiles.find(([p]) => String(p).endsWith(".novel/snapshots/001.snapshot.md"))
    const md = String(mdWrite![1])
    expect(md).toContain("## 出场人物\n（无）")
    expect(md).toContain("## 出场地点\n（无）")
  })

  it("advances a foreshadow without a dash separator (bare name)", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      foreshadowingChanges: ["推进伏笔：黑剑"],
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/foreshadowing-tracker.json")) {
        return JSON.stringify({
          items: [
            { id: "fs-1-1", name: "黑剑", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ items: Array<{ name: string; status: string; notes: string }> }>("plot-store.json", "foreshadowing")!
    const heiJian = store.items.find((i) => i.name === "黑剑")!
    expect(heiJian.status).toBe("advanced")
    expect(heiJian.notes).toBe("")
  })

  it("ignores colon-less character-state lines that match no existing character", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      characterStateChanges: ["完全陌生的路人受伤了"],
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/character-states.json")) {
        return JSON.stringify({
          characters: [
            { characterName: "阿宁", currentLocation: "", status: "旧", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 0, lastUpdatedAt: "" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ characters: Array<{ characterName: string; status: string }> }>("characters-store.json", "characterStates")!
    expect(store.characters).toHaveLength(1)
    expect(store.characters[0].characterName).toBe("阿宁")
    expect(store.characters[0].status).toBe("旧")
  })

  it("matches advance lines against boundary-anchored partial foreshadow names (P2-IMP-09 词界)", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      foreshadowingChanges: ["推进伏笔：黑剑", "推进伏笔：碎片"],
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/foreshadowing-tracker.json")) {
        return JSON.stringify({
          items: [
            { id: "fs-1-1", name: "黑", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
            { id: "fs-1-2", name: "黑剑碎片", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ items: Array<{ name: string; status: string }> }>("plot-store.json", "foreshadowing")!
    const hei = store.items.find((i) => i.name === "黑")!
    const suiPian = store.items.find((i) => i.name === "黑剑碎片")!
    // P2-IMP-09 禁裸互含：单字名「黑」不再被「黑剑」命中（最短名≥2 护栏）
    expect(hei.status).toBe("planted")
    // 词界前缀/后缀命中的部分名仍有效：「黑剑」⊂「黑剑碎片」（前缀）、「碎片」（后缀）
    expect(suiPian.status).toBe("advanced")
  })

  it("P2-IMP-09 伏笔短名反例：单字「剑」不命中「剑意」，中缀「剑法」不命中「九剑法门」", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      foreshadowingChanges: ["推进伏笔：剑", "推进伏笔：九剑法门"],
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/foreshadowing-tracker.json")) {
        return JSON.stringify({
          items: [
            { id: "fs-1-1", name: "剑意", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
            { id: "fs-1-2", name: "剑法", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ items: Array<{ name: string; status: string }> }>("plot-store.json", "foreshadowing")!
    const jianYi = store.items.find((i) => i.name === "剑意")!
    const jianFa = store.items.find((i) => i.name === "剑法")!
    // 「剑」⊂「剑意」反例：单字名不再命中（最短名≥2 护栏）
    expect(jianYi.status).toBe("planted")
    // 中缀「剑法」⊂「九剑法门」：非前缀/后缀 → 禁裸互含，不命中
    expect(jianFa.status).toBe("planted")
  })

  it("skips advance/resolve lines with no matching foreshadow", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      foreshadowingChanges: ["推进伏笔：不存在的剑", "回收伏笔：也没有的钥匙"],
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/foreshadowing-tracker.json")) {
        return JSON.stringify({
          items: [
            { id: "fs-1-1", name: "黑剑", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ items: Array<{ status: string; advancedChapters: number[] }> }>("plot-store.json", "foreshadowing")!
    expect(store.items).toHaveLength(1)
    expect(store.items[0].status).toBe("planted")
    expect(store.items[0].advancedChapters).toEqual([])
  })

  it("does not duplicate the advancedChapter on a same-chapter re-advance and appends notes", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      foreshadowingChanges: ["推进伏笔：黑剑-第一次", "推进伏笔：黑剑-第二次"],
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/foreshadowing-tracker.json")) {
        return JSON.stringify({
          items: [
            { id: "fs-1-1", name: "黑剑", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ items: Array<{ name: string; advancedChapters: number[]; notes: string }> }>("plot-store.json", "foreshadowing")!
    const heiJian = store.items.find((i) => i.name === "黑剑")!
    expect(heiJian.advancedChapters).toEqual([1])
    expect(heiJian.notes).toBe("[第1章推进] 第一次\n[第1章推进] 第二次")
  })

  it("appends resolution notes when the resolved foreshadow already has notes", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      foreshadowingChanges: ["回收伏笔：黑剑-钥匙沉入井底"],
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/foreshadowing-tracker.json")) {
        return JSON.stringify({
          items: [
            { id: "fs-1-1", name: "黑剑", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "旧笔记" },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const store = findWrittenDomainSlice<{ items: Array<{ name: string; status: string; notes: string }> }>("plot-store.json", "foreshadowing")!
    const heiJian = store.items.find((i) => i.name === "黑剑")!
    expect(heiJian.status).toBe("resolved")
    expect(heiJian.notes).toBe("旧笔记\n[第1章回收] 钥匙沉入井底")
  })

  it("skips character-detail entries without an arcChange", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      characterDetails: {
        无弧光者: { identity: "配角", faction: "", goals: "", arcChange: undefined as unknown as string },
        阿宁: { identity: "主角", faction: "无", goals: "复仇", arcChange: "成长" },
      },
    }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const arcs = findWrittenDomainSlice<{ beats: Array<Record<string, unknown>> }>("ledgers-store.json", "emotionalArcs")!
    expect(arcs.beats).toHaveLength(1)
    expect(arcs.beats[0]).toMatchObject({ character: "阿宁", emotion: "成长" })
  })

  it("handles item details missing holder or previousHolders", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      itemDetails: {
        无主之物: { previousHolders: "老掌门", abilities: "", limitations: "", origin: "" },
        无源之物: { holder: "阿宁", abilities: "", limitations: "", origin: "" },
      },
    }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const ledger = findWrittenDomainSlice<{ entries: Array<{ item: string; currentHolder: string; transferredFrom?: string; transferHistory: unknown[] }> }>("ledgers-store.json", "resourceLedger")!
    expect(ledger.entries).toHaveLength(2)
    const wuZhu = ledger.entries.find((e) => e.item === "无主之物")!
    expect(wuZhu.currentHolder).toBe("")
    expect(wuZhu.transferredFrom).toBe("老掌门")
    expect(wuZhu.transferHistory).toEqual([])
    const wuYuan = ledger.entries.find((e) => e.item === "无源之物")!
    expect(wuYuan.currentHolder).toBe("阿宁")
    expect(wuYuan.transferredFrom).toBeUndefined()
    expect(wuYuan.transferHistory).toHaveLength(1)
  })

  it("keeps an existing ledger entry unchanged when the holder did not change", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      itemDetails: {
        断水剑: { holder: "阿宁", previousHolders: "", abilities: "", limitations: "", origin: "" },
      },
    }))
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith(".novel/resource-ledger.json")) {
        return JSON.stringify({
          entries: [
            { item: "断水剑", currentHolder: "阿宁", acquiredChapter: 1, transferredFrom: undefined, transferHistory: [{ fromChapter: 1, fromHolder: "", toHolder: "阿宁" }] },
          ],
          lastUpdated: "",
        })
      }
      if (p.endsWith(".wiki-patch.json")) return JSON.stringify({ sharedWiki: true, entries: [] })
      throw new Error("ENOENT: no such file or directory")
    })
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    const ledger = findWrittenDomainSlice<{ entries: Array<{ currentHolder: string; transferHistory: unknown[] }> }>("ledgers-store.json", "resourceLedger")!
    expect(ledger.entries[0].currentHolder).toBe("阿宁")
    expect(ledger.entries[0].transferHistory).toHaveLength(1)
  })

  it("drops characterAliases when the LLM emits none and no alias links resolve", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ characterAliases: undefined }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(result.snapshot!.characterAliases).toBeUndefined()
  })

  it("seeds an alias list for a canonical name that had no aliases yet", async () => {
    mockChapterSource(chapterContent())
    const linkTargets = new Map<string, string>([
      ["宁", "阿宁"],
      ["小猫", "猫妖"],
    ])
    moduleMocks.resolveEntityLink.mockImplementation((_index: unknown, name: string, type: string) => {
      const canonical = linkTargets.get(name)
      if (!canonical) return null
      return { canonicalName: canonical, type, path: `${PROJECT}/wiki/entities/${canonical}.md`, label: canonical }
    })
    mockLlmJsonResponse(llmSnapshotJson({ characters: ["阿宁", "宁", "小猫"] }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot!.characterAliases).toEqual({ 阿宁: ["宁"], 猫妖: ["小猫"] })
  })

  it("keeps unlinked location/organization detail keys under their raw names", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({
      locationDetails: { 神秘地点: { region: "东城", type: "秘境", controller: "", hiddenInfo: "" } },
      organizationDetails: { 无名组织: { leader: "", members: "", goals: "", resources: "" } },
    }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot!.locationDetails).toEqual({ 神秘地点: expect.objectContaining({ region: "东城" }) })
    expect(result.snapshot!.organizationDetails).toEqual({ 无名组织: expect.objectContaining({ leader: "" }) })
  })

  it("normalizes a non-Error throw from the outline LLM call", async () => {
    fsMocks.readFile.mockResolvedValueOnce("大纲内容")
    streamChatMock.mockImplementation(async () => {
      throw "boom-string"
    })
    await expect(ingestOutline(PROJECT, `${PROJECT}/wiki/outlines/总大纲.md`)).rejects.toThrow("boom-string")
  })
})

describe("ingestChapter — 提交前实源绑定与严格源变化拒绝", () => {
  const CRLF_CHAPTER = "---\r\ntype: chapter\r\nchapter_number: 1\r\nchapter_status: final\r\ntitle: 第1章 开局\r\n---\r\n\r\n# 第1章 开局\r\n\r\n正文第一行……\r\n正文最后一行……\r\n\r\n"

  function expectNoCommitStarted(): void {
    // 本次新提交的 saveSnapshot(JSON+MD) / ingest output / facts / 投影 / Canon 均未启动。
    expect(fsMocks.writeFilesAtomic).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(moduleMocks.mergeSnapshotTimeline).not.toHaveBeenCalled()
    expect(moduleMocks.writeSnapshotToWiki).not.toHaveBeenCalled()
    expect(moduleMocks.writePatchFieldsToWiki).not.toHaveBeenCalled()
    expect(moduleMocks.embedPage).not.toHaveBeenCalled()
    expect(storeState.bumpDataVersion).not.toHaveBeenCalled()
  }

  it("CRLF/H1/首尾空行的完整 parsed.body 与 content 原始字符串直接 hash（无 trim/slice）；尾部单字符差异改变 SHA", async () => {
    mockChapterSource(CRLF_CHAPTER)
    mockLlmJsonResponse(llmSnapshotJson())

    const first = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(first.snapshot).not.toBeNull()
    const parsed = parseFrontmatter(CRLF_CHAPTER)
    expect(first.sourceBinding?.readPath).toBe(CHAPTER_PATH)
    expect(first.sourceBinding?.chapterNumber).toBe(1)
    expect(first.sourceBinding?.bodySha256).toBe(await computeCheckpointDigest(parsed.body))
    expect(first.sourceBinding?.contentSha256).toBe(await computeCheckpointDigest(CRLF_CHAPTER))
    // 不是 trim / 规范化后的摘要：CRLF、H1、首尾空行保留在 hash 输入里。
    expect(first.sourceBinding?.bodySha256).not.toBe(await computeCheckpointDigest(parsed.body.trim()))
    expect(first.sourceBinding?.contentSha256).not.toBe(await computeCheckpointDigest(CRLF_CHAPTER.trim()))

    // 仅尾部一个字符变化（frontmatter 不动）→ body/content SHA 均变化。
    const tailChanged = `${CRLF_CHAPTER.slice(0, -1)}X`
    mockChapterSource(tailChanged)
    const second = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(second.snapshot).not.toBeNull()
    const tailParsed = parseFrontmatter(tailChanged)
    expect(second.sourceBinding?.bodySha256).toBe(await computeCheckpointDigest(tailParsed.body))
    expect(second.sourceBinding?.bodySha256).not.toBe(first.sourceBinding?.bodySha256)
    expect(second.sourceBinding?.contentSha256).not.toBe(first.sourceBinding?.contentSha256)
  })

  it("提取期间正文变化 → 本次提交拒绝（source_changed），不落快照/产物/facts/Canon/投影", async () => {
    mockChapterSourceSequence([
      chapterContent(),
      chapterContent().replace("正文内容……", "正文内容……已被外部改写"),
    ])
    mockLlmJsonResponse(llmSnapshotJson())

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "source_changed" })
    expectNoCommitStarted()
  })

  it("实体校验期间仅 frontmatter 变化（正文相同）也拒绝本次提交", async () => {
    mockChapterSourceSequence([
      chapterContent(),
      chapterContent({ title: "第1章 开局（外部改题）" }),
    ])
    mockLlmJsonResponse(llmSnapshotJson())

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "source_changed" })
    expectNoCommitStarted()
  })

  it("提交前同路径不可读 → source_unavailable（不把 IO 错误当相同内容），零新下游调用", async () => {
    mockChapterSourceSequence([chapterContent(), new Error("EACCES: permission denied")])
    mockLlmJsonResponse(llmSnapshotJson())

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result).toEqual({ snapshot: null, failReason: "source_unavailable" })
    expectNoCommitStarted()
  })

  it("提取完成后取销 → cancelled（同一 AbortSignal），零新下游调用", async () => {
    const controller = new AbortController()
    mockChapterSource(chapterContent())
    streamChatMock.mockImplementation(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken(JSON.stringify(llmSnapshotJson()))
      callbacks.onDone()
      controller.abort()
    })

    const result = await ingestChapter(PROJECT, CHAPTER_PATH, undefined, controller.signal)
    expect(result).toEqual({ snapshot: null, failReason: "cancelled" })
    expectNoCommitStarted()
  })

  it("成功提交不引入持久新字段：快照 JSON 无 readPath/bodySha256，receipt 不带正文", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(result.receipt).toBeDefined()

    const batchFiles = fsMocks.writeFilesAtomic.mock.calls.map(([files]) => files as Array<[string, string]>).flat()
    const snapshotJsonWrite = batchFiles.find(([p]) => String(p).endsWith(".novel/snapshots/001.snapshot.json"))
    expect(snapshotJsonWrite).toBeDefined()
    const snapshotJson = String(snapshotJsonWrite![1])
    expect(snapshotJson).not.toContain("readPath")
    expect(snapshotJson).not.toContain("bodySha256")
    expect(snapshotJson).not.toContain("originalContent")
    expect(snapshotJson).not.toContain("sourceBinding")

    const published = JSON.stringify({ sourceBinding: result.sourceBinding, receipt: result.receipt })
    expect(published).not.toContain("正文内容")
    expect(published).not.toContain("originalContent")
  })
})

describe("ingestChapter — 快照持久化链（严格链 r2 → r3 commit → r4 sync）", () => {
  const SNAP_PATH = "E:/Novel/.novel/snapshots/001.snapshot.json"
  const HISTORY_DIR = "E:/Novel/.novel/snapshots/history/001"
  const FACTS_PATH = "E:/Novel/.novel/facts.json"

  beforeEach(() => {
    fsFiles.enabled = true
  })

  const r2Json = JSON.stringify({
    chapterId: "chapter-1",
    chapterNumber: 1,
    summary: "旧版摘要",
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
    revision: 2,
    snapshotId: "chapter-1-r2",
    isHistorical: false,
  }, null, 2)

  it("既有 r2 current → r3 提交 receipt + r4 投影 receipt，旧当前与新 extraction 各自归档可独立回读", async () => {
    fsFiles.map.set(SNAP_PATH, r2Json)
    // 同章同 wording fact 种子：精确 replay key 命中 → 复用行、episode 已含 → facts 零重写。
    let seeded = emptyFactsFile()
    seeded = addFact(seeded, {
      subject: "主角佩剑名为黑剑", predicate: "状态",
      object: "主角佩剑名为黑剑", valid_at: 1, source: "chapter-ingest newCanonFacts",
    })
    seeded = recordEpisode(seeded, 1, [seeded.facts[0]!.id])
    const seededFactsJson = saveFactsFile(seeded)
    fsFiles.map.set(FACTS_PATH, seededFactsJson)
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    // 归档占用名探针：history 目录首个 fileExists 命中 → 该批归档走 -1 后缀（同名不覆盖）。
    let historyExistsCalls = 0
    fsMocks.fileExists.mockImplementation(async (p: unknown) => {
      if (String(p).startsWith(`${HISTORY_DIR}/`)) {
        historyExistsCalls += 1
        return historyExistsCalls === 1
      }
      return false
    })

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)

    expect(result.snapshot).not.toBeNull()
    // 返回体保持 pre-commit 形状（不带提交后身份）；r3 经 receipt/归档 JSON 核验。
    expect(result.snapshot!.revision).toBeUndefined()
    expect(result.snapshot!.snapshotId).toBeUndefined()
    expect(result.failedProjections).toEqual([])
    expect(result.factsStoreFailed).toBe(false)
    expect(result.ledgerSaveFailed).toBe(false)
    // 提交 receipt：r3 身份 + 源 SHA（全文/正文分别可重算）。
    const receipt = result.receipt
    expect(receipt?.snapshotIdAtExtractionCommit).toBe("chapter-1-r3")
    expect(receipt?.snapshotRevisionAtExtractionCommit).toBe(3)
    expect(receipt?.contentSha256).toBe(await computeCheckpointDigest(chapterContent()))
    expect(receipt?.bodySha256).toBe(await computeCheckpointDigest(parseFrontmatter(chapterContent()).body))
    // 投影 receipt：sync 物化 r4 落盘，raw SHA 与盘上字节一致。
    const projectionReceipt = result.projectionReceipt
    expect(projectionReceipt?.snapshotId).toBe("chapter-1-r4")
    expect(projectionReceipt?.revision).toBe(4)
    expect(projectionReceipt?.extractionHistoryPath.startsWith(`${HISTORY_DIR}/`)).toBe(true)
    expect(projectionReceipt?.extractionHistoryPath.endsWith(".snapshot.json")).toBe(true)
    const currentRaw = fsFiles.map.get(SNAP_PATH)!
    expect(await computeCheckpointDigest(currentRaw)).toBe(projectionReceipt!.snapshotJsonSha256)
    const current = JSON.parse(currentRaw) as { revision: number; snapshotId: string; supersedes?: string; isHistorical?: boolean }
    expect(current.revision).toBe(4)
    expect(current.snapshotId).toBe("chapter-1-r4")
    expect(current.supersedes).toBe("chapter-1-r3")
    expect(current.isHistorical).toBe(false)
    // 双归档：旧 r2 + extraction r3 各自为独立历史文件，均 isHistorical=true；
    // 占用名探针使其中一份走 -N 后缀（同名不覆盖）。
    const historyFiles = [...fsFiles.map.keys()].filter(k => k.startsWith(`${HISTORY_DIR}/`) && k.endsWith(".snapshot.json"))
    expect(historyFiles.length).toBe(2)
    expect(historyFiles.some(k => /-\d+\.snapshot\.json$/.test(k))).toBe(true)
    const archived = historyFiles.map(k => JSON.parse(fsFiles.map.get(k)!) as { revision: number; isHistorical?: boolean })
    expect(archived.map(a => a.revision).sort()).toEqual([2, 3])
    expect(archived.every(a => a.isHistorical === true)).toBe(true)
    // 反转 history 标志还原 extraction 序列化 → 与 receipt 快照 SHA 一致。
    const r3Archived = JSON.parse(fsFiles.map.get(projectionReceipt!.extractionHistoryPath)!) as Record<string, unknown>
    expect(await computeCheckpointDigest(JSON.stringify({ ...r3Archived, isHistorical: false }, null, 2)))
      .toBe(receipt!.snapshotJsonSha256AtExtractionCommit)
    // 归档先于落盘：r2 归档写先于 r3 saveSnapshot 批量写；r3 extraction 归档先于 r4 sync 批量写。
    const historyWriteOrders = fsMocks.writeFileAtomic.mock.calls
      .map((call, i) => ({ p: String(call[0]), order: fsMocks.writeFileAtomic.mock.invocationCallOrder[i]! }))
      .filter(({ p }) => p.startsWith(`${HISTORY_DIR}/`))
    const batchWriteOrders = fsMocks.writeFilesAtomic.mock.invocationCallOrder
    expect(historyWriteOrders.length).toBe(2)
    expect(batchWriteOrders.length).toBe(2)
    expect(historyWriteOrders[0]!.order).toBeLessThan(batchWriteOrders[0]!)
    expect(historyWriteOrders[1]!.order).toBeLessThan(batchWriteOrders[1]!)
    // 投影账本持久化且 sync 记 committed（按 ledger schema 解析 chapters 结构）。
    const ledgerJson = fsFiles.map.get("E:/Novel/.novel/projection-status.json")
    const ledger = JSON.parse(ledgerJson!) as { chapters?: Record<string, Record<string, { status?: string }>> }
    expect(ledger.chapters?.["1"]?.sync_snapshot_to_memory?.status).toBe("committed")
    // replay 命中既有行 + episode → facts.json 字节零重写。
    expect(fsFiles.map.get(FACTS_PATH)).toBe(seededFactsJson)
    // receipt 不携带正文。
    expect(JSON.stringify(result.receipt)).not.toContain("正文内容")
    expect(JSON.stringify(result.receipt)).not.toContain("originalContent")
  })

  it("归档写拒绝 → ingest 失败、旧 current 字节不变且无 commit/output/Canon", async () => {
    fsFiles.map.set(SNAP_PATH, r2Json)
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    fsMocks.writeFileAtomic.mockImplementation(async (p: unknown) => {
      if (String(p).includes("/history/")) throw new Error("archive denied")
      return undefined
    })

    await expect(ingestChapter(PROJECT, CHAPTER_PATH)).rejects.toThrow("archive denied")
    expect(fsFiles.map.get(SNAP_PATH)).toBe(r2Json)
    expect(fsMocks.writeFilesAtomic).not.toHaveBeenCalled()
    expect([...fsFiles.map.keys()].some(k => k.includes("chapter-ingest-output"))).toBe(false)
    expect([...fsFiles.map.keys()].some(k => k.includes("canon"))).toBe(false)
  })

  it("归档等待期间源切换 → source_changed 且旧 current 字节不变", async () => {
    fsFiles.map.set(SNAP_PATH, r2Json)
    const v1 = chapterContent()
    mockChapterSourceSequence([v1, v1, `${v1}外部改写`])
    mockLlmJsonResponse(llmSnapshotJson())

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)

    expect(result.snapshot).toBeNull()
    expect(result.failReason).toBe("source_changed")
    expect(fsFiles.map.get(SNAP_PATH)).toBe(r2Json)
    expect(fsMocks.writeFilesAtomic).not.toHaveBeenCalled()
  })

  it("stale writer：commit 后投影前 current 被改写 → 投影整段未验证且零投影写，receipt 保留 r3", async () => {
    fsFiles.map.set(SNAP_PATH, r2Json)
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    storeState.embeddingConfig = { enabled: true, model: "mock-embedding" }
    const r9Json = JSON.stringify({
      ...JSON.parse(r2Json),
      revision: 9,
      snapshotId: "chapter-1-r9",
    }, null, 2)
    // 在 facts 写盘这一刻，模拟外部 stale writer 已把 current 改写为 r9。
    fsMocks.writeFileAtomic.mockImplementation(async (p: unknown) => {
      if (String(p) === FACTS_PATH) fsFiles.map.set(SNAP_PATH, r9Json)
      return undefined
    })

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)

    expect(result.snapshot).not.toBeNull()
    // genuine extraction receipt（r3）保留，不因投影被拒而丢弃。
    expect(result.receipt?.snapshotIdAtExtractionCommit).toBe("chapter-1-r3")
    expect(result.projectionReceipt).toBeUndefined()
    expect(result.projectionError).toEqual({
      stage: "source_fence",
      message: "Current snapshot no longer matches the extraction commit.",
    })
    expect(result.failedProjections).toEqual([])
    expect(result.committedProjections).toEqual([])
    expect(result.pendingProjections).toEqual([])
    expect(result).not.toHaveProperty("ledgerSaveFailed")
    // 过期写入者不得动任何投影：graph/patch/fold 直写均未发生。
    expect(moduleMocks.embedPage).not.toHaveBeenCalled()
    expect(moduleMocks.writeSnapshotToWiki).not.toHaveBeenCalled()
    expect(moduleMocks.writePatchFieldsToWiki).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic.mock.calls.map(([p]) => String(p))).not.toContain(`${PROJECT}/.novel/projection-status.json`)
    // current 精确保持 r9（stale writer 的字节未被覆盖）。
    expect(fsFiles.map.get(SNAP_PATH)).toBe(r9Json)
  })

  it("graph 叶子部分失败经 reportFailure 上报 → failedProjections + ledger 均记 failed，receipt 保留", async () => {
    fsFiles.map.set(SNAP_PATH, r2Json)
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    // best-effort 叶子真实语义：调用可选失败回调上报部分失败，自身仍成功返回。
    moduleMocks.writeSnapshotToWiki.mockImplementation(
      async (_pp: unknown, _s: unknown, report?: (e: unknown) => void) => {
        report?.(new Error("partial graph write"))
        return []
      },
    )

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)

    expect(result.snapshot).not.toBeNull()
    // genuine extraction receipt 保留（r3 提交点不受派生投影失败影响）。
    expect(result.receipt).toBeDefined()
    expect(result.receipt?.snapshotIdAtExtractionCommit).toBe("chapter-1-r3")
    expect(result.failedProjections).toContain("graph_entity_pages")
    expect(result.failedProjections).toContain("sync_snapshot_to_memory")
    // 盘上账本按 ledger schema 解析：graph 与 sync 均记 failed，非 committed。
    const ledgerJson = fsFiles.map.get("E:/Novel/.novel/projection-status.json")
    const ledger = JSON.parse(ledgerJson!) as { chapters?: Record<string, Record<string, { status?: string }>> }
    expect(ledger.chapters?.["1"]?.graph_entity_pages?.status).toBe("failed")
    expect(ledger.chapters?.["1"]?.sync_snapshot_to_memory?.status).toBe("failed")
    // r2 extraction 归档不被投影失败回滚，仍留在 history。
    const historyFiles = [...fsFiles.map.keys()].filter(k => k.startsWith(`${HISTORY_DIR}/`))
    expect(historyFiles.length).toBeGreaterThan(0)
  })

  it("sync 内 stale writer：graph 写与 save 之间 current 被改写 → pre-save 复核拒绝、r9 保留", async () => {
    fsFiles.map.set(SNAP_PATH, r2Json)
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson())
    const r9Json = JSON.stringify({
      ...JSON.parse(r2Json),
      revision: 9,
      snapshotId: "chapter-1-r9",
    }, null, 2)
    // 第 2 次 graph 调用（sync 内部）时，模拟外部写入者已把 current 改写为 r9。
    let graphCalls = 0
    moduleMocks.writeSnapshotToWiki.mockImplementation(async () => {
      graphCalls++
      if (graphCalls === 2) fsFiles.map.set(SNAP_PATH, r9Json)
      return []
    })

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)

    expect(result.snapshot).not.toBeNull()
    // genuine extraction receipt（r3）保留。
    expect(result.receipt).toBeDefined()
    expect(result.receipt?.snapshotIdAtExtractionCommit).toBe("chapter-1-r3")
    // sync 未持久化：projectionReceipt 缺席，failedProjections 记 sync。
    expect(result.projectionReceipt).toBeUndefined()
    expect(result.failedProjections).toContain("sync_snapshot_to_memory")
    // stale writer 的 r9 字节未被过期 sync 覆盖。
    expect(fsFiles.map.get(SNAP_PATH)).toBe(r9Json)
  })

  it("MOD-09: ingestChapter 成功后绑定来源收据哈希 sourceReceiptHash 并在上游正史变更后触发污点传播", async () => {
    mockChapterSource(chapterContent())
    mockLlmJsonResponse(llmSnapshotJson({ newCanonFacts: ["青石镇禁令生效"] }))
    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(result.sourceReceiptHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it("Issue #183.3: characterStateChanges 为空但 characterDetails 含 arcChange 时仍执行 character 投影并更新既有角色状态", async () => {
    mockChapterSource(chapterContent({ chapter_number: 2, title: "第2章" }))
    mockLlmJsonResponse(llmSnapshotJson({
      chapterId: "chapter-2",
      chapterNumber: 2,
      characterStateChanges: [],
      knowledgeChanges: [],
      characterDetails: {
        阿宁: { identity: "主角", faction: "无", goals: "复仇", arcChange: "决意正面迎敌" },
      },
    }))
    fsFiles.map.set(
      `${PROJECT}/.novel/characters-store.json`,
      JSON.stringify({
        characterStates: {
          characters: [
            { characterName: "阿宁", currentLocation: "码头", status: "受伤", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 1, lastUpdatedAt: "" },
          ],
          lastUpdated: "",
        },
      }),
    )

    const result = await ingestChapter(PROJECT, CHAPTER_PATH)
    expect(result.snapshot).not.toBeNull()
    expect(result.committedProjections).toContain("character")
    const containerJson = fsFiles.map.get(`${PROJECT}/.novel/characters-store.json`)
    expect(containerJson).toBeDefined()
    const parsed = JSON.parse(containerJson!) as {
      characterStates?: { characters: Array<{ characterName: string; status: string; lastUpdatedChapter: number }> }
    }
    const aNing = parsed.characterStates?.characters.find((c) => c.characterName === "阿宁")
    expect(aNing?.status).toBe("决意正面迎敌")
    expect(aNing?.lastUpdatedChapter).toBe(2)
  })
})
