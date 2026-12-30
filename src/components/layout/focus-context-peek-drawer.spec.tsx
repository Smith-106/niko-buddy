// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import type { ContextPack } from "@/lib/novel/context"
import { useChatStore } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { registerNovelHostPortsFromStores } from "@/stores/register-novel-host"
import { resetProjectStores } from "@/lib/reset-project-state"
import { FocusContextPeekDrawer } from "./focus-context-peek-drawer"
import { WritingWorkspace } from "./writing-workspace"

const loadSettingProjectionMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/novel/control-plane", () => ({
  loadSettingProjection: loadSettingProjectionMock,
}))

vi.mock("./preview-panel", () => ({
  PreviewPanel: () => <div data-testid="preview-panel">preview</div>,
}))

vi.mock("@/components/chat/chat-panel", () => ({
  ChatPanel: () => <div data-testid="chat-panel">chat</div>,
}))

vi.mock("@/commands/exemplar", () => ({
  loadStyleExemplarsViaRust: vi.fn().mockResolvedValue([]),
  markStyleExemplarViaRust: vi.fn().mockResolvedValue({ exemplarId: "ex-1" }),
  deleteStyleExemplarViaRust: vi.fn().mockResolvedValue(undefined),
}))

function makeSamplePack(): ContextPack {
  return {
    task: "write chapter 4",
    chapterGoal: "揭开旧案线索",
    outline: "",
    recentChapterContents: [],
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: "沈舟：警惕",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "",
    timeline: "第三夜",
    relatedSettings: "旧档案库",
    canonRules: "正典规则",
    writingStyle: "克制冷峻",
    searchResults: "旧案记录",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
    gaps: [],
    styleExemplars: [],
    activeEntities: [],
    sourceTimingsMs: {},
  } as unknown as ContextPack
}

beforeEach(() => {
  loadSettingProjectionMock.mockReset()
  useChatStore.setState({ lastContextPack: null })
  useWikiStore.setState({
    activeView: "wiki",
    focusMode: true,
    selectedFile: "/proj/wiki/chapters/chapter-004.md",
    selectedSoulTab: "project",
    returnContext: null,
  })
})

afterEach(() => {
  cleanup()
})

describe("FocusContextPeekDrawer", () => {
  it("读取 useChatStore.lastContextPack 并复用 ContextPackReplayPanel 展示", () => {
    useChatStore.setState({ lastContextPack: makeSamplePack() })
    render(<FocusContextPeekDrawer open={true} onClose={vi.fn()} projectPath="/proj" />)

    expect(screen.getByTestId("focus-context-peek-drawer")).toBeInTheDocument()
    expect(screen.getByTestId("context-pack-replay-panel")).toBeInTheDocument()
    expect(screen.getByTestId("gate-consistency")).toHaveTextContent("PASS")
  })

  it("切换到角色速览后加载只读投影并支持深链跳往角色工作室", async () => {
    loadSettingProjectionMock.mockResolvedValue({
      cast: [
        {
          name: "沈舟",
          location: "旧档案库",
          status: "重伤未愈",
          lastChapter: 4,
          isAlive: true,
          relationCount: 1,
        },
      ],
      edges: [{ from: "沈舟", to: "林晚秋", description: "搭档", lastChapter: 4 }],
      charactersWithoutRelations: 0,
    })
    const onClose = vi.fn()
    render(<FocusContextPeekDrawer open={true} onClose={onClose} projectPath="/proj" />)

    fireEvent.click(screen.getByTestId("focus-peek-tab-characters"))
    await waitFor(() => expect(screen.getByTestId("character-peek-card-沈舟")).toBeInTheDocument())
    expect(screen.getByTestId("character-peek-card-沈舟").textContent).toContain("旧档案库")

    fireEvent.click(screen.getByTestId("focus-peek-open-workstation"))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(useWikiStore.getState().focusMode).toBe(false)
    expect(useWikiStore.getState().activeView).toBe("soul")
    expect(useWikiStore.getState().selectedSoulTab).toBe("workstation")
    expect(useWikiStore.getState().returnContext?.view).toBe("wiki")
  })

  it("按 Escape 关闭速览抽屉", () => {
    const onClose = vi.fn()
    render(<FocusContextPeekDrawer open={true} onClose={onClose} projectPath="/proj" />)
    fireEvent.keyDown(window, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("REV2-030: tablist 具备 aria-label、roving tabIndex、配对 tabpanel 与键盘导航", async () => {
    loadSettingProjectionMock.mockResolvedValue({
      cast: [],
      edges: [],
      charactersWithoutRelations: 0,
    })
    render(<FocusContextPeekDrawer open={true} onClose={vi.fn()} projectPath="/proj" />)

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-label")).toBeTruthy()
    expect(tablist).toHaveAttribute("aria-orientation", "horizontal")

    const contextTab = screen.getByTestId("focus-peek-tab-context")
    const charsTab = screen.getByTestId("focus-peek-tab-characters")
    const linksTab = screen.getByTestId("focus-peek-tab-links")
    const panel = screen.getByRole("tabpanel")

    expect(contextTab).toHaveAttribute("aria-selected", "true")
    expect(contextTab).toHaveAttribute("tabindex", "0")
    expect(contextTab).toHaveAttribute("aria-controls", panel.id)
    expect(panel).toHaveAttribute("aria-labelledby", contextTab.id)
    expect(charsTab).toHaveAttribute("tabindex", "-1")
    expect(charsTab).not.toHaveAttribute("aria-controls")
    expect(linksTab).not.toHaveAttribute("aria-controls")

    // ArrowRight -> characters
    fireEvent.keyDown(contextTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(charsTab)
    expect(charsTab).toHaveAttribute("aria-selected", "true")
    expect(charsTab).toHaveAttribute("tabindex", "0")
    const charsPanel = screen.getByRole("tabpanel")
    expect(charsTab).toHaveAttribute("aria-controls", charsPanel.id)
    expect(charsPanel).toHaveAttribute("aria-labelledby", charsTab.id)
    await waitFor(() => expect(loadSettingProjectionMock).toHaveBeenCalledTimes(1))

    // End -> links
    fireEvent.keyDown(charsTab, { key: "End" })
    expect(document.activeElement).toBe(linksTab)
    expect(linksTab).toHaveAttribute("aria-selected", "true")
    const linksPanel = screen.getByRole("tabpanel")
    expect(linksTab).toHaveAttribute("aria-controls", linksPanel.id)
    expect(linksPanel).toHaveAttribute("aria-labelledby", linksTab.id)

    // Home -> context
    fireEvent.keyDown(linksTab, { key: "Home" })
    expect(document.activeElement).toBe(contextTab)
    expect(contextTab).toHaveAttribute("aria-selected", "true")

    // ArrowLeft 环绕 -> links
    fireEvent.keyDown(contextTab, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(linksTab)
    expect(linksTab).toHaveAttribute("aria-selected", "true")
  })

  it("跨项目重置清空 lastContextPack，切换项目同步清空 returnContext 与 worldLibraryTarget", () => {
    registerNovelHostPortsFromStores()
    useChatStore.setState({ lastContextPack: makeSamplePack() })
    resetProjectStores()
    expect(useChatStore.getState().lastContextPack).toBeNull()

    useWikiStore.setState({
      project: { name: "Book A", path: "/book-a" } as never,
      returnContext: { view: "wiki", filePath: "/book-a/wiki/chapters/ch1.md" },
      worldLibraryTarget: { sectionId: "validation" },
    })
    useWikiStore.getState().setProject({ name: "Book B", path: "/book-b" } as never)
    expect(useWikiStore.getState().returnContext).toBeNull()
    expect(useWikiStore.getState().worldLibraryTarget).toBeNull()
  })

  it("#196.14: 非专注模式也可打开实时上下文抽屉并支持正文右键标记范例", async () => {
    useWikiStore.setState({
      activeView: "wiki",
      focusMode: false,
      project: { name: "Demo", path: "/proj" } as never,
      selectedFile: "/proj/wiki/chapters/chapter-004.md",
      fileTree: [],
    })
    render(<WritingWorkspace />)

    // 非专注模式工具条可见并可点击打开 FocusContextPeekDrawer
    const toggleBtn = screen.getByTestId("focus-context-peek-toggle")
    expect(screen.queryByTestId("focus-context-peek-drawer")).toBeNull()
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId("focus-context-peek-drawer")).toBeInTheDocument()

    // 关闭后通过快捷键 Ctrl+Shift+B 在非专注态再次打开
    fireEvent.click(screen.getByTestId("focus-peek-close"))
    expect(screen.queryByTestId("focus-context-peek-drawer")).toBeNull()
    fireEvent.keyDown(window, { key: "B", ctrlKey: true, shiftKey: true })
    expect(screen.getByTestId("focus-context-peek-drawer")).toBeInTheDocument()

    // 选中正文文本后右键弹出上下文菜单，点击挂载 ExemplarMarkDialog
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "他推开斑驳木门，雨声扑面而来。",
    } as Selection)
    try {
      fireEvent.contextMenu(screen.getByTestId("preview-panel"))
      expect(screen.getByTestId("workspace-editor-context-menu")).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("workspace-context-mark-exemplar"))
      await waitFor(() => {
        expect(screen.getByText("他推开斑驳木门，雨声扑面而来。")).toBeInTheDocument()
      })
    } finally {
      selSpy.mockRestore()
    }
  })
})
