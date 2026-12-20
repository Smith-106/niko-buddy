// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { WorldPowerSystemSpec } from "@/lib/novel/canon"
import type { CharacterState, CharacterStateStore } from "@/lib/novel/character"
import type {
  ResourceEntry,
  ResourceLedgerReconcileResult,
  ResourceLedgerStore,
} from "@/lib/novel/memory"
import {
  applyBreakthroughInStore,
  buildCharacterLedgerRows,
  buildRealmDistribution,
  computeStateLedgerKpis,
  filterCharacterLedgerRows,
  filterResourceEntries,
  isCharacterCurrentlyAlive,
  normalizeCharacterStateStore,
  normalizeResourceLedgerStore,
  recordResourceEventInStore,
  splitCsvTokens,
  upsertCharacterInStore,
} from "./state-ledger-model"
import { StateLedgerCharacterPane } from "./state-ledger-character-pane"
import { StateLedgerResourcePane } from "./state-ledger-resource-pane"
import { StateLedgerCultivationPane } from "./state-ledger-cultivation-pane"

const mocks = vi.hoisted(() => ({
  project: { id: "p1", name: "测试书", path: "/book" } as { id: string; name: string; path: string } | null,
  novelConfig: { genre: "urban" } as { genre?: string } | undefined,
  dataVersion: 1,
  isTauri: false,
  bumpDataVersion: vi.fn(),
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
  listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  findChapterFileByNumber: vi.fn<(projectPath: string, chapter: number) => Promise<string | null>>(),
  loadBookRulesReadOnly: vi.fn(),
  loadWorldBlueprintReadOnly: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      project: mocks.project,
      novelConfig: mocks.novelConfig,
      dataVersion: mocks.dataVersion,
      bumpDataVersion: mocks.bumpDataVersion,
      setActiveView: mocks.setActiveView,
      setSelectedFile: mocks.setSelectedFile,
    }),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (path: string) => mocks.listDirectory(path),
    readFile: (path: string) => mocks.readFile(path),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadBookRulesReadOnly: (projectPath: string) => mocks.loadBookRulesReadOnly(projectPath),
    loadWorldBlueprintReadOnly: (projectPath: string) => mocks.loadWorldBlueprintReadOnly(projectPath),
  }
})
vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (projectPath: string, chapter: number) =>
      mocks.findChapterFileByNumber(projectPath, chapter),
  }
})

import { StateLedgerView } from "./state-ledger-view"

function makeCharStore(): CharacterStateStore {
  return {
    lastUpdated: "2026-12-11",
    characters: [
      {
        characterName: "林渊",
        currentLocation: "青云峰",
        status: "精力充沛",
        equipment: ["青霜剑", "玄铁甲"],
        abilities: ["御剑术"],
        relationships: { 苏七: "同门" },
        emotion: { valence: 0.2, arousal: -0.3, dominance: 0.5 },
        isAlive: true,
        lastUpdatedChapter: 3,
        lastSeenChapter: 5,
        lastUpdatedAt: "2026-12-11",
        cultivation: {
          system: "青云剑道",
          realm: "筑基",
          stage: "初期",
          bottleneck: "剑意未圆",
          powerNote: "越级战筑基中期",
          milestones: [
            { chapter: 1, realm: "炼气", stage: "一层", note: "初入仙途" },
            { chapter: 3, realm: "筑基", stage: "初期" },
          ],
        },
      },
      {
        characterName: "陈长老",
        currentLocation: "",
        status: "",
        equipment: [],
        abilities: [],
        relationships: {},
        isAlive: false,
        deathChapter: 2,
        lastUpdatedChapter: 2,
        lastUpdatedAt: "2026-12-11",
      },
    ],
  }
}

function makeResourceStore(): ResourceLedgerStore {
  return {
    lastUpdated: "2026-12-11",
    entries: [
      {
        item: "青铜令牌",
        currentHolder: "林渊",
        acquiredChapter: 1,
        transferredFrom: "古遗迹",
        transferHistory: [
          { fromChapter: 1, fromHolder: "古遗迹", toHolder: "林渊", kind: "gain", delta: 2, unit: "枚", evidence: "开篇拾取" },
          { fromChapter: 3, fromHolder: "林渊", toHolder: "", kind: "loss", delta: -1, unit: "枚", evidence: "破阵消耗" },
        ],
        currentBalance: 1,
        unit: "枚",
        lastAuditedChapter: 3,
      },
      {
        item: "残缺阵盘",
        currentHolder: "",
        acquiredChapter: 2,
        transferHistory: [],
      },
    ],
  }
}

const SAMPLE_POWER_SYSTEMS: readonly WorldPowerSystemSpec[] = [
  {
    id: "ps-desc",
    name: "非凡序列",
    direction: "descending",
    ranks: [
      { id: "r9", name: "序列九", order: 9 },
      { id: "r8", name: "序列八", order: 8 },
    ],
  },
  {
    id: "ps-asc",
    name: "青云剑道",
    direction: "ascending",
    ranks: [
      { id: "c1", name: "炼气", order: 1 },
      { id: "c2", name: "筑基", order: 2 },
      { id: "c3", name: "金丹", order: 3 },
    ],
  },
  {
    id: "ps-empty",
    name: "空阶梯",
    direction: "ascending",
    ranks: [],
  },
]

describe("state-ledger-model 纯函数全分支覆盖", () => {
  it("normalizeCharacterStateStore 与 normalizeResourceLedgerStore 清洗各类畸形输入", () => {
    expect(normalizeCharacterStateStore(null)).toEqual({ characters: [], lastUpdated: "" })
    expect(normalizeCharacterStateStore("bad")).toEqual({ characters: [], lastUpdated: "" })

    const chars = normalizeCharacterStateStore({
      lastUpdated: "2026-12-11",
      characters: [
        null,
        "bad",
        { characterName: "   " },
        {
          characterName: "林渊",
          currentLocation: 123,
          status: null,
          equipment: ["剑", 42],
          abilities: "not-array",
          relationships: ["not-record"],
          lastUpdatedChapter: Number.NaN,
          lastSeenChapter: 7,
          lastUpdatedAt: 999,
          cultivation: {
            system: "青云",
            realm: 123,
            stage: "初期",
            bottleneck: "心魔",
            powerNote: "强",
            milestones: [null, { chapter: 1 }, { chapter: 2, realm: "筑基" }],
          },
        },
        {
          characterName: "无里程碑者",
          currentLocation: "山谷",
          status: "静修",
          equipment: [],
          abilities: [],
          relationships: { 林渊: "友" },
          lastUpdatedChapter: 4,
          lastUpdatedAt: "2026-12-11",
          cultivation: { realm: "炼气", milestones: "bad" },
        },
      ],
    })
    expect(chars.characters).toHaveLength(2)
    expect(chars.characters[0]?.equipment).toEqual(["剑"])
    expect(chars.characters[0]?.abilities).toEqual([])
    expect(chars.characters[0]?.relationships).toEqual({})
    expect(chars.characters[0]?.lastUpdatedChapter).toBe(0)
    expect(chars.characters[0]?.lastSeenChapter).toBe(7)
    expect(chars.characters[0]?.cultivation?.realm).toBe("")
    expect(chars.characters[0]?.cultivation?.milestones).toHaveLength(1)
    expect(chars.characters[1]?.cultivation?.milestones).toEqual([])

    expect(normalizeResourceLedgerStore(null)).toEqual({ entries: [], lastUpdated: "" })
    const fromLegacyResources = normalizeResourceLedgerStore({
      lastUpdated: "2026-12-11",
      resources: [
        null,
        { item: "  " },
        { item: "灵石", currentHolder: 12, acquiredChapter: Number.NaN, transferHistory: [null, { fromChapter: 1 }] },
        { item: "丹药", currentHolder: "林渊", acquiredChapter: 3, transferHistory: "bad" },
      ],
    })
    expect(fromLegacyResources.entries).toHaveLength(2)
    expect(fromLegacyResources.entries[0]?.currentHolder).toBe("")
    expect(fromLegacyResources.entries[0]?.acquiredChapter).toBe(1)
    expect(fromLegacyResources.entries[0]?.transferHistory).toHaveLength(1)
    expect(fromLegacyResources.entries[1]?.transferHistory).toEqual([])

    expect(normalizeResourceLedgerStore({ other: [] })).toEqual({ entries: [], lastUpdated: "" })
  })

  it("isCharacterCurrentlyAlive、buildCharacterLedgerRows、filter、buildRealmDistribution、KPIs 与 splitCsvTokens", () => {
    const store = makeCharStore()
    expect(isCharacterCurrentlyAlive(store.characters[0]!)).toBe(true)
    expect(isCharacterCurrentlyAlive(store.characters[1]!)).toBe(false)
    expect(isCharacterCurrentlyAlive({ ...store.characters[0]!, isAlive: undefined, deathChapter: 9 })).toBe(false)

    // 多个资源归同一持有者 + 空白持有者 + 非数组防御
    const resources: ResourceEntry[] = [
      ...makeResourceStore().entries,
      { item: "聚灵丹", currentHolder: "林渊", acquiredChapter: 2, transferHistory: [] },
    ]
    const rows = buildCharacterLedgerRows(store.characters, resources)
    expect(rows[0]?.heldItems).toHaveLength(2)
    expect(rows[0]?.latestChapter).toBe(5)
    expect(rows[0]?.milestoneCount).toBe(2)
    expect(rows[1]?.milestoneCount).toBe(0)
    expect(buildCharacterLedgerRows(null as unknown as CharacterState[], null as unknown as ResourceEntry[])).toEqual([])

    expect(filterCharacterLedgerRows(null as unknown as typeof rows, "all", "")).toEqual([])
    expect(filterCharacterLedgerRows(rows, "alive", "").map((r) => r.character.characterName)).toEqual(["林渊"])
    expect(filterCharacterLedgerRows(rows, "deceased", "").map((r) => r.character.characterName)).toEqual(["陈长老"])
    expect(filterCharacterLedgerRows(rows, "all", "聚灵丹").map((r) => r.character.characterName)).toEqual(["林渊"])
    expect(filterCharacterLedgerRows(rows, "all", "青霜剑").map((r) => r.character.characterName)).toEqual(["林渊"])
    expect(filterCharacterLedgerRows(rows, "all", "筑基").map((r) => r.character.characterName)).toEqual(["林渊"])

    expect(filterResourceEntries(null as unknown as ResourceEntry[], null, "")).toEqual([])
    expect(filterResourceEntries(resources, "林渊", "")).toHaveLength(2)
    expect(filterResourceEntries(resources, null, "开篇拾取").map((e) => e.item)).toEqual(["青铜令牌"])
    expect(filterResourceEntries(resources, "不存在", "")).toEqual([])

    // RealmDistribution：同境界多人 + 排序（按人数降序，再按名称）
    const extraCultivators: CharacterState[] = [
      ...store.characters,
      { ...store.characters[0]!, characterName: "苏七", cultivation: { realm: "筑基", milestones: [] } },
      { ...store.characters[0]!, characterName: "赵虎", cultivation: { realm: "金丹", milestones: [] } },
      { ...store.characters[0]!, characterName: "阿青", cultivation: { realm: "元婴", milestones: [] } },
    ]
    expect(buildRealmDistribution(null as unknown as CharacterState[])).toEqual([])
    const buckets = buildRealmDistribution(extraCultivators)
    expect(buckets[0]).toEqual({ realm: "筑基", count: 2, characters: ["林渊", "苏七"] })
    expect(buckets).toHaveLength(3)

    // KPI：覆盖仅靠 milestones 计为 trackedCultivators 的分支与非数组防御
    const milestoneOnly: CharacterState = {
      ...store.characters[1]!,
      cultivation: { realm: "", milestones: [{ chapter: 1, realm: "炼气" }] },
    }
    const kpis = computeStateLedgerKpis([store.characters[0]!, milestoneOnly], resources, 3)
    expect(kpis).toEqual({
      totalCharacters: 2,
      aliveCharacters: 1,
      deceasedCharacters: 1,
      totalItems: 3,
      totalTransfers: 2,
      trackedCultivators: 2,
      discrepancyCount: 3,
    })
    expect(computeStateLedgerKpis(null as unknown as CharacterState[], null as unknown as ResourceEntry[], 0).totalCharacters).toBe(0)

    expect(splitCsvTokens("剑, 盾；甲、剑\n符，玉")).toEqual(["剑", "盾", "甲", "符", "玉"])
  })

  it("upsertCharacterInStore 与 applyBreakthroughInStore 覆盖新增、更新、死亡、清空修炼备注与边界值", () => {
    const store = makeCharStore()
    // 空白角色名直接返回原 store
    expect(
      upsertCharacterInStore(
        store,
        {
          characterName: "   ",
          currentLocation: "",
          status: "",
          equipment: [],
          abilities: [],
          isAlive: true,
          lastUpdatedChapter: 1,
        },
        "2026-12-12",
      ),
    ).toBe(store)

    // 更新既有角色（不带 cultivation 保留既有 cultivation、relationships、emotion；设为死亡并附 deathChapter）
    const updatedExisting = upsertCharacterInStore(
      store,
      {
        characterName: "林渊",
        currentLocation: "秘境",
        status: "重伤",
        equipment: ["断剑"],
        abilities: ["剑遁"],
        isAlive: false,
        deathChapter: 8.9,
        lastUpdatedChapter: 8,
      },
      "2026-12-12",
    )
    const lin = updatedExisting.characters.find((c) => c.characterName === "林渊")
    expect(lin?.relationships).toEqual({ 苏七: "同门" })
    expect(lin?.emotion).toEqual({ valence: 0.2, arousal: -0.3, dominance: 0.5 })
    expect(lin?.cultivation?.realm).toBe("筑基")
    expect(lin?.deathChapter).toBe(8)

    // 新增带 cultivation 的角色且 chapter <= 0 兜底为 1
    const inserted = upsertCharacterInStore(
      updatedExisting,
      {
        characterName: "苏七",
        currentLocation: "黑市",
        status: "活跃",
        equipment: [],
        abilities: [],
        isAlive: true,
        lastUpdatedChapter: 0,
        cultivation: { realm: "炼气", milestones: [] },
      },
      "2026-12-12",
    )
    const su = inserted.characters.find((c) => c.characterName === "苏七")
    expect(su?.lastUpdatedChapter).toBe(1)
    expect(su?.cultivation?.realm).toBe("炼气")

    // applyBreakthroughInStore：带非空 system/bottleneck/powerNote，再清空三者
    const bt1 = applyBreakthroughInStore(
      inserted,
      "苏七",
      { chapter: 5, realm: "筑基", stage: "初期", note: "灵泉破境" },
      "青云剑道",
      "灵气不足",
      "战力翻倍",
      "2026-12-12",
    )
    expect(bt1.characters.find((c) => c.characterName === "苏七")?.cultivation?.system).toBe("青云剑道")
    expect(bt1.characters.find((c) => c.characterName === "苏七")?.cultivation?.bottleneck).toBe("灵气不足")
    expect(bt1.characters.find((c) => c.characterName === "苏七")?.cultivation?.powerNote).toBe("战力翻倍")

    const bt2 = applyBreakthroughInStore(
      bt1,
      "苏七",
      { chapter: 9, realm: "金丹" },
      "   ",
      "",
      "",
      "2026-12-13",
    )
    expect(bt2.characters.find((c) => c.characterName === "苏七")?.cultivation?.system).toBeUndefined()
    expect(bt2.characters.find((c) => c.characterName === "苏七")?.cultivation?.bottleneck).toBeUndefined()
    expect(bt2.characters.find((c) => c.characterName === "苏七")?.cultivation?.powerNote).toBeUndefined()
  })

  it("recordResourceEventInStore 覆盖全部分支（空名、stock/gain/loss/transfer、多持有者匹配回退）", () => {
    let store: ResourceLedgerStore = { lastUpdated: "2026-12-11", entries: [] }
    // 空物品名直接返回原 store
    expect(
      recordResourceEventInStore(
        store,
        { item: "  ", chapter: 1, fromHolder: "", toHolder: "林渊", kind: "gain", delta: 1 },
        "2026-12-11",
      ),
    ).toBe(store)

    // 1. stock 创建新条目（无 toHolder，落到 fromHolder）
    store = recordResourceEventInStore(
      store,
      { item: "灵玉", chapter: 0, fromHolder: "林渊", toHolder: "", kind: "stock", stockBalance: 10, unit: "块", evidence: "盘点" },
      "2026-12-11",
    )
    expect(store.entries[0]?.currentHolder).toBe("林渊")
    expect(store.entries[0]?.currentBalance).toBe(10)
    expect(store.entries[0]?.acquiredChapter).toBe(1)

    // 2. 无持有者（unowned）创建并再以 gain 无 toHolder 命中 unownedIdx
    store = recordResourceEventInStore(
      store,
      { item: "秘钥", chapter: 1, fromHolder: "", toHolder: "", kind: "gain" },
      "2026-12-11",
    )
    store = recordResourceEventInStore(
      store,
      { item: "秘钥", chapter: 2, fromHolder: "", toHolder: "", kind: "gain", delta: 2 },
      "2026-12-11",
    )
    expect(store.entries.find((e) => e.item === "秘钥")?.currentBalance).toBe(2)

    // 3. 单一条目同名物品：gain 无 toHolder 且无 unowned -> 命中 sameItem.length === 1
    store = recordResourceEventInStore(
      store,
      { item: "灵玉", chapter: 3, fromHolder: "", toHolder: "", kind: "stock", stockBalance: 15 },
      "2026-12-11",
    )
    expect(store.entries.find((e) => e.item === "灵玉")?.currentBalance).toBe(15)

    // 4. transfer / loss 匹配顺序：fromHolder 直接命中(fromIdx>=0) -> fromHolder 未命中但 toHolder 命中 -> 单条目兜底 -> 多条目新建
    store = recordResourceEventInStore(
      store,
      { item: "灵玉", chapter: 3, fromHolder: "林渊", toHolder: "林渊", kind: "loss", delta: 2, unit: "块" },
      "2026-12-11",
    )
    expect(store.entries.find((e) => e.item === "灵玉")?.currentBalance).toBe(13)

    store = recordResourceEventInStore(
      store,
      { item: "灵玉", chapter: 4, fromHolder: "未知者", toHolder: "林渊", kind: "loss", delta: 3 },
      "2026-12-11",
    )
    expect(store.entries.find((e) => e.item === "灵玉")?.currentBalance).toBe(10)

    store = recordResourceEventInStore(
      store,
      { item: "灵玉", chapter: 5, fromHolder: "未知A", toHolder: "", kind: "transfer" },
      "2026-12-11",
    )
    expect(store.entries.find((e) => e.item === "灵玉")?.currentHolder).toBe("林渊")

    // 增加第二名灵玉持有者，触发 multi-holder 不串改与 sameItem.length > 1 返回 -1
    store = recordResourceEventInStore(
      store,
      { item: "灵玉", chapter: 6, fromHolder: "", toHolder: "苏七", kind: "gain", delta: 4 },
      "2026-12-11",
    )
    store = recordResourceEventInStore(
      store,
      { item: "灵玉", chapter: 7, fromHolder: "", toHolder: "", kind: "gain", delta: 1 },
      "2026-12-11",
    )
    store = recordResourceEventInStore(
      store,
      { item: "灵玉", chapter: 8, fromHolder: "路人甲", toHolder: "路人乙", kind: "transfer" },
      "2026-12-11",
    )
    expect(store.entries.filter((e) => e.item === "灵玉")).toHaveLength(4)
  })
})

describe("StateLedger 三大子面板独立覆盖（Character / Resource / Cultivation）", () => {
  afterEach(() => cleanup())

  it("StateLedgerCharacterPane：空态、编辑已有角色、勾选死亡与死亡章、Escape 关闭、saving 锁与 rows 变化自动关闭", async () => {
    const onVitalFilterChange = vi.fn()
    const onSaveCharacter = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const onJumpChapter = vi.fn()
    const onInspectHolderItems = vi.fn()

    const rows = buildCharacterLedgerRows(makeCharStore().characters, makeResourceStore().entries)

    const { rerender } = render(
      <StateLedgerCharacterPane
        rows={[]}
        vitalFilter="all"
        onVitalFilterChange={onVitalFilterChange}
        saving={false}
        onSaveCharacter={onSaveCharacter}
        onJumpChapter={onJumpChapter}
        onInspectHolderItems={onInspectHolderItems}
      />,
    )
    expect(screen.getByText("visualStudio.stateLedger.emptyCharactersTitle")).toBeTruthy()

    rerender(
      <StateLedgerCharacterPane
        rows={rows}
        vitalFilter="all"
        onVitalFilterChange={onVitalFilterChange}
        saving={false}
        onSaveCharacter={onSaveCharacter}
        onJumpChapter={onJumpChapter}
        onInspectHolderItems={onInspectHolderItems}
      />,
    )

    // 卡片点击章号跳转与点击持有物品跳转，以及存活筛选按钮
    fireEvent.click(screen.getByTestId("vital-filter-alive"))
    expect(onVitalFilterChange).toHaveBeenCalledWith("alive")
    fireEvent.click(screen.getByTestId("vital-filter-deceased"))
    expect(onVitalFilterChange).toHaveBeenCalledWith("deceased")
    fireEvent.click(screen.getAllByText(/visualStudio\.stateLedger\.chapterStamp/)[0]!)
    expect(onJumpChapter).toHaveBeenCalledWith(5)
    fireEvent.click(screen.getByText(/visualStudio\.stateLedger\.heldItemsBadge/))
    expect(onInspectHolderItems).toHaveBeenCalledWith("林渊")

    // 打开新增角色表单：填写 name/location/status、验证重名告警与 rows 变化保留 isNew，再用 X 按钮关闭
    fireEvent.click(screen.getByTestId("state-ledger-add-character"))
    fireEvent.change(screen.getByTestId("character-form-name"), { target: { value: "林渊" } })
    expect(screen.getByTestId("character-duplicate-alert")).toBeTruthy()
    expect((screen.getByTestId("character-form-submit") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId("character-form-name"), { target: { value: "新角色苏七" } })
    fireEvent.change(screen.getByTestId("character-form-location"), { target: { value: "黑市" } })
    fireEvent.change(screen.getByTestId("character-form-status"), { target: { value: "潜行中" } })
    rerender(
      <StateLedgerCharacterPane
        rows={[rows[0]!]}
        existingNames={["林渊", "陈长老"]}
        vitalFilter="all"
        onVitalFilterChange={onVitalFilterChange}
        saving={false}
        onSaveCharacter={onSaveCharacter}
        onJumpChapter={onJumpChapter}
        onInspectHolderItems={onInspectHolderItems}
      />,
    )
    expect(screen.getByTestId("state-ledger-character-editor")).toBeTruthy()
    fireEvent.click(screen.getByLabelText("common.cancel"))
    expect(screen.queryByTestId("state-ledger-character-editor")).toBeNull()

    // 恢复完整 rows（带一个无 stage 的修炼角色），继续编辑已有角色
    const noStageRow = buildCharacterLedgerRows(
      [{ ...makeCharStore().characters[1]!, cultivation: { realm: "金丹", milestones: [] } }],
      [],
    )[0]!
    rerender(
      <StateLedgerCharacterPane
        rows={[rows[0]!, noStageRow]}
        vitalFilter="all"
        onVitalFilterChange={onVitalFilterChange}
        saving={false}
        onSaveCharacter={onSaveCharacter}
        onJumpChapter={onJumpChapter}
        onInspectHolderItems={onInspectHolderItems}
      />,
    )

    // 打开编辑已有角色表单，编辑全部字段并切为已故填死亡章
    fireEvent.click(screen.getByTestId("edit-character-林渊"))
    expect((screen.getByTestId("character-form-name") as HTMLInputElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId("character-form-equipment"), { target: { value: "剑, 符" } })
    fireEvent.change(screen.getByTestId("character-form-abilities"), { target: { value: "御剑" } })
    fireEvent.change(screen.getByTestId("character-form-chapter"), { target: { value: "0" } })
    fireEvent.click(screen.getByTestId("character-form-alive"))
    const deathInput = screen.getByLabelText("visualStudio.stateLedger.fieldDeathChapter")
    fireEvent.change(deathInput, { target: { value: "7" } })

    // 首次提交返回 false -> 不关闭编辑框
    await act(async () => {
      fireEvent.click(screen.getByTestId("character-form-submit"))
    })
    expect(screen.getByTestId("state-ledger-character-editor")).toBeTruthy()

    // saving=true 时按 Escape 不关闭且显示 saving 文案
    rerender(
      <StateLedgerCharacterPane
        rows={rows}
        vitalFilter="all"
        onVitalFilterChange={onVitalFilterChange}
        saving={true}
        onSaveCharacter={onSaveCharacter}
        onJumpChapter={onJumpChapter}
        onInspectHolderItems={onInspectHolderItems}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("state-ledger-character-editor"), { key: "Escape" })
    expect(screen.getByTestId("state-ledger-character-editor")).toBeTruthy()
    expect(screen.getByTestId("character-form-submit").textContent).toContain("saving")

    // saving=false 时按 Escape 关闭
    rerender(
      <StateLedgerCharacterPane
        rows={rows}
        vitalFilter="all"
        onVitalFilterChange={onVitalFilterChange}
        saving={false}
        onSaveCharacter={onSaveCharacter}
        onJumpChapter={onJumpChapter}
        onInspectHolderItems={onInspectHolderItems}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("state-ledger-character-editor"), { key: "Escape" })
    expect(screen.queryByTestId("state-ledger-character-editor")).toBeNull()

    // 打开编辑后 rows 移除了该角色 -> 自动关闭编辑框
    fireEvent.click(screen.getByTestId("edit-character-林渊"))
    rerender(
      <StateLedgerCharacterPane
        rows={[rows[1]!]}
        vitalFilter="deceased"
        onVitalFilterChange={onVitalFilterChange}
        saving={false}
        onSaveCharacter={onSaveCharacter}
        onJumpChapter={onJumpChapter}
        onInspectHolderItems={onInspectHolderItems}
      />,
    )
    expect(screen.queryByTestId("state-ledger-character-editor")).toBeNull()

    // 编辑陈长老并点取消按钮关闭，再打开提交成功关闭
    fireEvent.click(screen.getByTestId("edit-character-陈长老"))
    fireEvent.click(screen.getByText("common.cancel"))
    expect(screen.queryByTestId("state-ledger-character-editor")).toBeNull()

    fireEvent.click(screen.getByTestId("edit-character-陈长老"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("character-form-submit"))
    })
    expect(screen.queryByTestId("state-ledger-character-editor")).toBeNull()
  })

  it("StateLedgerResourcePane：持有者过滤、对账差异/通过横幅、流水事件表单(stock/transfer/gain/loss)与空态", async () => {
    const onHolderFilterChange = vi.fn()
    const onRecordEvent = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    const onRunReconcile = vi.fn().mockResolvedValue(undefined)
    const onApplyReconcile = vi.fn().mockResolvedValue(undefined)
    const onDismissReconcile = vi.fn()
    const onJumpChapter = vi.fn()

    const entries: ResourceEntry[] = [
      ...makeResourceStore().entries,
      {
        item: "星辰砂",
        currentHolder: "苏七",
        acquiredChapter: 4,
        transferHistory: [
          { fromChapter: 4, fromHolder: "", toHolder: "苏七", kind: "stock", stockBalance: 5, unit: "克" },
        ],
        currentBalance: 5,
        unit: "克",
      },
    ]

    const previewWithIssues: ResourceLedgerReconcileResult = {
      ok: false,
      checkedPairs: 2,
      balancedPairs: 1,
      updatedStore: makeResourceStore(),
      discrepancies: [
        {
          ref: "d1",
          subject: "林渊",
          resource: "灵石",
          unit: "块",
          prevChapter: 1,
          chapter: 2,
          prevBalance: 100,
          netDelta: -30,
          expectedBalance: 70,
          actualStock: 50,
          diff: -20,
          message: "结余不一致",
          evidence: "第2章剩余50块灵石",
        },
      ],
    }

    const { rerender } = render(
      <StateLedgerResourcePane
        entries={entries}
        holderFilter="林渊"
        availableHolders={["林渊", "苏七"]}
        onHolderFilterChange={onHolderFilterChange}
        saving={false}
        reconciling={true}
        reconcilePreview={previewWithIssues}
        onRecordEvent={onRecordEvent}
        onRunReconcile={onRunReconcile}
        onApplyReconcile={onApplyReconcile}
        onDismissReconcile={onDismissReconcile}
        onJumpChapter={onJumpChapter}
      />,
    )

    // 持有者切换：点已选中holder取消、点未选中holder选中、点全部归零
    fireEvent.click(screen.getByText("林渊", { selector: "button" }))
    expect(onHolderFilterChange).toHaveBeenCalledWith(null)
    fireEvent.click(screen.getByText("苏七", { selector: "button" }))
    expect(onHolderFilterChange).toHaveBeenCalledWith("苏七")
    fireEvent.click(screen.getByText("visualStudio.stateLedger.allHolders"))
    expect(onHolderFilterChange).toHaveBeenCalledWith(null)

    // 差异横幅：跳章、应用、关闭
    fireEvent.click(screen.getByText(/visualStudio\.stateLedger\.chapterStamp/))
    expect(onJumpChapter).toHaveBeenCalledWith(2)
    fireEvent.click(screen.getByTestId("resource-reconcile-apply"))
    expect(onApplyReconcile).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText("common.close"))
    expect(onDismissReconcile).toHaveBeenCalledTimes(1)

    // 卡片内流转按钮 -> 预填 transfer，delta 输入框禁用；修改 fromHolder、toHolder、chapter、unit、evidence 为不同值以触发全部 onChange
    fireEvent.click(screen.getAllByText("visualStudio.stateLedger.addTransfer")[0]!)
    expect((screen.getByTestId("resource-form-delta") as HTMLInputElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId("resource-form-from"), { target: { value: "长老院" } })
    fireEvent.change(screen.getByTestId("resource-form-to"), { target: { value: "苏七" } })
    fireEvent.change(screen.getByTestId("resource-form-chapter"), { target: { value: "0" } })
    fireEvent.change(screen.getByTestId("resource-form-unit"), { target: { value: "块" } })
    fireEvent.change(
      screen.getByPlaceholderText("visualStudio.stateLedger.fieldEvidencePlaceholder"),
      { target: { value: "当面移交" } },
    )
    // 第一次返回 false 保留表单
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-form-submit"))
    })
    expect(screen.getByTestId("resource-event-form")).toBeTruthy()

    // 切换为 stock 填数值并成功提交关闭
    fireEvent.change(screen.getByTestId("resource-form-kind"), { target: { value: "stock" } })
    fireEvent.change(screen.getByTestId("resource-form-delta"), { target: { value: "12" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-form-submit"))
    })
    expect(screen.queryByTestId("resource-event-form")).toBeNull()
    expect(onRecordEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "stock", stockBalance: 12, chapter: 1 }),
    )

    // 点击卡片内流水章号按钮
    fireEvent.click(screen.getByText("Ch.1"))
    expect(onJumpChapter).toHaveBeenCalledWith(1)

    // 打开新增事件表单 -> 测 X 按钮关闭、底部取消按钮关闭、以及提交 gain
    fireEvent.click(screen.getByTestId("resource-add-event"))
    fireEvent.click(screen.getByLabelText("common.cancel"))
    expect(screen.queryByTestId("resource-event-form")).toBeNull()

    fireEvent.click(screen.getByTestId("resource-add-event"))
    fireEvent.click(screen.getByText("common.cancel"))
    expect(screen.queryByTestId("resource-event-form")).toBeNull()

    fireEvent.click(screen.getByTestId("resource-add-event"))
    fireEvent.change(screen.getByTestId("resource-form-item"), { target: { value: "丹炉" } })
    fireEvent.change(screen.getByTestId("resource-form-delta"), { target: { value: "" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-form-submit"))
    })
    expect(onRecordEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ item: "丹炉", kind: "gain", delta: undefined }),
    )

    // 空态 + ok=true 预览横幅 + 触发扫描对账按钮
    rerender(
      <StateLedgerResourcePane
        entries={[]}
        holderFilter={null}
        availableHolders={[]}
        onHolderFilterChange={onHolderFilterChange}
        saving={false}
        reconciling={false}
        reconcilePreview={{ ok: true, checkedPairs: 1, balancedPairs: 1, updatedStore: makeResourceStore(), discrepancies: [] }}
        onRecordEvent={onRecordEvent}
        onRunReconcile={onRunReconcile}
        onApplyReconcile={onApplyReconcile}
        onDismissReconcile={onDismissReconcile}
        onJumpChapter={onJumpChapter}
      />,
    )
    fireEvent.click(screen.getByTestId("resource-run-reconcile"))
    expect(onRunReconcile).toHaveBeenCalledTimes(1)
    expect(screen.getByText("visualStudio.stateLedger.emptyItemsTitle")).toBeTruthy()
    expect(screen.getByTestId("resource-reconcile-preview").textContent).toContain("reconcilePassed")
  })

  it("StateLedgerCultivationPane：空态、8 条里程碑展开折叠、全部力量体系方向/空阶梯、编辑全部字段、Escape 与错误展示", async () => {
    const onRecordBreakthrough = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const onJumpChapter = vi.fn()

    const manyMilestones = Array.from({ length: 8 }, (_, idx) => ({
      chapter: idx + 1,
      realm: `境${idx + 1}`,
      stage: idx % 2 === 0 ? "初期" : undefined,
      note: idx === 0 ? "首次破境" : undefined,
    }))
    const chars: CharacterState[] = [
      {
        ...makeCharStore().characters[0]!,
        cultivation: {
          system: "青云剑道",
          realm: "筑基",
          stage: "初期",
          bottleneck: "剑意未圆",
          powerNote: "越级斩金丹",
          milestones: manyMilestones,
        },
      },
      {
        ...makeCharStore().characters[1]!,
        cultivation: undefined,
      },
    ]

    const { rerender } = render(
      <StateLedgerCultivationPane
        characters={[]}
        realmBuckets={[]}
        powerSystems={[]}
        saving={false}
        onRecordBreakthrough={onRecordBreakthrough}
        onJumpChapter={onJumpChapter}
      />,
    )
    expect(screen.getByText("visualStudio.stateLedger.emptyCultivationTitle")).toBeTruthy()

    rerender(
      <StateLedgerCultivationPane
        characters={chars}
        realmBuckets={buildRealmDistribution(chars)}
        powerSystems={SAMPLE_POWER_SYSTEMS}
        saving={false}
        saveError="保存失败告警"
        onRecordBreakthrough={onRecordBreakthrough}
        onJumpChapter={onJumpChapter}
      />,
    )

    // 境界分布条与里程碑展开/收起
    expect(screen.getByTestId("cultivation-realm-distribution")).toBeTruthy()
    expect(screen.getByText("visualStudio.stateLedger.realmUnrecorded")).toBeTruthy()
    const expandBtn = screen.getByText(/visualStudio\.stateLedger\.showAllMilestones/)
    fireEvent.click(expandBtn)
    expect(screen.getByText("visualStudio.stateLedger.collapseMilestones")).toBeTruthy()
    fireEvent.click(screen.getByText("Ch.1"))
    expect(onJumpChapter).toHaveBeenCalledWith(1)
    fireEvent.click(screen.getByText("visualStudio.stateLedger.collapseMilestones"))
    expect(screen.getByText(/visualStudio\.stateLedger\.showAllMilestones/)).toBeTruthy()

    // 顶部按钮打开突破表单：命中 ascending 体系「青云剑道」的快捷选单
    fireEvent.click(screen.getByTestId("cultivation-add-breakthrough"))
    expect(screen.getByRole("alert").textContent).toBe("保存失败告警")
    expect(screen.getByTestId("cultivation-quickpick-金丹")).toBeTruthy()
    fireEvent.click(screen.getByTestId("cultivation-quickpick-金丹"))
    expect(screen.getByTestId("cultivation-quickpick-金丹").getAttribute("aria-pressed")).toBe("true")

    // 切换角色到陈长老（无 system -> 回落到第一个 descending 体系「非凡序列」）并手动编辑 realm/stage
    fireEvent.change(screen.getByTestId("breakthrough-character"), { target: { value: "陈长老" } })
    expect(screen.getByTestId("cultivation-quickpick-序列九")).toBeTruthy()
    fireEvent.change(screen.getByTestId("breakthrough-realm"), { target: { value: "元婴" } })
    fireEvent.change(screen.getByTestId("breakthrough-stage"), { target: { value: "后期" } })
    // 切换回林渊
    fireEvent.change(screen.getByTestId("breakthrough-character"), { target: { value: "林渊" } })

    // 切换体系为空阶梯 -> 不渲染 quickpick 容器
    fireEvent.change(screen.getByTestId("breakthrough-system"), { target: { value: "空阶梯" } })
    expect(screen.queryByTestId("cultivation-power-quickpick")).toBeNull()

    // 填写 bottleneck、powerNote、note、无效章号
    fireEvent.change(
      screen.getByPlaceholderText("visualStudio.stateLedger.fieldBottleneckPlaceholder"),
      { target: { value: "新瓶颈" } },
    )
    fireEvent.change(
      screen.getByPlaceholderText("visualStudio.stateLedger.fieldPowerNotePlaceholder"),
      { target: { value: "新战力评注" } },
    )
    fireEvent.change(screen.getByTestId("breakthrough-note"), { target: { value: "顿悟突破" } })
    fireEvent.change(screen.getByTestId("breakthrough-chapter"), { target: { value: "0" } })

    // 首次提交返回 false -> 表单不关闭
    await act(async () => {
      fireEvent.click(screen.getByTestId("breakthrough-submit"))
    })
    expect(screen.getByTestId("cultivation-breakthrough-form")).toBeTruthy()

    // saving=true 时显示 Loader2 并拦截 Escape
    rerender(
      <StateLedgerCultivationPane
        characters={chars}
        realmBuckets={buildRealmDistribution(chars)}
        powerSystems={SAMPLE_POWER_SYSTEMS}
        saving={true}
        onRecordBreakthrough={onRecordBreakthrough}
        onJumpChapter={onJumpChapter}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("cultivation-breakthrough-form"), { key: "Escape" })
    expect(screen.getByTestId("cultivation-breakthrough-form")).toBeTruthy()

    // saving=false 时第二次提交成功关闭（带有效正章号、空 stage/note）
    rerender(
      <StateLedgerCultivationPane
        characters={chars}
        realmBuckets={buildRealmDistribution(chars)}
        powerSystems={SAMPLE_POWER_SYSTEMS}
        saving={false}
        onRecordBreakthrough={onRecordBreakthrough}
        onJumpChapter={onJumpChapter}
      />,
    )
    fireEvent.change(screen.getByTestId("breakthrough-chapter"), { target: { value: "12" } })
    fireEvent.change(screen.getByTestId("breakthrough-stage"), { target: { value: "" } })
    fireEvent.change(screen.getByTestId("breakthrough-note"), { target: { value: "" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("breakthrough-submit"))
    })
    expect(screen.queryByTestId("cultivation-breakthrough-form")).toBeNull()

    // 再次打开后测试底部取消按钮、X 按钮、Escape 关闭 + 角色列表变化自动清空 draft
    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    fireEvent.click(screen.getByText("common.cancel"))
    expect(screen.queryByTestId("cultivation-breakthrough-form")).toBeNull()

    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    fireEvent.click(screen.getByLabelText("common.cancel"))
    expect(screen.queryByTestId("cultivation-breakthrough-form")).toBeNull()

    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    fireEvent.keyDown(screen.getByTestId("cultivation-breakthrough-form"), { key: "Escape" })
    expect(screen.queryByTestId("cultivation-breakthrough-form")).toBeNull()

    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    rerender(
      <StateLedgerCultivationPane
        characters={[chars[1]!]}
        realmBuckets={[]}
        powerSystems={[]}
        saving={false}
        onRecordBreakthrough={onRecordBreakthrough}
        onJumpChapter={onJumpChapter}
      />,
    )
    expect(screen.queryByTestId("cultivation-breakthrough-form")).toBeNull()
  })
})

describe("StateLedgerView 集成主控、默认 Tauri 探测、并发保护、跳章与切换项目全覆盖", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.project = { id: "p1", name: "测试书", path: "/book" }
    mocks.novelConfig = { genre: "urban" }
    mocks.dataVersion = 1
    mocks.isTauri = false
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.findChapterFileByNumber.mockResolvedValue("/book/wiki/chapters/ch1.md")
    mocks.loadBookRulesReadOnly.mockResolvedValue({ rules: { genreLock: { primary: "xianxia" } } })
    mocks.loadWorldBlueprintReadOnly.mockResolvedValue({ blueprint: { powerSystems: SAMPLE_POWER_SYSTEMS } })
  })

  afterEach(() => cleanup())

  it("覆盖默认 Tauri 探测（genreLock + powerSystems 成功与失败回退）、默认 chapterScanner 与手动开关修炼轨", async () => {
    mocks.isTauri = true
    mocks.listDirectory.mockResolvedValue([
      { name: "ch1-draft.md", path: "/book/wiki/chapters/ch1-draft.md", is_dir: false },
      { name: "note.md", path: "/book/wiki/chapters/note.md", is_dir: false },
      { name: "第2章 消耗.md", path: "/book/wiki/chapters/第2章 消耗.md", is_dir: false },
      { name: "第1章 获得.md", path: "/book/wiki/chapters/第1章 获得.md", is_dir: false },
      { name: "第3章 空.md", path: "/book/wiki/chapters/第3章 空.md", is_dir: false },
      { name: "第4章 损坏.md", path: "/book/wiki/chapters/第4章 损坏.md", is_dir: false },
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.includes("第1章")) return "林渊获得 100 块灵石。"
      if (p.includes("第2章")) return "林渊消耗 20 块灵石，现余 50 块灵石。"
      if (p.includes("第3章")) return "   "
      throw new Error("read err")
    })

    const resourceSaver = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={vi.fn().mockResolvedValue(undefined)}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={resourceSaver}
      />,
    )

    // Tauri 探测自动开启修炼轨
    await waitFor(() => expect(screen.getByTestId("state-ledger-tab-cultivation")).toBeTruthy())

    // 切到修炼标签后手动关闭修炼轨 -> 自动回切到 characters 标签
    fireEvent.click(screen.getByTestId("state-ledger-tab-cultivation"))
    expect(screen.getByTestId("state-ledger-cultivation-pane")).toBeTruthy()
    fireEvent.click(screen.getByTestId("toggle-cultivation-track"))
    await waitFor(() => expect(screen.getByTestId("state-ledger-characters-pane")).toBeTruthy())

    // 搜索框过滤
    fireEvent.change(screen.getByTestId("state-ledger-search"), { target: { value: "林渊" } })
    expect(screen.getByTestId("character-card-林渊")).toBeTruthy()
    expect(screen.queryByTestId("character-card-陈长老")).toBeNull()
    fireEvent.change(screen.getByTestId("state-ledger-search"), { target: { value: "" } })

    // 点击角色卡持有物品徽章 -> 自动切到 resources 并设置 holderFilter="林渊"
    fireEvent.click(screen.getByText(/visualStudio\.stateLedger\.heldItemsBadge/))
    expect(screen.getByTestId("state-ledger-resources-pane")).toBeTruthy()

    // 默认 chapterScanner 运行跨章对账 -> 展示预览（含差异）并关闭预览
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-run-reconcile"))
    })
    expect(screen.getByTestId("resource-reconcile-preview")).toBeTruthy()
    fireEvent.click(screen.getByText("common.close"))
    expect(screen.queryByTestId("resource-reconcile-preview")).toBeNull()

    // 新增资源流水事件并保存
    fireEvent.click(screen.getByTestId("resource-add-event"))
    fireEvent.change(screen.getByTestId("resource-form-item"), { target: { value: "符箓" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-form-submit"))
    })
    expect(resourceSaver).toHaveBeenCalledTimes(1)

    // 切换项目且 Tauri 两个只读加载器抛错 -> 捕获警告不崩溃，并重置筛选与 tab
    mocks.loadBookRulesReadOnly.mockRejectedValueOnce(new Error("rules err"))
    mocks.loadWorldBlueprintReadOnly.mockRejectedValueOnce(new Error("bp err"))
    mocks.project = { id: "p2", name: "第二本书", path: "/book2" }
    rerender(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue({ lastUpdated: "", characters: [] })}
        characterSaver={vi.fn().mockResolvedValue(undefined)}
        resourceLoader={vi.fn().mockResolvedValue({ lastUpdated: "", entries: [] })}
        resourceSaver={resourceSaver}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("state-ledger-characters-pane")).toBeTruthy())
    expect(screen.queryByTestId("state-ledger-tab-cultivation")).toBeNull()
  })

  it("覆盖加载骨架屏、跳章成功/缺失/抛错、保存与对账失败、以及并发写操作互斥守卫", async () => {
    let resolveChars!: (v: CharacterStateStore) => void
    const pendingChars = new Promise<CharacterStateStore>((r) => {
      resolveChars = r
    })
    let resolveSave!: () => void
    const slowSave = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveSave = r
        }),
    )
    const resourceSaver = vi.fn().mockRejectedValueOnce(new Error("res-save-fail"))
    const chapterScanner = vi.fn().mockRejectedValueOnce(new Error("scan-fail"))

    const { rerender } = render(
      <StateLedgerView
        characterLoader={() => pendingChars}
        characterSaver={slowSave}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={resourceSaver}
        chapterScanner={chapterScanner}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
        powerSystemsLoader={vi.fn().mockResolvedValue([])}
      />,
    )

    // 加载中展示骨架屏
    expect(screen.getByRole("status").textContent).toContain("common.loading")

    await act(async () => {
      resolveChars(makeCharStore())
    })
    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())

    // 跳章三种分支：成功、返回 null 展示 statusNotice、抛错捕获
    mocks.findChapterFileByNumber.mockResolvedValueOnce("/book/wiki/chapters/ch5.md")
    await act(async () => {
      fireEvent.click(screen.getAllByText(/visualStudio\.stateLedger\.chapterStamp/)[0]!)
    })
    expect(mocks.setSelectedFile).toHaveBeenCalledWith("/book/wiki/chapters/ch5.md")
    expect(mocks.setActiveView).toHaveBeenCalledWith("wiki")

    mocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    await act(async () => {
      fireEvent.click(screen.getAllByText(/visualStudio\.stateLedger\.chapterStamp/)[0]!)
    })
    expect(screen.getByRole("status").textContent).toContain("chapterFileNotFound")

    mocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("jump fail"))
    await act(async () => {
      fireEvent.click(screen.getAllByText(/visualStudio\.stateLedger\.chapterStamp/)[0]!)
    })

    // 触发慢保存并切到资源页点击扫描对账（resource-run-reconcile 不被 saving 禁用 -> 命中 busyRef.current 互斥守卫）
    fireEvent.click(screen.getByTestId("edit-character-林渊"))
    fireEvent.click(screen.getByTestId("character-form-submit"))
    expect(slowSave).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("state-ledger-tab-resources"))
    fireEvent.click(screen.getByTestId("resource-run-reconcile"))
    expect(chapterScanner).not.toHaveBeenCalled()
    await act(async () => {
      resolveSave()
    })

    // 在 resources 测试对账抛错与新增保存抛错
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-run-reconcile"))
    })
    expect(screen.getByTestId("state-ledger-save-error").textContent).toContain("scan-fail")

    fireEvent.click(screen.getByTestId("resource-add-event"))
    fireEvent.change(screen.getByTestId("resource-form-item"), { target: { value: "玉简" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-form-submit"))
    })
    expect(screen.getByTestId("state-ledger-save-error").textContent).toContain("res-save-fail")

    // dataVersion 递增触发同项目静默刷新（不闪骨架屏）
    mocks.dataVersion = 2
    rerender(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={slowSave}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={resourceSaver}
        chapterScanner={chapterScanner}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
        powerSystemsLoader={vi.fn().mockResolvedValue([])}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("state-ledger-resources-pane")).toBeTruthy())
  })

  it("覆盖无项目空态、加载失败与重试恢复、非 Tauri 默认探测、记录突破成功/失败、以及应用对账结果成功/失败", async () => {
    mocks.project = null
    const { rerender, unmount } = render(<StateLedgerView />)
    expect(screen.getByTestId("state-ledger-no-project")).toBeTruthy()

    // 非 Tauri 且不传 genreLockLoader/powerSystemsLoader，首次加载 characterLoader 失败 -> 展示 loadError 并重试成功
    mocks.project = { id: "p1", name: "修仙测试", path: "/book-x" }
    mocks.novelConfig = { genre: "xianxia" }
    mocks.isTauri = false
    const charLoader = vi
      .fn()
      .mockRejectedValueOnce(new Error("corrupt-chars"))
      .mockResolvedValue(makeCharStore())
    const charSaver = vi
      .fn()
      .mockRejectedValueOnce(new Error("bt-save-fail"))
      .mockResolvedValue(undefined)
    const resSaver = vi
      .fn()
      .mockRejectedValueOnce(new Error("apply-reconcile-fail"))
      .mockResolvedValue(undefined)
    const chapterScanner = vi.fn().mockResolvedValue([
      { chapter: 1, text: "林渊清点灵石，剩余 100 枚灵石。" },
      { chapter: 2, text: "林渊消耗 30 枚灵石。" },
      { chapter: 3, text: "林渊盘点储物袋，剩余 50 枚灵石。" },
    ])

    rerender(
      <StateLedgerView
        characterLoader={charLoader}
        characterSaver={charSaver}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={resSaver}
        chapterScanner={chapterScanner}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("state-ledger-load-error")).toBeTruthy())
    expect(screen.getByTestId("state-ledger-load-error").textContent).toContain("corrupt-chars")

    await act(async () => {
      fireEvent.click(screen.getByTestId("state-ledger-retry-load"))
    })
    await waitFor(() => expect(screen.getByTestId("state-ledger-tab-cultivation")).toBeTruthy())

    // 切到修炼标签并提交突破：先失败一次，再成功一次
    fireEvent.click(screen.getByTestId("state-ledger-tab-cultivation"))
    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    fireEvent.change(screen.getByTestId("breakthrough-realm"), { target: { value: "金丹" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("breakthrough-submit"))
    })
    expect(screen.getByTestId("state-ledger-save-error").textContent).toContain("bt-save-fail")

    await act(async () => {
      fireEvent.click(screen.getByTestId("breakthrough-submit"))
    })
    expect(charSaver).toHaveBeenCalledTimes(2)
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)

    // 切到物品标签：扫描跨章对账（含差异，触发 KPI discrepancyCount > 0 样式）-> 应用先失败再成功
    fireEvent.click(screen.getByTestId("state-ledger-tab-resources"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-run-reconcile"))
    })
    expect(screen.getByTestId("resource-reconcile-preview")).toBeTruthy()
    expect(screen.getByTestId("state-ledger-kpis").textContent).toContain("1")

    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-reconcile-apply"))
    })
    expect(screen.getByTestId("state-ledger-save-error").textContent).toContain("apply-reconcile-fail")

    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-reconcile-apply"))
    })
    expect(resSaver).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("resource-reconcile-preview")).toBeNull()

    // 卸载期间挂起保存/扫描不报错
    unmount()
  })

  it("覆盖 novelConfig 缺省、blueprint 无 powerSystems、非数组 powerSystemsLoader 与卸载/切项目期间全异步守卫", async () => {
    mocks.novelConfig = undefined
    mocks.isTauri = true
    mocks.loadBookRulesReadOnly.mockResolvedValue({ rules: {} })
    mocks.loadWorldBlueprintReadOnly.mockResolvedValue({ blueprint: {} })

    // 1. 首次加载挂起期间直接卸载：resolve 与 reject 均命中 cancelled/mounted 守卫
    let resolveLoad1!: (v: CharacterStateStore) => void
    const v1 = render(
      <StateLedgerView
        characterLoader={() => new Promise<CharacterStateStore>((r) => { resolveLoad1 = r })}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
      />,
    )
    v1.unmount()
    await act(async () => { resolveLoad1(makeCharStore()) })

    let rejectLoad2!: (e: Error) => void
    const v2 = render(
      <StateLedgerView
        characterLoader={() => new Promise<CharacterStateStore>((_, rej) => { rejectLoad2 = rej })}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
      />,
    )
    v2.unmount()
    await act(async () => { rejectLoad2(new Error("late-load-err")) })

    // 2. 非数组 powerSystemsLoader + 各类写操作挂起期间卸载（命中 isActive()=false 与 contextEpoch 守卫）
    const makeDeferred = <T,>() => {
      let resolve!: (v: T) => void
      let reject!: (e: Error) => void
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
      return { promise, resolve, reject }
    }

    // 2a. characterSaver resolve after unmount + jumpChapter resolve after unmount
    const dCharOk = makeDeferred<void>()
    const dJump = makeDeferred<string | null>()
    mocks.findChapterFileByNumber.mockReturnValueOnce(dJump.promise)
    const vChar = render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={() => dCharOk.promise}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        powerSystemsLoader={vi.fn().mockResolvedValue(null as unknown as readonly WorldPowerSystemSpec[])}
        genreLockLoader={vi.fn().mockResolvedValue("xianxia")}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())
    fireEvent.click(screen.getAllByText(/visualStudio\.stateLedger\.chapterStamp/)[0]!)
    fireEvent.click(screen.getByTestId("edit-character-林渊"))
    fireEvent.click(screen.getByTestId("character-form-submit"))
    vChar.unmount()
    await act(async () => {
      dCharOk.resolve(undefined)
      dJump.resolve("/book/wiki/chapters/ch5.md")
    })

    // 2b. characterSaver reject after unmount (catch isActive false)
    const dCharErr = makeDeferred<void>()
    const vCharErr = render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={() => dCharErr.promise}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        genreLockLoader={vi.fn().mockResolvedValue("xianxia")}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())
    fireEvent.click(screen.getByTestId("edit-character-林渊"))
    fireEvent.click(screen.getByTestId("character-form-submit"))
    vCharErr.unmount()
    await act(async () => { dCharErr.reject(new Error("late-save-err")) })

    // 2c. breakthrough resolve after unmount
    const dBt = makeDeferred<void>()
    const vBt = render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={() => dBt.promise}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        genreLockLoader={vi.fn().mockResolvedValue("xianxia")}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("state-ledger-tab-cultivation")).toBeTruthy())
    fireEvent.click(screen.getByTestId("state-ledger-tab-cultivation"))
    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    fireEvent.click(screen.getByTestId("breakthrough-submit"))
    vBt.unmount()
    await act(async () => { dBt.resolve(undefined) })

    // 2d. recordResource resolve after unmount
    const dRes = makeDeferred<void>()
    const vRes = render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={vi.fn().mockResolvedValue(undefined)}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={() => dRes.promise}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("state-ledger-tab-resources")).toBeTruthy())
    fireEvent.click(screen.getByTestId("state-ledger-tab-resources"))
    fireEvent.click(screen.getByTestId("resource-add-event"))
    fireEvent.change(screen.getByTestId("resource-form-item"), { target: { value: "木剑" } })
    fireEvent.click(screen.getByTestId("resource-form-submit"))
    vRes.unmount()
    await act(async () => { dRes.resolve(undefined) })

    // 2e. runReconcile resolve after unmount
    const dScan = makeDeferred<Array<{ chapter: number; text: string }>>()
    const vScan = render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={vi.fn().mockResolvedValue(undefined)}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        chapterScanner={() => dScan.promise}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("state-ledger-tab-resources")).toBeTruthy())
    fireEvent.click(screen.getByTestId("state-ledger-tab-resources"))
    fireEvent.click(screen.getByTestId("resource-run-reconcile"))
    vScan.unmount()
    await act(async () => { dScan.resolve([]) })

    // 2f. applyReconcile resolve after unmount
    const dApply = makeDeferred<void>()
    const vApply = render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={vi.fn().mockResolvedValue(undefined)}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={() => dApply.promise}
        chapterScanner={vi.fn().mockResolvedValue([{ chapter: 1, text: "林渊清点灵石，剩余 10 枚灵石。" }])}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("state-ledger-tab-resources")).toBeTruthy())
    fireEvent.click(screen.getByTestId("state-ledger-tab-resources"))
    await act(async () => { fireEvent.click(screen.getByTestId("resource-run-reconcile")) })
    fireEvent.click(screen.getByTestId("resource-reconcile-apply"))
    vApply.unmount()
    await act(async () => { dApply.resolve(undefined) })
  })
})
