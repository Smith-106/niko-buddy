import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
  join: vi.fn(async (...parts: string[]) => parts.join("/").replace(/\/+/g, "/")),
}))

vi.mock("@/commands/fs", () => ({
  readFile: mocks.readFile,
  writeFileAtomic: mocks.writeFileAtomic,
  createDirectory: mocks.createDirectory,
}))

vi.mock("@tauri-apps/api/path", () => ({
  join: mocks.join,
}))

import {
  TIERED_DEAI_TABLE,
  buildTieredDeAiOverrideDirective,
  createEmptyDeAiTieredOverrides,
  detectTieredDeAi,
  filterTieredDeAiHitsByTier,
  loadDeAiTieredOverrides,
  loadEffectiveTieredDeAiTable,
  mergeTieredDeAiTable,
  normalizeDeAiTieredOverrides,
  saveDeAiTieredOverrides,
  type TieredDeAiEntry,
} from "./de-ai-tiered-table"

describe("de-ai-tiered-table (Wave 25 branch coverage)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.join.mockImplementation(async (...parts: string[]) =>
      parts.join("/").replace(/\/+/g, "/"),
    )
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockResolvedValue(undefined)
  })

  it("handles empty text, empty terms in custom tables, tier filtering and empty override factory", () => {
    expect(detectTieredDeAi("")).toEqual([])
    const tableWithEmpty: TieredDeAiEntry[] = [
      { term: "", tier: "1A", category: "套话", weight: 0.9, suggestion: "skip" },
      { term: "不由自主", tier: "1B", category: "冗余修饰", weight: 0.4, suggestion: "删掉" },
      { term: "综上所述", tier: "1A", category: "总结腔", weight: 0.9, suggestion: "改写" },
    ]
    const hits = detectTieredDeAi("他不由自主停步，综上所述并非如此，不由自主回头。", tableWithEmpty)
    expect(hits.map((h) => [h.entry.term, h.count])).toEqual([
      ["不由自主", 2],
      ["综上所述", 1],
    ])
    expect(filterTieredDeAiHitsByTier(hits, "1B")).toHaveLength(1)
    expect(filterTieredDeAiHitsByTier(hits, "1A")).toHaveLength(1)

    const empty = createEmptyDeAiTieredOverrides(12345)
    expect(empty).toEqual({
      version: 1,
      updatedAt: 12345,
      disabledTerms: [],
      tierOverrides: {},
      customEntries: [],
    })
  })

  it("normalizes malformed, duplicate, clamped and valid override payloads", () => {
    expect(normalizeDeAiTieredOverrides(null)).toEqual({
      version: 1,
      updatedAt: 0,
      disabledTerms: [],
      tierOverrides: {},
      customEntries: [],
    })

    const normalized = normalizeDeAiTieredOverrides({
      updatedAt: 98765,
      disabledTerms: ["  豁免词 ", "", 42, "豁免词"],
      tierOverrides: {
        "  ": "1A",
        有效1A: "1A",
        有效1B: "1B",
        有效3: "3",
        无效档位: "2",
      },
      customEntries: [
        null,
        "not-object",
        { term: "   " },
        { term: "自定义A", tier: "invalid", weight: "bad", category: "  ", suggestion: "" },
        { term: "自定义A", tier: "3", weight: 0.2 },
        { term: "自定义B", tier: "1B", weight: -2, category: "机械过渡", suggestion: "直接衔接" },
        { term: "自定义C", tier: "3", weight: 5 },
      ],
    })

    expect(normalized.updatedAt).toBe(98765)
    expect(normalized.disabledTerms).toEqual(["豁免词"])
    expect(normalized.tierOverrides).toEqual({ 有效1A: "1A", 有效1B: "1B", 有效3: "3" })
    expect(normalized.customEntries).toEqual([
      {
        term: "自定义A",
        tier: "1A",
        category: "套话",
        weight: 0.8,
        suggestion: "建议删改或替换为具体细节",
      },
      {
        term: "自定义B",
        tier: "1B",
        category: "机械过渡",
        weight: 0.1,
        suggestion: "直接衔接",
      },
      {
        term: "自定义C",
        tier: "3",
        category: "套话",
        weight: 1,
        suggestion: "建议删改或替换为具体细节",
      },
    ])

    const defaultWeights = normalizeDeAiTieredOverrides({
      customEntries: [
        { term: "w1b", tier: "1B" },
        { term: "w3", tier: "3" },
      ],
    })
    expect(defaultWeights.customEntries.map((e) => e.weight)).toEqual([0.5, 0.3])
  })

  it("merges base table and overrides across disable, weight tier rewrites, custom replacement and directives", () => {
    const base: TieredDeAiEntry[] = [
      { term: "被删词", tier: "1A", category: "套话", weight: 0.9, suggestion: "s1" },
      { term: "升档词", tier: "3", category: "通用模糊", weight: 0.2, suggestion: "s2" },
      { term: "降1B", tier: "1A", category: "套话", weight: 0.9, suggestion: "s3" },
      { term: "降3", tier: "1A", category: "套话", weight: 0.9, suggestion: "s4" },
      { term: "未动词", tier: "1B", category: "装饰副词", weight: 0.4, suggestion: "s5" },
    ]

    expect(mergeTieredDeAiTable(base, null)).toEqual(base)

    const merged = mergeTieredDeAiTable(base, {
      version: 1,
      updatedAt: 100,
      disabledTerms: ["被删词", "禁自定义"],
      tierOverrides: {
        升档词: "1A",
        降1B: "1B",
        降3: "3",
        新增自定义: "1A",
      },
      customEntries: [
        { term: "", tier: "1A", category: "套话", weight: 0.8, suggestion: "skip" },
        { term: "禁自定义", tier: "1A", category: "套话", weight: 0.8, suggestion: "skip" },
        { term: "未动词", tier: "1A", category: "套话", weight: 0.95, suggestion: "覆盖既有" },
        { term: "新增自定义", tier: "3", category: "通用模糊", weight: 0.3, suggestion: "新增" },
      ],
    })

    expect(merged.find((e) => e.term === "被删词")).toBeUndefined()
    expect(merged.find((e) => e.term === "升档词")).toMatchObject({ tier: "1A", weight: 0.8 })
    expect(merged.find((e) => e.term === "降1B")).toMatchObject({ tier: "1B", weight: 0.5 })
    expect(merged.find((e) => e.term === "降3")).toMatchObject({ tier: "3", weight: 0.3 })
    expect(merged.find((e) => e.term === "未动词")).toMatchObject({
      tier: "1A",
      suggestion: "覆盖既有",
    })
    expect(merged.find((e) => e.term === "新增自定义")?.tier).toBe("1A")

    expect(buildTieredDeAiOverrideDirective(null)).toBe("")
    expect(buildTieredDeAiOverrideDirective(createEmptyDeAiTieredOverrides(1))).toBe("")
    const directive = buildTieredDeAiOverrideDirective({
      version: 1,
      updatedAt: 1,
      disabledTerms: ["豁免词"],
      tierOverrides: { 词甲: "1A", 豁免词: "1A", 词乙: "1B" },
      customEntries: [
        { term: "词甲", tier: "1A", category: "套话", weight: 0.9, suggestion: "a" },
        { term: "词丙", tier: "1A", category: "套话", weight: 0.9, suggestion: "c" },
      ],
    })
    expect(directive).toContain("词甲、词丙")
    expect(directive).toContain("项目豁免词（无需强行改写）：豁免词")
  })

  it("loads, saves and degrades overrides cleanly via fs helpers", async () => {
    expect(await loadDeAiTieredOverrides(null)).toBeNull()

    mocks.readFile.mockResolvedValueOnce("   ")
    expect(await loadDeAiTieredOverrides("E:/Book")).toBeNull()

    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    expect(await loadDeAiTieredOverrides("E:/Book")).toBeNull()

    const firstDefaultTerm = TIERED_DEAI_TABLE[0]?.term ?? "毫无疑问"
    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        disabledTerms: [firstDefaultTerm],
        tierOverrides: {},
        customEntries: [],
      }),
    )
    const effective = await loadEffectiveTieredDeAiTable("E:/Book")
    expect(effective.overrides?.disabledTerms).toEqual([firstDefaultTerm])
    expect(effective.table).toHaveLength(TIERED_DEAI_TABLE.length - 1)

    mocks.createDirectory.mockRejectedValueOnce(new Error("EEXIST"))
    const saved = await saveDeAiTieredOverrides("E:/Book", {
      version: 1,
      updatedAt: 0,
      disabledTerms: ["测试词"],
      tierOverrides: {},
      customEntries: [],
    })
    expect(saved.disabledTerms).toEqual(["测试词"])
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "E:/Book/.niko-buddy/de-ai-tiered-overrides.json",
      expect.any(String),
    )
  })
})
