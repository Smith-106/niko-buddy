import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  AgentActivityEvent,
  AgentConfig,
  AgentRunCallbacks,
  AgentRunRecord,
  AgentToolEvent,
  ToolCall,
} from "@/lib/agent/types"
import type { ToolRegistry } from "@/lib/agent/registry"
import type { LlmConfig } from "@/types/app-config"
import type { FileNode, WikiProject } from "@/types/wiki"
import type { MainControlStep, RunMainControlOptions } from "../control-plane/main-control"
import type { WorldPowerSystemSpec } from "../planning/world-blueprint"

const mockedState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  dirs: new Map<string, FileNode[]>(),
  failCreateDir: false,
  failWriteFile: false,
  failReadFile: null as ((path: string) => unknown) | null,
  failListDir: null as ((path: string) => unknown) | null,
  failDeleteFile: null as ((path: string) => unknown) | null,
  resourceDirImpl: async (): Promise<string> => "/app/resources",
  executableDirImpl: async (): Promise<string> => "/app/bin",
  appDataDirImpl: async (): Promise<string> => "/app/data",
  fileExistsImpl: async (path: string): Promise<boolean> => mockedState.files.has(path),
  invokeImpl: async (_cmd: string, _args?: Record<string, unknown>): Promise<unknown> => null,
  trustedRoots: ["/ws/trusted"] as string[],
  createProjectImpl: async (name: string, parentDir: string): Promise<WikiProject> => ({
    id: `proj-${name}`,
    name,
    path: `${parentDir}/${name}`,
  }),
  openProjectImpl: async (path: string): Promise<WikiProject> => ({
    id: "proj-open",
    name: path.split("/").pop() ?? "open",
    path,
  }),
  activateProjectImpl: async (params: {
    path: string
    id?: string
    name?: string
    mode: "create" | "open" | "switch"
  }) => ({
    projectPath: params.path,
    projectId: params.id ?? "proj-id",
    name: params.name ?? "proj-name",
    mode: params.mode,
  }),
}))

function normalizeMockPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async (_path: string) => {
    if (mockedState.failCreateDir) throw new Error("createDirectory boom")
  }),
  readFile: vi.fn(async (path: string) => {
    const norm = normalizeMockPath(path)
    if (mockedState.failReadFile) {
      const err = mockedState.failReadFile(norm)
      if (err !== undefined && err !== null) throw err
    }
    const content = mockedState.files.get(norm)
    if (content === undefined) {
      throw new Error(`ENOENT: no such file or directory, open '${norm}'`)
    }
    return content
  }),
  writeFile: vi.fn(async (path: string, contents: string) => {
    if (mockedState.failWriteFile) throw new Error("writeFile boom")
    mockedState.files.set(normalizeMockPath(path), contents)
  }),
  writeFileAtomic: vi.fn(async (path: string, contents: string) => {
    if (mockedState.failWriteFile) throw new Error("writeFileAtomic boom")
    mockedState.files.set(normalizeMockPath(path), contents)
  }),
  writeFilesAtomic: vi.fn(async (files: Array<[string, string]>) => {
    if (mockedState.failWriteFile) throw new Error("writeFilesAtomic boom")
    for (const [path, contents] of files) {
      mockedState.files.set(normalizeMockPath(path), contents)
    }
  }),
  listDirectory: vi.fn(async (path: string) => {
    const norm = normalizeMockPath(path)
    if (mockedState.failListDir) {
      const err = mockedState.failListDir(norm)
      if (err !== undefined && err !== null) throw err
    }
    return mockedState.dirs.get(norm) ?? []
  }),
  deleteFile: vi.fn(async (path: string) => {
    const norm = normalizeMockPath(path)
    if (mockedState.failDeleteFile) {
      const err = mockedState.failDeleteFile(norm)
      if (err !== undefined && err !== null) throw err
    }
    mockedState.files.delete(norm)
  }),
  fileExists: vi.fn(async (path: string) => mockedState.fileExistsImpl(normalizeMockPath(path))),
  getResourceDir: vi.fn(async () => mockedState.resourceDirImpl()),
  getExecutableDir: vi.fn(async () => mockedState.executableDirImpl()),
  createProject: vi.fn(async (name: string, parentDir: string) =>
    mockedState.createProjectImpl(name, parentDir),
  ),
  openProject: vi.fn(async (path: string) => mockedState.openProjectImpl(path)),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) =>
    mockedState.invokeImpl(cmd, args),
  ),
}))

vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: vi.fn(async () => mockedState.appDataDirImpl()),
  join: vi.fn(async (...parts: string[]) => parts.join("/").replace(/\/+/g, "/")),
}))

vi.mock("@/commands/mcp-server", () => ({
  getTrustedWorkspaceRoots: vi.fn(async () => [...mockedState.trustedRoots]),
}))

vi.mock("@/lib/project-activation", () => ({
  activateProjectLifecycle: vi.fn(
    async (params: { path: string; id?: string; name?: string; mode: "create" | "open" | "switch" }) =>
      mockedState.activateProjectImpl(params),
  ),
}))

import {
  MAIN_CONTROL_TRACE,
  buildTraceEntries,
  buildTraceSnapshot,
  loadTraceSnapshot,
  saveTraceSnapshot,
  toWorkflowToolCalls,
  traceSnapshotPath,
} from "../telemetry/main-control-trace"
import {
  computeJsonlEntryHash,
  formatArchiveTimestamp,
  formatJsonlLines,
  measureJsonlBytes,
  planJsonlRotation,
  readLatestArchiveEntryHash,
  sortArchiveFiles,
  splitJsonlLines,
  verifyAuditHashChain,
  writeJsonlWithRotation,
} from "../jsonl-rotation"
import {
  DEFAULT_165K_PACK_ID,
  DEFAULT_LEGACY_DEV_REF_PACK_DIR,
  DEFAULT_WEKNORA_PACK_ID,
  buildDefaultReferencePackCandidates,
  clearReferencePackCaches,
  inspectReferencePack,
  invalidateReferencePackPathCache,
  isSafeReferencePackPath,
  resolveReferencePackPath,
  searchReferencePack,
  type ReferencePackHitRaw,
  type ReferencePackInspectResult,
} from "../memory/reference-pack-reader"
import {
  BOOK_RULES_FILE,
  BookRulesSchemaError,
  EMPTY_BOOK_RULES,
  bookRulesPath,
  bookRulesToPromptFragment,
  bookRulesWithAuDeviations,
  collectUnknownBookRulesFields,
  evaluateBookRulesMechanicalPreflight,
  fanficPolicyFromRules,
  levenshteinDistance,
  loadBookRules,
  loadBookRulesReadOnly,
  normalizeBookRules,
  runBookRulesMechanicalPreflight,
  saveBookRules,
  validateAgainstBookRules,
  validateBookRulesSchema,
  validateFanficChapter,
  type BookRules,
} from "../planning/book-rules"
import {
  checkOrdinalMonotonicity,
  checkPowerSystemProgression,
  extractNumericFacts,
  extractResourceFlowEvents,
  reconcileResourceFlowEvents,
  runNumericFactCheck,
} from "../canon/numeric-fact-checker"
import {
  buildMainControlContinuationHandler,
  buildMainControlFinalResult,
  resolveMainControlEnabledToolNames,
  resolveMainControlFallbackContext,
  type MainControlRunCollector,
} from "../control-plane/main-control-helpers"
import {
  MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES,
  assertTrustedWorkspaceProjectPath,
  createMainControlProjectTools,
} from "../control-plane/main-control-project-tools"
import {
  CasConflictError,
  DEFAULT_LEASE_TTL_MS,
  LeaseConflictError,
  acquireProjectRunLease,
  assertCasRevision,
  compareAndSwapState,
  createLeaseRegistry,
  getProjectRunLeaseRevision,
  isLeaseExpired,
  nextCasRevision,
  releaseProjectRunLease,
  resetProjectRunLeasesForTest,
  verifyProjectRunLease,
} from "../lease-cas"
import { routeTask } from "../control-plane/task-router"

function resetMockState(): void {
  mockedState.files.clear()
  mockedState.dirs.clear()
  mockedState.failCreateDir = false
  mockedState.failWriteFile = false
  mockedState.failReadFile = null
  mockedState.failListDir = null
  mockedState.failDeleteFile = null
  mockedState.resourceDirImpl = async () => "/app/resources"
  mockedState.executableDirImpl = async () => "/app/bin"
  mockedState.appDataDirImpl = async () => "/app/data"
  mockedState.fileExistsImpl = async (path: string) => mockedState.files.has(path)
  mockedState.invokeImpl = async () => null
  mockedState.trustedRoots = ["/ws/trusted"]
  mockedState.createProjectImpl = async (name: string, parentDir: string) => ({
    id: `proj-${name}`,
    name,
    path: `${parentDir}/${name}`,
  })
  mockedState.openProjectImpl = async (path: string) => ({
    id: "proj-open",
    name: path.split("/").pop() ?? "open",
    path,
  })
  mockedState.activateProjectImpl = async (params) => ({
    projectPath: params.path,
    projectId: params.id ?? "proj-id",
    name: params.name ?? "proj-name",
    mode: params.mode,
  })
  clearReferencePackCaches()
  resetProjectRunLeasesForTest()
}

const dummyLlmConfig: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "gpt-test",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 32000,
}

beforeEach(() => {
  resetMockState()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// =============================================================================
// 1. main-control-trace.ts
// =============================================================================
describe("main-control-trace coverage", () => {
  it("computes normalized snapshot paths and converts steps to workflow tool calls", () => {
    expect(traceSnapshotPath("C:\\proj\\book///")).toBe(`C:/proj/book/${MAIN_CONTROL_TRACE}`)

    const steps: MainControlStep[] = [
      {
        callId: "c1",
        name: "read_chapter",
        params: { chapter: 1 },
        status: "done",
        result: "ok-text",
        at: 1000,
        finishedAt: 1200,
      },
      {
        callId: "c2",
        name: "write_chapter",
        params: {},
        status: "error",
        result: "ignored",
        error: "failed-reason",
        at: 1500,
      },
    ]
    const calls = toWorkflowToolCalls(steps)
    expect(calls[0]?.result).toBe("ok-text")
    expect(calls[1]?.result).toBe("failed-reason")
    expect(calls[1]?.finishedAt).toBeUndefined()
  })

  it("handles empty steps, WeakMap caching, in-place mutation invalidation, and bounded JSON serialization", () => {
    expect(buildTraceEntries([])).toEqual([])

    const deepNested = { a: { b: { c: { d: { e: "too-deep" } } } } }
    const complexParams: Record<string, unknown> = {
      nil: null,
      num: 42,
      flag: true,
      skipUndef: undefined,
      skipFn: () => "x",
      skipSym: Symbol("s"),
      arr: [1, undefined, Symbol("a"), () => 0, "ok", deepNested],
      longText: "x".repeat(300),
      afterBudget: "never-reached",
    }

    const step1: MainControlStep = {
      callId: "s1",
      name: "read_chapter",
      params: complexParams,
      status: "done",
      result: "chapter body",
      at: 2000,
      finishedAt: 1900, // 测试 finishedAt < at 归零钳制
    }
    const step2: MainControlStep = {
      callId: "s2",
      name: "list_chapters",
      params: {},
      status: "running",
      at: 2100,
    }

    const stepsArr: MainControlStep[] = [step1, step2]
    const first = buildTraceEntries(stepsArr)
    expect(first).toHaveLength(2)
    expect(first[0]?.durationMs).toBe(0)
    expect(first[0]?.input.endsWith("…")).toBe(true)
    expect(first[1]?.input).toBe("（无参数）")
    expect(first[1]?.durationMs).toBeUndefined()

    // 同数组引用命中 stepsTraceArrayCache
    const second = buildTraceEntries(stepsArr)
    expect(second).toBe(first)

    // 新数组引用复用 perStepTraceCache 中的条目对象
    const newArr = [step1, step2]
    const third = buildTraceEntries(newArr)
    expect(third).not.toBe(first)
    expect(third[0]).toBe(first[0])
    expect(third[1]).toBe(first[1])

    // 复用相同 params 对象引用命中 paramsSummaryCache
    const stepReuseParams: MainControlStep = {
      callId: "s3",
      name: "read_chapter",
      params: complexParams,
      status: "done",
      result: "reused",
      at: 2200,
      finishedAt: 2250,
    }
    const reusedEntries = buildTraceEntries([stepReuseParams])
    expect(reusedEntries[0]?.input).toBe(first[0]?.input)
    expect(reusedEntries[0]?.durationMs).toBe(50)

    // 原地修改 step 字段使 stepsTraceArrayCache 失效
    step2.status = "done"
    step2.finishedAt = 2300
    const afterMutate = buildTraceEntries(stepsArr)
    expect(afterMutate).not.toBe(first)
    expect(afterMutate[1]?.durationMs).toBe(200)

    // 覆盖数组长度变化与元素引用替换导致的缓存失效
    stepsArr.push({
      callId: "s4",
      name: "read_memory",
      params: { nested: { a: { b: { c: { d: 1 } } } }, arr: [1, 2, 3], str: "short" },
      status: "done",
      result: "mem",
      at: 2400,
      finishedAt: 2410,
    })
    const afterPush = buildTraceEntries(stepsArr)
    expect(afterPush).toHaveLength(3)
    expect(afterPush[2]?.input).toContain("…")

    // 触发 budget 在 push / 对象循环中耗尽的分支
    const manyKeys: Record<string, unknown> = {}
    for (let i = 0; i < 60; i += 1) {
      manyKeys[`key_${i}`] = `val_${i}`
    }
    const manyKeyEntries = buildTraceEntries([
      {
        callId: "s5",
        name: "search_chapters",
        params: manyKeys,
        status: "done",
        result: "found",
        at: 3000,
      },
    ])
    expect(manyKeyEntries[0]?.input.length).toBe(241)

    // 触发数组内 budget 耗尽与嵌套深度=4
    const bigArrayEntries = buildTraceEntries([
      {
        callId: "s6",
        name: "search_chapters",
        params: {
          items: Array.from({ length: 80 }, (_, idx) => `item-${idx}-padding`),
        },
        status: "done",
        result: "found",
        at: 3100,
      },
    ])
    expect(bigArrayEntries[0]?.input.endsWith("…")).toBe(true)
  })

  it("builds, saves, and loads trace snapshots across missing, corrupt, v1, and v2 states", async () => {
    const activity: AgentActivityEvent = {
      id: "act-1",
      stageId: "st-1",
      kind: "analysis",
      title: "分析大纲",
      content: "甲".repeat(260),
      timestamp: 9999,
    }
    const snapWithActs = buildTraceSnapshot({
      goal: "写第一章",
      ok: true,
      stopReason: "completed",
      roundsUsed: 2,
      finalText: "完成",
      steps: [
        {
          callId: "c1",
          name: "read_chapter",
          params: { path: "ch1.md" },
          status: "done",
          result: "ok",
          at: 100,
          finishedAt: 150,
        },
      ],
      activities: [activity],
      now: 5000,
    })
    expect(snapWithActs.fileVersion).toBe(2)
    expect(snapWithActs.activities).toHaveLength(1)
    expect(snapWithActs.activities?.[0]?.summary.length).toBe(241)

    const snapNoActs = buildTraceSnapshot({
      goal: "写第二章",
      ok: false,
      roundsUsed: 1,
      finalText: "",
      steps: [],
      now: 5001,
    })
    expect(snapNoActs.activities).toBeUndefined()

    // saveTraceSnapshot 成功与失败分支
    expect(await saveTraceSnapshot("/proj/a", snapWithActs)).toBe(true)
    const loadedV2 = await loadTraceSnapshot("/proj/a")
    expect(loadedV2.status).toBe("ready")
    expect(loadedV2.snapshot?.goal).toBe("写第一章")

    mockedState.failCreateDir = true
    expect(await saveTraceSnapshot("/proj/a", snapWithActs)).toBe(false)
    mockedState.failCreateDir = false

    mockedState.failWriteFile = true
    expect(await saveTraceSnapshot("/proj/a", snapWithActs)).toBe(false)
    mockedState.failWriteFile = false

    // 覆盖全部 isNotFoundError 变体（含 Error 与非 Error 字符串）
    const notFoundErrors: unknown[] = [
      new Error("ENOENT: missing"),
      new Error("No such file"),
      new Error("File does not exist"),
      new Error("Path not found"),
      new Error("os error 2"),
      "目标文件不存在",
    ]
    for (const err of notFoundErrors) {
      mockedState.failReadFile = () => err
      const res = await loadTraceSnapshot("/proj/missing")
      expect(res).toEqual({ status: "missing", reason: "not_found" })
    }

    // 非 not_found 读盘错误 -> read_failed
    mockedState.failReadFile = () => new Error("EACCES: permission denied")
    expect(await loadTraceSnapshot("/proj/denied")).toEqual({
      status: "corrupt",
      reason: "read_failed",
    })
    mockedState.failReadFile = null

    // 无效 JSON
    const p = traceSnapshotPath("/proj/corrupt")
    mockedState.files.set(p, "{not-json")
    expect(await loadTraceSnapshot("/proj/corrupt")).toEqual({
      status: "corrupt",
      reason: "invalid_json",
    })

    // null 与未知版本号
    mockedState.files.set(p, "null")
    expect(await loadTraceSnapshot("/proj/corrupt")).toEqual({
      status: "corrupt",
      reason: "unknown_version",
    })
    mockedState.files.set(p, JSON.stringify({ fileVersion: 99, entries: [] }))
    expect(await loadTraceSnapshot("/proj/corrupt")).toEqual({
      status: "corrupt",
      reason: "unknown_version",
    })

    // entries 非数组
    mockedState.files.set(p, JSON.stringify({ fileVersion: 2, entries: "bad" }))
    expect(await loadTraceSnapshot("/proj/corrupt")).toEqual({
      status: "corrupt",
      reason: "invalid_entries",
    })

    // v1 旧快照兼容可读
    mockedState.files.set(
      p,
      JSON.stringify({
        fileVersion: 1,
        goal: "legacy",
        savedAt: 10,
        roundsUsed: 1,
        finalText: "ok",
        entries: [],
      }),
    )
    const v1 = await loadTraceSnapshot("/proj/corrupt")
    expect(v1.status).toBe("ready")
    expect(v1.snapshot?.fileVersion).toBe(1)
  })
})

// =============================================================================
// 2. jsonl-rotation.ts
// =============================================================================
describe("jsonl-rotation coverage", () => {
  it("handles line splitting, formatting, byte measurement, timestamps, and archive sorting", () => {
    expect(splitJsonlLines("")).toEqual([])
    expect(splitJsonlLines("  {\"a\":1}\r\n\n  {\"b\":2} \n")).toEqual(['{"a":1}', '{"b":2}'])
    expect(formatJsonlLines([])).toBe("")
    expect(formatJsonlLines(['{"a":1}', '{"b":2}'])).toBe('{"a":1}\n{"b":2}\n')
    expect(measureJsonlBytes([])).toBe(0)
    expect(measureJsonlBytes(["中文"])).toBe(7) // 6 bytes + \n

    expect(formatArchiveTimestamp()).toMatch(/^\d{8}T\d{9}Z$/)
    expect(formatArchiveTimestamp(new Date(Date.UTC(2026, 4, 3, 7, 8, 9, 12)))).toBe(
      "20260503T070809012Z",
    )

    const entries: FileNode[] = [
      { name: "dir", path: "/a/dir", is_dir: true },
      { name: "other-20260101T000000000Z.jsonl", path: "/a/other", is_dir: false },
      { name: "audit-20260102T000000000Z-02.jsonl", path: "/a/2", is_dir: false },
      { name: "audit-20260102T000000000Z-01.jsonl", path: "/a/1", is_dir: false },
      { name: "audit-20260102T000000000Z.jsonl", path: "/a/0", is_dir: false },
      { name: "audit-20260101T000000000Z.jsonl", path: "/a/old", is_dir: false },
      { name: "audit-legacy-custom.jsonl", path: "/a/legacy", is_dir: false },
    ]
    const sorted = sortArchiveFiles(entries, "/proj/.novel/archive///", "audit")
    expect(sorted.map((s) => s.name)).toEqual([
      "audit-20260101T000000000Z.jsonl",
      "audit-20260102T000000000Z.jsonl",
      "audit-20260102T000000000Z-01.jsonl",
      "audit-20260102T000000000Z-02.jsonl",
      "audit-legacy-custom.jsonl",
    ])
    expect(sorted[0]?.path).toBe("/proj/.novel/archive/audit-20260101T000000000Z.jsonl")
  })

  it("plans rotations across no-rotate, retain=0, single oversized line, shrinking tail, and multi-chunk splits", () => {
    const noRotate = planJsonlRotation(['{"i":1}', "   ", '{"i":2}'], {
      maxLines: 5,
      maxBytes: 1024,
    })
    expect(noRotate.rotated).toBe(false)
    expect(noRotate.retainedCount).toBe(2)

    // retainLines: 0 -> 全量归档
    const zeroRetain = planJsonlRotation(['{"i":1}', '{"i":2}', '{"i":3}'], {
      maxLines: 2,
      retainLines: 0,
    })
    expect(zeroRetain.rotated).toBe(true)
    expect(zeroRetain.retainedCount).toBe(0)
    expect(zeroRetain.archivedCount).toBe(3)
    expect(zeroRetain.archiveChunks).toHaveLength(2) // 2 + 1 按 maxLines 切分

    // 单行超过 maxBytes -> splitIndex = 1（全量移入归档）
    const singleOversized = planJsonlRotation(['{"big":"' + "a".repeat(50) + '"}'], {
      maxBytes: 20,
      maxLines: 10,
    })
    expect(singleOversized.rotated).toBe(true)
    expect(singleOversized.archivedCount).toBe(1)
    expect(singleOversized.retainedCount).toBe(0)

    // 多行超 maxBytes：尾部收缩至 1 行，且归档切片按 maxBytes 拆分
    const lines = Array.from({ length: 6 }, (_, i) => JSON.stringify({ i, pad: "x".repeat(20) }))
    const shrinkPlan = planJsonlRotation(lines, {
      maxLines: 10,
      maxBytes: 45,
      retainLines: 4,
    })
    expect(shrinkPlan.rotated).toBe(true)
    expect(shrinkPlan.retainedCount).toBe(1)
    expect(shrinkPlan.archivedCount).toBe(5)
    expect(shrinkPlan.archiveChunks.length).toBeGreaterThan(1)

    // 使用默认 options 触发按 maxLines 默认 retain 计算
    const defaultRetainPlan = planJsonlRotation(['{"a":1}', '{"a":2}', '{"a":3}', '{"a":4}'], {
      maxLines: 2,
    })
    expect(defaultRetainPlan.rotated).toBe(true)
    expect(defaultRetainPlan.retainedCount).toBe(1)
  })

  it("verifies hash chains and reads latest archive entryHash with fallbacks", async () => {
    const p1 = { prevHash: "GENESIS", id: 1 }
    const h1 = await computeJsonlEntryHash(JSON.stringify(p1), "GENESIS")
    const line1 = JSON.stringify({ ...p1, entryHash: h1 })

    const p2 = { prevHash: h1, id: 2 }
    const h2 = await computeJsonlEntryHash(JSON.stringify(p2), h1)
    const line2 = JSON.stringify({ ...p2, entryHash: h2 })

    const okRes = await verifyAuditHashChain([line1, "  ", line2])
    expect(okRes).toEqual({ valid: true, verifiedCount: 2, lastHash: h2 })

    const okCustomInit = await verifyAuditHashChain([line2], h1)
    expect(okCustomInit).toEqual({ valid: true, verifiedCount: 1, lastHash: h2 })

    // JSON 解析失败
    const badJson = await verifyAuditHashChain([line1, "{broken"])
    expect(badJson.valid).toBe(false)
    expect(badJson.errorIndex).toBe(1)
    expect(badJson.errorReason).toContain("JSON")

    // 缺少 prevHash 或 entryHash
    const missingHash = await verifyAuditHashChain([JSON.stringify({ prevHash: "GENESIS", entryHash: "" })])
    expect(missingHash.valid).toBe(false)
    expect(missingHash.errorReason).toContain("缺少")

    // prevHash 断链
    const brokenPrev = await verifyAuditHashChain([line2])
    expect(brokenPrev.valid).toBe(false)
    expect(brokenPrev.errorReason).toContain("断链")

    // entryHash 摘要不匹配
    const tampered = JSON.stringify({ ...p1, entryHash: "deadbeef" })
    const badDigest = await verifyAuditHashChain([tampered])
    expect(badDigest.valid).toBe(false)
    expect(badDigest.errorReason).toContain("摘要不匹配")

    // readLatestArchiveEntryHash 使用默认 FS deps（覆盖 defaultFsDeps）
    const archiveDir = "/proj/.novel/archive"
    mockedState.dirs.set(archiveDir, [
      { name: "audit-20260101T000000000Z.jsonl", path: `${archiveDir}/audit-20260101T000000000Z.jsonl`, is_dir: false },
      { name: "audit-20260102T000000000Z.jsonl", path: `${archiveDir}/audit-20260102T000000000Z.jsonl`, is_dir: false },
      { name: "audit-20260103T000000000Z.jsonl", path: `${archiveDir}/audit-20260103T000000000Z.jsonl`, is_dir: false },
    ])
    mockedState.files.set(
      `${archiveDir}/audit-20260101T000000000Z.jsonl`,
      `${line1}\n${JSON.stringify({ noHash: true })}\n{corrupt`,
    )
    mockedState.files.set(`${archiveDir}/audit-20260102T000000000Z.jsonl`, "{corrupt-only\n")
    // 20260103 不在 files 中 -> readFile 抛 ENOENT 被吞并回退到前一个归档
    expect(await readLatestArchiveEntryHash(archiveDir, "audit")).toBe(h1)

    // listDirectory 失败时返回 GENESIS
    mockedState.failListDir = () => new Error("dir missing")
    expect(await readLatestArchiveEntryHash(archiveDir, "audit")).toBe("GENESIS")
    mockedState.failListDir = null
  })

  it("writes JSONL with rotation, unique archive suffixes, pruning, and non-fatal prune error handling", async () => {
    // 非轮转路径（含相对无斜杠路径触发 parentDir -> "." 与 ensureActiveDir: false）
    const plainRes = await writeJsonlWithRotation({
      filePath: "audit.jsonl",
      archiveDir: "/proj/.novel/archive",
      stem: "audit",
      lines: ['{"id":1}'],
      maxLines: 10,
    })
    expect(plainRes.rotated).toBe(false)
    expect(mockedState.files.get("audit.jsonl")).toBe('{"id":1}\n')

    // 轮转路径：包含已有同名归档冲突（触发 primary / -01 / -02）、归档超上限裁剪、裁剪失败容错
    const tsDate = new Date(Date.UTC(2026, 5, 1, 12, 0, 0, 0))
    const ts = formatArchiveTimestamp(tsDate)
    const archiveDir = "/proj/.novel/archive"
    mockedState.dirs.set(archiveDir, [
      { name: `audit-20250101T000000000Z.jsonl`, path: `${archiveDir}/audit-20250101T000000000Z.jsonl`, is_dir: false },
      { name: `audit-20250102T000000000Z.jsonl`, path: `${archiveDir}/audit-20250102T000000000Z.jsonl`, is_dir: false },
      { name: `audit-${ts}.jsonl`, path: `${archiveDir}/audit-${ts}.jsonl`, is_dir: false },
      { name: `audit-${ts}-01.jsonl`, path: `${archiveDir}/audit-${ts}-01.jsonl`, is_dir: false },
    ])
    mockedState.files.set(`${archiveDir}/audit-20250101T000000000Z.jsonl`, "old1\n")
    mockedState.files.set(`${archiveDir}/audit-20250102T000000000Z.jsonl`, "old2\n")
    mockedState.failDeleteFile = (p) => (p.includes("20250102") ? new Error("locked") : null)

    const rotRes = await writeJsonlWithRotation({
      filePath: "/proj/.novel/audit.jsonl",
      archiveDir,
      stem: "audit",
      lines: ['{"a":1}', '{"a":2}', '{"a":3}', '{"a":4}'],
      maxLines: 1,
      retainLines: 1,
      maxArchives: 4,
      ensureActiveDir: false,
      now: () => tsDate,
    })
    expect(rotRes.rotated).toBe(true)
    expect(rotRes.archivePathsWritten).toEqual([
      `${archiveDir}/audit-${ts}-02.jsonl`,
      `${archiveDir}/audit-${ts}-03.jsonl`,
      `${archiveDir}/audit-${ts}-04.jsonl`,
    ])
    // 共有 4 + 3 = 7 个归档，裁剪 3 个，其中 20250102 删除失败被非致命捕获，成功删 2 个
    expect(rotRes.prunedArchivePaths).toHaveLength(2)
    expect(mockedState.files.get("/proj/.novel/audit.jsonl")).toBe('{"a":4}\n')

    // listDirectory 失败且省略 now 参数
    mockedState.failDeleteFile = null
    mockedState.failListDir = () => new Error("list failed")
    const fallbackListRes = await writeJsonlWithRotation({
      filePath: "/proj/.novel/audit2.jsonl",
      archiveDir,
      stem: "audit2",
      lines: ['{"x":1}', '{"x":2}', '{"x":3}'],
      maxLines: 2,
      retainLines: 1,
    })
    expect(fallbackListRes.rotated).toBe(true)
    expect(fallbackListRes.archivePathsWritten).toHaveLength(1)
  })
})

// =============================================================================
// 3. reference-pack-reader.ts
// =============================================================================
describe("reference-pack-reader coverage", () => {
  it("validates pack paths and builds prioritized candidate lists", () => {
    expect(isSafeReferencePackPath("")).toBe(false)
    expect(isSafeReferencePackPath("C:/bad/\x01a.sqlite")).toBe(false)
    expect(isSafeReferencePackPath("C:/bad/../a.sqlite")).toBe(false)
    expect(isSafeReferencePackPath("C:/repo/.git /a.sqlite")).toBe(false)
    expect(isSafeReferencePackPath("C:/ok/a.txt")).toBe(false)
    expect(isSafeReferencePackPath("C:\\ok\\pack.sqlite3")).toBe(true)
    expect(isSafeReferencePackPath("/ok/pack.db")).toBe(true)

    const cands = buildDefaultReferencePackCandidates({
      projectPath: "/proj",
      userAssetsDir: "/assets",
      resourceDir: "/res",
      executableDir: "/exe",
      includeLegacyDevFallback: true,
      packIds: ["  ", "bad/id", "bad\x01id", "pack-a", "pack-a"],
    })
    expect(cands[0]).toBe("/proj/.niko-buddy/reference-packs/pack-a.sqlite")
    expect(cands).toContain(`${DEFAULT_LEGACY_DEV_REF_PACK_DIR}/pack-a.sqlite`)
    expect(cands).toContain("/res/pack-a.sqlite")

    // 不安全目录前缀被跳过（null / 空 / 控制字符 / .. / .git）
    const filtered = buildDefaultReferencePackCandidates({
      projectPath: "/proj/../escape",
      userAssetsDir: "/a/.git/sub",
      resourceDir: "/res/\x07bad",
      executableDir: "   ",
    })
    expect(filtered).toEqual([])

    const defaults = buildDefaultReferencePackCandidates({ projectPath: "/p" })
    expect(defaults[0]).toContain(DEFAULT_165K_PACK_ID)
    expect(defaults[1]).toContain(DEFAULT_WEKNORA_PACK_ID)
  })

  it("resolves reference pack paths with singleflight appDirs, TTL cache, invalidation, and inspectPack validation", async () => {
    // 显式 packPath：合法与非法
    expect(await resolveReferencePackPath({ packPath: "C:\\packs\\a.sqlite" })).toBe("C:/packs/a.sqlite")
    await expect(resolveReferencePackPath({ packPath: "   " })).rejects.toThrow("REFERENCE_PACK_INVALID_PATH")
    await expect(resolveReferencePackPath({ packPath: "../escape.sqlite" })).rejects.toThrow(
      "REFERENCE_PACK_INVALID_PATH",
    )

    // defaultLoadReferenceAppDirs 全失败时清空 singleflight 槽，后续可重试
    mockedState.resourceDirImpl = async () => {
      throw new Error("no res")
    }
    mockedState.executableDirImpl = async () => {
      throw new Error("no exe")
    }
    mockedState.appDataDirImpl = async () => {
      throw new Error("no data")
    }
    expect(await resolveReferencePackPath({ projectPath: "/empty-proj" })).toBeNull()
    invalidateReferencePackPathCache()

    // 正常单飞并发加载 appDirs + TTL 缓存命中 + 按项目与按路径失效
    mockedState.resourceDirImpl = async () => "/res"
    mockedState.executableDirImpl = async () => "/exe"
    mockedState.appDataDirImpl = async () => "/appdata"
    const targetPack = `/proj/.niko-buddy/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`
    mockedState.files.set(targetPack, "sqlite-bytes")

    const [r1, r2] = await Promise.all([
      resolveReferencePackPath({ projectPath: "/proj" }),
      resolveReferencePackPath({ projectPath: "/proj" }),
    ])
    expect(r1).toBe(targetPack)
    expect(r2).toBe(targetPack)

    // 命中 TTL 缓存（即使底层文件删掉仍返回缓存值）
    mockedState.files.delete(targetPack)
    expect(await resolveReferencePackPath({ projectPath: "/proj" })).toBe(targetPack)

    // 按 targetPack 路径失效缓存后重新探测返回 null
    invalidateReferencePackPathCache(targetPack)
    expect(await resolveReferencePackPath({ projectPath: "/proj" })).toBeNull()

    // 按 projectPath 失效缓存
    mockedState.files.set(targetPack, "sqlite-bytes")
    invalidateReferencePackPathCache("/proj")
    expect(await resolveReferencePackPath({ projectPath: "/proj" })).toBe(targetPack)

    // safeProbePackExists 抛错跳过并继续，inspectPack 返回 null / 普通异常 / 阻断异常 / tech 泄露 / 正常元数据
    const cand1 = `/p2/.niko-buddy/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`
    const cand2 = `/p2/.niko-buddy/reference-packs/${DEFAULT_WEKNORA_PACK_ID}.sqlite`
    const cand3 = `/p2/_reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`
    const cand4 = `/p2/_reference-packs/${DEFAULT_WEKNORA_PACK_ID}.sqlite`
    const validMeta: ReferencePackInspectResult = {
      packPath: cand4,
      packId: DEFAULT_WEKNORA_PACK_ID,
      schemaVersion: "1",
      totalPages: 10,
      sizeBytes: 100,
      collectionCounts: { craft: 10 },
    }
    const resolvedWithInspect = await resolveReferencePackPath({
      projectPath: "/p2",
      resourceDir: null,
      executableDir: null,
      userAssetsDir: null,
      fileExists: async (p) => {
        if (p === cand1) throw new Error("FS_SCOPE_DENIED")
        return p === cand2 || p === cand3 || p === cand4
      },
      inspectPack: async (p) => {
        if (p === cand2) return null
        if (p === cand3) throw new Error("sqlite corrupt")
        return validMeta
      },
    })
    expect(resolvedWithInspect).toBe(cand4)

    // inspectPack 命中 tech 集合泄露或显式 blocked 错误时透传抛出
    await expect(
      resolveReferencePackPath({
        projectPath: "/p2",
        resourceDir: null,
        executableDir: null,
        userAssetsDir: null,
        fileExists: async (p) => p === cand1,
        inspectPack: async () => ({
          ...validMeta,
          collectionCounts: { tech: 1 },
        }),
      }),
    ).rejects.toThrow("tech 隔离断言失败")

    await expect(
      resolveReferencePackPath({
        projectPath: "/p2",
        resourceDir: null,
        executableDir: null,
        userAssetsDir: null,
        fileExists: async (p) => p === cand1,
        inspectPack: async () => ({
          ...validMeta,
          collectionCounts: { blocked: 1 },
        }),
      }),
    ).rejects.toThrow("tech 隔离断言失败")

    await expect(
      resolveReferencePackPath({
        projectPath: "/p2",
        resourceDir: null,
        executableDir: null,
        userAssetsDir: null,
        fileExists: async (p) => p === cand1,
        inspectPack: async () => {
          throw new Error("REFERENCE_PACK_BLOCKED_COLLECTION")
        },
      }),
    ).rejects.toThrow("REFERENCE_PACK_BLOCKED_COLLECTION")
  })

  it("inspects and searches reference packs across MMR, validation, tech leak, and degraded paths", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const sampleMeta: ReferencePackInspectResult = {
      packPath: "/packs/ref.sqlite",
      packId: "ref",
      schemaVersion: "1",
      totalPages: 50,
      sizeBytes: 2048,
      collectionCounts: { craft: 50 },
    }

    // inspectReferencePack 空路径报错与自动探测未命中返回 null
    await expect(inspectReferencePack("   ")).rejects.toThrow("REFERENCE_PACK_INVALID_PATH")
    expect(
      await inspectReferencePack(undefined, {
        projectPath: "/none",
        resolveOptions: { resourceDir: null, executableDir: null, userAssetsDir: null },
      }),
    ).toBeNull()

    // inspectReferencePack 成功
    mockedState.invokeImpl = async () => sampleMeta
    expect(await inspectReferencePack("/packs/ref.sqlite")).toEqual(sampleMeta)

    // inspectReferencePack 返回 tech / blocked 集合触发 assertNoTechLeak
    mockedState.invokeImpl = async () => ({
      ...sampleMeta,
      collectionCounts: { tech: 2 },
    })
    await expect(inspectReferencePack("/packs/ref.sqlite")).rejects.toThrow("tech 隔离断言失败")

    mockedState.invokeImpl = async () => ({
      ...sampleMeta,
      collectionCounts: { blocked: 2 },
    })
    await expect(inspectReferencePack("/packs/ref.sqlite")).rejects.toThrow("tech 隔离断言失败")

    // inspectReferencePack 错误分支：缺失错误（清缓存+降级/strict）、安全错误透传、普通错误降级
    mockedState.invokeImpl = async () => {
      throw new Error("REFERENCE_PACK_NOT_FOUND")
    }
    await expect(inspectReferencePack("/packs/ref.sqlite")).rejects.toThrow("REFERENCE_PACK_NOT_FOUND")

    mockedState.invokeImpl = async () => {
      throw new Error("no such file")
    }
    expect(await inspectReferencePack("/packs/ref.sqlite")).toBeNull()
    await expect(inspectReferencePack("/packs/ref.sqlite", { strict: true })).rejects.toThrow("no such file")

    mockedState.invokeImpl = async () => {
      throw new Error("FS_SCOPE_DENIED: forbidden")
    }
    await expect(inspectReferencePack("/packs/ref.sqlite")).rejects.toThrow("FS_SCOPE_DENIED")

    // searchReferencePack：空 packPath 抛错 + 自动探测未命中降级
    await expect(searchReferencePack({ packPath: " ", query: "节奏" })).rejects.toThrow(
      "REFERENCE_PACK_INVALID_PATH",
    )
    const missingSearch = await searchReferencePack({
      projectPath: "/none",
      resolveOptions: { resourceDir: null, executableDir: null, userAssetsDir: null },
      query: "节奏",
    })
    expect(missingSearch.degraded).toBe(true)
    expect(missingSearch.hits).toEqual([])

    // searchReferencePack：自动探测命中 + 集合校验（含 tech/blocked 拦截）
    const autoPack = `/auto/.niko-buddy/reference-packs/${DEFAULT_165K_PACK_ID}.sqlite`
    mockedState.files.set(autoPack, "db")
    const rawHits: ReferencePackHitRaw[] = [
      {
        id: "h1",
        collection: "craft",
        title: "长篇节奏控制",
        slug: "pacing-1",
        wikiPath: "craft/pacing-1.md",
        pageType: "guide",
        status: "published",
        summary: "摘要一",
        snippet: "钩子与张力安排",
        score: 0.9,
        trust: "reference_only",
      },
      {
        id: "h2",
        collection: "craft",
        title: "人物动机设计",
        slug: "char-2",
        wikiPath: "",
        pageType: "guide",
        status: "published",
        summary: "人物冲突与弧光",
        snippet: "",
        score: Number.NaN,
        trust: "reference_only",
      },
      {
        id: "h3",
        collection: "craft",
        title: "场景切换技法",
        slug: "",
        wikiPath: "",
        pageType: "guide",
        status: "published",
        summary: "转场描写",
        snippet: "镜头切换",
        score: 0.6,
        trust: "reference_only",
      },
    ]
    mockedState.invokeImpl = async () => ({
      packPath: autoPack,
      query: "节奏",
      matchMode: "fts",
      elapsedMs: 12,
      hits: rawHits,
    })

    const mmrOut = await searchReferencePack({
      projectPath: "/auto",
      resolveOptions: { resourceDir: null, executableDir: null, userAssetsDir: null },
      query: "节奏",
      collections: [" Craft ", "", "craft"],
      limit: Number.NaN,
      useMmr: true,
      mmrLambda: 0.65,
    })
    expect(mmrOut.degraded).toBe(false)
    expect(mmrOut.rerankedWithMmr).toBe(true)
    expect(mmrOut.hits).toHaveLength(3)
    expect(mmrOut.hits.some((h) => h.path === "reference-pack/craft/h3")).toBe(true)

    // useMmr: false + limit 钳制 + 响应缺省字段回退
    mockedState.invokeImpl = async () => ({
      hits: [rawHits[0]!],
    })
    const noMmrOut = await searchReferencePack({
      packPath: "/packs/ref.sqlite",
      query: "人物",
      collections: ["   "],
      limit: 99,
      useMmr: false,
      includeDrafts: true,
    })
    expect(noMmrOut.rerankedWithMmr).toBe(false)
    expect(noMmrOut.matchMode).toBe("and")
    expect(noMmrOut.elapsedMs).toBe(0)
    expect(noMmrOut.hits).toHaveLength(1)

    // hits 非数组安全降级为空数组
    mockedState.invokeImpl = async () => ({ hits: "bad" })
    const nonArrayHits = await searchReferencePack({
      packPath: "/packs/ref.sqlite",
      query: "空",
      limit: 0,
    })
    expect(nonArrayHits.hits).toEqual([])

    // 请求 tech / blocked 集合被 K-11 阻断
    await expect(
      searchReferencePack({ packPath: "/packs/ref.sqlite", query: "q", collections: ["tech"] }),
    ).rejects.toThrow("tech 隔离断言失败")
    await expect(
      searchReferencePack({ packPath: "/packs/ref.sqlite", query: "q", collections: ["blocked"] }),
    ).rejects.toThrow("tech 隔离断言失败")

    // invoke 失败：缺失错误 + 非 strict 降级、strict 抛出、安全错误抛出
    mockedState.invokeImpl = async () => {
      throw new Error("文件不存在")
    }
    const degSearch = await searchReferencePack({
      packPath: "/packs/ref.sqlite",
      query: "q",
    })
    expect(degSearch.degraded).toBe(true)

    await expect(
      searchReferencePack({ packPath: "/packs/ref.sqlite", query: "q", strict: true }),
    ).rejects.toThrow("文件不存在")

    mockedState.invokeImpl = async () => {
      throw new Error("FS_SCOPE_DENIED")
    }
    await expect(
      searchReferencePack({ packPath: "/packs/ref.sqlite", query: "q" }),
    ).rejects.toThrow("FS_SCOPE_DENIED")

    expect(warnSpy).toHaveBeenCalled()
  })
})

// =============================================================================
// 4. book-rules.ts
// =============================================================================
describe("book-rules coverage", () => {
  it("evaluates fanfic policies, all 4 fanfic modes, era exemptions, and prompt rendering", () => {
    // 默认空策略
    const defaultPolicy = fanficPolicyFromRules(EMPTY_BOOK_RULES)
    expect(defaultPolicy.mode).toBe("canon")
    expect(defaultPolicy.pairing).toBeNull()
    expect(defaultPolicy.oocMarkers.length).toBeGreaterThan(0)
    expect(bookRulesToPromptFragment(EMPTY_BOOK_RULES)).toBe("")

    // 非法 pairing 被规整为 null
    const badPairPolicy = fanficPolicyFromRules({
      ...EMPTY_BOOK_RULES,
      pairing: ["甲", "   "],
      oocMarkers: ["[CUSTOM-OOC]"],
    })
    expect(badPairPolicy.pairing).toBeNull()
    expect(badPairPolicy.oocMarkers).toEqual(["[CUSTOM-OOC]"])

    // canon 模式：性格锁被否定改写
    const canonRules: BookRules = {
      version: "1.1",
      prohibitions: ["后宫", ""],
      allowedDeviations: ["允许后宫玩笑"],
      protagonist: {
        name: "林清",
        personalityLock: ["冷静克制"],
        behavioralConstraints: ["不杀无辜"],
      },
      genreLock: { primary: "悬疑", forbidden: ["系统面板"] },
      eraConstraints: {
        enabled: true,
        period: "晚唐",
        region: "长安",
        severity: "error",
        anachronismTerms: ["手机", "电灯", ""],
        exemptContexts: ["  ", "梦境中"],
      },
      fanficMode: "canon",
      canonLockNames: ["林清"],
    }
    expect(bookRulesWithAuDeviations(canonRules)).toBe(canonRules)

    const canonRes = validateFanficChapter(
      canonRules,
      "林清从未冷静克制。梦境中出现手机。" + "长段叙事铺垫隔开二十四个字以上的距离避免豁免穿透。".repeat(2) + "现实里点了电灯，还弹出系统面板。",
      ["林清"],
    )
    expect(canonRes.verdict).toBe("violate")
    expect(canonRes.findings.map((f) => f.code)).toContain("fanfic_canon_lock")
    expect(canonRes.findings.map((f) => f.code)).toContain("genre_forbidden_hit")
    expect(canonRes.findings.map((f) => f.code)).toContain("era_anachronism_hit")
    // 手机完全落在梦境中 ±24 豁免窗口内，不应报错
    expect(canonRes.findings.some((f) => f.term === "手机")).toBe(false)
    // canon 模式：性格词未出现否定词时不触发违例
    expect(validateFanficChapter(canonRules, "林清依然冷静克制。", ["林清"]).findings).toEqual([])

    // 无 exemptContexts 的时代约束 + allowedDeviations 豁免 genreLock.forbidden + 空 personalityLock
    const noExemptRes = validateAgainstBookRules(
      {
        version: "1.0",
        prohibitions: [],
        allowedDeviations: ["允许系统面板"],
        protagonist: { name: "甲", personalityLock: [], behavioralConstraints: [] },
        genreLock: { primary: "悬疑", forbidden: ["系统面板"] },
        eraConstraints: { enabled: true, anachronismTerms: ["汽船"] },
      },
      "系统面板与汽船",
    )
    expect(noExemptRes.findings.map((f) => f.code)).toEqual(["era_anachronism_hit"])

    // 时代约束：未启用 / warn 默认级别 / 未标注 period / 多次出现其中一次未豁免
    const warnEra = validateAgainstBookRules(
      {
        version: "1.0",
        prohibitions: ["禁忌词"],
        allowedDeviations: [],
        eraConstraints: {
          enabled: true,
          anachronismTerms: ["汽船", "不存在词"],
          exemptContexts: ["戏言"],
        },
      },
      "他戏言汽船。" + "铺垫文字".repeat(20) + "港口停着汽船。",
    )
    expect(warnEra.verdict).toBe("comply")
    expect(warnEra.findings).toHaveLength(1)
    expect(warnEra.findings[0]?.severity).toBe("warn")
    expect(warnEra.findings[0]?.message).toContain("未标注")

    // ooc 模式：符合性格锁通过、未标记偏离违例、已标记偏离通过（#194.3 修复反转极性）
    const oocRules: BookRules = {
      ...EMPTY_BOOK_RULES,
      protagonist: { name: "主角", personalityLock: ["冷漠", "沉默"], behavioralConstraints: [] },
      fanficMode: "ooc",
    }
    expect(validateFanficChapter(oocRules, "他显得冷漠又沉默。", []).verdict).toBe("comply")

    const oocFail = validateFanficChapter(oocRules, "他不再冷漠，也不再沉默。", [])
    expect(oocFail.verdict).toBe("violate")
    expect(oocFail.findings).toHaveLength(1)
    expect(oocFail.findings[0]?.code).toBe("fanfic_ooc_unmarked")

    const oocPass = validateFanficChapter(oocRules, "(OOC) 他不再冷漠。", [])
    expect(oocPass.verdict).toBe("comply")

    // cp 模式：缺一方 warn / 双方齐全通过 / 未配对跳过
    const cpRules: BookRules = {
      ...EMPTY_BOOK_RULES,
      fanficMode: "cp",
      pairing: ["沈砚", "苏禾"],
    }
    const cpMiss = validateFanficChapter(cpRules, "正文", ["沈砚"])
    expect(cpMiss.verdict).toBe("comply")
    expect(cpMiss.findings[0]?.code).toBe("fanfic_cp_missing_pair")
    expect(validateFanficChapter(cpRules, "正文", ["沈砚大人", "苏禾"]).findings).toEqual([])
    expect(
      validateFanficChapter(
        { ...EMPTY_BOOK_RULES, fanficMode: "cp", pairing: ["林清寒", "苏禾"] },
        "正文",
        ["林清", "苏禾"],
      ).findings,
    ).toEqual([])
    expect(validateFanficChapter({ ...EMPTY_BOOK_RULES, fanficMode: "cp" }, "正文", []).findings).toEqual([])

    // au 模式：自动并入 auDeviations 到 allowedDeviations
    const auRules: BookRules = {
      version: "1.1",
      prohibitions: ["蒸汽机"],
      allowedDeviations: [],
      fanficMode: "au",
      auDeviations: ["蒸汽机"],
    }
    expect(validateFanficChapter(auRules, "工坊运转着蒸汽机。", []).verdict).toBe("comply")

    // bookRulesToPromptFragment 覆盖全部四模式（有/无扩展字段）与所有块
    expect(bookRulesToPromptFragment(canonRules)).toContain("正典名册锁：林清")
    expect(bookRulesToPromptFragment({ ...EMPTY_BOOK_RULES, fanficMode: "canon" })).toContain("全部既有角色")
    expect(bookRulesToPromptFragment(auRules)).toContain("AU 设定分叉（自动豁免）：蒸汽机")
    expect(bookRulesToPromptFragment({ ...EMPTY_BOOK_RULES, fanficMode: "au" })).toContain("【AU】标注")
    expect(bookRulesToPromptFragment(oocRules)).toContain("OOC 必须显式标注")
    expect(bookRulesToPromptFragment(cpRules)).toContain("CP 配对：沈砚 × 苏禾")
    expect(bookRulesToPromptFragment({ ...EMPTY_BOOK_RULES, fanficMode: "cp" })).toContain("群像章不强制")
    expect(
      bookRulesToPromptFragment({
        ...EMPTY_BOOK_RULES,
        genreLock: { primary: "奇幻", forbidden: [] },
        eraConstraints: { enabled: true, anachronismTerms: ["枪"] },
      }),
    ).toContain("题材锁：奇幻")
  })

  it("normalizes, validates schemas with typo suggestions, and handles read-only/atomic persistence & preflight", async () => {
    expect(bookRulesPath("C:\\book///")).toBe(`C:/book/${BOOK_RULES_FILE}`)

    // normalizeBookRules 非对象与完整对象
    expect(normalizeBookRules(null)).toBeNull()
    expect(normalizeBookRules([])).toBeNull()
    const normalized = normalizeBookRules({
      version: "  ",
      prohibitions: [" 禁A ", 123, "", "禁A"],
      allowedDeviations: "not-array",
      protagonist: { name: " 陆沉 ", personalityLock: ["稳重"], behavioralConstraints: ["守信"] },
      genreLock: { primary: " 仙侠 ", forbidden: ["机甲"] },
      eraConstraints: {
        enabled: 1,
        anachronismTerms: ["芯片"],
        period: " 上古 ",
        region: " 东洲 ",
        severity: "error",
        exemptContexts: ["幻境"],
      },
      fanficMode: "cp",
      canonLockNames: ["陆沉"],
      auDeviations: ["现代职场"],
      oocMarkers: ["[OOC]"],
      pairing: [" 陆沉 ", " 白芷 "],
    })
    expect(normalized?.version).toBe("1.0")
    expect(normalized?.prohibitions).toEqual(["禁A"])
    expect(normalized?.pairing).toEqual(["陆沉", "白芷"])
    expect(normalized?.eraConstraints?.severity).toBe("error")

    // normalizeBookRules 空白 protagonist/genreLock 与最小 eraConstraints
    const minimalNormalized = normalizeBookRules({
      protagonist: { name: "   ", personalityLock: [], behavioralConstraints: [] },
      genreLock: { primary: "   ", forbidden: [] },
      eraConstraints: { enabled: false },
    })
    expect(minimalNormalized?.protagonist).toBeUndefined()
    expect(minimalNormalized?.genreLock).toBeUndefined()
    expect(minimalNormalized?.eraConstraints?.enabled).toBe(false)

    // levenshteinDistance & schema validation & unknown field suggestions
    expect(levenshteinDistance("", "abc")).toBe(3)
    expect(levenshteinDistance("abc", "")).toBe(3)
    expect(levenshteinDistance("prohibitons", "prohibitions")).toBe(1)
    expect(collectUnknownBookRulesFields(null)).toEqual([])

    expect(validateBookRulesSchema("bad").valid).toBe(false)
    const badSchema = validateBookRulesSchema({
      prohibitons: [],
      completelyUnrelatedUnknownFieldXyz: true,
      protagonist: "not-object",
      genreLock: { primary: "x", forbiden: [] },
      eraConstraints: { enabled: true, severity: "fatal", exemptContexts: [123] },
      fanficMode: "invalid",
    })
    expect(badSchema.valid).toBe(false)
    expect(badSchema.errors.some((e) => e.suggestion === "prohibitions")).toBe(true)
    expect(badSchema.errors.some((e) => e.suggestion === "forbidden")).toBe(true)
    expect(badSchema.errors.some((e) => e.key === "completelyUnrelatedUnknownFieldXyz" && !e.suggestion)).toBe(true)
    expect(badSchema.errors.some((e) => e.path === "protagonist")).toBe(true)
    expect(badSchema.errors.some((e) => e.path === "fanficMode")).toBe(true)
    expect(badSchema.errors.some((e) => e.path === "eraConstraints.severity")).toBe(true)
    expect(badSchema.errors.some((e) => e.path === "eraConstraints.exemptContexts")).toBe(true)
    expect(
      validateBookRulesSchema({
        eraConstraints: { enabled: true, severity: "warn", exemptContexts: ["梦境"] },
      }).valid,
    ).toBe(true)

    // loadBookRulesReadOnly 分支覆盖
    expect(await loadBookRulesReadOnly("   ")).toEqual({ loaded: false, rules: EMPTY_BOOK_RULES })
    expect(await loadBookRulesReadOnly("/p", undefined, { failOnCorrupt: true })).toEqual({
      loaded: false,
      rules: EMPTY_BOOK_RULES,
    })

    // 非 ENOENT 读取失败（Error & 字符串）
    const readFailErr = await loadBookRulesReadOnly(
      "/p",
      async () => {
        throw new Error("EACCES denied")
      },
      { failOnCorrupt: true },
    )
    expect(readFailErr.loadError).toContain("EACCES denied")
    const readFailStr = await loadBookRulesReadOnly(
      "/p",
      async () => {
        throw "raw-io-failure"
      },
      { failOnCorrupt: true },
    )
    expect(readFailStr.loadError).toContain("raw-io-failure")
    expect(
      (await loadBookRulesReadOnly("/p", async () => {
        throw new Error("EACCES")
      })).loadError,
    ).toBeUndefined()

    // 空文件 / 坏 JSON / 数组根 / strictSchema / 宽松 schemaErrors
    expect((await loadBookRulesReadOnly("/p", async () => "   ")).loaded).toBe(false)
    expect(
      (await loadBookRulesReadOnly("/p", async () => "{bad", { failOnCorrupt: true })).loadError,
    ).toContain("JSON 损坏")
    expect((await loadBookRulesReadOnly("/p", async () => "{bad")).loaded).toBe(false)
    expect(
      (await loadBookRulesReadOnly("/p", async () => "[]", { failOnCorrupt: true })).loadError,
    ).toContain("必须为对象")
    expect((await loadBookRulesReadOnly("/p", async () => "[]")).loaded).toBe(false)

    await expect(
      loadBookRulesReadOnly("/p", async () => JSON.stringify({ prohibitons: [] }), {
        strictSchema: true,
      }),
    ).rejects.toBeInstanceOf(BookRulesSchemaError)

    const withSchemaErr = await loadBookRulesReadOnly("/p", async () =>
      JSON.stringify({ prohibitons: [], zzzzzzz: 1 }),
    )
    expect(withSchemaErr.loaded).toBe(true)
    expect(withSchemaErr.schemaErrors).toHaveLength(2)

    // evaluateBookRulesMechanicalPreflight 含 schemaErrors（有/无 suggestion）
    const evalRes = evaluateBookRulesMechanicalPreflight(
      { ...EMPTY_BOOK_RULES, prohibitions: ["禁忌"] },
      "出现禁忌",
      undefined,
      true,
      withSchemaErr.schemaErrors,
    )
    expect(evalRes.reviewResults).toHaveLength(3)
    expect(evalRes.reviewResults.some((r) => r.suggestion?.includes("是否想写"))).toBe(true)
    expect(evalRes.reviewResults.some((r) => r.suggestion?.includes("未知或非法字段"))).toBe(true)
    // fanficMode 且未传 characterNames 时回退空数组
    expect(
      evaluateBookRulesMechanicalPreflight({ ...EMPTY_BOOK_RULES, fanficMode: "canon" }, "普通正文").reviewResults,
    ).toEqual([])

    // saveBookRules & loadBookRules
    expect(await loadBookRules("/p-save")).toBeNull()
    await saveBookRules("/p-save", {
      ...EMPTY_BOOK_RULES,
      prohibitions: ["禁止"],
    })
    expect((await loadBookRules("/p-save"))?.prohibitions).toEqual(["禁止"])
    // 写入非法 schema 字段测试 loadBookRules strictSchema=true 抛错 vs false 放行
    mockedState.files.set(bookRulesPath("/p-save"), JSON.stringify({ prohibitons: ["x"] }))
    await expect(loadBookRules("/p-save")).rejects.toBeInstanceOf(BookRulesSchemaError)
    expect(await loadBookRules("/p-save", { strictSchema: false })).not.toBeNull()

    // runBookRulesMechanicalPreflight：损坏 fail-closed / 缺失 / 同人加载角色库（成功、ENOENT、非 ENOENT 错误）
    const corruptPreflight = await runBookRulesMechanicalPreflight("/p-corrupt", {
      readFileText: async () => "{bad-json",
    })
    expect(corruptPreflight.loaded).toBe(false)
    expect(corruptPreflight.reviewResults[0]?.severity).toBe("error")

    const missingPreflight = await runBookRulesMechanicalPreflight("/p-missing")
    expect(missingPreflight.loaded).toBe(false)
    expect(missingPreflight.reviewResults).toEqual([])

    // 同人 CP 模式自动加载 character-states.json
    const cpProject = "/p-cp"
    mockedState.files.set(
      bookRulesPath(cpProject),
      JSON.stringify({
        version: "1.1",
        prohibitions: [],
        allowedDeviations: [],
        fanficMode: "cp",
        pairing: ["甲", "乙"],
      }),
    )
    mockedState.files.set(
      `${cpProject}/.novel/character-states.json`,
      JSON.stringify({
        characters: [{ characterName: "甲" }, { characterName: "  " }],
      }),
    )
    const cpPreflight = await runBookRulesMechanicalPreflight(cpProject, { chapterText: "正文" })
    expect(cpPreflight.loaded).toBe(true)
    expect(cpPreflight.reviewResults.some((r) => r.severity === "warning")).toBe(true)
    // 显式传入 characterNames 覆盖自动加载
    const cpExplicitChars = await runBookRulesMechanicalPreflight(cpProject, {
      chapterText: "正文",
      characterNames: ["甲", "乙"],
    })
    expect(cpExplicitChars.reviewResults).toEqual([])

    // character-states.json 缺失 (ENOENT) 不报 fail-closed 错误
    mockedState.files.delete(`${cpProject}/.novel/character-states.json`)
    const cpNoChars = await runBookRulesMechanicalPreflight(cpProject, { chapterText: "正文" })
    expect(cpNoChars.reviewResults.every((r) => r.severity !== "error")).toBe(true)

    // character-states.json 非 ENOENT 读取失败 -> fail-closed error
    mockedState.failReadFile = (p) =>
      p.endsWith("character-states.json") ? new Error("EIO disk error") : null
    const cpIoErr = await runBookRulesMechanicalPreflight(cpProject)
    expect(cpIoErr.reviewResults.some((r) => r.evidence?.includes("fanfic_character_states_load_error"))).toBe(true)

    mockedState.failReadFile = (p) =>
      p.endsWith("character-states.json") ? "raw-char-err" : null
    const cpStrErr = await runBookRulesMechanicalPreflight(cpProject)
    expect(cpStrErr.reviewResults.some((r) => r.message.includes("raw-char-err"))).toBe(true)
    mockedState.failReadFile = null
  })
})

// =============================================================================
// 5. numeric-fact-checker.ts
// =============================================================================
describe("numeric-fact-checker coverage", () => {
  it("extracts and reconciles resource flow events including multi-resource buckets and beforeNoun fallback", () => {
    expect(extractResourceFlowEvents("   ", 1)).toEqual([])

    // 覆盖挥出跳过、无动词跳过、中文数字（含十五）、阿拉伯数字、tail 为 "的" 回退、beforeNoun 回退、unit 回退、未知主语
    const ev1 = extractResourceFlowEvents(
      "陆沉挥出三剑。路边有5枚石子。陆沉原有10枚灵石，消耗灵石3枚之后，收入2枚灵石，清点剩下8枚灵石。陆沉原有10枚铜钱，花费2枚铜钱，剩下8枚铜钱。" + "这里是一段超过四十个字符的无关环境描写用于隔离前文角色主语防止误绑定。".repeat(2) + "消耗1张。消耗十五枚的。消耗3枚的。",
      1,
      ["陆沉"],
    )
    expect(ev1.some((e) => e.resource === "灵石" && e.kind === "loss" && e.delta === -3)).toBe(true)
    expect(ev1.some((e) => e.resource === "铜钱" && e.kind === "stock" && e.amount === 8)).toBe(true)
    expect(ev1.some((e) => e.subject === "未知" && e.resource === "张")).toBe(true)

    const report = reconcileResourceFlowEvents(ev1)
    // 灵石：10 - 3 + 2 = 9 != 8 -> 1 条不平账；铜钱：10 - 2 = 8 -> 1 对平账
    expect(report.discrepancies).toHaveLength(1)
    expect(report.discrepancies[0]?.resource).toBe("灵石")
    expect(report.balancedPairs).toBe(1)

    // 先发生增减动作再出现首个 stock（首条 stock 作为当前真实余额锚点）且后续净增为正
    const evGain = extractResourceFlowEvents(
      "主角获得5发子弹，现有10发子弹，补充2发子弹，剩余20发子弹。",
      2,
    )
    const gainReport = reconcileResourceFlowEvents(evGain)
    expect(gainReport.discrepancies).toHaveLength(1)
    expect(gainReport.discrepancies[0]?.message).toContain("+2")

    // 仅有 stock 事件无动作增减时跳过对账
    const stockOnly = extractResourceFlowEvents("主角清点现有10发子弹，剩余8发子弹。", 3)
    expect(reconcileResourceFlowEvents(stockOnly).checkedPairs).toBe(0)
  })

  it("checks ascending/descending power systems, stage sublevels, regression exemptions, and forbidden abilities", () => {
    const ascendingSystem: WorldPowerSystemSpec = {
      id: "cultivation",
      name: "修仙境界",
      direction: "ascending",
      allowRegressionPhrases: ["散功重修", "法宝借力"],
      ranks: [
        { id: "r1", name: "炼气", aliases: ["炼气", "练气"], order: 1, forbidAbilityTerms: ["御剑飞行", " "] },
        { id: "r2", name: "筑基", order: 2, forbidAbilityTerms: ["破碎虚空"] },
        { id: "r3", name: "金丹", order: 3 },
      ],
    }
    const descendingSystem: WorldPowerSystemSpec = {
      id: "sequence",
      name: "非凡序列",
      direction: "descending",
      ranks: [
        { id: "s9", name: "序列9", order: 9, forbidAbilityTerms: ["神性展开"] },
        { id: "s8", name: "序列8", order: 8 },
      ],
    }
    const emptyRankSystem: WorldPowerSystemSpec = { id: "empty", name: "空", direction: "ascending", ranks: [] }
    const blankNameSystem: WorldPowerSystemSpec = {
      id: "blank",
      name: "空白名",
      direction: "ascending",
      ranks: [{ id: "b1", name: "   ", order: 1 }],
    }
    const noForbidSystem: WorldPowerSystemSpec = {
      id: "plain",
      name: "凡境",
      direction: "ascending",
      ranks: [{ id: "p1", name: "凡人", order: 1 }],
    }

    const chapters = [
      { chapter: 1, text: "韩立此时已是炼气二层，片刻后又展露练气3层气息。韩立是凡人。韩立却突然御剑飞行，还再次御剑飞行。韩立法宝借力御剑飞行。" },
      { chapter: 2, text: "路过山谷，并无境界提及。远山传来炼气三层波动。韩立竟能御剑飞行！" }, // 继承第 1 章炼气期 + 已知主语列表下无匹配主语句
      { chapter: 3, text: "韩立突破至筑基后期。另一边，克莱恩晋升序列9，却妄图神性展开。" },
      { chapter: 4, text: "韩立竟退回到筑基初期。克莱恩晋升序列8，神性展开无碍。" }, // 阶段词回退 + 降序晋升
      { chapter: 5, text: "韩立散功重修，跌落炼气一层。克莱恩又变成序列9。" }, // 豁免回退 + 降序回退
      { chapter: 6, text: "韩立晋升金丹大圆满。" }, // 更高阶无适用禁词
    ]
    const res = checkPowerSystemProgression(chapters, ["韩立", "克莱恩"], [
      emptyRankSystem,
      blankNameSystem,
      noForbidSystem,
      ascendingSystem,
      descendingSystem,
    ])
    expect(res.findings.some((f) => f.ref === "power:cultivation:韩立" && f.message.includes("越阶禁词"))).toBe(true)
    expect(res.findings.some((f) => f.ref === "power:cultivation:韩立" && f.message.includes("筑基后期"))).toBe(true)
    expect(res.findings.some((f) => f.ref === "power:sequence:克莱恩" && f.message.includes("神性展开"))).toBe(true)
    expect(res.findings.some((f) => f.ref === "power:sequence:克莱恩" && f.message.includes("回退"))).toBe(true)
    // 散功重修的回退应被豁免
    expect(res.findings.some((f) => f.chapter === 5 && f.ref === "power:cultivation:韩立")).toBe(false)

    // 未知主语跳过 forbid check，且阿拉伯序数（练气3层）与中文序数（炼气一层）被 skipOrdinalSpans 跳过
    const unknownPower = checkPowerSystemProgression(
      [{ chapter: 1, text: "远方传来炼气三层气息。" }],
      [],
      [ascendingSystem],
    )
    expect(unknownPower.findings).toEqual([])
    const skippedFacts = extractNumericFacts(
      chapters[0]!.text,
      1,
      ["韩立"],
      res.coveredSpansByChapter.get(1),
    )
    expect(skippedFacts.filter((f) => f.kind === "ordinal")).toEqual([])

    const skippedCnFacts = extractNumericFacts(
      chapters[4]!.text,
      5,
      ["韩立"],
      res.coveredSpansByChapter.get(5),
    )
    expect(skippedCnFacts.filter((f) => f.kind === "ordinal")).toEqual([])
  })

  it("extracts numeric facts across all kinds/roles and runs integrated numeric fact check", () => {
    // 含非法数字 "..元" 被跳过，覆盖 money/measure/count/ordinal 及各种动词角色
    const facts = extractNumericFacts(
      "韩立带了..元，身上有500元，行走10公里，挥出3把飞刀，消耗2个丹药，获得1个玉佩，清点共有5个玉佩，练气九层，突破到3层。未知的20两。",
      1,
      ["韩立"],
    )
    expect(facts.some((f) => f.kind === "money" && f.normalizedValue === 500)).toBe(true)
    expect(facts.some((f) => f.kind === "measure" && f.normalizedValue === 10000)).toBe(true)
    expect(facts.some((f) => f.role === "delta_loss")).toBe(true)
    expect(facts.some((f) => f.role === "delta_gain")).toBe(true)
    expect(facts.some((f) => f.kind === "ordinal" && f.rawValue === "九")).toBe(true)
    expect(facts.some((f) => f.subject === "未知")).toBe(true)

    // 序数单调性校验（跳过非序数 + 覆盖递增通过与回退违例）
    const ordFindings = checkOrdinalMonotonicity([
      { chapter: 1, subject: "甲", kind: "money", unit: "元", rawValue: "100", normalizedValue: 100 },
      { chapter: 2, subject: "甲", kind: "ordinal", unit: "层", rawValue: "三", normalizedValue: 3 },
      { chapter: 1, subject: "甲", kind: "ordinal", unit: "层", rawValue: "五", normalizedValue: 5 },
      { chapter: 1, subject: "乙", kind: "ordinal", unit: "层", rawValue: "三", normalizedValue: 3 },
      { chapter: 2, subject: "乙", kind: "ordinal", unit: "层", rawValue: "五", normalizedValue: 5 },
    ])
    expect(ordFindings).toHaveLength(1)
    expect(ordFindings[0]?.message).toContain("回退")

    // runNumericFactCheck 端到端：money + measure + count 漂移、动作增减对账、一致值跳过、力量体系集成
    const allFindings = runNumericFactCheck(
      [
        {
          chapter: 1,
          text: "韩立原有100元，身高2米，带着3件法宝，持有10枚灵石，消费消耗2枚灵石，恒定5天。",
        },
        {
          chapter: 2,
          text: "韩立原有200元，身高3米，带着5件法宝，清点剩下9枚灵石，恒定5天，练气五层。",
        },
        {
          chapter: 3,
          text: "韩立练气三层。",
        },
      ],
      ["韩立"],
      {
        powerSystems: [
          {
            id: "ps",
            name: "修为",
            direction: "ascending",
            ranks: [{ id: "r1", name: "筑基", order: 2 }],
          },
        ],
      },
    )
    expect(allFindings.some((f) => f.message.includes("金额"))).toBe(true)
    expect(allFindings.some((f) => f.message.includes("度量"))).toBe(true)
    expect(allFindings.some((f) => f.message.includes("数量"))).toBe(true)
    expect(allFindings.some((f) => f.message.includes("算术不平账"))).toBe(true)
    expect(allFindings.some((f) => f.message.includes("回退"))).toBe(true)
  })
})

// =============================================================================
// 6. main-control-helpers.ts
// =============================================================================
describe("main-control-helpers coverage", () => {
  const baseOptions: RunMainControlOptions = {
    projectPath: "/proj",
    wikiPath: "/proj/wiki",
    goal: "写第 3 章",
    llmConfig: dummyLlmConfig,
  }

  it("resolves enabled tool names across explicit allowlists, intent masks, and fallbacks", () => {
    const disallowed = new Set(["write_memory"])
    const maskFn = vi.fn(() => ["read_chapter", "write_memory"])

    // 默认全部允许（剔除 disallowed）
    expect(
      resolveMainControlEnabledToolNames(
        baseOptions,
        ["read_chapter", "write_memory"],
        ["score_chapter"],
        ["run_chapter_workflow"],
        ["project_open"],
        ["mcp_foo"],
        disallowed,
        maskFn,
      ),
    ).toEqual(["read_chapter", "score_chapter", "run_chapter_workflow", "project_open", "mcp_foo"])

    // 显式 enabledToolNames：交集非空 vs 交集为空回退
    expect(
      resolveMainControlEnabledToolNames(
        { ...baseOptions, enabledToolNames: ["read_chapter", "not_allowed"] },
        ["read_chapter"],
        [],
        [],
        [],
        ["mcp_foo"],
        disallowed,
        maskFn,
      ),
    ).toEqual(["read_chapter"])

    expect(
      resolveMainControlEnabledToolNames(
        { ...baseOptions, enabledToolNames: ["nonexistent"] },
        ["read_chapter"],
        [],
        [],
        [],
        [],
        disallowed,
        maskFn,
      ),
    ).toEqual(["read_chapter"])

    // intentToolMask 生效并追加 userMcpNames
    expect(
      resolveMainControlEnabledToolNames(
        { ...baseOptions, intentToolMask: true, enableClosureTools: true },
        ["read_chapter", "list_chapters"],
        [],
        [],
        [],
        ["mcp_bar"],
        disallowed,
        maskFn,
      ),
    ).toEqual(["read_chapter", "mcp_bar"])
    expect(maskFn).toHaveBeenCalled()

    // intentToolMask 返回 undefined 或无交集时回退 allowed
    expect(
      resolveMainControlEnabledToolNames(
        { ...baseOptions, intentToolMask: true },
        ["read_chapter"],
        [],
        [],
        [],
        [],
        disallowed,
        () => undefined,
      ),
    ).toEqual(["read_chapter"])
  })

  it("resolves fallback context from explicit params, taskRoute, and planBlueprint", () => {
    const route = routeTask("写第 5 章")
    expect(
      resolveMainControlFallbackContext(
        {
          ...baseOptions,
          getFallbackParams: () => ({ chapterNumber: 9, planBlueprint: "蓝图A" }),
        },
        route,
      ),
    ).toEqual({ chapterNumber: 9, planBlueprint: "蓝图A" })

    expect(
      resolveMainControlFallbackContext(
        {
          ...baseOptions,
          getPlanBlueprint: () => "蓝图B",
        },
        route,
      ),
    ).toEqual({ chapterNumber: 5, planBlueprint: "蓝图B" })

    expect(
      resolveMainControlFallbackContext(
        {
          ...baseOptions,
          getFallbackParams: () => ({ chapterNumber: 0, planBlueprint: "" }),
        },
        { ...route, chapterNumber: undefined },
      ),
    ).toEqual({})
  })

  it("builds continuation handler covering unready context, ID remapping, callbacks, runner errors, and final result", async () => {
    const fakeRegistry = {} as unknown as ToolRegistry
    let execCtx: { runConfig?: AgentConfig; runMessages: { role: "user"; content: string }[] } = {
      runConfig: undefined,
      runMessages: [{ role: "user", content: "初始目标" }],
    }

    const receivedEvents: AgentToolEvent[] = []
    const receivedCalls: ToolCall[] = []
    const receivedResults: Array<[string, string]> = []
    const receivedErrors: Array<[string, string]> = []
    let lastRecordSeen: AgentRunRecord | undefined

    const makeCollector = (opts?: {
      steps?: MainControlStep[]
      error?: string
      finalText?: string
      activities?: AgentActivityEvent[]
    }): MainControlRunCollector => {
      let markedErr: string | undefined = opts?.error
      const callbacks: AgentRunCallbacks = {
        onText: () => undefined,
        onToolCall: (c) => receivedCalls.push(c),
        onToolResult: (id, r) => receivedResults.push([id, r]),
        onToolError: (id, e) => receivedErrors.push([id, e]),
        onToolEvent: (ev) => receivedEvents.push(ev),
        onDone: () => undefined,
        onError: () => undefined,
      }
      return {
        callbacks,
        activities: opts?.activities ?? [],
        markError: (err) => {
          markedErr = err instanceof Error ? err.message : String(err)
        },
        finalize: (record) => {
          lastRecordSeen = record
          return {
            steps: opts?.steps ?? [],
            activities: opts?.activities ?? [],
            finalText: opts?.finalText ?? "续推完成",
            error: markedErr,
            roundsUsed: record?.roundsUsed ?? 1,
          }
        },
      }
    }

    let nextCollector = makeCollector()
    let runnerImpl: (
      config: AgentConfig,
      registry: ToolRegistry,
      messages: unknown[],
      callbacks: AgentRunCallbacks,
      signal?: AbortSignal,
    ) => Promise<AgentRunRecord> = async (_cfg, _reg, _msgs, cbs) => {
      // 触发 colliding id 重映射、非 colliding id 透传、cache 命中、onToolResult/Error/Event（含/不含 parentCallId）
      cbs.onToolCall({ id: "dup-id", name: "read_chapter", arguments: {} })
      cbs.onToolCall({ id: "fresh-id", name: "list_chapters", arguments: {} })
      cbs.onToolResult("dup-id", "res-1")
      cbs.onToolError("fresh-id", "err-1")
      cbs.onToolEvent?.({
        type: "call_started",
        callId: "dup-id",
        parentCallId: "fresh-id",
        name: "read_chapter",
        params: {},
        timestamp: 100,
      })
      cbs.onToolEvent?.({
        type: "result",
        callId: "fresh-id",
        name: "list_chapters",
        params: {},
        timestamp: 101,
      })
      return {
        toolCalls: [
          {
            id: "dup-id",
            parentCallId: "fresh-id",
            name: "read_chapter",
            params: {},
            result: "ok",
            status: "done",
            startedAt: 1,
            finishedAt: 2,
          },
          {
            id: "fresh-id",
            name: "list_chapters",
            params: {},
            result: "ok",
            status: "done",
            startedAt: 1,
            finishedAt: 2,
          },
        ],
        roundsUsed: 2,
        finalText: "ok",
      }
    }

    const handler = buildMainControlContinuationHandler({
      registry: fakeRegistry,
      runner: {
        run: (cfg, reg, msgs, cbs, sig) => runnerImpl(cfg, reg, msgs, cbs, sig),
      },
      now: () => 1234,
      options: baseOptions,
      parseDraftReceipts: (texts) =>
        texts.filter(Boolean).map((t, i) => ({ id: `d${i}`, chapterName: t })),
      onApprovalRequired: () => undefined,
      getExecutionContext: () => execCtx,
      createRunCollector: () => nextCollector,
    })

    const approvedCall: ToolCall = { id: "dup-id", name: "write_chapter", arguments: {} }
    const executedStep: MainControlStep = {
      callId: "dup-id",
      name: "write_chapter",
      params: {},
      status: "done",
      result: "已写入草稿",
      at: 10,
    }

    // 1) runConfig 未就绪
    const notReady = await handler({
      call: approvedCall,
      executedStep,
      steps: [executedStep],
      continuationIndex: 1,
    })
    expect(notReady).toEqual({ ok: false, error: "主控续推上下文未就绪" })

    // 2) 正常续推 + priorToolSummaries + ID 重映射 + 草稿回执解析
    execCtx = {
      runConfig: {
        maxRounds: 5,
        tools: [],
        systemPrompt: "sys",
        llmConfig: dummyLlmConfig,
        requiredToolsOnce: ["read_chapter"],
        forceRequiredToolsImmediately: true,
      },
      runMessages: [{ role: "user", content: "初始目标" }],
    }
    nextCollector = makeCollector({
      steps: [
        { callId: "s-done", name: "write_chapter", params: {}, status: "done", result: "第3章", at: 1 },
        { callId: "s-done-empty", name: "read_chapter", params: {}, status: "done", at: 2 },
      ],
    })
    const contOk = await handler({
      call: approvedCall,
      executedStep,
      steps: [
        executedStep,
        { callId: "prev-ok", name: "read_chapter", params: {}, status: "done", result: "ok", at: 1 },
        { callId: "prev-err", name: "read_memory", params: {}, status: "error", error: "boom", at: 2 },
        { callId: "prev-empty", name: "read_outline", params: {}, status: "error", at: 3 },
      ],
      continuationIndex: 1,
    })
    expect(contOk.ok).toBe(true)
    expect(contOk.drafts).toEqual([{ id: "d0", chapterName: "第3章" }])
    expect(receivedCalls[0]?.id).not.toBe("dup-id")
    expect(receivedCalls[1]?.id).toBe("fresh-id")
    expect(receivedResults[0]?.[0]).toBe(receivedCalls[0]?.id)
    expect(receivedErrors[0]?.[0]).toBe("fresh-id")
    expect(receivedEvents[0]?.parentCallId).toBe("fresh-id")
    expect(receivedEvents[1]?.parentCallId).toBeUndefined()
    expect(lastRecordSeen?.toolCalls[0]?.parentCallId).toBe("fresh-id")

    // 3) runner.run 抛错 + 无 priorToolSummaries + executedStep.result 缺失
    runnerImpl = async () => {
      throw new Error("runner crashed")
    }
    nextCollector = makeCollector()
    const contFail = await handler({
      call: approvedCall,
      executedStep: { ...executedStep, result: undefined },
      steps: [executedStep],
      continuationIndex: 2,
    })
    expect(contFail.ok).toBe(false)
    expect(contFail.error).toBe("runner crashed")

    // 4) 存在 approval_required 步骤时 ok 为 false
    runnerImpl = async () => ({ toolCalls: [], roundsUsed: 1, finalText: "等待确认" })
    nextCollector = makeCollector({
      steps: [{ callId: "wait-1", name: "project_open", params: {}, status: "approval_required", at: 1 }],
    })
    const contPending = await handler({
      call: approvedCall,
      executedStep,
      steps: [executedStep],
      continuationIndex: 3,
    })
    expect(contPending.ok).toBe(false)

    // buildMainControlFinalResult 全分支覆盖
    const confirmController = {
      approveToolCall: async () => ({ ok: true, approved: true, drafts: [] }),
      rejectToolCall: () => true,
    }
    const act: AgentActivityEvent = {
      id: "a1",
      stageId: "st",
      kind: "final_output",
      title: "完成",
      content: "done",
      timestamp: 1,
    }
    const okFinal = buildMainControlFinalResult({
      finalized: { steps: [], activities: [act], finalText: "终稿", error: undefined, roundsUsed: 1 },
      drafts: [],
      confirmController,
    })
    expect(okFinal.ok).toBe(true)
    expect(okFinal.activities).toEqual([act])

    const okByDraft = buildMainControlFinalResult({
      finalized: { steps: [], activities: [], finalText: "", error: undefined, roundsUsed: 1 },
      drafts: [{ id: "d1", chapterName: "第一章" }],
      confirmController,
    })
    expect(okByDraft.ok).toBe(true)
    expect(okByDraft.activities).toBeUndefined()

    const abortCtrl = new AbortController()
    abortCtrl.abort()
    const abortedFinal = buildMainControlFinalResult({
      finalized: { steps: [], activities: [], finalText: "ok", error: undefined, roundsUsed: 1 },
      drafts: [],
      signal: abortCtrl.signal,
      confirmController,
    })
    expect(abortedFinal.ok).toBe(false)

    const pendingFinal = buildMainControlFinalResult({
      finalized: {
        steps: [{ callId: "r1", name: "x", params: {}, status: "running", at: 1 }],
        activities: [],
        finalText: "ok",
        error: undefined,
        roundsUsed: 1,
      },
      drafts: [],
      confirmController,
    })
    expect(pendingFinal.ok).toBe(false)

    const emptyFinal = buildMainControlFinalResult({
      finalized: { steps: [], activities: [], finalText: "", error: undefined, roundsUsed: 1 },
      drafts: [],
      confirmController,
    })
    expect(emptyFinal.ok).toBe(false)
  })
})

// =============================================================================
// 7. main-control-project-tools.ts
// =============================================================================
describe("main-control-project-tools coverage", () => {
  it("validates lexical absolute paths and trusted workspace boundaries across every error code", () => {
    expect(() => assertTrustedWorkspaceProjectPath(123, ["/ws/trusted"])).toThrow("必须为非空字符串")
    expect(() => assertTrustedWorkspaceProjectPath("/ws/trusted/\x01a", ["/ws/trusted"])).toThrow("非法控制字符")
    expect(() => assertTrustedWorkspaceProjectPath("", ["/ws/trusted"])).toThrow("不能为空或包含首尾空白")
    expect(() => assertTrustedWorkspaceProjectPath(" /ws/trusted/a ", ["/ws/trusted"])).toThrow("不能为空或包含首尾空白")
    expect(() => assertTrustedWorkspaceProjectPath("/ws/trusted/%2e%2e/a", ["/ws/trusted"])).toThrow("非法编码穿越字符")
    expect(() => assertTrustedWorkspaceProjectPath("relative/book", ["/ws/trusted"])).toThrow("必须为绝对路径")
    expect(() => assertTrustedWorkspaceProjectPath("/ws/trusted/../evil", ["/ws/trusted"])).toThrow("路径穿越段")
    expect(() => assertTrustedWorkspaceProjectPath("//server", ["/ws/trusted"])).toThrow("无法安全规范化或越界")
    expect(() => assertTrustedWorkspaceProjectPath("/", ["/ws/trusted"])).toThrow("不能指向磁盘根目录")
    expect(() => assertTrustedWorkspaceProjectPath("C:/", ["C:/ws"])).toThrow("不能指向磁盘根目录")

    // 无有效受信任根目录（含过滤掉无效根目录）
    expect(() => assertTrustedWorkspaceProjectPath("/ws/trusted/book", ["/", "relative"])).toThrow(
      "未配置受信任工作区根目录",
    )
    // 越出受信任根目录
    expect(() => assertTrustedWorkspaceProjectPath("/ws/other/book", ["/ws/trusted"])).toThrow(
      "不在受信任工作区根目录范围内",
    )

    expect(assertTrustedWorkspaceProjectPath("/ws/trusted/book", ["/ws/trusted"])).toEqual({
      normalizedTarget: "/ws/trusted/book",
      matchedRoot: "/ws/trusted",
    })
  })

  it("executes project_create, project_open, and project_switch previews, successes, and failures with default and custom deps", async () => {
    const tools = createMainControlProjectTools()
    expect(tools.map((t) => t.name)).toEqual([...MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES])

    const createTool = tools[0]!
    const openTool = tools[1]!
    const switchTool = tools[2]!

    // project_create: assertSafeProjectName 全部非法分支
    const badNames: unknown[] = [
      42,
      "bad\x07name",
      "   ",
      " padded ",
      ".",
      "..",
      "a/b",
      "a\\b",
      "a..b",
      "a%2eb",
      "bad:name",
      "trailing.",
    ]
    for (const bad of badNames) {
      await expect(
        createTool.generatePreview!({ name: bad, parentDir: "/ws/trusted" }),
      ).rejects.toThrow()
    }

    // project_create 预览与默认依赖执行（覆盖 defaultActivateProject）
    const createPreview = await createTool.generatePreview!({
      name: "my-novel",
      parentDir: "/ws/trusted",
    })
    expect(createPreview).toContain("新建并激活项目「my-novel」")

    const createExec = await createTool.execute({ name: "my-novel", parentDir: "/ws/trusted" })
    expect(createExec).toContain("my-novel")
    expect(createExec).toContain('"confirmed":true')

    // project_create 失败捕获（createProject 返回越界路径）
    mockedState.createProjectImpl = async () => ({ id: "bad", name: "bad", path: "/outside/bad" })
    const createFail = await createTool.execute({ name: "bad", parentDir: "/ws/trusted" })
    expect(createFail).toContain("错误：project_create 执行失败")

    // project_open 与 project_switch 预览 + 默认依赖执行 + 错误捕获
    const openPreview = await openTool.generatePreview!({ path: "/ws/trusted/book1" })
    expect(openPreview).toContain("打开并激活项目")
    const openOk = await openTool.execute({ path: "/ws/trusted/book1" })
    expect(openOk).toContain('"mode":"open"')

    const switchPreview = await switchTool.generatePreview!({ path: "/ws/trusted/book2" })
    expect(switchPreview).toContain("切换并激活项目")
    const switchOk = await switchTool.execute({ path: "/ws/trusted/book2" })
    expect(switchOk).toContain('"mode":"switch"')

    mockedState.openProjectImpl = async () => {
      throw new Error("corrupt project")
    }
    const switchFail = await switchTool.execute({ path: "/ws/trusted/book2" })
    expect(switchFail).toContain("错误：project_switch 执行失败 - corrupt project")

    // 自定义 deps 覆写
    const customTools = createMainControlProjectTools({
      getTrustedWorkspaceRoots: async () => ["/custom/root"],
      openProject: async (p) => ({ id: "cid", name: "cname", path: p }),
      activateProject: async ({ project, mode }) => ({
        projectPath: project.path,
        projectId: project.id,
        name: project.name,
        mode,
      }),
    })
    const customOpen = await customTools[1]!.execute({ path: "/custom/root/novel" })
    expect(customOpen).toContain('"projectId":"cid"')
  })
})

// =============================================================================
// 8. lease-cas.ts
// =============================================================================
describe("lease-cas coverage", () => {
  it("covers CAS helpers, error classes, registry lifecycle, and singleton project run lease APIs", () => {
    const casErrDefault = new CasConflictError("s", 1, 2)
    expect(casErrDefault.message).toContain("expected 1, actual 2")
    const casErrCustom = new CasConflictError("s", 1, 2, "custom-cas")
    expect(casErrCustom.message).toBe("custom-cas")

    const leaseErrDefault = new LeaseConflictError("s", "h1", 999)
    expect(leaseErrDefault.message).toContain('held by "h1"')
    const leaseErrCustom = new LeaseConflictError("s", "h1", 999, "custom-lease")
    expect(leaseErrCustom.message).toBe("custom-lease")

    expect(isLeaseExpired({ expiresAt: Date.now() - 1 })).toBe(true)
    expect(isLeaseExpired({ expiresAt: 100 }, 100)).toBe(true)
    expect(isLeaseExpired({ expiresAt: 101 }, 100)).toBe(false)

    expect(nextCasRevision()).toBe(1)
    expect(nextCasRevision(-1)).toBe(1)
    expect(nextCasRevision(1.5)).toBe(1)
    expect(nextCasRevision(3)).toBe(4)

    expect(() => assertCasRevision("scope", -1, 0)).toThrow(CasConflictError)
    expect(() => assertCasRevision("scope", 1.2, 0)).toThrow(CasConflictError)
    expect(() => assertCasRevision("scope", 2, 1)).toThrow(CasConflictError)
    expect(assertCasRevision("scope", 1, 1)).toBe(2)

    expect(compareAndSwapState("scope", null, 0, { value: "a" })).toEqual({
      value: "a",
      casRevision: 1,
    })
    expect(compareAndSwapState("scope", { value: "a", casRevision: 1 }, 1, { value: "b" })).toEqual({
      value: "b",
      casRevision: 2,
    })

    const reg = createLeaseRegistry()
    expect(reg.currentRevision("unknown")).toBe(0)
    expect(reg.peek("unknown")).toBeNull()

    // 空 scope 抛错
    expect(() => reg.acquire({ scope: "   " })).toThrow(LeaseConflictError)

    // 默认参数 acquire + 无效 ttlMs 回退 DEFAULT_LEASE_TTL_MS
    const t1 = reg.acquire({ scope: "proj-1", ttlMs: -10 })
    expect(t1.expiresAt - t1.acquiredAt).toBe(DEFAULT_LEASE_TTL_MS)
    expect(reg.peek("proj-1")).toEqual(t1)

    // 活跃冲突
    expect(() => reg.acquire({ scope: "proj-1", now: t1.acquiredAt + 1 })).toThrow(LeaseConflictError)

    // verify 过期（作用域存在 & 作用域不存在）
    expect(() => reg.verify(t1, t1.expiresAt)).toThrow(LeaseConflictError)
    expect(() =>
      reg.verify({ ...t1, scope: "missing-scope" }, t1.expiresAt),
    ).toThrow(LeaseConflictError)

    // verify 未知 scope
    expect(() =>
      reg.verify({ ...t1, scope: "missing-scope", expiresAt: t1.expiresAt + 1000 }, t1.acquiredAt),
    ).toThrow("Unknown lease scope")

    // verify 正常与默认 now
    expect(reg.verify(t1)).toEqual(t1)

    // verify 错误 leaseId（同 revision 不同 leaseId）
    expect(() => reg.verify({ ...t1, leaseId: "wrong-id" }, t1.acquiredAt + 1)).toThrow("no longer active")

    // renew（显式与默认 now/ttlMs）
    const t2 = reg.renew(t1, t1.acquiredAt + 100, 5000)
    expect(t2.casRevision).toBe(2)
    expect(t2.expiresAt).toBe(t1.acquiredAt + 5100)
    const t3 = reg.renew(t2)
    expect(t3.casRevision).toBe(3)
    expect(reg.currentRevision("proj-1")).toBe(3)

    // 旧 revision 触发 CasConflictError
    expect(() => reg.verify(t1, t1.acquiredAt + 1)).toThrow(CasConflictError)

    // release 错误与成功，以及释放后 verify/peek
    expect(reg.release({ scope: "unknown", leaseId: "x" })).toBe(false)
    expect(reg.release({ scope: "proj-1", leaseId: "wrong" })).toBe(false)
    expect(reg.release(t3)).toBe(true)
    expect(reg.peek("proj-1")).toBeNull()
    expect(() => reg.verify(t3, t3.acquiredAt + 1)).toThrow("no longer active")

    // 过期后可重新获取并递增 revision
    const t4 = reg.acquire({ scope: "proj-1", holder: "h2", leaseId: "l4", now: 1000, ttlMs: 100 })
    expect(reg.peek("proj-1", 1100)).toBeNull()
    const t5 = reg.acquire({ scope: "proj-1", now: 1100, ttlMs: 200 })
    expect(t5.casRevision).toBe(t4.casRevision + 1)

    reg.clear()
    expect(reg.currentRevision("proj-1")).toBe(0)

    // 单例包装函数覆盖
    const pToken = acquireProjectRunLease({ scope: "global-proj", holder: "main" })
    expect(getProjectRunLeaseRevision("global-proj")).toBe(1)
    expect(verifyProjectRunLease(pToken)).toEqual(pToken)
    expect(verifyProjectRunLease(pToken, pToken.acquiredAt + 1)).toEqual(pToken)
    expect(releaseProjectRunLease(pToken)).toBe(true)
    resetProjectRunLeasesForTest()
    expect(getProjectRunLeaseRevision("global-proj")).toBe(0)
  })
})
