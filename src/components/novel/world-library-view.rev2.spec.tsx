// @vitest-environment jsdom
/**
 * REV2-040 + REV2-027 回归测试：
 * 1) 窄领域 barrel 合规（严禁从顶层胖 barrel `@/lib/novel` 导入）；
 * 2) 保存世界蓝图触发 `bumpDataVersion` 时就地更新，不重复读盘、不清空 setting/structured 导致整屏闪烁；
 * 3) 同项目外部 `dataVersion` 变更静默刷新不闪烁，切换项目时立即清理旧项目状态；
 * 4) 传给 `CharacterRelationSection` 的空数组 props 保持模块级引用稳定，不击穿 memo/useMemo。
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { useLayoutEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { SettingProjection } from "@/lib/novel/control-plane"
import type { CharacterRelationSectionProps } from "./character-relation-canvas"
import type { RelationshipLibrarySnapshotView, WorldBlueprintSnapshot } from "./world-library-view"

const capturedRelationProps: CharacterRelationSectionProps[] = []

const storeState = vi.hoisted(() => ({
  project: { id: "p1", name: "proj", path: "C:/proj" } as { id: string; name: string; path: string } | null,
  dataVersion: 1,
  bumpDataVersion: vi.fn(),
  worldLibraryTarget: null as { sectionId?: string; layerKey?: string } | null,
  setWorldLibraryTarget: vi.fn(),
  navigateWithReturn: vi.fn(),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof storeState) => unknown) => selector(storeState),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}::${JSON.stringify(opts)}` : key),
  }),
}))

vi.mock("./character-relation-canvas", () => ({
  CharacterRelationSection: (props: CharacterRelationSectionProps) => {
    capturedRelationProps.push(props)
    return <div data-testid="mock-character-relation-section" />
  },
}))

const { WorldLibraryView } = await import("./world-library-view")

const baseBlueprint = {
  version: "1.0",
  worldType: "仙侠",
  layers: { geography: ["青石镇"], magicSystem: ["灵脉"] },
  crossRefs: [{ from: "magicSystem" as const, to: "geography" as const, term: "灵脉" }],
}

const settingProject1: SettingProjection = {
  cast: [{ name: "林砚", location: "青石镇", status: "active", lastChapter: 7, isAlive: true, relationCount: 1 }],
  edges: [{ from: "林砚", to: "苏晚", description: "师徒", lastChapter: 7 }],
  charactersWithoutRelations: 0,
}

const settingProject2: SettingProjection = {
  cast: [{ name: "顾寒", location: "雪原", status: "active", lastChapter: 2, isAlive: true, relationCount: 0 }],
  edges: [],
  charactersWithoutRelations: 1,
}

const structuredProject1: RelationshipLibrarySnapshotView = {
  entries: [{ from: "林砚", to: "苏晚", kind: "mentor", strength: 80 }],
}

describe("WorldLibraryView REV2-040 / REV2-027 regressions", () => {
  beforeEach(() => {
    cleanup()
    capturedRelationProps.length = 0
    storeState.project = { id: "p1", name: "proj", path: "C:/proj" }
    storeState.dataVersion = 1
    storeState.bumpDataVersion.mockReset()
    storeState.worldLibraryTarget = null
    storeState.setWorldLibraryTarget.mockReset()
    storeState.navigateWithReturn.mockReset()
  })

  afterEach(cleanup)

  it("REV2-027: world-library-view.tsx 与 world-library-widgets.tsx 不再从顶层胖 barrel @/lib/novel 导入", () => {
    for (const file of ["world-library-view.tsx", "world-library-widgets.tsx"]) {
      const source = readFileSync(resolve(__dirname, file), "utf8")
      expect(source).not.toMatch(/from\s+["']@\/lib\/novel["']/)
    }
  })

  it("REV2-040: 保存蓝图后 bumpDataVersion 就地更新，不重复读盘、不清空 setting/structured 闪烁", async () => {
    const loader = vi.fn(async (): Promise<WorldBlueprintSnapshot> => ({
      blueprint: baseBlueprint,
      validation: { findings: [], verdict: "incomplete" },
    }))
    const settingLoader = vi.fn(async () => settingProject1)
    const relationshipLoader = vi.fn(async () => structuredProject1)
    const saver = vi.fn(async () => undefined)

    let rerenderView: (() => void) | null = null
    storeState.bumpDataVersion.mockImplementation(() => {
      storeState.dataVersion += 1
      rerenderView?.()
    })

    const { rerender } = render(
      <WorldLibraryView
        loader={loader}
        settingLoader={settingLoader}
        relationshipLoader={relationshipLoader}
        saver={saver}
      />,
    )
    rerenderView = () =>
      rerender(
        <WorldLibraryView
          loader={loader}
          settingLoader={settingLoader}
          relationshipLoader={relationshipLoader}
          saver={saver}
        />,
      )

    await waitFor(() => expect(screen.getByTestId("world-library-summary")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-nav-people-relations"))
    await waitFor(() => expect(screen.getByTestId("setting-center-cast-林砚")).toBeTruthy())
    expect(screen.getByTestId("setting-center-structured-0")).toBeTruthy()
    expect(loader).toHaveBeenCalledTimes(1)
    expect(settingLoader).toHaveBeenCalledTimes(1)
    expect(relationshipLoader).toHaveBeenCalledTimes(1)

    // 原位修改世界类型并保存，触发 bumpDataVersion 递增 dataVersion
    fireEvent.click(screen.getByTestId("world-library-edit-world-type-btn"))
    fireEvent.change(screen.getByTestId("world-library-world-type-input"), { target: { value: "修真" } })
    fireEvent.click(screen.getByTestId("world-library-world-type-save-btn"))

    await waitFor(() => expect(saver).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId("world-library-world-type").textContent).toContain("修真"))

    // 本视图自触发保存后不得重新拉取 3 个文件，也不得闪现 loading 或清空设定中心
    expect(storeState.dataVersion).toBe(2)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(settingLoader).toHaveBeenCalledTimes(1)
    expect(relationshipLoader).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("world-library-loading")).toBeNull()
    expect(screen.queryByTestId("setting-center-loading")).toBeNull()
    expect(screen.getByTestId("setting-center-cast-林砚")).toBeTruthy()
    expect(screen.getByTestId("setting-center-structured-0")).toBeTruthy()
  })

  it("REV2-040: 同项目外部 dataVersion 变更静默刷新不闪白，切换项目时立即清理旧项目数据", async () => {
    let resolveNextBlueprint: ((v: WorldBlueprintSnapshot) => void) | null = null
    let resolveNextSetting: ((v: SettingProjection) => void) | null = null
    let resolveNextRel: ((v: RelationshipLibrarySnapshotView | null) => void) | null = null

    const loader = vi
      .fn<() => Promise<WorldBlueprintSnapshot | null>>()
      .mockResolvedValueOnce({ blueprint: baseBlueprint, validation: { findings: [], verdict: "incomplete" } })
      .mockImplementationOnce(() => new Promise((res) => { resolveNextBlueprint = res }))
      .mockImplementationOnce(() => new Promise(() => {}))

    const settingLoader = vi
      .fn<() => Promise<SettingProjection>>()
      .mockResolvedValueOnce(settingProject1)
      .mockImplementationOnce(() => new Promise((res) => { resolveNextSetting = res }))
      .mockImplementationOnce(() => new Promise(() => {}))

    const relationshipLoader = vi
      .fn<() => Promise<RelationshipLibrarySnapshotView | null>>()
      .mockResolvedValueOnce(structuredProject1)
      .mockImplementationOnce(() => new Promise((res) => { resolveNextRel = res }))
      .mockImplementationOnce(() => new Promise(() => {}))

    const { rerender } = render(
      <WorldLibraryView
        loader={loader}
        settingLoader={settingLoader}
        relationshipLoader={relationshipLoader}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("world-library-summary")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-nav-people-relations"))
    await waitFor(() => expect(screen.getByTestId("setting-center-cast-林砚")).toBeTruthy())
    expect(screen.getByTestId("setting-center-structured-0")).toBeTruthy()

    // 1) 同项目外部 dataVersion 递增：后台静默重拉，挂起期间旧内容持续可见不闪烁
    storeState.dataVersion = 2
    rerender(
      <WorldLibraryView
        loader={loader}
        settingLoader={settingLoader}
        relationshipLoader={relationshipLoader}
      />,
    )

    expect(loader).toHaveBeenCalledTimes(2)
    expect(settingLoader).toHaveBeenCalledTimes(2)
    expect(relationshipLoader).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("world-library-loading")).toBeNull()
    expect(screen.queryByTestId("setting-center-loading")).toBeNull()
    expect(screen.getByTestId("setting-center-cast-林砚")).toBeTruthy()
    expect(screen.getByTestId("setting-center-structured-0")).toBeTruthy()

    await act(async () => {
      resolveNextBlueprint?.({
        blueprint: { ...baseBlueprint, worldType: "科幻" },
        validation: { findings: [], verdict: "incomplete" },
      })
      resolveNextSetting?.(settingProject2)
      resolveNextRel?.(null)
    })
    await waitFor(() => expect(screen.getByTestId("setting-center-cast-顾寒")).toBeTruthy())
    expect(screen.getByTestId("world-library-world-type").textContent).toContain("科幻")

    // 2) 切换项目：旧项目数据必须立即清空，进入 loading 态，绝不泄漏旧项目内容
    storeState.project = { id: "p2", name: "proj2", path: "C:/proj2" }
    rerender(
      <WorldLibraryView
        loader={loader}
        settingLoader={settingLoader}
        relationshipLoader={relationshipLoader}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-loading")).toBeTruthy())
    expect(screen.queryByTestId("setting-center-cast-顾寒")).toBeNull()
    expect(screen.queryByTestId("world-library-summary")).toBeNull()
  })

  it("REV2-040: 空 setting / structured 传给 CharacterRelationSection 的数组与回调引用跨渲染稳定", async () => {
    const loader = vi.fn(async (): Promise<WorldBlueprintSnapshot> => ({
      blueprint: baseBlueprint,
      validation: { findings: [], verdict: "incomplete" },
    }))
    const settingLoader = vi.fn(() => new Promise<SettingProjection>(() => {}))
    const relationshipLoader = vi.fn(async () => null)

    const { rerender } = render(
      <WorldLibraryView
        loader={loader}
        settingLoader={settingLoader}
        relationshipLoader={relationshipLoader}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("world-library-summary")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-nav-people-relations"))
    await waitFor(() => expect(screen.getByTestId("mock-character-relation-section")).toBeTruthy())

    const countBefore = capturedRelationProps.length
    expect(countBefore).toBeGreaterThanOrEqual(1)

    // 触发一次父组件重渲染，验证空数组 props 与回调保持严格引用相等
    rerender(
      <WorldLibraryView
        loader={loader}
        settingLoader={settingLoader}
        relationshipLoader={relationshipLoader}
      />,
    )
    await waitFor(() => expect(capturedRelationProps.length).toBeGreaterThan(countBefore))

    const prev = capturedRelationProps[countBefore - 1]
    const next = capturedRelationProps[capturedRelationProps.length - 1]
    expect(Object.is(prev.castRows, next.castRows)).toBe(true)
    expect(Object.is(prev.relationEdges, next.relationEdges)).toBe(true)
    expect(Object.is(prev.structuredEntries, next.structuredEntries)).toBe(true)
    expect(Object.is(prev.onSelectCharacter, next.onSelectCharacter)).toBe(true)
  })

  it("REV2-063: 切换项目且新项目蓝图挂起时，渲染阶段立即清空旧项目 snapshot 统计（零首帧闪烁），同项目静默刷新不受影响", async () => {
    let resolveProjectARefresh: ((v: WorldBlueprintSnapshot | null) => void) | null = null
    let resolveProjectBBlueprint: ((v: WorldBlueprintSnapshot | null) => void) | null = null

    const projectASnapshot: WorldBlueprintSnapshot = {
      blueprint: baseBlueprint,
      validation: {
        findings: [{ code: "empty_layer", layer: "axioms", severity: "warn", message: "公理层偏薄" }],
        verdict: "incomplete",
      },
    }
    const projectBSnapshot: WorldBlueprintSnapshot = {
      blueprint: {
        version: "1.0",
        worldType: "赛博",
        layers: {
          axioms: ["算力即权力"],
          geography: ["霓虹下城"],
          technology: ["神经义体"],
          factions: ["巨企联盟"],
        },
        crossRefs: [],
      },
      validation: { findings: [], verdict: "complete" },
    }

    const loader = vi
      .fn<(path: string) => Promise<WorldBlueprintSnapshot | null>>()
      .mockResolvedValueOnce(projectASnapshot)
      .mockImplementationOnce(() => new Promise((res) => { resolveProjectARefresh = res }))
      .mockImplementationOnce(() => new Promise((res) => { resolveProjectBBlueprint = res }))
    const settingLoader = vi
      .fn<(path: string) => Promise<SettingProjection>>()
      .mockResolvedValueOnce(settingProject1)
      .mockResolvedValueOnce(settingProject1)
      .mockImplementationOnce(() => new Promise(() => {}))
    const relationshipLoader = vi
      .fn<(path: string) => Promise<RelationshipLibrarySnapshotView | null>>()
      .mockResolvedValueOnce(structuredProject1)
      .mockResolvedValueOnce(structuredProject1)
      .mockImplementationOnce(() => new Promise(() => {}))

    interface CommitFrameCapture {
      tag: string
      hasLoading: boolean
      hasSummary: boolean
      statusCardText: string
      relationsCardText: string
      navOverviewText: string
      hasRelationsCta: boolean
    }
    const layoutFrames: CommitFrameCapture[] = []

    function LayoutCommitProbe({ tag }: { tag: string }) {
      useLayoutEffect(() => {
        layoutFrames.push({
          tag,
          hasLoading: document.querySelector('[data-testid="world-library-loading"]') !== null,
          hasSummary: document.querySelector('[data-testid="world-library-summary"]') !== null,
          statusCardText: document.querySelector('[data-testid="world-library-status-card"]')?.textContent ?? "",
          relationsCardText: document.querySelector('[data-testid="world-library-relations-card"]')?.textContent ?? "",
          navOverviewText: document.querySelector('[data-testid="world-library-nav-overview"]')?.textContent ?? "",
          hasRelationsCta: document.querySelector('[data-testid="world-library-rail-relations-cta"]') !== null,
        })
      }, [tag])
      return null
    }

    const renderHarness = (tag: string) => (
      <>
        <WorldLibraryView
          loader={loader}
          settingLoader={settingLoader}
          relationshipLoader={relationshipLoader}
        />
        <LayoutCommitProbe tag={tag} />
      </>
    )

    const { rerender } = render(renderHarness("project-a-init"))

    await waitFor(() => expect(screen.getByTestId("world-library-summary")).toBeTruthy())
    expect(screen.getByTestId("world-library-status-card").textContent).toContain('"filled":2')
    expect(screen.getByTestId("world-library-relations-card").textContent).toContain('"crossRefs":1,"cast":1,"edges":1')
    expect(screen.getByTestId("world-library-nav-overview").textContent).toContain("2/13")

    // 1) 同项目外部 dataVersion 变更静默刷新：挂起期间首帧与稳态均保留项目 A 统计，不闪烁 loading
    storeState.dataVersion = 2
    rerender(renderHarness("project-a-silent-refresh"))

    const silentFrame = layoutFrames.find((frame) => frame.tag === "project-a-silent-refresh")
    expect(silentFrame?.hasLoading).toBe(false)
    expect(silentFrame?.hasSummary).toBe(true)
    expect(silentFrame?.statusCardText).toContain('"filled":2')
    expect(silentFrame?.navOverviewText).toContain("2/13")

    await act(async () => {
      resolveProjectARefresh?.(projectASnapshot)
    })

    // 2) 切换至项目 B 且其蓝图加载保持挂起：必须在 useEffect 运行前的首帧 DOM 提交就清空项目 A 统计
    storeState.project = { id: "p2", name: "projB", path: "C:/projB" }
    rerender(renderHarness("project-b-pending"))

    const switchFirstFrame = layoutFrames.find((frame) => frame.tag === "project-b-pending")
    expect(switchFirstFrame).toBeDefined()
    expect(switchFirstFrame?.hasLoading).toBe(true)
    expect(switchFirstFrame?.hasSummary).toBe(false)
    expect(switchFirstFrame?.statusCardText).not.toContain('"filled":2')
    expect(switchFirstFrame?.statusCardText).toContain("novel.worldLibrary.editorial.statusCardEmptyDesc")
    expect(switchFirstFrame?.relationsCardText).toContain('"crossRefs":0,"cast":0,"edges":0')
    expect(switchFirstFrame?.navOverviewText).not.toContain("2/13")
    expect(switchFirstFrame?.hasRelationsCta).toBe(false)

    // 稳态挂起期间依然不得显示项目 A 统计
    expect(screen.getByTestId("world-library-loading")).toBeTruthy()
    expect(screen.queryByTestId("world-library-summary")).toBeNull()
    expect(screen.getByTestId("world-library-status-card").textContent).not.toContain('"filled":2')
    expect(screen.getByTestId("world-library-relations-card").textContent).toContain('"crossRefs":0,"cast":0,"edges":0')
    expect(screen.getByTestId("world-library-nav-overview").textContent).not.toContain("2/13")

    // 3) 项目 B 蓝图加载完成后正确呈现项目 B 统计
    await act(async () => {
      resolveProjectBBlueprint?.(projectBSnapshot)
    })
    await waitFor(() => expect(screen.getByTestId("world-library-world-type").textContent).toContain("赛博"))
    expect(screen.getByTestId("world-library-nav-overview").textContent).toContain("4/13")
  })
})
