// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  listDirectory: vi.fn(),
  getFileModifiedTime: vi.fn(),
  readFile: vi.fn(),
  writeFilesAtomic: vi.fn(),
  ensureDirectory: vi.fn(),
  listSnapshots: vi.fn(),
  loadSnapshot: vi.fn(),
  loadProjectionStatusLedger: vi.fn(),
  invokeTyped: vi.fn(),
  listen: vi.fn(),
  needsCloudAiConsentCheckForProvider: vi.fn(),
  ensureCloudAiConsentForProvider: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invokeTyped(...args),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (...args: unknown[]) => mocks.listDirectory(...args),
    getFileModifiedTime: (...args: unknown[]) => mocks.getFileModifiedTime(...args),
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    writeFilesAtomic: (...args: unknown[]) => mocks.writeFilesAtomic(...args),
    writeFileAtomic: (...args: unknown[]) => mocks.writeFilesAtomic(...args),
    createDir: (...args: unknown[]) => mocks.ensureDirectory(...args),
    ensureDir: (...args: unknown[]) => mocks.ensureDirectory(...args),
  }
})

vi.mock("@/lib/novel/chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter/chapter-ingest")>()
  return {
    ...actual,
    listSnapshots: (...args: unknown[]) => mocks.listSnapshots(...args),
    loadSnapshot: (...args: unknown[]) => mocks.loadSnapshot(...args),
  }
})

vi.mock("@/lib/novel/projection-status-ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/projection-status-ledger")>()
  return {
    ...actual,
    loadProjectionStatusLedger: (...args: unknown[]) => mocks.loadProjectionStatusLedger(...args),
  }
})

vi.mock("@/lib/tauri-ipc-contracts.generated", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-ipc-contracts.generated")>()
  return {
    ...actual,
    invokeTyped: (...args: unknown[]) => mocks.invokeTyped(...args),
  }
})

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => mocks.listen(...args),
}))

vi.mock("@/lib/privacy-consent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/privacy-consent")>()
  return {
    ...actual,
    needsCloudAiConsentCheckForProvider: (...args: unknown[]) =>
      mocks.needsCloudAiConsentCheckForProvider(...args),
    ensureCloudAiConsentForProvider: (...args: unknown[]) =>
      mocks.ensureCloudAiConsentForProvider(...args),
  }
})

import { contextPackToPrompt } from "./novel/context/context-engine-prompt"
import type { ContextPack } from "./novel/context/context-engine-types"
import {
  __resetTemporalFactsCacheForTests,
  clearDriftSampleCache,
  listSnapshotEntriesWithMtime,
  loadCommittedSnapshotFactsCached,
  loadTemporalFactsCached,
  sampleTruthFoldDriftCached,
} from "./novel/context/context-engine-temporal"
import {
  parseAcpSessionUpdate,
  parseAcpUsage,
  runAntigravitySubagent,
} from "./antigravity-acp-client"
import {
  subscribeStatusJson,
  startDeepChapterSession,
  updateNovelSessionStatus,
  saveNovelSessionStatus,
  type NovelSessionStatus,
} from "./novel/novel-session-status"

function makeMinimalPack(overrides?: Partial<ContextPack>): ContextPack {
  return {
    task: "写第10章决战开端",
    chapterGoal: "",
    canonRules: "绝不可违反世界铁律：灵石只能从主脉开采。".repeat(40),
    outline: "第一幕主角潜入宗门藏经阁夺回玄铁残卷，触发护山大阵。".repeat(30),
    recentSummaries: ["第8章摘要", "第9章摘要"],
    recentChapterContents: ["第九章完整正文内容，风雪漫天。".repeat(60)],
    previousChapterEnding: "",
    characterStates: "林凡：炼气九层，身负暗伤，手持青锋剑。".repeat(25),
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "玉佩内藏上古阵眼钥匙。".repeat(25),
    timeline: "",
    relatedSettings: "修真界分九州，北荒严寒。".repeat(25),
    writingStyle: "凌厉简洁，避免套话。",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "禁止主角瞬间无伤破境。".repeat(25),
    nextChapterAdvice: "",
    revisionDirectives: "",
    gaps: [],
    ...overrides,
  }
}

describe("release v2.52 coverage logic batch 9", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetTemporalFactsCacheForTests()
    mocks.ensureDirectory.mockResolvedValue(undefined)
    mocks.writeFilesAtomic.mockResolvedValue(undefined)
    mocks.listSnapshots.mockResolvedValue([])
    mocks.loadSnapshot.mockResolvedValue(null)
    mocks.loadProjectionStatusLedger.mockResolvedValue(undefined)
    mocks.needsCloudAiConsentCheckForProvider.mockReturnValue(false)
    mocks.ensureCloudAiConsentForProvider.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("covers context-engine-prompt extreme P0 truncation, binary search fallback, and restorePack budget edges", () => {
    // 1. 极窄 tokenBudget：触发 P0 分段保底压缩 + 二分收缩 + 终极 safeSlice + [P0预算受限]
    const heavyPack = makeMinimalPack()
    const ultraTight = contextPackToPrompt(heavyPack, 25)
    expect(ultraTight).toContain("P0预算受限")

    // 2. 适中偏紧预算：触发 P0 压缩后进入 compactPrompt / buildMinPrompt 二分搜索区间
    const tightMid = contextPackToPrompt(heavyPack, 95)
    expect(tightMid.length).toBeGreaterThan(20)
    const tight140 = contextPackToPrompt(heavyPack, 140)
    expect(tight140.length).toBeGreaterThan(20)

    // 3. 仅有非 P0 分段（无 canonRules/outline/mustAvoid）在极小预算下回退 candidates = keptSections
    const nonP0Only = makeMinimalPack({
      task: "短任务",
      canonRules: "",
      outline: "",
      mustAvoid: "",
      recentSummaries: [],
      recentChapterContents: [],
      characterStates: "角色状态详情记录。".repeat(80),
      foreshadowingStates: "伏笔线索记录。".repeat(80),
      relatedSettings: "",
      writingStyle: "",
    })
    const trimmedNonP0 = contextPackToPrompt(nonP0Only, 60)
    expect(trimmedNonP0.length).toBeGreaterThan(10)

    // 4. 触发 Pass 2 压缩与 restorePack 截断分支（足够容纳压缩主体但仅容部分 restorePack）
    const restorePackHeavy = makeMinimalPack({
      recentChapterContents: ["超长前章正文片段用于撑爆预算触发 L2/L3/L4 压缩恢复包。".repeat(200)],
      characterStates: "角色甲：境界筑基，携玄铁剑。".repeat(12),
      foreshadowingStates: "伏笔一：暗门机关未触发。".repeat(12),
    })
    const mediumPrompt = contextPackToPrompt(restorePackHeavy, 420)
    expect(mediumPrompt.length).toBeGreaterThan(50)

    // 5. 预算恰好容纳完整 restorePack 时的直通分支
    const generousTrimPrompt = contextPackToPrompt(restorePackHeavy, 950)
    expect(generousTrimPrompt.length).toBeGreaterThan(100)
  })

  it("covers context-engine-temporal drift singleflight/LRU, mtime fallback, and degraded cache skip", async () => {
    // 1. sampleTruthFoldDriftCached 并发 singleflight + LRU > 32 淘汰 + clearDriftSampleCache(pp)
    mocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir.endsWith("/.novel")) {
        return [{ name: "facts.json", path: `${dir}/facts.json`, is_dir: false, mtime_ms: 1000 }]
      }
      return [{ name: "1.snapshot.json", path: `${dir}/1.snapshot.json`, is_dir: false, mtime_ms: 2000 }]
    })

    let resolveSample!: (v: { checkedAt: number; drifted: boolean; reason?: string } | null) => void
    const pendingSample = new Promise<{ checkedAt: number; drifted: boolean; reason?: string } | null>((r) => {
      resolveSample = r
    })
    const sampleFn = vi.fn().mockImplementation(() => pendingSample)

    const p1 = sampleTruthFoldDriftCached("C:/proj-sf", sampleFn as never)
    const p2 = sampleTruthFoldDriftCached("C:/proj-sf", sampleFn as never)
    // 触发 clearDriftSampleCache 清理匹配前缀的 inFlight 键
    clearDriftSampleCache("C:/other-proj")
    resolveSample({ checkedAt: Date.now(), drifted: false })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual(r2)
    expect(sampleFn).toHaveBeenCalledTimes(1)

    // 灌满超过 DRIFT_SAMPLE_CACHE_MAX(32) 触发 LRU 淘汰
    const fastSample = vi.fn().mockResolvedValue({ checkedAt: 1, drifted: false })
    for (let i = 0; i < 36; i += 1) {
      await sampleTruthFoldDriftCached(`C:/proj-lru-${i}`, fastSample as never)
    }
    clearDriftSampleCache("C:/proj-lru-0")

    // 2. listSnapshotEntriesWithMtime: 无 mtime_ms 回退 getFileModifiedTime + 重复路径去重 + 非 ENOENT 降级
    mocks.listDirectory.mockResolvedValueOnce([
      { name: "1.snapshot.json", path: "C:/p/.novel/snapshots/1.snapshot.json", is_dir: false },
      { name: "1.snapshot.json", path: "C:/p/.novel/snapshots/1.snapshot.json", is_dir: false },
      { name: "2.snapshot.json", path: "C:/p/.novel/snapshots/2.snapshot.json", is_dir: false, mtime_ms: 500 },
      { name: "outline-1.snapshot.json", path: "C:/p/.novel/snapshots/outline-1.snapshot.json", is_dir: false, mtime_ms: 100 },
    ])
    mocks.getFileModifiedTime.mockRejectedValueOnce(new Error("EACCES permission denied"))
    const entries = await listSnapshotEntriesWithMtime("C:/p")
    expect(entries).toHaveLength(3)
    expect(entries[0]!.snapshotMtime).toBe(0)

    // 3. loadCommittedSnapshotFactsCached: fallback snapshotsDir.children + snapshots.length < entriesCount 降级不写缓存
    mocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir.endsWith("/.novel")) {
        return [
          { name: "facts.json", path: `${dir}/facts.json`, is_dir: false },
          { name: "projection-status.json", path: `${dir}/projection-status.json`, is_dir: false },
          {
            name: "snapshots",
            path: `${dir}/snapshots`,
            is_dir: true,
            children: [
              { name: "1.snapshot.json", path: `${dir}/snapshots/1.snapshot.json`, is_dir: false, mtime_ms: 10 },
              { name: "2.snapshot.json", path: `${dir}/snapshots/2.snapshot.json`, is_dir: false, mtime_ms: 20 },
            ],
          },
        ]
      }
      throw new Error("ENOENT: no such file")
    })
    mocks.getFileModifiedTime.mockRejectedValue(new Error("EIO disk error"))
    mocks.listSnapshots.mockResolvedValue([1, 2])
    mocks.loadSnapshot.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    mocks.loadProjectionStatusLedger.mockRejectedValueOnce(new Error("EIO ledger broken"))
    const committedFacts = await loadCommittedSnapshotFactsCached("C:/p-degraded")
    expect(Array.isArray(committedFacts)).toBe(true)

    // 4. loadTemporalFactsCached: empty entries 走 facts.json 解析失败降级 + non-empty entries 走 facts.json 读取非 ENOENT 降级
    mocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir.endsWith("/.novel")) return [{ name: "facts.json", path: `${dir}/facts.json`, is_dir: false, mtime_ms: 99 }]
      return []
    })
    mocks.readFile.mockResolvedValueOnce("{broken-json")
    const emptyDegraded = await loadTemporalFactsCached("C:/p-empty-bad")
    expect(emptyDegraded).toEqual([])

    mocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir.endsWith("/.novel")) return [{ name: "facts.json", path: `${dir}/facts.json`, is_dir: false, mtime_ms: 99 }]
      return [{ name: "1.snapshot.json", path: `${dir}/1.snapshot.json`, is_dir: false, mtime_ms: 99 }]
    })
    mocks.readFile.mockRejectedValueOnce(new Error("EACCES facts denied"))
    mocks.listSnapshots.mockResolvedValueOnce([1])
    mocks.loadSnapshot.mockResolvedValueOnce(null)
    mocks.loadProjectionStatusLedger.mockResolvedValueOnce(undefined)
    const nonEmptyDegraded = await loadTemporalFactsCached("C:/p-nonempty-bad")
    expect(nonEmptyDegraded).toEqual([])
  })

  it("covers antigravity-acp-client payload/locations/plan/commands caps and subagent abort races", async () => {
    // 1. parseAcpSessionUpdate: 长 payload 截断 + 不可序列化对象 + locations(string/uri+line/无效项/超上限)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const longText = "Bearer secret_token_123456 " + "x".repeat(2000)
    const toolUpdate = parseAcpSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        id: "t-1",
        name: "read_chapter",
        rawInput: longText,
        rawOutput: circular,
        locations: [
          "chapters/ch1.md",
          { uri: "chapters/ch2.md", line: 12.8 },
          { path: "   " },
          null,
          "a", "b", "c", "d", "e", "f", "g", "h", "i",
        ],
      },
    })
    expect(toolUpdate?.type).toBe("tool_call")
    if (toolUpdate?.type === "tool_call") {
      expect(toolUpdate.rawInput).toContain("Bearer [REDACTED]")
      expect(toolUpdate.rawInput?.endsWith("…")).toBe(true)
      expect(toolUpdate.rawOutput).toBeUndefined()
      expect(toolUpdate.locations?.length).toBeLessThanOrEqual(8)
      expect(toolUpdate.locations).toContain("chapters/ch2.md:12")
    }

    // 2. plan 与 available_commands 上限截断 + 无效项跳过
    const planUpdate = parseAcpSessionUpdate({
      update: {
        sessionUpdate: "plan",
        entries: [
          null,
          { content: "   " },
          ...Array.from({ length: 35 }, (_, i) => ({ content: `step-${i}`, status: i === 0 ? "" : "done", priority: i === 0 ? "high" : "" })),
        ],
      },
    })
    expect(planUpdate?.type).toBe("plan")
    if (planUpdate?.type === "plan") {
      expect(planUpdate.entries.length).toBe(30)
    }

    const cmdUpdate = parseAcpSessionUpdate({
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          null,
          { name: "" },
          ...Array.from({ length: 45 }, (_, i) => ({ name: `/cmd${i}`, description: i === 0 ? "desc" : "  " })),
        ],
      },
    })
    expect(cmdUpdate?.type).toBe("available_commands_update")
    if (cmdUpdate?.type === "available_commands_update") {
      expect(cmdUpdate.commands.length).toBe(40)
    }

    expect(parseAcpUsage({ cachedTokens: 10, thoughtTokens: 5 })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 10,
      thoughtTokens: 5,
      totalTokens: 0,
    })

    // 3. runAntigravitySubagent: consent 期间被 abort 取消
    const acConsent = new AbortController()
    mocks.needsCloudAiConsentCheckForProvider.mockReturnValueOnce(true)
    mocks.ensureCloudAiConsentForProvider.mockImplementationOnce(async () => {
      acConsent.abort()
    })
    await expect(
      runAntigravitySubagent({ task: "review" }, { signal: acConsent.signal }),
    ).rejects.toThrow("操作已取消")

    // 4. runAntigravitySubagent: 运行中 abort 触发 cancelAntigravitySubagent 失败告警 + invokePromise 延迟 reject 隔离 + 无 randomUUID fallback
    const origCrypto = globalThis.crypto
    vi.stubGlobal("crypto", {})
    try {
      const acRun = new AbortController()
      let rejectInvoke!: (err: Error) => void
      mocks.invokeTyped.mockImplementation((cmd: string) => {
        if (cmd === "antigravity_subagent_run") {
          return new Promise((_res, rej) => {
            rejectInvoke = rej
          })
        }
        if (cmd === "antigravity_subagent_cancel") {
          return Promise.reject(new Error("cancel rpc failed"))
        }
        return Promise.resolve(true)
      })
      const runPromise = runAntigravitySubagent({ task: "slow-task" }, { signal: acRun.signal })
      acRun.abort()
      await expect(runPromise).rejects.toThrow("操作已取消")
      rejectInvoke(new Error("late invoke failure"))
      await Promise.resolve()
    } finally {
      vi.stubGlobal("crypto", origCrypto)
    }

    // 5. runAntigravitySubagent: resolve 瞬间 signal 已 aborted 仍抛出取消
    const acAfter = new AbortController()
    mocks.invokeTyped.mockImplementationOnce(async () => {
      acAfter.abort()
      return { ok: true, output: "done" }
    })
    await expect(
      runAntigravitySubagent({ task: "edge", runId: "explicit-run-1" }, { signal: acAfter.signal }),
    ).rejects.toThrow("操作已取消")
  })

  it("covers novel-session-status CAS conflict/merge, schema guard, and watcher out-of-order/error paths", async () => {
    // 1. startDeepChapterSession: unsupported schema_version 拒绝覆盖
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({ schema_version: 999, session_id: "future" }))
    await expect(
      startDeepChapterSession({
        projectPath: "C:/proj-schema",
        conversationId: "conv-1",
        chapterNumber: 1,
        userRequest: "写序章",
      }),
    ).rejects.toThrow("schema_version=999")

    // 2. startDeepChapterSession: 损坏 status.json 且保全失败（writeFilesAtomic 抛错）拒绝覆盖
    mocks.readFile.mockResolvedValueOnce("{corrupt-json")
    mocks.writeFilesAtomic.mockRejectedValueOnce(new Error("disk full"))
    await expect(
      startDeepChapterSession({
        projectPath: "C:/proj-corrupt",
        conversationId: "conv-1",
        chapterNumber: 1,
        userRequest: "写序章",
      }),
    ).rejects.toThrow("preservation failed")

    // 3. updateNovelSessionStatus: mutator 返回 null 早退
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    const noChange = await updateNovelSessionStatus("C:/proj-null", () => null)
    expect(noChange).toBeNull()

    // 4. saveNovelSessionStatus: 先通过 startDeepChapterSession 产出完整合法 status，再验证原生 CAS 冲突重试合并
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke: (...args: unknown[]) => mocks.invokeTyped(...args) } })
    try {
      let persistedStatus = ""
      mocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
      mocks.writeFilesAtomic.mockImplementationOnce(async (pairs: [string, string][]) => {
        persistedStatus = pairs[0]![1]
      })
      mocks.readFile.mockImplementationOnce(async () => persistedStatus)
      const baseStatus = await startDeepChapterSession({
        projectPath: "C:/proj-cas",
        conversationId: "conv-1",
        chapterNumber: 1,
        userRequest: "目标",
      })
      const serialized = JSON.stringify(baseStatus, null, 2)
      mocks.readFile
        .mockResolvedValueOnce(serialized) // attempt 0 load
        .mockResolvedValueOnce(serialized) // attempt 1 load
        .mockResolvedValueOnce(serialized) // attempt 1 verify readback
      mocks.writeFilesAtomic
        .mockRejectedValueOnce(new Error("STATUS_CAS_CONFLICT: stale revision"))
        .mockResolvedValueOnce(undefined)
      const callsBefore = mocks.writeFilesAtomic.mock.calls.length
      await saveNovelSessionStatus("C:/proj-cas", baseStatus)
      expect(mocks.writeFilesAtomic.mock.calls.length - callsBefore).toBe(2)

      // 5. watchNovelSessionStatus: 跨项目忽略、乱序到达忽略、onStatus 抛错与 load 抛错告警
      let capturedListener: ((event: { payload?: { projectId?: string } }) => void) | null = null
      mocks.listen.mockImplementationOnce(async (_event: string, cb: (e: { payload?: { projectId?: string } }) => void) => {
        capturedListener = cb
        return () => {}
      })
      const received: Array<NovelSessionStatus | null> = []
      const onStatus = vi.fn(async (s: NovelSessionStatus | null) => {
        received.push(s)
        if (received.length === 1) throw new Error("onStatus boom")
      })
      await subscribeStatusJson("C:/proj-watch", onStatus)
      expect(capturedListener).not.toBeNull()

      // 跨项目事件直接忽略
      capturedListener!({ payload: { projectId: "C:/other-project" } })

      // 模拟乱序返回：seq=1 慢于 seq=2
      let resolveSlow!: (v: string) => void
      const slowRead = new Promise<string>((r) => {
        resolveSlow = r
      })
      mocks.readFile
        .mockReturnValueOnce(slowRead)
        .mockResolvedValueOnce(serialized)
        .mockRejectedValueOnce(new Error("EIO watch read"))

      capturedListener!({ payload: { projectId: "C:/proj-watch" } }) // seq 1 (slow)
      capturedListener!({ payload: { projectId: "C:/proj-watch" } }) // seq 2 (fast)
      await new Promise((r) => setTimeout(r, 20))
      resolveSlow(serialized) // seq 1 arrives late -> ignored (seq < latestAppliedSeq)
      capturedListener!({ payload: { projectId: "C:/proj-watch" } }) // seq 3 (read error)
      await new Promise((r) => setTimeout(r, 20))
      expect(onStatus).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
