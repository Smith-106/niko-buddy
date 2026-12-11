// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, describe, expect, it } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { ReviewItem } from "@/stores/review-store"
import {
  FollowupVisualSummary,
  computeFollowupBarWidths,
  normalizeStackedSegmentWidths,
} from "./governance-visual-widgets"

afterEach(() => cleanup())

function makeItems(count: number, resolved: boolean): ReviewItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${resolved ? "r" : "p"}-${idx}`,
    type: "suggestion",
    title: `item-${idx}`,
    description: "desc",
    options: [{ label: "接受", action: "accept" }],
    resolved,
    createdAt: idx + 1,
  }))
}

const TYPE_LABELS: Readonly<Record<ReviewItem["type"], string>> = {
  contradiction: "矛盾",
  duplicate: "重复",
  "missing-page": "缺页",
  confirm: "待确认",
  suggestion: "建议",
}

describe("REV2-043: normalizeStackedSegmentWidths & computeFollowupBarWidths", () => {
  it("normalizes extreme ratios so clamped segments stay visible and sum <= 100%", () => {
    for (const [pending, resolved, maxRow] of [
      [99, 1, 100],
      [999, 1, 1000],
      [1, 99, 100],
      [1, 999, 1000],
      [97, 3, 100],
      [50, 50, 100],
    ] as const) {
      const { pendingWidthPct, resolvedWidthPct } = computeFollowupBarWidths(pending, resolved, maxRow)
      expect(pendingWidthPct).toBeGreaterThan(0)
      expect(resolvedWidthPct).toBeGreaterThan(0)
      expect(pendingWidthPct + resolvedWidthPct).toBeLessThanOrEqual(100)
      expect(pendingWidthPct + resolvedWidthPct).toBeCloseTo(100, 1)
    }
  })

  it("handles zero segments, single-segment rows, small rows, and multi-segment overflow", () => {
    expect(computeFollowupBarWidths(0, 0, 1)).toEqual({ pendingWidthPct: 0, resolvedWidthPct: 0 })
    expect(computeFollowupBarWidths(100, 0, 100)).toEqual({ pendingWidthPct: 100, resolvedWidthPct: 0 })
    expect(computeFollowupBarWidths(0, 100, 100)).toEqual({ pendingWidthPct: 0, resolvedWidthPct: 100 })

    // 较短行保留相对比例同时各自满足 5% 最小可见宽
    const small = computeFollowupBarWidths(1, 1, 100)
    expect(small.pendingWidthPct).toBe(5)
    expect(small.resolvedWidthPct).toBe(5)
    expect(small.pendingWidthPct + small.resolvedWidthPct).toBeLessThanOrEqual(100)

    // 多段非零溢出（25 段 × 5% = 125%）按比例归一至 100%
    const many = normalizeStackedSegmentWidths(Array.from({ length: 25 }, () => 1), 25, 5)
    const manySum = many.reduce((acc, value) => acc + value, 0)
    expect(manySum).toBeLessThanOrEqual(100)
    expect(manySum).toBeCloseTo(100, 2)
    expect(many.every((value) => value === 4)).toBe(true)

    // 3 等分舍入边界亦严格不超 100%
    const thirds = normalizeStackedSegmentWidths([1, 1, 1], 3, 5)
    expect(thirds.reduce((acc, value) => acc + value, 0)).toBeLessThanOrEqual(100)
  })

  it("FollowupVisualSummary renders stacked bar segments whose widths never exceed 100%", () => {
    const items = [...makeItems(99, false), ...makeItems(1, true)]
    render(
      <FollowupVisualSummary
        snapshot={null}
        pendingCount={99}
        resolvedCount={1}
        items={items}
        novelReviewEntries={[]}
        loopClosureRate={null}
        typeLabels={TYPE_LABELS}
      />,
    )

    const pendingBar = screen.getByTestId("followup-bar-suggestion-pending")
    const resolvedBar = screen.getByTestId("followup-bar-suggestion-resolved")
    const pendingPct = Number.parseFloat(pendingBar.style.width)
    const resolvedPct = Number.parseFloat(resolvedBar.style.width)

    expect(pendingPct).toBeGreaterThan(0)
    expect(resolvedPct).toBeGreaterThan(0)
    expect(pendingPct + resolvedPct).toBeLessThanOrEqual(100)
    expect(pendingPct + resolvedPct).toBeCloseTo(100, 1)
  })
})
