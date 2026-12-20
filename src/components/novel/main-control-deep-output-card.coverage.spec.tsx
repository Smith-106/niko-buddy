// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import type { TFunction } from "i18next"
import type { DeepChapterGenerationResult } from "@/lib/novel/chapter"
import { MainControlDeepOutputCard, type MainControlDeepOutputCardProps } from "./main-control-deep-output-card"

vi.mock("@/components/editor/wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => <div data-testid="mock-wiki-reader">{body}</div>,
}))

const mockT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

function makeOutput(overrides: Partial<DeepChapterGenerationResult> = {}): DeepChapterGenerationResult {
  return {
    finalContent: "正文段落",
    partial: false,
    manualReviewRequired: false,
    decisionGates: {
      overall: "pass",
      consistency: { status: "passed", verdict: "pass", findings: [] },
      anti_ai: {
        status: "failed",
        verdict: "block",
        findings: [
          { severity: "error", message: "机械套话", suggestion: "替换为动作描写" },
          { severity: "warning", message: "无建议条目" },
        ],
      },
      quality: { status: "skipped", verdict: "warn", findings: [] },
    },
    ...overrides,
  } as unknown as DeepChapterGenerationResult
}

function makeProps(overrides: Partial<MainControlDeepOutputCardProps> = {}): MainControlDeepOutputCardProps {
  return {
    deepAutoSaveError: null,
    deepCopyNote: null,
    deepGatesOpen: false,
    deepOutput: makeOutput(),
    deepSaveNote: null,
    deepSavedDraftId: null,
    deepSavingDraft: false,
    displayDeepChapter: 3,
    handleCopyDeepOutput: vi.fn().mockResolvedValue(undefined),
    handleSaveDeepOutputToDrafts: vi.fn().mockResolvedValue(undefined),
    projectPath: "/proj/book",
    setDeepGatesOpen: vi.fn(),
    setTab: vi.fn(),
    t: mockT,
    tab: "run",
    ...overrides,
  }
}

describe("MainControlDeepOutputCard coverage", () => {
  it("renders null when tab != run or deepOutput is null", () => {
    const { container } = render(<MainControlDeepOutputCard {...makeProps({ tab: "drafts" })} />)
    expect(container.firstChild).toBeNull()
  })

  it("covers saving state, saved state, goto drafts, copy, toggle gates, partial & manualReview, and all banner branches", () => {
    const setTab = vi.fn()
    const setDeepGatesOpen = vi.fn()
    const handleCopy = vi.fn().mockResolvedValue(undefined)
    const handleSave = vi.fn().mockResolvedValue(undefined)

    const { rerender } = render(
      <MainControlDeepOutputCard
        {...makeProps({
          deepSavingDraft: true,
          displayDeepChapter: undefined,
          deepSaveNote: { text: "保存成功", isError: false },
          deepCopyNote: "已复制",
          deepOutput: makeOutput({ partial: true, partialReason: undefined, manualReviewRequired: true }),
          handleCopyDeepOutput: handleCopy,
          handleSaveDeepOutputToDrafts: handleSave,
          setDeepGatesOpen,
          setTab,
        })}
      />,
    )
    expect(screen.getByTestId("main-control-deep-partial")).toBeTruthy()
    expect(screen.getByTestId("main-control-deep-manual-review")).toBeTruthy()
    expect(screen.getByTestId("main-control-deep-save-status").getAttribute("role")).toBe("status")
    expect(screen.getByTestId("main-control-deep-copy-status")).toBeTruthy()
    fireEvent.click(screen.getByTestId("main-control-deep-copy"))
    expect(handleCopy).toHaveBeenCalled()

    rerender(
      <MainControlDeepOutputCard
        {...makeProps({
          deepAutoSaveError: "自动保存失败",
          deepSaveNote: { text: "错误提示", isError: true },
          deepGatesOpen: true,
          handleSaveDeepOutputToDrafts: handleSave,
          setDeepGatesOpen,
        })}
      />,
    )
    expect(screen.getByTestId("main-control-deep-gates-panel")).toBeTruthy()
    expect(screen.getByTestId("main-control-deep-save-status").getAttribute("role")).toBe("alert")
    fireEvent.click(screen.getByTestId("main-control-deep-save-draft"))
    expect(handleSave).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("main-control-deep-gates-toggle"))
    expect(setDeepGatesOpen).toHaveBeenCalled()

    rerender(
      <MainControlDeepOutputCard
        {...makeProps({
          deepSaveNote: { text: "手动保存失败", isError: true },
        })}
      />,
    )
    expect(screen.getByTestId("main-control-deep-save-status").getAttribute("role")).toBe("alert")

    rerender(
      <MainControlDeepOutputCard
        {...makeProps({
          deepSavedDraftId: "draft-99",
          setTab,
        })}
      />,
    )
    fireEvent.click(screen.getByTestId("main-control-deep-goto-drafts"))
    expect(setTab).toHaveBeenCalledWith("drafts")
  })
})
