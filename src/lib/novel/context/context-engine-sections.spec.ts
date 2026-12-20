// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"

const readFileMock = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>())

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: readFileMock }
})

import { loadBookRulesPromptFragment, loadTimelinePromptFragment } from "./context-engine-sections"

describe("context-engine-sections: timeline & book-rules datasource_error gap reporting (D2.4)", () => {
  beforeEach(() => {
    readFileMock.mockReset()
  })

  it("loadTimelinePromptFragment 在 JSON 损坏、schema 非法或非 ENOENT I/O 错误时上报 datasource_error，ENOENT 静默", async () => {
    const gaps: Array<[string, string]> = []
    const recordGap = (section: string, reason: string) => {
      gaps.push([section, reason])
    }

    // 1) ENOENT → 静默返回 "" 且不记 gap
    readFileMock.mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }))
    expect(await loadTimelinePromptFragment("/proj", undefined, 5, recordGap)).toBe("")
    expect(gaps).toEqual([])

    // 2) schema 非法 → 上报 timeline datasource_error
    readFileMock.mockResolvedValueOnce(JSON.stringify({ version: 99, entries: "bad" }))
    expect(await loadTimelinePromptFragment("/proj", undefined, 5, recordGap)).toBe("")
    expect(gaps).toEqual([["timeline", "datasource_error"]])

    // 3) JSON 损坏 → 上报 timeline datasource_error
    readFileMock.mockResolvedValueOnce("{corrupt-timeline")
    expect(await loadTimelinePromptFragment("/proj", undefined, 5, recordGap)).toBe("")
    expect(gaps).toEqual([
      ["timeline", "datasource_error"],
      ["timeline", "datasource_error"],
    ])
  })

  it("loadBookRulesPromptFragment 在 JSON 损坏或非 ENOENT I/O 错误时上报 datasource_error，ENOENT 静默", async () => {
    const gaps: Array<[string, string]> = []
    const recordGap = (section: string, reason: string) => {
      gaps.push([section, reason])
    }

    // 1) ENOENT → 静默
    readFileMock.mockRejectedValueOnce(Object.assign(new Error("ENOENT: missing"), { code: "ENOENT" }))
    expect(await loadBookRulesPromptFragment("/proj", undefined, recordGap)).toBe("")
    expect(gaps).toEqual([])

    // 2) JSON 损坏 → 上报 bookRules datasource_error
    readFileMock.mockResolvedValueOnce("{corrupt-book-rules")
    expect(await loadBookRulesPromptFragment("/proj", undefined, recordGap)).toBe("")
    expect(gaps).toEqual([["bookRules", "datasource_error"]])

    // 3) schema 非法（合法 JSON 但非 book-rules 对象）→ 上报 bookRules datasource_error
    readFileMock.mockResolvedValueOnce("\uFEFF[]")
    expect(await loadBookRulesPromptFragment("/proj", undefined, recordGap)).toBe("")
    expect(gaps).toEqual([
      ["bookRules", "datasource_error"],
      ["bookRules", "datasource_error"],
    ])

    // 4) EIO 读盘错误 → 上报 bookRules datasource_error
    readFileMock.mockRejectedValueOnce(Object.assign(new Error("EIO: disk failure"), { code: "EIO" }))
    expect(await loadBookRulesPromptFragment("/proj", undefined, recordGap)).toBe("")
    expect(gaps).toEqual([
      ["bookRules", "datasource_error"],
      ["bookRules", "datasource_error"],
      ["bookRules", "datasource_error"],
    ])
  })
})
