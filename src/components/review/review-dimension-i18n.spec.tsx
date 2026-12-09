// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import i18n from "@/i18n"
import { computeReviewDimensionMeters } from "./review-view-helpers"
import { ReviewCognitionPanel, ReviewTopStatusBlocks } from "./review-section-panels"

// 绕过全局测试 setup 固定为中文的 react-i18next mock，直接绑定真实 i18n 实例以验证 en 语境渲染。
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => i18n.t(key, options),
    i18n,
  }),
}))

const CJK_RE = /[\u4e00-\u9fff]/

describe("review dimension & cognition i18n localization", () => {
  afterEach(async () => {
    cleanup()
    await i18n.changeLanguage("zh")
  })

  it("computeReviewDimensionMeters returns [] for undefined and filters missing or non-finite scores", async () => {
    expect(computeReviewDimensionMeters(undefined)).toEqual([])
    await i18n.changeLanguage("en")
    const rows = computeReviewDimensionMeters({
      thrill: { dimensionKey: "thrill", score: 8, status: "pass", summary: "", issues: [], thinking: "" },
      consistency: { dimensionKey: "consistency", score: Number.NaN, status: "low", summary: "", issues: [], thinking: "" },
      pacing: { dimensionKey: "pacing", score: Number.POSITIVE_INFINITY, status: "low", summary: "", issues: [], thinking: "" },
      pull: { dimensionKey: "pull", score: 9.5, status: "pass", summary: "", issues: [], thinking: "" },
    })
    expect(rows).toEqual([
      { key: "thrill", label: "Thrill Density", score: 8 },
      { key: "pull", label: "Reader Pull", score: 9.5 },
    ])
    for (const row of rows) {
      expect(row.label).not.toMatch(CJK_RE)
    }
  })

  it("computeReviewDimensionMeters honors an explicit translator callback", () => {
    const rows = computeReviewDimensionMeters(
      {
        character: { dimensionKey: "character", score: 7, status: "medium", summary: "", issues: [], thinking: "" },
        continuity: { dimensionKey: "continuity", score: 9, status: "pass", summary: "", issues: [], thinking: "" },
      },
      (key) => `tx:${key}`,
    )
    expect(rows).toEqual([
      { key: "character", label: "tx:reviewCenter.dimension.character", score: 7 },
      { key: "continuity", label: "tx:reviewCenter.dimension.continuity", score: 9 },
    ])
  })

  it("renders English dimension score and meter labels without CJK even if row.label is stale", async () => {
    await i18n.changeLanguage("en")
    render(
      <ReviewTopStatusBlocks
        reviewActionError={null}
        dimensionKey="thrill"
        selectedDimensionResult={{
          dimensionKey: "thrill",
          score: 8,
          status: "pass",
          summary: "Clear hook progression",
          issues: [],
          thinking: "",
        }}
        dimensionMeters={[
          { key: "thrill", label: "stale-thrill-label", score: 8 },
          { key: "consistency", label: "stale-consistency-label", score: 9 },
        ]}
        isReviewing={false}
        reviewThinkingTitle="Thinking"
      />,
    )
    expect(screen.getByText("Thrill Density score: 8")).toBeTruthy()
    const strip = screen.getByTestId("review-dimension-strip")
    expect(strip.textContent).toContain("Thrill Density")
    expect(strip.textContent).toContain("Setting Autonomy")
    expect(strip.textContent).not.toContain("stale-")
    expect(document.body.textContent ?? "").not.toMatch(CJK_RE)
  })

  it("renders ReviewCognitionPanel labels without full-width colon in English", async () => {
    await i18n.changeLanguage("en")
    render(
      <ReviewCognitionPanel
        cognitionExpanded
        onToggle={() => {}}
        cognitionState={{
          lastUpdatedChapter: 2,
          characters: [
            { character: "Alice", knows: ["Key location"], doesNotKnow: ["Trap mechanism"] },
          ],
          readerKnows: ["Secret door"],
        }}
      />,
    )
    expect(screen.getByText("Knows:")).toBeTruthy()
    expect(screen.getByText("Does Not Know:")).toBeTruthy()
    expect(document.body.textContent ?? "").not.toContain("：")
    expect(document.body.textContent ?? "").not.toMatch(CJK_RE)
  })
})
