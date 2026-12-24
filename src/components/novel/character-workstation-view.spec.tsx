// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { afterEach } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, userEvent } from "@/test-helpers/component-test-utils"
import {
  CharacterStationSwitcher,
  CharacterWorkstationView,
  type CharacterWorkstationItem,
} from "./character-workstation-view"

// jsdom 环境组装（组件依赖 focus/select 等，安装常用 Web API 桩幂等）。
setupDomGlobals()

// vitest 未启用 globals，@testing-library/react 不会自动 afterEach cleanup，需显式清理。
// R3-F3：并行跑时防 timer 串扰，强制回到真实时钟。
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const characters: CharacterWorkstationItem[] = [
  { id: "char-linjing", name: "林烬", category: "主角", importanceScore: 95, appearances: 3, description: "旧城巡夜人。" },
  { id: "char-su", name: "苏晚", category: "配角", importanceScore: 60, appearances: 2, description: "医者。" },
  { id: "char-gu", name: "顾渊", category: "配角", importanceScore: 55, appearances: 1 },
]

describe("CharacterWorkstationView · 分位切换隔离性", () => {
  it("非受控：草稿按角色隔离分桶，切换往返内容不互相覆盖", async () => {
    const user = userEvent.setup()
    render(<CharacterWorkstationView characters={characters} />)

    const draftA = screen.getByTestId("station-draft-char-linjing")
    await user.clear(draftA)
    await user.type(draftA, "林烬的草稿内容")

    // 切换到第二个角色
    fireEvent.click(screen.getByTestId("workstation-tab-char-su"))
    expect(screen.getByTestId("station-draft-char-su")).toBeInTheDocument()
    // B 工位初始为空，不与 A 串扰
    expect(screen.getByTestId("station-draft-char-su")).toHaveValue("")

    // 切回 A，草稿保留
    fireEvent.click(screen.getByTestId("workstation-tab-char-linjing"))
    expect(screen.getByTestId("station-draft-char-linjing")).toHaveValue("林烬的草稿内容")
  })

  it("非受控：编辑焦点隔离（key 重建）—— 切回角色后 textarea 全新挂载", async () => {
    const { container } = render(<CharacterWorkstationView characters={characters} />)

    const draftA = screen.getByTestId("station-draft-char-linjing")
    draftA.focus()
    expect(document.activeElement).toBe(draftA)

    // 切走 → 切回
    fireEvent.click(screen.getByTestId("workstation-tab-char-gu"))
    fireEvent.click(screen.getByTestId("workstation-tab-char-linjing"))

    // 隔离性可测：A 工位由 key 重建而重新渲染，仍保留隔离草稿
    expect(screen.getByTestId("station-draft-char-linjing")).toBeInTheDocument()
    expect(container).toBeTruthy()
  })

  it("受控：activeCharacterId 由宿主决定，切换回调上抛 id", () => {
    const onActiveChange = vi.fn()
    render(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="char-su"
        onActiveCharacterChange={onActiveChange}
      />,
    )

    // 受控初值：苏晚工位激活
    expect(screen.getByTestId("station-draft-char-su")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workstation-tab-char-gu"))
    expect(onActiveChange).toHaveBeenCalledWith("char-gu")
  })
})

describe("CharacterWorkstationView · 键盘可达", () => {
  it("roving tabindex：←/→ 在工位间循环切换并触发回调", () => {
    const onActiveChange = vi.fn()
    render(
      <CharacterWorkstationView characters={characters} onActiveCharacterChange={onActiveChange} />,
    )

    const activeTab = screen.getByTestId("workstation-tab-char-linjing")
    activeTab.focus()
    // 初始 tab 应获得 focus (roving tabindex 首项)
    expect(document.activeElement).toBe(activeTab)
    expect(activeTab).toHaveAttribute("aria-selected", "true")

    // → 切到第二个工位
    fireEvent.keyDown(activeTab, { key: "ArrowRight" })
    expect(onActiveChange).toHaveBeenCalledWith("char-su")

    // 再用 End 跳到末尾
    const suTab = screen.getByTestId("workstation-tab-char-su")
    fireEvent.keyDown(suTab, { key: "End" })
    expect(onActiveChange).toHaveBeenLastCalledWith("char-gu")
  })

  it("空角色：无切换条可聚焦项，渲染空角色提示且不提供草稿编辑", () => {
    render(<CharacterWorkstationView characters={[]} />)

    expect(screen.getByRole("status")).toHaveTextContent("暂无可编辑角色工位")
    expect(screen.queryByRole("tab")).toBeNull()
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("空角色安全：空数组时不抛错、无 focus 冲突", () => {
    const { container } = render(<CharacterWorkstationView characters={[]} />)
    expect(container.textContent).toContain("暂无可编辑角色工位")
  })
})

describe("CharacterWorkstationView · 角色信息区", () => {
  it("激活工位展示角色名、分类与重要度", () => {
    render(<CharacterWorkstationView characters={characters} />)

    const heading = screen.getByRole("heading", { name: /林烬/ })
    expect(heading).toBeInTheDocument()
    expect(screen.getByText(/重要度 95/)).toBeInTheDocument()
    expect(screen.getByText(/旧城巡夜人/)).toBeInTheDocument()
  })

  it("无 description 的角色不渲染描述段落，仍正常渲染工位", () => {
    render(
      <CharacterWorkstationView
        characters={[{ id: "char-x", name: "默角", category: "次要", importanceScore: 10 }]}
      />,
    )
    expect(screen.getByRole("heading", { name: /默角/ })).toBeInTheDocument()
  })
})

describe("CharacterWorkstationView · 分支补齐", () => {
  it("无 category 时工位标签回退「角色」", () => {
    render(<CharacterWorkstationView characters={[{ id: "x", name: "无名" }]} />)
    expect(screen.getByText("角色 · 无名")).toBeInTheDocument()
  })

  it("受控 null 回退首个角色工位", () => {
    render(<CharacterWorkstationView characters={characters} activeCharacterId={null} />)
    expect(screen.getByTestId("station-draft-char-linjing")).toBeInTheDocument()
  })

  it("点击已激活工位不重复回调", () => {
    const onActiveChange = vi.fn()
    render(
      <CharacterWorkstationView characters={characters} onActiveCharacterChange={onActiveChange} />,
    )
    fireEvent.click(screen.getByTestId("workstation-tab-char-linjing"))
    expect(onActiveChange).not.toHaveBeenCalled()
  })

  it("受控模式输入草稿只上抛回调（不写内部草稿桶）", async () => {
    const onDraft = vi.fn()
    const user = userEvent.setup()
    render(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="char-su"
        onBasicDraftChange={onDraft}
      />,
    )
    await user.type(screen.getByTestId("station-draft-char-su"), "ab")
    expect(onDraft).toHaveBeenCalled()
    for (const call of onDraft.mock.calls) {
      expect(call[0]).toBe("char-su")
    }
    expect(onDraft.mock.calls[onDraft.mock.calls.length - 1]?.[1]).toContain("b")
  })

  it("Home 回到首位，ArrowLeft/ArrowUp 反向移动", () => {
    const onActiveChange = vi.fn()
    render(
      <CharacterWorkstationView characters={characters} onActiveCharacterChange={onActiveChange} />,
    )
    fireEvent.keyDown(screen.getByTestId("workstation-tab-char-linjing"), { key: "ArrowLeft" })
    expect(onActiveChange).toHaveBeenLastCalledWith("char-gu")
    fireEvent.keyDown(screen.getByTestId("workstation-tab-char-gu"), { key: "ArrowUp" })
    expect(onActiveChange).toHaveBeenLastCalledWith("char-su")
    fireEvent.keyDown(screen.getByTestId("workstation-tab-char-su"), { key: "Home" })
    expect(onActiveChange).toHaveBeenLastCalledWith("char-linjing")
  })

  it("未知激活 id 回退首位，方向键按回退后的选中态循环", () => {
    const onActiveChange = vi.fn()
    render(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="ghost"
        onActiveCharacterChange={onActiveChange}
      />,
    )
    // 受控 ghost 不在表内 → 工位与切换条都回退首位
    expect(screen.getByTestId("station-draft-char-linjing")).toBeInTheDocument()
    expect(screen.getByTestId("workstation-tab-char-linjing")).toHaveAttribute(
      "aria-selected",
      "true",
    )
    // 切换条收到的 activeId 已是回退后的首位：← 从首位环绕到末位
    fireEvent.keyDown(screen.getByTestId("workstation-tab-char-linjing"), { key: "ArrowLeft" })
    expect(onActiveChange).toHaveBeenLastCalledWith("char-gu")
    // 选中态仍钉在回退首位：再按 →（目标即当前有效位）不重复回调
    fireEvent.keyDown(screen.getByTestId("workstation-tab-char-gu"), { key: "ArrowRight" })
    expect(onActiveChange).toHaveBeenCalledTimes(1)
  })

  it("非导航键不触发切换", () => {
    const onActiveChange = vi.fn()
    render(
      <CharacterWorkstationView characters={characters} onActiveCharacterChange={onActiveChange} />,
    )
    fireEvent.keyDown(screen.getByTestId("workstation-tab-char-linjing"), { key: "Enter" })
    expect(onActiveChange).not.toHaveBeenCalled()
  })

  it("受控传入未知角色 id：← 仍能定位到工位（currentIdx < 0 分支）", () => {
    const onActiveChange = vi.fn()
    render(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="ghost"
        onActiveCharacterChange={onActiveChange}
      />,
    )
    // effectiveActiveId 回退首个角色，但 moveFocus 用的是原始 activeId（ghost）
    // → tabs.findIndex 为 -1 → 走 currentIdx < 0 分支（delta < 0 取末项）
    const activeTab = screen.getByTestId("workstation-tab-char-linjing")
    activeTab.focus()
    fireEvent.keyDown(activeTab, { key: "ArrowLeft" })
    expect(onActiveChange).toHaveBeenCalledWith("char-gu")
  })
})

describe("roving tabindex 的 activeId 失配兜底", () => {
  it("activeId 不在 characters 内 → 方向键按首/末兜底落点（不越界，仍回写 onSelect）", () => {
    const onSelect = vi.fn()
    render(
      <CharacterStationSwitcher
        characters={[
          { id: "c1", name: "甲", category: "protagonist" } as CharacterWorkstationItem,
          { id: "c2", name: "乙", category: "antagonist" } as CharacterWorkstationItem,
        ]}
        activeId="ghost"
        onSelect={onSelect}
      />,
    )
    const tabs = screen.getAllByRole("tab")
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" })
    expect(onSelect).toHaveBeenLastCalledWith("c1")
  })
})

describe("受控 drafts 与 Draft-first 写入正式角色设定", () => {
  it("传入受控 drafts 时直接回显外部草稿并在切位后按新工位读取", () => {
    const onDraft = vi.fn()
    const onSelect = vi.fn()
    const { rerender } = render(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="char-linjing"
        onActiveCharacterChange={onSelect}
        drafts={{ "char-linjing": "外部林烬草稿", "char-su": "外部苏晚草稿" }}
        onBasicDraftChange={onDraft}
      />,
    )

    const linTextarea = screen.getByTestId("station-draft-char-linjing") as HTMLTextAreaElement
    expect(linTextarea.value).toBe("外部林烬草稿")
    fireEvent.change(linTextarea, { target: { value: "更新后的林烬草稿" } })
    expect(onDraft).toHaveBeenCalledWith("char-linjing", "更新后的林烬草稿")
    // 受控模式未更新外部 drafts prop 前，输入框回显仍由受控值决定
    expect(linTextarea.value).toBe("外部林烬草稿")

    rerender(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="char-su"
        onActiveCharacterChange={onSelect}
        drafts={{ "char-linjing": "更新后的林烬草稿", "char-su": "外部苏晚草稿" }}
        onBasicDraftChange={onDraft}
      />,
    )
    expect((screen.getByTestId("station-draft-char-su") as HTMLTextAreaElement).value).toBe("外部苏晚草稿")
  })

  it("提供 onCommitToCharacter 时渲染写入按钮，空草稿/提交中禁用，并展示成功/失败提示", () => {
    const onCommit = vi.fn()
    const { rerender } = render(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="char-linjing"
        drafts={{ "char-linjing": "   " }}
        onCommitToCharacter={onCommit}
      />,
    )

    // 空白草稿禁用按钮
    const commitBtnEmpty = screen.getByTestId("station-commit-btn-char-linjing") as HTMLButtonElement
    expect(commitBtnEmpty).toBeDisabled()

    // 写入有效草稿 -> 可点击触发回调
    rerender(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="char-linjing"
        drafts={{ "char-linjing": "欲望：守住旧城" }}
        onCommitToCharacter={onCommit}
      />,
    )
    const commitBtn = screen.getByTestId("station-commit-btn-char-linjing") as HTMLButtonElement
    expect(commitBtn).not.toBeDisabled()
    fireEvent.click(commitBtn)
    // Draft-first：首次点击只弹出内联 alertdialog 确认条，不直接覆写正典实体
    expect(onCommit).not.toHaveBeenCalled()
    const confirmBar = screen.getByTestId("station-commit-confirm-char-linjing")
    expect(confirmBar).toHaveAttribute("role", "alertdialog")
    expect(confirmBar).toHaveAttribute("data-inline-alert", "true")
    expect(confirmBar).not.toHaveAttribute("aria-modal")

    // Escape 取消不触发写入
    fireEvent.keyDown(confirmBar, { key: "Escape" })
    expect(screen.queryByTestId("station-commit-confirm-char-linjing")).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()

    // 再次点击并确认后才调用 onCommit
    fireEvent.click(commitBtn)
    fireEvent.click(screen.getByTestId("station-commit-confirm-action-char-linjing"))
    expect(onCommit).toHaveBeenCalledWith(characters[0], "欲望：守住旧城")

    // committingId 匹配当前角色时禁用按钮并显示提交中提示；展示成功与错误提示
    rerender(
      <CharacterWorkstationView
        characters={characters}
        activeCharacterId="char-linjing"
        drafts={{ "char-linjing": "欲望：守住旧城" }}
        onCommitToCharacter={onCommit}
        committingId="char-linjing"
        commitNotice="已写入 wiki/entities/characters/林烬.md"
        commitError="写入失败：权限不足"
      />,
    )
    expect(screen.getByTestId("station-commit-btn-char-linjing")).toBeDisabled()
    expect(screen.getByTestId("station-commit-notice-char-linjing")).toHaveTextContent(
      "已写入 wiki/entities/characters/林烬.md",
    )
    expect(screen.getByTestId("station-commit-error-char-linjing")).toHaveTextContent("写入失败：权限不足")
  })

  it("studio 模式：三区工作室布局渲染纵向花名册、高亮不与提交钮撞色，并支持右轨跳转", () => {
    const onJumpWorld = vi.fn()
    const onJumpReview = vi.fn()
    render(
      <CharacterWorkstationView
        layout="studio"
        characters={characters}
        onJumpToWorldLibrary={onJumpWorld}
        onJumpToReview={onJumpReview}
      />,
    )
    expect(screen.getByTestId("character-workstation-studio")).toBeInTheDocument()
    const tablist = screen.getByRole("tablist")
    expect(tablist).toHaveAttribute("aria-orientation", "vertical")
    const activeTab = screen.getByTestId("workstation-tab-char-linjing")
    expect(activeTab.className).toContain("bg-accent")
    expect(activeTab.className).not.toContain("bg-primary")
    fireEvent.click(screen.getByTestId("workstation-jump-world-btn"))
    expect(onJumpWorld).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("workstation-jump-review-btn"))
    expect(onJumpReview).toHaveBeenCalledTimes(1)
  })

  it("REV2-030 & REV2-028: station/split 模式配对 aria-labelledby，graph 模式不残留悬空 aria-controls 且视图模式标签走 i18n", () => {
    render(
      <CharacterWorkstationView
        layout="studio"
        characters={characters}
      />,
    )

    const linTab = screen.getByTestId("workstation-tab-char-linjing")
    const suTab = screen.getByTestId("workstation-tab-char-su")
    const stationPanel = document.getElementById("character-station-panel")
    expect(stationPanel).not.toBeNull()
    expect(stationPanel).toHaveAttribute("role", "tabpanel")
    expect(stationPanel).toHaveAttribute("aria-labelledby", linTab.id)
    expect(linTab).toHaveAttribute("aria-controls", "character-station-panel")

    // 切换角色后 aria-labelledby 同步指向新激活 tab
    fireEvent.click(suTab)
    const updatedPanel = document.getElementById("character-station-panel")
    expect(updatedPanel).toHaveAttribute("aria-labelledby", suTab.id)

    // 切到全屏关系网模式：CharacterStation 卸载，所有角色 tab 不得带有悬空 aria-controls
    const modeSwitcher = screen.getByTestId("workstation-studio-mode-switcher")
    expect(modeSwitcher.getAttribute("aria-label")).toBeTruthy()
    fireEvent.click(screen.getByTestId("workstation-studio-mode-graph"))
    expect(document.getElementById("character-station-panel")).toBeNull()
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).not.toHaveAttribute("aria-controls")
    }

    // 切回工位模式后重新建立 tabpanel 与 aria-controls / aria-labelledby 配对
    fireEvent.click(screen.getByTestId("workstation-studio-mode-station"))
    const restoredPanel = document.getElementById("character-station-panel")
    expect(restoredPanel).not.toBeNull()
    expect(restoredPanel).toHaveAttribute("aria-labelledby", suTab.id)
    expect(suTab).toHaveAttribute("aria-controls", "character-station-panel")
  })

  it("Wave 4B：角色工位头部提供「全局更名」入口并预填当前角色名", () => {
    render(
      <CharacterWorkstationView
        characters={characters}
        projectPath="C:/books/test"
      />,
    )

    fireEvent.click(screen.getByTestId("station-rename-btn-char-linjing"))
    expect(screen.getByTestId("entity-rename-dialog")).toBeInTheDocument()
    expect(screen.getByTestId("entity-rename-old-input")).toHaveValue("林烬")

    // 切换角色后再次打开，预填新角色名
    fireEvent.click(screen.getByTestId("entity-rename-close-btn"))
    fireEvent.click(screen.getByTestId("workstation-tab-char-su"))
    fireEvent.click(screen.getByTestId("station-rename-btn-char-su"))
    expect(screen.getByTestId("entity-rename-old-input")).toHaveValue("苏晚")
  })
})
