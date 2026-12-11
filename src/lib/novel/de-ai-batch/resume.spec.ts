import { beforeEach, describe, expect, it, vi } from "vitest"

const statusMocks = vi.hoisted(() => ({
  buildNextStatus: vi.fn(),
  loadNovelSessionStatus: vi.fn(),
  updateNovelSessionStatus: vi.fn(),
}))

vi.mock("../novel-session-status", () => ({
  buildNextStatus: statusMocks.buildNextStatus,
  loadNovelSessionStatus: statusMocks.loadNovelSessionStatus,
  updateNovelSessionStatus: statusMocks.updateNovelSessionStatus,
}))

import {
  createDeAiBatchState,
  deriveRemainingQueue,
  loadDeAiBatchState,
  resumeDeAiBatchState,
  sanitizeDeAiBatchState,
  saveDeAiBatchState,
  updateDeAiBatchState,
} from "./resume"
import {
  DE_AI_BATCH_MAX_CHAPTER_NUMBER,
  DE_AI_BATCH_MAX_QUEUE_LENGTH,
  DE_AI_BATCH_SCHEMA,
  type DeAiBatchState,
} from "./types"

function state(overrides: Partial<DeAiBatchState> = {}): DeAiBatchState {
  return {
    schemaVersion: DE_AI_BATCH_SCHEMA,
    batchId: "de-ai-1",
    phase: "running",
    concurrency: 3,
    startedAt: "2026-08-19T00:00:00.000Z",
    updatedAt: "2026-08-19T00:00:00.000Z",
    queue: [1, 2, 3, 4],
    perChapter: {},
    ...overrides,
  }
}

describe("de-ai-batch resume — createDeAiBatchState", () => {
  it("新建批次：running + 队列 + 时间戳", () => {
    const created = createDeAiBatchState({
      batchId: "de-ai-9",
      queue: [1, 2],
      concurrency: 2,
      genre: "玄幻",
      now: () => "2026-08-19T01:00:00.000Z",
    })
    expect(created.schemaVersion).toBe(DE_AI_BATCH_SCHEMA)
    expect(created.batchId).toBe("de-ai-9")
    expect(created.phase).toBe("running")
    expect(created.queue).toEqual([1, 2])
    expect(created.concurrency).toBe(2)
    expect(created.genre).toBe("玄幻")
    expect(created.startedAt).toBe("2026-08-19T01:00:00.000Z")
    expect(created.perChapter).toEqual({})
  })
})

describe("de-ai-batch resume — deriveRemainingQueue", () => {
  it("pending/failed/running 重新入队；ready/accepted/rejected/skipped 跳过", () => {
    const s = state({
      queue: [1, 2, 3, 4, 5, 6, 7],
      perChapter: {
        1: { status: "ready", attempts: 1 },
        2: { status: "failed", attempts: 2, lastError: "boom" },
        3: { status: "skipped", attempts: 1 },
        4: { status: "accepted", attempts: 1 },
        5: { status: "rejected", attempts: 1 },
        6: { status: "running", attempts: 1 },
      },
    })
    expect(deriveRemainingQueue(s)).toEqual([2, 6, 7])
  })

  it("无 perChapter 记录的章节视为待处理", () => {
    const s = state({ queue: [1, 2] })
    expect(deriveRemainingQueue(s)).toEqual([1, 2])
  })
})

describe("de-ai-batch resume — resumeDeAiBatchState", () => {
  it("running（中断残留）→ pending；phase → running；其余状态保留", () => {
    const s = state({
      phase: "paused",
      perChapter: {
        1: { status: "running", attempts: 1 },
        2: { status: "ready", attempts: 1 },
        3: { status: "failed", attempts: 2, lastError: "boom" },
      },
    })
    const resumed = resumeDeAiBatchState(s, () => "2026-08-19T02:00:00.000Z")
    expect(resumed.phase).toBe("running")
    expect(resumed.perChapter[1].status).toBe("pending")
    expect(resumed.perChapter[1].attempts).toBe(1)
    expect(resumed.perChapter[2].status).toBe("ready")
    expect(resumed.perChapter[3].status).toBe("failed")
    expect(resumed.updatedAt).toBe("2026-08-19T02:00:00.000Z")
    expect(s.perChapter[1].status).toBe("running") // 原对象不变（纯函数）
  })
})

describe("de-ai-batch resume — load/save", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("loadDeAiBatchState：status.json 有 de_ai_batch 时返回", async () => {
    const s = state()
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ de_ai_batch: s })
    expect(await loadDeAiBatchState("/p")).toBe(s)
  })

  it("loadDeAiBatchState：无 status 或无字段返回 null", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue(null)
    expect(await loadDeAiBatchState("/p")).toBeNull()
    statusMocks.loadNovelSessionStatus.mockResolvedValue({})
    expect(await loadDeAiBatchState("/p")).toBeNull()
  })

  it("saveDeAiBatchState：经 updateNovelSessionStatus 项目锁 + buildNextStatus 线穿并保存", async () => {
    const s = state()
    statusMocks.buildNextStatus.mockImplementation((base: any, overrides: any) => ({
      ...base,
      ...overrides,
    }))
    statusMocks.updateNovelSessionStatus.mockImplementation(async (_pp: string, mutator: any) => {
      return mutator({ status: "completed" })
    })
    const ok = await saveDeAiBatchState("/p", s)
    expect(ok).toBe(true)
    expect(statusMocks.updateNovelSessionStatus).toHaveBeenCalledWith("/p", expect.any(Function))
    expect(statusMocks.buildNextStatus).toHaveBeenCalledWith(
      { status: "completed" },
      expect.objectContaining({ de_ai_batch: s, status: "completed" }),
    )
  })

  it("saveDeAiBatchState：status.json 不存在返回 false（best-effort）", async () => {
    statusMocks.updateNovelSessionStatus.mockImplementation(async (_pp: string, mutator: any) => {
      return mutator(null)
    })
    expect(await saveDeAiBatchState("/p", state())).toBe(false)
    expect(statusMocks.buildNextStatus).not.toHaveBeenCalled()
  })

  it("updateDeAiBatchState：锁内读取最新 de_ai_batch 并增量落盘，mutator 返回 null 时跳过写入", async () => {
    const initial = state({
      perChapter: { 1: { status: "ready", attempts: 1 } },
    })
    statusMocks.buildNextStatus.mockImplementation((base: any, overrides: any) => ({
      ...base,
      ...overrides,
    }))
    statusMocks.updateNovelSessionStatus.mockImplementation(async (_pp: string, mutator: any) => {
      return mutator({ status: "completed", de_ai_batch: initial })
    })

    const skipped = await updateDeAiBatchState("/p", () => null)
    expect(skipped).toBeNull()
    expect(statusMocks.buildNextStatus).not.toHaveBeenCalled()

    const updated = await updateDeAiBatchState("/p", (current) => {
      if (!current) return null
      return {
        ...current,
        perChapter: {
          ...current.perChapter,
          1: { ...current.perChapter[1], status: "rejected" },
        },
        updatedAt: "2026-08-19T03:00:00.000Z",
      }
    })
    expect(updated?.perChapter[1].status).toBe("rejected")
    expect(statusMocks.buildNextStatus).toHaveBeenCalledTimes(1)
  })
})

describe("DISC-006: resume 状态边界归一化（queue 去重截断 / perChapter 过滤非正整数键 / concurrency 夹紧）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("createDeAiBatchState 过滤非法与重复章节号、截断硬顶并夹紧 concurrency", () => {
    const created = createDeAiBatchState({
      batchId: "de-ai-sanitized",
      queue: [3, 0, -2, 1.5, Number.NaN, DE_AI_BATCH_MAX_CHAPTER_NUMBER + 1, 3, 1, 2, 1],
      concurrency: 99,
      now: () => "2026-12-11T00:00:00.000Z",
    })
    expect(created.queue).toEqual([3, 1, 2])
    expect(created.concurrency).toBe(5)

    const capped = createDeAiBatchState({
      batchId: "de-ai-capped",
      queue: Array.from({ length: DE_AI_BATCH_MAX_QUEUE_LENGTH + 10 }, (_, i) => i + 1),
      concurrency: 0,
    })
    expect(capped.queue).toHaveLength(DE_AI_BATCH_MAX_QUEUE_LENGTH)
    expect(capped.concurrency).toBe(1)
  })

  it("loadDeAiBatchState 与 resumeDeAiBatchState 剔除非正整数/越界 perChapter 与 echoSignatures 键（绝无 NaN 键）", async () => {
    const dirtyState = {
      ...state({
        phase: "paused",
        concurrency: 99,
        queue: [1, 1, 0, -1, 1.5, DE_AI_BATCH_MAX_CHAPTER_NUMBER + 1, 2, 2],
      }),
      perChapter: {
        "1": { status: "running", attempts: 1 },
        "2": { status: "ready", attempts: 1 },
        "abc": { status: "ready", attempts: 1 },
        "NaN": { status: "ready", attempts: 1 },
        "0": { status: "ready", attempts: 1 },
        "-3": { status: "ready", attempts: 1 },
        "../status": { status: "ready", attempts: 1 },
        [String(DE_AI_BATCH_MAX_CHAPTER_NUMBER + 1)]: { status: "ready", attempts: 1 },
      },
      echoSignatures: {
        "1": { paragraphBuckets: [1, 0, 0, 0], sentenceLengthHash: 1, transitionDensityBucket: 0, length: 50, ngramHashes: [] },
        "bad-key": { paragraphBuckets: [1, 0, 0, 0], sentenceLengthHash: 1, transitionDensityBucket: 0, length: 50, ngramHashes: [] },
        "0": { paragraphBuckets: [1, 0, 0, 0], sentenceLengthHash: 1, transitionDensityBucket: 0, length: 50, ngramHashes: [] },
      },
    } as unknown as DeAiBatchState

    statusMocks.loadNovelSessionStatus.mockResolvedValue({ de_ai_batch: dirtyState })
    const loaded = await loadDeAiBatchState("/p")
    expect(loaded).not.toBeNull()
    expect(loaded!.concurrency).toBe(5)
    expect(loaded!.queue).toEqual([1, 2])
    expect(Object.keys(loaded!.perChapter)).toEqual(["1", "2"])
    expect(Object.prototype.hasOwnProperty.call(loaded!.perChapter, "NaN")).toBe(false)
    expect(Object.keys(loaded!.echoSignatures ?? {})).toEqual(["1"])

    const resumed = resumeDeAiBatchState(dirtyState, () => "2026-12-11T01:00:00.000Z")
    expect(resumed.phase).toBe("running")
    expect(resumed.concurrency).toBe(5)
    expect(resumed.queue).toEqual([1, 2])
    expect(Object.keys(resumed.perChapter)).toEqual(["1", "2"])
    expect(resumed.perChapter[1].status).toBe("pending")
    expect(resumed.perChapter[2].status).toBe("ready")
    expect(Object.prototype.hasOwnProperty.call(resumed.perChapter, "NaN")).toBe(false)
    expect(Object.keys(resumed.echoSignatures ?? {})).toEqual(["1"])
    expect(deriveRemainingQueue(dirtyState)).toEqual([1])

    // 全部非法的 echoSignatures 键清洗后不留脏属性
    const onlyBadEcho = sanitizeDeAiBatchState({
      ...state(),
      echoSignatures: {
        "NaN": { paragraphBuckets: [], sentenceLengthHash: 0, transitionDensityBucket: 0, length: 0, ngramHashes: [] },
      } as unknown as DeAiBatchState["echoSignatures"],
    })
    expect(onlyBadEcho.echoSignatures).toBeUndefined()
  })
})
