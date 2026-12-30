// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #205 (#205.2, #205.6, #205.7, #205.8, #205.9, #205.12, #205.13) [UI-observable] RTL 回归测试：
 * - (b) ExternalControlAntigravityCard 展示实盘 54 工具口径（零 99 / 69 / 168 / 36 残留）
 * - (c) 5 处组件无嵌套可交互控件，且 7 个修复图标按钮全部暴露非空可访问名称
 * - (d) OutlineNotificationCard 与 BookAnalysisNotificationCard 错误态升级为 role="alert" + aria-live="assertive"
 */

import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import i18n from "@/i18n"

const trashMocks = vi.hoisted(() => ({
  cleanupExpiredTrashItems: vi.fn().mockResolvedValue(0),
  listTrashItems: vi.fn().mockResolvedValue([
    {
      id: "trash-1",
      name: "废弃章.md",
      kind: "chapter",
      originalPath: "/book/wiki/chapters/chapter-001.md",
      deletedAt: Date.now(),
      expiresAt: Date.now() + 7 * 86_400_000,
    },
  ]),
}))

vi.mock("@/lib/trash", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/trash")>()
  return {
    ...actual,
    cleanupExpiredTrashItems: trashMocks.cleanupExpiredTrashItems,
    listTrashItems: trashMocks.listTrashItems,
  }
})

const sidebarMocks = vi.hoisted(() => ({
  listChapterDrafts: vi.fn().mockResolvedValue([
    {
      id: "draft-1",
      chapterNumber: 1,
      chapterName: "第一章",
      content: "草稿正文",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      adoptionGate: { status: "pending" },
    },
  ]),
  loadForeshadowingTracker: vi.fn().mockResolvedValue({ items: [] }),
  getActiveForeshadowings: vi.fn().mockReturnValue([
    {
      id: "fs-1",
      name: "旧铜铃",
      description: "第一章埋下的暗线",
      plantedChapter: 1,
      status: "active",
    },
  ]),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: sidebarMocks.listChapterDrafts,
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: sidebarMocks.loadForeshadowingTracker,
    getActiveForeshadowings: sidebarMocks.getActiveForeshadowings,
  }
})

import { ExternalControlAntigravityCard } from "@/components/settings/sections/external-control-antigravity-card"
import { OutlineChatPanel } from "@/components/sources/outline-chat-panel"
import { CharacterSelectionPanel } from "@/components/novel/character-selection-panel"
import { MilkdownSlashPopover } from "@/components/editor/milkdown-slash-popover"
import { SlashCommandMenu } from "@/components/editor/slash-command-menu"
import { WikilinkAutocompletePopover } from "@/components/editor/wikilink-autocomplete"
import { AntigravityAcpContextSidebar } from "@/components/novel/antigravity-acp-context-sidebar"
import { TrashPanel } from "@/components/layout/trash-panel"
import { SavedModelsManager } from "@/components/settings/sections/saved-models-manager"
import { GraphSidebarPanel } from "@/components/layout/graph-sidebar-panel"
import { NodeInspectorDrawer } from "@/components/graph/node-inspector-drawer"
import { AppLayoutFloatingNotifications } from "@/components/layout/notification-stack"
import { useOutlineChatStore } from "@/stores/outline-chat-store"
import { useWikiStore } from "@/stores/wiki-store"

function assertNoNestedInteractiveControls(root: ParentNode) {
  expect(root.querySelectorAll("button button").length).toBe(0)
  expect(root.querySelectorAll('button [role="button"]').length).toBe(0)
  expect(root.querySelectorAll('[role="button"] button').length).toBe(0)
  expect(root.querySelectorAll('[role="option"] button').length).toBe(0)
  expect(root.querySelectorAll('[role="checkbox"] input').length).toBe(0)
  expect(root.querySelectorAll('[role="checkbox"] button').length).toBe(0)
}

beforeEach(async () => {
  await i18n.changeLanguage("zh")
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("Issue #205 [UI-observable] i18n & WCAG A11y", () => {
  it("(b) ExternalControlAntigravityCard renders exact 54-tool counts with zero stale 99/69/168/36 counts", () => {
    const baseProps = {
      hasProject: true,
      projectPath: "C:/book",
      hasStatus: true,
      running: true,
      copiedAntigravity: false,
      antigravityProfile: "full-legacy" as const,
      antigravityDualProfile: true,
      antigravityCompactMode: false,
      antigravityMcpSnippet: "{}",
      antigravityCopyWarning: null,
      writeConfigBusy: false,
      writeConfigResult: null,
      writeConfigError: null,
      writerPluginStatus: null,
      includeClaudeMd: false,
      pluginSyncBusy: false,
      pluginGlobalBusy: false,
      pluginFeedback: null,
      pluginError: null,
      onSelectProfile: vi.fn(),
      onSelectDualProfile: vi.fn(),
      onToggleCompactMode: vi.fn(),
      onWriteAntigravityConfig: vi.fn(),
      onCopyAntigravityConfig: vi.fn(),
      onOpenAntigravityAcp: vi.fn(),
      onIncludeClaudeMdChange: vi.fn(),
      onSyncProjectWriterPlugin: vi.fn(),
      onInstallGlobalWriterPlugin: vi.fn(),
    }

    const { rerender } = render(<ExternalControlAntigravityCard {...baseProps} />)
    const dualDesc = screen.getByTestId("external-control-antigravity-dual-desc").textContent ?? ""
    const bloatWarn = screen.getByTestId("external-control-antigravity-dual-bloat-warning").textContent ?? ""
    expect(dualDesc).toContain("writer-sub (47) + reviewer (27)")
    expect(bloatWarn).toContain("74")
    expect(bloatWarn).toContain("54")
    expect(bloatWarn).toContain("28")
    for (const stale of ["99", "69", "168", "36"]) {
      expect(dualDesc).not.toContain(stale)
      expect(bloatWarn).not.toContain(stale)
    }

    rerender(<ExternalControlAntigravityCard {...baseProps} antigravityCompactMode={true} />)
    const dualCompact = screen.getByTestId("external-control-antigravity-dual-desc").textContent ?? ""
    expect(dualCompact).toContain("writer-sub (16/47) + reviewer (12/27)")
    expect(dualCompact).not.toContain("21/99")
    expect(dualCompact).not.toContain("15/69")

    rerender(
      <ExternalControlAntigravityCard
        {...baseProps}
        antigravityDualProfile={false}
        antigravityCompactMode={false}
        antigravityProfile="full-legacy"
      />,
    )
    const selectText = screen.getByTestId("external-control-antigravity-profile").textContent ?? ""
    const countBadge = screen.getByTestId("external-control-antigravity-profile-count").textContent ?? ""
    expect(selectText).toContain("54")
    expect(selectText).toContain("47")
    expect(selectText).toContain("27")
    expect(selectText).toContain("40")
    expect(countBadge).toContain("54")
    for (const stale of ["122", "99", "69", "87"]) {
      expect(selectText).not.toContain(stale)
    }
  })

  it("(c-1) 5 fixed components render zero nested interactive controls (#205.6)", () => {
    // 1. OutlineChatPanel
    useOutlineChatStore.setState({
      conversations: [
        { id: "conv-a", title: "大纲会话 A", createdAt: 1, messages: [] },
      ],
      activeConversationId: "conv-a",
      loaded: true,
      loadedProjectPath: "/book",
    })
    const { container: outlineRoot, unmount: unmountOutline } = render(
      <OutlineChatPanel onClose={vi.fn()} />,
    )
    assertNoNestedInteractiveControls(outlineRoot)
    // Verify new-chat icon button (#205.7 #1 of 7) exposes accessible name & type="button"
    const newChatBtn = screen.getByRole("button", { name: i18n.t("novel.outlineNewChat") })
    expect(newChatBtn.getAttribute("type")).toBe("button")
    unmountOutline()

    // 2. CharacterSelectionPanel
    const { unmount: unmountChar } = render(
      <CharacterSelectionPanel
        characters={[
          {
            id: "c1",
            name: "林清霜",
            aliases: [],
            category: "主角",
            appearances: 12,
            chapterIndices: [1],
            importanceScore: 95,
            sourceBook: "示例书",
          },
        ]}
        selectedIds={["c1"]}
        onToggle={vi.fn()}
        onSelectAllMain={vi.fn()}
        onClear={vi.fn()}
        onDeepExtract={vi.fn()}
        onSimpleExtract={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    assertNoNestedInteractiveControls(document.body)
    unmountChar()

    // 3. MilkdownSlashPopover
    const { container: milkdownRoot, unmount: unmountMilkdown } = render(
      <MilkdownSlashPopover
        open={true}
        query=""
        items={[
          {
            id: "scene-break",
            labelKey: "editor.slashPalette.sceneBreak.label",
            descriptionKey: "editor.slashPalette.sceneBreak.description",
            defaultLabel: "场景分隔",
            defaultDescription: "插入分隔线",
            label: "场景分隔",
            description: "插入分隔线",
            category: "structure",
            shortcutHint: "/scene",
            aliases: ["scene"],
            keywords: ["scene"],
            snippet: "\n---\n",
            score: 100,
          },
        ]}
        activeIndex={0}
        activeCategory="all"
        onSelect={vi.fn()}
        onHoverIndex={vi.fn()}
        onCategoryChange={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )
    assertNoNestedInteractiveControls(milkdownRoot)
    expect(screen.getAllByRole("option")).toHaveLength(1)
    unmountMilkdown()

    // 4. SlashCommandMenu
    const { container: slashRoot, unmount: unmountSlash } = render(
      <SlashCommandMenu
        commands={[
          {
            id: "ai-continue",
            command: "/continue",
            category: "ai",
            labelKey: "editor.slash.commands.continue.label",
            descriptionKey: "editor.slash.commands.continue.description",
            keywords: ["continue"],
          },
        ]}
        activeIndex={0}
        query=""
        position={{ top: 10, left: 10, placement: "below" }}
        onSelect={vi.fn()}
        onHoverIndex={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )
    assertNoNestedInteractiveControls(slashRoot)
    expect(screen.getAllByRole("option")).toHaveLength(1)
    unmountSlash()

    // 5. WikilinkAutocompletePopover
    const { container: wikiRoot, unmount: unmountWiki } = render(
      <WikilinkAutocompletePopover
        candidates={[
          {
            slug: "lin-qingshuang",
            label: "林清霜",
            path: "/book/wiki/characters/lin-qingshuang.md",
            relativePath: "wiki/characters/lin-qingshuang.md",
            category: "character",
          },
        ]}
        activeIndex={0}
        query="林"
        position={{ top: 10, left: 10, placement: "below" }}
        onSelect={vi.fn()}
        onHoverIndex={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )
    assertNoNestedInteractiveControls(wikiRoot)
    expect(screen.getAllByRole("option")).toHaveLength(1)
    unmountWiki()
  })

  it("(c-2) all remaining 6 fixed icon buttons expose non-empty accessible names (#205.7)", async () => {
    // AntigravityAcpContextSidebar (2 buttons: FileText open draft drawer + Sparkles prefill payoff)
    const { unmount: unmountAcp } = render(
      <AntigravityAcpContextSidebar
        open={true}
        onClose={vi.fn()}
        projectPath="/book"
        fileTree={[]}
        selectedFile={null}
        activeSlot="writer"
        activeSessionId={null}
        sessionHistory={[]}
        busy={false}
        prompting={false}
        onSelectChapterFile={vi.fn()}
        onOpenDraftDrawer={vi.fn()}
        onPrefillPrompt={vi.fn()}
      />,
    )
    await waitFor(() => {
      const openDraftButtons = screen.getAllByRole("button", {
        name: i18n.t("antigravityAcp.contextSidebar.openDraftDrawer"),
      })
      expect(openDraftButtons.length).toBeGreaterThanOrEqual(2)
      expect(
        screen.getByRole("button", {
          name: i18n.t("antigravityAcp.contextSidebar.prefillPayoffHint"),
        }),
      ).toBeInTheDocument()
    })
    unmountAcp()

    // TrashPanel (2 buttons: restore + permanent delete)
    useWikiStore.setState({
      project: { id: "book-1", name: "Book", path: "/book" },
    })
    const { unmount: unmountTrash } = render(<TrashPanel />)
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: i18n.t("trash.restoreTitle") }),
      ).toBeInTheDocument()
      expect(
        screen.getByRole("button", { name: i18n.t("trash.deleteForever") }),
      ).toBeInTheDocument()
    })
    unmountTrash()

    // SavedModelsManager (2 buttons: edit + delete)
    const { unmount: unmountModels } = render(
      <SavedModelsManager
        savedModels={[
          {
            id: "m1",
            name: "Claude",
            model: "claude-sonnet-4",
            createdAt: 1,
          },
        ]}
        onChange={vi.fn()}
      />,
    )
    expect(
      screen.getByRole("button", { name: i18n.t("settings.sections.llm.savedModels.edit") }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: i18n.t("settings.sections.llm.savedModels.delete") }),
    ).toBeInTheDocument()
    unmountModels()
  })

  it("(d) OutlineNotificationCard & BookAnalysisNotificationCard use role='alert' + aria-live='assertive' on error (#205.13)", () => {
    const commonProps = {
      bookAnalysisTitle: "拆书任务",
      bookAnalysisDescription: "解析失败",
      bookAnalysisDismissLabel: "关闭",
      onOpenOutline: vi.fn().mockResolvedValue(undefined),
      onRunOutlineIngest: vi.fn().mockResolvedValue(undefined),
      onRemoveOutline: vi.fn(),
      onDismissRunningBookAnalysis: vi.fn(),
      onRemoveBookAnalysis: vi.fn(),
      onRetryBookAnalysis: vi.fn(),
      onOpenBookAnalysisView: vi.fn(),
    }

    const { rerender } = render(
      <AppLayoutFloatingNotifications
        {...commonProps}
        latestOutlineTask={{ id: "o1", status: "error", kind: "outline", message: "网络超时" }}
        latestBookAnalysisTask={{ id: "b1", status: "error", error: "拆书中断", progress: {} }}
      />,
    )
    const alerts = screen.getAllByRole("alert")
    expect(alerts).toHaveLength(2)
    for (const el of alerts) {
      expect(el.getAttribute("aria-live")).toBe("assertive")
    }

    rerender(
      <AppLayoutFloatingNotifications
        {...commonProps}
        latestOutlineTask={{ id: "o1", status: "generating", kind: "outline" }}
        latestBookAnalysisTask={{ id: "b1", status: "running", progress: { percentage: 40 } }}
      />,
    )
    expect(screen.queryAllByRole("alert")).toHaveLength(0)
    const statuses = screen.getAllByRole("status")
    expect(statuses).toHaveLength(2)
    for (const el of statuses) {
      expect(el.getAttribute("aria-live")).toBe("polite")
    }
  })

  it("GraphSidebarPanel binds <label htmlFor> to edge controls (#205.8) & NodeInspectorDrawer restores focus on close (#205.9)", () => {
    const { unmount: unmountGraph } = render(<GraphSidebarPanel />)
    fireEvent.click(screen.getByRole("button", { name: i18n.t("graph.edgeSettings") }))
    expect(screen.getByLabelText(i18n.t("graph.lineStyle"))).toBeInTheDocument()
    expect(screen.getByLabelText(i18n.t("graph.edgeColor"))).toBeInTheDocument()
    expect(screen.getByLabelText(i18n.t("graph.edgeStrength"))).toBeInTheDocument()
    unmountGraph()

    // NodeInspectorDrawer focus restoration
    const triggerBtn = document.createElement("button")
    triggerBtn.textContent = "Inspect"
    document.body.appendChild(triggerBtn)
    triggerBtn.focus()
    expect(document.activeElement).toBe(triggerBtn)

    const node = { id: "n1", label: "角色甲", type: "character", path: "/book/wiki/a.md", linkCount: 1, community: 0 }
    const { rerender, unmount: unmountDrawer } = render(
      <NodeInspectorDrawer
        node={node}
        nodes={[node]}
        edges={[]}
        onSelectNode={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect(document.activeElement).not.toBe(triggerBtn)

    rerender(
      <NodeInspectorDrawer
        node={null}
        nodes={[node]}
        edges={[]}
        onSelectNode={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect(document.activeElement).toBe(triggerBtn)
    unmountDrawer()
    triggerBtn.remove()
  })
})
