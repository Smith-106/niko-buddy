// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import {
  applyEntityRenameBundle,
  buildEntityRenamePreview,
  topologicalSortSettingItems,
  type SettingIncrementItem,
} from "./entity-rename-propagation"

describe("entity-rename-propagation (W2-2)", () => {
  describe("topologicalSortSettingItems", () => {
    it("sorts strictly by tier (character/worldview -> organization -> relation) and resolves aliases & intra-tier deps", () => {
      const items: SettingIncrementItem[] = [
        {
          id: "rel-1",
          category: "relation",
          name: "师徒关系",
          references: ["风哥", "青云宗", "未知角色"],
        },
        {
          id: "org-1",
          category: "organization",
          name: "青云宗",
          references: ["林风"],
        },
        {
          id: "char-2",
          category: "character",
          name: "叶轻眉",
          references: ["风哥"],
        },
        {
          id: "char-3",
          category: "character",
          name: "苏长风",
          references: ["风哥"],
        },
        {
          id: "char-1",
          category: "character",
          name: "林风",
          aliases: ["风哥", "林师兄"],
          references: ["char-1"], // 自引用应忽略
        },
        {
          id: "world-1",
          category: "worldview",
          name: "九州灵脉",
        },
      ]

      const res = topologicalSortSettingItems(items)
      expect(res.sorted.map((i) => i.id)).toEqual([
        "char-1",
        "char-2",
        "char-3",
        "world-1",
        "org-1",
        "rel-1",
      ])
      expect(res.aliasToCanonicalId["风哥"]).toBe("char-1")
      expect(res.aliasToCanonicalId["林风"]).toBe("char-1")
      expect(res.unresolvedRefs).toEqual([{ itemId: "rel-1", reference: "未知角色" }])
    })

    it("preserves all items without crashing when an intra-tier cycle exists and ignores blank aliases/refs", () => {
      const items: SettingIncrementItem[] = [
        { id: "a", category: "character", name: "  ", aliases: ["", "甲"], references: ["  ", "乙"] },
        { id: "b", category: "character", name: "乙", aliases: ["甲"], references: ["甲"] },
      ]
      const res = topologicalSortSettingItems(items)
      expect(res.sorted.map((i) => i.id)).toEqual(["a", "b"])
    })
  })

  describe("buildEntityRenamePreview & applyEntityRenameBundle", () => {
    it("distinguishes structured fields vs CJK/ASCII word-boundary free text with compound protection", () => {
      const bundle = buildEntityRenamePreview({
        oldName: "林风",
        newName: "林清风",
        excludeCompounds: ["林风谷"],
        files: [
          {
            path: "/proj/wiki/entities/characters/linfeng.md",
            kind: "entity",
            content: [
              "---",
              "name: 林风",
              "faction: 青云宗",
              "---",
              "# 林风",
              "林风在林风谷外驻足。",
            ].join("\n"),
          },
          {
            path: "/proj/.novel/character-states.json",
            kind: "structured_json",
            content: JSON.stringify({
              characters: [
                { name: "林风", aliases: ["林风", "风哥"], note: "保持不变自由备注" },
              ],
            }),
          },
          {
            path: "/proj/.novel/bad.json",
            kind: "structured_json",
            content: "{bad-json",
          },
          {
            path: "/proj/wiki/chapters/chapter-002.md",
            kind: "chapter",
            content: "本章未出现目标名称。",
          },
        ],
      })

      expect(bundle.fileChanges).toHaveLength(2)
      const entityChange = bundle.fileChanges[0]!
      expect(entityChange.beforeSha256).not.toBe(entityChange.afterSha256)
      expect(entityChange.afterContent).toContain("name: 林清风")
      expect(entityChange.afterContent).toContain("林清风在林风谷外驻足。")
      expect(entityChange.hunks.some((h) => h.matchType === "structured" && h.field === "name")).toBe(true)
      expect(entityChange.hunks.some((h) => h.matchType === "free_text")).toBe(true)

      const jsonChange = bundle.fileChanges[1]!
      const parsedJson = JSON.parse(jsonChange.afterContent) as {
        characters: Array<{ name: string; aliases: string[]; note: string }>
      }
      expect(parsedJson.characters[0]!.name).toBe("林清风")
      expect(parsedJson.characters[0]!.aliases).toEqual(["林清风", "风哥"])
      expect(parsedJson.characters[0]!.note).toBe("保持不变自由备注")

      // 覆盖 JSON 顶层数组、纯原始值元素、structured_json 零命中、空 excludeCompounds 元素
      const extraBundle = buildEntityRenamePreview({
        oldName: "林风",
        newName: "林清风",
        excludeCompounds: ["", "林风", "无关词"],
        files: [
          {
            path: "/proj/.novel/arr.json",
            kind: "structured_json",
            content: JSON.stringify([{ name: "林风", aliases: [123, "林风"] }, "raw", { other: "no-match" }]),
          },
          {
            path: "/proj/.novel/zero.json",
            kind: "structured_json",
            content: JSON.stringify({ name: "无匹配" }),
          },
          {
            path: "/proj/wiki/entities/f2.md",
            kind: "entity",
            content: "---\nname: 无匹配\n---\n林风出场",
          },
        ],
      })
      expect(extraBundle.fileChanges).toHaveLength(2)
      expect(extraBundle.fileChanges[0]!.hunks).toHaveLength(2)
    })

    it("enforces ASCII word boundaries for Latin identifiers", () => {
      const bundle = buildEntityRenamePreview({
        oldName: "Lin",
        newName: "Linus",
        files: [
          {
            path: "/proj/wiki/chapters/ch1.md",
            kind: "chapter",
            content: "Lin met Linfeng and McLin, then Lin left.",
          },
        ],
      })
      expect(bundle.totalMatches).toBe(2)
      expect(bundle.fileChanges[0]!.afterContent).toBe(
        "Linus met Linfeng and McLin, then Linus left.",
      )
    })

    it("rejects invalid rename inputs and enforces confirmedByAuthor Draft-first gate with CAS baseline", async () => {
      expect(() =>
        buildEntityRenamePreview({ oldName: "林风", newName: "林风", files: [] }),
      ).toThrow("oldName 与 newName")
      expect(() =>
        buildEntityRenamePreview({ oldName: "  ", newName: "林清风", files: [] }),
      ).toThrow("oldName 与 newName")

      const bundle = buildEntityRenamePreview({
        oldName: "林风",
        newName: "林清风",
        files: [{ path: "/proj/ch1.md", kind: "chapter", content: "林风拔剑。" }],
      })

      const writeSpy = vi.fn(async () => {})
      await expect(
        applyEntityRenameBundle(bundle, {
          confirmedByAuthor: false,
          writeFilesAtomicFn: writeSpy,
        }),
      ).rejects.toThrow("Draft-first")
      expect(writeSpy).not.toHaveBeenCalled()

      const applied = await applyEntityRenameBundle(bundle, {
        confirmedByAuthor: true,
        writeFilesAtomicFn: writeSpy,
      })
      expect(applied.appliedFiles).toEqual(["/proj/ch1.md"])
      expect(applied.totalMatches).toBe(1)
      expect(writeSpy).toHaveBeenCalledWith(
        [["/proj/ch1.md", "林清风拔剑。"]],
        ["林风拔剑。"],
      )

      // 空变更包不触发磁盘写
      const emptyApplied = await applyEntityRenameBundle(
        { oldName: "A", newName: "B", totalMatches: 0, fileChanges: [] },
        { confirmedByAuthor: true, writeFilesAtomicFn: writeSpy },
      )
      expect(emptyApplied.appliedFiles).toEqual([])
      expect(writeSpy).toHaveBeenCalledTimes(1)
    })
  })
})
