// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RawCanonEdge } from "../canon/canon-graph-client"

const { getFileSizeMock } = vi.hoisted(() => ({
  getFileSizeMock: vi.fn<(path: string) => Promise<number>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  getFileSize: getFileSizeMock,
}))

import {
  collectSnapshotKnownBy,
  extractFrontmatterString,
  findMatchingPriorEdgeIds,
  isCanonDualWriteEligible,
  isMissingFile,
  parseCanonFactTriple,
  parseFactsSubject,
} from "./chapter-ingest-utils"

function makeEdge(overrides: Partial<RawCanonEdge>): RawCanonEdge {
  return {
    id: "edge-1",
    source_id: "林澈",
    target_id: "旧铁剑",
    predicate: "持有",
    edge_kind: "world_fact",
    valid_at: 1,
    invalid_at: null,
    archived: false,
    modality: "assertive",
    ...overrides,
  } as unknown as RawCanonEdge
}

beforeEach(() => {
  getFileSizeMock.mockReset()
})

describe("chapter-ingest-utils coverage branches", () => {
  it("parseFactsSubject、isCanonDualWriteEligible 与 extractFrontmatterString 覆盖全分支", () => {
    expect(parseFactsSubject("林澈：青云宗弟子")).toBe("林澈")
    expect(parseFactsSubject("暴雨倾盆夜幕降临整座古城一片寂静无人应答")).toBe("暴雨倾盆夜幕降临整座古城一片寂静无人应答")
    expect(parseFactsSubject("一二三四五六七八九十一二三四五六七八九十多余字")).toHaveLength(20)

    expect(isCanonDualWriteEligible({ chapter_status: "final" })).toBe(true)
    expect(isCanonDualWriteEligible({ chapter_status: "accepted" })).toBe(true)
    expect(isCanonDualWriteEligible({ chapter_status: "draft" })).toBe(false)

    // frontmatter 数组转字符串：空数组 -> "" -> null；非空数组 -> 字符串
    expect(extractFrontmatterString("---\ntags: []\n---\n正文", "tags")).toBeNull()
    expect(extractFrontmatterString("---\ntags:\n  - 伏笔\n---\n正文", "tags")).toBe("伏笔")
  })

  it("isMissingFile 覆盖 File/Path does not exist 元数据复核与 UTF-8 错误分支", async () => {
    getFileSizeMock.mockResolvedValueOnce(128)
    expect(await isMissingFile("/proj/ch1.md", new Error("File does not exist: /proj/ch1.md"))).toBe(false)

    getFileSizeMock.mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))
    expect(await isMissingFile("/proj/ch2.md", new Error("Path does not exist: /proj/ch2.md"))).toBe(true)

    getFileSizeMock.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(
      isMissingFile("/proj/ch3.md", new Error("File does not exist: /proj/ch3.md")),
    ).rejects.toThrow("EACCES")

    expect(await isMissingFile("/proj/ch4.md", new Error("INVALID_UTF8: invalid byte"))).toBe(false)
    expect(await isMissingFile("/proj/ch5.md", new Error("Failed to read exact UTF-8 from /proj/ch5.md"))).toBe(false)
  })

  it("collectSnapshotKnownBy 覆盖 extraHolders、snapshot 字段、非字符串/空串与去重保序", () => {
    expect(collectSnapshotKnownBy(null)).toEqual([])
    expect(collectSnapshotKnownBy(undefined, [null, undefined, "", "   "])).toEqual([])
    expect(
      collectSnapshotKnownBy(
        { povCharacter: null, presentCharacters: null, characters: null },
        [" 掌门 "],
      ),
    ).toEqual(["掌门"])

    expect(
      collectSnapshotKnownBy(
        {
          povCharacter: "苏晴",
          presentCharacters: ["林澈", "苏晴", "  ", "周明"],
          characters: ["周明", "阿虎"],
        },
        ["林澈", null, ""],
      ),
    ).toEqual(["林澈", "苏晴", "周明", "阿虎"])
  })

  it("parseCanonFactTriple 覆盖空白、冒号三段、前导动词、属性动词、领属、行内动词与回退路径", () => {
    expect(parseCanonFactTriple("   ", " 旁白 ")).toEqual({
      sourceId: "旁白",
      predicate: "world_fact",
      targetId: "",
    })
    expect(parseCanonFactTriple("", "   ")).toEqual({
      sourceId: "unknown",
      predicate: "world_fact",
      targetId: "",
    })
    expect(parseCanonFactTriple("", null)).toEqual({
      sourceId: "unknown",
      predicate: "world_fact",
      targetId: "",
    })

    // 1) subject:attr:val 及缺失 val 回落
    expect(parseCanonFactTriple("林澈：武器：玄铁剑")).toEqual({
      sourceId: "林澈",
      predicate: "武器",
      targetId: "玄铁剑",
    })
    expect(parseCanonFactTriple("林澈：武器：")).toEqual({
      sourceId: "林澈",
      predicate: "world_fact",
      targetId: "林澈：武器：",
    })

    // 1b) subject:<verb><val>
    expect(parseCanonFactTriple("林澈：持有玄铁剑")).toEqual({
      sourceId: "林澈",
      predicate: "持有",
      targetId: "玄铁剑",
    })

    // 1c) subject:<attr><verb><val>
    expect(parseCanonFactTriple("林澈：配剑名为青冥")).toEqual({
      sourceId: "林澈",
      predicate: "配剑",
      targetId: "青冥",
    })

    // 1d) 冒号后为空 rest / 冒号在索引 0 / 冒号后无动词
    expect(parseCanonFactTriple("林澈：")).toEqual({
      sourceId: "林澈",
      predicate: "world_fact",
      targetId: "林澈：",
    })
    expect(parseCanonFactTriple("：孤立事实")).toEqual({
      sourceId: "：孤立事实",
      predicate: "world_fact",
      targetId: "：孤立事实",
    })
    expect(parseCanonFactTriple("林澈：独自离开客栈")).toEqual({
      sourceId: "林澈",
      predicate: "world_fact",
      targetId: "林澈：独自离开客栈",
    })

    // 2) subject的attr<verb>val
    expect(parseCanonFactTriple("林澈的师父是玄清道人")).toEqual({
      sourceId: "林澈",
      predicate: "师父",
      targetId: "玄清道人",
    })

    // 3) <subject><verb><val>
    expect(parseCanonFactTriple("苏晴位于古城北门")).toEqual({
      sourceId: "苏晴",
      predicate: "位于",
      targetId: "古城北门",
    })

    // 4) 纯回退
    expect(parseCanonFactTriple("暴雨倾盆而下")).toEqual({
      sourceId: "暴雨倾盆而下",
      predicate: "world_fact",
      targetId: "暴雨倾盆而下",
    })
    // possessiveMatch 命中但属性段仅为空白 -> 跳过属格分支回退 inlineVerbMatch
    expect(parseCanonFactTriple("林澈的 是玄铁剑")).toEqual({
      sourceId: "林澈的",
      predicate: "是",
      targetId: "玄铁剑",
    })
  })

  it("findMatchingPriorEdgeIds 覆盖全部过滤条件与同章开关", () => {
    const target = {
      id: "new-edge",
      source_id: "林澈",
      target_id: "玄铁剑",
      predicate: "持有",
      edge_kind: "world_fact",
      modality: "assertive",
    }

    expect(findMatchingPriorEdgeIds([], 5, target)).toEqual([])

    const edges: RawCanonEdge[] = [
      makeEdge({ id: "" }),
      makeEdge({ id: "new-edge" }),
      makeEdge({ id: "excluded" }),
      makeEdge({ id: "archived", archived: true }),
      makeEdge({ id: "invalidated", invalid_at: 3 }),
      makeEdge({ id: "future", valid_at: 6 }),
      makeEdge({ id: "same-ch", valid_at: 5 }),
      makeEdge({ id: "null-valid", valid_at: undefined, edge_kind: undefined, modality: undefined }),
      makeEdge({ id: "empty-mod", valid_at: 2, modality: "" as unknown as RawCanonEdge["modality"] }),
      makeEdge({ id: "wrong-kind", edge_kind: "relationship" as RawCanonEdge["edge_kind"] }),
      makeEdge({ id: "wrong-mod", modality: "belief" }),
      makeEdge({ id: "wrong-src", source_id: "苏晴" }),
      makeEdge({ id: "wrong-pred", predicate: "讨厌" }),
      makeEdge({ id: "same-target", target_id: "玄铁剑" }),
      makeEdge({ id: "hit-earlier", valid_at: 4 }),
      makeEdge({ id: "hit-earlier", valid_at: 4 }),
    ]

    const excludeEdgeIds = new Set(["excluded"])
    expect(findMatchingPriorEdgeIds(edges, 5, target, { excludeEdgeIds })).toEqual([
      "null-valid",
      "empty-mod",
      "hit-earlier",
    ])

    expect(
      findMatchingPriorEdgeIds(edges, 5, target, {
        includeSameChapterConflict: true,
        excludeEdgeIds,
      }),
    ).toEqual(["same-ch", "null-valid", "empty-mod", "hit-earlier"])
  })
})
