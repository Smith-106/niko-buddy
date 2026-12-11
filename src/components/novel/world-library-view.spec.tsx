// @vitest-environment jsdom
/** WorldLibraryView：只读世界蓝图 + 设定中心（角色关系自由文本投影）+ 诚实空态/N/A。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import type { SettingProjection } from "@/lib/novel/control-plane"
import type {
  RelationshipLibrarySnapshotView,
  WorldBlueprintSnapshot,
} from "./world-library-view"

const storeState = vi.hoisted(() => {
  const state = {
    project: { id: "p1", name: "proj", path: "C:/proj" } as { id: string; name: string; path: string } | null,
    dataVersion: 1,
    bumpDataVersion: vi.fn(),
    worldLibraryTarget: null as { sectionId?: string; layerKey?: string } | null,
    setWorldLibraryTarget: vi.fn((next: { sectionId?: string; layerKey?: string } | null) => {
      state.worldLibraryTarget = next
    }),
  }
  return state
})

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

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadWorldBlueprint: vi.fn(async () => null),
    saveWorldBlueprint: vi.fn(async () => undefined),
    loadBookRulesReadOnly: vi.fn(async () => ({ loaded: false, rules: actual.EMPTY_BOOK_RULES })),
    saveBookRules: vi.fn(async () => undefined),
  }
})

vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    loadAssetLibrarySnapshot: vi.fn(async () => ({ libraryId: "relationship_edge", present: false, entryCount: 0, contentHash: null, schemaVersion: null, conserved: false, health: null })),
    loadAssetLibraryArtifact: vi.fn(async () => null),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, fileExists: vi.fn(async () => false) }
})

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fireEvent } from "@testing-library/react"
import { checkPowerSystemProgression, loadBookRulesReadOnly, loadWorldBlueprint, saveBookRules, saveWorldBlueprint } from "@/lib/novel/canon"
import { loadAssetLibraryArtifact, loadAssetLibrarySnapshot } from "@/lib/novel/skills"
import { fileExists } from "@/commands/fs"
import {
  cloneWorldBlueprint,
  createSeedWorldBlueprint,
  isCorruptWorldBlueprintError,
  removeLayerEntryInBlueprint,
  updateCrossRefInBlueprint,
  updateEntryMetaInBlueprint,
  updateLayerEntryInBlueprint,
} from "./world-library-helpers"
import { worldEntryMetaKey, type WorldBlueprint } from "@/lib/novel/canon"

const { WorldLibraryView, loadRelationshipLibrarySnapshot, loadWorldBlueprintSnapshot } = await import("./world-library-view")

const emptySetting = { cast: [], edges: [], charactersWithoutRelations: 0 }

const settingWithCast = {
  cast: [
    { name: "林砚", location: "青石镇", status: "active", lastChapter: 7, isAlive: null, relationCount: 1 },
    { name: "赵九", location: null, status: null, lastChapter: null, isAlive: false, relationCount: 0 },
  ],
  edges: [{ from: "林砚", to: "苏晚", description: "师徒", lastChapter: 7 }],
  charactersWithoutRelations: 1,
}

const blueprint = {
  version: "1.0",
  worldType: "仙侠",
  layers: { geography: ["青石镇", "云海"], magicSystem: ["灵脉"] },
  crossRefs: [{ from: "magicSystem" as const, to: "geography" as const, term: "灵脉" }],
}

async function clickWorldSection(sectionId: string) {
  await waitFor(() => expect(screen.getByTestId("world-library-summary")).toBeTruthy())
  fireEvent.click(screen.getByTestId(`world-library-nav-${sectionId}`))
}

describe("WorldLibraryView", () => {
  afterEach(cleanup)

  it("无项目：显式空态", async () => {
    storeState.project = null
    render(<WorldLibraryView loader={async () => null} settingLoader={async () => emptySetting} />)
    await waitFor(() => expect(screen.getByTestId("world-library-no-project")).toBeTruthy())
    storeState.project = { id: "p1", name: "proj", path: "C:/proj" }
  })

  it("无蓝图：诚实空态（不造层）", async () => {
    render(<WorldLibraryView loader={async () => null} settingLoader={async () => emptySetting} />)
    await waitFor(() => expect(screen.getByTestId("world-library-empty")).toBeTruthy())
  })

  it("有蓝图：层计数/条目/交叉引用/校验结论齐全，未铺层显示 N/A", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "incomplete" } })}
        settingLoader={async () => emptySetting}
      />,
    )
    await clickWorldSection("all-layers")
    await waitFor(() => expect(screen.getByTestId("world-library-layers")).toBeTruthy())
    expect(screen.getByTestId("world-library-layer-count-geography").textContent).toBe("2")
    expect(screen.getByTestId("world-library-layer-count-axioms").textContent).toBe("novel.worldLibrary.na")
    expect(screen.getByTestId("world-library-crossref-0").textContent).toBe("magicSystem → geography: 灵脉")
    expect(screen.getByTestId("world-library-verdict").textContent).toBe("novel.worldLibrary.verdictIncomplete")
    // 结构化徽章：多实体不再拼“、”文本墙，badge 数量等于实体数（空分支不动）
    expect(screen.getByTestId("world-library-layer-entries-geography").textContent).not.toContain("、")
    expect(screen.getByTestId("world-library-layer-entries-geography").textContent).not.toBe("青石镇、云海")
    expect(screen.getAllByTestId(/world-library-entry-geography-/)).toHaveLength(2)
    expect(screen.getByTestId("world-library-entry-geography-0").textContent).toBe("青石镇")
    expect(screen.getByTestId("world-library-entry-geography-1").textContent).toBe("云海")
    expect(screen.getAllByTestId(/world-library-entry-magicSystem-/)).toHaveLength(1)
    expect(screen.getByTestId("world-library-layer-entries-axioms").textContent).toBe("novel.worldLibrary.layerEmpty")
    expect(screen.queryAllByTestId(/world-library-entry-axioms-/)).toHaveLength(0)
  })

  it("装载失败：显式错误而非空态", async () => {
    render(
      <WorldLibraryView
        loader={async () => {
          throw new Error("boom")
        }}
        settingLoader={async () => emptySetting}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-error")).toBeTruthy())
    expect(screen.getByTestId("world-library-error").textContent).toContain("boom")
  })

  it("设定中心：角色/关系渲染 + 无关系缺口 + 三条 N/A", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "complete" } })}
        settingLoader={async () => settingWithCast}
      />,
    )
    await clickWorldSection("people-relations")
    await waitFor(() => expect(screen.getByTestId("setting-center-cast")).toBeTruthy())
    expect(screen.getByTestId("setting-center-cast-林砚")).toBeTruthy()
    expect(screen.getByTestId("setting-center-edge-0").textContent).toBe("林砚 → 苏晚：师徒")
    // 缺章号必须显示 N/A，不得显示「最近第 0 章」
    expect(screen.getByTestId("setting-center-cast-赵九").textContent).toContain(
      "novel.settingCenter.lastChapterNa",
    )
    expect(screen.getByTestId("setting-center-cast-赵九").textContent).not.toContain('"chapter":0')
    expect(screen.getByTestId("setting-center-na-type").textContent).toBe("novel.settingCenter.naType")
    expect(screen.getByTestId("setting-center-na-strength")).toBeTruthy()
    expect(screen.getByTestId("setting-center-na-graph")).toBeTruthy()
  })

  it("设定中心装载失败：显式错误，不影响世界蓝图区块", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "complete" } })}
        settingLoader={async () => {
          throw new Error("state-broken")
        }}
      />,
    )
    await clickWorldSection("all-layers")
    await waitFor(() => expect(screen.getByTestId("setting-center-error")).toBeTruthy())
    expect(screen.getByTestId("setting-center-error").textContent).toContain("state-broken")
    expect(screen.getByTestId("world-library-layers")).toBeTruthy()
  })
})

describe("世界蓝图：文件存在但解析失败 ≠ 还没生成", () => {
  it("默认装载器在文件存在却读不出时抛错（进错误态，不伪装成空态）", async () => {
    const mod = await import("./world-library-view")
    const fsMod = await import("@/commands/fs")
    const canon = await import("@/lib/novel/canon")
    const existsSpy = vi.spyOn(fsMod, "fileExists").mockResolvedValue(true)
    const loadSpy = vi.spyOn(canon, "loadWorldBlueprint").mockResolvedValue(null)
    await expect(mod.loadWorldBlueprintSnapshot("C:/p")).rejects.toThrow(/世界蓝图存在，但无法解析/)
    existsSpy.mockRestore()
    loadSpy.mockRestore()
  })
})

describe("结构化关系库回显（Wave 3B）", () => {
  afterEach(cleanup)

  it("已迁移：显示结构化边（kind/strength），N/A 类型与强度让位给真实数据", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "complete" } })}
        settingLoader={async () => settingWithCast}
        relationshipLoader={async () => ({
          entries: [
            { from: "林砚", to: "苏晚", kind: "mentor", strength: 60 },
            { from: "赵九", to: "林砚", kind: "unknown", note: "敌对" },
          ],
        })}
      />,
    )
    await clickWorldSection("people-relations")
    await waitFor(() => expect(screen.getByTestId("setting-center-structured")).toBeTruthy())
    expect(screen.getByTestId("setting-center-structured-0").textContent).toBe("林砚 → 苏晚 · mentor · 60")
    // kind=unknown 且无强度 → 不编数字
    expect(screen.getByTestId("setting-center-structured-1").textContent).toBe("赵九 → 林砚 · unknown")
    expect(screen.queryByTestId("setting-center-na-type")).toBeNull()
    expect(screen.getByTestId("setting-center-structured-source")).toBeTruthy()
    // 图仍然 N/A（没有交互图真源）
    expect(screen.getByTestId("setting-center-na-graph")).toBeTruthy()
  })

  it("未迁移：关系库缺失时仍显示两条 N/A，不冒充有类型/强度", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "complete" } })}
        settingLoader={async () => settingWithCast}
        relationshipLoader={async () => null}
      />,
    )
    await clickWorldSection("people-relations")
    await waitFor(() => expect(screen.getByTestId("setting-center-cast")).toBeTruthy())
    expect(screen.queryByTestId("setting-center-structured")).toBeNull()
    expect(screen.getByTestId("setting-center-na-type")).toBeTruthy()
    expect(screen.getByTestId("setting-center-na-strength")).toBeTruthy()
  })

  it("关系库装载失败：降级为未迁移，不阻塞世界蓝图区块", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "complete" } })}
        settingLoader={async () => settingWithCast}
        relationshipLoader={async () => {
          throw new Error("lib-broken")
        }}
      />,
    )
    await clickWorldSection("all-layers")
    await waitFor(() => expect(screen.getByTestId("world-library-layers")).toBeTruthy())
    expect(screen.queryByTestId("setting-center-structured")).toBeNull()
    expect(screen.getByTestId("setting-center-na-type")).toBeTruthy()
  })
})

describe("WorldLibraryView 覆盖补齐：默认装载器 + 校验结论渲染", () => {
  it("蓝图缺失且无文件 → loadWorldBlueprintSnapshot null（诚实空态上游）", async () => {
    vi.mocked(loadWorldBlueprint).mockResolvedValue(null)
    vi.mocked(fileExists).mockResolvedValue(false)
    await expect(loadWorldBlueprintSnapshot("C:/proj")).resolves.toBeNull()
  })

  it("蓝图损坏（文件存在但解析不出）→ throw 明确错误（非空态）", async () => {
    vi.mocked(loadWorldBlueprint).mockResolvedValue(null)
    vi.mocked(fileExists).mockResolvedValue(true)
    await expect(loadWorldBlueprintSnapshot("C:/proj")).rejects.toThrow("世界蓝图存在，但无法解析")
  })

  it("蓝图存在 → 返回 {blueprint, validation}（校验结论同源）", async () => {
    vi.mocked(loadWorldBlueprint).mockResolvedValue(blueprint as never)
    const snapshot = await loadWorldBlueprintSnapshot("C:/proj")
    expect(snapshot?.blueprint).toBe(blueprint)
    expect(snapshot?.validation.verdict).toMatch(/complete|incomplete/)
  })

  it("关系库 present + 产物齐全 → 结构化条目映射（from/to/kind/strength）", async () => {
    vi.mocked(loadAssetLibrarySnapshot).mockResolvedValueOnce({
      libraryId: "relationship_edge",
      present: true,
      entryCount: 1,
      contentHash: "abc",
      schemaVersion: 1,
      conserved: true,
      health: null,
    } as never)
    vi.mocked(loadAssetLibraryArtifact).mockResolvedValueOnce({
      entries: [{ from: "林砚", to: "赵九", kind: "师徒", strength: 8, note: "n", entryId: "e1", name: "x", toneTags: [], forbidPatterns: [], plotBeats: [] }],
    } as never)
    const view = await loadRelationshipLibrarySnapshot("C:/proj")
    expect(view?.entries).toEqual([{ from: "林砚", to: "赵九", kind: "师徒", strength: 8, note: "n" }])
  })

  it("关系库 present 但产物缺失 → null（按未迁移处理，不假装有类型）", async () => {
    vi.mocked(loadAssetLibrarySnapshot).mockResolvedValueOnce({
      libraryId: "relationship_edge",
      present: true,
      entryCount: 1,
      contentHash: "abc",
      schemaVersion: 1,
      conserved: true,
      health: null,
    } as never)
    vi.mocked(loadAssetLibraryArtifact).mockResolvedValueOnce(null)
    await expect(loadRelationshipLibrarySnapshot("C:/proj")).resolves.toBeNull()
  })

  it("校验 findings 非空 → finding 行渲染（error 红/warn 黄文案同源）", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({
          blueprint: blueprint as never,
          validation: {
            verdict: "incomplete",
            findings: [
              { code: "empty-layer", layer: "axioms", severity: "error", message: "公理层是空的" },
              { code: "thin-geo", layer: "geography", severity: "warn", message: "地理过薄" },
            ],
          } as never,
        })}
        settingLoader={async () => emptySetting}
      />,
    )
    await clickWorldSection("validation")
    await waitFor(() => expect(screen.getByTestId("world-library-finding-0")).toBeTruthy())
    expect(screen.getByTestId("world-library-finding-0").textContent).toContain("公理层是空的")
    expect(screen.getByTestId("world-library-finding-0").className).toContain("text-destructive")
    expect(screen.getByTestId("world-library-finding-1").textContent).toContain("地理过薄")
    expect(screen.getByTestId("world-library-finding-1").className).toContain("text-warning-foreground")
  })
})

describe("WorldLibraryView · 分支补齐：取消守卫与空态变体", () => {
  beforeEach(() => {
    cleanup()
  })
  afterEach(cleanup)

  it("卸载后迟到的三路装载结果被丢弃（取消守卫，不写已卸载状态）", async () => {
    let resolveWorld: ((v: WorldBlueprintSnapshot | null) => void) | null = null
    let resolveSetting: ((v: SettingProjection) => void) | null = null
    let resolveRel: ((v: RelationshipLibrarySnapshotView | null) => void) | null = null
    const { container, unmount } = render(
      <WorldLibraryView
        loader={() => new Promise<WorldBlueprintSnapshot | null>((res) => { resolveWorld = res })}
        settingLoader={() => new Promise<SettingProjection>((res) => { resolveSetting = res })}
        relationshipLoader={() =>
          new Promise<RelationshipLibrarySnapshotView | null>((res) => { resolveRel = res })
        }
      />,
    )
    // 三路 effect 已触发（装载中），再卸载
    expect(resolveWorld).not.toBeNull()
    expect(resolveSetting).not.toBeNull()
    expect(resolveRel).not.toBeNull()
    unmount()
    await act(async () => {
      resolveWorld?.(null)
      resolveSetting?.(emptySetting as SettingProjection)
      resolveRel?.(null)
    })
    // 容器级断言：不受其它用例残留 DOM 干扰，只看本次渲染确已卸载
    expect(container.querySelector('[data-testid="world-library-view"]')).toBeNull()
  })

  it("卸载后迟到的三路装载失败同样被丢弃", async () => {
    let rejectWorld: ((e: unknown) => void) | null = null
    let rejectSetting: ((e: unknown) => void) | null = null
    let rejectRel: ((e: unknown) => void) | null = null
    const { container, unmount } = render(
      <WorldLibraryView
        loader={() => new Promise<WorldBlueprintSnapshot | null>((_, rej) => { rejectWorld = rej })}
        settingLoader={() => new Promise<SettingProjection>((_, rej) => { rejectSetting = rej })}
        relationshipLoader={() =>
          new Promise<RelationshipLibrarySnapshotView | null>((_, rej) => { rejectRel = rej })
        }
      />,
    )
    expect(rejectWorld).not.toBeNull()
    unmount()
    await act(async () => {
      rejectWorld?.(new Error("late world"))
      rejectSetting?.(new Error("late setting"))
      rejectRel?.(new Error("late rel"))
      await Promise.resolve()
    })
    expect(container.querySelector('[data-testid="world-library-view"]')).toBeNull()
    expect(container.querySelector('[data-testid="world-library-error"]')).toBeNull()
  })

  it("蓝图存在但无法解析 → 错误态附带 world-blueprint.json 指引", async () => {
    render(
      <WorldLibraryView
        loader={async () => {
          throw new Error("世界蓝图存在，但无法解析")
        }}
        settingLoader={async () => emptySetting as SettingProjection}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-error")).toBeTruthy())
    const err = screen.getByTestId("world-library-error")
    expect(err.textContent).toContain("世界蓝图存在，但无法解析")
    expect(err.textContent).toContain("world-blueprint.json")
  })

  it("世界类型缺失 → 类型徽标回退 N/A", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({
          blueprint: { ...blueprint, worldType: "" } as never,
          validation: { findings: [], verdict: "incomplete" },
        })}
        settingLoader={async () => emptySetting as SettingProjection}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-world-type")).toBeTruthy())
    expect(screen.getByTestId("world-library-world-type").textContent).toContain(
      "novel.worldLibrary.na",
    )
  })

  it("无交叉引用 → 交叉引用空态（不渲染空列表）", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({
          blueprint: { ...blueprint, crossRefs: [] } as never,
          validation: { findings: [], verdict: "incomplete" },
        })}
        settingLoader={async () => emptySetting as SettingProjection}
      />,
    )
    await clickWorldSection("people-relations")
    await waitFor(() => expect(screen.getByTestId("world-library-crossrefs-empty")).toBeTruthy())
    expect(screen.queryByTestId("world-library-crossref-0")).toBeNull()
  })

  it("无层级的 finding 仍渲染（key 回退 any）", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({
          blueprint: blueprint as never,
          validation: {
            verdict: "incomplete",
            findings: [{ code: "lonely-finding", severity: "error", message: "孤立问题" }],
          } as never,
        })}
        settingLoader={async () => emptySetting as SettingProjection}
      />,
    )
    await clickWorldSection("validation")
    await waitFor(() => expect(screen.getByTestId("world-library-finding-0")).toBeTruthy())
    expect(screen.getByTestId("world-library-finding-0").textContent).toContain("孤立问题")
    expect(screen.getByTestId("world-library-finding-0").textContent).toContain("lonely-finding")
  })

  it("设定装载中 → 设定中心 loading 占位（世界蓝图区不受影响）", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({
          blueprint: blueprint as never,
          validation: { findings: [], verdict: "complete" } as never,
        })}
        settingLoader={() => new Promise<SettingProjection>(() => {})}
      />,
    )
    await clickWorldSection("all-layers")
    await waitFor(() => expect(screen.getByTestId("setting-center-loading")).toBeTruthy())
    expect(screen.getByTestId("world-library-layers")).toBeTruthy()
  })

  it("设定有角色但零关系边 → 关系空态", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({
          blueprint: blueprint as never,
          validation: { findings: [], verdict: "complete" } as never,
        })}
        settingLoader={async () => ({ ...settingWithCast, edges: [] }) as SettingProjection}
      />,
    )
    await clickWorldSection("people-relations")
    await waitFor(() => expect(screen.getByTestId("setting-center-cast")).toBeTruthy())
    expect(screen.getByTestId("setting-center-edges-empty")).toBeTruthy()
    expect(screen.queryByTestId("setting-center-edge-0")).toBeNull()
  })
})

describe("TASK-W3-11: WorldLibraryView 原位编辑、空态 Seed 与损坏 JSON 两步重置", () => {
  beforeEach(() => {
    cleanup()
    storeState.project = { id: "p1", name: "proj", path: "C:/proj" }
    storeState.dataVersion = 1
    storeState.bumpDataVersion.mockReset()
    vi.mocked(saveWorldBlueprint).mockReset()
    vi.mocked(saveWorldBlueprint).mockResolvedValue(undefined)
  })
  afterEach(cleanup)

  it("损坏 JSON：单次点击请求重置绝不写盘，取消关闭面板，二次确认后写 Seed 并 bumpDataVersion", async () => {
    render(
      <WorldLibraryView
        loader={async () => {
          throw new Error("世界蓝图存在，但无法解析")
        }}
        settingLoader={async () => emptySetting as SettingProjection}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("world-library-corrupt-reset-btn")).toBeTruthy())
    expect(screen.queryByTestId("world-library-corrupt-reset-confirm-box")).toBeNull()

    // 第 1 步点击：仅展开二次确认面板，禁止直接覆盖磁盘
    fireEvent.click(screen.getByTestId("world-library-corrupt-reset-btn"))
    expect(screen.getByTestId("world-library-corrupt-reset-confirm-box")).toBeTruthy()
    expect(saveWorldBlueprint).not.toHaveBeenCalled()
    expect(storeState.bumpDataVersion).not.toHaveBeenCalled()

    // 取消路径：退回第一步且不写盘
    fireEvent.click(screen.getByTestId("world-library-corrupt-reset-cancel-btn"))
    expect(screen.queryByTestId("world-library-corrupt-reset-confirm-box")).toBeNull()
    expect(saveWorldBlueprint).not.toHaveBeenCalled()
    expect(storeState.bumpDataVersion).not.toHaveBeenCalled()

    // 再次请求并第 2 步显式确认：通过 saveWorldBlueprint 写入 Seed 并 bumpDataVersion
    fireEvent.click(screen.getByTestId("world-library-corrupt-reset-btn"))
    fireEvent.click(screen.getByTestId("world-library-corrupt-reset-confirm-btn"))

    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(1))
    expect(saveWorldBlueprint).toHaveBeenCalledWith(
      "C:/proj",
      expect.objectContaining({
        version: "1.0",
        worldType: "fantasy",
        layers: expect.objectContaining({
          axioms: expect.arrayContaining([expect.any(String)]),
          background: expect.arrayContaining([expect.any(String)]),
          geography: expect.arrayContaining([expect.any(String)]),
          cultures: expect.arrayContaining([expect.any(String)]),
          conflicts: expect.arrayContaining([expect.any(String)]),
        }),
      }),
    )
    await waitFor(() => expect(storeState.bumpDataVersion).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId("world-library-verdict").textContent).toBe("novel.worldLibrary.verdictComplete"))
  })

  it("损坏 JSON 待确认态：切换项目时重置 pending 确认状态，不泄漏到新项目", async () => {
    const loader = vi.fn(async (pp: string) => {
      if (pp === "C:/proj") throw new Error("世界蓝图存在，但无法解析")
      return { blueprint: blueprint as never, validation: { findings: [], verdict: "incomplete" as const } }
    })

    const { rerender } = render(
      <WorldLibraryView loader={loader} settingLoader={async () => emptySetting as SettingProjection} />,
    )

    await waitFor(() => expect(screen.getByTestId("world-library-corrupt-reset-btn")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-corrupt-reset-btn"))
    expect(screen.getByTestId("world-library-corrupt-reset-confirm-box")).toBeTruthy()

    // 切换项目再切回，pending 状态必须已清零
    storeState.project = { id: "p2", name: "proj2", path: "C:/proj2" }
    rerender(<WorldLibraryView loader={loader} settingLoader={async () => emptySetting as SettingProjection} />)
    await waitFor(() => expect(screen.getByTestId("world-library-summary")).toBeTruthy())

    storeState.project = { id: "p1", name: "proj", path: "C:/proj" }
    rerender(<WorldLibraryView loader={loader} settingLoader={async () => emptySetting as SettingProjection} />)
    await waitFor(() => expect(screen.getByTestId("world-library-corrupt-reset-btn")).toBeTruthy())
    expect(screen.queryByTestId("world-library-corrupt-reset-confirm-box")).toBeNull()
  })

  it("空态：支持输入世界类型后一键 Seed 初始化，以及创建空白蓝图", async () => {
    const { unmount } = render(
      <WorldLibraryView loader={async () => null} settingLoader={async () => emptySetting as SettingProjection} />,
    )

    await waitFor(() => expect(screen.getByTestId("world-library-empty")).toBeTruthy())
    fireEvent.change(screen.getByTestId("world-library-seed-world-type-input"), { target: { value: "东方玄幻" } })
    fireEvent.click(screen.getByTestId("world-library-seed-create-btn"))

    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(1))
    expect(saveWorldBlueprint).toHaveBeenCalledWith(
      "C:/proj",
      expect.objectContaining({
        version: "1.0",
        worldType: "东方玄幻",
        layers: expect.objectContaining({
          axioms: expect.any(Array),
          conflicts: expect.any(Array),
        }),
      }),
    )
    await waitFor(() => expect(storeState.bumpDataVersion).toHaveBeenCalledTimes(1))
    await clickWorldSection("all-layers")
    await waitFor(() => expect(screen.getByTestId("world-library-layers")).toBeTruthy())
    unmount()

    vi.mocked(saveWorldBlueprint).mockClear()
    storeState.bumpDataVersion.mockClear()
    render(<WorldLibraryView loader={async () => null} settingLoader={async () => emptySetting as SettingProjection} />)
    await waitFor(() => expect(screen.getByTestId("world-library-empty")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-empty-create-btn"))

    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(1))
    expect(saveWorldBlueprint).toHaveBeenCalledWith(
      "C:/proj",
      expect.objectContaining({
        version: "1.0",
        worldType: "fantasy",
        layers: {},
        crossRefs: [],
      }),
    )
    expect(storeState.bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("原位 CRUD 与表单必填/去重校验：worldType、层条目增删改与 crossRefs 增删改", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint: blueprint as never, validation: { findings: [], verdict: "incomplete" } })}
        settingLoader={async () => emptySetting as SettingProjection}
      />,
    )

    await clickWorldSection("all-layers")
    await waitFor(() => expect(screen.getByTestId("world-library-layers")).toBeTruthy())

    // 1) worldType 校验拦截空白提交，合法值持久化
    fireEvent.click(screen.getByTestId("world-library-edit-world-type-btn"))
    fireEvent.change(screen.getByTestId("world-library-world-type-input"), { target: { value: "   " } })
    fireEvent.click(screen.getByTestId("world-library-world-type-save-btn"))
    expect(screen.getByTestId("world-library-world-type-error").textContent).toContain("novel.worldLibrary.validation.worldTypeRequired")
    expect(saveWorldBlueprint).not.toHaveBeenCalled()

    fireEvent.change(screen.getByTestId("world-library-world-type-input"), { target: { value: "修真" } })
    fireEvent.click(screen.getByTestId("world-library-world-type-save-btn"))
    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(1))
    expect(saveWorldBlueprint).toHaveBeenLastCalledWith(
      "C:/proj",
      expect.objectContaining({ worldType: "修真" }),
    )
    expect(storeState.bumpDataVersion).toHaveBeenCalledTimes(1)

    // 2) 新增层条目：空白与重复均被阻断，合法条目落盘
    fireEvent.click(screen.getByTestId("world-library-add-entry-btn-geography"))
    fireEvent.change(screen.getByTestId("world-library-add-entry-input-geography"), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("world-library-add-entry-submit-geography"))
    expect(screen.getByTestId("world-library-entry-form-error").textContent).toContain("novel.worldLibrary.validation.entryRequired")
    expect(saveWorldBlueprint).toHaveBeenCalledTimes(1)

    fireEvent.change(screen.getByTestId("world-library-add-entry-input-geography"), { target: { value: "青石镇" } })
    fireEvent.click(screen.getByTestId("world-library-add-entry-submit-geography"))
    expect(screen.getByTestId("world-library-entry-form-error").textContent).toContain("novel.worldLibrary.validation.entryDuplicate")
    expect(saveWorldBlueprint).toHaveBeenCalledTimes(1)

    fireEvent.change(screen.getByTestId("world-library-add-entry-input-geography"), { target: { value: "落霞峰" } })
    fireEvent.click(screen.getByTestId("world-library-add-entry-submit-geography"))
    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(2))
    expect(saveWorldBlueprint).toHaveBeenLastCalledWith(
      "C:/proj",
      expect.objectContaining({
        layers: expect.objectContaining({ geography: ["青石镇", "云海", "落霞峰"] }),
      }),
    )

    // 3) 编辑与删除层条目
    fireEvent.click(screen.getByTestId("world-library-edit-entry-geography-1"))
    fireEvent.change(screen.getByTestId("world-library-entry-input-geography-1"), { target: { value: "云海仙山" } })
    fireEvent.click(screen.getByTestId("world-library-entry-save-geography-1"))
    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(3))
    expect(saveWorldBlueprint).toHaveBeenLastCalledWith(
      "C:/proj",
      expect.objectContaining({
        layers: expect.objectContaining({ geography: ["青石镇", "云海仙山", "落霞峰"] }),
      }),
    )

    fireEvent.click(screen.getByTestId("world-library-delete-entry-geography-2"))
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-confirm-delete-entry-geography-2"))
    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(4))
    expect(saveWorldBlueprint).toHaveBeenLastCalledWith(
      "C:/proj",
      expect.objectContaining({
        layers: expect.objectContaining({ geography: ["青石镇", "云海仙山"] }),
      }),
    )

    // 4) crossRefs 校验阻断 + 新增 + 删除
    fireEvent.click(screen.getByTestId("world-library-add-crossref-btn"))
    fireEvent.change(screen.getByTestId("world-library-crossref-term-input"), { target: { value: "  " } })
    fireEvent.click(screen.getByTestId("world-library-crossref-save-btn"))
    expect(screen.getByTestId("world-library-crossref-error").textContent).toContain("novel.worldLibrary.validation.crossRefTermRequired")
    expect(saveWorldBlueprint).toHaveBeenCalledTimes(4)

    fireEvent.change(screen.getByTestId("world-library-crossref-from-select"), { target: { value: "cultures" } })
    fireEvent.change(screen.getByTestId("world-library-crossref-to-select"), { target: { value: "geography" } })
    fireEvent.change(screen.getByTestId("world-library-crossref-term-input"), { target: { value: "青石镇" } })
    fireEvent.click(screen.getByTestId("world-library-crossref-save-btn"))
    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(5))
    expect(saveWorldBlueprint).toHaveBeenLastCalledWith(
      "C:/proj",
      expect.objectContaining({
        crossRefs: [
          { from: "magicSystem", to: "geography", term: "灵脉" },
          { from: "cultures", to: "geography", term: "青石镇" },
        ],
      }),
    )

    fireEvent.click(screen.getByTestId("world-library-delete-crossref-0"))
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-confirm-delete-crossref-0"))
    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(6))
    expect(saveWorldBlueprint).toHaveBeenLastCalledWith(
      "C:/proj",
      expect.objectContaining({
        crossRefs: [{ from: "cultures", to: "geography", term: "青石镇" }],
      }),
    )
    expect(storeState.bumpDataVersion).toHaveBeenCalledTimes(6)
  })

  it("异步安全守卫：连点去重 + 保存等待期间切换项目或卸载不触发过期状态写回或 bumpDataVersion", async () => {
    let resolveSave: (() => void) | null = null
    const deferredSaver = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveSave = res
        }),
    )

    const { rerender, unmount } = render(
      <WorldLibraryView
        loader={async () => null}
        settingLoader={async () => emptySetting as SettingProjection}
        saver={deferredSaver}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("world-library-seed-create-btn")).toBeTruthy())

    // 连点两次：第二次必须被 in-flight 守卫拦截
    fireEvent.click(screen.getByTestId("world-library-seed-create-btn"))
    fireEvent.click(screen.getByTestId("world-library-seed-create-btn"))
    expect(deferredSaver).toHaveBeenCalledTimes(1)

    // 保存未完成时切换项目，随后旧保存 resolve：不得触发 bumpDataVersion
    storeState.project = { id: "p2", name: "proj2", path: "C:/proj2" }
    rerender(
      <WorldLibraryView
        loader={async () => null}
        settingLoader={async () => emptySetting as SettingProjection}
        saver={deferredSaver}
      />,
    )
    await act(async () => {
      resolveSave?.()
      await Promise.resolve()
    })
    expect(storeState.bumpDataVersion).not.toHaveBeenCalled()

    // 新项目再次保存并在等待期间卸载：同样不得触发 bumpDataVersion
    let resolveSecondSave: (() => void) | null = null
    deferredSaver.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveSecondSave = res
        }),
    )
    await waitFor(() => expect(screen.getByTestId("world-library-seed-create-btn")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-seed-create-btn"))
    expect(deferredSaver).toHaveBeenCalledTimes(2)
    unmount()
    await act(async () => {
      resolveSecondSave?.()
      await Promise.resolve()
    })
    expect(storeState.bumpDataVersion).not.toHaveBeenCalled()
  })

  it("Check #15 单写手合规：UI 视图/辅助/子组件源码均严禁直接调用 writeFile 操作 world-blueprint.json", () => {
    for (const file of [
      "world-library-view.tsx",
      "world-library-helpers.ts",
      "world-library-widgets.tsx",
      "world-library-editorial.tsx",
    ]) {
      const source = readFileSync(resolve(__dirname, file), "utf8")
      expect(source).not.toMatch(/\b(writeFile|writeFileAtomic|writeFilesAtomic)\b/)
    }
  })

  it("交叉引用原位编辑与去重校验、保存失败回显恢复及非损坏错误重试", async () => {
    // 1) 非损坏读取失败 → 提供重试且不展开损坏重置
    const flakyLoader = vi
      .fn()
      .mockRejectedValueOnce(new Error("io-timeout"))
      .mockResolvedValueOnce({ blueprint: blueprint as never, validation: { findings: [], verdict: "incomplete" } })
    render(<WorldLibraryView loader={flakyLoader} settingLoader={async () => emptySetting as SettingProjection} />)

    await waitFor(() => expect(screen.getByTestId("world-library-retry-btn")).toBeTruthy())
    expect(screen.queryByTestId("world-library-corrupt-reset-btn")).toBeNull()
    fireEvent.click(screen.getByTestId("world-library-retry-btn"))
    await clickWorldSection("all-layers")
    await waitFor(() => expect(screen.getByTestId("world-library-layers")).toBeTruthy())
    expect(saveWorldBlueprint).not.toHaveBeenCalled()

    // 2) 编辑交叉引用时拦截重复项，合法修改保存；保存失败时展示错误并释放锁允许重试
    fireEvent.click(screen.getByTestId("world-library-edit-crossref-0"))
    fireEvent.change(screen.getByTestId("world-library-crossref-term-input"), { target: { value: "玄脉" } })

    vi.mocked(saveWorldBlueprint).mockRejectedValueOnce(new Error("disk-full"))
    fireEvent.click(screen.getByTestId("world-library-crossref-save-btn"))
    await waitFor(() => expect(screen.getByTestId("world-library-save-error").textContent).toContain("disk-full"))
    expect(storeState.bumpDataVersion).not.toHaveBeenCalled()

    vi.mocked(saveWorldBlueprint).mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByTestId("world-library-crossref-save-btn"))
    await waitFor(() => expect(saveWorldBlueprint).toHaveBeenCalledTimes(2))
    expect(saveWorldBlueprint).toHaveBeenLastCalledWith(
      "C:/proj",
      expect.objectContaining({
        crossRefs: [{ from: "magicSystem", to: "geography", term: "玄脉" }],
      }),
    )
    expect(storeState.bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("world-library-helpers 纯函数边界：Seed 构造、损坏错误识别、删除末条清理空键与 crossRef 更新", () => {
    expect(isCorruptWorldBlueprintError("boom")).toBe(false)
    expect(isCorruptWorldBlueprintError("SyntaxError: Unexpected token } in JSON")).toBe(true)

    const seed = createSeedWorldBlueprint(" ", "seed")
    expect(seed.worldType).toBe("fantasy")
    expect(Object.keys(seed.layers).length).toBe(5)

    const cleaned = removeLayerEntryInBlueprint(blueprint, "magicSystem", 0)
    expect(cleaned.layers.magicSystem).toBeUndefined()

    const updatedRef = updateCrossRefInBlueprint(blueprint, 0, {
      from: "magicSystem",
      to: "geography",
      term: "云海",
    })
    expect(updatedRef.crossRefs).toEqual([{ from: "magicSystem", to: "geography", term: "云海" }])
  })

  it("Paper Ink 三栏书卷门户：总览渐进披露、瓷砖钻取分类、全部 13 层平铺与右侧行动栏联动", async () => {
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "incomplete" } })}
        settingLoader={async () => settingWithCast}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-tile-nature-geo")).toBeTruthy())
    // 默认总览采用渐进披露：展示 6 枚门户瓷砖与摘要条，不倾泻全量 13 层表与设定中心
    expect(screen.getByTestId("world-library-summary")).toBeTruthy()
    expect(screen.queryByTestId("world-library-layers")).toBeNull()
    expect(screen.queryByTestId("world-library-crossrefs")).toBeNull()
    expect(screen.queryByTestId("setting-center")).toBeNull()
    expect(screen.queryByTestId("world-library-findings")).toBeNull()

    // 点击「自然与地理」瓷砖 → 仅聚焦 geography 层，隐藏 axioms 层
    fireEvent.click(screen.getByTestId("world-library-tile-nature-geo"))
    expect(screen.getByTestId("world-library-layer-geography")).toBeTruthy()
    expect(screen.queryByTestId("world-library-layer-axioms")).toBeNull()

    // 点击「返回设定总览」→ 回到平静总览态（不重新倾泻 13 层）
    fireEvent.click(screen.getByTestId("world-library-back-overview-btn"))
    expect(screen.getByTestId("world-library-tile-rules-origin")).toBeTruthy()
    expect(screen.queryByTestId("world-library-layers")).toBeNull()

    // 点击「全部 13 层」入口 → 平铺展开全部设定层
    fireEvent.click(screen.getByTestId("world-library-nav-all-layers"))
    expect(screen.getByTestId("world-library-layer-geography")).toBeTruthy()
    expect(screen.getByTestId("world-library-layer-axioms")).toBeTruthy()

    // 点击右侧行动栏「查看人物与关系」→ 聚焦交叉引用与设定中心
    fireEvent.click(screen.getByTestId("world-library-rail-relations-cta"))
    expect(screen.queryByTestId("world-library-layers")).toBeNull()
    expect(screen.getByTestId("world-library-crossrefs")).toBeTruthy()
    expect(screen.getByTestId("setting-center")).toBeTruthy()

    // 未完备态点击右侧主行动胶囊 → 跳至校验与健康视图
    fireEvent.click(screen.getByTestId("world-library-rail-primary-cta"))
    expect(screen.getByTestId("world-library-findings")).toBeTruthy()
  })

  it("跨视图深链首次挂载：worldLibraryTarget 的 sectionId 与 layerKey 不被初始化逻辑覆写回总览", async () => {
    storeState.worldLibraryTarget = { sectionId: "validation" }
    const first = render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "incomplete" } })}
        settingLoader={async () => settingWithCast}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-findings")).toBeTruthy())
    expect(storeState.worldLibraryTarget).toBeNull()
    first.unmount()

    storeState.worldLibraryTarget = { layerKey: "geography" }
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "incomplete" } })}
        settingLoader={async () => settingWithCast}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-layer-geography")).toBeTruthy())
    expect(storeState.worldLibraryTarget).toBeNull()
  })

  it("Wave P0: cloneWorldBlueprint 完整保留 v1.1 宪法/阶梯/entryMeta，且重命名/删除条目自动同步 entryMeta", () => {
    const rich: WorldBlueprint = {
      version: "1.0",
      worldType: "玄幻",
      layers: { geography: ["青石镇"] },
      crossRefs: [],
      realityPolicy: { mode: "altered_history", conflictPriority: "setting_first", note: "唐风" },
      axiomsStructured: [
        {
          id: "ax-1",
          title: "禁火器",
          statement: "无热武器",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["手枪"],
        },
      ],
      powerSystems: [
        {
          id: "ps-1",
          name: "修仙",
          direction: "ascending",
          ranks: [{ id: "r1", name: "炼气", order: 1, subLevels: 9 }],
        },
      ],
      entryMeta: {
        [worldEntryMetaKey("geography", "青石镇")]: { tier: "core", summary: "起点城镇", sourceChapter: 1 },
      },
    }
    const cloned = cloneWorldBlueprint(rich)
    expect(cloned.realityPolicy).toEqual(rich.realityPolicy)
    expect(cloned.axiomsStructured).toEqual(rich.axiomsStructured)
    expect(cloned.powerSystems).toEqual(rich.powerSystems)
    expect(cloned.entryMeta).toEqual(rich.entryMeta)

    const renamed = updateLayerEntryInBlueprint(rich, "geography", 0, "白石镇")
    expect(renamed.entryMeta?.[worldEntryMetaKey("geography", "青石镇")]).toBeUndefined()
    expect(renamed.entryMeta?.[worldEntryMetaKey("geography", "白石镇")]?.summary).toBe("起点城镇")

    const deleted = removeLayerEntryInBlueprint(renamed, "geography", 0)
    expect(deleted.entryMeta).toBeUndefined()

    const metaUpdated = updateEntryMetaInBlueprint(rich, "geography", "青石镇", { tier: "background", summary: "归档" })
    expect(metaUpdated.entryMeta?.[worldEntryMetaKey("geography", "青石镇")]?.tier).toBe("background")
  })

  it("Wave P0: 规则与起源分组支持世界宪法、力量阶梯与 Codex-Lite 条目元数据 CRUD 并保持条目节点文本纯净", async () => {
    const savedList: WorldBlueprint[] = []
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint, validation: { findings: [], verdict: "incomplete" } })}
        settingLoader={async () => settingWithCast}
        saver={async (_path, next) => {
          savedList.push(next)
        }}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-constitution-stats")).toBeTruthy())
    expect(screen.getByTestId("world-library-overview-axioms-pill")).toBeTruthy()
    expect(screen.getByTestId("world-library-overview-power-pill")).toBeTruthy()
    expect(screen.getByTestId("world-library-overview-budget-pill")).toBeTruthy()

    // 点击宪法概览胶囊进入「规则与起源」分组
    fireEvent.click(screen.getByTestId("world-library-overview-axioms-pill"))
    expect(screen.getByTestId("world-constitution-panel")).toBeTruthy()
    expect(screen.getByTestId("world-power-ladder-panel")).toBeTruthy()

    // 新增一条 P0 硬拦截宪法公理
    fireEvent.click(screen.getByTestId("world-axiom-add-btn"))
    fireEvent.change(screen.getByTestId("world-axiom-title-input"), { target: { value: "无热武器" } })
    fireEvent.change(screen.getByTestId("world-axiom-statement-input"), { target: { value: "严禁出现热武器" } })
    fireEvent.change(screen.getByTestId("world-axiom-forbid-input"), { target: { value: "手枪, 步枪" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-save-btn"))
    })
    expect(savedList[savedList.length - 1]?.axiomsStructured?.[0]).toEqual(
      expect.objectContaining({
        title: "无热武器",
        enforcement: "hard_block",
        forbidTerms: ["手枪", "步枪"],
      }),
    )

    // 新增一条力量阶梯体系
    fireEvent.click(screen.getByTestId("world-power-add-btn"))
    fireEvent.change(screen.getByTestId("world-power-name-input"), { target: { value: "修仙阶梯" } })
    fireEvent.change(screen.getByTestId("world-power-rank-name-0"), { target: { value: "炼气" } })
    fireEvent.change(screen.getByTestId("world-power-rank-name-1"), { target: { value: "筑基" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(savedList[savedList.length - 1]?.powerSystems?.[0]?.ranks.map((r) => r.name)).toEqual(["炼气", "筑基"])

    // Codex-Lite 条目层级编辑：切到 magicSystem 所在层（rules-origin 已展示 magicSystem）
    fireEvent.click(screen.getByTestId("world-library-entry-meta-btn-magicSystem-0"))
    fireEvent.change(screen.getByTestId("world-library-entry-meta-tier-magicSystem-0"), { target: { value: "core" } })
    fireEvent.change(screen.getByTestId("world-library-entry-meta-summary-magicSystem-0"), { target: { value: "核心能量源" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-entry-meta-save-magicSystem-0"))
    })
    expect(savedList[savedList.length - 1]?.entryMeta?.[worldEntryMetaKey("magicSystem", "灵脉")]).toEqual({
      tier: "core",
      summary: "核心能量源",
    })
    // 验证核心纯度契约：条目节点仅包含原始文本
    expect(screen.getByTestId("world-library-entry-magicSystem-0").textContent).toBe("灵脉")
    expect(screen.getByTestId("world-library-entry-tier-magicSystem-0")).toBeTruthy()
  })

  it("Review fix CRIT-01/MED-01/MED-02/HIGH-05: 降序阶梯 UI 往返与 P0 联调、保留 layer/quote、删条目清元数据态、时代卡切项目不卡死", async () => {
    const bp: WorldBlueprint = {
      version: "1.0",
      worldType: "诡秘",
      layers: {
        axioms: ["不可直视神"],
        magicSystem: ["灵性", "魔药"],
      },
      crossRefs: [],
      axiomsStructured: [
        {
          id: "ax-keep",
          title: "禁直视",
          statement: "不可直视古神",
          layer: "axioms",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["直视真身"],
        },
      ],
      entryMeta: {
        [worldEntryMetaKey("magicSystem", "灵性")]: { tier: "core", summary: "原摘要", quote: "第一章原句" },
      },
    }
    const savedList: WorldBlueprint[] = []
    const pendingBookRulesSave: { resolve: (() => void) | null } = { resolve: null }
    vi.mocked(loadBookRulesReadOnly).mockResolvedValue({
      loaded: true,
      rules: {
        version: "1.1",
        prohibitions: [],
        allowedDeviations: [],
        eraConstraints: { enabled: true, period: "维多利亚", anachronismTerms: ["智能手机"], severity: "error" },
      },
    })
    vi.mocked(saveBookRules).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          pendingBookRulesSave.resolve = resolve
        }),
    )

    const { rerender } = render(
      <WorldLibraryView
        loader={async () => ({ blueprint: bp, validation: { findings: [], verdict: "incomplete" } })}
        settingLoader={async () => emptySetting}
        saver={async (_path, next) => {
          savedList.push(next)
        }}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("world-library-overview-power-pill")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-overview-power-pill"))

    // 1. CRIT-01: 新建降序体系（序列九 → 序列八 → 序列七）并验证 order 递减且二次编辑不反转
    fireEvent.click(screen.getByTestId("world-power-add-btn"))
    fireEvent.change(screen.getByTestId("world-power-name-input"), { target: { value: "非凡序列" } })
    fireEvent.change(screen.getByTestId("world-power-direction-select"), { target: { value: "descending" } })
    fireEvent.change(screen.getByTestId("world-power-rank-name-0"), { target: { value: "序列九" } })
    fireEvent.change(screen.getByTestId("world-power-rank-name-1"), { target: { value: "序列八" } })
    fireEvent.click(screen.getByTestId("world-power-add-rank-btn"))
    fireEvent.change(screen.getByTestId("world-power-rank-name-2"), { target: { value: "序列七" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    const createdSys = savedList[savedList.length - 1]?.powerSystems?.[0]
    expect(createdSys?.ranks.map((r) => [r.name, r.order])).toEqual([
      ["序列九", 3],
      ["序列八", 2],
      ["序列七", 1],
    ])
    // 联调 checkPowerSystemProgression：序列九 → 序列八正常晋升 0 告警，序列七 → 序列九回退报 conflict
    expect(
      checkPowerSystemProgression(
        [
          { chapter: 1, text: "克莱恩晋升序列九。" },
          { chapter: 2, text: "克莱恩晋升序列八。" },
        ],
        ["克莱恩"],
        [createdSys!],
      ).findings,
    ).toEqual([])
    expect(
      checkPowerSystemProgression(
        [
          { chapter: 1, text: "克莱恩已是序列七。" },
          { chapter: 2, text: "克莱恩退回序列九。" },
        ],
        ["克莱恩"],
        [createdSys!],
      ).findings.some((f) => f.message.includes("回退")),
    ).toBe(true)

    // 二次打开编辑直接保存 → 顺序与递减 order 保持一致
    fireEvent.click(screen.getByTestId(`world-power-edit-${createdSys!.id}`))
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(savedList[savedList.length - 1]?.powerSystems?.[0]?.ranks.map((r) => [r.name, r.order])).toEqual([
      ["序列九", 3],
      ["序列八", 2],
      ["序列七", 1],
    ])

    // 2. MED-02: 编辑公理保留 layer，编辑条目元数据保留 quote
    fireEvent.click(screen.getByTestId("world-axiom-edit-ax-keep"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-save-btn"))
    })
    expect(savedList[savedList.length - 1]?.axiomsStructured?.[0]?.layer).toBe("axioms")

    fireEvent.click(screen.getByTestId("world-library-entry-meta-btn-magicSystem-0"))
    fireEvent.change(screen.getByTestId("world-library-entry-meta-summary-magicSystem-0"), { target: { value: "新摘要" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-entry-meta-save-magicSystem-0"))
    })
    expect(savedList[savedList.length - 1]?.entryMeta?.[worldEntryMetaKey("magicSystem", "灵性")]?.quote).toBe("第一章原句")

    // 3. MED-01: 打开条目元数据编辑时两步确认删除该条目 → 元数据编辑态立即关闭，避免写入孤立键
    fireEvent.click(screen.getByTestId("world-library-entry-meta-btn-magicSystem-0"))
    expect(screen.getByTestId("world-library-entry-meta-save-magicSystem-0")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-library-delete-entry-magicSystem-0"))
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-confirm-delete-entry-magicSystem-0"))
    })
    expect(screen.queryByTestId("world-library-entry-meta-save-magicSystem-0")).toBeNull()

    // 4. HIGH-05: 时代约束保存中切换项目 → 新项目展开后保存按钮不永久 disabled
    fireEvent.click(screen.getByTestId("world-era-rules-toggle"))
    await waitFor(() => expect(screen.getByTestId("world-era-rules-save-btn")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-era-rules-save-btn"))
    expect((screen.getByTestId("world-era-rules-save-btn") as HTMLButtonElement).disabled).toBe(true)

    storeState.project = { id: "p2", name: "proj2", path: "C:/proj2" }
    rerender(
      <WorldLibraryView
        loader={async () => ({ blueprint: bp, validation: { findings: [], verdict: "incomplete" } })}
        settingLoader={async () => emptySetting}
        saver={async (_path, next) => {
          savedList.push(next)
        }}
      />,
    )
    pendingBookRulesSave.resolve?.()
    await waitFor(() => expect(screen.getByTestId("world-library-nav-rules-origin")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-nav-rules-origin"))
    await waitFor(() => expect(screen.getByTestId("world-era-rules-toggle")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-era-rules-toggle"))
    await waitFor(() =>
      expect((screen.getByTestId("world-era-rules-save-btn") as HTMLButtonElement).disabled).toBe(false),
    )
  })

  it("Wave P1 Odyssey: 地点层级树（势力继承+收编未收录角色地点）、默认折叠位面手风琴与完备态右栏正向跳转", async () => {
    const bp: WorldBlueprint = {
      version: "1.0",
      worldType: "东方玄幻",
      layers: {
        axioms: ["天道守恒"],
        background: ["仙门鼎立"],
        geography: ["青石镇"],
        cultures: ["宗门礼制"],
        conflicts: ["正魔之争"],
        factions: ["青云宗", "玄霜阁"],
      },
      crossRefs: [],
      locations: [],
      planes: [],
    }
    const savedList: WorldBlueprint[] = []
    render(
      <WorldLibraryView
        loader={async () => ({ blueprint: bp, validation: { findings: [], verdict: "complete" } })}
        settingLoader={async () => ({
          cast: [{ name: "林渊", location: "寒鸦谷", status: "存活", lastChapter: 12, isAlive: true, relationCount: 0 }],
          edges: [],
          charactersWithoutRelations: 1,
        })}
        saver={async (_path, next) => {
          savedList.push(next)
        }}
      />,
    )

    // 1. 完备态总览右栏主 CTA 正向导航到「规则与起源」（不再原地死循环）
    await waitFor(() => expect(screen.getByTestId("world-library-rail-primary-cta")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-library-rail-primary-cta"))
    await waitFor(() => expect(screen.getByTestId("world-constitution-panel")).toBeTruthy())

    // 2. 切到「自然与地理」：创建父级地点（带势力），再挂接子级地点（留空继承父势力）
    fireEvent.click(screen.getByTestId("world-library-nav-nature-geo"))
    await waitFor(() => expect(screen.getByTestId("world-geography-planes-panel")).toBeTruthy())
    fireEvent.click(screen.getByTestId("world-location-add-btn"))
    fireEvent.change(screen.getByTestId("world-location-name-input"), { target: { value: "青州" } })
    fireEvent.change(screen.getByTestId("world-location-faction-input"), { target: { value: "青云宗" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-location-save-btn"))
    })
    const parentLoc = savedList[savedList.length - 1]?.locations?.[0]
    expect(parentLoc?.name).toBe("青州")
    expect(parentLoc?.faction).toBe("青云宗")

    fireEvent.click(screen.getByTestId(`world-location-add-child-${parentLoc!.id}`))
    fireEvent.change(screen.getByTestId("world-location-name-input"), { target: { value: "玄霜峰" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-location-save-btn"))
    })
    const childLoc = savedList[savedList.length - 1]?.locations?.find((l) => l.name === "玄霜峰")
    expect(childLoc?.parentId).toBe(parentLoc!.id)
    expect(screen.getByTestId(`world-location-faction-${childLoc!.id}`).textContent).toContain("青云宗")

    // 3. 一键收编人物状态中尚未收录进地点树的地名
    expect(screen.getByTestId("world-location-capture-寒鸦谷")).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-location-capture-寒鸦谷"))
    })
    expect(savedList[savedList.length - 1]?.locations?.some((l) => l.name === "寒鸦谷")).toBe(true)

    // 4. 位面 / 秘境手风琴默认折叠，展开后新增并两步确认删除
    const planesToggle = screen.getByTestId("world-planes-toggle")
    expect(planesToggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(planesToggle)
    expect(planesToggle.getAttribute("aria-expanded")).toBe("true")
    fireEvent.click(screen.getByTestId("world-plane-add-btn"))
    fireEvent.change(screen.getByTestId("world-plane-name-input"), { target: { value: "太虚古境" } })
    fireEvent.change(screen.getByTestId("world-plane-rule-input"), { target: { value: "禁绝元婴以上威压" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-plane-save-btn"))
    })
    const createdPlane = savedList[savedList.length - 1]?.planes?.[0]
    expect(createdPlane?.name).toBe("太虚古境")

    fireEvent.click(screen.getByTestId(`world-plane-delete-${createdPlane!.id}`))
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId(`world-plane-confirm-delete-${createdPlane!.id}`))
    })
    expect(savedList[savedList.length - 1]?.planes ?? []).toEqual([])
  })
})
