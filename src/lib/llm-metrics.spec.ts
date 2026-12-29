import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  collectContinuityMetric,
  collectLLMMetric,
  flushContinuityMetrics,
  flushMetrics,
  getMetricsTraceId,
  setContinuityMetricsFilePath,
  setMetricsFilePath,
  setMetricsTraceId,
  __clearContinuityMetricsBufferForTest,
  __clearMetricsBufferForTest,
} from "@/lib/llm-client"
import {
  DEFAULT_LLM_METRICS_MAX_TOTAL_BYTES,
  DEFAULT_LLM_METRICS_RETENTION_DAYS,
  pruneLlmMetricsFiles,
} from "@/lib/llm-metrics"
import { DEFAULT_JSONL_RETAIN_LINES } from "@/lib/novel/jsonl-rotation"

/**
 * ISS-20260709-020: LLM metrics infrastructure tests.
 *
 * Verifies the buffer/flush contract: collectLLMMetric buffers synchronously
 * (safe from finally blocks), flushMetrics persists via read-modify-write_atomic,
 * and the no-file-configured path is a silent no-op. PAT-DC1: errorKind is a
 * short classification, never the raw message.
 */
describe("ISS-20260709-020 LLM metrics — collectLLMMetric + flushMetrics", () => {
  beforeEach(() => {
    setMetricsFilePath("")
    setContinuityMetricsFilePath("")
    setMetricsTraceId("")
    __clearMetricsBufferForTest()
    __clearContinuityMetricsBufferForTest()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("flushMetrics is a no-op when no file path is configured (silent degrade)", async () => {
    collectLLMMetric({
      ts: "2026-07-14T00:00:00.000Z",
      model: "test-model",
      provider: "anthropic",
      durationMs: 100,
      success: true,
    })
    const flushed = await flushMetrics()
    expect(flushed).toBe(0)
  })

  it("flushMetrics persists buffered metrics via read-modify-write_atomic", async () => {
    const readFileMock = vi.fn().mockRejectedValue(new Error("ENOENT"))
    const writeFileAtomicMock = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/commands/fs", () => ({
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
      createDirectory: vi.fn().mockResolvedValue(undefined),
      listDirectory: vi.fn().mockResolvedValue([]),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    }))

    setMetricsFilePath("/project/.novel/metrics.jsonl")
    setMetricsTraceId("run-001")
    collectLLMMetric({
      ts: "2026-07-14T00:00:00.000Z",
      model: "claude-sonnet",
      provider: "anthropic",
      durationMs: 1500,
      success: true,
    })
    collectLLMMetric({
      ts: "2026-07-14T00:00:01.000Z",
      model: "claude-sonnet",
      provider: "anthropic",
      durationMs: 800,
      success: false,
      errorKind: "timeout",
      // ISS-20260719-002: token accounting fields flow through the buffer
      // unchanged to the persisted metrics file — the decision-data channel
      // for the priorReviewResults option-A short-circuit tradeoff.
      inputTokens: 3200,
      outputTokens: 640,
    })

    const flushed = await flushMetrics()
    expect(flushed).toBe(2)
    expect(writeFileAtomicMock).toHaveBeenCalledTimes(1)
    const [path, contents] = writeFileAtomicMock.mock.calls[0]
    expect(path).toBe("/project/.novel/metrics.jsonl")
    // Two JSON lines, each stamped with the trace-id, separated by newline.
    const lines = contents.trim().split("\n")
    expect(lines).toHaveLength(2)
    const first = JSON.parse(lines[0])
    expect(first.model).toBe("claude-sonnet")
    expect(first.traceId).toBe("run-001")
    expect(first.success).toBe(true)
    const second = JSON.parse(lines[1])
    expect(second.success).toBe(false)
    expect(second.errorKind).toBe("timeout")
    // ISS-20260719-002: token fields round-trip through flushMetrics.
    expect(second.inputTokens).toBe(3200)
    expect(second.outputTokens).toBe(640)
    // Buffer cleared after flush.
    const secondFlush = await flushMetrics()
    expect(secondFlush).toBe(0)
    vi.doUnmock("@/commands/fs")
  })

  it("flushMetrics appends to an existing metrics file (read-modify-write)", async () => {
    const existing = JSON.stringify({
      ts: "2026-07-13T00:00:00.000Z",
      model: "old-model",
      provider: "anthropic",
      durationMs: 500,
      success: true,
      traceId: "run-000",
    }) + "\n"
    const readFileMock = vi.fn().mockResolvedValue(existing)
    const writeFileAtomicMock = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/commands/fs", () => ({
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
      createDirectory: vi.fn().mockResolvedValue(undefined),
      listDirectory: vi.fn().mockResolvedValue([]),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    }))

    setMetricsFilePath("/project/.novel/metrics.jsonl")
    collectLLMMetric({
      ts: "2026-07-14T00:00:00.000Z",
      model: "new-model",
      provider: "anthropic",
      durationMs: 200,
      success: true,
    })

    await flushMetrics()
    const [, contents] = writeFileAtomicMock.mock.calls[0]
    const lines = contents.trim().split("\n")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]).model).toBe("old-model")
    expect(JSON.parse(lines[1]).model).toBe("new-model")
    vi.doUnmock("@/commands/fs")
  })

  it("flushMetrics triggers JSONL rotation when existing lines exceed 2000", async () => {
    const existingLines = Array.from({ length: 2005 }, (_, i) =>
      JSON.stringify({
        ts: "2026-07-13T00:00:00.000Z",
        model: `old-${i}`,
        provider: "anthropic",
        durationMs: 100,
        success: true,
      }),
    )
    const existing = existingLines.join("\n") + "\n"
    const readFileMock = vi.fn().mockResolvedValue(existing)
    const writeFileAtomicMock = vi.fn().mockResolvedValue(undefined)
    const deleteFileMock = vi.fn().mockResolvedValue(undefined)
    const oldArchives = Array.from({ length: 10 }, (_, i) => {
      const name = `metrics-20260101T00000000${i}Z.jsonl`
      return { name, path: `/project/.novel/archive/${name}`, is_dir: false }
    })
    vi.doMock("@/commands/fs", () => ({
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
      createDirectory: vi.fn().mockResolvedValue(undefined),
      listDirectory: vi.fn().mockResolvedValue(oldArchives),
      deleteFile: deleteFileMock,
    }))

    setMetricsFilePath("/project/.novel/metrics.jsonl")
    collectLLMMetric({
      ts: "2026-07-14T00:00:00.000Z",
      model: "newest-model",
      provider: "anthropic",
      durationMs: 150,
      success: true,
    })

    const flushed = await flushMetrics()
    expect(flushed).toBe(1)
    expect(deleteFileMock).toHaveBeenCalledTimes(1)

    const archiveWrite = writeFileAtomicMock.mock.calls.find(([target]) =>
      String(target).includes("/project/.novel/archive/metrics-"),
    )
    expect(archiveWrite).toBeDefined()

    const activeWrite = writeFileAtomicMock.mock.calls.find(
      ([target]) => target === "/project/.novel/metrics.jsonl",
    )
    expect(activeWrite).toBeDefined()
    const activeLines = String(activeWrite?.[1] ?? "").trim().split("\n")
    expect(activeLines.length).toBeLessThanOrEqual(DEFAULT_JSONL_RETAIN_LINES + 1)

    vi.doUnmock("@/commands/fs")
  })

  it("flushContinuityMetrics supports rotation on existing continuity file", async () => {
    const readFileMock = vi.fn().mockRejectedValue(new Error("ENOENT"))
    const writeFileAtomicMock = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/commands/fs", () => ({
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
      createDirectory: vi.fn().mockResolvedValue(undefined),
      listDirectory: vi.fn().mockResolvedValue([]),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    }))

    setContinuityMetricsFilePath("metrics.jsonl")
    collectContinuityMetric({
      execution_ms: 12,
      critical_count: 0,
      high_count: 0,
      warning_count: 1,
      data_gap_count: 0,
      overrides_hit: 0,
      short_circuit_hits: 0,
      engine_error_count: 0,
      gate: "consistency",
      timestamp: "2026-07-14T00:00:00.000Z",
    })

    const flushed = await flushContinuityMetrics()
    expect(flushed).toBe(1)
    expect(writeFileAtomicMock).toHaveBeenCalledWith(
      "metrics.jsonl",
      expect.stringContaining('"gate":"consistency"'),
    )
    vi.doUnmock("@/commands/fs")
  })

  it("W7-3: getMetricsTraceId reflects setMetricsTraceId updates and clears", () => {
    setMetricsTraceId("trace-w7-3")
    expect(getMetricsTraceId()).toBe("trace-w7-3")
    setMetricsTraceId("")
    expect(getMetricsTraceId()).toBe("")
  })
})

describe("R4-A10 JSONL active-line cache & Windows path lock key", () => {
  beforeEach(() => {
    setMetricsFilePath("")
    setContinuityMetricsFilePath("")
    __clearMetricsBufferForTest()
    __clearContinuityMetricsBufferForTest()
  })

  afterEach(() => {
    vi.doUnmock("@/commands/fs")
    vi.restoreAllMocks()
  })

  it("sequential flushes reuse active-line cache without re-reading; setMetricsFilePath invalidates even same path", async () => {
    const readFileMock = vi.fn().mockResolvedValue('{"ts":"0","model":"m0","provider":"p","durationMs":1,"success":true}\n')
    const writeFileAtomicMock = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/commands/fs", () => ({
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
      createDirectory: vi.fn().mockResolvedValue(undefined),
      listDirectory: vi.fn().mockResolvedValue([]),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    }))

    setMetricsFilePath("/project/.novel/cache-test.jsonl")
    collectLLMMetric({ ts: "1", model: "m1", provider: "p", durationMs: 10, success: true })
    expect(await flushMetrics()).toBe(1)
    expect(readFileMock).toHaveBeenCalledTimes(1)

    collectLLMMetric({ ts: "2", model: "m2", provider: "p", durationMs: 20, success: true })
    expect(await flushMetrics()).toBe(1)
    expect(readFileMock).toHaveBeenCalledTimes(1)
    const [, secondContents] = writeFileAtomicMock.mock.calls[1]
    expect(String(secondContents).trim().split("\n")).toHaveLength(3)

    // 同路径重新绑定也必须清空内存缓存，防外部篡改/测试复用陈旧行缓存
    setMetricsFilePath("/project/.novel/cache-test.jsonl")
    collectLLMMetric({ ts: "3", model: "m3", provider: "p", durationMs: 30, success: true })
    expect(await flushMetrics()).toBe(1)
    expect(readFileMock).toHaveBeenCalledTimes(2)
  })

  it("normalizes Windows drive/slash lock & cache keys across casing variants", async () => {
    let readCall = 0
    let resolveFirstRead!: (val: string) => void
    const readFileMock = vi.fn().mockImplementation(() => {
      readCall += 1
      return new Promise<string>((resolve) => {
        resolveFirstRead = resolve
      })
    })
    const writeFileAtomicMock = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/commands/fs", () => ({
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
      createDirectory: vi.fn().mockResolvedValue(undefined),
      listDirectory: vi.fn().mockResolvedValue([]),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    }))

    setMetricsFilePath("C:\\Work\\Metrics.jsonl")
    setContinuityMetricsFilePath("c:/work/metrics.jsonl")
    collectLLMMetric({ ts: "1", model: "win-1", provider: "p", durationMs: 11, success: true })
    const p1 = flushMetrics()
    await vi.waitFor(() => expect(readCall).toBe(1))

    collectContinuityMetric({
      execution_ms: 99, critical_count: 0, high_count: 0, warning_count: 0, data_gap_count: 0,
      overrides_hit: 0, short_circuit_hits: 0, engine_error_count: 0, gate: "quality", timestamp: "t",
    })
    const p2 = flushContinuityMetrics()
    await Promise.resolve()
    // 大小写/斜杠归一化到同一锁键，第二个 flush 排队等待且不提前读盘
    expect(readCall).toBe(1)

    resolveFirstRead("")
    expect(await p1).toBe(1)
    expect(await p2).toBe(1)
    expect(readCall).toBe(1)
    expect(writeFileAtomicMock).toHaveBeenCalledTimes(2)
    expect(String(writeFileAtomicMock.mock.calls[1][1])).toContain("win-1")
    expect(String(writeFileAtomicMock.mock.calls[1][1])).toContain('"execution_ms":99')
  })

  it("AUD-O06: retains buffer and never overwrites metrics.jsonl on non-ENOENT read error", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const readFileMock = vi.fn().mockRejectedValue(new Error("EACCES: permission denied"))
    const writeFileAtomicMock = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/commands/fs", () => ({
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
      fileExists: vi.fn().mockResolvedValue(true),
      createDirectory: vi.fn().mockResolvedValue(undefined),
      listDirectory: vi.fn().mockResolvedValue([]),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    }))

    setMetricsFilePath("/project/.novel/metrics-o06.jsonl")
    collectLLMMetric({
      ts: "2026-12-10T00:00:00.000Z",
      model: "claude",
      provider: "anthropic",
      durationMs: 120,
      success: true,
    })

    const flushed = await flushMetrics()
    expect(flushed).toBe(0)
    expect(writeFileAtomicMock).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalled()
  })
})

describe("Phase 3 Wave 3C pruneLlmMetricsFiles（最近 14 天 + 总大小 <= 5 MB）", () => {
  afterEach(() => {
    vi.doUnmock("@/commands/fs")
    vi.restoreAllMocks()
  })

  it("删除超过 14 天的历史指标，并按 5 MB 上限从最旧日期淘汰同时保护今日活跃文件", async () => {
    expect(DEFAULT_LLM_METRICS_RETENTION_DAYS).toBe(14)
    expect(DEFAULT_LLM_METRICS_MAX_TOTAL_BYTES).toBe(5 * 1024 * 1024)

    const dir = "/project/.novel/metrics"
    const sizes = new Map<string, number>([
      [`${dir}/llm-metrics-2026-11-01.jsonl`, 500_000], // > 14 天过期
      [`${dir}/llm-metrics-2026-12-01.jsonl`, 2_500_000], // 14 天内但叠加超 5MB → 被淘汰
      [`${dir}/llm-metrics-2026-12-10.jsonl`, 2_000_000], // 保留
      [`${dir}/llm-metrics-2026-12-14.jsonl`, 2_500_000], // 今日活跃文件 → 保留
      [`${dir}/other-file.txt`, 999_999], // 非 metrics 文件忽略
    ])
    const deleteFileMock = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/commands/fs", () => ({
      listDirectory: vi.fn().mockResolvedValue(
        [...sizes.keys()].map((p) => ({ name: p.split("/").pop()!, path: p, is_dir: false })),
      ),
      getFileSize: vi.fn(async (p: string) => sizes.get(p) ?? 0),
      deleteFile: deleteFileMock,
      readFile: vi.fn().mockResolvedValue(""),
    }))

    const res = await pruneLlmMetricsFiles(dir, {
      now: new Date("2026-12-14T12:00:00.000Z"),
    })
    expect(res.prunedFiles).toEqual([
      `${dir}/llm-metrics-2026-11-01.jsonl`,
      `${dir}/llm-metrics-2026-12-01.jsonl`,
    ])
    expect(res.retainedFiles).toEqual([
      `${dir}/llm-metrics-2026-12-10.jsonl`,
      `${dir}/llm-metrics-2026-12-14.jsonl`,
    ])
    expect(res.totalBytesAfter).toBe(4_500_000)
    expect(deleteFileMock).toHaveBeenCalledTimes(2)
  })
})
