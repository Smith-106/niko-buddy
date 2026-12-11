// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, it, expect, vi, beforeEach } from "vitest"
import { extractRelationLinks, type GraphNode } from "./wiki-graph"

const fsMocks = vi.hoisted(() => ({
  fileExists: vi.fn<() => Promise<boolean>>(),
  readFile: vi.fn<() => Promise<string>>(),
  createDirectory: vi.fn<() => Promise<void>>(),
  writeFileAtomic: vi.fn<() => Promise<void>>(),
}))

vi.mock("@/commands/fs", () => fsMocks)

import {
  appendRelationToMarkdown,
  connectGraphNodesInWiki,
  formatRelationMarkdownEntry,
  resolveRelationDisplayLabel,
} from "./graph-relation-writer"

function makeNode(id: string, label: string, path = `wiki/characters/${id}.md`): GraphNode {
  return { id, label, path, type: "character", community: 0, linkCount: 1 }
}

describe("graph-relation-writer", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  })

  it("maps known relation keys and sanitizes custom relation labels", () => {
    expect(resolveRelationDisplayLabel("ENEMY_OF")).toBe("敌对")
    expect(resolveRelationDisplayLabel("ALLY_OF")).toBe("合作")
    expect(resolveRelationDisplayLabel("  师徒\n[[测试]] ")).toBe("师徒 测试")
    expect(resolveRelationDisplayLabel("   ")).toBe("影响")
  })

  it("formats markdown entry with canonical relation, unambiguous id|label, and round-trips via extractRelationLinks", () => {
    const plain = formatRelationMarkdownEntry("苏晚", "ALLY_OF", undefined, "su")
    expect(plain.mainLine).toBe("- [[su|苏晚]] — 合作")
    expect(plain.block).toBe("- [[su|苏晚]] — 合作")
    expect(extractRelationLinks(plain.block)).toEqual([{ target: "su", relation: "ALLY_OF" }])

    const detailed = formatRelationMarkdownEntry("苏晚", "ENEMY_OF", "第十二章夺宝结怨")
    expect(detailed.mainLine).toBe("- [[苏晚]] — 敌对")
    expect(detailed.block).toBe("- [[苏晚]] — 敌对\n  - 关联说明：第十二章夺宝结怨")
    expect(extractRelationLinks(detailed.block)).toEqual([{ target: "苏晚", relation: "ENEMY_OF" }])

    // Unknown custom relation text falls back to canonical AFFECTS while preserving custom text in notes
    const custom = formatRelationMarkdownEntry("苏晚", "师徒", "拜入同门", "su")
    expect(custom.mainLine).toBe("- [[su|苏晚]] — 影响")
    expect(custom.block).toBe("- [[su|苏晚]] — 影响\n  - 关联说明：师徒 — 拜入同门")
    expect(extractRelationLinks(custom.block)).toEqual([{ target: "su", relation: "AFFECTS" }])
  })

  it("appends consecutive bullets tightly under existing 人物关系 section and cleans placeholder dash", () => {
    const md = "# 林渊\n\n## 人物关系\n\n-\n\n## 剧情经历\n\n正文。\n"
    const res = appendRelationToMarkdown(md, "苏晚", "ALLY_OF", undefined, "su")
    expect(res.alreadyExists).toBe(false)
    expect(res.content).toContain("## 人物关系\n\n- [[su|苏晚]] — 合作\n\n## 剧情经历")
    expect(res.content).not.toContain("\n-\n")

    const second = appendRelationToMarkdown(res.content, "顾青", "ENEMY_OF", undefined, "gu")
    expect(second.content).toContain("- [[su|苏晚]] — 合作\n- [[gu|顾青]] — 敌对\n\n## 剧情经历")

    const dup = appendRelationToMarkdown(res.content, "苏晚", "ALLY_OF", undefined, "su")
    expect(dup.alreadyExists).toBe(true)
    expect(dup.content).toBe(res.content)
  })

  it("appends a new 关联关系 section when none exists", () => {
    const md = "# 沧澜剑\n\n一柄古剑。\n"
    const res = appendRelationToMarkdown(md, "林渊", "HAS_ITEM")
    expect(res.alreadyExists).toBe(false)
    expect(res.content).toContain("## 关联关系\n\n- [[林渊]] — 持有")
  })

  it("rejects empty targets, empty projectPath, and self-loops", async () => {
    expect(() => formatRelationMarkdownEntry("   ", "ALLY_OF", undefined, "  ")).toThrow()
    const node = makeNode("lin", "林渊")
    await expect(
      connectGraphNodesInWiki({ projectPath: "/book", sourceNode: node, targetNode: node, relation: "ALLY_OF" }),
    ).rejects.toThrow(/itself/i)
    await expect(
      connectGraphNodesInWiki({
        projectPath: "  ",
        sourceNode: node,
        targetNode: makeNode("su", "苏晚"),
        relation: "ALLY_OF",
      }),
    ).rejects.toThrow(/Project path/i)
  })

  it("persists to existing file via writeFileAtomic and skips write on duplicate (legacy & id|label)", async () => {
    const source = makeNode("lin", "林渊")
    const target = makeNode("su", "苏晚")

    fsMocks.fileExists.mockResolvedValueOnce(true)
    fsMocks.readFile.mockResolvedValueOnce("# 林渊\n\n## 人物关系\n\n")
    const first = await connectGraphNodesInWiki({
      projectPath: "/book",
      sourceNode: source,
      targetNode: target,
      relation: "ALLY_OF",
    })
    expect(first.createdFile).toBe(false)
    expect(first.alreadyExists).toBe(false)
    expect(first.relationLine).toBe("- [[su|苏晚]] — 合作")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)

    fsMocks.fileExists.mockResolvedValueOnce(true)
    fsMocks.readFile.mockResolvedValueOnce("# 林渊\n\n## 人物关系\n\n- [[苏晚]] — 合作\n")
    const second = await connectGraphNodesInWiki({
      projectPath: "/book",
      sourceNode: source,
      targetNode: target,
      relation: "ALLY_OF",
    })
    expect(second.alreadyExists).toBe(true)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
  })
})
