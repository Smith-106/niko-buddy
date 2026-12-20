/**
 * E-04 (run-execute-1, 双库架构蓝图 EPIC-04) — 审计三口诀接线 spec。
 *
 * 覆盖: checkConsistency 纯函数 (PASS/BLOCK 边界) / appendAuditFindings JSONL
 * sink (schema + severity 三级 + 幂等去重) / runAuditTriadPreflight (BLOCK →
 * error 结果; 无 critical → 空; 审计异常 → 显式「审计未完成」warning) /
 * gate 键回归 (三口诀 type 经 toConsistencyReviewResult 归一后归 consistency gate)。
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(async (_p: string): Promise<string> => { throw new Error("ENOENT") }),
  writeFileAtomic: vi.fn(async (_p: string, _c: string) => {}),
  createDirectory: vi.fn(async (_p: string) => {}),
  fileExists: vi.fn(async (_p: string) => false),
  listDirectory: vi.fn(async (_p: string): Promise<Array<{ name: string; path: string; is_dir: boolean }>> => []),
  deleteFile: vi.fn(async (_p: string) => {}),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: (...args: [string]) => fsMocks.readFile(...args),
      writeFileAtomic: (...args: [string, string]) => fsMocks.writeFileAtomic(...args),
      createDirectory: (...args: [string]) => fsMocks.createDirectory(...args),
      fileExists: (...args: [string]) => fsMocks.fileExists(...args),
      listDirectory: (...args: [string]) => fsMocks.listDirectory(...args),
      deleteFile: (...args: [string]) => fsMocks.deleteFile(...args),
    
  }
})

import {
  checkConsistency,
  appendAuditFindings,
  runAuditTriadPreflight,
  resolveReviewGateKey,
} from "./review-adapter"
import { sortArchiveFiles, splitJsonlLines, verifyAuditHashChain } from "../jsonl-rotation"
import { toConsistencyReviewResult } from "./deterministic-continuity-engine"
import type { ContinuityFinding } from "./deterministic-continuity-engine"

function finding(overrides: Partial<ContinuityFinding> = {}): ContinuityFinding {
  return {
    type: "knowledge_boundary",
    subtype: "consistency_mechanical",
    severity: "critical",
    ref: "character:甲",
    message: "测试 finding",
    chapter: 5,
    evidence: "doesNotKnow:密道位置",
    ...overrides,
  } as ContinuityFinding
}

const auditMock = vi.hoisted(() => ({ forceCritical: false }))

vi.mock("../memory/process-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/process-library")>()
  return {
    ...actual,
    auditChapter: async (...args: Parameters<typeof actual.auditChapter>) => {
      const report = await actual.auditChapter(...args)
      if (!auditMock.forceCritical) return report
      return {
        ...report,
        findings: [
          ...report.findings,
          {
            type: "knowledge_boundary",
            subtype: "consistency_mechanical",
            severity: "critical",
            ref: "character:甲",
            message: "预检 BLOCK",
            chapter: 5,
            evidence: "doesNotKnow:密道位置",
          },
        ],
      }
    },
  }
})

describe("E-04 checkConsistency（PASS/BLOCK 边界）", () => {
  it("无 critical → PASS", () => {
    expect(checkConsistency([finding({ severity: "warning" }), finding({ severity: "info" })])).toEqual({
      decision: "PASS",
      critical: [],
    })
  })

  it("存在 critical + consistency_mechanical → BLOCK 且返回 critical 清单", () => {
    const f = finding()
    const gate = checkConsistency([finding({ severity: "warning" }), f])
    expect(gate.decision).toBe("BLOCK")
    expect(gate.critical).toEqual([f])
  })

  it("critical 但 subtype=data_gap → 不 BLOCK（IC-02 不静默降级但也不阻断）", () => {
    const gate = checkConsistency([finding({ subtype: "data_gap", severity: "info" })])
    expect(gate.decision).toBe("PASS")
  })

  it("纯函数幂等：同输入重算同结论（可逆性：无持久 BLOCK 状态）", () => {
    const findings = [finding()]
    expect(checkConsistency(findings)).toEqual(checkConsistency(findings))
  })
})

describe("E-04 appendAuditFindings（JSONL sink）", () => {
  beforeEach(() => {
    fsMocks.readFile.mockClear()
    fsMocks.writeFileAtomic.mockClear()
    fsMocks.createDirectory.mockClear()
    fsMocks.fileExists.mockClear()
  })

  it("落盘行含四字段 MUST + severity 三级校验；空 findings 不写", async () => {
    await appendAuditFindings("/P", [])
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    await appendAuditFindings("/P", [finding()])
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const [path, contents] = fsMocks.writeFileAtomic.mock.calls[0] as [string, string]
    expect(path).toBe("/P/.novel/audit-findings.jsonl")
    const line = JSON.parse(contents.trim().split("\n")[0])
    expect(line.type).toBe("knowledge_boundary")
    expect(line.severity).toBe("critical")
    expect(line.chapter).toBe(5)
    expect(line.evidence).toBe("doesNotKnow:密道位置")
    expect(line.ref).toBe("character:甲")
  })

  it("幂等：同 finding 重跑不重复追加（重审计字节级可复现）", async () => {
    await appendAuditFindings("/P", [finding()])
    const [, contents] = fsMocks.writeFileAtomic.mock.calls[0] as [string, string]
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.readFile.mockResolvedValue(contents)
    fsMocks.writeFileAtomic.mockClear()
    await appendAuditFindings("/P", [finding()])
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("sink 失败降级：写异常仅 log warn 不抛出（观测层失败不阻断审计门）", async () => {
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    await expect(appendAuditFindings("/P", [finding()])).resolves.toBeUndefined()
  })

  it("有界轮转：超阈归档旧切片至 .novel/archive，并保持跨归档与活跃文件的 prevHash->entryHash 连续", async () => {
    const disk = new Map<string, string>()
    fsMocks.fileExists.mockReset()
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset()
    fsMocks.listDirectory.mockReset()
    fsMocks.deleteFile.mockReset()
    fsMocks.fileExists.mockImplementation(async (p: string) => disk.has(p))
    fsMocks.readFile.mockImplementation(async (p: string) => {
      const val = disk.get(p)
      if (val === undefined) throw new Error(`ENOENT: ${p}`)
      return val
    })
    fsMocks.writeFileAtomic.mockImplementation(async (p: string, c: string) => {
      disk.set(p, c)
    })
    fsMocks.listDirectory.mockImplementation(async (dirPath: string) => {
      const prefix = `${dirPath.replace(/\/+$/, "")}/`
      return [...disk.keys()]
        .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map((k) => ({ name: k.slice(prefix.length), path: k, is_dir: false }))
    })
    fsMocks.deleteFile.mockImplementation(async (p: string) => {
      disk.delete(p)
    })

    const opts = { maxLines: 3, retainLines: 1, maxArchives: 4 }
    await appendAuditFindings("/P", [finding({ chapter: 1 }), finding({ chapter: 2 })], opts)
    await appendAuditFindings("/P", [finding({ chapter: 3 }), finding({ chapter: 4 })], opts)
    await appendAuditFindings("/P", [finding({ chapter: 5 }), finding({ chapter: 6 }), finding({ chapter: 7 })], opts)

    const archives = sortArchiveFiles(
      await fsMocks.listDirectory("/P/.novel/archive"),
      "/P/.novel/archive",
      "audit-findings",
    )
    expect(archives.length).toBeGreaterThanOrEqual(2)
    const activeLines = splitJsonlLines(disk.get("/P/.novel/audit-findings.jsonl") ?? "")
    expect(activeLines.length).toBe(1)

    const allLines = [
      ...archives.flatMap((a) => splitJsonlLines(disk.get(a.path) ?? "")),
      ...activeLines,
    ]
    expect(allLines).toHaveLength(7)
    const chain = await verifyAuditHashChain(allLines)
    expect(chain.valid).toBe(true)
    expect(chain.verifiedCount).toBe(7)
  })

  it("并发调用 appendAuditFindings 时通过项目锁串行化写入且不破坏哈希链", async () => {
    const disk = new Map<string, string>()
    fsMocks.fileExists.mockReset()
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset()
    fsMocks.listDirectory.mockReset()
    fsMocks.deleteFile.mockReset()
    fsMocks.fileExists.mockImplementation(async (p: string) => disk.has(p))
    fsMocks.readFile.mockImplementation(async (p: string) => {
      const val = disk.get(p)
      if (val === undefined) throw new Error(`ENOENT: ${p}`)
      return val
    })
    fsMocks.writeFileAtomic.mockImplementation(async (p: string, c: string) => {
      disk.set(p, c)
    })
    fsMocks.listDirectory.mockImplementation(async (dirPath: string) => {
      const prefix = `${dirPath.replace(/\/+$/, "")}/`
      return [...disk.keys()]
        .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map((k) => ({ name: k.slice(prefix.length), path: k, is_dir: false }))
    })
    fsMocks.deleteFile.mockImplementation(async (p: string) => {
      disk.delete(p)
    })

    await Promise.all([
      appendAuditFindings("/P", [finding({ chapter: 1 })]),
      appendAuditFindings("/P", [finding({ chapter: 2 })]),
      appendAuditFindings("/P", [finding({ chapter: 3 })]),
    ])

    const activeLines = splitJsonlLines(disk.get("/P/.novel/audit-findings.jsonl") ?? "")
    expect(activeLines).toHaveLength(3)
    const chain = await verifyAuditHashChain(activeLines)
    expect(chain.valid).toBe(true)
    expect(chain.verifiedCount).toBe(3)
  })

  it("DEF-W2-019: 非 ENOENT 读错误或末行损坏时中止写入，绝不覆写 .novel/audit-findings.jsonl", async () => {
    fsMocks.fileExists.mockReset()
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset()

    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(appendAuditFindings("/P", [finding()])).resolves.toBeUndefined()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    fsMocks.readFile.mockResolvedValueOnce("{corrupt-last-line\n")
    await expect(appendAuditFindings("/P", [finding()])).resolves.toBeUndefined()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    fsMocks.readFile.mockResolvedValueOnce(`${JSON.stringify({ type: "knowledge_boundary", severity: "critical", chapter: 1 })}\n`)
    await expect(appendAuditFindings("/P", [finding()])).resolves.toBeUndefined()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })
})

describe("E-04 runAuditTriadPreflight（审查侧接线）", () => {
  beforeEach(() => {
    fsMocks.readFile.mockClear()
    fsMocks.writeFileAtomic.mockClear()
    fsMocks.createDirectory.mockClear()
    fsMocks.fileExists.mockClear()
    fsMocks.readFile.mockImplementation(async () => { throw new Error("ENOENT") })
    fsMocks.fileExists.mockImplementation(async () => false)
  })

  it("无 critical → 返回空（warning/info 不阻断）", async () => {
    const results = await runAuditTriadPreflight("/P", 5, { chapterText: "甲在集市闲逛。" })
    expect(results).toEqual([])
  })

  it("审计异常 → 显式「审计未完成」warning（不伪装 PASS）", async () => {
    fsMocks.readFile.mockImplementation(async () => { throw new Error("corrupt store") })
    const results = await runAuditTriadPreflight("/P", 5, { chapterText: "甲在集市闲逛。" })
    expect(results).toHaveLength(1)
    expect(results[0].severity).toBe("warning")
    expect(results[0].message).toContain("审计未完成")
  })

  it("存在 critical（consistency_mechanical）→ 预检 BLOCK 并回传一致性结果", async () => {
    auditMock.forceCritical = true
    try {
      const results = await runAuditTriadPreflight("/P", 5, { chapterText: "甲在集市闲逛。" })
      expect(results).toHaveLength(1)
      expect(results[0].type).toBe("consistency_mechanical")
      expect(results[0].severity).toBe("error")
      expect(results[0].message).toBe("预检 BLOCK")
    } finally {
      auditMock.forceCritical = false
    }
  })

  it("chapterNumber 缺失 → 空（不阻断）", async () => {
    const results = await runAuditTriadPreflight("/P", 0)
    expect(results).toEqual([])
  })
})

describe("E-04 gate 键回归（三口诀 type 归一后归 consistency gate P0）", () => {
  it("knowledge_boundary / lost_item / unresolved_foreshadowing 经 toConsistencyReviewResult → consistency", () => {
    const types: ContinuityFinding["type"][] = [
      "knowledge_boundary",
      "lost_item",
      "unresolved_foreshadowing",
    ]
    for (const type of types) {
      const results = toConsistencyReviewResult([finding({ type })])
      expect(results[0].type).toBe("consistency_mechanical")
      expect(resolveReviewGateKey(results[0].type)).toBe("consistency")
    }
  })

  it("原生 lost_item / unresolved_foreshadowing 不进 gate 链路（注册表陷阱回归）", () => {
    // 原生 type 若直接进 resolveReviewGateKey 会保守落 quality (P2) — 这正是
    // E-04 必须经 toConsistencyReviewResult 归一的原因 (N-3 注册表陷阱)。
    expect(resolveReviewGateKey("lost_item")).toBe("quality")
    expect(resolveReviewGateKey("unresolved_foreshadowing")).toBe("quality")
    expect(resolveReviewGateKey("knowledge_boundary")).toBe("consistency")
  })
})
