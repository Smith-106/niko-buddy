import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  upsertWikiFtsNative: vi.fn(),
  deleteWikiFtsNative: vi.fn(),
  failImport: false,
}))

vi.mock("@/lib/novel/wiki-fts-native", () => {
  const target = {
    upsertWikiFtsNative: mocks.upsertWikiFtsNative,
    deleteWikiFtsNative: mocks.deleteWikiFtsNative,
  }
  return new Proxy(target, {
    get(t, prop) {
      if (prop === "then") return undefined
      if ((prop === "upsertWikiFtsNative" || prop === "deleteWikiFtsNative") && mocks.failImport) {
        throw new Error("module unavailable")
      }
      return (t as Record<string, unknown>)[prop as string]
    },
  })
})

import {
  clearWikiFtsSyncFailures,
  getWikiFtsSyncFailures,
  getWikiFtsSyncStats,
  retryFailedWikiFtsSync,
  syncWikiFtsAfterDelete,
  syncWikiFtsAfterWrite,
} from "./wiki-fts-sync"

describe("syncWikiFtsAfterWrite", () => {
  beforeEach(() => {
    mocks.upsertWikiFtsNative.mockReset()
    mocks.deleteWikiFtsNative.mockReset()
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
    expect(mocks.upsertWikiFtsNative).toHaveBeenNthCalledWith(1, "/p", "/p/QM/a.md")
    expect(mocks.upsertWikiFtsNative).toHaveBeenNthCalledWith(2, "/p", "/p/QM/b.md")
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
    expect(mocks.deleteWikiFtsNative).toHaveBeenNthCalledWith(1, "/p", "/p/wiki/a.md")
    expect(mocks.deleteWikiFtsNative).toHaveBeenNthCalledWith(2, "/p", "/p/wiki/b.md")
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
})
