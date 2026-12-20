import { describe, expect, it } from "vitest"
import type { Foreshadowing } from "@/lib/novel/memory"
import {
  MAX_LEAVES_PER_BRANCH_CANVAS,
  applyForeshadowingFlowSelection,
  buildChapterWindowPresets,
  buildForeshadowingChainModel,
  buildForeshadowingFlowGraph,
  buildForeshadowingFlowGraphBase,
  buildForeshadowingTreeModel,
  resolveForeshadowingWatermark,
  resolveOverflowPinnedItemId,
} from "./foreshadowing-visual-model"

function makeItem(id: string, overrides: Partial<Foreshadowing> = {}): Foreshadowing {
  return {
    id,
    name: `伏笔${id}`,
    description: "",
    plantedChapter: 1,
    advancedChapters: [],
    status: "planted",
    notes: "",
    ...overrides,
  } as Foreshadowing
}

describe("foreshadowing-visual-model extra branch coverage", () => {
  it("covers watermark clamping, window presets across all spans, and chain filters/sorts", () => {
    expect(resolveForeshadowingWatermark([], 0)).toBe(1)
    expect(resolveForeshadowingWatermark(null, Number.NaN)).toBe(1)
    expect(resolveForeshadowingWatermark([], 99999999)).toBeGreaterThan(1)

    expect(buildChapterWindowPresets(1, 30).length).toBe(1)
    expect(buildChapterWindowPresets(1, 150).some((p) => p.kind === "recent")).toBe(true)
    expect(buildChapterWindowPresets(1, 300).some((p) => p.kind === "volume")).toBe(true)

    const items: Foreshadowing[] = [
      makeItem("f1", {
        name: "黑雾古城遗迹与林凡苏婉陈青陆离",
        description: "desc",
        plantedChapter: 1,
        advancedChapters: [3, 5],
        status: "advanced",
        relatedCharacters: ["  ", "林凡"],
        relatedEvents: ["  ", "古城秘事"],
      }),
      makeItem("f2", {
        name: "黑雾古城线索 alphaToken",
        plantedChapter: 2,
        advancedChapters: [4],
        status: "abandoned",
      }),
      makeItem("f3", {
        name: "孤立事件 betaToken",
        plantedChapter: 3,
        resolvedChapter: 6,
        advancedChapters: [4, 7],
        status: "resolved",
        description: "林凡 苏婉 陈青 陆离",
      }),
      makeItem("f4", {
        name: "悬置警报线索",
        plantedChapter: 1,
        status: "planted",
      }),
    ]

    const model = buildForeshadowingChainModel({
      items,
      anchor: 15,
      knownEntities: ["林凡", "苏婉", "陈青", "陆离", "a"],
      themeStopWords: ["  ", "betaToken"],
      statusFilter: "all",
      sortBy: "planted",
    })
    expect(model.rows.length).toBe(4)

    for (const statusFilter of ["open", "critical", "warning", "resolved", "abandoned"] as const) {
      const filtered = buildForeshadowingChainModel({
        items,
        anchor: 25,
        statusFilter,
        sortBy: statusFilter === "resolved" ? "recent" : "urgency",
        characterFilter: statusFilter === "open" ? "林凡" : null,
        searchQuery: statusFilter === "abandoned" ? "alpha" : "",
      })
      expect(Array.isArray(filtered.rows)).toBe(true)
    }
  })

  it("covers tree grouping (volume/character/theme), fallback-only branch, overflow pinning, and flow graph selection", () => {
    const manyItems = Array.from({ length: MAX_LEAVES_PER_BRANCH_CANVAS + 4 }, (_, idx) =>
      makeItem(`m-${idx}`, {
        name: `长线伏笔${idx}`,
        plantedChapter: idx + 1,
        status: idx === 0 ? "resolved" : idx === 1 ? "abandoned" : "planted",
        resolvedChapter: idx === 0 ? 5 : undefined,
        relatedCharacters: ["林凡"],
        relatedEvents: ["主线战役"],
      }),
    )

    const model = buildForeshadowingChainModel({ items: manyItems, anchor: 60 })
    const charTree = buildForeshadowingTreeModel({
      rows: model.rows,
      groupBy: "character",
      maxChapter: 260,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    const volTree = buildForeshadowingTreeModel({
      rows: model.rows,
      groupBy: "volume",
      maxChapter: 120,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    const themeTree = buildForeshadowingTreeModel({
      rows: [
        ...model.rows.slice(0, 2),
        buildForeshadowingChainModel({ items: [makeItem("solo", { name: "x" })], anchor: 2 }).rows[0]!,
      ],
      groupBy: "theme",
      maxChapter: 30,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    expect(volTree.branches.length).toBeGreaterThan(0)
    expect(themeTree.branches.some((b) => b.isFallback)).toBe(true)

    const fallbackOnlyTree = buildForeshadowingTreeModel({
      rows: buildForeshadowingChainModel({ items: [makeItem("fb", { name: "x" })], anchor: 2 }).rows,
      groupBy: "character",
      maxChapter: Number.NaN,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    expect(fallbackOnlyTree.defaultExpandedIds).toEqual(["char:__fallback__"])

    const expanded = new Set(charTree.branches.map((b) => b.id))
    const overflowItemId = charTree.branches[0]!.rows[MAX_LEAVES_PER_BRANCH_CANVAS + 1]!.item.id
    expect(resolveOverflowPinnedItemId(charTree, expanded, null)).toBeNull()
    expect(resolveOverflowPinnedItemId(charTree, new Set(), overflowItemId)).toBeNull()
    expect(resolveOverflowPinnedItemId(charTree, expanded, overflowItemId)).toBe(overflowItemId)

    const graphWithOverflowSelected = buildForeshadowingFlowGraph({
      tree: charTree,
      expandedBranchIds: expanded,
      selectedItemId: overflowItemId,
      rootTitle: "全书伏笔",
      totalOpen: 10,
      totalResolved: 1,
      totalCritical: 2,
    })
    expect(graphWithOverflowSelected.nodes.some((n) => n.type === "overflowNode")).toBe(true)
    expect(graphWithOverflowSelected.nodes.some((n) => n.type === "milestoneNode")).toBe(true)

    const emptyBase = buildForeshadowingFlowGraphBase({
      tree: { groupBy: "character", branches: [], totalRows: 0, defaultExpandedIds: [] },
      expandedBranchIds: new Set(),
      rootTitle: "空",
      totalOpen: 0,
      totalResolved: 0,
      totalCritical: 0,
    })
    expect(applyForeshadowingFlowSelection(emptyBase, null).nodes).toEqual([])

    const collapsedBase = buildForeshadowingFlowGraphBase({
      tree: charTree,
      expandedBranchIds: new Set(),
      pinnedItemId: "non-existent",
      rootTitle: "折叠",
      totalOpen: 1,
      totalResolved: 0,
      totalCritical: 0,
    })
    expect(applyForeshadowingFlowSelection(collapsedBase, "missing").milestoneCount).toBe(0)
  })
})
