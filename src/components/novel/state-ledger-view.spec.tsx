// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CharacterStateStore } from "@/lib/novel/character"
import type { ResourceLedgerStore } from "@/lib/novel/memory"
import { recordResourceEventInStore } from "./state-ledger-model"
import { StateLedgerView } from "./state-ledger-view"

const mocks = vi.hoisted(() => ({
  project: { id: "p1", name: "测试书", path: "/book" } as { id: string; name: string; path: string } | null,
  novelGenre: "urban",
  dataVersion: 1,
  bumpDataVersion: vi.fn(),
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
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
      novelConfig: { genre: mocks.novelGenre },
      dataVersion: mocks.dataVersion,
      bumpDataVersion: mocks.bumpDataVersion,
      setActiveView: mocks.setActiveView,
      setSelectedFile: mocks.setSelectedFile,
    }),
}))

function makeCharStore(): CharacterStateStore {
  return {
    lastUpdated: "2026-12-11",
    characters: [
      {
        characterName: "林渊",
        currentLocation: "青云峰",
        status: "精力充沛",
        equipment: ["青霜剑"],
        abilities: ["御剑"],
        relationships: {},
        isAlive: true,
        lastUpdatedChapter: 3,
        lastUpdatedAt: "2026-12-11",
      },
      {
        characterName: "陈长老",
        currentLocation: "剑冢",
        status: "陨落",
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
        transferHistory: [
          { fromChapter: 1, fromHolder: "遗迹", toHolder: "林渊", kind: "gain", delta: 1, unit: "枚" },
        ],
        currentBalance: 1,
        unit: "枚",
      },
    ],
  }
}

describe("StateLedgerView — 状态 · 物品 · 修炼进度台账", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.project = { id: "p1", name: "测试书", path: "/book" }
    mocks.novelGenre = "urban"
    mocks.dataVersion = 1
  })

  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("无打开项目时诚实展示空态", () => {
    mocks.project = null
    render(<StateLedgerView />)
    expect(screen.getByTestId("state-ledger-no-project")).toBeTruthy()
  })

  it("加载人物状态、支持存活筛选与新增人物落盘保存", async () => {
    const characterLoader = vi.fn().mockResolvedValue(makeCharStore())
    const characterSaver = vi.fn().mockResolvedValue(undefined)
    const resourceLoader = vi.fn().mockResolvedValue(makeResourceStore())
    const resourceSaver = vi.fn().mockResolvedValue(undefined)

    render(
      <StateLedgerView
        characterLoader={characterLoader}
        characterSaver={characterSaver}
        resourceLoader={resourceLoader}
        resourceSaver={resourceSaver}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())
    expect(screen.getByTestId("character-card-陈长老")).toBeTruthy()

    // 非修仙题材默认不显示修炼轨 tab
    expect(screen.queryByTestId("state-ledger-tab-cultivation")).toBeNull()

    // 存活筛选
    fireEvent.click(screen.getByTestId("vital-filter-alive"))
    expect(screen.getByTestId("character-card-林渊")).toBeTruthy()
    expect(screen.queryByTestId("character-card-陈长老")).toBeNull()

    // 新增人物并保存
    fireEvent.click(screen.getByTestId("state-ledger-add-character"))
    fireEvent.change(screen.getByTestId("character-form-name"), { target: { value: "苏七" } })
    fireEvent.change(screen.getByTestId("character-form-location"), { target: { value: "黑市" } })
    fireEvent.change(screen.getByTestId("character-form-status"), { target: { value: "潜伏调查" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("character-form-submit"))
    })

    expect(characterSaver).toHaveBeenCalledTimes(1)
    const savedStore = characterSaver.mock.calls[0]?.[1] as CharacterStateStore
    expect(savedStore.characters.some((c) => c.characterName === "苏七" && c.currentLocation === "黑市")).toBe(true)
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("物品流水支持 Candidate-first 跨章硬对账预览（未确认绝不写入）与确认落盘", async () => {
    const characterLoader = vi.fn().mockResolvedValue(makeCharStore())
    const resourceLoader = vi.fn().mockResolvedValue(makeResourceStore())
    const resourceSaver = vi.fn().mockResolvedValue(undefined)
    const chapterScanner = vi.fn().mockResolvedValue([
      { chapter: 1, text: "林渊获得 100 块灵石。" },
      { chapter: 2, text: "林渊消耗 30 块灵石，现余 70 块灵石。" },
    ])

    render(
      <StateLedgerView
        characterLoader={characterLoader}
        characterSaver={vi.fn().mockResolvedValue(undefined)}
        resourceLoader={resourceLoader}
        resourceSaver={resourceSaver}
        chapterScanner={chapterScanner}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())
    fireEvent.click(screen.getByTestId("state-ledger-tab-resources"))
    expect(screen.getByTestId("resource-card-青铜令牌")).toBeTruthy()

    // 扫描跨章对账 -> 只展示预览，不写入
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-run-reconcile"))
    })
    expect(screen.getByTestId("resource-reconcile-preview")).toBeTruthy()
    expect(resourceSaver).not.toHaveBeenCalled()

    // 作者点击确认写入后才落盘
    await act(async () => {
      fireEvent.click(screen.getByTestId("resource-reconcile-apply"))
    })
    expect(resourceSaver).toHaveBeenCalledTimes(1)
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("修仙题材自动开启修炼进度轨并支持记录突破里程碑", async () => {
    mocks.novelGenre = "xianxia"
    const characterSaver = vi.fn().mockResolvedValue(undefined)

    render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={characterSaver}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("state-ledger-tab-cultivation")).toBeTruthy())
    fireEvent.click(screen.getByTestId("state-ledger-tab-cultivation"))
    expect(screen.getByTestId("cultivation-card-林渊")).toBeTruthy()

    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    fireEvent.change(screen.getByTestId("breakthrough-realm"), { target: { value: "筑基" } })
    fireEvent.change(screen.getByTestId("breakthrough-stage"), { target: { value: "初期" } })
    fireEvent.change(screen.getByTestId("breakthrough-chapter"), { target: { value: "10" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("breakthrough-submit"))
    })

    expect(characterSaver).toHaveBeenCalledTimes(1)
    const savedStore = characterSaver.mock.calls[0]?.[1] as CharacterStateStore
    const lin = savedStore.characters.find((c) => c.characterName === "林渊")
    expect(lin?.cultivation?.realm).toBe("筑基")
    expect(lin?.cultivation?.milestones?.[0]?.chapter).toBe(10)
  })

  it("读取台账失败时锁写并展示重试态；保存失败时不关闭编辑表单", async () => {
    const characterLoader = vi
      .fn()
      .mockRejectedValueOnce(new Error("corrupt character-states.json"))
      .mockResolvedValueOnce(makeCharStore())
    const characterSaver = vi.fn().mockRejectedValueOnce(new Error("disk full"))

    render(
      <StateLedgerView
        characterLoader={characterLoader}
        characterSaver={characterSaver}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("state-ledger-load-error")).toBeTruthy())
    expect(screen.queryByTestId("state-ledger-add-character")).toBeNull()

    // 重试加载恢复
    await act(async () => {
      fireEvent.click(screen.getByTestId("state-ledger-retry-load"))
    })
    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())

    // 保存失败时保留已填写表单不丢失用户输入
    fireEvent.click(screen.getByTestId("state-ledger-add-character"))
    fireEvent.change(screen.getByTestId("character-form-name"), { target: { value: "苏七" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("character-form-submit"))
    })
    expect(screen.getByTestId("state-ledger-save-error")).toBeTruthy()
    expect((screen.getByTestId("character-form-name") as HTMLInputElement).value).toBe("苏七")
  })

  it("修炼标签不受人物标签 vitalFilter 隐藏过滤影响，且切换角色时刷新对应字段", async () => {
    mocks.novelGenre = "xianxia"
    const store = makeCharStore()
    store.characters[0].cultivation = { system: "青云剑道", realm: "筑基", stage: "初期", bottleneck: "剑意未圆", milestones: [] }
    store.characters[1].cultivation = { system: "古宗体修", realm: "金丹", stage: "中期", milestones: [] }

    render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(store)}
        characterSaver={vi.fn().mockResolvedValue(undefined)}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())
    // 在人物状态标签点「存活」后切换到修炼标签，已故的陈长老仍应在修炼梯队中可见
    fireEvent.click(screen.getByTestId("vital-filter-alive"))
    fireEvent.click(screen.getByTestId("state-ledger-tab-cultivation"))
    expect(screen.getByTestId("cultivation-card-陈长老")).toBeTruthy()

    // 突破表单切换角色时刷新该角色的境界，不串写前一位角色的字段
    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    expect((screen.getByTestId("breakthrough-realm") as HTMLInputElement).value).toBe("筑基")
    fireEvent.change(screen.getByTestId("breakthrough-character"), { target: { value: "陈长老" } })
    expect((screen.getByTestId("breakthrough-realm") as HTMLInputElement).value).toBe("金丹")
  })

  it("recordResourceEventInStore: loss 写入负 delta、transfer 不虚增余额、多持有者同名物品不冲突", () => {
    let store: ResourceLedgerStore = { lastUpdated: "2026-12-11", entries: [] }
    store = recordResourceEventInStore(
      store,
      { item: "灵石", chapter: 1, fromHolder: "", toHolder: "林渊", kind: "gain", delta: 100, unit: "块" },
      "2026-12-11",
    )
    store = recordResourceEventInStore(
      store,
      { item: "灵石", chapter: 1, fromHolder: "", toHolder: "苏七", kind: "gain", delta: 50, unit: "块" },
      "2026-12-11",
    )
    expect(store.entries).toHaveLength(2)

    store = recordResourceEventInStore(
      store,
      { item: "灵石", chapter: 2, fromHolder: "林渊", toHolder: "", kind: "loss", delta: 30, unit: "块" },
      "2026-12-11",
    )
    const linEntry = store.entries.find((e) => e.currentHolder === "林渊")
    expect(linEntry?.currentBalance).toBe(70)
    expect(linEntry?.transferHistory[1]?.delta).toBe(-30)

    store = recordResourceEventInStore(
      store,
      { item: "灵石", chapter: 3, fromHolder: "苏七", toHolder: "陈长老", kind: "transfer", delta: 99, unit: "块" },
      "2026-12-11",
    )
    const transferred = store.entries.find((e) => e.currentHolder === "陈长老")
    expect(transferred?.currentBalance).toBe(50)
    expect(transferred?.transferHistory[1]?.delta).toBeUndefined()
  })

  it("DISC-015: WAI-ARIA tablist/tabpanel 关联、roving tabIndex 与 ArrowLeft/ArrowRight/Home/End 键盘导航", async () => {
    mocks.novelGenre = "xianxia"
    const store = makeCharStore()
    store.characters[0].cultivation = { system: "青云剑道", realm: "筑基", stage: "初期", milestones: [] }

    render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(store)}
        characterSaver={vi.fn().mockResolvedValue(undefined)}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-orientation")).toBe("horizontal")

    const charTab = screen.getByTestId("state-ledger-tab-characters")
    const resTab = screen.getByTestId("state-ledger-tab-resources")
    const cultTab = screen.getByTestId("state-ledger-tab-cultivation")
    const panel = screen.getByRole("tabpanel")

    expect(charTab.getAttribute("aria-selected")).toBe("true")
    expect(charTab.getAttribute("tabindex")).toBe("0")
    expect(charTab.id).toBeTruthy()
    expect(charTab.getAttribute("aria-controls")).toBe(panel.id)
    expect(panel.getAttribute("aria-labelledby")).toBe(charTab.id)
    expect(resTab.getAttribute("tabindex")).toBe("-1")
    expect(resTab.getAttribute("aria-controls")).toBeNull()
    expect(cultTab.getAttribute("tabindex")).toBe("-1")
    expect(cultTab.getAttribute("aria-controls")).toBeNull()

    // ArrowRight -> resources
    charTab.focus()
    fireEvent.keyDown(charTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(resTab)
    expect(resTab.getAttribute("aria-selected")).toBe("true")
    expect(resTab.getAttribute("tabindex")).toBe("0")
    expect(charTab.getAttribute("tabindex")).toBe("-1")
    const resPanel = screen.getByRole("tabpanel")
    expect(resTab.getAttribute("aria-controls")).toBe(resPanel.id)
    expect(resPanel.getAttribute("aria-labelledby")).toBe(resTab.id)

    // End -> cultivation
    fireEvent.keyDown(resTab, { key: "End" })
    expect(document.activeElement).toBe(cultTab)
    expect(cultTab.getAttribute("aria-selected")).toBe("true")
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(cultTab.id)

    // ArrowRight wrap -> characters
    fireEvent.keyDown(cultTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(charTab)
    expect(charTab.getAttribute("aria-selected")).toBe("true")

    // ArrowLeft wrap -> cultivation
    fireEvent.keyDown(charTab, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(cultTab)
    expect(cultTab.getAttribute("aria-selected")).toBe("true")

    // Home -> characters
    fireEvent.keyDown(cultTab, { key: "Home" })
    expect(document.activeElement).toBe(charTab)
    expect(charTab.getAttribute("aria-selected")).toBe("true")
  })

  it("Wave P0: 世界蓝图配置 powerSystems 时自动激活修炼轨并在突破表单展示境界快捷选单", async () => {
    mocks.novelGenre = "mystery"
    const characterSaver = vi.fn().mockResolvedValue(undefined)
    render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={characterSaver}
        resourceLoader={vi.fn().mockResolvedValue(makeResourceStore())}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
        powerSystemsLoader={vi.fn().mockResolvedValue([
          {
            id: "ps-seq",
            name: "非凡序列",
            direction: "descending",
            ranks: [
              { id: "r9", name: "序列九", order: 9 },
              { id: "r8", name: "序列八", order: 8 },
            ],
          },
        ])}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("state-ledger-tab-cultivation")).toBeTruthy())
    fireEvent.click(screen.getByTestId("state-ledger-tab-cultivation"))
    fireEvent.click(screen.getByTestId("record-breakthrough-林渊"))
    expect(screen.getByTestId("cultivation-power-quickpick")).toBeTruthy()

    fireEvent.click(screen.getByTestId("cultivation-quickpick-序列八"))
    expect((screen.getByTestId("breakthrough-realm") as HTMLInputElement).value).toBe("序列八")
    expect((screen.getByTestId("breakthrough-system") as HTMLInputElement).value).toBe("非凡序列")

    // Review fix MED-04: 已有不同体系名时点击快捷境界按钮同步覆写 system，杜绝体系/境界错配
    fireEvent.change(screen.getByTestId("breakthrough-system"), { target: { value: "旧修仙体系" } })
    fireEvent.click(screen.getByTestId("cultivation-quickpick-序列九"))
    expect((screen.getByTestId("breakthrough-system") as HTMLInputElement).value).toBe("非凡序列")
    expect((screen.getByTestId("breakthrough-realm") as HTMLInputElement).value).toBe("序列九")
  })

  it("Odyssey Batch 1: 畸形 resource-ledger（缺少 entries）零崩溃降级，且新增重复角色名被禁用并提示告警", async () => {
    const malformedResourceStore = { version: 1, resources: [] } as unknown as ReturnType<typeof makeResourceStore>
    const characterSaver = vi.fn().mockResolvedValue(undefined)
    render(
      <StateLedgerView
        characterLoader={vi.fn().mockResolvedValue(makeCharStore())}
        characterSaver={characterSaver}
        resourceLoader={vi.fn().mockResolvedValue(malformedResourceStore)}
        resourceSaver={vi.fn().mockResolvedValue(undefined)}
        genreLockLoader={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("character-card-林渊")).toBeTruthy())
    // 1. 重复角色名防误覆盖：禁用提交并出现 role="alert"
    fireEvent.click(screen.getByTestId("state-ledger-add-character"))
    fireEvent.change(screen.getByTestId("character-form-name"), { target: { value: "林渊" } })
    expect(screen.getByTestId("character-duplicate-alert").getAttribute("role")).toBe("alert")
    expect((screen.getByTestId("character-form-submit") as HTMLButtonElement).disabled).toBe(true)

    // 2. 切到资源账本页，畸形 JSON 零崩溃且正常展示空态
    fireEvent.click(screen.getByTestId("state-ledger-tab-resources"))
    expect(screen.getByTestId("state-ledger-resources-pane")).toBeTruthy()
  })
})
