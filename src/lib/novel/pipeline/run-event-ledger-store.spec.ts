/**
 * run-event-ledger-store.spec — 波2-A EB-4 账本持久化测试（内存 fake deps）。
 * 覆盖：缺失文件 → 空账本 / append 往返相等 / seq 严格单调 / eventId 缺省
 * 派生唯一 / 损坏行 fail-loud 含行号 / 空行容忍 / store 落盘后门事件覆盖率。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { checkGateEventCoverage, recordGateRunEvents } from "./run-event-ledger"

const fsHoisted = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(async () => {
    throw new Error("ENOENT")
  }),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(async () => {}),
  createDirectory: vi.fn<(dir: string) => Promise<void>>(async () => {}),
}))
const { readFile: fsReadFile, writeFileAtomic: fsWriteFileAtomic, createDirectory: fsCreateDirectory } = fsHoisted
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsHoisted.readFile,
    writeFileAtomic: fsHoisted.writeFileAtomic,
    createDirectory: fsHoisted.createDirectory,
  }
})
import {
  RUN_EVENTS_FILENAME,
  appendRunEventToStore,
  appendRunEventsToStore,
  createFsRunEventLedgerStoreDeps,
  loadRunEventLedgerStore,
  runEventsPath,
  type RunEventAppendInput,
  type RunEventLedgerStoreDeps,
} from "./run-event-ledger-store"

/** 内存 fake deps：Map 存文件；appendText = 读改写（与生产语义一致）。 */
function memoryDeps(): { deps: RunEventLedgerStoreDeps; files: Map<string, string> } {
  const files = new Map<string, string>()
  return {
    files,
    deps: {
      readText: async (path) => files.get(path) ?? null,
      appendText: async (path, text) => {
        files.set(path, (files.get(path) ?? "") + text)
      },
    },
  }
}

const PP = "C:/proj/demo"
const TS = "2026-09-16T00:00:00.000Z"

describe("runEventsPath（路径契约）", () => {
  it("恒为 {projectPath}/.novel/run-events.jsonl", () => {
    expect(runEventsPath("C:/proj")).toBe(`C:/proj/.novel/${RUN_EVENTS_FILENAME}`)
    expect(RUN_EVENTS_FILENAME).toBe("run-events.jsonl")
  })
})

describe("loadRunEventLedgerStore（重建）", () => {
  it("文件缺失 → 空账本", async () => {
    const { deps } = memoryDeps()
    const ledger = await loadRunEventLedgerStore(deps, PP)
    expect(ledger.events).toHaveLength(0)
    expect(ledger.schemaVersion).toBe("run-event-ledger/1.0")
  })

  it("append 后 load 往返相等（seq 单调 + payload 保真）", async () => {
    const { deps } = memoryDeps()
    const first = await appendRunEventToStore(deps, PP, {
      eventId: "gate-run:0:consistency",
      ts: TS,
      kind: "gate-run",
      actor: "system",
      payload: { gate: "consistency", status: "fail" },
    })
    const second = await appendRunEventToStore(deps, PP, {
      eventId: "retrieval:1",
      ts: TS,
      kind: "retrieval",
      actor: "writer",
      modelId: "model-a",
    })
    expect(first.events).toHaveLength(1)
    expect(second.events).toHaveLength(2)
    const reloaded = await loadRunEventLedgerStore(deps, PP)
    expect(reloaded.events).toEqual(second.events)
    expect(second.events[0]?.seq).toBe(0)
    expect(second.events[1]?.seq).toBe(1)
  })

  it("eventId 缺省确定性派生 ${kind}:${seq} 且唯一；显式 eventId 保留", async () => {
    const { deps } = memoryDeps()
    const a = await appendRunEventToStore(deps, PP, { ts: TS, kind: "generate", actor: "writer" })
    const b = await appendRunEventToStore(deps, PP, { ts: TS, kind: "generate", actor: "writer" })
    expect(a.events[0]?.eventId).toBe("generate:0")
    expect(b.events[1]?.eventId).toBe("generate:1")
    const c = await appendRunEventToStore(deps, PP, { ts: TS, kind: "error", actor: "system", eventId: "custom-1" })
    expect(c.events[2]?.eventId).toBe("custom-1")
  })

  it("非法 JSON 行 → fail-loud 含行号（不静默丢事件）", async () => {
    const { deps, files } = memoryDeps()
    files.set(runEventsPath(PP), '{"seq":0,"eventId":"e0","ts":"t","kind":"stage","actor":"system"}\n{broken\n')
    await expect(loadRunEventLedgerStore(deps, PP)).rejects.toThrow(/第 2 行非法 JSON/)
  })

  it("schema 违反行 → fail-loud 含行号（seq 断裂等契约违反）", async () => {
    const { deps, files } = memoryDeps()
    files.set(
      runEventsPath(PP),
      '{"seq":0,"eventId":"e0","ts":"t","kind":"stage","actor":"system"}\n' +
        '{"seq":0,"eventId":"e1","ts":"t","kind":"stage","actor":"system"}\n',
    )
    await expect(loadRunEventLedgerStore(deps, PP)).rejects.toThrow(/第 2 行契约违反/)
  })

  it("空行容忍（尾部换行 / 中间空行均跳过）", async () => {
    const { deps, files } = memoryDeps()
    files.set(
      runEventsPath(PP),
      '\n{"seq":0,"eventId":"e0","ts":"t","kind":"stage","actor":"system"}\n\n',
    )
    const ledger = await loadRunEventLedgerStore(deps, PP)
    expect(ledger.events).toHaveLength(1)
  })
})

describe("appendRunEventsToStore（批量）", () => {
  it("批量 seq 连续 + 单行落盘 + recordGateRunEvents 覆盖率 1", async () => {
    const { deps } = memoryDeps()
    // 先内存构建一次门控运行事件（含 skipped——短路也是可审计事件）
    const outcomes = [
      { gate: "consistency" as const, status: "fail" as const, findingsCount: 1, escalatedCount: 0, score: null },
      { gate: "anti_ai" as const, status: "skipped" as const, findingsCount: 0, escalatedCount: 0, score: null },
      { gate: "quality" as const, status: "skipped" as const, findingsCount: 0, escalatedCount: 0, score: null },
    ]
    const recorded = recordGateRunEvents(
      await Promise.resolve(loadRunEventLedgerStore(deps, PP)),
      outcomes,
      { ts: TS, replayId: "replay-1", evidenceRefs: ["finding:world-hard:ws-a:0"] },
    )
    const stored = await appendRunEventsToStore(deps, PP, recorded.events)
    expect(stored.events).toHaveLength(3)
    const reloaded = await loadRunEventLedgerStore(deps, PP)
    expect(reloaded.events.map((e) => e.eventId)).toEqual([
      "gate-run:0:consistency",
      "gate-run:1:anti_ai",
      "gate-run:2:quality",
    ])
    const coverage = checkGateEventCoverage(outcomes, reloaded)
    expect(coverage.rate).toBe(1)
    expect(coverage.uncoveredGates).toHaveLength(0)
  })
})

describe("createFsRunEventLedgerStoreDeps（默认 deps 结构守卫）", () => {
  it("readText 缺文件 → null（不抛）；appendText 恒定义（结构面）", async () => {
    const deps = createFsRunEventLedgerStoreDeps()
    expect(typeof deps.appendText).toBe("function")
    // Tauri 环境外 readFile invoke 不可用 → 缺文件语义分支返回 null
    const missing = await deps.readText("C:/definitely/not/exist.jsonl")
    expect(missing).toBeNull()
  })
})
describe("并发写入回归（grok-4.7 BLOCK 修）：锁内分配 seq/eventId", () => {
  it("两方并发 appendRunEventsToStore（生产锁内路径）→ 账本 load 成功且 seq/eventId 唯一", async () => {
    // 模拟生产 deps：appendTextLocked 内串行化（等价 withProjectLock），
    // 并刻意让「锁外读取」看到陈旧长度，复现原缺陷的触发条件。
    let file = ""
    let lock: Promise<void> = Promise.resolve()
    const withLock = async <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = lock.then(fn, fn)
      lock = run.then(() => undefined, () => undefined)
      return run
    }
    const deps: RunEventLedgerStoreDeps = {
      readText: async () => file,
      appendText: async (_path, text) => {
        await withLock(async () => {
          file += text
        })
      },
      ensureDir: async () => {},
      appendTextLocked: async (_path, buildChunk) => {
        await withLock(async () => {
          file += buildChunk(file)
        })
      },
    }
    const event = (gate: string) => ({
      ts: "2026-10-18T00:00:00.000Z",
      kind: "gate-run" as const,
      actor: "system" as const,
      payload: { gate, status: "pass" as const },
    })
    await Promise.all([
      appendRunEventsToStore(deps, "/p", [event("consistency")]),
      appendRunEventsToStore(deps, "/p", [event("anti_ai")]),
    ])
    const ledger = await loadRunEventLedgerStore(deps, "/p")
    expect(ledger.events).toHaveLength(2)
    expect(new Set(ledger.events.map((e) => e.seq)).size).toBe(2)
    expect(new Set(ledger.events.map((e) => e.eventId)).size).toBe(2)
    expect(ledger.events.map((e) => e.seq)).toEqual([0, 1])
  })
})

describe("createFsRunEventLedgerStoreDeps（生产 Tauri deps）", () => {
  beforeEach(() => {
    vi.mocked(fsReadFile).mockReset()
    vi.mocked(fsWriteFileAtomic).mockReset()
    vi.mocked(fsCreateDirectory).mockReset()
  })

  function validEvent(ts: string, kind: "generate" | "gate-run" = "generate"): RunEventAppendInput {
    return kind === "generate"
      ? { ts, kind, actor: "writer" }
      : { ts, kind, actor: "system", payload: { gate: "consistency", status: "fail" } };
  }

  it("readText 读到内容原样返回；缺失文件（抛错）→ null", async () => {
    vi.mocked(fsReadFile).mockResolvedValueOnce("line1\n")
    const deps = createFsRunEventLedgerStoreDeps()
    await expect(deps.readText("p")).resolves.toBe("line1\n")
    vi.mocked(fsReadFile).mockRejectedValueOnce(new Error("ENOENT"))
    await expect(deps.readText("missing")).resolves.toBeNull()
  })

  it("appendText 缺失文件时建目录后写全量；已存在时读改写追加", async () => {
    const written: string[] = []
    vi.mocked(fsReadFile).mockRejectedValue(new Error("ENOENT"))
    vi.mocked(fsWriteFileAtomic).mockImplementation(async (_p: string, c: string) => {
      written.push(c)
    })
    const deps = createFsRunEventLedgerStoreDeps()
    await deps.appendText("C:/proj/.novel/run-events.jsonl", "A\n")
    expect(fsCreateDirectory).not.toHaveBeenCalled()
    expect(written).toEqual(["A\n"])
    // appendText 自身不建目录（建目录是 persistAppend 职责），第二段直接追加语义由上层保证
    vi.mocked(fsReadFile).mockResolvedValue("A\n")
    await deps.appendText("C:/proj/.novel/run-events.jsonl", "B\n")
    expect(written).toEqual(["A\n", "A\nB\n"])
  })

  it("appendTextLocked 在锁内基于最新全文分配 seq（并发不重号）", async () => {
    let stored = ""
    vi.mocked(fsReadFile).mockImplementation(async () => stored)
    vi.mocked(fsWriteFileAtomic).mockImplementation(async (_p: string, c: string) => {
      stored = c
    })
    const deps = createFsRunEventLedgerStoreDeps()
    const first = await appendRunEventsToStore(deps, PP, [validEvent(TS)])
    expect(first.events[0]?.seq).toBe(0)
    const second = await appendRunEventsToStore(deps, PP, [validEvent(TS)])
    // 若锁外分配，两次都会拿到 seq=0 并在 load 时抛重复；锁内分配 → 1
    expect(second.events).toHaveLength(2)
    expect(second.events[1]?.seq).toBe(1)
    expect(second.events[1]?.eventId).toBe("generate:1")
  })

  it("appendTextLocked 缺失文件时从空全文起算 seq=0", async () => {
    let stored: string | null = null
    vi.mocked(fsReadFile).mockImplementation(async () => {
      if (stored === null) throw new Error("ENOENT")
      return stored
    })
    vi.mocked(fsWriteFileAtomic).mockImplementation(async (_p: string, c: string) => {
      stored = c
    })
    const deps = createFsRunEventLedgerStoreDeps()
    const ledger = await appendRunEventsToStore(deps, PP, [validEvent(TS)])
    expect(ledger.events[0]?.seq).toBe(0)
    expect(stored).toContain("generate:0")
  })

  it("ensureDir 缺席时 persistAppend 跳过建目录直接追加", async () => {
    const files = new Map<string, string>()
    const deps: RunEventLedgerStoreDeps = {
      readText: async (p) => files.get(p) ?? null,
      appendText: async (p, t) => {
        files.set(p, (files.get(p) ?? "") + t)
      },
    }
    const ledger = await appendRunEventToStore(deps, PP, validEvent(TS))
    expect(ledger.events).toHaveLength(1)
  })

  it("AUD-O06: 非 ENOENT 读错误 fail-loud，绝不静默清空既有账本", async () => {
    vi.mocked(fsReadFile).mockRejectedValue(new Error("EACCES: permission denied"))
    const deps = createFsRunEventLedgerStoreDeps()
    await expect(deps.readText("C:/proj/.novel/run-events.jsonl")).rejects.toThrow("EACCES")
    await expect(deps.appendText("C:/proj/.novel/run-events.jsonl", "A\n")).rejects.toThrow("EACCES")
    await expect(deps.appendTextLocked!("C:/proj/.novel/run-events.jsonl", () => "A\n")).rejects.toThrow("EACCES")
    expect(fsWriteFileAtomic).not.toHaveBeenCalled()
  })
})

describe("appendRunEventsToStore 非锁路径 eventId 缺省与空批量", () => {
  it("无 appendTextLocked 时批量缺省 eventId 按 kind:seq 派生", async () => {
    const { deps, files } = memoryDeps()
    const ledger = await appendRunEventsToStore(deps, PP, [
      { ts: TS, kind: "generate", actor: "writer" },
      { ts: TS, kind: "generate", actor: "writer" },
    ])
    expect(ledger.events.map((e) => e.eventId)).toEqual(["generate:0", "generate:1"])
    expect(files.get(runEventsPath(PP))?.split("\n").filter(Boolean)).toHaveLength(2)
  })

  it("空批量不落盘（chunk 为空跳过 persistAppend）", async () => {
    const { deps, files } = memoryDeps()
    const ledger = await appendRunEventsToStore(deps, PP, [])
    expect(ledger.events).toHaveLength(0)
    expect(files.has(runEventsPath(PP))).toBe(false)
  })

  it("锁路径无 ensureDir 时跳过建目录直接锁内追加", async () => {
    let stored = ""
    const deps: RunEventLedgerStoreDeps = {
      readText: async () => (stored.length === 0 ? null : stored),
      appendText: async (_p, t) => {
        stored += t
      },
      appendTextLocked: async (_p, build) => {
        stored += build(stored)
      },
    }
    const ledger = await appendRunEventsToStore(deps, PP, [
      { ts: TS, kind: "generate", actor: "writer" },
    ])
    expect(ledger.events[0]?.eventId).toBe("generate:0")
  })
})

describe("persistAppend 目录失败不假成功", () => {
  it("ensureDir 抛错 → append 整体抛错（观测层不得假成功）", async () => {
    const deps: RunEventLedgerStoreDeps = {
      readText: async () => null,
      appendText: async () => {},
      ensureDir: async () => {
        throw new Error("mkdir denied")
      },
    }
    await expect(
      appendRunEventToStore(deps, PP, { ts: TS, kind: "generate", actor: "writer" }),
    ).rejects.toThrow("mkdir denied")
  })
})

describe("TC-008: 账本解析基线缓存与外部篡改 fail-closed", () => {
  it("连续增量追加命中基线缓存，外部篡改损坏行仍 fail-closed 报错", async () => {
    const { deps, files } = memoryDeps()
    await appendRunEventToStore(deps, PP, { ts: TS, kind: "generate", actor: "writer" })
    const second = await appendRunEventToStore(deps, PP, { ts: TS, kind: "generate", actor: "writer" })
    expect(second.events.map((e) => e.seq)).toEqual([0, 1])

    // 模拟外部修改既有内容导致损坏，缓存不得掩盖损坏行
    const filePath = runEventsPath(PP)
    files.set(filePath, `${files.get(filePath) ?? ""}{broken-json\n`)
    await expect(loadRunEventLedgerStore(deps, PP)).rejects.toThrow()
  })

  it("#139.2: appendRunEventToStore 委托 appendRunEventsToStore 在锁内分配 seq，并发单条追加零撞号", async () => {
    const { deps, files } = memoryDeps()
    let lockChain = Promise.resolve()
    const lockedDeps = {
      ...deps,
      appendTextLocked: async (path: string, build: (existing: string) => string) => {
        const prev = lockChain
        let release!: () => void
        lockChain = new Promise<void>((resolve) => { release = resolve })
        await prev
        try {
          const existing = files.get(path) ?? ""
          await new Promise((r) => setTimeout(r, 5))
          const chunk = build(existing)
          files.set(path, existing + chunk)
        } finally {
          release()
        }
      },
    }
    await Promise.all([
      appendRunEventToStore(lockedDeps, PP, { ts: TS, kind: "generate", actor: "writer" }),
      appendRunEventToStore(lockedDeps, PP, { ts: TS, kind: "generate", actor: "writer" }),
      appendRunEventToStore(lockedDeps, PP, { ts: TS, kind: "accept", actor: "system" }),
    ])
    const loaded = await loadRunEventLedgerStore(lockedDeps, PP)
    expect(loaded.events.map((e) => e.seq)).toEqual([0, 1, 2])
    expect(new Set(loaded.events.map((e) => e.eventId)).size).toBe(3)
  })
})
