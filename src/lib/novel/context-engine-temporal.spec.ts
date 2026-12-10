import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  listDirectory: vi.fn(),
  getFileModifiedTime: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    listDirectory: fsMocks.listDirectory,
    getFileModifiedTime: fsMocks.getFileModifiedTime,
  }
})

import { createBuildReadCache } from "./context-engine-temporal"

describe("context-engine-temporal BuildReadCache (REV-031)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("非 exact 读取等待在途 exactUtf8 读取遇到 INVALID_UTF8 时回退走 lossy 读取", async () => {
    let rejectExact!: (err: unknown) => void
    fsMocks.readFile.mockImplementation((_path: string, opts?: { exactUtf8?: boolean }) => {
      if (opts?.exactUtf8) {
        return new Promise<string>((_resolve, reject) => {
          rejectExact = reject
        })
      }
      return Promise.resolve("lossy-\uFFFD-content")
    })

    const cache = createBuildReadCache()
    const exactPromise = cache.readFile("/proj/wiki/chapters/ch1.md", { exactUtf8: true })
    const lossyPromise = cache.readFile("/proj/wiki/chapters/ch1.md")

    rejectExact(new Error("INVALID_UTF8: '/proj/wiki/chapters/ch1.md' contains invalid UTF-8"))

    await expect(exactPromise).rejects.toThrow("INVALID_UTF8")
    await expect(lossyPromise).resolves.toBe("lossy-\uFFFD-content")
    expect(fsMocks.readFile).toHaveBeenCalledTimes(2)
    expect(fsMocks.readFile).toHaveBeenNthCalledWith(1, "/proj/wiki/chapters/ch1.md", { exactUtf8: true })
    expect(fsMocks.readFile).toHaveBeenNthCalledWith(2, "/proj/wiki/chapters/ch1.md")
  })

  it("非 exact 读取等待在途 exactUtf8 读取遇到 invalid utf-8 变体错误同样回退 lossy 读取", async () => {
    let rejectExact!: (err: unknown) => void
    fsMocks.readFile.mockImplementation((_path: string, opts?: { exactUtf8?: boolean }) => {
      if (opts?.exactUtf8) {
        return new Promise<string>((_resolve, reject) => {
          rejectExact = reject
        })
      }
      return Promise.resolve("fallback-ok")
    })

    const cache = createBuildReadCache()
    const exactPromise = cache.readFile("/proj/wiki/chapters/ch2.md", { exactUtf8: true })
    const lossyPromise = cache.readFile("/proj/wiki/chapters/ch2.md")

    rejectExact(new Error("stream did not contain valid UTF-8: invalid utf-8 sequence"))

    await expect(exactPromise).rejects.toThrow("invalid utf-8")
    await expect(lossyPromise).resolves.toBe("fallback-ok")
    expect(fsMocks.readFile).toHaveBeenCalledTimes(2)
  })

  it("非 exact 读取等待在途 exactUtf8 读取遇到 ENOENT 时直接重抛，不重复发起 readFile", async () => {
    let rejectExact!: (err: unknown) => void
    fsMocks.readFile.mockImplementation((_path: string, opts?: { exactUtf8?: boolean }) => {
      if (opts?.exactUtf8) {
        return new Promise<string>((_resolve, reject) => {
          rejectExact = reject
        })
      }
      return Promise.resolve("should-not-be-called")
    })

    const cache = createBuildReadCache()
    const exactPromise = cache.readFile("/proj/wiki/chapters/missing.md", { exactUtf8: true })
    const lossyPromise = cache.readFile("/proj/wiki/chapters/missing.md")

    rejectExact(new Error("ENOENT: no such file or directory"))

    await expect(exactPromise).rejects.toThrow("ENOENT")
    await expect(lossyPromise).rejects.toThrow("ENOENT")
    expect(fsMocks.readFile).toHaveBeenCalledTimes(1)
  })
})
