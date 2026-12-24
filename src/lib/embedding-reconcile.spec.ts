/**
 * embedding-reconcile.spec.ts — B4 重索引尾部对账的单元契约。
 *
 * 断言的核心不变量：
 *   1. 成功批次：`embedAllPages` 尾部把**实际写入的行集**作为 expected 交给
 *      `vector_run_startup_reconcile`（同源，不凭第二套推断删写）；
 *   2. 任一项读取/嵌入失败：跳过对账（清单不完整，不能让失败页被误判为陈旧页）；
 *   3. 对账命令失败：不吞错，经 `getLastReconcileOutcome()` 暴露（UI 可见）；
 *   4. `embedPage` 单页路径不触发对账（写入语义不变）。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

const fsState = vi.hoisted(() => ({
  readFile: vi.fn(),
  listDirectory: vi.fn(),
}))
const invokeMock = vi.hoisted(() => vi.fn())
const fetchMock = vi.hoisted(() => vi.fn())

vi.mock("@/commands/fs", () => fsState)
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))
vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    getHttpFetch: async () => fetchMock,
    isFetchNetworkError: (err: unknown) =>
      err instanceof Error && /network|failed to fetch|load failed/i.test(err.message),
  }
})

import { ChunkFingerprintIndex } from "@/lib/chunk-fingerprint"
import { embedAllPages, embedPage, getLastReconcileOutcome } from "./embedding"

function cfg(overrides: Partial<EmbeddingConfig> = {}): EmbeddingConfig {
  return {
    enabled: true,
    endpoint: "http://127.0.0.1:1234/v1/embeddings",
    apiKey: "sk-test",
    model: "text-embedding-model",
    ...overrides,
  }
}

function okJsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}

function wikiTree(projectPath: string): FileNode[] {
  return [
    {
      name: "entities",
      path: `${projectPath}/wiki/entities`,
      is_dir: true,
      children: [
        { name: "alpha.md", path: `${projectPath}/wiki/entities/alpha.md`, is_dir: false },
        { name: "beta.md", path: `${projectPath}/wiki/entities/beta.md`, is_dir: false },
      ],
    },
    { name: "index.md", path: `${projectPath}/wiki/index.md`, is_dir: false },
  ]
}

const REPORT = {
  upserted_pages: [],
  deleted_pages: ["gone-page"],
  unchanged_pages: ["alpha", "beta"],
  failed_pages: [],
  drifted: 0,
  pending_consumed: 0,
  skipped: false,
}

beforeEach(() => {
  fetchMock.mockReset()
  invokeMock.mockReset()
  fsState.readFile.mockReset()
  fsState.listDirectory.mockReset()
  fsState.listDirectory.mockResolvedValue(wikiTree("/P"))
  fsState.readFile.mockImplementation(async (path: string) =>
    String(path).endsWith("alpha.md")
      ? "---\ntitle: Alpha\n---\n\n# Alpha\n\n" + "alpha body ".repeat(120)
      : "---\ntitle: Beta\n---\n\n# Beta\n\n" + "beta body ".repeat(120),
  )
  fetchMock.mockImplementation(async () => okJsonResponse({ data: [{ embedding: [0.5, 0.25] }] }))
})

describe("embedAllPages 尾部对账（B4）", () => {
  it("成功批次：expected 与实际写入行集同源，report 暴露给 UI", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_run_startup_reconcile") return { ...REPORT }
      return undefined
    })

    expect(await embedAllPages("/P", cfg())).toBe(2)

    const upserts = invokeMock.mock.calls.filter((call) => call[0] === "vector_upsert_chunks")
    const reconcile = invokeMock.mock.calls.find((call) => call[0] === "vector_run_startup_reconcile")
    expect(reconcile).toBeTruthy()
    const args = reconcile![1] as {
      projectPath: string
      expected: Array<{
        page_id: string
        chunk_index: number
        chunk_text: string
        heading_path: string
        embedding: number[]
      }>
    }
    expect(args.projectPath).toBe("/P")
    expect(args.expected.length).toBeGreaterThan(0)

    // 两个内容页都在清单内；每一行仅携带轻量定位清单（零正文、零 Float32 向量）。
    const expectedByPage = new Map<string, number[]>()
    for (const row of args.expected) {
      expect(typeof row.page_id).toBe("string")
      expect(typeof row.chunk_index).toBe("number")
      expect(row.chunk_text).toBe("")
      expect(row.heading_path).toBe("")
      expect(row.embedding).toEqual([])
      const bucket = expectedByPage.get(row.page_id) ?? []
      bucket.push(row.chunk_index)
      expectedByPage.set(row.page_id, bucket)
    }
    expect([...expectedByPage.keys()].sort()).toEqual(["alpha", "beta"])

    // 同源断言：每页 expected 的 chunk_index 集合 === 该页实际 upsert 的行集。
    for (const call of upserts) {
      const upsertArgs = call[1] as { pageId: string; chunks: Array<{ chunk_index: number }> }
      expect(expectedByPage.get(upsertArgs.pageId)).toEqual(
        upsertArgs.chunks.map((chunk) => chunk.chunk_index),
      )
    }
    const totalWritten = upserts.reduce(
      (sum, call) => sum + (call[1] as { chunks: unknown[] }).chunks.length,
      0,
    )
    expect(args.expected.length).toBe(totalWritten)

    const outcome = getLastReconcileOutcome()
    expect(outcome?.status).toBe("ran")
    if (outcome?.status === "ran") {
      expect(outcome.report.deleted_pages).toEqual(["gone-page"])
      expect(outcome.report.skipped).toBe(false)
    }
  })

  it("有页嵌入失败：跳过对账（清单不完整），失败页 id 暴露", async () => {
    fetchMock.mockImplementation(async () => new Response("no", { status: 500 }))

    expect(await embedAllPages("/P", cfg())).toBe(2)

    expect(invokeMock.mock.calls.some((call) => call[0] === "vector_run_startup_reconcile")).toBe(
      false,
    )
    const outcome = getLastReconcileOutcome()
    expect(outcome?.status).toBe("skipped")
    if (outcome?.status === "skipped") {
      expect(outcome.failedPageIds).toEqual(["alpha", "beta"])
    }
  })

  it("有页读取失败：跳过对账；其余页仍正常写入", async () => {
    fsState.readFile.mockImplementationOnce(async () => {
      throw new Error("EACCES")
    })

    expect(await embedAllPages("/P", cfg())).toBe(2)

    const upserts = invokeMock.mock.calls.filter((call) => call[0] === "vector_upsert_chunks")
    expect(upserts.map((call) => (call[1] as { pageId: string }).pageId)).toEqual(["beta"])
    expect(invokeMock.mock.calls.some((call) => call[0] === "vector_run_startup_reconcile")).toBe(
      false,
    )
    const outcome = getLastReconcileOutcome()
    expect(outcome?.status).toBe("skipped")
    if (outcome?.status === "skipped") {
      expect(outcome.failedPageIds).toEqual(["alpha"])
    }
  })

  it("对账命令失败：不吞错（failed 可见），重索引计数仍返回", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_run_startup_reconcile") throw new Error("reconcile down")
      return undefined
    })

    expect(await embedAllPages("/P", cfg())).toBe(2)

    const outcome = getLastReconcileOutcome()
    expect(outcome?.status).toBe("failed")
    if (outcome?.status === "failed") {
      expect(outcome.error).toBe("reconcile down")
    }
  })

  it("对账跳过（Rust 空清单安全分支）时 report.skipped=true 原样透出", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_run_startup_reconcile") {
        return { ...REPORT, skipped: true, deleted_pages: [], unchanged_pages: [] }
      }
      return undefined
    })

    await embedAllPages("/P", cfg())
    const outcome = getLastReconcileOutcome()
    expect(outcome?.status).toBe("ran")
    if (outcome?.status === "ran") {
      expect(outcome.report.skipped).toBe(true)
    }
  })

  it("禁用配置：不触发对账，旧结果被清空", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_run_startup_reconcile") return { ...REPORT }
      return undefined
    })
    await embedAllPages("/P", cfg())
    expect(getLastReconcileOutcome()?.status).toBe("ran")

    expect(await embedAllPages("/P", cfg({ enabled: false }))).toBe(0)
    expect(getLastReconcileOutcome()).toBeNull()
  })

  it("embedPage 单页路径不触发对账（写入语义不变）", async () => {
    await embedPage("/P", "alpha", "Alpha", "---\ntitle: Alpha\n---\n\n# Alpha\n\n" + "body ".repeat(80), cfg())

    expect(invokeMock.mock.calls.some((call) => call[0] === "vector_upsert_chunks")).toBe(true)
    expect(invokeMock.mock.calls.some((call) => call[0] === "vector_run_startup_reconcile")).toBe(
      false,
    )
    expect(getLastReconcileOutcome()).toBeNull()
  })

  it("AUD-P10: embedAllPages 批量复用 ChunkFingerprintIndex（仅 1 次 load 与 1 次 save）", async () => {
    const loadSpy = vi.spyOn(ChunkFingerprintIndex, "load")
    const saveSpy = vi.spyOn(ChunkFingerprintIndex.prototype, "save")
    try {
      expect(await embedAllPages("/P", cfg())).toBe(2)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(saveSpy).toHaveBeenCalledTimes(1)
    } finally {
      loadSpy.mockRestore()
      saveSpy.mockRestore()
    }
  })

  it("W5A: 检测到漂移 failed_pages 时仅定向重嵌补写漂移页并二次轻量对账收敛", async () => {
    let reconcileCalls = 0
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_run_startup_reconcile") {
        reconcileCalls += 1
        if (reconcileCalls === 1) {
          return { ...REPORT, unchanged_pages: ["alpha"], failed_pages: ["beta"], drifted: 1 }
        }
        return { ...REPORT, unchanged_pages: ["alpha", "beta"], failed_pages: [], drifted: 0 }
      }
      return undefined
    })

    expect(await embedAllPages("/P", cfg())).toBe(2)

    const upsertedPages = invokeMock.mock.calls
      .filter((call) => call[0] === "vector_upsert_chunks")
      .map((call) => (call[1] as { pageId: string }).pageId)
    // 初次全量写入 alpha + beta，漂移修复仅补写 beta（不重复写入未漂移的 alpha）
    expect(upsertedPages).toEqual(["alpha", "beta", "beta"])

    const reconcileCallsArgs = invokeMock.mock.calls.filter(
      (call) => call[0] === "vector_run_startup_reconcile",
    )
    expect(reconcileCallsArgs).toHaveLength(2)
    for (const call of reconcileCallsArgs) {
      const payload = call[1] as {
        expected: Array<{ chunk_text: string; heading_path: string; embedding: number[] }>
      }
      expect(payload.expected.length).toBeGreaterThan(0)
      for (const row of payload.expected) {
        expect(row.chunk_text).toBe("")
        expect(row.heading_path).toBe("")
        expect(row.embedding).toEqual([])
      }
    }

    const outcome = getLastReconcileOutcome()
    expect(outcome?.status).toBe("ran")
    if (outcome?.status === "ran") {
      expect(outcome.report.drifted).toBe(0)
      expect(outcome.report.failed_pages).toEqual([])
    }
  })

  it("W5A: failed_pages 仅含非本次扫描页（如删除失败的陈旧页）时不触发无效补写或二次对账", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_run_startup_reconcile") {
        return { ...REPORT, failed_pages: ["stale-locked-page"], drifted: 1 }
      }
      return undefined
    })

    expect(await embedAllPages("/P", cfg())).toBe(2)

    const upserts = invokeMock.mock.calls.filter((call) => call[0] === "vector_upsert_chunks")
    const reconciles = invokeMock.mock.calls.filter(
      (call) => call[0] === "vector_run_startup_reconcile",
    )
    expect(upserts).toHaveLength(2)
    expect(reconciles).toHaveLength(1)
    const outcome = getLastReconcileOutcome()
    expect(outcome?.status).toBe("ran")
    if (outcome?.status === "ran") {
      expect(outcome.report.drifted).toBe(1)
      expect(outcome.report.failed_pages).toEqual(["stale-locked-page"])
    }
  })

  it("W5A: 维度不匹配时仅对触发页发送完整向量原子重建表，尾部仍走零向量轻量清单", async () => {
    let firstUpsert = true
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "vector_upsert_chunks" && firstUpsert) {
        firstUpsert = false
        throw new Error("Embedding dim 2 does not match existing Float16 table dim 4")
      }
      if (cmd === "vector_run_startup_reconcile") return { ...REPORT }
      return undefined
    })

    expect(await embedAllPages("/P", cfg())).toBe(2)

    const reconciles = invokeMock.mock.calls.filter(
      (call) => call[0] === "vector_run_startup_reconcile",
    )
    expect(reconciles).toHaveLength(2)
    const rebuildPayload = reconciles[0][1] as {
      expected: Array<{ page_id: string; embedding: number[] }>
    }
    expect(rebuildPayload.expected.every((r) => r.page_id === "alpha" && r.embedding.length === 2)).toBe(true)

    const tailPayload = reconciles[1][1] as {
      expected: Array<{ page_id: string; chunk_text: string; embedding: number[] }>
    }
    expect(new Set(tailPayload.expected.map((r) => r.page_id))).toEqual(new Set(["alpha", "beta"]))
    expect(tailPayload.expected.every((r) => r.chunk_text === "" && r.embedding.length === 0)).toBe(true)
  })
})
