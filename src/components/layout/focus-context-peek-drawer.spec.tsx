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

const loadSettingProjectionMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/novel/control-plane", () => ({
  loadSettingProjection: loadSettingProjectionMock,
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
})
