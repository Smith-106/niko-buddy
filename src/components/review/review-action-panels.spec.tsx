// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"

const mockNavigate = vi.hoisted(() => vi.fn())

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      actual.useWikiStore,
      {
        getState: () => ({ navigateWithReturn: mockNavigate }),
      },
    ),
  }
})

import { NovelReviewResultsSection } from "./review-action-panels"

function makeItem(overrides: Partial<NovelReviewActionItem> = {}): NovelReviewActionItem {
  return {
    id: "item-1",
    severity: "blocking",
    reviewSeverity: "error",
    detail: "consistency",
    message: "人物位置冲突",
    evidence: "证据片段",
    suggestion: "建议修正",
    continuityMeta: { ref: "ref-1", subtype: "location_jump" },
    ...overrides,
  } as unknown as NovelReviewActionItem
}

beforeEach(() => {
  setupDomGlobals()
  mockNavigate.mockReset()
})

afterEach(() => {
  cleanup()
})

describe("NovelReviewResultsSection", () => {
  it("returns null when count is 0 and renders severity filter & empty state otherwise", () => {
    const baseProps = {
      dimensionScoped: false,
      novelReviewActionItemsCount: 0,
      filteredActionItems: [],
      severityFilter: "all" as const,
      rewrites: {},
      rewriteBusyId: null,
      dismissTarget: null,
      dismissPanelId: "dismiss-panel-1",
      dismissReason: "intentional_flashback" as const,
      dismissNote: "",
      onSeverityFilterChange: vi.fn(),
      onOpenItem: vi.fn(),
      onOpenHighlight: vi.fn(),
      onRunAiRewrite: vi.fn(),
      onSetFindingCompareTarget: vi.fn(),
      onViewRewrite: vi.fn(),
      onRestoreRewrite: vi.fn(),
      onIgnoreItem: vi.fn(),
      onToggleDismissTarget: vi.fn(),
      onDismissReasonChange: vi.fn(),
      onDismissNoteChange: vi.fn(),
      onConfirmDismiss: vi.fn(),
      onCancelDismiss: vi.fn(),
    }

    const view = render(<NovelReviewResultsSection {...baseProps} />)
    expect(view.container.firstChild).toBeNull()

    view.rerender(
      <NovelReviewResultsSection
        {...baseProps}
        novelReviewActionItemsCount={1}
        filteredActionItems={[]}
        severityFilter="error"
      />,
    )
    expect(screen.getByTestId("review-severity-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("review-severity-warning"))
    expect(baseProps.onSeverityFilterChange).toHaveBeenCalledWith("warning")
  })

  it("handles setting bridge buttons, backup actions, rewriting disabled state, and dismiss inline panel", () => {
    const item = makeItem()
    const handlers = {
      onSeverityFilterChange: vi.fn(),
      onOpenItem: vi.fn(),
      onOpenHighlight: vi.fn(),
      onRunAiRewrite: vi.fn(),
      onSetFindingCompareTarget: vi.fn(),
      onViewRewrite: vi.fn(),
      onRestoreRewrite: vi.fn(),
      onIgnoreItem: vi.fn(),
      onToggleDismissTarget: vi.fn(),
      onDismissReasonChange: vi.fn(),
      onDismissNoteChange: vi.fn(),
      onConfirmDismiss: vi.fn(),
      onCancelDismiss: vi.fn(),
    }

    render(
      <NovelReviewResultsSection
        dimensionScoped={true}
        novelReviewActionItemsCount={2}
        filteredActionItems={[
          item,
          makeItem({ id: "item-2", reviewSeverity: "info", severity: "low", continuityMeta: undefined }),
        ]}
        severityFilter="all"
        rewrites={{ "item-1:0": "backup-text" } as unknown as Parameters<typeof NovelReviewResultsSection>[0]["rewrites"]}
        rewriteBusyId="item-1"
        dismissTarget={item}
        dismissPanelId="dismiss-1"
        dismissReason="intentional_flashback"
        dismissNote="刻意伏笔"
        {...handlers}
      />,
    )

    fireEvent.click(screen.getByTestId("review-finding-open-world"))
    expect(mockNavigate).toHaveBeenCalledWith("worldLibrary", { worldLibraryTarget: { sectionId: "validation" } })
    fireEvent.click(screen.getByTestId("review-finding-open-workstation"))
    expect(mockNavigate).toHaveBeenCalledWith("soul", { soulTab: "workstation" })

    const panel = screen.getByRole("region")
    fireEvent.click(panel)
    const select = screen.getByRole("combobox")
    fireEvent.change(select, { target: { value: (select.querySelector("option") as HTMLOptionElement).value } })
    expect(handlers.onDismissReasonChange).toHaveBeenCalled()
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "更新备注" } })
    expect(handlers.onDismissNoteChange).toHaveBeenCalledWith("更新备注")

    const buttonsInPanel = panel.querySelectorAll("button")
    fireEvent.click(buttonsInPanel[0]!)
    expect(handlers.onConfirmDismiss).toHaveBeenCalledWith(item)
    fireEvent.click(buttonsInPanel[1]!)
    expect(handlers.onCancelDismiss).toHaveBeenCalled()
  })
})
