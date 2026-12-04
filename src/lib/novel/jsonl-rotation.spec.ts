// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * jsonl-rotation.spec.ts — JSONL 有界轮转与链式哈希连续性单测（P1-JSONL-UNBOUNDED）。
 */

import { describe, expect, it, vi } from "vitest"
import {
  computeJsonlEntryHash,
  formatArchiveTimestamp,
  planJsonlRotation,
  readLatestArchiveEntryHash,
  sortArchiveFiles,
  splitJsonlLines,
  verifyAuditHashChain,
  writeJsonlWithRotation,
  type JsonlRotationFsDeps,
} from "./jsonl-rotation"
import type { FileNode } from "@/types/wiki"

function createMemoryFs(): {
  deps: JsonlRotationFsDeps
  files: Map<string, string>
  dirs: Set<string>
  calls: { createDir: string[]; writes: string[]; deletes: string[]; lists: string[] }
} {
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  const calls = {
    createDir: [] as string[],
    writes: [] as string[],
    deletes: [] as string[],
    lists: [] as string[],
  }

  const deps: JsonlRotationFsDeps = {
    createDirectory: async (dirPath: string) => {
      calls.createDir.push(dirPath)
      dirs.add(dirPath)
    },
    readFile: async (filePath: string) => {
      const value = files.get(filePath)
      if (value === undefined) throw new Error(`ENOENT: ${filePath}`)
      return value
    },
    writeFileAtomic: async (filePath: string, contents: string) => {
      calls.writes.push(filePath)
      files.set(filePath, contents)
    },
    listDirectory: async (dirPath: string): Promise<FileNode[]> => {
      calls.lists.push(dirPath)
      const prefix = `${dirPath.replace(/\/+$/, "")}/`
      const nodes: FileNode[] = []
      for (const path of files.keys()) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        if (!rest.includes("/")) {
          nodes.push({ name: rest, path, is_dir: false })
        }
      }
      return nodes
    },
    deleteFile: async (targetPath: string) => {
      calls.deletes.push(targetPath)
      files.delete(targetPath)
    },
  }

  return { deps, files, dirs, calls }
}

async function buildSignedChain(count: number, startChapter = 1): Promise<string[]> {
  let prevHash = "GENESIS"
  const lines: string[] = []
  for (let i = 0; i < count; i += 1) {
    const base = {
      type: "knowledge_boundary",
      severity: "warning",
      chapter: startChapter + i,
      evidence: `ev-${i + 1}`,
      ref: `char:${i + 1}`,
      message: `问题-${i + 1}`,
      subtype: "consistency_mechanical",
      timestamp: `2026-12-04T00:00:0${i % 10}.000Z`,
      actor: "review-adapter",
      prevHash,
    }
    const entryHash = await computeJsonlEntryHash(JSON.stringify(base), prevHash)
    lines.push(JSON.stringify({ ...base, entryHash }))
    prevHash = entryHash
  }
  return lines
}

describe("jsonl-rotation — 规划与 UTF-8 字节/行数界", () => {
  it("未超行数与字节阈值时不触发轮转", () => {
    const plan = planJsonlRotation(['{"a":1}', '{"a":2}'], {
      maxLines: 5,
      maxBytes: 1024,
    })
    expect(plan.rotated).toBe(false)
    expect(plan.archiveChunks).toEqual([])
    expect(plan.activeLines).toEqual(['{"a":1}', '{"a":2}'])
    expect(plan.activeContent).toBe('{"a":1}\n{"a":2}\n')
  })

  it("超行数阈值时将较早切片移入归档，活跃区保留最新尾部切片", () => {
    const lines = ["l1", "l2", "l3", "l4", "l5", "l6"]
    const plan = planJsonlRotation(lines, {
      maxLines: 4,
      maxBytes: 10_000,
      retainLines: 2,
    })
    expect(plan.rotated).toBe(true)
    expect(plan.archivedCount).toBe(4)
    expect(plan.retainedCount).toBe(2)
    expect(plan.activeLines).toEqual(["l5", "l6"])
    expect(plan.archiveChunks[0]?.lines).toEqual(["l1", "l2", "l3", "l4"])
  })

  it("按 UTF-8 多字节长度触发轮转，并自动分片且收缩尾部满足 maxBytes", () => {
    const cn = "中".repeat(20) // 60 UTF-8 bytes
    const lines = Array.from({ length: 6 }, (_, i) =>
      JSON.stringify({ idx: i + 1, text: cn }),
    )
    const plan = planJsonlRotation(lines, {
      maxLines: 100,
      maxBytes: 220, // 每行约 83 bytes，最多留 2 行 <= 220 bytes
      retainLines: 5,
    })
    expect(plan.rotated).toBe(true)
    expect(plan.activeLines.length).toBeLessThanOrEqual(2)
    expect(new TextEncoder().encode(plan.activeContent).length).toBeLessThanOrEqual(220)
    expect(plan.archivedCount + plan.retainedCount).toBe(6)
    for (const chunk of plan.archiveChunks) {
      expect(new TextEncoder().encode(chunk.content).length).toBeLessThanOrEqual(220)
    }
  })

  it("retainLines=0 且超限时允许将全部条目归档、活跃文件置空", () => {
    const plan = planJsonlRotation(["a", "b", "c"], {
      maxLines: 2,
      maxBytes: 1024,
      retainLines: 0,
    })
    expect(plan.rotated).toBe(true)
    expect(plan.activeLines).toEqual([])
    expect(plan.activeContent).toBe("")
    expect(plan.archivedCount).toBe(3)
  })
})

describe("jsonl-rotation — 磁盘写入、归档上限裁剪与失败语义", () => {
  it("未超阈时不创建或扫描 .novel/archive 目录", async () => {
    const mem = createMemoryFs()
    const res = await writeJsonlWithRotation({
      filePath: "P/.novel/canon-legacy/canon-legacy.jsonl",
      archiveDir: "P/.novel/archive",
      stem: "canon-legacy",
      lines: ['{"fact":"1"}', '{"fact":"2"}'],
      maxLines: 10,
      maxBytes: 4096,
      deps: mem.deps,
    })
    expect(res.rotated).toBe(false)
    expect(mem.calls.createDir).toEqual(["P/.novel/canon-legacy"])
    expect(mem.calls.lists).toEqual([])
    expect(mem.calls.deletes).toEqual([])
    expect(mem.files.get("P/.novel/canon-legacy/canon-legacy.jsonl")).toBe(
      '{"fact":"1"}\n{"fact":"2"}\n',
    )
  })

  it("连续轮转保持唯一时间戳文件名并按 maxArchives 裁剪最旧归档", async () => {
    const mem = createMemoryFs()
    const fixedNow = () => new Date("2026-12-04T16:30:00.123Z")

    for (let round = 0; round < 3; round += 1) {
      const prev = splitJsonlLines(
        mem.files.get("P/.novel/canon-legacy/canon-legacy.jsonl") ?? "",
      )
      const batch = [
        JSON.stringify({ round, seq: 1 }),
        JSON.stringify({ round, seq: 2 }),
        JSON.stringify({ round, seq: 3 }),
      ]
      await writeJsonlWithRotation({
        filePath: "P/.novel/canon-legacy/canon-legacy.jsonl",
        archiveDir: "P/.novel/archive",
        stem: "canon-legacy",
        lines: [...prev, ...batch],
        maxLines: 3,
        retainLines: 1,
        maxArchives: 2,
        now: fixedNow,
        deps: mem.deps,
      })
    }

    const archiveNames = [...mem.files.keys()]
      .filter((p) => p.startsWith("P/.novel/archive/"))
      .sort()
    expect(archiveNames).toHaveLength(2)
    expect(archiveNames[0]).toContain("20261204T163000123Z-01.jsonl")
    expect(archiveNames[1]).toContain("20261204T163000123Z-02.jsonl")
    expect(mem.calls.deletes).toEqual([
      "P/.novel/archive/canon-legacy-20261204T163000123Z.jsonl",
    ])
  })

  it("归档写盘失败时中止操作，绝不截断原活跃文件", async () => {
    const mem = createMemoryFs()
    const activePath = "P/.novel/audit-findings.jsonl"
    mem.files.set(activePath, '{"line":1}\n{"line":2}\n')
    const writeSpy = vi.spyOn(mem.deps, "writeFileAtomic").mockImplementation(async (p, c) => {
      if (p.includes("/archive/")) throw new Error("archive disk full")
      mem.files.set(p, c)
    })

    await expect(
      writeJsonlWithRotation({
        filePath: activePath,
        archiveDir: "P/.novel/archive",
        stem: "audit-findings",
        lines: ['{"line":1}', '{"line":2}', '{"line":3}'],
        maxLines: 2,
        retainLines: 1,
        deps: mem.deps,
      }),
    ).rejects.toThrow("archive disk full")
    expect(writeSpy).toHaveBeenCalledTimes(1)
    expect(mem.files.get(activePath)).toBe('{"line":1}\n{"line":2}\n')
  })

  it("formatArchiveTimestamp 不含冒号且严格 UTC 排序一致", () => {
    const ts = formatArchiveTimestamp(new Date("2026-12-04T08:09:10.007Z"))
    expect(ts).toBe("20261204T080910007Z")
    expect(ts).not.toContain(":")
  })
})

describe("jsonl-rotation — 跨归档 prevHash -> entryHash 哈希链连续性", () => {
  it("跨多段归档与活跃文件拼接校验通过；篡改归档行可精确检出", async () => {
    const mem = createMemoryFs()
    const signedLines = await buildSignedChain(7)
    const nowTimes = [
      new Date("2026-12-04T01:00:00.000Z"),
      new Date("2026-12-04T02:00:00.000Z"),
    ]

    await writeJsonlWithRotation({
      filePath: "P/.novel/audit-findings.jsonl",
      archiveDir: "P/.novel/archive",
      stem: "audit-findings",
      lines: signedLines.slice(0, 5),
      maxLines: 4,
      retainLines: 2,
      now: () => nowTimes[0],
      deps: mem.deps,
    })

    const activeAfterRound1 = splitJsonlLines(
      mem.files.get("P/.novel/audit-findings.jsonl") ?? "",
    )
    expect(activeAfterRound1).toHaveLength(2)

    await writeJsonlWithRotation({
      filePath: "P/.novel/audit-findings.jsonl",
      archiveDir: "P/.novel/archive",
      stem: "audit-findings",
      lines: [...activeAfterRound1, ...signedLines.slice(5)],
      maxLines: 3,
      retainLines: 1,
      now: () => nowTimes[1],
      deps: mem.deps,
    })

    const archiveNodes = await mem.deps.listDirectory("P/.novel/archive")
    const sortedArchives = sortArchiveFiles(
      archiveNodes,
      "P/.novel/archive",
      "audit-findings",
    )
    expect(sortedArchives).toHaveLength(2)

    const stitched: string[] = []
    for (const arch of sortedArchives) {
      stitched.push(...splitJsonlLines(mem.files.get(arch.path) ?? ""))
    }
    stitched.push(...splitJsonlLines(mem.files.get("P/.novel/audit-findings.jsonl") ?? ""))
    expect(stitched).toHaveLength(7)

    const verified = await verifyAuditHashChain(stitched)
    expect(verified.valid).toBe(true)
    expect(verified.verifiedCount).toBe(7)
    expect(verified.lastHash).toBe(JSON.parse(signedLines[6]).entryHash)

    // 篡改第 2 条证据字段应被 verifyAuditHashChain 检出
    const tampered = [...stitched]
    const obj = JSON.parse(tampered[1]) as Record<string, unknown>
    obj.evidence = "tampered"
    tampered[1] = JSON.stringify(obj)
    const broken = await verifyAuditHashChain(tampered)
    expect(broken.valid).toBe(false)
    expect(broken.errorIndex).toBe(1)
  })

  it("活跃文件为空时 readLatestArchiveEntryHash 从最新归档尾部恢复链尾哈希", async () => {
    const mem = createMemoryFs()
    const signedLines = await buildSignedChain(4)
    await writeJsonlWithRotation({
      filePath: "P/.novel/audit-findings.jsonl",
      archiveDir: "P/.novel/archive",
      stem: "audit-findings",
      lines: signedLines,
      maxLines: 2,
      retainLines: 0,
      now: () => new Date("2026-12-04T03:00:00.000Z"),
      deps: mem.deps,
    })
    expect(mem.files.get("P/.novel/audit-findings.jsonl")).toBe("")
    const tailHash = await readLatestArchiveEntryHash(
      "P/.novel/archive",
      "audit-findings",
      mem.deps,
    )
    expect(tailHash).toBe(JSON.parse(signedLines[3]).entryHash)
  })
})
