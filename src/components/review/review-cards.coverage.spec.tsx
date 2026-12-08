/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { NovelReviewEntry } from "@/stores/review-store"
import type { NovelReviewResult } from "@/lib/novel/review"

const reviewCardMocks = vi.hoisted(() => ({
  exists: vi.fn((key: string) => key.startsWith("review.breakerStatus.")),
  t: vi.fn((key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key,
  ),
  novelMode: false,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: reviewCardMocks.t }),
}))

vi.mock("@/i18n", () => ({
  default: {
    exists: (key: string) => reviewCardMocks.exists(key),
    t: (key: string) => reviewCardMocks.t(key),
  },
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: { novelMode: boolean }) => unknown) =>
    selector({ novelMode: reviewCardMocks.novelMode }),
}))

import {
  BreakerStatusBadge,
  NovelReviewEntryCard,
  actionLooksLikeCreate,
  detectPageType,
} from "./review-cards"

beforeEach(() => {
  vi.clearAllMocks()
  reviewCardMocks.novelMode = false
  reviewCardMocks.exists.mockImplementation((key: string) => key.startsWith("review.breakerStatus."))
})

afterEach(() => cleanup())

function makeFinding(
  type: string,
  severity: string,
  extra: Partial<NovelReviewResult> = {},
): NovelReviewResult {
  return {
    type,
    severity: severity as unknown as NovelReviewResult["severity"],
    message: `msg-${type}`,
    evidence: "",
    relatedMemory: "",
    suggestion: "",
    ...extra,
  }
}

describe("review-cards coverage", () => {
  it("renders BreakerStatusBadge for tripped, armed, open, null, and missing i18n label fallback", () => {
    const { container, rerender } = render(<BreakerStatusBadge status={null} />)
    expect(container.firstChild).toBeNull()

    rerender(<BreakerStatusBadge status={{ status: "tripped", reason: "debt high" }} />)
    expect(screen.getByTitle("debt high").innerHTML).toContain("bg-destructive")

    rerender(<BreakerStatusBadge status={{ status: "armed", reason: "approaching" }} />)
    expect(screen.getByTitle("approaching").innerHTML).toContain("bg-warning")

    reviewCardMocks.exists.mockReturnValue(false)
    rerender(<BreakerStatusBadge status={{ status: "open", reason: "clear" }} />)
    const openBadge = screen.getByTitle("clear")
    expect(openBadge.innerHTML).toContain("bg-success")
    expect(openBadge.textContent).toBe("open")
  })

  it("classifies substring fallback P0/P1/P2 tiers, sorts unknown severities, and handles optional entry/finding fields", () => {
    const onOpenChapter = vi.fn()
    const onDismiss = vi.fn()
    const entry: NovelReviewEntry = {
      id: "entry-cov-1",
      chapterNumber: 7,
      createdAt: "",
      resolved: false,
      results: [
        makeFinding("misc_unclassified", "unknown_sev_a"),
        makeFinding("custom_slop_pattern", "unknown_sev_b"),
        makeFinding("custom_de_ai_check", "info"),
        makeFinding("custom_anti_ai_tone", "warning"),
        makeFinding("custom_contradiction_rule", "unknown_sev_c"),
        makeFinding("custom_foreshadow_gap", "error"),
        makeFinding("custom_timeline_drift", "warning"),
        makeFinding("custom_canon_mismatch", "info"),
        makeFinding("custom_continuity_note", "unknown_sev_d"),
        makeFinding("custom_consistency_rule", "error", {
          evidence: "原文证据",
          suggestion: "修改建议",
        }),
        makeFinding("thrill_density", "error"),
        makeFinding("slop_explanation", "warning"),
        makeFinding("timeline_consistency", "info"),
      ],
    }

    reviewCardMocks.exists.mockImplementation((key) => key === "review.results.dimension.thrill_density")

    render(
      <NovelReviewEntryCard
        entry={entry}
        onOpenChapter={onOpenChapter}
        onDismiss={onDismiss}
      />,
    )

    const list = screen.getByTestId("novel-review-entry-findings-entry-cov-1")
    const items = Array.from(list.querySelectorAll("li"))
    expect(items).toHaveLength(13)

    const tiers = items.map((el) => el.getAttribute("data-tier"))
    // 7 P0 (1 exact + 6 substring), 4 P1 (1 exact + 3 substring), 2 P2 (1 exact + 1 fallback)
    expect(tiers.filter((t) => t === "P0")).toHaveLength(7)
    expect(tiers.filter((t) => t === "P1")).toHaveLength(4)
    expect(tiers.filter((t) => t === "P2")).toHaveLength(2)
    expect(tiers.slice(0, 7).every((t) => t === "P0")).toBe(true)
    expect(tiers.slice(7, 11).every((t) => t === "P1")).toBe(true)
    expect(tiers.slice(11).every((t) => t === "P2")).toBe(true)

    expect(list.textContent).toContain("misc_unclassified")
    expect(list.textContent).toContain("「原文证据」")
    expect(list.textContent).toContain("修改建议")

    fireEvent.click(screen.getByTestId("novel-review-entry-open-entry-cov-1"))
    expect(onOpenChapter).toHaveBeenCalledWith(7)

    fireEvent.click(screen.getByTestId("novel-review-entry-dismiss-entry-cov-1"))
    expect(onDismiss).toHaveBeenCalledWith("entry-cov-1")
  })

  it("handles helper functions actionLooksLikeCreate and detectPageType", () => {
    expect(actionLooksLikeCreate("create:page")).toBe(true)
    expect(actionLooksLikeCreate("new:item")).toBe(true)
    expect(actionLooksLikeCreate("新增人物")).toBe(true)
    expect(actionLooksLikeCreate("update:page")).toBe(false)

    expect(detectPageType("问题列表", "other")).toBe("query")
    expect(detectPageType("人物设定", "other")).toBe("entity")
    expect(detectPageType("概念词条", "other")).toBe("concept")
    expect(detectPageType("other", "other")).toBe("query")
  })
})
