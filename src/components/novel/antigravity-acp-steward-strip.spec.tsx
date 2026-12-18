// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { STEWARD_NAVIGATE_EVENT } from "@/lib/mcp/steward-bridge"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"
import { AcpStewardReceiptStrip } from "./antigravity-acp-steward-strip"

const t = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

describe("AcpStewardReceiptStrip", () => {
  const setActiveView = vi.fn()
  const setSelectedFile = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    useAntigravityAcpStore.getState().reset()
    useWikiStore.setState((state) => ({
      ...state,
      project: { id: "p1", name: "test", path: "C:/book" },
      setActiveView,
      setSelectedFile,
    }))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("hides on reviewer slot and renders completed steward tool actions with domain jump mapping", () => {
    useAntigravityAcpStore.setState((state) => ({
      ...state,
      transcript: [
        {
          id: "turn-1",
          role: "assistant",
          text: "",
          createdAt: 1,
          tools: [
            { id: "c1", title: "ops.export_book", status: "completed" },
            { id: "c2", title: "planning.upsert_storyline", status: "completed" },
            { id: "c3", title: "planning.upsert_chronicle", status: "completed" },
            { id: "c4", title: "planning.upsert_character_state", status: "completed" },
            { id: "c5", title: "planning.upsert_scene_beat", status: "completed" },
            { id: "c6", title: "world.set_genre", status: "completed" },
          ],
        },
      ] as unknown as typeof state.transcript,
    }))

    const { rerender } = render(<AcpStewardReceiptStrip activeSlot="reviewer" t={t} />)
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()

    rerender(<AcpStewardReceiptStrip activeSlot="writer" t={t} />)
    expect(screen.getByTestId("acp-steward-receipt-strip")).toBeTruthy()
    expect(screen.getByTestId("acp-steward-receipt-pager")).toBeTruthy()

    // 逐条翻页并点击跳转，验证每条 domain / toolName 映射
    const expectedViews = [
      "genreLibrary",
      "sceneBeats",
      "stateLedger",
      "storyChronicle",
      "storylineStudio",
      "workbench",
    ]
    for (let i = 0; i < expectedViews.length; i += 1) {
      fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
      expect(setActiveView).toHaveBeenLastCalledWith(expectedViews[i])
      if (i < expectedViews.length - 1) {
        fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
      }
    }
    fireEvent.click(screen.getByTestId("acp-steward-receipt-prev"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss-current"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss"))
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()
  })

  it("handles world/character/review domain jumps and STEWARD_NAVIGATE_EVENT open_view & open_file", () => {
    useAntigravityAcpStore.setState((state) => ({
      ...state,
      transcript: [
        {
          id: "turn-2",
          role: "assistant",
          text: "",
          createdAt: 2,
          tools: [
            { id: "w1", title: "world.upsert_section", status: "completed" },
            { id: "ch1", title: "character.upsert_aura", status: "completed" },
            { id: "r1", title: "review.update_anti_ai_rule", status: "completed" },
          ],
        },
      ] as unknown as typeof state.transcript,
    }))

    render(<AcpStewardReceiptStrip activeSlot="architect" t={t} />)
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(setActiveView).toHaveBeenLastCalledWith("antiAiRules")

    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(setActiveView).toHaveBeenLastCalledWith("soul")

    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(setActiveView).toHaveBeenLastCalledWith("worldLibrary")

    // 派发非法事件（应忽略）与合法 open_view / open_file 事件
    act(() => {
      window.dispatchEvent(new Event(STEWARD_NAVIGATE_EVENT))
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_view", view: "workbench", timestamp: 100 },
        }),
      )
    })
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(setActiveView).toHaveBeenLastCalledWith("workbench")

    act(() => {
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_file", filePath: "chapters/001.md", timestamp: 200 },
        }),
      )
    })
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(setSelectedFile).toHaveBeenCalledWith("C:/book/chapters/001.md")
    expect(setActiveView).toHaveBeenLastCalledWith("wiki")
  })
})
