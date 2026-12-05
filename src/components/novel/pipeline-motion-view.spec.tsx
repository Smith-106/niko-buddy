// @vitest-environment jsdom
/**
 * 视图接线契约：注入账本直接渲染（不碰磁盘）；磁盘装载中显示 loading；
 * 装载失败显式报错且不编造管线（零数据时为空态）。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: () =>
      Promise.resolve(
        JSON.stringify({ fileVersion: 1, goal: "g", savedAt: 1, ok: true, roundsUsed: 0, finalText: "", entries: [] }),
      ),
  }
})

import { appendRunEvents, createRunEventLedger, type RunEventInput } from "@/lib/novel/pipeline"

import { useModuleHeatStore } from "@/stores/module-heat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { PipelineMotionView } from "./pipeline-motion-view"

afterEach(cleanup)

const TS = "2026-10-19T00:00:00.000Z"

function eventsOf(inputs: RunEventInput[]) {
  return appendRunEvents(createRunEventLedger(), inputs).events
}

describe("PipelineMotionView", () => {
  it("注入账本直接渲染流程图（不碰磁盘）", () => {
    render(
      <PipelineMotionView
        projectPath="/fake"
        ledgerEvents={eventsOf([
          { seq: 0, eventId: "e:0", ts: TS, kind: "retrieval", actor: "system" },
          { seq: 1, eventId: "e:1", ts: TS, kind: "generate", actor: "system" },
        ])}
        traceEntries={[]}
      />,
    )
    expect(screen.getByTestId("motion-diagram")).toBeTruthy()
    expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("current")
    // 大屏穿透：KPI 矩阵 + 回放开关 + CLI 胶囊条随视图一并挂载。
    expect(screen.getByTestId("motion-kpis")).toBeTruthy()
    expect(screen.getByTestId("motion-replay-toggle")).toBeTruthy()
    expect(screen.getByTestId("motion-status").textContent).toContain("niko-buddy pipeline --live")
    expect(screen.queryByTestId("motion-view-loading")).toBeNull()
  })

  it("视图自带纵向滚动容器（内容区祖先是 overflow-hidden，缺了会裁掉下半部分）", () => {
    render(
      <PipelineMotionView
        projectPath="/fake"
        ledgerEvents={eventsOf([{ seq: 0, eventId: "e:0", ts: TS, kind: "retrieval", actor: "system" }])}
        traceEntries={[]}
      />,
    )
    const root = screen.getByTestId("pipeline-motion-view")
    // 宽窗口下 SVG 高度按宽度等比放大，必须能滚到日志列表；
    // 祖先链 app-layout > overflow-hidden 不会给本视图滚动能力。
    expect(root.className).toContain("overflow-y-auto")
    expect(root.className).toContain("h-full")
  })

  it("磁盘装载中显示 loading（deps 悬挂不决议）", () => {
    render(<PipelineMotionView projectPath="/fake" deps={{ readText: () => new Promise(() => {}), appendText: () => Promise.resolve() }} />)
    expect(screen.getByTestId("motion-view-loading")).toBeTruthy()
    expect(screen.queryByTestId("motion-diagram")).toBeNull()
  })

  it("装载失败显式报错；零数据时为空态而非假管线", async () => {
    render(
      <PipelineMotionView
        projectPath="/fake"
        deps={{
          readText: () => Promise.reject(new Error("disk gone")),
          appendText: () => Promise.resolve(),
        }}
      />,
    )
    const error = await screen.findByTestId("motion-load-error")
    expect(error.textContent).toContain("保留上次数据")
    expect(screen.getByTestId("motion-empty")).toBeTruthy()
  })
})

describe("PipelineMotionView 磁盘装载", () => {
  const LEDGER_LINE =
    '{"seq":0,"eventId":"e:0","ts":"2026-10-19T00:00:00.000Z","kind":"generate","actor":"system","evidenceRefs":[]}\n'

  it("第二次装载失败保留旧数据，且全程不写磁盘", async () => {
    let calls = 0
    const appendText = vi.fn(() => Promise.resolve())
    const readText = vi.fn(() => {
      calls += 1
      return calls === 1 ? Promise.resolve(LEDGER_LINE) : Promise.reject(new Error("disk gone"))
    })
    render(<PipelineMotionView projectPath="/fake" deps={{ readText, appendText }} pollMs={20} />)
    // 首次成功：流程图出现。
    await screen.findByTestId("motion-diagram")
    expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("current")
    // 后续轮询失败：错误条出现，旧图保留。
    await screen.findByTestId("motion-load-error")
    expect(screen.getByTestId("motion-diagram")).toBeTruthy()
    expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("current")
    expect(appendText).not.toHaveBeenCalled()
  })
})
describe("PipelineMotionView 串行轮询", () => {
  const LEDGER_LINE =
    '{"seq":0,"eventId":"e:0","ts":"2026-10-19T00:00:00.000Z","kind":"generate","actor":"system","evidenceRefs":[]}'

  it("首轮未结算不开第二枪：从构造上没有重叠请求", async () => {
    const readText = vi.fn(() => new Promise<string>(() => {}))
    render(
      <PipelineMotionView
        projectPath="/fake"
        deps={{ readText, appendText: () => Promise.resolve() }}
        pollMs={20}
      />,
    )
    await new Promise((resolve) => setTimeout(resolve, 80))
    // 首轮悬挂时，轮询不得开火：stale 整类不存在。
    expect(readText).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("motion-view-loading")).toBeTruthy()
    expect(screen.queryByTestId("motion-empty")).toBeNull()
    expect(screen.queryByTestId("motion-diagram")).toBeNull()
  })

  it("旧项目迟到的装载失败被丢弃：不弹旧错误、不覆盖新项目数据", async () => {
    // 切项目 = 上一轮 tick 仍在 await 中（cancelled 已置 true），随后失败落地。
    // 守卫必须丢弃它：否则旧项目的 "disk gone" 会盖在新项目已经读到的事件上，
    // 屏幕上出现一条与新项目无关的错误条。
    const pending: Array<{ resolve: (value: string) => void; reject: (error: Error) => void }> = []
    const readText = vi.fn(
      () =>
        new Promise<string>((resolve, reject) => {
          pending.push({ resolve, reject })
        }),
    )
    const deps = { readText, appendText: () => Promise.resolve() }
    const { rerender } = render(<PipelineMotionView projectPath="/a" deps={deps} pollMs={200} />)
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1))
    rerender(<PipelineMotionView projectPath="/b" deps={deps} pollMs={200} />)
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(2))
    // 新项目先结算成功。
    pending[1]!.resolve(LEDGER_LINE)
    await screen.findByTestId("motion-diagram")
    // 旧项目的读随后才失败：迟到 + cancelled → 丢弃。
    pending[0]!.reject(new Error("disk gone"))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByTestId("motion-load-error")).toBeNull()
    expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("current")
  })

  it("慢首轮结算即出图：无假空态、无永久 loading", async () => {
    const resolvers: Array<(value: string) => void> = []
    const readText = vi.fn(() => new Promise<string>((resolve) => { resolvers.push(resolve) }))
    render(
      <PipelineMotionView
        projectPath="/fake"
        deps={{ readText, appendText: () => Promise.resolve() }}
        pollMs={20}
      />,
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(screen.getByTestId("motion-view-loading")).toBeTruthy()
    for (const resolve of resolvers) resolve(LEDGER_LINE)
    await screen.findByTestId("motion-diagram")
    expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("current")
  })
})

describe("卸载竞态守卫", () => {
  it("装载挂起时卸载 → 结算后不再排下一轮轮询", async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      let resolveFn: ((v: string) => void) | undefined
      const readText = () => {
        calls += 1
        return new Promise<string>((res) => {
          resolveFn = res
        })
      }
      const { unmount } = render(
        <PipelineMotionView projectPath="/fake" pollMs={10} deps={{ readText, appendText: () => Promise.resolve() }} />,
      )
      expect(resolveFn).toBeDefined()
      unmount()
      resolveFn?.("")
      await vi.advanceTimersByTimeAsync(100)
      // 守卫生效：卸载后既不再装载，也不排下一轮
      expect(calls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("仅传入 traceEntries（未注入 ledgerEvents）时仍持续读取与轮询 run-events.jsonl", async () => {
    const line = '{"seq":0,"eventId":"e:0","ts":"2026-10-19T00:00:00.000Z","kind":"generate","actor":"system","evidenceRefs":[]}\n'
    const readText = vi.fn().mockResolvedValue(line)
    render(
      <PipelineMotionView
        projectPath="/fake"
        traceEntries={[
          {
            callId: "c1",
            name: "read_outline",
            input: "{}",
            title: "读大纲",
            summary: "读取大纲",
            details: [],
            status: "done",
            startedAt: 1,
          },
        ]}
        pollMs={0}
        deps={{ readText, appendText: () => Promise.resolve() }}
      />,
    )
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId("motion-node-draft").getAttribute("data-state")).toBe("current"))
  })

  it("!embedded 显示 DevToolsHeader 且可切换回模块接线，embedded 时隐藏顶栏，刷新按钮触发重载", async () => {
    const beforeView = useWikiStore.getState().activeView
    const line = '{"seq":0,"eventId":"e:0","ts":"2026-10-19T00:00:00.000Z","kind":"generate","actor":"system","evidenceRefs":[]}\n'
    const readText = vi.fn().mockResolvedValue(line)
    try {
      useWikiStore.setState({ activeView: "pipelineMotion" })
      const { rerender } = render(
        <PipelineMotionView
          projectPath="/fake"
          pollMs={0}
          deps={{ readText, appendText: () => Promise.resolve() }}
        />,
      )
      await waitFor(() => expect(readText).toHaveBeenCalledTimes(1))
      expect(screen.getByTestId("devtools-header")).toBeTruthy()

      fireEvent.click(screen.getByTestId("motion-refresh"))
      await waitFor(() => expect(readText).toHaveBeenCalledTimes(2))

      fireEvent.click(screen.getByTestId("devtools-tab-heatmap"))
      expect(useWikiStore.getState().activeView).toBe("moduleHeatmap")

      rerender(
        <PipelineMotionView
          projectPath="/fake"
          embedded
          pollMs={0}
          deps={{ readText, appendText: () => Promise.resolve() }}
        />,
      )
      expect(screen.queryByTestId("devtools-header")).toBeNull()
    } finally {
      useModuleHeatStore.getState().setFocusStage(null)
      useWikiStore.setState({ activeView: beforeView })
    }
  })

  it("已装载数据后刷新保留图谱与检视状态；刷新失败保留旧图且报错；traceEntries 变更不重复读盘", async () => {
    const line = '{"seq":0,"eventId":"e:0","ts":"2026-10-19T00:00:00.000Z","kind":"generate","actor":"system","evidenceRefs":[]}\n'
    const readText = vi
      .fn()
      .mockResolvedValueOnce(line)
      .mockRejectedValueOnce(new Error("refresh boom"))
    const viewDeps = { readText, appendText: () => Promise.resolve() }
    const { rerender } = render(
      <PipelineMotionView
        projectPath="/fake"
        pollMs={60_000}
        traceEntries={[]}
        deps={viewDeps}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("motion-diagram")).toBeTruthy())
    expect(readText).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("motion-node-draft"))
    expect(screen.getByTestId("motion-node-inspector")).toBeTruthy()

    rerender(
      <PipelineMotionView
        projectPath="/fake"
        pollMs={60_000}
        traceEntries={[
          {
            callId: "c2",
            name: "read_outline",
            input: "{}",
            title: "读大纲",
            summary: "读取大纲",
            details: [],
            status: "done",
            startedAt: 2,
          },
        ]}
        deps={viewDeps}
      />,
    )
    expect(readText).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("motion-node-inspector")).toBeTruthy()

    fireEvent.click(screen.getByTestId("motion-refresh"))
    expect(screen.queryByTestId("motion-view-loading")).toBeNull()
    await waitFor(() => expect(screen.getByTestId("motion-load-error").textContent).toContain("refresh boom"))
    expect(screen.getByTestId("motion-diagram")).toBeTruthy()
    expect(screen.getByTestId("motion-node-inspector")).toBeTruthy()
  })
})
