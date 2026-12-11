// @vitest-environment jsdom
/**
 * followup-center-view.spec — 跟进中心视图组件测试（jsdom）。
 * 覆盖：空态诚实面（followup-empty，不渲染任务/阻塞区）/ 返修分组与单条
 * 完成-忽略 / 阻塞队列 gate-优先级-blockedBy + 阻塞横幅 / 批量操作
 * （一键完成全部待处理、清空已解决含章节审查条目）/ 章节审查条目渲染与
 * 标记完成 / 磁盘装载（deps 注入）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { readFile } from "@/commands/fs"
import { appendRunEvents, createRunEventLedger, findChapterFileByNumber, loadRunEventLedgerStore } from "@/lib/novel"
import type { RunEventInput, RunEventLedgerStoreDeps } from "@/lib/novel/pipeline"
import { useReviewStore, type NovelReviewEntry, type ReviewItem } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { FollowupCenterView } from "./followup-center-view"

vi.mock("@/lib/novel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel")>()
  return {
    ...actual,
    findChapterFileByNumber: vi.fn(async () => null),
    // 默认委派真实实现；单个用例可覆盖以制造挂起
    loadRunEventLedgerStore: vi.fn(actual.loadRunEventLedgerStore),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async () => ""),
  }
})

const TS = "2026-09-16T00:00:00.000Z"

afterEach(() => cleanup())

beforeEach(() => {
  useReviewStore.setState({ items: [], novelReviewEntries: [] })
  useWikiStore.setState({ pendingEditorHighlight: null, selectedFile: null })
  vi.mocked(findChapterFileByNumber).mockReset()
  vi.mocked(findChapterFileByNumber).mockResolvedValue(null)
  vi.mocked(readFile).mockReset()
  vi.mocked(readFile).mockResolvedValue("")
})

function gateRun(
  seq: number,
  gate: string,
  status: "pass" | "fail" | "skipped",
  extra?: Partial<RunEventInput>,
): RunEventInput {
  return {
    seq,
    eventId: `gate-run:${seq}:${gate}`,
    ts: TS,
    kind: "gate-run",
    actor: "system",
    payload: { gate, status },
    ...extra,
  }
}

function actionEvent(seq: number, kind: "retry" | "generate"): RunEventInput {
  return {
    seq,
    eventId: `${kind}:${seq}`,
    ts: TS,
    kind,
    actor: "writer",
    payload: {},
  }
}

function makeItem(id: string, title: string, resolved: boolean): ReviewItem {
  return {
    id,
    type: "suggestion",
    title,
    description: `${title}说明`,
    options: [{ label: "接受", action: "accept" }],
    resolved,
    createdAt: 1700000000000,
  }
}

function makeEntry(id: string, chapterNumber: number, resolved: boolean): NovelReviewEntry {
  return {
    id,
    chapterNumber,
    results: [
      {
        severity: "error",
        type: "continuity",
        message: "时间线矛盾",
        evidence: "第三章开头…",
        relatedMemory: "",
        suggestion: "补一段过渡",
      },
    ],
    createdAt: TS,
    resolved,
  }
}

describe("FollowupCenterView（跟进中心）", () => {
  it("空态：返修与阻塞均为空 → 诚实空态，不渲染任务/阻塞区", () => {
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)
    expect(screen.getByTestId("followup-center-view")).toBeTruthy()
    expect(screen.getByTestId("followup-empty").textContent).toContain("暂无跟进任务")
    expect(screen.queryByTestId("followup-items")).toBeNull()
    expect(screen.queryByTestId("followup-blocking")).toBeNull()
    expect(screen.queryByTestId("followup-loop-stats")).toBeNull()
    expect(screen.queryByTestId("followup-retry-diffs")).toBeNull()
  })

  it("返修分组：待处理/已解决分组渲染，单条完成/忽略直写 store", () => {
    useReviewStore.setState({
      items: [makeItem("item-a", "补写第三章过渡", false), makeItem("item-b", "统一人物称谓", true)],
    })
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)
    expect(screen.getByTestId("followup-items").textContent).toContain("待处理")
    expect(screen.getByTestId("followup-item-item-a")).toBeTruthy()
    expect(screen.getByTestId("followup-item-item-b").textContent).toContain("已解决")

    fireEvent.click(screen.getByTestId("followup-resolve-item-a"))
    expect(useReviewStore.getState().items.find((item) => item.id === "item-a")?.resolved).toBe(true)

    fireEvent.click(screen.getByTestId("followup-dismiss-item-b"))
    expect(useReviewStore.getState().items.some((item) => item.id === "item-b")).toBe(false)
  })

  it("阻塞队列：gate/优先级/blockedBy 按 P0→P1 渲染 + 阻塞横幅，通过门不进队列", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "consistency", "fail"),
      gateRun(1, "anti_ai", "fail"),
      gateRun(2, "quality", "pass"),
    ])
    render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)
    expect(screen.getByTestId("followup-blocking")).toBeTruthy()
    expect(screen.getByTestId("followup-blocked-banner").textContent).toContain("一致性")
    expect(screen.queryByTestId("followup-empty")).toBeNull()

    const p0 = screen.getByTestId("followup-blocking-item-consistency").textContent ?? ""
    expect(p0).toContain("P0")
    expect(p0).toContain("首要阻塞")
    const p1 = screen.getByTestId("followup-blocking-item-anti_ai").textContent ?? ""
    expect(p1).toContain("P1")
    expect(p1).toContain("被一致性门阻塞")
    expect(screen.queryByTestId("followup-blocking-item-quality")).toBeNull()
  })

  it("批量操作：一键完成全部待处理 + 清空已解决（含章节审查条目）", () => {
    useReviewStore.setState({
      items: [makeItem("item-a", "补过渡", false), makeItem("item-b", "修错字", false)],
      novelReviewEntries: [makeEntry("entry-1", 3, false)],
    })
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)

    fireEvent.click(screen.getByTestId("followup-resolve-all"))
    const afterResolve = useReviewStore.getState()
    expect(afterResolve.items.every((item) => item.resolved)).toBe(true)
    expect(afterResolve.novelReviewEntries.every((entry) => entry.resolved)).toBe(true)

    fireEvent.click(screen.getByTestId("followup-clear-resolved"))
    const cleared = useReviewStore.getState()
    expect(cleared.items).toHaveLength(0)
    expect(cleared.novelReviewEntries).toHaveLength(0)
    expect(screen.getByTestId("followup-empty")).toBeTruthy()
  })

  it("一键完成跳过矛盾项，矛盾项只能逐条选动作", () => {
    useReviewStore.setState({
      items: [
        makeItem("item-ok", "补过渡", false),
        {
          ...makeItem("item-bad", "人物年龄矛盾", false),
          type: "contradiction",
          options: [{ label: "接受", action: "accept" }],
        },
      ],
    })
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-resolve-all"))
    const state = useReviewStore.getState()
    expect(state.items.find((item) => item.id === "item-ok")?.resolved).toBe(true)
    expect(state.items.find((item) => item.id === "item-bad")?.resolved).toBe(false)
    expect(screen.queryByTestId("followup-resolve-item-bad")).toBeNull()
    fireEvent.click(screen.getByTestId("followup-option-item-bad-accept"))
    expect(useReviewStore.getState().items.find((item) => item.id === "item-bad")?.resolvedAction).toBe("accept")
  })

  it("清空已解决保留未解决的章节审查", () => {
    useReviewStore.setState({
      items: [makeItem("item-done", "已改错字", true)],
      novelReviewEntries: [makeEntry("entry-open", 2, false), makeEntry("entry-done", 4, true)],
    })
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-clear-resolved"))
    const state = useReviewStore.getState()
    expect(state.items).toHaveLength(0)
    expect(state.novelReviewEntries.map((entry) => entry.id)).toEqual(["entry-open"])
  })

  it("章节审查条目：第 X 章 + 意见数 + 标记完成", () => {
    useReviewStore.getState().addNovelReviewEntry(makeEntry("entry-1", 3, false))
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)
    const row = screen.getByTestId("followup-entry-entry-1").textContent ?? ""
    expect(row).toContain("第 3 章")
    expect(row).toContain("1 条意见")

    fireEvent.click(screen.getByTestId("followup-entry-resolve-entry-1"))
    expect(useReviewStore.getState().novelReviewEntries[0]?.resolved).toBe(true)
  })

  it("回到正文：原文对得上才高亮那一句，对不上只打开章", async () => {
    vi.mocked(findChapterFileByNumber).mockResolvedValue("C:/book/第3章.md")
    vi.mocked(readFile).mockResolvedValue("# 第三章\n\n第三章开头下雨。")
    useReviewStore.setState({
      novelReviewEntries: [makeEntry("entry-hit", 3, false)],
    })
    const view = render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-hit"))
    await waitFor(() => {
      expect(useWikiStore.getState().pendingEditorHighlight?.text).toBe("第三章开头")
    })
    expect(useWikiStore.getState().pendingEditorHighlight?.path).toBe("C:/book/第3章.md")
    expect(useWikiStore.getState().selectedFile).toBe("C:/book/第3章.md")
    expect(screen.queryByTestId("followup-open-note")).toBeNull()

    view.unmount()
    useWikiStore.setState({ pendingEditorHighlight: null, selectedFile: null })
    useReviewStore.setState({
      novelReviewEntries: [
        {
          ...makeEntry("entry-miss", 3, false),
          results: [
            {
              severity: "error",
              type: "continuity",
              message: "没有原句",
              evidence: "这段正文里根本没有",
              relatedMemory: "",
              suggestion: "",
            },
          ],
        },
      ],
    })
    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-miss"))
    await waitFor(() => {
      expect(screen.getByTestId("followup-open-note").textContent).toContain("没有对得上的原句")
    })
    expect(useWikiStore.getState().selectedFile).toBe("C:/book/第3章.md")
    expect(useWikiStore.getState().pendingEditorHighlight).toBeNull()

    cleanup()
    vi.mocked(findChapterFileByNumber).mockResolvedValue(null)
    useWikiStore.setState({ pendingEditorHighlight: null, selectedFile: "C:/book/第3章.md" })
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-gone", 9, false)] })
    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-gone"))
    await waitFor(() => {
      expect(screen.getByTestId("followup-open-note").textContent).toContain("找不到这一章")
    })
    expect(useWikiStore.getState().pendingEditorHighlight).toBeNull()
  })

  it("磁盘装载：deps 注入 JSONL → 阻塞队列渲染", async () => {
    const lines = [gateRun(0, "consistency", "fail"), gateRun(1, "anti_ai", "pass")]
      .map((event) => JSON.stringify(event))
      .join("\n")
    const files = new Map<string, string>([["C:/proj/p-9/.novel/run-events.jsonl", `${lines}\n`]])
    const deps: RunEventLedgerStoreDeps = {
      readText: async (path) => files.get(path) ?? null,
      appendText: async (path, text) => {
        files.set(path, (files.get(path) ?? "") + text)
      },
    }
    render(<FollowupCenterView projectPath="C:/proj/p-9" deps={deps} />)
    const blocking = await screen.findByTestId("followup-blocking", undefined, { timeout: 2000 })
    expect(blocking).toBeTruthy()
    expect(screen.getByTestId("followup-blocking-item-consistency")).toBeTruthy()
  })
})

describe("FollowupCenterView 覆盖补齐：quality 门/装载分支/回到正文兜底/忽略", () => {
  it("quality 门失败 → 质量门中文 + 阻塞横幅（通过门不进队列）", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "consistency", "pass"),
      gateRun(1, "anti_ai", "pass"),
      gateRun(2, "quality", "fail"),
    ])
    render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)
    expect(screen.getByTestId("followup-blocking-item-quality").textContent).toContain("质量门")
    expect(screen.getByTestId("followup-blocking-item-quality").textContent).toContain("P2")
    expect(screen.getByTestId("followup-blocked-banner").textContent).toContain("质量")
    expect(screen.queryByTestId("followup-blocking-item-consistency")).toBeNull()
  })

  it("显式 ledger=null → 跳过磁盘装载（诚实未评估，仅本地返修）", () => {
    render(<FollowupCenterView projectPath="test-proj" ledger={null} />)
    expect(screen.queryByTestId("followup-loading")).toBeNull()
    expect(screen.getByTestId("followup-empty")).toBeTruthy()
    expect(screen.queryByTestId("followup-ledger-failed")).toBeNull()
    expect(screen.queryByTestId("followup-blocking")).toBeNull()
    expect(screen.queryByTestId("followup-loop-stats")).toBeNull()
    expect(screen.queryByTestId("followup-retry-diffs")).toBeNull()
  })

  it("账本装载抛错 → 门状态未知横幅，仅展示本地返修", async () => {
    const deps: RunEventLedgerStoreDeps = {
      readText: async () => { throw new Error("disk gone") },
      appendText: async () => {},
    }
    useReviewStore.setState({ items: [makeItem("item-x", "本地返修", false)], novelReviewEntries: [] })
    render(<FollowupCenterView projectPath="C:/proj/p-9" deps={deps} />)
    expect(await screen.findByTestId("followup-ledger-failed")).toBeTruthy()
    // 本地返修仍在（不因账本失败消失）
    expect(screen.getByTestId("followup-item-item-x")).toBeTruthy()
    expect(screen.queryByTestId("followup-blocking")).toBeNull()
    expect(screen.queryByTestId("followup-loop-stats")).toBeNull()
    expect(screen.queryByTestId("followup-retry-diffs")).toBeNull()
  })

  it("无项目时回到正文 → 没有项目提示（不调装载）", async () => {
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-noproj", 3, false)] })
    render(<FollowupCenterView projectPath="" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-noproj"))
    await waitFor(() => {
      expect(screen.getByTestId("followup-open-note").textContent).toContain("没有项目，不能回到正文。")
    })
    expect(findChapterFileByNumber).not.toHaveBeenCalled()
  })

  it("章节文件读失败 → 章节打不开提示", async () => {
    vi.mocked(findChapterFileByNumber).mockResolvedValue("C:/book/第3章.md")
    vi.mocked(readFile).mockRejectedValue(new Error("read gone"))
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-badread", 3, false)] })
    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-badread"))
    await waitFor(() => {
      expect(screen.getByTestId("followup-open-note").textContent).toContain("章节打不开，没有跳到句子。")
    })
  })

  it("待处理忽略 → 该条从 store 移除", () => {
    useReviewStore.setState({ items: [makeItem("item-todo", "待办", false)], novelReviewEntries: [] })
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-dismiss-item-todo"))
    expect(useReviewStore.getState().items.some((i) => i.id === "item-todo")).toBe(false)
    expect(screen.queryByTestId("followup-item-item-todo")).toBeNull()
  })
})

describe("装载竞态守卫", () => {
  it("账本装载未完成即卸载 → cancelled 守卫拦住，不写 state、不报错", async () => {
    let resolveFn: ((v: unknown) => void) | undefined
    vi.mocked(loadRunEventLedgerStore).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveFn = res as (v: unknown) => void
        }) as never,
    )

    const { unmount } = render(<FollowupCenterView projectPath="/P" />)
    // render 后 effect 已同步跑完，挂起中的 resolve 句柄已就位
    expect(resolveFn).toBeDefined()
    unmount()
    resolveFn?.(createRunEventLedger())
    await Promise.resolve()
    await Promise.resolve()

    // 卸载后守卫生效：不出现装载失败横幅，也不出现阻塞横幅
    expect(screen.queryByTestId("followup-ledger-failed")).toBeNull()
    expect(screen.queryByTestId("followup-blocked-banner")).toBeNull()
  })
})

describe("FollowupCenterView 修正闭环统计与门重试差分", () => {
  it("闭环率 100% + 换模型 + 分数/证据增量 + replayId 链；无阻塞时仍守卫 followup-empty", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "anti_ai", "fail", {
        modelId: "model-a",
        replayId: "replay-0",
        evidenceRefs: ["finding:1"],
        payload: { gate: "anti_ai", status: "fail", score: 6.5, findingsCount: 2 },
      }),
      actionEvent(1, "retry"),
      gateRun(2, "anti_ai", "pass", {
        modelId: "model-b",
        replayId: "replay-2",
        evidenceRefs: ["finding:1", "finding:2", "finding:3"],
        payload: { gate: "anti_ai", status: "pass", score: 8.0, findingsCount: 0 },
      }),
    ])
    render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)

    expect(screen.getByTestId("followup-empty")).toBeTruthy()
    const statsBlock = screen.getByTestId("followup-loop-stats")
    expect(statsBlock.textContent).toContain("闭环率 100%")
    expect(statsBlock.textContent).toContain("误报率 0%")
    expect(screen.getByTestId("followup-loop-totals").textContent).toContain("失败 1 / 已闭环 1 / 误报 0 / 待闭环 0")
    expect(screen.getByTestId("followup-loop-gate-anti_ai").textContent).toContain("闭环率 100%")
    expect(screen.getByTestId("followup-loop-gate-consistency").textContent).toContain("闭环率 —")
    expect(screen.getByTestId("followup-loop-gate-quality").textContent).toContain("闭环率 —")

    const diffsBlock = screen.getByTestId("followup-retry-diffs")
    expect(diffsBlock.textContent).toContain("最近门重试差分（1）")
    const antiDiff = screen.getByTestId("followup-retry-diff-anti_ai").textContent ?? ""
    expect(antiDiff).toContain("反 AI门")
    expect(antiDiff).toContain("fail → pass（裁定翻转）")
    expect(antiDiff).toContain("分数 6.5 → 8（+1.5）")
    expect(antiDiff).toContain("证据 1 → 3（+2）")
    expect(antiDiff).toContain("换模型 model-a → model-b")
    expect(antiDiff).toContain("replay replay-0 → replay-2")
  })

  it("误报 FP + 同模型降分未翻转 + 无分/无模型/无 replayId 兜底", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "consistency", "fail"),
      gateRun(1, "consistency", "pass"),
      gateRun(2, "quality", "fail", {
        modelId: "model-q",
        replayId: "replay-q1",
        payload: { gate: "quality", status: "fail", score: 7.5 },
      }),
      gateRun(3, "quality", "fail", {
        modelId: "model-q",
        replayId: "replay-q2",
        payload: { gate: "quality", status: "fail", score: 6.0 },
      }),
    ])
    render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)

    const statsText = screen.getByTestId("followup-loop-stats").textContent ?? ""
    expect(statsText).toContain("闭环率 0%")
    expect(statsText).toContain("误报率 33%")
    expect(screen.getByTestId("followup-loop-totals").textContent).toContain("失败 3 / 已闭环 0 / 误报 1 / 待闭环 1")
    expect(screen.getByTestId("followup-loop-gate-consistency").textContent).toContain("误报率 100%")

    const consistencyDiff = screen.getByTestId("followup-retry-diff-consistency").textContent ?? ""
    expect(consistencyDiff).toContain("fail → pass（裁定翻转）")
    expect(consistencyDiff).not.toContain("分数")
    expect(consistencyDiff).toContain("证据 0 → 0（0）")
    expect(consistencyDiff).toContain("模型 —")
    expect(consistencyDiff).toContain("replay — → —")

    const qualityDiff = screen.getByTestId("followup-retry-diff-quality").textContent ?? ""
    expect(qualityDiff).toContain("质量门")
    expect(qualityDiff).toContain("fail → fail（裁定未变）")
    expect(qualityDiff).toContain("分数 7.5 → 6（-1.5）")
    expect(qualityDiff).toContain("模型 model-q")
    expect(qualityDiff).toContain("replay replay-q1 → replay-q2")
  })

  it("仅单次 pass（无 fail 且无重试对）→ 不渲染统计与差分区块，保留空态", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "consistency", "pass"),
      gateRun(1, "anti_ai", "pass"),
      gateRun(2, "quality", "pass"),
    ])
    render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)
    expect(screen.getByTestId("followup-empty")).toBeTruthy()
    expect(screen.queryByTestId("followup-loop-stats")).toBeNull()
    expect(screen.queryByTestId("followup-retry-diffs")).toBeNull()
  })

  it("防污染：未采纳草稿重跑（main-control-rerun）不计入闭环与重试差分", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "anti_ai", "fail"),
      gateRun(1, "anti_ai", "fail", { evidenceRefs: ["intent:main-control-rerun"] }),
      gateRun(2, "anti_ai", "pass", { evidenceRefs: ["intent:main-control-rerun"] }),
    ])
    render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)
    expect(screen.getByTestId("followup-loop-totals").textContent).toContain("失败 1 / 已闭环 0 / 误报 0 / 待闭环 1")
    expect(screen.queryByTestId("followup-retry-diffs")).toBeNull()
  })

  it("作者可读交互：明细默认折叠，下一步/阻塞项/进度卡与空态按钮一键跳转正确视图", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "consistency", "fail", { evidenceRefs: ["finding:1"] }),
      gateRun(1, "anti_ai", "fail"),
      gateRun(2, "quality", "pass"),
    ])
    const view = render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)

    const details = screen.getByTestId("followup-advanced-telemetry") as HTMLDetailsElement
    expect(details.open).toBe(false)

    fireEvent.click(screen.getByTestId("followup-next-action"))
    expect(useWikiStore.getState().activeView).toBe("reviewCenter")

    fireEvent.click(screen.getByTestId("followup-canon-action"))
    expect(useWikiStore.getState().activeView).toBe("canonEditor")

    fireEvent.click(screen.getByTestId("followup-blocking-action-anti_ai"))
    expect(useWikiStore.getState().activeView).toBe("antiAiRules")

    fireEvent.click(screen.getByTestId("gate-pipeline-node-consistency"))
    expect(useWikiStore.getState().activeView).toBe("reviewCenter")

    view.unmount()
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)
    expect(screen.queryByTestId("followup-advanced-telemetry")).toBeNull()
    fireEvent.click(screen.getByTestId("followup-continue-writing"))
    expect(useWikiStore.getState().activeView).toBe("wiki")
  })
})
