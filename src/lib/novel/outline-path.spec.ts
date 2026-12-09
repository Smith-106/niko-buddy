import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  fileExists: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: mocks.fileExists,
  }
})

import { getUniqueOutlinePath } from "./outline-path"

beforeEach(() => {
  vi.clearAllMocks()
})

describe("getUniqueOutlinePath", () => {
  it("returns the first path when free", async () => {
    mocks.fileExists.mockResolvedValue(false)
    await expect(getUniqueOutlinePath("/p", "ch1.md")).resolves.toBe("/p/ch1.md")
    expect(mocks.fileExists).toHaveBeenCalledWith("/p/ch1.md")
  })

  it("appends -2..-N suffixes until a free name is found", async () => {
    mocks.fileExists
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
    await expect(getUniqueOutlinePath("/p", "ch1.md")).resolves.toBe("/p/ch1-3.md")
  })

  it("handles extensionless names", async () => {
    mocks.fileExists
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
    await expect(getUniqueOutlinePath("/p", "outline")).resolves.toBe("/p/outline-2")
  })

  it("falls back to a Date.now() suffix after exhausting 2..99", async () => {
    mocks.fileExists.mockResolvedValue(true)
    const now = Date.now()
    vi.spyOn(Date, "now").mockReturnValue(now)
    await expect(getUniqueOutlinePath("/p", "ch.md")).resolves.toBe(`/p/ch-${now}.md`)
  })
})
