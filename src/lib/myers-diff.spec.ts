// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { computeMyersDiff, type DiffChange } from "./myers-diff"
import { computeMyersDiff as novelReexportedComputeMyersDiff } from "./novel/tools/diff"

function reconstructOriginalLines(changes: readonly DiffChange[]): string {
  return changes
    .filter((c) => c.type !== "insert")
    .map((c) => c.text)
    .join("\n")
}

function reconstructReplacementLines(changes: readonly DiffChange[]): string {
  return changes
    .filter((c) => c.type !== "delete")
    .map((c) => c.text)
    .join("\n")
}

describe("myers-diff (REV2-027 shared pure algorithm)", () => {
  it("handles empty inputs, identical text, and line-level insert/delete/replace", () => {
    expect(computeMyersDiff("", "")).toEqual([])
    expect(computeMyersDiff("", "新增首行\n新增次行")).toEqual([
      { type: "insert", text: "新增首行\n新增次行" },
    ])
    expect(computeMyersDiff("删除首行\n删除次行", "")).toEqual([
      { type: "delete", text: "删除首行\n删除次行" },
    ])
    expect(computeMyersDiff("一致行", "一致行")).toEqual([{ type: "equal", text: "一致行" }])

    const original = "开头\n旧段一\n保留段\n旧段二\n结尾"
    const replacement = "开头\n新段一\n保留段\n插入段\n结尾"
    const changes = computeMyersDiff(original, replacement)
    expect(reconstructOriginalLines(changes)).toBe(original)
    expect(reconstructReplacementLines(changes)).toBe(replacement)
  })

  it("preserves prefix/suffix and falls back linearly when edit distance exceeds guard", () => {
    const prefix = ["公共前缀一", "公共前缀二"]
    const suffix = ["公共后缀一", "公共后缀二"]
    const left = Array.from({ length: 1300 }, (_, i) => `左独有-${i}`)
    const right = Array.from({ length: 1300 }, (_, i) => `右独有-${i}`)
    const original = [...prefix, ...left, ...suffix].join("\n")
    const replacement = [...prefix, ...right, ...suffix].join("\n")

    const changes = computeMyersDiff(original, replacement)
    expect(reconstructOriginalLines(changes)).toBe(original)
    expect(reconstructReplacementLines(changes)).toBe(replacement)
    expect(changes[0]).toEqual({ type: "equal", text: prefix.join("\n") })
    expect(changes[changes.length - 1]).toEqual({ type: "equal", text: suffix.join("\n") })
  })

  it("re-exports the exact same computeMyersDiff reference from src/lib/novel/tools/diff.ts", () => {
    expect(novelReexportedComputeMyersDiff).toBe(computeMyersDiff)
  })
})
