// @vitest-environment jsdom
/**
 * 面板契约：零事件必须显示空态（不许画一条灰管线假装有跑）；
 * 有事件时蓝色当前路径必须落在最后一个事件的阶段上；
 * 返工计数为 0 的红边必须是灰色虚线（data-active=false）。
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { appendRunEvents, createRunEventLedger, type RunEventInput } from "@/lib/novel/pipeline"
import { projectPipelineMotion } from "@/lib/novel/control-plane"

import { PipelineMotionPanel } from "./pipeline-motion-panel"

afterEach(cleanup)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

const TS = "2026-10-19T00:00:00.000Z"

function input(seq: number, kind: RunEventInput["kind"], extra?: Partial<RunEventInput>): RunEventInput {
  return { seq, eventId: `e:${seq}`, ts: TS, kind, actor: "system", ...extra }
}

function panelProps(inputs: RunEventInput[]) {
  const ledger = appendRunEvents(createRunEventLedger(), inputs)
  return { input: { events: ledger.events } }
}

describe("PipelineMotionPanel 空态", () => {
  it("零事件 → 空态文案可见，不渲染流程图", () => {
    render(<PipelineMotionPanel />)
    expect(screen.getByTestId("motion-empty")).toBeTruthy()
    expect(screen.queryByTestId("motion-diagram")).toBeNull()
    expect(screen.getByTestId("motion-log-empty")).toBeTruthy()
  })
})

describe("PipelineMotionPanel 事件驱动", () => {
  it("13 主节点 + 2 外部节点全部渲染；current 落在最后事件阶段", () => {
    render(<PipelineMotionPanel {...panelProps([input(0, "retrieval"), input(1, "generate")])} />)
    expect(screen.getByTestId("motion-diagram")).toBeTruthy()
    const expected = [
      "goal", "evidence", "outline", "chapter-plan", "draft",
      "self-gate", "review", "review-gate", "revise",
      "ingest", "deliver", "reflow", "retrospective",
      "model-router", "knowledge-base",
    ]
    for (const id of expected) {
      expect(screen.getByTestId(`motion-node-${id}`)).toBeTruthy()
    }
    expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("current")
    expect(screen.getByTestId("motion-node-evidence").getAttribute("data-state")).toBe("visited")
    expect(screen.getByTestId("motion-node-goal").getAttribute("data-state")).toBe("idle")
  })

  it("retry 点亮返工红边；无返工时红边为灰色虚线", () => {
    render(<PipelineMotionPanel {...panelProps([input(0, "generate"), input(1, "retry")])} />)
    // retry 计入返修→正文：边按计数点亮（与 current 落在哪无关）。
    expect(screen.getByTestId("motion-rework-revise-draft").getAttribute("data-active")).toBe("true")
    // 没有失败 gate-run：审稿门→返修保持灰色虚线。
    expect(screen.getByTestId("motion-rework-review-gate-revise").getAttribute("data-active")).toBe(
      "false",
    )
  })

  it("统计条数字来自事件计数；log 渲染最近条目", () => {
    render(
      <PipelineMotionPanel
        {...panelProps([input(0, "retrieval"), input(1, "generate"), input(2, "accept")])}
      />,
    )
    const stats = screen.getByTestId("motion-stats").textContent ?? ""
    for (const pair of ["事件 3", "取证 1", "生成 1", "门运行 0", "返工 0", "接收 1", "错误 0", "章节 0"]) {
      expect(stats).toContain(pair)
    }
    const log = screen.getByTestId("motion-log")
    expect(within(log).getAllByRole("listitem").length).toBe(3)
    expect(screen.getByTestId("motion-status").textContent).toContain("入库")
  })
})

describe("PipelineMotionPanel 深色拓扑大屏", () => {
  it("KPI 矩阵 + 审查维度芯片条 + CLI 胶囊条渲染", () => {
    render(<PipelineMotionPanel {...panelProps([input(0, "retrieval"), input(1, "generate")])} />)
    expect(screen.getByTestId("motion-kpis")).toBeTruthy()
    expect(screen.getByText("NIKO-BUDDY · 完整写作管线 · 目标 → 定稿 → 回流")).toBeTruthy()
    expect(screen.getByTestId("motion-review-dims").textContent).toContain("Canon")
    expect(screen.getByTestId("motion-reflow-loop")).toBeTruthy()
    expect(screen.getByTestId("motion-status").textContent).toContain("niko-buddy pipeline --live")
  })

  it("空账本点演示 → 内置示例流步进演练；退出恢复空态", () => {
    render(<PipelineMotionPanel />)
    expect(screen.getByTestId("motion-empty")).toBeTruthy()
    fireEvent.click(screen.getByTestId("motion-replay-toggle"))
    expect(screen.getByTestId("motion-demo-note")).toBeTruthy()
    expect(screen.queryByTestId("motion-empty")).toBeNull()
    expect(screen.getByTestId("motion-diagram")).toBeTruthy()
    // 步进：700ms 推进一帧，前进 3 帧后返工边应点亮。
    act(() => { vi.advanceTimersByTime(2100) })
    expect(screen.getByTestId("motion-rework-review-gate-revise").getAttribute("data-active")).toBe("true")
    // 退出演示恢复原状。
    fireEvent.click(screen.getByTestId("motion-replay-toggle"))
    expect(screen.getByTestId("motion-empty")).toBeTruthy()
    expect(screen.queryByTestId("motion-diagram")).toBeNull()
  })

  it("有账本点回放 → 按帧重演事件；停止恢复全量", () => {
    render(<PipelineMotionPanel {...panelProps([input(0, "retrieval"), input(1, "generate"), input(2, "accept")])} />)
    expect(screen.getByTestId("motion-node-ingest").getAttribute("data-state")).toBe("current")
    fireEvent.click(screen.getByTestId("motion-replay-toggle"))
    expect(screen.queryByTestId("motion-demo-note")).toBeNull()
    // 首帧：只有取证事件，draft 应为 idle。
    expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("idle")
    act(() => { vi.advanceTimersByTime(700) })
    expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("current")
    fireEvent.click(screen.getByTestId("motion-replay-toggle"))
    expect(screen.getByTestId("motion-node-ingest").getAttribute("data-state")).toBe("current")
  })
})

describe("PipelineMotionPanel 双编码与分支覆盖", () => {
  it("visited 用 ●、idle 用 ○，不只靠颜色", () => {
    render(<PipelineMotionPanel {...panelProps([input(0, "retrieval"), input(1, "generate")])} />)
    expect(screen.getByTestId("motion-node-evidence").textContent).toContain("●")
    expect(screen.getByTestId("motion-node-goal").textContent).toContain("○")
    expect(screen.getByTestId("motion-node-draft").textContent).toContain("▶")
    expect(screen.getByTestId("motion-node-self-gate").querySelector("polygon")).not.toBeNull()
    expect(screen.getByTestId("motion-node-draft").querySelector("rect")).not.toBeNull()
  })

  it("critic 失败点亮自检门→返修红边（实线），审稿门边保持虚线", () => {
    render(
      <PipelineMotionPanel
        {...panelProps([input(0, "gate-run", { actor: "critic", payload: { pass: false } })])}
      />,
    )
    const selfEdge = screen.getByTestId("motion-rework-self-gate-revise")
    expect(selfEdge.getAttribute("data-active")).toBe("true")
    expect(selfEdge.getAttribute("stroke")).toBe("#f85149")
    expect(selfEdge.getAttribute("stroke-dasharray")).toBeNull()
    const reviewEdge = screen.getByTestId("motion-rework-review-gate-revise")
    expect(reviewEdge.getAttribute("data-active")).toBe("false")
    expect(reviewEdge.getAttribute("stroke-dasharray")).toBe("4 3")
  })

  it("quota 落外部节点 current；知识库保持 idle", () => {
    render(<PipelineMotionPanel {...panelProps([input(0, "retrieval"), input(1, "quota")])} />)
    expect(screen.getByTestId("motion-node-model-router").getAttribute("data-state")).toBe("current")
    expect(screen.getByTestId("motion-node-model-router").textContent).toContain("◇")
    expect(screen.getByTestId("motion-node-knowledge-base").getAttribute("data-state")).toBe("idle")
  })

  it("七层纵向 viewBox + 回放末帧显示重新回放", () => {
    const { container } = render(<PipelineMotionPanel {...panelProps([input(0, "retrieval"), input(1, "generate")])} />)
    expect(screen.getByTestId("motion-diagram").getAttribute("viewBox")).toBe("0 0 1100 680")
    // 外部依赖连线为有效长度的琥珀色虚线（零长度 Bug 已修复）。
    const kb = container.querySelector('[data-testid="motion-node-knowledge-base"]')
    expect(kb?.querySelectorAll("path").length).toBeGreaterThan(0)
    // 回放到末帧：定时器清理且按钮显示重新回放。
    fireEvent.click(screen.getByTestId("motion-replay-toggle"))
    act(() => { vi.advanceTimersByTime(700 * 10) })
    expect(screen.getByTestId("motion-replay-toggle").textContent).toContain("重新回放")
  })

  it("进入当前节点的主线边高亮，其余边冷", () => {
    // 自检门 current、前序正文 visited → 进入边（draft→self-gate，index 4）高亮；
    // 稀疏跳跃（前序 idle）的边不高亮：没走过的路不点亮。
    render(
      <PipelineMotionPanel
        {...panelProps([
          input(0, "generate"),
          input(1, "gate-run", { actor: "critic", payload: { pass: true } }),
        ])}
      />,
    )
    expect(screen.getByTestId("motion-edge-4").getAttribute("data-hot")).toBe("true")
    expect(screen.getByTestId("motion-edge-0").getAttribute("data-hot")).toBe("false")
  })

  it("log 只显示最近 8 条；纯轨迹输入显示未在运行", () => {
    const inputs = Array.from({ length: 10 }, (_, seq) =>
      input(seq, "generate", { ts: `2026-10-19T00:00:${String(seq).padStart(2, "0")}Z` }),
    )
    const { rerender } = render(<PipelineMotionPanel {...panelProps(inputs)} />)
    expect(within(screen.getByTestId("motion-log")).getAllByRole("listitem")).toHaveLength(8)
    rerender(
      <PipelineMotionPanel
        projection={projectPipelineMotion({
          events: [],
          traceEntries: [{ name: "read_outline", title: "读大纲", status: "done", startedAt: 1 }],
        })}
      />,
    )
    expect(screen.getByTestId("motion-status").textContent).toContain("未在运行")
  })

  it("渲染 13 个 STAGE_CAPSULES，支持节点检视跳转、章节/权威筛选、日志折叠及模式徽标", () => {
    const onJumpToHeatmap = vi.fn()
    let ledger = createRunEventLedger()
    ledger = appendRunEvents(ledger, [
      { seq: 0, eventId: "p:0", ts: "2026-10-19T00:00:00.000Z", kind: "generate", actor: "writer", chapterId: 1, evidenceRefs: [] },
      { seq: 1, eventId: "p:1", ts: "2026-10-19T00:00:01.000Z", kind: "gate-run", actor: "system", chapterId: 1, evidenceRefs: ["intent:main-control-rerun"], payload: { gate: "consistency", status: "pass" } },
      { seq: 2, eventId: "p:2", ts: "2026-10-19T00:00:02.000Z", kind: "generate", actor: "writer", chapterId: 2, evidenceRefs: [] },
      { seq: 3, eventId: "p:3", ts: "2026-10-19T00:00:03.000Z", kind: "gate-run", actor: "system", chapterId: 2, evidenceRefs: [], payload: { gate: "consistency", status: "pass" } },
      { seq: 4, eventId: "p:4", ts: "2026-10-19T00:00:04.000Z", kind: "retry", actor: "system", chapterId: 2, evidenceRefs: [] },
      { seq: 5, eventId: "p:5", ts: "2026-10-19T00:00:05.000Z", kind: "generate", actor: "writer", chapterId: 2, evidenceRefs: [] },
      { seq: 6, eventId: "p:6", ts: "2026-10-19T00:00:06.000Z", kind: "gate-run", actor: "critic", chapterId: 2, evidenceRefs: [], payload: { gate: "anti_ai", status: "pass" } },
      { seq: 7, eventId: "p:7", ts: "2026-10-19T00:00:07.000Z", kind: "accept", actor: "system", chapterId: 2, evidenceRefs: [] },
      { seq: 8, eventId: "p:8", ts: "2026-10-19T00:00:08.000Z", kind: "kb-rebuild", actor: "system", chapterId: 2, evidenceRefs: [] },
      { seq: 9, eventId: "p:9", ts: "2026-10-19T00:00:09.000Z", kind: "stage", actor: "system", chapterId: 2, payload: { stage: "deliver" }, evidenceRefs: [] },
    ])

    const { rerender } = render(
      <PipelineMotionPanel
        input={{ events: ledger.events }}
        isLivePolling
        onJumpToHeatmap={onJumpToHeatmap}
      />,
    )

    // 13 个阶段胶囊全部就位
    const stageBadges = screen.getByTestId("motion-status").querySelectorAll("[data-stage]")
    expect(stageBadges).toHaveLength(13)
    expect([...stageBadges].map((el) => el.getAttribute("data-stage"))).toEqual([
      "goal",
      "evidence",
      "outline",
      "chapter-plan",
      "draft",
      "self-gate",
      "review",
      "review-gate",
      "revise",
      "ingest",
      "deliver",
      "reflow",
      "retrospective",
    ])

    // 模式徽标：isLivePolling=true -> LIVE
    expect(screen.getByTestId("motion-mode-badge").textContent).toBe("LIVE")

    // 日志默认 8 条，可展开/收起全部 10 条
    expect(within(screen.getByTestId("motion-log")).getAllByRole("listitem")).toHaveLength(8)
    fireEvent.click(screen.getByTestId("motion-log-expand"))
    expect(within(screen.getByTestId("motion-log")).getAllByRole("listitem")).toHaveLength(10)
    fireEvent.click(screen.getByTestId("motion-log-expand"))
    expect(within(screen.getByTestId("motion-log")).getAllByRole("listitem")).toHaveLength(8)

    // SVG 容器采用 ARIA group（避免屏蔽子节点 button 语义）
    expect(screen.getByTestId("motion-diagram").getAttribute("role")).toBe("group")

    // 点击节点打开检视卡，并回调跳转到模块接线
    fireEvent.click(screen.getByTestId("motion-node-draft"))
    expect(screen.getByTestId("motion-node-inspector").textContent).toContain("第 1 章")
    fireEvent.click(screen.getByTestId("motion-inspector-jump"))
    expect(onJumpToHeatmap).toHaveBeenCalledWith("draft")

    // 章节筛选与仅看权威门切换（仅保留第 1 章事件后回放不越界）
    fireEvent.change(screen.getByTestId("motion-chapter-select"), { target: { value: "1" } })
    expect(screen.getByTestId("motion-stats").textContent).toContain("事件 2")
    fireEvent.click(screen.getByTestId("motion-authoritative-toggle"))
    expect(screen.getByTestId("motion-stats").textContent).toContain("事件 1")
    fireEvent.click(screen.getByTestId("motion-replay-toggle"))
    act(() => {
      vi.advanceTimersByTime(700 * 2)
    })
    expect(screen.getByTestId("motion-replay-toggle").textContent).toContain("重新回放")
    fireEvent.click(screen.getByTestId("motion-replay-toggle"))

    // SNAPSHOT 与 DEMO 模式切换
    rerender(<PipelineMotionPanel input={{ events: [] }} />)
    expect(screen.getByTestId("motion-mode-badge").textContent).toBe("SNAPSHOT")
    act(() => {
      fireEvent.click(screen.getByTestId("motion-replay-toggle"))
    })
    expect(screen.getByTestId("motion-mode-badge").textContent).toBe("DEMO")
  })

  it("focusedStage 点击同节点可关闭检视并触发 onClearFocus，点击异节点可切换焦点", () => {
    const onClearFocus = vi.fn()
    const base = panelProps([input(0, "retrieval"), input(1, "generate")])
    const { rerender } = render(
      <PipelineMotionPanel {...base} focusedStage="draft" onClearFocus={onClearFocus} />,
    )
    expect(screen.getByTestId("motion-node-inspector")).toBeTruthy()
    fireEvent.click(screen.getByTestId("motion-node-draft"))
    expect(onClearFocus).toHaveBeenCalledTimes(1)
    rerender(<PipelineMotionPanel {...base} focusedStage={null} onClearFocus={onClearFocus} />)
    expect(screen.queryByTestId("motion-node-inspector")).toBeNull()

    rerender(<PipelineMotionPanel {...base} focusedStage="draft" onClearFocus={onClearFocus} />)
    fireEvent.click(screen.getByTestId("motion-node-evidence"))
    expect(onClearFocus).toHaveBeenCalledTimes(2)
    rerender(<PipelineMotionPanel {...base} focusedStage={null} onClearFocus={onClearFocus} />)
    expect(screen.getByTestId("motion-node-evidence").getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("motion-node-draft").getAttribute("aria-pressed")).toBe("false")
  })
})
