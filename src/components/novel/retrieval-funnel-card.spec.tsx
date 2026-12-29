// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent } from "@testing-library/react"
import { render, screen } from "@/test-helpers/component-test-utils"
import "@/i18n"
import type { ContextPack, RetrievalFunnelStageSnapshot } from "@/lib/novel/context"
import { deriveContextPackFunnelStages, RetrievalFunnelCard } from "./retrieval-funnel-card"

afterEach(cleanup)

describe("RetrievalFunnelCard", () => {
  it("无阶段快照时默认折叠且点击可展开友好空态", () => {
    render(<RetrievalFunnelCard stages={[]} />)
    const card = screen.getByTestId("retrieval-funnel-card")
    const toggle = screen.getByTestId("retrieval-funnel-toggle")
    expect(card).toBeInTheDocument()
    expect(card).not.toHaveAttribute("open")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)
    expect(card).toHaveAttribute("open")
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("retrieval-funnel-empty")).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(card).not.toHaveAttribute("open")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
  })

  it("单调健康且全部保留时默认折叠展示摘要徽章，点击展开查看各阶段与零流失提示", () => {
    const stages: RetrievalFunnelStageSnapshot[] = [
      { stage: "recall", keptIds: ["ev-1", "ev-2"], droppedCount: 0 },
      { stage: "filter", keptIds: ["ev-1", "ev-2"], droppedCount: 0 },
      { stage: "budget", keptIds: ["ev-1", "ev-2"], droppedCount: 0 },
    ]
    render(<RetrievalFunnelCard stages={stages} expectedEvidenceIds={["ev-1", "ev-2"]} />)

    const card = screen.getByTestId("retrieval-funnel-card")
    const toggle = screen.getByTestId("retrieval-funnel-toggle")
    expect(card).not.toHaveAttribute("open")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.getByTestId("retrieval-funnel-monotonic-badge").textContent).toContain("健康")

    fireEvent.click(toggle)
    expect(card).toHaveAttribute("open")
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("retrieval-funnel-stage-0")).toBeInTheDocument()
    expect(screen.getByTestId("retrieval-funnel-stage-2")).toBeInTheDocument()
    expect(screen.getByTestId("retrieval-funnel-loss-callout").textContent).toContain("全部 2 条")
  })

  it("跨阶段证据流失时精准归因首失主因与各阶段流失统计", () => {
    const stages: RetrievalFunnelStageSnapshot[] = [
      { stage: "recall", keptIds: ["ev-1", "ev-2", "ev-3", "ev-4"], droppedCount: 1 },
      { stage: "dedup", keptIds: ["ev-1", "ev-2", "ev-3"], droppedCount: 1 },
      { stage: "trust_filter", keptIds: ["ev-1", "ev-2"], droppedCount: 1 },
      { stage: "budget_trim", keptIds: ["ev-1"], droppedCount: 1 },
    ]
    render(
      <RetrievalFunnelCard
        stages={stages}
        expectedEvidenceIds={["ev-0", "ev-1", "ev-2", "ev-3", "ev-4"]}
      />,
    )

    expect(screen.getByTestId("retrieval-funnel-monotonic-badge").textContent).toContain("健康")
    expect(screen.getByTestId("retrieval-funnel-loss-chip-not_retrieved")).toHaveTextContent("1")
    expect(screen.getByTestId("retrieval-funnel-loss-chip-dedup")).toHaveTextContent("1")
    expect(screen.getByTestId("retrieval-funnel-loss-chip-filter")).toHaveTextContent("1")
    expect(screen.getByTestId("retrieval-funnel-loss-chip-budget")).toHaveTextContent("1")
    expect(screen.getByTestId("retrieval-funnel-loss-callout").textContent).toContain("ev-0")
  })

  it("后续阶段凭空出现上游未召回 ID 时告警单调性异常", () => {
    const stages: RetrievalFunnelStageSnapshot[] = [
      { stage: "recall", keptIds: ["ev-1"], droppedCount: 0 },
      { stage: "rerank", keptIds: ["ev-1", "ghost-99"], droppedCount: 0 },
    ]
    render(<RetrievalFunnelCard stages={stages} expectedEvidenceIds={["ev-1"]} />)

    expect(screen.getByTestId("retrieval-funnel-monotonic-badge").textContent).toContain("单调性异常")
    const alert = screen.getByTestId("retrieval-funnel-violations")
    expect(alert.textContent).toContain("ghost-99")
    expect(alert.textContent).toContain("recall")
    expect(alert.textContent).toContain("rerank")
  })
})

describe("deriveContextPackFunnelStages", () => {
  it("空包返回空阶段；含来源、缺口与运行时技能时派生单调三段漏斗", () => {
    expect(deriveContextPackFunnelStages(null)).toEqual({ stages: [], expectedIds: [] })

    const pack = {
      searchResults: "命中片段",
      activeEntities: [{ entityId: "char-1", name: "林烬", type: "character" }],
      gaps: [
        { type: "truncated", ref: "timeline", reason: "budget_exceeded", originalLength: 100, retainedLength: 40 },
        { type: "load_failed", ref: "canon", reason: "datasource_error", originalLength: 0, retainedLength: 0 },
      ],
      runtimeDiagnostics: {
        runtimeSkills: {
          loadedNames: ["style-core"],
          truncatedNames: [],
          droppedNames: ["long-skill"],
          missingNames: ["absent-skill"],
          usedTokens: 500,
          budgetTokens: 1000,
        },
      },
    } as unknown as ContextPack

    const derived = deriveContextPackFunnelStages(pack)
    expect(derived.stages.map((s) => s.stage)).toEqual(["recall", "filter", "budget"])
    expect(derived.stages[0]?.keptIds).toContain("source:searchResults")
    expect(derived.stages[0]?.keptIds).toContain("entity:char-1")
    expect(derived.stages[0]?.keptIds).toContain("skill:long-skill")
    expect(derived.stages[2]?.keptIds).not.toContain("skill:long-skill")
    expect(derived.stages[2]?.keptIds).not.toContain("gap:timeline")
    expect(derived.expectedIds).toContain("skill:absent-skill")
    expect(derived.expectedIds).toContain("gap:canon")
  })
})
