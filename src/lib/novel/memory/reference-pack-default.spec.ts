import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  resolveReferencePackPath: vi.fn(),
  loggerWarn: vi.fn(),
}))

vi.mock("./reference-pack-reader", () => ({
  resolveReferencePackPath: mocks.resolveReferencePackPath,
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: mocks.loggerWarn,
    },
  }
})

import { resolveBuildReferencePackPath } from "./reference-pack-default"

describe("resolveBuildReferencePackPath", () => {
  beforeEach(() => {
    mocks.resolveReferencePackPath.mockReset()
    mocks.loggerWarn.mockReset()
  })

  it("显式传入 referencePackPath 时直接返回而不触发默认探测", async () => {
    const out = await resolveBuildReferencePackPath("/proj/book", "/custom/pack.sqlite")
    expect(out).toBe("/custom/pack.sqlite")
    expect(mocks.resolveReferencePackPath).not.toHaveBeenCalled()
  })

  it("未显式传入时调用 resolveReferencePackPath 并返回探测到的路径", async () => {
    mocks.resolveReferencePackPath.mockResolvedValueOnce("/proj/packs/default.sqlite")
    const out = await resolveBuildReferencePackPath("/proj/book", undefined)
    expect(mocks.resolveReferencePackPath).toHaveBeenCalledWith({ projectPath: "/proj/book" })
    expect(out).toBe("/proj/packs/default.sqlite")
    expect(mocks.loggerWarn).not.toHaveBeenCalled()
  })

  it("默认探测返回 null 时安全降级为 undefined", async () => {
    mocks.resolveReferencePackPath.mockResolvedValueOnce(null)
    const out = await resolveBuildReferencePackPath("/proj/book", undefined)
    expect(out).toBeUndefined()
    expect(mocks.loggerWarn).not.toHaveBeenCalled()
  })

  it("默认探测抛错时记录 warn 日志并安全降级为 undefined", async () => {
    mocks.resolveReferencePackPath.mockRejectedValueOnce(new Error("probe io error"))
    const out = await resolveBuildReferencePackPath("/proj/book", undefined)
    expect(out).toBeUndefined()
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "Novel Context",
      "[resolveBuildReferencePackPath] 默认参考包解析失败，降级为空",
      { error: "probe io error" },
    )
  })
})
