import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SubplotBoardStore } from "@/lib/novel/canon"
import type { EmotionLedgerStore, EmotionalArcStore } from "@/lib/novel/character"
import type { ChapterPlanView, ContextPack } from "@/lib/novel/context"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import type { OutlineModel } from "@/lib/novel/director"
import type { ForeshadowingStore } from "@/lib/novel/memory"
import type { NovelReviewResult } from "@/lib/novel/review"
import { DEFAULT_NOVEL_CONFIG, DEFAULT_RERANK_CONFIG } from "@/stores/wiki-store"
import type { McpConfig, McpServerConfig } from "./config"
import type { ContextRuntimeConfig, GoldMaterials } from "./context-inspection-projection"
import type { RemotePayload, RemoteSession } from "./remote-transport"
import type { StateBridgeDeps, StateRequestPayload, StateResponse } from "./state-bridge-types"

const mockInvoke = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
const mockListen = vi.fn<
  (event: string, handler: (event: { payload: StateRequestPayload }) => Promise<void>) => Promise<() => void>
>()

const mockConnectRemote = vi.fn<
  (projectPath: string, serverId: string, opts: { transport: "http" | "sse"; endpoint?: string }) => Promise<RemoteSession>
>()
const mockRequestRemote = vi.fn<
  (projectPath: string, serverId: string, payload: string, timeoutMs?: number) => Promise<RemotePayload>
>()
const mockCloseRemote = vi.fn<(serverId: string, projectPath?: string) => Promise<void>>()

const mockReadFile = vi.fn<(path: string) => Promise<string>>()
const mockListScopeFiles = vi.fn<(projectPath: string, scope: string) => Promise<Array<{ name: string; path: string }>>>()
const mockListChapterDrafts = vi.fn<(projectPath: string) => Promise<ChapterDraft[]>>()
const mockReadChapterDraftById = vi.fn<(projectPath: string, draftId: string) => Promise<ChapterDraft | null>>()
const mockLoadNovelSessionStatus = vi.fn<(projectPath: string) => Promise<NovelSessionStatus | null>>()
const mockLoadSubplotBoard = vi.fn<(projectPath: string) => Promise<SubplotBoardStore>>()
const mockLoadEmotionLedger = vi.fn<(projectPath: string) => Promise<EmotionLedgerStore>>()
const mockLoadEmotionalArcs = vi.fn<(projectPath: string) => Promise<EmotionalArcStore>>()
const mockLoadOutlineModel = vi.fn<(projectPath: string) => Promise<{ model: OutlineModel }>>()
const mockLoadForeshadowingTracker = vi.fn<(projectPath: string) => Promise<ForeshadowingStore>>()
const mockRunContinuityMechanicalPreflight = vi.fn<
  (projectPath: string, chapterNumber: number, options?: Record<string, unknown>) => Promise<NovelReviewResult[]>
>()
const mockBuildChapterPlan = vi.fn<(projectPath: string, chapterNumber: number) => Promise<ChapterPlanView>>()
const mockBumpDataVersion = vi.fn<() => void>()
const mockGetWikiStoreState = vi.fn<
  () => { project: { path: string } | null; bumpDataVersion: () => void }
>()
const mockStartPipelineTask = vi.fn()
const mockStartPipelineBatch = vi.fn()
const mockStartDirectorAdvanceTask = vi.fn()
const mockStartOutlineGenerationTask = vi.fn()
const mockGetPipelineTask = vi.fn()
const mockWriteChapterDraft = vi.fn()
const mockResolveFormalPath = vi.fn()
const mockGetWriter = vi.fn<
  (key: string) => { read: () => unknown; write: (v: unknown) => Promise<unknown> | unknown } | undefined
>()
const mockReadLocalStorage = vi.fn<(key: string) => string | null>()
const mockUpsertCharacterEntityFromParams = vi.fn()
const mockDispatchStateRequest = vi.fn<
  (payload: StateRequestPayload, deps: StateBridgeDeps, fallbackListDrafts: (pp: string) => Promise<ChapterDraft[]>) => Promise<StateResponse>
>()
const mockInspectContext = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => mockInvoke(cmd, args),
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: (
    event: string,
    handler: (event: { payload: StateRequestPayload }) => Promise<void>,
  ) => mockListen(event, handler),
}))

vi.mock("./remote-transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./remote-transport")>()
  return {
    ...actual,
    connectRemote: (projectPath: string, serverId: string, opts: { transport: "http" | "sse"; endpoint?: string }) =>
      mockConnectRemote(projectPath, serverId, opts),
    requestRemote: (projectPath: string, serverId: string, payload: string, timeoutMs?: number) =>
      mockRequestRemote(projectPath, serverId, payload, timeoutMs),
    closeRemote: (serverId: string, projectPath?: string) => mockCloseRemote(serverId, projectPath),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) => mockReadFile(path),
  }
})

vi.mock("@/lib/novel/host-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/host-port")>()
  return {
    ...actual,
    getWikiStorePort: () => ({ getState: () => mockGetWikiStoreState() }),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (pp: string) => mockListChapterDrafts(pp),
    readChapterDraftById: (pp: string, id: string) => mockReadChapterDraftById(pp, id),
  }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    listScopeFiles: (pp: string, scope: string) => mockListScopeFiles(pp, scope),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: (pp: string) => mockLoadNovelSessionStatus(pp),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadSubplotBoard: (pp: string) => mockLoadSubplotBoard(pp),
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadEmotionLedger: (pp: string) => mockLoadEmotionLedger(pp),
    loadEmotionalArcs: (pp: string) => mockLoadEmotionalArcs(pp),
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    loadOutlineModel: (pp: string) => mockLoadOutlineModel(pp),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: (pp: string) => mockLoadForeshadowingTracker(pp),
  }
})

vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    runContinuityMechanicalPreflight: (pp: string, ch: number, opts?: Record<string, unknown>) =>
      mockRunContinuityMechanicalPreflight(pp, ch, opts),
  }
})

vi.mock("@/lib/novel/planning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning")>()
  return {
    ...actual,
    buildChapterPlan: (pp: string, ch: number) => mockBuildChapterPlan(pp, ch),
  }
})

vi.mock("./draft-actions", () => ({
  writeChapterDraft: (...args: unknown[]) => mockWriteChapterDraft(...args),
  resolveFormalPath: (...args: unknown[]) => mockResolveFormalPath(...args),
}))

vi.mock("./pipeline-tasks", () => ({
  startPipelineTask: (...args: unknown[]) => mockStartPipelineTask(...args),
  startPipelineBatch: (...args: unknown[]) => mockStartPipelineBatch(...args),
  startDirectorAdvanceTask: (...args: unknown[]) => mockStartDirectorAdvanceTask(...args),
  startOutlineGenerationTask: (...args: unknown[]) => mockStartOutlineGenerationTask(...args),
  getPipelineTask: (...args: unknown[]) => mockGetPipelineTask(...args),
}))

vi.mock("./settings-writers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./settings-writers")>()
  return {
    ...actual,
    getWriter: (key: string) => mockGetWriter(key),
  }
})

vi.mock("./state-bridge-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./state-bridge-ops")>()
  return {
    ...actual,
    readLocalStorage: (key: string) => mockReadLocalStorage(key),
    upsertCharacterEntityFromParams: (...args: unknown[]) => mockUpsertCharacterEntityFromParams(...args),
  }
})

vi.mock("./state-bridge-handlers", () => ({
  dispatchStateRequest: (
    payload: StateRequestPayload,
    deps: StateBridgeDeps,
    fallbackListDrafts: (pp: string) => Promise<ChapterDraft[]>,
  ) => mockDispatchStateRequest(payload, deps, fallbackListDrafts),
}))

vi.mock("./context-inspection", () => ({
  inspectContext: (...args: unknown[]) => mockInspectContext(...args),
}))

import { runLifecycleFlushes } from "@/lib/lifecycle-flush"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  createPrepareWriteCache,
  MAX_PREPARE_CACHE_ENTRIES,
  PREPARE_CACHE_TTL_MS,
  runPrepareWriteContext,
  type PrepareWriteContextDeps,
} from "./context-inspection-prepare"
import { runAuditLongformHealth } from "./phase3-read-tools"
import {
  acquirePooledMcpConnector,
  closeAllPooledMcpConnectors,
  MAX_POOLED_CONNECTORS,
  RealMcpConnector,
} from "./real-connector"
import { SETTINGS_CATALOG } from "./settings-catalog"
import { handleStateRequest, installStateBridge, STATE_REQUEST_EVENT } from "./state-bridge"
import {
  assertStdioJsonNoTechLeak,
  auditStdioMcpPayload,
  extractStructuredJsonSegments,
} from "./stdio-audit-guard"
import {
  JsonRpcClient,
  JsonRpcTransportError,
  type StdioTransport,
} from "./transport/json-rpc"
import { TauriRemoteMcpTransport } from "./transport/remote"
import { TauriStdioTransport } from "./transport/stdio"

function makeRemoteSession(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    server_id: "remote",
    transport: "http",
    endpoint: "",
    credential_present: false,
    opt_in: true,
    ...overrides,
  }
}

function makeRemotePayload(overrides: Partial<RemotePayload> = {}): RemotePayload {
  return {
    server_id: "remote",
    transport: "http",
    body: "",
    audit_pending: true,
    origin: "",
    ...overrides,
  }
}

function makeServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "srv-1",
    name: "Test MCP",
    enabled: true,
    transport: "stdio",
    command: "node",
    args: ["server.js"],
    license: "MIT",
    tools: [],
    ...overrides,
  }
}

function makeConfig(overrides: Partial<ContextRuntimeConfig> = {}): ContextRuntimeConfig {
  return {
    novelMode: true,
    novelConfig: {
      ...DEFAULT_NOVEL_CONFIG,
      chapterTargetChars: 3500,
      hardInjectEnabled: true,
      temporalFactsEnabled: true,
    },
    llmConfig: {
      provider: "openai",
      apiKey: "sk-test",
      model: "gpt-4o-mini",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
      httpConnectTimeoutMs: 10_000,
    },
    embeddingConfig: {
      enabled: false,
      endpoint: "http://embed.local/v1/embeddings",
      apiKey: "sk-embed",
      model: "embed-1",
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

function makePack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "准备写作第1章",
    chapterGoal: "建立开篇冲突",
    outline: "第一章：主角苏醒于古庙。",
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

function makeDraft(overrides: Partial<ChapterDraft> & { id: string; content: string }): ChapterDraft {
  return {
    chapterName: "第2章",
    status: "draft",
    createdAt: 1_700_000_000_000,
    revisionRound: 0,
    ...overrides,
  }
}

function makePlanView(chapterNumber = 1): ChapterPlanView {
  return {
    chapterNumber,
    chapterGoal: "推进主线",
    coreScene: "雨夜对峙",
    keyBeat: "揭示旧约",
    characterArcNotes: [],
    foreshadowingHints: [],
    subplotReminders: [],
  } as unknown as ChapterPlanView
}

function makeEmptyGold(): GoldMaterials {
  return {
    merged: [],
    bySource: { project: [], global: [], builtin: [] },
  } as unknown as GoldMaterials
}

function makeEmptyHealthFixtures() {
  const foreshadowing: ForeshadowingStore = { items: [], lastUpdated: "" }
  const subplotBoard: SubplotBoardStore = { items: [], lastUpdated: "" }
  const emotionLedger: EmotionLedgerStore = { entries: [], lastUpdated: "" }
  const emotionalArcs: EmotionalArcStore = { beats: [], lastUpdated: "" }
  const outlineModel: OutlineModel = {
    schemaVersion: 2,
    updatedAt: "2026-01-01T00:00:00Z",
    volumes: [
      {
        number: 1,
        title: "第一卷",
        arc: "",
        chapters: [
          {
            id: "v01c001",
            volume: 1,
            chapter: 1,
            title: "第一章",
            pov: "",
            arc: "",
            entities: [],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: [], emotion: "" },
            updatedAt: "2026-01-01T00:00:00Z",
          },
          {
            id: "v01c002",
            volume: 1,
            chapter: 2,
            title: "第二章",
            pov: "",
            arc: "",
            entities: [],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: [], emotion: "" },
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      },
    ],
  }
  return { foreshadowing, subplotBoard, emotionLedger, emotionalArcs, outlineModel }
}

describe("mcp-wave2 coverage", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockGetWikiStoreState.mockReturnValue({
      project: { path: "/proj/book" },
      bumpDataVersion: mockBumpDataVersion,
    })
    mockCloseRemote.mockResolvedValue(undefined)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await closeAllPooledMcpConnectors()
  })

  describe("transport/remote.ts", () => {
    it("handles connect, send, receive queue/waiter, origin tracking, timeout, and close", async () => {
      mockConnectRemote.mockResolvedValueOnce(
        makeRemoteSession({
          server_id: "r1",
          transport: "http",
          endpoint: "https://remote.example/mcp",
        }),
      )
      mockRequestRemote
        .mockResolvedValueOnce(
          makeRemotePayload({ body: '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', origin: "https://edge.example" }),
        )
        .mockResolvedValueOnce(makeRemotePayload({ body: "", origin: "" }))
        .mockResolvedValueOnce(makeRemotePayload({ body: '{"ignored":true}', origin: "" }))

      const t = new TauriRemoteMcpTransport({
        projectPath: "/proj",
        serverId: "r1",
        transport: "http",
        endpoint: "  https://init.example/mcp  ",
        timeoutMs: 5000,
      })
      expect(t.getLastOrigin()).toBe("https://init.example/mcp")

      // 并发 send 共享 connectPromise；首条带 id 的响应先进入等待 waiter（含 timer 清理）
      const waitP = t.receive(500)
      await t.send('{"jsonrpc":"2.0","id":1,"method":"ping"}')
      await expect(waitP).resolves.toBe('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}')
      expect(t.getLastOrigin()).toBe("https://edge.example")

      // 通知（无 id）与非 JSON 载荷（hasJsonRpcId catch 分支）不入队
      await t.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')
      await t.send("not-json")

      // receive 超时返回 null
      vi.useFakeTimers()
      const timedOut = t.receive(50)
      await vi.advanceTimersByTimeAsync(50)
      await expect(timedOut).resolves.toBeNull()
      vi.useRealTimers()

      // 无 waiter 时入队并从队列取出
      mockRequestRemote.mockResolvedValueOnce(makeRemotePayload({ body: '{"jsonrpc":"2.0","id":2,"result":2}' }))
      await t.send('{"jsonrpc":"2.0","id":2,"method":"m"}')
      await expect(t.receive()).resolves.toBe('{"jsonrpc":"2.0","id":2,"result":2}')

      // 无 timeoutMs 的 waiter 被 enqueueResponse 唤醒（覆盖 L101 if:1 与 L198 if:1）
      mockRequestRemote.mockResolvedValueOnce(makeRemotePayload({ body: '{"jsonrpc":"2.0","id":22,"result":22}' }))
      const waitNoTimer = t.receive()
      await t.send('{"jsonrpc":"2.0","id":22,"method":"m2"}')
      await expect(waitNoTimer).resolves.toBe('{"jsonrpc":"2.0","id":22,"result":22}')

      // close 时拒绝挂起的 waiter（带 timer）并幂等返回同一 closePromise
      const pendingWaiter = t.receive(10_000)
      const c1 = t.close()
      const c2 = t.close()
      await expect(pendingWaiter).rejects.toThrow("MCP 远程传输已关闭")
      await Promise.all([c1, c2])
      expect(mockCloseRemote).toHaveBeenCalledWith("r1", "/proj")

      // 未连接且无 timer 的 waiter 在 close 时被拒绝（覆盖 L220 if:1 与 L226 if:1）
      const tIdle = new TauriRemoteMcpTransport({ projectPath: "/proj", serverId: "r-idle", transport: "http" })
      const idleWaiter = tIdle.receive()
      const closeIdle = tIdle.close()
      await expect(idleWaiter).rejects.toThrow("MCP 远程传输已关闭")
      await closeIdle

      // 关闭后 send/receive/request 均抛错
      await expect(t.send('{"jsonrpc":"2.0","id":3,"method":"x"}')).rejects.toThrow("MCP 远程传输已关闭")
      await expect(t.receive()).rejects.toThrow("MCP 远程传输已关闭")
    })

    it("handles connect failures, close during connect/send/request, and AbortSignal in request()", async () => {
      // connect 失败后清除 connectPromise 允许重试
      const t = new TauriRemoteMcpTransport({
        projectPath: "/proj",
        serverId: "r2",
        transport: "sse",
      })
      expect(t.getLastOrigin()).toBeUndefined()
      mockConnectRemote.mockRejectedValueOnce(new Error("connect boom"))
      await expect(t.request("1", '{"jsonrpc":"2.0","id":1,"method":"init"}')).rejects.toThrow("connect boom")

      // pre-aborted signal
      const preAc = new AbortController()
      preAc.abort()
      await expect(t.request("1", "{}", 1000, preAc.signal)).rejects.toMatchObject({ name: "AbortError" })

      // signal 在 ensureConnected 期间中止
      let resolveConnect!: (s: RemoteSession) => void
      mockConnectRemote.mockImplementationOnce(
        () => new Promise<RemoteSession>((resolve) => { resolveConnect = resolve }),
      )
      const midAc = new AbortController()
      const reqDuringConnect = t.request("2", "{}", 1000, midAc.signal)
      await vi.waitFor(() => {
        expect(typeof resolveConnect).toBe("function")
      })
      midAc.abort()
      resolveConnect(makeRemoteSession({ server_id: "r2", transport: "sse", endpoint: "https://sse.example" }))
      await expect(reqDuringConnect).rejects.toMatchObject({ name: "AbortError" })

      // 无 signal 与有 signal 的正常 request + origin 更新
      mockRequestRemote.mockResolvedValueOnce(makeRemotePayload({ body: '{"ok":1}', origin: "https://o1" }))
      await expect(t.request("3", "{}")).resolves.toBe('{"ok":1}')
      expect(t.getLastOrigin()).toBe("https://o1")

      const okAc = new AbortController()
      mockRequestRemote.mockResolvedValueOnce(makeRemotePayload({ body: '{"ok":2}', origin: "https://o2" }))
      await expect(t.request("4", "{}", 2000, okAc.signal)).resolves.toBe('{"ok":2}')
      expect(t.getLastOrigin()).toBe("https://o2")

      // requestRemote 进行中触发 signal abort
      const abortReqAc = new AbortController()
      let markInflightEntered!: () => void
      const inflightEntered = new Promise<void>((r) => { markInflightEntered = r })
      mockRequestRemote.mockImplementationOnce(
        () => new Promise<RemotePayload>(() => { markInflightEntered() }),
      )
      const inflightReq = t.request("5", "{}", 2000, abortReqAc.signal)
      await inflightEntered
      abortReqAc.abort()
      await expect(inflightReq).rejects.toMatchObject({ name: "AbortError" })

      // send 进行中关闭传输
      let resolveSendReq!: (r: RemotePayload) => void
      let markSendEntered!: () => void
      const sendEntered = new Promise<void>((r) => { markSendEntered = r })
      mockRequestRemote.mockImplementationOnce(
        () => new Promise<RemotePayload>((resolve) => {
          resolveSendReq = resolve
          markSendEntered()
        }),
      )
      const sendP = t.send('{"jsonrpc":"2.0","id":6,"method":"m"}')
      await sendEntered
      const closeP = t.close()
      resolveSendReq(makeRemotePayload({ body: '{"jsonrpc":"2.0","id":6,"result":1}' }))
      await expect(sendP).rejects.toThrow("MCP 远程传输已关闭")
      await closeP

      // connect 进行中关闭传输（覆盖 closeRemote cleanup 失败告警分支）
      const t3 = new TauriRemoteMcpTransport({ projectPath: "/proj", serverId: "r3", transport: "http" })
      let resolveC3!: (s: RemoteSession) => void
      mockConnectRemote.mockImplementationOnce(
        () => new Promise<RemoteSession>((resolve) => { resolveC3 = resolve }),
      )
      mockCloseRemote.mockRejectedValueOnce(new Error("cleanup err"))
      const req3 = t3.request("1", "{}")
      await vi.waitFor(() => {
        expect(typeof resolveC3).toBe("function")
      })
      const close3 = t3.close()
      resolveC3(makeRemoteSession({ server_id: "r3", transport: "http" }))
      await expect(req3).rejects.toThrow("MCP 远程传输已关闭")
      await close3

      // request 进行中关闭传输（覆盖 L180-182）
      const t4 = new TauriRemoteMcpTransport({ projectPath: "/proj", serverId: "r4", transport: "http" })
      mockConnectRemote.mockResolvedValueOnce(makeRemoteSession({ server_id: "r4", transport: "http" }))
      let resolveR4!: (r: RemotePayload) => void
      let markR4Entered!: () => void
      const r4Entered = new Promise<void>((r) => { markR4Entered = r })
      mockRequestRemote.mockImplementationOnce(
        () => new Promise<RemotePayload>((resolve) => {
          resolveR4 = resolve
          markR4Entered()
        }),
      )
      const req4 = t4.request("1", "{}")
      await r4Entered
      const close4 = t4.close()
      resolveR4(makeRemotePayload({ body: '{"ok":4}' }))
      await expect(req4).rejects.toThrow("MCP 远程传输已关闭")
      await close4

      // 已连接传输在 send()/request() 等待已就绪 connectPromise 微任务期间关闭（覆盖 L112-113、L144-145）
      const t5 = new TauriRemoteMcpTransport({ projectPath: "/proj", serverId: "r5", transport: "http" })
      mockConnectRemote.mockResolvedValueOnce(makeRemoteSession({ server_id: "r5", transport: "http" }))
      mockRequestRemote.mockResolvedValueOnce(makeRemotePayload({ body: '{"ok":5}' }))
      await expect(t5.request("init", "{}")).resolves.toBe('{"ok":5}')
      const sendCloseRace = t5.send('{"jsonrpc":"2.0","id":7,"method":"m"}')
      const c5 = t5.close()
      await expect(sendCloseRace).rejects.toThrow("MCP 远程传输已关闭")
      await c5

      const t6 = new TauriRemoteMcpTransport({ projectPath: "/proj", serverId: "r6", transport: "http" })
      mockConnectRemote.mockResolvedValueOnce(makeRemoteSession({ server_id: "r6", transport: "http" }))
      mockRequestRemote.mockResolvedValueOnce(makeRemotePayload({ body: '{"ok":6}' }))
      await expect(t6.request("init", "{}")).resolves.toBe('{"ok":6}')
      // requestRemote 同步触发 signal.abort()（覆盖 L164-166）
      const syncAc = new AbortController()
      mockRequestRemote.mockImplementationOnce(() => {
        syncAc.abort()
        return new Promise<RemotePayload>(() => {})
      })
      await expect(t6.request("sync-ab", "{}", 1000, syncAc.signal)).rejects.toMatchObject({ name: "AbortError" })
      const reqCloseRace = t6.request("race", "{}")
      const c6 = t6.close()
      await expect(reqCloseRace).rejects.toThrow("MCP 远程传输已关闭")
      await c6

      // D9.1: 服务端主动推送的 JSON-RPC 通知提取（单包、批包、SSE data 帧、坏帧容错与抛错隔离）
      const receivedNotifs: Array<{ method: string; params?: unknown }> = []
      const tNotif = new TauriRemoteMcpTransport({
        projectPath: "/proj",
        serverId: "r-notif",
        transport: "sse",
        onNotification: (n) => {
          receivedNotifs.push(n)
          if (n.method === "notifications/throw") {
            throw new Error("listener boom")
          }
        },
      })
      mockConnectRemote.mockResolvedValueOnce(makeRemoteSession({ server_id: "r-notif", transport: "sse" }))
      mockRequestRemote
        .mockResolvedValueOnce(
          makeRemotePayload({
            body: JSON.stringify([
              { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
              { jsonrpc: "2.0", method: "notifications/throw", params: { step: 1 } },
              { jsonrpc: "2.0", id: 1, result: { ok: true } },
            ]),
          }),
        )
        .mockResolvedValueOnce(
          makeRemotePayload({
            body: [
              'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":50}}',
              "data: not-valid-json",
              "data: [DONE]",
            ].join("\n"),
          }),
        )
        .mockResolvedValueOnce(makeRemotePayload({ body: "   " }))
      await tNotif.request("1", '{"jsonrpc":"2.0","id":1,"method":"ping"}')
      await tNotif.request("2", '{"jsonrpc":"2.0","id":2,"method":"ping"}')
      await tNotif.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')
      expect(receivedNotifs).toEqual([
        { method: "notifications/tools/list_changed" },
        { method: "notifications/throw", params: { step: 1 } },
        { method: "notifications/progress", params: { p: 50 } },
      ])
      await tNotif.close()
    })
  })

  describe("transport/stdio.ts", () => {
    it("spawns with auto-register on MCP_STDIO_NOT_REGISTERED, writes, reads, cancels, and closes", async () => {
      const transport = new TauriStdioTransport({ command: "node", args: ["a.js"], cwd: "/proj", env: { A: "1" } })

      // 首次 spawn 报字符串 / Error / 对象形式的 NOT_REGISTERED -> 自动 register 后重试成功
      mockInvoke
        .mockRejectedValueOnce("MCP_STDIO_NOT_REGISTERED: not allowed")
        .mockResolvedValueOnce({ tuple_sha256: "abc" })
        .mockResolvedValueOnce(101)
      expect(await transport.start()).toBe(101)
      // 再次 start 直接复用 pid
      expect(await transport.start()).toBe(101)
      expect(mockInvoke).toHaveBeenCalledWith("mcp_stdio_register", expect.any(Object))

      // send
      mockInvoke.mockResolvedValueOnce(undefined)
      await transport.send('{"jsonrpc":"2.0","method":"ping"}')
      expect(mockInvoke).toHaveBeenLastCalledWith("mcp_stdio_write", { pid: 101, data: '{"jsonrpc":"2.0","method":"ping"}' })

      // cancelRead 无活跃读时返回 false
      expect(await transport.cancelRead()).toBe(false)

      // receive + cancelRead 并发
      let resolveRead!: (v: string | null) => void
      mockInvoke.mockImplementationOnce((cmd) => {
        if (cmd === "mcp_stdio_read") {
          return new Promise<string | null>((resolve) => { resolveRead = resolve })
        }
        return Promise.resolve(true)
      })
      mockInvoke.mockResolvedValueOnce(true)
      const readP = transport.receive(1000)
      await Promise.resolve()
      expect(await transport.cancelRead()).toBe(true)
      resolveRead('{"ok":true}')
      await expect(readP).resolves.toBe('{"ok":true}')

      // close 时存在活跃读（且 cancel_read 失败时告警继续 kill）
      mockInvoke.mockImplementationOnce(() => new Promise<string | null>(() => {}))
      void transport.receive(1000)
      await Promise.resolve()
      mockInvoke.mockRejectedValueOnce(new Error("cancel fail"))
      mockInvoke.mockResolvedValueOnce(undefined)
      await transport.close()
      expect(mockInvoke).toHaveBeenLastCalledWith("mcp_stdio_kill", { pid: 101 })

      // 关闭后再 start 抛错
      await expect(transport.start()).rejects.toThrow("MCP stdio 传输已关闭")
    })

    it("covers error variants in isNotRegisteredError, request() abort paths, and close during pending start", async () => {
      // Error 实例触发 auto-register
      const tErr = new TauriStdioTransport({ command: "node" })
      mockInvoke
        .mockRejectedValueOnce(new Error("MCP_STDIO_NOT_REGISTERED"))
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(201)
      expect(await tErr.start()).toBe(201)

      // 对象 { message } 触发 auto-register
      const tObj = new TauriStdioTransport({ command: "node" })
      mockInvoke
        .mockRejectedValueOnce({ message: "MCP_STDIO_NOT_REGISTERED" })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(202)
      expect(await tObj.start()).toBe(202)

      // 非注册类原始值错误（如数字）直接透传并清除 startPromise
      const tNonReg = new TauriStdioTransport({ command: "node" })
      mockInvoke.mockRejectedValueOnce(404)
      await expect(tNonReg.start()).rejects.toBe(404)
      // 从未启动成功时 close 直接返回
      await tNonReg.close()

      // request()：pre-abort、无 signal 成功、有 signal 成功、有 signal 中途 abort（cancel_request 失败也告警）
      const acPre = new AbortController()
      acPre.abort()
      await expect(tErr.request("1", "{}", 1000, acPre.signal)).rejects.toMatchObject({ name: "AbortError" })

      mockInvoke.mockResolvedValueOnce('{"result":1}')
      await expect(tErr.request("1", "{}", 1000)).resolves.toBe('{"result":1}')

      const acOk = new AbortController()
      mockInvoke.mockResolvedValueOnce('{"result":2}')
      await expect(tErr.request("2", "{}", 1000, acOk.signal)).resolves.toBe('{"result":2}')

      const acMid = new AbortController()
      mockInvoke.mockImplementationOnce(() => new Promise<string>(() => {}))
      mockInvoke.mockRejectedValueOnce(new Error("cancel req fail"))
      const midReq = tErr.request("3", "{}", 1000, acMid.signal)
      await Promise.resolve()
      acMid.abort()
      await expect(midReq).rejects.toMatchObject({ name: "AbortError" })

      // invoke 同步触发 signal.abort()（覆盖 L137-139）
      const acSync = new AbortController()
      mockInvoke.mockImplementationOnce(() => {
        acSync.abort()
        return new Promise<string>(() => {})
      })
      await expect(tErr.request("3b", "{}", 1000, acSync.signal)).rejects.toMatchObject({ name: "AbortError" })

      // 无活跃读直接 close
      mockInvoke.mockResolvedValueOnce(undefined)
      await tErr.close()

      // start() 进行中 signal 中止（覆盖 L127-129）
      const tStartAbort = new TauriStdioTransport({ command: "node" })
      let resolveSpawn!: (pid: number) => void
      mockInvoke.mockImplementationOnce(() => new Promise<number>((resolve) => { resolveSpawn = resolve }))
      const acStart = new AbortController()
      const startReq = tStartAbort.request("4", "{}", 1000, acStart.signal)
      await vi.waitFor(() => expect(resolveSpawn).toBeTypeOf("function"))
      acStart.abort()
      resolveSpawn(303)
      await expect(startReq).rejects.toMatchObject({ name: "AbortError" })

      // start() 进行中 close（kill cleanup 失败告警分支 + close awaiting rejected startPromise）
      const tCloseStart = new TauriStdioTransport({ command: "node" })
      let resolveSpawn2!: (pid: number) => void
      mockInvoke.mockImplementationOnce(() => new Promise<number>((resolve) => { resolveSpawn2 = resolve }))
      mockInvoke.mockRejectedValueOnce(new Error("kill err"))
      const startP = tCloseStart.start()
      await vi.waitFor(() => expect(resolveSpawn2).toBeTypeOf("function"))
      const closeP = tCloseStart.close()
      resolveSpawn2(404)
      await expect(startP).rejects.toThrow("MCP stdio 传输已关闭")
      await closeP

      // D9.1: stdio 事件订阅、early buffer 冲洗、pid 过滤、非法载荷、回调抛错、listen 失败与关闭竞态
      let capturedListener: ((event: { payload: unknown }) => void) | undefined
      const unlistenSpy = vi.fn()
      mockListen.mockImplementationOnce(async (_evt, cb) => {
        capturedListener = cb as (event: { payload: unknown }) => void
        return unlistenSpy
      })
      const tEvt = new TauriStdioTransport({ command: "node" })
      const lines: string[] = []
      const unsub = tEvt.onNotification((line) => {
        lines.push(line)
        if (line.includes("boom")) throw new Error("cb boom")
      })
      let resolveSpawnEvt!: (pid: number) => void
      mockInvoke.mockImplementationOnce(() => new Promise<number>((resolve) => { resolveSpawnEvt = resolve }))
      const startEvtP = tEvt.start()
      await vi.waitFor(() => expect(capturedListener).toBeTypeOf("function"))
      await vi.waitFor(() => expect(resolveSpawnEvt).toBeTypeOf("function"))
      // pid 尚未就绪时缓冲 early events，并过滤非法 payload
      capturedListener!({ payload: null })
      capturedListener!({ payload: { pid: 505, line: '{"method":"early-match"}' } })
      capturedListener!({ payload: { pid: 999, line: '{"method":"other-pid"}' } })
      resolveSpawnEvt(505)
      await startEvtP
      // pid 就绪后实时分发 + 回调抛错隔离
      capturedListener!({ payload: { pid: 999, line: '{"method":"ignored"}' } })
      capturedListener!({ payload: { pid: 505, line: '{"method":"boom"}' } })
      expect(lines).toEqual(['{"method":"early-match"}', '{"method":"boom"}'])
      unsub()
      mockInvoke.mockResolvedValueOnce(undefined)
      await tEvt.close()
      expect(unlistenSpy).toHaveBeenCalledTimes(1)

      // listen 失败时降级告警且不阻断 spawn
      mockListen.mockRejectedValueOnce(new Error("no tauri event bridge"))
      mockInvoke.mockResolvedValueOnce(606)
      const tNoEvt = new TauriStdioTransport({ command: "node" })
      expect(await tNoEvt.start()).toBe(606)
      mockInvoke.mockResolvedValueOnce(undefined)
      await tNoEvt.close()

      // listen 尚未 resolve 时 close() 触发即时 unlisten
      let resolveLateListen!: (fn: () => void) => void
      const lateUnlisten = vi.fn()
      mockListen.mockImplementationOnce(() => new Promise((resolve) => { resolveLateListen = resolve }))
      mockInvoke.mockResolvedValueOnce(707).mockResolvedValueOnce(undefined)
      const tLateClose = new TauriStdioTransport({ command: "node" })
      const lateStartP = tLateClose.start()
      const lateCloseP = tLateClose.close()
      resolveLateListen(lateUnlisten)
      await expect(lateStartP).rejects.toThrow("MCP stdio 传输已关闭")
      await lateCloseP
      expect(lateUnlisten).toHaveBeenCalledTimes(1)
    })
  })

  describe("transport/json-rpc.ts", () => {
    it("covers pipelined transport.request path including errors, notifications, id mismatch, and response extraction", async () => {
      const notifications: Array<{ method: string; params?: unknown; id?: unknown }> = []
      const reqMock = vi.fn<
        (requestId: string, data: string, timeoutMs?: number, signal?: AbortSignal) => Promise<string>
      >()
      const closeMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
      const transport: StdioTransport = {
        send: vi.fn().mockResolvedValue(undefined),
        receive: vi.fn().mockResolvedValue(null),
        request: reqMock,
        close: closeMock,
      }
      const client = new JsonRpcClient(transport, {
        onNotification: (n) => notifications.push(n),
      })
      const unsubThrow = client.onNotification(() => {
        throw new Error("handler boom")
      })

      // pre-aborted signal
      const preAc = new AbortController()
      preAc.abort()
      await expect(client.call("m", undefined, 1000, preAc.signal)).rejects.toMatchObject({ name: "AbortError" })

      // 正常无 params / 带 params
      reqMock.mockResolvedValueOnce('{"jsonrpc":"2.0","id":1,"result":{"v":1}}')
      await expect(client.call("ping")).resolves.toEqual({ v: 1 })
      reqMock.mockResolvedValueOnce('{"jsonrpc":"2.0","id":2,"error":null,"result":"ok"}')
      await expect(client.call("echo", { a: 1 })).resolves.toBe("ok")

      // transport.request 抛出 AbortError / JsonRpcTransportError / 普通错误
      const abortErr = new Error("aborted")
      abortErr.name = "AbortError"
      reqMock.mockRejectedValueOnce(abortErr)
      await expect(client.call("m")).rejects.toMatchObject({ name: "AbortError" })

      reqMock.mockRejectedValueOnce(new JsonRpcTransportError("custom transport err"))
      await expect(client.call("m")).rejects.toThrow("custom transport err")

      reqMock.mockRejectedValueOnce("raw string err")
      await expect(client.call("m")).rejects.toThrow("raw string err")

      // 空行超时、非法 JSON、非对象 JSON
      reqMock.mockResolvedValueOnce("")
      await expect(client.call("m")).rejects.toThrow("MCP 调用超时")
      reqMock.mockResolvedValueOnce("not-json")
      await expect(client.call("m")).rejects.toThrow("MCP 返回格式无法解析")
      reqMock.mockResolvedValueOnce("[]")
      await expect(client.call("m")).rejects.toThrow("MCP 返回空批处理响应")

      // 服务端通知帧 -> emitNotification（同时覆盖异常 handler 捕错）并抛非响应错误
      reqMock.mockResolvedValueOnce('{"jsonrpc":"2.0","method":"notifications/progress","params":{"p":1},"id":99}')
      await expect(client.call("m")).rejects.toThrow("MCP 收到服务端消息而非响应")
      expect(notifications).toHaveLength(1)
      unsubThrow()

      // ID 不匹配
      reqMock.mockResolvedValueOnce('{"jsonrpc":"2.0","id":999,"result":1}')
      await expect(client.call("m")).rejects.toThrow("MCP 响应 ID 不匹配")

      // extractResponseResult 各种非法/错误响应（先查当前 nextId=11）
      reqMock.mockResolvedValueOnce('{"jsonrpc":"2.0","id":11,"method":"bad","result":1}')
      await expect(client.call("m")).rejects.toThrow("MCP 响应格式无效")

      reqMock.mockResolvedValueOnce('{"jsonrpc":"2.0","id":12,"error":{"code":-32000,"message":"boom","data":{"d":1}}}')
      await expect(client.call("m")).rejects.toMatchObject({
        name: "JsonRpcServerError",
        message: "boom",
        code: -32000,
        data: { d: 1 },
      })

      reqMock.mockResolvedValueOnce('{"jsonrpc":"2.0","id":13,"error":{"code":-32001}}')
      await expect(client.call("m")).rejects.toThrow("MCP 调用失败：m")

      reqMock.mockResolvedValueOnce('{"jsonrpc":"2.0","id":14,"error":"bad-error-primitive"}')
      await expect(client.call("m")).rejects.toThrow("MCP 响应错误对象无效")

      await client.close()
      expect(closeMock).toHaveBeenCalledTimes(1)
    })

    it("covers serial send/receive path including notifications, mismatched IDs, timeouts, aborts, and notify()", async () => {
      const sendMock = vi.fn<(data: string) => Promise<void>>().mockResolvedValue(undefined)
      const receiveMock = vi.fn<(timeoutMs?: number) => Promise<string | null>>()
      const cancelReadMock = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
      const transport: StdioTransport = {
        send: sendMock,
        receive: receiveMock,
        cancelRead: cancelReadMock,
        close: vi.fn().mockResolvedValue(undefined),
      }
      const receivedNotifs: string[] = []
      const client = new JsonRpcClient(transport, {
        onNotification: (n) => receivedNotifs.push(n.method),
      })

      // 串口路径先收到 notification 帧、再收到不匹配 id 帧、最后收到正确响应
      receiveMock
        .mockResolvedValueOnce('{"jsonrpc":"2.0","method":"notifications/log","params":{"m":1}}')
        .mockResolvedValueOnce('{"jsonrpc":"2.0","id":999,"result":"stale"}')
        .mockResolvedValueOnce('{"jsonrpc":"2.0","id":1,"result":{"done":true}}')
      await expect(client.call("run", { x: 1 }, 5000)).resolves.toEqual({ done: true })
      expect(receivedNotifs).toEqual(["notifications/log"])

      // send 抛出 JsonRpcTransportError 与普通 Error；后续队列仍可继续（serialTail 兜底）
      sendMock.mockRejectedValueOnce(new JsonRpcTransportError("send transport err"))
      await expect(client.call("s1")).rejects.toThrow("send transport err")
      sendMock.mockRejectedValueOnce(new Error("send raw err"))
      await expect(client.call("s2")).rejects.toThrow("send raw err")

      // receive 返回 null、非法 JSON、非对象 JSON
      receiveMock.mockResolvedValueOnce(null)
      await expect(client.call("t1")).rejects.toThrow("MCP 调用超时")
      receiveMock.mockResolvedValueOnce("{bad")
      await expect(client.call("t2")).rejects.toThrow("MCP 返回格式无法解析")
      receiveMock.mockResolvedValueOnce("123")
      await expect(client.call("t3")).rejects.toThrow("MCP 返回格式无法解析")

      // receive 抛出 JsonRpcTransportError 与普通 Error
      receiveMock.mockRejectedValueOnce(new JsonRpcTransportError("recv transport"))
      await expect(client.call("r1")).rejects.toThrow("recv transport")
      receiveMock.mockRejectedValueOnce(new Error("recv raw"))
      await expect(client.call("r2")).rejects.toThrow("recv raw")

      // attempt > 0 且 remaining <= 0 超时（timeoutMs=0 且第一帧为 notification）
      receiveMock.mockResolvedValueOnce('{"jsonrpc":"2.0","method":"notifications/tick"}')
      await expect(client.call("deadline", undefined, 0)).rejects.toThrow("MCP 调用超时")

      // 带 signal：正常完成 + 中途 abort 触发 cancelRead（含 cancelRead 失败分支）
      const okAc = new AbortController()
      receiveMock.mockResolvedValueOnce('{"jsonrpc":"2.0","id":10,"result":"sig-ok"}')
      await expect(client.call("sigOk", undefined, 5000, okAc.signal)).resolves.toBe("sig-ok")

      const abortAc = new AbortController()
      receiveMock.mockImplementationOnce(() => new Promise<string | null>(() => {}))
      cancelReadMock.mockRejectedValueOnce(new Error("cancelRead err"))
      const abortCall = client.call("sigAbort", undefined, 5000, abortAc.signal)
      await Promise.resolve()
      await Promise.resolve()
      abortAc.abort()
      await expect(abortCall).rejects.toMatchObject({ name: "AbortError" })

      // 排队等待 serialTail 时被 abort（覆盖 L220）+ 帧间被 abort（覆盖 L238）
      let releaseFirst!: (v: string | null) => void
      let markFirstEntered!: () => void
      const firstEntered = new Promise<void>((r) => { markFirstEntered = r })
      receiveMock.mockImplementationOnce(
        () => new Promise<string | null>((resolve) => {
          releaseFirst = resolve
          markFirstEntered()
        }),
      )
      const q1 = client.call("q1", undefined, 5000)
      const q2Ac = new AbortController()
      const q2 = client.call("q2", undefined, 5000, q2Ac.signal)
      await firstEntered
      q2Ac.abort()
      releaseFirst('{"jsonrpc":"2.0","id":12,"result":"first"}')
      await expect(q1).resolves.toBe("first")
      await expect(q2).rejects.toMatchObject({ name: "AbortError" })

      const loopAc = new AbortController()
      receiveMock.mockImplementationOnce(async () => {
        loopAc.abort()
        return '{"jsonrpc":"2.0","method":"notifications/mid"}'
      })
      await expect(client.call("loopAbort", undefined, 5000, loopAc.signal)).rejects.toMatchObject({
        name: "AbortError",
      })

      // notify 带/不带 params 及 send 失败（JsonRpcTransportError vs 普通 Error）
      await client.notify("notifications/initialized")
      await client.notify("notifications/custom", { k: 1 })
      sendMock.mockRejectedValueOnce(new JsonRpcTransportError("notify transport err"))
      await expect(client.notify("n1")).rejects.toThrow("notify transport err")
      sendMock.mockRejectedValueOnce(new Error("notify raw err"))
      await expect(client.notify("n2")).rejects.toThrow("notify raw err")
    })
  })

  describe("stdio-audit-guard.ts", () => {
    it("audits payloads with/without license and extracts structured JSON segments cleanly", () => {
      const allowed = auditStdioMcpPayload("安全的古籍资料内容", { license: "MIT" })
      expect(allowed.allowed).toBe(true)
      expect(allowed.reason).toBe("")

      const blocked = auditStdioMcpPayload("plain text without license")
      expect(blocked.allowed).toBe(false)
      expect(blocked.reason).toContain("AUDIT_BLOCKED")

      // 混合标签、转义字符串、数组字面量、不平衡块与畸形块
      const mixed = [
        "[TAG] [trueX] [   ",
        `{"a":"hello \\"world\\" \\\\ ok","n":1}`,
        `[true, false, null, -5, 42, "s", [], {}]`,
        `{broken: 1}`,
        `{"unclosed": true`,
      ].join("\n")
      const segments = extractStructuredJsonSegments(mixed)
      expect(segments).toHaveLength(2)
      expect(segments[0]!.value).toEqual({ a: 'hello "world" \\ ok', n: 1 })
      expect(segments[1]!.value).toEqual([true, false, null, -5, 42, "s", [], {}])
    })

    it("enforces K-11 zero tech/blocked leak across raw text, unicode JSON, nested aliases, and malformed JSON", () => {
      // 无敏感键且无 \u 直接放行
      expect(() => assertStdioJsonNoTechLeak("普通小说章节设定资料")).not.toThrow()
      // 合法安全分区与 knowledge_bases 放行
      expect(() =>
        assertStdioJsonNoTechLeak(
          JSON.stringify({
            collection: "novel",
            trust: "trusted",
            knowledge_bases: [null, { key: "novel", collection: "novel", trust: "trusted" }],
            nested: [{ info: "ok" }],
          }),
        ),
      ).not.toThrow()

      // 原始词法命中受阻分区与受阻 trust
      expect(() => assertStdioJsonNoTechLeak('{"collection": "tech"}')).toThrow("命中受阻分区")
      expect(() => assertStdioJsonNoTechLeak("partition=blocked")).toThrow("命中受阻分区")
      expect(() => assertStdioJsonNoTechLeak('{"trust": "blocked"}')).toThrow("命中受阻信任档位")

      // Unicode 转义绕过词法扫描 -> 被结构化 AST + assertNoTechLeak 拦截
      expect(() => assertStdioJsonNoTechLeak('{"\\u0063ollection":"\\u0074ech"}')).toThrow()
      expect(() => assertStdioJsonNoTechLeak('{"kb":"\\u0074ech"}')).toThrow()
      expect(() => assertStdioJsonNoTechLeak('{"default_kb":"\\u0074ech"}')).toThrow()
      expect(() => assertStdioJsonNoTechLeak('{"source_kb":"\\u0062locked"}')).toThrow()
      expect(() => assertStdioJsonNoTechLeak('{"partition":"\\u0074ech"}')).toThrow()
      expect(() => assertStdioJsonNoTechLeak('{"trust":"\\u0062locked"}')).toThrow()
      expect(() =>
        assertStdioJsonNoTechLeak('{"knowledge_bases":[{"key":"\\u0074ech"}]}'),
      ).toThrow()
      expect(() =>
        assertStdioJsonNoTechLeak('{"knowledge_bases":[{"collection":"\\u0074ech"}]}'),
      ).toThrow()
      expect(() =>
        assertStdioJsonNoTechLeak('{"knowledge_bases":[{"trust":"\\u0062locked"}]}'),
      ).toThrow()

      // 畸形 JSON / 未闭合截断 JSON 含敏感键 -> fail-closed
      expect(() => assertStdioJsonNoTechLeak('{"collection": "novel"')).toThrow("未闭合的截断 JSON 块")
      expect(() => assertStdioJsonNoTechLeak('{collection: "novel"}')).toThrow("畸形 JSON 块")
    })
  })

  describe("real-connector.ts", () => {
    function setupStdioRpcMock(
      handler: (method: string, params: Record<string, unknown> | undefined, id: number) => unknown,
    ) {
      let pidCounter = 500
      mockInvoke.mockImplementation(async (cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return ++pidCounter
        if (cmd === "mcp_stdio_write") return undefined
        if (cmd === "mcp_stdio_kill") return undefined
        if (cmd === "mcp_stdio_cancel_request") return true
        if (cmd === "mcp_stdio_request") {
          const raw = String(args?.data ?? "{}")
          const parsed = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> }
          const outcome = await handler(parsed.method, parsed.params, parsed.id)
          if (outcome instanceof Error) throw outcome
          return JSON.stringify(outcome)
        }
        return null
      })
    }

    it("connects stdio & remote servers, handles validation errors, tool listing, TTL refresh, testConnection, and mergeRemoteTools", async () => {
      const cfg: McpConfig = {
        servers: [
          makeServer({ id: "s1", name: "StdioOne", timeoutMs: 12_000 }),
          makeServer({ id: "no-cmd", name: "NoCmd", command: "" }),
          makeServer({ id: "rem-1", name: "RemoteOne", transport: "http", endpoint: "https://mcp.example/rpc" }),
          makeServer({ id: "disabled", name: "Disabled", enabled: false }),
        ],
      }

      // 校验错误：未知/禁用、缺 command、远程缺 projectPath、pre-abort
      const noProjConn = new RealMcpConnector(cfg, { toolsListTtlMs: -1 })
      const zeroTtlConn = new RealMcpConnector(cfg, { toolsListTtlMs: 0 })
      expect(zeroTtlConn.mergeRemoteTools("unconnected", [])).toEqual([])
      await expect(noProjConn.ensureConnected("disabled")).rejects.toThrow("未找到 MCP 服务")
      await expect(noProjConn.ensureConnected("no-cmd")).rejects.toThrow("未配置启动命令")
      await expect(noProjConn.ensureConnected("rem-1")).rejects.toThrow("需要有效的 projectPath")
      const preAc = new AbortController()
      preAc.abort()
      await expect(noProjConn.ensureConnected("s1", preAc.signal)).rejects.toMatchObject({ name: "AbortError" })

      // Stdio 握手 + 延迟加载 tools + listRemoteTools + TTL 过期刷新 + forceRefresh
      let listCalls = 0
      setupStdioRpcMock((method, _params, id) => {
        if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } }
        if (method === "tools/list") {
          listCalls += 1
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: [
                {
                  name: "lookup",
                  description: "Remote lookup desc",
                  inputSchema: { type: "object", properties: { q: { type: "string" } } },
                },
                {
                  name: "fallback_local",
                  description: "   ",
                  inputSchema: "invalid-schema",
                },
                {
                  name: "new_readonly",
                  description: "Read tool",
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "new_destructive",
                  description: "",
                  annotations: { readOnlyHint: true, destructiveHint: true },
                },
                { name: "  " },
              ],
            },
          }
        }
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } }
      })

      const conn = new RealMcpConnector(cfg, {
        projectPath: "/proj",
        skipToolsListOnConnect: true,
        toolsListTtlMs: 100,
      })

      // 跳过 tools/list 首次连接 -> mergeRemoteTools 返回原本地数组
      await conn.ensureConnected("s1")
      expect(listCalls).toBe(0)
      const localTools = [
        {
          serverId: "s1",
          serverName: "StdioOne",
          name: "lookup",
          description: "Local desc",
          operation: "read" as const,
          inputSchema: { type: "object" as const },
        },
        {
          serverId: "s1",
          serverName: "StdioOne",
          name: "fallback_local",
          description: "Keep local desc",
          operation: "read" as const,
          inputSchema: { type: "object" as const },
        },
        {
          serverId: "s1",
          serverName: "StdioOne",
          name: "local_only",
          description: "Only local",
          operation: "write" as const,
          inputSchema: { type: "object" as const },
        },
      ]
      expect(conn.mergeRemoteTools("s1", localTools)).toBe(localTools)

      // listRemoteTools 对已连接但未拉取工具的服务触发懒加载
      const tools = await conn.listRemoteTools("s1")
      expect(tools).toHaveLength(5)
      expect(listCalls).toBe(1)

      // mergeRemoteTools 覆盖本地并按 fail-closed 合并未声明远端工具
      const merged = conn.mergeRemoteTools("s1", localTools)
      expect(merged.find((t) => t.name === "lookup")?.description).toBe("Remote lookup desc")
      expect(merged.find((t) => t.name === "fallback_local")?.description).toBe("Keep local desc")
      expect(merged.find((t) => t.name === "local_only")?.description).toBe("Only local")
      expect(merged.find((t) => t.name === "new_readonly")?.operation).toBe("read")
      expect(merged.find((t) => t.name === "new_destructive")?.operation).toBe("write")

      // 无 signal 且配置了 timeoutMs 的 s1 调用（覆盖 L425 cond-expr:0）
      expect(
        await conn.call({ serverId: "s1", serverName: "StdioOne", toolName: "lookup", nikoBuddyToolName: "mcp_s1_lookup" }, {}),
      ).toEqual({
        status: "ok",
        content: "ok",
      })

      // forceRefresh 与 TTL 过期刷新
      await conn.listRemoteTools("s1", { forceRefresh: true })
      expect(listCalls).toBe(2)

      const realNow = Date.now
      Date.now = () => realNow() + 1000
      try {
        await conn.listRemoteTools("s1")
        expect(listCalls).toBe(3)
      } finally {
        Date.now = realNow
      }

      // testConnection 成功 + 失败（tools/list 报错时 DEF-060 驱逐连接并报 error）+ 连接异常
      const okTest = await conn.testConnection("s1")
      expect(okTest.status).toBe("ok")
      expect(okTest.toolCount).toBe(5)

      const badToolsConn = new RealMcpConnector({ servers: [makeServer({ id: "bad-list", name: "BadList" })] })
      setupStdioRpcMock((method, _params, id) => {
        if (method === "initialize") return { jsonrpc: "2.0", id, result: {} }
        if (method === "tools/list") return { jsonrpc: "2.0", id, error: { code: -32601, message: "no list" } }
        return { jsonrpc: "2.0", id, result: {} }
      })
      const failListTest = await badToolsConn.testConnection("bad-list")
      expect(failListTest.status).toBe("error")
      expect(failListTest.message).toContain("tools/list 失败")

      const errConn = new RealMcpConnector({ servers: [] })
      const missingTest = await errConn.testConnection("ghost")
      expect(missingTest.status).toBe("error")

      // Remote HTTP 连接 + tools/call + origin 透传
      mockConnectRemote.mockResolvedValueOnce(
        makeRemoteSession({
          server_id: "rem-1",
          transport: "http",
          endpoint: "https://mcp.example/rpc",
        }),
      )
      mockRequestRemote.mockImplementation(async (_pp, _sid, payload) => {
        const parsed = JSON.parse(payload) as { id?: number; method: string }
        if (parsed.method === "initialize") {
          return makeRemotePayload({ body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }), origin: "https://mcp.example" })
        }
        if (parsed.method === "notifications/initialized") {
          return makeRemotePayload({ body: "", origin: "https://mcp.example" })
        }
        if (parsed.method === "tools/list") {
          return makeRemotePayload({ body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { tools: [] } }) })
        }
        return makeRemotePayload({
          body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { text: "remote-ok" } }),
          origin: "https://mcp.example",
        })
      })
      const remRes = await conn.caller(
        { serverId: "rem-1", serverName: "RemoteOne", toolName: "ping", nikoBuddyToolName: "mcp_rem_1_ping" },
        {},
      )
      expect(remRes).toEqual({ status: "ok", content: "remote-ok" })

      await conn.closeAll()
    })

    it("covers call() result extraction, isError, audit/K-11 blocking, RPC error eviction, notifications, and concurrent aborts", async () => {
      const cfg: McpConfig = {
        servers: [
          makeServer({ id: "s1", name: "S1", license: "MIT" }),
          makeServer({ id: "unlicensed", name: "NoLic", license: undefined }),
        ],
      }
      const conn = new RealMcpConnector(cfg, { skipToolsListOnConnect: true })

      // pre-aborted call
      const ac0 = new AbortController()
      ac0.abort()
      const abortedRes = await conn.call(
        { serverId: "s1", serverName: "S1", toolName: "t", nikoBuddyToolName: "mcp_s1_t" },
        {},
        ac0.signal,
      )
      expect(abortedRes.status).toBe("error")
      expect(abortedRes.message).toContain("已取消")

      // 多种 result 形态（content 数组含非文本、纯字符串、对象、isError=true 空/非空、K-11 拦截、ServerError 不驱逐、TransportError 驱逐）
      const responses: Array<unknown> = [
        { content: ["skip", { type: "image" }, { type: "text", text: "line1" }, { type: "text", text: "line2" }] },
        "plain-string-result",
        { plainObj: 42 },
        { isError: true, content: [{ type: "text", text: "tool boom" }] },
        { isError: true, text: "" },
        { text: '{"collection":"tech"}' },
      ]
      let callIdx = 0
      setupStdioRpcMock((method, _params, id) => {
        if (method === "initialize") return { jsonrpc: "2.0", id, result: {} }
        if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: [] } }
        if (method === "tools/call") {
          const next = responses[callIdx++]
          if (next === "SERVER_ERR") {
            return { jsonrpc: "2.0", id, error: { code: -32000, message: "server err" } }
          }
          if (next === "TRANSPORT_ERR") {
            throw new Error("broken pipe")
          }
          return { jsonrpc: "2.0", id, result: next }
        }
        return { jsonrpc: "2.0", id, result: {} }
      })

      expect(await conn.call({ serverId: "s1", serverName: "S1", toolName: "a", nikoBuddyToolName: "mcp_s1_a" }, {})).toEqual({
        status: "ok",
        content: "line1\nline2",
      })
      expect(await conn.call({ serverId: "s1", serverName: "S1", toolName: "b", nikoBuddyToolName: "mcp_s1_b" }, {})).toEqual({
        status: "ok",
        content: "plain-string-result",
      })
      expect(await conn.call({ serverId: "s1", serverName: "S1", toolName: "c", nikoBuddyToolName: "mcp_s1_c" }, {})).toEqual({
        status: "ok",
        content: '{"plainObj":42}',
      })
      const isErr1 = await conn.call({ serverId: "s1", serverName: "S1", toolName: "d", nikoBuddyToolName: "mcp_s1_d" }, {})
      expect(isErr1.status).toBe("error")
      expect(isErr1.message).toContain("tool boom")

      const isErr2 = await conn.call({ serverId: "s1", serverName: "S1", toolName: "e", nikoBuddyToolName: "mcp_s1_e" }, {})
      expect(isErr2.status).toBe("error")
      expect(isErr2.message).toContain("isError")

      const k11Blocked = await conn.call({ serverId: "s1", serverName: "S1", toolName: "f", nikoBuddyToolName: "mcp_s1_f" }, {})
      expect(k11Blocked.status).toBe("error")
      expect(k11Blocked.message).toContain("K-11")

      // JsonRpcServerError 不驱逐连接，TransportError 驱逐连接（含 close 失败告警）
      responses.push("SERVER_ERR", "TRANSPORT_ERR")
      const srvErr = await conn.call({ serverId: "s1", serverName: "S1", toolName: "g", nikoBuddyToolName: "mcp_s1_g" }, {})
      expect(srvErr.status).toBe("error")
      expect(srvErr.message).toContain("server err")

      const transErr = await conn.call({ serverId: "s1", serverName: "S1", toolName: "h", nikoBuddyToolName: "mcp_s1_h" }, {})
      expect(transErr.status).toBe("error")
      expect(transErr.message).toContain("broken pipe")

      // 无 license 的服务触发 C6 audit 拦截
      responses.push("no-license-content")
      const auditBlocked = await conn.call(
        { serverId: "unlicensed", serverName: "NoLic", toolName: "u", nikoBuddyToolName: "mcp_unlicensed_u" },
        {},
        new AbortController().signal,
      )
      expect(auditBlocked.status).toBe("error")
      expect(auditBlocked.message).toContain("AUDIT_BLOCKED")

      // 并发 ensureConnected 共享连接 + 握手期间 closeAll 回滚 + 握手期间 signal abort + 工具刷新同飞 Abort 接力重试
      let releaseInit!: (v: string) => void
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(601)
        if (cmd === "mcp_stdio_write") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_kill") return Promise.reject(new Error("kill rollback fail"))
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number; method: string }
          if (parsed.method === "initialize") {
            return new Promise<string>((resolve) => { releaseInit = resolve })
          }
        }
        return Promise.resolve('{"jsonrpc":"2.0","id":1,"result":{}}')
      })
      const pInit1 = conn.ensureConnected("s1")
      const pInit2Ac = new AbortController()
      const pInit2 = conn.ensureConnected("s1", pInit2Ac.signal)
      await vi.waitFor(() => expect(releaseInit).toBeTypeOf("function"))
      await conn.closeAll()
      releaseInit('{"jsonrpc":"2.0","id":1,"result":{}}')
      await expect(pInit1).rejects.toThrow("握手期间关闭")
      await expect(pInit2).rejects.toThrow("握手期间关闭")

      // 并发工具加载：首调用方 Abort 触发次调用方接力重试
      let toolsAttempt = 0
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(602)
        if (cmd === "mcp_stdio_write") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_kill") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_cancel_request") return Promise.resolve(true)
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number; method: string }
          if (parsed.method === "initialize") {
            return Promise.resolve(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }))
          }
          if (parsed.method === "tools/list") {
            toolsAttempt += 1
            if (toolsAttempt === 1) {
              return new Promise<string>(() => {})
            }
            return Promise.resolve(
              JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { tools: [{ name: "recovered" }] } }),
            )
          }
        }
        return Promise.resolve("{}")
      })
      const retryConn = new RealMcpConnector(cfg, { skipToolsListOnConnect: true })
      await retryConn.ensureConnected("s1")
      const acLeader = new AbortController()
      const acFollowerRej = new AbortController()
      const leaderP = retryConn.ensureConnected("s1", acLeader.signal, { fetchTools: true })
      const followerP = retryConn.ensureConnected("s1", acFollowerRej.signal, { fetchTools: true })
      await Promise.resolve()
      await Promise.resolve()
      acLeader.abort()
      await expect(leaderP).rejects.toMatchObject({ name: "AbortError" })
      await expect(followerP).resolves.toBeDefined()
      expect((await retryConn.listRemoteTools("s1")).map((t) => t.name)).toEqual(["recovered"])
      await retryConn.closeAll()
    })

    it("covers inflight join/abort/lazy-load, mid-handshake aborts, notifications, concurrent refresh, eviction races, and unconnected listRemoteTools", async () => {
      const cfg: McpConfig = {
        servers: [
          makeServer({ id: "s1", name: "S1", license: "MIT" }),
          makeServer({ id: "rem-to", name: "RemTo", transport: "http", endpoint: "https://to.example", timeoutMs: 9000 }),
        ],
      }

      // 1) 未连接时直接调用 listRemoteTools（覆盖 L302-304）+ 远程带 timeoutMs 连接（覆盖 L214）+ tools 非数组降级（覆盖 L576）
      mockConnectRemote.mockResolvedValueOnce(
        makeRemoteSession({
          server_id: "rem-to",
          transport: "http",
          endpoint: "https://to.example",
        }),
      )
      mockRequestRemote.mockImplementation(async (_pp, _sid, payload) => {
        const parsed = JSON.parse(payload) as { id?: number; method: string }
        if (parsed.method === "initialize") {
          return makeRemotePayload({ body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }) })
        }
        if (parsed.method === "notifications/initialized") {
          return makeRemotePayload({ body: "" })
        }
        if (parsed.method === "tools/list") {
          return makeRemotePayload({ body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }) })
        }
        return makeRemotePayload({ body: JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }) })
      })
      const remConn = new RealMcpConnector(cfg, { projectPath: "/proj" })
      expect(await remConn.listRemoteTools("rem-to")).toEqual([])
      await remConn.closeAll()

      // 2) 并发加入 connecting：一个在等待期间 abort（L108-112）、一个 fetchTools: true 触发后置懒加载（L113-116）、一个 fetchTools: false 直接返回（L117）
      let releaseInit!: (v: string) => void
      let markInitEntered!: () => void
      const initEntered = new Promise<void>((r) => { markInitEntered = r })
      let releaseTools!: (v: string) => void
      let markToolsEntered!: () => void
      const toolsEntered = new Promise<void>((r) => { markToolsEntered = r })
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(701)
        if (cmd === "mcp_stdio_write") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_kill") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number; method: string }
          if (parsed.method === "initialize") {
            return new Promise<string>((resolve) => {
              releaseInit = resolve
              markInitEntered()
            })
          }
          if (parsed.method === "tools/list") {
            return new Promise<string>((resolve) => {
              releaseTools = resolve
              markToolsEntered()
            })
          }
        }
        return Promise.resolve("{}")
      })
      const joinConn = new RealMcpConnector(cfg, { skipToolsListOnConnect: true })
      const jLeader = joinConn.ensureConnected("s1")
      const jAbortAc = new AbortController()
      const jAborted = joinConn.ensureConnected("s1", jAbortAc.signal)
      const jFetch = joinConn.ensureConnected("s1", undefined, { fetchTools: true })
      const jPlain = joinConn.ensureConnected("s1")
      await initEntered
      jAbortAc.abort()
      releaseInit('{"jsonrpc":"2.0","id":1,"result":{}}')
      await expect(jLeader).resolves.toBeDefined()
      await expect(jPlain).resolves.toBeDefined()
      await expect(jAborted).rejects.toMatchObject({ name: "AbortError" })
      // 此时 jFetch 进入 tools/list：再并发加入带 signal 与无 signal 的调用方（覆盖 L646、L652-663、L144、L157）
      await toolsEntered
      const waitAbortAc = new AbortController()
      const waitAborted = joinConn.ensureConnected("s1", waitAbortAc.signal, { fetchTools: true })
      const waitOkAc = new AbortController()
      const waitOk = joinConn.ensureConnected("s1", waitOkAc.signal, { fetchTools: true })
      const waitNoSig = joinConn.ensureConnected("s1", undefined, { fetchTools: true })
      waitAbortAc.abort()
      await expect(waitAborted).rejects.toMatchObject({ name: "AbortError" })
      releaseTools('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"t1"}]}}')
      await expect(jFetch).resolves.toBeDefined()
      await expect(waitOk).resolves.toBeDefined()
      await expect(waitNoSig).resolves.toBeDefined()

      // 3) 并发 refreshToolsOnNotification（L499-501）+ 刷新失败保缓存（L525）+ 通知帧触发 handleNotification（L229-230、L485-495）
      let releaseRefresh!: (v: string) => void
      let markRefreshEntered!: () => void
      const refreshEntered = new Promise<void>((r) => { markRefreshEntered = r })
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_kill") return Promise.reject(new Error("evict kill fail"))
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number; method: string }
          if (parsed.method === "tools/list") {
            return new Promise<string>((resolve) => {
              releaseRefresh = resolve
              markRefreshEntered()
            })
          }
        }
        return Promise.resolve("{}")
      })
      const rf1 = joinConn.listRemoteTools("s1", { forceRefresh: true })
      await refreshEntered
      const rf2 = joinConn.listRemoteTools("s1", { forceRefresh: true })
      releaseRefresh('{"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"t2"}]}}')
      await Promise.all([rf1, rf2])
      expect((await joinConn.listRemoteTools("s1")).map((t) => t.name)).toEqual(["t2"])

      // forceRefresh 遇到错误时告警并保留旧缓存（L525）
      mockInvoke.mockImplementationOnce(() => Promise.reject(new Error("refresh boom")))
      expect((await joinConn.listRemoteTools("s1", { forceRefresh: true })).map((t) => t.name)).toEqual(["t2"])

      // 收到 notifications/tools/list_changed 触发 handleNotification + 后台 refreshToolsOnNotification + evictClient close 失败（L548-552）
      let notifReqCount = 0
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(702)
        if (cmd === "mcp_stdio_write") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_kill") return Promise.reject(new Error("evict kill err"))
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number; method: string }
          if (parsed.method === "initialize") {
            return Promise.resolve(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }))
          }
          if (parsed.method === "tools/list") {
            return Promise.resolve(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }))
          }
          if (parsed.method === "tools/call") {
            notifReqCount += 1
            if (notifReqCount === 1) {
              return Promise.resolve('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}')
            }
            return Promise.resolve('{"jsonrpc":"2.0","method":"notifications/progress","params":{"p":50}}')
          }
        }
        return Promise.resolve("{}")
      })
      const nRes1 = await joinConn.call({ serverId: "s1", serverName: "S1", toolName: "x", nikoBuddyToolName: "mcp_s1_x" }, { seq: 1 })
      expect(nRes1.status).toBe("error")
      const nRes2 = await joinConn.call({ serverId: "s1", serverName: "S1", toolName: "x", nikoBuddyToolName: "mcp_s1_x" }, { seq: 2 })
      expect(nRes2.status).toBe("error")

      // 握手阶段收到 notifications/tools/list_changed（此时 clients 中尚无 entry -> 覆盖 L489 false 与 L504）
      const earlyNotifConn = new RealMcpConnector(cfg)
      mockInvoke.mockImplementation((cmd) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(703)
        if (cmd === "mcp_stdio_kill") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_request") {
          return Promise.resolve('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}')
        }
        return Promise.resolve(undefined)
      })
      await expect(earlyNotifConn.ensureConnected("s1")).rejects.toThrow("服务端消息而非响应")

      // 4) connectServer 握手阶段中段取消与 generation 变化（L250-253、L258-261、L266、L270）
      // 4a) initialize 刚完成即中止（L250-253）
      const acAfterInit = new AbortController()
      let resolveAfterInit!: (v: string) => void
      let markAfterInitEntered!: () => void
      const afterInitEntered = new Promise<void>((r) => { markAfterInitEntered = r })
      mockInvoke.mockImplementation((cmd) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(704)
        if (cmd === "mcp_stdio_kill") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_request") {
          return new Promise<string>((resolve) => {
            resolveAfterInit = resolve
            markAfterInitEntered()
          })
        }
        return Promise.resolve(undefined)
      })
      const cAfterInit = new RealMcpConnector(cfg)
      const pAfterInit = cAfterInit.ensureConnected("s1", acAfterInit.signal)
      await afterInitEntered
      resolveAfterInit('{"jsonrpc":"2.0","id":1,"result":{}}')
      void Promise.resolve().then(() => Promise.resolve().then(() => acAfterInit.abort()))
      await expect(pAfterInit).rejects.toMatchObject({ name: "AbortError" })

      // 4b) notifications/initialized 期间中止（L258-261）
      const acAfterNotify = new AbortController()
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(705)
        if (cmd === "mcp_stdio_kill") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_write") {
          acAfterNotify.abort()
          return Promise.resolve(undefined)
        }
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number }
          return Promise.resolve(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }))
        }
        return Promise.resolve(undefined)
      })
      const cAfterNotify = new RealMcpConnector(cfg)
      await expect(cAfterNotify.ensureConnected("s1", acAfterNotify.signal)).rejects.toMatchObject({
        name: "AbortError",
      })

      // 4c) 带 signal 执行 fetchTools 期间 closeAll（L266、L270）
      let releaseFetchGen!: (v: string) => void
      let markFetchGenEntered!: () => void
      const fetchGenEntered = new Promise<void>((r) => { markFetchGenEntered = r })
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(706)
        if (cmd === "mcp_stdio_write") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_kill") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number; method: string }
          if (parsed.method === "initialize") {
            return Promise.resolve(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }))
          }
          if (parsed.method === "tools/list") {
            return new Promise<string>((resolve) => {
              releaseFetchGen = resolve
              markFetchGenEntered()
            })
          }
        }
        return Promise.resolve(undefined)
      })
      const cGen = new RealMcpConnector(cfg)
      const pGen = cGen.ensureConnected("s1", new AbortController().signal, { fetchTools: true })
      await fetchGenEntered
      await cGen.closeAll()
      releaseFetchGen('{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}')
      await expect(pGen).rejects.toThrow("握手期间关闭")

      // 5) 并发 transport error 触发第二次 evictClient 命中 !entry 分支（L544）
      let rejectCall1!: (e: Error) => void
      let rejectCall2!: (e: Error) => void
      let callEnterCount = 0
      let markBothEntered!: () => void
      const bothEntered = new Promise<void>((r) => { markBothEntered = r })
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(707)
        if (cmd === "mcp_stdio_write") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_kill") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number; method: string }
          if (parsed.method === "initialize") {
            return Promise.resolve(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }))
          }
          if (parsed.method === "tools/call") {
            callEnterCount += 1
            if (callEnterCount === 1) {
              return new Promise<string>((_res, rej) => { rejectCall1 = rej })
            }
            return new Promise<string>((_res, rej) => {
              rejectCall2 = rej
              markBothEntered()
            })
          }
        }
        return Promise.resolve("{}")
      })
      const evictRaceConn = new RealMcpConnector(cfg, { skipToolsListOnConnect: true })
      await evictRaceConn.ensureConnected("s1")
      const ec1 = evictRaceConn.call({ serverId: "s1", serverName: "S1", toolName: "t", nikoBuddyToolName: "mcp_s1_t" }, { seq: 1 })
      const ec2 = evictRaceConn.call({ serverId: "s1", serverName: "S1", toolName: "t", nikoBuddyToolName: "mcp_s1_t" }, { seq: 2 })
      await bothEntered
      rejectCall1(new Error("pipe1"))
      expect((await ec1).status).toBe("error")
      // 在 ec2 失败前先重连出新客户端，使 ec2 的 evictClient 命中 entry.client !== targetClient（L545）
      await evictRaceConn.ensureConnected("s1")
      rejectCall2(new Error("pipe2"))
      expect((await ec2).status).toBe("error")

      // 6) 同飞 tools/list 被调用方 A 取消后，未取消的调用方 B 接力重试成功（L147-156）
      let toolsReqCount = 0
      let markTools1Entered!: () => void
      const tools1Entered = new Promise<void>((r) => { markTools1Entered = r })
      mockInvoke.mockImplementation((cmd, args) => {
        if (cmd === "mcp_stdio_spawn") return Promise.resolve(708)
        if (cmd === "mcp_stdio_write") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_kill") return Promise.resolve(undefined)
        if (cmd === "mcp_stdio_request") {
          const parsed = JSON.parse(String(args?.data ?? "{}")) as { id: number; method: string }
          if (parsed.method === "initialize") {
            return Promise.resolve(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }))
          }
          if (parsed.method === "tools/list") {
            toolsReqCount += 1
            if (toolsReqCount === 1) {
              markTools1Entered()
              return new Promise<string>(() => {})
            }
            return Promise.resolve(
              JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { tools: [{ name: "relay_tool" }] } }),
            )
          }
        }
        return Promise.resolve("{}")
      })
      const relayConn = new RealMcpConnector(cfg, { skipToolsListOnConnect: true })
      const relayClient = await relayConn.ensureConnected("s1")
      const acA = new AbortController()
      const acB = new AbortController()
      const pA = relayConn.ensureConnected("s1", acA.signal, { fetchTools: true })
      await tools1Entered
      const pB = relayConn.ensureConnected("s1", acB.signal, { fetchTools: true })
      acA.abort()
      await expect(pA).rejects.toMatchObject({ name: "AbortError" })
      await expect(pB).resolves.toBe(relayClient)
      expect((await relayConn.listRemoteTools("s1")).map((t) => t.name)).toEqual(["relay_tool"])

      // 7) tools/call 返回不可 JSON.stringify 的结果（BigInt），覆盖 stringifyResult catch 回退 String()（L625-628）
      vi.spyOn(relayClient, "call").mockResolvedValueOnce(BigInt(42))
      const bigIntRes = await relayConn.call(
        { serverId: "s1", serverName: "S1", toolName: "relay_tool", nikoBuddyToolName: "mcp_s1_relay_tool" },
        {},
      )
      expect(bigIntRes.status).toBe("ok")
      expect(bigIntRes.content).toBe("42")

      await relayConn.closeAll()
      await evictRaceConn.closeAll()
    })

    it("covers pooled connector lifecycle, Windows path normalization, idle TTL eviction, capacity eviction, and closeAllPooledMcpConnectors", async () => {
      const makeCfg = (id: string): McpConfig => ({
        servers: [
          makeServer({ id: `${id}-b`, name: `${id}-b`, env: { B: "2", A: "1" }, timeoutMs: 5000 }),
          {
            id: `${id}-a`,
            name: `${id}-a`,
            enabled: true,
          } as unknown as McpServerConfig,
          makeServer({ id: `${id}-off`, enabled: false }),
        ],
      })

      // 无 options（覆盖 L738）+ 空 projectPath + 多服务 key 排序 + 无可选字段默认归一化（覆盖 L739、L765-778、L800）
      const lNoOpts = acquirePooledMcpConnector(makeCfg("no-opts"))
      lNoOpts.release()
      await closeAllPooledMcpConnectors()
      const lEmpty = acquirePooledMcpConnector(makeCfg("empty-proj"), {
        projectPath: "   ",
        idleTtlMs: 0,
      })
      lEmpty.release()

      // 各种路径归一化（含 \\?\、\\?\UNC\、Windows 大小写、尾部斜杠）命中同一池条目 + 真实假时钟触发 idle TTL 回调（L850-852）
      vi.useFakeTimers()
      const l1 = acquirePooledMcpConnector(makeCfg("p1"), {
        projectPath: "\\\\?\\C:\\Work\\Book\\",
        idleTtlMs: 200,
      })
      const l2 = acquirePooledMcpConnector(makeCfg("p1"), {
        projectPath: "c:/work/book",
        idleTtlMs: 100,
      })
      expect(l1.connector).toBe(l2.connector)
      // 重复 release 幂等
      l1.release()
      l1.release()
      l2.release()

      // 空闲期内重新借用取消 timer
      const l3 = acquirePooledMcpConnector(makeCfg("p1"), {
        projectPath: "C:/WORK/BOOK/",
      })
      expect(l3.connector).toBe(l1.connector)
      l3.release()

      // idleTtlMs 过期后自动驱逐（L850-852）
      await vi.advanceTimersByTimeAsync(150)
      vi.useRealTimers()

      // UNC 路径与 idleTtlMs=0 立即驱逐
      const lUnc = acquirePooledMcpConnector(makeCfg("unc"), {
        projectPath: "\\\\?\\UNC\\Server\\Share\\Book\\",
        idleTtlMs: 0,
      })
      lUnc.release()

      // 容量满且全部活跃（!oldestIdle break，L732），超额后 release 触发 L845-847 且覆盖 closeAll 失败日志（L715-720）
      const leases = []
      for (let i = 0; i < MAX_POOLED_CONNECTORS; i += 1) {
        const lease = acquirePooledMcpConnector(makeCfg(`cap-${i}`), {
          projectPath: `/proj/${i}`,
          idleTtlMs: 60_000,
        })
        leases.push(lease)
      }
      const overflowActive = acquirePooledMcpConnector(makeCfg("cap-overflow"), {
        projectPath: "/proj/overflow",
        idleTtlMs: 60_000,
      })
      const overflowActive2 = acquirePooledMcpConnector(makeCfg("cap-overflow-2"), {
        projectPath: "/proj/overflow2",
        idleTtlMs: 60_000,
      })
      vi.spyOn(overflowActive.connector, "closeAll").mockRejectedValueOnce(new Error("evict close boom"))
      overflowActive.release()
      await Promise.resolve()

      // 释放两个条目，再释放第三个超限条目时旧 idle 被驱逐而自身保留（覆盖 L728、L847 if:1）
      leases[0]!.release()
      leases[1]!.release()
      overflowActive2.release()
      const extra1 = acquirePooledMcpConnector(makeCfg("cap-extra-1"), {
        projectPath: "/proj/extra1",
        idleTtlMs: 60_000,
      })
      extra1.release()
      // 保留 leases[2] 为活跃（idleTimer === null）再定向关闭（覆盖 L870 if:1）
      vi.spyOn(leases[2]!.connector, "closeAll").mockRejectedValueOnce(new Error("pool closeAll boom"))
      await closeAllPooledMcpConnectors("/proj/2")
      for (const l of leases.slice(2)) l.release()
      await runLifecycleFlushes()
      await closeAllPooledMcpConnectors()
    })
  })

  describe("state-bridge.ts", () => {
    it("validates payload id, project op, project drift, delegates to dispatchStateRequest, and wires all defaultDeps", async () => {
      // 缺少 id
      expect(await handleStateRequest({ id: "", op: "project" } as StateRequestPayload)).toEqual({
        ok: false,
        error: "请求缺少 id",
      })

      // op=project 成功与空项目路径
      expect(await handleStateRequest({ id: "1", op: "project" })).toEqual({
        ok: true,
        value: { projectPath: "/proj/book" },
      })
      mockGetWikiStoreState.mockReturnValueOnce({
        project: null,
        bumpDataVersion: mockBumpDataVersion,
      })
      expect(await handleStateRequest({ id: "2", op: "project" })).toEqual({
        ok: false,
        error: "未打开项目：请先在应用中打开一个项目",
      })

      // expectedProjectPath 漂移拦截 vs 豁免操作放行
      const driftRes = await handleStateRequest({
        id: "3",
        op: "project-state",
        expectedProjectPath: "/other/book",
      })
      expect(driftRes.ok).toBe(false)
      expect(driftRes.error).toContain("PROJECT_DRIFT")

      mockDispatchStateRequest.mockResolvedValueOnce({ ok: true, value: { ok: true } })
      const exemptRes = await handleStateRequest({
        id: "4",
        op: "schema",
        expectedProjectPath: "/other/book",
      })
      expect(exemptRes.ok).toBe(true)

      // dispatchStateRequest 抛错被捕获为 { ok: false, error }
      mockDispatchStateRequest.mockRejectedValueOnce(new Error("dispatch crash"))
      expect(await handleStateRequest({ id: "5", op: "project-state" })).toEqual({
        ok: false,
        error: "dispatch crash",
      })

      // 捕获 defaultDeps 并完整验证所有委托回调
      let capturedDeps: StateBridgeDeps | undefined
      mockDispatchStateRequest.mockImplementationOnce(async (_p, deps) => {
        capturedDeps = deps
        return { ok: true, value: "captured" }
      })
      await handleStateRequest({ id: "6", op: "project-state", expectedProjectPath: "/proj/book" })
      expect(capturedDeps).toBeDefined()

      mockLoadNovelSessionStatus.mockResolvedValueOnce(null)
      await capturedDeps!.loadStatus("/proj/book")
      mockListScopeFiles.mockResolvedValueOnce([])
      await capturedDeps!.listChapters("/proj/book")
      mockReadFile.mockResolvedValueOnce("file-text")
      expect(await capturedDeps!.readFileText("/proj/book/a.md")).toBe("file-text")

      // readSetting：writer 命中、localStorage 命中、非 localStorage 返回 null
      mockGetWriter.mockReturnValueOnce({ read: () => "from-writer", write: vi.fn() })
      expect(capturedDeps!.readSetting("anyKey")).toBe("from-writer")
      const lsKey = SETTINGS_CATALOG.find((e) => e.storage === "localStorage")?.key ?? ""
      const nonLsKey = SETTINGS_CATALOG.find((e) => e.storage !== "localStorage")?.key ?? ""
      mockGetWriter.mockReturnValueOnce(undefined)
      mockReadLocalStorage.mockReturnValueOnce("from-ls")
      expect(capturedDeps!.readSetting(lsKey)).toBe("from-ls")
      mockGetWriter.mockReturnValueOnce(undefined)
      expect(capturedDeps!.readSetting(nonLsKey)).toBeNull()

      // writeSetting：有 writer 成功 vs 无 writer 抛错
      const writeSpy = vi.fn().mockReturnValue("written")
      mockGetWriter.mockReturnValueOnce({ read: () => null, write: writeSpy })
      expect(await capturedDeps!.writeSetting("k1", 123)).toBe("written")
      mockGetWriter.mockReturnValueOnce(undefined)
      expect(() => capturedDeps!.writeSetting("k2", 123)).toThrow("没有注册写入器")

      capturedDeps!.startPipeline?.({} as never)
      capturedDeps!.startPipelineBatch?.({} as never)
      capturedDeps!.startDirectorAdvance?.({} as never)
      capturedDeps!.startOutlineGeneration?.({} as never)
      capturedDeps!.upsertCharacter?.("/proj/book", {})
      capturedDeps!.readPipeline?.("t1")
      capturedDeps!.writeChapterDraft?.("/proj/book", {} as never)
      capturedDeps!.onDraftWritten?.()
      expect(mockBumpDataVersion).toHaveBeenCalledTimes(1)
      await capturedDeps!.listDrafts?.("/proj/book")
      await capturedDeps!.readDraft?.("/proj/book", "d1")
      capturedDeps!.resolveFormalPath?.("/proj/book", {} as never)
      mockInspectContext.mockResolvedValueOnce({ inspected: true })
      await expect(capturedDeps!.inspectContext?.({} as never)).resolves.toEqual({ inspected: true })
    })

    it("installs state bridge listener, forwards responses to mcp_state_respond, and logs invoke errors", async () => {
      let registeredHandler: ((e: { payload: StateRequestPayload }) => Promise<void>) | undefined
      const unlisten = vi.fn()
      mockListen.mockImplementationOnce(async (_event, cb) => {
        registeredHandler = cb
        return unlisten
      })

      const returnedUnlisten = await installStateBridge()
      expect(typeof returnedUnlisten).toBe("function")
      expect(mockListen).toHaveBeenCalledWith(STATE_REQUEST_EVENT, expect.any(Function))

      // 正常响应回传
      mockInvoke.mockResolvedValueOnce(undefined)
      await registeredHandler!({ payload: { id: "req-1", op: "project" } })
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("mcp_state_respond", {
          id: "req-1",
          ok: true,
          value: { projectPath: "/proj/book" },
          error: null,
        })
      })

      // 失败响应且 mcp_state_respond 抛错时捕获 console.error
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      mockInvoke.mockRejectedValueOnce(new Error("ipc respond failed"))
      await registeredHandler!({ payload: { id: "", op: "project" } as StateRequestPayload })
      await vi.waitFor(() => {
        expect(errSpy).toHaveBeenCalled()
      })
      errSpy.mockRestore()
      returnedUnlisten()
      expect(unlisten).toHaveBeenCalledTimes(1)
    })
  })

  describe("phase3-read-tools.ts", () => {
    it("runs audit.longform_health via default deps (parallel preflight + shared promises + volume scope)", async () => {
      const fx = makeEmptyHealthFixtures()
      mockLoadForeshadowingTracker.mockResolvedValue(fx.foreshadowing)
      mockLoadNovelSessionStatus.mockResolvedValue(null)
      mockLoadSubplotBoard.mockResolvedValue(fx.subplotBoard)
      mockLoadEmotionLedger.mockResolvedValue(fx.emotionLedger)
      mockLoadEmotionalArcs.mockResolvedValue(fx.emotionalArcs)
      mockListChapterDrafts.mockResolvedValue([])
      mockListScopeFiles.mockResolvedValue([{ name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" }])
      mockLoadOutlineModel.mockResolvedValue({ model: fx.outlineModel })
      mockRunContinuityMechanicalPreflight.mockResolvedValue([])

      // 默认 deps + explicitCurrentChapter + 全 section + volume 过滤
      const res = await runAuditLongformHealth("/proj", {
        currentChapter: 2,
        volume: 1,
      })
      expect(res.overallStatus).toBe("healthy")
      expect(res.scope.volume).toBe(1)
      expect(res.scope.matchedChapters).toBe(2)
      expect(res.sections.foreshadowing).toBeDefined()
      expect(res.sections.chaseDebt).toBeDefined()
      expect(res.sections.emotion).toBeDefined()
      expect(res.sections.drafts).toBeDefined()
      expect(res.sections.canonRisk).toBeDefined()
      // 验证共享 Promise 透传且 readOnly: true
      expect(mockRunContinuityMechanicalPreflight).toHaveBeenCalledWith(
        "/proj",
        2,
        expect.objectContaining({
          readOnly: true,
          includeNonBlockingAudit: true,
          prefetchedSources: expect.objectContaining({
            foreshadowing: expect.any(Promise),
            subplotBoard: expect.any(Promise),
          }),
        }),
      )

      // 仅请求 canonRisk + currentChapter -> hasSharedSources=false
      mockRunContinuityMechanicalPreflight.mockClear()
      const onlyCanon = await runAuditLongformHealth("/proj", {
        currentChapter: 2,
        sections: ["canonRisk"],
      })
      expect(onlyCanon.sections.foreshadowing).toBeUndefined()
      expect(onlyCanon.sections.canonRisk).toBeDefined()
      expect(mockRunContinuityMechanicalPreflight).toHaveBeenCalledWith(
        "/proj",
        2,
        { readOnly: true, includeNonBlockingAudit: true },
      )

      // 并行 preflight 抛错 -> preflightDegraded 归入 degradedSignals -> watch
      mockRunContinuityMechanicalPreflight.mockRejectedValueOnce(new Error("preflight fail"))
      const degradedRes = await runAuditLongformHealth("/proj", {
        currentChapter: 2,
        sections: ["canonRisk"],
      })
      expect(degradedRes.overallStatus).toBe("watch")
      expect(degradedRes.degradedSignals.length).toBeGreaterThan(0)
      expect(degradedRes.riskTriggers.some((t) => t.startsWith("degraded_sources"))).toBe(true)
    })

    it("covers deferred postPrefetchedSources (no currentChapter), custom preflight P0 at_risk, and missing shared sources", async () => {
      const fx = makeEmptyHealthFixtures()
      mockLoadForeshadowingTracker.mockResolvedValue(fx.foreshadowing)
      mockLoadNovelSessionStatus.mockResolvedValue(null)
      mockLoadSubplotBoard.mockResolvedValue(fx.subplotBoard)
      mockLoadEmotionLedger.mockResolvedValue(fx.emotionLedger)
      mockLoadEmotionalArcs.mockResolvedValue(fx.emotionalArcs)
      mockListChapterDrafts.mockResolvedValue([])
      mockListScopeFiles.mockResolvedValue([])
      mockLoadOutlineModel.mockResolvedValue({ model: fx.outlineModel })
      mockRunContinuityMechanicalPreflight.mockResolvedValue([])

      // 无 currentChapter -> canParallelPreflight=false -> 走 postPrefetchedSources（foreshadowing + subplotBoard）
      const deferred = await runAuditLongformHealth("/proj", {
        sections: ["foreshadowing", "chaseDebt", "canonRisk"],
      })
      expect(deferred.overallStatus).toBe("healthy")
      expect(deferred.scope.matchedChapters).toBeNull()

      // 无 currentChapter 且仅请求 canonRisk -> postPrefetchedSources 为 undefined
      const deferredCanonOnly = await runAuditLongformHealth("/proj", {
        sections: ["canonRisk"],
      })
      expect(deferredCanonOnly.sections.canonRisk).toBeDefined()

      // 自定义 runContinuityPreflight 返回阻断性 P0 finding -> overallStatus="at_risk"
      const atRisk = await runAuditLongformHealth(
        "/proj",
        { currentChapter: 3, sections: ["canonRisk"] },
        {
          runContinuityPreflight: async () => [
            {
              dimension: "continuity",
              passed: false,
              severity: "error",
              message: "角色死亡后复活冲突",
              blocking: true,
            } as unknown as NovelReviewResult,
          ],
        },
      )
      expect(atRisk.overallStatus).toBe("at_risk")
      expect(atRisk.riskTriggers.length).toBeGreaterThan(0)
    })
  })

  describe("context-inspection-prepare.ts", () => {
    function makeDeps(overrides: Partial<PrepareWriteContextDeps> = {}): Partial<PrepareWriteContextDeps> {
      const cfg = makeConfig()
      return {
        readProjectPath: () => "/proj",
        readRuntimeConfig: () => cfg,
        listChapters: async () => [],
        listDrafts: async () => [],
        readDraft: async () => null,
        buildContextPack: async (_pp, task) => makePack({ task }),
        buildChapterPlan: async (_pp, ch) => makePlanView(ch),
        loadGoldMaterials: async () => makeEmptyGold(),
        prepareCache: createPrepareWriteCache(),
        now: () => 1_700_000_000_000,
        ...overrides,
      }
    }

    it("covers project/network guards, new_book_chapter_1, next_chapter, planningView degradation, and default deps", async () => {
      await expect(runPrepareWriteContext("  ")).rejects.toThrow("需要已打开的项目")
      await expect(
        runPrepareWriteContext("/proj", {}, makeDeps({ readProjectPath: () => "/other" })),
      ).rejects.toThrow("与请求项目不一致")

      // Issue #97：网络检索开启且未显式允许 -> 优雅降级为 local_only 并附结构化警告
      const netCfg = makeConfig({
        embeddingConfig: { enabled: true, endpoint: "http://e", apiKey: "k", model: "m" },
      })
      const netFallback = await runPrepareWriteContext(
        "/proj",
        {},
        makeDeps({ readRuntimeConfig: () => netCfg }),
      )
      expect(netFallback.buildPolicy.retrievalMode).toBe("local_only")
      expect(netFallback.buildPolicy.networkRetrievalSkipped).toBe(true)
      expect(netFallback.warnings.some((w) => w.includes("local_only"))).toBe(true)

      // allowRetrievalNetwork=true -> configured_network
      const netOk = await runPrepareWriteContext(
        "/proj",
        { allowRetrievalNetwork: true, includePack: true, includePlanningView: true },
        makeDeps({ readRuntimeConfig: () => netCfg }),
      )
      expect(netOk.mode).toBe("new_book_chapter_1")
      expect(netOk.buildPolicy.retrievalMode).toBe("configured_network")
      expect(netOk.buildPolicy.retrievalNetworkAllowed).toBe(true)
      expect(netOk.contextPack).toBeDefined()
      expect(netOk.planningView).toBeDefined()

      // retrievalMode=local_only + novelMode=false + planningView 降级
      const offNovelCfg = makeConfig({
        novelMode: false,
        rerankConfig: { ...DEFAULT_RERANK_CONFIG, enabled: true },
      })
      const degraded = await runPrepareWriteContext(
        "/proj",
        { retrievalMode: "local_only", includePlanningView: true },
        makeDeps({
          readRuntimeConfig: () => offNovelCfg,
          listChapters: async () => [
            { name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" },
            { name: "第3章.md", path: "/proj/wiki/chapters/第3章.md" },
          ],
          buildChapterPlan: async () => {
            throw new Error("plan failed")
          },
        }),
      )
      expect(degraded.mode).toBe("next_chapter")
      expect(degraded.targetChapter).toBe(4)
      expect(degraded.buildPolicy.networkRetrievalSkipped).toBe(true)
      expect(degraded.planningView).toBeNull()
      expect(degraded.warnings.length).toBeGreaterThanOrEqual(2)

      // 覆盖 defaultPrepareDeps 的 listChapters / listDrafts / readDraft / buildChapterPlan / defaultPrepareCache / Date.now / runWithLocalOnlyRetrieval
      mockListScopeFiles.mockResolvedValueOnce([{ name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" }])
      mockReadChapterDraftById.mockResolvedValueOnce(makeDraft({ id: "def-d1", chapterName: "番外无章号", content: "默认草稿" }))
      mockBuildChapterPlan.mockResolvedValueOnce(makePlanView(2))
      const viaDefault = await runPrepareWriteContext(
        "/proj",
        { draftId: "def-d1", includePlanningView: true, dimension: "pacing" },
        {
          readProjectPath: () => "/proj",
          readRuntimeConfig: () => makeConfig(),
          buildContextPack: async (_pp, task) => makePack({ task }),
          loadGoldMaterials: async () => makeEmptyGold(),
          assessGoldReadiness: undefined,
          runWithLocalOnlyRetrieval: undefined,
        },
      )
      expect(viaDefault.mode).toBe("draft_review")
      expect(viaDefault.draft?.draftId).toBe("def-d1")
      expect(viaDefault.draft?.chapterNumber).toBeNull()

      // 覆盖 defaultPrepareDeps.listDrafts（显式传 readDraft: undefined）
      mockListScopeFiles.mockResolvedValueOnce([])
      mockListChapterDrafts.mockResolvedValueOnce([makeDraft({ id: "def-list-1", content: "列表草稿" })])
      const viaDefaultListDrafts = await runPrepareWriteContext(
        "/proj",
        { draftId: "def-list-1", includePlanningView: false },
        {
          readProjectPath: () => "/proj",
          readRuntimeConfig: () => makeConfig(),
          readDraft: undefined,
          buildContextPack: async (_pp, task) => makePack({ task }),
          loadGoldMaterials: async () => makeEmptyGold(),
          prepareCache: createPrepareWriteCache(),
        },
      )
      expect(viaDefaultListDrafts.draft?.draftId).toBe("def-list-1")
    })

    it("covers draftId resolution (readDraft vs listDrafts fallback), dimension prompts (with/without draft), and cache hit/drift/eviction", async () => {
      const cache = createPrepareWriteCache()
      let currentTime = 1_700_000_000_000
      let draftContent = "草稿正文第一版，人物行动自然。"
      const draft1 = () => makeDraft({ id: "d1", chapterName: "第2章", content: draftContent, partial: true })
      const draft2Same = makeDraft({ id: "d2", chapterName: "第2章", content: "同章第二稿正文。" })
      const draft3Cross = makeDraft({ id: "d3", chapterName: "第9章", content: "跨章草稿。" })

      // 仅注入 listDrafts（不传 readDraft）验证 listDrafts 回退路径 + 找不到草稿抛错 + readDraft 返回 null 抛错
      await expect(
        runPrepareWriteContext(
          "/proj",
          { draftId: "missing" },
          makeDeps({ readDraft: undefined, listDrafts: async () => [draft1()], prepareCache: cache }),
        ),
      ).rejects.toThrow("找不到草稿：missing")
      await expect(
        runPrepareWriteContext(
          "/proj",
          { draftId: "missing-read" },
          makeDeps({ readDraft: async () => null, prepareCache: cache }),
        ),
      ).rejects.toThrow("找不到草稿：missing-read")

      // 无 draftId + dimension -> reviewPromptBuilt=false；并测试无初始草稿的 cacheHit 动态附带 draftId（成功 + 找不到）
      const noDraftDim = await runPrepareWriteContext(
        "/proj",
        { targetChapter: 2, dimension: "pacing" },
        makeDeps({ prepareCache: cache, now: () => currentTime }),
      )
      expect(noDraftDim.dimension?.reviewPromptBuilt).toBe(false)

      const hitAttachDraft = await runPrepareWriteContext(
        "/proj",
        { prepareId: noDraftDim.prepareId, draftId: "d2", dimension: "pacing" },
        makeDeps({
          prepareCache: cache,
          now: () => currentTime + 50,
          readDraft: async (_pp, id) => (id === "d2" ? draft2Same : null),
          assessGoldReadiness: undefined,
        }),
      )
      expect(hitAttachDraft.draft?.draftId).toBe("d2")

      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: noDraftDim.prepareId, draftId: "missing-on-hit" },
          makeDeps({ prepareCache: cache, now: () => currentTime + 60, readDraft: async () => null }),
        ),
      ).rejects.toThrow("找不到草稿：missing-on-hit")

      // 首次构建带 draftId + dimension + includeDraft，显式跳过 includePlanningView
      const first = await runPrepareWriteContext(
        "/proj",
        { draftId: "d1", dimension: "pacing", includeDraft: true, includePlanningView: false },
        makeDeps({
          prepareCache: cache,
          now: () => currentTime,
          readDraft: async (_pp, id) => {
            if (id === "d1") return draft1()
            if (id === "d2") return draft2Same
            if (id === "d3") return draft3Cross
            return null
          },
        }),
      )
      expect(first.prepareCache.hit).toBe(false)
      expect(first.draftText).toBe(draftContent)
      expect(first.draft?.partial).toBe(true)
      expect(first.dimension?.reviewPromptBuilt).toBe(true)

      // 缓存命中：复读同一 dimension（命中 frozen dimensionPrompts cache）+ 懒加载 planningView 失败后再复读命中缓存 warning
      const hit1 = await runPrepareWriteContext(
        "/proj",
        { prepareId: first.prepareId, dimension: "pacing", includePlanningView: true },
        makeDeps({
          prepareCache: cache,
          now: () => currentTime + 1000,
          readDraft: async (_pp, id) => (id === "d1" ? draft1() : null),
          buildChapterPlan: async () => {
            throw new Error("lazy plan err")
          },
        }),
      )
      expect(hit1.prepareCache.hit).toBe(true)
      expect(hit1.planningView).toBeNull()
      expect(hit1.warnings).toContain("规划视图装载失败，已优雅降级为 null。")

      const hit2 = await runPrepareWriteContext(
        "/proj",
        { prepareId: first.prepareId, includePlanningView: true },
        makeDeps({
          prepareCache: cache,
          now: () => currentTime + 2000,
          readDraft: async (_pp, id) => (id === "d1" ? draft1() : null),
        }),
      )
      expect(hit2.warnings).toContain("规划视图装载失败，已优雅降级为 null。")

      // 缓存命中切换同章另一草稿 d2（覆盖 needDistinctRequested=true）
      const hitD2 = await runPrepareWriteContext(
        "/proj",
        { prepareId: first.prepareId, draftId: "d2", dimension: "character" },
        makeDeps({
          prepareCache: cache,
          now: () => currentTime + 3000,
          readDraft: async (_pp, id) => {
            if (id === "d1") return draft1()
            if (id === "d2") return draft2Same
            return null
          },
        }),
      )
      expect(hitD2.draft?.draftId).toBe("d2")
      expect(hitD2.dimension?.reviewPromptBuilt).toBe(true)

      // 缓存命中 via listDrafts 回退（无 readDraft）+ 懒加载 snapshot.gold + 缺失草稿 / 跨章草稿
      const noGoldFirst = await runPrepareWriteContext(
        "/proj",
        { draftId: "d1" },
        makeDeps({
          prepareCache: cache,
          now: () => currentTime,
          readDraft: undefined,
          listDrafts: async () => [draft1(), draft2Same, draft3Cross],
        }),
      )
      const hitLazyGold = await runPrepareWriteContext(
        "/proj",
        { prepareId: noGoldFirst.prepareId, draftId: "d2", dimension: "pacing" },
        makeDeps({
          prepareCache: cache,
          now: () => currentTime + 100,
          readDraft: undefined,
          listDrafts: async () => [draft1(), draft2Same, draft3Cross],
        }),
      )
      expect(hitLazyGold.dimension?.reviewPromptBuilt).toBe(true)

      // listDrafts 路径命中同初始草稿（覆盖 L198 cond-expr:0）
      const hitSameListDraft = await runPrepareWriteContext(
        "/proj",
        { prepareId: noGoldFirst.prepareId },
        makeDeps({
          prepareCache: cache,
          now: () => currentTime + 150,
          readDraft: undefined,
          listDrafts: async () => [draft1(), draft2Same],
        }),
      )
      expect(hitSameListDraft.draft?.draftId).toBe("d1")

      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: noGoldFirst.prepareId, draftId: "no-such-draft" },
          makeDeps({
            prepareCache: cache,
            now: () => currentTime + 100,
            readDraft: undefined,
            listDrafts: async () => [draft1()],
          }),
        ),
      ).rejects.toThrow("找不到草稿：no-such-draft")

      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: noGoldFirst.prepareId, draftId: "d3" },
          makeDeps({
            prepareCache: cache,
            now: () => currentTime + 100,
            readDraft: undefined,
            listDrafts: async () => [draft1(), draft3Cross],
          }),
        ),
      ).rejects.toThrow("跨章草稿")

      // 各种缓存拒绝/漂移：未知、过期、项目变化、配置变化、targetChapter、task、retrievalMode、allowRetrievalNetwork、初始草稿缺失、初始草稿正文变化
      await expect(
        runPrepareWriteContext("/proj", { prepareId: "prep_unknown" }, makeDeps({ prepareCache: cache })),
      ).rejects.toThrow("prepareId 未知或已失效")

      const makeFreshId = async () =>
        (
          await runPrepareWriteContext(
            "/proj",
            { draftId: "d1", task: "固定任务", targetChapter: 2 },
            makeDeps({
              prepareCache: cache,
              now: () => currentTime,
              readDraft: async () => draft1(),
            }),
          )
        ).prepareId

      const idExpired = await makeFreshId()
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: idExpired },
          makeDeps({ prepareCache: cache, now: () => currentTime + PREPARE_CACHE_TTL_MS + 1 }),
        ),
      ).rejects.toThrow("prepareId 已过期")

      const idProj = await makeFreshId()
      await expect(
        runPrepareWriteContext(
          "/proj2",
          { prepareId: idProj },
          makeDeps({ prepareCache: cache, readProjectPath: () => "/proj2", now: () => currentTime }),
        ),
      ).rejects.toThrow("prepareId 的项目")

      const idCfg = await makeFreshId()
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: idCfg },
          makeDeps({
            prepareCache: cache,
            readRuntimeConfig: () => makeConfig({ novelMode: false }),
            now: () => currentTime,
          }),
        ),
      ).rejects.toThrow("prepareId 的生效配置")

      const idCh = await makeFreshId()
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: idCh, targetChapter: 5 },
          makeDeps({ prepareCache: cache, now: () => currentTime }),
        ),
      ).rejects.toThrow("prepareId 的 targetChapter")

      const idTask = await makeFreshId()
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: idTask, task: "不同任务" },
          makeDeps({ prepareCache: cache, now: () => currentTime }),
        ),
      ).rejects.toThrow("prepareId 的冻结 task")

      const idMode = await makeFreshId()
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: idMode, retrievalMode: "configured_network" },
          makeDeps({ prepareCache: cache, now: () => currentTime }),
        ),
      ).rejects.toThrow("prepareId 的 retrievalMode")

      const idNet = await makeFreshId()
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: idNet, allowRetrievalNetwork: true },
          makeDeps({ prepareCache: cache, now: () => currentTime }),
        ),
      ).rejects.toThrow("prepareId 的 allowRetrievalNetwork")

      const idMissingInit = await makeFreshId()
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: idMissingInit },
          makeDeps({ prepareCache: cache, now: () => currentTime, readDraft: async () => null }),
        ),
      ).rejects.toThrow("绑定的初始草稿")

      const idChangedInit = await makeFreshId()
      draftContent = "正文被篡改"
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: idChangedInit },
          makeDeps({ prepareCache: cache, now: () => currentTime, readDraft: async () => draft1() }),
        ),
      ).rejects.toThrow("绑定的草稿正文")
      expect(await computeCheckpointDigest(draftContent)).toBeTruthy()
    })

    it("covers end-of-run integrity failures (config/project/expiry drift) and LRU/expiry cache eviction", async () => {
      const cache = createPrepareWriteCache()

      // 准备期间配置漂移（fresh）
      let readCfgCount = 0
      await expect(
        runPrepareWriteContext(
          "/proj",
          {},
          makeDeps({
            prepareCache: cache,
            readRuntimeConfig: () => {
              readCfgCount += 1
              return makeConfig({ novelMode: readCfgCount === 1 })
            },
          }),
        ),
      ).rejects.toThrow("生效配置在准备期间发生变化")

      // 准备期间项目漂移（fresh）
      let readProjCount = 0
      await expect(
        runPrepareWriteContext(
          "/proj",
          {},
          makeDeps({
            prepareCache: cache,
            readProjectPath: () => {
              readProjCount += 1
              return readProjCount === 1 ? "/proj" : "/switched"
            },
          }),
        ),
      ).rejects.toThrow("项目在准备期间发生变化")

      // cacheHit 期间过期、配置漂移、项目漂移 + configured_network 下懒加载 planningView 成功（覆盖 L254-257、L595、L599）
      const nowVal = 1_700_000_000_000
      const baseNet = await runPrepareWriteContext(
        "/proj",
        { allowRetrievalNetwork: true, includePlanningView: false },
        makeDeps({ prepareCache: cache, now: () => nowVal }),
      )
      const hitPlanOk = await runPrepareWriteContext(
        "/proj",
        { prepareId: baseNet.prepareId, includePlanningView: true },
        makeDeps({ prepareCache: cache, now: () => nowVal + 100 }),
      )
      expect(hitPlanOk.planningView).toBeDefined()

      // cacheHit 期间配置漂移（L595）
      let hitCfgRead = 0
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: baseNet.prepareId },
          makeDeps({
            prepareCache: cache,
            now: () => nowVal + 120,
            readRuntimeConfig: () => {
              hitCfgRead += 1
              return makeConfig({ novelMode: hitCfgRead === 1 })
            },
          }),
        ),
      ).rejects.toThrow("生效配置在准备期间发生变化")

      // cacheHit 期间项目漂移（L599）
      const baseProjDrift = await runPrepareWriteContext(
        "/proj",
        { includePlanningView: false },
        makeDeps({ prepareCache: cache, now: () => nowVal }),
      )
      let hitProjRead = 0
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: baseProjDrift.prepareId },
          makeDeps({
            prepareCache: cache,
            now: () => nowVal + 120,
            readProjectPath: () => {
              hitProjRead += 1
              return hitProjRead === 1 ? "/proj" : "/other-end"
            },
          }),
        ),
      ).rejects.toThrow("项目在准备期间发生变化")

      // cacheHit 期间在 resolvePreparePromptAndDimension 后超时过期
      const baseExpire = await runPrepareWriteContext(
        "/proj",
        { includePlanningView: false },
        makeDeps({ prepareCache: cache, now: () => nowVal }),
      )
      let nowCalls = 0
      await expect(
        runPrepareWriteContext(
          "/proj",
          { prepareId: baseExpire.prepareId },
          makeDeps({
            prepareCache: cache,
            now: () => {
              nowCalls += 1
              return nowCalls === 1 ? nowVal + 100 : nowVal + PREPARE_CACHE_TTL_MS * 3
            },
          }),
        ),
      ).rejects.toThrow("在准备期间已过期")

      // 缓存容量驱逐（超过 MAX_PREPARE_CACHE_ENTRIES）及过期条目清理
      const evictCache = createPrepareWriteCache()
      const ids: string[] = []
      for (let i = 0; i < MAX_PREPARE_CACHE_ENTRIES + 2; i += 1) {
        const r = await runPrepareWriteContext(
          "/proj",
          { targetChapter: i + 1 },
          makeDeps({ prepareCache: evictCache, now: () => 1_700_000_000_000 + i * 1000 }),
        )
        ids.push(r.prepareId)
      }
      expect(evictCache.size).toBe(MAX_PREPARE_CACHE_ENTRIES)
      expect(evictCache.has(ids[0]!)).toBe(false)

      // 全部过期后插入新条目前先清理过期条目
      await runPrepareWriteContext(
        "/proj",
        { targetChapter: 99 },
        makeDeps({
          prepareCache: evictCache,
          now: () => 1_700_000_000_000 + PREPARE_CACHE_TTL_MS * 2,
        }),
      )
      expect(evictCache.size).toBe(1)
    })
  })
})
