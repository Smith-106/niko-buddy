/**
 * stage-output-journal.spec.ts — T18 组件 1 编排面 LLM 工件缓存收敛测试（目标覆盖率 100%）。
 *
 * 覆盖：指令 digest 键缓存（命中/未命中/TTL 过期/崩溃后命中跳过 LLM）+ JSONL 容错解析 +
 * 记录构造/序列化 + resolveStageOutput 编排查询 + 默认 deps。
 * 不依赖 Tauri 运行时：mock `@/commands/fs`。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import {
  JOURNAL_DIR_NAME,
  JOURNAL_TTL_MS,
  JOURNAL_SCHEMA_VERSION,
  journalDirPath,
  journalFilePath,
  parentDir,
  computeInstructionDigest,
  buildStageRecord,
  isExpired,
  parseJournalLines,
  findLatestRecord,
  serializeRecord,
  saveJournalEntry,
  loadJournalEntry,
  resolveStageOutput,
  defaultStageJournalDeps,
  buildStageJournalRuntime,
  setJournalTtlMs,
  sanitizeJournalTtlMs,
  effectiveJournalTtlMs,
  listResumeCandidates,
  type StageJournalDeps,
  type StageOutputRecord,
} from "./stage-output-journal"
import { CasConflictError, LeaseConflictError, createLeaseRegistry } from "../lease-cas"

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createDirectory: vi.fn(async () => {}),
      readFile: vi.fn(async () => ""),
      writeFileAtomic: vi.fn(async () => {}),
    
  }
})

const createDirectoryMock = vi.mocked(createDirectory)
const readFileMock = vi.mocked(readFile)
const writeFileAtomicMock = vi.mocked(writeFileAtomic)

function mockDeps(over: Partial<StageJournalDeps> = {}): StageJournalDeps {
  return {
    read: async () => "",
    writeFile: async () => {},
    createDirectory: async () => {},
    ...over,
  }
}

const NOW = 1_000_000_000_000

function rec(over: Partial<StageOutputRecord> = {}): StageOutputRecord {
  return {
    digest: "abc",
    stage: "gen",
    createdAt: NOW,
    expiresAt: NOW + JOURNAL_TTL_MS,
    ttlMs: JOURNAL_TTL_MS,
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    payload: { text: "章文" },
    ...over,
  }
}

beforeEach(() => {
  createDirectoryMock.mockReset()
  readFileMock.mockReset()
  writeFileAtomicMock.mockReset()
  createDirectoryMock.mockResolvedValue(undefined)
  readFileMock.mockResolvedValue("")
  writeFileAtomicMock.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── 路径 / 常量 ──

describe("路径与常量", () => {
  it("journalDirPath 收敛到 .novel/journal 且归一化反斜杠，默认 TTL 为 24 小时 (#158.4)", () => {
    expect(JOURNAL_DIR_NAME).toBe("journal")
    expect(JOURNAL_TTL_MS).toBe(24 * 60 * 60 * 1000)
    expect(journalDirPath("C:\\proj")).toBe("C:/proj/.novel/journal")
    expect(journalDirPath("C:/proj")).toBe("C:/proj/.novel/journal")
  })

  it("journalFilePath 挂在 [digest].jsonl", () => {
    expect(journalFilePath("C:/proj", "d1")).toBe("C:/proj/.novel/journal/d1.jsonl")
  })

  it("parentDir 取最后一级分隔符之前的目录，兼容 / 与 \\", () => {
    expect(parentDir("a/b/c.jsonl")).toBe("a/b")
    expect(parentDir("a\\b\\c.jsonl")).toBe("a\\b")
    expect(parentDir("c.jsonl")).toBe(".")
  })
})

// ── digest ──

describe("computeInstructionDigest", () => {
  it("复用 T07：同语义（键序不同）指令产出同一幂等键", async () => {
    const a = await computeInstructionDigest({ cmd: "gen", ch: 1, n: 2 })
    const b = await computeInstructionDigest({ n: 2, cmd: "gen", ch: 1 })
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(a).toBe(b)
  })

  it("不同内容产出不同 digest", async () => {
    const a = await computeInstructionDigest({ x: 1 })
    const b = await computeInstructionDigest({ x: 2 })
    expect(a).not.toBe(b)
  })
})

// ── buildStageRecord / isExpired ──

describe("buildStageRecord / isExpired", () => {
  it("构造记录：expiresAt = createdAt + ttlMs，schema 版本置 1", () => {
    const r = buildStageRecord("d", "gen", { v: 1 }, NOW)
    expect(r).toMatchObject({
      digest: "d",
      stage: "gen",
      createdAt: NOW,
      schemaVersion: JOURNAL_SCHEMA_VERSION,
    })
    expect(r.expiresAt).toBe(NOW + JOURNAL_TTL_MS)
    expect(r.ttlMs).toBe(JOURNAL_TTL_MS)
  })

  it("可自定义 ttlMs", () => {
    const r = buildStageRecord("d", "gen", 1, NOW, 5000)
    expect(r.expiresAt).toBe(NOW + 5000)
    expect(r.ttlMs).toBe(5000)
  })

  it("isExpired：expiresAt <= now 为过期", () => {
    expect(isExpired(rec({ expiresAt: NOW + 1 }), NOW)).toBe(false)
    expect(isExpired(rec({ expiresAt: NOW }), NOW)).toBe(true)
    expect(isExpired(rec({ expiresAt: NOW - 1 }), NOW)).toBe(true)
  })
})

// ---- 解析容错 ---- 

describe("parseJournalLines", () => {
  it("空串 / 空白返回空数组", () => {
    expect(parseJournalLines("")).toEqual([])
    expect(parseJournalLines("   \n \n")).toEqual([])
  })

  it("解析多行，跳过空行与畸形行", () => {
    const raw = [
      serializeRecord(rec({ digest: "a", stage: "s1", payload: 1 })),
      "not-json{",
      "",
      serializeRecord(rec({ digest: "b", stage: "s2", payload: 2 })),
    ].join("\n")
    const out = parseJournalLines(raw)
    expect(out.length).toBe(2)
    expect(out[0]!.digest).toBe("a")
    expect(out[1]!.digest).toBe("b")
  })

  it("跳过缺基础字段（非对象 / 缺 digest / 非数字时间戳）", () => {
    const raw = [
      JSON.stringify({ stage: "s", createdAt: 1, expiresAt: 2 }), // 缺 digest
      JSON.stringify({ digest: "a", stage: "s", createdAt: "x", expiresAt: 2 }), // 时间戳非数字
      JSON.stringify("str"), // 非对象
      JSON.stringify(rec({ stage: "s", payload: 9 })), // 合法
    ].join("\n")
    const out = parseJournalLines(raw)
    expect(out.length).toBe(1)
    expect(out[0]!.payload).toBe(9)
  })
})

// ---- findLatestRecord ---- 

describe("findLatestRecord", () => {
  it("返回 digest+stage 匹配中 createdAt 最大的一条", () => {
    const older = rec({ digest: "a", stage: "s", createdAt: 100, expiresAt: 200 })
    const newer = rec({ digest: "a", stage: "s", createdAt: 300, expiresAt: 400 })
    const other = rec({ digest: "b", stage: "s", createdAt: 999, expiresAt: 1000 })
    const hit = findLatestRecord([older, other, newer], "a", "s")
    expect(hit).toBe(newer)
  })

  it("无匹配返回 null", () => {
    expect(findLatestRecord([rec()], "zz", "s")).toBeNull()
    expect(findLatestRecord([], "a", "s")).toBeNull()
  })

  it("前一条已是最新时跳过不覆盖（createdAt 非更新路径）", () => {
    const newer = rec({ digest: "a", stage: "s", createdAt: 300, expiresAt: 400 })
    const older = rec({ digest: "a", stage: "s", createdAt: 100, expiresAt: 200 })
    // 先处理 newer 再处理 older：older.createdAt(100) <= latest.createdAt(300) → 不覆盖
    expect(findLatestRecord([newer, older], "a", "s")).toBe(newer)
  })
})

// ---- serialize ---- 

describe("serializeRecord", () => {
  it("序列化单行为合法 JSON", () => {
    const line = serializeRecord(rec())
    expect(JSON.parse(line)).toMatchObject({
      digest: "abc",
      stage: "gen",
      schemaVersion: JOURNAL_SCHEMA_VERSION,
    })
  })
})

// ---- loadJournalEntry ---- 

describe("loadJournalEntry", () => {
  const projectId = "C:/proj"

  it("文件缺失/空 → 未命中返回 null", async () => {
    readFileMock.mockRejectedValue(new Error("enoent"))
    expect(await loadJournalEntry(mockDeps(), projectId, "abc", "gen", NOW)).toBeNull()
    // deps.read 吞掉失败返回空串（默认行为）
    expect(await loadJournalEntry(mockDeps({ read: async () => "" }), projectId, "abc", "gen", NOW)).toBeNull()
  })

  it("匹配但 TTL 过期 → 未命中返回 null（重新走 LLM）", async () => {
    const expired = rec({ digest: "abc", stage: "gen", expiresAt: NOW - 1 })
    const deps = mockDeps({ read: async () => serializeRecord(expired) + "\n" })
    expect(await loadJournalEntry(deps, projectId, "abc", "gen", NOW)).toBeNull()
  })

  it("命中且未过期 → 返回完整记录（跳 LLM）", async () => {
    const record = rec({ digest: "abc", stage: "gen", payload: { text: "章文" }, expiresAt: NOW + 1000 })
    const deps = mockDeps({ read: async () => serializeRecord(record) + "\n" })
    const r = await loadJournalEntry(deps, projectId, "abc", "gen", NOW)
    expect(r).not.toBeNull()
    expect(r!.digest).toBe("abc")
    expect(r!.payload).toEqual({ text: "章文" })
  })

  it("digest 或 stage 不匹配 → 未命中返回 null", async () => {
    const record = rec({ digest: "abc", stage: "gen", expiresAt: NOW + 1000 })
    const deps = mockDeps({ read: async () => serializeRecord(record) + "\n" })
    expect(await loadJournalEntry(deps, projectId, "abc", "OTHER", NOW)).toBeNull()
    expect(await loadJournalEntry(deps, projectId, "zzz", "gen", NOW)).toBeNull()
  })

  it("多行时取最新且未过期记录", async () => {
    const oldHit = rec({ digest: "abc", stage: "gen", createdAt: 100, expiresAt: NOW + 1000, payload: "old" })
    const newHit = rec({ digest: "abc", stage: "gen", createdAt: 200, expiresAt: NOW + 1000, payload: "new" })
    const deps = mockDeps({
      read: async () => `${serializeRecord(oldHit)}\n${serializeRecord(newHit)}\n`,
    })
    const r = await loadJournalEntry(deps, projectId, "abc", "gen", NOW)
    expect(r!.payload).toBe("new")
  })
})

// ---- saveJournalEntry ---- 

describe("saveJournalEntry", () => {
  const projectId = "C:/proj"

  it("写入新记录：末尾换行，返回行数", async () => {
    const record = rec()
    const deps = mockDeps({
      read: async () => "",
      writeFile: vi.fn(async () => {}),
    })
    const wrote: string[] = []
    const spyDeps = {
      ...deps,
      writeFile: async (_p: string, c: string) => {
        wrote.push(c)
      },
    }
    const n = await saveJournalEntry(spyDeps, projectId, record)
    expect(n).toBe(1)
    expect(wrote[0]).toBe(serializeRecord(record) + "\n")
    expect(writeFileAtomicMock).not.toHaveBeenCalled() // 走 mock deps 的 writeFile
  })

  it("同 digest+stage 的旧行被替换（其余行保留）", async () => {
    const old = rec({ digest: "abc", stage: "gen", createdAt: 1, payload: "old" })
    const other = rec({ digest: "abc", stage: "other", createdAt: 1, payload: "keep" })
    const deps = mockDeps({
      read: async () => `${serializeRecord(old)}\n${serializeRecord(other)}\n`,
      writeFile: vi.fn(async () => {}),
    })
    let written = ""
    const spy = { ...deps, writeFile: async (_p: string, c: string) => { written = c } }
    const fresh = rec({ digest: "abc", stage: "gen", createdAt: 2, payload: "new" })
    const n = await saveJournalEntry(spy, projectId, fresh)
    expect(n).toBe(2)
    const parsed = parseJournalLines(written)
    const genRecs = parsed.filter((r) => r.stage === "gen")
    expect(genRecs).toHaveLength(1)
    expect(genRecs[0]!.payload).toBe("new")
    expect(parsed.some((r) => r.stage === "other")).toBe(true)
  })

  it("不同 digest → 各自独立文件路径", () => {
    expect(journalFilePath("C:/proj", "a")).toContain("/a.jsonl")
    expect(journalFilePath("C:/proj", "b")).toContain("/b.jsonl")
  })
})

// ---- resolveStageOutput（崩溃后命中跳过 LLM） ---- 

describe("resolveStageOutput", () => {
  const projectId = "C:/proj"

  it("命中缓存则不调用 producer（跳过 LLM 重调用）", async () => {
    const record = rec({ digest: "abc", stage: "gen", payload: { done: true }, expiresAt: NOW + 1000 })
    const deps = mockDeps({
      read: async () => serializeRecord(record) + "\n",
      writeFile: vi.fn(async () => {}),
    })
    const producer = vi.fn(async () => ({ shouldNotRun: true }))
    const res = await resolveStageOutput(deps, projectId, "abc", "gen", producer as never, NOW)
    expect(res.hit).toBe(true)
    expect(producer).not.toHaveBeenCalled() // 未重调 LLM
  })

  it("未命中则调用 producer 并落盘，返回 hit=false", async () => {
    const deps = mockDeps({
      read: async () => "",
      writeFile: vi.fn(async () => {}),
    })
    const producer = vi.fn(async () => ({ fresh: 1 }))
    const res = await resolveStageOutput(deps, projectId, "abc", "gen", producer, NOW)
    expect(res.hit).toBe(false)
    expect(producer).toHaveBeenCalledTimes(1)
    expect(res.record!.payload).toEqual({ fresh: 1 })
  })

  it("未命中但命运：TTL 过期后同一 digest 再次 resolve → 命中（弹崩溃后跳过 LLM）", async () => {
    const expired = rec({ digest: "abc", stage: "gen", expiresAt: NOW - 1, payload: "stale" })
    const deps = mockDeps({
      read: async () => serializeRecord(expired) + "\n",
      writeFile: vi.fn(async () => {}),
    })
    const count = { n: 0 }
    const res = await resolveStageOutput(deps, projectId, "abc", "gen", async () => ({ n: ++count.n }), NOW)
    expect(res.hit).toBe(false) // 旧记录已过期 → 重生产
    expect(res.record!.payload).toEqual({ n: 1 })
  })
})

describe("defaultStageJournalDeps", () => {
  it("read 失败返回空串", async () => {
    readFileMock.mockRejectedValue(new Error("boom"))
    const deps = defaultStageJournalDeps()
    expect(await deps.read("x")).toBe("")
    expect(await deps.read("y")).toBe("")
  })

  it("read 返回真实内容", async () => {
    readFileMock.mockResolvedValue("line")
    expect(await defaultStageJournalDeps().read("x")).toBe("line")
  })

  it("writeFile 建目录后原子写", async () => {
    const deps = defaultStageJournalDeps()
    await deps.writeFile("C:/proj/.novel/journal/a.jsonl", "{}")
    expect(createDirectoryMock).toHaveBeenCalledWith("C:/proj/.novel/journal")
    expect(writeFileAtomicMock).toHaveBeenCalledWith("C:/proj/.novel/journal/a.jsonl", "{}")
  })

  it("createDirectory 透传", async () => {
    await defaultStageJournalDeps().createDirectory("d")
    expect(createDirectoryMock).toHaveBeenCalledWith("d")
  })
})

describe("buildStageJournalRuntime（F10-2 双调用点收敛 helper）", () => {
  beforeEach(() => {
    setJournalTtlMs(null) // 复位全局覆写，避免污染其它用例
  })

  it("开（默认/undefined）→ 运行时体：projectId 透传 + 真实 deps + TTL 显式快照", () => {
    for (const enabled of [undefined, true] as const) {
      const runtime = buildStageJournalRuntime("C:/proj", enabled)
      expect(runtime).toBeDefined()
      expect(runtime!.projectId).toBe("C:/proj")
      expect(typeof runtime!.deps.read).toBe("function")
      expect(typeof runtime!.deps.writeFile).toBe("function")
      expect(runtime!.ttlMs).toBe(JOURNAL_TTL_MS)
    }
  })

  it("关（false）→ undefined（调用方展开为空，直调 LLM）", () => {
    expect(buildStageJournalRuntime("C:/proj", false)).toBeUndefined()
  })

  it("TTL 显式快照：全局覆写在装配时点生效（生成链全程同 TTL 判定）", () => {
    setJournalTtlMs(123_456)
    const runtime = buildStageJournalRuntime("C:/proj", undefined)
    expect(runtime!.ttlMs).toBe(123_456)
    setJournalTtlMs(null)
  })

  it("F11-2：per-project 显式 TTL wins（不受装配后全局覆写影响）", () => {
    setJournalTtlMs(111_111) // 全局先写一个残留值
    const runtime = buildStageJournalRuntime("C:/proj", undefined, 222_222)
    expect(runtime!.ttlMs).toBe(222_222) // 显式 wins
    setJournalTtlMs(333_333) // 装配后全局再写 → 已快照运行时体不受影响
    expect(runtime!.ttlMs).toBe(222_222)
    setJournalTtlMs(null)
  })

  it("F11-2：显式 TTL 非法值（0/负数/NaN）→ 回退全局链", () => {
    setJournalTtlMs(123_456)
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY] as const) {
      expect(buildStageJournalRuntime("C:/proj", undefined, bad)!.ttlMs).toBe(123_456)
    }
    setJournalTtlMs(null)
  })
})

describe("TTL wiring（safe config surface）", () => {
  beforeEach(() => {
    setJournalTtlMs(null) // 复位全局覆写，避免污染其它用例
  })

  it("默认未覆写时回退 JOURNAL_TTL_MS（零差异）", () => {
    expect(effectiveJournalTtlMs()).toBe(JOURNAL_TTL_MS)
  })

  it("setJournalTtlMs 覆写后 buildStageRecord/resolveStageOutput 默认读取新值", async () => {
    setJournalTtlMs(99_999)
    expect(effectiveJournalTtlMs()).toBe(99_999)
    const r = buildStageRecord("d", "gen", {}, NOW)
    expect(r.ttlMs).toBe(99_999)
    expect(r.expiresAt).toBe(NOW + 99_999)
    const deps = mockDeps({ read: async () => "", writeFile: vi.fn(async () => {}) })
    const res = await resolveStageOutput(deps, "C:/proj", "abc", "gen", async () => ({}), NOW)
    expect(res.record!.ttlMs).toBe(99_999)
  })

  it("setJournalTtlMs(null) 恢复默认", () => {
    setJournalTtlMs(1)
    setJournalTtlMs(null)
    expect(effectiveJournalTtlMs()).toBe(JOURNAL_TTL_MS)
  })

  it("F12：setJournalTtlMs 非法值（0/负数/NaN/Infinity）→ 视为缺席回退默认（与 per-project 链同谓词）", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY] as const) {
      setJournalTtlMs(123_456) // 先写合法值，证明非法写不污染
      setJournalTtlMs(bad)
      expect(effectiveJournalTtlMs()).toBe(JOURNAL_TTL_MS)
    }
    setJournalTtlMs(null)
  })

  it("F12：sanitizeJournalTtlMs 真源谓词（有限正数透传，其余 undefined）", () => {
    expect(sanitizeJournalTtlMs(5_000)).toBe(5_000)
    for (const bad of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "x", {}] as const) {
      expect(sanitizeJournalTtlMs(bad)).toBeUndefined()
    }
  })

  it("F12：buildStageRecord/resolveStageOutput 缺席 TTL 体内解析（与旧默认参逐值一致）", async () => {
    setJournalTtlMs(77_777)
    const r = buildStageRecord("d", "gen", {}, NOW) // 缺席 → 体内 effectiveJournalTtlMs()
    expect(r.ttlMs).toBe(77_777)
    expect(r.expiresAt).toBe(NOW + 77_777)
    const deps = mockDeps({ read: async () => "", writeFile: vi.fn(async () => {}) })
    const res = await resolveStageOutput(deps, "C:/proj", "abc", "gen", async () => ({}), NOW)
    expect(res.record!.ttlMs).toBe(77_777)
    setJournalTtlMs(null)
  })
})
describe("listResumeCandidates（R2 恢复候选可见化）", () => {
  const F = (digest: string) => `C:/proj/.novel/journal/${digest}.jsonl`
  it("多digest多stage取最新未过期，按createdAt倒序", async () => {
    const r1 = rec({ digest: "d1", stage: "gen", createdAt: NOW - 10 })
    const r1old = rec({ digest: "d1", stage: "gen", createdAt: NOW - 100 })
    const r2 = rec({ digest: "d2", stage: "revise", createdAt: NOW - 5 })
    const deps = {
      listDigests: async () => ["d1", "d2"],
      read: async (f: string) => {
        if (f === F("d1")) return [r1old, r1].map((r) => JSON.stringify(r)).join("\n")
        if (f === F("d2")) return JSON.stringify(r2)
        return ""
      },
    }
    const out = await listResumeCandidates(deps, "C:/proj", NOW)
    expect(out.map((c) => c.digest + ":" + c.stage)).toEqual(["d2:revise", "d1:gen"])
  })
  it("过期/坏行/缺文件跳过；listDigests抛错回空", async () => {
    const expired = rec({ digest: "dx", createdAt: NOW - 10, expiresAt: NOW - 1 })
    const deps = {
      listDigests: async () => ["dx", "missing"],
      read: async (f: string) => {
        if (f.includes("missing")) throw new Error("ENOENT")
        return "not-json\n" + JSON.stringify(expired)
      },
    }
    expect(await listResumeCandidates(deps, "C:/proj", NOW)).toEqual([])
    expect(await listResumeCandidates({ listDigests: async () => { throw new Error("x") }, read: async () => "" }, "P", NOW)).toEqual([])
  })
})

describe("listResumeCandidates：文件内混入他人 digest", () => {
  it("d1 的日志文件里混入 d2 的记录 → 该记录被跳过，只出 d1 自身条目", async () => {
    const mine = rec({ digest: "d1", stage: "gen", createdAt: NOW - 5 })
    const foreign = rec({ digest: "d2", stage: "revise", createdAt: NOW - 1 })
    const deps = {
      listDigests: async () => ["d1"],
      read: async () => [mine, foreign].map((r) => JSON.stringify(r)).join("\n"),
    }
    const out = await listResumeCandidates(deps, "C:/proj", NOW)
    expect(out.map((c) => c.digest)).toEqual(["d1"])
  })
})

describe("MOD-15: stage-output-journal CAS revision & lease guard", () => {
  it("saveJournalEntry enforces monotonic CAS revision and rejects stale writers", async () => {
    let stored = ""
    const deps = mockDeps({
      read: async () => stored,
      writeFile: async (_path, content) => {
        stored = content
      },
    })
    await saveJournalEntry(deps, "C:/proj", rec({ payload: { step: 1 } }), { expectedRevision: 0 })
    const rev1 = parseJournalLines(stored)[0]!.casRevision
    expect(rev1).toBe(1)

    await saveJournalEntry(deps, "C:/proj", rec({ payload: { step: 2 } }), { expectedRevision: 1 })
    expect(parseJournalLines(stored)[0]!.casRevision).toBe(2)

    await expect(
      saveJournalEntry(deps, "C:/proj", rec({ payload: { step: "stale" } }), { expectedRevision: 1 }),
    ).rejects.toThrow(CasConflictError)
    expect(parseJournalLines(stored)[0]!.payload).toEqual({ step: 2 })
  })

  it("saveJournalEntry and resolveStageOutput reject expired leaseToken", async () => {
    const reg = createLeaseRegistry()
    const expiredLease = reg.acquire({ scope: "proj", holder: "w1", now: NOW - 1000, ttlMs: 100 })
    const deps = mockDeps({ read: async () => "", writeFile: vi.fn(async () => {}) })

    await expect(
      saveJournalEntry(deps, "C:/proj", rec(), { leaseToken: expiredLease, now: NOW }),
    ).rejects.toThrow(LeaseConflictError)

    await expect(
      resolveStageOutput(deps, "C:/proj", "abc", "gen", async () => ({ ok: true }), NOW, 1000, {
        leaseToken: expiredLease,
        now: NOW,
      }),
    ).rejects.toThrow(LeaseConflictError)
  })
})
