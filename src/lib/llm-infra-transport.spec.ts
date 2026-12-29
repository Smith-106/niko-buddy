import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileChangeQueue, FileChangeRescanResult, FileChangeTask, FileSyncPayload } from "@/commands/file-sync"
import type { EmbeddingConfig, LlmConfig, NovelConfig, ReasoningConfig, RerankConfig, SourceWatchConfig } from "@/types/app-config"
import type { FileNode, WikiProject } from "@/types/wiki"
import type { ChatMessage, StreamCallbacks, StreamThinkingDelta } from "./llm-providers-shared"
import type { SlotHandle } from "./llm-request-attempt"
import { DEFAULT_NOVEL_CONFIG, DEFAULT_RERANK_CONFIG } from "./novel-config-defaults"
import { DEFAULT_SOURCE_WATCH_CONFIG } from "./source-watch-config"
import { ChunkFingerprintIndex } from "./chunk-fingerprint"

// ── Hoisted mocks & shared test fixtures ──────────────────────────────────

const mocks = vi.hoisted(() => {
  const storeMap = new Map<string, unknown>()
  const eventHandlers = new Map<string, (event: { payload: FileSyncPayload }) => void>()
  const store = {
    get: vi.fn<<T = unknown>(key: string) => Promise<T | undefined>>(async <T>(key: string) =>
      (storeMap.has(key) ? (storeMap.get(key) as T) : undefined),
    ),
    set: vi.fn(async (key: string, value: unknown) => {
      storeMap.set(key, value)
    }),
    delete: vi.fn(async (key: string) => {
      storeMap.delete(key)
    }),
    keys: vi.fn(async () => Array.from(storeMap.keys())),
    save: vi.fn(async () => {}),
  }

  let optionalWikiStateNull = false
  let wikiState: {
    project: WikiProject | null
    offlineMode?: boolean
    dataVersion: number
    llmConfig: LlmConfig
    rerankConfig?: RerankConfig
    sourceWatchConfig?: SourceWatchConfig
    selectedFile: string | null
    fileContent: string
    setFileTree: ReturnType<typeof vi.fn>
    bumpDataVersion: ReturnType<typeof vi.fn>
    setFileContent: ReturnType<typeof vi.fn>
    setSelectedFile: ReturnType<typeof vi.fn>
  } | null = null

  const fileSyncState = {
    setRunning: vi.fn(),
    setLastError: vi.fn(),
    setTasks: vi.fn(),
    clear: vi.fn(),
  }

  return {
    storeMap,
    store,
    clearStore: () => storeMap.clear(),
    eventHandlers,
    getWikiState: () => wikiState,
    setWikiState: (next: typeof wikiState) => {
      wikiState = next
    },
    getOptionalWikiStateNull: () => optionalWikiStateNull,
    setOptionalWikiStateNull: (flag: boolean) => {
      optionalWikiStateNull = flag
    },
    fileSyncState,

    // Platform & Tauri core/event
    isTauri: vi.fn<() => boolean>(() => false),
    invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
    convertFileSrc: vi.fn<(path: string) => string>((path) => `asset://localhost/${path}`),
    listen: vi.fn<
      (event: string, cb: (event: { payload: FileSyncPayload }) => void) => Promise<() => void>
    >(),

    // FS & File sync commands
    readFile: vi.fn<(path: string) => Promise<string>>(),
    writeFile: vi.fn<(path: string, content: string) => Promise<void>>(),
    writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
    createDirectory: vi.fn<(path: string) => Promise<void>>(),
    listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
    fileExists: vi.fn<(path: string) => Promise<boolean>>(),
    startProjectFileWatcher: vi.fn<
      (projectId: string, projectPath: string, cfg?: SourceWatchConfig) => Promise<FileChangeQueue>
    >(),
    stopProjectFileWatcher: vi.fn<() => Promise<void>>(),
    rescanProjectFiles: vi.fn<
      (projectId: string, projectPath: string, cfg?: SourceWatchConfig) => Promise<FileChangeRescanResult>
    >(),

    // HTTP fetch & endpoint probe
    httpFetch: vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(),
    guardedBrowserFetch: vi.fn<
      () => ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | null
    >(),
    probeEndpointReachability: vi.fn<(url: string) => Promise<{ reachable: boolean }>>(),

    // Local CLI / Cursor / Trace
    detectLocalCliConfig: vi.fn<
      (provider: string) => Promise<{ installed: boolean; path?: string } | null>
    >(),
    resolveRuntimeLocalCliConfig: vi.fn<(config: LlmConfig) => Promise<LlmConfig>>(async (cfg) => cfg),
    streamClaudeCodeCli: vi.fn<
      (
        config: LlmConfig,
        messages: ChatMessage[],
        callbacks: StreamCallbacks,
        signal?: AbortSignal,
        overrides?: unknown,
        fallback?: unknown,
      ) => Promise<void>
    >(),
    ensureCursorProxyRunning: vi.fn<(config: LlmConfig) => Promise<string>>(),
    prefixDescriptorOverride: { fn: null as (() => { prefixFingerprint?: string; prefixEstimatedTokens?: number }) | null },

    // Rerank / Canon / Stream
    canonRerankLocal: vi.fn(),
    streamChatManaged: vi.fn(),
    requestDirectRerank: vi.fn(),

    // Novel host ports
    isNovelHostPortsRegistered: vi.fn<() => boolean>(() => true),
    getNovelHostPorts: vi.fn<
      () => { wikiStore?: { getState: () => { offlineMode?: boolean } } }
    >(),

    // Source lifecycle
    cleanupDeletedWikiPages: vi.fn<(projectPath: string, paths: string[]) => Promise<void>>(),
    deleteSourceFiles: vi.fn<
      (projectPath: string, paths: string[], opts?: unknown) => Promise<{ deletedWikiPaths: string[] }>
    >(),
    enqueueSourceIngest: vi.fn<(project: WikiProject, paths: string[], llmConfig: LlmConfig) => Promise<void>>(),
    isIngestableSourcePath: vi.fn<(path: string) => boolean>(() => true),

    // Project identity / GC / MCP / Ingest
    removeProjectFromRegistry: vi.fn<
      (query: { path?: string; id?: string }) => Promise<Array<{ id: string; path: string }>>
    >(),
    getProjectPathById: vi.fn<(id: string) => Promise<string | null>>(),
    purgeProjectConfig: vi.fn<(opts: { projectPath?: string; projectIds?: string[] }) => Promise<void>>(),
    closeAllPooledMcpConnectors: vi.fn<(projectPath?: string) => Promise<void>>(),
    autoIngest: vi.fn(),
  }
})

// 确定性 localStorage polyfill，供 crypto.ts 真实 AES-GCM 密钥路径使用
const localStorageBacking = new Map<string, string>()
vi.stubGlobal("localStorage", {
  getItem: (key: string) => (localStorageBacking.has(key) ? localStorageBacking.get(key)! : null),
  setItem: (key: string, value: string) => {
    localStorageBacking.set(key, value)
  },
  removeItem: (key: string) => {
    localStorageBacking.delete(key)
  },
  key: (index: number) => Array.from(localStorageBacking.keys())[index] ?? null,
  get length() {
    return localStorageBacking.size
  },
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  convertFileSrc: mocks.convertFileSrc,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: mocks.isTauri,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    writeFile: mocks.writeFile,
    writeFileAtomic: mocks.writeFileAtomic,
    createDirectory: mocks.createDirectory,
    listDirectory: mocks.listDirectory,
    fileExists: mocks.fileExists,
  }
})

vi.mock("@/commands/file-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/file-sync")>()
  return {
    ...actual,
    startProjectFileWatcher: mocks.startProjectFileWatcher,
    stopProjectFileWatcher: mocks.stopProjectFileWatcher,
    rescanProjectFiles: mocks.rescanProjectFiles,
  }
})

vi.mock("@/commands/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/canon")>()
  return {
    ...actual,
    canonRerankLocal: mocks.canonRerankLocal,
  }
})

vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    getHttpFetch: vi.fn(async () => mocks.httpFetch),
    getGuardedBrowserFetch: () => mocks.guardedBrowserFetch(),
  }
})

vi.mock("@/lib/endpoint-probe", () => ({
  probeEndpointReachability: mocks.probeEndpointReachability,
}))

vi.mock("@/lib/local-cli-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local-cli-config")>()
  return {
    ...actual,
    detectLocalCliConfig: mocks.detectLocalCliConfig,
    resolveRuntimeLocalCliConfig: mocks.resolveRuntimeLocalCliConfig,
  }
})

vi.mock("@/lib/claude-cli-transport", () => ({
  streamClaudeCodeCli: mocks.streamClaudeCodeCli,
}))

vi.mock("@/lib/cursor-cli-proxy", () => ({
  ensureCursorProxyRunning: mocks.ensureCursorProxyRunning,
  withCursorProxyEndpoint: (cfg: LlmConfig, endpoint: string) => ({ ...cfg, customEndpoint: endpoint }),
}))

vi.mock("@/lib/llm-request-trace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-request-trace")>()
  return {
    ...actual,
    buildLlmRequestPrefixDescriptor: (...args: Parameters<typeof actual.buildLlmRequestPrefixDescriptor>) => {
      if (mocks.prefixDescriptorOverride.fn) {
        return mocks.prefixDescriptorOverride.fn()
      }
      return actual.buildLlmRequestPrefixDescriptor(...args)
    },
  }
})

vi.mock("@/lib/llm-stream", () => ({
  streamChatManaged: mocks.streamChatManaged,
}))

vi.mock("@/lib/rerank-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rerank-api")>()
  return {
    ...actual,
    requestDirectRerank: mocks.requestDirectRerank,
  }
})

vi.mock("@/lib/novel/host-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/host-port")>()
  return {
    ...actual,
    registerNovelHostPorts: vi.fn(),
    getOptionalWikiState: () => (mocks.getOptionalWikiStateNull() ? null : mocks.getWikiState()),
    getWikiStorePort: () => ({
      getState: () => {
        const s = mocks.getWikiState()
        if (!s) throw new Error("wikiStore state not configured in test")
        return s
      },
    }),
    getFileSyncStorePort: () => ({
      getState: () => mocks.fileSyncState,
    }),
    isNovelHostPortsRegistered: () => mocks.isNovelHostPortsRegistered(),
    getNovelHostPorts: () => mocks.getNovelHostPorts(),
  }
})

vi.mock("@/lib/source-lifecycle", () => ({
  cleanupDeletedWikiPages: mocks.cleanupDeletedWikiPages,
  deleteSourceFiles: mocks.deleteSourceFiles,
  enqueueSourceIngest: mocks.enqueueSourceIngest,
  isIngestableSourcePath: mocks.isIngestableSourcePath,
}))

vi.mock("@/lib/web-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-store")>()
  return {
    ...actual,
    getStore: async () => mocks.store,
  }
})

vi.mock("@/lib/project-identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-identity")>()
  return {
    ...actual,
    removeProjectFromRegistry: mocks.removeProjectFromRegistry,
    getProjectPathById: mocks.getProjectPathById,
  }
})

vi.mock("@/lib/project-config-gc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-config-gc")>()
  return {
    ...actual,
    purgeProjectConfig: mocks.purgeProjectConfig,
  }
})

vi.mock("@/lib/mcp/real-connector", () => ({
  closeAllPooledMcpConnectors: mocks.closeAllPooledMcpConnectors,
}))

vi.mock("@/lib/ingest", () => ({
  autoIngest: mocks.autoIngest,
}))

// ── Imports of the 11 target modules (never mocked) ───────────────────────

import { resolveMarkdownImageSrc, resolveSafeProjectImagePath } from "./markdown-image-resolver"
import { buildGoogleBody, extractGoogleSseError, extractGoogleUsage, parseGoogleLine } from "./llm-providers-google"
import { fetchWithBrowserFallback, redactEndpointUrl, sendRequestWithRetries } from "./llm-request-attempt"
import { buildOpenAiCompatibleBody, buildResponsesBody } from "./llm-providers-openai"
import {
  consumeSseStreamLine,
  createSseStreamTracker,
  extractOpenAiUsage,
  extractSseErrorEvent,
  parseOpenAiLine,
  readSseByteStream,
} from "./llm-stream-parsers"
import { invalidateRerankCache, rerankCandidatesWithMeta, type RerankCandidate } from "./rerank"
import {
  embedAllPages,
  embedPage,
  fetchEmbedding,
  listExpectedVectorPageIds,
  removePageEmbedding,
  searchByEmbedding,
  vectorReconcilePages,
} from "./embedding"
import { rescanProjectFileSync, startProjectFileSync, stopProjectFileSync } from "./project-file-sync"
import {
  loadNovelConfig,
  loadRerankConfig,
  loadSourceWatchConfig,
  migratePlaintextApiKeys,
  removeFromRecentProjects,
  saveMcpConfig,
  saveNovelConfig,
  saveRerankConfig,
} from "./project-store"
import { clearCompletedTasks, clearQueueState, enqueueIngest, restoreQueue } from "./ingest-queue"
import {
  __clearMetricsBufferForTest,
  combineAbortSignals,
  resetModelHealthRegistry,
  streamChat,
  streamChatWithFailover,
} from "./llm-client"
import { LAST_PROJECT_KEY, PROJECT_RERANK_CONFIG_KEY, RECENT_PROJECTS_KEY } from "./project-config-gc"
import { sealApiKeysInObject } from "./credential-ref-helpers"

// ── Helpers ───────────────────────────────────────────────────────────────

function makeBaseLlmConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "openai",
    apiKey: "test-key",
    model: "gpt-4o",
    ollamaUrl: "http://127.0.0.1:11434",
    customEndpoint: "",
    maxContextSize: 32000,
    ...overrides,
  }
}

function makeBaseEmbeddingConfig(overrides: Partial<EmbeddingConfig> = {}): EmbeddingConfig {
  return {
    enabled: true,
    endpoint: "http://127.0.0.1:1234/v1/embeddings",
    apiKey: "emb-key",
    model: "text-embedding-3-small",
    ...overrides,
  }
}

function makeBaseRerankConfig(overrides: Partial<RerankConfig> = {}): RerankConfig {
  return {
    ...DEFAULT_RERANK_CONFIG,
    enabled: true,
    useMainLlm: true,
    ...overrides,
  }
}

function makeProject(id = "proj-1", path = "/workspace/novel"): WikiProject {
  return { id, name: "Test Novel", path }
}

function makeFileTask(overrides: Partial<FileChangeTask> = {}): FileChangeTask {
  return {
    id: "t-1",
    projectId: "proj-1",
    path: "wiki/ch1.md",
    kind: "modified",
    status: "pending",
    createdAt: 1,
    updatedAt: 1,
    retryCount: 0,
    needsRerun: false,
    ...overrides,
  }
}

function makeSseStream(chunks: string[], cancelImpl?: () => Promise<void>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]))
        index += 1
      } else {
        controller.close()
      }
    },
    cancel() {
      if (cancelImpl) return cancelImpl()
      return Promise.resolve()
    },
  })
}

function makeWikiState(overrides: Partial<NonNullable<ReturnType<typeof mocks.getWikiState>>> = {}) {
  return {
    project: makeProject(),
    offlineMode: false,
    dataVersion: 1,
    llmConfig: makeBaseLlmConfig(),
    rerankConfig: makeBaseRerankConfig(),
    sourceWatchConfig: {
      ...DEFAULT_SOURCE_WATCH_CONFIG,
      enabled: true,
      autoIngest: true,
    },
    selectedFile: null,
    fileContent: "",
    setFileTree: vi.fn(),
    bumpDataVersion: vi.fn(),
    setFileContent: vi.fn(),
    setSelectedFile: vi.fn(),
    ...overrides,
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// ── Global test lifecycle ─────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks()
  mocks.readFile.mockReset()
  mocks.writeFile.mockReset()
  mocks.writeFileAtomic.mockReset()
  mocks.createDirectory.mockReset()
  mocks.listDirectory.mockReset()
  mocks.fileExists.mockReset()
  mocks.listen.mockReset()
  mocks.startProjectFileWatcher.mockReset()
  mocks.stopProjectFileWatcher.mockReset()
  mocks.rescanProjectFiles.mockReset()
  mocks.httpFetch.mockReset()
  mocks.invoke.mockReset()
  mocks.deleteSourceFiles.mockReset()
  mocks.cleanupDeletedWikiPages.mockReset()
  mocks.enqueueSourceIngest.mockReset()
  mocks.canonRerankLocal.mockReset()
  mocks.clearStore()
  mocks.eventHandlers.clear()
  mocks.setOptionalWikiStateNull(false)
  mocks.isTauri.mockReturnValue(false)
  mocks.setWikiState(makeWikiState())
  mocks.isNovelHostPortsRegistered.mockReturnValue(true)
  mocks.getNovelHostPorts.mockReturnValue({ wikiStore: { getState: () => ({ offlineMode: false }) } })
  mocks.resolveRuntimeLocalCliConfig.mockImplementation(async (cfg) => cfg)
  mocks.prefixDescriptorOverride.fn = null
  mocks.isIngestableSourcePath.mockReturnValue(true)
  mocks.removeProjectFromRegistry.mockResolvedValue([])
  mocks.purgeProjectConfig.mockResolvedValue(undefined)
  mocks.closeAllPooledMcpConnectors.mockResolvedValue(undefined)
  mocks.createDirectory.mockResolvedValue(undefined)
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.fileExists.mockResolvedValue(false)
  mocks.stopProjectFileWatcher.mockResolvedValue(undefined)
  mocks.probeEndpointReachability.mockResolvedValue({ reachable: true })
  mocks.guardedBrowserFetch.mockReturnValue(null)
  invalidateRerankCache()
  resetModelHealthRegistry()
  __clearMetricsBufferForTest()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// ═══════════════════════════════════════════════════════════════════════════
// 1. markdown-image-resolver.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: markdown-image-resolver.ts", () => {
  it("拒绝控制字符、空白、UNC/设备路径、非法协议、编码穿越、驱动器相对路径与 .. 穿越", () => {
    const projectPath = "C:/workspace/novel"
    // resolveSafeProjectImagePath 未覆盖拒绝分支 (L50, L53, L54, L55, L56, L60, L61)
    expect(resolveSafeProjectImagePath("img\u0007.png", projectPath)).toBeNull()
    expect(resolveSafeProjectImagePath("   ", projectPath)).toBeNull()
    expect(resolveSafeProjectImagePath("\\\\server\\share\\a.png", projectPath)).toBeNull()
    expect(resolveSafeProjectImagePath("//server/share/a.png", projectPath)).toBeNull()
    expect(resolveSafeProjectImagePath("file:///etc/passwd", projectPath)).toBeNull()
    expect(resolveSafeProjectImagePath("javascript:alert(1)", projectPath)).toBeNull()
    expect(resolveSafeProjectImagePath("media/%2e%2e/secret.png", projectPath)).toBeNull()
    expect(resolveSafeProjectImagePath("C:relative/img.png", projectPath)).toBeNull()
    expect(resolveSafeProjectImagePath("../escape.png", projectPath)).toBeNull()

    // resolveMarkdownImageSrc 空白字符串分支 (L86)
    expect(resolveMarkdownImageSrc("   ", projectPath)).toBe("")
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 2. llm-providers-google.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: llm-providers-google.ts", () => {
  it("覆盖 extractGoogleSseError / parseGoogleLine / extractGoogleUsage 的 preParsed、坏 JSON、跳过行与 cachedContentTokenCount 分支", () => {
    // extractGoogleSseError: preParsed (L16-17), skipped (L20-21 false), bad JSON (L21-25)
    expect(extractGoogleSseError("", { error: { code: 503, message: "service busy" } }, "error")).toContain("service busy")
    expect(extractGoogleSseError("data: [DONE]")).toBeNull()
    expect(extractGoogleSseError("data: {broken json")).toBeNull()

    // parseGoogleLine: preParsed (L37-38)
    expect(
      parseGoogleLine("", {
        candidates: [{ content: { parts: [{ thought: true, text: "plan" }, { text: "answer" }] } }],
      }),
    ).toBe("answer")

    // extractGoogleUsage: preParsed (L71-72), cached > 0 / cached === 0 均透出，缺省字段才省略
    expect(
      extractGoogleUsage("", {
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 10,
          cachedContentTokenCount: 80,
        },
      }),
    ).toEqual({ input: 200, output: 50, cachedInput: 80 })

    expect(
      extractGoogleUsage("", {
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 20,
          cachedContentTokenCount: 0,
        },
      }),
    ).toEqual({ input: 100, output: 20, cachedInput: 0 })

    expect(
      extractGoogleUsage("", {
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 20,
        },
      }),
    ).toEqual({ input: 100, output: 20 })
  })

  it("覆盖 buildGoogleBody 的空工具名、无 description/parameters、坏/非对象 tool args、非字符串/坏 JSON/缺名 tool 消息与空 parts 跳过", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: [{ type: "text", text: "sys" }, { type: "image", mediaType: "image/png", dataBase64: "AA==" }] },
      // 空 parts 数组且无 tool_calls → 触发 L202 continue
      { role: "user", content: [] },
      // assistant tool_calls: 非对象 JSON 数组 (L151) + 坏 JSON (L153-156)
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", function: { name: "arr_tool", arguments: "[1,2,3]" } },
          { id: "c2", function: { name: "bad_tool", arguments: "{not-json" } },
        ],
      },
      // tool 消息：ContentBlock[] 非字符串 (L172-173) + 缺少 name（通过 tool_call_id 反查为 arr_tool）
      {
        role: "tool",
        tool_call_id: "c1",
        content: [{ type: "text", text: "block-output" }],
      },
      // tool 消息：看似 JSON 对象但解析失败 → catch 回退纯文本
      {
        role: "tool",
        tool_call_id: "c2",
        name: "bad_tool",
        content: "{broken json}",
      },
      // 孤儿 tool_call_id 且无 name → 回退 "unknown"
      {
        role: "tool",
        tool_call_id: "orphan-call",
        content: "orphan-output",
      },
    ]

    const body = buildGoogleBody(messages, {
      tools: [
        // 缺少 function.name → L132 continue
        { type: "function", function: {} },
        null,
        // 仅有 name，省略 description (L136) 和 parameters (L137)
        { type: "function", function: { name: "bare_tool" } },
      ],
    })

    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    // 空 user 消息应被跳过，连续 3 条 tool 消息合并为单个 user 回合（共 model + user 2 条）
    expect(contents).toHaveLength(2)
    expect(contents[0].role).toBe("model")
    expect(contents[0].parts).toContainEqual({ functionCall: { name: "arr_tool", args: {} } })
    expect(contents[0].parts).toContainEqual({ functionCall: { name: "bad_tool", args: {} } })
    expect(contents[1]).toEqual({
      role: "user",
      parts: [
        { functionResponse: { name: "arr_tool", response: { result: "block-output" } } },
        { functionResponse: { name: "bad_tool", response: { result: "{broken json}" } } },
        { functionResponse: { name: "unknown", response: { result: "orphan-output" } } },
      ],
    })

    const tools = body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>
    expect(tools[0].functionDeclarations).toEqual([{ name: "bare_tool" }])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 3. llm-request-attempt.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: llm-request-attempt.ts", () => {
  it("覆盖 redactEndpointUrl 的空串、根路径与非法 URL 脱敏回退", () => {
    expect(redactEndpointUrl("   ")).toBe("")
    expect(redactEndpointUrl("https://api.example.com/")).toBe("https://api.example.com")
    expect(redactEndpointUrl("not-a-valid-url?api_key=secret#frag")).toBe("not-a-valid-url")
  })

  it("覆盖 sendRequestWithRetries 的 429 text() 读体失败、waitForRetry 返回 false 与 timeoutFired 透传", async () => {
    const baseDeps = () => {
      const idle = new AbortController()
      const slotHandle: SlotHandle = { release: null }
      return {
        url: "https://api.example.com/v1/chat/completions",
        timeoutFired: () => false,
        streamIdleSignal: idle.signal,
        httpTimeouts: { connectTimeoutMs: 5000, headerTimeoutMs: 5000, streamIdleMs: 5000 },
        slotHandle,
        capacityRetryDelaysMs: [10],
        networkRetryDelaysMs: [10],
        headerTimeoutErrorName: "HeaderTimeoutError",
        isCapacityLimitResponse: (status: number) => status === 429 || status === 503,
        combineAbortSignals,
        waitForRetry: vi.fn(async () => false),
        makeRequestCancelledError: () => new Error("cancelled"),
        makeNamedError: (name: string, message: string) => {
          const e = new Error(message)
          e.name = name
          return e
        },
        createUnreachableError: (message: string) => new Error(message),
      }
    }

    // 场景 1: 429 但流读体抛错 → L127 直接返回原 res
    const badTextStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("stream broke"))
      },
    })
    const badTextRes = new Response(badTextStream, { status: 429, statusText: "Too Many Requests" })
    mocks.httpFetch.mockResolvedValueOnce(badTextRes)
    const r1 = await sendRequestWithRetries(baseDeps(), { method: "POST" })
    expect(r1).toBe(badTextRes)

    // 场景 2: 503 容量受限，waitForRetry 返回 false → L137 返回 rebuilt()
    mocks.httpFetch.mockResolvedValueOnce(new Response("no_healthy_account", { status: 503, statusText: "Unavailable" }))
    const deps2 = baseDeps()
    const r2 = await sendRequestWithRetries(deps2, { method: "POST" })
    expect(r2.status).toBe(503)
    expect(await r2.text()).toBe("no_healthy_account")

    // 场景 3: httpFetch 抛网络错且 timeoutFired() 为 true → L143 直接抛出
    const netErr = new TypeError("Failed to fetch")
    mocks.httpFetch.mockRejectedValueOnce(netErr)
    const deps3 = { ...baseDeps(), timeoutFired: () => true }
    await expect(sendRequestWithRetries(deps3, { method: "POST" })).rejects.toThrow("Failed to fetch")
  })

  it("覆盖 fetchWithBrowserFallback 的无 browser fetch、带 capacityLimit（combinedSignal/signal）、幂等释放与 2xx 槽位移交", async () => {
    const onError = vi.fn()

    // 场景 1: guardedBrowserFetch === null → L200 返回 null
    mocks.guardedBrowserFetch.mockReturnValue(null)
    const rNull = await fetchWithBrowserFallback(
      {
        url: "https://api.example.com/v1/chat/completions",
        slotHandle: { release: null },
        onError,
        makeRequestCancelledError: () => new Error("cancelled"),
      },
      { method: "POST" },
    )
    expect(rNull).toBeNull()
    expect(onError).not.toHaveBeenCalled()

    // 场景 2: guardedBrowserFetch 存在 + capacityLimit + combinedSignal，2xx 移交槽位并测试幂等双释 (L203, L207, L214)
    const browserOk = new Response("ok", { status: 200 })
    const fakeBrowserFetch = vi.fn(async () => browserOk)
    mocks.guardedBrowserFetch.mockReturnValue(fakeBrowserFetch)
    const slotHandle: SlotHandle = { release: null }
    const combinedController = new AbortController()
    const rOk = await fetchWithBrowserFallback(
      {
        url: "https://api.example.com/v1/chat/completions",
        capacityLimit: 2,
        combinedSignal: combinedController.signal,
        slotHandle,
        onError,
        makeRequestCancelledError: () => new Error("cancelled"),
      },
      { method: "POST" },
    )
    expect(rOk).toBe(browserOk)
    expect(slotHandle.release).toBeTypeOf("function")
    // 连续两次调用 releaseOnce 触发 L207 if (released) return
    const releaseFn = slotHandle.release!
    releaseFn()
    releaseFn()

    // 场景 3: 无 combinedSignal 仅 signal + capacityLimit，响应非 2xx 触发错误回调并释放槽位
    const browserFail = new Response("bad gateway", { status: 502, statusText: "Bad Gateway" })
    mocks.guardedBrowserFetch.mockReturnValue(vi.fn(async () => browserFail))
    const sigController = new AbortController()
    const rFail = await fetchWithBrowserFallback(
      {
        url: "https://api.example.com/v1/chat/completions",
        capacityLimit: 1,
        signal: sigController.signal,
        slotHandle: { release: null },
        onError,
        makeRequestCancelledError: () => new Error("cancelled"),
      },
      { method: "POST" },
    )
    expect(rFail).toBeNull()
    expect(onError).toHaveBeenCalledTimes(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 4. llm-providers-openai.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: llm-providers-openai.ts", () => {
  it("覆盖 buildOpenAiCompatibleBody 的无 id/无 type tool_calls、custom anthropic/azure cache key 抑制与 muse-spark 无 effort 分支", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "lookup", arguments: "{}" } }],
      },
    ]

    // 1. tool_calls 缺 id & type + custom+anthropic_messages 不发 prompt_cache_key (L37, L38, L244)
    const anthropicCustom = makeBaseLlmConfig({
      provider: "custom",
      apiMode: "anthropic_messages",
      customEndpoint: "https://relay.example.com/v1/messages",
    })
    const body1 = buildOpenAiCompatibleBody(anthropicCustom, messages, { promptCacheKey: "cache-k1" })
    expect(body1.prompt_cache_key).toBeUndefined()
    const translated = body1.messages as Array<{ tool_calls?: Array<Record<string, unknown>> }>
    expect(translated[0].tool_calls).toEqual([
      { type: "function", function: { name: "lookup", arguments: "{}" } },
    ])

    // 2. custom + Azure endpoint 不发 prompt_cache_key (L245)
    const azureCustom = makeBaseLlmConfig({
      provider: "custom",
      apiMode: "chat_completions",
      customEndpoint: "https://my-res.openai.azure.com/openai/deployments/gpt4",
    })
    const body2 = buildOpenAiCompatibleBody(azureCustom, [{ role: "user", content: "hi" }], {
      promptCacheKey: "cache-k2",
    })
    expect(body2.prompt_cache_key).toBeUndefined()

    // 3. muse-spark 遇到非 auto/off 且 reasoningEffort 为 null 的 mode (L361 false 分支)
    const museCfg = makeBaseLlmConfig({ provider: "custom", model: "muse-spark-v1", customEndpoint: "https://relay.example.com/v1" })
    const customUnknownMode = { mode: "unknown_mode" as unknown as ReasoningConfig["mode"] }
    const body3 = buildOpenAiCompatibleBody(museCfg, [{ role: "user", content: "hi" }], {
      reasoning: customUnknownMode,
    })
    expect(body3.thinking).toEqual({ type: "enabled" })
    expect(body3.reasoning_effort).toBeUndefined()
  })

  it("覆盖 buildResponsesBody 的 toolChoice 回退、畸形 tools、以及 assistant/tool ContentBlock[] 输入", () => {
    const cfg = makeBaseLlmConfig({ provider: "openai", model: "gpt-4o" })
    const messages: ChatMessage[] = [
      // assistant 带 tool_calls 且 content 为 ContentBlock[]（含 text + image → L133）
      {
        role: "assistant",
        content: [
          { type: "text", text: "calling tool" },
          { type: "image", mediaType: "image/png", dataBase64: "AA==" },
        ],
        tool_calls: [{ id: "call-1", function: { name: "search", arguments: '{"q":"a"}' } }],
      },
      // tool 结果且 content 为 ContentBlock[]（含 text + image → L158）
      {
        role: "tool",
        tool_call_id: "call-1",
        content: [
          { type: "text", text: "tool-text" },
          { type: "image", mediaType: "image/jpeg", dataBase64: "BB==" },
        ],
      },
    ]

    const body = buildResponsesBody(cfg, messages, {
      tools: [
        null, // L102 非对象透传
        { type: "web_search" }, // L104 非 function 工具透传
        { type: "function", function: {} }, // L108 无 name + L110 无 parameters 兜底
      ],
      // L81 false -> L84 原样透传无有效 function.name 的对象
      toolChoice: { type: "function", function: {} },
    })

    expect(body.tool_choice).toEqual({ type: "function", function: {} })
    expect(body.tools).toEqual([
      null,
      { type: "web_search" },
      { type: "function", parameters: { type: "object", properties: {} } },
    ])
    expect(body.input).toEqual([
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "calling tool" }] },
      { type: "function_call", call_id: "call-1", name: "search", arguments: '{"q":"a"}' },
      { type: "function_call_output", call_id: "call-1", output: "tool-text" },
    ])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 5. llm-stream-parsers.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: llm-stream-parsers.ts", () => {
  it("覆盖 extractSseErrorEvent 空数组 error 事件、纯空白 error、数组型 error 与仅含缓存单侧字段的 extractOpenAiUsage", () => {
    // 空数组 + error event (L124)
    expect(extractSseErrorEvent([], "error")).toBe("SSE stream error (error)")
    // error 为纯空白字符串 (L74 false, L144 false)
    expect(extractSseErrorEvent({ error: "   " })).toBeNull()
    // error 为数组（非 string 非 plain object → L148 false）
    expect(extractSseErrorEvent({ error: ["ignored"] })).toBeNull()
    // error 为 boolean true（非 string 非 object → L148 false）
    expect(extractSseErrorEvent({ error: true })).toBeNull()

    // extractOpenAiUsage: 仅有 prompt_cache_hit_tokens 或仅有 prompt_cache_miss_tokens (L477 两侧 ??)
    expect(extractOpenAiUsage('data: {"usage":{"prompt_cache_hit_tokens":120,"completion_tokens":30}}')).toEqual({
      input: 120,
      output: 30,
      cachedInput: 120,
    })
    expect(extractOpenAiUsage('data: {"usage":{"prompt_cache_miss_tokens":45,"output_tokens":15}}')).toEqual({
      input: 45,
      output: 15,
    })
  })

  it("覆盖 JSON.parse 抛非 Error 时的 bad_json / 裸 JSON / parseOpenAiLine 以及 readSseByteStream 默认 onCancelError(Error)", async () => {
    const tracker = createSseStreamTracker()

    // L254: data: 行 JSON.parse 抛非 Error 字符串
    vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw "non-error-data-parse"
    })
    const out1 = consumeSseStreamLine(tracker, "data: {bad}")
    expect(out1.kind).toBe("bad_json")
    expect(tracker.lastBadJsonError).toBe("non-error-data-parse")

    // L272: 裸 JSON 行 JSON.parse 抛非 Error 字符串
    vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw "non-error-raw-parse"
    })
    const out2 = consumeSseStreamLine(tracker, "{raw-bad}")
    expect(out2.kind).toBe("ignore")

    // L385: resolveParsedPayload 遇到非 Error 异常
    vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw "non-error-openai-line"
    })
    expect(parseOpenAiLine("data: {bad}")).toBeNull()

    // L334: readSseByteStream 触发 stream_error 且无 onCancelError 时 reader.cancel() reject Error
    const stream = makeSseStream(['data: {"error":{"message":"upstream boom"}}\n\n'], () =>
      Promise.reject(new Error("cancel exploded")),
    )
    const reader = stream.getReader()
    const res = await readSseByteStream({
      reader,
      decoder: new TextDecoder(),
      onData: () => false,
    })
    expect(res.kind).toBe("stream_error")
    if (res.kind === "stream_error") {
      expect(res.error.message).toContain("upstream boom")
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 6. rerank.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: rerank.ts", () => {
  const candidates: RerankCandidate[] = [
    { id: "c1", title: "Alpha", snippet: "first" },
    { id: "c2", title: "Beta", snippet: "second" },
    { id: "c3", title: "Gamma", snippet: "third" },
  ]

  it("覆盖本地 Rust 重排的空/重复/未知 id 跳过与未覆盖候选补齐、localModelPath 自动触发与缓存容量淘汰(>=50)", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.canonRerankLocal.mockResolvedValue({
      ordered_ids: ["", "c2", "c2", "ghost-id"],
      items: [
        { id: "c2", scored: true, score: 0.95 },
        { id: "c1", scored: false, score: null },
      ],
      partial: false,
      scored_count: 1,
    })

    // 1. 通过 localModelPath 触发 wantsLocalRust (L380)，并触发 L211 / L213 / L218-219
    const metaSpy = vi.fn()
    const res = await rerankCandidatesWithMeta("find beta", candidates, {
      llmConfig: makeBaseLlmConfig(),
      rerankConfig: makeBaseRerankConfig({ recipe: "default" }),
      localModelPath: "/models/reranker.gguf",
      onResultMeta: metaSpy,
    })
    expect(res.provider).toBe("local_lexical")
    expect(res.candidates.map((c) => c.id)).toEqual(["c2", "c1", "c3"])
    expect(metaSpy).toHaveBeenCalledWith(expect.objectContaining({ provider: "local_lexical", scoredCount: 1 }))

    // 2. 填满 51 条缓存条目以覆盖 writeCacheEntry 淘汰最旧 key (L160)
    for (let i = 0; i < 51; i += 1) {
      await rerankCandidatesWithMeta(`cache-fill-q-${i}`, candidates, {
        llmConfig: makeBaseLlmConfig(),
        rerankConfig: makeBaseRerankConfig({ recipe: "local" }),
      })
    }
    expect(mocks.canonRerankLocal).toHaveBeenCalledTimes(52)
  })

  it("覆盖 store 为空、非 Tauri 下 useLocalRustRerank=true 且 rerankConfig.enabled=false 命中 resolveRerankModel 早退", async () => {
    // 1. getOptionalWikiState() === null 且未传 rerankConfig → 命中 L368(?? null) / L386(?? 0) / L404(?? length) / L442(rerankConfig ? ... : null)
    mocks.setOptionalWikiStateNull(true)
    mocks.isTauri.mockReturnValue(false)
    const fallbackNoStore = await rerankCandidatesWithMeta("q-no-store", candidates, {
      llmConfig: makeBaseLlmConfig(),
    })
    expect(fallbackNoStore.provider).toBe("rrf_fallback")
    expect(fallbackNoStore.candidates.map((c) => c.id)).toEqual(["c1", "c2", "c3"])

    // 2. 非 Tauri + useLocalRustRerank: true + rerankConfig.enabled: false → 绕过 L372 并命中 L83 resolveRerankModel 返回 null
    mocks.setOptionalWikiStateNull(false)
    const fallbackDisabled = await rerankCandidatesWithMeta("q-disabled", candidates, {
      useLocalRustRerank: true,
      offlineMode: false,
      llmConfig: makeBaseLlmConfig(),
      rerankConfig: makeBaseRerankConfig({ enabled: false }),
    })
    expect(fallbackDisabled.provider).toBe("rrf_fallback")
    expect(fallbackDisabled.degraded).toBeUndefined()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 7. embedding.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: embedding.ts", () => {
  it("覆盖 Google 无 apiKey 头、DashScope 带 dimension 参数、hostPorts 未注册/无 wikiStore、429 退避前已 abort", async () => {
    // 1. Google adapter 无 apiKey (L106 false) + hostPorts 未注册 (L287 false)
    mocks.isNovelHostPortsRegistered.mockReturnValue(false)
    mocks.httpFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ embedding: { values: [0.1, 0.2] } }), { status: 200 }),
    )
    const gVec = await fetchEmbedding("hello google", {
      enabled: true,
      endpoint: "https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent",
      apiKey: "",
      model: "text-embedding-004",
    })
    expect(gVec).toEqual([0.1, 0.2])
    const gInit = mocks.httpFetch.mock.calls[0]?.[1]
    expect((gInit?.headers as Record<string, string>)["x-goog-api-key"]).toBeUndefined()

    // 2. DashScope 带 outputDimensionality (L434-435) + hostPorts 已注册但无 wikiStore (L287 ??)
    mocks.isNovelHostPortsRegistered.mockReturnValue(true)
    mocks.getNovelHostPorts.mockReturnValue({})
    mocks.httpFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ output: { embeddings: [{ embedding: [0.3, 0.4] }] } }), { status: 200 }),
    )
    const dVec = await fetchEmbedding("hello dash", {
      enabled: true,
      endpoint: "https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding/text-embedding",
      apiKey: "ds-key",
      model: "text-embedding-v3",
      outputDimensionality: 512,
    })
    expect(dVec).toHaveLength(2)
    const dBody = JSON.parse(String(mocks.httpFetch.mock.calls[1]?.[1]?.body)) as {
      parameters?: { dimension?: number }
    }
    expect(dBody.parameters?.dimension).toBe(512)

    // 3. 429 响应返回期间 signal 被中止，进入 waitForEmbeddingRetry 时立即命中 L233
    const ac = new AbortController()
    mocks.httpFetch.mockImplementationOnce(async () => {
      ac.abort()
      return new Response("rate limit", { status: 429, headers: { "Retry-After": "1" } })
    })
    const abortedVec = await fetchEmbedding("retry abort", makeBaseEmbeddingConfig(), 2, undefined, {
      signal: ac.signal,
    })
    expect(abortedVec).toBeNull()

    // 4. oversize 400 折半重试（transientDelayMs === null → L394 false 分支）后二次成功
    mocks.httpFetch
      .mockResolvedValueOnce(new Response("maximum context length exceeded", { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ embedding: [0.6, 0.4] }] }), { status: 200 }))
    const halvedVec = await fetchEmbedding("x".repeat(400), makeBaseEmbeddingConfig(), 2)
    expect(halvedVec).toEqual([0.6, 0.4])
  })

  it("覆盖 embedPage 早退 pendingErrors undefined、listExpectedVectorPageIds 双目录失败、vectorReconcilePages 缺省参数与 searchByEmbedding offlineMode", async () => {
    // 1. embedPage 遇到无 endpoint 早退 → fetchEmbedding 不回调 onError → L785 pendingErrors[i] === undefined
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    await embedPage("/proj", "p1", "Title", "Some paragraph content for chunking.", makeBaseEmbeddingConfig({ endpoint: "" }))

    // 2. listExpectedVectorPageIds: wiki/ 与 QM/ 均抛错 → L893 catch
    mocks.listDirectory.mockRejectedValue(new Error("dir missing"))
    await expect(listExpectedVectorPageIds("/proj")).resolves.toEqual([])

    // 3. vectorReconcilePages 不传 options → L922 false 分支
    mocks.invoke.mockResolvedValueOnce({
      deleted_pages: [],
      missing_pages: [],
      unchanged_pages: [],
      failed_pages: [],
      drifted: 0,
      pending_consumed: 0,
      skipped: false,
    })
    await vectorReconcilePages("/proj", ["p1"])
    expect(mocks.invoke).toHaveBeenCalledWith("vector_reconcile_pages", {
      projectPath: "/proj",
      expectedPageIds: ["p1"],
    })

    // 4. searchByEmbedding 显式传入 offlineMode: false (L1099 true 分支)
    mocks.httpFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ embedding: [0.5, 0.5] }] }), { status: 200 }),
    )
    mocks.invoke.mockResolvedValueOnce([])
    const results = await searchByEmbedding("/proj", "query", makeBaseEmbeddingConfig(), 5, { offlineMode: false })
    expect(results).toEqual([])

    // 5. removePageEmbedding 指纹索引保存失败 → L1173 catch
    mocks.invoke.mockResolvedValueOnce(undefined)
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    vi.spyOn(ChunkFingerprintIndex.prototype, "save").mockRejectedValueOnce(new Error("disk readonly"))
    await expect(removePageEmbedding("/proj", "p1")).resolves.toBeUndefined()
  })

  it("覆盖 embedAllPages 循环前已中止(L1002)以及 25 页触发批次指纹落盘(L1026-1030)", async () => {
    // 1. listDirectory 返回时中止 signal（绕过 L981 入口检查，精确命中循环开头 L1002）
    const ac = new AbortController()
    mocks.listDirectory.mockImplementationOnce(async () => {
      ac.abort()
      return [{ name: "p1.md", path: "/proj/wiki/p1.md", is_dir: false }]
    })
    const abortedDone = await embedAllPages("/proj", makeBaseEmbeddingConfig(), undefined, { signal: ac.signal })
    expect(abortedDone).toBe(0)

    // 2. 25 个页面全部成功 → 触发 FINGERPRINT_BATCH_FLUSH_EVERY=25 批次落盘 (L1026-1030)
    const nodes: FileNode[] = Array.from({ length: 25 }, (_, i) => ({
      name: `page-${i}.md`,
      path: `/proj/wiki/page-${i}.md`,
      is_dir: false,
    }))
    mocks.listDirectory.mockResolvedValueOnce(nodes)
    mocks.readFile.mockImplementation(async (p) => {
      if (p.includes("chunk-fingerprints.json")) throw new Error("ENOENT")
      return `---\ntitle: Title ${p}\n---\nUnique body content for ${p}`
    })
    mocks.httpFetch.mockImplementation(async () =>
      new Response(JSON.stringify({ data: [{ embedding: [0.25, 0.75] }] }), { status: 200 }),
    )
    mocks.invoke.mockResolvedValue({
      upserted_pages: [],
      deleted_pages: [],
      unchanged_pages: [],
      failed_pages: [],
      drifted: 0,
      pending_consumed: 0,
      skipped: false,
    })

    const count = await embedAllPages("/proj", makeBaseEmbeddingConfig())
    expect(count).toBe(25)
    expect(mocks.writeFileAtomic).toHaveBeenCalled()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 8. project-file-sync.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: project-file-sync.ts", () => {
  it("覆盖 startProjectFileSync 的竞态取消、异常清理、tasks 数组/非数组分支与 stopProjectFileWatcher 失败兜底", async () => {
    const proj = makeProject("p-sync", "/ws/p-sync")
    mocks.setWikiState(makeWikiState({ project: proj }))

    // 场景 1: 第一个 listen 挂起期间项目切走 → L83 releaseLocalListeners
    const dListen1 = createDeferred<() => void>()
    const listen1Called = createDeferred<void>()
    mocks.listen.mockImplementationOnce(() => {
      listen1Called.resolve()
      return dListen1.promise
    })
    const p1 = startProjectFileSync(proj)
    await listen1Called.promise
    mocks.setWikiState(makeWikiState({ project: makeProject("other", "/ws/other") }))
    const unlisten1 = vi.fn()
    dListen1.resolve(unlisten1)
    await p1
    expect(unlisten1).toHaveBeenCalledTimes(1)

    // 场景 2: 第二个 listen 挂起期间项目切走 → L93 releaseLocalListeners
    mocks.setWikiState(makeWikiState({ project: proj }))
    const unlistenA = vi.fn()
    const unlistenB = vi.fn()
    const dListen2 = createDeferred<() => void>()
    const listen2Called = createDeferred<void>()
    mocks.listen.mockResolvedValueOnce(unlistenA).mockImplementationOnce(() => {
      listen2Called.resolve()
      return dListen2.promise
    })
    const p2 = startProjectFileSync(proj)
    await listen2Called.promise
    mocks.setWikiState(makeWikiState({ project: null }))
    dListen2.resolve(unlistenB)
    await p2
    expect(unlistenA).toHaveBeenCalledTimes(1)
    expect(unlistenB).toHaveBeenCalledTimes(1)

    // 场景 3: startProjectFileWatcher 挂起期间项目置空 + stopProjectFileWatcher 抛错 → L102/L105/L107
    mocks.setWikiState(makeWikiState({ project: proj }))
    const unlistenC = vi.fn()
    const unlistenD = vi.fn()
    const dWatch = createDeferred<FileChangeQueue>()
    const watchCalled = createDeferred<void>()
    mocks.listen.mockResolvedValueOnce(unlistenC).mockResolvedValueOnce(unlistenD)
    mocks.startProjectFileWatcher.mockImplementationOnce(() => {
      watchCalled.resolve()
      return dWatch.promise
    })
    mocks.stopProjectFileWatcher.mockRejectedValueOnce(new Error("stale stop")).mockRejectedValueOnce(new Error("race stop fail"))
    const p3 = startProjectFileSync(proj)
    await watchCalled.promise
    mocks.setWikiState(makeWikiState({ project: null }))
    dWatch.resolve({ version: 1, tasks: [] })
    await p3
    expect(unlistenC).toHaveBeenCalled()
    expect(unlistenD).toHaveBeenCalled()

    // 场景 3b: startProjectFileWatcher 挂起期间被新启动抢占（seq !== startSeq 且 currentProject 仍在）→ L105 false 分支
    mocks.setWikiState(makeWikiState({ project: proj }))
    mocks.stopProjectFileWatcher.mockResolvedValue(undefined)
    const dWatchRace = createDeferred<FileChangeQueue>()
    const watchRaceCalled = createDeferred<void>()
    mocks.listen.mockResolvedValue(() => {})
    mocks.startProjectFileWatcher
      .mockImplementationOnce(() => {
        watchRaceCalled.resolve()
        return dWatchRace.promise
      })
      .mockResolvedValueOnce({ version: 1, tasks: [] })
    const p3bOld = startProjectFileSync(proj)
    await watchRaceCalled.promise
    const p3bNew = startProjectFileSync(proj)
    await p3bNew
    dWatchRace.resolve({ version: 1, tasks: [] })
    await p3bOld

    // 场景 4: startProjectFileWatcher 抛错且仍是当前 seq → L114-118；以及 listen 抛错前被抢占 → L115/L118 false
    mocks.setWikiState(makeWikiState({ project: proj }))
    mocks.stopProjectFileWatcher.mockResolvedValue(undefined)
    mocks.listen.mockResolvedValueOnce(() => {}).mockResolvedValueOnce(() => {})
    mocks.startProjectFileWatcher.mockRejectedValueOnce(new Error("watcher failed"))
    await expect(startProjectFileSync(proj)).rejects.toThrow("watcher failed")
    expect(mocks.fileSyncState.setLastError).toHaveBeenCalledWith("Error: watcher failed")
    expect(mocks.fileSyncState.setRunning).toHaveBeenLastCalledWith(false)

    const dListenErr = createDeferred<() => void>()
    const listenErrCalled = createDeferred<void>()
    mocks.listen.mockImplementationOnce(() => {
      listenErrCalled.resolve()
      return dListenErr.promise
    })
    const pErrStale = startProjectFileSync(proj)
    await listenErrCalled.promise
    await stopProjectFileSync()
    dListenErr.reject(new Error("stale listen error"))
    await expect(pErrStale).rejects.toThrow("stale listen error")

    // 场景 5: 正常启动，queue.tasks 分别覆盖数组与非数组 (L112)
    mocks.listen.mockImplementation(async (eventName, cb) => {
      mocks.eventHandlers.set(eventName, cb)
      return () => {}
    })
    mocks.startProjectFileWatcher.mockResolvedValueOnce({ version: 1, tasks: [makeFileTask({ projectId: proj.id })] })
    await startProjectFileSync(proj)
    expect(mocks.fileSyncState.setTasks).toHaveBeenLastCalledWith([expect.objectContaining({ id: "t-1" })])

    mocks.startProjectFileWatcher.mockResolvedValueOnce({ version: 1, tasks: null as unknown as FileChangeTask[] })
    await startProjectFileSync(proj)
    expect(mocks.fileSyncState.setTasks).toHaveBeenLastCalledWith([])

    await stopProjectFileSync()
  })

  it("覆盖 scheduleRefresh 合并防抖、定时器到期项目为空、processBatch 级联清理/自动入队与 refreshTree 全路径", async () => {
    vi.useFakeTimers()
    const proj = makeProject("p-batch", "/ws/p-batch")
    const state = makeWikiState({
      project: proj,
      selectedFile: "/ws/p-batch/QM/alpha.md",
      fileContent: "",
    })
    mocks.setWikiState(state)
    mocks.listen.mockImplementation(async (eventName, cb) => {
      mocks.eventHandlers.set(eventName, cb)
      return () => {}
    })
    mocks.startProjectFileWatcher.mockResolvedValue({ version: 1, tasks: [] })
    const watchAutoIngest: SourceWatchConfig = {
      ...DEFAULT_SOURCE_WATCH_CONFIG,
      enabled: true,
      autoIngest: true,
      excludeGlobs: ["**/*.ignored"],
    }
    const watchNoAuto: SourceWatchConfig = {
      ...DEFAULT_SOURCE_WATCH_CONFIG,
      enabled: true,
      autoIngest: false,
    }
    await startProjectFileSync(proj, watchAutoIngest)

    const onQueue = mocks.eventHandlers.get("file-sync://queue-updated")!
    const onChanged = mocks.eventHandlers.get("file-sync://changed")!

    // 0. queue-updated / changed 收到非数组 tasks → 命中 L81 / L91 false 分支
    onQueue({ payload: { projectId: proj.id, tasks: null as unknown as FileChangeTask[] } })
    expect(mocks.fileSyncState.setTasks).toHaveBeenLastCalledWith([])
    onChanged({ payload: { projectId: proj.id, tasks: null as unknown as FileChangeTask[] } })

    // 1. 连续触发两次 changed：空数组 + modified 任务 → 命中 L150 / L160 防抖复用
    // 且在 timer 到期前将 project 置空 → 命中 L164 早退
    onChanged({ payload: { projectId: proj.id, tasks: [] } })
    onChanged({
      payload: {
        projectId: proj.id,
        tasks: [makeFileTask({ projectId: proj.id, path: "wiki/alpha.md", kind: "modified" })],
      },
    })
    state.project = null
    await vi.advanceTimersByTimeAsync(260)
    expect(mocks.listDirectory).not.toHaveBeenCalled()

    // 1b. 仅 modified 任务且 bumpDataVersion 抛错 → 命中 L172 false + L176-177 scheduled processBatch catch
    state.project = proj
    state.bumpDataVersion.mockImplementationOnce(() => {
      throw new Error("bump boom")
    })
    onChanged({
      payload: {
        projectId: proj.id,
        tasks: [makeFileTask({ projectId: proj.id, path: "wiki/only-mod.md", kind: "modified" })],
      },
    })
    await vi.advanceTimersByTimeAsync(260)

    // 2. 恢复 project 并触发完整 batch（含 deleted 各类路径 + created raw/non-raw/excluded + selectedFile 匹配）
    state.project = proj
    mocks.deleteSourceFiles.mockResolvedValueOnce({ deletedWikiPaths: ["wiki/raw-doc.md"] })
    mocks.cleanupDeletedWikiPages.mockResolvedValueOnce(undefined)
    mocks.enqueueSourceIngest.mockResolvedValueOnce(undefined)
    mocks.listDirectory.mockResolvedValueOnce([{ name: "QM", path: "/ws/p-batch/QM", is_dir: true, children: [] }])
    mocks.readFile.mockResolvedValueOnce("# updated alpha")

    onChanged({
      payload: {
        projectId: proj.id,
        tasks: [
          makeFileTask({ id: "d1", projectId: proj.id, path: "raw/sources/.cache/tmp.md", kind: "deleted" }),
          makeFileTask({ id: "d2", projectId: proj.id, path: "raw/sources/raw-doc.md", kind: "deleted" }),
          makeFileTask({ id: "d3", projectId: proj.id, path: "wiki/raw-doc.md", kind: "deleted" }),
          makeFileTask({ id: "d4", projectId: proj.id, path: "QM/extra.md", kind: "deleted" }),
          makeFileTask({ id: "d5", projectId: proj.id, path: "wiki/index.md", kind: "deleted" }),
          makeFileTask({ id: "d6", projectId: proj.id, path: "notes/plain.txt", kind: "deleted" }),
          makeFileTask({ id: "c1", projectId: proj.id, path: "raw/sources/new.md", kind: "created" }),
          makeFileTask({ id: "c2", projectId: proj.id, path: "wiki/alpha.md", kind: "modified" }),
          makeFileTask({ id: "c3", projectId: proj.id, path: "raw/sources/skip.ignored", kind: "created" }),
        ],
      },
    })
    await vi.advanceTimersByTimeAsync(260)
    expect(mocks.deleteSourceFiles).toHaveBeenCalledTimes(1)
    expect(mocks.cleanupDeletedWikiPages).toHaveBeenCalledWith("/ws/p-batch", ["QM/extra.md"])
    expect(mocks.enqueueSourceIngest).toHaveBeenCalledTimes(1)
    expect(state.setFileTree).toHaveBeenCalledTimes(1)
    expect(state.setFileContent).toHaveBeenCalledWith("# updated alpha")

    // 3. rescanProjectFileSync：覆盖全 modified (needsTreeRefresh=false)、未保存内容保护、非 ENOENT 错误、ENOENT 保底/清空与项目切换早退
    // 3a. 全 modified + 相同相对路径直接匹配 (L329 true) + 有未保存内容 (L223 true)
    state.selectedFile = "QM/alpha.md" // 不带 projectPath 前缀 → L215 false
    state.fileContent = "unsaved edits"
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [makeFileTask({ projectId: proj.id, path: "QM/alpha.md", kind: "modified" })],
    })
    mocks.readFile.mockResolvedValueOnce("disk content")
    await rescanProjectFileSync(proj, watchNoAuto)
    expect(state.setFileContent).toHaveBeenCalledTimes(1) // 未覆盖未保存内容

    // 3b. readFile 抛非 ENOENT 错误 (L233 true)
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [makeFileTask({ projectId: proj.id, path: "QM/alpha.md", kind: "modified" })],
    })
    mocks.readFile.mockRejectedValueOnce(new Error("EACCES denied"))
    await rescanProjectFileSync(proj, watchNoAuto)

    // 3c. readFile 抛 ENOENT 且有未保存内容 (L238 true)
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [makeFileTask({ projectId: proj.id, path: "QM/alpha.md", kind: "modified" })],
    })
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: missing"))
    await rescanProjectFileSync(proj, watchNoAuto)
    expect(state.setSelectedFile).not.toHaveBeenCalled()

    // 3d. readFile 抛 ENOENT 且无未保存内容 (L238 false → 清空选中)
    state.fileContent = ""
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [makeFileTask({ projectId: proj.id, path: "QM/alpha.md", kind: "modified" })],
    })
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: missing"))
    await rescanProjectFileSync(proj, watchNoAuto)
    expect(state.setSelectedFile).toHaveBeenCalledWith(null)

    // 3e. readFile 期间项目切换 (L221 true) & ENOENT 期间项目切换 (L237 true) & listDirectory 期间项目切换 (L203 true)
    state.selectedFile = "/ws/p-batch/QM/alpha.md"
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [makeFileTask({ projectId: proj.id, path: "QM/alpha.md", kind: "modified" })],
    })
    mocks.readFile.mockImplementationOnce(async () => {
      state.project = makeProject("other-2", "/ws/other-2")
      return "late"
    })
    await rescanProjectFileSync(proj, watchNoAuto)

    state.project = proj
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [makeFileTask({ projectId: proj.id, path: "QM/alpha.md", kind: "modified" })],
    })
    mocks.readFile.mockImplementationOnce(async () => {
      state.project = makeProject("other-3", "/ws/other-3")
      throw new Error("ENOENT: missing")
    })
    await rescanProjectFileSync(proj, watchNoAuto)

    state.project = proj
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [],
    })
    mocks.listDirectory.mockImplementationOnce(async () => {
      state.project = makeProject("other-4", "/ws/other-4")
      return []
    })
    await rescanProjectFileSync(proj, watchNoAuto)

    // 3f. listDirectory 失败期间项目切换 (L209 true)
    state.project = proj
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [],
    })
    mocks.listDirectory.mockImplementationOnce(async () => {
      state.project = makeProject("other-5", "/ws/other-5")
      throw new Error("list fail")
    })
    await rescanProjectFileSync(proj, watchNoAuto)

    // 3g. deleted wiki 页全部已在 deletedSlugs 中 → wikiToClean 为空 (L294 false) + autoIngest 全部被过滤 (L260 true)
    state.project = proj
    state.selectedFile = null // L213 true
    mocks.deleteSourceFiles.mockResolvedValueOnce({ deletedWikiPaths: ["wiki/only.md"] })
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [
        makeFileTask({ id: "d-only-1", projectId: proj.id, path: "raw/sources/only.md", kind: "deleted" }),
        makeFileTask({ id: "d-only-2", projectId: proj.id, path: "wiki/only.md", kind: "deleted" }),
        makeFileTask({ id: "c-skip", projectId: proj.id, path: "wiki/not-raw.md", kind: "created" }),
      ],
    })
    mocks.listDirectory.mockResolvedValueOnce([])
    await rescanProjectFileSync(proj, watchAutoIngest)

    // 3h. rescan 返回非数组 tasks/changedTasks (L136/L139 false) + 各级联清理/入队 reject 非 Error 字符串 (L264/L290/L296) + refreshTree 入口项目已切换 (L199)
    state.project = proj
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: null as unknown as FileChangeTask[] },
      changedTasks: null as unknown as FileChangeTask[],
    })
    mocks.listDirectory.mockResolvedValueOnce([])
    await rescanProjectFileSync(proj, watchNoAuto)

    mocks.deleteSourceFiles.mockRejectedValueOnce("raw-del-str")
    mocks.cleanupDeletedWikiPages.mockRejectedValueOnce("wiki-del-str")
    mocks.enqueueSourceIngest.mockImplementationOnce(async () => {
      state.project = makeProject("switched-before-refresh", "/ws/switched")
      throw "ingest-str"
    })
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { version: 1, tasks: [] },
      changedTasks: [
        makeFileTask({ id: "de-1", projectId: proj.id, path: "raw/sources/e1.md", kind: "deleted" }),
        makeFileTask({ id: "de-2", projectId: proj.id, path: "wiki/e2.md", kind: "deleted" }),
        makeFileTask({ id: "ce-1", projectId: proj.id, path: "raw/sources/e3.md", kind: "created" }),
      ],
    })
    await rescanProjectFileSync(proj, watchAutoIngest)

    await stopProjectFileSync()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 9. project-store.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: project-store.ts", () => {
  it("覆盖 removeFromRecentProjects 的空 path 脏条目与无 id 的 last/registry 条目", async () => {
    await mocks.store.set(RECENT_PROJECTS_KEY, [
      { id: "p-empty", name: "Broken", path: "" },
      { id: "p-target", name: "Target", path: "/ws/target" },
    ])
    await mocks.store.set(LAST_PROJECT_KEY, { id: "", name: "LastNoId", path: "/ws/target" })
    mocks.removeProjectFromRegistry.mockResolvedValueOnce([{ id: "", path: "/ws/target" }])

    await removeFromRecentProjects("/ws/target")
    expect(mocks.store.delete).toHaveBeenCalledWith(LAST_PROJECT_KEY)
    expect(mocks.purgeProjectConfig).toHaveBeenCalledWith({
      projectPath: "/ws/target",
      projectIds: ["p-target"],
    })
  })

  it("覆盖 loadSourceWatchConfig / saveNovelConfig / loadNovelConfig 的写盘/建目录失败与 preWriteGateMode=block", async () => {
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    const sw = await loadSourceWatchConfig("p1", "/ws/p1")
    expect(sw.enabled).toBe(true)

    // saveNovelConfig: createDirectory reject → L602 .catch
    mocks.createDirectory.mockRejectedValueOnce(new Error("mkdir denied"))
    mocks.writeFileAtomic.mockResolvedValueOnce(undefined)
    await saveNovelConfig(DEFAULT_NOVEL_CONFIG, "p1", "/ws/p1")

    // loadNovelConfig: 磁盘存在 preWriteGateMode: "block" (L1048 true)
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({ ...DEFAULT_NOVEL_CONFIG, preWriteGateMode: "block" }))
    const loadedBlock = await loadNovelConfig("p1", "/ws/p1")
    expect(loadedBlock?.preWriteGateMode).toBe("block")

    // loadNovelConfig: 磁盘不存在，回退全局配置但迁移写盘失败 → L643 catch
    mocks.fileExists.mockResolvedValueOnce(false)
    await mocks.store.set("novelConfig", { ...DEFAULT_NOVEL_CONFIG, preWriteGateMode: "warn" } as NovelConfig)
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("readonly fs"))
    const loadedFallback = await loadNovelConfig("p2", "/ws/p2")
    expect(loadedFallback?.preWriteGateMode).toBe("warn")
  })

  it("覆盖 rerank 密钥迁移剥离失败、全局密钥回退、recipe 合法/非法归一化、migratePlaintextApiKeys 空条目/无变更与 saveMcpConfig 成功/失败", async () => {
    // 1. saveRerankConfig: createDirectory 失败 (L674 catch)
    mocks.createDirectory.mockRejectedValueOnce(new Error("mkdir rerank fail"))
    mocks.writeFileAtomic.mockResolvedValueOnce(undefined)
    await saveRerankConfig(makeBaseRerankConfig({ apiKey: "rk-1", recipe: "local" }), "p-r1", "/ws/r1")

    // 2. loadRerankConfig: 磁盘旧文件含空 apiKey（hasLegacySecretKey=true, legacyFileKey=undefined → L717 false）
    //    且 strip write 抛错 (L745 catch) + 合法 recipe "local" (L1135 true)
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({ enabled: true, apiKey: "", recipe: "local" }))
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("strip write fail"))
    const rLocal = await loadRerankConfig("p-r1", "/ws/r1")
    expect(rLocal?.recipe).toBe("local")

    // 3. loadRerankConfig: 磁盘不存在，project store 无 apiKey → 回退 globalSecret (L821 true)
    //    + 非法 recipe 回退 "default" (L1135 false) + 迁移写盘失败 (L832 catch)
    mocks.clearStore()
    await saveRerankConfig(makeBaseRerankConfig({ apiKey: "global-secret-key" }))
    await mocks.store.set(PROJECT_RERANK_CONFIG_KEY, {
      "p-r2": { ...makeBaseRerankConfig({ apiKey: "" }), recipe: "not-a-recipe" as unknown as RerankConfig["recipe"] },
    })
    mocks.fileExists.mockResolvedValueOnce(false)
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("migration write fail"))
    const rFallback = await loadRerankConfig("p-r2", "/ws/r2")
    expect(rFallback?.apiKey).toBe("global-secret-key")
    expect(rFallback?.recipe).toBe("default")

    // 4. migratePlaintextApiKeys: rawProjectReranks 含空条目 (L890) 与已加密条目 (L892 false, L897 false)
    mocks.clearStore()
    const sealedEntry = await sealApiKeysInObject(makeBaseRerankConfig({ apiKey: "already-sealed" }), `${PROJECT_RERANK_CONFIG_KEY}.p-ok`)
    await mocks.store.set(PROJECT_RERANK_CONFIG_KEY, {
      "p-null": null as unknown as RerankConfig,
      "p-ok": sealedEntry,
    })
    mocks.store.set.mockClear()
    await migratePlaintextApiKeys()
    expect(mocks.store.set).not.toHaveBeenCalledWith(PROJECT_RERANK_CONFIG_KEY, expect.anything())

    // 5. saveMcpConfig: 覆盖动态 import 后 closeAllPooledMcpConnectors 成功 (L1145) 与失败 (L1146-1150)
    mocks.closeAllPooledMcpConnectors.mockResolvedValueOnce(undefined)
    await saveMcpConfig({ servers: [] }, "/ws/mcp")
    await new Promise((r) => setTimeout(r, 10))
    expect(mocks.closeAllPooledMcpConnectors).toHaveBeenCalledWith("/ws/mcp")

    mocks.closeAllPooledMcpConnectors.mockRejectedValueOnce(new Error("mcp close boom"))
    await saveMcpConfig({ servers: [] }, "/ws/mcp-fail")
    await new Promise((r) => setTimeout(r, 10))
    expect(mocks.closeAllPooledMcpConnectors).toHaveBeenCalledWith("/ws/mcp-fail")
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 10. ingest-queue.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: ingest-queue.ts", () => {
  it("覆盖 loadQueue 非数组根抛错与 saveQueue 在损坏文件保护下的空保存跳过、隔离备份成功与备份失败拒绝覆写", async () => {
    const projectId = "proj-q1"
    const projectPath = "/ws/proj-q1"
    mocks.getProjectPathById.mockResolvedValue(projectPath)
    mocks.setWikiState(
      makeWikiState({
        project: makeProject(projectId, projectPath),
        llmConfig: makeBaseLlmConfig({ apiKey: "" }), // 避免触发真正 autoIngest
      }),
    )
    clearQueueState()

    // 1. restoreQueue 遇到合法 JSON 但非数组根 → L98-99 抛错并标记 corruptQueueOnDiskForProject
    mocks.readFile.mockResolvedValueOnce('{"not":"array"}')
    await restoreQueue(projectId, projectPath)

    // 2. 损坏状态下空队列保存 → 命中 L60-65 跳过覆写，绝不写空数组
    mocks.writeFileAtomic.mockClear()
    clearCompletedTasks()
    await new Promise((r) => setTimeout(r, 10))
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    // 3. 损坏状态下入队新任务，备份读原文件失败 → 命中 L73-79 拒绝覆写原队列文件
    mocks.readFile.mockRejectedValueOnce(new Error("backup read denied"))
    await enqueueIngest(projectId, projectPath, "raw/sources/a.md")
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    // 4. 损坏状态下再次入队，备份成功 → 命中 L68-72 写 corrupt 备份并正常落盘新队列
    mocks.readFile.mockResolvedValueOnce('{"not":"array"}')
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    await enqueueIngest(projectId, projectPath, "raw/sources/b.md")
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      expect.stringMatching(/^\/ws\/proj-q1\/\.niko-buddy\/ingest-queue\.corrupt-\d+\.json$/),
      '{"not":"array"}',
    )
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/ws/proj-q1/.niko-buddy/ingest-queue.json",
      expect.stringContaining("raw/sources/b.md"),
    )

    clearQueueState()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 11. llm-client.ts
// ═══════════════════════════════════════════════════════════════════════════

describe("wave3 coverage: llm-client.ts", () => {
  it("覆盖 combineAbortSignals 在无 AbortSignal.any 时已中止信号的立即清理分支 (L301-303)", () => {
    const origAny = Object.getOwnPropertyDescriptor(AbortSignal, "any")
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true })
    try {
      const a = new AbortController()
      const b = new AbortController()
      a.abort()
      const combined = combineAbortSignals(a.signal, b.signal)
      expect(combined?.aborted).toBe(true)
    } finally {
      if (origAny) {
        Object.defineProperty(AbortSignal, "any", origAny)
      }
    }
  })

  it("覆盖 CLI 遥测包装的空 token、onThinkingDelta、0/非0 cacheWriteInput 与 cursor-cli 非 Error 初始化失败", async () => {
    // 1. claude-code CLI 遥测：L735(空 token), L738-742(onThinkingDelta), L944/946/947/948/949
    mocks.streamClaudeCodeCli.mockImplementationOnce(async (_cfg, _msgs, cbs) => {
      cbs.onToken("")
      const thinking: StreamThinkingDelta = { kind: "text", index: 0, text: "step1" }
      cbs.onThinkingDelta?.(thinking)
      cbs.onToken("hello")
      cbs.onUsage?.({ input: 0, output: 0, cachedInput: 0, cacheWriteInput: 0 })
      cbs.onUsage?.({ input: 100, output: 50, cachedInput: 20, cacheWriteInput: 15 })
      cbs.onDone()
    })
    const tokens: string[] = []
    const thinkingSeen: StreamThinkingDelta[] = []
    const usageSeen: Array<{ input: number; output: number; cachedInput?: number; cacheWriteInput?: number }> = []
    const onDone = vi.fn()
    const onError = vi.fn()
    await streamChat(
      makeBaseLlmConfig({ provider: "claude-code", apiKey: "", model: "claude-sonnet" }),
      [{ role: "user", content: "hi" }],
      {
        onToken: (t) => tokens.push(t),
        onThinkingDelta: (d) => thinkingSeen.push(d),
        onUsage: (u) => usageSeen.push(u),
        onDone,
        onError,
      },
    )
    expect(tokens).toEqual(["", "hello"])
    expect(thinkingSeen).toHaveLength(1)
    expect(usageSeen).toHaveLength(2)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()

    // 2. cursor-cli setup reject 非 Error → L715 reportStreamSetupError false 分支
    mocks.ensureCursorProxyRunning.mockRejectedValueOnce("cursor-down-string")
    const cursorErr = vi.fn()
    await streamChat(
      makeBaseLlmConfig({ provider: "cursor-cli", model: "auto" }),
      [{ role: "user", content: "hi" }],
      { onToken: () => {}, onDone: () => {}, onError: cursorErr },
    )
    expect(cursorErr).toHaveBeenCalledWith(expect.objectContaining({ message: "cursor-down-string" }))
  })

  it("覆盖 reasoning-only 重试与 failover 捕获非 Error 抛错 (L478, L589) 及 prefix descriptor 非 Error (L851)", async () => {
    // 1. reasoning-only 重试 catch 非 Error (L478) + buildLlmRequestPrefixDescriptor 抛非 Error (L851)
    mocks.prefixDescriptorOverride.fn = () => {
      throw "prefix-non-error"
    }
    const longThinking = "思".repeat(260)
    mocks.httpFetch.mockResolvedValueOnce(
      new Response(makeSseStream([`data: {"choices":[{"delta":{"reasoning_content":"${longThinking}"}}]}\n\ndata: [DONE]\n\n`]), {
        status: 200,
      }),
    )
    let resolveCalls = 0
    mocks.resolveRuntimeLocalCliConfig.mockImplementation(async (cfg) => {
      resolveCalls += 1
      if (resolveCalls === 2) {
        throw "retry-non-error"
      }
      return cfg
    })
    const onError1 = vi.fn()
    await streamChat(
      makeBaseLlmConfig({ reasoning: { mode: "high" } }),
      [{ role: "user", content: "hi" }],
      { onToken: () => {}, onDone: () => {}, onError: onError1 },
    )
    expect(onError1).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("retry-non-error") }),
    )

    // 2. streamChatWithFailover: 主接口不可达 → 切 claude-code 但 resolveRuntimeLocalCliConfig 抛非 Error (L589)
    mocks.prefixDescriptorOverride.fn = null
    mocks.probeEndpointReachability.mockResolvedValueOnce({ reachable: false })
    mocks.httpFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    mocks.detectLocalCliConfig.mockResolvedValueOnce({ installed: true })
    let failoverCalls = 0
    mocks.resolveRuntimeLocalCliConfig.mockImplementation(async (cfg) => {
      failoverCalls += 1
      if (failoverCalls === 2) {
        throw "failover-non-error"
      }
      return cfg
    })
    const onError2 = vi.fn()
    await streamChatWithFailover(
      makeBaseLlmConfig(),
      [{ role: "user", content: "hi" }],
      { onToken: () => {}, onDone: () => {}, onError: onError2 },
      undefined,
      undefined,
      { failoverEnabled: true },
    )
    expect(onError2).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("failover-non-error") }),
    )
  })

  it("覆盖空消息 est=0 预算分支 (L616-617)、OOM 收缩耗尽仍失败 (L684-685)、空 token/onBadJson/onCancelError (L776/L779-782/L792)", async () => {
    // 1. 空消息 + promptLimitTokens → L616 false 分支；空消息无 promptLimitTokens → L617 false 分支
    mocks.httpFetch
      .mockResolvedValueOnce(new Response(makeSseStream(['data: {"choices":[{"delta":{"content":""}}]}\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n']), { status: 200 }))
      .mockResolvedValueOnce(new Response(makeSseStream(['data: {"choices":[{"delta":{"content":"ok2"}}]}\n\ndata: [DONE]\n\n']), { status: 200 }))

    const onDone1 = vi.fn()
    await streamChat(
      makeBaseLlmConfig(),
      [],
      { onToken: () => {}, onDone: onDone1, onError: vi.fn() },
      undefined,
      { promptLimitTokens: 500 },
    )
    expect(onDone1).toHaveBeenCalledTimes(1)

    const onDone2 = vi.fn()
    await streamChat(makeBaseLlmConfig(), [], { onToken: () => {}, onDone: onDone2, onError: vi.fn() })
    expect(onDone2).toHaveBeenCalledTimes(1)

    // 2. OOM 500 连续 4 次（无 input-length 数字解析，但命中 OOM 退避收缩 3 次后最终报错 → L684-685）
    const hugeMessages: ChatMessage[] = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `segment-${i} `.repeat(300),
    }))
    mocks.httpFetch.mockImplementation(async () => new Response("CUDA out of memory", { status: 500, statusText: "Internal Server Error" }))
    const oomErr = vi.fn()
    await streamChat(makeBaseLlmConfig(), hugeMessages, { onToken: () => {}, onDone: vi.fn(), onError: oomErr })
    expect(oomErr).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("收缩上下文重试仍失败") }),
    )

    // 3. onBadJson 非 Error (L776) + onCancelError(Error) (L779-782 true)
    const enc = new TextEncoder()
    let readStep1 = 0
    const mockRes1 = {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => {
            readStep1 += 1
            if (readStep1 === 1) {
              return { done: false, value: enc.encode('data: {bad}\n\ndata: {"error":{"message":"err-1"}}\n\n') }
            }
            return { done: true, value: undefined }
          },
          cancel: () => Promise.reject(new Error("cancel-err-obj")),
          releaseLock: () => {},
        }),
      },
    } as unknown as Response
    mocks.httpFetch.mockResolvedValueOnce(mockRes1)
    const origParse = JSON.parse
    let threwOnce = false
    vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      if (!threwOnce && text === "{bad}") {
        threwOnce = true
        throw "bad-json-string-err"
      }
      return origParse(text, reviver)
    })
    const errCb1 = vi.fn()
    await streamChat(makeBaseLlmConfig(), [{ role: "user", content: "a" }], {
      onToken: () => {},
      onDone: vi.fn(),
      onError: errCb1,
    })
    expect(errCb1).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("err-1") }))

    // 4. onCancelError(non-Error string) (L781 false)
    let readStep2 = 0
    const mockRes2 = {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => {
            readStep2 += 1
            if (readStep2 === 1) {
              return { done: false, value: enc.encode('data: {"error":{"message":"err-2"}}\n\n') }
            }
            return { done: true, value: undefined }
          },
          cancel: () => Promise.reject("cancel-err-string"),
          releaseLock: () => {},
        }),
      },
    } as unknown as Response
    mocks.httpFetch.mockResolvedValueOnce(mockRes2)
    const errCb2 = vi.fn()
    await streamChat(makeBaseLlmConfig(), [{ role: "user", content: "b" }], {
      onToken: () => {},
      onDone: vi.fn(),
      onError: errCb2,
    })
    expect(errCb2).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("err-2") }))
  })

  it("覆盖总超时触发后网络错误映射 timeoutError (L635) 与流 EOF 时 combinedSignal 已超时 (L812, L1117)", async () => {
    vi.useFakeTimers()

    // 1. 30 分钟总超时触发后 httpFetch 抛出 fetch network error → L635 isTimeoutFired() true
    const dFetch = createDeferred<Response>()
    mocks.httpFetch.mockReturnValueOnce(dFetch.promise)
    const errTimeout = vi.fn()
    const pTimeout = streamChat(makeBaseLlmConfig(), [{ role: "user", content: "slow" }], {
      onToken: () => {},
      onDone: vi.fn(),
      onError: errTimeout,
    })
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 50)
    dFetch.reject(new TypeError("Failed to fetch"))
    await pTimeout
    expect(errTimeout).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Request timed out") }))

    // 2. 流读取期间 30 分钟总超时触发但流本身返回 EOF（未抛错）→ L812 combinedSignal?.aborted && !isTimeoutFired() 调用 L1117
    const dChunk = createDeferred<void>()
    let sent = false
    const customStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n'))
          return
        }
        await dChunk.promise
        controller.close()
      },
    })
    mocks.httpFetch.mockResolvedValueOnce(new Response(customStream, { status: 200 }))
    const onDone = vi.fn()
    const onError = vi.fn()
    const pEof = streamChat(
      makeBaseLlmConfig({ httpStreamIdleMs: 40 * 60 * 1000 }),
      [{ role: "user", content: "eof-race" }],
      { onToken: () => {}, onDone, onError },
    )
    // 推进至 30 分钟总超时，但尚未到 40 分钟 streamIdleMs
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 50)
    dChunk.resolve()
    await pEof
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })
})
