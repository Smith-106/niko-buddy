import { describe, expect, it } from "vitest"
import {
  DE_AI_BATCH_BACKOFF_BASE_MS,
  DE_AI_BATCH_BACKOFF_CAP_MS,
  DE_AI_BATCH_DEFAULT_CONCURRENCY,
  DE_AI_BATCH_JITTER,
  DE_AI_BATCH_MAX_CHAPTER_NUMBER,
  DE_AI_BATCH_MAX_CONCURRENCY,
  DE_AI_BATCH_MAX_QUEUE_LENGTH,
  DE_AI_BATCH_MAX_RETRIES,
  DE_AI_BATCH_MIN_CHAPTER_NUMBER,
  DE_AI_BATCH_MIN_CONCURRENCY,
  DE_AI_BATCH_PHASES,
  DE_AI_BATCH_SCHEMA,
  DE_AI_CHAPTER_STATUSES,
  clampDeAiBatchConcurrency,
  isValidDeAiBatchChapterNumber,
  normalizeDeAiBatchQueue,
} from "./types"

describe("de-ai-batch types — 常量契约", () => {
  it("schema 版本固化", () => {
    expect(DE_AI_BATCH_SCHEMA).toBe("de-ai-batch/1.0")
  })

  it("并发区间 1-5，默认 3（验收标准）", () => {
    expect(DE_AI_BATCH_MIN_CONCURRENCY).toBe(1)
    expect(DE_AI_BATCH_MAX_CONCURRENCY).toBe(5)
    expect(DE_AI_BATCH_DEFAULT_CONCURRENCY).toBe(3)
  })

  it("退避重试参数：重试 2、基数 1s、上限 10s、抖动 20%", () => {
    expect(DE_AI_BATCH_MAX_RETRIES).toBe(2)
    expect(DE_AI_BATCH_BACKOFF_BASE_MS).toBe(1000)
    expect(DE_AI_BATCH_BACKOFF_CAP_MS).toBe(10000)
    expect(DE_AI_BATCH_JITTER).toBe(0.2)
  })

  it("DISC-006: 章节号边界、队列硬顶与归一化辅助函数", () => {
    expect(DE_AI_BATCH_MIN_CHAPTER_NUMBER).toBe(1)
    expect(DE_AI_BATCH_MAX_CHAPTER_NUMBER).toBe(100_000)
    expect(DE_AI_BATCH_MAX_QUEUE_LENGTH).toBe(5_000)
    expect(DE_AI_BATCH_PHASES).toEqual(["idle", "running", "paused", "completed", "failed"])
    expect(DE_AI_CHAPTER_STATUSES).toEqual([
      "pending",
      "running",
      "ready",
      "accepted",
      "rejected",
      "failed",
      "skipped",
    ])

    expect(isValidDeAiBatchChapterNumber(1)).toBe(true)
    expect(isValidDeAiBatchChapterNumber(DE_AI_BATCH_MAX_CHAPTER_NUMBER)).toBe(true)
    for (const invalid of [0, -1, 1.5, DE_AI_BATCH_MAX_CHAPTER_NUMBER + 1, Number.NaN, Number.POSITIVE_INFINITY, "1", "../status", null, undefined]) {
      expect(isValidDeAiBatchChapterNumber(invalid)).toBe(false)
    }

    expect(clampDeAiBatchConcurrency(undefined)).toBe(3)
    expect(clampDeAiBatchConcurrency(Number.NaN)).toBe(3)
    expect(clampDeAiBatchConcurrency(Number.POSITIVE_INFINITY)).toBe(3)
    expect(clampDeAiBatchConcurrency(0)).toBe(1)
    expect(clampDeAiBatchConcurrency(-5)).toBe(1)
    expect(clampDeAiBatchConcurrency(99)).toBe(5)
    expect(clampDeAiBatchConcurrency(2.9)).toBe(2)

    expect(
      normalizeDeAiBatchQueue([
        2,
        0,
        -1,
        1.5,
        Number.NaN,
        DE_AI_BATCH_MAX_CHAPTER_NUMBER + 1,
        2,
        1,
        "../status" as unknown as number,
        3,
        1,
      ]),
    ).toEqual([2, 1, 3])
    expect(normalizeDeAiBatchQueue(undefined)).toEqual([])
    const oversized = Array.from({ length: DE_AI_BATCH_MAX_QUEUE_LENGTH + 25 }, (_, i) => i + 1)
    expect(normalizeDeAiBatchQueue(oversized)).toHaveLength(DE_AI_BATCH_MAX_QUEUE_LENGTH)
    expect(normalizeDeAiBatchQueue(oversized, 10)).toHaveLength(10)
  })
})
