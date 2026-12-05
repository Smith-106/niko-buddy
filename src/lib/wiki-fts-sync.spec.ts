import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  upsertWikiFtsNative: vi.fn(),
  failImport: false,
}))

vi.mock("@/lib/novel/wiki-fts-native", () => {
  const target = {
    upsertWikiFtsNative: mocks.upsertWikiFtsNative,
  }
  return new Proxy(target, {
    get(t, prop) {
      if (prop === "then") return undefined
      if (prop === "upsertWikiFtsNative" && mocks.failImport) {
        throw new Error("module unavailable")
      }
      return (t as Record<string, unknown>)[prop as string]
    },
  })
})

import { syncWikiFtsAfterWrite } from "./wiki-fts-sync"

describe("syncWikiFtsAfterWrite", () => {
  beforeEach(() => {
    mocks.upsertWikiFtsNative.mockReset()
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
