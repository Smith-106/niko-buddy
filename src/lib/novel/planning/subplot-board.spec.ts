import { beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  createEmptySubplotBoardStore,
  loadSubplotBoard,
  retainSubplots,
  saveSubplotBoard,
  subplotBoardToContextText,
  type Subplot,
  type SubplotBoardStore,
} from "./subplot-board"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(async () => {}),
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

describe("R4 SubplotBoard projection (S4 / ANL-013)", () => {
  it("uses writeFileAtomic (S3 F-002 crash-safety contract)", () => {
    const src = readSource("subplot-board.ts")
    expect(src).toMatch(/writeFileAtomic/)
    expect(src).not.toMatch(/import\s*\{[^}]*\bwriteFile\b[^}]*\}/)
  })

  it("registered as fold_rebuildable in PROJECTION_CATEGORIES (P2-IMP-02)", () => {
    // P2-IMP-02：applySubplotChangesToStore 从 snapshot 解析 targetResolutionChapter/abandoned，
    // subplot_board 从 single_snapshot_idempotent 重分类为 fold_rebuildable（rebuild 与 drift 重放均覆盖）。
    const src = readSource("../projection-status-ledger.ts")
    expect(src).toMatch(/subplot_board:\s*"fold_rebuildable"/)
    expect(src).not.toMatch(/subplot_board:\s*"single_snapshot_idempotent"/)
  })

  it("is a character-state SAME-LAYER sibling, NOT a Truth Files module (ANL-013 C4)", () => {
    const src = readSource("subplot-board.ts")
    expect(src).not.toMatch(/truth\.files|TruthFiles/i)
    expect(src).toMatch(/C4|ADR-26|A23/)
  })

  it("distinct from foreshadowing-tracker (subplot = 支线剧情进度, not 埋设-回收)", () => {
    const src = readSource("subplot-board.ts")
    // The projection must NOT reuse the foreshadowing plant/advance/resolve
    // vocabulary — subplot has its own status set.
    expect(src).toMatch(/"proposed" \| "active" \| "paused" \| "resolved"/)
    expect(src).toMatch(/progress/)
  })

  it("createEmptySubplotBoardStore 默认 lastUpdated='' （P2-IMP-01 稳定序列化）", () => {
    const store = createEmptySubplotBoardStore()
    expect(store.items).toEqual([])
    expect(store.lastUpdated).toBe("")
  })

  it("createEmptySubplotBoardStore(now) 回填显式时间戳 (P2-IMP-01)", () => {
    const store = createEmptySubplotBoardStore("2026-09-06T00:00:00.000Z")
    expect(store.lastUpdated).toBe("2026-09-06T00:00:00.000Z")
  })

  it("subplotBoardToContextText returns '' for an empty store (backward compatible)", () => {
    expect(subplotBoardToContextText(createEmptySubplotBoardStore())).toBe("")
  })

  it("subplotBoardToContextText excludes resolved subplots (mirrors foreshadowing unresolved-only filter)", () => {
    const store: SubplotBoardStore = {
      items: [
        { id: "sp-1", title: "商会暗线", status: "active", startChapter: 2, relatedCharacters: ["甲"], summary: "调查商会走私", progress: ["发现账本"], notes: "" },
        { id: "sp-2", title: "旧案", status: "resolved", startChapter: 1, resolvedChapter: 6, relatedCharacters: [], summary: "了结旧案", progress: [], notes: "" },
        { id: "sp-3", title: "宫廷阴谋", status: "paused", startChapter: 4, relatedCharacters: ["乙", "丙"], summary: "宫廷权力斗争", progress: ["潜伏"], notes: "" },
      ],
      lastUpdated: new Date().toISOString(),
    }
    const text = subplotBoardToContextText(store)
    expect(text).toContain("商会暗线")
    expect(text).toContain("宫廷阴谋")
    expect(text).not.toContain("旧案")
    // Latest progress entry is injected.
    expect(text).toContain("发现账本")
  })

  it("subplotBoardToContextText renders 提议 status and empty chars/progress fallbacks", () => {
    const store: SubplotBoardStore = {
      items: [
        { id: "sp-4", title: "新线索", status: "proposed", startChapter: 9, relatedCharacters: [], summary: "刚提议的支线", progress: [], notes: "" },
      ],
      lastUpdated: new Date().toISOString(),
    }
    const text = subplotBoardToContextText(store)
    expect(text).toContain("[提议] 新线索：刚提议的支线")
    expect(text).not.toContain("（关联：")
    expect(text).not.toContain("；进度：")
  })

  it("saveSubplotBoard persists via atomic domain container store", async () => {
    const store = createEmptySubplotBoardStore()
    await saveSubplotBoard("E:/Novel", store)
    expect(fsMocks.createDirectory).toHaveBeenCalledWith("E:/Novel/.novel")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "E:/Novel/.novel/plot-store.json",
      expect.stringContaining("\"subplotBoard\""),
    )
    const parsed = JSON.parse(String(fsMocks.writeFileAtomic.mock.calls[0][1]))
    expect(parsed.subplotBoard.items).toEqual([])
  })

  it("loadSubplotBoard returns empty when missing and throws fail-closed when corrupt (DEF-017)", async () => {
    fsMocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    expect((await loadSubplotBoard("E:/Novel")).items).toEqual([])
    fsMocks.readFile.mockResolvedValueOnce("{corrupt")
    await expect(loadSubplotBoard("E:/Novel")).rejects.toThrow(
      "Failed to parse plot-store.json",
    )
  })

  it("loadSubplotBoard parses persisted store", async () => {
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({ version: 1, domain: "plot", subplotBoard: { items: [{ id: "sp-9" }], lastUpdated: "t" } }),
    )
    const store = await loadSubplotBoard("E:/Novel")
    expect(store.items).toEqual([{ id: "sp-9" }])
  })

  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.readFile.mockRejectedValue(new Error("ENOENT"))
  })

  it("S2-PR3: retainSubplots 优先保 active > paused > resolved > abandoned 且落盘上限 ≤ 300", async () => {
    const mk = (overrides: Partial<Subplot>): Subplot => ({
      id: "sp",
      title: "支线",
      status: "resolved",
      startChapter: 1,
      relatedCharacters: [],
      summary: "",
      progress: [],
      notes: "",
      ...overrides,
    })
    const earlyActive = mk({ id: "early-active", status: "active", startChapter: 1, lastSeenChapter: 2 })
    const earlyPaused = mk({ id: "early-paused", status: "paused", startChapter: 2, lastSeenChapter: 3 })
    const abandonedLate = mk({ id: "abandoned-late", status: "active", abandoned: true, startChapter: 99, lastSeenChapter: 99 })
    const manyResolved = Array.from({ length: 305 }, (_, i) =>
      mk({ id: `res-${i}`, status: "resolved", startChapter: 5, resolvedChapter: 10 + i }),
    )

    const items = [earlyActive, earlyPaused, ...manyResolved, abandonedLate]
    const retained = retainSubplots(items, 300)
    expect(retained).toHaveLength(300)
    expect(retained[0].id).toBe("early-active")
    expect(retained[1].id).toBe("early-paused")
    expect(retained.some((s) => s.id === "abandoned-late")).toBe(false)

    let persisted = ""
    fsMocks.writeFileAtomic.mockImplementationOnce(async (_p: string, json: string) => {
      persisted = json
    })
    await saveSubplotBoard("E:/Novel", { items, lastUpdated: "t" })
    const parsed = (JSON.parse(persisted) as { subplotBoard: SubplotBoardStore }).subplotBoard
    expect(parsed.items).toHaveLength(300)
    expect(parsed.items[0].id).toBe("early-active")
    expect(parsed.items.some((s) => s.id === "abandoned-late")).toBe(false)
  })

  it("retainSubplots 覆盖 cap<=0、不超限浅拷贝及同层级进度/索引决胜分支", () => {
    const mk = (overrides: Partial<Subplot>): Subplot => ({
      id: "sp",
      title: "支线",
      status: "active",
      startChapter: 5,
      relatedCharacters: [],
      summary: "",
      progress: [],
      notes: "",
      ...overrides,
    })
    const a = mk({ id: "a", progress: ["p1"] })
    const b = mk({ id: "b", progress: ["p1", "p2"] })
    const c = mk({ id: "c", progress: ["p1"] })

    expect(retainSubplots([a, b], 0)).toEqual([])
    expect(retainSubplots([a, b], -3)).toEqual([])
    const unchanged = retainSubplots([a, b], 5)
    expect(unchanged).toEqual([a, b])
    expect(unchanged).not.toBe([a, b])

    // 同一 status/recency 下优先保留 progress 更多者，再次优先靠后 idx
    const keptTwo = retainSubplots([a, b, c], 2)
    expect(keptTwo.map((s) => s.id)).toEqual(["b", "c"])
  })

  it("Issue #66: chapter-ingest 注册表中 subplot_board 与 resource_ledger 均挂载 preserveManualOverlay", () => {
    const ingestSrc = readSource("../chapter/chapter-ingest.ts")
    expect(ingestSrc).toMatch(/subplot_board:\s*storeEntry\([\s\S]*?preserveManualOverlay:\s*preserveManualSubplotOverlay/)
    expect(ingestSrc).toMatch(/resource_ledger:\s*storeEntry\([\s\S]*?preserveManualOverlay:\s*preserveManualResourceLedgerOverlay/)
  })
})
