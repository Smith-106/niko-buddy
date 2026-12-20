// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { PendingTrainingRuleCandidate } from "@/lib/novel/pipeline"

interface TestTrainingRuleRecord extends PendingTrainingRuleCandidate {
  readonly ruleText?: string
  readonly rationale?: string
  readonly diffScore?: number
}

interface TestPendingTrainingSnapshot {
  readonly proposalPath: string
  readonly status: string
  readonly pendingRules: TestTrainingRuleRecord[]
  readonly totalRules: number
}

const listPendingTrainingProposalRules = vi.fn<
  (projectPath: string) => Promise<TestPendingTrainingSnapshot>
>()
const reviewPendingTrainingProposalRules = vi.fn()

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    listPendingTrainingProposalRules,
    reviewPendingTrainingProposalRules,
  }
})

const { DraftContinuationTrainingToggle, MainControlTrainingRulesPanel } = await import(
  "./main-control-training-rules-panel"
)

const ruleA: TestTrainingRuleRecord = {
  id: "lt-pacing-1",
  sourceChapter: 3,
  sourceChapters: [2, 3],
  dimension: "pacing",
  pattern: "cadence_tighten_short_sentences",
  directive: "打斗场景保持短句推进，少用抽象总结词",
  confidence: 0.84,
  status: "pending",
  promotedFrom: "blind_continuation_10ch",
  rationale: "第2–3章盲续写句长偏长",
  diffScore: 0.31,
}

const ruleB: TestTrainingRuleRecord = {
  id: "lt-style-2",
  sourceChapter: 4,
  dimension: "style",
  pattern: "raise_dialogue_density",
  directive: "双人对手戏提高对白比重",
  confidence: 0.72,
  status: "pending",
  promotedFrom: "blind_continuation_10ch",
}

beforeEach(() => {
  listPendingTrainingProposalRules.mockReset()
  reviewPendingTrainingProposalRules.mockReset()
  listPendingTrainingProposalRules.mockResolvedValue({
    proposalPath: "/proj/.novel/post-accept-proposals.json",
    status: "empty",
    pendingRules: [],
    totalRules: 0,
  })
  reviewPendingTrainingProposalRules.mockResolvedValue({
    acceptedRules: [],
    rejectedIds: [],
    pendingCount: 0,
    rulePack: { id: "pack.learned-training", rules: [] },
  })
})

afterEach(() => {
  cleanup()
})

describe("DraftContinuationTrainingToggle", () => {
  it("渲染勾选框并正确透传 checked/disabled/onChange", () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <DraftContinuationTrainingToggle checked={false} onChange={onChange} />,
    )
    const toggle = screen.getByTestId("main-control-draft-continuation-training-toggle") as HTMLInputElement
    expect(toggle.checked).toBe(false)
    expect(toggle.disabled).toBe(false)

    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledWith(true)

    rerender(<DraftContinuationTrainingToggle checked={true} disabled={true} onChange={onChange} />)
    expect(toggle.checked).toBe(true)
    expect(toggle.disabled).toBe(true)
  })
})

describe("MainControlTrainingRulesPanel", () => {
  it("projectPath 为空时不渲染；无待审规则时渲染精简空态与累计统计", async () => {
    const { rerender } = render(<MainControlTrainingRulesPanel projectPath="" />)
    expect(screen.queryByTestId("main-control-training-rules-panel")).toBeNull()
    expect(listPendingTrainingProposalRules).not.toHaveBeenCalled()

    listPendingTrainingProposalRules.mockResolvedValueOnce({
      proposalPath: "/proj/.novel/post-accept-proposals.json",
      status: "reviewed",
      pendingRules: [],
      totalRules: 3,
    })
    rerender(<MainControlTrainingRulesPanel projectPath="/proj" />)
    await waitFor(() => expect(listPendingTrainingProposalRules).toHaveBeenCalledWith("/proj"))
    expect(await screen.findByTestId("main-control-training-rules-empty")).toBeTruthy()
    expect(screen.getByTestId("main-control-training-rules-total").textContent).toContain("3")
    expect(screen.queryByTestId("main-control-training-rules-accept-all")).toBeNull()
  })

  it("展示待审规则明细并支持单条采纳与单条拒绝及列表刷新", async () => {
    listPendingTrainingProposalRules
      .mockResolvedValueOnce({
        proposalPath: "/proj/.novel/post-accept-proposals.json",
        status: "pending_review",
        pendingRules: [ruleA, ruleB],
        totalRules: 2,
      })
      .mockResolvedValueOnce({
        proposalPath: "/proj/.novel/post-accept-proposals.json",
        status: "pending_review",
        pendingRules: [ruleB],
        totalRules: 2,
      })
      .mockResolvedValueOnce({
        proposalPath: "/proj/.novel/post-accept-proposals.json",
        status: "reviewed",
        pendingRules: [],
        totalRules: 2,
      })
    reviewPendingTrainingProposalRules
      .mockResolvedValueOnce({
        acceptedRules: [{ ...ruleA, status: "accepted", layer: "learned_training", gate: "quality", dimensionId: "pacing_tension" }],
        rejectedIds: [],
        pendingCount: 1,
        rulePack: { id: "pack.learned-training", rules: [] },
      })
      .mockResolvedValueOnce({
        acceptedRules: [],
        rejectedIds: [ruleB.id],
        pendingCount: 0,
        rulePack: { id: "pack.learned-training", rules: [] },
      })

    const onReviewed = vi.fn()
    render(<MainControlTrainingRulesPanel projectPath="/proj" onReviewed={onReviewed} />)

    const rowA = await screen.findByTestId("main-control-training-rule-lt-pacing-1")
    expect(rowA.textContent).toContain("打斗场景保持短句推进")
    expect(rowA.textContent).toContain("2, 3")
    expect(rowA.textContent).toContain("0.31")
    expect(rowA.textContent).toContain("第2–3章盲续写句长偏长")
    expect(screen.getByTestId("main-control-training-rule-lt-style-2").textContent).toContain("72%")

    fireEvent.click(screen.getByTestId("main-control-training-rule-accept-lt-pacing-1"))
    await waitFor(() =>
      expect(reviewPendingTrainingProposalRules).toHaveBeenNthCalledWith(1, {
        projectPath: "/proj",
        confirmed: true,
        acceptIds: ["lt-pacing-1"],
        rejectIds: [],
      }),
    )
    expect(await screen.findByTestId("main-control-training-rules-feedback")).toBeTruthy()
    expect(screen.queryByTestId("main-control-training-rule-lt-pacing-1")).toBeNull()
    expect(onReviewed).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("main-control-training-rule-reject-lt-style-2"))
    await waitFor(() =>
      expect(reviewPendingTrainingProposalRules).toHaveBeenNthCalledWith(2, {
        projectPath: "/proj",
        confirmed: true,
        acceptIds: [],
        rejectIds: ["lt-style-2"],
      }),
    )
    expect(await screen.findByTestId("main-control-training-rules-empty")).toBeTruthy()
    expect(onReviewed).toHaveBeenCalledTimes(2)
  })

  it("支持全部采纳与全部拒绝批量操作", async () => {
    listPendingTrainingProposalRules
      .mockResolvedValueOnce({
        proposalPath: "/proj/.novel/post-accept-proposals.json",
        status: "pending_review",
        pendingRules: [ruleA, ruleB],
        totalRules: 2,
      })
      .mockResolvedValueOnce({
        proposalPath: "/proj/.novel/post-accept-proposals.json",
        status: "reviewed",
        pendingRules: [],
        totalRules: 2,
      })
      .mockResolvedValueOnce({
        proposalPath: "/proj/.novel/post-accept-proposals.json",
        status: "pending_review",
        pendingRules: [ruleA, ruleB],
        totalRules: 2,
      })
      .mockResolvedValueOnce({
        proposalPath: "/proj/.novel/post-accept-proposals.json",
        status: "reviewed",
        pendingRules: [],
        totalRules: 2,
      })

    reviewPendingTrainingProposalRules.mockResolvedValue({
      acceptedRules: [],
      rejectedIds: ["lt-pacing-1", "lt-style-2"],
      pendingCount: 0,
      rulePack: { id: "pack.learned-training", rules: [] },
    })

    const { rerender } = render(<MainControlTrainingRulesPanel projectPath="/proj" reloadKey={1} />)
    fireEvent.click(await screen.findByTestId("main-control-training-rules-accept-all"))
    await waitFor(() =>
      expect(reviewPendingTrainingProposalRules).toHaveBeenCalledWith({
        projectPath: "/proj",
        confirmed: true,
        acceptIds: ["lt-pacing-1", "lt-style-2"],
        rejectIds: [],
      }),
    )

    rerender(<MainControlTrainingRulesPanel projectPath="/proj" reloadKey={2} />)
    fireEvent.click(await screen.findByTestId("main-control-training-rules-reject-all"))
    await waitFor(() =>
      expect(reviewPendingTrainingProposalRules).toHaveBeenLastCalledWith({
        projectPath: "/proj",
        confirmed: true,
        acceptIds: [],
        rejectIds: ["lt-pacing-1", "lt-style-2"],
      }),
    )
  })

  it("异步切换项目或卸载时丢弃过期加载与审阅报错暴露 alert", async () => {
    let resolveOld!: (value: TestPendingTrainingSnapshot) => void
    listPendingTrainingProposalRules
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve
          }),
      )
      .mockResolvedValueOnce({
        proposalPath: "/proj-b/.novel/post-accept-proposals.json",
        status: "pending_review",
        pendingRules: [ruleB],
        totalRules: 1,
      })

    const { rerender } = render(<MainControlTrainingRulesPanel projectPath="/proj-a" />)
    rerender(<MainControlTrainingRulesPanel projectPath="/proj-b" />)

    expect(await screen.findByTestId("main-control-training-rule-lt-style-2")).toBeTruthy()
    await act(async () => {
      resolveOld({
        proposalPath: "/proj-a/.novel/post-accept-proposals.json",
        status: "pending_review",
        pendingRules: [ruleA],
        totalRules: 1,
      })
    })
    expect(screen.queryByTestId("main-control-training-rule-lt-pacing-1")).toBeNull()

    reviewPendingTrainingProposalRules.mockRejectedValueOnce(new Error("proposal locked"))
    fireEvent.click(screen.getByTestId("main-control-training-rule-accept-lt-style-2"))
    const feedback = await screen.findByTestId("main-control-training-rules-feedback")
    expect(feedback.getAttribute("role")).toBe("alert")
    expect(feedback.textContent).toContain("proposal locked")
  })
})
