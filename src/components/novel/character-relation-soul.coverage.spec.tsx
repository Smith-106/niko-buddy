// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { ComponentType, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { VisualThemePalette } from "@/lib/visual-theme-palette"
import type { CharacterFlowNode } from "./character-relation-canvas"

setupDomGlobals()

interface MockFlowProps {
  readonly nodes: readonly CharacterFlowNode[]
  readonly edges: readonly { id: string; markerStart?: unknown; style?: { stroke?: string } }[]
  readonly className?: string
  readonly onNodeClick?: (event: unknown, node: CharacterFlowNode) => void
  readonly nodeTypes?: Record<string, ComponentType<{ data: unknown; selected?: boolean }>>
  readonly children?: ReactNode
}

const mocks = vi.hoisted(() => ({
  wikiState: {
    project: { path: "/books/demo-novel", name: "Demo" } as { path: string; name: string } | null,
    dataVersion: 1,
    bumpDataVersion: vi.fn(),
    navigateWithReturn: vi.fn(),
    setSelectedReviewDimension: vi.fn(),
  },
  isDark: false,
  capturedFlowProps: [] as MockFlowProps[],
  loadSettingProjection: vi.fn(),
  listBindableNovelCharacters: vi.fn(),
  loadAssetLibrarySnapshot: vi.fn(),
  loadAssetLibraryArtifact: vi.fn(),
  loadCharacterWorkstationStore: vi.fn(),
  migrateLegacyWorkstationDrafts: vi.fn(),
  saveCharacterWorkstationDraft: vi.fn(),
  syncWorkstationDraftToCanonicalEntity: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof mocks.wikiState) => unknown) => selector(mocks.wikiState),
  }
})

vi.mock("@/lib/novel/control-plane", () => ({
  loadSettingProjection: (...args: unknown[]) => mocks.loadSettingProjection(...args),
}))

vi.mock("@/lib/novel/skills", () => ({
  loadAssetLibrarySnapshot: (...args: unknown[]) => mocks.loadAssetLibrarySnapshot(...args),
  loadAssetLibraryArtifact: (...args: unknown[]) => mocks.loadAssetLibraryArtifact(...args),
}))

vi.mock("@/lib/novel/character", () => ({
  listBindableNovelCharacters: (...args: unknown[]) => mocks.listBindableNovelCharacters(...args),
  loadCharacterWorkstationStore: (...args: unknown[]) => mocks.loadCharacterWorkstationStore(...args),
  migrateLegacyWorkstationDrafts: (...args: unknown[]) => mocks.migrateLegacyWorkstationDrafts(...args),
  saveCharacterWorkstationDraft: (...args: unknown[]) => mocks.saveCharacterWorkstationDraft(...args),
  syncWorkstationDraftToCanonicalEntity: (...args: unknown[]) =>
    mocks.syncWorkstationDraftToCanonicalEntity(...args),
  toCharacterWorkstationDraftMap: (store: { entries?: Record<string, { draft: string }> }) => {
    const out: Record<string, string> = {}
    for (const [id, entry] of Object.entries(store.entries ?? {})) {
      out[id] = entry.draft
    }
    return out
  },
}))

vi.mock("@/lib/visual-theme-palette", () => ({
  useVisualThemePalette: (): VisualThemePalette => ({
    isDark: mocks.isDark,
    primary: "#6366f1",
    primaryForeground: "#ffffff",
    foreground: "#111827",
    mutedForeground: "#6b7280",
    card: "#f9fafb",
    border: "#e5e7eb",
    info: "#3b82f6",
    destructive: "#ef4444",
    success: "#10b981",
    warning: "#f59e0b",
    accent: "#3b82f6",
  }),
}))

vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: MockFlowProps) => {
    mocks.capturedFlowProps.push(props)
    return (
      <div data-testid="mock-char-xyflow" className={props.className}>
        {props.nodes.map((node, idx) => {
          const Comp = props.nodeTypes?.[node.type ?? ""]
          return (
            <div
              key={node.id}
              data-testid={`char-flow-wrapper-${node.id}`}
              onClick={() => props.onNodeClick?.({}, node)}
            >
              {Comp ? <Comp data={node.data} selected={idx === 1} /> : null}
            </div>
          )
        })}
        <button
          type="button"
          data-testid="char-flow-empty-click"
          onClick={() =>
            props.onNodeClick?.({}, {
              id: "ghost",
              type: "characterCard",
              position: { x: 0, y: 0 },
              data: { characterId: "", name: "", location: null, isAlive: null, degree: 0, isFocused: false },
            })
          }
        />
        {props.children}
      </div>
    )
  },
  Background: () => <div data-testid="char-bg" />,
  Controls: () => <div data-testid="char-controls" />,
  MiniMap: ({
    nodeColor,
    maskColor,
  }: {
    nodeColor?: (() => string) | string
    maskColor?: string
  }) => (
    <div
      data-testid="char-minimap"
      data-color={typeof nodeColor === "function" ? nodeColor() : nodeColor}
      data-mask={maskColor}
    />
  ),
  Handle: () => null,
  Position: { Top: "top", Bottom: "bottom", Left: "left", Right: "right" },
  MarkerType: { ArrowClosed: "arrowclosed" },
}))

import {
  CharacterRelationSection,
  buildCharacterRelationGraph,
  classifyRelationTone,
  type CharacterGraphInputNode,
} from "./character-relation-canvas"
import { SoulCharacterWorkstation } from "./soul-character-workstation"

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe("character-relation-canvas 纯图谱算法与交互组件全覆盖", () => {
  const originalRO = globalThis.ResizeObserver

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isDark = false
    mocks.capturedFlowProps.length = 0
  })

  afterEach(() => {
    cleanup()
    if (originalRO === undefined) {
      Reflect.deleteProperty(globalThis, "ResizeObserver")
    } else {
      vi.stubGlobal("ResizeObserver", originalRO)
    }
  })

  it("classifyRelationTone 与 buildCharacterRelationGraph 覆盖全色调、环布局分支、双向边、长标签截断与空输入", () => {
    expect(classifyRelationTone("宿敌追杀")).toBe("rival")
    expect(classifyRelationTone("血脉羁绊")).toBe("bond")
    expect(classifyRelationTone("同门师徒")).toBe("ally")
    expect(classifyRelationTone("商业交易")).toBe("neutral")

    expect(buildCharacterRelationGraph({ characters: [], edges: [] })).toEqual({ nodes: [], edges: [] })

    // <= 6 节点（含 1 中心 + 4 单环 -> 命中 count === 4 && !isOuter；以及 1 中心 + 5 单环 -> 命中 startAngle = -PI/2）
    const fiveNodes: CharacterGraphInputNode[] = [
      { id: "", name: "  " },
      { id: "", name: "甲", location: "主城", isAlive: true },
      { id: "b", name: "乙", isAlive: false },
      { id: "c", name: "丙", isAlive: null },
      { id: "d", name: "丁" },
      { id: "e", name: "戊" },
    ]
    const g5 = buildCharacterRelationGraph({
      characters: fiveNodes,
      edges: [
        { from: "甲", to: "乙", label: "宿敌" },
        { from: "乙", to: "甲", label: "宿敌" }, // 双向合并 -> markerStart 存在
        { from: "甲", to: "乙", label: "宿敌" }, // 完全重复边被忽略
        { from: "甲", to: "甲", label: "自环" }, // 自环忽略
        { from: "", to: "甲", label: "空起点" },
        { from: "甲", to: "丙", label: "非常长的一段超过十个字的关系描述" }, // 截断为 9 + …
        { from: "丙", to: "丁", label: "" }, // 回退 defaultEdgeLabel
        { from: "丁", to: "戊", label: "血脉亲人" },
        { from: "乙", to: "丁", label: "同伴" },
        { from: "丙", to: "戊", label: "rival" },
      ],
      defaultEdgeLabel: "关联",
    })
    expect(g5.nodes).toHaveLength(5)
    expect(g5.edges.some((e) => Boolean(e.markerStart))).toBe(true)
    expect(g5.edges.some((e) => e.label === "非常长的一段超过十…")).toBe(true)
    expect(g5.edges.some((e) => e.label === "关联")).toBe(true)

    // 6 节点单环 (singleRing.length === 5)
    const g6 = buildCharacterRelationGraph({
      characters: [...fiveNodes, { id: "f", name: "己" }],
      edges: [{ from: "甲", to: "乙", label: "盟友" }],
      activeCharacterId: "甲",
    })
    expect(g6.nodes).toHaveLength(6)

    // 2 节点 (count === 1, !isOuter) 与 3 节点 (count === 2, !isOuter)
    expect(
      buildCharacterRelationGraph({
        characters: [{ id: "1", name: "一" }, { id: "2", name: "二" }],
        edges: [{ from: "一", to: "三", label: "盟友" }], // 边自动补全未在 characters 中的节点「三」
        activeCharacterId: "1",
      }).nodes,
    ).toHaveLength(3)

    // > 6 节点双环：outerRing.length === 1 (isOuter=true, count=1)
    const eightNodes = Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, name: `角色${i}` }))
    const g8OneOuter = buildCharacterRelationGraph({
      characters: eightNodes,
      edges: [1, 2, 3, 4, 5, 6].map((i) => ({ from: "角色0", to: `角色${i}`, label: "同伴" })),
      activeCharacterId: "角色0",
    })
    expect(g8OneOuter.nodes).toHaveLength(8)

    // > 6 节点双环：outerRing.length === 2 (isOuter=true, count=2)
    const g8TwoOuter = buildCharacterRelationGraph({
      characters: eightNodes,
      edges: [1, 2, 3, 4, 5].map((i) => ({ from: "角色0", to: `角色${i}`, label: "同伴" })),
      activeCharacterId: "角色0",
    })
    expect(g8TwoOuter.nodes).toHaveLength(8)

    // > 6 节点但 innerRing === 0（中心节点无任何连边）
    const g8NoInner = buildCharacterRelationGraph({
      characters: eightNodes,
      edges: [{ from: "角色1", to: "角色2", label: "对手" }],
      activeCharacterId: "角色0",
      toneFilter: "rival",
    })
    expect(g8NoInner.nodes).toHaveLength(8)
    expect(g8NoInner.edges).toHaveLength(1)
  })

  it("CharacterRelationSection 覆盖空态、无 ResizeObserver 降级列表、画布模式、>12 节点 MiniMap、明暗主题与色调筛选", () => {
    const onSelect = vi.fn()

    // 1. 默认空态
    Reflect.deleteProperty(globalThis, "ResizeObserver")
    const { rerender } = render(<CharacterRelationSection />)
    expect(screen.getByTestId("character-relation-empty")).toBeTruthy()

    // 2. 降级卡片列表模式（flowEnabled = false）
    rerender(
      <CharacterRelationSection
        characters={[
          { id: "lin", name: "林烬", location: "旧城", isAlive: true },
          { id: "su", name: "苏晚", isAlive: false },
        ]}
        castRows={[
          { name: "林烬", location: null, status: null, lastChapter: 2, relationCount: 2, isAlive: true },
          { name: "陈墨", location: "道契司", status: null, lastChapter: 1, relationCount: 1, isAlive: null },
        ]}
        relationEdges={[
          { from: "林烬", to: "苏晚", description: "同伴", lastChapter: 1 },
          { from: "苏晚", to: "林烬", description: "搭档", lastChapter: 2 },
        ]}
        structuredEntries={[
          { from: "林烬", to: "陈墨", kind: "宿敌", note: "债务冲突" },
          { from: "苏晚", to: "陈墨", kind: "亲缘" },
          { from: "陈墨", to: "路人甲", kind: "交易" },
        ]}
        activeCharacterId="lin"
        onSelectCharacter={onSelect}
      />,
    )
    expect(screen.getByTestId("character-relation-fallback")).toBeTruthy()
    fireEvent.click(screen.getByTestId("character-relation-node-林烬"))
    expect(onSelect).toHaveBeenCalledWith("lin")

    // 3. 启用 ResizeObserver + >12 节点（触发 MiniMap）+ tall + 暗黑模式 + 全部过滤标签 + 节点点击
    vi.stubGlobal("ResizeObserver", StubResizeObserver)
    const manyChars = Array.from({ length: 14 }, (_, i) => ({
      id: `id-${i}`,
      name: `人物${i}`,
      location: i % 2 === 0 ? `区域${i}` : null,
      isAlive: i % 3 === 0 ? true : i % 3 === 1 ? false : null,
    }))
    const manyEdges = [
      { from: "人物0", to: "人物1", description: "宿敌", lastChapter: 1 },
      { from: "人物1", to: "人物0", description: "死敌", lastChapter: 1 },
      { from: "人物0", to: "人物2", description: "盟友", lastChapter: 1 },
      { from: "人物0", to: "人物3", description: "血脉亲人", lastChapter: 1 },
      { from: "人物0", to: "人物4", description: "普通往来", lastChapter: 1 },
    ]

    mocks.isDark = false
    rerender(
      <CharacterRelationSection
        characters={manyChars}
        relationEdges={manyEdges}
        activeCharacterId="id-0"
        onSelectCharacter={onSelect}
        tall
      />,
    )
    expect(screen.getByTestId("character-relation-canvas").className).toContain("h-[520px]")
    expect(screen.getByTestId("char-minimap").getAttribute("data-mask")).toContain("250,246,238")

    // 点击节点与空 id 节点
    onSelect.mockClear()
    fireEvent.click(screen.getByTestId("char-flow-wrapper-人物2"))
    expect(onSelect).toHaveBeenCalledWith("id-2")
    fireEvent.click(screen.getByTestId("char-flow-empty-click"))
    expect(onSelect).toHaveBeenCalledTimes(1)

    // 切换全部过滤标签
    fireEvent.click(screen.getByTestId("character-relation-filter-ally"))
    fireEvent.click(screen.getByTestId("character-relation-filter-rival"))
    fireEvent.click(screen.getByTestId("character-relation-filter-bond"))
    fireEvent.click(screen.getByTestId("character-relation-filter-all"))

    // 切暗黑主题 + tall=false
    mocks.isDark = true
    rerender(
      <CharacterRelationSection
        characters={manyChars}
        relationEdges={manyEdges}
        activeCharacterId="id-0"
        onSelectCharacter={onSelect}
        tall={false}
      />,
    )
    expect(screen.getByTestId("character-relation-canvas").className).toContain("h-[380px]")
    expect(screen.getByTestId("mock-char-xyflow").className).toContain("dark")
    expect(screen.getByTestId("char-minimap").getAttribute("data-mask")).toContain("rgba(0,0,0,0.45)")
  })

  it("高缩放 layoutScale=1.3 按比例扩展径向间距且窗口 ResizeObserver 触发自适应 fitView", () => {
    const chars = [
      { id: "c1", name: "主角", location: "书院", isAlive: true },
      { id: "c2", name: "师兄", location: "山门", isAlive: true },
      { id: "c3", name: "宿敌", location: "边城", isAlive: true },
    ]
    const edges = [
      { from: "主角", to: "师兄", label: "同门" },
      { from: "主角", to: "宿敌", label: "宿敌" },
    ]
    const base = buildCharacterRelationGraph({ characters: chars, edges, activeCharacterId: "c1", layoutScale: 1 })
    const scaled = buildCharacterRelationGraph({ characters: chars, edges, activeCharacterId: "c1", layoutScale: 1.3 })
    const dist = (g: typeof base) => {
      const a = g.nodes[0]!.position
      const b = g.nodes[1]!.position
      return Math.hypot(b.x - a.x, b.y - a.y)
    }
    expect(dist(scaled)).toBeGreaterThan(dist(base) * 1.2)

    let resizeCb: ResizeObserverCallback | null = null
    class TrackingResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const origRaf = window.requestAnimationFrame
    vi.stubGlobal("ResizeObserver", TrackingResizeObserver)
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }
    const fitView = vi.fn(async () => true)
    try {
      const { rerender } = render(
        <CharacterRelationSection
          characters={chars}
          relationEdges={edges.map((e) => ({ from: e.from, to: e.to, description: e.label, lastChapter: 1 }))}
          activeCharacterId="c1"
          tall
        />,
      )
      expect(screen.getByTestId("character-relation-canvas").className).toContain("100dvh")
      const lastProps = mocks.capturedFlowProps[mocks.capturedFlowProps.length - 1] as {
        onInit?: (inst: { fitView: typeof fitView }) => void
      }
      lastProps.onInit?.({ fitView })

      const fireResize = (width: number, height: number) => {
        resizeCb?.(
          [{ contentRect: { width, height } } as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      }
      fireResize(0, 0)
      fireResize(1000, 520)
      fireResize(1002, 520)
      expect(fitView).toHaveBeenCalledTimes(0)
      fireResize(1800, 900)
      expect(fitView).toHaveBeenCalledTimes(1)

      fitView.mockRejectedValueOnce(new Error("canvas detached"))
      rerender(
        <CharacterRelationSection
          characters={chars}
          relationEdges={edges.map((e) => ({ from: e.from, to: e.to, description: e.label, lastChapter: 1 }))}
          activeCharacterId="c2"
          tall
        />,
      )
      expect(fitView).toHaveBeenCalledTimes(2)
    } finally {
      window.requestAnimationFrame = origRaf
    }
  })
})

describe("SoulCharacterWorkstation 全链路与异常分支覆盖", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.wikiState.project = { path: "/books/demo-novel", name: "Demo" }
    mocks.wikiState.dataVersion = 1
    mocks.loadSettingProjection.mockResolvedValue({
      cast: [
        { name: "  ", location: "空名忽略", relationCount: 1, isAlive: true },
        { name: "林烬", location: "旧城", relationCount: 2, isAlive: true },
        { name: "苏晚", location: null, relationCount: 0, isAlive: true },
      ],
      edges: [{ from: "林烬", to: "苏晚", description: "同伴", lastChapter: 1 }],
    })
    mocks.listBindableNovelCharacters.mockResolvedValue(["林烬", "  ", "陈墨"])
    mocks.loadAssetLibrarySnapshot.mockResolvedValue({ present: true })
    mocks.loadAssetLibraryArtifact.mockResolvedValue({
      entries: [{ from: "林烬", to: "陈墨", kind: "宿敌", strength: 8, note: "旧账" }],
    })
    mocks.loadCharacterWorkstationStore.mockResolvedValue({
      version: 1,
      updatedAt: "2026-12-11T00:00:00Z",
      entries: {},
    })
    mocks.migrateLegacyWorkstationDrafts.mockResolvedValue({
      version: 1,
      updatedAt: "2026-12-11T00:00:00Z",
      entries: { 林烬: { draft: "迁移草稿", updatedAt: "2026-12-11T00:00:00Z" } },
    })
    mocks.saveCharacterWorkstationDraft.mockResolvedValue({
      version: 1,
      updatedAt: "2026-12-11T00:00:01Z",
      entries: {},
    })
    mocks.syncWorkstationDraftToCanonicalEntity.mockResolvedValue({
      entityPath: "wiki/entities/characters/林烬.md",
      committedAt: "2026-12-11T00:00:02Z",
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("无项目空态、加载态、结构化关系加载、旧草稿迁移、跳转世界观库与审稿中心", async () => {
    mocks.wikiState.project = null
    const { rerender } = render(<SoulCharacterWorkstation />)
    expect(screen.getByText("novel.workstation.studioNoProject")).toBeTruthy()

    // 打开项目 -> 先显示 loading -> 加载完成（迁移旧草稿 + 合并 bindable 角色 + 结构化关系）
    let resolveLoad!: (v: unknown) => void
    mocks.loadCharacterWorkstationStore.mockImplementationOnce(
      () => new Promise((r) => { resolveLoad = r }),
    )
    mocks.wikiState.project = { path: "C:\\books\\demo-novel", name: "Demo" }
    rerender(<SoulCharacterWorkstation />)
    expect(screen.getByText("novel.workstation.studioEmptyLoading")).toBeTruthy()

    resolveLoad({ version: 1, updatedAt: "", entries: {} })
    await flushMicrotasks()

    expect(mocks.migrateLegacyWorkstationDrafts).toHaveBeenCalledWith("C:/books/demo-novel")
    expect((screen.getByTestId("station-draft-林烬") as HTMLTextAreaElement).value).toBe("迁移草稿")
    expect(screen.getByTestId("workstation-tab-陈墨")).toBeTruthy()

    // 切换当前选中角色触发 handleActiveCharacterChange（冲刷草稿并清空提示）
    fireEvent.click(screen.getByTestId("workstation-tab-陈墨"))
    expect(screen.getByTestId("station-draft-陈墨")).toBeTruthy()
    fireEvent.click(screen.getByTestId("workstation-tab-林烬"))

    // 正常提交同步到规范角色实体 -> 设置 commitNotice 并调用 bumpDataVersion
    fireEvent.click(screen.getByTestId("station-commit-btn-林烬"))
    fireEvent.click(screen.getByTestId("station-commit-confirm-action-林烬"))
    await flushMicrotasks()
    expect(mocks.syncWorkstationDraftToCanonicalEntity).toHaveBeenCalledTimes(1)
    expect(mocks.wikiState.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain("novel.workstation.commitSuccess")

    // 跳转世界观库与审稿中心（先输入草稿验证冲刷）
    fireEvent.change(screen.getByTestId("station-draft-林烬"), { target: { value: "跳转前草稿" } })
    fireEvent.click(screen.getByTestId("workstation-jump-world-btn"))
    await flushMicrotasks()
    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenCalledWith("C:/books/demo-novel", "林烬", "跳转前草稿")
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("canonEditor", {
      worldLibraryTarget: { sectionId: "people-relations" },
    })

    fireEvent.click(screen.getByTestId("workstation-jump-review-btn"))
    expect(mocks.wikiState.setSelectedReviewDimension).toHaveBeenCalledWith("character-report")
    expect(mocks.wikiState.navigateWithReturn).toHaveBeenCalledWith("reviewCenter")

    // 切回无项目重置内部状态
    mocks.wikiState.project = null
    rerender(<SoulCharacterWorkstation />)
    expect(screen.getByText("novel.workstation.studioNoProject")).toBeTruthy()
  })

  it("覆盖全部错误与降级分支：projection/bindable/relations/artifact/store/saveDraft/commit 异常与并发提交守卫", async () => {
    vi.useFakeTimers()

    // 1. 全部次要加载器抛错 + loadAssetLibrarySnapshot 抛错，仍可优雅渲染
    mocks.loadSettingProjection.mockRejectedValueOnce(new Error("proj boom"))
    mocks.listBindableNovelCharacters.mockRejectedValueOnce(new Error("bind boom"))
    mocks.loadAssetLibrarySnapshot.mockRejectedValueOnce(new Error("snap boom"))
    mocks.loadCharacterWorkstationStore.mockRejectedValueOnce(new Error("store boom"))

    const { rerender } = render(<SoulCharacterWorkstation />)
    await flushMicrotasks()
    // 加载失败后结束 loading，展示降级空态
    expect(screen.queryByText("novel.workstation.studioEmptyLoading")).toBeNull()
    expect(screen.getByText("novel.workstation.emptyCharactersHint")).toBeTruthy()

    // 2. artifact 返回 null & entries 缺失分支
    mocks.loadSettingProjection.mockResolvedValue({
      cast: [{ name: "林烬", location: "旧城", relationCount: 1, isAlive: true }],
      edges: [],
    })
    mocks.listBindableNovelCharacters.mockResolvedValue(["林烬"])
    mocks.loadAssetLibrarySnapshot.mockResolvedValueOnce({ present: true })
    mocks.loadAssetLibraryArtifact.mockResolvedValueOnce(null)
    mocks.loadCharacterWorkstationStore.mockResolvedValue({
      version: 1,
      updatedAt: "",
      entries: { 林烬: { draft: "原稿", updatedAt: "" } },
    })
    mocks.wikiState.dataVersion = 2
    rerender(<SoulCharacterWorkstation />)
    await flushMicrotasks()

    // artifact entries 为 undefined 分支 & snapshot.present=false 分支
    mocks.loadAssetLibrarySnapshot.mockResolvedValueOnce({ present: true })
    mocks.loadAssetLibraryArtifact.mockResolvedValueOnce({})
    mocks.wikiState.dataVersion = 3
    rerender(<SoulCharacterWorkstation />)
    await flushMicrotasks()

    mocks.loadAssetLibraryArtifact.mockClear()
    mocks.loadAssetLibrarySnapshot.mockResolvedValueOnce({ present: false })
    mocks.wikiState.dataVersion = 4
    rerender(<SoulCharacterWorkstation />)
    await flushMicrotasks()
    expect(mocks.loadAssetLibraryArtifact).not.toHaveBeenCalled()

    // 3. 防抖写盘失败捕获
    mocks.saveCharacterWorkstationDraft.mockRejectedValueOnce(new Error("disk write failed"))
    fireEvent.change(screen.getByTestId("station-draft-林烬"), { target: { value: "触发写盘失败" } })
    await act(async () => {
      vi.advanceTimersByTime(450)
    })
    await flushMicrotasks()
    expect(document.body.textContent).toContain("disk write failed")

    // 4. 提交同步失败捕获
    mocks.saveCharacterWorkstationDraft.mockResolvedValue({ version: 1, updatedAt: "", entries: {} })
    mocks.syncWorkstationDraftToCanonicalEntity.mockRejectedValueOnce(new Error("canonical sync failed"))
    fireEvent.click(screen.getByTestId("station-commit-btn-林烬"))
    fireEvent.click(screen.getByTestId("station-commit-confirm-action-林烬"))
    await flushMicrotasks()
    expect(document.body.textContent).toContain("canonical sync failed")

    // 5. 并发提交中切换项目 -> 跳过陈旧 commitNotice 设置与 bumpDataVersion
    let resolveCommit!: (v: { entityPath: string; committedAt: string }) => void
    mocks.syncWorkstationDraftToCanonicalEntity.mockImplementationOnce(
      () => new Promise((r) => { resolveCommit = r }),
    )
    fireEvent.click(screen.getByTestId("station-commit-btn-林烬"))
    fireEvent.click(screen.getByTestId("station-commit-confirm-action-林烬"))
    await flushMicrotasks()

    mocks.wikiState.project = { path: "/books/other", name: "Other" }
    rerender(<SoulCharacterWorkstation />)
    await act(async () => {
      resolveCommit({ entityPath: "wiki/entities/characters/林烬.md", committedAt: "now" })
      await Promise.resolve()
    })
    expect(mocks.wikiState.bumpDataVersion).not.toHaveBeenCalled()
  })

  it("卸载时取消在途加载的成功与失败回调（cancelled 分支）", async () => {
    let resolveBundle!: (v: unknown) => void
    let rejectStore!: (e: Error) => void

    mocks.loadSettingProjection.mockImplementationOnce(() => new Promise((r) => { resolveBundle = r }))
    const { unmount } = render(<SoulCharacterWorkstation />)
    unmount()
    await act(async () => {
      resolveBundle({ cast: [], edges: [] })
      await Promise.resolve()
    })

    mocks.loadCharacterWorkstationStore.mockImplementationOnce(
      () => new Promise((_r, rej) => { rejectStore = rej }),
    )
    const second = render(<SoulCharacterWorkstation />)
    second.unmount()
    await act(async () => {
      rejectStore(new Error("late err"))
      await Promise.resolve()
    })
  })
})
