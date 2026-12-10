import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  readFile: (...args: unknown[]) => fsMocks.readFile(...args),
  writeFileAtomic: (...args: unknown[]) => fsMocks.writeFileAtomic(...args),
  createDirectory: (...args: unknown[]) => fsMocks.createDirectory(...args),
}))

import {
  buildMultiWayProjectionAudit,
  filterFactsByEvidenceSpan,
  formatEvidenceSpanRef,
  loadProjectionAuditLogs,
  locateEvidenceSpan,
  normalizeEvidenceSpan,
  persistProjectionAuditLog,
} from "./projection-audit"

beforeEach(() => {
  fsMocks.readFile.mockReset()
  fsMocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
  fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
})

describe("projection-audit（MOD-16 多路投影对账与 evidenceSpan）", () => {
  it("buildMultiWayProjectionAudit 覆盖 markdown / sqlite_canon / lancedb 定位与重试建议", () => {
    const okAudit = buildMultiWayProjectionAudit({
      projectPath: "/proj",
      timestamp: 1000,
      outcomes: [
        { digest: "d1", legacy: { ok: true }, canon: { ok: true } },
      ],
      lancedb: { ok: true, succeededCount: 1 },
    })
    expect(okAudit.consistent).toBe(true)
    expect(okAudit.failedBackends).toEqual([])
    expect(okAudit.backends.markdown.ok).toBe(true)
    expect(okAudit.backends.sqlite_canon.ok).toBe(true)
    expect(okAudit.backends.lancedb.ok).toBe(true)

    const partialFail = buildMultiWayProjectionAudit({
      projectPath: "/proj",
      timestamp: 2000,
      outcomes: [
        { digest: "d1", legacy: { ok: true }, canon: { ok: false, error: "sqlite locked" } },
      ],
      lancedb: { ok: false, error: "lancedb timeout", digests: ["d1"] },
    })
    expect(partialFail.consistent).toBe(false)
    expect(partialFail.failedBackends).toEqual(["sqlite_canon", "lancedb"])
    expect(partialFail.backends.sqlite_canon.retryAdvice).toContain("SQLite")
    expect(partialFail.backends.lancedb.retryAdvice).toContain("LanceDB")
    expect(partialFail.retryPlan).toHaveLength(2)
  })

  it("locateEvidenceSpan / normalizeEvidenceSpan / filterFactsByEvidenceSpan 精确定位段落偏移", () => {
    const chapterText = [
      "第一段：暴雨砸在瓦檐上。",
      "第二段：林渊从怀里取出青铜钥匙，对准石门暗锁。",
      "第三段：门后传来低沉的机括声。",
    ].join("\n")

    const span = locateEvidenceSpan(chapterText, "林渊从怀里取出青铜钥匙", 5)
    expect(span).not.toBeNull()
    expect(span?.chapterNumber).toBe(5)
    expect(span?.paragraphIndex).toBe(2)
    expect(chapterText.slice(span!.charStart, span!.charEnd)).toBe("林渊从怀里取出青铜钥匙")
    expect(formatEvidenceSpanRef(span!)).toBe(`ch5#p2[${span!.charStart}..${span!.charEnd}]`)

    const normalized = normalizeEvidenceSpan({
      chapter_number: 5,
      paragraph_index: 2,
      char_start: 10,
      char_end: 20,
      quote: "青铜钥匙",
    })
    expect(normalized).toEqual({
      chapterNumber: 5,
      paragraphIndex: 2,
      charStart: 10,
      charEnd: 20,
      quote: "青铜钥匙",
    })
    expect(normalizeEvidenceSpan({ chapterNumber: 0, paragraphIndex: 1, charStart: 0, charEnd: 1 })).toBeNull()
    // Low #4: 非 number / 浮点数不得被 Number(...) 隐式强转为合法整数
    expect(normalizeEvidenceSpan({ chapterNumber: 5, paragraphIndex: 1, charStart: null, charEnd: 5 })).toBeNull()
    expect(normalizeEvidenceSpan({ chapterNumber: 5, paragraphIndex: 1, char_start: null, char_end: 5 })).toBeNull()
    expect(normalizeEvidenceSpan({ chapterNumber: 5, paragraphIndex: 1, charStart: "", charEnd: 5 })).toBeNull()
    expect(normalizeEvidenceSpan({ chapterNumber: 5, paragraphIndex: 1, charStart: false, charEnd: 5 })).toBeNull()
    expect(normalizeEvidenceSpan({ chapterNumber: 5, paragraphIndex: 1, charStart: true, charEnd: 5 })).toBeNull()
    expect(normalizeEvidenceSpan({ chapterNumber: 5, paragraphIndex: 1, charStart: "0", charEnd: 5 })).toBeNull()
    expect(normalizeEvidenceSpan({ chapterNumber: 5, paragraphIndex: 1, charStart: 1.5, charEnd: 5 })).toBeNull()
    expect(normalizeEvidenceSpan({ chapterNumber: true, paragraphIndex: 1, charStart: 0, charEnd: 5 })).toBeNull()
    expect(normalizeEvidenceSpan({ chapterNumber: 5, paragraphIndex: "1", charStart: 0, charEnd: 5 })).toBeNull()

    const filtered = filterFactsByEvidenceSpan(
      [
        { id: "f1", evidenceSpan: span },
        { id: "f2", evidenceSpan: { chapterNumber: 6, paragraphIndex: 1, charStart: 0, charEnd: 5 } },
      ],
      { chapterNumber: 5, paragraphIndex: 2 },
    )
    expect(filtered.map((f) => f.id)).toEqual(["f1"])
  })

  it("persistProjectionAuditLog 与 loadProjectionAuditLogs 容错读回", async () => {
    const log = buildMultiWayProjectionAudit({
      projectPath: "/proj",
      timestamp: 3000,
      outcomes: [],
    })
    fsMocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    await persistProjectionAuditLog("/proj", log)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)

    fsMocks.readFile.mockResolvedValueOnce(`${JSON.stringify(log)}\n{bad-json}\n`)
    const loaded = await loadProjectionAuditLogs("/proj")
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.timestamp).toBe(3000)
  })

  it("DEF-W2-019: persistProjectionAuditLog 在非 ENOENT 读错误时 fail-closed 且并发写入由项目锁串行化", async () => {
    const log1 = buildMultiWayProjectionAudit({ projectPath: "/proj", timestamp: 4000, outcomes: [] })
    const log2 = buildMultiWayProjectionAudit({ projectPath: "/proj", timestamp: 5000, outcomes: [] })

    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(persistProjectionAuditLog("/proj", log1)).rejects.toThrow("EACCES")
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    let disk = ""
    fsMocks.readFile.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10))
      if (!disk) throw new Error("ENOENT")
      return disk
    })
    fsMocks.writeFileAtomic.mockImplementation(async (_p: string, content: string) => {
      disk = content
    })

    await Promise.all([
      persistProjectionAuditLog("/proj", log1),
      persistProjectionAuditLog("/proj", log2),
    ])

    const lines = disk.trim().split("\n").map((l) => JSON.parse(l) as { timestamp: number })
    expect(lines.map((l) => l.timestamp)).toEqual([4000, 5000])
  })
})
