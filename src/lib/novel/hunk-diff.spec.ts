import { describe, expect, it } from "vitest"
import { applyHunkDecisions, buildDiffHunks, summarizeHunkDecisions } from "./hunk-diff"

describe("hunk-diff", () => {
  it("空文本与完全一致文本均保持精确往返", () => {
    expect(buildDiffHunks("", "")).toEqual([])
    expect(applyHunkDecisions([], {})).toBe("")

    const same = buildDiffHunks("第一行\n第二行", "第一行\n第二行")
    expect(same).toHaveLength(1)
    expect(same[0]?.kind).toBe("equal")
    expect(summarizeHunkDecisions(same, {})).toEqual({ total: 0, accepted: 0, rejected: 0 })
    expect(applyHunkDecisions(same, {})).toBe("第一行\n第二行")
  })

  it("纯新增与纯删除文本均能按 accept / reject 精确还原", () => {
    const insertOnly = buildDiffHunks("", "新增甲\n新增乙")
    expect(applyHunkDecisions(insertOnly, {}, "accept")).toBe("新增甲\n新增乙")
    expect(applyHunkDecisions(insertOnly, {}, "reject")).toBe("")

    const deleteOnly = buildDiffHunks("旧甲\n旧乙", "")
    expect(applyHunkDecisions(deleteOnly, {}, "accept")).toBe("")
    expect(applyHunkDecisions(deleteOnly, {}, "reject")).toBe("旧甲\n旧乙")
  })

  it("多块混合变更支持逐块独立选择 accept / reject 且全选往返无损", () => {
    const original = [
      "开头不变",
      "第一处旧文本",
      "中间锚点一",
      "中间锚点二",
      "第二处旧文本",
      "结尾不变",
    ].join("\n")

    const modified = [
      "开头不变",
      "第一处新文本A",
      "第一处新文本B",
      "中间锚点一",
      "中间锚点二",
      "第二处新文本",
      "结尾不变",
    ].join("\n")

    const hunks = buildDiffHunks(original, modified)
    const changes = hunks.filter((h) => h.kind === "change")
    expect(changes).toHaveLength(2)
    expect(changes.map((c) => c.id)).toEqual(["hunk-1", "hunk-2"])

    // 全接受 === modified；全拒绝 === original
    expect(applyHunkDecisions(hunks, {}, "accept")).toBe(modified)
    expect(applyHunkDecisions(hunks, {}, "reject")).toBe(original)

    // 混合：接受第 1 块，拒绝第 2 块
    const decisions = { "hunk-1": "accept" as const, "hunk-2": "reject" as const }
    expect(summarizeHunkDecisions(hunks, decisions)).toEqual({
      total: 2,
      accepted: 1,
      rejected: 1,
    })
    expect(applyHunkDecisions(hunks, decisions)).toBe([
      "开头不变",
      "第一处新文本A",
      "第一处新文本B",
      "中间锚点一",
      "中间锚点二",
      "第二处旧文本",
      "结尾不变",
    ].join("\n"))
  })

  it("超过 MAX_LCS_CELLS 阈值时平稳退化为单块替换而不 OOM，且往返无损", () => {
    const origLines = Array.from({ length: 520 }, (_, i) => `orig-${i}`)
    const modLines = Array.from({ length: 520 }, (_, i) => `mod-${i}`)
    const original = origLines.join("\n")
    const modified = modLines.join("\n")

    const hunks = buildDiffHunks(original, modified)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]?.kind).toBe("change")
    expect(applyHunkDecisions(hunks, {}, "accept")).toBe(modified)
    expect(applyHunkDecisions(hunks, {}, "reject")).toBe(original)
  })

  it("中段原文多于新文（尾部残留删除行）时仍精确往返", () => {
    const original = "头\n删1\n删2\n删3\n尾"
    const modified = "头\n替1\n尾"
    const hunks = buildDiffHunks(original, modified)
    expect(applyHunkDecisions(hunks, {}, "accept")).toBe(modified)
    expect(applyHunkDecisions(hunks, {}, "reject")).toBe(original)
  })
})
