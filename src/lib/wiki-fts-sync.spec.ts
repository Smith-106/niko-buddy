import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  upsertWikiFtsNative: vi.fn(),
  deleteWikiFtsNative: vi.fn(),
  isTauri: vi.fn(() => false),
  failImport: false,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: mocks.isTauri,
}))

function createWikiFtsNativeProxy<T extends Record<string, unknown>>(target: T): T {
  return new Proxy(target, {
    get(t, prop) {
      if (prop === "then") return undefined
      if ((prop === "upsertWikiFtsNative" || prop === "deleteWikiFtsNative") && mocks.failImport) {
        throw new Error("module unavailable")
      }
      if (
        (prop === "upsertWikiFtsNative" || prop === "deleteWikiFtsNative") &&
        (mocks as { missingHandler?: boolean }).missingHandler
      ) {
        return "not-a-function"
      }
      if (prop === "upsertWikiFtsNative") return mocks.upsertWikiFtsNative
      if (prop === "deleteWikiFtsNative") return mocks.deleteWikiFtsNative
      return Reflect.get(t, prop)
    },
  })
}

vi.mock("@/lib/novel/context/wiki-fts-native", () =>
  createWikiFtsNativeProxy({
    upsertWikiFtsNative: mocks.upsertWikiFtsNative,
    deleteWikiFtsNative: mocks.deleteWikiFtsNative,
  }),
)

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return createWikiFtsNativeProxy(actual)
})

import {
  clearWikiFtsSyncFailures,
  getWikiFtsSyncFailures,
  getWikiFtsSyncStats,
  retryFailedWikiFtsSync,
  startWikiFtsRetryScheduler,
  stopWikiFtsRetryScheduler,
  syncWikiFtsAfterDelete,
  syncWikiFtsAfterWrite,
} from "./wiki-fts-sync"

describe("syncWikiFtsAfterWrite", () => {
  beforeEach(() => {
    mocks.upsertWikiFtsNative.mockReset()
    mocks.deleteWikiFtsNative.mockReset()
    mocks.isTauri.mockReset()
    mocks.isTauri.mockReturnValue(false)
    mocks.failImport = false
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("projectPath 为空或 filePaths 为空时直接早退且不调用原生 FTS", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    await syncWikiFtsAfterWrite(null, ["/p/QM/a.md"])
    await syncWikiFtsAfterWrite("   ", ["/p/QM/a.md"])
    await syncWikiFtsAfterWrite("/p", [])
    expect(mocks.upsertWikiFtsNative).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("成功批量增量写入时逐个调用 upsertWikiFtsNative 且不打警告，忽略空白文件路径", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.upsertWikiFtsNative.mockResolvedValue({
      updated: true,
      skippedDraft: false,
      relPath: "a.md",
      virtualPath: "/p/QM/a.md",
    })

    await syncWikiFtsAfterWrite("/p", ["", "  ", "/p/QM/a.md", "/p/QM/b.md"])
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(2)
    expect(mocks.upsertWikiFtsNative).toHaveBeenNthCalledWith(1, "/p", "/p/QM/a.md", { throwOnError: true })
    expect(mocks.upsertWikiFtsNative).toHaveBeenNthCalledWith(2, "/p", "/p/QM/b.md", { throwOnError: true })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("upsertWikiFtsNative 返回 null（如非 Tauri 环境）时不额外告警", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.upsertWikiFtsNative.mockResolvedValueOnce(null)
    await syncWikiFtsAfterWrite("/p", ["/p/QM/a.md"])
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(1)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("单个文件同步 reject 时记录 warn 日志并继续处理后续文件，永不抛错", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.upsertWikiFtsNative
      .mockRejectedValueOnce(new Error("fts locked"))
      .mockResolvedValueOnce({ updated: true, skippedDraft: false, relPath: "b.md", virtualPath: "/p/QM/b.md" })

    await expect(
      syncWikiFtsAfterWrite("/p", ["/p/QM/a.md", "/p/QM/b.md"]),
    ).resolves.toBeUndefined()

    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalledWith(
      "[wiki-fts] 增量索引同步失败（不阻断保存）:",
      "fts locked",
    )
  })

  it("动态 import 失败时记录 warn 日志并安全退出", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.failImport = true

    await expect(syncWikiFtsAfterWrite("/p", ["/p/QM/a.md"])).resolves.toBeUndefined()

    expect(mocks.upsertWikiFtsNative).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(
      "[wiki-fts] 增量索引同步失败（不阻断保存）:",
      "module unavailable",
    )
  })
})

describe("syncWikiFtsAfterDelete", () => {
  beforeEach(() => {
    mocks.upsertWikiFtsNative.mockReset()
    mocks.deleteWikiFtsNative.mockReset()
    mocks.isTauri.mockReset()
    mocks.isTauri.mockReturnValue(false)
    mocks.failImport = false
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("projectPath 为空或 filePaths 为空时早退且不调用 deleteWikiFtsNative", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    await syncWikiFtsAfterDelete(undefined, ["/p/wiki/a.md"])
    await syncWikiFtsAfterDelete(" ", ["/p/wiki/a.md"])
    await syncWikiFtsAfterDelete("/p", [])
    expect(mocks.deleteWikiFtsNative).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("批量删除时跳过空白路径并逐个调用 deleteWikiFtsNative", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.deleteWikiFtsNative.mockResolvedValue({ deleted: true, relPath: "a.md" })

    await syncWikiFtsAfterDelete("/p", ["", "/p/wiki/a.md", "  ", "/p/wiki/b.md"])
    expect(mocks.deleteWikiFtsNative).toHaveBeenCalledTimes(2)
    expect(mocks.deleteWikiFtsNative).toHaveBeenNthCalledWith(1, "/p", "/p/wiki/a.md", { throwOnError: true })
    expect(mocks.deleteWikiFtsNative).toHaveBeenNthCalledWith(2, "/p", "/p/wiki/b.md", { throwOnError: true })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("单个文件删除 reject 时记 warn 并继续处理后续文件", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.deleteWikiFtsNative
      .mockRejectedValueOnce(new Error("delete locked"))
      .mockResolvedValueOnce({ deleted: true, relPath: "b.md" })

    await expect(syncWikiFtsAfterDelete("/p", ["/p/wiki/a.md", "/p/wiki/b.md"])).resolves.toBeUndefined()
    expect(mocks.deleteWikiFtsNative).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalledWith("[wiki-fts] 增量索引删除失败（不阻断删除）:", "delete locked")
  })

  it("动态 import 失败时记 warn 并安全退出", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.failImport = true

    await expect(syncWikiFtsAfterDelete("/p", ["/p/wiki/a.md"])).resolves.toBeUndefined()
    expect(mocks.deleteWikiFtsNative).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith("[wiki-fts] 增量索引删除失败（不阻断删除）:", "module unavailable")
  })
})

describe("W7-3: wiki-fts-sync 失败队列与补偿重试", () => {
  beforeEach(() => {
    mocks.upsertWikiFtsNative.mockReset()
    mocks.deleteWikiFtsNative.mockReset()
    mocks.isTauri.mockReset()
    mocks.isTauri.mockReturnValue(false)
    mocks.failImport = false
    clearWikiFtsSyncFailures()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearWikiFtsSyncFailures()
  })

  it("单文件失败与模块 import 失败均入队去重累次，后续成功自动清除并记录恢复计数", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const statsBefore = getWikiFtsSyncStats()
    mocks.upsertWikiFtsNative.mockRejectedValue(new Error("io locked"))

    await syncWikiFtsAfterWrite("/p1", ["/p1/a.md"])
    await syncWikiFtsAfterWrite("/p1", ["/p1/a.md"])
    expect(getWikiFtsSyncFailures("/p1")).toHaveLength(1)
    expect(getWikiFtsSyncFailures("/p1")[0]).toMatchObject({
      projectPath: "/p1",
      filePath: "/p1/a.md",
      op: "upsertWikiFtsNative",
      error: "io locked",
      attempts: 2,
    })

    mocks.failImport = true
    await syncWikiFtsAfterDelete("/p2", ["/p2/b.md", "   "])
    expect(getWikiFtsSyncFailures("/p2")).toHaveLength(1)
    expect(getWikiFtsSyncFailures("/p2")[0]).toMatchObject({ op: "deleteWikiFtsNative", error: "module unavailable" })

    mocks.failImport = false
    mocks.upsertWikiFtsNative.mockResolvedValue({ ok: true })
    mocks.deleteWikiFtsNative.mockResolvedValue({ ok: true })
    const retryRes = await retryFailedWikiFtsSync("/p1")
    expect(retryRes).toEqual({ attempted: 1, succeeded: 1, remaining: 0 })
    expect(getWikiFtsSyncFailures("/p1")).toHaveLength(0)
    expect(getWikiFtsSyncFailures("/p2")).toHaveLength(1)

    const statsAfter = getWikiFtsSyncStats()
    expect(statsAfter.totalFailuresRecorded - statsBefore.totalFailuresRecorded).toBe(3)
    expect(statsAfter.totalRecovered - statsBefore.totalRecovered).toBe(1)

    await retryFailedWikiFtsSync()
    expect(getWikiFtsSyncFailures()).toHaveLength(0)
    expect(await retryFailedWikiFtsSync()).toEqual({ attempted: 0, succeeded: 0, remaining: 0 })
  })

  it("失败队列超过上限 200 条时驱逐最旧记录并更新 evictedCount", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const statsBefore = getWikiFtsSyncStats()
    mocks.upsertWikiFtsNative.mockRejectedValue(new Error("disk full"))
    const paths = Array.from({ length: 205 }, (_, i) => `/p-cap/file-${i}.md`)

    await syncWikiFtsAfterWrite("/p-cap", paths)
    const statsAfter = getWikiFtsSyncStats()
    const failures = getWikiFtsSyncFailures("/p-cap")
    expect(failures).toHaveLength(200)
    expect(failures.some((f) => f.filePath === "/p-cap/file-0.md")).toBe(false)
    expect(failures.some((f) => f.filePath === "/p-cap/file-204.md")).toBe(true)
    expect(statsAfter.evictedCount - statsBefore.evictedCount).toBe(5)
  })

  it("DEF-W2-052: Tauri 运行时返回 null 视为同步失败入队，且重试持续返回 null 不误增 totalRecovered", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.isTauri.mockReturnValue(true)
    const statsBefore = getWikiFtsSyncStats()
    mocks.upsertWikiFtsNative.mockResolvedValue(null)
    mocks.deleteWikiFtsNative.mockResolvedValue(null)

    await syncWikiFtsAfterWrite("/p-tauri", ["/p-tauri/wiki/a.md"])
    await syncWikiFtsAfterDelete("/p-tauri", ["/p-tauri/wiki/b.md"])
    expect(getWikiFtsSyncFailures("/p-tauri")).toHaveLength(2)

    const retryStillFail = await retryFailedWikiFtsSync("/p-tauri")
    expect(retryStillFail).toEqual({ attempted: 2, succeeded: 0, remaining: 2 })
    expect(getWikiFtsSyncStats().totalRecovered).toBe(statsBefore.totalRecovered)
  })
})

describe("wiki-fts-sync 处理器校验与按项目清理边界", () => {
  it("原生处理器不是函数时记录失败并告警", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { syncWikiFtsAfterWrite, clearWikiFtsSyncFailures } = await import("./wiki-fts-sync")
    clearWikiFtsSyncFailures("/p-handler")
    ;(mocks as { missingHandler?: boolean }).missingHandler = true
    try {
      await syncWikiFtsAfterWrite("/p-handler", ["/p-handler/a.md"])
      const recorded = getWikiFtsSyncFailures("/p-handler")
      expect(recorded).toHaveLength(1)
      expect(recorded[0].error).toContain("handler unavailable")
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      ;(mocks as { missingHandler?: boolean }).missingHandler = false
      clearWikiFtsSyncFailures("/p-handler")
      warnSpy.mockRestore()
    }
  })

  it("clearWikiFtsSyncFailures 支持按项目选择性清理与全量清空", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { syncWikiFtsAfterWrite, clearWikiFtsSyncFailures } = await import("./wiki-fts-sync")
    clearWikiFtsSyncFailures()
    mocks.upsertWikiFtsNative.mockRejectedValue(new Error("io fail"))
    try {
      await syncWikiFtsAfterWrite("/projA", ["/projA/a.md"])
      await syncWikiFtsAfterWrite("/projB", ["/projB/b.md"])
      expect(getWikiFtsSyncFailures("/projA")).toHaveLength(1)
      expect(getWikiFtsSyncFailures("/projB")).toHaveLength(1)

      expect(clearWikiFtsSyncFailures("/projA/")).toBe(1)
      expect(getWikiFtsSyncFailures("/projA")).toHaveLength(0)
      expect(getWikiFtsSyncFailures("/projB")).toHaveLength(1)

      expect(clearWikiFtsSyncFailures()).toBe(1)
      expect(getWikiFtsSyncFailures()).toHaveLength(0)
    } finally {
      clearWikiFtsSyncFailures()
      warnSpy.mockRestore()
    }
  })
})

describe("startWikiFtsRetryScheduler / stopWikiFtsRetryScheduler 有界自动退避重试", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    mocks.upsertWikiFtsNative.mockReset()
    mocks.deleteWikiFtsNative.mockReset()
    mocks.isTauri.mockReset()
    mocks.isTauri.mockReturnValue(false)
    mocks.failImport = false
  })

  afterEach(() => {
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("队列为空时不立即触发重试；入队失败后按 2x 退避直至上限，恢复后重置退避间隔", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.upsertWikiFtsNative.mockRejectedValue(new Error("sqlite busy"))

    const stop = startWikiFtsRetryScheduler("/p-backoff", {
      baseIntervalMs: 1_000,
      maxBackoffMs: 4_000,
      maxAttemptsPerEntry: 6,
    })

    // 启动时队列为空，不立即执行重试
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.upsertWikiFtsNative).not.toHaveBeenCalled()

    // 写入失败入队（attempts = 1）
    await syncWikiFtsAfterWrite("/p-backoff", ["/p-backoff/QM/a.md"])
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(1)
    mocks.upsertWikiFtsNative.mockClear()

    // 第 1 次周期触发（+1000ms）→ 失败（attempts = 2），退避变为 2000ms
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(1)
    expect(getWikiFtsSyncFailures("/p-backoff")[0]?.attempts).toBe(2)

    // 仅过 1000ms 不应触发，再过 1000ms（累计 2000ms）触发第 2 次 → 失败（attempts = 3），退避变为 4000ms
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(2)
    expect(getWikiFtsSyncFailures("/p-backoff")[0]?.attempts).toBe(3)

    // 退避上限为 4000ms：再过 3999ms 未触发，满 4000ms 触发第 3 次 → 恢复成功，退避重置回 1000ms
    mocks.upsertWikiFtsNative.mockResolvedValue({
      updated: true,
      skippedDraft: false,
      relPath: "a.md",
      virtualPath: "/p-backoff/QM/a.md",
    })
    await vi.advanceTimersByTimeAsync(3_999)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(3)
    expect(getWikiFtsSyncFailures("/p-backoff")).toHaveLength(0)

    // 恢复后再次出现新失败，应在重置后的 baseIntervalMs (1000ms) 内被重试
    mocks.upsertWikiFtsNative.mockRejectedValueOnce(new Error("transient"))
    await syncWikiFtsAfterWrite("/p-backoff", ["/p-backoff/QM/b.md"])
    mocks.upsertWikiFtsNative.mockClear()
    mocks.upsertWikiFtsNative.mockResolvedValueOnce({
      updated: true,
      skippedDraft: false,
      relPath: "b.md",
      virtualPath: "/p-backoff/QM/b.md",
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(1)
    expect(getWikiFtsSyncFailures("/p-backoff")).toHaveLength(0)

    stop()
  })

  it("启动时若已有可重试失败项立即非阻塞重试，达到 maxAttemptsPerEntry 后停止自动重试并仅告警一次", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.upsertWikiFtsNative.mockRejectedValue(new Error("corrupt db"))

    // 预置 1 条失败记录（attempts = 1）
    await syncWikiFtsAfterWrite("/p-cap-auto", ["/p-cap-auto/QM/ch1.md"])
    mocks.upsertWikiFtsNative.mockClear()
    warnSpy.mockClear()

    // maxAttemptsPerEntry = 3：启动立即重试（attempts -> 2），下个周期重试（attempts -> 3 触顶）
    const stop = startWikiFtsRetryScheduler("/p-cap-auto", {
      baseIntervalMs: 1_000,
      maxBackoffMs: 2_000,
      maxAttemptsPerEntry: 3,
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(1)
    expect(getWikiFtsSyncFailures("/p-cap-auto")[0]?.attempts).toBe(2)

    // 失败后退避为 2000ms，触发第 3 次（attempts -> 3 达到上限）
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(2)
    expect(getWikiFtsSyncFailures("/p-cap-auto")[0]?.attempts).toBe(3)

    // 后续多个周期不再自动重试该达上限项，记录仍保留在失败队列与统计中，且上限提示只告警一次
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(2)
    expect(getWikiFtsSyncFailures("/p-cap-auto")).toHaveLength(1)
    expect(getWikiFtsSyncStats().pendingFailureCount).toBeGreaterThanOrEqual(1)

    const exhaustedWarns = warnSpy.mock.calls.filter(
      (args) => typeof args[0] === "string" && args[0].includes("自动补偿重试已达上限"),
    )
    expect(exhaustedWarns).toHaveLength(1)

    stop()
  })

  it("切换项目会替换旧调度器且旧 stop 句柄不影响新调度器，同时具备在途防重入保护", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.upsertWikiFtsNative.mockRejectedValue(new Error("io err"))

    await syncWikiFtsAfterWrite("/proj-a", ["/proj-a/QM/a.md"])
    await syncWikiFtsAfterWrite("/proj-b", ["/proj-b/QM/b.md"])
    mocks.upsertWikiFtsNative.mockClear()

    let releaseSlow!: () => void
    const slowPromise = new Promise<null>((resolve) => {
      releaseSlow = () => resolve(null)
    })
    mocks.upsertWikiFtsNative.mockImplementationOnce(() => slowPromise)

    const stopA = startWikiFtsRetryScheduler("/proj-a", {
      baseIntervalMs: 1_000,
      maxBackoffMs: 4_000,
      maxAttemptsPerEntry: 5,
    })

    // 首次重试正在进行中时推进时间，不应触发并发重叠重试
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.upsertWikiFtsNative).toHaveBeenCalledTimes(1)

    // 切换至项目 B，替换旧调度器；随后再调过期 stopA 不得停掉项目 B 调度器
    mocks.upsertWikiFtsNative.mockResolvedValue({
      updated: true,
      skippedDraft: false,
      relPath: "b.md",
      virtualPath: "/proj-b/QM/b.md",
    })
    const stopB = startWikiFtsRetryScheduler("/proj-b", {
      baseIntervalMs: 1_000,
      maxBackoffMs: 4_000,
      maxAttemptsPerEntry: 5,
    })
    stopA()

    await vi.advanceTimersByTimeAsync(0)
    expect(getWikiFtsSyncFailures("/proj-b")).toHaveLength(0)

    // 放行旧项目 A 的慢请求，确保旧调度器已停不会继续排期
    releaseSlow()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(
      mocks.upsertWikiFtsNative.mock.calls.filter((c) => c[0] === "/proj-a"),
    ).toHaveLength(1)

    // 空项目路径直接停止旧调度器并返回无副作用停止句柄
    const noopStop = startWikiFtsRetryScheduler("   ")
    noopStop()
    stopB()
  })
})
