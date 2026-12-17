import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { FileNode, WikiProject } from "@/types/wiki"
import {
  registerNovelHostPorts,
  resetNovelHostPortsForTest,
  type NovelWikiStatePort,
} from "@/lib/novel/host-port"
import type { GraphEdge, GraphNode } from "./wiki-graph"

const fsMocks = vi.hoisted(() => ({
  fileExists: vi.fn<(path: string) => Promise<boolean>>(),
  listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  pickSave: vi.fn(),
}))

const activationMocks = vi.hoisted(() => ({
  claimProjectOwnership: vi.fn(),
  releaseProjectOwnership: vi.fn(),
  ensureProjectId: vi.fn(),
  upsertProjectInfo: vi.fn(),
  stopScheduledImport: vi.fn(),
  saveScheduledImportConfig: vi.fn(),
  hydrateProjectOnOpen: vi.fn(),
  isTauri: vi.fn<() => boolean>(() => true),
}))

const fetchMocks = vi.hoisted(() => ({
  httpFetch: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: (path: string) => fsMocks.fileExists(path),
    listDirectory: (path: string) => fsMocks.listDirectory(path),
    readFile: (path: string) => fsMocks.readFile(path),
    pickSave: (...args: unknown[]) => fsMocks.pickSave(...args),
  }
})

vi.mock("@/lib/project-owner", () => ({
  claimProjectOwnership: (...args: unknown[]) => activationMocks.claimProjectOwnership(...args),
  releaseProjectOwnership: (...args: unknown[]) => activationMocks.releaseProjectOwnership(...args),
}))

vi.mock("@/lib/project-identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-identity")>()
  return {
    ...actual,
    ensureProjectId: (...args: unknown[]) => activationMocks.ensureProjectId(...args),
    upsertProjectInfo: (...args: unknown[]) => activationMocks.upsertProjectInfo(...args),
  }
})

vi.mock("@/lib/scheduled-import", () => ({
  stopScheduledImport: (...args: unknown[]) => activationMocks.stopScheduledImport(...args),
}))

vi.mock("@/lib/project-store", () => ({
  saveScheduledImportConfig: (...args: unknown[]) =>
    activationMocks.saveScheduledImportConfig(...args),
}))

vi.mock("@/lib/composition-root", () => ({
  hydrateProjectOnOpen: (...args: unknown[]) => activationMocks.hydrateProjectOnOpen(...args),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => activationMocks.isTauri(),
  }
})

vi.mock("./tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tauri-fetch")>()
  return {
    ...actual,
    getHttpFetch: async () => fetchMocks.httpFetch,
  }
})

vi.mock("pinyin-pro", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pinyin-pro")>()
  return {
    ...actual,
    pinyin: (text: string, opts?: Parameters<typeof actual.pinyin>[1]) => {
      if (text.includes("__PINYIN_BOOM__")) {
        throw new Error("simulated pinyin failure")
      }
      return actual.pinyin(text, opts)
    },
  }
})

import { inventoryProjectBackupScope } from "./backup/export"
import {
  buildCharNgrams,
  buildEntityLinkIndex,
  detectDuplicateGroups,
  preClusterDuplicateCandidates,
  scoreDuplicatePair,
  type EntitySummary,
} from "./dedup"
import {
  clearEndpointProbeCacheForTests,
  probeEndpointReachability,
} from "./endpoint-probe"
import { installGlobalErrorHandlers } from "./global-error-handlers"
import {
  computeNodeHops,
  computePageRank,
  findSharedNeighbors,
  findShortestPath,
  runLouvainClustering,
} from "./graph-algorithms"
import {
  buildLlmRequestCacheTrace,
  buildLlmRequestPrefixDescriptor,
  copyLlmRequestCacheTrace,
  LlmRequestTraceCollector,
} from "./llm-request-trace"
import { activateProjectLifecycle, refreshAdoptedProjectFileTree } from "./project-activation"
import { buildWikiGraph } from "./wiki-graph"

function makeNode(id: string, label: string, linkCount = 1): GraphNode {
  return {
    id,
    label,
    type: "entity",
    path: `/proj/wiki/entities/${id}.md`,
    linkCount,
    community: 0,
  }
}

describe("coverage-ratchet: lib/graph-algorithms", () => {
  it("覆盖 Louvain / PageRank / ShortestPath / SharedNeighbors / NodeHops 的全部边界分支", () => {
    const nodes: GraphNode[] = [
      makeNode("a", "甲", 3),
      makeNode("a", "甲重复", 3), // 重复节点 ID -> L81 false
      makeNode("b", "乙", 2),
      makeNode("c", "", 0), // 空 label 孤立节点 -> L127 (n===1) & L132 (label || id)
    ]
    const edges: GraphEdge[] = [
      { source: "a", target: "a", weight: 1 }, // 自环 -> L84 / L176 / L278 / L349 / L382
      { source: "a", target: "ghost", weight: 1 }, // 未知节点 -> L85 / L177 / L277
      { source: "a", target: "b", weight: 0 }, // weight: 0 -> L86
      { source: "b", target: "a", weight: Number.NaN }, // 反向重复边 + NaN weight -> L89 / L178
    ]

    const louvainRes = runLouvainClustering(nodes, edges, 1.0)
    expect(louvainRes.communities.length).toBeGreaterThanOrEqual(2)
    expect(louvainRes.communities.some((c) => c.topNodes.includes("c"))).toBe(true)

    const pr = computePageRank(nodes, edges, { iterations: 5 })
    expect(pr.entries.get("a")?.rawScore).toBeGreaterThan(0)
    expect(pr.entries.get("c")?.isHighImpact).toBe(false)

    // findShortestPath：空起止、未知节点、自环、无 relation、孤立起点
    expect(findShortestPath(nodes, edges, "", "b").found).toBe(false)
    expect(findShortestPath(nodes, edges, "a", "").found).toBe(false)
    expect(findShortestPath(nodes, edges, "c", "a").found).toBe(false)
    const foundPath = findShortestPath(nodes, edges, "a", "b")
    expect(foundPath.found).toBe(true)
    expect(foundPath.hops[0]?.relation).toBe("")

    // findSharedNeighbors：自环、入边（source=shared -> target=selected）、首个选中节点无邻居
    const sharedEdges: GraphEdge[] = [
      { source: "x", target: "x", weight: 1 },
      { source: "shared", target: "x", weight: 1 },
      { source: "shared", target: "y", weight: 1 },
    ]
    expect(findSharedNeighbors(sharedEdges, ["x", "y"])).toEqual(["shared"])
    expect(findSharedNeighbors(sharedEdges, ["isolated", "x"])).toEqual([])

    // computeNodeHops：自环与孤立原点
    const hopsFromIso = computeNodeHops(edges, "c", 3)
    expect(hopsFromIso.size).toBe(1)
    expect(hopsFromIso.get("c")).toBe(0)
  })
})

describe("coverage-ratchet: lib/wiki-graph", () => {
  beforeEach(() => {
    fsMocks.listDirectory.mockReset().mockResolvedValue([])
    fsMocks.fileExists.mockReset().mockResolvedValue(false)
  })

  it("覆盖未注册宿主端口时 getOptionalWikiState()?.dataVersion ?? 0 分支", async () => {
    resetNovelHostPortsForTest()
    fsMocks.listDirectory.mockImplementation(async (p) => {
      if (p.endsWith("/wiki")) {
        return [{ name: "entities", path: `${p}/entities`, is_dir: true, children: [{ name: "a.md", path: `${p}/entities/a.md`, is_dir: false }] }]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue("# Alpha\n内容")
    const graph = await buildWikiGraph("/proj/one-node-graph")
    expect(graph.nodes.length).toBeGreaterThanOrEqual(1)
  })
})

describe("coverage-ratchet: lib/global-error-handlers", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("覆盖无 window 返回空 disposer、默认 window 挂载及 error/unhandledrejection 全回退分支", () => {
    // 1. node 环境 window === undefined -> L19[1], L21, 空 disposer 执行
    const noopDispose = installGlobalErrorHandlers()
    expect(() => noopDispose()).not.toThrow()

    // 2. stub 全局 window，调用无参 installGlobalErrorHandlers() 走默认参数 L19[0]
    const listeners: Record<string, Array<(ev: unknown) => void>> = {
      error: [],
      unhandledrejection: [],
    }
    const fakeWindow = {
      addEventListener: vi.fn((type: string, fn: (ev: unknown) => void) => {
        listeners[type]?.push(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: (ev: unknown) => void) => {
        listeners[type] = (listeners[type] ?? []).filter((x) => x !== fn)
      }),
    }
    vi.stubGlobal("window", fakeWindow)

    const dispose = installGlobalErrorHandlers()
    expect(fakeWindow.addEventListener).toHaveBeenCalledTimes(2)

    // 触发非 Error 且空字段的 error 事件（L24-28 全部 falsy 回退）
    listeners.error[0]?.({
      error: "not-an-error",
      message: "",
      filename: "",
      lineno: 0,
      colno: 0,
    })
    // 触发有 message 但无 Error 对象的 error 事件
    listeners.error[0]?.({
      error: null,
      message: "plain message",
      filename: "a.js",
      lineno: 10,
      colno: 2,
    })
    // 触发非 Error reason 的 unhandledrejection（非空串 & 空串 -> L36 / L39）
    listeners.unhandledrejection[0]?.({ reason: "plain rejection" })
    listeners.unhandledrejection[0]?.({ reason: "" })

    dispose()
    dispose() // 幂等二次释放
    expect(fakeWindow.removeEventListener).toHaveBeenCalledTimes(2)
  })
})

describe("coverage-ratchet: lib/project-activation", () => {
  beforeEach(() => {
    fsMocks.listDirectory.mockReset().mockResolvedValue([])
    activationMocks.claimProjectOwnership.mockReset().mockResolvedValue({ ok: true })
    activationMocks.releaseProjectOwnership.mockReset().mockResolvedValue(undefined)
    activationMocks.ensureProjectId.mockReset().mockResolvedValue("pid-1")
    activationMocks.upsertProjectInfo.mockReset().mockResolvedValue(undefined)
    activationMocks.stopScheduledImport.mockReset().mockResolvedValue(undefined)
    activationMocks.saveScheduledImportConfig.mockReset().mockResolvedValue(undefined)
    activationMocks.hydrateProjectOnOpen.mockReset().mockResolvedValue(undefined)
    activationMocks.isTauri.mockReset().mockReturnValue(true)
  })

  it("覆盖 activateProjectLifecycle 空路径默认文案、根路径兜底名、身份准备失败回滚与切换各非致命降级", async () => {
    // 1. 空路径 + 默认 emptyPathError
    await expect(
      activateProjectLifecycle({ path: "   ", mode: "open" }),
    ).rejects.toThrow("项目路径不能为空")

    // 设置当前已打开旧项目以触发 isSwitching
    const currentProject: WikiProject = { id: "old-id", name: "Old", path: "/old/proj" }
    const fakeState = {
      project: currentProject,
      scheduledImportConfig: { enabled: false, intervalMinutes: 30, sourceDir: "" },
    } as unknown as NovelWikiStatePort
    registerNovelHostPorts({
      wikiStore: {
        getState: () => fakeState,
        setState: vi.fn(),
      },
    })

    // 2. 根路径 "/" 无 name 且有 id -> fallbackName === "Novel"（L94 / L99）
    const rootRes = await activateProjectLifecycle({ path: "/", id: "root-id", mode: "open" })
    expect(rootRes.name).toBe("Novel")

    // 3. 无 id、带空白包裹 name，且 ensureProjectId 失败 + rollback 释放锁也失败（L87 / L107-108 / L122-123）
    activationMocks.ensureProjectId.mockRejectedValueOnce(new Error("id boom"))
    activationMocks.releaseProjectOwnership.mockRejectedValueOnce(new Error("rollback lock boom"))
    await expect(
      activateProjectLifecycle({ path: "/new/proj", name: "  Custom  ", mode: "open" }),
    ).rejects.toThrow("id boom")

    // 4. 切换项目时：带有效 name（无 id）、stopScheduledImport / saveScheduledImportConfig / 释放旧锁全部失败但主流程成功（L107-108 / L134 / L144 / L168）
    activationMocks.stopScheduledImport.mockRejectedValueOnce(new Error("stop boom"))
    activationMocks.saveScheduledImportConfig.mockRejectedValueOnce(new Error("save boom"))
    activationMocks.releaseProjectOwnership.mockRejectedValueOnce(new Error("release old boom"))
    const switched = await activateProjectLifecycle({
      path: "/new/proj-2",
      name: "  新书名  ",
      mode: "switch",
    })
    expect(switched.name).toBe("新书名")
    expect(switched.projectId).toBe("pid-1")
  })

  it("覆盖 refreshAdoptedProjectFileTree 的全部提前返回、isDesktop 与空 store 分支", async () => {
    // 1. 空 targetRoot / 缺 setFileTree -> L190
    expect(
      await refreshAdoptedProjectFileTree({
        targetRoot: "   ",
        getActiveProjectPath: () => "/p",
        isMounted: () => true,
        setFileTree: vi.fn(),
      }),
    ).toBe(false)
    expect(
      await refreshAdoptedProjectFileTree({
        targetRoot: "/p",
        getActiveProjectPath: () => "/p",
        isMounted: () => true,
        setFileTree: null,
      }),
    ).toBe(false)

    // 2. 自定义 isDesktop() 返回 false -> L193
    expect(
      await refreshAdoptedProjectFileTree({
        targetRoot: "/p",
        getActiveProjectPath: () => "/p",
        isMounted: () => true,
        setFileTree: vi.fn(),
        isDesktop: () => false,
      }),
    ).toBe(false)

    // 3. getActiveProjectPath 返回纯空白 -> isSameAdoptedProjectRoot L41
    expect(
      await refreshAdoptedProjectFileTree({
        targetRoot: "/p",
        getActiveProjectPath: () => "   ",
        isMounted: () => true,
        setFileTree: vi.fn(),
        isDesktop: () => true,
      }),
    ).toBe(false)

    // 4. 宿主未注册（storeState === null -> L213 / L215）允许刷新成功
    resetNovelHostPortsForTest()
    const setTree = vi.fn()
    expect(
      await refreshAdoptedProjectFileTree({
        targetRoot: "/p",
        getActiveProjectPath: () => "/p",
        isMounted: () => true,
        setFileTree: setTree,
        isDesktop: () => true,
      }),
    ).toBe(true)
    expect(setTree).toHaveBeenCalledWith([])

    // 5. store 存在但 project === null -> storeState.project?.path ?? ""（L216）返回 false
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: null }) as unknown as NovelWikiStatePort,
        setState: vi.fn(),
      },
    })
    expect(
      await refreshAdoptedProjectFileTree({
        targetRoot: "/p",
        getActiveProjectPath: () => "/p",
        isMounted: () => true,
        setFileTree: vi.fn(),
        isDesktop: () => true,
      }),
    ).toBe(false)
  })
})

describe("coverage-ratchet: lib/dedup", () => {
  it("覆盖 buildCharNgrams 空输出兜底、pinyin 异常回退、并查集已同根与预聚类去重过滤分支", async () => {
    // 1. L324：sizes 都大于文本长度时 out.size === 0 回退加入 norm
    const ngrams = buildCharNgrams("abc", [5])
    expect([...ngrams]).toEqual(["abc"])

    // 1b. L225[1]：title 与 slug 归一化同键且同 canonicalName 时跳过重复候选
    const linkIdx = buildEntityLinkIndex([
      { type: "entity", slug: "hero", title: "Hero", tags: [], description: "", path: "/hero.md" },
    ])
    expect(linkIdx.byNormalizedName.hero).toHaveLength(1)

    // 2. L364-365：pinyin 抛错时回退 normalizeEntityLinkKey
    const boomA: EntitySummary = {
      type: "entity",
      slug: "boom-a",
      title: "__PINYIN_BOOM__",
      tags: [],
      description: "",
      path: "/a.md",
    }
    const boomB: EntitySummary = {
      type: "entity",
      slug: "boom-b",
      title: "__PINYIN_BOOM__",
      tags: [],
      description: "",
      path: "/b.md",
    }
    expect(scoreDuplicatePair(boomA, boomB).score).toBeGreaterThan(0)

    // 3. L466：三两两相似构成三角形，第三条边合并时 rx === ry
    const tri: EntitySummary[] = [
      { type: "entity", slug: "hero-1", title: "青云剑宗长老", tags: [], description: "", path: "/1.md" },
      { type: "entity", slug: "hero-2", title: "青云剑宗大长老", tags: [], description: "", path: "/2.md" },
      { type: "entity", slug: "hero-3", title: "青云剑宗执事长老", tags: [], description: "", path: "/3.md" },
    ]
    const pre = preClusterDuplicateCandidates(tri, { minScore: 0.3 })
    expect(pre.clusters).toHaveLength(1)
    expect(pre.clusters[0]).toHaveLength(3)

    // 4. L531 / L533：detectDuplicateGroups preCluster 路径过滤无效 slug、notDuplicates 与重复组
    const groups = await detectDuplicateGroups(
      tri,
      async () =>
        JSON.stringify({
          groups: [
            { slugs: ["hero-1", "ghost-slug"], reason: "仅1个有效", confidence: "high" },
            { slugs: ["hero-1", "hero-2"], reason: "已在 notDuplicates", confidence: "high" },
            { slugs: ["hero-2", "hero-3"], reason: "有效重复组", confidence: "high" },
            { slugs: ["hero-3", "hero-2"], reason: "反序重复组应跳过", confidence: "high" },
          ],
        }),
      {
        preCluster: true,
        preClusterMinScore: 0.3,
        notDuplicates: [["hero-1", "hero-2"]],
      },
    )
    expect(groups).toHaveLength(1)
    expect(groups[0]?.slugs).toEqual(["hero-2", "hero-3"])
  })
})

describe("coverage-ratchet: lib/endpoint-probe", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    clearEndpointProbeCacheForTests()
    fetchMocks.httpFetch.mockReset().mockResolvedValue({ status: 200 })
    resetNovelHostPortsForTest()
  })

  afterEach(() => {
    vi.useRealTimers()
    clearEndpointProbeCacheForTests()
  })

  it("覆盖缓存淘汰（过期清理真/假分支、容量满时淘汰最旧键、覆盖已过期旧键与 proxyConfig 异常兜底）", async () => {
    // 1. 触发 resolveProxyState catch 分支（getter 抛错）
    const throwingState = {} as NovelWikiStatePort
    Object.defineProperty(throwingState, "proxyConfig", {
      get() {
        throw new Error("proxy getter fail")
      },
    })
    registerNovelHostPorts({
      wikiStore: {
        getState: () => throwingState,
        setState: vi.fn(),
      },
    })
    const res0 = await probeEndpointReachability("https://probe-err.example/v1/chat/completions")
    expect(res0.reachable).toBe(true)

    resetNovelHostPortsForTest()
    clearEndpointProbeCacheForTests()

    // 2. 写入 64 条（t=0），推进 3 分钟再写 64 条（共 128 条）
    for (let i = 0; i < 64; i += 1) {
      await probeEndpointReachability(`https://early-${i}.example/v1/chat/completions`)
    }
    vi.advanceTimersByTime(3 * 60 * 1000)
    for (let i = 0; i < 64; i += 1) {
      await probeEndpointReachability(`https://late-${i}.example/v1/chat/completions`)
    }

    // 再推进 3 分钟：前 64 条已过期（<= now），后 64 条仍有效（> now）；插入第 129 条触发过期清扫的真/假双分支
    vi.advanceTimersByTime(3 * 60 * 1000)
    await probeEndpointReachability("https://trigger-sweep.example/v1/chat/completions")

    // 3. 继续填满至 128 条全部未过期，再插入 1 条触发 while 淘汰最旧键分支（L59-62）
    for (let i = 0; i < 64; i += 1) {
      await probeEndpointReachability(`https://fresh-${i}.example/v1/chat/completions`)
    }
    expect(fetchMocks.httpFetch).toHaveBeenCalledTimes(194)

    // 4. 推进 6 分钟令现有键全部过期，重探同一 URL 命中 L53 probeCache.has(key) -> delete(key)
    vi.advanceTimersByTime(6 * 60 * 1000)
    await probeEndpointReachability("https://fresh-63.example/v1/chat/completions")
    expect(fetchMocks.httpFetch).toHaveBeenCalledTimes(195)
  })
})

describe("coverage-ratchet: lib/llm-request-trace", () => {
  it("覆盖 claude-code / codex-cli apiMode、数组消息体隐式前缀检测、collector maxTraces 边界与 cacheWriteTokens 复制", async () => {
    const baseCfg: LlmConfig = {
      provider: "claude-code",
      apiKey: "",
      model: "claude",
      maxContextSize: 32000,
      customEndpoint: "",
      ollamaUrl: "",
    }
    const ccTrace = buildLlmRequestCacheTrace({
      config: baseCfg,
      startedAt: 100,
      finishedAt: 200,
      usage: { inputTokens: 10, outputTokens: 5, cacheWriteInputTokens: 42 },
      status: "success",
    })
    expect(ccTrace.apiMode).toBe("claude_code_cli")
    expect(copyLlmRequestCacheTrace(ccTrace).cacheWriteTokens).toBe(42)

    const codexTrace = buildLlmRequestCacheTrace({
      config: { ...baseCfg, provider: "codex-cli", model: "codex" },
      startedAt: 100,
      finishedAt: 150,
      status: "success",
    })
    expect(codexTrace.apiMode).toBe("codex_cli")

    // hasNonEmptyMessageContent 数组内容分支：纯空白 text -> false；非空 text -> true；image 块 -> true
    const openaiCfg: LlmConfig = { ...baseCfg, provider: "openai", model: "gpt-4o" }
    const emptyArrPrefix = await buildLlmRequestPrefixDescriptor(openaiCfg, [
      { role: "system", content: [{ type: "text", text: "   " }] },
    ])
    expect(emptyArrPrefix.prefixFingerprint).toBeUndefined()

    const textArrPrefix = await buildLlmRequestPrefixDescriptor(openaiCfg, [
      { role: "system", content: [{ type: "text", text: "   " }, { type: "text", text: "规则" }] },
    ])
    expect(textArrPrefix.prefixFingerprint).toBeDefined()

    const imgArrPrefix = await buildLlmRequestPrefixDescriptor(openaiCfg, [
      {
        role: "system",
        content: [{ type: "image", mediaType: "image/png", dataBase64: "AAAA" }],
      },
    ])
    expect(imgArrPrefix.prefixFingerprint).toBeDefined()

    // LlmRequestTraceCollector maxTraces 分支：有限正整数 / <=0 / NaN
    const cFinite = new LlmRequestTraceCollector({ maxTraces: 2 })
    cFinite.record(ccTrace)
    cFinite.record({ ...ccTrace, startedAt: 200, finishedAt: 250 })
    cFinite.record({ ...ccTrace, startedAt: 300, finishedAt: 350 })
    expect(cFinite.snapshot().requests).toHaveLength(2)
    expect(cFinite.snapshot().omittedRequestCount).toBe(1)

    const cZero = new LlmRequestTraceCollector({ maxTraces: 0 })
    const cNaN = new LlmRequestTraceCollector({ maxTraces: Number.NaN })
    cZero.record(ccTrace)
    cNaN.record(ccTrace)
    expect(cZero.snapshot().requests).toHaveLength(1)
    expect(cNaN.snapshot().requests).toHaveLength(1)
  })
})

describe("coverage-ratchet: lib/backup/export", () => {
  beforeEach(() => {
    fsMocks.fileExists.mockReset()
    fsMocks.listDirectory.mockReset()
  })

  it("覆盖 safeFileExists/safeListDirectory 降级、空目录/无名节点递归路径与 wiki/无知识根分支", async () => {
    // 1. QM 不存在、wiki 存在；listDirectory 返回包含空子目录、无 name 嵌套目录、无 name 叶子（有 path 与无 path）
    fsMocks.fileExists.mockImplementation(async (p) => {
      if (p === "/proj/QM") throw new Error("stat error") // 触发 safeFileExists catch (L104-105)
      if (p === "/proj/wiki") return true // 触发 else if wiki (L173-174)
      if (p === "/proj/.novel/snapshots") return true
      if (p === "/proj/.qm-drafts") return true
      return false
    })
    fsMocks.listDirectory.mockImplementation(async (p) => {
      if (p === "/proj/wiki") {
        return [
          { name: "empty-dir", path: "/proj/wiki/empty-dir", is_dir: true, children: [] },
          {
            name: "chapters",
            path: "/proj/wiki/chapters",
            is_dir: true,
            children: [
              {
                name: "",
                path: "/proj/wiki/chapters",
                is_dir: true,
                children: [
                  { name: "ch01.md", path: "/proj/wiki/chapters/ch01.md", is_dir: false },
                ],
              },
            ],
          },
          // 顶层无 name 但有 path 的叶子（L134-135）
          { name: undefined as unknown as string, path: "/proj/wiki/orphan.md", is_dir: false },
          // 顶层无 name 且无 path 的叶子（L134 false）
          { name: "", path: "", is_dir: false },
        ]
      }
      if (p === "/proj/.novel/snapshots") {
        // 触发 listDirectory 返回 undefined -> ?? [] (L111)
        return undefined as unknown as FileNode[]
      }
      if (p === "/proj/.qm-drafts") {
        // 触发 safeListDirectory catch (L113-114)
        throw new Error("list dir boom")
      }
      return []
    })

    const inv1 = await inventoryProjectBackupScope("/proj")
    expect(inv1.knowledgeRoot).toBe("wiki")
    expect(inv1.chapters).toBe(1)
    expect(inv1.settings).toBe(1)
    expect(inv1.snapshots).toBe(0)
    expect(inv1.qmDrafts).toBe(0)

    // 2. QM 和 wiki 均不存在 -> knowledgeRoot === null (L180 false)
    fsMocks.fileExists.mockResolvedValue(false)
    const inv2 = await inventoryProjectBackupScope("/proj-none")
    expect(inv2.knowledgeRoot).toBeNull()
    expect(inv2.chapters).toBe(0)
  })
})
