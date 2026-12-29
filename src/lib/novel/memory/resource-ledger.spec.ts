import { beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  createEmptyResourceLedgerStore,
  loadResourceLedger,
  reconcileResourceLedgerAcrossChapters,
  resourceLedgerToContextText,
  retainResourceLedgerEntries,
  saveResourceLedger,
  type ResourceLedgerStore,
} from "./resource-ledger"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(async (_p?: string) => {}),
  writeFileAtomic: vi.fn(async (_p: string, _content: string) => {}),
  readFile: vi.fn<(path: string) => Promise<string>>(async () => {
    throw new Error("ENOENT")
  }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createDirectory: fsMocks.createDirectory,
      writeFileAtomic: fsMocks.writeFileAtomic,
      readFile: fsMocks.readFile,
    
  }
})

const NOVEL_DIR = resolve(__dirname)

function readSource(rel: string): string {
  return readFileSync(resolve(NOVEL_DIR, rel), "utf-8")
}

describe("R4 ResourceLedger projection (S4 / ANL-013)", () => {
  it("uses writeFileAtomic (S3 F-002 crash-safety contract)", () => {
    const src = readSource("resource-ledger.ts")
    expect(src).toMatch(/writeFileAtomic/)
    expect(src).not.toMatch(/import\s*\{[^}]*\bwriteFile\b[^}]*\}/)
  })

  it("registered as fold_rebuildable in PROJECTION_CATEGORIES (S3 F-002)", () => {
    const src = readSource("../projection-status-ledger.ts")
    expect(src).toMatch(/resource_ledger:\s*"fold_rebuildable"/)
  })

  it("is a character-state SAME-LAYER sibling, NOT a Truth Files module (ANL-013 C4)", () => {
    const src = readSource("resource-ledger.ts")
    expect(src).not.toMatch(/truth\.files|TruthFiles/i)
    expect(src).toMatch(/C4|ADR-26|A23/)
  })

  it("distinct from graph item node — tracks归属转移时序, not just item-as-graph-node", () => {
    const src = readSource("resource-ledger.ts")
    // Must carry a transfer history (时序账本), not just a current holder.
    expect(src).toMatch(/transferHistory/)
    expect(src).toMatch(/ResourceTransfer/)
    expect(src).toMatch(/currentHolder/)
  })

  it("createEmptyResourceLedgerStore seeds an empty store with ISO timestamp", () => {
    const store = createEmptyResourceLedgerStore()
    expect(store.entries).toEqual([])
    expect(store.lastUpdated).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it("resourceLedgerToContextText returns '' for an empty store (backward compatible)", () => {
    expect(resourceLedgerToContextText(createEmptyResourceLedgerStore())).toBe("")
  })

  it("resourceLedgerToContextText emits current holder + transfer/acquire chapter", () => {
    const store: ResourceLedgerStore = {
      entries: [
        {
          item: "轩辕剑",
          currentHolder: "昊天",
          acquiredChapter: 2,
          transferHistory: [
            { fromChapter: 2, fromHolder: "", toHolder: "云飞" },
            { fromChapter: 8, fromHolder: "云飞", toHolder: "昊天" },
          ],
        },
        {
          item: "无主之物",
          currentHolder: "",
          acquiredChapter: 1,
          transferHistory: [],
        },
      ],
      lastUpdated: new Date().toISOString(),
    }
    const text = resourceLedgerToContextText(store)
    expect(text).toContain("轩辕剑：持有者 昊天")
    expect(text).toContain("第8章转手")
    expect(text).toContain("无主之物：无主")
  })

  it("resourceLedgerToContextText falls back to acquired chapter when transfer history is empty", () => {
    const store: ResourceLedgerStore = {
      entries: [
        {
          item: "赤炎弓",
          currentHolder: "林动",
          acquiredChapter: 3,
          transferHistory: [],
        },
      ],
      lastUpdated: new Date().toISOString(),
    }
    const text = resourceLedgerToContextText(store)
    expect(text).toContain("赤炎弓：持有者 林动")
    expect(text).toContain("第3章获得")
  })

  it("saveResourceLedger persists via atomic domain container store", async () => {
    await saveResourceLedger("E:/Novel", createEmptyResourceLedgerStore())
    expect(fsMocks.createDirectory).toHaveBeenCalledWith("E:/Novel/.novel")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "E:/Novel/.novel/ledgers-store.json",
      expect.stringContaining("\"resourceLedger\""),
    )
    const parsed = JSON.parse(String(fsMocks.writeFileAtomic.mock.calls[0][1]))
    expect(parsed.resourceLedger.entries).toEqual([])
  })

  it("loadResourceLedger falls back to empty store and parses persisted data", async () => {
    fsMocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    expect((await loadResourceLedger("E:/Novel")).entries).toEqual([])
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({ version: 1, domain: "ledgers", resourceLedger: { entries: [{ item: "剑" }], lastUpdated: "t" } }),
    )
    expect((await loadResourceLedger("E:/Novel")).entries).toHaveLength(1)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.readFile.mockRejectedValue(new Error("ENOENT"))
  })

  it("MOD-02 reconcileResourceLedgerAcrossChapters 跨章校验结余+净增减===盘点库存", () => {
    const okResult = reconcileResourceLedgerAcrossChapters([
      { chapter: 1, text: "林默清点灵石，剩余 100 枚灵石。" },
      { chapter: 2, text: "林默消耗 30 枚灵石，又收入 10 枚灵石。" },
      { chapter: 3, text: "林默盘点储物袋，剩余 80 枚灵石。" },
    ], ["林默"])
    expect(okResult.ok).toBe(true)
    expect(okResult.balancedPairs).toBe(1)
    expect(okResult.discrepancies).toHaveLength(0)
    expect(okResult.updatedStore.entries[0]?.currentBalance).toBe(80)

    const badResult = reconcileResourceLedgerAcrossChapters([
      { chapter: 1, text: "林默清点灵石，剩余 100 枚灵石。" },
      { chapter: 2, text: "林默消耗 30 枚灵石。" },
      { chapter: 3, text: "林默盘点储物袋，剩余 50 枚灵石。" },
    ], ["林默"])
    expect(badResult.ok).toBe(false)
    expect(badResult.discrepancies).toHaveLength(1)
    expect(badResult.discrepancies[0]?.expectedBalance).toBe(70)
    expect(badResult.discrepancies[0]?.actualStock).toBe(50)
    expect(badResult.discrepancies[0]?.diff).toBe(-20)
  })

  it("MOD-02 支持直接传入带 delta/stockBalance 的 ResourceLedgerStore 校验", () => {
    const store: ResourceLedgerStore = {
      entries: [
        {
          item: "子弹",
          currentHolder: "林默",
          acquiredChapter: 1,
          unit: "发",
          transferHistory: [
            { fromChapter: 1, fromHolder: "", toHolder: "林默", kind: "stock", stockBalance: 120, unit: "发" },
            { fromChapter: 2, fromHolder: "林默", toHolder: "", kind: "loss", delta: -1, unit: "发" },
            { fromChapter: 2, fromHolder: "", toHolder: "林默", kind: "stock", stockBalance: 119, unit: "发" },
          ],
        },
      ],
      lastUpdated: "2026-12-03T00:00:00.000Z",
    }
    const res = reconcileResourceLedgerAcrossChapters(store)
    expect(res.ok).toBe(true)
    expect(res.balancedPairs).toBe(1)
  })

  it("Issue #155.2: 向后兼容旧版 resource-ledger.json 反序列化与 holderEntityId/locationNote/itemState 往返持久化", async () => {
    // 1) 旧版无新字段的 .novel/resource-ledger.json（容器缺失时只读回退）干净反序列化
    const legacyJson = JSON.stringify({
      entries: [
        {
          item: "旧玉简",
          currentHolder: "裴玄度(已掰断激发)",
          acquiredChapter: 4,
          transferHistory: [{ fromChapter: 4, fromHolder: "", toHolder: "裴玄度" }],
        },
      ],
      lastUpdated: "2026-12-01T00:00:00.000Z",
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("resource-ledger.json")) return legacyJson
      throw new Error("ENOENT")
    })
    const loadedLegacy = await loadResourceLedger("E:/Novel")
    expect(loadedLegacy.entries).toHaveLength(1)
    expect(loadedLegacy.entries[0]?.item).toBe("旧玉简")
    expect(loadedLegacy.entries[0]?.holderEntityId).toBeUndefined()
    expect(loadedLegacy.entries[0]?.locationNote).toBeUndefined()
    expect(loadedLegacy.entries[0]?.itemState).toBeUndefined()

    // 2) 新字段 holderEntityId / locationNote / itemState 保存并往返加载完全保真
    const structuredStore: ResourceLedgerStore = {
      entries: [
        {
          item: "寒玉佩",
          currentHolder: "林渊",
          holderEntityId: "char-linyuan",
          locationNote: "镖局库房",
          itemState: "stowed",
          acquiredChapter: 2,
          transferHistory: [{ fromChapter: 2, fromHolder: "", toHolder: "林渊" }],
        },
        {
          item: "青霜剑",
          currentHolder: "",
          holderEntityId: "char-linyuan",
          locationNote: "随身携带",
          itemState: "carried",
          acquiredChapter: 1,
          transferHistory: [],
        },
      ],
      lastUpdated: "2026-12-29T00:00:00.000Z",
    }
    await saveResourceLedger("E:/Novel", structuredStore)
    const calls = fsMocks.writeFileAtomic.mock.calls
    const persistedRaw = String(calls[calls.length - 1]?.[1] ?? "")
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("ledgers-store.json")) return persistedRaw
      throw new Error("ENOENT")
    })
    const roundTripped = await loadResourceLedger("E:/Novel")
    expect(roundTripped.entries[0]?.holderEntityId).toBe("char-linyuan")
    expect(roundTripped.entries[0]?.locationNote).toBe("镖局库房")
    expect(roundTripped.entries[0]?.itemState).toBe("stowed")
    expect(roundTripped.entries[1]?.itemState).toBe("carried")

    const ctxText = resourceLedgerToContextText(roundTripped)
    expect(ctxText).toContain("寒玉佩：持有者 林渊（第2章转手），状态 stowed，位置 镖局库房")
    expect(ctxText).toContain("青霜剑：持有者 char-linyuan（第1章获得），状态 carried，位置 随身携带")
  })

  it("#201.13: retainResourceLedgerEntries preserves manual/mcp and active unconsumed artifacts over cap", () => {
    const entries: ResourceLedgerStore["entries"] = [
      { item: "传家玉佩", source: "manual", currentHolder: "主角", itemState: "carried", acquiredChapter: 1, transferHistory: [] },
      { item: "核心神器", source: "snapshot", currentHolder: "主角", itemState: "carried", acquiredChapter: 2, transferHistory: [] },
      { item: "已耗丹药A", source: "snapshot", currentHolder: "路人", itemState: "consumed", acquiredChapter: 200, transferHistory: [] },
      { item: "已毁法器B", source: "snapshot", currentHolder: "反派", itemState: "destroyed", acquiredChapter: 250, transferHistory: [] },
      { item: "近章灵石", source: "snapshot", currentHolder: "主角", itemState: "carried", acquiredChapter: 300, transferHistory: [] },
    ]
    const kept = retainResourceLedgerEntries(entries, 3)
    expect(kept.map((e) => e.item)).toEqual(["传家玉佩", "核心神器", "近章灵石"])
  })
})
