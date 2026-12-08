// @vitest-environment jsdom
//
// CanonRevisionViewer spec —— P1-1（15-p1-1 §3.2）。
//
// 覆盖：
//   1. revision 徽标值（getCanonRevision）；
//   2. 按 recorded_revision 倒序分组时间线（null → 旧数据组）；
//   3. 空态 / 错误态；
//   4. 手动刷新 + refreshSignal 重查；
//   5. groupByRecordedRevision 纯函数（倒序 + null 末位）。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  waitFor,
} from "@/test-helpers/component-test-utils"
import { CanonRevisionViewer, groupByRecordedRevision } from "./canon-revision-viewer"
import type { CanonFact } from "@/lib/novel/canon"

// ── module mocks ──────────────────────────────────────────────────
const getCanonRevisionMock = vi.hoisted(() => vi.fn())
const queryCanonEdgesMock = vi.hoisted(() => vi.fn())
const mockT = vi.hoisted(() => (key: string) => key)

vi.mock("@/lib/novel/canon-dual-write", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon-dual-write")>()
  return {
    ...actual,
      getCanonRevision: getCanonRevisionMock,
    
  }
})

vi.mock("@/lib/novel/canon-graph-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon-graph-client")>()
  return {
    ...actual,
      queryCanonEdges: queryCanonEdgesMock,
    
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mockT }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}))

// ── fixtures ──────────────────────────────────────────────────────
const PROJECT_ID = "proj-1"

function makeFact(overrides: Partial<CanonFact> = {}): CanonFact {
  return {
    id: "f1",
    sourceId: "ent:alice",
    targetId: "ent:bob",
    predicate: "KNOWS",
    edgeKind: "world_fact",
    validAt: 1,
    invalidAt: null,
    archived: false,
    recordedRevision: 1,
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  getCanonRevisionMock.mockReset()
  queryCanonEdgesMock.mockReset()
  setupDomGlobals()
})

describe("groupByRecordedRevision (pure)", () => {
  it("数值倒序，null（旧数据无戳）组排最后", () => {
    const groups = groupByRecordedRevision([
      makeFact({ id: "a", recordedRevision: 1 }),
      makeFact({ id: "b", recordedRevision: 3 }),
      makeFact({ id: "c", recordedRevision: null }),
      makeFact({ id: "d", recordedRevision: 3 }),
    ])
    expect(groups.map((g) => g.revision)).toEqual([3, 1, null])
    expect(groups[0]!.facts.map((f) => f.id).sort()).toEqual(["b", "d"])
    expect(groups[2]!.facts.map((f) => f.id)).toEqual(["c"])
  })
})

describe("CanonRevisionViewer — 徽标与时间线分组", () => {
  it("渲染 revision 徽标值（getCanonRevision）", async () => {
    getCanonRevisionMock.mockResolvedValue(7)
    queryCanonEdgesMock.mockResolvedValue([makeFact()])
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => {
      expect(screen.getByTestId("revision-badge-value").textContent).toBe("7")
    })
  })

  it("按 recorded_revision 倒序分组；null 归旧数据组", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    queryCanonEdgesMock.mockResolvedValue([
      makeFact({ id: "a", recordedRevision: 1 }),
      makeFact({ id: "b", recordedRevision: 3 }),
      makeFact({ id: "c", recordedRevision: null }),
    ])
    const { container } = render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    const groups = [...container.querySelectorAll('[data-testid^="revision-group"]')]
    expect(groups.map((g) => g.getAttribute("data-testid"))).toEqual([
      "revision-group-3",
      "revision-group-1",
      "revision-group-legacy",
    ])
    expect(screen.getByTestId("revision-group-legacy")).toBeInTheDocument()
  })
})

describe("CanonRevisionViewer — 空态 / 错误态 / 刷新", () => {
  it("无边时展示空态", async () => {
    getCanonRevisionMock.mockResolvedValue(0)
    queryCanonEdgesMock.mockResolvedValue([])
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    expect(await screen.findByTestId("revision-empty")).toBeInTheDocument()
  })

  it("queryCanonEdges 拒绝 → 错误态", async () => {
    getCanonRevisionMock.mockResolvedValue(0)
    queryCanonEdgesMock.mockRejectedValueOnce(new Error("query boom"))
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    expect(await screen.findByTestId("revision-error")).toHaveTextContent("query boom")
  })

  it("非 Error 拒绝 → 兜底文案", async () => {
    getCanonRevisionMock.mockResolvedValue(0)
    queryCanonEdgesMock.mockRejectedValueOnce("plain")
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    expect(await screen.findByTestId("revision-error")).toHaveTextContent(
      "canon.revisionViewer.loadFailed",
    )
  })

  it("手动刷新按钮重新拉取", async () => {
    getCanonRevisionMock.mockResolvedValue(0)
    queryCanonEdgesMock.mockResolvedValue([])
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(queryCanonEdgesMock).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId("revision-refresh"))
    await waitFor(() => expect(queryCanonEdgesMock).toHaveBeenCalledTimes(2))
  })

  it("refreshSignal 变化 → 重查", async () => {
    getCanonRevisionMock.mockResolvedValue(0)
    queryCanonEdgesMock.mockResolvedValue([])
    const { rerender } = render(<CanonRevisionViewer projectId={PROJECT_ID} refreshSignal={0} />)
    await waitFor(() => expect(queryCanonEdgesMock).toHaveBeenCalledTimes(1))

    rerender(<CanonRevisionViewer projectId={PROJECT_ID} refreshSignal={1} />)
    await waitFor(() => expect(queryCanonEdgesMock).toHaveBeenCalledTimes(2))
  })
})

describe("CanonRevisionViewer — 对比模式", () => {
  const fullEdges = [
    makeFact({ id: "a", recordedRevision: 1, predicate: "KNOWS" }),
    makeFact({ id: "b", recordedRevision: 2, predicate: "LOVES" }),
    makeFact({ id: "c", recordedRevision: 3, predicate: "HATES" }),
  ]

  /** 时间线加载走 limit:500；对比模式全量拉取走空 filter（无 limit）。 */
  function mockEdgesByLimit(timeline: CanonFact[], full: CanonFact[]) {
    queryCanonEdgesMock.mockImplementation(
      async (_pid: string, filter?: { limit?: number | null }) => {
        return filter && filter.limit != null ? timeline : full
      },
    )
  }

  /** 统计对比模式全量拉取（无 limit）的调用次数。 */
  const fullFetchCount = () =>
    queryCanonEdgesMock.mock.calls.filter(([, f]) => !f || f.limit == null).length

  it("开启对比模式 → 全量拉取（无 limit）+ A/B 默认值", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    mockEdgesByLimit(fullEdges, fullEdges)
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    await waitFor(() => expect(screen.getByTestId("diff-rev-b")).toBeInTheDocument())

    // 对比模式全量拉取：无 limit filter。
    await waitFor(() => expect(fullFetchCount()).toBeGreaterThanOrEqual(1))
    const diffCall = queryCanonEdgesMock.mock.calls.find(([, f]) => !f || f.limit == null)
    expect(diffCall?.[1]).toEqual({})

    // 默认 A=上一 revision(2)、B=最大 revision(3)。
    await waitFor(() => {
      expect(screen.getByTestId("diff-rev-b")).toHaveValue("3")
      expect(screen.getByTestId("diff-rev-a")).toHaveValue("2")
    })
  })

  it("A/B 变更重算 diff（不重新 IPC）", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    mockEdgesByLimit(fullEdges, fullEdges)
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    await waitFor(() => expect(fullFetchCount()).toBeGreaterThanOrEqual(1))
    const callsBefore = fullFetchCount()

    // 默认 A=2、B=3 → 仅新增 rev3 的边 "c"。
    await waitFor(() => expect(screen.getAllByTestId("diff-added-item")).toHaveLength(1))

    // 改 A 为基线（空）→ 全部 3 条边为新增；且不触发额外 IPC。
    fireEvent.change(screen.getByTestId("diff-rev-a"), { target: { value: "" } })
    await waitFor(() => expect(screen.getAllByTestId("diff-added-item")).toHaveLength(3))
    expect(fullFetchCount()).toBe(callsBefore)
  })

  it("基线→revB 显示全部新增（added 分区）", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    mockEdgesByLimit(fullEdges, fullEdges)
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    await waitFor(() => expect(screen.getByTestId("diff-added-section")).toBeInTheDocument())

    fireEvent.change(screen.getByTestId("diff-rev-a"), { target: { value: "" } })
    await waitFor(() => expect(screen.getAllByTestId("diff-added-item")).toHaveLength(3))
    expect(screen.getByTestId("diff-added-section")).toHaveTextContent("3")
  })

  it("无任何带戳边 → insufficient 态（禁用选择器）", async () => {
    getCanonRevisionMock.mockResolvedValue(0)
    const legacy = [makeFact({ id: "legacy", recordedRevision: null })]
    mockEdgesByLimit(legacy, legacy)
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-legacy")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    await waitFor(() => expect(screen.getByTestId("diff-insufficient")).toBeInTheDocument())
    expect(screen.getByTestId("diff-rev-a")).toBeDisabled()
    expect(screen.getByTestId("diff-rev-b")).toBeDisabled()
  })

  it("退出对比 → 面板消失，时间线保留", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    mockEdgesByLimit(fullEdges, fullEdges)
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    await waitFor(() => expect(screen.getByTestId("revision-diff-panel")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    await waitFor(() =>
      expect(screen.queryByTestId("revision-diff-panel")).not.toBeInTheDocument(),
    )
    expect(screen.getByTestId("revision-group-3")).toBeInTheDocument()
  })
})

describe("CanonRevisionViewer statements 补齐（s6-execute-statements）", () => {
  const fullEdges = [
    makeFact({ id: "a", recordedRevision: 1, predicate: "KNOWS" }),
    makeFact({ id: "b", recordedRevision: 2, predicate: "LOVES" }),
    makeFact({ id: "c", recordedRevision: 3, predicate: "HATES" }),
  ]

  /** 时间线走 limit:500，失败注入只打在对比模式的全量拉取上。 */
  function mockTimelineOkFullFails(timeline: CanonFact[], err: unknown) {
    queryCanonEdgesMock.mockImplementation(async (_pid: string, filter?: { limit?: number | null }) => {
      if (filter && filter.limit != null) return timeline
      throw err
    })
  }

  function mockEdgesByLimit(timeline: CanonFact[], full: CanonFact[]) {
    queryCanonEdgesMock.mockImplementation(
      async (_pid: string, filter?: { limit?: number | null }) => {
        return filter && filter.limit != null ? timeline : full
      },
    )
  }

  it("groupByRecordedRevision：null 组在前也能排到末位（b===null 比较分支）", () => {
    const groups = groupByRecordedRevision([
      makeFact({ id: "c", recordedRevision: null }),
      makeFact({ id: "b", recordedRevision: 2 }),
    ])
    expect(groups.map((g) => g.revision)).toEqual([2, null])
  })

  it("对比模式全量拉取拒绝（Error）→ diff-error 透出 message", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    mockTimelineOkFullFails(fullEdges, new Error("diff boom"))
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    expect(await screen.findByTestId("diff-error")).toHaveTextContent("diff boom")
    // 主时间线不受影响，无 revision-error。
    expect(screen.queryByTestId("revision-error")).not.toBeInTheDocument()
  })

  it("对比模式全量拉取非 Error 拒绝 → 兜底文案", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    mockTimelineOkFullFails(fullEdges, "plain")
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    expect(await screen.findByTestId("diff-error")).toHaveTextContent("canon.revisionViewer.diffLoadFailed")
  })

  it("B 改小到 <=A 时回退到基线（A>=B clamp），不重新 IPC", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    mockEdgesByLimit(fullEdges, fullEdges)
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    await waitFor(() => expect(screen.getAllByTestId("diff-added-item")).toHaveLength(1))
    const callsBefore = queryCanonEdgesMock.mock.calls.length

    // 默认 A=2、B=3；把 B 改为 2 → A>=B → A 回退基线 → 新增为 rev1+rev2 两条。
    fireEvent.change(screen.getByTestId("diff-rev-b"), { target: { value: "2" } })
    await waitFor(() => expect(screen.getAllByTestId("diff-added-item")).toHaveLength(2))
    expect(queryCanonEdgesMock.mock.calls.length).toBe(callsBefore)
    expect(screen.getByTestId("diff-rev-b")).toHaveValue("2")
  })

  it("B 选基线（空值）→ clamp 回退到最大 revision，diff 区间不变", async () => {
    getCanonRevisionMock.mockResolvedValue(3)
    mockEdgesByLimit(fullEdges, fullEdges)
    render(<CanonRevisionViewer projectId={PROJECT_ID} />)
    await waitFor(() => expect(screen.getByTestId("revision-group-3")).toBeInTheDocument())

    fireEvent.click(screen.getByTestId("revision-compare-toggle"))
    await waitFor(() => expect(screen.getByTestId("diff-summary")).toBeInTheDocument())
    const before = screen.getByTestId("diff-summary").textContent

    // 选空项 → setRevB(null) → useMemo 内 b == null 分支回退 revs[last]
    fireEvent.change(screen.getByTestId("diff-rev-b"), { target: { value: "" } })

    // clamp 生效后 B 被归一化到一个合法 revision（非空），diff 内容与默认一致
    await waitFor(() => expect(screen.getByTestId("diff-summary").textContent).toBe(before))
    const clamped = (screen.getByTestId("diff-rev-b") as HTMLSelectElement).value
    expect(clamped).not.toBe("")
    expect(["1", "2", "3"]).toContain(clamped)
  })
})
