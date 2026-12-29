// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 100% coverage spec for src/components/layout/soul-sidebar-panel.tsx

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import type { CharacterAura, CharacterAuraBinding, CharacterAuraStore } from "@/lib/novel/character"
import {
  act,
  render,
  screen,
  fireEvent,
  within,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { SoulSidebarPanel } from "./soul-sidebar-panel"

// ── hoisted mocks ────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => {
  const state: {
    project: { id: string; name: string; path: string } | null
    dataVersion: number
    selectedSoulId: string | null
    selectedSoulTab: "project" | "character" | "workstation"
    selectedSoulSection: "builtIn" | "custom"
    bumpDataVersion: ReturnType<typeof vi.fn>
    navigateWithReturn: ReturnType<typeof vi.fn>
    setSelectedSoulId: (id: string | null) => void
    setSelectedSoulTab: (tab: "project" | "character" | "workstation") => void
    setSelectedSoulSection: (section: "builtIn" | "custom") => void
  } = {
    project: null,
    dataVersion: 0,
    selectedSoulId: null,
    selectedSoulTab: "project",
    selectedSoulSection: "builtIn",
    bumpDataVersion: vi.fn(),
    navigateWithReturn: vi.fn(),
    setSelectedSoulId: (id) => {
      state.selectedSoulId = id
    },
    setSelectedSoulTab: (tab) => {
      state.selectedSoulTab = tab
    },
    setSelectedSoulSection: (section) => {
      state.selectedSoulSection = section
    },
  }
  return {
    state,
    listCharacterAuras: vi.fn<(projectPath: string) => Promise<CharacterAura[]>>(async () => []),
    getCharacterAuraBindings: vi.fn<(projectPath: string) => Promise<CharacterAuraBinding[]>>(async () => []),
    bindCharacterAura: vi.fn<
      (projectPath: string, binding: CharacterAuraBinding, hasCharacterProfile: (projectPath: string, characterName: string) => Promise<boolean>) => Promise<CharacterAuraStore | undefined>
    >(async () => ({ customAuras: [], bindings: [] })),
    unbindCharacterAura: vi.fn<
      (projectPath: string, characterName: string, auraId?: string) => Promise<CharacterAuraStore | undefined>
    >(async () => ({ customAuras: [], bindings: [] })),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state),
        { getState: () => mocks.state },
      ),
    
  }
})

vi.mock("@/lib/novel/character/character-aura", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character/character-aura")>()
  return {
    ...actual,
      BUILT_IN_CHARACTER_AURAS: [
        { id: "builtin-a1", builtIn: true, name: "秦始皇", category: "历史帝王" },
        { id: "builtin-a2", builtIn: true, name: "李白" },
      ],
      listCharacterAuras: mocks.listCharacterAuras,
      getCharacterAuraBindings: mocks.getCharacterAuraBindings,
      bindCharacterAura: mocks.bindCharacterAura,
      unbindCharacterAura: mocks.unbindCharacterAura,
    
  }
})

vi.mock("@/components/layout/panel-header-with-help", () => ({
  PanelHeaderWithHelp: ({ title }: { title: string }) => <span>{title}</span>,
}))

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
  }: {
    children: ReactNode
    onClick?: () => void
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}))

const PROJECT = { id: "p1", name: "MyBook", path: "/p/mybook" }

const LOADED_AURAS = [
  {
    id: "builtin-a1", builtIn: true, name: "秦始皇", category: "历史帝王",
    sourceNote: "", corpus: "", styleDescription: "", behaviorRules: "", boundaries: "", notes: "",
  },
  {
    id: "builtin-a2", builtIn: true, name: "李白",
    sourceNote: "", corpus: "", styleDescription: "", behaviorRules: "", boundaries: "", notes: "",
  },
  {
    id: "custom-c1", builtIn: false, name: "自定义魂",
    sourceNote: "", corpus: "", styleDescription: "", behaviorRules: "", boundaries: "", notes: "",
  },
]

const BINDINGS = [{ characterName: "林冲", auraId: "builtin-a1" }]

/** 绑定行内唯一的 select（TL getByDisplayValue 对 select 匹配不可靠，直接按 DOM 取） */
function bindingSelect(): HTMLSelectElement {
  const el = document.querySelector("select")
  if (!el) throw new Error("binding select not found")
  return el as HTMLSelectElement
}

/** 手动控制的 promise：用于让 aura 加载“迟到”，验证 cancelled 守卫。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  setupDomGlobals()
  mocks.state.project = PROJECT
  mocks.state.dataVersion = 0
  mocks.state.selectedSoulId = null
  mocks.state.selectedSoulTab = "project"
  mocks.state.selectedSoulSection = "builtIn"
  mocks.state.bumpDataVersion.mockClear()
  mocks.state.navigateWithReturn.mockClear()
  mocks.listCharacterAuras.mockClear()
  mocks.listCharacterAuras.mockResolvedValue(LOADED_AURAS)
  mocks.getCharacterAuraBindings.mockClear()
  mocks.getCharacterAuraBindings.mockResolvedValue(BINDINGS)
  mocks.bindCharacterAura.mockClear()
  mocks.bindCharacterAura.mockResolvedValue(undefined)
  mocks.unbindCharacterAura.mockClear()
  mocks.unbindCharacterAura.mockResolvedValue(undefined)
})

describe("SoulSidebarPanel", () => {
  it("无项目时 useEffect 早退，不加载 aura", async () => {
    mocks.state.project = null
    render(<SoulSidebarPanel />)
    expect(mocks.listCharacterAuras).not.toHaveBeenCalled()
    expect(screen.getByText("项目灵魂")).toBeInTheDocument()
    expect(screen.getByText("还没有人物绑定角色灵魂")).toBeInTheDocument()
    expect(screen.getByText("角色灵魂")).toBeInTheDocument()
  })

  it("有项目时加载 auras 与 bindings 并渲染绑定列表", async () => {
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    expect(mocks.listCharacterAuras).toHaveBeenCalledWith("/p/mybook")
    expect(mocks.getCharacterAuraBindings).toHaveBeenCalledWith("/p/mybook")
    const select = bindingSelect()
    expect(select).toBeInTheDocument()
    // select 内三个 aura 选项
    const options = within(select).getAllByRole("option")
    expect(options.map((o) => o.getAttribute("value"))).toEqual([
      "builtin-a1",
      "builtin-a2",
      "custom-c1",
    ])
  })

  it("加载失败时静默吞掉（catch 空实现）", async () => {
    mocks.listCharacterAuras.mockRejectedValueOnce(new Error("load-fail"))
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(mocks.listCharacterAuras).toHaveBeenCalled()
    })
    expect(screen.getByText("还没有人物绑定角色灵魂")).toBeInTheDocument()
  })

  it("改绑成功：bindCharacterAura + 刷新 + bumpDataVersion + 成功消息", async () => {
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    const select = bindingSelect()
    fireEvent.change(select, { target: { value: "custom-c1" } })
    await waitFor(() => {
      expect(screen.getByText("已将「林冲」改绑到「自定义魂」")).toBeInTheDocument()
    })
    expect(mocks.bindCharacterAura).toHaveBeenCalledWith("/p/mybook", {
      characterName: "林冲",
      auraId: "custom-c1",
    })
    expect(mocks.state.bumpDataVersion).toHaveBeenCalled()
  })

  it("改绑到相同 auraId → 直接返回不调用 bind", async () => {
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    const select = bindingSelect()
    fireEvent.change(select, { target: { value: "builtin-a1" } })
    expect(mocks.bindCharacterAura).not.toHaveBeenCalled()
    expect(screen.queryByText(/已将「林冲」/)).not.toBeInTheDocument()
  })

  it("改绑空 auraId → 直接返回", async () => {
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    const select = bindingSelect()
    fireEvent.change(select, { target: { value: "" } })
    expect(mocks.bindCharacterAura).not.toHaveBeenCalled()
  })

  it("ISSUE-195.5: 项目变为 null 后立即清空过期绑定、列表与 selectedSoulId", async () => {
    mocks.state.selectedSoulId = "custom-c1"
    const { rerender } = render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    mocks.state.project = null
    rerender(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.queryByText("林冲")).not.toBeInTheDocument()
    })
    expect(screen.getByText("还没有人物绑定角色灵魂")).toBeInTheDocument()
    expect(mocks.state.selectedSoulId).toBeNull()
    expect(mocks.bindCharacterAura).not.toHaveBeenCalled()
    expect(mocks.unbindCharacterAura).not.toHaveBeenCalled()
  })

  it("改绑失败（Error）→ 错误消息", async () => {
    mocks.bindCharacterAura.mockRejectedValueOnce(new Error("bind-fail"))
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    fireEvent.change(bindingSelect(), { target: { value: "custom-c1" } })
    await waitFor(() => {
      expect(screen.getByText("bind-fail")).toBeInTheDocument()
    })
  })

  it("改绑失败（非 Error）→ 兜底错误消息", async () => {
    mocks.bindCharacterAura.mockRejectedValueOnce("raw-string")
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    fireEvent.change(bindingSelect(), { target: { value: "custom-c1" } })
    await waitFor(() => {
      expect(screen.getByText("修改角色灵魂绑定失败，请稍后重试")).toBeInTheDocument()
    })
  })

  it("取消绑定成功", async () => {
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("取消绑定"))
    await waitFor(() => {
      expect(screen.getByText("已取消「林冲」的人物绑定")).toBeInTheDocument()
    })
    expect(mocks.unbindCharacterAura).toHaveBeenCalledWith("/p/mybook", "林冲", "builtin-a1")
    expect(mocks.state.bumpDataVersion).toHaveBeenCalled()
  })

  it("取消绑定失败（Error）→ 错误消息", async () => {
    mocks.unbindCharacterAura.mockRejectedValueOnce(new Error("unbind-fail"))
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("取消绑定"))
    await waitFor(() => {
      expect(screen.getByText("unbind-fail")).toBeInTheDocument()
    })
  })

  it("取消绑定失败（非 Error）→ 兜底错误消息", async () => {
    mocks.unbindCharacterAura.mockRejectedValueOnce("raw-unbind")
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText("取消绑定"))
    await waitFor(() => {
      expect(screen.getByText("取消绑定失败，请稍后重试")).toBeInTheDocument()
    })
  })

  it("项目 tab：project-soul / de-ai-skill 选中态与点击", async () => {
    mocks.state.selectedSoulId = "project-soul"
    const { rerender } = render(<SoulSidebarPanel />)
    const projectBtn = screen.getByText("项目灵魂文档").closest("button") as HTMLElement
    expect(String(projectBtn.className)).toContain("qm-selected")
    fireEvent.click(screen.getByText("去AI味技能"))
    expect(mocks.state.selectedSoulId).toBe("de-ai-skill")
    rerender(<SoulSidebarPanel />)
    const deAiBtn = screen.getByText("去AI味技能").closest("button") as HTMLElement
    expect(String(deAiBtn.className)).toContain("qm-selected")

    // 回到 project tab 并点击 project-soul 条目（覆盖 onClick 与未选中态样式）
    fireEvent.click(screen.getByText("项目灵魂"))
    expect(mocks.state.selectedSoulTab).toBe("project")
    rerender(<SoulSidebarPanel />)
    fireEvent.click(projectBtn)
    expect(mocks.state.selectedSoulId).toBe("project-soul")
    rerender(<SoulSidebarPanel />)
    expect(String(projectBtn.className)).toContain("qm-selected")
  })

  it("切换 tab：人物灵魂 → 角色面板；builtIn/custom 分节", async () => {
    const { rerender } = render(<SoulSidebarPanel />)
    fireEvent.click(screen.getByText("角色灵魂"))
    expect(mocks.state.selectedSoulTab).toBe("character")
    rerender(<SoulSidebarPanel />)
    // 分节按钮存在（builtIn 为当前分节）
    const builtInBtn = screen
      .getAllByText("内置灵魂")
      .find((el) => el.tagName === "BUTTON") as HTMLElement
    expect(builtInBtn).toBeDefined()
    const customBtn = screen
      .getAllByText("自定义灵魂")
      .find((el) => el.tagName === "BUTTON") as HTMLElement
    fireEvent.click(customBtn)
    expect(mocks.state.selectedSoulSection).toBe("custom")
    rerender(<SoulSidebarPanel />)
    // 等待异步 aura 加载完成（custom-c1 仅在加载后可见）
    await waitFor(() => {
      expect(screen.getByText("自定义魂")).toBeInTheDocument()
    })
    // 无 category 的自定义 aura → fallback t("novel.soul.customSoul")
    expect(screen.getAllByText("自定义灵魂").length).toBe(2)
    expect(screen.getByText("+ 新建角色灵魂")).toBeInTheDocument()

    fireEvent.click(screen.getByText("+ 新建角色灵魂"))
    expect(mocks.state.selectedSoulId).toBe("new-custom-soul")

    // 切回 builtIn：有 category 显示真实分类，无 category 回退 t
    fireEvent.click(builtInBtn)
    rerender(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("历史帝王")).toBeInTheDocument()
    })
    expect(screen.getAllByText("内置灵魂").length).toBe(2)
  })

  it("custom 分节无自定义 aura → 空状态提示", async () => {
    mocks.state.selectedSoulTab = "character"
    mocks.state.selectedSoulSection = "custom"
    mocks.listCharacterAuras.mockResolvedValue(LOADED_AURAS.filter((a) => a.builtIn))
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("暂无自定义灵魂")).toBeInTheDocument()
    })
  })

  it("角色 aura 按钮点击 → setSelectedSoulId(aura.id) 并高亮", async () => {
    mocks.state.selectedSoulTab = "character"
    mocks.state.selectedSoulId = "builtin-a2"
    const { rerender } = render(<SoulSidebarPanel />)
    fireEvent.click(screen.getByText("秦始皇"))
    expect(mocks.state.selectedSoulId).toBe("builtin-a1")
    rerender(<SoulSidebarPanel />)
    const auraBtn = screen.getByText("秦始皇").closest("button") as HTMLElement
    expect(String(auraBtn.className)).toContain("qm-selected")
  })

  it("custom 灵魂超过 20 条分页：首页 20 条、翻页可见第 21 条、分节切换回第 1 页", async () => {
    const manyCustoms = Array.from({ length: 21 }, (_, i) => ({
      id: `custom-p${i + 1}`, builtIn: false, name: `分页魂${String(i + 1).padStart(2, "0")}`,
      sourceNote: "", corpus: "", styleDescription: "", behaviorRules: "", boundaries: "", notes: "",
    }))
    mocks.state.selectedSoulTab = "character"
    mocks.state.selectedSoulSection = "custom"
    mocks.listCharacterAuras.mockResolvedValue([...LOADED_AURAS.filter((a) => a.builtIn), ...manyCustoms])
    const { rerender } = render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("分页魂01")).toBeInTheDocument()
    })
    // 首页 20 条 + 分页控件出现，上一页禁用
    expect(screen.getByText("分页魂20")).toBeInTheDocument()
    expect(screen.queryByText("分页魂21")).not.toBeInTheDocument()
    expect(screen.getByTestId("pagination")).toBeInTheDocument()
    expect(screen.getByTestId("pagination-prev")).toBeDisabled()
    // 翻页 → 第 21 条可见，首页条目卸载
    fireEvent.click(screen.getByTestId("pagination-next"))
    await waitFor(() => {
      expect(screen.getByText("分页魂21")).toBeInTheDocument()
    })
    expect(screen.queryByText("分页魂01")).not.toBeInTheDocument()
    // 切回内置分节：2 条内置 → 分页控件自动隐藏
    const builtInBtn = screen.getAllByText("内置灵魂").find((el) => el.tagName === "BUTTON") as HTMLElement
    fireEvent.click(builtInBtn)
    rerender(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("秦始皇")).toBeInTheDocument()
    })
    expect(screen.queryByTestId("pagination")).not.toBeInTheDocument()
    // 切回 custom 分节 → 页码重置回第 1 页
    const customBtn = screen.getAllByText("自定义灵魂").find((el) => el.tagName === "BUTTON") as HTMLElement
    fireEvent.click(customBtn)
    rerender(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("分页魂01")).toBeInTheDocument()
    })
    expect(screen.queryByText("分页魂21")).not.toBeInTheDocument()
  })

  it("分页 onPrev：从第 2 页点上一页回到第 1 页（下界钳位 0）", async () => {
    const manyCustoms = Array.from({ length: 21 }, (_, i) => ({
      id: `custom-p${i + 1}`, builtIn: false, name: `分页魂${String(i + 1).padStart(2, "0")}`,
      sourceNote: "", corpus: "", styleDescription: "", behaviorRules: "", boundaries: "", notes: "",
    }))
    mocks.state.selectedSoulTab = "character"
    mocks.state.selectedSoulSection = "custom"
    mocks.listCharacterAuras.mockResolvedValue([...LOADED_AURAS.filter((a) => a.builtIn), ...manyCustoms])
    render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("分页魂01")).toBeInTheDocument()
    })
    // 先到第 2 页（第 1 页的 prev 是 disabled，React 不会派发点击）
    fireEvent.click(screen.getByTestId("pagination-next"))
    await waitFor(() => {
      expect(screen.getByText("分页魂21")).toBeInTheDocument()
    })
    expect(screen.getByTestId("pagination-next")).toBeDisabled()
    // 上一页 → 回到第 1 页，末页条目卸载，prev 再次禁用
    fireEvent.click(screen.getByTestId("pagination-prev"))
    await waitFor(() => {
      expect(screen.getByText("分页魂01")).toBeInTheDocument()
    })
    expect(screen.queryByText("分页魂21")).not.toBeInTheDocument()
    expect(screen.getByTestId("pagination-prev")).toBeDisabled()
  })

  it("切换项目：旧项目迟到的成功结果被 cancelled 守卫丢弃（then 守卫）", async () => {
    mocks.state.selectedSoulTab = "character"
    mocks.state.selectedSoulSection = "custom"
    const stale = deferred<CharacterAura[]>()
    mocks.listCharacterAuras.mockImplementationOnce(() => stale.promise)
    const { rerender } = render(<SoulSidebarPanel />)
    // 项目 A 的加载仍在途中 → 立即切换到项目 B（effect 依赖 project.path，会重跑）
    mocks.state.project = { id: "p2", name: "OtherBook", path: "/p/other" }
    rerender(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("自定义魂")).toBeInTheDocument()
    })
    expect(mocks.listCharacterAuras).toHaveBeenCalledTimes(2)
    // 旧项目的迟到成功结果：必须被丢弃，不得覆盖当前项目的列表
    await act(async () => {
      stale.resolve([
        {
          id: "custom-stale", builtIn: false, name: "旧项目魂",
          sourceNote: "", corpus: "", styleDescription: "", behaviorRules: "", boundaries: "", notes: "",
        },
      ])
    })
    expect(screen.queryByText("旧项目魂")).not.toBeInTheDocument()
    expect(screen.getByText("自定义魂")).toBeInTheDocument()
  })

  it("切换项目：旧项目迟到的加载失败被 cancelled 守卫吞掉（catch 守卫）", async () => {
    const stale = deferred<CharacterAura[]>()
    mocks.listCharacterAuras.mockImplementationOnce(() => stale.promise)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const { rerender } = render(<SoulSidebarPanel />)
    mocks.state.project = { id: "p2", name: "OtherBook", path: "/p/other" }
    rerender(<SoulSidebarPanel />)
    // 项目 B 正常加载完成（绑定列表可见）
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })
    errorSpy.mockClear()
    // 旧项目的迟到失败：cancelled 守卫直接吞掉，不得打成当前项目的错误
    await act(async () => {
      stale.reject(new Error("stale-load-fail"))
    })
    expect(errorSpy).not.toHaveBeenCalled()
    expect(screen.getByText("林冲")).toBeInTheDocument()
    errorSpy.mockRestore()
  })

  it("人物工作台 tab：切换 tab 并点击打开世界设定关系图谱", () => {
    const { rerender } = render(<SoulSidebarPanel />)
    fireEvent.click(screen.getByTestId("soul-tab-workstation"))
    expect(mocks.state.selectedSoulTab).toBe("workstation")
    rerender(<SoulSidebarPanel />)
    const card = screen.getByTestId("soul-workstation-sidebar-card")
    expect(card).toBeInTheDocument()
    fireEvent.click(within(card).getByRole("button"))
    expect(mocks.state.navigateWithReturn).toHaveBeenCalledWith("canonEditor", {
      worldLibraryTarget: { sectionId: "people-relations" },
    })
  })

  it("ISSUE-195.5: 切换项目时立即清空旧选中与绑定，并丢弃旧项目在途改绑/解绑的陈旧回调", async () => {
    mocks.state.selectedSoulId = "custom-c1"
    const { rerender } = render(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("林冲")).toBeInTheDocument()
    })

    // 发起项目 A 的改绑并挂起，在完成前切换到项目 B
    const pendingBind = deferred<CharacterAuraStore | undefined>()
    mocks.bindCharacterAura.mockImplementationOnce(() => pendingBind.promise)
    const pendingBLoad = deferred<CharacterAuraBinding[]>()
    mocks.getCharacterAuraBindings.mockImplementationOnce(() => pendingBLoad.promise)

    fireEvent.change(bindingSelect(), { target: { value: "custom-c1" } })

    mocks.state.project = { id: "p2", name: "BookB", path: "/p/book-b" }
    rerender(<SoulSidebarPanel />)

    // 在项目 B 数据到达前，旧项目 A 的绑定与选中必须已立刻清空
    expect(mocks.state.selectedSoulId).toBeNull()
    expect(screen.queryByText("林冲")).not.toBeInTheDocument()

    // 项目 B 加载完成
    await act(async () => {
      pendingBLoad.resolve([{ characterName: "武松", auraId: "builtin-a2" }])
    })
    await waitFor(() => {
      expect(screen.getByText("武松")).toBeInTheDocument()
    })

    // 旧项目 A 挂起的改绑此时返回：不得 bumpDataVersion、不得弹旧消息或覆盖项目 B 绑定
    mocks.state.bumpDataVersion.mockClear()
    await act(async () => {
      pendingBind.resolve(undefined)
    })
    expect(mocks.state.bumpDataVersion).not.toHaveBeenCalled()
    expect(screen.queryByText(/已将「林冲」/)).not.toBeInTheDocument()
    expect(screen.getByText("武松")).toBeInTheDocument()

    // 再测旧项目解绑失败迟到：同样不得把错误消息串写到新项目
    const pendingUnbind = deferred<CharacterAuraStore | undefined>()
    mocks.unbindCharacterAura.mockImplementationOnce(() => pendingUnbind.promise)
    fireEvent.click(screen.getByText("取消绑定"))

    mocks.state.project = { id: "p3", name: "BookC", path: "/p/book-c" }
    mocks.getCharacterAuraBindings.mockResolvedValueOnce([])
    rerender(<SoulSidebarPanel />)
    await waitFor(() => {
      expect(screen.getByText("还没有人物绑定角色灵魂")).toBeInTheDocument()
    })
    await act(async () => {
      pendingUnbind.reject(new Error("stale-unbind-err"))
    })
    expect(screen.queryByText("stale-unbind-err")).not.toBeInTheDocument()
  })
})
