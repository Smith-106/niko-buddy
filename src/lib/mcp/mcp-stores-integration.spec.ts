// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { AcpEventPayload, AcpStatusSnapshot } from "@/lib/antigravity-acp-client"
import type { streamChat } from "@/lib/llm-client"
import type { ContextPack } from "@/lib/novel/context"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { Foreshadowing, ForeshadowingStatus, ForeshadowingStore } from "@/lib/novel/memory"
import type { NovelReviewResult } from "@/lib/novel/review"
import { createDefaultStore } from "@/lib/user-memory"
import { DEFAULT_NOVEL_CONFIG, DEFAULT_RERANK_CONFIG } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import type { McpConfig, McpServerConfig } from "./config"
import type { ContextInspectionDeps, ContextRuntimeConfig, InspectedChapter } from "./context-inspection"
import type { StateBridgeDeps, StateRequestPayload } from "./state-bridge-types"

type WorldBlueprintAxiomFindingLike = {
  ruleId: string
  severity: "error" | "warning"
  message: string
  evidence?: string
}

const transportMocks = vi.hoisted(() => ({
  TauriStdioTransport: vi.fn(),
  TauriRemoteMcpTransport: vi.fn(),
  getLastOrigin: vi.fn(() => "https://remote.example.com/mcp"),
}))

const clientMocks = vi.hoisted(() => {
  class MockJsonRpcServerError extends Error {}
  return {
    call: vi.fn(),
    notify: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    JsonRpcClient: vi.fn(),
    MockJsonRpcServerError,
  }
})

const hoistedOverrides = vi.hoisted(() => ({
  readFile: null as null | ((path: string) => Promise<string>),
  writeFileAtomic: null as null | ((path: string, content: string) => Promise<void>),
  fileExists: null as null | ((path: string) => Promise<boolean>),
  isWorkspaceTrusted: null as null | ((projectPath: string) => Promise<boolean>),
  createManagedStreamChat: null as null | ((label: string) => typeof streamChat),
  syncWikiFtsAfterWrite: null as null | ((projectPath: string | undefined, paths: string[]) => Promise<void>),
  isLikelyChapterOutline: null as null | ((content: string, fileName?: string) => boolean),
  summarizeChapterOutlineQuality: null as null | ((content: string) => {
    valid: boolean
    errors: string[]
    warnings: string[]
    items: never[]
  }),
  loadForeshadowingTracker: null as null | ((projectPath: string) => Promise<ForeshadowingStore>),
  readChapterDraftById: null as null | ((projectPath: string, draftId: string) => Promise<ChapterDraft | null>),
  listScopeFiles: null as null | ((projectPath: string, scope: string) => Promise<Array<{ name: string; path: string }>>),
  loadCharacterStates: null as null | ((projectPath: string) => Promise<{ characters?: Array<{ characterName: string }>; lastUpdated: string }>),
  runContinuityMechanicalPreflight: null as null | ((...args: unknown[]) => Promise<NovelReviewResult[]>),
  evaluateWorldBlueprintAxioms: null as null | ((input: unknown) => WorldBlueprintAxiomFindingLike[]),
  getAvoidWords: null as null | ((store: unknown) => string[]),
  poolLoadCorpusLoaded: false,
  poolAnalyzeThrows: false,
  runPrepareWriteContext: null as null | ((...args: unknown[]) => Promise<unknown>),
  runDraftPatch: null as null | ((...args: unknown[]) => Promise<unknown>),
  runDraftRecordReview: null as null | ((...args: unknown[]) => Promise<unknown>),
  normalizeLexicalPath: null as null | ((p: string) => string),
  isPathInside: null as null | ((child: string, parent: string) => boolean),
  hasUnsafeEncodedPathTokens: null as null | ((raw: string) => boolean),
}))

vi.mock("./transport/stdio", () => ({
  TauriStdioTransport: transportMocks.TauriStdioTransport,
}))

vi.mock("./transport/remote", () => ({
  TauriRemoteMcpTransport: transportMocks.TauriRemoteMcpTransport,
}))

vi.mock("./transport/json-rpc", () => ({
  DEFAULT_JSON_RPC_TIMEOUT_MS: 90_000,
  JsonRpcServerError: clientMocks.MockJsonRpcServerError,
  JsonRpcClient: clientMocks.JsonRpcClient,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) =>
      hoistedOverrides.readFile ? hoistedOverrides.readFile(path) : actual.readFile(path),
    writeFileAtomic: (path: string, content: string) =>
      hoistedOverrides.writeFileAtomic
        ? hoistedOverrides.writeFileAtomic(path, content)
        : actual.writeFileAtomic(path, content),
    fileExists: (path: string) =>
      hoistedOverrides.fileExists ? hoistedOverrides.fileExists(path) : actual.fileExists(path),
  }
})

vi.mock("@/commands/mcp-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/mcp-server")>()
  return {
    ...actual,
    isWorkspaceTrusted: (projectPath: string) =>
      hoistedOverrides.isWorkspaceTrusted
        ? hoistedOverrides.isWorkspaceTrusted(projectPath)
        : actual.isWorkspaceTrusted(projectPath),
  }
})

vi.mock("@/lib/llm-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-stream")>()
  return {
    ...actual,
    createManagedStreamChat: (label: string) =>
      hoistedOverrides.createManagedStreamChat
        ? hoistedOverrides.createManagedStreamChat(label)
        : actual.createManagedStreamChat(label),
  }
})

vi.mock("@/lib/wiki-fts-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki-fts-sync")>()
  return {
    ...actual,
    syncWikiFtsAfterWrite: (projectPath: string | undefined, paths: string[]) =>
      hoistedOverrides.syncWikiFtsAfterWrite
        ? hoistedOverrides.syncWikiFtsAfterWrite(projectPath, paths)
        : actual.syncWikiFtsAfterWrite(projectPath, paths),
  }
})

vi.mock("@/lib/path-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/path-utils")>()
  return {
    ...actual,
    normalizeLexicalPath: (p: string) =>
      hoistedOverrides.normalizeLexicalPath
        ? hoistedOverrides.normalizeLexicalPath(p)
        : actual.normalizeLexicalPath(p),
    isPathInside: (child: string, parent: string) =>
      hoistedOverrides.isPathInside
        ? hoistedOverrides.isPathInside(child, parent)
        : actual.isPathInside(child, parent),
    hasUnsafeEncodedPathTokens: (raw: string) =>
      hoistedOverrides.hasUnsafeEncodedPathTokens
        ? hoistedOverrides.hasUnsafeEncodedPathTokens(raw)
        : actual.hasUnsafeEncodedPathTokens(raw),
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    isLikelyChapterOutline: (content: string, fileName?: string) =>
      hoistedOverrides.isLikelyChapterOutline
        ? hoistedOverrides.isLikelyChapterOutline(content, fileName)
        : actual.isLikelyChapterOutline(content, fileName),
    summarizeChapterOutlineQuality: (content: string) =>
      hoistedOverrides.summarizeChapterOutlineQuality
        ? hoistedOverrides.summarizeChapterOutlineQuality(content)
        : actual.summarizeChapterOutlineQuality(content),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: (projectPath: string) =>
      hoistedOverrides.loadForeshadowingTracker
        ? hoistedOverrides.loadForeshadowingTracker(projectPath)
        : actual.loadForeshadowingTracker(projectPath),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    readChapterDraftById: (projectPath: string, draftId: string) =>
      hoistedOverrides.readChapterDraftById
        ? hoistedOverrides.readChapterDraftById(projectPath, draftId)
        : actual.readChapterDraftById(projectPath, draftId),
  }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    listScopeFiles: (projectPath: string, scope: Parameters<typeof actual.listScopeFiles>[1]) =>
      hoistedOverrides.listScopeFiles
        ? hoistedOverrides.listScopeFiles(projectPath, scope)
        : actual.listScopeFiles(projectPath, scope),
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCharacterStates: (projectPath: string) =>
      hoistedOverrides.loadCharacterStates
        ? hoistedOverrides.loadCharacterStates(projectPath)
        : actual.loadCharacterStates(projectPath),
  }
})

vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    runContinuityMechanicalPreflight: (
      ...args: Parameters<typeof actual.runContinuityMechanicalPreflight>
    ) =>
      hoistedOverrides.runContinuityMechanicalPreflight
        ? hoistedOverrides.runContinuityMechanicalPreflight(...args)
        : actual.runContinuityMechanicalPreflight(...args),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    evaluateWorldBlueprintAxioms: (
      input: Parameters<typeof actual.evaluateWorldBlueprintAxioms>[0],
    ) =>
      hoistedOverrides.evaluateWorldBlueprintAxioms
        ? hoistedOverrides.evaluateWorldBlueprintAxioms(input)
        : actual.evaluateWorldBlueprintAxioms(input),
  }
})

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  class MockAntiAiCandidatePool {
    loaded = false
    async loadCorpus(): Promise<void> {
      this.loaded = hoistedOverrides.poolLoadCorpusLoaded
    }
    analyze(): null {
      if (hoistedOverrides.poolAnalyzeThrows) {
        throw new Error("pool analyze exploded")
      }
      return null
    }
  }
  return {
    ...actual,
    AntiAiCandidatePool: MockAntiAiCandidatePool,
  }
})

vi.mock("@/lib/user-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/user-memory")>()
  return {
    ...actual,
    getAvoidWords: (store: Parameters<typeof actual.getAvoidWords>[0]) =>
      hoistedOverrides.getAvoidWords
        ? hoistedOverrides.getAvoidWords(store)
        : actual.getAvoidWords(store),
  }
})

vi.mock("./context-inspection-prepare", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context-inspection-prepare")>()
  return {
    ...actual,
    runPrepareWriteContext: (
      ...args: Parameters<typeof actual.runPrepareWriteContext>
    ) =>
      hoistedOverrides.runPrepareWriteContext
        ? hoistedOverrides.runPrepareWriteContext(...args)
        : actual.runPrepareWriteContext(...args),
  }
})

vi.mock("./workflow-draft-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workflow-draft-tools")>()
  return {
    ...actual,
    runDraftPatch: (...args: Parameters<typeof actual.runDraftPatch>) =>
      hoistedOverrides.runDraftPatch
        ? hoistedOverrides.runDraftPatch(...args)
        : actual.runDraftPatch(...args),
    runDraftRecordReview: (
      ...args: Parameters<typeof actual.runDraftRecordReview>
    ) =>
      hoistedOverrides.runDraftRecordReview
        ? hoistedOverrides.runDraftRecordReview(...args)
        : actual.runDraftRecordReview(...args),
  }
})

import {
  RealMcpConnector,
  acquirePooledMcpConnector,
  closeAllPooledMcpConnectors,
} from "./real-connector"
import { dispatchStateRequest } from "./state-bridge-handlers"
import { clearInspectJobs, inspectJobs } from "./state-bridge-ops"
import { listSimulations, readSimulation } from "./deduction-read-tools"
import { runMechanicalGateForMcp } from "./mechanical-gate"
import {
  INSPECTION_CACHE_TTL_MS,
  createContextInspectionCache,
  inspectContext,
} from "./context-inspection"
import { runDraftDiff } from "./phase3-read-tools-diff"
import {
  MCP_TOOL_MARKER,
  buildMcpAgentTools,
  loadEffectiveMcpConfig,
  runMcpToolLoop,
} from "./agent-consumer"
import { runForeshadowingList } from "./atomic-read-tools"
import {
  buildOutlineNodeWriteContent,
  createWriteOutlineNodeTool,
  validateOutlineWriteTarget,
} from "@/lib/agent/tools/write-outline-node"
import {
  flushStreamTokens,
  resetPendingStreamBuffers,
  useChatStore,
} from "@/stores/chat-store"
import {
  disposeAcpEventListener,
  flushAcpPendingTextDeltas,
  useAntigravityAcpStore,
} from "@/stores/antigravity-acp-store"

function resetAllOverrides(): void {
  hoistedOverrides.readFile = null
  hoistedOverrides.writeFileAtomic = null
  hoistedOverrides.fileExists = null
  hoistedOverrides.isWorkspaceTrusted = null
  hoistedOverrides.createManagedStreamChat = null
  hoistedOverrides.syncWikiFtsAfterWrite = null
  hoistedOverrides.isLikelyChapterOutline = null
  hoistedOverrides.summarizeChapterOutlineQuality = null
  hoistedOverrides.loadForeshadowingTracker = null
  hoistedOverrides.readChapterDraftById = null
  hoistedOverrides.listScopeFiles = null
  hoistedOverrides.loadCharacterStates = null
  hoistedOverrides.runContinuityMechanicalPreflight = null
  hoistedOverrides.evaluateWorldBlueprintAxioms = null
  hoistedOverrides.getAvoidWords = null
  hoistedOverrides.poolLoadCorpusLoaded = false
  hoistedOverrides.poolAnalyzeThrows = false
  hoistedOverrides.runPrepareWriteContext = null
  hoistedOverrides.runDraftPatch = null
  hoistedOverrides.runDraftRecordReview = null
  hoistedOverrides.normalizeLexicalPath = null
  hoistedOverrides.isPathInside = null
  hoistedOverrides.hasUnsafeEncodedPathTokens = null
}

function makeMcpServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "graph",
    name: "图谱 MCP",
    enabled: true,
    license: "MIT",
    command: "node",
    args: ["server.js"],
    transport: "stdio",
    tools: [
      {
        serverId: "graph",
        serverName: "图谱 MCP",
        name: "query_graph",
        description: "查询图谱",
        operation: "read",
        inputSchema: { type: "object" },
      },
    ],
    ...overrides,
  }
}

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_01",
    chapterName: "chapter-001.md",
    content: "第一行\n第二行\n第三行",
    createdAt: 1700000000000,
    status: "draft",
    revisionRound: 0,
    ...overrides,
  }
}

function makeBridgeDeps(overrides: Partial<StateBridgeDeps> = {}): StateBridgeDeps {
  return {
    readProjectPath: () => "/proj",
    loadStatus: async () => ({ phase: "drafting" }),
    listChapters: async () => [
      { name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md" },
    ],
    readFileText: async () => "line1\nline2",
    readSetting: () => null,
    writeSetting: async (_key, value) => value,
    startPipeline: () => ({ ok: true, taskId: "p-1" }),
    startPipelineBatch: () => ({ ok: true, taskIds: ["p-1"] }),
    startDirectorAdvance: () => ({ ok: true, taskId: "d-1" }),
    startOutlineGeneration: () => ({ ok: true, taskId: "o-1" }),
    upsertCharacter: async () => ({ name: "林雾" }),
    readPipeline: () => ({ taskId: "p-1", status: "running", projectPath: "/proj" }),
    writeChapterDraft: async () => ({ draftId: "draft_01" }),
    resolveFormalPath: () => ({ kind: "chapter", path: "/proj/wiki/chapters/chapter-001.md" }),
    inspectContext: async () => ({ ok: true }),
    ...overrides,
  }
}

function makeRuntimeConfig(overrides: Partial<ContextRuntimeConfig> = {}): ContextRuntimeConfig {
  return {
    novelMode: true,
    novelConfig: {
      ...DEFAULT_NOVEL_CONFIG,
      chapterTargetChars: 3000,
      hardInjectEnabled: true,
    },
    llmConfig: {
      provider: "openai",
      apiKey: "sk-test",
      model: "gpt-test",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
    },
    embeddingConfig: {
      enabled: false,
      endpoint: "",
      apiKey: "",
      model: "",
    },
    rerankConfig: { ...DEFAULT_RERANK_CONFIG },
    revisionFeedbackWindowConfig: {
      currentChapterIncludeShouldImprove: true,
      previousChapterCarryEnabled: true,
      lookbackChapterCount: 3,
      lookbackIncludeMustFixOnly: false,
    },
    ...overrides,
  }
}

function makeContextPack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "六维审查第3章",
    chapterGoal: "",
    outline: "本章章纲",
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: "",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
    ...overrides,
  }
}

function makeAcpStatus(overrides: Partial<AcpStatusSnapshot> = {}): AcpStatusSnapshot {
  return {
    connected: true,
    binaryPath: "agy.exe",
    agentName: "Antigravity",
    agentVersion: "2.0.0",
    protocolVersion: 1,
    authMethods: [],
    activeSessionId: "s-writer",
    cwd: "C:/proj",
    configOptions: [],
    pendingPermissions: [],
    httpMcpEnabled: true,
    inFlightPrompt: false,
    slots: {
      writer: {
        slot: "writer",
        sessionId: "s-writer",
        cwd: "C:/proj",
        pendingPermissions: [],
        configOptions: [],
        inFlightPrompt: false,
        attachedLocalMcp: true,
        readOnly: false,
        localMcpStale: false,
        localMcpStaleReason: null,
      },
    },
    ...overrides,
  }
}

beforeAll(async () => {
  await import("./stdio-audit-guard")
}, 120_000)

beforeEach(() => {
  vi.clearAllMocks()
  resetAllOverrides()
  clearInspectJobs()
  inspectJobs.clear()
  resetPendingStreamBuffers()
  useChatStore.setState({
    conversations: [],
    inputDraftsById: {},
    activeConversationId: null,
    messages: [],
    streamingContents: {},
    mode: "chat",
    ingestSource: null,
    maxHistoryMessages: 20,
    lastContextPack: null,
  })
  disposeAcpEventListener()
  useAntigravityAcpStore.getState().reset()

  transportMocks.TauriStdioTransport.mockImplementation(function (
    this: { options: unknown },
    options: unknown,
  ) {
    this.options = options
  })
  transportMocks.TauriRemoteMcpTransport.mockImplementation(function (
    this: { options: unknown; getLastOrigin: () => string },
    options: unknown,
  ) {
    this.options = options
    this.getLastOrigin = transportMocks.getLastOrigin
  })
  clientMocks.JsonRpcClient.mockImplementation(function (
    this: { call: unknown; notify: unknown; close: unknown },
  ) {
    this.call = clientMocks.call
    this.notify = clientMocks.notify
    this.close = clientMocks.close
  })
  clientMocks.call.mockImplementation(async (method: string) => {
    if (method === "initialize") return {}
    if (method === "tools/list") return { tools: [] }
    return { content: [{ type: "text", text: "ok" }] }
  })
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetAllOverrides()
  clearInspectJobs()
  resetPendingStreamBuffers()
  disposeAcpEventListener()
  useAntigravityAcpStore.getState().reset()
  await closeAllPooledMcpConnectors()
})

// ============================================================================
// 1. src/lib/mcp/real-connector.ts
// ============================================================================
describe("wave3 coverage: real-connector", () => {
  it("covers ensureEntryToolsLoaded abort check, awaitPromiseWithAbort pre-aborted check, and closeAll races", async () => {
    const cfg: McpConfig = { servers: [makeMcpServer()] }
    const connector = new RealMcpConnector(cfg, { skipToolsListOnConnect: true })
    await connector.ensureConnected("graph", undefined, { fetchTools: false })

    // Signal becomes aborted on the 2nd check (inside ensureEntryToolsLoaded L135)
    let checks1 = 0
    const ac1 = new AbortController()
    const flippingSignal1 = Object.create(ac1.signal, {
      aborted: {
        get() {
          checks1 += 1
          return checks1 >= 2
        },
      },
    }) as AbortSignal
    await expect(
      connector.ensureConnected("graph", flippingSignal1, { fetchTools: true }),
    ).rejects.toThrow("连接已取消")

    // Inflight tools/list + signal flipping to aborted on 3rd check (inside awaitPromiseWithAbort L647)
    let resolveList!: (val: { tools: Array<{ name: string }> }) => void
    const deferredList = new Promise<{ tools: Array<{ name: string }> }>((resolve) => {
      resolveList = resolve
    })
    clientMocks.call.mockImplementation(async (method: string) => {
      if (method === "tools/list") return deferredList
      return {}
    })

    const firstRefresh = connector.listRemoteTools("graph")
    let checks2 = 0
    const ac2 = new AbortController()
    const flippingSignal2 = Object.create(ac2.signal, {
      aborted: {
        get() {
          checks2 += 1
          return checks2 >= 3
        },
      },
    }) as AbortSignal
    await expect(
      connector.ensureConnected("graph", flippingSignal2, { fetchTools: true }),
    ).rejects.toThrow("连接已取消")

    // Close connector while tools/list is still pending -> hits L172 false, L184 false, and L308 ?? []
    await connector.closeAll()
    resolveList({ tools: [{ name: "late_tool" }] })
    const lateResult = await firstRefresh
    expect(lateResult).toEqual([])
  })

  it("covers disabled/removed server fallbacks, empty client lookups, forceRefresh close race, and evictClient missing entry", async () => {
    const server = makeMcpServer({ timeoutMs: 5_000 })
    const mutableCfg: McpConfig = { servers: [server] }
    const connector = new RealMcpConnector(mutableCfg, { skipToolsListOnConnect: true })
    await connector.ensureConnected("graph", undefined, { fetchTools: false })

    // Disable server after connect so findServer returns null in ensureEntryToolsLoaded (L165), call (L415), refreshToolsOnNotification (L507)
    server.enabled = false
    clientMocks.call.mockImplementation(async (method: string) => {
      if (method === "tools/list") {
        return { tools: [{ name: "remote_only", description: "r" }] }
      }
      return { content: [{ type: "text", text: "ok" }] }
    })

    const listed = await connector.listRemoteTools("graph")
    expect(listed).toHaveLength(1)

    const callRes = await connector.call(
      {
        serverId: "graph",
        serverName: "图谱 MCP",
        toolName: "remote_only",
        nikoBuddyToolName: "mcp_graph_remote_only",
      },
      {},
    )
    expect(callRes.status).toBe("error")

    // Remove server from config.servers -> mergeRemoteTools falls back to serverId (L365)
    mutableCfg.servers.length = 0
    const merged = connector.mergeRemoteTools("graph", [])
    expect(merged[0]?.serverName).toBe("graph")

    // Force refresh while closeAll runs concurrently -> hits L507 (server null) and L317 (?? [])
    let resolveForce!: (val: { tools: Array<{ name: string }> }) => void
    clientMocks.call.mockImplementationOnce(
      () =>
        new Promise<{ tools: Array<{ name: string }> }>((resolve) => {
          resolveForce = resolve
        }),
    )
    const forcePromise = connector.listRemoteTools("graph", { forceRefresh: true })
    await connector.closeAll()
    resolveForce({ tools: [] })
    expect(await forcePromise).toEqual([])

    // L304 & L336: ensureConnected resolves without populating this.clients entry
    const connector2 = new RealMcpConnector({ servers: [makeMcpServer()] })
    const fakeClient = {
      call: clientMocks.call,
      notify: clientMocks.notify,
      close: clientMocks.close,
    } as unknown as Awaited<ReturnType<RealMcpConnector["ensureConnected"]>>
    vi.spyOn(connector2, "ensureConnected").mockResolvedValue(fakeClient)
    expect(await connector2.listRemoteTools("graph")).toEqual([])
    const testRes = await connector2.testConnection("graph")
    expect(testRes.status).toBe("ok")
    expect(testRes.toolCount).toBe(0)

    // L544: evictClient when entry is already gone during failing tools/call
    const connector3 = new RealMcpConnector({ servers: [makeMcpServer()] })
    await connector3.ensureConnected("graph")
    let rejectCall!: (err: Error) => void
    clientMocks.call.mockImplementationOnce(
      () =>
        new Promise<unknown>((_resolve, reject) => {
          rejectCall = reject
        }),
    )
    const inFlightCall = connector3.call(
      {
        serverId: "graph",
        serverName: "图谱 MCP",
        toolName: "query_graph",
        nikoBuddyToolName: "mcp_graph_query_graph",
      },
      {},
    )
    await connector3.closeAll()
    rejectCall(new Error("transport reset"))
    const failedCall = await inFlightCall
    expect(failedCall.status).toBe("error")
  })

  it("covers pooled connector undefined servers fallback, non-object timer id, and disposed idle timer guard", async () => {
    const capturedCallbacks: Array<() => void> = []
    const origSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: () => void) => {
        capturedCallbacks.push(fn)
        return 42 as unknown as ReturnType<typeof origSetTimeout>
      }) as unknown as typeof globalThis.setTimeout)

    const lease = acquirePooledMcpConnector(
      { servers: undefined as unknown as McpServerConfig[] },
      { projectPath: "/pool-proj", idleTtlMs: 500 },
    )
    lease.release()
    expect(capturedCallbacks).toHaveLength(1)

    // First callback evicts the entry; second invocation hits L851 (leasedEntry.disposed guard)
    capturedCallbacks[0]!()
    capturedCallbacks[0]!()

    setTimeoutSpy.mockRestore()
  })
})

// ============================================================================
// 2. src/lib/mcp/state-bridge-handlers.ts
// ============================================================================
describe("wave3 coverage: state-bridge-handlers", () => {
  it("covers readDraft forwarding, pipeline-status/poll empty project fallbacks, and inspect/prepare epoch-cancelled rejection", async () => {
    const draft1 = makeDraft({ id: "d1", content: "a\nb" })
    const draft2 = makeDraft({ id: "d2", content: "a\nc" })
    const readDraft = vi.fn(async (_pp: string, id: string) =>
      id === "d1" ? draft1 : id === "d2" ? draft2 : null,
    )
    const fallback = async (): Promise<ChapterDraft[]> => []

    // L56-57: draft-read via deps.readDraft
    const readRes = await dispatchStateRequest(
      { id: "r1", op: "draft-read", params: { draftId: "d1" } },
      makeBridgeDeps({ readDraft }),
      fallback,
    )
    expect(readRes.ok).toBe(true)
    expect(readDraft).toHaveBeenCalledWith("/proj", "d1")

    // L286/L287: pipeline-status without expectedProjectPath and null active project path
    const pipeRes = await dispatchStateRequest(
      { id: "r2", op: "pipeline-status", params: { taskId: "p-1" } },
      makeBridgeDeps({
        readProjectPath: () => null as unknown as string,
        readPipeline: () => ({ taskId: "p-1", projectPath: "/proj" }),
      }),
      fallback,
    )
    expect(pipeRes.ok).toBe(false)

    // L624: context-inspect-poll with null active project path
    inspectJobs.set("job-null-pp", {
      kind: "inspect",
      status: "done",
      startedAt: 1,
      finishedAt: 2,
      value: { ok: true },
      projectPath: "/proj",
    })
    const pollRes = await dispatchStateRequest(
      { id: "r3", op: "context-inspect-poll", params: { jobId: "job-null-pp" } },
      makeBridgeDeps({ readProjectPath: () => null as unknown as string }),
      fallback,
    )
    expect(pollRes.ok).toBe(false)

    // L596: context-inspect-start rejects after epoch bumped by clearInspectJobs
    let rejectInspect!: (err: Error) => void
    const startInspect = await dispatchStateRequest(
      { id: "r4", op: "context-inspect-start", params: { chapter: "1" } },
      makeBridgeDeps({
        inspectContext: () =>
          new Promise((_res, rej) => {
            rejectInspect = rej
          }),
      }),
      fallback,
    )
    expect(startInspect.ok).toBe(true)
    clearInspectJobs()
    rejectInspect(new Error("late inspect error"))
    await Promise.resolve()
    await Promise.resolve()
    expect(inspectJobs.size).toBe(0)

    // L653 & L670: context-prepare-start default path forwards readDraft and ignores rejection after epoch reset
    let rejectPrepare!: (err: Error) => void
    hoistedOverrides.runPrepareWriteContext = vi.fn(
      () =>
        new Promise((_res, rej) => {
          rejectPrepare = rej
        }),
    )
    const startPrepare = await dispatchStateRequest(
      { id: "r5", op: "context-prepare-start", params: { targetChapter: 1 } },
      makeBridgeDeps({ readDraft }),
      fallback,
    )
    expect(startPrepare.ok).toBe(true)
    clearInspectJobs()
    rejectPrepare(new Error("late prepare error"))
    await Promise.resolve()
    await Promise.resolve()
    expect(hoistedOverrides.runPrepareWriteContext).toHaveBeenCalled()
    expect(inspectJobs.size).toBe(0)

    // L768: draft-diff forwards deps.readDraft
    const diffRes = await dispatchStateRequest(
      { id: "r6", op: "draft-diff", params: { baseDraftId: "d1", targetDraftId: "d2" } },
      makeBridgeDeps({ readDraft }),
      fallback,
    )
    expect(diffRes.ok).toBe(true)

    // L866 & L882: draft-patch and draft-record-review forward deps.readDraft
    hoistedOverrides.runDraftPatch = vi.fn(async () => ({ patched: true }))
    hoistedOverrides.runDraftRecordReview = vi.fn(async () => ({ recorded: true }))
    const patchRes = await dispatchStateRequest(
      { id: "r7", op: "draft-patch", params: { draftId: "d1" } },
      makeBridgeDeps({ readDraft }),
      fallback,
    )
    expect(patchRes.ok).toBe(true)
    expect(hoistedOverrides.runDraftPatch).toHaveBeenCalledWith(
      "/proj",
      { draftId: "d1" },
      expect.objectContaining({ readDraft }),
    )

    const reviewRes = await dispatchStateRequest(
      { id: "r8", op: "draft-record-review", params: { draftId: "d1" } },
      makeBridgeDeps({ readDraft }),
      fallback,
    )
    expect(reviewRes.ok).toBe(true)
    expect(hoistedOverrides.runDraftRecordReview).toHaveBeenCalledWith(
      "/proj",
      { draftId: "d1" },
      expect.objectContaining({ readDraft }),
    )
  })

  it("covers defensive default branches in grouped op handlers and formal-path params fallback", async () => {
    const deps = makeBridgeDeps()
    const fallback = async (): Promise<ChapterDraft[]> => []

    const groupedOps: StateRequestPayload["op"][] = [
      "schema",
      "project",
      "pipeline-start",
      "draft-list",
      "context-inspect",
      "rules-get",
      "workflow-next",
      "director-upsert-world",
    ]
    for (const firstOp of groupedOps) {
      let reads = 0
      const mutatingPayload: StateRequestPayload = {
        id: `def-${firstOp}`,
        get op(): StateRequestPayload["op"] {
          reads += 1
          return (reads === 1 ? firstOp : "__mutated__") as StateRequestPayload["op"]
        },
      }
      const res = await dispatchStateRequest(mutatingPayload, deps, fallback)
      expect(res.ok).toBe(false)
      expect(res.error).toContain("不支持的 op")
    }

    // L715: payload.params becoming undefined after kind check
    let paramsReads = 0
    const formalPayload: StateRequestPayload = {
      id: "formal-mut",
      op: "formal-path",
      get params(): Record<string, unknown> | undefined {
        paramsReads += 1
        return paramsReads <= 2 ? { kind: "chapter" } : undefined
      },
    }
    const formalRes = await dispatchStateRequest(formalPayload, deps, fallback)
    expect(formalRes.ok).toBe(true)
  })
})

// ============================================================================
// 3. src/lib/mcp/deduction-read-tools.ts
// ============================================================================
describe("wave3 coverage: deduction-read-tools", () => {
  it("covers undefined params, malformed/double-encoded percent paths, sandbox guards, rejected symlink check, and empty candidates", async () => {
    // L122-123: assertObjectParams with params === undefined
    await expect(readSimulation("/proj", undefined)).rejects.toThrow("'relativePath' is required")

    // L289: malformed percent encoding triggers decodeURIComponent URIError
    hoistedOverrides.hasUnsafeEncodedPathTokens = () => false
    await expect(
      readSimulation("/proj", { relativePath: "results/%FF.md" }),
    ).rejects.toThrow("malformed percent-encoding")

    // L292-293 & L306-312: decodeURIComponent returning unchanged percent-bearing string
    const decodeSpy = vi.spyOn(globalThis, "decodeURIComponent")
    try {
      decodeSpy.mockReturnValueOnce("results/%61.md")
      await expect(
        readSimulation("/proj", { relativePath: "results/%61.md" }),
      ).rejects.toThrow("multi-layer encoded path tokens")

      // L297-301: decoded string still containing '%'
      decodeSpy.mockReturnValueOnce("results/a%b.md")
      await expect(
        readSimulation("/proj", { relativePath: "results/%61.md" }),
      ).rejects.toThrow("encoded path traversal tokens")
    } finally {
      decodeSpy.mockRestore()
      hoistedOverrides.hasUnsafeEncodedPathTokens = null
    }

    // L475-476: assertNoSymlinkInPrefixes rethrows rejected symlink probe
    await expect(
      readSimulation(
        "/proj",
        { relativePath: "results/a.md" },
        {
          isSymlinkOrReparse: async () => {
            throw new Error("lstat EACCES")
          },
          readFileText: async () => "ok",
        },
      ),
    ).rejects.toThrow("lstat EACCES")

    // L504: collectSafeEntries breaks early when every node is lexically pruned
    const listRes = await listSimulations(
      "/proj",
      {},
      {
        listDirectory: async (): Promise<FileNode[]> => [
          {
            name: ".hidden.md",
            path: "/proj/.niko-buddy/simulations/.hidden.md",
            is_dir: false,
          },
          {
            name: "outside.md",
            path: "/other/outside.md",
            is_dir: false,
          },
        ],
      },
    )
    expect(listRes.items).toEqual([])

    // L207-208: resolveSimulationRoot when isPathInside returns false
    hoistedOverrides.isPathInside = () => false
    await expect(listSimulations("/proj", {})).rejects.toThrow("Failed to resolve simulation sandbox root")

    // L354-359: resolveContainedSimulationFile when isPathInside fails only on child check
    let callCount = 0
    hoistedOverrides.isPathInside = () => {
      callCount += 1
      return callCount === 1
    }
    await expect(
      readSimulation("/proj", { relativePath: "results/a.md" }),
    ).rejects.toThrow("escapes .niko-buddy/simulations sandbox")
  })
})

// ============================================================================
// 4. src/lib/mcp/mechanical-gate.ts
// ============================================================================
describe("wave3 coverage: mechanical-gate", () => {
  it("covers SyntaxError/EACCES/undefined-code missing-file checks, strict ENOENT suppression, invalid overrides root, empty avoid word, default deps, analyze throw, and world axiom soft/throw", async () => {
    hoistedOverrides.runContinuityMechanicalPreflight = vi.fn(async () => [])
    hoistedOverrides.loadCharacterStates = vi.fn(async () => ({
      characters: [{ characterName: " 林雾 " }, { characterName: "   " }],
      lastUpdated: "2026-11-01T00:00:00Z",
    }))
    hoistedOverrides.poolLoadCorpusLoaded = true
    hoistedOverrides.poolAnalyzeThrows = true
    hoistedOverrides.getAvoidWords = () => [""]
    hoistedOverrides.evaluateWorldBlueprintAxioms = () => [
      {
        ruleId: "world-soft-1",
        severity: "warning",
        message: "世界观软约束提示",
      },
    ]

    // Call 1: sharedCharStorePromise path (L710 arrow fns), analyzeStatisticalFactors catch (L326-329),
    // invalid tiered overrides root array (L433-434), empty avoid word (L453), soft axiom warning + missing evidence fallback (L763-764)
    const report1 = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        chapterNumber: 1,
        text: "正文内容足以测试机械门控，林雾推门而入。",
      },
      {
        readFileText: async (path: string) => {
          if (path.endsWith("de-ai-tiered-overrides.json")) return "[1, 2]"
          throw Object.assign(new Error("ENOENT: missing"), { code: undefined })
        },
        loadUserMemory: async () => createDefaultStore(),
        readDefaultTargetChars: () => 20,
        readDefaultGenre: () => undefined,
      },
    )
    expect(report1.verdict).toBe("fail")
    expect(report1.detailLevel).toBe("full")
    if (report1.detailLevel === "full") {
      expect(
        report1.issues.some((i) => i.evidence === "world-soft-1" && i.suggestion?.includes("软约束")),
      ).toBe(true)
    }

    // Call 2: sharedCharStorePromise with undefined characters (L710 ?? []), SyntaxError + EACCES code error + ENOENT suppression (L261, L264, L266, L714, L722)
    hoistedOverrides.loadCharacterStates = vi.fn(async () => ({
      characters: undefined as unknown as Array<{ characterName: string }>,
      lastUpdated: "2026-11-01T00:00:00Z",
    }))
    hoistedOverrides.evaluateWorldBlueprintAxioms = () => {
      throw new Error("axiom engine crashed")
    }
    const report2 = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        chapterNumber: 1,
        text: "正文内容足以测试机械门控。",
      },
      {
        readFileText: async () => {
          throw Object.assign(new Error("file not found"), { code: "EACCES" })
        },
        loadUserMemory: async () => {
          throw new SyntaxError("unexpected token")
        },
        readDefaultTargetChars: () => 20,
        readDefaultGenre: () => undefined,
      },
    )
    expect(report2.detailLevel).toBe("full")
    if (report2.detailLevel === "full") {
      expect(report2.issues.some((i) => i.message.includes("世界观蓝图宪法"))).toBe(true)
    }

    // Call 3: defaultDeps.runContinuityPreflight (L311-312) via explicit characterNames + strict ENOENT on loadUserMemory (L722 false)
    // and Call 4: strict ENOENT on loadCharacterNames (L714 false)
    hoistedOverrides.evaluateWorldBlueprintAxioms = () => []
    const report3 = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        chapterNumber: 1,
        text: "正文内容足以测试机械门控。",
        characterNames: ["林雾"],
      },
      {
        readFileText: async () => {
          throw Object.assign(new Error("ENOENT: not found"), { code: undefined })
        },
        loadUserMemory: async () => {
          throw Object.assign(new Error("ENOENT: not found"), { code: undefined })
        },
        analyzeStatisticalFactors: async () => null,
        readDefaultTargetChars: () => 20,
        readDefaultGenre: () => undefined,
      },
    )
    expect(report3.mechanicalOnly).toBe(true)

    const report4 = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        chapterNumber: 1,
        text: "正文内容足以测试机械门控。",
      },
      {
        readFileText: async () => {
          throw new Error("ENOENT: not found")
        },
        runContinuityPreflight: async () => [],
        loadCharacterNames: async () => {
          throw new Error("ENOENT: not found")
        },
        loadUserMemory: async () => createDefaultStore(),
        analyzeStatisticalFactors: async () => null,
        readDefaultTargetChars: () => 20,
        readDefaultGenre: () => undefined,
      },
    )
    expect(report4.mechanicalOnly).toBe(true)
  })
})

// ============================================================================
// 5. src/lib/mcp/context-inspection.ts
// ============================================================================
describe("wave3 coverage: context-inspection", () => {
  const chapter: InspectedChapter = {
    index: 1,
    number: 1,
    name: "chapter-001.md",
    path: "/proj/wiki/chapters/chapter-001.md",
  }

  function makeInspectionDeps(overrides: Partial<ContextInspectionDeps> = {}): ContextInspectionDeps {
    return {
      readProjectPath: () => "/proj",
      readFileText: async () => "第一章正文",
      readRuntimeConfig: () => makeRuntimeConfig(),
      buildContextPack: async () => makeContextPack(),
      loadGoldMaterials: async () => ({
        anchors: [],
        exemplars: [],
        merged: [],
      }),
      ...overrides,
    }
  }

  it("covers non-object params guard, default cache/clock fallbacks, readFileText errors with/without inspectionId, expired pruning, and mid-flight expiry", async () => {
    // L639-640: non-object / array params
    await expect(
      inspectContext(
        {
          projectPath: "/proj",
          chapter,
          params: [] as unknown as Record<string, unknown>,
        },
        makeInspectionDeps(),
      ),
    ).rejects.toThrow("params 必须是对象")

    // L645-646: default inspectionCache and default Date.now (includePack=false leaves module cache clean)
    const lightRes = await inspectContext(
      { projectPath: "/proj", chapter, params: {} },
      makeInspectionDeps(),
    )
    expect(lightRes.contextPackBuilt).toBe(false)

    // L683 (false branch) & L684: readFileText fails without inspectionId
    await expect(
      inspectContext(
        { projectPath: "/proj", chapter, params: {} },
        makeInspectionDeps({
          readFileText: async () => {
            throw new Error("disk read failed")
          },
        }),
      ),
    ).rejects.toThrow("disk read failed")

    // L683 (true branch): readFileText fails WITH cached inspectionId -> deletes cache entry
    const cache = createContextInspectionCache()
    let nowMs = 1_000
    const created = await inspectContext(
      { projectPath: "/proj", chapter, params: { includePack: true } },
      makeInspectionDeps({ inspectionCache: cache, now: () => nowMs }),
    )
    expect(created.inspectionId).toBeTruthy()
    expect(cache.size).toBe(1)

    await expect(
      inspectContext(
        {
          projectPath: "/proj",
          chapter,
          params: { inspectionId: created.inspectionId },
        },
        makeInspectionDeps({
          inspectionCache: cache,
          now: () => nowMs,
          readFileText: async () => {
            throw new Error("chapter vanished")
          },
        }),
      ),
    ).rejects.toThrow("chapter vanished")
    expect(cache.size).toBe(0)

    // L611: expired cache entry pruned when storing a new snapshot
    await inspectContext(
      { projectPath: "/proj", chapter, params: { includePack: true } },
      makeInspectionDeps({ inspectionCache: cache, now: () => nowMs }),
    )
    expect(cache.size).toBe(1)
    nowMs += INSPECTION_CACHE_TTL_MS + 10
    await inspectContext(
      { projectPath: "/proj", chapter, params: { includePack: true } },
      makeInspectionDeps({ inspectionCache: cache, now: () => nowMs }),
    )
    expect(cache.size).toBe(1)

    // L604-606: snapshot expires between build and end-integrity check
    await expect(
      inspectContext(
        {
          projectPath: "/proj",
          chapter,
          params: { includePack: true },
          recheckChapter: async () => {
            nowMs += INSPECTION_CACHE_TTL_MS + 10
          },
        },
        makeInspectionDeps({ inspectionCache: cache, now: () => nowMs }),
      ),
    ).rejects.toThrow("在回读期间已过期")
  })
})

// ============================================================================
// 6. src/lib/mcp/phase3-read-tools-diff.ts
// ============================================================================
describe("wave3 coverage: phase3-read-tools-diff", () => {
  it("covers line_index_fallback asymmetric lengths, pure-insert contextLines=0, readDraft DI, missing drafts, non-numeric chapterName, and default deps", async () => {
    const baseShort = makeDraft({ id: "b1", chapterName: "序章.md", content: "L1\nL2" })
    const targetLong = makeDraft({ id: "t1", chapterName: "尾声.md", content: "X1\nX2\nX3\nX4" })

    // L225 false (remBase < remTarget), L490 (chapterNumber ?? null), L499-500 (deps.readDraft)
    const readDraft = vi.fn(async (_pp: string, id: string) =>
      id === "b1" ? baseShort : id === "t1" ? targetLong : null,
    )
    const asym1 = await runDraftDiff(
      "/proj",
      { baseDraftId: "b1", targetDraftId: "t1", contextLines: 0 },
      { readDraft, myersCellLimit: 1 },
    )
    expect(asym1.algorithm).toBe("line_index_fallback")
    expect(asym1.base.chapterNumber).toBeNull()

    // L226 false (remBase > remTarget)
    const asym2 = await runDraftDiff(
      "/proj",
      { baseDraftId: "t1", targetDraftId: "b1", contextLines: 0 },
      { readDraft, myersCellLimit: 1 },
    )
    expect(asym2.algorithm).toBe("line_index_fallback")

    // L268: pure-insert hunk with contextLines=0 (firstBase === null -> findPrevLine)
    const insBase = makeDraft({ id: "ib", content: "head\ntail" })
    const insTarget = makeDraft({ id: "it", content: "head\nadded\ntail" })
    const pureIns = await runDraftDiff(
      "/proj",
      { baseDraftId: "ib", targetDraftId: "it", contextLines: 0 },
      { listDrafts: async () => [insBase, insTarget] },
    )
    expect(pureIns.hunks[0]?.baseStart).toBe(1)
    expect(pureIns.hunks[0]?.baseCount).toBe(0)

    // L510: missing targetDraft in draft_vs_draft
    await expect(
      runDraftDiff(
        "/proj",
        { baseDraftId: "b1", targetDraftId: "missing_target" },
        { readDraft },
      ),
    ).rejects.toThrow("找不到目标草稿")

    // L521-522: missing draft in draft_vs_formal via listDrafts
    await expect(
      runDraftDiff(
        "/proj",
        { draftId: "missing_formal_target" },
        { listDrafts: async () => [] },
      ),
    ).rejects.toThrow("找不到草稿")

    // L520 (deps.readDraft in draft_vs_formal) & L571 (inferredChapter ?? formalChapterNumber)
    const formalWithReadDraft = await runDraftDiff(
      "/proj",
      { draftId: "b1", chapterNumber: 5 },
      {
        readDraft,
        listChapters: async () => [],
        readFileText: async () => {
          throw new Error("ENOENT")
        },
      },
    )
    expect(formalWithReadDraft.target.chapterNumber).toBe(5)

    // L587, L590, L593: default readChapterDraftById & default listScopeFiles
    hoistedOverrides.readChapterDraftById = vi.fn(async () => makeDraft({ id: "d_def", chapterName: "第2章", content: "新内容" }))
    hoistedOverrides.listScopeFiles = vi.fn(async () => [
      { name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md" },
    ])
    const defaultDepsRes = await runDraftDiff(
      "/proj",
      { draftId: "d_def" },
      { readFileText: async () => "旧内容" },
    )
    expect(defaultDepsRes.base.exists).toBe(true)
    expect(hoistedOverrides.readChapterDraftById).toHaveBeenCalledWith("/proj", "d_def")
    expect(hoistedOverrides.listScopeFiles).toHaveBeenCalledWith("/proj", "chapters")
  })
})

// ============================================================================
// 7. src/lib/mcp/agent-consumer.ts
// ============================================================================
describe("wave3 coverage: agent-consumer", () => {
  it("covers loadEffectiveMcpConfig edge cases, buildMcpAgentTools pool/factory/dispose/discover edges, and runMcpToolLoop default streamChat & non-Error streamError", async () => {
    const baseCfg: McpConfig = { servers: [makeMcpServer()] }

    // L66: projectPath normalizes to empty string
    const slashOnly = await loadEffectiveMcpConfig(baseCfg, "///")
    expect(slashOnly.servers).toHaveLength(1)

    // L88: overrides file parses to JSON null
    hoistedOverrides.isWorkspaceTrusted = async () => true
    hoistedOverrides.readFile = async () => "null"
    const nullParsed = await loadEffectiveMcpConfig(baseCfg, "/proj")
    expect(nullParsed.servers).toHaveLength(1)

    // L99 (invalid serverOverride fallback to server), L109 (duplicate extraServer disabled), L112 (new extraServer disabled)
    hoistedOverrides.readFile = async () =>
      JSON.stringify({
        disabledServerIds: ["graph", "extra_new"],
        serverOverrides: {
          graph: { name: "   " },
        },
        extraServers: [
          makeMcpServer({ id: "graph", name: "图谱覆写", enabled: true }),
          makeMcpServer({ id: "extra_new", name: "新增服务", enabled: true }),
        ],
      })
    const mergedCfg = await loadEffectiveMcpConfig(baseCfg, "/proj")
    expect(mergedCfg.servers.every((s) => s.enabled === false)).toBe(true)

    // L161, L162, L164, L187-189: pooled lease with all options and dispose() releasing pool lease
    const pooledBuilt = buildMcpAgentTools(baseCfg, {
      projectPath: "/proj-agent",
      idleTtlMs: 2_000,
      skipToolsListOnConnect: false,
    })
    await pooledBuilt.dispose()

    // L168-171: connectorFactory with and without projectPath
    const factoryCalls: Array<{ projectPath?: string } | undefined> = []
    const builtWithPath = buildMcpAgentTools(baseCfg, {
      projectPath: "/proj-factory",
      connectorFactory: (cfg, opts) => {
        factoryCalls.push(opts)
        return new RealMcpConnector(cfg, opts)
      },
    })
    const builtWithoutPath = buildMcpAgentTools(baseCfg, {
      connectorFactory: (cfg, opts) => {
        factoryCalls.push(opts)
        return new RealMcpConnector(cfg, opts)
      },
    })
    expect(factoryCalls).toEqual([{ projectPath: "/proj-factory" }, undefined])
    await builtWithPath.dispose()
    await builtWithoutPath.dispose()

    // L191: dispose() when connectorFactory threw and connector is null
    const failedInit = buildMcpAgentTools(baseCfg, {
      connectorFactory: () => {
        throw new Error("factory boom")
      },
    })
    expect(failedInit.tools).toEqual([])
    await failedInit.dispose()

    // L198: discoverRemoteTools when mcpConfig.servers becomes undefined
    const mutableMcpCfg: McpConfig = { servers: [makeMcpServer()] }
    const builtForDiscover = buildMcpAgentTools(mutableMcpCfg, { pooled: false })
    ;(mutableMcpCfg as { servers?: McpServerConfig[] }).servers = undefined
    const discovered = await builtForDiscover.discoverRemoteTools?.()
    expect(Array.isArray(discovered)).toBe(true)
    await builtForDiscover.dispose()

    // L347 & L381: runMcpToolLoop using default createManagedStreamChat and non-Error streamError
    const rawStreamStub: typeof streamChat = async (_llm, _history, callbacks) => {
      callbacks.onError("raw string stream failure" as unknown as Error)
    }
    hoistedOverrides.createManagedStreamChat = vi.fn(() => rawStreamStub)
    await expect(
      runMcpToolLoop({
        llmConfig: makeRuntimeConfig().llmConfig,
        prompt: `test ${MCP_TOOL_MARKER}`,
        mcpTools: [],
      }),
    ).rejects.toThrow("raw string stream failure")
  })
})

// ============================================================================
// 8. src/lib/mcp/atomic-read-tools.ts
// ============================================================================
describe("wave3 coverage: atomic-read-tools", () => {
  it("covers default loadTracker, non-array items & missing lastUpdated, status/debtLevel/character filters, and tie-break sorting", async () => {
    // L170 (default loadForeshadowingTracker), L172 (non-array items), L174 (watermark fallback), L177 & L253 (lastUpdated ?? "")
    hoistedOverrides.loadForeshadowingTracker = vi.fn(async () => ({
      items: null as unknown as Foreshadowing[],
      lastUpdated: undefined as unknown as string,
    }))
    const emptyRes = await runForeshadowingList("/proj", {})
    expect(emptyRes.total).toBe(0)
    expect(emptyRes.lastUpdated).toBe("")

    const items: Foreshadowing[] = [
      {
        id: "fs-resolved-b",
        name: "已解伏笔B",
        description: "无匹配",
        status: "resolved",
        plantedChapter: 2,
        advancedChapters: [],
        resolvedChapter: 4,
        relatedCharacters: ["甲"],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-resolved-a",
        name: "已解伏笔A",
        description: "无匹配",
        status: "resolved",
        plantedChapter: 2,
        advancedChapters: [],
        resolvedChapter: 4,
        relatedCharacters: ["甲"],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-unknown-status",
        name: undefined as unknown as string,
        description: undefined as unknown as string,
        status: "mystery" as unknown as ForeshadowingStatus,
        plantedChapter: 3,
        advancedChapters: [],
        relatedCharacters: undefined as unknown as string[],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-desc-match",
        name: "无关名称",
        description: "关于苏青的旧事",
        status: "planted",
        plantedChapter: 10,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-name-match",
        name: "苏青佩剑",
        description: "毫无关联",
        status: "advanced",
        plantedChapter: 10,
        advancedChapters: [11],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    ]

    const store: ForeshadowingStore = { items, lastUpdated: "2026-11-26T00:00:00Z" }

    // L192 (unrecognized status skipped in counts), L238 (rankB = 3 for null debtLevel), L240-241 (id.localeCompare tie-break)
    const allSorted = await runForeshadowingList("/proj", {}, { loadTracker: async () => store })
    const resolvedOrder = allSorted.items
      .filter((i) => i.status === "resolved")
      .map((i) => i.id)
    expect(resolvedOrder).toEqual(["fs-resolved-a", "fs-resolved-b"])

    // L201: status=active excludes resolved & unknown items
    const activeRes = await runForeshadowingList(
      "/proj",
      { status: "active" },
      { loadTracker: async () => store },
    )
    expect(activeRes.items.every((i) => i.status === "planted" || i.status === "advanced")).toBe(true)

    // L212: debtLevel=critical filters out items without debtInfo or non-critical level
    const critRes = await runForeshadowingList(
      "/proj",
      { debtLevel: "critical", currentChapter: 12 },
      { loadTracker: async () => store },
    )
    expect(critRes.items).toEqual([])

    // L216, L218, L219, L220 (all 3 boolean operands + false rejection)
    const charRes = await runForeshadowingList(
      "/proj",
      { character: "苏青" },
      { loadTracker: async () => store },
    )
    expect(charRes.items.map((i) => i.id).sort()).toEqual(["fs-desc-match", "fs-name-match"])
  })
})

// ============================================================================
// 9. src/lib/agent/tools/write-outline-node.ts
// ============================================================================
describe("wave3 coverage: write-outline-node", () => {
  it("covers bracket JSON check, empty outlinesDir containment guards, missing params fallbacks, quality errors/warnings-only, background FTS error log, and lexical containment guards", async () => {
    // L19: starts with '[' but does not end with ']' -> treated as plain text; valid JSON array -> converted
    const unclosed = buildOutlineNodeWriteContent("节点", "[not-closed")
    expect(unclosed).toContain("[not-closed")
    const jsonArr = buildOutlineNodeWriteContent("节点", '[{"主角":"林雾","反派":"黑衣人"}]')
    expect(jsonArr).toContain("主角：林雾")

    // L156, L223, L245: empty outlinesDir causes resolveOutlineWritePath to return null
    const emptyBaseTool = createWriteOutlineNodeTool("")
    await expect(
      emptyBaseTool.generatePreview!({
        outlineName: "ch1.md",
        nodeTitle: "t",
        nodeContent: "c",
      }),
    ).rejects.toThrow("超出允许目录范围")
    const execOutOfBounds = await emptyBaseTool.execute({
      outlineName: "ch1.md",
      nodeTitle: "t",
      nodeContent: "c",
    })
    expect(execOutOfBounds).toContain("超出允许目录范围")

    // L170, L174, L175: undefined params fallbacks
    const tool = createWriteOutlineNodeTool("/proj/outlines", { projectPath: "/proj" })
    const missingParamsRes = await tool.execute({})
    expect(missingParamsRes).toContain("不能为空")

    // L193 & L197: quality errors-only (no warnings) and warnings-only (no errors)
    hoistedOverrides.fileExists = async () => false
    hoistedOverrides.isLikelyChapterOutline = () => true
    hoistedOverrides.summarizeChapterOutlineQuality = () => ({
      valid: false,
      errors: ["缺少核心事件"],
      warnings: [],
      items: [],
    })
    const previewErrOnly = await tool.generatePreview!({
      outlineName: "第1章章纲.md",
      nodeTitle: "第1章",
      nodeContent: "测试正文",
    })
    expect(previewErrOnly).toContain("错误：")
    expect(previewErrOnly).not.toContain("警告：")

    hoistedOverrides.summarizeChapterOutlineQuality = () => ({
      valid: true,
      errors: [],
      warnings: ["钩子偏弱"],
      items: [],
    })
    const previewWarnOnly = await tool.generatePreview!({
      outlineName: "第1章章纲.md",
      nodeTitle: "第1章",
      nodeContent: "测试正文",
    })
    expect(previewWarnOnly).toContain("警告：")
    expect(previewWarnOnly).not.toContain("错误：")

    // L254-258: background syncWikiFtsAfterWrite rejection is caught and logged
    const writtenContent = buildOutlineNodeWriteContent("第1章", "内容")
    hoistedOverrides.fileExists = async () => false
    hoistedOverrides.writeFileAtomic = async () => {}
    hoistedOverrides.readFile = async () => writtenContent
    hoistedOverrides.syncWikiFtsAfterWrite = async () => {
      throw new Error("fts index busy")
    }
    const execOk = await tool.execute({
      outlineName: "ch1",
      nodeTitle: "第1章",
      nodeContent: "内容",
    })
    expect(execOk).toContain("读回验证通过")
    await Promise.resolve()
    await Promise.resolve()

    // L147-148: validateOutlineWriteTarget defensive lexical guard
    hoistedOverrides.normalizeLexicalPath = () => "."
    expect(validateOutlineWriteTarget("valid.md")).toContain("非法路径段")

    // L158-159: resolveOutlineWritePath defensive isPathInside guard
    hoistedOverrides.normalizeLexicalPath = null
    hoistedOverrides.isPathInside = () => false
    const escapeExec = await tool.execute({
      outlineName: "valid.md",
      nodeTitle: "t",
      nodeContent: "c",
    })
    expect(escapeExec).toContain("超出允许目录范围")
  })
})

// ============================================================================
// 10. src/stores/chat-store.ts
// ============================================================================
describe("wave3 coverage: chat-store", () => {
  it("covers multi-conversation stream flush & stale-drop guards, inputDraft edge branches, empty conversations pack reset, finalizeStream orphan/active, and setLastContextPack", () => {
    const store = useChatStore.getState()
    const c1 = store.createConversation()
    const c2 = store.createConversation()
    const c3 = store.createConversation()

    // L179 & L180 false: pendingStreamReplaces across 3 convs where c1 is removed before flush
    store.setStreamingContent("rep-1", c1)
    store.setStreamingContent("rep-2", c2)
    store.setStreamingContent("rep-3", c3)
    useChatStore.setState((prev) => ({
      conversations: prev.conversations.filter((c) => c.id !== c1),
      streamingContents: {},
    }))
    flushStreamTokens()
    expect(useChatStore.getState().streamingContents[c1]).toBeUndefined()
    expect(useChatStore.getState().streamingContents[c2]).toBe("rep-2")
    expect(useChatStore.getState().streamingContents[c3]).toBe("rep-3")

    // L187 & L188 false: pendingStreamTokens across 3 convs where c4 is removed before flush
    const c4 = useChatStore.getState().createConversation()
    useChatStore.getState().appendStreamToken("tok-4", c4)
    useChatStore.getState().appendStreamToken("tok-2", c2)
    useChatStore.getState().appendStreamToken("tok-3", c3)
    useChatStore.setState((prev) => ({
      conversations: prev.conversations.filter((c) => c.id !== c4),
      streamingContents: {},
    }))
    flushStreamTokens()
    expect(useChatStore.getState().streamingContents[c4]).toBeUndefined()
    expect(useChatStore.getState().streamingContents[c2]).toBe("tok-2")
    expect(useChatStore.getState().streamingContents[c3]).toBe("tok-3")

    // L308: setConversationInputDraft on unknown id
    useChatStore.getState().setConversationInputDraft("nonexistent", "abc")

    // L310, L311, L312: undefined target.inputDraft + unchanged draft early return
    useChatStore.getState().setConversations([
      { id: "c-draft", title: "T", createdAt: 1, updatedAt: 1, deAiMode: false },
    ])
    const beforeSame = useChatStore.getState().conversations
    useChatStore.getState().setConversationInputDraft("c-draft", "")
    expect(useChatStore.getState().conversations).toBe(beforeSame)

    // L319 (true branch): inputDraftsById already matches draft while target.inputDraft differs
    useChatStore.setState({
      conversations: [
        { id: "c-draft", title: "T", createdAt: 1, updatedAt: 1, deAiMode: false, inputDraft: "old" },
      ],
      inputDraftsById: { "c-draft": "new" },
    })
    const prevDraftsMap = useChatStore.getState().inputDraftsById
    useChatStore.getState().setConversationInputDraft("c-draft", "new")
    expect(useChatStore.getState().inputDraftsById).toBe(prevDraftsMap)

    // L409: setStreamingContent when conversation exists but streamingContents[id] is undefined
    useChatStore.setState({ streamingContents: {} })
    useChatStore.getState().setStreamingContent("fresh-content", "c-draft")
    flushStreamTokens("c-draft")
    expect(useChatStore.getState().streamingContents["c-draft"]).toBe("fresh-content")

    // L423: finalizeStream using activeConversationId (targetConvId omitted)
    useChatStore.getState().setActiveConversation("c-draft")
    useChatStore.getState().finalizeStream("assistant reply")
    expect(useChatStore.getState().messages.some((m) => m.content === "assistant reply")).toBe(true)

    // L426-429: finalizeStream on orphan streaming conversation cleans up streamingContents
    useChatStore.getState().startStreaming("orphan-conv")
    expect("orphan-conv" in useChatStore.getState().streamingContents).toBe(true)
    useChatStore.getState().finalizeStream("ignored", undefined, "orphan-conv")
    expect("orphan-conv" in useChatStore.getState().streamingContents).toBe(false)

    // L460 & L370: setLastContextPack and setConversations([]) clears lastContextPack
    useChatStore.getState().setLastContextPack(makeContextPack())
    expect(useChatStore.getState().lastContextPack).not.toBeNull()
    useChatStore.getState().setConversations([])
    expect(useChatStore.getState().lastContextPack).toBeNull()
  })
})

// ============================================================================
// 11. src/stores/antigravity-acp-store.ts
// ============================================================================
describe("wave3 coverage: antigravity-acp-store", () => {
  it("covers rAF & setTimeout batching, duplicate schedule guards, cancelScheduledDeltaFlush, disconnected flush guard, and mid-flush control-event race guards", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"))

    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const rafMock = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelRafMock = vi.fn((id: number) => {
      rafCallbacks.delete(id)
    })
    vi.stubGlobal("requestAnimationFrame", rafMock)
    vi.stubGlobal("cancelAnimationFrame", cancelRafMock)

    const store = useAntigravityAcpStore.getState()
    store.applyStatusSnapshot(makeAcpStatus())

    const sendChunk = (text: string, slot: "writer" | undefined = "writer"): void => {
      useAntigravityAcpStore.getState().handleAcpEvent({
        kind: "session_update",
        ...(slot ? { slot } : {}),
        params: {
          sessionId: "s-writer",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        },
      })
    }

    // 1) First chunk flushes immediately (isFirstAssistantChunk=true), sets activeAssistantId & lastDeltaFlushedAt
    sendChunk("A")
    expect(useAntigravityAcpStore.getState().slots.writer.transcript[0]?.text).toBe("A")

    // 2) Advance 10ms -> delayMs = 14 <= 16 -> schedules rAF (L403-404, L153-158)
    vi.advanceTimersByTime(10)
    sendChunk("B")
    expect(rafMock).toHaveBeenCalledTimes(1)

    // 3) Duplicate chunk while rAF pending -> hits L152 early return (deltaFlushRafId !== null)
    sendChunk("C")
    expect(rafMock).toHaveBeenCalledTimes(1)

    // 4) Execute rAF callback -> hits L154-156
    const rafId1 = [...rafCallbacks.keys()][0]!
    rafCallbacks.get(rafId1)!(0)
    expect(useAntigravityAcpStore.getState().slots.writer.transcript[0]?.text).toBe("ABC")

    // 5) Schedule rAF again, then cancel via flushAcpPendingTextDeltas -> hits L77-79 (cancelAnimationFrame)
    vi.advanceTimersByTime(10)
    sendChunk("D")
    expect(rafMock).toHaveBeenCalledTimes(2)
    flushAcpPendingTextDeltas()
    expect(cancelRafMock).toHaveBeenCalledTimes(1)
    expect(useAntigravityAcpStore.getState().slots.writer.transcript[0]?.text).toBe("ABCD")

    // 6) Advance >= 24ms -> immediate flush via L400 (now - lastDeltaFlushedAt >= 24)
    vi.advanceTimersByTime(30)
    sendChunk("E")
    expect(useAntigravityAcpStore.getState().slots.writer.transcript[0]?.text).toBe("ABCDE")

    // 7) Advance 2ms -> delayMs = 22 > 16 -> schedules setTimeout (L160-163)
    vi.advanceTimersByTime(2)
    sendChunk("F")
    // Duplicate chunk while setTimeout pending -> hits L152 early return (deltaFlushTimer !== null)
    sendChunk("G")
    vi.advanceTimersByTime(25)
    expect(useAntigravityAcpStore.getState().slots.writer.transcript[0]?.text).toBe("ABCDEFG")

    // 8) Schedule setTimeout again, then cancel via flushAcpPendingTextDeltas -> hits L73-75 (clearTimeout)
    vi.advanceTimersByTime(2)
    sendChunk("H")
    flushAcpPendingTextDeltas()
    expect(useAntigravityAcpStore.getState().slots.writer.transcript[0]?.text).toBe("ABCDEFGH")

    // 9) delayMs <= 16 when requestAnimationFrame is unavailable -> falls through to setTimeout (L153 binary-expr[1])
    vi.stubGlobal("requestAnimationFrame", undefined)
    vi.advanceTimersByTime(10)
    sendChunk("I")
    vi.advanceTimersByTime(20)
    expect(useAntigravityAcpStore.getState().slots.writer.transcript[0]?.text).toBe("ABCDEFGHI")

    // 10) L116: applyPendingTextDeltasToState when store disconnected before flush
    vi.advanceTimersByTime(2)
    sendChunk("J")
    useAntigravityAcpStore.setState((prev) => ({
      status: prev.status ? { ...prev.status, connected: false } : prev.status,
    }))
    flushAcpPendingTextDeltas()
    expect(useAntigravityAcpStore.getState().slots.writer.transcript[0]?.text).toBe("ABCDEFGHI")

    // 11) L412: store becomes disconnected during flushAcpPendingTextDeltas inside control-event handler
    useAntigravityAcpStore.getState().applyStatusSnapshot(makeAcpStatus())
    sendChunk("K")
    vi.advanceTimersByTime(2)
    sendChunk("L")
    const unsub1 = useAntigravityAcpStore.subscribe(() => {
      unsub1()
      useAntigravityAcpStore.setState((prev) => ({
        status: prev.status ? { ...prev.status, connected: false } : prev.status,
      }))
    })
    useAntigravityAcpStore.getState().handleAcpEvent({
      kind: "session_update",
      slot: "writer",
      params: {
        sessionId: "s-writer",
        update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "T", status: "in_progress" },
      },
    })
    expect(useAntigravityAcpStore.getState().status?.connected).toBe(false)

    // 12) L414: resolvedSlot becomes null during flushAcpPendingTextDeltas inside control-event handler
    useAntigravityAcpStore.getState().applyStatusSnapshot(makeAcpStatus())
    sendChunk("M")
    vi.advanceTimersByTime(2)
    sendChunk("N")
    const unsub2 = useAntigravityAcpStore.subscribe(() => {
      unsub2()
      useAntigravityAcpStore.setState((prev) => ({
        slots: {
          ...prev.slots,
          writer: { ...prev.slots.writer, sessionId: "other-session" },
        },
      }))
    })
    useAntigravityAcpStore.getState().handleAcpEvent({
      kind: "session_update",
      params: {
        sessionId: "s-writer",
        update: { sessionUpdate: "tool_call", toolCallId: "tc-2", title: "T2", status: "in_progress" },
      },
    } as AcpEventPayload)
    expect(useAntigravityAcpStore.getState().slots.writer.sessionId).toBe("other-session")
  })
})
