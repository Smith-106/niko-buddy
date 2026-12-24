// @vitest-environment jsdom
//
// ChapterToolbarHeader（preview-chapter-toolbar.tsx）—— 紧凑工具条「更多」菜单的
// 批量消AI / 解包大纲两项行为补测（覆盖率战役第十三批 statements）。
//
// 这两项此前只有 preview-panel 全量渲染路径，紧凑+菜单展开且 hasProject 的组合
// 从未被触发，故其 onClick 体（onCloseMoreMenu + 动作回调）与 batchRunning 文案
// 分支、hasProject 假支均无覆盖。这里以纯展示组件的 props 直驱，断言「点击 =
// 关菜单 + 派发动作」这一可观察顺序契约。

import { describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import { createRef } from "react"
import { afterEach } from "vitest"
import { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { useWikiStore } from "@/stores/wiki-store"
import { ChapterToolbarHeader, type ChapterToolbarHeaderProps } from "./preview-chapter-toolbar"

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/components/inspector/inspector-panel", () => ({
  InspectorPanel: () => null,
}))

afterEach(() => cleanup())

function makeProps(overrides: Partial<ChapterToolbarHeaderProps> = {}): ChapterToolbarHeaderProps {
  return {
    toolbarRef: createRef<HTMLDivElement>(),
    titleMeasureRef: createRef<HTMLSpanElement>(),
    chapterHeader: buildChapterEditorHeader("# 第一章\n\n正文内容"),
    chapterTitleDraft: "第一章",
    chapterDisplayTitle: "第一章",
    chapterTitleMeasureText: "第一章",
    chapterTitleWidthPx: 120,
    chapterToolbarCompact: false,
    chapterMeta: null,
    hasChapterToolbarActions: true,
    chapterToolbarMoreOpen: false,
    onToggleMoreOpen: vi.fn(),
    onCloseMoreMenu: vi.fn(),
    chatExpanded: false,
    onToggleChat: vi.fn(),
    deAiProcessing: false,
    onDeAiProcess: vi.fn(),
    hasProject: true,
    batchRunning: false,
    onDeAiBatchStart: vi.fn(),
    canIngestOutline: true,
    onIngestOutline: vi.fn(),
    isOutlineIngesting: false,
    outlineIngested: false,
    onOpenUnpackOutline: vi.fn(),
    outlineSnapshotNumber: null,
    onShowOutlineSnapshot: vi.fn(),
    canSaveAsFinal: false,
    alreadyFinal: false,
    onSaveAsFinal: vi.fn(),
    onReingest: vi.fn(),
    isFinalChapterSaving: false,
    canFormatWriting: false,
    onFormatWriting: vi.fn(),
    canViewSnapshot: false,
    onShowSnapshot: vi.fn(),
    novelMode: false,
    onShowCognition: vi.fn(),
    onShowPersona: vi.fn(),
    onClosePreview: vi.fn(),
    onTitleFocus: vi.fn(),
    onTitleChange: vi.fn(),
    onTitleCommit: vi.fn(),
    onTitleCancel: vi.fn(),
    visibleSaveStatus: "",
    selectionActionPending: false,
    onCancelSelectionAction: vi.fn(),
    showInspector: false,
    inspectorProjectPath: "",
    inspectorChapterId: "",
    inspectorRefreshKey: "",
    ...overrides,
  }
}

function compactMenuProps(overrides: Partial<ChapterToolbarHeaderProps> = {}) {
  return makeProps({
    chapterToolbarCompact: true,
    chapterToolbarMoreOpen: true,
    ...overrides,
  })
}

function findMenuButtonByLabel(label: string): HTMLButtonElement {
  const button = screen
    .getAllByRole("button")
    .find((candidate) => candidate.getAttribute("aria-label") === label)
  if (!button) throw new Error(`menu button not found: ${label}`)
  return button as HTMLButtonElement
}

describe("ChapterToolbarHeader — 紧凑「更多」菜单", () => {
  it("点击批量消AI → 先关菜单再派发批量动作", () => {
    const props = compactMenuProps()
    render(<ChapterToolbarHeader {...props} />)

    fireEvent.click(findMenuButtonByLabel("preview.deAiBatch"))

    expect(props.onCloseMoreMenu).toHaveBeenCalledTimes(1)
    expect(props.onDeAiBatchStart).toHaveBeenCalledTimes(1)
  })

  it("点击解包大纲 → 先关菜单再派发解包动作", () => {
    const props = compactMenuProps()
    render(<ChapterToolbarHeader {...props} />)

    fireEvent.click(screen.getByText("preview.unpackOutline"))

    expect(props.onCloseMoreMenu).toHaveBeenCalledTimes(1)
    expect(props.onOpenUnpackOutline).toHaveBeenCalledTimes(1)
  })

  it("批量运行中：菜单项换成运行中文案并被禁用", () => {
    const props = compactMenuProps({ batchRunning: true })
    render(<ChapterToolbarHeader {...props} />)

    const button = findMenuButtonByLabel("preview.deAiBatchRunning")
    expect(button).toBeDisabled()
    expect(button.textContent).toBe("preview.deAiBatchRunning")

    fireEvent.click(button)
    // 禁用态点击不派发（不重复起跑）
    expect(props.onDeAiBatchStart).not.toHaveBeenCalled()
  })

  it("无项目：菜单不渲染批量消AI项，但其余项仍在", () => {
    const props = compactMenuProps({ hasProject: false })
    render(<ChapterToolbarHeader {...props} />)

    expect(screen.queryByText("preview.deAiBatch")).toBeNull()
    expect(screen.queryByText("preview.deAiBatchRunning")).toBeNull()
    expect(screen.getByText("preview.unpackOutline")).toBeInTheDocument()
  })
})

describe("ChapterToolbarHeader — 保存前审稿阻断横幅（BLOCKING-8）", () => {
  afterEach(() => {
    useWikiStore.setState({ finalChapterSave: null, selectedFile: null, activeView: "wiki" })
  })

  it("当前文件处于 blocked_by_review 时渲染 alert 横幅与直达按钮，且不重复渲染 visibleSaveStatus", () => {
    useWikiStore.setState({
      selectedFile: "C:/proj/wiki/chapters/chapter-001.md",
      finalChapterSave: {
        projectPath: "C:/proj",
        filePath: "C:\\proj\\wiki\\chapters\\chapter-001.md",
        saving: false,
        phase: "blocked_by_review",
      },
      activeView: "wiki",
    })
    const props = makeProps({ visibleSaveStatus: "阻断状态文案-唯一出现" })
    render(<ChapterToolbarHeader {...props} />)

    const banner = screen.getByTestId("chapter-review-blocked-banner")
    expect(banner.getAttribute("role")).toBe("alert")
    expect(banner.textContent).toContain("novel.chapter.reviewBlockedBannerTitle")
    // 绝不重复渲染 visibleSaveStatus（保 preview-panel.spec.tsx getByText 唯一命中）
    expect(screen.getAllByText("阻断状态文案-唯一出现")).toHaveLength(1)

    fireEvent.click(screen.getByTestId("chapter-go-review-center"))
    expect(useWikiStore.getState().activeView).toBe("reviewCenter")
  })

  it("非匹配文件或非阻断 phase 时不渲染横幅", () => {
    useWikiStore.setState({
      selectedFile: "C:/proj/wiki/chapters/chapter-002.md",
      finalChapterSave: {
        projectPath: "C:/proj",
        filePath: "C:/proj/wiki/chapters/chapter-001.md",
        saving: false,
        phase: "blocked_by_review",
      },
    })
    render(<ChapterToolbarHeader {...makeProps()} />)
    expect(screen.queryByTestId("chapter-review-blocked-banner")).toBeNull()
  })
})

describe("ChapterToolbarHeader — 章节标题 IME 组合态防护", () => {
  it("IME 组合中按 Enter 不提前提交章节标题，普通 Enter 正常提交", () => {
    const props = makeProps()
    render(<ChapterToolbarHeader {...props} />)
    const titleInput = screen.getByLabelText("preview.chapterTitle")

    fireEvent.keyDown(titleInput, { key: "Enter", keyCode: 229 })
    expect(props.onTitleCommit).not.toHaveBeenCalled()

    const composing = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    Object.defineProperty(composing, "isComposing", { value: true })
    fireEvent(titleInput, composing)
    expect(props.onTitleCommit).not.toHaveBeenCalled()

    fireEvent.keyDown(titleInput, { key: "Enter" })
    expect(props.onTitleCommit).toHaveBeenCalledTimes(1)
  })
})

describe("ChapterToolbarHeader — 展开态三槽位收敛与 Base UI 更多弹层", () => {
  it("展开态主栏仅呈现主 CTA + 高频双开关 + 更多按钮，次级操作收纳于 Popover 弹层", () => {
    const props = makeProps({
      canSaveAsFinal: true,
      alreadyFinal: false,
      canIngestOutline: false,
      canFormatWriting: true,
      canViewSnapshot: true,
      novelMode: true,
    })
    render(<ChapterToolbarHeader {...props} />)

    expect(screen.getByText("novel.chapter.saveAsCanon")).toBeInTheDocument()
    expect(screen.getByText("preview.chatSession")).toBeInTheDocument()
    expect(screen.getByText("preview.deAi")).toBeInTheDocument()
    expect(screen.queryByText("preview.formatWriting")).toBeNull()
    expect(screen.queryByText("preview.deAiBatch")).toBeNull()

    fireEvent.click(screen.getByTestId("chapter-toolbar-more-btn"))
    expect(screen.getByTestId("chapter-toolbar-more-popover")).toBeInTheDocument()
    fireEvent.click(screen.getByText("preview.formatWriting"))
    expect(props.onFormatWriting).toHaveBeenCalledTimes(1)
  })

  it("大纲已入库按钮使用高对比度语义悬停样式，不再出现 hover:bg-success 失对比类", () => {
    const props = makeProps({ canIngestOutline: true, outlineIngested: true })
    render(<ChapterToolbarHeader {...props} />)
    const btn = screen.getByText("preview.deAiIngested")
    expect(btn.className).toContain("hover:bg-success/20")
    expect(btn.className).not.toMatch(/hover:bg-success(?:\s|$)/)
  })

  it("覆盖标题输入 focus/change/blur/Escape/mousedown/click 与紧凑菜单 Escape/blur 及全状态项", () => {
    const props = compactMenuProps({
      chapterDisplayTitle: "",
      chatExpanded: true,
      deAiProcessing: true,
      isOutlineIngesting: true,
      outlineIngested: true,
      outlineSnapshotNumber: 2,
      canSaveAsFinal: true,
      alreadyFinal: false,
      isFinalChapterSaving: true,
      canFormatWriting: true,
      canViewSnapshot: true,
      novelMode: true,
    })
    const { rerender } = render(<ChapterToolbarHeader {...props} />)

    const titleInput = screen.getByLabelText("preview.chapterTitle")
    fireEvent.focus(titleInput)
    fireEvent.change(titleInput, { target: { value: "新标题" } })
    fireEvent.mouseDown(titleInput)
    fireEvent.click(titleInput)
    fireEvent.blur(titleInput)
    expect(props.onTitleFocus).toHaveBeenCalledTimes(1)
    expect(props.onTitleChange).toHaveBeenCalledWith("新标题")
    expect(props.onTitleCommit).toHaveBeenCalledTimes(1)

    // Escape 后 blur 不再重复提交
    fireEvent.keyDown(titleInput, { key: "Escape" })
    fireEvent.blur(titleInput)
    expect(props.onTitleCancel).toHaveBeenCalledTimes(1)
    expect(props.onTitleCommit).toHaveBeenCalledTimes(1)

    // 紧凑菜单 Escape 与失焦关闭
    const moreBtn = screen.getByTitle("preview.moreActions")
    fireEvent.keyDown(moreBtn.parentElement!, { key: "Escape" })
    fireEvent.blur(moreBtn.parentElement!, { relatedTarget: document.body })
    expect(props.onCloseMoreMenu).toHaveBeenCalledTimes(2)

    // 切换 alreadyFinal=true / isFinalChapterSaving=false / outlineIngested=true & isOutlineIngesting=false / focusMode & 无 chapterHeader
    rerender(
      <ChapterToolbarHeader
        {...compactMenuProps({
          alreadyFinal: true,
          canSaveAsFinal: true,
          isFinalChapterSaving: false,
          isOutlineIngesting: false,
          outlineIngested: true,
          outlineSnapshotNumber: 3,
          canFormatWriting: true,
          canViewSnapshot: true,
          novelMode: true,
        })}
      />,
    )
    expect(screen.getByText("novel.chapter.reingestButton")).toBeInTheDocument()
    expect(screen.getByText("preview.deAiIngested")).toBeInTheDocument()
    expect(screen.getByText("novel.cognition.title")).toBeInTheDocument()
    expect(screen.getByText("novel.persona.title")).toBeInTheDocument()

    // 展开态无任何次级操作时隐藏更多按钮 + chapterHeader 为 null
    rerender(
      <ChapterToolbarHeader
        {...makeProps({
          chapterHeader: null,
          hasProject: false,
          canIngestOutline: false,
          canFormatWriting: false,
          canViewSnapshot: false,
        })}
      />,
    )
    expect(screen.queryByTestId("chapter-toolbar-more-btn")).toBeNull()
  })
})

describe("ChapterToolbarHeader — 分屏对照与快捷键入口", () => {
  it("展开态渲染分屏对照开关与快捷键按钮，支持切换与回调", () => {
    const onToggleSplitReference = vi.fn()
    const onOpenShortcuts = vi.fn()
    render(
      <ChapterToolbarHeader
        {...makeProps({
          splitReferenceOpen: true,
          onToggleSplitReference,
          onOpenShortcuts,
        })}
      />,
    )

    const splitBtn = screen.getByTestId("chapter-toolbar-split-ref-btn")
    expect(splitBtn.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(splitBtn)
    expect(onToggleSplitReference).toHaveBeenCalledTimes(1)

    const shortcutsBtn = screen.getByTestId("chapter-toolbar-shortcuts-btn")
    fireEvent.click(shortcutsBtn)
    expect(onOpenShortcuts).toHaveBeenCalledTimes(1)
  })

  it("紧凑态更多菜单内同样包含分屏对照与快捷键入口，点击先关菜单再回调", () => {
    const onToggleSplitReference = vi.fn()
    const onOpenShortcuts = vi.fn()
    const props = compactMenuProps({
      splitReferenceOpen: false,
      onToggleSplitReference,
      onOpenShortcuts,
    })
    render(<ChapterToolbarHeader {...props} />)

    fireEvent.click(screen.getByText("editor.splitReference.toggleLabel"))
    expect(props.onCloseMoreMenu).toHaveBeenCalledTimes(1)
    expect(onToggleSplitReference).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText("editor.shortcuts.toolbarLabel"))
    expect(props.onCloseMoreMenu).toHaveBeenCalledTimes(2)
    expect(onOpenShortcuts).toHaveBeenCalledTimes(1)
  })
})
