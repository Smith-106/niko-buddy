// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { useChatStore } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { ConversationTabs } from "./chat-panel-widgets"

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    deleteFile: vi.fn(async () => {}),
  }
})

describe("ConversationTabs — DISC-015 WAI-ARIA Tabs", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({ project: null, novelMode: false })
    useChatStore.setState({
      conversations: [
        { id: "conv-1", title: "会话一", createdAt: 1, updatedAt: 300, deAiMode: false },
        { id: "conv-2", title: "会话二", createdAt: 1, updatedAt: 200, deAiMode: false },
        { id: "conv-3", title: "会话三", createdAt: 1, updatedAt: 100, deAiMode: false },
      ],
      activeConversationId: "conv-1",
      messages: [],
      streamingContents: {},
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("提供确定性 id、roving tabIndex、无悬空 aria-controls，并支持 ArrowLeft/ArrowRight/Home/End 键盘切换与焦点移动", () => {
    render(<ConversationTabs onAbortStream={vi.fn()} />)

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-orientation")).toBe("horizontal")

    const tabs = within(tablist).getAllByRole("tab")
    expect(tabs).toHaveLength(3)

    // 激活 tab 为 tabIndex=0，非激活 tab 为 tabIndex=-1；无独立 tabpanel 故省略 aria-controls 避免悬空 IDREF
    expect(tabs[0].id).toBeTruthy()
    expect(tabs[1].id).toBeTruthy()
    expect(tabs[2].id).toBeTruthy()
    expect(new Set(tabs.map((el) => el.id)).size).toBe(3)
    expect(tabs[0].getAttribute("aria-selected")).toBe("true")
    expect(tabs[0].getAttribute("tabindex")).toBe("0")
    expect(tabs[1].getAttribute("aria-selected")).toBe("false")
    expect(tabs[1].getAttribute("tabindex")).toBe("-1")
    expect(tabs[2].getAttribute("tabindex")).toBe("-1")
    for (const tab of tabs) {
      expect(tab.getAttribute("aria-controls")).toBeNull()
    }

    // ArrowRight: conv-1 -> conv-2
    tabs[0].focus()
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" })
    expect(useChatStore.getState().activeConversationId).toBe("conv-2")
    expect(document.activeElement).toBe(tabs[1])
    expect(tabs[1].getAttribute("aria-selected")).toBe("true")
    expect(tabs[1].getAttribute("tabindex")).toBe("0")
    expect(tabs[0].getAttribute("tabindex")).toBe("-1")

    // End -> conv-3
    fireEvent.keyDown(tabs[1], { key: "End" })
    expect(useChatStore.getState().activeConversationId).toBe("conv-3")
    expect(document.activeElement).toBe(tabs[2])

    // ArrowRight wrap -> conv-1
    fireEvent.keyDown(tabs[2], { key: "ArrowRight" })
    expect(useChatStore.getState().activeConversationId).toBe("conv-1")
    expect(document.activeElement).toBe(tabs[0])

    // ArrowLeft wrap -> conv-3
    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" })
    expect(useChatStore.getState().activeConversationId).toBe("conv-3")
    expect(document.activeElement).toBe(tabs[2])

    // Home -> conv-1
    fireEvent.keyDown(tabs[2], { key: "Home" })
    expect(useChatStore.getState().activeConversationId).toBe("conv-1")
    expect(document.activeElement).toBe(tabs[0])
  })

  it("保留 Enter/Space 激活与两步删除按钮，且在删除按钮上按键不劫持标签切换", () => {
    const onAbortStream = vi.fn()
    render(<ConversationTabs onAbortStream={onAbortStream} />)

    const tabs = screen.getAllByRole("tab")
    fireEvent.keyDown(tabs[1], { key: "Enter" })
    expect(useChatStore.getState().activeConversationId).toBe("conv-2")

    fireEvent.keyDown(tabs[0], { key: " " })
    expect(useChatStore.getState().activeConversationId).toBe("conv-1")

    // 在嵌套删除按钮上触发 ArrowRight / Enter 不得触发父级 tab 切换
    const deleteBtn = within(tabs[0]).getByLabelText("删除该会话")
    fireEvent.keyDown(deleteBtn, { key: "ArrowRight" })
    expect(useChatStore.getState().activeConversationId).toBe("conv-1")

    // 两步确认删除正常生效
    fireEvent.click(deleteBtn)
    const confirmBtn = within(tabs[0]).getByLabelText("确认删除该会话")
    fireEvent.click(confirmBtn)
    expect(onAbortStream).toHaveBeenCalledWith("conv-1")
    expect(useChatStore.getState().conversations.map((c) => c.id)).toEqual(["conv-2", "conv-3"])
  })
})
